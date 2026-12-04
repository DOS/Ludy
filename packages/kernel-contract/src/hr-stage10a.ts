// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 10A (#2539 S10-1): link-only PDPL-safe payslip & 03/TNCN notification email delivery contracts.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_PAYSLIP_EMAIL_NOTICE_KINDS = ['payslip', 'tax_03_tncn'] as const;
export type HrPayslipEmailNoticeKind = (typeof HR_PAYSLIP_EMAIL_NOTICE_KINDS)[number];

export const HR_PAYSLIP_EMAIL_DELIVERY_STATUSES = ['queued', 'sent', 'failed', 'skipped_no_email'] as const;
export type HrPayslipEmailDeliveryStatus = (typeof HR_PAYSLIP_EMAIL_DELIVERY_STATUSES)[number];

export const HR_PAYSLIP_DELIVERY_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'locked',
  'no_data',
] as const;
export type HrPayslipDeliveryAiState = (typeof HR_PAYSLIP_DELIVERY_AI_STATES)[number];

export const HR_PAYSLIP_EMAIL_SOURCE = 'hr.payslip_email' as const;
export const HR_PAYSLIP_EMAIL_TEMPLATE = 'hr.payslip_email' as const;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

export const zHrPayslipEmailPayload = z.strictObject({
  orgSlug: z.string().regex(SLUG_RE),
  orgName: z.string().trim().min(1).max(200),
  month: z.string().regex(MONTH_RE),
  runId: zId,
  noticeKind: z.enum(HR_PAYSLIP_EMAIL_NOTICE_KINDS).default('payslip'),
});
export type HrPayslipEmailPayload = z.infer<typeof zHrPayslipEmailPayload>;

export const zHrPayslipEmailSettle = z.strictObject({
  mailId: zId,
  outcome: z.enum(['sent', 'failed', 'ambiguous', 'suppressed']),
  errorCode: z.string().max(128).optional(),
  providerMessageId: z.string().max(255).optional(),
});
export type HrPayslipEmailSettle = z.infer<typeof zHrPayslipEmailSettle>;

export const zHrPayslipDeliveryAiSourceAsk = z.strictObject({
  runId: zId,
});
export type HrPayslipDeliveryAiSourceAsk = z.infer<typeof zHrPayslipDeliveryAiSourceAsk>;

export const zHrPayslipDeliveryAiAudit = z.strictObject({
  runId: zId,
  aiState: z.enum(HR_PAYSLIP_DELIVERY_AI_STATES),
});
export type HrPayslipDeliveryAiAudit = z.infer<typeof zHrPayslipDeliveryAiAudit>;

export const zHrPayslipEmailList = z.strictObject({
  runId: zId,
});
export type HrPayslipEmailList = z.infer<typeof zHrPayslipEmailList>;

export const zHrPayslipEmailDeliveryView = z.object({
  id: zId.nullable(),
  legalEntityId: zId,
  runId: zId,
  employeeId: zId,
  employeeName: z.string().nullable(),
  noticeKind: z.enum(HR_PAYSLIP_EMAIL_NOTICE_KINDS),
  status: z.enum(['ready', ...HR_PAYSLIP_EMAIL_DELIVERY_STATUSES]),
  mailMessageId: zId.nullable(),
  recipientHint: z.string().nullable(),
  providerMessageId: z.string().nullable(),
  errorCode: z.string().nullable(),
  queuedAt: z.string().nullable(),
  sentAt: z.string().nullable(),
  failedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type HrPayslipEmailDeliveryView = z.infer<typeof zHrPayslipEmailDeliveryView>;

export const zHrPayslipEmailDeliverySummary = z.object({
  totalEligible: z.number().int().nonnegative(),
  readyToSend: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skippedNoEmail: z.number().int().nonnegative(),
});
export type HrPayslipEmailDeliverySummary = z.infer<typeof zHrPayslipEmailDeliverySummary>;

export const zHrPayslipEmailListResult = z.object({
  runId: zId,
  month: z.string(),
  runStatus: z.string(),
  summary: zHrPayslipEmailDeliverySummary,
  rows: z.array(zHrPayslipEmailDeliveryView),
});
export type HrPayslipEmailListResult = z.infer<typeof zHrPayslipEmailListResult>;

export const zHrPayslipEmailSend = z.strictObject({
  runId: zId,
  noticeKind: z.enum(HR_PAYSLIP_EMAIL_NOTICE_KINDS).default('payslip'),
  employeeIds: z.array(zId).max(500).optional(),
  resendFailed: z.boolean().default(false),
});
export type HrPayslipEmailSend = z.input<typeof zHrPayslipEmailSend>;

export const zHrPayslipEmailSendResult = z.object({
  runId: zId,
  noticeKind: z.enum(HR_PAYSLIP_EMAIL_NOTICE_KINDS),
  queuedCount: z.number().int().nonnegative(),
  skippedAlreadySentCount: z.number().int().nonnegative(),
  skippedInFlightCount: z.number().int().nonnegative(),
  skippedFailedCount: z.number().int().nonnegative(),
  skippedNoEmailCount: z.number().int().nonnegative(),
  suppressedCount: z.number().int().nonnegative(),
});
export type HrPayslipEmailSendResult = z.infer<typeof zHrPayslipEmailSendResult>;

export const zHrPayslipDeliverySummaryAsk = z.strictObject({
  runId: zId,
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPayslipDeliverySummaryAsk = z.input<typeof zHrPayslipDeliverySummaryAsk>;

export const zHrPayslipDeliverySummaryResult = z.object({
  runId: zId,
  month: z.string(),
  runStatus: z.string(),
  aiState: z.enum(HR_PAYSLIP_DELIVERY_AI_STATES),
  summary: z.string(),
  deterministicSummary: z.string(),
  counts: zHrPayslipEmailDeliverySummary,
});
export type HrPayslipDeliverySummaryResult = z.infer<typeof zHrPayslipDeliverySummaryResult>;
