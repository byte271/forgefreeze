# ForgeFreeze

ForgeFreeze stores a software project in one verifiable `.forge` file. The
archive contains the full Git history, a directly browsable snapshot of the
default branch, and structured forge metadata when the source is GitHub.

```console
$ forgefreeze save byte271/UnMarkIt
$ forgefreeze verify UnMarkIt.forge
$ forgefreeze open UnMarkIt.forge
```

Version 0.2.0 is the GitHub-fidelity release. It deliberately uses no
third-party runtime dependencies. Node.js 24 or newer and Git 2.31 or newer are
required.

## Commands

```text
forgefreeze save <path|owner/repo|github-url> [-o FILE] [--no-metadata] [--no-assets] [--force]
forgefreeze inspect <archive> [--json]
forgefreeze verify <archive> [--json]
forgefreeze open <archive> [--host 127.0.0.1] [--port 0] [--no-browser]
forgefreeze restore <archive> <directory>
```

`save` is strict by default. API, authentication, pagination, or asset-download
failures prevent publication, and an existing archive is not replaced. Known
GitHub endpoint caps are represented as `partial` in the archive's collection
report instead of being mislabeled as complete.

Use `--no-assets` to preserve release-asset metadata without downloading the
asset bytes. Use `--no-metadata` when the Git repository alone is the intended
scope.

For private repository metadata, set `GITHUB_TOKEN`. Git cloning continues to
use your normal Git credential configuration. The API token is never stored in
the archive or inserted into the clone URL.

## What is preserved in format version 1

- Every Git reference reachable through `git bundle --all`
- Every file at `HEAD`, including binary files and executable modes
- Repository identity and archive provenance
- GitHub repository metadata
- GitHub issues and their conversation comments
- GitHub pull requests, reviews, inline review comments, commits, and changed
  files
- GitHub releases, release-asset metadata, and release-asset bytes
- A machine-readable completeness status and count for every v0.2 collection
- Per-object SHA-256 digests
- SQLite structural integrity metadata

The format is documented in [`docs/format-v1.md`](docs/format-v1.md). Version
0.2.0 still writes container format 1, so v0.2 readers remain compatible with
v0.1 archives.

## Declared boundaries

ForgeFreeze reports these boundaries instead of hiding them:

- GitHub Discussions are not collected in v0.2.0.
- GitHub Actions logs/artifacts, Packages, and wiki repositories are not in the
  declared v0.2 scope.
- Git LFS pointers are preserved by Git; their external LFS objects are not.
- Gitlinks are preserved, but the repositories referenced by submodules are
  separate archives.
- GitHub may cap pull-request commit and file endpoints. If a response reaches
  a known cap, the corresponding collection is marked `partial` with the
  affected pull-request numbers.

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
