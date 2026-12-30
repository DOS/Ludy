// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 39-4b (#13900):
// 1. Clearly labeled DRAFT (BAN NHAP) HTKK XML suite for 01/CNKD (household) and 03/TNDN (corporate CIT).
//    05/QTT-TNCN HTKK XML is explicitly OUT OF SCOPE (gated on #2535 accountant sign-off and #2536 XSD clearance).
// 2. Read-only eTax email receipt match preview reusing gnt-receipt-parser.ts while strictly preserving
//    #8257 upload-only tax_filing_receipt enforcement and ADR-0036 O3 (zero GDT credentials/CAPTCHA).
import { z } from 'zod';
import { zFinanceCitEstimateInput } from './finance-cit-estimate.ts';
import { zTaxFilingReturnKind } from './finance-month-end.ts';
import { zHouseholdCnkdGet } from './household.ts';
import { zId } from './schemas.ts';

export const HTKK_DRAFT_SUPPORTED_FORMS = ['01/CNKD', '03/TNDN'] as const;
export const zHtkkDraftSupportedForm = z.enum(HTKK_DRAFT_SUPPORTED_FORMS);
export type HtkkDraftSupportedForm = z.infer<typeof zHtkkDraftSupportedForm>;

export const HTKK_DRAFT_EXCLUDED_FORMS = [
  {
    form: '05/QTT-TNCN',
    gatedOn: ['#2535', '#2536'],
    reason: 'Out of scope pending accountant sign-off (#2535) and official HTKK XSD clearance (#2536).',
  },
] as const;

export const HTKK_DRAFT_BANNER_VI =
  'BAN NHAP - CHUA NOP CO QUAN THUE. Khong nop truc tiep len cong thue/eTax; can ke toan ra soat va ky so.';

export const HTKK_DRAFT_STATUSES = ['draft', 'no_data', 'blocked'] as const;
export const zHtkkDraftStatus = z.enum(HTKK_DRAFT_STATUSES);
export type HtkkDraftStatus = z.infer<typeof zHtkkDraftStatus>;

export const HTKK_DRAFT_BLOCK_REASONS = [
  'tax_code_required',
  'taxpayer_name_required',
  'unassigned_revenue',
  'pit_held',
  'deduction_trade_required',
  'ytd_incomplete',
  'incentive_unconfirmed',
  'full_year_required',
  'non_calendar_fiscal_year',
  'amount_overflow',
  'out_of_scope_form',
] as const;
export const zHtkkDraftBlockReason = z.enum(HTKK_DRAFT_BLOCK_REASONS);
export type HtkkDraftBlockReason = z.infer<typeof zHtkkDraftBlockReason>;

const zWholeDongInput = z.string().trim().regex(/^\d{1,14}$/, 'whole non-negative dong (max 14 digits)');
const zTaxFilingPeriodContract = z.string().regex(/^(20[0-9]{2}|2100)(-(0[1-9]|1[0-2]|Q[1-4]))?$/);
const zNonNegativeDecimalInput = z.string().trim().regex(/^\d{1,16}(?:\.\d{1,2})?$/, 'non-negative decimal amount');
const zIsoDateContract = z.string().regex(/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/);

export const zHtkkDraftCnkdAsk = zHouseholdCnkdGet;
export type HtkkDraftCnkdAsk = z.infer<typeof zHtkkDraftCnkdAsk>;

export const zHtkkDraftCit03Ask = zFinanceCitEstimateInput.extend({
  nonDeductibleExpenses: zWholeDongInput.optional(),
  otherAdjustmentsIncrease: zWholeDongInput.optional(),
  adjustmentsDecrease: zWholeDongInput.optional(),
  exemptIncome: zWholeDongInput.optional(),
  lossCarryForward: zWholeDongInput.optional(),
  scienceTechFund: zWholeDongInput.optional(),
  citExemptionReduction: zWholeDongInput.optional(),
  incentiveHumanConfirmed: z.boolean().optional(),
  provisionalCitPaid: zWholeDongInput.optional(),
});
export type HtkkDraftCit03Ask = z.infer<typeof zHtkkDraftCit03Ask>;

export const zHtkkDraftExcludedForm = z.object({
  form: z.string(),
  gatedOn: z.array(z.string()),
  reason: z.string(),
});

