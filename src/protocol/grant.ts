// Protocol — GRANT handler (owner-only)

import type { Actor } from '../layer0/types.js';
import type { Layer0Index } from '../layer0/index.js';
import type { SmartwareConfig } from '../config.js';
import type { Grant } from '../auth/grants.js';
import { createGrant } from '../auth/grants.js';
import { requireOwner } from '../auth/middleware.js';
import { recordConsentChange } from './consent.js';

export interface GrantParams {
  actor: Actor;
  grant_actor_id: string;
  grant_actor_type: 'person' | 'agent' | 'system';
  capabilities: Grant['capabilities'];
  trusted?: boolean;
  quarantine?: boolean;
  expires_at?: string | null;
}

export interface GrantResult {
  grant_id: string;
  status: 'granted';
}

export async function handleGrant(
  params: GrantParams,
  evidenceDir: string,
  layer0: Layer0Index,
  config: SmartwareConfig,
  dataDir: string,
): Promise<GrantResult> {
  requireOwner(params.actor.id, config);

  // Create the grant
  const grant = createGrant(dataDir, {
    actor_type: params.grant_actor_type,
    actor_id: params.grant_actor_id,
    capabilities: params.capabilities,
    trusted: params.trusted,
    quarantine: params.quarantine,
    expires_at: params.expires_at,
  });

  recordConsentChange(
    { action: 'grant', grant_id: grant.id, grant_actor_id: params.grant_actor_id },
    params.actor, evidenceDir, layer0, config,
  );

  return { grant_id: grant.id, status: 'granted' };
}
