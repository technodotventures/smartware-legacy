# ADR 0025 — Remove deleted search terms

**Date:** 2026-12-31
**Status:** Proposed

## Context

FTS5 normally adds deletion markers. Retired words can remain in old postings
even after the corresponding row disappears. Some hosts also need filtered
claims to leave the indexes before the next rebuild.

## Decision

Use SQLite secure deletion on each search connection and FTS5 secure deletion
on all three search tables. Rebuild old postings from live rows, compact the
database and truncate its write-ahead log before marking the tables secure.
A failed migration can run again. Let hosts opt into immediate removal of
retired rows and a checkpoint at retirement. Preserve the existing filtered
hit counts for hosts that rely on them.

## Consequences

The first open requires space for SQLite to compact the database. Updating
FTS rows costs more and requires SQLite 3.42 or later. Concurrent readers
can pin older frames until a checkpoint succeeds. This change does not erase
canonical evidence, claim history, backups or filesystem snapshots.
