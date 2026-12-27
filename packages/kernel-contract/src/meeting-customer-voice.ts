// SPDX-License-Identifier: AGPL-3.0-only
// "Khách nói gì tháng này" ("What customers said this month") on the meetings page (#9050, plan docs/plan/meetings.md). One click has the caller's own Vy roll up what customers keep raising (price objections,
// features asked for, competitors named, delivery worries) across the customer meetings of the last 30 Vietnam days: at most six themes, one sentence each, every one citing numbered facts of the published minutes.
// A "customer meeting" is a meeting the caller reads that is linked to a customer (a party) or a deal.
//
// The core needs no model. The FACTS are read by code as the caller (row security on every one): the published summary lines, decisions and action items of those meetings. With AI off, the budget spent or no theme
// of Vy's surviving the checks, the card shows the code-only list instead: per customer meeting, the tracked words (the org's keyword trackers) that its published minutes hold, counted by code. The number of
// meetings behind a theme is counted by code from the meetings its citations name, never written by the model. Nothing is stored or sent: the answer goes back to the caller's browser and the run's result row holds
// counts only. A fact that holds a contact detail (the one rule `holdsContactDetail`) is never given to the model.
//
// This file holds the shapes and the pure code both sides use (the model call is in packages/agent, the card in apps/app). No model call, database or network access here.
import { z } from 'zod';
import { factEligible, factFlat, factsHeldBack, leaveOutCutEdge, sentInRounds, type FactHold } from './meeting-fact-guard.ts';
import { zAskStatus } from './meeting-ask.ts';
import { zId } from './schemas.ts';

// The window, in Vietnam calendar days, today included.
export const CUSTOMER_VOICE_DAYS = 30;
export const CUSTOMER_VOICE_MEETINGS_MAX = 40;
// The facts one meeting may give, and the facts the model is given in all (newest meeting first).
export const CUSTOMER_VOICE_FACTS_PER_MEETING_MAX = 12;
export const CUSTOMER_VOICE_FACTS_MAX = 60;
// The most facts one read holds in all (the meetings times the facts of one).
export const CUSTOMER_VOICE_FACTS_READ_MAX = CUSTOMER_VOICE_MEETINGS_MAX * CUSTOMER_VOICE_FACTS_PER_MEETING_MAX;
export const CUSTOMER_VOICE_THEMES_MAX = 6;
export const CUSTOMER_VOICE_THEME_CHARS_MAX = 240;
// A theme cites at most this many facts, so at most this many meetings stand behind it.
export const CUSTOMER_VOICE_CITES_MAX = 6;
// What one run is expected to use (one call over at most 60 short facts), for a figure shown before the member asks. An estimate, not a promise: the meter records what the provider reports.
export const CUSTOMER_VOICE_ESTIMATE = { inputTokens: 3_500, outputTokens: 450 } as const;

// Whether Vy may be used now and why not (the same answer as for asking across meetings). The card shows with AI off too: the code-only list works without it.
export const zCustomerVoiceStatus = zAskStatus;
export type CustomerVoiceStatus = z.infer<typeof zCustomerVoiceStatus>;

// One tracked word that a meeting's published minutes hold, and how often.
export const zCustomerVoiceHit = z.strictObject({ term: z.string().min(1).max(200), count: z.number().int().min(1).max(100_000) });
export type CustomerVoiceHit = z.infer<typeof zCustomerVoiceHit>;

// One customer meeting as the facts read gives it: its published sentences (summary lines, decisions, action item titles) and the tracked words they hold.
export const zCustomerVoiceMeeting = z.strictObject({
  meetingId: zId,
  title: z.string(),
  startedAt: z.string(),
  facts: z.array(z.string()).max(CUSTOMER_VOICE_FACTS_PER_MEETING_MAX),
  hits: z.array(zCustomerVoiceHit).max(20),
  // True when the cap of facts of one meeting cut its list: the last facts kept may be the first pieces of a contact detail whose other pieces were cut off (#9150).
  cut: z.boolean().optional(),
});
export type CustomerVoiceMeeting = z.infer<typeof zCustomerVoiceMeeting>;

