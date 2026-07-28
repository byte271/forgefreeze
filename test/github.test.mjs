import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";

import { collectGithubMetadata } from "../src/github.mjs";

test("collects every GitHub page and keeps issues separate from pull requests", async (context) => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({
      url: request.url,
      accept: request.headers.accept,
      version: request.headers["x-github-api-version"],
      authorization: request.headers.authorization
    });
    response.setHeader("Content-Type", "application/json");

    if (request.url === "/repos/byte271/project") {
      response.end(JSON.stringify({ id: 1, full_name: "byte271/project" }));
    } else if (request.url === "/repos/byte271/project/issues?state=all&per_page=100") {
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
    } else if (request.url === "/repos/byte271/project/pulls?state=all&per_page=100") {
      response.end(
        JSON.stringify([{ id: 11, number: 2, title: "Pull request", state: "closed" }])
      );
    } else if (request.url === "/repos/byte271/project/releases?per_page=100") {
      response.end(JSON.stringify([{ id: 20, name: "v1", tag_name: "v1" }]));
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "not found" }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());

  const metadata = await collectGithubMetadata(
    { owner: "byte271", repo: "project" },
    {
      token: "test-token",
      baseUrl: `http://127.0.0.1:${server.address().port}`
    }
  );

  assert.equal(metadata.get("repository").length, 1);
  assert.deepEqual(metadata.get("issues").map((item) => item.id), [10]);
  assert.deepEqual(metadata.get("pulls").map((item) => item.id), [11]);
  assert.deepEqual(metadata.get("releases").map((item) => item.id), [20]);
  assert.equal(requests.length, 5);
  assert.ok(requests.every((request) => request.accept === "application/vnd.github+json"));
  assert.ok(requests.every((request) => request.version === "2022-11-28"));
  assert.ok(requests.every((request) => request.authorization === "Bearer test-token"));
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
