// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 22-1 (#12785):
// - Mutual AR/AP Debt Offset Global parity (VN 131/331 vs Global 1100/2000 across USD/EUR/GBP/JPY/KWD)
// - Deterministic decimal.js Netting KPI summary and bounded partial-offset validation honoring CURRENCY_MINOR_UNITS
// - Formula-safe UTF-8 BOM RFC 4180 CRLF Candidate Audit CSV export + deferred object URL revocation
// - Fail-closed orgMatchesSlug guard and [slug, legalEntityId] state reset
// - WCAG 2.5.3 verbatim visible-text prefix in EN/VI, >=44px (min-h-11) controls, 1:1 i18n parity, AI-off & zero-chat guardrails.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountingRegime,
  DebtOffsetCandidate,
  DebtOffsetCandidates,
  DebtOffsetProposeInput,
  JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { LOCALE_CHUNK_SPECS } from '../src/i18n/chunk-manifest.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEBT_OFFSET_CSV_REVOKE_DELAY_MS,
  DEBT_OFFSET_CSV_UTF8_BOM,
  buildDebtOffsetCandidatesCsv,
  debtOffsetCsvFilename,
  debtOffsetMinorUnits,
  downloadDebtOffsetCsv,
  escapeDebtOffsetCsvCell,
  formatDebtOffsetDecimalCell,
  formatInitialOffsetAmount,
  neutralizeDebtOffsetCsvFormula,
  reformatOffsetAmountOnLocaleChange,
  resolveDebtOffsetAccounts,
  sanitizeDebtOffsetCsvFilename,
  summarizeDebtOffsetCandidates,
  validatePartialOffsetAmount,
  type DebtOffsetCsvLabels,
} from '../src/lib/debt-offset-csv.ts';
import type { JournalCopy } from '../src/lib/journal-voucher.ts';
import { formatMoney } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: null as Record<string, unknown> | null,
  booksEffective: null as { regime: AccountingRegime } | null,
  candidatesData: null as DebtOffsetCandidates | null,
  candidatesError: null as Error | null,
  proposeCalls: [] as DebtOffsetProposeInput[],
  proposeResponse: null as JournalVoucherRequest | null,
  proposeError: null as Error | null,
  openedVoucherCopies: [] as JournalCopy[],
  toasts: [] as Array<{ message: string; tone: string }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone = 'success') => {
    testState.toasts.push({ message, tone });
    return testState.toasts.length;
  },
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  SAFETY_POLL_MS: 120_000,
  pollEvery: () => false,
}));

vi.mock('../src/routes/journal-voucher.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    JournalVoucherFormPanel: ({
      slug,
      copyFrom,
      onClose,
    }: {
      slug: string;
      copyFrom?: JournalCopy;
      onClose: () => void;
    }) => {
      if (copyFrom) testState.openedVoucherCopies.push(copyFrom);
      return h(
        'div',
        { 'data-testid': 'mock-journal-voucher-panel', 'data-slug': slug },
        h('span', { 'data-testid': 'mock-voucher-desc' }, copyFrom?.description ?? ''),
        h('span', { 'data-testid': 'mock-voucher-lines' }, JSON.stringify(copyFrom?.lines ?? [])),
        h('button', { type: 'button', onClick: onClose, 'data-testid': 'mock-voucher-close' }, 'Close'),
      );
    },
  };
});

