// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  APP_RAIL_COMPACT_WIDTH,
  APP_RAIL_EXPANDED_DEFAULT_WIDTH,
  APP_RAIL_EXPANDED_MAX_WIDTH,
  APP_RAIL_EXPANDED_MIN_WIDTH,
  APP_RAIL_HIDDEN_STORAGE_PREFIX,
  APP_RAIL_ORDER_STORAGE_PREFIX,
  APP_RAIL_V2_MIGRATED_STORAGE_PREFIX,
  APP_RAIL_WIDTH_STORAGE_KEY,
  appRailHiddenStorageKey,
  appRailOrderStorageKey,
  appRailV2MigratedStorageKey,
  applyAppRailOrder,
  clampAppRailExpandedWidth,
  mergeVisibleAppRailOrder,
  migrateAppRailPrefsV2,
  moveAppRailId,
  readAppRailCollapsed,
  readAppRailHidden,
  readAppRailOrder,
  readAppRailWidth,
  reorderAppRailIds,
  resetAppRailCollapsed,
  resetAppRailHidden,
  resetAppRailOrder,
  resetAppRailV2Migrated,
  resetAppRailWidth,
  resolveAppRailDragSnap,
  setAppRailCollapsed,
  setAppRailHidden,
  setAppRailOrder,
  setAppRailWidth,
  subscribeAppRailHidden,
  subscribeAppRailOrder,
  toggleAppRailHidden,
  useAppRailCollapsed,
  useAppRailHidden,
  useAppRailOrder,
  useAppRailWidth,
} from '../src/lib/app-rail-prefs.ts';
import type { AppId } from '../src/lib/apps.ts';

function TestComponent() {
  const [collapsed] = useAppRailCollapsed();
  return <div data-collapsed={String(collapsed)} />;
}

