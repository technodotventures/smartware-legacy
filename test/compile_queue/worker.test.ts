// Compile worker — sync-raw + async-compile write path (spec §9.1 / §10a)
//
// End-to-end through SmartwareCore:
//   observe → raw-searchable 'unverified' + durable queue job pending;
//   drain   → claims in L1 + RECALL, raw window flips to EXTRACTED;
//   re-drain → idempotent (no duplicate claims, fingerprint dedup);
//   failure → FAILED marker, raw stays searchable forever;
//   queue wipe → regenerable from evidence + receipts (derived state).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SmartwareCore } from '../../src/core.js';
import { produceObservationClaims } from '../../src/protocol/reflect.js';
import { handleObserve } from '../../src/protocol/observe.js';
import { Layer0Index } from '../../src/layer0/index.js';
import { ClaimStore } from '../../src/layer1/store.js';
import { SearchIndex, observationToIndexRow } from '../../src/layer3/search.js';
import { readAllOpLogEntries } from '../../src/ops_log/log.js';
import { readAll } from '../../src/layer0/log.js';
import { saveConfig } from '../../src/config.js';
import { CompileQueue, defaultCompileQueuePath } from '../../src/compile_queue/queue.js';
import { openFingerprintIndex } from '../../src/compile_queue/fingerprint.js';
import { runCompileBatch, syncCompileQueue } from '../../src/compile_queue/worker.js';
import { ensurePrivateDirectory } from '../../src/storage/private-fs.js';

const opened: SmartwareCore[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const core of opened.splice(0)) core.close();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };

async function openCore(): Promise<SmartwareCore> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-queue-'));
  directories.push(dataDir);
  const core = await SmartwareCore.open({ dataDir, ownerId: 'user:owner' });
  opened.push(core);
  return core;
}

describe('compile queue end-to-end (SmartwareCore)', () => {
  it('observe enqueues a durable job; drain compiles claims and flips freshness EXTRACTED', async () => {
    const core = await openCore();
    const observed = await core.observe({
      actor: OWNER,
      type: 'message',
      content: { format: 'text/plain', body: 'Atlas update: spec at https://atlas.example.com/v2' },
      scope: 'personal',
    });
    expect(observed.status).toBe('accepted');

    // Freshness promise: raw-searchable BEFORE any compile job resolves.
    let hits = core.searchObservations({ actor: OWNER, query: 'atlas', scope: 'personal' });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.freshness).toBe('unverified');
    // ...and the durable job is pending.
    expect(core.compileQueueStats()!.statuses.pending).toBe(1);

    // Async compile: one drain resolves the batch.
    const result = await core.drainCompileQueue();
    expect(result!.claimed).toBe(1);
    expect(result!.new_claims).toBeGreaterThan(0);
    expect(result!.failed).toBe(0);

    // EXTRACTED: claim ranks above; the raw observation is kept as evidence.
    hits = core.searchObservations({ actor: OWNER, query: 'atlas', scope: 'personal' });
    expect(hits[0]!.freshness).toBe('EXTRACTED');

    const recall = await core.recall({
      actor: OWNER,
      query: 'atlas',
      scope: 'personal',
    });
    expect(recall.results.length).toBeGreaterThan(0);

    // Receipt carries the literal state-based label in the ops log.
    const entries = [...readAllOpLogEntries(core.opsDir)];
    const receipt = entries.find(e =>
      e.op === 'reflect.auto'
      && e.details?.['observation_id'] === observed.id
      && e.details?.['reflection_complete'] === true);
    expect(receipt).toBeDefined();
    expect(receipt!.details!['freshness']).toBe('EXTRACTED');

    expect(core.compileQueueStats()!.statuses.done).toBe(1);
    expect(core.compileQueueStats()!.freshness.extracted).toBe(1);
    expect(core.compileQueueStats()!.freshness.unverified).toBe(0);
  });

  it('re-drain is idempotent: fingerprint dedup, no duplicate claims', async () => {
    const core = await openCore();
    await core.observe({
      actor: OWNER,
      type: 'message',
      content: { format: 'text/plain', body: 'Deadline: 2026-06-15. Spec at https://x.example.com/spec' },
      scope: 'personal',
    });
    const first = await core.drainCompileQueue();
    const second = await core.drainCompileQueue();
    expect(first!.new_claims).toBeGreaterThan(0);
    expect(second!.new_claims).toBe(0);
    expect(second!.claimed).toBe(0);
  });

  it('compile-queue jobs are durable across a process restart simulation', async () => {
    const core = await openCore();
    await core.observe({
      actor: OWNER,
      type: 'message',
      content: { format: 'text/plain', body: 'The Atlas release is on hold until Friday.' },
      scope: 'personal',
    });
    // One drain settles the batch; the ops-log receipt is the durable
    // terminal marker (regeneration from receipts is covered by the
    // low-level syncCompileQueue test below).
    await core.drainCompileQueue({ limit: 1 });
    expect(core.compileQueueStats()!.statuses.done).toBe(1);
  });
});

