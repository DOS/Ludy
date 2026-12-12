// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract for MISA-style Risk Control hub summary (Wave 70a, Issue #8125).
import { z } from 'zod';
import { zMonth } from './journal-voucher.ts';
import { zId } from './schemas.ts';

export const RISK_CONTROL_DEFAULT_STALE_DAYS = 7;
export const RISK_CONTROL_MAX_STALE_DAYS = 90;
export const RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND = '20000000';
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
  total: z.string(),
  currency: z.string(),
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
  status: z.enum(RISK_CONTROL_STATUS_VALUES),
  severityCounts: zRiskControlSeverityCounts,
  totalFindings: z.number().int().min(0),
  duplicateInvoices: z.array(zRiskControlDuplicateInvoiceGroup),
  highValueMissingTaxCode: z.array(zRiskControlHighValueMissingTaxCodeItem),
  stalePendingProposals: z.array(zRiskControlStaleProposalItem),
});
export type FinanceRiskControlSummary = z.infer<typeof zFinanceRiskControlSummary>;
