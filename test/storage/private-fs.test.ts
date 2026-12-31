// Private filesystem writes — the durable (atomic + fsync) variant.
//
// Why this file exists: `saveConfig` writes config.json through
// `writePrivateFileDurable` because a torn or lost config write creates
// divergences the substrate cannot distinguish from real state (card
// t_7a64ded2, finding F2). These tests pin the observable properties of the
// primitive: content, privacy mode, no residue, and — when the rename cannot
// complete — a destination that is left exactly as it was.

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renameWithRetry, writePrivateFileDurable } from '../../src/storage/private-fs.js';

const rename = vi.hoisted(() => ({ failures: [] as string[], calls: 0 }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync(from: string, to: string) {
      rename.calls++;
      const code = rename.failures.shift();
      if (code) throw Object.assign(new Error(`${code}: rename`), { code });
      actual.renameSync(from, to);
    },
  };
});

describe('writePrivateFileDurable', () => {
  const dirs: string[] = [];

  function scratchDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-private-fs-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it('writes content privately and leaves no temp residue', () => {
    const dir = scratchDir();
    const target = path.join(dir, 'config.json');

    writePrivateFileDurable(target, '{"a":1}\n', 'utf-8');

    expect(fs.readFileSync(target, 'utf8')).toBe('{"a":1}\n');
    if (process.platform !== 'win32') {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    // The hidden temp file must not survive a successful commit.
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('replaces an existing destination wholesale', () => {
    const dir = scratchDir();
    const target = path.join(dir, 'config.json');

    writePrivateFileDurable(target, 'old-and-longer-content', 'utf-8');
    writePrivateFileDurable(target, 'new', 'utf-8');

    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });

  it('leaves the destination untouched when the write cannot be committed', () => {
    const dir = scratchDir();
    // rename(2) onto a non-empty directory fails — a deterministic stand-in
    // for "this write could not be committed". The destination must keep its
    // old state and the temp file must be cleaned up.
    const target = path.join(dir, 'config.json');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');

    expect(() => writePrivateFileDurable(target, '{"a":1}\n', 'utf-8')).toThrow();

    expect(fs.statSync(target).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
  });
});

describe('renameWithRetry', () => {
  const platform = process.platform;

  function attempt(system: NodeJS.Platform, failures: string[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-rename-'));
    const [from, to] = [path.join(dir, 'new'), path.join(dir, 'saved')];
    fs.writeFileSync(from, 'new');
    fs.writeFileSync(to, 'old');
    Object.defineProperty(process, 'platform', { value: system });
    Object.assign(rename, { failures: [...failures], calls: 0 });
    try {
      renameWithRetry(from, to);
      return { calls: rename.calls, saved: fs.readFileSync(to, 'utf8') };
    } catch (error) {
      return { calls: rename.calls, saved: fs.readFileSync(to, 'utf8'), code: (error as NodeJS.ErrnoException).code };
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      rename.failures = [];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it('waits for a Windows scanner to let go of the file', () => {
    expect(attempt('win32', ['EPERM', 'EACCES', 'EBUSY'])).toEqual({ calls: 4, saved: 'new' });
  });

  it('reports a lock that lasts and keeps the saved file', () => {
    expect(attempt('win32', Array.from({ length: 6 }, () => 'EPERM')))
      .toEqual({ calls: 6, saved: 'old', code: 'EPERM' });
  });

  it.each([['win32', 'ENOENT'], ['darwin', 'EPERM'], ['linux', 'EACCES']] as const)(
    'does not repeat a rename on %s that fails with %s', (system, code) => {
      expect(attempt(system, [code])).toEqual({ calls: 1, saved: 'old', code });
    });
});