// Stand-in for @ludy/ui Dialog in FakeDomNode (Base UI portals to body).
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      h('div', { 'data-mock-dialog': open ? 'open' : 'closed' }, open ? children : null),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  return {
    orpc: {
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'],
            queryFn: async () => testState.org,
          }),
        },
      },
      booksRegime: {
        effective: {
          queryOptions: (opts?: { input?: unknown }) => ({
            queryKey: ['booksRegime', 'effective', opts?.input ?? {}],
            queryFn: async () => testState.booksEffective,
          }),
        },
      },
      financeDebtOffset: {
        candidates: {
          queryOptions: (opts?: { input?: unknown }) => ({
            queryKey: ['financeDebtOffset', 'candidates', opts?.input ?? {}],
            queryFn: async () => {
              if (testState.candidatesError) throw testState.candidatesError;
              return testState.candidatesData;
            },
          }),
        },
        propose: {
          mutationOptions: () => ({
            mutationFn: async (input: DebtOffsetProposeInput) => {
              testState.proposeCalls.push(input);
              if (testState.proposeError) throw testState.proposeError;
              return testState.proposeResponse!;
            },
          }),
        },
      },
    },
    client: {},
    queryClient: testState.qc,
    apiFetch: () => undefined,
    getCurrentOrg: () => null,
    errorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error ?? ''),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DebtOffsetAdvancePanel } = await import('../src/components/debt-offset-advance-panel.tsx');

const ENTITY_1 = '0190a000-0000-7000-8000-000000000001';
const ENTITY_2 = '0190a000-0000-7000-8000-000000000002';
const PARTY_1 = '0190a000-0000-7000-8000-000000000101';
const PARTY_2 = '0190a000-0000-7000-8000-000000000102';

const SAMPLE_GLOBAL_CANDIDATES: DebtOffsetCandidate[] = [
  {
    partyId: PARTY_1,
    partyName: 'Northwind Trading LLC',
    open131: '1500.25',
    open331: '900.10',
    offsetable: '900.10',
  },
  {
    partyId: PARTY_2,
    partyName: '=CMD|"/C calc"!A0',
    open131: '400.20',
    open331: '650.50',
    offsetable: '400.20',
  },
];

const SAMPLE_VN_CANDIDATES: DebtOffsetCandidate[] = [
  {
    partyId: PARTY_1,
    partyName: 'Công ty TNHH Minh Phát',
    open131: '25000000',
    open331: '15000000',
    offsetable: '15000000',
  },
];

const SAMPLE_CSV_LABELS: DebtOffsetCsvLabels = {
  headers: {
    asOf: 'As-of date',
    partyId: 'Counterparty ID',
    partyName: 'Counterparty',
    receivableAccount: 'Receivable account',
    openReceivable: 'Open receivable',
    payableAccount: 'Payable account',
    openPayable: 'Open payable',
    maxOffsetable: 'Maximum offsetable',
    remainingReceivable: 'Remaining receivable after max offset',
    remainingPayable: 'Remaining payable after max offset',
    currency: 'Currency',
    notes: 'Notes',
  },
  truncatedRowLabel: 'Notice: truncated list',
  truncatedNote: 'Only the first 2 counterparties were exported due to the query cap.',
};

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeysAndPlaceholders(
  obj: Record<string, unknown>,
  prefix = '',
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      const placeholders = [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
        .map((m) => m[1]!)
        .sort();
      out.set(full, placeholders);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [k, v] of collectLeafKeysAndPlaceholders(value as Record<string, unknown>, full)) {
        out.set(k, v);
      }
    }
  }
  return out;
}

