<!-- GENERATED FILE — DO NOT EDIT BY HAND.
     Regenerate: npm run status   (node scripts/substrate-status.mjs)
     Staleness:  npm run status:check (fails when this file is stale — run in a
     working checkout that has git refs; it is not a CI job for that reason)
     Derived from: git, package.json, docs/spec, docs/protocol, docs/adr,
     docs/journal, docs/substrate.json and (where reachable) the kanban board. -->

# STATUS — current operational state

> This is a *projection*, not a source of truth. Every line is regenerated from
> canonical state; if it disagrees with a canonical source, this file is wrong.
> A fresh agent should be able to read this file alone and know where the project is.

**Branch:** `codex/legacy-integration` · **Trunk:** `main`
**Version:** 0.8.6 · **Spec:** smartware-spec-v1.6.16.md · **Protocol:** smartware-protocol-v0.5.0.md · **Schemas:** v0.4.2, v0.5.0, v0.5.1

## Declared (human-owned; the only non-derived block)

> ⚠️ **STALE** — declared 111 days ago (limit 21d). Re-validate `docs/substrate.json` before trusting the lines below.

- **Mission:** One memory for every app and agent: an open, user-owned memory protocol with provenance, bitemporal truth, policy-first retrieval, and deterministic fallback. Reference implementation in TypeScript, local-first, SQLite + JSONL + compiled Markdown.
- **Phase:** 0.7.0 release cut on release/coffee-v050-surface (PR #3, open, pending human merge). Retention + consolidation landed via #4, closing the ADR-0001 / ADR-0002 archive loop. feature/retention-expiry carries 6 further commits (owner sign-off freezing Tier-1 invariants, HQ competitive corpus entry) awaiting their own PR.
- **Owner:** Stevie G (Techno Ventures)
- **Next action (declared):** Merge PR #3 (0.7.0 cut) to main, then land the project-substrate change (#6). Then open a PR for the 6 outstanding commits on feature/retention-expiry.
- Declared: 2026-09-11 · source: `docs/substrate.json`

## Latest material change

- **Journal:** [`2026-09-17-t_efa8d5a8.md`](journal/2026-09-17-t_efa8d5a8.md) — A matched `operation_id` is the prior result: a REFLECT replay returns the recorded result and writes nothing (2026-09-17)
- **Journal entries:** 97
- Commit-level history is deliberately NOT duplicated here — see `git log`. This projection tracks operational state, not the commit stream.

## In flight

- No local branches ahead of trunk.

## Queued / next up

- Board not reachable from this environment (board database not found at /opt/data/kanban/boards/smartware/kanban.db). Canonical queue: the kanban board `smartware`.

## Blockers and stale work

- Board not reachable — cannot verify blockers from here.

## Decisions

| ADR | Title | Status | Date |
|---|---|---|---|
| [0001](adr/0001-retention-expiry-archival.md) | ADR-0001 — Retention, Expiry & Archival | Approved (owner sign-off 2026-09-10 — Tier-1 invariants §2.2 frozen; `staleness` block deprecated §2.4) — **Tier-1 invariant 5 and the §2.3 / §2.5 / §4-AC3 description of the `retention.expire` entry are superseded by [ADR-0013](0013-retention-sweep-commit-identity.md) (Proposed, 2026-09-15: the sweep always commits under an OperationId); the other four Tier-1 invariants stand unchanged.** | 2026-09-10 |
| [0002](adr/0002-consolidation.md) | ADR-0002 — Consolidation of claim clusters | Approved (owner sign-off 2026-09-10 — Tier-1 invariant §2.2 frozen) | 2026-09-10 |
| [0003](adr/0003-claim-fact-identity.md) | ADR-0003 — Fact identity on the claim write path: the library resolves the fact, not the key | Accepted — **the *Known divergence* section below was superseded by [ADR-0005](0005-protocol-claim-identity.md) on 2026-09-14; ADR-0005 was accepted 2026-09-15 under founder delegation (no owner gate; the ADR/PR is the review surface)**. This ADR's Decision and its frozen write-path contract stand unchanged; the divergence is no longer "unreconciled by default" but *declared*, with the relationship between the two rules stated in ADR-0005. | 2026-09-14 |
| [0004](adr/0004-contradiction-and-bi-temporal-lifecycle.md) | ADR-0004 — Contradiction and bi-temporal lifecycle | Proposed (implemented and evidence-backed in this change; operator sign-off pending) | 2026-09-14 |
| [0005](adr/0005-protocol-claim-identity.md) | ADR-0005 — Claim identity vs. creation idempotency: one fact-identity predicate, one operation key | Accepted (2026-09-15) — decided by the Head of Technology (`@neo`) under founder delegation on kanban `t_15bb0cd0` ("decide this yourself, record in an ADR, implement if it needs code — no owner gate; the ADR/PR is the review surface"). **Amended 2026-09-15: F1 implemented** (kanban `t_2996a3ab`) — see *Amendment (2026-09-15)* at the end; **and F1b: a fingerprint hit on a demoted duplicate does not receive corroboration** (kanban `t_6c39a895`) — see *Amendment (2026-09-15) — F1b*. The decision text below is unchanged except the D7 status line. It supersedes the *Known divergence* section of [ADR-0003](0003-claim-fact-identity.md); ADR-0003's Decision and its frozen write-path contract stand unchanged. | 2026-09-14 |
| [0006](adr/0006-export-restore-return-path.md) | ADR-0006 — An export must have a return path: RESTORE.SCOPE | Proposed (implemented and evidence-backed in this change; operator sign-off pending) | 2026-09-14 |
| [0007](adr/0007-fencing-token-at-the-mutation-boundary.md) | ADR-0007 — A fencing token validated at the brain mutation boundary | Proposed (implemented and evidence-backed in this change; operator sign-off pending) | 2026-09-14 |
| [0008](adr/0008-legal-hold-composition.md) | Legal hold is composition, not a substrate marker | Superseded by 0009 | 2026-09-14 |
| [0009](adr/0009-explicit-legal-hold-marker.md) | Explicit legal-hold marker: erasure is refused, the sweep skips, release is audited | Accepted | 2026-09-15 |
| [0010](adr/0010-storage-level-fencing.md) | ADR-0010 — Storage-level fencing: epoch-stamped mutations and an atomic commit gate | Proposed (implemented and evidence-backed in this change; operator sign-off pending) | 2026-09-15 |
| [0011](adr/0011-claim-record-materialization-block.md) | ADR-0011 — `claim.schema.json` describes the L1 record, so the extraction materialization block is enumerated in it | Proposed — owner approval is the gate before merge (an additive, optional property; the | 2026-09-15 |
| [0012](adr/0012-grant-granularity-at-the-forget-scope-boundary.md) | ADR-0012 — The revocation boundary is the grant row: one row per (actor, client), and the re-grant requirement | Accepted | 2026-09-15 |
| [0013](adr/0013-retention-sweep-commit-identity.md) | ADR-0013 — The retention sweep always commits under an OperationId | Proposed (implemented and evidence-backed in the same change; owner sign-off requested — this restores a Tier-1 invariant of [ADR-0001](0001-retention-expiry-archival.md)) | 2026-09-15 |
| [0014](adr/0014-forgotten-version-supersedes.md) | The L1 record writer names the version it replaces; the forgotten branch stops requiring it | Proposed | 2026-09-15 |
| [0015](adr/0015-host-registered-lanes-and-the-substrate-actor-id.md) | Host-registered lanes are not v0.5.0 scopes, and the substrate has exactly one ActorId | Proposed — owner approval is the gate before merge (it states what the v0.5.0 conformance | 2026-09-15 |
| [0016](adr/0016-canonical-state-is-a-projection-of-status.md) | The canonical record's `state` is the writer's projection of `status`, not a caller input | Proposed | 2026-09-15 |
| [0017](adr/0017-prefix-l1-log-repair.md) | A canonical claim log written before ADR-0016 is repaired by an offline, L0-derived, append-only pass (an out-of-band migration, not a protocol verb) | Proposed (drafted on card `t_a54a4606`; the owner's ruling is the binding act — this document changes no code and no schema) | 2026-09-17 |
| [0018](adr/0018-reflect-replay-returns-the-recorded-result.md) | A matched `operation_id` returns the recorded result: REFLECT replay writes nothing | Proposed (drafted and implemented on card `t_efa8d5a8`; the operator's ruling is the binding act — this changes the observable result of a published protocol verb) | 2026-09-17 |
| [0019](adr/0019-sources-ingestion-and-federation.md) | ADR-0019 — Sources, connector ingestion and federated reads | Proposed (implemented and evidence-backed in this change; operator sign-off pending) | 2026-09-14 |
| [0020](adr/0020-host-facing-health-contract.md) | ADR-0020 — A host-facing health contract with a three-state SLO verdict | Accepted (implemented and evidence-backed in this change; the SLO | 2026-09-15 |
| [0021](adr/0021-coffee-reference-adapter.md) | ADR-0021 — Coffee reference adapter: public-surface ports, settle-before-write, and a deterministic local proof | Accepted (implemented and evidence-backed in this change; the | 2026-09-15 |
| [0022](adr/0022-coffee-company-brain-acceptance-gate.md) | ADR-0022 — Coffee company-brain acceptance gate: the packaged artifact, a six-business fixture, and the surface it forced | Accepted (implemented; evidence in the `coffee-gate` run attached to card `t_9740ae98`) | 2026-09-15 |
| [0023](adr/0023-which-schema-covers-the-l0-record-and-the-l2-page-frontmatter.md) | `observation.schema.json` covers the wire observation, not the L0 record; the compiled L2 page frontmatter must conform to `page-frontmatter.schema.json` | Proposed — the two fixes this record decides are owner-gated (one publishes a record surface, the other changes an L2 artifact a core verb reads). The boundary statement in `schemas/v0.5.0/README.md` and the boundary-pinning tests shipped with this ADR move **no** published schema byte. | 2026-09-15 |
| [0024](adr/0024-page-history-in-git-is-optional.md) | Page history in Git is optional | Proposed | 2026-12-29 |
| [0025](adr/0025-remove-deleted-search-terms.md) | Remove deleted search terms | Proposed | 2026-12-31 |
| [0026](adr/0026-similar-names-stay-apart.md) | Similar names stay apart | Proposed | 2026-12-31 |

**Pending decision:** 0001 (ADR-0001 — Retention, Expiry & Archival), 0004 (ADR-0004 — Contradiction and bi-temporal lifecycle), 0006 (ADR-0006 — An export must have a return path: RESTORE.SCOPE), 0007 (ADR-0007 — A fencing token validated at the brain mutation boundary), 0010 (ADR-0010 — Storage-level fencing: epoch-stamped mutations and an atomic commit gate), 0011 (ADR-0011 — `claim.schema.json` describes the L1 record, so the extraction materialization block is enumerated in it), 0013 (ADR-0013 — The retention sweep always commits under an OperationId), 0014 (ADR 0014 — The L1 record writer names the version it replaces; the forgotten branch stops requiring it), 0015 (ADR 0015 — Host-registered lanes are not v0.5.0 scopes, and the substrate has exactly one ActorId), 0016 (ADR 0016 — The canonical record's `state` is the writer's projection of `status`, not a caller input), 0017 (ADR 0017 — A canonical claim log written before ADR-0016 is repaired by an offline, L0-derived, append-only pass (an out-of-band migration, not a protocol verb)), 0018 (ADR 0018 — A matched `operation_id` returns the recorded result: REFLECT replay writes nothing), 0019 (ADR-0019 — Sources, connector ingestion and federated reads), 0023 (ADR 0023 — `observation.schema.json` covers the wire observation, not the L0 record; the compiled L2 page frontmatter must conform to `page-frontmatter.schema.json`), 0024 (ADR 0024 — Page history in Git is optional), 0025 (ADR 0025 — Remove deleted search terms), 0026 (ADR 0026 — Similar names stay apart)

## Verification state

- **Acceptance criteria + exact commands:** [`VERIFY.md`](../VERIFY.md) — the definition of done for this repo.
- **CI gate:** `.github/workflows/ci.yml` (Node 22 + 24 matrix; `npm ci`, prod-vulnerability rejection, build, tests).
- **Adjacent status projections:** [`conformance-status.md`](conformance-status.md) · [`dream-status.md`](dream-status.md) · [`security-audit.md`](security-audit.md)
- **Last recorded gate evidence:** see the newest journal entry (each entry carries the commands run and their output).

## Health

- ⚠️ declared block is STALE (111d old, limit 21d)
- ⚠️ kanban board not reachable — board database not found at /opt/data/kanban/boards/smartware/kanban.db

## Canonical index

| Question | Source |
|---|---|
| What is this project for? | [`README.md`](../README.md) |
| What must the code do (normative)? | [`docs/spec/smartware-spec-v1.6.16.md`](spec/smartware-spec-v1.6.16.md) |
| What is the wire contract? | [`docs/protocol/smartware-protocol-v0.5.0.md`](protocol/smartware-protocol-v0.5.0.md) |
| Why is it built this way? | [`docs/adr/`](adr/) |
| What work happened? | [`docs/journal/`](journal/) |
| How do I know a change is acceptable? | [`VERIFY.md`](../VERIFY.md) |
| What is queued or blocked? | kanban board `smartware` (operational record, outside this repo) |
| How do I operate in this repo? | [`AGENTS.md`](../AGENTS.md) |

_Projection generated by `scripts/substrate-status.mjs` from the canonical sources listed under "Canonical index"._
