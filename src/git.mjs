import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync
} from "node:fs";
import { resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { isBinary, mediaTypeForPath, sha256, validateArchivePath } from "./util.mjs";

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

export function assertGitAvailable() {
  try {
    runGit(["--version"]);
  } catch (error) {
    throw new Error(`Git is required but could not be executed: ${error.message}`);
  }
}

export function parseGithubCoordinates(source) {
  const value = source.trim();
  const short = value.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (short) {
    return { owner: short[1], repo: short[2] };
  }

  let match = value.match(
    /^(?:https?:\/\/|ssh:\/\/git@)github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/
  );
  if (match) {
    return { owner: match[1], repo: match[2] };
  }

  match = value.match(
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/
  );
  return match ? { owner: match[1], repo: match[2] } : null;
}

export function githubCloneUrl({ owner, repo }) {
  return `https://github.com/${owner}/${repo}.git`;
}

export function resolveGitSource(source, temporaryDirectory) {
  assertGitAvailable();

  if (existsSync(source)) {
    const absolutePath = realpathSync(resolve(source));
    if (!statSync(absolutePath).isDirectory()) {
      throw new Error(`Local source is not a directory: ${absolutePath}`);
    }
    assertRepository(absolutePath);
    const coordinates = inferGithubCoordinates(absolutePath);
    return {
      repositoryPath: absolutePath,
      sourceKind: "local",
      sourceLocator: absolutePath,
      coordinates
    };
  }

  const coordinates = parseGithubCoordinates(source);
  if (!coordinates) {
    throw new Error(
      `Source is neither a local Git repository nor a GitHub owner/repository: ${source}`
    );
  }

  const repositoryPath = resolve(temporaryDirectory, "repository.git");
  runGit(["clone", "--mirror", "--quiet", githubCloneUrl(coordinates), repositoryPath], {
    maxBuffer: 8 * 1024 * 1024
  });
  assertRepository(repositoryPath);
  return {
    repositoryPath,
    sourceKind: "github",
    sourceLocator: `${coordinates.owner}/${coordinates.repo}`,
    coordinates
  };
}

export function inspectGitRepository(repositoryPath) {
  assertRepository(repositoryPath);
  const headOid = gitText(repositoryPath, ["rev-parse", "--verify", "HEAD"]);
  let headRef;
  try {
    headRef = gitText(repositoryPath, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    headRef = "HEAD";
  }

  const commitCount = Number(gitText(repositoryPath, ["rev-list", "--all", "--count"]));
  const refs = gitText(repositoryPath, ["for-each-ref", "--format=%(refname)"])
    .split("\n")
    .filter(Boolean);

  return {
    headOid,
    headRef,
    commitCount,
    refCount: refs.length
  };
}

export function createGitBundle(repositoryPath, outputPath) {
  mkdirSync(resolve(outputPath, ".."), { recursive: true });
  runGit(["-C", repositoryPath, "bundle", "create", outputPath, "--all"], {
    maxBuffer: 16 * 1024 * 1024
  });
  const data = readFileSync(outputPath);
  return {
    data,
    sha256: sha256(data),
    size: data.length
  };
}

export function readHeadEntries(repositoryPath) {
  const tree = readHeadTree(repositoryPath);
  const blobEntries = tree.filter((entry) => entry.kind === "blob");
  const blobs = readBlobsBatch(repositoryPath, blobEntries);

  return tree.map((treeEntry) => {
    if (treeEntry.kind === "commit") {
      const data = Buffer.from(`${treeEntry.objectOid}\n`, "utf8");
      return {
        ...treeEntry,
        size: data.length,
        binary: false,
        mediaType: "text/plain; charset=utf-8",
        sha256: sha256(data),
        data
      };
    }

    const data = blobs.get(treeEntry.objectOid);
    if (!data) {
      throw new Error(`Git did not return blob ${treeEntry.objectOid} for ${treeEntry.path}`);
    }
    if (data.length !== treeEntry.size) {
      throw new Error(
        `Git blob size mismatch for ${treeEntry.path}: expected ${treeEntry.size}, received ${data.length}`
      );
    }

    const binary = isBinary(data);
    return {
      ...treeEntry,
      binary,
      mediaType: mediaTypeForPath(treeEntry.path, binary),
      sha256: sha256(data),
      data
    };
  });
}

function readBlobsBatch(repositoryPath, entries) {
  if (entries.length === 0) {
    return new Map();
  }
  const expectedBytes = entries.reduce((total, entry) => total + entry.size, 0);
  if (!Number.isSafeInteger(expectedBytes)) {
    throw new Error("Git tree is too large for this runtime");
  }

  const result = spawnSync(
    "git",
    ["-C", repositoryPath, "cat-file", "--batch"],
    {
      input: `${entries.map((entry) => entry.objectOid).join("\n")}\n`,
      encoding: null,
      maxBuffer: Math.max(
        DEFAULT_MAX_BUFFER,
        expectedBytes + entries.length * 128 + 1024 * 1024
      ),
      windowsHide: true
    }
  );
  if (result.error || result.status !== 0) {
    const detail = Buffer.from(result.stderr ?? []).toString("utf8").trim();
    throw new Error(`git cat-file --batch failed: ${detail || result.error?.message || result.status}`);
  }

  const output = Buffer.from(result.stdout);
  const blobs = new Map();
  let offset = 0;
  for (const expected of entries) {
    const newline = output.indexOf(10, offset);
    if (newline === -1) {
      throw new Error(`Git returned a truncated header for blob ${expected.objectOid}`);
    }
    const header = output.subarray(offset, newline).toString("ascii");
    const match = header.match(/^([0-9a-f]+) blob (\d+)$/);
    if (!match) {
      throw new Error(`Git returned a malformed blob header: ${header}`);
    }
    const size = Number(match[2]);
    const start = newline + 1;
    const end = start + size;
    if (end >= output.length || output[end] !== 10) {
      throw new Error(`Git returned truncated data for blob ${expected.objectOid}`);
    }
    if (match[1] !== expected.objectOid || size !== expected.size) {
      throw new Error(`Git returned the wrong blob for ${expected.path}`);
    }
    blobs.set(expected.objectOid, output.subarray(start, end));
    offset = end + 1;
  }
  if (offset !== output.length) {
    throw new Error("Git returned unexpected trailing batch data");
  }
  return blobs;
}

export function readHeadTree(repositoryPath) {
  const output = runGit(["-C", repositoryPath, "ls-tree", "-r", "-l", "-z", "--full-tree", "HEAD"], {
    encoding: "buffer",
    maxBuffer: 256 * 1024 * 1024
  });

  const entries = [];
  for (const rawRecord of splitNull(output)) {
    const tab = rawRecord.indexOf(9);
    if (tab === -1) {
      throw new Error("Git returned a malformed tree record");
    }

    const header = rawRecord.subarray(0, tab).toString("ascii");
    const path = rawRecord.subarray(tab + 1).toString("utf8");
    validateArchivePath(path);

    const match = header.match(/^([0-7]{6}) (blob|commit) ([0-9a-f]+)\s+(\d+|-)$/);
    if (!match) {
      throw new Error(`Git returned an unsupported tree record: ${header}`);
    }

    entries.push({
      path,
      mode: match[1],
      kind: match[2],
      objectOid: match[3],
      size: match[4] === "-" ? null : Number(match[4])
    });
  }
  return entries;
}

export function verifyBundleFile(bundlePath, verificationRepository) {
  runGit(["init", "--bare", "--quiet", verificationRepository], {
    maxBuffer: 8 * 1024 * 1024
  });
  runGit(["-C", verificationRepository, "bundle", "verify", bundlePath], {
    maxBuffer: 16 * 1024 * 1024
  });
}

export function cloneBundle(bundlePath, destination) {
  runGit(["clone", "--quiet", bundlePath, destination], {
    maxBuffer: 16 * 1024 * 1024
  });
}

function inferGithubCoordinates(repositoryPath) {
  try {
    const remote = gitText(repositoryPath, ["remote", "get-url", "origin"]);
    return parseGithubCoordinates(remote);
  } catch {
    return null;
  }
}

function assertRepository(repositoryPath) {
  try {
    gitText(repositoryPath, ["rev-parse", "--git-dir"]);
    gitText(repositoryPath, ["rev-parse", "--verify", "HEAD"]);
  } catch (error) {
    throw new Error(`Source is not a non-empty Git repository: ${repositoryPath} (${error.message})`);
  }
}

function gitText(repositoryPath, args) {
  return runGit(["-C", repositoryPath, ...args], {
    encoding: "utf8",
    maxBuffer: DEFAULT_MAX_BUFFER
  }).trim();
}

function runGit(args, options = {}) {
  try {
    return execFileSync("git", args, {
      encoding: options.encoding ?? "utf8",
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
  } catch (error) {
    const stderr = Buffer.isBuffer(error.stderr)
      ? error.stderr.toString("utf8")
      : String(error.stderr ?? "");
    const detail = stderr.trim() || error.message;
    throw new Error(`git ${args.join(" ")} failed: ${detail}`);
  }
}

function splitNull(buffer) {
  const records = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] === 0) {
      if (index > start) {
        records.push(buffer.subarray(start, index));
      }
      start = index + 1;
    }
  }
  if (start !== buffer.length) {
    throw new Error("Git returned an unterminated NUL-delimited tree");
  }
  return records;
}
