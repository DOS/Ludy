// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight pure date/range, layer-preference, and unifiedRange input helpers for Unified Calendar (#13243, #14489).
// Kept free of React, UI, and heavy layout/timezone-catalog code so router.tsx can import it without bloating the initial bundle.
import {
  CALENDAR_LAYER_IDS,
  DEFAULT_ON_CALENDAR_LAYERS,
  type CalendarLayerId,
  type CalendarUnifiedRangeInput,
} from '@ludy/kernel-contract';
import { fingerprintUserId } from './shell-cache.ts';

export type CalendarViewMode = 'day' | 'week' | 'month';

export const CALENDAR_LAYER_PREFS_PREFIX = 'ludy:calendar:layers-v1:';
const LAYER_ID_SET: ReadonlySet<string> = new Set(CALENDAR_LAYER_IDS);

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

// Never hover-prefetch unifiedRange when hr_events is enabled (it invokes audited sensitive hr.team.leave_calendar.read)
// or when all layers are disabled (CalendarPage sets enabled: enabledLayers.length > 0).
export function canPrefetchCalendarUnifiedRange(enabledLayers: readonly CalendarLayerId[]): boolean {
  return enabledLayers.length > 0 && !enabledLayers.includes('hr_events');
}

export function buildCalendarUnifiedRangeInput(params: {
  readonly fromIso: string;
  readonly toIso: string;
  readonly timeZone: string;
  readonly enabledLayers: readonly CalendarLayerId[];
  readonly legalEntityId?: string | null | undefined;
  readonly teammateUserIds?: readonly string[] | undefined;
}): CalendarUnifiedRangeInput {
  return {
    from: params.fromIso,
    to: params.toIso,
    timeZone: params.timeZone,
    layers: params.enabledLayers.length > 0 ? [...params.enabledLayers] : ['my_calendar'],
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    ...(params.teammateUserIds && params.teammateUserIds.length > 0
      ? { teammateUserIds: [...params.teammateUserIds] }
      : {}),
  };
}

export function defaultCalendarUnifiedRangeInput(params: {
  readonly view?: CalendarViewMode | undefined;
  readonly date?: string | undefined;
  readonly timeZone: string;
  readonly enabledLayers: readonly CalendarLayerId[];
  readonly legalEntityId?: string | null | undefined;
  readonly now?: Date | undefined;
}): CalendarUnifiedRangeInput {
  const view: CalendarViewMode =
    params.view === 'day' || params.view === 'week' || params.view === 'month' ? params.view : 'week';
  const anchorYmd =
    params.date && parseYmd(params.date) ? params.date : todayLocalYmd(params.timeZone, params.now);
  const range = visibleRangeForView(view, anchorYmd, params.timeZone);
  return buildCalendarUnifiedRangeInput({
    fromIso: range.fromIso,
    toIso: range.toIso,
    timeZone: params.timeZone,
    enabledLayers: params.enabledLayers,
    legalEntityId: params.legalEntityId,
  });
}
