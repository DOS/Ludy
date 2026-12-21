// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for per-org Deals board display preferences (#11028): card field visibility toggles and column Calculate metric.
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEAL_CARD_FIELD_KEYS,
  DEAL_COLUMN_CALC_MODES,
  DEFAULT_DEAL_DISPLAY_PREFS,
  countVisibleDealCardFields,
  dealDisplayPrefsStorageKey,
  getDealDisplayPrefs,
  isDefaultDealDisplayPrefs,
  parseDealDisplayPrefs,
  resetDealDisplayPrefs,
  setDealDisplayPrefs,
  useDealDisplayPrefs,
  type DealDisplayPrefs,
  type DealDisplayPrefsActions,
} from '../src/lib/deal-display-prefs.ts';
import { createScopedDomHarness } from './fake-dom.ts';

function withMockWindow(opts: { storage?: Map<string, string> | 'throw' | 'getter-throw' | 'missing' } = {}) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const map = opts.storage instanceof Map ? opts.storage : new Map<string, string>();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const localStorage =
    opts.storage === 'missing' || opts.storage === 'getter-throw'
      ? undefined
      : opts.storage === 'throw'
        ? {
            getItem: () => {
              throw new Error('SecurityError');
            },
            setItem: () => {
              throw new Error('QuotaExceededError');
            },
            removeItem: () => {
              throw new Error('SecurityError');
            },
          }
        : {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => {
              map.set(k, v);
            },
            removeItem: (k: string) => {
              map.delete(k);
            },
          };
  const win: Record<string, unknown> = {
    addEventListener: (type: string, cb: (event: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: (event: unknown) => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (event: { type: string }) => {
      for (const cb of listeners.get(event.type) ?? []) cb(event);
      return true;
    },
  };
  if (opts.storage === 'getter-throw') {
    Object.defineProperty(win, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
  } else {
    win['localStorage'] = localStorage;
  }
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: win,
  });
  return {
    map,
    win,
    restore: () => {
      if (prevDescriptor) Object.defineProperty(globalThis, 'window', prevDescriptor);
      else delete (globalThis as Record<string, unknown>)['window'];
    },
  };
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

describe('deal-display-prefs (#11028)', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    restoreWindow?.();
    restoreWindow = null;
  });

  it('defaults to all 6 card fields visible and columnCalc total', () => {
    expect(DEAL_CARD_FIELD_KEYS).toEqual(['party', 'amount', 'closeDate', 'owner', 'nextStep', 'hygiene']);
    expect(DEAL_COLUMN_CALC_MODES).toEqual(['total', 'weighted', 'count', 'average']);
    expect(DEFAULT_DEAL_DISPLAY_PREFS.columnCalc).toBe('total');
    for (const key of DEAL_CARD_FIELD_KEYS) {
      expect(DEFAULT_DEAL_DISPLAY_PREFS.cardFields[key]).toBe(true);
    }
    expect(isDefaultDealDisplayPrefs(DEFAULT_DEAL_DISPLAY_PREFS)).toBe(true);
    expect(countVisibleDealCardFields(DEFAULT_DEAL_DISPLAY_PREFS.cardFields)).toBe(6);
  });

  it('scopes storage keys per org slug and normalizes case', () => {
    expect(dealDisplayPrefsStorageKey('acme')).toBe('ludy:crm:deals:display-prefs:acme');
    expect(dealDisplayPrefsStorageKey('  ACME  ')).toBe('ludy:crm:deals:display-prefs:acme');
    expect(dealDisplayPrefsStorageKey('other-org')).not.toBe(dealDisplayPrefsStorageKey('acme'));
    expect(dealDisplayPrefsStorageKey('')).toBe('');
    expect(dealDisplayPrefsStorageKey('   ')).toBe('');
    expect(dealDisplayPrefsStorageKey(undefined)).toBe('');
  });

  it('parses valid JSON, ignores malformed/unknown values, and preserves defaults for missing keys', () => {
    expect(parseDealDisplayPrefs(null)).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(parseDealDisplayPrefs('not-json')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(parseDealDisplayPrefs('null')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(
      parseDealDisplayPrefs(
        JSON.stringify({
          cardFields: { party: false, owner: false, amount: 'invalid' },
          columnCalc: 'average',
        }),
      ),
    ).toEqual({
      cardFields: {
        party: false,
        amount: true,
        closeDate: true,
        owner: false,
        nextStep: true,
        hygiene: true,
      },
      columnCalc: 'average',
    });
    expect(parseDealDisplayPrefs(JSON.stringify({ columnCalc: 'median' })).columnCalc).toBe('total');
  });

  it('persists preferences per org in localStorage and resets cleanly', () => {
    const env = withMockWindow();
    restoreWindow = env.restore;

    expect(getDealDisplayPrefs('acme')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    const custom: DealDisplayPrefs = {
      cardFields: { ...DEFAULT_DEAL_DISPLAY_PREFS.cardFields, hygiene: false, closeDate: false },
      columnCalc: 'weighted',
    };
    setDealDisplayPrefs('acme', custom);

    expect(getDealDisplayPrefs('acme')).toEqual(custom);
    expect(getDealDisplayPrefs('other-org')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(isDefaultDealDisplayPrefs(custom)).toBe(false);
    expect(countVisibleDealCardFields(custom.cardFields)).toBe(4);

    // Referential stability when unchanged (required by useSyncExternalStore).
    expect(getDealDisplayPrefs('acme')).toBe(getDealDisplayPrefs('acme'));

    resetDealDisplayPrefs('acme');
    expect(getDealDisplayPrefs('acme')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(env.map.has(dealDisplayPrefsStorageKey('acme'))).toBe(false);
  });

  it('falls back safely in SSR and when localStorage is unavailable or throws', () => {
    // SSR: no window
    expect(getDealDisplayPrefs('acme')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(() => setDealDisplayPrefs('acme', DEFAULT_DEAL_DISPLAY_PREFS)).not.toThrow();
    expect(() => resetDealDisplayPrefs('acme')).not.toThrow();

    // Missing localStorage (minimal test window mock)
    const missingEnv = withMockWindow({ storage: 'missing' });
    restoreWindow = missingEnv.restore;
    expect(getDealDisplayPrefs('acme')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    missingEnv.restore();
    restoreWindow = null;

    // Throwing localStorage (private browsing / quota exceeded) keeps in-memory fallback
    const throwEnv = withMockWindow({ storage: 'throw' });
    restoreWindow = throwEnv.restore;
    const next: DealDisplayPrefs = {
      cardFields: { ...DEFAULT_DEAL_DISPLAY_PREFS.cardFields, amount: false },
      columnCalc: 'count',
    };
    expect(() => setDealDisplayPrefs('acme', next)).not.toThrow();
    expect(getDealDisplayPrefs('acme')).toEqual(next);
    expect(() => resetDealDisplayPrefs('acme')).not.toThrow();
    expect(getDealDisplayPrefs('acme')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    throwEnv.restore();
    restoreWindow = null;

    // Throwing window.localStorage getter (sandboxed iframe / strict cookie-blocking browser)
    const getterThrowEnv = withMockWindow({ storage: 'getter-throw' });
    restoreWindow = getterThrowEnv.restore;
    expect(getDealDisplayPrefs('getter-org')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
    expect(() => setDealDisplayPrefs('getter-org', next)).not.toThrow();
    expect(getDealDisplayPrefs('getter-org')).toEqual(next);
    expect(() => resetDealDisplayPrefs('getter-org')).not.toThrow();
    expect(getDealDisplayPrefs('getter-org')).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
  });

  it('reactively updates components via useDealDisplayPrefs and persists across toggles', async () => {
    domHarness.installScopedDom();
    const map = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => {
          map.set(k, v);
        },
        removeItem: (k: string) => {
          map.delete(k);
        },
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    let latestPrefs: DealDisplayPrefs = DEFAULT_DEAL_DISPLAY_PREFS;
    let latestActions: DealDisplayPrefsActions | null = null;

    function Probe({ slug }: { slug: string }) {
      const [prefs, actions] = useDealDisplayPrefs(slug);
      latestPrefs = prefs;
      latestActions = actions;
      return createElement('div', { 'data-calc': prefs.columnCalc, 'data-owner': String(prefs.cardFields.owner) });
    }

    await act(async () => {
      activeRoot!.render(createElement(Probe, { slug: 'acme' }));
    });
    expect(latestPrefs).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);

    await act(async () => {
      latestActions!.toggleCardField('owner');
    });
    expect(latestPrefs.cardFields.owner).toBe(false);
    expect(getDealDisplayPrefs('acme').cardFields.owner).toBe(false);

    await act(async () => {
      latestActions!.setColumnCalc('average');
    });
    expect(latestPrefs.columnCalc).toBe('average');
    expect(getDealDisplayPrefs('acme').columnCalc).toBe('average');

    // Resetting card fields restores all 6 card fields while preserving columnCalc.
    await act(async () => {
      latestActions!.resetCardFields();
    });
    expect(latestPrefs.cardFields.owner).toBe(true);
    expect(latestPrefs.columnCalc).toBe('average');
    expect(getDealDisplayPrefs('acme').columnCalc).toBe('average');

    await act(async () => {
      latestActions!.reset();
    });
    expect(latestPrefs).toEqual(DEFAULT_DEAL_DISPLAY_PREFS);
  });
});
