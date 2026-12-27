// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 3 (#12977): Metered click-only @Vy (gm) Equipment Overdue,
// Utilization & Idle Rental Cost Advisor contract schemas.
// Strict closed enums, bounded scan/proposal caps, server-computed verdict & decimal.js
// accrued rental burn (redacted to [] for non-managers), tainted=true, and
// humanApprovalRequired=true on both top-level results and proposals.
// Strict safe proposal allowlist ONLY: create_followup_task | create_equipment_audit_note
// (NEVER auto-return, auto-cancel, auto-retire, quarantine override, or auto-posted expense).
import { z } from 'zod';
import {
  PROJECT_EQUIPMENT_ASSET_CODE_MAX,
  PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX,
} from './projects-equipment.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MONEY_OUTPUT_2DP_PATTERN = /^\d+\.\d{2}$/;

export const PROJECT_EQUIPMENT_ADVISOR_CHECKOUTS_SCAN_MAX = 100;
export const PROJECT_EQUIPMENT_ADVISOR_ASSETS_SCAN_MAX = 50;
export const PROJECT_EQUIPMENT_ADVISOR_PROMPT_CHECKOUTS_MAX = 30;
export const PROJECT_EQUIPMENT_ADVISOR_PROMPT_ASSETS_MAX = 20;
export const PROJECT_EQUIPMENT_ADVISOR_FINDINGS_MAX = 20;
export const PROJECT_EQUIPMENT_ADVISOR_PROPOSALS_MAX = 8;
export const PROJECT_EQUIPMENT_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_EQUIPMENT_ADVISOR_IDLE_RENTAL_DAYS = 14;
export const PROJECT_EQUIPMENT_ADVISOR_LONG_MAINTENANCE_DAYS = 14;

export const PROJECT_EQUIPMENT_ADVISOR_VERDICTS = ['healthy', 'attention', 'critical'] as const;
export type ProjectEquipmentAdvisorVerdict =
  (typeof PROJECT_EQUIPMENT_ADVISOR_VERDICTS)[number];
export const zProjectEquipmentAdvisorVerdict = z.enum(PROJECT_EQUIPMENT_ADVISOR_VERDICTS);

export const PROJECT_EQUIPMENT_ADVISOR_MODES = ['ai', 'deterministic_fallback'] as const;
export type ProjectEquipmentAdvisorMode = (typeof PROJECT_EQUIPMENT_ADVISOR_MODES)[number];
export const zProjectEquipmentAdvisorMode = z.enum(PROJECT_EQUIPMENT_ADVISOR_MODES);

export const PROJECT_EQUIPMENT_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectEquipmentAdvisorSeverity =
  (typeof PROJECT_EQUIPMENT_ADVISOR_SEVERITIES)[number];
export const zProjectEquipmentAdvisorSeverity = z.enum(PROJECT_EQUIPMENT_ADVISOR_SEVERITIES);

export const PROJECT_EQUIPMENT_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectEquipmentAdvisorPriority =
  (typeof PROJECT_EQUIPMENT_ADVISOR_PRIORITIES)[number];
export const zProjectEquipmentAdvisorPriority = z.enum(PROJECT_EQUIPMENT_ADVISOR_PRIORITIES);

export const PROJECT_EQUIPMENT_ADVISOR_PROPOSAL_KINDS = [
  'create_followup_task',
  'create_equipment_audit_note',
] as const;
export type ProjectEquipmentAdvisorProposalKind =
  (typeof PROJECT_EQUIPMENT_ADVISOR_PROPOSAL_KINDS)[number];
export const zProjectEquipmentAdvisorProposalKind = z.enum(
  PROJECT_EQUIPMENT_ADVISOR_PROPOSAL_KINDS,
);

export const PROJECT_EQUIPMENT_ADVISOR_ISSUE_CATEGORIES = [
  'overdue_checkout',
  'idle_rental_burn',
  'missing_return_photo',
  'damaged_or_lost_followup',
  'maintenance_backlog',
  'unrecorded_rental_expense',
] as const;
export type ProjectEquipmentAdvisorIssueCategory =
  (typeof PROJECT_EQUIPMENT_ADVISOR_ISSUE_CATEGORIES)[number];
export const zProjectEquipmentAdvisorIssueCategory = z.enum(
  PROJECT_EQUIPMENT_ADVISOR_ISSUE_CATEGORIES,
);

