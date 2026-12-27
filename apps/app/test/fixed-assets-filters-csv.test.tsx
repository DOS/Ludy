// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Fixed Assets & Prepaid Tools search, lifecycle status filters,
// decimal.js filtered KPI totals, formula-safe UTF-8 BOM RFC-4180 CRLF CSV export,
// VN/Global copy parity, .accounting-table-region containment, and >= 44px mobile targets (#12300).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FixedAsset } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  countFixedAssetsByStatus,
  deriveFixedAssetStatus,
  filterFixedAssets,
  isFixedAssetActive,
  isFixedAssetDisposalPending,
  isFixedAssetFullyDepreciated,
  matchesFixedAssetSearch,
  normalizeFixedAssetSearchText,
  summarizeFixedAssets,
} from '../src/lib/fixed-assets.ts';
import {
  FIXED_ASSETS_CSV_UTF8_BOM,
  buildFixedAssetsCsv,
  downloadFixedAssetsCsv,
  escapeFixedAssetsCsvCell,
  fixedAssetsCsvFilename,
  formatFixedAssetsCsvDecimalCell,
  neutralizeFixedAssetsCsvText,
  sanitizeFixedAssetsCsvFilename,
} from '../src/lib/fixed-assets-csv.ts';

const queryState = vi.hoisted(() => ({
  data: {} as Record<string, unknown>,
  errors: {} as Record<string, unknown>,
  pending: {} as Record<string, boolean>,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: '00000000-0000-4000-8000-0000000000e1', ready: true }),
}));

