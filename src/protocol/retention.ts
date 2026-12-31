// Protocol — Retention lifecycle: expiry sweep (ADR-0001).
//
// The sweep is a host-triggered, naturally idempotent lifecycle operation: it
// tombstones observations whose retention duration has elapsed and retracts the
// claims derived solely from them. Recall/context already exclude terminal
// observations and forgotten claims, so no derived-index purge is required for
// correct exclusion — the indexes are regenerable projections.
//
// This is deliberately NOT a new protocol verb: it composes the existing
// tombstone + forget semantics with a `retention_expiry` reason, exactly like
// `drainCompileQueue` is a host concern over the existing compile primitives.
//
// Commit identity (ADR-0013). The sweep always commits under an OperationId —
// the caller's when one is supplied, otherwise one the substrate mints for this
// invocation (`op_<ulid>`, the convention of the sibling host-triggered writers
// `session.start`/`session.end` and of the dream phases) — and always appends
// exactly one `retention.expire` entry carrying that id with the exact counts.
// This is not decoration: `schemas/v0.5.0/claim.schema.json` requires an
// `OperationId` on every claim version, so a sweep that stamped one on a
// forgotten record without ever committing it would place its own canonical
// writes in the orphan class `ops_log/recovery.ts` reserves for anomalies that
// need manual review. A caller-supplied id means what it means everywhere else:
// a retry with the same id replays the recorded counts instead of sweeping again.

import type { Observation, Actor } from '../layer0/types.js';
import { ulid } from 'ulid';
import { appendObservation, readAll } from '../layer0/log.js';
import { assignIntegrity } from '../layer0/integrity.js';
import { computePayloadHash } from '../layer0/idempotency.js';
import type { Layer0Index } from '../layer0/index.js';
import type { ClaimStore } from '../layer1/store.js';
import { isScopeHeld, loadConfig, type SmartwareConfig } from '../config.js';
import { replayCatchUp } from '../layer1/replay.js';
import { resyncCatchUpScopes, type SearchIndex } from '../layer3/search.js';
import { requireGrant, ProtocolError } from '../auth/middleware.js';
import { readLatestVersion, appendClaimVersion, type ForgottenClaimVersion } from '../layer1/jsonl.js';
import { appendOpLogEntry, OPERATION_ID_PATTERN, readAllOpLogEntries } from '../ops_log/index.js';
import { SMARTWARE_VERSION } from '../version.js';

/** Parse the ISO 8601 "PnD" duration emitted by `toRetentionDurationString`. */
export function parseDurationDays(duration: string | null | undefined): number | null {
  if (!duration) return null;
  const m = /^P(\d+)D$/.exec(duration);
  if (!m) return null;
  const days = Number.parseInt(m[1]!, 10);
  return Number.isFinite(days) && days > 0 ? days : null;
}

/** True when a `duration`-policy observation has elapsed relative to `asOf`. */
export function isRetentionExpired(obs: Observation, asOf: Date): boolean {
  if (obs.policy.retention !== 'duration') return false;
  const days = parseDurationDays(obs.policy.retention_duration);
  if (days == null) return false;
  const observedAt = new Date(obs.source.observed_at).getTime();
  if (Number.isNaN(observedAt)) return false;
  return observedAt + days * 86_400_000 <= asOf.getTime();
}

export interface ExpireRetentionParams {
  actor: Actor;
  scope: string;
  operation_id?: string;
  /** ISO 8601 instant to evaluate expiry against (default: now). */
  as_of?: string;
}

export interface ExpireRetentionResult {
  scope: string;
  observations_expired: number;
  claims_retracted: number;
  /**
   * The OperationId this sweep committed under: the caller's when supplied,
   * otherwise the one the substrate minted for this invocation (ADR-0013). It is
   * the `operation_id` of the single `retention.expire` entry this sweep writes.
   */
  operation_id: string;
  /** Set when the sweep was skipped by an open legal hold (ADR-0009). */
  skipped_reason?: 'legal_hold';
}

export interface RetentionDeps {
  evidenceDir: string;
  dataDir: string;
  layer0: Layer0Index;
  store: ClaimStore;
  config: SmartwareConfig;
  opsDir: string;
  /**
   * The caller's claim-FTS lane, when it owns one. The sweep ends with a
   * `replayCatchUp` when something expired, which materialises claim rows for
   * events this process had not replayed yet and writes no index — passing the
   * lane re-syncs exactly the scopes that catch-up touched (kanban t_a6bf30a8).
   */
  searchIndex?: SearchIndex;
}

