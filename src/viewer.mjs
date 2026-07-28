import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";

import { DEFAULT_HOST, DEFAULT_PORT } from "./constants.mjs";
import {
  assertArchiveHeader,
  openArchiveReadonly,
  readManifest
} from "./archive.mjs";

const MAX_RESULTS = 500;

export async function startViewer(
  archivePath,
  {
    host = DEFAULT_HOST,
    port = DEFAULT_PORT,
    openBrowser = true
  } = {}
) {
  const absolutePath = resolve(archivePath);
  const database = openArchiveReadonly(absolutePath);
  assertArchiveHeader(database);

  const server = createServer((request, response) => {
    handleRequest(database, request, response);
  });
  server.on("close", () => database.close());
  server.listen(port, host);
  await once(server, "listening");

  const address = server.address();
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const url = `http://${displayHost}:${address.port}/`;
  if (openBrowser) {
    launchBrowser(url);
  }

  return {
    server,
    url,
    close: async () => {
      server.close();
      await once(server, "close");
    }
  };
}

function handleRequest(database, request, response) {
  setSecurityHeaders(response);

  try {
    if (request.method !== "GET") {
      return sendJson(response, 405, { error: "Method not allowed" });
    }

    const url = new URL(request.url, "http://localhost");
    switch (url.pathname) {
      case "/":
        return send(response, 200, "text/html; charset=utf-8", VIEWER_HTML);
      case "/api/summary":
        return sendJson(response, 200, archiveSummary(database));
      case "/api/tree":
        return sendJson(response, 200, listTree(database, url.searchParams.get("q") ?? ""));
      case "/api/blob":
        return sendBlob(database, response, url.searchParams.get("path"));
      case "/api/object":
        return sendObject(database, response, url.searchParams.get("name"));
      case "/api/records":
        return sendJson(
          response,
          200,
          listRecords(
            database,
            url.searchParams.get("namespace"),
            url.searchParams.get("q") ?? ""
          )
        );
      case "/api/search":
        return sendJson(response, 200, searchArchive(database, url.searchParams.get("q") ?? ""));
      default:
        return sendJson(response, 404, { error: "Not found" });
    }
  } catch (error) {
    return sendJson(response, 500, { error: error.message });
  }
}

function archiveSummary(database) {
  const manifest = readManifest(database);
  const namespaces = database
    .prepare(
      "SELECT namespace, count(*) AS count FROM records GROUP BY namespace ORDER BY namespace"
    )
    .all()
    .map((row) => ({ namespace: row.namespace, count: Number(row.count) }));
  return {
    manifest,
    counts: {
      files: Number(database.prepare("SELECT count(*) AS count FROM entries").get().count),
      records: Number(database.prepare("SELECT count(*) AS count FROM records").get().count),
      objects: Number(database.prepare("SELECT count(*) AS count FROM objects").get().count),
      commits: Number(manifest.commit_count ?? 0),
      refs: Number(manifest.ref_count ?? 0)
    },
    namespaces
  };
}

function listTree(database, query) {
  const normalized = query.trim().toLowerCase();
  const rows = normalized
    ? database
        .prepare(
          `SELECT path, mode, media_type, size, is_binary, sha256
           FROM entries
           WHERE lower(path) LIKE ? ESCAPE '\\'
           ORDER BY path
           LIMIT ?`
        )
        .all(`%${escapeLike(normalized)}%`, MAX_RESULTS)
    : database
        .prepare(
          `SELECT path, mode, media_type, size, is_binary, sha256
           FROM entries
           ORDER BY path
           LIMIT ?`
        )
        .all(MAX_RESULTS);

  return rows.map((row) => ({
    ...row,
    size: Number(row.size),
    is_binary: Boolean(row.is_binary)
  }));
}

