// The calendar core (issue #1313, plan docs/plan/calendar.md §3): a member's weekly working hours in their time zone,
// the events on their calendar, Vietnamese public holidays, and the free slots that follow. Pure functions on UTC
// instants (milliseconds), converted to a zone's wall clock only at the edges, so a zone that changes its offset inside
// a range stays correct. The kernel stores what a member set; the booking page (crm, #1318) only ever receives slots.
//
// Reference for the slot rules: Cal.diy (MIT, https://github.com/calcom/cal.diy), studied for behavior; no code copied.
import { z } from 'zod';
import { isCompensatoryWorkday, isEffectiveHoliday, isVietnamHoliday, type OrgHolidayOverrideEntry } from './holidays.ts';
import { zAgendaRsvpStatus } from './meeting-agenda.ts';
import { zId } from './schemas.ts';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// ISO weekdays: 1 Monday ... 7 Sunday.
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export type Weekday = (typeof WEEKDAYS)[number];

// google, microsoft and caldav are the busy blocks of a connected outside calendar (start and end only, #2123).
// todo is an active personal to-do timeblock (#6751, title is always NULL for ADR-0037 privacy).
export const CALENDAR_EVENT_KINDS = ['manual', 'time_off', 'booking', 'google', 'microsoft', 'caldav', 'todo'] as const;
export type CalendarEventKind = (typeof CALENDAR_EVENT_KINDS)[number];

// A calendar event is at most this long: a day off is one event per day range, not an open-ended block.
export const CALENDAR_EVENT_MAX_DAYS = 31;
// How far a free/busy or slot query may reach.
export const CALENDAR_RANGE_MAX_DAYS = 120;
// Unified Calendar Slice 1 (#13243): sync window and unified read bounds.
export const CALENDAR_AGENDA_BACK_DAYS = 7;
export const CALENDAR_AGENDA_AHEAD_DAYS = 45;
export const CALENDAR_UNIFIED_MAX_DAYS = 42;
export const CALENDAR_UNIFIED_MAX_ITEMS = 500;
export const CALENDAR_UNIFIED_MAX_PER_LAYER = 150;
// Unified Calendar Slice 2 (#13257): internal event attendee RSVP states and validation bounds.
export const CALENDAR_ATTENDEE_RSVP_STATUSES = ['pending', 'accepted', 'tentative', 'declined'] as const;
export const zCalendarAttendeeRsvpStatus = z.enum(CALENDAR_ATTENDEE_RSVP_STATUSES);
export type CalendarAttendeeRsvpStatus = z.infer<typeof zCalendarAttendeeRsvpStatus>;
export const CALENDAR_RSVP_RESPONSES = ['accepted', 'tentative', 'declined'] as const;
export const CALENDAR_EVENT_MAX_ATTENDEES = 50;
export const CALENDAR_JOIN_URL_MAX = 2048;
// Unified Calendar Slice 3 (#13333): teammate free/busy overlay & shared open-slot bounds.
export const CALENDAR_TEAMMATE_OVERLAY_MAX = 5;
export const CALENDAR_OPEN_SLOTS_DEFAULT_LIMIT = 12;
export const CALENDAR_OPEN_SLOTS_MAX_LIMIT = 30;
export const CALENDAR_TEAMMATE_AVAILABILITIES = ['busy', 'out_of_office'] as const;
export const zCalendarTeammateAvailability = z.enum(CALENDAR_TEAMMATE_AVAILABILITIES);
export type CalendarTeammateAvailability = z.infer<typeof zCalendarTeammateAvailability>;

function isUnsafeCalendarUrlCode(cp: number): boolean {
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

function hasUnsafeCalendarUrlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return true;
      const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      if (isUnsafeCalendarUrlCode(cp)) return true;
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    if (isUnsafeCalendarUrlCode(unit)) return true;
  }
  return false;
}

/**
 * Validates and normalizes an internal calendar event join URL (#13257).
 * Allows only http:// or https:// URLs without control/BiDi characters or embedded credentials, up to 2048 chars.
 */
export function safeCalendarJoinUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.length > CALENDAR_JOIN_URL_MAX) return null;
  if (hasUnsafeCalendarUrlChar(trimmed) || /\s/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) return null;
  if (parsed.href.length > CALENDAR_JOIN_URL_MAX) return null;
  return parsed.href;
}

export const zCalendarJoinUrl = z
  .union([z.string(), z.null()])
  .transform((raw, ctx): string | null => {
    if (raw === null) return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const normalized = safeCalendarJoinUrl(trimmed);
    if (normalized === null) {
      ctx.addIssue({
        code: 'custom',
        message: 'joinUrl must be a valid http:// or https:// URL up to 2048 characters',
      });
      return z.NEVER;
    }
    return normalized;
  });

export const zCalendarAttendeeView = z.strictObject({
  userId: zId,
  displayName: z.string().max(200),
  rsvpStatus: zCalendarAttendeeRsvpStatus,
});
export type CalendarAttendeeView = z.infer<typeof zCalendarAttendeeView>;

export const CALENDAR_LAYER_IDS = [
  'my_calendar',
  'my_tasks',
  'meetings',
  'crm_bookings',
  'hr_events',
  'finance_tax',
  'social_posts',
] as const;
export const zCalendarLayerId = z.enum(CALENDAR_LAYER_IDS);
export type CalendarLayerId = z.infer<typeof zCalendarLayerId>;

export const DEFAULT_ON_CALENDAR_LAYERS: readonly CalendarLayerId[] = [
  'my_calendar',
  'my_tasks',
  'meetings',
  'crm_bookings',
];

