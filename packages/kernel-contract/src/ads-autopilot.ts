// SPDX-License-Identifier: AGPL-3.0-only
// Autonomous Ad Budget Optimization and Stop-Loss Guardrails Engine (Uy Autopilot, #13209, Wave K4).
// Contract schemas for autopilot policies, autonomous non-increasing actions, and R3 policy activation proposals.
import { z } from 'zod';
import { zId } from './schemas.ts';

const zCurrency = z.string().regex(/^[A-Z]{3}$/);

export const ADS_AUTOPILOT_POLICY_ACTIVATE_COMMAND = 'ads.autopilot.policy_activate';
export const ADS_AUTOPILOT_POLICY_ACTIVATE_KIND = 'ads.autopilot_policy_activate';

export const ADS_AUTOPILOT_POLICY_STATUSES = ['draft', 'active', 'paused', 'revoked', 'expired'] as const;
export type AdsAutopilotPolicyStatus = (typeof ADS_AUTOPILOT_POLICY_STATUSES)[number];

export const ADS_AUTOPILOT_PAUSED_REASONS = [
  'manual_pause',
  'kill_switch',
  'write_disabled',
  'account_disabled',
  'policy_revoked',
  'policy_expired',
] as const;
export type AdsAutopilotPausedReason = (typeof ADS_AUTOPILOT_PAUSED_REASONS)[number];

export const ADS_AUTOPILOT_ACTION_KINDS = [
  'auto_pause',
  'auto_budget_lower',
  'auto_rebalance',
  'escalate_cap_raise',
  'escalate_fatigue',
] as const;
export type AdsAutopilotActionKind = (typeof ADS_AUTOPILOT_ACTION_KINDS)[number];

export const ADS_AUTOPILOT_REASON_CODES = [
  'budget_cap_reached',
  'zero_result_bleeder',
  'cpa_stop_loss',
  'roas_stop_loss',
  'loser_to_winner_rebalance',
  'cap_constrained_winner',
  'creative_fatigue',
  'kill_switch_halt',
] as const;
export type AdsAutopilotReasonCode = (typeof ADS_AUTOPILOT_REASON_CODES)[number];

export const ADS_AUTOPILOT_ACTION_STATES = [
  'queued',
  'pending_lower',
  'pending_raise',
  'applied',
  'partial_lower_only',
  'escalated',
  'failed',
  'cancelled',
] as const;
export type AdsAutopilotActionState = (typeof ADS_AUTOPILOT_ACTION_STATES)[number];

// Exact integer-cent parser so zod refinements never compare money using IEEE-754 floats.
function parseScaledInt(raw: string, scale: number): bigint | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? '';
  if (frac.length > scale) return null;
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0'));
}

export const zAutopilotMoney = z
  .string()
  .trim()
  .regex(/^(?!0+(\.0+)?$)\d{1,15}(\.\d{1,2})?$/, 'Số tiền phải lớn hơn 0, tối đa 2 chữ số thập phân');

export const zAutopilotRoas = z
  .string()
  .trim()
  .regex(/^(?!0+(\.0+)?$)\d{1,6}(\.\d{1,4})?$/, 'ROAS mục tiêu phải lớn hơn 0, tối đa 4 chữ số thập phân');

export const zAutopilotShiftPct = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/, 'Tỷ lệ dịch chuyển ngân sách phải trong khoảng 1% đến 50%')
  .refine((v) => {
    const scaled = parseScaledInt(v, 2);
    return scaled !== null && scaled > 0n && scaled <= 5000n;
  }, 'Tỷ lệ dịch chuyển ngân sách phải lớn hơn 0% và tối đa 50%');

export const zAutopilotExpiresAt = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, 'Thời điểm hết hạn phải theo định dạng UTC ISO-8601 (YYYY-MM-DDTHH:MM:SSZ)');

export const zAdsAutopilotPolicyProposeInput = z
  .strictObject({
    adAccountId: zId,
    weeklyCap: zAutopilotMoney,
    monthlyCap: zAutopilotMoney,
    targetCpa: zAutopilotMoney.nullable().optional(),
    targetRoas: zAutopilotRoas.nullable().optional(),
    maxZeroResultSpend: zAutopilotMoney,
    autoPauseEnabled: z.boolean().default(true),
    autoRebalanceEnabled: z.boolean().default(false),
    maxShiftPct: zAutopilotShiftPct.default('20'),
    expiresAt: zAutopilotExpiresAt.nullable().optional(),
  })
  .refine((v) => {
    const weekly = parseScaledInt(v.weeklyCap, 2);
    const monthly = parseScaledInt(v.monthlyCap, 2);
    return weekly !== null && monthly !== null && monthly >= weekly;
  }, { message: 'Mức tháng phải lớn hơn hoặc bằng mức tuần', path: ['monthlyCap'] });
