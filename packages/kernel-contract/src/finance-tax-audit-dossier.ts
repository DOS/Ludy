// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 8B-1 (issue #11096) & Wave 17-3 (issue #12513):
// 1. Balance-sheet supporting-docs roll-forward across 7 tracked balance-sheet roles:
//    VN TT133/TT99 (TK 131/141/242/244/331/335/341) and Global US GAAP/UK GAAP/IFRS for SMEs
//    (1100/1130/1300/1350/2000/2100/2400-2500) (finance.tb_supporting.period).
// 2. Deterministic 5-folder Tax-Audit Dossier / Month-End Supporting Pack ZIP preview & audited R1 export
//    (finance.tax_audit_dossier.preview, finance.tax_audit_dossier.export) with INDEX.csv + MANIFEST.sha256.json.
// 3. Metered, strictly PII-free Ly readiness brief (finance.tax_dossier_readiness) with deterministic AI-off fallback.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { zMonth } from './journal-voucher.ts';
import { zBaseCurrency, zId } from './schemas.ts';

const zIsoDateContract = z.string().regex(/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/);
const zFiscalYearContract = z.string().regex(/^(20[0-9]{2}|2100)$/);
const zSha256Contract = z.string().regex(/^[0-9a-f]{64}$/);

export const TB_SUPPORTING_ACCOUNT_CODES = ['131', '141', '242', '244', '331', '335', '341'] as const;
export const zTbSupportingAccountCode = z.enum(TB_SUPPORTING_ACCOUNT_CODES);
export type TbSupportingAccountCodeContract = z.infer<typeof zTbSupportingAccountCode>;

export const TB_SUPPORTING_ACCOUNT_SIDE_VALUES = ['debit', 'credit'] as const;
export const zTbSupportingAccountSide = z.enum(TB_SUPPORTING_ACCOUNT_SIDE_VALUES);
export type TbSupportingAccountSideContract = z.infer<typeof zTbSupportingAccountSide>;

export const TB_SUPPORTING_BALANCE_CHANGE_VALUES = [
  'unchanged',
  'increased',
  'decreased',
  'settled_zero',
  'new_balance',
] as const;
export const zTbSupportingBalanceChange = z.enum(TB_SUPPORTING_BALANCE_CHANGE_VALUES);
export type TbSupportingBalanceChangeContract = z.infer<typeof zTbSupportingBalanceChange>;

export const TB_SUPPORTING_FOLDER_STATUS_VALUES = [
  'complete',
  'carried_forward',
  'needs_evidence',
  'needs_new_evidence',
  'partial_settlement_check',
  'settled',
  'no_balance',
] as const;
export const zTbSupportingFolderStatus = z.enum(TB_SUPPORTING_FOLDER_STATUS_VALUES);
export type TbSupportingFolderStatusContract = z.infer<typeof zTbSupportingFolderStatus>;

export const TB_SUPPORTING_EVIDENCE_SOURCE_VALUES = [
  'balance_confirmation_request',
  'employee_advance',
  'expense_claim',
  'fixed_asset',
  'depreciation_line',
  'journal_entry',
  'cash_voucher',
  'journal_voucher',
  'purchase_document',
  'document_request_item',
  'tax_risk_explanation',
] as const;
export const zTbSupportingEvidenceSource = z.enum(TB_SUPPORTING_EVIDENCE_SOURCE_VALUES);
export type TbSupportingEvidenceSourceContract = z.infer<typeof zTbSupportingEvidenceSource>;

export const zTbSupportingEvidenceItem = z.object({
  id: z.string().min(1).max(128),
  source: zTbSupportingEvidenceSource,
  date: zIsoDateContract,
  periodYm: zMonth,
  reference: z.string().max(256),
  summary: z.string().max(512),
  amount: z.string().nullable(),
  status: z.string().max(64).nullable(),
  fileId: zId.nullable(),
  filename: z.string().max(512).nullable(),
  carriedForward: z.boolean(),
});
export type TbSupportingEvidenceItemContract = z.infer<typeof zTbSupportingEvidenceItem>;

