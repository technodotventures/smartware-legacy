// Layer 2 — Version history of the compiled pages, kept in Git when the computer has it

import { simpleGit, type SimpleGit } from 'simple-git';
import { execFile } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * macOS ships a stand-in at /usr/bin/git that opens an "install developer tools" window each
 * time it runs without them. Ask xcode-select first, which answers without a window.
 */
async function isInstallPrompt(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const found = (process.env['PATH'] ?? '').split(path.delimiter)
    .map(dir => path.join(dir, 'git'))
    .find(file => fs.existsSync(file));
  if (found !== '/usr/bin/git') return false;
  return run('xcode-select', ['-p']).then(() => false, () => true);
}

/**
 * Prepare the page history. It is optional: pages are written before they are committed, and
 * neither the evidence nor the claims depend on it. Returns false when Git is missing or refuses.
 */
export async function ensureGitRepo(wikiDir: string): Promise<boolean> {
  if (await isInstallPrompt()) return false;
  if (fs.existsSync(path.join(wikiDir, '.git'))) return true;
  try {
    const git: SimpleGit = simpleGit(wikiDir);
    await git.init();
    await git.addConfig('user.name', 'Smartware');
    await git.addConfig('user.email', 'smartware@local');
    // Initial commit if any files exist
    const files = fs.readdirSync(wikiDir).filter(f => f.endsWith('.md'));
    if (files.length > 0) {
      await git.add('.');
      await git.commit('smartware: initial wiki');
    }
    return true;
  } catch {
    return false;
  }
}

export interface CommitSummary {
  sha: string;
  message: string;
  files: string[];
}

export async function commitWikiChanges(
  wikiDir: string,
  message: string,
  changedFiles?: string[],
): Promise<CommitSummary | null> {
  const git: SimpleGit = simpleGit(wikiDir);

  try {
    if (changedFiles && changedFiles.length > 0) {
      // Stage specific files
      for (const f of changedFiles) {
        const rel = path.relative(wikiDir, f);
        await git.add(rel);
      }
    } else {
      await git.add('.');
    }

    const status = await git.status();
    if (status.staged.length === 0 && status.modified.length === 0 && status.not_added.length === 0) {
      return null; // Nothing to commit
    }

    // Re-add if needed
    await git.add('.');
    const result = await git.commit(message);
    const files = changedFiles ?? status.staged;

    return {
      sha: result.commit,
      message,
      files,
    };
  } catch (err) {
    // If nothing to commit, git throws — return null
    return null;
  }
}

export function buildCommitMessage(
  entityName: string,
  claimsAdded: number,
  claimsContested: number,
): string {
  const parts: string[] = [];
  if (claimsAdded > 0) parts.push(`+${claimsAdded} claims`);
  if (claimsContested > 0) parts.push(`${claimsContested} contested`);
  const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `smartware: compiled ${entityName}${suffix}`;
}
