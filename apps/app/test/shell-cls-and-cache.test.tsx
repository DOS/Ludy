// SPDX-License-Identifier: AGPL-3.0-only
// Automated verification for #11741 and #14198: strictly non-PII shell chrome cache, logout & user-switch wipe,
// no-cache HTML headers with silent chunk reload (no VersionBanner), matched route skeletons, and parallel router/auth boot.
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => `https://app.ludy.vn${path}`,
  serverOrigin: () => 'https://app.ludy.vn',
}));

import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { bootApp } from '../src/lib/app-boot.ts';
import {
  APP_RAIL_B1_PRESET_STORAGE_PREFIX,
  APP_RAIL_COLLAPSED_STORAGE_KEY,
  APP_RAIL_HIDDEN_STORAGE_PREFIX,
  APP_RAIL_ORDER_STORAGE_PREFIX,
  APP_RAIL_PENDING_PINS_STORAGE_PREFIX,
  APP_RAIL_V2_MIGRATED_STORAGE_PREFIX,
  APP_RAIL_WIDTH_STORAGE_KEY,
} from '../src/lib/app-rail-prefs.ts';
import {
  MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
} from '../src/lib/sidebar-rail.ts';
import { sidebarWidthStorageKey } from '../src/lib/resizable-sidebar.ts';
import { VY_DOCK_MINIMIZED_STORAGE_KEY } from '../src/lib/vy-floating-dock.ts';
import {
  SHELL_CHROME_STORAGE_KEY,
  SHELL_CHROME_USER_KEY,
  VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY,
  VY_PINNED_THREADS_STORAGE_KEY,
  VY_RIGHT_PANEL_OPEN_STORAGE_KEY,
  classifyShellRouteKind,
  clearShellChromeCache,
  fingerprintUserId,
  readShellChromeCache,
  readVyLeftSidebarOpen,
  readVyPinnedThreadIds,
  readVyRightPanelOpen,
  reconcileShellCacheUser,
  setVyLeftSidebarOpen,
  setVyRightPanelOpen,
  toggleVyPinnedThreadId,
  writeShellChromeCache,
} from '../src/lib/shell-cache.ts';
import { PageSkeleton } from '../src/components/ui.tsx';
import { VyTasksRail } from '../src/components/vy/vy-tasks-rail.tsx';
import { MessengerChannelSidebar } from '../src/components/messenger/channel-sidebar.tsx';

class MemoryStorage {
  readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
}

