// SPDX-License-Identifier: AGPL-3.0-only
// Pure date, range, overlap-packing, and layer-preference helpers for Unified Calendar Slice 1 (#13243).
import {
  CALENDAR_LAYER_IDS,
  DEFAULT_ON_CALENDAR_LAYERS,
  type CalendarGridItem,
  type CalendarLayerId,
  type CalendarTeammateAvailability,
  type CalendarTeammateOverlay,
} from '@ludy/kernel-contract';
import { fingerprintUserId } from '../../lib/shell-cache.ts';
import { VIETNAM_ZONE, isVietnamZone, zonePlace } from '../../lib/booking.ts';

export type CalendarViewMode = 'day' | 'week' | 'month';

export const CALENDAR_LAYER_PREFS_PREFIX = 'ludy:calendar:layers-v1:';
const LAYER_ID_SET: ReadonlySet<string> = new Set(CALENDAR_LAYER_IDS);

export const PERSONAL_CALENDAR_LAYERS: readonly CalendarLayerId[] = [
  'my_calendar',
  'my_tasks',
  'meetings',
  'crm_bookings',
];

export const TEAM_CALENDAR_LAYERS: readonly CalendarLayerId[] = [
  'hr_events',
  'finance_tax',
  'social_posts',
];

export interface CalendarLayerVisual {
  readonly accentBorder: string;
  readonly cardBg: string;
  readonly dotBg: string;
  readonly badgeBg: string;
}

export const CALENDAR_LAYER_VISUALS: Readonly<Record<CalendarLayerId, CalendarLayerVisual>> = {
  my_calendar: {
    accentBorder: 'border-l-primary',
    cardBg: 'bg-primary/10 hover:bg-primary/15 text-foreground border-primary/25',
    dotBg: 'bg-primary',
    badgeBg: 'bg-primary/12 text-foreground',
  },
  my_tasks: {
    accentBorder: 'border-l-warning',
    cardBg: 'bg-warning/12 hover:bg-warning/18 text-foreground border-warning/30',
    dotBg: 'bg-warning',
    badgeBg: 'bg-warning/15 text-foreground',
  },
  meetings: {
    accentBorder: 'border-l-label-purple',
    cardBg: 'bg-label-purple/12 hover:bg-label-purple/18 text-foreground border-label-purple/30',
    dotBg: 'bg-label-purple',
    badgeBg: 'bg-label-purple/15 text-foreground',
  },
  crm_bookings: {
    accentBorder: 'border-l-label-green',
    cardBg: 'bg-label-green/12 hover:bg-label-green/18 text-foreground border-label-green/30',
    dotBg: 'bg-label-green',
    badgeBg: 'bg-label-green/15 text-foreground',
  },
  hr_events: {
    accentBorder: 'border-l-label-blue',
    cardBg: 'bg-label-blue/12 hover:bg-label-blue/18 text-foreground border-label-blue/30',
    dotBg: 'bg-label-blue',
    badgeBg: 'bg-label-blue/15 text-foreground',
  },
  finance_tax: {
    accentBorder: 'border-l-label-red',
    cardBg: 'bg-label-red/12 hover:bg-label-red/18 text-foreground border-label-red/30',
    dotBg: 'bg-label-red',
    badgeBg: 'bg-label-red/15 text-foreground',
  },
  social_posts: {
    accentBorder: 'border-l-label-pink',
    cardBg: 'bg-label-pink/12 hover:bg-label-pink/18 text-foreground border-label-pink/30',
    dotBg: 'bg-label-pink',
    badgeBg: 'bg-label-pink/15 text-foreground',
  },
};

export interface CalendarLayerPrefsScope {
  readonly orgId?: string | undefined;
  readonly userId?: string | undefined;
  readonly slug?: string | undefined;
}

export function calendarLayerPrefsKey(scope: CalendarLayerPrefsScope | null | undefined): string | null {
  if (!scope) return null;
  const orgPart = scope.orgId?.trim() || scope.slug?.trim() || '';
  if (!orgPart) return null;
  const userPart = scope.userId?.trim() ? fingerprintUserId(scope.userId) : 'anon';
  return `${CALENDAR_LAYER_PREFS_PREFIX}${userPart}:${encodeURIComponent(orgPart)}`;
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function readCalendarLayerPrefs(
  scope: CalendarLayerPrefsScope | null | undefined,
  storage?: Pick<Storage, 'getItem'> | null,
): CalendarLayerId[] {
  const key = calendarLayerPrefsKey(scope);
  if (!key) return [...DEFAULT_ON_CALENDAR_LAYERS];
  try {
    const store = storage === undefined ? safeLocalStorage() : storage;
    if (!store) return [...DEFAULT_ON_CALENDAR_LAYERS];
    const raw = store.getItem(key);
    if (!raw) return [...DEFAULT_ON_CALENDAR_LAYERS];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_ON_CALENDAR_LAYERS];
    const seen = new Set<string>();
    const out: CalendarLayerId[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && LAYER_ID_SET.has(entry) && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry as CalendarLayerId);
      }
    }
    return out;
  } catch {
    return [...DEFAULT_ON_CALENDAR_LAYERS];
  }
}

export function writeCalendarLayerPrefs(
  scope: CalendarLayerPrefsScope | null | undefined,
  layers: readonly CalendarLayerId[],
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const key = calendarLayerPrefsKey(scope);
  if (!key) return;
  try {
    const store = storage === undefined ? safeLocalStorage() : storage;
    if (!store) return;
    const unique = Array.from(new Set(layers.filter((id) => LAYER_ID_SET.has(id))));
    store.setItem(key, JSON.stringify(unique));
  } catch {
    // Ignore private-browsing or quota errors.
  }
}

export function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseYmd(ymd: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

export function addDaysYmd(ymd: string, deltaDays: number): string {
  const parts = parseYmd(ymd);
  if (!parts) return ymd;
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + deltaDays));
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function addMonthsYmd(ymd: string, deltaMonths: number): string {
  const parts = parseYmd(ymd);
  if (!parts) return ymd;
  const targetFirst = new Date(Date.UTC(parts.year, parts.month - 1 + deltaMonths, 1));
  const lastDay = new Date(Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0)).getUTCDate();
  return formatYmd(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, Math.min(parts.day, lastDay));
}