export const CALENDAR_GRID_ITEM_SOURCES = [
  'calendar_event',
  'task',
  'todo',
  'meeting',
  'external_agenda',
  'external_busy',
  'crm_booking',
  'hr_leave',
  'hr_interview',
  'tax_deadline',
  'social_post',
] as const;
export const zCalendarGridItemSource = z.enum(CALENDAR_GRID_ITEM_SOURCES);
export type CalendarGridItemSource = z.infer<typeof zCalendarGridItemSource>;

export const CALENDAR_GRID_ITEM_STATUSES = [
  'confirmed',
  'tentative',
  'needs_action',
  'overdue',
  'scheduled',
  'published',
  'pending',
] as const;
export const zCalendarGridItemStatus = z.enum(CALENDAR_GRID_ITEM_STATUSES);
export type CalendarGridItemStatus = z.infer<typeof zCalendarGridItemStatus>;

export const DEFAULT_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const NUMERIC_OFFSET_TIME_ZONE_RE = /^(?:[+-]|(?:GMT|UTC)[+-]|Etc\/GMT[+-])/i;
const LEGACY_IANA_TIME_ZONE_ALIASES: Readonly<Record<string, string>> = {
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Europe/Kiev': 'Europe/Kyiv',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Godthab': 'America/Nuuk',
  'Pacific/Enderbury': 'Pacific/Kanton',
};
let cachedSupportedTimeZones: ReadonlySet<string> | null = null;

function getSupportedIanaTimeZones(): ReadonlySet<string> | null {
  if (cachedSupportedTimeZones !== null) return cachedSupportedTimeZones;
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function') {
      const list = Intl.supportedValuesOf('timeZone');
      if (list.length > 0) {
        cachedSupportedTimeZones = new Set(list);
        return cachedSupportedTimeZones;
      }
    }
  } catch {
    // Fall back to shape and Intl.DateTimeFormat checks when supportedValuesOf is unavailable (e.g. Hermes).
  }
  return null;
}

/**
 * Validates and canonicalizes an IANA time zone so JS `Intl.DateTimeFormat` and PostgreSQL
 * `AT TIME ZONE` agree across DST boundaries. Accepts only `UTC` or slash-delimited IANA zone
 * names (`Area/Location`), rejecting numeric offsets (`+07:00`, `UTC+07:00`), POSIX abbreviations
 * (`CST`, `EST`, `PST`, `CST6CDT`), legacy `SystemV/*` zones, and `Etc/GMT+-N` offset zones.
 * Returns `null` when invalid or ambiguous.
 */
export function canonicalIanaTimeZone(value: string): string | null {
  if (value.length === 0 || value.length > 64 || value !== value.trim()) return null;
  if (NUMERIC_OFFSET_TIME_ZONE_RE.test(value)) return null;
  if (value.toUpperCase() === 'UTC') return 'UTC';
  if (!value.includes('/') || /^systemv\//i.test(value)) return null;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    if (resolved === 'UTC') return 'UTC';
    if (!resolved.includes('/') || /^systemv\//i.test(resolved) || NUMERIC_OFFSET_TIME_ZONE_RE.test(resolved)) {
      return null;
    }
    const supported = getSupportedIanaTimeZones();
    if (supported !== null && !supported.has(resolved)) return null;
    return LEGACY_IANA_TIME_ZONE_ALIASES[resolved] ?? resolved;
  } catch {
    return null;
  }
}

/** True for an IANA time zone this runtime knows ("Asia/Ho_Chi_Minh", "UTC"). */
export function isTimeZone(value: string): boolean {
  if (value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const zTimeZone = z.string().refine(isTimeZone, 'IANA time zone');
const zInstant = z.iso.datetime({ offset: true });

export const zWorkingWindow = z.strictObject({
  weekday: z.number().int().min(1).max(7),
  // Minutes after local midnight; end is exclusive and may be 1440 (midnight at the end of the day).
  start: z.number().int().min(0).max(1439),
  end: z.number().int().min(1).max(1440),
});
export type WorkingWindow = z.infer<typeof zWorkingWindow>;

export const zWorkingHours = z
  .strictObject({ timeZone: zTimeZone, windows: z.array(zWorkingWindow).max(28) })
  .superRefine((value, ctx) => {
    value.windows.forEach((w, i) => {
      if (w.end <= w.start) ctx.addIssue({ code: 'custom', path: ['windows', i, 'end'], message: 'end must be after start' });
    });
    for (const day of WEEKDAYS) {
      const sorted = value.windows.filter((w) => w.weekday === day).sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) {
        if ((sorted[i] as WorkingWindow).start < (sorted[i - 1] as WorkingWindow).end) {
          ctx.addIssue({ code: 'custom', path: ['windows'], message: `windows overlap on weekday ${day}` });
        }
      }
    }
  });
export type WorkingHours = z.infer<typeof zWorkingHours>;

// What a member gets before saving anything: Monday to Friday, 8:00 to 17:00, Vietnam time.
export const DEFAULT_WORKING_HOURS: WorkingHours = {
  timeZone: DEFAULT_TIME_ZONE,
  windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 8 * 60, end: 17 * 60 })),
};

export const zCalendarEventAdd = z
  .strictObject({
    startsAt: zInstant,
    endsAt: zInstant,
    timeZone: zTimeZone,
    title: z.string().trim().max(200).nullable().optional(),
    kind: z.enum(['manual', 'time_off']),
    allDay: z.boolean().optional(),
    joinUrl: zCalendarJoinUrl.optional(),
    syncExternal: z.boolean().optional(),
    // When true on a synced manual event without a joinUrl, external calendar write-back requests an online conference link and settles join_url (#13369).
    conference: z.boolean().optional(),
    attendeeUserIds: z.array(zId).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
  })
  .refine((v) => Date.parse(v.endsAt) > Date.parse(v.startsAt), { message: 'endsAt must be after startsAt', path: ['endsAt'] })
  .refine((v) => Date.parse(v.endsAt) - Date.parse(v.startsAt) <= CALENDAR_EVENT_MAX_DAYS * DAY_MS, {
    message: `an event lasts at most ${CALENDAR_EVENT_MAX_DAYS} days`,
    path: ['endsAt'],
  });
