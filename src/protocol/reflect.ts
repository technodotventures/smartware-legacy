// Protocol — REFLECT handler (spec verb; formerly COMPILE)
//
// Two modes per spec §9:
//   - reflect.auto: autonomous background compilation. Creates bounded
//     L1 claims (author:agent, epistemic_owner:agent, confidence:low,
//     epistemic_tag:inference). Compiles L2 pages. Proposes candidates.
//     Does NOT admit epistemic relations or elevate confidence/tag.
//   - Explicit review/commit: rides REVISE in beta (§9).

import { restrictedObservation } from '../layer0/types.js';
import { dirname } from 'node:path';

import type { Layer0Index } from '../layer0/index.js';
import type { ClaimStore } from '../layer1/store.js';
import type { SearchIndex } from '../layer3/search.js';
import { substrateActorId, type SmartwareConfig } from '../config.js';
import type { Actor, PreExtractedClaim } from '../layer0/types.js';
import type { Claim, ClaimRole, ClaimType, EpistemicLabel } from '../layer1/types.js';
import { resolveEntity } from '../layer1/entities.js';
import { compile, isContextOnlyObservation, type CompileResult, type CompileOptions } from '../layer2/compiler.js';
import { syncSearchFromClaims } from '../layer3/search.js';
import type { CompileTelemetry } from '../layer2/types.js';
import { writeManifest, countWikiPages } from '../layer2/manifest.js';
import { requireGrant, ProtocolError } from '../auth/middleware.js';
import { isOwner } from '../auth/grants.js';
import {
  appendClaimVersions,
  readLatestVersion,
  iterAllClaimVersions,
  type ActiveClaimVersion,
} from '../layer1/jsonl.js';
import { computeStructuredClaimFingerprint } from '../layer1/fingerprint.js';
import { readAll } from '../layer0/log.js';
import { extractDeterministic } from '../extraction/deterministic.js';
import { extractClaimsLLM, LLMRequestError, mayUseLLM, type LLMRefusal, type LLMUse } from '../extraction/llm.js';
import { computePayloadHash } from '../layer0/idempotency.js';
import {
  appendOpLogEntries,
  appendOpLogEntry,
  defaultOpsIndexPath,
  openOpsIndex,
  OPERATION_ID_PATTERN,
  readAllOpLogEntries,
  type CommitContext,
  type OpLogEntry,
  type OpsIndex,
} from '../ops_log/index.js';
import {
  defaultFingerprintIndexPath,
  openFingerprintIndex,
  type FingerprintIndex,
} from '../compile_queue/fingerprint.js';
import { nextClaimId, nextOperationId } from '../compile_queue/ids.js';
import {
  isSessionCheckpointContent,
  renderSessionCheckpoint,
  validateSessionCheckpoint,
} from '../session/checkpoint.js';

export interface CompileParams {
  actor: Actor;
  scope?: string;
  entity_id?: string;
  use_llm?: LLMUse;
  operation_id?: string;
  /**
   * When the model provider turns requests away (no credit, a refused key, no connection), leave the
   * observations it has not read uncompiled, so a later run reads them. Without this, local rules read
   * them and they are complete.
   */
  wait_for_llm?: boolean;
  /**
   * Set when the host already knows that the model provider turns requests away. The run then starts as
   * if it had just been refused, whatever `use_llm` says: it sends no request, local rules read private
   * observations and rebuild the pages, and `wait_for_llm` leaves the other observations for a later run.
   */
  llm_refusal?: LLMRefusal;
  /**
   * §11.2b re-scope: defer L2 wiki synthesis out of the synchronous handler.
   * When true, handleCompile runs claim production + L1/L3/freshness +
   * manifest and returns pages_compiled: 0 with telemetry.synthesis_deferred:
   * true; the L2 synthesis stage is run separately (compile queue worker).
   */
  defer_synthesis?: boolean;
}

export interface CompileHandlerResult {
  pages_compiled: number;
  claims_created: number;
  git_sha?: string;
  audit: CompileResult['audit'];
  telemetry: CompileTelemetry;
}

export interface ReflectCommitHooks {
  afterIntent?: (intent: import('../ops_log/intent.js').ReflectClaimOperationIntent) => void;
  afterClaimVersion?: (record: ActiveClaimVersion) => void;
  afterCommit?: () => void;
}

interface ReflectAutoStats {
  claimsCreated: number;
  llmAttempted: number;
  llmFailed: number;
  llmSkippedSensitive: number;
  llmWaiting: number;
  llmRefusal?: LLMRefusal;
}

interface ReflectionCandidate extends PreExtractedClaim {
  claim_type?: ClaimType;
  claim_role?: ClaimRole;
  rendered_content?: string;
}

export type ReflectAutoTerminalOutcome =
  | 'ignored_context_only'
  | 'ignored_short_content'
  | 'no_claims'
  | 'claims_processed';

function extractedEpistemic(value: string): EpistemicLabel {
  if (value === 'observed'
    || value === 'asserted'
    || value === 'inferred'
    || value === 'user_confirmed'
    || value === 'system_generated') {
    return value;
  }
  return 'inferred';
}

function materializeSemantic(
  claim: PreExtractedClaim,
  subjectType: string,
  extractedAt: string,
  sensitive: boolean,
): NonNullable<ActiveClaimVersion['semantic']> {
  const tValidFrom = claim.t_valid_from ?? {
    value: claim.validity?.from ?? extractedAt,
    state: claim.validity?.from ? 'known' as const : 'inferred' as const,
    ...(claim.validity?.from ? {} : { basis: 'reflection_time' }),
  };
  const tValidTo = claim.t_valid_to ?? (
    claim.validity?.to
      ? { value: claim.validity.to, state: 'known' as const }
      : { value: null, state: 'null' as const }
  );
  return {
    subject_name: claim.subject_name,
    subject_type: subjectType,
    predicate: claim.predicate,
    object: claim.object,
    t_valid_from: tValidFrom,
    t_valid_to: tValidTo,
    extracted_epistemic: extractedEpistemic(claim.epistemic),
    extracted_confidence: Math.max(0, Math.min(1, claim.confidence)),
    sensitive,
    extraction: {
      ...claim.extraction,
      extracted_at: extractedAt,
    },
  };
}

