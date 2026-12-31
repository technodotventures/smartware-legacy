// Protocol — change a grant in place (owner-only, for embedded hosts)

import type { Actor } from '../layer0/types.js';
import type { Layer0Index } from '../layer0/index.js';
import type { SmartwareConfig } from '../config.js';
import { updateGrant, type GrantChanges } from '../auth/grants.js';
import { requireOwner, ProtocolError } from '../auth/middleware.js';
import { recordConsentChange } from './consent.js';

export interface UpdateGrantParams extends GrantChanges {
  actor: Actor;
  grant_id: string;
}

export interface UpdateGrantResult {
  grant_id: string;
  status: 'updated' | 'unchanged';
}

export async function handleUpdateGrant(
  params: UpdateGrantParams,
  evidenceDir: string,
  layer0: Layer0Index,
  config: SmartwareConfig,
  dataDir: string,
): Promise<UpdateGrantResult> {
  requireOwner(params.actor.id, config);

  const changes = updateGrant(dataDir, params.grant_id, params);
  if (!changes) {
    throw new ProtocolError('grant_not_found', `Grant '${params.grant_id}' not found`);
  }
  if (Object.keys(changes).length === 0) return { grant_id: params.grant_id, status: 'unchanged' };

  recordConsentChange({ action: 'update', grant_id: params.grant_id, changes }, params.actor, evidenceDir, layer0, config);
  return { grant_id: params.grant_id, status: 'updated' };
}