describe('debt-offset-csv pure helpers (#12785)', () => {
  it('resolves canonical regime COA pairs matching modules/finance/src/debt-offset.ts', () => {
    expect(resolveDebtOffsetAccounts({ regime: 'tt133' })).toEqual({ receivable: '131', payable: '331' });
    expect(resolveDebtOffsetAccounts({ regime: 'tt99' })).toEqual({ receivable: '131', payable: '331' });
    expect(resolveDebtOffsetAccounts({ regime: 'us_gaap' })).toEqual({ receivable: '1100', payable: '2000' });
    expect(resolveDebtOffsetAccounts({ regime: 'uk_gaap' })).toEqual({ receivable: '1100', payable: '2000' });
    expect(resolveDebtOffsetAccounts({ regime: 'ifrs_sme' })).toEqual({ receivable: '1100', payable: '2000' });
    expect(resolveDebtOffsetAccounts({ isGlobalPack: true })).toEqual({ receivable: '1100', payable: '2000' });
    expect(resolveDebtOffsetAccounts({ isGlobalPack: false })).toEqual({ receivable: '131', payable: '331' });
  });

  it('respects CURRENCY_MINOR_UNITS across 0dp, 2dp, 3dp, and 4dp currencies', () => {
    expect(debtOffsetMinorUnits('VND')).toBe(0);
    expect(debtOffsetMinorUnits('JPY')).toBe(0);
    expect(debtOffsetMinorUnits('KRW')).toBe(0);
    expect(debtOffsetMinorUnits('USD')).toBe(2);
    expect(debtOffsetMinorUnits('EUR')).toBe(2);
    expect(debtOffsetMinorUnits('GBP')).toBe(2);
    expect(debtOffsetMinorUnits('KWD')).toBe(3);
    expect(debtOffsetMinorUnits('BHD')).toBe(3);
    expect(debtOffsetMinorUnits('CLF')).toBe(4);
    expect(debtOffsetMinorUnits('')).toBe(0);
  });

  it('computes deterministic decimal.js KPI netting totals with zero float drift', () => {
    const kpi = summarizeDebtOffsetCandidates([
      { partyId: PARTY_1, partyName: 'A', open131: '0.10', open331: '0.30', offsetable: '0.10' },
      { partyId: PARTY_2, partyName: 'B', open131: '0.20', open331: '0.50', offsetable: '0.20' },
    ]);
    expect(kpi).toEqual({
      candidateCount: 2,
      totalOpenReceivable: '0.3',
      totalOpenPayable: '0.8',
      totalMaxOffsetable: '0.3',
      cashConserved: '0.3',
      remainingReceivable: '0',
      remainingPayable: '0.5',
    });

    const kwdKpi = summarizeDebtOffsetCandidates([
      { partyId: PARTY_1, partyName: 'Kuwait Co', open131: '1234.375', open331: '900.125', offsetable: '900.125' },
      { partyId: PARTY_2, partyName: 'Gulf Co', open131: '500.625', open331: '600.875', offsetable: '500.625' },
    ]);
    expect(kwdKpi.totalOpenReceivable).toBe('1735');
    expect(kwdKpi.totalOpenPayable).toBe('1501');
    expect(kwdKpi.totalMaxOffsetable).toBe('1400.75');
    expect(kwdKpi.cashConserved).toBe('1400.75');
    expect(kwdKpi.remainingReceivable).toBe('334.25');
    expect(kwdKpi.remainingPayable).toBe('100.25');
  });

  it('validates bounded partial-offset amounts in (0, offsetable] respecting CURRENCY_MINOR_UNITS', () => {
    const usdCandidate = { open131: '1500.25', open331: '900.10', offsetable: '900.10' };
    expect(validatePartialOffsetAmount({ rawInput: '', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'empty' });
    expect(validatePartialOffsetAmount({ rawInput: '0', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'must_be_positive' });
    expect(validatePartialOffsetAmount({ rawInput: '-10', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'invalid_format' });
    expect(validatePartialOffsetAmount({ rawInput: '900.11', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'exceeds_max' });
    expect(validatePartialOffsetAmount({ rawInput: '100.125', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'too_many_decimals', maxDecimals: 2 });
    expect(validatePartialOffsetAmount({ rawInput: '450.05', candidate: usdCandidate, currency: 'USD', locale: 'en' }))
      .toEqual({
        ok: true,
        canonical: '450.05',
        isFullOffset: false,
        remainingReceivable: '1050.2',
        remainingPayable: '450.05',
      });
    expect(validatePartialOffsetAmount({ rawInput: '900,10', candidate: usdCandidate, currency: 'USD', locale: 'vi' }))
      .toEqual({
        ok: true,
        canonical: '900.1',
        isFullOffset: true,
        remainingReceivable: '600.15',
        remainingPayable: '0',
      });

    // 0-decimal currencies (VND / JPY) reject decimal fractions.
    const jpyCandidate = { open131: '500000', open331: '300000', offsetable: '300000' };
    expect(validatePartialOffsetAmount({ rawInput: '1000.5', candidate: jpyCandidate, currency: 'JPY', locale: 'en' }))
      .toEqual({ ok: false, reason: 'too_many_decimals', maxDecimals: 0 });
    expect(validatePartialOffsetAmount({ rawInput: '150,000', candidate: jpyCandidate, currency: 'JPY', locale: 'en' }))
      .toEqual({
        ok: true,
        canonical: '150000',
        isFullOffset: false,
        remainingReceivable: '350000',
        remainingPayable: '150000',
      });

    // 3-decimal currencies (KWD) allow 3dp and reject 4dp.
    const kwdCandidate = { open131: '200.500', open331: '150.375', offsetable: '150.375' };
    expect(validatePartialOffsetAmount({ rawInput: '100.125', candidate: kwdCandidate, currency: 'KWD', locale: 'en' }))
      .toEqual({
        ok: true,
        canonical: '100.125',
        isFullOffset: false,
        remainingReceivable: '100.375',
        remainingPayable: '50.25',
      });
    expect(validatePartialOffsetAmount({ rawInput: '100.1255', candidate: kwdCandidate, currency: 'KWD', locale: 'en' }))
      .toEqual({ ok: false, reason: 'too_many_decimals', maxDecimals: 3 });

    // Initial formatting floors down so default never exceeds max or violates minor units.
    expect(formatInitialOffsetAmount('900.109', 'USD', 'en')).toBe('900.1');
    expect(formatInitialOffsetAmount('900.109', 'USD', 'vi')).toBe('900,1');
    expect(formatInitialOffsetAmount('15000000', 'VND', 'vi')).toBe('15000000');

    // Locale switch reformatting keeps numeric meaning intact.
    expect(reformatOffsetAmountOnLocaleChange('1.250,5', 'vi', 'en', 'EUR')).toEqual({
      text: '1,250.5',
      locale: 'en',
    });
    expect(reformatOffsetAmountOnLocaleChange('1,250.5', 'en', 'vi', 'EUR')).toEqual({
      text: '1.250,5',
      locale: 'vi',
    });
  });

  it('neutralizes formula injection including whitespace, newlines, and invisible Unicode in CSV', () => {
    const payloads = [
      '=SUM(A1:A5)',
      '+1+1',
      '-2+3',
      '@HYPERLINK("http://evil")',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =CMD|"/C calc"!A0',
      '\u200B=1+1',
      '\uFEFF+SUM(A1)',
      '\u3164@IMPORTXML("http://evil","/")',
      '\u0007-1+1',
      '\u2800=2*2',
    ];
    for (const payload of payloads) {
      const neutralized = neutralizeDebtOffsetCsvFormula(payload);
      expect(neutralized.startsWith("'"), `failed to neutralize ${JSON.stringify(payload)}`).toBe(true);
      const escaped = escapeDebtOffsetCsvCell(payload);
      expect(escaped.startsWith('"\'')).toBe(true);
      expect(escaped.endsWith('"')).toBe(true);
    }

    expect(neutralizeDebtOffsetCsvFormula('Northwind Trading LLC')).toBe('Northwind Trading LLC');
    expect(formatDebtOffsetDecimalCell('1250.50')).toBe('1250.5');
    expect(formatDebtOffsetDecimalCell('=1+1')).toBe('"\'=1+1"');

    const csv = buildDebtOffsetCandidatesCsv({
      data: {
        asOf: '2026-12-25',
        candidates: SAMPLE_GLOBAL_CANDIDATES,
        truncated: true,
      },
      accounts: { receivable: '1100', payable: '2000' },
      currency: 'USD',
      labels: SAMPLE_CSV_LABELS,
    });
    expect(csv.startsWith(DEBT_OFFSET_CSV_UTF8_BOM)).toBe(true);
    const body = csv.slice(1);
    const rows = body.split('\r\n');
    expect(rows).toHaveLength(4); // header + 2 rows + truncated disclosure row
    expect(rows[1]).toContain('"Northwind Trading LLC"');
    expect(rows[1]).toContain('"1100",1500.25,"2000",900.1,900.1,600.15,0,"USD"');
    expect(rows[2]).toContain('"\'=CMD|""/C calc""!A0"');
    expect(rows[3]).toContain('"Notice: truncated list"');
  });

  it('sanitizes download filenames and defers URL.revokeObjectURL cleanup', async () => {
    expect(sanitizeDebtOffsetCsvFilename('../evil/\u200Bfile.csv')).toBe('evil-file.csv');
    expect(sanitizeDebtOffsetCsvFilename('con.csv')).toBe('_con.csv');
    expect(sanitizeDebtOffsetCsvFilename('../../.csv')).toBe('debt-offset-candidates.csv');
    expect(
      debtOffsetCsvFilename({ orgSlug: 'Acme Global', asOf: '2026-12-25', currency: 'USD' }),
    ).toBe('acme-global-debt-offset-candidates-usd-2026-12-25.csv');

    vi.useFakeTimers();
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    const origCreateElement = document.createElement.bind(document);
    const clickedAnchors: Array<{ download?: string }> = [];
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        el.click = () => {
          clickedAnchors.push(el);
        };
      }
      return el as unknown as HTMLElement;
    }) as typeof document.createElement);

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let urlSeq = 0;
    const revoked: string[] = [];
    URL.createObjectURL = vi.fn(() => `blob:debt-offset-${++urlSeq}`);
    URL.revokeObjectURL = vi.fn((u: string) => {
      revoked.push(u);
    });

    try {
      downloadDebtOffsetCsv('../unsafe/offset.csv', `${DEBT_OFFSET_CSV_UTF8_BOM}a\r\n`);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]?.download).toBe('unsafe-offset.csv');
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(DEBT_OFFSET_CSV_REVOKE_DELAY_MS - 1);
      expect(revoked).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(revoked).toEqual(['blob:debt-offset-1']);

      // Failure path revokes immediately.
      vi.spyOn(document, 'createElement').mockImplementationOnce(((tag: string) => {
        const el = origCreateElement(tag) as unknown as FakeDomNode & { click?: () => void };
        el.click = () => {
          throw new Error('blocked');
        };
        return el as unknown as HTMLElement;
      }) as typeof document.createElement);
      expect(() => downloadDebtOffsetCsv('fail.csv', 'x')).toThrow('blocked');
      expect(revoked).toEqual(['blob:debt-offset-1', 'blob:debt-offset-2']);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      vi.useRealTimers();
      vi.restoreAllMocks();
      await dom.teardownScopedDom();
    }
  });
});

