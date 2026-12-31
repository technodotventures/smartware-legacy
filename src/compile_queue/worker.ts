// Compile worker — drains the durable compile queue and turns raw
// observations into L1 claim versions in the background (spec §9.1: sync-raw
// write path, async compile on a durable queue; §10a: state-based freshness).
//
// The OBSERVE write path never extracts claims: it writes the raw
// observation to Layer 0, indexes it raw-searchable ('unverified'), and
// enqueues a compile job. This worker claims jobs in batches, runs the same
// per-observation production the synchronous REFLECT handler uses
// (produceObservationClaims — identical dedup decisions and receipts), and
// commits with batched appends (one fsync per month/day file). Freshness
// transitions are the only compile-queue side effect on the raw window:
//   success → 'EXTRACTED'   (claim ranks above; obs retained as evidence)
//   failure → 'FAILED'      (obs stays raw-searchable forever; flagged)
//
// Durability model: the queue row is the job ledger; claim versions + ops
// entries are flushed BEFORE the job completes, so a crash mid-batch leaves
// the job 'running' → reset to 'pending' on the next open → re-processed.
// The fingerprint index makes re-processing idempotent (matching claims
// already written are deduplicated, and the receipt is re-emitted).

import { readAll } from '../layer0/log.js';
import { isContextOnlyObservation } from '../layer2/compiler.js';
import type { Layer0Index } from '../layer0/index.js';
import type { Observation } from '../layer0/types.js';
import type { ClaimStore } from '../layer1/store.js';
import type { Claim } from '../layer1/types.js';
import type { SearchIndex } from '../layer3/search.js';
import { substrateActorId, type SmartwareConfig } from '../config.js';
import { defaultFingerprintIndexPath, openFingerprintIndex, type FingerprintIndex } from './fingerprint.js';
import { CompileQueue, defaultCompileQueuePath } from './queue.js';
import { nextOperationId } from './ids.js';
import {
  buildReflectClaimOpEntry,
  commitReflectClaimBatch,
  isReflectAutoTerminalReceipt,
  produceObservationClaims,
  type LLMRunState,
  type ReflectAutoTerminalOutcome,
  type ProducedClaim,
  type ProduceObservationContext,
} from '../protocol/reflect.js';
import {
  defaultOpsIndexPath,
  openOpsIndex,
  readAllOpLogEntries,
  type CommitContext,
  type MutationFence,
  type OpLogEntry,
  type OpsIndex,
} from '../ops_log/index.js';
import type { ActiveClaimVersion } from '../layer1/jsonl.js';
import { mayUseLLM, type LLMRefusal, type LLMUse } from '../extraction/llm.js';

/** Background loop interval default (used by startCompileWorker). */
export const DEFAULT_COMPILE_INTERVAL_MS = 2000;
/** Default jobs claimed per drain. */
export const DEFAULT_COMPILE_BATCH_LIMIT = 200;

export interface CompileWorkerContext {
  evidenceDir: string;
  /** Pod data dir — <dataDir>/claims is the L1 canonical surface. */
  dataDir: string;
  layer0: Layer0Index;
  store: ClaimStore;
  searchIndex: SearchIndex;
  config: SmartwareConfig;
  opsDir?: string;
  /** Storage-level fencing (ADR-0010); absent = unfenced caller. */
  fence?: MutationFence | null;
  queue: CompileQueue;
  fingerprintIndex: FingerprintIndex;
}

export interface CompileBatchResult {
  claimed: number;
  processed: number;
  new_claims: number;
  claim_versions_written: number;
  extracted: number;
  failed: number;
  failed_observation_ids: string[];
  /** Put back in the queue, because the model provider turned requests away (`waitForLLM`). */
  waiting: number;
  /** Why it turned them away, now or before (`llmRefusal`). The batch did not ask it again. */
  llm_refusal?: LLMRefusal;
}

/**
 * The substrate ActorId this worker's autonomous writes carry.
 *
 * Kept as the compile-queue barrel's public name; mints through the one
 * canonical helper (`substrateActorId`, src/config.ts) so the queue, the
 * synchronous REFLECT handler and dream write the same identity.
 */
