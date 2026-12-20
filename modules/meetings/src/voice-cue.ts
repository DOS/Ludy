// SPDX-License-Identifier: AGPL-3.0-only
// Spoken cues to Vy (#4807, plan docs/plan/meetings.md L24). "Vy ơi, ghi lại việc này cho anh Nam, hạn thứ Sáu" said in a meeting lands in the transcript, and until now the summary may or may not pick it
// up. Here CODE (no model, no AI budget) finds the explicit cues in the transcript lines the recorder reads and the recorder's own click turns each into a DRAFT action item.
//
// meetings.voice_cue.draft   the recorder's click: Vietnamese "Vy ơi, ghi lại / ghi chú / ghi nhớ / lưu lại / nhắc (việc, nhở)" (with or without marks and capitals) and English "Vy, note / remind (me, us)" (also "hey
//                            Vy, ..."). The name must be addressed: "Vy ơi", or "Vy" followed by a comma, colon or dash, so "anh Vy ghi lại biên bản" (a person called Vy) is no cue. Each cue gives ONE item:
//                              title    what follows the cue, up to the end of its sentence, without the owner and the due clause; "việc này", "cái này", "this" with nothing more takes the line before as the title
//                              owner    the name after "cho", "giao cho" or "for" (or right after "nhắc"), matched by the same code as an assignee (matchAssignee: an honorific and a connector are not part of the name)
//                                       to exactly one attendee; a name nobody answers to stays as said text for a person to read
//                              due      the phrase after "hạn", "hạn chót", "trước", "deadline", "due", "by", "before", read by parseWhen against the meeting's own day; without a keyword the whole cue is read
//                            and it cites the whole second of the cue's line.
// The item is a DRAFT, born tainted like every item Vy suggests (anyone in the room may have spoken it), marked 'asked_aloud' in its flags (so it is never "clean": the bulk accept leaves it, and the recorder confirms
// it by hand), and nothing is published or made a task by this. A new summary run does not delete it (its replace step skips the flag). Running the click again adds only the cues that have no item yet (same
// second). The audit row holds counts, never text. The pure finder is exported for the tests.
import { sql } from 'kysely';
import {
  INVISIBLE_PATTERN,
  ITEMS_PER_MEETING_MAX,
  ITEM_TEXT_MAX,
  ITEM_TITLE_MAX,
  VOICE_CUES_MAX,
  cleanTemplateText,
  zVoiceCueDraft,
  zVoiceCueDrafted,
  type TranscriptStage,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { matchAssignee, type Person } from './assignee-match.ts';
import { readingStage } from './reading-stage.ts';
import { itemFlags } from './results.ts';
import { dayText, vnDay } from './retention.ts';
import { attendeeNames } from './speaker.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';
import { parseWhen } from './when.ts';

export const VOICE_CUE_FLAG = 'asked_aloud';
/** Maximum transcript_segment rows scanned per voice-cue draft run. */
export const VOICE_CUE_SEGMENTS_MAX = 10_000;

const INT4_MAX = 2_147_483_647;
const ACTION_ITEM_SECONDS_MAX = 86_400;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can draft items from spoken cues');

function parseFiniteDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? parsed : null;
}

/** Returns a finite Date within Vietnam calendar-day bounds, falling back to wall-clock time when invalid or absent. */
export function resolveNow(now: Date | undefined): Date {
  return parseFiniteDate(now) ?? new Date();
}

/** Deterministic clock helper compatible with QueryContext callers (honors finite ctx.now when provided). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return resolveNow(ctx.now);
}

function clampSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const floored = Math.floor(seconds);
  return floored > INT4_MAX ? INT4_MAX : floored;
}

/** A transcript line, as the finder reads it. */
export interface CueLine {
  seconds: number;
  text: string;
}
/** One draft item a cue makes. */
export interface VoiceCue {
  // The whole second of the cue's line.
  seconds: number;
  title: string;
  // The owner as said (empty when none was said), and the one attendee code matched to it.
  who: string;
  whoUserId: string | null;
  // The due clause as said, and the day code read from it.
  when: string;
  whenDate: string | null;
}
export interface FoundCues {
  cues: VoiceCue[];
  // Cues that said nothing to write down and had no line before them to take it from.
  empty: number;
}

