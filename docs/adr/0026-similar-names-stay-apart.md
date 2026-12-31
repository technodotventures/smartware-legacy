# ADR 0026 — Similar names stay apart

**Date:** 2026-12-31
**Status:** Proposed

## Context

An entity was joined to another when their names scored 0.92 or more on
Jaro-Winkler. That score rewards a shared beginning, so "Sarah Jones" and
"Sarah James", "TKT-212" and "TKT-213", and "Release 2.3" and "Release 2.4"
were each one entity. Facts about one person or ticket were filed under
another, and could be compared as if they disagreed.

## Decision

The score still finds candidates, but it no longer decides alone. Names join
when they have equal numbers and the same number of words, and each word is
the same, lacks one letter inside a word of six letters or more, or, except
for people, is the plural of the other. A pair that fails stays apart and is
logged as `borderline_rejected`.

At open, claims that spelling alone could have misfiled move to the entity
that their recorded name resolves to. Names the score could not have joined
are left where they are, because a host put them there.

## Consequences

A missed join leaves two entries, which is easier to see and undo than mixed
facts. "Postgres" and "PostgreSQL" are now two entities unless one is an
alias. The first open after the upgrade moves claims; later opens find none.
Only the derived tables change: the claim log holds names, not entity ids.
Compiled pages follow at the next compile. An entity that lost all of its
claims keeps its old page until someone removes it. A claim that was marked
superseded or contested because of a wrong join keeps that status.
