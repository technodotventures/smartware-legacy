import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SearchIndex } from '../../src/layer3/search.js';

const tables = ['search_index', 'claim_search_index', 'observation_search_index'];
const dir = mkdtempSync(join(tmpdir(), 'sw-fts-'));
const file = join(dir, 'search.db');
const sentinel = 'zqxretiredword';
function containsWord() {
  return [file, file + '-wal'].some(path => existsSync(path) && readFileSync(path).includes(sentinel));
}
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('scrubs old postings, preserves current rows and secures deletes on every connection', () => {
  const original = new SearchIndex(file);
  const old = original.getDB();
  old.pragma('secure_delete = OFF');
  for (const name of tables) {
    old.exec(`INSERT INTO ${name}(${name}, rank) VALUES('secure-delete', 0)`);
    old.exec(`INSERT INTO ${name}(content) VALUES ('${sentinel}'), ('survivingword')`);
    old.exec(`DELETE FROM ${name} WHERE content = '${sentinel}'`);
  }
  original.close();
  expect(containsWord()).toBe(true);

  for (let i = 0; i < 2; i++) {
    const index = new SearchIndex(file);
    const db = index.getDB();
    try {
      expect(containsWord()).toBe(false);
      expect(db.pragma('secure_delete', { simple: true })).toBe(1);
      for (const name of tables) {
        expect(db.prepare(`SELECT v FROM ${name}_config WHERE k = 'secure-delete'`).pluck().get()).toBe(1);
        expect(db.prepare(`SELECT content FROM ${name} WHERE ${name} MATCH 'survivingword'`).pluck().all()).toEqual(['survivingword']);
        db.exec(`INSERT INTO ${name}(content) VALUES ('${sentinel}')`);
        db.exec(`DELETE FROM ${name} WHERE content = '${sentinel}'`);
        db.exec(`INSERT INTO ${name}(${name}) VALUES('integrity-check')`);
      }
    } finally {
      index.close();
    }
    expect(containsWord()).toBe(false);
  }
});
