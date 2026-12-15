// SPDX-License-Identifier: AGPL-3.0-only
// "Tiến độ dự án qua các cuộc họp" ("Project status from its meetings") on the project's meetings card (#9051, plan docs/plan/meetings.md). One click has the caller's own Vy write a short status of one project from
// the PUBLISHED minutes of the meetings linked to it in the last 30 Vietnam days that the caller reads: what was decided, and what may be at risk, each point citing numbered facts of those minutes. What is still
// open is code's: the published action items of those meetings that are still open, read by the same open-items read as the series and the week's card.
//
// The core needs no model. The FACTS are read by code as the caller (row security on every one): the published decisions, summary lines and action item titles. With AI off, the budget spent or no point of Vy's
// surviving the checks, the card shows the code-only timeline instead: the published decisions of each meeting, newest first. The number of meetings behind a point is counted by code from the meetings its citations
// name, never written by the model. Nothing is stored or sent: the answer goes back to the caller's browser and the run's result row holds counts only. A fact that holds a contact detail (the one rule
// `holdsContactDetail`) is never given to the model, and is never shown in the code-only blocks either.
//
// This file holds the shapes and the pure code both sides use (the model call is in packages/agent, the card in apps/app). No model call, database or network access here.
import { z } from 'zod';
import { holdsContactDetail } from './contact-detail.ts';
import { zAskStatus } from './meeting-ask.ts';
import { PROJECT_MEETINGS_MAX, zProjectMeetingsInput } from './meetings.ts';
import { zId } from './schemas.ts';

// The window, in Vietnam calendar days, today included.
export const PROJECT_STATUS_DAYS = 30;
export const PROJECT_STATUS_MEETINGS_MAX = PROJECT_MEETINGS_MAX;
// The facts one meeting may give, and the facts the model is given in all (taken in rounds over the meetings).
export const PROJECT_STATUS_FACTS_PER_MEETING_MAX = 12;
export const PROJECT_STATUS_FACTS_MAX = 60;
// The most facts one read holds in all (the meetings times the facts of one).
export const PROJECT_STATUS_FACTS_READ_MAX = PROJECT_STATUS_MEETINGS_MAX * PROJECT_STATUS_FACTS_PER_MEETING_MAX;
// At most this many points in each of the two blocks Vy writes, and the longest one.
export const PROJECT_STATUS_POINTS_MAX = 4;
export const PROJECT_STATUS_POINT_CHARS_MAX = 240;
// A point cites at most this many facts, so at most this many meetings stand behind it.
export const PROJECT_STATUS_CITES_MAX = 6;
// The open items shown for one meeting and the decisions shown for one meeting in the code-only timeline.
export const PROJECT_STATUS_OPEN_PER_MEETING_MAX = 8;
export const PROJECT_STATUS_TIMELINE_PER_MEETING_MAX = 6;
const TEXT_CHARS = 300;
// The longest fact the read may hand over (UTF-16 units, as zod counts them): the module cuts a longer sentence of the minutes to this before it is parsed, so one long paragraph cannot fail the whole read.
export const PROJECT_STATUS_FACT_CHARS_MAX = 2_000;
// What one run is expected to use (one call over at most 60 short facts), for a figure shown before the member asks. An estimate, not a promise: the meter records what the provider reports.
export const PROJECT_STATUS_ESTIMATE = { inputTokens: 3_000, outputTokens: 450 } as const;

export const PROJECT_STATUS_KINDS = ['decision', 'summary', 'item'] as const;
export const zProjectStatusKind = z.enum(PROJECT_STATUS_KINDS);
export type ProjectStatusKind = z.infer<typeof zProjectStatusKind>;
// The two blocks Vy writes. "Still open" is a third block, and code's.
export const PROJECT_STATUS_BLOCKS = ['decided', 'risk'] as const;

// Whether Vy may be used now and why not (the same answer as for asking across meetings). The button shows with AI off too: the code-only timeline works without it.
export const zProjectStatusStatus = zAskStatus;
export type ProjectStatusStatus = z.infer<typeof zProjectStatusStatus>;

// The click: one project, which the caller must be able to open.
export const zProjectStatusInput = zProjectMeetingsInput;
export type ProjectStatusInput = z.infer<typeof zProjectStatusInput>;

