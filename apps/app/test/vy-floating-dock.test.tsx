// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for the desktop Vy Floating Bottom Dock (#10345).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/kernel-contract';
import type { VyBackgroundRunStatus } from '../src/lib/vy-floating-dock.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/overview',
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: async () => 'test-access-token',
  getConfig: () => ({
    modules: ['kernel', 'finance', 'notes', 'projects', 'crm', 'social', 'ads', 'email', 'hr', 'sign'],
    supportUrl: 'mailto:support@example.com',
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
  serverOrigin: () => 'https://app.ludy.test',
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
  useLocation: () => ({ pathname: apiState.pathname }),
  useNavigate: () => () => Promise.resolve(),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({ closeLabel, children, ...rest }: { closeLabel: string; children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-content', 'data-close-label': closeLabel, ...rest }, children),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-header', ...rest }, children),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'sheet-title', ...rest }, children),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { ClientError, describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  apiState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => {
              const route = path.join('.');
              if (route === 'chart.get') return Promise.resolve({ agents: [] });
              if (route === 'chart.templates') return Promise.resolve([]);
              return Promise.reject(new Error(`Unexpected query ${route}`));
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: apiState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    ClientError,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  VY_DOCK_MINIMIZED_STORAGE_KEY,
  getVyDockSuggestions,
  isVyDockCompactPath,
  isVyDockHiddenPath,
  isVyDockSuppressed,
  readVyDockMinimized,
  suppressVyDock,
  useIsVyDockSuppressed,
  useSuppressVyDock,
  writeVyDockMinimized,
} = await import('../src/lib/vy-floating-dock.ts');
const { VyFloatingDock } = await import('../src/components/vy-floating-dock.tsx');
const { VyDrawer } = await import('../src/components/vy-drawer.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const METER_OK: AiMeter = { aiOn: true, percent: 20, state: 'ok', scope: 'org', resetAt: '2026-12-31T00:00:00Z' };
const ORG_1 = '00000000-0000-7000-8000-000000000010';
const ORG_2 = '00000000-0000-7000-8000-000000000020';
const THREAD_ID = '00000000-0000-7000-8000-000000000101';

const GM_ENTITLEMENT = {
  id: 'ent-gm',
  coworkerKey: 'gm' as const,
  status: 'active' as const,
  externalAgentId: 'ext-gm',
  externalGrantId: 'grant-gm',
  updatedAt: '2026-12-01T00:00:00Z',
  updatedBy: 'user-1',
};

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    const p = prefix ? `${prefix}.${k}` : k;
    return typeof v === 'string' ? [p] : collectLeafKeys(v as Record<string, unknown>, p);
  });
}

