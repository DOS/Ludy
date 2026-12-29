// SPDX-License-Identifier: AGPL-3.0-only
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import { ALL_NAV, isShellItemHidden, type NavItem } from '../src/lib/apps.ts';
import { installedItems } from '../src/lib/modules.ts';
import { reconcileShellCacheUser } from '../src/lib/shell-cache.ts';
import {
  APP_RAIL_PINS_STORAGE_PREFIX,
  appRailPinsStorageKey,
  clearAppRailPins,
  createAppRailPinSyncController,
  isCanonicalPinnablePath,
  readAppRailPins,
  reorderAppRailPin,
  replaceAppRailPins,
  resolvePinnedNavItems,
  subscribeAppRailPins,
  toggleAppRailPin,
  unpinAppRailItem,
  useAppRailPins,
  type AppRailPinsScope,
} from '../src/lib/app-rail-pins.ts';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
}

function SsrPinsProbe({ scope }: { scope: Omit<AppRailPinsScope, 'storage'> }) {
  const pins = useAppRailPins(scope);
  return createElement('div', { 'data-count': pins.length }, pins.join(','));
}

describe('app-rail-pins', () => {
  let mockStorage: ReturnType<typeof createMemoryStorage>;
  let storageListeners: Set<(event: StorageEvent) => void>;

  beforeEach(() => {
    mockStorage = createMemoryStorage();
    storageListeners = new Set();
    vi.stubGlobal('window', {
      localStorage: mockStorage,
      addEventListener: (type: string, listener: (event: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.add(listener);
      },
      removeEventListener: (type: string, listener: (event: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.delete(listener);
      },
    });
    clearAppRailPins();
  });

  afterEach(() => {
    clearAppRailPins();
    vi.unstubAllGlobals();
  });

  it('defaults to 0 pinned items and renders empty during SSR', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    expect(readAppRailPins(scope)).toEqual([]);
    toggleAppRailPin(scope, '/$slug/tasks');
    const html = renderToStaticMarkup(createElement(SsrPinsProbe, { scope }));
    expect(html).toBe('<div data-count="0"></div>');
  });

  it('pins and unpins sub-apps with no artificial 5-item cap and deduplicates', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    const eightSubApps: NavItem['to'][] = [
      '/$slug/tasks',
      '/$slug/projects',
      '/$slug/notes',
      '/$slug/meetings',
      '/$slug/social/inbox',
      '/$slug/deals',
      '/$slug/contacts',
      '/$slug/inbox',
    ];

    for (const path of eightSubApps) {
      toggleAppRailPin(scope, path);
    }
    expect(readAppRailPins(scope)).toEqual(eightSubApps);

    // Toggling an already-pinned item unpins it.
    toggleAppRailPin(scope, '/$slug/deals');
    expect(readAppRailPins(scope)).toEqual(eightSubApps.filter((p) => p !== '/$slug/deals'));

    // Dedicated unpin removes an item and is a no-op if absent.
    unpinAppRailItem(scope, '/$slug/tasks');
    unpinAppRailItem(scope, '/$slug/tasks');
    expect(readAppRailPins(scope)).toEqual(eightSubApps.filter((p) => p !== '/$slug/deals' && p !== '/$slug/tasks'));
  });

  it('strictly accepts only canonical org-relative sub-app NavItem.to paths', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    const invalidPaths = [
      'https://evil.example.com/phish',
      '//evil.example.com/phish',
      '/acme/tasks',
      '/$slug/settings',
      '/$slug/overview',
      '/$slug/../admin',
      '',
    ];

    for (const bad of invalidPaths) {
      expect(isCanonicalPinnablePath(bad), bad).toBe(false);
      toggleAppRailPin(scope, bad as NavItem['to']);
    }
    expect(readAppRailPins(scope)).toEqual([]);

    // Corrupt or tampered localStorage payload strips invalid and duplicate entries.
    const key = appRailPinsStorageKey(scope)!;
    mockStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        items: ['https://evil.com', '/$slug/tasks', '/$slug/tasks', '/$slug/settings', '/$slug/deals'],
      }),
    );
    expect(readAppRailPins(scope)).toEqual(['/$slug/tasks', '/$slug/deals']);
  });

  it('reorders pinned items up and down, respecting boundaries and hidden items', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    toggleAppRailPin(scope, '/$slug/tasks');
    toggleAppRailPin(scope, '/$slug/deals');
    toggleAppRailPin(scope, '/$slug/inbox');

    // Boundary no-ops.
    expect(reorderAppRailPin(scope, '/$slug/tasks', 'up')).toEqual(['/$slug/tasks', '/$slug/deals', '/$slug/inbox']);
    expect(reorderAppRailPin(scope, '/$slug/inbox', 'down')).toEqual(['/$slug/tasks', '/$slug/deals', '/$slug/inbox']);

    // Move up / down.
    expect(reorderAppRailPin(scope, '/$slug/inbox', 'up')).toEqual(['/$slug/tasks', '/$slug/inbox', '/$slug/deals']);
    expect(reorderAppRailPin(scope, '/$slug/tasks', 'down')).toEqual(['/$slug/inbox', '/$slug/tasks', '/$slug/deals']);

    // Skipping hidden items when visiblePaths is provided (e.g., middle item disabled by apps_off).
    const visibleOnly = new Set<string>(['/$slug/inbox', '/$slug/deals']);
    expect(reorderAppRailPin(scope, '/$slug/deals', 'up', visibleOnly)).toEqual([
      '/$slug/deals',
      '/$slug/inbox',
      '/$slug/tasks',
    ]);
  });

  it('isolates pinned items per user and per org and wipes on user switch', () => {
    const u1OrgA = { orgId: 'org-a', userId: 'user-1' };
    const u1OrgB = { orgId: 'org-b', userId: 'user-1' };
    const u2OrgA = { orgId: 'org-a', userId: 'user-2' };

    toggleAppRailPin(u1OrgA, '/$slug/tasks');
    toggleAppRailPin(u1OrgB, '/$slug/deals');
    toggleAppRailPin(u2OrgA, '/$slug/inbox');

    expect(readAppRailPins(u1OrgA)).toEqual(['/$slug/tasks']);
    expect(readAppRailPins(u1OrgB)).toEqual(['/$slug/deals']);
    expect(readAppRailPins(u2OrgA)).toEqual(['/$slug/inbox']);

    // Switching authenticated user via reconcileShellCacheUser wipes persisted pins.
    reconcileShellCacheUser('user-1', { onUserSwitch: () => clearAppRailPins() });
    expect(readAppRailPins(u1OrgA)).toEqual(['/$slug/tasks']);
    const switched = reconcileShellCacheUser('user-2', { onUserSwitch: () => clearAppRailPins() });
    expect(switched).toBe(true);
    expect(readAppRailPins(u1OrgA)).toEqual([]);
    expect(readAppRailPins(u1OrgB)).toEqual([]);
    expect(readAppRailPins(u2OrgA)).toEqual([]);
  });

  it('filters pinned items against apps_off, role visibility, and isGlobalPack without losing saved prefs', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    toggleAppRailPin(scope, '/$slug/projects');
    toggleAppRailPin(scope, '/$slug/deals');
    toggleAppRailPin(scope, '/$slug/hr/employees');
    toggleAppRailPin(scope, '/$slug/vat');

    const allModules = Object.keys(MODULE_SCREENS);
    const fullManagerNav = installedItems(allModules, ALL_NAV).filter(
      (n) => !isShellItemHidden(n, { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: false }),
    );
    expect(resolvePinnedNavItems(readAppRailPins(scope), fullManagerNav).map((i) => i.to)).toEqual([
      '/$slug/projects',
      '/$slug/deals',
      '/$slug/hr/employees',
      '/$slug/vat',
    ]);

    // Turn off crm module (apps_off), downgrade role to member (hides HR employees), and enable Global Pack (hides VN VAT).
    const restrictedModules = allModules.filter((m) => m !== 'crm');
    const restrictedMemberNav = installedItems(restrictedModules, ALL_NAV).filter(
      (n) => !isShellItemHidden(n, { manager: false, hrMember: true, showAiConnections: false, isGlobalPack: true }),
    );
    expect(resolvePinnedNavItems(readAppRailPins(scope), restrictedMemberNav).map((i) => i.to)).toEqual([
      '/$slug/projects',
    ]);

    // Saved preferences remain intact when modules/permissions return.
    expect(readAppRailPins(scope)).toEqual(['/$slug/projects', '/$slug/deals', '/$slug/hr/employees', '/$slug/vat']);
  });

  it('unconditionally suppresses promoted standalone app pins from resolvePinnedNavItems and strips them on outgoing sync writes (#13691)', async () => {
    const allModules = Object.keys(MODULE_SCREENS);
    const fullManagerNav = installedItems(allModules, ALL_NAV).filter(
      (n) => !isShellItemHidden(n, { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: false }),
    );
    const legacyMixed: NavItem['to'][] = [
      '/$slug/mail',
      '/$slug/calendar',
      '/$slug/meetings',
      '/$slug/tasks',
      '/$slug/notes',
      '/$slug/deals',
      '/$slug/sales-invoices',
      '/$slug/projects',
    ];
    expect(resolvePinnedNavItems(legacyMixed, fullManagerNav).map((i) => i.to)).toEqual([
      '/$slug/deals',
      '/$slug/sales-invoices',
      '/$slug/projects',
    ]);

    const sent: string[][] = [];
    const scope = { orgId: 'org-dedup', userId: 'user-1' };
    const controller = createAppRailPinSyncController({
      saveToServer: async (_slug, paths) => {
        sent.push(paths);
        return { pinnedPaths: paths, updatedAt: '2026-12-29T00:00:00.000Z' };
      },
    });
    controller.setActiveScope('user-1:org-dedup');
    controller.onServerData(scope, 'user-1:org-dedup', 'org-dedup', {
      pinnedPaths: ['/$slug/mail', '/$slug/deals', '/$slug/future-screen'],
      updatedAt: '2026-12-29T00:00:00.000Z',
    });
    // Unpinning legacy mail cleans it from Postgres while preserving Business Suite pins and genuine unknownServerPaths.
    controller.applyEdit(scope, 'user-1:org-dedup', 'org-dedup', { type: 'unpin', to: '/$slug/mail' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(sent).toEqual([['/$slug/deals', '/$slug/future-screen']]);
  });

  it('syncs changes across tabs via window storage events', () => {
    const scope = { orgId: 'org-1', userId: 'user-1' };
    const key = appRailPinsStorageKey(scope)!;
    const listener = vi.fn();
    const unsubscribe = subscribeAppRailPins(scope, listener);

    mockStorage.setItem(key, JSON.stringify({ version: 1, items: ['/$slug/social/inbox'] }));
    for (const onStorage of storageListeners) {
      onStorage({
        key,
        newValue: mockStorage.getItem(key),
        storageArea: mockStorage,
      } as unknown as StorageEvent);
    }

    expect(listener).toHaveBeenCalledTimes(1);
    expect(readAppRailPins(scope)).toEqual(['/$slug/social/inbox']);

    // Unrelated storage key does not trigger listener.
    for (const onStorage of storageListeners) {
      onStorage({
        key: 'unrelated-key',
        newValue: '1',
        storageArea: mockStorage,
      } as unknown as StorageEvent);
    }
    expect(listener).toHaveBeenCalledTimes(1);

    // Full storage clear (key === null) notifies listeners and resets snapshot.
    mockStorage.clear();
    for (const onStorage of storageListeners) {
      onStorage({
        key: null,
        newValue: null,
        storageArea: mockStorage,
      } as unknown as StorageEvent);
    }
    expect(listener).toHaveBeenCalledTimes(2);
    expect(readAppRailPins(scope)).toEqual([]);

    unsubscribe();
    expect(storageListeners.size).toBe(0);
  });

  it('falls back to in-memory state when localStorage.setItem throws', () => {
    const scope = { orgId: 'org-quota', userId: 'user-1' };
    const failingStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
    };
    const scoped = { ...scope, storage: failingStorage };
    expect(toggleAppRailPin(scoped, '/$slug/tasks')).toEqual(['/$slug/tasks']);
    expect(readAppRailPins(scoped)).toEqual(['/$slug/tasks']);
    expect(APP_RAIL_PINS_STORAGE_PREFIX).toBe('ludy-app-rail-pins-v1:');
  });

  it('replaces cached pins from server hydration without notifying when unchanged (#12196)', () => {
    const scope = { orgId: 'org-sync', userId: 'user-1' };
    const listener = vi.fn();
    const unsubscribe = subscribeAppRailPins(scope, listener);

    expect(replaceAppRailPins(scope, ['/$slug/deals', 'https://evil.example', '/$slug/tasks', '/$slug/deals'])).toEqual([
      '/$slug/deals',
      '/$slug/tasks',
    ]);
    expect(listener).toHaveBeenCalledTimes(1);

    // Identical replacement is a no-op and does not fire listeners.
    expect(replaceAppRailPins(scope, ['/$slug/deals', '/$slug/tasks'])).toEqual(['/$slug/deals', '/$slug/tasks']);
    expect(listener).toHaveBeenCalledTimes(1);

    // Server clearing pins to empty array clears localStorage and notifies.
    expect(replaceAppRailPins(scope, [])).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('serializes rapid edits, queues idempotent pre-hydration edits, guards A->null->B switches, flushes on return, and retries dirty saves (#12196)', async () => {
    const scopeA = { orgId: 'org-a', userId: 'user-1' };
    const scopeB = { orgId: 'org-b', userId: 'user-1' };
    const deferreds: Array<{
      resolve: (v: { pinnedPaths: string[]; updatedAt: string }) => void;
      reject: (e: Error) => void;
    }> = [];
    const sentPayloads: Array<{ slug: string; paths: string[] }> = [];
    const savedCallbacks: Array<{ scopeKey: string; slug: string; paths: string[] }> = [];

    const controller = createAppRailPinSyncController({
      saveToServer: (slug, paths) => {
        sentPayloads.push({ slug, paths });
        return new Promise((resolve, reject) => {
          deferreds.push({ resolve, reject });
        });
      },
      onServerSaved: (scopeKey, slug, saved) => {
        savedCallbacks.push({ scopeKey, slug, paths: saved.pinnedPaths });
      },
    });

    // 1. Pre-hydration toggle on a new device queues idempotent 'pin' intent so replaying on server data that already has it never inverts.
    controller.setActiveScope('user-1:org-a');
    controller.applyEdit(scopeA, 'user-1:org-a', 'org-a', { type: 'toggle', to: '/$slug/sales-invoices' });
    controller.applyEdit(scopeA, 'user-1:org-a', 'org-a', { type: 'toggle', to: '/$slug/deals' });
    expect(sentPayloads).toEqual([]);
    controller.onServerData(scopeA, 'user-1:org-a', 'org-a', {
      pinnedPaths: ['/$slug/sales-invoices', '/$slug/future-screen'],
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(readAppRailPins(scopeA)).toEqual(['/$slug/sales-invoices', '/$slug/deals']);
    expect(sentPayloads).toEqual([{ slug: 'org-a', paths: ['/$slug/sales-invoices', '/$slug/deals', '/$slug/future-screen'] }]);

    // 2. Rapid edits while save is in flight coalesce into one pending save.
    controller.applyEdit(scopeA, 'user-1:org-a', 'org-a', { type: 'toggle', to: '/$slug/inbox' });
    controller.applyEdit(scopeA, 'user-1:org-a', 'org-a', { type: 'reorder', to: '/$slug/inbox', direction: 'up' });
    expect(sentPayloads).toHaveLength(1);

    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // 3. Switching A -> null -> B before A's save resolves prevents A from flushing into B or publishing to B's cache.
    controller.setActiveScope(null);
    deferreds.shift()!.resolve({ pinnedPaths: sentPayloads[0]!.paths, updatedAt: '2026-12-23T00:00:01.000Z' });
    await flush();
    expect(savedCallbacks).toEqual([]);
    expect(sentPayloads).toHaveLength(1); // Did NOT flush while activeScope is null.

    controller.setActiveScope('user-1:org-b');
    controller.onServerData(scopeB, 'user-1:org-b', 'org-b', {
      pinnedPaths: ['/$slug/contacts'],
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(readAppRailPins(scopeB)).toEqual(['/$slug/contacts']);

    // 4. Returning to A flushes the stranded pending payload cleanly with org-a's slug.
    controller.setActiveScope('user-1:org-a');
    controller.onServerData(scopeA, 'user-1:org-a', 'org-a', {
      pinnedPaths: ['/$slug/sales-invoices', '/$slug/deals'],
      updatedAt: '2026-12-23T00:00:01.000Z',
    });
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]).toEqual({
      slug: 'org-a',
      paths: ['/$slug/sales-invoices', '/$slug/inbox', '/$slug/deals', '/$slug/future-screen'],
    });

    // 5. Failed save marks scope dirty in localStorage (preserving unknown server paths) and retries on next onServerData.
    deferreds.shift()!.reject(new Error('503 Service Unavailable'));
    await flush();
    controller.onServerData(scopeA, 'user-1:org-a', 'org-a', {
      pinnedPaths: ['/$slug/sales-invoices'],
      updatedAt: '2026-12-23T00:00:01.000Z',
    });
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[2]).toEqual({
      slug: 'org-a',
      paths: ['/$slug/sales-invoices', '/$slug/inbox', '/$slug/deals', '/$slug/future-screen'],
    });
    deferreds.shift()!.resolve({ pinnedPaths: sentPayloads[2]!.paths, updatedAt: '2026-12-23T00:00:03.000Z' });
    await flush();
    expect(savedCallbacks).toEqual([{ scopeKey: 'user-1:org-a', slug: 'org-a', paths: sentPayloads[2]!.paths }]);
  });

  it('persists unsent edits across reload (mid-save) and clears queuedOps on dirty retry without re-applying on sign-out (#12196)', async () => {
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const scope = { orgId: 'org-c', userId: 'user-9' };
    const key = appRailPinsStorageKey(scope)!;
    const deferreds: Array<{
      resolve: (v: { pinnedPaths: string[]; updatedAt: string }) => void;
      reject: (e: Error) => void;
    }> = [];
    const sent: string[][] = [];

    // Seed persisted dirty payload from a prior failed/mid-flight save before reload.
    mockStorage.setItem(key, JSON.stringify({ version: 1, items: ['/$slug/sales-invoices', '/$slug/deals'] }));
    mockStorage.setItem(`${key}:dirty`, JSON.stringify(['/$slug/sales-invoices', '/$slug/deals']));

    const controller = createAppRailPinSyncController({
      saveToServer: (_slug, paths) => {
        sent.push(paths);
        return new Promise((resolve, reject) => {
          deferreds.push({ resolve, reject });
        });
      },
    });
    controller.setActiveScope('user-9:org-c');

    // Pre-hydration reorder on top of dirty reload must apply ONCE, not replay again after retry succeeds.
    controller.applyEdit(scope, 'user-9:org-c', 'org-c', { type: 'reorder', to: '/$slug/deals', direction: 'up' });
    controller.onServerData(scope, 'user-9:org-c', 'org-c', {
      pinnedPaths: ['/$slug/sales-invoices'],
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    expect(sent).toEqual([['/$slug/deals', '/$slug/sales-invoices']]);

    deferreds.shift()!.resolve({ pinnedPaths: ['/$slug/deals', '/$slug/sales-invoices'], updatedAt: '2026-12-23T00:00:02.000Z' });
    await flush();

    // Subsequent onServerData with the saved result must NOT replay the old reorder again.
    controller.onServerData(scope, 'user-9:org-c', 'org-c', {
      pinnedPaths: ['/$slug/deals', '/$slug/sales-invoices'],
      updatedAt: '2026-12-23T00:00:02.000Z',
    });
    expect(sent).toHaveLength(1);
    expect(readAppRailPins(scope)).toEqual(['/$slug/deals', '/$slug/sales-invoices']);

    // Reload mid-save: unsaved edit is already persisted in :dirty before request resolves, so a new controller retries it.
    controller.applyEdit(scope, 'user-9:org-c', 'org-c', { type: 'toggle', to: '/$slug/inbox' });
    expect(sent).toHaveLength(2);
    expect(mockStorage.getItem(`${key}:dirty`)).toBe(JSON.stringify(['/$slug/deals', '/$slug/sales-invoices', '/$slug/inbox']));

    // Sign out (clearAppRailPins) while save is in flight — late rejection must NOT write :dirty or wipe server on next sign-in.
    clearAppRailPins();
    deferreds.shift()!.reject(new Error('401 during sign-out'));
    await flush();
    expect(mockStorage.getItem(`${key}:dirty`)).toBeNull();

    // On next sign-in, server data hydrates cleanly without pushing [].
    controller.onServerData(scope, 'user-9:org-c', 'org-c', {
      pinnedPaths: ['/$slug/deals', '/$slug/sales-invoices'],
      updatedAt: '2026-12-23T00:00:02.000Z',
    });
    expect(sent).toHaveLength(2);
    expect(readAppRailPins(scope)).toEqual(['/$slug/deals', '/$slug/sales-invoices']);
  });

  it('persists pre-hydration queuedOps across reload and replays once on hydration (#12196)', async () => {
    const scope = { orgId: 'org-d', userId: 'user-10' };
    const key = appRailPinsStorageKey(scope)!;
    const sent: string[][] = [];

    const firstController = createAppRailPinSyncController({
      saveToServer: async (_slug, paths) => {
        sent.push(paths);
        return { pinnedPaths: paths, updatedAt: '2026-12-23T00:00:05.000Z' };
      },
    });
    firstController.setActiveScope('user-10:org-d');
    // Edit before navPrefs.get finishes, then simulate page reload (new controller instance).
    firstController.applyEdit(scope, 'user-10:org-d', 'org-d', { type: 'toggle', to: '/$slug/deals' });
    expect(mockStorage.getItem(`${key}:ops`)).toBe(JSON.stringify([{ type: 'pin', to: '/$slug/deals' }]));

    const reloadedController = createAppRailPinSyncController({
      saveToServer: async (_slug, paths) => {
        sent.push(paths);
        return { pinnedPaths: paths, updatedAt: '2026-12-23T00:00:06.000Z' };
      },
    });
    reloadedController.setActiveScope('user-10:org-d');
    reloadedController.onServerData(scope, 'user-10:org-d', 'org-d', {
      pinnedPaths: ['/$slug/sales-invoices'],
      updatedAt: '2026-12-23T00:00:01.000Z',
    });
    expect(readAppRailPins(scope)).toEqual(['/$slug/sales-invoices', '/$slug/deals']);
    expect(sent).toEqual([['/$slug/sales-invoices', '/$slug/deals']]);
    expect(mockStorage.getItem(`${key}:ops`)).toBeNull();
  });
});