function TestWidthComponent() {
  const [width] = useAppRailWidth();
  return <div data-width={String(width)} />;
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

function TestHiddenComponent({ orgKey }: { orgKey: string | null }) {
  const { hiddenIds, hasHiddenApps } = useAppRailHidden(orgKey);
  return (
    <div
      data-hidden={hiddenIds.join(',')}
      data-has-hidden={String(hasHiddenApps)}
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
    resetAppRailWidth();
    resetAppRailOrder();
    resetAppRailHidden();
  });

  afterEach(() => {
    resetAppRailCollapsed();
    resetAppRailWidth();
    resetAppRailOrder();
    resetAppRailHidden();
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
      { id: 'work', label: 'Work' },
      { id: 'finance', label: 'Finance' },
      { id: 'crm', label: 'CRM' },
    ];

    // Saved order moves finance first, includes a removed app ('hr') and a duplicate, and omits newly installed 'crm'.
    const ordered = applyAppRailOrder(installed, ['finance', 'hr', 'messenger', 'finance']);
    expect(ordered.map((a) => a.id)).toEqual(['finance', 'messenger', 'work', 'crm']);

    // Empty saved order preserves default order.
    expect(applyAppRailOrder(installed, []).map((a) => a.id)).toEqual([
      'messenger',
      'work',
      'finance',
      'crm',
    ]);
  });

  it('reorderAppRailIds supports before and after insertion in both directions', () => {
    const ids: AppId[] = ['messenger', 'work', 'finance', 'crm'];

    expect(reorderAppRailIds(ids, 'messenger', 'finance', 'before')).toEqual([
      'work',
      'messenger',
      'finance',
      'crm',
    ]);
    expect(reorderAppRailIds(ids, 'messenger', 'finance', 'after')).toEqual([
      'work',
      'finance',
      'messenger',
      'crm',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'work', 'before')).toEqual([
      'messenger',
      'crm',
      'work',
      'finance',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'work', 'after')).toEqual([
      'messenger',
      'work',
      'crm',
      'finance',
    ]);
    expect(reorderAppRailIds(ids, 'crm', 'crm', 'before')).toEqual(ids);
    expect(reorderAppRailIds(ids, 'sign', 'crm', 'before')).toEqual(ids);
  });

  it('moveAppRailId steps one slot up or down and clamps at list boundaries', () => {
    const ids: AppId[] = ['messenger', 'work', 'finance'];

    expect(moveAppRailId(ids, 'messenger', 'up')).toEqual(ids);
    expect(moveAppRailId(ids, 'finance', 'down')).toEqual(ids);
    expect(moveAppRailId(ids, 'finance', 'up')).toEqual(['messenger', 'finance', 'work']);
    expect(moveAppRailId(ids, 'messenger', 'down')).toEqual(['work', 'messenger', 'finance']);
    expect(moveAppRailId(ids, 'sign', 'up')).toEqual(ids);
  });

  it('persists app order per organization and ignores malformed JSON or unknown app IDs', () => {
    setAppRailOrder('acme', ['finance', 'work']);
    setAppRailOrder('beta', ['crm', 'messenger']);

    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['finance', 'work']));
    expect(readAppRailOrder('acme')).toEqual(['finance', 'work']);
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
    store.set('ludy-app-rail-order:acme', JSON.stringify(['finance', 'work']));
    for (const cb of storageListeners) {
      cb({ key: 'ludy-app-rail-order:acme', storageArea: window.localStorage } as StorageEvent);
    }
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readAppRailOrder('acme')).toEqual(['finance', 'work']);

    // Storage failure on write keeps the new order in memory without reverting to stale getItem values.
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    setAppRailOrder('acme', ['crm', 'finance']);
    expect(readAppRailOrder('acme')).toEqual(['crm', 'finance']);

    unsubscribe();
  });

  it('mergeVisibleAppRailOrder preserves temporarily hidden app positions across visible reorders', () => {
    const saved: AppId[] = ['hr', 'finance', 'work', 'crm'];
    // Hide 'hr' and reorder visible apps to ['finance', 'crm', 'work'].
    const merged = mergeVisibleAppRailOrder(saved, ['finance', 'crm', 'work']);
    expect(merged).toEqual(['hr', 'finance', 'crm', 'work']);

    // When 'hr' becomes visible again, it remains in slot 0.
    const restored = applyAppRailOrder(
      [{ id: 'work' }, { id: 'finance' }, { id: 'crm' }, { id: 'hr' }],
      merged,
    );
    expect(restored.map((a) => a.id)).toEqual(['hr', 'finance', 'crm', 'work']);
  });

  it('SSR useAppRailOrder uses default app order for getServerSnapshot', () => {
    store.set('ludy-app-rail-order:acme', JSON.stringify(['finance', 'work']));
    const html = renderToStaticMarkup(
      <TestOrderComponent orgKey="acme" apps={[{ id: 'work' }, { id: 'finance' }]} />,
    );
    expect(html).toBe('<div data-order="work,finance" data-custom="false"></div>');
  });

  it('migrates legacy teamwork order immediately and holds hidden expansion until orgId-scoped legacy pins are passed (#13691)', () => {
    store.set('ludy-app-rail-order:acme', JSON.stringify(['finance', 'teamwork', 'crm']));
    store.set('ludy-app-rail-hidden:acme', JSON.stringify(['hr', 'teamwork']));
    // Real pin keys end in orgId (not slug 'acme').
    store.set('ludy-app-rail-pins-v1:userfp1234:org-uuid-1234', JSON.stringify({ version: 1, items: ['/$slug/mail', '/$slug/notes'] }));

    // Reading order before orgId pin scope is known expands order immediately,
    // holds hidden teamwork expansion, and does NOT write the v2 marker yet.
    expect(readAppRailOrder('acme')).toEqual(['finance', 'mail', 'calendar', 'meetings', 'work', 'notes', 'crm']);
    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['finance', 'mail', 'calendar', 'meetings', 'work', 'notes', 'crm']));
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['hr', 'teamwork']));
    expect(store.has(appRailV2MigratedStorageKey('acme')!)).toBe(false);

    // Once the verified { orgId, userId } scope supplies legacyPinnedPaths, hidden expands
    // while keeping mail and notes visible, and writes the v2 marker.
    expect(migrateAppRailPrefsV2('acme', { legacyPinnedPaths: ['/$slug/mail', '/$slug/notes'] })).toBe(true);
    expect(readAppRailHidden('acme')).toEqual(['hr', 'calendar', 'meetings', 'work']);
    expect(store.get(appRailV2MigratedStorageKey('acme')!)).toBe('1');
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['hr', 'calendar', 'meetings', 'work']));

    // Marker prevents re-running migration if a subsequent write injects unknown strings.
    store.set('ludy-app-rail-order:acme', JSON.stringify(['crm', 'teamwork']));
    expect(migrateAppRailPrefsV2('acme', { legacyPinnedPaths: [] })).toBe(false);
    expect(readAppRailOrder('acme')).toEqual(['crm']);

    // Explicit reset clears the v2 marker for cleanup on logout / user switch.
    resetAppRailV2Migrated('acme');
    expect(store.has(`${APP_RAIL_V2_MIGRATED_STORAGE_PREFIX}acme`)).toBe(false);
  });

  it('preserves unmigrated hidden teamwork when toggling another app before org-scoped migration (#13691)', () => {
    store.set('ludy-app-rail-hidden:gamma', JSON.stringify(['teamwork']));
    toggleAppRailHidden('gamma', 'finance');
    expect(readAppRailHidden('gamma')).toEqual(['finance']);
    expect(store.get('ludy-app-rail-hidden:gamma')).toBe(JSON.stringify(['finance', 'teamwork']));
    expect(store.has(appRailV2MigratedStorageKey('gamma')!)).toBe(false);

    expect(migrateAppRailPrefsV2('gamma', { legacyPinnedPaths: ['/$slug/mail'] })).toBe(true);
    expect(readAppRailHidden('gamma')).toEqual(['finance', 'calendar', 'meetings', 'work', 'notes']);
    expect(store.get(appRailV2MigratedStorageKey('gamma')!)).toBe('1');
  });

  it('sets v2 marker immediately on read when hidden has no legacy teamwork entry (#13691)', () => {
    store.set('ludy-app-rail-order:beta', JSON.stringify(['finance', 'teamwork']));
    store.set('ludy-app-rail-hidden:beta', JSON.stringify(['hr']));
    expect(readAppRailOrder('beta')).toEqual(['finance', 'mail', 'calendar', 'meetings', 'work', 'notes']);
    expect(store.get(appRailV2MigratedStorageKey('beta')!)).toBe('1');
  });

  it('fails closed on null/empty orgKey during v2 migration (#13691)', () => {
    store.set('ludy-app-rail-order:acme', JSON.stringify(['teamwork']));
    expect(migrateAppRailPrefsV2(null)).toBe(false);
    expect(migrateAppRailPrefsV2('')).toBe(false);
    expect(store.get('ludy-app-rail-order:acme')).toBe(JSON.stringify(['teamwork']));
  });

  it('builds org-scoped hidden-app storage keys safely and fails closed on empty/null orgKey (#13302)', () => {
    expect(appRailHiddenStorageKey('acme')).toBe(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}acme`);
    expect(appRailHiddenStorageKey('  acme  ')).toBe(`${APP_RAIL_HIDDEN_STORAGE_PREFIX}acme`);
    expect(appRailHiddenStorageKey('')).toBeNull();
    expect(appRailHiddenStorageKey('   ')).toBeNull();
    expect(appRailHiddenStorageKey(null)).toBeNull();

    // Fail-closed: null or empty orgKey never reads or writes localStorage.
    expect(setAppRailHidden(null, ['finance'])).toEqual([]);
    expect(toggleAppRailHidden('', 'finance')).toEqual([]);
    expect(readAppRailHidden(null)).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('persists unpinned AppIds per org, validates allowlist, toggles cleanly, and clears on reset (#13302)', () => {
    expect(readAppRailHidden('acme')).toEqual([]);

    expect(toggleAppRailHidden('acme', 'finance')).toEqual(['finance']);
    expect(toggleAppRailHidden('acme', 'hr')).toEqual(['finance', 'hr']);
    expect(store.get('ludy-app-rail-hidden:acme')).toBe(JSON.stringify(['finance', 'hr']));

    // Toggling an already hidden app re-pins it; emptying removes the storage key cleanly.
    expect(toggleAppRailHidden('acme', 'finance')).toEqual(['hr']);
    expect(toggleAppRailHidden('acme', 'hr')).toEqual([]);
    expect(store.has('ludy-app-rail-hidden:acme')).toBe(false);

    // Org isolation & strict allowlist validation (no unknown IDs, duplicates, or PII).
    setAppRailHidden('acme', ['crm', 'analytics']);
    setAppRailHidden('beta', ['sign']);
    expect(readAppRailHidden('acme')).toEqual(['crm', 'analytics']);
    expect(readAppRailHidden('beta')).toEqual(['sign']);

    store.set('ludy-app-rail-hidden:acme', '{bad-json');
    expect(readAppRailHidden('acme')).toEqual([]);
    store.set(
      'ludy-app-rail-hidden:acme',
      JSON.stringify(['owner@example.com', 'vy', 'marketing', 'marketing', 42, 'sign']),
    );
    expect(readAppRailHidden('acme')).toEqual(['marketing', 'sign']);

    // Fail-closed: explicit null or blank orgKey to resetAppRailOrder/resetAppRailHidden never wipes other orgs.
    setAppRailOrder('beta', ['crm', 'finance']);
    resetAppRailHidden(null);
    resetAppRailHidden('');
    resetAppRailHidden('   ');
    resetAppRailOrder(null);
    resetAppRailOrder('');
    resetAppRailOrder('   ');
    expect(readAppRailHidden('acme')).toEqual(['marketing', 'sign']);
    expect(readAppRailHidden('beta')).toEqual(['sign']);
    expect(readAppRailOrder('beta')).toEqual(['crm', 'finance']);

    // Single-org reset keeps other org intact; full reset (omitted orgKey) clears all orgs.
    resetAppRailHidden('acme');
    expect(store.has('ludy-app-rail-hidden:acme')).toBe(false);
    expect(readAppRailHidden('beta')).toEqual(['sign']);

    resetAppRailHidden();
    expect(store.has('ludy-app-rail-hidden:beta')).toBe(false);
    expect(readAppRailHidden('beta')).toEqual([]);
    resetAppRailOrder();
    expect(readAppRailOrder('beta')).toEqual([]);
  });

  it('syncs hidden apps across tabs on storage events and falls back to memory when localStorage throws (#13302)', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeAppRailHidden('acme', listener);

    store.set('ludy-app-rail-hidden:acme', JSON.stringify(['finance', 'sign']));
    for (const cb of storageListeners) {
      cb({ key: 'ludy-app-rail-hidden:acme', storageArea: window.localStorage } as StorageEvent);
    }
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readAppRailHidden('acme')).toEqual(['finance', 'sign']);

    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    toggleAppRailHidden('acme', 'crm');
    expect(readAppRailHidden('acme')).toEqual(['finance', 'sign', 'crm']);

    unsubscribe();
  });

  it('SSR useAppRailHidden uses empty hidden list for getServerSnapshot (#13302)', () => {
    store.set('ludy-app-rail-hidden:acme', JSON.stringify(['finance']));
    const html = renderToStaticMarkup(<TestHiddenComponent orgKey="acme" />);
    expect(html).toBe('<div data-hidden="" data-has-hidden="false"></div>');
  });

  it('clamps, snaps, persists, and resets drag-resize AppRail width safely (#13395)', () => {
    expect(clampAppRailExpandedWidth(120)).toBe(APP_RAIL_EXPANDED_MIN_WIDTH);
    expect(clampAppRailExpandedWidth(196.4)).toBe(196);
    expect(clampAppRailExpandedWidth(300)).toBe(APP_RAIL_EXPANDED_MAX_WIDTH);
    expect(clampAppRailExpandedWidth(Number.NaN)).toBe(APP_RAIL_EXPANDED_DEFAULT_WIDTH);

    expect(resolveAppRailDragSnap(80)).toEqual({ collapsed: true, width: APP_RAIL_COMPACT_WIDTH });
    expect(resolveAppRailDragSnap(115)).toEqual({ collapsed: true, width: APP_RAIL_COMPACT_WIDTH });
    expect(resolveAppRailDragSnap(116)).toEqual({ collapsed: false, width: APP_RAIL_EXPANDED_MIN_WIDTH });
    expect(resolveAppRailDragSnap(212)).toEqual({ collapsed: false, width: 212 });
    expect(resolveAppRailDragSnap(280)).toEqual({ collapsed: false, width: APP_RAIL_EXPANDED_MAX_WIDTH });

    expect(readAppRailWidth()).toBe(APP_RAIL_EXPANDED_DEFAULT_WIDTH);
    setAppRailWidth(188);
    expect(store.get(APP_RAIL_WIDTH_STORAGE_KEY)).toBe('188');
    expect(readAppRailWidth()).toBe(188);

    // Invalid stored values fall back to default cleanly.
    store.set(APP_RAIL_WIDTH_STORAGE_KEY, 'not-a-number');
    expect(readAppRailWidth()).toBe(APP_RAIL_EXPANDED_DEFAULT_WIDTH);

    // SSR render uses default expanded width without layout flash.
    store.set(APP_RAIL_WIDTH_STORAGE_KEY, '216');
    expect(renderToStaticMarkup(<TestWidthComponent />)).toBe(
      `<div data-width="${APP_RAIL_EXPANDED_DEFAULT_WIDTH}"></div>`,
    );

    resetAppRailWidth();
    expect(store.has(APP_RAIL_WIDTH_STORAGE_KEY)).toBe(false);
    expect(readAppRailWidth()).toBe(APP_RAIL_EXPANDED_DEFAULT_WIDTH);
  });
});
