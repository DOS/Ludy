// SPDX-License-Identifier: AGPL-3.0-only
import {
  MEETING_PLATFORMS,
  MEETING_STATUSES,
  MEETING_VISIBILITIES,
  cleanLabelText,
  labelKey,
  labelProblem,
  vietnamDate,
  vietnamToday,
  type MeetingListItem,
  type MeetingListLink,
  type MeetingPlatform,
  type MeetingStatus,
  type MeetingSummary,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { foldWord } from './search-fold.ts';

export type MeetingMediaFilter = 'all' | 'audio' | 'video' | 'transcript';
export type MeetingDateRangeFilter = 'all' | '7d' | '30d' | 'this_month';
export type MeetingSort = 'started_desc' | 'started_asc' | 'title_asc' | 'duration_desc';

export interface MeetingListFilter {
  search: string;
  status: MeetingStatus | 'all';
  visibility: MeetingVisibility | 'all';
  media: MeetingMediaFilter;
  platform: MeetingPlatform | 'all';
  // A label of a meeting (#4955); '' is no label filter.
  label: string;
  // Linked entity filters (#8773); '' is no entity filter.
  partyId: string;
  dealId: string;
  projectId: string;
  // Quick-triage presets (#9683).
  mineOnly: boolean;
  hasOpenActions: boolean;
  dateRange: MeetingDateRangeFilter;
}

export interface MeetingFilterOptions {
  currentUserId?: string | null | undefined;
  now?: Date | undefined;
}

export interface MeetingsUrlState {
  filter: MeetingListFilter;
  sort: MeetingSort;
}

// Frozen so no caller can mutate the shared default filter in place; spread it to change a field.
export const EMPTY_MEETING_FILTER: Readonly<MeetingListFilter> = Object.freeze({
  search: '',
  status: 'all',
  visibility: 'all',
  media: 'all',
  platform: 'all',
  label: '',
  partyId: '',
  dealId: '',
  projectId: '',
  mineOnly: false,
  hasOpenActions: false,
  dateRange: 'all',
} satisfies MeetingListFilter);

const DAY_MS = 86_400_000;
const SEARCH_QUERY_MAX_CHARS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MEDIA_FILTERS: readonly Exclude<MeetingMediaFilter, 'all'>[] = ['audio', 'video', 'transcript'];
const DATE_RANGE_FILTERS: readonly Exclude<MeetingDateRangeFilter, 'all'>[] = ['7d', '30d', 'this_month'];
const SORT_MODES: readonly MeetingSort[] = ['started_desc', 'started_asc', 'title_asc', 'duration_desc'];

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function monthEndIsoDay(isoDay: string): string {
  const year = Number(isoDay.slice(0, 4));
  const month = Number(isoDay.slice(5, 7));
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
}

/** Computes Vietnam-calendar (Asia/Ho_Chi_Minh) inclusive [from, to] ISO days for a Recorded date range preset, or null for 'all'. */
export function meetingDateRangeBounds(
  range: MeetingDateRangeFilter,
  now: Date = new Date(),
): { from: string; to: string } | null {
  if (range !== '7d' && range !== '30d' && range !== 'this_month') return null;
  // An invalid clock (new Date(NaN)) would make vietnamToday throw a RangeError: read the real clock instead.
  const clock = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const today = vietnamToday(clock);
  if (range === '7d') return { from: shiftIsoDay(today, -6), to: today };
  if (range === '30d') return { from: shiftIsoDay(today, -29), to: today };
  return { from: `${today.slice(0, 7)}-01`, to: monthEndIsoDay(today) };
}

/** The meeting's start time in ms, falling back to its creation time when startedAt is missing or not a valid timestamp; NaN when neither is. */
function meetingStartMs(meeting: MeetingSummary): number {
  const started = typeof meeting.startedAt === 'string' ? Date.parse(meeting.startedAt) : Number.NaN;
  if (Number.isFinite(started)) return started;
  return typeof meeting.createdAt === 'string' ? Date.parse(meeting.createdAt) : Number.NaN;
}

/** Lowercased, trimmed id for case-insensitive UUID comparison; '' for a non-string. */
function idKey(id: unknown): string {
  return typeof id === 'string' ? id.trim().toLowerCase() : '';
}

/** Resets org-scoped entity filters (customer, deal, project) when navigating between orgs. */
export function clearOrgScopedMeetingFilters(filter: MeetingListFilter): MeetingListFilter {
  if (filter.partyId === '' && filter.dealId === '' && filter.projectId === '') return filter;
  return { ...filter, partyId: '', dealId: '', projectId: '' };
}

/** Counts non-search filter selections active in the Filter popover. */
export function countActiveMeetingFilters(filter: MeetingListFilter): number {
  let count = 0;
  if (filter.status !== 'all') count += 1;
  if (filter.visibility !== 'all') count += 1;
  if (filter.media !== 'all') count += 1;
  if (filter.platform !== 'all') count += 1;
  if (filter.label !== '') count += 1;
  if (filter.partyId !== '') count += 1;
  if (filter.dealId !== '') count += 1;
  if (filter.projectId !== '') count += 1;
  return count;
}

/** True when any filter dropdown, quick-triage preset, or title search term is active. */
export function hasActiveMeetingFilter(filter: MeetingListFilter): boolean {
  return (
    filter.search.trim() !== '' ||
    filter.mineOnly ||
    filter.hasOpenActions ||
    filter.dateRange !== 'all' ||
    countActiveMeetingFilters(filter) > 0
  );
}

function matchesMedia(meeting: MeetingSummary, media: MeetingMediaFilter): boolean {
  if (media === 'all') return true;
  if (media === 'audio') return meeting.hasAudio;
  if (media === 'video') return meeting.hasVideo;
  return meeting.hasTranscript;
}

function matchesDateRange(meeting: MeetingSummary, bounds: { from: string; to: string } | null): boolean {
  if (bounds === null) return true;
  const ms = meetingStartMs(meeting);
  if (!Number.isFinite(ms)) return false;
  const day = vietnamDate(new Date(ms));
  return day >= bounds.from && day <= bounds.to;
}

function sanitizeUuidParam(raw: string | null): string {
  if (raw === null) return '';
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function isStrippedSearchCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) || // DEL and C1 controls
    (code >= 0xd800 && code <= 0xdfff) || // lone surrogates (a well-formed pair iterates as one astral code point)
    code === 0x061c || // Arabic letter mark
    code === 0x200e ||
    code === 0x200f || // LRM, RLM
    (code >= 0x202a && code <= 0x202e) || // bidi embeddings and overrides
    (code >= 0x2066 && code <= 0x2069) // bidi isolates
  );
}

