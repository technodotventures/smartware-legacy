// Protocol — REVOKE handler (owner-only)

import type { Actor } from '../layer0/types.js';
import type { Layer0Index } from '../layer0/index.js';
import type { SmartwareConfig } from '../config.js';
import { revokeGrant } from '../auth/grants.js';
import { requireOwner, ProtocolError } from '../auth/middleware.js';
import { recordConsentChange } from './consent.js';

export interface RevokeParams {
  actor: Actor;
  grant_id: string;
  reason?: string;
}

export interface RevokeResult {
  grant_id: string;
  status: 'revoked';
}

export async function handleRevoke(
  params: RevokeParams,
  evidenceDir: string,
  layer0: Layer0Index,
  config: SmartwareConfig,
  dataDir: string,
): Promise<RevokeResult> {
  requireOwner(params.actor.id, config);

  const revoked = revokeGrant(dataDir, params.grant_id);
  if (!revoked) {
    throw new ProtocolError('grant_not_found', `Grant '${params.grant_id}' not found`);
  }

  recordConsentChange(
    { action: 'revoke', grant_id: params.grant_id, reason: params.reason ?? '' },
    params.actor, evidenceDir, layer0, config,
  );

  return { grant_id: params.grant_id, status: 'revoked' };
}
