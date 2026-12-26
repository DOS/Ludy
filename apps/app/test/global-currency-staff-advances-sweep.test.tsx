// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 20-6 (#12693):
// - AmountInput defaults currency from useOrgCurrency() (decimal for USD/EUR/GBP/SGD, numeric for VND/JPY) while preserving explicit overrides
// - BankPayrollLine formats amounts in org book currency instead of hardcoded VND with >=44px mobile targets
// - Decimal-safe Global Staff Advances: 1130/2000 (Global) vs 141/331 (VN), exact decimal.js cents (125.50 never truncated to 126)
// - AdvanceSettlePanelView & StaffAdvancesCard: zero TK 141 / Circular 133 leaks on Global orgs, fail-closed orgMatchesSlug,
//   [slug, legalEntityId] state reset, formula-safe UTF-8 BOM RFC 4180 CRLF CSV export, WCAG 2.5.3 verbatim prefix in EN & VI,
//   1:1 EN/VI i18n parity, 100% AI-off deterministic operation, zero coworker chat controls.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdvanceSettleCandidates, AdvanceSettleProposal, BankLine, StaffAdvances } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  ADVANCE_ACCOUNT,
  GLOBAL_ADVANCE_ACCOUNT,
  GLOBAL_PAYABLE_ACCOUNT,
  PAYABLE_ACCOUNT,
  STAFF_ADVANCES_CSV_UTF8_BOM,
  advanceAccountFor,
  buildStaffAdvancesCsv,
  escapeStaffAdvancesCsvCell,
  findOpenAdvancesForParties,
  formatStaffAdvancesDecimalCell,
  isAdvanceAccount,
  journalAdvancePartyIds,
  neutralizeStaffAdvancesCsvFormula,
  payableAccountFor,
  settleByCash,
  settleByJournal,
  settleByPurchaseDocuments,
  staffAdvanceMinorUnits,
  staffAdvancesCsvFilename,
  voucherAdvancePartyIds,
} from '../src/lib/staff-advances.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  org: null as Record<string, unknown> | null,
  books: null as { regime: string } | null,
  advances: null as StaffAdvances | null,
  candidates: null as AdvanceSettleCandidates | null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    className?: string;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <a href="#link" className={className} aria-label={ariaLabel} data-testid={testId}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: testState.slug }),
}));

vi.mock('../src/routes/journal-voucher.tsx', () => ({
  JournalVoucherFormPanel: ({
    copyFrom,
    onClose,
  }: {
    copyFrom?: { description: string; note?: string; lines: Array<{ account: string; debit: string; credit: string; partyId?: string }> };
    onClose: () => void;
  }) => (
    <div data-testid="mock-journal-voucher-panel" data-copy={JSON.stringify(copyFrom ?? null)}>
      <button type="button" onClick={onClose} data-testid="mock-journal-close">
        Close
      </button>
    </div>
  ),
}));

