// SPDX-License-Identifier: AGPL-3.0-only
// The member's Vy answering a question across the meetings they read, the parts that never read a private result row (Meetings A3, #3161, plan docs/plan/meetings-integrations.md
// section 4.2, ADR-0049 stage A): the lines the member's own search finds, the box's status and the start of the run. The model call and the checks of the answer are in apps/kernel
// and packages/agent. Nothing here stores a question or an answer, and no table is written: the run's own bookkeeping (the kernel's run and its counts-only result row) is the only trace.
//
// The lines are found with the search of L2 (meetings.search), through the same helper, in the member's own transaction: the definer keeps the lines the member reads (the recorder one
// stage of their own meeting, the working draft while a draft line exists in it and the published lines otherwise (#4940), any other reader the published lines of a meeting they read, an owner or admin who is no reader nothing, a meeting past its text date none) and the rows are read
// under row security, which decides again for each. No new door to a meeting's text exists. The search wants every word, so the question is cut to its significant words in code and asked in a few
// passes (all the words, then the strongest ones alone); the lines are ranked by how many words they hold and cut to at most 40 lines from at most 8 meetings.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  ASK_LINES_MAX,
  ASK_MEETINGS_MAX,
  askKeywords,
  askQueries,
  askRank,
  askWindowStartDay,
  briefLines,
  zAskEmpty,
  zAskInput,
  zAskLines,
  zAskStarted,
  zAskStatus,
  type AskLines,
  type AskStatus,
  type AskTarget,
  type AskWindow,
  type MeetingSearchHit,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { pageWithinWindow, WINDOW_PAGE } from './ask-window.ts';
import { briefFactsOf } from './brief.ts';
import { findSearchHits } from './search.ts';
import { vnDay, vnDayStart } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { readingStage } from './reading-stage.ts';
import { ROLES } from './transcript.ts';

export const ASK_FEATURE = 'meetings.ask';
export const ASK_START_LOCK_PREFIX = 'meetings.ask.start';
export const LIVE_ASK_SPEAKER_LIVE = 'Bản nháp trực tiếp';
export const LIVE_ASK_SPEAKER_NOTE = 'Ghi chú của tôi';
export const LIVE_ASK_SPEAKER_BRIEF = 'Tóm tắt trước họp';
const MODULE = 'meetings';
const LIVE_NOTE_LINES_MAX = 500;
const LIVE_NOTE_CHUNK_CHARS = 500;
const LIVE_BRIEF_DRAFTS_MAX = 20;
const LIVE_BRIEF_LINES_MAX = 200;
const LIVE_FALLBACK_NOTES_QUOTA = 16;
const LIVE_FALLBACK_BRIEF_QUOTA = 8;
const LIVE_BROAD_MATCH_CAP = 16;
const LEADING_CLOCK_RE = /^\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\](?:\s|$)/;
const BROAD_LIVE_QUESTION_RE =
  /\b(?:tom tat|tong hop|recap|summar\w*|nhac viec|viec can lam|action items?|cam ket|commitments?|phan hoi|lam ro|tiep theo|clarify|respond|so far|den luc nay|den gio|nay gio|tu dau)\b/;
// The lines one single-word pass may add: a common word matches a lot, so its pass is short.
const SINGLE_PASS_LINES = 15;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00.000Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

function isValidClockDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

function resolveNow(now?: Date): Date {
  return now instanceof Date && isValidClockDate(now) ? now : new Date();
}

/** Deterministic clock helper compatible with both CommandContext (`ctx.now`) and QueryContext (`new Date()` fallback). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return resolveNow(ctx.now);
}

/** Require a direct authenticated user actor, rejecting system/agent actors and delegated MCP grants. */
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

