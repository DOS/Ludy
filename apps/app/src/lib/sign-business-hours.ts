// SPDX-License-Identifier: AGPL-3.0-only
// Vietnam ICT (UTC+7, Asia/Ho_Chi_Minh) business-hours send window advisor,
// scoped localStorage send-plan store, RFC 5545 .ics calendar reminder builder,
// and Zalo/Email note builder (#8143, Slice 61a).
// Pure client-side helper: zero server auto-dispatch claims, zero AI calls.
import type { StorageLike } from './storage-migrate.ts';

export const VN_ICT_OFFSET_MINUTES = 7 * 60;
export const VN_ICT_OFFSET_MS = VN_ICT_OFFSET_MINUTES * 60 * 1000;

export const SIGN_BUSINESS_HOURS_MORNING_START_MIN = 8 * 60 + 30; // 08:30 ICT
export const SIGN_BUSINESS_HOURS_MORNING_END_MIN = 11 * 60 + 30; // 11:30 ICT
export const SIGN_BUSINESS_HOURS_AFTERNOON_START_MIN = 13 * 60 + 30; // 13:30 ICT
export const SIGN_BUSINESS_HOURS_AFTERNOON_END_MIN = 17 * 60 + 30; // 17:30 ICT

export const SIGN_SEND_PLAN_MAX_AHEAD_DAYS = 30;
export const SIGN_SEND_PLAN_MAX_AHEAD_MS = SIGN_SEND_PLAN_MAX_AHEAD_DAYS * 24 * 60 * 60 * 1000;
export const SIGN_SEND_PLAN_STORAGE_PREFIX = 'ludy.sign.send-plan.v1:';
export const SIGN_SEND_PLAN_SCHEMA_VERSION = 1 as const;
export const SIGN_SEND_PLAN_ICS_DURATION_MINUTES = 15;
export const SIGN_SEND_PLAN_MAX_NOTE_LENGTH = 500;

export const VN_FIXED_PUBLIC_HOLIDAYS = {
  '01-01': 'new_year',
  '04-30': 'reunification_day',
  '05-01': 'labor_day',
  '09-02': 'national_day',
} as const;

export type VietnamHolidayDateKey = keyof typeof VN_FIXED_PUBLIC_HOLIDAYS;
export type VietnamHolidayCode = (typeof VN_FIXED_PUBLIC_HOLIDAYS)[VietnamHolidayDateKey];

export type BusinessHoursWindowStatus =
  | 'business_hours'
  | 'lunch_break'
  | 'after_hours'
  | 'weekend'
  | 'holiday';

export type BusinessHoursPresetId =
  | 'next_optimal'
  | 'today_1400'
  | 'tomorrow_0900'
  | 'next_monday_0900';

export type SignSendPlanChannel = 'zalo' | 'email' | 'both';

export interface IctDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dayOfWeek: number; // 0 = Sun, 1 = Mon, ..., 6 = Sat
  mmdd: string;
  minutesOfDay: number;
}

export interface BusinessHoursEvaluation {
  status: BusinessHoursWindowStatus;
  isBusinessHours: boolean;
  holidayCode: VietnamHolidayCode | null;
  ictParts: IctDateParts;
  nextOptimalAtMs: number;
  nextOptimalIso: string;
}

export interface BusinessHoursPreset {
  id: BusinessHoursPresetId;
  plannedAtMs: number;
  plannedAtIso: string;
  ictDateInput: string;
  ictTimeInput: string;
}

export type CustomIctSlotValidationError = 'invalid_format' | 'in_past' | 'too_far';

export type CustomIctSlotValidationResult =
  | {
      ok: true;
      plannedAtMs: number;
      plannedAtIso: string;
      evaluation: BusinessHoursEvaluation;
    }
  | {
      ok: false;
      error: CustomIctSlotValidationError;
    };

export interface SignSendPlanScope {
  orgId: string;
  userId: string;
  envelopeId: string;
}

export interface SignSendPlanRecord {
  version: typeof SIGN_SEND_PLAN_SCHEMA_VERSION;
  envelopeId: string;
  plannedAtIso: string;
  plannedAtMs: number;
  channel: SignSendPlanChannel;
  presetId: BusinessHoursPresetId | 'custom';
  note: string;
  savedAtIso: string;
}

export interface SignSendPlanInput {
  plannedAtMs: number;
  channel: SignSendPlanChannel;
  presetId: BusinessHoursPresetId | 'custom';
  note?: string | undefined;
}

