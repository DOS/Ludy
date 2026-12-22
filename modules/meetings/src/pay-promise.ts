// SPDX-License-Identifier: AGPL-3.0-only
// Promise-to-pay pause proposal (#6098):
// - `meetings.pay_promise.check` (step 1, AI-off compatible) reads ONLY the published decisions and published action items
//   of a meeting recorded by the caller, joins linked overdue customer parties via finance.party.invoice_summary
//   (chunked by MEETING_FACTS_CONTACTS_MAX, never returning amounts), and verifies deterministic pause proposals.
// - `meetings.pay_promise.status`, `meetings.pay_promise.facts`, and `meetings.pay_promise.start` (step 2) back the
//   recorder's member-Vy pass over the same published lines and aggregate overdue invoice count (never amounts), with
//   a random subject and counts-only result/audit storage.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  MEETING_FACTS_CONTACTS_MAX,
  PAY_PROMISE_LINES_MAX,
  PAY_PROMISE_PARTIES_MAX,
  PAY_PROMISE_PAUSE_MAX_DAYS,
  RESULT_DECISIONS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  detectPayPromise,
  hasPositiveDecimalAmount,
  zMeetingRef,
  zPayPromiseCheckOutput,
  zPayPromiseFacts,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  type PartyInvoiceSummaryOutput,
  type PayPromiseCheckOutput,
  type PayPromiseFacts,
  type PayPromiseLineInput,
  type PayPromiseParty,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { dayAfter, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode } from './transcript.ts';

export const PAY_PROMISE_FEATURE = 'meetings.pay_promise';
export const PAY_PROMISE_START_LOCK_PREFIX = 'meetings.pay_promise.start';

interface KeptPartyRow {
  kept_id: string;
  kept_name: string;
}

const ITEMS_READ_MAX = 300;
const LINKED_PARTIES_SCAN_MAX = 60;
const COLLECTION_DEGRADE_CODES = new Set<string>([
  'PARTY_NOT_FOUND',
  'NOT_FOUND',
  SIGNAL_PARTIAL_VIEW_CODE,
  'FORBIDDEN',
  'MODULE_OFF',
]);
const EMPTY = (meetingId: string): PayPromiseCheckOutput => ({ meetingId, parties: [], proposal: null });