export const zTbSupportingAccountRow = z.object({
  accountCode: zTbSupportingAccountCode,
  displayAccountCode: z.string().min(1).max(32).optional(),
  accountNameVi: z.string().min(1),
  accountNameEn: z.string().min(1),
  normalSide: zTbSupportingAccountSide,
  priorClosingNet: z.string(),
  currentClosingNet: z.string(),
  deltaNet: z.string(),
  balanceChange: zTbSupportingBalanceChange,
  folderStatus: zTbSupportingFolderStatus,
  originPeriodYm: zMonth.nullable(),
  carriedFromPeriodYm: zMonth.nullable(),
  currentPeriodEvidenceCount: z.number().int().nonnegative(),
  carriedEvidenceCount: z.number().int().nonnegative(),
  totalEvidenceCount: z.number().int().nonnegative(),
  evidenceTruncated: z.boolean(),
  guidanceVi: z.string().min(1),
  guidanceEn: z.string().min(1),
  evidence: z.array(zTbSupportingEvidenceItem),
});
export type TbSupportingAccountRowContract = z.infer<typeof zTbSupportingAccountRow>;

export const zTbSupportingRollForwardSummary = z.object({
  trackedAccountCount: z.number().int().nonnegative(),
  completeCount: z.number().int().nonnegative(),
  carriedForwardCount: z.number().int().nonnegative(),
  needsEvidenceCount: z.number().int().nonnegative(),
  needsNewEvidenceCount: z.number().int().nonnegative(),
  partialSettlementCheckCount: z.number().int().nonnegative(),
  settledCount: z.number().int().nonnegative(),
  noBalanceCount: z.number().int().nonnegative(),
  attentionRequiredCount: z.number().int().nonnegative(),
  totalEvidenceCount: z.number().int().nonnegative(),
});
export type TbSupportingRollForwardSummaryContract = z.infer<typeof zTbSupportingRollForwardSummary>;

export const zTbSupportingRollForwardAsk = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
});
export type TbSupportingRollForwardAsk = z.infer<typeof zTbSupportingRollForwardAsk>;

export const zTbSupportingRollForwardOut = z.object({
  month: zMonth,
  priorMonth: zMonth,
  legalEntityId: zId,
  asOfDate: zIsoDateContract,
  regime: zAccountingRegime.optional(),
  bookCurrency: zBaseCurrency.optional(),
  summary: zTbSupportingRollForwardSummary,
  accounts: z.array(zTbSupportingAccountRow),
});
export type TbSupportingRollForwardOut = z.infer<typeof zTbSupportingRollForwardOut>;

export const TAX_AUDIT_DOSSIER_SCOPE_VALUES = ['month', 'fiscal_year'] as const;
export const zTaxAuditDossierScope = z.enum(TAX_AUDIT_DOSSIER_SCOPE_VALUES);
export type TaxAuditDossierScopeContract = z.infer<typeof zTaxAuditDossierScope>;

export const TAX_AUDIT_DOSSIER_FOLDER_VALUES = [
  '01_Invoices',
  '02_Bank_Reconciliation',
  '03_TB_Supporting_Docs',
  '04_CIT_Expense_Evidence',
  '05_Tax_Filings',
] as const;
export const zTaxAuditDossierFolder = z.enum(TAX_AUDIT_DOSSIER_FOLDER_VALUES);
export type TaxAuditDossierFolderContract = z.infer<typeof zTaxAuditDossierFolder>;

export const TAX_AUDIT_DOSSIER_MISSING_CODE_VALUES = [
  'NO_INVOICES',
  'NO_BANK_RECONCILIATION',
  'BANK_RECONCILIATION_MISMATCH',
  'TB_EVIDENCE_MISSING',
  'CIT_EVIDENCE_INCOMPLETE',
  'EXPENSE_EVIDENCE_NOT_EVALUATED',
  'NO_TAX_FILING_RECEIPT',
  'VAT_XML_SKIPPED_NO_TAX_CODE',
  'VAT_XML_SKIPPED_UNSUPPORTED',
  'ORIGINAL_FILE_SKIPPED',
  'SOURCE_TRUNCATED',
] as const;
export const zTaxAuditDossierMissingCode = z.enum(TAX_AUDIT_DOSSIER_MISSING_CODE_VALUES);
export type TaxAuditDossierMissingCodeContract = z.infer<typeof zTaxAuditDossierMissingCode>;

export const TAX_AUDIT_DOSSIER_SCHEMA_VERSION = 'ludy.tax-audit-dossier.v1' as const;
export const TAX_AUDIT_DOSSIER_STATUS = 'DECLARATION_NOT_SENT' as const;
export const TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI =
  'Hồ sơ kiểm tra thuế chỉ dùng để đối chiếu, lưu trữ và chuẩn bị giải trình; Ludy không tự động ký số hoặc nộp tờ khai lên cơ quan thuế. Kế toán và chủ doanh nghiệp cần tự kiểm tra, ký số và nộp theo quy định.';
