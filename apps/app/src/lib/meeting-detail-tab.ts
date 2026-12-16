// SPDX-License-Identifier: AGPL-3.0-only
// URL ?tab= persistence and ?seg= deep-link precedence helpers for MeetingDetailPage (#9221).

export const MEETING_DETAIL_TABS = ['summary', 'transcript', 'followup', 'settings'] as const;
export type MeetingDetailTab = (typeof MEETING_DETAIL_TABS)[number];

/** True when `value` is a valid tab key on the Meeting Detail screen. */
export function isMeetingDetailTab(value: string | null | undefined): value is MeetingDetailTab {
  return typeof value === 'string' && (MEETING_DETAIL_TABS as readonly string[]).includes(value);
}

/**
 * Resolves the active Meeting Detail tab from URL query params while preserving `?seg=` deep-link precedence:
 * explicit `?tab=` always wins; otherwise a present `?seg=` opens `'transcript'`; otherwise `'summary'`.
 */
export function parseMeetingDetailTab(search: string | null | undefined, seg?: string | null): MeetingDetailTab {
  const params = new URLSearchParams(search ?? '');
  const explicitTab = params.get('tab');
  if (isMeetingDetailTab(explicitTab)) return explicitTab;
  if (params.get('seg') || seg) return 'transcript';
  return 'summary';
}

/** Builds a relative URL updating `?tab=` while preserving `?seg=`, unrelated query parameters, and hash. */
export function buildMeetingDetailTabUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
  tab: MeetingDetailTab,
): string {
  const params = new URLSearchParams(location.search ?? '');
  const hasSeg = Boolean(params.get('seg'));
  if (tab === 'summary' && !hasSeg) {
    params.delete('tab');
  } else {
    params.set('tab', tab);
  }
  const query = params.toString();
  const hash = location.hash ?? '';
  return `${location.pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Syncs the active Meeting Detail tab into `window.location` via `history.replaceState` without adding history entries. */
export function syncMeetingDetailTabUrl(tab: MeetingDetailTab): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  try {
    const current = `${window.location.pathname}${window.location.search ?? ''}${window.location.hash ?? ''}`;
    const next = buildMeetingDetailTabUrl(window.location, tab);
    if (next !== current) {
      window.history.replaceState(window.history.state ?? null, '', next);
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments.
  }
}
