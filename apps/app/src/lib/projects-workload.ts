// SPDX-License-Identifier: AGPL-3.0-only
// Client-side formatting and state helpers for the Projects Workload view (#2602, #5461, ADR-0061).
import {
  PROJECT_TASK_ESTIMATE_MAX_MINUTES,
  PROJECT_TASK_ESTIMATE_MIN_MINUTES,
  PROJECT_WORKLOAD_MAX_ACTIVE_TASKS,
  PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES,
  PROJECT_WORKLOAD_MIN_ACTIVE_TASKS,
  PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES,
  type ProjectWorkloadHorizon,
  type ProjectWorkloadRebalanceProposal,
} from '@ludy/kernel-contract';
import { addLocalDateDays } from './project-timeline.ts';

/** Formats minutes into compact hours string (e.g. `120 -> "2"`, `90 -> "1.5"`, `0 -> "0"`). */
export function formatWorkloadHours(minutes: number): string {
  if (minutes <= 0) return '0';
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return String(hours);
  return String(Math.round(hours * 10) / 10);
}

/** Computes clamped progress bar width percentage (0..100) for a member-week cell. */
export function workloadUsagePct(estimatedMinutes: number, weeklyMinutes: number): number {
  if (weeklyMinutes <= 0 || estimatedMinutes <= 0) return 0;
  return Math.min(100, Math.round((estimatedMinutes / weeklyMinutes) * 100));
}

/** Shifts a workload anchor date forward or backward by one horizon step (`1w`, `2w`, or `4w`). */
export function shiftWorkloadAnchor(anchorWeekStart: string, horizon: ProjectWorkloadHorizon, direction: -1 | 1): string {
  const days = (horizon === '1w' ? 7 : horizon === '4w' ? 28 : 14) * direction;
  return addLocalDateDays(anchorWeekStart, days);
}

/** Formats `YYYY-MM-DD` as `DD/MM` for compact week column headers. */
export function formatShortDayMonth(date: string): string {
  const parts = date.split('-');
  if (parts.length !== 3) return date;
  return `${parts[2]}/${parts[1]}`;
}

/** Parses weekly hours text into integer minutes within `60..5040`, or returns `null` when invalid. */
export function parseWeeklyHoursToMinutes(rawHours: string): number | null {
  const trimmed = rawHours.trim().replace(',', '.');
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const minutes = Math.round(parsed * 60);
  if (minutes < PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES || minutes > PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES) {
    return null;
  }
  return minutes;
}

/** Parses optional active-task cap text (`"" -> null`, integer `1..50`, or `undefined` when invalid). */
export function parseMaxActiveTasks(rawTasks: string): number | null | undefined {
  const trimmed = rawTasks.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < PROJECT_WORKLOAD_MIN_ACTIVE_TASKS || parsed > PROJECT_WORKLOAD_MAX_ACTIVE_TASKS) {
    return undefined;
  }
  return parsed;
}

/** Removes one transient Vy rebalance proposal by proposalId after Apply or Dismiss. */
export function removeWorkloadProposal(
  proposals: readonly ProjectWorkloadRebalanceProposal[],
  proposalId: string,
): ProjectWorkloadRebalanceProposal[] {
  return proposals.filter((p) => p.proposalId !== proposalId);
}

/** Parses optional task estimate text (`"" -> null`, integer `15..60000`, or `undefined` when invalid). */
export function parseTaskEstimateMinutes(rawMinutes: string): number | null | undefined {
  const trimmed = rawMinutes.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (
    !Number.isInteger(parsed) ||
    parsed < PROJECT_TASK_ESTIMATE_MIN_MINUTES ||
    parsed > PROJECT_TASK_ESTIMATE_MAX_MINUTES
  ) {
    return undefined;
  }
  return parsed;
}

/** Removes one transient Vy rebalance proposal by proposalId after Apply or Dismiss. */
export function removeWorkloadProposal(
  proposals: readonly ProjectWorkloadRebalanceProposal[],
  proposalId: string,
): ProjectWorkloadRebalanceProposal[] {
  return proposals.filter((p) => p.proposalId !== proposalId);
}