/**
 * What `reflect.auto` decided about ONE candidate whose fingerprint key missed but whose fact
 * the store already holds (F1 / ADR-0005 D7). Recorded on the per-observation terminal receipt
 * so a suppressed creation is auditable, not silent: `'corroborated'` means the observation was
 * attached to the existing claim (`derived_from` extended); `'skipped'` means nothing was
 * written — `'protected'` when the claim is user-owned (spec §9/§11: agents append no version of
 * it), `'no_active_record'` when the store row says active but the canonical latest record does
 * not (the record is the authority).
 */
export interface FactIdentityDecision {
  claim_id: string;
  decision: 'corroborated' | 'skipped';
  reason?: 'protected' | 'no_active_record';
  /**
   * The classification the extraction produced, recorded only when it differs from the claim's
   * own `claim_type`. Variant 1 (ADR-0005 D7 amendment) does not apply it — the existing claim's
   * classification stands, and the autonomous pass may not admit a re-classification (spec §9) —
   * but it is not dropped silently either: the receipt is where the discarded attribute is kept
   * auditable. It is NOT a candidate: no admission path for claim classification exists in beta.
   */
  extraction_claim_type?: ClaimType;
  /**
   * The demoted duplicate the fingerprint (creation-key) lookup matched, when the observation was
   * instead routed by fact identity to this claim (ADR-0005 F1b, kanban `t_6c39a895`). A demoted
   * duplicate can still hold the fingerprint — the demotion lives in `superseded_by`, not in
   * `state` — and it must not receive fresh corroboration the recall surface can never show.
   * Names the matched claim so the routing decision is auditable rather than silent.
   */
  fingerprint_matched_demoted?: string;
}

/** Content-free replay checkpoint for one observation considered by REFLECT. */
export interface ReflectAutoTerminalReceipt extends Record<string, unknown> {
  observation_id: string;
  scope: string;
  reflection_complete: true;
  outcome: ReflectAutoTerminalOutcome;
  candidates_found?: number;
  claim_versions_written?: number;
  fact_identity_matches?: FactIdentityDecision[];
}

export function isReflectAutoTerminalReceipt(
  entry: OpLogEntry,
): entry is OpLogEntry & { details: ReflectAutoTerminalReceipt } {
  const details = entry.details;
  return entry.op === 'reflect.auto'
    && details?.['reflection_complete'] === true
    && typeof details['observation_id'] === 'string'
    && typeof details['scope'] === 'string'
    && (
      details['outcome'] === 'ignored_context_only'
      || details['outcome'] === 'ignored_short_content'
      || details['outcome'] === 'no_claims'
      || details['outcome'] === 'claims_processed'
    );
}

// ── Batched claim commit (spec §11.2 binding) ────────────────────────────────
//
// The old path committed each claim version with its own intent file, L1
// append, and ops append — four fsyncs per claim, which scaled to
// 9,468,298ms @50k (189ms/claim, O(N²) with the scan-based dedup). The
// compile path now:
//   1. dedups through the derived fingerprint index (O(1) per claim);
//   2. flushes all L1 version appends in one fsync per month file;
//   3. flushes all ops entries in one fsync per UTC day file.
// Crash durability is carried by the durable compile queue (a job left
// 'running' after a crash is reset and re-processed; the fingerprint dedup
// makes re-processing idempotent) and by recovery's existing stance for
// reflect.auto: an unprepared claim with no artifact is safe to recompute
// (recovery.ts aborts such intents). Per-claim reflect intents are therefore
// not written on this path; the per-claim ops entry (payload_hash + claim_id
// + record_hash + fingerprint) is preserved for provenance consumers.

/** Per-claim ops-log entry for one committed reflect.auto version. */
export function buildReflectClaimOpEntry(record: ActiveClaimVersion): OpLogEntry {
  const recordHash = computePayloadHash(record);
  const payloadHash = computePayloadHash({
    claim_id: record.claim_id,
    version: record.version,
    fingerprint: record.fingerprint,
    derived_from: record.derived_from,
  });
  return {
    operation_id: record.operation_id,
    actor_id: record.actor_id,
    timestamp: record.version_at,
    op: 'reflect.auto',
    details: {
      payload_hash: payloadHash,
      claim_id: record.claim_id,
      version: record.version,
      fingerprint: record.fingerprint,
      record_hash: recordHash,
    },
  };
}

/**
 * Commit a batch of claim versions with one filesystem append per month file
 * (L1) and per UTC day file (ops) — the batched-appends binding of §11.2.
 * `opEntries` runs before the receipt entries in canonical order.
 */
export function commitReflectClaimBatch(
  dataDir: string,
  records: ActiveClaimVersion[],
  opEntries: OpLogEntry[],
  commitCtx: CommitContext | undefined,
  hooks?: ReflectCommitHooks,
): void {
  if (records.length > 0) appendClaimVersions(dataDir, records);
  if (commitCtx && opEntries.length > 0) appendOpLogEntries(commitCtx.opsDir, opEntries);
  for (const record of records) hooks?.afterClaimVersion?.(record);
  if (records.length > 0 || opEntries.length > 0) hooks?.afterCommit?.();
}

/** One record produced for an observation, flagged new vs. extension. */
export interface ProducedClaim {
  record: ActiveClaimVersion;
  isNew: boolean;
}

/** Result of producing claim versions for a single raw observation. */
export interface ObservationProduction {
  outcome: ReflectAutoTerminalOutcome;
  candidates_found: number;
  records: ProducedClaim[];
  /** Fact-identity decisions taken for this observation (F1 / ADR-0005 D7). */
  fact_identity: FactIdentityDecision[];
  llm_tried: boolean;
  llm_failed: boolean;
  llm_skippedsensitive: boolean;
  /** Left for a later run, because the provider turned the model request away. */
  llm_waiting?: true;
}

/** What a run knows about its model provider. Shared by every observation in that run. */
export interface LLMRunState {
  /** Set by the first refusal, or by a host that knows of one. No observation after it asks the provider. */
  refusal?: LLMRefusal;
  /** Leave unread observations for a later run instead of using local rules alone. */
  wait: boolean;
}