export type CalendarEventAdd = z.infer<typeof zCalendarEventAdd>;

export const zCalendarEventView = z.strictObject({
  id: zId,
  startsAt: zInstant,
  endsAt: zInstant,
  timeZone: zTimeZone,
  title: z.string().nullable(),
  kind: z.enum(CALENDAR_EVENT_KINDS),
  allDay: z.boolean().optional(),
  joinUrl: z.string().max(CALENDAR_JOIN_URL_MAX).nullable().optional(),
  syncExternal: z.boolean().optional(),
  attendees: z.array(zCalendarAttendeeView).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
});
export type CalendarEventView = z.infer<typeof zCalendarEventView>;

export const zCalendarEventUpdate = z
  .strictObject({
    eventId: zId,
    startsAt: zInstant.optional(),
    endsAt: zInstant.optional(),
    timeZone: zTimeZone.optional(),
    title: z.string().trim().max(200).nullable().optional(),
    allDay: z.boolean().optional(),
    joinUrl: zCalendarJoinUrl.optional(),
    syncExternal: z.boolean().optional(),
    attendeeUserIds: z.array(zId).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
  })
  .refine(
    (v) =>
      v.startsAt !== undefined ||
      v.endsAt !== undefined ||
      v.timeZone !== undefined ||
      v.title !== undefined ||
      v.allDay !== undefined ||
      v.joinUrl !== undefined ||
      v.syncExternal !== undefined ||
      v.attendeeUserIds !== undefined,
    { message: 'at least one field to update is required' },
  )
  .refine(
    (v) => v.startsAt === undefined || v.endsAt === undefined || Date.parse(v.endsAt) > Date.parse(v.startsAt),
    { message: 'endsAt must be after startsAt', path: ['endsAt'] },
  )
  .refine(
    (v) =>
      v.startsAt === undefined ||
      v.endsAt === undefined ||
      Date.parse(v.endsAt) - Date.parse(v.startsAt) <= CALENDAR_EVENT_MAX_DAYS * DAY_MS,
    { message: `an event lasts at most ${CALENDAR_EVENT_MAX_DAYS} days`, path: ['endsAt'] },
  );
export type CalendarEventUpdate = z.infer<typeof zCalendarEventUpdate>;

export const zCalendarEventRsvp = z.strictObject({
  eventId: zId,
  rsvpStatus: z.enum(CALENDAR_RSVP_RESPONSES),
});
export type CalendarEventRsvp = z.infer<typeof zCalendarEventRsvp>;

export const zCalendarEventRsvpResult = z.strictObject({
  eventId: zId,
  rsvpStatus: zCalendarAttendeeRsvpStatus,
  respondedAt: zInstant,
});
export type CalendarEventRsvpResult = z.infer<typeof zCalendarEventRsvpResult>;

export const zCalendarRange = z
  .strictObject({ from: zInstant, to: zInstant })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), { message: 'to must be after from', path: ['to'] })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= CALENDAR_RANGE_MAX_DAYS * DAY_MS, {
    message: `a range spans at most ${CALENDAR_RANGE_MAX_DAYS} days`,
    path: ['to'],
  });

export const zMyCalendar = z.strictObject({ hours: zWorkingHours, saved: z.boolean(), events: z.array(zCalendarEventView) });
export type MyCalendar = z.infer<typeof zMyCalendar>;

export const zCalendarEventCancel = z.strictObject({ eventId: zId });

// A member's own free slots over a range, for a duration: what a booking page of theirs would offer, before buffers,
// notice and limits (those belong to an event type, #1314).
export const zCalendarSlotsQuery = z
  .strictObject({ from: zInstant, to: zInstant, durationMin: z.number().int().min(5).max(480) })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), { message: 'to must be after from', path: ['to'] })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= CALENDAR_RANGE_MAX_DAYS * DAY_MS, {
    message: `a range spans at most ${CALENDAR_RANGE_MAX_DAYS} days`,
    path: ['to'],
  });
export const zCalendarSlot = z.strictObject({ start: zInstant, end: zInstant });

// ---------------------------------------------------------------------------------------------------------------------
// Time zones

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterOf(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(timeZone, f);
  }
  return f;
}

interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallClock(timeZone: string, at: number): WallClock {
  const parts = Object.fromEntries(formatterOf(timeZone).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second) };
}

/** The offset of `timeZone` from UTC at the instant `at`, in milliseconds (Vietnam: +7 h). */
export function zoneOffsetMs(timeZone: string, at: number): number {
  const w = wallClock(timeZone, at);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return asUtc - Math.floor(at / 1000) * 1000;
}

/**
 * The instant at which the wall clock of `timeZone` reads `date` at `minute` minutes after midnight. A wall time that
 * a forward change skips maps to the instant after the gap; one that a backward change repeats maps to its first
 * occurrence.
 */
export function zonedInstant(timeZone: string, date: string, minute: number): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d) + minute * MINUTE_MS;
  // The offsets in force a day either side cover any change near `wall` (zones change at most once a day).
  const before = zoneOffsetMs(timeZone, wall - DAY_MS);
  const after = zoneOffsetMs(timeZone, wall + DAY_MS);
  const reads = (at: number) => at + zoneOffsetMs(timeZone, at) === wall;
  const candidates = [wall - before, wall - after].filter(reads).sort((a, b) => a - b);
  // In a gap neither reads `wall`: the offset before the change puts it just after the gap.
  return candidates[0] ?? wall - before;
}

