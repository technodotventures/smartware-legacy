# Overview

How the original TypeScript implementation works. For new projects, use [Smartware 2](https://github.com/technodotventures/smartware).

Smartware is an open memory protocol and local-first TypeScript reference
implementation. It gives software a shared, user-owned context layer with
provenance, temporal truth, access control, and deterministic fallback.

Smartware is designed to evolve through governed research loops: candidate
memory behavior is measured against a canonical baseline, and activation fails
closed until held-out evidence passes explicit quality, safety, latency, and
cost gates. “Self-evolving” means evidence-governed protocol development—not
unreviewed self-modification in production.

## Protocol properties

- **Evidence before inference.** Observations are append-only and chained with
  SHA-256 integrity metadata.
- **Claim-level provenance.** Derived claims retain their source observations,
  author, extraction method, epistemic status, and revision history.
- **Bitemporal memory.** Valid time records when a claim represented reality;
  transaction time records when Smartware knew it.
- **Policy-first retrieval.** Scope, grants, sensitivity, lifecycle, and
  currentness are resolved before semantic text can reach an embedding
  provider.
- **Rank-safe hybrid search.** Semantic and lexical ranks are
  fused with reciprocal-rank fusion rather than mixing incomparable raw scores.
- **Disposable derived indexes.** Search and embedding indexes can be rebuilt
  from canonical evidence and claims.
- **Freshness-bound semantic search.** Each semantic partition records the
  exact authorized document-set hash and completeness. Partial or stale indexes
  cannot silently participate in retrieval.
- **Safe fallback.** Missing, corrupt, incomplete, or unavailable semantic
  infrastructure—and embedding-provider timeouts—fall back to canonical
  retrieval.
- **Local ownership.** SQLite, JSONL evidence, and compiled Markdown remain
  under the operator's control with private local permissions by default.

## Baseline and retrieval

- The normative baseline is
  [Specification v1.6.16](spec/smartware-spec-v1.6.16.md),
  [Protocol v0.5.0](protocol/smartware-protocol-v0.5.0.md), and
  Schemas v0.5.0. Protocol v0.4.2 and schemas v0.4.2 are retained and remain
  valid for five-verb conformance claims (migration note, not a break — see the
  v0.5.0 contract change history).
- Claim-granular SQLite FTS5 is the canonical production retrieval path.
- Semantic and hybrid retrieval are opt-in protocol capabilities.
- Semantic activation remains fail-closed until sealed held-out evaluation
  passes the configured quality, safety, latency, and cost gates.
- The repository gate runs the full protocol suite on Node.js 22 and 24,
  verifies frozen schema checksums and the packed public API, and executes the
  deterministic retrieval kernel, retrieval arena, and activation contracts.

See [retrieval](retrieval.md) and
[implementation conformance](conformance-status.md) for the evidence and
limits.

## Architecture

```text
observations
    │
    ▼
Layer 0: append-only evidence + integrity chain
    │
    ▼
Layer 1: versioned claims, entities, confidence, relations
    │
    ├───────────────┐
    ▼               ▼
Layer 2         Layer 3
Markdown        lexical + semantic derived indexes
    │               │
    └───────┬───────┘
            ▼
Layer 4: authorized retrieval + context planning
            │
            ▼
MCP and embedded-core consumers
```

The protocol remains the authority. Pod, Coffee, and other hosts may supply
model credentials, embedding adapters, and index persistence, but they do not
redefine claim eligibility, temporal meaning, provenance, or activation rules.
New standalone instances use the v0.5.0 actor and scope conventions (including
client tenant scopes `client:<id>` / `client:<id>#n`); existing Pod-style IDs
remain supported through the documented
[compatibility profile](compatibility.md).

## Embed it in a SaaS app

Smartware is deployable as an embeddable memory substrate. A SaaS host (Coffee,
Pod, or any other) provisions one Smartware Pod per tenant and speaks to it
through the published surface:

- `import { SmartwareCore } from 'smartware'` — in-process memory engine
  (`observe`, `recall`, `reflect`, `revise`, `forget`, `forget_scope`,
  `export_scope`, `grant`, `revoke`, `session_*`, `status`).
- `import { createSmartwareMcpServer } from 'smartware/mcp'` — transport-agnostic
  MCP adapter with every tool, including the owner-only Coffee operations
  `smartware_forget_scope` and `smartware_export_scope`.
- `import { showAttributionByDefault, attributionLine, badge, whySentence } from 'smartware/render'`
  — the staff-facing provenance renderer (spec §10d). Coffee must render
  attribution through it.
- Frozen schema sets under `schemas/v0.4.2/` and `schemas/v0.5.0/`.
- The Coffee tenant config shape (`docs/competitive/coffee-tenant-config.example.json`)
  and its executable proof (`scripts/verify-config-shape.mjs`).

Read the full walk-through at
[docs/integration/saas-integration.md](integration/saas-integration.md).
Run the end-to-end proof with `npm run verify:saas`.

## Optional LLM extraction

Smartware defaults to `provider: "none"` and never sends memory to an external
model unless the operator explicitly configures a provider and opts into an
LLM-backed reflection. Sensitive observations and pages are excluded from
external extraction and synthesis even when a provider is configured.

Optional LLM extraction supports Anthropic, OpenAI, OpenRouter, DeepSeek, or `none`;
select the provider and model in `data/config.json`, then provide the
corresponding environment variable:

```sh
ANTHROPIC_API_KEY=...
OPENAI_API_KEY=...
OPENROUTER_API_KEY=...
DEEPSEEK_API_KEY=...
```

Only configure the key for the selected provider. Never commit credentials.