export interface SendPlanTimingDescription {
  status: 'due' | 'upcoming';
  diffMinutes: number;
  days: number;
  hours: number;
  minutes: number;
}

export interface SignSendPlanIcsInput {
  envelopeId: string;
  envelopeTitle: string;
  plannedAtMs: number;
  channel: SignSendPlanChannel;
  locale: 'vi' | 'en';
  note?: string | undefined;
  envelopeUrl?: string | undefined;
  nowMs?: number | undefined;
}

export interface SignSendPlanIcsFile {
  filename: string;
  content: string;
}

const VALID_CHANNELS: ReadonlySet<string> = new Set<SignSendPlanChannel>(['zalo', 'email', 'both']);
const VALID_PRESETS: ReadonlySet<string> = new Set<BusinessHoursPresetId | 'custom'>([
  'next_optimal',
  'today_1400',
  'tomorrow_0900',
  'next_monday_0900',
  'custom',
]);

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, '0');
}

function pad4(n: number): string {
  return String(Math.trunc(n)).padStart(4, '0');
}

export function toIctDateParts(timestampMs: number): IctDateParts {
  const shifted = new Date(timestampMs + VN_ICT_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const dayOfWeek = shifted.getUTCDay();
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek,
    mmdd: `${pad2(month)}-${pad2(day)}`,
    minutesOfDay: hour * 60 + minute,
  };
}

export function fromIctDateParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): number {
  return Date.UTC(year, month - 1, day, hour, minute, second) - VN_ICT_OFFSET_MS;
}

export function getVietnamFixedHolidayCode(mmdd: string): VietnamHolidayCode | null {
  if (Object.prototype.hasOwnProperty.call(VN_FIXED_PUBLIC_HOLIDAYS, mmdd)) {
    return VN_FIXED_PUBLIC_HOLIDAYS[mmdd as VietnamHolidayDateKey];
  }
  return null;
}

export function isVietnamFixedHoliday(mmdd: string): boolean {
  return getVietnamFixedHolidayCode(mmdd) !== null;
}

export function isVietnamWorkday(dayInfo: { dayOfWeek: number; mmdd: string }): boolean {
  return dayInfo.dayOfWeek >= 1 && dayInfo.dayOfWeek <= 5 && !isVietnamFixedHoliday(dayInfo.mmdd);
}

function addIctCalendarDays(
  base: { year: number; month: number; day: number },
  days: number,
): { year: number; month: number; day: number; dayOfWeek: number; mmdd: string } {
  const shifted = new Date(Date.UTC(base.year, base.month - 1, base.day + days, 0, 0, 0));
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay();
  return {
    year,
    month,
    day,
    dayOfWeek,
    mmdd: `${pad2(month)}-${pad2(day)}`,
  };
}

export function findNextVietnamWorkday(
  base: { year: number; month: number; day: number },
  minDaysAhead = 1,
): { year: number; month: number; day: number; dayOfWeek: number; mmdd: string } {
  const startOffset = Math.max(0, Math.trunc(minDaysAhead));
  for (let offset = startOffset; offset <= startOffset + 14; offset += 1) {
    const candidate = addIctCalendarDays(base, offset);
    if (isVietnamWorkday(candidate)) {
      return candidate;
    }
  }
  return addIctCalendarDays(base, startOffset);
}

