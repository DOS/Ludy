// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet card (#6896), rendered on the server with the answer of finance.fx.revaluation seeded in the cache, in Vietnamese and English: it says on its face that it is a worksheet and nothing
// is posted, asks for one rate per currency found, shows each row with its result and the totals, names where the difference goes under the entity's regime and lists what the rule leaves out.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FxRevaluation } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

const { FxRevaluationCard } = await import('../src/components/fx-revaluation-card.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const DOC = '0190a000-0000-7000-8000-0000000000a1';
const DATA: FxRevaluation = {
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  regime: 'tt133',
  destination: 'tt133_413_net',
  bankName: null,
  currencies: [{ currency: 'USD', rate: null }],
  rows: [
    { source: 'invoice', side: 'liability', account: '331', documentId: DOC, partyId: '0190a000-0000-7000-8000-0000000000b1', label: 'Acme Inc · C26TAA 42', currency: 'USD', foreignBalance: '1000', bookVnd: '24000000', bookSource: 'invoice', rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate', excluded: false },
    { source: 'typed', side: 'asset', account: '1122', documentId: null, partyId: null, label: 'Vietcombank USD', currency: 'USD', foreignBalance: '2000', bookVnd: '48000000', bookSource: 'typed', rate: '25000', revaluedVnd: '50000000', difference: '2000000', outcome: 'gain', excluded: false },
  ],
  byCurrency: [{ currency: 'USD', gain: '2000000', loss: '0', net: '2000000' }],
  totals: { gain: '2000000', loss: '0', net: '2000000' },
  needsRate: 1,
  truncated: false,
  notRevalued: ['prepaid_to_suppliers', 'prepaid_expenses', 'advances_from_customers', 'deferred_revenue', 'provisioned_receivables'],
  provisional: true,
};

function render(data: FxRevaluation | null, locale: 'vi' | 'en'): string {
  cache.current.clear();
  if (data) cache.current.setQueryData(['financeFxRevaluation', 'get'], data, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <FxRevaluationCard ready today={new Date('2026-12-06T05:00:00Z')} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('the year-end revaluation card (#6896)', () => {
  it('says on its face that it is a worksheet, nothing is posted and the figures are provisional, before any answer', () => {
    const en = render(null, 'en');
    expect(en).toContain('data-testid="fx-badge"');
    expect(en).toContain('Worksheet, nothing posted');
    expect(en).toContain('Provisional figures');
    // The date opens on the last day of the year the checklist is for.
    expect(en).toMatch(/id="fx-date"[^>]*value="2026-12-31"/);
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

  it('asks for the balances the books cannot know without a form on screen until the user adds one, and has no post button', () => {
    const en = render(DATA, 'en');
    expect(en).toContain('Add a balance');
    expect(en).not.toContain('data-testid="fx-typed-row"');
    expect(en).toContain('Work out');
    expect(en).not.toMatch(/Post|Ghi sổ</);
  });
});
