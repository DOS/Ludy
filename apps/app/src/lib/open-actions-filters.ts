// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for /meetings Open Actions URL-synced filters/grouping, org-switch tenancy reset,
// 1-click plain-text checklist formatting (flat / by-meeting / by-owner), Weekly Digest plain-text
// formatting (with strict non-stale Vy recap gating), and safe clipboard copy (#9694).
import {
  briefItemDue,
  digestLines,
  factsKeyOf,
  vnDateOf,
  type DigestAnswer,
  type DigestFacts,
  type OpenActionItemRow,
  type OpenActionOwnerScope,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';

export interface OpenActionsFilters {
  ownerScope: OpenActionOwnerScope;
  overdueOnly: boolean;
  partyId: string;
  dealId: string;
  projectId: string;
  q: string;
}

export const EMPTY_OPEN_ACTIONS_FILTERS: OpenActionsFilters = {
  ownerScope: 'all',
  overdueOnly: false,
  partyId: '',
  dealId: '',
  projectId: '',
  q: '',
};

export const OPEN_ACTIONS_GROUP_MODES = ['none', 'meeting', 'owner'] as const;
export type OpenActionsGroupMode = (typeof OPEN_ACTIONS_GROUP_MODES)[number];

export interface OpenActionsUrlState {
  filters: OpenActionsFilters;
  groupBy: OpenActionsGroupMode;
}

export interface OpenActionMemberLike {
  userId: string;
  displayName: string | null;
  email: string;
}

const OPEN_ACTIONS_SEARCH_MAX_CHARS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const NON_DEFAULT_OWNER_SCOPES: readonly Exclude<OpenActionOwnerScope, 'all'>[] = ['mine', 'unassigned'];
const NON_DEFAULT_GROUP_MODES: readonly Exclude<OpenActionsGroupMode, 'none'>[] = ['meeting', 'owner'];

function sanitizeUuidParam(raw: string | null): string {
  if (raw === null) return '';
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function sanitizeSearchParam(raw: string | null): string {
  if (raw === null) return '';
  // Strip ASCII control characters so pasted or malformed URLs cannot inject invisible text.
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return Array.from(out.trim()).slice(0, OPEN_ACTIONS_SEARCH_MAX_CHARS).join('');
}

function pickAllowlisted<T extends string, F extends string>(
  raw: string | null,
  allowed: readonly T[],
  fallback: F,
): T | F {
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  return (allowed as readonly string[]).includes(trimmed) ? (trimmed as T) : fallback;
}

/** True when any Open Actions filter is active (owner scope, overdue flag, linked entity, or search query). */
export function hasActiveOpenActionsFilter(filters: OpenActionsFilters): boolean {
  return (
    filters.ownerScope !== 'all' ||
    filters.overdueOnly ||
    filters.partyId !== '' ||
    filters.dealId !== '' ||
    filters.projectId !== '' ||
    filters.q.trim() !== ''
  );
}

/** Synchronously resets org-scoped entity filters (party, deal, project) when switching orgs. */
export function clearOrgScopedOpenActionsFilters(filters: OpenActionsFilters): OpenActionsFilters {
  if (filters.partyId === '' && filters.dealId === '' && filters.projectId === '') return filters;
  return { ...filters, partyId: '', dealId: '', projectId: '' };
}

/** Parses and strictly allowlist-validates Open Actions filters and grouping from a URL query string. */
export function parseOpenActionsFilterUrl(search: string | null | undefined): OpenActionsUrlState {
  if (!search) {
    return { filters: { ...EMPTY_OPEN_ACTIONS_FILTERS }, groupBy: 'none' };
  }
  const params = new URLSearchParams(search);
  const filters: OpenActionsFilters = {
    ownerScope: pickAllowlisted(params.get('oaOwner'), NON_DEFAULT_OWNER_SCOPES, 'all'),
    overdueOnly: params.get('oaOverdue') === '1',
    partyId: sanitizeUuidParam(params.get('oaParty')),
    dealId: sanitizeUuidParam(params.get('oaDeal')),
    projectId: sanitizeUuidParam(params.get('oaProject')),
    q: sanitizeSearchParam(params.get('oaQ')),
  };
  const groupBy = pickAllowlisted(params.get('oaGroup'), NON_DEFAULT_GROUP_MODES, 'none');
  return { filters, groupBy };
}

/**
 * Builds a relative URL preserving unrelated query parameters (such as meetingsTab, tab, tool, ask,
 * and Recorded tab filters) and hash while updating Open Actions filter/grouping params.
 */
export function buildOpenActionsFilterUrl(
  location: { pathname: string; search?: string | undefined; hash?: string | undefined },
  state: OpenActionsUrlState,
): string {
  const params = new URLSearchParams(location.search ?? '');
  const setOrDelete = (key: string, value: string | null) => {
    if (value !== null && value !== '') params.set(key, value);
    else params.delete(key);
  };
  const { filters, groupBy } = state;
  const cleanOwner = pickAllowlisted(filters.ownerScope, NON_DEFAULT_OWNER_SCOPES, 'all');
  const cleanGroup = pickAllowlisted(groupBy, NON_DEFAULT_GROUP_MODES, 'none');
  const cleanSearch = sanitizeSearchParam(filters.q);
  const cleanParty = sanitizeUuidParam(filters.partyId);
  const cleanDeal = sanitizeUuidParam(filters.dealId);
  const cleanProject = sanitizeUuidParam(filters.projectId);

  setOrDelete('oaOwner', cleanOwner !== 'all' ? cleanOwner : null);
  setOrDelete('oaOverdue', filters.overdueOnly ? '1' : null);
  setOrDelete('oaGroup', cleanGroup !== 'none' ? cleanGroup : null);
  setOrDelete('oaQ', cleanSearch !== '' ? cleanSearch : null);
  setOrDelete('oaParty', cleanParty !== '' ? cleanParty : null);
  setOrDelete('oaDeal', cleanDeal !== '' ? cleanDeal : null);
  setOrDelete('oaProject', cleanProject !== '' ? cleanProject : null);

  const query = params.toString();
  const hash = location.hash ?? '';
  return `${location.pathname}${query ? `?${query}` : ''}${hash}`;
}

/** Persists Open Actions filters and grouping in the address bar via diff-guarded history.replaceState. */
export function syncOpenActionsFilterUrl(state: OpenActionsUrlState): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  try {
    const current = `${window.location.pathname}${window.location.search ?? ''}${window.location.hash ?? ''}`;
    const next = buildOpenActionsFilterUrl(window.location, state);
    if (next !== current) {
      window.history.replaceState(window.history.state ?? null, '', next);
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments.
  }
}

function cleanInline(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

function cleanMultiline(value: string): string {
  return value.replace(/\r\n?/g, '\n').trim().replaceAll('\n', '\n  ');
}

function formatDay(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInline(day);
  if (locale === 'vi') {
    const m = ISO_DAY_RE.exec(clean);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  return clean;
}

function formatTimestampDay(iso: string, locale: 'vi' | 'en'): string {
  const day = vnDateOf(iso);
  return day !== '' ? formatDay(day, locale) : '';
}

function resolveMemberName(
  members: readonly OpenActionMemberLike[],
  userId: string,
  fallback: string,
): string {
  const found = members.find((m) => m.userId === userId);
  if (found) {
    const label = found.displayName?.trim() || found.email.trim();
    if (label !== '') return label;
  }
  return fallback;
}

function resolveOpenActionOwner(
  row: Pick<OpenActionItemRow, 'whoUserId' | 'who' | 'assigneeSeat'>,
  members: readonly OpenActionMemberLike[],
  unassignedLabel: string,
): { key: string; label: string } {
  if (row.whoUserId) {
    const resolved = cleanInline(
      resolveMemberName(members, row.whoUserId, row.who) || (row.assigneeSeat ?? ''),
    );
    return {
      key: `user:${row.whoUserId}`,
      label: resolved !== '' ? resolved : unassignedLabel,
    };
  }
  const seat = cleanInline(row.assigneeSeat ?? '');
  if (seat !== '') {
    return { key: `seat:${seat.normalize('NFC').toLowerCase()}`, label: seat };
  }
  const spoken = cleanInline(row.who);
  if (spoken !== '') {
    return { key: `spoken:${spoken.normalize('NFC').toLowerCase()}`, label: spoken };
  }
  return { key: 'unassigned', label: unassignedLabel };
}

function formatChecklistDue(
  row: Pick<OpenActionItemRow, 'whenDate' | 'when'>,
  locale: 'vi' | 'en',
): string | null {
  if (row.whenDate !== null && row.whenDate.trim() !== '') {
    return formatDay(row.whenDate, locale);
  }
  const spoken = cleanInline(row.when);
  return spoken !== '' ? spoken : null;
}

export interface FormatOpenActionsChecklistOptions {
  groupBy: OpenActionsGroupMode;
  locale?: 'vi' | 'en' | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
  unassignedLabel?: string | undefined;
}

/**
 * Formats strictly the currently visible RLS-authorized open action rows as clean plain text
 * respecting the active grouping (none/flat, meeting, or owner), showing due/overdue indicators,
 * assignee, and meeting title without exposing raw user UUIDs or em dashes.
 */
export function formatOpenActionsChecklistPlainText(
  rows: readonly Pick<
    OpenActionItemRow,
    'meetingId' | 'meetingTitle' | 'heldAt' | 'title' | 'who' | 'whoUserId' | 'assigneeSeat' | 'when' | 'whenDate' | 'overdue'
  >[],
  options: FormatOpenActionsChecklistOptions,
): string {
  if (rows.length === 0) return '';
  const locale = options.locale ?? 'vi';
  const members = options.members ?? [];
  const unassignedLabel =
    options.unassignedLabel ?? (locale === 'en' ? 'Unassigned' : 'Chưa giao');
  const overdueTag = locale === 'en' ? 'OVERDUE' : 'QUÁ HẠN';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';

  const formatRowLine = (
    row: (typeof rows)[number],
    opts: { includeOwner: boolean; includeMeeting: boolean },
  ): string => {
    const title = cleanMultiline(row.title);
    const meta: string[] = [];
    if (row.overdue) meta.push(overdueTag);
    const due = formatChecklistDue(row, locale);
    if (due !== null) meta.push(`${duePrefix}: ${due}`);
    if (opts.includeOwner) {
      meta.push(resolveOpenActionOwner(row, members, unassignedLabel).label);
    }
    if (opts.includeMeeting) {
      const meetingTitle = cleanInline(row.meetingTitle);
      if (meetingTitle !== '') meta.push(meetingTitle);
    }
    return meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`;
  };

  if (options.groupBy === 'meeting') {
    const groups = new Map<
      string,
      { meetingTitle: string; heldAt: string; items: Array<(typeof rows)[number]> }
    >();
    for (const row of rows) {
      const existing = groups.get(row.meetingId);
      if (existing) {
        existing.items.push(row);
      } else {
        groups.set(row.meetingId, {
          meetingTitle: cleanInline(row.meetingTitle),
          heldAt: row.heldAt,
          items: [row],
        });
      }
    }
    return [...groups.values()]
      .map((group) => {
        const day = formatTimestampDay(group.heldAt, locale);
        const header = day !== '' ? `${group.meetingTitle} (${day})` : group.meetingTitle;
        const lines = group.items.map((row) =>
          formatRowLine(row, { includeOwner: true, includeMeeting: false }),
        );
        return [header, ...lines].join('\n');
      })
      .join('\n\n');
  }

  if (options.groupBy === 'owner') {
    const groups = new Map<string, { label: string; items: Array<(typeof rows)[number]> }>();
    for (const row of rows) {
      const owner = resolveOpenActionOwner(row, members, unassignedLabel);
      const existing = groups.get(owner.key);
      if (existing) {
        existing.items.push(row);
      } else {
        groups.set(owner.key, { label: owner.label, items: [row] });
      }
    }
    return [...groups.values()]
      .map((group) => {
        const lines = group.items.map((row) =>
          formatRowLine(row, { includeOwner: false, includeMeeting: true }),
        );
        return [group.label, ...lines].join('\n');
      })
      .join('\n\n');
  }

  return rows
    .map((row) => formatRowLine(row, { includeOwner: true, includeMeeting: true }))
    .join('\n');
}

/**
 * True when Vy's digest recap is stale relative to the currently displayed numbered facts
 * (either line count differs or the fact-content hash `factsKey` differs).
 */
export function isDigestAnswerStale(
  answer: Pick<DigestAnswer, 'lines' | 'factsKey'>,
  count?: number,
  pageKey?: string,
): boolean {
  return (
    (count !== undefined && answer.lines !== count) ||
    (pageKey !== undefined && answer.factsKey !== undefined && answer.factsKey !== pageKey)
  );
}

const DIGEST_TASK_STATUS_LABELS: Record<'vi' | 'en', Record<string, string>> = {
  vi: {
    todo: 'Chưa làm',
    in_progress: 'Đang làm',
    waiting: 'Đang chờ',
    in_review: 'Chờ duyệt',
  },
  en: {
    todo: 'To do',
    in_progress: 'In progress',
    waiting: 'Waiting',
    in_review: 'In review',
  },
};

function formatDigestOpenItem(
  n: number,
  item: SeriesOpenItem,
  locale: 'vi' | 'en',
  members: readonly OpenActionMemberLike[],
): string {
  const openLabel = locale === 'en' ? 'Open' : 'Còn dở';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const title = cleanMultiline(item.title);
  const meta: string[] = [];
  const owner = item.whoUserId
    ? cleanInline(resolveMemberName(members, item.whoUserId, item.who) || (item.assigneeSeat ?? ''))
    : cleanInline(item.assigneeSeat ?? '') || cleanInline(item.who);
  if (owner !== '') meta.push(owner);
  if (item.assigned) {
    if (item.taskStatus !== null) {
      meta.push(DIGEST_TASK_STATUS_LABELS[locale][item.taskStatus] ?? item.taskStatus);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const due = briefItemDue(item);
  if (due !== null) {
    meta.push(`${duePrefix}: ${formatDay(due, locale)}`);
  }
  return meta.length > 0
    ? `- [${n}] ${openLabel}: ${title} (${meta.join(' | ')})`
    : `- [${n}] ${openLabel}: ${title}`;
}

export interface FormatWeeklyDigestOptions {
  locale?: 'vi' | 'en' | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
  vyAnswer?: DigestAnswer | null | undefined;
  vyAnswerDays?: DigestFacts['days'] | undefined;
}

/**
 * Formats visible deterministic Weekly Digest facts (selected 7/14/30d window, published decisions,
 * and open action items) as clean plain text for Zalo/email recap. Includes Vy's recap sentences
 * strictly when freshly generated, written, matching the visible window, and non-stale against
 * the current facts' line count and content hash.
 */
export function formatWeeklyDigestPlainText(
  facts: DigestFacts,
  options: FormatWeeklyDigestOptions = {},
): string {
  if (facts.empty || facts.meetings.length === 0) return '';
  const locale = options.locale ?? 'vi';
  const members = options.members ?? [];
  const lines = digestLines(facts);
  if (lines.length === 0) return '';

  const pageKey = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
  const header =
    locale === 'en'
      ? `This week in your meetings (Last ${facts.days} days)`
      : `Tuần này trong các cuộc họp của bạn (${facts.days} ngày gần đây)`;
  const sections: string[] = [header];

  const vy = options.vyAnswer ?? null;
  const daysMatch = options.vyAnswerDays === undefined || options.vyAnswerDays === facts.days;
  if (
    vy !== null &&
    daysMatch &&
    vy.state === 'written' &&
    vy.sentences.length > 0 &&
    !isDigestAnswerStale(vy, lines.length, pageKey)
  ) {
    const vyHeading = locale === 'en' ? 'Vy summary (draft):' : 'Vy tóm tắt (bản nháp):';
    const citePrefix = locale === 'en' ? 'Based on' : 'Căn cứ';
    const vyLines = vy.sentences.map(
      (s) => `- ${cleanMultiline(s.text)} (${citePrefix}: ${s.facts.join(', ')})`,
    );
    sections.push([vyHeading, ...vyLines].join('\n'));
  }

  const decisionLabel = locale === 'en' ? 'Decided' : 'Đã chốt';
  let n = 0;
  let meetingNum = 0;
  for (const meeting of facts.meetings) {
    const factLines: string[] = [];
    for (const decision of meeting.decisions) {
      n += 1;
      factLines.push(`- [${n}] ${decisionLabel}: ${cleanMultiline(decision)}`);
    }
    for (const item of meeting.items) {
      n += 1;
      factLines.push(formatDigestOpenItem(n, item, locale, members));
    }
    if (factLines.length > 0) {
      meetingNum += 1;
      const day = formatTimestampDay(meeting.startedAt, locale);
      const title = cleanInline(meeting.title);
      const meetingHeader = day !== '' ? `${meetingNum}. ${title} (${day})` : `${meetingNum}. ${title}`;
      sections.push([meetingHeader, ...factLines].join('\n'));
    }
  }

  return sections.join('\n\n');
}

/** Copies plain text to the clipboard; returns false when text is empty, unavailable, or denied. */
export async function copyPlainText(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (text === '' || !clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
