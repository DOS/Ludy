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
import { RESULT_DECISIONS_MAX } from './meetings.ts';
import { zId } from './schemas.ts';

// What the model reads at most: the first lines of the published minutes, so one call stays small. `more` says the minutes were longer.
export const SHARE_CHECK_LINES_MAX = 80;
export const SHARE_CHECK_LINE_CHARS = 300;
export const SHARE_CHECK_FLAGS_MAX = 8;
// The most lines kept out that a count says; a larger number is shown as this (a count that is never allowed to make an answer fail to parse).
export const SHARE_CHECK_SKIPPED_MAX = 1000;
export const SHARE_CHECK_ESTIMATE = { inputTokens: 2_000, outputTokens: 120 } as const;
// The most published decisions the check reads and guards: what the write contract allows (RESULT_DECISIONS_MAX, which the CHECK on `meeting_result.decisions` repeats) and one more as the sentinel that says the minutes
// held more (#11293, the precedent of the pay promise's read). One source of truth: if the write cap moves, the read bound follows, and what is past it is still held back. A real result never reaches it, so this is defense
// in depth.
export const SHARE_CHECK_DECISIONS_LIMIT = RESULT_DECISIONS_MAX + 1;
// Past the bound the guard still READS this many decisions it never shows: the neighbours of the last decision shown (a pair, a triple), so a number or an address broken over the cut is found.
export const SHARE_CHECK_NEIGHBOURS_READ = 2;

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
 * The decisions the check may show and the guard may read. Below SHARE_CHECK_DECISIONS_LIMIT all of them, unchanged. From the bound on the minutes held more than the check reads: the first
 * SHARE_CHECK_DECISIONS_LIMIT - 1 are shown, the next SHARE_CHECK_NEIGHBOURS_READ are READ by the guard and never shown (`beyond`: the neighbours of the last decision shown, so a contact detail broken over the cut is found),
 * and the rest is not read at all. `heldBack` counts the decisions that are not shown and are not blank (a blank one is no line, as everywhere); `cut` says it happened. Fails closed: nothing past the bound reaches a
 * line. Linear. Pure.
 */
export function shareCheckBoundDecisions(decisions: readonly string[]): { given: readonly string[]; beyond: readonly string[]; heldBack: number; cut: boolean } {
  if (decisions.length < SHARE_CHECK_DECISIONS_LIMIT) return { given: decisions, beyond: [], heldBack: 0, cut: false };
  const shown = SHARE_CHECK_DECISIONS_LIMIT - 1;
  // `beyond` is the first SHARE_CHECK_NEIGHBOURS_READ decisions past the bound that are not blank: the guard drops blank facts, so a blank one is no neighbour (#11293). The count stops at SHARE_CHECK_SKIPPED_MAX,
  // the most `skipped` ever says, once the neighbours are found.
  const beyond: string[] = [];
  let heldBack = 0;
  for (let i = shown; i < decisions.length; i += 1) {
    const raw = decisions[i] as string;
    if (shareCheckFlat(raw) === '') continue;
    heldBack += 1;
    if (beyond.length < SHARE_CHECK_NEIGHBOURS_READ) beyond.push(raw);
    else if (heldBack >= SHARE_CHECK_SKIPPED_MAX) break;
  }
  return { given: decisions.slice(0, shown), beyond, heldBack, cut: true };
}

/**
 * The lines Vy is given from the published minutes, numbered from 1: the summary sentences, then the decisions, then the action item titles, each on one line. A line that holds a contact detail (a phone number, an
 * address or a link, read as stored and flattened) is never given to the model, nor is one that makes a contact detail with a neighbour (a number or an address broken over lines or sentences, read together with a
 * space and with none) or whose paragraph holds one as a whole: the shared guard `factsHeldBack` decides, over the sentences as written, before the cut at SHARE_CHECK_LINE_CHARS. Such a line is counted in `skipped`,
 * and the recorder is told to read those lines. At most SHARE_CHECK_LINES_MAX lines are kept; `more` says there were more. Pure.
 */
export function shareCheckLines(source: { summary: string; decisions: readonly string[]; items: readonly string[]; beyond?: readonly string[] }): { lines: ShareCheckLine[]; skipped: number; more: boolean } {
  const entries: Array<{ kind: ShareCheckKind; raw: string; paragraph: number }> = [];
  source.summary.split(/\r?\n/u).forEach((paragraph, index) => {
    for (const raw of rawSentencesOf(paragraph)) entries.push({ kind: 'summary', raw, paragraph: index });
  });
  for (const raw of source.decisions) entries.push({ kind: 'decision', raw, paragraph: -1 });
  for (const raw of source.items) entries.push({ kind: 'item', raw, paragraph: -1 });
  const written = entries.map((entry) => ({ ...entry, flat: shareCheckFlat(entry.raw) })).filter((entry) => entry.flat !== '');
  // The guard runs once over the lines in the order of the minutes (summary, decisions, items), so below the bound every neighbour, and every chain through a held line, is as it always was.
  const held = factsHeldBack(
    written.map((entry) => entry.raw),
    {},
    { paragraphs: written.map((entry) => entry.paragraph), failClosedNeighbours: written.map((entry) => entry.kind === 'summary'), shown: shareCheckFlat },
  );
  // The decisions were cut (`beyond` is not empty, #11293): the guard cannot see what lies past the bound, so it fails closed, in three steps. A second run reads the summary, the shown decisions and the read-ahead (the
  // next non-blank decisions, never lines, never counted) in the order of the minutes, with the same options: dev's guard over the first decisions of the minutes. A line is shown only if neither run holds it.
  // When the second run holds a read-ahead decision, the last two live lines before it (decisions or summary sentences) are held too, since what lies beyond the read-ahead is not read. And the action items follow a
  // decision that is not read, so the first two live items are held back (a pair or a triple with that decision would be held on the whole minutes).
  const beyond = (source.beyond ?? []).filter((raw) => shareCheckFlat(raw) !== '');
  if (beyond.length > 0) {
    const firstItem = written.findIndex((entry) => entry.kind === 'item');
    const core = firstItem < 0 ? written.length : firstItem;
    const head = written.slice(0, core);
    const second = factsHeldBack(
      head.map((entry) => entry.raw).concat(beyond),
      {},
      { paragraphs: head.map((entry) => entry.paragraph).concat(beyond.map(() => -1)), failClosedNeighbours: head.map((entry) => entry.kind === 'summary').concat(beyond.map(() => false)), shown: shareCheckFlat },
    );
    for (let index = 0; index < core; index += 1) if (second[index] === true) held[index] = true;
    if (second.slice(core).some((flag) => flag === true)) {
      let before = 0;
      for (let index = core - 1; index >= 0 && before < 2; index -= 1) {
        if (held[index] !== true) {
          held[index] = true;
          before += 1;
        }
      }
    }
    let itemsHeld = 0;
    written.forEach((entry, index) => {
      if (entry.kind === 'item' && held[index] !== true && itemsHeld < 2) {
        held[index] = true;
        itemsHeld += 1;
      }
    });
  }
  const lines: ShareCheckLine[] = [];
  let skipped = 0;
  let more = false;
  written.forEach((entry, index) => {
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
