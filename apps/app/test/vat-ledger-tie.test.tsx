// SPDX-License-Identifier: AGPL-3.0-only
// The tie-out of the VAT working to the ledger (#6766), rendered on the server in Vietnamese and English: per side the working's VAT, the ledger's turnover on 133 or 3331 and the difference, "match" where there is none,
// and a link to the entries of the period only when they differ; nothing at all when the answer carries no tie-out (the other reads of the working).
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api.ts', () => ({ orpc: {}, client: {}, queryClient: {}, apiFetch: () => undefined, getCurrentOrg: () => null, errorMessage: String }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined }),
  useMutation: () => ({ mutate: () => undefined, isPending: false, error: null }),
  useInfiniteQuery: () => ({ data: undefined }),
}));

const { LedgerTie } = await import('../src/routes/vat.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

const period = { period: '2026-10', kind: 'month' as const, from: '2026-10-01', to: '2026-10-31' };
const tied = { input: { working: '100000', ledger: '100000', difference: '0' }, output: { working: '80000', ledger: '80000', difference: '0' } };
const apart = { input: { working: '100000', ledger: '150000', difference: '50000' }, output: { working: '80000', ledger: '80000', difference: '0' } };

async function render(ledgerTie: typeof tied | undefined, locale: 'vi' | 'en'): Promise<string> {
  const root = createRootRoute({
    component: () => (
      <I18nProvider>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <LedgerTie data={{ period, ...(ledgerTie ? { ledgerTie } : {}) }} slug="demo" />
        </IntlProvider>
      </I18nProvider>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

describe('the tie-out of the VAT working to the ledger', () => {
  it('says the two sides match, and offers no link, when the ledger turnover is the working VAT', async () => {
    const en = await render(tied, 'en');
    expect(en).toContain('data-testid="vat-ledger-tie" data-off="false"');
    expect(en).toContain('The working VAT matches the ledger turnover of the period.');
    expect(en).toContain('Input VAT against the debit turnover of account 133');
    expect(en).toContain('Output VAT against the credit turnover of account 3331');
    expect(en).not.toContain('See the entries of the period');
    expect(en.match(/>Match</g)).toHaveLength(2);
    const vi = await render(tied, 'vi');
    expect(vi).toContain('Thuế GTGT của bảng kê khớp số phát sinh của sổ cái trong kỳ.');
    expect(vi).not.toContain('Xem các bút toán của kỳ');
  });

  it('shows the difference of the side that is off and links to the journal of the period', async () => {
    const en = await render(apart, 'en');
    expect(en).toContain('data-testid="vat-ledger-tie" data-off="true"');
    expect(en).toContain('differs from the ledger turnover of the period');
    // The input side is off by 50,000; the output side still reads as a match.
    expect(en).toMatch(/data-testid="vat-ledger-tie-input"[\s\S]*?50[.,]000[\s\S]*?data-testid="vat-ledger-tie-output"/);
    expect(en.match(/>Match</g)).toHaveLength(1);
    expect(en).toMatch(/href="\/o\/demo\/journal\?from=2026-10-01&(amp;)?to=2026-10-31"/);
    expect(en).toContain('See the entries of the period');
    const vi = await render(apart, 'vi');
    expect(vi).toContain('lệch số phát sinh của sổ cái trong kỳ');
    expect(vi).toContain('Xem các bút toán của kỳ');
  });

  it('renders nothing when the answer has no tie-out', async () => {
    expect(await render(undefined, 'en')).not.toContain('vat-ledger-tie');
  });
});
