// SPDX-License-Identifier: AGPL-3.0-only
// Split-milestone and deposit VietQR payment schedule contracts for Quotes and Sales Orders (#12627, Wave H1).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const MILESTONE_PAYMENT_CODE_PATTERN = /^LDYM[A-Z0-9]{8}$/;
export const MILESTONE_MIN_COUNT = 2;
export const MILESTONE_MAX_COUNT = 4;
export const MILESTONE_LABEL_MAX = 120;
export const MILESTONE_NOTE_MAX = 500;
export const MILESTONE_DUE_DAYS_MAX = 365;

export const MILESTONE_DUE_KINDS = ['on_acceptance', 'days_after_order', 'fixed_date'] as const;
export type MilestoneDueKind = (typeof MILESTONE_DUE_KINDS)[number];

export const MILESTONE_STATUSES = ['pending', 'paid', 'waived'] as const;
export type MilestoneStatus = (typeof MILESTONE_STATUSES)[number];

export const MILESTONE_PROPOSED_SOURCES = ['bank_feed', 'payment_collection'] as const;
export type MilestoneProposedSource = (typeof MILESTONE_PROPOSED_SOURCES)[number];

export const MILESTONE_PRESET_KEYS = ['50_50', '30_40_30', '50_30_20'] as const;
export type MilestonePresetKey = (typeof MILESTONE_PRESET_KEYS)[number];

export const MILESTONE_PRESET_PERCENTS: Readonly<Record<MilestonePresetKey, readonly number[]>> = {
  '50_50': [50, 50],
  '30_40_30': [30, 40, 30],
  '50_30_20': [50, 30, 20],
};

const zMilestoneAmount = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'positive decimal amount string');
const zMilestonePercent = z.string().regex(/^\d{1,3}(\.\d{1,4})?$/, 'percentage decimal string');

export const zPublicMilestoneVietQr = z.strictObject({
  status: z.enum(['pending', 'paid']),
  transferCode: z.string().regex(MILESTONE_PAYMENT_CODE_PATTERN),
  amount: zMilestoneAmount,
  currency: z.literal('VND'),
  bankCode: z.string().min(1).max(32).nullable(),
  accountNumber: z.string().min(1).max(40).nullable(),
  qrData: z.string().min(1).max(1024).nullable(),
  paidAt: z.string().nullable(),
});
export type PublicMilestoneVietQr = z.infer<typeof zPublicMilestoneVietQr>;

export const zMilestoneSummary = z.strictObject({
  count: z.number().int().min(MILESTONE_MIN_COUNT).max(MILESTONE_MAX_COUNT),
  paidCount: z.number().int().min(0).max(MILESTONE_MAX_COUNT),
  waivedCount: z.number().int().min(0).max(MILESTONE_MAX_COUNT),
  pendingCount: z.number().int().min(0).max(MILESTONE_MAX_COUNT),
  paidAmount: z.string(),
  waivedAmount: z.string(),
  remainingAmount: z.string(),
  nextUnpaidPosition: z.number().int().min(1).max(MILESTONE_MAX_COUNT).nullable(),
  overdueCount: z.number().int().min(0).max(MILESTONE_MAX_COUNT).optional(),
  depositPending: z.boolean().optional(),
});
export type MilestoneSummary = z.infer<typeof zMilestoneSummary>;

export const zQuotePaymentMilestone = z.strictObject({
  id: z.string(),
  position: z.number().int().min(1).max(MILESTONE_MAX_COUNT),
  label: z.string(),
  percent: z.string().nullable(),
  amount: z.string(),
  dueKind: z.enum(MILESTONE_DUE_KINDS),
  dueDays: z.number().int().min(0).max(MILESTONE_DUE_DAYS_MAX).nullable(),
  dueDate: z.string().nullable(),
  paymentCode: z.string().regex(MILESTONE_PAYMENT_CODE_PATTERN).nullable(),
});
export type QuotePaymentMilestone = z.infer<typeof zQuotePaymentMilestone>;