const zFactText = z.string().min(1).max(PROJECT_STATUS_FACT_CHARS_MAX);

// One meeting of the project as the facts read gives it: its published sentences (each with its kind), and its published action items that are still open.
export const zProjectStatusMeeting = z.strictObject({
  meetingId: zId,
  title: z.string(),
  startedAt: z.string(),
  facts: z.array(z.strictObject({ kind: zProjectStatusKind, text: zFactText })).max(PROJECT_STATUS_FACTS_PER_MEETING_MAX),
  open: z.array(zFactText).max(PROJECT_STATUS_OPEN_PER_MEETING_MAX),
  // How many open items the read left out of `open` (a cap), so the card can say there are more.
  openMore: z.number().int().min(0).max(100_000),
});
export type ProjectStatusMeeting = z.infer<typeof zProjectStatusMeeting>;

// `cut` is true when a cap removed something. `empty`: no meeting of the project with a published result in the window.
export const zProjectStatusFacts = z.strictObject({
  projectId: zId,
  meetings: z.array(zProjectStatusMeeting).max(PROJECT_STATUS_MEETINGS_MAX),
  cut: z.boolean(),
  empty: z.boolean(),
});
export type ProjectStatusFacts = z.infer<typeof zProjectStatusFacts>;

export const PROJECT_STATUS_BY = ['vy', 'rules'] as const;
// Why the status is code's and not Vy's: the deployment's switch (`off`), the member may not work with Vy (`forbidden`), a kill switch holds AI (`paused`), the budget is spent (`budget`), Vy is busy (`busy`), the
// call failed or was refused (`failed`), or no point of Vy's held up (`unusable`). Null for Vy's own points, and for a window with nothing in it.
export const PROJECT_STATUS_WHY = ['off', 'forbidden', 'paused', 'budget', 'busy', 'failed', 'unusable'] as const;
export type ProjectStatusWhy = (typeof PROJECT_STATUS_WHY)[number];

// A meeting a point or a row names, as the card shows it.
export const zProjectStatusMeetingRef = z.strictObject({ meetingId: zId, title: z.string(), heldAt: z.string() });
export type ProjectStatusMeetingRef = z.infer<typeof zProjectStatusMeetingRef>;

// One point: Vy's sentence, the meetings its citations name (code's work) and their count.
export const zProjectStatusPoint = z.strictObject({
  text: z.string().min(1).max(PROJECT_STATUS_POINT_CHARS_MAX),
  meetings: z.array(zProjectStatusMeetingRef).min(1).max(PROJECT_STATUS_CITES_MAX),
  count: z.number().int().min(1).max(PROJECT_STATUS_CITES_MAX),
});
export type ProjectStatusPoint = z.infer<typeof zProjectStatusPoint>;

// One row of a code-only block: a meeting and the sentences it holds for that block.
export const zProjectStatusRow = z.strictObject({
  meetingId: zId,
  title: z.string(),
  heldAt: z.string(),
  texts: z.array(z.string().min(1).max(TEXT_CHARS)).max(PROJECT_STATUS_OPEN_PER_MEETING_MAX),
  // How many more the meeting holds than `texts` shows.
  more: z.number().int().min(0).max(100_000),
});
export type ProjectStatusRow = z.infer<typeof zProjectStatusRow>;