// 1 = Monday ... 7 = Sunday (ISO weekday, matching workingHours.weekday and VN calendar conventions).
export function isoWeekdayOfYmd(ymd: string): number {
  const parts = parseYmd(ymd);
  if (!parts) return 1;
  const dow = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

export function startOfWeekMonYmd(ymd: string): string {
  const weekday = isoWeekdayOfYmd(ymd);
  return addDaysYmd(ymd, -(weekday - 1));
}

export function monthGridDays(year: number, month: number): string[] {
  const first = formatYmd(year, month, 1);
  const start = startOfWeekMonYmd(first);
  return Array.from({ length: 42 }, (_, idx) => addDaysYmd(start, idx));
}

const ZONED_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const ZONED_FORMATTER_CACHE_MAX = 32;

function getZonedFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = ZONED_FORMATTER_CACHE.get(timeZone);
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    if (ZONED_FORMATTER_CACHE.size >= ZONED_FORMATTER_CACHE_MAX) {
      const oldestKey = ZONED_FORMATTER_CACHE.keys().next().value;
      if (oldestKey !== undefined) ZONED_FORMATTER_CACHE.delete(oldestKey);
    }
    ZONED_FORMATTER_CACHE.set(timeZone, formatter);
    return formatter;
  } catch {
    return null;
  }
}

export function zonedPartsOf(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  ymd: string;
} {
  const formatter = getZonedFormatter(timeZone);
  if (formatter) {
    const parts = formatter.formatToParts(date);
    const num = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    const year = num('year');
    const month = num('month');
    const day = num('day');
    const rawHour = num('hour');
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = num('minute');
    return { year, month, day, hour, minute, ymd: formatYmd(year, month, day) };
  }
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  return {
    year,
    month,
    day,
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    ymd: formatYmd(year, month, day),
  };
}

export function todayLocalYmd(timeZone: string, now: Date = new Date()): string {
  return zonedPartsOf(now, timeZone).ymd;
}

export function localMidnightUtcMs(ymd: string, timeZone: string): number {
  const parts = parseYmd(ymd);
  if (!parts) return Date.now();
  const baseUtc = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0);
  // Two-pass fixed-point offset resolution (exact across DST transitions).
  let guess = baseUtc;
  for (let i = 0; i < 2; i += 1) {
    const zp = zonedPartsOf(new Date(guess), timeZone);
    const zonedAsUtc = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, 0);
    guess += baseUtc - zonedAsUtc;
  }
  return guess;
}

export interface CalendarVisibleRange {
  readonly view: CalendarViewMode;
  readonly anchorYmd: string;
  readonly startYmd: string;
  readonly endYmd: string;
  readonly days: readonly string[];
  readonly fromIso: string;
  readonly toIso: string;
}

export function visibleRangeForView(
  view: CalendarViewMode,
  anchorYmd: string,
  timeZone: string,
): CalendarVisibleRange {
  let days: string[];
  if (view === 'day') {
    days = [anchorYmd];
  } else if (view === 'week') {
    const start = startOfWeekMonYmd(anchorYmd);
    days = Array.from({ length: 7 }, (_, i) => addDaysYmd(start, i));
  } else {
    const parts = parseYmd(anchorYmd) ?? parseYmd(todayLocalYmd(timeZone))!;
    days = monthGridDays(parts.year, parts.month);
  }
  const startYmd = days[0]!;
  const endYmd = days[days.length - 1]!;
  const afterEndYmd = addDaysYmd(endYmd, 1);
  // Preserve exact local midnight of the day after endYmd (42 local calendar days, which may be 1,009h across DST fall-back).
  const fromMs = localMidnightUtcMs(startYmd, timeZone);
  const toMs = localMidnightUtcMs(afterEndYmd, timeZone);
  return {
    view,
    anchorYmd,
    startYmd,
    endYmd,
    days,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(toMs).toISOString(),
  };
}

export function shiftAnchorDate(view: CalendarViewMode, anchorYmd: string, direction: -1 | 1): string {
  if (view === 'day') return addDaysYmd(anchorYmd, direction);
  if (view === 'week') return addDaysYmd(anchorYmd, direction * 7);
  return addMonthsYmd(anchorYmd, direction);
}

export interface DayUtcBounds {
  readonly ymd: string;
  readonly startMs: number;
  readonly endMs: number;
}

export function dayBoundsUtcMs(dayYmd: string, timeZone: string): DayUtcBounds {
  return {
    ymd: dayYmd,
    startMs: localMidnightUtcMs(dayYmd, timeZone),
    endMs: localMidnightUtcMs(addDaysYmd(dayYmd, 1), timeZone),
  };
}

/**
 * Precomputes each day's UTC bounds once and indexes items by overlapping day in O(days + items * touchedDays),
 * avoiding repeated Intl.DateTimeFormat / midnight calculations inside render loops.
 */
export function indexItemsByDay(
  days: readonly string[],
  items: readonly CalendarGridItem[],
  timeZone: string,
): Map<string, CalendarGridItem[]> {
  const map = new Map<string, CalendarGridItem[]>();
  if (days.length === 0) return map;
  const bounds = days.map((ymd) => dayBoundsUtcMs(ymd, timeZone));
  for (const b of bounds) map.set(b.ymd, []);
  for (const item of items) {
    const itemStart = Date.parse(item.startsAt);
    const itemEnd = Date.parse(item.endsAt);
    if (Number.isNaN(itemStart) || Number.isNaN(itemEnd)) continue;
    const effectiveEnd = itemEnd > itemStart ? itemEnd : itemStart + 60_000;
    for (const b of bounds) {
      if (itemStart < b.endMs && effectiveEnd > b.startMs) {
        map.get(b.ymd)!.push(item);
      }
    }
  }
  return map;
}

