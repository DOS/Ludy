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
import { rememberOAuthAttempt, takeOAuthAttemptDetails, type OAuthAttemptOrigin } from '../src/lib/oauth.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  provider: 'facebook_page',
  finishCalls: [] as Array<Record<string, unknown>>,
  selectCalls: [] as Array<Record<string, unknown>>,
  startCalls: [] as Array<Record<string, unknown>>,
  finishResponse: null as unknown,
  finishError: null as unknown,
  selectResponse: null as unknown,
  selectError: null as unknown,
  eligibilityGate: null as Promise<void> | null,
  startResponse: { state: 'M'.repeat(43), authorizeUrl: 'https://www.facebook.com/v24.0/dialog/oauth?scope=ads_read&state=' + 'M'.repeat(43) } as unknown,
  currentOrgs: [] as Array<string | null>,
  appConfig: null as { modules: string[]; channels: { sandbox: boolean; oauth: string[] } } | null,
  meRole: 'owner' as string,
  adsAppEnabled: true,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => {
    if (!testState.appConfig) throw new Error('config not loaded');
    return testState.appConfig;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return {
    client: {
      channels: {
        oauthStart: async (input: Record<string, unknown>) => {
          testState.startCalls.push(input);
          return testState.startResponse;
        },
        oauthFinish: async (input: Record<string, unknown>) => {
          testState.finishCalls.push(input);
          if (testState.finishError) throw testState.finishError;
          return testState.finishResponse;
        },
        oauthSelect: async (input: Record<string, unknown>) => {
          testState.selectCalls.push(input);
          if (testState.selectError) throw testState.selectError;
          return testState.selectResponse;
        },
      },
      me: {
        get: async () => {
          if (testState.eligibilityGate) await testState.eligibilityGate;
          return { orgs: [{ slug: 'hoa-mai', role: testState.meRole }] };
        },
      },
      org: {
        apps: async () => ({
          apps: [
            { id: 'social', effective: true },
            { id: 'ads', effective: testState.adsAppEnabled },
          ],
        }),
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
  const assignedUrls: string[] = [];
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
    assign: (nextUrl: string) => {
      assignedUrls.push(nextUrl);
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
  return { url, storage, assignedUrls };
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
    testState.startCalls = [];
    testState.finishResponse = null;
    testState.finishError = null;
    testState.selectResponse = null;
    testState.selectError = null;
    testState.eligibilityGate = null;
    testState.currentOrgs = [];
    testState.appConfig = null;
    testState.meRole = 'owner';
    testState.adsAppEnabled = true;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountCallback(
    href: string,
    stateValue: string,
    locale: 'vi' | 'en' = 'vi',
    options?: { origin?: OAuthAttemptOrigin | undefined },
  ) {
    const body = domHarness.installScopedDom();
    const browser = installBrowserStub(href);
    rememberOAuthAttempt(stateValue, 'hoa-mai', options);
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
      await flushAsync();
    });
    return { container, browser };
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
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=oauth-code-1&state=${st}`, st, 'vi');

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
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=single-code&state=${st}`, st, 'vi');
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

  it('shows guided Meta Ad Account connect step after Facebook Page OAuth (both single-Page and multi-Page picker) for owner/admin when Ads is enabled, and launches meta_ads OAuth (#9890)', async () => {
    testState.appConfig = { modules: ['social', 'ads'], channels: { sandbox: false, oauth: ['facebook_page', 'meta_ads'] } };
    testState.meRole = 'admin';
    testState.adsAppEnabled = true;
    const selectionId = '44444444-4444-4444-8444-444444444441';
    testState.finishResponse = {
      status: 'select',
      selectionId,
      expiresAt: '2026-12-18T10:10:00.000Z',
      candidates: [
        { externalAccountId: '222', displayName: 'Tiệm Bánh Mì Hoa Mai', alreadyConnected: false },
        { externalAccountId: '333', displayName: 'Cửa Hàng Trà Sữa', alreadyConnected: false },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };
    testState.selectResponse = {
      connections: [{ connectionId: '44444444-4444-4444-8444-444444444444', displayName: 'Tiệm Bánh Mì Hoa Mai', reconnected: false }],
      failed: [],
      skipped: 0,
    };

    const st = 'C'.repeat(43);
    const { container, browser } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-ok&state=${st}`, st, 'vi');
    // Picker appears first; guided Meta Ads step is hidden until selection finishes.
    expect(container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    await act(async () => {
      toggleRowCheckbox(container.querySelector('[data-testid="oauth-picker-row-222"]')!, true);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-submit"]')!);
      await flushAsync();
      await flushAsync();
    });

    const step = container.querySelector('[data-testid="guided-meta-ads-step"]');
    expect(step).not.toBeNull();
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStepOne);
    expect(step!.textContent).toContain(viMessages.social.guidedMetaAdsTitle);
    const connectBtn = container.querySelector('[data-testid="guided-meta-ads-connect"]')!;
    const skipLink = container.querySelector('[data-testid="guided-meta-ads-skip"]')!;
    expect(connectBtn.className).toContain('min-h-11');
    expect(connectBtn.textContent).toBe(viMessages.social.guidedMetaAdsAction);
    expect(skipLink.className).toContain('min-h-11');
    expect(skipLink.getAttribute('href')).toBe('/hoa-mai/social/channels');
    // Duplicate bottom "Back to channels" link is omitted while the guided step offers Skip.
    const channelLinks = container.querySelectorAll('a').filter((a) => a.getAttribute('href') === '/hoa-mai/social/channels');
    expect(channelLinks).toHaveLength(1);

    await act(async () => {
      clickNode(connectBtn);
      await flushAsync();
    });
    expect(testState.startCalls).toEqual([{ provider: 'meta_ads' }]);
    expect(browser.assignedUrls).toEqual([`https://www.facebook.com/v24.0/dialog/oauth?scope=ads_read&state=${'M'.repeat(43)}`]);
    // Step 1 -> Step 2 start tags the meta_ads state with origin: 'facebook_page' (#10142).
    expect(takeOAuthAttemptDetails('M'.repeat(43))).toEqual({ slug: 'hoa-mai', origin: 'facebook_page' });
  });

  it('hides guided Meta Ad Account step when user is not owner/admin or Ads module is off (#9890)', async () => {
    testState.appConfig = { modules: ['social', 'ads'], channels: { sandbox: false, oauth: ['facebook_page', 'meta_ads'] } };
    testState.finishResponse = {
      status: 'connected',
      connections: [{ connectionId: '44444444-4444-4444-8444-444444444444', displayName: 'Trang A', reconnected: false }],
      failed: [],
      skipped: 0,
    };

    // Baseline: owner with Ads enabled sees the guided step (ensures negative assertions below are not false positives).
    testState.meRole = 'owner';
    testState.adsAppEnabled = true;
    const stOwner = 'G'.repeat(43);
    const ownerMount = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-o&state=${stOwner}`, stOwner, 'en');
    expect(ownerMount.container.querySelector('[data-testid="guided-meta-ads-step"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    testState.qc.clear();
    testState.meRole = 'member';
    const stMember = 'D'.repeat(43);
    const memberMount = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-m&state=${stMember}`, stMember, 'en');
    expect(memberMount.container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    await domHarness.teardownScopedDom();

    testState.qc.clear();
    testState.meRole = 'owner';
    testState.adsAppEnabled = false;
    const stOff = 'E'.repeat(43);
    const offMount = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-off&state=${stOff}`, stOff, 'en');
    expect(offMount.container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
  });

  it('supports searching Meta Ad Accounts by display name or numeric ID, warns on missing payment method with safe Meta Billing link, and enforces opt-in / write lock (#9890)', async () => {
    const selectionId = '55555555-5555-4555-8555-555555555555';
    testState.provider = 'meta_ads';
    testState.finishResponse = {
      status: 'select',
      selectionId,
      expiresAt: '2026-12-18T10:10:00.000Z',
      candidates: [
        { externalAccountId: 'act_111222333', displayName: 'Tài khoản chính', alreadyConnected: false, hasPaymentMethod: true },
        { externalAccountId: 'act_444555666', displayName: 'Tài khoản mới', alreadyConnected: false, hasPaymentMethod: false, billingWarning: 'missing_payment_method' },
        { externalAccountId: 'act_bad;alert(1)', displayName: 'Malformed ID', alreadyConnected: false, hasPaymentMethod: false, billingWarning: 'missing_payment_method' },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };
    testState.selectResponse = {
      connections: [{ connectionId: '66666666-6666-4666-8666-666666666666', displayName: 'Tài khoản chính', reconnected: false }],
      failed: [],
      skipped: 0,
    };

    const st = 'F'.repeat(43);
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/meta_ads/callback?code=ads-1&state=${st}`, st, 'vi');

    const unfundedRow = container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')!;
    const warning = container.querySelector('[data-testid="oauth-picker-warning-act_444555666"]')!;
    expect(warning.textContent).toContain('Chưa có phương thức thanh toán cho tài khoản quảng cáo này');
    const billingLink = container.querySelector('[data-testid="oauth-picker-billing-link-act_444555666"]')!;
    expect(billingLink.getAttribute('href')).toBe('https://adsmanager.facebook.com/ads/manager/account_settings/account_billing/?act=444555666');
    expect(billingLink.getAttribute('target')).toBe('_blank');
    expect(billingLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(billingLink.className).toContain('min-h-11');
    // Malformed ID never renders an external billing link.
    const billingLinks = container.querySelectorAll('a').filter((a) => (a.getAttribute('href') ?? '').includes('adsmanager.facebook.com'));
    expect(billingLinks).toHaveLength(1);
    // Unfunded checkbox is locked by default and excluded from Select all visible.
    const unfundedCheckboxInput = unfundedRow.querySelectorAll('input').find((el) => el.type === 'checkbox');
    expect(unfundedCheckboxInput?.disabled).toBe(true);

    // Search by numeric ID without act_ prefix narrows to act_111222333.
    const searchInput = container.querySelector('[data-testid="oauth-picker-search"]')!;
    await act(async () => {
      typeSearch(searchInput, '111222333');
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-act_111222333"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')).toBeNull();

    // Clear search and click Select all visible -> selects only funded account act_111222333.
    await act(async () => {
      typeSearch(searchInput, '');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-select-all"]')!);
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-act_111222333"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');

    // Explicit read-only opt-in unlocks unfunded row; unchecking opt-in deselects it again.
    const optIn = container.querySelector('[data-testid="oauth-picker-allow-missing-payment"]')!;
    await act(async () => {
      toggleRowCheckbox(optIn, true);
    });
    await act(async () => {
      toggleRowCheckbox(container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')!, true);
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      toggleRowCheckbox(optIn, false);
    });
    expect(container.querySelector('[data-testid="oauth-picker-row-act_444555666"]')?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('false');

    // Standalone Ads picker has no guided step pill and cancel link points back to Ads.
    expect(container.querySelector('[data-testid="oauth-picker-step-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="oauth-picker-cancel"]')?.getAttribute('href')).toBe('/hoa-mai/ads');

    // Submit connects only act_111222333.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-submit"]')!);
      await flushAsync();
    });
    expect(testState.selectCalls).toEqual([
      { provider: 'meta_ads', selectionId, externalAccountIds: ['act_111222333'] },
    ]);
  });

  it('renders English Meta Ad Account picker warning and hides read-only opt-in for metawrite_ads (#9890)', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SocialOAuthPicker
          provider="metawrite_ads"
          candidates={[
            { externalAccountId: 'act_777888999', displayName: 'Unfunded Write Account', alreadyConnected: false, hasPaymentMethod: false, billingWarning: 'missing_payment_method' },
          ]}
          slug="hoa-mai"
          pending={false}
          error={null}
          onSubmit={() => undefined}
        />
      </IntlProvider>,
    );
    expect(html).toContain('Missing payment method for this Ad account');
    expect(html).toContain(enMessages.ads.oauth.writeDisabledMissingPayment);
    expect(html).toContain('https://adsmanager.facebook.com/ads/manager/account_settings/account_billing/?act=777888999');
    expect(html).not.toContain('oauth-picker-allow-missing-payment');
  });

  it('suppresses fallback Back to channels link while guided Meta Ads eligibility is loading (#10142)', async () => {
    testState.appConfig = { modules: ['social', 'ads'], channels: { sandbox: false, oauth: ['facebook_page', 'meta_ads'] } };
    testState.meRole = 'owner';
    testState.adsAppEnabled = true;
    testState.finishResponse = {
      status: 'connected',
      connections: [{ connectionId: '77777777-7777-4777-8777-777777777771', displayName: 'Trang Hoa Mai', reconnected: false }],
      failed: [],
      skipped: 0,
    };

    let releaseEligible!: () => void;
    testState.eligibilityGate = new Promise<void>((resolve) => {
      releaseEligible = resolve;
    });

    const stEligible = 'H'.repeat(43);
    const { container } = await mountCallback(
      `https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-pend&state=${stEligible}`,
      stEligible,
      'vi',
    );
    // While eligibility is pending, neither the guided card nor the fallback Back to channels link flashes.
    expect(container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    expect(container.querySelectorAll('a').filter((a) => a.getAttribute('href') === '/hoa-mai/social/channels')).toHaveLength(0);

    await act(async () => {
      releaseEligible();
      await flushAsync();
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="guided-meta-ads-step"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStepOne);
    await domHarness.teardownScopedDom();

    // When eligibility resolves to false, fallback Back to channels link renders cleanly after loading.
    testState.qc.clear();
    testState.meRole = 'member';
    let releaseIneligible!: () => void;
    testState.eligibilityGate = new Promise<void>((resolve) => {
      releaseIneligible = resolve;
    });
    const stMember = 'I'.repeat(43);
    const memberMount = await mountCallback(
      `https://app.ludy.test/channels/oauth/facebook_page/callback?code=fb-pend-m&state=${stMember}`,
      stMember,
      'vi',
    );
    expect(memberMount.container.querySelectorAll('a').filter((a) => a.getAttribute('href') === '/hoa-mai/social/channels')).toHaveLength(0);

    await act(async () => {
      releaseIneligible();
      await flushAsync();
      await flushAsync();
    });
    expect(memberMount.container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    expect(memberMount.container.querySelectorAll('a').filter((a) => a.getAttribute('href') === '/hoa-mai/social/channels')).toHaveLength(1);
  });

  it('shows Step 2/2 pill and Skip for now routing to Channels in guided Meta Ads picker (#10142)', async () => {
    const selectionId = '88888888-8888-4888-8888-888888888881';
    testState.provider = 'meta_ads';
    testState.finishResponse = {
      status: 'select',
      selectionId,
      expiresAt: '2026-12-19T10:10:00.000Z',
      candidates: [
        { externalAccountId: 'act_101', displayName: 'TK Quảng cáo 1', alreadyConnected: false, hasPaymentMethod: true },
        { externalAccountId: 'act_102', displayName: 'TK Quảng cáo 2', alreadyConnected: false, hasPaymentMethod: true },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };

    const st = 'J'.repeat(43);
    const { container } = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?code=ads-step2&state=${st}`,
      st,
      'vi',
      { origin: 'facebook_page' },
    );

    const pickerStepBadge = container.querySelector('[data-testid="oauth-picker-step-badge"]');
    expect(pickerStepBadge?.textContent).toBe(viMessages.social.guidedMetaAdsStepTwo);
    // Card header does not render a duplicate Step 2/2 badge while the picker is open.
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')).toBeNull();

    const skipLink = container.querySelector('[data-testid="oauth-picker-cancel"]')!;
    expect(skipLink.textContent).toBe(viMessages.social.guidedMetaAdsSkip);
    expect(skipLink.getAttribute('href')).toBe('/hoa-mai/social/channels');
    expect(skipLink.className).toContain('min-h-11');

    // English SSR check for guided picker props.
    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SocialOAuthPicker
          provider="meta_ads"
          candidates={[{ externalAccountId: 'act_101', displayName: 'Main Ad Account', alreadyConnected: false, hasPaymentMethod: true }]}
          slug="hoa-mai"
          pending={false}
          error={null}
          stepLabel={enMessages.social.guidedMetaAdsStepTwo}
          skipLabel={enMessages.social.guidedMetaAdsSkip}
          cancelTo="/$slug/social/channels"
          onSubmit={() => undefined}
        />
      </IntlProvider>,
    );
    expect(enHtml).toContain(enMessages.social.guidedMetaAdsStepTwo);
    expect(enHtml).toContain(enMessages.social.guidedMetaAdsSkip);
    expect(enHtml).toContain('href="/hoa-mai/social/channels"');
  });

  it('renders soft non-error informational state for CHANNEL_NO_ACCOUNTS and access_denied in guided Step 2 while keeping standalone Ads OAuth unchanged (#10142)', async () => {
    testState.provider = 'meta_ads';
    testState.finishError = Object.assign(new Error('No ad accounts'), { code: 'CHANNEL_NO_ACCOUNTS' });

    // Guided Step 2 + CHANNEL_NO_ACCOUNTS (VI)
    const stNoAccVi = 'K'.repeat(43);
    const noAccVi = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?code=ads-empty&state=${stNoAccVi}`,
      stNoAccVi,
      'vi',
      { origin: 'facebook_page' },
    );
    expect(noAccVi.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStepTwo);
    const softNoAcc = noAccVi.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')!;
    expect(softNoAcc).not.toBeNull();
    expect(softNoAcc.getAttribute('role')).toBe('status');
    expect(softNoAcc.textContent).toContain(viMessages.social.guidedMetaAdsNoAccountsTitle);
    expect(softNoAcc.textContent).toContain(viMessages.social.guidedMetaAdsNoAccountsBody);
    expect(noAccVi.container.querySelector('[role="alert"]')).toBeNull();
    const backChannelsBtn = noAccVi.container.querySelector('[data-testid="guided-meta-ads-back-channels"]')!;
    const goAdsLink = noAccVi.container.querySelector('[data-testid="guided-meta-ads-go-ads"]')!;
    expect(backChannelsBtn.getAttribute('href')).toBe('/hoa-mai/social/channels');
    expect(backChannelsBtn.className).toContain('min-h-11');
    expect(goAdsLink.getAttribute('href')).toBe('/hoa-mai/ads');
    expect(goAdsLink.className).toContain('min-h-11');
    expect(noAccVi.container.querySelectorAll('a').filter((a) => a.getAttribute('href') === '/hoa-mai/ads')).toHaveLength(1);
    await domHarness.teardownScopedDom();

    // Guided Step 2 + CHANNEL_NO_ACCOUNTS (EN)
    testState.qc.clear();
    const stNoAccEn = 'L'.repeat(43);
    const noAccEn = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?code=ads-empty-en&state=${stNoAccEn}`,
      stNoAccEn,
      'en',
      { origin: 'facebook_page' },
    );
    expect(noAccEn.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(enMessages.social.guidedMetaAdsStepTwo);
    expect(noAccEn.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')?.textContent).toContain(enMessages.social.guidedMetaAdsNoAccountsBody);
    expect(noAccEn.container.querySelector('[role="alert"]')).toBeNull();
    await domHarness.teardownScopedDom();

    // Guided Step 2 + access_denied (user cancelled on Meta dialog)
    testState.qc.clear();
    testState.finishError = null;
    testState.finishCalls = [];
    const stCancelGuided = 'N'.repeat(43);
    const cancelGuided = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?error=access_denied&state=${stCancelGuided}`,
      stCancelGuided,
      'vi',
      { origin: 'facebook_page' },
    );
    expect(testState.finishCalls).toEqual([]);
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStepTwo);
    const softCancel = cancelGuided.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')!;
    expect(softCancel).not.toBeNull();
    expect(softCancel.getAttribute('role')).toBe('status');
    expect(softCancel.textContent).toContain(viMessages.social.guidedMetaAdsCancelledTitle);
    expect(softCancel.textContent).toContain(viMessages.social.guidedMetaAdsCancelledBody);
    expect(cancelGuided.container.textContent).not.toContain(viMessages.social.oauthCancelled);
    expect(cancelGuided.container.querySelector('[role="alert"]')).toBeNull();
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-back-channels"]')?.getAttribute('href')).toBe('/hoa-mai/social/channels');
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-go-ads"]')?.getAttribute('href')).toBe('/hoa-mai/ads');
    await domHarness.teardownScopedDom();

    // Standalone Ads OAuth + CHANNEL_NO_ACCOUNTS remains an ErrorText alert pointing to /hoa-mai/ads
    testState.qc.clear();
    testState.finishError = Object.assign(new Error('No ad accounts'), { code: 'CHANNEL_NO_ACCOUNTS' });
    const stStandaloneErr = 'O'.repeat(43);
    const standaloneErr = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?code=ads-solo-err&state=${stStandaloneErr}`,
      stStandaloneErr,
      'vi',
    );
    expect(standaloneErr.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')).toBeNull();
    expect(standaloneErr.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')).toBeNull();
    expect(standaloneErr.container.querySelector('[role="alert"]')?.textContent).toContain('No ad accounts');
    expect(standaloneErr.container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual(['/hoa-mai/ads']);
    await domHarness.teardownScopedDom();

    // Standalone Ads OAuth + access_denied remains standard oauthCancelled notice pointing to /hoa-mai/ads
    testState.qc.clear();
    testState.finishError = null;
    const stStandaloneCancel = 'P'.repeat(43);
    const standaloneCancel = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?error=access_denied&state=${stStandaloneCancel}`,
      stStandaloneCancel,
      'vi',
    );
    expect(standaloneCancel.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')).toBeNull();
    expect(standaloneCancel.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')).toBeNull();
    expect(standaloneCancel.container.textContent).toContain(viMessages.social.oauthCancelled);
    expect(standaloneCancel.container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual(['/hoa-mai/ads']);
  });
});