export type AdsAutopilotPolicyProposeInput = z.infer<typeof zAdsAutopilotPolicyProposeInput>;

export const zAdsAutopilotPolicyActivatePayload = z.strictObject({
  adAccountId: zId,
  adAccountName: z.string().max(200),
  currency: zCurrency,
  resultKind: z.string().min(1).max(100),
  // Mirrors monthlyCap so ludy_ads.approved_execution() checks the approved cap amount directly.
  amount: zAutopilotMoney,
  weeklyCap: zAutopilotMoney,
  monthlyCap: zAutopilotMoney,
  targetCpa: zAutopilotMoney.nullable(),
  targetRoas: zAutopilotRoas.nullable(),
  maxZeroResultSpend: zAutopilotMoney,
  autoPauseEnabled: z.boolean(),
  autoRebalanceEnabled: z.boolean(),
  maxShiftPct: zAutopilotShiftPct,
  expiresAt: zAutopilotExpiresAt.nullable(),
  policyHash: z.string().regex(/^[0-9a-f]{64}$/),
  settingUpdatedAt: z.string().min(1).max(64),
});
export type AdsAutopilotPolicyActivatePayload = z.infer<typeof zAdsAutopilotPolicyActivatePayload>;

export const zAdsAutopilotPolicyPauseInput = z.strictObject({
  adAccountId: zId,
});
export type AdsAutopilotPolicyPauseInput = z.infer<typeof zAdsAutopilotPolicyPauseInput>;

export const zAdsAutopilotPolicyRevokeInput = z.strictObject({
  adAccountId: zId,
});
export type AdsAutopilotPolicyRevokeInput = z.infer<typeof zAdsAutopilotPolicyRevokeInput>;

export const zAdsAutopilotPolicyView = z.object({
  id: zId,
  adAccountId: zId,
  adAccountName: z.string(),
  currency: zCurrency,
  resultKind: z.string(),
  weeklyCap: z.string(),
  monthlyCap: z.string(),
  targetCpa: z.string().nullable(),
  targetRoas: z.string().nullable(),
  maxZeroResultSpend: z.string(),
  autoPauseEnabled: z.boolean(),
  autoRebalanceEnabled: z.boolean(),
  maxShiftPct: z.string(),
  status: z.enum(ADS_AUTOPILOT_POLICY_STATUSES),
  standing: z.boolean(),
  pausedReason: z.enum(ADS_AUTOPILOT_PAUSED_REASONS).nullable(),
  policyHash: z.string(),
  proposalId: zId.nullable(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  syncedThrough: z.string().nullable(),
  figuresStale: z.boolean(),
  updatedAt: z.string(),
});
export type AdsAutopilotPolicyView = z.infer<typeof zAdsAutopilotPolicyView>;

export const zAdsAutopilotActionView = z.object({
  id: zId,
  policyId: zId,
  adAccountId: zId,
  adAccountName: z.string(),
  actionKind: z.enum(ADS_AUTOPILOT_ACTION_KINDS),
  targetObjectIds: z.array(z.string()),
  spendDelta: z.string(),
  currency: zCurrency,
  reasonCode: z.enum(ADS_AUTOPILOT_REASON_CODES),
  metricsSnapshot: z.record(z.string(), z.unknown()),
  manageChangeIds: z.array(zId),
  proposalId: zId.nullable(),
  aiNote: z.string().nullable(),
  state: z.enum(ADS_AUTOPILOT_ACTION_STATES),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AdsAutopilotActionView = z.infer<typeof zAdsAutopilotActionView>;

export const zAdsAutopilotPendingProposalView = z.object({
  proposalId: zId,
  adAccountId: zId,
  adAccountName: z.string(),
  currency: zCurrency,
  weeklyCap: z.string(),
  monthlyCap: z.string(),
  autoPauseEnabled: z.boolean(),
  autoRebalanceEnabled: z.boolean(),
  maxShiftPct: z.string(),
  requestedAt: z.string(),
});
export type AdsAutopilotPendingProposalView = z.infer<typeof zAdsAutopilotPendingProposalView>;

export const zAdsAutopilotStateView = z.object({
  policies: z.array(zAdsAutopilotPolicyView),
  pending: z.array(zAdsAutopilotPendingProposalView),
  writeEnabled: z.boolean(),
  launchesBlocked: z.boolean(),
});
export type AdsAutopilotStateView = z.infer<typeof zAdsAutopilotStateView>;

export const zAdsAutopilotActionsInput = z.strictObject({
  adAccountId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type AdsAutopilotActionsInput = z.infer<typeof zAdsAutopilotActionsInput>;