export interface MinuteBand {
  readonly start: number;
  readonly end: number;
}

export function localWallTimeUtcMs(ymd: string, minuteOfDay: number, timeZone: string): number {
  if (minuteOfDay <= 0) return localMidnightUtcMs(ymd, timeZone);
  if (minuteOfDay >= 1440) return localMidnightUtcMs(addDaysYmd(ymd, 1), timeZone);
  const parts = parseYmd(ymd);
  if (!parts) return Date.now();
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  const baseUtc = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, 0);
  let guess = baseUtc;
  for (let i = 0; i < 2; i += 1) {
    const zp = zonedPartsOf(new Date(guess), timeZone);
    const zonedAsUtc = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, 0);
    guess += baseUtc - zonedAsUtc;
  }
  return guess;
}

export function localWallTimeUtcIso(ymd: string, minuteOfDay: number, timeZone: string): string {
  return new Date(localWallTimeUtcMs(ymd, minuteOfDay, timeZone)).toISOString();
}

/**
 * Snaps a vertical pixel offset inside a 24-hour day column to a 15-minute increment (#13257).
 */
export function snapOffsetToQuarterMinute(
  offsetY: number,
  hourHeightPx: number,
  mode: 'floor' | 'round' = 'floor',
): number {
  if (!Number.isFinite(offsetY) || !Number.isFinite(hourHeightPx) || hourHeightPx <= 0) return 0;
  const quarters = (offsetY / hourHeightPx) * 4;
  const snapped = (mode === 'round' ? Math.round(quarters) : Math.floor(quarters)) * 15;
  const maxMinute = mode === 'floor' ? 1425 : 1440;
  return Math.max(0, Math.min(maxMinute, snapped));
}

/**
 * Resolves a 15-minute click-drag selection into a normalized [startMinute, endMinute] range.
 * Simple clicks (drag delta < 15 min) default to a 30-minute slot clamped at 24:00.
 */
export function resolveDragMinuteRange(
  anchorMinute: number,
  currentMinute: number,
): { readonly startMinute: number; readonly endMinute: number } {
  const clampedAnchor = Math.max(0, Math.min(1425, Math.floor(anchorMinute / 15) * 15));
  const clampedCurrent = Math.max(0, Math.min(1440, Math.round(currentMinute / 15) * 15));
  const minMinute = Math.min(clampedAnchor, clampedCurrent);
  const maxMinute = Math.max(clampedAnchor, clampedCurrent);
  if (maxMinute - minMinute >= 15) {
    return { startMinute: minMinute, endMinute: Math.min(1440, maxMinute) };
  }
  return { startMinute: clampedAnchor, endMinute: Math.min(1440, clampedAnchor + 30) };
}

