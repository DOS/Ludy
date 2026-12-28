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

const PROJECT_STATUS_MORE_MAX = 100_000;
const PROJECT_STATUS_CITES_SCAN_MAX = 1_000;
const VN_OFFSET_MS = 7 * 3_600_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?))?$/u;
const VALID_KINDS: ReadonlySet<string> = new Set(PROJECT_STATUS_KINDS);

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] as number));
}

const canonicalId = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

const clampNonNegInt = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

// The Vietnam calendar day (YYYY-MM-DD) of an instant, failing closed to '' on impossible Gregorian dates or Date overflow.
const vnDay = (iso: string): string => {
  if (typeof iso !== 'string') return '';
  const m = ISO_INSTANT_RE.exec(iso);
  if (m === null || m[1] === undefined || m[2] === undefined || m[3] === undefined) return '';
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidGregorianDate(year, month, day)) return '';
  if (m[4] === undefined) return `${m[1]}-${m[2]}-${m[3]}`;

  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] === undefined ? 0 : Number(m[6]);
  if (hour > 23 || minute > 59 || second > 59) return '';
  const ms = m[7] === undefined ? 0 : Number(m[7].slice(0, 3).padEnd(3, '0'));

  let offsetMs = 0;
  if (m[9] !== undefined) {
    const offHour = Number(m[10]);
    const offMin = m[11] === undefined ? 0 : Number(m[11]);
    if (offHour > 23 || offMin > 59) return '';
    offsetMs = (m[9] === '+' ? 1 : -1) * (offHour * 60 + offMin) * 60_000;
  } else if (m[8] === undefined) {
    return '';
  }

  const base = new Date(0);
  base.setUTCFullYear(year, month - 1, day);
  base.setUTCHours(hour, minute, second, ms);
  const utcMs = base.getTime() - offsetMs;
  if (!Number.isFinite(utcMs)) return '';
  const shiftedMs = utcMs + VN_OFFSET_MS;
  if (!Number.isFinite(shiftedMs) || Math.abs(shiftedMs) > MAX_DATE_MS) return '';
  const shifted = new Date(shiftedMs);
  const shiftedYear = shifted.getUTCFullYear();
  if (!Number.isFinite(shifted.getTime()) || shiftedYear < 1 || shiftedYear > 9999) return '';
  return `${String(shiftedYear).padStart(4, '0')}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`;
};

/** What else holds a fact back from the model, given by the caller (the kernel passes the bare-link check of the member-Vy checks: this package imports no agent code). */
export type ProjectStatusHold = FactHold;

const safeMeetingsOf = (facts: ProjectStatusFacts | null | undefined): ProjectStatusMeeting[] => {
  if (typeof facts !== 'object' || facts === null) return [];
  const rawMeetings = facts.meetings;
  if (!Array.isArray(rawMeetings)) return [];
  const limit = Math.min(rawMeetings.length, PROJECT_STATUS_MEETINGS_MAX);
  const out: ProjectStatusMeeting[] = [];
  for (let i = 0; i < limit; i += 1) {
    const meeting = rawMeetings[i];
    if (typeof meeting !== 'object' || meeting === null) continue;
    out.push(meeting);
  }
  return out;
};

// The facts of one meeting that may be given, in the order read (blank ones and ones with a contact detail, alone or across neighbours, left out).
const eligibleFactsOf = (meeting: ProjectStatusMeeting, hold: ProjectStatusHold): Array<{ kind: ProjectStatusKind; text: string }> => {
  const rawFacts = meeting.facts;
  if (!Array.isArray(rawFacts) || rawFacts.length === 0) return [];
  const limit = Math.min(rawFacts.length, PROJECT_STATUS_FACTS_PER_MEETING_MAX);
  const entries: Array<{ kind: ProjectStatusKind; text: string } | null> = [];
  const rawTexts: string[] = [];
  for (let i = 0; i < limit; i += 1) {
    const fact = rawFacts[i];
    if (typeof fact !== 'object' || fact === null) {
      entries.push(null);
      rawTexts.push(null as unknown as string);
      continue;
    }
    const factText = fact.text;
    const factKind = fact.kind;
    if (typeof factText !== 'string' || typeof factKind !== 'string' || !VALID_KINDS.has(factKind)) {
      entries.push(null);
      rawTexts.push(null as unknown as string);
    } else {
      entries.push({ kind: factKind as ProjectStatusKind, text: factText });
      rawTexts.push(factText);
    }
  }
  const held = factsHeldBack(rawTexts, hold);
  const out: Array<{ kind: ProjectStatusKind; text: string }> = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry === undefined || entry === null || held[i] === true) continue;
    const text = projectStatusFlat(entry.text);
    if (text !== '') out.push({ kind: entry.kind, text });
  }
  // A meeting whose list was cut loses the end of what was kept, after the guard has read all of it (#9150).
  return meeting.cut === true ? leaveOutCutEdge(out, (fact) => fact.text) : out;
};

/** How many facts may be given in all after per-meeting and cross-meeting guards, before the 60-fact cap: more than PROJECT_STATUS_FACTS_MAX means the numbered lines left some out. */
export const projectStatusEligibleCount = (facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): number => {
  const lists = safeMeetingsOf(facts).map((meeting) => eligibleFactsOf(meeting, hold));
  const total = lists.reduce((sum, list) => sum + list.length, 0);
  if (total <= 1) return total;
  return sentInRounds(lists, PROJECT_STATUS_FACTS_READ_MAX, PROJECT_STATUS_FACTS_PER_MEETING_MAX, hold).length;
};

