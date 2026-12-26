// SPDX-License-Identifier: AGPL-3.0-only
// Alerts when a tracked keyword comes up in a new meeting (#4873, builds on the keyword trackers of #4818). A member opts in (off by default); when a recorder publishes the minutes of a meeting
// the member reads, the worker counts the org's tracked words in the published transcript lines, inside the database (no text leaves it), and writes one notice per meeting that lists the words that came up and how often. The notice holds term
// ids and counts only: no word, no title, no text of the transcript (the app writes the words from the live term list when it shows the notice, so a deleted term disappears and no competitor's name is copied
// into a row a purge would have to chase). No model call.
//
// This file holds the shapes and the names both sides use. No database or network access here.
import { z } from 'zod';
import { zId } from './schemas.ts';

// The notice's kind, the outbox event that carries the publish, and the mail template and source.
export const TRACKER_ALERT_KIND = 'meetings.tracker_alert';
export const TRACKER_ALERT_EVENT = 'meetings.tracker.alert';
export const TRACKER_ALERT_MAIL_TEMPLATE = 'meetings.tracker_alert';
export const TRACKER_ALERT_MAIL_SOURCE = 'meetings.tracker_alert';
// The most words one notice lists (the busiest first); the mail says only how many came up.
export const TRACKER_ALERT_TERMS_MAX = 5;

// A member's own switch.
export const zTrackerAlertGet = z.strictObject({});
// `language`: the language of the member's mail, taken from the app they turn it on in (stored on their own row, as the morning notice does).
export const zTrackerAlertSet = z.strictObject({ on: z.boolean(), language: z.enum(['vi', 'en']).default('vi') });
export type TrackerAlertSetInput = z.input<typeof zTrackerAlertSet>;
export const zTrackerAlertState = z.strictObject({ on: z.boolean() });
export type TrackerAlertState = z.infer<typeof zTrackerAlertState>;

// The outbox event: the meeting's id, never a word. Who is told, and in which language, is decided by the worker's dispatch when it runs, not copied here.
export const zTrackerAlertEvent = z.strictObject({ meetingId: zId });
export type TrackerAlertEvent = z.infer<typeof zTrackerAlertEvent>;
// The worker's dispatch is told the event's id only and reads the event itself.
export const zTrackerAlertDispatch = z.strictObject({ eventId: zId });

// What the notice keeps in its `detail` (a notification's detail is strings only): one string, `terms`, of at most TRACKER_ALERT_TERMS_MAX pairs `<term id>:<count>` joined by commas, the busiest first. No word,
// no text. The reader below is strict: a value that is not exactly that shape is dropped, never shown.
export interface TrackerAlertTerm {
  termId: string;
  count: number;
}
const TRACKER_ALERT_COUNT_MAX = 100_000;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAIR = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([1-9][0-9]{0,5})$/;

function safeOwnProp(obj: object, prop: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!Object.hasOwn(obj, prop)) return { ok: true, value: undefined };
    return { ok: true, value: (obj as Record<string, unknown>)[prop] };
  } catch {
    return { ok: false };
  }
}

export function encodeTrackerAlertTerms(terms: readonly TrackerAlertTerm[]): { terms: string } {
  if (!Array.isArray(terms)) return { terms: '' };
  const encoded: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < terms.length && encoded.length < TRACKER_ALERT_TERMS_MAX; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(terms, i)) continue;
      entry = terms[i];
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const termIdRes = safeOwnProp(entry, 'termId');
    if (!termIdRes.ok || typeof termIdRes.value !== 'string' || !CANONICAL_UUID.test(termIdRes.value)) continue;
    if (seen.has(termIdRes.value)) continue;
    const countRes = safeOwnProp(entry, 'count');
    if (!countRes.ok || typeof countRes.value !== 'number' || !Number.isFinite(countRes.value)) continue;
    const floored = Math.floor(countRes.value);
    if (floored <= 0) continue;
    const clamped = Math.min(TRACKER_ALERT_COUNT_MAX, floored);
    seen.add(termIdRes.value);
    encoded.push(`${termIdRes.value}:${clamped}`);
  }
  return { terms: encoded.join(',') };
}

export function parseTrackerAlertTerms(detail: { terms?: unknown } | null | undefined): TrackerAlertTerm[] {
  if (detail === null || detail === undefined || typeof detail !== 'object') return [];
  const rawRes = safeOwnProp(detail, 'terms');
  if (!rawRes.ok) return [];
  const raw = rawRes.value;
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 400) return [];
  const parts = raw.split(',');
  if (parts.length > TRACKER_ALERT_TERMS_MAX) return [];
  const out: TrackerAlertTerm[] = [];
  const seen = new Set<string>();
  for (const pair of parts) {
    const m = PAIR.exec(pair);
    if (!m) return [];
    const termId = m[1] as string;
    if (seen.has(termId)) return [];
    const count = Number(m[2]);
    if (!Number.isSafeInteger(count) || count < 1 || count > TRACKER_ALERT_COUNT_MAX) return [];
    seen.add(termId);
    out.push({ termId, count });
  }
  return out;
}

// The mail's merge data: the org's name, the app path that opens the meeting, the language and how many words came up. No other key can be stored.
export const zTrackerAlertMail = z.strictObject({
  lang: z.enum(['vi', 'en']),
  org: z.string().trim().min(1).max(200),
  words: z.number().int().min(1).max(TRACKER_ALERT_TERMS_MAX),
  path: z.string().regex(/^(?:\/o)?\/[a-z0-9][a-z0-9-]{0,62}\/meetings\/[0-9a-f-]{36}$/),
});
export type TrackerAlertMail = z.infer<typeof zTrackerAlertMail>;