function sanitizeSearchParam(raw: string | null): string {
  if (typeof raw !== 'string') return '';
  // Strip C0/C1 controls, bidi controls and lone surrogates so pasted or malformed URLs cannot inject invisible or reordered text.
  let out = '';
  for (const ch of raw) {
    if (!isStrippedSearchCodePoint(ch.codePointAt(0) ?? 0)) out += ch;
  }
  // Cut by code points, never inside a surrogate pair.
  return Array.from(out.trim()).slice(0, SEARCH_QUERY_MAX_CHARS).join('').trim();
}

function sanitizeLabelParam(raw: string | null): string {
  if (raw === null) return '';
  return labelProblem(raw) === null ? cleanLabelText(raw) : '';
}

function pickAllowlisted<T extends string>(raw: string | null, allowed: readonly T[], fallback: T): T;
function pickAllowlisted<T extends string, F extends string>(raw: string | null, allowed: readonly T[], fallback: F): T | F;
function pickAllowlisted<T extends string, F extends string>(raw: string | null, allowed: readonly T[], fallback: F): T | F {
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  return (allowed as readonly string[]).includes(trimmed) ? (trimmed as T) : fallback;
}

/** Parses and strictly validates Recorded tab filters and sort from a URL query string. Malformed values are ignored cleanly. */
export function parseMeetingsFilterUrl(search: string | null | undefined): MeetingsUrlState {
  if (!search) {
    return { filter: { ...EMPTY_MEETING_FILTER }, sort: 'started_desc' };
  }
  const params = new URLSearchParams(search);
  const filter: MeetingListFilter = {
    search: sanitizeSearchParam(params.get('q')),
    status: pickAllowlisted(params.get('status'), MEETING_STATUSES, 'all'),
    visibility: pickAllowlisted(params.get('vis'), MEETING_VISIBILITIES, 'all'),
    media: pickAllowlisted(params.get('media'), MEDIA_FILTERS, 'all'),
    platform: pickAllowlisted(params.get('platform'), MEETING_PLATFORMS, 'all'),
    label: sanitizeLabelParam(params.get('label')),
    partyId: sanitizeUuidParam(params.get('party')),
    dealId: sanitizeUuidParam(params.get('deal')),
    projectId: sanitizeUuidParam(params.get('project')),
    mineOnly: params.get('mine') === '1',
    hasOpenActions: params.get('open') === '1',
    dateRange: pickAllowlisted(params.get('range'), DATE_RANGE_FILTERS, 'all'),
  };
  const sort = pickAllowlisted(params.get('sort'), SORT_MODES, 'started_desc');
  return { filter, sort };
}

