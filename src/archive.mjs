import { DatabaseSync } from "node:sqlite";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  statSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import {
  APP_ID,
  FORMAT_NAME,
  FORMAT_VERSION,
  GENERATOR,
  REQUIRED_META_KEYS
} from "./constants.mjs";
import {
  cloneBundle,
  createGitBundle,
  inspectGitRepository,
  readHeadEntries,
  readHeadTree,
  resolveGitSource,
  verifyBundleFile
} from "./git.mjs";
import { collectGithubMetadata } from "./github.mjs";
import { canonicalJson, errorMessage, sha256 } from "./util.mjs";

const SCHEMA = `
  CREATE TABLE meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;

  CREATE TABLE objects (
    name TEXT PRIMARY KEY,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    data BLOB NOT NULL,
    CHECK (length(data) = size)
  ) STRICT;

  CREATE TABLE entries (
    path TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    kind TEXT NOT NULL,
    object_oid TEXT NOT NULL,
    media_type TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    is_binary INTEGER NOT NULL CHECK (is_binary IN (0, 1)),
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    data BLOB NOT NULL,
    CHECK (length(data) = size)
  ) STRICT;

  CREATE TABLE records (
    namespace TEXT NOT NULL,
    record_id TEXT NOT NULL,
    number INTEGER,
    title TEXT,
    state TEXT,
    updated_at TEXT,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    payload TEXT NOT NULL,
    PRIMARY KEY (namespace, record_id)
  ) STRICT;

  CREATE INDEX records_namespace_number
    ON records(namespace, number);
  CREATE INDEX records_namespace_updated
    ON records(namespace, updated_at);
`;

