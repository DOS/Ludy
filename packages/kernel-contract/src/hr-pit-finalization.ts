// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (S13-3, #6742): Annual PIT finalization checklist, 08/UQ-QTT-TNCN PDF & Ludy Sign handoff,
// 03/TNCN issuance tracking, and Ly pseudonymized readiness summary contracts.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_PIT_ELIGIBILITY_STATUSES = [
  'eligible',
  'ineligible_mid_year',
  'ineligible_multi_income',
  'ineligible_ended',
  'ineligible_flat_tax',
  'unverified',
] as const;
export type HrPitEligibilityStatus = (typeof HR_PIT_ELIGIBILITY_STATUSES)[number];

export const HR_PIT_AUTHORIZATION_STATUSES = [
  'not_requested',
  'pending_employee',
  'pending_sign',
  'authorized',
  'declined',
  'not_applicable',
] as const;
export type HrPitAuthorizationStatus = (typeof HR_PIT_AUTHORIZATION_STATUSES)[number];

export const HR_PIT_SUMMARY_AI_STATES = [
  'used',
  'off',
  'budget',
  'busy',
  'failed',
  'no_data',
] as const;
export type HrPitSummaryAiState = (typeof HR_PIT_SUMMARY_AI_STATES)[number];

export const zHrPitNote = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(noNul, 'no NUL character');

export const zHrPitCertificate03Ref = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(noNul, 'no NUL character');

export const zHrPitTaxYear = z.number().int().min(2020).max(2100);

