// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 13-2 (#12296):
// - Global COA (1010 / 1010.*) bank account parity across bank-feeds.ts, BankMatchedPage,
//   and BankAccountNumbersCard/AddBankNumberDialog with org-switch slug guard and VN 112 preservation
// - Vietnamese-diacritic-insensitive search, status & source filters, exact decimal.js inflow/outflow/net totals
// - Formula-safe raw UTF-8 BOM RFC 4180 CRLF CSV export, filename sanitization, deferred URL.revokeObjectURL
// - Wave 4 smoothness tokens, polite live status region, >= 44px mobile touch targets, vi/en parity, AI-off & Vy-only guardrails.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday, type BankMatchedLine, type LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { ChartAccount } from '../src/lib/accounts.ts';
import {
  bankAccountChoices,
  isInternationalBankAccount,
  isVietnamBankAccount,
} from '../src/lib/bank-feeds.ts';
import {
  BANK_MATCHED_CSV_REVOKE_DELAY_MS,
  BANK_MATCHED_CSV_UTF8_BOM,
  bankMatchedCsvFilename,
  buildBankMatchedCsv,
  classifyBankMatchedSource,
  downloadBankMatchedCsv,
  escapeBankMatchedCsvCell,
  filterBankMatchedLines,
  formatBankMatchedDecimalCell,
  neutralizeBankMatchedCsvFormula,
  normalizeBankMatchedSearchText,
  sanitizeBankMatchedCsvFilename,
  summarizeBankMatchedTotals,
  type BankMatchedCsvLabels,
} from '../src/lib/bank-matched-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'global-co',
  org: null as Record<string, unknown> | null,
  booksEffective: null as Record<string, unknown> | null,
  accounts: [] as ChartAccount[],
  matched: { items: [] as BankMatchedLine[], more: false },
  numbers: [] as Array<Record<string, unknown>>,
  entities: [] as LegalEntity[],
  queryCalls: [] as Array<{ path: string; input: unknown }>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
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
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    entities: [],
  }),
}));

vi.mock('../src/components/two-factor.tsx', () => ({ StepUpDialog: () => null }));

vi.mock('../src/components/form-dialog.tsx', async () => {
  const React = await import('react');
  return {
    useLive: () => ({ current: true }),
    FormDialog: (p: { title: string; submitLabel: string; children: unknown }) =>
      React.createElement('form', { 'aria-label': p.title }, p.children as never, React.createElement('button', { type: 'submit' }, p.submitLabel)),
  };
});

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
      case 'bank.matched':
        return testState.matched;
      case 'bankAccountNumbers.list':
        return testState.numbers;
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
            testState.queryCalls.push({ path: joined, input: opts?.input });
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
    isStepUpRequired: () => false,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BankMatchedPage } = await import('../src/routes/bank-matched.tsx');
const { AddBankNumberDialog, BankAccountNumbersCard } = await import('../src/routes/bank-account-numbers.tsx');

const chart = (
  code: string,
  name: string,
  rootCode: string,
  opts: { parentCode?: string | null; active?: boolean; custom?: boolean } = {},
): ChartAccount => ({
  code,
  name,
  parentCode: opts.parentCode ?? null,
  rootCode,
  active: opts.active ?? true,
  custom: opts.custom ?? false,
});

const GLOBAL_CHART: ChartAccount[] = [
  chart('1000', 'Cash', '1000'),
  chart('1010', 'Bank Account', '1010'),
  chart('1010.USD', 'Operating USD', '1010', { parentCode: '1010', custom: true }),
  chart('1010.OLD', 'Closed Bank', '1010', { parentCode: '1010', active: false, custom: true }),
  chart('1100', 'Accounts Receivable', '1100'),
];

const VN_CHART: ChartAccount[] = [
  chart('111', 'Tiền mặt', '111'),
  chart('112', 'Tiền gửi ngân hàng', '112'),
  chart('1121', 'Tiền Việt Nam', '112', { parentCode: '112' }),
  chart('1121.VCB', 'Vietcombank', '112', { parentCode: '1121', custom: true }),
  chart('1121.OLD', 'Tài khoản cũ', '112', { parentCode: '1121', active: false, custom: true }),
  chart('331', 'Phải trả người bán', '331'),
];