export function podActorId(config: SmartwareConfig): string {
  return substrateActorId(config);
}

/** Body projection used by the shared production function. */
function observationBodyText(obs: Observation): string {
  if (typeof obs.content.body === 'string') return obs.content.body;
  if (obs.content.body && typeof obs.content.body === 'object' && 'body' in obs.content.body) {
    const inner = (obs.content.body as { body: unknown }).body;
    return typeof inner === 'string' ? inner : JSON.stringify(inner);
  }
  return JSON.stringify(obs.content.body);
}

/** Safe error message (no content/PII in durable surfaces). */
function errorLabel(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 240);
}

export interface CompileBatchOptions {
  limit?: number;
  useLLM?: LLMUse;
  /**
   * When the model provider turns requests away (no credit, a refused key, no connection), keep the
   * observations it has not read in the queue. Without this, local rules read them and they are complete.
   */
  waitForLLM?: boolean;
  /**
   * Set when the host already knows that the model provider turns requests away. The batch then sends no
   * request, whatever `useLLM` says. With `waitForLLM` it takes only the jobs that need no model, such as
   * private observations, and leaves the others in their place in the queue.
   */
  llmRefusal?: LLMRefusal;
}

/**
 * Claim one queue batch and compile it. Empty result when nothing is pending.
 * Never throws for per-observation failures — those become FAILED jobs.
 */
