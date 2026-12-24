// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 14-3 (#12344):
// - Vietnamese-diacritic-insensitive multi-token search across description, reference, counterparty, amount, and voucher code
// - Cash-flow direction filter (all/inflow/outflow) composing with status & confidence filters and 1-click reset
// - Exact decimal.js KPI summary strip (visible count, inflow, outflow, net movement, open/unmatched count & net)
// - Formula-safe raw UTF-8 BOM RFC-4180 CRLF CSV export, filename sanitization, deferred URL.revokeObjectURL + error fallback
// - Org/entity switch filter reset, fail-closed orgMatchesSlug export guard, WCAG 2.5.3 Label in Name (EN & VI),
//   >= 44px mobile targets, .accounting-table-region containment, 1:1 i18n parity, AI-off & Vy-only guardrails.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankLine, BankMatchGroups, BankMatchLine } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  BANK_STATEMENT_CSV_REVOKE_DELAY_MS,
  BANK_STATEMENT_CSV_UTF8_BOM,
  BANK_STATEMENT_SEARCH_MAX_LENGTH,
  bankStatementCsvFilename,
  buildBankStatementCsv,
  classifyBankStatementDirection,
  downloadBankStatementCsv,
  escapeBankStatementCsvCell,
  filterBankStatementLines,
  formatBankStatementCsvDecimalCell,
  neutralizeBankStatementCsvFormula,
  normalizeBankStatementSearchQuery,
  normalizeBankStatementSearchText,
  sanitizeBankStatementCsvFilename,
  summarizeBankStatementTotals,
  type BankStatementCsvLabels,
} from '../src/lib/bank-statement-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'vn-demo',
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  search: { account: '1121', month: '2026-12' } as {
    account?: string | undefined;
    month?: string | undefined;
    docRequests?: 'open' | undefined;
  },
  org: null as Record<string, unknown> | null,
  booksEffective: null as Record<string, unknown> | null,
  accounts: [] as Array<Record<string, unknown>>,
  lines: null as {
    bankAccount: string;
    from: string;
    to: string;
    lines: BankLine[];
    moneyIn: string;
    moneyOut: string;
  } | null,
  matchGroups: null as BankMatchGroups | null,
  toastCalls: [] as Array<{ message: string; kind?: string | undefined }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: testState.slug }),
    useSearch: () => testState.search,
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
    entities: [],
  }),
}));

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  return { ...real, useMediaQuery: () => false };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    testState.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' }),
}));

vi.mock('../src/components/bank-match-groups.tsx', () => ({
  BankMatchGroups: () => null,
}));

vi.mock('../src/components/document-request-drawer.tsx', () => ({
  DocumentRequestDrawer: () => null,
}));

vi.mock('../src/components/document-request-list-panel.tsx', () => ({
  DocumentRequestListPanel: () => null,
}));

vi.mock('../src/components/bank-fee-settlement-dialog.tsx', () => ({
  BankFeeSettlementBanner: () => null,
  BankFeeSettlementDialog: () => null,
  formatInvoiceRef: (series: string | null, num: string | null) => `${series ?? ''}${num ?? ''}`,
}));

vi.mock('../src/components/bank-internal-transfer-line.tsx', () => ({
  BankInternalTransferLine: () => null,
}));

vi.mock('../src/components/bank-multi-match-panel.tsx', () => ({
  BankMultiMatchPanel: () => null,
}));

vi.mock('../src/components/bank-payroll-line.tsx', () => ({
  BankPayrollLine: () => null,
}));

vi.mock('../src/components/bank-sign-deposit-line.tsx', () => ({
  BankSignDepositLine: () => null,
}));

