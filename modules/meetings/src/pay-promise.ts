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
import { vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const PAY_PROMISE_FEATURE = 'meetings.pay_promise';

interface KeptPartyRow {
  kept_id: string;
  kept_name: string;
}

const DAY_MS = 86_400_000;
const ITEMS_READ_MAX = 300;
const LINKED_PARTIES_SCAN_MAX = 60;
const COLLECTION_GET_CONCURRENCY = 5;
const EMPTY = (meetingId: string): PayPromiseCheckOutput => ({ meetingId, parties: [], proposal: null });

async function requireRecorder(trx: QueryContext['trx'], orgId: string, meetingId: string, userId: string) {
  const meeting = await openMeeting(trx, orgId, meetingId);
  if (meeting.recorder_user_id !== userId) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check payment promises for this meeting');
  }
  return meeting;
}

async function loadPublishedPayPromiseLines(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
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
    if (typeof entry === 'string' && entry.trim() !== '') {
      lines.push({ sourceKind: 'decision', sourceIndex: i, itemId: null, text: entry });
    }
  }
  for (const item of publishedItems) {
    if (item.title.trim() === '') continue;
    lines.push({
      sourceKind: 'action_item',
      sourceIndex: null,
      itemId: item.id,
      text: item.title,
      whenDrafted: item.when_drafted,
    });
  }

  return {
    meetingDay: vnDay(meetingRow.started_at ?? meetingRow.created_at),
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

  const keptList = resolvedRows
    .map((r) => ({ partyId: r.kept_id, name: r.kept_name.trim() }))
    .filter((p) => p.name !== '');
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
        overdueOpenCountByParty.set(item.partyId, item.openCount);
      }
    }
    for (const party of chunkParties) {
      const openCount = overdueOpenCountByParty.get(party.partyId);
      if (openCount === undefined) continue;
      overdueParties.push(party);
      overdueInvoiceCount += openCount;
      if (overdueParties.length >= PAY_PROMISE_PARTIES_MAX) break;
    }
  }

  const boundedOverdueParties = overdueParties.slice(0, PAY_PROMISE_PARTIES_MAX);
  if (boundedOverdueParties.length === 0) return { parties: [], overdueInvoiceCount: 0 };

  const pausedByParty = new Map<string, string | null>();
  for (let offset = 0; offset < boundedOverdueParties.length; offset += COLLECTION_GET_CONCURRENCY) {
    const batch = boundedOverdueParties.slice(offset, offset + COLLECTION_GET_CONCURRENCY);
    const settled = await Promise.all(
      batch.map(async (party) => {
        try {
          const colRes = await ctx.query<{ partyId: string; pausedUntil: string | null }>('finance.customer_collection.get', {
            partyId: party.partyId,
          });
          return [party.partyId, colRes.status === 'ok' ? colRes.value.pausedUntil : null] as const;
        } catch (error) {
          if (
            error instanceof DomainError &&
            (error.code === 'PARTY_NOT_FOUND' || error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF')
          ) {
            return [party.partyId, null] as const;
          }
          throw error;
        }
      }),
    );
    for (const [partyId, pausedUntil] of settled) {
      pausedByParty.set(partyId, pausedUntil);
    }
  }

  const parties: PayPromiseParty[] = boundedOverdueParties.map((party) => ({
    partyId: party.partyId,
    name: party.name,
    pausedUntil: pausedByParty.get(party.partyId) ?? null,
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
    const userId = userOf(ctx.actor);
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);

    const loaded = await loadPublishedPayPromiseLines(ctx.trx, ctx.orgId, input.meetingId);
    if (!loaded || loaded.lines.length === 0) return EMPTY(input.meetingId);

    const now = new Date();
    const proposal = detectPayPromise(loaded.lines, {
      meetingDay: loaded.meetingDay,
      today: vnDay(now),
      maxDay: vnDay(new Date(now.getTime() + PAY_PROMISE_PAUSE_MAX_DAYS * DAY_MS)),
    });

    const { parties } = await loadLinkedOverdueParties(ctx, input.meetingId);
    if (parties.length === 0) return EMPTY(input.meetingId);

    return zPayPromiseCheckOutput.parse({ meetingId: input.meetingId, parties, proposal });
  },
});

export const payPromiseStatus = defineQuery({
  name: 'meetings.pay_promise.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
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
    const userId = userOf(ctx.actor);
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);

    const now = new Date();
    const today = vnDay(now);
    const maxDay = vnDay(new Date(now.getTime() + PAY_PROMISE_PAUSE_MAX_DAYS * DAY_MS));

    const loaded = await loadPublishedPayPromiseLines(ctx.trx, ctx.orgId, input.meetingId);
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
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    await requireRecorder(ctx.trx, ctx.orgId, input.meetingId, userId);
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
