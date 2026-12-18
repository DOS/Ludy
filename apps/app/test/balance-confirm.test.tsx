// SPDX-License-Identifier: AGPL-3.0-only
// Public Finance online balance-confirmation page tests (#9889, Wave 5B-2): /-/balance-confirm#<token>.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BalanceConfirmationPublicView } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  return { errorMessage: (e: unknown) => String(e), queryClient: client.current };
});

const titles = vi.hoisted(() => [] as (string | null | undefined)[]);
vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: (name: string | null | undefined) => void titles.push(name),
}));

const {
  BalanceConfirmPage,
  BalanceConfirmView,
  balanceConfirmViewOf,
} = await import('../src/routes/balance-confirm.tsx');
const {
  BALANCE_CONFIRM_TOKEN_HEADER,
  addNoindexMeta,
  applyClaimedBalanceSide,
  balanceConfirmShareUrl,
  balanceConfirmTokenOfHash,
  defaultClaimedBalanceSide,
  isValidClaimedDecimal,
  loadBalanceConfirmPublicView,
  submitBalanceConfirmResponse,
} = await import('../src/lib/balance-confirm-link.ts');
const { ApiError } = await import('../src/lib/errors.ts');

const TOKEN = 'b'.repeat(43);

const sampleView = (over: Partial<BalanceConfirmationPublicView> = {}): BalanceConfirmationPublicView => ({
  orgName: 'Công ty TNHH Minh Khang',
  entityName: 'Công ty TNHH Minh Khang',
  entityTaxCode: '0312345678',
  partyName: 'Công ty CP An Phát',
  partyTaxCode: '0109876543',
  direction: '131',
  fromDate: '2026-01-01',
  asOfDate: '2026-12-31',
  currency: 'VND',
  openingBalance: '10000000',
  periodDebit: '25000000',
  periodCredit: '15000000',
  closingBalance: '20000000',
  unlinkedBalance: '0',
  openInvoices: [
    {
      series: '1C26TAA',
      number: '0000123',
      date: '2026-12-01',
      dueDate: '2026-12-31',
      dueDateEstimated: false,
      currency: 'VND',
      total: '20000000',
      settled: '0',
      remaining: '20000000',
    },
  ],
  status: 'viewed',
  note: 'Vui lòng đối chiếu trước 05/01.\n<script>alert(1)</script>',
  viewedAt: '2026-12-31T08:00:00Z',
  respondedAt: null,
  responderName: null,
  disputeNote: null,
  disputeClaimedAmount: null,
  ...over,
});

function renderPage(locale: 'vi' | 'en', data: BalanceConfirmationPublicView | null | undefined): string {
  const qc = client.current;
  qc.clear();
  if (data !== undefined) qc.setQueryData(['balance-confirm-public-view', TOKEN], data);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <BalanceConfirmPage />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const renderView = (
  props: Parameters<typeof BalanceConfirmView>[0],
  locale: 'vi' | 'en' = 'vi',
) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <BalanceConfirmView {...props} />
    </IntlProvider>,
  );

