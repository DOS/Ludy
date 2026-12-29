// SPDX-License-Identifier: AGPL-3.0-only
// Contracts for VNACCS customs declaration parsing, TK 33312 import VAT tie-out,
// 01/GTGT [23a]/[24a] auto-defaults, and staged draft journal proposals (Refs #13836).
import { z } from 'zod';
import { isCalendarDate, zId, zVatPeriod } from './schemas.ts';

// Kept under /api/rpc/* 1 MiB JSON bodyLimit after 4/3 base64 encoding (~956 KB envelope).
export const CUSTOMS_MAX_FILE_BYTES = 700 * 1024;
export const CUSTOMS_MAX_DECLARATIONS = 500;
export const CUSTOMS_MAX_HS_LINES = 500;
export const CUSTOMS_MAX_GNT_RECEIPTS = 500;

export const CUSTOMS_DIRECTIONS = ['import', 'export'] as const;
export type CustomsDirection = (typeof CUSTOMS_DIRECTIONS)[number];
export const zCustomsDirection = z.enum(CUSTOMS_DIRECTIONS);

export const CUSTOMS_SOURCE_FORMATS = ['xml', 'xlsx', 'csv', 'structured'] as const;
export type CustomsSourceFormat = (typeof CUSTOMS_SOURCE_FORMATS)[number];
export const zCustomsSourceFormat = z.enum(CUSTOMS_SOURCE_FORMATS);

export const CUSTOMS_TAX_KINDS = [
  'import_vat',
  'import_duty',
  'sct',
  'env_tax',
  'domestic_vat',
  'other',
] as const;
export type CustomsTaxKind = (typeof CUSTOMS_TAX_KINDS)[number];
export const zCustomsTaxKind = z.enum(CUSTOMS_TAX_KINDS);

export const CUSTOMS_CT24A_BASES = ['gnt_verified_min', 'declarations_only', 'none'] as const;
export type CustomsCt24aBasis = (typeof CUSTOMS_CT24A_BASES)[number];
export const zCustomsCt24aBasis = z.enum(CUSTOMS_CT24A_BASES);

export const CUSTOMS_TIEOUT_STATUSES = ['no_data', 'matched', 'mismatch', 'incomplete'] as const;
export type CustomsTieOutStatus = (typeof CUSTOMS_TIEOUT_STATUSES)[number];
export const zCustomsTieOutStatus = z.enum(CUSTOMS_TIEOUT_STATUSES);

export const CUSTOMS_ROW_STATUSES = ['pass', 'warn', 'fail', 'missing_source'] as const;
export type CustomsRowStatus = (typeof CUSTOMS_ROW_STATUSES)[number];

export const CUSTOMS_DRAFT_KINDS = ['import_vat_accrual', 'import_duty_accrual', 'import_vat_payment'] as const;
export type CustomsDraftKind = (typeof CUSTOMS_DRAFT_KINDS)[number];
export const zCustomsDraftKind = z.enum(CUSTOMS_DRAFT_KINDS);

const NON_NEGATIVE_DECIMAL_RE = /^(?:0|[1-9]\d*)(?:\.\d{1,10})?$/;
const POSITIVE_DECIMAL_RE = /^(?:0\.0*[1-9]\d*|[1-9]\d*(?:\.\d{1,10})?)$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TAX_CODE_RE = /^(?:\d{10}(?:-\d{3})?|\d{12})$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const VNACCS_12_DIGIT_RE = /^\d{12}$/;

/**
 * Normalizes a VNACCS declaration number for duplicate detection:
 * for 12-digit numbers, the 12th digit is the amendment counter, so dedupe
 * operates on the 11-digit base number to prevent counting original + amended twice.
 */
export function canonicalVnaccsDeclarationKey(declarationNo: string): string {
  const trimmed = declarationNo.trim();
  return VNACCS_12_DIGIT_RE.test(trimmed) ? trimmed.slice(0, 11) : trimmed;
}

export const zCustomsNonNegativeMoney = z
  .string()
  .trim()
  .refine((s) => s.length <= 40 && NON_NEGATIVE_DECIMAL_RE.test(s), 'Amount must be a non-negative decimal string');
