# Architecture

ForgeFreeze separates collection, storage, verification, and presentation.

1. **Collection** reads Git through the Git CLI and provider metadata through a
   versioned HTTPS API.
2. **Storage** writes a temporary SQLite database using a single transaction.
3. **Verification** validates the database, required manifest values, and every
   stored SHA-256 digest.
4. **Presentation** opens the database read-only and exposes a loopback-only
   HTTP viewer.
5. **Restoration** verifies the archive and clones the embedded Git bundle.

The final archive is published through an atomic rename in the destination
directory. Failed collection cannot replace an existing valid archive.

The `.forge` file is not tied to the reference CLI. A future Rust
implementation can share the same tables, invariants, and test fixtures.

## Failure rules

- Missing Git, an empty repository, malformed provider responses, pagination
  loops, and rate-limit errors fail the operation.
- Existing output is never overwritten without `--force`.
- Requested metadata is all-or-nothing.
- Unknown newer format versions are rejected.
- Archived paths are validated before storage and before serving.
- Archive content is never inserted into executable HTML.