export const zHrPitFinalizationItemView = z.object({
  id: zId,
  legalEntityId: zId,
  taxYear: zHrPitTaxYear,
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  employeeStatus: z.enum(['active', 'ended']),
  startedOn: z.string().nullable(),
  endedOn: z.string().nullable(),
  eligibilityStatus: z.enum(HR_PIT_ELIGIBILITY_STATUSES),
  continuous12m: z.boolean(),
  singleIncomeAttested: z.boolean(),
  authorizationStatus: z.enum(HR_PIT_AUTHORIZATION_STATUSES),
  signEnvelopeId: zId.nullable(),
  signedPdfFileId: zId.nullable(),
  certificate03Issued: z.boolean(),
  certificate03Ref: z.string().nullable(),
  employeeNote: z.string().nullable(),
  hrNote: z.string().nullable(),
  attestedAt: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  erased: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrPitFinalizationItemView = z.infer<typeof zHrPitFinalizationItemView>;

export const zHrPitFinalizationCounts = z.object({
  total: z.number().int().min(0),
  eligible: z.number().int().min(0),
  ineligible: z.number().int().min(0),
  unverified: z.number().int().min(0),
  authorized: z.number().int().min(0),
  pendingEmployee: z.number().int().min(0),
  pendingSign: z.number().int().min(0),
  notRequested: z.number().int().min(0),
  declinedOrNotApplicable: z.number().int().min(0),
  certificate03Issued: z.number().int().min(0),
});
export type HrPitFinalizationCounts = z.infer<typeof zHrPitFinalizationCounts>;

export const zHrPitFinalizationListAsk = z.strictObject({
  taxYear: zHrPitTaxYear,
  legalEntityId: zId.optional(),
  authorizationStatus: z.enum(HR_PIT_AUTHORIZATION_STATUSES).optional(),
  limit: z.number().int().min(1).max(500).default(200),
});
export type HrPitFinalizationListAsk = z.input<typeof zHrPitFinalizationListAsk>;

export const zHrPitFinalizationListResult = z.object({
  taxYear: zHrPitTaxYear,
  signEnabled: z.boolean(),
  items: z.array(zHrPitFinalizationItemView),
  counts: zHrPitFinalizationCounts,
});
export type HrPitFinalizationListResult = z.infer<typeof zHrPitFinalizationListResult>;

export const zHrPitFinalizationSync = z.strictObject({
  taxYear: zHrPitTaxYear,
  legalEntityId: zId.optional(),
});
export type HrPitFinalizationSync = z.input<typeof zHrPitFinalizationSync>;

export const zHrPitFinalizationSyncResult = z.object({
  taxYear: zHrPitTaxYear,
  createdCount: z.number().int().min(0),
  updatedCount: z.number().int().min(0),
  totalCount: z.number().int().min(0),
});
export type HrPitFinalizationSyncResult = z.infer<typeof zHrPitFinalizationSyncResult>;

export const zHrPitFinalizationUpdate = z.strictObject({
  itemId: zId,
  eligibilityStatus: z.enum(HR_PIT_ELIGIBILITY_STATUSES).optional(),
  continuous12m: z.boolean().optional(),
  authorizationStatus: z.enum(HR_PIT_AUTHORIZATION_STATUSES).optional(),
  certificate03Issued: z.boolean().optional(),
  certificate03Ref: zHrPitCertificate03Ref.nullable().optional(),
  hrNote: zHrPitNote.nullable().optional(),
});
export type HrPitFinalizationUpdate = z.input<typeof zHrPitFinalizationUpdate>;

export const zHrPitAuthorizationAttachEnvelope = z.strictObject({
  itemId: zId,
  signEnvelopeId: zId,
  pdfFileId: zId.optional(),
});
export type HrPitAuthorizationAttachEnvelope = z.input<typeof zHrPitAuthorizationAttachEnvelope>;

export const zHrPitFinalizationActionResult = z.object({
  itemId: zId,
  employeeId: zId,
  taxYear: zHrPitTaxYear,
  eligibilityStatus: z.enum(HR_PIT_ELIGIBILITY_STATUSES),
  authorizationStatus: z.enum(HR_PIT_AUTHORIZATION_STATUSES),
  signEnvelopeId: zId.nullable(),
  signedPdfFileId: zId.nullable(),
  certificate03Issued: z.boolean(),
  certificate03Ref: z.string().nullable(),
});
export type HrPitFinalizationActionResult = z.infer<typeof zHrPitFinalizationActionResult>;

export const zHrPitFinalizationSyncSign = z.strictObject({
  taxYear: zHrPitTaxYear,
  legalEntityId: zId.optional(),
  itemId: zId.optional(),
});
export type HrPitFinalizationSyncSign = z.input<typeof zHrPitFinalizationSyncSign>;

export const zHrPitFinalizationSyncSignResult = z.object({
  checkedCount: z.number().int().min(0),
  authorizedCount: z.number().int().min(0),
  declinedCount: z.number().int().min(0),
});
export type HrPitFinalizationSyncSignResult = z.infer<typeof zHrPitFinalizationSyncSignResult>;

export const zHrPitAuthorizationPdfAsk = z.strictObject({
  itemId: zId,
  includeSignTags: z.boolean().optional(),
});
export type HrPitAuthorizationPdfAsk = z.input<typeof zHrPitAuthorizationPdfAsk>;

export const zHrPitAuthorizationPdfResult = z.object({
  itemId: zId,
  filename: z.string(),
  title: z.string(),
  contentType: z.literal('application/pdf'),
  sha256: z.string(),
  pdfBase64: z.string(),
  employeeEmail: z.string().nullable(),
});
export type HrPitAuthorizationPdfResult = z.infer<typeof zHrPitAuthorizationPdfResult>;

export const zHrSelfPitAuthorizationGetAsk = z.strictObject({
  taxYear: zHrPitTaxYear.optional(),
});
export type HrSelfPitAuthorizationGetAsk = z.input<typeof zHrSelfPitAuthorizationGetAsk>;

export const zHrSelfPitAuthorizationState = z.object({
  employeeId: zId,
  employeeName: z.string(),
  taxYear: zHrPitTaxYear,
  signEnabled: z.boolean(),
  item: zHrPitFinalizationItemView.nullable(),
  availableYears: z.array(zHrPitTaxYear),
});
export type HrSelfPitAuthorizationState = z.infer<typeof zHrSelfPitAuthorizationState>;

export const zHrSelfPitAuthorizationSubmit = z.strictObject({
  taxYear: zHrPitTaxYear,
  singleIncomeAttested: z.boolean(),
  employeeNote: zHrPitNote.optional(),
});
export type HrSelfPitAuthorizationSubmit = z.input<typeof zHrSelfPitAuthorizationSubmit>;

export const zHrSelfPitAuthorizationSubmitResult = z.object({
  itemId: zId,
  employeeId: zId,
  taxYear: zHrPitTaxYear,
  singleIncomeAttested: z.boolean(),
  authorizationStatus: z.literal('pending_employee'),
});
export type HrSelfPitAuthorizationSubmitResult = z.infer<typeof zHrSelfPitAuthorizationSubmitResult>;

export const zHrPitFinalizationSummaryAsk = z.strictObject({
  taxYear: zHrPitTaxYear,
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrPitFinalizationSummaryAsk = z.input<typeof zHrPitFinalizationSummaryAsk>;

export const zHrPitFinalizationSummaryResult = z.object({
  taxYear: zHrPitTaxYear,
  status: z.enum(HR_PIT_SUMMARY_AI_STATES),
  tainted: z.literal(true),
  summary: z.string(),
  highlights: z.array(z.string()),
  deterministicSummary: z.string(),
  counts: zHrPitFinalizationCounts,
});
export type HrPitFinalizationSummaryResult = z.infer<typeof zHrPitFinalizationSummaryResult>;

export const zHrPitFinalizationAiAudit = z.strictObject({
  taxYear: zHrPitTaxYear,
  aiStatus: z.enum(HR_PIT_SUMMARY_AI_STATES),
  totalCount: z.number().int().min(0),
  eligibleCount: z.number().int().min(0),
  authorizedCount: z.number().int().min(0),
});
export type HrPitFinalizationAiAudit = z.input<typeof zHrPitFinalizationAiAudit>;