/** The calendar date (YYYY-MM-DD) of `at` on the wall clock of `timeZone`. */
export function zonedDate(timeZone: string, at: number): string {
  const w = wallClock(timeZone, at);
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

/** The ISO weekday of a calendar date. */
export function weekdayOf(date: string): Weekday {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return (js === 0 ? 7 : js) as Weekday;
}

function nextDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + DAY_MS).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------------
// Vietnamese public holidays: holidays.ts

export {
  HR_HOLIDAY_OVERRIDE_KINDS,
  countEffectiveLeaveWorkdays,
  isCompensatoryWorkday,
  isEffectiveHoliday,
  isEffectiveWorkday,
  isVietnamHoliday,
  listEffectiveHolidaysForYear,
  resolveEffectiveDayKind,
  vietnamHolidays,
  type EffectiveHolidayEntry,
  type HrHolidayOverrideKind,
  type OrgHolidayOverrideEntry,
  type PublicHoliday,
} from './holidays.ts';

// ---------------------------------------------------------------------------------------------------------------------
// Free slots

export interface Interval {
  start: number;
  end: number;
}

export interface SlotRules {
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  // The earliest a slot may start, counted from `now`.
  minNoticeMin: number;
  // The latest a slot may start, counted in days from `now`.
  horizonDays: number;
  // At most this many bookings per local day of the host; null for no limit.
  dailyLimit: number | null;
  // Slots start this often within a window; defaults to the duration.
  stepMin?: number;
}

export interface SlotQuery {
  hours: WorkingHours;
  // The host's busy time: events, bookings and days off. Instants in milliseconds.
  busy: readonly Interval[];
  // Whether Vietnamese public holidays have no slots (the default for an org in Vietnam).
  skipVietnamHolidays: boolean;
  // Optional HR org holiday / compensatory-workday overrides applied on top of Vietnam public holidays (#13333).
  holidayOverrides?: readonly OrgHolidayOverrideEntry[];
  rules: SlotRules;
  from: number;
  to: number;
  now: number;
  // Bookings already held per local date of the host, for the daily limit.
  bookedPerDay?: ReadonlyMap<string, number>;
}

/**
 * The free slots of a host between `from` and `to`, earliest first: within the working windows of each local day in
 * the host's zone, not on a public holiday (when asked), clear of every busy interval widened by the buffers, no
 * earlier than the minimum notice and no later than the horizon, and not on a day whose limit is reached.
 */
export function freeSlots(q: SlotQuery): Interval[] {
  const { hours, rules } = q;
  const duration = rules.durationMin * MINUTE_MS;
  const step = (rules.stepMin ?? rules.durationMin) * MINUTE_MS;
  if (duration <= 0 || step <= 0) return [];
  const earliest = Math.max(q.from, q.now + rules.minNoticeMin * MINUTE_MS);
  const latestStart = Math.min(q.to - duration, q.now + rules.horizonDays * DAY_MS);
  if (latestStart < earliest) return [];
  const before = rules.bufferBeforeMin * MINUTE_MS;
  const after = rules.bufferAfterMin * MINUTE_MS;
  const busy = [...q.busy].filter((b) => b.end > b.start).sort((a, b) => a.start - b.start);
  const clear = (start: number, end: number) => !busy.some((b) => b.start < end + after && b.end > start - before);

  const slots: Interval[] = [];
  // One day before and after the range in the host's zone, so windows that cross into it are not missed.
  let date = zonedDate(hours.timeZone, earliest - DAY_MS);
  const lastDate = zonedDate(hours.timeZone, latestStart + DAY_MS);
  for (let guard = 0; date <= lastDate && guard < CALENDAR_RANGE_MAX_DAYS + 3; guard++, date = nextDate(date)) {
    const isHoliday =
      q.holidayOverrides && q.holidayOverrides.length > 0
        ? isEffectiveHoliday(date, q.holidayOverrides, q.skipVietnamHolidays)
        : q.skipVietnamHolidays
          ? isVietnamHoliday(date)
          : false;
    if (isHoliday) continue;
    // A day whose limit is reached offers nothing; below it, every free slot is offered.
    if (rules.dailyLimit !== null && (q.bookedPerDay?.get(date) ?? 0) >= rules.dailyLimit) continue;
    const weekday = weekdayOf(date);
    let windows = hours.windows.filter((w) => w.weekday === weekday).sort((a, b) => a.start - b.start);
    // On an HR compensatory workday falling on a weekend, fall back to Monday working windows when that day has none.
    if (windows.length === 0 && q.holidayOverrides && q.holidayOverrides.length > 0 && isCompensatoryWorkday(date, q.holidayOverrides)) {
      const fallbackWeekday = hours.windows.some((w) => w.weekday === 1) ? 1 : hours.windows[0]?.weekday;
      if (fallbackWeekday !== undefined) {
        windows = hours.windows.filter((w) => w.weekday === fallbackWeekday).sort((a, b) => a.start - b.start);
      }
    }
    for (const w of windows) {
      const windowStart = zonedInstant(hours.timeZone, date, w.start);
      const windowEnd = zonedInstant(hours.timeZone, date, w.end);
      for (let start = windowStart; start + duration <= windowEnd; start += step) {
        if (start < earliest || start > latestStart) continue;
        const end = start + duration;
        if (clear(start, end)) slots.push({ start, end });
      }
    }
  }
  return slots;
}

/**
 * The free slots of a team of hosts (#1373), from each host's own free slots: for `any` (round-robin), a slot any host
 * offers; for `all` (collective), a slot every host offers, at the same start and end. Earliest first, no repeats.
 */
