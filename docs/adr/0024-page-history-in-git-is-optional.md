# ADR 0024 — Page history in Git is optional

**Date:** 2026-12-29
**Status:** Proposed
**Deciders:** Claude, for the 0.8.4 maintenance release. Merging the release is the owner's approval.
**Supersedes:** —

## Context

The spec stores L2 as Markdown pages versioned with Git. Until 0.8.3 the code took that to mean that
Git must be installed: opening a new store ran `git init`, and without a git program the open failed
with `spawn git ENOENT`. Desktop hosts run on computers that have no Git. Windows does not include
it. macOS has a stand-in at `/usr/bin/git` that opens an "install developer tools" window instead.

Nothing canonical needs Git. Evidence, claims and the operations log have their own files and hash
chains. A page is written to disk before the commit, and a failed commit was already ignored.

## Decision

Git keeps the page history when it is available. When it is missing or refuses to run, Smartware
opens, compiles, reads, endorses and forgets as usual, and `git_sha` is absent from the compile result.

The history starts with the first compile or open that finds Git, from the pages on disk at that time.
Smartware never starts the macOS stand-in: it asks `xcode-select -p` first, which opens no window.

## Consequences

- A host does not have to install Git, and a container image does not have to include it.
- Without Git there is no earlier version of a page to return to. The claims behind the page keep theirs.
- `git_sha` was already optional in the result type, so no host contract changes.
- A broken Git installation is no longer reported when a store opens.

## Alternatives considered

- **Bundle a Git implementation.** This adds a large dependency for a history that no core verb reads.
- **Report the missing program as an error in health.** A computer without Git is a normal computer,
  so the store would look unhealthy for its whole life.