export const zQuotePaymentMilestoneInput = z
  .strictObject({
    label: z.string().trim().min(1).max(MILESTONE_LABEL_MAX),
    percent: zMilestonePercent.nullable().optional(),
    amount: zMilestoneAmount,
    dueKind: z.enum(MILESTONE_DUE_KINDS).default('on_acceptance'),
    dueDays: z.number().int().min(0).max(MILESTONE_DUE_DAYS_MAX).nullable().optional(),
    dueDate: zLocalDate.nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.dueKind === 'on_acceptance') {
      if (v.dueDays !== undefined && v.dueDays !== null) {
        ctx.addIssue({ code: 'custom', path: ['dueDays'], message: 'dueDays must be omitted when dueKind is on_acceptance' });
      }
      if (v.dueDate !== undefined && v.dueDate !== null) {
        ctx.addIssue({ code: 'custom', path: ['dueDate'], message: 'dueDate must be omitted when dueKind is on_acceptance' });
      }
    } else if (v.dueKind === 'days_after_order') {
      if (v.dueDays === undefined || v.dueDays === null) {
        ctx.addIssue({ code: 'custom', path: ['dueDays'], message: 'dueDays is required when dueKind is days_after_order' });
      }
      if (v.dueDate !== undefined && v.dueDate !== null) {
        ctx.addIssue({ code: 'custom', path: ['dueDate'], message: 'dueDate must be omitted when dueKind is days_after_order' });
      }
    } else if (v.dueKind === 'fixed_date') {
      if (v.dueDate === undefined || v.dueDate === null) {
        ctx.addIssue({ code: 'custom', path: ['dueDate'], message: 'dueDate is required when dueKind is fixed_date' });
      }
      if (v.dueDays !== undefined && v.dueDays !== null) {
        ctx.addIssue({ code: 'custom', path: ['dueDays'], message: 'dueDays must be omitted when dueKind is fixed_date' });
      }
    }
  });
export type QuotePaymentMilestoneInput = z.infer<typeof zQuotePaymentMilestoneInput>;

// Empty array clears the milestone schedule (restoring default single-100% behavior).
export const zQuoteSetMilestones = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  milestones: z
    .array(zQuotePaymentMilestoneInput)
    .refine((items) => items.length === 0 || (items.length >= MILESTONE_MIN_COUNT && items.length <= MILESTONE_MAX_COUNT), {
      message: `milestones must be empty or have between ${MILESTONE_MIN_COUNT} and ${MILESTONE_MAX_COUNT} tranches`,
    }),
});
export type QuoteSetMilestones = z.infer<typeof zQuoteSetMilestones>;

export const zSalesOrderPaymentMilestone = z.strictObject({
  id: z.string(),
  position: z.number().int().min(1).max(MILESTONE_MAX_COUNT),
  label: z.string(),
  percent: z.string().nullable(),
  amount: z.string(),
  dueDate: z.string().nullable(),
  paymentCode: z.string().regex(MILESTONE_PAYMENT_CODE_PATTERN).nullable(),
  status: z.enum(MILESTONE_STATUSES),
  proposedSource: z.enum(MILESTONE_PROPOSED_SOURCES).nullable(),
  proposedRefId: z.string().nullable(),
  proposedAmount: z.string().nullable(),
  proposedAt: z.string().nullable(),
  paidAt: z.string().nullable(),
  paidBy: z.string().nullable(),
  paidNote: z.string().nullable(),
  waivedAt: z.string().nullable(),
  waivedBy: z.string().nullable(),
  waivedNote: z.string().nullable(),
  vietQr: zPublicMilestoneVietQr.nullable().optional(),
});
export type SalesOrderPaymentMilestone = z.infer<typeof zSalesOrderPaymentMilestone>;

export const zSalesOrderPaymentMilestoneInput = z.strictObject({
  label: z.string().trim().min(1).max(MILESTONE_LABEL_MAX),
  percent: zMilestonePercent.nullable().optional(),
  amount: zMilestoneAmount,
  dueDate: zLocalDate.nullable().optional(),
});
export type SalesOrderPaymentMilestoneInput = z.infer<typeof zSalesOrderPaymentMilestoneInput>;

export const zSalesOrderSetMilestones = z.strictObject({
  orderId: zId,
  version: z.number().int().min(1),
  milestones: z
    .array(zSalesOrderPaymentMilestoneInput)
    .refine((items) => items.length === 0 || (items.length >= MILESTONE_MIN_COUNT && items.length <= MILESTONE_MAX_COUNT), {
      message: `milestones must be empty or have between ${MILESTONE_MIN_COUNT} and ${MILESTONE_MAX_COUNT} tranches`,
    }),
});
export type SalesOrderSetMilestones = z.infer<typeof zSalesOrderSetMilestones>;

export const zSalesOrderMarkMilestonePaid = z.strictObject({
  orderId: zId,
  milestoneId: zId,
  version: z.number().int().min(1),
  note: z.string().trim().max(MILESTONE_NOTE_MAX).nullable().optional(),
});
export type SalesOrderMarkMilestonePaid = z.infer<typeof zSalesOrderMarkMilestonePaid>;

export const zSalesOrderWaiveMilestone = z.strictObject({
  orderId: zId,
  milestoneId: zId,
  version: z.number().int().min(1),
  note: z.string().trim().max(MILESTONE_NOTE_MAX).nullable().optional(),
});
export type SalesOrderWaiveMilestone = z.infer<typeof zSalesOrderWaiveMilestone>;

