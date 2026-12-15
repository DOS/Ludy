// SPDX-License-Identifier: AGPL-3.0-only
// The published minutes of the meetings linked to one deal, for the sales coworker's quote lines (#5889, plan docs/plan/crm-quotes.md section 7). The CRM module does not read the meetings tables: the API
// asks this query, as the caller, after crm.quote.suggest_source and only while the org's switch for AI on customers' words is on.
//
// meetings.deal.minutes_excerpt   the newest meetings linked to the deal (at most DEAL_MINUTES_MEETINGS_MAX) that the caller reads (the join runs under the policies of both tables, as meetings.link.by_target
//                                 does, so an attendees-only meeting the caller does not read is not a row; a meeting past its text date or deleted is not one either), and of each only what is PUBLISHED: the summary,
//                                 the decisions and the action item titles, each cut. Never a draft, a private Vy result, a meeting title, a name (an item's owner is not read) or a transcript line. A redacted
//                                 minute comes back with its redaction mark. A sensitive read like meetings.result.get: it leaves an audit row naming the deal, before it reads. Nothing is stored.
import {
  DEAL_MINUTES_DECISIONS_MAX,
  DEAL_MINUTES_ITEMS_MAX,
  DEAL_MINUTES_LINE_CHARS,
  DEAL_MINUTES_MEETINGS_MAX,
  DEAL_MINUTES_SUMMARY_CHARS,
  factsHeldBack,
  holdsContactDetail,
  zDealMinutes,
  zDealMinutesInput,
  type DealMinutes,
} from '@ludy/kernel-contract';
import { sql } from 'kysely';
import { defineQuery } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const cut = (value: string, max: number) => Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, max).join('');

/**
 * The lines of one meeting for the sales coworker: the published summary (cut), the decisions, then the action item titles, each cut. A decision or an item title that holds a contact detail, alone or with its
 * neighbours, is left out: a number or an address broken over two or three of them reads whole once the model puts them together, so the shared guard (`factsHeldBack`, #9110) judges each list over all of it and
 * before the cap (a cap never cuts one in the middle; a left-out line does not take a place). The stored flag keeps an item out in SQL; the rule of today judges the title again (#8989). Pure.
 */
export function dealMinutesLines(source: { summary: string; decisions: unknown; titles: readonly string[] }): DealMinutes['lines'] {
  const lines: DealMinutes['lines'] = [];
  const summary = cut(source.summary, DEAL_MINUTES_SUMMARY_CHARS);
  if (summary !== '') lines.push({ kind: 'summary', text: summary });
  const decisionTexts = Array.isArray(source.decisions) ? (source.decisions as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  // The guard reads the exact form that is sent: the line cut at DEAL_MINUTES_LINE_CHARS (a cut can end right after a domain and make one).
  const sentLine = (text: string): string => cut(text, DEAL_MINUTES_LINE_CHARS);
  const decisionHeld = factsHeldBack(decisionTexts, {}, { shown: sentLine });
  for (const d of decisionTexts.filter((_d, index) => decisionHeld[index] !== true).slice(0, DEAL_MINUTES_DECISIONS_MAX)) {
    const text = cut(d, DEAL_MINUTES_LINE_CHARS);
    if (text !== '') lines.push({ kind: 'decision', text });
  }
  const itemHeld = factsHeldBack(source.titles, {}, { shown: sentLine });
  const outward = source.titles.filter((title, index) => itemHeld[index] !== true && !holdsContactDetail(title));
  for (const title of outward.slice(0, DEAL_MINUTES_ITEMS_MAX)) {
    const text = cut(title, DEAL_MINUTES_LINE_CHARS);
    if (text !== '' && !holdsContactDetail(text)) lines.push({ kind: 'item', text });
  }
  return lines;
}

export const dealMinutesExcerpt = defineQuery({
  name: 'meetings.deal.minutes_excerpt',
  input: zDealMinutesInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<DealMinutes> => {
    userOf(ctx.actor);
    const meetings = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select('m.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.deal_id', '=', input.dealId)
      // A meeting past its text date is gone from its day, not from the nightly job's run (#2579).
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(new Date()))]))
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(DEAL_MINUTES_MEETINGS_MAX)
      .execute();
    if (meetings.length === 0) return zDealMinutes.parse({ lines: [] });
    const ids = meetings.map((m) => m.id);
    // Published rows only, read under the caller's own row security (a published result and item is read by the readers of its meeting).
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .execute();
    const items = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['meeting_id', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      // An item whose title carries a phone number, an email or a link (flag contact_in_title) is not sent to the model, as the org-wide minutes read leaves it out. Not `flags = '[]'`: that would also drop
      // asked_aloud, which says only that the item was said in the meeting.
      .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const lines: DealMinutes['lines'] = [];
    for (const { id } of meetings) {
      const result = results.find((r) => r.meeting_id === id);
      lines.push(...dealMinutesLines({ summary: result ? result.summary : '', decisions: result ? result.decisions : [], titles: items.filter((i) => i.meeting_id === id).map((i) => i.title) }));
    }
    return zDealMinutes.parse({ lines });
  },
});

export const dealMinutesQueries = [dealMinutesExcerpt];