function buildTombstoneMutation(
  target: Observation,
  operationId: string,
  operationActorId: string,
  actor: Actor,
  seq: number,
  prevHash: string | null,
  observedAt: string,
): Observation {
  const targetId = target.id;
  return {
    id: `obs_${computePayloadHash({
      type: 'tombstone',
      actor_id: operationActorId,
      target: { type: 'observation', id: targetId },
      mode: 'tombstone',
      reason: 'retention_expiry',
      operation_id: operationId,
      sequence: seq,
      observed_at: observedAt,
    })}`,
    version: SMARTWARE_VERSION,
    operation_id: operationId,
    actor_id: operationActorId,
    type: 'tombstone',
    status: 'accepted',
    source: {
      app: 'mcp-client',
      app_version: SMARTWARE_VERSION,
      source_id: null,
      actor,
      captured_at: observedAt,
      observed_at: observedAt,
    },
    scope: target.scope,
    visibility: 'private',
    content: {
      format: 'application/json',
      body: {
        target_id: targetId,
        target_kind: 'observation',
        mode: 'tombstone',
        reason: 'retention_expiry',
        retention_duration: target.policy.retention_duration,
      },
    },
    provenance: { parent_ids: [targetId], supersedes: [], context: 'retention_expiry' },
    idempotency: null,
    policy: { retention: 'forever', retention_duration: null, sensitive: false, pii_detected: false },
    integrity: { hash: '', writer_id: '', sequence: seq, previous_hash: prevHash },
  };
}

