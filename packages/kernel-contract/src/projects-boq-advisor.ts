// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37A Slice 3 (#11828): Metered @Vy BOQ Starter and Line-Level Variance / Batch Re-Tagging
// Advisor contract schemas. Strict closed enums, tainted=true, humanApprovalRequired=true.
import { z } from 'zod';
import {
  zProjectBudgetLineAlertThresholdPct,
  zProjectBudgetLineAssignKind,
  zProjectBudgetLineCategory,
  zProjectBudgetLineCode,
  zProjectBudgetLineCurrency,
  zProjectBudgetLineMoneyOut,
  zProjectBudgetLineName,
  zProjectBudgetLineSignedMoneyOut,
  zProjectBudgetLineUnit,
} from './projects-budget-lines.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_BOQ_ADVISOR_UNTAGGED_SCAN_MAX = 50;
export const PROJECT_BOQ_ADVISOR_STARTER_ROWS_MAX = 15;
export const PROJECT_BOQ_ADVISOR_RETAG_SUGGESTIONS_MAX = 50;
export const PROJECT_BOQ_ADVISOR_VARIANCE_FLAGS_MAX = 10;
export const PROJECT_BOQ_ADVISOR_HIGHLIGHTS_MAX = 5;
export const PROJECT_BOQ_ADVISOR_ACTIONS_MAX = 6;

export const PROJECT_BOQ_ADVISOR_MODES = ['starter', 'variance_retag'] as const;
export type ProjectBoqAdvisorMode = (typeof PROJECT_BOQ_ADVISOR_MODES)[number];
export const zProjectBoqAdvisorMode = z.enum(PROJECT_BOQ_ADVISOR_MODES);

export const PROJECT_BOQ_ADVISOR_FLAG_CODES = [
  'LINE_OVER_BUDGET',
  'LINE_NEAR_THRESHOLD',
  'COMMITTED_EXPOSURE_SPIKE',
  'UNALLOCATED_COST_POOL',
  'BUDGET_ALLOCATION_MISMATCH',
  'NO_BUDGET_LINES',
] as const;
export type ProjectBoqAdvisorFlagCode = (typeof PROJECT_BOQ_ADVISOR_FLAG_CODES)[number];
export const zProjectBoqAdvisorFlagCode = z.enum(PROJECT_BOQ_ADVISOR_FLAG_CODES);

export const PROJECT_BOQ_ADVISOR_ACTION_KINDS = [
  'create_starter_boq',
  'retag_unallocated_costs',
  'review_overrun_lines',
  'review_warning_lines',
  'review_committed_exposure',
  'reconcile_project_budget',
  'keep_monitoring',
] as const;
export type ProjectBoqAdvisorActionKind = (typeof PROJECT_BOQ_ADVISOR_ACTION_KINDS)[number];
export const zProjectBoqAdvisorActionKind = z.enum(PROJECT_BOQ_ADVISOR_ACTION_KINDS);

export const PROJECT_BOQ_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectBoqAdvisorSeverity = (typeof PROJECT_BOQ_ADVISOR_SEVERITIES)[number];
export const zProjectBoqAdvisorSeverity = z.enum(PROJECT_BOQ_ADVISOR_SEVERITIES);

export const PROJECT_BOQ_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectBoqAdvisorPriority = (typeof PROJECT_BOQ_ADVISOR_PRIORITIES)[number];
export const zProjectBoqAdvisorPriority = z.enum(PROJECT_BOQ_ADVISOR_PRIORITIES);

export const PROJECT_BOQ_ADVISOR_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type ProjectBoqAdvisorConfidence = (typeof PROJECT_BOQ_ADVISOR_CONFIDENCES)[number];
export const zProjectBoqAdvisorConfidence = z.enum(PROJECT_BOQ_ADVISOR_CONFIDENCES);

export const PROJECT_BOQ_ADVISOR_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectBoqAdvisorAiState = (typeof PROJECT_BOQ_ADVISOR_AI_STATES)[number];
export const zProjectBoqAdvisorAiState = z.enum(PROJECT_BOQ_ADVISOR_AI_STATES);

