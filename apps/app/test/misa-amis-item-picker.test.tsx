// SPDX-License-Identifier: AGPL-3.0-only
// The picker of a MISA connection's default item (#4153), rendered on the server: the closed picker reads nothing and shows one button, the list shows each entry as a 44 px button with its code and name, the
// search and the notice of a list that was cut, and the same wording in Vietnamese and English.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient, calls: [] as string[][] }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
      apply: () => {
        cache.calls.push(path);
        return Promise.resolve({});
      },
    });
  return { client: node([]), orpc: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const { ItemPickerList, MisaAmisItemPicker } = await import('../src/components/misa-amis-item-picker.tsx');

const ID = '0192f0a1-2b3c-7d4e-8f50-6172839a4b5d';
const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'en') =>
  renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const noop = () => undefined;
const list = (over: Partial<Parameters<typeof ItemPickerList>[0]> = {}, locale: 'vi' | 'en' = 'en') =>
  wrap(<ItemPickerList items={[{ code: 'CA_PHE', name: 'Cà phê hạt' }, { code: 'KHONG_TEN', name: null }]} truncated={false} term="" onTerm={noop} onPick={noop} onSearchMore={noop} {...over} />, locale);

describe('the item picker (#4153)', () => {
  it('shows one button while closed, asks nothing and reads nothing', () => {
    const html = wrap(<MisaAmisItemPicker connectionId={ID} onPick={noop} />);
    expect(html).toContain('data-testid="misa-amis-item-pick-open"');
    expect(html).toContain('Pick from the MISA catalogue');
    expect(html).not.toContain('misa-amis-item-picker-list');
    expect(html).not.toContain('data-testid="misa-amis-item-picker"');
    expect(cache.calls).toEqual([]);
  });

  it('lists each entry as a button of at least 44 px with its code and name as text, a code alone saying it has no name', () => {
    const html = list();
    expect(html).toMatch(/<button[^>]*min-h-11[^>]*data-testid="misa-amis-item-CA_PHE"/);
    expect(html).toContain('Cà phê hạt');
    expect(html).toMatch(/data-testid="misa-amis-item-KHONG_TEN"[^>]*>.*no name/);
    expect(html).toContain('aria-label="Items"');
    // The search has a label tied to the field.
    expect(html).toMatch(/<label[^>]*for="([^"]+)-search"[^>]*>Search by code or name<\/label>/);
    expect(html).not.toContain('misa-amis-item-truncated');
  });

  it('narrows the list by the typed text and says when nothing matches', () => {
    const one = list({ term: 'ca phe' });
    expect(one).toContain('misa-amis-item-CA_PHE');
    expect(one).not.toContain('misa-amis-item-KHONG_TEN');
    const none = list({ term: 'zzz' });
    expect(none).toContain('data-testid="misa-amis-item-empty"');
    expect(none).toContain('No item matches what you typed.');
  });

  it('says a list was cut, and offers a search of the catalogue only once something is typed', () => {
    const cut = list({ truncated: true });
    expect(cut).toContain('misa-amis-item-truncated');
    expect(cut).toMatch(/<button[^>]*disabled=""[^>]*data-testid="misa-amis-item-search-more"|<button[^>]*data-testid="misa-amis-item-search-more"[^>]*disabled=""/);
    const typed = list({ truncated: true, term: 'cà' });
    expect(typed).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="misa-amis-item-search-more"/);
  });

  it('has the same wording in Vietnamese', () => {
    expect(viMessages.misaAmisPreview.itemPickOpen).toBeTruthy();
    const html = list({ truncated: true }, 'vi');
    expect(html).toContain(viMessages.misaAmisPreview.itemPickSearch);
    expect(html).toContain(viMessages.misaAmisPreview.itemPickTruncated);
    expect(html).toContain(viMessages.misaAmisPreview.itemPickNoName);
  });
});
