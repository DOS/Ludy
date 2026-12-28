// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt cho nhóm chat" (#8896, ADR-0049): a short recap of the PUBLISHED decisions and action items of a meeting, to copy into a Zalo or Messenger group. Ludy sends nothing.
//   meetings.chat_recap.status   readers (owner, admin, member; the recorder too) of a published, unredacted meeting: the code-built recap (works with AI off), whether the caller's own Vy may be asked, and why not.
//   meetings.chat_recap.facts    internal query returning only the published decisions and published action items (never the summary, a transcript line, a draft, a note or the meeting title).
//   meetings.chat_recap.start    R1 command that starts the caller's own Vy run under meetings.chat_recap after the reader, published, redaction, AI-off, permission and budget gates.
// The read runs as the caller (row security): a meeting the caller cannot read, or whose text date has passed, is a 404 as for the minutes page, and an item flagged contact_in_title is left out as in the
// org-wide minutes read (after checking every published item, flagged ones included, for redaction marks). A decision, an owner or a date that carries a phone number, an address or a link stays out too, whatever flag it has.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  CHAT_RECAP_DECISIONS_MAX,
  CHAT_RECAP_ITEMS_MAX,
  ITEMS_PER_MEETING_MAX,
  REDACTION_MARK_BY_KIND,
  chatRecapLines,
  heldInSentSequence,
  holdsContactDetail,
  raisesRedactionMarks,
  zChatRecapFacts,
  zChatRecapStarted,
  zChatRecapStatus,
  zMeetingRef,
  type ChatRecapFacts,
  type ChatRecapStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, userOf } from './transcript.ts';

const CHAT_RECAP_FEATURE = 'meetings.chat_recap';
export const CHAT_RECAP_START_LOCK_PREFIX = 'meetings.chat_recap.start';
/** Maximum published action_item rows scanned per chat-recap read (2x ITEMS_PER_MEETING_MAX = 200). */
export const CHAT_RECAP_ACTION_ITEMS_LIMIT = ITEMS_PER_MEETING_MAX * 2;
/** Maximum overflow keyset pages checked for redaction marks before failing closed as redacted. */
export const CHAT_RECAP_OVERFLOW_PAGES_MAX = 10;

// Strip Unicode format/BiDi/zero-width chars (\p{Cf}, including BOM U+FEFF, ZWSP/ZWNJ/ZWJ, soft hyphen, BiDi controls, and tag chars),
// variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), invisible Hangul/Mongolian/Braille fillers, Mongolian free variation selectors,
// and U+034F (CGJ, kept outside [...] for lint).
const INVISIBLE_FORMAT_RE = /(?:[\p{Cf}\ufe00-\ufe0f\u{e0100}-\u{e01ef}\u115f\u1160\u180e\u180f\u2800\u3164\uffa0]|\u034f|\u180b|\u180c|\u180d)+/gu;
const WHITESPACE_RE = /[\s\u0085\u2028\u2029]+/gu;
const CONTROL_RE = /\p{Cc}+/gu;

const REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND).map((mark) => mark.normalize('NFC').toLowerCase());

export { clockNow };

export interface ChatRecapMeeting {
  id: string;
  recorder_user_id: string;
  language: 'vi' | 'en';
}

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

