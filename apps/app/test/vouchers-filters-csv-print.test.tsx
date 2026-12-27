// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 14-4 (#12345):
// - Cash & Bank Vouchers search (Vietnamese-diacritic-insensitive multi-token), status & direction filters, 1-click reset
// - Exact decimal.js receipt/payment/net KPI summary with reversed-exclusion and loaded-subset disclosures
// - Formula-safe raw UTF-8 BOM RFC 4180 CRLF CSV export for VN & Global orgs, filename sanitization, deferred revoke
// - Global non-VND voucher print fix (never prints Vietnamese "đồng" on USD/EUR/SGD while keeping VN VND unchanged)
// - WCAG 2.5.3 Label in Name (EN & VI, normal & partial), tenancy/entity switch reset & guards, 44px touch targets.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CashVoucherPage, CashVoucherView, LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { englishAmountInWords, formatVoucherAmountInWords } from '../src/lib/voucher-print.ts';
import {
  VOUCHERS_CSV_REVOKE_DELAY_MS,
  VOUCHERS_CSV_UTF8_BOM,
  buildVouchersCsv,
  classifyVoucherDirection,
  countVoucherDirections,
  downloadVouchersCsv,
  escapeVoucherCsvCell,
  filterVouchers,
  formatVoucherDecimalCell,
  neutralizeVoucherCsvFormula,
  normalizeVoucherSearchText,
  sanitizeVouchersCsvFilename,
  summarizeVouchers,
  vouchersCsvFilename,
  type VouchersCsvLabels,
} from '../src/lib/vouchers-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  voucherId: '0190a000-0000-7000-8000-0000000000a1',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  search: {} as Record<string, string | undefined>,
  navigateCalls: [] as Array<{ to: string; params?: Record<string, string>; search?: Record<string, unknown> }>,
  org: null as Record<string, unknown> | null,
  orgPending: false,
  voucherPage: { items: [] as CashVoucherView[], more: false } as CashVoucherPage,
  printVoucher: null as Record<string, unknown> | null,
  journalEntry: null as Record<string, unknown> | null,
  entities: [] as LegalEntity[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug, id: testState.voucherId }),
    useSearch: () => testState.search,
    useNavigate: () => (opts: { to: string; params?: Record<string, string>; search?: Record<string, unknown> }) => {
      testState.navigateCalls.push(opts);
      testState.search = (opts.search as Record<string, string | undefined>) ?? {};
    },
    Link: ({
      children,
      to,
      className,
      'aria-label': ariaLabel,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      className?: string;
      'aria-label'?: string;
      'data-testid'?: string;
    }) => (
      <a href={typeof to === 'string' ? to : '#'} className={className} aria-label={ariaLabel} data-testid={testId}>
        {children}
      </a>
    ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: testState.entities,
  }),
}));

vi.mock('../src/components/unbooked-ad-invoices-strip.tsx', () => ({
  UnbookedAdInvoicesStrip: () => null,
}));

vi.mock('../src/components/misa-check-panel.tsx', () => ({
  MisaCheckPanel: () => <div data-testid="misa-check" />,
}));

vi.mock('../src/components/export-template-drawer.tsx', () => ({
  ExportTemplateDrawer: () => null,
}));

