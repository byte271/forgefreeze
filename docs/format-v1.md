# ForgeFreeze container format v1

## Container

A `.forge` file is a SQLite 3 database.

| SQLite property | Value |
| --- | --- |
| `application_id` | `0x464F5247` (`FORG`) |
| `user_version` | `1` |
| page size | `4096` |
| text encoding | UTF-8 |

Readers must reject a different `application_id` or a `user_version` newer than
they support.

## Tables

### `meta`

String key/value manifest. Required keys:

- `format`
- `format_version`
- `generator`
- `created_at`
- `source_kind`
- `source_locator`
- `head_oid`
- `head_ref`

`metadata_namespaces` records which provider collections completed, including
empty collections. `metadata_counts` records the exact row count for each one.

### `objects`

Large named objects. Version 1 requires `repository.bundle`, a Git bundle
created with `--all`.

Each row records media type, byte size, SHA-256, and raw bytes.

### `entries`

Files and Gitlinks in the `HEAD` tree. Each row records the Git path, mode, Git
object ID, byte size, binary flag, SHA-256, and raw bytes. A Gitlink stores its
target object ID followed by a newline as UTF-8 data; its full submodule
repository is outside the parent Git repository.

Paths are relative UTF-8 Git paths. Absolute paths, empty components, `.` and
`..` components, NUL bytes, backslashes, and invalid UTF-8 are forbidden.

### `records`

Canonical JSON provider records. The composite primary key is
`(namespace, record_id)`. Version 1 defines:

- `repository`
- `issues`
- `pulls`
- `releases`

The payload SHA-256 covers the exact UTF-8 bytes stored in `payload`.

## Integrity

Readers must run `PRAGMA integrity_check`, validate required manifest values,
and recompute SHA-256 for every row in `objects`, `entries`, and `records`.

Integrity is not publisher authenticity. A later release may attach signatures
without altering version 1 content.

## Compatibility

New record namespaces and optional manifest keys may be added within version 1.
Removing required fields, changing path rules, or changing digest semantics
requires a new format version.
