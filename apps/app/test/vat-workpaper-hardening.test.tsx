// SPDX-License-Identifier: AGPL-3.0-only
// Unit & mounted UI tests for Wave 24-4 (#12879):
// - Fail-closed orgMatchesSlug gating across VAT queries, WorkingNote, LateSummary, SalesNumberGaps, and exports
// - Synchronous [slug, entity.legalEntityId] state reset preventing Entity A [22]/[25] carry-forward bleed into Entity B
// - Output & Input VAT InvoiceTable diacritic-insensitive search, All/Warnings/Corrections chips with counts,
//   exact decimal.js (@ludy/l10n-vn) filtered taxable/VAT subtotals, and 1-click Reset filters
// - Formula-safe UTF-8 BOM RFC 4180 CRLF Audit Workpaper CSV exports (01/GTGT summary + Output/Input registers,
//   zero raw UUIDs, sanitized filenames, deferred URL.revokeObjectURL, synchronous live DOM search read)
// - WCAG 2.5.3 Label in Name in EN & VI, >=44px (min-h-11) targets, 1:1 EN/VI i18n parity, AI-off parity,
//   and backward compatibility with existing VAT table markup.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  VAT_INVOICE_FILTER_MODES,
  VAT_WORKPAPER_CSV_REVOKE_DELAY_MS,
  VAT_WORKPAPER_CSV_UTF8_BOM,
  buildVatIndicatorSummaryCsv,
  buildVatInvoiceRegisterCsv,
  countVatInvoiceFilters,
  downloadVatWorkpaperCsv,
  escapeVatCsvCell,
  filterVatInvoices,
  formatVatCsvAmountCell,
  neutralizeVatCsvFormula,
  normalizeVatSearchText,
  sanitizeVatCsvFilename,
  summarizeVatInvoices,
  vatIndicatorSummaryCsvFilename,
  vatInvoiceRegisterCsvFilename,
  type VatWorkpaperInvoice,
} from '../src/lib/vat-workpaper-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195d000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195d000-0000-7000-8000-0000000000b2';
const DOC_UUID_OUT_1 = '11111111-2222-4333-8444-555555555501';
const DOC_UUID_OUT_2 = '11111111-2222-4333-8444-555555555502';
const DOC_UUID_OUT_3 = '11111111-2222-4333-8444-555555555503';
const DOC_UUID_IN_1 = '11111111-2222-4333-8444-555555555601';
const DOC_UUID_IN_2 = '11111111-2222-4333-8444-555555555602';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routeParams: { slug: 'acme-vn' } as { slug?: unknown } | undefined,
  routeSearch: { period: '2026-10' } as Record<string, unknown>,
  entityReady: true,
  legalEntityId: '0195d000-0000-7000-8000-0000000000a1' as string | undefined,
  entities: [
    { id: '0195d000-0000-7000-8000-0000000000a1', name: 'Công ty TNHH Minh An', isDefault: true },
    { id: '0195d000-0000-7000-8000-0000000000b2', name: 'Chi nhánh Miền Nam', isDefault: false },
  ],
  org: {
    slug: 'acme-vn',
    role: 'owner',
    taxCode: '0101234564',
    vatFilingPeriod: 'month' as 'month' | 'quarter',
  } as { slug?: string; role?: string; taxCode?: string | null; vatFilingPeriod?: 'month' | 'quarter' | null } | null,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  apiFetchCalls: [] as string[],
}));