/** Canonical case-folded advisory lock key serializing concurrent `meetings.chat_recap.start` calls per (org, user). */
export function chatRecapStartLockKey(orgId: string, userId: string): string {
  return `${CHAT_RECAP_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
}

async function lockChatRecapStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = chatRecapStartLockKey(orgId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Removes lone surrogates, invisible/BiDi/format characters, and C0/C1 controls, collapses whitespace, and trims. */
export function scrubRecapText(text: string): string {
  return text
    .toWellFormed()
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .replace(CONTROL_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function nfkcScrubbed(cleaned: string): string {
  const normalized = cleaned.normalize('NFKC');
  return normalized === cleaned ? cleaned : scrubRecapText(normalized);
}

/** Whether a text carries a phone number, an email address or a link in raw, scrubbed, or NFKC-normalized form (`holdsContactDetail`). */
function carriesContact(raw: string, scrubbed: string, nfkc: string): boolean {
  const wellFormed = raw.toWellFormed();
  if (holdsContactDetail(wellFormed)) return true;
  if (scrubbed !== '' && scrubbed !== wellFormed && holdsContactDetail(scrubbed)) return true;
  if (nfkc !== '' && nfkc !== scrubbed && nfkc !== wellFormed && holdsContactDetail(nfkc)) return true;
  return false;
}

function normalizeForRedaction(text: string): string {
  return scrubRecapText(text).normalize('NFC').toLowerCase();
}

/** Whether any published text holds a redaction mark (NFC/NFKC, invisible/BiDi/control, and confusable-skeleton hardened; the minutes are then not recapped). */
export function recapRedacted(texts: readonly string[]): boolean {
  return texts.some((text) => {
    const nfc = normalizeForRedaction(text);
    if (REDACTION_MARKS.some((mark) => nfc.includes(mark))) return true;
    const nfkc = nfc.normalize('NFKC');
    const cleanedNfkc = nfkc === nfc ? nfc : scrubRecapText(nfkc).toLowerCase();
    if (cleanedNfkc !== nfc && REDACTION_MARKS.some((mark) => cleanedNfkc.includes(mark))) return true;
    return raisesRedactionMarks([], cleanedNfkc);
  });
}

/** Maximum JSONB decision entries scanned per meeting so pathological arrays stay bounded. */
export const CHAT_RECAP_DECISIONS_SCAN_MAX = 200;
const RECAP_EVICTION_ROUNDS_MAX = 6;

/**
 * The decisions and items the recap draws from: at most the cap of each, scrubbed of invisible/BiDi/control chars,
 * and none that carries a contact detail alone or across neighbouring decisions, items, or sent fields (#9110).
 * Neighbour holds are computed over all entries (including item owner/due fields) BEFORE applying the decision/item caps
 * so a cap never cuts a contact in half, and whole-item evictions re-check newly adjacent survivors in a bounded loop.
 */
export function recapSource(
  decisions: readonly string[],
  items: ReadonlyArray<{ id: string; title: string; who: string; when: string }>,
): Pick<ChatRecapFacts, 'decisions' | 'items'> {
  const decisionScanLimit = Math.min(decisions.length, CHAT_RECAP_DECISIONS_SCAN_MAX);
  const decisionFacts: MinuteFact[] = [];
  for (let i = 0; i < decisionScanLimit; i += 1) {
    const raw = decisions[i] as string;
    const cleaned = scrubRecapText(raw);
    const nfkc = nfkcScrubbed(cleaned);
    decisionFacts.push({
      raw,
      shown: cleaned,
      alsoHeld: cleaned === '' || nfkc === '' || carriesContact(raw, cleaned, nfkc),
    });
  }
  const decisionHeld = minuteFactsHeldBack(decisionFacts);
  const keptDecisions: string[] = [];
  for (let i = 0; i < decisionFacts.length && keptDecisions.length < CHAT_RECAP_DECISIONS_MAX; i += 1) {
    if (decisionHeld[i] === true) continue;
    const cleaned = decisionFacts[i]?.shown ?? '';
    if (cleaned === '') continue;
    keptDecisions.push(cleaned);
  }

  // Judge all fetched items' sent fields (title, who, when) before capping so a contact split across the 60-item boundary
  // (e.g. item 60's owner + item 61's title) is held back, re-checking newly adjacent survivors whenever a whole item is dropped.
  type CandidateItem = {
    id: string;
    rawTitle: string;
    rawWho: string;
    rawWhen: string;
    title: string;
    who: string;
    when: string;
    titleBad: boolean;
    whoBad: boolean;
    whenBad: boolean;
  };
  let liveItems: CandidateItem[] = [];
  for (const item of items) {
    const title = scrubRecapText(item.title);
    const titleNfkc = nfkcScrubbed(title);
    const who = scrubRecapText(item.who);
    const whoNfkc = nfkcScrubbed(who);
    const when = scrubRecapText(item.when);
    const whenNfkc = nfkcScrubbed(when);
    const titleBad = title === '' || titleNfkc === '' || carriesContact(item.title, title, titleNfkc);
    const whoBad = who !== '' && carriesContact(item.who, who, whoNfkc);
    const whenBad = when !== '' && carriesContact(item.when, when, whenNfkc);
    liveItems.push({
      id: item.id,
      rawTitle: item.title,
      rawWho: item.who,
      rawWhen: item.when,
      title,
      who,
      when,
      titleBad,
      whoBad,
      whenBad,
    });
  }

  // Pass 1 (all items, titles directly adjacent): catches splits across consecutive item titles even when each item
  // also carries non-empty `who`/`when` fields that would otherwise sit between the titles.
  if (liveItems.length > 0) {
    const titleHeld = minuteFactsHeldBack(
      liveItems.map((item) => ({
        raw: item.rawTitle,
        shown: item.title,
        alsoHeld: item.titleBad || item.whoBad || item.whenBad,
      })),
    );
    liveItems = liveItems.filter((_, index) => titleHeld[index] !== true);
  }

  // Pass 2 (field-flattened + title-adjacent convergence before capping): catches splits involving `who`/`when`
  // (including item 60's owner + item 61's title across the cap) and re-checks newly adjacent survivors on whole-item eviction.
  const fieldWindow = Math.min(liveItems.length, CHAT_RECAP_ITEMS_MAX + 20);
  let windowItems = liveItems.slice(0, fieldWindow);
  let overflowItems = liveItems.slice(fieldWindow);
  for (let round = 0; round < RECAP_EVICTION_ROUNDS_MAX; round += 1) {
    if (windowItems.length === 0) break;
    const titleHeld = minuteFactsHeldBack(
      windowItems.map((item) => ({
        raw: item.rawTitle,
        shown: item.title,
        alsoHeld: item.titleBad || item.whoBad || item.whenBad,
      })),
    );
    const fieldFacts: MinuteFact[] = [];
    const fieldSlots: Array<{ titleIdx: number; whoIdx: number; whenIdx: number }> = [];
    for (const item of windowItems) {
      const titleIdx = fieldFacts.length;
      fieldFacts.push({ raw: item.rawTitle, shown: item.title, alsoHeld: item.titleBad });
      let whoIdx = -1;
      if (item.who !== '') {
        whoIdx = fieldFacts.length;
        fieldFacts.push({ raw: item.rawWho, shown: item.who, alsoHeld: item.whoBad });
      }
      let whenIdx = -1;
      if (item.when !== '') {
        whenIdx = fieldFacts.length;
        fieldFacts.push({ raw: item.rawWhen, shown: item.when, alsoHeld: item.whenBad });
      }
      fieldSlots.push({ titleIdx, whoIdx, whenIdx });
    }
    const fieldHeld = minuteFactsHeldBack(fieldFacts);
    const nextItems: CandidateItem[] = [];
    let needsRecheck = false;
    for (let i = 0; i < windowItems.length; i += 1) {
      const item = windowItems[i] as CandidateItem;
      const slot = fieldSlots[i] as { titleIdx: number; whoIdx: number; whenIdx: number };
      const byTitlePass = titleHeld[i] === true;
      const titleFlag = fieldHeld[slot.titleIdx] === true;
      const whoFlag = slot.whoIdx !== -1 && fieldHeld[slot.whoIdx] === true;
      const whenFlag = slot.whenIdx !== -1 && fieldHeld[slot.whenIdx] === true;
      const byFieldPass = titleFlag || whoFlag || whenFlag;
      if (byTitlePass || byFieldPass) {
        if (
          byTitlePass !== byFieldPass ||
          (!titleFlag && item.title !== '') ||
          (slot.whoIdx !== -1 && !whoFlag) ||
          (slot.whenIdx !== -1 && !whenFlag)
        ) {
          needsRecheck = true;
        }
        continue;
      }
      nextItems.push(item);
    }
    if (nextItems.length < CHAT_RECAP_ITEMS_MAX + 6 && overflowItems.length > 0) {
      const refill = CHAT_RECAP_ITEMS_MAX + 6 - nextItems.length;
      nextItems.push(...overflowItems.slice(0, refill));
      overflowItems = overflowItems.slice(refill);
      needsRecheck = true;
    }
    windowItems = nextItems;
    if (!needsRecheck) break;
    if (round === RECAP_EVICTION_ROUNDS_MAX - 1) {
      // Fail closed if nested whole-item evictions still did not settle within the bounded round limit.
      windowItems = [];
    }
  }

  let curDecisions = keptDecisions;
  let curItems: ChatRecapFacts['items'] = windowItems
    .slice(0, CHAT_RECAP_ITEMS_MAX)
    .map(({ id, title, who, when }) => ({ id, title, who, when }));

  // Re-check the exact sent sequence across the capped decisions and items in BOTH title-adjacent and field-flattened views.
  // Dropping an entire item evicts its unflagged sibling fields too, so loop up to RECAP_EVICTION_ROUNDS_MAX until settled (fail closed otherwise).
  for (let round = 0; round < RECAP_EVICTION_ROUNDS_MAX; round += 1) {
    if (curDecisions.length === 0 && curItems.length === 0) break;
    const titleHeld = heldInSentSequence([...curDecisions, ...curItems.map((item) => item.title)]);
    const fieldTexts: string[] = [...curDecisions];
    const fieldSlots: Array<{ titleIdx: number; whoIdx: number; whenIdx: number }> = [];
    for (const item of curItems) {
      const titleIdx = fieldTexts.length;
      fieldTexts.push(item.title);
      let whoIdx = -1;
      if (item.who !== '') {
        whoIdx = fieldTexts.length;
        fieldTexts.push(item.who);
      }
      let whenIdx = -1;
      if (item.when !== '') {
        whenIdx = fieldTexts.length;
        fieldTexts.push(item.when);
      }
      fieldSlots.push({ titleIdx, whoIdx, whenIdx });
    }
    const fieldHeld = heldInSentSequence(fieldTexts);

    let needsRecheck = false;
    const nextDecisions: string[] = [];
    for (let i = 0; i < curDecisions.length; i += 1) {
      const tFlag = titleHeld[i] === true;
      const fFlag = fieldHeld[i] === true;
      if (tFlag || fFlag) {
        if (tFlag !== fFlag) needsRecheck = true;
        continue;
      }
      nextDecisions.push(curDecisions[i] as string);
    }
    const nextItems: ChatRecapFacts['items'] = [];
    for (let i = 0; i < curItems.length; i += 1) {
      const item = curItems[i] as ChatRecapFacts['items'][number];
      const slot = fieldSlots[i] as { titleIdx: number; whoIdx: number; whenIdx: number };
      const byTitlePass = titleHeld[curDecisions.length + i] === true;
      const titleFlag = fieldHeld[slot.titleIdx] === true;
      const whoFlag = slot.whoIdx !== -1 && fieldHeld[slot.whoIdx] === true;
      const whenFlag = slot.whenIdx !== -1 && fieldHeld[slot.whenIdx] === true;
      const byFieldPass = titleFlag || whoFlag || whenFlag;
      if (byTitlePass || byFieldPass) {
        if (
          byTitlePass !== byFieldPass ||
          (!titleFlag && item.title !== '') ||
          (slot.whoIdx !== -1 && !whoFlag) ||
          (slot.whenIdx !== -1 && !whenFlag)
        ) {
          needsRecheck = true;
        }
        continue;
      }
      nextItems.push(item);
    }
    curDecisions = nextDecisions;
    curItems = nextItems;
    if (!needsRecheck) break;
    if (round === RECAP_EVICTION_ROUNDS_MAX - 1) {
      return { decisions: [], items: [] };
    }
  }
  return { decisions: curDecisions, items: curItems };
}

/** Maps a `vyReason(ctx)` result to `{ available, reason }` for status responses, failing closed on any unknown non-null reason. */
export function chatRecapVyAvailability(reason: string | null): Pick<ChatRecapStatus, 'available' | 'reason'> {
  if (reason === null) return { available: true, reason: null };
  if (reason === 'off' || reason === 'forbidden' || reason === 'paused' || reason === 'budget') {
    return { available: false, reason };
  }
  return { available: false, reason: 'off' };
}

/** Maps a non-null `vyReason(ctx)` refusal to the chat-recap DomainError code and HTTP status (fail closed). */
export function assertChatRecapVyAllowed(reason: string | null): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('CHAT_RECAP_OFF', 422, 'Vy writing the chat recap is turned off for this workspace');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  throw new DomainError('CHAT_RECAP_OFF', 422, 'Vy writing the chat recap is not available right now');
}

/** Loads meeting metadata (including language and text retention date) in one unlocked query under caller RLS, failing closed with 404 MEETING_NOT_FOUND when missing, unreadable, or expired relative to `clockNow(ctx)`. */
export async function openChatRecapMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
): Promise<ChatRecapMeeting> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(clockNow(ctx)))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    language: meeting.language === 'en' ? 'en' : 'vi',
  };
}

type Published =
  | { kind: 'not_published' }
  | { kind: 'redacted' }
  | { kind: 'ok'; language: 'vi' | 'en'; decisions: string[]; items: ChatRecapFacts['items'] };

// Bounded keyset-paginated fallback over published action_items when a meeting exceeds CHAT_RECAP_ACTION_ITEMS_LIMIT rows.
// Scans every remaining row with JS `recapRedacted` (full Unicode/NFD/BiDi/NFKC parity) and fails closed as redacted if still truncated past the page cap.
async function anyOverflowPublishedItemRedacted(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  meetingId: string,
): Promise<boolean> {
  let cursorId: string | null = null;
  for (let page = 0; page < CHAT_RECAP_OVERFLOW_PAGES_MAX; page += 1) {
    let query = ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'who_drafted', 'when_drafted'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where('stage', '=', 'published');
    if (cursorId !== null) {
      query = query.where('id', '>', cursorId);
    }
    const batch = await query.orderBy('id').limit(CHAT_RECAP_ACTION_ITEMS_LIMIT + 1).execute();
    if (recapRedacted(batch.flatMap((row) => [row.title, row.who_drafted, row.when_drafted]))) {
      return true;
    }
    if (batch.length <= CHAT_RECAP_ACTION_ITEMS_LIMIT) {
      return false;
    }
    const last = batch[batch.length - 1];
    if (!last) return true;
    cursorId = last.id;
  }
  return true;
}

async function readPublished(
  ctx: Pick<CommandContext | QueryContext, 'trx' | 'orgId'>,
  meeting: Pick<ChatRecapMeeting, 'id' | 'language'>,
): Promise<Published> {
  const result = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meeting.id)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  if (!result) return { kind: 'not_published' };
  const decisions = Array.isArray(result.decisions) ? (result.decisions as unknown[]).filter((d): d is string => typeof d === 'string') : [];
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select([
      'id',
      'title',
      'who_drafted',
      'when_drafted',
      'status',
      sql<boolean>`pg_catalog.jsonb_exists(flags, 'contact_in_title')`.as('contact_in_title'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meeting.id)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(CHAT_RECAP_ACTION_ITEMS_LIMIT + 1)
    .execute();
  const truncated = rows.length > CHAT_RECAP_ACTION_ITEMS_LIMIT;
  const scanned = truncated ? rows.slice(0, CHAT_RECAP_ACTION_ITEMS_LIMIT) : rows;
  // Check redaction marks across every published decision and published action item (including dismissed items,
  // items flagged contact_in_title, and any overflow rows past CHAT_RECAP_ACTION_ITEMS_LIMIT so nothing bypasses
  // the redaction gate; #10451).
  if (recapRedacted([...decisions, ...rows.flatMap((row) => [row.title, row.who_drafted, row.when_drafted])])) {
    return { kind: 'redacted' };
  }
  if (truncated && (await anyOverflowPublishedItemRedacted(ctx, meeting.id))) {
    return { kind: 'redacted' };
  }
  // Dismissed items (#10451) and items whose title carries a phone number, an email or a link (flag contact_in_title)
  // are left out of the recap, as in the org-wide minutes read. Not `flags = '[]'`: that would also drop asked_aloud.
  const items = scanned
    .filter((row) => row.status !== 'dismissed' && !row.contact_in_title)
    .map((row) => ({ id: row.id, title: row.title, who: row.who_drafted, when: row.when_drafted }));
  return { kind: 'ok', language: meeting.language, decisions, items };
}

const notReady = (meetingId: string, reason: 'not_published' | 'redacted' | 'empty'): ChatRecapStatus =>
  zChatRecapStatus.parse({ meetingId, ready: false, notReadyReason: reason, lines: [], shortLines: [], total: 0, available: false, reason: null, estimate: null });

/** Readers' recap button: the code-built recap (works with AI off) and whether the caller's own Vy may be asked. The estimate is added by the API route, which knows the price. */
export const chatRecapStatus = defineQuery({
  name: 'meetings.chat_recap.status',
  input: zMeetingRef,
  access: ROLES,
  // It returns published decisions and item titles, so a read leaves the same before_read audit row as the other readers of a meeting's content (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ChatRecapStatus> => {
    userOf(ctx.actor);
    const meeting = await openChatRecapMeeting(ctx, input.meetingId);
    const data = await readPublished(ctx, meeting);
    if (data.kind !== 'ok') return notReady(input.meetingId, data.kind);
    const source = recapSource(data.decisions, data.items);
    const full = chatRecapLines(source, false);
    if (full.lines.length === 0) return notReady(input.meetingId, 'empty');
    const short = chatRecapLines(source, true);
    const vy = chatRecapVyAvailability(await vyReason(ctx));
    return zChatRecapStatus.parse({
      meetingId: input.meetingId,
      ready: true,
      notReadyReason: null,
      lines: full.lines,
      shortLines: short.lines,
      total: full.total,
      available: vy.available,
      reason: vy.reason,
      estimate: null,
    });
  },
});

/** Route-only query returning the published decisions and items for the recap prompt (never the summary, a transcript, a draft, a note or the meeting title). */
export const chatRecapFacts = defineQuery({
  name: 'meetings.chat_recap.facts',
  input: zMeetingRef,
  access: ROLES,
  // The published decisions and items: an audited read like meetings.result.get and meetings.catch_up.facts (#5792).
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ChatRecapFacts> => {
    userOf(ctx.actor);
    const meeting = await openChatRecapMeeting(ctx, input.meetingId);
    assertChatRecapVyAllowed(await vyReason(ctx));
    const data = await readPublished(ctx, meeting);
    if (data.kind === 'not_published') throw new DomainError('CHAT_RECAP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.kind === 'redacted') throw new DomainError('CHAT_RECAP_REDACTED', 422, 'Meeting minutes contain redacted content');
    const source = recapSource(data.decisions, data.items);
    if (chatRecapLines(source, false).lines.length === 0) {
      throw new DomainError('CHAT_RECAP_EMPTY', 422, 'There is nothing to recap in these minutes');
    }
    return zChatRecapFacts.parse({ meetingId: input.meetingId, language: data.language, ...source });
  },
});

/** Starts the caller's own ephemeral Vy run under meetings.chat_recap after enforcing every gate. */
export const chatRecapStart = defineCommand({
  name: 'meetings.chat_recap.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    // Shared meeting advisory lock before per-caller start lock so concurrent publish, redact, delete, or retention
    // shred serializes with recap start even for non-recorder readers (meeting_update RLS makes FOR SHARE a no-op; #10451).
    // Lock DAG: lockDyBundleMeeting('read') -> lockChatRecapStart(org, user) -> tenant_member FOR SHARE -> ai_run FOR UPDATE.
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'read');
    await lockChatRecapStart(ctx.trx, ctx.orgId, userId);
    const meeting = await openChatRecapMeeting(ctx, input.meetingId);
    const data = await readPublished(ctx, meeting);
    if (data.kind === 'not_published') throw new DomainError('CHAT_RECAP_NOT_PUBLISHED', 422, 'Meeting minutes are not published yet');
    if (data.kind === 'redacted') throw new DomainError('CHAT_RECAP_REDACTED', 422, 'Meeting minutes contain redacted content');
    // Nothing left to recap after the contact rule: no run is opened (the status says so too).
    const source = recapSource(data.decisions, data.items);
    if (chatRecapLines(source, false).lines.length === 0) {
      throw new DomainError('CHAT_RECAP_EMPTY', 422, 'There is nothing to recap in these minutes');
    }
    assertChatRecapVyAllowed(await vyReason(ctx));
    // Refuse a concurrent live run under the per-(org, user) lock so parallel clicks never supersede each other
    // and double-charge the AI budget meter (#10451).
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: CHAT_RECAP_FEATURE });
    if (live.status !== 'ok' || live.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already writing a chat recap for you; try again in a few seconds');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: CHAT_RECAP_FEATURE,
      subjectType: CHAT_RECAP_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zChatRecapStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

export const chatRecapCommands = [chatRecapStart];
export const chatRecapQueries = [chatRecapStatus, chatRecapFacts];
