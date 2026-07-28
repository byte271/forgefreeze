import { createHash } from "node:crypto";
import { extname, isAbsolute } from "node:path";

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalJson(value) {
  return JSON.stringify(sortJson(value));
}

function sortJson(value) {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }

  if (value !== null && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJson(value[key]);
    }
    return sorted;
  }

  return value;
}

export function validateArchivePath(path) {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error("Git tree contains an empty path");
  }
  if (path.includes("\0") || path.includes("\\")) {
    throw new Error(`Git tree contains an unsafe path: ${JSON.stringify(path)}`);
  }
  if (path.includes("\uFFFD")) {
    throw new Error("Git tree contains a path that is not valid UTF-8");
  }
  if (isAbsolute(path) || path.startsWith("/")) {
    throw new Error(`Git tree contains an absolute path: ${JSON.stringify(path)}`);
  }

  const components = path.split("/");
  if (components.some((component) => component === "" || component === "." || component === "..")) {
    throw new Error(`Git tree contains an unsafe path: ${JSON.stringify(path)}`);
  }
  return path;
}

export function isBinary(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  return sample.includes(0);
}

export function mediaTypeForPath(path, binary) {
  const extension = extname(path).toLowerCase();
  const known = {
    ".css": "text/css; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".gif": "image/gif",
    ".htm": "text/plain; charset=utf-8",
    ".html": "text/plain; charset=utf-8",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".toml": "text/plain; charset=utf-8",
    ".ts": "text/plain; charset=utf-8",
    ".tsx": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".xml": "application/xml; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8"
  };
  if (known[extension]) {
    return known[extension];
  }
  return binary ? "application/octet-stream" : "text/plain; charset=utf-8";
}

export function parseLinkHeader(header) {
  const links = new Map();
  if (!header) {
    return links;
  }

  for (const part of header.split(",")) {
    const match = part.trim().match(/^<([^>]+)>;\s*rel="([^"]+)"$/);
    if (match) {
      links.set(match[2], match[1]);
    }
  }
  return links;
}

export function parseNonNegativeInteger(value, label) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`${label} must be a non-negative integer`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new Error(`${label} is outside the supported range`);
  }
  return number;
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
