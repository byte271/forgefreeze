import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, test } from "node:test";

import { saveArchive } from "../src/archive.mjs";
import { startViewer } from "../src/viewer.mjs";
import { createFixtureRepository } from "./helpers.mjs";

const cleanup = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) {
    rmSync(path, { recursive: true, force: true });
  }
});

test("serves an offline, read-only viewer without executing archived HTML", async (context) => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    collectMetadata: false
  });

  const viewer = await startViewer(fixture.archive, {
    host: "127.0.0.1",
    port: 0,
    openBrowser: false
  });
  context.after(() => {
    if (viewer.server.listening) {
      viewer.server.close();
    }
  });

  const summaryResponse = await fetch(`${viewer.url}api/summary`);
  assert.equal(summaryResponse.status, 200);
  assert.match(
    summaryResponse.headers.get("content-security-policy"),
    /default-src 'none'/
  );
  const summary = await summaryResponse.json();
  assert.equal(summary.counts.files, 4);

  const blobResponse = await fetch(
    `${viewer.url}api/blob?path=${encodeURIComponent("danger.html")}`
  );
  assert.equal(blobResponse.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await blobResponse.text(), "<script>alert('never execute me')</script>\n");

  const binaryResponse = await fetch(
    `${viewer.url}api/blob?path=${encodeURIComponent("binary.dat")}`
  );
  assert.equal(binaryResponse.headers.get("content-type"), "application/octet-stream");
  assert.match(binaryResponse.headers.get("content-disposition"), /attachment/);

  await viewer.close();
});
