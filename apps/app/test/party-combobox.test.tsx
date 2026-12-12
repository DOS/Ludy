// SPDX-License-Identifier: AGPL-3.0-only
// The party picker of the voucher forms (#8167), rendered on the server with the answer of finance.parties.pick seeded in the cache, in Vietnamese and English: a combobox (not a plain select) that shows the chosen
// party's name, keeps its list closed until the person asks for it (focus alone must not cover the fields below), says on its own that the list was cut at 500 and how to reach another party, carries the id and
// aria-label of the field it sits in, and offers a clear button whose label does not repeat the field's own ("Đối tượng") so a label lookup finds one control.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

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
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

const { PartyCombobox } = await import('../src/components/party-combobox.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const party = (id: string, name: string, taxCode: string | null = null) => ({ id, name, taxCode, address: null, email: null, phone: null, version: 1, documentCount: 0, defaultAccount: null, duplicates: [] });
const A = party('0190a000-0000-7000-8000-0000000000a1', 'Công ty Alpha', '0101234564');
const B = party('0190a000-0000-7000-8000-0000000000a2', 'Công ty Beta');

function render(data: { items: ReturnType<typeof party>[]; truncated: boolean } | null, locale: 'vi' | 'en', value = '', props: { id?: string; label?: string } = {}): string {
  cache.current.clear();
  if (data) cache.current.setQueryData(['parties', 'pick'], data, { updatedAt: 1000 });
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <PartyCombobox value={value} noneLabel="Không có đối tượng" onChange={() => undefined} inputProps={{ ...(props.id ? { id: props.id } : {}), ...(props.label ? { 'aria-label': props.label } : {}) }} testId="party" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('the party combobox (#8167)', () => {
  it('is a combobox with its list closed, and takes the id and label of its field', () => {
    const html = render({ items: [A, B], truncated: false }, 'vi', '', { id: 'voucher-party', label: 'Đối tượng dòng 1' });
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('id="voucher-party"');
    expect(html).toContain('aria-label="Đối tượng dòng 1"');
    expect(html).toContain('data-testid="party"');
    // Nothing is listed until the person opens it, so a form that focuses its first field is not covered.
    expect(html).not.toContain('role="listbox"');
    expect(html).not.toContain('role="option"');
  });

  it('shows the name of the chosen party and a clear button, and none while nothing is chosen', () => {
    const chosen = render({ items: [A, B], truncated: false }, 'vi', B.id);
    expect(chosen).toContain('value="Công ty Beta"');
    expect(chosen).toContain('aria-label="Bỏ lựa chọn"');
    // The clear button must not repeat the field's own label, or a lookup by "Đối tượng" finds two controls.
    expect(chosen.toLowerCase()).not.toMatch(/aria-label="[^"]*đối tượng[^"]*"/);
    const none = render({ items: [A, B], truncated: false }, 'en');
    expect(none).toContain('value=""');
    expect(none).not.toContain('aria-label="Clear the choice"');
    expect(render({ items: [A, B], truncated: false }, 'en', A.id)).toContain('aria-label="Clear the choice"');
  });

  it('says on its own that the list was cut at 500 and how to find another party, and says nothing when it was not', () => {
    const cut = render({ items: [A, B], truncated: true }, 'vi');
    expect(cut).toContain('data-testid="party-picker-truncated"');
    expect(cut).toContain('Chỉ hiện 500 đối tượng đầu theo tên; gõ tên hoặc mã số thuế để tìm đối tượng khác.');
    expect(render({ items: [A, B], truncated: true }, 'en')).toContain('Only the first 500 parties by name are shown; type a name or tax code to find another.');
    expect(render({ items: [A, B], truncated: false }, 'vi')).not.toContain('party-picker-truncated');
  });
});