export function teamSlots(mode: 'any' | 'all', perHost: readonly (readonly Interval[])[]): Interval[] {
  const key = (s: Interval) => `${s.start}:${s.end}`;
  const [first, ...rest] = perHost;
  if (!first) return [];
  const others = rest.map((list) => new Set(list.map(key)));
  const seen = new Map<string, Interval>();
  for (const list of mode === 'all' ? [first] : perHost) {
    for (const s of list) {
      if (seen.has(key(s)) || (mode === 'all' && !others.every((set) => set.has(key(s))))) continue;
      seen.set(key(s), { start: s.start, end: s.end });
    }
  }
  return [...seen.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

function mergeSortedIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = intervals.filter((iv) => iv.end > iv.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const iv of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && iv.start <= prev.end) {
      if (iv.end > prev.end) prev.end = iv.end;
    } else {
      merged.push({ start: iv.start, end: iv.end });
    }
  }
  return merged;
}

function subtractSortedIntervals(base: readonly Interval[], busy: readonly Interval[]): Interval[] {
  if (base.length === 0 || busy.length === 0) return base.map((iv) => ({ ...iv }));
  const out: Interval[] = [];
  let bi = 0;
  for (const iv of base) {
    let cursor = iv.start;
    while (bi < busy.length && busy[bi]!.end <= cursor) bi += 1;
    let bj = bi;
    while (bj < busy.length && busy[bj]!.start < iv.end) {
      const b = busy[bj]!;
      if (b.start > cursor) out.push({ start: cursor, end: Math.min(b.start, iv.end) });
      if (b.end > cursor) cursor = b.end;
      if (cursor >= iv.end) break;
      bj += 1;
    }
    if (cursor < iv.end) out.push({ start: cursor, end: iv.end });
  }
  return out;
}

function intersectSortedIntervals(a: readonly Interval[], b: readonly Interval[]): Interval[] {
  const out: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i]!.start, b[j]!.start);
    const end = Math.min(a[i]!.end, b[j]!.end);
    if (end > start) out.push({ start, end });
    if (a[i]!.end <= b[j]!.end) i += 1;
    else j += 1;
  }
  return out;
}

function freeIntervalsOf(q: SlotQuery): Interval[] {
  const { hours, rules } = q;
  const duration = rules.durationMin * MINUTE_MS;
  if (duration <= 0) return [];
  const earliest = Math.max(q.from, q.now + rules.minNoticeMin * MINUTE_MS);
  const latestStart = Math.min(q.to - duration, q.now + rules.horizonDays * DAY_MS);
  if (latestStart < earliest) return [];
  const latestEnd = latestStart + duration;
  const before = rules.bufferBeforeMin * MINUTE_MS;
  const after = rules.bufferAfterMin * MINUTE_MS;

  const working: Interval[] = [];
  let date = zonedDate(hours.timeZone, earliest - DAY_MS);
  const lastDate = zonedDate(hours.timeZone, latestStart + DAY_MS);
  const maxGuard = Math.max(CALENDAR_RANGE_MAX_DAYS, CALENDAR_UNIFIED_MAX_DAYS) + 3;
  for (let guard = 0; date <= lastDate && guard < maxGuard; guard++, date = nextDate(date)) {
    const isHoliday =
      q.holidayOverrides && q.holidayOverrides.length > 0
        ? isEffectiveHoliday(date, q.holidayOverrides, q.skipVietnamHolidays)
        : q.skipVietnamHolidays
          ? isVietnamHoliday(date)
          : false;
    if (isHoliday) continue;
    if (rules.dailyLimit !== null && (q.bookedPerDay?.get(date) ?? 0) >= rules.dailyLimit) continue;
    const weekday = weekdayOf(date);
    let windows = hours.windows.filter((w) => w.weekday === weekday).sort((a, b) => a.start - b.start);
    if (windows.length === 0 && q.holidayOverrides && q.holidayOverrides.length > 0 && isCompensatoryWorkday(date, q.holidayOverrides)) {
      const fallbackWeekday = hours.windows.some((w) => w.weekday === 1) ? 1 : hours.windows[0]?.weekday;
      if (fallbackWeekday !== undefined) {
        windows = hours.windows.filter((w) => w.weekday === fallbackWeekday).sort((a, b) => a.start - b.start);
      }
    }
    for (const w of windows) {
      const start = Math.max(zonedInstant(hours.timeZone, date, w.start), earliest);
      const end = Math.min(zonedInstant(hours.timeZone, date, w.end), latestEnd);
      if (end > start) working.push({ start, end });
    }
  }
  const mergedWorking = mergeSortedIntervals(working);
  const widenedBusy = mergeSortedIntervals(
    q.busy.filter((b) => b.end > b.start).map((b) => ({ start: b.start - after, end: b.end + before })),
  );
  return subtractSortedIntervals(mergedWorking, widenedBusy);
}

/**
 * Shared free slots across all participants by intersecting each participant's continuous free intervals before
 * slicing on `stepMin` (#13333). Avoids missing valid overlap when participants have offset working windows
 * (for example 09:00-17:00 vs 09:15-17:15 with 30-minute slots).
 */
