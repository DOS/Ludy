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
import { holdsContactDetail } from './contact-detail.ts';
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
const TEXT_CHARS = 300;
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

/** A fact's text on one line, no control character, at most TEXT_CHARS characters. */
export const customerVoiceFlat = (value: string): string => Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim()).slice(0, TEXT_CHARS).join('');

// The text as the model would be given it: flat and in NFKC. A contact detail that only shows once the text is flattened ("0901", a no-break space, "234 567") must be found before it is sent.
const holdsContact = (value: string): boolean => holdsContactDetail(value) || holdsContactDetail(customerVoiceFlat(value).normalize('NFKC'));

/** Whether a fact may be given to the model: no link, email address or phone number in it, read as stored and read as it would be sent. */
export const customerVoiceEligible = (text: string): boolean => text.trim() !== '' && !holdsContact(text);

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

// The Vietnam calendar day (YYYY-MM-DD) of an instant.
const vnDay = (iso: string): string => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
};

/** What else holds a fact back from the model, given by the caller (the kernel passes the bare-link check of the member-Vy checks: this package imports no agent code). */
export interface CustomerVoiceHold {
  holdsLink?: (text: string) => boolean;
}

/**
 * Which of a meeting's facts must not be given because of a contact detail, read fact by fact AND across neighbours: a summary is cut into lines, and a phone number broken over two or three lines ("SĐT: 090" and
 * "1234567", "Gọi 0901" and "234 567") holds no contact detail in any one of them but reads as one when the model puts them together. A fact is held back when it holds one alone; when two neighbours hold one read
 * together (joined by a space, and joined with nothing, as a number broken in the middle of its digits); and when three do and no pair inside them already does. Only the facts that make the contact detail are held
 * back, never their neighbours. Pure, bounded by the facts of one meeting.
 */
