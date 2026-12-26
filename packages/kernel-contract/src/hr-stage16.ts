// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-1, #7406): CTV/freelancer/seasonal contractor directory, SubjectVault PII sealing,
// 08/CK-TNCN annual tax exemption commitments, and 10-year retention PDPL erasure.
import { z } from 'zod';
import {
  HR_ERASED_NAME,
  HR_PAY_FUNCTIONS,
  HR_RETENTION_YEARS,
  zHrAccountNumber,
  zHrIdentityNumber,
  zHrTaxCode,
} from './hr.ts';
import { zHrMonth } from './hr-payroll.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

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

// ---------------------------------------------------------------------------
// Stage 16 (S16-2, #7407): Contractor payouts, PIT withholding, VietQR & ledger posting
// ---------------------------------------------------------------------------

export const HR_CONTRACTOR_PAYOUT_STATUSES = ['draft', 'approved', 'paid', 'void'] as const;
export type HrContractorPayoutStatus = (typeof HR_CONTRACTOR_PAYOUT_STATUSES)[number];

export const HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS = ['bank', 'cash'] as const;
export type HrContractorPayoutPaymentMethod = (typeof HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS)[number];

export const HR_CONTRACTOR_PAYOUT_PIT_THRESHOLD = '2000000' as const;
export const HR_CONTRACTOR_PIT_RATE_ZERO = '0.0000' as const;
export const HR_CONTRACTOR_PIT_RATE_RESIDENT = '0.1000' as const;
export const HR_CONTRACTOR_PIT_RATE_NON_RESIDENT = '0.2000' as const;

export const HR_CONTRACTOR_POSTING_PAYABLES = ['3388', '1121', '1111'] as const;
export type HrContractorPostingPayable = (typeof HR_CONTRACTOR_POSTING_PAYABLES)[number];

export const HR_CONTRACTOR_POSTING_REGIMES = [
  'tt133',
  'tt99',
  'us_gaap',
  'uk_gaap',
  'ifrs_sme',
] as const;
export type HrContractorPostingRegime = (typeof HR_CONTRACTOR_POSTING_REGIMES)[number];

export const HR_GLOBAL_CONTRACTOR_WITHHOLDING_MODES = ['none', 'flat', 'pct_of_gross'] as const;
export type HrGlobalContractorWithholdingMode =
  (typeof HR_GLOBAL_CONTRACTOR_WITHHOLDING_MODES)[number];

export const HR_CONTRACTOR_VIETQR_STATUSES = [
  'ready',
  'missing_account',
  'missing_bank',
  'unsupported_bank_bin',
  'invalid_account_format',
] as const;
export type HrContractorVietQrStatus = (typeof HR_CONTRACTOR_VIETQR_STATUSES)[number];

export const HR_CONTRACTOR_POSTING_REGULATORY_NOTE =
  'Non-authoritative accounting map pending formal Circular 133/2016 and Circular 99/2025 confirmation (#2535). Human approval in Inbox is required before posting to the general ledger.';

const zContractorGrossAmount = z
  .string()
  .trim()
  .regex(/^(?:0\.\d{1,4}|[1-9]\d{0,14}(?:\.\d{1,4})?)$/, 'positive decimal amount')
  .refine((v) => /[1-9]/.test(v), 'positive decimal amount');
const zContractorNonNegativeMoney = z
  .string()
  .trim()
  .regex(/^\d{1,14}(?:\.\d{1,4})?$/, 'non-negative decimal amount');
const zContractorRatePct = z
  .string()
  .trim()
  .regex(/^(?:100(?:\.0{1,4})?|\d{1,2}(?:\.\d{1,4})?)$/, 'percentage between 0 and 100');
const zContractorPayoutDescription = z.string().trim().min(1).max(300).refine(noNul, 'no NUL character');