export const zProjectStatusAnswer = z.strictObject({
  by: z.enum(PROJECT_STATUS_BY),
  why: z.enum(PROJECT_STATUS_WHY).nullable(),
  // What Vy wrote, in two blocks (both empty when the status is code's).
  decided: z.array(zProjectStatusPoint).max(PROJECT_STATUS_POINTS_MAX),
  risks: z.array(zProjectStatusPoint).max(PROJECT_STATUS_POINTS_MAX),
  // Code's, always given: what is still open, per meeting; and, when the status is code's, the timeline of the published decisions per meeting.
  open: z.array(zProjectStatusRow).max(PROJECT_STATUS_MEETINGS_MAX),
  timeline: z.array(zProjectStatusRow).max(PROJECT_STATUS_MEETINGS_MAX),
  // How many meetings were read, how many facts were read in all and how many Vy was given (the ones with no contact detail, at most PROJECT_STATUS_FACTS_MAX): the card says how many were not given.
  meetings: z.number().int().min(0).max(PROJECT_STATUS_MEETINGS_MAX),
  facts: z.number().int().min(0).max(PROJECT_STATUS_FACTS_READ_MAX),
  offered: z.number().int().min(0).max(PROJECT_STATUS_FACTS_MAX),
  // True when a cap left something out of the read or of what Vy was given.
  cut: z.boolean(),
  // How many of Vy's points code removed (a count, never a point).
  dropped: z.number().int().min(0).max(100),
});
export type ProjectStatusAnswer = z.infer<typeof zProjectStatusAnswer>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The pure code both sides use
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** A text cut to at most `max` UTF-16 units (the length zod counts), never leaving half of a surrogate pair at the end. */
export function projectStatusCut(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/** A text on one line, no control character, at most TEXT_CHARS UTF-16 units (cut without leaving a lone surrogate). */
export const projectStatusFlat = (value: string): string => projectStatusCut(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim(), TEXT_CHARS);

// The text as the model would be given it: flat and in NFKC. A contact detail that only shows once the text is flattened ("0901", a no-break space, "234 567") must be found before it is sent or shown.
const holdsContact = (value: string): boolean => holdsContactDetail(value) || holdsContactDetail(projectStatusFlat(value).normalize('NFKC'));

/** Whether a text may be given to the model or shown in a code-only block: no link, email address or phone number in it, read as stored and read as it would be sent. */
export const projectStatusEligible = (text: string): boolean => text.trim() !== '' && !holdsContact(text);

export interface ProjectStatusLine {
  // Counting from 1: the number a point cites.
  n: number;
  meetingId: string;
  kind: ProjectStatusKind;
  // The fact as people wrote it (flat), and nothing else: the checks on Vy's points read this text only, so a meeting's name or day is never "written in a cited fact".
  text: string;
  // The meeting the fact comes from, as a number (the same number for every fact of a meeting, counting from 1 in the order read) and its day, given to the model in fields of their own. No meeting title is given to the
  // model (data minimisation: a title carries customer and company names), and none of the project's.
  meeting: number;
  date: string;
}

// The Vietnam calendar day (YYYY-MM-DD) of an instant.
const vnDay = (iso: string): string => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
};

/** What else holds a fact back from the model, given by the caller (the kernel passes the bare-link check of the member-Vy checks: this package imports no agent code). */
export interface ProjectStatusHold {
  holdsLink?: (text: string) => boolean;
}

const readOf = (text: string): string => projectStatusFlat(text).normalize('NFKC');

/**
 * Which of a meeting's facts must not be given because of a contact detail, read fact by fact AND across neighbours: a summary is cut into lines, and a phone number broken over two or three lines ("SĐT: 090" and
 * "1234567", "Gọi 0901" and "234 567") holds no contact detail in any one of them but reads as one when the model puts them together. A fact is held back when it holds one alone (or a bare link, by `hold`); when
 * two neighbours hold one read together (joined by a space, and joined with nothing, as a number broken in the middle of its digits); and when three do and no pair inside them already does. Only the facts that make
 * the contact detail are held back, never their neighbours. Pure, bounded by the facts of one meeting.
 */
