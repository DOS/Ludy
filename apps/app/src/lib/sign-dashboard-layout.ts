// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic layout, greeting, status count, and sidebar shortcut helpers for the
// eSign Home Dashboard (Slice 86, #8762). Works 100% with AI off.
import { useEffect, useState } from 'react';
import type { SignEnvelopeSummary } from './sign-api.ts';

/** Signing links expiring within 72 hours (aligned with SignExpiringLinksPanel default). */
export const EXPIRING_SOON_WINDOW_HOURS = 72;
const EXPIRING_SOON_WINDOW_MS = EXPIRING_SOON_WINDOW_HOURS * 3_600_000;

export const PRIMARY_STATUS_TABS = [
  'all',
  'actionNeeded',
  'approvals',
  'waiting',
  'drafts',
  'completed',
  'closed',
] as const;

export const ANALYTICAL_VIEW_TABS = ['renewals', 'counterparties', 'receivables'] as const;

export type SignDashboardPrimaryTab = (typeof PRIMARY_STATUS_TABS)[number];
export type SignDashboardAnalyticalTab = (typeof ANALYTICAL_VIEW_TABS)[number];
export type SignDashboardTab = SignDashboardPrimaryTab | SignDashboardAnalyticalTab;

const ALL_VALID_TABS: ReadonlySet<string> = new Set<string>([
  ...PRIMARY_STATUS_TABS,
  ...ANALYTICAL_VIEW_TABS,
]);

export interface SignDashboardCounts {
  total: number;
  actionNeeded: number;
  waiting: number;
  completed: number;
  drafts: number;
  scheduled: number;
  expiringSoon: number;
  renewals: number;
  starred: number;
}

export interface SignDashboardSummaryParts {
  allClear: boolean;
  actionNeeded: number;
  expiringSoon: number;
  scheduled: number;
}

export interface SignSidebarShortcutSearch {
  tab?: SignDashboardTab;
  folder?: string;
  starred?: '1';
  scheduled?: '1';
  expiringSoon?: '1';
  create?: '1';
  stuck48h?: '1';
  view?: 'envelopes' | 'signers';
}

export interface ParsedSignSidebarState {
  isEnvelopesRoute: boolean;
  tab: SignDashboardTab;
  folderId: string | null;
  starredOnly: boolean;
  scheduledOnly: boolean;
  expiringSoonOnly: boolean;
  createRequested: boolean;
}

export const SIGN_SIDEBAR_NAV_EVENT = 'ludy:sign-sidebar-nav';

/**
 * Builds the `/o/<slug>/sign/envelopes` href with optional query params for eSign sidebar shortcuts.
 */
export function buildSignEnvelopesHref(
  slug: string,
  search?: SignSidebarShortcutSearch,
): string {
  const base = `/${encodeURIComponent(slug)}/sign/envelopes`;
  if (!search) return base;
  const params = new URLSearchParams();
  if (search.tab && search.tab !== 'all') params.set('tab', search.tab);
  if (search.folder) params.set('folder', search.folder);
  if (search.starred === '1') params.set('starred', '1');
  if (search.scheduled === '1') params.set('scheduled', '1');
  if (search.expiringSoon === '1') params.set('expiringSoon', '1');
  if (search.create === '1') params.set('create', '1');
  if (search.stuck48h === '1') params.set('stuck48h', '1');
  if (search.view === 'signers') params.set('view', 'signers');
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

/**
 * Notifies an already-mounted SignEnvelopesPage when the user clicks an eSign sidebar CTA or shortcut.
 */
export function notifySignSidebarNav(search: SignSidebarShortcutSearch): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent<SignSidebarShortcutSearch>(SIGN_SIDEBAR_NAV_EVENT, { detail: search }));
}

/**
 * Extracts a concise human-friendly greeting name from a display name or email address.
 * Returns null when no usable name can be derived so callers fall back to a generic greeting.
 */
