// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted UI tests for Wave 24-5 (#12880):
// - Fail-closed orgMatchesSlug gating across periodQuery, suggestQuery, exports, and mutations/actions
// - Complete [slug, period, entity.legalEntityId] state reset (draft form, actionNotice, createdProposal,
//   voidTarget, postTarget, selectedFile, computedSha256, gntParsed, uploadedPrefill, search, status
//   filter, sort, and CSV status)
// - Vietnamese-diacritic-insensitive live search, All/Draft/Posted/Void status filter chips with counts,
//   deterministic decimal.js exposure/date sort, exact decimal.js filtered tax subtotals
// - Formula-safe UTF-8 BOM RFC 4180 CRLF 01/NTNN audit workpaper CSV export with zero raw UUIDs,
//   sanitized filename, synchronous live-search read on click, and deferred URL.revokeObjectURL cleanup
// - WCAG 2.5.3 Label-in-Name in EN & VI, >=44px mobile touch targets, polite aria-live, AI-off parity,
//   zero coworker chat controls, zero DOS/An Nhan branding, and 1:1 EN/VI i18n parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type FctAssessmentViewContract,
  type FctPeriodReportContract,
  type FctSuggestResult,
  type TaxFilingReceiptParseOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import { defaultFctPeriod, formatFctPeriodKey } from '../src/lib/fct.ts';
