// SPDX-License-Identifier: AGPL-3.0-only
// Chapters ("Mục lục") of a meeting (#3844, ADR-0049 stage A): a short title and the second of the transcript line it starts at. Typed by the recorder (the recorder's own Vy fills the same table
// in a later step), shown to the meeting's readers once published. A title is plain text of one line: at most 80 characters, and no email address or run of eight or more digits (a chapter names a part of the
// meeting, not a person's contact). The personal-data finder and erasure reach a title anyway, as they reach the title of a meeting: nothing there rests on this rule.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const CHAPTERS_MAX = 20;
export const CHAPTER_TITLE_MAX = 80;
// The seconds a transcript line may start at: a day.
export const CHAPTER_SECOND_MAX = 86_400;

// Sorted inclusive [start, end] pairs for Unicode General Category Nd (decimal digits).
const UNICODE_DECIMAL_DIGIT_RANGES: readonly number[] = [
  0x30, 0x39, 0x660, 0x669, 0x6f0, 0x6f9, 0x7c0, 0x7c9, 0x966, 0x96f, 0x9e6, 0x9ef, 0xa66, 0xa6f, 0xae6, 0xaef,
  0xb66, 0xb6f, 0xbe6, 0xbef, 0xc66, 0xc6f, 0xce6, 0xcef, 0xd66, 0xd6f, 0xde6, 0xdef, 0xe50, 0xe59, 0xed0, 0xed9,
  0xf20, 0xf29, 0x1040, 0x1049, 0x1090, 0x1099, 0x17e0, 0x17e9, 0x1810, 0x1819, 0x1946, 0x194f, 0x19d0, 0x19d9,
  0x1a80, 0x1a89, 0x1a90, 0x1a99, 0x1b50, 0x1b59, 0x1bb0, 0x1bb9, 0x1c40, 0x1c49, 0x1c50, 0x1c59, 0xa620, 0xa629,
  0xa8d0, 0xa8d9, 0xa900, 0xa909, 0xa9d0, 0xa9d9, 0xa9f0, 0xa9f9, 0xaa50, 0xaa59, 0xabf0, 0xabf9, 0xff10, 0xff19,
  0x104a0, 0x104a9, 0x10d30, 0x10d39, 0x10d40, 0x10d49, 0x11066, 0x1106f, 0x110f0, 0x110f9, 0x11136, 0x1113f,
  0x111d0, 0x111d9, 0x112f0, 0x112f9, 0x11450, 0x11459, 0x114d0, 0x114d9, 0x11650, 0x11659, 0x116c0, 0x116c9,
  0x116d0, 0x116e3, 0x11730, 0x11739, 0x118e0, 0x118e9, 0x11950, 0x11959, 0x11bf0, 0x11bf9, 0x11c50, 0x11c59,
  0x11d50, 0x11d59, 0x11da0, 0x11da9, 0x11de0, 0x11de9, 0x11f50, 0x11f59, 0x16130, 0x16139, 0x16a60, 0x16a69,
  0x16ac0, 0x16ac9, 0x16b50, 0x16b59, 0x16d70, 0x16d79, 0x1ccf0, 0x1ccf9, 0x1d7ce, 0x1d7ff, 0x1e140, 0x1e149,
  0x1e2f0, 0x1e2f9, 0x1e4f0, 0x1e4f9, 0x1e5f1, 0x1e5fa, 0x1e950, 0x1e959, 0x1fbf0, 0x1fbf9,
];

