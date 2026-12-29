// SPDX-License-Identifier: AGPL-3.0-only
// Regression & authorization tests for the full-page "Ứng dụng" catalog inside the unified "Ứng dụng & AI" Hub (#13388):
// - Role-based authorization: owners/admins see inline Add/Remove org module switches, disabled org modules, and Setup links;
//   non-admin members/viewers NEVER see org-level add/remove switches, disabled apps, or admin Setup links.
// - Fail-closed org tenancy: when org.data.slug mismatches URL slug, org switches & rail customization stay hidden.
// - Search (Vietnamese diacritic-insensitive + English), category filtering, pinned rail strip, and disable confirmation dialog.
// - VI/EN i18n parity and zero em dashes in appsHubPage & coworker card strings.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { AppRailPinProvider } from '../src/lib/app-rail-pins-context.tsx';
import { resetAppRailB1Preset, resetAppRailHidden, resetAppRailOrder, setAppRailHidden } from '../src/lib/app-rail-prefs.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme',
  modules: ['kernel', 'finance', 'crm', 'social', 'hr', 'sign', 'notes', 'projects', 'meetings', 'messenger', 'analytics'] as string[],
  setAppMutate: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        if (prop === 'mutationOptions') {
          return (opts?: { onSettled?: () => void }) => ({
            mutationFn: async (vars: unknown) => {
              state.setAppMutate(vars);
              return {};
            },
            onSettled: opts?.onSettled,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mcpEnabled: true }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: state.slug }),
  useNavigate: () => state.navigate,
  Link: ({
    to,
    params,
    search,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    [k: string]: unknown;
  }) => {
    const query = search ? `?${new URLSearchParams(search).toString()}` : '';
    const fragment = hash ? `#${hash}` : '';
    return (
      <a href={`${to.replace('$slug', params?.slug ?? '')}${query}${fragment}`} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    open,
    title,
    description,
    confirm,
    cancel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: string;
    description: string;
    confirm: string;
    cancel: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="alertdialog" data-testid="apps-hub-confirm-dialog">
        <h2>{title}</h2>
        <p>{description}</p>
        <button type="button" data-testid="apps-hub-confirm-ok" onClick={onConfirm}>
          {confirm}
        </button>
        <button type="button" data-testid="apps-hub-confirm-cancel" onClick={() => onOpenChange(false)}>
          {cancel}
        </button>
      </div>
    ) : null,
}));

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AppsPage, resolveAppSetupTarget } = await import('../src/routes/apps.tsx');

const ALL_ORG_APPS = [
  { id: 'messenger', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'notes', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'projects', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'meetings', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'finance', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'crm', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'social', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'ads', deployment: true, entitled: true, enabled: false, effective: false },
  { id: 'email', deployment: true, entitled: false, enabled: false, effective: false },
  { id: 'hr', deployment: true, entitled: true, enabled: false, effective: false },
  { id: 'sign', deployment: true, entitled: true, enabled: true, effective: true },
  { id: 'analytics', deployment: true, entitled: true, enabled: true, effective: true },
];

function seedQueries(opts: {
  slug?: string;
  orgSlug?: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  canChange: boolean;
  activeModules?: string[];
  orgApps?: typeof ALL_ORG_APPS;
}) {
  const activeSlug = opts.slug ?? 'acme';
  const resolvedOrgSlug = opts.orgSlug ?? activeSlug;
  state.slug = activeSlug;
  const mods = opts.activeModules ?? ['kernel', 'finance', 'crm', 'social', 'sign', 'notes', 'projects', 'meetings', 'messenger', 'analytics'];
  state.modules = mods;
  setOrgModules(mods);
  state.qc.clear();
  state.qc.setQueryData(['me', 'get'], {
    userId: 'u1',
    email: 'owner@example.com',
    orgs: [{ orgId: 'org-1', slug: activeSlug, name: 'Acme' }],
  });
  state.qc.setQueryData(['org', 'get'], {
    orgId: 'org-1',
    slug: resolvedOrgSlug,
    name: 'Acme',
    role: opts.role,
  });
  state.qc.setQueryData(['org', 'apps'], {
    apps: opts.orgApps ?? ALL_ORG_APPS,
    canChange: opts.canChange,
  });
}

