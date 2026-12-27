// SPDX-License-Identifier: AGPL-3.0-only
// Ask across meetings (Meetings A3, #3161, plan docs/plan/meetings-integrations.md section 4.2). A box above the meetings list: the member types a question; the lines the member's own
// search finds (the L2 search, row security on every line) go to one model call as the member's own Vy (feature meetings.ask); every sentence of the answer cites a numbered line, and
// code checks the citations before anything shows. Nothing of the answer is stored and nothing is sent.
//
// This file holds the shapes of the route and the pure words-from-a-question step both sides use. No model call, database or network access here.
import { z } from 'zod';
import { zId } from './schemas.ts';
import { MEETING_SEARCH_QUERY_MAX, zMeetingSearchHit } from './meetings.ts';

export const ASK_QUESTION_MIN = 6;
export const ASK_QUESTION_MAX = 300;
// What goes to the model: at most 40 lines from at most 8 meetings (plan section 4.2); an answer is two to six sentences.
export const ASK_LINES_MAX = 40;
export const ASK_MEETINGS_MAX = 8;
export const ASK_SENTENCES_MAX = 6;
// The plain hit list shown when the answer has no valid citation, or the model could not be used.
export const ASK_HITS_MAX = 20;
export const ASK_SENTENCE_CHARS_MAX = 600;
// What one question is expected to use, for the cost shown before the member asks: 40 lines of about 400 characters at about 2.5 characters a token, plus the instruction, and a short answer.
// An estimate, not a promise: the meter records what the provider reports.
export const ASK_ESTIMATE = { inputTokens: 6_800, outputTokens: 600 } as const;

// The status and the start take nothing: the question is read only by the lines query and the route.
export const zAskEmpty = z.strictObject({});

// What the question is limited to, besides the whole of the lines the member reads (#5980): `meetingId` is one meeting (#4815, the box on a meeting's page); `target` is one customer, a party (a contact) or a deal, and the
// question is then answered from the meetings linked to it that the member reads (the box on the contact page and on the deal page). The same run, meter key and checks as the question across meetings; the target adds no
// door: the meetings are the ones the member's own row security shows, linked to that party or deal. Both at once is refused.
// `thread` (#5980 step 2) is an Inbox conversation: `targetId` is the conversation id, and the SERVER turns it into the thread's customer, only when the caller reads the thread and its customer is verified
// (a person linked a contact, and an email thread's sender is one the receiving server vouched for). The client never sends the customer of a thread, so a sender nobody vouched for pulls no customer's meetings.
export const ASK_TARGET_KINDS = ['party', 'deal', 'thread'] as const;
export const zAskTarget = z.strictObject({ kind: z.enum(ASK_TARGET_KINDS), targetId: zId });
export type AskTarget = z.infer<typeof zAskTarget>;
// The window of a question (#9189, A3d, and #9236, A3e): which meetings are read by when they started, in Vietnam calendar days. `days30` and `days90` are the last 30 or 90 days, today included (as the
// customer voice card counts its month, #9050); `quarter` is this calendar quarter from its first day; `all` (or no window) is every meeting, as before. A window only narrows what is read: the
// meetings are still the ones the member's own row security shows, newest first. On one customer's meetings (A3d) at most ASK_MEETINGS_MAX of them are read; on the question across all the member's meetings (A3e)
// the member's search is paged newest first up to its reach of 200 hits.
export const ASK_WINDOWS = ['days30', 'days90', 'quarter', 'all'] as const;
export const zAskWindow = z.enum(ASK_WINDOWS);
export type AskWindow = z.infer<typeof zAskWindow>;

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;

