// SPDX-License-Identifier: AGPL-3.0-only
// Zero-PII MCP wake dispatcher for mini-catalog restock alerts (#12849, Wave I5, ADR-0051 decision 13):
// Emits `engage.catalog_restocked` (page_id + catalog_item_id + restocked_on only; no plain count, no PII)
// to active company grants holding `ludy.engage.write` when a sold-out catalog item is restocked and has waiting contacts.
import { createHash } from 'node:crypto';
import { CATALOG_RESTOCKED_WAKE_TYPE } from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { CrmRestockWakeTargetsResult } from '@ludy/mod-crm';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

const ACTOR = { type: 'system' as const, component: 'kernel.mcp.wake.restock' };
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
// Fixed RFC 4122 v5 namespace dedicated to catalog restock waitlist wake deliveries.
const NAMESPACE = 'b4c1d890-1284-5f09-9e3a-6c2d7a4b8e11';

export interface RestockWakeDeps {
  runtime: Runtime;
  send: (job: WakeJob) => Promise<unknown>;
  now?: () => Date;
}

export interface RestockWakeResult {
  dropped: boolean;
  stored: number;
  handedOver: number;
}

export function restockWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`catalog-restocked:${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function wakeCatalogRestocked(
  deps: RestockWakeDeps,
  job: { orgId: string; eventId: string },
): Promise<RestockWakeResult> {
  const now = deps.now ?? (() => new Date());
  const result: RestockWakeResult = { dropped: false, stored: 0, handedOver: 0 };
  const ctx = { actor: ACTOR, orgId: job.orgId };
  const targets = await deps.runtime.execute<CrmRestockWakeTargetsResult | null>(
    'crm.restock_waitlist.wake_targets',
    { eventId: job.eventId, now: now().toISOString() },
    ctx,
  );
  if (!targets) return result;
  if (targets.dropped) return { ...result, dropped: true };

  let failure: unknown = null;
  for (const grantId of targets.grants) {
    const id = restockWakeDeliveryId(job.eventId, grantId);
    try {
      const body = wakeEvent({
        id,
        type: CATALOG_RESTOCKED_WAKE_TYPE,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data: {
          page_id: targets.pageId,
          catalog_item_id: targets.catalogItemId,
          restocked_on: targets.restockedOn,
        },
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>(
        'kernel.mcp.wake.enqueue',
        { id, grantId, type: CATALOG_RESTOCKED_WAKE_TYPE, body },
        ctx,
      );
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-restock] ${id.slice(0, 8)} not handed over, will be again`, codeOf(error)),
      );
    } catch (error) {
      console.warn(`[mcp-wake-restock] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (!(error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE'))) {
        failure ??= error;
      }
    }
  }
  if (failure !== null) throw failure;
  return result;
}