/** Canonical case-folded advisory lock key serializing concurrent `meetings.ask.start` calls per (org, user). */
export function askStartLockKey(orgId: string, userId: string): string {
  return `${ASK_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
}

async function lockAskStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = askStartLockKey(orgId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Maps a non-null `vyReason(ctx)` refusal to the ask DomainError code and HTTP status (fail closed). */
export function assertAskVyAllowed(reason: AskStatus['reason']): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('ASK_OFF', 422, 'Asking Vy about meetings is not turned on here');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('ASK_OFF', 422, 'Asking Vy about meetings is not turned on here');
}

/** Converts a DB timestamp (`Date`, ISO string, or finite epoch ms) to ISO 8601 without throwing RangeError on malformed values. */
export function safeIsoTimestamp(raw: unknown): string {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString() : '';
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  return '';
}

/** Coerces a transcript segment `start_seconds` value to a finite non-negative number, clamping NaN/Infinity/negative inputs to 0. */
export function safeStartSeconds(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() === '') return 0;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

/** Checks whether a hit's `heldAt` timestamp is finite and at or after a finite `startMs` window boundary (fail closed). */
export function isHitWithinWindow(heldAt: string, startMs: number): boolean {
  if (!Number.isFinite(startMs)) return false;
  const heldMs = Date.parse(heldAt);
  return Number.isFinite(heldMs) && heldMs >= startMs;
}

function safeVnDayStart(firstDay: string | null): string | null {
  if (firstDay === null) return null;
  try {
    const iso = vnDayStart(firstDay);
    return Number.isFinite(Date.parse(iso)) ? iso : null;
  } catch {
    return null;
  }
}

function compareSegmentPosition(a: Pick<MeetingSearchHit, 'startSeconds' | 'segmentId'>, b: Pick<MeetingSearchHit, 'startSeconds' | 'segmentId'>): number {
  if (a.startSeconds !== b.startSeconds) return a.startSeconds - b.startSeconds;
  if (a.segmentId < b.segmentId) return -1;
  if (a.segmentId > b.segmentId) return 1;
  return 0;
}

interface SegmentHitRow {
  segment_id: string;
  meeting_id: string;
  speaker_label: string;
  text: string;
  stage: string;
  start_seconds: string | number;
  title: string;
  held_at: string | Date;
}

function rowToSearchHit(r: SegmentHitRow): MeetingSearchHit {
  return {
    meetingId: r.meeting_id,
    meetingTitle: r.title,
    heldAt: safeIsoTimestamp(r.held_at),
    segmentId: r.segment_id,
    startSeconds: safeStartSeconds(r.start_seconds),
    speakerLabel: r.speaker_label,
    text: r.text,
    stage: r.stage === 'draft' ? 'draft' : 'published',
  };
}

function dedupeAndSortHits(hits: readonly MeetingSearchHit[]): MeetingSearchHit[] {
  const seen = new Set<string>();
  const unique: MeetingSearchHit[] = [];
  for (const hit of hits) {
    if (seen.has(hit.segmentId)) continue;
    seen.add(hit.segmentId);
    unique.push(hit);
  }
  return unique.sort(compareSegmentPosition);
}

/**
 * The lines to give the model for a question, in the order to give them: found by the passes, one line once, those holding the most of the question's words first (ties in the order the search
 * gave them, which is its own recency order), at most ASK_LINES_MAX of them and from at most ASK_MEETINGS_MAX meetings (a line of a ninth meeting is left out, not another line of an earlier one).
 */
export function pickLines(found: ReadonlyArray<MeetingSearchHit>, words: readonly string[]): MeetingSearchHit[] {
  const ranked = found.map((hit, order) => ({ hit, order, rank: askRank(hit.text, words) })).sort((a, b) => b.rank - a.rank || a.order - b.order);
  const seenSegments = new Set<string>();
  const meetings = new Set<string>();
  const picked: MeetingSearchHit[] = [];
  for (const { hit } of ranked) {
    if (picked.length >= ASK_LINES_MAX) break;
    if (seenSegments.has(hit.segmentId)) continue;
    if (!meetings.has(hit.meetingId) && meetings.size >= ASK_MEETINGS_MAX) continue;
    seenSegments.add(hit.segmentId);
    meetings.add(hit.meetingId);
    picked.push(hit);
  }
  return picked;
}

// The audit target type of a customer ask by what it names: the kernel's party and conversation and the CRM's deal.
const ASK_TARGET_ENTITY = { party: 'kernel.party', deal: 'crm.deal', thread: 'kernel.conversation' } as const;

// The most lines of one meeting read to pick the question's lines from (a transcript of an hour is a few hundred; the limit keeps one read bounded).
const MEETING_LINES_READ_MAX = 4000;

/**
 * The lines of ONE meeting for a question about it (#4815): the lines the caller reads, read under row security as for the search (the recorder reads their own draft lines and every published one,
 * a reader only the published lines of a meeting they read, an owner or admin who is no reader none, and a meeting past its text date none; a meeting the caller cannot read is "no lines", not an error).
 * The recorder's working draft while one exists, else the published lines (the stage a reader reads): the rule of the transcript page and the file (#4910). With words in the question only the lines holding at least one of them are given (none: no line, so nothing to
 * answer from); a question with no usable word (a general one) gets lines spread evenly over the meeting. At most ASK_LINES_MAX lines, those holding the most words first, handed over in the order of the transcript.
 */
export async function linesOfMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  words: readonly string[],
  now: Date = new Date(),
): Promise<MeetingSearchHit[]> {
  const today = vnDay(resolveNow(now));
  // The stage first (a small read), so the cap below counts only the lines that are given: the recorder's working draft while one exists, else the published lines (#4910).
  const stage = await readingStage(trx, orgId, meetingId);
  const rows = await trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 's.org_id').onRef('m.id', '=', 's.meeting_id'))
    .select([
      's.id as segment_id',
      's.meeting_id',
      's.speaker_label',
      's.text',
      's.stage',
      sql<string>`s.start_seconds::text`.as('start_seconds'),
      'm.title',
      sql<string | Date>`COALESCE(m.started_at, m.created_at)`.as('held_at'),
    ])
    .where('s.org_id', '=', orgId)
    .where('m.org_id', '=', orgId)
    .where('s.meeting_id', '=', meetingId)
    .where('s.stage', '=', stage)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]))
    .orderBy('s.start_seconds')
    .orderBy('s.id')
    .limit(MEETING_LINES_READ_MAX)
    .execute();
  const hits = dedupeAndSortHits(rows.map(rowToSearchHit));
  // A question with no usable word (a general one: "tóm tắt cuộc họp") gets lines spread evenly over the whole meeting, not only its first minutes.
  if (words.length === 0) {
    if (hits.length <= ASK_LINES_MAX) return hits;
    return Array.from({ length: ASK_LINES_MAX }, (_, i) => hits[Math.floor((i * hits.length) / ASK_LINES_MAX)] as MeetingSearchHit);
  }
  return pickLines(hits.filter((h) => askRank(h.text, words) > 0), words).sort(compareSegmentPosition);
}

/**
 * The customer a target stands for: a party or a deal as it is, and for an Inbox thread (#5980 step 2) the party the thread is linked to, found HERE from the conversation and never sent by the client.
 * A thread resolves only when (1) the caller reads it (the read runs under the conversation's own row security, so a member limited to other channels, or without the right to read direct and email
 * threads, finds no row), (2) a person linked a contact to it, and (3) its sender is verified: any thread whose sender nobody vouched for (`sender_unverified`, such as an unverified email #2439, a
 * bio page inquiry #8160/#8164, or a lead form #8175) resolves to nothing, even when a person linked a contact to it, so an unverified sender can never lead the member's Vy to a customer's meetings.
 * Every other verified thread's contact is the platform's own account, confirmed by the platform. No row, no party or an unverified sender is `null`: "no lines", no run and no model call.
 */
async function customerOf(trx: QueryContext['trx'], orgId: string, target: AskTarget): Promise<{ kind: 'party' | 'deal'; id: string } | null> {
  if (target.kind !== 'thread') return { kind: target.kind, id: target.targetId };
  const thread = await trx
    .selectFrom('ludy_kernel.conversation as c')
    .select(['c.party_id', 'c.party_linked_by', 'c.kind', 'c.sender_unverified'])
    .where('c.org_id', '=', orgId)
    .where('c.id', '=', target.targetId)
    .executeTakeFirst();
  // A link a connected app made proves nothing about whose customer this is (#8221): only a person's link leads to the customer's meetings.
  if (!thread || thread.party_id === null || thread.party_linked_by !== 'person') return null;
  if (thread.kind === 'lead' || thread.sender_unverified !== false) return null;
  return { kind: 'party', id: thread.party_id };
}

/**
 * The lines for a question about ONE CUSTOMER (#5980): the meetings linked to the party or the deal that the caller reads, newest first and at most ASK_MEETINGS_MAX of them, and in each the lines
 * `linesOfMeeting` gives (the same reader rule: the recorder's working draft while one exists, else the published lines; a meeting the caller cannot read, an attendees-only one of someone else
 * or one past its text date, is not a row of the join, so it is neither a line nor a title). The link rows and the meetings are read under the policies of both tables, as the contact page's list of
 * meetings is, so the target opens no door a member does not already have. With words only the lines holding one of them go on, the ones holding most first, at most ASK_LINES_MAX in all; a question with
 * no usable word gets lines spread evenly over each meeting, the same number from each. The lines are handed over meeting by meeting (newest first), each in the order of its transcript. A party or a
 * deal with no readable meeting, or one that does not exist, is "no lines".
 * A window (#9189, A3d) keeps only the meetings that started on or after its first Vietnam calendar day (`askWindowStartDay`): a condition next to the retention one on the same join, so it only reads less, never
 * a meeting the policies would not show. `cut` is true when more meetings than ASK_MEETINGS_MAX matched in the window, so the oldest were left out (one row more than the cap is read to know).
 */
export async function linesOfTarget(
  trx: QueryContext['trx'],
  orgId: string,
  target: AskTarget,
  words: readonly string[],
  window?: AskWindow,
  now: Date = new Date(),
): Promise<{ lines: MeetingSearchHit[]; cut: boolean }> {
  const customer = await customerOf(trx, orgId, target);
  if (customer === null) return { lines: [], cut: false };
  const column = customer.kind === 'party' ? 'l.party_id' : 'l.deal_id';
  const today = vnDay(resolveNow(now));
  const firstDay = askWindowStartDay(window, today);
  const startIso = safeVnDayStart(firstDay);
  if (firstDay !== null && startIso === null) return { lines: [], cut: false };
  let query = trx
    .selectFrom('ludy_meetings.meeting_link as l')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
    .select('m.id as meeting_id')
    .where('l.org_id', '=', orgId)
    .where('m.org_id', '=', orgId)
    .where(column, '=', customer.id)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]));
  // The window: only the meetings that started on or after its first Vietnam day (the start of the meeting, or its creation when it has none: the order's own key).
  if (startIso !== null) query = query.where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${startIso}::timestamptz`);
  // Deduplicate meetings in SQL before the ASK_MEETINGS_MAX + 1 cap so duplicate meeting_link rows cannot consume limit slots or corrupt cut detection.
  const linked = await query
    .groupBy(['m.id', 'm.started_at', 'm.created_at'])
    .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
    .orderBy('m.id', 'desc')
    .limit(ASK_MEETINGS_MAX + 1)
    .execute();
  const distinct = [...new Set(linked.map((r) => r.meeting_id))];
  const cut = distinct.length > ASK_MEETINGS_MAX;
  const meetingIds = distinct.slice(0, ASK_MEETINGS_MAX);
  if (meetingIds.length === 0) return { lines: [], cut: false };

  // Batched sequential read 1 on trx: resolve which linked meetings have draft segments visible to this caller (RLS shows drafts to the recorder only).
  const draftRows = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('meeting_id')
    .distinct()
    .where('org_id', '=', orgId)
    .where('meeting_id', 'in', meetingIds)
    .where('stage', '=', 'draft')
    .execute();
  const draftSet = new Set(draftRows.map((r) => r.meeting_id));
  const draftIds = meetingIds.filter((id) => draftSet.has(id));
  const publishedIds = meetingIds.filter((id) => !draftSet.has(id));

  // Batched sequential read 2 on trx: load stage-matched segments across all target meetings in one bounded query (MEETING_LINES_READ_MAX per meeting).
  const rankedSegments = trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 's.org_id').onRef('m.id', '=', 's.meeting_id'))
    .select([
      's.id as segment_id',
      's.meeting_id',
      's.speaker_label',
      's.text',
      's.stage',
      sql<string>`s.start_seconds::text`.as('start_seconds'),
      'm.title',
      sql<string | Date>`COALESCE(m.started_at, m.created_at)`.as('held_at'),
      sql<number>`pg_catalog.row_number() over (partition by s.meeting_id order by s.start_seconds, s.id)`.as('rn'),
    ])
    .where('s.org_id', '=', orgId)
    .where('m.org_id', '=', orgId)
    .where('s.meeting_id', 'in', meetingIds)
    .where((eb) => {
      if (draftIds.length === 0) return eb('s.stage', '=', 'published');
      if (publishedIds.length === 0) return eb('s.stage', '=', 'draft');
      return eb.or([
        eb.and([eb('s.meeting_id', 'in', draftIds), eb('s.stage', '=', 'draft')]),
        eb.and([eb('s.meeting_id', 'in', publishedIds), eb('s.stage', '=', 'published')]),
      ]);
    })
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]));

  const rows = await trx
    .selectFrom(rankedSegments.as('ranked'))
    .select(['segment_id', 'meeting_id', 'speaker_label', 'text', 'stage', 'start_seconds', 'title', 'held_at'])
    .where('rn', '<=', MEETING_LINES_READ_MAX)
    .orderBy('meeting_id')
    .orderBy('rn')
    .execute();

  const byMeeting = new Map<string, MeetingSearchHit[]>();
  for (const row of rows) {
    const hit = rowToSearchHit(row);
    const list = byMeeting.get(hit.meetingId);
    if (list) list.push(hit);
    else byMeeting.set(hit.meetingId, [hit]);
  }
  const perMeeting = meetingIds.map((id) => dedupeAndSortHits(byMeeting.get(id) ?? []).slice(0, MEETING_LINES_READ_MAX));

  if (words.length === 0) {
    // A general question: the same number of lines from each meeting, spread over it, so the newest meeting does not take them all.
    const share = Math.max(1, Math.floor(ASK_LINES_MAX / meetingIds.length));
    return { lines: perMeeting.flatMap((hits) => (hits.length <= share ? hits : Array.from({ length: share }, (_, i) => hits[Math.floor((i * hits.length) / share)] as MeetingSearchHit))), cut };
  }
  // With words: the lines holding most of them first across the meetings (a tie goes to the newer meeting, then the earlier line), then handed over meeting by meeting.
  const order = new Map(meetingIds.map((id, index) => [id, index] as const));
  const picked = pickLines(
    perMeeting.flat().filter((h) => askRank(h.text, words) > 0),
    words,
  );
  return { lines: picked.sort((a, b) => (order.get(a.meetingId) ?? 0) - (order.get(b.meetingId) ?? 0) || compareSegmentPosition(a, b)), cut };
}

