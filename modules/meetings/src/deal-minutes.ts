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
  heldInSentSequence,
  zDealMinutes,
  zDealMinutesInput,
  type DealMinutes,
} from '@ludy/kernel-contract';
import { sql } from 'kysely';
import { defineQuery } from '@ludy/kernel-runtime';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const cut = (value: string, max: number) => Array.from(value.replace(/\s+/gu, ' ').trim()).slice(0, max).join('');

type DealMinutesLine = DealMinutes['lines'][number];

/**
 * The lines of one meeting for the model: its summary, its decisions (at most DEAL_MINUTES_DECISIONS_MAX) and its action item titles (at most DEAL_MINUTES_ITEMS_MAX), each cut. A line that holds a
 * contact detail, or holds one together with its neighbours (a number or an address broken over two or three lines, #9110), is left out, and before the cap so a left-out item does not take a place.
 * The stored flag keeps an item out in SQL; the rule of today judges the title again (#8989). Pure.
 */
export function dealMinutesLines(meeting: { summary: string; decisions: readonly unknown[]; items: readonly string[] }): DealMinutesLine[] {
  const facts: Array<MinuteFact & { kind: DealMinutesLine['kind'] }> = [];
  const summary = cut(meeting.summary, DEAL_MINUTES_SUMMARY_CHARS);
  if (summary !== '') facts.push({ kind: 'summary', raw: meeting.summary, shown: summary });
  // Every decision is read, so that the held-set sees the one after the last that is kept (a number is never cut in the middle by the cap); the cap is applied to the ones that are kept.
  for (const d of meeting.decisions.filter((d): d is string => typeof d === 'string')) {
    const shown = cut(d, DEAL_MINUTES_LINE_CHARS);
    if (shown !== '') facts.push({ kind: 'decision', raw: d, shown });
  }
  for (const title of meeting.items) {
    const shown = cut(title, DEAL_MINUTES_LINE_CHARS);
    if (shown !== '') facts.push({ kind: 'item', raw: title, shown });
  }
  const held = minuteFactsHeldBack(facts);
  const lines: DealMinutesLine[] = [];
  let decisions = 0;
  let items = 0;
  facts.forEach((fact, index) => {
    if (held[index]) return;
    if (fact.kind === 'decision') {
      if (decisions >= DEAL_MINUTES_DECISIONS_MAX) return;
      decisions += 1;
    }
    if (fact.kind === 'item') {
      if (items >= DEAL_MINUTES_ITEMS_MAX) return;
      items += 1;
    }
    lines.push({ kind: fact.kind, text: fact.shown });
  });
  // The caps have made the last decision and the first item neighbours that were never compared: the lines that are SENT are judged again (the sent form of each line is its text).
  return guardSentDealLines(lines);
}

/**
 * The lines of the deal's meetings, in the order the model reads them (after the caps, meeting after meeting), without any that holds a contact detail alone or with its neighbours: the check is made over the
 * whole sequence that is sent, so a number split between the last line of one meeting and the first of the next is held too (#9110). Pure.
 */
export function guardSentDealLines(lines: readonly DealMinutesLine[]): DealMinutesLine[] {
  const held = heldInSentSequence(lines.map((line) => line.text));
  return lines.filter((_line, index) => held[index] !== true);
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
      lines.push(
        ...dealMinutesLines({
          summary: result ? result.summary : '',
          decisions: result && Array.isArray(result.decisions) ? (result.decisions as unknown[]) : [],
          items: items.filter((i) => i.meeting_id === id).map((i) => i.title),
        }),
      );
    }
    return zDealMinutes.parse({ lines: guardSentDealLines(lines) });
  },
});

export const dealMinutesQueries = [dealMinutesExcerpt];