export async function runCompileBatch(
  ctx: CompileWorkerContext,
  opts: CompileBatchOptions & { produce?: typeof produceObservationClaims } = {},
  retry?: { observationId: string; scope: string },
): Promise<CompileBatchResult> {
  const limit = opts.limit ?? DEFAULT_COMPILE_BATCH_LIMIT;
  const llm: LLMRunState = { refusal: opts.llmRefusal, wait: opts.waitForLLM === true };
  // A refusal concerns the observations that a model reads, so it counts as a run with a model.
  const useLLM: LLMUse = opts.llmRefusal ? true : opts.useLLM ?? false;
  const jobs = retry
    ? ctx.queue.claimFailure(retry.observationId, retry.scope)
    : ctx.queue.claimBatch(limit, llm.refusal && llm.wait ? id => !ctx.layer0.mayReachModel(id) : undefined);
  if (jobs.length === 0) {
    return {
      claimed: 0, processed: 0, new_claims: 0, claim_versions_written: 0, extracted: 0, failed: 0, failed_observation_ids: [], waiting: 0,
      ...(llm.refusal ? { llm_refusal: llm.refusal } : {}),
    };
  }

  const jobIds = new Set(jobs.map(job => job.observation_id));
  if (retry) ctx.searchIndex.updateObservationFreshness(retry.observationId, 'unverified');
  const obsById = new Map<string, Observation>();
  for (const obs of readAll(ctx.evidenceDir)) {
    if (jobIds.has(obs.id)) obsById.set(obs.id, obs);
  }

  const actorId = podActorId(ctx.config);
  const commitCtx: CommitContext | undefined = ctx.opsDir
    ? { opsDir: ctx.opsDir, fence: ctx.fence ?? null }
    : undefined;
  const produce = opts.produce ?? produceObservationClaims;
  let waiting = 0;
  const contexts = new Map<string, Set<string>>();
  const pending: Array<{
    id: string;
    records: ProducedClaim[];
    receipt: OpLogEntry;
    failure?: string;
  }> = [];
  // Earlier work in the same batch must participate in deduplication, but
  // cannot reach the durable fingerprint index before its canonical commit.
  const byFingerprint = new Map<string, ActiveClaimVersion>();
  const byId = new Map<string, ActiveClaimVersion>();
  function isolatedFingerprints(): NonNullable<ProduceObservationContext['fingerprintIndex']> {
    const fingerprints = new Map<string, ActiveClaimVersion>();
    const ids = new Map<string, ActiveClaimVersion>();
    return {
      activeByFingerprint: fp => fingerprints.get(fp) ?? byFingerprint.get(fp) ?? ctx.fingerprintIndex.activeByFingerprint(fp),
      activeByClaimId: id => ids.get(id) ?? byId.get(id) ?? ctx.fingerprintIndex.activeByClaimId(id),
      upsertVersion(record) {
        if (record.state !== 'active') return;
        fingerprints.set(record.fingerprint, record);
        ids.set(record.claim_id, record);
      },
    };
  }

  for (const job of jobs) {
    const obs = obsById.get(job.observation_id);
    // Effective-status guard (spec §10): a scope-level erasure/offboarding
    // marker flips an observation's Layer-0 status while its JSONL status
    // stays 'accepted' (the marker is a separate event). Compiling an erased
    // observation would resurrect the content the FORGET.SCOPE retired, so
    // the worker consults Layer 0, not just the raw row.
    const effective = obs ? (ctx.layer0.getEffectiveStatus(obs.id) ?? obs.status) : null;
    if (!obs || effective !== 'accepted' || obs.type === 'claim_extracted' || obs.type === 'correction' || obs.type === 'tombstone' || obs.type === 'erasure') {
      // Nothing to compile: terminal state, or the job is a ghost. Mark done
      // so the ledger stays clean; the raw window is not affected (these
      // observations are either not indexed or status-filtered already).
      ctx.queue.complete(job.observation_id);
      continue;
    }

    try {
      if (obs.provenance.informed_by?.length) {
        let active = contexts.get(obs.scope);
        if (!active) {
          active = new Set(ctx.store.getActiveClaims(obs.scope).filter(c => c.status === 'active').map(c => c.id));
          contexts.set(obs.scope, active);
        }
        if (isContextOnlyObservation(obs, active)) {
          pending.push({
            id: obs.id, records: [],
            receipt: reflectReceipt(obs, actorId, 'ignored_context_only', { candidates_found: 0, claim_versions_written: 0 }),
          });
          continue;
        }
      }
      const bodyText = observationBodyText(obs);
      if (!bodyText || bodyText.length < 10) {
        // Observed but not extractable — resolution is terminal, not a failure.
        pending.push({
          id: obs.id, records: [],
          receipt: reflectReceipt(obs, actorId, 'ignored_short_content', { candidates_found: 0, claim_versions_written: 0 }),
        });
        continue;
      }

      const production = await produce(obs, bodyText, {
        dataDir: ctx.dataDir,
        store: ctx.store,
        config: ctx.config,
        useLLM: mayUseLLM(useLLM),
        llm,
        podActorId: actorId,
        commitTs: new Date().toISOString(),
        fingerprintIndex: isolatedFingerprints(),
      });
      if (production.llm_waiting) {
        ctx.queue.defer(obs.id);
        waiting++;
        continue;
      }
      const receipt = reflectReceipt(obs, actorId, production.outcome, {
        candidates_found: production.candidates_found,
        claim_versions_written: production.records.length,
        ...(production.fact_identity.length > 0 ? { fact_identity_matches: production.fact_identity } : {}),
      });
      for (const { record } of production.records) {
        byFingerprint.set(record.fingerprint, record);
        byId.set(record.claim_id, record);
      }
      pending.push({ id: obs.id, records: production.records, receipt });
    } catch (error) {
      const failure = errorLabel(error);
      pending.push({
        id: obs.id, records: [], failure,
        receipt: {
          operation_id: nextOperationId(),
          actor_id: actorId,
          timestamp: new Date().toISOString(),
          op: 'reflect.auto',
          details: {
            reflection_complete: false,
            outcome: 'failed',
            freshness: 'FAILED',
            observation_id: obs.id,
            scope: job.scope,
            error: failure,
          },
        },
      });
    }
  }

  // Extraction may yield for a different observation *after* this one
  // finished. Revalidate the whole batch at the last synchronous boundary.
  // A surviving version that corroborated discarded work must start again
  // against the committed fingerprints. No skipped version or link is safe.
  const discarded = new Set(pending.filter(job =>
    ctx.layer0.getEffectiveStatus(job.id) !== 'accepted').map(job => job.id));
  const live = pending.filter(job => {
    if (discarded.has(job.id)) {
      ctx.queue.complete(job.id);
      return false;
    }
    if (job.records.some(({ record }) => record.derived_from.some(id => discarded.has(id)))) {
      discarded.add(job.id);
      ctx.queue.defer(job.id);
      return false;
    }
    return true;
  });
  const pendingRecords: ActiveClaimVersion[] = [];
  const pendingOpEntries: OpLogEntry[] = [];
  let newClaims = 0;
  for (const job of live) {
    for (const { record, isNew } of job.records) {
      pendingRecords.push(record);
      pendingOpEntries.push(buildReflectClaimOpEntry(record));
      if (isNew) newClaims++;
    }
    pendingOpEntries.push(job.receipt);
  }

  // Commit: batched appends (one fsync per month/day file), THEN close the
  // queue rows + flip freshness, so a crash between flush and completion
  // re-runs the job idempotently instead of losing the claims.
  if (pendingRecords.length > 0 || pendingOpEntries.length > 0) {
    commitReflectClaimBatch(ctx.dataDir, pendingRecords, pendingOpEntries, commitCtx);
    for (const record of pendingRecords) ctx.fingerprintIndex.upsertVersion(record);
    // Mirror the new versions into the L1 store. One transaction per
    // connection: the store and the search index share the SQLite FILE but
    // use separate connections, so each writes inside its own transaction
    // (a cross-connection transaction deadlocks on SQLITE_BUSY).
    let mirrored: Claim[] = [];
    ctx.store.transaction(() => {
      for (const record of pendingRecords) {
        ctx.store.syncFromJsonlVersion(record);
        const claim = ctx.store.getClaim(record.claim_id);
        if (claim) mirrored.push(claim);
      }
    });
    if (mirrored.length > 0) ctx.searchIndex.indexSingleClaims(mirrored);
  }

  const succeededJobIds: string[] = [];
  const failedObservationIds: string[] = [];
  for (const job of live) {
    if (job.failure !== undefined) {
      ctx.queue.fail(job.id, job.failure);
      ctx.searchIndex.updateObservationFreshness(job.id, 'FAILED');
      failedObservationIds.push(job.id);
    } else {
      ctx.queue.complete(job.id);
      succeededJobIds.push(job.id);
    }
  }
  if (succeededJobIds.length > 0) {
    ctx.searchIndex.updateObservationsFreshness(succeededJobIds, 'EXTRACTED');
  }

  return {
    claimed: jobs.length,
    processed: succeededJobIds.length,
    new_claims: newClaims,
    claim_versions_written: pendingRecords.length,
    extracted: succeededJobIds.length,
    failed: failedObservationIds.length,
    failed_observation_ids: failedObservationIds,
    waiting,
    ...(llm.refusal ? { llm_refusal: llm.refusal } : {}),
  };
}