/** Generates a deterministic valid RFC 4122 UUIDv5-shaped identifier from a seed string. */
export function deterministicLiveUuid(seed: string): string {
  const hash = createHash('sha256').update(seed, 'utf8').digest();
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Parses a leading `[mm:ss]` or `[h:mm:ss]` timestamp on a note line into seconds, returning 0 when absent or invalid. */
export function parseLeadingTimestampSeconds(line: string): number {
  const match = LEADING_CLOCK_RE.exec(line.trim());
  if (!match) return 0;
  const hours = match[1] === undefined ? 0 : Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || !Number.isInteger(seconds)) return 0;
  if (seconds >= 60 || (match[1] !== undefined && minutes >= 60)) return 0;
  return hours * 3600 + minutes * 60 + seconds;
}

function splitNoteLineChunks(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let rest = text;
  const minWordSplit = Math.floor(maxChars * 0.4);
  while (rest.length > maxChars) {
    let splitAt = -1;
    for (let idx = maxChars; idx >= minWordSplit; idx -= 1) {
      if (/\s/.test(rest[idx] ?? '')) {
        splitAt = idx;
        break;
      }
    }
    const cut = splitAt >= minWordSplit ? splitAt : maxChars;
    const head = rest.slice(0, cut).trim();
    if (head !== '') chunks.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== '') chunks.push(rest);
  return chunks;
}

