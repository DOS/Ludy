// SPDX-License-Identifier: AGPL-3.0-only
// The sales coworker's suggestions in the quote editor (#2698), rendered on the server: the button names the coworker (never "assistant"), the hint says where prices come from and that the person
// chooses, every state the server can answer has a sentence in both languages, and nothing is asked until the person presses the button.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QUOTE_SUGGEST_STATES, type QuoteSuggested } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const suggest = vi.fn();
vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  client: { crm: { quotes: { suggest: (...args: unknown[]) => suggest(...args) } } },
  orpc: {},
  queryClient: {},
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { QuoteSuggestions } = await import('../src/components/deal-quotes.tsx');

const DEAL_ID = '0192c6a0-7b3e-7c1d-8a4f-2b9d3c5e6f70';
const domHarness = createScopedDomHarness();

beforeEach(() => {
  suggest.mockReset();
  setActiveLocale('en');
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  setActiveLocale('vi');
});

const render = (locale: 'vi' | 'en', room = 10) => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <I18nProvider>
        <QuoteSuggestions dealId={DEAL_ID} room={room} vat="10%" onApply={() => undefined} />
      </I18nProvider>
    </QueryClientProvider>,
  );
};

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe('the quote suggestions panel', () => {
  it('shows a button and a hint that name the coworker, asks nothing before it is pressed, and shows no suggestion', () => {
    const html = render('vi');
    expect(html).toContain('data-testid="quote-suggest-ask"');
    expect(html).toMatch(/Nhờ [^<]+ gợi ý dòng hàng/);
    expect(html).toContain('Bạn chọn dòng nào dùng');
    expect(html).not.toContain('{sales}');
    expect(html).not.toContain('data-testid="quote-suggest-line"');
    expect(suggest).not.toHaveBeenCalled();
  });

  it('disables the button and says so when the quote already has the most lines', () => {
    const html = render('en', 0);
    expect(html).toMatch(/<button[^>]*disabled[^>]*data-testid="quote-suggest-ask"|data-testid="quote-suggest-ask"[^>]*disabled/);
    expect(html).toContain('most lines it can hold');
  });

  it('clears rendered suggestions and discards stale in-flight responses when quote currency switches (#11549)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const onApply = vi.fn();

    let resolveUsd!: (value: QuoteSuggested) => void;
    const usdDeferred = new Promise<QuoteSuggested>((resolve) => {
      resolveUsd = resolve;
    });
    const eurPayload: QuoteSuggested = {
      ai: 'used',
      lines: [{ description: 'EU Advisory', unit: 'day', quantity: '2', unitPrice: '89.5', priceFrom: 'message', vatRate: '0%' }],
    };
    suggest.mockImplementationOnce(() => usdDeferred).mockResolvedValueOnce(eurPayload);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const renderWithCurrency = (currency: string) => (
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <QuoteSuggestions dealId={DEAL_ID} room={10} vat="0%" currency={currency} onApply={onApply} />
        </I18nProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderWithCurrency('USD'));
      await flushAsync();
    });

    // 1. Kick off a USD suggestion request that stays in flight.
    const askUsdBtn = container.querySelector('[data-testid="quote-suggest-ask"]');
    expect(askUsdBtn).not.toBeNull();
    await act(async () => {
      askUsdBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
    });
    expect(suggest).toHaveBeenCalledWith({ dealId: DEAL_ID, currency: 'USD' });

    // 2. Switch draft currency from USD to EUR BEFORE the USD response arrives.
    await act(async () => {
      root.render(renderWithCurrency('EUR'));
      await flushAsync();
    });

    // Stale in-flight USD response resolves later -> MUST be discarded so raw USD numbers never render as EUR.
    await act(async () => {
      resolveUsd({
        ai: 'used',
        lines: [{ description: 'US Pro Seat', unit: 'seat', quantity: '10', unitPrice: '49.99', priceFrom: 'message', vatRate: '0%' }],
      });
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-suggest-line"]')).toBeNull();
    expect(container.querySelector('[data-testid="quote-suggest-state"]')).toBeNull();
    expect(onApply).not.toHaveBeenCalled();

    // 3. Requesting fresh EUR suggestions renders EUR prices, and switching back to USD clears EUR suggestions immediately.
    const askEurBtn = container.querySelector('[data-testid="quote-suggest-ask"]');
    expect(askEurBtn?.disabled).toBe(false);
    await act(async () => {
      askEurBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(suggest).toHaveBeenLastCalledWith({ dealId: DEAL_ID, currency: 'EUR' });
    const eurLine = container.querySelector('[data-testid="quote-suggest-line"]');
    expect(eurLine?.textContent).toContain('EU Advisory');
    expect(eurLine?.textContent).toContain('€89.50');

    await act(async () => {
      root.render(renderWithCurrency('USD'));
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="quote-suggest-line"]')).toBeNull();
    expect(container.querySelector('[data-testid="quote-suggest-state"]')).toBeNull();
  });
});

describe('the copy', () => {
  for (const locale of ['vi', 'en'] as const) {
    it(`has a sentence for every state the server answers, in ${locale}, with no leftover placeholder and no "assistant"`, () => {
      const suggestCopy = (catalog(locale) as unknown as { quotes: { suggest: { state: Record<string, string> } & Record<string, unknown> } }).quotes.suggest;
      expect(Object.keys(suggestCopy.state).sort()).toEqual([...QUOTE_SUGGEST_STATES].sort());
      const all = JSON.stringify(suggestCopy);
      expect(all).not.toContain('{sales}');
      expect(all).not.toMatch(/assistant|trợ lý/i);
    });
  }
});
