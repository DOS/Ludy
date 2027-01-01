// SPDX-License-Identifier: AGPL-3.0-only
// Regression & authorization tests for the WeCom compact 4-column "Ứng dụng" launcher (#13777, #13388):
// - Compact launcher grid renders only active apps (no pinned strip, no redundant Open AI coworkers button).
// - Role-based authorization inside the Manage slide-over drawer: owners/admins see org module switches,
//   multi-module sub-switches, disabled org modules, and Setup links; members/viewers NEVER see org-level
//   switches, disabled apps, or admin Setup links (they only see personal rail pin toggles and Reset).
// - Fail-closed org tenancy: when org.data.slug mismatches URL slug, Manage drawer & rail customization stay hidden.
// - Search (Vietnamese diacritic-insensitive + English), category filtering, tile pin toggle, and disable confirm dialog.
// - VI/EN i18n parity and zero em dashes in appsHubPage strings.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { AppRailPinProvider } from '../src/lib/app-rail-pins-context.tsx';
import { readAppRailHidden, resetAppRailB1Preset, resetAppRailHidden, resetAppRailOrder, setAppRailHidden } from '../src/lib/app-rail-prefs.ts';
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
          return (opts?: object) => ({
            ...opts,
            mutationFn: async (vars: unknown) => {
              await state.setAppMutate(vars);
              return {};
            },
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

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const SheetContext = createContext<{ open: boolean; onOpenChange?: ((open: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Sheet: ({
      open = false,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) => h(SheetContext.Provider, { value: { open, onOpenChange } }, children),
    SheetContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(SheetContext);
      if (!ctx.open) return null;
      return h(
        'div',
        { role: 'dialog', ...rest },
        children,
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'apps-hub-manage-close',
            'aria-label': closeLabel,
            onClick: () => ctx.onOpenChange?.(false),
          },
          closeLabel,
        ),
      );
    },
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
  };
});