/** Splits a meeting scratchpad body into timestamped `MeetingSearchHit` lines for live mid-call grounding. */
export function parseLiveNoteLines(
  body: string,
  meta: { meetingId: string; meetingTitle: string; heldAt: string },
): MeetingSearchHit[] {
  if (typeof body !== 'string' || body.trim() === '') return [];
  const hits: MeetingSearchHit[] = [];
  const rawLines = body.split(/\r?\n/);
  for (let i = 0; i < rawLines.length && hits.length < LIVE_NOTE_LINES_MAX; i += 1) {
    const text = (rawLines[i] ?? '').trim();
    if (text === '') continue;
    const startSeconds = parseLeadingTimestampSeconds(text);
    const chunks = splitNoteLineChunks(text, LIVE_NOTE_CHUNK_CHARS);
    for (let c = 0; c < chunks.length && hits.length < LIVE_NOTE_LINES_MAX; c += 1) {
      const chunk = chunks[c]!;
      const seed =
        chunks.length === 1
          ? `ludy:live-ask:note:${meta.meetingId}:${i}:${chunk}`
          : `ludy:live-ask:note:${meta.meetingId}:${i}:${c}:${chunk}`;
      hits.push({
        meetingId: meta.meetingId,
        meetingTitle: meta.meetingTitle,
        heldAt: meta.heldAt,
        segmentId: deterministicLiveUuid(seed),
        startSeconds,
        speakerLabel: LIVE_ASK_SPEAKER_NOTE,
        text: chunk,
        stage: 'draft',
      });
    }
  }
  return hits;
}

