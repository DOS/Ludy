// SPDX-License-Identifier: AGPL-3.0-only
// URL ?tab= persistence and ?seg=/?clip=/?t= deep-link precedence helpers for MeetingDetailPage (#9221, hardened in #10935, clips in #12057, instant search deep-link ?t= in #12968).
import { parseClipParam } from './meeting-clips.ts';
import { parseDeepLinkSeconds } from './meeting-instant-search-highlight.ts';

export const MEETING_DETAIL_TABS = ['summary', 'transcript', 'followup', 'settings'] as const;
export type MeetingDetailTab = (typeof MEETING_DETAIL_TABS)[number];

const UNSAFE_URL_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu;

function cleanQueryToken(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value.replace(UNSAFE_URL_CHARS_RE, '').trim();
}

function sanitizePathname(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const cleaned = raw.replace(UNSAFE_URL_CHARS_RE, '').trim();
  if (cleaned === '') return '/';
  const withoutQueryOrHash = (cleaned.split(/[?#]/, 1)[0] ?? '').trim();
  if (withoutQueryOrHash === '') return '/';
  // Collapse leading slashes/backslashes (e.g. //evil.com/x or /\evil.com/x) into a single leading slash so the
  // resulting relative URL can never be interpreted as protocol-relative.
  const strippedLeading = withoutQueryOrHash.replace(/^[/\\]+/, '');
  return `/${strippedLeading}`;
}

function sanitizeHash(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw.replace(UNSAFE_URL_CHARS_RE, '').trim();
  if (cleaned === '' || cleaned === '#') return '';
  return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
}

/** True when `value` is a valid tab key on the Meeting Detail screen. */
export function isMeetingDetailTab(value: string | null | undefined): value is MeetingDetailTab {
  return typeof value === 'string' && (MEETING_DETAIL_TABS as readonly string[]).includes(value);
}

/**
 * Resolves the active Meeting Detail tab from URL query params while preserving `?seg=`, valid `?clip=`, and valid `?t=` deep-link precedence:
 * explicit `?tab=` always wins; otherwise a present non-blank `?seg=`, valid `?clip=`, or valid integer `?t=` opens `'transcript'`; otherwise `'summary'`.
 */
export function parseMeetingDetailTab(
  search: string | null | undefined,
  seg?: string | null,
  clip?: string | null,
  t?: number | string | null,
): MeetingDetailTab {
  const safeSearch = typeof search === 'string' ? search : '';
  const params = new URLSearchParams(safeSearch);
  const explicitTab = cleanQueryToken(params.get('tab'));
  if (isMeetingDetailTab(explicitTab)) return explicitTab;
  if (cleanQueryToken(params.get('seg')) !== '' || cleanQueryToken(seg) !== '') return 'transcript';
  const rawClip = cleanQueryToken(params.get('clip')) || cleanQueryToken(clip);
  if (rawClip !== '' && parseClipParam(rawClip) !== null) return 'transcript';
  const rawTime = cleanQueryToken(params.get('t'));
  if ((rawTime !== '' && parseDeepLinkSeconds(rawTime) !== null) || parseDeepLinkSeconds(t) !== null) {
    return 'transcript';
  }
  return 'summary';
}

/** Builds a relative URL updating `?tab=` while preserving `?seg=`, `?clip=`, `?t=`, unrelated query parameters, and hash. */
export function buildMeetingDetailTabUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
  tab: MeetingDetailTab,
): string {
  const safeLocation = location && typeof location === 'object' ? location : null;
  const rawSearch: unknown = safeLocation ? safeLocation.search : '';
  const safeSearch = typeof rawSearch === 'string' ? rawSearch : '';
  const params = new URLSearchParams(safeSearch);
  const safeTab: MeetingDetailTab = isMeetingDetailTab(tab) ? tab : 'summary';
  const hasSeg = cleanQueryToken(params.get('seg')) !== '';
  const rawClip = cleanQueryToken(params.get('clip'));
  const hasValidClip = rawClip !== '' && parseClipParam(rawClip) !== null;
  const rawTime = cleanQueryToken(params.get('t'));
  const hasValidTime = rawTime !== '' && parseDeepLinkSeconds(rawTime) !== null;
  if (safeTab === 'summary' && !hasSeg && !hasValidClip && !hasValidTime) {
    params.delete('tab');
  } else {
    params.set('tab', safeTab);
  }
  const pathname = sanitizePathname(safeLocation?.pathname);
  const query = params.toString();
  const hash = sanitizeHash(safeLocation?.hash);
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Builds a relative URL with `?clip=`, `?hl=`, and `?t=` removed while preserving `?tab=`, `?seg=`, other params, and hash. */
export function buildMeetingDetailWithoutClipUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
): string {
  const safeLocation = location && typeof location === 'object' ? location : null;
  const rawSearch: unknown = safeLocation ? safeLocation.search : '';
  const safeSearch = typeof rawSearch === 'string' ? rawSearch : '';
  const params = new URLSearchParams(safeSearch);
  params.delete('clip');
  params.delete('hl');
  params.delete('t');
  const pathname = sanitizePathname(safeLocation?.pathname);
  const query = params.toString();
  const hash = sanitizeHash(safeLocation?.hash);
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Removes `?clip=` and `?hl=` from `window.location` via `history.replaceState` without adding history entries. */
export function clearMeetingDetailClipUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const loc = window.location;
    const hist = window.history;
    if (!loc || !hist) return;
    const replaceState = hist.replaceState;
    if (typeof replaceState !== 'function') return;
    const rawPathname: unknown = loc.pathname;
    const rawSearch: unknown = loc.search;
    const rawHash: unknown = loc.hash;
    const pathname = typeof rawPathname === 'string' ? rawPathname : '';
    const search = typeof rawSearch === 'string' ? rawSearch : '';
    const hash = typeof rawHash === 'string' ? rawHash : '';
    const current = `${pathname}${search}${hash}`;
    const next = buildMeetingDetailWithoutClipUrl({ pathname, search, hash });
    if (next !== current) {
      let historyState: unknown = null;
      try {
        historyState = hist.state ?? null;
      } catch {
        historyState = null;
      }
      replaceState.call(hist, historyState, '', next);
    }
  } catch {
    // Ignore history or location API restrictions in sandboxed environments.
  }
}

/** Syncs the active Meeting Detail tab into `window.location` via `history.replaceState` without adding history entries. */
export function syncMeetingDetailTabUrl(tab: MeetingDetailTab): void {
  if (typeof window === 'undefined') return;
  try {
    const loc = window.location;
    const hist = window.history;
    if (!loc || !hist) return;
    const replaceState = hist.replaceState;
    if (typeof replaceState !== 'function') return;
    const rawPathname: unknown = loc.pathname;
    const rawSearch: unknown = loc.search;
    const rawHash: unknown = loc.hash;
    const pathname = typeof rawPathname === 'string' ? rawPathname : '';
    const search = typeof rawSearch === 'string' ? rawSearch : '';
    const hash = typeof rawHash === 'string' ? rawHash : '';
    const current = `${pathname}${search}${hash}`;
    const next = buildMeetingDetailTabUrl({ pathname, search, hash }, tab);
    if (next !== current) {
      let historyState: unknown = null;
      try {
        historyState = hist.state ?? null;
      } catch {
        historyState = null;
      }
      replaceState.call(hist, historyState, '', next);
    }
  } catch {
    // Ignore history or location API restrictions in sandboxed environments.
  }
}