const SAMPLE_ENTITY: LegalEntity = {
  id: '0190a000-0000-7000-8000-000000000001',
  name: 'Global Operations LLC',
  kind: 'company',
  taxCode: null,
  parentId: null,
  isDefault: true,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

function makeMatchedLine(overrides: Partial<BankMatchedLine> & { id: string }): BankMatchedLine {
  return {
    line: {
      id: `line-${overrides.id}`,
      date: '2026-12-10',
      description: 'Chuyển khoản thanh toán hóa đơn ĐH-001',
      amount: '1500000.50',
      balance: '5000000.00',
      reference: `FT2612-${overrides.id}`,
      ambiguous: false,
      importId: '0190a000-0000-7000-8000-000000000010',
      state: { status: 'matched', voucherId: `v-${overrides.id}`, code: `BC-2026-${overrides.id}` },
      ...overrides.line,
    },
    voucher: {
      id: `v-${overrides.id}`,
      code: `BC-2026-${overrides.id}`,
      type: 'bank_credit',
      date: '2026-12-10',
      amount: '1500000.50',
      journalEntryId: `je-${overrides.id}`,
      ...overrides.voucher,
    },
    party: overrides.party !== undefined ? overrides.party : { id: `p-${overrides.id}`, name: 'Công ty TNHH Minh Ánh' },
    proposalId: overrides.proposalId !== undefined ? overrides.proposalId : `prop-${overrides.id}`,
    approvedBy: overrides.approvedBy !== undefined ? overrides.approvedBy : { name: 'Đoàn Minh Tuấn' },
    approvedAt: overrides.approvedAt !== undefined ? overrides.approvedAt : '2026-12-10T09:30:00.000Z',
    matchedBy: overrides.matchedBy !== undefined ? overrides.matchedBy : { kind: 'suggested', reason: 'invoice', invoice: { series: '1C26T', number: '00042' } },
    reversal: overrides.reversal !== undefined ? overrides.reversal : null,
    ...(overrides.linkId ? { linkId: overrides.linkId } : {}),
  };
}

const SAMPLE_ITEMS: BankMatchedLine[] = [
  makeMatchedLine({
    id: '001',
    line: {
      id: 'line-001',
      date: '2026-12-05',
      description: 'Chuyển khoản thanh toán ĐH-01',
      amount: '1000000.10',
      balance: '6000000.10',
      reference: 'FT-IN-001',
      ambiguous: false,
      importId: 'imp-1',
      state: { status: 'matched', voucherId: 'v-001', code: 'BC-2026-001' },
    },
    voucher: { id: 'v-001', code: 'BC-2026-001', type: 'bank_credit', date: '2026-12-05', amount: '1000000.10', journalEntryId: 'je-001' },
    party: { id: 'p-1', name: 'Công ty TNHH Minh Ánh' },
    approvedBy: { name: 'Đoàn Minh Tuấn' },
    matchedBy: { kind: 'suggested', reason: 'invoice', invoice: { series: '1C26T', number: '001' } },
    reversal: null,
  }),
  makeMatchedLine({
    id: '002',
    line: {
      id: 'line-002',
      date: '2026-12-08',
      description: 'Thanh toán tiền điện văn phòng',
      amount: '-300000.05',
      balance: '5700000.05',
      reference: 'FT-OUT-002',
      ambiguous: false,
      importId: 'imp-1',
      state: { status: 'matched', voucherId: 'v-002', code: 'BN-2026-002' },
    },
    voucher: { id: 'v-002', code: 'BN-2026-002', type: 'bank_debit', date: '2026-12-08', amount: '300000.05', journalEntryId: 'je-002' },
    party: { id: 'p-2', name: 'Điện lực TP.HCM' },
    approvedBy: { name: 'Nguyễn Hải Yến' },
    matchedBy: { kind: 'manual' },
    reversal: null,
    linkId: 'link-002',
  }),
  makeMatchedLine({
    id: '003',
    line: {
      id: 'line-003',
      date: '2026-12-12',
      description: 'Hoàn trả đặt cọc khách hàng',
      amount: '-250000.00',
      balance: '5450000.05',
      reference: 'FT-REV-003',
      ambiguous: false,
      importId: 'imp-1',
      state: { status: 'matched', voucherId: 'v-003', code: 'BN-2026-003' },
    },
    voucher: { id: 'v-003', code: 'BN-2026-003', type: 'bank_debit', date: '2026-12-12', amount: '250000.00', journalEntryId: 'je-003' },
    party: { id: 'p-3', name: 'Phạm Quốc Đạt' },
    approvedBy: { name: 'Trần Gia Bảo' },
    matchedBy: { kind: 'manual' },
    reversal: { id: 'rev-003', entryDate: '2026-12-13' },
  }),
];

const EN_CSV_LABELS: BankMatchedCsvLabels = {
  headers: en.bank.matched.csv.headers,
  direction: en.bank.matched.csv.direction,
  source: {
    linked: en.bank.matched.sourceLinked,
    auto: en.bank.matched.sourceAuto,
    manual: en.bank.matched.sourceManual,
  },
  status: {
    posted: en.bank.matched.posted,
    reversed: en.bank.matched.reversed,
  },
  noApprover: en.bank.matched.noApprover,
  howLabel: (item) => (item.linkId ? en.bank.matched.linkedHow : item.matchedBy?.kind === 'suggested' ? 'Suggested' : 'Manual'),
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        {node}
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

describe('Global COA (1010) and VN (112) bankAccountChoices parity (#12296)', () => {
  it('selects 1010 and 1010.* accounts for Global charts while excluding non-bank and inactive accounts', () => {
    expect(isInternationalBankAccount(GLOBAL_CHART[1]!)).toBe(true);
    expect(isInternationalBankAccount(GLOBAL_CHART[2]!)).toBe(true);
    expect(isInternationalBankAccount(chart('10100', 'Other', '10100'))).toBe(false);
    expect(isVietnamBankAccount(VN_CHART[1]!)).toBe(false);
    expect(isVietnamBankAccount(VN_CHART[2]!)).toBe(true);

    // Auto-inferred from Global chart style.
    expect(bankAccountChoices(GLOBAL_CHART).map((a) => a.code)).toEqual(['1010', '1010.USD']);
    // Inactive 1010.OLD included when selected as current or when includeInactive is true.
    expect(bankAccountChoices(GLOBAL_CHART, '1010.OLD').map((a) => a.code)).toEqual(['1010', '1010.USD', '1010.OLD']);
    expect(bankAccountChoices(GLOBAL_CHART, null, { international: true, includeInactive: true }).map((a) => a.code)).toEqual([
      '1010',
      '1010.USD',
      '1010.OLD',
    ]);
    // Explicit international: true never leaks Vietnam 112x accounts.
    expect(bankAccountChoices(VN_CHART, null, { international: true })).toEqual([]);
  });

  it('preserves Vietnam 112 sub-account selection with zero regressions', () => {
    expect(bankAccountChoices(VN_CHART).map((a) => a.code)).toEqual(['1121', '1121.VCB']);
    expect(bankAccountChoices(VN_CHART, '1121.OLD').map((a) => a.code)).toEqual(['1121', '1121.VCB', '1121.OLD']);
    expect(bankAccountChoices([...VN_CHART, ...GLOBAL_CHART], null, { international: false }).map((a) => a.code)).toEqual([
      '1121',
      '1121.VCB',
    ]);
  });
});

describe('bank-matched-csv search, filters, decimal.js totals, and formula-safe CSV export (#12296)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('folds Vietnamese diacritics including đ/Đ and filters across description, reference, voucher, party, and approver', () => {
    expect(normalizeBankMatchedSearchText('  Đoàn Minh   Ánh  ')).toBe('doan minh anh');

    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'chuyen khoan dh-01' }).map((i) => i.voucher.code)).toEqual([
      'BC-2026-001',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'ft-out-002' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-002',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'dien luc' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-002',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'pham quoc dat' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-003',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'doan minh tuan' }).map((i) => i.voucher.code)).toEqual([
      'BC-2026-001',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { query: 'bn-2026-003' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-003',
    ]);
  });

  it('classifies sources and filters accurately by status and source', () => {
    expect(classifyBankMatchedSource(SAMPLE_ITEMS[0]!)).toBe('auto');
    expect(classifyBankMatchedSource(SAMPLE_ITEMS[1]!)).toBe('linked');
    expect(classifyBankMatchedSource(SAMPLE_ITEMS[2]!)).toBe('manual');
    expect(classifyBankMatchedSource({ matchedBy: null })).toBe('manual');

    expect(filterBankMatchedLines(SAMPLE_ITEMS, { status: 'posted' }).map((i) => i.voucher.code)).toEqual([
      'BC-2026-001',
      'BN-2026-002',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { status: 'reversed' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-003',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { source: 'linked' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-002',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { source: 'auto' }).map((i) => i.voucher.code)).toEqual([
      'BC-2026-001',
    ]);
    expect(filterBankMatchedLines(SAMPLE_ITEMS, { source: 'manual' }).map((i) => i.voucher.code)).toEqual([
      'BN-2026-003',
    ]);
  });

  it('computes exact decimal.js inflow/outflow/net totals excluding reversed rows without float drift', () => {
    const totals = summarizeBankMatchedTotals(SAMPLE_ITEMS);
    expect(totals).toEqual({
      totalCount: 3,
      postedCount: 2,
      reversedCount: 1,
      inflow: '1000000.1',
      outflow: '300000.05',
      net: '700000.05',
    });

    // Classic JS float trap: 0.1 + 0.2 - 0.3 must be exact '0' and 999999999999.99 + 0.01 exact.
    const precisionItems = [
      makeMatchedLine({ id: 'p1', line: { ...SAMPLE_ITEMS[0]!.line, amount: '0.10' }, reversal: null }),
      makeMatchedLine({ id: 'p2', line: { ...SAMPLE_ITEMS[0]!.line, amount: '0.20' }, reversal: null }),
      makeMatchedLine({ id: 'p3', line: { ...SAMPLE_ITEMS[0]!.line, amount: '-0.30' }, reversal: null }),
    ];
    expect(summarizeBankMatchedTotals(precisionItems)).toEqual({
      totalCount: 3,
      postedCount: 3,
      reversedCount: 0,
      inflow: '0.3',
      outflow: '0.3',
      net: '0',
    });

    const negativeNetItems = [
      makeMatchedLine({ id: 'n1', line: { ...SAMPLE_ITEMS[0]!.line, amount: '100.25' }, reversal: null }),
      makeMatchedLine({ id: 'n2', line: { ...SAMPLE_ITEMS[0]!.line, amount: '-250.75' }, reversal: null }),
    ];
    expect(summarizeBankMatchedTotals(negativeNetItems).net).toBe('-150.5');
  });

  it('neutralizes raw and masked formula triggers and formats canonical decimal cells', () => {
    for (const payload of [
      '=SUM(A1:A10)',
      '+CMD|\' /C calc\'!A0',
      '-1+1',
      '@SUM(1,2)',
      '\t=1+1',
      '\r=1+1',
      '   =HYPERLINK("https://evil.test")',
      '\u200B=1+1',
      '\uFEFF+1+1',
      '\u202E-2+2',
      '\u0007@IMPORTXML()',
    ]) {
      expect(neutralizeBankMatchedCsvFormula(payload).startsWith("'"), `failed for ${JSON.stringify(payload)}`).toBe(
        true,
      );
    }

    expect(neutralizeBankMatchedCsvFormula('Normal transfer text')).toBe('Normal transfer text');
    expect(escapeBankMatchedCsvCell('He said "hi", ok;now')).toBe('"He said ""hi"", ok;now"');
    expect(formatBankMatchedDecimalCell('1250000.5000')).toBe('1250000.5');
    expect(formatBankMatchedDecimalCell('-400000.00', { unsigned: true })).toBe('400000');
    expect(formatBankMatchedDecimalCell('-400000.00')).toBe('-400000');
    expect(formatBankMatchedDecimalCell('-0.00')).toBe('0');
    expect(formatBankMatchedDecimalCell('=1+1')).toBe('"\'=1+1"');
    expect(formatBankMatchedDecimalCell('-SUM(A1)')).toBe('"\'-SUM(A1)"');
  });

  it('builds raw UTF-8 BOM RFC 4180 CRLF CSV with neutralized formula cells and sanitizes filenames', () => {
    const evilItem = makeMatchedLine({
      id: 'evil',
      line: {
        ...SAMPLE_ITEMS[0]!.line,
        description: '\u200B=HYPERLINK("https://evil.test","click")',
        reference: '+REF-99',
        amount: '-12500.50',
      },
      party: { id: 'p-evil', name: '@Evil Corp, "LLC"' },
      approvedBy: { name: '\t=Approver' },
    });

    const csv = buildBankMatchedCsv([evilItem], EN_CSV_LABELS);
    expect(csv.startsWith(BANK_MATCHED_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"\'\u200B=HYPERLINK(""https://evil.test"",""click"")"');
    expect(lines[1]).toContain('"\'+REF-99"');
    expect(lines[1]).toContain(',12500.5,-12500.5,');
    expect(lines[1]).toContain('"\'@Evil Corp, ""LLC"""');
    expect(lines[1]).toContain('"\'\t=Approver"');

    expect(
      bankMatchedCsvFilename({
        orgSlug: '../../Global Org! 2026',
        period: '2026-12',
        bankAccount: '1010.USD',
        status: 'posted',
        source: 'auto',
      }),
    ).toBe('global-org-2026-bank-matched-2026-12-1010-usd-posted-auto.csv');
    expect(
      bankMatchedCsvFilename({
        orgSlug: 'global-co',
        period: '2026-12',
        bankAccount: '1010',
        partial: true,
      }),
    ).toBe('global-co-bank-matched-2026-12-1010-partial.csv');
    expect(sanitizeBankMatchedCsvFilename('CON.csv')).toBe('_con.csv');
    expect(sanitizeBankMatchedCsvFilename('..\\..\\bad\u202Ename\x00.csv')).toBe('badname.csv');
  });

  it('defers URL.revokeObjectURL cleanup on CSV download and revokes immediately if click fails', async () => {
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
      const u = `blob:test-${createdUrls.length + 1}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const ok = downloadBankMatchedCsv('../evil/test.csv', `${BANK_MATCHED_CSV_UTF8_BOM}a\r\n`);
      expect(ok).toBe(true);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]?.download).toBe('evil-test.csv');
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(BANK_MATCHED_CSV_REVOKE_DELAY_MS - 1);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revokedUrls).toEqual(['blob:test-1']);

      // Failure path: if anchor.click() throws, object URL must be revoked immediately.
      vi.spyOn(document, 'createElement').mockImplementationOnce(((tag: string) => {
        const el = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
        el.click = () => {
          throw new Error('click blocked');
        };
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);
      expect(() => downloadBankMatchedCsv('fail.csv', 'x')).toThrow('click blocked');
      expect(revokedUrls).toEqual(['blob:test-1', 'blob:test-2']);
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
      await dom.teardownScopedDom();
    }
  });
});

describe('BankMatchedPage & BankAccountNumbersCard Global COA (1010) SSR and mounted DOM (#12296)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.queryCalls.length = 0;
    testState.slug = 'global-co';
    testState.org = { id: 'org-g', slug: 'global-co', name: 'Global Co', role: 'owner', localizationPack: 'global' };
    testState.booksEffective = { regime: 'us_gaap', version: '2026.1', fiscalYearEndMonth: 12 };
    testState.accounts = GLOBAL_CHART;
    testState.matched = { items: SAMPLE_ITEMS, more: false };
    testState.numbers = [];
    testState.entities = [SAMPLE_ENTITY];
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('BankMatchedPage shows 1010 / 1010.USD bank accounts for Global orgs and 112x for VN orgs', () => {
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: SAMPLE_ENTITY.id }], testState.booksEffective);
    testState.qc.setQueryData(['accounts', 'list', { legalEntityId: SAMPLE_ENTITY.id }], GLOBAL_CHART);
    testState.qc.setQueryData(
      ['bank', 'matched', { period: vietnamToday().slice(0, 7), legalEntityId: SAMPLE_ENTITY.id }],
      testState.matched,
    );

    const globalHtml = renderStatic(<BankMatchedPage />, 'en');
    expect(globalHtml).toContain('1010 Bank Account');
    expect(globalHtml).toContain('1010.USD Operating USD');
    expect(globalHtml).not.toContain('1121');
    expect(globalHtml).toContain('data-testid="bank-matched-summary-strip"');
    expect(globalHtml).toContain('data-testid="bank-matched-export-csv"');

    // VN org keeps 112 behavior cleanly.
    testState.qc.clear();
    testState.slug = 'vn-co';
    testState.org = { id: 'org-vn', slug: 'vn-co', name: 'VN Co', role: 'owner', localizationPack: 'vn' };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['accounts', 'list'], VN_CHART);
    const vnHtml = renderStatic(<BankMatchedPage />, 'vi');
    expect(vnHtml).toContain('1121 Tiền Việt Nam');
    expect(vnHtml).toContain('1121.VCB Vietcombank');
    expect(vnHtml).not.toContain('>112 Tiền gửi ngân hàng<');
    expect(vnHtml).not.toContain('1010 Bank Account');
  });

  it('enforces org-switch slug guard when cached org slug mismatches active route slug (both Global -> VN and VN -> Global)', () => {
    // Cached Global org while switched to a VN slug must not leak 1010 or old matched rows.
    testState.slug = 'vn-other';
    testState.org = { id: 'org-g', slug: 'global-co', name: 'Global Co', role: 'owner', localizationPack: 'global' };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['accounts', 'list', { legalEntityId: SAMPLE_ENTITY.id }], GLOBAL_CHART);
    testState.qc.setQueryData(
      ['bank', 'matched', { period: vietnamToday().slice(0, 7), legalEntityId: SAMPLE_ENTITY.id }],
      testState.matched,
    );

    const html = renderStatic(<BankMatchedPage />, 'en');
    expect(html).not.toContain('1010 Bank Account');
    expect(html).not.toContain('BC-2026-001');
    expect(html).toContain('data-testid="bank-matched-skeleton"');

    // Cached VN org while switched to a Global slug must not leak 1121 or old VN matched rows.
    testState.qc.clear();
    testState.slug = 'global-new';
    testState.org = { id: 'org-vn', slug: 'vn-co', name: 'VN Co', role: 'owner', localizationPack: 'vn' };
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['accounts', 'list'], VN_CHART);
    testState.qc.setQueryData(
      ['bank', 'matched', { period: vietnamToday().slice(0, 7), legalEntityId: SAMPLE_ENTITY.id }],
      testState.matched,
    );

    const vnToGlobalHtml = renderStatic(<BankMatchedPage />, 'en');
    expect(vnToGlobalHtml).not.toContain('1121');
    expect(vnToGlobalHtml).not.toContain('BC-2026-001');
    expect(vnToGlobalHtml).toContain('data-testid="bank-matched-skeleton"');
  });

  it('AddBankNumberDialog & BankAccountNumbersCard list 1010 / 1010.USD for Global orgs and keep VN 112 unchanged', () => {
    const globalDialogHtml = renderStatic(
      <AddBankNumberDialog
        bankAccounts={GLOBAL_CHART}
        entities={[SAMPLE_ENTITY]}
        numbers={[]}
        international
        onClose={() => undefined}
      />,
      'en',
    );
    expect(globalDialogHtml).toContain('1010 · Bank Account');
    expect(globalDialogHtml).toContain('1010.USD · Operating USD');
    expect(globalDialogHtml).not.toContain('1010.OLD');
    expect(globalDialogHtml).not.toContain('1000 · Cash');

    // Empty Global chart shows international 1010 guidance.
    const emptyGlobalHtml = renderStatic(
      <AddBankNumberDialog
        bankAccounts={[chart('1000', 'Cash', '1000')]}
        entities={[SAMPLE_ENTITY]}
        numbers={[]}
        international
        onClose={() => undefined}
      />,
      'en',
    );
    expect(emptyGlobalHtml).toContain(en.bankAccountNumbers.noBankAccountsIntl);

    // Card itself renders cleanly for Global org without crashing.
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['bankAccountNumbers', 'list'], []);
    testState.qc.setQueryData(['legalEntities', 'list'], [SAMPLE_ENTITY]);
    testState.qc.setQueryData(['accounts', 'list', { legalEntityId: SAMPLE_ENTITY.id }], GLOBAL_CHART);
    const cardHtml = renderStatic(<BankAccountNumbersCard canManage isGlobal orgSlug="global-co" />, 'en');
    expect(cardHtml).toContain(en.bankAccountNumbers.title);

    // VN dialog unchanged.
    const vnDialogHtml = renderStatic(
      <AddBankNumberDialog
        bankAccounts={VN_CHART}
        entities={[SAMPLE_ENTITY]}
        numbers={[]}
        international={false}
        onClose={() => undefined}
      />,
      'vi',
    );
    expect(vnDialogHtml).toContain('1121 · Tiền Việt Nam');
    expect(vnDialogHtml).toContain('1121.VCB · Vietcombank');
    expect(vnDialogHtml).not.toContain('112 · Tiền gửi ngân hàng');
  });

  it('mounted DOM: filters by Vietnamese diacritic-free search, status, and source, updates totals & live region, and exports CSV', async () => {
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
      return 'blob:matched-export';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <BankMatchedPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelectorAll('[data-testid="matched-line"]')).toHaveLength(3);
      expect(rootNode.querySelector('[data-testid="bank-matched-reversed-disclosure"]')?.textContent).toContain('1 reversed');
      const liveRegion = rootNode.querySelector('[data-testid="bank-matched-live-status"]');
      expect(liveRegion?.getAttribute('role')).toBe('status');
      expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
      expect(liveRegion?.textContent).toContain('3 of 3');

      // Search without Vietnamese diacritics ("doan minh" -> matches "Đoàn Minh Tuấn").
      const searchInput = rootNode.querySelector('[data-testid="bank-matched-search-input"]');
      expect(searchInput).not.toBeNull();
      await act(async () => {
        setInputValue(searchInput!, 'doan minh');
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="matched-line"]')).toHaveLength(1);
      expect(rootNode.querySelector('[data-testid="bank-matched-count-summary"]')?.textContent).toContain('1 of 3');
      expect(rootNode.querySelector('[data-testid="bank-matched-reversed-disclosure"]')).toBeNull();

      // Clear filters restores all 3 rows.
      const clearBtn = rootNode.querySelector('[data-testid="bank-matched-clear-filters"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clickNode(clearBtn!);
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="matched-line"]')).toHaveLength(3);

      // Filter by status = reversed.
      const statusSelect = rootNode.querySelector('[data-testid="bank-matched-status-filter"]');
      expect(statusSelect).not.toBeNull();
      await act(async () => {
        setSelectValue(statusSelect!, 'reversed');
        await flushDom();
      });
      expect(rootNode.querySelectorAll('[data-testid="matched-line"]')).toHaveLength(1);
      expect(rootNode.textContent).toContain('BN-2026-003');

      // Combine with source = auto -> filtered empty state.
      const sourceSelect = rootNode.querySelector('[data-testid="bank-matched-source-filter"]');
      expect(sourceSelect).not.toBeNull();
      await act(async () => {
        setSelectValue(sourceSelect!, 'auto');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="bank-matched-filtered-empty"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="bank-matched-export-csv"]')?.disabled).toBe(true);

      // Clear and click Export CSV.
      const clearAgain = rootNode.querySelector('[data-testid="bank-matched-clear-filters"]');
      await act(async () => {
        clickNode(clearAgain!);
        await flushDom();
      });
      const exportBtn = rootNode.querySelector('[data-testid="bank-matched-export-csv"]');
      expect(exportBtn).not.toBeNull();
      expect(exportBtn?.getAttribute('aria-label')?.startsWith(exportBtn.textContent)).toBe(true);
      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      const lastDownloadAnchor = downloadAnchors.at(-1);
      expect(lastDownloadAnchor?.download).toContain('global-co-bank-matched-');
      expect(lastDownloadAnchor?.download?.endsWith('.csv')).toBe(true);
      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(BANK_MATCHED_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('BC-2026-001');
      expect(csvText).toContain('BN-2026-002');
      expect(csvText).toContain('BN-2026-003');
      expect(rootNode.querySelector('[data-testid="bank-matched-live-status"]')?.textContent).toContain('Exported 3');

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });

  it('mounted DOM: discloses 500-row cap (more: true) on summary strip, filtered-empty state, and -partial CSV export', async () => {
    testState.matched = { items: SAMPLE_ITEMS, more: true };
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
      return 'blob:matched-partial-export';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <BankMatchedPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="bank-matched-more-alert"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="bank-matched-partial-note"]')?.textContent).toContain('first 3 loaded lines');
      expect(rootNode.querySelector('[data-testid="bank-matched-count-summary"]')?.textContent).toContain('partial');
      expect(rootNode.querySelector('[data-testid="bank-matched-live-status"]')?.textContent).toContain('partial');

      // Even when client-side filters match 0 rows, the 500-row truncation alert remains visible.
      const searchInput = rootNode.querySelector('[data-testid="bank-matched-search-input"]');
      await act(async () => {
        setInputValue(searchInput!, 'no-such-voucher-anywhere');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="bank-matched-filtered-empty"]')).not.toBeNull();
      expect(rootNode.querySelector('[data-testid="bank-matched-more-alert"]')).not.toBeNull();

      // Clear search and export partial CSV -> filename includes -partial.csv and live status announces partial export.
      const clearBtn = rootNode.querySelector('[data-testid="bank-matched-clear-filters"]');
      await act(async () => {
        clickNode(clearBtn!);
        await flushDom();
      });
      const exportBtn = rootNode.querySelector('[data-testid="bank-matched-export-csv"]');
      expect(exportBtn?.textContent).toBe(en.bank.matched.exportCsvPartial);
      expect(exportBtn?.getAttribute('aria-label')?.startsWith(en.bank.matched.exportCsvPartial)).toBe(true);
      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(downloadAnchors.at(-1)?.download?.endsWith('-partial.csv')).toBe(true);
      expect(createdBlobs).toHaveLength(1);
      expect(rootNode.querySelector('[data-testid="bank-matched-live-status"]')?.textContent).toContain('partial CSV');

      await act(async () => {
        root.unmount();
      });
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});

describe('Bilingual parity and guardrails (#12296)', () => {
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

  it('maintains 100% en/vi key parity for bank.matched, bankAccountNumbers, and bankFeeds', () => {
    expect(leafKeys(en.bank.matched as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bank.matched as unknown as Record<string, unknown>),
    );
    expect(leafKeys(en.bankAccountNumbers as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bankAccountNumbers as unknown as Record<string, unknown>),
    );
    expect(leafKeys(en.bankFeeds as unknown as Record<string, unknown>)).toEqual(
      leafKeys(viMessages.bankFeeds as unknown as Record<string, unknown>),
    );
  });

  it('satisfies WCAG 2.5.3 Label in Name on CSV export aria-labels across en and vi (normal and partial)', () => {
    expect(en.bank.matched.exportCsvAria.startsWith(en.bank.matched.exportCsv)).toBe(true);
    expect(en.bank.matched.exportCsvPartialAria.startsWith(en.bank.matched.exportCsvPartial)).toBe(true);
    expect(viMessages.bank.matched.exportCsvAria.startsWith(viMessages.bank.matched.exportCsv)).toBe(true);
    expect(viMessages.bank.matched.exportCsvPartialAria.startsWith(viMessages.bank.matched.exportCsvPartial)).toBe(true);
  });

  it('enforces AGPL vendor neutrality, Vy-only coworker rule, >= 44px mobile targets, and zero em dashes', () => {
    const files = [
      resolve(import.meta.dirname, '../src/lib/bank-feeds.ts'),
      resolve(import.meta.dirname, '../src/lib/bank-matched-csv.ts'),
      resolve(import.meta.dirname, '../src/routes/bank-matched.tsx'),
      resolve(import.meta.dirname, '../src/routes/bank-account-numbers.tsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), file).toBe(true);
      expect(src, file).not.toMatch(/Hỏi Ly|Ask Ly|An Nhàn|\u2014/);
    }
    const matchedSrc = readFileSync(resolve(import.meta.dirname, '../src/routes/bank-matched.tsx'), 'utf8');
    expect(matchedSrc).toContain('max-md:min-h-11');
    expect(matchedSrc).toContain('pointer-coarse:min-h-11');
    expect(matchedSrc).toContain('role="status" aria-live="polite"');
  });
});
