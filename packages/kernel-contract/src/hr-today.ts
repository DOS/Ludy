// SPDX-License-Identifier: AGPL-3.0-only
// Stage 14A (S14-1, #6971): Weekly HR Unified Action Feed (/hr/today action center & 1-click links).
// Zero AI cost, 100% deterministic, zero PII in payloads.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';
import { zTodayHref } from './today.ts';

export const HR_ACTION_FEED_WINDOW_MIN = 1;
export const HR_ACTION_FEED_WINDOW_MAX = 60;
export const HR_ACTION_FEED_WINDOW_DEFAULT = 30;

export const HR_ACTION_FEED_BUCKETS = [
  'overdue',
  'within_7d',
  'days_8_15',
  'days_16_30',
  'attention',
] as const;
export type HrActionFeedBucket = (typeof HR_ACTION_FEED_BUCKETS)[number];

export const HR_ACTION_FEED_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type HrActionFeedSeverity = (typeof HR_ACTION_FEED_SEVERITIES)[number];

export const HR_ACTION_FEED_CATEGORIES = [
  'probation',
  'contract_renewal',
  'certificates',
  'work_permits',
  'leave_carryover',
  'pending_approvals',
  'draft_payroll_runs',
  'open_appraisal_cycles',
  'missing_onboarding_docs',
  'unreturned_offboarding_assets',
  'pending_pit_forms',
  'pli_01_window',
  'shift_understaffed',
  'overtime_cap_risk',
  'kiosk_offline_pending',
  'kiosk_anomaly_review',
  'chuyen_can_near_miss',
  'branch_cost_spike',
  'staff_expense_pending',
  'petty_cash_cap_warning',
  'commission_pending_approval',
  'commission_clawback_review',
  'payroll_budget_overrun',
  'hiring_budget_alert',
  'global_payroll_draft_open',
  'global_payroll_missing_payout_details',
  'onboarding_missing_payroll_fields',
  'self_onboarding_pending_review',
] as const;
export type HrActionFeedCategory = (typeof HR_ACTION_FEED_CATEGORIES)[number];

export const HR_ACTION_FEED_ITEM_IDS = [
  'probation-overdue',
  'probation-upcoming',
  'contract-renewal-overdue',
  'contract-renewal-upcoming',
  'certificates-overdue',
  'certificates-upcoming',
  'work-permits-overdue',
  'work-permits-upcoming',
  'leave-carryover-overdue',
  'leave-carryover-upcoming',
  'pending-approvals',
  'pending-approvals-l1',
  'draft-payroll-runs',
  'open-appraisal-cycles',
  'missing-onboarding-docs',
  'unreturned-offboarding-assets',
  'pending-pit-forms',
  'pli-01-window',
  'shift-understaffed',
  'overtime-cap-risk',
  'kiosk-offline-pending',
  'kiosk-anomaly-review',
  'chuyen-can-near-miss',
  'branch-cost-spike',
  'staff-expense-pending',
  'petty-cash-cap-warning',
  'commission-pending-approval',
  'commission-clawback-review',
  'payroll-budget-overrun',
  'hiring-budget-alert',
  'global-payroll-draft-open',
  'global-payroll-missing-payout-details',
  'hr-onboarding-missing-payroll-fields',
  'hr-self-onboarding-pending-review',
] as const;
export type HrActionFeedItemId = (typeof HR_ACTION_FEED_ITEM_IDS)[number];

export const HR_ACTION_FEED_BRIEF_KEYS = [
  'probationOverdue',
  'probationUpcoming',
  'contractRenewalOverdue',
  'contractRenewalUpcoming',
  'certificatesOverdue',
  'certificatesUpcoming',
  'workPermitsOverdue',
  'workPermitsUpcoming',
  'leaveCarryoverOverdue',
  'leaveCarryoverUpcoming',
  'pendingApprovals',
  'pendingApprovalsL1',
  'draftPayrollRuns',
  'openAppraisalCycles',
  'missingOnboardingDocs',
  'unreturnedOffboardingAssets',
  'pendingPitForms',
  'pli01Window',
  'shiftUnderstaffed',
  'overtimeCapRisk',
  'kioskOfflinePending',
  'kioskAnomalyReview',
  'chuyenCanNearMiss',
  'branchCostSpike',
  'staffExpensePending',
  'pettyCashCapWarning',
  'commissionPendingApproval',
  'commissionClawbackReview',
  'payrollBudgetOverrun',
  'hiringBudgetAlert',
  'globalPayrollDraftOpen',
  'globalPayrollMissingPayoutDetails',
  'hrOnboardingMissingPayrollFields',
  'hrSelfOnboardingPendingReview',
] as const;
export type HrActionFeedBriefKey = (typeof HR_ACTION_FEED_BRIEF_KEYS)[number];

export const zHrActionFeedAsk = z.strictObject({
  legalEntityId: zId.optional(),
  windowDays: z
    .number()
    .int()
    .min(HR_ACTION_FEED_WINDOW_MIN)
    .max(HR_ACTION_FEED_WINDOW_MAX)
    .default(HR_ACTION_FEED_WINDOW_DEFAULT),
  now: z.iso.datetime({ offset: true }).optional(),
});
export type HrActionFeedAsk = z.input<typeof zHrActionFeedAsk>;

export const zHrActionFeedItem = z.strictObject({
  id: z.enum(HR_ACTION_FEED_ITEM_IDS),
  category: z.enum(HR_ACTION_FEED_CATEGORIES),
  bucket: z.enum(HR_ACTION_FEED_BUCKETS),
  count: z.number().int().positive(),
  dueDate: zLocalDate.nullable(),
  daysRemaining: z.number().int().nullable(),
  href: zTodayHref,
  tabHint: z.string().min(1).max(60).optional(),
  severity: z.enum(HR_ACTION_FEED_SEVERITIES),
});
export type HrActionFeedItem = z.infer<typeof zHrActionFeedItem>;

export const zHrActionFeedBucketCounts = z.strictObject({
  total: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
  within_7d: z.number().int().nonnegative(),
  days_8_15: z.number().int().nonnegative(),
  days_16_30: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
});
export type HrActionFeedBucketCounts = z.infer<typeof zHrActionFeedBucketCounts>;

export const zHrActionFeedBriefBullet = z.strictObject({
  key: z.enum(HR_ACTION_FEED_BRIEF_KEYS),
  category: z.enum(HR_ACTION_FEED_CATEGORIES),
  bucket: z.enum(HR_ACTION_FEED_BUCKETS),
  params: z.record(z.string().min(1).max(60), z.union([z.string().max(120), z.number()])),
});
export type HrActionFeedBriefBullet = z.infer<typeof zHrActionFeedBriefBullet>;

export const zHrActionFeedResult = z.strictObject({
  todayVn: zLocalDate,
  windowDays: z.number().int().min(HR_ACTION_FEED_WINDOW_MIN).max(HR_ACTION_FEED_WINDOW_MAX),
  callerRole: z.enum(['owner', 'admin', 'member', 'viewer']),
  isL1Manager: z.boolean(),
  llmCost: z.literal(0),
  items: z.array(zHrActionFeedItem),
  bucketCounts: zHrActionFeedBucketCounts,
  weeklyBrief: z.array(zHrActionFeedBriefBullet),
});
export type HrActionFeedResult = z.infer<typeof zHrActionFeedResult>;