/** Shared extraction context for one observation (single commit timestamp). */
export interface ProduceObservationContext {
  dataDir: string;
  store: ClaimStore;
  config: SmartwareConfig;
  useLLM: boolean;
  llm?: LLMRunState;
  podActorId: string;
  /** One timestamp per run — the A0 single-commit-timestamp discipline. */
  commitTs: string;
  entityHints?: Map<string, { name: string; type: string; predicate?: string; sensitive?: boolean }>;
  /** O(1) fingerprint dedup (spec §11.2). Falls back to JSONL/store scans. */
  fingerprintIndex?: Pick<FingerprintIndex, 'activeByFingerprint' | 'activeByClaimId' | 'upsertVersion'>;
}

/**
 * What a text is about, when its scope alone says so. A `client:` or `project:` scope is named after
 * its client or project. Every other scope only says where a text is kept, so it has no subject.
 */
function scopeSubject(scope: string): string {
  return /^(?:client|project):(?!default$)/.test(scope) ? scope : '';
}

function waitingForLLM(tried: boolean): ObservationProduction {
  return {
    outcome: 'no_claims', candidates_found: 0, records: [], fact_identity: [],
    llm_tried: tried, llm_failed: tried, llm_skippedsensitive: false, llm_waiting: true,
  };
}

/**
 * Extract claim versions from one raw observation without committing them.
 * Shared by the synchronous REFLECT handler and the background compile queue
 * so both paths produce identical claim records, receipts, and dedup
 * decisions. Returns records in commit order; new claims carry `isNew: true`.
 * Never throws on per-observation extraction issues — outcome 'no_claims'
 * or LLM degradation is recorded, not raised.
 */
