// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for CRM Saved Filter View URL/localStorage persistence and Contacts/Companies isolation (#10660).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  crmViewStorageKey,
  isPartyViewVisibleForKind,
  normalizeCrmViewId,
  readCrmViewParam,
  readStoredCrmView,
  resolveInitialCrmView,
  syncCrmViewUrl,
  withCrmViewParam,
  writeStoredCrmView,
} from '../src/lib/crm-view-prefs.ts';

const VIEW_A = '00000000-0000-7000-8000-0000000000a1';
const VIEW_B = '00000000-0000-7000-8000-0000000000b2';

function withMockWindow(opts: {
  search?: string;
  pathname?: string;
  hash?: string;
  storage?: Map<string, string> | 'throw';
  replaceState?: (data: unknown, unused: string, url?: string | URL | null) => void;
}) {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const map = opts.storage instanceof Map ? opts.storage : new Map<string, string>();
  const localStorage =
    opts.storage === 'throw'
      ? {
          getItem: () => {
            throw new Error('SecurityError');
          },
          setItem: () => {
            throw new Error('SecurityError');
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
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: {
        search: opts.search ?? '',
        pathname: opts.pathname ?? '/acme/deals',
        hash: opts.hash ?? '',
      },
      localStorage,
      history: {
        state: null,
        replaceState: opts.replaceState ?? (() => undefined),
      },
    },
  });
  return {
    map,
    restore: () => {
      if (prevDescriptor) Object.defineProperty(globalThis, 'window', prevDescriptor);
      else delete (globalThis as Record<string, unknown>)['window'];
    },
  };
}

