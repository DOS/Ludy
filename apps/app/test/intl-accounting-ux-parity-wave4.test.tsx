// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware International Accounting Standards UX parity Wave 4 (Refs #12202):
// Fixed Assets, Employee Advances, Journal, and Vouchers.
// Verifies Global orgs (us_gaap, uk_gaap, ifrs_sme; USD/EUR) and Vietnam orgs (tt133; VND),
// org-switch slug guards, currency-aware decimal validation, bilingual vi/en parity, and zero VN regressions.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type EmployeeAdvanceView, type ExpenseClaimView, type FixedAsset, type UnregisteredAsset } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  accountsFit,
  countUnregisteredByKind,
  defaultAccounts,
  findDuplicateAsset,
  fixedAssetFieldProblem,
  fixedAssetFormProblem,
  fixedAssetInput,
  formFromUnregistered,
  summarizeFixedAssets,
  type FixedAssetForm,
} from '../src/lib/fixed-assets.ts';
import {
  advancesCsvFilename,
  collectWorkspaceLyFlags,
  computeAdvancesKpis,
  computeClaimDeltaPreview,
  evaluateDraftClaimLines,
  isCashOrBankPayoutAccount,
  isClaimExpenseAccount,
  isNonNegativeBookAmount,
  isPositiveBookAmount,
  previewAdvanceJournalLines,
  previewAdvanceRefundJournalLines,
  resolveDefaultClaimExpenseAccount,
  type DraftExpenseClaimLine,
} from '../src/lib/accounting-advances.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  advanceCreateMock: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <a href="#link" className={className}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ searchStr: '', hash: '', pathname: '/acme/fixed-assets' }),
  useSearch: () => ({}),
  useNavigate: () => vi.fn(),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: undefined, entities: [], chosen: null }),
}));

vi.mock('../src/components/form-panel.tsx', () => ({
  FormPanel: ({
    title,
    description,
    children,
    footer,
  }: {
    title: string;
    description?: ReactNode;
    children: ReactNode;
    footer?: ReactNode;
  }) => (
    <section data-testid="form-panel">
      <h2>{title}</h2>
      {description && <p>{description}</p>}
      <form>{children}</form>
      <div>{footer}</div>
    </section>
  ),
  DuplicateHint: ({ children }: { children?: ReactNode }) => (children ? <div>{children}</div> : null),
}));

vi.mock('@ludy/ui/components/menu', () => ({
  Menu: ({ children }: { children?: ReactNode }) => <div data-testid="menu">{children}</div>,
  MenuTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) => (
    <div data-testid="menu-trigger">
      {render}
      {children}
    </div>
  ),
  MenuContent: ({ children }: { children?: ReactNode }) => <div data-testid="menu-content">{children}</div>,
  MenuItem: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  MenuChevron: () => null,
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <div data-testid={typeof props['data-testid'] === 'string' ? props['data-testid'] : undefined}>{children}</div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/components/export-template-drawer.tsx', () => ({
  ExportTemplateDrawer: () => null,
}));