export const zSalesOrderDismissMilestoneProposal = z.strictObject({
  orderId: zId,
  milestoneId: zId,
  version: z.number().int().min(1),
});
export type SalesOrderDismissMilestoneProposal = z.infer<typeof zSalesOrderDismissMilestoneProposal>;

// Public zero-UUID, zero-internal-note milestone views for /-/quote, /-/order, and /-/customer.
export const zPublicQuoteMilestone = z.strictObject({
  position: z.number().int().min(1).max(MILESTONE_MAX_COUNT),
  label: z.string(),
  percent: z.string().nullable(),
  amount: z.string(),
  dueKind: z.enum(MILESTONE_DUE_KINDS),
  dueDays: z.number().int().nullable(),
  dueDate: z.string().nullable(),
  status: z.enum(MILESTONE_STATUSES),
  paidAt: z.string().nullable(),
  waivedAt: z.string().nullable(),
  paymentCode: z.string().nullable(),
  vietQr: zPublicMilestoneVietQr.nullable(),
});
export type PublicQuoteMilestone = z.infer<typeof zPublicQuoteMilestone>;

export const zPublicSalesOrderMilestone = z.strictObject({
  position: z.number().int().min(1).max(MILESTONE_MAX_COUNT),
  label: z.string(),
  percent: z.string().nullable(),
  amount: z.string(),
  dueDate: z.string().nullable(),
  status: z.enum(MILESTONE_STATUSES),
  paidAt: z.string().nullable(),
  waivedAt: z.string().nullable(),
  paymentCode: z.string().nullable(),
  vietQr: zPublicMilestoneVietQr.nullable(),
});
export type PublicSalesOrderMilestone = z.infer<typeof zPublicSalesOrderMilestone>;

// Cross-module deterministic Finance query contracts for Sales Order milestone bank-feed matching (#12627).
export const zFinanceMilestonePaymentMatchCandidate = z.strictObject({
  milestoneId: zId,
  orderId: zId,
  issuerEntityId: zId,
  paymentCode: z.string().regex(MILESTONE_PAYMENT_CODE_PATTERN),
  amount: zMilestoneAmount,
  currency: z.literal('VND'),
  confirmedOn: zLocalDate,
});
export type FinanceMilestonePaymentMatchCandidate = z.infer<typeof zFinanceMilestonePaymentMatchCandidate>;

export const zFinanceMilestonePaymentMatchQuery = z.strictObject({
  milestones: z.array(zFinanceMilestonePaymentMatchCandidate).max(200),
});
export type FinanceMilestonePaymentMatchQuery = z.infer<typeof zFinanceMilestonePaymentMatchQuery>;

export const zFinanceMilestonePaymentMatchItem = z.strictObject({
  milestoneId: zId,
  orderId: zId,
  source: z.enum(MILESTONE_PROPOSED_SOURCES),
  refId: zId,
  amount: zMilestoneAmount,
  matchedOn: zLocalDate,
});
export type FinanceMilestonePaymentMatchItem = z.infer<typeof zFinanceMilestonePaymentMatchItem>;

export const zFinanceMilestonePaymentMatchResult = z.strictObject({
  matches: z.array(zFinanceMilestonePaymentMatchItem),
});
export type FinanceMilestonePaymentMatchResult = z.infer<typeof zFinanceMilestonePaymentMatchResult>;

// Dedicated read-only MCP query contract for Dy/coworkers (crm.mcp.order_milestones -> ludy_order_milestones).
// Kept separate from crm.mcp.sales_order so existing MCP key-pin invariants stay untouched.
export const zMcpOrderMilestonesQuery = z.strictObject({
  orderId: zId,
});
export type McpOrderMilestonesQuery = z.infer<typeof zMcpOrderMilestonesQuery>;

export const zMcpOrderMilestoneItem = z.strictObject({
  id: z.string(),
  position: z.number().int().min(1).max(MILESTONE_MAX_COUNT),
  label: z.string(),
  percent: z.string().nullable(),
  amount: z.string(),
  dueDate: z.string().nullable(),
  paymentCode: z.string().nullable(),
  status: z.enum(MILESTONE_STATUSES),
  hasProposal: z.boolean(),
  paidAt: z.string().nullable(),
  waivedAt: z.string().nullable(),
});
export type McpOrderMilestoneItem = z.infer<typeof zMcpOrderMilestoneItem>;

export const zMcpOrderMilestonesResult = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  currency: z.string(),
  total: z.string(),
  milestones: z.array(zMcpOrderMilestoneItem),
  summary: zMilestoneSummary.nullable(),
  tainted: z.literal(true),
});
export type McpOrderMilestonesResult = z.infer<typeof zMcpOrderMilestonesResult>;