export interface LiveLineRow {
  id: string;
  start_seconds: string | number;
  text: string;
}

/** Splits chronological `live_line` preview rows into <= 500-char `MeetingSearchHit` chunks for live mid-call grounding. */
export function buildLiveLineHits(
  rows: readonly LiveLineRow[],
  meta: { meetingId: string; meetingTitle: string; heldAt: string },
): MeetingSearchHit[] {
  const hits: MeetingSearchHit[] = [];
  // Iterate newest-first so reaching MEETING_LINES_READ_MAX keeps the most recent lines and tail chunks.
  for (let i = rows.length - 1; i >= 0 && hits.length < MEETING_LINES_READ_MAX; i -= 1) {
    const row = rows[i]!;
    const text = row.text.trim();
    if (text === '') continue;
    const startSeconds = safeStartSeconds(row.start_seconds);
    const chunks = splitNoteLineChunks(text, LIVE_NOTE_CHUNK_CHARS);
    for (let c = chunks.length - 1; c >= 0 && hits.length < MEETING_LINES_READ_MAX; c -= 1) {
      const chunk = chunks[c]!;
      const segmentId =
        chunks.length === 1
          ? row.id
          : deterministicLiveUuid(`ludy:live-ask:live:${meta.meetingId}:${row.id}:${c}:${chunk}`);
      hits.push({
        meetingId: meta.meetingId,
        meetingTitle: meta.meetingTitle,
        heldAt: meta.heldAt,
        segmentId,
        startSeconds,
        speakerLabel: LIVE_ASK_SPEAKER_LIVE,
        text: chunk,
        stage: 'draft',
      });
    }
  }
  return hits.reverse();
}