function renderWithI18n(node: React.ReactNode): string {
  setActiveLocale('vi');
  return renderToStaticMarkup(<I18nProvider>{node}</I18nProvider>);
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('non-PII shell chrome cache (#11741)', () => {
  it('persists only allowlisted non-PII fields and strips unknown or sensitive keys', () => {
    const store = new MemoryStorage();
    const written = writeShellChromeCache(
      {
        vyBriefCollapsed: true,
        lastRouteKind: 'messenger',
        ...({ email: 'user@example.com', token: 'secret-jwt', balance: '999000000' } as Record<string, unknown>),
      },
      store,
    );
    expect(written).toEqual({
      version: 1,
      vyBriefCollapsed: true,
      lastRouteKind: 'messenger',
    });

    const raw = store.getItem(SHELL_CHROME_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(raw).not.toContain('user@example.com');
    expect(raw).not.toContain('secret-jwt');
    expect(raw).not.toContain('999000000');

    // Corrupted or injected fields in storage are ignored on read.
    store.setItem(
      SHELL_CHROME_STORAGE_KEY,
      JSON.stringify({ version: 1, vyBriefCollapsed: true, lastRouteKind: 'settings', email: 'leak@example.com' }),
    );
    const read = readShellChromeCache(store);
    expect(read).toEqual({ version: 1, vyBriefCollapsed: true, lastRouteKind: 'settings' });
    expect('email' in read).toBe(false);
  });

  it('classifies routes into generic kinds without storing org slugs or record IDs', () => {
    expect(classifyShellRouteKind('/acme-corp/vy')).toBe('vy');
    expect(classifyShellRouteKind('/acme-corp/messenger?channel=0190-secret')).toBe('messenger');
    expect(classifyShellRouteKind('/acme-corp/my-work')).toBe('teamwork');
    expect(classifyShellRouteKind('/acme-corp/projects/0190-abc')).toBe('teamwork');
    expect(classifyShellRouteKind('/acme-corp/settings/members')).toBe('settings');
    expect(classifyShellRouteKind('/acme-corp/overview')).toBe('overview');
    expect(classifyShellRouteKind('/acme-corp/journal')).toBe('other');
    expect(classifyShellRouteKind('/login')).toBe('other');
  });

  it('hashes user IDs into opaque 16-char hex fingerprints and wipes all shell chrome on logout and user switch', () => {
    const store = new MemoryStorage();
    const userA = '0190a1b2-c3d4-7e5f-8000-000000000001';
    const userB = '0190a1b2-c3d4-7e5f-8000-000000000002';

    const fpA = fingerprintUserId(userA);
    expect(fpA).toMatch(/^[0-9a-f]{16}$/);
    expect(fpA).not.toContain(userA);

    // First sign-in for user A records opaque fingerprint without wiping.
    expect(reconcileShellCacheUser(userA, { storage: store })).toBe(false);
    expect(store.getItem(SHELL_CHROME_USER_KEY)).toBe(fpA);

    // Populate shell chrome keys for user A (explicit non-default vyBriefCollapsed=false).
    writeShellChromeCache({ vyBriefCollapsed: false, lastRouteKind: 'vy' }, store);
    setVyLeftSidebarOpen(false, store);
    setVyRightPanelOpen(false, store);
    toggleVyPinnedThreadId('org-1', 'thread-alpha', store);
    store.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    store.setItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    store.setItem(sidebarWidthStorageKey('shell-secondary'), '280');
    store.setItem(APP_RAIL_COLLAPSED_STORAGE_KEY, '0');
    store.setItem(APP_RAIL_WIDTH_STORAGE_KEY, '196');
    store.setItem(`${APP_RAIL_ORDER_STORAGE_PREFIX}acme`, JSON.stringify(['finance', 'work']));
    store.setItem(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}acme`, JSON.stringify(['hr', 'analytics']));
    store.setItem(`${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}acme`, '1');
    store.setItem(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}acme`, '1');
    store.setItem(`${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}acme`, JSON.stringify(['hr']));
    store.setItem(VY_DOCK_MINIMIZED_STORAGE_KEY, '1');

    // Same user reloading keeps preferences intact, without storing raw org IDs.
    const onSwitchSame = vi.fn();
    expect(reconcileShellCacheUser(userA, { storage: store, onUserSwitch: onSwitchSame })).toBe(false);
    expect(onSwitchSame).not.toHaveBeenCalled();
    expect(readShellChromeCache(store).vyBriefCollapsed).toBe(false);
    expect(readVyLeftSidebarOpen(store)).toBe(false);
    expect(readVyRightPanelOpen(store)).toBe(false);
    expect(readVyPinnedThreadIds('org-1', store)).toEqual(['thread-alpha']);
    expect(store.getItem(VY_PINNED_THREADS_STORAGE_KEY)).not.toContain('org-1');

    // Different user signing in triggers full shell chrome wipe + onUserSwitch callback.
    const onSwitch = vi.fn();
    expect(reconcileShellCacheUser(userB, { storage: store, onUserSwitch: onSwitch })).toBe(true);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(store.getItem(SHELL_CHROME_STORAGE_KEY)).toBeNull();
    expect(store.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(store.getItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(store.getItem(sidebarWidthStorageKey('shell-secondary'))).toBeNull();
    expect(store.getItem(APP_RAIL_COLLAPSED_STORAGE_KEY)).toBeNull();
    expect(store.getItem(APP_RAIL_WIDTH_STORAGE_KEY)).toBeNull();
    expect(store.getItem(`${APP_RAIL_ORDER_STORAGE_PREFIX}acme`)).toBeNull();
    expect(store.getItem(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}acme`)).toBeNull();
    expect(store.getItem(`${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}acme`)).toBeNull();
    expect(store.getItem(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}acme`)).toBeNull();
    expect(store.getItem(`${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}acme`)).toBeNull();
    expect(store.getItem(VY_DOCK_MINIMIZED_STORAGE_KEY)).toBeNull();
    expect(store.getItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY)).toBeNull();
    expect(store.getItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY)).toBeNull();
    expect(store.getItem(VY_PINNED_THREADS_STORAGE_KEY)).toBeNull();
    expect(store.getItem(SHELL_CHROME_USER_KEY)).toBe(fingerprintUserId(userB));

    // Explicit logout wipe removes every shell chrome key including user fingerprint.
    writeShellChromeCache({ vyBriefCollapsed: true, lastRouteKind: 'settings' }, store);
    setVyLeftSidebarOpen(false, store);
    toggleVyPinnedThreadId('org-1', 'thread-beta', store);
    store.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    store.setItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    store.setItem(sidebarWidthStorageKey('shell-secondary'), '280');
    clearShellChromeCache(store);
    expect(store.values.size).toBe(0);

    // Production no-arg clearShellChromeCache() path against window.localStorage wipes all real keys.
    const browserStore = new MemoryStorage();
    vi.stubGlobal('window', { localStorage: browserStore });
    browserStore.setItem(SHELL_CHROME_STORAGE_KEY, JSON.stringify({ version: 1, vyBriefCollapsed: true, lastRouteKind: 'vy' }));
    browserStore.setItem(SHELL_CHROME_USER_KEY, fpA);
    browserStore.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    browserStore.setItem(MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY, '1');
    browserStore.setItem(sidebarWidthStorageKey('messenger-channels'), '300');
    browserStore.setItem(APP_RAIL_COLLAPSED_STORAGE_KEY, '0');
    browserStore.setItem(APP_RAIL_WIDTH_STORAGE_KEY, '212');
    browserStore.setItem(`${APP_RAIL_ORDER_STORAGE_PREFIX}acme`, JSON.stringify(['finance', 'work']));
    browserStore.setItem(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}acme`, JSON.stringify(['sign', 'analytics']));
    browserStore.setItem(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}beta`, JSON.stringify(['crm']));
    browserStore.setItem(`${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}acme`, '1');
    browserStore.setItem(`${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}beta`, '1');
    browserStore.setItem(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}acme`, '1');
    browserStore.setItem(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}beta`, '1');
    browserStore.setItem(`${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}acme`, JSON.stringify(['hr']));
    browserStore.setItem(`${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}beta`, JSON.stringify(['crm']));
    browserStore.setItem(VY_DOCK_MINIMIZED_STORAGE_KEY, '1');
    browserStore.setItem(VY_LEFT_SIDEBAR_OPEN_STORAGE_KEY, '0');
    browserStore.setItem(VY_RIGHT_PANEL_OPEN_STORAGE_KEY, '0');
    browserStore.setItem(VY_PINNED_THREADS_STORAGE_KEY, JSON.stringify({ [fingerprintUserId('org-1')]: ['thread-1'] }));
    clearShellChromeCache();
    expect(browserStore.values.size).toBe(0);
  });

  it('degrades safely when storage throws', () => {
    const throwingStore = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(readShellChromeCache(throwingStore)).toEqual({
      version: 1,
      vyBriefCollapsed: true,
      lastRouteKind: 'other',
    });
    expect(() => writeShellChromeCache({ vyBriefCollapsed: false }, throwingStore)).not.toThrow();
    expect(() => clearShellChromeCache(throwingStore)).not.toThrow();
    expect(() => reconcileShellCacheUser('user-1', { storage: throwingStore })).not.toThrow();
  });
});