export const PROJECT_EQUIPMENT_ADVISOR_FALLBACK_REASONS = [
  'ai_off',
  'ai_paused',
  'budget_exhausted',
  'provider_unavailable',
  'provider_refused',
  'busy',
] as const;
export type ProjectEquipmentAdvisorFallbackReason =
  (typeof PROJECT_EQUIPMENT_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectEquipmentAdvisorFallbackReason = z.enum(
  PROJECT_EQUIPMENT_ADVISOR_FALLBACK_REASONS,
);

export const PROJECT_EQUIPMENT_ADVISOR_AI_STATES = [
  'used',
  ...PROJECT_EQUIPMENT_ADVISOR_FALLBACK_REASONS,
] as const;
export type ProjectEquipmentAdvisorAiState =
  (typeof PROJECT_EQUIPMENT_ADVISOR_AI_STATES)[number];
export const zProjectEquipmentAdvisorAiState = z.enum(PROJECT_EQUIPMENT_ADVISOR_AI_STATES);

export const zProjectEquipmentAdvisorRentalBurn = z.strictObject({
  currency: z.string().regex(CURRENCY_PATTERN),
  accruedAmount: z.string().regex(MONEY_OUTPUT_2DP_PATTERN),
  activeRentedCount: z.number().int().nonnegative(),
});
export type ProjectEquipmentAdvisorRentalBurn = z.infer<
  typeof zProjectEquipmentAdvisorRentalBurn
>;

export const zProjectEquipmentAdvisorAnalyzeInput = z.strictObject({
  projectId: zId,
  checkoutId: zId.optional(),
  assetId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectEquipmentAdvisorAnalyzeInput = z.input<
  typeof zProjectEquipmentAdvisorAnalyzeInput
>;

export const zProjectEquipmentAdvisorStats = z.strictObject({
  totalAssets: z.number().int().nonnegative(),
  activeCheckouts: z.number().int().nonnegative(),
  overdueCheckouts: z.number().int().nonnegative(),
  rentedActiveCheckouts: z.number().int().nonnegative(),
  accruedRentalBurnByCurrency: z.array(zProjectEquipmentAdvisorRentalBurn),
  rentalBurnRedacted: z.boolean(),
  missingPhotoCount: z.number().int().nonnegative(),
  damagedOrLostCount: z.number().int().nonnegative(),
  unrecordedRentalExpenseCount: z.number().int().nonnegative(),
  longMaintenanceAssetCount: z.number().int().nonnegative(),
  criticalCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
});
export type ProjectEquipmentAdvisorStats = z.infer<typeof zProjectEquipmentAdvisorStats>;

export const zProjectEquipmentAdvisorFinding = z.strictObject({
  id: z.string().min(1).max(64),
  severity: zProjectEquipmentAdvisorSeverity,
  category: zProjectEquipmentAdvisorIssueCategory,
  checkoutId: zId.nullable(),
  checkoutNumber: z.string().min(1).max(PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX).nullable(),
  assetId: zId.nullable(),
  assetCode: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_CODE_MAX).nullable(),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(500),
});
export type ProjectEquipmentAdvisorFinding = z.infer<typeof zProjectEquipmentAdvisorFinding>;

export const zProjectEquipmentAdvisorProposal = z.strictObject({
  id: z.string().min(1).max(64),
  kind: zProjectEquipmentAdvisorProposalKind,
  priority: zProjectEquipmentAdvisorPriority,
  checkoutId: zId.nullable(),
  checkoutNumber: z.string().min(1).max(PROJECT_EQUIPMENT_CHECKOUT_NUMBER_MAX).nullable(),
  assetId: zId.nullable(),
  assetCode: z.string().min(1).max(PROJECT_EQUIPMENT_ASSET_CODE_MAX).nullable(),
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(800),
  rationale: z.string().min(1).max(260),
  categories: z.array(zProjectEquipmentAdvisorIssueCategory).min(1).max(6),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectEquipmentAdvisorProposal = z.infer<typeof zProjectEquipmentAdvisorProposal>;

export const zProjectEquipmentAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  checkoutId: zId.nullable(),
  assetId: zId.nullable(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: zProjectEquipmentAdvisorMode,
  aiState: zProjectEquipmentAdvisorAiState,
  fallbackReason: zProjectEquipmentAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.equipment_advisor'),
  verdict: zProjectEquipmentAdvisorVerdict,
  summary: z.string().min(1).max(600),
  stats: zProjectEquipmentAdvisorStats,
  highlights: z
    .array(z.string().min(1).max(260))
    .max(PROJECT_EQUIPMENT_ADVISOR_HIGHLIGHTS_MAX),
  findings: z
    .array(zProjectEquipmentAdvisorFinding)
    .max(PROJECT_EQUIPMENT_ADVISOR_FINDINGS_MAX),
  auditChecklistDraft: z.string().min(1).max(1600),
  proposals: z
    .array(zProjectEquipmentAdvisorProposal)
    .max(PROJECT_EQUIPMENT_ADVISOR_PROPOSALS_MAX),
  verifiedCategories: z.array(zProjectEquipmentAdvisorIssueCategory),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectEquipmentAdvisorResult = z.infer<typeof zProjectEquipmentAdvisorResult>;

export const zProjectEquipmentApplyProposalInput = z.strictObject({
  projectId: zId,
  checkoutId: zId.nullable().optional(),
  assetId: zId.nullable().optional(),
  kind: zProjectEquipmentAdvisorProposalKind.default('create_followup_task'),
  title: z.string().trim().min(1).max(200).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(4000).refine(noNul, 'NUL is not allowed').optional(),
  priority: zProjectEquipmentAdvisorPriority.default('high'),
  categories: z.array(zProjectEquipmentAdvisorIssueCategory).min(1).max(6).optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectEquipmentApplyProposalInput = z.input<
  typeof zProjectEquipmentApplyProposalInput
>;

export const zProjectEquipmentApplyProposalResult = z.strictObject({
  taskId: zId.nullable(),
  noteId: zId.nullable(),
  checkoutId: zId.nullable(),
  assetId: zId.nullable(),
  kind: zProjectEquipmentAdvisorProposalKind,
  tainted: z.literal(true),
});
export type ProjectEquipmentApplyProposalResult = z.infer<
  typeof zProjectEquipmentApplyProposalResult
>;
