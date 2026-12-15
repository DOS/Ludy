// SPDX-License-Identifier: AGPL-3.0-only
// "Kiểm tra trước khi chia sẻ ra ngoài" (#9049, ADR-0049): before the recorder turns on the read-only minutes link or sends the follow-up mail, the recorder's own Vy points at the lines of the PUBLISHED minutes
// (the summary sentences, the decisions and the action item titles) that an outsider should probably not read: another customer's price, pay or HR talk, a remark about one named person, an internal plan.
// Redaction (R1) finds a phone number, an address or a link; nothing found a sentence that is only internal.
//
// The model writes NO free text. Its whole answer is a list of `{index, category}`: the number of a line it was shown and a category of a fixed list. Code checks every pair (a strict shape, an exact category, an
// index that names a line, no line twice, at most SHARE_CHECK_FLAGS_MAX) and shows the line from the published rows next to a fixed label, so there is no word of the model's to hold an invented link or contact.
// An answer that fails any check is one failure ("Vy chưa kiểm tra được"), never "nothing found". Nothing is stored (the run's result row holds counts only) and nothing is sent: the recorder decides.
import { z } from 'zod';
import { holdsContactDetail } from './contact-detail.ts';
import { zBriefStatus } from './meeting-brief.ts';
import { zId } from './schemas.ts';

// What the model reads at most: the first lines of the published minutes, so one call stays small. `more` says the minutes were longer.
export const SHARE_CHECK_LINES_MAX = 80;
export const SHARE_CHECK_LINE_CHARS = 300;
export const SHARE_CHECK_FLAGS_MAX = 8;
// The most lines kept out that a count says; a larger number is shown as this (a count that is never allowed to make an answer fail to parse).
export const SHARE_CHECK_SKIPPED_MAX = 1000;
export const SHARE_CHECK_ESTIMATE = { inputTokens: 2_000, outputTokens: 120 } as const;

// The categories a line can be flagged with. The names are code's; the words the recorder reads are the labels of the screen (fixed text in the message catalogs), and the label names the line, never a judgment of a person.
export const SHARE_CHECK_CATEGORIES = ['internal_price', 'people_hr', 'about_person', 'internal_plan', 'other'] as const;
export const zShareCheckCategory = z.enum(SHARE_CHECK_CATEGORIES);
export type ShareCheckCategory = z.infer<typeof zShareCheckCategory>;

export const SHARE_CHECK_LINE_KINDS = ['summary', 'decision', 'item'] as const;
export const zShareCheckKind = z.enum(SHARE_CHECK_LINE_KINDS);
export type ShareCheckKind = z.infer<typeof zShareCheckKind>;

export const zShareCheckStatus = z.strictObject({
  meetingId: zId,
  // False when there is nothing to check or the caller may not: not published, no line left after the contact rule, or the caller is not the recorder (the button is then not shown).
  ready: z.boolean(),
  notReadyReason: z.enum(['not_published', 'empty', 'not_recorder']).nullable(),
  // How many lines Vy would read, and how many the contact rule keeps out (read them yourself), and whether the minutes were longer than Vy reads.
  lines: z.number().int().min(0).max(SHARE_CHECK_LINES_MAX),
  skipped: z.number().int().min(0).max(SHARE_CHECK_SKIPPED_MAX),
  more: z.boolean(),
  // Whether the caller's own Vy may be asked now, and if not why. There is no code-built check: without AI the button is not shown.
  available: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget']).nullable(),
  estimate: zBriefStatus.shape.estimate,
});
export type ShareCheckStatus = z.infer<typeof zShareCheckStatus>;

// One flagged line as the screen shows it: the number and the text are the published row's (code's), the category is the model's pick from the fixed list.
export const zShareCheckFlag = z.strictObject({
  n: z.number().int().min(1).max(SHARE_CHECK_LINES_MAX),
  kind: zShareCheckKind,
  text: z.string().min(1).max(SHARE_CHECK_LINE_CHARS),
  category: zShareCheckCategory,
});
export type ShareCheckFlag = z.infer<typeof zShareCheckFlag>;

export const zShareCheckAnswer = z.strictObject({
  // checked: the answer held up and `flags` is what Vy pointed at (possibly nothing, which is not "safe"). failed: Vy could not check (the model failed, or its answer broke a rule); `flags` is empty then.
  state: z.enum(['checked', 'failed']),
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  flags: z.array(zShareCheckFlag).max(SHARE_CHECK_FLAGS_MAX),
  // How many lines Vy read, how many the contact rule kept out, and whether the minutes were longer than Vy reads: the screen says so, so "nothing found" is never read as "all clear".
  checked: z.number().int().min(0).max(SHARE_CHECK_LINES_MAX),
  skipped: z.number().int().min(0).max(SHARE_CHECK_SKIPPED_MAX),
  more: z.boolean(),
});
export type ShareCheckAnswer = z.infer<typeof zShareCheckAnswer>;

export interface ShareCheckLine {
  // Counting from 1: the number a flag names.
  n: number;
  kind: ShareCheckKind;
  text: string;
}

// The published text for the check, read by code as the recorder: the lines Vy is given, the count of lines kept out, and whether the minutes were longer than the cap.
export const zShareCheckFacts = z.strictObject({
  meetingId: zId,
  language: z.enum(['vi', 'en']),
  lines: z.array(z.strictObject({ n: z.number().int().min(1).max(SHARE_CHECK_LINES_MAX), kind: zShareCheckKind, text: z.string().min(1).max(SHARE_CHECK_LINE_CHARS) })).max(SHARE_CHECK_LINES_MAX),
  skipped: z.number().int().min(0).max(SHARE_CHECK_SKIPPED_MAX),
  more: z.boolean(),
});
export type ShareCheckFacts = z.infer<typeof zShareCheckFacts>;

