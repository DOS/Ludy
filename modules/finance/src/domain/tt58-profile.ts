// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain rules for Circular 58/2026/TT-BTC micro-enterprise profile (issue #8905, TT58-1; parent #8461).
import {
  TT58_EFFECTIVE_FLOOR,
  type MicroEnterpriseCitMethod,
  type MicroEnterpriseVatMethod,
  type Tt58IneligibleReason,
} from '@ludy/kernel-contract';

const pad = (n: number) => String(n).padStart(2, '0');

export type Tt58GroupNumber = 1 | 2 | 3 | 4;

export function assertFiscalYearEndMonth(fiscalYearEndMonth: number): void {
  if (!Number.isInteger(fiscalYearEndMonth) || fiscalYearEndMonth < 1 || fiscalYearEndMonth > 12) {
    throw new Error(`Invalid fiscalYearEndMonth: ${fiscalYearEndMonth}`);
  }
}

export function tt58FiscalYearStartMonth(fiscalYearEndMonth: number): number {
  assertFiscalYearEndMonth(fiscalYearEndMonth);
  return (fiscalYearEndMonth % 12) + 1;
}

export function isTt58FiscalYearStart(date: string, fiscalYearEndMonth: number): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const startMonth = tt58FiscalYearStartMonth(fiscalYearEndMonth);
  return date.slice(5) === `${pad(startMonth)}-01`;
}

// Earliest fiscal-year start date >= TT58_EFFECTIVE_FLOOR (2026-07-01) that is strictly after
// both `latestEffectiveFrom` and `lockedThrough` (when present).
export function earliestTt58EffectiveFrom(params: {
  fiscalYearEndMonth: number;
  latestEffectiveFrom: string | null;
  lockedThrough: string | null;
}): string {
  const startMonth = tt58FiscalYearStartMonth(params.fiscalYearEndMonth);
  const startMonthText = pad(startMonth);
  // First fiscal-year start >= 2026-07-01:
  // If startMonth >= 7 (e.g. July, October), 2026-MM-01 is >= 2026-07-01.
  // If startMonth < 7 (e.g. January, April), 2027-MM-01 is the first >= 2026-07-01.
  let year = startMonth >= 7 ? 2026 : 2027;
  const blockers = [params.latestEffectiveFrom, params.lockedThrough].filter((d): d is string => d !== null);
  const afterDate = blockers.sort().at(-1) ?? null;
  if (afterDate !== null) {
    const afterYear = Number(afterDate.slice(0, 4));
    const afterMonth = Number(afterDate.slice(5, 7));
    const afterDay = Number(afterDate.slice(8, 10));
    const candidateYear =
      afterMonth < startMonth || (afterMonth === startMonth && afterDay < 1)
        ? afterYear
        : afterYear + 1;
    if (candidateYear > year) year = candidateYear;
  }
  const candidate = `${year}-${startMonthText}-01`;
  return candidate >= TT58_EFFECTIVE_FLOOR ? candidate : `${year + 1}-${startMonthText}-01`;
}

// Generate selectable fiscal-year start options starting from `earliestEffectiveFrom` (up to `count` years).
export function tt58SelectableFiscalYearStarts(earliestEffectiveFrom: string, count = 4): string[] {
  const startYear = Number(earliestEffectiveFrom.slice(0, 4));
  const suffix = earliestEffectiveFrom.slice(4);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(`${startYear + i}${suffix}`);
  }
  return out;
}

// Four Circular 58/2026 tax-method groups (Section 1.2 of tt58-2026-micro-enterprise-design.md).
export function tt58TaxMethodGroup(vatMethod: MicroEnterpriseVatMethod, citMethod: MicroEnterpriseCitMethod): Tt58GroupNumber {
  if (vatMethod === 'deduction' && citMethod === 'income') return 1;
  if (vatMethod === 'percentage' && citMethod === 'income') return 2;
  if (vatMethod === 'deduction' && citMethod === 'percentage') return 3;
  return 4;
}

export function tt58Eligibility(entityKind: string, booksRegime: 'tt133' | 'tt99'): {
  eligible: boolean;
  ineligibleReason: Tt58IneligibleReason | null;
} {
  if (entityKind === 'household') return { eligible: false, ineligibleReason: 'HOUSEHOLD' };
  if (booksRegime !== 'tt133') return { eligible: false, ineligibleReason: 'TT99_ACTIVE' };
  return { eligible: true, ineligibleReason: null };
}

// Resolve a query's effective as-of date from optional `date` or `year` (using fiscal-year start for `year`).
export function resolveTt58AsOfDate(params: {
  date?: string | undefined;
  year?: number | undefined;
  fiscalYearEndMonth: number;
  today: string;
}): string {
  if (params.date) return params.date;
  if (params.year !== undefined) {
    const startMonth = tt58FiscalYearStartMonth(params.fiscalYearEndMonth);
    return `${params.year}-${pad(startMonth)}-01`;
  }
  return params.today;
}