// Strip lone UTF-16 surrogates, turn line/tab separators into spaces, strip invisible/bidi/zero-width controls,
// and compose to NFC before folding/matching so every UTF-16 index in the normalized text aligns 1-to-1 with fold().
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const LINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]/gu;
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');

function normalizeCueText(text: string): string {
  return text.replace(LONE_SURROGATE, '').replace(LINE_BREAK_RE, ' ').replace(INVISIBLE_RE, '').normalize('NFC');
}

// Each character of a normalized text folded to one character: no marks, lower case, "đ" as "d", a character outside the basic plane as "##" (two units, as in the original, and no punctuation). The folded text has the same length as the normalized original, so a position found in it
// is the same position in the text as said.
function fold(text: string): string {
  let out = '';
  for (const ch of text) {
    if (ch.length > 1) {
      out += '##';
      continue;
    }
    const base = ch.normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/gu, 'd').toLowerCase();
    out += base.length === 0 ? ' ' : (base[0] as string);
  }
  return out;
}

const FILLER = '(?:lam on |giup(?: anh| chi| em| minh)? |please )?';
const VERB = '(ghi lai|ghi chu|ghi nho|luu lai|nhac nho|nhac viec|nhac|note|remind(?: me| us)?)';
// "Vy" addressed: followed by "ơi", or by a comma, a semicolon, a colon, an exclamation mark or a dash; and not the tail of a longer word.
const CUE = new RegExp(`(?:^|[^a-z0-9])(?:hey(?![a-z0-9])[\\s,]+)?vy(?:\\s+oi(?![a-z0-9])[\\s,;:!.\\-]*|\\s*[,;:!\\-]+\\s*)${FILLER}${VERB}(?![a-z0-9])`, 'u');
const PRONOUN = /^\s*(?:viec nay|cai nay|dieu nay|noi dung nay|viec do|cai do|this|that|it)(?![a-z0-9])/u;
const LEAD_IN = /^[\s,;:-]*(?:(?:rang|la|that|to|nhe|nha)(?![a-z0-9])[\s,;:-]*)*/u;
const DUE = /(?:^|[\s,;])(han chot|han|deadline|due|truoc|before|by)\s+([^,;]*)/dgu;
const OWNER = /(?:^|[\s,;])(giao cho|cho|for)\s+([^,;]*)/dgu;
// The spellings, as said, that the keywords mean: "hạn" and "han", not "hàn" (Korea) or "hán"; "cho", not "chó", "chở" or "chợ"; "trước", not "trúc".
const DUE_WORDS: ReadonlySet<string> = new Set(['hạn chót', 'han chot', 'hạn', 'han', 'deadline', 'due', 'trước', 'truoc', 'before', 'by']);
const OWNER_WORDS: ReadonlySet<string> = new Set(['giao cho', 'cho', 'for']);
// A phrase after a due keyword that reads like a time even when code cannot name the day ("tuần sau", "cuối tháng", "next week", a number); "by phone" and "trước cho chị Lan" are not.
const DATELIKE = /(?:^|\s)(?:tuan|thang|ngay|thu|cuoi|som|asap|week|month|day|next|end|today|tonight|tomorrow|morning|afternoon|sang|chieu|toi|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?![a-z0-9])|\d/u;
const SENTENCE_END = /[.!?](?=\s|$)/u;
const HONORIFIC_ABBR = /(?:^|[^\p{L}\p{N}])(?:mr|ms|mrs|dr)$/iu;
const WORDS_MAX = 4;
const HONORIFIC = /^(?:anh|chi|em|bac|co|chu|ong|ba|ban|(?:mr|ms|mrs|dr)\.?)$/u;

interface KeywordMatch {
  kwStart: number;
  kwEnd: number;
  phraseStart: number;
  phraseEnd: number;
}

const squash = (s: string) => cleanTemplateText(s).replace(/^[\s,;:-]+|[\s,;:-]+$/gu, '').trim();
function cut(s: string, max: number): string {
  const trimmed = s.trim();
  if (trimmed.length <= max) return trimmed;
  let out = '';
  for (const ch of Array.from(trimmed)) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trim();
}
const isCue = (text: string) => CUE.test(fold(normalizeCueText(text)));