export const zCustomsPositiveDecimal = z
  .string()
  .trim()
  .refine((s) => s.length <= 40 && POSITIVE_DECIMAL_RE.test(s), 'Value must be a positive decimal string');
export const zCustomsIsoDate = z
  .string()
  .trim()
  .refine((s) => s.length === 10 && ISO_DATE_RE.test(s), 'Date must be YYYY-MM-DD')
  .refine(isCalendarDate, 'Date must be a valid calendar date');
export const zCustomsTaxCode = z
  .string()
  .trim()
  .refine((s) => s.length <= 14 && TAX_CODE_RE.test(s), 'Invalid Vietnamese tax code');
export const zCustomsCurrency = z
  .string()
  .trim()
  .refine((s) => s.length === 3 && CURRENCY_RE.test(s), 'Currency must be a 3-letter ISO-4217 code');

export const zCustomsHsLine = z.object({
  lineNo: z.number().int().positive().max(CUSTOMS_MAX_HS_LINES),
  hsCode: z.string().trim().min(4).max(16),
  description: z.string().max(500),
  quantity: zCustomsNonNegativeMoney.optional(),
  unit: z.string().max(40).optional(),
  originCountry: z.string().max(64).optional(),
  cifForeign: zCustomsNonNegativeMoney.optional(),
  cifVnd: zCustomsNonNegativeMoney,
  importDutyRatePct: zCustomsNonNegativeMoney.optional(),
  importDutyVnd: zCustomsNonNegativeMoney,
  sctRatePct: zCustomsNonNegativeMoney.optional(),
  sctVnd: zCustomsNonNegativeMoney,
  envTaxVnd: zCustomsNonNegativeMoney,
  vatRatePct: zCustomsNonNegativeMoney.optional(),
  importVatVnd: zCustomsNonNegativeMoney,
});
export type CustomsHsLine = z.infer<typeof zCustomsHsLine>;

export const zVnaccsDeclaration = z.object({
  id: z.string().trim().min(1).max(120),
  orgId: z.string().trim().min(1).max(120),
  legalEntityId: z.string().trim().min(1).max(120).optional(),
  period: zVatPeriod,
  declarationNo: z.string().trim().min(1).max(60),
  declarationTypeCode: z.string().trim().max(16).optional(),
  direction: zCustomsDirection,
  clearanceDate: zCustomsIsoDate,
  registrationDate: zCustomsIsoDate.optional(),
  importerTaxCode: zCustomsTaxCode.optional(),
  supplierName: z.string().max(300).optional(),
  customsOfficeCode: z.string().max(32).optional(),
  currencyCode: zCustomsCurrency,
  customsExchangeRate: zCustomsPositiveDecimal,
  cifForeign: zCustomsNonNegativeMoney,
  cifVnd: zCustomsNonNegativeMoney,
  importDutyVnd: zCustomsNonNegativeMoney,
  sctVnd: zCustomsNonNegativeMoney,
  envTaxVnd: zCustomsNonNegativeMoney,
  importVatVnd: zCustomsNonNegativeMoney,
  totalTaxesVnd: zCustomsNonNegativeMoney,
  hsLines: z.array(zCustomsHsLine).max(CUSTOMS_MAX_HS_LINES),
  sourceFormat: zCustomsSourceFormat,
  filename: z.string().max(260).optional(),
  warnings: z.array(z.string().max(500)).default([]),
});
export type VnaccsDeclaration = z.infer<typeof zVnaccsDeclaration>;

export const zCustomsGntReceipt = z.object({
  id: z.string().trim().min(1).max(120),
  orgId: z.string().trim().min(1).max(120),
  legalEntityId: z.string().trim().min(1).max(120).optional(),
  period: zVatPeriod,
  receiptNo: z.string().trim().min(1).max(80),
  paymentDate: zCustomsIsoDate,
  taxType: z.enum(['VAT', 'PIT', 'CIT', 'OTHER']).default('VAT'),
  budgetSubCode: z.string().trim().max(20).optional(),
  amount: zCustomsNonNegativeMoney,
  declarationNo: z.string().trim().max(60).optional(),
  customsTaxKind: zCustomsTaxKind.optional(),
});
export type CustomsGntReceipt = z.infer<typeof zCustomsGntReceipt>;

