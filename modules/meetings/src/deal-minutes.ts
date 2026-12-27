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
  holdsContactDetail,
  zDealMinutes,
  zDealMinutesInput,
  type DealMinutes,
} from '@ludy/kernel-contract';
import { sql } from 'kysely';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { vnDay } from './retention.ts';
import { ROLES, clockNow, stripUnsafeUnicode } from './transcript.ts';

const SQL_WS = ' \t\r\n';

/** Per-meeting SQL row cap for published action items so one large meeting cannot cause unbounded reads or starve siblings. */
export const DEAL_MINUTES_ITEMS_FETCH_PER_MEETING = DEAL_MINUTES_ITEMS_MAX * 8;
/** Maximum JSONB decision entries scanned per meeting so pathological arrays stay bounded. */
export const DEAL_MINUTES_DECISIONS_SCAN_MAX = DEAL_MINUTES_DECISIONS_MAX * 8;

/** Require a direct authenticated user actor, rejecting system/agent actors, blank userId, and delegated MCP grants. */
function directUserOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  const userId = typeof actor.userId === 'string' ? actor.userId.trim() : '';
  if (userId === '') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  }
  return userId;
}

/** Strips lone UTF-16 surrogates, C0/C1 controls, BiDi overrides/isolates, and zero-width invisibles, applies NFC, and collapses whitespace. */
export function sanitizeDealMinutesText(value: string): string {
  if (typeof value !== 'string') return '';
  return stripUnsafeUnicode(value).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes and NFC-normalizes text, then slices safely by Unicode code points without exceeding UTF-16 or code-point limits. */
export function cutDealMinutesText(value: string, max: number): string {
  const limit = Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0;
  if (limit === 0) return '';
  const cleaned = sanitizeDealMinutesText(value);
  if (cleaned === '') return '';
  let out = '';
  let count = 0;
  for (const ch of cleaned) {
    if (count >= limit || out.length + ch.length > limit) break;
    out += ch;
    count += 1;
  }
  return out.trim();
}

export interface DealMinutesResultRow {
  meeting_id: string;
  summary: string;
  decisions: unknown;
}

export interface DealMinutesActionItemRow {
  meeting_id: string;
  title: string;
}

/**
 * Guards the exact sequence of deal-minutes lines sent to the model across caps and across meetings (#9110).
 * Pure.
 */
export function guardSentDealLines(lines: DealMinutes['lines']): DealMinutes['lines'] {
  if (lines.length === 0) return [];
  const held = heldInSentSequence(lines.map((line) => line.text));
  return lines.filter((_, index) => held[index] !== true);
}

/**
 * One meeting's outward-safe lines (`summary`, `decision`, `item`), judged alone and across neighbours through
 * `minuteFactsHeldBack` BEFORE applying `DEAL_MINUTES_DECISIONS_MAX` and `DEAL_MINUTES_ITEMS_MAX`, then guarded
 * in their final sent sequence (#9110). Pure.
 */
export function dealMinutesLines(meeting: {
  summary: string;
  decisions: readonly unknown[];
  items: readonly string[];
}): DealMinutes['lines'] {
  const facts: Array<MinuteFact & { kind: 'summary' | 'decision' | 'item' }> = [];

  if (typeof meeting.summary === 'string') {
    const cleaned = sanitizeDealMinutesText(meeting.summary);
    const shown = cutDealMinutesText(cleaned, DEAL_MINUTES_SUMMARY_CHARS);
    if (shown !== '') {
      facts.push({
        kind: 'summary',
        raw: meeting.summary,
        shown,
        alsoHeld: holdsContactDetail(cleaned) || holdsContactDetail(cleaned.normalize('NFKC')),
      });
    }
  }

  const rawDecisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];
  const scanLimit = Math.min(rawDecisions.length, DEAL_MINUTES_DECISIONS_SCAN_MAX);
  for (let i = 0; i < scanLimit; i += 1) {
    const entry = rawDecisions[i];
    if (typeof entry !== 'string') continue;
    const cleaned = sanitizeDealMinutesText(entry);
    const shown = cutDealMinutesText(cleaned, DEAL_MINUTES_LINE_CHARS);
    if (shown === '') continue;
    facts.push({
      kind: 'decision',
      raw: entry,
      shown,
      alsoHeld: holdsContactDetail(cleaned) || holdsContactDetail(cleaned.normalize('NFKC')),
    });
  }

  const rawItems = Array.isArray(meeting.items) ? meeting.items : [];
  for (const title of rawItems) {
    if (typeof title !== 'string') continue;
    const cleaned = sanitizeDealMinutesText(title);
    const shown = cutDealMinutesText(cleaned, DEAL_MINUTES_LINE_CHARS);
    if (shown === '') continue;
    facts.push({
      kind: 'item',
      raw: title,
      shown,
      alsoHeld: holdsContactDetail(cleaned) || holdsContactDetail(cleaned.normalize('NFKC')),
    });
  }

  if (facts.length === 0) return [];
  const held = minuteFactsHeldBack(facts);

  const lines: DealMinutes['lines'] = [];
  let keptDecisions = 0;
  let keptItems = 0;
  for (let i = 0; i < facts.length; i += 1) {
    if (held[i] === true) continue;
    const fact = facts[i] as (typeof facts)[number];
    if (fact.kind === 'decision') {
      if (keptDecisions >= DEAL_MINUTES_DECISIONS_MAX) continue;
      keptDecisions += 1;
    } else if (fact.kind === 'item') {
      if (keptItems >= DEAL_MINUTES_ITEMS_MAX) continue;
      keptItems += 1;
    }
    lines.push({ kind: fact.kind, text: fact.shown });
  }
  return guardSentDealLines(lines);
}