describe('i18n parity and source guardrails (#12785)', () => {
  it('maintains 1:1 EN/VI keys and placeholders under financeDebtOffset and registers in finance chunk', () => {
    const enLeafs = collectLeafKeysAndPlaceholders(
      en.financeDebtOffset as unknown as Record<string, unknown>,
    );
    const viLeafs = collectLeafKeysAndPlaceholders(
      viMessages.financeDebtOffset as unknown as Record<string, unknown>,
    );
    expect([...enLeafs.keys()].sort()).toEqual([...viLeafs.keys()].sort());
    for (const [key, placeholders] of enLeafs) {
      expect(viLeafs.get(key), `placeholder mismatch on ${key}`).toEqual(placeholders);
    }
    expect(LOCALE_CHUNK_SPECS.finance.namespaces).toContain('financeDebtOffset');
  });

  it('keeps debt-offset-advance-panel.tsx free of untyped casts, hardcoded VN copy, coworker chat UI, and DOS branding', () => {
    const src = readFileSync(
      new URL('../src/components/debt-offset-advance-panel.tsx', import.meta.url),
      'utf8',
    );
    expect(src).not.toContain('orpc as any');
    expect(src).not.toContain('Bù trừ công nợ');
    expect(src).not.toContain('Lỗi lập đề xuất');
    expect(src).not.toMatch(/hỏi\s+ly|ask\s+ly/i);
    expect(src).not.toMatch(/\bAn\s*Nh[aâ]n\b|\bDOS\b/i);
  });
});