vi.mock('../src/components/unbooked-ad-invoices-strip.tsx', () => ({
  UnbookedAdInvoicesStrip: () => null,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  state.qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => {
              const handler = state.queryHandlers.get(path.join('.'));
              if (handler) return handler(opts?.input);
              return Promise.reject(new Error('not fetched in SSR test'));
            },
          });
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { input?: unknown; initialPageParam?: unknown; getNextPageParam?: unknown }) => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
            initialPageParam: opts?.initialPageParam,
            getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const baseClient = node([]) as Record<string, unknown>;
  return {
    client: new Proxy(baseClient, {
      get: (target, prop: string) => {
        if (prop === 'advanceRequests') {
          return {
            create: (...args: unknown[]) => state.advanceCreateMock(...args),
          };
        }
        return target[prop];
      },
    }),
    orpc: node([]),
    queryClient: state.qc,
    apiFetch: () => Promise.reject(new Error('not fetched')),
    fetchFile: () => Promise.reject(new Error('not fetched')),
    uploadFiles: () => Promise.reject(new Error('not uploaded')),
    getCurrentOrg: () => 'acme',
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { AssetFormPanel, EndPanel, FixedAssetsPage, OpeningCheck, UnregisteredLines } = await import(
  '../src/routes/fixed-assets.tsx'
);
const {
  AccountingAdvancesPage,
  AdvancesLyFlagsPanel,
  NewAdvanceSheet,
  NewExpenseClaimSheet,
  ReturnCashRefundSheet,
} = await import('../src/routes/accounting-advances.tsx');
const { AdvanceRefundProposalCard, AdvanceRequestProposalCard, ExpenseClaimProposalCard } = await import(
  '../src/components/employee-advance-proposal-cards.tsx'
);
const { JournalPage } = await import('../src/routes/journal.tsx');
const { VouchersPage } = await import('../src/routes/vouchers.tsx');

function render(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'VND'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;');
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

const domValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setDomInputValue(node: FakeDomNode, value: string): void {
  domValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function setDomSelectValue(node: FakeDomNode, value: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === value;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

beforeEach(() => {
  state.qc.clear();
  state.queryHandlers.clear();
  state.advanceCreateMock.mockReset();
});

// ---------------------------------------------------------------------------
// 1. Fixed Assets: International vs VN domain helpers + SSR
// ---------------------------------------------------------------------------
describe('Fixed Assets regime & currency parity (#12202)', () => {
  const intlForm = (over: Partial<FixedAssetForm> = {}): FixedAssetForm => ({
    kind: 'fixed_asset',
    name: 'MacBook Pro 16',
    cost: '2,499.99',
    ...defaultAccounts('fixed_asset', 'us_gaap'),
    startMonth: '2026-10',
    months: '36',
    ...over,
  });

  it('provides international default accounts for us_gaap/uk_gaap/ifrs_sme and preserves VN TT133 defaults', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(defaultAccounts('fixed_asset', regime)).toEqual({
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
      });
      expect(defaultAccounts('prepaid_cost', regime)).toEqual({
        assetAccount: '1300',
        accumulatedAccount: '',
        expenseAccount: '6200',
      });
    }
    expect(defaultAccounts('fixed_asset', 'tt133')).toEqual({
      assetAccount: '2111',
      accumulatedAccount: '2141',
      expenseAccount: '6422',
    });
    expect(defaultAccounts('prepaid_cost')).toEqual({
      assetAccount: '242',
      accumulatedAccount: '',
      expenseAccount: '6422',
    });
  });

  it('validates international chart accounts and decimal book currencies (USD/EUR) matching backend rules', () => {
    const usdOpts = { currency: 'USD', locale: 'en' as const, regime: 'us_gaap' as const };
    expect(fixedAssetFormProblem(intlForm(), usdOpts)).toBeNull();
    expect(fixedAssetInput(intlForm(), usdOpts)).toEqual({
      kind: 'fixed_asset',
      name: 'MacBook Pro 16',
      cost: '2499.99',
      assetAccount: '1500',
      accumulatedAccount: '1510',
      expenseAccount: '6200',
      startMonth: '2026-10',
      months: 36,
    });

    // Intangible asset (1600/1610) & prepaid (1300) & WIP/COGS/Other expense accounts
    expect(
      accountsFit(
        intlForm({ assetAccount: '1600', accumulatedAccount: '1610', expenseAccount: '5000' }),
        'ifrs_sme',
      ),
    ).toBe(true);
    expect(
      accountsFit(
        intlForm({ kind: 'prepaid_cost', assetAccount: '1300', accumulatedAccount: '', expenseAccount: '1220' }),
        'uk_gaap',
      ),
    ).toBe(true);
    // Rejects P&L Summary 8900, mismatched asset/accum pair, or VN codes under international regime
    expect(accountsFit(intlForm({ expenseAccount: '8900' }), 'us_gaap')).toBe(false);
    expect(accountsFit(intlForm({ assetAccount: '1500', accumulatedAccount: '1610' }), 'us_gaap')).toBe(false);
    expect(accountsFit(intlForm({ assetAccount: '2111', accumulatedAccount: '2141', expenseAccount: '6422' }), 'us_gaap')).toBe(false);

    // Decimal precision: USD allows up to 2 decimals (locale-aware); rejects 3 decimals, 0, negative
    expect(fixedAssetFieldProblem(intlForm({ cost: '1.250,50' }), 'cost', { currency: 'EUR', locale: 'vi', regime: 'ifrs_sme' })).toBe(false);
    expect(fixedAssetFieldProblem(intlForm({ cost: '1250.555' }), 'cost', usdOpts)).toBe(true);
    expect(fixedAssetFieldProblem(intlForm({ cost: '0.00' }), 'cost', usdOpts)).toBe(true);
    expect(fixedAssetFieldProblem(intlForm({ cost: '-10.50' }), 'cost', usdOpts)).toBe(true);

    // Brought-forward decimals in USD
    expect(
      fixedAssetFieldProblem(
        intlForm({ cost: '1200.00', months: '24', broughtAmount: '600.50', broughtMonths: '12' }),
        'broughtForward',
        usdOpts,
      ),
    ).toBe(false);
    expect(
      fixedAssetFieldProblem(
        intlForm({ cost: '1200.00', months: '24', broughtAmount: '1200.01', broughtMonths: '12' }),
        'broughtForward',
        usdOpts,
      ),
    ).toBe(true);
    expect(
      fixedAssetFieldProblem(
        intlForm({ cost: '1200.00', months: '24', broughtAmount: '600.555', broughtMonths: '12' }),
        'broughtForward',
        usdOpts,
      ),
    ).toBe(true);

    // Zero-decimal VND still rejects fractional amounts
    expect(
      fixedAssetFieldProblem(
        {
          kind: 'fixed_asset',
          name: 'Máy in',
          cost: '1000000.5',
          ...defaultAccounts('fixed_asset', 'tt133'),
          startMonth: '2026-10',
          months: '12',
        },
        'cost',
        { currency: 'VND', locale: 'vi', regime: 'tt133' },
      ),
    ).toBe(true);
  });

  it('handles international unregistered purchase lines, duplicate hints, and decimal KPI summaries', () => {
    const intangLine: UnregisteredAsset = {
      documentId: '0190a000-0000-7000-8000-0000000000d2',
      lineNo: 1,
      description: 'Annual Patent License',
      invoiceDate: '2026-10-10',
      account: '1600',
      amount: '4800.00',
      kind: 'fixed_asset',
      adjustment: false,
    };
    const filled = formFromUnregistered(intangLine, 'us_gaap');
    expect(filled).toMatchObject({
      assetAccount: '1600',
      accumulatedAccount: '1610',
      expenseAccount: '6200',
      cost: '4800.00',
    });
    // Also infers international defaults before booksRegime resolves (async race safety)
    expect(formFromUnregistered(intangLine)).toMatchObject({
      assetAccount: '1600',
      accumulatedAccount: '1610',
      expenseAccount: '6200',
    });
    // Preserves 3-decimal KWD amounts in Vietnamese locale without misreading "." as thousands separator
    const kwdForm = formFromUnregistered({ ...intangLine, amount: '1.234' }, 'ifrs_sme', {
      currency: 'KWD',
      locale: 'vi',
    });
    expect(kwdForm.cost).toBe('1,234');
    expect(fixedAssetInput({ ...kwdForm, months: '12' }, { currency: 'KWD', locale: 'vi', regime: 'ifrs_sme' }).cost).toBe('1.234');
    expect(countUnregisteredByKind([{ account: '1500' }, { account: '1600' }, { account: '1300' }])).toEqual({
      total: 3,
      fixedAssetCount: 2,
      prepaidCount: 1,
    });
    expect(
      findDuplicateAsset(
        [{ name: 'MacBook Pro 16', cost: '2499.9900', ended: null }],
        'macbook pro 16 ',
        '2,499.99',
        'USD',
        'en',
      ),
    ).not.toBeNull();
    const summary = summarizeFixedAssets(
      [
        {
          kind: 'fixed_asset',
          cost: '1000.00',
          posted: '0',
          remaining: '1000.00',
          startMonth: '2026-01',
          months: 12,
          ended: null,
          broughtForward: null,
        },
      ],
      'all',
      '2026-02',
      'USD',
    );
    expect(summary.estimatedMonthlyCharge).toBe('83.33');
  });

  it.each(['en', 'vi'] as const)(
    'hides VN TT45 CapitalizationGuardPanel and VN account tokens on Global FixedAssetsPage (%s)',
    (locale) => {
      state.qc.setQueryData(['org', 'get'], {
        slug: 'acme',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      state.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: undefined, date: vietnamToday() }], {
        regime: 'us_gaap',
      });
      const usdAsset: FixedAsset = {
        id: '0190a000-0000-7000-8000-0000000000a9',
        kind: 'fixed_asset',
        name: 'MacBook Pro 16',
        cost: '2499.99',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
        startMonth: '2026-01',
        months: 36,
        broughtForward: null,
        lastMonth: '2028-12',
        ended: null,
        source: null,
        posted: '208.33',
        postedMonths: 3,
        remaining: '2291.66',
        lastPostedMonth: '2026-03',
        disposal: 'none',
      };
      state.qc.setQueryData(['fixedAssets', 'list', { legalEntityId: undefined }], [usdAsset]);
      state.qc.setQueryData(['fixedAssets', 'unregistered', { legalEntityId: undefined }], {
        lines: [],
        total: 0,
        covered: 0,
      });
      state.qc.setQueryData(['fixedAssets', 'openingCheck', { legalEntityId: undefined }], null);
      state.qc.setQueryData(
        ['fixedAssets', 'capitalizationGuard', { includeAi: false, language: locale }],
        {
          legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
          regime: 'us_gaap',
          chartVersion: '2026.1',
          fromDate: '2026-01-01',
          toDate: '2026-03-31',
          thresholds: { tscdMinVnd: '2500', prepaidMinVnd: '1000', prepaidMaxVnd: '2499.99' },
          summary: {
            totalCandidates: 0,
            tscdCount: 0,
            prepaidCount: 0,
            totalAtRiskVnd: '0',
            tscdExposureVnd: '0',
            prepaidExposureVnd: '0',
            truncated: false,
          },
          ai: 'off',
          fallback: true,
          candidates: [],
        },
      );

      const html = render(<FixedAssetsPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).fixedAssets;
      expect(html).toContain('data-testid="capitalization-guard-panel"');
      expect(html).toContain('data-pack="global"');
      expect(html).toContain('US GAAP');
      expect(html).not.toMatch(/Circular 45|Thông tư 45|TT45|TT 45|30M|30tr|\b(?:211|213|214|242)\b/);
      expect(html).toContain(msgs.intl.tabs.prepaid);
      expect(html).toContain(msgs.intl.tabs.fixed_asset);

      const formHtml = render(
        <AssetFormPanel line={null} isGlobalOrg regime="us_gaap" bookCurrency="USD" onClose={() => undefined} />,
        locale,
        'USD',
      );
      expect(formHtml).toContain('USD');
      expect(formHtml).toContain('inputMode="decimal"');
      expect(formHtml).not.toMatch(/Circular 45|Thông tư 45|TT45|VND|\b(?:211|214|242)\b/);

      const prefilledFormHtml = render(
        <AssetFormPanel
          line={null}
          prefill={{
            kind: 'fixed_asset',
            name: 'Office Server',
            cost: '3250.75',
            assetAccount: '1500',
            accumulatedAccount: '1510',
            expenseAccount: '6200',
            startMonth: '2026-06',
            months: '36',
            candidateKey: 'entry-1:1',
            reclassificationDate: '2026-06-15',
          }}
          isGlobalOrg
          regime="us_gaap"
          bookCurrency="USD"
          onClose={() => undefined}
        />,
        locale,
        'USD',
      );
      expect(prefilledFormHtml).not.toMatch(/Circular 45|Thông tư 45|TT45|TT 45|VND|\b(?:211|214|242)\b/);
      expect(prefilledFormHtml).toContain(locale === 'vi' ? '3.250,75' : '3,250.75');

      const endHtml = render(<EndPanel asset={usdAsset} slug="acme" isGlobalOrg onClose={() => undefined} />, locale, 'USD');
      expect(endHtml).not.toMatch(/\b214\b|\b811\b/);
    },
  );

  it('preserves VN CapitalizationGuardPanel and guards against stale Global org cache on org switch', () => {
    state.qc.setQueryData(['org', 'get'], {
      slug: 'acme',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    state.qc.setQueryData(['fixedAssets', 'list', { legalEntityId: undefined }], []);
    const vnHtml = render(<FixedAssetsPage />, 'en', 'VND');
    expect(vnHtml).toContain('capitalization-guard');

    // Org switch guard: stale Global org ('other') must NOT flip CapitalizationGuardPanel to Global on route 'acme'.
    state.qc.setQueryData(['org', 'get'], {
      slug: 'other',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const switchedHtml = render(<FixedAssetsPage />, 'en', 'VND');
    expect(switchedHtml).toContain('capitalization-guard');
    expect(switchedHtml).not.toContain('data-pack="global"');
  });

  it('renders neutral Global copy on UnregisteredLines and OpeningCheck', () => {
    state.qc.setQueryData(['fixedAssets', 'unregistered', { legalEntityId: undefined }], {
      lines: [
        {
          documentId: '0190a000-0000-7000-8000-0000000000d3',
          lineNo: 1,
          description: 'Office Server',
          invoiceDate: '2026-10-12',
          account: '1500',
          amount: '3200.50',
          kind: 'fixed_asset',
          adjustment: false,
        },
      ],
      total: 1,
      covered: 0,
    });
    const unregHtml = render(<UnregisteredLines canEnter isGlobalOrg onEnter={() => undefined} />, 'en', 'USD');
    expect(unregHtml).toContain('Office Server');
    expect(unregHtml).not.toMatch(/\b211\b|\b213\b|\b242\b/);

    state.qc.setQueryData(['fixedAssets', 'openingCheck', { legalEntityId: undefined }], {
      openingDate: '2025-12-31',
      accounts: [{ account: '1510', registered: '500.00', opening: '500.00', difference: '0' }],
      differences: [],
      moved: [],
      open: 0,
    });
    const checkHtml = render(<OpeningCheck isGlobalOrg />, 'en', 'USD');
    expect(checkHtml).toContain(en.fixedAssets.intl.openingCheck.ok);
    expect(checkHtml).not.toMatch(/\b214\b/);
  });
});

// ---------------------------------------------------------------------------
// 2. Employee Advances: Currency validation, international accounts & VAT gate
// ---------------------------------------------------------------------------
describe('Employee Advances regime & currency parity (#12202)', () => {
  const sampleUsdAdvance: EmployeeAdvanceView = {
    id: '11111111-1111-4111-8111-111111111191',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: '22222222-2222-4222-8222-222222222291',
    partyName: 'Alex Rivera',
    advanceDate: '2026-10-01',
    dueDate: '2026-10-15',
    amount: '500.50',
    settledAmount: '100.25',
    remainingAmount: '400.25',
    currency: 'USD',
    payoutAccount: '1010',
    purpose: 'Client onsite travel',
    status: 'partially_settled',
    proposalId: null,
    payoutVoucherId: null,
    payoutJournalEntryId: null,
    isOverdue: true,
    lyFlags: [{ code: 'overdue_advance_141', severity: 'warning', daysOverdue: 40 }],
    createdBy: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
  };

  const sampleUsdClaim: ExpenseClaimView = {
    id: '33333333-3333-4333-8333-333333333391',
    legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    partyId: sampleUsdAdvance.partyId,
    partyName: 'Alex Rivera',
    kind: 'advance_settlement',
    advanceId: sampleUsdAdvance.id,
    claimDate: '2026-11-15',
    title: 'Client travel settlement',
    totalNet: '300.00',
    totalVat: '25.50',
    totalAmount: '325.50',
    deltaAmount: '-74.75',
    deltaMode: 'keep_open',
    payoutAccount: null,
    hasVatNonCashRisk: true,
    hasMissingInvoice: false,
    lyFlags: [{ code: 'non_cash_vat_risk_5m', severity: 'warning', lineNos: [1], threshold: '5000000' }],
    status: 'draft',
    proposalId: null,
    settlementJournalEntryId: null,
    deltaVoucherId: null,
    createdBy: null,
    createdAt: '2026-11-15T00:00:00.000Z',
    updatedAt: '2026-11-15T00:00:00.000Z',
  };

  it('validates positive and non-negative decimal amounts via decimal.js without breaking whole VND', () => {
    expect(isPositiveBookAmount('250.75', 'USD', 'en')).toBe(true);
    expect(isPositiveBookAmount('1,250.50', 'USD', 'en')).toBe(true);
    expect(isPositiveBookAmount('1.250,50', 'EUR', 'vi')).toBe(true);
    expect(isPositiveBookAmount('250.755', 'USD', 'en')).toBe(false);
    expect(isPositiveBookAmount('0.00', 'USD', 'en')).toBe(false);
    expect(isPositiveBookAmount('-10.00', 'USD', 'en')).toBe(false);

    expect(isNonNegativeBookAmount('0', 'USD', 'en')).toBe(true);
    expect(isNonNegativeBookAmount('0.00', 'USD', 'en')).toBe(true);
    expect(isNonNegativeBookAmount('12.34', 'USD', 'en')).toBe(true);
    expect(isNonNegativeBookAmount('12.345', 'USD', 'en')).toBe(false);
    expect(isNonNegativeBookAmount('', 'USD', 'en')).toBe(false);

    // Zero-decimal VND still requires whole numbers
    expect(isPositiveBookAmount('5000000', 'VND', 'vi')).toBe(true);
    expect(isPositiveBookAmount('5000000.5', 'VND', 'vi')).toBe(false);
    expect(isNonNegativeBookAmount('0', 'VND', 'vi')).toBe(true);
    expect(isNonNegativeBookAmount('100.5', 'VND', 'vi')).toBe(false);
  });

  it('accepts international expense/asset/cash accounts and preserves VN chart filters', () => {
    for (const code of ['5000', '6100', '6200', '6300', '7100', '7900', '8000', '1200', '1300']) {
      expect(isClaimExpenseAccount(code, 'us_gaap'), code).toBe(true);
    }
    for (const rejected of ['8900', '1290', '1000', '1010', '2000', '4000']) {
      expect(isClaimExpenseAccount(rejected, 'us_gaap'), rejected).toBe(false);
    }
    expect(isCashOrBankPayoutAccount('1000', 'ifrs_sme')).toBe(true);
    expect(isCashOrBankPayoutAccount('1010', 'ifrs_sme')).toBe(true);
    expect(isCashOrBankPayoutAccount('1111', 'ifrs_sme')).toBe(false);
    expect(isClaimExpenseAccount('6422', 'tt133')).toBe(true);
    expect(isClaimExpenseAccount('242', 'tt133')).toBe(true);
    expect(isClaimExpenseAccount('152', 'tt133')).toBe(true);
    expect(isClaimExpenseAccount('5000', 'tt133')).toBe(false);

    expect(previewAdvanceJournalLines({ amount: '250.5', payoutAccount: '1010' }, 'us_gaap')).toEqual([
      { account: '1130', debit: '250.5', credit: '0' },
      { account: '1010', debit: '0', credit: '250.5' },
    ]);
    expect(previewAdvanceRefundJournalLines({ amount: '50.25', receiptAccount: '1000' }, 'us_gaap')).toEqual([
      { account: '1000', debit: '50.25', credit: '0' },
      { account: '1130', debit: '0', credit: '50.25' },
    ]);
    expect(advancesCsvFilename('open', 'acme', '2026-12-23', 'all', true)).toBe('acme-employee-advances-open-2026-12-23.csv');
    expect(advancesCsvFilename('open', 'acme', '2026-12-23', 'all', false)).toBe('acme-tk141-advances-open-2026-12-23.csv');

    // Code-sorted full international chart puts 1200 Merchandise Inventory first; default must still pick 6200 (not 1200)
    const sortedIntlChart = [
      { code: '1200', name: 'Merchandise Inventory' },
      { code: '1210', name: 'Raw Materials Inventory' },
      { code: '1300', name: 'Prepaid Expenses' },
      { code: '5000', name: 'Cost of Goods Sold' },
      { code: '6100', name: 'Selling and Marketing Expenses' },
      { code: '6200', name: 'General and Administrative Expenses' },
      { code: '6300', name: 'Other Operating Expenses' },
    ];
    expect(resolveDefaultClaimExpenseAccount(sortedIntlChart, 'us_gaap')).toBe('6200');
    expect(resolveDefaultClaimExpenseAccount(sortedIntlChart.filter((a) => a.code !== '6200'), 'us_gaap')).toBe('6100');
    expect(
      resolveDefaultClaimExpenseAccount(
        [
          { code: '152' },
          { code: '242' },
          { code: '6421' },
          { code: '6422' },
        ],
        'tt133',
      ),
    ).toBe('6422');
  });

  it('preserves exact decimals and skips VN Decree 181 5M VAT risk on Global draft claims & KPIs', () => {
    const highCashUsdLines: DraftExpenseClaimLine[] = [
      {
        localId: 'l1',
        expenseDate: '2026-12-15',
        description: 'Conference venue deposit',
        expenseAccount: '6200',
        amountNet: '5500000.25',
        vatAmount: '500000.50',
        vatDeductible: true,
        paymentMethod: 'cash',
        vendorName: 'Northwind Venues LLC',
        vendorTaxCode: '',
        invoiceSeries: '',
        invoiceNumber: 'INV-9001',
        invoiceDate: '2026-12-15',
      },
    ];

    const globalEval = evaluateDraftClaimLines(highCashUsdLines, {
      isGlobalPack: true,
      currency: 'USD',
      locale: 'en',
    });
    expect(globalEval.totalNet).toBe('5500000.25');
    expect(globalEval.totalVat).toBe('500000.5');
    expect(globalEval.totalAmount).toBe('6000000.75');
    expect(globalEval.hasVatNonCashRisk).toBe(false);
    expect(globalEval.nonCashVatRiskLineNos).toEqual([]);

    // Same lines on VN pack still trigger Decree 181 5M VND non-cash VAT risk
    const vnEval = evaluateDraftClaimLines(highCashUsdLines, { isGlobalPack: false });
    expect(vnEval.hasVatNonCashRisk).toBe(true);
    expect(vnEval.nonCashVatRiskLineNos).toEqual([1]);

    // Delta and KPI preserve cents without truncating to integer
    expect(computeClaimDeltaPreview('advance_settlement', '325.50', '400.25')).toEqual({
      deltaAmount: '-74.75',
      absDeltaAmount: '74.75',
      suggestedDeltaMode: 'keep_open',
      direction: 'refund',
    });
    expect(computeAdvancesKpis([sampleUsdAdvance], [sampleUsdClaim], { isGlobalPack: true })).toEqual({
      openAdvanceTotal: '400.25',
      openAdvanceCount: 1,
      overdueCount: 1,
      pendingClaimsCount: 0,
      vatRiskCount: 0,
    });
    expect(collectWorkspaceLyFlags([sampleUsdAdvance], [sampleUsdClaim], { isGlobalPack: true })).toEqual({
      overdueAdvancesCount: 1,
      maxDaysOverdue: 40,
      nonCashVatRiskClaimsCount: 0,
      missingInvoiceClaimsCount: 0,
      totalFlaggedCount: 1,
    });
  });

  it.each(['en', 'vi'] as const)(
    'hides VN 5M VAT KPI, Ly 5M alert, and TK 141/VND copy on Global Employee Advances workspace & sheets (%s)',
    (locale) => {
      state.qc.setQueryData(['org', 'get'], {
        slug: 'acme',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      state.qc.setQueryData(['advanceRequests', 'list', { limit: 200 }], {
        legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        items: [sampleUsdAdvance],
      });
      state.qc.setQueryData(['expenseClaims', 'list', { limit: 200 }], {
        legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        items: [sampleUsdClaim],
      });

      const pageHtml = render(<AccountingAdvancesPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).accountingAdvances;
      expect(pageHtml).toContain(escapeHtml(msgs.intl.title));
      expect(pageHtml).not.toContain('data-testid="kpi-vat-risk-5m"');
      expect(pageHtml).not.toContain('data-testid="ly-flag-non-cash-5m"');
      expect(pageHtml).not.toMatch(/TK\s*141|Decree 181|Nghị định 181|\bVND\b/);

      const flagsHtml = render(
        <AdvancesLyFlagsPanel advances={[sampleUsdAdvance]} claims={[sampleUsdClaim]} isGlobalOrg />,
        locale,
        'USD',
      );
      expect(flagsHtml).toContain('data-testid="ly-flag-overdue-141"');
      expect(flagsHtml).not.toContain('data-testid="ly-flag-non-cash-5m"');
      expect(flagsHtml).not.toMatch(/TK\s*141|Decree 181|Nghị định 181/);

      const advanceSheetHtml = render(
        <NewAdvanceSheet
          open
          onOpenChange={() => undefined}
          parties={[{ id: sampleUsdAdvance.partyId, name: 'Alex Rivera' }]}
          cashBankAccounts={[
            { code: '1000', name: 'Cash on Hand' },
            { code: '1010', name: 'Cash in Bank' },
          ]}
          regime="us_gaap"
          bookCurrency="USD"
          isGlobalOrg
          defaultDate="2026-12-23"
          onCompleted={() => undefined}
        />,
        locale,
        'USD',
      );
      expect(advanceSheetHtml).toContain('USD');
      expect(advanceSheetHtml).toContain('inputMode="decimal"');
      expect(advanceSheetHtml).toContain('1010');
      expect(advanceSheetHtml).not.toMatch(/TK\s*141|111\*|112\*|\bVND\b/);

      const claimSheetHtml = render(
        <NewExpenseClaimSheet
          open
          onOpenChange={() => undefined}
          initialKind="advance_settlement"
          initialAdvance={sampleUsdAdvance}
          openAdvances={[sampleUsdAdvance]}
          parties={[{ id: sampleUsdAdvance.partyId, name: 'Alex Rivera' }]}
          cashBankAccounts={[{ code: '1010', name: 'Cash in Bank' }]}
          expenseAccounts={[
            { code: '1200', name: 'Merchandise Inventory' },
            { code: '1300', name: 'Prepaid Expenses' },
            { code: '5000', name: 'Cost of Goods Sold' },
            { code: '6200', name: 'General and Administrative Expenses' },
          ]}
          regime="us_gaap"
          bookCurrency="USD"
          isGlobalOrg
          defaultDate="2026-12-23"
          onCompleted={() => undefined}
        />,
        locale,
        'USD',
      );
      expect(claimSheetHtml).toContain('1200');
      expect(claimSheetHtml).toContain('1300');
      expect(claimSheetHtml).toContain('5000');
      expect(claimSheetHtml).toMatch(
        /<option[^>]*selected=""[^>]*value="6200"|<option[^>]*value="6200"[^>]*selected=""/,
      );
      expect(claimSheetHtml).toContain('USD');
      expect(claimSheetHtml).not.toContain('data-testid="claim-live-5m-vat-alert"');
      expect(claimSheetHtml).not.toMatch(/TK\s*141|TK\s*1331|5M VND|5 triệu|\bVND\b/);

      const refundHtml = render(
        <ReturnCashRefundSheet
          open
          onOpenChange={() => undefined}
          advance={sampleUsdAdvance}
          cashBankAccounts={[{ code: '1010', name: 'Cash in Bank' }]}
          regime="us_gaap"
          bookCurrency="USD"
          isGlobalOrg
          defaultDate="2026-12-23"
          onCompleted={() => undefined}
        />,
        locale,
        'USD',
      );
      expect(refundHtml).toContain('USD');
      expect(refundHtml).not.toMatch(/TK\s*141|\bVND\b/);

      const reqCardHtml = render(
        <AdvanceRequestProposalCard
          advance={{
            advanceId: sampleUsdAdvance.id,
            legalEntityId: sampleUsdAdvance.legalEntityId,
            partyId: sampleUsdAdvance.partyId,
            partyName: 'Alex Rivera',
            date: '2026-10-01',
            dueDate: '2026-10-15',
            amount: '500.50',
            total: '500.50',
            currency: 'USD',
            payoutAccount: '1010',
            purpose: 'Client onsite travel',
            regime: 'us_gaap',
          }}
          slug="acme"
          accountName={(code) => (code === '1130' ? 'Employee Advances' : 'Cash in Bank')}
        />,
        locale,
        'USD',
      );
      expect(reqCardHtml).toContain('1130');
      expect(reqCardHtml).not.toContain('>141<');
      expect(reqCardHtml).not.toMatch(/TK\s*141|111\*|112\*/);

      const refCardHtml = render(
        <AdvanceRefundProposalCard
          refund={{
            advanceId: sampleUsdAdvance.id,
            legalEntityId: sampleUsdAdvance.legalEntityId,
            partyId: sampleUsdAdvance.partyId,
            partyName: 'Alex Rivera',
            date: '2026-10-05',
            amount: '100.25',
            total: '100.25',
            currency: 'USD',
            receiptAccount: '1000',
            note: 'Unused cash returned',
            regime: 'us_gaap',
          }}
          slug="acme"
          accountName={(code) => (code === '1130' ? 'Employee Advances' : 'Cash on Hand')}
        />,
        locale,
        'USD',
      );
      expect(refCardHtml).toContain('1130');
      expect(refCardHtml).not.toContain('>141<');
      expect(refCardHtml).not.toMatch(/TK\s*141/);

      const claimCardHtml = render(
        <ExpenseClaimProposalCard
          claim={{
            claimId: sampleUsdClaim.id,
            legalEntityId: sampleUsdClaim.legalEntityId,
            partyId: sampleUsdClaim.partyId,
            partyName: 'Alex Rivera',
            kind: 'advance_settlement',
            advanceId: sampleUsdAdvance.id,
            date: '2026-11-15',
            title: 'Client travel settlement',
            totalNet: '300.00',
            totalVat: '25.50',
            totalAmount: '325.50',
            total: '325.50',
            deltaAmount: '-74.75',
            deltaMode: 'keep_open',
            payoutAccount: '1010',
            hasVatNonCashRisk: false,
            hasMissingInvoice: true,
            acknowledgeNonCashVatRisk: false,
            lyFlags: [{ code: 'missing_vat_invoice', severity: 'warning', lineNos: [1] }],
            lineCount: 1,
            regime: 'us_gaap',
          }}
          slug="acme"
          accountName={(code) => code}
          linesOverride={[]}
        />,
        locale,
        'USD',
      );
      expect(claimCardHtml).not.toMatch(/TK\s*141|\(141\)|111\*|112\*|Decree 181|Nghị định 181/);
    },
  );

  it('resolves untouched claim line to 6200 (not 6100) when accounts arrive before regime resolves', async () => {
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const intlAccounts = [
      { code: '1200', name: 'Merchandise Inventory' },
      { code: '1300', name: 'Prepaid Expenses' },
      { code: '5000', name: 'Cost of Goods Sold' },
      { code: '6100', name: 'Selling and Marketing Expenses' },
      { code: '6200', name: 'General and Administrative Expenses' },
    ];
    const cashAccounts = [{ code: '1010', name: 'Cash in Bank' }];

    const wrap = (regime: 'us_gaap' | undefined) => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="USD">
            <NewExpenseClaimSheet
              open
              onOpenChange={() => undefined}
              initialKind="direct_reimbursement"
              initialAdvance={null}
              openAdvances={[]}
              parties={[{ id: sampleUsdAdvance.partyId, name: 'Alex Rivera' }]}
              cashBankAccounts={cashAccounts}
              expenseAccounts={intlAccounts}
              regime={regime}
              bookCurrency="USD"
              isGlobalOrg
              defaultDate="2026-12-23"
              onCompleted={() => undefined}
            />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(wrap(undefined));
      });
      await act(async () => {
        root.render(wrap('us_gaap'));
      });
      const selects = container.querySelectorAll('select');
      const expenseSelect = selects.find((el) =>
        el.options.some((opt) => opt.getAttribute('value') === '6200'),
      );
      expect(expenseSelect?.value).toBe('6200');
    } finally {
      await domHarness.teardownScopedDom();
      setActiveLocale('vi');
    }
  });

  it('preserves user-picked bank and expense accounts when claim date changes and regime resolves before accounts', async () => {
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const chart = [
      { code: '1000', name: 'Cash on Hand', active: true },
      { code: '1010', name: 'Operating Bank', active: true },
      { code: '1010.1', name: 'USD Treasury Bank', active: true },
      { code: '5000', name: 'Cost of Goods Sold', active: true },
      { code: '6100', name: 'Selling and Marketing Expenses', active: true },
      { code: '6200', name: 'General and Administrative Expenses', active: true },
    ];
    let resolveNewDateAccounts: ((rows: typeof chart) => void) | null = null;

    state.queryHandlers.set('org.get', async () => ({
      slug: 'acme',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    }));
    state.queryHandlers.set('advanceRequests.list', async () => ({
      legalEntityId: '00000000-0000-4000-8000-000000000099',
      items: [],
    }));
    state.queryHandlers.set('expenseClaims.list', async () => ({
      legalEntityId: '00000000-0000-4000-8000-000000000099',
      items: [],
    }));
    state.queryHandlers.set('parties.pick', async () => ({
      items: [{ id: sampleUsdAdvance.partyId, name: 'Alex Rivera' }],
    }));
    state.queryHandlers.set('booksRegime.effective', async () => ({ regime: 'us_gaap' }));
    state.queryHandlers.set('accounts.list', (input) => {
      const date = (input as { date?: string } | undefined)?.date;
      if (date === '2026-10-15') {
        return new Promise((resolve) => {
          resolveNewDateAccounts = resolve;
        });
      }
      return Promise.resolve(chart);
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="USD">
                <AccountingAdvancesPage />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
        await flushMicrotasks();
      });

      const openClaimBtn = container.querySelector('[data-testid="open-new-claim-btn"]');
      expect(openClaimBtn).not.toBeNull();
      await act(async () => {
        openClaimBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      // Let booksRegime.effective and accounts.list settle after anySheetOpen enables them.
      await act(async () => {
        await flushMicrotasks();
      });

      const claimSheet = container.querySelector('[data-testid="new-claim-sheet"]');
      expect(claimSheet).not.toBeNull();
      const selects = claimSheet!.querySelectorAll('select');
      const expenseSelect = selects.find((el) => el.options.some((opt) => opt.value === '5000'));
      const payoutSelect = selects.find((el) => el.options.some((opt) => opt.value === '1010.1'));
      expect(expenseSelect).toBeDefined();
      expect(payoutSelect).toBeDefined();

      await act(async () => {
        setDomSelectValue(expenseSelect!, '5000');
        setDomSelectValue(payoutSelect!, '1010.1');
      });
      expect(expenseSelect!.value).toBe('5000');
      expect(payoutSelect!.value).toBe('1010.1');

      // Change claim date: booksRegime.effective resolves immediately while accounts.list stays pending.
      const dateInput = claimSheet!.querySelector('input[type="date"]');
      expect(dateInput).not.toBeNull();
      await act(async () => {
        setDomInputValue(dateInput!, '2026-10-15');
      });
      await act(async () => {
        await flushMicrotasks();
      });

      const submitBtn = claimSheet!.querySelector('[data-testid="claim-submit-approval"]');
      expect(submitBtn?.disabled).toBe(true);
      expect(resolveNewDateAccounts).not.toBeNull();

      // Now resolve the chart for the new date and assert both user choices survived intact.
      await act(async () => {
        resolveNewDateAccounts!(chart);
        await flushMicrotasks();
      });

      const selectsAfter = claimSheet!.querySelectorAll('select');
      const expenseAfter = selectsAfter.find((el) => el.options.some((opt) => opt.value === '5000'));
      const payoutAfter = selectsAfter.find((el) => el.options.some((opt) => opt.value === '1010.1'));
      expect(submitBtn?.disabled).toBe(false);
      expect(expenseAfter?.value).toBe('5000');
      expect(payoutAfter?.value).toBe('1010.1');
    } finally {
      await domHarness.teardownScopedDom();
      setActiveLocale('vi');
    }
  });

  it('keeps invalid USD amount rejected after switching UI locale from en to vi mid-edit', async () => {
    // Pure helper checks: per-field locale preserves rejection of en-typed "12.345" even under vi locale.
    expect(
      fixedAssetFieldProblem(
        {
          kind: 'fixed_asset',
          name: 'Workstation',
          cost: '12.345',
          costLocale: 'en',
          assetAccount: '1500',
          accumulatedAccount: '1510',
          expenseAccount: '6200',
          startMonth: '2026-10',
          months: '36',
        },
        'cost',
        { currency: 'USD', locale: 'vi', regime: 'us_gaap' },
      ),
    ).toBe(true);

    const claimEval = evaluateDraftClaimLines(
      [
        {
          localId: 'line-invalid-en',
          expenseDate: '2026-10-15',
          description: 'Taxi',
          expenseAccount: '6200',
          amountNet: '12.345',
          amountNetLocale: 'en',
          vatAmount: '0',
          vatAmountLocale: 'en',
          vatDeductible: false,
          paymentMethod: 'bank',
          vendorName: '',
          vendorTaxCode: '',
          invoiceSeries: '',
          invoiceNumber: '',
          invoiceDate: '',
        },
      ],
      { isGlobalPack: true, currency: 'USD', locale: 'vi' },
    );
    expect(claimEval.totalNet).not.toBe('12345');

    // Mounted NewAdvanceSheet: type "12.345" in en, switch locale to vi, submit -> must still reject (not post 12345).
    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderSheet = () => (
      <QueryClientProvider client={state.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="USD">
            <NewAdvanceSheet
              open
              onOpenChange={() => undefined}
              parties={[{ id: sampleUsdAdvance.partyId, name: 'Alex Rivera' }]}
              cashBankAccounts={[{ code: '1010', name: 'Cash in Bank' }]}
              regime="us_gaap"
              bookCurrency="USD"
              isGlobalOrg
              defaultDate="2026-12-23"
              onCompleted={() => undefined}
            />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(renderSheet());
        await flushMicrotasks();
      });

      const partySelect = container.querySelector('[data-testid="advance-party-select"]')!;
      const amountInput = container.querySelector('[data-testid="advance-amount-input"]')!;
      const purposeInput = container.querySelector('textarea')!;
      await act(async () => {
        setDomSelectValue(partySelect, sampleUsdAdvance.partyId);
        setDomInputValue(amountInput, '12.345');
        setDomInputValue(purposeInput, 'Client conference');
        await flushMicrotasks();
      });

      // Switch locale to vi mid-edit: invalid "12.345" retains its original en locale and must still fail validation.
      setActiveLocale('vi');
      await act(async () => {
        root.render(renderSheet());
        await flushMicrotasks();
      });

      const saveBtn = container.querySelector('[data-testid="advance-save-draft"]')!;
      await act(async () => {
        saveBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        await flushMicrotasks();
      });

      expect(state.advanceCreateMock).not.toHaveBeenCalled();
      expect(amountInput.getAttribute('aria-invalid')).toBe('true');
    } finally {
      await domHarness.teardownScopedDom();
      setActiveLocale('vi');
    }
  });

  it('preserves VN 5M VAT KPI and org-switch slug guard on AccountingAdvancesPage', () => {
    state.qc.setQueryData(['org', 'get'], {
      slug: 'acme',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    const vnHtml = render(<AccountingAdvancesPage />, 'en', 'VND');
    expect(vnHtml).toContain('data-testid="kpi-vat-risk-5m"');
    expect(vnHtml).toContain(escapeHtml(en.accountingAdvances.title));

    // Org switch guard: stale Global org ('other') must NOT apply to route slug 'acme'.
    state.qc.setQueryData(['org', 'get'], {
      slug: 'other',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const switchedHtml = render(<AccountingAdvancesPage />, 'en', 'VND');
    expect(switchedHtml).toContain('data-testid="kpi-vat-risk-5m"');
    expect(switchedHtml).not.toContain(escapeHtml(en.accountingAdvances.intl.title));
  });
});

// ---------------------------------------------------------------------------
// 3. Journal & Vouchers: Hide VN-only MISA SME exports & MisaCheckPanel
// ---------------------------------------------------------------------------
describe('Journal & Vouchers MISA SME hiding on Global orgs (#12202)', () => {
  it.each(['en', 'vi'] as const)(
    'hides MISA SME exports and MisaCheckPanel on Global JournalPage while keeping standard Excel & templates (%s)',
    (locale) => {
      state.qc.setQueryData(['org', 'get'], {
        slug: 'acme',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      state.qc.setQueryData(['journal', 'list'], {
        pages: [
          [
            {
              id: 'entry-1',
              entryDate: '2026-10-15',
              sourceType: 'finance.journal_voucher',
              description: 'Office rent',
              lines: [
                { lineNo: 1, accountCode: '6200', accountName: 'Admin Expense', debit: '1200.00', credit: '0' },
                { lineNo: 2, accountCode: '1010', accountName: 'Cash in Bank', debit: '0', credit: '1200.00' },
              ],
            },
          ],
        ],
        pageParams: [undefined],
      });

      const html = render(<JournalPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).journal;
      expect(html).toContain(msgs.export);
      expect(html).not.toContain('data-testid="misa-check"');
      expect(html).not.toContain(msgs.exportMisa);
      expect(html).not.toContain(msgs.exportMisaGoods);
      expect(html).not.toContain(msgs.exportMisaSales);
      expect(html).not.toMatch(/\bMISA\b|Circular 133|TT133/);
    },
  );

  it('preserves MISA SME exports and MisaCheckPanel on VN JournalPage and during org switch', () => {
    state.qc.setQueryData(['org', 'get'], {
      slug: 'acme',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    const vnHtml = render(<JournalPage />, 'en', 'VND');
    expect(vnHtml).toContain('data-testid="misa-check"');
    expect(vnHtml).toContain(en.journal.exportMisa);
    expect(vnHtml).toContain(en.journal.exportMisaGoods);
    expect(vnHtml).toContain(en.journal.exportMisaSales);

    // Org switch guard: stale Global org ('other') must NOT hide MISA on VN route 'acme'.
    state.qc.setQueryData(['org', 'get'], {
      slug: 'other',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const switchedHtml = render(<JournalPage />, 'en', 'VND');
    expect(switchedHtml).toContain('data-testid="misa-check"');
    expect(switchedHtml).toContain(en.journal.exportMisa);
  });

  it.each(['en', 'vi'] as const)(
    'hides MISA SME exports and MisaCheckPanel on Global VouchersPage while keeping custom export templates (%s)',
    (locale) => {
      state.qc.setQueryData(['org', 'get'], {
        slug: 'acme',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });

      const html = render(<VouchersPage />, locale, 'USD');
      const msgs = (locale === 'en' ? en : viMessages).vouchers;
      expect(html).toContain('data-testid="vouchers-export-templates-btn"');
      expect(html).not.toContain('data-testid="misa-check"');
      expect(html).not.toContain(msgs.exportReceipts);
      expect(html).not.toContain(msgs.exportPayments);
      expect(html).not.toContain(msgs.exportBankCredits);
      expect(html).not.toContain(msgs.exportBankDebits);
      expect(html).not.toMatch(/\bMISA\b/);
    },
  );

  it('preserves MISA SME exports and MisaCheckPanel on VN VouchersPage and during org switch', () => {
    state.qc.setQueryData(['org', 'get'], {
      slug: 'acme',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    });
    const vnHtml = render(<VouchersPage />, 'en', 'VND');
    expect(vnHtml).toContain('data-testid="misa-check"');
    expect(vnHtml).toContain(en.vouchers.exportReceipts);
    expect(vnHtml).toContain(en.vouchers.exportPayments);
    expect(vnHtml).toContain(en.vouchers.exportBankCredits);
    expect(vnHtml).toContain(en.vouchers.exportBankDebits);

    // Org switch guard: stale Global org ('other') must NOT hide MISA on VN route 'acme'.
    state.qc.setQueryData(['org', 'get'], {
      slug: 'other',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    const switchedHtml = render(<VouchersPage />, 'en', 'VND');
    expect(switchedHtml).toContain('data-testid="misa-check"');
    expect(switchedHtml).toContain(en.vouchers.exportReceipts);
  });
});

// ---------------------------------------------------------------------------
// 4. Bilingual i18n parity & guardrails
// ---------------------------------------------------------------------------
describe('Wave 4 bilingual i18n parity & guardrails (#12202)', () => {
  it('maintains 100% vi/en key parity with zero em/en dashes, coworker chat controls, or DOS branding', () => {
    expect(collectKeyPaths(viMessages.fixedAssets.intl as unknown as Record<string, unknown>)).toEqual(
      collectKeyPaths(en.fixedAssets.intl as unknown as Record<string, unknown>),
    );
    expect(collectKeyPaths(viMessages.accountingAdvances.intl as unknown as Record<string, unknown>)).toEqual(
      collectKeyPaths(en.accountingAdvances.intl as unknown as Record<string, unknown>),
    );
    expect(collectKeyPaths(viMessages.journal.intl as unknown as Record<string, unknown>)).toEqual(
      collectKeyPaths(en.journal.intl as unknown as Record<string, unknown>),
    );

    const payload = JSON.stringify([
      en.fixedAssets.intl,
      viMessages.fixedAssets.intl,
      en.accountingAdvances.intl,
      viMessages.accountingAdvances.intl,
      en.journal.intl,
      viMessages.journal.intl,
    ]);
    expect(payload).not.toMatch(/[\u2013\u2014]/);
    expect(payload).not.toMatch(/Hỏi Ly|Ask Ly|An Nhàn|\bDOS\b|\bR3\b/i);
  });
});
