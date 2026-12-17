// SPDX-License-Identifier: AGPL-3.0-only
// Tier 2 MCP wake dispatcher for partner company dossier deep research (#9552 Slice 2b, ADR-0051 decision 13):
// Emits zero-PII wake event `engage.dossier_requested` (dossier_id + requested_on only) to active company grants
// holding `ludy.engage.write` when a user requests external MCP research on a company dossier.
import { createHash } from 'node:crypto';
import { CRM_DOSSIER_REQUESTED_WAKE_TYPE } from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { CrmDossierWakeTargetsResult } from '@ludy/mod-crm';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

const ACTOR = { type: 'system' as const, component: 'kernel.mcp.wake.dossier' };
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
// Fixed RFC 4122 v5 namespace dedicated to company dossier research wake deliveries.
const NAMESPACE = '9d42f810-9552-5b2e-9c1a-4e7b31a8d5f2';

export interface DossierWakeDeps {
  runtime: Runtime;
  send: (job: WakeJob) => Promise<unknown>;
  now?: () => Date;
}

export interface DossierWakeResult {
  dropped: boolean;
  stored: number;
  handedOver: number;
}

export function dossierWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`dossier-requested:${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function wakeDossierRequested(
  deps: DossierWakeDeps,
  job: { orgId: string; eventId: string },
): Promise<DossierWakeResult> {
  const now = deps.now ?? (() => new Date());
  const result: DossierWakeResult = { dropped: false, stored: 0, handedOver: 0 };
  const ctx = { actor: ACTOR, orgId: job.orgId };
  const targets = await deps.runtime.execute<CrmDossierWakeTargetsResult | null>(
    'crm.dossier.wake_targets',
    { eventId: job.eventId, now: now().toISOString() },
    ctx,
  );
  if (!targets) return result;
  if (targets.dropped) return { ...result, dropped: true };

  let failure: unknown = null;
  for (const grantId of targets.grants) {
    const id = dossierWakeDeliveryId(job.eventId, grantId);
    try {
      const body = wakeEvent({
        id,
        type: CRM_DOSSIER_REQUESTED_WAKE_TYPE,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data: { dossier_id: targets.dossierId, requested_on: targets.requestedOn },
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>(
        'kernel.mcp.wake.enqueue',
        { id, grantId, type: CRM_DOSSIER_REQUESTED_WAKE_TYPE, body },
        ctx,
      );
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-dossier] ${id.slice(0, 8)} not handed over, will be again`, codeOf(error)),
      );
    } catch (error) {
      console.warn(`[mcp-wake-dossier] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (!(error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE'))) {
        failure ??= error;
      }
    }
  }
  if (failure !== null) throw failure;
  return result;
}