function contactHeldBack(texts: readonly string[], hold: CustomerVoiceHold): boolean[] {
  const link = hold.holdsLink;
  const read = (text: string): string => customerVoiceFlat(text).normalize('NFKC');
  const held = texts.map((text) => !customerVoiceEligible(text) || (link !== undefined && link(read(text))));
  // The facts the model could be given, in order: a fact held back alone, or empty (blank, only invisible characters), is not one of them, so the two sides of such a fact are neighbours here (a number broken
  // around a dropped line, "Gọi 0901", "hoặc lan@example.com", "234 567", is read together by the model all the same).
  const live: number[] = [];
  texts.forEach((text, index) => {
    if (!held[index] && read(text) !== '') live.push(index);
  });
  const together = (from: number, to: number): boolean => {
    const parts = live.slice(from, to + 1).map((index) => texts[index] as string);
    const spaced = parts.join(' ');
    const glued = parts.join('');
    // For the link check a fact that opens like a sentence (a capital letter, then lower-case ones: "Khách chê giá") is not the tail of an address, so "cao." and "Khách" are not glued into "cao.Khách"; a tail such as
    // "vn/gia" or "VN" is.
    const linkGlued = parts.reduce((joined, part, at) => (at === 0 || /^\p{Lu}\p{Ll}/u.test(read(part)) ? `${joined} ${part}` : `${joined}${part}`), '');
    return holdsContact(spaced) || holdsContact(glued) || (link !== undefined && (link(read(spaced)) || link(read(linkGlued))));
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
  const order = texts.map((_text, index) => index).filter((index) => read(texts[index] as string) !== '');
  // A fact that ends with an "@" (an email address cut after it) or begins with one is the half of an address whatever its neighbour holds: both halves go. The neighbour is the next fact written, held back or not.
  for (let k = 0; k < order.length; k += 1) {
    const text = read(texts[order[k] as number] as string);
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
    if (/\d$/u.test(read(texts[left] as string)) && /^\d/u.test(read(texts[right] as string))) {
      held[left] = true;
      held[right] = true;
    }
  }
  return held;
}

// The facts of one meeting that may be given, in the order read (blank ones and ones with a contact detail, alone or across neighbours, left out).
const eligibleFactsOf = (meeting: CustomerVoiceMeeting, hold: CustomerVoiceHold): string[] => {
  const held = contactHeldBack(meeting.facts, hold);
  return meeting.facts.flatMap((fact, index) => (held[index] === true ? [] : [customerVoiceFlat(fact)])).filter((text) => text !== '');
};

/** How many facts pass `customerVoiceEligible` in all, before the cap: more than CUSTOMER_VOICE_FACTS_MAX means the numbered lines left some out. */
export const customerVoiceEligibleCount = (facts: CustomerVoiceFacts, hold: CustomerVoiceHold = {}): number => facts.meetings.reduce((sum, meeting) => sum + eligibleFactsOf(meeting, hold).length, 0);

/**
 * The facts Vy is given, numbered from 1: those that pass `customerVoiceEligible`, at most CUSTOMER_VOICE_FACTS_MAX, taken in rounds over the meetings (the first fact of each meeting, newest meeting first, then the
 * second of each, and so on), so that a month of meetings is seen by Vy and not only its newest few. A theme cites numbers, and the route maps them back to the meetings they came from, so a citation can only name a
 * fact (and a meeting) the caller reads. Pure.
 */
export function customerVoiceLines(facts: CustomerVoiceFacts, hold: CustomerVoiceHold = {}): CustomerVoiceLine[] {
  const perMeeting = facts.meetings.map((meeting, index) => ({
    where: { meeting: index + 1, date: vnDay(meeting.startedAt) },
    meetingId: meeting.meetingId,
    texts: eligibleFactsOf(meeting, hold),
  }));
  const lines: Omit<CustomerVoiceLine, 'n'>[] = [];
  for (let round = 0; lines.length < CUSTOMER_VOICE_FACTS_MAX && round < CUSTOMER_VOICE_FACTS_PER_MEETING_MAX; round += 1) {
    for (const meeting of perMeeting) {
      const text = meeting.texts[round];
      if (text !== undefined && lines.length < CUSTOMER_VOICE_FACTS_MAX) lines.push({ meetingId: meeting.meetingId, text, ...meeting.where });
    }
  }
  return lines.map((line, index) => ({ ...line, n: index + 1 }));
}

/**
 * The meetings a theme stands on: the distinct meetings of the facts it cites, in the order the citations first name them (never more than CUSTOMER_VOICE_CITES_MAX, the most a theme may cite). The count is the
 * length of this list. Citations that name no line are left out. Pure.
 */
export function customerVoiceThemeOf(text: string, cites: readonly number[], lines: readonly CustomerVoiceLine[], facts: CustomerVoiceFacts): CustomerVoiceTheme | null {
  const byId = new Map(facts.meetings.map((meeting) => [meeting.meetingId, meeting] as const));
  const seen = new Set<string>();
  const meetings: CustomerVoiceMeetingRef[] = [];
  for (const n of cites) {
    const line = lines[n - 1];
    const meeting = line === undefined ? undefined : byId.get(line.meetingId);
    if (line === undefined || meeting === undefined || seen.has(line.meetingId)) continue;
    seen.add(line.meetingId);
    meetings.push({ meetingId: meeting.meetingId, title: meeting.title, heldAt: meeting.startedAt });
  }
  if (meetings.length === 0) return null;
  return { text, meetings: meetings.slice(0, CUSTOMER_VOICE_CITES_MAX), count: Math.min(meetings.length, CUSTOMER_VOICE_CITES_MAX) };
}

/**
 * The code-only list: the customer meetings (newest first, as read) whose published minutes hold a tracked word, each with its words, most often first (a tie keeps the term order of the read). Meetings with no hit are
 * left out. Pure; nothing is changed.
 */
export function customerVoiceTerms(facts: CustomerVoiceFacts): CustomerVoiceTermsRow[] {
  return facts.meetings
    .filter((meeting) => meeting.hits.length > 0)
    .map((meeting) => ({
      meetingId: meeting.meetingId,
      title: meeting.title,
      heldAt: meeting.startedAt,
      hits: meeting.hits
        .map((hit, index) => ({ hit, index }))
        .sort((a, b) => b.hit.count - a.hit.count || a.index - b.index)
        .map((entry) => entry.hit),
    }));
}