/** Builds a relative URL preserving unrelated query parameters (such as meetingsTab/tab/tool/ask) and hash while updating Recorded filter/sort params. */
export function buildMeetingsFilterUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
  state: MeetingsUrlState,
): string {
  const params = new URLSearchParams(location.search ?? '');
  const setOrDelete = (key: string, value: string | null) => {
    if (value !== null && value !== '') params.set(key, value);
    else params.delete(key);
  };
  const { filter, sort } = state;
  const cleanSearch = sanitizeSearchParam(filter.search);
  setOrDelete('q', cleanSearch !== '' ? cleanSearch : null);
  // Only allowlisted values reach the URL, matching parseMeetingsFilterUrl, so corrupted runtime state never writes a bad param.
  const allowed = <T extends string>(value: unknown, list: readonly T[]): T | null =>
    typeof value === 'string' && (list as readonly string[]).includes(value) ? (value as T) : null;
  setOrDelete('status', allowed(filter.status, MEETING_STATUSES));
  setOrDelete('vis', allowed(filter.visibility, MEETING_VISIBILITIES));
  setOrDelete('media', allowed(filter.media, MEDIA_FILTERS));
  setOrDelete('platform', allowed(filter.platform, MEETING_PLATFORMS));
  const cleanLabel = sanitizeLabelParam(filter.label);
  setOrDelete('label', cleanLabel !== '' ? cleanLabel : null);
  const cleanParty = sanitizeUuidParam(filter.partyId);
  const cleanDeal = sanitizeUuidParam(filter.dealId);
  const cleanProject = sanitizeUuidParam(filter.projectId);
  setOrDelete('party', cleanParty !== '' ? cleanParty : null);
  setOrDelete('deal', cleanDeal !== '' ? cleanDeal : null);
  setOrDelete('project', cleanProject !== '' ? cleanProject : null);
  setOrDelete('mine', filter.mineOnly === true ? '1' : null);
  setOrDelete('open', filter.hasOpenActions === true ? '1' : null);
  setOrDelete('range', allowed(filter.dateRange, DATE_RANGE_FILTERS));
  const cleanSort = allowed(sort, SORT_MODES);
  setOrDelete('sort', cleanSort !== null && cleanSort !== 'started_desc' ? cleanSort : null);

  const query = params.toString();
  const hash = location.hash ?? '';
  return `${location.pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Persists Recorded tab filters and sort in the address bar via history.replaceState without polluting browser history. */
export function syncMeetingsFilterUrl(state: MeetingsUrlState): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  try {
    const current = `${window.location.pathname}${window.location.search ?? ''}${window.location.hash ?? ''}`;
    const next = buildMeetingsFilterUrl(window.location, state);
    if (next !== current) {
      window.history.replaceState(window.history.state ?? null, '', next);
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments.
  }
}

function meetingTimeMs(meeting: MeetingSummary): number {
  const ms = meetingStartMs(meeting);
  return Number.isFinite(ms) ? ms : 0;
}

/** Duration for sorting: a missing, non-finite or negative length sorts as -1 so the comparator stays total. */
function sortLengthSeconds(meeting: MeetingSummary): number {
  const s = meeting.lengthSeconds;
  return typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s : -1;
}

/** True when the meeting carries the label (the same label whatever the case); `labelsByMeeting` maps a meeting id to its labels. */
export function hasLabel(labelsByMeeting: ReadonlyMap<string, readonly string[]>, meetingId: string, label: string): boolean {
  const key = labelKey(label);
  if (key === '') return false;
  const labels = labelsByMeeting.get(meetingId) ?? labelsByMeeting.get(idKey(meetingId)) ?? [];
  return labels.some((l) => labelKey(l) === key);
}

/** The labels of the meetings on the list, by meeting id (#4966): each row of the list carries the labels of its meeting. */
export function labelsByMeetingOf(meetings: readonly MeetingListItem[]): Map<string, readonly string[]> {
  return new Map(meetings.map((m) => [m.id, m.labels] as const));
}

/** The most label choices the filter offers. */
const LABEL_CHOICES_MAX = 200;

/**
 * The choices of the label filter and how many of the listed meetings carry each, the most used first (#4966). The same label whatever the case is one choice (the first spelling met). They come from the
 * meetings on the list, the ones the filter can match, so a choice never lists nothing.
 */
export function labelChoicesOf(meetings: readonly MeetingListItem[]): Array<{ label: string; count: number }> {
  const counts = new Map<string, { label: string; count: number }>();
  for (const m of meetings) {
    // A meeting counts once per label, whatever the case of its spellings.
    const seenInMeeting = new Set<string>();
    for (const label of m.labels) {
      const key = labelKey(label);
      if (key === '' || seenInMeeting.has(key)) continue;
      seenInMeeting.add(key);
      const seen = counts.get(key);
      if (seen) seen.count += 1;
      else counts.set(key, { label, count: 1 });
    }
  }
  return [...counts.values()].toSorted((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, LABEL_CHOICES_MAX);
}

export interface MeetingEntityChoice {
  id: string;
  name: string;
  count: number;
}

export interface MeetingEntityChoices {
  parties: MeetingEntityChoice[];
  deals: MeetingEntityChoice[];
  projects: MeetingEntityChoice[];
}

/**
 * Distinct linked Customer (party), Deal, and Project choices across listed meetings (#8773),
 * ordered by usage count descending then name ascending.
 */
export function entityChoicesOf(meetings: readonly MeetingListItem[]): MeetingEntityChoices {
  const parties = new Map<string, MeetingEntityChoice>();
  const deals = new Map<string, MeetingEntityChoice>();
  const projects = new Map<string, MeetingEntityChoice>();
  for (const m of meetings) {
    const seen = new Set<string>();
    for (const link of m.links ?? []) {
      // An unknown kind is skipped, never counted as a project.
      const target = link.kind === 'party' ? parties : link.kind === 'deal' ? deals : link.kind === 'project' ? projects : null;
      if (target === null) continue;
      const id = idKey(link.id);
      const name = typeof link.name === 'string' ? link.name.trim() : '';
      if (id === '' || name === '') continue;
      const key = `${link.kind}:${id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cur = target.get(id);
      if (cur) cur.count += 1;
      else target.set(id, { id, name, count: 1 });
    }
  }
  const sortChoices = (map: Map<string, MeetingEntityChoice>) =>
    [...map.values()].toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, LABEL_CHOICES_MAX);
  return {
    parties: sortChoices(parties),
    deals: sortChoices(deals),
    projects: sortChoices(projects),
  };
}