function contactHeldBack(texts: readonly string[], hold: ProjectStatusHold): boolean[] {
  const link = hold.holdsLink;
  const held = texts.map((text) => !projectStatusEligible(text) || (link !== undefined && link(readOf(text))));
  // The facts the model could be given, in order: a fact held back alone, or empty (blank, only invisible characters), is not one of them, so the two sides of such a fact are neighbours here (a number broken
  // around a dropped line, "Gọi 0901", "hoặc lan@example.com", "234 567", is read together by the model all the same).
  const live: number[] = [];
  texts.forEach((text, index) => {
    if (!held[index] && readOf(text) !== '') live.push(index);
  });
  const together = (from: number, to: number): boolean => {
    const parts = live.slice(from, to + 1).map((index) => texts[index] as string);
    const spaced = parts.join(' ');
    const glued = parts.join('');
    // For the link check a fact that opens like a sentence (a capital letter, then lower-case ones: "Khách chê giá") is not the tail of an address, so "cao." and "Khách" are not glued into "cao.Khách"; a tail such
    // as "vn/gia" or "VN" is.
    const linkGlued = parts.reduce((joined, part, at) => (at === 0 || /^\p{Lu}\p{Ll}/u.test(readOf(part)) ? `${joined} ${part}` : `${joined}${part}`), '');
    return holdsContact(spaced) || holdsContact(glued) || (link !== undefined && (link(readOf(spaced)) || link(readOf(linkGlued))));
  };
  const pairs: number[] = [];
  for (let i = 0; i + 1 < live.length; i += 1) if (together(i, i + 1)) pairs.push(i);
  const heldPairs = new Set(pairs.flatMap((i) => [i, i + 1]));
  const triples: number[] = [];
  for (let i = 0; i + 2 < live.length; i += 1) {
    // A triple counts only when no pair inside it does.
    if (heldPairs.has(i) || heldPairs.has(i + 1) || heldPairs.has(i + 2)) continue;
    if (together(i, i + 2)) triples.push(i);
  }
  const hold1 = (i: number): void => {
    held[live[i] as number] = true;
  };
  for (const i of pairs) {
    hold1(i);
    hold1(i + 1);
  }
  for (const i of triples) {
    hold1(i);
    hold1(i + 1);
    hold1(i + 2);
  }
  const order = texts.map((_text, index) => index).filter((index) => readOf(texts[index] as string) !== '');
  // A fact that ends with an "@" (an email address cut after it) or begins with one is the half of an address whatever its neighbour holds: both halves go. The neighbour is the next fact written, held back or not.
  for (let k = 0; k < order.length; k += 1) {
    const text = readOf(texts[order[k] as number] as string);
    if (text.endsWith('@') && k + 1 < order.length) {
      held[order[k] as number] = true;
      held[order[k + 1] as number] = true;
    }
    if (text.startsWith('@') && k > 0) {
      held[order[k] as number] = true;
      held[order[k - 1] as number] = true;
    }
  }
  // A fact held back alone whose digits run up to the boundary with a neighbour's digits ("Lan 0901 234" then "567, email lan@example.com") is a number cut in the middle: the neighbour goes too. Read over the facts in
  // order, blank ones skipped, so the cut may lie around an empty line.
  for (let k = 0; k + 1 < order.length; k += 1) {
    const left = order[k] as number;
    const right = order[k + 1] as number;
    if (held[left] === held[right]) continue;
    if (/\d$/u.test(readOf(texts[left] as string)) && /^\d/u.test(readOf(texts[right] as string))) {
      held[left] = true;
      held[right] = true;
    }
  }
  return held;
}

// The facts of one meeting that may be given, in the order read (blank ones and ones with a contact detail, alone or across neighbours, left out).
const eligibleFactsOf = (meeting: ProjectStatusMeeting, hold: ProjectStatusHold): Array<{ kind: ProjectStatusKind; text: string }> => {
  const held = contactHeldBack(meeting.facts.map((fact) => fact.text), hold);
  return meeting.facts.flatMap((fact, index) => (held[index] === true ? [] : [{ kind: fact.kind, text: projectStatusFlat(fact.text) }])).filter((fact) => fact.text !== '');
};

/** How many facts may be given in all, before the cap: more than PROJECT_STATUS_FACTS_MAX means the numbered lines left some out. */
export const projectStatusEligibleCount = (facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): number => facts.meetings.reduce((sum, meeting) => sum + eligibleFactsOf(meeting, hold).length, 0);

/**
 * The facts Vy is given, numbered from 1: those that may be given (no contact detail, alone or across neighbours), at most PROJECT_STATUS_FACTS_MAX, taken in rounds over the meetings (the first fact of each meeting,
 * newest meeting first, then the second of each, and so on), so that a month of meetings is seen by Vy and not only its newest few. A point cites numbers, and the route maps them back to the meetings they came from,
 * so a citation can only name a fact (and a meeting) the caller reads. Pure.
 */
