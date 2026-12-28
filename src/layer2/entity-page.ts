// A slug is a display name, not a unique identity. Preserve existing names
// and only disambiguate when another scope or entity owns the file.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Entity } from '../layer1/types.js';
import { readPageFile } from './envelope.js';
import { categoryDirForEntity, entitySlug } from './paths.js';

function belongsTo(file: string, entity: Entity): boolean {
  const page = readPageFile(readFileSync(file, 'utf8'));
  if (page?.frontmatter.scope !== entity.scope) return false;
  // Entity IDs are regenerated on a full replay. Reuse the page when
  // its stable identity (exact scope and canonical name) still matches.
  if (page.envelope?.entity_id === entity.id) return true;
  return page.frontmatter.title === entity.canonical_name;
}

export function resolveEntityPage(wikiDir: string, entity: Entity, category = categoryDirForEntity(entity)): string {
  const dir = path.join(wikiDir, category);
  const slug = entitySlug(entity.canonical_name);
  const suffix = createHash('sha256').update(JSON.stringify([entity.scope, entity.canonical_name]))
    .digest('hex').slice(0, 20);
  const original = path.join(dir, slug + '.md');
  const alternate = path.join(dir, slug + '-' + suffix + '.md');
  if (existsSync(original) && belongsTo(original, entity)) return original;
  if (existsSync(alternate)) {
    if (belongsTo(alternate, entity)) return alternate;
    throw new Error('The compiled page already belongs to another entity.');
  }
  return existsSync(original) ? alternate : original;
}
