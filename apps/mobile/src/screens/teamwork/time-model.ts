// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers, integer/BigInt duration & decimal-hour math, conflict extraction,
// weekly timesheet summaries, and role-gated RPC wrappers for mobile Start/Stop Timer
// & Quick Time Entry (issue #10649, Wave 34C Slice 2).

import type { LudyClient } from '@ludy/client';
import {
  createIdempotencyKey,
  formatMoney,
  isPositiveMoney,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  addLocalDays,
  canUseTeamwork,
  classifyTeamworkError,
  DEFAULT_TEAMWORK_TIME_ZONE,
  todayIsoInTimeZone,
  type TeamworkActionOutcome,
  type TeamworkErrorKind,
} from './model.ts';

export const PROJECT_TIME_DURATION_MIN = 1;
export const PROJECT_TIME_DURATION_MAX = 14_400;
export const PROJECT_TIME_NOTE_MAX = 500;
export const QUICK_DURATION_PRESET_MINUTES = [15, 30, 60, 120] as const;

export type ProjectTimeStartApiResult = Awaited<ReturnType<LudyClient['projects']['startTime']>>;
export type ProjectTimeEntryApiItem = ProjectTimeStartApiResult['entry'];
export type ProjectTimeStopApiResult = Awaited<ReturnType<LudyClient['projects']['stopTime']>>;
export type ProjectTimeLogApiResult = Awaited<ReturnType<LudyClient['projects']['logTime']>>;
export type ProjectTimeWeeklyGridApiResult = Awaited<
  ReturnType<LudyClient['projects']['timesheet']['weeklyGrid']>
>;

export interface TimeTrackingClient {
  projects: {
    startTime: LudyClient['projects']['startTime'];
    stopTime: LudyClient['projects']['stopTime'];
    logTime: LudyClient['projects']['logTime'];
    updateTimeEntry?: LudyClient['projects']['updateTimeEntry'];
    timeSummary?: LudyClient['projects']['timeSummary'];
    timesheet: Pick<LudyClient['projects']['timesheet'], 'weeklyGrid'>;
  };
}

export interface TimerAlreadyRunningConflict {
  entryId: string;
  projectId: string;
  projectName: string | null;
  taskId: string | null;
  taskTitle: string | null;
  startedAt: string | null;
}

export type StartTimerActionOutcome =
  | { ok: true; value: ProjectTimeStartApiResult }
  | {
      ok: false;
      kind: TeamworkErrorKind;
      code: string | null;
      message: string | null;
      conflict?: TimerAlreadyRunningConflict | null;
    };

export type StopTimerActionOutcome =
  | { ok: true; value: ProjectTimeStopApiResult }
  | {
      ok: false;
      kind: TeamworkErrorKind;
      code: string | null;
      message: string | null;
      alreadyStopped: boolean;
    };

export type DurationParseResult =
  | { ok: true; minutes: number }
  | { ok: false; reason: 'empty' | 'invalid_format' | 'out_of_range'; min?: number; max?: number };

export type TimeNoteValidationResult =
  | { ok: true; note: string }
  | { ok: false; reason: 'too_long' | 'control_chars'; max?: number };

export interface ServerActiveTimerInfo {
  serverEntryId: string;
  projectId: string;
  projectName: string;
  taskId: string | null;
  taskTitle: string | null;
  startedAt: string;
  billable: boolean;
  note: string;
}