/** Terminal receipt with the literal state-based freshness label (§10a). */
function reflectReceipt(
  obs: Observation,
  actorId: string,
  outcome: ReflectAutoTerminalOutcome,
  details: Record<string, unknown>,
): OpLogEntry {
  return {
    operation_id: nextOperationId(),
    actor_id: actorId,
    timestamp: new Date().toISOString(),
    op: 'reflect.auto',
    details: {
      ...details,
      observation_id: obs.id,
      scope: obs.scope,
      reflection_complete: true,
      outcome,
      freshness: 'EXTRACTED',
    },
  };
}

/**
 * Seed/reconcile the durable compile queue with the canonical evidence log.
 * Regenerable check (spec §10a rebuild-equivalence applies to the derived
 * compile state as well):
 *   - jobs left 'running' by a dead process → 'pending' (crash recovery);
 *   - observation with a terminal receipt (ops log) → done + EXTRACTED;
 *   - observation with a failure marker → failed + FAILED;
 *   - any other accepted observation → pending.
 * Returns the number of newly enqueued observations.
 */
export function syncCompileQueue(
  ctx: Pick<CompileWorkerContext, 'evidenceDir' | 'dataDir' | 'layer0' | 'searchIndex' | 'opsDir'>,
  queue: CompileQueue,
): number {
  queue.resetStale();

  const receiptsByObs = new Map<string, { resolved: boolean; failed: boolean }>();
  if (ctx.opsDir) {
    let opsEntries: OpLogEntry[];
    try {
      const opsIndex = openOpsIndex(ctx.opsDir, defaultOpsIndexPath(ctx.dataDir));
      opsEntries = opsIndex.entriesByOp('reflect.auto');
      opsIndex.close();
    } catch {
      opsEntries = [...readAllOpLogEntries(ctx.opsDir)];
    }
    for (const entry of opsEntries) {
      if (isReflectAutoTerminalReceipt(entry)) {
        receiptsByObs.set(entry.details['observation_id'], { resolved: true, failed: false });
      } else if (entry.details?.['outcome'] === 'failed') {
        const obsId = entry.details['observation_id'];
        if (typeof obsId === 'string') {
          receiptsByObs.set(obsId, { resolved: false, failed: true });
        }
      }
    }
  }

  let seeded = 0;
  for (const obs of readAll(ctx.evidenceDir)) {
    if (obs.status !== 'accepted') continue;
    // Layer-0 effective-status guard (spec §10): a scope-level erasure or
    // offboarding marker makes the observation terminal even though its
    // JSONL row says 'accepted'; reseeding it would let the worker re-derive
    // retired content. Terminal observations never enter the queue.
    const effective = ctx.layer0.getEffectiveStatus(obs.id) ?? obs.status;
    if (effective !== 'accepted') continue;
    const state = receiptsByObs.get(obs.id);
    if (state?.resolved) {
      // Regeneration: receipts are the source of terminal outcomes; make the
      // row exist first, then transition it (complete/fail are updates).
      queue.enqueue(obs.id, obs.scope);
      if (queue.get(obs.id)?.status !== 'done') queue.complete(obs.id);
      ctx.searchIndex.updateObservationFreshness(obs.id, 'EXTRACTED');
      continue;
    }
    if (state?.failed) {
      queue.enqueue(obs.id, obs.scope);
      if (queue.get(obs.id)?.status !== 'failed') queue.fail(obs.id, 'compile failed previously');
      ctx.searchIndex.updateObservationFreshness(obs.id, 'FAILED');
      continue;
    }
    const existing = queue.get(obs.id);
    if (existing && (existing.status === 'pending' || existing.status === 'running')) continue;
    queue.enqueue(obs.id, obs.scope);
    seeded++;
  }
  return seeded;
}