// `cut` is true when a cap removed something. `empty`: no customer meeting with a published result in the window.
export const zCustomerVoiceFacts = z.strictObject({
  meetings: z.array(zCustomerVoiceMeeting).max(CUSTOMER_VOICE_MEETINGS_MAX),
  cut: z.boolean(),
  empty: z.boolean(),
});
export type CustomerVoiceFacts = z.infer<typeof zCustomerVoiceFacts>;

export const CUSTOMER_VOICE_BY = ['vy', 'rules'] as const;
// Why the list is code's and not Vy's: the deployment's switch (`off`), the member may not work with Vy (`forbidden`), a kill switch holds AI (`paused`), the budget is spent (`budget`), Vy is busy (`busy`), the
// call failed or was refused (`failed`), or no theme of Vy's held up (`unusable`). Null for Vy's own themes, and for a window with nothing in it.
export const CUSTOMER_VOICE_WHY = ['off', 'forbidden', 'paused', 'budget', 'busy', 'failed', 'unusable'] as const;
export type CustomerVoiceWhy = (typeof CUSTOMER_VOICE_WHY)[number];

// A meeting a theme or a list row names, as the card shows it.
export const zCustomerVoiceMeetingRef = z.strictObject({ meetingId: zId, title: z.string(), heldAt: z.string() });
export type CustomerVoiceMeetingRef = z.infer<typeof zCustomerVoiceMeetingRef>;

// One theme: Vy's sentence, the meetings its citations name (code's work) and their count.
export const zCustomerVoiceTheme = z.strictObject({
  text: z.string().min(1).max(CUSTOMER_VOICE_THEME_CHARS_MAX),
  meetings: z.array(zCustomerVoiceMeetingRef).min(1).max(CUSTOMER_VOICE_CITES_MAX),
  count: z.number().int().min(1).max(CUSTOMER_VOICE_CITES_MAX),
});
export type CustomerVoiceTheme = z.infer<typeof zCustomerVoiceTheme>;

// One row of the code-only list: a customer meeting and the tracked words its published minutes hold.
export const zCustomerVoiceTermsRow = z.strictObject({ meetingId: zId, title: z.string(), heldAt: z.string(), hits: z.array(zCustomerVoiceHit).min(1).max(20) });
export type CustomerVoiceTermsRow = z.infer<typeof zCustomerVoiceTermsRow>;

export const zCustomerVoiceAnswer = z.strictObject({
  by: z.enum(CUSTOMER_VOICE_BY),
  why: z.enum(CUSTOMER_VOICE_WHY).nullable(),
  themes: z.array(zCustomerVoiceTheme).max(CUSTOMER_VOICE_THEMES_MAX),
  // The code-only list, given when the list is code's (`by` is `rules`); empty for Vy's own themes.
  terms: z.array(zCustomerVoiceTermsRow).max(CUSTOMER_VOICE_MEETINGS_MAX),
  // How many customer meetings were read, how many facts were read in all and how many Vy was given (the ones with no contact detail, at most CUSTOMER_VOICE_FACTS_MAX): the card says
  // how many were not given.
  meetings: z.number().int().min(0).max(CUSTOMER_VOICE_MEETINGS_MAX),
  facts: z.number().int().min(0).max(CUSTOMER_VOICE_FACTS_READ_MAX),
  offered: z.number().int().min(0).max(CUSTOMER_VOICE_FACTS_MAX),
  // True when a cap left something out of the read or of what Vy was given.
  cut: z.boolean(),
  // How many of Vy's themes code removed (a count, never a theme).
  dropped: z.number().int().min(0).max(100),
});
export type CustomerVoiceAnswer = z.infer<typeof zCustomerVoiceAnswer>;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// The pure code both sides use
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** A fact's text on one line, no control character, at most 300 UTF-16 units (the shared guard's cut). */
export const customerVoiceFlat = (value: string): string => factFlat(value);

/** Whether a fact may be given to the model: no link, email address or phone number in it, read as stored and read as it would be sent. */
export const customerVoiceEligible = (text: string): boolean => factEligible(text);

