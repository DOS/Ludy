// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 23-1 (#12829): Capitalization Guard Audit Workpaper CSV,
// Vietnamese-diacritic-insensitive live search, exact decimal.js exposure sort, filtered risk subtotals,
// synchronous searchInputRef CSV click reading, fail-closed orgMatchesSlug gating, [slug, legalEntityId,
// period, fullYear] scope resets, WCAG 2.5.3 verbatim visible-text prefixes, and VN/Global parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  LEGAL_REF_TT45_ART3,
  LEGAL_REF_TT96_ART4,
  type AiMeter,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  CAPITALIZATION_GUARD_CSV_REVOKE_DELAY_MS,
  CAPITALIZATION_GUARD_CSV_UTF8_BOM,
  buildCapitalizationGuardCsv,
  capitalizationCurrencyMinorUnits,
  capitalizationGuardCsvFilename,
  computeCapitalizationFilteredRiskTotals,
  escapeCapitalizationCsvCell,
  filterCapitalizationCandidates,
  formatCapitalizationCsvMoneyCell,
  neutralizeCapitalizationCsvFormula,
  resolveCapitalizationDocRef,
  sanitizeCapitalizationCsvFilename,
  selectCapitalizationCandidates,
  sortCapitalizationCandidates,
  type CapitalizationGuardCsvLabels,
} from '../src/lib/capitalization-guard-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195b000-0000-7000-8000-0000000000e1';
const ENTITY_B = '0195b000-0000-7000-8000-0000000000e2';
const ENTRY_1 = '0195b000-0000-7000-8000-000000000101';
const ENTRY_2 = '0195b000-0000-7000-8000-000000000102';
const ENTRY_3 = '0195b000-0000-7000-8000-000000000103';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  legalEntityId: '0195b000-0000-7000-8000-0000000000e1',
  org: null as { slug: string; localizationPack: 'vn' | 'global'; baseCurrency: string } | null,
  baseReport: null as CapitalizationGuardReport | null,
  aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' } as Pick<
    AiMeter,
    'aiOn' | 'state' | 'resetAt'
  >,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: state.legalEntityId }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const joined = path.join('.');
            const includeAi = opts.input?.includeAi === true;
            return {
              queryKey:
                joined === 'fixedAssets.capitalizationGuard'
                  ? [...path, includeAi ? 'ai' : 'base']
                  : path,
              queryFn: async () => {
                if (joined === 'org.get') return state.org;
                if (joined === 'ai.meter') return state.aiMeter;
                if (joined === 'fixedAssets.capitalizationGuard') return state.baseReport;
                return null;
              },
              retryOnMount: false,
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async () => ({ proposalId: '0195b000-0000-7000-8000-000000000999' }),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => (
    <p id={id}>{children}</p>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CapitalizationGuardPanel } = await import(
  '../src/components/finance/capitalization-guard-panel.tsx'
);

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

function getSelectedOptionValue(selectNode: FakeDomNode): string {
  const selectedOption = selectNode.options.find((opt) => opt.selected);
  return selectedOption ? selectedOption.value : selectNode.value;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushDom(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function collectNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (n: FakeDomNode) => {
    if (predicate(n)) out.push(n);
    for (const child of n.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return collectNodes(root, (n) => n.getAttribute('data-testid') === testId)[0] ?? null;
}

function makeCandidate(
  overrides: Partial<CapitalizationGuardCandidate> = {},
): CapitalizationGuardCandidate {
  const entryId = overrides.entryId ?? ENTRY_1;
  const lineNo = overrides.lineNo ?? 1;
  const amount = overrides.netAmount ?? '45000000';
  return {
    candidateKey: `${entryId}:${lineNo}`,
    entryId,
    lineNo,
    entryDate: '2026-10-15',
    sourceType: 'finance.purchase_document',
    sourceId: '0195b000-0000-7000-8000-000000000201',
    invoiceNumber: '0000456',
    invoiceSeries: '1C26TAA',
    partyId: null,
    partyName: 'Công ty Thiết Bị Minh Khang',
    accountCode: '6422',
    accountPrefix: '642',
    description: 'Máy chủ Dell PowerEdge R760',
    sanitizedDescription: 'May chu Dell PowerEdge R760',
    netAmount: amount,
    amountBand: '30m_to_100m',
    kind: 'tscd_candidate',
    severity: 'high',
    legalRefId: LEGAL_REF_TT45_ART3,
    matchedKeywords: ['it_hardware'],
    classification: {
      verdict: 'tscd_211_213',
      usefulLifeMonths: 36,
      confidence: 'medium',
      reason: 'Gợi ý ghi nhận TSCĐ (211/213, dự kiến 36 tháng) theo TT 45/2013/TT-BTC.',
      source: 'deterministic',
    },
    reclassificationProposal: {
      command: JOURNAL_VOUCHER_COMMAND,
      kind: JOURNAL_VOUCHER_KIND,
      requiresHumanApproval: true,
      reclassificationTag: `[cap-reclass:${entryId}:${lineNo}]`,
      suggestedAssetAccount: '2111',
      originalExpenseAccount: '6422',
      amount,
      roundedToWholeVnd: false,
      input: {
        date: '2026-10-15',
        description: `Kết chuyển TSCĐ sang TK 2111 [cap-reclass:${entryId}:${lineNo}]`,
        legalEntityId: ENTITY_A,
        lines: [
          { account: '2111', partyId: null, debit: amount, credit: '0', memo: 'Dr 2111' },
          { account: '6422', partyId: null, debit: '0', credit: amount, memo: 'Cr 6422' },
        ],
      },
    },
    ...overrides,
  };
}

function makeVnCandidates(): readonly CapitalizationGuardCandidate[] {
  return [
    makeCandidate({
      candidateKey: `${ENTRY_2}:2`,
      entryId: ENTRY_2,
      lineNo: 2,
      entryDate: '2026-10-20',
      invoiceNumber: '0000789',
      invoiceSeries: null,
      partyName: 'Công ty Nội Thất Đông Dương',
      accountCode: '6421',
      description: 'Bàn ghế phòng họp văn phòng',
      sanitizedDescription: 'Ban ghe phong hop van phong',
      netAmount: '18000000',
      amountBand: '15m_to_30m',
      kind: 'prepaid_candidate',
      severity: 'medium',
      legalRefId: LEGAL_REF_TT96_ART4,
      classification: {
        verdict: 'prepaid_242',
        usefulLifeMonths: 24,
        confidence: 'medium',
        reason: 'Phân bổ chi phí trả trước 242 trong 24 tháng.',
        source: 'deterministic',
      },
      reclassificationProposal: {
        ...makeCandidate({ netAmount: '18000000' }).reclassificationProposal,
        suggestedAssetAccount: '242',
        originalExpenseAccount: '6421',
        amount: '18000000',
      },
    }),
    makeCandidate({
      candidateKey: `${ENTRY_1}:1`,
      entryId: ENTRY_1,
      lineNo: 1,
      entryDate: '2026-10-15',
      invoiceNumber: '0000456',
      invoiceSeries: '1C26TAA',
      partyName: 'Công ty Thiết Bị Minh Khang',
      accountCode: '6422',
      description: 'Máy chủ Dell PowerEdge R760',
      sanitizedDescription: 'May chu Dell PowerEdge R760',
      netAmount: '45000000',
    }),
    makeCandidate({
      candidateKey: `${ENTRY_3}:3`,
      entryId: ENTRY_3,
      lineNo: 3,
      entryDate: '2026-10-10',
      invoiceNumber: null,
      invoiceSeries: null,
      partyName: '=HYPERLINK("https://evil.example","Công ty Rủi Ro")',
      accountCode: '6277',
      description: '\u200B+CMD("calc") Máy CNC công nghiệp',
      sanitizedDescription: 'May CNC cong nghiep',
      netAmount: '125000000',
      amountBand: '100m_to_500m',
      kind: 'tscd_candidate',
      severity: 'high',
      reclassificationProposal: {
        ...makeCandidate({ netAmount: '125000000' }).reclassificationProposal,
        suggestedAssetAccount: '2112',
        originalExpenseAccount: '6277',
        amount: '125000000',
      },
    }),
  ];
}

function makeVnReport(
  overrides: Partial<CapitalizationGuardReport> = {},
): CapitalizationGuardReport {
  const candidates = overrides.candidates ?? [...makeVnCandidates()];
  return {
    legalEntityId: ENTITY_A,
    regime: 'tt133',
    chartVersion: 'tt133-v1',
    fromDate: '2026-01-01',
    toDate: '2026-10-31',
    thresholds: {
      tscdMinVnd: '30000000',
      prepaidMinVnd: '10000000',
      prepaidMaxVnd: '29999999',
    },
    summary: {
      totalCandidates: candidates.length,
      tscdCount: candidates.filter((c) => c.kind === 'tscd_candidate').length,
      prepaidCount: candidates.filter((c) => c.kind === 'prepaid_candidate').length,
      totalAtRiskVnd: '188000000',
      tscdExposureVnd: '170000000',
      prepaidExposureVnd: '18000000',
      truncated: false,
    },
    ai: 'off',
    fallback: true,
    candidates,
    ...overrides,
  };
}

function makeGlobalReport(
  overrides: Partial<CapitalizationGuardReport> = {},
): CapitalizationGuardReport {
  const candidates: CapitalizationGuardCandidate[] = [
    makeCandidate({
      candidateKey: `${ENTRY_1}:1`,
      entryId: ENTRY_1,
      lineNo: 1,
      entryDate: '2026-06-15',
      invoiceNumber: 'INV-2026-101',
      invoiceSeries: null,
      partyName: 'Acme Hardware Corp.',
      accountCode: '6200',
      accountPrefix: '6200',
      description: 'Rack server cluster',
      sanitizedDescription: 'Rack server cluster',
      netAmount: '3250.75',
      kind: 'tscd_candidate',
      severity: 'high',
      classification: {
        verdict: 'tscd_211_213',
        usefulLifeMonths: 36,
        confidence: 'medium',
        reason: 'Suggested fixed asset capitalization (1500/1600, indicative 36 months) per accounting policy.',
        source: 'deterministic',
      },
      reclassificationProposal: {
        ...makeCandidate({ netAmount: '3250.75' }).reclassificationProposal,
        suggestedAssetAccount: '1500',
        originalExpenseAccount: '6200',
        amount: '3250.75',
      },
    }),
    makeCandidate({
      candidateKey: `${ENTRY_2}:2`,
      entryId: ENTRY_2,
      lineNo: 2,
      entryDate: '2026-06-20',
      invoiceNumber: 'INV-2026-202',
      invoiceSeries: null,
      partyName: 'CloudOps Inc.',
      accountCode: '6100',
      accountPrefix: '6100',
      description: 'Annual SaaS subscription 12 months',
      sanitizedDescription: 'Annual SaaS subscription 12 months',
      netAmount: '1499.50',
      kind: 'prepaid_candidate',
      severity: 'medium',
      classification: {
        verdict: 'prepaid_242',
        usefulLifeMonths: 12,
        confidence: 'medium',
        reason: 'Prepaid expense allocation over 12 months.',
        source: 'deterministic',
      },
      reclassificationProposal: {
        ...makeCandidate({ netAmount: '1499.50' }).reclassificationProposal,
        suggestedAssetAccount: '1300',
        originalExpenseAccount: '6100',
        amount: '1499.50',
      },
    }),
  ];

  return {
    legalEntityId: ENTITY_A,
    regime: 'us_gaap',
    chartVersion: '2026.1',
    localizationPack: 'global',
    fromDate: '2026-01-01',
    toDate: '2026-06-30',
    thresholds: {
      tscdMinVnd: '2500',
      prepaidMinVnd: '1000',
      prepaidMaxVnd: '2499.99',
    },
    summary: {
      totalCandidates: candidates.length,
      tscdCount: 1,
      prepaidCount: 1,
      totalAtRiskVnd: '4750.25',
      tscdExposureVnd: '3250.75',
      prepaidExposureVnd: '1499.50',
      truncated: false,
    },
    ai: 'off',
    fallback: true,
    candidates,
    ...overrides,
  };
}

function makeCsvLabels(): CapitalizationGuardCsvLabels {
  return {
    headers: en.fixedAssets.capitalizationGuard.csv.headers,
    sources: en.fixedAssets.capitalizationGuard.csv.sources,
    summaryRows: {
      filteredSubtotal: 'Filtered risk subtotal',
      totalReportRisk: 'Total report flagged value',
      truncatedWarning: 'Partial report warning',
    },
    severityLabel: (sev) => (sev === 'high' ? 'High' : 'Medium'),
    verdictLabel: (c) => c.classification.verdict,
    policyRefLabel: (c) => c.legalRefId,
    proposalStatusLabel: (c) => (c.pendingProposalId ? 'Pending approval' : 'Not proposed'),
  };
}

beforeEach(() => {
  state.qc?.clear();
  state.legalEntityId = ENTITY_A;
  state.org = { slug: 'demo', localizationPack: 'vn', baseCurrency: 'VND' };
  state.baseReport = makeVnReport();
  state.aiMeter = { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' };
});

describe('capitalization-guard-csv pure search, decimal.js sort, risk totals, and formula-safe CSV (#12829)', () => {
  it('filters deterministically across description, account code, document ref, and party with Vietnamese diacritic folding', () => {
    const candidates = makeVnCandidates();

    // Vietnamese diacritic-insensitive description match.
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'all', query: 'may chu dell' }),
    ).toHaveLength(1);

    // Account code match (expense account and suggested asset account).
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'all', query: '6277' }).map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_3}:3`]);
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'all', query: '242' }).map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_2}:2`]);

    // Document ref match (series + number, number-only, and journal-line fallback).
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'all', query: '1c26taa-0000456' }).map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_1}:1`]);
    expect(
      filterCapitalizationCandidates(candidates, {
        severity: 'all',
        query: 'dong #3',
        journalLineLabel: (lineNo) => `Bút toán dòng #${lineNo}`,
      }).map((c) => c.candidateKey),
    ).toEqual([`${ENTRY_3}:3`]);

    // Party name match + severity AND composition.
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'medium', query: 'dong duong' }).map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_2}:2`]);
    expect(
      filterCapitalizationCandidates(candidates, { severity: 'high', query: 'dong duong' }),
    ).toHaveLength(0);
  });

  it('sorts by exact decimal.js exposure descending (including >MAX_SAFE_INTEGER) and by entry date', () => {
    const giantA = makeCandidate({
      candidateKey: `${ENTRY_1}:1`,
      entryDate: '2026-10-10',
      netAmount: '9007199254740993.01',
    });
    const giantB = makeCandidate({
      candidateKey: `${ENTRY_2}:2`,
      entryDate: '2026-10-15',
      netAmount: '9007199254740993.02',
    });
    const small = makeCandidate({
      candidateKey: `${ENTRY_3}:3`,
      entryDate: '2026-10-20',
      netAmount: '45000000',
    });

    expect(
      sortCapitalizationCandidates([small, giantA, giantB], 'exposure_desc').map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_2}:2`, `${ENTRY_1}:1`, `${ENTRY_3}:3`]);

    expect(
      sortCapitalizationCandidates([giantA, small, giantB], 'entry_date_desc').map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_3}:3`, `${ENTRY_2}:2`, `${ENTRY_1}:1`]);

    expect(
      sortCapitalizationCandidates([giantB, small, giantA], 'entry_date_asc').map(
        (c) => c.candidateKey,
      ),
    ).toEqual([`${ENTRY_1}:1`, `${ENTRY_2}:2`, `${ENTRY_3}:3`]);
  });

  it('computes exact decimal.js filtered risk subtotals, share percentages, and CURRENCY_MINOR_UNITS scaling', () => {
    expect(capitalizationCurrencyMinorUnits('VND')).toBe(0);
    expect(capitalizationCurrencyMinorUnits('USD')).toBe(2);
    expect(capitalizationCurrencyMinorUnits('KWD')).toBe(3);
    expect(capitalizationCurrencyMinorUnits('CLF')).toBe(4);
    expect(capitalizationCurrencyMinorUnits('')).toBe(0);

    const globalReport = makeGlobalReport();
    const highOnly = selectCapitalizationCandidates(globalReport.candidates, {
      severity: 'high',
      query: '',
      sortOrder: 'exposure_desc',
    });
    const totals = computeCapitalizationFilteredRiskTotals({
      allCandidates: globalReport.candidates,
      visibleCandidates: highOnly,
      reportTotalAtRisk: globalReport.summary.totalAtRiskVnd,
      bookCurrency: 'USD',
    });

    expect(totals.bookCurrency).toBe('USD');
    expect(totals.bookMinorUnits).toBe(2);
    expect(totals.filteredCount).toBe(1);
    expect(totals.totalCount).toBe(2);
    expect(totals.filteredRiskTotal).toBe('3250.75');
    expect(totals.reportRiskTotal).toBe('4750.25');
    expect(totals.shareOfTotalPercent).toBe('68.4');

    // Floating-point trap check: 0.1 + 0.2 === 0.3 exactly in decimal.js.
    const c1 = makeCandidate({ candidateKey: `${ENTRY_1}:1`, netAmount: '1000.10' });
    const c2 = makeCandidate({ candidateKey: `${ENTRY_2}:2`, netAmount: '2000.20' });
    const exactSum = computeCapitalizationFilteredRiskTotals({
      allCandidates: [c1, c2],
      visibleCandidates: [c1, c2],
      bookCurrency: 'USD',
    });
    expect(exactSum.filteredRiskTotal).toBe('3000.3');
    expect(formatCapitalizationCsvMoneyCell(exactSum.filteredRiskTotal, 2)).toBe('3000.30');
    expect(formatCapitalizationCsvMoneyCell('750.5', 3)).toBe('750.500');

    // Sub-unit VND ledger precision tie-out: two 42500000.40 rows preserve exact decimals and sum to 85000000.8.
    expect(formatCapitalizationCsvMoneyCell('42500000.40', 0)).toBe('42500000.4');
    const subUnitA = makeCandidate({ candidateKey: `${ENTRY_1}:1`, netAmount: '42500000.40' });
    const subUnitB = makeCandidate({ candidateKey: `${ENTRY_2}:2`, netAmount: '42500000.40' });
    const subUnitTotals = computeCapitalizationFilteredRiskTotals({
      allCandidates: [subUnitA, subUnitB],
      visibleCandidates: [subUnitA, subUnitB],
      bookCurrency: 'VND',
    });
    expect(formatCapitalizationCsvMoneyCell(subUnitTotals.filteredRiskTotal, 0)).toBe('85000000.8');
  });

  it('neutralizes spreadsheet formula triggers (=, +, -, @, tab, CR, LF, whitespace, invisible Unicode) and builds UTF-8 BOM RFC 4180 CRLF CSV', () => {
    const payloads = [
      '=SUM(A1:A10)',
      '+1+1',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("https://evil.example")',
      '\u200B=CMD("calc")',
      '\uFEFF+123',
      '\u202E-999',
      '\u3164@evil',
      '\u{E0001}=1+1',
    ];
    for (const payload of payloads) {
      expect(neutralizeCapitalizationCsvFormula(payload).startsWith("'")).toBe(true);
      expect(escapeCapitalizationCsvCell(payload)).toMatch(/^"'.*"$/s);
    }
    expect(neutralizeCapitalizationCsvFormula('Normal Dell Server')).toBe('Normal Dell Server');
    expect(formatCapitalizationCsvMoneyCell('=1+1', 2)).toBe(`"'=1+1"`);
    expect(resolveCapitalizationDocRef({ invoiceSeries: '1C26', invoiceNumber: '99', lineNo: 4 })).toBe(
      '1C26-99',
    );

    const report = makeVnReport({
      summary: { ...makeVnReport().summary, truncated: true },
    });
    const sorted = sortCapitalizationCandidates(report.candidates, 'exposure_desc');
    const totals = computeCapitalizationFilteredRiskTotals({
      allCandidates: report.candidates,
      visibleCandidates: sorted,
      reportTotalAtRisk: report.summary.totalAtRiskVnd,
      bookCurrency: 'VND',
    });
    const csv = buildCapitalizationGuardCsv({
      report,
      candidates: sorted,
      totals,
      bookCurrency: 'VND',
      journalLineLabel: (lineNo) => `Journal line #${lineNo}`,
      labels: makeCsvLabels(),
    });

    expect(csv.startsWith(CAPITALIZATION_GUARD_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter((line) => line.length > 0);
    // 1 header + 3 candidate rows + 2 summary rows + 1 truncated warning row = 7 lines.
    expect(lines).toHaveLength(7);
    // Highest exposure (125000000) is row 1 with formula payloads neutralized.
    expect(lines[1]).toContain(`"'=HYPERLINK(""https://evil.example"",""Công ty Rủi Ro"")"`);
    expect(lines[1]).toContain(`"'\u200B+CMD(""calc"") Máy CNC công nghiệp"`);
    expect(lines[1]).toContain(',125000000,125000000,');
    expect(lines[4]).toContain('"Filtered risk subtotal"');
    expect(lines[4]).toContain(',188000000,188000000,');
    expect(lines[6]).toContain('"Partial report warning"');

    // Filename sanitization strips invisible chars and path traversal.
    expect(
      sanitizeCapitalizationCsvFilename('../\u202EAcme\u200B Report.csv'),
    ).toBe('acme-report.csv');
    expect(
      capitalizationGuardCsvFilename({
        orgSlug: 'acme-us',
        fromDate: '2026-01-01',
        toDate: '2026-06-30',
        severity: 'high',
        partial: true,
      }),
    ).toBe('acme-us-capitalization-guard-workpaper-2026-01-01-to-2026-06-30-high-partial.csv');
  });
});

