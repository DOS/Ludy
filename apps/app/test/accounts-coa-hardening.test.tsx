// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted UI tests for Wave 24-3 (#12878):
// - Fail-closed orgMatchesSlug gating on ChartOfAccountsCard (accounts.list, browserAccountsQuery, mutations, CSV export)
// - Synchronous [slug, entity.legalEntityId] state reset (adding dialog, search query, class filter, showInactive, CSV status)
// - Global vs VN effective-date parity (localCalendarIsoDate vs vietnamToday) passed consistently alongside legalEntityId
// - Active / Custom / Inactive + chart-style summary strip
// - Enriched formula-safe UTF-8 BOM RFC 4180 CRLF Audit CSV with resolved class + chartStyle + dated sanitized filename
//   across TT133, TT99, US GAAP, UK GAAP, and IFRS for SMEs, reading live search synchronously on click
// - Visual UX Gate: Desktop 1440px & Mobile 375px layout guards, >=44px targets, tabular-nums, WCAG 2.5.3 Label-in-Name
//   in EN & VI, 1:1 EN/VI i18n parity, zero coworker chat controls, zero DOS/An Nhan branding, and backward compatibility.
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vietnamToday } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildChartOfAccountsAuditCsv,
  buildChartOfAccountsCsv,
  CHART_OF_ACCOUNTS_AUDIT_CSV_HEADERS,
  CHART_OF_ACCOUNTS_CSV_HEADERS,
  CHART_OF_ACCOUNTS_CSV_UTF8_BOM,
  chartEffectiveToday,
  chartOfAccountsCsvFilename,
  escapeChartCsvCell,
  localCalendarIsoDate,
  neutralizeChartCsvCell,
  resolveChartOrgMatch,
  summarizeChartOfAccounts,
  type ChartAccount,
} from '../src/lib/accounts.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const ENTITY_VN = '0195e000-0000-7000-8000-0000000000a1';
const ENTITY_US = '0195e000-0000-7000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routeParams: { slug: 'acme-vn' } as { slug?: unknown } | undefined,
  entity: {
    ready: true,
    legalEntityId: '0195e000-0000-7000-8000-0000000000a1' as string | undefined,
    entities: [
      { id: '0195e000-0000-7000-8000-0000000000a1', name: 'Acme Vietnam Co., Ltd', isDefault: true },
      { id: '0195e000-0000-7000-8000-0000000000b2', name: 'Acme US LLC', isDefault: false },
    ],
  },
  org: { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' } as {
    slug?: string;
    role?: 'owner' | 'admin' | 'member' | 'viewer';
    localizationPack?: 'vn' | 'global';
    baseCurrency?: string;
  } | null,
  orgPending: false,
  orgError: null as Error | null,
  accountsByKey: {} as Record<string, ChartAccount[]>,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  mutationCalls: [] as Array<{ path: string; input: unknown }>,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => state.routeParams,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => state.entity,
}));

