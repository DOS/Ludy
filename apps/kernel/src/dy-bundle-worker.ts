// SPDX-License-Identifier: AGPL-3.0-only
// Worker handlers for event-driven Dy Action Bundles (#9313).
//   - runDyBundleEval (QUEUES.crmDyBundleEval, egress 'none'):
//     Zero-cost deterministic gate + anti-double-drafting guard:
//       1. Checks crm.dy_bundle.evaluate (open deal, verified contact, no auto-reply/noreply/spam, 10m debounce, AI budget/switch).
//       2. If org has an active external `sales` wake grant, pushes real-time zero-PII `engage.conversation_new` wake for inbound
//          deal messages (meetings.minutes_published already wakes in real time) and suppresses duplicate built-in LLM generation.
//       3. If no external `sales` wake grant is active and AI is admitted, runs crm.dy_bundle.queue_generate (R2 external).
//       4. If AI is off or over budget, builds deterministic fallback bundle (buildFallbackDyBundle) and stages via crm.dy_bundle.stage.
//   - runDyBundleGenerate (QUEUES.crmDyBundleGenerate, egress ['provider:ai']):
//     Re-loads verified facts fresh (zero PII stored in pg-boss payload), invokes DyBundleWriter within AiScope,
//     falls back deterministically on refusal/budget/error, and stages via crm.dy_bundle.stage.
import { createHash } from 'node:crypto';
import {
  buildFallbackDyBundle,
  type AiMeter,
  type DyBundleWriter,
  withAiScope,
} from '@ludy/agent';
import {
  vietnamDayOf,
  zConversationInboundRecordedEvent,
  zDyBundleGenerateRequestedEvent,
  type ConversationInboundRecordedEvent,
  type DyBundleFacts,
  type DyBundleGenerateRequestedEvent,
  type DyBundleMeetingSource,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { DyBundleEvalResult } from '@ludy/mod-crm';
import { wakeEvent } from './mcp-wake-body.ts';
import { wakeKey } from './mcp-wake-engage.ts';
import type { WakeJob } from './mcp-wake.ts';

const EVAL_ACTOR = { type: 'system' as const, component: 'crm.dy_bundle.eval' };
const GEN_ACTOR = { type: 'system' as const, component: 'crm.dy_bundle.generate' };
// RFC 4122 v5 UUID namespace dedicated to real-time inbound deal wakes (#9313).
const DY_INBOUND_WAKE_NAMESPACE = 'd4f7b8e1-9313-5c21-9b0a-7f5e1d4a8c32';

export type DyBundleEvalJob =
  | {
      orgId: string;
      eventId: string;
      sourceKind: 'meeting_published';
    }
  | {
      orgId: string;
      eventId: string;
      sourceKind: 'deal_inbound';
      payload: ConversationInboundRecordedEvent;
    };

export interface DyBundleGenerateJob extends DyBundleGenerateRequestedEvent {
  orgId: string;
}

function inboundWakeDeliveryId(eventId: string, grantId: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(DY_INBOUND_WAKE_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`${eventId}:${grantId}`)
    .digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const codeOf = (error: unknown): string =>
  error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';

const STALE_SOURCE_CODES = new Set([
  'MEETING_NOT_FOUND',
  'CONTENT_CHANGED',
  'MESSAGE_NOT_FOUND',
  'CONVERSATION_NOT_FOUND',
  'CONVERSATION_KIND_INVALID',
  'CONVERSATION_PARTY_MISMATCH',
  'UNVERIFIED_SENDER',
  'DEAL_NOT_FOUND',
  'DEAL_CLOSED',
  'PARTY_ERASED',
  'PARTY_NOT_FOUND',
  'PARTY_MISMATCH',
]);

export interface DyBundleEvalDeps {
  runtime: Runtime;
  hasAiWriter: boolean;
  wakeEnabled: boolean;
  sendWake?: (job: WakeJob) => Promise<unknown>;
  now?: () => Date;
}

/** Evaluates meeting_published or inbound deal conversation events with zero LLM calls and routes to wake vs AI/fallback. */
export async function runDyBundleEval(
  deps: DyBundleEvalDeps,
  job: DyBundleEvalJob,
): Promise<{ outcome: string; staged: number; queued: number; woken: number }> {
  const now = deps.now ?? (() => new Date());
  const ctx = { actor: EVAL_ACTOR, orgId: job.orgId };

  if (!(await deps.runtime.appOn(job.orgId, 'crm', { fresh: true }))) {
    return { outcome: 'skip_crm_off', staged: 0, queued: 0, woken: 0 };
  }

  let evalInput: Record<string, unknown>;
  let expectedSourceVersion: string | null = null;
  let minutesVersion: string | null = null;
  if (job.sourceKind === 'meeting_published') {
    if (!(await deps.runtime.appOn(job.orgId, 'meetings', { fresh: true }))) {
      return { outcome: 'skip_meetings_off', staged: 0, queued: 0, woken: 0 };
    }
    const source = await deps.runtime.query<DyBundleMeetingSource | null>(
      'meetings.dy_bundle.source',
      { eventId: job.eventId },
      ctx,
    );
    if (!source) return { outcome: 'skip_meeting_ineligible', staged: 0, queued: 0, woken: 0 };
    await deps.runtime.execute(
      'crm.dy_bundle.invalidate_republished',
      { meetingId: source.meetingId, currentVersion: source.minutesVersion },
      ctx,
    );
    expectedSourceVersion = source.sourceVersion;
    minutesVersion = source.minutesVersion;
    evalInput = {
      sourceKind: 'meeting_published',
      meetingId: source.meetingId,
      sourceOccurredAt: source.publishedAt,
      dealIds: source.dealIds,
      title: source.title,
      heldOn: source.heldOn,
      summary: source.summary,
      decisions: source.decisions,
      actionItems: source.actionItems,
      minutesVersion: source.minutesVersion,
    };
  } else {
    const payload = zConversationInboundRecordedEvent.parse(job.payload);
    evalInput = {
      sourceKind: 'deal_inbound',
      ...payload,
    };
  }

  const evalResult = await deps.runtime.query<DyBundleEvalResult>('crm.dy_bundle.evaluate', evalInput, ctx);
  if (evalResult.outcome !== 'ready' || evalResult.candidates.length === 0) {
    return { outcome: `skip_${evalResult.skipReason ?? 'gated'}`, staged: 0, queued: 0, woken: 0 };
  }

  // Anti-double-drafting guard: active external `sales` MCP grant with wake enabled suppresses duplicate built-in LLM generation.
  const salesGrants = deps.wakeEnabled
    ? await deps.runtime.query<string[]>('kernel.mcp.wake.sales_targets', {}, ctx)
    : [];

  if (salesGrants.length > 0) {
    if (job.sourceKind === 'meeting_published') {
      return { outcome: 'suppressed_external_wake', staged: 0, queued: 0, woken: salesGrants.length };
    }
    if (evalResult.externalWakeCandidate && deps.sendWake) {
      const candidate = evalResult.externalWakeCandidate;
      const isInitialUnanswered = !candidate.hasOutboundReply && !candidate.hasPriorInboundInRun;
      const sinceDay = isInitialUnanswered
        ? vietnamDayOf(new Date(candidate.unansweredSince))
        : vietnamDayOf(new Date(candidate.occurredAt));
      // Match engageWakeFeed's conversation_new dedupe key on initial inbound so periodic sweep never double-wakes,
      // while subsequent customer messages still wake cleanly with their messageId.
      const seenKey = wakeKey(
        'engage.conversation_new',
        isInitialUnanswered ? candidate.conversationId : `${candidate.conversationId}:${candidate.messageId}`,
        sinceDay,
      );
      let handledByExternal = 0;
      let storedCount = 0;
      let woken = 0;
      let failure: unknown = null;

      for (const grantId of salesGrants) {
        const deliveryId = inboundWakeDeliveryId(job.eventId, grantId);
        try {
          const body = wakeEvent({
            id: deliveryId,
            type: 'engage.conversation_new',
            created_at: now().toISOString(),
            org: job.orgId,
            grant: grantId,
            data: {
              conversation_id: candidate.conversationId,
              kind: candidate.kind,
              since: sinceDay,
            },
          });
          const stored = await deps.runtime.execute<{ stored: boolean }>(
            'kernel.mcp.wake.enqueue',
            { id: deliveryId, grantId, type: 'engage.conversation_new', body, keys: [seenKey] },
            ctx,
          );
          handledByExternal += 1;
          if (stored.stored) {
            storedCount += 1;
            await deps.sendWake({ orgId: job.orgId, id: deliveryId }).then(
              () => void (woken += 1),
              (error: unknown) => console.warn(`[crm-dy-bundle-eval] wake ${deliveryId.slice(0, 8)} handoff failed`, codeOf(error)),
            );
          }
        } catch (error) {
          if (error instanceof DomainError && (error.code === 'MCP_WAKE_GRANT_NOT_FOUND' || error.code === 'MCP_WAKE_SCOPE')) {
            continue;
          }
          failure ??= error;
        }
      }

      if (failure !== null) throw failure;
      if (handledByExternal > 0) {
        // Anti-double-drafting: stored=false only occurs on idempotent delivery retry or already-seen wake key
        // (e.g. periodic engageWakeFeed already woke this active sales grant); built-in generation stays suppressed.
        return {
          outcome: storedCount > 0 ? 'external_wake_dispatched' : 'suppressed_external_wake',
          staged: 0,
          queued: 0,
          woken,
        };
      }
    }
  }

  let queued = 0;
  let staged = 0;
  let skippedStale = 0;
  for (const c of evalResult.candidates) {
    if (evalResult.aiAllowed && deps.hasAiWriter) {
      const queuedRes = await deps.runtime.execute<{ queued: boolean }>(
        'crm.dy_bundle.queue_generate',
        {
          bundleKey: c.bundleKey,
          sourceKind: c.sourceKind,
          sourceId: c.sourceId,
          dealId: c.dealId,
          partyId: c.partyId,
          conversationId: c.conversationId,
          sourceOccurredAt: c.sourceOccurredAt,
          ...(c.sourceKind === 'meeting_published' && minutesVersion ? { minutesVersion } : {}),
        },
        ctx,
      );
      if (queuedRes.queued) queued += 1;
    } else {
      // Zero LLM calls when AI is off, over budget, or no writer configured: deterministic template fallback.
      const fallback = buildFallbackDyBundle(c.facts);
      const candidateVersion = c.sourceVersion ?? expectedSourceVersion;
      try {
        const stagedRes = await deps.runtime.execute<{ created: boolean }>(
          'crm.dy_bundle.stage',
          {
            dealId: c.dealId,
            partyId: c.partyId,
            conversationId: c.conversationId,
            sourceKind: c.sourceKind,
            sourceId: c.sourceId,
            sourceOccurredAt: c.sourceOccurredAt,
            idempotencyKey: c.bundleKey,
            ...(candidateVersion ? { expectedSourceVersion: candidateVersion } : {}),
            ...(c.contextMessageIds.length > 0 ? { contextMessageIds: c.contextMessageIds } : {}),
            items: fallback,
          },
          ctx,
        );
        if (stagedRes.created) staged += 1;
      } catch (error) {
        if (error instanceof DomainError && STALE_SOURCE_CODES.has(error.code)) {
          skippedStale += 1;
          continue;
        }
        throw error;
      }
    }
  }

  return {
    outcome: queued > 0 ? 'queued_ai' : staged === 0 && skippedStale > 0 ? 'skip_source_changed' : 'staged_fallback',
    staged,
    queued,
    woken: 0,
  };
}

export interface DyBundleGenerateDeps {
  runtime: Runtime;
  dyBundleWriter: Pick<DyBundleWriter, 'generate'> | null;
  meter: AiMeter | null;
}

/** Generates (or falls back deterministically) and stages one Dy Action Bundle on QUEUES.crmDyBundleGenerate. */
export async function runDyBundleGenerate(
  deps: DyBundleGenerateDeps,
  job: DyBundleGenerateJob,
): Promise<{ outcome: string; created: boolean }> {
  const parsed = zDyBundleGenerateRequestedEvent.parse({
    bundleKey: job.bundleKey,
    sourceKind: job.sourceKind,
    sourceId: job.sourceId,
    dealId: job.dealId,
    partyId: job.partyId,
    conversationId: job.conversationId,
    sourceOccurredAt: job.sourceOccurredAt,
    ...(job.minutesVersion !== undefined ? { minutesVersion: job.minutesVersion } : {}),
  });
  const ctx = { actor: GEN_ACTOR, orgId: job.orgId };

  if (!(await deps.runtime.appOn(job.orgId, 'crm', { fresh: true }))) {
    return { outcome: 'skip_crm_off', created: false };
  }

  let meetingPayload: {
    title: string;
    heldOn: string;
    summary: string;
    decisions: string[];
    actionItems: string[];
  } | null = null;
  let meetingExpectedSourceVersion: string | null = null;

  if (parsed.sourceKind === 'meeting_published') {
    if (!(await deps.runtime.appOn(job.orgId, 'meetings', { fresh: true }))) {
      return { outcome: 'skip_meetings_off', created: false };
    }
    const source = await deps.runtime.query<DyBundleMeetingSource | null>(
      'meetings.dy_bundle.source',
      { meetingId: parsed.sourceId },
      ctx,
    );
    if (!source || !source.dealIds.includes(parsed.dealId)) {
      return { outcome: 'skip_meeting_ineligible', created: false };
    }
    meetingExpectedSourceVersion = source.sourceVersion;
    meetingPayload = {
      title: source.title,
      heldOn: source.heldOn,
      summary: source.summary,
      decisions: source.decisions,
      actionItems: source.actionItems,
    };
  }

  const fresh = await deps.runtime.query<{
    ready: boolean;
    skipReason: string | null;
    aiAllowed: boolean;
    partyId: string | null;
    contextMessageIds: string[];
    sourceVersion: string | null;
    facts: DyBundleFacts | null;
  }>(
    'crm.dy_bundle.generate_source',
    {
      bundleKey: parsed.bundleKey,
      sourceKind: parsed.sourceKind,
      sourceId: parsed.sourceId,
      dealId: parsed.dealId,
      partyId: parsed.partyId,
      conversationId: parsed.conversationId,
      sourceOccurredAt: parsed.sourceOccurredAt,
      ...(parsed.minutesVersion !== undefined ? { minutesVersion: parsed.minutesVersion } : {}),
      meeting: meetingPayload,
    },
    ctx,
  );

  if (!fresh.ready || !fresh.facts || !fresh.partyId) {
    return { outcome: `skip_${fresh.skipReason ?? 'not_ready'}`, created: false };
  }

  let draft = buildFallbackDyBundle(fresh.facts);
  let usedAi = false;

  if (fresh.aiAllowed && deps.dyBundleWriter && deps.meter) {
    try {
      const aiRes = await withAiScope({ orgId: job.orgId, meter: deps.meter }, () =>
        deps.dyBundleWriter!.generate(fresh.facts!),
      );
      if (aiRes.kind === 'bundle') {
        draft = aiRes.draft;
        usedAi = true;
      }
    } catch (error) {
      console.warn(`[crm-dy-bundle-generate] org ${job.orgId.slice(0, 8)} fallback`, codeOf(error));
    }
  }

  const expectedSourceVersion = fresh.sourceVersion ?? meetingExpectedSourceVersion;
  try {
    const res = await deps.runtime.execute<{ created: boolean }>(
      'crm.dy_bundle.stage',
      {
        dealId: parsed.dealId,
        partyId: fresh.partyId,
        conversationId: fresh.facts.conversationId,
        sourceKind: parsed.sourceKind,
        sourceId: parsed.sourceId,
        sourceOccurredAt: parsed.sourceOccurredAt,
        idempotencyKey: parsed.bundleKey,
        ...(expectedSourceVersion ? { expectedSourceVersion } : {}),
        ...(fresh.contextMessageIds.length > 0 ? { contextMessageIds: fresh.contextMessageIds } : {}),
        items: draft,
      },
      ctx,
    );

    return { outcome: usedAi ? 'staged_ai' : 'staged_fallback', created: res.created };
  } catch (error) {
    if (error instanceof DomainError && STALE_SOURCE_CODES.has(error.code)) {
      return { outcome: 'skip_source_changed', created: false };
    }
    throw error;
  }
}