/** Filters meetings client-side by title, status, visibility, media, platform, label, linked entity, and quick-triage presets, then applies the chosen sort.
 *
 * The entity filter (party, deal, project) reads the STORED links, which only the server sees whole: a row carries at most ten display links (#8773), so a meeting whose chosen entity is past the tenth would be left
 * out by a check on `links` (#8815). When the server was asked with the same entity filter (`meetings.meeting.list` takes partyId, dealId and projectId and matches `meeting_link`), pass the ids it answered as
 * `entityMatchIds`: the entity filter is then "the server matched it". Without it (the answer is not here yet) the display links are the best effort.
 */
export function filterAndSortMeetings<
  T extends MeetingSummary & { links?: readonly MeetingListLink[] | undefined; openActionCount?: number | undefined },
>(
  meetings: readonly T[],
  filter: MeetingListFilter,
  sort: MeetingSort,
  labelsByMeeting: ReadonlyMap<string, readonly string[]> = new Map(),
  entityMatchIds?: ReadonlySet<string> | undefined,
  options?: MeetingFilterOptions | undefined,
): T[] {
  const entityFilterOn = filter.partyId !== '' || filter.dealId !== '' || filter.projectId !== '';
  // NFC both sides so a decomposed (macOS NFD) Vietnamese title matches a composed query.
  const rawQuery = filter.search.trim().normalize('NFC').toLocaleLowerCase();
  const foldedQuery = foldWord(filter.search.trim());
  const dateBounds = meetingDateRangeBounds(filter.dateRange, options?.now);
  const currentUserId = idKey(options?.currentUserId);
  const partyId = idKey(filter.partyId);
  const dealId = idKey(filter.dealId);
  const projectId = idKey(filter.projectId);
  const matchIds = entityMatchIds === undefined ? undefined : new Set([...entityMatchIds].map(idKey));
  const hasLink = (m: T, kind: MeetingListLink['kind'], id: string) => (m.links ?? []).some((l) => l.kind === kind && idKey(l.id) === id);
  const filtered = meetings.filter((m) => {
    if (rawQuery !== '') {
      const titleLower = m.title.normalize('NFC').toLocaleLowerCase();
      const matchesTitle = titleLower.includes(rawQuery) || (foldedQuery !== '' && foldWord(m.title).includes(foldedQuery));
      if (!matchesTitle) return false;
    }
    if (filter.status !== 'all' && m.status !== filter.status) return false;
    if (filter.visibility !== 'all' && m.visibility !== filter.visibility) return false;
    if (!matchesMedia(m, filter.media)) return false;
    if (filter.platform !== 'all' && m.platform !== filter.platform) return false;
    if (filter.label !== '' && !hasLabel(labelsByMeeting, m.id, filter.label)) return false;
    if (filter.mineOnly) {
      if (currentUserId === '' || idKey(m.recorderUserId) !== currentUserId) return false;
    }
    if (filter.hasOpenActions) {
      const open = m.openActionCount;
      // NaN <= 0 is false, so a non-finite count must be rejected explicitly.
      if (typeof open !== 'number' || !Number.isFinite(open) || open <= 0) return false;
    }
    if (!matchesDateRange(m, dateBounds)) return false;
    if (entityFilterOn && matchIds !== undefined) {
      if (!matchIds.has(idKey(m.id))) return false;
    } else {
      if (partyId !== '' && !hasLink(m, 'party', partyId)) return false;
      if (dealId !== '' && !hasLink(m, 'deal', dealId)) return false;
      if (projectId !== '' && !hasLink(m, 'project', projectId)) return false;
    }
    return true;
  });

  return filtered.toSorted((a, b) => {
    if (sort === 'started_asc') {
      return meetingTimeMs(a) - meetingTimeMs(b) || a.id.localeCompare(b.id);
    }
    if (sort === 'title_asc') {
      return a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }) || meetingTimeMs(b) - meetingTimeMs(a) || a.id.localeCompare(b.id);
    }
    if (sort === 'duration_desc') {
      return sortLengthSeconds(b) - sortLengthSeconds(a) || meetingTimeMs(b) - meetingTimeMs(a) || a.id.localeCompare(b.id);
    }
    return meetingTimeMs(b) - meetingTimeMs(a) || a.id.localeCompare(b.id);
  });
}

