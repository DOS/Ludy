// SPDX-License-Identifier: AGPL-3.0-only
// Unit & mounted DOM tests for International Accounting Standards Slice 5 (#11660, Refs #11253):
// - <GlobalFinanceSetupCard />: hidden for Vietnam orgs and locked entities, country preset pre-selection,
//   1-tap configure_global submit for owner/admin, read-only RBAC for viewer/member.
// - <GlobalBooksSettingsCard />: displays active standard, chart version, fiscal year end, lock state,
//   owner/admin edit when unlocked on Global org, locked/viewer read-only states.
// - <InternationalStatementsPanel />: renders US GAAP, UK GAAP, and IFRS for SMEs Balance Sheet,
//   Income Statement, and Direct Cash Flow in org baseCurrency with balanced/diff badges, bilingual labels,
//   deterministic Ly active-standard context, zero HTKK XML export, zero TT133/TK 131 jargon, and zero "Hoi Ly".
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCountryFinancePreset,
  type BooksConfigureGlobalResult,
  type BooksEffective,
  type InternationalAccountingRegime,
  type InternationalStatementsPayload,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_ID = '00000000-0000-7000-8000-000000000011';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  effective: null as BooksEffective | null,
  taxProfileSince: null as string | null,
  effectiveCalls: 0,
  configureCalls: [] as Array<Record<string, unknown>>,
  configureError: null as unknown,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: async (): Promise<BooksEffective | unknown> => {
                if (route === 'booksRegime.effective') {
                  testState.effectiveCalls += 1;
                  if (!testState.effective) throw new Error('effective state not configured');
                  return { ...testState.effective };
                }
                if (route === 'org.taxProfile') {
                  return {
                    fiscalYearEndMonth: testState.effective?.fiscalYearEndMonth ?? 12,
                    since: testState.taxProfileSince,
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>): Promise<BooksConfigureGlobalResult | Record<string, unknown>> => {
                if (route === 'booksRegime.configureGlobal') {
                  testState.configureCalls.push(input);
                  if (testState.configureError) throw testState.configureError;
                  const regime = input.regime as InternationalAccountingRegime;
                  const fiscalYearEndMonth = Number(input.fiscalYearEndMonth ?? 12);
                  if (testState.effective) {
                    testState.effective = {
                      ...testState.effective,
                      regime,
                      fiscalYearEndMonth,
                      isInternational: true,
                    };
                  }
                  return {
                    legalEntityId: String(input.legalEntityId ?? ENTITY_ID),
                    regime,
                    chartVersion: '2026.1',
                    effectiveFrom: '2026-01-01',
                    fiscalYearEndMonth,
                  };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()),
  };
});

// Bootstrap React 19 DOM event tracking on FakeDomNode before importing react-dom/client.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { GlobalFinanceSetupCard } = await import('../src/components/finance/global-finance-setup-card.tsx');
const { GlobalBooksSettingsCard } = await import('../src/components/finance/global-books-settings-card.tsx');
const { InternationalStatementsPanel } = await import('../src/components/finance/international-statements-panel.tsx');

function makeEffective(over: Partial<BooksEffective> = {}): BooksEffective {
  return {
    legalEntityId: ENTITY_ID,
    regime: 'us_gaap',
    version: '2026.1',
    fiscalYearEndMonth: 12,
    locked: false,
    isInternational: true,
    countryPreset: getCountryFinancePreset('US'),
    availableRegimes: ['us_gaap', 'uk_gaap', 'ifrs_sme'],
    ...over,
  };
}

