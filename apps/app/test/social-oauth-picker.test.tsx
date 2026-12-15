// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for the OAuth Page/account picker (#9012):
// - multi-account grants returning status: 'select' show the checklist with all pages unchecked by default
// - already-connected pages carry the Connected badge, rows enforce 44 px touch targets (min-h-11)
// - search filtering, Select all visible, Clear all, and Connect X selected submit only chosen IDs to oauthSelect
// - single-account grants returning status: 'connected' keep the instant-connect summary with no picker step
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { rememberOAuthAttempt } from '../src/lib/oauth.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  provider: 'facebook_page',
  finishCalls: [] as Array<Record<string, unknown>>,
  selectCalls: [] as Array<Record<string, unknown>>,
  finishResponse: null as unknown,
  selectResponse: null as unknown,
  selectError: null as unknown,
  currentOrgs: [] as Array<string | null>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return {
    client: {
      channels: {
        oauthFinish: async (input: Record<string, unknown>) => {
          testState.finishCalls.push(input);
          return testState.finishResponse;
        },
        oauthSelect: async (input: Record<string, unknown>) => {
          testState.selectCalls.push(input);
          if (testState.selectError) throw testState.selectError;
          return testState.selectResponse;
        },
      },
      projects: { github: { connectApp: async () => ({}) } },
    },
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    setCurrentOrg: (slug: string | null) => testState.currentOrgs.push(slug),
  };
});

vi.mock('../src/lib/kernel-errors.ts', () => ({
  kernelErrorMessage: (code: string) => code,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ provider: testState.provider }),
    Link: ({ children, to, params, className, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; className?: string; [k: string]: unknown }) => {
      const href = params?.slug ? to.replace('$slug', params.slug) : to;
      return h('a', { href, className, ...rest }, children);
    },
  };
});

