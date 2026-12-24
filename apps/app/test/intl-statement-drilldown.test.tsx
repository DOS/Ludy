// SPDX-License-Identifier: AGPL-3.0-only
// UI component & route tests for International Financial Statement Line Drilldown (#12511):
// - Clickable 44px aria-haspopup="dialog" triggers on BS (b01) and IS (b02) lines in InternationalStatementsPanel
// - WCAG 2.5.3 Label in Name verification in BOTH EN and VI (every button aria-label starts verbatim with visible text)
// - Standard-aware BS/IS badges (US GAAP, UK GAAP, IFRS for SMEs) and book currency in StatementDrilldownSheet
// - Fail-closed orgMatchesSlug guard and [slug, entity.legalEntityId] state reset in FinanceReportsPage
// - Vietnam TT133 zero-regression + SPDX / zero em-dash / Vy-only guardrails
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createRef, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_STANDARD_META,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
  type StatementLineDrilldown,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTRY_UUID_1 = '22222222-3333-4444-8555-666666666661';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  slug: 'acme-us',
  orgSlug: 'acme-us',
  entityId: '00000000-0000-4000-8000-0000000000a1',
  regime: 'us_gaap' as InternationalAccountingRegime,
  currency: 'USD',
  drilldownCalls: [] as Array<Record<string, unknown>>,
  drilldownHandler: null as null | ((input: Record<string, unknown>) => Promise<StatementLineDrilldown>),
  sheetFinalFocus: undefined as unknown,
  statementsPayload: null as null | Record<string, unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    hash,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      href = `${href}?${new URLSearchParams(search).toString()}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: testState.slug }),
  useSearch: () => ({}),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.entityId,
    entities: [
      { id: ENTITY_A, name: 'Acme US Inc.', isDefault: true, kind: 'company' },
      { id: ENTITY_B, name: 'Acme UK Ltd.', isDefault: false, kind: 'company' },
    ],
  }),
}));

vi.mock('../src/components/export-template-drawer.tsx', () => ({
  ExportTemplateDrawer: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = [...path, opts?.input ?? null];
            const route = path.join('.');
            if (route === 'org.get') {
              return {
                queryKey: [...key, testState.orgSlug],
                queryFn: async () => ({
                  slug: testState.orgSlug,
                  role: 'owner',
                  localizationPack: 'global',
                  baseCurrency: testState.currency,
                  countryCode: 'US',
                }),
              };
            }
            if (route === 'booksRegime.effective') {
              return {
                queryKey: [...key, testState.regime],
                queryFn: async () => ({
                  regime: testState.regime,
                  locked: false,
                }),
              };
            }
            if (route === 'ledger.statements') {
              return {
                queryKey: [...key, testState.regime, testState.currency],
                queryFn: async () => testState.statementsPayload,
              };
            }
            if (route === 'ledger.statementLineDrilldown') {
              return {
                queryKey: key,
                queryFn: async () => {
                  const input = opts?.input ?? {};
                  testState.drilldownCalls.push(input);
                  if (testState.drilldownHandler) return testState.drilldownHandler(input);
                  return makeIntlDrilldown(testState.regime);
                },
              };
            }
            if (route === 'chart.get') {
              return { queryKey: key, queryFn: async () => ({ agents: [] }) };
            }
            if (route === 'chart.templates') {
              return { queryKey: key, queryFn: async () => [] };
            }
            return { queryKey: key, queryFn: async () => null };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({ queryKey: path, queryFn: async () => null });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => undefined, ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: testState.queryClient,
    apiFetch: () => Promise.reject(new Error('not called')),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => testState.orgSlug,
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) =>
      h('div', { 'data-mock-sheet': open ? 'open' : 'closed' }, open ? children : null),
    SheetContent: ({
      children,
      finalFocus,
      closeLabel: _closeLabel,
      ...rest
    }: { children?: ReactNode; finalFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => {
      testState.sheetFinalFocus = finalFocus;
      return h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children);
    },
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { InternationalStatementsPanel } = await import(
  '../src/components/finance/international-statements-panel.tsx'
);
const { StatementDrilldownSheet } = await import('../src/components/finance/statement-drilldown-sheet.tsx');
const { FinanceReportsPage } = await import('../src/routes/finance-reports.tsx');

function makeIntlPayload(regime: InternationalAccountingRegime, currency: string): InternationalStatementsPayload {
  return {
    regime,
    currency,
    balanceSheet: {
      regime,
      titleEn: ACCOUNTING_STANDARD_META[regime].statementTitles.balanceSheet,
      titleVi: `Bảng cân đối kế toán (${ACCOUNTING_STANDARD_META[regime].shortLabel})`,
      currency,
      currentAssets: {
        key: 'current_assets',
        labelEn: 'Current Assets',
        labelVi: 'Tài sản ngắn hạn',
        lines: [
          {
            key: 'cash_and_equivalents',
            labelEn: 'Cash and Cash Equivalents',
            labelVi: 'Tiền và các khoản tương đương tiền',
            amount: '15000.25',
            accountCodes: ['1000', '1010'],
          },
        ],
        total: '15000.25',
      },
      nonCurrentAssets: {
        key: 'non_current_assets',
        labelEn: 'Non-Current Assets',
        labelVi: 'Tài sản dài hạn',
        lines: [
          {
            key: 'accumulated_depreciation',
            labelEn: 'Accumulated Depreciation',
            labelVi: 'Khấu hao lũy kế',
            amount: '-1200.00',
            contra: true,
            accountCodes: ['1510'],
          },
        ],
        total: '-1200.00',
      },
      totalAssets: '13800.25',
      currentLiabilities: {
        key: 'current_liabilities',
        labelEn: 'Current Liabilities',
        labelVi: 'Nợ ngắn hạn',
        lines: [],
        total: '0',
      },
      nonCurrentLiabilities: {
        key: 'non_current_liabilities',
        labelEn: 'Non-Current Liabilities',
        labelVi: 'Nợ dài hạn',
        lines: [],
        total: '0',
      },
      totalLiabilities: '0',
      equity: {
        key: 'equity',
        labelEn: 'Equity',
        labelVi: 'Vốn chủ sở hữu',
        lines: [
          {
            key: 'share_capital',
            labelEn: 'Common Stock',
            labelVi: 'Vốn góp chủ sở hữu',
            amount: '13800.25',
            accountCodes: ['3000'],
          },
        ],
        total: '13800.25',
      },
      totalEquity: '13800.25',
      totalLiabilitiesAndEquity: '13800.25',
      balanced: true,
      diff: '0',
      unmapped: [],
      totalLabels: {
        totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
        totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
        totalEquity: { en: 'Total Equity', vi: 'Tổng vốn chủ sở hữu' },
        totalLiabilitiesAndEquity: { en: 'Total Liabilities and Equity', vi: 'Tổng nguồn vốn' },
      },
    },
    incomeStatement: {
      regime,
      titleEn: ACCOUNTING_STANDARD_META[regime].statementTitles.incomeStatement,
      titleVi: `Báo cáo kết quả kinh doanh (${ACCOUNTING_STANDARD_META[regime].shortLabel})`,
      currency,
      lines: [
        {
          key: 'revenue',
          labelEn: regime === 'uk_gaap' ? 'Turnover' : 'Operating Revenue',
          labelVi: 'Doanh thu bán hàng và cung cấp dịch vụ',
          amount: '25000.50',
          accountCodes: ['4000'],
        },
        {
          key: 'cost_of_goods_sold',
          labelEn: regime === 'us_gaap' ? 'Cost of Goods Sold' : 'Cost of Sales',
          labelVi: 'Giá vốn hàng bán',
          amount: '7500.00',
          accountCodes: ['5000'],
        },
        {
          key: 'net_income',
          labelEn: 'Net Income',
          labelVi: 'Lợi nhuận sau thuế',
          amount: '17500.50',
          total: true,
        },
      ],
      revenue: '25000.50',
      salesDeductions: '0',
      netRevenue: '25000.50',
      costOfGoodsSold: '7500.00',
      grossProfit: '17500.50',
      sellingExpense: '0',
      adminExpense: '0',
      otherOperatingExpense: '0',
      totalOperatingExpenses: '0',
      operatingIncome: '17500.50',
      financeIncome: '0',
      fxGain: '0',
      financeExpense: '0',
      fxLoss: '0',
      netFinanceAndFx: '0',
      otherIncome: '0',
      otherExpense: '0',
      netOtherIncome: '0',
      profitBeforeTax: '17500.50',
      incomeTaxExpense: '0',
      netIncome: '17500.50',
      unmapped: [],
    },
    cashFlow: {
      regime,
      method: 'direct',
      titleEn: 'Statement of Cash Flows (Direct Method)',
      titleVi: 'Báo cáo lưu chuyển tiền tệ',
      currency,
      operating: {
        key: 'operating',
        labelEn: 'Operating Activities',
        labelVi: 'Hoạt động kinh doanh',
        lines: [
          {
            key: 'op_receipts_customers',
            labelEn: 'Cash Received from Customers',
            labelVi: 'Tiền thu từ khách hàng',
            amount: '15000.25',
          },
        ],
        total: '15000.25',
      },
      investing: {
        key: 'investing',
        labelEn: 'Investing Activities',
        labelVi: 'Hoạt động đầu tư',
        lines: [],
        total: '0',
      },
      financing: {
        key: 'financing',
        labelEn: 'Financing Activities',
        labelVi: 'Hoạt động tài chính',
        lines: [],
        total: '0',
      },
      fxEffectOnCash: '0',
      netChangeBeforeFx: '15000.25',
      netChangeInCash: '15000.25',
      openingCash: '0',
      closingCash: '15000.25',
      actualClosingCash: '15000.25',
      balanced: true,
      diff: '0',
      summaryLines: [
        { key: 'closing_cash', labelEn: 'Closing Cash', labelVi: 'Tiền cuối kỳ', amount: '15000.25', total: true },
      ],
    },
  };
}

function makeIntlDrilldown(regime: InternationalAccountingRegime): StatementLineDrilldown {
  return {
    legalEntityId: ENTITY_A,
    regime,
    statement: 'b02',
    lineCode: 'revenue',
    lineLabel: regime === 'uk_gaap' ? 'Turnover' : 'Operating Revenue',
    fromDate: '2026-07-01',
    toDate: '2026-09-30',
    compareFromDate: '2025-07-01',
    compareToDate: '2025-09-30',
    lineTotal: {
      current: '25000.50',
      prior: '10000.00',
      deltaVnd: '15000.50',
      deltaPct: '150.01',
      direction: 'up',
    },
    accounts: [
      {
        accountCode: '4000',
        accountName: regime === 'uk_gaap' ? 'Turnover' : 'Operating Revenue',
        current: '25000.50',
        prior: '10000.00',
        deltaVnd: '15000.50',
        deltaPct: '150.01',
        direction: 'up',
      },
    ],
    vouchers: [
      {
        entryId: ENTRY_UUID_1,
        voucherLabel: 'INV-2026-001',
        entryDate: '2026-07-10',
        description: 'Q3 SaaS invoice',
        sourceKind: 'invoice',
        accountCodes: ['1100', '4000'],
        partyName: 'Acme Buyer Corp',
        amountVnd: '25000.50',
        reversal: false,
      },
    ],
    truncated: false,
  };
}

function renderHtml(ui: ReactElement, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <OrgCurrencyProvider currency={currency}>
        <I18nProvider>{ui}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

function collectVisibleText(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map((child) => collectVisibleText(child)).join(' ');
}

function findButtons(node: FakeDomNode, out: FakeDomNode[] = []): FakeDomNode[] {
  if (node.nodeType === 1 && node.tagName.toLowerCase() === 'button') out.push(node);
  for (const child of node.childNodes) findButtons(child, out);
  return out;
}

describe('InternationalStatementsPanel drilldown triggers and WCAG 2.5.3 Label in Name (#12511)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('renders 44px aria-haspopup="dialog" buttons on BS and IS lines (never Cash Flow) and satisfies WCAG 2.5.3 Label in Name in both EN and VI', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const clicks: Array<{ statement: 'b01' | 'b02'; lineCode: string; lineLabel: string }> = [];

    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <InternationalStatementsPanel
                  international={makeIntlPayload('us_gaap', 'USD')}
                  period={{ period: '2026-Q3', from: '2026-07-01', to: '2026-09-30' }}
                  activeDrilldown={{ statement: 'b01', lineCode: 'cash_and_equivalents' }}
                  drilldownSheetId="intl-sheet-id"
                  onLineClick={(line) => clicks.push(line)}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      // BS leaf, section total, grand total, and IS buttons exist with aria-haspopup="dialog" and 44px target class
      const bsCash = container.querySelector('[data-testid="intl-statement-row-b01-cash_and_equivalents"]');
      const bsSectionTotal = container.querySelector('[data-testid="intl-statement-row-b01-current_assets_total"]');
      const bsTotalAssets = container.querySelector('[data-testid="intl-statement-row-b01-total_assets"]');
      const isRev = container.querySelector('[data-testid="intl-statement-row-b02-revenue"]');
      const isNet = container.querySelector('[data-testid="intl-statement-row-b02-net_income"]');
      expect(bsCash, `${locale} bsCash`).not.toBeNull();
      expect(bsSectionTotal, `${locale} bsSectionTotal`).not.toBeNull();
      expect(bsTotalAssets, `${locale} bsTotalAssets`).not.toBeNull();
      expect(isRev, `${locale} isRev`).not.toBeNull();
      expect(isNet, `${locale} isNet`).not.toBeNull();

      expect(bsCash?.getAttribute('aria-haspopup')).toBe('dialog');
      expect(bsCash?.getAttribute('aria-expanded')).toBe('true');
      expect(bsCash?.getAttribute('aria-controls')).toBe('intl-sheet-id');
      expect(bsCash?.getAttribute('class') ?? '').toContain('min-h-11');
      expect(bsCash?.getAttribute('class') ?? '').toContain('pointer-coarse:min-h-11');

      // Cash flow lines must NOT have drilldown buttons
      expect(container.querySelector('[data-testid="intl-statement-row-b03-op_receipts_customers"]')).toBeNull();

      // WCAG 2.5.3 Label in Name: every button with aria-label starts verbatim with its visible text!
      const buttons = findButtons(container);
      const labeledButtons = buttons.filter((b) => Boolean(b.getAttribute('aria-label')));
      expect(labeledButtons.length).toBeGreaterThanOrEqual(8);
      for (const btn of labeledButtons) {
        const visibleText = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
        const ariaLabel = (btn.getAttribute('aria-label') ?? '').trim();
        expect(ariaLabel.startsWith(visibleText), `[${locale}] "${ariaLabel}" must start with "${visibleText}"`).toBe(
          true,
        );
      }
    }

    // Trigger click on BS total_assets and IS revenue
    const bsTotalBtn = container.querySelector('[data-testid="intl-statement-row-b01-total_assets"]');
    const isRevBtn = container.querySelector('[data-testid="intl-statement-row-b02-revenue"]');
    await act(async () => {
      bsTotalBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      isRevBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(clicks).toHaveLength(2);
    expect(clicks[0]).toMatchObject({ statement: 'b01', lineCode: 'total_assets' });
    expect(clicks[1]).toMatchObject({ statement: 'b02', lineCode: 'revenue' });
  });
});

describe('StatementDrilldownSheet international badges, book currency, and fail-closed orgMatchesSlug (#12511)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.drilldownCalls = [];
    testState.drilldownHandler = null;
    testState.sheetFinalFocus = undefined;
    testState.slug = 'acme-us';
    testState.orgSlug = 'acme-us';
    testState.entityId = ENTITY_A;
    testState.regime = 'us_gaap';
    testState.currency = 'USD';
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('renders standard-aware BS/IS badges (US GAAP, UK GAAP, IFRS for SMEs), book currency, and zero raw UUIDs', async () => {
    const cases: Array<{
      regime: InternationalAccountingRegime;
      expectedBadge: string;
      currency: string;
      statement: 'b01' | 'b02';
      expectedStmtBadge: string;
    }> = [
      { regime: 'us_gaap', expectedBadge: 'US GAAP', currency: 'USD', statement: 'b02', expectedStmtBadge: 'IS' },
      { regime: 'uk_gaap', expectedBadge: 'UK GAAP', currency: 'GBP', statement: 'b01', expectedStmtBadge: 'BS' },
      { regime: 'ifrs_sme', expectedBadge: 'IFRS for SMEs', currency: 'SGD', statement: 'b02', expectedStmtBadge: 'IS' },
    ];

    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    for (const c of cases) {
      testState.queryClient.clear();
      testState.drilldownHandler = async () => ({
        ...makeIntlDrilldown(c.regime),
        statement: c.statement,
        lineCode: c.statement === 'b01' ? 'cash_and_equivalents' : 'revenue',
      });
      setActiveLocale('en');
      const triggerRef = createRef<HTMLButtonElement | null>();

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency={c.currency}>
              <I18nProvider>
                <StatementDrilldownSheet
                  open
                  orgMatchesSlug
                  onClose={() => undefined}
                  slug="acme-us"
                  period="2026-Q3"
                  legalEntityId={ENTITY_A}
                  sheetId={`sheet-${c.regime}`}
                  finalFocus={triggerRef}
                  target={{
                    statement: c.statement,
                    lineCode: c.statement === 'b01' ? 'cash_and_equivalents' : 'revenue',
                    lineLabel: c.statement === 'b01' ? 'Cash and Cash Equivalents' : 'Operating Revenue',
                    fromDate: '2026-07-01',
                    toDate: '2026-09-30',
                    compareFromDate: c.statement === 'b02' ? '2025-07-01' : undefined,
                    compareToDate: '2025-09-30',
                    regime: c.regime,
                  }}
                />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      expect(container.querySelector('[data-testid="statement-drilldown-statement-badge"]')?.textContent).toBe(
        c.expectedStmtBadge,
      );
      expect(container.querySelector('[data-testid="statement-drilldown-regime-badge"]')?.textContent).toBe(
        c.expectedBadge,
      );
      expect(container.querySelector('[data-testid="statement-drilldown-currency-badge"]')?.textContent).toBe(
        c.currency,
      );

      const visibleText = collectVisibleText(container);
      expect(visibleText).toContain(`Delta (${c.currency})`);
      expect(visibleText).not.toContain('Delta VND');
      expect(visibleText).not.toContain(ENTRY_UUID_1);
      expect(visibleText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(visibleText).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);
    }
  });

  it('fails closed when orgMatchesSlug is false (keeps sheet closed and skips RPC calls)', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    setActiveLocale('en');
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <OrgCurrencyProvider currency="USD">
            <I18nProvider>
              <StatementDrilldownSheet
                open
                orgMatchesSlug={false}
                onClose={() => undefined}
                slug="other-slug"
                period="2026-Q3"
                legalEntityId={ENTITY_A}
                sheetId="sheet-blocked"
                target={{
                  statement: 'b02',
                  lineCode: 'revenue',
                  lineLabel: 'Operating Revenue',
                  fromDate: '2026-07-01',
                  toDate: '2026-09-30',
                  regime: 'us_gaap',
                  currency: 'USD',
                }}
              />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(testState.drilldownCalls).toHaveLength(0);
    expect(container.querySelector('[data-mock-sheet="closed"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="statement-drilldown-sheet"]')).toBeNull();
  });

  it('wires FinanceReportsPage drilldown click -> sheet open and resets sheet on [slug, entity.legalEntityId] switch', async () => {
    const payload = makeIntlPayload('us_gaap', 'USD');
    testState.statementsPayload = {
      legalEntityId: ENTITY_A,
      period: { period: '2026-Q3', kind: 'quarter', from: '2026-07-01', to: '2026-09-30' },
      regime: 'us_gaap',
      currency: 'USD',
      b01: { asOf: '2026-09-30', lines: [], unmapped: [], balanced: true },
      b02: { from: '2026-07-01', to: '2026-09-30', lines: [], unmapped: [] },
      comparison: { startOfYear: null, lastYear: null, previous: null },
      international: payload,
    };

    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const renderPage = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <OrgCurrencyProvider currency={testState.currency}>
              <I18nProvider>
                <FinanceReportsPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    setActiveLocale('en');
    await renderPage();

    // Click revenue row inside FinanceReportsPage
    const revBtn = container.querySelector('[data-testid="intl-statement-row-b02-revenue"]');
    expect(revBtn).not.toBeNull();
    await act(async () => {
      revBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(container.querySelector('[data-mock-sheet="open"]')).not.toBeNull();
    expect(testState.drilldownCalls.length).toBeGreaterThanOrEqual(1);

    // Switch legalEntityId -> sheet MUST reset to closed
    testState.entityId = ENTITY_B;
    await renderPage();
    expect(container.querySelector('[data-mock-sheet="closed"]')).not.toBeNull();

    // Re-open, then switch slug -> sheet MUST reset to closed
    const revBtnAfter = container.querySelector('[data-testid="intl-statement-row-b02-revenue"]');
    await act(async () => {
      revBtnAfter?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(container.querySelector('[data-mock-sheet="open"]')).not.toBeNull();

    testState.slug = 'different-org';
    await renderPage();
    expect(container.querySelector('[data-mock-sheet="closed"]')).not.toBeNull();
  });

  it('keeps VN TT133 B01/B02 badge rendering unchanged (zero-regression) and enforces i18n parity + SPDX/Vy-only guardrails', () => {
    const vnHtml = renderHtml(
      <StatementDrilldownSheet
        open
        onClose={() => undefined}
        slug="vn-org"
        period="2026-09"
        legalEntityId={ENTITY_A}
        sheetId="sheet-vn"
        target={{
          statement: 'b01',
          lineCode: '110',
          lineLabel: 'Tiền và các khoản tương đương tiền',
          fromDate: '2026-09-01',
          toDate: '2026-09-30',
        }}
      />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('data-testid="statement-drilldown-statement-badge"');
    expect(vnHtml).toContain('>B01<');

    // Verify new i18n keys in lockstep across en.ts and vi.ts
    expect(Object.keys(en.globalBooks.statements).sort()).toEqual(Object.keys(viMessages.globalBooks.statements).sort());
    expect(Object.keys(en.ledger.drilldown.intlStatementBadge).sort()).toEqual(
      Object.keys(viMessages.ledger.drilldown.intlStatementBadge).sort(),
    );

    const files = [
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'international-statements-panel.tsx'),
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'statement-drilldown-sheet.tsx'),
      join(import.meta.dirname, '..', 'src', 'routes', 'finance-reports.tsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toContain('\u2014');
      expect(src, file).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);
    }
  });
});
