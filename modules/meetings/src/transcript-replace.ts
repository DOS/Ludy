// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slice 1, plan meetings.md section 5.2): after the recorder fixes a misheard word on one line of the draft transcript, the other draft lines that hold the same word can be fixed in one
// go. Code only, no model: the word is a plain string (no pattern language), matched WHOLE-WORD and EXACTLY as typed, case and tone marks included (Thanh is not Thành, "Crove" is not "crove", and the word inside a longer word is
// not a match; a letter, digit or combining mark on either side ends the match, nothing else does, as in the glossary's spelling check). `meetings.transcript.word_matches` lists the draft lines that hold the word (id, a version token, a count,
// never the text), and `meetings.transcript.replace_word` rewrites exactly the lines the recorder ticked: it takes the meeting row lock, locks the chosen lines and refuses any whose version changed, keeps every line's times, marks them corrected
// as a single correction does, refuses a rewrite whose new text holds personal data that the old text did not (the redaction detector, so a rewrite cannot bring a redacted value back), and audits ids and counts, never a word.
// Only the recorder, only a draft, at most TRANSCRIPT_REPLACE_MAX lines a call. The summary, chapters and translations read the lines through their source key, which changes with the text, so they show as out of date as after a single correction.
import { sql } from 'kysely';
import {
  REDACTION_MARK_BY_KIND,
  TRANSCRIPT_REPLACE_MAX,
  TRANSCRIPT_SEGMENTS_MAX,
  TRANSCRIPT_TEXT_MAX,
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX,
  hasDisallowedTranscriptWordChars,
  zSummaryStart,
  zSummaryStarted,
  zTranscriptReplaceWord,
  zTranscriptWordLookalikesStatus,
  zTranscriptWordLookalikesStatusInput,
  zTranscriptWordMatchesBatch,
  zTranscriptWordMatchesBatchInput,
  zTranscriptWordMatchesInput,
  type TranscriptWordMatches,
  type TranscriptWordMatchesBatch,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, refuseForgedRedactionMark, userOf } from './transcript.ts';

export const WORD_LOOKALIKES_FEATURE = 'meetings.word_lookalikes';
export const WORD_LOOKALIKES_START_LOCK_PREFIX = 'meetings.word_lookalikes.start';
export const DRAFT_LINES_READ_MAX = TRANSCRIPT_SEGMENTS_MAX;

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const REDACTION_MARKS = Object.values(REDACTION_MARK_BY_KIND);

const nfc = (text: string): string => text.normalize('NFC');
const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const lookalikesRecorderOnly = () =>
  new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for look-alike suggestions');

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor a valid ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date }): Date {
  return ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date();
}

/** Maps a non-null `vyReason(ctx)` refusal to the look-alikes DomainError code and HTTP status (fail closed). */
export function assertWordLookalikesVyReason(vy: Awaited<ReturnType<typeof vyReason>>): void {
  if (vy === null) return;
  switch (vy) {
    case 'forbidden':
      throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    case 'paused':
    case 'budget':
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    case 'off':
    default:
      throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  }
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function redactionSpans(haystack: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const rawMark of REDACTION_MARKS) {
    const mark = nfc(rawMark);
    let from = 0;
    for (;;) {
      const at = haystack.indexOf(mark, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + mark.length });
      from = at + mark.length;
    }
  }
  return spans;
}

// The code point that ends at `end` (exclusive) or starts at `start`, as text; empty at the edges.
function pointBefore(text: string, end: number): string {
  if (end <= 0) return '';
  const low = text.charCodeAt(end - 1);
  const high = end >= 2 ? text.charCodeAt(end - 2) : 0;
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? text.slice(end - 2, end) : text.slice(end - 1, end);
}
function pointAt(text: string, start: number): string {
  if (start >= text.length) return '';
  const code = text.codePointAt(start);
  return code === undefined ? '' : String.fromCodePoint(code);
}

