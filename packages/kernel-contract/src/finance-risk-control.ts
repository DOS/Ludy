// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract for MISA-style Risk Control hub summary (Wave 70a, Issue #8125; Audit A9, Issue #8259).
import { z } from 'zod';
import { zMonth } from './journal-voucher.ts';
import { zId } from './schemas.ts';

export const RISK_CONTROL_DEFAULT_STALE_DAYS = 7;
export const RISK_CONTROL_MAX_STALE_DAYS = 90;

// Vietnamese statutory non-cash payment thresholds (VAT included):
// - From 2025-07-01: 5,000,000 VND under Law on VAT No. 48/2024/QH15 (Article 14) and
//   Decree 181/2025/ND-CP (Article 26).
// - Before 2025-07-01: 20,000,000 VND under Decree 209/2013/ND-CP (Article 9) and
//   Circular 219/2013/TT-BTC (Article 15) (and CIT Circular 78/2014/TT-BTC Article 6,
//   amended by Circular 96/2015/TT-BTC).
export const RISK_CONTROL_THRESHOLD_EFFECTIVE_DATE = '2025-07-01';
export const RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND = '5000000';
export const RISK_CONTROL_LEGACY_HIGH_VALUE_THRESHOLD_VND = '20000000';
export const RISK_CONTROL_CURRENT_THRESHOLD_CITATION =
  'Law on VAT 48/2024/QH15 Art. 14; Decree 181/2025/ND-CP Art. 26';
export const RISK_CONTROL_LEGACY_THRESHOLD_CITATION =
  'Decree 209/2013/ND-CP Art. 9; Circular 219/2013/TT-BTC Art. 15';
export const RISK_CONTROL_ITEM_LIMIT = 200;

export const RISK_CONTROL_STATUS_VALUES = ['clean', 'attention', 'critical'] as const;
export type RiskControlStatus = (typeof RISK_CONTROL_STATUS_VALUES)[number];

export const RISK_CONTROL_SEVERITY_VALUES = ['high', 'medium', 'low'] as const;
export type RiskControlSeverity = (typeof RISK_CONTROL_SEVERITY_VALUES)[number];

export const zFinanceRiskControlSummaryInput = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  staleDays: z.number().int().min(1).max(RISK_CONTROL_MAX_STALE_DAYS).optional(),
});
export type FinanceRiskControlSummaryInput = z.infer<typeof zFinanceRiskControlSummaryInput>;

export const zRiskControlDuplicateInvoiceGroup = z.object({
  partyId: zId,
  partyName: z.string(),
  normalizedInvoiceNumber: z.string(),
  invoiceNumberDisplay: z.string(),
  count: z.number().int().min(2),
  totalAmount: z.string(),
  hasMissingExchangeRate: z.boolean(),
  documentIds: z.array(zId),
  latestInvoiceDate: z.string(),
  severity: z.enum(RISK_CONTROL_SEVERITY_VALUES),
});
export type RiskControlDuplicateInvoiceGroup = z.infer<typeof zRiskControlDuplicateInvoiceGroup>;

export const zRiskControlHighValueMissingTaxCodeItem = z.object({
  documentId: zId,
  partyId: zId,
  partyName: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: z.string(),
  /** Booked/converted VND total (kept for backward compatibility with older clients rendering VND); falls back to document face value only when missingExchangeRate is true. */
  total: z.string(),
  /** Original foreign-currency face-value total when `currency !== 'VND'` (`null` for VND invoices). */
  foreignTotal: z.string().nullable(),
  currency: z.string(),
  totalVnd: z.string().nullable(),
  exchangeRate: z.string().nullable(),
  missingExchangeRate: z.boolean(),
  appliedThresholdVnd: z.string(),
  thresholdCitation: z.string(),
  severity: z.enum(RISK_CONTROL_SEVERITY_VALUES),
});
export type RiskControlHighValueMissingTaxCodeItem = z.infer<typeof zRiskControlHighValueMissingTaxCodeItem>;

export const zRiskControlStaleProposalItem = z.object({
  proposalId: zId,
  command: z.string(),
  title: z.string(),
  createdAt: z.string(),
  ageDays: z.number().int().min(0),
  severity: z.enum(RISK_CONTROL_SEVERITY_VALUES),
});
export type RiskControlStaleProposalItem = z.infer<typeof zRiskControlStaleProposalItem>;

export const zRiskControlSeverityCounts = z.object({
  high: z.number().int().min(0),
  medium: z.number().int().min(0),
  low: z.number().int().min(0),
});
export type RiskControlSeverityCounts = z.infer<typeof zRiskControlSeverityCounts>;

export const zFinanceRiskControlSummary = z.object({
  legalEntityId: zId,
  month: zMonth,
  staleDays: z.number().int().min(1).max(RISK_CONTROL_MAX_STALE_DAYS),
  highValueThresholdVnd: z.string(),
  thresholdCitation: z.string(),
  status: z.enum(RISK_CONTROL_STATUS_VALUES),
  severityCounts: zRiskControlSeverityCounts,
  totalFindings: z.number().int().min(0),
  truncated: z.boolean(),
  purchaseInvoicesTruncated: z.boolean(),
  scannedPurchaseInvoices: z.number().int().min(0),
  totalPurchaseInvoices: z.number().int().min(0),
  staleProposalsTruncated: z.boolean(),
  scannedStaleProposals: z.number().int().min(0),
  totalStaleProposals: z.number().int().min(0),
  duplicateInvoices: z.array(zRiskControlDuplicateInvoiceGroup),
  highValueMissingTaxCode: z.array(zRiskControlHighValueMissingTaxCodeItem),
  stalePendingProposals: z.array(zRiskControlStaleProposalItem),
});
export type FinanceRiskControlSummary = z.infer<typeof zFinanceRiskControlSummary>;