export function classifyVietnamBusinessHours(nowMs: number): BusinessHoursEvaluation {
  const ictParts = toIctDateParts(nowMs);
  const holidayCode = getVietnamFixedHolidayCode(ictParts.mmdd);

  if (holidayCode !== null) {
    const nextWorkday = findNextVietnamWorkday(ictParts, 1);
    const nextOptimalAtMs = fromIctDateParts(nextWorkday.year, nextWorkday.month, nextWorkday.day, 8, 30);
    return {
      status: 'holiday',
      isBusinessHours: false,
      holidayCode,
      ictParts,
      nextOptimalAtMs,
      nextOptimalIso: new Date(nextOptimalAtMs).toISOString(),
    };
  }

  if (ictParts.dayOfWeek === 0 || ictParts.dayOfWeek === 6) {
    const nextWorkday = findNextVietnamWorkday(ictParts, 1);
    const nextOptimalAtMs = fromIctDateParts(nextWorkday.year, nextWorkday.month, nextWorkday.day, 8, 30);
    return {
      status: 'weekend',
      isBusinessHours: false,
      holidayCode: null,
      ictParts,
      nextOptimalAtMs,
      nextOptimalIso: new Date(nextOptimalAtMs).toISOString(),
    };
  }

  const m = ictParts.minutesOfDay;
  if (
    (m >= SIGN_BUSINESS_HOURS_MORNING_START_MIN && m < SIGN_BUSINESS_HOURS_MORNING_END_MIN) ||
    (m >= SIGN_BUSINESS_HOURS_AFTERNOON_START_MIN && m < SIGN_BUSINESS_HOURS_AFTERNOON_END_MIN)
  ) {
    return {
      status: 'business_hours',
      isBusinessHours: true,
      holidayCode: null,
      ictParts,
      nextOptimalAtMs: nowMs,
      nextOptimalIso: new Date(nowMs).toISOString(),
    };
  }

  if (m >= SIGN_BUSINESS_HOURS_MORNING_END_MIN && m < SIGN_BUSINESS_HOURS_AFTERNOON_START_MIN) {
    const nextOptimalAtMs = fromIctDateParts(ictParts.year, ictParts.month, ictParts.day, 13, 30);
    return {
      status: 'lunch_break',
      isBusinessHours: false,
      holidayCode: null,
      ictParts,
      nextOptimalAtMs,
      nextOptimalIso: new Date(nextOptimalAtMs).toISOString(),
    };
  }

  if (m < SIGN_BUSINESS_HOURS_MORNING_START_MIN) {
    const nextOptimalAtMs = fromIctDateParts(ictParts.year, ictParts.month, ictParts.day, 8, 30);
    return {
      status: 'after_hours',
      isBusinessHours: false,
      holidayCode: null,
      ictParts,
      nextOptimalAtMs,
      nextOptimalIso: new Date(nextOptimalAtMs).toISOString(),
    };
  }

  const nextWorkday = findNextVietnamWorkday(ictParts, 1);
  const nextOptimalAtMs = fromIctDateParts(nextWorkday.year, nextWorkday.month, nextWorkday.day, 8, 30);
  return {
    status: 'after_hours',
    isBusinessHours: false,
    holidayCode: null,
    ictParts,
    nextOptimalAtMs,
    nextOptimalIso: new Date(nextOptimalAtMs).toISOString(),
  };
}

