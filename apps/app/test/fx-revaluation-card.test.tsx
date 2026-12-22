// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet card (#6896, #6934), rendered on the server with the answer of finance.fx.revaluation seeded in the cache, in Vietnamese and English: it says on its face that it is a worksheet and
// nothing is posted, asks for one rate per currency found, shows each row with its result and the totals, names where the difference goes under the entity's regime, lists what the rule leaves out, gates the
// "Lập bút toán đánh giá lại" button by role, links to an already-posted revaluation entry instead of offering the button, shows the two disclosures, and hands off pre-filled lines into JournalVoucherFormPanel.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JOURNAL_VOUCHER_MAX_LINES, fxRevalKey, type FxRevaluation } from '@ludy/kernel-contract';
import { fxRevaluationVoucher, fxVoucherToJournalCopy } from '../src/lib/fx-revaluation-voucher.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      hash,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      hash?: string;
      className?: string;
      'data-testid'?: string;
    }) =>
      createElement(
        'a',
        { href: to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '') + (hash ? `#${hash}` : ''), className, 'data-testid': testId },
        children,
      ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001', entities: [] }),
}));

// FormPanel portals to document.body, which renderToString does not emit; render its body inline so pre-filled fields can be asserted.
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
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

const { FxRevaluationCard } = await import('../src/components/fx-revaluation-card.tsx');
const { JournalVoucherFormPanel } = await import('../src/routes/journal-voucher.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const DOC = '0190a000-0000-7000-8000-0000000000a1';
const PARTY = '0190a000-0000-7000-8000-0000000000b1';
const DATA: FxRevaluation = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  regime: 'tt133',
  destination: 'tt133_413_net',
  bankName: null,
  currencies: [{ currency: 'USD', rate: null }],
  rows: [
    { source: 'invoice', side: 'liability', account: '331', documentId: DOC, partyId: PARTY, label: 'Acme Inc · C26TAA 42', currency: 'USD', foreignBalance: '1000', bookVnd: '24000000', bookSource: 'invoice', rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate', excluded: false },
    { source: 'typed', side: 'asset', account: '1122', documentId: null, partyId: null, label: 'Vietcombank USD', currency: 'USD', foreignBalance: '2000', bookVnd: '48000000', bookSource: 'typed', rate: '25000', revaluedVnd: '50000000', difference: '2000000', outcome: 'gain', excluded: false },
  ],
  byCurrency: [{ currency: 'USD', gain: '2000000', loss: '0', net: '2000000' }],
  totals: { gain: '2000000', loss: '0', net: '2000000' },
  needsRate: 1,
  truncated: false,
  notRevalued: ['prepaid_to_suppliers', 'prepaid_expenses', 'advances_from_customers', 'deferred_revenue', 'provisioned_receivables'],
  provisional: true,
};

const READY_DATA: FxRevaluation = {
  ...DATA,
  bankName: 'Vietcombank',
  currencies: [{ currency: 'USD', rate: '25000' }],
  rows: [
    { source: 'invoice', side: 'liability', account: '331', documentId: DOC, partyId: PARTY, label: 'Acme Inc · C26TAA 42', currency: 'USD', foreignBalance: '1000', bookVnd: '24000000', bookSource: 'invoice', rate: '25000', revaluedVnd: '25000000', difference: '-1000000', outcome: 'loss', excluded: false },
    { source: 'typed', side: 'asset', account: '1122', documentId: null, partyId: null, label: 'Vietcombank USD', currency: 'USD', foreignBalance: '2000', bookVnd: '48000000', bookSource: 'typed', rate: '25000', revaluedVnd: '50000000', difference: '2000000', outcome: 'gain', excluded: false },
  ],
  byCurrency: [{ currency: 'USD', gain: '2000000', loss: '1000000', net: '1000000' }],
  totals: { gain: '2000000', loss: '1000000', net: '1000000' },
  needsRate: 0,
};

interface RenderOptions {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  baseCurrency?: string;
  entries?: Array<{
    id: string;
    entryDate: string;
    description: string;
    sourceType: string;
    lines: Array<{ accountCode: string }>;
    reverses: unknown;
    reversedBy: unknown;
    voucher?: { code: string } | null;
  }>;
}

function render(data: FxRevaluation | null, locale: 'vi' | 'en', options: RenderOptions = {}): string {
  cache.current.clear();
  if (data) cache.current.setQueryData(['financeFxRevaluation', 'get'], data, { updatedAt: 1000 });
  if (options.role || options.baseCurrency) {
    cache.current.setQueryData(['org', 'get'], { role: options.role ?? 'owner', ...(options.baseCurrency ? { baseCurrency: options.baseCurrency } : {}) }, { updatedAt: 1000 });
  }
  if (options.entries) cache.current.setQueryData(['journal', 'list'], options.entries, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <FxRevaluationCard slug="acme" ready today={new Date('2026-12-06T05:00:00Z')} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('the year-end revaluation card (#6896, #6934)', () => {
  it('says on its face that it is a worksheet, nothing is posted and the figures are provisional, before any answer', () => {
    const en = render(null, 'en');
    expect(en).toContain('data-testid="fx-badge"');
    expect(en).toContain('Worksheet, nothing posted');
    expect(en).toContain('Provisional figures');
    // The date opens on the last day of the year the checklist is for, formatted as dd/mm/yyyy via DateInput.
    expect(en).toMatch(/id="fx-date"[^>]*value="31\/12\/2026"/);
    expect(render(null, 'vi')).toContain('Bảng tính, chưa ghi sổ gì');
    expect(render(null, 'vi')).toContain('Số liệu tạm');
  });

  it('asks for one rate per currency found and never fills one, shows the rows with their results and the totals', () => {
    const en = render(DATA, 'en');
    expect(en).toMatch(/id="fx-rate-USD"[^>]*value=""/);
    expect(en).toContain('Rate for USD (VND)');
    expect(en.match(/data-testid="fx-row"/g)).toHaveLength(2);
    expect(en).toContain('data-outcome="needs_rate"');
    expect(en).toContain('data-outcome="gain"');
    expect(en).toContain('Acme Inc · C26TAA 42');
    expect(en).toContain('data-testid="fx-needs-rate"');
    expect(en).toMatch(/1 item waits for a rate/);
    expect(en).toMatch(/data-testid="fx-gain">[^<]*2[.,]000[.,]000/);
    expect(en).toMatch(/data-testid="fx-net">[^<]*2[.,]000[.,]000/);
  });

  it('names where the difference goes under the regime and lists what the rule leaves out', () => {
    const tt133 = render(DATA, 'en');
    expect(tt133).toContain('Circular 133 (Article 52)');
    expect(tt133).toContain('account 413');
    const tt99 = render({ ...DATA, regime: 'tt99', destination: 'tt99_direct' }, 'en');
    expect(tt99).toContain('Circular 99');
    expect(tt99).toContain('straight to 515');
    // The note says what the as-at read can and cannot promise about amounts.
    expect(tt133).toContain('data-testid="fx-as-at-note"');
    expect(tt133).toContain('as it is now');
    expect(tt133).toContain('data-testid="fx-not-revalued"');
    expect(tt133).toContain('Payments in advance to suppliers in foreign currency');
    expect(render(DATA, 'vi')).toContain('Thông tư 133 (Điều 52)');
  });

  it('lets an invoice be left out, marks one that was, and says when the worksheet is incomplete or empty', () => {
    const en = render(DATA, 'en');
    expect(en).toContain(`id="fx-ex-${DOC}"`);
    expect(en).toContain('Leave out');
    const left = render({ ...DATA, rows: [{ ...(DATA.rows[0] as FxRevaluation['rows'][number]), excluded: true }, ...DATA.rows.slice(1)] }, 'en');
    expect(left).toContain('data-outcome="excluded"');
    expect(left).toContain('Left out');
    expect(render({ ...DATA, truncated: true }, 'en')).toContain('data-testid="fx-truncated"');
    expect(render({ ...DATA, rows: [], currencies: [], byCurrency: [], needsRate: 0, totals: { gain: '0', loss: '0', net: '0' } }, 'en')).toContain('data-testid="fx-empty"');
  });

  it('asks for the balances the books cannot know without a form on screen until the user adds one', () => {
    const en = render(DATA, 'en');
    expect(en).toContain('Add a balance');
    expect(en).not.toContain('data-testid="fx-typed-row"');
    expect(en).toContain('Work out');
  });

  it('gates the voucher button by role (canEnterVoucher) with a 44 px phone target and shows inline refusal reasons when blocked', () => {
    const ownerVi = render(READY_DATA, 'vi', { role: 'owner', entries: [] });
    expect(ownerVi).toContain('data-testid="fx-propose-button"');
    expect(ownerVi).toContain('Lập bút toán đánh giá lại');
    expect(ownerVi).toContain('min-h-11');
    expect(ownerVi).not.toContain('data-testid="fx-voucher-block"');

    const memberEn = render(READY_DATA, 'en', { role: 'member', entries: [] });
    expect(memberEn).toContain('data-testid="fx-propose-button"');
    expect(memberEn).toContain('Create revaluation voucher');

    const viewer = render(READY_DATA, 'vi', { role: 'viewer', entries: [] });
    expect(viewer).not.toContain('data-testid="fx-propose-button"');
    expect(viewer).not.toContain('data-testid="fx-voucher-action"');

    // Blocked by missing rate: disabled button with inline explanation.
    const needsRate = render(DATA, 'en', { role: 'owner', entries: [] });
    expect(needsRate).toContain('data-testid="fx-propose-button"');
    expect(needsRate).toContain('data-block="needs_rate"');

    // Blocked by zero net difference.
    const nothing = render({ ...READY_DATA, rows: [], currencies: [], byCurrency: [], totals: { gain: '0', loss: '0', net: '0' } }, 'vi', { role: 'admin', entries: [] });
    expect(nothing).toContain('data-block="nothing_to_post"');

    // Blocked by >50 lines.
    const manyRows = Array.from({ length: JOURNAL_VOUCHER_MAX_LINES }, (_, i) => ({
      source: 'invoice' as const,
      side: 'asset' as const,
      account: '131',
      documentId: `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`,
      partyId: `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`,
      label: `Customer ${i}`,
      currency: 'USD',
      foreignBalance: '100',
      bookVnd: '2400000',
      bookSource: 'invoice' as const,
      rate: '25000',
      revaluedVnd: '2500000',
      difference: '100000',
      outcome: 'gain' as const,
      excluded: false,
    }));
    const tooMany = render({ ...READY_DATA, rows: manyRows }, 'en', { role: 'owner', entries: [] });
    expect(tooMany).toContain('data-block="too_many_lines"');
  });

  it('shows the already-posted status and link instead of the button when a standing revaluation entry exists, and offers the button again once reversed', () => {
    const standing = {
      id: 'e-reval',
      entryDate: '2026-12-31',
      description: `${fxRevalKey('2026-12-31')} Đánh giá lại số dư ngoại tệ cuối năm (TT133; USD 25000)`,
      sourceType: 'finance.journal_voucher',
      lines: [{ accountCode: '1122' }, { accountCode: '413' }, { accountCode: '515' }],
      reverses: null,
      reversedBy: null,
      voucher: { code: 'NVK00012' },
    };
    const viHtml = render(READY_DATA, 'vi', { role: 'owner', entries: [standing] });
    expect(viHtml).toContain('data-testid="fx-posted"');
    expect(viHtml).toContain('NVK00012');
    expect(viHtml).toContain('data-testid="fx-posted-link"');
    expect(viHtml).toContain('href="/acme/journal#entry-e-reval"');
    expect(viHtml).not.toContain('data-testid="fx-propose-button"');

    const reversedHtml = render(READY_DATA, 'vi', { role: 'owner', entries: [{ ...standing, reversedBy: { id: 'e-rev' } }] });
    expect(reversedHtml).not.toContain('data-testid="fx-posted"');
    expect(reversedHtml).toContain('data-testid="fx-propose-button"');
  });

  it('shows both required disclosures (Inbox pending check and no automatic next-period reversal) in vi and en', () => {
    const viHtml = render(READY_DATA, 'vi', { role: 'owner', entries: [] });
    expect(viHtml).toContain('data-testid="fx-inbox-disclosure"');
    expect(viHtml).toContain('Chứng từ chờ duyệt');
    expect(viHtml).toContain('data-testid="fx-reversal-disclosure"');
    expect(viHtml).toContain('không tự động đảo');

    const enHtml = render(READY_DATA, 'en', { role: 'owner', entries: [] });
    expect(enHtml).toContain('data-testid="fx-inbox-disclosure"');
    expect(enHtml).toContain('check the Inbox first');
    expect(enHtml).toContain('data-testid="fx-reversal-disclosure"');
    expect(enHtml).toContain('not reversed automatically');
  });

  it('hands off reporting date, marker description, note, and line memos into JournalVoucherFormPanel', () => {
    const built = fxRevaluationVoucher(READY_DATA, { body: 'Đánh giá lại số dư ngoại tệ cuối năm' });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const copy = fxVoucherToJournalCopy(built.voucher, 'Điền sẵn từ bảng tính đánh giá lại.');
    cache.current.setQueryData(['accounts', 'list'], [
      { code: '1122', name: 'Tiền gửi ngoại tệ', active: true },
      { code: '331', name: 'Phải trả người bán', active: true },
      { code: '413', name: 'Chênh lệch tỷ giá', active: true },
      { code: '515', name: 'Doanh thu tài chính', active: true },
    ]);
    cache.current.setQueryData(['parties', 'list'], [{ id: PARTY, name: 'Acme Inc', taxCode: null }]);
    const html = renderToString(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <JournalVoucherFormPanel slug="acme" copyFrom={copy} onClose={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('value="2026-12-31"');
    expect(html).toContain('[fx-reval:2026-12-31]');
    expect(html).toContain('USD 25000');
    expect(html).toContain('Vietcombank');
    expect(html).toContain('Điền sẵn từ bảng tính đánh giá lại.');
    expect(html).toContain('USD @ 25000 x1');
  });

  it('shows book-currency rate/column labels and international 1100/2000 hints for US GAAP USD orgs without false loading alert (#11800)', () => {
    const loadingHtml = render(null, 'en');
    expect(loadingHtml).not.toContain('role="alert"');

    const intlData: FxRevaluation = {
      ...READY_DATA,
      regime: 'us_gaap',
      destination: 'intl_direct',
      currencies: [{ currency: 'EUR', rate: '1.1' }],
      rows: [
        {
          source: 'invoice',
          side: 'asset',
          account: '1100',
          documentId: DOC,
          partyId: PARTY,
          label: 'EU Customer · INV US-001',
          currency: 'EUR',
          foreignBalance: '1000',
          bookVnd: '1050',
          bookSource: 'invoice',
          rate: '1.1',
          revaluedVnd: '1100',
          difference: '50',
          outcome: 'gain',
          excluded: false,
        },
      ],
      byCurrency: [{ currency: 'EUR', gain: '50', loss: '0', net: '50' }],
      totals: { gain: '50', loss: '0', net: '50' },
    };
    const enIntl = render(intlData, 'en', { role: 'owner', baseCurrency: 'USD', entries: [] });
    expect(enIntl).toContain('Rate for EUR (USD)');
    expect(enIntl).toContain('USD per unit');
    expect(enIntl).toContain('Book value (USD)');
    expect(enIntl).toContain('1100 and 2000 come from the invoices');
    expect(enIntl).toContain('7050 (Foreign Exchange Gain)');
  });
});