vi.mock('../src/components/bank-supplier-line.tsx', () => ({
  BankSupplierLine: () => null,
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

vi.mock('../src/components/finance/spot-check-dialog.tsx', () => ({
  BANK_SHORTCUT_ENTRIES: [],
  ShortcutLegendDialog: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = (key: string): unknown => {
    switch (key) {
      case 'org.get':
        return testState.org;
      case 'booksRegime.effective':
        return testState.booksEffective;
      case 'accounts.list':
        return testState.accounts;
      case 'bank.lines':
        return testState.lines;
      case 'bank.matchGroups':
        return testState.matchGroups;
      case 'bank.balanceCheck':
        return { accounts: [] };
      case 'bank.payrollMatches':
      case 'bank.supplierMatches':
      case 'bank.signDepositMatches':
      case 'bank.internalTransferMatches':
        return { matches: [] };
      case 'bank.feeSettlementCandidates':
        return { candidates: [] };
      case 'financeDocumentRequests.byBankLines':
        return [];
      case 'financeBooksHealth.summary':
        return { receivedPendingReview: 0, overdueCount: 0 };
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
    errorMessage: String,
    uploadFiles: async () => ({ files: [] }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BankPage } = await import('../src/routes/bank.tsx');

const LINE_IN_OPEN: BankLine = {
  id: '0190a000-0000-7000-8000-000000000101',
  date: '2026-12-05',
  description: 'Chuyển khoản thanh toán ĐH-01',
  amount: '1500000.10',
  balance: '11500000.10',
  reference: 'FT-IN-101',
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000099',
  state: { status: 'open' },
};

const LINE_OUT_OPEN: BankLine = {
  id: '0190a000-0000-7000-8000-000000000102',
  date: '2026-12-07',
  description: 'Thanh toán tiền điện văn phòng',
  amount: '-350000.05',
  balance: '11150000.05',
  reference: 'FT-OUT-102',
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000099',
  state: { status: 'open' },
};

const LINE_OUT_PROPOSED: BankLine = {
  id: '0190a000-0000-7000-8000-000000000103',
  date: '2026-12-09',
  description: 'Phí chuyển khoản ngân hàng',
  amount: '-50000.00',
  balance: '11100000.05',
  reference: 'FT-FEE-103',
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000099',
  state: { status: 'proposed', proposalId: '0190a000-0000-7000-8000-000000000501' },
};

const LINE_IN_MATCHED: BankLine = {
  id: '0190a000-0000-7000-8000-000000000104',
  date: '2026-12-10',
  description: 'Thu tiền khách hàng Bắc Việt',
  amount: '2000000.25',
  balance: '13100000.30',
  reference: 'FT-IN-104',
  ambiguous: false,
  importId: '0190a000-0000-7000-8000-000000000099',
  state: {
    status: 'matched',
    voucherId: '0190a000-0000-7000-8000-000000000601',
    code: 'BC-2026-104',
  },
};

const SAMPLE_LINES: BankLine[] = [LINE_IN_OPEN, LINE_OUT_OPEN, LINE_OUT_PROPOSED, LINE_IN_MATCHED];

const MATCH_HIGH: BankMatchLine = {
  bankAccount: '1121',
  line: LINE_IN_OPEN,
  voucher: {
    type: 'bank_credit',
    date: LINE_IN_OPEN.date,
    amount: LINE_IN_OPEN.amount,
    description: LINE_IN_OPEN.description,
    counterAccount: '131',
  },
  suggested: {
    party: { id: 'p-1', name: 'Công ty TNHH Minh Ánh', taxCode: '0309876546' },
    reason: 'tax_code',
  },
  candidates: [
    {
      party: { id: 'p-1', name: 'Công ty TNHH Minh Ánh', taxCode: '0309876546' },
      reason: 'tax_code',
    },
  ],
  confidenceTier: 'high',
  confidenceScore: '0.96',
  confidenceReasons: ['bank_match_strong'],
  group: 'clean',
  why: null,
};

const MATCH_MEDIUM: BankMatchLine = {
  bankAccount: '1121',
  line: LINE_OUT_OPEN,
  voucher: {
    type: 'bank_debit',
    date: LINE_OUT_OPEN.date,
    amount: '350000.05',
    description: LINE_OUT_OPEN.description,
    counterAccount: '331',
  },
  suggested: {
    party: { id: 'p-2', name: 'Điện lực TP.HCM', taxCode: null },
    reason: 'name',
  },
  candidates: [
    {
      party: { id: 'p-2', name: 'Điện lực TP.HCM', taxCode: null },
      reason: 'name',
    },
  ],
  confidenceTier: 'medium',
  confidenceScore: '0.72',
  confidenceReasons: ['bank_match_learned'],
  group: 'look',
  why: 'weak',
};

const SAMPLE_MATCH_GROUPS: BankMatchGroups = {
  clean: [MATCH_HIGH],
  look: [MATCH_MEDIUM],
  more: false,
};

const EN_CSV_LABELS: BankStatementCsvLabels = {
  headers: en.bank.statementCsv.headers,
  direction: en.bank.statementCsv.direction,
  status: en.bank.statementCsv.status,
  confidence: en.bank.statementCsv.confidence,
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'VND'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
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
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('bank-statement-csv search, direction filters, decimal.js KPI totals, and formula-safe CSV (#12344)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('folds Vietnamese diacritics including đ/Đ, caps oversized queries, and searches description, reference, counterparty, amount, and voucher code', () => {
    expect(normalizeBankStatementSearchText('  Đoàn Minh   Ánh  ')).toBe('doan minh anh');
    const huge = `${'a'.repeat(BANK_STATEMENT_SEARCH_MAX_LENGTH + 80)}needle`;
    expect(normalizeBankStatementSearchQuery(huge)).toHaveLength(BANK_STATEMENT_SEARCH_MAX_LENGTH);
    expect(normalizeBankStatementSearchQuery(huge)).not.toContain('needle');

    const counterparties = new Map<string, string[]>([
      [LINE_IN_OPEN.id, ['Công ty TNHH Minh Ánh', '0309876546']],
      [LINE_OUT_OPEN.id, ['Điện lực TP.HCM']],
    ]);

    expect(
      filterBankStatementLines(SAMPLE_LINES, { query: 'chuyen khoan dh-01', counterpartiesByLine: counterparties }).map(
        (l) => l.id,
      ),
    ).toEqual([LINE_IN_OPEN.id]);
    expect(filterBankStatementLines(SAMPLE_LINES, { query: 'ft-fee-103' }).map((l) => l.id)).toEqual([
      LINE_OUT_PROPOSED.id,
    ]);
    expect(
      filterBankStatementLines(SAMPLE_LINES, { query: 'dien luc tphcm', counterpartiesByLine: counterparties }).map(
        (l) => l.id,
      ),
    ).toEqual([]);
    expect(
      filterBankStatementLines(SAMPLE_LINES, { query: 'dien luc', counterpartiesByLine: counterparties }).map(
        (l) => l.id,
      ),
    ).toEqual([LINE_OUT_OPEN.id]);
    expect(
      filterBankStatementLines(SAMPLE_LINES, { query: 'minh anh', counterpartiesByLine: counterparties }).map(
        (l) => l.id,
      ),
    ).toEqual([LINE_IN_OPEN.id]);
    expect(filterBankStatementLines(SAMPLE_LINES, { query: '350,000.05' }).map((l) => l.id)).toEqual([
      LINE_OUT_OPEN.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { query: '350000,05' }).map((l) => l.id)).toEqual([
      LINE_OUT_OPEN.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { query: '2.000.000' }).map((l) => l.id)).toEqual([
      LINE_IN_MATCHED.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { query: 'bc-2026-104' }).map((l) => l.id)).toEqual([
      LINE_IN_MATCHED.id,
    ]);
  });

  it('classifies direction via decimal.js and composes status, direction, and search filters cleanly', () => {
    expect(classifyBankStatementDirection('1500000.10')).toBe('inflow');
    expect(classifyBankStatementDirection('-350000.05')).toBe('outflow');
    expect(classifyBankStatementDirection('0.00')).toBe('zero');
    expect(classifyBankStatementDirection('-0.00')).toBe('zero');

    expect(filterBankStatementLines(SAMPLE_LINES, { direction: 'inflow' }).map((l) => l.id)).toEqual([
      LINE_IN_OPEN.id,
      LINE_IN_MATCHED.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { direction: 'outflow' }).map((l) => l.id)).toEqual([
      LINE_OUT_OPEN.id,
      LINE_OUT_PROPOSED.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { status: 'open', direction: 'inflow' }).map((l) => l.id)).toEqual([
      LINE_IN_OPEN.id,
    ]);
    expect(filterBankStatementLines(SAMPLE_LINES, { status: 'matched', direction: 'outflow' })).toEqual([]);
  });

  it('computes exact decimal.js KPI totals (inflow, outflow, net, open count & open net) with zero float drift', () => {
    expect(summarizeBankStatementTotals(SAMPLE_LINES)).toEqual({
      visibleCount: 4,
      inflowCount: 2,
      outflowCount: 2,
      inflow: '3500000.35',
      outflow: '400000.05',
      net: '3100000.3',
      openCount: 3,
      openNet: '1100000.05',
      matchedCount: 1,
    });

    // Classic JS float traps: 0.1 + 0.2 - 0.3 === 0 and > Number.MAX_SAFE_INTEGER precision.
    const precisionLines: BankLine[] = [
      { ...LINE_IN_OPEN, id: 'p1', amount: '0.10', state: { status: 'open' } },
      { ...LINE_IN_OPEN, id: 'p2', amount: '0.20', state: { status: 'open' } },
      { ...LINE_OUT_OPEN, id: 'p3', amount: '-0.30', state: { status: 'open' } },
    ];
    expect(summarizeBankStatementTotals(precisionLines)).toEqual({
      visibleCount: 3,
      inflowCount: 2,
      outflowCount: 1,
      inflow: '0.3',
      outflow: '0.3',
      net: '0',
      openCount: 3,
      openNet: '0',
      matchedCount: 0,
    });

    const hugeLines: BankLine[] = [
      { ...LINE_IN_OPEN, id: 'h1', amount: '9007199254740993.10', state: { status: 'open' } },
      { ...LINE_OUT_OPEN, id: 'h2', amount: '-0.05', state: { status: 'open' } },
    ];
    expect(summarizeBankStatementTotals(hugeLines).net).toBe('9007199254740993.05');
    expect(summarizeBankStatementTotals(hugeLines).openNet).toBe('9007199254740993.05');
  });

  it('neutralizes raw and masked formula triggers and formats canonical decimal CSV cells', () => {
    for (const payload of [
      '=SUM(A1:A10)',
      "+CMD|' /C calc'!A0",
      '-1+1',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("https://evil.test")',
      '\n+1+1',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u202E-2+2',
      '\u00AD@IMPORTXML()',
      '\u0007=1+1',
      '\u{E0001}=1+1',
    ]) {
      expect(neutralizeBankStatementCsvFormula(payload).startsWith("'"), `failed for ${JSON.stringify(payload)}`).toBe(
        true,
      );
    }

    expect(neutralizeBankStatementCsvFormula('Normal bank memo')).toBe('Normal bank memo');
    expect(escapeBankStatementCsvCell('Note "A", ok;now')).toBe('"Note ""A"", ok;now"');
    expect(formatBankStatementCsvDecimalCell('1250000.5000')).toBe('1250000.5');
    expect(formatBankStatementCsvDecimalCell('-400000.00')).toBe('-400000');
    expect(formatBankStatementCsvDecimalCell('-0.00')).toBe('0');
    expect(formatBankStatementCsvDecimalCell('+100')).toBe('"\'+100"');
    expect(formatBankStatementCsvDecimalCell('=1+1')).toBe('"\'=1+1"');
    expect(formatBankStatementCsvDecimalCell('\t-100')).toBe('"\'\t-100"');
    expect(formatBankStatementCsvDecimalCell('\u200B=1+1')).toBe('"\'\u200B=1+1"');
    expect(formatBankStatementCsvDecimalCell('1e+100000000')).toBe('"1e+100000000"');
    expect(formatBankStatementCsvDecimalCell(null)).toBe('');
  });

  it('builds raw UTF-8 BOM RFC-4180 CRLF CSV with all 9 columns, neutralized payloads, and sanitized filenames', () => {
    const evilLine: BankLine = {
      ...LINE_IN_OPEN,
      description: '\u200B=HYPERLINK("https://evil.test","click")',
      reference: '+REF-99',
      amount: '-12500.50',
      balance: '90000.00',
    };
    const csv = buildBankStatementCsv({
      lines: [evilLine, LINE_IN_MATCHED],
      labels: EN_CSV_LABELS,
      resolveConfidenceTier: (line) => (line.id === evilLine.id ? 'high' : null),
    });

    expect(csv.startsWith(BANK_STATEMENT_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const rows = csv.slice(1).split('\r\n').filter(Boolean);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toBe(
      '"Date","Description","Reference","Direction","Amount","Balance","Status","Confidence tier","Linked voucher"',
    );
    expect(rows[1]).toContain('"\'\u200B=HYPERLINK(""https://evil.test"",""click"")"');
    expect(rows[1]).toContain('"\'+REF-99"');
    expect(rows[1]).toContain('"Outflow",-12500.5,90000,"Open","High confidence",""');
    expect(rows[2]).toContain('"Inflow",2000000.25,13100000.3,"Matched","","BC-2026-104"');

    expect(
      bankStatementCsvFilename({
        orgSlug: '../../Đông Á Co! 2026',
        period: '2026-12',
        bankAccount: '1010.USD',
        status: 'open',
        direction: 'outflow',
        confidence: 'low',
      }),
    ).toBe('dong-a-co-2026-bank-statement-2026-12-1010-usd-open-outflow-low.csv');
    expect(sanitizeBankStatementCsvFilename('CON.csv')).toBe('_con.csv');
    expect(sanitizeBankStatementCsvFilename('..\\..\\bad\u202Ename\x00.csv')).toBe('badname.csv');
  });

  it('defers URL.revokeObjectURL on download and revokes immediately when click fails', async () => {
    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const clickedAnchors: Array<FakeDomNode & { download?: string; rel?: string }> = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        rel?: string;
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
      const u = `blob:stmt-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const ok = downloadBankStatementCsv('../evil/stmt.csv', `${BANK_STATEMENT_CSV_UTF8_BOM}a\r\n`);
      expect(ok).toBe(true);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]?.download).toBe('evil-stmt.csv');
      expect(clickedAnchors[0]?.rel).toBe('noopener noreferrer');
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(BANK_STATEMENT_CSV_REVOKE_DELAY_MS - 1);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revokedUrls).toEqual(['blob:stmt-1']);

      vi.spyOn(document, 'createElement').mockImplementationOnce(((tag: string) => {
        const el = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
        el.click = () => {
          throw new Error('click blocked');
        };
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);
      expect(() => downloadBankStatementCsv('fail.csv', 'x')).toThrow('click blocked');
      expect(revokedUrls).toEqual(['blob:stmt-1', 'blob:stmt-2']);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      await dom.teardownScopedDom();
    }
  });
});

describe('BankPage statement search, direction filter, KPI strip, CSV export, and tenancy guards (#12344)', () => {
  const domHarness = createScopedDomHarness();

  function seedVnOrg() {
    testState.qc.clear();
    testState.toastCalls.length = 0;
    testState.slug = 'vn-demo';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e1';
    testState.search = { account: '1121', month: '2026-12' };
    testState.org = { id: 'org-vn', slug: 'vn-demo', name: 'VN Demo', role: 'owner', localizationPack: 'vn', permissions: [] };
    testState.booksEffective = null;
    testState.accounts = [
      { code: '112', name: 'Tiền gửi ngân hàng', rootCode: '112', active: true },
      { code: '1121', name: 'Vietcombank VND', rootCode: '112', parentCode: '112', active: true },
    ];
    testState.lines = {
      bankAccount: '1121',
      from: '2026-12-01',
      to: '2026-12-31',
      lines: SAMPLE_LINES,
      moneyIn: '3500000.35',
      moneyOut: '400000.05',
    };
    testState.matchGroups = SAMPLE_MATCH_GROUPS;

    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['accounts', 'list'], testState.accounts);
    testState.qc.setQueryData(
      ['bank', 'lines', { bankAccount: '1121', period: '2026-12', legalEntityId: testState.legalEntityId }],
      testState.lines,
    );
    testState.qc.setQueryData(
      ['bank', 'matchGroups', { bankAccount: '1121', period: '2026-12', legalEntityId: testState.legalEntityId }],
      testState.matchGroups,
    );
    testState.qc.setQueryData(
      ['bank', 'balanceCheck', { month: '2026-12', bankAccount: '1121', legalEntityId: testState.legalEntityId }],
      { accounts: [] },
    );
    testState.qc.setQueryData(
      ['financeBooksHealth', 'summary', { month: '2026-12', legalEntityId: testState.legalEntityId }],
      { receivedPendingReview: 0, overdueCount: 0 },
    );
  }

  function seedGlobalOrg() {
    testState.qc.clear();
    testState.toastCalls.length = 0;
    testState.slug = 'global-co';
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e2';
    testState.search = { account: '1010', month: '2026-12' };
    testState.org = { id: 'org-g', slug: 'global-co', name: 'Global Co', role: 'owner', localizationPack: 'global', permissions: [] };
    testState.booksEffective = { regime: 'us_gaap', version: '2026.1', fiscalYearEndMonth: 12 };
    testState.accounts = [
      { code: '1010', name: 'Operating USD Bank', rootCode: '1010', active: true },
    ];
    testState.lines = {
      bankAccount: '1010',
      from: '2026-12-01',
      to: '2026-12-31',
      lines: [
        { ...LINE_IN_OPEN, description: 'Wire payment INV-204', amount: '1250.50', balance: '5250.50' },
        { ...LINE_OUT_OPEN, description: 'Cloud hosting fee', amount: '-250.25', balance: '5000.25' },
      ],
      moneyIn: '1250.50',
      moneyOut: '250.25',
    };
    testState.matchGroups = { clean: [], look: [], more: false };

    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(
      ['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }],
      testState.booksEffective,
    );
    testState.qc.setQueryData(
      ['accounts', 'list', { legalEntityId: testState.legalEntityId }],
      testState.accounts,
    );
    testState.qc.setQueryData(
      ['bank', 'lines', { bankAccount: '1010', period: '2026-12', legalEntityId: testState.legalEntityId }],
      testState.lines,
    );
    testState.qc.setQueryData(
      ['bank', 'matchGroups', { bankAccount: '1010', period: '2026-12', legalEntityId: testState.legalEntityId }],
      testState.matchGroups,
    );
    testState.qc.setQueryData(
      ['bank', 'balanceCheck', { month: '2026-12', bankAccount: '1010', legalEntityId: testState.legalEntityId }],
      { accounts: [] },
    );
  }

  beforeEach(() => {
    seedVnOrg();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('SSR: renders search, direction pills, decimal.js KPI strip, polite live region, WCAG 2.5.3 export button, and VN/Global parity', () => {
    const vnHtml = renderStatic(<BankPage />, 'vi', 'VND');
    expect(vnHtml).toContain('data-testid="bank-statement-search-input"');
    expect(vnHtml).toContain('data-testid="bank-direction-filter-group"');
    expect(vnHtml).toContain('data-testid="bank-filter-direction-all"');
    expect(vnHtml).toContain('data-testid="bank-filter-direction-inflow"');
    expect(vnHtml).toContain('data-testid="bank-filter-direction-outflow"');
    expect(vnHtml).toContain('data-testid="bank-statement-summary-strip"');
    expect(vnHtml).toContain('data-testid="bank-kpi-visible-count"');
    expect(vnHtml).toContain('data-testid="bank-kpi-inflow"');
    expect(vnHtml).toContain('data-testid="bank-kpi-outflow"');
    expect(vnHtml).toContain('data-testid="bank-kpi-net"');
    expect(vnHtml).toContain('data-testid="bank-kpi-open"');
    expect(vnHtml).toMatch(/<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="bank-statement-live-status"/);
    expect(vnHtml).toContain('data-testid="bank-statement-export-csv"');
    expect(vnHtml).toContain(`aria-label="Xuất CSV (4 dòng sao kê)"`);
    expect(vnHtml).toContain('accounting-table-region accounting-stacked-cv');

    seedGlobalOrg();
    for (const locale of ['en', 'vi'] as const) {
      const globalHtml = renderStatic(<BankPage />, locale, 'USD');
      expect(globalHtml).toContain('data-testid="bank-statement-summary-strip"');
      expect(globalHtml).toContain('data-testid="bank-statement-export-csv"');
      expect(globalHtml).not.toMatch(/Thông tư 133|Circular 133|\b1121\b|Vietcombank|VCB/);
      if (locale === 'en') {
        expect(globalHtml).toContain('aria-label="Export CSV (2 statement lines)"');
      } else {
        expect(globalHtml).toContain('aria-label="Xuất CSV (2 dòng sao kê)"');
      }
    }
  });

  it('SSR: fails closed on org-switch slug mismatch so stale org lines and CSV export never render', () => {
    // Cached Global org while active route slug switched to another org.
    seedGlobalOrg();
    testState.slug = 'other-vn-org';
    const html = renderStatic(<BankPage />, 'en', 'USD');
    expect(html).not.toContain('data-testid="bank-statement-export-csv"');
    expect(html).not.toContain('data-testid="bank-statement-summary-strip"');
    expect(html).not.toContain('Wire payment INV-204');
  });

  it('mounted DOM: filters by search, direction, and status, updates KPIs, enforces WCAG 2.5.3 in EN & VI, exports CSV, and resets on org/entity switch', async () => {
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
      return 'blob:bank-stmt-export';
    });
    URL.revokeObjectURL = vi.fn();

    const renderPage = async (locale: 'en' | 'vi' = 'en', currency = 'VND') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
              <OrgCurrencyProvider currency={currency}>
                <BankPage />
              </OrgCurrencyProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
    };

    try {
      await renderPage('en', 'VND');

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(4);
      expect(rootNode.querySelector('[data-testid="bank-kpi-visible-count"]')?.textContent).toBe('4 / 4');

      // WCAG 2.5.3 Label in Name on rendered DOM in EN.
      const exportBtnEn = rootNode.querySelector('[data-testid="bank-statement-export-csv"]');
      expect(exportBtnEn).not.toBeNull();
      expect(exportBtnEn?.textContent).toBe(en.bank.statementCsv.exportButton);
      expect(exportBtnEn?.getAttribute('aria-label')?.startsWith(exportBtnEn.textContent)).toBe(true);

      // Search without Vietnamese diacritics by counterparty ("minh anh" -> matches LINE_IN_OPEN).
      const searchInput = rootNode.querySelector('[data-testid="bank-statement-search-input"]');
      expect(searchInput).not.toBeNull();
      await act(async () => {
        setInputValue(searchInput!, 'minh anh');
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(1);
      expect(rootNode.querySelector('[data-testid="bank-kpi-visible-count"]')?.textContent).toBe('1 / 4');

      // Combine with direction = outflow -> filtered empty state + disabled Export CSV + 1-click reset.
      const outflowPill = rootNode.querySelector('[data-testid="bank-filter-direction-outflow"]');
      expect(outflowPill).not.toBeNull();
      await act(async () => {
        clickNode(outflowPill!);
        await flushDom();
      });
      expect(outflowPill?.getAttribute('aria-pressed')).toBe('true');
      expect(rootNode.querySelector('[data-testid="bank-statement-filtered-empty"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="bank-statement-export-csv"]')?.disabled).toBe(true);

      const clearBtn = rootNode.querySelector('[data-testid="bank-statement-clear-filters"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clickNode(clearBtn!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(4);
      expect(rootNode.querySelector('[data-testid="bank-filter-direction-all"]')?.getAttribute('aria-pressed')).toBe('true');

      // Filter by direction = outflow + status = open -> 2 rows, then export CSV.
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="bank-filter-direction-outflow"]')!);
        await flushDom();
      });
      const statusSelect = rootNode.querySelector('[data-testid="bank-status-filter"]');
      expect(statusSelect).not.toBeNull();
      await act(async () => {
        setSelectValue(statusSelect!, 'open');
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(2);
      expect(rootNode.querySelector('[data-testid="bank-kpi-visible-count"]')?.textContent).toBe('2 / 4');

      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="bank-statement-export-csv"]')!);
        await flushDom();
      });
      expect(downloadAnchors).toHaveLength(1);
      expect(downloadAnchors[0]?.download).toBe('vn-demo-bank-statement-2026-12-1121-open-outflow.csv');
      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(BANK_STATEMENT_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('FT-OUT-102');
      expect(csvText).toContain('FT-FEE-103');
      expect(csvText).not.toContain('FT-IN-101');
      expect(rootNode.querySelector('[data-testid="bank-statement-live-status"]')?.textContent).toContain('Exported 2');

      // Error fallback path when download throws.
      URL.createObjectURL = vi.fn(() => {
        throw new Error('blob failed');
      });
      await act(async () => {
        clickNode(rootNode.querySelector('[data-testid="bank-statement-export-csv"]')!);
        await flushDom();
      });
      expect(testState.toastCalls.at(-1)?.kind).toBe('error');
      expect(rootNode.querySelector('[data-testid="bank-statement-live-status"]')?.textContent).toBe(
        en.bank.statementCsv.exportFailed,
      );
      URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
        createdBlobs.push(blob as Blob);
        return 'blob:bank-stmt-export-2';
      });

      // Switch to VI locale and verify WCAG 2.5.3 Label in Name on rendered DOM.
      await renderPage('vi', 'VND');
      const exportBtnVi = rootNode.querySelector('[data-testid="bank-statement-export-csv"]');
      expect(exportBtnVi?.textContent).toBe(viMessages.bank.statementCsv.exportButton);
      expect(exportBtnVi?.getAttribute('aria-label')?.startsWith(exportBtnVi.textContent)).toBe(true);

      // Tenancy switch: switching legalEntityId resets search, direction, and status filters cleanly.
      testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e9';
      testState.qc.setQueryData(
        ['bank', 'lines', { bankAccount: '1121', period: '2026-12', legalEntityId: testState.legalEntityId }],
        testState.lines,
      );
      await renderPage('en', 'VND');
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(4);
      expect(rootNode.querySelector('[data-testid="bank-filter-direction-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect((rootNode.querySelector('[data-testid="bank-statement-search-input"]') as FakeDomNode | null)?.value).toBe('');

      // Tenancy switch: switching org slug fails closed while cached org mismatches, then resets filters cleanly.
      await act(async () => {
        setInputValue(rootNode.querySelector('[data-testid="bank-statement-search-input"]')!, 'FT-IN-101');
        clickNode(rootNode.querySelector('[data-testid="bank-filter-direction-inflow"]')!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(1);

      testState.slug = 'vn-second';
      await renderPage('en', 'VND');
      expect(rootNode.querySelector('[data-testid="bank-statement-export-csv"]')).toBeNull();
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(0);

      testState.org = { id: 'org-vn-2', slug: 'vn-second', name: 'VN Second', role: 'owner', localizationPack: 'vn', permissions: [] };
      testState.qc.setQueryData(['org', 'get'], testState.org);
      await renderPage('en', 'VND');
      expect(rootNode.querySelectorAll('[data-batch-grid-row]')).toHaveLength(4);
      expect(rootNode.querySelector('[data-testid="bank-filter-direction-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect((rootNode.querySelector('[data-testid="bank-statement-search-input"]') as FakeDomNode | null)?.value).toBe('');

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});

describe('Bilingual parity, WCAG 2.5.3, and guardrails (#12344)', () => {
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

  it('maintains 1:1 en/vi key parity across bank.statementFilters, bank.statementSummary, and bank.statementCsv', () => {
    expect(leafKeys(en.bank.statementFilters as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bank.statementFilters as unknown as Record<string, unknown>),
    );
    expect(leafKeys(en.bank.statementSummary as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bank.statementSummary as unknown as Record<string, unknown>),
    );
    expect(leafKeys(en.bank.statementCsv as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bank.statementCsv as unknown as Record<string, unknown>),
    );
  });

  it('satisfies WCAG 2.5.3 Label in Name on Export CSV aria-label verbatim in both EN and VI', () => {
    expect(en.bank.statementCsv.exportAria.startsWith(en.bank.statementCsv.exportButton)).toBe(true);
    expect(viMessages.bank.statementCsv.exportAria.startsWith(viMessages.bank.statementCsv.exportButton)).toBe(true);
  });

  it('enforces SPDX line 1, zero em dashes, zero coworker chat UI, >= 44px targets, and table-region containment', () => {
    const csvLibSrc = readFileSync(resolve(import.meta.dirname, '../src/lib/bank-statement-csv.ts'), 'utf8');
    const testSrc = readFileSync(resolve(import.meta.dirname, './bank-statement-filters-csv.test.tsx'), 'utf8');
    const routeSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/bank.tsx'), 'utf8');

    expect(csvLibSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(testSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);

    for (const [name, src] of [
      ['bank-statement-csv.ts', csvLibSrc],
      ['bank.tsx', routeSrc],
    ] as const) {
      expect(src, name).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|An Nhàn|\u2014/i);
    }

    expect(routeSrc).toContain('useDeferredValue');
    expect(routeSrc).toContain('role="status"');
    expect(routeSrc).toContain('aria-live="polite"');
    expect(routeSrc).toContain('min-h-11');
    expect(routeSrc).toContain('max-md:min-h-11');
    expect(routeSrc).toContain('accounting-table-region accounting-stacked-cv');
  });
});