export const zCustomsStructuredHsLineInput = z.object({
  lineNo: z.number().int().positive().max(CUSTOMS_MAX_HS_LINES).optional(),
  hsCode: z.string().max(24).optional(),
  description: z.string().max(500).optional(),
  quantity: z.string().max(40).optional(),
  unit: z.string().max(40).optional(),
  originCountry: z.string().max(64).optional(),
  cifForeign: z.string().max(40).optional(),
  cifVnd: z.string().max(40).optional(),
  importDutyRatePct: z.string().max(20).optional(),
  importDutyVnd: z.string().max(40).optional(),
  sctRatePct: z.string().max(20).optional(),
  sctVnd: z.string().max(40).optional(),
  envTaxVnd: z.string().max(40).optional(),
  vatRatePct: z.string().max(20).optional(),
  importVatVnd: z.string().max(40).optional(),
});

export const zCustomsStructuredDeclarationInput = z.object({
  declarationNo: z.string().max(80).optional(),
  direction: z.string().max(40).optional(),
  clearanceDate: z.string().max(40).optional(),
  registrationDate: z.string().max(40).optional(),
  importerTaxCode: z.string().max(32).optional(),
  supplierName: z.string().max(300).optional(),
  customsOfficeCode: z.string().max(32).optional(),
  currencyCode: z.string().max(12).optional(),
  customsExchangeRate: z.string().max(40).optional(),
  cifForeign: z.string().max(40).optional(),
  cifVnd: z.string().max(40).optional(),
  importDutyVnd: z.string().max(40).optional(),
  sctVnd: z.string().max(40).optional(),
  envTaxVnd: z.string().max(40).optional(),
  importVatVnd: z.string().max(40).optional(),
  hsLines: z.array(zCustomsStructuredHsLineInput).max(CUSTOMS_MAX_HS_LINES).optional(),
});

export const zCustomsParseTotals = z.object({
  declarationCount: z.number().int().nonnegative(),
  importCount: z.number().int().nonnegative(),
  exportCount: z.number().int().nonnegative(),
  cifVnd: zCustomsNonNegativeMoney,
  importDutyVnd: zCustomsNonNegativeMoney,
  sctVnd: zCustomsNonNegativeMoney,
  envTaxVnd: zCustomsNonNegativeMoney,
  importVatVnd: zCustomsNonNegativeMoney,
  totalTaxesVnd: zCustomsNonNegativeMoney,
});
export type CustomsParseTotals = z.infer<typeof zCustomsParseTotals>;

// Maximum base64 length for 700 KiB binary file (4/3 * 716,800 rounded up = 955,736 chars),
// fitting safely inside /api/rpc/* 1 MiB bodyLimit.
const MAX_BASE64_CHARS = 960_000;

export const zCustomsParseAsk = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  outOfPeriodPolicy: z.enum(['reject', 'skip']).default('reject'),
  numberLocale: z.enum(['auto', 'vi', 'en']).default('auto'),
  sheetName: z.string().max(120).optional(),
  sheetIndex: z.number().int().nonnegative().max(50).optional(),
  file: z
    .object({
      filename: z.string().trim().min(1).max(260),
      contentBase64: z.string().min(1).max(MAX_BASE64_CHARS),
      mimeType: z.string().max(160).optional(),
    })
    .optional(),
  declarations: z.array(zCustomsStructuredDeclarationInput).max(CUSTOMS_MAX_DECLARATIONS).optional(),
});
export type CustomsParseAsk = z.infer<typeof zCustomsParseAsk>;

export const zCustomsParseOut = z.object({
  period: zVatPeriod,
  legalEntityId: z.string(),
  declarations: z.array(zVnaccsDeclaration),
  skippedOutOfPeriodCount: z.number().int().nonnegative(),
  totals: zCustomsParseTotals,
  warnings: z.array(z.string()),
});
export type CustomsParseOut = z.infer<typeof zCustomsParseOut>;

