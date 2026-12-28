// SPDX-License-Identifier: AGPL-3.0-only
// Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363, docs/plan/ads-autopilot.md):
// Contract schemas for org-configurable CPA/ROAS & creative-fatigue guardrails, deterministic +
// metered Uy optimization evaluations, and 1-tap human-in-the-loop VND proposals (Owner Decision A2).
// All monetary, CPA, ROAS, percentage, and frequency values are decimal strings (never JS floats).
import { z } from 'zod';
import { zAdsAdVariant } from './ads-campaign.ts';
import { zId } from './schemas.ts';

function parseScaledInt(raw: string, scale: number): bigint | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? '';
  if (frac.length > scale) return null;
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0'));
}

const zCurrency = z.string().regex(/^[A-Z]{3}$/);

export const zAdsOptMoney = z
  .string()
  .trim()
  .regex(/^(?!0+(\.0+)?$)\d{1,15}(\.\d{1,2})?$/, 'Số tiền phải lớn hơn 0, tối đa 2 chữ số thập phân');

export const zAdsOptNonNegativeDecimal = z
  .string()
  .trim()
  .regex(/^\d{1,15}(\.\d{1,4})?$/);

export const zAdsOptMultiplier = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Hệ số CPA phải nằm trong khoảng 1.10 đến 5.00')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled >= 110n && scaled <= 500n;
  }, 'Hệ số CPA phải từ 1.10 đến 5.00');

export const zAdsOptRoas = z
  .string()
  .trim()
  .regex(/^\d{1,3}(\.\d{1,2})?$/, 'ROAS phải nằm trong khoảng 0.50 đến 20.00')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled >= 50n && scaled <= 2000n;
  }, 'ROAS phải từ 0.50 đến 20.00');

export const zAdsOptScaleStepPct = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Mức tăng ngân sách tối đa phải trong khoảng 5% đến 50%')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled >= 500n && scaled <= 5000n;
  }, 'Mức tăng ngân sách tối đa phải từ 5% đến 50%');

export const zAdsOptCtrDropPct = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Ngưỡng sụt giảm CTR phải trong khoảng 10% đến 80%')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled >= 1000n && scaled <= 8000n;
  }, 'Ngưỡng sụt giảm CTR phải từ 10% đến 80%');

export const zAdsOptFrequency = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Ngưỡng tần suất hiển thị phải trong khoảng 1.50 đến 15.00')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled >= 150n && scaled <= 1500n;
  }, 'Ngưỡng tần suất hiển thị phải từ 1.50 đến 15.00');

export const ADS_OPTIMIZATION_WINDOW_DAYS = [7, 14] as const;
export type AdsOptimizationWindowDays = (typeof ADS_OPTIMIZATION_WINDOW_DAYS)[number];

export const ADS_OPTIMIZATION_ACTION_KINDS = [
  'pause_bleeder',
  'lower_budget',
  'scale_winner',
  'rotate_creative',
] as const;
export type AdsOptimizationActionKind = (typeof ADS_OPTIMIZATION_ACTION_KINDS)[number];

export const ADS_OPTIMIZATION_REASON_CODES = [
  'zero_result_bleeder',
  'cpa_over_guardrail',
  'roas_below_guardrail',
  'creative_fatigue_ctr_drop',
  'creative_fatigue_high_frequency',
  'creative_fatigue_combined',
  'winner_cpa_efficiency',
  'winner_roas_efficiency',
] as const;
export type AdsOptimizationReasonCode = (typeof ADS_OPTIMIZATION_REASON_CODES)[number];

export const ADS_FATIGUE_SEVERITIES = ['none', 'watch', 'fatigued'] as const;
export type AdsFatigueSeverity = (typeof ADS_FATIGUE_SEVERITIES)[number];

export const ADS_OPTIMIZATION_AI_STATES = [
  'ok',
  'ai_off',
  'paused',
  'budget',
  'busy',
  'refused',
  'deterministic',
] as const;
export type AdsOptimizationAiState = (typeof ADS_OPTIMIZATION_AI_STATES)[number];

