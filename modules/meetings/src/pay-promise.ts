// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic promise-to-pay pause proposal (#6098 step 1): reads ONLY the published decisions and published action items
// of a meeting recorded by the caller, joins linked customer parties with overdue invoices via finance.party.invoice_summary
// (chunked by MEETING_FACTS_CONTACTS_MAX, never reading or returning amounts), and returns at most one verified pause date
// within Finance's pause bound together with the party's current pausedUntil state (finance.customer_collection.get).
import { sql } from 'kysely';
import {
  MEETING_FACTS_CONTACTS_MAX,
  PAY_PROMISE_PARTIES_MAX,
  PAY_PROMISE_PAUSE_MAX_DAYS,
  SIGNAL_PARTIAL_VIEW_CODE,
  detectPayPromise,
  hasPositiveDecimalAmount,
  zMeetingRef,
  zPayPromiseCheckOutput,
  type PartyInvoiceSummaryOutput,
  type PayPromiseCheckOutput,
  type PayPromiseLineInput,
  type PayPromiseParty,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

interface KeptPartyRow {
  link_party_id: string;
  kept_id: string;
  kept_name: string;
}

const DAY_MS = 86_400_000;
const EMPTY = (meetingId: string): PayPromiseCheckOutput => ({ meetingId, parties: [], proposal: null });

export const payPromiseCheck = defineQuery({
  name: 'meetings.pay_promise.check',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<PayPromiseCheckOutput> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can check payment promises for this meeting');
    }

    const meetingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('started_at')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meetingRow) return EMPTY(input.meetingId);

    const publishedResult = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('decisions')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .executeTakeFirst();

    const publishedItems = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'when_drafted'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .where('status', 'in', ['suggested', 'accepted'])
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .execute();

    const lines: PayPromiseLineInput[] = [];
    const decisions = publishedResult && Array.isArray(publishedResult.decisions) ? publishedResult.decisions : [];
    for (let i = 0; i < decisions.length; i += 1) {
      const entry = decisions[i];
      if (typeof entry === 'string') {
        lines.push({ sourceKind: 'decision', sourceIndex: i, itemId: null, text: entry });
      }
    }
    for (const item of publishedItems) {
      lines.push({
        sourceKind: 'action_item',
        sourceIndex: null,
        itemId: item.id,
        text: item.title,
        whenDrafted: item.when_drafted,
      });
    }
    if (lines.length === 0) return EMPTY(input.meetingId);

    const now = new Date();
    const proposal = detectPayPromise(lines, {
      meetingDay: vnDay(meetingRow.started_at ?? now),
      today: vnDay(now),
      maxDay: new Date(now.getTime() + PAY_PROMISE_PAUSE_MAX_DAYS * DAY_MS).toISOString().slice(0, 10),
    });
    if (proposal === null) return EMPTY(input.meetingId);

    const linkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select('party_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('party_id', 'is not', null)
      .orderBy('created_at')
      .orderBy('id')
      .limit(PAY_PROMISE_PARTIES_MAX)
      .execute();

    const rawPartyIds = linkRows.flatMap((r) => (r.party_id !== null ? [r.party_id] : []));
    if (rawPartyIds.length === 0) return EMPTY(input.meetingId);

    const { rows: resolvedRows } = await sql<KeptPartyRow>`
      SELECT
        a.id AS link_party_id,
        k.id AS kept_id,
        k.name AS kept_name
      FROM ludy_kernel.party a
      JOIN ludy_kernel.party k
        ON k.org_id = a.org_id AND k.id = COALESCE(a.duplicate_of, a.id)
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.id = ANY(${rawPartyIds}::uuid[])
    `.execute(ctx.trx);

    const byLinkId = new Map(resolvedRows.map((r) => [r.link_party_id, r]));
    const keptList: Array<{ partyId: string; name: string }> = [];
    const seenKept = new Set<string>();
    for (const rawId of rawPartyIds) {
      const row = byLinkId.get(rawId);
      if (!row || seenKept.has(row.kept_id)) continue;
      seenKept.add(row.kept_id);
      keptList.push({ partyId: row.kept_id, name: row.kept_name });
    }
    if (keptList.length === 0) return EMPTY(input.meetingId);

    const overdueSet = new Set<string>();
    for (let offset = 0; offset < keptList.length; offset += MEETING_FACTS_CONTACTS_MAX) {
      const chunk = keptList.slice(offset, offset + MEETING_FACTS_CONTACTS_MAX).map((p) => p.partyId);
      let summaryRes;
      try {
        summaryRes = await ctx.query<PartyInvoiceSummaryOutput>('finance.party.invoice_summary', {
          partyIds: chunk,
        });
      } catch (error) {
        if (error instanceof DomainError && (error.code === SIGNAL_PARTIAL_VIEW_CODE || error.code === 'FORBIDDEN')) {
          return EMPTY(input.meetingId);
        }
        throw error;
      }
      if (summaryRes.status !== 'ok') return EMPTY(input.meetingId);
      for (const item of summaryRes.value.items) {
        if (hasPositiveDecimalAmount(item.overdueAmount)) {
          overdueSet.add(item.partyId);
        }
      }
    }

    const overdueParties = keptList.filter((p) => overdueSet.has(p.partyId));
    if (overdueParties.length === 0) return EMPTY(input.meetingId);

    const parties: PayPromiseParty[] = [];
    for (const party of overdueParties) {
      let pausedUntil: string | null = null;
      try {
        const colRes = await ctx.query<{ partyId: string; pausedUntil: string | null }>('finance.customer_collection.get', {
          partyId: party.partyId,
        });
        if (colRes.status === 'ok') {
          pausedUntil = colRes.value.pausedUntil;
        }
      } catch (error) {
        if (!(error instanceof DomainError && (error.code === 'PARTY_NOT_FOUND' || error.code === 'FORBIDDEN'))) {
          throw error;
        }
      }
      parties.push({ partyId: party.partyId, name: party.name, pausedUntil });
    }

    return zPayPromiseCheckOutput.parse({ meetingId: input.meetingId, parties, proposal });
  },
});

export const payPromiseQueries = [payPromiseCheck];