export const zCustomsTieOutRow = z.object({
  key: z.string(),
  checkCode: z.string(),
  accountCode: z.string(),
  labelVi: z.string(),
  labelEn: z.string(),
  expectedAmount: z.string().optional(),
  actualAmount: z.string().optional(),
  differenceAmount: z.string().optional(),
  status: z.enum(CUSTOMS_ROW_STATUSES),
});
export type CustomsTieOutRow = z.infer<typeof zCustomsTieOutRow>;

export const zCustomsTieOutFinding = z.object({
  id: z.string(),
  pair: z.enum(['customs_vs_gnt', 'customs_vs_tb', 'gnt_vs_tb', 'customs_vs_htkk', 'missing_source']),
  checkCode: z.string(),
  ruleCode: z.string(),
  severity: z.enum(['high', 'medium', 'low']),
  status: z.enum(['flagged', 'missing_source']),
  missingSourceType: z.enum(['customs_declarations', 'gnt_nsnn_receipts', 'trial_balance']).optional(),
  accountCode: z.string().optional(),
  titleVi: z.string(),
  titleEn: z.string(),
  descriptionVi: z.string(),
  descriptionEn: z.string(),
  expectedAmount: z.string().optional(),
  actualAmount: z.string().optional(),
  differenceAmount: z.string().optional(),
});
export type CustomsTieOutFinding = z.infer<typeof zCustomsTieOutFinding>;

export const zCustomsVat01Summary = z.object({
  ct23aComputed: zCustomsNonNegativeMoney,
  ct24aComputed: zCustomsNonNegativeMoney,
  ct24aBasis: zCustomsCt24aBasis,
  htkkCt23a: zCustomsNonNegativeMoney.optional(),
  htkkCt24a: zCustomsNonNegativeMoney.optional(),
  ct23aVariance: z.string().optional(),
  ct24aVariance: z.string().optional(),
});
export type CustomsVat01Summary = z.infer<typeof zCustomsVat01Summary>;

export const zCustomsTieOutTotals = z.object({
  importDeclarationCount: z.number().int().nonnegative(),
  excludedExportCount: z.number().int().nonnegative(),
  excludedDomesticGntCount: z.number().int().nonnegative(),
  vnaccsCifVnd: zCustomsNonNegativeMoney,
  vnaccsImportDutyVnd: zCustomsNonNegativeMoney,
  vnaccsSctVnd: zCustomsNonNegativeMoney,
  vnaccsEnvTaxVnd: zCustomsNonNegativeMoney,
  vnaccsImportVatVnd: zCustomsNonNegativeMoney,
  gntImportVatPaidVnd: zCustomsNonNegativeMoney,
  gntImportDutyPaidVnd: zCustomsNonNegativeMoney,
  gntSctPaidVnd: zCustomsNonNegativeMoney,
  gntEnvTaxPaidVnd: zCustomsNonNegativeMoney,
  tb33312PeriodCredit: z.string(),
  tb33312PeriodDebit: z.string(),
  tb33312ClosingNet: z.string(),
  tb1331PeriodDebit: z.string(),
  tb3333PeriodCredit: z.string(),
  tb3332PeriodCredit: z.string(),
  tb33381PeriodCredit: z.string(),
});
export type CustomsTieOutTotals = z.infer<typeof zCustomsTieOutTotals>;

export const zCustomsDraftVoucherPreview = z.object({
  kind: zCustomsDraftKind,
  date: zCustomsIsoDate,
  description: z.string(),
  total: zCustomsPositiveDecimal,
  lines: z.array(
    z.object({
      account: z.string(),
      debit: zCustomsNonNegativeMoney,
      credit: zCustomsNonNegativeMoney,
      memo: z.string().optional(),
    }),
  ),
});
export type CustomsDraftVoucherPreview = z.infer<typeof zCustomsDraftVoucherPreview>;

export const zCustomsReconcileAsk = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  declarations: z.array(zVnaccsDeclaration).max(CUSTOMS_MAX_DECLARATIONS).default([]),
  gntReceipts: z.array(zCustomsGntReceipt).max(CUSTOMS_MAX_GNT_RECEIPTS).optional(),
  htkkCt23a: zCustomsNonNegativeMoney.optional(),
  htkkCt24a: zCustomsNonNegativeMoney.optional(),
  toleranceVnd: zCustomsNonNegativeMoney.optional(),
});
export type CustomsReconcileAsk = z.infer<typeof zCustomsReconcileAsk>;

