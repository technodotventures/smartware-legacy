// Page history is optional: a computer without Git loses versions of compiled pages, nothing else.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SmartwareCore } from '../../src/core.js';

const OWNER = { type: 'person' as const, id: 'user:owner', display_name: 'Owner' };
const searchPath = process.env['PATH'];
const directories: string[] = [];

function scratch(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-history-'));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  process.env['PATH'] = searchPath;
  for (const dir of directories.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function compileOneNote(dataDir: string): Promise<{ page: string; version?: string }> {
  const core = await SmartwareCore.open({ dataDir, ownerId: OWNER.id });
  try {
    await core.observe({
      actor: OWNER, scope: 'workspace', type: 'message',
      content: { format: 'text/plain', body: 'Project Pine is approved.' },
    });
    const { git_sha } = await core.compile({ actor: OWNER, scope: 'workspace' });
    const page = await core.read({ actor: OWNER, scope: 'workspace', entity_name: 'Project Pine', resolution: 'full' });
    return { page: String(page.content), version: git_sha };
  } finally {
    core.close();
  }
}

describe('page history without Git', () => {
  it('opens a new store, compiles and reads pages, and starts the history once Git is there', async () => {
    const dataDir = scratch();
    process.env['PATH'] = scratch();
    const without = await compileOneNote(dataDir);
    expect(without.page).toContain('approved');
    expect(without.version).toBeUndefined();

    process.env['PATH'] = searchPath;
    expect((await compileOneNote(dataDir)).version).toMatch(/^[0-9a-f]+$/);
  });

  it.skipIf(process.platform === 'win32')('keeps compiling when Git refuses to run', async () => {
    const bin = scratch();
    fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nexit 69\n', { mode: 0o755 });
    process.env['PATH'] = `${bin}${path.delimiter}${searchPath}`;
    const { page, version } = await compileOneNote(scratch());
    expect(page).toContain('approved');
    expect(version).toBeUndefined();
  });

  it.runIf(process.platform === 'darwin')('never starts the macOS stand-in that asks to install developer tools', async () => {
    const bin = scratch();
    fs.writeFileSync(path.join(bin, 'xcode-select'), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
    process.env['PATH'] = [bin, '/usr/bin', '/bin'].join(path.delimiter);
    const dataDir = scratch();
    const { page, version } = await compileOneNote(dataDir);
    expect(page).toContain('approved');
    expect(version).toBeUndefined();
    expect(fs.existsSync(path.join(dataDir, 'wiki', '.git'))).toBe(false);
  });
});