describe('CapitalizationGuardPanel SSR, WCAG 2.5.3, Global/VN parity, and i18n (#12829)', () => {
  it('enforces WCAG 2.5.3 verbatim visible-text prefix on Export CSV in EN and VI (normal and partial) and keeps Global orgs free of VN copy', () => {
    for (const locale of ['en', 'vi'] as const) {
      const csvStrings = (locale === 'en' ? en : viMessages).fixedAssets.capitalizationGuard.csv;
      expect(csvStrings.exportButtonAria.startsWith(csvStrings.exportButton)).toBe(true);
      expect(csvStrings.exportPartialButtonAria.startsWith(csvStrings.exportPartialButton)).toBe(
        true,
      );

      state.qc.clear();
      state.qc.setQueryData(['org', 'get'], {
        slug: 'acme-us',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      state.qc.setQueryData(['fixedAssets', 'capitalizationGuard', 'base'], makeGlobalReport(), {
        updatedAt: 1000,
      });

      const html = renderToStaticMarkup(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
              <CapitalizationGuardPanel slug="acme-us" canReclassify />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );

      expect(html).toContain('data-testid="cap-guard-search-input"');
      expect(html).toContain('data-testid="cap-guard-sort-select"');
      expect(html).toContain('data-testid="cap-guard-filtered-risk-total"');
      expect(html).toContain('data-testid="cap-guard-export-csv"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('tabular-nums');
      expect(html).not.toMatch(/Circular 45|Circular 96|Thông tư 45|Thông tư 96|TT45|TT 45|TSCĐ|CCDC|30M|30tr/);
      expect(html.toLowerCase()).not.toContain('hỏi ly');
      expect(html.toLowerCase()).not.toContain('ask ly');
      expect(html).not.toContain('An Nhan');
    }
  });
});

describe('CapitalizationGuardPanel interactive DOM search, sort, synchronous CSV export, fail-closed orgMatchesSlug, and scope reset (#12829)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await harness.teardownScopedDom();
  });

  it('supports live search, exposure/date sorting, filtered risk subtotals, synchronous searchInputRef CSV export, and scope reset', async () => {
    const downloaded: Array<{ filename: string; url: string }> = [];
    const blobPromises = new Map<string, Promise<string>>();
    const createObjectURL = vi.fn((blob: Blob) => {
      const id = `blob:cap-guard-${blobPromises.size + 1}`;
      blobPromises.set(
        id,
        blob.arrayBuffer().then((buf) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf)),
      );
      return id;
    });
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
      };
      if (tag === 'a') {
        el.click = () => {
          downloaded.push({ filename: String(el.download ?? ''), url: String(el.href ?? '') });
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    state.org = { slug: 'demo', localizationPack: 'vn', baseCurrency: 'VND' };
    state.baseReport = makeVnReport();

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderWithProps = async (props: {
      slug?: string;
      period?: string;
      fullYear?: string;
    }) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
                <CapitalizationGuardPanel
                  slug={props.slug ?? 'demo'}
                  canReclassify
                  period={props.period}
                  fullYear={props.fullYear}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await flushDom();
    };

    await renderWithProps({ slug: 'demo', period: '2026-10' });

    // Default sort is exposure_desc: 125M (ENTRY_3) -> 45M (ENTRY_1) -> 18M (ENTRY_2).
    const getRenderedRowIds = () =>
      collectNodes(container, (n) => (n.getAttribute('data-testid') ?? '').startsWith('cap-guard-row-')).map(
        (n) => n.getAttribute('data-testid'),
      );
    expect(getRenderedRowIds()).toEqual([
      `cap-guard-row-${ENTRY_3}:3`,
      `cap-guard-row-${ENTRY_1}:1`,
      `cap-guard-row-${ENTRY_2}:2`,
    ]);

    // Switch sort to entry_date_desc: 2026-10-20 (ENTRY_2) -> 2026-10-15 (ENTRY_1) -> 2026-10-10 (ENTRY_3).
    const sortSelect = findByTestId(container, 'cap-guard-sort-select')!;
    await act(async () => setSelectValue(sortSelect, 'entry_date_desc'));
    await flushDom();
    expect(getRenderedRowIds()).toEqual([
      `cap-guard-row-${ENTRY_2}:2`,
      `cap-guard-row-${ENTRY_1}:1`,
      `cap-guard-row-${ENTRY_3}:3`,
    ]);

    // Live search for "minh khang" -> filters to ENTRY_1 (45M / 188M = 23.9%).
    const searchInput = findByTestId(container, 'cap-guard-search-input')!;
    await act(async () => setInputValue(searchInput, 'minh khang'));
    await flushDom();
    expect(getRenderedRowIds()).toEqual([`cap-guard-row-${ENTRY_1}:1`]);
    expect(findByTestId(container, 'cap-guard-filtered-risk-total')!.textContent).toMatch(/45[.,\s]000[.,\s]000/);
    expect(findByTestId(container, 'cap-guard-filtered-risk-share')!.textContent).toContain('23.9%');

    // Clear filters -> all 3 rows restored.
    const clearBtn = findByTestId(container, 'cap-guard-clear-filters')!;
    await act(async () => clickNode(clearBtn));
    await flushDom();
    expect(getRenderedRowIds()).toHaveLength(3);

    // Mutate searchInputRef.current.value synchronously (without React state re-render) and click Export CSV.
    fakeValueSetter.call(searchInput, 'cnc');
    const exportBtn = findByTestId(container, 'cap-guard-export-csv')!;
    await act(async () => clickNode(exportBtn));
    await flushDom();

    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]!.filename).toBe(
      'demo-capitalization-guard-workpaper-2026-01-01-to-2026-10-31.csv',
    );
    const csvText = await blobPromises.get(downloaded[0]!.url)!;
    expect(csvText.startsWith(CAPITALIZATION_GUARD_CSV_UTF8_BOM)).toBe(true);
    expect(csvText).toContain('Máy CNC công nghiệp');
    expect(csvText).toContain(`"'=HYPERLINK(""https://evil.example"",""Công ty Rủi Ro"")"`);
    expect(csvText).toContain(`"'\u200B+CMD(""calc"") Máy CNC công nghiệp"`);
    expect(csvText).toContain('TT 45/2013/TT-BTC Điều 3');
    expect(csvText).not.toContain('Dell PowerEdge');
    expect(csvText).not.toContain('Bàn ghế phòng họp');
    expect(findByTestId(container, 'cap-guard-csv-status')!.textContent).toContain('1 dòng');
    expect(
      setTimeoutSpy.mock.calls.some((call) => call[1] === CAPITALIZATION_GUARD_CSV_REVOKE_DELAY_MS),
    ).toBe(true);

    // Scope reset: changing period resets search, sort back to exposure_desc, and clears CSV status.
    await act(async () => setInputValue(searchInput, 'dell'));
    await flushDom();
    expect(getRenderedRowIds()).toEqual([`cap-guard-row-${ENTRY_1}:1`]);

    await renderWithProps({ slug: 'demo', period: '2026-11' });
    expect(findByTestId(container, 'cap-guard-search-input')!.value).toBe('');
    expect(getSelectedOptionValue(findByTestId(container, 'cap-guard-sort-select')!)).toBe('exposure_desc');
    expect(findByTestId(container, 'cap-guard-csv-status')!.textContent).toBe('');
    expect(getRenderedRowIds()).toEqual([
      `cap-guard-row-${ENTRY_3}:3`,
      `cap-guard-row-${ENTRY_1}:1`,
      `cap-guard-row-${ENTRY_2}:2`,
    ]);

    // Scope reset: switching legalEntityId resets search/sort/status cleanly too.
    await act(async () => setInputValue(findByTestId(container, 'cap-guard-search-input')!, 'no-match-xyz'));
    await flushDom();
    expect(findByTestId(container, 'cap-guard-no-match')).not.toBeNull();

    state.legalEntityId = ENTITY_B;
    await renderWithProps({ slug: 'demo', period: '2026-11' });
    expect(findByTestId(container, 'cap-guard-search-input')!.value).toBe('');
    expect(findByTestId(container, 'cap-guard-no-match')).toBeNull();

    // Scope reset: switching fullYear resets search/sort/status cleanly too.
    await act(async () => setInputValue(findByTestId(container, 'cap-guard-search-input')!, 'dell'));
    await act(async () => setSelectValue(findByTestId(container, 'cap-guard-sort-select')!, 'entry_date_asc'));
    await flushDom();
    await renderWithProps({ slug: 'demo', fullYear: '2025' });
    expect(findByTestId(container, 'cap-guard-search-input')!.value).toBe('');
    expect(getSelectedOptionValue(findByTestId(container, 'cap-guard-sort-select')!)).toBe('exposure_desc');

    // Scope reset: switching org slug resets search/sort/status cleanly too.
    await act(async () => setInputValue(findByTestId(container, 'cap-guard-search-input')!, 'cnc'));
    await flushDom();
    state.org = { slug: 'demo-2', localizationPack: 'vn', baseCurrency: 'VND' };
    state.qc.setQueryData(['org', 'get'], state.org);
    await renderWithProps({ slug: 'demo-2', fullYear: '2025' });
    expect(findByTestId(container, 'cap-guard-search-input')!.value).toBe('');
    expect(getSelectedOptionValue(findByTestId(container, 'cap-guard-sort-select')!)).toBe('exposure_desc');
    expect(findByTestId(container, 'cap-guard-csv-status')!.textContent).toBe('');

    // Download failure gracefully surfaces exportFailedStatus instead of throwing.
    createObjectURL.mockImplementationOnce(() => {
      throw new Error('blocked by browser');
    });
    await act(async () => clickNode(findByTestId(container, 'cap-guard-export-csv')!));
    await flushDom();
    expect(findByTestId(container, 'cap-guard-csv-status')!.textContent).toContain(
      'Không thể xuất bảng tính kiểm toán CSV',
    );

    await act(async () => root.unmount());
  });

  it('fails closed on orgMatchesSlug mismatch so Export CSV is disabled and blocks stale-tenant export', async () => {
    const createObjectURL = vi.fn(() => 'blob:should-not-happen');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });

    state.org = { slug: 'other-global', localizationPack: 'global', baseCurrency: 'USD' };
    state.baseReport = makeVnReport();

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="VND">
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <CapitalizationGuardPanel slug="vn-acme" canReclassify />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await flushDom();

    const exportBtn = findByTestId(container, 'cap-guard-export-csv')!;
    expect(exportBtn.getAttribute('disabled')).not.toBeNull();
    await act(async () => clickNode(exportBtn));
    await flushDom();
    expect(createObjectURL).not.toHaveBeenCalled();

    await act(async () => root.unmount());
  });
});