export async function saveArchive({
  source,
  outputPath,
  collectMetadata = true,
  force = false,
  token,
  githubBaseUrl,
  fetchImpl,
  now = () => new Date()
}) {
  if (!source) {
    throw new Error("A source repository is required");
  }

  const destination = resolve(outputPath ?? defaultArchiveName(source));
  mkdirSync(dirname(destination), { recursive: true });
  if (existsSync(destination) && !force) {
    throw new Error(`Output already exists: ${destination} (use --force to replace it)`);
  }

  const workDirectory = mkdtempSync(join(dirname(destination), ".forgefreeze-save-"));
  const partialPath = `${destination}.partial-${randomUUID()}`;

  try {
    const resolvedSource = resolveGitSource(source, workDirectory);
    const git = inspectGitRepository(resolvedSource.repositoryPath);
    const bundlePath = join(workDirectory, "repository.bundle");
    const bundle = createGitBundle(resolvedSource.repositoryPath, bundlePath);
    const entries = readHeadEntries(resolvedSource.repositoryPath);

    let metadata = new Map();
    if (collectMetadata) {
      if (!resolvedSource.coordinates) {
        throw new Error(
          "GitHub metadata was requested, but the repository has no GitHub origin; use --no-metadata"
        );
      }
      metadata = await collectGithubMetadata(resolvedSource.coordinates, {
        token,
        baseUrl: githubBaseUrl,
        fetchImpl
      });
    }

    createArchiveDatabase(partialPath, {
      now: now(),
      source: resolvedSource,
      git,
      bundle,
      entries,
      metadata
    });

    const verification = verifyArchive(partialPath);
    if (!verification.valid) {
      throw new Error(`New archive failed verification: ${verification.errors.join("; ")}`);
    }

    if (process.platform === "win32" && existsSync(destination)) {
      unlinkSync(destination);
    }
    renameSync(partialPath, destination);
    return inspectArchive(destination);
  } finally {
    if (existsSync(partialPath)) {
      unlinkSync(partialPath);
    }
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

export function inspectArchive(archivePath) {
  const absolutePath = resolve(archivePath);
  const database = openArchiveReadonly(absolutePath);
  try {
    assertArchiveHeader(database);
    const manifest = readManifest(database);
    const entries = Number(database.prepare("SELECT count(*) AS count FROM entries").get().count);
    const records = Number(database.prepare("SELECT count(*) AS count FROM records").get().count);
    const objects = Number(database.prepare("SELECT count(*) AS count FROM objects").get().count);
    const namespaces = database
      .prepare(
        "SELECT namespace, count(*) AS count FROM records GROUP BY namespace ORDER BY namespace"
      )
      .all()
      .map((row) => ({ namespace: row.namespace, count: Number(row.count) }));

    return {
      archivePath: absolutePath,
      manifest,
      counts: { entries, records, objects },
      namespaces
    };
  } finally {
    database.close();
  }
}

export function verifyArchive(archivePath) {
  const absolutePath = resolve(archivePath);
  const errors = [];
  let checked = { objects: 0, entries: 0, records: 0 };
  let database;
  let workDirectory;

  try {
    database = openArchiveReadonly(absolutePath);
    assertArchiveHeader(database);

    const integrity = database.prepare("PRAGMA integrity_check").all();
    for (const row of integrity) {
      if (row.integrity_check !== "ok") {
        errors.push(`SQLite integrity check: ${row.integrity_check}`);
      }
    }

    const manifest = readManifest(database);
    validateManifest(manifest);

    const objects = database.prepare("SELECT name, size, sha256, data FROM objects").all();
    for (const object of objects) {
      checked.objects += 1;
      verifyStoredBytes(`object ${object.name}`, object, errors);
    }

    const bundle = objects.find((object) => object.name === "repository.bundle");
    if (!bundle) {
      errors.push("Required object repository.bundle is missing");
    } else if (sha256(bundle.data) === bundle.sha256) {
      workDirectory = createTemporaryDirectory(".forgefreeze-verify-", [
        tmpdir(),
        dirname(absolutePath),
        process.cwd()
      ]);
      const bundlePath = join(workDirectory, "repository.bundle");
      writeFileSync(bundlePath, bundle.data, { mode: 0o600 });
      try {
        verifyBundleFile(bundlePath, join(workDirectory, "verification.git"));
        const restoredPath = join(workDirectory, "restored");
        cloneBundle(bundlePath, restoredPath);
        verifySnapshotAgainstBundle(database, manifest, restoredPath, errors);
      } catch (error) {
        errors.push(`Git bundle verification failed: ${errorMessage(error)}`);
      }
    }

    for (const entry of database.prepare("SELECT path, size, sha256, data FROM entries").iterate()) {
      checked.entries += 1;
      verifyStoredBytes(`entry ${entry.path}`, entry, errors);
    }

    for (const record of database
      .prepare("SELECT namespace, record_id, sha256, payload FROM records")
      .iterate()) {
      checked.records += 1;
      const digest = sha256(Buffer.from(record.payload, "utf8"));
      if (digest !== record.sha256) {
        errors.push(`record ${record.namespace}/${record.record_id} SHA-256 mismatch`);
      }
      try {
        JSON.parse(record.payload);
      } catch {
        errors.push(`record ${record.namespace}/${record.record_id} contains invalid JSON`);
      }
    }

    if (Number(manifest.entry_count) !== checked.entries) {
      errors.push(
        `manifest entry_count is ${manifest.entry_count}, but ${checked.entries} entries are stored`
      );
    }
    verifyMetadataNamespaces(database, manifest, errors);
  } catch (error) {
    errors.push(errorMessage(error));
  } finally {
    database?.close();
    if (workDirectory) {
      rmSync(workDirectory, { recursive: true, force: true });
    }
  }

  return {
    archivePath: absolutePath,
    valid: errors.length === 0,
    checked,
    errors
  };
}

export function restoreArchive(archivePath, destination) {
  const absoluteDestination = resolve(destination);
  if (existsSync(absoluteDestination)) {
    throw new Error(`Restore destination already exists: ${absoluteDestination}`);
  }

  const verification = verifyArchive(archivePath);
  if (!verification.valid) {
    throw new Error(`Archive verification failed: ${verification.errors.join("; ")}`);
  }

  const database = openArchiveReadonly(resolve(archivePath));
  const workDirectory = createTemporaryDirectory(".forgefreeze-restore-", [
    tmpdir(),
    dirname(absoluteDestination),
    dirname(resolve(archivePath)),
    process.cwd()
  ]);
  try {
    const row = database
      .prepare("SELECT data FROM objects WHERE name = 'repository.bundle'")
      .get();
    if (!row) {
      throw new Error("Archive does not contain repository.bundle");
    }
    const bundlePath = join(workDirectory, "repository.bundle");
    writeFileSync(bundlePath, row.data, { mode: 0o600 });
    cloneBundle(bundlePath, absoluteDestination);
    return absoluteDestination;
  } finally {
    database.close();
    rmSync(workDirectory, { recursive: true, force: true });
  }
}

export function openArchiveReadonly(archivePath) {
  if (!existsSync(archivePath)) {
    throw new Error(`Archive does not exist: ${archivePath}`);
  }
  return new DatabaseSync(archivePath, { readOnly: true });
}

export function readManifest(database) {
  return Object.fromEntries(
    database
      .prepare("SELECT key, value FROM meta ORDER BY key")
      .all()
      .map((row) => [row.key, row.value])
  );
}

export function assertArchiveHeader(database) {
  const applicationId = Number(database.prepare("PRAGMA application_id").get().application_id);
  const version = Number(database.prepare("PRAGMA user_version").get().user_version);
  if (applicationId !== APP_ID) {
    throw new Error(
      `Not a ForgeFreeze archive: application_id is 0x${applicationId.toString(16)}`
    );
  }
  if (version > FORMAT_VERSION) {
    throw new Error(
      `Archive format version ${version} is newer than supported version ${FORMAT_VERSION}`
    );
  }
  if (version < 1) {
    throw new Error(`Unsupported archive format version: ${version}`);
  }
}

function createArchiveDatabase(path, { now, source, git, bundle, entries, metadata }) {
  const descriptor = openSync(path, "wx", 0o600);
  closeSync(descriptor);

  const database = new DatabaseSync(path);
  try {
    database.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      PRAGMA application_id = ${APP_ID};
      PRAGMA user_version = ${FORMAT_VERSION};
      ${SCHEMA}
    `);

    const manifest = new Map([
      ["format", FORMAT_NAME],
      ["format_version", String(FORMAT_VERSION)],
      ["generator", GENERATOR],
      ["created_at", now.toISOString()],
      ["source_kind", source.sourceKind],
      ["source_locator", source.sourceLocator],
      ["head_oid", git.headOid],
      ["head_ref", git.headRef],
      ["commit_count", String(git.commitCount)],
      ["ref_count", String(git.refCount)],
      ["entry_count", String(entries.length)],
      ["metadata_namespaces", canonicalJson([...metadata.keys()].sort())],
      [
        "metadata_counts",
        canonicalJson(
          Object.fromEntries(
            [...metadata.entries()]
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([namespace, records]) => [namespace, records.length])
          )
        )
      ]
    ]);
    if (source.coordinates) {
      manifest.set("github_owner", source.coordinates.owner);
      manifest.set("github_repository", source.coordinates.repo);
    }

    const insertMeta = database.prepare("INSERT INTO meta(key, value) VALUES (?, ?)");
    const insertObject = database.prepare(`
      INSERT INTO objects(name, media_type, size, sha256, data)
      VALUES (?, ?, ?, ?, ?)
    `);
    const insertEntry = database.prepare(`
      INSERT INTO entries(
        path, mode, kind, object_oid, media_type, size, is_binary, sha256, data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRecord = database.prepare(`
      INSERT INTO records(
        namespace, record_id, number, title, state, updated_at, sha256, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    database.exec("BEGIN IMMEDIATE");
    try {
      for (const [key, value] of manifest) {
        insertMeta.run(key, value);
      }
      insertObject.run(
        "repository.bundle",
        "application/x-git-bundle",
        bundle.size,
        bundle.sha256,
        bundle.data
      );
      for (const entry of entries) {
        insertEntry.run(
          entry.path,
          entry.mode,
          entry.kind,
          entry.objectOid,
          entry.mediaType,
          entry.size,
          entry.binary ? 1 : 0,
          entry.sha256,
          entry.data
        );
      }
      for (const [namespace, records] of metadata) {
        for (const record of records) {
          const payload = canonicalJson(record);
          insertRecord.run(
            namespace,
            recordId(record),
            safeIntegerOrNull(record.number),
            record.title ?? record.name ?? record.full_name ?? null,
            record.state ?? null,
            record.updated_at ?? record.published_at ?? record.created_at ?? null,
            sha256(Buffer.from(payload, "utf8")),
            payload
          );
        }
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    database.exec("ANALYZE");
  } finally {
    database.close();
  }
}

function validateManifest(manifest) {
  for (const key of REQUIRED_META_KEYS) {
    if (!manifest[key]) {
      throw new Error(`Required manifest key is missing: ${key}`);
    }
  }
  if (manifest.format !== FORMAT_NAME) {
    throw new Error(`Unexpected manifest format: ${manifest.format}`);
  }
  if (manifest.format_version !== String(FORMAT_VERSION)) {
    throw new Error(`Unexpected manifest format_version: ${manifest.format_version}`);
  }
  if (!Number.isFinite(Date.parse(manifest.created_at))) {
    throw new Error(`Invalid manifest created_at: ${manifest.created_at}`);
  }
  for (const key of ["commit_count", "ref_count", "entry_count"]) {
    if (!/^\d+$/.test(manifest[key] ?? "")) {
      throw new Error(`Invalid manifest ${key}: ${manifest[key]}`);
    }
  }
}

function verifySnapshotAgainstBundle(database, manifest, repositoryPath, errors) {
  const git = inspectGitRepository(repositoryPath);
  if (git.headOid !== manifest.head_oid) {
    errors.push(`manifest HEAD ${manifest.head_oid} does not match Git bundle HEAD ${git.headOid}`);
  }
  if (git.headRef !== manifest.head_ref) {
    errors.push(`manifest head_ref ${manifest.head_ref} does not match Git bundle ${git.headRef}`);
  }

  const bundleTree = readHeadTree(repositoryPath);
  const storedTree = database
    .prepare("SELECT path, mode, kind, object_oid, size FROM entries ORDER BY path")
    .all();
  if (bundleTree.length !== storedTree.length) {
    errors.push(
      `Git bundle HEAD has ${bundleTree.length} files, but archive snapshot has ${storedTree.length}`
    );
    return;
  }
  for (let index = 0; index < bundleTree.length; index += 1) {
    const expected = bundleTree[index];
    const stored = storedTree[index];
    if (
      expected.path !== stored.path ||
      expected.mode !== stored.mode ||
      expected.kind !== stored.kind ||
      expected.objectOid !== stored.object_oid ||
      (expected.size !== null && expected.size !== Number(stored.size))
    ) {
      errors.push(`archive snapshot does not match Git bundle at ${expected.path}`);
    }
  }
}

function verifyMetadataNamespaces(database, manifest, errors) {
  let declared;
  let declaredCounts;
  try {
    declared = JSON.parse(manifest.metadata_namespaces ?? "[]");
    declaredCounts = JSON.parse(manifest.metadata_counts ?? "{}");
  } catch {
    errors.push("manifest metadata namespace data contains invalid JSON");
    return;
  }
  if (!Array.isArray(declared) || declared.some((item) => typeof item !== "string")) {
    errors.push("manifest metadata_namespaces must be an array of strings");
    return;
  }
  if (
    declaredCounts === null ||
    Array.isArray(declaredCounts) ||
    typeof declaredCounts !== "object"
  ) {
    errors.push("manifest metadata_counts must be an object");
    return;
  }
  const actualCounts = Object.fromEntries(
    database
    .prepare("SELECT namespace, count(*) AS count FROM records GROUP BY namespace ORDER BY namespace")
    .all()
    .map((row) => [row.namespace, Number(row.count)])
  );
  const normalizedCounts = Object.fromEntries(
    [...declared]
      .sort()
      .map((namespace) => [namespace, declaredCounts[namespace] ?? 0])
  );
  if (canonicalJson(normalizedCounts) !== canonicalJson({
    ...normalizedCounts,
    ...actualCounts
  })) {
    errors.push(
      `manifest metadata counts ${canonicalJson(normalizedCounts)} do not match stored counts ${canonicalJson(actualCounts)}`
    );
  }
}

function verifyStoredBytes(label, row, errors) {
  if (row.data.length !== Number(row.size)) {
    errors.push(`${label} size mismatch`);
  }
  if (sha256(row.data) !== row.sha256) {
    errors.push(`${label} SHA-256 mismatch`);
  }
}

function recordId(record) {
  const value = record.id ?? record.node_id ?? record.number ?? record.url;
  if (value === undefined || value === null || value === "") {
    throw new Error("Provider record has no stable identifier");
  }
  return String(value);
}

function safeIntegerOrNull(value) {
  return Number.isSafeInteger(value) ? value : null;
}

function defaultArchiveName(source) {
  const normalized = source.replace(/[\\/]+$/, "");
  const name = basename(normalized).replace(/\.git$/i, "") || "repository";
  return `${name}.forge`;
}

function createTemporaryDirectory(prefix, candidates) {
  const failures = [];
  for (const candidate of [...new Set(candidates.map((value) => resolve(value)))]) {
    try {
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
        continue;
      }
      return mkdtempSync(join(candidate, prefix));
    } catch (error) {
      failures.push(`${candidate}: ${errorMessage(error)}`);
    }
  }
  throw new Error(
    `Could not create a temporary directory${failures.length ? ` (${failures.join("; ")})` : ""}`
  );
}