function isUnicodeDecimalDigit(cp: number): boolean {
  if (cp >= 0x30 && cp <= 0x39) return true;
  if (cp < 0x80) return false;
  let lo = 0;
  let hi = (UNICODE_DECIMAL_DIGIT_RANGES.length >>> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = UNICODE_DECIMAL_DIGIT_RANGES[mid * 2] as number;
    const end = UNICODE_DECIMAL_DIGIT_RANGES[mid * 2 + 1] as number;
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

// Exact Hermes-safe match for INVISIBLE_PATTERN in ./invisible-chars.ts (preserves variation selectors U+FE00..U+FE0F).
function isInvisibleOrControlCode(code: number): boolean {
  return (
    code <= 0x001f ||
    (code >= 0x007f && code <= 0x009f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0x1d173 && code <= 0x1d17a) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function hasControlOrLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      if (isInvisibleOrControlCode(cp)) return true;
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    if (isInvisibleOrControlCode(unit)) return true;
  }
  return false;
}

function isContactSeparator(cp: number): boolean {
  return (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x2e ||
    cp === 0x28 ||
    cp === 0x29 ||
    cp === 0x2b ||
    cp === 0x2d ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    (cp >= 0x2010 && cp <= 0x2015) ||
    cp === 0x2212 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function hasContactDigitRun(folded: string): boolean {
  let digits = 0;
  for (let i = 0; i < folded.length; i += 1) {
    const unit = folded.charCodeAt(i);
    let cp = unit;
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < folded.length) {
      const low = folded.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (isUnicodeDecimalDigit(cp)) {
      digits += 1;
      if (digits >= 8) return true;
    } else if (digits > 0 && !isContactSeparator(cp)) {
      digits = 0;
    }
  }
  return false;
}

function stripVariationSelectors(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xfe00 && unit <= 0xfe0f) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (cp >= 0xe0100 && cp <= 0xe01ef) {
          dirty = true;
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
      }
    }
  }
  if (!dirty) return text;
  return out + text.slice(chunkStart);
}

// Why a title is refused, a fixed word, or null when it is fine: it is trimmed by the caller first.
// The characters a title never holds: the invisible-character class of ./invisible-chars.ts (the class of the minutes templates' CHECK and of the database's CHECK on this table), beside the line
// breaks that 'multiline' names, and a lone surrogate.
export type ChapterTitleProblem = 'empty' | 'too_long' | 'multiline' | 'control' | 'contact';
export function chapterTitleProblem(title: string): ChapterTitleProblem | null {
  if (typeof title !== 'string' || title.length === 0) return 'empty';
  if (Array.from(title).length > CHAPTER_TITLE_MAX) return 'too_long';
  if (/[\r\n\u2028\u2029]/.test(title)) return 'multiline';
  if (hasControlOrLoneSurrogate(title)) return 'control';
  // An email address (any @), or eight or more Unicode decimal digits however they are separated (spaces, dots, dashes, brackets, a plus): a phone number, a tax code, a national ID, an account.
  // Strip variation selectors before NFKC folding so U+FE0F cannot split a digit run or address while emoji variation selectors stay allowed in clean titles.
  const folded = stripVariationSelectors(title).normalize('NFKC');
  if (folded.includes('@') || hasContactDigitRun(folded)) return 'contact';
  return null;
}

export const zChapterInput = z.strictObject({
  title: z.string().min(1).max(CHAPTER_TITLE_MAX * 2),
  startSeconds: z.number().int().min(0).max(CHAPTER_SECOND_MAX),
});
export type ChapterInput = z.infer<typeof zChapterInput>;

// The recorder's set: it replaces the draft chapters of the meeting. An empty list deletes the draft. The seconds must be the starts of real lines of the transcript, each once.
// `basedOn` is the `draftVersion` of the chapters the form loaded: a save over a draft set that has changed since (a redaction, an erase, the model's new draft, another tab) is refused, DRAFT_STALE (#5926). Left out, the save replaces the draft as it always did.
export const zChaptersSave = z.strictObject({ meetingId: zId, chapters: z.array(zChapterInput).max(CHAPTERS_MAX), basedOn: z.string().max(80).optional() });
export const zChaptersSaved = z.strictObject({ meetingId: zId, chapters: z.number().int().min(0).max(CHAPTERS_MAX) });

export const zChapter = z.strictObject({
  id: zId,
  position: z.number().int().min(1).max(CHAPTERS_MAX),
  title: z.string(),
  startSeconds: z.number().int().min(0).max(CHAPTER_SECOND_MAX),
  // True while the title is the model's, unedited: only the recorder's own draft can be (a reader sees published rows, never tainted).
  tainted: z.boolean(),
});
export type Chapter = z.infer<typeof zChapter>;

// What the caller reads: the recorder both stages, a reader of the meeting the published set only (the table's row policy decides, the draft is empty for anyone else).
// `draftVersion` names the draft set as it is now (how many chapters and when the last one changed; empty for a reader and when there is no draft): what a form sends back as `basedOn` (#5926).
export const zChapters = z.strictObject({ meetingId: zId, draft: z.array(zChapter), published: z.array(zChapter), draftVersion: z.string().max(80).optional() });
export type Chapters = z.infer<typeof zChapters>;

// What a finished chapters run stores for the recorder (private to them, read back strictly by the copy): the checked chapters and how many the checks removed.
export const zChaptersResult = z.strictObject({
  chapters: z.array(z.strictObject({ title: z.string().min(1).max(CHAPTER_TITLE_MAX), startSeconds: z.number().int().min(0).max(CHAPTER_SECOND_MAX) })).min(1).max(CHAPTERS_MAX),
  dropped: z.number().int().min(0),
  // A hash of the transcript lines the run was made from, set by the route that stores the result (#5922); the copy refuses a run made from text that is not the transcript as it is now.
  sourceKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type ChaptersResult = z.infer<typeof zChaptersResult>;

// The recorder's click that copies a finished run into their draft (born as the model's text, not yet read).
export const zChaptersCopy = z.strictObject({ meetingId: zId, runId: zId });
export const zChaptersCopied = z.strictObject({ meetingId: zId, chapters: z.number().int().min(0).max(CHAPTERS_MAX), dropped: z.number().int().min(0) });