vi.mock('../src/components/voucher-print-sheet.tsx', () => ({
  VoucherPrintSheet: ({ id, label }: { id: string; label: string }) => (
    <button type="button" data-testid={`voucher-print-sheet-${id}`}>
      {label}
    </button>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.orgPending ? new Promise(() => undefined) : testState.org;
      case 'vouchers.list':
        return testState.voucherPage;
      case 'vouchers.get':
        return testState.printVoucher;
      case 'journal.get':
        return testState.journalEntry;
      case 'legalEntities.list':
        return testState.entities;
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
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (lastPage: CashVoucherPage) => unknown;
            placeholderData?: unknown;
          }) => {
            const joined = path.join('.');
            return {
              queryKey: [...path, opts.input(opts.initialPageParam)],
              queryFn: async () => resolveData(joined),
              initialPageParam: opts.initialPageParam,
              getNextPageParam: opts.getNextPageParam,
              placeholderData: opts.placeholderData,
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
    apiFetch: vi.fn(),
    getCurrentOrg: () => testState.slug,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VouchersPage } = await import('../src/routes/vouchers.tsx');
const { VoucherPrintPage } = await import('../src/routes/voucher-print.tsx');

const ENTITY_1: LegalEntity = {
  id: '0190a000-0000-7000-8000-000000000001',
  name: 'Global Operations LLC',
  kind: 'company',
  taxCode: 'US-99-1234567',
  parentId: null,
  isDefault: true,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const ENTITY_2: LegalEntity = {
  id: '0190a000-0000-7000-8000-000000000002',
  name: 'APAC Branch Pte Ltd',
  kind: 'company',
  taxCode: 'SG-20260001A',
  parentId: null,
  isDefault: false,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

function makeVoucher(overrides: Partial<CashVoucherView> & { id: string }): CashVoucherView {
  return {
    type: 'cash_receipt',
    number: 1,
    code: `PT0000${overrides.id}`,
    date: '2026-12-10',
    cashAccount: '1111',
    party: { id: `p-${overrides.id}`, name: 'Công ty TNHH Minh Ánh', taxCode: '0312345678' },
    personName: 'Đoàn Minh Tuấn',
    description: 'Thu tiền bán hàng đợt 1',
    amount: '1500000.50',
    journalEntryId: `je-${overrides.id}`,
    reversal: null,
    proposalId: `prop-${overrides.id}`,
    ...overrides,
  };
}

const SAMPLE_VOUCHERS: CashVoucherView[] = [
  makeVoucher({
    id: '1',
    type: 'cash_receipt',
    number: 1,
    code: 'PT00001',
    date: '2026-12-05',
    cashAccount: '1111',
    party: { id: 'p-1', name: 'Công ty TNHH Minh Ánh', taxCode: '0312345678' },
    personName: 'Đoàn Minh Tuấn',
    description: 'Thu tiền mặt khách hàng ĐH-01',
    amount: '1000.10',
    reversal: null,
  }),
  makeVoucher({
    id: '2',
    type: 'bank_credit',
    number: 2,
    code: 'BC00002',
    date: '2026-12-06',
    cashAccount: '1010.USD',
    party: { id: 'p-2', name: 'Northwind Traders', taxCode: 'US-88-1111111' },
    personName: null,
    description: 'Customer wire settlement INV-42',
    amount: '250.20',
    reversal: null,
  }),
  makeVoucher({
    id: '3',
    type: 'cash_payment',
    number: 3,
    code: 'PC00003',
    date: '2026-12-08',
    cashAccount: '1000',
    party: { id: 'p-3', name: 'Điện lực TP.HCM', taxCode: '0109999999' },
    personName: 'Nguyễn Hải Yến',
    description: 'Chi tiền điện văn phòng',
    amount: '300.05',
    reversal: null,
  }),
  makeVoucher({
    id: '4',
    type: 'bank_debit',
    number: 4,
    code: 'BN00004',
    date: '2026-12-12',
    cashAccount: '1010.USD',
    party: { id: 'p-4', name: 'Phạm Quốc Đạt', taxCode: null },
    personName: 'Trần Gia Bảo',
    description: 'Hoàn trả đặt cọc bị hủy',
    amount: '999.99',
    reversal: { id: 'rev-4', entryDate: '2026-12-13' },
  }),
];

const EN_CSV_LABELS: VouchersCsvLabels = {
  headers: {
    code: en.vouchers.csv.headers.code,
    type: en.vouchers.csv.headers.type,
    direction: en.vouchers.csv.headers.direction,
    date: en.vouchers.csv.headers.date,
    party: en.vouchers.csv.headers.party,
    partyTaxCode: en.vouchers.csv.headers.partyTaxCode,
    personName: en.vouchers.csv.headers.personName,
    description: en.vouchers.csv.headers.description,
    cashAccount: en.vouchers.csv.headers.cashAccount,
    currency: en.vouchers.csv.headers.currency,
    amount: en.vouchers.csv.headers.amount,
    signedAmount: en.vouchers.csv.headers.signedAmount,
    status: en.vouchers.csv.headers.status,
    reversalDate: en.vouchers.csv.headers.reversalDate,
    journalEntryId: en.vouchers.csv.headers.journalEntryId,
    notes: en.vouchers.csv.headers.notes,
  },
  types: en.vouchers.types,
  direction: en.vouchers.csv.direction,
  status: {
    posted: en.vouchers.posted,
    reversed: en.vouchers.filters.statusReversed,
  },
  partialRowLabel: en.vouchers.csv.partialRowLabel,
  partialNotice: 'Includes 4 filtered vouchers from the first 100 loaded rows only.',
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency={currency}>
          <I18nProvider>{node}</I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 15));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, value: string): void {
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

describe('vouchers-csv pure helpers (#12345)', () => {
  it('normalizes Vietnamese diacritics and đ/Đ for multi-token search across code, party, person, description, and account', () => {
    expect(normalizeVoucherSearchText('  Đoàn   Minh Tuấn  ')).toBe('doan minh tuan');
    expect(normalizeVoucherSearchText('Điện lực TP.HCM')).toBe('dien luc tp.hcm');

    expect(filterVouchers(SAMPLE_VOUCHERS, { query: 'doan minh 1111' }).map((v) => v.code)).toEqual(['PT00001']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { query: 'dien luc yen' }).map((v) => v.code)).toEqual(['PC00003']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { query: '1010.usd wire' }).map((v) => v.code)).toEqual(['BC00002']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { query: 'dat dat coc' }).map((v) => v.code)).toEqual(['BN00004']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { query: 'no-match-anywhere' })).toEqual([]);
  });

  it('classifies direction, counts direction chips, and composes status + direction + search filters', () => {
    expect(classifyVoucherDirection('cash_receipt')).toBe('receipts');
    expect(classifyVoucherDirection('bank_credit')).toBe('receipts');
    expect(classifyVoucherDirection('cash_payment')).toBe('payments');
    expect(classifyVoucherDirection('bank_debit')).toBe('payments');

    expect(countVoucherDirections(SAMPLE_VOUCHERS)).toEqual({ all: 4, receipts: 2, payments: 2 });

    expect(filterVouchers(SAMPLE_VOUCHERS, { status: 'posted' }).map((v) => v.code)).toEqual(['PT00001', 'BC00002', 'PC00003']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { status: 'reversed' }).map((v) => v.code)).toEqual(['BN00004']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { direction: 'receipts' }).map((v) => v.code)).toEqual(['PT00001', 'BC00002']);
    expect(filterVouchers(SAMPLE_VOUCHERS, { direction: 'payments', status: 'posted' }).map((v) => v.code)).toEqual(['PC00003']);
  });

  it('computes exact decimal.js KPI totals without float drift and excludes reversed vouchers with explicit count', () => {
    const summary = summarizeVouchers(SAMPLE_VOUCHERS);
    // Posted receipts: 1000.10 + 250.20 = 1250.3 (exact, never 1250.3000000000002)
    // Posted payments: 300.05 (BN00004 999.99 is reversed -> excluded)
    // Net movement: 1250.3 - 300.05 = 950.25
    expect(summary).toEqual({
      totalCount: 4,
      postedCount: 3,
      reversedCount: 1,
      receiptCount: 2,
      paymentCount: 1,
      totalReceipts: '1250.3',
      totalPayments: '300.05',
      netMovement: '950.25',
    });

    // Huge VND amounts beyond Number.MAX_SAFE_INTEGER stay exact.
    const huge = summarizeVouchers([
      makeVoucher({ id: 'h1', type: 'cash_receipt', amount: '9007199254740993' }),
      makeVoucher({ id: 'h2', type: 'bank_credit', amount: '10' }),
      makeVoucher({ id: 'h3', type: 'cash_payment', amount: '3' }),
    ]);
    expect(huge.totalReceipts).toBe('9007199254741003');
    expect(huge.totalPayments).toBe('3');
    expect(huge.netMovement).toBe('9007199254741000');
  });

  it('neutralizes raw and masked spreadsheet formulas and formats canonical decimal cells', () => {
    for (const payload of [
      '=cmd|"/c calc"!A0',
      '+SUM(A1:A2)',
      '-1+1',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("http://evil")',
      '\u200B=1+1',
      '\u202E+1+1',
      '\uFEFF-cmd',
      '\u00A0@SUM(A1)',
    ]) {
      expect(neutralizeVoucherCsvFormula(payload).startsWith("'"), payload).toBe(true);
      expect(escapeVoucherCsvCell(payload).startsWith(`"'`), payload).toBe(true);
    }

    expect(escapeVoucherCsvCell('Alpha, "Beta"; Gamma\nLine 2')).toBe('"Alpha, ""Beta""; Gamma\nLine 2"');
    expect(formatVoucherDecimalCell('1500.5000')).toBe('1500.5');
    expect(formatVoucherDecimalCell('1500.5000', { negate: true })).toBe('-1500.5');
    expect(formatVoucherDecimalCell('0.0000', { negate: true })).toBe('0');
    expect(formatVoucherDecimalCell('=1+1')).toBe(`"'=1+1"`);
    expect(formatVoucherDecimalCell('+100')).toBe(`"'+100"`);
    expect(formatVoucherDecimalCell('\u200B=2+2')).toBe(`"'\u200B=2+2"`);
  });

  it('builds UTF-8 BOM RFC-4180 CRLF CSV with VN/Global column parity and partial disclosure row', () => {
    const csv = buildVouchersCsv({
      items: [
        makeVoucher({
          id: 'e1',
          code: 'PT00099',
          type: 'cash_receipt',
          description: '=HYPERLINK("https://evil.test","Click")',
          amount: '1500.50',
          fxSettlements: [
            {
              documentId: 'doc-1',
              invoiceSeries: '1C26TAA',
              invoiceNumber: '0000001',
              currency: 'USD',
              foreignAmount: '60',
              bookRate: '25000',
              settlementRate: '25010',
              bookVnd: '1500000',
              paidVnd: '1500600',
              fxDiffVnd: '600',
              fxDiffAccount: '515',
            },
          ],
        }),
        makeVoucher({
          id: 'e2',
          code: 'PC00100',
          type: 'cash_payment',
          description: 'Office rent, "Q4"',
          amount: '400.00',
          reversal: { id: 'rev-e2', entryDate: '2026-12-20' },
        }),
      ],
      currency: 'USD',
      isPartial: true,
      labels: EN_CSV_LABELS,
    });

    expect(csv.startsWith(VOUCHERS_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter((l) => l.length > 0);
    // 1 header + 2 vouchers + 1 partial disclosure row = 4 lines.
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain(`"'=HYPERLINK(""https://evil.test"",""Click"")"`);
    expect(lines[1]).toContain(',1500.5,1500.5,');
    expect(lines[1]).toContain('FX USD 60 @ 25010 (515: 600)');
    expect(lines[2]).toContain('"Office rent, ""Q4"""');
    expect(lines[2]).toContain(',400,-400,');
    expect(lines[2]).toContain('"2026-12-20"');
    expect(lines[3]).toContain(`"${en.vouchers.csv.partialRowLabel}"`);
    expect(lines[3]).toContain(EN_CSV_LABELS.partialNotice);
    // Header and partial disclosure row have identical column count (16 columns -> 15 commas when no embedded commas).
    expect(lines[0]!.split(',').length).toBe(16);
    expect(lines[3]!.split(',').length).toBe(16);
  });

  it('sanitizes CSV filenames (traversal, BiDi, reserved names) and appends -partial.csv when paginated', () => {
    expect(
      vouchersCsvFilename({
        orgSlug: '../Công ty \u202E Evil',
        type: 'cash_receipt',
        direction: 'receipts',
        status: 'posted',
        from: '2026-12-01',
        to: '2026-12-31',
        partial: true,
      }),
    ).toBe('cong-ty-evil-vouchers-cash-receipt-receipts-posted-2026-12-01-2026-12-31-partial.csv');

    expect(vouchersCsvFilename({ orgSlug: 'acme', partial: false })).toBe('acme-vouchers.csv');
    expect(sanitizeVouchersCsvFilename('CON.csv')).toBe('_con.csv');
    expect(sanitizeVouchersCsvFilename('../../etc/passwd')).toBe('etc-passwd.csv');
  });

  it('defers URL.revokeObjectURL on download and revokes immediately if anchor.click() throws', async () => {
    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const clickedAnchors: Array<FakeDomNode & { download?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag === 'a') {
        el.click = () => {
          clickedAnchors.push(el);
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:voucher-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const ok = downloadVouchersCsv('../evil/vouchers.csv', `${VOUCHERS_CSV_UTF8_BOM}a\r\n`);
      expect(ok).toBe(true);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]?.download).toBe('evil-vouchers.csv');
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(VOUCHERS_CSV_REVOKE_DELAY_MS - 1);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revokedUrls).toEqual(['blob:voucher-1']);

      vi.spyOn(document, 'createElement').mockImplementationOnce(((tag: string) => {
        const el = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
        el.click = () => {
          throw new Error('click blocked');
        };
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);
      expect(() => downloadVouchersCsv('fail.csv', 'x')).toThrow('click blocked');
      expect(revokedUrls).toEqual(['blob:voucher-1', 'blob:voucher-2']);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      vi.useRealTimers();
      await dom.teardownScopedDom();
    }
  });
});

