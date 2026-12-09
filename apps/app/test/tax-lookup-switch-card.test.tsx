// SPDX-License-Identifier: AGPL-3.0-only
// The company's tax code lookup switch (#7280): hidden when the deployment has no lookup and for anyone who may not change it; otherwise a labelled switch with the disclosure that the codes
// looked up are sent to an outside service. Rendered on the server with the answer of parties.taxLookupSwitch.get seeded in the cache.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const state = vi.hoisted(() => ({ deployed: true, client: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'finance'], partyTaxLookup: state.deployed }) }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (options: object) => ({ mutationFn: () => Promise.resolve({ enabled: true }), ...options });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: (e: unknown) => String(e) };
});

const { TaxLookupSwitchCard } = await import('../src/routes/settings/tax-lookup-switch-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function render(canManage: boolean, enabled = false, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  state.client.setQueryData(['parties', 'taxLookupSwitch', 'get'], { enabled });
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <I18nProvider>
        <TaxLookupSwitchCard canManage={canManage} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('tax code lookup switch card (#7280)', () => {
  beforeEach(() => {
    state.deployed = true;
    state.client.clear();
  });

  it('shows a labelled switch with the disclosure to an owner or admin when the deployment has the lookup', () => {
    const html = render(true);
    expect(html).toContain('data-testid="tax-lookup-switch-card"');
    expect(html).toContain('data-testid="tax-lookup-switch"');
    expect(html).toContain('aria-label="Turn on the tax code lookup"');
    expect(html).toContain('outside lookup service');
    expect(html).toContain(en.settings.taxLookupSwitch.infoLabel);
  });

  const tagOf = (html: string): string => {
    const at = html.indexOf('data-testid="tax-lookup-switch"');
    return html.slice(Math.max(0, html.lastIndexOf('<', at)), html.indexOf('>', at) + 1);
  };

  it('reflects the saved state', () => {
    expect(tagOf(render(true, true))).toMatch(/aria-checked="true"|data-checked/);
    state.client.clear();
    expect(tagOf(render(true, false))).toMatch(/aria-checked="false"|data-unchecked/);
  });

  it('is hidden for a member or viewer and where the deployment has no lookup', () => {
    expect(render(false)).toBe('');
    state.client.clear();
    state.deployed = false;
    expect(render(true)).toBe('');
  });

  it('speaks Vietnamese', () => {
    const html = render(true, false, 'vi');
    expect(html).toContain('Bật tra cứu mã số thuế');
    expect(html).toContain('dịch vụ tra cứu ngoài');
    expect(html).toContain(viMessages.settings.taxLookupSwitch.infoLabel);
  });

  it('has the labels in both languages', () => {
    for (const key of ['title', 'label', 'hint', 'disclosure', 'saved'] as const) {
      expect(viMessages.settings.taxLookupSwitch[key], key).toBeTruthy();
      expect(en.settings.taxLookupSwitch[key], key).toBeTruthy();
    }
  });
});
