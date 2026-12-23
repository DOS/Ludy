// SPDX-License-Identifier: AGPL-3.0-only
// Persisted preference for the Customer Inbox right-side CRM Customer/Deal drawer (#12162):
// SSR-safe, storage-error-safe, auto-open on 2xl wide screens when unset, collapsed by default on narrower laptops.

export const INBOX_CRM_DRAWER_STORAGE_KEY = 'ludy-inbox-crm-drawer-open';

function localStorageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readCrmDrawerPreference(): boolean | null {
  const store = localStorageOrNull();
  if (!store) return null;
  try {
    const raw = store.getItem(INBOX_CRM_DRAWER_STORAGE_KEY);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

export function writeCrmDrawerPreference(open: boolean): void {
  const store = localStorageOrNull();
  if (!store) return;
  try {
    store.setItem(INBOX_CRM_DRAWER_STORAGE_KEY, open ? '1' : '0');
  } catch {
    // Storage unavailable (private mode or quota exceeded): keep in component state for this session.
  }
}

export function resolveCrmDrawerOpen(preference: boolean | null, isWide2xl: boolean): boolean {
  return preference ?? isWide2xl;
}