export const PROJECT_BOQ_ADVISOR_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectBoqAdvisorFallbackReason = (typeof PROJECT_BOQ_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectBoqAdvisorFallbackReason = z.enum(PROJECT_BOQ_ADVISOR_FALLBACK_REASONS);

export const zProjectBoqAdvisorInput = z.strictObject({
  projectId: zId,
  mode: zProjectBoqAdvisorMode,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectBoqAdvisorInput = z.input<typeof zProjectBoqAdvisorInput>;

export const zProjectBoqAdvisorMetrics = z.object({
  currency: zProjectBudgetLineCurrency,
  projectBudgetAmount: zProjectBudgetLineMoneyOut.nullable(),
  plannedTotal: zProjectBudgetLineMoneyOut,
  revisedTotal: zProjectBudgetLineMoneyOut,
  actualTotal: zProjectBudgetLineMoneyOut,
  committedTotal: zProjectBudgetLineMoneyOut,
  totalExposureTotal: zProjectBudgetLineMoneyOut,
  remainingTotal: zProjectBudgetLineSignedMoneyOut,
  unallocatedExposureTotal: zProjectBudgetLineMoneyOut,
  budgetAllocationDelta: zProjectBudgetLineSignedMoneyOut.nullable(),
  activeLineCount: z.number().int().nonnegative(),
  lockedLineCount: z.number().int().nonnegative(),
  overBudgetLineCount: z.number().int().nonnegative(),
  warningLineCount: z.number().int().nonnegative(),
  untaggedItemCount: z.number().int().nonnegative(),
});
export type ProjectBoqAdvisorMetrics = z.infer<typeof zProjectBoqAdvisorMetrics>;

export const zProjectBoqAdvisorVarianceFlag = z.object({
  code: zProjectBoqAdvisorFlagCode,
  severity: zProjectBoqAdvisorSeverity,
  count: z.number().int().nonnegative(),
  amount: zProjectBudgetLineSignedMoneyOut.nullable(),
  budgetLineIds: z.array(zId),
});
export type ProjectBoqAdvisorVarianceFlag = z.infer<typeof zProjectBoqAdvisorVarianceFlag>;

export const zProjectBoqAdvisorStarterRow = z.object({
  code: zProjectBudgetLineCode,
  name: zProjectBudgetLineName,
  category: zProjectBudgetLineCategory,
  unit: zProjectBudgetLineUnit.nullable(),
  plannedAmount: zProjectBudgetLineMoneyOut,
  alertThresholdPct: zProjectBudgetLineAlertThresholdPct,
  rationale: z.string(),
});
export type ProjectBoqAdvisorStarterRow = z.infer<typeof zProjectBoqAdvisorStarterRow>;

export const zProjectBoqAdvisorRetagSuggestion = z.object({
  itemKind: zProjectBudgetLineAssignKind,
  itemId: zId,
  itemLabel: z.string(),
  itemAmount: zProjectBudgetLineMoneyOut,
  suggestedBudgetLineId: zId,
  suggestedBudgetLineCode: z.string(),
  suggestedBudgetLineName: z.string(),
  confidence: zProjectBoqAdvisorConfidence,
  reason: z.string(),
});
export type ProjectBoqAdvisorRetagSuggestion = z.infer<typeof zProjectBoqAdvisorRetagSuggestion>;

export const zProjectBoqAdvisorRecommendedAction = z.object({
  kind: zProjectBoqAdvisorActionKind,
  priority: zProjectBoqAdvisorPriority,
  flagCode: zProjectBoqAdvisorFlagCode.nullable(),
  citedBudgetLineIds: z.array(zId),
  label: z.string(),
  rationale: z.string(),
});
export type ProjectBoqAdvisorRecommendedAction = z.infer<
  typeof zProjectBoqAdvisorRecommendedAction
>;

export const zProjectBoqAdvisorResult = z.object({
  projectId: zId,
  projectName: z.string(),
  mode: zProjectBoqAdvisorMode,
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  truncated: z.boolean(),
  metrics: zProjectBoqAdvisorMetrics,
  flags: z.array(zProjectBoqAdvisorVarianceFlag).max(PROJECT_BOQ_ADVISOR_VARIANCE_FLAGS_MAX),
  starterRows: z.array(zProjectBoqAdvisorStarterRow).max(PROJECT_BOQ_ADVISOR_STARTER_ROWS_MAX),
  retagSuggestions: z
    .array(zProjectBoqAdvisorRetagSuggestion)
    .max(PROJECT_BOQ_ADVISOR_RETAG_SUGGESTIONS_MAX),
  recommendedActions: z
    .array(zProjectBoqAdvisorRecommendedAction)
    .max(PROJECT_BOQ_ADVISOR_ACTIONS_MAX),
  agent: z.literal('gm'),
  operation: z.literal('projects.boq_advisor'),
  summary: z.string(),
  highlights: z.array(z.string()).max(PROJECT_BOQ_ADVISOR_HIGHLIGHTS_MAX),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectBoqAdvisorAiState,
  fallbackReason: zProjectBoqAdvisorFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectBoqAdvisorResult = z.infer<typeof zProjectBoqAdvisorResult>;