// The first sentence-ending punctuation in a cue, skipping periods that close English honorific abbreviations ("Mr.", "Ms.", "Mrs.", "Dr.").
function findSentenceEnd(text: string, foldedText: string): number {
  const re = new RegExp(SENTENCE_END.source, 'gu');
  for (let m = re.exec(foldedText); m !== null; m = re.exec(foldedText)) {
    // Only the last 5 UTF-16 units matter: up to 3 ASCII chars ("mrs") plus 1 preceding code point (up to 2 units).
    if (m[0] === '.' && HONORIFIC_ABBR.test(text.slice(Math.max(0, m.index - 5), m.index))) continue;
    return m.index;
  }
  return -1;
}

// The words of a phrase (as said) with where each starts, so a prefix of them can be taken out of the text.
function wordSpans(phrase: string): Array<{ word: string; from: number; to: number }> {
  return [...phrase.matchAll(/\S+/gu)].map((m) => ({ word: m[0], from: m.index ?? 0, to: (m.index ?? 0) + m[0].length }));
}

// The shortest prefix of a phrase's words that names exactly one attendee, with its end position: "anh Nam gửi báo giá" is "anh Nam" when exactly one attendee is called Nam.
function ownerPrefix(phrase: string, people: readonly Person[]): { said: string; to: number; userId: string } | null {
  const words = wordSpans(phrase).slice(0, WORDS_MAX);
  for (let n = 1; n <= words.length; n++) {
    const said = phrase.slice(words[0]?.from ?? 0, words[n - 1]?.to ?? 0);
    const found = matchAssignee(said, people, []);
    if (found.kind === 'one') return { said, to: words[n - 1]?.to ?? 0, userId: found.person.userId };
  }
  return null;
}

/**
 * The cues in the lines, in the order they were said, each as one draft item. `people` are the attendees an owner may be matched to and `meetingDay` (YYYY-MM-DD, Vietnam time) the day a said date is read
 * against. At most VOICE_CUES_MAX cues are read. Pure.
 */
