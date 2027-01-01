// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit & SSR tests for the Global Top Bar Notification Center inline preferences popover (#13866).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  applyMutedChanges,
  groupNotificationKindsByApp,
  notificationKinds,
} from '../src/lib/notifications.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  orgSlug: 'acme' as string | null,
  modules: ['kernel', 'finance', 'notes', 'projects'] as string[],
  mailEnabled: true,
  listData: null as { items: unknown[]; unread: number; unreadWork: number; muted: string[] } | null,
  todayMailData: { enabled: false } as { enabled: boolean },
  pushEnabled: false,
  muteCalls: [] as Array<{ kind: string; muted: boolean }>,
  muteImpl: null as ((v: { kind: string; muted: boolean }) => Promise<{ kind: string; muted: boolean }>) | null,
  readCalls: [] as Array<{ ids?: string[]; all?: boolean }>,
  todayMailCalls: [] as Array<{ enabled: boolean; language: string }>,
  todayMailImpl: null as ((v: { enabled: boolean; language: string }) => Promise<{ enabled: boolean }>) | null,
  lastPopoverOnOpenChange: null as ((open: boolean, details: { reason: string }) => void) | null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const base = to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '');
    return (
      <a href={`${base}${hash ? `#${hash}` : ''}`} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (nextOpen: boolean, details: { reason: string }) => void;
      children?: ReactNode;
    }) => {
      state.lastPopoverOnOpenChange = onOpenChange ?? null;
      return h('div', { 'data-slot': 'popover', 'data-open': String(Boolean(open)) }, children);
    },
    PopoverTrigger: ({
      render,
      children,
      ...rest
    }: {
      render?: ReactNode;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      if (isValidElement(render)) {
        return cloneElement(render, rest, children ?? (render.props as { children?: ReactNode }).children);
      }
      return h('button', { type: 'button', ...rest }, children);
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { 'data-slot': 'popover-content', ...rest }, children),
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('h2', { 'data-slot': 'popover-title', ...rest }, children),
  };
});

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

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, mailEnabled: state.mailEnabled }),
}));

vi.mock('../src/lib/project-optimistic.ts', () => ({
  captureCurrentOrg: () => state.orgSlug,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => {
            const queryKey = options && 'input' in options ? [...path, options.input] : path;
            return {
              queryKey,
              queryFn: () => {
                const name = path.join('.');
                if (name === 'notifications.list' && state.listData) {
                  return Promise.resolve({
                    ...state.listData,
                    muted: [...state.listData.muted],
                  });
                }
                if (name === 'today.mail.get') return Promise.resolve({ ...state.todayMailData });
                if (name === 'notifications.push.status') {
                  return Promise.resolve({ enabled: state.pushEnabled, publicKey: null, subscribed: false, devices: [] });
                }
                const cached = state.qc.getQueryData(queryKey);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`unmocked query: ${name}`));
              },
            };
          };
        }
        if (prop === 'queryKey') {
          return (options?: { input?: unknown }) => (options && 'input' in options ? [...path, options.input] : path);
        }
        if (prop === 'key') {
          return (options?: { input?: unknown }) => (options && 'input' in options ? [...path, options.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    getCurrentOrg: () => state.orgSlug,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    client: {
      notifications: {
        mute: async (v: { kind: string; muted: boolean }) => {
          state.muteCalls.push(v);
          const result = state.muteImpl ? await state.muteImpl(v) : v;
          if (state.listData) {
            const next = new Set(state.listData.muted);
            if (result.muted) next.add(result.kind);
            else next.delete(result.kind);
            state.listData = { ...state.listData, muted: [...next].sort() };
          }
          return result;
        },
        read: (v: { ids?: string[]; all?: boolean }) => {
          state.readCalls.push(v);
          return Promise.resolve({ read: v.all ? 1 : (v.ids?.length ?? 0) });
        },
        push: {
          subscribe: () => Promise.resolve({ id: 'sub-1' }),
          unsubscribe: () => Promise.resolve({ removed: 1 }),
        },
      },
      today: {
        mail: {
          set: async (v: { enabled: boolean; language: string }) => {
            state.todayMailCalls.push(v);
            const result = state.todayMailImpl ? await state.todayMailImpl(v) : { enabled: v.enabled };
            state.todayMailData = { enabled: result.enabled };
            return result;
          },
        },
      },
    },
  };
});

const { NotificationCenterPopover, NotificationCenterPopoverContent } = await import(
  '../src/components/notification-center-popover.tsx'
);

