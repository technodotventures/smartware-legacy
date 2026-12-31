// Tests: Layer 1 — Entity Resolution (fuzzy matching)

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ClaimStore } from '../../src/layer1/store.js';
import { SmartwareCore } from '../../src/core.js';
import { makeClaim } from '../helpers.js';
import { resolveEntity, separateWrongMerges } from '../../src/layer1/entities.js';

let tmpDir: string;
let store: ClaimStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-ent-'));
  store = new ClaimStore(path.join(tmpDir, 'test.db'));
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('resolveEntity', () => {
  it('creates a new entity when no match exists', () => {
    const result = resolveEntity('Alice Johnson', 'person', 'personal', store);
    expect(result.isNew).toBe(true);
    expect(result.id).toMatch(/^entity_/);
  });

  it('finds an exact match on second call', () => {
    const first = resolveEntity('Alice Johnson', 'person', 'personal', store);
    const second = resolveEntity('Alice Johnson', 'person', 'personal', store);
    expect(second.isNew).toBe(false);
    expect(second.id).toBe(first.id);
  });

  it('fuzzy-matches close names', () => {
    const original = resolveEntity('Alice Johnson', 'person', 'personal', store);
    // Slight typo / abbreviation
    const fuzzy = resolveEntity('Alice Jonson', 'person', 'personal', store);
    expect(fuzzy.isNew).toBe(false);
    expect(fuzzy.id).toBe(original.id);
    expect(fuzzy.matchConfidence).toBeGreaterThan(0.8);
  });

  it.each([
    ['Sarah Jones', 'Sarah James', 'person'],
    ['Sarah Chen', 'Sarah Cheng', 'person'],
    ['Maria Lopez', 'Marie Lopez', 'person'],
    ['Carlos Martin', 'Carlos Martinez', 'person'],
    ['Sarah Jones', 'Sarah James', 'concept'],
    ['TKT-212', 'TKT-213', 'concept'],
    ['Release 2.3', 'Release 2.4', 'event'],
    ['Project Atlas 1', 'Project Atlas 2', 'project'],
    ['Harbour Office', 'Harbour Office 2', 'project'],
    ['Garden Pod', 'Garden Bot', 'project'],
    ['Office', 'Officer', 'concept'],
    ['Memory', 'MemoryTax', 'tool'],
    ['October', 'Doctober', 'event'],
  ])('keeps %s and %s apart (%s)', (left, right, type) => {
    const first = resolveEntity(left, type, 'personal', store);
    const second = resolveEntity(right, type, 'personal', store);
    expect(second.isNew).toBe(true);
    expect(second.id).not.toBe(first.id);
  });

  it.each([
    ['Auth Service', 'Auth Services', 'concept'],
    ['Cost', 'Costs', 'concept'],
    ['Acme Holdings', 'Acme.Holdings', 'organisation'],
  ])('still joins %s and %s (%s)', (left, right, type) => {
    const first = resolveEntity(left, type, 'personal', store);
    expect(resolveEntity(right, type, 'personal', store).id).toBe(first.id);
  });

  it('creates a new entity for very different name', () => {
    resolveEntity('Alice Johnson', 'person', 'personal', store);
    const different = resolveEntity('Bob Smith', 'person', 'personal', store);
    expect(different.isNew).toBe(true);
  });

  it('does NOT fuzzy-match across different entity types when names are distinct', () => {
    resolveEntity('Smartware', 'project', 'project/smartware', store);
    const diff = resolveEntity('Quantum Computing', 'person', 'project/smartware', store);
    expect(diff.isNew).toBe(true);
  });
});

it('keeps different non-Latin names and their wiki pages separate', async () => {
  const { entitySlug } = await import('../../src/layer2/paths.js');
  const names = ['تهران', '東京', '上海', 'Москва'];
  const ids = names.map(name => resolveEntity(name, 'concept', 'personal', store).id);
  expect(new Set(ids).size).toBe(names.length);
  const slugs = names.map(entitySlug);
  expect(new Set(slugs).size).toBe(names.length);
  for (const slug of slugs) expect(slug).toMatch(/^[a-z0-9-]+$/);
  expect(resolveEntity('МОСКВА', 'concept', 'personal', store).id).toBe(ids[3]);
  expect(entitySlug('Project Atlas')).toBe('project-atlas');
});

describe('separateWrongMerges', () => {
  const add = (id: string, entityId: string, name: string, target = store) => target.insertClaim(makeClaim({
    id, subject_id: entityId, subject_name: name, scope: 'personal',
    object: { type: 'text', value: `fact of ${name}` },
  }));
  const subjectOf = (id: string, target = store) => target.getEntity(target.getClaim(id)!.subject_id)!;

  it('gives claims back to the name they were recorded with, once', () => {
    const jones = resolveEntity('Sarah Jones', 'person', 'personal', store).id;
    add('claim_jones', jones, 'Sarah Jones');
    add('claim_james', jones, 'Sarah James');
    add('claim_james_2', jones, 'sarah james');

    expect(separateWrongMerges(store)).toBe(2);
    expect(store.getClaim('claim_jones')!.subject_id).toBe(jones);
    expect(subjectOf('claim_james').canonical_name).toBe('Sarah James');
    expect(store.getClaim('claim_james_2')!.subject_id).toBe(store.getClaim('claim_james')!.subject_id);
    expect(separateWrongMerges(store)).toBe(0);
  });

  it('uses the entity that already has the name', () => {
    const first = resolveEntity('TKT-212', 'concept', 'personal', store).id;
    const second = resolveEntity('TKT-213', 'concept', 'personal', store).id;
    add('claim_213', first, 'TKT-213');
    expect(separateWrongMerges(store)).toBe(1);
    expect(store.getClaim('claim_213')!.subject_id).toBe(second);
  });

  it('leaves the same name, an alias and a deliberate assignment alone', () => {
    store.insertEntity({
      id: 'entity_a', canonical_name: 'Alice Johnson', aliases: ['Alice Johnsen'],
      type: 'person', scope: 'personal', created_at: '2026-01-01T00:00:00.000Z',
    });
    add('claim_typo', 'entity_a', 'Alice Jonson');
    add('claim_alias', 'entity_a', 'Alice Johnsen');
    add('claim_mum', 'entity_a', 'Mum');
    expect(separateWrongMerges(store)).toBe(0);
  });

  it('repairs an existing store when it opens, without touching the claim log', async () => {
    const dataDir = path.join(tmpDir, 'pod');
    await (await SmartwareCore.open({ dataDir, ownerId: 'person_owner' })).close();
    const seeded = new ClaimStore(path.join(dataDir, 'smartware.db'));
    seeded.setDataDir(dataDir);
    const jones = resolveEntity('Sarah Jones', 'person', 'personal', seeded).id;
    add('claim_jones', jones, 'Sarah Jones', seeded);
    add('claim_james', jones, 'Sarah James', seeded);
    seeded.close();
    const log = () => fs.readdirSync(path.join(dataDir, 'claims'), { recursive: true, withFileTypes: true })
      .filter(file => file.isFile()).map(file => fs.readFileSync(path.join(file.parentPath, file.name), 'utf8'));
    const before = log();
    expect(before.join('')).toContain('Sarah James');

    await (await SmartwareCore.open({ dataDir, ownerId: 'person_owner' })).close();
    const reopened = new ClaimStore(path.join(dataDir, 'smartware.db'));
    expect(subjectOf('claim_james', reopened).canonical_name).toBe('Sarah James');
    expect(subjectOf('claim_jones', reopened).id).toBe(jones);
    reopened.close();
    expect(log()).toEqual(before);
  });
});