export interface WeeklyTimesheetPulseSummary {
  weekStartOn: string;
  weekEndOn: string;
  todayDate: string;
  todayMinutes: number;
  todayBillableMinutes: number;
  todayHoursLabel: string;
  todayBillableHoursLabel: string;
  weekMinutes: number;
  weekBillableMinutes: number;
  weekNonBillableMinutes: number;
  weekHoursLabel: string;
  weekBillableHoursLabel: string;
  runningCount: number;
  billableAmountLabel: string | null;
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HH_MM_RE = /^(\d{1,4}):(\d{1,2})$/;
const COMPOSITE_HM_RE =
  /^(\d{1,4})\s*(?:h|g|hr|hrs|giờ|gio)\s*(\d{1,4})\s*(?:m|p|min|mins|phút|phut)?$/u;
const EXPLICIT_MINUTES_RE = /^(\d{1,6})\s*(?:m|p|min|mins|phút|phut)$/u;
const EXPLICIT_HOURS_RE = /^(\d{1,4})(?:[.,](\d{1,4}))?\s*(?:h|g|hr|hrs|giờ|gio)$/u;
const BARE_DECIMAL_HOURS_RE = /^(\d{1,4})[.,](\d{1,4})$/;
const BARE_INT_MINUTES_RE = /^(\d{1,6})$/;

function toNonNegativeBigInt(value: number | bigint): bigint {
  if (typeof value === 'bigint') {
    return value > 0n ? value : 0n;
  }
  if (!Number.isFinite(value) || value <= 0) return 0n;
  return BigInt(Math.trunc(value));
}

/**
 * Converts integer minutes into a 2-decimal-place hours string (e.g. `90` -> `"1.50"`, `20` -> `"0.33"`, `40` -> `"0.67"`)
 * using exact BigInt half-up rounding with zero JS floating-point arithmetic.
 */
export function minutesToDecimalHours(minutes: number | bigint): string {
  const mins = toNonNegativeBigInt(minutes);
  const hundredths = (mins * 100n + 30n) / 60n;
  const whole = hundredths / 100n;
  const frac = (hundredths % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${frac}`;
}

/**
 * Formats integer minutes as a localized hours label (`"1,50 giờ"` in vi, `"1.50h"` in en).
 */
export function formatHoursLabel(minutes: number | bigint, locale: Locale = 'vi'): string {
  const decimalHours = minutesToDecimalHours(minutes);
  if (locale === 'vi') {
    return `${decimalHours.replace('.', ',')} giờ`;
  }
  return `${decimalHours}h`;
}

/**
 * Formats non-negative elapsed seconds into `HH:MM:SS` using pure BigInt division.
 */
export function formatDurationClock(elapsedSeconds: number | bigint): string {
  const safe = toNonNegativeBigInt(elapsedSeconds);
  const hours = safe / 3600n;
  const minutes = (safe % 3600n) / 60n;
  const seconds = safe % 60n;
  return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

/**
 * Computes elapsed non-negative whole seconds between an ISO timestamp and `nowMs` via BigInt math.
 */
export function computeElapsedSeconds(startedAtIso: string, nowMs: number): number {
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) return 0;
  const diffMs = BigInt(Math.trunc(nowMs)) - BigInt(Math.trunc(startMs));
  if (diffMs <= 0n) return 0;
  return Number(diffMs / 1000n);
}

/**
 * Computes rounded integer minutes between `startedAtIso` and `endedAtMs` matching backend
 * `round((endedAt - startedAt) / 60_000)` clamped to `1..14400`, using pure BigInt arithmetic.
 */
export function computeElapsedDurationMinutes(
  startedAtIso: string,
  endedAtMs: number,
): { durationMinutes: number; clampedToMax: boolean } {
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs) || !Number.isFinite(endedAtMs)) {
    return { durationMinutes: PROJECT_TIME_DURATION_MIN, clampedToMax: false };
  }
  const diffMs = BigInt(Math.trunc(endedAtMs)) - BigInt(Math.trunc(startMs));
  if (diffMs <= 0n) {
    return { durationMinutes: PROJECT_TIME_DURATION_MIN, clampedToMax: false };
  }
  const rawMinutes = (diffMs + 30_000n) / 60_000n;
  if (rawMinutes < BigInt(PROJECT_TIME_DURATION_MIN)) {
    return { durationMinutes: PROJECT_TIME_DURATION_MIN, clampedToMax: false };
  }
  const maxBig = BigInt(PROJECT_TIME_DURATION_MAX);
  if (rawMinutes > maxBig) {
    return { durationMinutes: PROJECT_TIME_DURATION_MAX, clampedToMax: true };
  }
  return { durationMinutes: Number(rawMinutes), clampedToMax: false };
}

function scaleDecimalHoursToMinutes(wholeDigits: string, fracDigits: string): bigint {
  const whole = BigInt(wholeDigits);
  if (!fracDigits) {
    return whole * 60n;
  }
  let scale = 1n;
  for (let i = 0; i < fracDigits.length; i += 1) {
    scale *= 10n;
  }
  const scaledHours = whole * scale + BigInt(fracDigits);
  return (scaledHours * 60n + scale / 2n) / scale;
}

/**
 * Parses human duration input into integer minutes (`1..14400`) without JS floats.
 * Supports: `"45"`, `"45p"`, `"45m"`, `"1:30"`, `"1h30"`, `"1g30p"`, `"1.5"`, `"1,5"`, `"1.5h"`, `"2g"`.
 */
export function parseDurationInputToMinutes(raw: string): DurationParseResult {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }

  let totalMinutes: bigint | null = null;

  const hhmm = HH_MM_RE.exec(trimmed);
  if (hhmm?.[1] && hhmm[2]) {
    const hours = BigInt(hhmm[1]);
    const mins = BigInt(hhmm[2]);
    if (mins >= 60n) {
      return { ok: false, reason: 'invalid_format' };
    }
    totalMinutes = hours * 60n + mins;
  }

  if (totalMinutes === null) {
    const composite = COMPOSITE_HM_RE.exec(trimmed);
    if (composite?.[1] && composite[2]) {
      totalMinutes = BigInt(composite[1]) * 60n + BigInt(composite[2]);
    }
  }

  if (totalMinutes === null) {
    const explicitMinutes = EXPLICIT_MINUTES_RE.exec(trimmed);
    if (explicitMinutes?.[1]) {
      totalMinutes = BigInt(explicitMinutes[1]);
    }
  }

  if (totalMinutes === null) {
    const explicitHours = EXPLICIT_HOURS_RE.exec(trimmed);
    if (explicitHours?.[1]) {
      totalMinutes = scaleDecimalHoursToMinutes(explicitHours[1], explicitHours[2] ?? '');
    }
  }

  if (totalMinutes === null) {
    const decimalHours = BARE_DECIMAL_HOURS_RE.exec(trimmed);
    if (decimalHours?.[1] && decimalHours[2]) {
      totalMinutes = scaleDecimalHoursToMinutes(decimalHours[1], decimalHours[2]);
    }
  }

  if (totalMinutes === null) {
    const bareInt = BARE_INT_MINUTES_RE.exec(trimmed);
    if (bareInt?.[1]) {
      totalMinutes = BigInt(bareInt[1]);
    }
  }

  if (totalMinutes === null) {
    return { ok: false, reason: 'invalid_format' };
  }

  if (
    totalMinutes < BigInt(PROJECT_TIME_DURATION_MIN) ||
    totalMinutes > BigInt(PROJECT_TIME_DURATION_MAX)
  ) {
    return {
      ok: false,
      reason: 'out_of_range',
      min: PROJECT_TIME_DURATION_MIN,
      max: PROJECT_TIME_DURATION_MAX,
    };
  }

  return { ok: true, minutes: Number(totalMinutes) };
}

function hasDisallowedControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x09) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateTimeNote(raw: string): TimeNoteValidationResult {
  if (hasDisallowedControlChar(raw)) {
    return { ok: false, reason: 'control_chars' };
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (normalized.length > PROJECT_TIME_NOTE_MAX) {
    return { ok: false, reason: 'too_long', max: PROJECT_TIME_NOTE_MAX };
  }
  return { ok: true, note: normalized };
}

export function isValidIsoCalendarDate(ymd: string): boolean {
  const match = YMD_RE.exec(ymd.trim());
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * Returns the Monday `YYYY-MM-DD` of the ISO week containing `ymd`.
 */
export function computeWeekStartIso(ymd: string): string {
  const trimmed = ymd.trim();
  if (!isValidIsoCalendarDate(trimmed)) return trimmed;
  const match = YMD_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return trimmed;
  const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const sunday0 = dt.getUTCDay();
  const daysFromMonday = sunday0 === 0 ? 6 : sunday0 - 1;
  return addLocalDays(trimmed, -daysFromMonday);
}

/**
 * Builds an RFC 3339 instant (`...Z`) whose calendar date in `timeZone` is guaranteed to equal `dateYmd`.
 */
export function buildLogTimeStartedAtIso(
  dateYmd: string,
  timeZone: string,
  nowMs = Date.now(),
): string {
  const safeTz = timeZone.trim() || DEFAULT_TEAMWORK_TIME_ZONE;
  const trimmed = dateYmd.trim();
  if (!isValidIsoCalendarDate(trimmed)) {
    return new Date(nowMs).toISOString();
  }
  const todayYmd = todayIsoInTimeZone(safeTz, nowMs);
  if (trimmed === todayYmd) {
    return new Date(nowMs).toISOString();
  }
  const match = YMD_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) {
    return new Date(nowMs).toISOString();
  }
  let anchorMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0);
  const localOnAnchor = todayIsoInTimeZone(safeTz, anchorMs);
  if (localOnAnchor > trimmed) {
    anchorMs -= 12 * 3_600_000;
  } else if (localOnAnchor < trimmed) {
    anchorMs += 12 * 3_600_000;
  }
  return new Date(anchorMs).toISOString();
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function readTimeDomainErrorCode(error: unknown): string | null {
  const { code } = readErrorCodeAndStatus(error);
  if (code) return code;
  if (!error || typeof error !== 'object') return null;
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    if (typeof obj.domainCode === 'string' && obj.domainCode.trim()) return obj.domainCode.trim();
    if (typeof obj.code === 'string' && obj.code.trim()) return obj.code.trim();
  }
  return null;
}

export function extractTimerAlreadyRunningConflict(
  error: unknown,
): TimerAlreadyRunningConflict | null {
  if (!error || typeof error !== 'object') return null;
  const domainCode = readTimeDomainErrorCode(error);
  const { status } = readErrorCodeAndStatus(error);
  if (domainCode !== 'TIMER_ALREADY_RUNNING' && status !== 409) {
    return null;
  }
  const rawData = (error as { data?: unknown }).data;
  if (!rawData || typeof rawData !== 'object') return null;
  const dataObj = rawData as Record<string, unknown>;
  const detailsObj =
    dataObj.details && typeof dataObj.details === 'object'
      ? (dataObj.details as Record<string, unknown>)
      : dataObj;
  const entryId = readOptionalString(detailsObj, 'entryId');
  const projectId = readOptionalString(detailsObj, 'projectId');
  if (!entryId || !projectId) {
    return null;
  }
  return {
    entryId,
    projectId,
    projectName: readOptionalString(detailsObj, 'projectName'),
    taskId: readOptionalString(detailsObj, 'taskId'),
    taskTitle: readOptionalString(detailsObj, 'taskTitle'),
    startedAt: readOptionalString(detailsObj, 'startedAt'),
  };
}

export function isTimerNotRunningOrNotFoundError(error: unknown): boolean {
  const code = readTimeDomainErrorCode(error);
  return code === 'TIME_ENTRY_NOT_RUNNING' || code === 'TIME_ENTRY_NOT_FOUND';
}

function normalizeTimeRpcError(
  error: unknown,
  options?: { treatNotFoundAsModuleDisabled?: boolean; onKernelError?: (err: unknown) => void },
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  const rawKind = classifyTeamworkError(error);
  const { status, message } = readErrorCodeAndStatus(error);
  const resolvedCode = readTimeDomainErrorCode(error);

  let kind: TeamworkErrorKind = rawKind;
  if (resolvedCode === 'MODULE_OFF' || resolvedCode === 'MODULE_DISABLED') {
    kind = 'module-disabled';
  } else if (
    resolvedCode === 'TIMER_ALREADY_RUNNING' ||
    resolvedCode === 'TIME_ENTRY_NOT_RUNNING'
  ) {
    kind = 'conflict';
  } else if (
    resolvedCode === 'PROJECT_NOT_FOUND' ||
    resolvedCode === 'TASK_NOT_FOUND' ||
    resolvedCode === 'TIME_ENTRY_NOT_FOUND' ||
    resolvedCode === 'NOT_FOUND'
  ) {
    kind = options?.treatNotFoundAsModuleDisabled ? 'module-disabled' : 'not-found';
  } else if (status === 404 && !options?.treatNotFoundAsModuleDisabled) {
    kind = 'not-found';
  }

  if (kind === 'auth' || kind === 'mfa') {
    options?.onKernelError?.(error);
  }
  return {
    ok: false,
    kind,
    code: resolvedCode,
    message: message || null,
  };
}

export function extractActiveTimerFromWeeklyGrid(
  grid: ProjectTimeWeeklyGridApiResult | null | undefined,
): ServerActiveTimerInfo | null {
  if (!grid) return null;
  let latest: ServerActiveTimerInfo | null = null;
  for (const row of grid.rows) {
    for (const day of row.days) {
      for (const entry of day.entries) {
        if (!entry.running) continue;
        const candidate: ServerActiveTimerInfo = {
          serverEntryId: entry.id,
          projectId: row.projectId,
          projectName: row.projectName,
          taskId: entry.taskId ?? row.taskId,
          taskTitle: entry.taskTitle ?? row.taskTitle,
          startedAt: entry.startedAt,
          billable: entry.billable,
          note: entry.note ?? '',
        };
        if (!latest || candidate.startedAt.localeCompare(latest.startedAt) > 0) {
          latest = candidate;
        }
      }
    }
  }
  return latest;
}

export function summarizeWeeklyTimesheetPulse(
  grid: ProjectTimeWeeklyGridApiResult,
  todayIso: string,
  locale: Locale = 'vi',
): WeeklyTimesheetPulseSummary {
  const todayCell = grid.dayTotals.find((d) => d.date === todayIso);
  const todayMinutes = todayCell?.totalMinutes ?? 0;
  const todayBillableMinutes = todayCell?.billableMinutes ?? 0;

  let billableAmountLabel: string | null = null;
  if (
    !grid.totals.mixedCurrency &&
    grid.totals.currency &&
    isPositiveMoney(grid.totals.billableAmount)
  ) {
    const formatted = formatMoney(grid.totals.billableAmount, grid.totals.currency, locale);
    billableAmountLabel = formatted || null;
  }

  return {
    weekStartOn: grid.weekStartOn,
    weekEndOn: grid.weekEndOn,
    todayDate: todayIso,
    todayMinutes,
    todayBillableMinutes,
    todayHoursLabel: formatHoursLabel(todayMinutes, locale),
    todayBillableHoursLabel: formatHoursLabel(todayBillableMinutes, locale),
    weekMinutes: grid.totals.totalMinutes,
    weekBillableMinutes: grid.totals.billableMinutes,
    weekNonBillableMinutes: grid.totals.nonBillableMinutes,
    weekHoursLabel: formatHoursLabel(grid.totals.totalMinutes, locale),
    weekBillableHoursLabel: formatHoursLabel(grid.totals.billableMinutes, locale),
    runningCount: grid.totals.runningCount,
    billableAmountLabel,
  };
}

export async function startProjectTimerOnServer(params: {
  client: Pick<TimeTrackingClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  taskId?: string | null;
  billable?: boolean;
  note?: string | null;
  stopExisting?: boolean;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<StartTimerActionOutcome> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  const noteValidated = validateTimeNote(params.note ?? '');
  if (!noteValidated.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_NOTE', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.projects.startTime({
      projectId: params.projectId,
      ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
      billable: params.billable === true,
      ...(noteValidated.note ? { note: noteValidated.note } : {}),
      stopExisting: params.stopExisting === true,
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    const normalized = normalizeTimeRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
    const conflict = extractTimerAlreadyRunningConflict(error);
    return {
      ...normalized,
      ...(conflict ? { conflict } : {}),
    };
  }
}

export async function stopProjectTimerOnServer(params: {
  client: Pick<TimeTrackingClient, 'projects'>;
  role: string | null | undefined;
  entryId?: string | null;
  projectId?: string | null;
  note?: string | null;
  billable?: boolean;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<StopTimerActionOutcome> {
  if (!canUseTeamwork(params.role)) {
    return {
      ok: false,
      kind: 'forbidden',
      code: 'FORBIDDEN',
      message: null,
      alreadyStopped: false,
    };
  }
  let normalizedNote: string | null | undefined;
  if (params.note !== undefined && params.note !== null) {
    const noteValidated = validateTimeNote(params.note);
    if (!noteValidated.ok) {
      return {
        ok: false,
        kind: 'generic',
        code: 'INVALID_NOTE',
        message: null,
        alreadyStopped: false,
      };
    }
    normalizedNote = noteValidated.note || null;
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.projects.stopTime({
      ...(params.entryId ? { entryId: params.entryId } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(normalizedNote !== undefined ? { note: normalizedNote } : {}),
      ...(params.billable !== undefined ? { billable: params.billable } : {}),
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    const normalized = normalizeTimeRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
    return {
      ...normalized,
      alreadyStopped: isTimerNotRunningOrNotFoundError(error),
    };
  }
}

export async function logProjectTimeOnServer(params: {
  client: Pick<TimeTrackingClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  taskId?: string | null;
  startedAt: string;
  durationMinutes: number;
  billable?: boolean;
  note?: string | null;
  crypto: RandomBytesPort;
  idempotencyKey?: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectTimeLogApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  if (
    !Number.isInteger(params.durationMinutes) ||
    params.durationMinutes < PROJECT_TIME_DURATION_MIN ||
    params.durationMinutes > PROJECT_TIME_DURATION_MAX
  ) {
    return { ok: false, kind: 'generic', code: 'INVALID_DURATION', message: null };
  }
  const noteValidated = validateTimeNote(params.note ?? '');
  if (!noteValidated.ok) {
    return { ok: false, kind: 'generic', code: 'INVALID_NOTE', message: null };
  }
  const key = params.idempotencyKey ?? createIdempotencyKey(params.crypto);
  try {
    const value = await params.client.projects.logTime({
      projectId: params.projectId,
      ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
      startedAt: params.startedAt,
      durationMinutes: params.durationMinutes,
      billable: params.billable === true,
      ...(noteValidated.note ? { note: noteValidated.note } : {}),
      idempotencyKey: key,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeTimeRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

export async function loadWeeklyTimesheetFromServer(params: {
  client: Pick<TimeTrackingClient, 'projects'>;
  role: string | null | undefined;
  weekStartOn: string;
  timeZone: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ProjectTimeWeeklyGridApiResult>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  try {
    const value = await params.client.projects.timesheet.weeklyGrid({
      weekStartOn: params.weekStartOn,
      timeZone: params.timeZone,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeTimeRpcError(error, {
      treatNotFoundAsModuleDisabled: true,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}

/**
 * Queries `projects.timeSummary` (limit 1) to discover any active org-scoped timer for the caller,
 * including timers started in a previous ISO week that do not appear in the current week's `weeklyGrid`.
 */
export async function loadActiveTimerFromServer(params: {
  client: Pick<TimeTrackingClient, 'projects'>;
  role: string | null | undefined;
  projectId: string;
  timeZone: string;
  onKernelError?: (error: unknown) => void;
}): Promise<TeamworkActionOutcome<ServerActiveTimerInfo | null>> {
  if (!canUseTeamwork(params.role)) {
    return { ok: false, kind: 'forbidden', code: 'FORBIDDEN', message: null };
  }
  if (!params.client.projects.timeSummary) {
    return { ok: true, value: null };
  }
  try {
    const summary = await params.client.projects.timeSummary({
      projectId: params.projectId,
      timeZone: params.timeZone,
      limit: 1,
    });
    if (!summary.activeTimer) {
      return { ok: true, value: null };
    }
    const { entry, projectName } = summary.activeTimer;
    return {
      ok: true,
      value: {
        serverEntryId: entry.id,
        projectId: entry.projectId,
        projectName,
        taskId: entry.taskId,
        taskTitle: entry.taskTitle,
        startedAt: entry.startedAt,
        billable: entry.billable,
        note: entry.note ?? '',
      },
    };
  } catch (error) {
    return normalizeTimeRpcError(error, {
      treatNotFoundAsModuleDisabled: false,
      ...(params.onKernelError ? { onKernelError: params.onKernelError } : {}),
    });
  }
}