export interface CustomerVoiceLine {
  // Counting from 1: the number a theme cites.
  n: number;
  meetingId: string;
  // The fact as people wrote it (flat), and nothing else: the checks on Vy's themes read this text only, so a meeting's day is never "written in a cited fact".
  text: string;
  // Which meeting the fact comes from, as a number (1 is the newest meeting read, the same number for every fact of a meeting), and its Vietnam day: all the model is given of the meeting, so that it can tell meetings
  // apart. Never the meeting's title (data minimisation: a title carries customer names and can come from an outside calendar invite); the card names the meetings from the read, by the ids the citations map to.
  meeting: number;
  date: string;
}

const CUSTOMER_VOICE_HITS_PER_MEETING_MAX = 20;
const CUSTOMER_VOICE_HIT_COUNT_MAX = 100_000;
const CUSTOMER_VOICE_HIT_TERM_MAX = 200;
const CUSTOMER_VOICE_HITS_SCAN_MAX = 1_000;
const CUSTOMER_VOICE_CITES_SCAN_MAX = 1_000;
const VN_OFFSET_MS = 7 * 3_600_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const ISO_INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2})(?::?(\d{2}))?))?$/u;

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= (month === 2 && leap ? 29 : (MONTH_DAYS[month - 1] as number));
}

const canonicalId = (value: unknown): string => (typeof value === 'string' ? value.trim().toLowerCase() : '');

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
export type CustomerVoiceHold = FactHold;

const safeMeetingsOf = (facts: CustomerVoiceFacts | null | undefined): CustomerVoiceMeeting[] => {
  if (typeof facts !== 'object' || facts === null) return [];
  const rawMeetings = facts.meetings;
  if (!Array.isArray(rawMeetings)) return [];
  const limit = Math.min(rawMeetings.length, CUSTOMER_VOICE_MEETINGS_MAX);
  const out: CustomerVoiceMeeting[] = [];
  for (let i = 0; i < limit; i += 1) {
    const meeting = rawMeetings[i];
    if (typeof meeting !== 'object' || meeting === null) continue;
    out.push(meeting);
  }
  return out;
};

// The facts of one meeting that may be given, in the order read (blank ones and ones with a contact detail, alone or across neighbours, left out).
const eligibleFactsOf = (meeting: CustomerVoiceMeeting, hold: CustomerVoiceHold): string[] => {
  const rawFacts = meeting.facts;
  if (!Array.isArray(rawFacts) || rawFacts.length === 0) return [];
  const boundedFacts = rawFacts.slice(0, CUSTOMER_VOICE_FACTS_PER_MEETING_MAX);
  const held = factsHeldBack(boundedFacts, hold);
  const out: string[] = [];
  for (let index = 0; index < boundedFacts.length; index += 1) {
    if (held[index] === true) continue;
    const rawFact = boundedFacts[index];
    if (typeof rawFact !== 'string') continue;
    const text = customerVoiceFlat(rawFact);
    if (text !== '') out.push(text);
  }
  // A meeting whose list was cut loses the end of what was kept, after the guard has read all of it (#9150).
  return meeting.cut === true ? leaveOutCutEdge(out, (text) => text) : out;
};

/** How many facts pass `customerVoiceEligible` and the cross-meeting sequence guard in all, before the 60-fact cap: more than CUSTOMER_VOICE_FACTS_MAX means the numbered lines left some out. */
export const customerVoiceEligibleCount = (facts: CustomerVoiceFacts, hold: CustomerVoiceHold = {}): number => {
  const lists = safeMeetingsOf(facts).map((meeting) => eligibleFactsOf(meeting, hold).map((text) => ({ text })));
  const total = lists.reduce((sum, list) => sum + list.length, 0);
  if (total <= 1) return total;
  return sentInRounds(lists, CUSTOMER_VOICE_FACTS_READ_MAX, CUSTOMER_VOICE_FACTS_PER_MEETING_MAX, hold).length;
};

/**
 * The facts Vy is given, numbered from 1: those that pass `customerVoiceEligible`, at most CUSTOMER_VOICE_FACTS_MAX, taken in rounds over the meetings (the first fact of each meeting, newest meeting first, then the
 * second of each, and so on), so that a month of meetings is seen by Vy and not only its newest few. A theme cites numbers, and the route maps them back to the meetings they came from, so a citation can only name a
 * fact (and a meeting) the caller reads. Pure.
 */
