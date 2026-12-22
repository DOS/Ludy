// SPDX-License-Identifier: AGPL-3.0-only
// "Khách nói gì tháng này", the module's side (#9050, plan docs/plan/meetings.md). The caller's own Vy rolls up what customers keep raising across the customer meetings the caller reads. It reads no private Vy result
// row and writes nothing of its own: the facts are read by code in the caller's own transaction, and the start of a roll-up is the member's own click.
//
// meetings.customer_voice.facts   the meetings the caller reads (row security: a meeting the caller does not read is not there; a meeting past its text date is gone) that started in the last 30 Vietnam calendar days,
//                                 are linked to a customer (a party) or a deal, and have a PUBLISHED result (never a draft). Each with its published decisions, summary lines and action item titles (at most 12), and the
//                                 tracked words (the org's keyword trackers) that those sentences hold, counted by code. Newest meeting first, at most 40 meetings, and the answer says when it cut. Nothing is stored; with no
//                                 customer meeting the answer says `empty`. No transcript is read.
// meetings.customer_voice.status  whether Vy may roll up now (the same switches as asking across meetings). The code-only list works with AI off, so the card shows either way and this answer only says which one it gets.
// meetings.customer_voice.start   starts the member's own Vy run for one roll-up (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks of its themes and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meeting-customer-voice.ts).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  CUSTOMER_VOICE_DAYS,
  CUSTOMER_VOICE_FACTS_PER_MEETING_MAX,
  CUSTOMER_VOICE_MEETINGS_MAX,
  ITEMS_PER_MEETING_MAX,
  customerVoiceFlat,
  holdsContactDetail,
  zAskStarted,
  zBriefEmpty,
  zCustomerVoiceFacts,
  zCustomerVoiceStatus,
  type CustomerVoiceFacts,
  type CustomerVoiceHit,
  type CustomerVoiceMeeting,
  type CustomerVoiceStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { dayAfter, vnDay, vnDayStart } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { countNeedle, lineWords, needleOf, type Needle } from './tracker-count.ts';
import { ROLES, clockNow, stripUnsafeUnicode, userOf } from './transcript.ts';

export const CUSTOMER_VOICE_FEATURE = 'meetings.customer_voice';
export const CUSTOMER_VOICE_START_LOCK_PREFIX = 'meetings.customer_voice.start';
export const CUSTOMER_VOICE_DECISIONS_SCAN_MAX = 500;

// Candidate customer meetings are scanned in keyset-paginated batches so published rows with blank/headings-only
// summaries and no usable action items do not starve the 40-meeting cap or falsely flip `cut`.
const MEETING_BATCH_SIZE = CUSTOMER_VOICE_MEETINGS_MAX + 1;
const MAX_MEETING_BATCHES = 20;
const TERMS_MAX = 20;
const SQL_WS = ' \t\r\n';
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so downstream vnDay never overflows.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
// Strip variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), invisible Hangul/Mongolian/Braille fillers,
// and Mongolian free variation selectors (U+180B..U+180D kept outside [...] for lint) in addition to stripUnsafeUnicode.
const EXTRA_INVISIBLE_RE = /(?:[\u115f\u1160\u180e\u180f\u2800\u3164\uffa0]|[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\u180b|\u180c|\u180d)+/gu;

/** Strips lone surrogates, controls, BiDi/zero-width invisibles, tags, variation selectors, and invisible fillers, then composes NFC and trims. */
export function cleanCustomerVoiceText(raw: string): string {
  return stripUnsafeUnicode(raw).replace(EXTRA_INVISIBLE_RE, '').normalize('NFC').trim();
}

/** Formats a DB timestamp as ISO 8601 without throwing RangeError on invalid/NaN or out-of-range values. */
export function safeCustomerVoiceIsoTimestamp(raw: unknown): string {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? raw.toISOString() : '';
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed.toISOString() : '';
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed.toISOString() : '';
  }
  return '';
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.customer_voice.start` calls per (org, user). */
export function customerVoiceStartLockKey(orgId: string, userId: string): string {
  return `${CUSTOMER_VOICE_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
}

async function lockCustomerVoiceStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = customerVoiceStartLockKey(orgId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

// One sentence of a published summary: a heading line ("## Tóm tắt") is no sentence, and the markers in front of a line (a bullet, a dash, a quote mark, a list number, several of them: "- 1. foo") are taken off, a line with nothing
// left is dropped. Anchored, and the loop is bounded.
const LEADING_MARKS = /^(?:[\s\p{Pd}\u2022\u00b7*>]+|\d{1,2}[.)]\s+)/u;
const HEADING_LINE = /^\s*#{1,6}(?:\s|$)/u;
export function summarySentences(summary: string): string[] {
  return summary
    .split(/\r?\n+/u)
    .map((line) => cleanCustomerVoiceText(line))
    .filter((line) => line !== '' && !HEADING_LINE.test(line))
    .map((line) => {
      let text = line;
      for (let pass = 0; pass < 4; pass += 1) {
        const next = text.replace(LEADING_MARKS, '');
        if (next === text) break;
        text = next;
      }
      return text.trim();
    })
    .filter((line) => line !== '');
}

export function asStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const limit = Math.min(value.length, CUSTOMER_VOICE_DECISIONS_SCAN_MAX);
  const out: string[] = [];
  for (let i = 0; i < limit; i += 1) {
    const entry = value[i];
    if (typeof entry !== 'string') continue;
    const cleaned = cleanCustomerVoiceText(entry);
    if (cleaned !== '') out.push(cleaned);
  }
  return out;
}

