// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain logic for MISA-style Risk Control hub (Wave 70a, Issue #8125).
// All money comparisons and sums use decimal.js via @ludy/l10n-vn; all helpers are linear O(n).
import {
  RISK_CONTROL_DEFAULT_STALE_DAYS,
  RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND,
  type FinanceRiskControlSummary,
  type RiskControlDuplicateInvoiceGroup,
  type RiskControlHighValueMissingTaxCodeItem,
  type RiskControlSeverityCounts,
  type RiskControlStaleProposalItem,
  type RiskControlStatus,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

const MS_PER_DAY = 86_400_000;

export interface RiskControlPurchaseDocInput {
  readonly documentId: string;
  readonly partyId: string;
  readonly partyName: string;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly total: string;
  readonly currency: string;
  readonly taxCode: string | null;
  readonly voided?: boolean | undefined;
}

export interface RiskControlProposalInput {
  readonly proposalId: string;
  readonly command: string;
  readonly title: string;
  readonly createdAt: string;
}

export interface EvaluateRiskControlInput {
  readonly legalEntityId: string;
  readonly month: string;
  readonly purchaseDocs: readonly RiskControlPurchaseDocInput[];
  readonly pendingProposals: readonly RiskControlProposalInput[];
  readonly asOfIso: string;
  readonly staleDays?: number | undefined;
  readonly highValueThresholdVnd?: string | undefined;
}

export function normalizeRiskInvoiceNumber(raw: string): string {
  return raw.trim().replace(/\s+/g, '').toUpperCase();
}

export function findDuplicateSupplierInvoices(
  docs: readonly RiskControlPurchaseDocInput[],
): RiskControlDuplicateInvoiceGroup[] {
  const buckets = new Map<
    string,
    {
      partyId: string;
      partyName: string;
      normalizedInvoiceNumber: string;
      invoiceNumberDisplay: string;
      documentIds: string[];
      total: ReturnType<typeof money>;
      latestInvoiceDate: string;
    }
  >();

  for (const doc of docs) {
    if (doc.voided === true) continue;
    const normalized = normalizeRiskInvoiceNumber(doc.invoiceNumber);
    if (normalized === '') continue;
    const key = `${doc.partyId}::${normalized}`;
    const amount = money(doc.total);
    const existing = buckets.get(key);
    if (existing) {
      existing.documentIds.push(doc.documentId);
      existing.total = existing.total.plus(amount);
      if (doc.invoiceDate > existing.latestInvoiceDate) {
        existing.latestInvoiceDate = doc.invoiceDate;
      }
    } else {
      buckets.set(key, {
        partyId: doc.partyId,
        partyName: doc.partyName,
        normalizedInvoiceNumber: normalized,
        invoiceNumberDisplay: doc.invoiceNumber.trim(),
        documentIds: [doc.documentId],
        total: amount,
        latestInvoiceDate: doc.invoiceDate,
      });
    }
  }

  const groups: RiskControlDuplicateInvoiceGroup[] = [];
  for (const bucket of buckets.values()) {
    if (bucket.documentIds.length < 2) continue;
    groups.push({
      partyId: bucket.partyId,
      partyName: bucket.partyName,
      normalizedInvoiceNumber: bucket.normalizedInvoiceNumber,
      invoiceNumberDisplay: bucket.invoiceNumberDisplay,
      count: bucket.documentIds.length,
      totalAmount: canonical(bucket.total),
      documentIds: bucket.documentIds,
      latestInvoiceDate: bucket.latestInvoiceDate,
      severity: 'high',
    });
  }

  groups.sort((a, b) => {
    if (a.latestInvoiceDate !== b.latestInvoiceDate) {
      return b.latestInvoiceDate.localeCompare(a.latestInvoiceDate);
    }
    if (a.partyName !== b.partyName) {
      return a.partyName.localeCompare(b.partyName);
    }
    return a.normalizedInvoiceNumber.localeCompare(b.normalizedInvoiceNumber);
  });

  return groups;
}

export function findHighValueMissingTaxCode(
  docs: readonly RiskControlPurchaseDocInput[],
  thresholdVnd: string = RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND,
): RiskControlHighValueMissingTaxCodeItem[] {
  const threshold = money(thresholdVnd);
  const flagged: RiskControlHighValueMissingTaxCodeItem[] = [];

  for (const doc of docs) {
    if (doc.voided === true) continue;
    const hasTaxCode = doc.taxCode !== null && doc.taxCode.trim().length > 0;
    if (hasTaxCode) continue;
    const total = money(doc.total);
    if (total.lessThan(threshold)) continue;
    flagged.push({
      documentId: doc.documentId,
      partyId: doc.partyId,
      partyName: doc.partyName,
      invoiceNumber: doc.invoiceNumber.trim(),
      invoiceDate: doc.invoiceDate,
      total: canonical(total),
      currency: doc.currency,
      severity: 'high',
    });
  }

  flagged.sort((a, b) => {
    if (a.invoiceDate !== b.invoiceDate) {
      return b.invoiceDate.localeCompare(a.invoiceDate);
    }
    return a.documentId.localeCompare(b.documentId);
  });

  return flagged;
}

export function findStalePendingProposals(
  proposals: readonly RiskControlProposalInput[],
  asOfIso: string,
  staleDays: number = RISK_CONTROL_DEFAULT_STALE_DAYS,
): RiskControlStaleProposalItem[] {
  const asOfMs = Date.parse(asOfIso);
  if (Number.isNaN(asOfMs)) return [];
  const thresholdDays = Math.max(1, Math.floor(staleDays));
  const items: RiskControlStaleProposalItem[] = [];

  for (const proposal of proposals) {
    if (!proposal.command.startsWith('finance.')) continue;
    const createdMs = Date.parse(proposal.createdAt);
    if (Number.isNaN(createdMs)) continue;
    const ageDays = Math.floor((asOfMs - createdMs) / MS_PER_DAY);
    if (ageDays < thresholdDays) continue;
    items.push({
      proposalId: proposal.proposalId,
      command: proposal.command,
      title: proposal.title,
      createdAt: proposal.createdAt,
      ageDays,
      severity: 'medium',
    });
  }

  items.sort((a, b) => {
    if (a.ageDays !== b.ageDays) return b.ageDays - a.ageDays;
    if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
    return a.proposalId.localeCompare(b.proposalId);
  });

  return items;
}

export function evaluateRiskControlSummary(input: EvaluateRiskControlInput): FinanceRiskControlSummary {
  const staleDays = input.staleDays ?? RISK_CONTROL_DEFAULT_STALE_DAYS;
  const duplicateInvoices = findDuplicateSupplierInvoices(input.purchaseDocs);
  const highValueMissingTaxCode = findHighValueMissingTaxCode(
    input.purchaseDocs,
    input.highValueThresholdVnd ?? RISK_CONTROL_HIGH_VALUE_THRESHOLD_VND,
  );
  const stalePendingProposals = findStalePendingProposals(input.pendingProposals, input.asOfIso, staleDays);

  const severityCounts: RiskControlSeverityCounts = { high: 0, medium: 0, low: 0 };
  for (const item of duplicateInvoices) severityCounts[item.severity] += 1;
  for (const item of highValueMissingTaxCode) severityCounts[item.severity] += 1;
  for (const item of stalePendingProposals) severityCounts[item.severity] += 1;

  const totalFindings = severityCounts.high + severityCounts.medium + severityCounts.low;
  const status: RiskControlStatus =
    totalFindings === 0 ? 'clean' : severityCounts.high > 0 ? 'critical' : 'attention';

  return {
    legalEntityId: input.legalEntityId,
    month: input.month,
    staleDays,
    status,
    severityCounts,
    totalFindings,
    duplicateInvoices,
    highValueMissingTaxCode,
    stalePendingProposals,
  };
}