export const TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN =
  'This month-end supporting pack is for reconciliation, audit review, and archiving only; Ludy never auto-signs or files returns. An accountant must review, sign, and file separately.';

export const zTaxAuditDossierFolderCounts = z.object({
  invoices: z.number().int().nonnegative(),
  bankReconciliation: z.number().int().nonnegative(),
  tbSupportingDocs: z.number().int().nonnegative(),
  citExpenseEvidence: z.number().int().nonnegative(),
  taxFilings: z.number().int().nonnegative(),
});
export type TaxAuditDossierFolderCountsContract = z.infer<typeof zTaxAuditDossierFolderCounts>;

export const zTaxAuditDossierPeriodStatus = z.object({
  periodYm: zMonth,
  locked: z.boolean(),
  invoiceCount: z.number().int().nonnegative(),
  bankAccountCheckCount: z.number().int().nonnegative(),
  bankMismatchedCount: z.number().int().nonnegative(),
  tbAttentionCount: z.number().int().nonnegative(),
  citFlaggedInvoiceCount: z.number().int().nonnegative(),
  citIncompleteInvoiceCount: z.number().int().nonnegative(),
  taxFilingReceiptCount: z.number().int().nonnegative(),
  hasVatDraftXml: z.boolean(),
  hasAnyData: z.boolean(),
});
export type TaxAuditDossierPeriodStatusContract = z.infer<typeof zTaxAuditDossierPeriodStatus>;

export const zTaxAuditDossierMissingSourceFinding = z.object({
  code: zTaxAuditDossierMissingCode,
  folder: zTaxAuditDossierFolder,
  periodYm: zMonth.nullable(),
  severity: z.enum(['warning', 'info']),
  messageVi: z.string().min(1),
  messageEn: z.string().min(1),
});
export type TaxAuditDossierMissingSourceFindingContract = z.infer<
  typeof zTaxAuditDossierMissingSourceFinding
>;

export const zTaxAuditDossierManifestEntry = z.object({
  path: z.string().min(1).max(256),
  folder: z.string().min(1).max(64),
  group: z.string().min(1).max(128),
  period: z.string().min(1).max(32),
  sizeBytes: z.number().int().nonnegative(),
  sha256: zSha256Contract,
});
export type TaxAuditDossierManifestEntryContract = z.infer<typeof zTaxAuditDossierManifestEntry>;

export const zTaxAuditDossierManifest = z.object({
  schemaVersion: z.literal(TAX_AUDIT_DOSSIER_SCHEMA_VERSION),
  scope: zTaxAuditDossierScope,
  period: z.string().min(4).max(7),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  periods: z.array(zMonth).min(1).max(12),
  legalEntityId: zId,
  regime: zAccountingRegime.optional(),
  bookCurrency: zBaseCurrency.optional(),
  status: z.literal(TAX_AUDIT_DOSSIER_STATUS),
  humanSigningRequired: z.literal(true),
  autoSigned: z.literal(false),
  autoFiled: z.literal(false),
  nonFilingBannerVi: z.string().min(1),
  periodStatuses: z.array(zTaxAuditDossierPeriodStatus),
  missingSourcePeriods: z.array(zMonth),
  missingSourceFindings: z.array(zTaxAuditDossierMissingSourceFinding),
  folderCounts: zTaxAuditDossierFolderCounts,
  originalFilesIncludedCount: z.number().int().nonnegative(),
  originalFilesSkippedCount: z.number().int().nonnegative(),
  entries: z.array(zTaxAuditDossierManifestEntry),
  manifestSha256: zSha256Contract,
});
export type TaxAuditDossierManifestContract = z.infer<typeof zTaxAuditDossierManifest>;

export const zTaxAuditDossierTbAccountStatus = z.object({
  accountCode: zTbSupportingAccountCode,
  displayAccountCode: z.string().min(1).max(32).optional(),
  folderStatus: zTbSupportingFolderStatus,
  balanceChange: zTbSupportingBalanceChange,
  evidenceCount: z.number().int().nonnegative(),
});
export type TaxAuditDossierTbAccountStatusContract = z.infer<typeof zTaxAuditDossierTbAccountStatus>;