export const zCustomsReconcileOut = z.object({
  period: zVatPeriod,
  legalEntityId: z.string(),
  regime: z.string(),
  hasData: z.boolean(),
  status: zCustomsTieOutStatus,
  passed: z.boolean(),
  hasMissingSource: z.boolean(),
  sourcesPresent: z.object({
    declarations: z.boolean(),
    gntReceipts: z.boolean(),
    trialBalance: z.boolean(),
    htkkReturn: z.boolean(),
  }),
  counts: z.object({
    high: z.number().int().nonnegative(),
    medium: z.number().int().nonnegative(),
    low: z.number().int().nonnegative(),
    missingSource: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  rows: z.array(zCustomsTieOutRow),
  vat01GtgtSummary: zCustomsVat01Summary,
  totals: zCustomsTieOutTotals,
  findings: z.array(zCustomsTieOutFinding),
  draftVouchers: z.array(zCustomsDraftVoucherPreview),
});
export type CustomsReconcileOut = z.infer<typeof zCustomsReconcileOut>;

export const zCustomsStageProposalAsk = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  draftKind: zCustomsDraftKind,
  entryDate: zCustomsIsoDate,
  declarations: z.array(zVnaccsDeclaration).min(1).max(CUSTOMS_MAX_DECLARATIONS),
  gntReceipts: z.array(zCustomsGntReceipt).max(CUSTOMS_MAX_GNT_RECEIPTS).optional(),
  bankAccountCode: z.string().trim().regex(/^\d{3,10}$/).optional(),
  inventoryAccountCode: z.string().trim().regex(/^\d{3,10}$/).optional(),
});
export type CustomsStageProposalAsk = z.infer<typeof zCustomsStageProposalAsk>;

export const zCustomsStageProposalOut = z.object({
  proposalId: z.string(),
  draftKind: zCustomsDraftKind,
  total: zCustomsPositiveDecimal,
  entryDate: zCustomsIsoDate,
  description: z.string(),
  status: z.literal('pending'),
});
export type CustomsStageProposalOut = z.infer<typeof zCustomsStageProposalOut>;

export const zCustomsXmlPreviewAsk = z.object({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  declarations: z.array(zVnaccsDeclaration).max(CUSTOMS_MAX_DECLARATIONS).default([]),
  gntReceipts: z.array(zCustomsGntReceipt).max(CUSTOMS_MAX_GNT_RECEIPTS).optional(),
  importedGoodsValue: zCustomsNonNegativeMoney.optional(),
  importedGoodsVat: zCustomsNonNegativeMoney.optional(),
  // 'add': purchase invoices are domestic-only so add [23a]/[24a] to [23]/[24].
  // 'included': purchase invoices already include imports so floor [23] >= [23a], [24] >= [24a].
  // When omitted and foreign/import purchase documents exist in the period, the query fails closed with 422.
  customsMode: z.enum(['add', 'included']).optional(),
  carriedForward: zCustomsNonNegativeMoney.optional(),
  deductInput: z.boolean().optional(),
  deductSuggested: z.boolean().optional(),
});
export type CustomsXmlPreviewAsk = z.infer<typeof zCustomsXmlPreviewAsk>;

export const zCustomsXmlPreviewOut = z.object({
  period: zVatPeriod,
  legalEntityId: z.string(),
  filename: z.string(),
  xml: z.string(),
  ct23a: zCustomsNonNegativeMoney,
  ct24a: zCustomsNonNegativeMoney,
  ct23aSource: z.enum(['customs', 'edited', 'none']),
  ct24aSource: z.enum(['customs', 'edited', 'none']),
  ct24aBasis: zCustomsCt24aBasis,
  carryForwardSource: z.enum(['previous', 'edited', 'none']),
  documentCount: z.number().int().nonnegative(),
});
export type CustomsXmlPreviewOut = z.infer<typeof zCustomsXmlPreviewOut>;
