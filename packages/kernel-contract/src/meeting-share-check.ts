// SPDX-License-Identifier: AGPL-3.0-only
// "Kiểm tra trước khi chia sẻ ra ngoài" (#9049, ADR-0049): before the recorder turns on the read-only minutes link or sends the follow-up mail, the recorder's own Vy points at the lines of the PUBLISHED minutes
// (the summary sentences, the decisions and the action item titles) that an outsider should probably not read: another customer's price, pay or HR talk, a remark about one named person, an internal plan.
// Redaction (R1) finds a phone number, an address or a link; nothing found a sentence that is only internal.
//
// The model writes NO free text. Its whole answer is a list of `{index, category}`: the number of a line it was shown and a category of a fixed list. Code checks every pair (a strict shape, an exact category, an
// index that names a line, no line twice, at most SHARE_CHECK_FLAGS_MAX) and shows the line from the published rows next to a fixed label, so there is no word of the model's to hold an invented link or contact.
// An answer that fails any check is one failure ("Vy chưa kiểm tra được"), never "nothing found". Nothing is stored (the run's result row holds counts only) and nothing is sent: the recorder decides.
import { z } from 'zod';
import { factFlat, factsHeldBack } from './meeting-fact-guard.ts';
import { zBriefStatus } from './meeting-brief.ts';
import { zId } from './schemas.ts';

// What the model reads at most: the first lines of the published minutes, so one call stays small. `more` says the minutes were longer.
// The most decisions, and the most action items, that the check reads at all (#9138): the neighbour rules run over every one that is read, so a meeting with thousands of them must not make the read last for seconds.
// More than that is `more`, the same word as for minutes longer than Vy reads, and the screen says the minutes were not all checked. `shareCheckLines` applies it when it is given `cap`.
export const SHARE_CHECK_SOURCE_MAX = 200;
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
// pair, with an ellipsis when cut (the shared guard's cut).
export const shareCheckFlat = (value: string): string => factFlat(value, SHARE_CHECK_LINE_CHARS, true);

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

/**
 * The lines Vy is given from the published minutes, numbered from 1: the summary sentences, then the decisions, then the action item titles, each on one line. A line that holds a contact detail (a phone number, an
 * address or a link, read as stored and flattened) is never given to the model, nor is one that makes a contact detail with a neighbour (a number or an address broken over lines or sentences, read together with a
 * space and with none) or whose paragraph holds one as a whole: the shared guard `factsHeldBack` decides, over the sentences as written, before the cut at SHARE_CHECK_LINE_CHARS. Such a line is counted in `skipped`,
 * and the recorder is told to read those lines. At most SHARE_CHECK_LINES_MAX lines are kept; `more` says there were more. Pure.
 */
/** How many facts at each edge of a cut list are held back (#9144): a contact detail can be cut over three facts, so one held fact at the edge is not enough. */
const CUT_EDGE_HELD = 2;

/** How `shareCheckLines` cuts the decisions and the action items it is given (#9138). */
export interface ShareCheckCap {
  /** The most decisions, and the most action items, that are read and may be given to the model. Up to two more of each are only read by the guard (a number or an address can be cut over three facts), never given. */
  sourceMax: number;
  /** The list was cut before it was given (the read stopped at a row limit): there are facts the guard did not see after its last one. */
  decisionsCut?: boolean;
  itemsCut?: boolean;
}

export function shareCheckLines(
  source: { summary: string; decisions: readonly string[]; items: readonly string[] },
  cap?: ShareCheckCap,
): { lines: ShareCheckLine[]; skipped: number; more: boolean } {
  // overflow: read by the guard, never given and never counted (the facts just past a cut list).
  const entries: Array<{ kind: ShareCheckKind; raw: string; paragraph: number; overflow: boolean }> = [];
  source.summary.split(/\r?\n/u).forEach((paragraph, index) => {
    for (const raw of rawSentencesOf(paragraph)) entries.push({ kind: 'summary', raw, paragraph: index, overflow: false });
  });
  const listCut = { decision: false, item: false };
  const add = (kind: 'decision' | 'item', list: readonly string[], flag: boolean | undefined): void => {
    const max = cap === undefined ? list.length : cap.sourceMax;
    list.slice(0, max).forEach((raw) => entries.push({ kind, raw, paragraph: -1, overflow: false }));
    // Two more facts are read past the cut, so that a number or an address that ends there is seen whole.
    if (cap !== undefined) list.slice(max, max + 2).forEach((raw) => entries.push({ kind, raw, paragraph: -1, overflow: true }));
    listCut[kind] = cap !== undefined && (list.length > max || flag === true);
  };
  add('decision', source.decisions, cap?.decisionsCut);
  add('item', source.items, cap?.itemsCut);
  const written = entries.map((entry) => ({ ...entry, flat: shareCheckFlat(entry.raw) })).filter((entry) => entry.flat !== '');
  const held = factsHeldBack(
    written.map((entry) => entry.raw),
    {},
    { paragraphs: written.map((entry) => entry.paragraph), failClosedNeighbours: written.map((entry) => entry.kind === 'summary'), shown: shareCheckFlat },
  );
  // A cut list: what lies past its end was not read, so the last two facts given before the cut, whatever list they belong to, and the first two facts given of the list after it, may be parts of a contact detail (a
  // number or an address cut over three facts, the first fragment of which would be sent while its partners are held or never read): they are held back. Before a cut decisions list: the summary sentences and the
  // decisions; before a cut items list: all of them (when every fact read of the cut list is held, the fact before the cut belongs to an earlier list).
  const given = (kinds: readonly ShareCheckKind[]): number[] => written.flatMap((entry, index) => (kinds.includes(entry.kind) && !entry.overflow && held[index] !== true ? [index] : []));
  const holdAll = (indexes: readonly number[]): void => {
    for (const index of indexes) held[index] = true;
  };
  if (listCut.decision) {
    holdAll(given(['summary', 'decision']).slice(-CUT_EDGE_HELD));
    holdAll(given(['item']).slice(0, CUT_EDGE_HELD));
  }
  if (listCut.item) holdAll(given(['summary', 'decision', 'item']).slice(-CUT_EDGE_HELD));
  const lines: ShareCheckLine[] = [];
  let skipped = 0;
  let more = listCut.decision || listCut.item;
  written.forEach((entry, index) => {
    if (entry.overflow) return;
    if (held[index] === true) {
      skipped += 1;
    } else if (lines.length >= SHARE_CHECK_LINES_MAX) {
      more = true;
    } else {
      lines.push({ n: lines.length + 1, kind: entry.kind, text: entry.flat });
    }
  });
  return { lines, skipped: Math.min(skipped, SHARE_CHECK_SKIPPED_MAX), more };
}