function makeReportForEntity(legalEntityId: string | undefined) {
  const isEntityB = legalEntityId === ENTITY_B;
  return {
    period: { period: '2026-10', kind: 'month' as const, from: '2026-10-01', to: '2026-10-31' },
    filable: true,
    filed: null,
    carryForward: {
      amount: isEntityB ? '1200000' : '500000',
      previous: {
        period: '2026-09',
        carriedOut: isEntityB ? '1200000' : '500000',
        markedAt: '2026-10-15T03:00:00.000Z',
        source: 'marked' as const,
      },
      lookedFor: ['2026-09'],
    },
    indicators: [
      { code: '23', label: 'Giá trị hàng hóa, dịch vụ mua vào', amount: isEntityB ? '40000000' : '30000000' },
      { code: '24', label: 'Thuế GTGT của hàng hóa, dịch vụ mua vào', amount: isEntityB ? '4000000' : '3000000' },
      { code: '34', label: 'Tổng doanh thu', amount: isEntityB ? '80000000' : '60000000' },
      { code: '35', label: 'Tổng thuế GTGT bán ra', amount: isEntityB ? '8000000' : '6000000' },
    ],
    paymentChecks: {
      items: [],
      vatAtRisk: '0',
      notDeductibleVat: '0',
      unchecked: 0,
      suggested25: isEntityB ? '3500000' : '2500000',
    },
    output: {
      available: true,
      totals: {
        taxable: isEntityB ? '80000000' : '60000000',
        vat: isEntityB ? '8000000' : '6000000',
        documents: 3,
        byRate: [{ rate: '10' as const, taxable: isEntityB ? '80000000' : '60000000', vat: isEntityB ? '8000000' : '6000000' }],
      },
      documents: [
        {
          id: DOC_UUID_OUT_1,
          issueDate: '2026-10-05',
          saleDate: '2026-10-04',
          series: 'C26TAA',
          number: '101',
          partyName: 'Công ty Đường Sắt Việt Nam',
          partyTaxCode: '0100105053',
          rates: [
            { rate: '10' as const, taxable: '20000000', vat: '2000000' },
            { rate: '5' as const, taxable: '10000000', vat: '500000' },
          ],
          warnings: [],
          correction: null,
        },
        {
          id: DOC_UUID_OUT_2,
          issueDate: '2026-10-12',
          saleDate: null,
          series: 'C26TAA',
          number: '102',
          partyName: '=SUM(A1:A9) Công ty Hoàng Gia',
          partyTaxCode: '0309998881',
          rates: [{ rate: '10' as const, taxable: '25000000', vat: '2500000' }],
          warnings: ['vat_mismatch' as const],
          correction: null,
        },
        {
          id: DOC_UUID_OUT_3,
          issueDate: '2026-10-18',
          saleDate: null,
          series: 'C26TAB',
          number: '103',
          partyName: 'Công ty CP Đại Dương',
          partyTaxCode: '0108887776',
          rates: [{ rate: '10' as const, taxable: '5000000', vat: '500000' }],
          warnings: [],
          correction: { kind: 'adjustment' as const, series: 'C26TAB', number: '050', basis: 'issue_date' as const },
        },
      ],
    },
    input: {
      totals: {
        taxable: isEntityB ? '40000000' : '30000000',
        vat: isEntityB ? '4000000' : '3000000',
        documents: 2,
        byRate: [{ rate: '10' as const, taxable: isEntityB ? '40000000' : '30000000', vat: isEntityB ? '4000000' : '3000000' }],
      },
      documents: [
        {
          id: DOC_UUID_IN_1,
          issueDate: '2026-10-08',
          postingDate: '2026-10-09',
          series: 'K26MVA',
          number: '201',
          partyName: 'Điện lực TP.HCM',
          partyTaxCode: '0300942002',
          rates: [{ rate: '10' as const, taxable: '18000000', vat: '1800000' }],
          warnings: ['check_payment' as const],
          correction: null,
        },
        {
          id: DOC_UUID_IN_2,
          issueDate: '2026-10-20',
          postingDate: '2026-10-21',
          series: 'K26MVB',
          number: '202',
          partyName: '\u200B+Nhà cung cấp An Phát',
          partyTaxCode: '0101234564-001',
          rates: [{ rate: '10' as const, taxable: '12000000', vat: '1200000' }],
          warnings: [],
          correction: { kind: 'replacement' as const, series: 'K26MVB', number: '199', basis: 'posting_date' as const },
        },
      ],
    },
    supplementary: { documents: [], totals: { byRate: [], taxable: '0', vat: '0', documents: 0 } },
    lateSales: [],
  };
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => testState.routeParams,
  useSearch: () => testState.routeSearch,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: testState.entityReady,
    legalEntityId: testState.legalEntityId,
    entities: testState.entities,
  }),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const React = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange: (v: string) => void }>({
    value: 'return',
    onValueChange: () => undefined,
  });
  return {
    Tabs: ({ value, onValueChange, children }: { value: string; onValueChange: (v: string) => void; children?: ReactNode }) =>
      React.createElement(TabsCtx.Provider, { value: { value, onValueChange } }, React.createElement('div', { 'data-slot': 'tabs' }, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      React.createElement('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return React.createElement(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value ? 'true' : 'false',
          onClick: () => ctx.onValueChange(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      if (ctx.value !== value) return null;
      return React.createElement('div', { role: 'tabpanel', ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const route = path.join('.');
            return {
              queryKey: [...path, opts.input ?? null],
              queryFn: async () => {
                testState.queryCalls.push({ path: route, input: opts.input });
                if (route === 'org.get') return testState.org;
                if (route === 'vat.period') {
                  return makeReportForEntity(opts.input?.legalEntityId as string | undefined);
                }
                if (route === 'vat.ledgerTie') {
                  return {
                    input: { working: '3000000', ledger: '3000000', difference: '0' },
                    output: { working: '6000000', ledger: '6000000', difference: '0' },
                  };
                }
                if (route === 'vat.workingExplain' || route === 'vat.explain') {
                  return { ai: 'off', text: null };
                }
                if (route === 'vat.salesNumberGaps') {
                  return { missingCount: 0, groups: [] };
                }
                if (route === 'vat.offsetCheck') {
                  return { period: '2026-10', filed: false, offset: '0', inputAfter: '0', carriedOut: null, differs: false };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => ({ items: [], more: false }),
            initialPageParam: undefined,
            getNextPageParam: () => undefined,
          });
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
    client: {
      vat: {
        markPayment: vi.fn(),
        markReturn: vi.fn(),
      },
    },
    queryClient: testState.qc,
    apiFetch: async (url: string) => {
      testState.apiFetchCalls.push(url);
      return { blob: async () => new Blob(['<xml/>'], { type: 'application/xml' }) };
    },
    getCurrentOrg: () => testState.org?.slug ?? null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Bootstrap scoped DOM before importing react-dom/client so React 19 registers native input/change listeners on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { InvoiceTable, VatPage } = await import('../src/routes/vat.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function installDomWithLocation(dom: ReturnType<typeof createScopedDomHarness>): FakeDomNode {
  const body = dom.installScopedDom();
  const win = globalThis.window as unknown as Record<string, unknown>;
  win.location = {
    href: 'http://localhost/acme-vn/vat',
    pathname: '/acme-vn/vat',
    search: '',
    hash: '',
  };
  win.history = {
    state: null,
    replaceState: (_state: unknown, _title: string, url?: string | URL | null) => {
      if (typeof url === 'string') {
        const parsed = new URL(url, 'http://localhost');
        win.location = {
          href: parsed.href,
          pathname: parsed.pathname,
          search: parsed.search,
          hash: parsed.hash,
        };
      }
    },
  };
  return body;
}

function setControlValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) {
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

function collectNestedKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectNestedKeys(v as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

describe('vat-workpaper-csv pure helpers (#12879)', () => {
  const sampleInvoices: VatWorkpaperInvoice[] = [
    {
      id: DOC_UUID_OUT_1,
      issueDate: '2026-10-05',
      saleDate: '2026-10-04',
      series: 'C26TAA',
      number: '101',
      partyName: 'Công ty Đường Sắt Việt Nam',
      partyTaxCode: '0100105053',
      rates: [
        { rate: '10', taxable: '20000000.10', vat: '2000000.10' },
        { rate: '5', taxable: '10000000.20', vat: '500000.20' },
      ],
      warnings: [],
      correction: null,
    },
    {
      id: DOC_UUID_OUT_2,
      issueDate: '2026-10-12',
      series: 'C26TAA',
      number: '102',
      partyName: '=CMD|"/C calc"!A0',
      partyTaxCode: '0309998881-002',
      rates: [{ rate: '10', taxable: '9007199254740993', vat: '900719925474099' }],
      warnings: ['vat_mismatch'],
      correction: null,
    },
    {
      id: DOC_UUID_OUT_3,
      issueDate: '2026-10-18',
      series: 'C26TAB',
      number: '103',
      partyName: '\u200B+Công ty Đại Dương',
      partyTaxCode: '0108887776',
      rates: [{ rate: '10', taxable: '-5000000', vat: '-500000' }],
      warnings: ['late_sale'],
      correction: { kind: 'adjustment', series: 'C26TAB', number: '050', basis: 'issue_date' },
    },
  ];

  it('supports Vietnamese-diacritic-insensitive search across number, series, party, and MST plus All/Warnings/Corrections counts', () => {
    expect(VAT_INVOICE_FILTER_MODES).toEqual(['all', 'warnings', 'corrections']);
    expect(normalizeVatSearchText('  Đường   Sắt  Hóa Đơn  ')).toBe('duong sat hoa don');

    expect(countVatInvoiceFilters(sampleInvoices)).toEqual({
      all: 3,
      warnings: 2,
      corrections: 1,
    });

    // Diacritic-insensitive party search ("duong sat")
    expect(filterVatInvoices(sampleInvoices, { query: 'duong sat' }).map((d) => d.number)).toEqual(['101']);
    // Formatted series-number search
    expect(filterVatInvoices(sampleInvoices, { query: 'c26taa-102' }).map((d) => d.number)).toEqual(['102']);
    // Compact MST search ignoring hyphen
    expect(filterVatInvoices(sampleInvoices, { query: '0309998881002' }).map((d) => d.number)).toEqual(['102']);
    // Mode filters
    expect(filterVatInvoices(sampleInvoices, { mode: 'warnings' }).map((d) => d.number)).toEqual(['102', '103']);
    expect(filterVatInvoices(sampleInvoices, { mode: 'corrections' }).map((d) => d.number)).toEqual(['103']);
    expect(filterVatInvoices(sampleInvoices, { mode: 'warnings', query: 'dai duong' }).map((d) => d.number)).toEqual(['103']);
  });

  it('computes exact decimal.js taxable and VAT subtotals without IEEE-754 precision loss', () => {
    // 0.10 + 0.20 === 0.3 exactly across multi-rate invoice
    const single = summarizeVatInvoices([sampleInvoices[0]!], 3);
    expect(single).toEqual({
      totalCount: 3,
      matchingCount: 1,
      warningCount: 0,
      correctionCount: 0,
      taxable: '30000000.3',
      vat: '2500000.3',
    });

    // Beyond MAX_SAFE_INTEGER + signed negative adjustment
    const all = summarizeVatInvoices(sampleInvoices, 3);
    expect(all.taxable).toBe('9007199279740993.3');
    expect(all.vat).toBe('900719927474099.3');
    expect(all.warningCount).toBe(2);
    expect(all.correctionCount).toBe(1);
  });

  it('neutralizes spreadsheet formula triggers including leading whitespace and invisible Unicode chars', () => {
    for (const payload of [
      '=SUM(A1:A5)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("http://evil.test")',
      '\u200B=1+1',
      '\uFEFF+cmd',
      '\u3164@foo',
      '\u202E-bar',
      '\u{E0001}=tag',
    ]) {
      expect(neutralizeVatCsvFormula(payload).startsWith("'"), `payload ${JSON.stringify(payload)}`).toBe(true);
    }
    expect(neutralizeVatCsvFormula('Công ty An Phát')).toBe('Công ty An Phát');
    expect(escapeVatCsvCell('A "quoted", cell')).toBe('"A ""quoted"", cell"');
    expect(formatVatCsvAmountCell('12500000')).toBe('12500000');
    expect(formatVatCsvAmountCell('-500000')).toBe('-500000');
    expect(formatVatCsvAmountCell('-0.00')).toBe('0');
    expect(formatVatCsvAmountCell('\u200B-100')).toBe(`"'\u200B-100"`);
    expect(formatVatCsvAmountCell('=1+2')).toBe(`"'=1+2"`);
  });

  it('builds UTF-8 BOM RFC 4180 CRLF 01/GTGT summary & register CSVs with zero raw UUIDs and safe filenames', () => {
    const summaryCsv = buildVatIndicatorSummaryCsv({
      orgSlug: 'acme-vn',
      entityName: '=Evil Entity',
      period: '2026-10',
      periodFrom: '2026-10-01',
      periodTo: '2026-10-31',
      carriedIn: '500000',
      carriedInNote: 'Edited',
      deduct25: '2500000',
      deduct25Note: 'Suggested',
      resultCode: '40',
      resultAmount: '3000000',
      resultNote: 'Payable',
      filedNote: 'Not filed',
      indicators: [{ code: '35', label: 'Tổng thuế GTGT bán ra', amount: '6000000' }],
      indicatorGloss: { '35': 'Total VAT on sales' },
      rateRows: [{ rate: '10', outputTaxable: '60000000', outputVat: '6000000', inputTaxable: '30000000', inputVat: '3000000' }],
      ledgerTie: {
        input: { working: '3000000', ledger: '3000000', difference: '0' },
        output: { working: '6000000', ledger: '6000000', difference: '0' },
      },
      labels: {
        headers: en.vat.workpaperCsv.summaryHeaders,
        sections: {
          summary: en.vat.workpaperCsv.sections.summary,
          indicator: en.vat.workpaperCsv.sections.indicator,
          rate: en.vat.workpaperCsv.sections.rate,
          ledgerTie: en.vat.workpaperCsv.sections.ledgerTie,
        },
        summaryRows: {
          carriedIn: en.vat.workpaperCsv.summaryRows.carriedIn,
          deductChoice: en.vat.workpaperCsv.summaryRows.deductChoice,
          estimatedResult: en.vat.workpaperCsv.summaryRows.estimatedResult,
          filedStatus: en.vat.workpaperCsv.summaryRows.filedStatus,
        },
        rateLabel: (r) => `${r}%`,
        rateBreakdownNote: (row) => `${row.outputTaxable}/${row.inputTaxable}`,
        ledgerTieInputLabel: 'Input 133',
        ledgerTieOutputLabel: 'Output 3331',
        ledgerTieNote: (l) => `${l.working}=${l.ledger}`,
      },
    });
    expect(summaryCsv.startsWith(VAT_WORKPAPER_CSV_UTF8_BOM)).toBe(true);
    expect(summaryCsv).toContain('\r\n');
    expect(summaryCsv).toContain(`"'=Evil Entity"`);
    expect(summaryCsv).toContain('"[35]"');
    expect(summaryCsv).toContain('Total VAT on sales');
    expect(summaryCsv).not.toContain(ENTITY_A);

    const subtotal = summarizeVatInvoices(sampleInvoices, sampleInvoices.length);
    const regCsv = buildVatInvoiceRegisterCsv({
      orgSlug: 'acme-vn',
      entityName: 'Công ty Minh An',
      period: '2026-10',
      kind: 'output',
      invoices: sampleInvoices,
      subtotal,
      labels: {
        headers: en.vat.workpaperCsv.registerHeaders,
        registerLabel: en.vat.register.names.output,
        filteredSubtotalLabel: en.vat.workpaperCsv.sections.filteredSubtotal,
        rateLabel: (r) => `${r}%`,
        warningLabel: (w) => w,
        correctionLabel: (inv) => inv.correction?.number ?? '',
        filterSummaryNote: en.vat.workpaperCsv.filterAllNote,
      },
    });
    expect(regCsv.startsWith(VAT_WORKPAPER_CSV_UTF8_BOM)).toBe(true);
    expect(regCsv).toContain(`"'=CMD|""/C calc""!A0"`);
    expect(regCsv).toContain(`"'\u200B+Công ty Đại Dương"`);
    expect(regCsv).toContain('9007199279740993.3');
    expect(regCsv).not.toContain(DOC_UUID_OUT_1);
    expect(regCsv).not.toContain(DOC_UUID_OUT_2);
    expect(regCsv).not.toContain(DOC_UUID_OUT_3);

    expect(sanitizeVatCsvFilename('..\\../CON\u202E.csv')).toBe('_con.csv');
    expect(vatIndicatorSummaryCsvFilename({ orgSlug: 'Acme VN', entityName: 'Công ty Đường Sắt', period: '2026-10' })).toBe(
      'acme-vn-cong-ty-duong-sat-01gtgt-2026-10-summary.csv',
    );
    expect(vatInvoiceRegisterCsvFilename({ orgSlug: 'acme-vn', entityName: 'Minh An', period: '2026-10', kind: 'input' })).toBe(
      'acme-vn-minh-an-vat-input-2026-10-workpaper.csv',
    );
  });

  it('defers URL.revokeObjectURL during downloadVatWorkpaperCsv and fails safely when DOM is absent', async () => {
    expect(downloadVatWorkpaperCsv('test.csv', 'a,b\r\n')).toBe(false);
    expect(VAT_WORKPAPER_CSV_REVOKE_DELAY_MS).toBeGreaterThanOrEqual(1000);

    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const origCreateElement = document.createElement.bind(document);
    const clicked: string[] = [];
    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; rel?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => clicked.push(`${node.download ?? ''}|${node.rel ?? ''}`);
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    URL.createObjectURL = vi.fn(() => 'blob:deferred-revoke');
    URL.revokeObjectURL = revokeSpy;
    try {
      expect(downloadVatWorkpaperCsv('../vat-01gtgt.csv', `${VAT_WORKPAPER_CSV_UTF8_BOM}a,b\r\n`)).toBe(true);
      expect(clicked).toEqual(['vat-01gtgt.csv|noopener noreferrer']);
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(VAT_WORKPAPER_CSV_REVOKE_DELAY_MS - 1);
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(revokeSpy).toHaveBeenCalledWith('blob:deferred-revoke');
    } finally {
      createSpy.mockRestore();
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      await dom.teardownScopedDom();
      vi.useRealTimers();
    }
  });
});

describe('VatPage tenant hardening, cross-entity [22]/[25] reset, register search/chips & CSV (#12879)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.queryCalls.length = 0;
    testState.apiFetchCalls.length = 0;
    testState.routeParams = { slug: 'acme-vn' };
    testState.routeSearch = { period: '2026-10' };
    testState.entityReady = true;
    testState.legalEntityId = ENTITY_A;
    testState.org = {
      slug: 'acme-vn',
      role: 'owner',
      taxCode: '0101234564',
      vatFilingPeriod: 'month',
    };
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('fails closed on org slug mismatch: blocks all VAT queries, renders mismatch alert, and disables exports', async () => {
    const body = installDomWithLocation(dom);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    testState.routeParams = { slug: 'acme-vn' };
    testState.org = { slug: 'other-tenant', role: 'owner', taxCode: '9999999999', vatFilingPeriod: 'month' };

    setActiveLocale('vi');
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <I18nProvider>
            <VatPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="vat-tenant-mismatch"]')).not.toBeNull();
    expect(testState.queryCalls.map((c) => c.path)).toEqual(['org.get']);
    expect(testState.apiFetchCalls).toEqual([]);
    const xlsxBtn = container.querySelector('[data-testid="vat-export-xlsx"]');
    expect(xlsxBtn?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="vat-export-summary-csv"]')).toBeNull();
  });

  it('resets [22] carriedEdit and [25] deduct synchronously on entity switch so Entity A values never leak into Entity B or XML export', async () => {
    const body = installDomWithLocation(dom);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const xmlDownloads: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => xmlDownloads.push(node.download ?? '');
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:xml-export');
    URL.revokeObjectURL = vi.fn();

    const mount = async (locale: 'vi' | 'en' = 'vi') => {
      setActiveLocale(locale);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <VatPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    try {
      await mount('vi');

      // 1. Entity A: edit [22] carry-forward to 9500000
      const carryInputA = container.querySelector('[data-testid="vat-carry-input"]')!;
      expect(carryInputA).not.toBeNull();
      await act(async () => {
        setControlValue(carryInputA, '9500000');
      });

      // Switch to Rules tab and pick deduct='all' for [25]
      const rulesTab = container.querySelector('[data-testid="vat-tab-rules"]')!;
      await act(async () => {
        clickNode(rulesTab);
      });
      const deductSelectA = container.querySelector('[data-testid="vat-xml-deduct-select"]')!;
      await act(async () => {
        setControlValue(deductSelectA, 'all');
      });

      // Export XML on Entity A -> carries carried=9500000 & deductInput=1 with zero export error
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-export-xml"]')!);
      });
      await flushAsync();
      expect(testState.apiFetchCalls.at(-1)).toContain('carried=9500000');
      expect(testState.apiFetchCalls.at(-1)).toContain('deductInput=1');
      expect(testState.apiFetchCalls.at(-1)).toContain(`legalEntityId=${ENTITY_A}`);
      expect(xmlDownloads).toHaveLength(1);
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // 2. Switch to Entity B -> [22] and [25] reset synchronously!
      testState.legalEntityId = ENTITY_B;
      await mount('vi');

      const deductSelectB = container.querySelector('[data-testid="vat-xml-deduct-select"]')!;
      expect(deductSelectB.value).toBe('none');

      // Switch back to Return tab -> Entity B's [22] shows Entity B's 1,200,000, NOT Entity A's 9,500,000
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-tab-return"]')!);
      });
      const carryInputB = container.querySelector('[data-testid="vat-carry-input"]')!;
      expect(carryInputB.value.replace(/[.,\s]/g, '')).toBe('1200000');

      // Export XML on Entity B -> carries Entity B's carried=1200000 and NO deductInput=1
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-export-xml"]')!);
      });
      await flushAsync();
      expect(testState.apiFetchCalls.at(-1)).toContain('carried=1200000');
      expect(testState.apiFetchCalls.at(-1)).not.toContain('deductInput=1');
      expect(testState.apiFetchCalls.at(-1)).toContain(`legalEntityId=${ENTITY_B}`);
      expect(xmlDownloads).toHaveLength(2);
      expect(container.querySelector('[role="alert"]')).toBeNull();

      // 3. Switch back to Entity A -> previous manual edits must NOT resurrect
      testState.legalEntityId = ENTITY_A;
      await mount('vi');
      const carryInputAAgain = container.querySelector('[data-testid="vat-carry-input"]')!;
      expect(carryInputAAgain.value.replace(/[.,\s]/g, '')).toBe('500000');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('supports Output & Input search, All/Warnings/Corrections chips, decimal.js subtotals, Reset, synchronous CSV export, and WCAG 2.5.3 in VI & EN', async () => {
    const body = installDomWithLocation(dom);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const downloadedFilenames: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => downloadedFilenames.push(node.download ?? '');
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:vat-csv';
    });
    URL.revokeObjectURL = vi.fn();

    const mount = async (locale: 'vi' | 'en') => {
      setActiveLocale(locale);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <VatPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    try {
      await mount('vi');

      // Initial Output register: 3 invoices, taxable 60.000.000, VAT 5.500.000
      expect(container.querySelector('[data-testid="vat-output-matching-summary"]')?.textContent).toContain('3 / 3');
      expect(container.querySelector('[data-testid="vat-output-subtotal-taxable"]')?.textContent).toMatch(/60[.,]000[.,]000/);
      expect(container.querySelector('[data-testid="vat-output-subtotal-vat"]')?.textContent).toMatch(/5[.,]500[.,]000/);

      // Filter Output register by Warnings chip -> only C26TAA-102 (25M taxable, 2.5M VAT)
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-filter-warnings"]')!);
      });
      expect(container.querySelector('[data-testid="vat-output-matching-summary"]')?.textContent).toContain('1 / 3');
      expect(container.querySelector('[data-testid="vat-output-subtotal-taxable"]')?.textContent).toMatch(/25[.,]000[.,]000/);
      expect(container.querySelector('[data-testid="vat-output-subtotal-vat"]')?.textContent).toMatch(/2[.,]500[.,]000/);

      // WCAG 2.5.3 Label-in-Name & >=44px target check in VI (while Reset button is visible!)
      const viLabeledButtons = findButtons(container).filter((b) => {
        const visible = collectVisibleText(b).replace(/\s+/g, ' ').trim();
        return visible.length > 0 && Boolean(b.getAttribute('aria-label'));
      });
      expect(viLabeledButtons.length).toBeGreaterThanOrEqual(8);
      for (const btn of viLabeledButtons) {
        const visible = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
        const aria = (btn.getAttribute('aria-label') ?? '').trim();
        expect(aria.startsWith(visible), `[vi] "${aria}" must start with "${visible}"`).toBe(true);
        expect(btn.getAttribute('class') ?? '').toContain('min-h-11');
      }

      // 1-click Reset filters restores all 3 invoices
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-reset-filters"]')!);
      });
      expect(container.querySelector('[data-testid="vat-output-matching-summary"]')?.textContent).toContain('3 / 3');

      // Filter by Corrections chip -> only C26TAB-103 (5M taxable, 500k VAT)
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-filter-corrections"]')!);
      });
      expect(container.querySelector('[data-testid="vat-output-subtotal-taxable"]')?.textContent).toMatch(/5[.,]000[.,]000/);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-reset-filters"]')!);
      });

      // Live search synchronous DOM read at Output CSV export click time (without dispatching React onChange)
      const outputSearch = container.querySelector('[data-testid="vat-output-search"]')!;
      fakeValueSetter.call(outputSearch, 'duong sat');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-export-csv"]')!);
      });
      expect(downloadedFilenames).toContain('acme-vn-cong-ty-tnhh-minh-an-vat-output-2026-10-workpaper.csv');
      const outputBytes = new Uint8Array(await createdBlobs.at(-1)!.arrayBuffer());
      expect(Array.from(outputBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const outputCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(outputBytes);
      expect(outputCsv).toContain('Công ty Đường Sắt Việt Nam');
      expect(outputCsv).not.toContain('Công ty CP Đại Dương');
      expect(outputCsv).not.toContain(DOC_UUID_OUT_1);
      expect(container.querySelector('[data-testid="vat-output-csv-status"]')?.getAttribute('aria-live')).toBe('polite');

      // Export 01/GTGT indicator summary CSV
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-export-summary-csv"]')!);
      });
      expect(downloadedFilenames).toContain('acme-vn-cong-ty-tnhh-minh-an-01gtgt-2026-10-summary.csv');
      const summaryBytes = new Uint8Array(await createdBlobs.at(-1)!.arrayBuffer());
      expect(Array.from(summaryBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const summaryCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(summaryBytes);
      expect(summaryCsv).toContain('"[35]"');
      expect(summaryCsv).not.toContain(ENTITY_A);
      expect(container.querySelector('[data-testid="vat-summary-csv-status"]')?.getAttribute('aria-live')).toBe('polite');

      // Input VAT register diacritic-insensitive search + no-match reset
      const inputSearch = container.querySelector('[data-testid="vat-input-search"]')!;
      await act(async () => {
        setControlValue(inputSearch, 'dien luc');
      });
      expect(container.querySelector('[data-testid="vat-input-matching-summary"]')?.textContent).toContain('1 / 2');
      expect(container.querySelector('[data-testid="vat-input-subtotal-vat"]')?.textContent).toMatch(/1[.,]800[.,]000/);

      await act(async () => {
        setControlValue(inputSearch, 'khong-ton-tai-xyz');
      });
      expect(container.querySelector('[data-testid="vat-input-no-matches"]')).not.toBeNull();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-input-empty-reset"]')!);
      });
      expect(container.querySelector('[data-testid="vat-input-matching-summary"]')?.textContent).toContain('2 / 2');

      // Switch to EN and verify WCAG 2.5.3 Label-in-Name & >=44px targets in EN as well
      await mount('en');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="vat-output-filter-warnings"]')!);
      });
      const enLabeledButtons = findButtons(container).filter((b) => {
        const visible = collectVisibleText(b).replace(/\s+/g, ' ').trim();
        return visible.length > 0 && Boolean(b.getAttribute('aria-label'));
      });
      expect(enLabeledButtons.length).toBeGreaterThanOrEqual(8);
      for (const btn of enLabeledButtons) {
        const visible = collectVisibleText(btn).replace(/\s+/g, ' ').trim();
        const aria = (btn.getAttribute('aria-label') ?? '').trim();
        expect(aria.startsWith(visible), `[en] "${aria}" must start with "${visible}"`).toBe(true);
        expect(btn.getAttribute('class') ?? '').toContain('min-h-11');
      }
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});

