// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the Unified Month-End Close Hub (Wave 64c, Refs #7891):
// deterministic AI-off fallback ranking, decimal-safe Managerial P&L sorting/filtering,
// client-side SHA-256 hashing for electronic filing receipts, and base64 download decoding.
import { money } from '@ludy/l10n-vn';
import type {
  ManagerialPnlChannelRow,
  ManagerialPnlCustomerRow,
  ManagerialPnlSkuRow,
  TaxFilingLifecycleState,
  TaxRiskAuditOut,
  TaxRiskPairKeyContract,
  TaxRiskPairSummaryContract,
  TaxRiskSeverityContract,
} from '@ludy/kernel-contract';

export const MONTH_END_HUB_TABS = ['checklist', 'cross_audit', 'managerial_pnl', 'receipts', 'dossier', 'period_review'] as const;
export type MonthEndHubTab = (typeof MONTH_END_HUB_TABS)[number];

const MONTH_PARAM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Extracts a valid `YYYY-MM` month from URL query params (e.g. `?month=2026-11`). */
export function resolveMonthEndHubMonth(searchStr?: string): string | null {
  const search = searchStr !== undefined ? searchStr : typeof window !== 'undefined' ? window.location.search : '';
  if (!search) return null;
  const candidate = new URLSearchParams(search).get('month')?.trim();
  return candidate && MONTH_PARAM_RE.test(candidate) ? candidate : null;
}

