// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Wave 22-4 (#12788): Bad-Debt Allowance and Credit-Loss Workpaper FYE Default Date,
// Deterministic Aging-Band Risk Summary Strip, and Formula-Safe UTF-8 BOM RFC 4180 CRLF Auditor CSV Export.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BadDebtProvision } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  BAD_DEBT_CSV_UTF8_BOM,
  badDebtCurrencyMinorUnits,
  badDebtProvisionCsvFilename,
  buildBadDebtProvisionCsv,
  computeBadDebtRiskSummary,
  downloadBadDebtProvisionCsv,
  escapeBadDebtCsvCell,
  formatBadDebtDecimalCell,
  formatBadDebtMoneyCell,
  neutralizeBadDebtCsvFormula,
  resolveBadDebtDefaultDate,
  resolveBadDebtFiscalYearEndMonth,
  sanitizeBadDebtCsvFilename,
  type BadDebtProvisionCsvLabels,
} from '../src/lib/bad-debt-provision-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0190a000-0000-7000-8000-000000000001';
const ENTITY_B = '0190a000-0000-7000-8000-000000000002';
const DOC_1 = '0190a000-0000-7000-8000-000000000101';
const DOC_2 = '0190a000-0000-7000-8000-000000000102';
const DOC_3 = '0190a000-0000-7000-8000-000000000103';
const PARTY_1 = '0190a000-0000-7000-8000-000000000201';
const PARTY_2 = '0190a000-0000-7000-8000-000000000202';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: null as Record<string, unknown> | null,
  entities: [] as Array<{ id: string; name: string; isDefault: boolean; kind?: string }>,
  booksEffective: null as Record<string, unknown> | null,
  booksEffectiveDeferred: null as (() => Promise<unknown>) | null,
  taxProfile: null as Record<string, unknown> | null,
  taxProfileError: null as Error | null,
  badDebtData: null as BadDebtProvision | null,
  badDebtRequests: [] as Array<Record<string, unknown>>,
  journal: [] as unknown[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({
      children,
      to,
      params,
      hash,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      hash?: string;
      className?: string;
      'data-testid'?: string;
    }) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, encodeURIComponent(v));
        }
      }
      if (hash) href += `#${hash}`;
      return (
        <a href={href} className={className} data-testid={testId}>
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.entities[0]?.id ?? ENTITY_A,
    entities: testState.entities,
  }),
}));

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: { title: string; description?: ReactNode; footer: ReactNode | ((close: () => void) => ReactNode); children: ReactNode }) =>
      createElement(
        'form',
        { 'aria-label': p.title },
        p.description ? createElement('p', null, p.description) : null,
        p.children,
        typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = async (key: string, input?: unknown): Promise<unknown> => {
    switch (key) {
      case 'org.get':
        return testState.org;
      case 'booksRegime.effective':
        if (testState.booksEffectiveDeferred) {
          return testState.booksEffectiveDeferred();
        }
        return testState.booksEffective;
      case 'org.taxProfile':
        if (testState.taxProfileError) {
          throw testState.taxProfileError;
        }
        return testState.taxProfile;
      case 'financeBadDebtProvision.get':
        if (input && typeof input === 'object') {
          testState.badDebtRequests.push(input as Record<string, unknown>);
        }
        return testState.badDebtData;
      case 'journal.list':
        return testState.journal;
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
              queryFn: () => resolveData(joined, opts?.input),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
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
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BadDebtProvisionCard } = await import('../src/components/bad-debt-provision-card.tsx');

const VN_WORKPAPER: BadDebtProvision = {
  asOf: '2026-12-31',
  legalEntityId: ENTITY_A,
  regime: 'tt133',
  bookCurrency: 'VND',
  accounts: { expense: '642', provision: '2293' },
  rule: { source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31', expired: false },
  rows: [
    {
      documentId: DOC_1,
      partyId: PARTY_1,
      partyName: 'Công ty An Khang',
      series: 'C26TAA',
      number: '17',
      dueDate: '2026-03-01',
      amountDue: '10000000',
      daysOverdue: 305,
      monthsOverdue: 10,
      band: 'months_6_to_12',
      tablePercent: '30',
      percent: '30',
      overridden: false,
      provision: '3000000',
    },
    {
      documentId: DOC_2,
      partyId: PARTY_2,
      partyName: 'Công ty Minh Châu',
      series: 'C26TAA',
      number: '18',
      dueDate: '2026-11-01',
      amountDue: '4000000',
      daysOverdue: 60,
      monthsOverdue: 1,
      band: 'under_6_months',
      tablePercent: null,
      percent: '100',
      overridden: true,
      provision: '4000000',
    },
  ],
  required: '7000000',
  existing: '2000000',
  difference: '5000000',
  kind: 'top_up',
  overrideCount: 1,
  undated: '500000',
  truncated: false,
  provisional: true,
};

const GLOBAL_UK_WORKPAPER: BadDebtProvision = {
  asOf: '2026-03-31',
  legalEntityId: ENTITY_A,
  regime: 'uk_gaap',
  bookCurrency: 'GBP',
  accounts: { expense: '6200', provision: '1105' },
  rule: { source: 'Ludy aging reference (UK GAAP FRS 102 Sec. 11)', validFrom: '2015-01-01', validTo: '2099-12-31', expired: false },
  rows: [
    {
      documentId: DOC_1,
      partyId: PARTY_1,
      partyName: 'Thames Manufacturing Ltd',
      series: 'INV',
      number: '204',
      dueDate: '2025-05-01',
      amountDue: '1000.00',
      daysOverdue: 334,
      monthsOverdue: 11,
      band: 'months_6_to_12',
      tablePercent: '30',
      percent: '30',
      overridden: false,
      provision: '300.00',
    },
    {
      documentId: DOC_2,
      partyId: PARTY_2,
      partyName: 'Midlands Logistics Ltd',
      series: 'INV',
      number: '205',
      dueDate: '2024-02-01',
      amountDue: '500.00',
      daysOverdue: 789,
      monthsOverdue: 25,
      band: 'years_2_to_3',
      tablePercent: '70',
      percent: '50',
      overridden: true,
      provision: '250.00',
    },
  ],
  required: '550.00',
  existing: '675.50',
  difference: '-125.50',
  kind: 'release',
  overrideCount: 1,
  undated: '0',
  truncated: false,
  provisional: true,
};

function makeEnCsvLabels(): BadDebtProvisionCsvLabels {
  const bd = enMessages.financeOverview.badDebt;
  const bands = enMessages.financeOverview.receivableReview.band;
  return {
    worksheetBadge: bd.badge,
    provisionalNotice: bd.provisional,
    truncatedNotice: bd.truncated,
    expiredNotice: bd.expired,
    totalRowLabel: bd.csv.totalRow,
    noTableRateLabel: bd.csv.noTableRate,
    sections: bd.csv.sections,
    summaryHeaders: bd.csv.summaryHeaders,
    reconciliationHeaders: bd.csv.reconciliationHeaders,
    reconciliationMetrics: bd.csv.reconciliationMetrics,
    detailHeaders: bd.csv.detailHeaders,
    bandLabel: (band) => bands[band],
    regimeLabel: (regime) => bd.csv.regime[regime ?? 'default'],
    kindLabel: (kind) => bd.kind[kind],
    booleanLabel: (flag) => (flag ? bd.csv.boolean.yes : bd.csv.boolean.no),
  };
}

function findNode(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
  if (predicate(root)) return root;
  for (const child of root.childNodes) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function collectLeafStrings(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[path] = v;
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, collectLeafStrings(v as Record<string, unknown>, path));
    }
  }
  return out;
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
}

beforeEach(() => {
  testState.qc.clear();
  testState.org = null;
  testState.entities = [{ id: ENTITY_A, name: 'Acme Entity', isDefault: true }];
  testState.booksEffective = null;
  testState.booksEffectiveDeferred = null;
  testState.taxProfile = null;
  testState.taxProfileError = null;
  testState.badDebtData = null;
  testState.badDebtRequests = [];
  testState.journal = [];
  setActiveLocale('en');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('FYE default reporting date resolution (#12788)', () => {
  it('resolves UK Mar 31, AU Jun 30, leap-year Feb 28/29, VN Dec 31, and household calendar override', () => {
    expect(resolveBadDebtDefaultDate(new Date('2026-03-15T05:00:00Z'), 3)).toBe('2026-03-31');
    expect(resolveBadDebtDefaultDate(new Date('2026-06-15T05:00:00Z'), 3)).toBe('2026-03-31');
    expect(resolveBadDebtDefaultDate(new Date('2026-06-15T05:00:00Z'), 6)).toBe('2026-06-30');
    expect(resolveBadDebtDefaultDate(new Date('2026-09-15T05:00:00Z'), 6)).toBe('2026-06-30');
    // Leap-year February (2024) vs non-leap February (2026)
    expect(resolveBadDebtDefaultDate(new Date('2024-02-15T05:00:00Z'), 2)).toBe('2024-02-29');
    expect(resolveBadDebtDefaultDate(new Date('2024-06-15T05:00:00Z'), 2)).toBe('2024-02-29');
    expect(resolveBadDebtDefaultDate(new Date('2026-02-15T05:00:00Z'), 2)).toBe('2026-02-28');
    // Calendar default for VN / Dec 31 orgs
    expect(resolveBadDebtDefaultDate(new Date('2026-12-06T05:00:00Z'), 12)).toBe('2026-12-31');
    expect(resolveBadDebtDefaultDate(new Date('2026-12-06T05:00:00Z'), undefined)).toBe('2026-12-31');

    // Entity FYE resolution precedence + fail-closed orgMatchesSlug + household override
    expect(
      resolveBadDebtFiscalYearEndMonth({
        orgMatchesSlug: true,
        booksEffectiveMonth: 3,
        taxProfileMonth: 6,
        regime: 'uk_gaap',
      }),
    ).toBe(3);
    expect(
      resolveBadDebtFiscalYearEndMonth({
        orgMatchesSlug: true,
        taxProfileMonth: 6,
        regime: 'ifrs_sme',
      }),
    ).toBe(6);
    expect(
      resolveBadDebtFiscalYearEndMonth({
        orgMatchesSlug: true,
        regime: 'uk_gaap',
      }),
    ).toBe(3);
    expect(
      resolveBadDebtFiscalYearEndMonth({
        orgMatchesSlug: false,
        explicit: 3,
        booksEffectiveMonth: 3,
        taxProfileMonth: 6,
        regime: 'uk_gaap',
      }),
    ).toBe(12);
    expect(
      resolveBadDebtFiscalYearEndMonth({
        orgMatchesSlug: true,
        taxProfileMonth: 6,
        entities: [{ id: ENTITY_A, name: 'HKD', isDefault: true, kind: 'household' }],
        legalEntityId: ENTITY_A,
      }),
    ).toBe(12);
  });
});

describe('Deterministic decimal.js Aging-Band Risk Summary (#12788)', () => {
  it('computes exact exposure, weighted reserve %, override count, net adjustment, and canonical aging bands across VND, GBP, and 3-decimal KWD', () => {
    const vn = computeBadDebtRiskSummary(VN_WORKPAPER, 'VND');
    expect(vn.bookCurrency).toBe('VND');
    expect(vn.bookMinorUnits).toBe(0);
    expect(vn.invoiceCount).toBe(2);
    expect(vn.totalOverdueExposure).toBe('14000000');
    expect(vn.rowsProvisionTotal).toBe('7000000');
    expect(vn.requiredProvision).toBe('7000000');
    expect(vn.existingAllowance).toBe('2000000');
    expect(vn.netAdjustment).toBe('5000000');
    expect(vn.adjustmentKind).toBe('top_up');
    expect(vn.weightedReservePercent).toBe('50');
    expect(vn.overrideCount).toBe(1);
    expect(vn.undatedReceivables).toBe('500000');
    // Bands ordered canonically: under_6_months before months_6_to_12
    expect(vn.bands.map((b) => b.band)).toEqual(['under_6_months', 'months_6_to_12']);
    expect(vn.bands[0]).toEqual({
      band: 'under_6_months',
      rowCount: 1,
      overrideCount: 1,
      overdueExposure: '4000000',
      provisionAmount: '4000000',
      exposureSharePercent: '28.57',
      effectiveRatePercent: '100',
    });
    expect(vn.bands[1]).toEqual({
      band: 'months_6_to_12',
      rowCount: 1,
      overrideCount: 0,
      overdueExposure: '10000000',
      provisionAmount: '3000000',
      exposureSharePercent: '71.43',
      effectiveRatePercent: '30',
    });

    const uk = computeBadDebtRiskSummary(GLOBAL_UK_WORKPAPER, 'GBP');
    expect(uk.bookCurrency).toBe('GBP');
    expect(uk.bookMinorUnits).toBe(2);
    expect(uk.totalOverdueExposure).toBe('1500');
    expect(uk.weightedReservePercent).toBe('36.67');
    expect(uk.netAdjustment).toBe('-125.5');
    expect(uk.adjustmentKind).toBe('release');

    // Exact decimal.js arithmetic for 3-decimal KWD with zero IEEE-754 float drift
    const kwd = computeBadDebtRiskSummary(
      {
        ...GLOBAL_UK_WORKPAPER,
        bookCurrency: 'KWD',
        rows: [
          { ...GLOBAL_UK_WORKPAPER.rows[0]!, documentId: DOC_1, amountDue: '0.1', provision: '0.03', band: 'months_6_to_12', overridden: false },
          { ...GLOBAL_UK_WORKPAPER.rows[1]!, documentId: DOC_2, amountDue: '0.2', provision: '0.06', band: 'months_6_to_12', overridden: false },
          { ...GLOBAL_UK_WORKPAPER.rows[1]!, documentId: DOC_3, amountDue: '0.005', provision: '0.002', band: 'years_3_plus', overridden: true },
        ],
        required: '0.092',
        existing: '0.050',
        difference: '0.042',
        kind: 'top_up',
        overrideCount: 1,
      },
      'KWD',
    );
    expect(badDebtCurrencyMinorUnits('KWD')).toBe(3);
    expect(kwd.bookMinorUnits).toBe(3);
    expect(kwd.totalOverdueExposure).toBe('0.305');
    expect(kwd.rowsProvisionTotal).toBe('0.092');
    expect(kwd.weightedReservePercent).toBe('30.16');
  });

  it('handles empty overdue rows cleanly without dividing by zero', () => {
    const empty = computeBadDebtRiskSummary(
      {
        ...VN_WORKPAPER,
        rows: [],
        required: '0',
        existing: '0',
        difference: '0',
        kind: 'none',
        overrideCount: 0,
        undated: '0',
      },
      'VND',
    );
    expect(empty.invoiceCount).toBe(0);
    expect(empty.totalOverdueExposure).toBe('0');
    expect(empty.weightedReservePercent).toBe('0');
    expect(empty.bands).toEqual([]);
  });
});

describe('Formula-safe UTF-8 BOM RFC 4180 CRLF Auditor Workpaper CSV (#12788)', () => {
  it('neutralizes leading =, +, -, @, tab, CR, LF, whitespace, and invisible Unicode controls while preserving valid negative monetary decimals', () => {
    const payloads = [
      '=SUM(A1:A10)',
      '+2+3',
      '-cmd|\' /C calc\'!A0',
      '@SUM(1+1)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("https://evil.example")',
      '\u200B=SUM(A1)',
      '\uFEFF+1+1',
      '\u0000-1+1',
      '\u3164@CMD',
      '\u202E=IMPORTXML("http://evil")',
    ];
    for (const payload of payloads) {
      const neutralized = neutralizeBadDebtCsvFormula(payload);
      expect(neutralized.startsWith("'")).toBe(true);
      const cell = escapeBadDebtCsvCell(payload);
      expect(cell.startsWith('"\'')).toBe(true);
      expect(cell.endsWith('"')).toBe(true);
    }

    expect(formatBadDebtMoneyCell('-125.5', 2)).toBe('-125.50');
    expect(formatBadDebtMoneyCell('-0.0001', 2)).toBe('0.00');
    expect(formatBadDebtMoneyCell('15.375', 3)).toBe('15.375');
    expect(formatBadDebtMoneyCell('3000000', 0)).toBe('3000000');
    expect(formatBadDebtMoneyCell('=1+1', 2)).toBe('"\'=1+1"');
    expect(formatBadDebtDecimalCell('36.67')).toBe('36.67');
    expect(formatBadDebtDecimalCell('\u200B+10')).toBe('"\'\u200B+10"');
  });

  it('builds a UTF-8 BOM CRLF auditor workpaper CSV with aging bands, statutory vs Global rates, override flags, 2293/1105 allowance, and formula neutralization', () => {
    const maliciousRow: BadDebtProvision = {
      ...GLOBAL_UK_WORKPAPER,
      rows: [
        {
          ...GLOBAL_UK_WORKPAPER.rows[0]!,
          partyName: '\u200B=HYPERLINK("https://bad.example","Click")',
          series: '+INV',
          number: '"204"',
        },
        GLOBAL_UK_WORKPAPER.rows[1]!,
      ],
    };

    const csv = buildBadDebtProvisionCsv(maliciousRow, {
      bookCurrency: 'GBP',
      accounts: { expense: '6200', provision: '1105' },
      isGlobalPack: true,
      labels: makeEnCsvLabels(),
    });

    expect(csv.startsWith(BAD_DEBT_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    // Zero bare LF outside CRLF
    expect(csv.replaceAll('\r\n', '')).not.toContain('\n');

    expect(csv).toContain('"Worksheet, nothing posted"');
    expect(csv).toContain('"Aging-Band Risk Summary"');
    expect(csv).toContain('"Allowance Reconciliation"');
    expect(csv).toContain('"Invoice-Level Bad-Debt Workpaper"');
    // Allowance account 1105 and negative release adjustment formatted to 2 GBP decimals
    expect(csv).toContain('"Existing allowance balance","1105","GBP",675.50');
    expect(csv).toContain('"Net adjustment (top-up / release)","6200 / 1105","GBP",-125.50,"Release (reduces the expense)"');
    // Formula payloads neutralized and RFC 4180 quotes doubled
    expect(csv).toContain('"\'\u200B=HYPERLINK(""https://bad.example"",""Click"")"');
    expect(csv).toContain('"\'+INV ""204"""');
    // Statutory/reference rate vs overridden rate and manual override flags
    expect(csv).toContain(',70,50,"Yes",250.00,"6200","1105"');
    expect(csv).toContain(',30,30,"No",300.00,"6200","1105"');

    // VN Circular 48/2019 workpaper preserves 2293, whole VND (0 decimals), and expiry notice when expired
    const vnCsv = buildBadDebtProvisionCsv(
      { ...VN_WORKPAPER, rule: { ...VN_WORKPAPER.rule, expired: true }, truncated: true },
      {
        bookCurrency: 'VND',
        accounts: { expense: '642', provision: '2293' },
        isGlobalPack: false,
        labels: makeEnCsvLabels(),
      },
    );
    expect(vnCsv).toContain('"Existing allowance balance","2293","VND",2000000');
    expect(vnCsv).toContain('"Net adjustment (top-up / release)","642 / 2293","VND",5000000');
    expect(vnCsv).toContain('Circular 48 applies only to the end of 31/12/2026');
    expect(vnCsv).toContain('passed the read limit');
    expect(vnCsv).toContain('"None",100,"Yes",4000000,"642","2293"');
  });

  it('sanitizes download filenames and revokes Blob URLs after deferred download cleanup', () => {
    expect(
      badDebtProvisionCsvFilename({
        orgSlug: 'Công ty ../../Acme\u200B',
        asOf: '2026-03-31',
        partial: true,
      }),
    ).toBe('cong-ty-acme-bad-debt-provision-2026-03-31-partial.csv');
    expect(sanitizeBadDebtCsvFilename('///\u200B..csv')).toBe('bad-debt-provision.csv');

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    try {
      vi.useFakeTimers();
      let clickedDownload = '';
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const el = origCreate(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void }).click = () => {
            clickedDownload = (el as unknown as { download: string }).download;
          };
        }
        return el;
      });
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bad-debt-test');
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

      const ok = downloadBadDebtProvisionCsv('acme-uk-bad-debt-provision-2026-03-31.csv', `${BAD_DEBT_CSV_UTF8_BOM}a,b\r\n`);
      expect(ok).toBe(true);
      expect(clickedDownload).toBe('acme-uk-bad-debt-provision-2026-03-31.csv');
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(revokeUrl).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1000);
      expect(revokeUrl).toHaveBeenCalledWith('blob:bad-debt-test');
    } finally {
      vi.useRealTimers();
      void harness.teardownScopedDom();
    }
  });
});