export function sharedFreeSlots(participants: readonly SlotQuery[]): Interval[] {
  const first = participants[0];
  if (!first) return [];
  const duration = first.rules.durationMin * MINUTE_MS;
  const step = (first.rules.stepMin ?? first.rules.durationMin) * MINUTE_MS;
  if (duration <= 0 || step <= 0) return [];

  let shared = freeIntervalsOf(first);
  for (let i = 1; i < participants.length && shared.length > 0; i += 1) {
    shared = intersectSortedIntervals(shared, freeIntervalsOf(participants[i]!));
  }

  const alignMs = Math.max(1, Math.min(15, first.rules.stepMin ?? first.rules.durationMin)) * MINUTE_MS;
  const slots: Interval[] = [];
  for (const iv of shared) {
    const startAligned = iv.start % alignMs === 0 ? iv.start : Math.ceil(iv.start / alignMs) * alignMs;
    for (let start = startAligned; start + duration <= iv.end; start += step) {
      slots.push({ start, end: start + duration });
    }
  }
  return slots;
}

// Outside calendars a member connects (#1374, decision CAL-4). Busy times flow in; only start and end are kept.
export const CALENDAR_PROVIDERS = ['google', 'microsoft', 'caldav'] as const;
export type CalendarProvider = (typeof CALENDAR_PROVIDERS)[number];
// The OAuth providers a connect dialog exists for; CalDAV has no dialog.
export const CALENDAR_OAUTH_PROVIDERS = ['google_calendar', 'microsoft_calendar'] as const;
export const zCalendarOAuthProvider = z.enum(CALENDAR_OAUTH_PROVIDERS);
export type CalendarOAuthProvider = z.infer<typeof zCalendarOAuthProvider>;
export const CALENDAR_CONNECTION_STATUSES = ['active', 'expired'] as const;
// The farthest an event type books ahead (crm horizonDays, at most 365) plus a day: busy time is read that far.
export const CALENDAR_SYNC_DAYS = 366;
// Write-back (#2124): the Google scope that lets a connection insert, change and delete events (the connect dialog asks for it
// next to free/busy when the member opts in), and how many failed sweeps in a row stop a link retrying until its booking changes.
export const GOOGLE_CALENDAR_EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned';
export const CALENDAR_LINK_MAX_ATTEMPTS = 6;
// Reading the member's own meetings (Meetings B1, #3165): the Google scope that lets a connection read the events of the calendars the member owns. The connect dialog asks for it next to free/busy
// only when the member turns "Cho Ludy đọc tên và giờ cuộc họp trong lịch" on (the same value as the channel package's GOOGLE_CALENDAR_EVENTS_READ_SCOPE, pinned by a test).
export const GOOGLE_CALENDAR_EVENTS_READ_SCOPE = 'https://www.googleapis.com/auth/calendar.events.owned.readonly';
// Outlook (Meetings B3, #3167): the delegated Microsoft Graph permission that reads the member's own events (the same value as the channel package's MICROSOFT_CALENDAR_READ_SCOPE, pinned by a test).
// Microsoft has no narrower calendar read, so a connection carries it from the connect and the member's switch decides what Ludy reads and keeps.
export const MICROSOFT_CALENDAR_READ_SCOPE = 'Calendars.ReadBasic';
// Outlook write-back (C6c, #2125): the delegated Graph permission that lets a connection create, change and delete events in the member's own calendars (the same value as the channel package's
// MICROSOFT_CALENDAR_WRITE_SCOPE, pinned by a test). The connect dialog asks for it, in place of the basic read, only when the member opts in to write-back; it covers the basic read, so a
// connection that holds it also carries MICROSOFT_CALENDAR_READ_SCOPE in its scopes.
export const MICROSOFT_CALENDAR_WRITE_SCOPE = 'Calendars.ReadWrite';
// CalDAV (C6d, #2126): the label a connection carries when its account may write to the calendar (the server's privilege list allows it, or the server sends none). Not a grant a provider
// issued (CalDAV has none): the same value as the channel package's CALDAV_WRITE_SCOPE, pinned by a test.
export const CALDAV_WRITE_SCOPE = 'caldav.write';
// The grant a provider's connection must carry for bookings to be written through it, or null for a provider that has none.
export function calendarWriteScope(provider: string): string | null {
  return provider === 'google' ? GOOGLE_CALENDAR_EVENTS_SCOPE : provider === 'microsoft' ? MICROSOFT_CALENDAR_WRITE_SCOPE : provider === 'caldav' ? CALDAV_WRITE_SCOPE : null;
}
// What the member types to connect a CalDAV calendar (C6d): the address of the calendar or of the server, the account's user name and an app password. The password is sealed by the server
// at once and never read back.
export const zCalDavConnect = z.strictObject({
  serverUrl: z.url({ protocol: /^https$/ }).max(500),
  username: z.string().trim().min(1).max(200),
  password: z.string().min(1).max(500),
});
// Whether a connection's grant carries the permission to write bookings.
export function canWriteBackWith(provider: string, scopes: readonly string[]): boolean {
  const scope = calendarWriteScope(provider);
  return scope !== null && scopes.includes(scope);
}

// ---------------------------------------------------------------------------------------------------------------------
// Unified Calendar Slice 1 (#13243)

export const zCalendarUnifiedRangeInput = z
  .strictObject({
    from: zInstant,
    to: zInstant,
    timeZone: zTimeZone.optional().default(DEFAULT_TIME_ZONE),
    layers: z.array(zCalendarLayerId).min(1).max(CALENDAR_LAYER_IDS.length).optional(),
    legalEntityId: zId.optional(),
    teammateUserIds: z.array(zId).max(CALENDAR_TEAMMATE_OVERLAY_MAX).optional(),
  })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), {
    message: 'to must be after from',
    path: ['to'],
  })
  // Allow +1 hour over CALENDAR_UNIFIED_MAX_DAYS * DAY_MS so a 42-day Month view crossing a DST fall-back
  // transition (1,009 hours) preserves the full final local day without cutting off 23:00-24:00.
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= CALENDAR_UNIFIED_MAX_DAYS * DAY_MS + 3_600_000, {
    message: `a unified calendar range spans at most ${CALENDAR_UNIFIED_MAX_DAYS} days`,
    path: ['to'],
  });
