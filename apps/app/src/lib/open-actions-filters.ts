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
import type { ActionUrgencyBucket } from './meeting-action-inbox.ts';

export interface OpenActionsFilters {
  ownerScope: OpenActionOwnerScope;
  overdueOnly: boolean;
  partyId: string;
  dealId: string;
  projectId: string;
  q: string;
  urgency?: ActionUrgencyBucket | undefined;
  assigneeUserId?: string | undefined;
  meetingId?: string | undefined;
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
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz ]|$)/;
const NON_DEFAULT_OWNER_SCOPES: readonly Exclude<OpenActionOwnerScope, 'all'>[] = ['mine', 'unassigned'];
const NON_DEFAULT_URGENCY_BUCKETS: readonly Exclude<ActionUrgencyBucket, 'all'>[] = ['overdue', 'today', 'this_week'];
const NON_DEFAULT_GROUP_MODES: readonly Exclude<OpenActionsGroupMode, 'none'>[] = ['meeting', 'owner'];

function scrubLoneSurrogates(value: string): string {
  return value.replace(/\p{Cs}/gu, '');
}

function cleanInline(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(/\r\n?|\n|\u0085|\u2028|\u2029|\t/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function cleanMultiline(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  const lines = scrubLoneSurrogates(value)
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim());
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start] === '') start += 1;
  while (end > start && lines[end - 1] === '') end -= 1;
  if (start >= end) return '';
  return lines
    .slice(start, end)
    .map((line, index) => (index === 0 || line === '' ? line : `  ${line}`))
    .join('\n');
}

function normalizeIdKey(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return cleanInline(raw).toLowerCase();
}