describe('matched route skeletons & zero-CLS geometry (#11741)', () => {
  it('renders Settings PageSkeleton body="cards" as single-column max-w-4xl inside PageCanvas (no 2-col shift)', () => {
    const html = renderWithI18n(<PageSkeleton body="cards" />);
    expect(html).toContain('data-slot="page-canvas"');
    expect(html).toContain('max-w-4xl');
    expect(html).not.toContain('lg:grid-cols-2');
  });

  it('renders VyTasksRail skeleton while pending even when partial items arrived (prevents 2 -> 9 jump, #13280)', () => {
    const pendingEmptyHtml = renderWithI18n(
      <VyTasksRail filter="all" onFilterChange={() => {}} items={[]} isPending={true} />,
    );
    expect(pendingEmptyHtml).toContain('data-testid="vy-rail-skeleton"');
    expect(pendingEmptyHtml).not.toContain('data-testid="vy-rail-empty"');
    expect(pendingEmptyHtml).not.toContain('data-testid="vy-rail-count"');
    expect(pendingEmptyHtml).toContain('app-shell-scroll');

    const pendingPartialHtml = renderWithI18n(
      <VyTasksRail
        filter="all"
        onFilterChange={() => {}}
        tasks={[
          { id: 't1', title: 'Task 1', status: 'inProgress', timestamp: 'Today', sourceRecords: [], planSteps: [] },
          { id: 't2', title: 'Task 2', status: 'needsInput', timestamp: 'Today', sourceRecords: [], planSteps: [] },
        ]}
        isPending={true}
      />,
    );
    expect(pendingPartialHtml).toContain('data-testid="vy-rail-skeleton"');
    expect(pendingPartialHtml).not.toContain('data-testid="vy-rail-count"');
    expect(pendingPartialHtml).not.toContain('Task 1');

    const emptyHtml = renderWithI18n(
      <VyTasksRail filter="all" onFilterChange={() => {}} items={[]} isPending={false} />,
    );
    expect(emptyHtml).toContain('data-testid="vy-rail-empty"');
  });

  it('renders MessengerChannelSidebar skeleton while pending instead of flashing empty copy', () => {
    const pendingHtml = renderWithI18n(
      <MessengerChannelSidebar
        channels={[]}
        selectedChannelId={null}
        onSelectChannel={() => {}}
        onOpenCreateChannel={() => {}}
        onOpenStartDm={() => {}}
        canCreateChannel={true}
        isPending={true}
      />,
    );
    expect(pendingHtml).toContain('data-testid="messenger-channels-skeleton"');
    expect(pendingHtml).toContain('app-shell-scroll');
  });

  it('starts importing the router chunk in parallel with workspace auth boot', async () => {
    const events: string[] = [];
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    const bootPromise = bootApp({
      loadConfig: async () => ({ brandName: 'Ludy' }),
      ensureLocaleLoaded: async () => {},
      setBrandName: () => {},
      discardHostedLogin: () => {},
      renderServerUnreachable: () => {},
      bootWorkspaceAuthSession: async () => {
        events.push('auth-start');
        await authGate;
        events.push('auth-end');
      },
      importRouter: async () => {
        events.push('router-import-start');
        return { router: { id: 'parallel-router' } };
      },
      navigateToLogin: () => {},
      renderRouter: () => {
        events.push('render-router');
      },
      renderBootFailed: () => {},
    });

    // Wait a microtask tick so loadConfig settles and parallel tasks start.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContain('router-import-start');
    expect(events).toContain('auth-start');
    expect(events).not.toContain('auth-end');

    releaseAuth();
    await bootPromise;
    expect(events.at(-1)).toBe('render-router');
  });
});