import {
  FCT_SORT_ORDERS,
  FCT_STATUS_FILTERS,
  FCT_WORKPAPER_CSV_REVOKE_DELAY_MS,
  FCT_WORKPAPER_CSV_UTF8_BOM,
  buildFctWorkpaperCsv,
  computeFctFilteredSubtotals,
  countFctAssessmentsByStatus,
  downloadFctWorkpaperCsv,
  escapeFctCsvCell,
  fctWorkpaperCsvFilename,
  filterFctAssessments,
  formatFctCsvMoneyCell,
  formatFctInvoiceRef,
  neutralizeFctCsvFormula,
  normalizeFctSearchText,
  parseFctDecimal,
  sanitizeFctWorkpaperCsvFilename,
  selectFctAssessments,
  sortFctAssessments,
  type FctWorkpaperCsvLabels,
} from '../src/lib/fct-workpaper-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195f000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195f000-0000-7000-8000-0000000000b2';
const DOC_1 = '0195f000-0000-7000-8000-000000000101';
const ROW_DRAFT_ID = '0195f000-0000-7000-8000-000000000201';
const ROW_POSTED_ID = '0195f000-0000-7000-8000-000000000202';
const ROW_VOIDED_ID = '0195f000-0000-7000-8000-000000000203';
const PARTY_1_ID = '0195f000-0000-7000-8000-000000000301';
const PARTY_2_ID = '0195f000-0000-7000-8000-000000000302';
const PARTY_3_ID = '0195f000-0000-7000-8000-000000000303';
const USER_1_ID = '0195f000-0000-7000-8000-000000000401';
const JOURNAL_1_ID = '0195f000-0000-7000-8000-000000000501';
const FILE_1_ID = '0195f000-0000-7000-8000-000000000601';
const PROPOSAL_1_ID = '0195f000-0000-7000-8000-000000000701';
const SHA_HEX = 'b'.repeat(64);

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme',
  legalEntityId: '0195f000-0000-7000-8000-0000000000a1' as string | undefined,
  org: { slug: 'acme', role: 'owner' } as { slug?: string; role?: string } | null,
  orgError: null as Error | null,
  report: null as FctPeriodReportContract | null,
  suggest: null as FctSuggestResult | null,
  gntParseResult: null as TaxFilingReceiptParseOut | null,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  upsertCalls: [] as Array<Record<string, unknown>>,
  voidCalls: [] as Array<Record<string, unknown>>,
  proposalCalls: [] as Array<Record<string, unknown>>,
  apiFetchCalls: [] as string[],
}));

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => ({ pathname: `/${state.slug}/accounting/fct`, searchStr: '', hash: '' }),
  useParams: () => ({ slug: state.slug }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({
    to,
    params,
    children,
    className,
    'data-testid': testId,
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    className?: string;
    'data-testid'?: string;
  }) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} className={className} data-testid={testId}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: state.legalEntityId }),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirm,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description: string;
    confirm: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="dialog" data-testid="mock-confirm-dialog" data-title={title}>
        <p>{title}</p>
        <p>{description}</p>
        <button type="button" data-testid="mock-confirm-accept" onClick={onConfirm}>
          {confirm}
        </button>
        <button type="button" data-testid="mock-confirm-cancel" onClick={() => onOpenChange(false)}>
          Cancel
        </button>
      </div>
    ) : null,
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value ? h('div', { role: 'tabpanel', ...rest }, children) : null;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: unknown } = {}) => {
            const key = path.join('.');
            return {
              queryKey: opts.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                state.queryCalls.push({ path: key, input: opts.input });
                if (key === 'org.get') {
                  if (state.orgError) throw state.orgError;
                  return state.org;
                }
                if (key === 'financeTax.fctPeriod') return state.report;
                if (key === 'financeTax.fctSuggest') return state.suggest;
                return null;
              },
              retryOnMount: false,
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: Record<string, unknown>) => {
              if (path.join('.') === 'inbox.request') {
                state.proposalCalls.push(input);
                return { proposalId: PROPOSAL_1_ID };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      inbox: {
        request: async (input: Record<string, unknown>) => {
          state.proposalCalls.push(input);
          return { proposalId: PROPOSAL_1_ID };
        },
      },
      financeTax: {
        fctUpsert: async (input: Record<string, unknown>) => {
          state.upsertCalls.push(input);
          return { id: ROW_DRAFT_ID };
        },
        fctVoid: async (input: Record<string, unknown>) => {
          state.voidCalls.push(input);
          return { id: String(input.id ?? ''), status: 'voided' };
        },
      },
      financeMonthEnd: {
        taxFilingReceipts: {
          parse: async () => {
            if (!state.gntParseResult) throw new Error('no gnt mock');
            return state.gntParseResult;
          },
          record: async () => ({
            receiptId: '0195f000-0000-7000-8000-000000000901',
          }),
          download: async () => ({
            fileName: 'receipt.pdf',
            contentType: 'application/pdf',
            contentBase64: btoa('%PDF-1.4'),
          }),
        },
      },
    },
    queryClient: state.qc,
    apiFetch: async (url: string) => {
      state.apiFetchCalls.push(url);
      return new Response('ok');
    },
    getCurrentOrg: () => state.slug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadFiles: async (files: File[]) => ({
      files: files.map(() => ({ fileId: FILE_1_ID, duplicate: false })),
    }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FctPage } = await import('../src/routes/fct.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  const option = node.options.find((opt) => opt.value === nextValue);
  if (!option) throw new Error(`Option not found: ${nextValue}`);
  option.selected = true;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode | null): void {
  node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function stubDownloadAnchorClick(capturedDownloads: string[]): () => void {
  const doc = globalThis.document as unknown as {
    createElement: (tag: string) => FakeDomNode & { click?: () => void; download?: string };
  };
  const origCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const el = origCreateElement(tag);
    if (tag.toLowerCase() === 'a') {
      el.click = () => {
        capturedDownloads.push(el.download ?? '');
      };
    }
    return el;
  };
  return () => {
    doc.createElement = origCreateElement;
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 50): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await flushAsync();
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeAssessment(
  overrides: Partial<FctAssessmentViewContract> = {},
): FctAssessmentViewContract {
  return {
    id: ROW_DRAFT_ID,
    legalEntityId: ENTITY_A,
    period: '2026-06',
    purchaseDocumentId: DOC_1,
    invoiceSeries: 'META',
    invoiceNumber: 'AD-100',
    invoiceDate: '2026-06-05',
    partyId: PARTY_1_ID,
    partyName: 'Meta Platforms Ireland Ltd',
    partyTaxCode: null,
    contractMode: 'net',
    serviceCategory: 'services_saas',
    currency: 'USD',
    foreignAmount: '1000.00',
    exchangeRate: '25000',
    baseVnd: '25000000',
    citRate: '0.05',
    vatRate: '0.05',
    citTaxableVnd: '26315789',
    citAmountVnd: '1315789',
    vatTaxableVnd: '27700831',
    vatAmountVnd: '1385042',
    totalTaxVnd: '2700831',
    deductibleVat: true,
    status: 'draft',
    journalEntryId: null,
    createdBy: USER_1_ID,
    createdAt: '2026-06-05T10:00:00.000Z',
    updatedAt: '2026-06-05T10:00:00.000Z',
    ...overrides,
  };
}

function makeReport(assessments: FctAssessmentViewContract[]): FctPeriodReportContract {
  const counts = countFctAssessmentsByStatus(assessments);
  const sub = computeFctFilteredSubtotals({
    visibleAssessments: assessments,
    totalCount: assessments.length,
    statusFilter: 'all',
  });
  return {
    legalEntityId: ENTITY_A,
    period: { period: '2026-06', kind: 'month', from: '2026-06-01', to: '2026-06-30' },
    assessments,
    totals: {
      count: counts.draft + counts.posted,
      draftCount: counts.draft,
      postedCount: counts.posted,
      voidedCount: counts.voided,
      baseVnd: sub.baseVnd,
      citAmountVnd: sub.citAmountVnd,
      vatAmountVnd: sub.vatAmountVnd,
      totalTaxVnd: sub.totalTaxVnd,
    },
    filingLifecycle: 'not_filed',
    receipt: null,
    candidates: [
      {
        documentId: DOC_1,
        partyId: PARTY_1_ID,
        partyName: 'Amazon Web Services Singapore',
        partyTaxCode: null,
        invoiceSeries: 'AWS',
        invoiceNumber: 'INV-88',
        invoiceDate: '2026-06-12',
        currency: 'USD',
        foreignTotal: '500.00',
        exchangeRate: '25000',
        totalVnd: '12500000',
      },
    ],
  };
}

const SAMPLE_ASSESSMENTS: FctAssessmentViewContract[] = [
  makeAssessment({
    id: ROW_DRAFT_ID,
    invoiceSeries: 'META',
    invoiceNumber: 'AD-100',
    invoiceDate: '2026-06-05',
    partyId: PARTY_1_ID,
    partyName: 'Meta Platforms Ireland Ltd',
    contractMode: 'net',
    serviceCategory: 'services_saas',
    baseVnd: '25000000',
    vatRate: '0.05',
    citRate: '0.05',
    vatAmountVnd: '1385042',
    citAmountVnd: '1315789',
    totalTaxVnd: '2700831',
    status: 'draft',
  }),
  makeAssessment({
    id: ROW_POSTED_ID,
    invoiceSeries: 'LIC',
    invoiceNumber: 'SW-200',
    invoiceDate: '2026-06-18',
    partyId: PARTY_2_ID,
    partyName: 'Công ty Phần mềm Quốc tế Đan Mạch',
    contractMode: 'gross',
    serviceCategory: 'software_royalty',
    baseVnd: '60000000',
    vatRate: '0',
    citRate: '0.10',
    vatAmountVnd: '0',
    citAmountVnd: '6000000',
    totalTaxVnd: '6000000',
    status: 'posted',
    journalEntryId: JOURNAL_1_ID,
  }),
  makeAssessment({
    id: ROW_VOIDED_ID,
    invoiceSeries: 'TRN',
    invoiceNumber: 'VT-300',
    invoiceDate: '2026-06-10',
    partyId: PARTY_3_ID,
    partyName: 'Global Freight Singapore Pte Ltd',
    contractMode: 'gross',
    serviceCategory: 'international_transport',
    baseVnd: '100000000',
    vatRate: '0',
    citRate: '0.02',
    vatAmountVnd: '0',
    citAmountVnd: '2000000',
    totalTaxVnd: '2000000',
    status: 'voided',
  }),
];

const EN_CSV_LABELS: FctWorkpaperCsvLabels = {
  headers: en.fct.workpaperCsv.headers,
  unnamedContractor: en.fct.table.unnamedContractor,
  categoryLabel: (cat) => en.fct.categories[cat],
  statusLabel: (st) => en.fct.statuses[st],
  summaryRowLabel: (sub) =>
    sub.voidedOnly
      ? `Voided subtotal (${sub.includedCount} voided)`
      : sub.excludedVoidedCount > 0
        ? `Filtered payable subtotal (${sub.includedCount} active, ${sub.excludedVoidedCount} voided excluded)`
        : `Filtered subtotal (${sub.includedCount} assessments)`,
};

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flattenKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

describe('FCT 01/NTNN workpaper CSV, search, filter, sort & subtotals pure helpers (#12880)', () => {
  it('supports Vietnamese-diacritic-insensitive search across contractor, invoice, and category plus status counts', () => {
    expect(FCT_STATUS_FILTERS).toEqual(['all', 'draft', 'posted', 'voided']);
    expect(FCT_SORT_ORDERS).toEqual(['highestTotalFct', 'highestBaseVnd', 'invoiceDate']);
    expect(normalizeFctSearchText('  Công ty Phần mềm Đan Mạch  ')).toBe('cong ty phan mem dan mach');
    expect(formatFctInvoiceRef({ invoiceSeries: 'META', invoiceNumber: 'AD-100' })).toBe('META-AD-100');
    expect(formatFctInvoiceRef({ invoiceSeries: null, invoiceNumber: 'AD-100' })).toBe('AD-100');
    expect(formatFctInvoiceRef({ invoiceSeries: null, invoiceNumber: null })).toBe('');

    const counts = countFctAssessmentsByStatus(SAMPLE_ASSESSMENTS);
    expect(counts).toEqual({ all: 3, draft: 1, posted: 1, voided: 1 });

    // Diacritic-insensitive Vietnamese contractor search (đ -> d)
    const byContractor = filterFctAssessments(SAMPLE_ASSESSMENTS, {
      status: 'all',
      query: 'phan mem dan mach',
      categoryLabel: (c) => viMessages.fct.categories[c],
    });
    expect(byContractor.map((r) => r.id)).toEqual([ROW_POSTED_ID]);

    // Invoice number search
    const byInvoice = filterFctAssessments(SAMPLE_ASSESSMENTS, {
      status: 'all',
      query: 'meta-ad-100',
    });
    expect(byInvoice.map((r) => r.id)).toEqual([ROW_DRAFT_ID]);

    // Vietnamese category label without diacritics
    const byCategoryVi = filterFctAssessments(SAMPLE_ASSESSMENTS, {
      status: 'all',
      query: 'van tai quoc te',
      categoryLabel: (c) => viMessages.fct.categories[c],
    });
    expect(byCategoryVi.map((r) => r.id)).toEqual([ROW_VOIDED_ID]);

    // Status filter + query combined
    const draftOnly = filterFctAssessments(SAMPLE_ASSESSMENTS, {
      status: 'draft',
      query: 'saas',
      categoryLabel: (c) => en.fct.categories[c],
    });
    expect(draftOnly.map((r) => r.id)).toEqual([ROW_DRAFT_ID]);
  });

  it('sorts deterministically via decimal.js beyond Number.MAX_SAFE_INTEGER and computes exact subtotals', () => {
    expect(parseFctDecimal('9007199254740993')?.toFixed()).toBe('9007199254740993');
    expect(parseFctDecimal('=1+1')).toBeNull();

    const byTotalFct = sortFctAssessments(SAMPLE_ASSESSMENTS, 'highestTotalFct');
    expect(byTotalFct.map((r) => r.id)).toEqual([ROW_POSTED_ID, ROW_DRAFT_ID, ROW_VOIDED_ID]);

    const byBaseVnd = sortFctAssessments(SAMPLE_ASSESSMENTS, 'highestBaseVnd');
    expect(byBaseVnd.map((r) => r.id)).toEqual([ROW_VOIDED_ID, ROW_POSTED_ID, ROW_DRAFT_ID]);

    const byDate = sortFctAssessments(SAMPLE_ASSESSMENTS, 'invoiceDate');
    expect(byDate.map((r) => r.id)).toEqual([ROW_POSTED_ID, ROW_VOIDED_ID, ROW_DRAFT_ID]);

    // Beyond IEEE 754 safe integer precision
    const bigRows = [
      makeAssessment({ id: 'a', totalTaxVnd: '9007199254740992', baseVnd: '100' }),
      makeAssessment({ id: 'b', totalTaxVnd: '9007199254740993', baseVnd: '100' }),
    ];
    expect(selectFctAssessments(bigRows, { status: 'all', sortOrder: 'highestTotalFct' }).map((r) => r.id)).toEqual([
      'b',
      'a',
    ]);

    // Payable subtotals exclude voided rows under 'all' so totals tie to Form 01/NTNN
    const subAll = computeFctFilteredSubtotals({
      visibleAssessments: SAMPLE_ASSESSMENTS,
      totalCount: SAMPLE_ASSESSMENTS.length,
      statusFilter: 'all',
    });
    expect(subAll).toEqual({
      filteredCount: 3,
      totalCount: 3,
      includedCount: 2,
      excludedVoidedCount: 1,
      voidedOnly: false,
      baseVnd: '85000000',
      vatAmountVnd: '1385042',
      citAmountVnd: '7315789',
      totalTaxVnd: '8700831',
    });

    // Isolating 'voided' sums the voided rows with voidedOnly: true
    const voidedOnly = SAMPLE_ASSESSMENTS.filter((r) => r.status === 'voided');
    const subVoided = computeFctFilteredSubtotals({
      visibleAssessments: voidedOnly,
      totalCount: SAMPLE_ASSESSMENTS.length,
      statusFilter: 'voided',
    });
    expect(subVoided).toEqual({
      filteredCount: 1,
      totalCount: 3,
      includedCount: 1,
      excludedVoidedCount: 0,
      voidedOnly: true,
      baseVnd: '100000000',
      vatAmountVnd: '0',
      citAmountVnd: '2000000',
      totalTaxVnd: '2000000',
    });
  });

  it('neutralizes formula injection (including leading whitespace and invisible Unicode), builds UTF-8 BOM RFC 4180 CRLF CSV with zero UUIDs, and sanitizes filenames', () => {
    for (const payload of [
      '=SUM(A1:A2)',
      '+CMD("calc")',
      '-1+1',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("http://evil")',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u034F@SUM(1)',
      '\u3164-2',
      '\u{E0001}=1+1',
    ]) {
      expect(neutralizeFctCsvFormula(payload).startsWith("'")).toBe(true);
    }
    expect(escapeFctCsvCell('Acme "Quote", LLC')).toBe('"Acme ""Quote"", LLC"');
    expect(formatFctCsvMoneyCell('25000000')).toBe('25000000');
    expect(formatFctCsvMoneyCell('=1+1')).toBe('"\'=1+1"');

    const maliciousRows = [
      makeAssessment({
        id: ROW_DRAFT_ID,
        partyName: '\u200B=CMD|"/C calc"!A0',
        invoiceSeries: '+INV',
        invoiceNumber: '001',
      }),
      SAMPLE_ASSESSMENTS[1]!,
    ];
    const subtotals = computeFctFilteredSubtotals({
      visibleAssessments: maliciousRows,
      totalCount: maliciousRows.length,
      statusFilter: 'all',
    });
    const csv = buildFctWorkpaperCsv({
      assessments: maliciousRows,
      subtotals,
      labels: EN_CSV_LABELS,
    });

    expect(csv.startsWith(FCT_WORKPAPER_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1, -2).split('\r\n');
    expect(lines).toHaveLength(4); // header + 2 rows + summary row
    expect(lines[1]).toContain('"\'\u200B=CMD|""/C calc""!A0"');
    expect(lines[1]).toContain('"\'+INV-001"');
    expect(lines[3]).toContain('85000000,1385042,7315789,8700831');

    // Zero raw UUIDs anywhere in the exported CSV
    for (const uuid of [ROW_DRAFT_ID, ROW_POSTED_ID, ENTITY_A, DOC_1, PARTY_1_ID, PARTY_2_ID, USER_1_ID, JOURNAL_1_ID]) {
      expect(csv).not.toContain(uuid);
    }

    // Sanitized filenames strip traversal and invisible characters
    expect(sanitizeFctWorkpaperCsvFilename('../../evil\u200B<file>?.csv')).toBe('evil-file.csv');
    expect(
      fctWorkpaperCsvFilename({
        orgSlug: 'Công Ty ../ Acme',
        period: '2026-06',
        status: 'draft',
        filtered: true,
      }),
    ).toBe('cong-ty-acme-fct-01ntnn-workpaper-2026-06-draft-filtered.csv');
  });

  it('downloads CSV via Blob with deferred URL.revokeObjectURL cleanup', async () => {
    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];
    const capturedDownloads: string[] = [];
    const restoreAnchor = stubDownloadAnchorClick(capturedDownloads);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:fct-test-url';
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const ok = downloadFctWorkpaperCsv('acme/../01ntnn.csv', `${FCT_WORKPAPER_CSV_UTF8_BOM}"a"\r\n`);
      expect(ok).toBe(true);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]?.type).toBe('text/csv;charset=utf-8');
      expect(capturedDownloads).toEqual(['acme-01ntnn.csv']);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(FCT_WORKPAPER_CSV_REVOKE_DELAY_MS);
      expect(revokedUrls).toEqual(['blob:fct-test-url']);
    } finally {
      restoreAnchor();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
      await dom.teardownScopedDom();
    }
  });
});