export function customerVoiceLines(facts: CustomerVoiceFacts, hold: CustomerVoiceHold = {}): CustomerVoiceLine[] {
  const perMeeting = safeMeetingsOf(facts).map((meeting, index) => ({
    where: { meeting: index + 1, date: vnDay(meeting.startedAt) },
    meetingId: typeof meeting.meetingId === 'string' ? meeting.meetingId : '',
    texts: eligibleFactsOf(meeting, hold).map((text) => ({ text })),
  }));
  // The lines are read once more as the one sequence the model is sent, in the order sent and in the form sent (#9150): the facts of two meetings sit side by side in it.
  const sent = sentInRounds(
    perMeeting.map((meeting) => meeting.texts),
    CUSTOMER_VOICE_FACTS_MAX,
    CUSTOMER_VOICE_FACTS_PER_MEETING_MAX,
    hold,
  );
  return sent.map(({ list, entry }, index) => {
    const meeting = perMeeting[list] as (typeof perMeeting)[number];
    return { meetingId: meeting.meetingId, text: entry.text, ...meeting.where, n: index + 1 };
  });
}

/**
 * The meetings a theme stands on: the distinct meetings of the facts it cites, in the order the citations first name them (never more than CUSTOMER_VOICE_CITES_MAX, the most a theme may cite). The count is the
 * length of this list. Citations that name no line are left out. Pure.
 */
export function customerVoiceThemeOf(text: string, cites: readonly number[], lines: readonly CustomerVoiceLine[], facts: CustomerVoiceFacts): CustomerVoiceTheme | null {
  if (typeof text !== 'string' || text.length > CUSTOMER_VOICE_THEME_CHARS_MAX) return null;
  const cleanText = factFlat(text, CUSTOMER_VOICE_THEME_CHARS_MAX);
  if (cleanText === '') return null;
  if (!Array.isArray(cites) || !Array.isArray(lines)) return null;

  const byId = new Map<string, CustomerVoiceMeetingRef>();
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
  const meetings: CustomerVoiceMeetingRef[] = [];
  const citeScanLimit = Math.min(cites.length, CUSTOMER_VOICE_CITES_SCAN_MAX);
  for (let i = 0; i < citeScanLimit && meetings.length < CUSTOMER_VOICE_CITES_MAX; i += 1) {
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

/**
 * The code-only list: the customer meetings (newest first, as read) whose published minutes hold a tracked word, each with its words, most often first (a tie keeps the term order of the read). Meetings with no hit are
 * left out. Pure; nothing is changed.
 */
export function customerVoiceTerms(facts: CustomerVoiceFacts): CustomerVoiceTermsRow[] {
  const rows: CustomerVoiceTermsRow[] = [];
  for (const meeting of safeMeetingsOf(facts)) {
    const rawHits = meeting.hits;
    if (!Array.isArray(rawHits) || rawHits.length === 0) continue;
    const hitScanLimit = Math.min(rawHits.length, CUSTOMER_VOICE_HITS_SCAN_MAX);
    const validHits: Array<{ hit: CustomerVoiceHit; index: number }> = [];
    for (let index = 0; index < hitScanLimit; index += 1) {
      const raw = rawHits[index];
      if (typeof raw !== 'object' || raw === null) continue;
      const term = raw.term;
      if (typeof term !== 'string' || term.length > CUSTOMER_VOICE_HIT_TERM_MAX || factFlat(term, CUSTOMER_VOICE_HIT_TERM_MAX) === '') continue;
      const rawCount = raw.count;
      if (typeof rawCount !== 'number' || !Number.isFinite(rawCount)) continue;
      const count = Math.floor(rawCount);
      if (count <= 0) continue;
      validHits.push({ hit: { term, count: Math.min(count, CUSTOMER_VOICE_HIT_COUNT_MAX) }, index });
    }
    if (validHits.length === 0) continue;
    validHits.sort((a, b) => b.hit.count - a.hit.count || a.index - b.index);
    rows.push({
      meetingId: typeof meeting.meetingId === 'string' ? meeting.meetingId : '',
      title: typeof meeting.title === 'string' ? meeting.title : '',
      heldAt: typeof meeting.startedAt === 'string' ? meeting.startedAt : '',
      hits: validHits.slice(0, CUSTOMER_VOICE_HITS_PER_MEETING_MAX).map((entry) => entry.hit),
    });
  }
  return rows;
}
