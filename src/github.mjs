import { basename } from "node:path";

import { DEFAULT_GITHUB_API, GENERATOR } from "./constants.mjs";
import { parseLinkHeader } from "./util.mjs";

const API_VERSION = "2026-03-10";
const MAX_PAGES = 10_000;
const MAX_PULL_COMMITS = 250;
const MAX_PULL_FILES = 3_000;
const DEFAULT_CONCURRENCY = 4;

export async function collectGithubMetadata(
  { owner, repo },
  {
    token = process.env.GITHUB_TOKEN,
    baseUrl = DEFAULT_GITHUB_API,
    fetchImpl = globalThis.fetch,
    downloadAssets = true,
    concurrency = DEFAULT_CONCURRENCY
  } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("This runtime does not provide fetch");
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error("GitHub request concurrency must be an integer from 1 through 32");
  }

  const requestOptions = { token, fetchImpl };
  const root =
    `${baseUrl.replace(/\/+$/, "")}/repos/` +
    `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repository = await requestJson(root, requestOptions);
  const [rawIssues, pulls, releases, issueComments, pullReviewComments] =
    await Promise.all([
      requestAll(`${root}/issues?state=all&per_page=100`, requestOptions),
      requestAll(`${root}/pulls?state=all&per_page=100`, requestOptions),
      requestAll(`${root}/releases?per_page=100`, requestOptions),
      requestAll(`${root}/issues/comments?per_page=100`, requestOptions),
      requestAll(`${root}/pulls/comments?per_page=100`, requestOptions)
    ]);

  const issues = rawIssues.filter((issue) => !issue.pull_request);
  const pullCollections = await mapLimit(pulls, concurrency, async (pull) => {
    const pullNumber = requirePositiveInteger(pull.number, "pull request number");
    const [reviews, commits, files] = await Promise.all([
      requestAll(`${root}/pulls/${pullNumber}/reviews?per_page=100`, requestOptions),
      requestAll(`${root}/pulls/${pullNumber}/commits?per_page=100`, requestOptions),
      requestAll(`${root}/pulls/${pullNumber}/files?per_page=100`, requestOptions)
    ]);
    return { pullNumber, reviews, commits, files };
  });
  const releaseCollections = await mapLimit(releases, concurrency, async (release) => {
    const releaseId = stableId(release);
    const assets = await requestAll(
      `${root}/releases/${encodeURIComponent(releaseId)}/assets?per_page=100`,
      requestOptions
    );
    return { release, releaseId, assets };
  });

  const pullReviews = [];
  const pullCommits = [];
  const pullFiles = [];
  const limitedCommitPulls = [];
  const limitedFilePulls = [];
  for (const collection of pullCollections) {
    if (collection.commits.length >= MAX_PULL_COMMITS) {
      limitedCommitPulls.push(collection.pullNumber);
    }
    if (collection.files.length >= MAX_PULL_FILES) {
      limitedFilePulls.push(collection.pullNumber);
    }
    pullReviews.push(
      ...collection.reviews.map((record) =>
        withForgeFreeze(record, {
          record_id: `${collection.pullNumber}:${stableId(record)}`,
          pull_number: collection.pullNumber
        })
      )
    );
    pullCommits.push(
      ...collection.commits.map((record) =>
        withForgeFreeze(record, {
          record_id: `${collection.pullNumber}:${requireString(record.sha, "commit SHA")}`,
          pull_number: collection.pullNumber
        })
      )
    );
    pullFiles.push(
      ...collection.files.map((record, index) =>
        withForgeFreeze(record, {
          record_id:
            `${collection.pullNumber}:` +
            `${index}:${requireString(record.filename, "pull request filename")}`,
          pull_number: collection.pullNumber
        })
      )
    );
  }

  const decoratedIssueComments = issueComments.map((record) =>
    withForgeFreeze(record, {
      record_id: stableId(record),
      issue_number: numberFromApiUrl(record.issue_url, "issues")
    })
  );
  const decoratedReviewComments = pullReviewComments.map((record) =>
    withForgeFreeze(record, {
      record_id: stableId(record),
      pull_number: numberFromApiUrl(record.pull_request_url, "pulls")
    })
  );

  const releaseAssetRecords = [];
  const assetsToDownload = [];
  for (const { release, releaseId, assets } of releaseCollections) {
    for (const asset of assets) {
      const assetId = stableId(asset);
      const filename = safeAssetFilename(asset.name);
      const objectName = downloadAssets
        ? `github/release-assets/${assetId}/${filename}`
        : null;
      releaseAssetRecords.push(
        withForgeFreeze(asset, {
          record_id: `${releaseId}:${assetId}`,
          release_id: String(releaseId),
          release_tag: release.tag_name ?? null,
          object_name: objectName
        })
      );
      if (downloadAssets) {
        assetsToDownload.push({ asset, objectName });
      }
    }
  }

  const objects = downloadAssets
    ? await mapLimit(
        assetsToDownload,
        Math.min(concurrency, 2),
        async ({ asset, objectName }) => {
          const expectedSize = requireNonNegativeInteger(asset.size, "release asset size");
          const data = await requestBytes(requireString(asset.url, "release asset API URL"), {
            ...requestOptions,
            expectedSize
          });
          return {
            name: objectName,
            mediaType: asset.content_type || "application/octet-stream",
            data
          };
        }
      )
    : [];

  const records = new Map([
    ["repository", [repository]],
    ["issues", issues],
    ["issue_comments", decoratedIssueComments],
    ["pulls", pulls],
    ["pull_reviews", pullReviews],
    ["pull_review_comments", decoratedReviewComments],
    ["pull_commits", pullCommits],
    ["pull_files", pullFiles],
    ["releases", releases],
    ["release_assets", releaseAssetRecords]
  ]);

  const completeness = Object.fromEntries(
    [...records].map(([namespace, items]) => [
      namespace,
      { status: "complete", count: items.length }
    ])
  );
  if (limitedCommitPulls.length) {
    completeness.pull_commits = {
      status: "partial",
      count: pullCommits.length,
      reason: `GitHub caps the pull-commits endpoint at ${MAX_PULL_COMMITS} commits`,
      affected_pull_numbers: limitedCommitPulls
    };
  }
  if (limitedFilePulls.length) {
    completeness.pull_files = {
      status: "partial",
      count: pullFiles.length,
      reason: `GitHub caps the pull-files endpoint at ${MAX_PULL_FILES} files`,
      affected_pull_numbers: limitedFilePulls
    };
  }
  completeness.release_asset_bytes = {
    status: downloadAssets ? "complete" : "omitted",
    count: objects.length,
    reason: downloadAssets ? undefined : "disabled with --no-assets"
  };
  completeness.discussions = {
    status: "unsupported",
    count: 0,
    reason: `${GENERATOR} does not collect GitHub Discussions`
  };

  return {
    records,
    objects,
    collection: {
      provider: "github",
      api_version: API_VERSION,
      completeness
    }
  };
}

export async function requestAll(url, options = {}) {
  const items = [];
  const visited = new Set();
  let next = url;
  let pages = 0;

  while (next) {
    if (visited.has(next)) {
      throw new Error(`GitHub pagination loop detected at ${next}`);
    }
    if (pages >= MAX_PAGES) {
      throw new Error(`GitHub pagination exceeded ${MAX_PAGES} pages`);
    }
    visited.add(next);
    pages += 1;

    const { value, response } = await requestJsonWithResponse(next, options);
    if (!Array.isArray(value)) {
      throw new Error(`GitHub paginated endpoint did not return an array: ${next}`);
    }
    items.push(...value);
    next = parseLinkHeader(response.headers.get("link")).get("next") ?? null;
  }
  return items;
}

async function requestJson(url, options) {
  const { value } = await requestJsonWithResponse(url, options);
  return value;
}

async function requestJsonWithResponse(
  url,
  { token = process.env.GITHUB_TOKEN, fetchImpl = globalThis.fetch } = {}
) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: requestHeaders(token, "application/vnd.github+json"),
    redirect: "error"
  });
  const text = await response.text();

  if (!response.ok) {
    throw githubResponseError(response, url, text);
  }

  try {
    return { value: JSON.parse(text), response };
  } catch {
    throw new Error(`GitHub API returned invalid JSON for ${url}`);
  }
}

async function requestBytes(
  url,
  {
    token = process.env.GITHUB_TOKEN,
    fetchImpl = globalThis.fetch,
    expectedSize
  } = {}
) {
  let currentUrl = url;
  let includeToken = true;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      headers: requestHeaders(includeToken ? token : undefined, "application/octet-stream"),
      redirect: "manual"
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`GitHub release asset redirect has no Location header: ${currentUrl}`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      includeToken = false;
      continue;
    }
    if (!response.ok) {
      throw githubResponseError(response, currentUrl, await response.text());
    }
    return readExactBytes(response, expectedSize, url);
  }
  throw new Error(`GitHub release asset exceeded 5 redirects: ${url}`);
}

async function readExactBytes(response, expectedSize, url) {
  if (!response.body) {
    if (expectedSize === 0) {
      return Buffer.alloc(0);
    }
    throw new Error(`GitHub release asset response has no body: ${url}`);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = Buffer.from(value);
    total += chunk.length;
    if (total > expectedSize) {
      await reader.cancel();
      throw new Error(
        `GitHub release asset size mismatch for ${url}: expected ${expectedSize}, received more`
      );
    }
    chunks.push(chunk);
  }
  if (total !== expectedSize) {
    throw new Error(
      `GitHub release asset size mismatch for ${url}: expected ${expectedSize}, received ${total}`
    );
  }
  return Buffer.concat(chunks, total);
}

function requestHeaders(token, accept) {
  const headers = {
    Accept: accept,
    "User-Agent": GENERATOR,
    "X-GitHub-Api-Version": API_VERSION
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function githubResponseError(response, url, text) {
  const remaining = response.headers.get("x-ratelimit-remaining");
  const suffix = remaining === "0" ? " (GitHub API rate limit exhausted)" : "";
  return new Error(
    `GitHub API ${response.status} for ${url}${suffix}: ${text.slice(0, 500)}`
  );
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker())
  );
  return results;
}

function withForgeFreeze(record, metadata) {
  return {
    ...record,
    _forgefreeze: metadata
  };
}

function stableId(record) {
  const value =
    record?._forgefreeze?.record_id ??
    record?.id ??
    record?.node_id ??
    record?.number ??
    record?.url;
  if (value === undefined || value === null || value === "") {
    throw new Error("GitHub record has no stable identifier");
  }
  return String(value);
}

function numberFromApiUrl(value, segment) {
  if (typeof value !== "string") {
    return null;
  }
  const match = new RegExp(`/${segment}/(\\d+)(?:$|[/?#])`).exec(value);
  return match ? Number(match[1]) : null;
}

function safeAssetFilename(value) {
  const filename = basename(String(value ?? "release-asset"))
    .replaceAll(/[\u0000-\u001f\u007f]/g, "_")
    .replaceAll(/[\\/]/g, "_");
  return filename || "release-asset";
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`GitHub ${label} is missing`);
  }
  return value;
}

function requirePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`GitHub ${label} is invalid`);
  }
  return value;
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`GitHub ${label} is invalid`);
  }
  return value;
}