describe('FctPage tenant hardening, full scope reset, filters, CSV sync, and Visual UX Gate (#12880)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot> | null = null;
  let prevLocale: 'vi' | 'en' = 'vi';
  let hadLocation = false;
  let prevLocation: unknown;

  beforeEach(() => {
    prevLocale = activeLocale();
    hadLocation = 'location' in globalThis;
    prevLocation = (globalThis as Record<string, unknown>).location;
    (globalThis as Record<string, unknown>).location = {
      href: 'http://localhost/acme/accounting/fct',
      pathname: '/acme/accounting/fct',
      search: '',
      hash: '',
    };

    state.qc.clear();
    state.slug = 'acme';
    state.legalEntityId = ENTITY_A;
    state.org = { slug: 'acme', role: 'owner' };
    state.orgError = null;
    state.report = makeReport(SAMPLE_ASSESSMENTS);
    state.suggest = {
      ai: 'off',
      fallback: true,
      suggestions: [],
    };
    state.gntParseResult = {
      legalEntityId: ENTITY_A,
      fileId: FILE_1_ID,
      fileSha256: SHA_HEX,
      fileName: 'gnt-fct-2026-06.xml',
      contentType: 'application/xml',
      parsed: {
        recognized: true,
        sourceFormat: 'xml',
        receiptNumber: 'GNT-FCT-2026-888',
        paymentDate: '2026-06-25',
        amount: '8700831',
        currency: 'VND',
        taxpayerTaxCode: '0100000001',
        taxpayerName: 'Acme VN Co., Ltd',
        treasuryName: 'KBNN Ha Noi',
        bankName: 'Vietcombank',
        subcode: '1701',
        taxType: 'vat',
        taxTypeLabel: 'Thuế nhà thầu nước ngoài',
        suggestedReturnKind: 'fct_01_ntnn',
        taxPeriod: '2026-06',
        items: [],
        confidence: 'high',
        warnings: [],
      },
    };
    state.queryCalls = [];
    state.upsertCalls = [];
    state.voidCalls = [];
    state.proposalCalls = [];
    state.apiFetchCalls = [];

    dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    await dom.teardownScopedDom();
    setActiveLocale(prevLocale);
    if (hadLocation) (globalThis as Record<string, unknown>).location = prevLocation;
    else delete (globalThis as Record<string, unknown>).location;
  });

  const renderPage = async (locale: 'en' | 'vi' = 'en') => {
    setActiveLocale(locale);
    if (!root) root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <FctPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
  };

  it('fails closed on orgMatchesSlug mismatch and shows LoadError recovery when org.get errors', async () => {
    const initPeriod = defaultFctPeriod(vietnamToday());
    const currentPeriod = formatFctPeriodKey(
      initPeriod.kind,
      initPeriod.year,
      initPeriod.month,
      initPeriod.quarter,
    );
    state.slug = 'acme';
    state.org = { slug: 'other-tenant', role: 'owner' };
    // Pre-seed stale cached report under exact queryKey from another tenant to prove fail-closed rendering never leaks it
    state.qc.setQueryData(
      ['financeTax', 'fctPeriod', { period: currentPeriod, legalEntityId: ENTITY_A }],
      state.report,
    );

    await renderPage('en');
    await act(async () => {
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="fct-kpis"]')).toBeNull();
    expect(container.querySelector('[data-testid="fct-stat-strip-skeleton"]')).not.toBeNull();
    expect(state.queryCalls.filter((c) => c.path === 'financeTax.fctPeriod')).toHaveLength(0);
    expect(state.queryCalls.filter((c) => c.path === 'financeTax.fctSuggest')).toHaveLength(0);
    expect(container.querySelector('[data-testid="fct-export-xlsx"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="fct-export-xml"]')?.disabled).toBe(true);

    // Org query failure surfaces LoadError instead of endless skeleton
    state.qc.clear();
    state.org = null;
    state.orgError = new Error('org_load_failed');
    await renderPage('en');
    await waitUntil(
      () => container.querySelector('[data-testid="load-error"]') !== null,
      'org LoadError to render',
    );
    expect(container.textContent).toContain('org_load_failed');
    expect(container.querySelector('[data-testid="fct-stat-strip-skeleton"]')).toBeNull();
  });

  it('supports live search, status chips, exposure/date sort, decimal.js subtotals, and synchronous CSV export with UTF-8 BOM', async () => {
    const capturedBlobs: Blob[] = [];
    const capturedDownloads: string[] = [];
    const restoreAnchor = stubDownloadAnchorClick(capturedDownloads);
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return 'blob:fct-mounted-csv';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await renderPage('en');
      await waitUntil(
        () => container.querySelector('[data-testid="fct-assessments-toolbar"]') !== null,
        'FCT assessments toolbar to render',
      );

      // Status filter chips show exact counts
      expect(container.querySelector('[data-testid="fct-status-filter-all"]')?.textContent).toBe('All (3)');
      expect(container.querySelector('[data-testid="fct-status-filter-draft"]')?.textContent).toBe('Draft (1)');
      expect(container.querySelector('[data-testid="fct-status-filter-posted"]')?.textContent).toBe('Posted (1)');
      expect(container.querySelector('[data-testid="fct-status-filter-voided"]')?.textContent).toBe('Void (1)');

      // Default sort (highestTotalFct): Posted (6M) -> Draft (2.7M) -> Voided (2M)
      const rowIds = () =>
        container
          .querySelectorAll('tr')
          .map((n) => n.getAttribute('data-testid'))
          .filter((id): id is string => typeof id === 'string' && id.startsWith('fct-row-'))
          .map((id) => id.replace('fct-row-', ''));
      expect(rowIds()).toEqual([ROW_POSTED_ID, ROW_DRAFT_ID, ROW_VOIDED_ID]);

      // Exact decimal.js subtotals exclude voided row under All (85,000,000 base / 8,700,831 total FCT)
      expect(container.querySelector('[data-testid="fct-subtotal-base"]')?.textContent).toContain('85,000,000');
      expect(container.querySelector('[data-testid="fct-subtotal-vat"]')?.textContent).toContain('1,385,042');
      expect(container.querySelector('[data-testid="fct-subtotal-cit"]')?.textContent).toContain('7,315,789');
      expect(container.querySelector('[data-testid="fct-subtotal-total"]')?.textContent).toContain('8,700,831');

      // Switch sort to highestBaseVnd: Voided (100M) -> Posted (60M) -> Draft (25M)
      const sortSelect = container.querySelector('[data-testid="fct-sort-select"]')!;
      await act(async () => {
        setSelectValue(sortSelect, 'highestBaseVnd');
      });
      expect(rowIds()).toEqual([ROW_VOIDED_ID, ROW_POSTED_ID, ROW_DRAFT_ID]);

      // Click Draft status filter chip
      await act(async () => {
        clickNode(container.querySelector('[data-testid="fct-status-filter-draft"]'));
      });
      expect(rowIds()).toEqual([ROW_DRAFT_ID]);
      expect(container.querySelector('[data-testid="fct-subtotal-total"]')?.textContent).toContain('2,700,831');

      // Back to All, then verify synchronous live-query CSV read on click
      await act(async () => {
        clickNode(container.querySelector('[data-testid="fct-status-filter-all"]'));
      });
      expect(rowIds()).toEqual([ROW_VOIDED_ID, ROW_POSTED_ID, ROW_DRAFT_ID]);

      const searchInput = container.querySelector('[data-testid="fct-search-input"]')!;
      // Mutate DOM input value directly right before clicking export (without React re-render)
      valueSetter.call(searchInput, 'dan mach');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="fct-export-workpaper-csv"]'));
      });
      expect(capturedBlobs).toHaveLength(1);
      expect(capturedDownloads[0]).toMatch(/^acme-fct-01ntnn-workpaper-.*-filtered\.csv$/);
      const bytes = await capturedBlobs[0]!.arrayBuffer();
      const decoded = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      expect(decoded.startsWith(FCT_WORKPAPER_CSV_UTF8_BOM)).toBe(true);
      expect(decoded).toContain('Công ty Phần mềm Quốc tế Đan Mạch');
      expect(decoded).not.toContain('Meta Platforms Ireland Ltd');
      expect(decoded).not.toContain(ROW_POSTED_ID);
      expect(container.querySelector('[data-testid="fct-filter-live-status"]')?.textContent).toContain(
        'Exported 1 rows',
      );
      // Controlled search state stays synced with the synchronous live query read on click
      expect(container.querySelector('[data-testid="fct-search-input"]')?.value).toBe('dan mach');

      // Live search with zero matches renders filtered empty card with reset button
      await act(async () => {
        setInputValue(searchInput, 'non-existent-contractor-xyz');
      });
      expect(container.querySelector('[data-testid="fct-filtered-empty"]')).not.toBeNull();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="fct-filtered-empty-reset"]'));
      });
      expect(rowIds()).toEqual([ROW_POSTED_ID, ROW_DRAFT_ID, ROW_VOIDED_ID]);
    } finally {
      restoreAnchor();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('resets dialogs, draft form, GNT upload state, actionNotice, createdProposal, and filters across [slug, period, entity.legalEntityId]', async () => {
    await renderPage('en');
    await waitUntil(
      () => container.querySelector('[data-testid="fct-assessments-toolbar"]') !== null,
      'FCT page ready',
    );

    // Dirty assessments tab state: search, status filter, sort, form open, Void dialog open
    const searchInput = container.querySelector('[data-testid="fct-search-input"]')!;
    await act(async () => {
      setInputValue(searchInput, 'meta');
      clickNode(container.querySelector('[data-testid="fct-status-filter-draft"]'));
      clickNode(container.querySelector('[data-testid="fct-toggle-form"]'));
      clickNode(container.querySelector(`[data-testid="fct-void-${ROW_DRAFT_ID}"]`));
    });
    expect(container.querySelector('[data-testid="fct-draft-form-card"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).not.toBeNull();

    // Confirm Void -> sets actionNotice
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
    });
    await waitUntil(
      () => container.textContent.includes(en.fct.messages.voided),
      'actionNotice after void',
    );

    // Open R3 Post dialog and submit -> sets createdProposal
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="fct-post-${ROW_DRAFT_ID}"]`));
    });
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-accept"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="fct-proposal-created"]') !== null,
      'createdProposal banner to appear',
    );

    // Re-open Void dialog and switch to Filing tab to dirty GNT upload state
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="fct-void-${ROW_DRAFT_ID}"]`));
      clickNode(container.querySelector('[data-testid="fct-tab-filing"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="fct-gnt-prefill-file-input"]') !== null,
      'GNT prefill input to render',
    );
    const gntInput = container.querySelector('[data-testid="fct-gnt-prefill-file-input"]')!;
    (gntInput as unknown as { files: File[] }).files = [
      new File(['<gnt>01ntnn</gnt>'], 'gnt-fct-2026-06.xml', { type: 'application/xml' }),
    ];
    await act(async () => {
      gntInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="fct-gnt-prefill-summary"]') !== null,
      'GNT prefill summary to render',
    );
    expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe('GNT-FCT-2026-888');

    // Switch entity.legalEntityId -> EVERY scope-bound state resets cleanly
    state.legalEntityId = ENTITY_B;
    await renderPage('en');
    await waitUntil(
      () => container.querySelector('[data-testid="fct-receipt-number"]') !== null,
      'FCT filing tab after entity switch',
    );
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="fct-proposal-created"]')).toBeNull();
    expect(container.textContent).not.toContain(en.fct.messages.voided);
    expect(container.querySelector('[data-testid="fct-gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe('');

    // Return to Assessments tab and verify search, filter, form all reset
    await act(async () => {
      clickNode(container.querySelector('[data-testid="fct-tab-assessments"]'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="fct-search-input"]') !== null,
      'FCT search input after switching back to assessments tab',
    );
    expect(container.querySelector('[data-testid="fct-draft-form-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="fct-search-input"]')?.value).toBe('');
    expect(
      container.querySelector('[data-testid="fct-status-filter-all"]')?.getAttribute('aria-pressed'),
    ).toBe('true');

    // Dirty search + Post dialog, then switch tenant slug -> must also reset completely
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="fct-search-input"]')!, 'meta');
      clickNode(container.querySelector(`[data-testid="fct-post-${ROW_DRAFT_ID}"]`));
    });
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).not.toBeNull();

    state.slug = 'beta-corp';
    state.org = { slug: 'beta-corp', role: 'owner' };
    state.qc.setQueryData(['org', 'get'], state.org);
    await renderPage('en');
    await waitUntil(
      () => container.querySelector('[data-testid="fct-search-input"]') !== null,
      'FCT search input after tenant slug switch',
    );
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="fct-search-input"]')?.value).toBe('');

    // Dirty search, then switch period kind (month -> quarter) -> must also reset
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="fct-search-input"]')!, 'meta');
    });
    const kindSelect = container.querySelector('[data-testid="fct-period-kind"]')!;
    await act(async () => {
      setSelectValue(kindSelect, 'quarter');
    });
    await waitUntil(
      () => container.querySelector('[data-testid="fct-search-input"]') !== null,
      'FCT search input after period switch',
    );
    expect(container.querySelector('[data-testid="fct-search-input"]')?.value).toBe('');
  });

  it('enforces WCAG 2.5.3 Label-in-Name in EN & VI, responsive classes, i18n 1:1 parity, zero em dashes, and zero coworker chat/DOS branding', () => {
    const initPeriod = defaultFctPeriod(vietnamToday());
    const currentPeriod = formatFctPeriodKey(
      initPeriod.kind,
      initPeriod.year,
      initPeriod.month,
      initPeriod.quarter,
    );
    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      state.qc.clear();
      state.qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner' });
      state.qc.setQueryData(
        ['financeTax', 'fctPeriod', { period: currentPeriod, legalEntityId: ENTITY_A }],
        state.report,
      );
      const html = renderToStaticMarkup(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <FctPage />
          </I18nProvider>
        </QueryClientProvider>,
      );

      // WCAG 2.5.3: CSV button aria-label starts verbatim with visible button text in both EN & VI
      const expectedVisible = locale === 'en' ? en.fct.workpaperCsv.exportAction : viMessages.fct.workpaperCsv.exportAction;
      const buttonMatch = html.match(/<button\b[^>]*data-testid="fct-export-workpaper-csv"[^>]*>/);
      expect(buttonMatch?.[0]).toBeTruthy();
      const ariaMatch = buttonMatch![0]!.match(/aria-label="([^"]+)"/);
      expect(ariaMatch?.[1]).toBeTruthy();
      expect(ariaMatch![1]!.startsWith(expectedVisible)).toBe(true);
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('min-h-11');
      expect(html).toContain('flex-wrap');
      expect(html).toContain('min-w-0');
      expect(html).toContain('break-words');
    }

    // 1:1 EN/VI i18n key parity under fct.*
    const enKeys = flattenKeys(en.fct as unknown as Record<string, unknown>);
    const viKeys = flattenKeys(viMessages.fct as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);

    // Zero em dashes, zero coworker chat controls, zero DOS/An Nhan branding
    const srcRoot = join(import.meta.dirname, '..', 'src');
    for (const rel of ['routes/fct.tsx', 'lib/fct-workpaper-csv.ts']) {
      const src = readFileSync(join(srcRoot, rel), 'utf8');
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAn\s+Nh[àâ]n\b/i);
      expect(src).not.toMatch(/\bDOS\b/);
    }
  });
});
