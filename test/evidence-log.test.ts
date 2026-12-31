// The evidence log as one bulk read, for hosts that keep their own views of saved notes.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { appendObservationAt } from '../src/layer0/log.js';
import { SmartwareCore } from '../src/core.js';

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };
const AGENT = { type: 'agent' as const, id: 'agent:reader', display_name: 'Reader' };
let dataDir: string;
let core: SmartwareCore;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-evidence-log-'));
  core = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
});

afterEach(() => {
  core.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const save = (body: string, scope = 'workspace', visibility?: 'private') => core.observe({
  actor: OWNER, scope, type: 'message', content: { format: 'text/plain', body }, visibility,
});

it('returns notes in every state together with the records that changed them', async () => {
  const kept = await save('Kept', 'workspace', 'private');
  const withdrawn = await save('Withdrawn');
  await core.forget({ actor: OWNER, target_obs_id: withdrawn.id, mode: 'tombstone', reason: 'Withdrawn' });
  await save('Personal', 'self');

  const records = core.readEvidenceLog({ actor: OWNER, scopes: ['workspace'] });
  expect(records.map(record => [record.type, record.effective_status])).toEqual([
    ['message', 'accepted'], ['message', 'tombstoned'], ['tombstone', 'accepted'],
  ]);
  expect(records[0]).toMatchObject({ id: kept.id, visibility: 'private', content: { body: 'Kept' } });
  expect(records[2]!.content.body).toMatchObject({ target_id: withdrawn.id });
  expect(core.readEvidenceLog({ actor: OWNER })).toHaveLength(4);
});

it('returns only what was written after a known point', async () => {
  const first = await save('First');
  const seen = core.activitySequence();
  expect(core.readEvidenceLog({ actor: OWNER, after_sequence: seen })).toEqual([]);

  await core.forget({ actor: OWNER, target_obs_id: first.id, mode: 'tombstone', reason: 'Withdrawn' });
  const second = await save('Second');
  expect(core.readEvidenceLog({ actor: OWNER, after_sequence: seen }).map(record => record.type))
    .toEqual(['tombstone', 'message']);
  expect(core.readEvidenceLog({ actor: OWNER, after_sequence: core.activitySequence() - 1 }))
    .toMatchObject([{ id: second.id }]);
});

it('finds a restored record in the file of the day it was observed', async () => {
  const { id } = await save('Restored');
  const { effective_status: _status, ...record } = core.readEvidenceLog({ actor: OWNER })[0]!;
  record.source = { ...record.source, observed_at: '2020-01-01T00:00:00.000Z' };
  const restored = path.join(dataDir, 'restored');
  appendObservationAt(path.join(restored, 'evidence'), '2020-01-01', record);

  const other = await SmartwareCore.open({ dataDir: restored, ownerId: OWNER.id });
  try {
    expect(other.readEvidenceLog({ actor: OWNER, after_sequence: 0 })).toMatchObject([{ id }]);
    expect(other.readObservationEvidence({ actor: OWNER, observation_id: id })).toMatchObject({ content: 'Restored' });
  } finally {
    other.close();
  }
});

it('leaves out erased records', async () => {
  core.ensureScopes([{ id: 'client:acme#1', parent: 'workspace', visibility_default: 'scope' }]);
  await save('Erased', 'client:acme#1');
  await core.forgetScope({ actor: OWNER, scope: 'client:acme#1', reason: 'erasure' });
  expect(JSON.stringify(core.readEvidenceLog({ actor: OWNER }))).not.toContain('Erased');
});

it('is for the owner only', async () => {
  core.ensureTrustedClientGrant(AGENT.id, 'agent', ['*']);
  expect(() => core.readEvidenceLog({ actor: AGENT })).toThrow(/owner/i);
});

it('reads a same-day append without parsing the earlier activity again', async () => {
  const earlier = await save('Earlier 🚲');
  core.listActivity({ actor: OWNER });
  const seen = core.activitySequence();
  const later = await save('Later 🚆');
  const parse = vi.spyOn(JSON, 'parse');
  try {
    expect(core.readEvidenceLog({ actor: OWNER, after_sequence: seen })).toMatchObject([{ id: later.id }]);
    expect(parse.mock.calls.some(([line]) => line.includes(earlier.id))).toBe(false);
  } finally {
    parse.mockRestore();
  }
  // A second consumer with an older cursor still sees all of its own changes.
  expect(core.readEvidenceLog({ actor: OWNER, after_sequence: 0 }).map(row => row.id)).toEqual([earlier.id, later.id]);
  const next = core.activitySequence();
  const last = await save('Cross-scope', 'self');
  expect(core.readEvidenceLog({ actor: OWNER, scopes: ['workspace'], after_sequence: next })).toEqual([]);
  expect(core.readEvidenceLog({ actor: OWNER, after_sequence: next })).toMatchObject([{ id: last.id }]);
});
