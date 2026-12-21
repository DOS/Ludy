// SPDX-License-Identifier: AGPL-3.0-only
// Unit & component tests for Wave 7C-1B (#10959): comparative statement Delta VND / Delta % columns,
// accessible StatementDrilldownSheet (GL accounts, vouchers with zero raw UUIDs, finalFocus restore),
// autonomous Ly commentary card (opt-in fingerprinted query, stale-scope guard, 100% AI-off fallback),
// and strict DESIGN.md 1.1 / #1210 zero "Hỏi Ly" / zero em-dash guardrails.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createRef, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  StatementLineDrilldown,
  StatementsVariance,
  StatementVarianceCommentaryOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_B = '00000000-0000-4000-8000-0000000000b2';
const ENTRY_UUID_1 = '11111111-2222-4333-8444-555555555551';
const ENTRY_UUID_2 = '11111111-2222-4333-8444-555555555552';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  drilldownCalls: [] as Array<Record<string, unknown>>,
  drilldownHandler: null as null | ((input: Record<string, unknown>) => Promise<StatementLineDrilldown>),
  commentaryCalls: [] as Array<Record<string, unknown>>,
  commentaryHandler: null as null | ((input: Record<string, unknown>) => Promise<StatementVarianceCommentaryOut>),
  aiMeter: { aiOn: true, state: 'ok', resetAt: null as string | null },
  sheetFinalFocus: undefined as unknown,
  sheetOpenStates: [] as boolean[],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    hash,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
      }
    }
    if (search && Object.keys(search).length > 0) {
      href = `${href}?${new URLSearchParams(search).toString()}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
  useSearch: () => ({}),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = [...path, opts?.input ?? null];
            const route = path.join('.');
            if (route === 'ai.meter') {
              return {
                queryKey: key,
                queryFn: async () => testState.aiMeter,
              };
            }
            if (route === 'ledger.statementLineDrilldown') {
              return {
                queryKey: key,
                queryFn: async () => {
                  const input = opts?.input ?? {};
                  testState.drilldownCalls.push(input);
                  if (testState.drilldownHandler) return testState.drilldownHandler(input);
                  return SAMPLE_DRILLDOWN;
                },
              };
            }
            if (route === 'ledger.statementVarianceCommentary') {
              return {
                queryKey: key,
                queryFn: async () => {
                  const input = opts?.input ?? {};
                  testState.commentaryCalls.push(input);
                  if (testState.commentaryHandler) return testState.commentaryHandler(input);
                  return {
                    ai: 'used' as const,
                    headline: 'Doanh thu B02 mã 01 tăng 120.000.000 VND (+60,00%) so với kỳ trước.',
                    highlights: [
                      'B02 mã 01 tăng 120.000.000 VND (+60,00%) nhờ doanh số bán hàng tăng.',
                    ],
                    fallback: false,
                  };
                },
              };
            }
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(null),
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return () => ({ queryKey: path, queryFn: () => Promise.resolve(null) });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: () => Promise.resolve(), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: {},
    queryClient: testState.queryClient,
    apiFetch: () => Promise.reject(new Error('not called')),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'demo-org',
  };
});

// Stand-in for @ludy/ui Sheet in Node SSR & FakeDomNode (Base UI Sheet portals to body).
vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) => {
      testState.sheetOpenStates.push(Boolean(open));
      return h('div', { 'data-mock-sheet': open ? 'open' : 'closed' }, open ? children : null);
    },
    SheetContent: ({
      children,
      finalFocus,
      closeLabel: _closeLabel,
      ...rest
    }: { children?: ReactNode; finalFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => {
      testState.sheetFinalFocus = finalFocus;
      return h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children);
    },
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  computeFallbackLineVariance,
  formatDeltaMoney,
  formatDeltaPct,
  isDrillableStatementLineCode,
  statementVarianceFingerprint,
} = await import('../src/lib/statement-variance.ts');
const {
  StatementDrilldownSheet,
  StatementVarianceCommentaryCard,
  VariancePctBadge,
} = await import('../src/components/finance/statement-drilldown-sheet.tsx');
const { StatementTable } = await import('../src/routes/ledger.tsx');

const SAMPLE_VARIANCE: StatementsVariance = {
  b01StartOfYear: {
    '110': { prior: '80000000', deltaVnd: '40000000', deltaPct: '50.00', direction: 'up', material: true },
    '131': { prior: '0', deltaVnd: '15000000', deltaPct: null, direction: 'up', material: true },
    '200': { prior: '80000000', deltaVnd: '55000000', deltaPct: '68.75', direction: 'up', material: true },
  },
  b02LastYear: {
    '01': { prior: '200000000', deltaVnd: '120000000', deltaPct: '60.00', direction: 'up', material: true },
    '24': { prior: '50000000', deltaVnd: '-10000000', deltaPct: '-20.00', direction: 'down', material: true },
    '60': { prior: '100000000', deltaVnd: '0', deltaPct: '0.00', direction: 'flat', material: false },
  },
  b02Previous: {
    '01': { prior: '250000000', deltaVnd: '70000000', deltaPct: '28.00', direction: 'up', material: true },
    '24': { prior: '40000000', deltaVnd: '0', deltaPct: '0.00', direction: 'flat', material: false },
    '60': { prior: '0', deltaVnd: '100000000', deltaPct: null, direction: 'up', material: true },
  },
  b03LastYear: null,
  topMovers: {
    b01: [
      {
        statement: 'b01',
        code: '110',
        label: 'Tiền và các khoản tương đương tiền',
        category: 'cash',
        total: false,
        current: '120000000',
        prior: '80000000',
        deltaVnd: '40000000',
        deltaPct: '50.00',
        direction: 'up',
        isNew: false,
      },
    ],
    b02: [
      {
        statement: 'b02',
        code: '01',
        label: 'Doanh thu bán hàng và cung cấp dịch vụ',
        category: 'revenue',
        total: false,
        current: '320000000',
        prior: '200000000',
        deltaVnd: '120000000',
        deltaPct: '60.00',
        direction: 'up',
        isNew: false,
      },
    ],
    b02Basis: 'lastYear',
    b03: [],
    combined: [
      {
        statement: 'b02',
        code: '01',
        label: 'Doanh thu bán hàng và cung cấp dịch vụ',
        category: 'revenue',
        total: false,
        current: '320000000',
        prior: '200000000',
        deltaVnd: '120000000',
        deltaPct: '60.00',
        direction: 'up',
        isNew: false,
      },
      {
        statement: 'b01',
        code: '131',
        label: 'Phải thu của khách hàng',
        category: 'receivables',
        total: false,
        current: '15000000',
        prior: '0',
        deltaVnd: '15000000',
        deltaPct: null,
        direction: 'up',
        isNew: true,
      },
    ],
  },
};

const SAMPLE_DRILLDOWN: StatementLineDrilldown = {
  legalEntityId: ENTITY_A,
  regime: 'tt133',
  statement: 'b02',
  lineCode: '01',
  lineLabel: 'Doanh thu bán hàng và cung cấp dịch vụ',
  fromDate: '2026-09-01',
  toDate: '2026-09-30',
  compareFromDate: '2025-09-01',
  compareToDate: '2025-09-30',
  lineTotal: {
    current: '320000000',
    prior: '200000000',
    deltaVnd: '120000000',
    deltaPct: '60.00',
    direction: 'up',
  },
  accounts: [
    {
      accountCode: '5111',
      accountName: 'Doanh thu bán hàng hóa',
      current: '300000000',
      prior: '200000000',
      deltaVnd: '100000000',
      deltaPct: '50.00',
      direction: 'up',
    },
    {
      accountCode: '5113',
      accountName: 'Doanh thu cung cấp dịch vụ',
      current: '20000000',
      prior: '0',
      deltaVnd: '20000000',
      deltaPct: null,
      direction: 'up',
    },
  ],
  vouchers: [
    {
      entryId: ENTRY_UUID_1,
      voucherLabel: 'HĐ 1C26TAA-0000123',
      entryDate: '2026-09-18',
      description: 'Bán hàng tháng 9 theo hợp đồng 01',
      sourceKind: 'invoice',
      accountCodes: ['131', '5111', '3331'],
      partyName: 'Công ty TNHH Minh Anh',
      amountVnd: '220000000',
      reversal: false,
    },
    {
      entryId: ENTRY_UUID_2,
      voucherLabel: 'PT-00088',
      entryDate: '2026-09-25',
      description: 'Thu tiền dịch vụ tư vấn',
      sourceKind: 'cash_bank',
      accountCodes: ['1121', '5113'],
      partyName: 'Công ty CP Hoàng Gia',
      amountVnd: '100000000',
      reversal: true,
    },
  ],
  truncated: true,
};

function renderHtml(ui: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
  });
}

function collectVisibleText(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map((child) => collectVisibleText(child)).join(' ');
}

describe('statement-variance pure helpers (#10959)', () => {
  it('formats Delta VND and Delta % without JS float math and handles null deltaPct when prior is 0', () => {
    expect(formatDeltaMoney('120000000', 'vi')).toMatch(/^\+120\.000\.000/);
    expect(formatDeltaMoney('-10000000', 'vi')).toMatch(/^-10\.000\.000/);
    expect(formatDeltaMoney('0', 'vi')).not.toMatch(/^[+-]/);
    // Preserves precision beyond JS IEEE-754 MAX_SAFE_INTEGER (9007199254740991)
    expect(formatDeltaMoney('12345678905194567', 'en')).toContain('12,345,678,905,194,567');

    expect(formatDeltaPct('60.00', 'vi')).toBe('+60,00%');
    expect(formatDeltaPct('-20.00', 'vi')).toBe('-20,00%');
    expect(formatDeltaPct('0.00', 'vi')).toBe('0,00%');
    expect(formatDeltaPct('60.00', 'en')).toBe('+60.00%');
    expect(formatDeltaPct(null, 'vi')).toBeNull();
    expect(formatDeltaPct(null, 'en')).toBeNull();
  });

  it('computes exact BigInt fallback line variance with HALF_UP rounding and null deltaPct on zero prior', () => {
    expect(computeFallbackLineVariance('320000000', '200000000')).toEqual({
      prior: '200000000',
      deltaVnd: '120000000',
      deltaPct: '60.00',
      direction: 'up',
      material: true,
    });
    expect(computeFallbackLineVariance('15000000', '0')).toEqual({
      prior: '0',
      deltaVnd: '15000000',
      deltaPct: null,
      direction: 'up',
      material: true,
    });
    expect(computeFallbackLineVariance('40000000', '50000000')).toEqual({
      prior: '50000000',
      deltaVnd: '-10000000',
      deltaPct: '-20.00',
      direction: 'down',
      material: true,
    });
    expect(computeFallbackLineVariance('100000000', '100000000')).toEqual({
      prior: '100000000',
      deltaVnd: '0',
      deltaPct: '0.00',
      direction: 'flat',
      material: false,
    });
  });

  it('validates drillable line codes and changes fingerprint across entity, period, and comparison scope', () => {
    expect(isDrillableStatementLineCode('01')).toBe(true);
    expect(isDrillableStatementLineCode('420a')).toBe(true);
    expect(isDrillableStatementLineCode('')).toBe(false);
    expect(isDrillableStatementLineCode('I. Tài sản')).toBe(false);

    const base = {
      legalEntityId: ENTITY_A,
      period: '2026-09',
      regime: 'tt133' as const,
      b01Balanced: true,
      b02Basis: 'lastYear' as const,
      compareB02Period: '2025-09',
      compareB01AsOf: '2025-12-31',
      locale: 'vi' as const,
      variance: SAMPLE_VARIANCE,
    };
    const fpBase = statementVarianceFingerprint(base);
    expect(statementVarianceFingerprint({ ...base, legalEntityId: ENTITY_B })).not.toBe(fpBase);
    expect(statementVarianceFingerprint({ ...base, period: '2026-08' })).not.toBe(fpBase);
    expect(statementVarianceFingerprint({ ...base, b02Basis: 'previous' })).not.toBe(fpBase);
    expect(statementVarianceFingerprint({ ...base, locale: 'en' })).not.toBe(fpBase);
  });
});

describe('StatementTable comparative columns and interactive drilldown (#10959)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
  });

  it('renders Delta VND, Delta % trend badges, N/A on null deltaPct, and interactive 44px row buttons', () => {
    const htmlVi = renderHtml(
      <StatementTable
        statement="b02"
        title="Báo cáo kết quả hoạt động kinh doanh (B02-DNN)"
        amountHead="Kỳ này"
        extra={[
          {
            head: 'Cùng kỳ năm trước (2025-09)',
            amounts: { '01': '200000000', '24': '50000000', '60': '0' },
            variance: {
              '01': SAMPLE_VARIANCE.b02LastYear!['01']!,
              '24': SAMPLE_VARIANCE.b02LastYear!['24']!,
              '60': { prior: '0', deltaVnd: '100000000', deltaPct: null, direction: 'up', material: true },
            },
            unmapped: 0,
          },
        ]}
        lines={[
          { code: '01', label: 'Doanh thu bán hàng', amount: '320000000', total: false },
          { code: '24', label: 'Chi phí quản lý kinh doanh', amount: '40000000', total: false },
          { code: '60', label: 'Lợi nhuận sau thuế', amount: '100000000', total: true },
        ]}
        unmapped={[]}
        activeLineCode="01"
        drilldownSheetId="sheet-b02"
        onLineClick={() => undefined}
      />,
      'vi',
    );

    expect(htmlVi).toContain('Chênh lệch (VND)');
    expect(htmlVi).toContain('Chênh lệch (%)');
    expect(htmlVi).toContain('+60,00%');
    expect(htmlVi).toContain('-20,00%');
    expect(htmlVi).toContain('>N/A<');
    expect(htmlVi).toContain('data-testid="statement-row-b02-01"');
    expect(htmlVi).toContain('aria-expanded="true"');
    expect(htmlVi).toContain('aria-controls="sheet-b02"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('text-success');
    expect(htmlVi).toContain('text-destructive');
    expect(htmlVi).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);

    const htmlEn = renderHtml(
      <StatementTable
        statement="b01"
        title="Statement of financial position (B01-DNN)"
        amountHead="Closing balance"
        extra={[
          {
            head: 'Start of year (31/12/2025)',
            amounts: { '131': '0' },
            variance: SAMPLE_VARIANCE.b01StartOfYear,
            balanced: true,
            unmapped: 0,
          },
        ]}
        lines={[{ code: '131', label: 'Trade receivables', amount: '15000000', total: false }]}
        unmapped={[]}
        drilldownSheetId="sheet-b01"
        onLineClick={() => undefined}
      />,
      'en',
    );
    expect(htmlEn).toContain('Delta VND');
    expect(htmlEn).toContain('Delta %');
    expect(htmlEn).toContain('>N/A<');
  });

  it('omits Delta VND and Delta % headers when no comparison column is active', () => {
    const html = renderHtml(
      <StatementTable
        statement="b02"
        title="B02"
        amountHead="Kỳ này"
        extra={[]}
        lines={[{ code: '01', label: 'Doanh thu', amount: '1000000', total: false }]}
        unmapped={[]}
      />,
      'vi',
    );
    expect(html).not.toContain('Chênh lệch (VND)');
    expect(html).not.toContain('Chênh lệch (%)');
  });

  it('renders VariancePctBadge cleanly for positive, negative, flat, and null deltaPct', () => {
    expect(renderHtml(<VariancePctBadge deltaPct="12.50" direction="up" />, 'en')).toContain('+12.50%');
    expect(renderHtml(<VariancePctBadge deltaPct="-5.00" direction="down" />, 'en')).toContain('-5.00%');
    expect(renderHtml(<VariancePctBadge deltaPct="0.00" direction="flat" />, 'en')).toContain('0.00%');
    const nullUp = renderHtml(<VariancePctBadge deltaPct={null} direction="up" />, 'vi');
    expect(nullUp).toContain('N/A');
    expect(nullUp).toContain('aria-label=');
  });
});

describe('StatementDrilldownSheet and StatementVarianceCommentaryCard mounted flows (#10959)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.drilldownCalls = [];
    testState.drilldownHandler = null;
    testState.commentaryCalls = [];
    testState.commentaryHandler = null;
    testState.aiMeter = { aiOn: true, state: 'ok', resetAt: null };
    testState.sheetFinalFocus = undefined;
    testState.sheetOpenStates = [];
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('opens StatementDrilldownSheet, renders GL accounts + vouchers with ZERO raw UUIDs in visible text, and wires finalFocus', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const triggerRef = createRef<HTMLButtonElement | null>();
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementDrilldownSheet
              open
              onClose={() => undefined}
              slug="demo-org"
              period="2026-09"
              legalEntityId={ENTITY_A}
              sheetId="drilldown-sheet-test"
              finalFocus={triggerRef}
              target={{
                statement: 'b02',
                lineCode: '01',
                lineLabel: 'Doanh thu bán hàng và cung cấp dịch vụ',
                fromDate: '2026-09-01',
                toDate: '2026-09-30',
                compareFromDate: '2025-09-01',
                compareToDate: '2025-09-30',
                compareLabel: 'Cùng kỳ năm trước (2025-09)',
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(testState.sheetFinalFocus).toBe(triggerRef);
    expect(testState.drilldownCalls).toHaveLength(1);
    expect(testState.drilldownCalls[0]).toMatchObject({
      legalEntityId: ENTITY_A,
      statement: 'b02',
      lineCode: '01',
      fromDate: '2026-09-01',
      toDate: '2026-09-30',
      compareFromDate: '2025-09-01',
      compareToDate: '2025-09-30',
    });

    const visibleText = collectVisibleText(container);
    // Contributing GL accounts
    expect(visibleText).toContain('5111');
    expect(visibleText).toContain('Doanh thu bán hàng hóa');
    expect(visibleText).toContain('5113');
    expect(visibleText).toContain('N/A');
    // Top vouchers with voucherLabel (never raw Postgres UUIDs!)
    expect(visibleText).toContain('HĐ 1C26TAA-0000123');
    expect(visibleText).toContain('PT-00088');
    expect(visibleText).toContain('Công ty TNHH Minh Anh');
    expect(visibleText).toContain('Bút toán đảo');
    // Strict zero raw UUID check in visible text
    expect(visibleText).not.toContain(ENTRY_UUID_1);
    expect(visibleText).not.toContain(ENTRY_UUID_2);
    expect(visibleText).not.toContain(ENTITY_A);
    expect(visibleText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    // Deep links to ledger account & journal voucher
    const voucherLink = container.querySelector('[data-testid="statement-drilldown-voucher-link-0"]');
    expect(voucherLink?.getAttribute('href')).toBe(
      `/demo-org/journal?from=2026-09-18&to=2026-09-18#entry-${ENTRY_UUID_1}`,
    );
    const accountRow = container.querySelector('[data-testid="statement-drilldown-account-5111"]');
    const accountLink = accountRow?.querySelector('a');
    expect(accountLink?.getAttribute('href')).toBe('/demo-org/ledger?period=2026-09&report=generalLedger&account=5111');
  });

  it('shows deterministic fallback immediately (0 AI calls), supports opt-in AI commentary, handles AI-off fallback, and guards stale scope', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const renderCard = async (overrides: Partial<Parameters<typeof StatementVarianceCommentaryCard>[0]> = {}) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <StatementVarianceCommentaryCard
                period="2026-09"
                legalEntityId={ENTITY_A}
                regime="tt133"
                b01Balanced
                compareB02Period="2025-09"
                compareB01AsOf="2025-12-31"
                variance={SAMPLE_VARIANCE}
                {...overrides}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
    };

    // 1. Initial mount: deterministic fallback rendered immediately, ZERO AI RPC calls made.
    await renderCard();
    expect(testState.commentaryCalls).toHaveLength(0);
    const card = container.querySelector('[data-testid="statement-variance-commentary"]');
    expect(card?.getAttribute('data-ai-mode')).toBe('fallback');
    const initialText = collectVisibleText(container);
    expect(initialText).toContain('Điểm biến động chính kỳ này');
    expect(initialText).toContain('Cơ sở so sánh:');
    expect(initialText).toContain('B01 so với');
    expect(initialText).toContain('B02 so với 2025-09');
    expect(initialText).not.toContain('B01 vs');
    expect(initialText).not.toContain('B02 vs');
    expect(initialText).toContain('Ly');
    expect(initialText).toContain('Doanh thu bán hàng và cung cấp dịch vụ');
    expect(initialText).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|trợ lý|assistant/i);

    // 2. User opts in to AI narrative summary -> calls statementVarianceCommentary once and switches to AI mode.
    const triggerBtn = container.querySelector('[data-testid="statement-commentary-ai-trigger"]');
    expect(triggerBtn).not.toBeNull();
    await act(async () => {
      triggerBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.commentaryCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="statement-variance-commentary"]')?.getAttribute('data-ai-mode')).toBe('ai');
    expect(collectVisibleText(container)).toContain('nhờ doanh số bán hàng tăng');

    // 3. Stale-scope guard: switching legalEntityId immediately reverts to deterministic fallback (never shows Entity A AI commentary!).
    await renderCard({ legalEntityId: ENTITY_B });
    expect(testState.commentaryCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="statement-variance-commentary"]')?.getAttribute('data-ai-mode')).toBe('fallback');
    expect(collectVisibleText(container)).not.toContain('nhờ doanh số bán hàng tăng');

    // 4. Transient AI busy state -> user can retry with another click and transition to AI mode.
    testState.commentaryHandler = async () => ({
      ai: 'busy',
      headline: 'Hệ thống bận, dùng tổng hợp sổ cái.',
      highlights: ['B02 mã 01 biến động +120.000.000 VND.'],
      fallback: true,
    });
    const triggerBtnB = container.querySelector('[data-testid="statement-commentary-ai-trigger"]');
    expect(triggerBtnB).not.toBeNull();
    await act(async () => {
      triggerBtnB?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.commentaryCalls).toHaveLength(2);
    expect(container.querySelector('[data-testid="statement-variance-commentary"]')?.getAttribute('data-ai-mode')).toBe('fallback');
    expect(collectVisibleText(container)).toContain('đang bận');

    // Retry after busy -> refetches and displays AI commentary.
    testState.commentaryHandler = async () => ({
      ai: 'used',
      headline: 'Bản tóm tắt AI sau khi thử lại.',
      highlights: ['B02 mã 01 tăng 120.000.000 VND (+60,00%).'],
      fallback: false,
    });
    const retryBtn = container.querySelector('[data-testid="statement-commentary-ai-trigger"]');
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.commentaryCalls).toHaveLength(3);
    expect(container.querySelector('[data-testid="statement-variance-commentary"]')?.getAttribute('data-ai-mode')).toBe('ai');
    expect(collectVisibleText(container)).toContain('Bản tóm tắt AI sau khi thử lại.');

    // 5. AI off fallback on a fresh period scope -> displays deterministic summary + status note and hides trigger.
    await renderCard({ legalEntityId: ENTITY_B, period: '2026-10' });
    testState.commentaryHandler = async () => ({
      ai: 'off',
      headline: 'Bản tổng hợp trực tiếp khi AI tắt.',
      highlights: ['B02 mã 01 biến động +120.000.000 VND.'],
      fallback: true,
    });
    const triggerOff = container.querySelector('[data-testid="statement-commentary-ai-trigger"]');
    expect(triggerOff).not.toBeNull();
    await act(async () => {
      triggerOff?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.commentaryCalls).toHaveLength(4);
    expect(container.querySelector('[data-testid="statement-variance-commentary"]')?.getAttribute('data-ai-mode')).toBe('fallback');
    expect(collectVisibleText(container)).toContain('AI đang tắt');
    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).toBeNull();
  });

  it('hides AI trigger button when useAiAvailability("finance") is off or budget-stopped while rendering localized deterministic fallback (#11045)', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    // AI off
    testState.aiMeter = { aiOn: false, state: 'ok', resetAt: null };
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementVarianceCommentaryCard
              period="2026-09"
              legalEntityId={ENTITY_A}
              regime="tt133"
              b01Balanced
              compareB02Period="2025-09"
              compareB01AsOf="2025-12-31"
              variance={SAMPLE_VARIANCE}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).toBeNull();
    expect(testState.commentaryCalls).toHaveLength(0);
    expect(collectVisibleText(container)).toContain('B02 so với 2025-09');

    // Budget stop
    testState.queryClient.clear();
    testState.aiMeter = { aiOn: true, state: 'stop', resetAt: '2026-10-01T00:00:00Z' };
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementVarianceCommentaryCard
              period="2026-09"
              legalEntityId={ENTITY_A}
              regime="tt133"
              b01Balanced
              compareB02Period="2025-09"
              compareB01AsOf="2025-12-31"
              variance={SAMPLE_VARIANCE}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(container.querySelector('[data-testid="statement-commentary-ai-trigger"]')).toBeNull();

    // English locale localizes basis summary with "vs"
    testState.queryClient.clear();
    testState.aiMeter = { aiOn: true, state: 'ok', resetAt: null };
    await act(async () => {
      setActiveLocale('en');
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementVarianceCommentaryCard
              period="2026-09"
              legalEntityId={ENTITY_A}
              regime="tt133"
              b01Balanced
              compareB02Period="2025-09"
              compareB01AsOf="2025-12-31"
              variance={SAMPLE_VARIANCE}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(collectVisibleText(container)).toContain('B02 vs 2025-09');
    const enTrigger = container.querySelector('[data-testid="statement-commentary-ai-trigger"]');
    expect(enTrigger).not.toBeNull();
    expect(enTrigger?.getAttribute('class') ?? '').toContain('h-auto');
    expect(enTrigger?.getAttribute('class') ?? '').toContain('py-2');
  });

  it('supports B01 drilldown with compareToDate only (start-of-year balance) and renders prior & delta KPIs', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    testState.drilldownHandler = async () => ({
      legalEntityId: ENTITY_A,
      regime: 'tt133',
      statement: 'b01',
      lineCode: '110',
      lineLabel: 'Tiền và các khoản tương đương tiền',
      fromDate: '2026-09-01',
      toDate: '2026-09-30',
      compareFromDate: null,
      compareToDate: '2025-12-31',
      lineTotal: {
        current: '120000000',
        prior: '80000000',
        deltaVnd: '40000000',
        deltaPct: '50.00',
        direction: 'up',
      },
      accounts: [
        {
          accountCode: '1121',
          accountName: 'Tiền Việt Nam',
          current: '120000000',
          prior: '80000000',
          deltaVnd: '40000000',
          deltaPct: '50.00',
          direction: 'up',
        },
      ],
      vouchers: [],
      truncated: false,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementDrilldownSheet
              open
              onClose={() => undefined}
              slug="demo-org"
              period="2026-09"
              legalEntityId={ENTITY_A}
              sheetId="drilldown-b01-test"
              target={{
                statement: 'b01',
                lineCode: '110',
                lineLabel: 'Tiền và các khoản tương đương tiền',
                fromDate: '2026-09-01',
                toDate: '2026-09-30',
                compareToDate: '2025-12-31',
                compareLabel: 'Số đầu năm (31/12/2025)',
              }}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    expect(testState.drilldownCalls).toHaveLength(1);
    expect(testState.drilldownCalls[0]).toMatchObject({
      statement: 'b01',
      lineCode: '110',
      toDate: '2026-09-30',
      compareToDate: '2025-12-31',
    });
    expect(testState.drilldownCalls[0]?.compareFromDate).toBeUndefined();
    expect(container.querySelector('[data-testid="statement-drilldown-prior"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="statement-drilldown-delta-vnd"]')).not.toBeNull();
    expect(collectVisibleText(container)).toContain('+50,00%');
  });
});