/**
 * The start offsets (in the text as NFC) of the whole-word, exact occurrences of `word` in `text`, in order and without overlap,
 * excluding any occurrence inside a redaction marker. Both are read as NFC, so a word typed with combining tone marks matches
 * the same word written precomposed. No pattern is built from the word: the scan is an `indexOf` loop bounded by the length of the text.
 */
export function wordOccurrences(text: string, word: string): number[] {
  const haystack = nfc(text);
  const needle = nfc(word);
  const found: number[] = [];
  if (needle === '') return found;
  const blocked = redactionSpans(haystack);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    const end = at + needle.length;
    const splitsPair = isInsideSurrogatePair(haystack, at) || isInsideSurrogatePair(haystack, end);
    const before = pointBefore(haystack, at);
    const after = pointAt(haystack, end);
    const overlapsRedaction = blocked.some((span) => at < span.end && end > span.start);
    if (!splitsPair && !overlapsRedaction && !WORD_CHAR.test(before) && !WORD_CHAR.test(after)) {
      found.push(at);
      from = end;
    } else {
      const cp = haystack.codePointAt(at);
      from = at + (cp !== undefined && cp > 0xffff ? 2 : 1);
    }
  }
  return found;
}

/**
 * `text` (as NFC) with each whole-word, exact occurrence of `from` written as `to`; the count says how many. The whole line comes back as NFC, the words that were not chosen too (#7569): the matching is done on the NFC
 * text, so the offsets are NFC offsets, and a line typed with combining marks is stored precomposed once it is rewritten.
 */
export function replaceWordOccurrences(text: string, from: string, to: string): { text: string; occurrences: number } {
  const haystack = nfc(text);
  const length = nfc(from).length;
  const spans = wordOccurrences(haystack, from);
  let out = '';
  let last = 0;
  for (const at of spans) {
    out += haystack.slice(last, at) + nfc(to);
    last = at + length;
  }
  return { text: out + haystack.slice(last), occurrences: spans.length };
}

type Trx = QueryContext['trx'];

export interface DraftLine {
  id: string;
  text: string;
  stage: 'draft' | 'published';
  version: string;
}