export async function produceObservationClaims(
  obs: import('../layer0/types.js').Observation,
  bodyText: string,
  ctx: ProduceObservationContext,
): Promise<ObservationProduction> {
  const isCheckpoint = isSessionCheckpointContent(obs.content.body);
  const llmConfigured = !isCheckpoint && ctx.useLLM && ctx.config.llm.provider !== 'none';
  const llm_skippedsensitive = llmConfigured && restrictedObservation(obs);
  const llmWanted = llmConfigured && !llm_skippedsensitive;
  if (llmWanted && ctx.llm?.refusal && ctx.llm.wait) return waitingForLLM(false);

  let detClaims: ReflectionCandidate[];
  let extractedEntities: Array<{ name: string; type: string }>;
  if (isCheckpoint) {
    try {
      const checkpoint = validateSessionCheckpoint(obs.content.body);
      if (checkpoint.scope !== obs.scope) {
        throw new Error('checkpoint scope does not match observation scope');
      }
      detClaims = [{
        subject_name: checkpoint.session_id,
        subject_type: 'session',
        predicate: `checkpoint:${checkpoint.trigger}`,
        object: { type: 'any', value: checkpoint },
        scope: checkpoint.scope,
        t_valid_from: { value: obs.source.observed_at, state: 'known' },
        t_valid_to: { value: null, state: 'null' },
        epistemic: 'system_generated',
        confidence: 0.5,
        sensitive: restrictedObservation(obs),
        extraction: {
          method: 'deterministic',
          model: null,
          compiler_version: 'session-checkpoint-v1',
          prompt_hash: null,
        },
        claim_type: 'checkpoint',
        claim_role: 'checkpoint',
        rendered_content: renderSessionCheckpoint(checkpoint),
      }];
      extractedEntities = [{ name: checkpoint.session_id, type: 'session' }];
    } catch {
      return { outcome: 'no_claims', candidates_found: 0, records: [], fact_identity: [], llm_tried: false, llm_failed: false, llm_skippedsensitive: false };
    }
  } else {
    const extracted = extractDeterministic(bodyText, obs.scope, scopeSubject(obs.scope), obs.source.observed_at);
    detClaims = extracted.claims;
    extractedEntities = extracted.entities;
  }

  let llmClaims: ReflectionCandidate[] = [];
  let llm_tried = false;
  let llm_failed = false;
  if (llmWanted && !ctx.llm?.refusal) {
    llm_tried = true;
    try {
      // Old or protected entities must not leak through the entity hints
      // sent while extracting an unrelated public observation.
      const activeClaims = ctx.store.getActiveClaims(obs.scope);
      const allowed = new Set(activeClaims.map(c => c.subject_id));
      for (const claim of activeClaims) if (claim.sensitive) allowed.delete(claim.subject_id);
      const llmResult = await extractClaimsLLM(
        bodyText, obs.scope, obs.source.observed_at,
        ctx.store.getAllEntities(obs.scope).filter(entity => allowed.has(entity.id)), ctx.config,
      );
      llmClaims = llmResult.claims;
    } catch (error) {
      llm_failed = true;
      // Deterministic extraction remains available; telemetry records degradation.
      const refusal = error instanceof LLMRequestError ? error.refusal : null;
      if (refusal && ctx.llm) {
        if (ctx.llm.wait || refusal !== 'rate_limited') ctx.llm.refusal = refusal;
        if (ctx.llm.wait) return waitingForLLM(true);
      }
    }
  }

  const allClaims = [...detClaims, ...llmClaims];
  const records: ProducedClaim[] = [];
  /** Fact-identity decisions taken for this observation (F1 / ADR-0005 D7). */
  const factIdentity: FactIdentityDecision[] = [];

  for (const claim of allClaims) {
    const content = claim.rendered_content ?? (typeof claim.object.value === 'string'
      ? claim.object.value
      : JSON.stringify(claim.object.value));
    const claimType = claim.claim_type ?? 'hypothesis';
    const claimRole = claim.claim_role ?? 'memory';
    const fp = computeStructuredClaimFingerprint(
      claim.subject_name,
      claim.predicate,
      claim.object,
      obs.scope,
      claimType,
    );
    const extractedEntity = extractedEntities.find(e => e.name === claim.subject_name);
    const entityInfo = {
      name: claim.subject_name,
      type: claim.subject_type ?? extractedEntity?.type ?? 'concept',
    };
    const sensitive = restrictedObservation(obs) || claim.sensitive;

    /**
     * Attach this observation to an existing claim: refresh the entity hint the commit
     * will consume, then — only while the claim is unprotected — extend `derived_from` with
     * the observation as a new version. Shared by the fingerprint match and the
     * fact-identity match (spec §238: "new corroborating observations attach to it,
     * extending `derived_from` — but only while the claim is unprotected").
     */
    const attachCorroboration = (existing: ActiveClaimVersion): void => {
      const existingClaim = ctx.store.getClaim(existing.claim_id);
      const existingEntity = existingClaim ? ctx.store.getEntity(existingClaim.subject_id) : undefined;
      const existingHint = ctx.entityHints?.get(existing.claim_id);
      ctx.entityHints?.set(existing.claim_id, {
        name: existingClaim?.subject_name ?? existingHint?.name ?? entityInfo.name,
        type: existingEntity?.type ?? existingHint?.type ?? entityInfo.type,
        predicate: existingClaim?.predicate ?? existingHint?.predicate ?? claim.predicate,
        sensitive: sensitive || existingClaim?.sensitive === true || existingHint?.sensitive === true,
      });
      if (existing.derived_from.includes(obs.id)) return;
      // The spread carries the substrate's demotion fields (ADR-0003): folding a restatement into
      // an existing claim must not release a duplicate resolution.
      const extended: ActiveClaimVersion = {
        ...existing,
        ...(sensitive && existing.semantic ? { semantic: { ...existing.semantic, sensitive: true } } : {}),
        version: existing.version + 1,
        derived_from: [...existing.derived_from, obs.id],
        version_at: ctx.commitTs,
        operation_id: nextOperationId(),
        actor_id: ctx.podActorId,
        supersedes: existing.version,
      };
      ctx.fingerprintIndex?.upsertVersion(extended);
      records.push({ record: extended, isNew: false });
    };

    const existingByFp = ctx.fingerprintIndex
      ? ctx.fingerprintIndex.activeByFingerprint(fp)
      : findByFingerprint(ctx.dataDir, fp)
        ?? findSemanticMatch(ctx.dataDir, ctx.store, fp);
    // A demoted duplicate can still hold the fingerprint (the demotion lives in `superseded_by`,
    // not in the record's `state` — F2/ADR-0003). It must not be extended with fresh evidence:
    // the recall surface can never show it, so the corroboration belongs to the fact's surviving
    // claim, decided by fact identity below (ADR-0005 F1b, kanban `t_6c39a895`). Falling through
    // keeps the creation key's job anyway — the fact-identity block never mints.
    const fpMatchIsDemoted = existingByFp ? isDemotedDuplicate(ctx, existingByFp) : false;
    if (existingByFp && !fpMatchIsDemoted) {
      if (existingByFp.epistemic_owner === 'user') continue;
      attachCorroboration(existingByFp);
      continue;
    }

    // ── F1 (ADR-0005 D7): ask fact identity before creating ─────────────────
    // The fingerprint above answers "has this exact creation already happened?" (Rule B,
    // ADR-0005 D2). It must never be read as a fact-identity verdict (D3): `claim_type` is
    // classification metadata, not a truth judgment (spec §6), so a fact the store already
    // holds under another classification is still the same fact. Rule A — (subject_id,
    // predicate, scope, normaliseValue(object), validity.to === null) — decides that, and
    // its survivor (earliest-minted claim id, ADR-0003 contract #2) is the claim to
    // corroborate, exactly as a fingerprint match would.
    const factMatch = findFactIdentityMatch(ctx, obs.scope, claim, entityInfo.type);
    if (factMatch) {
      const latest = latestActiveVersion(ctx, factMatch.id);
      const demotedFpNote = fpMatchIsDemoted && existingByFp
        ? { fingerprint_matched_demoted: existingByFp.claim_id }
        : {};
      if (factMatch.epistemic_owner === 'user' || latest?.epistemic_owner === 'user') {
        // Protected: agents append no version of it — no corroboration, and no duplicate
        // either (the fact is held; spec §9/§11). Recorded so the decision is auditable.
        factIdentity.push({ claim_id: factMatch.id, decision: 'skipped', reason: 'protected', ...demotedFpNote });
      } else if (!latest) {
        // The store row says active, the canonical record does not. The record is the
        // authority: extend nothing, and mint nothing for a fact the store holds.
        factIdentity.push({ claim_id: factMatch.id, decision: 'skipped', reason: 'no_active_record', ...demotedFpNote });
      } else {
        attachCorroboration(latest);
        factIdentity.push({
          claim_id: factMatch.id,
          decision: 'corroborated',
          // Variant 1 consequence, made auditable: the extraction's classification is not
          // applied (the held claim's stands) and is not silently dropped either.
          ...(latest.claim_type !== claimType ? { extraction_claim_type: claimType } : {}),
          ...demotedFpNote,
        });
      }
      continue;
    }

    // ── F1b fallback (ADR-0005 amendment of 2026-09-15, kanban `t_6c39a895`): the fingerprint
    // matched a demoted duplicate and NO active claim asserts the fact (the survivor was
    // forgotten or erased, or subject resolution finds nothing). The creation key still
    // suppresses a duplicate creation — extend the matched claim, as before the amendment:
    // the evidence is preserved on the claim the store holds, the version spread carries the
    // demotion forward (nothing releases it), and no third claim is minted for a fact whose
    // exact creation already happened.
    if (existingByFp && fpMatchIsDemoted) {
      if (existingByFp.epistemic_owner !== 'user') attachCorroboration(existingByFp);
      continue;
    }

    const record: ActiveClaimVersion = {
      claim_id: nextClaimId(),
      version: 1,
      state: 'active',
      content,
      claim_type: claimType,
      claim_role: claimRole,
      author: 'agent',
      epistemic_owner: 'agent',
      fingerprint: fp,
      confidence: 'low',
      epistemic_tag: 'inference',
      scope: obs.scope,
      derived_from: [obs.id],
      relations: [],
      created_at: ctx.commitTs,
      version_at: ctx.commitTs,
      operation_id: nextOperationId(),
      actor_id: ctx.podActorId,
      tags: [],
      semantic: materializeSemantic(claim, entityInfo.type, ctx.commitTs, sensitive),
    };
    ctx.fingerprintIndex?.upsertVersion(record);
    records.push({ record, isNew: true });
    ctx.entityHints?.set(record.claim_id, {
      name: entityInfo.name,
      type: entityInfo.type,
      predicate: claim.predicate,
      sensitive,
    });
  }

  return {
    outcome: allClaims.length === 0 ? 'no_claims' : 'claims_processed',
    candidates_found: allClaims.length,
    records,
    fact_identity: factIdentity,
    llm_tried,
    llm_failed,
    llm_skippedsensitive,
  };
}

