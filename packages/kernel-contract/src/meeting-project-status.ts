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
import { zAskStatus } from './meeting-ask.ts';
import { MEETING_FACT_RAW_CHARS_MAX, MEETING_FACT_TEXT_CHARS, cutUtf16, factEligible, factFlat, factsHeldBack, leaveOutCutEdge, sentInRounds, type FactHold } from './meeting-fact-guard.ts';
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
const TEXT_CHARS = MEETING_FACT_TEXT_CHARS;
// The longest fact the read may hand over (UTF-16 units, as zod counts them): the module cuts a longer sentence of the minutes to this before it is parsed, so one long paragraph cannot fail the whole read.
export const PROJECT_STATUS_FACT_CHARS_MAX = MEETING_FACT_RAW_CHARS_MAX;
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
  // True when the cap of facts of one meeting cut its list: the last facts kept may be the first pieces of a contact detail whose other pieces were cut off (#9150).
  cut: z.boolean().optional(),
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

/** A text cut to at most `max` UTF-16 units (the length zod counts), never leaving half of a surrogate pair at the end (the shared guard's cut). */
export const projectStatusCut = (value: string, max: number): string => cutUtf16(value, max);

/** A text on one line, no control character, at most TEXT_CHARS UTF-16 units (cut without leaving a lone surrogate). */
export const projectStatusFlat = (value: string): string => factFlat(value);

/** Whether a text may be given to the model or shown in a code-only block: no link, email address or phone number in it, read as stored and read as it would be sent. */
export const projectStatusEligible = (text: string): boolean => factEligible(text);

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
export type ProjectStatusHold = FactHold;

// The facts of one meeting that may be given, in the order read (blank ones and ones with a contact detail, alone or across neighbours, left out).
const eligibleFactsOf = (meeting: ProjectStatusMeeting, hold: ProjectStatusHold): Array<{ kind: ProjectStatusKind; text: string }> => {
  const held = factsHeldBack(meeting.facts.map((fact) => fact.text), hold);
  const given = meeting.facts.flatMap((fact, index) => (held[index] === true ? [] : [{ kind: fact.kind, text: projectStatusFlat(fact.text) }])).filter((fact) => fact.text !== '');
  // A meeting whose list was cut loses the end of what was kept, after the guard has read all of it (#9150).
  return meeting.cut === true ? leaveOutCutEdge(given, (fact) => fact.text) : given;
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
  // The lines are read once more as the one sequence the model is sent, in the order sent and in the form sent (#9150): the facts of two meetings sit side by side in it.
  const sent = sentInRounds(
    perMeeting.map((meeting) => meeting.entries),
    PROJECT_STATUS_FACTS_MAX,
    PROJECT_STATUS_FACTS_PER_MEETING_MAX,
    hold,
  );
  return sent.map(({ list, entry }, index) => {
    const meeting = perMeeting[list] as (typeof perMeeting)[number];
    return { meetingId: meeting.meetingId, kind: entry.kind, text: entry.text, ...meeting.where, n: index + 1 };
  });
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
    const held = factsHeldBack(meeting.open, hold);
    const shown = meeting.open.flatMap((text, index) => (held[index] === true ? [] : [projectStatusFlat(text)])).filter((text) => text !== '');
    // A meeting whose open items are all hidden still has a row: the card must not say nothing is open.
    const row = rowOf(meeting, shown, meeting.open.length + meeting.openMore, PROJECT_STATUS_OPEN_PER_MEETING_MAX, true);
    return row === null ? [] : [row];
  });
}