/** Require a direct authenticated user actor, rejecting system/agent actors, blank userId, and delegated MCP grants. */
export function requireDirectPayPromiseUser(actor: QueryContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  const userId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  if (userId === '') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  return userId;
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.pay_promise.start` calls per (org, meeting). */
export function payPromiseStartLockKey(orgId: string, meetingId: string): string {
  return `${PAY_PROMISE_START_LOCK_PREFIX}:${orgId.trim().toLowerCase()}:${meetingId.trim().toLowerCase()}`;
}

async function lockPayPromiseStart(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<void> {
  const key = payPromiseStartLockKey(orgId, meetingId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Maps a non-null `vyReason(ctx)` refusal to the pay-promise DomainError code and HTTP status (fail closed). */
export function assertPayPromiseVyAllowed(reason: 'off' | 'forbidden' | 'paused' | 'budget' | null): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
}

function safeMeetingDay(startedAt: unknown, createdAt: unknown, fallbackNow: Date): string {
  for (const raw of [startedAt, createdAt]) {
    const candidate = raw instanceof Date ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : null;
    if (candidate && Number.isFinite(candidate.getTime())) {
      try {
        return vnDay(candidate);
      } catch {
        // Fall through to next timestamp candidate.
      }
    }
  }
  return vnDay(fallbackNow);
}

function safeNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

async function requireRecorder(trx: QueryContext['trx'], orgId: string, meetingId: string, userId: string, now: Date) {
  const meeting = await openMeeting(trx, orgId, meetingId, now);
  if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check payment promises for this meeting');
  }
  return meeting;
}

async function loadPublishedPayPromiseLines(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<{ meetingDay: string; language: 'vi' | 'en'; lines: PayPromiseLineInput[] } | null> {
  const meetingRow = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['started_at', 'created_at', 'language'])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meetingRow) return null;

  const publishedResult = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select('decisions')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();

  const publishedItems = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'title', 'when_drafted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .where('status', 'in', ['suggested', 'accepted'])
    .where(sql<boolean>`pg_catalog.btrim(title) <> ''`)
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(ITEMS_READ_MAX)
    .execute();

  const lines: PayPromiseLineInput[] = [];
  const decisions = publishedResult && Array.isArray(publishedResult.decisions) ? publishedResult.decisions : [];
  const decisionScanLimit = Math.min(decisions.length, RESULT_DECISIONS_MAX);
  for (let i = 0; i < decisionScanLimit; i += 1) {
    const entry = decisions[i];
    if (typeof entry !== 'string') continue;
    const text = stripUnsafeUnicode(entry);
    if (text === '') continue;
    lines.push({ sourceKind: 'decision', sourceIndex: i, itemId: null, text });
  }
  for (const item of publishedItems) {
    const text = stripUnsafeUnicode(item.title);
    if (text === '') continue;
    const whenDrafted = typeof item.when_drafted === 'string' ? stripUnsafeUnicode(item.when_drafted) : item.when_drafted;
    lines.push({
      sourceKind: 'action_item',
      sourceIndex: null,
      itemId: item.id,
      text,
      whenDrafted,
    });
  }

  return {
    meetingDay: safeMeetingDay(meetingRow.started_at, meetingRow.created_at, now),
    language: meetingRow.language === 'en' ? 'en' : 'vi',
    lines,
  };
}

async function loadLinkedOverdueParties(
  ctx: QueryContext,
  meetingId: string,
): Promise<{ parties: PayPromiseParty[]; overdueInvoiceCount: number }> {
  const { rows: resolvedRows } = await sql<KeptPartyRow>`
    SELECT
      k.id AS kept_id,
      k.name AS kept_name
    FROM ludy_meetings.meeting_link ml
    JOIN ludy_kernel.party a
      ON a.org_id = ml.org_id AND a.id = ml.party_id
    JOIN ludy_kernel.party k
      ON k.org_id = a.org_id AND k.id = COALESCE(a.duplicate_of, a.id)
    WHERE ml.org_id = ${ctx.orgId}::uuid
      AND ml.meeting_id = ${meetingId}::uuid
      AND ml.party_id IS NOT NULL
      AND a.erased_at IS NULL
      AND k.erased_at IS NULL
      AND k.duplicate_of IS NULL
      AND pg_catalog.btrim(k.name) <> ''
    GROUP BY k.id, k.name
    ORDER BY MIN(ml.created_at), MIN(ml.id::text)
    LIMIT ${LINKED_PARTIES_SCAN_MAX}
  `.execute(ctx.trx);

  const keptList: Array<{ partyId: string; name: string }> = [];
  const seenPartyIds = new Set<string>();
  for (const r of resolvedRows) {
    const partyId = r.kept_id.trim();
    const partyKey = partyId.toLowerCase();
    if (partyKey === '' || seenPartyIds.has(partyKey)) continue;
    const name = stripUnsafeUnicode(r.kept_name);
    if (name === '') continue;
    seenPartyIds.add(partyKey);
    keptList.push({ partyId, name });
  }
  if (keptList.length === 0) return { parties: [], overdueInvoiceCount: 0 };

  const overdueParties: Array<{ partyId: string; name: string }> = [];
  let overdueInvoiceCount = 0;
  for (
    let offset = 0;
    offset < keptList.length && overdueParties.length < PAY_PROMISE_PARTIES_MAX;
    offset += MEETING_FACTS_CONTACTS_MAX
  ) {
    const chunkParties = keptList.slice(offset, offset + MEETING_FACTS_CONTACTS_MAX);
    let summaryRes;
    try {
      summaryRes = await ctx.query<PartyInvoiceSummaryOutput>('finance.party.invoice_summary', {
        partyIds: chunkParties.map((p) => p.partyId),
      });
    } catch (error) {
      if (
        error instanceof DomainError &&
        (error.code === SIGNAL_PARTIAL_VIEW_CODE || error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF')
      ) {
        return { parties: [], overdueInvoiceCount: 0 };
      }
      throw error;
    }
    if (summaryRes.status !== 'ok') return { parties: [], overdueInvoiceCount: 0 };
    const overdueOpenCountByParty = new Map<string, number>();
    for (const item of summaryRes.value.items) {
      if (hasPositiveDecimalAmount(item.overdueAmount)) {
        const key = item.partyId.trim().toLowerCase();
        if (key !== '') {
          overdueOpenCountByParty.set(key, safeNonNegativeInt(item.openCount));
        }
      }
    }
    for (const party of chunkParties) {
      const openCount = overdueOpenCountByParty.get(party.partyId.toLowerCase());
      if (openCount === undefined) continue;
      overdueParties.push(party);
      const nextCount = overdueInvoiceCount + openCount;
      overdueInvoiceCount = Number.isSafeInteger(nextCount) ? nextCount : Number.MAX_SAFE_INTEGER;
      if (overdueParties.length >= PAY_PROMISE_PARTIES_MAX) break;
    }
  }

  const boundedOverdueParties = overdueParties.slice(0, PAY_PROMISE_PARTIES_MAX);
  if (boundedOverdueParties.length === 0) return { parties: [], overdueInvoiceCount: 0 };

  // Run sequentially on the shared ctx.trx transaction client (never Promise.all on a single pg client).
  const pausedByParty = new Map<string, string | null>();
  for (const party of boundedOverdueParties) {
    const partyKey = party.partyId.toLowerCase();
    let pausedUntil: string | null = null;
    try {
      const colRes = await ctx.query<{ partyId: string; pausedUntil: string | null }>('finance.customer_collection.get', {
        partyId: party.partyId,
      });
      if (colRes.status === 'ok') {
        const returnedKey = typeof colRes.value.partyId === 'string' && colRes.value.partyId.trim() !== '' ? colRes.value.partyId.trim().toLowerCase() : partyKey;
        if (returnedKey === partyKey) {
          pausedUntil = colRes.value.pausedUntil ?? null;
        }
      }
    } catch (error) {
      if (!(error instanceof DomainError && COLLECTION_DEGRADE_CODES.has(error.code))) {
        throw error;
      }
    }
    pausedByParty.set(partyKey, pausedUntil);
  }

  const parties: PayPromiseParty[] = boundedOverdueParties.map((party) => ({
    partyId: party.partyId,
    name: party.name,
    pausedUntil: pausedByParty.get(party.partyId.toLowerCase()) ?? null,
  }));

  return { parties, overdueInvoiceCount };
}

export const payPromiseCheck = defineQuery({
  name: 'meetings.pay_promise.check',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<PayPromiseCheckOutput> => {
    const userId = requireDirectPayPromiseUser(ctx.actor);
    const now = clockNow(ctx);
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId, now);

    const loaded = await loadPublishedPayPromiseLines(ctx.trx, ctx.orgId, input.meetingId, now);
    if (!loaded || loaded.lines.length === 0) return EMPTY(input.meetingId);

    const { parties } = await loadLinkedOverdueParties(ctx, input.meetingId);
    if (parties.length === 0) return EMPTY(input.meetingId);

    const proposal = detectPayPromise(loaded.lines, {
      meetingDay: loaded.meetingDay,
      today: vnDay(now),
      maxDay: dayAfter(now, PAY_PROMISE_PAUSE_MAX_DAYS),
    });

    return zPayPromiseCheckOutput.parse({ meetingId: input.meetingId, parties, proposal });
  },
});

export const payPromiseStatus = defineQuery({
  name: 'meetings.pay_promise.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = requireDirectPayPromiseUser(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const reason = !isSummaryEnabled()
      ? ('off' as const)
      : meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()
        ? ('not_recorder' as const)
        : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

export const payPromiseFacts = defineQuery({
  name: 'meetings.pay_promise.facts',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<PayPromiseFacts> => {
    const userId = requireDirectPayPromiseUser(ctx.actor);
    const now = clockNow(ctx);
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId, now);

    const today = vnDay(now);
    const maxDay = dayAfter(now, PAY_PROMISE_PAUSE_MAX_DAYS);

    const loaded = await loadPublishedPayPromiseLines(ctx.trx, ctx.orgId, input.meetingId, now);
    if (!loaded || loaded.lines.length === 0) {
      return zPayPromiseFacts.parse({
        meetingDay: loaded?.meetingDay ?? today,
        today,
        maxDay,
        language: loaded?.language ?? 'vi',
        overdueInvoiceCount: 0,
        lines: [],
        parties: [],
      });
    }

    const { parties, overdueInvoiceCount } = await loadLinkedOverdueParties(ctx, input.meetingId);
    if (parties.length === 0 || overdueInvoiceCount <= 0) {
      return zPayPromiseFacts.parse({
        meetingDay: loaded.meetingDay,
        today,
        maxDay,
        language: loaded.language,
        overdueInvoiceCount: 0,
        lines: [],
        parties: [],
      });
    }

    return zPayPromiseFacts.parse({
      meetingDay: loaded.meetingDay,
      today,
      maxDay,
      language: loaded.language,
      overdueInvoiceCount,
      lines: loaded.lines.slice(0, PAY_PROMISE_LINES_MAX).map((l) => ({
        sourceKind: l.sourceKind,
        sourceIndex: l.sourceIndex,
        itemId: l.itemId,
        text: l.text,
        ...(l.whenDrafted !== undefined ? { whenDrafted: l.whenDrafted } : {}),
      })),
      parties,
    });
  },
});

export const payPromiseStart = defineCommand({
  name: 'meetings.pay_promise.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = requireDirectPayPromiseUser(ctx.actor);
    const now = clockNow(ctx);
    // Pre-gate deployment switch, meeting/recorder access, and Vy availability before taking the advisory lock.
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId, now);
    assertPayPromiseVyAllowed(await vyReason(ctx));

    await lockPayPromiseStart(ctx.trx, ctx.orgId, input.meetingId);

    // Re-verify under the advisory lock that the meeting still exists, has unexpired text retention, belongs to the caller, and Vy is still allowed.
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId, clockNow(ctx));
    assertPayPromiseVyAllowed(await vyReason(ctx));

    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: PAY_PROMISE_FEATURE,
      subjectType: PAY_PROMISE_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const payPromiseCommands = [payPromiseStart];
export const payPromiseQueries = [payPromiseCheck, payPromiseStatus, payPromiseFacts];