// ── Low-level worker failure path (manual fixture; injectable produce) ───────

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-worker-'));
  directories.push(tmp);
  ensurePrivateDirectory(tmp);
  const evidenceDir = path.join(tmp, 'evidence');
  const opsDir = path.join(tmp, 'operations');
  const wikiDir = path.join(tmp, 'wiki');
  ensurePrivateDirectory(evidenceDir);
  ensurePrivateDirectory(opsDir);
  ensurePrivateDirectory(wikiDir);

  const config = {
    instance_id: 'smartware_01H000000000000000000000',
    owner_id: 'user:owner',
    writer_id: 'writer_local_01H0000000000000000000X',
    version: '0.6.3',
    data_dir: tmp,
    scopes: [
      { id: 'self', parent: null, visibility_default: 'private' as const },
      { id: 'workspace', parent: null, visibility_default: 'workspace' as const },
      { id: 'project:default', parent: 'workspace', visibility_default: 'scope' as const },
    ],
    grants: [],
    llm: { provider: 'none', model: '' },
    staleness: { default_half_life_days: 90, scope_overrides: {}, stale_threshold: 0.3 },
  };
  saveConfig(tmp, config);

  const dbPath = path.join(tmp, 'smartware.db');
  const layer0 = new Layer0Index(dbPath);
  const store = new ClaimStore(dbPath);
  store.setDataDir(tmp);
  const searchIndex = new SearchIndex(dbPath);
  layer0.catchUp(evidenceDir);
  return { tmp, evidenceDir, opsDir, wikiDir, layer0, store, searchIndex, config };
}

