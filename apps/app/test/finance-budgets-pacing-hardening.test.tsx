// SPDX-License-Identifier: AGPL-3.0-only
// Unit, CSV formula-safety, tenant-switch fail-closed, WCAG 2.5.3, and i18n parity tests
// for Wave 22-2 Expense Budgets EOM Burn-Rate Pacing, Recurring Fixed-Expense Annual Rollup,
// and Tenant Hardening (#12786).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type ExpenseBudgetCategoryRow,
  type FinanceExpenseBudgets,
  type RecurringExpenseTemplateView,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BUDGET_PACING_CSV_UTF8_BOM,
  buildRecurringScheduleCsv,
  computeBudgetPacingSummary,
  computeRecurringCommitmentSummary,
  daysInCalendarMonth,
  escapeCsvDecimalCell,
  escapeCsvTextCell,
  minorUnitsForBudgetCurrency,
  neutralizeCsvFormulaText,
  normalizeBudgetCurrency,
  pacingStatusToCsvCode,
  recurringScheduleCsvFilename,
  resolveBudgetCalendarToday,
} from '../src/lib/budget-pacing.ts';
import { buildBudgetVsActualCsv } from '../src/lib/finance-budgets.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_VN = '0195e000-0000-7000-8000-0000000000a1';
const ENTITY_US = '0195e000-0000-7000-8000-0000000000b2';

const harness = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'org-a',
  legalEntityId: '0195e000-0000-7000-8000-0000000000a1',
  orgData: {
    id: 'org-a-id',
    slug: 'org-a',
    name: 'Org A',
    role: 'owner',
    baseCurrency: 'VND',
    country: 'VN',
    accountingRegime: 'tt133',
  } as Record<string, unknown>,
  budgetsResponse: null as FinanceExpenseBudgets | null,
  templatesResponse: [] as RecurringExpenseTemplateView[],
  calledEndpoints: [] as string[],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: harness.slug }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: harness.legalEntityId }),
}));

