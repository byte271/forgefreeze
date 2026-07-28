# ForgeFreeze

ForgeFreeze stores a software project in one verifiable `.forge` file. The
archive contains the full Git history, a directly browsable snapshot of the
default branch, and structured forge metadata when the source is GitHub.

```console
$ forgefreeze save byte271/UnMarkIt
$ forgefreeze verify UnMarkIt.forge
$ forgefreeze open UnMarkIt.forge
```

The current release is the production-format preview. It deliberately uses no
third-party runtime dependencies. Node.js 24 or newer and Git 2.31 or newer are
required.

## Commands

```text
forgefreeze save <path|owner/repo|github-url> [-o FILE] [--no-metadata] [--force]
forgefreeze inspect <archive> [--json]
forgefreeze verify <archive> [--json]
forgefreeze open <archive> [--host 127.0.0.1] [--port 0] [--no-browser]
forgefreeze restore <archive> <directory>
```

`save` is strict by default. If GitHub metadata was requested and cannot be
fully fetched, ForgeFreeze does not publish a partial archive. Use
`--no-metadata` when the Git repository alone is the intended scope.

For private repository metadata, set `GITHUB_TOKEN`. Git cloning continues to
use your normal Git credential configuration. The API token is never stored in
the archive or inserted into the clone URL.

## What is preserved in format version 1

- Every Git reference reachable through `git bundle --all`
- Every file at `HEAD`, including binary files and executable modes
- Repository identity and archive provenance
- GitHub repository metadata
- GitHub issues, pull requests, and releases
- Per-object SHA-256 digests
- SQLite structural integrity metadata

The format is documented in [`docs/format-v1.md`](docs/format-v1.md). Planned
metadata namespaces such as issue comments, reviews, discussions, Actions, and
release assets can be added without changing the container format.

## Security model

Opening an archive is read-only. The viewer binds to `127.0.0.1` unless another
host is explicitly supplied. It does not execute archived content. Restoration
uses the embedded Git bundle after verification.

Read [`SECURITY.md`](SECURITY.md) before reporting a vulnerability.

## Development

```console
npm test
npm run check
```

The test suite creates real Git repositories, writes real `.forge` archives,
restores them, and deliberately corrupts stored bytes to test verification.