export type CalendarUnifiedRangeInput = z.input<typeof zCalendarUnifiedRangeInput>;

export const zCalendarTeammateBusyBlock = z.strictObject({
  startsAt: zInstant,
  endsAt: zInstant,
  availability: zCalendarTeammateAvailability,
});
export type CalendarTeammateBusyBlock = z.infer<typeof zCalendarTeammateBusyBlock>;

export const zCalendarTeammateOverlay = z.strictObject({
  userId: zId,
  displayName: z.string().max(200),
  busy: z.array(zCalendarTeammateBusyBlock).max(500),
});
export type CalendarTeammateOverlay = z.infer<typeof zCalendarTeammateOverlay>;

export const zCalendarGridItem = z.strictObject({
  id: z.string().min(1).max(200),
  layer: zCalendarLayerId,
  source: zCalendarGridItemSource,
  title: z.string().max(240),
  startsAt: zInstant,
  endsAt: zInstant,
  allDay: z.boolean(),
  timeZone: zTimeZone,
  status: zCalendarGridItemStatus,
  rsvpStatus: zAgendaRsvpStatus.optional(),
  provider: z.enum(CALENDAR_PROVIDERS).optional(),
  joinUrl: z.string().max(CALENDAR_JOIN_URL_MAX).nullable(),
  href: z.string().max(300).nullable(),
  editable: z.boolean().optional(),
  syncExternal: z.boolean().optional(),
  attendees: z.array(zCalendarAttendeeView).max(CALENDAR_EVENT_MAX_ATTENDEES).optional(),
  myRsvpStatus: zCalendarAttendeeRsvpStatus.nullable().optional(),
  meta: z.record(z.string().max(40), z.union([z.string().max(120), z.number(), z.boolean(), z.null()])).optional(),
});
export type CalendarGridItem = z.infer<typeof zCalendarGridItem>;

export const zCalendarHolidayItem = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  name: z.string().max(120),
  kind: z.enum(['public_holiday', 'company_holiday', 'compensatory_workday']),
});
export type CalendarHolidayItem = z.infer<typeof zCalendarHolidayItem>;

export const zCalendarLayerMeta = z.strictObject({
  available: z.boolean(),
  truncated: z.boolean(),
  count: z.number().int().min(0),
});
export type CalendarLayerMeta = z.infer<typeof zCalendarLayerMeta>;

export const zCalendarUnifiedRangeResult = z.strictObject({
  from: zInstant,
  to: zInstant,
  timeZone: zTimeZone,
  workingHours: zWorkingHours,
  holidays: z.array(zCalendarHolidayItem),
  items: z.array(zCalendarGridItem).max(CALENDAR_UNIFIED_MAX_ITEMS),
  truncated: z.boolean(),
  layerMeta: z.record(zCalendarLayerId, zCalendarLayerMeta),
  teammates: z.array(zCalendarTeammateOverlay).max(CALENDAR_TEAMMATE_OVERLAY_MAX).optional(),
});
export type CalendarUnifiedRangeResult = z.infer<typeof zCalendarUnifiedRangeResult>;

// ---------------------------------------------------------------------------------------------------------------------
// Unified Calendar Slice 3 (#13333): deterministic multi-member open-slot finder & metered Vy scheduling proposals

export const zCalendarFindOpenSlotsInput = z
  .strictObject({
    userIds: z.array(zId).max(CALENDAR_TEAMMATE_OVERLAY_MAX).optional(),
    from: zInstant,
    to: zInstant,
    durationMin: z.number().int().min(15).max(480).default(30),
    stepMin: z.number().int().min(15).max(120).optional(),
    timeZone: zTimeZone.optional().default(DEFAULT_TIME_ZONE),
    limit: z.number().int().min(1).max(CALENDAR_OPEN_SLOTS_MAX_LIMIT).optional().default(CALENDAR_OPEN_SLOTS_DEFAULT_LIMIT),
    legalEntityId: zId.optional(),
    excludeEventId: zId.optional(),
  })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), {
    message: 'to must be after from',
    path: ['to'],
  })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= CALENDAR_UNIFIED_MAX_DAYS * DAY_MS + 3_600_000, {
    message: `open-slot search spans at most ${CALENDAR_UNIFIED_MAX_DAYS} days`,
    path: ['to'],
  });
export type CalendarFindOpenSlotsInput = z.input<typeof zCalendarFindOpenSlotsInput>;

export const zCalendarOpenSlot = z.strictObject({
  start: zInstant,
  end: zInstant,
  score: z.number().int().min(0).max(100),
  localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  timeOfDay: z.enum(['morning', 'afternoon', 'other']),
});
export type CalendarOpenSlot = z.infer<typeof zCalendarOpenSlot>;

export const zCalendarConflictPair = z.strictObject({
  eventId: zId,
  title: z.string().max(240),
  startsAt: zInstant,
  endsAt: zInstant,
  editable: z.boolean(),
  conflictsWithTitle: z.string().max(240),
  conflictsWithStartsAt: zInstant,
  conflictsWithEndsAt: zInstant,
});
export type CalendarConflictPair = z.infer<typeof zCalendarConflictPair>;

export const zCalendarFindOpenSlotsResult = z.strictObject({
  from: zInstant,
  to: zInstant,
  timeZone: zTimeZone,
  durationMin: z.number().int().min(15).max(480),
  participantUserIds: z.array(zId).max(CALENDAR_TEAMMATE_OVERLAY_MAX + 1),
  slots: z.array(zCalendarOpenSlot).max(CALENDAR_OPEN_SLOTS_MAX_LIMIT),
  totalAvailable: z.number().int().min(0),
  conflicts: z.array(zCalendarConflictPair).max(20),
});
export type CalendarFindOpenSlotsResult = z.infer<typeof zCalendarFindOpenSlotsResult>;

