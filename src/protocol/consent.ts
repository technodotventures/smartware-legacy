// Protocol — the audit record of a consent change (GRANT, REVOKE and changes to a grant)

import type { Actor, Observation } from '../layer0/types.js';
import { appendObservation } from '../layer0/log.js';
import { assignIntegrity } from '../layer0/integrity.js';
import type { Layer0Index } from '../layer0/index.js';
import { computePayloadHash } from '../layer0/idempotency.js';
import { POD_SELF_SCOPE, type SmartwareConfig } from '../config.js';
import { SMARTWARE_VERSION } from '../version.js';

export function recordConsentChange(
  change: { action: 'grant' | 'revoke' | 'update'; grant_id: string; [detail: string]: unknown },
  actor: Actor,
  evidenceDir: string,
  layer0: Layer0Index,
  config: SmartwareConfig,
): void {
  const now = new Date().toISOString();
  const seq = layer0.getLastSequence() + 1;
  const prevHash = layer0.getLatestHashForWriter(config.writer_id);

  const consentObs: Observation = {
    id: `obs_${computePayloadHash({
      type: 'consent_change',
      action: change.action,
      actor_id: actor.id,
      grant_id: change.grant_id,
      sequence: seq,
      observed_at: now,
    })}`,
    version: SMARTWARE_VERSION,
    type: 'consent_change',
    status: 'accepted',
    source: {
      app: 'smartware',
      app_version: SMARTWARE_VERSION,
      source_id: null,
      actor,
      captured_at: now,
      observed_at: now,
    },
    // The pod's own lane: this is the substrate's audit record about a consent
    // change, not host content, so it belongs in `self` — the protocol-native
    // personal lane (the pre-fix literal `personal` is not in `$defs/Scope` and
    // is not a registered scope; kanban t_e6fce49a).
    scope: POD_SELF_SCOPE,
    visibility: 'private',
    content: { format: 'application/json', body: change },
    provenance: { parent_ids: [], supersedes: [], context: change.action },
    policy: { retention: 'forever', retention_duration: null, sensitive: true, pii_detected: false },
    integrity: { hash: '', writer_id: config.writer_id, sequence: seq, previous_hash: prevHash },
  };

  const withIntegrity = assignIntegrity(consentObs, config.writer_id, seq, prevHash);
  appendObservation(evidenceDir, withIntegrity);
  layer0.insertOrSkip(withIntegrity);
}