vi.mock('../src/components/finance/capitalization-guard-panel.tsx', () => ({
  CAPITALIZATION_GUARD_ANCHOR_ID: 'capitalization-guard',
  CapitalizationGuardPanel: ({ isGlobalOrg }: { isGlobalOrg?: boolean }) => (
    <div data-testid="capitalization-guard-stub" data-pack={isGlobalOrg ? 'global' : 'vn'} />
  ),
  isAuthorizedForReclassification: () => true,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy((..._args: unknown[]) => Promise.resolve({}), {
      get: (_t, prop: string) => {
        const here = [...path, prop];
        if (prop === 'queryOptions' || prop === 'mutationOptions') {
          return (options: object = {}) => ({ ...options, __path: path.join('.'), queryKey: [path.join('.')] });
        }
        if (prop === 'key') return () => path;
        return node(here);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    apiFetch: () => Promise.reject(new Error('not used in SSR test')),
    queryClient: { invalidateQueries: () => Promise.resolve(), resetQueries: () => Promise.resolve() },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => 'demo',
  };
});

vi.mock('@tanstack/react-query', () => ({
  keepPreviousData: undefined,
  useQuery: (options: { __path?: string }) => {
    const key = options.__path ?? '';
    return {
      data: queryState.data[key],
      error: queryState.errors[key] ?? null,
      isPending: Boolean(queryState.pending[key]),
      isLoading: Boolean(queryState.pending[key]),
      isSuccess: queryState.data[key] !== undefined && !queryState.errors[key],
      isFetching: false,
      refetch: () => Promise.resolve(),
    };
  },
  useMutation: () => ({
    mutate: () => undefined,
    reset: () => undefined,
    isPending: false,
    error: null,
    data: undefined,
    variables: undefined,
  }),
}));

const { FixedAssetsPage } = await import('../src/routes/fixed-assets.tsx');

const SRC = join(import.meta.dirname, '..', 'src');

function makeAsset(overrides: Partial<FixedAsset> = {}): FixedAsset {
  return {
    id: '0190a000-0000-7000-8000-0000000000a1',
    kind: 'fixed_asset',
    name: 'Máy cắt CNC',
    cost: '36000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2026-01',
    months: 36,
    broughtForward: null,
    lastMonth: '2028-12',
    ended: null,
    source: null,
    posted: '6000000',
    postedMonths: 6,
    remaining: '30000000',
    lastPostedMonth: '2026-06',
    disposal: 'none',
    ...overrides,
  };
}

async function renderInOrg(
  element: ReactNode,
  path: string,
  locale: 'vi' | 'en' = 'vi',
  currency = 'VND',
) {
  const rootRoute = createRootRoute();
  const orgRoute = createRoute({ getParentRoute: () => rootRoute, path: '/$slug' });
  const leafRoute = createRoute({
    getParentRoute: () => orgRoute,
    path: path.replace(/^\/[^/]+/, '') || '/',
    component: () => element,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([orgRoute.addChildren([leafRoute])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToString(
      <I18nProvider>
        <OrgCurrencyProvider currency={currency}>
          <RouterProvider router={router} />
        </OrgCurrencyProvider>
      </I18nProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

describe('Fixed Assets search, lifecycle status filters, and decimal.js filtered totals (#12300)', () => {
  const activeAsset = makeAsset({
    id: '0190a000-0000-7000-8000-000000000001',
    name: 'Động cơ điện 3 pha',
    cost: '36000000',
    posted: '6000000',
    remaining: '30000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6274',
  });
  const fullyDepreciatedPrepaid = makeAsset({
    id: '0190a000-0000-7000-8000-000000000002',
    kind: 'prepaid_cost',
    name: 'Phần mềm kế toán 12 tháng',
    cost: '12000000',
    posted: '12000000',
    remaining: '0.00',
    assetAccount: '242',
    accumulatedAccount: null,
    expenseAccount: '6422',
    months: 12,
    postedMonths: 12,
  });
  const endedDoneAsset = makeAsset({
    id: '0190a000-0000-7000-8000-000000000003',
    name: 'Máy in màu văn phòng',
    cost: '18000000',
    posted: '10000000',
    remaining: '8000000',
    ended: { month: '2026-08', reason: 'Thanh lý cho đối tác' },
    disposal: 'done',
  });
  const deferredDisposalWaitingAsset = makeAsset({
    id: '0190a000-0000-7000-8000-000000000007',
    name: 'Máy phát điện dự phòng',
    cost: '150000000',
    posted: '50000000',
    remaining: '100000000',
    ended: null,
    disposal: 'waiting',
  });
  const disposalWaitingAsset = makeAsset({
    id: '0190a000-0000-7000-8000-000000000004',
    name: 'Xe tải giao hàng',
    cost: '500000000',
    posted: '200000000',
    remaining: '300000000',
    ended: { month: '2026-09', reason: 'Nhượng bán xe cũ' },
    disposal: 'waiting',
  });
  const endedCanProposeAsset = makeAsset({
    id: '0190a000-0000-7000-8000-000000000005',
    name: 'Máy nén khí trục vít',
    cost: '90000000',
    posted: '30000000',
    remaining: '60000000',
    ended: { month: '2026-09', reason: 'Hỏng không sửa được' },
    disposal: 'can_propose',
  });
  const endedPrepaid = makeAsset({
    id: '0190a000-0000-7000-8000-000000000006',
    kind: 'prepaid_cost',
    name: 'Kệ kho lắp ghép',
    cost: '9000000',
    posted: '3000000',
    remaining: '6000000',
    assetAccount: '2421',
    accumulatedAccount: null,
    ended: { month: '2026-07', reason: 'Hủy hợp đồng thuê kho' },
    disposal: 'none',
  });

  const register = [
    activeAsset,
    fullyDepreciatedPrepaid,
    endedDoneAsset,
    deferredDisposalWaitingAsset,
    disposalWaitingAsset,
    endedCanProposeAsset,
    endedPrepaid,
  ];

  it('classifies lifecycle statuses accurately including deferred disposal (ended: null, disposal: waiting) and counts each disjoint bucket', () => {
    expect(isFixedAssetActive(activeAsset)).toBe(true);
    expect(isFixedAssetFullyDepreciated(activeAsset)).toBe(false);
    expect(deriveFixedAssetStatus(activeAsset)).toBe('active');

    expect(isFixedAssetActive(fullyDepreciatedPrepaid)).toBe(false);
    expect(isFixedAssetFullyDepreciated(fullyDepreciatedPrepaid)).toBe(true);
    expect(deriveFixedAssetStatus(fullyDepreciatedPrepaid)).toBe('fully_depreciated');

    expect(deriveFixedAssetStatus(endedDoneAsset)).toBe('ended');
    expect(isFixedAssetDisposalPending(endedDoneAsset)).toBe(false);

    // Deferred disposal (#8506): open asset with pending disposal voucher awaits approval.
    expect(isFixedAssetDisposalPending(deferredDisposalWaitingAsset)).toBe(true);
    expect(isFixedAssetActive(deferredDisposalWaitingAsset)).toBe(false);
    expect(isFixedAssetFullyDepreciated(deferredDisposalWaitingAsset)).toBe(false);
    expect(deriveFixedAssetStatus(deferredDisposalWaitingAsset)).toBe('disposal_pending');

    expect(isFixedAssetDisposalPending(disposalWaitingAsset)).toBe(true);
    expect(deriveFixedAssetStatus(disposalWaitingAsset)).toBe('disposal_pending');

    // Stopped asset without an active disposal proposal (can_propose) stays in ended, not disposal_pending.
    expect(isFixedAssetDisposalPending(endedCanProposeAsset)).toBe(false);
    expect(deriveFixedAssetStatus(endedCanProposeAsset)).toBe('ended');

    expect(isFixedAssetDisposalPending(endedPrepaid)).toBe(false);
    expect(deriveFixedAssetStatus(endedPrepaid)).toBe('ended');

    expect(countFixedAssetsByStatus(register)).toEqual({
      all: 7,
      active: 1,
      fully_depreciated: 1,
      ended: 3,
      disposal_pending: 2,
    });
  });

  it('performs Vietnamese-diacritic-insensitive multi-token search across name, accounts, and notes without false UUID substring hits', () => {
    expect(normalizeFixedAssetSearchText('  Động cơ ĐIỆN   3 pha  ')).toBe('dong co dien 3 pha');
    expect(matchesFixedAssetSearch(activeAsset, 'dong co 6274')).toBe(true);
    expect(matchesFixedAssetSearch(activeAsset, '2111 2141')).toBe(true);
    expect(matchesFixedAssetSearch(fullyDepreciatedPrepaid, 'phan mem 242')).toBe(true);
    expect(matchesFixedAssetSearch(endedCanProposeAsset, 'hong khong sua')).toBe(true);
    // Exact full UUID lookup matches, while partial hex/numeric UUID substrings must not pollute results.
    expect(matchesFixedAssetSearch(endedDoneAsset, endedDoneAsset.id)).toBe(true);
    expect(matchesFixedAssetSearch(endedDoneAsset, '000000000003')).toBe(false);
    const uuidNoiseAsset = makeAsset({
      id: '0190ca22-0000-7000-8000-0000000000b9',
      name: 'Bàn họp gỗ',
      assetAccount: '2113',
      accumulatedAccount: '2141',
      expenseAccount: '6422',
    });
    expect(matchesFixedAssetSearch(uuidNoiseAsset, 'cá')).toBe(false);
    expect(matchesFixedAssetSearch(uuidNoiseAsset, 'b9')).toBe(false);
    expect(matchesFixedAssetSearch(activeAsset, 'khong ton tai')).toBe(false);
  });

  it('composes kind tab, lifecycle status, and search query cleanly', () => {
    expect(filterFixedAssets(register, { tab: 'all', status: 'all', query: '' })).toHaveLength(7);
    expect(filterFixedAssets(register, { tab: 'prepaid', status: 'fully_depreciated' }).map((a) => a.id)).toEqual([
      fullyDepreciatedPrepaid.id,
    ]);
    expect(filterFixedAssets(register, { tab: 'fixed_asset', status: 'disposal_pending' }).map((a) => a.id)).toEqual([
      deferredDisposalWaitingAsset.id,
      disposalWaitingAsset.id,
    ]);
    expect(filterFixedAssets(register, { tab: 'fixed_asset', status: 'active' }).map((a) => a.id)).toEqual([
      activeAsset.id,
    ]);
    expect(filterFixedAssets(register, { tab: 'all', status: 'ended', query: 'hong khong sua' }).map((a) => a.id)).toEqual([
      endedCanProposeAsset.id,
    ]);
    expect(filterFixedAssets(register, { tab: 'prepaid', status: 'disposal_pending' })).toEqual([]);
  });

  it('sums filtered KPI totals strictly via decimal.js without JS floating-point drift', () => {
    const usdItems = [
      makeAsset({
        id: 'u1',
        name: 'MacBook A',
        cost: '0.1',
        posted: '0.03',
        remaining: '0.07',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
      }),
      makeAsset({
        id: 'u2',
        name: 'MacBook B',
        cost: '0.2',
        posted: '0.06',
        remaining: '0.14',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
      }),
      makeAsset({
        id: 'u3',
        name: 'Huge Plant',
        cost: '9007199254740993.10',
        posted: '1000.05',
        remaining: '9007199254739993.05',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
      }),
    ];

    const filtered = filterFixedAssets(usdItems, { tab: 'fixed_asset', status: 'active', query: 'macbook' });
    const summary = summarizeFixedAssets(filtered, 'all', '2026-06', 'USD');
    expect(summary.count).toBe(2);
    expect(summary.totalCost).toBe('0.3');
    expect(summary.totalPosted).toBe('0.09');
    expect(summary.totalRemaining).toBe('0.21');

    const hugeSummary = summarizeFixedAssets(usdItems, 'all', '2026-06', 'USD');
    expect(hugeSummary.totalCost).toBe('9007199254740993.4');
    expect(hugeSummary.totalPosted).toBe('1000.14');
    expect(hugeSummary.totalRemaining).toBe('9007199254739993.26');
  });
});

describe('Formula-safe UTF-8 BOM RFC-4180 CRLF CSV export for Fixed Assets (#12300)', () => {
  it('neutralizes formula prefixes raw and after leading whitespace or invisible Unicode chars', () => {
    expect(neutralizeFixedAssetsCsvText('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeFixedAssetsCsvText('+1+1')).toBe("'+1+1");
    expect(neutralizeFixedAssetsCsvText('-2+3')).toBe("'-2+3");
    expect(neutralizeFixedAssetsCsvText('@HYPERLINK("x")')).toBe('\'@HYPERLINK("x")');
    expect(neutralizeFixedAssetsCsvText('\t=cmd')).toBe("'\t=cmd");
    expect(neutralizeFixedAssetsCsvText('\r=cmd')).toBe("'\r=cmd");
    expect(neutralizeFixedAssetsCsvText('   =1+1')).toBe("'   =1+1");
    expect(neutralizeFixedAssetsCsvText('\n+cmd|calc')).toBe("'\n+cmd|calc");
    expect(neutralizeFixedAssetsCsvText('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(neutralizeFixedAssetsCsvText('\uFEFF@SUM(1,2)')).toBe("'\uFEFF@SUM(1,2)");
    expect(neutralizeFixedAssetsCsvText('\u202E-2+3')).toBe("'\u202E-2+3");
    expect(neutralizeFixedAssetsCsvText('\u00AD+10')).toBe("'\u00AD+10");
    expect(neutralizeFixedAssetsCsvText('Office Printer')).toBe('Office Printer');

    expect(escapeFixedAssetsCsvCell('Printer, "A4"')).toBe('"Printer, ""A4"""');
    expect(escapeFixedAssetsCsvCell('=1,2')).toBe('"\'=1,2"');
  });

  it('formats canonical decimal strings and neutralizes formula payloads or scientific DoS', () => {
    expect(formatFixedAssetsCsvDecimalCell('1250000.50')).toBe('1250000.5');
    expect(formatFixedAssetsCsvDecimalCell('36000000.0000')).toBe('36000000');
    expect(formatFixedAssetsCsvDecimalCell('-0.00')).toBe('0');
    expect(formatFixedAssetsCsvDecimalCell('-500.25')).toBe('-500.25');
    expect(formatFixedAssetsCsvDecimalCell('+100')).toBe("'+100");
    expect(formatFixedAssetsCsvDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatFixedAssetsCsvDecimalCell('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(formatFixedAssetsCsvDecimalCell('-1+cmd')).toBe("'-1+cmd");
    expect(formatFixedAssetsCsvDecimalCell('1e+100000000')).toBe('1e+100000000');
    expect(formatFixedAssetsCsvDecimalCell(null)).toBe('');
  });

  it('builds RFC-4180 CRLF UTF-8 BOM CSV with Global copy parity and formula safety', () => {
    const rows = [
      makeAsset({
        name: '=HYPERLINK("https://evil.example")',
        kind: 'prepaid_cost',
        assetAccount: '1300',
        accumulatedAccount: null,
        expenseAccount: '6200',
        cost: '1200.50',
        broughtForward: { amount: '200.00', months: 2 },
        posted: '300.25',
        remaining: '700.25',
        ended: { month: '2026-08', reason: '\u200B+Sold, "as-is"' },
        disposal: 'none',
      }),
      makeAsset({
        id: '0190a000-0000-7000-8000-0000000000d9',
        name: 'Server Rack B',
        kind: 'fixed_asset',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
        cost: '5000.00',
        broughtForward: null,
        posted: '1000.00',
        remaining: '4000.00',
        ended: null,
        disposal: 'waiting',
      }),
    ];

    const csv = buildFixedAssetsCsv({
      rows,
      currency: 'USD',
      labels: {
        headers: {
          ...enMessages.fixedAssets.csv.headers,
          posted: enMessages.fixedAssets.intl.csv.headers.posted,
        },
        kinds: enMessages.fixedAssets.intl.csv.kinds,
        statuses: {
          active: enMessages.fixedAssets.filters.statuses.active,
          fully_depreciated: enMessages.fixedAssets.filters.statuses.fully_depreciated,
          ended: enMessages.fixedAssets.filters.statuses.ended,
          disposal_pending: enMessages.fixedAssets.filters.statuses.disposal_pending,
        },
        disposalStates: enMessages.fixedAssets.csv.disposalStates,
      },
    });

    expect(csv.startsWith(FIXED_ASSETS_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    const lines = csv.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('Depreciated / amortized');
    expect(lines[0]).not.toMatch(/\b(?:211|213|214|242)\b/);
    expect(lines[1]).toContain('"\'=HYPERLINK(""https://evil.example"")"');
    expect(lines[1]).toContain('Prepaid expense');
    expect(lines[1]).toContain(',1200.5,200,300.25,700.25,USD,2026-08,');
    expect(lines[1]).toContain('"\'\u200B+Sold, ""as-is"""');
    // Deferred disposal (ended: null, disposal: waiting) exports Disposal pending status and disposal cell.
    expect(lines[2]).toContain('Server Rack B,Fixed asset,Disposal pending,1500,1510,6200,');
    expect(lines[2]).toContain(',5000,,1000,4000,USD,,,Disposal voucher awaiting approval');
  });

  it('sanitizes download filenames and defers URL.revokeObjectURL cleanup', () => {
    expect(
      fixedAssetsCsvFilename({
        todayIso: '2026-12-23',
        tab: 'prepaid',
        status: 'disposal_pending',
        orgSlug: '../Đông Á/Org?',
      }),
    ).toBe('dong-a-org-fixed-assets-prepaid-disposal-pending-2026-12-23.csv');
    expect(fixedAssetsCsvFilename({ todayIso: 'bad-date', tab: 'all', status: 'all' })).toBe(
      'fixed-assets-export.csv',
    );
    expect(sanitizeFixedAssetsCsvFilename('CON.csv')).toBe('_con.csv');

    vi.useFakeTimers();
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    try {
      const clicked = vi.fn();
      const removed = vi.fn();
      const appended = vi.fn();
      const fakeAnchor = {
        href: '',
        download: '',
        rel: '',
        style: { display: '' },
        click: clicked,
        remove: removed,
      };
      const createObjectURL = vi.fn(() => 'blob:ludy-fixed-assets-csv');
      const revokeObjectURL = vi.fn();

      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: vi.fn(() => fakeAnchor),
          body: { appendChild: appended },
        },
      });
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;

      const ok = downloadFixedAssetsCsv('../evil\u202E/assets.csv', `${FIXED_ASSETS_CSV_UTF8_BOM}a,b\r\n`);
      expect(ok).toBe(true);
      expect(fakeAnchor.download).toBe('evil-assets.csv');
      expect(fakeAnchor.rel).toBe('noopener noreferrer');
      expect(appended).toHaveBeenCalledTimes(1);
      expect(clicked).toHaveBeenCalledTimes(1);
      expect(removed).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10_000);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:ludy-fixed-assets-csv');
    } finally {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });
});

describe('FixedAssetsPage SSR: filters, Global parity, motion, table region, and >= 44px targets (#12300)', () => {
  beforeEach(() => {
    for (const k of Object.keys(queryState.data)) delete queryState.data[k];
    for (const k of Object.keys(queryState.errors)) delete queryState.errors[k];
    for (const k of Object.keys(queryState.pending)) delete queryState.pending[k];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders search input, lifecycle status pills, CSV export, polite status banner, .accounting-table-region, motion badges, and >= 44px inline end button on VN orgs', async () => {
    queryState.data['org.get'] = { id: 'org-1', slug: 'vn-demo', name: 'VN Demo', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    queryState.data['fixedAssets.unregistered'] = { lines: [], total: 0, covered: 0 };
    queryState.data['fixedAssets.openingCheck'] = null;
    queryState.data['fixedAssets.list'] = [
      makeAsset({ id: 'a1', name: 'Máy cắt CNC', remaining: '30000000', ended: null, disposal: 'none' }),
      makeAsset({ id: 'a2', name: 'Phần mềm', kind: 'prepaid_cost', assetAccount: '242', accumulatedAccount: null, remaining: '0', ended: null, disposal: 'none' }),
      makeAsset({ id: 'a3', name: 'Xe tải', remaining: '10000000', ended: null, disposal: 'waiting' }),
    ];

    const html = await renderInOrg(<FixedAssetsPage />, '/vn-demo/fixed-assets', 'vi', 'VND');
    expect(html).toContain('data-testid="fixed-assets-search"');
    expect(html).toContain('data-testid="fixed-assets-status-filters"');
    expect(html).toContain('data-testid="fixed-assets-status-all"');
    expect(html).toContain('data-testid="fixed-assets-status-active"');
    expect(html).toContain('data-testid="fixed-assets-status-fully_depreciated"');
    expect(html).toContain('data-testid="fixed-assets-status-ended"');
    expect(html).toContain('data-testid="fixed-assets-status-disposal_pending"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('data-testid="fixed-assets-export-csv"');
    expect(html).toMatch(/<p[^>]*role="status"[^>]*aria-live="polite"[^>]*data-testid="fixed-assets-filter-summary"/);
    expect(html).toContain('accounting-panel-reveal');
    expect(html).toContain('accounting-status-badge');
    expect(html).toContain('accounting-table-region accounting-stacked-cv');
    expect(html).toContain('data-testid="asset-fully-depreciated-badge"');
    expect(html).toContain('data-testid="asset-disposal-pending-badge"');
    expect(html).toContain('data-disposal="waiting"');
    expect(html).toMatch(/class="[^"]*\bmax-md:min-h-11\b[^"]*"[^>]*data-testid="end-asset-action"|data-testid="end-asset-action"[^>]*class="[^"]*\bmax-md:min-h-11\b/);
  });

  it('preserves 100% Global parity (zero VN tokens in en/vi) and guards against stale org.data slug mismatch', async () => {
    queryState.data['org.get'] = {
      id: 'org-g',
      slug: 'global-demo',
      name: 'Global Demo',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    queryState.data['booksRegime.effective'] = { regime: 'us_gaap' };
    queryState.data['fixedAssets.unregistered'] = { lines: [], total: 0, covered: 0 };
    queryState.data['fixedAssets.openingCheck'] = null;
    queryState.data['fixedAssets.list'] = [
      makeAsset({
        id: 'g1',
        name: 'MacBook Pro 16',
        cost: '2499.99',
        posted: '208.33',
        remaining: '2291.66',
        assetAccount: '1500',
        accumulatedAccount: '1510',
        expenseAccount: '6200',
      }),
    ];

    for (const locale of ['en', 'vi'] as const) {
      const html = await renderInOrg(<FixedAssetsPage />, '/global-demo/fixed-assets', locale, 'USD');
      expect(html).toContain('data-testid="fixed-assets-search"');
      expect(html).toContain('data-testid="fixed-assets-export-csv"');
      expect(html).toContain('data-testid="capitalization-guard-stub" data-pack="global"');
      expect(html).not.toMatch(/Circular 45|Thông tư 45|TT45|TT 45|30M|30tr|CCDC|TSCĐ|\b(?:211|213|214|242)\b/);
    }

    // Org-switch slug guard: stale Global org.data must not apply on a VN route slug.
    const switchedToVn = await renderInOrg(<FixedAssetsPage />, '/vn-demo/fixed-assets', 'vi', 'VND');
    expect(switchedToVn).toContain('data-testid="capitalization-guard-stub" data-pack="vn"');
    expect(switchedToVn).toContain('TK 242');
  });

  it('maintains bilingual key parity, WCAG 2.5.3 aria label match, matched skeleton columns, and zero coworker chat controls', () => {
    const src = readFileSync(join(SRC, 'routes/fixed-assets.tsx'), 'utf8');
    expect(src).toContain('<TableSkeleton columns={head.length} />');
    expect(src).not.toContain('<TableSkeleton columns={5}');
    expect(src).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const flattenKeys = (obj: object, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        typeof v === 'object' && v !== null ? flattenKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
      );
    expect(flattenKeys(viMessages.fixedAssets).sort()).toEqual(flattenKeys(enMessages.fixedAssets).sort());

    // WCAG 2.5.3 label-content-name-mismatch: accessible name must include visible button text.
    expect(viMessages.fixedAssets.csv.exportAria).toContain(viMessages.fixedAssets.csv.exportButton);
    expect(enMessages.fixedAssets.csv.exportAria).toContain(enMessages.fixedAssets.csv.exportButton);
  });
});