describe('DebtOffsetAdvancePanel SSR & mounted DOM (#12785)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.org = {
      id: 'org-global',
      slug: 'acme-global',
      name: 'Acme Global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.booksEffective = { regime: 'us_gaap' };
    testState.candidatesData = {
      asOf: '2026-12-25',
      legalEntityId: ENTITY_1,
      candidates: SAMPLE_GLOBAL_CANDIDATES,
      truncated: false,
    };
    testState.candidatesError = null;
    testState.proposeCalls = [];
    testState.proposeError = null;
    testState.openedVoucherCopies = [];
    testState.toasts = [];
    testState.proposeResponse = {
      date: '2026-12-25',
      description: 'Bilateral debt offset',
      legalEntityId: ENTITY_1,
      lines: [
        { account: '2000', partyId: PARTY_1, debit: '450.05', credit: '0' },
        { account: '1100', partyId: PARTY_1, debit: '0', credit: '450.05' },
      ],
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('renders Global 1100/2000 with active bookCurrency (USD/KWD/JPY) and VN 131/331 with VND cleanly', () => {
    // Global US GAAP (USD)
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: ENTITY_1 }], {
      regime: 'us_gaap',
    });
    testState.qc.setQueryData(['financeDebtOffset', 'candidates', { legalEntityId: ENTITY_1 }], {
      asOf: '2026-12-25',
      legalEntityId: ENTITY_1,
      candidates: SAMPLE_GLOBAL_CANDIDATES,
      truncated: false,
    });

    const globalHtml = renderStatic(
      <DebtOffsetAdvancePanel slug="acme-global" legalEntityId={ENTITY_1} ready isGlobalPack />,
      'en',
      'USD',
    );
    expect(globalHtml).toContain('1100 / 2000');
    expect(globalHtml).toContain('data-testid="debt-offset-kpi-strip"');
    expect(globalHtml).toContain('$1,900.45'); // 1500.25 + 400.20
    expect(globalHtml).toContain('$1,550.60'); // 900.10 + 650.50
    expect(globalHtml).toContain('$1,300.30'); // 900.10 + 400.20
    expect(globalHtml).toContain('Northwind Trading LLC');
    expect(globalHtml).not.toContain('131');
    expect(globalHtml).not.toContain('331');
    expect(globalHtml).not.toContain('VND');
    expect(globalHtml).not.toContain('Bù trừ công nợ');

    // Global IFRS SME (KWD, 3dp)
    testState.qc.clear();
    const kwdOrg = {
      id: 'org-kw',
      slug: 'acme-kw',
      name: 'Acme Kuwait',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'KWD',
    };
    testState.qc.setQueryData(['org', 'get'], kwdOrg);
    testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: ENTITY_1 }], {
      regime: 'ifrs_sme',
    });
    testState.qc.setQueryData(['financeDebtOffset', 'candidates', { legalEntityId: ENTITY_1 }], {
      asOf: '2026-12-25',
      legalEntityId: ENTITY_1,
      candidates: [
        { partyId: PARTY_1, partyName: 'Gulf Partner', open131: '200.500', open331: '150.375', offsetable: '150.375' },
      ],
      truncated: false,
    });
    const kwdHtml = renderStatic(
      <DebtOffsetAdvancePanel slug="acme-kw" legalEntityId={ENTITY_1} ready isGlobalPack />,
      'en',
      'KWD',
    );
    expect(kwdHtml).toContain('1100 / 2000');
    expect(kwdHtml).toContain('150.375');
    expect(kwdHtml).not.toContain('131');

    // Vietnam TT133 (VND)
    testState.qc.clear();
    const vnOrg = {
      id: 'org-vn',
      slug: 'acme-vn',
      name: 'Công ty Việt Nam',
      role: 'owner',
      localizationPack: 'vn',
      baseCurrency: 'VND',
    };
    testState.qc.setQueryData(['org', 'get'], vnOrg);
    testState.qc.setQueryData(['financeDebtOffset', 'candidates', { legalEntityId: ENTITY_1 }], {
      asOf: '2026-12-25',
      legalEntityId: ENTITY_1,
      candidates: SAMPLE_VN_CANDIDATES,
      truncated: false,
    });
    const vnHtml = renderStatic(
      <DebtOffsetAdvancePanel slug="acme-vn" legalEntityId={ENTITY_1} ready isGlobalPack={false} />,
      'vi',
      'VND',
    );
    expect(vnHtml).toContain('131 / 331');
    expect(vnHtml).toContain('Bù trừ công nợ hai chiều');
    expect(vnHtml).toContain('Công ty TNHH Minh Phát');
    expect(vnHtml).not.toContain('1100');
    expect(vnHtml).not.toContain('2000');
  });

  it('fails closed when cached org slug mismatches active route slug', () => {
    // Cached Global org while route slug switched to another org -> must NOT render stale candidates or KPIs.
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(['financeDebtOffset', 'candidates', { legalEntityId: ENTITY_1 }], {
      asOf: '2026-12-25',
      legalEntityId: ENTITY_1,
      candidates: SAMPLE_GLOBAL_CANDIDATES,
      truncated: false,
    });
    const html = renderStatic(
      <DebtOffsetAdvancePanel slug="other-org" legalEntityId={ENTITY_1} ready />,
      'en',
      'USD',
    );
    expect(html).toContain('data-testid="debt-offset-loading"');
    expect(html).not.toContain('Northwind Trading LLC');
    expect(html).not.toContain('data-testid="debt-offset-kpi-strip"');
  });

  it('mounted DOM: supports bounded partial-offset entry, WCAG 2.5.3 labels, CSV export, journal draft handoff, and [slug, legalEntityId] reset', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const createdBlobs: Blob[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => undefined;
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:debt-offset-export';
    });
    URL.revokeObjectURL = vi.fn();

    const renderPanel = (props: { slug: string; legalEntityId?: string }) => (
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <OrgCurrencyProvider currency="USD">
            <DebtOffsetAdvancePanel
              slug={props.slug}
              legalEntityId={props.legalEntityId}
              ready
              isGlobalPack
            />
          </OrgCurrencyProvider>
        </IntlProvider>
      </QueryClientProvider>
    );

    try {
      await act(async () => {
        root.render(renderPanel({ slug: 'acme-global', legalEntityId: ENTITY_1 }));
        await flushDom();
      });

      const rootNode = container as unknown as FakeDomNode;

      // Verify WCAG 2.5.3 verbatim visible-text prefix & min-h-11 touch targets.
      const exportBtn = rootNode.querySelector('[data-testid="debt-offset-export-csv"]');
      expect(exportBtn).not.toBeNull();
      expect(exportBtn?.className).toContain('min-h-11');
      expect(exportBtn?.getAttribute('aria-label')?.startsWith(exportBtn.textContent)).toBe(true);

      const proposeBtn = rootNode.querySelector(`[data-testid="debt-offset-propose-${PARTY_1}"]`);
      expect(proposeBtn).not.toBeNull();
      expect(proposeBtn?.className).toContain('min-h-11');
      expect(proposeBtn?.getAttribute('aria-label')?.startsWith(proposeBtn.textContent)).toBe(true);

      // Export CSV and verify formula neutralization in Blob.
      await act(async () => {
        clickNode(exportBtn!);
        await flushDom();
      });
      expect(createdBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(csvBytes);
      expect(csvText.startsWith(DEBT_OFFSET_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('"\'=CMD|""/C calc""!A0"');
      expect(rootNode.querySelector('[data-testid="debt-offset-live-status"]')?.textContent).toContain(
        'Exported 2 debt offset candidates to CSV.',
      );

      // Open partial-offset dialog for PARTY_1.
      await act(async () => {
        clickNode(proposeBtn!);
        await flushDom();
      });
      const input = rootNode.querySelector('[data-testid="debt-offset-amount-input"]');
      const submitBtn = rootNode.querySelector('[data-testid="debt-offset-dialog-submit"]');
      const useMaxBtn = rootNode.querySelector('[data-testid="debt-offset-use-max"]');
      expect(input?.value).toBe('900.1');
      expect(rootNode.querySelector('[data-testid="debt-offset-mode-badge"]')?.textContent).toBe('Full netting');
      expect(useMaxBtn?.getAttribute('aria-label')?.startsWith(useMaxBtn.textContent)).toBe(true);

      // Enter invalid amount (> max) -> error alert + disabled submit.
      await act(async () => {
        setInputValue(input!, '950.00');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="debt-offset-amount-error"]')?.getAttribute('role')).toBe('alert');
      expect(submitBtn?.disabled).toBe(true);

      // Enter invalid scale (> 2dp for USD) -> error alert + disabled submit.
      await act(async () => {
        setInputValue(input!, '450.055');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="debt-offset-amount-error"]')?.textContent).toContain('2');
      expect(submitBtn?.disabled).toBe(true);

      // Enter valid partial amount -> Partial netting badge + exact remaining AR/AP preview + enabled submit.
      await act(async () => {
        setInputValue(input!, '450.05');
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="debt-offset-amount-error"]')).toBeNull();
      expect(rootNode.querySelector('[data-testid="debt-offset-mode-badge"]')?.textContent).toBe('Partial netting');
      expect(rootNode.querySelector('[data-testid="debt-offset-preview-ar"]')?.textContent).toBe(
        formatMoney('1050.2', 'en', 'USD'),
      );
      expect(rootNode.querySelector('[data-testid="debt-offset-preview-ap"]')?.textContent).toBe(
        formatMoney('450.05', 'en', 'USD'),
      );
      expect(submitBtn?.disabled).toBe(false);

      // Submit partial amount -> typed RPC invoked with canonical amount, journal voucher panel opens for human review.
      await act(async () => {
        clickNode(submitBtn!);
        await flushDom();
      });
      expect(testState.proposeCalls).toEqual([
        {
          partyId: PARTY_1,
          legalEntityId: ENTITY_1,
          asOf: '2026-12-25',
          amount: '450.05',
        },
      ]);
      expect(rootNode.querySelector('[data-testid="debt-offset-dialog"]')).toBeNull();
      expect(rootNode.querySelector('[data-testid="mock-journal-voucher-panel"]')).not.toBeNull();
      expect(testState.openedVoucherCopies[0]?.lines).toEqual([
        { account: '2000', partyId: PARTY_1, debit: '450.05', credit: '0' },
        { account: '1100', partyId: PARTY_1, debit: '0', credit: '450.05' },
      ]);

      // Legal entity switch resets open voucher panel and any dialog state immediately.
      await act(async () => {
        root.render(renderPanel({ slug: 'acme-global', legalEntityId: ENTITY_2 }));
        await flushDom();
      });
      expect(rootNode.querySelector('[data-testid="mock-journal-voucher-panel"]')).toBeNull();
      expect(rootNode.querySelector('[data-testid="debt-offset-dialog"]')).toBeNull();
    } finally {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
    }
  });
});
