// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 3 (#11387): Deterministic Cost Control & Metered @Vy Cash Advance and
// Material Overrun Auditor contract schemas.
import { z } from 'zod';
import { zProjectBudgetCurrency } from './projects.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_COST_CONTROL_ADVANCE_OVERDUE_AGE_DAYS = 14;
export const PROJECT_COST_CONTROL_PENDING_PROPOSAL_DAYS = 5;
export const PROJECT_COST_CONTROL_MATERIAL_BUDGET_SHARE_PCT = 60;
export const PROJECT_COST_CONTROL_DUPLICATE_DATE_WINDOW_DAYS = 2;
export const PROJECT_COST_CONTROL_DUPLICATE_AMOUNT_TOLERANCE_PCT = 1;
export const PROJECT_COST_CONTROL_DUPLICATE_PAIR_LIMIT = 50;
export const PROJECT_COST_CONTROL_MAX_SCAN_ROWS = 200;
export const PROJECT_COST_CONTROL_FLAGGED_MAX = 25;

export const PROJECT_COST_CONTROL_FLAG_CODES = [
  'OVERDUE_CASH_ADVANCE',
  'UNLINKED_FINANCE_ADVANCE',
  'PENDING_FINANCE_PROPOSAL',
  'ADVANCE_EXPOSURE_MARGIN_EROSION',
  'PROVISIONAL_MATERIAL_COST',
  'MATERIAL_BUDGET_OVERRUN',
  'POTENTIAL_MATERIAL_EXPENSE_DUPLICATE',
] as const;
export type ProjectCostControlFlagCode = (typeof PROJECT_COST_CONTROL_FLAG_CODES)[number];
export const zProjectCostControlFlagCode = z.enum(PROJECT_COST_CONTROL_FLAG_CODES);

export const PROJECT_COST_CONTROL_ACTION_KINDS = [
  'follow_up_overdue_advance',
  'bridge_advance_to_finance',
  'follow_up_pending_proposal',
  'review_advance_margin_exposure',
  'reconcile_provisional_materials',
  'review_material_budget_overrun',
  'check_material_expense_duplicate',
  'keep_monitoring',
] as const;
export type ProjectCostControlActionKind = (typeof PROJECT_COST_CONTROL_ACTION_KINDS)[number];
export const zProjectCostControlActionKind = z.enum(PROJECT_COST_CONTROL_ACTION_KINDS);

export const PROJECT_COST_CONTROL_RISK_LEVELS = ['critical', 'warn', 'healthy'] as const;
export type ProjectCostControlRiskLevel = (typeof PROJECT_COST_CONTROL_RISK_LEVELS)[number];
export const zProjectCostControlRiskLevel = z.enum(PROJECT_COST_CONTROL_RISK_LEVELS);

export const PROJECT_COST_CONTROL_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectCostControlSeverity = (typeof PROJECT_COST_CONTROL_SEVERITIES)[number];
export const zProjectCostControlSeverity = z.enum(PROJECT_COST_CONTROL_SEVERITIES);

export const PROJECT_COST_CONTROL_ACTION_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectCostControlActionPriority =
  (typeof PROJECT_COST_CONTROL_ACTION_PRIORITIES)[number];
export const zProjectCostControlActionPriority = z.enum(PROJECT_COST_CONTROL_ACTION_PRIORITIES);

export const PROJECT_COST_CONTROL_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectCostControlAiState = (typeof PROJECT_COST_CONTROL_AI_STATES)[number];
export const zProjectCostControlAiState = z.enum(PROJECT_COST_CONTROL_AI_STATES);

export const PROJECT_COST_CONTROL_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectCostControlFallbackReason =
  (typeof PROJECT_COST_CONTROL_FALLBACK_REASONS)[number];
export const zProjectCostControlFallbackReason = z.enum(PROJECT_COST_CONTROL_FALLBACK_REASONS);

export const zProjectCostControlAuditInput = z.object({
  projectId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});

export const zProjectCostControlAuditMetrics = z.object({
  currency: zProjectBudgetCurrency,
  budgetAmount: z.string().nullable(),
  laborCostAmount: z.string(),
  expenseTotalAmount: z.string(),
  materialCostAmount: z.string(),
  totalActualCostAmount: z.string(),
  openAdvanceCount: z.number().int().nonnegative(),
  openAdvanceAmount: z.string(),
  projectedExposureCostAmount: z.string(),
  projectedExposureOverBudgetAmount: z.string().nullable(),
  overdueAdvanceCount: z.number().int().nonnegative(),
  overdueAdvanceAmount: z.string(),
  unlinkedFinanceAdvanceCount: z.number().int().nonnegative(),
  unlinkedFinanceAdvanceAmount: z.string(),
  pendingFinanceProposalCount: z.number().int().nonnegative(),
  activeMaterialIssueCount: z.number().int().nonnegative(),
  provisionalMaterialCount: z.number().int().nonnegative(),
  provisionalMaterialAmount: z.string(),
  materialShareOfBudgetPct: z.string().nullable(),
  effectiveBudgetUsedPct: z.string().nullable(),
  potentialDuplicateCount: z.number().int().nonnegative(),
});
export type ProjectCostControlAuditMetrics = z.infer<typeof zProjectCostControlAuditMetrics>;

