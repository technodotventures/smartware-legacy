// Changing a grant in place: the agent keeps its grant id, the change is audited, and the readable
// registry says what the agent may do now.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { SmartwareCore } from '../../src/core.js';

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };
const AGENT = { type: 'agent' as const, id: 'agent:helper', display_name: 'Helper' };
const access = (read: string[], write: string[] = []) => ({
  observe: write, query: read, compile: write, correct: [], forget: [], read,
});
let dataDir: string;
let core: SmartwareCore;
let grantId: string;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-update-grant-'));
  core = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
  grantId = (await core.grant({
    actor: OWNER, grant_actor_id: AGENT.id, grant_actor_type: 'agent', capabilities: access(['workspace']), trusted: true,
  })).grant_id;
});

afterEach(() => {
  core.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const audit = () => core.readEvidenceLog({ actor: OWNER }).filter(record => record.type === 'consent_change');
const registry = () => fs.readFileSync(path.join(dataDir, 'agents', 'registry.md'), 'utf8');
const canRead = (scope: string) => {
  try {
    core.searchObservations({ actor: AGENT, scope, query: 'anything' });
    return true;
  } catch {
    return false;
  }
};

it('changes what the grant allows and keeps its id and date', async () => {
  const before = core.getConfig().grants.find(grant => grant.id === grantId)!;
  expect(await core.updateGrant({ actor: OWNER, grant_id: grantId, capabilities: access(['self'], ['self']) }))
    .toEqual({ grant_id: grantId, status: 'updated' });
  expect(core.getConfig().grants).toEqual([{ ...before, capabilities: access(['self'], ['self']) }]);
  expect([canRead('workspace'), canRead('self')]).toEqual([false, true]);
  expect(registry()).toContain(`${AGENT.id}|agent|self|observe, query, compile, read|`);
});

it('records each change once, in a record the published schema accepts', async () => {
  await core.updateGrant({ actor: OWNER, grant_id: grantId, status: 'revoked', trusted: true });
  expect(await core.updateGrant({ actor: OWNER, grant_id: grantId, status: 'revoked' }))
    .toEqual({ grant_id: grantId, status: 'unchanged' });
  const records = audit();
  expect(records.map(record => record.content.body)).toEqual([
    { action: 'grant', grant_id: grantId, grant_actor_id: AGENT.id },
    { action: 'update', grant_id: grantId, changes: { status: 'revoked' } },
  ]);

  const ajv = new Ajv2020({ strictRequired: false });
  addFormats(ajv);
  for (const set of ['v0.5.0', 'v0.5.1']) {
    for (const file of fs.readdirSync(path.join('schemas', set)).filter(name => name.endsWith('.schema.json'))) {
      ajv.addSchema(JSON.parse(fs.readFileSync(path.join('schemas', set, file), 'utf8')));
    }
  }
  const { effective_status: _status, ...record } = records[1]!;
  expect(ajv.validate('https://smartware.dev/schemas/v0.5.1/observation-record.schema.json', record), ajv.errorsText())
    .toBe(true);
});

it('withdraws and restores access, and the registry follows', async () => {
  await core.updateGrant({ actor: OWNER, grant_id: grantId, status: 'revoked' });
  expect(canRead('workspace')).toBe(false);
  expect(registry()).not.toContain(AGENT.id);
  await core.updateGrant({ actor: OWNER, grant_id: grantId, status: 'active' });
  expect(canRead('workspace')).toBe(true);
  expect(registry()).toContain(AGENT.id);
  await core.revoke({ actor: OWNER, grant_id: grantId });
  expect(registry()).not.toContain(AGENT.id);
});

it('is for the owner, and needs a grant that exists', async () => {
  await expect(core.updateGrant({ actor: AGENT, grant_id: grantId, capabilities: access(['*']) })).rejects.toThrow(/owner/i);
  await expect(core.updateGrant({ actor: OWNER, grant_id: 'grant_missing', trusted: false }))
    .rejects.toMatchObject({ code: 'grant_not_found' });
  expect(audit()).toHaveLength(1);
});