function refineDossierScopePeriod(
  val: { scope: 'month' | 'fiscal_year'; period: string },
  ctx: z.RefinementCtx,
): void {
  if (val.scope === 'month') {
    if (!zMonth.safeParse(val.period).success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['period'],
        message: 'Month scope requires YYYY-MM period format',
      });
    }
  } else if (!zFiscalYearContract.safeParse(val.period).success) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['period'],
      message: 'Fiscal year scope requires YYYY period format',
    });
  }
}

export const zTaxAuditDossierAsk = z
  .object({
    scope: zTaxAuditDossierScope,
    period: z.string().min(4).max(7),
    legalEntityId: zId.optional(),
  })
  .superRefine(refineDossierScopePeriod);
export type TaxAuditDossierAsk = z.infer<typeof zTaxAuditDossierAsk>;

export const zTaxAuditDossierExportAsk = z
  .object({
    scope: zTaxAuditDossierScope,
    period: z.string().min(4).max(7),
    legalEntityId: zId.optional(),
    includeOriginalFiles: z.boolean().optional(),
  })
  .superRefine(refineDossierScopePeriod);
export type TaxAuditDossierExportAsk = z.infer<typeof zTaxAuditDossierExportAsk>;

export const zTaxAuditDossierPreviewOut = z.object({
  scope: zTaxAuditDossierScope,
  period: z.string().min(4).max(7),
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  periods: z.array(zMonth).min(1).max(12),
  legalEntityId: zId,
  regime: zAccountingRegime.optional(),
  bookCurrency: zBaseCurrency.optional(),
  status: z.literal(TAX_AUDIT_DOSSIER_STATUS),
  humanSigningRequired: z.literal(true),
  autoSigned: z.literal(false),
  autoFiled: z.literal(false),
  nonFilingBannerVi: z.string().min(1),
  folderCounts: zTaxAuditDossierFolderCounts,
  tbAccountStatuses: z.array(zTaxAuditDossierTbAccountStatus),
  periodStatuses: z.array(zTaxAuditDossierPeriodStatus),
  missingSourcePeriods: z.array(zMonth),
  missingSourceFindings: z.array(zTaxAuditDossierMissingSourceFinding),
  originalFileCandidateCount: z.number().int().nonnegative(),
  estimatedOriginalFilesBytes: z.number().int().nonnegative(),
});
export type TaxAuditDossierPreviewOut = z.infer<typeof zTaxAuditDossierPreviewOut>;

export const zTaxAuditDossierExportOut = z.object({
  scope: zTaxAuditDossierScope,
  period: z.string().min(4).max(7),
  legalEntityId: zId,
  regime: zAccountingRegime.optional(),
  bookCurrency: zBaseCurrency.optional(),
  status: z.literal(TAX_AUDIT_DOSSIER_STATUS),
  humanSigningRequired: z.literal(true),
  autoSigned: z.literal(false),
  autoFiled: z.literal(false),
  nonFilingBannerVi: z.string().min(1),
  fileName: z.string().min(1).max(200),
  contentType: z.literal('application/zip'),
  sizeBytes: z.number().int().positive(),
  zipSha256: zSha256Contract,
  manifestSha256: zSha256Contract,
  entryCount: z.number().int().positive(),
  folderCounts: zTaxAuditDossierFolderCounts,
  missingSourcePeriods: z.array(zMonth),
  missingSourceFindings: z.array(zTaxAuditDossierMissingSourceFinding),
  originalFilesIncludedCount: z.number().int().nonnegative(),
  originalFilesSkippedCount: z.number().int().nonnegative(),
  contentBase64: z.string().min(1),
});
export type TaxAuditDossierExportOut = z.infer<typeof zTaxAuditDossierExportOut>;

export const zTaxAuditDossierReadinessAsk = z
  .object({
    scope: zTaxAuditDossierScope,
    period: z.string().min(4).max(7),
    legalEntityId: zId.optional(),
    lang: z.enum(['vi', 'en']).optional(),
  })
  .superRefine(refineDossierScopePeriod);
export type TaxAuditDossierReadinessAsk = z.infer<typeof zTaxAuditDossierReadinessAsk>;

export const zTaxAuditDossierReadinessOut = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed']),
  summary: z.string().min(1).max(500),
  fallback: z.boolean(),
});
export type TaxAuditDossierReadinessOut = z.infer<typeof zTaxAuditDossierReadinessOut>;