export const CALENDAR_VY_AI_STATES = ['off', 'busy', 'budget', 'failed', 'used'] as const;
export const zCalendarVyAiState = z.enum(CALENDAR_VY_AI_STATES);
export type CalendarVyAiState = z.infer<typeof zCalendarVyAiState>;

export const zCalendarVyScheduleInput = z
  .strictObject({
    from: zInstant,
    to: zInstant,
    timeZone: zTimeZone.optional().default(DEFAULT_TIME_ZONE),
    teammateUserIds: z.array(zId).max(CALENDAR_TEAMMATE_OVERLAY_MAX).optional(),
    durationMin: z.number().int().min(15).max(480).optional().default(30),
    legalEntityId: zId.optional(),
    locale: z.enum(['vi', 'en']).optional().default('vi'),
  })
  .refine((v) => Date.parse(v.to) > Date.parse(v.from), {
    message: 'to must be after from',
    path: ['to'],
  })
  .refine((v) => Date.parse(v.to) - Date.parse(v.from) <= CALENDAR_UNIFIED_MAX_DAYS * DAY_MS + 3_600_000, {
    message: `scheduling proposal range spans at most ${CALENDAR_UNIFIED_MAX_DAYS} days`,
    path: ['to'],
  });
export type CalendarVyScheduleInput = z.input<typeof zCalendarVyScheduleInput>;

export const zCalendarVySlotProposal = z.strictObject({
  id: z.string().min(1).max(120),
  kind: z.literal('schedule_slot'),
  start: zInstant,
  end: zInstant,
  attendeeUserIds: z.array(zId).max(CALENDAR_TEAMMATE_OVERLAY_MAX),
  titleSuggestion: z.string().max(160),
  reason: z.string().max(280),
  requiresApproval: z.literal(true),
});
export type CalendarVySlotProposal = z.infer<typeof zCalendarVySlotProposal>;

export const zCalendarVyRescheduleProposal = z.strictObject({
  id: z.string().min(1).max(120),
  kind: z.literal('reschedule_conflict'),
  eventId: zId,
  eventTitle: z.string().max(240),
  currentStartsAt: zInstant,
  currentEndsAt: zInstant,
  proposedStart: zInstant,
  proposedEnd: zInstant,
  conflictsWithTitle: z.string().max(240),
  reason: z.string().max(280),
  requiresApproval: z.literal(true),
});
export type CalendarVyRescheduleProposal = z.infer<typeof zCalendarVyRescheduleProposal>;

export const zCalendarVyPreMeetingBrief = z.strictObject({
  id: z.string().min(1).max(120),
  kind: z.literal('pre_meeting_brief'),
  eventTitle: z.string().max(240),
  startsAt: zInstant,
  endsAt: zInstant,
  source: z.enum(['meeting_agenda', 'crm_booking', 'calendar_event']),
  href: z.string().max(300).nullable(),
  summary: z.string().max(320),
  talkingPoints: z.array(z.string().max(200)).max(3),
});
export type CalendarVyPreMeetingBrief = z.infer<typeof zCalendarVyPreMeetingBrief>;

export const zCalendarVyScheduleResult = z.strictObject({
  ai: zCalendarVyAiState,
  proposedByAi: z.boolean(),
  tainted: z.literal(true),
  slotProposals: z.array(zCalendarVySlotProposal).max(3),
  rescheduleProposals: z.array(zCalendarVyRescheduleProposal).max(3),
  preMeetingBriefs: z.array(zCalendarVyPreMeetingBrief).max(3),
});
export type CalendarVyScheduleResult = z.infer<typeof zCalendarVyScheduleResult>;
// The grant a provider's connection must carry for the member's meetings to be read through it, or null for a provider that has none.
export function calendarReadScope(provider: string): string | null {
  return provider === 'google' ? GOOGLE_CALENDAR_EVENTS_READ_SCOPE : provider === 'microsoft' ? MICROSOFT_CALENDAR_READ_SCOPE : null;
}
// Whether a connection's grant carries that scope.
export function canReadEventsWith(provider: string, scopes: readonly string[]): boolean {
  const scope = calendarReadScope(provider);
  return scope !== null && scopes.includes(scope);
}

export const zCalendarConnectionView = z.strictObject({
  id: zId,
  provider: z.enum(CALENDAR_PROVIDERS),
  displayName: z.string(),
  status: z.enum(CALENDAR_CONNECTION_STATUSES),
  statusReason: z.string().nullable(),
  lastSyncedAt: zInstant.nullable(),
  writeBack: z.boolean(),
  // The grant carries the events scope, so write-back may be turned on; false: the member connects again, asking for it.
  canWriteBack: z.boolean(),
  // Opt-in two-way write-back for personal timeblocked to-dos (#6753, ADR-0067); both default to false.
  writeBackTodos: z.boolean(),
  todoWriteBackTitles: z.boolean(),
  // B1: the member's switch for reading their meetings' names and times, and whether the grant carries the events-read scope (false: the member connects again, asking for it).
  readEvents: z.boolean(),
  canReadEvents: z.boolean(),
  connectedAt: zInstant,
});
export type CalendarConnectionView = z.infer<typeof zCalendarConnectionView>;

/** The binding a connection's tokens are sealed for (org, provider, account): the OAuth callback seals, the sync opens. */
export function calendarBinding(orgId: string, provider: CalendarProvider, externalAccount: string) {
  return { orgId, provider: `calendar:${provider}`, externalAccountId: externalAccount };
}