export function findVoiceCues(lines: readonly CueLine[], people: readonly Person[], meetingDay: string): FoundCues {
  const cues: VoiceCue[] = [];
  let empty = 0;
  for (let i = 0; i < lines.length && cues.length + empty < VOICE_CUES_MAX; i++) {
    // Strip lone surrogates/invisible chars and compose to NFC so combining marks and hidden chars never shift indexes or break matching.
    const rawLine = lines[i] as CueLine;
    const line = { seconds: clampSeconds(rawLine.seconds), text: normalizeCueText(rawLine.text) };
    const folded = fold(line.text);
    const cueRe = new RegExp(CUE.source, 'gu');
    const hits: Array<{ index: number; end: number; verb: string }> = [];
    const remaining = VOICE_CUES_MAX - (cues.length + empty);
    for (let m = cueRe.exec(folded); m !== null; m = cueRe.exec(folded)) {
      hits.push({ index: m.index, end: m.index + m[0].length, verb: m[1] as string });
      // Keep one extra hit past the cap so the last kept cue still gets its upper boundary before the next cue.
      if (hits.length > remaining) break;
      if (m[0].length === 0) cueRe.lastIndex += 1;
    }
    if (hits.length === 0) continue;
    for (let k = 0; k < hits.length && cues.length + empty < VOICE_CUES_MAX; k++) {
      const hit = hits[k] as { index: number; end: number; verb: string };
      const remind = hit.verb.startsWith('nhac') || hit.verb.startsWith('remind');
      // What follows the verb, up to the next cue or the end of its sentence, as said and folded (the same length).
      const at = hit.end;
      const limit = hits[k + 1]?.index ?? folded.length;
      let restFolded = folded.slice(at, limit);
      let rest = line.text.slice(at, at + restFolded.length);
      const stop = findSentenceEnd(rest, restFolded);
      if (stop !== -1) {
        restFolded = restFolded.slice(0, stop);
        rest = rest.slice(0, stop);
      }
      // A range taken out of the text is blanked with spaces of the same length in both copies, so every position found before stays valid.
      const take = (from: number, to: number) => {
        const blank = ' '.repeat(to - from);
        rest = `${rest.slice(0, from)}${blank}${rest.slice(to)}`;
        restFolded = `${restFolded.slice(0, from)}${blank}${restFolded.slice(to)}`;
      };
      // Every match of a keyword whose spelling, as said, is one the cue means.
      const keywordMatches = (pattern: RegExp, spellings: ReadonlySet<string>): KeywordMatch[] => {
        // A match runs to the end of its phrase, so the search restarts one character after each start: a keyword inside an earlier match ("chó cho anh Nam") is found as well.
        const found: KeywordMatch[] = [];
        const re = new RegExp(pattern.source, pattern.flags);
        for (let m = re.exec(restFolded); m !== null; m = re.exec(restFolded)) {
          const kw = m.indices?.[1];
          const phrase = m.indices?.[2];
          if (kw && phrase && spellings.has(rest.slice(kw[0], kw[1]).toLowerCase())) {
            const prev = found[found.length - 1];
            // Skip a sub-keyword that begins inside an already matched multi-word keyword (e.g. "cho" inside "giao cho").
            if (!prev || kw[0] >= prev.kwEnd) {
              found.push({ kwStart: kw[0], kwEnd: kw[1], phraseStart: phrase[0], phraseEnd: phrase[1] });
            }
          }
          re.lastIndex = m.index + 1;
        }
        return found;
      };
      const dueMatches = keywordMatches(DUE, DUE_WORDS);
      const ownerMatches = keywordMatches(OWNER, OWNER_WORDS);
      // The due clause: prefer the first match that parses to a calendar day, falling back to the first short date-like phrase, stopping at any later owner clause or separate due clause.
      let when = '';
      let whenDate: string | null = null;
      let selectedDue: { kwStart: number; end: number; when: string; whenDate: string | null } | null = null;
      let fallbackDue: { kwStart: number; end: number; when: string; whenDate: null } | null = null;
      for (let di = 0; di < dueMatches.length; di++) {
        const d = dueMatches[di] as KeywordMatch;
        let end = d.phraseEnd;
        for (const o of ownerMatches) {
          if (o.kwStart > d.kwStart && o.kwStart < end) {
            end = o.kwStart;
            break;
          }
        }
        for (let dj = di + 1; dj < dueMatches.length; dj++) {
          const d2 = dueMatches[dj] as KeywordMatch;
          if (d2.kwStart < end && rest.slice(d.phraseStart, d2.kwStart).trim() !== '') {
            end = d2.kwStart;
            break;
          }
        }
        if (end <= d.phraseStart) continue;
        const phrase = cleanTemplateText(rest.slice(d.phraseStart, end));
        if (phrase === '') continue;
        const day = parseWhen(phrase, meetingDay);
        if (day !== null) {
          selectedDue = { kwStart: d.kwStart, end, when: cut(phrase, ITEM_TEXT_MAX), whenDate: day };
          break;
        }
        if (!fallbackDue && phrase.split(/\s+/u).length <= WORDS_MAX && DATELIKE.test(fold(phrase))) {
          fallbackDue = { kwStart: d.kwStart, end, when: cut(phrase, ITEM_TEXT_MAX), whenDate: null };
        }
      }
      selectedDue = selectedDue ?? fallbackDue;
      if (selectedDue) {
        when = selectedDue.when;
        whenDate = selectedDue.whenDate;
        take(selectedDue.kwStart, selectedDue.end);
      } else {
        whenDate = parseWhen(rest, meetingDay);
      }
      // The owner: prefer an attendee match after "cho", "giao cho" or "for" (or right after a reminder verb), falling back to the first short honorific + name nobody answers to.
      let who = '';
      let whoUserId: string | null = null;
      let selectedOwner = false;
      let fallbackOwner: { kwStart: number; end: number; who: string } | null = null;
      for (let oi = 0; oi < ownerMatches.length; oi++) {
        const o = ownerMatches[oi] as KeywordMatch;
        let end = o.phraseEnd;
        if (selectedDue && selectedDue.kwStart > o.kwStart && selectedDue.kwStart < end) end = selectedDue.kwStart;
        const nextOwner = ownerMatches[oi + 1];
        if (nextOwner && nextOwner.kwStart < end) end = nextOwner.kwStart;
        if (end <= o.phraseStart) continue;
        const phrase = rest.slice(o.phraseStart, end);
        const matched = ownerPrefix(phrase, people);
        const spans = wordSpans(phrase);
        if (matched) {
          who = cut(cleanTemplateText(matched.said), ITEM_TEXT_MAX);
          whoUserId = matched.userId;
          take(o.kwStart, o.phraseStart + matched.to);
          selectedOwner = true;
          break;
        }
        const firstWord = spans[0];
        if (!fallbackOwner && spans.length > 1 && spans.length <= WORDS_MAX - 1 && firstWord && HONORIFIC.test(restFolded.slice(o.phraseStart + firstWord.from, o.phraseStart + firstWord.to))) {
          // An honorific and a name nobody answers to ("anh Tuấn") is kept as fallback if no later clause or reminder names a matched attendee; "cho khách" is no name and stays in the title.
          fallbackOwner = { kwStart: o.kwStart, end, who: cut(cleanTemplateText(phrase), ITEM_TEXT_MAX) };
        }
      }
      if (!selectedOwner && remind) {
        const start = restFolded.length - restFolded.trimStart().length;
        const words = wordSpans(rest.slice(start));
        const firstWord = words[0];
        if (words.length > 1 && firstWord && HONORIFIC.test(restFolded.slice(start + firstWord.from, start + firstWord.to))) {
          const matched = ownerPrefix(rest.slice(start), people);
          if (matched) {
            who = cut(cleanTemplateText(matched.said), ITEM_TEXT_MAX);
            whoUserId = matched.userId;
            take(start, start + matched.to);
            selectedOwner = true;
          }
        }
      }
      if (!selectedOwner && fallbackOwner) {
        who = fallbackOwner.who;
        take(fallbackOwner.kwStart, fallbackOwner.end);
      }
      // The title: what is left, without a lead-in ("rằng", "là", "nhé") and without a bare "việc này" that points at the line before.
      let tail = LEAD_IN.exec(restFolded)?.[0].length ?? 0;
      const pronoun = PRONOUN.exec(restFolded.slice(tail));
      if (pronoun) {
        tail += pronoun[0].length;
        tail += LEAD_IN.exec(restFolded.slice(tail))?.[0].length ?? 0;
      }
      let title = squash(rest.slice(tail));
      if (title === '' && k === 0) {
        const before = lines[i - 1];
        title = before && !isCue(before.text) ? squash(normalizeCueText(before.text)) : '';
      }
      title = cut(title, ITEM_TITLE_MAX);
      if (title === '') {
        empty += 1;
        continue;
      }
      cues.push({ seconds: line.seconds, title, who, whoUserId, when, whenDate });
    }
  }
  return { cues, empty };
}