export const ADS_OPTIMIZATION_SUBMIT_BLOCKED_REASONS = [
  'unmanaged_launch',
  'missing_destination_url',
  'write_disabled',
  'account_write_disabled',
  'launches_blocked',
  'no_manageable_object',
  'cap_exceeded',
  'pending_proposal',
] as const;
export type AdsOptimizationSubmitBlockedReason = (typeof ADS_OPTIMIZATION_SUBMIT_BLOCKED_REASONS)[number];

// Vietnam OPC/SME zero-setup defaults so one person gets actionable VND guardrails with zero setup.
export const DEFAULT_ADS_OPTIMIZATION_GUARDRAILS = {
  targetCpaVnd: '80000',
  cpaAlertMultiplier: '1.50',
  minRoas: '2.00',
  maxZeroResultSpendVnd: '250000',
  scaleWinnerRoas: '3.00',
  maxScaleStepPct: '20',
  minResultsForScale: 5,
  fatigueCtrDropPct: '30',
  fatigueFrequencyThreshold: '3.50',
  fatigueMinImpressions: 1500,
  evaluationWindowDays: 7 as AdsOptimizationWindowDays,
} as const;

export const zAdsOptimizationGuardrails = z.strictObject({
  targetCpaVnd: zAdsOptMoney,
  cpaAlertMultiplier: zAdsOptMultiplier,
  minRoas: zAdsOptRoas,
  maxZeroResultSpendVnd: zAdsOptMoney,
  scaleWinnerRoas: zAdsOptRoas,
  maxScaleStepPct: zAdsOptScaleStepPct,
  minResultsForScale: z.number().int().min(1).max(500),
  fatigueCtrDropPct: zAdsOptCtrDropPct,
  fatigueFrequencyThreshold: zAdsOptFrequency,
  fatigueMinImpressions: z.number().int().min(100).max(1_000_000),
  evaluationWindowDays: z.union([z.literal(7), z.literal(14)]),
});
export type AdsOptimizationGuardrails = z.infer<typeof zAdsOptimizationGuardrails>;

export const zAdsOptimizationGuardrailsOverrides = z.strictObject({
  targetCpaVnd: zAdsOptMoney.nullable().optional(),
  cpaAlertMultiplier: zAdsOptMultiplier.nullable().optional(),
  minRoas: zAdsOptRoas.nullable().optional(),
  maxZeroResultSpendVnd: zAdsOptMoney.nullable().optional(),
  scaleWinnerRoas: zAdsOptRoas.nullable().optional(),
  maxScaleStepPct: zAdsOptScaleStepPct.nullable().optional(),
  minResultsForScale: z.number().int().min(1).max(500).nullable().optional(),
  fatigueCtrDropPct: zAdsOptCtrDropPct.nullable().optional(),
  fatigueFrequencyThreshold: zAdsOptFrequency.nullable().optional(),
  fatigueMinImpressions: z.number().int().min(100).max(1_000_000).nullable().optional(),
  evaluationWindowDays: z.union([z.literal(7), z.literal(14)]).nullable().optional(),
});
export type AdsOptimizationGuardrailsOverrides = z.infer<typeof zAdsOptimizationGuardrailsOverrides>;

export const ADS_OPTIMIZATION_ROAS_RANGE_ISSUE = {
  message: 'ROAS mở rộng ngân sách phải lớn hơn hoặc bằng ROAS tối thiểu',
  path: ['scaleWinnerRoas'],
};

export function validAdsOptimizationGuardrails(v: AdsOptimizationGuardrailsOverrides): boolean {
  const effectiveMin = v.minRoas ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.minRoas;
  const effectiveScale = v.scaleWinnerRoas ?? DEFAULT_ADS_OPTIMIZATION_GUARDRAILS.scaleWinnerRoas;
  const minR = parseScaledInt(effectiveMin, 2);
  const scaleR = parseScaledInt(effectiveScale, 2);
  if (minR === null || scaleR === null) return false;
  return scaleR >= minR;
}