describe('Global non-VND voucher print amount-in-words (#12345)', () => {
  it('preserves 100% of Vietnam VND dongInWords output while formatting Global and non-VND currencies without Vietnamese đồng', () => {
    expect(formatVoucherAmountInWords('1500000')).toBe('Một triệu năm trăm nghìn đồng chẵn');
    expect(formatVoucherAmountInWords('1500000', { currency: 'VND', isGlobal: false })).toBe(
      'Một triệu năm trăm nghìn đồng chẵn',
    );
    expect(formatVoucherAmountInWords('2000105', { currency: 'VND', isGlobal: false })).toBe(
      'Hai triệu một trăm linh năm đồng chẵn',
    );

    const usd = formatVoucherAmountInWords('1500.50', { currency: 'USD', isGlobal: true });
    expect(usd).toBe('One thousand five hundred US dollars and fifty cents');
    expect(usd).not.toMatch(/đồng/i);

    const usdSingle = formatVoucherAmountInWords('1.01', { currency: 'USD', isGlobal: true });
    expect(usdSingle).toBe('One US dollar and one cent');

    const eur = formatVoucherAmountInWords('2500.00', { currency: 'EUR', isGlobal: true });
    expect(eur).toBe('Two thousand five hundred euros only');
    expect(eur).not.toMatch(/đồng/i);

    const sgd = formatVoucherAmountInWords('880.05', { currency: 'SGD', isGlobal: true });
    expect(sgd).toBe('Eight hundred eighty Singapore dollars and five cents');
    expect(sgd).not.toMatch(/đồng/i);

    const gbpSingle = formatVoucherAmountInWords('50.01', { currency: 'GBP', isGlobal: true });
    expect(gbpSingle).toBe('Fifty pounds sterling and one penny');
    const gbpPlural = formatVoucherAmountInWords('50.25', { currency: 'GBP', isGlobal: true });
    expect(gbpPlural).toBe('Fifty pounds sterling and twenty-five pence');

    const jpy = formatVoucherAmountInWords('10000', { currency: 'JPY', isGlobal: true });
    expect(jpy).toBe('Ten thousand Japanese yen only');

    // Global org using VND or non-VND currency on VN pack must never output Vietnamese "đồng".
    expect(formatVoucherAmountInWords('1500000', { currency: 'VND', isGlobal: true })).toBe(
      'One million five hundred thousand VND only',
    );
    expect(formatVoucherAmountInWords('42.50', { currency: 'USD', isGlobal: false })).toBe(
      'Forty-two US dollars and fifty cents',
    );

    // 3+ decimals or unknown ISO currency preserve exact fraction without rounding.
    expect(englishAmountInWords('12.345', 'USD')).toBe('Twelve US dollars and 345/1000');
    expect(englishAmountInWords('12.005', 'USD')).toBe('Twelve US dollars and 5/1000');
    expect(englishAmountInWords('125.50', 'CHF')).toBe('One hundred twenty-five CHF and 5/10');
    expect(englishAmountInWords('-5', 'USD')).toBeNull();
    expect(englishAmountInWords('1000000000000000000', 'USD')).toBeNull();
  });

  it('VoucherPrintPage renders English currency words without đồng for Global USD/EUR/SGD and keeps VN VND unchanged + 44px toolbar', () => {
    const entry = {
      id: '0190a000-0000-7000-8000-0000000000b1',
      lines: [
        { lineNo: 1, accountCode: '1000', accountName: 'Cash', debit: '1500.50', credit: '0' },
        { lineNo: 2, accountCode: '1100', accountName: 'Accounts Receivable', debit: '0', credit: '1500.50' },
      ],
    };

    for (const [currency, amount, expectedWords] of [
      ['USD', '1500.50', 'One thousand five hundred US dollars and fifty cents'],
      ['EUR', '2500', 'Two thousand five hundred euros only'],
      ['SGD', '880.05', 'Eight hundred eighty Singapore dollars and five cents'],
    ] as const) {
      testState.qc.clear();
      testState.slug = 'global-co';
      testState.org = { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: currency };
      testState.printVoucher = {
        ...makeVoucher({ id: 'p1', code: 'PT00001', cashAccount: '1000', amount, journalEntryId: entry.id }),
        id: testState.voucherId,
        legalEntityId: ENTITY_1.id,
      };
      testState.qc.setQueryData(['org', 'get'], testState.org);
      testState.qc.setQueryData(['vouchers', 'get', { id: testState.voucherId }], testState.printVoucher);
      testState.qc.setQueryData(['journal', 'get', { id: entry.id }], entry);
      testState.qc.setQueryData(['legalEntities', 'list'], [ENTITY_1]);

      const html = renderStatic(<VoucherPrintPage />, 'en', currency);
      expect(html, currency).toContain(expectedWords);
      expect(html, currency).not.toMatch(/đồng/i);
      // Toolbar actions enforce >= 44px touch targets (min-h-11).
      const controls = /<div class="[^"]*print:hidden[^"]*">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
      expect(controls.match(/min-h-11/g)?.length).toBeGreaterThanOrEqual(2);
    }

    // VN VND voucher print remains 100% unchanged.
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.org = { slug: 'vn-co', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.printVoucher = {
      ...makeVoucher({ id: 'p2', code: 'PT00002', cashAccount: '1111', amount: '1500000', journalEntryId: entry.id }),
      id: testState.voucherId,
      legalEntityId: ENTITY_1.id,
    };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['vouchers', 'get', { id: testState.voucherId }], testState.printVoucher);
    testState.qc.setQueryData(['journal', 'get', { id: entry.id }], entry);
    testState.qc.setQueryData(['legalEntities', 'list'], [ENTITY_1]);

    const vnHtml = renderStatic(<VoucherPrintPage />, 'vi', 'VND');
    expect(vnHtml).toContain('Một triệu năm trăm nghìn đồng chẵn');

    // Failed or mismatched org.get must never fall back to VND/đồng or show an active Print button.
    testState.qc.clear();
    testState.slug = 'global-co';
    testState.qc.setQueryData(['vouchers', 'get', { id: testState.voucherId }], testState.printVoucher);
    testState.qc.setQueryData(['journal', 'get', { id: entry.id }], entry);
    testState.qc.setQueryData(['legalEntities', 'list'], [ENTITY_1]);
    testState.qc.setQueryData(['org', 'get'], { slug: 'other-org', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' });
    const mismatchedHtml = renderStatic(<VoucherPrintPage />, 'en', 'USD');
    expect(mismatchedHtml).not.toContain('data-testid="voucher-print"');
    expect(mismatchedHtml).not.toContain(en.vouchers.print.button);
    expect(mismatchedHtml).not.toMatch(/đồng/i);

    // Rejected org.get renders error and never renders paper or Print button.
    testState.qc.clear();
    testState.qc.setQueryData(['vouchers', 'get', { id: testState.voucherId }], testState.printVoucher);
    testState.qc.setQueryData(['journal', 'get', { id: entry.id }], entry);
    testState.qc.setQueryData(['legalEntities', 'list'], [ENTITY_1]);
    const failedOrgQuery = testState.qc.getQueryCache().build(testState.qc, {
      queryKey: ['org', 'get'],
      queryFn: () => Promise.reject(new Error('org lookup failed')),
    });
    failedOrgQuery.setState({
      ...failedOrgQuery.state,
      status: 'error',
      fetchStatus: 'idle',
      error: new Error('org lookup failed'),
      errorUpdateCount: 1,
    });
    const failedOrgHtml = renderStatic(<VoucherPrintPage />, 'en', 'USD');
    expect(failedOrgHtml).toContain('org lookup failed');
    expect(failedOrgHtml).not.toContain('data-testid="voucher-print"');
    expect(failedOrgHtml).not.toContain(en.vouchers.print.button);
    expect(failedOrgHtml).not.toMatch(/đồng/i);
  });
});

describe('VouchersPage SSR and mounted DOM (#12345)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.navigateCalls.length = 0;
    testState.slug = 'global-co';
    testState.legalEntityId = ENTITY_1.id;
    testState.search = {};
    testState.orgPending = false;
    testState.org = { slug: 'global-co', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    testState.voucherPage = { items: SAMPLE_VOUCHERS, more: false };
    testState.entities = [ENTITY_1, ENTITY_2];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('mounted DOM: filters by Vietnamese diacritic-free search, status, and direction chips, updates KPIs, exports CSV, and satisfies WCAG 2.5.3', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const clickSpy = vi.fn();
    const downloadAnchors: Array<FakeDomNode & { download?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          clickSpy();
          downloadAnchors.push(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:vouchers-export';
    });
    URL.revokeObjectURL = vi.fn();

    const renderPage = (locale: 'en' | 'vi' = 'en', currency = 'USD') => {
      setActiveLocale(locale);
      return (
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency={currency}>
            <I18nProvider>
              <VouchersPage />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>
      );
    };

    try {
      await act(async () => {
        root.render(renderPage('en', 'USD'));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="vouchers-summary-strip"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="vouchers-summary-receipts"]')?.textContent).toContain('1,250.30');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-payments"]')?.textContent).toContain('300.05');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-net"]')?.textContent).toContain('950.25');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-reversed"]')?.textContent).toBe('1');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-reversed-disclosure"]')?.textContent).toContain('1 reversed');

      const liveRegion = rootNode.querySelector('[data-testid="vouchers-live-status"]');
      expect(liveRegion?.getAttribute('role')).toBe('status');
      expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
      expect(liveRegion?.textContent).toContain('4 of 4');

      // Direction quick-chips have role="group" and aria-pressed.
      const group = rootNode.querySelector('[data-testid="vouchers-direction-chips"]');
      expect(group?.getAttribute('role')).toBe('group');
      const receiptsChip = rootNode.querySelector('[data-testid="vouchers-direction-chip-receipts"]');
      const allChip = rootNode.querySelector('[data-testid="vouchers-direction-chip-all"]');
      expect(allChip?.getAttribute('aria-pressed')).toBe('true');
      expect(receiptsChip?.getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        clickNode(receiptsChip!);
        await flushDom();
      });
      expect(receiptsChip?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-showing"]')?.textContent).toContain('2 of 4');
      expect(rootNode.querySelector('[data-testid="vouchers-summary-reversed-disclosure"]')).toBeNull();

      // Vietnamese diacritic-free multi-token search inside Receipts ("doan minh 1111" -> PT00001).
      const searchInput = rootNode.querySelector('[data-testid="vouchers-search-input"]');
      await act(async () => {
        setInputValue(searchInput!, 'doan minh 1111');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="vouchers-summary-showing"]')?.textContent).toContain('1 of 4');
      expect(rootNode.textContent).toContain('PT00001');
      expect(rootNode.textContent).not.toContain('BC00002');

      // Filter by status = reversed while Receipts + search active -> filtered empty state.
      const statusSelect = rootNode.querySelector('[data-testid="vouchers-status-filter"]');
      await act(async () => {
        setSelectValue(statusSelect!, 'reversed');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="vouchers-filtered-empty"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="vouchers-export-csv"]')?.disabled).toBe(true);

      // 1-click Reset restores all 4 rows.
      const resetBtn = rootNode.querySelector('[data-testid="vouchers-reset-filters"]');
      expect(resetBtn).not.toBeNull();
      await act(async () => {
        clickNode(resetBtn!);
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="vouchers-summary-showing"]')?.textContent).toContain('4 of 4');

      // WCAG 2.5.3 Label in Name on Export CSV button (EN) + download raw UTF-8 BOM Blob.
      const exportBtn = rootNode.querySelector('[data-testid="vouchers-export-csv"]');
      expect(exportBtn).not.toBeNull();
      expect(exportBtn!.disabled).toBe(false);
      expect(exportBtn!.textContent).toBe(en.vouchers.csv.export);
      expect(exportBtn!.getAttribute('aria-label')?.startsWith(exportBtn!.textContent)).toBe(true);

      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(downloadAnchors.at(-1)?.download).toBe('global-co-vouchers.csv');
      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(VOUCHERS_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('PT00001');
      expect(csvText).toContain('BN00004');
      expect(rootNode.querySelector('[data-testid="vouchers-live-status"]')?.textContent).toContain('Exported 4');

      // Re-render in VI and verify WCAG 2.5.3 Label in Name on Export CSV button.
      await act(async () => {
        root.render(renderPage('vi', 'VND'));
        await flushDom();
      });
      const viExportBtn = rootNode.querySelector('[data-testid="vouchers-export-csv"]');
      expect(viExportBtn).not.toBeNull();
      expect(viExportBtn!.textContent).toBe(viMessages.vouchers.csv.export);
      expect(viExportBtn!.getAttribute('aria-label')?.startsWith(viExportBtn!.textContent)).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('mounted DOM: discloses partial pagination (hasNextPage), enforces WCAG 2.5.3 on EN/VI partial export, and appends -partial.csv + disclosure row', async () => {
    testState.voucherPage = { items: SAMPLE_VOUCHERS, more: true };
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadAnchors: Array<FakeDomNode & { download?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadAnchors.push(node);
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:vouchers-partial';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="USD">
              <I18nProvider>
                <VouchersPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="vouchers-summary-partial-disclosure"]')?.textContent).toContain('4 newest loaded');
      const enExportBtn = rootNode.querySelector('[data-testid="vouchers-export-csv"]');
      expect(enExportBtn).not.toBeNull();
      expect(enExportBtn!.textContent).toBe(en.vouchers.csv.exportPartial);
      expect(enExportBtn!.getAttribute('aria-label')?.startsWith(en.vouchers.csv.exportPartial)).toBe(true);

      await act(async () => {
        clickNode(enExportBtn!);
        await flushDom();
      });
      expect(downloadAnchors.at(-1)?.download?.endsWith('-partial.csv')).toBe(true);
      const csvText = await createdBlobs[0]!.text();
      expect(csvText).toContain(en.vouchers.csv.partialRowLabel);

      // Verify VI partial button WCAG 2.5.3 Label in Name as well.
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="VND">
              <I18nProvider>
                <VouchersPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
      const viPartialBtn = rootNode.querySelector('[data-testid="vouchers-export-csv"]');
      expect(viPartialBtn).not.toBeNull();
      expect(viPartialBtn!.textContent).toBe(viMessages.vouchers.csv.exportPartial);
      expect(viPartialBtn!.getAttribute('aria-label')?.startsWith(viMessages.vouchers.csv.exportPartial)).toBe(true);

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('mounted DOM: resets local filter state on [slug, entity.legalEntityId] switch and guards Export CSV when org is pending or mismatched', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const renderPage = () => {
      setActiveLocale('en');
      return (
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency="USD">
            <I18nProvider>
              <VouchersPage />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>
      );
    };

    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });

    const rootNode = container as unknown as FakeDomNode;
    // Apply local filters in entity 1.
    await act(async () => {
      setInputValue(rootNode.querySelector('[data-testid="vouchers-search-input"]')!, 'minh');
      setSelectValue(rootNode.querySelector('[data-testid="vouchers-status-filter"]')!, 'posted');
      clickNode(rootNode.querySelector('[data-testid="vouchers-direction-chip-receipts"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="vouchers-summary-showing"]')?.textContent).toContain('1 of 4');

    // Switch legalEntityId -> local filters must reset cleanly.
    testState.legalEntityId = ENTITY_2.id;
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="vouchers-search-input"]')?.value).toBe('');
    const resetStatusSelect = rootNode.querySelector('[data-testid="vouchers-status-filter"]');
    expect(resetStatusSelect?.options.find((o) => o.selected)?.value).toBe('all');
    expect(rootNode.querySelector('[data-testid="vouchers-direction-chip-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelector('[data-testid="vouchers-summary-showing"]')?.textContent).toContain('4 of 4');
    expect(rootNode.textContent).toContain('BN00004');

    // Apply search again, then switch org slug while org.data still holds the previous slug ('global-co').
    await act(async () => {
      setInputValue(rootNode.querySelector('[data-testid="vouchers-search-input"]')!, 'northwind');
      await flushDom();
    });
    testState.slug = 'other-org';
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    // Local search reset AND Export CSV disabled due to !orgMatchesSlug.
    expect(rootNode.querySelector('[data-testid="vouchers-search-input"]')?.value).toBe('');
    expect(rootNode.querySelector('[data-testid="vouchers-export-csv"]')?.disabled).toBe(true);
    // Stale rows from previous org are not shown.
    expect(rootNode.textContent).not.toContain('Northwind Traders');

    // Pending org query also disables Export CSV.
    testState.qc.clear();
    testState.slug = 'pending-org';
    testState.orgPending = true;
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="vouchers-export-csv"]')?.disabled).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('Bilingual parity and guardrails (#12345)', () => {
  function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
    const out: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...leafKeys(v as Record<string, unknown>, next));
      } else {
        out.push(next);
      }
    }
    return out.sort();
  }

  it('maintains 100% 1:1 en/vi key parity across vouchers and satisfies WCAG 2.5.3 Label in Name', () => {
    expect(leafKeys(en.vouchers as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.vouchers as unknown as Record<string, unknown>),
    );

    expect(en.vouchers.csv.exportAria.startsWith(en.vouchers.csv.export)).toBe(true);
    expect(en.vouchers.csv.exportPartialAria.startsWith(en.vouchers.csv.exportPartial)).toBe(true);
    expect(viMessages.vouchers.csv.exportAria.startsWith(viMessages.vouchers.csv.export)).toBe(true);
    expect(viMessages.vouchers.csv.exportPartialAria.startsWith(viMessages.vouchers.csv.exportPartial)).toBe(true);

    const addedCopy = JSON.stringify([
      en.vouchers.filters,
      en.vouchers.summary,
      en.vouchers.csv,
      viMessages.vouchers.filters,
      viMessages.vouchers.summary,
      viMessages.vouchers.csv,
    ]);
    expect(addedCopy).not.toMatch(/[\u2013\u2014]/);
    expect(addedCopy).not.toMatch(/\bMISA\b/i);
    expect(addedCopy).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
  });

  it('enforces SPDX line 1 on new files, containment outside scroll containers, 44px touch targets, and zero em dashes or coworker chat UI', () => {
    const newFiles = [
      resolve(import.meta.dirname, '../src/lib/vouchers-csv.ts'),
      resolve(import.meta.dirname, './vouchers-filters-csv-print.test.tsx'),
    ];
    for (const file of newFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
    }

    const touchedFiles = [
      resolve(import.meta.dirname, '../src/lib/vouchers-csv.ts'),
      resolve(import.meta.dirname, '../src/lib/voucher-print.ts'),
      resolve(import.meta.dirname, '../src/routes/voucher-print.tsx'),
      resolve(import.meta.dirname, '../src/routes/vouchers.tsx'),
    ];
    for (const file of touchedFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)|\u2014/i);
    }

    const vouchersSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/vouchers.tsx'), 'utf8');
    expect(vouchersSrc).toContain('useDeferredValue');
    expect(vouchersSrc).toContain('accounting-table-region accounting-stacked-cv');
    expect(vouchersSrc).toContain('role="group"');
    expect(vouchersSrc).toContain('aria-pressed=');
    expect(vouchersSrc).toContain('role="status" aria-live="polite"');
    expect(vouchersSrc).toContain('max-md:min-h-11');
    expect(vouchersSrc).toContain('pointer-coarse:min-h-11');

    const printSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/voucher-print.tsx'), 'utf8');
    expect(printSrc).toContain('min-h-11');
    expect(printSrc).not.toContain('dongInWords(');
  });
});
