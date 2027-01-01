// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Circular 103/2014/TT-BTC FCT rate metadata, period helpers, and deterministic decimal.js preview (#8574 FCT-2).
import { z } from 'zod';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  VAT_PERIOD_PATTERN,
  zId,
  zVatPeriod,
  type FctContractModeContract,
  type FctServiceCategoryContract,
} from '@ludy/kernel-contract';
import { readSearch, type Defined } from './search.ts';

export const FCT_TABS = ['assessments', 'filing'] as const;
export type FctTab = (typeof FCT_TABS)[number];

const zFctSearch = z.object({
  period: zVatPeriod.optional().catch(undefined),
  legalEntityId: zId.transform((value) => value.toLowerCase()).optional().catch(undefined),
  tab: z.enum(FCT_TABS).optional().catch(undefined),
});
export type FctSearch = Defined<z.output<typeof zFctSearch>>;
export const parseFctSearch = (search: Record<string, unknown>): FctSearch => readSearch(zFctSearch, search);

export function fctSearch(key: string, defaultKey: string, tab?: FctTab): FctSearch {
  return {
    ...(key === defaultKey ? {} : { period: key }),
    ...(tab && tab !== 'assessments' ? { tab } : {}),
  };
}

export function parseFctPeriodKey(
  key: string | undefined,
): { kind: 'month' | 'quarter'; year: number; month: number; quarter: 1 | 2 | 3 | 4 } | null {
  if (!key || !VAT_PERIOD_PATTERN.test(key)) return null;
  const year = Number(key.slice(0, 4));
  const part = key.slice(5);
  if (part.startsWith('Q')) {
    const quarter = Number(part.slice(1)) as 1 | 2 | 3 | 4;
    return { kind: 'quarter', year, month: (quarter - 1) * 3 + 1, quarter };
  }
  const month = Number(part);
  const quarter = (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  return { kind: 'month', year, month, quarter };
}

export interface FctRateSpec {
  readonly category: FctServiceCategoryContract;
  readonly citRate: string;
  readonly vatRate: string;
  readonly citPercent: string;
  readonly vatPercent: string;
}

export const FCT_RATE_SPECS: Readonly<Record<FctServiceCategoryContract, FctRateSpec>> = {
  services_saas: { category: 'services_saas', citRate: '0.05', vatRate: '0.05', citPercent: '5%', vatPercent: '5%' },
  software_royalty: { category: 'software_royalty', citRate: '0.10', vatRate: '0', citPercent: '10%', vatPercent: '0%' },
  trading_goods: { category: 'trading_goods', citRate: '0.01', vatRate: '0', citPercent: '1%', vatPercent: '0%' },
  equipment_lease: { category: 'equipment_lease', citRate: '0.05', vatRate: '0.05', citPercent: '5%', vatPercent: '5%' },
  construction_without_materials: {
    category: 'construction_without_materials',
    citRate: '0.02',
    vatRate: '0.05',
    citPercent: '2%',
    vatPercent: '5%',
  },
  construction_with_materials: {
    category: 'construction_with_materials',
    citRate: '0.02',
    vatRate: '0.03',
    citPercent: '2%',
    vatPercent: '3%',
  },
  loan_interest: { category: 'loan_interest', citRate: '0.05', vatRate: '0', citPercent: '5%', vatPercent: '0%' },
  international_transport: {
    category: 'international_transport',
    citRate: '0.02',
    vatRate: '0',
    citPercent: '2%',
    vatPercent: '0%',
  },
};

export interface FctPreviewResult {
  baseVnd: string;
  citAmountVnd: string;
  vatAmountVnd: string;
  totalTaxVnd: string;
}

const FOREIGN_AMOUNT_RE = /^(?:0\.[0-9]{1,2}|[1-9][0-9]{0,15}(?:\.[0-9]{1,2})?)$/;
const EXCHANGE_RATE_RE = /^(?:0\.[0-9]{1,6}|[1-9][0-9]{0,11}(?:\.[0-9]{1,6})?)$/;

function roundVnd(value: ReturnType<typeof money>) {
  return value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).plus(0);
}

/**
 * Deterministic client-side preview matching modules/finance/src/domain/fct.ts calculateFct().
 * Returns null if foreignAmount or exchangeRate is invalid or <= 0.
 */
export function previewFctCalculation(input: {
  contractMode: FctContractModeContract;
  serviceCategory: FctServiceCategoryContract;
  foreignAmount: string;
  exchangeRate: string;
}): FctPreviewResult | null {
  const amountStr = input.foreignAmount.trim();
  const rateStr = input.exchangeRate.trim();
  if (!FOREIGN_AMOUNT_RE.test(amountStr) || !EXCHANGE_RATE_RE.test(rateStr)) return null;
  const foreign = money(amountStr);
  const rate = money(rateStr);
  if (foreign.lte(0) || rate.lte(0)) return null;

  const spec = FCT_RATE_SPECS[input.serviceCategory];
  const citRate = money(spec.citRate);
  const vatRate = money(spec.vatRate);
  const baseVnd = roundVnd(foreign.times(rate));

  let citAmountVnd = money(0);
  let vatAmountVnd = money(0);
  if (input.contractMode === 'gross') {
    vatAmountVnd = vatRate.isZero() ? money(0) : roundVnd(baseVnd.times(vatRate));
    const citTaxableVnd = baseVnd.minus(vatAmountVnd);
    citAmountVnd = citRate.isZero() ? money(0) : roundVnd(citTaxableVnd.times(citRate));
  } else {
    const citTaxableVnd = citRate.isZero() ? baseVnd : roundVnd(baseVnd.div(money(1).minus(citRate)));
    citAmountVnd = citRate.isZero() ? money(0) : roundVnd(citTaxableVnd.times(citRate));
    const netPlusCit = baseVnd.plus(citAmountVnd);
    const vatTaxableVnd = vatRate.isZero() ? netPlusCit : roundVnd(netPlusCit.div(money(1).minus(vatRate)));
    vatAmountVnd = vatRate.isZero() ? money(0) : roundVnd(vatTaxableVnd.times(vatRate));
  }

  return {
    baseVnd: baseVnd.toFixed(0),
    citAmountVnd: citAmountVnd.toFixed(0),
    vatAmountVnd: vatAmountVnd.toFixed(0),
    totalTaxVnd: citAmountVnd.plus(vatAmountVnd).toFixed(0),
  };
}

export function formatPercentRate(fraction: string): string {
  const pct = money(fraction).times(100);
  return `${pct.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString()}%`;
}

export function defaultFctPeriod(today: string): { kind: 'month' | 'quarter'; year: number; month: number; quarter: 1 | 2 | 3 | 4 } {
  const year = Number(today.slice(0, 4)) || 2026;
  const month = Number(today.slice(5, 7)) || 1;
  const quarter = (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  return { kind: 'month', year, month, quarter };
}

export function formatFctPeriodKey(kind: 'month' | 'quarter', year: number, month: number, quarter: 1 | 2 | 3 | 4): string {
  if (kind === 'quarter') return `${year}-Q${quarter}`;
  return `${year}-${String(month).padStart(2, '0')}`;
}
