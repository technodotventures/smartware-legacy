// A scope says where a note is kept. Only `client:` and `project:` scopes also say what it is about.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { SmartwareCore } from '../../src/core.js';

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };
let dataDir: string;
let core: SmartwareCore;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-subject-'));
  core = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
});

afterEach(() => {
  core.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function subjectsIn(scope: string): Promise<string[]> {
  core.ensureScopes([{ id: scope, parent: null, visibility_default: 'scope' }]);
  await core.observe({
    actor: OWNER, scope, type: 'message',
    content: { format: 'text/plain', body: 'Deadline: 2026-09-01. I decided to visit Singapore in spring.' },
  });
  await core.compile({ actor: OWNER, scope });
  return core.readKnowledgeGraph({ actor: OWNER, scopes: [scope] }).claims.map(claim => claim.subject_name).sort();
}

it.each(['self', 'workspace', 'agent:claude', 'project:default', 'pod/one/apps/claude-code', 'pod/one/workspaces/3f2a'])(
  'never turns the scope %s into a subject', async scope => {
    expect(await subjectsIn(scope)).toEqual(['Deadline', 'Decision']);
  });

it.each(['client:acme#1', 'project:atlas'])('files facts under the subject that %s names', async scope => {
  expect(await subjectsIn(scope)).toEqual([scope, scope]);
});
