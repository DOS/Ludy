// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  APP_RAIL_ORDER_STORAGE_PREFIX,
  appRailOrderStorageKey,
  applyAppRailOrder,
  mergeVisibleAppRailOrder,
  moveAppRailId,
  readAppRailCollapsed,
  readAppRailOrder,
  reorderAppRailIds,
  resetAppRailCollapsed,
  resetAppRailOrder,
  setAppRailCollapsed,
  setAppRailOrder,
  subscribeAppRailOrder,
  useAppRailCollapsed,
  useAppRailOrder,
} from '../src/lib/app-rail-prefs.ts';
import type { AppId } from '../src/lib/apps.ts';

function TestComponent() {
  const [collapsed] = useAppRailCollapsed();
  return <div data-collapsed={String(collapsed)} />;
}

function TestOrderComponent({ orgKey, apps }: { orgKey: string; apps: ReadonlyArray<{ id: AppId }> }) {
  const { orderedApps, hasCustomOrder } = useAppRailOrder(orgKey, apps);
  return (
    <div
      data-order={orderedApps.map((a) => a.id).join(',')}
      data-custom={String(hasCustomOrder)}
    />
  );
}

describe('app-rail-prefs', () => {
  let store: Map<string, string>;
  let storageListeners: Set<(event: StorageEvent) => void>;

  beforeEach(() => {
    store = new Map<string, string>();
    storageListeners = new Set();
    vi.stubGlobal('window', {
      localStorage: {
        get length() {
          return store.size;
        },
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
        clear: () => store.clear(),
      },
      addEventListener: vi.fn((type: string, cb: (event: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.add(cb);
      }),
      removeEventListener: vi.fn((type: string, cb: (event: StorageEvent) => void) => {
        if (type === 'storage') storageListeners.delete(cb);
      }),
      matchMedia: vi.fn(),
    });
    resetAppRailCollapsed();
    resetAppRailOrder();
  });

  afterEach(() => {
    resetAppRailCollapsed();
    resetAppRailOrder();
    vi.unstubAllGlobals();
  });

  it('reads 1 as true and 0 as false from localStorage', () => {
    store.set('ludy-app-rail-collapsed', '0');
    expect(readAppRailCollapsed()).toBe(false);

    store.set('ludy-app-rail-collapsed', '1');
    expect(readAppRailCollapsed()).toBe(true);
  });

  it('writes to localStorage when setAppRailCollapsed is called', () => {
    setAppRailCollapsed(false);
    expect(store.get('ludy-app-rail-collapsed')).toBe('0');

    setAppRailCollapsed(true);
    expect(store.get('ludy-app-rail-collapsed')).toBe('1');
  });

  it('SSR render uses true as default getServerSnapshot value', () => {
    store.set('ludy-app-rail-collapsed', '0');
    const html = renderToStaticMarkup(<TestComponent />);
    expect(html).toBe('<div data-collapsed="true"></div>');
  });

  it('builds org-scoped storage keys safely', () => {
    expect(appRailOrderStorageKey('acme')).toBe(`${APP_RAIL_ORDER_STORAGE_PREFIX}acme`);
    expect(appRailOrderStorageKey('  acme  ')).toBe(`${APP_RAIL_ORDER_STORAGE_PREFIX}acme`);
    expect(appRailOrderStorageKey('')).toBeNull();
    expect(appRailOrderStorageKey('   ')).toBeNull();
    expect(appRailOrderStorageKey(null)).toBeNull();
  });

  it('applyAppRailOrder merges saved order, appends newly installed apps, and ignores unknown or removed IDs', () => {
    const installed: Array<{ id: AppId; label: string }> = [
      { id: 'messenger', label: 'Chat' },
      { id: 'teamwork', label: 'Teamwork' },
      { id: 'finance', label: 'Finance' },
      { id: 'crm', label: 'CRM' },
    ];

    // Saved order moves finance first, includes a removed app ('hr') and a duplicate, and omits newly installed 'crm'.
    const ordered = applyAppRailOrder(installed, ['finance', 'hr', 'messenger', 'finance']);
    expect(ordered.map((a) => a.id)).toEqual(['finance', 'messenger', 'teamwork', 'crm']);

    // Empty saved order preserves default order.
    expect(applyAppRailOrder(installed, []).map((a) => a.id)).toEqual([
      'messenger',
      'teamwork',
      'finance',
      'crm',
    ]);
  });

  it('reorderAppRailIds supports before and after insertion in both directions', () => {
    const ids: AppId[] = ['messenger', 'teamwork', 'finance', 'crm'];

    expect(reorderAppRailIds(ids, 'messenger', 'finance', 'before')).toEqual([
      'teamwork',
      'messenger',
      'finance',
      'crm',
    ]);
    expect(reorderAppRailIds(ids, 'messenger', 'finance', 'after')).toEqual([
      'teamwork',
      'finance',
      'messenger',
      'crm',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'teamwork', 'before')).toEqual([
      'messenger',
      'crm',
      'teamwork',
      'finance',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'teamwork', 'after')).toEqual([
      'messenger',
      'teamwork',
      'crm',
      'finance',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'crm', 'before')).toEqual(ids);
    expect(reorderAppRailIds(ids, 'sign', 'crm', 'before')).toEqual(ids);
  });

  it('moveAppRailId steps one slot up or down and clamps at list boundaries', () => {
    const ids: AppId[] = ['messenger', 'teamwork', 'finance'];

    expect(moveAppRailId(ids, 'messenger', 'up')).toEqual(ids);
    expect(moveAppRailId(ids, 'finance', 'down')).toEqual(ids);
    expect(moveAppRailId(ids, 'finance', 'up')).toEqual(['messenger', 'finance', 'teamwork']);
    expect(moveAppRailId(ids, 'messenger', 'down')).toEqual(['teamwork', 'messenger', 'finance']);
    expect(moveAppRailId(ids, 'sign', 'up')).toEqual(ids);
  });

  it('persists app order per organization and ignores malformed JSON or unknown app IDs', () => {
    setAppRailOrder('acme', ['finance', 'teamwork']);
    setAppRailOrder('beta', ['crm', 'messenger']);

    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['finance', 'teamwork']));
    expect(readAppRailOrder('acme')).toEqual(['finance', 'teamwork']);
    expect(readAppRailOrder('beta')).toEqual(['crm', 'messenger']);

    // Malformed JSON and non-array payloads degrade safely to empty order.
    store.set('ludy-app-rail-order:acme', '{not-json');
    expect(readAppRailOrder('acme')).toEqual([]);
    store.set('ludy-app-rail-order:acme', JSON.stringify({ order: ['finance'] }));
    expect(readAppRailOrder('acme')).toEqual([]);

    // Unknown IDs, non-strings, and duplicates are stripped cleanly.
    store.set('ludy-app-rail-order:acme', JSON.stringify(['unknown-app', 123, 'crm', 'crm', 'finance']));
    expect(readAppRailOrder('acme')).toEqual(['crm', 'finance']);

    // Single-org reset keeps other org intact; full reset clears all orgs.
    resetAppRailOrder('acme');
    expect(store.has('ludy-app-rail-order:acme')).toBe(false);
    expect(readAppRailOrder('beta')).toEqual(['crm', 'messenger']);

    resetAppRailOrder();
    expect(store.has('ludy-app-rail-order:beta')).toBe(false);
    expect(readAppRailOrder('beta')).toEqual([]);
  });

  it('falls back to in-memory order when localStorage throws and syncs across tabs on storage events', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAppRailOrder('acme', listener);

    // Cross-tab update notifies subscribers and refreshes snapshot.
    store.set('ludy-app-rail-order:acme', JSON.stringify(['finance', 'teamwork']));
    for (const cb of storageListeners) {
      cb({ key: 'ludy-app-rail-order:acme', storageArea: window.localStorage } as StorageEvent);
    }
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readAppRailOrder('acme')).toEqual(['finance', 'teamwork']);

    // Storage failure on write keeps the new order in memory without reverting to stale getItem values.
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    setAppRailOrder('acme', ['crm', 'finance']);
    expect(readAppRailOrder('acme')).toEqual(['crm', 'finance']);

    unsubscribe();
  });

  it('mergeVisibleAppRailOrder preserves temporarily hidden app positions across visible reorders', () => {
    const saved: AppId[] = ['hr', 'finance', 'teamwork', 'crm'];
    // Hide 'hr' and reorder visible apps to ['finance', 'crm', 'teamwork'].
    const merged = mergeVisibleAppRailOrder(saved, ['finance', 'crm', 'teamwork']);
    expect(merged).toEqual(['hr', 'finance', 'crm', 'teamwork']);

    // When 'hr' becomes visible again, it remains in slot 0.
    const restored = applyAppRailOrder(
      [{ id: 'teamwork' }, { id: 'finance' }, { id: 'crm' }, { id: 'hr' }],
      merged,
    );
    expect(restored.map((a) => a.id)).toEqual(['hr', 'finance', 'crm', 'teamwork']);
  });

  it('SSR useAppRailOrder uses default app order for getServerSnapshot', () => {
    store.set('ludy-app-rail-order:acme', JSON.stringify(['finance', 'teamwork']));
    const html = renderToStaticMarkup(
      <TestOrderComponent orgKey="acme" apps={[{ id: 'teamwork' }, { id: 'finance' }]} />,
    );
    expect(html).toBe('<div data-order="teamwork,finance" data-custom="false"></div>');
  });
});