export const zProjectCostControlAuditFlag = z.object({
  code: zProjectCostControlFlagCode,
  severity: zProjectCostControlSeverity,
  count: z.number().int().nonnegative(),
  amount: z.string().nullable(),
});
export type ProjectCostControlAuditFlag = z.infer<typeof zProjectCostControlAuditFlag>;

export const zProjectCostControlFlaggedAdvance = z.object({
  advanceId: zId,
  recipientName: z.string(),
  purpose: z.string(),
  advanceDate: zLocalDate,
  dueDate: zLocalDate.nullable(),
  daysSinceAdvance: z.number().int().nonnegative(),
  daysPastDue: z.number().int().nonnegative(),
  openRemainingAmount: z.string(),
  currency: zProjectBudgetCurrency,
  status: z.enum(['open', 'partially_settled']),
  hasFinanceLink: z.boolean(),
  pendingProposalDays: z.number().int().nonnegative().nullable(),
  flagCodes: z.array(zProjectCostControlFlagCode),
});
export type ProjectCostControlFlaggedAdvance = z.infer<typeof zProjectCostControlFlaggedAdvance>;

export const zProjectCostControlFlaggedMaterial = z.object({
  issueId: zId,
  itemCode: z.string().nullable(),
  itemName: z.string(),
  issuedOn: zLocalDate,
  netQuantity: z.string(),
  unit: z.string(),
  unitCost: z.string(),
  netCostAmount: z.string(),
  currency: zProjectBudgetCurrency,
  sourceKind: z.enum(['manual', 'finance_stock']),
  unitCostProvisional: z.boolean(),
  pendingProposalDays: z.number().int().nonnegative().nullable(),
  flagCodes: z.array(zProjectCostControlFlagCode),
});
export type ProjectCostControlFlaggedMaterial = z.infer<typeof zProjectCostControlFlaggedMaterial>;

export const zProjectCostControlDuplicatePair = z.object({
  issueId: zId,
  materialItemName: z.string(),
  materialIssuedOn: zLocalDate,
  materialNetCostAmount: z.string(),
  expenseId: zId,
  expenseTitle: z.string(),
  expenseIncurredOn: zLocalDate,
  expenseAmount: z.string(),
  currency: zProjectBudgetCurrency,
  dateDiffDays: z.number().int().nonnegative(),
  amountDiffPct: z.string(),
});
export type ProjectCostControlDuplicatePair = z.infer<typeof zProjectCostControlDuplicatePair>;

export const zProjectCostControlRecommendedAction = z.object({
  kind: zProjectCostControlActionKind,
  priority: zProjectCostControlActionPriority,
  flagCode: zProjectCostControlFlagCode.nullable(),
  citedAdvanceIds: z.array(zId),
  citedMaterialIssueIds: z.array(zId),
  citedExpenseIds: z.array(zId),
  label: z.string(),
  rationale: z.string(),
});
export type ProjectCostControlRecommendedAction = z.infer<
  typeof zProjectCostControlRecommendedAction
>;

export const zProjectCostControlSummaryResult = z.object({
  projectId: zId,
  projectName: z.string(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  financeEnabled: z.boolean(),
  truncated: z.boolean(),
  overallRisk: zProjectCostControlRiskLevel,
  metrics: zProjectCostControlAuditMetrics,
  flags: z.array(zProjectCostControlAuditFlag),
  flaggedAdvances: z.array(zProjectCostControlFlaggedAdvance),
  flaggedMaterials: z.array(zProjectCostControlFlaggedMaterial),
  duplicatePairs: z.array(zProjectCostControlDuplicatePair),
  recommendedActions: z.array(zProjectCostControlRecommendedAction),
});
export type ProjectCostControlSummaryResult = z.infer<typeof zProjectCostControlSummaryResult>;

export const zProjectCostControlAuditResult = zProjectCostControlSummaryResult.extend({
  agent: z.literal('gm'),
  operation: z.literal('projects.cost_control_audit'),
  summary: z.string(),
  highlights: z.array(z.string()),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectCostControlAiState,
  fallbackReason: zProjectCostControlFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectCostControlAuditResult = z.infer<typeof zProjectCostControlAuditResult>;