/** True when a mid-call question asks for a broad recap, action list, commitments, or reply guidance that needs full live context. */
export function isBroadLiveQuestion(question: string): boolean {
  if (typeof question !== 'string' || question.trim() === '') return true;
  const folded = question
    .normalize('NFD')
    .replace(/\p{Diacritic}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return folded === '' || BROAD_LIVE_QUESTION_RE.test(folded);
}

function compareLivePosition(
  a: Pick<MeetingSearchHit, 'startSeconds' | 'segmentId'>,
  b: Pick<MeetingSearchHit, 'startSeconds' | 'segmentId'>,
  sourceOrder: ReadonlyMap<string, number>,
): number {
  if (a.startSeconds !== b.startSeconds) return a.startSeconds - b.startSeconds;
  const orderA = sourceOrder.get(a.segmentId);
  const orderB = sourceOrder.get(b.segmentId);
  if (orderA !== undefined && orderB !== undefined && orderA !== orderB) {
    return orderA - orderB;
  }
  return compareSegmentPosition(a, b);
}

function pickBalancedLiveFallback(
  sources: {
    notes: readonly MeetingSearchHit[];
    live: readonly MeetingSearchHit[];
    brief: readonly MeetingSearchHit[];
  },
  limit: number,
  exclude: ReadonlySet<string>,
  sourceOrder: ReadonlyMap<string, number>,
  existingCounts: { notes?: number; brief?: number } = {},
): MeetingSearchHit[] {
  if (limit <= 0) return [];
  const notes = sources.notes.filter((h) => !exclude.has(h.segmentId));
  const live = sources.live.filter((h) => !exclude.has(h.segmentId));
  const brief = sources.brief.filter((h) => !exclude.has(h.segmentId));
  if (notes.length === 0 && live.length === 0 && brief.length === 0) return [];

  const remainingNotesQuota = Math.max(0, LIVE_FALLBACK_NOTES_QUOTA - (existingCounts.notes ?? 0));
  const remainingBriefQuota = Math.max(0, LIVE_FALLBACK_BRIEF_QUOTA - (existingCounts.brief ?? 0));
  let noteCap = Math.min(notes.length, Math.min(remainingNotesQuota, limit));
  let briefCap = Math.min(brief.length, Math.min(remainingBriefQuota, Math.max(0, limit - noteCap)));
  let liveCap = Math.min(live.length, Math.max(0, limit - noteCap - briefCap));
  let remaining = limit - noteCap - briefCap - liveCap;
  if (remaining > 0 && noteCap < notes.length) {
    const add = Math.min(remaining, notes.length - noteCap);
    noteCap += add;
    remaining -= add;
  }
  if (remaining > 0 && liveCap < live.length) {
    const add = Math.min(remaining, live.length - liveCap);
    liveCap += add;
    remaining -= add;
  }
  if (remaining > 0 && briefCap < brief.length) {
    const add = Math.min(remaining, brief.length - briefCap);
    briefCap += add;
  }

  const pickedBrief = briefCap > 0 ? brief.slice(0, briefCap) : [];
  const pickedNotes = noteCap > 0 ? notes.slice(-noteCap) : [];
  const pickedLive = liveCap > 0 ? live.slice(-liveCap) : [];
  const timeline = [...pickedNotes, ...pickedLive].sort((a, b) => compareLivePosition(a, b, sourceOrder));
  const seen = new Set(exclude);
  const out: MeetingSearchHit[] = [];
  for (const hit of [...pickedBrief, ...timeline]) {
    if (out.length >= limit) break;
    if (seen.has(hit.segmentId)) continue;
    seen.add(hit.segmentId);
    out.push(hit);
  }
  return out;
}

/**
 * Selects up to `ASK_LINES_MAX` lines for a live in-meeting question:
 * - Keyword-ranks matches via `pickLines` when words match at least one line (bookmarks/notes first on ties).
 * - On broad mid-call prompts (`options.broad === true`, such as `/tomtat`, `/nhacviec`, `/camket`, `/phanhoi`),
 *   keeps keyword matches first and backfills remaining capacity up to `ASK_LINES_MAX` with balanced notes,
 *   pre-meeting brief, and latest live lines so a single keyword collision never drops essential call context.
 * - Falls back to balanced notes + brief + latest live lines when `words.length === 0` or keyword matching yields 0 hits.
 */
export function selectLiveAskLines(
  sources: {
    notes: readonly MeetingSearchHit[];
    live: readonly MeetingSearchHit[];
    brief: readonly MeetingSearchHit[];
  },
  words: readonly string[],
  options: { broad?: boolean | undefined } = {},
): MeetingSearchHit[] {
  const notes = sources.notes;
  const live = sources.live;
  const brief = sources.brief;
  if (notes.length === 0 && live.length === 0 && brief.length === 0) return [];
  // Preserve source order for chunks that share startSeconds (e.g., long live_line or meeting_note rows)
  // instead of scrambling them by SHA-256 segmentId.
  const sourceOrder = new Map<string, number>();
  for (const hit of [...brief, ...notes, ...live]) {
    if (!sourceOrder.has(hit.segmentId)) sourceOrder.set(hit.segmentId, sourceOrder.size);
  }

  if (words.length > 0) {
    // Break equal keyword-rank ties in favor of the newest notes and live lines (recency bias), then pre-meeting brief.
    const candidates = [...[...notes].reverse(), ...[...live].reverse(), ...brief];
    const matched = candidates.filter((h) => askRank(h.text, words) > 0);
    if (matched.length > 0) {
      const picked = pickLines(matched, words);
      if (!options.broad) {
        return picked.sort((a, b) => compareLivePosition(a, b, sourceOrder));
      }
      // On broad mid-call prompts, cap keyword picks and count already-selected notes/brief against their quotas
      // so recent live transcript lines always keep capacity when present.
      const cappedPicked = picked.slice(0, LIVE_BROAD_MATCH_CAP);
      const seen = new Set(cappedPicked.map((h) => h.segmentId));
      const pickedNotesCount = cappedPicked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_NOTE).length;
      const pickedBriefCount = cappedPicked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF).length;
      const backfill = pickBalancedLiveFallback(sources, ASK_LINES_MAX - cappedPicked.length, seen, sourceOrder, {
        notes: pickedNotesCount,
        brief: pickedBriefCount,
      });
      const briefBackfill = backfill.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF);
      const timelineBackfill = backfill.filter((h) => h.speakerLabel !== LIVE_ASK_SPEAKER_BRIEF);
      const briefPicked = cappedPicked.filter((h) => h.speakerLabel === LIVE_ASK_SPEAKER_BRIEF);
      const timelinePicked = cappedPicked.filter((h) => h.speakerLabel !== LIVE_ASK_SPEAKER_BRIEF);
      return [
        ...briefPicked,
        ...briefBackfill,
        ...[...timelinePicked, ...timelineBackfill].sort((a, b) => compareLivePosition(a, b, sourceOrder)),
      ].slice(0, ASK_LINES_MAX);
    }
    // Specific non-broad question with 0 keyword hits returns empty so AI-off local search never displays unrelated lines as matches.
    if (!options.broad) return [];
  }

  return pickBalancedLiveFallback(sources, ASK_LINES_MAX, new Set(), sourceOrder);
}

/**
 * Recorder-only lines for Live Ask Vy during an active recording (#12364, ADR-0047):
 * verifies `meeting.recorder_user_id === userId` and text retention under tenant RLS (non-recorder or missing/expired
 * meeting returns `[]`, fail-closed). Combines `live_line`, `meeting_note`, and best-effort pre-meeting context
 * (`meeting_brief_draft` + `briefFactsOf`).
 */