vi.mock('@ludy/ui/components/tooltip', () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    render ? <>{render}</> : <>{children}</>,
  TooltipContent: ({ children }: { children?: ReactNode }) => (
    <div data-testid="tooltip-content">{children}</div>
  ),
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

describe('AppsPage (WeCom compact 4-column launcher + Manage drawer, #13777)', () => {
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

  it('renders clean compact launcher tiles with no pinned strip, no AI coworkers button, and keeps org switches out of cards', () => {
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

    expect(ownerHtml).toContain('data-testid="apps-hub-grid"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-finance"');
    expect(ownerHtml).toContain('data-testid="apps-hub-open-finance"');
    expect(ownerHtml).toContain('data-testid="apps-hub-pin-finance"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-work"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-notes"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-meetings"');
    expect(ownerHtml).toContain('data-testid="apps-hub-card-calendar"');
    expect(ownerHtml).toContain('data-testid="apps-hub-manage-trigger"');
    expect(ownerHtml).toContain('pb-24');
    // Removed clutter from Option A WeCom redesign:
    expect(ownerHtml).not.toContain('data-testid="apps-hub-pinned-strip"');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-open-agents"');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-card-ai"');
    // Disabled org app (HR), org toggles, and Setup links stay inside the Manage drawer (closed on initial load).
    expect(ownerHtml).not.toContain('data-testid="apps-hub-card-hr"');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-org-toggle-');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-submodules-');
    expect(ownerHtml).not.toContain('data-testid="apps-hub-setup-');
    // Zero nested interactive buttons inside anchor tags.
    expect(ownerHtml).not.toMatch(/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*<button\b/i);
  });

  it('fails closed when org.data.slug mismatches URL slug or member sees stale canChange=true cache', async () => {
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

    expect(mismatchHtml).not.toContain('data-testid="apps-hub-manage-trigger"');
    expect(mismatchHtml).not.toContain('data-testid="apps-hub-org-toggle-');
    expect(mismatchHtml).not.toContain('data-testid="apps-hub-setup-');
    expect(mismatchHtml).not.toContain('data-testid="apps-hub-pin-');

    // Defense-in-depth cache race: org.get settled as member on Org B while org.apps still holds stale canChange=true.
    seedQueries({ slug: 'acme', orgSlug: 'acme', role: 'member', canChange: true });
    const body = domHarness.installScopedDom();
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

    const manageBtn = body.querySelector('[data-testid="apps-hub-manage-trigger"]')!;
    await act(async () => {
      manageBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="apps-hub-manage-drawer"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-manage-pin-row-finance"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-org-toggle-finance"]')).toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-setup-finance"]')).toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-manage-row-hr"]')).toBeNull();

    // While org.get is still pending (member in me.orgs but org.data missing), Reset stays hidden.
    await act(async () => {
      state.qc.removeQueries({ queryKey: ['org', 'get'] });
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
    expect(body.querySelector('[data-testid="apps-hub-reset-rail"]')).toBeNull();
  });

  it('supports search, category filtering, tile pin toggle, and Manage drawer org switches + confirm off + reset rail', async () => {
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

    // Category filter: Operations keeps Finance/eSign and hides CRM/Chat.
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

    // Unpin Finance via tile pin button -> persists in ludy-app-rail-hidden:acme.
    const pinBtn = body.querySelector('[data-testid="apps-hub-pin-finance"]')!;
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true');
    await act(async () => {
      pinBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['finance']));
    expect(pinBtn.getAttribute('aria-pressed')).toBe('false');

    // Open Manage slide-over drawer -> shows disabled HR, sub-modules, Setup links, and org switches.
    const manageBtn = body.querySelector('[data-testid="apps-hub-manage-trigger"]')!;
    await act(async () => {
      manageBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(body.querySelector('[data-testid="apps-hub-manage-drawer"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-manage-row-hr"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-status-hr"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-org-toggle-hr"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-submodules-work"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-org-toggle-projects"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-submodules-marketing"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="apps-hub-setup-finance"]')?.getAttribute('href')).toBe('/acme/settings/accounting');
    expect(body.querySelector('[data-testid="apps-hub-setup-crm"]')?.getAttribute('href')).toBe('/acme/settings/sales');

    // Turn off Finance via org switch inside Manage drawer -> opens ConfirmDialog first, mutates on confirm.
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

    // Reset rail prefs restores Model B1 default (Finance pinned, other Business Suites unpinned) and disables button.
    const resetBtn = body.querySelector('[data-testid="apps-hub-reset-rail"]')!;
    await act(async () => {
      resetBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(
      JSON.stringify(['crm', 'marketing', 'hr', 'sign', 'analytics']),
    );
    expect(pinBtn.getAttribute('aria-pressed')).toBe('true');
    expect(body.querySelector('[data-testid="apps-hub-reset-rail"]')?.hasAttribute('disabled')).toBe(true);

    // Customizing again (pinning CRM) re-enables the Reset button immediately.
    await act(async () => {
      setAppRailHidden('acme', ['marketing', 'hr', 'sign', 'analytics']);
    });
    expect(body.querySelector('[data-testid="apps-hub-reset-rail"]')?.hasAttribute('disabled')).toBe(false);
  });

  it('pins an app onto the rail when its switch turns it on, and not for a sub-module or a refused change (#13914)', async () => {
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
    seedQueries({
      role: 'owner',
      canChange: true,
      orgApps: ALL_ORG_APPS.map((row) => (row.id === 'sign' ? { ...row, enabled: false, effective: false } : row)),
    });
    const preset = ['crm', 'marketing', 'hr', 'sign', 'analytics'] as const;
    setAppRailHidden('acme', preset);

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
    const click = async (el: FakeDomNode | null | undefined) => {
      expect(el).toBeTruthy();
      await act(async () => {
        el!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        // The mutation and the list's refetch settle over several timer ticks.
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    const flip = (moduleId: string) =>
      click(body.querySelector(`[data-testid="apps-hub-org-toggle-${moduleId}"]`)?.querySelector('[role="switch"]'));

    await click(body.querySelector('[data-testid="apps-hub-manage-trigger"]'));
    // Opening the drawer changes nothing for an org that has not touched it.
    expect(readAppRailHidden('acme')).toEqual([...preset]);

    // A sub-module of Marketing, which already runs through social: the unpinned parent stays unpinned.
    await flip('ads');
    expect(state.setAppMutate).toHaveBeenLastCalledWith({ module: 'ads', enabled: true });
    expect(readAppRailHidden('acme')).toEqual([...preset]);

    // The server refuses: the app is still off, so it is not pinned.
    state.setAppMutate.mockRejectedValueOnce(new Error('refused'));
    await flip('sign');
    expect(state.setAppMutate).toHaveBeenLastCalledWith({ module: 'sign', enabled: true });
    expect(readAppRailHidden('acme')).toEqual([...preset]);

    // HR goes from off to on: pinned at once and announced.
    await flip('hr');
    expect(state.setAppMutate).toHaveBeenLastCalledWith({ module: 'hr', enabled: true });
    expect(readAppRailHidden('acme')).toEqual(['crm', 'marketing', 'sign', 'analytics']);
    expect(body.querySelector('[data-testid="apps-hub-announcement"]')?.textContent).not.toBe('');

    // The shell learns HR runs, the user unpins it, and turning another app on does not bring it back.
    await act(async () => {
      setOrgModules([...state.modules, 'hr']);
    });
    await click(body.querySelector('[data-testid="apps-hub-pin-hr"]'));
    expect(readAppRailHidden('acme')).toContain('hr');
    await flip('sign');
    expect(readAppRailHidden('acme')).toContain('hr');
    expect(readAppRailHidden('acme')).not.toContain('sign');
  });

  it('pins Analytics when turned on and pins into the org active when the switch was flipped during a mid-flight org switch (#13923)', async () => {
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
    const analyticsOffApps = ALL_ORG_APPS.map((row) =>
      row.id === 'analytics' ? { ...row, enabled: false, effective: false } : row,
    );
    const preset = ['crm', 'marketing', 'hr', 'sign', 'analytics'] as const;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderPage = async () => {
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
    };
    const click = async (el: FakeDomNode | null | undefined) => {
      expect(el).toBeTruthy();
      await act(async () => {
        el!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };

    try {
      // Case 1: turning Analytics from off to on pins it immediately and announces it.
      seedQueries({
        slug: 'acme',
        role: 'owner',
        canChange: true,
        activeModules: ['kernel', 'finance', 'crm', 'social', 'sign', 'notes', 'projects', 'meetings', 'messenger'],
        orgApps: analyticsOffApps,
      });
      setAppRailHidden('acme', preset);
      await renderPage();
      await click(body.querySelector('[data-testid="apps-hub-manage-trigger"]'));
      await click(body.querySelector('[data-testid="apps-hub-org-toggle-analytics"]')?.querySelector('[role="switch"]'));
      expect(state.setAppMutate).toHaveBeenLastCalledWith({ module: 'analytics', enabled: true });
      expect(readAppRailHidden('acme')).toEqual(['crm', 'marketing', 'hr', 'sign']);
      expect(body.querySelector('[data-testid="apps-hub-announcement"]')?.textContent).not.toBe('');

      // Case 2: switching orgs while Analytics enable is in flight pins into the original org only, with no announcement in the new org.
      let resolveFlight!: () => void;
      state.setAppMutate.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFlight = resolve;
          }),
      );
      setAppRailHidden('acme', preset);
      setAppRailHidden('beta', preset);
      await act(async () => {
        body.querySelector('[data-testid="apps-hub-org-toggle-analytics"]')?.querySelector('[role="switch"]')?.dispatchEvent({
          type: 'click',
          bubbles: true,
          cancelable: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.setAppMutate).toHaveBeenCalledTimes(2);
      expect(readAppRailHidden('acme')).toEqual([...preset]);

      // Switch to org "beta" before the mutation resolves (do not call qc.clear(), which drops the mutation cache).
      state.slug = 'beta';
      state.qc.setQueryData(['me', 'get'], {
        userId: 'u1',
        email: 'owner@example.com',
        orgs: [
          { orgId: 'org-1', slug: 'acme', name: 'Acme' },
          { orgId: 'org-2', slug: 'beta', name: 'Beta' },
        ],
      });
      state.qc.setQueryData(['org', 'get'], {
        orgId: 'org-2',
        slug: 'beta',
        name: 'Beta',
        role: 'owner',
      });
      state.qc.setQueryData(['org', 'apps'], {
        apps: analyticsOffApps,
        canChange: true,
      });
      await renderPage();

      await act(async () => {
        resolveFlight();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(readAppRailHidden('acme')).toEqual(['crm', 'marketing', 'hr', 'sign']);
      expect(readAppRailHidden('beta')).toEqual([...preset]);
      expect(body.querySelector('[data-testid="apps-hub-announcement"]')?.textContent).toBe('');
    } finally {
      state.slug = 'acme';
      resetAppRailOrder('beta');
      resetAppRailHidden('beta');
      resetAppRailB1Preset('beta');
    }
  });

  it('exposes Mail and Calendar as standalone app tiles (no duplicate quick-pin pills) (#13691)', () => {
    const togglePin = vi.fn();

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
    expect(resolveAppSetupTarget('marketing', ['kernel', 'ads'])).toBeNull();
    expect(resolveAppSetupTarget('hr', ['kernel', 'hr'])).toEqual({ to: '/$slug/hr/employees', search: { tab: 'settings' } });
    expect(resolveAppSetupTarget('sign', ['kernel', 'sign'])).toEqual({ to: '/$slug/sign/settings' });
    expect(resolveAppSetupTarget('meetings', ['kernel', 'meetings'])).toEqual({ to: '/$slug/meetings', search: { settings: 1 } });
    expect(resolveAppSetupTarget('work', ['kernel', 'projects'])).toBeNull();
    expect(resolveAppSetupTarget('notes', ['kernel', 'notes'])).toBeNull();
    expect(resolveAppSetupTarget('calendar', ['kernel'])).toBeNull();
    expect(resolveAppSetupTarget('mail', ['kernel', 'mail'])).toBeNull();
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