// Install scoped DOM before loading react-dom/client so React 19 tracks form input events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { OAuthCallbackPage } = await import('../src/routes/social-oauth.tsx');
const { SocialOAuthPicker } = await import('../src/components/social-oauth-picker.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function flushAsync() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

function installBrowserStub(href: string) {
  const url = new URL(href);
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  const location = {
    get href() {
      return url.href;
    },
    get pathname() {
      return url.pathname;
    },
    get search() {
      return url.search;
    },
  };
  const history = {
    replaceState: (_state: unknown, _title: string, nextPath: string) => {
      const next = new URL(nextPath, url);
      url.pathname = next.pathname;
      url.search = next.search;
    },
  };
  (globalThis as Record<string, unknown>).location = location;
  (globalThis as Record<string, unknown>).history = history;
  (globalThis as Record<string, unknown>).sessionStorage = storage;
  return { url, storage };
}

function toggleRowCheckbox(row: FakeDomNode, checked: boolean) {
  const input = row.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Checkbox input not found in picker row');
  input.checked = checked;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeSearch(input: FakeDomNode, value: string) {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'search';
  valueSetter.call(input, value);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('OAuth Page/account picker (#9012)', () => {
  const domHarness = createScopedDomHarness(() => {
    delete (globalThis as Record<string, unknown>).location;
    delete (globalThis as Record<string, unknown>).history;
    delete (globalThis as Record<string, unknown>).sessionStorage;
  });

  beforeEach(() => {
    testState.qc.clear();
    testState.provider = 'facebook_page';
    testState.finishCalls = [];
    testState.selectCalls = [];
    testState.finishResponse = null;
    testState.selectResponse = null;
    testState.selectError = null;
    testState.currentOrgs = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountCallback(href: string, stateValue: string, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    installBrowserStub(href);
    rememberOAuthAttempt(stateValue, 'hoa-mai');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <OAuthCallbackPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
    return container;
  }

  it('renders checklist unchecked by default, filters by search, supports Select all visible / Clear all, and connects only selected Pages', async () => {
    const selectionId = '11111111-1111-4111-8111-111111111111';
    testState.finishResponse = {
      status: 'select',
      selectionId,
      expiresAt: '2026-12-15T10:10:00.000Z',
      candidates: [
        { externalAccountId: '111', displayName: 'Quán Cà Phê An Nhiên', alreadyConnected: true },
        { externalAccountId: '222', displayName: 'Tiệm Bánh Mì Hoa Mai', alreadyConnected: false },
        { externalAccountId: '333', displayName: 'Cửa Hàng Trà Sữa', alreadyConnected: false },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };
    testState.selectResponse = {
      connections: [{ connectionId: '22222222-2222-4222-8222-222222222222', displayName: 'Tiệm Bánh Mì Hoa Mai', reconnected: false }],
      failed: [],
      skipped: 0,
    };

    const st = 'A'.repeat(43);
    const container = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=oauth-code-1&state=${st}`, st, 'vi');

    expect(testState.finishCalls).toEqual([{ provider: 'facebook_page', state: st, code: 'oauth-code-1' }]);
    expect(testState.selectCalls).toEqual([]);
    const picker = container.querySelector('[data-testid="oauth-account-picker"]');
    expect(picker).not.toBeNull();

    // All checkboxes start unchecked by default; 44 px row targets and Connected badge on 111.
    const row111 = container.querySelector('[data-testid="oauth-picker-row-111"]')!;
    const row222 = container.querySelector('[data-testid="oauth-picker-row-222"]')!;
    const row333 = container.querySelector('[data-testid="oauth-picker-row-333"]')!;
    expect(row111.className).toContain('min-h-11');
    expect(row111.textContent).toContain(viMessages.social.oauthPickerAlreadyConnected);
    expect(row222.textContent).not.toContain(viMessages.social.oauthPickerAlreadyConnected);
    for (const row of [row111, row222, row333]) {
      expect(row.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    }

    const submitBtn = container.querySelector('[data-testid="oauth-picker-submit"]')!;
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('Kết nối 0 trang đã chọn');

    // Search narrows visible rows; Select all visible selects only matching rows.
    const searchInput = container.querySelector('[data-testid="oauth-picker-search"]')!;
    await act(async () => {
      typeSearch(searchInput, 'hoa mai');
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-111"]')).toBeNull();
    expect(container.querySelector('[data-testid="oauth-picker-row-222"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="oauth-picker-row-333"]')).toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-select-all"]')!);
    });
    expect(submitBtn.disabled).toBe(false);
    expect(submitBtn.textContent).toBe('Kết nối 1 trang đã chọn');

    // Clear search -> 222 remains checked while 111 and 333 remain unchecked.
    await act(async () => {
      typeSearch(searchInput, '');
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-111"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-testid="oauth-picker-row-222"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="oauth-picker-row-333"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');

    // Clear all resets selection back to 0.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-clear"]')!);
    });
    expect(submitBtn.disabled).toBe(true);
    expect(submitBtn.textContent).toBe('Kết nối 0 trang đã chọn');

    // Tick only Page 222 and submit.
    await act(async () => {
      toggleRowCheckbox(container.querySelector('[data-testid="oauth-picker-row-222"]')!, true);
    });
    expect(submitBtn.textContent).toBe('Kết nối 1 trang đã chọn');

    await act(async () => {
      clickNode(submitBtn);
      await flushAsync();
    });
    expect(testState.selectCalls).toEqual([
      { provider: 'facebook_page', selectionId, externalAccountIds: ['222'] },
    ]);
    expect(container.querySelector('[data-testid="oauth-account-picker"]')).toBeNull();
    expect(container.textContent).toContain('Đã kết nối: Tiệm Bánh Mì Hoa Mai');
    expect(container.textContent).toContain(viMessages.social.backToChannels);
  });

  it('connects immediately without showing the picker for single-account grants (status: connected)', async () => {
    testState.finishResponse = {
      status: 'connected',
      connections: [{ connectionId: '33333333-3333-4333-8333-333333333333', displayName: 'Trang Duy Nhất', reconnected: false }],
      failed: [],
      skipped: 0,
    };
    const st = 'B'.repeat(43);
    const container = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=single-code&state=${st}`, st, 'vi');
    expect(container.querySelector('[data-testid="oauth-account-picker"]')).toBeNull();
    expect(container.textContent).toContain('Đã kết nối: Trang Duy Nhất');
    expect(testState.selectCalls).toEqual([]);
  });

  it('renders picker labels in English as well', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SocialOAuthPicker
          candidates={[
            { externalAccountId: '1', displayName: 'Main Page', alreadyConnected: true },
            { externalAccountId: '2', displayName: 'Second Page', alreadyConnected: false },
          ]}
          slug="hoa-mai"
          pending={false}
          error={null}
          onSubmit={() => undefined}
        />
      </IntlProvider>,
    );
    expect(html).toContain(enMessages.social.oauthPickerSelectAllVisible);
    expect(html).toContain(enMessages.social.oauthPickerClearAll);
    expect(html).toContain(enMessages.social.oauthPickerAlreadyConnected);
    expect(html).toContain('Connect 0 selected pages');
    expect(html).toContain(enMessages.social.oauthPickerCancel);
    expect(html).toContain('min-h-11');

    const pendingHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SocialOAuthPicker
          candidates={[{ externalAccountId: '1', displayName: 'Main Page', alreadyConnected: false }]}
          slug="hoa-mai"
          pending={true}
          error={null}
          onSubmit={() => undefined}
        />
      </IntlProvider>,
    );
    expect(pendingHtml).toContain('aria-busy="true"');
    expect(pendingHtml).toContain('data-slot="button-spinner"');
  });
});