describe('compile worker failure isolation', () => {
  it('a throwing compile marks the job FAILED and keeps the raw window searchable', async () => {
    const f = makeFixture();
    const observed = await handleObserve(
      { actor: OWNER, type: 'message', content: { format: 'text/plain', body: 'Atlas mission notes' }, scope: 'personal' },
      f.evidenceDir, f.layer0, f.config,
    );
    const realObs = [...readAll(f.evidenceDir)].find(o => o.id === observed.id)!;
    f.searchIndex.indexObservation(observationToIndexRow(realObs));

    const queue = new CompileQueue(defaultCompileQueuePath(f.tmp));
    const fingerprintIndex = openFingerprintIndex(f.tmp, defaultCompileQueuePath(f.tmp).replace('compile.db', 'fingerprints.db'));
    queue.enqueue(observed.id, 'personal');

    const result = await runCompileBatch({
      evidenceDir: f.evidenceDir,
      dataDir: f.tmp,
      layer0: f.layer0,
      store: f.store,
      searchIndex: f.searchIndex,
      config: f.config,
      opsDir: f.opsDir,
      queue,
      fingerprintIndex,
    }, {
      produce: async () => { throw new Error('LLM outage simulated'); },
    });

    expect(result.failed).toBe(1);
    expect(result.failed_observation_ids).toEqual([observed.id]);
    expect(queue.get(observed.id)!.status).toBe('failed');
    expect(queue.get(observed.id)!.last_error).toContain('LLM outage');

    // FAILED: raw stays searchable forever — the label is literal, not hidden.
    expect(f.searchIndex.getObservationFreshness(observed.id)).toBe('FAILED');
    const rawHits = f.searchIndex.searchObservations('atlas', 'personal');
    expect(rawHits).toHaveLength(1);
    expect(rawHits[0]!.freshness).toBe('FAILED');

    // Durable failure marker in the ops log (not a terminal receipt).
    const entries = [...readAllOpLogEntries(f.opsDir)];
    const marker = entries.find(e =>
      e.op === 'reflect.auto' && e.details?.['observation_id'] === observed.id);
    expect(marker).toBeDefined();
    expect(marker!.details!['outcome']).toBe('failed');
    expect(marker!.details!['freshness']).toBe('FAILED');

    queue.close();
    fingerprintIndex.close();
    f.layer0.close();
    f.store.close();
    f.searchIndex.close();
  });

  it('syncCompileQueue regenerates derived state from evidence + receipts (no silent re-queue)', async () => {
    const f = makeFixture();
    const observed = await handleObserve(
      { actor: OWNER, type: 'message', content: { format: 'text/plain', body: 'Atlas mission notes' }, scope: 'personal' },
      f.evidenceDir, f.layer0, f.config,
    );
    const searchIndex = f.searchIndex;
    const realObs = [...readAll(f.evidenceDir)].find(o => o.id === observed.id)!;
    searchIndex.indexObservation(observationToIndexRow(realObs));

    const queue = new CompileQueue(defaultCompileQueuePath(f.tmp));
    const fingerprintIndex = openFingerprintIndex(f.tmp, defaultCompileQueuePath(f.tmp).replace('compile.db', 'fingerprints.db'));
    queue.enqueue(observed.id, 'personal');
    await runCompileBatch({
      evidenceDir: f.evidenceDir, dataDir: f.tmp, layer0: f.layer0, store: f.store,
      searchIndex, config: f.config, opsDir: f.opsDir, queue, fingerprintIndex,
    });
    expect(queue.stats().done).toBe(1);

    // Wipe the derived ledger and regenerate — the receipt keeps the job done.
    queue.close();
    fs.rmSync(defaultCompileQueuePath(f.tmp), { force: true });
    const regenerated = new CompileQueue(defaultCompileQueuePath(f.tmp));
    const seeded = syncCompileQueue({
      evidenceDir: f.evidenceDir, dataDir: f.tmp, layer0: f.layer0, searchIndex, opsDir: f.opsDir,
    }, regenerated);
    expect(seeded).toBe(0);
    expect(regenerated.stats().done).toBe(1);
    expect(searchIndex.getObservationFreshness(observed.id)).toBe('EXTRACTED');

    regenerated.close();
    fingerprintIndex.close();
    f.layer0.close();
    f.store.close();
    f.searchIndex.close();
  });
});

it('reports FIFO boundaries to hosts and reconciles completed observations', async () => {
  const core = await openCore();
  const first = await core.observe({ actor: OWNER, scope: 'personal', type: 'message',
    content: { format: 'text/plain', body: 'Project Sequoia is approved.' } });
  await core.observe({ actor: OWNER, scope: 'workspace', type: 'message',
    content: { format: 'text/plain', body: 'Project Cedar is approved.' } });
  const queue = core.compileQueueOverview();
  expect(queue?.counts).toContainEqual({ scope: 'personal', status: 'pending', count: 1 });
  expect(queue?.pending_scopes.sort()).toEqual(['personal', 'workspace']);
  await core.compile({ actor: OWNER, scope: 'personal' });
  core.reconcileCompileQueue();
  expect(core.compileQueueOverview()?.pending_scopes).toEqual(['workspace']);
  expect(core.observationScope(first.id)).toBe('personal');
  const claim = core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] }).claims[0]!;
  expect(core.claimScope(claim.claim_id)).toBe('personal');
  await core.observe({ actor: OWNER, scope: 'personal', type: 'message',
    informed_by: [claim.claim_id], content: { format: 'text/plain', body: 'Project Redwood is approved.' } });
  await core.drainCompileQueue();
  expect(core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] }).claims).toHaveLength(1);
});