/**
 * The facts Vy is given, numbered from 1: those that may be given (no contact detail, alone or across neighbours), at most PROJECT_STATUS_FACTS_MAX, taken in rounds over the meetings (the first fact of each meeting,
 * newest meeting first, then the second of each, and so on), so that a month of meetings is seen by Vy and not only its newest few. A point cites numbers, and the route maps them back to the meetings they came from,
 * so a citation can only name a fact (and a meeting) the caller reads. Pure.
 */
export function projectStatusLines(facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): ProjectStatusLine[] {
  const perMeeting = safeMeetingsOf(facts).map((meeting, index) => ({
    where: { meeting: index + 1, date: vnDay(meeting.startedAt) },
    meetingId: typeof meeting.meetingId === 'string' ? meeting.meetingId : '',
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
  if (typeof text !== 'string' || text.length > PROJECT_STATUS_POINT_CHARS_MAX) return null;
  const cleanText = factFlat(text, PROJECT_STATUS_POINT_CHARS_MAX);
  if (cleanText === '') return null;
  if (!Array.isArray(cites) || !Array.isArray(lines)) return null;

  const byId = new Map<string, ProjectStatusMeetingRef>();
  for (const meeting of safeMeetingsOf(facts)) {
    const rawId = meeting.meetingId;
    if (typeof rawId !== 'string') continue;
    const trimmedId = rawId.trim();
    const key = trimmedId.toLowerCase();
    if (key === '' || byId.has(key)) continue;
    byId.set(key, {
      meetingId: trimmedId,
      title: typeof meeting.title === 'string' ? meeting.title : '',
      heldAt: typeof meeting.startedAt === 'string' ? meeting.startedAt : '',
    });
  }
  if (byId.size === 0) return null;

  const seen = new Set<string>();
  const meetings: ProjectStatusMeetingRef[] = [];
  const citeScanLimit = Math.min(cites.length, PROJECT_STATUS_CITES_SCAN_MAX);
  for (let i = 0; i < citeScanLimit && meetings.length < PROJECT_STATUS_CITES_MAX; i += 1) {
    const n = cites[i];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > lines.length) continue;
    const line = lines[n - 1];
    if (typeof line !== 'object' || line === null) continue;
    const key = canonicalId(line.meetingId);
    if (key === '' || seen.has(key)) continue;
    const ref = byId.get(key);
    if (ref === undefined) continue;
    seen.add(key);
    meetings.push(ref);
  }
  if (meetings.length === 0) return null;
  return { text: cleanText, meetings, count: meetings.length };
}

const rowOf = (meeting: ProjectStatusMeeting, texts: string[], total: number, max: number, keepWhenNoneShown = false): ProjectStatusRow | null => {
  const safeMax = clampNonNegInt(max);
  const safeTotal = clampNonNegInt(total);
  if (texts.length === 0 && !(keepWhenNoneShown && safeTotal > 0)) return null;
  const shown = texts.slice(0, safeMax);
  const more = Math.min(PROJECT_STATUS_MORE_MAX, Math.max(0, safeTotal - shown.length));
  return {
    meetingId: typeof meeting.meetingId === 'string' ? meeting.meetingId : '',
    title: typeof meeting.title === 'string' ? meeting.title : '',
    heldAt: typeof meeting.startedAt === 'string' ? meeting.startedAt : '',
    texts: shown,
    more,
  };
};

/**
 * The code-only timeline: per meeting (newest first, as read), its published decisions that may be shown (no contact detail), at most PROJECT_STATUS_TIMELINE_PER_MEETING_MAX each, with how many more there are.
 * Meetings with no decision are left out. Pure.
 */
export function projectStatusTimeline(facts: ProjectStatusFacts, hold: ProjectStatusHold = {}): ProjectStatusRow[] {
  return safeMeetingsOf(facts).flatMap((meeting) => {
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
  return safeMeetingsOf(facts).flatMap((meeting) => {
    const rawOpenProp = meeting.open;
    const rawOpen = Array.isArray(rawOpenProp) ? rawOpenProp : [];
    const boundedOpen = rawOpen.slice(0, PROJECT_STATUS_OPEN_PER_MEETING_MAX);
    const overflowOpen = rawOpen.length - boundedOpen.length;
    // The same held-set as the facts: an item that holds a contact detail alone, or makes one with its neighbours, or a bare link, is not shown; it is counted in `more`.
    const held = factsHeldBack(boundedOpen, hold);
    const shown: string[] = [];
    for (let index = 0; index < boundedOpen.length; index += 1) {
      if (held[index] === true) continue;
      const rawItem = boundedOpen[index];
      if (typeof rawItem !== 'string') continue;
      const flat = projectStatusFlat(rawItem);
      if (flat !== '') shown.push(flat);
    }
    const openMore = clampNonNegInt(meeting.openMore);
    // A meeting whose open items are all hidden still has a row: the card must not say nothing is open.
    const row = rowOf(meeting, shown, boundedOpen.length + overflowOpen + openMore, PROJECT_STATUS_OPEN_PER_MEETING_MAX, true);
    return row === null ? [] : [row];
  });
}