vi.mock('../src/components/form-dialog.tsx', async () => {
  const React = await import('react');
  return {
    useLive: () => ({ current: true }),
    FormDialog: (p: {
      title: string;
      submitLabel: string;
      submitDisabled?: boolean;
      onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
      onClose: () => void;
      children: unknown;
    }) =>
      React.createElement(
        'form',
        { 'aria-label': p.title, 'data-testid': 'mock-add-subaccount-dialog', onSubmit: p.onSubmit },
        p.children as never,
        React.createElement(
          'button',
          { type: 'submit', disabled: p.submitDisabled, 'data-testid': 'mock-dialog-submit' },
          p.submitLabel,
        ),
        React.createElement('button', { type: 'button', onClick: p.onClose, 'data-testid': 'mock-dialog-close' }, 'Close'),
      ),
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
                  if (state.orgPending) return new Promise(() => undefined);
                  if (state.orgError) throw state.orgError;
                  return state.org;
                }
                if (key === 'accounts.list') {
                  const le =
                    opts.input && typeof opts.input === 'object' && 'legalEntityId' in opts.input
                      ? String((opts.input as { legalEntityId?: string }).legalEntityId ?? '')
                      : '__default__';
                  return state.accountsByKey[le] ?? state.accountsByKey.__default__ ?? [];
                }
                return [];
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          const key = path.join('.');
          return (opts: object = {}) => ({
            mutationFn: async (input: unknown) => {
              state.mutationCalls.push({ path: key, input });
              return { id: '0195e000-9999-7000-8000-000000000001', code: '1121.TEST', name: 'Test', active: true };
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
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Bootstrap scoped DOM before react-dom/client so React 19 tracks input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AddSubAccountDialog, ChartOfAccountsCard } = await import('../src/routes/accounts.tsx');

const tt = (code: string, name: string, parentCode: string | null = null): ChartAccount => ({
  code,
  name,
  parentCode,
  rootCode: code,
  active: true,
  custom: false,
});

const sub = (code: string, parentCode: string, rootCode: string, active: boolean, name: string): ChartAccount => ({
  code,
  name,
  parentCode,
  rootCode,
  active,
  custom: true,
});

const globalStd = (code: string, name: string): ChartAccount => ({
  code,
  name,
  parentCode: null,
  rootCode: code,
  active: true,
  custom: false,
});

const VN_TT133_CHART: ChartAccount[] = [
  tt('111', 'Tiền mặt'),
  tt('112', 'Tiền gửi ngân hàng'),
  sub('1121.VCB', '112', '112', true, 'Vietcombank VND'),
  sub('1121.ACB', '112', '112', false, 'Ngân hàng ACB đã đóng'),
  tt('211', 'Tài sản cố định hữu hình'),
  tt('331', 'Phải trả cho người bán'),
  tt('411', 'Vốn đầu tư của chủ sở hữu'),
  tt('511', 'Doanh thu bán hàng và cung cấp dịch vụ'),
  tt('6422', 'Chi phí quản lý doanh nghiệp', '642'),
  tt('711', 'Thu nhập khác'),
  tt('811', 'Chi phí khác'),
  tt('911', 'Xác định kết quả kinh doanh'),
];

const VN_TT99_CHART: ChartAccount[] = [
  tt('111', 'Tiền mặt'),
  tt('112', 'Tiền gửi ngân hàng'),
  tt('211', 'Tài sản cố định hữu hình'),
  tt('3331', 'Thuế giá trị gia tăng phải nộp', '333'),
  tt('4211', 'Lợi nhuận sau thuế chưa phân phối năm trước', '421'),
  tt('5111', 'Doanh thu bán hàng hóa', '511'),
  tt('642', 'Chi phí quản lý doanh nghiệp'),
  tt('821', 'Chi phí thuế thu nhập doanh nghiệp'),
];

const US_GAAP_CHART: ChartAccount[] = [
  globalStd('1000', 'Cash on Hand'),
  globalStd('1010', 'Operating Checking Account'),
  globalStd('2000', 'Accounts Payable'),
  globalStd('3000', 'Common Stock'),
  globalStd('4000', 'Operating Revenue'),
  globalStd('5000', 'Cost of Goods Sold'),
  globalStd('6200', 'General and Administrative Expenses'),
  globalStd('7000', 'Interest Income'),
  globalStd('7100', 'Interest Expense'),
  globalStd('8000', 'Income Tax Expense'),
  globalStd('8900', 'Income Summary'),
];

const UK_GAAP_CHART: ChartAccount[] = [
  globalStd('1000', 'Cash at Bank and in Hand'),
  globalStd('2000', 'Trade Creditors'),
  globalStd('3000', 'Called Up Share Capital'),
  globalStd('4000', 'Turnover'),
  globalStd('5000', 'Cost of Sales'),
  globalStd('6200', 'Administrative Expenses'),
  globalStd('7000', 'Interest Receivable'),
  globalStd('8000', 'Tax on Profit'),
];

const IFRS_SME_CHART: ChartAccount[] = [
  globalStd('1000', 'Cash and Cash Equivalents'),
  globalStd('2000', 'Trade and Other Payables'),
  globalStd('3000', 'Issued Capital'),
  globalStd('4000', 'Revenue from Contracts with Customers'),
  globalStd('5000', 'Cost of Inventories'),
  globalStd('6200', 'Operating Expenses'),
  globalStd('7000', 'Finance Income'),
  globalStd('8000', 'Income Tax Expense'),
  globalStd('8900', 'Retained Earnings Summary'),
];

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

function getByPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function extractPlaceholders(value: string): string[] {
  return [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

function extractAriaLabeledControls(html: string): Array<{ tag: string; ariaLabel: string; visibleText: string }> {
  const controls: Array<{ tag: string; ariaLabel: string; visibleText: string }> = [];
  const re = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  for (const match of html.matchAll(re)) {
    const tag = match[1]!.toLowerCase();
    const attrs = match[2]!;
    const inner = match[3]!;
    const ariaMatch = attrs.match(/\baria-label="([^"]+)"/i);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1]!
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&#x27;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>');
    const visibleText = inner
      .replace(/<[^>]+>/g, ' ')
      .replaceAll('&amp;', '&')
      .replaceAll('&quot;', '"')
      .replaceAll('&#x27;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replace(/\s+/g, ' ')
      .trim();
    if (visibleText.length === 0) continue;
    controls.push({ tag, ariaLabel, visibleText });
  }
  return controls;
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'search';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Chart of Accounts hardening helpers (#12878)', () => {
  it('enforces fail-closed resolveChartOrgMatch across tenant mismatch, pending browser fetch, org error, and SSR compatibility', () => {
    expect(resolveChartOrgMatch({ routeSlug: 'acme', propSlug: 'acme', loadedOrgSlug: 'acme', isBrowser: true })).toEqual({
      slug: 'acme',
      orgMatchesSlug: true,
    });
    // Cross-tenant stale org cache fails closed.
    expect(resolveChartOrgMatch({ routeSlug: 'beta', propSlug: 'beta', loadedOrgSlug: 'acme', isBrowser: true })).toEqual({
      slug: 'beta',
      orgMatchesSlug: false,
    });
    // Route slug vs prop slug mismatch fails closed.
    expect(resolveChartOrgMatch({ routeSlug: 'beta', propSlug: 'acme', loadedOrgSlug: 'beta', isBrowser: true })).toEqual({
      slug: 'beta',
      orgMatchesSlug: false,
    });
    // Pending org.get in browser runtime fails closed.
    expect(resolveChartOrgMatch({ routeSlug: 'acme', loadedOrgSlug: undefined, hasOrgData: false, isBrowser: true })).toEqual({
      slug: 'acme',
      orgMatchesSlug: false,
    });
    // Resolved org.data with missing/blank slug fails closed even outside browser.
    expect(resolveChartOrgMatch({ routeSlug: 'acme', loadedOrgSlug: undefined, hasOrgData: true, isBrowser: false })).toEqual({
      slug: 'acme',
      orgMatchesSlug: false,
    });
    // Error fails closed.
    expect(resolveChartOrgMatch({ routeSlug: 'acme', loadedOrgSlug: 'acme', orgError: new Error('500'), isBrowser: true })).toEqual({
      slug: 'acme',
      orgMatchesSlug: false,
    });
    // Detached component with loaded org data fails closed.
    expect(resolveChartOrgMatch({ routeSlug: undefined, propSlug: undefined, loadedOrgSlug: 'acme', isBrowser: false })).toEqual({
      slug: undefined,
      orgMatchesSlug: false,
    });
    // Isolated non-browser SSR unit test without seeded org.get stays compatible.
    expect(resolveChartOrgMatch({ routeSlug: 'acme', loadedOrgSlug: undefined, hasOrgData: false, isBrowser: false })).toEqual({
      slug: 'acme',
      orgMatchesSlug: true,
    });
    expect(resolveChartOrgMatch({ routeSlug: undefined, propSlug: 'acme-global', loadedOrgSlug: undefined, hasOrgData: false, isBrowser: false })).toEqual({
      slug: 'acme-global',
      orgMatchesSlug: true,
    });
  });

  it('resolves Global local calendar ISO date vs VN vietnamToday cleanly and falls back safely on invalid Date', () => {
    const sample = new Date('2026-12-25T17:30:00.000Z');
    const expectedLocal = `${String(sample.getFullYear()).padStart(4, '0')}-${String(sample.getMonth() + 1).padStart(2, '0')}-${String(sample.getDate()).padStart(2, '0')}`;
    expect(localCalendarIsoDate(sample)).toBe(expectedLocal);
    expect(chartEffectiveToday({ isGlobal: true, now: sample })).toBe(expectedLocal);
    expect(chartEffectiveToday({ isGlobal: false, now: sample })).toBe(vietnamToday(sample));
    expect(chartEffectiveToday({ isGlobal: false, now: sample })).toBe('2026-12-26');
    expect(localCalendarIsoDate(new Date('invalid'))).toBe(vietnamToday());
  });

  it('summarizes Active, Custom, Inactive, Standard counts and chart style across VN and Global charts', () => {
    expect(summarizeChartOfAccounts(VN_TT133_CHART)).toEqual({
      total: 12,
      active: 11,
      custom: 2,
      inactive: 1,
      standard: 10,
      chartStyle: 'vn',
    });
    expect(summarizeChartOfAccounts(US_GAAP_CHART)).toEqual({
      total: 11,
      active: 11,
      custom: 0,
      inactive: 0,
      standard: 11,
      chartStyle: 'global',
    });
    expect(summarizeChartOfAccounts([], { fallbackStyle: 'global' })).toEqual({
      total: 0,
      active: 0,
      custom: 0,
      inactive: 0,
      standard: 0,
      chartStyle: 'global',
    });
  });

  it('builds enriched formula-safe Audit CSV with resolved class and chartStyle across TT133, TT99, US GAAP, UK GAAP, and IFRS for SMEs', () => {
    // Legacy 6-column builder remains 100% backward compatible when options are omitted.
    const legacy = buildChartOfAccountsCsv(VN_TT133_CHART.slice(0, 1));
    expect(legacy.startsWith(CHART_OF_ACCOUNTS_CSV_UTF8_BOM)).toBe(true);
    expect(legacy.slice(1).split('\r\n')[0]).toBe(CHART_OF_ACCOUNTS_CSV_HEADERS.join(','));
    expect(chartOfAccountsCsvFilename('all')).toBe('chart-of-accounts.csv');

    // Enriched 8-column Audit CSV across all 5 regimes + 'other' class fallback.
    const regimes: ReadonlyArray<{
      label: string;
      rows: ChartAccount[];
      expectedStyle: 'vn' | 'global';
      checks: ReadonlyArray<[string, string]>;
    }> = [
      {
        label: 'TT133',
        rows: [...VN_TT133_CHART, sub('Z999', '112', '112', true, 'Unclassified Custom')],
        expectedStyle: 'vn',
        checks: [
          ['111', 'asset'],
          ['1121.VCB', 'asset'],
          ['331', 'liability'],
          ['411', 'equity'],
          ['511', 'revenue'],
          ['6422', 'expense'],
          ['711', 'revenue'],
          ['811', 'expense'],
          ['911', 'equity'],
          ['Z999', 'other'],
        ],
      },
      {
        label: 'TT99',
        rows: VN_TT99_CHART,
        expectedStyle: 'vn',
        checks: [
          ['111', 'asset'],
          ['3331', 'liability'],
          ['4211', 'equity'],
          ['5111', 'revenue'],
          ['642', 'expense'],
          ['821', 'expense'],
        ],
      },
      {
        label: 'US GAAP',
        rows: US_GAAP_CHART,
        expectedStyle: 'global',
        checks: [
          ['1000', 'asset'],
          ['2000', 'liability'],
          ['3000', 'equity'],
          ['4000', 'revenue'],
          ['5000', 'expense'],
          ['7000', 'revenue'],
          ['7100', 'expense'],
          ['8000', 'expense'],
          ['8900', 'equity'],
        ],
      },
      {
        label: 'UK GAAP',
        rows: UK_GAAP_CHART,
        expectedStyle: 'global',
        checks: [
          ['1000', 'asset'],
          ['2000', 'liability'],
          ['3000', 'equity'],
          ['4000', 'revenue'],
          ['5000', 'expense'],
          ['7000', 'revenue'],
          ['8000', 'expense'],
        ],
      },
      {
        label: 'IFRS for SMEs',
        rows: IFRS_SME_CHART,
        expectedStyle: 'global',
        checks: [
          ['1000', 'asset'],
          ['2000', 'liability'],
          ['3000', 'equity'],
          ['4000', 'revenue'],
          ['5000', 'expense'],
          ['7000', 'revenue'],
          ['8000', 'expense'],
          ['8900', 'equity'],
        ],
      },
    ];

    for (const regime of regimes) {
      const csv = buildChartOfAccountsAuditCsv(regime.rows);
      expect(csv.startsWith(CHART_OF_ACCOUNTS_CSV_UTF8_BOM), regime.label).toBe(true);
      expect(csv.endsWith('\r\n'), regime.label).toBe(true);
      const lines = csv.slice(1).split('\r\n').filter(Boolean);
      expect(lines[0], regime.label).toBe(CHART_OF_ACCOUNTS_AUDIT_CSV_HEADERS.join(','));
      expect(lines.length, regime.label).toBe(regime.rows.length + 1);
      for (const [code, expectedClass] of regime.checks) {
        const line = lines.find((l) => l.startsWith(`${code},`));
        expect(line, `${regime.label} row ${code}`).toBeDefined();
        const cols = line!.split(',');
        expect(cols[2], `${regime.label} class for ${code}`).toBe(expectedClass);
        expect(cols[3], `${regime.label} chartStyle for ${code}`).toBe(regime.expectedStyle);
      }
    }

    // Formula neutralization across =, +, -, @, \t, \r, \n, leading whitespace, and invisible Unicode.
    const payloads = [
      '=HYPERLINK("http://evil.example","Click")',
      '+1+1',
      '-2+3',
      '@SUM(A1:A2)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   \u200B\uFEFF\u200E=CMD()',
      '\u{E0001}+CMD()',
    ];
    for (const payload of payloads) {
      const neutralized = neutralizeChartCsvCell(payload);
      expect(neutralized.startsWith("'"), `neutralize ${JSON.stringify(payload)}`).toBe(true);
      const escaped = escapeChartCsvCell(payload);
      expect(escaped.startsWith("'") || escaped.startsWith('"\''), `escape ${JSON.stringify(payload)}`).toBe(true);
    }

    // Dated sanitized filenames.
    expect(chartOfAccountsCsvFilename('all', 'acme-vn', '2026-12-25')).toBe('acme-vn-chart-of-accounts-2026-12-25.csv');
    expect(chartOfAccountsCsvFilename('asset', 'Công ty/../US\u200B', '2026-12-24')).toBe(
      'cong-ty-us-chart-of-accounts-asset-2026-12-24.csv',
    );
    // Invalid calendar date is dropped safely.
    expect(chartOfAccountsCsvFilename('all', 'acme-vn', '2026-02-30')).toBe('acme-vn-chart-of-accounts.csv');
  });
});

describe('ChartOfAccountsCard mounted hardening UI (#12878)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.routeParams = { slug: 'acme-vn' };
    state.entity = {
      ready: true,
      legalEntityId: ENTITY_VN,
      entities: [
        { id: ENTITY_VN, name: 'Acme Vietnam Co., Ltd', isDefault: true },
        { id: ENTITY_US, name: 'Acme US LLC', isDefault: false },
      ],
    };
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.orgPending = false;
    state.orgError = null;
    state.accountsByKey = {
      __default__: VN_TT133_CHART,
      [ENTITY_VN]: VN_TT133_CHART,
      [ENTITY_US]: US_GAAP_CHART,
    };
    state.queryCalls.length = 0;
    state.mutationCalls.length = 0;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountNode(
    node: ReactNode,
    locale: 'en' | 'vi' = 'en',
  ): Promise<{ container: FakeDomNode; rerender: (next: ReactNode) => Promise<void> }> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (child: ReactNode) => (
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          {child}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(node));
      await flushAsync();
    });
    return {
      container,
      rerender: async (next: ReactNode) => {
        await act(async () => {
          root.render(wrap(next));
          await flushAsync();
        });
      },
    };
  }

  it('fails closed when org.get is pending, mismatched, or errored (0 accounts.list queries and 0 leaked rows)', async () => {
    // 1. Pending org.get -> renders skeleton, zero accounts.list queries.
    state.orgPending = true;
    const mount1 = await mountNode(<ChartOfAccountsCard canManage orgSlug="acme-vn" defaultBrowserOpen />);
    expect(mount1.container.querySelector('[data-testid="coa-skeleton"]')).not.toBeNull();
    expect(mount1.container.querySelector('[data-testid="coa-browser-toggle"]')).toBeNull();
    expect(mount1.container.querySelector('[data-testid="coa-export-csv"]')).toBeNull();
    expect(mount1.container.querySelector('[data-testid="coa-summary-strip"]')).toBeNull();
    expect(state.queryCalls.filter((c) => c.path === 'accounts.list')).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // 2. Stale org.data from another tenant -> fails closed, zero accounts.list queries, zero leaked rows.
    state.qc.clear();
    state.queryCalls.length = 0;
    state.orgPending = false;
    state.routeParams = { slug: 'beta-tenant' };
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.qc.setQueryData(['org', 'get'], state.org);
    state.qc.setQueryData(['accounts', 'list'], VN_TT133_CHART);
    const mount2 = await mountNode(<ChartOfAccountsCard canManage orgSlug="beta-tenant" defaultBrowserOpen />);
    expect(mount2.container.querySelector('[data-testid="coa-skeleton"]')).not.toBeNull();
    expect(mount2.container.textContent).not.toContain('Vietcombank');
    expect(state.queryCalls.filter((c) => c.path === 'accounts.list')).toHaveLength(0);
    await domHarness.teardownScopedDom();

    // 3. org.get error -> renders LoadError instead of hanging on skeleton.
    state.qc.clear();
    state.queryCalls.length = 0;
    state.orgError = new Error('Tenant check unavailable');
    const mount3 = await mountNode(<ChartOfAccountsCard canManage orgSlug="beta-tenant" defaultBrowserOpen />);
    await waitUntil(() => mount3.container.textContent.includes('Tenant check unavailable'), 'org LoadError rendered');
    expect(mount3.container.querySelector('[data-testid="coa-skeleton"]')).toBeNull();
    expect(state.queryCalls.filter((c) => c.path === 'accounts.list')).toHaveLength(0);
  });

  it('passes effective date consistently alongside legalEntityId for both VN and Global orgs and renders summary strip', async () => {
    const { container, rerender } = await mountNode(<ChartOfAccountsCard canManage orgSlug="acme-vn" defaultBrowserOpen />);
    await waitUntil(() => container.querySelector('[data-testid="coa-summary-strip"]') !== null, 'VN summary strip rendered');

    // VN org passes { legalEntityId: ENTITY_VN, date: vietnamToday() }.
    const vnBrowserCall = state.queryCalls.find(
      (c) =>
        c.path === 'accounts.list' &&
        typeof c.input === 'object' &&
        c.input !== null &&
        'legalEntityId' in c.input,
    );
    expect(vnBrowserCall?.input).toEqual({ legalEntityId: ENTITY_VN, date: vietnamToday() });

    // Summary strip displays Active / Custom / Inactive + Vietnam chart style.
    expect(container.querySelector('[data-testid="coa-summary-active"]')?.textContent).toBe('Active: 11');
    expect(container.querySelector('[data-testid="coa-summary-custom"]')?.textContent).toBe('Custom: 2');
    expect(container.querySelector('[data-testid="coa-summary-inactive"]')?.textContent).toBe('Inactive: 1');
    expect(container.querySelector('[data-testid="coa-summary-style"]')?.textContent).toBe(en.accounts.chartStyleVn);

    // Global org passes { legalEntityId: ENTITY_US, date: localCalendarIsoDate() } and renders Global chart style.
    state.qc.clear();
    state.queryCalls.length = 0;
    state.routeParams = { slug: 'acme-us' };
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.entity = { ...state.entity, legalEntityId: ENTITY_US };
    await rerender(<ChartOfAccountsCard canManage isGlobal orgSlug="acme-us" defaultBrowserOpen />);
    await waitUntil(
      () => container.querySelector('[data-testid="coa-summary-style"]')?.textContent === en.accounts.chartStyleGlobal,
      'Global summary strip rendered',
    );

    const globalBrowserCall = state.queryCalls.find(
      (c) =>
        c.path === 'accounts.list' &&
        typeof c.input === 'object' &&
        c.input !== null &&
        'legalEntityId' in c.input,
    );
    expect(globalBrowserCall?.input).toEqual({ legalEntityId: ENTITY_US, date: localCalendarIsoDate() });
    expect(container.querySelector('[data-testid="coa-summary-active"]')?.textContent).toBe('Active: 11');
    expect(container.querySelector('[data-testid="coa-summary-custom"]')?.textContent).toBe('Custom: 0');
    expect(container.querySelector('[data-testid="coa-summary-inactive"]')?.textContent).toBe('Inactive: 0');
  });

  it('synchronously resets adding dialog, query, filter, showInactive, and CSV status on legal-entity and org switches', async () => {
    const { container, rerender } = await mountNode(<ChartOfAccountsCard canManage orgSlug="acme-vn" defaultBrowserOpen />);
    await waitUntil(() => container.querySelector('[data-testid="coa-search-input"]') !== null, 'COA browser mounted');

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const blobs: Blob[] = [];
    const filenames: string[] = [];

    const createSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          filenames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return `blob:coa-test-${blobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      // 1. Activate search query, filter, showInactive, open add dialog, and export CSV.
      const searchInput = container.querySelector('[data-testid="coa-search-input"]')!;
      await act(async () => {
        setInputValue(searchInput, 'vietcombank');
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="coa-filter-asset"]')!);
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="coa-toggle-inactive"]')!);
      });
      const addButton = container
        .querySelectorAll('button')
        .find((b) => b.textContent.trim() === en.accounts.addTitle);
      expect(addButton).toBeDefined();
      await act(async () => {
        clickNode(addButton!);
      });
      expect(container.querySelector('[data-testid="mock-add-subaccount-dialog"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="coa-filter-asset"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="coa-toggle-inactive"]')?.getAttribute('aria-pressed')).toBe('true');

      // Mutate DOM input synchronously right before CSV click to a disjoint code ('111' vs React state 'vietcombank')
      // so this assertion fails unless handleExportCsv reads searchInputRef.current.value synchronously on click.
      const liveInput = container.querySelector('[data-testid="coa-search-input"]')!;
      fakeValueSetter.call(liveInput, '111');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="coa-export-csv"]')!);
      });

      expect(blobs).toHaveLength(1);
      expect(filenames[0]).toBe(`acme-vn-chart-of-accounts-asset-${vietnamToday()}.csv`);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await blobs[0]!.arrayBuffer());
      expect(csvText.startsWith(CHART_OF_ACCOUNTS_CSV_UTF8_BOM)).toBe(true);
      const csvLines = csvText.slice(1).split('\r\n').filter(Boolean);
      expect(csvLines[0]).toBe('code,name,class,chartStyle,parentCode,rootCode,type,status');
      expect(csvLines).toHaveLength(2);
      expect(csvLines[1]).toBe('111,Tiền mặt,asset,vn,,111,standard,active');
      expect(container.querySelector('[data-testid="coa-live-status"]')?.textContent).toBe('Exported 1 accounts to CSV.');

      // 2. Switch legalEntityId -> synchronously resets adding, query, filter, showInactive, and CSV live status.
      state.entity = { ...state.entity, legalEntityId: ENTITY_US };
      await rerender(<ChartOfAccountsCard canManage orgSlug="acme-vn" defaultBrowserOpen />);
      await waitUntil(() => container.querySelector('[data-testid="coa-search-input"]') !== null, 'entity switched');

      expect(container.querySelector('[data-testid="mock-add-subaccount-dialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="coa-search-input"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="coa-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="coa-filter-asset"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="coa-toggle-inactive"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="coa-live-status"]')?.textContent).toBe('');

      // 3. Re-dirty state and switch org slug -> resets again synchronously.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="coa-filter-revenue"]')!);
      });
      expect(container.querySelector('[data-testid="coa-filter-revenue"]')?.getAttribute('aria-pressed')).toBe('true');
      state.routeParams = { slug: 'beta-global' };
      state.org = { slug: 'beta-global', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
      state.qc.setQueryData(['org', 'get'], state.org);
      await rerender(<ChartOfAccountsCard canManage isGlobal orgSlug="beta-global" defaultBrowserOpen />);
      await waitUntil(() => container.querySelector('[data-testid="coa-filter-all"]') !== null, 'org switched');
      expect(container.querySelector('[data-testid="coa-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="coa-filter-revenue"]')?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="coa-live-status"]')?.textContent).toBe('');
    } finally {
      createSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('blocks AddSubAccountDialog submission when orgMatchesSlug is false even with valid form inputs', async () => {
    const { container } = await mountNode(
      <AddSubAccountDialog accounts={VN_TT133_CHART} orgMatchesSlug={false} onClose={() => undefined} />,
    );
    const inputs = container.querySelectorAll('input');
    const select = container.querySelector('select')!;
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    // Populate valid name, parent account, and unique sub-account code so orgMatchesSlug=false is the sole guard.
    await act(async () => {
      setInputValue(inputs[0]!, 'Techcombank VND');
      for (const opt of select.options) {
        opt.selected = opt.value === '112';
      }
      select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      setInputValue(inputs[1]!, '1121.TCB');
    });
    const submitBtn = container.querySelector('[data-testid="mock-dialog-submit"]')!;
    expect(submitBtn.disabled).toBe(true);
    const form = container.querySelector('[data-testid="mock-add-subaccount-dialog"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(state.mutationCalls).toHaveLength(0);
  });
});

describe('Chart of Accounts Visual UX Gate, WCAG 2.5.3, and i18n parity (#12878)', () => {
  it.each(['en', 'vi'] as const)(
    'satisfies WCAG 2.5.3 verbatim visible-text prefix in aria-labels across %s',
    (locale) => {
      const qc = new QueryClient();
      qc.setQueryData(['org', 'get'], { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' });
      qc.setQueryData(['accounts', 'list'], VN_TT133_CHART);
      qc.setQueryData(['accounts', 'list', { legalEntityId: ENTITY_VN, date: vietnamToday() }], VN_TT133_CHART);
      state.routeParams = { slug: 'acme-vn' };
      state.entity = { ready: true, legalEntityId: ENTITY_VN, entities: [] };

      const html = renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
            <ChartOfAccountsCard canManage orgSlug="acme-vn" defaultBrowserOpen />
          </IntlProvider>
        </QueryClientProvider>,
      );

      const controls = extractAriaLabeledControls(html);
      expect(controls.length).toBeGreaterThanOrEqual(4);
      for (const ctrl of controls) {
        expect(
          ctrl.ariaLabel.startsWith(ctrl.visibleText),
          `${locale} <${ctrl.tag}> WCAG 2.5.3: aria-label "${ctrl.ariaLabel}" must start with "${ctrl.visibleText}"`,
        ).toBe(true);
      }
      expect(html).toContain('data-testid="coa-summary-strip"');
      expect(html).toContain('tabular-nums');
      expect(html).toContain('max-md:min-h-11');
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-live="polite"');
    },
  );

  it('maintains 1:1 EN/VI i18n key and placeholder parity under accounts.* with zero banned branding or coworker chat', () => {
    const enPaths = collectKeyPaths(en.accounts as unknown as Record<string, unknown>);
    const viPaths = collectKeyPaths(viMessages.accounts as unknown as Record<string, unknown>);
    expect(viPaths).toEqual(enPaths);

    for (const path of enPaths) {
      const enVal = getByPath(en.accounts as unknown as Record<string, unknown>, path);
      const viVal = getByPath(viMessages.accounts as unknown as Record<string, unknown>, path);
      expect(typeof enVal, `en.accounts.${path}`).toBe('string');
      expect(typeof viVal, `vi.accounts.${path}`).toBe('string');
      expect(extractPlaceholders(viVal as string), `placeholders for accounts.${path}`).toEqual(
        extractPlaceholders(enVal as string),
      );
      expect(enVal as string).not.toContain('—');
      expect(viVal as string).not.toContain('—');
    }

    const src = readFileSync(new URL('../src/routes/accounts.tsx', import.meta.url), 'utf8');
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(codeOnly).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
    expect(codeOnly).not.toMatch(/\bAn\s+Nhân\b/i);
    expect(codeOnly).not.toMatch(/\bDOS\b/);
    expect(codeOnly).not.toContain('transition-all');
    expect(codeOnly).toContain('flex-wrap');
    expect(codeOnly).toContain('min-w-0');
    expect(codeOnly).toContain('break-words');
    expect(codeOnly).toContain('tabular-nums');
    expect(codeOnly).toContain('min-h-11');
  });
});