export const zAdsOptimizationGuardrailsSetInput = zAdsOptimizationGuardrailsOverrides.refine(
  validAdsOptimizationGuardrails,
  ADS_OPTIMIZATION_ROAS_RANGE_ISSUE,
);
export type AdsOptimizationGuardrailsSetInput = z.infer<typeof zAdsOptimizationGuardrailsSetInput>;

export const zAdsOptimizationMetricsSnapshot = z.strictObject({
  spend: zAdsOptNonNegativeDecimal,
  results: zAdsOptNonNegativeDecimal,
  revenue: zAdsOptNonNegativeDecimal.nullable(),
  cpa: zAdsOptNonNegativeDecimal.nullable(),
  roas: zAdsOptNonNegativeDecimal.nullable(),
  impressions: z.string().regex(/^\d+$/),
  clicks: z.string().regex(/^\d+$/),
  reach: z.string().regex(/^\d+$/).nullable(),
  ctrPct: zAdsOptNonNegativeDecimal.nullable(),
  baselineCtrPct: zAdsOptNonNegativeDecimal.nullable(),
  ctrDropPct: zAdsOptNonNegativeDecimal.nullable(),
  frequency: zAdsOptNonNegativeDecimal.nullable(),
  spendVelocityDaily: zAdsOptNonNegativeDecimal,
});
export type AdsOptimizationMetricsSnapshot = z.infer<typeof zAdsOptimizationMetricsSnapshot>;

export const zAdsCreativeRefreshVariant = z.strictObject({
  headline: z.string().trim().min(1).max(100),
  primaryText: z.string().trim().min(1).max(500),
  callToAction: zAdsAdVariant.shape.callToAction,
  hook: z.string().trim().min(1).max(160),
});
export type AdsCreativeRefreshVariant = z.infer<typeof zAdsCreativeRefreshVariant>;

export const zAdsOptimizationCampaignMetric = z.strictObject({
  launchId: zId.nullable(),
  externalObjectId: z.string().min(1).max(200),
  campaignName: z.string().min(1).max(240),
  status: z.enum(['healthy', 'bleeder', 'fatigued', 'winner', 'tracking_unset']),
  fatigueSeverity: z.enum(ADS_FATIGUE_SEVERITIES),
  currentDailyBudget: zAdsOptNonNegativeDecimal.nullable(),
  metrics: zAdsOptimizationMetricsSnapshot,
});
export type AdsOptimizationCampaignMetric = z.infer<typeof zAdsOptimizationCampaignMetric>;

export const zAdsOptimizationProposal = z.strictObject({
  proposalKey: z.string().min(1).max(180),
  launchId: zId.nullable(),
  adAccountId: zId,
  externalObjectId: z.string().min(1).max(200),
  campaignName: z.string().min(1).max(240),
  actionKind: z.enum(ADS_OPTIMIZATION_ACTION_KINDS),
  priority: z.enum(['high', 'medium', 'low']),
  reasonCode: z.enum(ADS_OPTIMIZATION_REASON_CODES),
  fatigueSeverity: z.enum(ADS_FATIGUE_SEVERITIES),
  currency: zCurrency.nullable(),
  metrics: zAdsOptimizationMetricsSnapshot,
  currentDailyBudget: zAdsOptNonNegativeDecimal.nullable(),
  proposedDailyBudget: zAdsOptNonNegativeDecimal.nullable(),
  projectedDailyImpact: zAdsOptNonNegativeDecimal,
  projectedSevenDayImpact: zAdsOptNonNegativeDecimal,
  impactDirection: z.enum(['savings', 'reinvest', 'refresh']),
  rationale: z.string().min(1).max(600),
  creativeRefreshVariants: z.array(zAdsCreativeRefreshVariant).max(3).optional(),
  canSubmitApproval: z.boolean(),
  submitBlockedReason: z.enum(ADS_OPTIMIZATION_SUBMIT_BLOCKED_REASONS).nullable(),
  approvalProposalId: zId.nullable(),
  approvalStatus: z.enum(['pending', 'approved', 'rejected', 'executed', 'failed']).nullable(),
  draftId: zId.nullable(),
});
export type AdsOptimizationProposal = z.infer<typeof zAdsOptimizationProposal>;

