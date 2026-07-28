# Changelog

## 0.2.0 — 2026-07-28

- Preserve GitHub issue comments.
- Preserve pull-request reviews, inline review comments, commits, and changed
  files.
- Preserve release-asset metadata and bytes; add `--no-assets` for
  metadata-only collection.
- Store a canonical, per-namespace completeness report.
- Conservatively flag GitHub's pull-commit and pull-file endpoint caps.
- Verify object totals and bidirectional release-asset references.
- Expose every metadata namespace and release-asset downloads in the offline
  viewer.
- Retain read compatibility with format-v1 archives produced by v0.1.0.

## 0.1.0 — 2026-07-28

- Initial format-v1 archive writer, verifier, inspector, viewer, and restorer.
- Full `git bundle --all`, browsable `HEAD` snapshot, and core GitHub metadata.