vi.mock('../src/routes/vouchers.tsx', () => ({
  VoucherFormPanel: ({
    copy,
    onClose,
  }: {
    copy?: { lines: Array<{ account: string; amount: string }> };
    onClose: () => void;
  }) => (
    <div data-testid="mock-cash-voucher-panel" data-copy={JSON.stringify(copy ?? null)}>
      <button type="button" onClick={onClose} data-testid="mock-cash-close">
        Close
      </button>
    </div>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.org;
      case 'booksRegime.effective':
        return testState.books;
      case 'financeStaffAdvances.get':
        return testState.advances;
      case 'financeStaffAdvances.settleCandidates':
        return testState.candidates;
      default:
        return null;
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => resolveData(joined),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: async () => ({}), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    apiFetch: async () => ({ blob: async () => new Blob([]) }),
    getCurrentOrg: () => testState.slug,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();

const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const { AmountInput } = await import('../src/components/amount-input.tsx');
const { BankPayrollLine } = await import('../src/components/bank-payroll-line.tsx');
const { AdvanceSettlePanelView } = await import('../src/components/advance-settle-panel.tsx');
const { StaffAdvancesCard, StaffAdvancesTable } = await import('../src/routes/staff-advances-card.tsx');

const GLOBAL_ADVANCES: StaffAdvances = {
  asOf: '2026-12-20',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  persons: [
    {
      partyId: '0190a000-0000-7000-8000-000000000101',
      name: '=HYPERLINK("https://evil.example","Alice Mercer")',
      balance: '125.50',
      oldestDate: '2026-11-10',
      isOverdue: true,
      daysOpen: 40,
    },
    {
      partyId: '0190a000-0000-7000-8000-000000000102',
      name: 'Bob Chen',
      balance: '49.25',
      oldestDate: '2026-12-05',
      isOverdue: false,
      daysOpen: 15,
    },
  ],
  total: '174.75',
  unnamed: '10.25',
  overSettled: { count: 0, total: '0' },
  truncated: false,
};

const GLOBAL_CANDIDATES: AdvanceSettleCandidates = {
  asOf: '2026-12-20',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  partyId: '0190a000-0000-7000-8000-000000000101',
  partyName: 'Alice Mercer',
  openBalance: '200.00',
  oldestDate: '2026-11-10',
  isOverdue: true,
  candidates: [
    {
      documentId: '0190a000-0000-7000-8000-000000000201',
      invoiceSeries: 'US-2026',
      invoiceNumber: 'INV-001',
      invoiceDate: '2026-11-15',
      supplierPartyId: '0190a000-0000-7000-8000-000000000301',
      supplierName: 'Cloud Office Supply LLC',
      total: '125.50',
      matchReason: 'uploader',
      summary: 'Team supplies',
    },
    {
      documentId: '0190a000-0000-7000-8000-000000000202',
      invoiceSeries: 'US-2026',
      invoiceNumber: 'INV-002',
      invoiceDate: '2026-11-18',
      supplierPartyId: '0190a000-0000-7000-8000-000000000302',
      supplierName: 'Metro Transit Inc',
      total: '49.25',
      matchReason: 'named_party',
      summary: 'Client travel',
    },
  ],
  truncated: false,
};

const BANK_LINE = {
  id: '0190a000-0000-7000-8000-000000000401',
  date: '2026-12-15',
  description: 'December net payroll',
  amount: '-12345.67',
  balance: null,
  reference: null,
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000402',
  state: { status: 'open' },
} as unknown as BankLine;

function renderWithCurrency(node: ReactNode, currency: string | null = 'USD', locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  const content =
    currency === null ? node : <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>;
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <I18nProvider>{content}</I18nProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  const reactPropsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = reactPropsKey
    ? (node as unknown as Record<string, Record<string, unknown>>)[reactPropsKey]
    : undefined;
  if (props && typeof props.onClick === 'function') {
    (props.onClick as (event: { preventDefault: () => void; stopPropagation: () => void; currentTarget: FakeDomNode; target: FakeDomNode }) => void)({
      preventDefault: () => undefined,
      stopPropagation: () => undefined,
      currentTarget: node,
      target: node,
    });
  }
}

async function flushDom(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Wave 20-6 (#12693): AmountInput org currency & BankPayrollLine book currency', () => {
  const prevLocale = activeLocale();

  beforeEach(() => {
    testState.qc.clear();
    setActiveLocale('en');
  });

  afterEach(() => {
    setActiveLocale(prevLocale);
  });

  it('defaults AmountInput currency from useOrgCurrency() while preserving explicit currency overrides', () => {
    for (const currency of ['USD', 'EUR', 'GBP', 'SGD']) {
      const htmlEn = renderWithCurrency(<AmountInput value="1234.56" onChange={() => undefined} />, currency, 'en');
      expect(htmlEn, `${currency} EN inputMode`).toContain('inputMode="decimal"');
      expect(htmlEn, `${currency} EN grouping`).toContain('value="1,234.56"');

      const htmlVi = renderWithCurrency(<AmountInput value="1234,56" onChange={() => undefined} />, currency, 'vi');
      expect(htmlVi, `${currency} VI inputMode`).toContain('inputMode="decimal"');
      expect(htmlVi, `${currency} VI grouping`).toContain('value="1.234,56"');
    }

    for (const currency of ['VND', 'JPY']) {
      const html = renderWithCurrency(<AmountInput value="1500000" onChange={() => undefined} />, currency, 'en');
      expect(html, `${currency} inputMode`).toContain('inputMode="numeric"');
      expect(html, `${currency} grouping`).toContain('value="1,500,000"');
    }

    // Outside OrgCurrencyProvider: defaults to VND integer behavior.
    const defaultHtml = renderWithCurrency(<AmountInput value="500000" onChange={() => undefined} />, null, 'vi');
    expect(defaultHtml).toContain('inputMode="numeric"');
    expect(defaultHtml).toContain('value="500.000"');

    // Explicit currency prop overrides org currency in both directions.
    const vndOverrideOnUsdOrg = renderWithCurrency(
      <AmountInput value="500000" currency="VND" onChange={() => undefined} />,
      'USD',
      'en',
    );
    expect(vndOverrideOnUsdOrg).toContain('inputMode="numeric"');
    expect(vndOverrideOnUsdOrg).toContain('value="500,000"');

    const eurOverrideOnVndOrg = renderWithCurrency(
      <AmountInput value="125.50" currency="EUR" onChange={() => undefined} />,
      'VND',
      'en',
    );
    expect(eurOverrideOnVndOrg).toContain('inputMode="decimal"');
    expect(eurOverrideOnVndOrg).toContain('value="125.5"');
  });

  it('formats BankPayrollLine in org book currency and keeps >=44px mobile button targets', () => {
    const usdHtml = renderWithCurrency(
      <BankPayrollLine
        slug="global-co"
        line={BANK_LINE}
        bankAccount="1010"
        candidates={[{ runId: 'run-1', month: '2026-12', kind: 'net_pay', amount: '12345.67', reason: 'amount_note' }]}
      />,
      'USD',
      'en',
    );
    expect(usdHtml).toContain('$12,345.67');
    expect(usdHtml).not.toContain('₫');

    const eurHtml = renderWithCurrency(
      <BankPayrollLine
        slug="global-co"
        line={BANK_LINE}
        bankAccount="1010"
        candidates={[{ runId: 'run-1', month: '2026-12', kind: 'net_pay', amount: '4250.50', reason: 'amount' }]}
      />,
      'EUR',
      'en',
    );
    expect(eurHtml).toContain('€4,250.50');
    expect(eurHtml).not.toContain('₫');

    const vndHtml = renderWithCurrency(
      <BankPayrollLine
        slug="vn-co"
        line={BANK_LINE}
        bankAccount="1121"
        candidates={[{ runId: 'run-1', month: '2026-12', kind: 'net_pay', amount: '45000000', reason: 'amount' }]}
      />,
      'VND',
      'vi',
    );
    expect(vndHtml).toContain('45.000.000');
    expect(vndHtml).toContain('₫');

    // Every rendered button carries >=44px mobile/coarse targets and focus-visible rings.
    const buttons = [...usdHtml.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const btn of buttons) {
      expect(btn).toContain('min-h-11');
      expect(btn).toContain('pointer-coarse:min-h-11');
      expect(btn).toContain('focus-visible:ring-2');
    }
  });
});

describe('Wave 20-6 (#12693): Decimal-safe Staff Advances 1130/2000 & CSV export helpers', () => {
  it('maps canonical 141/331 for VN and 1130/2000 for Global regimes (us_gaap, uk_gaap, ifrs_sme)', () => {
    expect(advanceAccountFor()).toBe(ADVANCE_ACCOUNT);
    expect(advanceAccountFor('tt133')).toBe('141');
    expect(advanceAccountFor('tt99')).toBe('141');
    expect(payableAccountFor()).toBe(PAYABLE_ACCOUNT);
    expect(payableAccountFor('tt133')).toBe('331');

    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(advanceAccountFor(regime)).toBe(GLOBAL_ADVANCE_ACCOUNT);
      expect(payableAccountFor(regime)).toBe(GLOBAL_PAYABLE_ACCOUNT);
      expect(isAdvanceAccount('1130', { regime })).toBe(true);
      expect(isAdvanceAccount('1130.1', { regime })).toBe(true);
      expect(isAdvanceAccount('11301', { regime })).toBe(false);
      expect(isAdvanceAccount('141', { regime })).toBe(false);
      expect(isAdvanceAccount('2000', { regime })).toBe(false);
    }

    // VN backward compatibility preserved when options omitted or VN regime passed.
    expect(isAdvanceAccount('141')).toBe(true);
    expect(isAdvanceAccount('1411')).toBe(true);
    expect(isAdvanceAccount('1130')).toBe(false);
    expect(isAdvanceAccount('1130', { regime: 'tt133' })).toBe(false);
  });

  it('detects Global 1130 advance lines on vouchers and journal vouchers with decimal amounts', () => {
    expect(
      voucherAdvancePartyIds(
        { type: 'bank_debit', partyId: 'emp-1', lines: [{ account: '1130' }] },
        undefined,
        { regime: 'us_gaap', currency: 'USD' },
      ),
    ).toEqual(['emp-1']);
    expect(
      journalAdvancePartyIds(
        [
          { account: '1130', partyId: 'emp-1', debit: '125.50' },
          { account: '1130.1', partyId: 'emp-2', debit: '0.75' },
          { account: '141', partyId: 'emp-3', debit: '500' },
        ],
        undefined,
        { regime: 'us_gaap', currency: 'USD' },
      ),
    ).toEqual(['emp-1', 'emp-2']);
  });

  it('compares open balances using exact decimal.js instead of BigInt toUnits truncation', () => {
    const decimalData: StaffAdvances = {
      ...GLOBAL_ADVANCES,
      persons: [
        { partyId: 'p-cents', name: 'Cents', balance: '0.01', oldestDate: '2026-12-01', isOverdue: false, daysOpen: 19 },
        { partyId: 'p-micro', name: 'Micro', balance: '0.00001', oldestDate: '2026-12-01', isOverdue: false, daysOpen: 19 },
        { partyId: 'p-zero', name: 'Zero', balance: '0.00', oldestDate: null, isOverdue: false, daysOpen: null },
        { partyId: 'p-neg', name: 'Neg', balance: '-0.01', oldestDate: null, isOverdue: false, daysOpen: null },
        { partyId: 'p-bad', name: 'Bad', balance: 'not-a-number', oldestDate: null, isOverdue: false, daysOpen: null },
      ],
    };
    expect(
      findOpenAdvancesForParties(decimalData, ['p-cents', 'p-micro', 'p-zero', 'p-neg', 'p-bad']).map((p) => p.partyId),
    ).toEqual(['p-cents', 'p-micro']);
  });

  it('preserves exact decimal cents (125.50, never truncated to 126) in Global 1130/2000 settlement helpers', () => {
    expect(staffAdvanceMinorUnits('USD')).toBe(2);
    expect(staffAdvanceMinorUnits('EUR')).toBe(2);
    expect(staffAdvanceMinorUnits('GBP')).toBe(2);
    expect(staffAdvanceMinorUnits('KWD')).toBe(3);
    expect(staffAdvanceMinorUnits('VND')).toBe(0);
    expect(staffAdvanceMinorUnits('JPY')).toBe(0);

    const person = { partyId: 'emp-1', balance: '125.50' };
    expect(
      settleByJournal(person, 'Settle advance of Alice', 'note', { regime: 'us_gaap', currency: 'USD' }),
    ).toEqual({
      description: 'Settle advance of Alice',
      note: 'note',
      lines: [
        { account: '1130', debit: '', credit: '125.50', partyId: 'emp-1' },
        { account: '', debit: '', credit: '' },
      ],
    });

    expect(
      settleByCash(person, 'Return advance of Alice', 'note', { regime: 'uk_gaap', currency: 'GBP' }),
    ).toEqual({
      type: 'cash_receipt',
      cashAccount: '',
      partyId: 'emp-1',
      personName: '',
      description: 'Return advance of Alice',
      note: 'note',
      lines: [{ account: '1130', amount: '125.50' }],
    });

    expect(
      settleByPurchaseDocuments(
        person,
        [
          { documentId: 'd-1', supplierPartyId: 'sup-1', total: '125.50' },
          { documentId: 'd-2', supplierPartyId: 'sup-2', total: '49.25' },
        ],
        'Settle advance of Alice',
        'batch note',
        { regime: 'ifrs_sme', currency: 'USD' },
      ),
    ).toEqual({
      description: 'Settle advance of Alice',
      note: 'batch note',
      lines: [
        { account: '2000', debit: '125.50', credit: '', partyId: 'sup-1' },
        { account: '2000', debit: '49.25', credit: '', partyId: 'sup-2' },
        { account: '1130', debit: '', credit: '174.75', partyId: 'emp-1' },
      ],
    });

    // KWD 3-decimal and JPY 0-decimal currencies obey CURRENCY_MINOR_UNITS.
    expect(
      settleByPurchaseDocuments(
        { partyId: 'emp-kwd', balance: '25.000' },
        [{ documentId: 'd-k', supplierPartyId: 'sup-k', total: '12.345' }],
        'KWD settle',
        'note',
        { regime: 'ifrs_sme', currency: 'KWD' },
      ).lines,
    ).toEqual([
      { account: '2000', debit: '12.345', credit: '', partyId: 'sup-k' },
      { account: '1130', debit: '', credit: '12.345', partyId: 'emp-kwd' },
    ]);

    expect(
      settleByPurchaseDocuments(
        { partyId: 'emp-jpy', balance: '1500' },
        [{ documentId: 'd-j', supplierPartyId: 'sup-j', total: '1500' }],
        'JPY settle',
        'note',
        { regime: 'ifrs_sme', currency: 'JPY' },
      ).lines,
    ).toEqual([
      { account: '2000', debit: '1500', credit: '', partyId: 'sup-j' },
      { account: '1130', debit: '', credit: '1500', partyId: 'emp-jpy' },
    ]);

    // VN TT133 keeps exact 141/331 + whole VND behavior.
    expect(
      settleByPurchaseDocuments(
        { partyId: 'emp-vn', balance: '600000' },
        [
          { documentId: 'd-1', supplierPartyId: 'sup-1', total: '250000' },
          { documentId: 'd-2', supplierPartyId: 'sup-2', total: '300000' },
        ],
        'Hoàn ứng',
        'note',
        { regime: 'tt133', currency: 'VND' },
      ).lines,
    ).toEqual([
      { account: '331', debit: '250000', credit: '', partyId: 'sup-1' },
      { account: '331', debit: '300000', credit: '', partyId: 'sup-2' },
      { account: '141', debit: '', credit: '550000', partyId: 'emp-vn' },
    ]);
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CRLF CSV preserving exact decimals and neutralizing payloads', () => {
    expect(neutralizeStaffAdvancesCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeStaffAdvancesCsvFormula('  +cmd')).toBe("'  +cmd");
    expect(neutralizeStaffAdvancesCsvFormula('\u200B@RISK')).toBe("'\u200B@RISK");
    expect(neutralizeStaffAdvancesCsvFormula('Alice')).toBe('Alice');
    expect(escapeStaffAdvancesCsvCell('=1+1')).toBe('"\'=1+1"');
    expect(formatStaffAdvancesDecimalCell('125.5', 'USD')).toBe('125.50');
    expect(formatStaffAdvancesDecimalCell('-0.001', 'USD')).toBe('0.00');
    expect(formatStaffAdvancesDecimalCell('600000', 'VND')).toBe('600000');
    expect(formatStaffAdvancesDecimalCell('=HYPERLINK("x")', 'USD')).toBe('"\'=HYPERLINK(""x"")"');

    const csv = buildStaffAdvancesCsv(GLOBAL_ADVANCES, {
      currency: 'USD',
      accountCode: '1130',
      labels: {
        headers: en.financeOverview.staffAdvances.global.csvHeaders,
        statusOpen: en.financeOverview.staffAdvances.global.csvStatusOpen,
        statusOverdue: en.financeOverview.staffAdvances.global.csvStatusOverdue,
      },
    });
    expect(csv.startsWith(STAFF_ADVANCES_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = csv.slice(1).split('\r\n').filter(Boolean);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain('"Account"');
    expect(rows[1]).toContain('"1130"');
    expect(rows[1]).toContain('"\'=HYPERLINK(""https://evil.example"",""Alice Mercer"")"');
    expect(rows[1]).toContain(',125.50,');
    expect(rows[2]).toContain(',49.25,');
    expect(staffAdvancesCsvFilename({ orgSlug: 'Global Co', asOf: '2026-12-20', partial: true })).toBe(
      'global-co-staff-advances-2026-12-20-partial.csv',
    );
  });
});

describe('Wave 20-6 (#12693): AdvanceSettlePanelView & StaffAdvancesCard UI, fail-closed tenant guard, reset, and WCAG 2.5.3', () => {
  const prevLocale = activeLocale();
  let harness: ReturnType<typeof createScopedDomHarness> | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.org = null;
    testState.books = null;
    testState.advances = null;
    testState.candidates = null;
    setActiveLocale('en');
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
        await flushDom();
      });
      root = null;
    }
    await harness?.teardownScopedDom();
    harness = null;
    setActiveLocale(prevLocale);
  });

  it('renders AdvanceSettlePanelView on Global USD org with exact cents (174.75, never 175), zero TK 141/VND leaks, and AI-off support', () => {
    const proposal: AdvanceSettleProposal = {
      ...GLOBAL_CANDIDATES,
      aiStatus: 'ok',
      selectedIds: [GLOBAL_CANDIDATES.candidates[0]!.documentId, GLOBAL_CANDIDATES.candidates[1]!.documentId],
      proposedTotal: '174.75',
      note: 'Both invoices match open travel advance.',
      warnings: [],
    };
    const html = renderWithCurrency(
      <AdvanceSettlePanelView
        data={GLOBAL_CANDIDATES}
        aiBlock={{ kind: 'off', reason: 'AI off' }}
        onAskLy={() => undefined}
        proposePending={false}
        proposal={proposal}
        proposeError={null}
        onApprove={() => undefined}
        onClose={() => undefined}
        regime="us_gaap"
        bookCurrency="USD"
        isGlobalOrg
      />,
      'USD',
      'en',
    );
    expect(html).toContain(`Open account 1130: ${formatMoney('200.00', 'en', 'USD')}`);
    expect(html).toContain(formatMoney('174.75', 'en', 'USD'));
    expect(html).not.toContain('$175');
    expect(html).not.toContain('TK 141');
    expect(html).not.toContain('141');
    expect(html).not.toContain('VND');
    expect(html).toContain('data-testid="advance-settle-ai-off-notice"');
    expect(html).toContain('data-testid="advance-settle-ask-ly-btn"');
    expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(html).not.toContain('coworker-chat');

    const emptyHtml = renderWithCurrency(
      <AdvanceSettlePanelView
        data={{ ...GLOBAL_CANDIDATES, candidates: [] }}
        aiBlock={{ kind: 'off', reason: 'AI off' }}
        onAskLy={() => undefined}
        proposePending={false}
        proposal={null}
        proposeError={null}
        onApprove={() => undefined}
        onClose={() => undefined}
        regime="us_gaap"
        bookCurrency="USD"
        isGlobalOrg
      />,
      'USD',
      'en',
    );
    expect(emptyHtml).toContain('No eligible USD purchase documents');
    expect(emptyHtml).not.toContain('VND');
  });

  it('enforces fail-closed orgMatchesSlug on StaffAdvancesCard and hides VN TK 141 / Circular 133 leaks on Global orgs', () => {
    // Mismatched cached org slug: must fail closed to loading skeleton and leak zero rows.
    testState.slug = 'new-org';
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'old-global-org',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['booksRegime', 'effective', {}], { regime: 'us_gaap' });
    testState.qc.setQueryData(['financeStaffAdvances', 'get', {}], GLOBAL_ADVANCES);

    const failClosedHtml = renderWithCurrency(<StaffAdvancesCard slug="new-org" ready />, 'USD', 'en');
    expect(failClosedHtml).toContain('data-testid="staff-advances-skeleton"');
    expect(failClosedHtml).not.toContain('Bob Chen');
    expect(failClosedHtml).not.toContain('1130');
    expect(failClosedHtml).not.toContain('data-testid="staff-advances-export-csv"');

    // Matching Global org slug: renders account 1130, exact USD cents, zero 141 / Circular 133 copy.
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.qc.setQueryData(['org', 'get'], {
      slug: 'global-co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.qc.setQueryData(['booksRegime', 'effective', {}], { regime: 'us_gaap' });
    testState.qc.setQueryData(['financeStaffAdvances', 'get', {}], GLOBAL_ADVANCES);

    const globalHtml = renderWithCurrency(<StaffAdvancesCard slug="global-co" ready />, 'USD', 'en');
    expect(globalHtml).toContain('account 1130');
    expect(globalHtml).toContain('$125.50');
    expect(globalHtml).toContain('$174.75');
    expect(globalHtml).toContain('$10.25');
    expect(globalHtml).toContain('data-testid="staff-advances-export-csv"');
    expect(globalHtml).not.toContain('account 141');
    expect(globalHtml).not.toContain('Circular 133');

    // Matching Global org in VI also uses 1130 (never 141).
    const globalViHtml = renderWithCurrency(<StaffAdvancesCard slug="global-co" ready />, 'USD', 'vi');
    expect(globalViHtml).toContain('1130');
    expect(globalViHtml).not.toContain('TK 141');
    expect(globalViHtml).not.toContain('tài khoản 141');
    expect(globalViHtml).not.toContain('tạm ứng 141');

    // Table with unnamed === '0.00' hides unnamed line.
    const zeroUnnamedHtml = renderWithCurrency(
      <StaffAdvancesTable
        data={{ ...GLOBAL_ADVANCES, unnamed: '0.00' }}
        canSettle
        isGlobalOrg
        bookCurrency="USD"
        advanceAccount="1130"
        onJournal={() => undefined}
        onCash={() => undefined}
      />,
      'USD',
      'en',
    );
    expect(zeroUnnamedHtml).not.toContain('data-testid="staff-advances-unnamed"');
  });

  it('resets active settlement state on [slug, legalEntityId] switch and exports formula-safe CSV from StaffAdvancesCard', async () => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container as unknown as Element);

    const entityA = '0190a000-0000-7000-8000-000000000001';
    const entityB = '0190a000-0000-7000-8000-000000000002';

    testState.slug = 'global-co';
    testState.org = {
      id: 'org-1',
      slug: 'global-co',
      name: 'Global Co',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.books = { regime: 'us_gaap' };
    testState.advances = GLOBAL_ADVANCES;
    testState.candidates = GLOBAL_CANDIDATES;
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: entityA }], testState.books);
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: entityB }], testState.books);
    testState.qc.setQueryData(['financeStaffAdvances', 'get', { legalEntityId: entityA }], GLOBAL_ADVANCES);
    testState.qc.setQueryData(['financeStaffAdvances', 'get', { legalEntityId: entityB }], GLOBAL_ADVANCES);

    const renderCard = (slugVal: string, entityVal: string) => (
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency="USD">
            <StaffAdvancesCard slug={slugVal} legalEntityId={entityVal} ready />
          </OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>
    );

    const createdBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:staff-advances-test';
    });
    URL.revokeObjectURL = vi.fn();
    document.createElement = ((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        const anchor = el as unknown as HTMLAnchorElement & { download: string; click: () => void };
        anchor.click = () => {
          downloadedNames.push(anchor.download);
        };
      }
      return el;
    }) as typeof document.createElement;

    try {
      await act(async () => {
        root!.render(renderCard('global-co', entityA));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      // Open journal settlement form for Alice Mercer and verify 1130 + 125.50 pre-fill.
      const journalBtn = rootNode.querySelector('[data-testid="staff-advances-settle-journal"]');
      expect(journalBtn).not.toBeNull();
      await act(async () => {
        clickNode(journalBtn!);
        await flushDom();
      });
      const mockJournal = rootNode.querySelector('[data-testid="mock-journal-voucher-panel"]');
      expect(mockJournal).not.toBeNull();
      const prefilled = JSON.parse(mockJournal!.getAttribute('data-copy') ?? 'null') as {
        lines: Array<{ account: string; credit: string }>;
      };
      expect(prefilled.lines[0]?.account).toBe('1130');
      expect(prefilled.lines[0]?.credit).toBe('125.50');

      // Switch legalEntityId -> open settlement form MUST reset cleanly!
      await act(async () => {
        root!.render(renderCard('global-co', entityB));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="mock-journal-voucher-panel"]')).toBeNull();

      // Open cash settlement form and switch org slug -> MUST reset cleanly!
      const cashBtn = rootNode.querySelector('[data-testid="staff-advances-settle-cash"]');
      expect(cashBtn).not.toBeNull();
      await act(async () => {
        clickNode(cashBtn!);
        await flushDom();
      });
      const mockCash = rootNode.querySelector('[data-testid="mock-cash-voucher-panel"]');
      expect(mockCash).not.toBeNull();
      const prefilledCash = JSON.parse(mockCash!.getAttribute('data-copy') ?? 'null') as {
        lines: Array<{ account: string; amount: string }>;
      };
      expect(prefilledCash.lines[0]?.account).toBe('1130');
      expect(prefilledCash.lines[0]?.amount).toBe('125.50');

      // Click Export CSV -> downloads formula-safe UTF-8 BOM RFC 4180 CRLF CSV and announces live status.
      const exportBtn = rootNode.querySelector('[data-testid="staff-advances-export-csv"]');
      expect(exportBtn).not.toBeNull();
      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(createdBlobs).toHaveLength(1);
      expect(downloadedNames).toEqual(['global-co-staff-advances-2026-12-20.csv']);
      const bytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      expect(csvText).toContain('"\'=HYPERLINK(""https://evil.example"",""Alice Mercer"")"');
      expect(csvText).toContain(',125.50,');
      expect(rootNode.querySelector('[data-testid="staff-advances-live-status"]')?.textContent).toContain('2');

      // Switch slug -> resets open cash settlement panel & exported status!
      testState.slug = 'global-co-2';
      testState.org = {
        id: 'org-2',
        slug: 'global-co-2',
        name: 'Global Co 2',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      };
      testState.qc.setQueryData(['org', 'get'], testState.org);
      await act(async () => {
        root!.render(renderCard('global-co-2', entityB));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="mock-cash-voucher-panel"]')).toBeNull();
    } finally {
      document.createElement = origCreateElement;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('satisfies WCAG 2.5.3 verbatim visible-text prefix on every aria-label button and keeps 1:1 EN/VI i18n parity', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = catalog(locale);
      const g = messages.financeOverview.staffAdvances.global;
      expect(g.exportCsvAria.startsWith(g.exportCsv), `${locale} exportCsv WCAG 2.5.3`).toBe(true);
      expect(g.exportCsvPartialAria.startsWith(g.exportCsvPartial), `${locale} exportCsvPartial WCAG 2.5.3`).toBe(true);

      for (const truncated of [false, true]) {
        testState.qc.clear();
        testState.slug = 'global-co';
        testState.qc.setQueryData(['org', 'get'], {
          slug: 'global-co',
          role: 'owner',
          localizationPack: 'global',
          baseCurrency: 'USD',
        });
        testState.qc.setQueryData(['booksRegime', 'effective', {}], { regime: 'us_gaap' });
        testState.qc.setQueryData(['financeStaffAdvances', 'get', {}], { ...GLOBAL_ADVANCES, truncated });

        const html = renderWithCurrency(<StaffAdvancesCard slug="global-co" ready />, 'USD', locale);
        const buttons = [...html.matchAll(/<button\b[^>]*aria-label="([^"]+)"[^>]*>([^<]+)<\/button>/g)];
        expect(buttons.length).toBeGreaterThanOrEqual(4);
        for (const match of buttons) {
          const ariaLabel = match[1] ?? '';
          const visibleText = match[2] ?? '';
          expect(ariaLabel.startsWith(visibleText), `${locale} truncated=${String(truncated)}: "${ariaLabel}" must start with "${visibleText}"`).toBe(true);
        }
      }
    }

    // 1:1 EN/VI key and placeholder parity for financeOverview.staffAdvances.global.* + zero em/en dashes.
    const collectEntries = (obj: Record<string, unknown>, prefix = ''): Map<string, string> => {
      const map = new Map<string, string>();
      for (const [k, v] of Object.entries(obj)) {
        const key = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') map.set(key, v);
        else if (v && typeof v === 'object') {
          for (const [ck, cv] of collectEntries(v as Record<string, unknown>, key)) map.set(ck, cv);
        }
      }
      return map;
    };
    const placeholdersOf = (msg: string) =>
      [...new Set([...msg.matchAll(/\{\s*([A-Za-z_]\w*)\s*[,}]/g)].map((m) => m[1]!))].sort();

    const enGlobal = collectEntries(en.financeOverview.staffAdvances.global as unknown as Record<string, unknown>);
    const viGlobal = collectEntries(viMessages.financeOverview.staffAdvances.global as unknown as Record<string, unknown>);
    expect([...enGlobal.keys()].sort()).toEqual([...viGlobal.keys()].sort());
    for (const [key, enVal] of enGlobal) {
      const viVal = viGlobal.get(key) ?? '';
      expect(placeholdersOf(enVal), `placeholders for ${key}`).toEqual(placeholdersOf(viVal));
      expect(enVal, `en ${key} dash check`).not.toMatch(/[\u2013\u2014]/);
      expect(viVal, `vi ${key} dash check`).not.toMatch(/[\u2013\u2014]/);
      expect(enVal, `en ${key} branding check`).not.toMatch(/\b(DOS|An Nh[âa]n)\b/i);
      expect(viVal, `vi ${key} branding check`).not.toMatch(/\b(DOS|An Nh[âa]n)\b/i);
    }
  });
});
