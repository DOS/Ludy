// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic recurring schedule math and idempotent period keys for SOP Playbooks
// (Wave 31B Slice 2, Refs #10200). Zero external dependencies; operates strictly on YYYY-MM-DD dates.
import { addVietnamWorkingDays, isVietnamWorkingDay } from './working-days.ts';

export const SOP_PLAYBOOK_RECURRING_CADENCES = ['weekly', 'monthly', 'quarterly', 'month_end'] as const;
export type SopPlaybookRecurringCadence = (typeof SOP_PLAYBOOK_RECURRING_CADENCES)[number];

export interface SopPlaybookScheduleConfigLike {
  weekday?: number | null | undefined;
  dayOfMonth?: number | null | undefined;
  monthEndLeadWorkingDays?: number | null | undefined;
  autoRun?: boolean | undefined;
  defaultMilestonePrefix?: string | null | undefined;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SCHEDULED_RUN_KEY_RE = /^sched:[^:]+:(.+)$/;
const MS_PER_DAY = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad4(n: number): string {
  return String(n).padStart(4, '0');
}

function formatYmd(year: number, month: number, day: number): string {
  return `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
}

function formatUtcMs(utcMs: number): string {
  const d = new Date(utcMs);
  return formatYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseYmd(raw: string): { year: number; month: number; day: number; utcMs: number } {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`Date must be YYYY-MM-DD: ${raw}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1000 || year > 9999 || month < 1 || month > 12) {
    throw new Error(`Invalid ISO date: ${raw}`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new Error(`Invalid day in ISO date: ${raw}`);
  }
  return { year, month, day, utcMs: Date.UTC(year, month - 1, day) };
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.trunc(value);
  return Math.max(min, Math.min(max, n));
}

function nextMonth(year: number, month: number, deltaMonths: number): { year: number; month: number } {
  const zeroBased = (year * 12 + (month - 1)) + deltaMonths;
  return {
    year: Math.floor(zeroBased / 12),
    month: (zeroBased % 12) + 1,
  };
}

function resolveMonthEndRunDate(year: number, month: number, leadWorkingDays: number): string {
  let cursorMs = Date.UTC(year, month - 1, daysInMonth(year, month));
  let guard = 0;
  while (!isVietnamWorkingDay(formatUtcMs(cursorMs))) {
    cursorMs -= MS_PER_DAY;
    guard += 1;
    if (guard > 31) break;
  }
  const lastWorkingDay = formatUtcMs(cursorMs);
  return leadWorkingDays > 0 ? addVietnamWorkingDays(lastWorkingDay, -leadWorkingDays) : lastWorkingDay;
}

/** True when `cadence` supports automatic recurring execution by the SOP playbook worker. */
export function isSopPlaybookRecurringCadence(cadence: string): cadence is SopPlaybookRecurringCadence {
  return (
    cadence === 'weekly' ||
    cadence === 'monthly' ||
    cadence === 'quarterly' ||
    cadence === 'month_end'
  );
}

/**
 * Computes the next scheduled YYYY-MM-DD run date for a recurring SOP playbook relative to `anchorDateOn`.
 * Returns `null` for non-recurring cadences (`manual`, `onboarding`) or when `scheduleConfig.autoRun === false`.
 *
 * When `strictAfter` is false (default), returns the earliest occurrence on or after `anchorDateOn`.
 * When `strictAfter` is true, returns the earliest occurrence strictly after `anchorDateOn` (used after a due run).
 */
export function computeNextSopPlaybookRunOn(
  cadence: string,
  scheduleConfig: SopPlaybookScheduleConfigLike | Readonly<Record<string, unknown>>,
  anchorDateOn: string,
  options?: { strictAfter?: boolean | undefined },
): string | null {
  if (!isSopPlaybookRecurringCadence(cadence)) return null;
  if (scheduleConfig.autoRun === false) return null;

  const strictAfter = options?.strictAfter === true;
  const anchor = parseYmd(anchorDateOn);
  const anchorStr = formatYmd(anchor.year, anchor.month, anchor.day);

  if (cadence === 'weekly') {
    const targetDow = clampInt(scheduleConfig.weekday, 0, 6, 1);
    const startMs = strictAfter ? anchor.utcMs + MS_PER_DAY : anchor.utcMs;
    const startDow = new Date(startMs).getUTCDay();
    const delta = (targetDow - startDow + 7) % 7;
    return formatUtcMs(startMs + delta * MS_PER_DAY);
  }

  if (cadence === 'monthly') {
    const dayOfMonth = clampInt(scheduleConfig.dayOfMonth, 1, 28, 1);
    const currentCandidate = formatYmd(anchor.year, anchor.month, dayOfMonth);
    if (strictAfter ? currentCandidate > anchorStr : currentCandidate >= anchorStr) {
      return currentCandidate;
    }
    const next = nextMonth(anchor.year, anchor.month, 1);
    return formatYmd(next.year, next.month, dayOfMonth);
  }

  if (cadence === 'quarterly') {
    const dayOfMonth = clampInt(scheduleConfig.dayOfMonth, 1, 28, 1);
    const qStartMonth = Math.floor((anchor.month - 1) / 3) * 3 + 1;
    const currentCandidate = formatYmd(anchor.year, qStartMonth, dayOfMonth);
    if (strictAfter ? currentCandidate > anchorStr : currentCandidate >= anchorStr) {
      return currentCandidate;
    }
    const next = nextMonth(anchor.year, qStartMonth, 3);
    return formatYmd(next.year, next.month, dayOfMonth);
  }

  // cadence === 'month_end'
  const leadWorkingDays = clampInt(scheduleConfig.monthEndLeadWorkingDays, 0, 10, 0);
  const currentCandidate = resolveMonthEndRunDate(anchor.year, anchor.month, leadWorkingDays);
  if (strictAfter ? currentCandidate > anchorStr : currentCandidate >= anchorStr) {
    return currentCandidate;
  }
  const next = nextMonth(anchor.year, anchor.month, 1);
  return resolveMonthEndRunDate(next.year, next.month, leadWorkingDays);
}

/** Formats a deterministic period key for a scheduled occurrence (`YYYY-Www`, `YYYY-MM`, or `YYYY-Qn`). */
export function formatSopPlaybookPeriodKey(cadence: string, scheduledDateOn: string): string {
  const parsed = parseYmd(scheduledDateOn);
  if (cadence === 'weekly') {
    const d = new Date(parsed.utcMs);
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const isoYear = d.getUTCFullYear();
    const yearStart = Date.UTC(isoYear, 0, 1);
    const weekNo = Math.ceil(((d.getTime() - yearStart) / MS_PER_DAY + 1) / 7);
    return `${pad4(isoYear)}-W${pad2(weekNo)}`;
  }
  if (cadence === 'quarterly') {
    const q = Math.floor((parsed.month - 1) / 3) + 1;
    return `${pad4(parsed.year)}-Q${q}`;
  }
  if (cadence === 'monthly' || cadence === 'month_end') {
    return `${pad4(parsed.year)}-${pad2(parsed.month)}`;
  }
  return formatYmd(parsed.year, parsed.month, parsed.day);
}

/** Builds the deterministic idempotent worker `run_key` (`sched:<playbookId>:<periodKey>`). */
export function buildScheduledPlaybookRunKey(
  playbookId: string,
  cadence: string,
  scheduledDateOn: string,
): string {
  return `sched:${playbookId}:${formatSopPlaybookPeriodKey(cadence, scheduledDateOn)}`;
}

/** Extracts the human-readable period label from a worker `sched:<id>:<periodKey>` run key, or null otherwise. */
export function extractScheduledPeriodLabel(runKey: string): string | null {
  const m = SCHEDULED_RUN_KEY_RE.exec(runKey);
  return m?.[1] ?? null;
}