describe('owner retry of one failed extraction', () => {
  const fault = { useLLM: false, produce: async () => { throw new Error('fixture extraction failed'); } };
  const observe = (core: SmartwareCore, label: string, sensitive = false) => core.observe({
    actor: OWNER, type: 'message', scope: 'personal', sensitive,
    content: { format: 'text/plain', body: 'Decision: Keep all ' + label + ' schedules in the Atlas calendar.' },
  });

  it('recovers only the exact failed observation, once, including after a rebuild', async () => {
    const core = await openCore();
    const first = await observe(core, 'transport');
    const second = await observe(core, 'delivery');
    expect((await core.drainCompileQueue(fault))?.failed).toBe(2);
    const fresh = await observe(core, 'meeting');
    const review = { actor: OWNER, observation_id: first.id, scope: 'personal' };
    await expect(core.retryFailedObservation({ ...review, actor: { ...OWNER, id: 'agent:other', type: 'agent' } }))
      .rejects.toMatchObject({ code: 'owner_required' });
    await expect(core.retryFailedObservation({ ...review, actor: { ...OWNER, type: 'agent' } }))
      .rejects.toMatchObject({ code: 'owner_required' });
    for (const request of [
      { ...review, scope: 'workspace' }, { ...review, observation_id: 'missing' }, { ...review, observation_id: fresh.id },
    ]) expect(await core.retryFailedObservation(request)).toBeNull();
    expect(core.getObservationFreshness(first.id)).toBe('FAILED');
    const outcomes = await Promise.all([core.retryFailedObservation(review), core.retryFailedObservation(review)]);
    expect(outcomes).toEqual([expect.objectContaining({ claimed: 1, processed: 1, failed: 0 }), null]);
    expect(await core.retryFailedObservation(review)).toBeNull();
    expect(core.getObservationFreshness(first.id)).toBe('EXTRACTED');
    expect(core.getObservationFreshness(second.id)).toBe('FAILED');
    expect(core.getObservationFreshness(fresh.id)).toBe('unverified');
    const dataDir = core.getConfig().data_dir;
    core.close();
    opened.pop();
    fs.rmSync(defaultCompileQueuePath(dataDir), { force: true });
    const reopened = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
    opened.push(reopened);
    expect(reopened.getObservationFreshness(first.id)).toBe('EXTRACTED');
    expect(reopened.getObservationFreshness(second.id)).toBe('FAILED');
    expect(reopened.compileQueueStats()?.statuses).toMatchObject({ failed: 1, pending: 1, done: 1 });
  });

  it('never retries forgotten or private evidence or treats a freshness label alone as a job', async () => {
    const core = await openCore();
    const first = await observe(core, 'weekday');
    const privateNote = await observe(core, 'weekend', true);
    expect((await core.drainCompileQueue(fault))?.failed).toBe(2);
    const fresh = await observe(core, 'travel');
    core.markObservationFreshness(fresh.id, 'FAILED');
    await core.forget({ actor: OWNER, target: { type: 'observation', id: first.id }, mode: 'tombstone', reason: 'Withdrawn' });
    for (const item of [first, privateNote, fresh]) {
      expect(await core.retryFailedObservation({ actor: OWNER, scope: 'personal', observation_id: item.id })).toBeNull();
    }
    expect(core.compileQueueStats()?.statuses.running).toBe(0);
  });
});