export function formatMinuteClock(minute: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(minute)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function projectWorkWindowToDisplayDay(
  wStartMs: number,
  wEndMs: number,
  dayStart: number,
  dayEnd: number,
  displayTimeZone: string,
): MinuteBand | null {
  if (wStartMs >= dayEnd || wEndMs <= dayStart) return null;
  const clampedStart = Math.max(dayStart, wStartMs);
  const clampedEnd = Math.min(dayEnd, wEndMs);
  let startMin: number;
  if (clampedStart <= dayStart) {
    startMin = 0;
  } else {
    const sParts = zonedPartsOf(new Date(clampedStart), displayTimeZone);
    startMin = Math.max(0, Math.min(1439, sParts.hour * 60 + sParts.minute));
  }
  let endMin: number;
  if (clampedEnd >= dayEnd) {
    endMin = 1440;
  } else {
    const eParts = zonedPartsOf(new Date(clampedEnd), displayTimeZone);
    const clockEnd = eParts.hour * 60 + eParts.minute;
    const resolvedEnd =
      clockEnd > startMin
        ? clockEnd
        : clockEnd === 0
          ? 1440
          : startMin + Math.round((clampedEnd - clampedStart) / 60_000);
    endMin = Math.max(0, Math.min(1440, resolvedEnd));
  }
  return endMin > startMin ? { start: startMin, end: endMin } : null;
}

/**
 * Computes non-working minute bands [0..1440] on `dayYmd` in `displayTimeZone`, preserving multiple shifts
 * per day (e.g. 08:00-12:00 and 13:00-17:00 so lunch break stays shaded) and converting from `workingHours.timeZone`
 * using local clock minutes so shading stays aligned with grid hour rows across DST transitions.
 */
export function nonWorkingBandsForDay(
  workingHours: { readonly timeZone: string; readonly windows: ReadonlyArray<{ readonly weekday: number; readonly start: number; readonly end: number }> },
  dayYmd: string,
  displayTimeZone: string,
  isCompensatoryWorkday = false,
): MinuteBand[] {
  const workTz = workingHours.timeZone || displayTimeZone;
  const { startMs: dayStart, endMs: dayEnd } = dayBoundsUtcMs(dayYmd, displayTimeZone);

  // Check yesterday, today, and tomorrow in workingHours.timeZone so timezone offsets crossing midnight are exact.
  const candidateYmds = [addDaysYmd(dayYmd, -1), dayYmd, addDaysYmd(dayYmd, 1)];
  const workIntervals: MinuteBand[] = [];
  for (const srcYmd of candidateYmds) {
    const weekday = isoWeekdayOfYmd(srcYmd);
    for (const w of workingHours.windows) {
      if (w.weekday !== weekday || w.end <= w.start) continue;
      const wStartMs = localWallTimeUtcMs(srcYmd, w.start, workTz);
      const wEndMs = localWallTimeUtcMs(srcYmd, w.end, workTz);
      const band = projectWorkWindowToDisplayDay(wStartMs, wEndMs, dayStart, dayEnd, displayTimeZone);
      if (band) workIntervals.push(band);
    }
  }

  // On a compensatory make-up workday falling on a weekend (no normal windows for that weekday), apply the org's
  // representative weekday windows (Monday if defined, else lowest weekday) so it is NOT shaded as a full day off.
  if (workIntervals.length === 0 && isCompensatoryWorkday && workingHours.windows.length > 0) {
    const templateWeekday = workingHours.windows.some((w) => w.weekday === 1 && w.end > w.start)
      ? 1
      : workingHours.windows.reduce((min, w) => (w.end > w.start ? Math.min(min, w.weekday) : min), 7);
    for (const w of workingHours.windows) {
      if (w.weekday !== templateWeekday || w.end <= w.start) continue;
      const wStartMs = localWallTimeUtcMs(dayYmd, w.start, workTz);
      const wEndMs = localWallTimeUtcMs(dayYmd, w.end, workTz);
      const band = projectWorkWindowToDisplayDay(wStartMs, wEndMs, dayStart, dayEnd, displayTimeZone);
      if (band) workIntervals.push(band);
    }
  }

  if (workIntervals.length === 0) {
    return [{ start: 0, end: 1440 }];
  }

  workIntervals.sort((a, b) => a.start - b.start || a.end - b.end);
  const mergedWork: MinuteBand[] = [workIntervals[0]!];
  for (let i = 1; i < workIntervals.length; i += 1) {
    const cur = workIntervals[i]!;
    const last = mergedWork[mergedWork.length - 1]!;
    if (cur.start <= last.end) {
      mergedWork[mergedWork.length - 1] = { start: last.start, end: Math.max(last.end, cur.end) };
    } else {
      mergedWork.push(cur);
    }
  }

  const nonWork: MinuteBand[] = [];
  let cursor = 0;
  for (const band of mergedWork) {
    if (band.start > cursor) {
      nonWork.push({ start: cursor, end: band.start });
    }
    cursor = Math.max(cursor, band.end);
  }
  if (cursor < 1440) {
    nonWork.push({ start: cursor, end: 1440 });
  }
  return nonWork;
}

export interface TimedGridPlacement {
  readonly item: CalendarGridItem;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly column: number;
  readonly columns: number;
}

/**
 * Deterministic greedy interval column packing for overlapping timed events on a single day.
 * Connected overlap clusters share only the columns needed for that cluster so non-overlapping
 * events expand to full column width.
 */
export function packDayOverlaps(
  items: readonly CalendarGridItem[],
  dayYmd: string,
  timeZone: string,
): TimedGridPlacement[] {
  const dayStart = localMidnightUtcMs(dayYmd, timeZone);
  const dayEnd = localMidnightUtcMs(addDaysYmd(dayYmd, 1), timeZone);

  const raw: Array<{ item: CalendarGridItem; startMinute: number; endMinute: number }> = [];
  for (const item of items) {
    if (item.allDay) continue;
    const startMs = Date.parse(item.startsAt);
    const endMs = Date.parse(item.endsAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    const effectiveEndMs = endMs > startMs ? endMs : startMs + 30 * 60_000;
    if (startMs >= dayEnd || effectiveEndMs <= dayStart) continue;
    const clampedStart = Math.max(dayStart, startMs);
    const clampedEnd = Math.min(dayEnd, effectiveEndMs);
    let startMinute: number;
    if (startMs <= dayStart) {
      startMinute = 0;
    } else {
      const sParts = zonedPartsOf(new Date(clampedStart), timeZone);
      startMinute = Math.max(0, Math.min(1439, sParts.hour * 60 + sParts.minute));
    }
    let endMinute: number;
    if (effectiveEndMs >= dayEnd) {
      endMinute = 1440;
    } else {
      const eParts = zonedPartsOf(new Date(clampedEnd), timeZone);
      const clockEnd = eParts.hour * 60 + eParts.minute;
      // On DST fall-back repeated hours, a later instant can carry an equal or earlier local clock minute;
      // fall back to elapsed duration from startMinute in that case so the block retains its visual length.
      const resolvedEnd =
        clockEnd > startMinute
          ? clockEnd
          : clockEnd === 0
            ? 1440
            : startMinute + Math.round((clampedEnd - clampedStart) / 60_000);
      // Reserve at least 30 visual minutes (matching the 22px min card height + 2px gap at 48px/hr)
      // so back-to-back short events (e.g. 15-20m) pack side-by-side instead of overlapping visually.
      endMinute = Math.min(1440, Math.max(startMinute + 30, resolvedEnd));
    }
    raw.push({ item, startMinute, endMinute });
  }

  raw.sort((a, b) =>
    a.startMinute - b.startMinute ||
    b.endMinute - a.endMinute ||
    a.item.id.localeCompare(b.item.id),
  );

  const placements: TimedGridPlacement[] = [];
  let cluster: Array<{ item: CalendarGridItem; startMinute: number; endMinute: number; column: number }> = [];
  let clusterEnd = -1;
  let colEnds: number[] = [];

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const totalCols = Math.max(1, colEnds.length);
    for (const entry of cluster) {
      placements.push({
        item: entry.item,
        startMinute: entry.startMinute,
        endMinute: entry.endMinute,
        column: entry.column,
        columns: totalCols,
      });
    }
    cluster = [];
    colEnds = [];
    clusterEnd = -1;
  };

  for (const entry of raw) {
    if (cluster.length > 0 && entry.startMinute >= clusterEnd) {
      flushCluster();
    }
    let assignedCol = -1;
    for (let c = 0; c < colEnds.length; c += 1) {
      if (colEnds[c]! <= entry.startMinute) {
        assignedCol = c;
        colEnds[c] = entry.endMinute;
        break;
      }
    }
    if (assignedCol === -1) {
      assignedCol = colEnds.length;
      colEnds.push(entry.endMinute);
    }
    cluster.push({ ...entry, column: assignedCol });
    if (entry.endMinute > clusterEnd) clusterEnd = entry.endMinute;
  }
  flushCluster();
  return placements;
}

export function isTentativeOrPending(item: CalendarGridItem): boolean {
  return (
    item.rsvpStatus === 'tentative' ||
    item.rsvpStatus === 'needs_action' ||
    item.status === 'tentative' ||
    item.status === 'needs_action'
  );
}

export function safeInternalDeepLink(slug: string, deepLink: string | null | undefined): string | null {
  if (!deepLink) return null;
  const trimmed = deepLink.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  return `/${encodeURIComponent(slug)}${trimmed}`;
}

export interface TeammateOverlayVisual {
  readonly dotBg: string;
  readonly busyBg: string;
  readonly oooBg: string;
}

export const TEAMMATE_OVERLAY_VISUALS: readonly TeammateOverlayVisual[] = [
  {
    dotBg: 'bg-label-blue',
    busyBg: 'bg-label-blue/10 border-label-blue/30 text-foreground',
    oooBg: 'bg-label-blue/18 border-dashed border-label-blue/50 text-foreground',
  },
  {
    dotBg: 'bg-label-purple',
    busyBg: 'bg-label-purple/10 border-label-purple/30 text-foreground',
    oooBg: 'bg-label-purple/18 border-dashed border-label-purple/50 text-foreground',
  },
  {
    dotBg: 'bg-label-green',
    busyBg: 'bg-label-green/10 border-label-green/30 text-foreground',
    oooBg: 'bg-label-green/18 border-dashed border-label-green/50 text-foreground',
  },
  {
    dotBg: 'bg-warning',
    busyBg: 'bg-warning/10 border-warning/35 text-foreground',
    oooBg: 'bg-warning/18 border-dashed border-warning/55 text-foreground',
  },
  {
    dotBg: 'bg-label-pink',
    busyBg: 'bg-label-pink/10 border-label-pink/30 text-foreground',
    oooBg: 'bg-label-pink/18 border-dashed border-label-pink/50 text-foreground',
  },
];

export function teammateOverlayVisualAt(index: number): TeammateOverlayVisual {
  const safeIdx = Math.abs(index) % TEAMMATE_OVERLAY_VISUALS.length;
  return TEAMMATE_OVERLAY_VISUALS[safeIdx]!;
}

export interface TeammateDayOverlayBand {
  readonly key: string;
  readonly userId: string;
  readonly displayName: string;
  readonly availability: CalendarTeammateAvailability;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly lane: number;
  readonly lanes: number;
  readonly visualIndex: number;
}

/**
 * Projects up to 5 teammates' privacy-filtered busy / out-of-office intervals onto day-local minute bands [0..1440].
 * Each teammate occupies a consistent vertical lane across the day so overlapping teammates stay legible without
 * obscuring or leaking any private event details.
 */
export function packTeammateBusyForDay(
  teammates: readonly CalendarTeammateOverlay[],
  dayYmd: string,
  timeZone: string,
): TeammateDayOverlayBand[] {
  if (teammates.length === 0) return [];
  const { startMs: dayStart, endMs: dayEnd } = dayBoundsUtcMs(dayYmd, timeZone);
  const lanes = teammates.length;
  const bands: TeammateDayOverlayBand[] = [];

  for (let lane = 0; lane < teammates.length; lane += 1) {
    const teammate = teammates[lane]!;
    for (let idx = 0; idx < teammate.busy.length; idx += 1) {
      const block = teammate.busy[idx]!;
      const startMs = Date.parse(block.startsAt);
      const endMs = Date.parse(block.endsAt);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
      const projected = projectWorkWindowToDisplayDay(startMs, endMs, dayStart, dayEnd, timeZone);
      if (!projected) continue;
      bands.push({
        key: `${teammate.userId}:${idx}:${projected.start}:${projected.end}:${block.availability}`,
        userId: teammate.userId,
        displayName: teammate.displayName,
        availability: block.availability,
        startMinute: projected.start,
        endMinute: projected.end,
        lane,
        lanes,
        visualIndex: lane,
      });
    }
  }
  return bands;
}

/**
 * Cheap O(N log N) check for whether the caller has any overlapping non-declined timed events on the current view,
 * used to trigger the deterministic conflict warning without calling the open-slot RPC when no overlaps exist.
 */
export function hasOverlappingTimedItems(items: readonly CalendarGridItem[]): boolean {
  const timed: Array<{ start: number; end: number }> = [];
  for (const item of items) {
    if (item.allDay || item.rsvpStatus === 'declined') continue;
    if (
      item.source !== 'calendar_event' &&
      item.source !== 'external_agenda' &&
      item.source !== 'meeting' &&
      item.source !== 'crm_booking' &&
      item.source !== 'external_busy'
    ) {
      continue;
    }
    const start = Date.parse(item.startsAt);
    const end = Date.parse(item.endsAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    timed.push({ start, end });
  }
  if (timed.length < 2) return false;
  timed.sort((a, b) => a.start - b.start || a.end - b.end);
  let maxEnd = timed[0]!.end;
  for (let i = 1; i < timed.length; i += 1) {
    if (timed[i]!.start < maxEnd) return true;
    if (timed[i]!.end > maxEnd) maxEnd = timed[i]!.end;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------------------
// Secondary timezone (world clock) preference and offset helpers (#13837)

export const CALENDAR_SECONDARY_TZ_PREFS_PREFIX = 'ludy:calendar:secondary-tz-v1:';

export const CURATED_SECONDARY_TIMEZONES: readonly string[] = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Paris',
  'Europe/Berlin',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Bangkok',
  'Asia/Ho_Chi_Minh',
  'Asia/Singapore',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Asia/Seoul',
  'Australia/Sydney',
  'Pacific/Auckland',
];

const VALID_TZ_CACHE = new Map<string, boolean>();
const VALID_TZ_CACHE_MAX = 128;
let cachedSupportedTzList: readonly string[] | null = null;
let cachedSupportedTzSet: ReadonlySet<string> | null = null;

function getSupportedTimeZones(): { readonly list: readonly string[]; readonly set: ReadonlySet<string> } {
  if (cachedSupportedTzList && cachedSupportedTzSet) {
    return { list: cachedSupportedTzList, set: cachedSupportedTzSet };
  }
  let supported: string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === 'function') {
      supported = Intl.supportedValuesOf('timeZone');
    }
  } catch {
    supported = [];
  }
  cachedSupportedTzList = supported;
  cachedSupportedTzSet = new Set(supported);
  return { list: cachedSupportedTzList, set: cachedSupportedTzSet };
}

const SHORT_OFFSET_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();
const SHORT_OFFSET_FORMATTER_CACHE_MAX = 600;

function cachedZoneOffset(timeZone: string, atMs: number): string {
  let formatter = SHORT_OFFSET_FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'shortOffset' });
    } catch {
      return '';
    }
    if (SHORT_OFFSET_FORMATTER_CACHE.size >= SHORT_OFFSET_FORMATTER_CACHE_MAX) {
      const oldestKey = SHORT_OFFSET_FORMATTER_CACHE.keys().next().value;
      if (oldestKey !== undefined) SHORT_OFFSET_FORMATTER_CACHE.delete(oldestKey);
    }
    SHORT_OFFSET_FORMATTER_CACHE.set(timeZone, formatter);
  }
  try {
    const part = formatter.formatToParts(new Date(atMs)).find((p) => p.type === 'timeZoneName');
    const value = part?.value ?? '';
    return value === 'GMT+0' || value === 'GMT-0' ? 'GMT' : value;
  } catch {
    return '';
  }
}

