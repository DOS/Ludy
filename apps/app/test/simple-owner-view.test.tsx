// SPDX-License-Identifier: AGPL-3.0-only
// The Simple Owner View of the finance overview and the receipt camera (#13865).
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { act, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceOverview } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { keepOverviewView, overviewViewKey, ownerFlowPeriod, ownerFlows, readOverviewView, useOverviewScreenView, type OverviewView } from '../src/lib/finance-owner-view.ts';
import { sendReceiptToIntake, type ReceiptIntakeApi } from '../src/lib/receipt-capture.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, uploadDocument: vi.fn(), errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SimpleOwnerView } = await import('../src/components/finance/simple-owner-view.tsx');
const { ReceiptCaptureCard } = await import('../src/components/finance/receipt-capture.tsx');

const figure = (amount: string) => ({ amount, previous: '0', change: amount, changePercent: null });
const overview: FinanceOverview = {
  range: 'this_month',
  from: '2026-05-01',
  to: '2026-05-20',
  previousFrom: '2026-04-01',
  previousTo: '2026-04-20',
  comparison: 'month',
  empty: false,
  cash: figure('9007199254740993'),
  profit: figure('777'),
  receivables: figure('2000000'),
  payables: figure('3000000'),
  months: ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05'].map((month) => ({ month, revenue: '0', costs: '0', profit: '0' })),
  expenses: [],
  unmapped: 0,
};

const line = (code: string, amount: string, total = false) => ({ code, label: code, amount, total });
const b03 = (lines: ReturnType<typeof line>[], from = '2026-05-01') => ({ b03: { method: 'direct' as const, from, to: '2026-05-31', lines, lastYear: null } });
const vnLines = [line('01', '1000000.10'), line('02', '-400000'), line('20', '600000.10', true), line('33', '0.20'), line('40', '0.20', true), line('50', '600000.30', true), line('60', '5'), line('61', '7'), line('70', '600012.30', true)];

async function render(locale: 'vi' | 'en', element: ReactNode): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {element}
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

describe('money in and out from the cash flow statement', () => {
  it('names the statement period of each range, and none for the last 30 days', () => {
    expect(ownerFlowPeriod({ range: 'this_month', from: '2026-05-01' })).toBe('2026-05');
    expect(ownerFlowPeriod({ range: 'last_month', from: '2025-12-01' })).toBe('2025-12');
    expect(ownerFlowPeriod({ range: 'this_quarter', from: '2026-10-01' })).toBe('2026-Q4');
    expect(ownerFlowPeriod({ range: 'this_year', from: '2026-01-01' })).toBe('2026');
    expect(ownerFlowPeriod({ range: 'this_year', from: '2025-04-01' })).toBe('2026');
    expect(ownerFlowPeriod({ range: 'last_30_days', from: '2026-04-21' })).toBeNull();
  });

  it('adds receipts and payments exactly, leaving out subtotals, balances and exchange differences', () => {
    expect(ownerFlows(overview, b03(vnLines))).toEqual({ moneyIn: '1000000.3', moneyOut: '400000', from: '2026-05-01', to: '2026-05-31' });
  });

  it('reads the international statement', () => {
    const lines = [
      line('op_receipts_customers', '500.25'),
      line('op_payments_suppliers', '-100.05'),
      line('operating_total', '400.2', true),
      line('investing_total', '0', true),
      line('fin_dividends_paid', '-50'),
      line('financing_total', '-50', true),
      line('net_change_in_cash', '350.2', true),
    ];
    expect(ownerFlows(overview, b03(lines))).toMatchObject({ moneyIn: '500.25', moneyOut: '150.05' });
  });

  it('gives nothing without a statement, for other dates, or when the lines do not add up to the net', () => {
    expect(ownerFlows(overview, {})).toBeNull();
    expect(ownerFlows(overview, b03(vnLines, '2026-04-01'))).toBeNull();
    expect(ownerFlows(overview, b03([...vnLines, line('02', '-1')]))).toBeNull();
    expect(ownerFlows(overview, b03([line('01', '5')]))).toBeNull();
    // Only a supplier's refund in the period: the statement nets it into the payments.
    expect(ownerFlows(overview, b03([line('02', '500000'), line('50', '500000', true)]))).toBeNull();
  });
});

describe('the kept view', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is kept per org and user', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('window', { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) } });
    keepOverviewView(overviewViewKey('org-a', 'user-1'), 'simple');
    expect(readOverviewView(overviewViewKey('org-a', 'user-1'))).toBe('simple');
    expect(readOverviewView(overviewViewKey('org-a', 'user-2'))).toBe('detailed');
    expect(readOverviewView(overviewViewKey('org-b', 'user-1'))).toBe('detailed');
    expect([...store.values()]).toEqual(['simple']);
  });

  it('lasts for the page when storage refuses, and ignores a value it does not know', () => {
    const refuse = () => {
      throw new Error('denied');
    };
    vi.stubGlobal('window', { localStorage: { getItem: refuse, setItem: refuse } });
    const key = overviewViewKey('org-private', 'user-1');
    expect(readOverviewView(key)).toBe('detailed');
    keepOverviewView(key, 'simple');
    expect(readOverviewView(key)).toBe('simple');
    vi.stubGlobal('window', { localStorage: { getItem: () => 'other', setItem: () => undefined } });
    expect(readOverviewView(overviewViewKey('org-odd', 'user-1'))).toBe('detailed');
  });
});

