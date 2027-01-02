// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 31-3 Vy -> Ly autonomous action-proposal dispatch (#13376):
// - Vy (gm) is the sole user-facing conversational Q&A and task-dispatch interface (DESIGN.md 1.1).
// - Ly (finance) is a hired operational coworker, never a chatbot or chat endpoint.
// - All 14 dispatch handlers produce strictly unposted/unsent drafts requiring human approval:
//   1. month_end_close_pack (delegates to Wave 31-1 finance.close.autopilot_prepare)
//   2. ar_reminder_drafts (unposted/unsent AR reminder draft proposal; zero Email/Zalo/SMS send)
//   3. ap_payout_batch_draft (unposted AP payout batch draft proposal; zero bank transfer/posting)
//   4. tax_risk_audit_brief (delegates to finance.tax_risk_audit; zero ledger post/send)
//   5. recurring_expense_draft_pack (delegates to finance.recurring_expense variance; zero ledger post/transfer)
//   6. vat_tie_audit_brief (reads finance.vat.period + finance.vat.ledger_tie; zero ledger post/send)
//   7. bank_unmatched_triage_pack (unmatched open bank lines + TT133/TT99 suggestions; zero ledger post/transfer)
//   8. books_health_and_unusual_entries_pack (reads finance.books_health.summary + finance.unusual_entries.list; zero post/send/auto-review-mark)
//   9. bad_debt_and_cash_forecast_pack (reads finance.bad_debt.provision + finance.cash_forecast; zero post/send/transfer)
//  10. cit_evidence_and_expense_variance_pack (reads evaluateCitExpenseEvidencePeriod + financeExpenseVariance; zero post/send/transfer)
//  11. working_capital_and_inventory_health_pack (reads financeWorkingCapitalWorkbench + financeInventoryHealthWorkbench; zero post/send/transfer)
//  12. tax_filing_and_purchase_reconcile_pack (reads collectMissing/reconcilePeriod + financeCitEstimate + loadFctPeriodReport + tax_filing_receipt; zero post/send/file)
//  13. close_intelligence_and_cap_guard_pack (reads computeVarianceMemo + computeCashflowTaxTrends + computeCloseSummaryDraft + financeCapitalizationGuard + evaluateTbSupportingRollForwardPeriod + stockCloseCheck; zero post/send/file)
//  14. reconciliation_requests_and_sync_health_pack (read-only aggregate SQL over balance_confirmation_request, document_request/item, einvoice_notice VN-only, and misa_amis_push; zero PII/free-text, zero post/send/file/push)
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';
import { BAD_DEBT_KINDS } from './finance-bad-debt-provision.ts';
import { zBankReconciliationBrief } from './finance-bank-reconciliation.ts';
import { zBooksHealthBand, zBooksHealthHintCode, zBooksHealthItemKey } from './finance-books-health.ts';
import { CIT_EVIDENCE_CATEGORY_VALUES, zCitEvidenceCategory } from './finance-cit-evidence.ts';
import { zCloseAutopilotPackVersion, zCloseAutopilotStepKey } from './finance-close-autopilot.ts';
import { EXPENSE_VARIANCE_MAX_LINES, zExpenseVarianceSourceKind } from './finance-expense-variance.ts';
import {
  zInventoryCogsHealthStatus,
  zInventoryProvisionContraAccount,
  zInventoryProvisionExpenseAccount,
} from './finance-inventory-health.ts';
import { zCloseMonth } from './finance-month-close.ts';
import {
  TAX_FILING_RETURN_KIND_VALUES,
  TAX_RISK_BAND_VALUES,
  zTaxFilingLifecycleState,
  zTaxFilingReturnKind,
} from './finance-month-end.ts';
import {
  TB_SUPPORTING_ACCOUNT_CODES,
  zTbSupportingAccountCode,
  zTbSupportingBalanceChange,
  zTbSupportingFolderStatus,
} from './finance-tax-audit-dossier.ts';
import { UNUSUAL_MAX_HITS, zUnusualControlGroup, zUnusualEntryRule } from './finance-unusual-entries.ts';
import {
  zWorkingCapitalConcentrationFlagReason,
  zWorkingCapitalDpoDenominatorSource,
} from './finance-working-capital.ts';
import { zLyOpsToolName } from './ly-ops.ts';
import { zNoticeLevel, zReminderStage } from './payment-reminder.ts';
import { RECEIVABLE_REVIEW_BANDS } from './receivable-review.ts';
import {
  zAccountCode,
  zConfidenceScore,
  zConfidenceTier,
  zId,
  zLedgerPeriod,
  zLocalDate,
  zLocalizationPack,
  zMoney,
  zVatPeriod,
  zVatWarning,
} from './schemas.ts';
import { zStockCostingMethod } from './stock.ts';

export const VY_LY_DISPATCH_COMMAND = 'finance.vy_ly.dispatch' as const;
export const VY_LY_DRAFT_ACK_COMMAND = 'finance.vy_ly.draft_acknowledge' as const;
export const VY_LY_DRAFT_PROPOSAL_KIND = 'finance.vy_ly_action_draft' as const;
export const VY_LY_DRAFT_REDACTED_TITLE = 'Vy -> Ly: Bản nháp rà soát (chỉ chủ sở hữu hoặc quản trị viên)';