export const zAdsOptimizationSummary = z.strictObject({
  campaignsEvaluated: z.number().int().min(0),
  bleederCount: z.number().int().min(0),
  fatiguedCount: z.number().int().min(0),
  winnerCount: z.number().int().min(0),
  untrackedCount: z.number().int().min(0).default(0),
  proposalCount: z.number().int().min(0),
  totalWindowSpend: zAdsOptNonNegativeDecimal,
  totalWindowRevenue: zAdsOptNonNegativeDecimal.nullable(),
  blendedCpa: zAdsOptNonNegativeDecimal.nullable(),
  blendedRoas: zAdsOptNonNegativeDecimal.nullable(),
  projectedDailySavings: zAdsOptNonNegativeDecimal,
  projectedSevenDaySavings: zAdsOptNonNegativeDecimal,
  projectedDailyReinvest: zAdsOptNonNegativeDecimal,
});
export type AdsOptimizationSummary = z.infer<typeof zAdsOptimizationSummary>;

export const zAdsOptimizationEvaluationView = z.strictObject({
  adAccountId: zId,
  adAccountName: z.string().max(240),
  provider: z.string().min(1).max(64),
  currency: zCurrency.nullable(),
  windowDays: z.union([z.literal(7), z.literal(14)]),
  windowFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  windowTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  windowKey: z.string().min(1).max(64),
  aiState: z.enum(ADS_OPTIMIZATION_AI_STATES),
  deterministicFallback: z.boolean(),
  tainted: z.literal(true),
  evaluatedAt: z.string(),
  uySummary: z.string().min(1).max(600),
  guardrails: zAdsOptimizationGuardrails,
  summary: zAdsOptimizationSummary,
  campaigns: z.array(zAdsOptimizationCampaignMetric),
  proposals: z.array(zAdsOptimizationProposal),
});
export type AdsOptimizationEvaluationView = z.infer<typeof zAdsOptimizationEvaluationView>;

export const zAdsOptimizationStateView = z.strictObject({
  adAccountId: zId,
  adAccountName: z.string().max(240),
  provider: z.string().min(1).max(64),
  currency: zCurrency.nullable(),
  guardrails: z.strictObject({
    effective: zAdsOptimizationGuardrails,
    overrides: zAdsOptimizationGuardrailsOverrides,
    defaults: zAdsOptimizationGuardrails,
    updatedAt: z.string().nullable(),
  }),
  canManage: z.boolean(),
  canSubmitApproval: z.boolean(),
  aiPaused: z.boolean(),
  snapshot: zAdsOptimizationEvaluationView.nullable(),
});
export type AdsOptimizationStateView = z.infer<typeof zAdsOptimizationStateView>;

export const zAdsOptimizationEvaluateInput = z.strictObject({
  adAccountId: zId,
  windowDays: z.union([z.literal(7), z.literal(14)]).optional(),
  mode: z.enum(['auto', 'deterministic']).default('auto'),
  language: z.enum(['vi', 'en']).default('vi'),
  idempotencyKey: zId,
});
export type AdsOptimizationEvaluateInput = z.infer<typeof zAdsOptimizationEvaluateInput>;

export const zAdsOptimizationSubmitProposalInput = z.strictObject({
  adAccountId: zId,
  proposalKey: z.string().trim().min(1).max(180),
  idempotencyKey: zId,
});
export type AdsOptimizationSubmitProposalInput = z.infer<typeof zAdsOptimizationSubmitProposalInput>;

export const zAdsOptimizationSubmitProposalResult = z.strictObject({
  proposalKey: z.string().min(1).max(180),
  actionKind: z.enum(ADS_OPTIMIZATION_ACTION_KINDS),
  approvalProposalId: zId,
  draftId: zId.nullable(),
  status: z.enum(['pending', 'already_pending']),
});
export type AdsOptimizationSubmitProposalResult = z.infer<typeof zAdsOptimizationSubmitProposalResult>;
