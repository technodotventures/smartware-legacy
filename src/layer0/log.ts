// Layer 0 — JSONL append-only evidence log

import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Observation } from './types.js';

/** Get the JSONL file path for a given UTC date string (YYYY-MM-DD) */
function dateToPath(evidenceDir: string, date: string): string {
  return join(evidenceDir, `${date}.jsonl`);
}

/** Get today's date as YYYY-MM-DD (UTC) */
export function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Append a single observation to the log. NEVER modifies existing lines.
 */
export function appendObservation(evidenceDir: string, obs: Observation): void {
  appendObservationAt(evidenceDir, todayUTC(), obs);
}

/**
 * Append one observation to a specific UTC date file. Restore replay needs this: an imported
 * record belongs on the day it was observed, not on the day of the import — the evidence log is
 * a chronological surface and a restore must not rewrite history's shape.
 */
export function appendObservationAt(evidenceDir: string, date: string, obs: Observation): void {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  const path = dateToPath(evidenceDir, date);
  const fd = openSync(path, 'a', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(obs) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read all observations from a single day's file.
 */
export function readFile(evidenceDir: string, date: string): Observation[] {
  const path = dateToPath(evidenceDir, date);
  if (!existsSync(path)) return [];
  return parseLines(path, readFileSync(path, 'utf-8'));
}

function parseLines(path: string, text: string, previous = 0): Observation[] {
  const lines = text.split('\n').filter(Boolean);
  return lines.map((line, i) => {
    try {
      return JSON.parse(line) as Observation;
    } catch {
      throw new Error(`Malformed JSONL at ${path}:${previous + i + 1}`);
    }
  });
}

/** A read cursor per open core. Keep only file positions, never private content.
 * A caller with an older sequence, a replaced file or a truncation gets a full
 * read of that day. A restore can append to an older day, so track each file. */
export class EvidenceReader {
  private positions = new Map<string, { dev: number; ino: number; bytes: number; lines: number; sequence: number }>();

  *read(evidenceDir: string, fromDate = '', after = -1): Generator<Observation> {
    for (const date of listDates(evidenceDir)) {
      if (date < fromDate) continue;
      const path = dateToPath(evidenceDir, date);
      const fd = openSync(path, 'r');
      let rows: Observation[];
      try {
        const { dev, ino, size } = fstatSync(fd);
        const last = this.positions.get(path);
        const cursor = last && last.sequence <= after && last.dev === dev && last.ino === ino && last.bytes <= size
          ? last : { bytes: 0, lines: 0, sequence: -1 };
        const buffer = Buffer.allocUnsafe(size - cursor.bytes);
        for (let offset = 0; offset < buffer.length;) {
          const n = readSync(fd, buffer, offset, buffer.length - offset, cursor.bytes + offset);
          if (!n) throw new Error(`Evidence file changed during read: ${path}`);
          offset += n;
        }
        rows = parseLines(path, buffer.toString('utf8'), cursor.lines);
        let sequence = cursor.sequence;
        for (const row of rows) sequence = Math.max(sequence, row.integrity.sequence);
        this.positions.set(path, { dev, ino, bytes: size, lines: cursor.lines + rows.length, sequence });
      } finally {
        closeSync(fd);
      }
      yield* rows;
    }
  }
}

/**
 * Read all observations from all JSONL files in chronological order, or only from `fromDate` on.
 */
export function* readAll(evidenceDir: string, fromDate = ''): Generator<Observation> {
  for (const date of listDates(evidenceDir)) {
    if (date >= fromDate) yield* readFile(evidenceDir, date);
  }
}

/**
 * Read one observation without parsing the others. `likelyDate` is searched first. A restored
 * record is in the file of another day, so the rest follow.
 */
export function readOne(evidenceDir: string, id: string, likelyDate?: string): Observation | null {
  const dates = listDates(evidenceDir).filter(date => date !== likelyDate);
  if (likelyDate) dates.unshift(likelyDate);
  const mention = JSON.stringify(id);
  for (const date of dates) {
    const path = dateToPath(evidenceDir, date);
    if (!existsSync(path)) continue;
    const log = readFileSync(path);
    for (let at = log.indexOf(mention); at >= 0;) {
      const end = log.indexOf('\n', at);
      const line = log.toString('utf8', log.lastIndexOf('\n', at) + 1, end < 0 ? undefined : end);
      const observation = JSON.parse(line) as Observation;
      if (observation.id === id) return observation;
      at = end < 0 ? -1 : log.indexOf(mention, end);
    }
  }
  return null;
}

/**
 * List all evidence file dates.
 */
export function listDates(evidenceDir: string): string[] {
  if (!existsSync(evidenceDir)) return [];
  return readdirSync(evidenceDir)
    .filter(f => f.endsWith('.jsonl'))
    .sort()
    .map(f => f.replace('.jsonl', ''));
}