/**
 * Open the derived compile-queue artifacts for a pod (queue + fingerprint
 * index) and seed the queue from the evidence log. `undefined` on derived-DB
 * failure (queue disabled, degraded pod).
 */
export async function openCompileQueue(
  ctx: Pick<CompileWorkerContext, 'evidenceDir' | 'dataDir' | 'layer0' | 'searchIndex' | 'opsDir'>,
): Promise<{ queue: CompileQueue; fingerprintIndex: FingerprintIndex } | null> {
  try {
    const queue = new CompileQueue(defaultCompileQueuePath(ctx.dataDir));
    const fingerprintIndex = openFingerprintIndex(ctx.dataDir, defaultFingerprintIndexPath(ctx.dataDir));
    syncCompileQueue(ctx, queue);
    return { queue, fingerprintIndex };
  } catch {
    return null;
  }
}

/**
 * Background loop — one drain per interval. Returns a stop function. The
 * timer is unref'd so it never keeps the process alive by itself.
 */
export function startCompileWorker(
  ctx: CompileWorkerContext,
  opts: { intervalMs?: number; limit?: number } = {},
): { stop: () => void } {
  const intervalMs = opts.intervalMs ?? DEFAULT_COMPILE_INTERVAL_MS;
  let stopped = false;
  let running = false;
  const timer = setInterval(() => {
    if (stopped || running) return;
    running = true;
    runCompileBatch(ctx, { limit: opts.limit })
      .catch(() => { /* batch-level failure is logged by the caller */ })
      .finally(() => { running = false; });
  }, intervalMs);
  timer.unref?.();
  return { stop: () => { stopped = true; clearInterval(timer); } };
}