export const zHrContractorPayoutCreate = z.strictObject({
  contractorId: zId,
  payoutDate: zLocalDate,
  description: zContractorPayoutDescription,
  costFunction: z.enum(HR_PAY_FUNCTIONS).default('admin'),
  grossAmount: zContractorGrossAmount,
  paymentMethod: z.enum(HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS).default('bank'),
  withholdingMode: z.enum(HR_GLOBAL_CONTRACTOR_WITHHOLDING_MODES).optional(),
  withholdingFlatAmount: zContractorNonNegativeMoney.nullable().optional(),
  withholdingRatePct: zContractorRatePct.nullable().optional(),
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorPayoutCreate = z.input<typeof zHrContractorPayoutCreate>;

export const zHrContractorPayoutRef = z.strictObject({
  payoutId: zId,
});
export type HrContractorPayoutRef = z.infer<typeof zHrContractorPayoutRef>;

export const zHrContractorPayoutMarkPaid = z.strictObject({
  payoutId: zId,
  paidOn: zLocalDate,
  paymentMethod: z.enum(HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS).optional(),
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorPayoutMarkPaid = z.input<typeof zHrContractorPayoutMarkPaid>;

export const zHrContractorPayoutVoid = z.strictObject({
  payoutId: zId,
  notes: zContractorNotes.nullable().optional(),
});
export type HrContractorPayoutVoid = z.input<typeof zHrContractorPayoutVoid>;

export const zHrContractorPayoutList = z.strictObject({
  legalEntityId: zId.optional(),
  contractorId: zId.optional(),
  payoutMonth: zHrMonth.optional(),
  status: z.enum(['draft', 'approved', 'paid', 'void', 'all']).default('all'),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrContractorPayoutList = z.input<typeof zHrContractorPayoutList>;

export const zHrContractorPayoutStatuses = z.strictObject({
  payoutIds: z.array(zId).min(1).max(100),
});
export type HrContractorPayoutStatuses = z.input<typeof zHrContractorPayoutStatuses>;

export const zHrContractorPayoutStatusItem = z.strictObject({
  payoutId: zId,
  status: z.enum(HR_CONTRACTOR_PAYOUT_STATUSES),
});
export type HrContractorPayoutStatusItem = z.infer<typeof zHrContractorPayoutStatusItem>;

export const zHrContractorPayoutSummary = z.strictObject({
  id: zId,
  legalEntityId: zId,
  contractorId: zId,
  contractorName: z.string(),
  contractorResidencyStatus: z.enum(HR_CONTRACTOR_RESIDENCY_STATUSES),
  contractorBankCode: z.string().nullable(),
  contractorBankAccountMasked: z.string().nullable(),
  contractorHasBankAccount: z.boolean(),
  contractorHasTaxCode: z.boolean(),
  contractorErased: z.boolean(),
  payoutMonth: zHrMonth,
  payoutDate: zLocalDate,
  description: z.string(),
  costFunction: z.enum(HR_PAY_FUNCTIONS),
  grossAmount: z.string(),
  pitRate: z.string(),
  pitAmount: z.string(),
  netAmount: z.string(),
  exemptionCommitmentId: zId.nullable(),
  splitPaymentWarning: z.boolean(),
  status: z.enum(HR_CONTRACTOR_PAYOUT_STATUSES),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  approvedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  paidOn: zLocalDate.nullable(),
  paymentMethod: z.enum(HR_CONTRACTOR_PAYOUT_PAYMENT_METHODS),
  financeProposalId: zId.nullable(),
  financeProposalStatus: z.enum(['pending', 'approved', 'rejected', 'expired']).nullable(),
  notes: z.string().nullable(),
  createdAt: z.string(),
});
export type HrContractorPayoutSummary = z.infer<typeof zHrContractorPayoutSummary>;

export const zHrContractorPayoutWriteResult = z.strictObject({
  payoutId: zId,
  contractorId: zId,
  status: z.enum(HR_CONTRACTOR_PAYOUT_STATUSES),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  pitRate: z.string(),
  pitAmount: z.string(),
  netAmount: z.string(),
  exemptionCommitmentId: zId.nullable(),
  splitPaymentWarning: z.boolean(),
});
export type HrContractorPayoutWriteResult = z.infer<typeof zHrContractorPayoutWriteResult>;

export const zHrContractorVietQrResult = z.strictObject({
  payoutId: zId,
  contractorId: zId,
  displayName: z.string(),
  payoutMonth: zHrMonth,
  bankCode: z.string().nullable(),
  bankShortName: z.string().nullable(),
  napasBin: z.string().nullable(),
  maskedAccount: z.string().nullable(),
  accountNumber: z.string().nullable(),
  amount: z.string(),
  memo: z.string(),
  status: z.enum(HR_CONTRACTOR_VIETQR_STATUSES),
  qrPayload: z.string().nullable(),
});
export type HrContractorVietQrResult = z.infer<typeof zHrContractorVietQrResult>;

export const zHrContractorPostingSubmit = z.strictObject({
  legalEntityId: zId.optional(),
  payoutMonth: zHrMonth,
  payoutIds: z.array(zId).min(1).max(200).optional(),
  costFunction: z.enum(HR_PAY_FUNCTIONS).optional(),
  payableAccount: z.enum(HR_CONTRACTOR_POSTING_PAYABLES).default('3388'),
  postingDate: zLocalDate.optional(),
});
export type HrContractorPostingSubmit = z.input<typeof zHrContractorPostingSubmit>;

export const zHrContractorPostingLine = z.strictObject({
  account: z.string(),
  debit: z.string(),
  credit: z.string(),
});
export type HrContractorPostingLine = z.infer<typeof zHrContractorPostingLine>;

export const zHrContractorPostingResult = z.strictObject({
  proposalId: zId,
  legalEntityId: zId,
  payoutMonth: zHrMonth,
  postingDate: zLocalDate,
  regime: z.enum(HR_CONTRACTOR_POSTING_REGIMES),
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  payableAccount: z.string(),
  payoutCount: z.number().int().positive(),
  grossTotal: z.string(),
  pitTotal: z.string(),
  netTotal: z.string(),
  lines: z.array(zHrContractorPostingLine),
  regulatoryNote: z.string(),
});
export type HrContractorPostingResult = z.infer<typeof zHrContractorPostingResult>;