function findAll(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | undefined {
  return findAll(root, (n) => n.attrs.get('data-testid') === testId)[0];
}

function textContentOf(node: FakeDomNode): string {
  if (node.nodeType === 3) return node.nodeValue;
  return node.childNodes.map(textContentOf).join('');
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe('vy-floating-dock pure helpers (#10345, #13287)', () => {
  it('auto-hides on /messenger, /vy, and /sign/ceremony while keeping /social/inbox visible in compact mode', () => {
    const hiddenPaths = [
      '/acme/messenger',
      '/acme/messenger/',
      '/acme/messenger/ch-1',
      '/o/acme/messenger',
      '/acme/vy',
      '/o/acme/vy/',
      '/acme/sign/ceremony',
      '/acme/sign/ceremony/token-99',
      '/o/acme/sign/ceremony/token-99/',
      '/messenger',
      '/vy',
      '/sign/ceremony',
    ];
    for (const path of hiddenPaths) {
      expect(isVyDockHiddenPath(path), path).toBe(true);
      expect(isVyDockCompactPath(path), path).toBe(false);
    }

    const compactPaths = [
      '/acme/social/inbox',
      '/acme/social/inbox/',
      '/acme/social/inbox/conv-42',
      '/acme/social/inbox?status=new',
      '/o/acme/social/inbox',
      '/o/acme/social/inbox/',
      '/o/acme/social/inbox/conv-42?c=1',
      '/social/inbox',
      '/social/inbox/',
    ];
    for (const path of compactPaths) {
      expect(isVyDockHiddenPath(path), path).toBe(false);
      expect(isVyDockCompactPath(path), path).toBe(true);
    }

    const visibleDefaultPaths = [
      '/acme/overview',
      '/o/acme/overview',
      '/acme/accounting',
      '/acme/contacts',
      '/acme/deals',
      '/acme/bookings',
      '/acme/social',
      '/acme/social/channels',
      '/acme/projects',
      '/acme/hr/employees',
      '/acme/hr/my',
      '/acme/sign/envelopes',
      '/vy/overview',
      '/messenger/overview',
      '/social/overview',
    ];
    for (const path of visibleDefaultPaths) {
      expect(isVyDockHiddenPath(path), path).toBe(false);
      expect(isVyDockCompactPath(path), path).toBe(false);
    }
  });

  it('returns 2 to 3 module- and role-filtered suggestions and isolates HR member from manager prompts', () => {
    const allModules = ['kernel', 'crm', 'finance', 'projects', 'notes', 'meetings', 'social', 'ads', 'email', 'hr', 'sign'];

    for (const appId of ['crm', 'finance', 'work', 'notes', 'meetings', 'calendar', 'mail', 'marketing', 'hr', 'sign', null] as const) {
      const ownerChips = getVyDockSuggestions({ pathname: '/acme/overview', appId, modules: allModules, role: 'owner' });
      expect(ownerChips.length).toBeGreaterThanOrEqual(2);
      expect(ownerChips.length).toBeLessThanOrEqual(3);
    }

    const hrManager = getVyDockSuggestions({ pathname: '/acme/hr/payroll', appId: 'hr', modules: allModules, role: 'admin' });
    expect(hrManager.map((c) => c.id)).toEqual(['hrManagerApprovals', 'hrManagerPayroll', 'hrManagerRecruiting']);

    const hrMember = getVyDockSuggestions({ pathname: '/acme/hr/my', appId: 'hr', modules: allModules, role: 'member' });
    expect(hrMember.map((c) => c.id)).toEqual(['hrMemberLeave', 'hrMemberPayslip', 'hrMemberAttendance']);
    expect(hrMember.some((c) => c.id.startsWith('hrManager'))).toBe(false);

    const hrViewer = getVyDockSuggestions({ pathname: '/acme/hr', appId: 'hr', modules: allModules, role: 'viewer' });
    expect(hrViewer.length).toBeGreaterThanOrEqual(2);
    expect(hrViewer.some((c) => c.id.startsWith('hrManager'))).toBe(false);

    // Module filtering: when finance is disabled, finance suggestions never appear.
    const noFinance = getVyDockSuggestions({ pathname: '/acme/accounting', appId: 'finance', modules: ['kernel'], role: 'owner' });
    expect(noFinance.length).toBeGreaterThanOrEqual(2);
    expect(noFinance.some((c) => c.id.startsWith('finance'))).toBe(false);
  });

  it('mirrors vi.nav.vyDock and en.nav.vyDock keys with zero em dashes', () => {
    const viKeys = collectLeafKeys(viMessages.nav.vyDock as unknown as Record<string, unknown>).sort();
    const enKeys = collectLeafKeys(enMessages.nav.vyDock as unknown as Record<string, unknown>).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(30);

    const serialized = JSON.stringify({ vi: viMessages.nav.vyDock, en: enMessages.nav.vyDock });
    expect(serialized).not.toContain('\u2014');
  });

  it('tracks suppression counts via suppressVyDock cleanly', () => {
    expect(isVyDockSuppressed()).toBe(false);
    const releaseA = suppressVyDock();
    expect(isVyDockSuppressed()).toBe(true);
    const releaseB = suppressVyDock();
    expect(isVyDockSuppressed()).toBe(true);
    releaseA();
    expect(isVyDockSuppressed()).toBe(true);
    releaseA(); // idempotent
    expect(isVyDockSuppressed()).toBe(true);
    releaseB();
    expect(isVyDockSuppressed()).toBe(false);
  });
});

describe('VyFloatingDock and background streaming DOM behavior (#10345)', () => {
  const domHarness = createScopedDomHarness();
  const originalFetch = globalThis.fetch;
  let roots: Array<ReturnType<typeof createRoot>> = [];

  function mount(container: FakeDomNode) {
    const root = createRoot(container as unknown as Element);
    roots.push(root);
    return root;
  }

  beforeEach(() => {
    apiState.queryClient.clear();
    apiState.pathname = '/acme/overview';
    setActiveLocale('vi');
    roots = [];
  });

  afterEach(async () => {
    for (const root of roots) {
      await act(async () => {
        root.unmount();
      });
    }
    roots = [];
    globalThis.fetch = originalFetch;
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
  });

  it('handles Idle, Focused chips, Escape dismiss, IME Enter, Minimize/Expand, and Running pill states', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    const storage = createMemoryStorage();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    (globalThis.window as unknown as Record<string, unknown>).localStorage = storage;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mount(container);

    const submitted: string[] = [];
    let openedCount = 0;
    const suggestions = getVyDockSuggestions({
      pathname: '/acme/accounting',
      appId: 'finance',
      modules: ['kernel', 'finance'],
      role: 'owner',
    });

    const renderDock = async (props: { hidden?: boolean; running?: boolean; runningLabel?: string | null } = {}) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <VyFloatingDock
              hidden={props.hidden ?? false}
              gmName="Vy"
              suggestions={suggestions}
              running={props.running ?? false}
              runningLabel={props.runningLabel ?? null}
              onSubmitPrompt={(text) => submitted.push(text)}
              onOpenVy={() => {
                openedCount += 1;
              }}
            />
          </I18nProvider>,
        );
      });
    };

    // State 1: Idle pill, suggestions hidden before focus.
    await renderDock();
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-suggestions')).toBeUndefined();

    // State 2: Focus reveals 2-3 contextual chips; Escape dismisses.
    const input = findByTestId(container, 'vy-floating-dock-input')!;
    await act(async () => {
      input.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: false });
    });
    expect(findByTestId(container, 'vy-floating-dock-suggestions')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-chip-financeApAr')).toBeDefined();

    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(findByTestId(container, 'vy-floating-dock-suggestions')).toBeUndefined();

    // Re-focus and click a suggestion chip -> submits prompt.
    await act(async () => {
      input.dispatchEvent({ type: 'focusin', bubbles: true, cancelable: false });
    });
    const chip = findByTestId(container, 'vy-floating-dock-chip-financeApAr')!;
    await act(async () => {
      clickNode(chip);
    });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).toContain('131');

    // IME composition Enter does not submit; non-IME Enter submits.
    await act(async () => {
      typeInput(input, 'Kiểm tra công nợ');
      input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(submitted).toHaveLength(1);

    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 13, bubbles: true, cancelable: true });
    });
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toBe('Kiểm tra công nợ');

    // Minimize -> persists to localStorage -> Expand restores pill.
    const minBtn = findByTestId(container, 'vy-floating-dock-minimize')!;
    await act(async () => {
      clickNode(minBtn);
    });
    expect(findByTestId(container, 'vy-floating-dock-expand')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBe('1');
    expect(readVyDockMinimized()).toBe(true);

    const expandBtn = findByTestId(container, 'vy-floating-dock-expand')!;
    await act(async () => {
      clickNode(expandBtn);
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();
    writeVyDockMinimized(false);

    // State 3: Running pill overrides idle/minimized and calls onOpenVy on click.
    await renderDock({ running: true, runningLabel: 'Tóm tắt công nợ 131' });
    const runningPill = findByTestId(container, 'vy-floating-dock-running')!;
    expect(runningPill).toBeDefined();
    expect(runningPill.className).toContain('ludy-vy-dock-running');
    expect(textContentOf(runningPill)).toContain('Tóm tắt công nợ 131');

    await act(async () => {
      clickNode(runningPill);
    });
    expect(openedCount).toBe(1);

    // Hidden (e.g. AI off / noPermission / budgetStop / drawer open): renders nothing.
    await renderDock({ hidden: true });
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(findByTestId(container, 'vy-floating-dock-running')).toBeUndefined();

    // Overlay mode (self-scrolling full-bleed routes, #14471) floats absolutely without consuming flex height.
    await act(async () => {
      root.render(
        <I18nProvider>
          <VyFloatingDock
            hidden={false}
            overlay
            gmName="Vy"
            suggestions={suggestions}
            running={false}
            runningLabel={null}
            onSubmitPrompt={() => undefined}
            onOpenVy={() => undefined}
          />
        </I18nProvider>,
      );
    });
    const overlayRegion = findAll(container, (n) => n.attrs.get('data-vy-dock-mode') === 'overlay')[0];
    expect(overlayRegion).toBeDefined();
    expect(overlayRegion!.className).toContain('absolute inset-x-0 bottom-4');
    expect(overlayRegion!.className).not.toContain('sticky');
  });

  it('renders a compact bottom-right trigger on CRM Customer Inbox that expands with CRM suggestions without touching global minimized storage (#13287)', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    const storage = createMemoryStorage();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    (globalThis.window as unknown as Record<string, unknown>).localStorage = storage;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mount(container);

    const submitted: string[] = [];
    const crmSuggestions = getVyDockSuggestions({
      pathname: '/acme/social/inbox',
      appId: 'crm',
      modules: ['kernel', 'crm', 'social'],
      role: 'owner',
    });
    expect(crmSuggestions.map((c) => c.id)).toEqual(['crmPipeline', 'crmFollowUps', 'crmQuotes']);

    const renderCompactDock = async (props: { hidden?: boolean; compact?: boolean; running?: boolean } = {}) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <VyFloatingDock
              hidden={props.hidden ?? false}
              compact={props.compact ?? true}
              gmName="Vy"
              suggestions={crmSuggestions}
              running={props.running ?? false}
              runningLabel={null}
              onSubmitPrompt={(text) => submitted.push(text)}
              onOpenVy={() => undefined}
            />
          </I18nProvider>,
        );
      });
    };

    // Compact mode starts collapsed as a fixed bottom-right trigger even when global minimized is unset.
    await renderCompactDock();
    const trigger = findByTestId(container, 'vy-floating-dock-expand')!;
    expect(trigger).toBeDefined();
    expect(trigger.attrs.get('data-compact')).toBe('true');
    expect(trigger.attrs.get('aria-expanded')).toBe('false');
    expect(trigger.className).toContain('min-h-11');
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();

    // Clicking the compact trigger expands the dock composer with CRM contextual suggestions immediately visible.
    await act(async () => {
      clickNode(trigger);
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-suggestions')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-chip-crmPipeline')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-chip-crmFollowUps')).toBeDefined();
    expect(findByTestId(container, 'vy-floating-dock-chip-crmQuotes')).toBeDefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();

    // Pressing Escape collapses back to the compact trigger cleanly.
    const input = findByTestId(container, 'vy-floating-dock-input')!;
    await act(async () => {
      input.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(findByTestId(container, 'vy-floating-dock-expand')).toBeDefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();

    // Clicking a CRM suggestion chip submits the prompt and collapses back to the compact trigger.
    await act(async () => {
      clickNode(findByTestId(container, 'vy-floating-dock-expand')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'vy-floating-dock-chip-crmFollowUps')!);
    });
    expect(submitted).toHaveLength(1);
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(findByTestId(container, 'vy-floating-dock-expand')).toBeDefined();

    // Blurring outside with an empty draft collapses compact mode; a non-empty draft stays open.
    await act(async () => {
      clickNode(findByTestId(container, 'vy-floating-dock-expand')!);
    });
    await act(async () => {
      findByTestId(container, 'vy-floating-dock-input')!.dispatchEvent({
        type: 'focusout',
        relatedTarget: null,
        bubbles: true,
        cancelable: false,
      });
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(findByTestId(container, 'vy-floating-dock-expand')).toBeDefined();

    await act(async () => {
      clickNode(findByTestId(container, 'vy-floating-dock-expand')!);
    });
    const draftInput = findByTestId(container, 'vy-floating-dock-input')!;
    await act(async () => {
      typeInput(draftInput, 'Nháp chưa gửi');
      draftInput.dispatchEvent({
        type: 'focusout',
        relatedTarget: null,
        bubbles: true,
        cancelable: false,
      });
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();

    // Minimizing explicitly collapses compact mode without mutating global minimized storage.
    await act(async () => {
      clickNode(findByTestId(container, 'vy-floating-dock-minimize')!);
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();
    expect(findByTestId(container, 'vy-floating-dock-expand')).toBeDefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();

    // Switching back to a non-compact route renders the full dock without being stuck minimized.
    await renderCompactDock({ compact: false });
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();
    expect(storage.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();
  });

  it('suppresses the dock via useSuppressVyDock while a bottom overlay is mounted', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mount(container);

    function Overlay({ active }: { active: boolean }) {
      useSuppressVyDock(active);
      return <div data-testid="overlay">{active ? 'on' : 'off'}</div>;
    }

    function Harness() {
      const [overlayOn, setOverlayOn] = useState(false);
      const suppressed = useIsVyDockSuppressed();
      return (
        <div>
          <button type="button" data-testid="toggle-overlay" onClick={() => setOverlayOn((prev) => !prev)}>
            toggle
          </button>
          <Overlay active={overlayOn} />
          <VyFloatingDock
            hidden={suppressed}
            gmName="Vy"
            suggestions={[]}
            running={false}
            runningLabel={null}
            onSubmitPrompt={() => undefined}
            onOpenVy={() => undefined}
          />
        </div>
      );
    }

    await act(async () => {
      root.render(
        <I18nProvider>
          <Harness />
        </I18nProvider>,
      );
    });

    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();

    await act(async () => {
      clickNode(findByTestId(container, 'toggle-overlay')!);
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeUndefined();

    await act(async () => {
      clickNode(findByTestId(container, 'toggle-overlay')!);
    });
    expect(findByTestId(container, 'vy-floating-dock')).toBeDefined();
  });

  it('keeps desktop VyDrawer SSE stream alive across close and aborts immediately on orgId switch', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
    (globalThis.window as unknown as Record<string, unknown>).matchMedia = (query: string) => ({
      matches: query === '(min-width: 1024px)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    let streamSignal: AbortSignal | null = null;
    let streamAborted = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      if (url.endsWith('/coworkers')) {
        return new Response(JSON.stringify({ enabled: true, coworkers: [GM_ENTITLEMENT] }), { status: 200 });
      }
      if (url.includes('/coworkers/gm/threads?') && method === 'GET') {
        return new Response(JSON.stringify({ threads: [] }), { status: 200 });
      }
      if (url.endsWith('/coworkers/gm/threads') && method === 'POST') {
        return new Response(
          JSON.stringify({
            thread: {
              id: THREAD_ID,
              coworkerKey: 'gm',
              externalAgentId: 'ext-gm',
              externalSessionId: 'sess-bg',
              title: 'Background run',
              archivedAt: null,
              createdAt: '2026-12-01T00:00:00Z',
              updatedAt: '2026-12-01T00:00:00Z',
            },
          }),
          { status: 201 },
        );
      }
      if (url.endsWith(`/threads/${THREAD_ID}/messages`) && method === 'POST') {
        streamSignal = init?.signal ?? null;
        streamSignal?.addEventListener('abort', () => {
          streamAborted = true;
        });
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'event: session.status_running\ndata: {"type":"session.status_running","sessionId":"sess-bg","runId":"run-bg"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode(
                'event: agent.message_delta\ndata: {"type":"agent.message_delta","sessionId":"sess-bg","messageId":"m-bg","delta":"Đang phân tích..."}\n\n',
              ),
            );
            streamSignal?.addEventListener('abort', () => {
              try {
                controller.error(new DOMException('Aborted', 'AbortError'));
              } catch {
                // Already closed.
              }
            });
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = mount(container);

    let bgStatus: VyBackgroundRunStatus = { running: false, label: null };
    const longPrompt = 'Tóm tắt công nợ phải thu 131 và phải trả 331 quá hạn hiện tại của doanh nghiệp';

    const renderDrawer = async (props: { orgId: string; open: boolean; prompt?: string | null }) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={apiState.queryClient}>
            <I18nProvider>
              <VyDrawer
                orgId={props.orgId}
                slug={props.orgId === ORG_1 ? 'acme' : 'beta'}
                open={props.open}
                onOpenChange={() => undefined}
                gmName="Vy"
                canUseVy
                permissionsLoaded
                aiMeter={METER_OK}
                todayItems={[]}
                role="owner"
                modules={['kernel', 'finance']}
                prompt={props.prompt ?? null}
                onBackgroundStatusChange={(next) => {
                  bgStatus = next;
                }}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
    };

    // Opening with a prompt from the dock auto-submits once coworkersQuery resolves.
    await renderDrawer({ orgId: ORG_1, open: true, prompt: longPrompt });
    await waitUntil(() => bgStatus.running && streamSignal !== null, 'background SSE stream started');
    expect(bgStatus.label).not.toBeNull();
    expect(bgStatus.label!.length).toBeLessThanOrEqual(40);

    // Closing desktop VyDrawer keeps the active SSE stream alive.
    await renderDrawer({ orgId: ORG_1, open: false, prompt: null });
    expect(streamAborted).toBe(false);
    expect(bgStatus.running).toBe(true);

    // Switching orgId immediately aborts the SSE stream and resets background status.
    await renderDrawer({ orgId: ORG_2, open: false, prompt: null });
    expect(streamAborted).toBe(true);
    expect(bgStatus).toEqual({ running: false, label: null });
  });
});