function parseGregorianDay(value: unknown): { year: number; month: number; day: number } | null {
  if (typeof value !== 'string' || !DAY_RE.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  if (!Number.isFinite(probe.getTime())) return null;
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return { year, month, day };
}

/**
 * The first Vietnam calendar day (YYYY-MM-DD) a window reads, or null when it has no start (`all`, no window, or an invalid Gregorian `today`). `today` is the Vietnam calendar day now (YYYY-MM-DD). Pure: the days are counted on the calendar
 * date, so no time zone or clock enters here.
 */
export function askWindowStartDay(window: AskWindow | undefined, today: string): string | null {
  if (window !== 'days30' && window !== 'days90' && window !== 'quarter') return null;
  const parsed = parseGregorianDay(today);
  if (parsed === null) return null;
  const { year, month, day } = parsed;
  if (window === 'quarter') return `${String(year).padStart(4, '0')}-${String(Math.floor((month - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
  const back = window === 'days30' ? 29 : 89;
  const start = new Date(0);
  start.setUTCFullYear(year, month - 1, day - back);
  const startYear = start.getUTCFullYear();
  if (!Number.isFinite(start.getTime()) || startYear < 1 || startYear > 9999) return null;
  return `${String(startYear).padStart(4, '0')}-${String(start.getUTCMonth() + 1).padStart(2, '0')}-${String(start.getUTCDate()).padStart(2, '0')}`;
}

const askBase = z.strictObject({
  question: z.string().trim().min(ASK_QUESTION_MIN).max(ASK_QUESTION_MAX),
  meetingId: zId.optional(),
  target: zAskTarget.optional(),
  // With `target` (#9189) or with neither it nor `meetingId` (#9236): the window is a way to read less, never a new door. One meeting has no window.
  window: zAskWindow.optional(),
  // In-meeting live copilot (#12364): recorder-only opt-in reading live transcript lines, personal scratchpad/bookmarks, and pre-meeting context for one meeting.
  live: z.literal(true).optional(),
});
const windowWithTarget = (v: { window?: AskWindow | undefined; target?: unknown }): boolean => v.window === undefined || v.target !== undefined;
const windowNotWithMeeting = (v: { window?: AskWindow | undefined; meetingId?: string | undefined }): boolean => v.window === undefined || v.meetingId === undefined;
function checkLiveScope(
  v: { live?: true | undefined; meetingId?: string | undefined; target?: unknown; window?: AskWindow | undefined },
  ctx: z.RefinementCtx,
): void {
  if (v.live !== true) return;
  if (v.meetingId === undefined) {
    ctx.addIssue({ code: 'custom', path: ['meetingId'], message: 'Live meeting ask requires a meetingId' });
  }
  if (v.target !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['target'], message: 'Live meeting ask cannot be combined with a customer target' });
  }
  if (v.window !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['window'], message: 'Live meeting ask cannot be combined with a date window' });
  }
}
export const zAskInput = askBase
  .refine((v) => v.meetingId === undefined || v.target === undefined, { message: 'Ask about one meeting or one customer, not both' })
  .refine(windowNotWithMeeting, { message: 'A window does not go with one meeting' })
  .superRefine(checkLiveScope);
export type AskInput = z.infer<typeof zAskInput>;
// The plain list of the lines of one meeting or one customer's meetings (no model): one of `meetingId` and `target` is required, so the route is one bounded read of meetings the caller reads, never the cross-meeting search
// without the question box's budget.
export const zAskMeetingLinesInput = askBase
  .refine((v) => (v.meetingId === undefined) !== (v.target === undefined), { message: 'Name one meeting or one customer' })
  .refine(windowWithTarget, { message: 'A window needs a customer' })
  .superRefine(checkLiveScope);

// Whether Vy may be asked now, and why not: the deployment's switch is off (`off`), the member may not work with Vy (`forbidden`), a kill switch of the org, the module or the operator holds AI (`paused`), or this month's budget of the org or
// the meetings module is spent (`budget`). `estimate` is the cost of one question; null cost when the deployment sets no price. The amount left is not here: only an owner or an admin reads the
// budgets, through their existing read.
export const zAskStatus = z.strictObject({
  enabled: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget']).nullable(),
  estimate: z.strictObject({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0), cost: z.string().regex(/^\d+(?:\.\d+)?$/).nullable() }).nullable(),
});
export type AskStatus = z.infer<typeof zAskStatus>;

// `sources` are the lines the sentences cite, in the order they are first cited; a sentence names them by their index. Every source is a line the asker's own search found, which is a line they read.
export const zAskSentence = z.strictObject({
  text: z.string().min(1).max(ASK_SENTENCE_CHARS_MAX),
  sources: z.array(z.number().int().min(0).max(ASK_LINES_MAX - 1)).min(1).max(ASK_SENTENCES_MAX),
});
export type AskSentence = z.infer<typeof zAskSentence>;

// `answered`: at least one sentence has a valid citation. `none`: no sentence kept a valid citation, or nothing was found; `hits` is the plain hit list of the search. `failed`: the call could not be
// used (a fixed code); `hits` is still the plain list, so the member has what the search found.
export const ASK_STATES = ['answered', 'none', 'failed'] as const;
export const zAskAnswer = z.strictObject({
  state: z.enum(ASK_STATES),
  errorCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable(),
  sentences: z.array(zAskSentence).max(ASK_SENTENCES_MAX),
  sources: z.array(zMeetingSearchHit).max(ASK_LINES_MAX),
  hits: z.array(zMeetingSearchHit).max(ASK_HITS_MAX),
  // How many sentences code removed for want of a valid citation, a quoted phrase or a figure the cited lines hold.
  dropped: z.number().int().min(0).max(100),
  // True when the oldest meetings may have been left out of the window: a customer's meetings in it were more than ASK_MEETINGS_MAX (#9189), or the member's search used its whole reach of 200 hits before it came to the
  // window's first day (#9236); absent otherwise.
  meetingsCut: z.boolean().optional(),
});
export type AskAnswer = z.infer<typeof zAskAnswer>;

// What the module reads for a question: the lines the member's own search found, in the order they are given to the model (at most ASK_LINES_MAX from at most ASK_MEETINGS_MAX meetings).
// `cut` says the same as the answer's `meetingsCut` (#9189, #9236); absent otherwise.
export const zAskLines = z.strictObject({ lines: z.array(zMeetingSearchHit).max(ASK_LINES_MAX), cut: z.boolean().optional() });
export type AskLines = z.infer<typeof zAskLines>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The words of a question
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// Words that say nothing about what to look for in Vietnamese or English; compared after folding (lower case, Vietnamese marks and đ removed), the way the search folds what it is given.
const STOP_WORDS = new Set<string>([
  // Vietnamese, folded. Only words that are function words whatever the marks: not "hop" (hợp đồng), "chi", "ma" (mã), "the" (thẻ), "ban" (bàn), "chung", "qua" (quà), "minh" (a name), "noi", "on", "long".
  'la', 'va', 'cua', 'cho', 'co', 'khong', 'duoc', 'da', 'dang', 'se', 'nhu', 'nao', 'gi', 'sao', 'bao', 'nhieu', 'may', 'khi', 'o', 'dau', 'ai', 'cac', 'nhung', 'mot', 'hai',
  'nay', 'kia', 'do', 'thi', 'de', 'voi', 'trong', 'ngoai', 'tren', 'duoi', 'tu', 'den', 've', 'theo', 'hay', 'hoac', 'vi', 'nen', 'cung', 'con', 'roi', 'luon', 'rat', 'lai', 'nua',
  'toi', 'anh', 'em', 'cuoc', 'xin',
  // English.
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'what', 'which', 'who', 'whom', 'when', 'where', 'why', 'how', 'much', 'many', 'of', 'to', 'in', 'on', 'at', 'for',
  'and', 'or', 'with', 'about', 'from', 'by', 'it', 'its', 'this', 'that', 'these', 'those', 'we', 'you', 'they', 'i', 'me', 'my', 'our', 'your', 'their', 'meeting', 'meetings', 'said', 'say', 'tell',
]);

const MAX_WORDS_SCAN = 10_000;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isWhitespaceControlOrLineSep(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x85 || code === 0x2028 || code === 0x2029;
}

function isNonWhitespaceControl(code: number): boolean {
  return (code < 0x20 && (code < 0x09 || code > 0x0d)) || (code >= 0x7f && code <= 0x9f && code !== 0x85);
}

// Hermes-safe classifier for zero-width, BiDi, invisible filler, and tag format characters.
function isStrippedInvisibleCode(code: number): boolean {
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

// Hermes-safe combining-mark classifier (no Unicode property-escape regexes).
function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x0483 && code <= 0x0489) ||
    (code >= 0x0591 && code <= 0x05bd) ||
    code === 0x05bf ||
    code === 0x05c1 ||
    code === 0x05c2 ||
    code === 0x05c4 ||
    code === 0x05c5 ||
    code === 0x05c7 ||
    (code >= 0x0610 && code <= 0x061a) ||
    (code >= 0x064b && code <= 0x065f) ||
    code === 0x0670 ||
    (code >= 0x06d6 && code <= 0x06dc) ||
    (code >= 0x06df && code <= 0x06e4) ||
    code === 0x06e7 ||
    code === 0x06e8 ||
    (code >= 0x06ea && code <= 0x06ed) ||
    code === 0x0e31 ||
    (code >= 0x0e34 && code <= 0x0e3a) ||
    (code >= 0x0e47 && code <= 0x0e4e) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    (code >= 0xfe20 && code <= 0xfe2f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

// Hermes-safe Unicode number classifier (ASCII digits, decimal digits across scripts, fullwidth digits, vulgar/superscript/Roman numerals).
function isNumberCode(code: number): boolean {
  if (code >= 0x30 && code <= 0x39) return true;
  if (code < 0x80) return false;
  return (
    code === 0x00b2 ||
    code === 0x00b3 ||
    code === 0x00b9 ||
    (code >= 0x00bc && code <= 0x00be) ||
    (code >= 0x0660 && code <= 0x0669) ||
    (code >= 0x06f0 && code <= 0x06f9) ||
    (code >= 0x07c0 && code <= 0x07c9) ||
    (code >= 0x0966 && code <= 0x096f) ||
    (code >= 0x09e6 && code <= 0x09ef) ||
    (code >= 0x0a66 && code <= 0x0a6f) ||
    (code >= 0x0ae6 && code <= 0x0aef) ||
    (code >= 0x0b66 && code <= 0x0b6f) ||
    (code >= 0x0be6 && code <= 0x0bef) ||
    (code >= 0x0c66 && code <= 0x0c6f) ||
    (code >= 0x0ce6 && code <= 0x0cef) ||
    (code >= 0x0d66 && code <= 0x0d6f) ||
    (code >= 0x0de6 && code <= 0x0def) ||
    (code >= 0x0e50 && code <= 0x0e59) ||
    (code >= 0x0ed0 && code <= 0x0ed9) ||
    (code >= 0x0f20 && code <= 0x0f29) ||
    (code >= 0x1040 && code <= 0x1049) ||
    (code >= 0x1090 && code <= 0x1099) ||
    (code >= 0x17e0 && code <= 0x17e9) ||
    (code >= 0x1810 && code <= 0x1819) ||
    (code >= 0x2160 && code <= 0x2188) ||
    (code >= 0xff10 && code <= 0xff19) ||
    (code >= 0x1d7ce && code <= 0x1d7ff)
  );
}

// Hermes-safe Unicode letter classifier (ASCII fast path, cased Unicode letters, and caseless script letter ranges).
function isLetterChar(ch: string, code: number): boolean {
  if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) return true;
  if (code < 0x80) return false;
  if (code >= 0x24b6 && code <= 0x24e9) return false;
  if (code >= 0x2160 && code <= 0x2188) return false;
  if (ch.toLowerCase() !== ch.toUpperCase()) return true;
  return (
    code === 0x00aa ||
    code === 0x00ba ||
    code === 0x01bb ||
    (code >= 0x01c0 && code <= 0x01c3) ||
    code === 0x0294 ||
    (code >= 0x02b0 && code <= 0x02c1) ||
    (code >= 0x02c6 && code <= 0x02d1) ||
    (code >= 0x02e0 && code <= 0x02e4) ||
    (code >= 0x05d0 && code <= 0x05ea) ||
    (code >= 0x05ef && code <= 0x05f2) ||
    (code >= 0x0620 && code <= 0x064a) ||
    code === 0x066e ||
    code === 0x066f ||
    (code >= 0x0671 && code <= 0x06d3) ||
    code === 0x06d5 ||
    code === 0x06ee ||
    code === 0x06ef ||
    (code >= 0x06fa && code <= 0x06fc) ||
    code === 0x06ff ||
    (code >= 0x0904 && code <= 0x0939) ||
    code === 0x093d ||
    code === 0x0950 ||
    (code >= 0x0958 && code <= 0x0961) ||
    (code >= 0x0971 && code <= 0x0980) ||
    (code >= 0x0e01 && code <= 0x0e30) ||
    code === 0x0e32 ||
    code === 0x0e33 ||
    (code >= 0x0e40 && code <= 0x0e46) ||
    (code >= 0x3005 && code <= 0x3007) ||
    (code >= 0x3041 && code <= 0x3096) ||
    (code >= 0x309d && code <= 0x309f) ||
    (code >= 0x30a1 && code <= 0x30fa) ||
    (code >= 0x30fc && code <= 0x30ff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff66 && code <= 0xffbe) ||
    (code >= 0xffc2 && code <= 0xffc7) ||
    (code >= 0xffca && code <= 0xffcf) ||
    (code >= 0xffd2 && code <= 0xffd7) ||
    (code >= 0xffda && code <= 0xffdc) ||
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

// Strip invisible fillers, BiDi/format controls, non-whitespace C0/C1 controls, and lone surrogates.
// Whitespace controls and Unicode line/paragraph separators become plain spaces so words stay separated.
// Linear fast path: returns `text` untouched with zero allocations when every code unit is printable ASCII.
function sanitizeAskText(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x20 && unit <= 0x7e) continue;
    if (isHighSurrogate(unit)) {
      if (i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (isLowSurrogate(low)) {
          const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
          if (isStrippedInvisibleCode(cp)) {
            dirty = true;
            out += text.slice(chunkStart, i);
            chunkStart = i + 2;
          }
          i += 1;
          continue;
        }
      }
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isLowSurrogate(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (isWhitespaceControlOrLineSep(unit)) {
      dirty = true;
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (isNonWhitespaceControl(unit) || isStrippedInvisibleCode(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

function prevCodePoint(text: string, end: number): { cp: number; size: number } {
  const last = text.charCodeAt(end - 1);
  if (isLowSurrogate(last) && end >= 2) {
    const prev = text.charCodeAt(end - 2);
    if (isHighSurrogate(prev)) {
      return { cp: ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000, size: 2 };
    }
  }
  return { cp: last, size: 1 };
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0 || text.length === 0) return '';
  if (text.length <= maxUnits) return text.trimEnd();
  let end = maxUnits;
  // Never cut inside a UTF-16 surrogate pair.
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  // Back off if the cut lands right before a combining mark so a cluster is not split.
  const nextCp = end < text.length ? (text.codePointAt(end) ?? -1) : -1;
  if (isCombiningMarkCode(nextCp)) {
    while (end > 0) {
      const prev = prevCodePoint(text, end);
      end -= prev.size;
      if (!isCombiningMarkCode(prev.cp)) break;
    }
  }
  return text.slice(0, end).trimEnd();
}

const FOLD_MARKS = /[\u0300-\u036f]/g;
/** Lower case, invisible fillers/controls/lone surrogates stripped, Vietnamese marks and đ removed: the way the search folds what it is given and what it stores. */
export const askFold = (text: string): string => {
  if (typeof text !== 'string' || text.length === 0) return '';
  return sanitizeAskText(text).normalize('NFD').replace(FOLD_MARKS, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
};

/**
 * The words to look for, from a question: letters and digits only, at least 3 characters (a number may be shorter), none a stop word, each once, strongest first (a figure first, then the
 * longer word), at most `max`. The words keep their own spelling (the search folds them itself); the stop-word test and the order use the folded spelling. Linear in the question's length.
 */
export function askKeywords(question: string, max = 6): string[] {
  if (typeof question !== 'string' || question.length === 0) return [];
  if (typeof max !== 'number' || !Number.isFinite(max)) return [];
  const limit = Math.floor(max);
  if (limit <= 0) return [];

  const cleaned = sanitizeAskText(question).normalize('NFC');
  const seen = new Set<string>();
  const words: Array<{ word: string; key: string; digits: boolean; index: number }> = [];

  let tokenStart = -1;
  let allDigits = true;

  const flush = (end: number): void => {
    if (tokenStart < 0) return;
    const raw = cleaned.slice(tokenStart, end);
    const digits = allDigits;
    tokenStart = -1;
    allDigits = true;
    if (raw === '') return;
    const key = askFold(raw);
    if (key === '') return;
    if (!digits && (key.length < 3 || STOP_WORDS.has(key))) return;
    if (seen.has(key)) return;
    seen.add(key);
    words.push({ word: raw, key, digits, index: words.length });
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const unit = cleaned.charCodeAt(i);
    if (unit < 0x80) {
      if (unit >= 0x30 && unit <= 0x39) {
        if (tokenStart < 0) {
          tokenStart = i;
          allDigits = true;
        }
      } else if ((unit >= 0x61 && unit <= 0x7a) || (unit >= 0x41 && unit <= 0x5a)) {
        if (tokenStart < 0) tokenStart = i;
        allDigits = false;
      } else {
        flush(i);
      }
      continue;
    }

    let step = 1;
    let cp = unit;
    if (isHighSurrogate(unit) && i + 1 < cleaned.length) {
      const low = cleaned.charCodeAt(i + 1);
      if (isLowSurrogate(low)) {
        cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    const ch = step === 2 ? cleaned.slice(i, i + 2) : (cleaned[i] as string);
    if (isNumberCode(cp)) {
      if (tokenStart < 0) {
        tokenStart = i;
        allDigits = true;
      }
    } else if (isLetterChar(ch, cp)) {
      if (tokenStart < 0) tokenStart = i;
      allDigits = false;
    } else {
      flush(i);
    }
    if (step === 2) i += 1;
  }
  flush(cleaned.length);

  // Strongest first: a figure, then a longer word, then the earlier in the question.
  words.sort((a, b) => Number(b.digits) - Number(a.digits) || b.key.length - a.key.length || a.index - b.index);
  return words.slice(0, limit).map((w) => w.word);
}

function boundQuery(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  return sliceUtf16Safe(trimmed, MEETING_SEARCH_QUERY_MAX);
}

/**
 * Passes the search is asked, in order: all the words together (the search wants every word, so a question with one word the lines never use finds nothing this way), then the `singles` strongest
 * together, then each of those alone. Every query is bounded to MEETING_SEARCH_QUERY_MAX without splitting surrogate pairs; a pass that repeats an earlier one is left out.
 */
export function askQueries(words: readonly string[], singles = 3): string[] {
  if (!safeIsArray(words)) return [];
  if (typeof singles !== 'number' || !Number.isFinite(singles)) return [];
  const singleCount = Math.floor(singles);
  if (singleCount <= 0) return [];

  let len: number;
  try {
    len = words.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return [];

  const scanLimit = Math.min(Math.floor(len), MAX_WORDS_SCAN);
  const cleanedWords: string[] = [];
  for (let i = 0; i < scanLimit; i += 1) {
    let raw: unknown;
    try {
      raw = words[i];
    } catch {
      continue;
    }
    if (typeof raw !== 'string') continue;
    const cleaned = sanitizeAskText(raw).normalize('NFC').replace(/\s+/gu, ' ').trim();
    if (cleaned !== '') cleanedWords.push(cleaned);
  }
  if (cleanedWords.length === 0) return [];

  const queries: string[] = [boundQuery(cleanedWords.join(' '))];
  const strongest = cleanedWords.slice(0, Math.min(singleCount, cleanedWords.length));
  if (cleanedWords.length > singleCount) queries.push(boundQuery(strongest.join(' ')));
  if (cleanedWords.length > 1) for (const word of strongest) queries.push(boundQuery(word));
  return [...new Set(queries)].filter((q) => q.length >= 2);
}

/** How many distinct non-empty words a line holds, after folding both (a word is held when the folded line contains it): the order the lines go to the model in, most relevant first. */
export function askRank(text: string, words: readonly string[]): number {
  if (typeof text !== 'string' || text.length === 0 || !safeIsArray(words)) return 0;
  const folded = askFold(text);
  if (folded.trim() === '') return 0;
  let len: number;
  try {
    len = words.length;
  } catch {
    return 0;
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return 0;

  const scanLimit = Math.min(Math.floor(len), MAX_WORDS_SCAN);
  const seen = new Set<string>();
  let held = 0;
  for (let i = 0; i < scanLimit; i += 1) {
    let word: unknown;
    try {
      word = words[i];
    } catch {
      continue;
    }
    if (typeof word !== 'string') continue;
    const term = askFold(word).trim();
    if (term === '' || seen.has(term)) continue;
    seen.add(term);
    if (folded.includes(term)) held += 1;
  }
  return held;
}

// The run the module starts for a question (an id the screen never sees): the member's own Vy run of the feature meetings.ask.
export const zAskStarted = z.strictObject({ runId: zId });