export function isVyLyDraftAdmin(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

export function isRedactedVyLyDraft(kind: string, role: string | null | undefined): boolean {
  return kind === VY_LY_DRAFT_PROPOSAL_KIND && !isVyLyDraftAdmin(role);
}

export function vyLyDraftTitleForRole(kind: string, title: string, role: string | null | undefined): string {
  return isRedactedVyLyDraft(kind, role) ? VY_LY_DRAFT_REDACTED_TITLE : title;
}
export const VY_LY_READINESS_QUERY = 'finance.vy_ly.readiness' as const;
export const VY_LY_DISPATCH_LOOKUP_QUERY = 'finance.vy_ly.dispatch_lookup' as const;

export const VY_LY_DISPATCH_KINDS = [
  'month_end_close_pack',
  'ar_reminder_drafts',
  'ap_payout_batch_draft',
  'tax_risk_audit_brief',
  'recurring_expense_draft_pack',
  'vat_tie_audit_brief',
  'bank_unmatched_triage_pack',
  'books_health_and_unusual_entries_pack',
  'bad_debt_and_cash_forecast_pack',
  'cit_evidence_and_expense_variance_pack',
  'working_capital_and_inventory_health_pack',
  'tax_filing_and_purchase_reconcile_pack',
  'close_intelligence_and_cap_guard_pack',
  'reconciliation_requests_and_sync_health_pack',
] as const;
export type VyLyDispatchKind = (typeof VY_LY_DISPATCH_KINDS)[number];
export const zVyLyDispatchKind = z.enum(VY_LY_DISPATCH_KINDS);

export const VY_LY_READINESS_STATUSES = ['active', 'unhired', 'disabled'] as const;
export type VyLyReadinessStatus = (typeof VY_LY_READINESS_STATUSES)[number];
export const zVyLyReadinessStatus = z.enum(VY_LY_READINESS_STATUSES);

export const VY_LY_DISPATCH_STATUSES = ['prepared', 'reused', 'empty'] as const;
export type VyLyDispatchStatus = (typeof VY_LY_DISPATCH_STATUSES)[number];
export const zVyLyDispatchStatus = z.enum(VY_LY_DISPATCH_STATUSES);

export const VY_LY_AR_CANDIDATES_MAX = 20;
export const VY_LY_AP_CANDIDATES_MAX = 50;
export const VY_LY_TAX_RISK_ITEMS_MAX = 30;
export const VY_LY_RECURRING_EXPENSE_ITEMS_MAX = 50;
export const VY_LY_VAT_FLAGGED_ITEMS_MAX = 30;
export const VY_LY_BANK_UNMATCHED_ITEMS_MAX = 50;
export const VY_LY_BOOKS_HEALTH_CHECKS_MAX = 10;
export const VY_LY_UNUSUAL_ENTRIES_ITEMS_MAX = UNUSUAL_MAX_HITS;
export const VY_LY_BAD_DEBT_BANDS_MAX = RECEIVABLE_REVIEW_BANDS.length;
export const VY_LY_CASH_SHORTFALL_WEEKS_MAX = 13;
export const VY_LY_CIT_EVIDENCE_CATEGORIES_MAX = CIT_EVIDENCE_CATEGORY_VALUES.length;
export const VY_LY_EXPENSE_VARIANCE_ITEMS_MAX = EXPENSE_VARIANCE_MAX_LINES;
export const VY_LY_TAX_FILING_RETURN_KINDS_MAX = TAX_FILING_RETURN_KIND_VALUES.length;
export const VY_LY_VARIANCE_FLAGGED_MAX = 12;
export const VY_LY_TB_ATTENTION_MAX = TB_SUPPORTING_ACCOUNT_CODES.length;
export const VY_LY_NOTE_MAX_CHARS = 240;

export const VY_LY_VARIANCE_CATEGORIES = [
  'vat_input',
  'vat_output',
  'revenue',
  'pit',
  'cit',
  'bank_cash',
  'flux_mom',
  'flux_yoy',
] as const;
export const zVyLyVarianceCategory = z.enum(VY_LY_VARIANCE_CATEGORIES);

export const VY_LY_VARIANCE_MATERIALITIES = [
  'material',
  'moderate',
  'aligned',
  'missing_source',
  'zero_baseline',
] as const;
export const zVyLyVarianceMateriality = z.enum(VY_LY_VARIANCE_MATERIALITIES);

export const VY_LY_VARIANCE_SOURCE_STATUSES = [
  'compared',
  'missing_source',
  'zero_baseline',
] as const;
export const zVyLyVarianceSourceStatus = z.enum(VY_LY_VARIANCE_SOURCE_STATUSES);

export const VY_LY_TREND_ALERT_CODES = [
  'NEGATIVE_CASHFLOW_STREAK',
  'NEGATIVE_ENDING_CASH',
  'VAT_PAYABLE_SPIKE',
  'INVOICE_VAT_DIFF_SPIKE',
  'INPUT_TO_OUTPUT_VAT_HIGH',
  'INPUT_TO_OUTPUT_VAT_LOW',
  'EFFECTIVE_VAT_RATE_SHIFT',
  'DSO_SPIKE',
  'DPO_SPIKE',
  'MISSING_PERIOD_DATA',
] as const;
export const zVyLyTrendAlertCode = z.enum(VY_LY_TREND_ALERT_CODES);

export const VY_LY_CLOSE_SUMMARY_COMPLETENESS = ['complete', 'partial', 'no_data'] as const;
export const zVyLyCloseSummaryCompleteness = z.enum(VY_LY_CLOSE_SUMMARY_COMPLETENESS);

export const zVyLyCloseIntelLookback = z.union([
  z.literal(3),
  z.literal(4),
  z.literal(5),
  z.literal(6),
]);

export const VY_LY_TAX_SCAN_SKIP_REASONS = ['non_vn_or_non_vnd'] as const;
export const zVyLyTaxScanSkipReason = z.enum(VY_LY_TAX_SCAN_SKIP_REASONS);

export const VY_LY_CIT_ESTIMATE_SKIP_REASONS = [
  'non_vn_or_non_vnd',
  'household',
  'tt58_percentage_method',
  'non_calendar_fiscal_year',
  'year_unsupported',
  'quarter_not_started',
] as const;
export const zVyLyCitEstimateSkipReason = z.enum(VY_LY_CIT_ESTIMATE_SKIP_REASONS);

export const zVyLyDispatchKey = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/, 'idempotencyKey must be 8-128 safe ASCII characters');

export const zVyLyDecimalAmount = z
  .string()
  .trim()
  .regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/, 'amount must be a non-negative decimal string');

export const zVyLyPositiveDecimalAmount = z
  .string()
  .trim()
  .regex(/^(?:0\.(?=\d{1,4}$)\d*[1-9]\d*|[1-9]\d{0,17}(?:\.\d{1,4})?)$/, 'amount must be a positive decimal string');

export const zVyLyArReminderCandidateInput = z.strictObject({
  partyId: zId,
  expectedTotal: zVyLyPositiveDecimalAmount.optional(),
  note: z.string().max(VY_LY_NOTE_MAX_CHARS).optional(),
});
export type VyLyArReminderCandidateInput = z.infer<typeof zVyLyArReminderCandidateInput>;

export const zVyLyApPayoutCandidateInput = z
  .strictObject({
    supplierPaymentId: zId.optional(),
    purchaseDocumentId: zId.optional(),
    expectedAmount: zVyLyPositiveDecimalAmount.optional(),
  })
  .refine(
    (v) => v.supplierPaymentId !== undefined || v.purchaseDocumentId !== undefined,
    { message: 'Each AP payout candidate must specify supplierPaymentId or purchaseDocumentId' },
  );
export type VyLyApPayoutCandidateInput = z.infer<typeof zVyLyApPayoutCandidateInput>;