/** Builds outward-safe published deal-minutes excerpt lines with Unicode hygiene, neighbour contact-detail guarding, and filter-before-slice caps. */
export function buildDealMinutesLines(
  meetingIds: readonly string[],
  results: readonly DealMinutesResultRow[],
  items: readonly DealMinutesActionItemRow[],
): DealMinutes['lines'] {
  const resultsByMeeting = new Map<string, DealMinutesResultRow>();
  for (const r of results) {
    const key = r.meeting_id.toLowerCase();
    if (!resultsByMeeting.has(key)) resultsByMeeting.set(key, r);
  }
  const itemsByMeeting = new Map<string, DealMinutesActionItemRow[]>();
  for (const item of items) {
    const key = item.meeting_id.toLowerCase();
    const list = itemsByMeeting.get(key);
    if (list) list.push(item);
    else itemsByMeeting.set(key, [item]);
  }

  const lines: DealMinutes['lines'] = [];
  const seenMeetings = new Set<string>();
  for (const rawId of meetingIds) {
    if (seenMeetings.size >= DEAL_MINUTES_MEETINGS_MAX) break;
    const key = rawId.toLowerCase();
    if (seenMeetings.has(key)) continue;
    seenMeetings.add(key);

    const result = resultsByMeeting.get(key);
    const meetingItems = itemsByMeeting.get(key) ?? [];
    const meetingLines = dealMinutesLines({
      summary: result?.summary ?? '',
      decisions: result && Array.isArray(result.decisions) ? (result.decisions as unknown[]) : [],
      items: meetingItems.map((item) => item.title),
    });
    for (const line of meetingLines) lines.push(line);
  }
  return guardSentDealLines(lines);
}

export const dealMinutesExcerpt = defineQuery({
  name: 'meetings.deal.minutes_excerpt',
  input: zDealMinutesInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'crm.deal', id: input.dealId }),
  handler: async (ctx, input): Promise<DealMinutes> => {
    directUserOf(ctx.actor);
    const todayVn = vnDay(clockNow(ctx));
    const meetings = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select('m.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('m.org_id', '=', ctx.orgId)
      .where('l.deal_id', '=', input.dealId)
      // A meeting past its text date is gone from its day, not from the nightly job's run (#2579).
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', todayVn)]))
      // Require published minutes content (a published result or a non-dismissed, outward-safe published action item)
      // so newer draft or scheduled meetings linked to a deal never starve older published minutes.
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('ludy_meetings.meeting_result as r')
              .select('r.id')
              .whereRef('r.org_id', '=', 'm.org_id')
              .whereRef('r.meeting_id', '=', 'm.id')
              .where('r.stage', '=', 'published'),
          ),
          eb.exists(
            eb
              .selectFrom('ludy_meetings.action_item as ai')
              .select('ai.id')
              .whereRef('ai.org_id', '=', 'm.org_id')
              .whereRef('ai.meeting_id', '=', 'm.id')
              .where('ai.stage', '=', 'published')
              .where('ai.status', '<>', 'dismissed')
              .where(
                sql<boolean>`NOT COALESCE(pg_catalog.jsonb_typeof(ai.flags) = 'array' AND pg_catalog.jsonb_exists(ai.flags, 'contact_in_title'), false)`,
              )
              .where(sql<boolean>`pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''`),
          ),
        ]),
      )
      .groupBy(['m.id', 'm.started_at', 'm.created_at'])
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(DEAL_MINUTES_MEETINGS_MAX)
      .execute();
    if (meetings.length === 0) return zDealMinutes.parse({ lines: [] });
    const ids = [...new Set(meetings.map((m) => m.id))];
    // Published rows only, read under the caller's own row security (a published result and item is read by the readers of its meeting).
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .orderBy('meeting_id')
      .orderBy('id')
      .limit(ids.length)
      .execute();
    const items = (
      await sql<DealMinutesActionItemRow>`
        SELECT m_ids.meeting_id, a.title
        FROM pg_catalog.unnest(${sql.val(ids)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
        CROSS JOIN LATERAL (
          SELECT ai.title, ai.transcript_seconds, ai.created_at, ai.id
          FROM ludy_meetings.action_item ai
          WHERE ai.org_id = ${ctx.orgId}::uuid
            AND ai.stage = 'published'
            AND ai.status <> 'dismissed'
            AND ai.meeting_id = m_ids.meeting_id
            -- An item whose title carries a phone number, an email or a link (flag contact_in_title) is not sent to the model, as the org-wide minutes read leaves it out.
            -- Guard flags with jsonb_typeof = 'array' so NULL or non-array JSONB never mis-filters, while preserving unrelated flags like asked_aloud.
            AND NOT COALESCE(pg_catalog.jsonb_typeof(ai.flags) = 'array' AND pg_catalog.jsonb_exists(ai.flags, 'contact_in_title'), false)
            AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
          ORDER BY ai.transcript_seconds ASC NULLS LAST, ai.created_at ASC, ai.id ASC
          LIMIT ${DEAL_MINUTES_ITEMS_FETCH_PER_MEETING}
        ) AS a
        ORDER BY m_ids.ord, a.transcript_seconds ASC NULLS LAST, a.created_at ASC, a.id ASC
      `.execute(ctx.trx)
    ).rows;
    const lines = buildDealMinutesLines(ids, results, items);
    return zDealMinutes.parse({ lines });
  },
});

export const dealMinutesQueries = [dealMinutesExcerpt];