/**
 * The prior result of a REFLECT, reconstructed from the committed
 * `reflect.explicit` entry that recorded it — protocol v0.5.0, "Idempotency
 * and commit identity": the same OperationId plus an identical canonical
 * payload returns the PRIOR RESULT. The entry is appended only after the
 * compile has finished, so it is the durable record of a run that committed;
 * its counts are that run's counts.
 *
 * Every count this returns comes from the entry, so the result is
 * self-consistent — never a recorded count next to a freshly measured one
 * (the mixed `claims_created` / `pages_compiled` result this replaces,
 * `t_efa8d5a8`). Every telemetry count is 0 because THIS call produced
 * nothing, and `freshness` is omitted rather than filled with a current-state
 * read, for the same reason. `synthesis_deferred` is carried over when the
 * recorded run deferred L2 synthesis, because that is what its prior result
 * carried. The audit list and `git_sha` are not part of the entry, so a
 * replayed result carries neither; the durable audit trail of the operation
 * is the operations-log entry itself.
 *
 * Both counts have been recorded on every `reflect.explicit` entry written by
 * every build in this tree (measured: the writer has emitted them since the
 * initial commit `d8a2126`), so the guard below is fail-closed rather than a
 * live path: an entry carrying no counts must not be reported as a 0/0 run.
 */
function replayedReflectResult(entry: OpLogEntry): CompileHandlerResult {
  const claimsCreated = entry.details?.['claims_created'];
  const pagesCompiled = entry.details?.['pages_compiled'];
  if (typeof claimsCreated !== 'number' || typeof pagesCompiled !== 'number') {
    throw new ProtocolError('conflict', `operation_id '${entry.operation_id}' has no replayable REFLECT result`);
  }
  const telemetry: CompileHandlerResult['telemetry'] = {
    observations_processed: 0,
    claims_extracted_per_observation: {},
    observations_with_zero_claims: [],
    entity_merges: [],
    entities_created_new: [],
    layer3_indexed_count: 0,
    duration_ms: 0,
    timed_out: false,
    stage_durations_ms: {},
    llm_extraction_attempted: 0,
    llm_extraction_failed: 0,
    llm_extraction_skipped_sensitive: 0,
    llm_synthesis_attempted: 0,
    llm_synthesis_failed: 0,
    llm_synthesis_skipped_sensitive: 0,
    replayed: true,
  };
  if (entry.details?.['synthesis_deferred'] === true) telemetry.synthesis_deferred = true;
  return {
    pages_compiled: pagesCompiled,
    claims_created: claimsCreated,
    audit: [],
    telemetry,
  };
}