describe('public online balance-confirmation page (#9889)', () => {
  const saved = (globalThis as { window?: unknown }).window;
  beforeAll(() => {
    (globalThis as { window?: unknown }).window = {
      location: { hash: `#${TOKEN}`, search: '' },
      localStorage: { getItem: () => null, setItem: () => undefined },
    };
  });
  afterAll(() => {
    (globalThis as { window?: unknown }).window = saved;
  });
  beforeEach(() => {
    client.current.clear();
    titles.length = 0;
    (globalThis as { window: { location: { hash: string; search: string } } }).window.location = {
      hash: `#${TOKEN}`,
      search: '',
    };
  });

  it('extracts token strictly from URL hash fragment and ignores query params', () => {
    expect(balanceConfirmTokenOfHash()).toBe(TOKEN);

    (globalThis as { window: { location: { hash: string; search: string } } }).window.location = {
      hash: '',
      search: `?token=${TOKEN}`,
    };
    expect(balanceConfirmTokenOfHash()).toBeNull();

    (globalThis as { window: { location: { hash: string; search: string } } }).window.location = {
      hash: '#too-short',
      search: '',
    };
    expect(balanceConfirmTokenOfHash()).toBeNull();

    expect(balanceConfirmShareUrl('https://app.ludy.vn/', TOKEN)).toBe(`https://app.ludy.vn/-/balance-confirm#${TOKEN}`);
    expect(isValidClaimedDecimal('15000000')).toBe(true);
    expect(isValidClaimedDecimal('-15000000.50')).toBe(true);
    expect(isValidClaimedDecimal('15.12345')).toBe(false);
    expect(isValidClaimedDecimal('abc')).toBe(false);
  });

  it('sends credentials: omit, referrerPolicy: no-referrer, and x-balance-confirm-token on both /view and /respond', async () => {
    const viewFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(sampleView()), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const loaded = await loadBalanceConfirmPublicView(TOKEN, viewFetch as unknown as typeof fetch);
    expect(loaded?.partyName).toBe('Công ty CP An Phát');
    expect(viewFetch).toHaveBeenCalledWith(
      '/api/finance/balance-confirm/view',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          [BALANCE_CONFIRM_TOKEN_HEADER]: TOKEN,
        }),
        body: JSON.stringify({ token: TOKEN }),
      }),
    );

    const notFoundFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'BALANCE_CONFIRMATION_LINK_INVALID' }), { status: 404 }));
    expect(await loadBalanceConfirmPublicView(TOKEN, notFoundFetch as unknown as typeof fetch)).toBeNull();

    const respondFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ recorded: true, status: 'confirmed', respondedAt: '2026-12-31T09:00:00Z' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const resp = await submitBalanceConfirmResponse(
      { token: TOKEN, body: { decision: 'confirmed', responderName: 'Nguyễn Văn A' } },
      respondFetch as unknown as typeof fetch,
    );
    expect(resp).toEqual({ recorded: true, status: 'confirmed', respondedAt: '2026-12-31T09:00:00Z' });
    expect(respondFetch).toHaveBeenCalledWith(
      '/api/finance/balance-confirm/respond',
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: expect.objectContaining({
          'content-type': 'application/json',
          [BALANCE_CONFIRM_TOKEN_HEADER]: TOKEN,
        }),
      }),
    );
  });

  it('injects and cleans up noindex,nofollow meta tag', () => {
    const added: Array<{ name: string; content: string; removed: boolean }> = [];
    const fakeDoc = {
      head: {
        appendChild: (node: { name: string; content: string; removed: boolean }) => {
          added.push(node);
        },
      },
      createElement: () => ({
        name: '',
        content: '',
        removed: false,
        remove() {
          this.removed = true;
        },
      }),
    };
    const cleanup = addNoindexMeta(fakeDoc as unknown as Document);
    expect(added).toHaveLength(1);
    expect(added[0]?.name).toBe('robots');
    expect(added[0]?.content).toBe('noindex,nofollow');
    cleanup();
    expect(added[0]?.removed).toBe(true);
  });

  it('renders frozen statement, open invoices, escaped note, print A4 button, and response form in Vietnamese', () => {
    const html = renderPage('vi', sampleView());
    expect(html).toContain('Đơn vị lập biên bản: Công ty TNHH Minh Khang');
    expect(html).toContain('BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ PHẢI THU (TK 131)');
    expect(html).toContain('Công ty CP An Phát');
    expect(html).toContain('0312345678');
    expect(html).toContain('0109876543');
    expect(html).toContain('1C26TAA / 0000123');
    expect(html).toContain('In A4 / Lưu PDF');
    expect(html).toContain('data-testid="balance-confirm-form"');
    expect(html).toContain('Xác nhận khớp số dư');
    expect(html).toContain('Báo có chênh lệch');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(titles).toContain('Đối chiếu công nợ với Công ty TNHH Minh Khang');
  });

  it('renders localized English UI without hardcoded Vietnamese', () => {
    const html = renderPage('en', sampleView({ direction: '331' }));
    expect(html).toContain('Issued by Công ty TNHH Minh Khang');
    expect(html).toContain('ACCOUNTS PAYABLE BALANCE CONFIRMATION (331)');
    expect(html).toContain('Print A4 / Save PDF');
    expect(html).toContain('Confirm balance matches');
    expect(html).toContain('Report discrepancy');
    expect(html).not.toContain('Xác nhận khớp số dư');
  });

  it('renders neutral opaque invalid state on 404 or missing token without leaking org/party details', () => {
    const invalidVi = renderPage('vi', null);
    expect(invalidVi).toContain('data-testid="balance-confirm-invalid"');
    expect(invalidVi).toContain('role="alert"');
    expect(invalidVi).toContain(catalog('vi').balanceConfirmPage.invalid);
    expect(invalidVi).not.toContain('Minh Khang');
    expect(invalidVi).not.toContain('An Phát');

    expect(balanceConfirmViewOf(null, { isLoading: false, error: null, data: undefined })).toEqual({ kind: 'invalid' });
    expect(
      balanceConfirmViewOf(TOKEN, { isLoading: false, error: new ApiError('too many', 429, 'RATE_LIMITED'), data: undefined }),
    ).toEqual({ kind: 'rateLimited' });
  });

  it('renders single-response receipt state and hides form when already confirmed or disputed', () => {
    const confirmedHtml = renderPage(
      'vi',
      sampleView({
        status: 'confirmed',
        respondedAt: '2026-12-31T10:15:00Z',
        responderName: 'Trần Thị B',
      }),
    );
    expect(confirmedHtml).toContain('data-testid="balance-confirm-receipt"');
    expect(confirmedHtml).toContain('Đã xác nhận khớp công nợ');
    expect(confirmedHtml).toContain('Trần Thị B');
    expect(confirmedHtml).not.toContain('data-testid="balance-confirm-form"');

    const disputedHtml = renderView(
      {
        state: {
          kind: 'ok',
          view: sampleView({
            status: 'disputed',
            respondedAt: '2026-12-31T11:00:00Z',
            responderName: 'Lê Văn C',
            disputeClaimedAmount: '15000000',
            disputeNote: 'Đã thanh toán 5.000.000 ngày 20/12',
          }),
        },
      },
      'vi',
    );
    expect(disputedHtml).toContain('data-testid="balance-confirm-receipt"');
    expect(disputedHtml).toContain('Đã ghi nhận phản hồi có chênh lệch');
    expect(disputedHtml).toContain('Đã thanh toán 5.000.000 ngày 20/12');
    expect(disputedHtml).not.toContain('data-testid="balance-confirm-form"');
  });

  it('converts TK 131/331 claimed balances to canonical debit-credit sign while preserving manual negatives (#9986)', () => {
    expect(defaultClaimedBalanceSide('131')).toBe('debit');
    expect(defaultClaimedBalanceSide('331')).toBe('credit');

    expect(applyClaimedBalanceSide('15000000', 'debit')).toBe('15000000');
    expect(applyClaimedBalanceSide('15000000', 'credit')).toBe('-15000000');
    expect(applyClaimedBalanceSide('15000000.50', 'credit')).toBe('-15000000.50');
    expect(applyClaimedBalanceSide('-15000000', 'credit')).toBe('-15000000');
    expect(applyClaimedBalanceSide('-15000000', 'debit')).toBe('-15000000');
    expect(applyClaimedBalanceSide('0', 'credit')).toBe('0');
    expect(applyClaimedBalanceSide('-0', 'credit')).toBe('0');
    expect(applyClaimedBalanceSide('0.00', 'credit')).toBe('0.00');
  });

  it('formats multi-currency open invoices in VND book currency with a reference currency badge (#9986)', () => {
    const html = renderView(
      {
        state: {
          kind: 'ok',
          view: sampleView({
            currency: 'VND',
            openInvoices: [
              {
                series: '1C26USD',
                number: '0000456',
                date: '2026-12-05',
                dueDate: '2026-12-25',
                dueDateEstimated: false,
                currency: 'USD',
                total: '250000000',
                settled: '50000000',
                remaining: '200000000',
              },
            ],
          }),
        },
      },
      'vi',
    );
    expect(html).toContain('data-testid="balance-confirm-invoice-currency-badge"');
    expect(html).toContain('>USD<');
    expect(html).toMatch(/250[.,]000[.,]000/);
    expect(html).not.toContain('$250');
    expect(html).not.toContain('US$');

    const vndOnlyHtml = renderView({ state: { kind: 'ok', view: sampleView() } }, 'vi');
    expect(vndOnlyHtml).not.toContain('data-testid="balance-confirm-invoice-currency-badge"');
  });

  it('defaults TK 331 dispute form to credit side, links claimedAmountHint via aria-describedby, and sets aria-invalid (#9986)', () => {
    const html331 = renderView(
      {
        state: { kind: 'ok', view: sampleView({ direction: '331' }) },
        initialDecision: 'disputed',
        invalidField: 'claimedAmount',
      },
      'vi',
    );
    expect(html331).toMatch(/aria-pressed="true"[^>]*data-testid="balance-confirm-claimed-side-credit"/);
    expect(html331).toMatch(/aria-pressed="false"[^>]*data-testid="balance-confirm-claimed-side-debit"/);

    const describedByMatch = /aria-describedby="([^"]+)"[^>]*data-testid="balance-confirm-claimed-amount"/.exec(html331);
    expect(describedByMatch?.[1]).toBeTruthy();
    expect(html331).toContain(`id="${describedByMatch?.[1]}"`);
    expect(html331).toMatch(/aria-invalid="true"[^>]*data-testid="balance-confirm-claimed-amount"/);
    expect(html331).toMatch(/aria-invalid="false"[^>]*data-testid="balance-confirm-responder-name"/);
    expect(html331).toMatch(/aria-invalid="false"[^>]*data-testid="balance-confirm-dispute-note"/);

    const html131 = renderView(
      {
        state: { kind: 'ok', view: sampleView({ direction: '131' }) },
        initialDecision: 'disputed',
      },
      'en',
    );
    expect(html131).toMatch(/aria-pressed="true"[^>]*data-testid="balance-confirm-claimed-side-debit"/);
    expect(html131).toMatch(/aria-pressed="false"[^>]*data-testid="balance-confirm-claimed-side-credit"/);
    expect(Object.keys(viMessages.balanceConfirmPage).sort()).toEqual(Object.keys(en.balanceConfirmPage).sort());
  });

  it('scopes @media print #root hiding to dialog-portaled balance sheets and forces light print colors (#9986)', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const css = readFileSync(resolve(testDir, '../src/styles.css'), 'utf8');
    expect(css).toContain("body:has([data-slot='dialog-content'] .balance-confirmation-sheet) #root");
    expect(css).not.toContain('body:has(.balance-confirmation-sheet) #root');
    expect(css).toMatch(
      /\.balance-confirmation-sheet\s*\{[^}]*color-scheme:\s*light;[^}]*background:\s*Canvas;[^}]*color:\s*CanvasText;/s,
    );
  });
});
