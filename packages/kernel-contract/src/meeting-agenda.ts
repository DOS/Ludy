// SPDX-License-Identifier: AGPL-3.0-only
// A member's own Google Calendar meetings, read to suggest "record this meeting" (Meetings B1, #3165, plan docs/plan/meetings-integrations.md section 5.1). The shapes of the module's queries and
// commands; the cache itself is ludy_meetings.calendar_agenda (the member's own rows, never an invitee address, a description or an attachment). No model is involved anywhere: code finds the
// event a recording overlaps and a person confirms.
import { z } from 'zod';
import { zId } from './schemas.ts';

// How far a recording's time may be from an event's for the event to be suggested (the plan says 15 minutes), and the most events a list shows.
export const AGENDA_OVERLAP_MINUTES = 15;
export const AGENDA_LIST_MAX = 50;
export const AGENDA_UPCOMING_DAYS = 7;
// The most events one replace carries (the adapter's own cut; raised to 500 for Unified Calendar [-7d, +45d] window, #13243).
export const AGENDA_REPLACE_MAX = 500;
export const AGENDA_RSVP_STATUSES = ['accepted', 'tentative', 'needs_action', 'declined'] as const;
export const zAgendaRsvpStatus = z.enum(AGENDA_RSVP_STATUSES);
export type AgendaRsvpStatus = z.infer<typeof zAgendaRsvpStatus>;
// What the extension's "Sắp họp" card may read (B2, #3166): at most this many events, starting within this many minutes (or running now).
export const AGENDA_NEXT_MAX = 5;
export const AGENDA_NEXT_MINUTES = 30;
// Pre-meeting prep card bounds (#8914, ADR-0047 point 10): at most 3 prior published decisions and 3 open action items per upcoming event, contact-scrubbed and truncated cleanly by code points.
export const AGENDA_PREP_DECISIONS_MAX = 3;
export const AGENDA_PREP_ACTIONS_MAX = 3;
export const AGENDA_PREP_LINE_MAX = 140;

export const MEETING_PLATFORMS = ['meet', 'zoom', 'teams'] as const;
export const zMeetingPlatform = z.enum(MEETING_PLATFORMS);
export type MeetingPlatform = z.infer<typeof zMeetingPlatform>;

const JOIN_URL_MAX = 500;
const OVERLAP_LENGTH_MAX_SECONDS = 24 * 60 * 60;
const OVERLAP_MINUTES_MAX = 24 * 60;
const MAX_DATE_MS = 8_640_000_000_000_000;

// Hermes-safe classifier for ASCII/C1 controls (including tab/CR/LF), BiDi, invisible fillers, variation selectors, and Unicode tags (no Unicode property escapes or lookbehinds).
function isUnsafeJoinUrlCode(cp: number): boolean {
  return (
    cp <= 0x001f ||
    (cp >= 0x007f && cp <= 0x009f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function hasUnsafeJoinUrlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      if (isUnsafeJoinUrlCode(cp)) return true;
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    if (isUnsafeJoinUrlCode(unit)) return true;
  }
  return false;
}

function trimAsciiSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 0x20) start += 1;
  while (end > start && text.charCodeAt(end - 1) === 0x20) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

function parseSafeJoinUrl(url: string | null): { platform: MeetingPlatform; href: string } | null {
  if (typeof url !== 'string') return null;
  const trimmed = trimAsciiSpaces(url);
  if (trimmed.length === 0 || trimmed.length > JOIN_URL_MAX) return null;
  if (hasUnsafeJoinUrlChar(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.href.length > JOIN_URL_MAX) return null;
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) return null;
  let platform: MeetingPlatform | null = null;
  if (host === 'meet.google.com') platform = 'meet';
  else if (host === 'zoom.us' || host.endsWith('.zoom.us')) platform = 'zoom';
  else if (host === 'teams.microsoft.com' || host === 'teams.live.com') platform = 'teams';
  return platform === null ? null : { platform, href: parsed.href };
}

/** Identifies the video call platform from an https join URL; refuses non-https, ports, embedded credentials, empty DNS labels, or unrecognized hosts. */
export function joinServiceFromUrl(url: string | null): MeetingPlatform | null {
  return parseSafeJoinUrl(url)?.platform ?? null;
}

/** Returns the canonical URL when it is a safe https Meet, Zoom, or Teams address. */
export function safeJoinUrl(url: string | null): string | null {
  return parseSafeJoinUrl(url)?.href ?? null;
}