function makeIntlPayload(
  regime: InternationalAccountingRegime,
  currency: string,
  opts: { balanced?: boolean; diff?: string } = {},
): InternationalStatementsPayload {
  const balanced = opts.balanced ?? true;
  const diff = opts.diff ?? '0.0000';
  const titles: Record<InternationalAccountingRegime, { bsEn: string; bsVi: string; isEn: string; isVi: string; cfEn: string; cfVi: string }> = {
    us_gaap: {
      bsEn: 'Balance Sheet',
      bsVi: 'Bảng cân đối kế toán (US GAAP)',
      isEn: 'Income Statement',
      isVi: 'Báo cáo kết quả kinh doanh (US GAAP)',
      cfEn: 'Statement of Cash Flows (Direct Method)',
      cfVi: 'Báo cáo lưu chuyển tiền tệ (Trực tiếp)',
    },
    uk_gaap: {
      bsEn: 'Balance Sheet (Statement of Financial Position)',
      bsVi: 'Bảng cân đối kế toán (UK GAAP)',
      isEn: 'Profit and Loss Account',
      isVi: 'Báo cáo lãi lỗ (UK GAAP)',
      cfEn: 'Statement of Cash Flows (Direct Method)',
      cfVi: 'Báo cáo lưu chuyển tiền tệ (Trực tiếp)',
    },
    ifrs_sme: {
      bsEn: 'Statement of Financial Position',
      bsVi: 'Báo cáo tình hình tài chính (IFRS for SMEs)',
      isEn: 'Statement of Profit or Loss',
      isVi: 'Báo cáo lãi lỗ (IFRS for SMEs)',
      cfEn: 'Statement of Cash Flows (Direct Method)',
      cfVi: 'Báo cáo lưu chuyển tiền tệ (Trực tiếp)',
    },
  };
  const label = titles[regime];
  return {
    regime,
    currency,
    balanceSheet: {
      regime,
      titleEn: label.bsEn,
      titleVi: label.bsVi,
      currency,
      currentAssets: {
        key: 'current_assets',
        labelEn: 'Current Assets',
        labelVi: 'Tài sản ngắn hạn',
        lines: [
          { key: 'cash', labelEn: 'Cash and Cash Equivalents', labelVi: 'Tiền và tương đương tiền', amount: '25000.0000', accountCodes: ['1010'] },
          { key: 'ar', labelEn: 'Accounts Receivable', labelVi: 'Phải thu khách hàng', amount: '15000.0000', accountCodes: ['1200'] },
        ],
        total: '40000.0000',
      },
      nonCurrentAssets: {
        key: 'non_current_assets',
        labelEn: 'Non-Current Assets',
        labelVi: 'Tài sản dài hạn',
        lines: [
          { key: 'ppe', labelEn: 'Property, Plant and Equipment', labelVi: 'Tài sản cố định hữu hình', amount: '10000.0000', accountCodes: ['1500'] },
        ],
        total: '10000.0000',
      },
      totalAssets: '50000.0000',
      currentLiabilities: {
        key: 'current_liabilities',
        labelEn: 'Current Liabilities',
        labelVi: 'Nợ ngắn hạn',
        lines: [
          { key: 'ap', labelEn: 'Accounts Payable', labelVi: 'Phải trả nhà cung cấp', amount: '12000.0000', accountCodes: ['2010'] },
        ],
        total: '12000.0000',
      },
      nonCurrentLiabilities: {
        key: 'non_current_liabilities',
        labelEn: 'Non-Current Liabilities',
        labelVi: 'Nợ dài hạn',
        lines: [],
        total: '0.0000',
      },
      totalLiabilities: '12000.0000',
      equity: {
        key: 'equity',
        labelEn: 'Equity',
        labelVi: 'Vốn chủ sở hữu',
        lines: [
          { key: 'retained', labelEn: 'Retained Earnings', labelVi: 'Lợi nhuận giữ lại', amount: '38000.0000', accountCodes: ['3200'] },
        ],
        total: '38000.0000',
      },
      totalEquity: '38000.0000',
      totalLiabilitiesAndEquity: '50000.0000',
      balanced,
      diff,
      unmapped: [],
      totalLabels: {
        totalAssets: { en: 'Total Assets', vi: 'Tổng tài sản' },
        totalLiabilities: { en: 'Total Liabilities', vi: 'Tổng nợ phải trả' },
        totalEquity: { en: 'Total Equity', vi: 'Tổng vốn chủ sở hữu' },
        totalLiabilitiesAndEquity: { en: 'Total Liabilities and Equity', vi: 'Tổng nợ phải trả và vốn chủ sở hữu' },
      },
    },
    incomeStatement: {
      regime,
      titleEn: label.isEn,
      titleVi: label.isVi,
      currency,
      lines: [
        { key: 'revenue', labelEn: 'Revenue', labelVi: 'Doanh thu', amount: '80000.0000', accountCodes: ['4010'] },
        { key: 'cogs', labelEn: 'Cost of Goods Sold', labelVi: 'Giá vốn hàng bán', amount: '30000.0000', accountCodes: ['5010'] },
        { key: 'gross_profit', labelEn: 'Gross Profit', labelVi: 'Lợi nhuận gộp', amount: '50000.0000', total: true },
        { key: 'net_income', labelEn: 'Net Income', labelVi: 'Lợi nhuận thuần', amount: '38000.0000', total: true },
      ],
      revenue: '80000.0000',
      salesDeductions: '0.0000',
      netRevenue: '80000.0000',
      costOfGoodsSold: '30000.0000',
      grossProfit: '50000.0000',
      sellingExpense: '5000.0000',
      adminExpense: '7000.0000',
      otherOperatingExpense: '0.0000',
      totalOperatingExpenses: '12000.0000',
      operatingIncome: '38000.0000',
      financeIncome: '0.0000',
      fxGain: '0.0000',
      financeExpense: '0.0000',
      fxLoss: '0.0000',
      netFinanceAndFx: '0.0000',
      otherIncome: '0.0000',
      otherExpense: '0.0000',
      netOtherIncome: '0.0000',
      profitBeforeTax: '38000.0000',
      incomeTaxExpense: '0.0000',
      netIncome: '38000.0000',
      unmapped: [],
    },
    cashFlow: {
      regime,
      method: 'direct',
      titleEn: label.cfEn,
      titleVi: label.cfVi,
      currency,
      operating: {
        key: 'operating',
        labelEn: 'Cash Flows from Operating Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động kinh doanh',
        lines: [
          { key: 'receipts', labelEn: 'Cash Receipts from Customers', labelVi: 'Tiền thu từ khách hàng', amount: '65000.0000' },
          { key: 'payments', labelEn: 'Cash Paid to Suppliers and Employees', labelVi: 'Tiền chi trả nhà cung cấp và nhân viên', amount: '-40000.0000' },
        ],
        total: '25000.0000',
      },
      investing: {
        key: 'investing',
        labelEn: 'Cash Flows from Investing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động đầu tư',
        lines: [],
        total: '0.0000',
      },
      financing: {
        key: 'financing',
        labelEn: 'Cash Flows from Financing Activities',
        labelVi: 'Lưu chuyển tiền từ hoạt động tài chính',
        lines: [],
        total: '0.0000',
      },
      fxEffectOnCash: '0.0000',
      netChangeBeforeFx: '25000.0000',
      netChangeInCash: '25000.0000',
      openingCash: '0.0000',
      closingCash: '25000.0000',
      actualClosingCash: '25000.0000',
      balanced,
      diff,
      summaryLines: [
        { key: 'net_change', labelEn: 'Net Increase in Cash', labelVi: 'Tăng thuần tiền và tương đương tiền', amount: '25000.0000', total: true },
        { key: 'closing_cash', labelEn: 'Cash at End of Period', labelVi: 'Tiền cuối kỳ', amount: '25000.0000', total: true },
      ],
    },
  };
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('International Accounting Standards Slice 5 UI (#11660)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    testState.queryClient.clear();
    testState.effective = makeEffective();
    testState.taxProfileSince = null;
    testState.effectiveCalls = 0;
    testState.configureCalls = [];
    testState.configureError = null;
    setActiveLocale('en');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mount(node: ReactNode, locale: 'en' | 'vi' = 'en') {
    setActiveLocale(locale);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    const wrapped = (
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>
    );
    return {
      container,
      render: async () => {
        await act(async () => {
          root.render(wrapped);
        });
      },
      unmount: async () => {
        await act(async () => {
          root.unmount();
        });
      },
    };
  }

  it('hides <GlobalFinanceSetupCard /> completely for Vietnam orgs without querying effective books', async () => {
    const view = mount(<GlobalFinanceSetupCard isGlobalOrg={false} role="owner" countryCode="VN" />);
    await view.render();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(view.container.querySelector('[data-testid="global-finance-setup-card"]')).toBeNull();
    expect(testState.effectiveCalls).toBe(0);
    await view.unmount();
  });

  it('hides <GlobalFinanceSetupCard /> once books are locked after the first journal entry', async () => {
    testState.effective = makeEffective({ locked: true });
    const view = mount(<GlobalFinanceSetupCard isGlobalOrg role="owner" countryCode="US" />);
    await view.render();
    await waitUntil(() => testState.effectiveCalls > 0, 'effective query called');
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });
    expect(view.container.querySelector('[data-testid="global-finance-setup-card"]')).toBeNull();
    await view.unmount();
  });

  it('pre-selects UK GAAP & March for unconfigured GB org (tt133 fallback) and keeps confirmation notice after refetch', async () => {
    testState.effective = makeEffective({
      regime: 'tt133',
      isInternational: false,
      fiscalYearEndMonth: 12,
      countryPreset: getCountryFinancePreset('GB'),
    });
    const view = mount(<GlobalFinanceSetupCard isGlobalOrg role="owner" countryCode="GB" />);
    await view.render();

    await waitUntil(
      () => view.container.querySelector('[data-testid="global-finance-setup-card"]') !== null,
      'setup card mounted',
    );

    const badge = view.container.querySelector('[data-testid="global-finance-setup-preset-badge"]');
    expect(badge?.textContent).toContain('United Kingdom');
    expect(badge?.textContent).toContain('UK GAAP');

    const submitBtn = view.container.querySelector('[data-testid="global-finance-setup-submit"]');
    expect(submitBtn).not.toBeNull();
    expect(submitBtn?.textContent).toContain('UK GAAP');

    const form = view.container.querySelector('[data-testid="global-finance-setup-form"]') as FakeDomNode;
    await act(async () => {
      submitForm(form);
    });

    await waitUntil(() => testState.configureCalls.length === 1, 'configureGlobal submitted');
    expect(testState.configureCalls[0]).toMatchObject({
      legalEntityId: ENTITY_ID,
      regime: 'uk_gaap',
      fiscalYearEndMonth: 3,
    });
    expect(typeof testState.configureCalls[0]?.idempotencyKey).toBe('string');

    // Wait for invalidated effective query to refetch with the new regime & FY month, and verify notice survives remount.
    await waitUntil(() => testState.effectiveCalls >= 2, 'effective query refetched');
    await waitUntil(
      () => (view.container.querySelector('[data-testid="global-finance-setup-done"]')?.textContent ?? '').includes('UK GAAP'),
      'confirmation status persists after refetch',
    );
    expect(view.container.querySelector('[data-testid="global-finance-setup-done"]')?.textContent).toContain('March');
    await view.unmount();
  });

  it('preserves org December FY end for a second GB entity even when taxProfile.since is null, and December for a household entity', async () => {
    // Second entity in multi-entity GB org where entity A saved December (leaving taxProfile.since === null):
    // hasOtherEntities keeps effective.fiscalYearEndMonth (12), never overwriting with March (3).
    testState.taxProfileSince = null;
    testState.effective = makeEffective({
      legalEntityId: '00000000-0000-7000-8000-000000000022',
      regime: 'tt133',
      isInternational: false,
      fiscalYearEndMonth: 12,
      countryPreset: getCountryFinancePreset('GB'),
    });
    const view = mount(
      <GlobalFinanceSetupCard
        isGlobalOrg
        role="owner"
        countryCode="GB"
        legalEntityId="00000000-0000-7000-8000-000000000022"
        entityKind="company"
        hasOtherEntities
      />,
    );
    await view.render();
    await waitUntil(
      () => view.container.querySelector('[data-testid="global-finance-setup-form"]') !== null,
      'second entity form mounted',
    );
    await act(async () => {
      submitForm(view.container.querySelector('[data-testid="global-finance-setup-form"]') as FakeDomNode);
    });
    await waitUntil(() => testState.configureCalls.length === 1, 'second entity submitted');
    expect(testState.configureCalls[0]).toMatchObject({ regime: 'uk_gaap', fiscalYearEndMonth: 12 });
    await view.unmount();

    // Household entity in GB org (even with no saved tax profile): must keep December (12), not March (3).
    testState.taxProfileSince = null;
    testState.configureCalls = [];
    testState.queryClient.clear();
    testState.effective = makeEffective({
      legalEntityId: '00000000-0000-7000-8000-000000000033',
      regime: 'tt133',
      isInternational: false,
      fiscalYearEndMonth: 12,
      countryPreset: getCountryFinancePreset('GB'),
    });
    const hhView = mount(
      <GlobalFinanceSetupCard
        isGlobalOrg
        role="owner"
        countryCode="GB"
        legalEntityId="00000000-0000-7000-8000-000000000033"
        entityKind="household"
      />,
    );
    await hhView.render();
    await waitUntil(
      () => hhView.container.querySelector('[data-testid="global-finance-setup-form"]') !== null,
      'household form mounted',
    );
    await act(async () => {
      submitForm(hhView.container.querySelector('[data-testid="global-finance-setup-form"]') as FakeDomNode);
    });
    await waitUntil(() => testState.configureCalls.length === 1, 'household submitted');
    expect(testState.configureCalls[0]).toMatchObject({ regime: 'uk_gaap', fiscalYearEndMonth: 12 });
    await hhView.unmount();
  });

  it('renders read-only RBAC notice with zero submit button for viewer role on <GlobalFinanceSetupCard />', async () => {
    testState.effective = makeEffective({ regime: 'ifrs_sme', fiscalYearEndMonth: 6, countryPreset: getCountryFinancePreset('AU') });
    const view = mount(<GlobalFinanceSetupCard isGlobalOrg role="viewer" countryCode="AU" />);
    await view.render();

    await waitUntil(
      () => view.container.querySelector('[data-testid="global-finance-setup-readonly"]') !== null,
      'readonly setup block mounted',
    );
    expect(view.container.querySelector('[data-testid="global-finance-setup-submit"]')).toBeNull();
    expect(view.container.textContent).toContain(en.globalBooks.ownerAdminOnly);
    await view.unmount();
  });

  it('renders <GlobalBooksSettingsCard /> with active standard, version, FY end, and owner edit when unlocked', async () => {
    testState.effective = makeEffective({ regime: 'us_gaap', version: '2026.1', fiscalYearEndMonth: 12, locked: false });
    const view = mount(<GlobalBooksSettingsCard role="admin" countryCode="US" isGlobalOrg />);
    await view.render();

    await waitUntil(
      () => view.container.querySelector('[data-testid="global-books-active-standard"]') !== null,
      'settings card active standard',
    );
    expect(view.container.querySelector('[data-testid="global-books-active-standard"]')?.textContent).toBe('US GAAP');
    expect(view.container.querySelector('[data-testid="global-books-chart-version"]')?.textContent).toBe('2026.1');
    expect(view.container.querySelector('[data-testid="global-books-fy-end"]')?.textContent).toBe('December');
    expect(view.container.querySelector('[data-testid="global-books-lock-badge"]')?.textContent).toBe(
      en.globalBooks.settings.unlockedBadge,
    );

    const form = view.container.querySelector('[data-testid="global-books-settings-form"]') as FakeDomNode;
    expect(form).not.toBeNull();
    await act(async () => {
      submitForm(form);
    });
    await waitUntil(() => testState.configureCalls.length === 1, 'settings save submitted');
    expect(testState.configureCalls[0]).toMatchObject({ regime: 'us_gaap', fiscalYearEndMonth: 12 });
    await view.unmount();
  });

  it('renders <GlobalBooksSettingsCard /> as locked and hides editor after first journal entry', async () => {
    testState.effective = makeEffective({ regime: 'ifrs_sme', version: '2026.1', fiscalYearEndMonth: 12, locked: true });
    const view = mount(<GlobalBooksSettingsCard role="owner" countryCode="SG" isGlobalOrg />);
    await view.render();

    await waitUntil(
      () => view.container.querySelector('[data-testid="global-books-locked-note"]') !== null,
      'locked note mounted',
    );
    expect(view.container.querySelector('[data-testid="global-books-settings-form"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="global-books-lock-badge"]')?.textContent).toBe(
      en.globalBooks.settings.lockedBadge,
    );
    expect(view.container.querySelector('[data-testid="global-books-active-standard"]')?.textContent).toBe(
      'IFRS for SMEs',
    );
    await view.unmount();
  });

  it('renders <InternationalStatementsPanel /> for US GAAP, UK GAAP, and IFRS for SMEs with balanced/diff badges and zero HTKK/TT133/Hoi Ly', () => {
    const cases: Array<{ regime: InternationalAccountingRegime; currency: string; expectedTitleEn: string; expectedTitleVi: string }> = [
      { regime: 'us_gaap', currency: 'USD', expectedTitleEn: 'Income Statement', expectedTitleVi: 'Bảng cân đối kế toán (US GAAP)' },
      { regime: 'uk_gaap', currency: 'GBP', expectedTitleEn: 'Profit and Loss Account', expectedTitleVi: 'Báo cáo lãi lỗ (UK GAAP)' },
      { regime: 'ifrs_sme', currency: 'SGD', expectedTitleEn: 'Statement of Financial Position', expectedTitleVi: 'Báo cáo tình hình tài chính (IFRS for SMEs)' },
    ];

    for (const c of cases) {
      setActiveLocale('en');
      const enHtml = renderToStaticMarkup(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InternationalStatementsPanel
              international={makeIntlPayload(c.regime, c.currency, { balanced: true })}
              period={{ from: '2026-01-01', to: '2026-03-31' }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
      expect(enHtml).toContain(c.expectedTitleEn);
      expect(enHtml).toContain(c.currency);
      expect(enHtml).toContain(en.globalBooks.statements.balanced);
      expect(enHtml).toContain('data-testid="intl-balance-sheet"');
      expect(enHtml).toContain('data-testid="intl-income-statement"');
      expect(enHtml).toContain('data-testid="intl-cash-flow"');
      expect(enHtml).toContain('data-testid="intl-statements-context-summary"');
      expect(enHtml).not.toContain('HTKK');
      expect(enHtml).not.toContain('TT133');
      expect(enHtml).not.toContain('TK 131');
      expect(enHtml).not.toContain('Ask Ly');
      expect(enHtml).not.toContain('Hỏi Ly');

      setActiveLocale('vi');
      const viHtml = renderToStaticMarkup(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InternationalStatementsPanel
              international={makeIntlPayload(c.regime, c.currency, { balanced: false, diff: '125.50' })}
              period={{ from: '2026-01-01', to: '2026-03-31' }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
      expect(viHtml).toContain(c.expectedTitleVi);
      expect(viHtml).toContain('Chênh lệch');
      expect(viHtml).not.toContain('HTKK');
      expect(viHtml).not.toContain('Hỏi Ly');
    }
  });

  it('keeps en.ts and vi.ts globalBooks message keys in exact parity and enforces SPDX/Vy-only guardrails', () => {
    const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v !== null && typeof v === 'object' ? flattenKeys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(flattenKeys(en.globalBooks).sort()).toEqual(flattenKeys(viMessages.globalBooks).sort());

    const files = [
      '../src/components/finance/global-finance-setup-card.tsx',
      '../src/components/finance/global-books-settings-card.tsx',
      '../src/components/finance/international-statements-panel.tsx',
    ];
    for (const rel of files) {
      const source = readFileSync(new URL(rel, import.meta.url), 'utf8');
      expect(source.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(source).not.toContain('\u2014');
      expect(source).not.toContain('Hỏi Ly');
      expect(source).not.toContain('Ask Ly');
    }
  });
});
