import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveEntity } from '../../src/layer1/entities.js';
import { ClaimStore } from '../../src/layer1/store.js';
import { SearchIndex, syncSearchFromClaims, type ObsIndexRow } from '../../src/layer3/search.js';
import { makeClaim } from '../helpers.js';

let dir: string;
let store: ClaimStore;
let index: SearchIndex;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-sync-'));
  store = new ClaimStore(path.join(dir, 'store.db'));
  index = new SearchIndex(path.join(dir, 'search.db'));
});
afterEach(() => {
  store.close();
  index.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const add = (id: string, name: string, value: string, scope = 'personal') => store.insertClaim(makeClaim({
  id, subject_id: resolveEntity(name, 'concept', scope, store).id, subject_name: name, scope,
  object: { type: 'text', value },
}));
const rows = (search: SearchIndex, table: string, columns: string) =>
  search.getDB().prepare(`SELECT ${columns} FROM ${table} ORDER BY 1`).raw().all();
const rowids = (table: string, id: string) => new Map(index.getDB()
  .prepare(`SELECT ${id}, rowid FROM ${table}`).raw().all() as Array<[string, number]>);

function expectSameAsRebuild() {
  const rebuilt = new SearchIndex(':memory:');
  syncSearchFromClaims(store, rebuilt);
  for (const [table, columns] of [
    ['search_index', 'entity_id, entity_name, scope, content'],
    ['claim_search_index', 'claim_id, entity_id, entity_name, scope, predicate, content'],
  ] as const) expect(rows(index, table, columns)).toEqual(rows(rebuilt, table, columns));
  rebuilt.close();
  index.getDB().exec("INSERT INTO search_index(search_index) VALUES('integrity-check')");
  index.getDB().exec("INSERT INTO claim_search_index(claim_search_index) VALUES('integrity-check')");
}

it('writes only changed claims and still equals a rebuild', () => {
  add('claim_a', 'Kestrel', 'ships in May');
  add('claim_b', 'Harbour', 'opens on Monday');
  add('claim_c', 'Lantern', 'is on hold', 'work');
  syncSearchFromClaims(store, index);
  const before = rowids('claim_search_index', 'claim_id');
  const pages = rowids('search_index', 'entity_id');

  store.updateClaimStatus('claim_b', 'retracted');
  add('claim_d', 'Kestrel', 'needs a new pump');
  syncSearchFromClaims(store, index);
  expectSameAsRebuild();
  const after = rowids('claim_search_index', 'claim_id');
  expect([...after.keys()].sort()).toEqual(['claim_a', 'claim_c', 'claim_d']);
  expect(after.get('claim_a')).toBe(before.get('claim_a'));
  const lantern = store.getClaim('claim_c')!.subject_id;
  expect(rowids('search_index', 'entity_id').get(lantern)).toBe(pages.get(lantern));
  expect(index.searchClaims('Monday')).toEqual([]);
});

it('repairs duplicate and altered rows, and leaves other scopes alone in a scoped sync', () => {
  add('claim_a', 'Kestrel', 'ships in May');
  add('claim_c', 'Lantern', 'is on hold', 'work');
  syncSearchFromClaims(store, index);
  index.getDB().exec(`INSERT INTO claim_search_index SELECT * FROM claim_search_index WHERE claim_id = 'claim_a';
    UPDATE claim_search_index SET content = 'wrong' WHERE claim_id = 'claim_c'`);
  syncSearchFromClaims(store, index, 'personal');
  expect(index.countClaims()).toBe(2);
  expect(index.searchClaims('wrong')).toHaveLength(1);
  syncSearchFromClaims(store, index);
  expectSameAsRebuild();
});

it('drops rows without an entity only when asked', () => {
  add('claim_a', 'Kestrel', 'ships in May');
  index.indexClaim('claim_gone', 'Old', 'personal', 'retiredword');
  syncSearchFromClaims(store, index);
  expect(index.search('retiredword')).toHaveLength(1);
  syncSearchFromClaims(store, index, undefined, true);
  expect(index.search('retiredword')).toEqual([]);
});

it('keeps unchanged observations and resets their freshness', () => {
  const obs = (id: string, content: string): ObsIndexRow => ({
    obs_id: id, scope: 'personal', type: 'message', actor_id: 'person_owner', observed_at: '2026-01-01T00:00:00.000Z',
    captured_at: '2026-01-01T00:00:00.000Z', source_app: 'test', source_id: null, source_ref: null,
    sensitive: false, status: 'accepted', freshness: 'unverified', content,
  });
  index.syncObservations([obs('obs_a', 'first note'), obs('obs_b', 'second note')]);
  const before = rowids('observation_search_index', 'obs_id');
  index.updateObservationFreshness('obs_a', 'EXTRACTED');
  index.syncObservations([obs('obs_a', 'first note'), obs('obs_c', 'third note')]);
  const after = rowids('observation_search_index', 'obs_id');
  expect([...after.keys()].sort()).toEqual(['obs_a', 'obs_c']);
  expect(after.get('obs_a')).toBe(before.get('obs_a'));
  expect(index.getObservationFreshness('obs_a')).toBe('unverified');
  expect(index.getObservationFreshness('obs_b')).toBeNull();
  index.removeObservation('obs_c');
  expect(index.searchObservations('third', 'personal')).toEqual([]);
});