const VERSION = sql`pg_catalog.to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function readMeetingForReplace(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<{ id: string; recorder_user_id: string }> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

async function recorderOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
  userId: string,
  now: Date = clockNow(ctx),
): Promise<void> {
  const meeting = await readMeetingForReplace(ctx, meetingId, now);
  // The same answer for a member who is not the recorder as for a meeting that is not there.
  if (meeting.recorder_user_id !== userId) throw notFound();
}

function matchDraftRows(rows: readonly DraftLine[], word: string, truncated = false): TranscriptWordMatches {
  const matches: TranscriptWordMatches['matches'] = [];
  let capped = false;
  for (const row of rows) {
    const occurrences = wordOccurrences(row.text, word).length;
    if (occurrences === 0) continue;
    if (matches.length >= TRANSCRIPT_REPLACE_MAX) {
      capped = true;
      break;
    }
    matches.push({ segmentId: row.id, version: row.version, occurrences });
  }
  return { matches, capped: capped || truncated };
}

/** Matches a batch of candidate tokens against draft lines, caching per NFC-normalized token to avoid redundant rescans. */
export function matchDraftRowsBatch(
  rows: readonly DraftLine[],
  tokens: readonly string[],
  truncated = false,
): TranscriptWordMatchesBatch['results'] {
  const cache = new Map<string, TranscriptWordMatches>();
  return tokens.map((token) => {
    const key = nfc(token);
    let result = cache.get(key);
    if (!result) {
      result = matchDraftRows(rows, key, truncated);
      cache.set(key, result);
    }
    return { token, matches: result.matches, capped: result.capped };
  });
}

async function readDraftLines(trx: Trx, orgId: string, meetingId: string): Promise<{ rows: DraftLine[]; truncated: boolean }> {
  const { rows } = await sql<DraftLine>`
    SELECT id, text, stage, ${VERSION} AS version
    FROM ludy_meetings.transcript_segment
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND stage = 'draft'
    ORDER BY start_seconds ASC, id ASC
    LIMIT ${DRAFT_LINES_READ_MAX + 1}`.execute(trx);
  if (rows.length > DRAFT_LINES_READ_MAX) {
    return { rows: rows.slice(0, DRAFT_LINES_READ_MAX), truncated: true };
  }
  return { rows, truncated: false };
}

// The draft lines of the meeting that hold the word. Row security shows a draft to its recorder only.
export const transcriptWordMatches = defineQuery({
  name: 'meetings.transcript.word_matches',
  input: zTranscriptWordMatchesInput,
  access: ROLES,
  // It reads the recorder's draft text (it returns only ids and counts), so each call leaves an audit row naming the meeting, like the reads of the transcript itself.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<TranscriptWordMatches> => {
    await recorderOf(ctx, input.meetingId, userOf(ctx.actor));
    const { rows, truncated } = await readDraftLines(ctx.trx, ctx.orgId, input.meetingId);
    return matchDraftRows(rows, input.from, truncated);
  },
});

// Matches up to 5 Vy-suggested look-alike tokens in one read over the recorder's draft transcript (#6190, slice 2).
export const transcriptWordMatchesBatch = defineQuery({
  name: 'meetings.transcript.word_matches_batch',
  input: zTranscriptWordMatchesBatchInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<TranscriptWordMatchesBatch> => {
    await recorderOf(ctx, input.meetingId, userOf(ctx.actor));
    const { rows, truncated } = await readDraftLines(ctx.trx, ctx.orgId, input.meetingId);
    return zTranscriptWordMatchesBatch.parse({
      results: matchDraftRowsBatch(rows, input.tokens, truncated),
    });
  },
});

export const transcriptReplaceWord = defineCommand({
  name: 'meetings.transcript.replace_word',
  input: zTranscriptReplaceWord,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    await recorderOf(ctx, input.meetingId, userId, now);
    if (hasDisallowedTranscriptWordChars(input.to)) throw new DomainError('TRANSCRIPT_WORD_INVALID', 422, 'The new word holds a character a transcript line may not');
    if (nfc(input.from) === nfc(input.to)) throw new DomainError('TRANSCRIPT_WORD_UNCHANGED', 422, 'The new word is the old word');
    const ids = input.segments.map((s) => s.segmentId);
    if (new Set(ids).size !== ids.length) throw new DomainError('INVALID', 422, 'A line is named twice');

    // The meeting row first (the order a publish, a re-transcription and an erasure take), then the chosen lines, in id order.
    // Re-verify recorder ownership and text retention directly on the locked row so a concurrent transfer or expiry cannot race past.
    const lockedMeeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !lockedMeeting ||
      lockedMeeting.recorder_user_id !== userId ||
      (lockedMeeting.text_day !== null && dayText(lockedMeeting.text_day) <= vnDay(now))
    ) {
      throw notFound();
    }
    const { rows } = await sql<DraftLine>`
      SELECT id, text, stage, ${VERSION} AS version
      FROM ludy_meetings.transcript_segment
      WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid AND id = ANY(${sql.val(ids)}::uuid[])
      ORDER BY id
      FOR NO KEY UPDATE`.execute(ctx.trx);
    const locked = new Map(rows.map((r) => [r.id, r]));
    const versions = new Map(input.segments.map((s) => [s.segmentId, s.version]));
    // Row security lets a locking read return only the draft lines the recorder may update, so a published line is missing from `locked`: a plain read (which shows it to a reader of the meeting) tells the two apart.
    const missing = ids.filter((id) => !locked.has(id));
    const seen = new Map<string, DraftLine['stage']>();
    if (missing.length > 0) {
      const probe = await sql<{ id: string; stage: DraftLine['stage'] }>`
        SELECT id, stage FROM ludy_meetings.transcript_segment
        WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid AND id = ANY(${sql.val(missing)}::uuid[])`.execute(ctx.trx);
      for (const r of probe.rows) seen.set(r.id, r.stage);
    }
    for (const id of ids) {
      const line = locked.get(id);
      if (!line) {
        if (seen.get(id) === 'published') throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only the lines of a draft transcript can be fixed');
        throw new DomainError('TRANSCRIPT_SEGMENT_NOT_FOUND', 404, 'Transcript segment not found');
      }
      if (line.stage !== 'draft') throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only the lines of a draft transcript can be fixed');
      if (line.version !== versions.get(id)) throw new DomainError('TRANSCRIPT_SEGMENT_STALE', 409, 'A line changed since it was offered; look again');
    }

    const changes: Array<{ id: string; before: string; after: string }> = [];
    let occurrences = 0;
    for (const id of ids) {
      const line = locked.get(id)!;
      const replaced = replaceWordOccurrences(line.text, input.from, input.to);
      if (replaced.occurrences === 0) throw new DomainError('TRANSCRIPT_WORD_NOT_FOUND', 422, 'A chosen line no longer holds the word');
      if (replaced.text.length > TRANSCRIPT_TEXT_MAX) throw new DomainError('TRANSCRIPT_TEXT_TOO_LONG', 422, 'A fixed line would be longer than a transcript line may be');
      // A word fix that raises the count of redaction marks has forged one (a word put inside a bracket pair that only looked like a mark), #7630.
      refuseForgedRedactionMark([line.text], replaced.text);
      occurrences += replaced.occurrences;
      changes.push({ id, before: line.text, after: replaced.text });
    }

    // The redaction detector over the new text: a line whose new text holds more personal values than the old one is refused, so a fix cannot put back a value the recorder redacted (or add one).
    const detected = await sql<{ id: string; added: boolean }>`
      SELECT t.id, ((SELECT pg_catalog.count(*) FROM ludy_kernel.text_detect(t.new_text)) > (SELECT pg_catalog.count(*) FROM ludy_kernel.text_detect(t.old_text))) AS added
      FROM ROWS FROM (
        pg_catalog.unnest(${sql.val(changes.map((c) => c.id))}::uuid[]),
        pg_catalog.unnest(${sql.val(changes.map((c) => c.before))}::text[]),
        pg_catalog.unnest(${sql.val(changes.map((c) => c.after))}::text[])
      ) AS t(id, old_text, new_text)`.execute(ctx.trx);
    if (detected.rows.some((r) => r.added)) {
      throw new DomainError('TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA', 422, 'The fixed text would hold personal data; fix those lines by hand and redact them');
    }

    await sql`
      UPDATE ludy_meetings.transcript_segment AS s
      SET text = c.new_text, corrected = true, updated_at = pg_catalog.now()
      FROM ROWS FROM (
        pg_catalog.unnest(${sql.val(changes.map((c) => c.id))}::uuid[]),
        pg_catalog.unnest(${sql.val(changes.map((c) => c.after))}::text[])
      ) AS c(id, new_text)
      WHERE s.org_id = ${ctx.orgId}::uuid AND s.meeting_id = ${input.meetingId}::uuid AND s.id = c.id AND s.stage = 'draft'`.execute(ctx.trx);

    ctx.audit({ meetingId: input.meetingId, segmentIds: [...ids].sort(), segments: ids.length, occurrences });
    return { meetingId: input.meetingId, segments: ids.length, occurrences };
  },
});

// What the run sends besides the draft lines: the instruction (about 1.1 KB) and the WRONG / RIGHT header (two words of at most 80 characters, up to 4 bytes each), rounded up so the estimate is never low.
const WORD_LOOKALIKES_PROMPT_BYTES = 2_000;
// The fewest bytes one draft line takes in the agent's format, the newline between two lines included, and the most raw stored bytes the status reads before it says too long (eight times the run's cap).
const WORD_LOOKALIKES_LINE_BYTES_MIN = 10;
export const WORD_LOOKALIKES_MAX_LINES = Math.floor(WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX / WORD_LOOKALIKES_LINE_BYTES_MIN);
const WORD_LOOKALIKES_READ_BYTES_MAX = WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX * 8;

function oneLine(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  if (clean.length <= max) return clean;
  // Never split a UTF-16 surrogate pair across the truncation boundary.
  const last = clean.charCodeAt(max - 1);
  const next = clean.charCodeAt(max);
  const end = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? max - 1 : max;
  return clean.slice(0, end);
}

function formatLookalikesClock(seconds: number): string {
  const whole = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const two = (n: number): string => String(n).padStart(2, '0');
  const h = Math.floor(whole / 3600);
  return h > 0 ? `${h}:${two(Math.floor((whole % 3600) / 60))}:${two(whole % 60)}` : `${Math.floor(whole / 60)}:${two(whole % 60)}`;
}

// The draft lines as the agent writes them for the model (`transcriptLines`: "[m:ss] speaker: text", one line each, whitespace folded, the speaker cut at 80 and the text at 4000 UTF-16 units), in UTF-8 bytes.
export function lookalikesBodyBytes(rows: ReadonlyArray<{ start_seconds: number; speaker_label: string; text: string }>): number {
  const lines = rows.map((r) => `[${formatLookalikesClock(r.start_seconds)}] ${oneLine(r.speaker_label, 80)}: ${oneLine(r.text, 4000)}`);
  return Buffer.byteLength(lines.join('\n'), 'utf8');
}

interface DraftSize {
  lineCount: number;
  oversized: boolean;
}

async function readDraftSize(trx: Trx, orgId: string, meetingId: string): Promise<DraftSize> {
  // The size first, from the database, so a huge draft is never loaded into memory (#7630). A line takes at least 10 bytes in the agent's format ("[0:00] : " and the newline), so a draft of more than the cap divided by 10 lines is
  // too long whatever the lines hold. A draft of more than eight times the cap in stored bytes is called too long without being read: the run folds each line's whitespace, which would have to cut it to an eighth, so the
  // answer errs only on the side of refusing before the click.
  const { rows: sized } = await sql<{ n: number; raw: string }>`
    SELECT pg_catalog.count(*)::int AS n,
           COALESCE(pg_catalog.sum(pg_catalog.octet_length(speaker_label) + pg_catalog.octet_length(text)), 0)::text AS raw
    FROM ludy_meetings.transcript_segment
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND stage = 'draft'`.execute(trx);
  const lineCount = sized[0]?.n ?? 0;
  const rawBytes = Number(sized[0]?.raw ?? '0');
  const oversized =
    lineCount > WORD_LOOKALIKES_MAX_LINES ||
    !Number.isFinite(rawBytes) ||
    rawBytes > WORD_LOOKALIKES_READ_BYTES_MAX;
  return { lineCount, oversized };
}

type LookalikesDraftMeasure = { kind: 'empty' } | { kind: 'too_long' } | { kind: 'ok'; bodyBytes: number };

async function measureLookalikesDraft(
  trx: Trx,
  orgId: string,
  meetingId: string,
  preSized?: DraftSize,
): Promise<LookalikesDraftMeasure> {
  const sized = preSized ?? (await readDraftSize(trx, orgId, meetingId));
  if (sized.lineCount === 0) return { kind: 'empty' };
  if (sized.oversized) return { kind: 'too_long' };
  const { rows: draftRows } = await sql<{ start_seconds: number; speaker_label: string; text: string }>`
    SELECT start_seconds::float8 AS start_seconds, speaker_label, text
    FROM ludy_meetings.transcript_segment
    WHERE org_id = ${orgId}::uuid AND meeting_id = ${meetingId}::uuid AND stage = 'draft'
    ORDER BY start_seconds ASC, id ASC
    LIMIT ${WORD_LOOKALIKES_MAX_LINES + 1}`.execute(trx);
  if (draftRows.length === 0) return { kind: 'empty' };
  if (draftRows.length > WORD_LOOKALIKES_MAX_LINES) return { kind: 'too_long' };
  const bodyBytes = lookalikesBodyBytes(draftRows);
  if (bodyBytes > WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX) return { kind: 'too_long' };
  return { kind: 'ok', bodyBytes };
}

async function lockWordLookalikesStart(trx: Trx, orgId: string, userId: string): Promise<void> {
  // Member-Vy allows one live run per (org, member, feature), so serialize starts per (org, user)
  // in addition to the per-meeting media lock to prevent same-meeting or cross-meeting RUN_SUPERSEDED races.
  const key = `${WORD_LOOKALIKES_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

// Status of the on-click Vy look-alike mishearing suggestion (#6190, slice 2): recorder only, draft transcript, not transcribing, Vy enabled/unblocked, plus size-based token estimate.
export const transcriptWordLookalikesStatus = defineQuery({
  name: 'meetings.transcript.word_lookalikes_status',
  input: zTranscriptWordLookalikesStatusInput,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await readMeetingForReplace(ctx, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_recorder', estimate: null });
    }
    // Check cheap gates (zero draft lines, live transcription, Vy gates) before loading segment text.
    const sized = await readDraftSize(ctx.trx, ctx.orgId, input.meetingId);
    if (sized.lineCount === 0) {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_draft', estimate: null });
    }
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: 'transcribing', estimate: null });
    }
    const blocked = await vyReason(ctx);
    if (blocked !== null) {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: blocked, estimate: null });
    }
    // The text the run would read, counted as the agent builds it, so a draft the run would refuse after the click (#7567) is said to be too long before it.
    const measured = await measureLookalikesDraft(ctx.trx, ctx.orgId, input.meetingId, sized);
    if (measured.kind === 'empty') {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: 'not_draft', estimate: null });
    }
    if (measured.kind === 'too_long') {
      return zTranscriptWordLookalikesStatus.parse({ meetingId: input.meetingId, available: false, reason: 'too_long', estimate: null });
    }
    return zTranscriptWordLookalikesStatus.parse({
      meetingId: input.meetingId,
      available: true,
      reason: null,
      estimate: {
        inputTokens: Math.max(400, Math.ceil((measured.bodyBytes + WORD_LOOKALIKES_PROMPT_BYTES) / 2) + 400),
        outputTokens: 200,
        cost: null,
      },
    });
  },
});

