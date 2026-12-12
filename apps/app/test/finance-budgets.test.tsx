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
  FinanceRecurringExpenseGenerateDraftsResult,
  RecurringExpenseTemplateView,
} from '@ludy/kernel-contract';
import {
  blankRecurringTemplateDraft,
  canGenerateRecurringDrafts,
  clampProgressPercent,
  eligibleTemplatesForDraftGeneration,
  filterBudgetRows,
  isBudgetManagerRole,
  isNegativeDecimal,
  isValidBudgetAmount,
  isValidPositiveAmount,
  normalizeBudgetAmount,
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

const { BudgetKpiStrip, BudgetVsActualTable } = await import('../src/routes/finance-budgets.tsx');
const { LyBudgetAlertView, RecurringExpensesPanel } = await import('../src/components/finance-budgets-panels.tsx');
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
    expect(html).toContain('href="/o/demo/inbox"');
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