export async function linesOfLiveMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'query'> & { now?: Date | undefined },
  orgId: string,
  meetingId: string,
  userId: string,
  words: readonly string[],
  now: Date = clockNow(ctx),
  question = '',
): Promise<MeetingSearchHit[]> {
  const today = vnDay(resolveNow(now));
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'title',
      'recorder_user_id',
      sql<string | Date>`COALESCE(started_at, created_at)`.as('held_at'),
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .where((eb) => eb.or([eb('text_retention_date', 'is', null), eb('text_retention_date', '>', today)]))
    .executeTakeFirst();
  if (!meeting || meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
    return [];
  }

  const meta = {
    meetingId: meeting.id,
    meetingTitle: meeting.title,
    heldAt: safeIsoTimestamp(meeting.held_at),
  };

  // 1. Live transcript preview lines (recorder's own draft rows under RLS; newest MEETING_LINES_READ_MAX kept in chronological order).
  const liveRows = (
    await ctx.trx
      .selectFrom('ludy_meetings.live_line')
      .select(['id', 'seq', 'start_seconds', 'text'])
      .where('org_id', '=', orgId)
      .where('meeting_id', '=', meetingId)
      .orderBy('seq', 'desc')
      .limit(MEETING_LINES_READ_MAX)
      .execute()
  ).reverse();
  const liveHits = buildLiveLineHits(liveRows, meta);

  // 2. Recorder's private scratchpad / 1-tap moment bookmarks.
  const noteRow = await ctx.trx
    .selectFrom('ludy_meetings.meeting_note')
    .select('body')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .executeTakeFirst();
  const noteHits = parseLiveNoteLines(noteRow?.body ?? '', meta);

  // 3. Best-effort pre-meeting context: private brief drafts + structured pre-meeting facts.
  const briefHits: MeetingSearchHit[] = [];
  const linkedAgendas = await ctx.trx
    .selectFrom('ludy_meetings.calendar_agenda as a')
    .innerJoin('ludy_kernel.calendar_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'))
    .select('a.id')
    .where('a.org_id', '=', orgId)
    .where('a.user_id', '=', userId)
    .where('a.meeting_id', '=', meetingId)
    .where('c.status', '=', 'active')
    .where('c.read_events', '=', true)
    .orderBy('a.updated_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(LIVE_BRIEF_DRAFTS_MAX)
    .execute();
  const linkedAgendaIds = linkedAgendas.map((r) => r.id);

  const draftRows = await ctx.trx
    .selectFrom('ludy_meetings.meeting_brief_draft as d')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
    .select(['d.id', 'd.party_id', 'd.target_kind', 'd.body'])
    .where('d.org_id', '=', orgId)
    .where('d.user_id', '=', userId)
    .where('p.erased_at', 'is', null)
    .where((eb) => {
      const direct = eb.and([eb('d.target_kind', '=', 'meeting'), eb('d.target_id', '=', meetingId)]);
      if (linkedAgendaIds.length === 0) return direct;
      return eb.or([direct, eb.and([eb('d.target_kind', '=', 'agenda'), eb('d.target_id', 'in', linkedAgendaIds)])]);
    })
    .orderBy(sql`CASE WHEN d.target_kind = 'meeting' THEN 0 ELSE 1 END`, 'asc')
    .orderBy('d.updated_at', 'desc')
    .orderBy('d.id', 'desc')
    .limit(LIVE_BRIEF_DRAFTS_MAX)
    .execute();

  const seenParties = new Set<string>();
  for (const draft of draftRows) {
    if (seenParties.has(draft.party_id)) continue;
    seenParties.add(draft.party_id);
    const lines = draft.body.split(/\r?\n/);
    for (let i = 0; i < lines.length && briefHits.length < LIVE_BRIEF_LINES_MAX; i += 1) {
      const text = (lines[i] ?? '').trim();
      if (text === '') continue;
      briefHits.push({
        meetingId: meta.meetingId,
        meetingTitle: meta.meetingTitle,
        heldAt: meta.heldAt,
        segmentId: deterministicLiveUuid(`ludy:live-ask:brief-draft:${meetingId}:${draft.id}:${i}:${text}`),
        startSeconds: 0,
        speakerLabel: LIVE_ASK_SPEAKER_BRIEF,
        text,
        stage: 'draft',
      });
    }
  }

  try {
    const facts = await briefFactsOf({ trx: ctx.trx, orgId, query: ctx.query, now }, { meetingId, agendaId: null });
    if (!facts.empty) {
      const factLines = briefLines(facts);
      for (let i = 0; i < factLines.length && briefHits.length < LIVE_BRIEF_LINES_MAX; i += 1) {
        const text = (factLines[i]?.text ?? '').trim();
        if (text === '') continue;
        briefHits.push({
          meetingId: meta.meetingId,
          meetingTitle: meta.meetingTitle,
          heldAt: meta.heldAt,
          segmentId: deterministicLiveUuid(`ludy:live-ask:brief-fact:${meetingId}:${i}:${text}`),
          startSeconds: 0,
          speakerLabel: LIVE_ASK_SPEAKER_BRIEF,
          text,
          stage: 'draft',
        });
      }
    }
  } catch (error: unknown) {
    // Pre-meeting brief facts are best-effort; DomainError (such as missing optional modules or permissions) never blocks live grounding.
    if (!(error instanceof DomainError)) {
      console.error('[meetings-ask-live] brief facts skipped', error instanceof Error ? error.name : typeof error);
    }
  }

  return selectLiveAskLines(
    { notes: noteHits, live: liveHits, brief: briefHits },
    words,
    { broad: question !== '' && isBroadLiveQuestion(question) },
  );
}