export const zHtkkDraftForm01TndnMemo = z.object({
  rowCount: z.number().int().nonnegative(),
  totalAmount: z.string(),
  missingSellerInfoCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type HtkkDraftForm01TndnMemo = z.infer<typeof zHtkkDraftForm01TndnMemo>;

export const zHtkkDraftXmlOut = z.object({
  formCode: zHtkkDraftSupportedForm,
  status: zHtkkDraftStatus,
  hasData: z.boolean(),
  draftBanner: z.string(),
  humanReviewRequired: z.literal(true),
  autoSigned: z.literal(false),
  autoFiled: z.literal(false),
  periodLabel: z.string(),
  fiscalYear: z.number().int(),
  taxCode: z.string().nullable(),
  taxpayerName: z.string().nullable(),
  fileName: z.string().nullable(),
  contentType: z.literal('application/xml; charset=utf-8'),
  xmlContent: z.string().nullable(),
  xmlSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  byteSize: z.number().int().nonnegative(),
  taxPayableAmount: z.string().nullable(),
  blockReason: zHtkkDraftBlockReason.nullable(),
  warnings: z.array(z.string()),
  outOfScopeForms: z.array(zHtkkDraftExcludedForm),
  indicators: z.record(z.string(), z.string()),
  form01TndnMemo: zHtkkDraftForm01TndnMemo.nullable(),
});
export type HtkkDraftXmlOut = z.infer<typeof zHtkkDraftXmlOut>;

// Read-only eTax email receipt match preview (#13900).
// Never modifies TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES (#8257 upload-only).
export const ETAX_RECEIPT_MATCH_STATUSES = [
  'matched',
  'partial_match',
  'unmatched',
  'rejected_notice',
  'duplicate',
  'no_data',
] as const;
export const zEtaxReceiptMatchStatus = z.enum(ETAX_RECEIPT_MATCH_STATUSES);
export type EtaxReceiptMatchStatus = z.infer<typeof zEtaxReceiptMatchStatus>;

export const ETAX_NOTICE_KINDS = [
  'tb01_received',
  'ac_accepted',
  'rejected',
  'gnt_payment',
  'unknown',
] as const;
export const zEtaxNoticeKind = z.enum(ETAX_NOTICE_KINDS);
export type EtaxNoticeKind = z.infer<typeof zEtaxNoticeKind>;

export const ETAX_MATCH_CHECK_VALUES = ['match', 'mismatch', 'missing', 'not_applicable'] as const;
export const zEtaxMatchCheckValue = z.enum(ETAX_MATCH_CHECK_VALUES);
export type EtaxMatchCheckValue = z.infer<typeof zEtaxMatchCheckValue>;

export const zEtaxReceiptMatchPreviewAsk = z.object({
  legalEntityId: zId.optional(),
  rawText: z.string().max(128_000),
  subject: z.string().max(500).optional(),
  filename: z.string().max(255).optional(),
  format: z.enum(['auto', 'xml', 'text']).default('auto'),
  expectedPeriod: zTaxFilingPeriodContract.optional(),
  expectedReturnKind: zTaxFilingReturnKind.optional(),
  expectedAmount: zNonNegativeDecimalInput.optional(),
});
export type EtaxReceiptMatchPreviewAsk = z.infer<typeof zEtaxReceiptMatchPreviewAsk>;

export const zEtaxReceiptMatchPreviewOut = z.object({
  legalEntityId: zId,
  matchStatus: zEtaxReceiptMatchStatus,
  noticeKind: zEtaxNoticeKind,
  xxeBlocked: z.boolean(),
  manualUploadRequired: z.literal(true),
  allowedFileSources: z.array(z.literal('upload')),
  checks: z.object({
    taxCode: zEtaxMatchCheckValue,
    period: zEtaxMatchCheckValue,
    returnKind: zEtaxMatchCheckValue,
    amount: zEtaxMatchCheckValue,
    duplicate: z.enum(['none', 'duplicate', 'not_applicable']),
  }),
  expectedTaxCode: z.string().nullable(),
  parsedTaxCode: z.string().nullable(),
  expectedPeriod: z.string().nullable(),
  parsedPeriod: z.string().nullable(),
  expectedReturnKind: zTaxFilingReturnKind.nullable(),
  parsedReturnKind: zTaxFilingReturnKind.nullable(),
  expectedAmount: z.string().nullable(),
  parsedAmount: z.string().nullable(),
  parsedCurrency: z.string().nullable(),
  amountDelta: z.string().nullable(),
  receiptNumber: z.string().nullable(),
  paymentDate: zIsoDateContract.nullable(),
  subcode: z.string().nullable(),
  taxType: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
  existingReceiptIds: z.array(zId),
  warnings: z.array(z.string().max(500)).max(60),
});
export type EtaxReceiptMatchPreviewOut = z.infer<typeof zEtaxReceiptMatchPreviewOut>;
