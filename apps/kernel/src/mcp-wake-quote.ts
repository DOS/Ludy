// SPDX-License-Identifier: AGPL-3.0-only
// Worker finalization and zero-PII MCP wake dispatcher for public quote customer self-accept (#9750, ADR-0051 decision 13):
// Always executes `crm.quote.public_accept_finalize` inside Runtime.execute() to create the frozen sales order
// (even with AI/wake off), then emits `engage.quote_accepted` (quote_id, deal_id, order_id, accepted_on only)
// to active company grants holding `ludy.engage.write` when wake delivery is enabled.
import { createHash } from 'node:crypto';
import {
  CRM_QUOTE_ACCEPTED_WAKE_TYPE,
  CRM_QUOTE_DECLINED_WAKE_TYPE,
  CRM_QUOTE_REVISION_REQUESTED_WAKE_TYPE,
  type QuoteCustomerResponseAction,
  type QuoteDeclineReasonCode,
} from '@ludy/kernel-contract';
import { DomainError, moduleOffOf, type Runtime } from '@ludy/kernel-runtime';
import type { CrmQuotePublicDeclineFinalizeResult, CrmQuoteSelfAcceptFinalizeResult } from '@ludy/mod-crm';
import { wakeEvent } from './mcp-wake-body.ts';
import type { WakeJob } from './mcp-wake.ts';

