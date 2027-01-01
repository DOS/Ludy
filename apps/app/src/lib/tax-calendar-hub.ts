// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the Unified Tax Compliance Calendar & Filing Readiness Hub (/$slug/accounting/tax-calendar; Wave 5A-2, #9887).
import { z } from 'zod';
import { money } from '@ludy/l10n-vn';
import {
  TAX_OBLIGATIONS,
  VAT_PERIOD_PATTERN,
  zId,
  zVatPeriod,
  type TaxCalendarHubItem,
  type TaxCalendarHubSummary,
  type TaxCalendarObligation,
  type TaxCalendarReadiness,
  type TaxObligation,
} from '@ludy/kernel-contract';
import { readSearch, type Defined } from './search.ts';

// Extract a valid hub year (2020..2100, matching zTaxCalendarHubInput.year) from a YYYY-MM or YYYY-Q[1-4] period key.
export function parseTaxCalendarPeriodYear(period: string | undefined): number | null {
  if (!period || !VAT_PERIOD_PATTERN.test(period)) return null;
  const year = Number(period.slice(0, 4));
  return Number.isInteger(year) && year >= 2020 && year <= 2100 ? year : null;
}

const zTaxCalendarSearch = z.object({
  period: zVatPeriod.refine((value) => parseTaxCalendarPeriodYear(value) !== null).optional().catch(undefined),
  legalEntityId: zId.transform((value) => value.toLowerCase()).optional().catch(undefined),
});
export type TaxCalendarSearch = Defined<z.output<typeof zTaxCalendarSearch>>;
export const parseTaxCalendarSearch = (search: Record<string, unknown>): TaxCalendarSearch =>
  readSearch(zTaxCalendarSearch, search);

export const TAX_CALENDAR_FILTERS = ['all', 'open', 'overdue', 'due_10d', 'fct', 'archived'] as const;
export type TaxCalendarFilter = (typeof TAX_CALENDAR_FILTERS)[number];

export type TaxCalendarDeepLink =
  | { kind: 'vat'; to: '/$slug/vat' }
  | { kind: 'fct'; to: '/$slug/accounting/fct' }
  | { kind: 'risk_control'; to: '/$slug/accounting/risk-control' }
  | { kind: 'month_end_receipts'; to: '/$slug/accounting/month-end'; hash: 'receipts' };

export interface TaxCalendarKpis {
  overdueCount: number;
  dueWithin10dCount: number;
  estimatedPayableVnd: string;
  receiptsArchivedCount: number;
}

export function isMarkableTaxObligation(obligation: TaxCalendarObligation): obligation is TaxObligation {
  return (TAX_OBLIGATIONS as readonly string[]).includes(obligation);
}

export function isOpenTaxCalendarItem(item: TaxCalendarHubItem): boolean {
  return !item.doneMarked && item.filingStatus === 'not_filed';
}

export function isDueWithin10Days(item: TaxCalendarHubItem): boolean {
  return isOpenTaxCalendarItem(item) && !item.overdue && item.daysLeft >= 0 && item.daysLeft <= 10;
}

// Compute the 4 top StatStrip KPIs from the hub summary and items without JS float arithmetic.
export function computeTaxCalendarKpis(
  items: readonly TaxCalendarHubItem[],
  summary: TaxCalendarHubSummary,
): TaxCalendarKpis {
  let dueWithin10dCount = 0;
  for (const item of items) {
    if (isDueWithin10Days(item)) dueWithin10dCount += 1;
  }
  const normalizedPayable = money(summary.estimatedOpenOutflowVnd).toFixed(0);
  return {
    overdueCount: summary.overdueCount,
    dueWithin10dCount,
    estimatedPayableVnd: normalizedPayable,
    receiptsArchivedCount: summary.receiptStoredCount,
  };
}

export function filterTaxCalendarItems(
  items: readonly TaxCalendarHubItem[],
  filter: TaxCalendarFilter,
): TaxCalendarHubItem[] {
  switch (filter) {
    case 'all':
      return [...items];
    case 'open':
      return items.filter(isOpenTaxCalendarItem);
    case 'overdue':
      return items.filter((item) => isOpenTaxCalendarItem(item) && item.overdue);
    case 'due_10d':
      return items.filter(isDueWithin10Days);
    case 'fct':
      return items.filter((item) => item.obligation === 'fct_withholding');
    case 'archived':
      return items.filter((item) => item.filingStatus === 'receipt_stored' || item.receipt !== null);
  }
}

function itemUrgencyRank(item: TaxCalendarHubItem): number {
  const open = isOpenTaxCalendarItem(item);
  if (open && item.overdue) return 0;
  if (open) return 1;
  return 2;
}

// Order: overdue open items (earliest due first), upcoming open items (earliest due first), then completed/archived (latest due first).
export function sortTaxCalendarItems(items: readonly TaxCalendarHubItem[]): TaxCalendarHubItem[] {
  return items.toSorted((a, b) => {
    const rankDiff = itemUrgencyRank(a) - itemUrgencyRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (itemUrgencyRank(a) === 2) {
      const descDue = b.dueDate.localeCompare(a.dueDate);
      if (descDue !== 0) return descDue;
    } else {
      const ascDue = a.dueDate.localeCompare(b.dueDate);
      if (ascDue !== 0) return ascDue;
    }
    return a.id.localeCompare(b.id);
  });
}

// Resolve the primary domain screen deep-link for a tax obligation or Ly priority action.
export function resolveObligationDeepLink(
  obligation: TaxCalendarObligation,
  options?: { blockerCount?: number | undefined; needsReceipt?: boolean | undefined },
): TaxCalendarDeepLink {
  if (obligation === 'vat_return') {
    return { kind: 'vat', to: '/$slug/vat' };
  }
  if (obligation === 'fct_withholding') {
    return { kind: 'fct', to: '/$slug/accounting/fct' };
  }
  if ((options?.blockerCount ?? 0) > 0) {
    return { kind: 'risk_control', to: '/$slug/accounting/risk-control' };
  }
  return { kind: 'month_end_receipts', to: '/$slug/accounting/month-end', hash: 'receipts' };
}

export function readinessBadgeVariant(
  readiness: TaxCalendarReadiness,
): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (readiness) {
    case 'blocked':
      return 'destructive';
    case 'attention':
      return 'secondary';
    case 'ready':
      return 'outline';
    case 'filed':
    case 'receipt_stored':
      return 'default';
  }
}

export function formatTaxCalendarPeriod(period: string, locale: 'vi' | 'en'): string {
  const monthMatch = /^(\d{4})-(\d{2})$/.exec(period);
  if (monthMatch) {
    const [, y, m] = monthMatch;
    return locale === 'en' ? `${m}/${y}` : `T${Number(m)}/${y}`;
  }
  const quarterMatch = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarterMatch) {
    const [, y, q] = quarterMatch;
    return locale === 'en' ? `Q${q} ${y}` : `Q${q}/${y}`;
  }
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
  if (dayMatch) {
    const [, y, m, d] = dayMatch;
    return `${d}/${m}/${y}`;
  }
  const yearMatch = /^(\d{4})$/.exec(period);
  if (yearMatch) {
    return locale === 'en' ? `Year ${yearMatch[1]}` : `Năm ${yearMatch[1]}`;
  }
  return period;
}

export function buildTaxCalendarYearOptions(todayIso: string): number[] {
  const parsed = Number(todayIso.slice(0, 4));
  const year = Number.isInteger(parsed) && parsed >= 2020 && parsed <= 2100 ? parsed : 2026;
  return [year - 1, year, year + 1];
}
