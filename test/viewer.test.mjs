import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { afterEach, test } from "node:test";

import { saveArchive } from "../src/archive.mjs";
import { startViewer } from "../src/viewer.mjs";
import { createFixtureRepository, git } from "./helpers.mjs";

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

test("downloads only archived release assets through the object endpoint", async (context) => {
  const fixture = createFixtureRepository();
  cleanup.push(fixture.root);
  git(fixture.repository, [
    "remote",
    "add",
    "origin",
    "https://github.com/byte271/project.git"
  ]);
  const asset = Buffer.from([9, 8, 7, 6]);
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const path = `${parsed.pathname}${parsed.search}`;
    if (path === "/repos/byte271/project") {
      return Response.json({ id: 1, full_name: "byte271/project" });
    }
    if (path === "/repos/byte271/project/releases?per_page=100") {
      return Response.json([
        {
          id: 2,
          tag_name: "v2"
        }
      ]);
    }
    if (path === "/repos/byte271/project/releases/2/assets?per_page=100") {
      return Response.json([
        {
          id: 3,
          name: "release.bin",
          size: asset.length,
          content_type: "application/octet-stream",
          url: "https://api.github.test/assets/3"
        }
      ]);
    }
    if (path === "/assets/3") {
      return new Response(asset);
    }
    return Response.json([]);
  };
  await saveArchive({
    source: fixture.repository,
    outputPath: fixture.archive,
    githubBaseUrl: "https://api.github.test",
    fetchImpl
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

  const download = await fetch(
    `${viewer.url}api/object?name=${encodeURIComponent("github/release-assets/3/release.bin")}`
  );
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition"), /release\.bin/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), asset);

  const bundle = await fetch(
    `${viewer.url}api/object?name=${encodeURIComponent("repository.bundle")}`
  );
  assert.equal(bundle.status, 400);
  await viewer.close();
});