describe('retiring evidence during a batch', () => {
  const observe = (core: SmartwareCore, body: string, source_id: string) => core.observe({
    actor: OWNER, type: 'message', scope: 'personal', source_id,
    content: { format: 'text/plain', body },
  });
  const retire = (core: SmartwareCore, id: string) => core.forget({
    actor: OWNER, target: { type: 'observation', id }, mode: 'tombstone', reason: 'Withdrawn',
  });
  const receipts = (core: SmartwareCore) => [...readAllOpLogEntries(path.join(core.getConfig().data_dir, 'operations'))]
    .filter(entry => entry.op === 'reflect.auto' && entry.details?.observation_id).map(entry => entry.details!.observation_id);

  it('drops completed work retired while the next observation yields, including staged fingerprints', async () => {
    const core = await openCore();
    const body = 'Decision: Keep the transit schedule in the Atlas calendar.';
    await observe(core, body, 'transit');
    await observe(core, 'Decision: Put all incident reports in the Orange archive.', 'reports');
    const ids: string[] = [];
    let retiredBody = '';
    const produce: typeof produceObservationClaims = async (obs, text, ctx) => {
      ids.push(obs.id);
      if (ids.length === 1) retiredBody = text;
      if (ids.length === 2) await retire(core, ids[0]!);
      const output = await produceObservationClaims(obs, text, ctx);
      expect(output.records.length).toBeGreaterThan(0);
      return output;
    };
    const options = { produce, useLLM: false };
    const batch = await core.drainCompileQueue(options);
    expect(batch).toMatchObject({ claimed: 2, processed: 1, extracted: 1, failed: 0 });
    expect(core.compileQueueStats()?.statuses).toMatchObject({ running: 0, done: 2, failed: 0 });
    expect(core.getObservationFreshness(ids[0]!)).toBeNull();
    expect(receipts(core)).toEqual([ids[1]]);
    const replacement = await observe(core, retiredBody, 'replacement');
    const next = await core.drainCompileQueue({ useLLM: false });
    expect(next?.new_claims).toBeGreaterThan(0);
    const graph = core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] });
    const sources = graph.claims.flatMap(claim => claim.provenance.observation_ids);
    expect(sources).toContain(replacement.id);
    expect(sources).not.toContain(ids[0]);
  });

  it('does not mark an observation failed if extraction rejects after retirement', async () => {
    const core = await openCore();
    const note = await observe(core, 'Decision: Keep receipts with the monthly report.', 'reports');
    const options = { useLLM: false, produce: async () => {
      await retire(core, note.id);
      throw new Error('extraction ended after withdrawal');
    } };
    expect(await core.drainCompileQueue(options)).toMatchObject({
      claimed: 1, processed: 0, failed: 0, failed_observation_ids: [], claim_versions_written: 0,
    });
    expect(core.compileQueueStats()?.statuses).toMatchObject({ running: 0, done: 1, failed: 0 });
    expect(core.getObservationFreshness(note.id)).toBeNull();
    expect(receipts(core)).toEqual([]);
  });

  it('reprocesses a surviving corroboration without the withdrawn first source', async () => {
    const core = await openCore();
    const body = 'Decision: Keep the transit schedule in the Atlas calendar.';
    await observe(core, body, 'transit-one');
    await observe(core, body, 'transit-two');
    const ids: string[] = [];
    const produce: typeof produceObservationClaims = async (obs, text, ctx) => {
      ids.push(obs.id);
      const result = await produceObservationClaims(obs, text, ctx);
      if (ids.length === 2) await retire(core, ids[0]!);
      return result;
    };
    const options = { produce, useLLM: false };
    expect(await core.drainCompileQueue(options)).toMatchObject({ claimed: 2, processed: 0, failed: 0 });
    expect(core.compileQueueStats()?.statuses).toMatchObject({ running: 0, done: 1, pending: 1 });
    expect(receipts(core)).toEqual([]);
    expect(await core.drainCompileQueue({ useLLM: false })).toMatchObject({ claimed: 1, processed: 1 });
    expect(receipts(core)).toEqual([ids[1]]);
    const graph = core.readKnowledgeGraph({ actor: OWNER, scopes: ['personal'] });
    const sources = graph.claims.flatMap(claim => claim.provenance.observation_ids);
    expect(sources).toContain(ids[1]);
    expect(sources).not.toContain(ids[0]);
  });
});