describe('crm-view-prefs (#10660)', () => {
  let restoreWindow: (() => void) | null = null;

  afterEach(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  it('normalizes valid UUIDs (lowercased) and safe preset IDs, rejecting unsafe values', () => {
    expect(normalizeCrmViewId(VIEW_A.toUpperCase())).toBe(VIEW_A);
    expect(normalizeCrmViewId(`  ${VIEW_A}  `)).toBe(VIEW_A);
    expect(normalizeCrmViewId('preset:mine')).toBe('preset:mine');
    expect(normalizeCrmViewId('preset:closing-soon')).toBe('preset:closing-soon');
    expect(normalizeCrmViewId('')).toBeNull();
    expect(normalizeCrmViewId('all')).toBeNull();
    expect(normalizeCrmViewId('../etc/passwd')).toBeNull();
    expect(normalizeCrmViewId('preset:BAD UPPER')).toBeNull();
    expect(normalizeCrmViewId(null)).toBeNull();
    expect(normalizeCrmViewId(123)).toBeNull();
  });

  it('scopes localStorage keys per (slug, screen) so orgs and Contacts/Companies never collide', () => {
    expect(crmViewStorageKey('acme', 'deals')).toBe('ludy:crm:active-view:acme:deals');
    expect(crmViewStorageKey('acme', 'contacts')).toBe('ludy:crm:active-view:acme:contacts');
    expect(crmViewStorageKey('acme', 'companies')).toBe('ludy:crm:active-view:acme:companies');
    expect(crmViewStorageKey('other-org', 'contacts')).not.toBe(crmViewStorageKey('acme', 'contacts'));
    expect(crmViewStorageKey('   ', 'deals')).toBe('');
  });

  it('reads and updates ?view= while preserving unrelated query parameters like ?tab=', () => {
    expect(readCrmViewParam(`?tab=list&view=${VIEW_A.toUpperCase()}`)).toBe(VIEW_A);
    expect(readCrmViewParam('?tab=board&view=not-a-uuid')).toBeNull();
    expect(withCrmViewParam('?tab=list', VIEW_A)).toBe(`?tab=list&view=${VIEW_A}`);
    expect(withCrmViewParam(`?tab=list&view=${VIEW_A}`, VIEW_B)).toBe(`?tab=list&view=${VIEW_B}`);
    expect(withCrmViewParam(`?tab=list&view=${VIEW_A}`, null)).toBe('?tab=list');
    expect(withCrmViewParam(`?view=${VIEW_A}`, null)).toBe('');
    expect(withCrmViewParam('', 'preset:overdue')).toBe('?view=preset%3Aoverdue');
  });

  it('persists active view in localStorage and prioritizes URL ?view= over stored value', () => {
    const env = withMockWindow({ search: '' });
    restoreWindow = env.restore;

    expect(readStoredCrmView('acme', 'deals')).toBeNull();
    writeStoredCrmView('acme', 'deals', VIEW_A);
    writeStoredCrmView('acme', 'contacts', VIEW_B);
    expect(readStoredCrmView('acme', 'deals')).toBe(VIEW_A);
    expect(readStoredCrmView('acme', 'contacts')).toBe(VIEW_B);
    expect(readStoredCrmView('acme', 'companies')).toBeNull();

    // URL param wins over localStorage; missing URL falls back to localStorage.
    expect(resolveInitialCrmView(`?view=${VIEW_B}`, 'acme', 'deals')).toBe(VIEW_B);
    expect(resolveInitialCrmView('?tab=board', 'acme', 'deals')).toBe(VIEW_A);

    // Clearing removes the stored key.
    writeStoredCrmView('acme', 'deals', null);
    expect(readStoredCrmView('acme', 'deals')).toBeNull();
    expect(env.map.has(crmViewStorageKey('acme', 'deals'))).toBe(false);
  });

  it('fails silently in SSR (no window) and restricted private browsing (throwing localStorage)', () => {
    // No window (Node SSR)
    expect(readStoredCrmView('acme', 'deals')).toBeNull();
    expect(() => writeStoredCrmView('acme', 'deals', VIEW_A)).not.toThrow();
    expect(() => syncCrmViewUrl(VIEW_A)).not.toThrow();

    // Throwing localStorage
    const env = withMockWindow({ storage: 'throw' });
    restoreWindow = env.restore;
    expect(readStoredCrmView('acme', 'deals')).toBeNull();
    expect(() => writeStoredCrmView('acme', 'deals', VIEW_A)).not.toThrow();
    expect(resolveInitialCrmView(`?view=${VIEW_A}`, 'acme', 'deals')).toBe(VIEW_A);
  });

  it('syncs ?view= via history.replaceState only when search actually changes', () => {
    const replaceState = vi.fn();
    const env = withMockWindow({ search: '?tab=board', pathname: '/acme/deals', hash: '#top', replaceState });
    restoreWindow = env.restore;

    syncCrmViewUrl(VIEW_A);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(null, '', `/acme/deals?tab=board&view=${VIEW_A}#top`);

    // Calling again with identical current URL is a no-op.
    window.location.search = `?tab=board&view=${VIEW_A}`;
    syncCrmViewUrl(VIEW_A);
    expect(replaceState).toHaveBeenCalledTimes(1);

    // Clearing removes ?view= while keeping ?tab=board and #top.
    syncCrmViewUrl(null);
    expect(replaceState).toHaveBeenCalledTimes(2);
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/acme/deals?tab=board#top');
  });

  it('isolates Contacts (person) and Companies (organization) saved views while keeping legacy untagged views visible on both', () => {
    const personView = { filters: { v: 1 as const, all: [{ field: 'has_email', op: 'is', value: true }, { field: 'kind', op: 'is', value: 'person' }] } };
    const orgView = { filters: { v: 1 as const, all: [{ field: 'has_tax_code', op: 'is', value: false }, { field: 'kind', op: 'is', value: 'organization' }] } };
    const legacyUntagged = { filters: { v: 1 as const, all: [{ field: 'has_open_deal', op: 'is', value: true }] } };

    expect(isPartyViewVisibleForKind(personView, 'person')).toBe(true);
    expect(isPartyViewVisibleForKind(personView, 'organization')).toBe(false);

    expect(isPartyViewVisibleForKind(orgView, 'organization')).toBe(true);
    expect(isPartyViewVisibleForKind(orgView, 'person')).toBe(false);

    expect(isPartyViewVisibleForKind(legacyUntagged, 'person')).toBe(true);
    expect(isPartyViewVisibleForKind(legacyUntagged, 'organization')).toBe(true);
  });
});