describe('AppsPage (full-page Ứng dụng catalog, #13388)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.setAppMutate.mockReset();
    state.navigate.mockReset();
    resetAppRailOrder('acme');
    resetAppRailHidden('acme');
    resetAppRailB1Preset('acme');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    vi.unstubAllGlobals();
  });

  it('shows inline Add/Remove switches, disabled org apps, and Setup links ONLY to owners/admins', () => {
    seedQueries({ role: 'owner', canChange: true });
    const ownerHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    // Owner sees active apps AND turned-off org apps (HR) so they can turn them back on.
    expect(ownerHtml).toContain('data-testid="apps-hub-card-finance"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-hr"');
    expect(ownerHtml).toContain('data-testid="apps-hub-status-hr"');
    expect(ownerHtml).toContain('data-testid="apps-hub-org-toggle-finance"');
    expect(ownerHtml).toContain('data-testid="apps-hub-org-toggle-hr"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-work"');
    expect(ownerHtml).toContain('data-testid="apps-hub-submodules-work"');
    expect(ownerHtml).toContain('data-testid="apps-hub-org-toggle-projects"');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-status-work"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-notes"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-meetings"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-calendar"');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-submodules-teamwork"');
    expect(ownerHtml).toContain('data-testid="apps-hub-submodules-marketing"');
    expect(ownerHtml).toContain('data-testid="apps-hub-setup-finance"');
    expect(ownerHtml).toContain('href="/acme/settings/accounting"');
    expect(ownerHtml).toContain('data-testid="apps-hub-setup-crm"');
    expect(ownerHtml).toContain('href="/acme/settings/sales"');
    expect(ownerHtml).toContain('data-testid="apps-hub-pinned-strip"');
    expect(ownerHtml).toContain('data-testid="apps-hub-open-agents"');
    // Does not render a redundant card for `ai` itself.
    expect(ownerHtml).not.toContain('data-testid="apps-hub-card-ai"');

    // Member sees ONLY active apps + Open + Pin controls; ZERO org switches, disabled org apps, or admin Setup links.
    seedQueries({ role: 'member', canChange: false });
    const memberHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(memberHtml).toContain('data-testid="apps-hub-card-finance"');
    expect(memberHtml).toContain('data-testid="apps-hub-open-finance"');
    expect(memberHtml).toContain('data-testid="apps-hub-pin-finance"');
    expect(memberHtml).not.toContain('data-testid="apps-hub-card-hr"');
    expect(memberHtml).not.toContain('data-testid="apps-hub-org-toggle-');
    expect(memberHtml).not.toContain('data-testid="apps-hub-submodules-');
    expect(memberHtml).not.toContain('data-testid="apps-hub-setup-');
  });

  it('fails closed when org.data.slug mismatches URL slug or member sees stale canChange=true cache', () => {
    seedQueries({ slug: 'other-org', orgSlug: 'acme', role: 'owner', canChange: true });
    const mismatchHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(mismatchHtml).not.toContain('data-testid="apps-hub-org-toggle-');
    expect(mismatchHtml).not.toContain('data-testid="apps-hub-setup-');
    expect(mismatchHtml).not.toContain('data-testid="apps-hub-pinned-strip"');

    // Defense-in-depth cache race: org.get settled as member on Org B while org.apps still holds stale canChange=true.
    seedQueries({ slug: 'acme', orgSlug: 'acme', role: 'member', canChange: true });
    const raceHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(raceHtml).not.toContain('data-testid="apps-hub-org-toggle-');
    expect(raceHtml).not.toContain('data-testid="apps-hub-setup-');
    expect(raceHtml).not.toContain('data-testid="apps-hub-card-hr"');

    // While org.get is still pending (member in me.orgs but org.data missing), Reset stays hidden so
    // clicking it can never wipe Model B1 defaults via a resetAppHidden() fallback (#13691).
    state.qc.removeQueries({ queryKey: ['org', 'get'] });
    const pendingHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(pendingHtml).not.toContain('data-testid="apps-hub-reset-rail"');
  });

  it('supports Vietnamese diacritic-insensitive search, category filtering, pin toggle, and org-module confirm off', async () => {
    seedQueries({ role: 'owner', canChange: true });
    const body = domHarness.installScopedDom();
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin: vi.fn() }}>
              <AppsPage />
            </AppRailPinProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Category filter: Operations keeps Finance/HR/eSign and hides CRM/Teamwork.
    const opsTab = body.querySelector('[data-testid="apps-hub-category-operations"]')!;
    await act(async () => {
      opsTab.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="apps-hub-card-finance"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-card-crm"]')).toBeNull();

    // Reset back to All, then search with unaccented Vietnamese "ke toan".
    const allTab = body.querySelector('[data-testid="apps-hub-category-all"]')!;
    await act(async () => {
      allTab.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const searchInput = body.querySelector('[data-testid="apps-hub-search"]')!;
    await act(async () => {
      if (searchInput.tagName === 'INPUT' && searchInput.type === '') searchInput.type = 'search';
      const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
      if (valueSetter) valueSetter.call(searchInput, 'ke toan');
      else searchInput.value = 'ke toan';
      searchInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="apps-hub-card-finance"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-card-messenger"]')).toBeNull();

    // Unpin Finance via card pin button -> persists in ludy-app-rail-hidden:acme and removes pinned chip.
    expect(body.querySelector('[data-testid="apps-hub-pinned-chip-finance"]')).not.toBeNull();
    const pinBtn = body.querySelector('[data-testid="apps-hub-pin-finance"]')!;
    await act(async () => {
      pinBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['finance']));
    expect(body.querySelector('[data-testid="apps-hub-pinned-chip-finance"]')).toBeNull();

    // Turn off Finance via inline org switch -> opens confirmation dialog first, then mutates on confirm.
    const financeSwitch = body
      .querySelector('[data-testid="apps-hub-org-toggle-finance"]')
      ?.querySelector('[role="switch"]');
    expect(financeSwitch).not.toBeNull();
    await act(async () => {
      financeSwitch!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="apps-hub-confirm-dialog"]')).not.toBeNull();
    expect(state.setAppMutate).not.toHaveBeenCalled();

    const confirmBtn = body.querySelector('[data-testid="apps-hub-confirm-ok"]')!;
    await act(async () => {
      confirmBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(state.setAppMutate).toHaveBeenCalledWith({ module: 'finance', enabled: false });
    expect(body.querySelector('[data-testid="apps-hub-confirm-dialog"]')).toBeNull();

    // Reset rail prefs restores Model B1 default (Finance pinned, other Business Suites unpinned).
    const resetBtn = body.querySelector('[data-testid="apps-hub-reset-rail"]')!;
    await act(async () => {
      resetBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(
      JSON.stringify(['crm', 'marketing', 'hr', 'sign', 'analytics']),
    );
    expect(body.querySelector('[data-testid="apps-hub-pinned-chip-finance"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-pinned-chip-crm"]')).toBeNull();
    // Already matching the Model B1 default preset hides the Reset button cleanly.
    expect(body.querySelector('[data-testid="apps-hub-reset-rail"]')).toBeNull();

    // Customizing again (pinning CRM) reveals the Reset button immediately.
    await act(async () => {
      setAppRailHidden('acme', ['marketing', 'hr', 'sign', 'analytics']);
    });
    expect(body.querySelector('[data-testid="apps-hub-reset-rail"]')).not.toBeNull();
  });

  it('exposes Mail and Calendar as standalone app cards (no duplicate quick-pin pills) (#13691)', async () => {
    const togglePin = vi.fn();

    // When mail module is NOT installed/enabled, no Mail card or duplicate quick-pin pill renders.
    seedQueries({ role: 'member', canChange: false });
    const withoutMailHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(withoutMailHtml).not.toContain('data-testid="apps-hub-quick-pin-mail"');
    expect(withoutMailHtml).not.toContain('data-testid="apps-hub-card-mail"');
    expect(withoutMailHtml).toContain('data-testid="apps-hub-card-calendar"');

    // When mail module IS enabled, Mail and Calendar render as standalone cards with normal app pin controls.
    const modsWithMail = ['kernel', 'finance', 'crm', 'social', 'sign', 'notes', 'projects', 'meetings', 'messenger', 'analytics', 'mail'];
    seedQueries({ role: 'member', canChange: false, activeModules: modsWithMail });
    const withMailHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <AppRailPinProvider value={{ pinnedPaths: new Set(), togglePin }}>
            <AppsPage />
          </AppRailPinProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(withMailHtml).not.toContain('data-testid="apps-hub-quick-pin-mail"');
    expect(withMailHtml).not.toContain('data-testid="apps-hub-quick-pin-calendar"');
    expect(withMailHtml).toContain('data-testid="apps-hub-card-mail"');
    expect(withMailHtml).toContain('data-testid="apps-hub-pin-mail"');
    expect(withMailHtml).toContain('data-testid="apps-hub-pin-calendar"');
  });

  it('maps each workspace app to its expected Setup route and maintains VI/EN i18n parity without em dashes', () => {
    expect(resolveAppSetupTarget('finance', ['kernel', 'finance'])).toEqual({ to: '/$slug/settings/accounting' });
    expect(resolveAppSetupTarget('crm', ['kernel', 'crm'])).toEqual({ to: '/$slug/settings/sales' });
    expect(resolveAppSetupTarget('marketing', ['kernel', 'social'])).toEqual({ to: '/$slug/social/channels' });
    expect(resolveAppSetupTarget('hr', ['kernel', 'hr'])).toEqual({ to: '/$slug/hr/employees', search: { tab: 'settings' } });
    expect(resolveAppSetupTarget('sign', ['kernel', 'sign'])).toEqual({ to: '/$slug/sign/settings' });
    expect(resolveAppSetupTarget('meetings', ['kernel', 'meetings'])).toEqual({ to: '/$slug/settings/security', hash: 'meeting-platforms' });
    expect(resolveAppSetupTarget('work', ['kernel', 'projects'])).toEqual({ to: '/$slug/settings/apps' });
    expect(resolveAppSetupTarget('notes', ['kernel', 'notes'])).toEqual({ to: '/$slug/settings/apps' });
    expect(resolveAppSetupTarget('calendar', ['kernel'])).toBeNull();
    expect(resolveAppSetupTarget('mail', ['kernel', 'mail'])).toEqual({ to: '/$slug/settings/apps' });
    expect(resolveAppSetupTarget('ai', ['kernel'])).toBeNull();

    expect(Object.keys(viMessages.appsHubPage).sort()).toEqual(Object.keys(en.appsHubPage).sort());
    for (const [lang, obj] of [['vi', viMessages.appsHubPage], ['en', en.appsHubPage]] as const) {
      for (const [k, v] of Object.entries(obj)) {
        expect(v.trim().length, `${lang}.appsHubPage.${k}`).toBeGreaterThan(0);
        expect(v, `${lang}.appsHubPage.${k} must not contain em dash`).not.toContain('\u2014');
      }
    }
    expect(viMessages.nav.apps.ai).toBe('Ứng dụng & AI');
    expect(en.nav.apps.ai).toBe('Apps & AI');
    expect(viMessages.nav.appsHub).toBe('Ứng dụng');
    expect(en.nav.appsHub).toBe('Apps');
  });
});