interface VoiceCueMeetingRow {
  id: string;
  recorder_user_id: string;
  started_at: Date | string | null;
}

async function readVoiceCueMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<VoiceCueMeetingRow> {
  const row = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', 'started_at', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!row || (row.text_day !== null && dayText(row.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return { id: row.id, recorder_user_id: row.recorder_user_id, started_at: row.started_at };
}

async function lockRecorderMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
): Promise<VoiceCueMeetingRow> {
  try {
    await lockMeeting(trx, orgId, meetingId);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
      // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
      // Re-read without a row lock to distinguish a non-recorder or concurrent recorder transfer
      // on a still-readable unexpired meeting (403 FORBIDDEN) from missing, unreadable, or expired (404).
      const readable = await readVoiceCueMeeting(trx, orgId, meetingId, now);
      if (readable.recorder_user_id !== userId) throw recorderOnly();
    }
    throw error;
  }
  const row = await readVoiceCueMeeting(trx, orgId, meetingId, now);
  if (row.recorder_user_id !== userId) throw recorderOnly();
  return row;
}

async function readStageSegments(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  stage: TranscriptStage,
) {
  return trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .select([sql<string>`s.start_seconds::text`.as('start_text'), 's.text'])
    .where('s.org_id', '=', orgId)
    .where('s.meeting_id', '=', meetingId)
    .where('s.stage', '=', stage)
    .orderBy('s.start_seconds')
    .orderBy('s.id')
    .limit(VOICE_CUE_SEGMENTS_MAX)
    .execute();
}

