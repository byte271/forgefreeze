import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import {
  inspectArchive,
  restoreArchive,
  saveArchive,
  verifyArchive
} from "../src/archive.mjs";
import { createFixtureRepository, git } from "./helpers.mjs";

const cleanup = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

test("saves, verifies, inspects, and restores a complete Git repository", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);

  const summary = await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false,
    now: () => new Date("2026-07-28T20:00:00.000Z")
  });

  assert.equal(summary.manifest.format, "forgefreeze");
  assert.equal(summary.manifest.format_version, "1");
  assert.equal(summary.manifest.created_at, "2026-07-28T20:00:00.000Z");
  assert.equal(summary.manifest.head_ref, "main");
  assert.equal(summary.manifest.commit_count, "2");
  assert.equal(summary.counts.entries, 4);
  assert.equal(summary.counts.objects, 1);
  assert.equal(summary.counts.records, 0);

  const verification = verifyArchive(fixture.archive);
  assert.equal(verification.valid, true, verification.errors.join("\n"));
  assert.deepEqual(verification.checked, {
    objects: 1,
    entries: 4,
    records: 0
  });

  const inspected = inspectArchive(fixture.archive);
  assert.equal(inspected.manifest.head_oid, git(fixture.repository, ["rev-parse", "HEAD"]).trim());

  restoreArchive(fixture.archive, fixture.restored);
  assert.equal(
    git(fixture.restored, ["rev-list", "--all", "--count"]).trim(),
    "2"
  );
  assert.equal(
    readFileSync(`${fixture.restored}/src/index.js`, "utf8"),
    "export const answer = 43;\n"
  );
  assert.deepEqual(readFileSync(`${fixture.restored}/binary.dat`), Buffer.from([0, 1, 2, 3, 255]));
});

test("detects data corruption instead of silently opening an archive", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  const database = new DatabaseSync(fixture.archive);
  const original = database
    .prepare("SELECT data FROM entries WHERE path = ?")
    .get("README.md").data;
  const corrupted = Buffer.from(original);
  corrupted[0] ^= 0xff;
  database
    .prepare("UPDATE entries SET data = ? WHERE path = ?")
    .run(corrupted, "README.md");
  database.close();

  const verification = verifyArchive(fixture.archive);
  assert.equal(verification.valid, false);
  assert.match(verification.errors.join("\n"), /README\.md/);
});

test("detects a snapshot that no longer matches the embedded Git bundle", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  const database = new DatabaseSync(fixture.archive);
  database
    .prepare("UPDATE entries SET object_oid = ? WHERE path = ?")
    .run("0000000000000000000000000000000000000000", "README.md");
  database.close();

  const verification = verifyArchive(fixture.archive);
  assert.equal(verification.valid, false);
  assert.match(verification.errors.join("\n"), /does not match Git bundle/);
});

test("preserves Gitlink entries without pretending to contain the submodule repository", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  const target = git(fixture.repository, ["rev-parse", "HEAD"]).trim();
  git(fixture.repository, [
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${target},vendor/example`
  ]);
  git(fixture.repository, ["commit", "--quiet", "-m", "Add Gitlink"]);

  const summary = await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });
  assert.equal(summary.counts.entries, 5);
  assert.equal(verifyArchive(fixture.archive).valid, true);

  const database = new DatabaseSync(fixture.archive, { readOnly: true });
  const gitlink = database
    .prepare("SELECT kind, mode, data FROM entries WHERE path = ?")
    .get("vendor/example");
  database.close();
  assert.equal(gitlink.kind, "commit");
  assert.equal(gitlink.mode, "160000");
  assert.equal(Buffer.from(gitlink.data).toString("utf8"), `${target}\n`);
});

test("does not replace an existing archive unless force is explicit", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  await assert.rejects(
    saveArchive({
      source: fixture.repository,
      outputPath: fixture.archive,
      collectMetadata: false
    }),
    /already exists/
  );
  assert.equal(verifyArchive(fixture.archive).valid, true);
});

test("force publishes a newly verified archive over the previous version", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  const first = await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  writeFileSync(`${fixture.repository}/new.txt`, "new version\n");
  git(fixture.repository, ["add", "new.txt"]);
  git(fixture.repository, ["commit", "--quiet", "-m", "New version"]);
  const second = await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false,
    force: true
  });

  assert.notEqual(first.manifest.head_oid, second.manifest.head_oid);
  assert.equal(second.manifest.commit_count, "3");
  assert.equal(second.counts.entries, 5);
  assert.equal(verifyArchive(fixture.archive).valid, true);
});

test("stores strict provider metadata and records completed empty namespaces", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  git(fixture.repository, [
    "remote",
    "add",
    "origin",
    "https://github.com/byte271/project.git"
  ]);

  const responses = new Map([
    [
      "https://api.github.test/repos/byte271/project",
      { id: 1, full_name: "byte271/project", description: "Fixture project" }
    ],
    [
      "https://api.github.test/repos/byte271/project/issues?state=all&per_page=100",
      [{ id: 10, number: 1, title: "Preserve me", state: "open" }]
    ],
    [
      "https://api.github.test/repos/byte271/project/pulls?state=all&per_page=100",
      []
    ],
    [
      "https://api.github.test/repos/byte271/project/releases?per_page=100",
      []
    ]
  ]);
  const fetchImpl = async (url) => {
    const value = responses.get(String(url));
    return new Response(JSON.stringify(value), {
      status: value === undefined ? 404 : 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  const summary = await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    githubBaseUrl: "https://api.github.test",
    fetchImpl
  });
  assert.equal(summary.counts.records, 2);
  assert.equal(
    summary.manifest.metadata_namespaces,
    '["issues","pulls","releases","repository"]'
  );
  assert.equal(
    summary.manifest.metadata_counts,
    '{"issues":1,"pulls":0,"releases":0,"repository":1}'
  );
  assert.equal(verifyArchive(fixture.archive).valid, true);
});
