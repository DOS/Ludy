// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM + SSR tests for the OAuth Page/account picker (#9012):
// - multi-account grants returning status: 'select' show the checklist with all pages unchecked by default
// - already-connected pages carry the Connected badge, rows enforce 44 px touch targets (min-h-11)
// - search filtering, Select all visible, Clear all, and Connect X selected submit only chosen IDs to oauthSelect
// - single-account grants returning status: 'connected' keep the instant-connect summary with no picker step
// - the callback page only shows it is working; the result opens in a dialog over the Channels or Ads screen (#12694)
// - rows show the account's picture from the same-origin selection avatar route, initials otherwise (#12694)
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useSyncExternalStore, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  OAUTH_HANDOFF_MAX_AGE_MS,
  clearOAuthHandoff,
  peekOAuthHandoff,
  putOAuthHandoff,
  rememberOAuthAttempt,
  takeOAuthAttemptDetails,
  type OAuthAttemptOrigin,
  type OAuthHandoff,
} from '../src/lib/oauth.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as import('@tanstack/react-query').QueryClient,
  provider: 'facebook_page',
  finishCalls: [] as Array<Record<string, unknown>>,
  resolveCalls: [] as Array<Record<string, unknown>>,
  resolveResponse: { orgSlug: null as string | null },
  resolveError: null as unknown,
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
  navigations: [] as Array<{ to: string; params?: Record<string, string>; replace?: boolean }>,
  onNavigate: null as (() => void) | null,
  avatarCalls: [] as Array<[string, string, string]>,
  selectGate: null as Promise<void> | null,
  dialog: null as { disablePointerDismissal?: boolean; onOpenChange?: (open: boolean, details: { cancel: () => void }) => void } | null,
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
          if (testState.selectGate) await testState.selectGate;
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
    orglessClient: {
      channels: {
        oauthResolveAttempt: async (input: Record<string, unknown>) => {
          testState.resolveCalls.push(input);
          if (testState.resolveError) throw testState.resolveError;
          return testState.resolveResponse;
        },
      },
    },
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    setCurrentOrg: (slug: string | null) => testState.currentOrgs.push(slug),
    fetchOAuthSelectionAvatar: async (slug: string, selectionId: string, externalAccountId: string) => {
      testState.avatarCalls.push([slug, selectionId, externalAccountId]);
      if (externalAccountId === '333') throw new Error('NOT_FOUND');
      return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    },
  };
});

