// SPDX-License-Identifier: AGPL-3.0-only
// Pure date, range, overlap-packing, and layer-preference helpers for Unified Calendar Slice 1 (#13243).
import {
  CALENDAR_LAYER_IDS,
  DEFAULT_ON_CALENDAR_LAYERS,
  type CalendarGridItem,
  type CalendarLayerId,
} from '@ludy/kernel-contract';
import { fingerprintUserId } from '../../lib/shell-cache.ts';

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
    accentBorder: 'border-l-amber-600 dark:border-l-amber-400',
    cardBg: 'bg-amber-500/12 hover:bg-amber-500/18 text-foreground border-amber-600/30 dark:border-amber-400/35',
    dotBg: 'bg-amber-600 dark:bg-amber-400',
    badgeBg: 'bg-amber-500/15 text-foreground',
  },
  meetings: {
    accentBorder: 'border-l-violet-600 dark:border-l-violet-400',
    cardBg: 'bg-violet-500/12 hover:bg-violet-500/18 text-foreground border-violet-600/30 dark:border-violet-400/35',
    dotBg: 'bg-violet-600 dark:bg-violet-400',
    badgeBg: 'bg-violet-500/15 text-foreground',
  },
  crm_bookings: {
    accentBorder: 'border-l-emerald-600 dark:border-l-emerald-400',
    cardBg: 'bg-emerald-500/12 hover:bg-emerald-500/18 text-foreground border-emerald-600/30 dark:border-emerald-400/35',
    dotBg: 'bg-emerald-600 dark:bg-emerald-400',
    badgeBg: 'bg-emerald-500/15 text-foreground',
  },
  hr_events: {
    accentBorder: 'border-l-sky-600 dark:border-l-sky-400',
    cardBg: 'bg-sky-500/12 hover:bg-sky-500/18 text-foreground border-sky-600/30 dark:border-sky-400/35',
    dotBg: 'bg-sky-600 dark:bg-sky-400',
    badgeBg: 'bg-sky-500/15 text-foreground',
  },
  finance_tax: {
    accentBorder: 'border-l-rose-600 dark:border-l-rose-400',
    cardBg: 'bg-rose-500/12 hover:bg-rose-500/18 text-foreground border-rose-600/30 dark:border-rose-400/35',
    dotBg: 'bg-rose-600 dark:bg-rose-400',
    badgeBg: 'bg-rose-500/15 text-foreground',
  },
  social_posts: {
    accentBorder: 'border-l-fuchsia-600 dark:border-l-fuchsia-400',
    cardBg: 'bg-fuchsia-500/12 hover:bg-fuchsia-500/18 text-foreground border-fuchsia-600/30 dark:border-fuchsia-400/35',
    dotBg: 'bg-fuchsia-600 dark:bg-fuchsia-400',
    badgeBg: 'bg-fuchsia-500/15 text-foreground',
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

export function readCalendarLayerPrefs(
  scope: CalendarLayerPrefsScope | null | undefined,
  storage?: Pick<Storage, 'getItem'> | null,
): CalendarLayerId[] {
  const key = calendarLayerPrefsKey(scope);
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!key || !store) return [...DEFAULT_ON_CALENDAR_LAYERS];
  try {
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
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!key || !store) return;
  try {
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

export function zonedPartsOf(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  ymd: string;
} {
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
    const parts = formatter.formatToParts(date);
    const num = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? '0');
    const year = num('year');
    const month = num('month');
    const day = num('day');
    const rawHour = num('hour');
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = num('minute');
    return { year, month, day, hour, minute, ymd: formatYmd(year, month, day) };
  } catch {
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
  // Keep range strictly <= 42 days (monthGridDays is 42 days: [startYmd, startYmd + 42d)).
  const fromMs = localMidnightUtcMs(startYmd, timeZone);
  const toMs = localMidnightUtcMs(afterEndYmd, timeZone);
  return {
    view,
    anchorYmd,
    startYmd,
    endYmd,
    days,
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(Math.min(toMs, fromMs + 42 * 86_400_000)).toISOString(),
  };
}

export function shiftAnchorDate(view: CalendarViewMode, anchorYmd: string, direction: -1 | 1): string {
  if (view === 'day') return addDaysYmd(anchorYmd, direction);
  if (view === 'week') return addDaysYmd(anchorYmd, direction * 7);
  return addMonthsYmd(anchorYmd, direction);
}

export function itemOverlapsDay(item: CalendarGridItem, dayYmd: string, timeZone: string): boolean {
  const dayStart = localMidnightUtcMs(dayYmd, timeZone);
  const dayEnd = localMidnightUtcMs(addDaysYmd(dayYmd, 1), timeZone);
  const startMs = Date.parse(item.startsAt);
  const endMs = Date.parse(item.endsAt);
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return false;
  const effectiveEnd = endMs > startMs ? endMs : startMs + 60_000;
  return startMs < dayEnd && effectiveEnd > dayStart;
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
  const daySpanMs = Math.max(60_000, dayEnd - dayStart);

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
    const startMinute = Math.max(0, Math.min(1439, Math.round(((clampedStart - dayStart) / daySpanMs) * 1440)));
    const endMinute = Math.max(
      startMinute + 20,
      Math.min(1440, Math.round(((clampedEnd - dayStart) / daySpanMs) * 1440)),
    );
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
