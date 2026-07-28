export const APP_ID = 0x464f5247;
export const FORMAT_NAME = "forgefreeze";
export const FORMAT_VERSION = 1;
export const GENERATOR = "forgefreeze/0.1.0";
export const DEFAULT_GITHUB_API = "https://api.github.com";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 0;

export const REQUIRED_META_KEYS = Object.freeze([
  "format",
  "format_version",
  "generator",
  "created_at",
  "source_kind",
  "source_locator",
  "head_oid",
  "head_ref"
]);