export function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || trimmed !== value) return false;
  if (/[\p{Cc}\p{Cf}]/u.test(trimmed)) return false;
  const { set } = getSupportedTimeZones();
  if (set.has(trimmed)) return true;
  const cached = VALID_TZ_CACHE.get(trimmed);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    valid = true;
  } catch {
    valid = false;
  }
  if (VALID_TZ_CACHE.size >= VALID_TZ_CACHE_MAX) {
    const oldestKey = VALID_TZ_CACHE.keys().next().value;
    if (oldestKey !== undefined) VALID_TZ_CACHE.delete(oldestKey);
  }
  VALID_TZ_CACHE.set(trimmed, valid);
  return valid;
}

export function calendarSecondaryTzPrefsKey(scope: CalendarLayerPrefsScope | null | undefined): string | null {
  if (!scope) return null;
  const orgPart = scope.orgId?.trim() || scope.slug?.trim() || '';
  if (!orgPart) return null;
  const userPart = scope.userId?.trim() ? fingerprintUserId(scope.userId) : 'anon';
  return `${CALENDAR_SECONDARY_TZ_PREFS_PREFIX}${userPart}:${encodeURIComponent(orgPart)}`;
}

export function readCalendarSecondaryTzPref(
  scope: CalendarLayerPrefsScope | null | undefined,
  storage?: Pick<Storage, 'getItem'> | null,
): string | null {
  const key = calendarSecondaryTzPrefsKey(scope);
  if (!key) return null;
  try {
    const store = storage === undefined ? safeLocalStorage() : storage;
    if (!store) return null;
    const raw = store.getItem(key);
    if (!raw) return null;
    return isValidIanaTimeZone(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function writeCalendarSecondaryTzPref(
  scope: CalendarLayerPrefsScope | null | undefined,
  timeZone: string | null,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null,
): void {
  const key = calendarSecondaryTzPrefsKey(scope);
  if (!key) return;
  try {
    const store = storage === undefined ? safeLocalStorage() : storage;
    if (!store) return;
    if (timeZone && isValidIanaTimeZone(timeZone)) {
      store.setItem(key, timeZone);
    } else {
      store.removeItem(key);
    }
  } catch {
    // Ignore private-browsing or quota errors.
  }
}

const LEGACY_TZ_ALIASES: Readonly<Record<string, string>> = {
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Europe/Kiev': 'Europe/Kyiv',
};

/**
 * Canonicalizes legacy IANA zone aliases (e.g. Asia/Saigon -> Asia/Ho_Chi_Minh, Asia/Calcutta -> Asia/Kolkata)
 * so duplicate or no-op secondary time zones are never offered or rendered.
 */
export function canonicalTimeZone(timeZone: string): string {
  if (isVietnamZone(timeZone)) return VIETNAM_ZONE;
  return LEGACY_TZ_ALIASES[timeZone] ?? timeZone;
}

export function areSameTimeZone(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return canonicalTimeZone(a) === canonicalTimeZone(b);
}

export function listAvailableTimeZones(
  current?: string | null,
  exclude?: string | null,
): { readonly curated: readonly string[]; readonly others: readonly string[] } {
  const excludedCanonical = exclude && isValidIanaTimeZone(exclude) ? canonicalTimeZone(exclude) : null;
  const seenCanonical = new Set<string>();
  const curated: string[] = [];
  for (const tz of CURATED_SECONDARY_TIMEZONES) {
    const canon = canonicalTimeZone(tz);
    if (canon === excludedCanonical || !isValidIanaTimeZone(tz) || seenCanonical.has(canon)) continue;
    seenCanonical.add(canon);
    curated.push(tz);
  }
  const others: string[] = [];
  const { list: supported } = getSupportedTimeZones();
  for (const tz of supported) {
    const canon = canonicalTimeZone(tz);
    if (canon === excludedCanonical || seenCanonical.has(canon) || !isValidIanaTimeZone(tz)) continue;
    seenCanonical.add(canon);
    others.push(tz);
  }
  if (current && isValidIanaTimeZone(current)) {
    const currentCanon = canonicalTimeZone(current);
    if (currentCanon !== excludedCanonical && !seenCanonical.has(currentCanon)) {
      others.unshift(current);
    }
  }
  return { curated, others };
}

export function secondaryZoneShortOffset(timeZone: string, atMs: number = Date.now()): string {
  if (!isValidIanaTimeZone(timeZone)) return '';
  const offset = cachedZoneOffset(timeZone, Number.isFinite(atMs) ? atMs : Date.now());
  return offset || timeZone;
}

export function secondaryZoneLabel(timeZone: string, atMs: number = Date.now()): string {
  if (!isValidIanaTimeZone(timeZone)) return '';
  const offset = cachedZoneOffset(timeZone, Number.isFinite(atMs) ? atMs : Date.now());
  const place = timeZone === 'UTC' ? 'UTC' : zonePlace(timeZone);
  return offset && place !== offset ? `${place} (${offset})` : place;
}

function dayDeltaYmd(fromYmd: string, toYmd: string): number {
  const a = parseYmd(fromYmd);
  const b = parseYmd(toYmd);
  if (!a || !b) return 0;
  return Math.round(
    (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000,
  );
}

export interface SecondaryHourLabel {
  readonly label: string;
  readonly dayShift: number;
}

/**
 * Formats the wall-clock time in `secondaryTimeZone` corresponding to `primaryHour:00` on `referenceYmd`
 * in `primaryTimeZone`. Preserves half-hour/45-minute offsets (e.g. Asia/Kolkata +05:30) and DST transitions.
 */
export function formatSecondaryHourLabel(
  referenceYmd: string,
  primaryHour: number,
  primaryTimeZone: string,
  secondaryTimeZone: string,
): SecondaryHourLabel {
  const clampedHour = Math.max(0, Math.min(23, Math.floor(primaryHour)));
  const instantMs = localWallTimeUtcMs(referenceYmd, clampedHour * 60, primaryTimeZone);
  const sec = zonedPartsOf(new Date(instantMs), secondaryTimeZone);
  const hh = String(sec.hour).padStart(2, '0');
  const mm = String(sec.minute).padStart(2, '0');
  return {
    label: `${hh}:${mm}`,
    dayShift: dayDeltaYmd(referenceYmd, sec.ymd),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Mini-month sync helper (#13837)

export function syncMiniMonthFromAnchor(anchorYmd: string): { readonly year: number; readonly month: number } | null {
  const parts = parseYmd(anchorYmd);
  if (!parts) return null;
  return { year: parts.year, month: parts.month };
}

// ---------------------------------------------------------------------------------------------------------------------
// Keyboard shortcut resolver (#13837)

export type CalendarShortcutAction = 'today' | 'day' | 'week' | 'month' | 'new_event';

export interface CalendarShortcutEventLike {
  readonly key: string;
  readonly defaultPrevented?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly repeat?: boolean;
  readonly target?: EventTarget | null;
}

export interface CalendarShortcutOptions {
  readonly canCreateEvent: boolean;
  readonly hasOpenDialog: boolean;
}

const NON_SHORTCUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);

function isEditableShortcutTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  if (typeof el.tagName === 'string' && NON_SHORTCUT_TAGS.has(el.tagName.toUpperCase())) {
    return true;
  }
  if (el.isContentEditable === true) return true;
  const contentEditableAttr = el.getAttribute?.('contenteditable');
  if (
    contentEditableAttr === '' ||
    contentEditableAttr === 'true' ||
    contentEditableAttr === 'plaintext-only'
  ) {
    return true;
  }
  if (typeof el.closest === 'function') {
    const blockedAncestor = el.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
    );
    if (blockedAncestor) return true;
  }
  return false;
}

export function resolveCalendarShortcut(
  event: CalendarShortcutEventLike,
  options: CalendarShortcutOptions,
): CalendarShortcutAction | null {
  if (event.defaultPrevented) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.repeat) return null;
  if (options.hasOpenDialog) return null;
  if (isEditableShortcutTarget(event.target)) return null;
  if (typeof event.key !== 'string') return null;

  switch (event.key.toLowerCase()) {
    case 't':
      return 'today';
    case 'd':
      return 'day';
    case 'w':
      return 'week';
    case 'm':
      return 'month';
    case 'c':
      return options.canCreateEvent ? 'new_event' : null;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Drag-reschedule and bottom-edge duration resize helpers (#13875)

export const EVENT_DRAG_THRESHOLD_PX = 6;
export const EVENT_MIN_DURATION_MINUTES = 15;
export const EVENT_SNAP_MINUTES = 15;

export function isCalendarItemEditableForDrag(
  item: CalendarGridItem,
  canEditCalendar: boolean,
): boolean {
  return (
    canEditCalendar &&
    !item.allDay &&
    item.layer === 'my_calendar' &&
    item.source === 'calendar_event' &&
    item.editable === true &&
    item.id.startsWith('ev:')
  );
}

export interface EventDragTimeResult {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly targetYmd: string;
  readonly previewStartMinute: number;
  readonly previewEndMinute: number;
  readonly durationMinutes: number;
}

function previewEndMinuteOnDay(
  dayStartMs: number,
  dayEndMs: number,
  itemStartMs: number,
  itemEndMs: number,
  previewStartMinute: number,
  timeZone: string,
): number {
  if (itemEndMs >= dayEndMs) return 1440;
  if (itemEndMs <= dayStartMs) return Math.min(1440, previewStartMinute + EVENT_MIN_DURATION_MINUTES);
  const endParts = zonedPartsOf(new Date(itemEndMs), timeZone);
  const clockEnd = endParts.hour * 60 + endParts.minute;
  // On DST fall-back repeated hours, a later instant can carry an equal or earlier local clock minute.
  const resolvedEnd =
    clockEnd > previewStartMinute
      ? clockEnd
      : previewStartMinute + Math.round((itemEndMs - Math.max(dayStartMs, itemStartMs)) / 60_000);
  return Math.min(1440, Math.max(previewStartMinute + EVENT_MIN_DURATION_MINUTES, resolvedEnd));
}

export function resolveEventMoveRange(params: {
  readonly item: CalendarGridItem;
  readonly targetYmd: string;
  readonly timeZone: string;
  readonly deltaY: number;
  readonly hourHeightPx: number;
}): EventDragTimeResult {
  const { item, targetYmd, timeZone, deltaY, hourHeightPx } = params;
  const itemStartMs = Date.parse(item.startsAt);
  const itemEndMs = Date.parse(item.endsAt);
  const durationMs =
    Number.isFinite(itemStartMs) && Number.isFinite(itemEndMs) && itemEndMs > itemStartMs
      ? itemEndMs - itemStartMs
      : 30 * 60_000;
  const safeStartMs = Number.isFinite(itemStartMs) ? itemStartMs : Date.now();
  const startParts = zonedPartsOf(new Date(safeStartMs), timeZone);
  const anchorStartMinute = startParts.hour * 60 + startParts.minute;
  const deltaMin =
    Number.isFinite(deltaY) && Number.isFinite(hourHeightPx) && hourHeightPx > 0
      ? Math.round((deltaY / hourHeightPx) * (60 / EVENT_SNAP_MINUTES)) * EVENT_SNAP_MINUTES
      : 0;
  const snappedStartMinute =
    deltaMin === 0
      ? Math.max(0, Math.min(1439, anchorStartMinute))
      : Math.max(
          0,
          Math.min(
            1440 - EVENT_SNAP_MINUTES,
            Math.round((anchorStartMinute + deltaMin) / EVENT_SNAP_MINUTES) * EVENT_SNAP_MINUTES,
          ),
        );
  const nextStartMs = (() => {
    if (targetYmd !== startParts.ymd) {
      return localWallTimeUtcMs(targetYmd, snappedStartMinute, timeZone);
    }
    if (deltaMin === 0) return safeStartMs;
    // On a DST fall-back repeated hour, stay in the original occurrence when the shifted instant
    // still lands on the target local date and snapped wall minute.
    const candidateMs =
      Math.floor(safeStartMs / 60_000) * 60_000 + (snappedStartMinute - anchorStartMinute) * 60_000;
    const candidateParts = zonedPartsOf(new Date(candidateMs), timeZone);
    if (
      candidateParts.ymd === targetYmd &&
      candidateParts.hour * 60 + candidateParts.minute === snappedStartMinute
    ) {
      return candidateMs;
    }
    return localWallTimeUtcMs(targetYmd, snappedStartMinute, timeZone);
  })();
  const nextEndMs = nextStartMs + durationMs;
  const { startMs: dayStartMs, endMs: dayEndMs } = dayBoundsUtcMs(targetYmd, timeZone);
  const resolvedStartParts = zonedPartsOf(new Date(nextStartMs), timeZone);
  const maxStartMinute = deltaMin === 0 ? 1439 : 1440 - EVENT_SNAP_MINUTES;
  const previewStartMinute =
    resolvedStartParts.ymd === targetYmd
      ? Math.max(0, Math.min(maxStartMinute, resolvedStartParts.hour * 60 + resolvedStartParts.minute))
      : snappedStartMinute;
  const previewEndMinute = previewEndMinuteOnDay(
    dayStartMs,
    dayEndMs,
    nextStartMs,
    nextEndMs,
    previewStartMinute,
    timeZone,
  );
  return {
    startsAt: new Date(nextStartMs).toISOString(),
    endsAt: new Date(nextEndMs).toISOString(),
    targetYmd,
    previewStartMinute,
    previewEndMinute,
    durationMinutes: Math.max(1, Math.round(durationMs / 60_000)),
  };
}

export function resolveEventResizeRange(params: {
  readonly item: CalendarGridItem;
  readonly dayYmd: string;
  readonly timeZone: string;
  readonly deltaMinutes: number;
}): EventDragTimeResult {
  const { item, dayYmd, timeZone, deltaMinutes } = params;
  const itemStartMs = Date.parse(item.startsAt);
  const itemEndMs = Date.parse(item.endsAt);
  const safeStartMs = Number.isFinite(itemStartMs) ? itemStartMs : Date.now();
  const safeEndMs = Number.isFinite(itemEndMs) && itemEndMs > safeStartMs ? itemEndMs : safeStartMs + 30 * 60_000;
  const { startMs: dayStartMs, endMs: dayEndMs } = dayBoundsUtcMs(dayYmd, timeZone);
  const currentDurationMin = (safeEndMs - safeStartMs) / 60_000;
  const snappedDeltaMin = Number.isFinite(deltaMinutes)
    ? Math.round(deltaMinutes / EVENT_SNAP_MINUTES) * EVENT_SNAP_MINUTES
    : 0;
  const previewStartMinute =
    safeStartMs <= dayStartMs
      ? 0
      : (() => {
          const sp = zonedPartsOf(new Date(safeStartMs), timeZone);
          return Math.max(0, Math.min(1439, sp.hour * 60 + sp.minute));
        })();
  if (snappedDeltaMin === 0) {
    const previewEndMinute = previewEndMinuteOnDay(
      dayStartMs,
      dayEndMs,
      safeStartMs,
      safeEndMs,
      previewStartMinute,
      timeZone,
    );
    return {
      startsAt: new Date(safeStartMs).toISOString(),
      endsAt: new Date(safeEndMs).toISOString(),
      targetYmd: dayYmd,
      previewStartMinute,
      previewEndMinute,
      durationMinutes: Math.max(1, Math.round(currentDurationMin)),
    };
  }
  const rawNextDurationMin =
    Math.round((currentDurationMin + snappedDeltaMin) / EVENT_SNAP_MINUTES) * EVENT_SNAP_MINUTES;
  const minDurationMin =
    safeStartMs < dayStartMs
      ? Math.max(
          EVENT_MIN_DURATION_MINUTES,
          Math.ceil((dayStartMs + EVENT_MIN_DURATION_MINUTES * 60_000 - safeStartMs) / 60_000),
        )
      : EVENT_MIN_DURATION_MINUTES;
  const maxDurationMin = Math.max(
    minDurationMin,
    Math.floor((dayEndMs - safeStartMs) / 60_000),
  );
  const nextDurationMin = Math.max(
    minDurationMin,
    Math.min(maxDurationMin, rawNextDurationMin),
  );
  const nextEndMs = safeStartMs + nextDurationMin * 60_000;
  const previewEndMinute = previewEndMinuteOnDay(
    dayStartMs,
    dayEndMs,
    safeStartMs,
    nextEndMs,
    previewStartMinute,
    timeZone,
  );
  return {
    startsAt: new Date(safeStartMs).toISOString(),
    endsAt: new Date(nextEndMs).toISOString(),
    targetYmd: dayYmd,
    previewStartMinute,
    previewEndMinute,
    durationMinutes: nextDurationMin,
  };
}