describe('VAT i18n parity, backward compatibility, and guardrails (#12879)', () => {
  it('maintains 1:1 EN/VI i18n keys under vat.* with zero em dashes and zero DOS/An Nhan branding', () => {
    const enKeys = collectNestedKeys(en.vat as unknown as Record<string, unknown>);
    const viKeys = collectNestedKeys(viMessages.vat as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);

    const csvLibSrc = readFileSync(new URL('../src/lib/vat-workpaper-csv.ts', import.meta.url), 'utf8');
    expect(csvLibSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(csvLibSrc).not.toContain('\u2014');

    const vatRouteSrc = readFileSync(new URL('../src/routes/vat.tsx', import.meta.url), 'utf8');
    expect(vatRouteSrc).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
    expect(vatRouteSrc).not.toMatch(/An\s+Nhân|DOS\./i);
  });

  it('preserves 7-column InvoiceTable DataTable markup for backward compatibility with existing VAT tests', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <InvoiceTable
          invoices={[
            {
              id: DOC_UUID_OUT_1,
              issueDate: '2026-10-05',
              series: 'C26TAA',
              number: '123',
              partyName: 'Công ty An Phát',
              partyTaxCode: '0101234564',
              rates: [{ rate: '10', taxable: '12500000', vat: '1250000' }],
              warnings: [],
            },
          ]}
          partyLabel="Người bán"
        />
      </IntlProvider>,
    );
    const heads = [...html.matchAll(/<th\b[^>]*>/g)];
    const cells = [...html.matchAll(/<td\b[^>]*>/g)];
    expect(heads).toHaveLength(7);
    expect(cells).toHaveLength(7);
  });
});