function safeOwnProp(obj: object, prop: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!Object.hasOwn(obj, prop)) return { ok: true, value: undefined };
    return { ok: true, value: (obj as Record<string, unknown>)[prop] };
  } catch {
    return { ok: false };
  }
}

function readValidDateMs(value: unknown): number | null {
  if (value === null || typeof value !== 'object') return null;
  try {
    const ms = Date.prototype.getTime.call(value);
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

// How far a meeting/recording interval may extend when matching against calendar events or existing Ludy meetings (B1 15-minute rule).
export function meetingOverlapWindow(
  span: { startedAt: Date; endedAt?: Date | null; lengthSeconds?: number | null },
  overlapMinutes: number = AGENDA_OVERLAP_MINUTES,
): { startedAt: Date; endedAt: Date; windowStart: Date; windowEnd: Date } {
  if (span === null || typeof span !== 'object') {
    throw new RangeError('meetingOverlapWindow requires a span object with a valid startedAt Date');
  }
  const startedAtRes = safeOwnProp(span, 'startedAt');
  const startMs = startedAtRes.ok ? readValidDateMs(startedAtRes.value) : null;
  if (startMs === null) {
    throw new RangeError('meetingOverlapWindow requires a valid startedAt Date');
  }
  const endedAtRes = safeOwnProp(span, 'endedAt');
  const validEndedAtMs = endedAtRes.ok ? readValidDateMs(endedAtRes.value) : null;
  let endMs: number;
  if (validEndedAtMs !== null) {
    endMs = validEndedAtMs >= startMs ? validEndedAtMs : startMs;
  } else {
    const secondsRes = safeOwnProp(span, 'lengthSeconds');
    const rawSeconds = secondsRes.ok ? secondsRes.value : null;
    const clampedSeconds =
      typeof rawSeconds === 'number' && Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.min(OVERLAP_LENGTH_MAX_SECONDS, rawSeconds) : 0;
    endMs = Math.min(MAX_DATE_MS, startMs + clampedSeconds * 1000);
  }
  const safeOverlapMinutes =
    typeof overlapMinutes === 'number' && Number.isFinite(overlapMinutes) ? Math.min(OVERLAP_MINUTES_MAX, Math.max(0, overlapMinutes)) : AGENDA_OVERLAP_MINUTES;
  const slackMs = safeOverlapMinutes * 60_000;
  return {
    startedAt: new Date(startMs),
    endedAt: new Date(endMs),
    windowStart: new Date(Math.max(-MAX_DATE_MS, startMs - slackMs)),
    windowEnd: new Date(Math.min(MAX_DATE_MS, endMs + slackMs)),
  };
}

// A title is cut at 200 characters (code points) in the cache, so the answer's check counts code points too: an emoji is two UTF-16 units and a title of a hundred of them is still a valid one.
const zAgendaTitle = z.string().refine((title) => Array.from(title).length <= 200, 'title is at most 200 characters');

export const zAgendaEvent = z.strictObject({
  id: zId,
  title: zAgendaTitle,
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  timeZone: z.string().min(1).max(64),
  // A Meet, Zoom or Teams address (https), or null.
  joinUrl: z.string().max(500).nullable(),
  invitees: z.number().int().min(0).max(1000),
  // The meeting recorded from this event, once the member linked it.
  meetingId: zId.nullable(),
});
export type AgendaEvent = z.infer<typeof zAgendaEvent>;

// The member's list of today's or upcoming meetings. `enabled`: at least one of their connections reads its events (the switch is on and the grant carries the scope); without it the list is empty and the
// screen says how to turn it on.
export const zAgendaListInput = z.strictObject({
  range: z.enum(['today', 'upcoming']).optional(),
});
// `more` is present (true) only when the day has more events than AGENDA_LIST_MAX and the list is the first of them (#7309): a count read from the list is then a count of those.
export const zAgendaList = z.strictObject({ enabled: z.boolean(), events: z.array(zAgendaEvent).max(AGENDA_LIST_MAX), more: z.boolean().optional() });
export type AgendaList = z.infer<typeof zAgendaList>;

// The member's next meetings for the extension (the `agenda` token scope): optional event id (for prep card pairing, #8914), title, start and end, and the host of the join address (never the address or the invitees). `enabled` says whether
// the member reads their calendar at all (the B1 switch is on and the grant carries the scope), so the popup can tell "nothing soon" from "not switched on".
export const zAgendaNextInput = z.strictObject({});
export const zAgendaNextEvent = z.strictObject({
  id: zId.optional(),
  title: zAgendaTitle,
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  joinHost: z.string().max(100).nullable(),
});
export const zAgendaNext = z.strictObject({ enabled: z.boolean(), events: z.array(zAgendaNextEvent).max(AGENDA_NEXT_MAX) });
export type AgendaNext = z.infer<typeof zAgendaNext>;

// Pre-meeting prep card (#8914, ADR-0047 point 10): read-only summary for the calling member's own upcoming meetings in the next 30 minutes.
// Input takes no parameters (no arbitrary agendaId probing oracle); output returns only allowlisted, contact-scrubbed fields from the previous readable non-expired meeting in each series.
export const zAgendaPrepInput = z.strictObject({});
export type AgendaPrepInput = z.infer<typeof zAgendaPrepInput>;
export const zAgendaPrepActionItem = z.strictObject({
  title: z.string(),
  dueDate: z.string().max(10).nullable(),
});
export type AgendaPrepActionItem = z.infer<typeof zAgendaPrepActionItem>;
export const zAgendaPrepItem = z.strictObject({
  agendaId: zId,
  previousMeetingId: zId,
  previousMeetingTitle: z.string(),
  previousMeetingDate: z.iso.datetime({ offset: true }),
  decisions: z.array(z.string()).max(AGENDA_PREP_DECISIONS_MAX),
  openActions: z.array(zAgendaPrepActionItem).max(AGENDA_PREP_ACTIONS_MAX),
});
export type AgendaPrepItem = z.infer<typeof zAgendaPrepItem>;
export const zAgendaPrep = z.strictObject({
  enabled: z.boolean(),
  items: z.array(zAgendaPrepItem).max(AGENDA_NEXT_MAX),
});
export type AgendaPrep = z.infer<typeof zAgendaPrep>;

export const zAgendaSuggestInput = z.strictObject({ meetingId: zId });
// For a meeting the member recorded: the event it is linked to, or the one event that overlaps its time (when exactly one does and it is not linked elsewhere); both null otherwise.
export const zAgendaSuggestion = z.strictObject({ meetingId: zId, linked: zAgendaEvent.nullable(), suggestion: zAgendaEvent.nullable() });
export type AgendaSuggestion = z.infer<typeof zAgendaSuggestion>;

export const zAgendaSetReadEvents = z.strictObject({ connectionId: zId, enabled: z.boolean() });
export const zAgendaReadEventsSet = z.strictObject({ connectionId: zId, readEvents: z.boolean() });
export const zAgendaClear = z.strictObject({ connectionId: zId });
export const zAgendaCleared = z.strictObject({ connectionId: zId, cleared: z.number().int().min(0) });
// The member's click "Gắn vào sự kiện lịch này": the cached event and the meeting the member recorded (or null to take the link away).
export const zAgendaLink = z.strictObject({ agendaId: zId, meetingId: zId.nullable() });
export const zAgendaLinked = z.strictObject({ agendaId: zId, meetingId: zId.nullable() });

// What the sweep writes (system only): the events it read, the start of the window (rows that ended before it go), as agenda_replace takes them.
export const zAgendaReplaceEvent = z.strictObject({
  id: z.string().min(1).max(1024),
  title: z.string().max(200),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }),
  timeZone: z.string().min(1).max(64),
  joinUrl: z.string().max(500).nullable(),
  invitees: z.number().int().min(0).max(1000),
  // Case-folded non-self attendee emails kept transiently for sync hashing (#4991); stored only as keyed hashes.
  attendeeEmails: z.array(z.string().min(3).max(320)).max(50).optional().default([]),
  // The provider's recurring event id when the event is an occurrence of one (#3542); the database keeps a hash of it. Absent or null: not part of a series.
  series: z.string().min(1).max(1024).nullable().default(null),
  // Optional Ludy externalId carried on provider events (e.g. Microsoft Graph extended property) for 2-way sync and echo suppression.
  externalId: z.string().min(1).max(1024).optional(),
  allDay: z.boolean().optional().default(false),
  rsvpStatus: zAgendaRsvpStatus.optional().default('accepted'),
});
export const zAgendaReplace = z.strictObject({ connectionId: zId, from: z.iso.datetime({ offset: true }), events: z.array(zAgendaReplaceEvent).max(AGENDA_REPLACE_MAX) });
export const zAgendaReplaced = z.strictObject({ connectionId: zId, written: z.number().int().min(0) });