export interface MeetingDurationLabels {
  hours: (hours: number) => string;
  hoursMinutes: (hours: number, minutes: number) => string;
  minutes: (minutes: number) => string;
  seconds: (seconds: number) => string;
  empty?: string;
}

/** Formats a meeting duration in seconds using caller-provided localized templates. */
export function formatMeetingDuration(seconds: number | null | undefined, labels: MeetingDurationLabels): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return labels.empty ?? '-';
  const rounded = Math.round(seconds);
  if (rounded < 60) return labels.seconds(rounded);
  const totalMinutes = Math.floor(rounded / 60);
  if (totalMinutes < 60) return labels.minutes(totalMinutes);
  const hours = Math.floor(totalMinutes / 60);
  const restMinutes = totalMinutes % 60;
  return restMinutes === 0 ? labels.hours(hours) : labels.hoursMinutes(hours, restMinutes);
}

const MEETINGS_TABS = ['recorded', 'today', 'upcoming', 'decisions', 'actions'] as const;
export type MeetingsTab = (typeof MEETINGS_TABS)[number];

/** True when `value` is a valid tab key on the Meetings hub page. */
export function isMeetingsTab(value: string | null | undefined): value is MeetingsTab {
  return typeof value === 'string' && (MEETINGS_TABS as readonly string[]).includes(value);
}