/** Extracts a valid Month-End Hub tab from a URL hash (e.g. `#receipts` or `receipts`). */
export function resolveMonthEndHashTab(hashStr?: string): MonthEndHubTab | null {
  const raw = hashStr !== undefined ? hashStr : typeof window !== 'undefined' ? window.location.hash : '';
  const clean = raw.replace(/^#/, '').trim();
  if (clean && (MONTH_END_HUB_TABS as readonly string[]).includes(clean)) {
    return clean as MonthEndHubTab;
  }
  return null;
}

/**
 * Resolves the initial Month-End Hub tab from URL hash (e.g. `#receipts`) or `?tab=...` query param.
 * An explicit valid hash target takes precedence so deep links like `#receipts` always open their tab.
 */
export function resolveMonthEndHubTab(searchStr?: string, hashStr?: string): MonthEndHubTab {
  const hashTab = resolveMonthEndHashTab(hashStr);
  if (hashTab) return hashTab;
  const search = searchStr !== undefined ? searchStr : typeof window !== 'undefined' ? window.location.search : '';
  if (search) {
    const candidate = new URLSearchParams(search).get('tab');
    if (candidate && (MONTH_END_HUB_TABS as readonly string[]).includes(candidate)) {
      return candidate as MonthEndHubTab;
    }
  }
  return 'cross_audit';
}

export const MANAGERIAL_PNL_DIMENSIONS = ['channel', 'sku', 'customer'] as const;
export type ManagerialPnlDimension = (typeof MANAGERIAL_PNL_DIMENSIONS)[number];

export const MANAGERIAL_PNL_SORT_KEYS = ['netRevenue', 'cogs', 'grossProfit', 'grossMarginPct'] as const;
export type ManagerialPnlSortKey = (typeof MANAGERIAL_PNL_SORT_KEYS)[number];
export type SortDirection = 'asc' | 'desc';

export type MonthEndActionKey =
  | TaxRiskPairKeyContract
  | 'file_vat_return'
  | 'upload_filing_receipt'
  | 'lock_period';

export interface DeterministicFallbackAction {
  actionKey: MonthEndActionKey;
  severity: TaxRiskSeverityContract | null;
  hardBlocker: boolean;
  findingCount: number;
}

const PAIR_ORDER: Record<TaxRiskPairKeyContract, number> = {
  invoices_vat: 0,
  vat_ledger: 1,
  bank_cash_arap: 2,
  payroll_ledger: 3,
  stock_ledger: 4,
  cash_threshold_unusual: 5,
  cit_deductibility_provisional: 6,
};

/** Sums the monetary discrepancy amounts across a pair's findings using decimal.js (never JS floats). */
export function pairTotalDiffAmount(pair: TaxRiskPairSummaryContract): string | null {
  let hasAmount = false;
  let total = money(0);
  for (const finding of pair.findings) {
    if (finding.amount === null) continue;
    hasAmount = true;
    total = total.plus(money(finding.amount).abs());
  }
  return hasAmount ? total.toFixed(0) : null;
}

/**
 * True when Decree 441/2026/ND-CP scan hit its period row cap on an applicable Pair 7 audit.
 */
export function isAuditDecree441Truncated(audit: TaxRiskAuditOut | undefined): boolean {
  if (!audit) return false;
  if (!audit.decree441Truncated && !audit.decree441Scan?.truncated) return false;
  return audit.pairs.some(
    (pair) => pair.key === 'cit_deductibility_provisional' && pair.status !== 'not_applicable',
  );
}

/**
 * Deterministic top 1-3 actions when Ly AI is off, out of budget, busy, or refused.
 * Ranked strictly by (hardBlocker DESC, high DESC, medium DESC, pairOrder ASC), then filing/lock steps.
 */
export function buildDeterministicMonthEndActions(
  audit: TaxRiskAuditOut | undefined,
  filingStatus: TaxFilingLifecycleState | null,
  options?: { isGlobalOrg?: boolean | undefined },
): DeterministicFallbackAction[] {
  if (audit && (audit.hasData === false || audit.riskBand === 'no_data')) {
    const onboarding: DeterministicFallbackAction[] = [
      {
        actionKey: 'bank_cash_arap',
        severity: null,
        hardBlocker: false,
        findingCount: 0,
      },
    ];
    if (!options?.isGlobalOrg) {
      onboarding.push({
        actionKey: 'invoices_vat',
        severity: null,
        hardBlocker: false,
        findingCount: 0,
      });
    }
    return onboarding;
  }

  const actions: DeterministicFallbackAction[] = [];

  if (audit) {
    const openPairs = audit.pairs
      .filter((pair) => pair.status === 'finding' && pair.findings.length > 0)
      .map((pair) => {
        const hardBlocker = pair.findings.some((f) => f.hardBlocker);
        const highCount = pair.findings.filter((f) => f.severity === 'high').length;
        const mediumCount = pair.findings.filter((f) => f.severity === 'medium').length;
        return {
          pair,
          hardBlocker,
          highCount,
          mediumCount,
          order: PAIR_ORDER[pair.key],
        };
      })
      .sort((a, b) => {
        if (a.hardBlocker !== b.hardBlocker) return a.hardBlocker ? -1 : 1;
        if (a.highCount !== b.highCount) return b.highCount - a.highCount;
        if (a.mediumCount !== b.mediumCount) return b.mediumCount - a.mediumCount;
        return a.order - b.order;
      });

    for (const item of openPairs.slice(0, 3)) {
      actions.push({
        actionKey: item.pair.key,
        severity: item.pair.highestSeverity,
        hardBlocker: item.hardBlocker,
        findingCount: item.pair.findings.length,
      });
    }
  }

  if (
    actions.length < 3 &&
    isAuditDecree441Truncated(audit) &&
    !actions.some((action) => action.actionKey === 'cit_deductibility_provisional')
  ) {
    actions.push({
      actionKey: 'cit_deductibility_provisional',
      severity: 'medium',
      hardBlocker: false,
      findingCount: 0,
    });
  }

  if (actions.length < 3 && filingStatus === 'not_filed') {
    actions.push({
      actionKey: 'file_vat_return',
      severity: 'medium',
      hardBlocker: false,
      findingCount: 1,
    });
  }
  if (actions.length < 3 && filingStatus === 'filed') {
    actions.push({
      actionKey: 'upload_filing_receipt',
      severity: 'low',
      hardBlocker: false,
      findingCount: 1,
    });
  }
  if (actions.length === 0) {
    actions.push({
      actionKey: 'lock_period',
      severity: null,
      hardBlocker: false,
      findingCount: 0,
    });
  }

  return actions.slice(0, 3);
}

export interface SortablePnlMetrics {
  netRevenue: string;
  cogs: string;
  grossProfit: string;
  grossMarginPct: string | null;
}

function compareDecimalStrings(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return money(a).comparedTo(money(b));
}

function isTrailingRollupRow(row: ManagerialPnlChannelRow | ManagerialPnlSkuRow | ManagerialPnlCustomerRow): boolean {
  if ('channel' in row) return row.channel === 'unattributed';
  return row.kind !== 'item' && row.kind !== 'customer';
}

/**
 * Sorts Managerial P&L breakdown rows using exact decimal comparison while keeping
 * unattributed / other reconciliation rows pinned at the bottom for B02 tie-out clarity.
 */
export function sortManagerialPnlRows<T extends (ManagerialPnlChannelRow | ManagerialPnlSkuRow | ManagerialPnlCustomerRow) & SortablePnlMetrics>(
  rows: readonly T[],
  sortKey: ManagerialPnlSortKey,
  direction: SortDirection,
): T[] {
  const dir = direction === 'asc' ? 1 : -1;
  return rows.toSorted((a, b) => {
    const aRollup = isTrailingRollupRow(a);
    const bRollup = isTrailingRollupRow(b);
    if (aRollup !== bRollup) return aRollup ? 1 : -1;
    const cmp = compareDecimalStrings(a[sortKey], b[sortKey]);
    return cmp * dir;
  });
}

export function filterManagerialPnlRows<T extends ManagerialPnlChannelRow | ManagerialPnlSkuRow | ManagerialPnlCustomerRow>(
  rows: readonly T[],
  search: string,
  channelLabel?: (channel: ManagerialPnlChannelRow['channel']) => string,
): T[] {
  const q = search.trim().toLowerCase();
  if (!q) return [...rows];
  return rows.filter((row) => {
    if ('channel' in row) {
      const label = channelLabel ? channelLabel(row.channel) : row.channel;
      return row.channel.toLowerCase().includes(q) || label.toLowerCase().includes(q);
    }
    if ('skuCode' in row) {
      return row.itemName.toLowerCase().includes(q) || (row.skuCode?.toLowerCase().includes(q) ?? false);
    }
    return row.customerName.toLowerCase().includes(q);
  });
}

export async function computeFileSha256Hex(file: Blob): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function decodeBase64ToBlob(base64: string, contentType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: contentType });
}

export function shortSha256(hash: string): string {
  if (hash.length <= 16) return hash;
  return `${hash.slice(0, 8)}...${hash.slice(-8)}`;
}

export function resolveReceiptContentType(file: File): 'application/pdf' | 'application/xml' | 'text/xml' | null {
  const type = file.type.trim().toLowerCase();
  if (type === 'application/pdf' || type === 'application/xml' || type === 'text/xml') {
    return type;
  }
  const lower = file.name.trim().toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.xml')) return 'application/xml';
  return null;
}