export async function handleCompile(
  params: CompileParams,
  evidenceDir: string,
  wikiDir: string,
  layer0: Layer0Index,
  store: ClaimStore,
  searchIndex: SearchIndex,
  config: SmartwareConfig,
  dataDir?: string,
  commitCtx?: CommitContext,
  commitHooks?: ReflectCommitHooks,
): Promise<CompileHandlerResult> {
  // Omitting scope compiles ALL scopes; only the owner may do that. A non-owner
  // must name a scope they're granted, else a grant check on one lane would
  // authorise a compile across every scope.
  if (!params.scope && !isOwner(params.actor.id, config)) {
    throw new ProtocolError('invalid_scope', 'A scope is required to compile; only the owner may compile all scopes.');
  }
  // `undefined` IS the "every scope" spelling — the same absence the rest of
  // this handler and its callees already read (CompileOptions.scope, the
  // compiler's `if (options.scope && …)` gather guard, reflectAutoCreateClaims'
  // scope filter, syncSearchFromClaims). Never a lane literal: filtering claim
  // production by an unregistered lane and then naming that lane in the
  // operations log is a scope the caller never asked for. An unnamed compile is
  // owner-gated above, so the grant check applies only to a named lane.
  const targetScope = params.scope;
  if (targetScope) requireGrant(params.actor.id, 'compile', targetScope, config);

  if (params.operation_id && !OPERATION_ID_PATTERN.test(params.operation_id)) {
    throw new ProtocolError('invalid_parameter', `Invalid operation_id '${params.operation_id}'`);
  }
  if (params.operation_id && !commitCtx) {
    throw new ProtocolError('invalid_parameter', 'operation_id requires an operations directory');
  }
  const parentPayloadHash = computePayloadHash({
    actor_id: params.actor.id,
    scope: params.scope ?? null,
    entity_id: params.entity_id ?? null,
    use_llm: Boolean(params.use_llm),
  });
  // Intent matching via the derived SQLite ops index (spec §7 landmine):
  // resolve the parent entry by PK instead of a full JSONL scan per compile.
  // Falls back to the canonical scan only when the index cannot be opened.
  let opsIndex: OpsIndex | null = null;
  if (commitCtx) {
    try {
      opsIndex = openOpsIndex(
        commitCtx.opsDir,
        defaultOpsIndexPath(dataDir ?? dirname(commitCtx.opsDir)),
      );
    } catch {
      // Derived index unavailable (e.g. read-only pod) — slow path, still correct.
      opsIndex = null;
    }
  }
  const parentEntry = params.operation_id && commitCtx
    ? (opsIndex
      ? opsIndex.getByOperationId(params.operation_id) ?? undefined
      : [...readAllOpLogEntries(commitCtx.opsDir)]
        .find(entry => entry.operation_id === params.operation_id))
    : undefined;
  if (parentEntry && (parentEntry.op !== 'reflect.explicit'
    || parentEntry.actor_id !== params.actor.id
    || parentEntry.details?.['payload_hash'] !== parentPayloadHash)) {
    throw new ProtocolError('conflict', `operation_id '${params.operation_id}' was already used with a different payload`);
  }
  // A matched operation_id IS the prior result (protocol v0.5.0, "Idempotency
  // and commit identity"), so the replay stops here. Continuing into the
  // compile below re-ran claim production, L2 synthesis, L3 indexing and
  // `reflect.auto` receipts while returning the entry's recorded
  // `claims_created` next to a freshly measured `pages_compiled` — a result
  // that described two different runs at once, and writes a retry did not ask
  // for (`t_efa8d5a8`). Crash recovery is unaffected: this entry is appended
  // only AFTER the compile returns, so an interrupted run has no entry to
  // match and its retry compiles legitimately (fresh behaviour needs a fresh
  // operation_id — see `docs/adr/0018-reflect-replay-returns-the-recorded-result.md`).
  if (parentEntry) {
    opsIndex?.close();
    return replayedReflectResult(parentEntry);
  }

  // A refusal concerns the observations that a model reads, so it counts as a run with a model.
  const useLLM: LLMUse = params.llm_refusal ? true : params.use_llm ?? false;
  let reflectionStats: ReflectAutoStats = {
    llmRefusal: params.llm_refusal,
    claimsCreated: 0,
    llmAttempted: 0,
    llmFailed: 0,
    llmSkippedSensitive: 0,
    llmWaiting: 0,
  };
  const entityHints = new Map<string, { name: string; type: string; predicate?: string; sensitive?: boolean }>();
  /** One evidence parse for the whole pipeline (§11.2b re-scope) — set when
   *  dataDir is present; compile/replay reuse it instead of re-reading. */
  let observations: import('../layer0/types.js').Observation[] | undefined;

  if (dataDir) {
    // O(1) fingerprint dedup (spec §11.2): the derived index replaces the
    // per-claim JSONL/store scans that made compile O(N²). Regenerable from
    // the canonical L1 JSONL, so open-failure degrades to the scan path.
    let fingerprintIndex: FingerprintIndex | null = null;
    try {
      fingerprintIndex = openFingerprintIndex(dataDir, defaultFingerprintIndexPath(dataDir));
    } catch {
      fingerprintIndex = null;
    }
    // One evidence parse for the whole pipeline (spec §11.2b re-scope):
    // reflect production, L2 gather and reconcile each used to re-read the
    // full JSONL — ~8% of the timed pipeline at 50k.
    observations = [...readAll(evidenceDir)];
    try {
      reflectionStats = await reflectAutoCreateClaims(
        evidenceDir,
        dataDir,
        layer0,
        store,
        targetScope,
        config,
        useLLM,
        { refusal: params.llm_refusal, wait: params.wait_for_llm === true },
        commitCtx,
        entityHints,
        commitHooks,
        opsIndex ?? undefined,
        fingerprintIndex ?? undefined,
        observations,
      );
      // Sync only what this run committed into the L1 JSONL — the store is a
      // latest-active view, so pre-existing versions were already synced.
      // (§11.2b) One transaction + chunked multi-row INSERT + entity memo:
      // the per-row path measured ~20% of the 50k pipeline.
      const reflectResult = reflectionStats as ReflectAutoCreateResult;
      store.syncFromJsonlVersionsBatch(
        reflectResult.committed_records,
        reflectResult.committed_new_ids,
        entityHints,
      );
      // Sync-path freshness (spec §10a): observations that reached a terminal
      // outcome are EXTRACTED — claims now rank above the retained raw
      // evidence. Per-observation failures never occur here (outcomes are
      // recorded); a hard failure surfaces as an error while observations
      // stay 'unverified' (raw-searchable, not silently dropped). Batched —
      // this loop was the measured compile bottleneck at 50k (§11.2 re-run).
      searchIndex.updateObservationsFreshness(
        (reflectionStats as ReflectAutoCreateResult).processed_observation_ids,
        'EXTRACTED',
      );
    } finally {
      opsIndex?.close();
      fingerprintIndex?.close();
    }
  } else {
    opsIndex?.close();
  }

  const options: CompileOptions = {
    scope: targetScope,
    entityId: params.entity_id,
    // A provider that has just turned the notes away would turn the pages away too.
    useLLM: reflectionStats.llmRefusal ? false : useLLM,
    observations: dataDir ? observations : undefined,
  };

  const statusCounts = layer0.countByStatus();

  // §11.2b re-scope: deferred wiki synthesis. The L2 stage (gather + page
  // synthesis + git commit) is the synchronous handler's largest residual
  // cost; the compile queue worker produces claims per-observation without
  // it. Claim production + L1/L3 + freshness remain the handler's contract;
  // pages are compiled separately afterwards and the manifest below
  // reflects the pre-synthesis page count until that runs.
  if (params.defer_synthesis === true) {
    // L3 claim window is part of the deferred handler's contract ("claim
    // production + L1/L3 + freshness"): without this, claims produced by the
    // handler would not be searchable until the deferred L2 step runs.
    const l3Synced = syncSearchFromClaims(store, searchIndex, targetScope);
    writeManifest(wikiDir, config, {
      layer0: {
        total: layer0.totalCount(),
        accepted: statusCounts['accepted'] ?? 0,
        quarantined: statusCounts['quarantined'] ?? 0,
        tombstoned: statusCounts['tombstoned'] ?? 0,
      },
      layer1: { claims: store.claimCount(), entities: store.entityCount() },
      layer2: { pages: countWikiPages(wikiDir) },
    });

    const handlerResult: CompileHandlerResult = {
      pages_compiled: 0,
      claims_created: reflectionStats.claimsCreated,
      audit: [],
      telemetry: {
        observations_processed: 0,
        claims_extracted_per_observation: {},
        observations_with_zero_claims: [],
        entity_merges: [],
        entities_created_new: [],
        layer3_indexed_count: l3Synced,
        duration_ms: 0,
        timed_out: false,
        stage_durations_ms: {},
        llm_extraction_attempted: reflectionStats.llmAttempted,
        llm_extraction_failed: reflectionStats.llmFailed,
        llm_extraction_skipped_sensitive: reflectionStats.llmSkippedSensitive,
        llm_synthesis_attempted: 0,
        llm_synthesis_failed: 0,
        llm_synthesis_skipped_sensitive: 0,
        ...refusalTelemetry(reflectionStats),
        freshness: searchIndex.countObservationsByFreshness(),
        synthesis_deferred: true,
      },
    };
    if (params.operation_id && commitCtx) {
      appendOpLogEntry(commitCtx.opsDir, {
        operation_id: params.operation_id,
        actor_id: params.actor.id,
        timestamp: new Date().toISOString(),
        op: 'reflect.explicit',
        details: {
          payload_hash: parentPayloadHash,
          // The lane the caller named, or null for an unscoped run — never a
          // lane literal. `null` is the same spelling `payload_hash` above is
          // computed over, so the entry stays self-consistent, and it is
          // distinguishable from a key the writer forgot to emit.
          scope: targetScope ?? null,
          claims_created: reflectionStats.claimsCreated,
          pages_compiled: 0,
          synthesis_deferred: true,
        },
      });
    }
    return handlerResult;
  }

  const compiled = await compile(evidenceDir, wikiDir, layer0, store, config, options, searchIndex);

  for (const page of compiled.pages) {
    searchIndex.indexPage(page);
  }

  writeManifest(wikiDir, config, {
    layer0: {
      total: layer0.totalCount(),
      accepted: statusCounts['accepted'] ?? 0,
      quarantined: statusCounts['quarantined'] ?? 0,
      tombstoned: statusCounts['tombstoned'] ?? 0,
    },
    layer1: { claims: store.claimCount(), entities: store.entityCount() },
    layer2: { pages: countWikiPages(wikiDir) },
  });

  const telemetry: CompileHandlerResult['telemetry'] = {
    ...compiled.telemetry,
    // State-based freshness payload contract (spec §10a): literal
    // unverified / EXTRACTED / FAILED counts on the compile result so
    // clients assert compile state instead of inferring it from search.
    freshness: searchIndex.countObservationsByFreshness(),
    llm_extraction_attempted: reflectionStats.llmAttempted,
    llm_extraction_failed: reflectionStats.llmFailed,
    llm_extraction_skipped_sensitive: reflectionStats.llmSkippedSensitive,
    ...refusalTelemetry(reflectionStats),
  };
  if (params.operation_id && commitCtx) {
    appendOpLogEntry(commitCtx.opsDir, {
      operation_id: params.operation_id,
      actor_id: params.actor.id,
      timestamp: new Date().toISOString(),
      op: 'reflect.explicit',
      details: {
        payload_hash: parentPayloadHash,
        scope: targetScope ?? null,
        claims_created: reflectionStats.claimsCreated,
        pages_compiled: compiled.pages.length,
      },
    });
  }

  const handlerResult: CompileHandlerResult = {
    pages_compiled: compiled.pages.length,
    claims_created: reflectionStats.claimsCreated,
    git_sha: compiled.gitSha,
    audit: compiled.audit,
    telemetry,
  };
  return handlerResult;
}