/** Resolves the active Meetings tab from a URL query string (`?meetingsTab=` or legacy `?tab=`). */
export function parseMeetingsTab(search: string | null | undefined): MeetingsTab {
  if (!search) return 'recorded';
  const params = new URLSearchParams(search);
  // An invalid ?meetingsTab= falls through to a valid legacy ?tab=.
  const tab = params.get('meetingsTab')?.trim();
  if (isMeetingsTab(tab)) return tab;
  const legacy = params.get('tab')?.trim();
  return isMeetingsTab(legacy) ? legacy : 'recorded';
}

/** Builds a relative URL preserving unrelated query parameters and hash while updating `?meetingsTab=`. */
export function buildMeetingsTabUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
  tab: MeetingsTab,
): string {
  const params = new URLSearchParams(location.search ?? '');
  params.delete('tab');
  const safeTab: MeetingsTab = isMeetingsTab(tab) ? tab : 'recorded';
  if (safeTab === 'recorded') {
    params.delete('meetingsTab');
  } else {
    params.set('meetingsTab', safeTab);
  }
  const query = params.toString();
  const hash = location.hash ?? '';
  // A path starting with // (or /\) would be read as protocol-relative, pointing at another host: collapse it to one slash.
  const pathname = location.pathname.replace(/^[/\\]{2,}/, '/');
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Persists the selected Meetings tab in the address bar without creating extra browser history entries. */
export function syncMeetingsTabUrl(tab: MeetingsTab): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  try {
    const current = `${window.location.pathname}${window.location.search ?? ''}${window.location.hash ?? ''}`;
    const next = buildMeetingsTabUrl(window.location, tab);
    if (next !== current) {
      window.history.replaceState(window.history.state ?? null, '', next);
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments.
  }
}

const MEETING_ROW_INLINE_BADGES_MAX = 2;

interface BadgeOverflowSlice<T> {
  visible: readonly T[];
  overflow: readonly T[];
  overflowCount: number;
}

/** Keeps at most `maxVisible` inline badges per group and collects remaining items for a `+N` disclosure popover. */
export function sliceMeetingRowBadges<T>(
  items: readonly T[],
  maxVisible = MEETING_ROW_INLINE_BADGES_MAX,
): BadgeOverflowSlice<T> {
  // NaN would yield overflowCount NaN (a "+NaN" badge): fall back to the default; +Infinity shows every item.
  const limit = typeof maxVisible === 'number' && !Number.isNaN(maxVisible) ? maxVisible : MEETING_ROW_INLINE_BADGES_MAX;
  const cap = limit === Number.POSITIVE_INFINITY ? items.length : Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 0));
  if (items.length <= cap) {
    return { visible: items, overflow: [], overflowCount: 0 };
  }
  return {
    visible: items.slice(0, cap),
    overflow: items.slice(cap),
    overflowCount: items.length - cap,
  };
}