const ACTOR = { type: 'system' as const, component: 'kernel.mcp.wake.quote' };
const codeOf = (error: unknown) => (error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
// Fixed RFC 4122 v5 namespace dedicated to quote self-accept wake deliveries.
const NAMESPACE = 'a7c1e340-9750-5a1f-8d2e-6b4f12c9a3d1';

export interface QuoteAcceptedFinalizeDeps {
  runtime: Runtime;
  send: ((job: WakeJob) => Promise<unknown>) | null;
  now?: () => Date;
}

export interface QuoteAcceptedFinalizeResult {
  orderId: string | null;
  orderNumber: string | null;
  createdOrder: boolean;
  dropped: boolean;
  stored: number;
  handedOver: number;
}

export function quoteAcceptedWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`quote-accepted:${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function finalizeQuoteSelfAcceptAndWake(
  deps: QuoteAcceptedFinalizeDeps,
  job: { orgId: string; eventId: string },
): Promise<QuoteAcceptedFinalizeResult> {
  const now = deps.now ?? (() => new Date());
  const result: QuoteAcceptedFinalizeResult = {
    orderId: null,
    orderNumber: null,
    createdOrder: false,
    dropped: false,
    stored: 0,
    handedOver: 0,
  };
  const ctx = { actor: ACTOR, orgId: job.orgId };
  let finalized: CrmQuoteSelfAcceptFinalizeResult | null;
  try {
    finalized = await deps.runtime.execute<CrmQuoteSelfAcceptFinalizeResult | null>(
      'crm.quote.public_accept_finalize',
      { eventId: job.eventId, now: now().toISOString() },
      ctx,
    );
  } catch (error) {
    if (moduleOffOf(error)) {
      console.log(`[mcp-wake-quote] ${job.eventId.slice(0, 8)} skipped (crm off for org ${job.orgId.slice(0, 8)}); recovery sweep will finalize when re-enabled`);
      return result;
    }
    throw error;
  }
  if (!finalized) return result;
  result.orderId = finalized.orderId;
  result.orderNumber = finalized.orderNumber;
  result.createdOrder = finalized.createdOrder;
  if (finalized.dropped) {
    result.dropped = true;
    return result;
  }
  if (!deps.send) return result;

  let failure: unknown = null;
  for (const grantId of finalized.grants) {
    const id = quoteAcceptedWakeDeliveryId(job.eventId, grantId);
    try {
      const body = wakeEvent({
        id,
        type: CRM_QUOTE_ACCEPTED_WAKE_TYPE,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data: {
          quote_id: finalized.quoteId,
          deal_id: finalized.dealId,
          order_id: finalized.orderId,
          accepted_on: finalized.acceptedOn,
        },
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>(
        'kernel.mcp.wake.enqueue',
        { id, grantId, type: CRM_QUOTE_ACCEPTED_WAKE_TYPE, body },
        ctx,
      );
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-quote] ${id.slice(0, 8)} not handed over, will be again`, codeOf(error)),
      );
    } catch (error) {
      console.warn(`[mcp-wake-quote] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (!(error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE'))) {
        failure ??= error;
      }
    }
  }
  if (failure !== null) throw failure;
  return result;
}

export interface QuoteDeclinedFinalizeResult {
  action: QuoteCustomerResponseAction | null;
  reasonCode: QuoteDeclineReasonCode | null;
  recordedActivity: boolean;
  dropped: boolean;
  stored: number;
  handedOver: number;
}

export function quotePublicDeclineWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`quote-public-declined:${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Worker finalization and zero-PII MCP wake dispatcher for public quote customer decline / revision request (#11935):
 * Always executes `crm.quote.public_decline_finalize` inside Runtime.execute() (even when AI/wake is off),
 * then dispatches `engage.quote_declined` or `engage.quote_revision_requested` (IDs, closed reason_code, and
 * Vietnam calendar date only, never customer note or PII) to active company grants holding `ludy.engage.write`.
 */
export async function finalizeQuotePublicDeclineAndWake(
  deps: QuoteAcceptedFinalizeDeps,
  job: { orgId: string; eventId: string },
): Promise<QuoteDeclinedFinalizeResult> {
  const now = deps.now ?? (() => new Date());
  const result: QuoteDeclinedFinalizeResult = {
    action: null,
    reasonCode: null,
    recordedActivity: false,
    dropped: false,
    stored: 0,
    handedOver: 0,
  };
  const ctx = { actor: ACTOR, orgId: job.orgId };
  let finalized: CrmQuotePublicDeclineFinalizeResult | null;
  try {
    finalized = await deps.runtime.execute<CrmQuotePublicDeclineFinalizeResult | null>(
      'crm.quote.public_decline_finalize',
      { eventId: job.eventId, now: now().toISOString() },
      ctx,
    );
  } catch (error) {
    if (moduleOffOf(error)) {
      console.log(`[mcp-wake-quote] ${job.eventId.slice(0, 8)} skipped (crm off for org ${job.orgId.slice(0, 8)})`);
      return result;
    }
    throw error;
  }
  if (!finalized) return result;
  result.action = finalized.action;
  result.reasonCode = finalized.reasonCode;
  result.recordedActivity = finalized.recordedActivity;
  if (finalized.dropped) {
    result.dropped = true;
    return result;
  }
  if (!deps.send) return result;

  const wakeType =
    finalized.action === 'decline' ? CRM_QUOTE_DECLINED_WAKE_TYPE : CRM_QUOTE_REVISION_REQUESTED_WAKE_TYPE;
  let failure: unknown = null;
  for (const grantId of finalized.grants) {
    const id = quotePublicDeclineWakeDeliveryId(job.eventId, grantId);
    try {
      const body = wakeEvent({
        id,
        type: wakeType,
        created_at: now().toISOString(),
        org: job.orgId,
        grant: grantId,
        data: {
          quote_id: finalized.quoteId,
          deal_id: finalized.dealId,
          reason_code: finalized.reasonCode,
          responded_on: finalized.respondedOn,
        },
      });
      const stored = await deps.runtime.execute<{ stored: boolean }>(
        'kernel.mcp.wake.enqueue',
        { id, grantId, type: wakeType, body },
        ctx,
      );
      if (!stored.stored) continue;
      result.stored += 1;
      await deps.send({ orgId: job.orgId, id }).then(
        () => void (result.handedOver += 1),
        (error: unknown) => console.warn(`[mcp-wake-quote] ${id.slice(0, 8)} not handed over, will be again`, codeOf(error)),
      );
    } catch (error) {
      console.warn(`[mcp-wake-quote] grant ${grantId.slice(0, 8)}`, codeOf(error));
      if (!(error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE'))) {
        failure ??= error;
      }
    }
  }
  if (failure !== null) throw failure;
  return result;
}