// Starts the recorder's own Vy run to spot look-alike mishearing tokens in the draft transcript (#6190, slice 2): recorder only, draft transcript, not transcribing, within size limit, serialized per meeting.
export const transcriptWordLookalikesStart = defineCommand({
  name: 'meetings.transcript.word_lookalikes_start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const preMeeting = await readMeetingForReplace(ctx, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) throw lookalikesRecorderOnly();
    // Lock order: per-meeting media advisory lock -> per-(org, user) word-lookalikes start advisory lock -> meeting FOR SHARE.
    // Revalidate existence, retention against ctx.now, recorder ownership, Vy gates, live runs, and draft size under lock.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockWordLookalikesStart(ctx.trx, ctx.orgId, userId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked) {
      // FOR SHARE evaluates both meeting_read and meeting_update RLS (which requires recorder_user_id = ctx_user_id()).
      // Distinguish a concurrent recorder transfer on a still-readable, unexpired meeting (403) from delete/expiry/unreadable (404).
      const readable = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      if (
        readable &&
        (readable.text_day === null || dayText(readable.text_day) > vnDay(now)) &&
        readable.recorder_user_id !== userId
      ) {
        throw lookalikesRecorderOnly();
      }
      throw notFound();
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw lookalikesRecorderOnly();
    }
    assertWordLookalikesVyReason(await vyReason(ctx));
    const liveTranscribe = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (liveTranscribe.status !== 'ok' || liveTranscribe.value.live) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const liveLookalikes = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: WORD_LOOKALIKES_FEATURE });
    if (liveLookalikes.status !== 'ok' || liveLookalikes.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already looking for look-alike words for you; wait for it to finish');
    }
    const measured = await measureLookalikesDraft(ctx.trx, ctx.orgId, input.meetingId);
    if (measured.kind === 'empty') {
      throw new DomainError('TRANSCRIPT_NOT_DRAFT', 409, 'Only a draft transcript can ask Vy for look-alike suggestions');
    }
    if (measured.kind === 'too_long') {
      throw new DomainError('WORD_LOOKALIKES_TOO_LONG', 422, 'The draft transcript is too long for Vy to read at once');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: WORD_LOOKALIKES_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});
