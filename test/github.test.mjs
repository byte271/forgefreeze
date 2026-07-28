import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";

import { collectGithubMetadata } from "../src/github.mjs";

test("collects paginated GitHub history and release asset bytes", async (context) => {
  const requests = [];
  const assetBytes = Buffer.from([0, 1, 2, 255]);
  const server = createServer((request, response) => {
    requests.push({
      url: request.url,
      accept: request.headers.accept,
      version: request.headers["x-github-api-version"],
      authorization: request.headers.authorization
    });
    response.setHeader("Content-Type", "application/json");

    const root = "/repos/byte271/project";
    if (request.url === root) {
      response.end(JSON.stringify({ id: 1, full_name: "byte271/project" }));
    } else if (request.url === `${root}/issues?state=all&per_page=100`) {
      response.setHeader(
        "Link",
        `<http://127.0.0.1:${server.address().port}/issues-page-2>; rel="next"`
      );
      response.end(
        JSON.stringify([{ id: 10, number: 1, title: "Real issue", state: "open" }])
      );
    } else if (request.url === "/issues-page-2") {
      response.end(
        JSON.stringify([
          {
            id: 11,
            number: 2,
            title: "Pull request mirrored by issues API",
            pull_request: { url: "example" }
          }
        ])
      );
    } else if (request.url === `${root}/pulls?state=all&per_page=100`) {
      response.end(
        JSON.stringify([{ id: 11, number: 2, title: "Pull request", state: "closed" }])
      );
    } else if (request.url === `${root}/releases?per_page=100`) {
      response.end(
        JSON.stringify([
          {
            id: 20,
            name: "v1",
            tag_name: "v1"
          }
        ])
      );
    } else if (request.url === `${root}/releases/20/assets?per_page=100`) {
      response.end(
        JSON.stringify([
          {
            id: 21,
            name: "project.zip",
            size: assetBytes.length,
            content_type: "application/zip",
            url: `http://127.0.0.1:${server.address().port}/assets/21`
          }
        ])
      );
    } else if (request.url === `${root}/issues/comments?per_page=100`) {
      response.end(
        JSON.stringify([
          {
            id: 30,
            issue_url: `http://127.0.0.1:${server.address().port}${root}/issues/1`,
            body: "Issue conversation",
            user: { login: "octocat" }
          }
        ])
      );
    } else if (request.url === `${root}/pulls/comments?per_page=100`) {
      response.end(
        JSON.stringify([
          {
            id: 31,
            pull_request_url: `http://127.0.0.1:${server.address().port}${root}/pulls/2`,
            body: "Inline review comment"
          }
        ])
      );
    } else if (request.url === `${root}/pulls/2/reviews?per_page=100`) {
      response.end(JSON.stringify([{ id: 40, state: "APPROVED", body: "Ship it" }]));
    } else if (request.url === `${root}/pulls/2/commits?per_page=100`) {
      response.end(
        JSON.stringify([{ sha: "abc123", commit: { message: "Feature commit" } }])
      );
    } else if (request.url === `${root}/pulls/2/files?per_page=100`) {
      response.end(JSON.stringify([{ filename: "src/feature.js", status: "added" }]));
    } else if (request.url === "/assets/21") {
      response.statusCode = 302;
      response.setHeader(
        "Location",
        `http://127.0.0.1:${server.address().port}/download/21`
      );
      response.end();
    } else if (request.url === "/download/21") {
      response.setHeader("Content-Type", "application/octet-stream");
      response.end(assetBytes);
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "not found" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const snapshot = await collectGithubMetadata(
    { owner: "byte271", repo: "project" },
    {
      token: "test-token",
      baseUrl: `http://127.0.0.1:${server.address().port}`
    }
  );

  assert.equal(snapshot.records.get("repository").length, 1);
  assert.deepEqual(snapshot.records.get("issues").map((item) => item.id), [10]);
  assert.deepEqual(snapshot.records.get("pulls").map((item) => item.id), [11]);
  assert.equal(snapshot.records.get("issue_comments")[0]._forgefreeze.issue_number, 1);
  assert.equal(snapshot.records.get("pull_reviews")[0]._forgefreeze.pull_number, 2);
  assert.equal(snapshot.records.get("pull_review_comments")[0]._forgefreeze.pull_number, 2);
  assert.equal(snapshot.records.get("pull_commits")[0]._forgefreeze.record_id, "2:abc123");
  assert.equal(snapshot.records.get("pull_files")[0]._forgefreeze.pull_number, 2);
  assert.equal(snapshot.records.get("release_assets")[0]._forgefreeze.release_tag, "v1");
  assert.equal(snapshot.objects.length, 1);
  assert.deepEqual(snapshot.objects[0].data, assetBytes);
  assert.equal(snapshot.collection.completeness.release_asset_bytes.status, "complete");
  assert.equal(snapshot.collection.completeness.discussions.status, "unsupported");

  assert.equal(requests.length, 13);
  const jsonRequests = requests.filter(
    (request) => !["/assets/21", "/download/21"].includes(request.url)
  );
  assert.ok(
    jsonRequests.every((request) => request.accept === "application/vnd.github+json")
  );
  assert.ok(requests.every((request) => request.version === "2026-03-10"));
  assert.ok(jsonRequests.every((request) => request.authorization === "Bearer test-token"));
  assert.equal(requests.find((request) => request.url === "/assets/21").accept, "application/octet-stream");
  assert.equal(
    requests.find((request) => request.url === "/assets/21").authorization,
    "Bearer test-token"
  );
  assert.equal(
    requests.find((request) => request.url === "/download/21").authorization,
    undefined
  );
});

test("can preserve release-asset metadata without downloading bytes", async () => {
  let assetRequested = false;
  const fetchImpl = async (url) => {
    const path = new URL(url).pathname;
    let value;
    if (path === "/repos/byte271/project") {
      value = { id: 1, full_name: "byte271/project" };
    } else if (path.endsWith("/releases")) {
      value = [
        {
          id: 2,
          tag_name: "v1"
        }
      ];
    } else if (path.endsWith("/releases/2/assets")) {
      value = [
        {
          id: 3,
          name: "build.tgz",
          size: 99,
          url: "https://api.github.test/assets/3"
        }
      ];
    } else if (path === "/assets/3") {
      assetRequested = true;
      return new Response(Buffer.alloc(99));
    } else {
      value = [];
    }
    return new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json" }
    });
  };

  const snapshot = await collectGithubMetadata(
    { owner: "byte271", repo: "project" },
    {
      baseUrl: "https://api.github.test",
      fetchImpl,
      downloadAssets: false
    }
  );
  assert.equal(assetRequested, false);
  assert.equal(snapshot.objects.length, 0);
  assert.equal(
    snapshot.records.get("release_assets")[0]._forgefreeze.object_name,
    null
  );
  assert.equal(snapshot.collection.completeness.release_asset_bytes.status, "omitted");
});

test("marks provider-capped pull data partial instead of overstating completeness", async () => {
  const commits = Array.from({ length: 250 }, (_, index) => ({
    sha: `commit-${index}`,
    commit: { message: `Commit ${index}` }
  }));
  const fetchImpl = async (url) => {
    const parsed = new URL(url);
    const path = `${parsed.pathname}${parsed.search}`;
    if (path === "/repos/byte271/project") {
      return Response.json({ id: 1, full_name: "byte271/project" });
    }
    if (path === "/repos/byte271/project/pulls?state=all&per_page=100") {
      return Response.json([{ id: 2, number: 7, title: "Large pull request" }]);
    }
    if (path === "/repos/byte271/project/pulls/7/commits?per_page=100") {
      return Response.json(commits);
    }
    return Response.json([]);
  };

  const snapshot = await collectGithubMetadata(
    { owner: "byte271", repo: "project" },
    { baseUrl: "https://api.github.test", fetchImpl }
  );
  assert.equal(snapshot.records.get("pull_commits").length, 250);
  assert.deepEqual(
    snapshot.collection.completeness.pull_commits.affected_pull_numbers,
    [7]
  );
  assert.equal(snapshot.collection.completeness.pull_commits.status, "partial");
});

test("fails on malformed provider JSON", async (context) => {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end("{broken");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  await assert.rejects(
    collectGithubMetadata(
      { owner: "byte271", repo: "project" },
      { baseUrl: `http://127.0.0.1:${server.address().port}` }
    ),
    /invalid JSON/
  );
});
