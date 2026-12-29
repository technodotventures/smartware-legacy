import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { saveConfig } from '../src/config.js';
import { SmartwareCore } from '../src/core.js';

const opened: SmartwareCore[] = [];
const directories: string[] = [];

afterEach(() => {
  for (const core of opened.splice(0)) core.close();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

async function openCore(): Promise<SmartwareCore> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-privacy-'));
  directories.push(dataDir);
  const core = await SmartwareCore.open({ dataDir, ownerId: 'user:owner' });
  opened.push(core);
  return core;
}

describe('private-by-default reflection', () => {
  it.runIf(process.platform !== 'win32')('restricts the local data root and canonical files', async () => {
    const core = await openCore();
    const dataDir = core.getConfig().data_dir;
    const mode = (file: string) => fs.statSync(file).mode & 0o777;

    expect(mode(dataDir)).toBe(0o700);
    expect(mode(path.join(dataDir, 'config.json'))).toBe(0o600);
    expect(mode(path.join(dataDir, 'smartware.db'))).toBe(0o600);
    expect(mode(path.join(dataDir, 'wiki'))).toBe(0o700);
    expect(mode(path.join(dataDir, 'wiki', 'smartware.md'))).toBe(0o600);
    expect(mode(path.join(dataDir, 'agents'))).toBe(0o700);
    expect(mode(path.join(dataDir, 'agents', 'registry.md'))).toBe(0o600);
  });

  it('starts with no remote model configured and does not call fetch by default', async () => {
    const core = await openCore();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(core.getConfig().llm).toEqual({ provider: 'none', model: '' });

    await core.observe({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      type: 'decision',
      content: { format: 'text/plain', body: 'Deadline: 2026-09-01 for the beta.' },
      scope: 'personal',
    });
    await core.reflect({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      scope: 'personal',
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never sends sensitive observations to a configured remote model', async () => {
    const core = await openCore();
    const config = core.getConfig();
    config.llm = { provider: 'openai', model: 'test-model' };
    saveConfig(config.data_dir, config);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await core.observe({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      type: 'decision',
      content: { format: 'text/plain', body: 'Private deadline: 2026-10-01.' },
      scope: 'personal',
      sensitive: true,
    });
    const reflected = await core.reflect({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      scope: 'personal',
      use_llm: true,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reflected.telemetry).toMatchObject({
      llm_extraction_attempted: 0,
      llm_extraction_failed: 0,
      llm_extraction_skipped_sensitive: 1,
      llm_synthesis_attempted: 0,
      llm_synthesis_failed: 0,
      llm_synthesis_skipped_sensitive: 1,
    });
  });

  it('falls back deterministically and reports remote model failures', async () => {
    const core = await openCore();
    const config = core.getConfig();
    config.llm = { provider: 'openai', model: 'test-model' };
    saveConfig(config.data_dir, config);
    // Without a key the request would stop before it reaches the provider.
    vi.stubEnv('OPENAI_API_KEY', 'test-key');
    const fetched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('provider unavailable'));

    await core.observe({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      type: 'decision',
      content: { format: 'text/plain', body: 'Release deadline: 2026-11-01.' },
      scope: 'personal',
    });
    const reflected = await core.reflect({
      actor: { type: 'person', id: 'user:owner', display_name: 'Owner' },
      scope: 'personal',
      use_llm: true,
    });

    expect(reflected.claims_created).toBeGreaterThan(0);
    expect(reflected.telemetry).toMatchObject({
      llm_extraction_attempted: 1,
      llm_extraction_failed: 1,
      llm_refusal: 'unavailable',
      // The provider could not be reached a moment ago, so the pages do not ask it again.
      llm_synthesis_attempted: 0,
      llm_synthesis_failed: 0,
    });
    expect(fetched).toHaveBeenCalledTimes(1);
  });
});

describe('owner-only observations', () => {
  const owner = { id: 'user:owner', type: 'person', display_name: 'Owner' };
  const agent = { id: 'agent:reader', type: 'agent', display_name: 'Reader' };
  const scope = 'workspace';
  it('keeps private evidence and its claims out of each shared read, before and after compilation', async () => {
    const core = await openCore();
    core.ensureTrustedClientGrant(agent.id, 'agent', [scope]);
    const before = core.activitySequence();
    const note = await core.observe({
      actor: owner, scope, type: 'message', visibility: 'private',
      content: { format: 'text/plain', body: 'Project Hemlock is approved.' },
    });
    expect(core.activitySequence()).toBeGreaterThan(before);
    expect(core.searchObservations({ actor: agent, query: 'Hemlock', scope, includeSensitive: true })).toEqual([]);
    expect(core.readObservationEvidence({ actor: agent, observation_id: note.id, include_sensitive: true })).toBeNull();
    expect(core.listActivity({ actor: agent, scope, includeSensitive: true })).toEqual([]);
    expect(core.searchObservations({ actor: owner, query: 'Hemlock', scope, includeSensitive: true })).toMatchObject([{ id: note.id }]);
    const fetched = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected remote call'));
    const config = core.getConfig();
    config.llm = { provider: 'openai', model: 'test-model' };
    saveConfig(config.data_dir, config);
    await core.reflect({ actor: owner, scope, use_llm: true });
    expect(fetched).not.toHaveBeenCalled();
    const ownGraph = core.readKnowledgeGraph({ actor: owner, scopes: [scope], include_sensitive: true });
    expect(ownGraph.claims.length).toBeGreaterThan(0);
    for (const check of [core, await SmartwareCore.open({ dataDir: config.data_dir, ownerId: owner.id })]) {
      if (check !== core) opened.push(check);
      expect(check.readKnowledgeGraph({ actor: agent, scopes: [scope], include_sensitive: true }).claims).toEqual([]);
      expect((await check.query({ actor: agent, scope, query: 'Hemlock', include_sensitive: true })).results).toEqual([]);
      expect(check.prepareSemanticDocuments({ actor: agent, scope, include_sensitive: true })).toEqual([]);
      expect(check.searchObservations({ actor: agent, query: 'Hemlock', scope })).toEqual([]);
    }
  });
});

it('only compiles live evidence from the requested scope', async () => {
  const core = await openCore();
  const actor = { id: 'user:owner', type: 'person' as const, display_name: 'Owner' };
  const scope = 'workspace';
  core.ensureScopes([{ id: 'workspace/client', parent: scope, visibility_default: 'scope' }]);
  await core.observe({ actor, scope: 'workspace/client', type: 'message', content: { format: 'text/plain', body: 'Project Acacia is approved.' } });
  const note = await core.observe({ actor, scope, type: 'message', content: { format: 'text/plain', body: 'Project Pine is approved.' } });
  await core.forget({ actor, target_obs_id: note.id, mode: 'tombstone', reason: 'Deleted by owner' });
  const reflected = await core.reflect({ actor, scope, use_llm: false });
  expect(reflected.claims_created).toBe(0);
  expect(core.readKnowledgeGraph({ actor, scopes: [scope, 'workspace/client'] }).claims).toEqual([]);
  expect((await core.reflect({ actor, scope: 'workspace/client' })).claims_created).toBe(1);
});

it('compiling two identically named subjects preserves the page for each scope', async () => {
  const core = await openCore();
  const actor = { id: 'user:owner', type: 'person' as const, display_name: 'Owner' };
  const statements = [['workspace', 'approved'], ['personal', 'cancelled']] as const;
  for (const [scope, status] of statements) {
    await core.observe({
      actor, scope, type: 'message', content: { format: 'text/plain', body: 'Project Pine is ' + status + '.' },
    });
    await core.compile({ actor, scope });
  }
  for (const [scope, status] of statements) {
    const page = await core.read({ actor, scope, entity_name: 'Project Pine', resolution: 'full' });
    expect(page.scope).toBe(scope);
    await expect(core.read({ actor, scope: scope === 'workspace' ? 'personal' : 'workspace', entity_id: page.entity_id }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect(page.content).toContain(status);
    const browse = await core.read({ actor, scope });
    expect(browse.entities[0].oneliner).toContain(status);
  }
});