export const zVyLyMonthEndCloseInput = z.strictObject({
  kind: z.literal('month_end_close_pack'),
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  packVersion: zCloseAutopilotPackVersion.optional(),
  includeSteps: z.array(zCloseAutopilotStepKey).min(1).max(50).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyArReminderDraftsInput = z.strictObject({
  kind: z.literal('ar_reminder_drafts'),
  legalEntityId: zId.optional(),
  stage: zReminderStage.default('overdue'),
  asOfDate: zLocalDate.optional(),
  maxCustomers: z.number().int().min(1).max(VY_LY_AR_CANDIDATES_MAX).default(10),
  candidates: z.array(zVyLyArReminderCandidateInput).min(1).max(VY_LY_AR_CANDIDATES_MAX).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyApPayoutBatchDraftInput = z.strictObject({
  kind: z.literal('ap_payout_batch_draft'),
  legalEntityId: zId.optional(),
  asOfDate: zLocalDate.optional(),
  maxItems: z.number().int().min(1).max(VY_LY_AP_CANDIDATES_MAX).default(20),
  candidates: z.array(zVyLyApPayoutCandidateInput).min(1).max(VY_LY_AP_CANDIDATES_MAX).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyTaxRiskAuditBriefInput = z.strictObject({
  kind: z.literal('tax_risk_audit_brief'),
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyRecurringExpenseDraftPackInput = z.strictObject({
  kind: z.literal('recurring_expense_draft_pack'),
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  maxTemplates: z.number().int().min(1).max(VY_LY_RECURRING_EXPENSE_ITEMS_MAX).default(20),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyVatTieAuditBriefInput = z.strictObject({
  kind: z.literal('vat_tie_audit_brief'),
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyBankUnmatchedTriagePackInput = z.strictObject({
  kind: z.literal('bank_unmatched_triage_pack'),
  legalEntityId: zId.optional(),
  bankAccount: zAccountCode.optional(),
  asOfDate: zLocalDate.optional(),
  maxLines: z.number().int().min(1).max(VY_LY_BANK_UNMATCHED_ITEMS_MAX).default(25),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyBooksHealthAndUnusualEntriesPackInput = z.strictObject({
  kind: z.literal('books_health_and_unusual_entries_pack'),
  month: zCloseMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

const zVyLyForecastAsOfDate = zLocalDate.refine(
  (d) => d >= '2000-01-01' && d <= '2100-12-31',
  'between 2000-01-01 and 2100-12-31',
);

export const zVyLyBadDebtAndCashForecastPackInput = z.strictObject({
  kind: z.literal('bad_debt_and_cash_forecast_pack'),
  legalEntityId: zId.optional(),
  asOfDate: zVyLyForecastAsOfDate.optional(),
  includeTaxEstimates: z.boolean().optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyCitExpensePackPeriod = z
  .string()
  .regex(/^20\d{2}-(?:0[1-9]|1[0-2]|Q[1-4])$/, 'YYYY-MM or YYYY-Qn');

export const zVyLyCitEvidenceAndExpenseVariancePackInput = z.strictObject({
  kind: z.literal('cit_evidence_and_expense_variance_pack'),
  period: zVyLyCitExpensePackPeriod,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyWorkingCapitalAndInventoryHealthPackInput = z.strictObject({
  kind: z.literal('working_capital_and_inventory_health_pack'),
  period: zLedgerPeriod.optional(),
  asOfDate: zVyLyForecastAsOfDate.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyTaxFilingAndPurchaseReconcilePackInput = z.strictObject({
  kind: z.literal('tax_filing_and_purchase_reconcile_pack'),
  period: zVatPeriod,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyCloseIntelligenceAndCapGuardPackInput = z.strictObject({
  kind: z.literal('close_intelligence_and_cap_guard_pack'),
  month: zCloseMonth,
  lookbackMonths: zVyLyCloseIntelLookback.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyReconciliationRequestsAndSyncHealthPackInput = z.strictObject({
  kind: z.literal('reconciliation_requests_and_sync_health_pack'),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  idempotencyKey: zVyLyDispatchKey,
  taintedAiInput: z.boolean().optional(),
});

export const zVyLyDispatchInput = z.discriminatedUnion('kind', [
  zVyLyMonthEndCloseInput,
  zVyLyArReminderDraftsInput,
  zVyLyApPayoutBatchDraftInput,
  zVyLyTaxRiskAuditBriefInput,
  zVyLyRecurringExpenseDraftPackInput,
  zVyLyVatTieAuditBriefInput,
  zVyLyBankUnmatchedTriagePackInput,
  zVyLyBooksHealthAndUnusualEntriesPackInput,
  zVyLyBadDebtAndCashForecastPackInput,
  zVyLyCitEvidenceAndExpenseVariancePackInput,
  zVyLyWorkingCapitalAndInventoryHealthPackInput,
  zVyLyTaxFilingAndPurchaseReconcilePackInput,
  zVyLyCloseIntelligenceAndCapGuardPackInput,
  zVyLyReconciliationRequestsAndSyncHealthPackInput,
]);
export type VyLyDispatchInput = z.infer<typeof zVyLyDispatchInput>;

export const zVyLyArReminderDraftItem = z.strictObject({
  partyId: zId,
  stage: zReminderStage,
  level: zNoticeLevel,
  invoiceCount: z.number().int().positive(),
  invoiceKey: z.string().min(1).max(128),
  total: zVyLyPositiveDecimalAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
  note: z.string().max(VY_LY_NOTE_MAX_CHARS).nullable(),
});
export type VyLyArReminderDraftItem = z.infer<typeof zVyLyArReminderDraftItem>;

export const zVyLyApPayoutDraftItem = z.strictObject({
  supplierPaymentId: zId,
  purchaseDocumentId: zId,
  partyId: zId,
  invoiceNumber: z.string().max(120),
  dueDate: zLocalDate.nullable(),
  amount: zVyLyPositiveDecimalAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type VyLyApPayoutDraftItem = z.infer<typeof zVyLyApPayoutDraftItem>;

export const zVyLySignedDecimalAmount = z
  .string()
  .trim()
  .regex(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,4})?$/, 'amount must be a signed decimal string');

export const zVyLyTaxRiskPairKey = z.enum([
  'invoices_vat',
  'vat_ledger',
  'bank_cash_arap',
  'payroll_ledger',
  'stock_ledger',
  'cash_threshold_unusual',
  'cit_deductibility_provisional',
]);

export const zVyLyTaxRiskFindingBriefItem = z.strictObject({
  pair: zVyLyTaxRiskPairKey,
  code: z.string().min(1).max(80).regex(/^[a-z0-9_]+$/),
  severity: z.enum(['high', 'medium', 'low']),
  hardBlocker: z.boolean(),
  count: z.number().int().nonnegative(),
  amount: zVyLyDecimalAmount.nullable(),
  explanationDraft: z.string().max(1200).nullable(),
  checklist: z.array(z.string().max(220)).max(4),
});
export type VyLyTaxRiskFindingBriefItem = z.infer<typeof zVyLyTaxRiskFindingBriefItem>;

export const zVyLyRecurringExpenseDraftItem = z.strictObject({
  templateId: zId,
  expenseAccount: z.string().min(1).max(20),
  cashAccount: z.string().min(1).max(20),
  voucherType: z.enum(['cash_payment', 'bank_debit']),
  voucherDate: zLocalDate,
  expectedAmount: zVyLyDecimalAmount,
  postedAmount: zVyLySignedDecimalAmount,
  varianceAmount: zVyLySignedDecimalAmount,
  varianceStatus: z.enum(['missing_bill', 'price_spike', 'on_track', 'inactive']),
  generationStatus: z.enum(['not_generated', 'pending_approval', 'approved', 'rejected']),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type VyLyRecurringExpenseDraftItem = z.infer<typeof zVyLyRecurringExpenseDraftItem>;

export const zVyLyNonNegativeMoney = z
  .string()
  .trim()
  .regex(/^\d{1,16}(?:\.\d{1,8})?$/, 'amount must be a non-negative decimal string');

export const zVyLyVatTieSideBrief = z.strictObject({
  working: zMoney,
  ledger: zMoney,
  difference: zMoney,
});
export type VyLyVatTieSideBrief = z.infer<typeof zVyLyVatTieSideBrief>;

export const zVyLyVatFlaggedInvoiceItem = z.strictObject({
  documentId: zId,
  direction: z.enum(['purchase', 'sale']),
  series: z.string().max(40),
  number: z.string().max(60),
  issueDate: zLocalDate,
  vatAmount: zMoney,
  warnings: z.array(zVatWarning).max(10),
});
export type VyLyVatFlaggedInvoiceItem = z.infer<typeof zVyLyVatFlaggedInvoiceItem>;

export const zVyLyBankUnmatchedTriageItem = z.strictObject({
  bankLineId: zId,
  bankAccount: zAccountCode,
  date: zLocalDate,
  direction: z.enum(['in', 'out']),
  amount: zVyLyPositiveDecimalAmount,
  currency: z.string().regex(/^[A-Z]{3}$/),
  ambiguous: z.boolean(),
  regime: z.enum(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']).nullable(),
  suggestionSource: z.enum(['learned', 'keyword', 'party_match', 'none']),
  suggestedAccountCode: zAccountCode.nullable(),
  suggestedAccountName: z.string().max(160).nullable(),
  confidenceTier: zConfidenceTier.nullable(),
  confidenceScore: zConfidenceScore.nullable(),
});
export type VyLyBankUnmatchedTriageItem = z.infer<typeof zVyLyBankUnmatchedTriageItem>;

export const zVyLyBooksHealthCheckItem = z.strictObject({
  key: zBooksHealthItemKey,
  count: z.number().int().nonnegative(),
  severity: z.enum(['ok', 'warning', 'critical']),
  weightDeducted: z.number().int().nonnegative().max(100),
  maxWeight: z.number().int().nonnegative().max(100),
  recoverablePoints: z.number().int().nonnegative().max(100),
});
export type VyLyBooksHealthCheckItem = z.infer<typeof zVyLyBooksHealthCheckItem>;

export const zVyLyUnusualEntryBriefItem = z.strictObject({
  rule: zUnusualEntryRule,
  entryId: zId,
  entryDate: zLocalDate,
  sourceKind: zExpenseVarianceSourceKind,
  amount: zMoney,
  accountCode: z.string().max(20).nullable(),
  accountName: z.string().max(160).nullable(),
  groupAmount: zMoney.nullable(),
  usual: zMoney.nullable(),
  historyCount: z.number().int().nonnegative().nullable(),
  ratio: z.string().max(24).nullable(),
  direction: z.enum(['high', 'low']).nullable(),
  basis: z.enum(['party', 'kind']).nullable(),
  day: z.enum(['weekend', 'holiday']).nullable(),
  control: zUnusualControlGroup.nullable(),
  otherEntryId: zId.nullable(),
  otherEntryDate: zLocalDate.nullable(),
});
export type VyLyUnusualEntryBriefItem = z.infer<typeof zVyLyUnusualEntryBriefItem>;

export const zVyLyBadDebtBucketItem = z.strictObject({
  band: z.enum(RECEIVABLE_REVIEW_BANDS),
  invoiceCount: z.number().int().nonnegative(),
  amountDue: zVyLyDecimalAmount,
  referencePercent: z.string().regex(/^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/).nullable(),
  requiredProvision: zVyLyDecimalAmount,
});
export type VyLyBadDebtBucketItem = z.infer<typeof zVyLyBadDebtBucketItem>;

export const zVyLyCashShortfallWeekItem = z.strictObject({
  week: z.number().int().min(1).max(VY_LY_CASH_SHORTFALL_WEEKS_MAX),
  startDate: zLocalDate,
  endDate: zLocalDate,
  minBalance: zVyLySignedDecimalAmount,
  minDate: zLocalDate,
  shortfall: zVyLyDecimalAmount,
});
export type VyLyCashShortfallWeekItem = z.infer<typeof zVyLyCashShortfallWeekItem>;

export const zVyLyCitEvidenceCategoryCountItem = z.strictObject({
  category: zCitEvidenceCategory,
  invoiceCount: z.number().int().nonnegative(),
});
export type VyLyCitEvidenceCategoryCountItem = z.infer<typeof zVyLyCitEvidenceCategoryCountItem>;

export const zVyLyExpenseVarianceBriefItem = z.strictObject({
  accountCode: z.string().min(1).max(20),
  accountName: z.string().max(160).nullable(),
  amount: zVyLySignedDecimalAmount,
  basisAmount: zVyLySignedDecimalAmount.nullable(),
  changeAmount: zVyLySignedDecimalAmount.nullable(),
  percent: z.string().regex(/^\d{1,24}(?:\.\d{1,4})?$/).nullable(),
  direction: z.enum(['up', 'down']),
  against: z.enum(['previous', 'average']),
  isNew: z.boolean(),
  vouchers: z.number().int().nonnegative(),
});
export type VyLyExpenseVarianceBriefItem = z.infer<typeof zVyLyExpenseVarianceBriefItem>;

export const zVyLyTaxFilingReceiptStatusItem = z.strictObject({
  returnKind: zTaxFilingReturnKind,
  basisPeriod: z.string().regex(/^(20\d{2}|2100)(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/),
  status: zTaxFilingLifecycleState,
  receiptCount: z.number().int().nonnegative(),
  latestSubmittedOn: zLocalDate.nullable(),
});
export type VyLyTaxFilingReceiptStatusItem = z.infer<typeof zVyLyTaxFilingReceiptStatusItem>;

export const VY_LY_VARIANCE_LINE_KEYS = [
  'vat_input',
  'vat_output',
  'revenue',
  'pit',
  'cit',
  'bank_cash',
  'mom_revenue',
  'mom_expense',
  'yoy_revenue',
  'yoy_expense',
] as const;
export const zVyLyVarianceLineKey = z.enum(VY_LY_VARIANCE_LINE_KEYS);

export const zVyLyVarianceMemoFlaggedItem = z.strictObject({
  lineKey: zVyLyVarianceLineKey,
  category: zVyLyVarianceCategory,
  materiality: zVyLyVarianceMateriality,
  sourceStatus: zVyLyVarianceSourceStatus,
  taxOrBaselineAmount: zVyLySignedDecimalAmount.nullable(),
  glOrCurrentAmount: zVyLySignedDecimalAmount.nullable(),
  deltaAmount: zVyLySignedDecimalAmount.nullable(),
  deltaPct: z.string().max(24).nullable(),
});
export type VyLyVarianceMemoFlaggedItem = z.infer<typeof zVyLyVarianceMemoFlaggedItem>;

export const zVyLyTbAttentionAccountItem = z.strictObject({
  accountCode: zTbSupportingAccountCode,
  displayAccountCode: z.string().min(1).max(32),
  folderStatus: zTbSupportingFolderStatus,
  balanceChange: zTbSupportingBalanceChange,
  currentClosingNet: zVyLySignedDecimalAmount,
  deltaNet: zVyLySignedDecimalAmount,
});
export type VyLyTbAttentionAccountItem = z.infer<typeof zVyLyTbAttentionAccountItem>;

export const zVyLyDraftAckPayload = z.discriminatedUnion('draftType', [
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('ar_reminder_drafts'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    stage: zReminderStage,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().positive(),
    items: z.array(zVyLyArReminderDraftItem).min(1).max(VY_LY_AR_CANDIDATES_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('ap_payout_batch_draft'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().positive(),
    items: z.array(zVyLyApPayoutDraftItem).min(1).max(VY_LY_AP_CANDIDATES_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    bankTransferAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('tax_risk_audit_brief'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    month: zCloseMonth,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    hasData: z.boolean(),
    score: z.number().int().min(0).max(100),
    riskBand: z.enum(TAX_RISK_BAND_VALUES),
    highCount: z.number().int().nonnegative(),
    mediumCount: z.number().int().nonnegative(),
    lowCount: z.number().int().nonnegative(),
    hardBlockers: z.number().int().nonnegative(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    items: z.array(zVyLyTaxRiskFindingBriefItem).max(VY_LY_TAX_RISK_ITEMS_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('recurring_expense_draft_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    month: zCloseMonth,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().positive(),
    missingBillCount: z.number().int().nonnegative(),
    priceSpikeCount: z.number().int().nonnegative(),
    items: z.array(zVyLyRecurringExpenseDraftItem).min(1).max(VY_LY_RECURRING_EXPENSE_ITEMS_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    bankTransferAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('vat_tie_audit_brief'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    period: zVatPeriod,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    hasData: z.boolean(),
    indicator22: zMoney,
    indicator24: zMoney,
    indicator35: zMoney,
    inputTie: zVyLyVatTieSideBrief,
    outputTie: zVyLyVatTieSideBrief,
    hasMismatch: z.boolean(),
    inputInvoiceCount: z.number().int().nonnegative(),
    outputInvoiceCount: z.number().int().nonnegative(),
    flaggedCount: z.number().int().nonnegative(),
    lateSalesCount: z.number().int().nonnegative(),
    totalAmount: zVyLyNonNegativeMoney,
    itemCount: z.number().int().nonnegative(),
    items: z.array(zVyLyVatFlaggedInvoiceItem).max(VY_LY_VAT_FLAGGED_ITEMS_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('bank_unmatched_triage_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    bankAccount: zAccountCode.nullable(),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().positive(),
    totalOpenCount: z.number().int().nonnegative(),
    suggestedCount: z.number().int().nonnegative(),
    ambiguousCount: z.number().int().nonnegative(),
    items: z.array(zVyLyBankUnmatchedTriageItem).min(1).max(VY_LY_BANK_UNMATCHED_ITEMS_MAX),
    // How reconciliation has gone over the last 30 days (#14426); absent in packs made before it.
    reconciliation: zBankReconciliationBrief.optional(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    bankTransferAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('books_health_and_unusual_entries_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    month: zCloseMonth,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: zLocalizationPack,
    hasData: z.boolean(),
    score: z.number().int().min(0).max(100),
    band: zBooksHealthBand,
    priorityHintCode: zBooksHealthHintCode,
    priorityHintText: z.string().max(300),
    receivedPendingReview: z.number().int().nonnegative(),
    overdueCount: z.number().int().nonnegative(),
    checks: z.array(zVyLyBooksHealthCheckItem).max(VY_LY_BOOKS_HEALTH_CHECKS_MAX),
    unusualMoreHits: z.number().int().nonnegative(),
    unusualReviewedCount: z.number().int().nonnegative(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    items: z.array(zVyLyUnusualEntryBriefItem).max(VY_LY_UNUSUAL_ENTRIES_ITEMS_MAX),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    autoReviewMarkAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('bad_debt_and_cash_forecast_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: zAccountingRegime,
    badDebt: z.strictObject({
      expenseAccount: zAccountCode,
      provisionAccount: zAccountCode,
      ruleSource: z.string().max(120),
      ruleExpired: z.boolean(),
      overdueTotal: zVyLyDecimalAmount,
      undatedReceivables: zVyLyDecimalAmount,
      requiredProvision: zVyLyDecimalAmount,
      bookedProvision: zVyLySignedDecimalAmount,
      provisionDifference: zVyLySignedDecimalAmount,
      provisionKind: z.enum(BAD_DEBT_KINDS),
      truncated: z.boolean(),
      buckets: z.array(zVyLyBadDebtBucketItem).max(VY_LY_BAD_DEBT_BANDS_MAX),
    }),
    cashForecast: z.strictObject({
      openingCash: zVyLySignedDecimalAmount,
      day30Balance: zVyLySignedDecimalAmount,
      day60Balance: zVyLySignedDecimalAmount,
      day90Balance: zVyLySignedDecimalAmount,
      lowDate: zLocalDate,
      lowBalance: zVyLySignedDecimalAmount,
      shortfallAmount: zVyLyDecimalAmount,
      overdueReceiptsNotCounted: zVyLyDecimalAmount,
      unlinkedReceivablesNotCounted: zVyLyDecimalAmount,
      includeTaxEstimates: z.boolean(),
      hasDipAlert: z.boolean(),
      truncated: z.boolean(),
      shortfallWeeks: z.array(zVyLyCashShortfallWeekItem).max(VY_LY_CASH_SHORTFALL_WEEKS_MAX),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('cit_evidence_and_expense_variance_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    period: zVyLyCitExpensePackPeriod,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: zAccountingRegime,
    citEvidence: z.strictObject({
      monthsCovered: z.array(z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/)).min(1).max(3),
      scannedDocumentCount: z.number().int().nonnegative(),
      flaggedInvoiceCount: z.number().int().nonnegative(),
      completeInvoiceCount: z.number().int().nonnegative(),
      pendingReviewInvoiceCount: z.number().int().nonnegative(),
      waitingClientInvoiceCount: z.number().int().nonnegative(),
      incompleteInvoiceCount: z.number().int().nonnegative(),
      totalRequiredItems: z.number().int().nonnegative(),
      uploadedItemCount: z.number().int().nonnegative(),
      receivedPendingReviewItemCount: z.number().int().nonnegative(),
      waitingClientItemCount: z.number().int().nonnegative(),
      missingItemCount: z.number().int().nonnegative(),
      totalCitExposure: zVyLyDecimalAmount,
      citRate: z.string().regex(/^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/),
      sourceTruncated: z.boolean(),
      categories: z.array(zVyLyCitEvidenceCategoryCountItem).max(VY_LY_CIT_EVIDENCE_CATEGORIES_MAX),
    }),
    expenseVariance: z.strictObject({
      month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/),
      previousMonth: z.string().regex(/^(?:1999|20\d{2})-(?:0[1-9]|1[0-2])$/),
      thresholdAmount: zVyLyDecimalAmount,
      thresholdPercent: z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/),
      missingPrevious: z.boolean(),
      missingAverage: z.boolean(),
      moreFlagged: z.number().int().nonnegative(),
      lines: z.array(zVyLyExpenseVarianceBriefItem).max(VY_LY_EXPENSE_VARIANCE_ITEMS_MAX),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('working_capital_and_inventory_health_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    period: zLedgerPeriod,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    regime: zAccountingRegime,
    workingCapital: z.strictObject({
      periodDays: z.number().int().positive(),
      dsoDays: z.string().max(32).nullable(),
      dpoDays: z.string().max(32).nullable(),
      dioDays: z.string().max(32).nullable(),
      netWorkingCapitalGapDays: z.string().max(32).nullable(),
      cashConversionCycleDays: z.string().max(32).nullable(),
      cccIncludesInventory: z.boolean(),
      dpoDenominatorSource: zWorkingCapitalDpoDenominatorSource,
      closingAr: zVyLySignedDecimalAmount,
      closingAp: zVyLySignedDecimalAmount,
      arOverdueTotal: zVyLyDecimalAmount,
      arOverdueSharePct: z.string().max(24),
      apOverdueTotal: zVyLyDecimalAmount,
      apOverdueSharePct: z.string().max(24),
      concentration: z.strictObject({
        customerArTop1SharePct: z.string().max(24),
        customerArTop3SharePct: z.string().max(24),
        customerArFlagReason: zWorkingCapitalConcentrationFlagReason,
        customerArPartyCount: z.number().int().nonnegative(),
        customerRevenueTop1SharePct: z.string().max(24),
        customerRevenueTop3SharePct: z.string().max(24),
        customerRevenueFlagReason: zWorkingCapitalConcentrationFlagReason,
        customerRevenuePartyCount: z.number().int().nonnegative(),
        supplierApTop1SharePct: z.string().max(24),
        supplierApTop3SharePct: z.string().max(24),
        supplierApFlagReason: zWorkingCapitalConcentrationFlagReason,
        supplierApPartyCount: z.number().int().nonnegative(),
        anyHighConcentration: z.boolean(),
      }),
      watchlist: z.strictObject({
        totalCount: z.number().int().nonnegative(),
        criticalCount: z.number().int().nonnegative(),
        marginPressureCount: z.number().int().nonnegative(),
        totalOverdue: zVyLyDecimalAmount,
        truncated: z.boolean(),
      }),
      truncated: z.boolean(),
    }),
    inventoryHealth: z.strictObject({
      costingMethod: zStockCostingMethod,
      glInventoryGross: zVyLySignedDecimalAmount,
      glInventoryNet: zVyLySignedDecimalAmount,
      existingProvision: zVyLySignedDecimalAmount,
      negative2294Anomaly: z.boolean(),
      glSubledgerMismatch: z.boolean(),
      reconciliationGap156: zVyLySignedDecimalAmount,
      waitingShortage1381: zVyLySignedDecimalAmount,
      dioDays: z.string().max(32).nullable(),
      positiveSkuCount: z.number().int().nonnegative(),
      positiveStockValue: zVyLyDecimalAmount,
      slowDeadTotalCount: z.number().int().nonnegative(),
      slowDeadTotalValue: zVyLyDecimalAmount,
      stagnantAndDeadValue: zVyLyDecimalAmount,
      dead180PlusValue: zVyLyDecimalAmount,
      neverSoldCount: z.number().int().nonnegative(),
      neverSoldValue: zVyLyDecimalAmount,
      slow6089Count: z.number().int().nonnegative(),
      slow6089Value: zVyLyDecimalAmount,
      stagnant90179Count: z.number().int().nonnegative(),
      stagnant90179Value: zVyLyDecimalAmount,
      dead180PlusCount: z.number().int().nonnegative(),
      cogsHealthStatus: zInventoryCogsHealthStatus,
      negativeStockCount: z.number().int().nonnegative(),
      unpricedCount: z.number().int().nonnegative(),
      estimatedUnderstatedCogs: zVyLyDecimalAmount,
      unpostedProvisionalCogs: zVyLySignedDecimalAmount,
      unclosedMonthCount: z.number().int().nonnegative(),
      provision: z.strictObject({
        legalCitationId: z.string().max(64).nullable(),
        proposalTag: z.string().min(1).max(40),
        hasPendingProposal: z.boolean(),
        expenseAccount: zInventoryProvisionExpenseAccount,
        provisionAccount: zInventoryProvisionContraAccount,
        existingBalance: zVyLySignedDecimalAmount,
        stagnantAndDeadValue: zVyLyDecimalAmount,
        dead180PlusValue: zVyLyDecimalAmount,
        readyForProposal: z.boolean(),
        periodLockedForAsOf: z.boolean(),
        hasNegativeStock: z.boolean(),
        hasUnpricedMoves: z.boolean(),
        hasUnclosedPriorPeriods: z.boolean(),
        hasWaitingShortage1381: z.boolean(),
        negative2294Anomaly: z.boolean(),
      }),
      itemsScanned: z.number().int().nonnegative(),
      itemsTruncated: z.boolean(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('tax_filing_and_purchase_reconcile_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    period: zVatPeriod,
    citQuarter: z.string().regex(/^(20\d{2}|2100)-Q[1-4]$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: zLocalizationPack,
    regime: zAccountingRegime,
    vnTaxScanSkipped: z.boolean(),
    missingInvoices: z.strictObject({
      skippedReason: zVyLyTaxScanSkipReason.nullable(),
      periodsScanned: z.number().int().nonnegative(),
      periodsSkippedTooLarge: z.number().int().nonnegative(),
      listDoneCount: z.number().int().nonnegative(),
      missingCount: z.number().int().nonnegative(),
      missingTotal: zVyLyDecimalAmount,
      missingTotalUnknownCount: z.number().int().nonnegative(),
    }),
    citEstimate: z.strictObject({
      skippedReason: zVyLyCitEstimateSkipReason.nullable(),
      quarterEnded: z.boolean().nullable(),
      profitYtd: zVyLySignedDecimalAmount.nullable(),
      profitQuarter: zVyLySignedDecimalAmount.nullable(),
      ratePercent: z.string().max(16).nullable(),
      estimateYtd: zVyLyDecimalAmount.nullable(),
      estimateQuarter: zVyLySignedDecimalAmount.nullable(),
      booked3334YearCredit: zVyLySignedDecimalAmount.nullable(),
      booked3334Balance: zVyLySignedDecimalAmount.nullable(),
      priorYearTrueUps: zVyLySignedDecimalAmount.nullable(),
      toBook: zVyLySignedDecimalAmount.nullable(),
    }),
    fct: z.strictObject({
      skippedReason: zVyLyTaxScanSkipReason.nullable(),
      draftCount: z.number().int().nonnegative(),
      postedCount: z.number().int().nonnegative(),
      voidedCount: z.number().int().nonnegative(),
      assessedTaxTotal: zVyLyDecimalAmount,
      assessedCitTotal: zVyLyDecimalAmount,
      assessedVatTotal: zVyLyDecimalAmount,
      unassessedCandidateCount: z.number().int().nonnegative(),
      unassessedCandidateTotal: zVyLyDecimalAmount,
      filingStatus: zTaxFilingLifecycleState,
    }),
    receipts: z.strictObject({
      storedKindCount: z.number().int().min(0).max(VY_LY_TAX_FILING_RETURN_KINDS_MAX),
      totalKindCount: z.literal(7),
      statuses: z.array(zVyLyTaxFilingReceiptStatusItem).length(VY_LY_TAX_FILING_RETURN_KINDS_MAX),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
    autoFilingAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('close_intelligence_and_cap_guard_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    month: zCloseMonth,
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: zLocalizationPack,
    regime: zAccountingRegime,
    varianceMemo: z.strictObject({
      status: z.enum(['ok', 'no_data']),
      hasData: z.boolean(),
      skippedReason: z.enum(['period_too_large']).nullable(),
      materialCount: z.number().int().nonnegative(),
      moderateCount: z.number().int().nonnegative(),
      alignedCount: z.number().int().nonnegative(),
      zeroBaselineCount: z.number().int().nonnegative(),
      missingSourceCount: z.number().int().nonnegative(),
      totalCount: z.number().int().nonnegative(),
      maxAbsDeltaAmount: zVyLyDecimalAmount,
      flaggedItems: z.array(zVyLyVarianceMemoFlaggedItem).max(VY_LY_VARIANCE_FLAGGED_MAX),
    }),
    cashflowTaxTrends: z.strictObject({
      status: z.enum(['ok', 'no_data']),
      hasData: z.boolean(),
      lookbackMonths: zVyLyCloseIntelLookback,
      windowStartPeriod: zCloseMonth,
      windowEndPeriod: zCloseMonth,
      periodsInWindow: z.number().int().min(3).max(6),
      periodsWithData: z.number().int().nonnegative(),
      highCount: z.number().int().nonnegative(),
      mediumCount: z.number().int().nonnegative(),
      lowCount: z.number().int().nonnegative(),
      totalAlertCount: z.number().int().nonnegative(),
      maxNegativeNetStreak: z.number().int().nonnegative(),
      currentNegativeNetStreak: z.number().int().nonnegative(),
      latestEndingCash: zVyLySignedDecimalAmount.nullable(),
      totalNetCashflow: zVyLySignedDecimalAmount.nullable(),
      totalVatPayable: zVyLyDecimalAmount.nullable(),
      latestDsoDays: z.string().max(32).nullable(),
      latestDpoDays: z.string().max(32).nullable(),
      alertCodes: z.array(zVyLyTrendAlertCode).max(VY_LY_TREND_ALERT_CODES.length),
    }),
    closeSummary: z.strictObject({
      dataCompleteness: zVyLyCloseSummaryCompleteness,
      skippedReason: z.enum(['period_too_large']).nullable(),
      revenueTotal: zVyLySignedDecimalAmount.nullable(),
      otherIncomeTotal: zVyLySignedDecimalAmount.nullable(),
      cogsOrExpenseTotal: zVyLySignedDecimalAmount.nullable(),
      interimProfitLoss: zVyLySignedDecimalAmount.nullable(),
      vatPayable: zVyLyDecimalAmount.nullable(),
      vatCreditCarriedForward: zVyLyDecimalAmount.nullable(),
      pitPayable: zVyLyDecimalAmount.nullable(),
      citPayable: zVyLyDecimalAmount.nullable(),
      fctPayable: zVyLyDecimalAmount.nullable(),
      totalTaxPayable: zVyLyDecimalAmount.nullable(),
      periodLocked: z.boolean(),
      riskBand: z.enum(TAX_RISK_BAND_VALUES),
      hardBlockers: z.number().int().nonnegative(),
      highCount: z.number().int().nonnegative(),
      mediumCount: z.number().int().nonnegative(),
      filingStatus: zTaxFilingLifecycleState,
      missingSourceCount: z.number().int().nonnegative(),
      internalWarningCount: z.number().int().nonnegative(),
      draftSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    }),
    capitalizationGuard: z.strictObject({
      totalCandidates: z.number().int().nonnegative(),
      tscdCount: z.number().int().nonnegative(),
      prepaidCount: z.number().int().nonnegative(),
      totalAtRisk: zVyLyDecimalAmount,
      tscdExposure: zVyLyDecimalAmount,
      prepaidExposure: zVyLyDecimalAmount,
      tscdThreshold: zVyLyDecimalAmount,
      prepaidMinThreshold: zVyLyDecimalAmount,
      truncated: z.boolean(),
    }),
    tbRollForward: z.strictObject({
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
      anyTruncated: z.boolean(),
      attentionAccounts: z.array(zVyLyTbAttentionAccountItem).max(VY_LY_TB_ATTENTION_MAX),
    }),
    stockClose1381: z.strictObject({
      balance1381: zVyLySignedDecimalAmount,
      applies: z.boolean(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
    autoFilingAllowed: z.literal(false),
  }),
  z.strictObject({
    source: z.literal('vy_to_ly'),
    draftType: z.literal('reconciliation_requests_and_sync_health_pack'),
    legalEntityId: zId,
    dispatchKey: zVyLyDispatchKey,
    dispatchRequestHash: z.string().regex(/^[0-9a-f]{64}$/),
    asOfDate: zLocalDate,
    currency: z.string().regex(/^[A-Z]{3}$/),
    localizationPack: zLocalizationPack,
    regime: zAccountingRegime,
    balanceConfirmations: z.strictObject({
      totalCount: z.number().int().nonnegative(),
      draftCount: z.number().int().nonnegative(),
      sentCount: z.number().int().nonnegative(),
      viewedCount: z.number().int().nonnegative(),
      confirmedCount: z.number().int().nonnegative(),
      disputedCount: z.number().int().nonnegative(),
      cancelledCount: z.number().int().nonnegative(),
      triageNoneCount: z.number().int().nonnegative(),
      triagePendingCount: z.number().int().nonnegative(),
      triageCompletedCount: z.number().int().nonnegative(),
      triageFailedCount: z.number().int().nonnegative(),
      agedOver7dCount: z.number().int().nonnegative(),
    }),
    documentRequests: z.strictObject({
      totalCount: z.number().int().nonnegative(),
      openCount: z.number().int().nonnegative(),
      overdueCount: z.number().int().nonnegative(),
      reminderDueCount: z.number().int().nonnegative(),
      completedCount: z.number().int().nonnegative(),
      cancelledCount: z.number().int().nonnegative(),
      totalItemCount: z.number().int().nonnegative(),
      pendingItemCount: z.number().int().nonnegative(),
      receivedPendingReviewCount: z.number().int().nonnegative(),
      matchedItemCount: z.number().int().nonnegative(),
      waivedItemCount: z.number().int().nonnegative(),
    }),
    einvoiceNotices: z.strictObject({
      applies: z.boolean(),
      totalCount: z.number().int().nonnegative(),
      pendingAnyCount: z.number().int().nonnegative(),
      buyerNoticeTodoCount: z.number().int().nonnegative(),
      formTodoCount: z.number().int().nonnegative(),
      completedCount: z.number().int().nonnegative(),
    }),
    misaAmisSync: z.strictObject({
      totalCount: z.number().int().nonnegative(),
      queuedCount: z.number().int().nonnegative(),
      sendingCount: z.number().int().nonnegative(),
      sentCount: z.number().int().nonnegative(),
      acceptedCount: z.number().int().nonnegative(),
      refusedCount: z.number().int().nonnegative(),
      ambiguousCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      agedAmbiguousOver3dCount: z.number().int().nonnegative(),
    }),
    reviewBrief: z.string().max(600).nullable(),
    totalAmount: zVyLyDecimalAmount,
    itemCount: z.number().int().nonnegative(),
    taintedAiInput: z.boolean(),
    requiresHumanApproval: z.literal(true),
    outboundSendAllowed: z.literal(false),
    ledgerPostAllowed: z.literal(false),
    bankTransferAllowed: z.literal(false),
    autoFilingAllowed: z.literal(false),
  }),
]);
export type VyLyDraftAckPayload = z.infer<typeof zVyLyDraftAckPayload>;

export const zVyLyDispatchResult = z.strictObject({
  kind: zVyLyDispatchKind,
  status: zVyLyDispatchStatus,
  legalEntityId: zId,
  idempotencyKey: zVyLyDispatchKey,
  packKey: z.string().max(160).nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  itemCount: z.number().int().nonnegative(),
  totalAmount: zVyLyDecimalAmount,
  createdProposalIds: z.array(zId).max(120),
  reusedProposalIds: z.array(zId).max(120),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  postedEntriesCreated: z.literal(0),
  outboundSendsCreated: z.literal(0),
  bankTransfersCreated: z.literal(0),
  requiresHumanApproval: z.literal(true),
  tainted: z.boolean(),
});
export type VyLyDispatchResult = z.infer<typeof zVyLyDispatchResult>;

export const zVyLyReadinessResult = z.strictObject({
  coworkerKey: z.literal('finance'),
  readiness: zVyLyReadinessStatus,
  appEnabled: z.boolean(),
  billingEntitled: z.boolean(),
  killSwitched: z.boolean(),
  actionHintVi: z.string().min(1).max(300),
  actionHintEn: z.string().min(1).max(300),
  readTools: z.array(zLyOpsToolName).max(16),
});
export type VyLyReadinessResult = z.infer<typeof zVyLyReadinessResult>;

export const zVyLyDispatchAiStatus = z.enum(['used', 'off', 'budget', 'failed']);
export type VyLyDispatchAiStatus = z.infer<typeof zVyLyDispatchAiStatus>;

export const zVyLyDispatchReadResult = z.strictObject({
  tool: zLyOpsToolName,
  result: z.unknown(),
});
export type VyLyDispatchReadResult = z.infer<typeof zVyLyDispatchReadResult>;

export const zVyLyDispatchRpcInput = z
  .strictObject({
    taskText: z.string().trim().max(600).default(''),
    idempotencyKey: zVyLyDispatchKey,
    legalEntityId: zId.optional(),
    language: z.enum(['vi', 'en']).optional(),
    todayIso: zLocalDate.optional(),
    defaultMonth: zCloseMonth.optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    explicitRequest: zVyLyDispatchInput.optional(),
    runReadPrecheck: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.explicitRequest === undefined && v.taskText.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide either taskText or explicitRequest',
        path: ['taskText'],
      });
    }
    if (v.explicitRequest && v.explicitRequest.idempotencyKey !== v.idempotencyKey) {
      ctx.addIssue({
        code: 'custom',
        message: 'explicitRequest.idempotencyKey must match idempotencyKey',
        path: ['explicitRequest', 'idempotencyKey'],
      });
    }
    if (
      v.explicitRequest &&
      v.legalEntityId &&
      v.explicitRequest.legalEntityId?.toLowerCase() !== v.legalEntityId.toLowerCase()
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'explicitRequest.legalEntityId must match legalEntityId',
        path: ['explicitRequest', 'legalEntityId'],
      });
    }
  });
export type VyLyDispatchRpcInput = z.infer<typeof zVyLyDispatchRpcInput>;

export const zVyLyDispatchLookupRpcInput = z.strictObject({
  idempotencyKey: zVyLyDispatchKey,
  legalEntityId: zId.optional(),
  expectedRequest: zVyLyDispatchInput.optional(),
});
export type VyLyDispatchLookupRpcInput = z.infer<typeof zVyLyDispatchLookupRpcInput>;

export const zVyLyDispatchRpcOutcome = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('unhired'),
    dispatched: z.literal(false),
    ai: z.literal('off'),
    actionHintVi: z.string().min(1).max(300),
    actionHintEn: z.string().min(1).max(300),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
  }),
  z.strictObject({
    status: z.literal('disabled'),
    dispatched: z.literal(false),
    ai: z.literal('off'),
    actionHintVi: z.string().min(1).max(300),
    actionHintEn: z.string().min(1).max(300),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
  }),
  z.strictObject({
    status: z.literal('no_match'),
    dispatched: z.literal(false),
    ai: zVyLyDispatchAiStatus,
    rationale: z.string().max(300),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
  }),
  z.strictObject({
    status: z.literal('prepared'),
    dispatched: z.literal(true),
    ai: zVyLyDispatchAiStatus,
    killSwitched: z.boolean(),
    rationale: z.string().max(300),
    tainted: z.boolean(),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
    cashRiskNote: z.string().max(600).nullable().optional(),
    taxRiskExplanationNote: z.string().max(600).nullable().optional(),
    result: zVyLyDispatchResult,
  }),
  z.strictObject({
    status: z.literal('reused'),
    dispatched: z.literal(true),
    ai: zVyLyDispatchAiStatus,
    killSwitched: z.boolean(),
    rationale: z.string().max(300),
    tainted: z.boolean(),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
    cashRiskNote: z.string().max(600).nullable().optional(),
    taxRiskExplanationNote: z.string().max(600).nullable().optional(),
    result: zVyLyDispatchResult,
  }),
  z.strictObject({
    status: z.literal('empty'),
    dispatched: z.literal(true),
    ai: zVyLyDispatchAiStatus,
    killSwitched: z.boolean(),
    rationale: z.string().max(300),
    tainted: z.boolean(),
    readResults: z.array(zVyLyDispatchReadResult).max(3),
    cashRiskNote: z.string().max(600).nullable().optional(),
    taxRiskExplanationNote: z.string().max(600).nullable().optional(),
    result: zVyLyDispatchResult,
  }),
]);
export type VyLyDispatchRpcOutcome = z.infer<typeof zVyLyDispatchRpcOutcome>;