export const customerVoiceFacts = defineQuery({
  name: 'meetings.customer_voice.facts',
  input: zBriefEmpty,
  access: ROLES,
  sensitive: true,
  handler: async (ctx): Promise<CustomerVoiceFacts> => {
    userOf(ctx.actor);
    // The window is Vietnam calendar days, as the digest's is: "30 days" is today and the 29 days before it, from the start of that day.
    const now = clockNow(ctx);
    const since = new Date(vnDayStart(dayAfter(now, -(CUSTOMER_VOICE_DAYS - 1))));
    const todayVn = vnDay(now);
    const out: CustomerVoiceMeeting[] = [];
    let cut = false;
    let tracked: Array<{ term: string; target: Needle }> | null = null;
    let cursor: { heldAtRaw: string; id: string } | null = null;
    let exhausted = false;

    for (let page = 0; page < MAX_MEETING_BATCHES; page += 1) {
      // The meetings the caller reads (row security on meeting and meeting_result), not yet past their text date, linked to a non-erased customer party (direct or canonical merged) or a deal,
      // with a published result, newest first using coalesce(started_at, created_at) and m.id desc. Keyset-paginated so empty published rows never starve the 40-meeting cap or falsely flip `cut`.
      let query = ctx.trx
        .selectFrom('ludy_meetings.meeting as m')
        .innerJoin('ludy_meetings.meeting_result as r', (join) =>
          join
            .onRef('r.org_id', '=', 'm.org_id')
            .onRef('r.meeting_id', '=', 'm.id')
            .on('r.stage', '=', 'published'),
        )
        .select([
          'm.id',
          'm.title',
          'r.summary',
          'r.decisions',
          sql<Date | string>`coalesce(m.started_at, m.created_at)`.as('held_at'),
          sql<string>`coalesce(m.started_at, m.created_at)::text`.as('held_at_raw'),
        ])
        .where('m.org_id', '=', ctx.orgId)
        .where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${since}`)
        .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', todayVn)]))
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_meetings.meeting_link as l')
              .select('l.id')
              .whereRef('l.org_id', '=', 'm.org_id')
              .whereRef('l.meeting_id', '=', 'm.id')
              .where((eb2) =>
                eb2.or([
                  eb2('l.deal_id', 'is not', null),
                  eb2.and([
                    eb2('l.party_id', 'is not', null),
                    eb2.exists(
                      eb2
                        .selectFrom('ludy_kernel.party as a')
                        .innerJoin('ludy_kernel.party as k', (join) =>
                          join
                            .onRef('k.org_id', '=', 'a.org_id')
                            .on(sql<boolean>`k.id = coalesce(a.duplicate_of, a.id)`),
                        )
                        .select('a.id')
                        .whereRef('a.org_id', '=', 'l.org_id')
                        .whereRef('a.id', '=', 'l.party_id')
                        .where('a.erased_at', 'is', null)
                        .where('k.erased_at', 'is', null),
                    ),
                  ]),
                ]),
              ),
          ),
        )
        .where((eb) =>
          eb.or([
            sql<boolean>`pg_catalog.btrim(r.summary, ${SQL_WS}) <> ''`,
            sql<boolean>`pg_catalog.jsonb_typeof(r.decisions) = 'array' AND pg_catalog.jsonb_array_length(r.decisions) > 0`,
            eb.exists(
              eb
                .selectFrom('ludy_meetings.action_item as ai')
                .select('ai.id')
                .whereRef('ai.org_id', '=', 'm.org_id')
                .whereRef('ai.meeting_id', '=', 'm.id')
                .where('ai.stage', '=', 'published')
                .where(sql<boolean>`NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')`)
                .where(sql<boolean>`pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''`),
            ),
          ]),
        )
        .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
        .orderBy('m.id', 'desc')
        .limit(MEETING_BATCH_SIZE);

      if (cursor !== null) {
        query = query.where(
          sql<boolean>`(coalesce(m.started_at, m.created_at), m.id) < (${cursor.heldAtRaw}::timestamptz, ${cursor.id}::uuid)`,
        );
      }

      const batch = await query.execute();
      if (batch.length === 0) {
        exhausted = true;
        break;
      }

      if (tracked === null) {
        // The org's tracked words, as the trackers read them: a word typed with marks is found with its marks only.
        const terms = await ctx.trx
          .selectFrom('ludy_meetings.tracker_term')
          .select(['id', 'term'])
          .where('org_id', '=', ctx.orgId)
          .orderBy(sql`pg_catalog.lower(term)`)
          .orderBy('id')
          .limit(TERMS_MAX)
          .execute();
        tracked = terms.flatMap((t) => {
          const term = cleanCustomerVoiceText(t.term);
          if (term === '') return [];
          const target = needleOf(term);
          return target === null ? [] : [{ term, target }];
        });
      }

      const ids = batch.map((m) => m.id);
      // Published action item titles only, bounded per meeting (LATERAL cap) under the caller's own row security
      // so one large older meeting cannot starve newer meetings.
      const itemRows = (
        await sql<{ meeting_id: string; title: string }>`
          SELECT m_ids.meeting_id, a.title
          FROM pg_catalog.unnest(${sql.val(ids)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
          CROSS JOIN LATERAL (
            SELECT ai.title, ai.created_at, ai.id
            FROM ludy_meetings.action_item ai
            WHERE ai.org_id = ${ctx.orgId}::uuid
              AND ai.stage = 'published'
              AND ai.meeting_id = m_ids.meeting_id
              -- An item whose title carries a phone number, an email or a link (flag contact_in_title) is not read at all, as the org-wide minutes read leaves it out (not flags = '[]': that would also drop items with other flags).
              AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
              AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
            ORDER BY ai.created_at, ai.id
            LIMIT ${ITEMS_PER_MEETING_MAX + 1}
          ) AS a
          ORDER BY m_ids.ord, a.created_at, a.id
        `.execute(ctx.trx)
      ).rows;

      const rawCountOf = new Map<string, number>();
      const itemsOf = new Map<string, string[]>();
      const itemsCut = new Set<string>();
      for (const item of itemRows) {
        const seen = (rawCountOf.get(item.meeting_id) ?? 0) + 1;
        rawCountOf.set(item.meeting_id, seen);
        if (seen > ITEMS_PER_MEETING_MAX) {
          itemsCut.add(item.meeting_id);
          continue;
        }
        const trimmed = cleanCustomerVoiceText(item.title);
        // Defense-in-depth: also drop unflagged action items that fail the current contact-detail rule, while keeping summary and decisions for downstream factsHeldBack.
        if (trimmed === '' || holdsContactDetail(item.title) || holdsContactDetail(trimmed)) continue;
        const list = itemsOf.get(item.meeting_id);
        if (list) list.push(trimmed);
        else itemsOf.set(item.meeting_id, [trimmed]);
      }

      let overflowed = false;
      for (const meeting of batch) {
        const decisionsOverflowed = Array.isArray(meeting.decisions) && meeting.decisions.length > CUSTOMER_VOICE_DECISIONS_SCAN_MAX;
        const decisions = asStrings(meeting.decisions);
        const summary = summarySentences(meeting.summary);
        // Decisions first (what was agreed), then what the minutes say, then what was asked to be done: the cap keeps the first of them.
        const all = [...decisions, ...summary, ...(itemsOf.get(meeting.id) ?? [])].map((text) => text.trim()).filter((text) => text !== '');
        const facts = all.slice(0, CUSTOMER_VOICE_FACTS_PER_MEETING_MAX);
        // The cap must not cut a number or an address in the middle: a kept fact that ends in a digit or an "@" may be the first half of one whose second half is the fact cut off, and the neighbour check never sees that
        // half. The trailing run of such facts is left out too (they still count for the tracked words).
        if (all.length > facts.length) {
          while (facts.length > 0 && /[\d@]$/u.test(customerVoiceFlat(facts[facts.length - 1] as string).normalize('NFKC'))) facts.pop();
        }
        // The tracked words are counted over everything the meeting's published minutes say, not only the facts Vy may be given (the code-only list is the core, and a cap on facts is no reason to miss a word).
        const hits = hitsOf(all, tracked);
        if (facts.length === 0 && hits.length === 0) {
          if (out.length < CUSTOMER_VOICE_MEETINGS_MAX && (all.length > CUSTOMER_VOICE_FACTS_PER_MEETING_MAX || itemsCut.has(meeting.id) || decisionsOverflowed)) cut = true;
          continue;
        }
        if (out.length >= CUSTOMER_VOICE_MEETINGS_MAX) {
          cut = true;
          overflowed = true;
          break;
        }
        if (all.length > CUSTOMER_VOICE_FACTS_PER_MEETING_MAX || itemsCut.has(meeting.id) || decisionsOverflowed) cut = true;
        out.push({
          meetingId: meeting.id,
          title: cleanCustomerVoiceText(meeting.title),
          startedAt: safeCustomerVoiceIsoTimestamp(meeting.held_at),
          facts,
          hits,
        });
      }

      if (overflowed || batch.length < MEETING_BATCH_SIZE) {
        exhausted = true;
        break;
      }
      const last = batch[batch.length - 1];
      if (last === undefined) {
        exhausted = true;
        break;
      }
      cursor = { heldAtRaw: last.held_at_raw, id: last.id };
    }

    if (!exhausted) cut = true;
    return zCustomerVoiceFacts.parse({ meetings: out, cut, empty: out.length === 0 });
  },
});

