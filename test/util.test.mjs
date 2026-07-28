import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGithubCoordinates } from "../src/git.mjs";
import {
  canonicalJson,
  parseLinkHeader,
  validateArchivePath
} from "../src/util.mjs";

test("canonical JSON is stable across object insertion order", () => {
  assert.equal(
    canonicalJson({ z: 1, a: { d: 4, b: 2 }, list: [{ y: 2, x: 1 }] }),
    '{"a":{"b":2,"d":4},"list":[{"x":1,"y":2}],"z":1}'
  );
});

test("archive paths reject traversal, absolute paths, and invalid UTF-8", () => {
  for (const path of ["../secret", "a/../secret", "/etc/passwd", "a\\b", "a//b", "bad\uFFFDname"]) {
    assert.throws(() => validateArchivePath(path), /path|UTF-8/);
  }
  assert.equal(validateArchivePath("src/safe file.mjs"), "src/safe file.mjs");
});

test("recognizes supported GitHub repository address forms", () => {
  const expected = { owner: "byte271", repo: "UnMarkIt" };
  assert.deepEqual(parseGithubCoordinates("byte271/UnMarkIt"), expected);
  assert.deepEqual(parseGithubCoordinates("https://github.com/byte271/UnMarkIt.git"), expected);
  assert.deepEqual(parseGithubCoordinates("git@github.com:byte271/UnMarkIt.git"), expected);
  assert.equal(parseGithubCoordinates("https://gitlab.com/byte271/UnMarkIt"), null);
});

test("parses RFC-style pagination links without guessing malformed values", () => {
  const links = parseLinkHeader(
    '<https://api.github.test/items?page=2>; rel="next", <https://api.github.test/items?page=8>; rel="last"'
  );
  assert.equal(links.get("next"), "https://api.github.test/items?page=2");
  assert.equal(links.get("last"), "https://api.github.test/items?page=8");
  assert.equal(parseLinkHeader("malformed").size, 0);
});
