# Security policy

## Supported versions

Only the newest released version receives security fixes during the format
preview.

## Reporting a vulnerability

Do not open a public issue for a vulnerability that could expose private
repository data, execute archived content, or bypass archive verification.
Send a private report to the repository owner and include:

- the affected version;
- a minimal reproducer;
- the expected and actual behavior;
- whether untrusted archive content is required.

## Archive trust

A successful `forgefreeze verify` proves that stored objects match the
digests recorded inside the same archive and that SQLite reports no structural
corruption. It does not prove who created the archive. Publisher signatures
and transparency-log integration are intentionally reserved for a later
format-compatible release.

Treat unsigned archives as untrusted input. The viewer never interprets stored
HTML and serves source files as plain text or binary downloads.