export const zShareCheckStarted = z.strictObject({
  meetingId: zId,
  runId: zId,
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The pure code both sides use
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

// A line on one line, no control or format character, cut so that it is at most SHARE_CHECK_LINE_CHARS UTF-16 units long (the unit `z.string().max()` counts; an emoji is two), never between the two halves of a surrogate
// pair, with an ellipsis when cut.
export function shareCheckFlat(value: string): string {
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  if (flat.length <= SHARE_CHECK_LINE_CHARS) return flat;
  let end = SHARE_CHECK_LINE_CHARS - 1;
  const last = flat.charCodeAt(end - 1);
  // A high surrogate at the end of the cut has lost its low half: leave it out.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${flat.slice(0, end).trimEnd()}\u2026`;
}

// The sentences of one paragraph, as written (not flattened, not cut): a sentence end followed by a space starts a new one. A scan, no pattern with a repeated class at its end.
function rawSentencesOf(paragraph: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < paragraph.length; i += 1) {
    const char = paragraph.charAt(i);
    if ((char === '.' || char === '!' || char === '?') && /\s/u.test(paragraph.charAt(i + 1))) {
      out.push(paragraph.slice(start, i + 1));
      start = i + 1;
    }
  }
  out.push(paragraph.slice(start));
  return out;
}

// The sentences of a summary: a line break or a sentence end followed by a space starts a new one.
export function shareCheckSentences(summary: string): string[] {
  return summary
    .split(/\r?\n/u)
    .flatMap(rawSentencesOf)
    .map(shareCheckFlat)
    .filter((text) => text !== '');
}

// The text as stored and as it would be sent (flattened, NFKC): a contact detail that only shows once the text is flattened is found before the line is given to the model.
const holdsContact = (text: string): boolean => holdsContactDetail(text) || holdsContactDetail(text.normalize('NFKC'));

// The text as stored and as it would be sent (flattened, NFKC), joined by a space and by nothing: a number split by a sentence end or a line break ("SĐT: 090. 1234567", "0901" then a new line "234567") shows
// when the pieces are read together.
const holdsContactJoined = (a: string, b: string): boolean => holdsContact(`${a} ${b}`) || holdsContact(`${a}${b}`);

/**
 * The summary sentences that may be given, and how many were kept out. A contact detail that a split hides is found before the split is cut or given: a sentence is kept out when it holds one, when it makes one with
 * the sentence before it or after it (read together, with a space and with none), or when the paragraph it is in holds one as a whole (then every sentence of that paragraph goes). Each sentence is read as written,
 * before the cut at SHARE_CHECK_LINE_CHARS. Pure.
 */
function summaryLines(summary: string): { texts: string[]; skipped: number } {
  const sentences: Array<{ raw: string; paragraph: number }> = [];
  const paragraphs = summary.split(/\r?\n/u);
  paragraphs.forEach((paragraph, index) => {
    for (const raw of rawSentencesOf(paragraph)) if (shareCheckFlat(raw) !== '') sentences.push({ raw, paragraph: index });
  });
  const heldByParagraph = new Set(paragraphs.flatMap((paragraph, index) => (holdsContact(paragraph) ? [index] : [])));
  const texts: string[] = [];
  let skipped = 0;
  sentences.forEach((sentence, i) => {
    const before = sentences[i - 1];
    const after = sentences[i + 1];
    const hidden =
      holdsContact(sentence.raw) ||
      heldByParagraph.has(sentence.paragraph) ||
      (before !== undefined && holdsContactJoined(before.raw, sentence.raw)) ||
      (after !== undefined && holdsContactJoined(sentence.raw, after.raw));
    if (hidden) skipped += 1;
    else texts.push(sentence.raw);
  });
  return { texts, skipped };
}

/**
 * The lines Vy is given from the published minutes, numbered from 1: the summary sentences, then the decisions, then the action item titles, each on one line. A line that holds a contact detail (a phone number, an
 * address or a link, read as stored and flattened) is never given to the model: it is counted in `skipped`, and the recorder is told to read those lines. At most SHARE_CHECK_LINES_MAX lines are kept; `more` says there
 * were more. Pure.
 */
export function shareCheckLines(source: { summary: string; decisions: readonly string[]; items: readonly string[] }): { lines: ShareCheckLine[]; skipped: number; more: boolean } {
  const lines: ShareCheckLine[] = [];
  let skipped = 0;
  let more = false;
  const take = (kind: ShareCheckKind, texts: readonly string[]): void => {
    for (const raw of texts) {
      const text = shareCheckFlat(raw);
      if (text === '') continue;
      if (holdsContact(text) || holdsContact(raw)) {
        skipped += 1;
        continue;
      }
      if (lines.length >= SHARE_CHECK_LINES_MAX) {
        more = true;
        continue;
      }
      lines.push({ n: lines.length + 1, kind, text });
    }
  };
  const summary = summaryLines(source.summary);
  skipped += summary.skipped;
  take('summary', summary.texts);
  take('decision', source.decisions);
  take('item', source.items);
  return { lines, skipped: Math.min(skipped, SHARE_CHECK_SKIPPED_MAX), more };
}
