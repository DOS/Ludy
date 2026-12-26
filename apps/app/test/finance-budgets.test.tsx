// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Wave 65c Monthly Expense Budgets & Recurring Fixed-Expense Drafts workbench:
// - Pure helpers (filtering, progress clamp, decimal validation, BigInt sum, recurring template validation)
// - Budget vs Actual KPI strip and table rendering (ARIA progressbar, status badges, MANAGERS vs viewer actions)
// - Ly Budget Alert card (coworker="finance", never assistant; AI used vs AI-off deterministic fallback)
// - Recurring templates table + generate drafts result banner (created vs skipped + human approval link to Inbox)
// - VI/EN i18n key parity and <=140-char inline copy check
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  ExpenseBudgetCategoryRow,
  ExpenseBudgetKpis,
  FinanceExpenseBudgetsRollup,
  FinanceRecurringExpenseGenerateDraftsResult,
  RecurringExpenseTemplateView,
} from '@ludy/kernel-contract';
import {
  BUDGET_CSV_UTF8_BOM,
  DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY,
  blankRecurringTemplateDraft,
  budgetRollupCsvFilename,
  budgetStatusToCsvCode,
  budgetVsActualCsvFilename,
  buildBudgetRollupCsv,
  buildBudgetVsActualCsv,
  buildBudgetVyPrompt,
  canGenerateRecurringDrafts,
  clampProgressPercent,
  countBudgetRowsByFilter,
  defaultCashAccountForVoucherType,
  downloadBudgetVsActualCsv,
  eligibleTemplatesForDraftGeneration,
  escapeBudgetCsvDecimalCell,
  escapeBudgetCsvTextCell,
  filterBudgetRows,
  isBudgetManagerRole,
  isNegativeDecimal,
  isValidBudgetAmount,
  isValidPositiveAmount,
  isValidWarningPct,
  neutralizeBudgetCsvText,
  normalizeBudgetAmount,
  recentBudgetQuarters,
  recentBudgetYears,
  sumDecimalStrings,
  validateRecurringTemplateDraft,
} from '../src/lib/finance-budgets.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: cache.current,
    errorMessage: String,
    getCurrentOrg: () => ({ id: 'org-1', slug: 'demo', name: 'Demo', role: 'owner' }),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001' }),
}));

const { BudgetKpiStrip, BudgetRollupOpexTable, BudgetVarianceFilterPills, BudgetVsActualTable } = await import('../src/routes/finance-budgets.tsx');
const { BudgetRollupSummaryPanel, LyBudgetAlertView, RecurringExpensesPanel } = await import('../src/components/finance-budgets-panels.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');
const { en: enMessages } = await import('../src/i18n/messages/en.ts');