function sanitizeUuidParam(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function sanitizeSearchParam(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = cleanInline(raw);
  if (cleaned === '') return '';
  return Array.from(cleaned).slice(0, OPEN_ACTIONS_SEARCH_MAX_CHARS).join('').trim();
}

function sanitizeRelativePathname(raw: string | undefined): string {
  if (typeof raw !== 'string') return '/';
  const scrubbed = scrubLoneSurrogates(raw)
    .replace(/[\r\n\t\u0085\u2028\u2029]/g, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .trim();
  const pathOnly = scrubbed.split(/[?#]/, 1)[0] ?? '';
  const normalizedSlashes = pathOnly.replace(/\\/g, '/').replace(/^\/+/, '');
  return `/${normalizedSlashes}`;
}

function sanitizeHash(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const scrubbed = scrubLoneSurrogates(raw)
    .replace(/[\r\n\t\u0085\u2028\u2029]/g, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .trim()
    .replace(/^#+/, '')
    .trim();
  return scrubbed !== '' ? `#${scrubbed}` : '';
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

/** True when any Open Actions filter is active (owner scope, urgency, overdue flag, assignee, meeting, linked entity, or search query). */
export function hasActiveOpenActionsFilter(filters: OpenActionsFilters): boolean {
  const urgency = filters.urgency !== undefined ? pickAllowlisted(filters.urgency, NON_DEFAULT_URGENCY_BUCKETS, 'all') : 'all';
  return (
    filters.ownerScope !== 'all' ||
    filters.overdueOnly ||
    urgency !== 'all' ||
    sanitizeUuidParam(filters.assigneeUserId) !== '' ||
    sanitizeUuidParam(filters.meetingId) !== '' ||
    filters.partyId !== '' ||
    filters.dealId !== '' ||
    filters.projectId !== '' ||
    sanitizeSearchParam(filters.q) !== ''
  );
}

/** Synchronously resets org-scoped entity/member/meeting filters when switching orgs. */
export function clearOrgScopedOpenActionsFilters(filters: OpenActionsFilters): OpenActionsFilters {
  const hasAssignee = typeof filters.assigneeUserId === 'string' && filters.assigneeUserId !== '';
  const hasMeeting = typeof filters.meetingId === 'string' && filters.meetingId !== '';
  if (filters.partyId === '' && filters.dealId === '' && filters.projectId === '' && !hasAssignee && !hasMeeting) {
    return filters;
  }
  const next: OpenActionsFilters = { ...filters, partyId: '', dealId: '', projectId: '' };
  if (hasAssignee) delete next.assigneeUserId;
  if (hasMeeting) delete next.meetingId;
  return next;
}

/** Parses and strictly allowlist-validates Open Actions filters and grouping from a URL query string. */
export function parseOpenActionsFilterUrl(search: string | null | undefined): OpenActionsUrlState {
  if (!search) {
    return { filters: { ...EMPTY_OPEN_ACTIONS_FILTERS }, groupBy: 'none' };
  }
  const params = new URLSearchParams(search);
  const overdueOnly = params.get('oaOverdue') === '1';
  const urgency = overdueOnly ? 'all' : pickAllowlisted(params.get('oaUrgency'), NON_DEFAULT_URGENCY_BUCKETS, 'all');
  const assigneeUserId = sanitizeUuidParam(params.get('oaAssignee'));
  const meetingId = sanitizeUuidParam(params.get('oaMeeting'));
  const filters: OpenActionsFilters = {
    ownerScope: pickAllowlisted(params.get('oaOwner'), NON_DEFAULT_OWNER_SCOPES, 'all'),
    overdueOnly,
    partyId: sanitizeUuidParam(params.get('oaParty')),
    dealId: sanitizeUuidParam(params.get('oaDeal')),
    projectId: sanitizeUuidParam(params.get('oaProject')),
    q: sanitizeSearchParam(params.get('oaQ')),
    ...(urgency !== 'all' ? { urgency } : {}),
    ...(assigneeUserId !== '' ? { assigneeUserId } : {}),
    ...(meetingId !== '' ? { meetingId } : {}),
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
  const params = new URLSearchParams(typeof location.search === 'string' ? location.search : '');
  const setOrDelete = (key: string, value: string | null) => {
    if (value !== null && value !== '') params.set(key, value);
    else params.delete(key);
  };
  const { filters, groupBy } = state;
  const cleanOwner = pickAllowlisted(filters.ownerScope, NON_DEFAULT_OWNER_SCOPES, 'all');
  const cleanUrgency = pickAllowlisted(filters.urgency ?? null, NON_DEFAULT_URGENCY_BUCKETS, 'all');
  const cleanGroup = pickAllowlisted(groupBy, NON_DEFAULT_GROUP_MODES, 'none');
  const cleanSearch = sanitizeSearchParam(filters.q);
  const cleanParty = sanitizeUuidParam(filters.partyId);
  const cleanDeal = sanitizeUuidParam(filters.dealId);
  const cleanProject = sanitizeUuidParam(filters.projectId);
  const cleanAssignee = sanitizeUuidParam(filters.assigneeUserId);
  const cleanMeeting = sanitizeUuidParam(filters.meetingId);

  setOrDelete('oaOwner', cleanOwner !== 'all' ? cleanOwner : null);
  setOrDelete('oaOverdue', filters.overdueOnly ? '1' : null);
  setOrDelete('oaUrgency', !filters.overdueOnly && cleanUrgency !== 'all' ? cleanUrgency : null);
  setOrDelete('oaAssignee', cleanAssignee !== '' ? cleanAssignee : null);
  setOrDelete('oaMeeting', cleanMeeting !== '' ? cleanMeeting : null);
  setOrDelete('oaGroup', cleanGroup !== 'none' ? cleanGroup : null);
  setOrDelete('oaQ', cleanSearch !== '' ? cleanSearch : null);
  setOrDelete('oaParty', cleanParty !== '' ? cleanParty : null);
  setOrDelete('oaDeal', cleanDeal !== '' ? cleanDeal : null);
  setOrDelete('oaProject', cleanProject !== '' ? cleanProject : null);

  const pathname = sanitizeRelativePathname(location.pathname);
  const query = params.toString();
  const hash = sanitizeHash(location.hash);
  return `${pathname}${query ? `?${query}` : ''}${hash}`;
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

function parseStrictIsoDay(raw: string): { year: string; month: string; day: string } | null {
  const match = ISO_DAY_RE.exec(raw);
  if (!match) return null;
  const [, yearStr, monthStr, dayStr] = match;
  if (!yearStr || !monthStr || !dayStr) return null;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return null;
  const probe = new Date(time);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year: yearStr, month: monthStr, day: dayStr };
}

function isValidIsoTimestamp(iso: unknown): iso is string {
  if (typeof iso !== 'string') return false;
  const clean = cleanInline(iso);
  if (clean === '') return false;
  const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
  if (!prefixMatch?.[1] || parseStrictIsoDay(prefixMatch[1]) === null) return false;
  return Number.isFinite(Date.parse(clean));
}

function formatDay(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInline(day);
  if (clean === '') return '';
  const parsed = parseStrictIsoDay(clean);
  if (parsed === null) return '';
  return locale === 'vi'
    ? `${parsed.day}/${parsed.month}/${parsed.year}`
    : `${parsed.year}-${parsed.month}-${parsed.day}`;
}

function formatTimestampDay(iso: string, locale: 'vi' | 'en'): string {
  if (!isValidIsoTimestamp(iso)) return '';
  const day = vnDateOf(cleanInline(iso));
  return day !== '' ? formatDay(day, locale) : '';
}

function resolveMemberName(
  members: readonly OpenActionMemberLike[],
  userId: string,
  fallback: string,
): string {
  const needle = normalizeIdKey(userId);
  if (needle !== '') {
    const found = members.find((m) => normalizeIdKey(m.userId) === needle);
    if (found) {
      const displayName = typeof found.displayName === 'string' ? cleanInline(found.displayName) : '';
      if (displayName !== '') return displayName;
      const email = typeof found.email === 'string' ? cleanInline(found.email) : '';
      if (email !== '') return email;
    }
  }
  return cleanInline(fallback);
}

function resolveOpenActionOwner(
  row: Pick<OpenActionItemRow, 'whoUserId' | 'who' | 'assigneeSeat'>,
  members: readonly OpenActionMemberLike[],
  unassignedLabel: string,
): { key: string; label: string } {
  const normalizedUserId = normalizeIdKey(row.whoUserId);
  if (normalizedUserId !== '') {
    const resolved = cleanInline(
      resolveMemberName(members, normalizedUserId, row.who) || (row.assigneeSeat ?? ''),
    );
    return {
      key: `user:${normalizedUserId}`,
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
  if (typeof row.whenDate === 'string' && row.whenDate.trim() !== '') {
    const formatted = formatDay(row.whenDate, locale);
    if (formatted !== '') return formatted;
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
  const customUnassigned = typeof options.unassignedLabel === 'string' ? cleanInline(options.unassignedLabel) : '';
  const unassignedLabel =
    customUnassigned !== '' ? customUnassigned : (locale === 'en' ? 'Unassigned' : 'Chưa giao');
  const untitledMeeting = locale === 'en' ? 'Untitled meeting' : 'Cuộc họp';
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
    if (title === '') {
      return meta.length > 0 ? `- [ ] (${meta.join(' | ')})` : '- [ ]';
    }
    return meta.length > 0 ? `- [ ] ${title} (${meta.join(' | ')})` : `- [ ] ${title}`;
  };

  if (options.groupBy === 'meeting') {
    const groups = new Map<
      string,
      { meetingTitle: string; day: string; items: Array<(typeof rows)[number]> }
    >();
    for (const row of rows) {
      const meetingKey = normalizeIdKey(row.meetingId);
      const title = cleanInline(row.meetingTitle);
      const day = formatTimestampDay(row.heldAt, locale);
      const existing = groups.get(meetingKey);
      if (existing) {
        existing.items.push(row);
        if (existing.meetingTitle === '' && title !== '') existing.meetingTitle = title;
        if (existing.day === '' && day !== '') existing.day = day;
      } else {
        groups.set(meetingKey, {
          meetingTitle: title,
          day,
          items: [row],
        });
      }
    }
    return [...groups.values()]
      .map((group) => {
        const meetingTitle = group.meetingTitle !== '' ? group.meetingTitle : untitledMeeting;
        const header = group.day !== '' ? `${meetingTitle} (${group.day})` : meetingTitle;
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
  vi: Object.assign(Object.create(null) as Record<string, string>, {
    todo: 'Chưa làm',
    in_progress: 'Đang làm',
    waiting: 'Đang chờ',
    in_review: 'Chờ duyệt',
  }),
  en: Object.assign(Object.create(null) as Record<string, string>, {
    todo: 'To do',
    in_progress: 'In progress',
    waiting: 'Waiting',
    in_review: 'In review',
  }),
};

function formatDigestTaskStatus(status: string, locale: 'vi' | 'en'): string {
  const cleanStatus = cleanInline(status);
  if (cleanStatus === '') return '';
  const labels = locale === 'en' ? DIGEST_TASK_STATUS_LABELS.en : DIGEST_TASK_STATUS_LABELS.vi;
  if (Object.hasOwn(labels, cleanStatus)) {
    const label = labels[cleanStatus];
    if (label !== undefined) return label;
  }
  return cleanStatus;
}

function normalizeCitationFacts(facts: readonly number[], maxLine: number): number[] {
  if (!Array.isArray(facts) || maxLine < 1) return [];
  const seen = new Set<number>();
  const valid: number[] = [];
  for (const n of facts) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > maxLine || seen.has(n)) continue;
    seen.add(n);
    valid.push(n);
  }
  return valid;
}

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
  const normalizedUserId = normalizeIdKey(item.whoUserId);
  const owner = normalizedUserId !== ''
    ? cleanInline(resolveMemberName(members, normalizedUserId, item.who) || (item.assigneeSeat ?? ''))
    : cleanInline(item.assigneeSeat ?? '') || cleanInline(item.who);
  if (owner !== '') meta.push(owner);
  if (item.assigned) {
    if (typeof item.taskStatus === 'string') {
      const statusLabel = formatDigestTaskStatus(item.taskStatus, locale);
      if (statusLabel !== '') meta.push(statusLabel);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const due =
    item.due !== null
      ? (isValidIsoTimestamp(item.due) ? briefItemDue({ due: cleanInline(item.due), whenDate: null }) : null)
      : briefItemDue({ due: null, whenDate: item.whenDate });
  if (typeof due === 'string') {
    const formattedDue = formatDay(due, locale);
    if (formattedDue !== '') {
      meta.push(`${duePrefix}: ${formattedDue}`);
    }
  }
  if (title === '') {
    return meta.length > 0 ? `- [${n}] ${openLabel}: (${meta.join(' | ')})` : `- [${n}] ${openLabel}`;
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
  const hasFacts = facts.meetings.some((m) => m.decisions.length > 0 || m.items.length > 0);
  if (!hasFacts) return '';

  const locale = options.locale ?? 'vi';
  const members = options.members ?? [];
  const header =
    locale === 'en'
      ? `This week in your meetings (Last ${facts.days} days)`
      : `Tuần này trong các cuộc họp của bạn (${facts.days} ngày gần đây)`;
  const sections: string[] = [header];

  const vy = options.vyAnswer ?? null;
  const daysMatch = options.vyAnswerDays === undefined || options.vyAnswerDays === facts.days;
  if (vy !== null && daysMatch && vy.state === 'written' && vy.sentences.length > 0) {
    let lines: ReturnType<typeof digestLines> | null = null;
    try {
      lines = digestLines(facts);
    } catch {
      lines = null;
    }
    if (lines !== null && lines.length > 0) {
      const pageKey = factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`));
      if (!isDigestAnswerStale(vy, lines.length, pageKey)) {
        const vyHeading = locale === 'en' ? 'Vy summary (draft):' : 'Vy tóm tắt (bản nháp):';
        const citePrefix = locale === 'en' ? 'Based on' : 'Căn cứ';
        const vyLines: string[] = [];
        for (const s of vy.sentences) {
          const text = cleanMultiline(s.text);
          if (text === '') continue;
          const validFacts = normalizeCitationFacts(s.facts, lines.length);
          vyLines.push(
            validFacts.length > 0
              ? `- ${text} (${citePrefix}: ${validFacts.join(', ')})`
              : `- ${text}`,
          );
        }
        if (vyLines.length > 0) {
          sections.push([vyHeading, ...vyLines].join('\n'));
        }
      }
    }
  }

  const decisionLabel = locale === 'en' ? 'Decided' : 'Đã chốt';
  const untitledMeeting = locale === 'en' ? 'Untitled meeting' : 'Cuộc họp';
  let n = 0;
  let meetingNum = 0;
  for (const meeting of facts.meetings) {
    const factLines: string[] = [];
    for (const decision of meeting.decisions) {
      n += 1;
      const cleanDecision = cleanMultiline(decision);
      factLines.push(cleanDecision !== '' ? `- [${n}] ${decisionLabel}: ${cleanDecision}` : `- [${n}] ${decisionLabel}`);
    }
    for (const item of meeting.items) {
      n += 1;
      factLines.push(formatDigestOpenItem(n, item, locale, members));
    }
    if (factLines.length > 0) {
      meetingNum += 1;
      const day = formatTimestampDay(meeting.startedAt, locale);
      const rawTitle = cleanInline(meeting.title);
      const title = rawTitle !== '' ? rawTitle : untitledMeeting;
      const meetingHeader = day !== '' ? `${meetingNum}. ${title} (${day})` : `${meetingNum}. ${title}`;
      sections.push([meetingHeader, ...factLines].join('\n'));
    }
  }

  return sections.join('\n\n');
}

/** Copies plain text to the clipboard; returns false when text is blank, unavailable, or denied. */
export async function copyPlainText(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (
    typeof text !== 'string' ||
    text.trim() === '' ||
    cleanInline(text) === '' ||
    typeof clipboard?.writeText !== 'function'
  ) {
    return false;
  }
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