export function extractGreetingFirstName(
  email?: string | null,
  displayName?: string | null,
): string | null {
  const trimmedName = displayName?.trim() ?? '';
  if (trimmedName.length > 0) {
    return trimmedName;
  }
  const trimmedEmail = email?.trim() ?? '';
  if (!trimmedEmail || !trimmedEmail.includes('@')) return null;
  const localPart = trimmedEmail.split('@')[0]?.trim() ?? '';
  if (!localPart) return null;
  const tokens = localPart.split(/[._+-]+/).filter((part) => part.length > 0);
  const candidate = tokens[0] ?? '';
  if (!candidate || /^\d+$/.test(candidate)) return null;
  return candidate.charAt(0).toUpperCase() + candidate.slice(1);
}

/** Returns true when an envelope is a draft scheduled for future dispatch. */
export function isEnvelopeScheduled(
  item: Pick<SignEnvelopeSummary, 'status' | 'scheduledSendAt'>,
): boolean {
  if (item.status !== 'draft' || !item.scheduledSendAt) return false;
  return Number.isFinite(Date.parse(item.scheduledSendAt));
}

/** Returns true when a sent/in-progress envelope expires within 72 hours from nowMs. */
export function isEnvelopeExpiringSoon(
  item: Pick<SignEnvelopeSummary, 'status' | 'expiresAt'>,
  nowMs: number | null,
): boolean {
  if (nowMs === null) return false;
  if ((item.status !== 'sent' && item.status !== 'in_progress') || !item.expiresAt) return false;
  const expiresMs = Date.parse(item.expiresAt);
  if (!Number.isFinite(expiresMs)) return false;
  const remainingMs = expiresMs - nowMs;
  return remainingMs > 0 && remainingMs <= EXPIRING_SOON_WINDOW_MS;
}

/**
 * Computes all Home Dashboard and eSign sidebar status counts from a single bounded envelope list.
 * Pass `nowMs: null` during SSR to avoid server/client hydration mismatches on time-windowed counts.
 */
export function computeDashboardStatusCounts(
  envelopes: readonly SignEnvelopeSummary[],
  renewalCount = 0,
  nowMs: number | null = null,
): SignDashboardCounts {
  let actionNeeded = 0;
  let waiting = 0;
  let completed = 0;
  let drafts = 0;
  let scheduled = 0;
  let expiringSoon = 0;
  let starred = 0;

  for (const item of envelopes) {
    if (item.starred) starred += 1;

    if (item.status === 'draft') {
      drafts += 1;
      if (isEnvelopeScheduled(item)) {
        scheduled += 1;
      }
    }

    if (
      item.status === 'draft' ||
      item.signerSummary.waitingForMe ||
      Boolean(item.waitingForMyApproval)
    ) {
      actionNeeded += 1;
    }

    if (item.status === 'sent' || item.status === 'in_progress') {
      waiting += 1;
      if (isEnvelopeExpiringSoon(item, nowMs)) {
        expiringSoon += 1;
      }
    }

    if (item.status === 'completed') {
      completed += 1;
    }
  }

  return {
    total: envelopes.length,
    actionNeeded,
    waiting,
    completed,
    drafts,
    scheduled,
    expiringSoon,
    renewals: Math.max(0, renewalCount),
    starred,
  };
}

/**
 * Produces structured 1-line summary metrics for the dashboard greeting subtitle.
 */
export function buildDashboardSummaryParts(
  counts: Pick<SignDashboardCounts, 'actionNeeded' | 'expiringSoon' | 'scheduled'>,
): SignDashboardSummaryParts {
  const actionNeeded = Math.max(0, counts.actionNeeded);
  const expiringSoon = Math.max(0, counts.expiringSoon);
  const scheduled = Math.max(0, counts.scheduled);
  return {
    allClear: actionNeeded === 0 && expiringSoon === 0 && scheduled === 0,
    actionNeeded,
    expiringSoon,
    scheduled,
  };
}

/**
 * Formats the 1-line greeting summary string using translated segments joined by a middle dot.
 */
export function formatDashboardSummaryLine(
  counts: Pick<SignDashboardCounts, 'actionNeeded' | 'expiringSoon' | 'scheduled'>,
  labels: {
    allClear: string;
    actionNeeded: (count: number) => string;
    expiringSoon: (count: number) => string;
    scheduled: (count: number) => string;
  },
): string {
  const parts = buildDashboardSummaryParts(counts);
  if (parts.allClear) return labels.allClear;
  const segments: string[] = [];
  if (parts.actionNeeded > 0) segments.push(labels.actionNeeded(parts.actionNeeded));
  if (parts.expiringSoon > 0) segments.push(labels.expiringSoon(parts.expiringSoon));
  if (parts.scheduled > 0) segments.push(labels.scheduled(parts.scheduled));
  return segments.join(' · ');
}

