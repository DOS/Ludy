// SPDX-License-Identifier: AGPL-3.0-only
// Persistence helpers for CRM Saved Filter Views (#10660): syncs the active view ID
// (`?view=<uuid>` or built-in preset ID) with URL search params and per-(slug, screen)
// localStorage so navigating to Deal/Contact/Company Detail and back keeps the active view,
// and filters shared `crm.party` views cleanly between Contacts (`person`) and Companies (`organization`).
import type { FilterAst } from '@ludy/kernel-contract';

export type CrmViewScreen = 'deals' | 'contacts' | 'companies';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESET_ID_RE = /^preset:[a-z0-9_-]{1,32}$/;
const STORAGE_PREFIX = 'ludy:crm:active-view:';

export function normalizeCrmViewId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  if (PRESET_ID_RE.test(trimmed)) return trimmed;
  return null;
}

export function crmViewStorageKey(slug: string, screen: CrmViewScreen): string {
  const safeSlug = typeof slug === 'string' ? slug.trim() : '';
  return safeSlug ? `${STORAGE_PREFIX}${safeSlug}:${screen}` : '';
}

export function readCrmViewParam(search: string): string | null {
  try {
    return normalizeCrmViewId(new URLSearchParams(search).get('view'));
  } catch {
    return null;
  }
}

export function withCrmViewParam(search: string, viewId: string | null): string {
  const params = new URLSearchParams(search);
  const normalized = normalizeCrmViewId(viewId);
  if (normalized) params.set('view', normalized);
  else params.delete('view');
  const next = params.toString();
  return next ? `?${next}` : '';
}

export function readStoredCrmView(slug: string, screen: CrmViewScreen): string | null {
  const key = crmViewStorageKey(slug, screen);
  if (!key || typeof window === 'undefined') return null;
  try {
    return normalizeCrmViewId(window.localStorage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

export function writeStoredCrmView(slug: string, screen: CrmViewScreen, viewId: string | null): void {
  const key = crmViewStorageKey(slug, screen);
  if (!key || typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    if (!storage) return;
    const normalized = normalizeCrmViewId(viewId);
    if (normalized) storage.setItem(key, normalized);
    else storage.removeItem(key);
  } catch {
    // Private browsing or storage quota disabled: fail silently and keep in-memory state.
  }
}

// URL `?view=` always takes precedence over localStorage so shared links land on the intended view.
export function resolveInitialCrmView(search: string, slug: string, screen: CrmViewScreen): string | null {
  return readCrmViewParam(search) ?? readStoredCrmView(slug, screen);
}

export function syncCrmViewUrl(viewId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const nextSearch = withCrmViewParam(window.location.search, viewId);
    if (nextSearch === window.location.search) return;
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${nextSearch}${window.location.hash}`,
    );
  } catch {
    // No writable browser history (SSR or restricted sandbox).
  }
}

// Isolates Contacts (`person`) and Companies (`organization`) views on the shared `crm.party` scope:
// hides views tagged with the opposite kind while keeping legacy untagged views visible on both screens.
export function isPartyViewVisibleForKind(
  view: { filters: FilterAst },
  screenKind: 'person' | 'organization',
): boolean {
  const kindConditions = view.filters.all.filter((c) => c.field === 'kind' && c.op === 'is');
  if (kindConditions.length === 0) return true;
  return kindConditions.every((c) => c.value === screenKind);
}
