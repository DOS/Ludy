// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7E (#5382): 1-click internal payslip publishing receipts and audited policy/handbook read acknowledgements.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_PAYSLIP_RECEIPT_STATUSES = ['published', 'viewed', 'confirmed', 'disputed'] as const;
export type HrPayslipReceiptStatus = (typeof HR_PAYSLIP_RECEIPT_STATUSES)[number];

export const HR_POLICY_ACK_STATUSES = ['pending', 'acknowledged'] as const;
export type HrPolicyAckStatus = (typeof HR_POLICY_ACK_STATUSES)[number];

export const zHrPayslipNoteText = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(noNul, 'no NUL character');

export const zHrPolicyTitle = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(noNul, 'no NUL character');

export const zHrPolicyVersion = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(noNul, 'no NUL character');

export const zHrPayslipPublish = z.strictObject({ runId: zId });
export type HrPayslipPublish = z.infer<typeof zHrPayslipPublish>;

export const zHrPayslipPublishResult = z.object({
  runId: zId,
  publishedCount: z.number().int().nonnegative(),
  alreadyPublishedCount: z.number().int().nonnegative(),
});
export type HrPayslipPublishResult = z.infer<typeof zHrPayslipPublishResult>;

export const zHrPayslipReceiptList = z.strictObject({ runId: zId });
export type HrPayslipReceiptList = z.infer<typeof zHrPayslipReceiptList>;

export const zHrPayslipReceiptView = z.object({
  id: zId,
  legalEntityId: zId,
  runId: zId,
  lineId: zId.nullable(),
  employeeId: zId,
  employeeName: z.string().nullable(),
  status: z.enum(HR_PAYSLIP_RECEIPT_STATUSES),
  publishedAt: z.string(),
  viewedAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  disputedAt: z.string().nullable(),
  disputeReason: z.string().nullable(),
  resolvedBy: zId.nullable(),
  resolvedAt: z.string().nullable(),
  resolutionNote: z.string().nullable(),
});
export type HrPayslipReceiptView = z.infer<typeof zHrPayslipReceiptView>;

export const zHrPayslipDisputeResolve = z.strictObject({
  receiptId: zId,
  resolutionNote: zHrPayslipNoteText,
});
export type HrPayslipDisputeResolve = z.infer<typeof zHrPayslipDisputeResolve>;

export const zHrSelfPayslipReceiptList = z.strictObject({
  limit: z.number().int().min(1).max(200).default(120),
});
export type HrSelfPayslipReceiptList = z.input<typeof zHrSelfPayslipReceiptList>;

export const zHrSelfPayslipReceiptRef = z.strictObject({ receiptId: zId });
export type HrSelfPayslipReceiptRef = z.infer<typeof zHrSelfPayslipReceiptRef>;

export const zHrSelfPayslipDispute = z.strictObject({
  receiptId: zId,
  reason: zHrPayslipNoteText,
});
export type HrSelfPayslipDispute = z.infer<typeof zHrSelfPayslipDispute>;

export const zHrSelfPayslipReceiptView = z.object({
  id: zId,
  runId: zId,
  lineId: zId.nullable(),
  month: z.string(),
  status: z.enum(HR_PAYSLIP_RECEIPT_STATUSES),
  publishedAt: z.string(),
  viewedAt: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  disputedAt: z.string().nullable(),
  disputeReason: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  resolutionNote: z.string().nullable(),
});
export type HrSelfPayslipReceiptView = z.infer<typeof zHrSelfPayslipReceiptView>;

export const zHrPolicyPublish = z
  .strictObject({
    legalEntityId: zId.optional(),
    noteId: zId.optional(),
    policyTitle: zHrPolicyTitle.optional(),
    policyVersion: zHrPolicyVersion.default('v1'),
  })
  .refine((v) => v.noteId !== undefined || v.policyTitle !== undefined, {
    message: 'noteId or policyTitle is required',
    path: ['policyTitle'],
  });
export type HrPolicyPublish = z.input<typeof zHrPolicyPublish>;

export const zHrPolicyPublishResult = z.object({
  legalEntityId: zId,
  noteId: zId.nullable(),
  policyTitle: z.string(),
  policyVersion: z.string(),
  publishedCount: z.number().int().nonnegative(),
  alreadyPublishedCount: z.number().int().nonnegative(),
});
export type HrPolicyPublishResult = z.infer<typeof zHrPolicyPublishResult>;

export const zHrPolicyAcknowledgementList = z.strictObject({
  legalEntityId: zId.optional(),
  policyVersion: zHrPolicyVersion.optional(),
  status: z.enum(HR_POLICY_ACK_STATUSES).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type HrPolicyAcknowledgementList = z.input<typeof zHrPolicyAcknowledgementList>;

export const zHrPolicyAcknowledgementView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string().nullable(),
  noteId: zId.nullable(),
  policyTitle: z.string(),
  policyVersion: z.string(),
  status: z.enum(HR_POLICY_ACK_STATUSES),
  acknowledgedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type HrPolicyAcknowledgementView = z.infer<typeof zHrPolicyAcknowledgementView>;

export const zHrPolicyNoteChoice = z.object({
  id: zId,
  title: z.string(),
  updatedAt: z.string(),
});
export type HrPolicyNoteChoice = z.infer<typeof zHrPolicyNoteChoice>;

export const zHrPolicyNotesListResult = z.object({
  notesAvailable: z.boolean(),
  notes: z.array(zHrPolicyNoteChoice),
});
export type HrPolicyNotesListResult = z.infer<typeof zHrPolicyNotesListResult>;

export const zHrSelfPolicyList = z.strictObject({
  status: z.enum(HR_POLICY_ACK_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfPolicyList = z.input<typeof zHrSelfPolicyList>;

export const zHrSelfPolicyAcknowledgementView = z.object({
  id: zId,
  noteId: zId.nullable(),
  policyTitle: z.string(),
  policyVersion: z.string(),
  noteBody: z.string().nullable(),
  noteAvailable: z.boolean(),
  status: z.enum(HR_POLICY_ACK_STATUSES),
  acknowledgedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type HrSelfPolicyAcknowledgementView = z.infer<typeof zHrSelfPolicyAcknowledgementView>;

export const zHrSelfPolicyAcknowledge = z.strictObject({
  acknowledgementId: zId,
});
export type HrSelfPolicyAcknowledge = z.infer<typeof zHrSelfPolicyAcknowledge>;