function seedData(overrides?: Partial<{ items: unknown[]; unread: number; muted: string[]; todayMail: boolean }>) {
  state.listData = {
    items: overrides?.items ?? [
      {
        id: '00000000-0000-4000-a000-000000000001',
        kind: 'finance.bank_attention',
        subjectType: null,
        subjectId: null,
        detail: { bankAccount: '1121', lines: '2' },
        createdAt: '2026-12-29T10:00:00.000Z',
        read: false,
      },
    ],
    unread: overrides?.unread ?? 1,
    unreadWork: overrides?.unread ?? 1,
    muted: overrides?.muted ?? [],
  };
  state.todayMailData = { enabled: overrides?.todayMail ?? false };
  state.qc.setQueryData(['notifications', 'list', {}], state.listData);
  state.qc.setQueryData(['today', 'mail', 'get'], state.todayMailData);
  state.qc.setQueryData(['notifications', 'push', 'status', { endpoint: null }], {
    enabled: state.pushEnabled,
    publicKey: null,
    subscribed: false,
    devices: [],
  });
}

function renderSsr(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <I18nProvider>{node}</I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('notification preference grouping helpers', () => {
  it('groups real muteable kinds by canonical app order without dropping any kind', () => {
    const kinds = notificationKinds(['kernel', 'finance', 'notes', 'projects']);
    const groups = groupNotificationKindsByApp(kinds);
    expect(groups.flatMap((g) => g.kinds).sort()).toEqual([...kinds].sort());
    expect(groups.map((g) => g.app)).toEqual(['finance', 'teamwork', 'crm', 'ai']);
  });

  it('applies per-kind mute deltas without clobbering unrelated kinds', () => {
    const start = ['finance.bank_attention', 'notes.todo_due'];
    const after = applyMutedChanges(
      start,
      new Map([
        ['finance.bank_attention', false],
        ['projects.weekly_status', true],
      ]),
    );
    expect(after).toEqual(['notes.todo_due', 'projects.weekly_status']);
  });
});

describe('NotificationCenterPopover SSR', () => {
  beforeEach(() => {
    state.qc.clear();
    state.orgSlug = 'acme';
    state.modules = ['kernel', 'finance', 'notes', 'projects'];
    state.mailEnabled = true;
    state.pushEnabled = false;
    state.muteCalls = [];
    state.muteImpl = null;
    state.readCalls = [];
    state.todayMailCalls = [];
    state.todayMailImpl = null;
    state.lastPopoverOnOpenChange = null;
  });

  it('keeps bell trigger data-testid, badge, sr-only label, and zero native title tooltip', () => {
    seedData();
    const html = renderSsr(
      'en',
      <NotificationCenterPopover
        slug="acme"
        bellLabel="Alerts (2)"
        unreadNotices="2"
        triggerClassName="size-7"
      />,
    );
    expect(html).toContain('data-testid="topbar-notifications-link"');
    expect(html).toContain('data-testid="topbar-notifications-badge"');
    expect(html).toContain('<span class="sr-only">Alerts (2)</span>');
    expect(html).not.toMatch(/\stitle="/);
  });

  it('renders list view with preferences gear button, read-all, and view-all link in EN and VI', () => {
    seedData();
    for (const locale of ['en', 'vi'] as const) {
      const html = renderSsr(locale, <NotificationCenterPopoverContent slug="acme" />);
      const msg = catalog(locale).notifications;
      expect(html).toContain('data-testid="notification-popover-list-view"');
      expect(html).toContain('data-testid="notification-popover-prefs-btn"');
      expect(html).toContain(`aria-label="${msg.popover.openPrefs}"`);
      expect(html).toContain('data-testid="notification-popover-read-all"');
      expect(html).toContain('href="/acme/notifications"');
      expect(html).toContain('max-md:min-h-11');
      expect(html).not.toMatch(/\stitle="/);
    }
  });

  it('renders inline preferences view with real app groups, no fake push switch when VAPID off, and Settings link', () => {
    seedData({ muted: ['finance.bank_attention'] });
    const html = renderSsr('en', <NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    expect(html).toContain('data-testid="notification-popover-prefs-view"');
    expect(html).toContain('data-testid="notification-popover-back-btn"');
    expect(html).toContain('data-testid="notification-pref-group-finance"');
    expect(html).toContain('data-testid="notification-pref-group-teamwork"');
    expect(html).toContain('data-testid="notification-popover-today-mail-toggle"');
    expect(html).not.toContain('data-testid="push-setting"');
    expect(html).toContain('href="/acme/settings/notifications#notification-settings"');
    expect(html).not.toMatch(/\stitle="/);
  });
});

describe('NotificationCenterPopoverContent interactive behavior', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.orgSlug = 'acme';
    state.modules = ['kernel', 'finance', 'notes'];
    state.mailEnabled = true;
    state.pushEnabled = false;
    state.muteCalls = [];
    state.muteImpl = null;
    state.readCalls = [];
    state.todayMailCalls = [];
    state.todayMailImpl = null;
    state.lastPopoverOnOpenChange = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mount(node: ReactNode) {
    setActiveLocale('en');
    const body = domHarness.installScopedDom();
    const doc = globalThis.document as unknown as {
      querySelector: (selector: string) => FakeDomNode | null;
      querySelectorAll: (selector: string) => FakeDomNode[];
      activeElement: unknown;
    };
    doc.querySelector = (selector: string) => body.querySelector(selector);
    doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
    });
    return { container, doc };
  }

  async function click(el: FakeDomNode) {
    await act(async () => {
      el.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  }

  async function flushMicrotasksAndTimers() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it('switches from list to inline prefs and back cleanly via gear and Back buttons, moving focus', async () => {
    seedData();
    const { container, doc } = await mount(<NotificationCenterPopoverContent slug="acme" />);
    await flushMicrotasksAndTimers();

    const gear = container.querySelector('[data-testid="notification-popover-prefs-btn"]');
    expect(gear).not.toBeNull();
    await click(gear!);
    await flushMicrotasksAndTimers();

    expect(container.querySelector('[data-testid="notification-popover-prefs-view"]')).not.toBeNull();
    const back = container.querySelector('[data-testid="notification-popover-back-btn"]');
    expect(back).not.toBeNull();
    expect(doc.activeElement).toBe(back);

    await click(back!);
    await flushMicrotasksAndTimers();

    expect(container.querySelector('[data-testid="notification-popover-list-view"]')).not.toBeNull();
    expect(doc.activeElement).toBe(container.querySelector('[data-testid="notification-popover-prefs-btn"]'));
  });

  it('steps back from prefs to list on Escape key before closing the popover', async () => {
    seedData();
    const { container, doc } = await mount(
      <NotificationCenterPopover slug="acme" bellLabel="Alerts" triggerClassName="size-7" />,
    );
    await flushMicrotasksAndTimers();

    await act(async () => {
      state.lastPopoverOnOpenChange?.(true, { reason: 'trigger-press' });
    });
    await flushMicrotasksAndTimers();

    const gear = container.querySelector('[data-testid="notification-popover-prefs-btn"]');
    expect(gear).not.toBeNull();
    await click(gear!);
    await flushMicrotasksAndTimers();
    expect(container.querySelector('[data-testid="notification-popover-prefs-view"]')).not.toBeNull();

    // First Escape returns to list view instead of closing popover.
    await act(async () => {
      state.lastPopoverOnOpenChange?.(false, { reason: 'escape-key' });
    });
    await flushMicrotasksAndTimers();

    expect(container.querySelector('[data-testid="notification-popover-list-view"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="popover"]')?.getAttribute('data-open')).toBe('true');
    expect(doc.activeElement).toBe(container.querySelector('[data-testid="notification-popover-prefs-btn"]'));

    // Second Escape closes the popover cleanly.
    await act(async () => {
      state.lastPopoverOnOpenChange?.(false, { reason: 'escape-key' });
    });
    await flushMicrotasksAndTimers();
    expect(container.querySelector('[data-slot="popover"]')?.getAttribute('data-open')).toBe('false');
  });

  it('invokes client.notifications.mute for individual kind toggle and rolls back with honest error on failure', async () => {
    seedData({ muted: [] });
    state.muteImpl = () => Promise.reject(new Error('network down'));
    const { container } = await mount(<NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    await flushMicrotasksAndTimers();

    const expandTeamwork = container.querySelector('[data-testid="notification-pref-app-expand-teamwork"]');
    expect(expandTeamwork).not.toBeNull();
    await click(expandTeamwork!);
    await flushMicrotasksAndTimers();

    const todoToggle = container.querySelector('[data-testid="notification-pref-kind-notes.todo_due"]');
    expect(todoToggle).not.toBeNull();
    await click(todoToggle!);
    await flushMicrotasksAndTimers();

    expect(state.muteCalls).toEqual([{ kind: 'notes.todo_due', muted: true }]);
    const cached = state.qc.getQueryData<{ muted: string[] }>(['notifications', 'list', {}]);
    expect(cached?.muted).toEqual([]);
    const errBox = container.querySelector('[data-testid="notification-popover-pref-error"]');
    expect(errBox?.textContent).toContain('network down');
  });

  it('handles partial failure when toggling an entire app group without clobbering succeeded kinds', async () => {
    seedData({ muted: [] });
    state.muteImpl = ({ kind, muted }) => {
      if (kind === 'notes.todo_due') return Promise.reject(new Error('timeout'));
      return Promise.resolve({ kind, muted });
    };
    const { container } = await mount(<NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    await flushMicrotasksAndTimers();

    const teamworkToggle = container.querySelector('[data-testid="notification-pref-app-toggle-teamwork"]');
    expect(teamworkToggle).not.toBeNull();
    await click(teamworkToggle!);
    await flushMicrotasksAndTimers();

    expect(state.muteCalls.length).toBeGreaterThan(1);
    const cached = state.qc.getQueryData<{ muted: string[] }>(['notifications', 'list', {}]);
    expect(cached?.muted).toContain('kernel.task_assigned');
    expect(cached?.muted).not.toContain('notes.todo_due');
    const errBox = container.querySelector('[data-testid="notification-popover-pref-error"]');
    expect(errBox?.textContent).toContain('timeout');
  });

  it('ignores stale error/rollback when the active org changes mid-mutation', async () => {
    seedData({ muted: [] });
    let rejectMute: ((err: Error) => void) | null = null;
    state.muteImpl = () =>
      new Promise((_resolve, reject) => {
        rejectMute = reject;
      });
    const { container } = await mount(<NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    await flushMicrotasksAndTimers();

    const expand = container.querySelector('[data-testid="notification-pref-app-expand-teamwork"]');
    expect(expand).not.toBeNull();
    await click(expand!);
    await flushMicrotasksAndTimers();

    const todoToggle = container.querySelector('[data-testid="notification-pref-kind-notes.todo_due"]');
    expect(todoToggle).not.toBeNull();
    await click(todoToggle!);
    await flushMicrotasksAndTimers();

    state.orgSlug = 'other-org';
    state.qc.setQueryData(['notifications', 'list', {}], {
      items: [],
      unread: 0,
      unreadWork: 0,
      muted: ['finance.bank_attention'],
    });
    await act(async () => {
      rejectMute?.(new Error('stale org error'));
    });
    await flushMicrotasksAndTimers();

    const cached = state.qc.getQueryData<{ muted: string[] }>(['notifications', 'list', {}]);
    expect(cached?.muted).toEqual(['finance.bank_attention']);
    expect(container.querySelector('[data-testid="notification-popover-pref-error"]')).toBeNull();
  });

  it('clears pending state on same-org cacheEpoch bump so switches do not stick disabled', async () => {
    seedData({ muted: [] });
    let resolveMute: ((v: { kind: string; muted: boolean }) => void) | null = null;
    state.muteImpl = () =>
      new Promise((resolve) => {
        resolveMute = resolve;
      });
    const { container } = await mount(<NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    await flushMicrotasksAndTimers();

    const expand = container.querySelector('[data-testid="notification-pref-app-expand-teamwork"]');
    await click(expand!);
    await flushMicrotasksAndTimers();

    const todoToggle = container.querySelector('[data-testid="notification-pref-kind-notes.todo_due"]');
    await click(todoToggle!);
    await flushMicrotasksAndTimers();

    bumpCacheEpoch(state.qc);
    await act(async () => {
      resolveMute?.({ kind: 'notes.todo_due', muted: true });
    });
    await flushMicrotasksAndTimers();

    const updated = container.querySelector('[data-testid="notification-pref-kind-notes.todo_due"]');
    expect(updated?.getAttribute('disabled')).toBeNull();
  });

  it('rolls back today.mail.set failure cleanly and surfaces error', async () => {
    seedData({ todayMail: false });
    state.todayMailImpl = () => Promise.reject(new Error('mail rpc failed'));
    const { container } = await mount(<NotificationCenterPopoverContent slug="acme" initialView="prefs" />);
    await flushMicrotasksAndTimers();

    const toggle = container.querySelector('[data-testid="notification-popover-today-mail-toggle"]');
    expect(toggle).not.toBeNull();
    await click(toggle!);
    await flushMicrotasksAndTimers();

    expect(state.todayMailCalls).toEqual([{ enabled: true, language: 'en' }]);
    const cached = state.qc.getQueryData<{ enabled: boolean }>(['today', 'mail', 'get']);
    expect(cached?.enabled).toBe(false);
    const errBox = container.querySelector('[data-testid="notification-popover-pref-error"]');
    expect(errBox?.textContent).toContain('mail rpc failed');
  });
});
