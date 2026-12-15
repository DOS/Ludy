// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for Wave 19C Slice 4 (#8918, Refs #8915):
// @Vy Schedule & Deadline Risk Helper + Deterministic AI-Off Fallback (projects.scheduleAssist).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_SCHEDULE_RISK_KINDS = [
  'overdue',
  'milestone_slip',
  'day_overload',
  'unscheduled_urgent',
] as const;
export type ProjectScheduleRiskKind = (typeof PROJECT_SCHEDULE_RISK_KINDS)[number];
export const zProjectScheduleRiskKind = z.enum(PROJECT_SCHEDULE_RISK_KINDS);

export const PROJECT_SCHEDULE_ASSIST_FALLBACK_REASONS = [
  'ai_off',
  'budget_exceeded',
  'unavailable',
  'leak_refused',
] as const;
export type ProjectScheduleAssistFallbackReason =
  (typeof PROJECT_SCHEDULE_ASSIST_FALLBACK_REASONS)[number];
export const zProjectScheduleAssistFallbackReason = z.enum(PROJECT_SCHEDULE_ASSIST_FALLBACK_REASONS);

export const zProjectScheduleAssistInput = z.strictObject({
  projectId: zId,
  today: zLocalDate.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectScheduleAssistInput = z.input<typeof zProjectScheduleAssistInput>;

export interface ProjectScheduleAssistCounts {
  overdue: number;
  milestoneSlip: number;
  dayOverload: number;
  unscheduledUrgent: number;
  totalRisks: number;
}

export const zProjectScheduleAssistCounts: z.ZodType<
  ProjectScheduleAssistCounts,
  ProjectScheduleAssistCounts
> = z.strictObject({
  overdue: z.number().int().min(0),
  milestoneSlip: z.number().int().min(0),
  dayOverload: z.number().int().min(0),
  unscheduledUrgent: z.number().int().min(0),
  totalRisks: z.number().int().min(0),
});

export interface ProjectScheduleAssistSuggestion {
  taskId: string;
  taskTitle: string;
  riskKind: ProjectScheduleRiskKind;
  currentDue: string | null;
  suggestedDue: string;
  reason: string;
}

export const zProjectScheduleAssistSuggestion: z.ZodType<
  ProjectScheduleAssistSuggestion,
  ProjectScheduleAssistSuggestion
> = z.strictObject({
  taskId: zId,
  taskTitle: z.string(),
  riskKind: zProjectScheduleRiskKind,
  currentDue: zLocalDate.nullable(),
  suggestedDue: zLocalDate,
  reason: z.string(),
});

export interface ProjectScheduleAssistResult {
  projectId: string;
  today: string;
  summary: string;
  counts: ProjectScheduleAssistCounts;
  suggestions: ProjectScheduleAssistSuggestion[];
  source: 'ai' | 'deterministic';
  fallbackReason?: ProjectScheduleAssistFallbackReason | undefined;
  tainted: boolean;
}

export const zProjectScheduleAssistResult: z.ZodType<
  ProjectScheduleAssistResult,
  ProjectScheduleAssistResult
> = z.strictObject({
  projectId: zId,
  today: zLocalDate,
  summary: z.string(),
  counts: zProjectScheduleAssistCounts,
  suggestions: z.array(zProjectScheduleAssistSuggestion),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: zProjectScheduleAssistFallbackReason.optional(),
  tainted: z.boolean(),
});
