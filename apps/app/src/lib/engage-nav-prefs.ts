// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Engage secondary sidebar expand/collapse preferences and active sub-item helpers.
import { useCallback, useSyncExternalStore } from 'react';

export type EngageSidebarGroup = 'inbox' | 'contacts' | 'social' | 'ads' | 'email';
export type EngageInboxBucket = 'new' | 'pending' | 'resolved';
export type EngageContactsSubItem = 'contacts' | 'companies';
export type EngageSocialSubItem = 'calendar' | 'campaigns' | 'notifications' | 'channels' | 'ideas' | 'bio' | 'landingPages' | 'qrStudio' | 'feeds';
export type EngageAdsSubItem = 'figures' | 'campaigns';
export type EngageEmailSubItem = 'campaigns' | 'audiences' | 'templates' | 'topics' | 'domains' | 'messages' | 'api';

export const ENGAGE_SIDEBAR_EXPANDED_KEYS: Record<EngageSidebarGroup, string> = {
  inbox: 'ludy:engage:sidebar-inbox-expanded',
  contacts: 'ludy:engage:sidebar-contacts-expanded',
  social: 'ludy:engage:sidebar-social-expanded',
  ads: 'ludy:engage:sidebar-ads-expanded',
  email: 'ludy:engage:sidebar-email-expanded',
};

const PREFS_EVENT = 'ludy:engage-nav-prefs';
const ALL_KEYS = new Set<string>(Object.values(ENGAGE_SIDEBAR_EXPANDED_KEYS));

function emitPrefsChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(PREFS_EVENT));
}

function subscribePrefs(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || ALL_KEYS.has(event.key)) {
      onStoreChange();
    }
  };
  window.addEventListener(PREFS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PREFS_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function getEngageSidebarGroupExpanded(group: EngageSidebarGroup): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(ENGAGE_SIDEBAR_EXPANDED_KEYS[group]);
    return raw !== 'false';
  } catch {
    return true;
  }
}

export function setEngageSidebarGroupExpanded(group: EngageSidebarGroup, expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ENGAGE_SIDEBAR_EXPANDED_KEYS[group], expanded ? 'true' : 'false');
  } catch {
    // Private browsing or storage quota disabled: keep in-memory fallback silent.
  }
  emitPrefsChange();
}

export function useEngageSidebarGroupExpanded(
  group: EngageSidebarGroup,
): readonly [boolean, (expanded: boolean) => void] {
  const getSnapshot = useCallback(() => getEngageSidebarGroupExpanded(group), [group]);
  const expanded = useSyncExternalStore(subscribePrefs, getSnapshot, () => true);
  const update = useCallback(
    (next: boolean) => {
      setEngageSidebarGroupExpanded(group, next);
    },
    [group],
  );
  return [expanded, update] as const;
}

function orgRelativePath(pathname: string): string | null {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function activeEngageInboxBucket(
  pathname: string,
  searchStr: string | undefined,
): EngageInboxBucket | null {
  const rel = orgRelativePath(pathname);
  if (rel !== 'social/inbox') return null;
  const raw =
    typeof searchStr === 'string' && searchStr.length > 0
      ? new URLSearchParams(searchStr).get('status')
      : typeof window !== 'undefined' && window.location?.pathname?.replace(/\/+$/, '').toLowerCase() === pathname.replace(/\/+$/, '').toLowerCase()
        ? new URLSearchParams(window.location.search).get('status')
        : null;
  if (raw === 'pending' || raw === 'resolved') return raw;
  return 'new';
}

export function activeEngageContactsItem(pathname: string): EngageContactsSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'companies' || rel.startsWith('companies/')) return 'companies';
  if (rel === 'contacts' || rel.startsWith('contacts/')) return 'contacts';
  return null;
}

export function activeEngageSocialItem(pathname: string): EngageSocialSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'social' || rel.startsWith('social/')) {
    if (rel === 'social/campaigns' || rel.startsWith('social/campaigns/')) return 'campaigns';
    if (rel === 'social/notifications' || rel.startsWith('social/notifications/')) return 'notifications';
    if (rel === 'social/channels' || rel.startsWith('social/channels/')) return 'channels';
    if (rel === 'social/ideas' || rel.startsWith('social/ideas/')) return 'ideas';
    if (rel === 'social/bio' || rel.startsWith('social/bio/')) return 'bio';
    if (rel === 'social/landing-pages' || rel.startsWith('social/landing-pages/')) return 'landingPages';
    if (rel === 'social/qr-studio' || rel.startsWith('social/qr-studio/')) return 'qrStudio';
    if (rel === 'social/feeds' || rel.startsWith('social/feeds/')) return 'feeds';
    if (rel === 'social/inbox' || rel.startsWith('social/inbox/')) return null;
    return 'calendar';
  }
  return null;
}

export function activeEngageAdsItem(pathname: string): EngageAdsSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'ads/campaigns' || rel.startsWith('ads/campaigns/')) return 'campaigns';
  if (rel === 'ads' || rel.startsWith('ads/')) return 'figures';
  return null;
}

export function activeEngageEmailItem(
  pathname: string,
  searchStr: string | undefined,
): EngageEmailSubItem | null {
  const rel = orgRelativePath(pathname);
  if (rel !== 'email') return null;
  const raw =
    typeof searchStr === 'string' && searchStr.length > 0
      ? new URLSearchParams(searchStr).get('tab')
      : typeof window !== 'undefined' && window.location?.pathname?.replace(/\/+$/, '').toLowerCase() === pathname.replace(/\/+$/, '').toLowerCase()
        ? new URLSearchParams(window.location.search).get('tab')
        : null;
  if (raw === 'audiences' || raw === 'contacts' || raw === 'import') return 'audiences';
  if (raw === 'templates' || raw === 'topics' || raw === 'domains' || raw === 'messages' || raw === 'api') return raw;
  if (raw === 'campaigns' || raw === 'sequences') return 'campaigns';
  return 'campaigns';
}