describe('Wave 7C-1B i18n parity and DESIGN.md 1.1 / #1210 guardrails (#10959)', () => {
  it('keeps vi and en ledger variance/drilldown/commentary keys in lockstep with zero Hỏi Ly or em dashes', () => {
    const sections = ['variance', 'drilldown', 'commentary'] as const;
    for (const section of sections) {
      const viKeys = Object.keys(viMessages.ledger[section]).sort();
      const enKeys = Object.keys(en.ledger[section]).sort();
      expect(viKeys, section).toEqual(enKeys);
    }
    expect(Object.keys(viMessages.ledger.drilldown.sourceKinds).sort()).toEqual(
      Object.keys(en.ledger.drilldown.sourceKinds).sort(),
    );
    expect(Object.keys(viMessages.ledger.commentary.aiState).sort()).toEqual(
      Object.keys(en.ledger.commentary.aiState).sort(),
    );

    const files = [
      join(import.meta.dirname, '..', 'src', 'components', 'finance', 'statement-drilldown-sheet.tsx'),
      join(import.meta.dirname, '..', 'src', 'lib', 'statement-variance.ts'),
      join(import.meta.dirname, '..', 'src', 'routes', 'ledger.tsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly|trợ lý|assistant/i);
      expect(src, file).not.toContain('\u2014');
    }
  });
});
