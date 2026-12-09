// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-1, #7406): CTV/freelancer/seasonal contractor directory, SubjectVault PII sealing,
// 08/CK-TNCN annual tax exemption commitments, and 10-year retention PDPL erasure.
import { z } from 'zod';
import {
  HR_ERASED_NAME,
  HR_RETENTION_YEARS,
  zHrAccountNumber,
  zHrIdentityNumber,
  zHrTaxCode,
} from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_CONTRACTOR_RESIDENCY_STATUSES = ['resident', 'non_resident'] as const;
export type HrContractorResidencyStatus = (typeof HR_CONTRACTOR_RESIDENCY_STATUSES)[number];

export const HR_CONTRACTOR_STATUSES = ['active', 'ended'] as const;
export type HrContractorStatus = (typeof HR_CONTRACTOR_STATUSES)[number];

export const HR_CONTRACTOR_COMMITMENT_STATUSES = ['active', 'revoked'] as const;
export type HrContractorCommitmentStatus = (typeof HR_CONTRACTOR_COMMITMENT_STATUSES)[number];

export const HR_CONTRACTOR_COMMITMENT_CODE = '08/CK-TNCN' as const;
export const HR_CONTRACTOR_ERASED_NAME = HR_ERASED_NAME;
export const HR_CONTRACTOR_RETENTION_YEARS = HR_RETENTION_YEARS;
export const HR_CONTRACTOR_TAX_YEAR_MIN = 2020;
export const HR_CONTRACTOR_TAX_YEAR_MAX = 2100;

const noNul = (value: string): boolean => !value.includes('\u0000');

const zContractorName = z.string().trim().min(1).max(200).refine(noNul, 'no NUL character');
const zServiceCategory = z.string().trim().min(1).max(120).refine(noNul, 'no NUL character');
const zContractorEmail = z.string().trim().email().max(200);
const zContractorPhone = z
  .string()
  .trim()
  .min(6)
  .max(40)
  .regex(/^[+0-9][0-9\s().-]{4,38}$/, 'phone number');
const zContractorBankCode = z.string().trim().min(2).max(20);
const zContractorNotes = z.string().trim().min(1).max(1000).refine(noNul, 'no NUL character');

export const zHrContractorCreate = z.strictObject({
  legalEntityId: zId.optional(),
  displayName: zContractorName,
  residencyStatus: z.enum(HR_CONTRACTOR_RESIDENCY_STATUSES).default('resident'),
  serviceCategory: zServiceCategory.optional(),
  email: zContractorEmail.optional(),
  phone: zContractorPhone.optional(),
  bankCode: zContractorBankCode.optional(),
  nationalId: zHrIdentityNumber.optional(),
  taxCode: zHrTaxCode.optional(),
  bankAccount: zHrAccountNumber.optional(),
  notes: zContractorNotes.optional(),
});
export type HrContractorCreate = z.input<typeof zHrContractorCreate>;

export const zHrContractorUpdate = z.strictObject({
  contractorId: zId,
  displayName: zContractorName.optional(),
  residencyStatus: z.enum(HR_CONTRACTOR_RESIDENCY_STATUSES).optional(),
  serviceCategory: zServiceCategory.nullable().optional(),
  email: zContractorEmail.nullable().optional(),
  phone: zContractorPhone.nullable().optional(),
  bankCode: zContractorBankCode.nullable().optional(),
  nationalId: zHrIdentityNumber.nullable().optional(),
  taxCode: zHrTaxCode.nullable().optional(),
  bankAccount: zHrAccountNumber.nullable().optional(),
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorUpdate = z.input<typeof zHrContractorUpdate>;

export const zHrContractorList = z.strictObject({
  legalEntityId: zId.optional(),
  status: z.enum(['active', 'ended', 'all']).default('active'),
  taxYear: z.number().int().min(HR_CONTRACTOR_TAX_YEAR_MIN).max(HR_CONTRACTOR_TAX_YEAR_MAX).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrContractorList = z.input<typeof zHrContractorList>;

export const zHrContractorRef = z.strictObject({
  contractorId: zId,
});
export type HrContractorRef = z.infer<typeof zHrContractorRef>;

export const zHrContractorEnd = z.strictObject({
  contractorId: zId,
  endedOn: zLocalDate,
});
export type HrContractorEnd = z.infer<typeof zHrContractorEnd>;

export const zHrContractorCommitmentSave = z.strictObject({
  contractorId: zId,
  taxYear: z.number().int().min(HR_CONTRACTOR_TAX_YEAR_MIN).max(HR_CONTRACTOR_TAX_YEAR_MAX),
  signedOn: zLocalDate,
  estimatedAnnualIncomeBelowThreshold: z.boolean().default(true),
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorCommitmentSave = z.input<typeof zHrContractorCommitmentSave>;

export const zHrContractorCommitmentRevoke = z.strictObject({
  commitmentId: zId,
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorCommitmentRevoke = z.input<typeof zHrContractorCommitmentRevoke>;

export const zHrContractorCommitmentView = z.strictObject({
  id: zId,
  contractorId: zId,
  taxYear: z.number().int(),
  commitmentCode: z.literal(HR_CONTRACTOR_COMMITMENT_CODE),
  signedOn: zLocalDate,
  estimatedAnnualIncomeBelowThreshold: z.boolean(),
  status: z.enum(HR_CONTRACTOR_COMMITMENT_STATUSES),
  revokedAt: z.string().nullable(),
  notes: z.string().nullable(),
  createdAt: z.string(),
});
export type HrContractorCommitmentView = z.infer<typeof zHrContractorCommitmentView>;

export const zHrContractorSummary = z.strictObject({
  id: zId,
  legalEntityId: zId,
  displayName: z.string(),
  residencyStatus: z.enum(HR_CONTRACTOR_RESIDENCY_STATUSES),
  serviceCategory: z.string().nullable(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  bankCode: z.string().nullable(),
  bankAccountMasked: z.string().nullable(),
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasBankAccount: z.boolean(),
  status: z.enum(HR_CONTRACTOR_STATUSES),
  endedOn: zLocalDate.nullable(),
  erased: z.boolean(),
  erasedAt: z.string().nullable(),
  notes: z.string().nullable(),
  activeCommitmentYears: z.array(z.number().int()),
  latestPayoutDate: zLocalDate.nullable(),
  retentionUntil: zLocalDate.nullable(),
  createdAt: z.string(),
});
export type HrContractorSummary = z.infer<typeof zHrContractorSummary>;

export const zHrContractorDetail = zHrContractorSummary.extend({
  nationalId: z.string().nullable(),
  taxCode: z.string().nullable(),
  bankAccount: z.string().nullable(),
  commitments: z.array(zHrContractorCommitmentView),
});
export type HrContractorDetail = z.infer<typeof zHrContractorDetail>;

export const zHrContractorWriteResult = z.strictObject({
  contractorId: zId,
});
export type HrContractorWriteResult = z.infer<typeof zHrContractorWriteResult>;

export const zHrContractorCommitmentResult = z.strictObject({
  contractorId: zId,
  commitmentId: zId,
});
export type HrContractorCommitmentResult = z.infer<typeof zHrContractorCommitmentResult>;

export const zHrContractorEraseResult = z.strictObject({
  contractorId: zId,
  shreddedKeys: z.number().int().min(0),
  commitmentsScrubbed: z.number().int().min(0),
  payoutsScrubbed: z.number().int().min(0),
  retentionEnded: zLocalDate,
});
export type HrContractorEraseResult = z.infer<typeof zHrContractorEraseResult>;