// The tracked words the given sentences hold and how often, in the order of the org's term list. Counted by code over the sentences the caller reads, never over a transcript.
function hitsOf(texts: readonly string[], tracked: ReadonlyArray<{ term: string; target: Needle }>): CustomerVoiceHit[] {
  if (tracked.length === 0) return [];
  const words = texts.map((text) => lineWords(text));
  return tracked.flatMap((t) => {
    const count = words.reduce((sum, w) => sum + countNeedle(w, t.target), 0);
    return count === 0 ? [] : [{ term: t.term, count }];
  });
}

// Whether Vy may roll up now: the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the org or the module. The kernel's
// run.start decides again at the click, so this is the answer for the route, not the gate. No figure for the cost is given: the card does not show one.
export const customerVoiceStatus = defineQuery({
  name: 'meetings.customer_voice.status',
  input: zBriefEmpty,
  access: ROLES,
  handler: async (ctx): Promise<CustomerVoiceStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zCustomerVoiceStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for one roll-up: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget,
// makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.customer_voice' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts only (the route
// stores them), never a fact or a theme.
export const customerVoiceStart = defineCommand({
  name: 'meetings.customer_voice.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('CUSTOMER_VOICE_OFF', 422, 'Vy rolling up what customers said is not turned on here');
    await lockCustomerVoiceStart(ctx.trx, ctx.orgId, userId);
    // Re-check under the advisory lock so a toggle while waiting cannot start a run.
    if (!isSummaryEnabled()) throw new DomainError('CUSTOMER_VOICE_OFF', 422, 'Vy rolling up what customers said is not turned on here');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: CUSTOMER_VOICE_FEATURE, subjectType: CUSTOMER_VOICE_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const customerVoiceCommands = [customerVoiceStart];
export const customerVoiceQueries = [customerVoiceFacts, customerVoiceStatus];