describe('HTML no-cache headers and silent chunk reload (#14198)', () => {
  it('sets no-cache headers on HTML routes while keeping hashed assets immutable and connect-meta short-cached', () => {
    const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const cacheValue = (source: string) =>
      vercel.headers
        .find((rule) => rule.source === source)
        ?.headers.find((h) => h.key.toLowerCase() === 'cache-control')?.value;

    expect(cacheValue('/')).toBe('no-cache, no-store, must-revalidate');
    expect(cacheValue('/((?!assets/|favicon.svg).*)')).toBe('no-cache, no-store, must-revalidate');
    expect(cacheValue('/assets/h/(.*)')).toBe('public, max-age=31536000, immutable');
    expect(cacheValue('/assets/connect-meta.json')).toBe('public, max-age=300');
  });

  it('removes VersionBanner and avoids global vite:preloadError reloads on background intent preloads', () => {
    const routerSrc = readFileSync(new URL('../src/router.tsx', import.meta.url), 'utf8');
    const mainSrc = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
    const errorPageSrc = readFileSync(new URL('../src/components/app-error-page.tsx', import.meta.url), 'utf8');

    expect(routerSrc).not.toContain('VersionBanner');
    expect(routerSrc).not.toContain('version-banner');
    expect(mainSrc).not.toContain('vite:preloadError');
    expect(mainSrc).not.toContain('registerChunkReloadListener');
    expect(errorPageSrc).toContain('tryChunkReloadOnce');
    expect(errorPageSrc).toContain('isChunkLoadError');
  });
});