// The lines a question's search finds, as the member reads them: a sensitive read (the question is hashed into its audit row, never kept), run when the member asks.
export const askLines = defineQuery({
  name: 'meetings.ask.lines',
  input: zAskInput,
  access: ROLES,
  sensitive: true,
  // The record the read is about, ids only (never the question): the meeting, or the customer asked about (#5980): a party, a deal, or for an Inbox thread the conversation (the party of a thread is found
  // later, on the server, and is not an input). The types are the entities their own modules declare.
  target: (input) => (input.meetingId ? { type: 'meetings.meeting', id: input.meetingId } : input.target ? { type: ASK_TARGET_ENTITY[input.target.kind], id: input.target.targetId } : null),
  handler: async (ctx, input): Promise<AskLines> => {
    const userId = directUserOf(ctx.actor);
    const now = clockNow(ctx);
    const words = askKeywords(input.question);
    // In-meeting live copilot (#12364): recorder-only live transcript, personal scratchpad/bookmarks, and pre-meeting context.
    if (input.live === true) {
      if (!input.meetingId) return zAskLines.parse({ lines: [] });
      return zAskLines.parse({ lines: await linesOfLiveMeeting(ctx, ctx.orgId, input.meetingId, userId, words, now, input.question) });
    }
    // One meeting asked about (#4815): the same lines rules, limited to that meeting.
    if (input.meetingId) return zAskLines.parse({ lines: await linesOfMeeting(ctx.trx, ctx.orgId, input.meetingId, words, now) });
    // One customer asked about (#5980): the meetings linked to that party or deal that the caller reads, under the same reader rule.
    if (input.target) {
      const read = await linesOfTarget(ctx.trx, ctx.orgId, input.target, words, input.window, now);
      return zAskLines.parse({ lines: read.lines, ...(read.cut ? { cut: true } : {}) });
    }
    const queries = askQueries(words);
    // A window (#9236, A3e) keeps only the lines of meetings that started on or after its first Vietnam day. The first pass (all the words) pages deeper into the same search (newest first, up to its reach of 200
    // hits) until a hit older than the window shows or the reach is used up, and only the hits inside the window go on. A later pass (a few words, only a few lines of each) reads the same first page as before and
    // keeps its hits inside the window, so it stays as small as it was. No window (or `all`) reads the first page of each pass, as before.
    const firstDay = askWindowStartDay(input.window, vnDay(now));
    const startIso = safeVnDayStart(firstDay);
    const parsedStartMs = startIso === null ? null : Date.parse(startIso);
    const startMs = parsedStartMs !== null && Number.isFinite(parsedStartMs) ? parsedStartMs : null;
    if (firstDay !== null && startMs === null) return zAskLines.parse({ lines: [] });
    let cut = false;
    const found = new Map<string, MeetingSearchHit>();
    for (const [index, q] of queries.entries()) {
      // The first pass takes up to the most lines; a later pass only adds while there is room, and only a few lines of a common word.
      if (index > 0 && found.size >= ASK_LINES_MAX) break;
      let hits: ReadonlyArray<MeetingSearchHit>;
      if (startMs !== null && index === 0) {
        const paged = await pageWithinWindow((offset) => findSearchHits(ctx.trx, ctx.orgId, q, WINDOW_PAGE, offset), startMs);
        hits = paged.hits.filter((hit) => isHitWithinWindow(hit.heldAt, startMs));
        cut = paged.cut;
      } else {
        hits = (await findSearchHits(ctx.trx, ctx.orgId, q, index === 0 ? ASK_LINES_MAX : SINGLE_PASS_LINES, 0)).hits;
        if (startMs !== null) hits = hits.filter((hit) => isHitWithinWindow(hit.heldAt, startMs));
      }
      for (const hit of hits) if (!found.has(hit.segmentId)) found.set(hit.segmentId, hit);
    }
    return zAskLines.parse({ lines: pickLines([...found.values()], words), ...(cut ? { cut: true } : {}) });
  },
});

// Why Vy may not be used now by this member in the meetings module, or null: the deployment's switch (`off`), the member's right to work with Vy (`forbidden`), a kill switch of the org, the module or the
// operator (`paused`), a spent budget of the org or the module (`budget`). Shared by the status of every Vy box of Meetings; the kernel's run.start decides again at the click.
export async function vyReason(ctx: { trx: QueryContext['trx']; orgId: string }): Promise<AskStatus['reason']> {
  let reason: AskStatus['reason'] = null;
  if (!isSummaryEnabled()) reason = 'off';
  else {
    const allowed = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
    if (allowed.rows[0]?.ok !== true) reason = 'forbidden';
    else {
      const stopped = await sql<{ stopped: boolean }>`
        SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid AND k.released_at IS NULL AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = ${MODULE}))) AS stopped`.execute(ctx.trx);
      if (stopped.rows[0]?.stopped === true) reason = 'paused';
      else {
        const spent = await sql<{ spent: boolean }>`SELECT ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${MODULE}, NULL::uuid) AS spent`.execute(ctx.trx);
        if (spent.rows[0]?.spent === true) reason = 'budget';
      }
    }
  }
  return reason;
}

// Whether Vy may be asked now (the box): the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the
// org or the module. The kernel's run.start decides again at the click (and adds the member's own Vy), so this is the answer for the box, not the gate. The expected cost is added by the route, which
// knows the prices; the amount left is not here (only an owner or an admin reads the budgets).
export const askStatus = defineQuery({
  name: 'meetings.ask.status',
  input: zAskEmpty,
  access: ROLES,
  handler: async (ctx): Promise<AskStatus> => {
    directUserOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zAskStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for a question: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and
// the budget, makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.ask' and an id no screen sees): a question has no one meeting. Nothing is read or sent here, and the
// run's result row will hold counts only (the route stores them), never the question or the answer.
export const askStart = defineCommand({
  name: 'meetings.ask.start',
  input: zAskEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    const userId = directUserOf(ctx.actor);
    // Reject off/forbidden/paused/spent callers before taking the advisory lock so blocked calls never contend on locks.
    assertAskVyAllowed(await vyReason(ctx));
    await lockAskStart(ctx.trx, ctx.orgId, userId);
    // Re-check under the advisory lock so a kill switch, permission change, or budget exhaustion while waiting cannot start a run.
    assertAskVyAllowed(await vyReason(ctx));
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: ASK_FEATURE, subjectType: ASK_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const askRunCommands = [askStart];
export const askRunQueries = [askLines, askStatus];
