// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  APP_RAIL_B1_PRESET_STORAGE_PREFIX,
  APP_RAIL_COMPACT_WIDTH,
  APP_RAIL_EXPANDED_DEFAULT_WIDTH,
  APP_RAIL_EXPANDED_MAX_WIDTH,
  APP_RAIL_EXPANDED_MIN_WIDTH,
  APP_RAIL_HIDDEN_STORAGE_PREFIX,
  APP_RAIL_ORDER_STORAGE_PREFIX,
  APP_RAIL_PENDING_PINS_STORAGE_PREFIX,
  APP_RAIL_V2_MIGRATED_STORAGE_PREFIX,
  APP_RAIL_WIDTH_STORAGE_KEY,
  BUSINESS_SUITE_APP_IDS,
  DEFAULT_COLLABORATION_APP_IDS,
  appRailB1PresetStorageKey,
  appRailHiddenStorageKey,
  appRailOrderStorageKey,
  appRailPendingPinsStorageKey,
  appRailV2MigratedStorageKey,
  appTurnedOnByModule,
  applyAppRailOrder,
  clampAppRailExpandedWidth,
  computeDefaultHiddenSuites,
  ensureAppRailB1Preset,
  isSoloOrgPreset,
  mergeVisibleAppRailOrder,
  migrateAppRailPrefsV2,
  moveAppRailId,
  pinAppRailApp,
  readAppRailCollapsed,
  readAppRailHidden,
  readAppRailOrder,
  readAppRailWidth,
  reorderAppRailIds,
  resetAppRailB1Preset,
  resetAppRailCollapsed,
  resetAppRailHidden,
  resetAppRailOrder,
  resetAppRailPendingPins,
  resetAppRailToPreset,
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

  it('computes Model B1 default hidden suites per org kind and role preset (#13691)', () => {
    expect(DEFAULT_COLLABORATION_APP_IDS).toEqual([
      'messenger',
      'mail',
      'calendar',
      'meetings',
      'work',
      'notes',
    ]);
    expect(BUSINESS_SUITE_APP_IDS).toEqual([
      'finance',
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);

    const soloModules = ['kernel', 'messenger', 'mail', 'meetings', 'projects', 'notes', 'finance'];
    const teamModules = [...soloModules, 'crm', 'social', 'ads', 'email', 'hr', 'sign', 'analytics'];
    expect(isSoloOrgPreset(soloModules)).toBe(true);
    expect(isSoloOrgPreset(teamModules)).toBe(false);
    expect(isSoloOrgPreset(['kernel', 'messenger'])).toBe(false);

    // Solo org auto-pins Finance and hides all other suites (even ones enabled later in Settings).
    expect(computeDefaultHiddenSuites({ role: 'member', installedModules: soloModules })).toEqual([
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);
    // Team owner/admin auto-pins Finance.
    expect(computeDefaultHiddenSuites({ role: 'owner', installedModules: teamModules })).toEqual([
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);
    expect(computeDefaultHiddenSuites({ role: 'admin', installedModules: teamModules })).toEqual([
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);
    // Team member/viewer starts with the lean 7-icon daily rail.
    expect(computeDefaultHiddenSuites({ role: 'member', installedModules: teamModules })).toEqual([
      'finance',
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);
    expect(computeDefaultHiddenSuites({ role: 'viewer', installedModules: teamModules })).toEqual([
      'finance',
      'crm',
      'marketing',
      'hr',
      'sign',
      'analytics',
    ]);
  });

  it('seeds Model B1 preset once for fresh users and Slice 1 fresh users while leaving existing users untouched (#13691)', () => {
    const teamModules = ['kernel', 'messenger', 'mail', 'projects', 'notes', 'finance', 'crm', 'social', 'hr', 'sign', 'analytics'];

    // Fresh org/owner receives owner preset.
    expect(
      ensureAppRailB1Preset('fresh-owner', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('fresh-owner')).toEqual(['crm', 'marketing', 'hr', 'sign', 'analytics']);
    expect(store.get(appRailB1PresetStorageKey('fresh-owner')!)).toBe('1');

    // Second run is a no-op even if user later unpins Finance.
    toggleAppRailHidden('fresh-owner', 'finance');
    expect(
      ensureAppRailB1Preset('fresh-owner', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(false);
    expect(readAppRailHidden('fresh-owner')).toEqual(['crm', 'marketing', 'hr', 'sign', 'analytics', 'finance']);

    // Slice 1 fresh user (v2-migrated='1', empty order/hidden) still receives Model B1 member preset.
    store.set(appRailV2MigratedStorageKey('slice1-member')!, '1');
    expect(
      ensureAppRailB1Preset('slice1-member', { role: 'member', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('slice1-member')).toEqual(['finance', 'crm', 'marketing', 'hr', 'sign', 'analytics']);

    // Existing user with saved order keeps all suites visible (non-destructive).
    store.set('ludy-app-rail-order:existing-order', JSON.stringify(['crm', 'finance', 'work']));
    expect(
      ensureAppRailB1Preset('existing-order', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(false);
    expect(readAppRailHidden('existing-order')).toEqual([]);
    expect(store.get(appRailB1PresetStorageKey('existing-order')!)).toBe('1');

    // Existing user with saved hidden keeps exact hidden list (non-destructive).
    store.set('ludy-app-rail-hidden:existing-hidden', JSON.stringify(['sign']));
    expect(
      ensureAppRailB1Preset('existing-hidden', { role: 'member', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(false);
    expect(readAppRailHidden('existing-hidden')).toEqual(['sign']);

    // Existing user with legacy/server pins keeps all suites visible (non-destructive).
    expect(
      ensureAppRailB1Preset('existing-pins', { role: 'member', installedModules: teamModules }, { hasLegacyPins: true }),
    ).toBe(false);
    expect(readAppRailHidden('existing-pins')).toEqual([]);

    // Fail-closed on null/blank orgKey.
    expect(ensureAppRailB1Preset(null, { role: 'owner', installedModules: teamModules })).toBe(false);
    expect(ensureAppRailB1Preset('   ', { role: 'owner', installedModules: teamModules })).toBe(false);

    // resetAppRailToPreset restores default preset and marks preset applied.
    resetAppRailToPreset('fresh-owner', { role: 'owner', installedModules: teamModules });
    expect(readAppRailHidden('fresh-owner')).toEqual(['crm', 'marketing', 'hr', 'sign', 'analytics']);

    // Cleanup removes B1 preset markers for one org or all orgs.
    resetAppRailB1Preset('fresh-owner');
    expect(store.has(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}fresh-owner`)).toBe(false);
    expect(store.has(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}slice1-member`)).toBe(true);
    resetAppRailB1Preset();
    expect(store.has(`${APP_RAIL_B1_PRESET_STORAGE_PREFIX}slice1-member`)).toBe(false);

    // If writing hiddenKey throws (e.g. quota exceeded), presetKey must NOT be persisted to storage
    // so the next reload can retry seeding cleanly.
    const quotaStore = new Map<string, string>();
    const quotaStorage = {
      get length() {
        return quotaStore.size;
      },
      key: (i: number) => Array.from(quotaStore.keys())[i] ?? null,
      getItem: (k: string) => quotaStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k.startsWith(APP_RAIL_HIDDEN_STORAGE_PREFIX)) throw new Error('QuotaExceededError');
        quotaStore.set(k, v);
      },
      removeItem: (k: string) => void quotaStore.delete(k),
    };
    ensureAppRailB1Preset(
      'quota-org',
      { role: 'owner', installedModules: teamModules },
      { storage: quotaStorage, hasLegacyPins: false },
    );
    expect(quotaStore.has(appRailB1PresetStorageKey('quota-org')!)).toBe(false);

    // Passive reads after clear do not rewrite ludy-app-rail-v2-migrated:*.
    expect(readAppRailHidden('fresh-clean-org')).toEqual([]);
    expect(store.has(appRailV2MigratedStorageKey('fresh-clean-org')!)).toBe(false);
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

  it('pins a hidden app back into its saved slot and leaves the rest of the rail alone (#13914)', () => {
    setAppRailOrder('acme', ['crm', 'finance', 'hr', 'work']);
    setAppRailHidden('acme', ['crm', 'hr']);

    expect(pinAppRailApp('acme', 'crm')).toBe(true);
    expect(readAppRailHidden('acme')).toEqual(['hr']);
    expect(readAppRailOrder('acme')).toEqual(['crm', 'finance', 'hr', 'work']);
    // Already on the rail, or no verified org: nothing changes.
    expect(pinAppRailApp('acme', 'crm')).toBe(false);
    expect(pinAppRailApp(null, 'hr')).toBe(false);
    expect(readAppRailHidden('acme')).toEqual(['hr']);
    expect(readAppRailHidden('other-org')).toEqual([]);
  });

  it('remembers explicit auto-pins queued before B1 preset seeds and preserves other defaults (#13932)', () => {
    const teamModules = ['kernel', 'messenger', 'mail', 'projects', 'notes', 'finance', 'crm', 'social', 'hr', 'sign', 'analytics'];

    // Fresh org/device: HRM enabled before navPrefs finishes loading.
    expect(pinAppRailApp('fresh-early-hr', 'hr')).toBe(true);
    // Duplicate call before seeding is a no-op; non-suite apps and blank orgs are ignored.
    expect(pinAppRailApp('fresh-early-hr', 'hr')).toBe(false);
    expect(pinAppRailApp('fresh-early-hr', 'mail')).toBe(false);
    expect(pinAppRailApp(null, 'hr')).toBe(false);
    expect(pinAppRailApp('   ', 'hr')).toBe(false);
    expect(store.get(appRailPendingPinsStorageKey('fresh-early-hr')!)).toBe(JSON.stringify(['hr']));

    // Another suite enabled on the same fresh org is merged, while other orgs remain untouched.
    expect(pinAppRailApp('fresh-early-hr', 'sign')).toBe(true);
    expect(store.has(appRailPendingPinsStorageKey('fresh-untouched')!)).toBe(false);

    // When ensureAppRailB1Preset later runs, HRM and eSign stay pinned and remaining B1 defaults are hidden.
    expect(
      ensureAppRailB1Preset('fresh-early-hr', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('fresh-early-hr')).toEqual(['crm', 'marketing', 'analytics']);
    expect(store.has(appRailPendingPinsStorageKey('fresh-early-hr')!)).toBe(false);
    expect(store.get(appRailB1PresetStorageKey('fresh-early-hr')!)).toBe('1');

    // Once preset is applied, calling pinAppRailApp on an already-visible app does not queue anything.
    expect(pinAppRailApp('fresh-early-hr', 'hr')).toBe(false);
    expect(store.has(appRailPendingPinsStorageKey('fresh-early-hr')!)).toBe(false);

    // Untouched org still receives full Model B1 defaults.
    expect(
      ensureAppRailB1Preset('fresh-untouched', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('fresh-untouched')).toEqual(['crm', 'marketing', 'hr', 'sign', 'analytics']);

    // Existing org/user with server pins: preset skips seeding and clears pending pins without hiding anything.
    expect(pinAppRailApp('existing-server-pins', 'hr')).toBe(true);
    expect(
      ensureAppRailB1Preset('existing-server-pins', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: true }),
    ).toBe(false);
    expect(readAppRailHidden('existing-server-pins')).toEqual([]);
    expect(store.has(appRailPendingPinsStorageKey('existing-server-pins')!)).toBe(false);

    // All default-hidden suites explicitly enabled before seeding: nothing is hidden and preset is marked applied.
    for (const suiteId of ['crm', 'marketing', 'hr', 'sign', 'analytics'] as const) {
      expect(pinAppRailApp('all-pinned-early', suiteId)).toBe(true);
    }
    expect(
      ensureAppRailB1Preset('all-pinned-early', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(false);
    expect(readAppRailHidden('all-pinned-early')).toEqual([]);
    expect(store.get(appRailB1PresetStorageKey('all-pinned-early')!)).toBe('1');
    expect(store.has(appRailPendingPinsStorageKey('all-pinned-early')!)).toBe(false);

    // Unpinning a suite before seeding removes its pending pin and records it as hidden.
    expect(pinAppRailApp('unpin-before-seed', 'hr')).toBe(true);
    toggleAppRailHidden('unpin-before-seed', 'hr');
    expect(readAppRailHidden('unpin-before-seed')).toEqual(['hr']);
    expect(store.has(appRailPendingPinsStorageKey('unpin-before-seed')!)).toBe(false);

    // Unhiding the only hidden suite via pinAppRailApp before seeding queues a pending pin so seeding keeps it visible.
    expect(pinAppRailApp('unpin-before-seed', 'hr')).toBe(true);
    expect(store.get(appRailPendingPinsStorageKey('unpin-before-seed')!)).toBe(JSON.stringify(['hr']));
    expect(
      ensureAppRailB1Preset('unpin-before-seed', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('unpin-before-seed')).toEqual(['crm', 'marketing', 'sign', 'analytics']);
    expect(store.has(appRailPendingPinsStorageKey('unpin-before-seed')!)).toBe(false);

    // Same flow via the normal pin button (toggleAppRailHidden): pin, toggle off, toggle on, then seed.
    expect(pinAppRailApp('toggle-repin-before-seed', 'hr')).toBe(true);
    expect(toggleAppRailHidden('toggle-repin-before-seed', 'hr')).toEqual(['hr']);
    expect(store.has(appRailPendingPinsStorageKey('toggle-repin-before-seed')!)).toBe(false);
    expect(toggleAppRailHidden('toggle-repin-before-seed', 'hr')).toEqual([]);
    expect(store.get(appRailPendingPinsStorageKey('toggle-repin-before-seed')!)).toBe(JSON.stringify(['hr']));
    expect(
      ensureAppRailB1Preset('toggle-repin-before-seed', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('toggle-repin-before-seed')).toEqual(['crm', 'marketing', 'sign', 'analytics']);
    expect(store.has(appRailPendingPinsStorageKey('toggle-repin-before-seed')!)).toBe(false);

    // Fail-closed cleanup: explicit null/blank orgKey does not wipe other orgs' pending pins.
    expect(pinAppRailApp('cleanup-a', 'hr')).toBe(true);
    expect(pinAppRailApp('cleanup-b', 'crm')).toBe(true);
    resetAppRailPendingPins(null);
    resetAppRailPendingPins('');
    resetAppRailPendingPins('   ');
    expect(store.get(appRailPendingPinsStorageKey('cleanup-a')!)).toBe(JSON.stringify(['hr']));
    expect(store.get(appRailPendingPinsStorageKey('cleanup-b')!)).toBe(JSON.stringify(['crm']));
    resetAppRailPendingPins('cleanup-a');
    expect(store.has(appRailPendingPinsStorageKey('cleanup-a')!)).toBe(false);
    expect(store.get(appRailPendingPinsStorageKey('cleanup-b')!)).toBe(JSON.stringify(['crm']));
    resetAppRailPendingPins();
    expect(store.has(`${APP_RAIL_PENDING_PINS_STORAGE_PREFIX}cleanup-b`)).toBe(false);

    // Quota error when writing pending pins still preserves them in memory for same-session seeding.
    const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (k.startsWith(APP_RAIL_PENDING_PINS_STORAGE_PREFIX)) throw new Error('QuotaExceededError');
      store.set(k, v);
    });
    expect(pinAppRailApp('quota-pending', 'hr')).toBe(true);
    setItemSpy.mockRestore();
    expect(store.has(appRailPendingPinsStorageKey('quota-pending')!)).toBe(false);
    expect(
      ensureAppRailB1Preset('quota-pending', { role: 'owner', installedModules: teamModules }, { hasLegacyPins: false }),
    ).toBe(true);
    expect(readAppRailHidden('quota-pending')).toEqual(['crm', 'marketing', 'sign', 'analytics']);

    // Quota error when seeding hidden keeps pending pins intact in storage for retry on next load.
    const quotaStore = new Map<string, string>([
      [appRailPendingPinsStorageKey('quota-seed')!, JSON.stringify(['hr'])],
    ]);
    const quotaStorage = {
      get length() {
        return quotaStore.size;
      },
      key: (i: number) => Array.from(quotaStore.keys())[i] ?? null,
      getItem: (k: string) => quotaStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k.startsWith(APP_RAIL_HIDDEN_STORAGE_PREFIX)) throw new Error('QuotaExceededError');
        quotaStore.set(k, v);
      },
      removeItem: (k: string) => void quotaStore.delete(k),
    };
    ensureAppRailB1Preset(
      'quota-seed',
      { role: 'owner', installedModules: teamModules },
      { storage: quotaStorage, hasLegacyPins: false },
    );
    expect(quotaStore.get(appRailPendingPinsStorageKey('quota-seed')!)).toBe(JSON.stringify(['hr']));
    expect(quotaStore.has(appRailB1PresetStorageKey('quota-seed')!)).toBe(false);

    // Quota error when writing preset marker after all suites were pinned early keeps pending pins intact.
    const allSuites = ['crm', 'marketing', 'hr', 'sign', 'analytics'];
    const presetQuotaStore = new Map<string, string>([
      [appRailPendingPinsStorageKey('quota-preset')!, JSON.stringify(allSuites)],
    ]);
    const presetQuotaStorage = {
      get length() {
        return presetQuotaStore.size;
      },
      key: (i: number) => Array.from(presetQuotaStore.keys())[i] ?? null,
      getItem: (k: string) => presetQuotaStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (k.startsWith(APP_RAIL_B1_PRESET_STORAGE_PREFIX)) throw new Error('QuotaExceededError');
        presetQuotaStore.set(k, v);
      },
      removeItem: (k: string) => void presetQuotaStore.delete(k),
    };
    ensureAppRailB1Preset(
      'quota-preset',
      { role: 'owner', installedModules: teamModules },
      { storage: presetQuotaStorage, hasLegacyPins: false },
    );
    expect(presetQuotaStore.get(appRailPendingPinsStorageKey('quota-preset')!)).toBe(JSON.stringify(allSuites));
    expect(presetQuotaStore.has(appRailB1PresetStorageKey('quota-preset')!)).toBe(false);
  });

  it('names the app a module turns on only when the whole app was off (#13914)', () => {
    const rows = (on: readonly string[]) =>
      ['finance', 'crm', 'social', 'ads', 'email', 'hr', 'sign', 'analytics', 'projects'].map((id) => ({
        id,
        effective: on.includes(id),
      }));

    expect(appTurnedOnByModule('crm', rows([]))).toBe('crm');
    // The shared inbox (Marketing's social module) does not count as CRM being on.
    expect(appTurnedOnByModule('crm', rows(['social']))).toBe('crm');
    expect(appTurnedOnByModule('hr', rows(['finance']))).toBe('hr');
    expect(appTurnedOnByModule('sign', rows([]))).toBe('sign');
    expect(appTurnedOnByModule('analytics', rows([]))).toBe('analytics');
    expect(appTurnedOnByModule('social', rows([]))).toBe('marketing');
    // A sub-module of a running app, and Work, whose tasks no switch turns off.
    expect(appTurnedOnByModule('ads', rows(['social']))).toBeNull();
    expect(appTurnedOnByModule('projects', rows([]))).toBeNull();
    expect(appTurnedOnByModule('kernel', rows([]))).toBeNull();
  });
});