/** Expire elapsed observations in one scope: tombstone + retract sole-evidence claims. */
export async function handleExpireRetention(
  params: ExpireRetentionParams,
  deps: RetentionDeps,
): Promise<ExpireRetentionResult> {
  requireGrant(params.actor.id, 'forget', params.scope, deps.config);

  if (params.operation_id && !OPERATION_ID_PATTERN.test(params.operation_id)) {
    throw new ProtocolError('invalid_parameter', `Invalid operation_id '${params.operation_id}'`);
  }

  const operationActorId = params.actor.id.startsWith('user:')
    || params.actor.id.startsWith('agent:')
    || params.actor.id.startsWith('sidecar:')
    || params.actor.id.startsWith('substrate:')
    ? params.actor.id
    : `agent:${params.actor.id}`;

  const asOf = params.as_of ? new Date(params.as_of) : new Date();
  if (Number.isNaN(asOf.getTime())) {
    throw new ProtocolError('invalid_parameter', `Invalid as_of '${params.as_of}'`);
  }

  // ADR-0013: the sweep always commits under an OperationId. When the caller
  // supplies one it is the idempotency key (looked up below). When it does not,
  // the substrate mints one for this invocation so that the audit entry and every
  // artifact the sweep writes share one committed identity. Minted rather than
  // derived from the payload: it identifies this sweep's commit, not a replayable
  // request — a re-run without an id is idempotent by effect (already-tombstoned
  // observations and already-forgotten claims are skipped), not by replay.
  const sweepOperationId = params.operation_id ?? `op_${ulid()}`;

  // Idempotency: a prior sweep with this operation_id is already recorded.
  if (params.operation_id) {
    const prior = [...readAllOpLogEntries(deps.opsDir)]
      .find(entry => entry.operation_id === params.operation_id && entry.op === 'retention.expire');
    if (prior) {
      return {
        scope: params.scope,
        observations_expired: Number(prior.details?.['observations_expired'] ?? 0),
        claims_retracted: Number(prior.details?.['claims_retracted'] ?? 0),
        operation_id: params.operation_id,
      };
    }
  }

  // ── Legal hold (ADR-0009): expiry never fires under a hold. The skip is
  //    explicit and receipted — nothing is tombstoned, including evidence
  //    written into the scope after the hold opened. Consulted after the
  //    operation_id replay above so a sweep that already committed still
  //    replays its recorded result.
  if (isScopeHeld(loadConfig(deps.dataDir), params.scope)) {
    appendOpLogEntry(deps.opsDir, {
      operation_id: sweepOperationId,
      actor_id: operationActorId,
      timestamp: new Date().toISOString(),
      op: 'retention.expire',
      details: {
        scope: params.scope,
        observations_expired: 0,
        claims_retracted: 0,
        as_of: asOf.toISOString(),
        skipped: 'legal_hold',
      },
    });
    return {
      scope: params.scope,
      observations_expired: 0,
      claims_retracted: 0,
      operation_id: sweepOperationId,
      skipped_reason: 'legal_hold',
    };
  }

  const expired: Observation[] = [];
  for (const obs of readAll(deps.evidenceDir)) {
    if (obs.scope !== params.scope) continue;
    if (deps.layer0.getEffectiveStatus(obs.id) !== 'accepted') continue;
    if (!isRetentionExpired(obs, asOf)) continue;
    expired.push(obs);
  }

  const now = new Date().toISOString();
  let seq = deps.layer0.getLastSequence();
  let prevHash = deps.layer0.getLatestHashForWriter(deps.config.writer_id);
  let claimsRetracted = 0;

  for (const target of expired) {
    const impactedClaims = deps.store.getAllClaims().filter(claim =>
      claim.status !== 'retracted'
      && (claim.supporting_evidence.includes(target.id)
        || claim.source_event_id === target.id
        || claim.extraction_event_id === target.id));

    // Tombstone the observation (drives effective_status → tombstoned).
    seq += 1;
    const mutation = buildTombstoneMutation(target, sweepOperationId, operationActorId, params.actor, seq, prevHash, now);
    const withIntegrity = assignIntegrity(mutation, deps.config.writer_id, seq, prevHash);
    appendObservation(deps.evidenceDir, withIntegrity);
    deps.layer0.insertOrSkip(withIntegrity);
    deps.layer0.applyMutationEvent(withIntegrity);
    prevHash = withIntegrity.integrity.hash;

    // Retract claims whose SOLE evidence is this observation (mirror forget.ts).
    for (const claim of impactedClaims) {
      const otherEvidence = claim.supporting_evidence.filter(id => id !== target.id);
      if (otherEvidence.length > 0) continue;
      const latest = deps.dataDir ? readLatestVersion(deps.dataDir, claim.id) : null;
      if (!latest || latest.state !== 'active') continue;
      const forgotten: ForgottenClaimVersion = {
        claim_id: latest.claim_id,
        version: latest.version + 1,
        state: 'forgotten',
        tombstone_id: `tomb_${latest.claim_id.slice(6)}`,
        forgotten_at: now,
        forgotten_by: params.actor.id,
        claim_type: latest.claim_type,
        claim_role: latest.claim_role,
        author: latest.author,
        epistemic_owner: latest.epistemic_owner,
        fingerprint: latest.fingerprint,
        confidence: latest.confidence,
        epistemic_tag: latest.epistemic_tag,
        scope: latest.scope,
        derived_from: latest.derived_from,
        relations: latest.relations,
        created_at: latest.created_at,
        version_at: now,
        // ADR-0013: the same committed id as the sweep's ops entry, so the
        // forgotten version is never an uncommitted-id artifact.
        operation_id: sweepOperationId,
        actor_id: params.actor.id,
        tags: latest.tags,
        supersedes: latest.version,
        endorsement_source: latest.endorsement_source,
      };
      appendClaimVersion(deps.dataDir, forgotten);
      deps.store.syncFromJsonlVersion(forgotten);
      claimsRetracted += 1;
    }
  }

  if (expired.length > 0) {
    const caughtUp = await replayCatchUp(deps.evidenceDir, deps.store, deps.layer0, deps.config);
    resyncCatchUpScopes(deps.searchIndex, deps.store, caughtUp.touchedScopes);
  }

  // ADR-0013: exactly one entry per sweep, always — the sweep's commit signal.
  // Written even when nothing was expired: the sweep ran (the same rule spec
  // §dream states for a clean, no-op phase), and a caller-supplied id needs its
  // entry present for the next call to replay rather than re-sweep.
  appendOpLogEntry(deps.opsDir, {
    operation_id: sweepOperationId,
    actor_id: operationActorId,
    timestamp: now,
    op: 'retention.expire',
    details: {
      scope: params.scope,
      observations_expired: expired.length,
      claims_retracted: claimsRetracted,
      as_of: asOf.toISOString(),
    },
  });

  return {
    scope: params.scope,
    observations_expired: expired.length,
    claims_retracted: claimsRetracted,
    operation_id: sweepOperationId,
  };
}