function sendBlob(database, response, path) {
  if (!path) {
    return sendJson(response, 400, { error: "Missing path" });
  }
  const row = database
    .prepare("SELECT path, size, is_binary, data FROM entries WHERE path = ?")
    .get(path);
  if (!row) {
    return sendJson(response, 404, { error: "File not found" });
  }

  if (row.is_binary) {
    const filename = row.path.split("/").at(-1);
    response.setHeader(
      "Content-Disposition",
      `attachment; filename="${safeFilename(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    return send(response, 200, "application/octet-stream", row.data);
  }
  return send(response, 200, "text/plain; charset=utf-8", row.data);
}

function sendObject(database, response, name) {
  if (!name || !name.startsWith("github/release-assets/")) {
    return sendJson(response, 400, { error: "Invalid downloadable object" });
  }
  const row = database
    .prepare("SELECT name, media_type, data FROM objects WHERE name = ?")
    .get(name);
  if (!row) {
    return sendJson(response, 404, { error: "Object not found" });
  }

  const filename = row.name.split("/").at(-1);
  response.setHeader(
    "Content-Disposition",
    `attachment; filename="${safeFilename(filename)}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  );
  return send(response, 200, row.media_type, row.data);
}

function listRecords(database, namespace, query) {
  if (!namespace || !/^[a-z][a-z0-9_-]{0,63}$/.test(namespace)) {
    throw new Error("Invalid record namespace");
  }

  const normalized = query.trim().toLowerCase();
  const rows = normalized
    ? database
        .prepare(
          `SELECT namespace, record_id, number, title, state, updated_at, payload
           FROM records
           WHERE namespace = ?
             AND (lower(coalesce(title, '')) LIKE ? ESCAPE '\\'
               OR lower(payload) LIKE ? ESCAPE '\\')
           ORDER BY coalesce(number, 0) DESC, updated_at DESC
           LIMIT ?`
        )
        .all(
          namespace,
          `%${escapeLike(normalized)}%`,
          `%${escapeLike(normalized)}%`,
          MAX_RESULTS
        )
    : database
        .prepare(
          `SELECT namespace, record_id, number, title, state, updated_at, payload
           FROM records
           WHERE namespace = ?
           ORDER BY coalesce(number, 0) DESC, updated_at DESC
           LIMIT ?`
        )
        .all(namespace, MAX_RESULTS);

  return rows.map((row) => ({
    namespace: row.namespace,
    record_id: row.record_id,
    number: row.number === null ? null : Number(row.number),
    title: row.title,
    state: row.state,
    updated_at: row.updated_at,
    payload: JSON.parse(row.payload)
  }));
}

function searchArchive(database, query) {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return { files: [], records: [] };
  }
  const pattern = `%${escapeLike(normalized)}%`;
  const files = database
    .prepare(
      `SELECT path, size, is_binary
       FROM entries
       WHERE lower(path) LIKE ? ESCAPE '\\'
       ORDER BY path
       LIMIT 100`
    )
    .all(pattern)
    .map((row) => ({
      path: row.path,
      size: Number(row.size),
      is_binary: Boolean(row.is_binary)
    }));
  const records = database
    .prepare(
      `SELECT namespace, record_id, number, title, state, updated_at
       FROM records
       WHERE lower(coalesce(title, '')) LIKE ? ESCAPE '\\'
          OR lower(payload) LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT 100`
    )
    .all(pattern, pattern)
    .map((row) => ({
      ...row,
      number: row.number === null ? null : Number(row.number)
    }));
  return { files, records };
}

function setSecurityHeaders(response) {
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Cache-Control", "no-store");
}

function sendJson(response, status, value) {
  send(response, status, "application/json; charset=utf-8", JSON.stringify(value));
}

function send(response, status, contentType, body) {
  response.statusCode = status;
  response.setHeader("Content-Type", contentType);
  response.end(body);
}

function escapeLike(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function safeFilename(path) {
  const fallback = path
    .replaceAll(/[^\x20-\x7e]/g, "_")
    .replaceAll(/["\\]/g, "_");
  return fallback || "archive-file";
}

function launchBrowser(url) {
  let command;
  let args;
  if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else if (process.platform === "win32") {
    command = "cmd";
    args = ["/d", "/s", "/c", "start", "", url];
  } else {
    command = "xdg-open";
    args = [url];
  }

  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.on("error", () => {});
  child.unref();
}

const VIEWER_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>ForgeFreeze Archive</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0d10;
      --panel: #11151a;
      --panel-2: #161b22;
      --line: #2a313b;
      --text: #f4f7fb;
      --muted: #9099a6;
      --accent: #ff9d3d;
      --accent-2: #ffd08a;
      --green: #45d483;
      --radius: 15px;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      background:
        radial-gradient(circle at 12% -10%, rgba(255, 157, 61, .16), transparent 28rem),
        var(--bg);
      color: var(--text);
    }
    button, input { font: inherit; }
    .shell {
      width: min(1400px, calc(100% - 32px));
      margin: 0 auto;
      padding: 30px 0 60px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 20px;
      margin-bottom: 24px;
    }
    .brand { display: flex; align-items: center; gap: 13px; }
    .mark {
      display: grid;
      place-items: center;
      width: 42px;
      height: 42px;
      border: 1px solid rgba(255, 208, 138, .35);
      border-radius: 12px;
      background: linear-gradient(145deg, #ffb35f, #e36a17);
      color: #1a0c02;
      font-weight: 900;
      box-shadow: 0 10px 32px rgba(227, 106, 23, .25);
    }
    .brand h1 { margin: 0; font-size: 18px; letter-spacing: -.02em; }
    .brand p { margin: 3px 0 0; color: var(--muted); font-size: 12px; }
    .verified {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 8px 11px;
      border: 1px solid rgba(69, 212, 131, .28);
      border-radius: 999px;
      color: #a7f3c6;
      background: rgba(69, 212, 131, .08);
      font-size: 12px;
    }
    .hero {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 24px;
      padding: 25px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: linear-gradient(135deg, rgba(22, 27, 34, .96), rgba(15, 18, 23, .96));
      box-shadow: 0 22px 65px rgba(0, 0, 0, .28);
    }
    .hero h2 { margin: 0 0 8px; font-size: clamp(24px, 4vw, 38px); letter-spacing: -.045em; }
    .hero .sub { margin: 0; color: var(--muted); }
    .scope {
      margin: 12px 0 0;
      padding: 11px 14px;
      border: 1px solid var(--line);
      border-radius: 11px;
      color: var(--muted);
      background: rgba(17, 21, 26, .72);
      font-size: 12px;
    }
    .scope .partial { color: var(--accent-2); }
    .oid {
      margin-top: 18px;
      color: var(--accent-2);
      font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .stats { display: grid; grid-template-columns: repeat(4, minmax(82px, 1fr)); gap: 10px; }
    .stat {
      min-width: 92px;
      padding: 14px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: rgba(5, 7, 9, .35);
    }
    .stat strong { display: block; font-size: 21px; letter-spacing: -.035em; }
    .stat span { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .08em; }
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      margin-top: 22px;
    }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab {
      padding: 9px 13px;
      border: 1px solid transparent;
      border-radius: 10px;
      color: var(--muted);
      background: transparent;
      cursor: pointer;
    }
    .tab:hover { color: var(--text); background: var(--panel); }
    .tab.active {
      color: var(--text);
      border-color: var(--line);
      background: var(--panel-2);
    }
    .search {
      width: min(360px, 100%);
      padding: 10px 13px;
      border: 1px solid var(--line);
      border-radius: 11px;
      outline: none;
      color: var(--text);
      background: var(--panel);
    }
    .search:focus { border-color: rgba(255, 157, 61, .7); box-shadow: 0 0 0 3px rgba(255, 157, 61, .1); }
    .workspace {
      display: grid;
      grid-template-columns: minmax(280px, 38%) minmax(0, 1fr);
      min-height: 600px;
      margin-top: 12px;
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--panel);
    }
    .list { border-right: 1px solid var(--line); overflow: auto; }
    .list-head {
      position: sticky;
      top: 0;
      z-index: 2;
      padding: 12px 15px;
      border-bottom: 1px solid var(--line);
      color: var(--muted);
      background: rgba(17, 21, 26, .94);
      backdrop-filter: blur(10px);
      font-size: 12px;
    }
    .row {
      width: 100%;
      padding: 13px 15px;
      border: 0;
      border-bottom: 1px solid rgba(42, 49, 59, .65);
      color: var(--text);
      background: transparent;
      text-align: left;
      cursor: pointer;
    }
    .row:hover, .row.active { background: rgba(255, 157, 61, .07); }
    .row.active { box-shadow: inset 3px 0 var(--accent); }
    .row-title {
      display: block;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 13px;
    }
    .row-meta { display: flex; gap: 9px; margin-top: 6px; color: var(--muted); font-size: 11px; }
    .state { color: #a7f3c6; }
    .detail { min-width: 0; overflow: auto; background: #0d1014; }
    .detail-head {
      position: sticky;
      top: 0;
      z-index: 1;
      display: flex;
      justify-content: space-between;
      gap: 16px;
      padding: 13px 17px;
      border-bottom: 1px solid var(--line);
      color: var(--muted);
      background: rgba(13, 16, 20, .94);
      backdrop-filter: blur(10px);
      font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    pre {
      margin: 0;
      padding: 22px;
      tab-size: 2;
      color: #dbe4ef;
      font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .record { padding: 28px; }
    .record h3 { margin: 0 0 8px; font-size: 25px; letter-spacing: -.03em; }
    .record .body { color: #c6cfda; line-height: 1.65; white-space: pre-wrap; }
    .download {
      display: inline-flex;
      margin: 18px 0 4px;
      padding: 9px 13px;
      border: 1px solid rgba(255, 157, 61, .42);
      border-radius: 9px;
      color: var(--accent-2);
      text-decoration: none;
      background: rgba(255, 157, 61, .08);
    }
    details { margin-top: 24px; border-top: 1px solid var(--line); padding-top: 18px; }
    summary { color: var(--muted); cursor: pointer; }
    details pre { margin-top: 10px; padding: 16px; border-radius: 10px; background: #090b0e; }
    .empty { display: grid; place-items: center; min-height: 350px; padding: 30px; color: var(--muted); text-align: center; }
    @media (max-width: 900px) {
      .hero { grid-template-columns: 1fr; }
      .toolbar { align-items: stretch; flex-direction: column; }
      .search { width: 100%; }
      .workspace { grid-template-columns: 1fr; }
      .list { max-height: 330px; border-right: 0; border-bottom: 1px solid var(--line); }
    }
    @media (max-width: 560px) {
      .shell { width: min(100% - 18px, 1400px); padding-top: 16px; }
      header { align-items: flex-start; }
      .verified { display: none; }
      .stats { grid-template-columns: repeat(2, 1fr); }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header>
      <div class="brand">
        <div class="mark">F</div>
        <div><h1>ForgeFreeze</h1><p>One project. One offline archive.</p></div>
      </div>
      <div class="verified">● Read-only archive</div>
    </header>

    <section class="hero">
      <div>
        <h2 id="repo-name">Opening archive…</h2>
        <p class="sub" id="source"></p>
        <div class="oid" id="oid"></div>
      </div>
      <div class="stats">
        <div class="stat"><strong id="files">—</strong><span>Files</span></div>
        <div class="stat"><strong id="commits">—</strong><span>Commits</span></div>
        <div class="stat"><strong id="refs">—</strong><span>Refs</span></div>
        <div class="stat"><strong id="records">—</strong><span>Records</span></div>
      </div>
    </section>
    <div class="scope" id="scope">Reading collection completeness…</div>

    <div class="toolbar">
      <nav class="tabs" id="tabs"></nav>
      <input class="search" id="search" type="search" placeholder="Filter this archive…" autocomplete="off">
    </div>

    <section class="workspace">
      <div class="list"><div class="list-head" id="list-head">Files</div><div id="items"></div></div>
      <div class="detail" id="detail"><div class="empty">Choose an item to inspect it.</div></div>
    </section>
  </main>

  <script>
    const state = { summary: null, tab: "files", rows: [], selected: null };
    const $ = (id) => document.getElementById(id);
    const formatNumber = new Intl.NumberFormat();

    function node(tag, className, text) {
      const element = document.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined && text !== null) element.textContent = String(text);
      return element;
    }

    async function json(url) {
      const response = await fetch(url);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Request failed");
      return body;
    }

    async function boot() {
      state.summary = await json("/api/summary");
      const manifest = state.summary.manifest;
      const name = manifest.github_owner && manifest.github_repository
        ? manifest.github_owner + "/" + manifest.github_repository
        : manifest.source_locator.split(/[\\\\/]/).filter(Boolean).at(-1);
      $("repo-name").textContent = name;
      $("source").textContent = "Frozen " + new Date(manifest.created_at).toLocaleString() + " · " + manifest.head_ref;
      $("oid").textContent = manifest.head_oid;
      for (const key of ["files", "commits", "refs", "records"]) {
        $(key).textContent = formatNumber.format(state.summary.counts[key]);
      }
      renderCompleteness(manifest);
      renderTabs();
      await selectTab("files");
    }

    function renderTabs() {
      const namespaces = new Set(state.summary.namespaces.map((item) => item.namespace));
      const labels = {
        repository: "Repository",
        issues: "Issues",
        issue_comments: "Issue comments",
        pulls: "Pull requests",
        pull_reviews: "PR reviews",
        pull_review_comments: "Review comments",
        pull_commits: "PR commits",
        pull_files: "PR files",
        releases: "Releases",
        release_assets: "Release assets"
      };
      const tabs = [
        ["files", "Files"],
        ...Object.entries(labels).filter(([key]) => namespaces.has(key))
      ];
      $("tabs").replaceChildren(...tabs.map(([key, label]) => {
        const button = node("button", "tab" + (key === state.tab ? " active" : ""), label);
        button.type = "button";
        button.addEventListener("click", () => selectTab(key));
        return button;
      }));
    }

    function renderCompleteness(manifest) {
      let collection;
      try {
        collection = JSON.parse(manifest.metadata_collection || "{}");
      } catch {
        $("scope").textContent = "Collection completeness is unavailable in this older archive.";
        return;
      }
      const statuses = Object.entries(collection.completeness || {});
      const limited = statuses.filter(([, value]) => value.status !== "complete");
      if (!limited.length) {
        $("scope").textContent = "GitHub metadata and release assets: complete for the declared v0.2 scope.";
        return;
      }
      $("scope").replaceChildren(
        node("span", "partial", "Declared limits: "),
        document.createTextNode(
          limited.map(([name, value]) => name + " — " + value.status + (value.reason ? " (" + value.reason + ")" : "")).join(" · ")
        )
      );
    }

    async function selectTab(tab) {
      state.tab = tab;
      state.selected = null;
      $("search").value = "";
      renderTabs();
      await loadRows("");
    }

    async function loadRows(query) {
      const url = state.tab === "files"
        ? "/api/tree?q=" + encodeURIComponent(query)
        : "/api/records?namespace=" + encodeURIComponent(state.tab) + "&q=" + encodeURIComponent(query);
      state.rows = await json(url);
      $("list-head").textContent = (state.tab === "files" ? "Files" : state.tab) + " · " + state.rows.length;
      renderRows();
      $("detail").replaceChildren(node("div", "empty", state.rows.length ? "Choose an item to inspect it." : "No matching items."));
    }

    function renderRows() {
      const rows = state.rows.map((row, index) => {
        const button = node("button", "row");
        button.type = "button";
        const title = state.tab === "files"
          ? row.path
          : (row.number ? "#" + row.number + " " : "") + (row.title || row.record_id);
        button.append(node("span", "row-title", title));
        const meta = node("span", "row-meta");
        if (state.tab === "files") {
          meta.append(node("span", "", humanBytes(row.size)), node("span", "", row.mode));
          if (row.is_binary) meta.append(node("span", "", "binary"));
        } else {
          if (row.state) meta.append(node("span", "state", row.state));
          if (row.updated_at) meta.append(node("span", "", new Date(row.updated_at).toLocaleDateString()));
        }
        button.append(meta);
        button.addEventListener("click", () => selectRow(index, button));
        return button;
      });
      $("items").replaceChildren(...rows);
    }

    async function selectRow(index, button) {
      document.querySelectorAll(".row.active").forEach((item) => item.classList.remove("active"));
      button.classList.add("active");
      const row = state.rows[index];
      state.selected = row;
      if (state.tab === "files") {
        if (row.is_binary) {
          $("detail").replaceChildren(node("div", "empty", "Binary file · " + humanBytes(row.size)));
          return;
        }
        const response = await fetch("/api/blob?path=" + encodeURIComponent(row.path));
        if (!response.ok) throw new Error("Could not read file");
        const head = node("div", "detail-head");
        head.append(node("span", "", row.path), node("span", "", humanBytes(row.size)));
        $("detail").replaceChildren(head, node("pre", "", await response.text()));
        return;
      }
      renderRecord(row);
    }

    function renderRecord(row) {
      const payload = row.payload || {};
      const box = node("article", "record");
      box.append(node("h3", "", row.title || payload.name || row.record_id));
      const meta = node("div", "row-meta");
      if (row.state) meta.append(node("span", "state", row.state));
      if (row.updated_at) meta.append(node("span", "", new Date(row.updated_at).toLocaleString()));
      box.append(meta);
      const body = payload.body || payload.description || "";
      box.append(node("p", "body", body || "No description was stored."));
      const objectName = payload._forgefreeze && payload._forgefreeze.object_name;
      if (objectName) {
        const link = node("a", "download", "Download archived asset");
        link.href = "/api/object?name=" + encodeURIComponent(objectName);
        box.append(link);
      }
      const details = node("details");
      details.append(node("summary", "", "Archived JSON"));
      details.append(node("pre", "", JSON.stringify(payload, null, 2)));
      box.append(details);
      $("detail").replaceChildren(box);
    }

    function humanBytes(bytes) {
      if (bytes < 1024) return bytes + " B";
      const units = ["KiB", "MiB", "GiB"];
      let value = bytes;
      let unit = -1;
      do { value /= 1024; unit += 1; } while (value >= 1024 && unit < units.length - 1);
      return value.toFixed(value >= 10 ? 1 : 2) + " " + units[unit];
    }

    let timer;
    $("search").addEventListener("input", (event) => {
      clearTimeout(timer);
      timer = setTimeout(() => loadRows(event.target.value), 140);
    });

    boot().catch((error) => {
      $("detail").replaceChildren(node("div", "empty", error.message));
    });
  </script>
</body>
</html>`;