async function renderHtml(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

const SAMPLE_ROWS: readonly ExpenseBudgetCategoryRow[] = [
  {
    category: 'rent',
    budget: '20000000',
    actual: '12000000',
    remaining: '8000000',
    percentUsed: '60.0',
    status: 'ok',
    source: 'manual',
    defaultBudget: '20000000',
    accountPrefixes: ['6422'],
  },
  {
    category: 'ads',
    budget: '10000000',
    actual: '8600000',
    remaining: '1400000',
    percentUsed: '86.0',
    status: 'warning',
    source: 'default_3m_avg',
    defaultBudget: '10000000',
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
];

const SAMPLE_KPIS: ExpenseBudgetKpis = {
  totalBudget: '35000000',
  totalActual: '26800000',
  totalRemaining: '8200000',
  percentUsed: '76.6',
  warningCount: 1,
  overCount: 1,
  flaggedCount: 2,
  manualCount: 2,
  defaultCount: 1,
};

const SAMPLE_TEMPLATES: readonly RecurringExpenseTemplateView[] = [
  {
    id: '0190a000-0000-7000-8000-000000000101',
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    label: 'Office rent Q4',
    category: 'rent',
    voucherType: 'bank_debit',
    amount: '20000000',
    partyId: null,
    partyName: 'Saigon Tower Co.',
    expenseAccount: '6422',
    cashAccount: '1121',
    dayOfMonth: 5,
    active: true,
    generationStatus: 'not_generated',
    proposalId: null,
    voucherDate: '2026-12-05',
  },
  {
    id: '0190a000-0000-7000-8000-000000000102',
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    label: 'Fiber internet',
    category: 'utilities',
    voucherType: 'cash_payment',
    amount: '850000',
    partyId: null,
    partyName: null,
    expenseAccount: '64227',
    cashAccount: '1111',
    dayOfMonth: 10,
    active: true,
    generationStatus: 'pending_approval',
    proposalId: '0190a000-0000-7000-8000-000000000202',
    voucherDate: '2026-12-10',
  },
];

describe('finance-budgets pure helpers', () => {
  it('filters rows by status and clamps progress percentage cleanly', () => {
    expect(filterBudgetRows(SAMPLE_ROWS, 'all')).toHaveLength(3);
    expect(filterBudgetRows(SAMPLE_ROWS, 'flagged').map((r) => r.category)).toEqual(['ads', 'logistics']);
    expect(filterBudgetRows(SAMPLE_ROWS, 'over').map((r) => r.category)).toEqual(['logistics']);
    expect(clampProgressPercent(null)).toBe(0);
    expect(clampProgressPercent('-5.0')).toBe(0);
    expect(clampProgressPercent('86.4')).toBe(86);
    expect(clampProgressPercent('145.2')).toBe(100);
    expect(isNegativeDecimal('-1200000')).toBe(true);
    expect(isNegativeDecimal('-0.00')).toBe(false);
    expect(isNegativeDecimal('8200000')).toBe(false);
  });

  it('normalizes, validates, and sums decimal strings without JS float math', () => {
    expect(normalizeBudgetAmount('15.000.000')).toBe('15000000');
    expect(normalizeBudgetAmount('0')).toBe('0');
    expect(isValidBudgetAmount('0')).toBe(true);
    expect(isValidBudgetAmount('15.000.000')).toBe(true);
    expect(isValidBudgetAmount('-100')).toBe(false);
    expect(isValidPositiveAmount('0')).toBe(false);
    expect(isValidPositiveAmount('2500000.5')).toBe(true);
    expect(sumDecimalStrings(['20000000', '850000.25', '149999.75'])).toBe('21000000');
  });

  it('validates recurring template drafts and role gates', () => {
    expect(isBudgetManagerRole('owner')).toBe(true);
    expect(isBudgetManagerRole('admin')).toBe(true);
    expect(isBudgetManagerRole('member')).toBe(false);
    expect(canGenerateRecurringDrafts('member')).toBe(true);
    expect(canGenerateRecurringDrafts('viewer')).toBe(false);

    const blank = blankRecurringTemplateDraft('tt133');
    const errs = validateRecurringTemplateDraft(blank);
    expect(errs.label).toBe(true);
    expect(errs.amount).toBe(true);

    const badCash = validateRecurringTemplateDraft({
      ...blank,
      label: 'Rent',
      amount: '5000000',
      voucherType: 'cash_payment',
      cashAccount: '1121',
    });
    expect(badCash.cashAccount).toBe(true);

    const needParty = validateRecurringTemplateDraft({
      ...blank,
      label: 'Payable vendor',
      amount: '5000000',
      expenseAccount: '3311',
      partyId: '',
    });
    expect(needParty.partyId).toBe(true);

    // Global pack regimes (us_gaap, uk_gaap, ifrs_sme) map to 6100/6200/6300 and 1000/1010 cash accounts.
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime].ads).toBe('6100');
      expect(DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime].rent).toBe('6200');
      expect(DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime].office_other).toBe('6300');
      expect(defaultCashAccountForVoucherType('cash_payment', regime)).toBe('1000');
      expect(defaultCashAccountForVoucherType('bank_debit', regime)).toBe('1010');

      const globalBlank = blankRecurringTemplateDraft(regime);
      expect(globalBlank.expenseAccount).toBe('6200');
      expect(globalBlank.cashAccount).toBe('1010');
      expect(
        validateRecurringTemplateDraft({ ...globalBlank, label: 'Office rent', amount: '1200.50' }, regime),
      ).toEqual({});
      expect(
        validateRecurringTemplateDraft({ ...globalBlank, label: 'Office rent', amount: '1200.50', cashAccount: '1121' }, regime).cashAccount,
      ).toBe(true);
      expect(
        validateRecurringTemplateDraft({ ...globalBlank, label: 'AP payment', amount: '500', expenseAccount: '2000', partyId: '' }, regime).partyId,
      ).toBe(true);
    }
    expect(
      validateRecurringTemplateDraft({ ...blank, label: 'Rent', amount: '5000000', cashAccount: '1010' }, 'tt133').cashAccount,
    ).toBe(true);

    expect(eligibleTemplatesForDraftGeneration(SAMPLE_TEMPLATES).map((t) => t.id)).toEqual([
      '0190a000-0000-7000-8000-000000000101',
    ]);

    const baseTemplate = SAMPLE_TEMPLATES[0] as RecurringExpenseTemplateView;
    const mixedStatuses: readonly RecurringExpenseTemplateView[] = [
      ...SAMPLE_TEMPLATES,
      {
        ...baseTemplate,
        id: '0190a000-0000-7000-8000-000000000103',
        label: 'Rejected draft template',
        generationStatus: 'rejected',
        proposalId: '0190a000-0000-7000-8000-000000000203',
      },
      {
        ...baseTemplate,
        id: '0190a000-0000-7000-8000-000000000104',
        label: 'Approved posted template',
        generationStatus: 'approved',
        proposalId: '0190a000-0000-7000-8000-000000000204',
      },
      {
        ...baseTemplate,
        id: '0190a000-0000-7000-8000-000000000105',
        label: 'Inactive rejected template',
        active: false,
        generationStatus: 'rejected',
        proposalId: '0190a000-0000-7000-8000-000000000205',
      },
    ];
    expect(eligibleTemplatesForDraftGeneration(mixedStatuses).map((t) => t.id)).toEqual([
      '0190a000-0000-7000-8000-000000000101',
      '0190a000-0000-7000-8000-000000000103',
    ]);
  });

  it('computes live filter counts matching filterBudgetRows for every variance filter', () => {
    const counts = countBudgetRowsByFilter(SAMPLE_ROWS);
    expect(counts).toEqual({ all: 3, flagged: 2, over: 1 });
    expect(counts.all).toBe(filterBudgetRows(SAMPLE_ROWS, 'all').length);
    expect(counts.flagged).toBe(filterBudgetRows(SAMPLE_ROWS, 'flagged').length);
    expect(counts.over).toBe(filterBudgetRows(SAMPLE_ROWS, 'over').length);
    expect(countBudgetRowsByFilter([])).toEqual({ all: 0, flagged: 0, over: 0 });
    expect(countBudgetRowsByFilter([SAMPLE_ROWS[0]!])).toEqual({ all: 1, flagged: 0, over: 0 });
  });

  it('neutralizes CSV formula injection while preserving exact canonical decimal strings', () => {
    expect(budgetStatusToCsvCode('ok')).toBe('on_track');
    expect(budgetStatusToCsvCode('warning')).toBe('warning');
    expect(budgetStatusToCsvCode('over')).toBe('over_budget');

    expect(neutralizeBudgetCsvText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeBudgetCsvText('+1+1')).toBe("'+1+1");
    expect(neutralizeBudgetCsvText('-CMD()')).toBe("'-CMD()");
    expect(neutralizeBudgetCsvText('@IMPORTXML()')).toBe("'@IMPORTXML()");
    expect(neutralizeBudgetCsvText('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeBudgetCsvText('\r=1+1')).toBe("'\r=1+1");
    expect(neutralizeBudgetCsvText('   =2+2')).toBe("'   =2+2");
    expect(neutralizeBudgetCsvText('\n=1+1')).toBe("'\n=1+1");
    expect(neutralizeBudgetCsvText('\u200B=HYPERLINK("x")')).toBe("'\u200B=HYPERLINK(\"x\")");
    expect(escapeBudgetCsvTextCell('text;=1+1')).toBe('"text;=1+1"');
    expect(escapeBudgetCsvTextCell('Điện, nước, internet')).toBe('"Điện, nước, internet"');

    // Canonical decimals (including negative variance and high-precision amounts > MAX_SAFE_INTEGER) stay exact.
    expect(escapeBudgetCsvDecimalCell('20000000')).toBe('20000000');
    expect(escapeBudgetCsvDecimalCell('-1200000')).toBe('-1200000');
    expect(escapeBudgetCsvDecimalCell('-1200000.50')).toBe('-1200000.50');
    expect(escapeBudgetCsvDecimalCell('999999999999999.1234')).toBe('999999999999999.1234');
    expect(escapeBudgetCsvDecimalCell(null)).toBe('');
    // Non-decimal formula strings in decimal cells fall back to neutralization.
    expect(escapeBudgetCsvDecimalCell('-1+1')).toBe("'-1+1");
    expect(escapeBudgetCsvDecimalCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeBudgetCsvDecimalCell('+100')).toBe("'+100");
  });

  it('builds a UTF-8 BOM Budget vs Actual CSV matching the active filter with exact decimals and formula safety', () => {
    const headers = enMessages.financeBudgets.csv.headers;
    const categoryNames = enMessages.financeBudgets.categories;

    const fullCsv = buildBudgetVsActualCsv({
      period: '2026-12',
      currency: 'vnd',
      rows: SAMPLE_ROWS,
      headers,
      categoryNames,
    });
    expect(fullCsv.startsWith(BUDGET_CSV_UTF8_BOM)).toBe(true);
    const lines = fullCsv.slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      'Period,Category code,Account codes,Category name,Currency,Budgeted amount,Actual spend,Variance amount,Utilization (%),Status',
    );
    expect(lines[1]).toBe('2026-12,rent,6422,Rent & Premises,VND,20000000,12000000,8000000,60.0,on_track');
    expect(lines[2]).toBe('2026-12,ads,6421,Advertising & Marketing,VND,10000000,8600000,1400000,86.0,warning');
    expect(lines[3]).toBe('2026-12,logistics,64217,Logistics & Delivery,VND,5000000,6200000,-1200000,124.0,over_budget');

    // Filtered export matches active filter rows only.
    const overRows = filterBudgetRows(SAMPLE_ROWS, 'over');
    const overCsv = buildBudgetVsActualCsv({
      period: '2026-12',
      currency: 'VND',
      rows: overRows,
      headers,
      categoryNames,
    });
    const overLines = overCsv.slice(1).trimEnd().split('\r\n');
    expect(overLines).toHaveLength(2);
    expect(overLines[1]).toContain(',logistics,');
    expect(overLines[1]).toContain(',over_budget');

    // Preserves > MAX_SAFE_INTEGER decimal strings, null utilization, and neutralizes malicious category/prefix payloads.
    const trickyRows: readonly ExpenseBudgetCategoryRow[] = [
      {
        category: 'utilities',
        budget: '999999999999999.1234',
        actual: '999999999999999.5678',
        remaining: '-0.4444',
        percentUsed: null,
        status: 'over',
        source: 'manual',
        defaultBudget: '0',
        accountPrefixes: ['=64227', '+6428'],
      },
    ];
    const trickyCsv = buildBudgetVsActualCsv({
      period: '2026-12',
      currency: 'USD',
      rows: trickyRows,
      headers,
      categoryNames: { utilities: '=HYPERLINK("https://evil.example","Click")' },
    });
    expect(trickyCsv).toContain('"\'=64227; +6428"');
    expect(trickyCsv).toContain('"\'=HYPERLINK(""https://evil.example"",""Click"")"');
    expect(trickyCsv).toContain(',USD,999999999999999.1234,999999999999999.5678,-0.4444,,over_budget');

    // Filename sanitization and filter suffix (including trailing-hyphen trim after 48-char slice).
    expect(budgetVsActualCsvFilename('2026-12', 'all', 'cong-ty-abc')).toBe('cong-ty-abc-budgets-2026-12.csv');
    expect(budgetVsActualCsvFilename('2026-12', 'over', 'Công Ty A')).toBe('cong-ty-a-budgets-2026-12-over.csv');
    expect(budgetVsActualCsvFilename('2026-12', 'flagged')).toBe('budgets-2026-12-flagged.csv');
    expect(budgetVsActualCsvFilename('../bad', 'all', '../evil')).toBe('evil-budgets-export.csv');
    const longSlug = `${'a'.repeat(47)}-extra-slug`;
    expect(budgetVsActualCsvFilename('2026-12', 'all', longSlug)).toBe(`${'a'.repeat(47)}-budgets-2026-12.csv`);
  });

  it('downloads CSV safely via sanitized anchor attributes and revokes the Blob URL', () => {
    expect(downloadBudgetVsActualCsv('budgets-2026-12.csv', '\uFEFFa,b\r\n')).toBe(false);

    let clicked = false;
    let removed = false;
    let appended = false;
    const fakeLink = {
      href: '',
      download: '',
      rel: '',
      style: { display: '' },
      click() {
        clicked = true;
      },
      remove() {
        removed = true;
      },
    };
    let createdBlob: Blob | null = null;
    let revokedUrl: string | null = null;
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    vi.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => fakeLink,
          body: {
            appendChild: () => {
              appended = true;
            },
          },
        },
      });
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        createdBlob = obj as Blob;
        return 'blob:budgets-test';
      };
      URL.revokeObjectURL = (url: string) => {
        revokedUrl = url;
      };

      const ok = downloadBudgetVsActualCsv('../budgets-2026-12.csv', '\uFEFFPeriod\r\n2026-12\r\n');
      expect(ok).toBe(true);
      expect(appended).toBe(true);
      expect(clicked).toBe(true);
      expect(removed).toBe(true);
      expect(fakeLink.href).toBe('blob:budgets-test');
      expect(fakeLink.download).toBe('budgets-2026-12.csv');
      expect(fakeLink.rel).toBe('noopener noreferrer');
      expect(createdBlob).not.toBeNull();
      expect((createdBlob as unknown as Blob).type).toBe('text/csv;charset=utf-8');
      expect(revokedUrl).toBeNull();

      vi.advanceTimersByTime(10_000);
      expect(revokedUrl).toBe('blob:budgets-test');
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: origDocument,
      });
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe('Budget vs Actual UI components', () => {
  it('renders KPI strip and Budget vs Actual table with progressbar ARIA and manager edit controls', async () => {
    const html = await renderHtml(
      <div>
        <BudgetKpiStrip kpis={SAMPLE_KPIS} />
        <BudgetVsActualTable rows={SAMPLE_ROWS} canManage={true} onEdit={() => {}} />
      </div>,
      'vi',
    );
    expect(html).toContain('data-testid="budgets-kpi-strip"');
    expect(html).toContain('data-testid="budget-row-rent"');
    expect(html).toContain('data-testid="budget-row-ads"');
    expect(html).toContain('data-testid="budget-row-logistics"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="86"');
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain('data-testid="budget-edit-rent"');

    const viewerHtml = await renderHtml(
      <BudgetVsActualTable rows={SAMPLE_ROWS} canManage={false} onEdit={() => {}} />,
      'en',
    );
    expect(viewerHtml).not.toContain('data-testid="budget-edit-rent"');
  });

  it('renders variance filter pills with live counts, aria-pressed, >=44px mobile target, and empty-state reset', async () => {
    const counts = countBudgetRowsByFilter(SAMPLE_ROWS);
    const enHtml = await renderHtml(
      <BudgetVarianceFilterPills value="flagged" counts={counts} onChange={() => {}} />,
      'en',
    );
    expect(enHtml).toContain('role="group"');
    expect(enHtml).toContain('data-testid="budgets-filter-all"');
    expect(enHtml).toContain('data-testid="budgets-filter-flagged"');
    expect(enHtml).toContain('data-testid="budgets-filter-over"');
    expect(enHtml).toContain('Near limit (&gt;= 80%)');
    expect(enHtml).toContain('Over budget (&gt;= 100%)');
    expect(enHtml).toContain('data-testid="budgets-filter-count-all">3<');
    expect(enHtml).toContain('data-testid="budgets-filter-count-flagged">2<');
    expect(enHtml).toContain('data-testid="budgets-filter-count-over">1<');
    expect(enHtml).toContain('aria-pressed="true"');
    expect(enHtml).toContain('aria-pressed="false"');
    expect(enHtml).toContain('max-md:min-h-11');
    expect(enHtml.toLowerCase()).not.toContain('ask ly');

    const viHtml = await renderHtml(
      <div>
        <BudgetVarianceFilterPills value="over" counts={{ all: 3, flagged: 1, over: 0 }} onChange={() => {}} />
        <BudgetVsActualTable rows={[]} canManage={true} onEdit={() => {}} onResetFilter={() => {}} />
      </div>,
      'vi',
    );
    expect(viHtml).toContain('Tiệm cận (&gt;= 80%)');
    expect(viHtml).toContain('Vượt ngân sách (&gt;= 100%)');
    expect(viHtml).toContain('data-testid="budgets-filter-count-over">0<');
    expect(viHtml).toContain('data-testid="budgets-empty-reset"');
    expect(viHtml).toContain('Không có nhóm chi phí nào khớp bộ lọc');
    expect(viHtml.toLowerCase()).not.toContain('hỏi ly');

    const pendingHtml = await renderHtml(
      <BudgetVarianceFilterPills value="all" onChange={() => {}} />,
      'en',
    );
    expect(pendingHtml).not.toContain('data-testid="budgets-filter-count-all"');
  });

  it('renders Ly budget alert with coworker attribution and deterministic fallback when AI is off', async () => {
    const flagged = SAMPLE_ROWS.filter((r) => r.status !== 'ok');

    const aiOffHtml = await renderHtml(
      <LyBudgetAlertView
        month="2026-12"
        flagged={flagged}
        aiStatus="off"
        explanation={undefined}
      />,
      'vi',
    );
    expect(aiOffHtml).toContain('data-testid="budget-ly-alert"');
    expect(aiOffHtml).toContain('Tóm tắt tự động');
    expect(aiOffHtml).toContain('Quảng cáo &amp; Marketing (86.0%)');
    expect(aiOffHtml.toLowerCase()).not.toContain('trợ lý');

    const aiUsedHtml = await renderHtml(
      <LyBudgetAlertView
        month="2026-12"
        flagged={flagged}
        aiStatus="ready"
        explanation={{
          ai: 'used',
          text: 'Advertising and Logistics appear to be approaching or exceeding the monthly cap.',
          fallbackText: '2 categories flagged.',
        }}
      />,
      'en',
    );
    expect(aiUsedHtml).toContain('Advertising and Logistics appear to be approaching or exceeding the monthly cap.');
    expect(aiUsedHtml).toContain('Finance coworker note');
    expect(aiUsedHtml.toLowerCase()).not.toContain('assistant');
  });

  it('renders recurring templates list and generate drafts result banner with link to Inbox for human approval', async () => {
    const result: FinanceRecurringExpenseGenerateDraftsResult = {
      legalEntityId: '0190a000-0000-7000-8000-000000000001',
      month: '2026-12',
      created: [
        {
          templateId: '0190a000-0000-7000-8000-000000000101',
          proposalId: '0190a000-0000-7000-8000-000000000301',
          voucherDate: '2026-12-05',
        },
      ],
      skipped: [
        {
          templateId: '0190a000-0000-7000-8000-000000000102',
          reason: 'already_generated',
          proposalId: '0190a000-0000-7000-8000-000000000202',
        },
      ],
      failed: [],
    };

    const html = await renderHtml(
      <RecurringExpensesPanel
        slug="demo"
        month="2026-12"
        templates={SAMPLE_TEMPLATES}
        canManage={true}
        canGenerate={true}
        isGenerating={false}
        lastResult={result}
        generateError={null}
        onAddTemplate={() => {}}
        onEditTemplate={() => {}}
        onToggleActive={() => {}}
        onRemoveTemplate={() => {}}
        onGenerateDrafts={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="recurring-panel"');
    expect(html).toContain('Office rent Q4');
    expect(html).toContain('Fiber internet');
    expect(html).toContain('data-testid="recurring-generate-all"');
    expect(html).toContain('data-testid="recurring-generate-result"');
    expect(html).toContain('Đã tạo 1 chứng từ nháp cho tháng 2026-12.');
    expect(html).toContain('Bỏ qua 1 mẫu đã có chứng từ nháp trong tháng này.');
    expect(html).toContain('href="/demo/inbox"');
  });

  it('displays approved/posted status clearly and enables regeneration for rejected drafts', async () => {
    const baseTemplate = SAMPLE_TEMPLATES[0] as RecurringExpenseTemplateView;
    const templates: readonly RecurringExpenseTemplateView[] = [
      {
        ...baseTemplate,
        id: '0190a000-0000-7000-8000-000000000111',
        label: 'Posted rent',
        generationStatus: 'approved',
        proposalId: '0190a000-0000-7000-8000-000000000211',
      },
      {
        ...baseTemplate,
        id: '0190a000-0000-7000-8000-000000000112',
        label: 'Rejected internet',
        generationStatus: 'rejected',
        proposalId: '0190a000-0000-7000-8000-000000000212',
      },
    ];

    const html = await renderHtml(
      <RecurringExpensesPanel
        slug="demo"
        month="2026-12"
        templates={templates}
        canManage={true}
        canGenerate={true}
        isGenerating={false}
        lastResult={null}
        generateError={null}
        onAddTemplate={() => {}}
        onEditTemplate={() => {}}
        onToggleActive={() => {}}
        onRemoveTemplate={() => {}}
        onGenerateDrafts={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('Đã duyệt ghi sổ');
    expect(html).toContain('Đã từ chối');
    expect(html).toContain('data-testid="recurring-generate-all"');
  });
});

describe('financeBudgets i18n parity', () => {
  function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'string') out[key] = v;
      else if (v && typeof v === 'object') Object.assign(out, flattenKeys(v as Record<string, unknown>, key));
    }
    return out;
  }

  it('maintains 100% VI/EN key parity and respects <=140-char inline limit', () => {
    const viFlat = flattenKeys(viMessages.financeBudgets as unknown as Record<string, unknown>);
    const enFlat = flattenKeys(enMessages.financeBudgets as unknown as Record<string, unknown>);
    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(viMessages.nav.budgets).toBeTruthy();
    expect(enMessages.nav.budgets).toBeTruthy();
    expect(viMessages.nav.financeSidebar.booksBudgets).toBeTruthy();
    expect(enMessages.nav.financeSidebar.booksBudgets).toBeTruthy();

    for (const [key, value] of Object.entries(viFlat)) {
      if (key.endsWith('Info')) continue;
      expect(value.length, `vi financeBudgets.${key}`).toBeLessThanOrEqual(140);
    }
  });
});

describe('Wave 29-4 Quarterly/YTD rollup, warningPct, CSV, and Vy handoff (#13189)', () => {
  const SAMPLE_ROLLUP: FinanceExpenseBudgetsRollup = {
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    period: '2026-Q2',
    granularity: 'quarter',
    months: ['2026-04', '2026-05', '2026-06'],
    fromDate: '2026-04-01',
    toDate: '2026-06-30',
    periodState: 'closed',
    elapsedDays: null,
    totalDays: 91,
    regime: 'tt133',
    chartVersion: '2026.1',
    currency: 'VND',
    summary: {
      revenue: {
        category: 'revenue_target',
        kind: 'revenue',
        budget: '300000000',
        actual: '210000000',
        variance: '-90000000',
        percentUsed: '70.0',
        warningPct: 85,
        status: 'over',
        source: 'manual',
        monthsWithManual: 3,
        monthsInPeriod: 3,
        accountPrefixes: ['511'],
      },
      cogs: {
        category: 'cogs_target',
        kind: 'cogs',
        budget: '120000000',
        actual: '100000000',
        variance: '20000000',
        percentUsed: '83.3',
        warningPct: 75,
        status: 'warning',
        source: 'manual',
        monthsWithManual: 3,
        monthsInPeriod: 3,
        accountPrefixes: ['632'],
      },
      opexTotal: {
        budget: '60000000',
        actual: '50000000',
        variance: '10000000',
        percentUsed: '83.3',
        status: 'warning',
      },
      grossProfit: {
        budget: '180000000',
        actual: '110000000',
        variance: '-70000000',
        marginPct: '52.4',
      },
      netProfit: {
        budget: '120000000',
        actual: '60000000',
        variance: '-60000000',
        marginPct: '28.6',
      },
      flaggedCount: 2,
      warningCount: 1,
      overCount: 1,
    },
    opexCategories: [
      {
        category: 'ads',
        kind: 'opex',
        budget: '60000000',
        actual: '50000000',
        variance: '10000000',
        percentUsed: '83.3',
        warningPct: 75,
        status: 'warning',
        source: 'manual',
        monthsWithManual: 3,
        monthsInPeriod: 3,
        accountPrefixes: ['6421'],
      },
    ],
    alerts: [
      {
        category: 'revenue_target',
        kind: 'revenue_shortfall',
        severity: 'critical',
        budget: '300000000',
        actual: '210000000',
        variance: '-90000000',
        percentUsed: '70.0',
        projectedPercent: null,
        warningPct: 85,
      },
    ],
  };

  it('builds quarter/year pickers, validates warningPct (50..99), and creates grounded Vy prompts', () => {
    expect(recentBudgetQuarters('2026-05-15', 4)).toEqual(['2026-Q2', '2026-Q1', '2025-Q4', '2025-Q3']);
    expect(recentBudgetYears('2026-05-15', 3)).toEqual(['2026', '2025', '2024']);

    expect(isValidWarningPct('50')).toBe(true);
    expect(isValidWarningPct('80')).toBe(true);
    expect(isValidWarningPct('99')).toBe(true);
    expect(isValidWarningPct('49')).toBe(false);
    expect(isValidWarningPct('100')).toBe(false);
    expect(isValidWarningPct('80.5')).toBe(false);
    expect(isValidWarningPct('')).toBe(false);

    const promptVi = buildBudgetVyPrompt({ period: '2026-Q2', granularity: 'quarter', lang: 'vi', alertsCount: 2, criticalCount: 1 });
    expect(promptVi).toContain('quý 2026-Q2');
    expect(promptVi).toContain('2 cảnh báo');
    const promptEn = buildBudgetVyPrompt({ period: '2026', granularity: 'year', lang: 'en', alertsCount: 0, criticalCount: 0 });
    expect(promptEn).toContain('YTD 2026');
  });

  it('builds formula-safe UTF-8 BOM CSV for rollup with sanitized filenames', () => {
    const csv = buildBudgetRollupCsv({
      rollup: SAMPLE_ROLLUP,
      headers: {
        period: 'Period',
        lineType: 'Type',
        categoryCode: 'Code',
        accountCodes: 'Accounts',
        lineName: '=SUM(A1:A2)',
        currency: 'Currency',
        budget: 'Budget',
        actual: 'Actual',
        variance: 'Variance',
        utilizationPct: 'Pct',
        warningPct: 'Warn%',
        status: 'Status',
      },
      categoryNames: { revenue_target: 'Revenue target', cogs_target: 'COGS', ads: 'Ads' },
      summaryNames: { grossProfit: 'Gross profit', opexTotal: 'OpEx total', netProfit: 'Net profit' },
      kindNames: { revenue: 'Revenue', cogs: 'COGS', opex: 'OpEx', summary: 'Summary' },
    });

    expect(csv.startsWith(BUDGET_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain('revenue_target');
    expect(csv).toContain('gross_profit');
    expect(csv).toContain('net_profit');
    expect(csv).toContain('\r\n');
    expect(budgetRollupCsvFilename('2026-Q2', 'Demo Org')).toBe('demo-org-budget-rollup-2026-Q2.csv');
    expect(budgetRollupCsvFilename('invalid', 'Demo')).toBe('demo-budget-rollup-export.csv');
  });

  it('renders BudgetRollupSummaryPanel and BudgetRollupOpexTable with deterministic alerts and no coworker chat buttons', async () => {
    const htmlVi = await renderHtml(
      <>
        <BudgetRollupSummaryPanel rollup={SAMPLE_ROLLUP} canEditTargets={true} onEditLine={() => {}} />
        <BudgetRollupOpexTable rows={SAMPLE_ROLLUP.opexCategories} currency="VND" />
      </>,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="budgets-rollup-panel"');
    expect(htmlVi).toContain('data-testid="rollup-row-revenue_target"');
    expect(htmlVi).toContain('data-testid="rollup-row-gross-profit"');
    expect(htmlVi).toContain('data-testid="rollup-row-net-profit"');
    expect(htmlVi).toContain('data-testid="rollup-alert-revenue_target"');
    expect(htmlVi).toContain('Hụt doanh thu');
    expect(htmlVi).toContain('&lt; 85%');
    expect(htmlVi).toContain('Lợi nhuận hoạt động');
    expect(htmlVi).not.toContain('Hỏi Ly');

    const htmlEn = await renderHtml(
      <BudgetRollupSummaryPanel rollup={SAMPLE_ROLLUP} canEditTargets={false} onEditLine={() => {}} />,
      'en',
    );
    expect(htmlEn).toContain('Revenue shortfall');
    expect(htmlEn).toContain('Operating profit');
    expect(htmlEn).not.toContain('rollup-edit-revenue_target');
  });
});