function refusalTelemetry({ llmRefusal, llmWaiting }: ReflectAutoStats): Pick<CompileTelemetry, 'llm_refusal' | 'llm_waiting'> {
  return { ...(llmRefusal ? { llm_refusal: llmRefusal } : {}), ...(llmWaiting ? { llm_waiting: llmWaiting } : {}) };
}

export interface ReflectAutoCreateResult extends ReflectAutoStats {
  /** Observation IDs that reached a terminal outcome during this run. */
  processed_observation_ids: string[];
  /** Claim versions committed during this run (new + extended). */
  committed_records: ActiveClaimVersion[];
  /** Fresh claim ids created by this run (never existed in the store). */
  committed_new_ids: Set<string>;
}

async function reflectAutoCreateClaims(
  evidenceDir: string,
  dataDir: string,
  layer0: Layer0Index,
  store: ClaimStore,
  /** The lane to compile, or `undefined` for every scope (owner-gated by the
   *  caller) — the filter below treats absence as "no scope filter". */
  scope: string | undefined,
  config: SmartwareConfig,
  useLLM: LLMUse,
  llm: LLMRunState,
  commitCtx?: CommitContext,
  entityHints?: Map<string, { name: string; type: string; predicate?: string; sensitive?: boolean }>,
  commitHooks?: ReflectCommitHooks,
  opsIndex?: OpsIndex,
  fingerprintIndex?: FingerprintIndex,
  observations?: import('../layer0/types.js').Observation[],
): Promise<ReflectAutoCreateResult> {
  const podActorId = substrateActorId(config);
  let created = 0;
  let llmAttempted = 0;
  let llmFailed = 0;
  let llmSkippedSensitive = 0;
  let llmWaiting = 0;

  const processedObsIds = new Set<string>();
  if (commitCtx) {
    const entries = opsIndex
      ? opsIndex.entriesByOp('reflect.auto')
      : [...readAllOpLogEntries(commitCtx.opsDir)];
    for (const entry of entries) {
      if (isReflectAutoTerminalReceipt(entry)) {
        processedObsIds.add(entry.details['observation_id']);
      }
    }
  } else {
    for (const v of iterAllClaimVersions(dataDir)) {
      for (const obsId of v.derived_from) processedObsIds.add(obsId);
    }
  }
  const contextClaimIds = new Set(
    store.getActiveClaims(scope)
      .filter((claim) => claim.status === 'active')
      .map((claim) => claim.id),
  );

  // Batched commit surface (spec §11.2): claim versions and ops entries
  // accumulate for the whole run and flush with one fsync per month/day file.
  const pendingRecords: ActiveClaimVersion[] = [];
  const pendingOpEntries: OpLogEntry[] = [];
  const processedObservationIds: string[] = [];
  /** Claim ids created fresh by this run — known-new (no store lookups). */
  const committedNewIds = new Set<string>();

  const markComplete = (
    observationId: string,
    observationScope: string,
    outcome: ReflectAutoTerminalOutcome,
    details: Record<string, unknown> = {},
  ): void => {
    if (commitCtx) {
      const receipt: ReflectAutoTerminalReceipt = {
        ...details,
        observation_id: observationId,
        scope: observationScope,
        reflection_complete: true,
        outcome,
      };
      pendingOpEntries.push({
        operation_id: nextOperationId(),
        actor_id: podActorId,
        timestamp: new Date().toISOString(),
        op: 'reflect.auto',
        details: receipt,
      });
    }
    processedObsIds.add(observationId);
    processedObservationIds.push(observationId);
  };

  // One evidence parse for the whole pipeline (spec §11.2b re-scope): the
  // gather/reconcile stages re-read the same JSONL — at 50k obs that was
  // ~8% of the timed pipeline. Callers that already parsed evidence pass it.
  const allObservations = observations ?? [...readAll(evidenceDir)];

  // Fingerprint upserts in one transaction: 50k autocommits measured ~13%.
  if (fingerprintIndex) fingerprintIndex.beginBatch();
  try {
    for (const obs of allObservations) {
      if (obs.status !== 'accepted') continue;
      if (obs.type === 'claim_extracted' || obs.type === 'correction' || obs.type === 'tombstone') continue;
      if (scope && obs.scope !== scope) continue;
      if (layer0.getEffectiveStatus(obs.id) !== 'accepted') continue;
      if (processedObsIds.has(obs.id)) continue;
      if (isContextOnlyObservation(obs, contextClaimIds)) {
        markComplete(obs.id, obs.scope, 'ignored_context_only');
        continue;
      }

      let bodyText: string;
      if (typeof obs.content.body === 'string') {
        bodyText = obs.content.body;
      } else if (obs.content.body && typeof obs.content.body === 'object' && 'body' in obs.content.body) {
        const inner = (obs.content.body as { body: unknown }).body;
        bodyText = typeof inner === 'string' ? inner : JSON.stringify(inner);
      } else {
        bodyText = JSON.stringify(obs.content.body);
      }

      if (!bodyText || bodyText.length < 10) {
        markComplete(obs.id, obs.scope, 'ignored_short_content');
        continue;
      }

      // Shared per-observation production — identical records, dedup decisions,
      // and receipts on the synchronous reflect path and the compile queue.
      const production = await produceObservationClaims(obs, bodyText, {
        dataDir,
        store,
        config,
        useLLM: mayUseLLM(useLLM),
        llm,
        podActorId,
        commitTs: new Date().toISOString(),
        entityHints,
        fingerprintIndex,
      });
      if (production.llm_tried) llmAttempted++;
      if (production.llm_failed) llmFailed++;
      if (production.llm_skippedsensitive) llmSkippedSensitive++;
      if (production.llm_waiting) {
        llmWaiting++;
        continue;
      }
      for (const { record, isNew } of production.records) {
        pendingRecords.push(record);
        pendingOpEntries.push(buildReflectClaimOpEntry(record));
        if (isNew) {
          created++;
          committedNewIds.add(record.claim_id);
        }
      }
      markComplete(
        obs.id,
        obs.scope,
        production.outcome,
        {
          candidates_found: production.candidates_found,
          claim_versions_written: production.records.length,
          // F1 (ADR-0005 D7): a suppressed creation is never silent — the receipt names the
          // fact-identity decision so an operator can see why an observation produced nothing.
          ...(production.fact_identity.length > 0
            ? { fact_identity_matches: production.fact_identity }
            : {}),
        },
      );
    }

    // One flush per run: L1 version appends batched per month file, ops entries
    // batched per UTC day file (spec §11.2: one fsync per N).
    commitReflectClaimBatch(dataDir, pendingRecords, pendingOpEntries, commitCtx, commitHooks);
    fingerprintIndex?.flushBatch();
  } catch (error) {
    // Never leave a partial overlay: nothing was committed — the derived
    // index must not claim versions the L1 JSONL doesn't hold.
    fingerprintIndex?.discardBatch();
    throw error;
  }

  return {
    claimsCreated: created,
    llmAttempted,
    llmFailed,
    llmSkippedSensitive,
    llmWaiting,
    llmRefusal: llm.refusal,
    processed_observation_ids: processedObservationIds,
    committed_records: pendingRecords,
    committed_new_ids: committedNewIds,
  };
}