describe('BadDebtProvisionCard FYE gate, aging-band risk strip, CSV export, and tenant reset (#12788)', () => {
  it('renders aging-band risk strip, WCAG 2.5.3 CSV aria-label prefix in EN and VI, 44px mobile controls, and zero coworker chat controls', () => {
    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      const qc = new QueryClient();
      qc.setQueryData(['org', 'get'], { slug: 'acme-uk', role: 'owner', localizationPack: 'global', baseCurrency: 'GBP' });
      qc.setQueryData(['booksRegime', 'effective', { legalEntityId: ENTITY_A }], { regime: 'uk_gaap', fiscalYearEndMonth: 3 });
      qc.setQueryData(['org', 'taxProfile'], { fiscalYearEndMonth: 3 });
      qc.setQueryData(
        ['financeBadDebtProvision', 'get', { asOf: '2026-03-31', overrides: [], legalEntityId: ENTITY_A }],
        GLOBAL_UK_WORKPAPER,
      );
      qc.setQueryData(['journal', 'list', { from: '2026-03-31', to: '2026-03-31', legalEntityId: ENTITY_A }], []);

      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency="GBP">
              <BadDebtProvisionCard
                slug="acme-uk"
                legalEntityId={ENTITY_A}
                ready
                today={new Date('2026-06-15T05:00:00Z')}
              />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );

      // Default date reflects UK March 31 FYE (formatted dd/mm/yyyy in DateInput)
      expect(html).toMatch(/id="bad-debt-date"[^>]*value="31\/03\/2026"/);
      // Aging-band risk summary strip with KPI tiles & per-band breakdown
      expect(html).toContain('data-testid="bad-debt-risk-summary"');
      expect(html).toContain('data-testid="bad-debt-kpi-exposure-value"');
      expect(html).toContain('36.67%');
      expect(html).toContain('data-testid="bad-debt-kpi-overrides-value"');
      expect(html).toContain('data-testid="bad-debt-kpi-net-adjustment-value"');
      expect(html).toContain('data-testid="bad-debt-band-months_6_to_12"');
      expect(html).toContain('data-testid="bad-debt-band-years_2_to_3"');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('min-h-11');

      // WCAG 2.5.3 verbatim visible-text prefix on CSV export button in EN & VI
      const expectedVisible =
        locale === 'en'
          ? enMessages.financeOverview.badDebt.csv.exportButton
          : viMessages.financeOverview.badDebt.csv.exportButton;
      const ariaMatch = html.match(/aria-label="([^"]+)"[^>]*data-testid="bad-debt-export-csv"|data-testid="bad-debt-export-csv"[^>]*aria-label="([^"]+)"/);
      const ariaLabel = ariaMatch?.[1] ?? ariaMatch?.[2] ?? '';
      expect(ariaLabel.startsWith(expectedVisible)).toBe(true);

      // Zero coworker chat controls & zero DOS/An Nhan branding
      expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(html).not.toContain('An Nhan');
      expect(html).not.toContain('An Nhân');
    }
  });

  it('holds automatic bad-debt read until async FYE settles (zero Dec 31 fetch), surfaces FYE failure, exports CSV, and resets cleanly across tenant switch', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const today = new Date('2026-06-15T05:00:00Z');

    try {
      let resolveBooks!: (value: Record<string, unknown>) => void;
      testState.booksEffectiveDeferred = () =>
        new Promise((resolve) => {
          resolveBooks = resolve;
        });
      testState.org = { slug: 'acme-uk', role: 'owner', baseCurrency: 'GBP', localizationPack: 'global' };
      testState.taxProfile = { fiscalYearEndMonth: 3 };
      testState.badDebtData = GLOBAL_UK_WORKPAPER;
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 1000 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="GBP">
                <BadDebtProvisionCard slug="acme-uk" legalEntityId={ENTITY_A} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      // While booksRegime.effective is pending, ZERO premature Dec 31 read is issued
      expect(testState.badDebtRequests).toEqual([]);

      // Resolve UK FYE = 3
      await act(async () => {
        resolveBooks({ regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(testState.badDebtRequests.length).toBeGreaterThanOrEqual(1);
      expect(testState.badDebtRequests.every((req) => req.asOf === '2026-03-31')).toBe(true);

      const rootNode = container as unknown as FakeDomNode;
      expect(findNode(rootNode, (n) => n.getAttribute('id') === 'bad-debt-date')?.value).toBe('31/03/2026');
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-risk-summary')).not.toBeNull();

      // Click 1-click Auditor Workpaper CSV export and verify filename + live status announcement
      const exportedFiles: string[] = [];
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const el = origCreate(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void }).click = () => {
            exportedFiles.push((el as unknown as { download: string }).download);
          };
        }
        return el;
      });
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bad-debt-uk');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

      const exportBtn = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-export-csv');
      expect(exportBtn).not.toBeNull();
      await act(async () => {
        exportBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(exportedFiles).toEqual(['acme-uk-bad-debt-provision-2026-03-31.csv']);
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-live-status')?.textContent).toContain('2');

      // Switch to Tenant B ('viet-co') while org.get cache STILL holds 'acme-uk' -> MUST FAIL CLOSED and reset state!
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <BadDebtProvisionCard slug="viet-co" legalEntityId={ENTITY_B} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-risk-summary')).toBeNull();
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-export-csv')).toBeNull();
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-live-status')?.textContent).toBe('');
      expect(findNode(rootNode, (n) => n.getAttribute('id') === 'bad-debt-date')?.value).toBe('31/12/2025');

      // Verify FYE metadata error shows inline alert and unlocks manual Work out without firing Dec 31 automatically
      testState.qc.clear();
      testState.badDebtRequests = [];
      testState.booksEffectiveDeferred = null;
      testState.org = { slug: 'vn-err', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' };
      testState.taxProfileError = new Error('tax profile unavailable');
      testState.badDebtData = VN_WORKPAPER;
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 3000 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <BadDebtProvisionCard slug="vn-err" legalEntityId={ENTITY_B} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(testState.badDebtRequests).toEqual([]);
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-fye-error')).not.toBeNull();

      // Typing a manual date and pressing Work out issues a single read for the chosen date
      const dateInput = findNode(rootNode, (n) => n.getAttribute('id') === 'bad-debt-date');
      const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
      await act(async () => {
        if (dateInput) {
          fakeValueSetter.call(dateInput, '30/06/2026');
          dateInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        }
      });
      expect(testState.badDebtRequests).toEqual([]);

      const workOutBtn = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'bad-debt-work-out');
      await act(async () => {
        workOutBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(testState.badDebtRequests).toHaveLength(1);
      expect(testState.badDebtRequests[0]!.asOf).toBe('2026-06-30');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('maintains 1:1 EN/VI i18n key and placeholder parity for financeOverview.badDebt.{summary,csv} with zero em dashes and WCAG 2.5.3 prefixes', () => {
    for (const section of ['summary', 'csv'] as const) {
      const enLeaves = collectLeafStrings(
        (enMessages.financeOverview.badDebt as Record<string, unknown>)[section] as Record<string, unknown>,
      );
      const viLeaves = collectLeafStrings(
        (viMessages.financeOverview.badDebt as Record<string, unknown>)[section] as Record<string, unknown>,
      );
      expect(Object.keys(enLeaves).sort()).toEqual(Object.keys(viLeaves).sort());
      for (const [key, enVal] of Object.entries(enLeaves)) {
        const viVal = viLeaves[key]!;
        expect(extractPlaceholders(enVal)).toEqual(extractPlaceholders(viVal));
        expect(enVal).not.toContain('\u2014');
        expect(viVal).not.toContain('\u2014');
        expect(viVal.length).toBeLessThanOrEqual(140);
      }
    }

    // WCAG 2.5.3 verbatim visible-text prefix check for normal & partial CSV buttons in EN & VI
    expect(enMessages.financeOverview.badDebt.csv.exportButtonAria.startsWith(enMessages.financeOverview.badDebt.csv.exportButton)).toBe(true);
    expect(enMessages.financeOverview.badDebt.csv.exportPartialButtonAria.startsWith(enMessages.financeOverview.badDebt.csv.exportPartialButton)).toBe(true);
    expect(viMessages.financeOverview.badDebt.csv.exportButtonAria.startsWith(viMessages.financeOverview.badDebt.csv.exportButton)).toBe(true);
    expect(viMessages.financeOverview.badDebt.csv.exportPartialButtonAria.startsWith(viMessages.financeOverview.badDebt.csv.exportPartialButton)).toBe(true);
  });
});
