import { DEFAULT_GITHUB_API } from "./constants.mjs";
import { parseLinkHeader } from "./util.mjs";

const API_VERSION = "2022-11-28";
const MAX_PAGES = 10_000;

export async function collectGithubMetadata(
  { owner, repo },
  {
    token = process.env.GITHUB_TOKEN,
    baseUrl = DEFAULT_GITHUB_API,
    fetchImpl = globalThis.fetch
  } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("This runtime does not provide fetch");
  }

  const root = `${baseUrl.replace(/\/+$/, "")}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const repository = await requestJson(root, { token, fetchImpl });
  const [rawIssues, pulls, releases] = await Promise.all([
    requestAll(`${root}/issues?state=all&per_page=100`, { token, fetchImpl }),
    requestAll(`${root}/pulls?state=all&per_page=100`, { token, fetchImpl }),
    requestAll(`${root}/releases?per_page=100`, { token, fetchImpl })
  ]);

  const issues = rawIssues.filter((issue) => !issue.pull_request);
  return new Map([
    ["repository", [repository]],
    ["issues", issues],
    ["pulls", pulls],
    ["releases", releases]
  ]);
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
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "forgefreeze/0.1.0",
    "X-GitHub-Api-Version": API_VERSION
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "error"
  });
  const text = await response.text();

  if (!response.ok) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const suffix = remaining === "0" ? " (GitHub API rate limit exhausted)" : "";
    throw new Error(`GitHub API ${response.status} for ${url}${suffix}: ${text.slice(0, 500)}`);
  }

  try {
    return { value: JSON.parse(text), response };
  } catch {
    throw new Error(`GitHub API returned invalid JSON for ${url}`);
  }
}