export const voiceCueDraft = defineCommand({
  name: 'meetings.voice_cue.draft',
  input: zVoiceCueDraft,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // Hold the meeting row FOR NO KEY UPDATE first (in the order a publish and a re-transcription take it),
    // then re-check existence, recorder ownership, and text retention against ctx.now so concurrent delete,
    // recorder transfer, or retention expiry fails closed.
    const row = await lockRecorderMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now);
    // The lines the recorder reads: their draft, else what is published (a draft replaces the published lines it was made from, so the two are not read together).
    let stage = await readingStage(ctx.trx, ctx.orgId, input.meetingId);
    let segments = await readStageSegments(ctx.trx, ctx.orgId, input.meetingId, stage);
    if (stage === 'draft' && segments.length === 0) {
      stage = 'published';
      segments = await readStageSegments(ctx.trx, ctx.orgId, input.meetingId, stage);
    }
    const lines = segments.map((s) => ({ seconds: Number(s.start_text), text: s.text }));
    const people = lines.length > 0 ? await attendeeNames(ctx, input.meetingId, userId) : [];
    const meetingDay = vnDay(parseFiniteDate(row.started_at) ?? now);
    const found = findVoiceCues(lines, people, meetingDay);

    let created = 0;
    let duplicate = 0;
    let full = 0;
    if (found.cues.length > 0) {
      // One item for a cue: a line that already had an item of this kind before this click is not made again (two cues that start in the same second are both made).
      const have = await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select('transcript_seconds')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where(sql<boolean>`flags @> ${JSON.stringify([VOICE_CUE_FLAG])}::jsonb`)
        .orderBy('created_at')
        .orderBy('id')
        .limit(ITEMS_PER_MEETING_MAX)
        .execute();
      const seen = new Set(have.flatMap((r) => (r.transcript_seconds === null ? [] : [r.transcript_seconds])));
      const kept = await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .executeTakeFirstOrThrow();
      let room = Math.max(0, ITEMS_PER_MEETING_MAX - kept.n);
      const toInsert: Array<{ cue: VoiceCue; seconds: number }> = [];
      for (const cue of found.cues) {
        const storedSeconds = Math.min(cue.seconds, ACTION_ITEM_SECONDS_MAX);
        if (seen.has(storedSeconds)) {
          duplicate += 1;
          continue;
        }
        if (room === 0) {
          full += 1;
          continue;
        }
        toInsert.push({ cue, seconds: storedSeconds });
        room -= 1;
      }
      if (toInsert.length > 0) {
        const batch = toInsert.map(({ cue, seconds }) => {
          const flags = [...new Set<string>([...itemFlags(cue.title), VOICE_CUE_FLAG])];
          return {
            org_id: ctx.orgId,
            meeting_id: input.meetingId,
            title: cue.title,
            who_drafted: itemFlags(cue.who).length > 0 ? '' : cue.who,
            who_parsed: cue.whoUserId,
            when_drafted: itemFlags(cue.when).length > 0 ? '' : cue.when,
            when_parsed: cue.whenDate,
            transcript_seconds: seconds,
            stage: 'draft' as const,
            flags: sql<string>`${JSON.stringify(flags)}::jsonb`,
            tainted: true,
          };
        });
        await ctx.trx.insertInto('ludy_meetings.action_item').values(batch).execute();
        created = batch.length;
      }
    }
    const answer = { meetingId: input.meetingId, found: found.cues.length + found.empty, created, duplicate, empty: found.empty, full };
    ctx.audit({ meetingId: input.meetingId, found: answer.found, created, duplicate, empty: found.empty, full });
    return zVoiceCueDrafted.parse(answer);
  },
});

export const voiceCueCommands = [voiceCueDraft];