// Inline stand-in for @ludy/ui Dialog in FakeDomNode (real Base UI Dialog portals to body and calls element.getRootNode).
vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext } = await import('react');
  const DialogOpenContext = createContext(false);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      h(DialogOpenContext.Provider, { value: Boolean(open) }, children),
    DialogTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('span', null, children),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const open = useContext(DialogOpenContext);
      return open ? h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children) : null;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('button', { type: 'button' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  harness.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              harness.calledEndpoints.push(joined);
              if (joined === 'org.get') return harness.orgData;
              if (joined === 'financeExpenseBudgets.get') return harness.budgetsResponse;
              if (joined === 'financeExpenseBudgets.templatesList') {
                return {
                  legalEntityId: harness.legalEntityId,
                  month: harness.budgetsResponse?.month ?? '2026-12',
                  templates: harness.templatesResponse,
                  limit: 100,
                };
              }
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') return async () => null;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: harness.qc,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Bootstrap React DOM client under scoped fake DOM before importing page components.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  BudgetKpiStrip,
  BudgetPacingBanner,
  BudgetVsActualTable,
  FinanceBudgetsPage,
  RecurringCommitmentStrip,
} = await import('../src/routes/finance-budgets.tsx');

function renderStatic(node: ReactNode, locale: 'vi' | 'en' = 'en', currency = 'VND'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={harness.qc}>
      <OrgCurrencyProvider currency={currency}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          {node}
        </IntlProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

function assertWcagLabelInName(html: string): void {
  const controlRe = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = controlRe.exec(html)) !== null) {
    const attrs = match[2] ?? '';
    const ariaMatch = /\baria-label="([^"]+)"/.exec(attrs);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
    const visibleText = (match[3] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!visibleText) continue;
    expect(
      ariaLabel.startsWith(visibleText),
      `WCAG 2.5.3 violation: aria-label="${ariaLabel}" must start verbatim with visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(key);
    else if (v && typeof v === 'object') out.push(...collectKeys(v, key));
  }
  return out.sort();
}

function collectPlaceholders(obj: unknown, prefix = ''): Record<string, string[]> {
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = [...v.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
    } else if (v && typeof v === 'object') {
      Object.assign(out, collectPlaceholders(v, key));
    }
  }
  return out;
}

const SAMPLE_ROWS_VND: readonly ExpenseBudgetCategoryRow[] = [
  {
    category: 'rent',
    budget: '20000000',
    actual: '6000000',
    remaining: '14000000',
    percentUsed: '30.0',
    status: 'ok',
    source: 'manual',
    defaultBudget: '20000000',
    accountPrefixes: ['6422'],
  },
  {
    category: 'ads',
    budget: '10000000',
    actual: '6000000',
    remaining: '4000000',
    percentUsed: '60.0',
    status: 'ok',
    source: 'manual',
    defaultBudget: '9000000',
    accountPrefixes: ['6421'],
  },
  {
    category: 'logistics',
    budget: '5000000',
    actual: '6200000',
    remaining: '-1200000',
    percentUsed: '124.0',
    status: 'over',
    source: 'manual',
    defaultBudget: '4800000',
    accountPrefixes: ['64217'],
  },
  {
    category: 'office_other',
    budget: '0',
    actual: '0',
    remaining: '0',
    percentUsed: null,
    status: 'ok',
    source: 'none',
    defaultBudget: '0',
    accountPrefixes: ['6422'],
  },
];

const SAMPLE_TEMPLATES_USD: readonly RecurringExpenseTemplateView[] = [
  {
    id: '0195e000-0000-7000-8000-000000000101',
    legalEntityId: ENTITY_US,
    label: 'Office Suite Lease',
    category: 'rent',
    voucherType: 'bank_debit',
    amount: '1250.35',
    partyId: null,
    partyName: 'Bayview Holdings LLC',
    expenseAccount: '6200',
    cashAccount: '1010',
    dayOfMonth: 1,
    active: true,
    generationStatus: 'not_generated',
    proposalId: null,
    voucherDate: '2026-12-01',
  },
  {
    id: '0195e000-0000-7000-8000-000000000102',
    legalEntityId: ENTITY_US,
    label: 'Cloud Infrastructure',
    category: 'saas_software',
    voucherType: 'bank_debit',
    amount: '499.65',
    partyId: null,
    partyName: 'Cloud Host Inc',
    expenseAccount: '6200',
    cashAccount: '1010',
    dayOfMonth: 15,
    active: true,
    generationStatus: 'pending_approval',
    proposalId: '0195e000-0000-7000-8000-000000000202',
    voucherDate: '2026-12-15',
  },
  {
    id: '0195e000-0000-7000-8000-000000000103',
    legalEntityId: ENTITY_US,
    label: 'Seasonal PR Retainer',
    category: 'ads',
    voucherType: 'cash_payment',
    amount: '300.00',
    partyId: null,
    partyName: null,
    expenseAccount: '6100',
    cashAccount: '1000',
    dayOfMonth: 20,
    active: false,
    generationStatus: 'not_generated',
    proposalId: null,
    voucherDate: '2026-12-20',
  },
];

describe('budget-pacing pure decimal.js engine', () => {
  it('computes active-month EOM burn-rate pacing with exact decimal.js and flags at-risk overspend categories', () => {
    // 2026-11 has 30 days; day 15 = 50.0% elapsed, exact 2x multiplier.
    const summary = computeBudgetPacingSummary({
      periodMonth: '2026-11',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });

    expect(summary.periodState).toBe('active');
    expect(summary.isActiveMonth).toBe(true);
    expect(summary.elapsedDays).toBe(15);
    expect(summary.remainingDays).toBe(15);
    expect(summary.totalDays).toBe(30);
    expect(summary.elapsedRatio).toBe('0.5000');
    expect(summary.elapsedPct).toBe('50.0');

    // Rent: 6M * 30 / 15 = 12M projected vs 20M budget -> on_track (+8M variance).
    expect(summary.byCategory.rent).toEqual({
      category: 'rent',
      projectedEomSpend: '12000000',
      projectedVariance: '8000000',
      projectedPercentUsed: '60.0',
      pacingStatus: 'on_track',
      atRiskOverspend: false,
    });

    // Ads: 6M MTD (only 60% = status 'ok') * 30 / 15 = 12M projected vs 10M cap -> at_risk (-2M variance)!
    expect(summary.byCategory.ads).toEqual({
      category: 'ads',
      projectedEomSpend: '12000000',
      projectedVariance: '-2000000',
      projectedPercentUsed: '120.0',
      pacingStatus: 'at_risk',
      atRiskOverspend: true,
    });

    // Logistics: already over budget MTD -> over_budget (not double-counted as at_risk).
    expect(summary.byCategory.logistics).toEqual({
      category: 'logistics',
      projectedEomSpend: '12400000',
      projectedVariance: '-7400000',
      projectedPercentUsed: '248.0',
      pacingStatus: 'over_budget',
      atRiskOverspend: false,
    });

    // Office other: zero budget & zero actual -> no_cap.
    expect(summary.byCategory.office_other).toEqual({
      category: 'office_other',
      projectedEomSpend: '0',
      projectedVariance: '0',
      projectedPercentUsed: null,
      pacingStatus: 'no_cap',
      atRiskOverspend: false,
    });

    expect(summary.atRiskCount).toBe(1);
    expect(summary.projectedOverCount).toBe(2);
    expect(summary.totalProjectedEom).toBe('36400000');
    expect(summary.totalProjectedVariance).toBe('-1400000');
    expect(summary.totalProjectedPercentUsed).toBe('104.0');
  });

  it('never projects closed past months or unstarted future months', () => {
    const closed = computeBudgetPacingSummary({
      periodMonth: '2026-10',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    expect(closed.periodState).toBe('closed');
    expect(closed.isActiveMonth).toBe(false);
    expect(closed.elapsedDays).toBeNull();
    expect(closed.elapsedRatio).toBeNull();
    expect(closed.elapsedPct).toBeNull();
    expect(closed.totalProjectedEom).toBeNull();
    expect(closed.totalProjectedVariance).toBeNull();
    expect(closed.atRiskCount).toBe(0);
    expect(closed.byCategory.ads?.projectedEomSpend).toBeNull();
    expect(closed.byCategory.ads?.pacingStatus).toBe('inactive');
    expect(closed.byCategory.ads?.atRiskOverspend).toBe(false);

    const future = computeBudgetPacingSummary({
      periodMonth: '2026-12',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    expect(future.periodState).toBe('future');
    expect(future.isActiveMonth).toBe(false);
    expect(future.totalProjectedEom).toBeNull();
    expect(future.byCategory.ads?.projectedEomSpend).toBeNull();
    expect(future.byCategory.ads?.pacingStatus).toBe('inactive');
    expect(future.byCategory.ads?.atRiskOverspend).toBe(false);
  });

  it('honors CURRENCY_MINOR_UNITS (VND 0dp, USD 2dp, KWD 3dp), leap years, and negative-actual clamping', () => {
    expect(normalizeBudgetCurrency(' usd ')).toBe('USD');
    expect(normalizeBudgetCurrency('')).toBe('VND');
    expect(minorUnitsForBudgetCurrency('VND')).toBe(0);
    expect(minorUnitsForBudgetCurrency('JPY')).toBe(0);
    expect(minorUnitsForBudgetCurrency('USD')).toBe(2);
    expect(minorUnitsForBudgetCurrency('KWD')).toBe(3);
    expect(daysInCalendarMonth(2024, 2)).toBe(29);
    expect(daysInCalendarMonth(2026, 2)).toBe(28);

    // USD 2dp: day 3 of 31 -> 100.00 * 31 / 3 = 1033.3333... -> 1033.33 (ROUND_HALF_UP).
    const usdPacing = computeBudgetPacingSummary({
      periodMonth: '2026-12',
      todayIso: '2026-12-03',
      currency: 'USD',
      rows: [
        {
          category: 'ads',
          budget: '1000.00',
          actual: '100.00',
          remaining: '900.00',
          percentUsed: '10.0',
          status: 'ok',
          source: 'manual',
          defaultBudget: '1000.00',
          accountPrefixes: ['6100'],
        },
        {
          category: 'utilities',
          budget: '500.00',
          actual: '-25.00',
          remaining: '525.00',
          percentUsed: '-5.0',
          status: 'ok',
          source: 'manual',
          defaultBudget: '500.00',
          accountPrefixes: ['6200'],
        },
      ],
    });
    expect(usdPacing.elapsedRatio).toBe('0.0968');
    expect(usdPacing.elapsedPct).toBe('9.7');
    expect(usdPacing.byCategory.ads?.projectedEomSpend).toBe('1033.33');
    expect(usdPacing.byCategory.ads?.projectedVariance).toBe('-33.33');
    expect(usdPacing.byCategory.ads?.atRiskOverspend).toBe(true);
    // Negative actual (credit reversal) clamps projected spend to 0.00 instead of projecting phantom refunds.
    expect(usdPacing.byCategory.utilities?.projectedEomSpend).toBe('0.00');
    expect(usdPacing.byCategory.utilities?.projectedVariance).toBe('500.00');

    // KWD 3dp in leap February (29 days), day 10 -> 10.005 * 29 / 10 = 29.0145 -> 29.015 (ROUND_HALF_UP).
    const kwdPacing = computeBudgetPacingSummary({
      periodMonth: '2024-02',
      todayIso: '2024-02-10',
      currency: 'KWD',
      rows: [
        {
          category: 'rent',
          budget: '50.000',
          actual: '10.005',
          remaining: '39.995',
          percentUsed: '20.0',
          status: 'ok',
          source: 'manual',
          defaultBudget: '50.000',
          accountPrefixes: ['6200'],
        },
      ],
    });
    expect(kwdPacing.totalDays).toBe(29);
    expect(kwdPacing.byCategory.rent?.projectedEomSpend).toBe('29.015');
    expect(kwdPacing.byCategory.rent?.projectedVariance).toBe('20.985');
  });

  it('resolves VN calendar date with vietnamToday and Global calendar date with local date', () => {
    const sample = new Date('2026-12-31T20:00:00.000Z');
    expect(resolveBudgetCalendarToday(false, sample)).toBe(vietnamToday(sample));
    const expectedLocal = `${String(sample.getFullYear()).padStart(4, '0')}-${String(sample.getMonth() + 1).padStart(2, '0')}-${String(sample.getDate()).padStart(2, '0')}`;
    expect(resolveBudgetCalendarToday(true, sample)).toBe(expectedLocal);
    // Invalid clock falls back safely without throwing.
    expect(/^\d{4}-\d{2}-\d{2}$/.test(resolveBudgetCalendarToday(true, new Date(Number.NaN)))).toBe(true);
  });

  it('computes exact recurring monthly burn and 12-month annualized commitment rollup', () => {
    const usdSummary = computeRecurringCommitmentSummary(SAMPLE_TEMPLATES_USD, 'USD');
    expect(usdSummary.currency).toBe('USD');
    expect(usdSummary.minorUnits).toBe(2);
    expect(usdSummary.totalCount).toBe(3);
    expect(usdSummary.activeCount).toBe(2);
    expect(usdSummary.pausedCount).toBe(1);
    expect(usdSummary.activeMonthlyTotal).toBe('1750.00');
    expect(usdSummary.annualizedRunRate).toBe('21000.00');
    expect(usdSummary.pausedMonthlyTotal).toBe('300.00');
    expect(usdSummary.notGeneratedCount).toBe(1);
    expect(usdSummary.pendingApprovalCount).toBe(1);

    const emptyVnd = computeRecurringCommitmentSummary([], 'VND');
    expect(emptyVnd.activeMonthlyTotal).toBe('0');
    expect(emptyVnd.annualizedRunRate).toBe('0');
    expect(emptyVnd.totalCount).toBe(0);
  });
});

describe('formula-safe UTF-8 BOM CSV exports (Budget pacing + Recurring schedule)', () => {
  it('neutralizes all spreadsheet formula injection vectors including whitespace and invisible Unicode controls', () => {
    expect(neutralizeCsvFormulaText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeCsvFormulaText('+CMD()')).toBe("'+CMD()");
    expect(neutralizeCsvFormulaText('-2+3')).toBe("'-2+3");
    expect(neutralizeCsvFormulaText('@HYPERLINK("x")')).toBe("'@HYPERLINK(\"x\")");
    expect(neutralizeCsvFormulaText('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeCsvFormulaText('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeCsvFormulaText('\n=1+1')).toBe("'\n=1+1");
    expect(neutralizeCsvFormulaText('\nPlainText')).toBe("'\nPlainText");
    expect(neutralizeCsvFormulaText('   \t+100')).toBe("'   \t+100");
    expect(neutralizeCsvFormulaText('\u200B\uFEFF=1+1')).toBe("'\u200B\uFEFF=1+1");
    expect(neutralizeCsvFormulaText('\u17B4@SUM(A1)')).toBe("'\u17B4@SUM(A1)");
    expect(neutralizeCsvFormulaText('\u3164-CMD()')).toBe("'\u3164-CMD()");
    expect(neutralizeCsvFormulaText('\u{E0020}=EVIL()')).toBe("'\u{E0020}=EVIL()");
    expect(neutralizeCsvFormulaText('\u200B\tCell')).toBe("'\u200B\tCell");
    expect(escapeCsvTextCell('Safe, "quoted"')).toBe('"Safe, ""quoted"""');
    expect(escapeCsvDecimalCell('-1200.50')).toBe('-1200.50');
    expect(escapeCsvDecimalCell('+1200.50')).toBe("'+1200.50");
    expect(pacingStatusToCsvCode('at_risk')).toBe('at_risk_overspend');
    expect(pacingStatusToCsvCode('inactive')).toBe('');
  });

  it('includes EOM pacing columns in Budget CSV for active month and omits projections on closed/future months', () => {
    const activePacing = computeBudgetPacingSummary({
      periodMonth: '2026-11',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    const activeCsv = buildBudgetVsActualCsv({
      period: '2026-11',
      currency: 'VND',
      rows: SAMPLE_ROWS_VND,
      headers: enMessages.financeBudgets.csv.headers,
      categoryNames: enMessages.financeBudgets.categories,
      pacing: activePacing,
      pacingHeaders: enMessages.financeBudgets.pacing.csvHeaders,
    });
    expect(activeCsv.startsWith(BUDGET_PACING_CSV_UTF8_BOM)).toBe(true);
    expect(activeCsv.endsWith('\r\n')).toBe(true);
    const activeLines = activeCsv.slice(1).trimEnd().split('\r\n');
    expect(activeLines[0]).toContain(',Elapsed month (%),Projected EOM spend,Projected EOM variance,EOM pacing');
    expect(activeLines[1]).toContain(',50.0,12000000,8000000,on_track');
    expect(activeLines[2]).toContain(',50.0,12000000,-2000000,at_risk_overspend');
    expect(activeLines[3]).toContain(',50.0,12400000,-7400000,over_budget');

    const closedPacing = computeBudgetPacingSummary({
      periodMonth: '2026-10',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    const closedCsv = buildBudgetVsActualCsv({
      period: '2026-10',
      currency: 'VND',
      rows: SAMPLE_ROWS_VND,
      headers: enMessages.financeBudgets.csv.headers,
      categoryNames: enMessages.financeBudgets.categories,
      pacing: closedPacing,
      pacingHeaders: enMessages.financeBudgets.pacing.csvHeaders,
    });
    const closedLines = closedCsv.slice(1).trimEnd().split('\r\n');
    expect(closedLines[1]?.endsWith(',on_track,,,,')).toBe(true);
    expect(closedLines[2]?.endsWith(',on_track,,,,')).toBe(true);
  });

  it('exports formula-safe UTF-8 BOM Recurring Schedule CSV with exact monthly & annualized amounts', () => {
    const maliciousTemplate: RecurringExpenseTemplateView = {
      ...SAMPLE_TEMPLATES_USD[0]!,
      label: '\u200B=HYPERLINK("https://evil.example","Pay")',
      partyName: '+CMD|"/C calc"!A0',
    };
    const csv = buildRecurringScheduleCsv({
      period: '2026-12',
      currency: 'USD',
      templates: [maliciousTemplate, SAMPLE_TEMPLATES_USD[1]!, SAMPLE_TEMPLATES_USD[2]!],
      headers: enMessages.financeBudgets.recurringCsv.headers,
      categoryNames: enMessages.financeBudgets.categories,
      voucherTypeNames: enMessages.financeBudgets.recurring.voucherTypes,
      generationStatusNames: enMessages.financeBudgets.recurring.genStatus,
      activeStatusLabel: enMessages.financeBudgets.recurringCsv.statusActive,
      pausedStatusLabel: enMessages.financeBudgets.recurringCsv.statusPaused,
    });

    expect(csv.startsWith(BUDGET_PACING_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('Monthly amount,Annualized commitment (12m),Template status');
    expect(lines[1]).toContain('"\'\u200B=HYPERLINK(""https://evil.example"",""Pay"")"');
    expect(lines[1]).toContain('"\'+CMD|""/C calc""!A0"');
    // Active template: 1250.35 * 12 = 15004.20.
    expect(lines[1]).toContain(',USD,1250.35,15004.20,Active,');
    // Paused template: 300.00 monthly, 0.00 annualized commitment so column totals reconcile with KPI.
    expect(lines[3]).toContain(',USD,300.00,0.00,Paused,');

    expect(recurringScheduleCsvFilename('2026-12', 'Công Ty Toàn Cầu')).toBe(
      'cong-ty-toan-cau-recurring-expenses-2026-12.csv',
    );
    expect(recurringScheduleCsvFilename('../bad', '\u200B../evil')).toBe(
      'evil-recurring-expenses-export.csv',
    );
  });
});

describe('UI components: EOM pacing, Recurring Commitment strip, WCAG 2.5.3, and zero AI chat', () => {
  it('renders active-month EOM pacing banner & at-risk badge, and omits them on closed/future months', () => {
    const activePacing = computeBudgetPacingSummary({
      periodMonth: '2026-11',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    const activeHtml = renderStatic(
      <div>
        <BudgetKpiStrip
          kpis={{
            totalBudget: '35000000',
            totalActual: '18200000',
            totalRemaining: '16800000',
            percentUsed: '52.0',
            warningCount: 0,
            overCount: 1,
            flaggedCount: 1,
            manualCount: 3,
            defaultCount: 0,
          }}
          currency="VND"
        />
        <BudgetPacingBanner pacing={activePacing} />
        <BudgetVsActualTable
          rows={SAMPLE_ROWS_VND}
          canManage={true}
          currency="VND"
          pacing={activePacing}
          onEdit={() => {}}
        />
      </div>,
      'vi',
      'VND',
    );

    expect(activeHtml).toContain('data-testid="budgets-pacing-banner"');
    expect(activeHtml).toContain('data-testid="budgets-pacing-elapsed"');
    expect(activeHtml).toContain('data-testid="budgets-pacing-at-risk-count"');
    expect(activeHtml).toContain('data-testid="budget-projected-ads"');
    expect(activeHtml).toContain('data-testid="budget-pacing-badge-ads"');
    expect(activeHtml).toContain('Nguy cơ vượt hạn mức');
    expect(activeHtml).not.toContain('data-testid="budget-pacing-badge-rent"');
    expect(activeHtml.toLowerCase()).not.toContain('hỏi ly');
    expect(activeHtml.toLowerCase()).not.toContain('an nhân');
    assertWcagLabelInName(activeHtml);

    const closedPacing = computeBudgetPacingSummary({
      periodMonth: '2026-10',
      todayIso: '2026-11-15',
      rows: SAMPLE_ROWS_VND,
      currency: 'VND',
    });
    const closedHtml = renderStatic(
      <div>
        <BudgetPacingBanner pacing={closedPacing} />
        <BudgetVsActualTable
          rows={SAMPLE_ROWS_VND}
          canManage={false}
          currency="VND"
          pacing={closedPacing}
          onEdit={() => {}}
        />
      </div>,
      'en',
      'VND',
    );
    expect(closedHtml).not.toContain('data-testid="budgets-pacing-banner"');
    expect(closedHtml).not.toContain('data-testid="budget-projected-ads"');
    expect(closedHtml).not.toContain('data-testid="budget-pacing-badge-ads"');
    assertWcagLabelInName(closedHtml);
  });

  it('renders RecurringCommitmentStrip with 3 KPIs, responsive mobile grid, min-h-11 target, and WCAG 2.5.3 in EN & VI', () => {
    const summary = computeRecurringCommitmentSummary(SAMPLE_TEMPLATES_USD, 'USD');

    for (const locale of ['en', 'vi'] as const) {
      const html = renderStatic(
        <RecurringCommitmentStrip
          summary={summary}
          month="2026-12"
          canExport={true}
          onExportCsv={() => {}}
        />,
        locale,
        'USD',
      );
      expect(html).toContain('data-testid="recurring-commitment-strip"');
      expect(html).toContain('data-testid="recurring-kpi-monthly"');
      expect(html).toContain('data-testid="recurring-kpi-annualized"');
      expect(html).toContain('data-testid="recurring-kpi-counts"');
      expect(html).toContain('data-testid="recurring-export-csv"');
      expect(html).toContain('grid-cols-1 sm:grid-cols-3');
      expect(html).toContain('min-h-11');
      expect(html).toContain('tabular-nums');
      expect(html.toLowerCase()).not.toContain('ask ly');
      expect(html.toLowerCase()).not.toContain('hỏi ly');
      expect(html.toLowerCase()).not.toContain('an nhan');
      assertWcagLabelInName(html);
    }

    const emptyHtml = renderStatic(
      <RecurringCommitmentStrip
        summary={computeRecurringCommitmentSummary([], 'USD')}
        month="2026-12"
        canExport={true}
        onExportCsv={() => {}}
      />,
      'en',
      'USD',
    );
    expect(emptyHtml).toContain('disabled=""');
  });
});

describe('FinanceBudgetsPage tenant isolation, fail-closed orgMatchesSlug, and [slug, legalEntityId] reset', () => {
  const dom = createScopedDomHarness();
  let originalLocationDescriptor: PropertyDescriptor | undefined;

  async function flushQueries(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    });
  }

  beforeEach(() => {
    dom.installScopedDom();
    originalLocationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: {
        search: '',
        hash: '',
        pathname: '/org-a/budgets',
        href: 'https://ludy.test/org-a/budgets',
      },
    });
    harness.qc.clear();
    harness.calledEndpoints = [];
    harness.slug = 'org-a';
    harness.legalEntityId = ENTITY_VN;
    harness.orgData = {
      id: 'org-a-id',
      slug: 'org-a',
      name: 'Org A',
      role: 'owner',
      baseCurrency: 'VND',
      country: 'VN',
      localizationPack: 'vn',
      accountingRegime: 'tt133',
    };
    harness.budgetsResponse = {
      legalEntityId: ENTITY_VN,
      month: '2026-12',
      regime: 'tt133',
      chartVersion: 'tt133',
      kpis: {
        totalBudget: '35000000',
        totalActual: '18200000',
        totalRemaining: '16800000',
        percentUsed: '52.0',
        warningCount: 0,
        overCount: 1,
        flaggedCount: 1,
        manualCount: 3,
        defaultCount: 0,
      },
      categories: [...SAMPLE_ROWS_VND],
      defaultMonthsUsed: ['2026-09', '2026-10', '2026-11'],
    };
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
    if (originalLocationDescriptor) {
      Object.defineProperty(globalThis, 'location', originalLocationDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'location');
    }
  });

  it('fails closed on org slug mismatch and resets statusFilter/editing state on [slug, legalEntityId] switch', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    dom.setMountedRoot(root);
    const rootNode = container as unknown as FakeDomNode;

    const renderPage = () => (
      <QueryClientProvider client={harness.qc}>
        <OrgCurrencyProvider currency="VND">
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <FinanceBudgetsPage />
          </IntlProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );

    // 1. Seed org-a (owner, VN pack, VND) and verify manager controls, edit state, and filter pill interaction.
    await act(async () => {
      root.render(renderPage());
    });
    await flushQueries();

    const editBtnA = rootNode.querySelector('[data-testid="budget-edit-rent"]');
    expect(editBtnA).not.toBeNull();
    // Open the edit dialog on org-a and assert it mounted so tenant switch verifies editingRow reset.
    await act(async () => {
      editBtnA!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(rootNode.querySelector('[data-testid="budget-edit-dialog"]')).not.toBeNull();

    const overFilterBtn = rootNode.querySelector('[data-testid="budgets-filter-over"]');
    expect(overFilterBtn).not.toBeNull();

    // Activate 'over' filter on org-a so only logistics row is visible.
    await act(async () => {
      overFilterBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(rootNode.querySelector('[data-testid="budget-row-rent"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="budget-row-logistics"]')).not.toBeNull();

    // 2. Switch URL slug to 'org-b' while QueryClient org.get cache STILL holds org-a (owner, VND)!
    harness.slug = 'org-b';
    harness.calledEndpoints = [];
    await act(async () => {
      root.render(renderPage());
    });
    await flushQueries();

    // Fail-closed: prior org's data, edit dialog/buttons, reset button, and export action MUST NOT leak!
    expect(rootNode.querySelector('[data-testid="budget-edit-dialog"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="budget-edit-rent"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="budgets-reset-all"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="budget-row-logistics"]')).toBeNull();
    const exportWhileMismatched = rootNode.querySelector('[data-testid="budgets-export-csv"]');
    expect(exportWhileMismatched?.disabled).toBe(true);
    // No budget query fired for org-b while org.get still points to org-a.
    expect(harness.calledEndpoints.includes('financeExpenseBudgets.get')).toBe(false);

    // 3. Now org-b resolves as a Global US GAAP viewer in USD with a different legalEntityId.
    harness.legalEntityId = ENTITY_US;
    harness.orgData = {
      id: 'org-b-id',
      slug: 'org-b',
      name: 'Org B Global',
      role: 'viewer',
      baseCurrency: 'USD',
      country: 'US',
      localizationPack: 'global',
      accountingRegime: 'us_gaap',
    };
    harness.budgetsResponse = {
      legalEntityId: ENTITY_US,
      month: '2026-12',
      regime: 'us_gaap',
      chartVersion: 'us_gaap',
      kpis: {
        totalBudget: '5000.00',
        totalActual: '1200.00',
        totalRemaining: '3800.00',
        percentUsed: '24.0',
        warningCount: 0,
        overCount: 0,
        flaggedCount: 0,
        manualCount: 1,
        defaultCount: 0,
      },
      categories: [
        {
          category: 'rent',
          budget: '5000.00',
          actual: '1200.00',
          remaining: '3800.00',
          percentUsed: '24.0',
          status: 'ok',
          source: 'manual',
          defaultBudget: '5000.00',
          accountPrefixes: ['6200'],
        },
      ],
      defaultMonthsUsed: ['2026-09', '2026-10', '2026-11'],
    };
    await act(async () => {
      harness.qc.clear();
      root.render(renderPage());
    });
    await flushQueries();

    // Status filter was reset to 'all' (so 'ok' rent row is visible!), viewer cannot edit/reset, and USD is used.
    expect(rootNode.querySelector('[data-testid="budget-row-rent"]')).not.toBeNull();
    expect(rootNode.querySelector('[data-testid="budget-edit-rent"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="budgets-reset-all"]')).toBeNull();
    const exportBtnB = rootNode.querySelector('[data-testid="budgets-export-csv"]');
    expect(exportBtnB?.getAttribute('aria-label')).toContain('USD');
  });
});

describe('financeBudgets Wave 22-2 i18n parity & hygiene', () => {
  it('maintains 100% key and placeholder parity across pacing, recurringSummary, and recurringCsv with <=140-char VI copy', () => {
    for (const section of ['pacing', 'recurringSummary', 'recurringCsv'] as const) {
      const enObj = enMessages.financeBudgets[section];
      const viObj = viMessages.financeBudgets[section];
      expect(collectKeys(viObj)).toEqual(collectKeys(enObj));
      expect(collectPlaceholders(viObj)).toEqual(collectPlaceholders(enObj));

      const visit = (node: unknown, path: string): void => {
        if (typeof node === 'string') {
          expect(node.length, `vi financeBudgets.${path}`).toBeLessThanOrEqual(140);
          expect(node, `no em dash in ${path}`).not.toContain('\u2014');
        } else if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
            visit(v, `${path}.${k}`);
          }
        }
      };
      visit(viObj, section);
    }
  });
});
