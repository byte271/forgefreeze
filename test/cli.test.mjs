import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { rmSync } from "node:fs";
import { afterEach, test } from "node:test";

import { saveArchive } from "../src/archive.mjs";
import { runCli } from "../src/cli.mjs";
import { createFixtureRepository } from "./helpers.mjs";

const cleanup = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

test("prints machine-readable inspection and verification results", async () => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  const inspectOutput = capture();
  assert.equal(
    await runCli(["inspect", fixture.archive, "--json"], {
      stdout: inspectOutput.stream,
      stderr: capture().stream
    }),
    0
  );
  const summary = JSON.parse(inspectOutput.text());
  assert.equal(summary.counts.entries, 4);

  const verifyOutput = capture();
  assert.equal(
    await runCli(["verify", fixture.archive, "--json"], {
      stdout: verifyOutput.stream,
      stderr: capture().stream
    }),
    0
  );
  assert.equal(JSON.parse(verifyOutput.text()).valid, true);
});

test("uses exit code 2 for invalid command syntax", async () => {
  const errors = capture();
  assert.equal(
    await runCli(["unknown"], {
      stdout: capture().stream,
      stderr: errors.stream
    }),
    2
  );
  assert.match(errors.text(), /Unknown command/);
});

test("reports the v0.2 release and documents asset controls", async () => {
  const version = capture();
  assert.equal(
    await runCli(["--version"], {
      stdout: version.stream,
      stderr: capture().stream
    }),
    0
  );
  assert.equal(version.text(), "forgefreeze 0.2.0\n");

  const help = capture();
  assert.equal(
    await runCli(["--help"], {
      stdout: help.stream,
      stderr: capture().stream
    }),
    0
  );
  assert.match(help.text(), /--no-assets/);
});

function capture() {
  const chunks = [];
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      }
    }),
    text: () => Buffer.concat(chunks).toString("utf8")
  };
}