export function formatIctDateInput(timestampMs: number): string {
  const parts = toIctDateParts(timestampMs);
  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

export function formatIctTimeInput(timestampMs: number): string {
  const parts = toIctDateParts(timestampMs);
  return `${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

export function formatIctDateTime(timestampMs: number, locale: 'vi' | 'en'): string {
  const parts = toIctDateParts(timestampMs);
  const timeText = `${pad2(parts.hour)}:${pad2(parts.minute)}`;
  if (locale === 'vi') {
    return `${timeText} ICT, ${pad2(parts.day)}/${pad2(parts.month)}/${pad4(parts.year)}`;
  }
  return `${pad4(parts.year)}-${pad2(parts.month)}-${pad2(parts.day)} ${timeText} ICT`;
}

function makePreset(id: BusinessHoursPresetId, plannedAtMs: number): BusinessHoursPreset {
  return {
    id,
    plannedAtMs,
    plannedAtIso: new Date(plannedAtMs).toISOString(),
    ictDateInput: formatIctDateInput(plannedAtMs),
    ictTimeInput: formatIctTimeInput(plannedAtMs),
  };
}

export function buildBusinessHoursPresets(nowMs: number): BusinessHoursPreset[] {
  const evaluation = classifyVietnamBusinessHours(nowMs);
  const { ictParts } = evaluation;
  const presets: BusinessHoursPreset[] = [];

  // 1. Next optimal window (if already in business hours, pick next session start).
  let nextOptimalMs = evaluation.nextOptimalAtMs;
  if (evaluation.isBusinessHours) {
    if (ictParts.minutesOfDay < SIGN_BUSINESS_HOURS_MORNING_END_MIN) {
      nextOptimalMs = fromIctDateParts(ictParts.year, ictParts.month, ictParts.day, 13, 30);
    } else {
      const nextWorkday = findNextVietnamWorkday(ictParts, 1);
      nextOptimalMs = fromIctDateParts(nextWorkday.year, nextWorkday.month, nextWorkday.day, 9, 0);
    }
  }
  presets.push(makePreset('next_optimal', nextOptimalMs));

  // 2. Today 14:00 ICT (only when today is a Vietnam workday and 14:00 ICT is still in the future).
  if (isVietnamWorkday(ictParts)) {
    const today1400Ms = fromIctDateParts(ictParts.year, ictParts.month, ictParts.day, 14, 0);
    if (today1400Ms > nowMs) {
      presets.push(makePreset('today_1400', today1400Ms));
    }
  }

  // 3. Tomorrow 09:00 ICT (skips weekends and fixed Vietnam holidays to next workday 09:00).
  const nextWorkday = findNextVietnamWorkday(ictParts, 1);
  const tomorrow0900Ms = fromIctDateParts(nextWorkday.year, nextWorkday.month, nextWorkday.day, 9, 0);
  presets.push(makePreset('tomorrow_0900', tomorrow0900Ms));

  // 4. Next Monday 09:00 ICT (or first workday after if that Monday is a fixed holiday).
  const daysUntilNextMonday = ictParts.dayOfWeek === 1 ? 7 : (8 - ictParts.dayOfWeek) % 7;
  const nextMondayWorkday = findNextVietnamWorkday(ictParts, daysUntilNextMonday === 0 ? 7 : daysUntilNextMonday);
  const nextMonday0900Ms = fromIctDateParts(
    nextMondayWorkday.year,
    nextMondayWorkday.month,
    nextMondayWorkday.day,
    9,
    0,
  );
  presets.push(makePreset('next_monday_0900', nextMonday0900Ms));

  return presets;
}

export function validateCustomIctSendSlot(
  dateInput: string,
  timeInput: string,
  nowMs: number,
): CustomIctSlotValidationResult {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateInput.trim());
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(timeInput.trim());
  if (!dateMatch || !timeMatch) {
    return { ok: false, error: 'invalid_format' };
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { ok: false, error: 'invalid_format' };
  }

  const plannedAtMs = fromIctDateParts(year, month, day, hour, minute, 0);
  if (!Number.isFinite(plannedAtMs)) {
    return { ok: false, error: 'invalid_format' };
  }

  // Reject rollover calendar dates like 2026-02-30.
  const roundTrip = toIctDateParts(plannedAtMs);
  if (
    roundTrip.year !== year ||
    roundTrip.month !== month ||
    roundTrip.day !== day ||
    roundTrip.hour !== hour ||
    roundTrip.minute !== minute
  ) {
    return { ok: false, error: 'invalid_format' };
  }

  if (plannedAtMs <= nowMs) {
    return { ok: false, error: 'in_past' };
  }
  if (plannedAtMs > nowMs + SIGN_SEND_PLAN_MAX_AHEAD_MS) {
    return { ok: false, error: 'too_far' };
  }

  return {
    ok: true,
    plannedAtMs,
    plannedAtIso: new Date(plannedAtMs).toISOString(),
    evaluation: classifyVietnamBusinessHours(plannedAtMs),
  };
}

export function describeSendPlanTiming(plannedAtMs: number, nowMs: number): SendPlanTimingDescription {
  const diffMs = plannedAtMs - nowMs;
  if (diffMs <= 0) {
    return { status: 'due', diffMinutes: 0, days: 0, hours: 0, minutes: 0 };
  }
  const diffMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  const days = Math.floor(diffMinutes / (24 * 60));
  const remAfterDays = diffMinutes % (24 * 60);
  const hours = Math.floor(remAfterDays / 60);
  const minutes = remAfterDays % 60;
  return {
    status: 'upcoming',
    diffMinutes,
    days,
    hours,
    minutes,
  };
}

function getDefaultStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function safeRemoveItem(storage: StorageLike, key: string): void {
  try {
    storage.removeItem?.(key);
  } catch {
    // Ignore storage cleanup failures in restricted browser environments.
  }
}

export function buildSignSendPlanStorageKey(scope: SignSendPlanScope): string | null {
  const orgId = scope.orgId.trim();
  const userId = scope.userId.trim();
  const envelopeId = scope.envelopeId.trim();
  if (!orgId || !userId || !envelopeId) return null;
  return `${SIGN_SEND_PLAN_STORAGE_PREFIX}${orgId}:${userId}:${envelopeId}`;
}

function parseSignSendPlanRecord(raw: string, expectedEnvelopeId: string): SignSendPlanRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const candidate = parsed as Record<string, unknown>;

  if (candidate.version !== SIGN_SEND_PLAN_SCHEMA_VERSION) return null;
  if (typeof candidate.envelopeId !== 'string' || candidate.envelopeId !== expectedEnvelopeId) return null;
  if (typeof candidate.plannedAtMs !== 'number' || !Number.isFinite(candidate.plannedAtMs)) return null;
  if (typeof candidate.plannedAtIso !== 'string' || Number.isNaN(Date.parse(candidate.plannedAtIso))) return null;
  if (typeof candidate.channel !== 'string' || !VALID_CHANNELS.has(candidate.channel)) return null;
  if (typeof candidate.presetId !== 'string' || !VALID_PRESETS.has(candidate.presetId)) return null;
  if (typeof candidate.note !== 'string' || candidate.note.length > SIGN_SEND_PLAN_MAX_NOTE_LENGTH) return null;
  if (typeof candidate.savedAtIso !== 'string' || Number.isNaN(Date.parse(candidate.savedAtIso))) return null;

  return {
    version: SIGN_SEND_PLAN_SCHEMA_VERSION,
    envelopeId: candidate.envelopeId,
    plannedAtIso: candidate.plannedAtIso,
    plannedAtMs: candidate.plannedAtMs,
    channel: candidate.channel as SignSendPlanChannel,
    presetId: candidate.presetId as BusinessHoursPresetId | 'custom',
    note: candidate.note,
    savedAtIso: candidate.savedAtIso,
  };
}

export function loadSignSendPlan(
  scope: SignSendPlanScope,
  options?: { storage?: StorageLike | null | undefined },
): SignSendPlanRecord | null {
  const key = buildSignSendPlanStorageKey(scope);
  if (!key) return null;
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return null;

  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;

  const record = parseSignSendPlanRecord(raw, scope.envelopeId.trim());
  if (!record) {
    safeRemoveItem(storage, key);
    return null;
  }
  return record;
}

export function saveSignSendPlan(
  scope: SignSendPlanScope,
  input: SignSendPlanInput,
  options?: { storage?: StorageLike | null | undefined; nowMs?: number | undefined },
): SignSendPlanRecord | null {
  const key = buildSignSendPlanStorageKey(scope);
  if (!key) return null;
  if (!Number.isFinite(input.plannedAtMs)) return null;
  if (!VALID_CHANNELS.has(input.channel) || !VALID_PRESETS.has(input.presetId)) return null;

  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return null;

  const nowMs = options?.nowMs ?? Date.now();
  const record: SignSendPlanRecord = {
    version: SIGN_SEND_PLAN_SCHEMA_VERSION,
    envelopeId: scope.envelopeId.trim(),
    plannedAtIso: new Date(input.plannedAtMs).toISOString(),
    plannedAtMs: input.plannedAtMs,
    channel: input.channel,
    presetId: input.presetId,
    note: (input.note ?? '').trim().slice(0, SIGN_SEND_PLAN_MAX_NOTE_LENGTH),
    savedAtIso: new Date(nowMs).toISOString(),
  };

  try {
    storage.setItem(key, JSON.stringify(record));
    return record;
  } catch {
    return null;
  }
}

export function rescheduleSignSendPlan(
  scope: SignSendPlanScope,
  input: SignSendPlanInput,
  options?: { storage?: StorageLike | null | undefined; nowMs?: number | undefined },
): SignSendPlanRecord | null {
  return saveSignSendPlan(scope, input, options);
}

export function clearSignSendPlan(
  scope: SignSendPlanScope,
  options?: { storage?: StorageLike | null | undefined },
): boolean {
  const key = buildSignSendPlanStorageKey(scope);
  if (!key) return false;
  const storage = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!storage) return false;

  try {
    storage.removeItem?.(key);
    return true;
  } catch {
    return false;
  }
}

export function escapeIcsText(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll('\n', '\\n');
}

export function formatIcsUtcTimestamp(timestampMs: number): string {
  const d = new Date(timestampMs);
  return (
    `${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function sanitizeUidToken(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'envelope';
}

export function buildSignSendPlanIcs(input: SignSendPlanIcsInput): SignSendPlanIcsFile {
  const nowMs = input.nowMs ?? Date.now();
  const endMs = input.plannedAtMs + SIGN_SEND_PLAN_ICS_DURATION_MINUTES * 60 * 1000;
  const safeTitle = input.envelopeTitle.trim() || (input.locale === 'vi' ? 'Ho so ky dien tu' : 'eSign envelope');
  const channelLabel =
    input.channel === 'zalo'
      ? 'Zalo'
      : input.channel === 'email'
        ? 'Email'
        : input.locale === 'vi'
          ? 'Zalo va Email'
          : 'Zalo & Email';

  const summary =
    input.locale === 'vi'
      ? `Gui ho so ky: ${safeTitle}`
      : `Send eSign envelope: ${safeTitle}`;

  const descLines: string[] = [
    input.locale === 'vi'
      ? `Nhac gui ho so "${safeTitle}" qua ${channelLabel} trong gio hanh chinh Viet Nam (${formatIctDateTime(input.plannedAtMs, 'vi')}).`
      : `Reminder to send "${safeTitle}" via ${channelLabel} during Vietnam business hours (${formatIctDateTime(input.plannedAtMs, 'en')}).`,
    input.locale === 'vi'
      ? 'Ludy nhac lich qua tep .ics nay; ban mo ho so va bam Gui khi san sang.'
      : 'Ludy reminds you via this calendar event; open the envelope and click Send when ready.',
  ];
  if (input.note && input.note.trim().length > 0) {
    descLines.push(
      input.locale === 'vi'
        ? `Ghi chu: ${input.note.trim()}`
        : `Note: ${input.note.trim()}`,
    );
  }
  if (input.envelopeUrl && input.envelopeUrl.trim().length > 0) {
    descLines.push(input.envelopeUrl.trim());
  }

  const alarmDescription =
    input.locale === 'vi'
      ? `Sap den gio gui ho so: ${safeTitle}`
      : `Upcoming send reminder: ${safeTitle}`;

  const uidToken = sanitizeUidToken(input.envelopeId);
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//eSign Business Hours Send Planner//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:ludy-sign-send-${uidToken}-${Math.trunc(input.plannedAtMs)}@ludy.vn`,
    `DTSTAMP:${formatIcsUtcTimestamp(nowMs)}`,
    `DTSTART:${formatIcsUtcTimestamp(input.plannedAtMs)}`,
    `DTEND:${formatIcsUtcTimestamp(endMs)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `DESCRIPTION:${escapeIcsText(descLines.join('\n'))}`,
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT5M',
    `DESCRIPTION:${escapeIcsText(alarmDescription)}`,
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  const ictDate = formatIctDateInput(input.plannedAtMs);
  return {
    filename: `ludy-sign-send-${uidToken}-${ictDate}.ics`,
    content: `${lines.join('\r\n')}\r\n`,
  };
}

export function downloadSignSendPlanIcs(ics: SignSendPlanIcsFile): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }
  const blob = new Blob([ics.content], { type: 'text/calendar;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = ics.filename;
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => {
      URL.revokeObjectURL(objectUrl);
    }, 1000);
    return true;
  } catch {
    URL.revokeObjectURL(objectUrl);
    return false;
  }
}

export function buildBusinessHoursSendNote(input: {
  locale: 'vi' | 'en';
  envelopeTitle: string;
  plannedAtMs: number;
  channel: SignSendPlanChannel;
  signerNames?: readonly string[] | undefined;
}): string {
  const title = input.envelopeTitle.trim() || (input.locale === 'vi' ? 'hồ sơ ký điện tử' : 'eSign envelope');
  const timeText = formatIctDateTime(input.plannedAtMs, input.locale);
  const channelText =
    input.channel === 'zalo'
      ? 'Zalo'
      : input.channel === 'email'
        ? 'Email'
        : input.locale === 'vi'
          ? 'Zalo và Email'
          : 'Zalo and Email';
  const cleanSigners = (input.signerNames ?? []).map((name) => name.trim()).filter(Boolean);
  const recipientPrefix =
    cleanSigners.length > 0
      ? input.locale === 'vi'
        ? `Kính gửi ${cleanSigners.slice(0, 2).join(', ')}, `
        : `Hi ${cleanSigners.slice(0, 2).join(', ')}, `
      : '';

  if (input.locale === 'vi') {
    return `${recipientPrefix}bên em dự kiến gửi hồ sơ "${title}" qua ${channelText} vào khung giờ hành chính ${timeText} để anh/chị tiện xem và ký.`;
  }
  return `${recipientPrefix}we plan to send "${title}" via ${channelText} during Vietnam business hours at ${timeText} for your review and signature.`;
}