describe('the view on screen', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;
  let body: FakeDomNode;
  beforeEach(() => {
    harness = createScopedDomHarness();
    body = harness.installScopedDom();
  });
  afterEach(() => harness.teardownScopedDom());

  it('stays detailed after a link to a tab, also on the Overview tab, until the toggle is used', async () => {
    const scope = { orgId: 'org-tabs', userId: 'user-1' };
    keepOverviewView(overviewViewKey(scope.orgId, scope.userId), 'simple');
    const setTab = vi.fn();
    const seen: { view: OverviewView; choose: (next: OverviewView) => void } = { view: 'detailed', choose: () => undefined };
    function Probe({ tab }: { tab: 'overview' | 'books' }) {
      const [view, choose] = useOverviewScreenView(scope, tab, 'overview', setTab);
      seen.view = view;
      seen.choose = choose;
      return null;
    }
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => root.render(<Probe tab="overview" />));
    expect(seen.view).toBe('simple');
    await act(async () => root.render(<Probe tab="books" />));
    expect(seen.view).toBe('detailed');
    await act(async () => root.render(<Probe tab="overview" />));
    expect(seen.view).toBe('detailed');
    await act(async () => seen.choose('simple'));
    expect(seen.view).toBe('simple');
    expect(setTab).not.toHaveBeenCalled();
  });
});

describe('SimpleOwnerView', () => {
  beforeEach(() => cache.current.clear());

  it.each(['vi', 'en'] as const)('shows the five figures in plain words with no account code (%s)', async (locale) => {
    cache.current.setQueryData(['ledger', 'statements'], b03(vnLines));
    const html = await render(locale, <SimpleOwnerView data={overview} slug="demo" legalEntityId={undefined} />);
    const copy = catalog(locale).financeOverview.simple;
    for (const card of ['moneyIn', 'moneyOut', 'balance', 'toCollect', 'toPay'] as const) {
      expect(html).toContain(`data-testid="owner-card-${card}"`);
      expect(html).toContain(copy.cards[card].label);
    }
    // Past 2^53: a JS number would have changed the last digit.
    expect(html).toMatch(/9[.,]007[.,]199[.,]254[.,]740[.,]993/);
    expect(html).not.toContain(copy.unavailable);
    expect(html).not.toMatch(/\b(111|112|131|331)\b/);
    expect(html).not.toMatch(/Debit|Credit|Ghi nợ|Ghi có/);
  });

  it('says money in and out are not available, never 0, when the books have no such statement', async () => {
    cache.current.setQueryData(['ledger', 'statements'], {});
    const html = await render('en', <SimpleOwnerView data={overview} slug="demo" legalEntityId={undefined} />);
    const copy = catalog('en').financeOverview.simple;
    expect(html.split(copy.unavailable)).toHaveLength(3);
    expect(html).toContain(copy.noCashFlow);
  });

  it('asks for a calendar period on the last 30 days', async () => {
    const html = await render('en', <SimpleOwnerView data={{ ...overview, range: 'last_30_days', from: '2026-04-21' }} slug="demo" legalEntityId={undefined} />);
    expect(html).toContain(catalog('en').financeOverview.simple.pickPeriod);
  });
});

describe('the receipt camera', () => {
  const file = {} as File;
  const api = (over: Partial<ReceiptIntakeApi> = {}): ReceiptIntakeApi => ({
    batchList: vi.fn(async () => [{ id: 'batch-new' }, { id: 'batch-old' }]),
    batchCreate: vi.fn(async () => ({ id: 'batch-made' })),
    itemAdd: vi.fn(async () => undefined),
    upload: vi.fn(async () => ({ fileId: 'file-1' })),
    ...over,
  });

  it('opens the rear camera from a 44 px button', async () => {
    const html = await render('vi', <ReceiptCaptureCard slug="demo" legalEntityId={undefined} />);
    const input = /<input[^>]*>/.exec(html)?.[0] ?? '';
    expect(input).toContain('type="file"');
    expect(input).toContain('accept="image/*"');
    expect(input).toContain('capture="environment"');
    expect(html).toMatch(/<button[^>]*min-h-11/);
    expect(html).toContain('href="/demo/intake"');
  });

  it('adds the photo to the newest batch of the legal entity, or to a new one', async () => {
    const existing = api();
    expect(await sendReceiptToIntake(existing, file, 'entity-1', 'Label')).toBe('sent');
    expect(existing.batchList).toHaveBeenCalledWith({ legalEntityId: 'entity-1' });
    expect(existing.upload).toHaveBeenCalledWith(file, 'entity-1');
    expect(existing.itemAdd).toHaveBeenCalledWith({ batchId: 'batch-new', fileId: 'file-1' });
    expect(existing.batchCreate).not.toHaveBeenCalled();

    const empty = api({ batchList: vi.fn(async () => []) });
    await sendReceiptToIntake(empty, file, 'entity-1', 'Label');
    expect(empty.batchCreate).toHaveBeenCalledWith({ legalEntityId: 'entity-1', label: 'Label' });
    expect(empty.itemAdd).toHaveBeenCalledWith({ batchId: 'batch-made', fileId: 'file-1' });
  });

  it('tells a duplicate from a refusal, and adds nothing when the upload fails', async () => {
    const forbidden = Object.assign(new Error('no'), { status: 403 });
    const itemAdd = vi.fn(async () => Promise.reject(forbidden));
    expect(await sendReceiptToIntake(api({ itemAdd, upload: async () => ({ fileId: 'f', duplicate: true }) }), file, undefined, 'L')).toBe('duplicate');
    await expect(sendReceiptToIntake(api({ itemAdd }), file, undefined, 'L')).rejects.toBe(forbidden);
    const failed = api({ upload: async () => Promise.reject(new Error('too large')) });
    await expect(sendReceiptToIntake(failed, file, undefined, 'L')).rejects.toThrow('too large');
    expect(failed.itemAdd).not.toHaveBeenCalled();
  });
});