/**
 * Parses `/o/<slug>/sign/envelopes` pathname and search query to highlight active eSign sidebar shortcuts.
 */
export function parseSignSidebarShortcutState(
  pathname: string,
  searchStr?: string | null,
): ParsedSignSidebarState {
  const safePath = typeof pathname === 'string' ? pathname : '';
  const normalized = safePath.replace(/\/+$/, '');
  const isEnvelopesRoute = /^(?:\/o)?\/[^/]+\/sign\/envelopes$/i.test(normalized);
  const safeSearch = typeof searchStr === 'string' ? searchStr : '';
  const params = new URLSearchParams(safeSearch.startsWith('?') ? safeSearch.slice(1) : safeSearch);
  const rawTab = params.get('tab');
  const tab: SignDashboardTab = rawTab && ALL_VALID_TABS.has(rawTab) ? (rawTab as SignDashboardTab) : 'all';
  const rawFolder = params.get('folder')?.trim() ?? '';
  const folderId = rawFolder.length > 0 ? rawFolder : null;
  const starredOnly = params.get('starred') === '1' || params.get('starred') === 'true';
  const scheduledOnly = params.get('scheduled') === '1' || params.get('scheduled') === 'true';
  const expiringSoonOnly = params.get('expiringSoon') === '1' || params.get('expiringSoon') === 'true';
  const createRequested = params.get('create') === '1' || params.get('create') === 'true';
  return {
    isEnvelopesRoute,
    tab,
    folderId,
    starredOnly,
    scheduledOnly,
    expiringSoonOnly,
    createRequested,
  };
}

/**
 * Live eSign sidebar shortcut state hook mirroring useActiveMyWorkNavSelection:
 * stays in sync with TanStack Router location updates AND in-route pushState / SIGN_SIDEBAR_NAV_EVENT clicks.
 */
export function useActiveSignSidebarState(
  pathname: string,
  searchStr?: string | null,
): ParsedSignSidebarState {
  const [live, setLive] = useState<ParsedSignSidebarState>(() =>
    parseSignSidebarShortcutState(pathname, searchStr),
  );

  useEffect(() => {
    const base = parseSignSidebarShortcutState(pathname, searchStr);
    setLive(base);
    if (
      !base.isEnvelopesRoute ||
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    const onSidebarNav = (event: Event) => {
      const detail = (event as CustomEvent<SignSidebarShortcutSearch>).detail;
      if (!detail || detail.create === '1') return;
      if (detail.folder) {
        setLive({
          isEnvelopesRoute: true,
          tab: 'all',
          folderId: detail.folder,
          starredOnly: false,
          scheduledOnly: false,
          expiringSoonOnly: false,
          createRequested: false,
        });
        return;
      }
      if (detail.starred === '1') {
        setLive({
          isEnvelopesRoute: true,
          tab: 'all',
          folderId: null,
          starredOnly: true,
          scheduledOnly: false,
          expiringSoonOnly: false,
          createRequested: false,
        });
        return;
      }
      const nextTab: SignDashboardTab =
        detail.tab && ALL_VALID_TABS.has(detail.tab) ? detail.tab : 'all';
      setLive({
        isEnvelopesRoute: true,
        tab: nextTab,
        folderId: null,
        starredOnly: false,
        scheduledOnly: detail.scheduled === '1',
        expiringSoonOnly: detail.expiringSoon === '1',
        createRequested: false,
      });
    };
    const onPopState = () => {
      const nextSearch = typeof window.location?.search === 'string' ? window.location.search : '';
      setLive(parseSignSidebarShortcutState(pathname, nextSearch));
    };
    window.addEventListener(SIGN_SIDEBAR_NAV_EVENT, onSidebarNav);
    window.addEventListener('popstate', onPopState);
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(SIGN_SIDEBAR_NAV_EVENT, onSidebarNav);
        window.removeEventListener('popstate', onPopState);
      }
    };
  }, [pathname, searchStr]);

  return live;
}