export function projectStatusLines(facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): ProjectStatusLine[] {
  const perMeeting = facts.meetings.map((meeting, index) => ({
    where: { meeting: index + 1, date: vnDay(meeting.startedAt) },
    meetingId: meeting.meetingId,
    entries: eligibleFactsOf(meeting, hold),
  }));
  const lines: Omit<ProjectStatusLine, 'n'>[] = [];
  for (let round = 0; lines.length < PROJECT_STATUS_FACTS_MAX && round < PROJECT_STATUS_FACTS_PER_MEETING_MAX; round += 1) {
    for (const meeting of perMeeting) {
      const entry = meeting.entries[round];
      if (entry !== undefined && lines.length < PROJECT_STATUS_FACTS_MAX) lines.push({ meetingId: meeting.meetingId, kind: entry.kind, text: entry.text, ...meeting.where });
    }
  }
  return lines.map((line, index) => ({ ...line, n: index + 1 }));
}

/**
 * The meetings a point stands on: the distinct meetings of the facts it cites, in the order the citations first name them (never more than PROJECT_STATUS_CITES_MAX, the most a point may cite). The count is the
 * length of this list. Citations that name no line are left out. Pure.
 */
export function projectStatusPointOf(text: string, cites: readonly number[], lines: readonly ProjectStatusLine[], facts: ProjectStatusFacts): ProjectStatusPoint | null {
  const byId = new Map(facts.meetings.map((meeting) => [meeting.meetingId, meeting] as const));
  const seen = new Set<string>();
  const meetings: ProjectStatusMeetingRef[] = [];
  for (const n of cites) {
    const line = lines[n - 1];
    const meeting = line === undefined ? undefined : byId.get(line.meetingId);
    if (line === undefined || meeting === undefined || seen.has(line.meetingId)) continue;
    seen.add(line.meetingId);
    meetings.push({ meetingId: meeting.meetingId, title: meeting.title, heldAt: meeting.startedAt });
  }
  if (meetings.length === 0) return null;
  return { text, meetings: meetings.slice(0, PROJECT_STATUS_CITES_MAX), count: Math.min(meetings.length, PROJECT_STATUS_CITES_MAX) };
}

const rowOf = (meeting: ProjectStatusMeeting, texts: string[], total: number, max: number, keepWhenNoneShown = false): ProjectStatusRow | null =>
  texts.length === 0 && !(keepWhenNoneShown && total > 0) ? null : { meetingId: meeting.meetingId, title: meeting.title, heldAt: meeting.startedAt, texts: texts.slice(0, max), more: Math.max(0, total - Math.min(texts.length, max)) };

/**
 * The code-only timeline: per meeting (newest first, as read), its published decisions that may be shown (no contact detail), at most PROJECT_STATUS_TIMELINE_PER_MEETING_MAX each, with how many more there are.
 * Meetings with no decision are left out. Pure.
 */
export function projectStatusTimeline(facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): ProjectStatusRow[] {
  return facts.meetings.flatMap((meeting) => {
    const texts = eligibleFactsOf(meeting, hold).filter((fact) => fact.kind === 'decision').map((fact) => fact.text);
    const row = rowOf(meeting, texts, texts.length, PROJECT_STATUS_TIMELINE_PER_MEETING_MAX);
    return row === null ? [] : [row];
  });
}

/**
 * What is still open, per meeting (newest first, as read): the published action items still open that may be shown (no contact detail), at most PROJECT_STATUS_OPEN_PER_MEETING_MAX each, with how many more the
 * meeting holds (items the read left out and items kept out for a contact detail are both counted in `more`). Meetings with none are left out. Code's always, with AI on or off. Pure.
 */
export function projectStatusOpen(facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): ProjectStatusRow[] {
  return facts.meetings.flatMap((meeting) => {
    // The same held-set as the facts: an item that holds a contact detail alone, or makes one with its neighbours, or a bare link, is not shown; it is counted in `more`.
    const held = contactHeldBack(meeting.open, hold);
    const shown = meeting.open.flatMap((text, index) => (held[index] === true ? [] : [projectStatusFlat(text)])).filter((text) => text !== '');
    // A meeting whose open items are all hidden still has a row: the card must not say nothing is open.
    const row = rowOf(meeting, shown, meeting.open.length + meeting.openMore, PROJECT_STATUS_OPEN_PER_MEETING_MAX, true);
    return row === null ? [] : [row];
  });
}