vi.mock('../src/lib/kernel-errors.ts', () => ({
  kernelErrorMessage: (code: string) => code,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  const navigate = async (to: { to: string; params?: Record<string, string>; replace?: boolean }) => {
    testState.navigations.push(to);
    testState.onNavigate?.();
  };
  return {
    useParams: () => ({ provider: testState.provider }),
    useNavigate: () => navigate,
    Link: ({ children, to, params, className, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; className?: string; [k: string]: unknown }) => {
      const href = params?.slug ? to.replace('$slug', params.slug) : to;
      return h('a', { href, className, ...rest }, children);
    },
  };
});

// The dialog is drawn in place (no portal), so its content is found in the mounted tree; Base UI's own behavior is not under test here.
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h(tag, typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null, children);
  return {
    Dialog: ({ open, children, ...rest }: { open?: boolean; children?: ReactNode } & Record<string, unknown>) => {
      testState.dialog = rest as typeof testState.dialog;
      return open ? h('div', null, children) : null;
    },
    DialogContent: wrap('div'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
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
const { SocialOAuthResultDialog } = await import('../src/components/social-oauth-result.tsx');

// The callback page until it navigates, then the dialog of the screen it went to, as the router would show them.
function Flow() {
  const count = useSyncExternalStore(
    (listener) => {
      testState.onNavigate = listener;
      return () => {
        testState.onNavigate = null;
      };
    },
    () => testState.navigations.length,
  );
  const last = count > 0 ? testState.navigations[count - 1] : undefined;
  if (!last) return <OAuthCallbackPage />;
  return <SocialOAuthResultDialog slug={last.params?.slug ?? ''} surface={last.to === '/$slug/ads' ? 'ads' : 'channels'} />;
}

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
    testState.avatarCalls = [];
    testState.selectGate = null;
    testState.dialog = null;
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
    testState.navigations = [];
    rememberOAuthAttempt(stateValue, 'hoa-mai', options);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
            <Flow />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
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
    // The callback address is replaced by the Channels screen, with nothing of the result in the address.
    expect(testState.navigations).toEqual([{ to: '/$slug/social/channels', params: { slug: 'hoa-mai' }, replace: true }]);
    expect(container.querySelector('[data-testid="oauth-result-dialog"]')).not.toBeNull();
    expect(testState.dialog?.disablePointerDismissal).toBe(true);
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
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-result-close"]')!);
    });
    expect(container.querySelector('[data-testid="oauth-result-dialog"]')).toBeNull();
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
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStep);
    expect(step!.textContent).toContain(viMessages.social.guidedMetaAdsTitle);
    const connectBtn = container.querySelector('[data-testid="guided-meta-ads-connect"]')!;
    const skipButton = container.querySelector('[data-testid="guided-meta-ads-skip"]')!;
    expect(connectBtn.className).toContain('min-h-11');
    expect(connectBtn.textContent).toBe(viMessages.social.guidedMetaAdsAction);
    expect(skipButton.className).toContain('min-h-11');
    expect(skipButton.textContent).toBe(viMessages.social.guidedMetaAdsSkip);
    // The Close button is omitted while the guided step offers Skip.
    expect(container.querySelector('[data-testid="oauth-result-close"]')).toBeNull();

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

    // Standalone Ads picker opens over the Ads screen, has no guided step pill, and Cancel closes the dialog.
    expect(testState.navigations.map((n) => n.to)).toEqual(['/$slug/ads']);
    expect(container.querySelector('[data-testid="oauth-picker-step-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="oauth-picker-cancel"]')?.textContent).toBe(viMessages.common.cancel);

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

  it('suppresses the Close button while guided Meta Ads eligibility is loading (#10142)', async () => {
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
    // While eligibility is pending, neither the guided card nor the Close button flashes.
    expect(container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    expect(container.querySelector('[data-testid="oauth-result-close"]')).toBeNull();

    await act(async () => {
      releaseEligible();
      await flushAsync();
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="guided-meta-ads-step"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStep);
    await domHarness.teardownScopedDom();

    // When eligibility resolves to false, the Close button renders cleanly after loading.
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
    expect(memberMount.container.querySelector('[data-testid="oauth-result-close"]')).toBeNull();

    await act(async () => {
      releaseIneligible();
      await flushAsync();
      await flushAsync();
    });
    expect(memberMount.container.querySelector('[data-testid="guided-meta-ads-step"]')).toBeNull();
    expect(memberMount.container.querySelector('[data-testid="oauth-result-close"]')).not.toBeNull();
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
    expect(pickerStepBadge?.textContent).toBe(viMessages.social.guidedMetaAdsStep);
    // Card header does not render a duplicate Step 2/2 badge while the picker is open.
    expect(container.querySelector('[data-testid="guided-meta-ads-step-badge"]')).toBeNull();

    const skipButton = container.querySelector('[data-testid="oauth-picker-cancel"]')!;
    expect(skipButton.textContent).toBe(viMessages.social.guidedMetaAdsSkip);
    expect(skipButton.className).toContain('min-h-11');
    await act(async () => {
      clickNode(skipButton);
    });
    expect(testState.navigations.at(-1)).toEqual({ to: '/$slug/social/channels', params: { slug: 'hoa-mai' } });

    // English SSR check for guided picker props.
    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SocialOAuthPicker
          provider="meta_ads"
          candidates={[{ externalAccountId: 'act_101', displayName: 'Main Ad Account', alreadyConnected: false, hasPaymentMethod: true }]}
          slug="hoa-mai"
          pending={false}
          error={null}
          stepLabel={enMessages.social.guidedMetaAdsStep}
          skipLabel={enMessages.social.guidedMetaAdsSkip}
          cancelTo="/$slug/social/channels"
          onSubmit={() => undefined}
        />
      </IntlProvider>,
    );
    expect(enHtml).toContain(enMessages.social.guidedMetaAdsStep);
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
    expect(noAccVi.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStep);
    const softNoAcc = noAccVi.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')!;
    expect(softNoAcc).not.toBeNull();
    expect(softNoAcc.getAttribute('role')).toBe('status');
    expect(softNoAcc.textContent).toContain(viMessages.social.guidedMetaAdsNoAccountsTitle);
    expect(softNoAcc.textContent).toContain(viMessages.social.guidedMetaAdsNoAccountsBody);
    expect(noAccVi.container.querySelector('[role="alert"]')).toBeNull();
    const backChannelsBtn = noAccVi.container.querySelector('[data-testid="guided-meta-ads-back-channels"]')!;
    const goAdsButton = noAccVi.container.querySelector('[data-testid="guided-meta-ads-go-ads"]')!;
    expect(backChannelsBtn.getAttribute('href')).toBe('/hoa-mai/social/channels');
    expect(backChannelsBtn.className).toContain('min-h-11');
    // The Ads screen is already behind the dialog, so going there closes it.
    expect(testState.navigations.map((n) => n.to)).toEqual(['/$slug/ads']);
    expect(goAdsButton.className).toContain('min-h-11');
    await act(async () => {
      clickNode(goAdsButton);
    });
    expect(noAccVi.container.querySelector('[data-testid="oauth-result-dialog"]')).toBeNull();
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
    expect(noAccEn.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(enMessages.social.guidedMetaAdsStep);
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
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-step-badge"]')?.textContent).toBe(viMessages.social.guidedMetaAdsStep);
    const softCancel = cancelGuided.container.querySelector('[data-testid="guided-meta-ads-soft-state"]')!;
    expect(softCancel).not.toBeNull();
    expect(softCancel.getAttribute('role')).toBe('status');
    expect(softCancel.textContent).toContain(viMessages.social.guidedMetaAdsCancelledTitle);
    expect(softCancel.textContent).toContain(viMessages.social.guidedMetaAdsCancelledBody);
    expect(cancelGuided.container.textContent).not.toContain(viMessages.social.oauthCancelled);
    expect(cancelGuided.container.querySelector('[role="alert"]')).toBeNull();
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-back-channels"]')?.getAttribute('href')).toBe('/hoa-mai/social/channels');
    expect(cancelGuided.container.querySelector('[data-testid="guided-meta-ads-go-ads"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // Standalone Ads OAuth + CHANNEL_NO_ACCOUNTS remains an ErrorText alert over /hoa-mai/ads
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
    expect(testState.navigations.map((n) => n.to)).toEqual(['/$slug/ads']);
    expect(standaloneErr.container.querySelector('[data-testid="oauth-result-close"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // Standalone Ads OAuth + access_denied remains standard oauthCancelled notice over /hoa-mai/ads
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
    expect(testState.navigations.map((n) => n.to)).toEqual(['/$slug/ads']);
    expect(standaloneCancel.container.querySelector('[data-testid="oauth-result-close"]')).not.toBeNull();
  });

  it('renders structured VI and EN callback diagnostics with direct vs hub hints and never leaks raw descriptions (#13206)', async () => {
    const rawLeak = 'sentinel_val=DO_NOT_LEAK_999&host=internal.private.local';
    // Vietnamese over /hoa-mai/ads dialog for redirect_uri_mismatch
    testState.qc.clear();
    testState.provider = 'meta_ads';
    testState.finishError = null;
    testState.finishCalls = [];
    const stVi = 'U'.repeat(43);
    const viView = await mountCallback(
      `https://app.ludy.test/channels/oauth/meta_ads/callback?error=redirect_uri_mismatch&error_code=191&error_description=${encodeURIComponent(`URL Blocked ${rawLeak}`)}&state=${stVi}`,
      stVi,
      'vi',
    );
    expect(testState.finishCalls).toEqual([]);
    expect(testState.navigations.map((n) => n.to)).toEqual(['/$slug/ads']);
    const viCard = viView.container.querySelector('[data-testid="oauth-callback-error"]')!;
    expect(viCard).not.toBeNull();
    expect(viCard.getAttribute('role')).toBe('alert');
    expect(viCard.getAttribute('data-error-category')).toBe('redirect_uri_mismatch');
    expect(viCard.textContent).toContain(viMessages.social.oauthError.category.redirect_uri_mismatch.title);
    expect(viCard.querySelector('[data-testid="oauth-callback-error-code"]')?.textContent).toBe('redirect_uri_mismatch (191)');
    expect(viCard.textContent).toContain('/channels/oauth/meta_ads/callback');
    expect(viCard.textContent).toContain('/oauth/meta-ads/callback');
    expect(viCard.textContent).not.toContain('DO_NOT_LEAK_999');
    expect(viCard.textContent).not.toContain('internal.private.local');
    expect(viView.container.textContent).not.toContain(viMessages.social.oauthCancelled);
    await domHarness.teardownScopedDom();

    // English inline fallback on OAuthCallbackPage when org state is unknown
    testState.qc.clear();
    testState.provider = 'metawrite_ads';
    testState.finishError = null;
    testState.finishCalls = [];
    const enView = await mountCallback(
      `https://app.ludy.test/channels/oauth/metawrite_ads/callback?error=invalid_request&error_code=1349174&error_description=${encodeURIComponent(`App not active ${rawLeak}`)}&state=${'V'.repeat(43)}`,
      'W'.repeat(43),
      'en',
    );
    expect(testState.navigations).toEqual([]);
    const enCard = enView.container.querySelector('[data-testid="oauth-callback-error"]')!;
    expect(enCard).not.toBeNull();
    expect(enCard.getAttribute('role')).toBe('alert');
    expect(enCard.getAttribute('data-error-category')).toBe('app_configuration');
    expect(enCard.textContent).toContain(enMessages.social.oauthError.category.app_configuration.title);
    expect(enCard.querySelector('[data-testid="oauth-callback-error-code"]')?.textContent).toBe('invalid_request (1349174)');
    expect(enCard.textContent).toContain('/channels/oauth/metawrite_ads/callback');
    expect(enCard.textContent).toContain('/oauth/metawrite-ads/callback');
    expect(enCard.textContent).not.toContain('DO_NOT_LEAK_999');
    expect(enView.container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual(['/']);
  });

  it('reads the step after a connected Facebook Page as step 2 of 2 in both languages (#12694)', () => {
    expect(viMessages.social.guidedMetaAdsStep).toBe('Bước 2/2');
    expect(enMessages.social.guidedMetaAdsStep).toBe('Step 2 of 2');
  });

  it('shows the branded loading card while the code is exchanged, and stays on it with a way back when the org is unknown (#12694)', async () => {
    const loading = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <OAuthCallbackPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(loading).toContain('data-testid="oauth-callback-loading"');
    expect(loading).toContain('fill-brand');
    expect(loading).toContain('min-h-dvh');
    expect(loading).toContain('w-full');
    expect(loading).toContain('mx-auto');

    // The state in the address is not the one this browser remembers, and server recovery finds nothing.
    testState.resolveCalls = [];
    testState.resolveResponse = { orgSlug: null };
    testState.resolveError = null;
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=x&state=${'Q'.repeat(43)}`, 'R'.repeat(43), 'vi');
    expect(testState.resolveCalls).toEqual([{ provider: 'facebook_page', state: 'Q'.repeat(43) }]);
    expect(testState.finishCalls).toEqual([]);
    expect(testState.navigations).toEqual([]);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(viMessages.social.oauthLost);
    expect(container.querySelectorAll('a').map((a) => a.getAttribute('href'))).toEqual(['/']);
  });

  it('recovers orgSlug via authenticated orgless RPC when sessionStorage is missing (cross-tab fallback, #13286)', async () => {
    testState.qc.clear();
    testState.provider = 'meta_ads';
    testState.resolveCalls = [];
    testState.resolveResponse = { orgSlug: 'hoa-mai' };
    testState.resolveError = null;
    testState.finishCalls = [];
    testState.finishError = null;
    testState.finishResponse = {
      status: 'connected',
      connections: [{ connectionId: 'ad-1', displayName: 'TK Quảng cáo Hoa Mai', reconnected: false }],
      failed: [],
      skipped: 0,
    };
    const crossTabState = 'X'.repeat(43);
    // Remember a DIFFERENT state so sessionStorage misses for crossTabState (simulating callback opened in another tab).
    await mountCallback(
      `https://app.ludy.so/channels/oauth/meta_ads/callback?code=cross-tab-code&state=${crossTabState}`,
      'Y'.repeat(43),
      'vi',
    );
    await act(async () => {
      await flushAsync();
      await flushAsync();
    });
    expect(testState.resolveCalls).toEqual([{ provider: 'meta_ads', state: crossTabState }]);
    expect(testState.finishCalls).toEqual([{ provider: 'meta_ads', state: crossTabState, code: 'cross-tab-code' }]);
    expect(testState.currentOrgs).toContain('hoa-mai');
    expect(testState.navigations).toEqual([{ to: '/$slug/ads', params: { slug: 'hoa-mai' }, replace: true }]);
    // Reset mock state for subsequent tests.
    testState.resolveResponse = { orgSlug: null };
  });

  it('shows initials at once, loads pictures from the selection avatar route only for accounts that have one, and falls back on a failure (#12694)', async () => {
    const selectionId = '99999999-9999-4999-8999-999999999991';
    testState.finishResponse = {
      status: 'select',
      selectionId,
      expiresAt: '2026-12-25T10:10:00.000Z',
      candidates: [
        { externalAccountId: '111', displayName: 'Hoa Mai', alreadyConnected: false, hasAvatar: true },
        { externalAccountId: '222', displayName: 'Trà Sữa', alreadyConnected: false },
        { externalAccountId: '333', displayName: 'Bánh Mì', alreadyConnected: false, hasAvatar: true },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };
    const st = 'S'.repeat(43);
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=pics&state=${st}`, st, 'vi');
    await act(async () => {
      await flushAsync();
      await flushAsync();
    });
    expect(testState.avatarCalls).toEqual([
      ['hoa-mai', selectionId, '111'],
      ['hoa-mai', selectionId, '333'],
    ]);
    const row = (id: string) => container.querySelector(`[data-testid="oauth-picker-row-${id}"]`)!;
    for (const id of ['111', '222', '333']) {
      expect(row(id).querySelector('[data-slot="channel-avatar"]')?.getAttribute('aria-hidden')).toBe('true');
    }
    const picture = row('111').querySelector('img');
    expect(picture?.getAttribute('src')).toMatch(/^blob:/);
    expect(row('222').querySelector('img')).toBeNull();
    expect(row('333').querySelector('img')).toBeNull();
  });

  it('does not close while the chosen accounts are being connected (#12694)', async () => {
    testState.finishResponse = {
      status: 'select',
      selectionId: '99999999-9999-4999-8999-999999999992',
      expiresAt: '2026-12-25T10:10:00.000Z',
      candidates: [
        { externalAccountId: '111', displayName: 'Hoa Mai', alreadyConnected: false },
        { externalAccountId: '222', displayName: 'Trà Sữa', alreadyConnected: false },
      ],
      connections: [],
      failed: [],
      skipped: 0,
    };
    testState.selectResponse = { connections: [{ connectionId: '1', displayName: 'Hoa Mai', reconnected: false }], failed: [], skipped: 0 };
    let release!: () => void;
    testState.selectGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const st = 'T'.repeat(43);
    const { container } = await mountCallback(`https://app.ludy.test/channels/oauth/facebook_page/callback?code=busy&state=${st}`, st, 'vi');
    await act(async () => {
      toggleRowCheckbox(container.querySelector('[data-testid="oauth-picker-row-111"]')!, true);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="oauth-picker-submit"]')!);
      await flushAsync();
    });
    const cancel = vi.fn();
    await act(async () => {
      testState.dialog?.onOpenChange?.(false, { cancel });
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="oauth-result-dialog"]')).not.toBeNull();

    await act(async () => {
      release();
      await flushAsync();
      await flushAsync();
    });
    expect(container.textContent).toContain('Đã kết nối: Hoa Mai');
    await act(async () => {
      testState.dialog?.onOpenChange?.(false, { cancel });
    });
    expect(container.querySelector('[data-testid="oauth-result-dialog"]')).toBeNull();
  });
});

describe('the OAuth result handed to the next screen (#12694)', () => {
  const value: OAuthHandoff = { slug: 'hoa-mai', surface: 'channels', provider: 'facebook_page', outcome: { kind: 'cancelled' } };

  afterEach(() => {
    clearOAuthHandoff(value);
    vi.useRealTimers();
  });

  it('is read only by the org and screen it is for, until that screen clears it', () => {
    putOAuthHandoff(value);
    expect(peekOAuthHandoff('other-org', 'channels')).toBeNull();
    expect(peekOAuthHandoff('hoa-mai', 'ads')).toBeNull();
    expect(peekOAuthHandoff('hoa-mai', 'channels')).toBe(value);
    clearOAuthHandoff({ ...value });
    expect(peekOAuthHandoff('hoa-mai', 'channels')).toBe(value);
    clearOAuthHandoff(value);
    expect(peekOAuthHandoff('hoa-mai', 'channels')).toBeNull();
  });

  it('is dropped when no screen picked it up in time', () => {
    vi.useFakeTimers();
    putOAuthHandoff(value);
    vi.advanceTimersByTime(OAUTH_HANDOFF_MAX_AGE_MS + 1);
    expect(peekOAuthHandoff('hoa-mai', 'channels')).toBeNull();
  });
});