/**
 * Rule A — the protocol's one fact-identity predicate (ADR-0003, ADR-0005 D1) — asked of the
 * store for one candidate claim: `(subject_id, predicate, scope, normaliseValue(object),
 * validity.to === null)`. Returns the survivor (earliest-minted claim id) or null.
 *
 * The subject is resolved with the same `resolveEntity` call the store applies when it
 * materialises the candidate, so the `subject_id` asked about is the one the claim would carry.
 * (A second, exact-name-only lookup would be a second entity-resolution rule — the divergence
 * this ADR series exists to close.)
 */
function findFactIdentityMatch(
  ctx: ProduceObservationContext,
  scope: string,
  claim: ReflectionCandidate,
  subjectType: string,
): Claim | null {
  const subject = resolveEntity(claim.subject_name, subjectType, scope, ctx.store);
  const matches = ctx.store.findActiveFactMatches(subject.id, {
    predicate: claim.predicate,
    scope,
    object: claim.object,
  });
  return matches[0] ?? null;
}

/** Latest ACTIVE canonical version for one claim — the record is the authority for state. */
function latestActiveVersion(ctx: ProduceObservationContext, claimId: string): ActiveClaimVersion | null {
  const latest = ctx.fingerprintIndex
    ? ctx.fingerprintIndex.activeByClaimId(claimId)
    : readLatestVersion(ctx.dataDir, claimId);
  return latest?.state === 'active' ? latest : null;
}

/**
 * Is this canonical version a mechanically demoted duplicate? `resolveFactMatches` records the
 * demotion on the demoted claim's own version records (`superseded_by` + `superseded_at`, F2 /
 * ADR-0003 → *Carry-forward across hand-built version records*) and every materialisation derives
 * the row from those records — so the record is the authority. The store row is consulted as
 * well, so a tree without the F2 fix — where the demotion is projection-only and the record
 * lacks the field — still routes fresh corroboration away from a claim the recall surface hides.
 */
function isDemotedDuplicate(ctx: ProduceObservationContext, version: ActiveClaimVersion): boolean {
  if (version.superseded_by != null) return true;
  const row = ctx.store.getClaim(version.claim_id);
  return row?.superseded_by != null || row?.status === 'superseded';
}

function findByFingerprint(dataDir: string, fp: string): ActiveClaimVersion | null {
  const latest = new Map<string, { version: number; active: ActiveClaimVersion | null }>();
  for (const v of iterAllClaimVersions(dataDir)) {
    if (v.fingerprint !== fp) continue;
    const existing = latest.get(v.claim_id);
    if (existing && existing.version >= v.version) continue;
    latest.set(v.claim_id, {
      version: v.version,
      active: v.state === 'active' ? v as ActiveClaimVersion : null,
    });
  }
  for (const entry of latest.values()) {
    if (entry.active) return entry.active;
  }
  return null;
}

function findSemanticMatch(
  dataDir: string,
  store: ClaimStore,
  structuredFingerprint: string,
): ActiveClaimVersion | null {
  for (const claim of store.getActiveClaims()) {
    const candidate = computeStructuredClaimFingerprint(
      claim.subject_name,
      claim.predicate,
      claim.object,
      claim.scope,
      (claim.claim_type ?? 'hypothesis'),
    );
    if (candidate !== structuredFingerprint) continue;
    const latest = readLatestVersion(dataDir, claim.id);
    if (latest?.state === 'active') return latest;
  }
  return null;
}

export { handleCompile as handleReflect };
export type { CompileParams as ReflectParams, CompileHandlerResult as ReflectResult };
