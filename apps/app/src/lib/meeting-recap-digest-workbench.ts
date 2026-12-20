// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for cross-meeting preparation, weekly digest triage/search/copy,
// quick-share content readiness, selective next-meeting agenda copy, and clipboard fallback (#9860).
// Operates strictly on already-loaded member data; zero extra RPCs and 100% functional with AI off.
import {
  DIGEST_LINES_MAX,
  briefItemDue,
  briefLines,
  vnDateOf,
  type BriefFacts,
  type BriefLine,
  type DigestFacts,
  type DigestMeeting,
  type MeetingResults,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import type { OpenActionMemberLike } from './open-actions-filters.ts';
import { foldWord } from './search-fold.ts';
import { foldSegmentWords, parseSearchTerms } from './transcript-search.ts';

export const BRIEF_FILTERS = ['all', 'decisions', 'items', 'commercial'] as const;
export type BriefFilter = (typeof BRIEF_FILTERS)[number];

export type BriefSectionKind =
  | 'decisions'
  | 'items'
  | 'deals'
  | 'supplier'
  | 'receivable'
  | 'sign';

export interface BriefSectionCounts {
  all: number;
  decisions: number;
  items: number;
  commercial: number;
  sectionCount: number;
  triageGroupCount: number;
}

export const DIGEST_KIND_FILTERS = ['all', 'decision', 'open'] as const;
export type DigestKindFilter = (typeof DIGEST_KIND_FILTERS)[number];

export interface DigestSummaryCounts {
  meetings: number;
  decisions: number;
  open: number;
  total: number;
}

export interface NumberedDigestDecision {
  n: number;
  text: string;
}

export interface NumberedDigestItem {
  n: number;
  item: SeriesOpenItem;
}

export interface FilteredDigestMeeting {
  meeting: DigestMeeting;
  decisions: NumberedDigestDecision[];
  items: NumberedDigestItem[];
}

export interface FilterDigestOptions {
  kind: DigestKindFilter;
  query?: string | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
}

export interface FilteredDigestResult {
  meetings: FilteredDigestMeeting[];
  visibleFacts: number;
  totalFacts: number;
}

export interface QuickShareReadiness {
  stage: 'published' | 'draft';
  decisionCount: number;
  itemCount: number;
  hasSummary: boolean;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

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

function scrubLoneSurrogates(value: string): string {
  const stripped = value.replace(/\p{Cs}/gu, '');
  return typeof stripped.toWellFormed === 'function' ? stripped.toWellFormed() : stripped;
}

function cleanInline(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(/\p{Cf}/gu, '')
    .replace(/[\u0085\u2028\u2029\s]+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function cleanMultiline(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  const lines = scrubLoneSurrogates(value)
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .split('\n')
    .map((line) => line.trim());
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

function parseStrictIsoDay(raw: string): { year: string; month: string; day: string } | null {
  const match = ISO_DAY_RE.exec(raw);
  if (!match) return null;
  const yearStr = match[1]!;
  const monthStr = match[2]!;
  const dayStr = match[3]!;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  if (!Number.isFinite(probe.getTime())) return null;
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return { year: yearStr, month: monthStr, day: dayStr };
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
  if (typeof iso !== 'string' || iso === '' || !Number.isFinite(Date.parse(iso))) return '';
  const day = vnDateOf(iso);
  return day !== '' ? formatDay(day, locale) : '';
}

function formatDigestTaskStatus(status: string, locale: 'vi' | 'en'): string {
  const cleanStatus = cleanInline(status);
  if (cleanStatus === '') return '';
  const labels = locale === 'en' ? DIGEST_TASK_STATUS_LABELS.en : DIGEST_TASK_STATUS_LABELS.vi;
  if (Object.hasOwn(labels, cleanStatus)) {
    return labels[cleanStatus]!;
  }
  return cleanStatus;
}

function resolveMemberName(
  members: readonly OpenActionMemberLike[],
  userId: string,
  fallback: string,
): string {
  const needle = typeof userId === 'string' ? userId.trim().toLowerCase() : '';
  if (needle !== '' && Array.isArray(members)) {
    for (const member of members) {
      if (!member || typeof member.userId !== 'string') continue;
      if (member.userId.trim().toLowerCase() !== needle) continue;
      const displayName = typeof member.displayName === 'string' ? cleanInline(member.displayName) : '';
      if (displayName !== '') return displayName;
      const email = typeof member.email === 'string' ? cleanInline(member.email) : '';
      if (email !== '') return email;
      break;
    }
  }
  return cleanInline(fallback);
}

function resolveDigestOwner(
  item: SeriesOpenItem,
  members: readonly OpenActionMemberLike[],
): string {
  const whoUserId = typeof item.whoUserId === 'string' ? item.whoUserId.trim() : '';
  if (whoUserId !== '') {
    return resolveMemberName(members, whoUserId, item.who) || cleanInline(item.assigneeSeat ?? '');
  }
  return cleanInline(item.assigneeSeat ?? '') || cleanInline(item.who);
}

function matchesSearchHaystack(haystack: string, trimmedQuery: string, terms: readonly string[]): boolean {
  if (trimmedQuery === '') return true;
  if (terms.length === 0) {
    return foldWord(haystack).includes(foldWord(trimmedQuery));
  }
  const words = foldSegmentWords(haystack);
  if (words.length === 0) return false;
  for (const term of terms) {
    if (!words.some((word) => word.startsWith(term))) return false;
  }
  return true;
}

/** Sanitizes a brief scope token so `brief-fact-${scope}-${n}` is always a valid unique DOM id. */
export function sanitizeBriefFactScope(scope: string): string {
  if (typeof scope !== 'string') return 'brief';
  const clean = scope.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return clean !== '' ? clean : 'brief';
}

/** Deterministic DOM id for a numbered fact row inside `BriefBody`. */
export function briefFactDomId(scope: string, factNumber: number): string {
  const safeFactNumber =
    typeof factNumber === 'number' && Number.isFinite(factNumber) && factNumber >= 0
      ? Math.floor(factNumber) || 0
      : 0;
  return `brief-fact-${sanitizeBriefFactScope(scope)}-${safeFactNumber}`;
}

/** Maps a `BriefLine['kind']` to its triage filter bucket. */
export function briefLineFilterBucket(kind: BriefLine['kind']): Exclude<BriefFilter, 'all'> {
  if (kind === 'decision') return 'decisions';
  if (kind === 'item') return 'items';
  return 'commercial';
}

/** True when a brief section should be visible under the selected triage filter. */
export function isBriefSectionVisible(section: BriefSectionKind, filter: BriefFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'decisions') return section === 'decisions';
  if (filter === 'items') return section === 'items';
  return (
    section === 'deals' ||
    section === 'supplier' ||
    section === 'receivable' ||
    section === 'sign'
  );
}

/** Computes deterministic section and triage-bucket counts for `BriefBody`. */
export function countBriefSections(
  facts: BriefFacts,
  precomputedLines?: readonly BriefLine[],
): BriefSectionCounts {
  const lines = precomputedLines ?? briefLines(facts);
  let decisions = 0;
  let items = 0;
  let deals = 0;
  let supplier = 0;
  let receivable = 0;
  let sign = 0;

  for (const line of lines) {
    switch (line.kind) {
      case 'decision':
        decisions += 1;
        break;
      case 'item':
        items += 1;
        break;
      case 'deal':
        deals += 1;
        break;
      case 'supplier_payable':
      case 'supplier_bill':
        supplier += 1;
        break;
      case 'customer_receivable':
      case 'customer_invoice':
        receivable += 1;
        break;
      case 'sign_contract':
      case 'sign_obligation':
        sign += 1;
        break;
    }
  }

  const hasSupplier = facts.supplier !== null && supplier > 0;
  const hasReceivable = facts.receivable !== null && receivable > 0;
  const hasSign = facts.sign !== null && sign > 0;
  const commercial = deals + (hasSupplier ? supplier : 0) + (hasReceivable ? receivable : 0) + (hasSign ? sign : 0);

  const sectionCount =
    (decisions > 0 ? 1 : 0) +
    (items > 0 ? 1 : 0) +
    (deals > 0 ? 1 : 0) +
    (hasSupplier ? 1 : 0) +
    (hasReceivable ? 1 : 0) +
    (hasSign ? 1 : 0);

  const triageGroupCount =
    (decisions > 0 ? 1 : 0) + (items > 0 ? 1 : 0) + (commercial > 0 ? 1 : 0);

  return {
    all: decisions + items + commercial,
    decisions,
    items,
    commercial,
    sectionCount,
    triageGroupCount,
  };
}

/** Computes deterministic weekly digest summary counts (meetings, decisions, open items). */
export function countDigestSummary(facts: DigestFacts): DigestSummaryCounts {
  let decisions = 0;
  let open = 0;
  let meetings = 0;
  let seen = 0;

  const rawMeetings = Array.isArray(facts?.meetings) ? facts.meetings : [];
  for (const meeting of rawMeetings) {
    if (!meeting) continue;
    let meetingFacts = 0;
    const rawDecisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];
    const rawItems = Array.isArray(meeting.items) ? meeting.items : [];
    for (let i = 0; i < rawDecisions.length; i += 1) {
      if (seen >= DIGEST_LINES_MAX) break;
      seen += 1;
      decisions += 1;
      meetingFacts += 1;
    }
    for (let i = 0; i < rawItems.length; i += 1) {
      if (seen >= DIGEST_LINES_MAX) break;
      seen += 1;
      open += 1;
      meetingFacts += 1;
    }
    if (meetingFacts > 0) meetings += 1;
    if (seen >= DIGEST_LINES_MAX) break;
  }

  return {
    meetings,
    decisions,
    open,
    total: decisions + open,
  };
}

/**
 * Filters weekly digest meetings by kind (`all` / `decision` / `open`) and Vietnamese
 * diacritic-insensitive search query while strictly preserving each fact's original
 * `digestLines(facts)` `[n]` numbering so Vy citations never drift.
 */
export function filterDigestMeetings(
  facts: DigestFacts,
  options: FilterDigestOptions,
): FilteredDigestResult {
  const members = Array.isArray(options.members) ? options.members : [];
  const trimmedQuery = typeof options.query === 'string' ? options.query.trim() : '';
  const terms = trimmedQuery !== '' ? parseSearchTerms(trimmedQuery) : [];
  const wantDecisions = options.kind === 'all' || options.kind === 'decision';
  const wantOpen = options.kind === 'all' || options.kind === 'open';

  const filteredMeetings: FilteredDigestMeeting[] = [];
  let n = 0;
  let visibleFacts = 0;

  const rawMeetings = Array.isArray(facts?.meetings) ? facts.meetings : [];
  for (const meeting of rawMeetings) {
    if (!meeting) continue;
    const keptDecisions: NumberedDigestDecision[] = [];
    const keptItems: NumberedDigestItem[] = [];
    const rawDecisions = Array.isArray(meeting.decisions) ? meeting.decisions : [];
    const rawItems = Array.isArray(meeting.items) ? meeting.items : [];
    const meetingTitle = typeof meeting.title === 'string' ? meeting.title : '';

    for (const decision of rawDecisions) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantDecisions) continue;
      const decisionText = typeof decision === 'string' ? decision : '';
      if (
        trimmedQuery === '' ||
        matchesSearchHaystack(`${meetingTitle} ${decisionText}`, trimmedQuery, terms)
      ) {
        keptDecisions.push({ n, text: decisionText });
        visibleFacts += 1;
      }
    }

    for (const item of rawItems) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantOpen || !item) continue;
      if (trimmedQuery === '') {
        keptItems.push({ n, item });
        visibleFacts += 1;
      } else {
        const owner = resolveDigestOwner(item, members);
        const itemTitle = typeof item.title === 'string' ? item.title : '';
        const haystack = owner !== '' ? `${meetingTitle} ${itemTitle} ${owner}` : `${meetingTitle} ${itemTitle}`;
        if (matchesSearchHaystack(haystack, trimmedQuery, terms)) {
          keptItems.push({ n, item });
          visibleFacts += 1;
        }
      }
    }

    if (keptDecisions.length > 0 || keptItems.length > 0) {
      filteredMeetings.push({
        meeting,
        decisions: keptDecisions,
        items: keptItems,
      });
    }

    if (n >= DIGEST_LINES_MAX) break;
  }

  return {
    meetings: filteredMeetings,
    visibleFacts,
    totalFacts: n,
  };
}

export interface FormatFilteredDigestOptions {
  locale?: 'vi' | 'en' | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
}

function formatFilteredOpenItem(
  n: number,
  item: SeriesOpenItem,
  locale: 'vi' | 'en',
  members: readonly OpenActionMemberLike[],
): string | null {
  const openLabel = locale === 'en' ? 'Open' : 'Còn dở';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const title = cleanMultiline(item.title);
  if (title === '') return null;
  const meta: string[] = [];
  const owner = resolveDigestOwner(item, members);
  if (owner !== '') meta.push(owner);
  if (item.assigned) {
    if (typeof item.taskStatus === 'string') {
      const statusLabel = formatDigestTaskStatus(item.taskStatus, locale);
      if (statusLabel !== '') meta.push(statusLabel);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const rawDue =
    item.due != null
      ? typeof item.due === 'string' && Number.isFinite(Date.parse(item.due))
        ? briefItemDue(item)
        : null
      : item.whenDate;
  if (typeof rawDue === 'string') {
    const formattedDue = formatDay(rawDue, locale);
    if (formattedDue !== '') {
      meta.push(`${duePrefix}: ${formattedDue}`);
    }
  }
  return meta.length > 0
    ? `- [${n}] ${openLabel}: ${title} (${meta.join(' | ')})`
    : `- [${n}] ${openLabel}: ${title}`;
}

/**
 * Formats filtered weekly digest rows into clean plain text while keeping each row's
 * original `[n]` numbering intact (never includes raw UUIDs or em dashes).
 */
export function formatFilteredDigestPlainText(
  days: DigestFacts['days'],
  filteredMeetings: readonly FilteredDigestMeeting[],
  options: FormatFilteredDigestOptions = {},
): string {
  if (!Array.isArray(filteredMeetings) || filteredMeetings.length === 0) return '';
  const locale = options.locale === 'en' ? 'en' : 'vi';
  const members = Array.isArray(options.members) ? options.members : [];
  const safeDays =
    typeof days === 'number' && Number.isFinite(days) && Math.floor(days) > 0
      ? Math.floor(days)
      : 7;
  const decisionLabel = locale === 'en' ? 'Decided' : 'Đã chốt';
  const fallbackTitle = locale === 'en' ? 'Meeting' : 'Cuộc họp';
  const header =
    locale === 'en'
      ? `This week in your meetings (Last ${safeDays} days, filtered)`
      : `Tuần này trong các cuộc họp của bạn (${safeDays} ngày gần đây, đã lọc)`;

  const sections: string[] = [header];
  let meetingNum = 0;

  for (const entry of filteredMeetings) {
    if (!entry || !entry.meeting) continue;
    const factLines: string[] = [];
    const decisions = Array.isArray(entry.decisions) ? entry.decisions : [];
    const items = Array.isArray(entry.items) ? entry.items : [];
    for (const decision of decisions) {
      if (!decision) continue;
      const text = cleanMultiline(decision.text);
      if (text === '') continue;
      factLines.push(`- [${decision.n}] ${decisionLabel}: ${text}`);
    }
    for (const entryItem of items) {
      if (!entryItem || !entryItem.item) continue;
      const formatted = formatFilteredOpenItem(entryItem.n, entryItem.item, locale, members);
      if (formatted !== null) factLines.push(formatted);
    }
    if (factLines.length > 0) {
      meetingNum += 1;
      const day = formatTimestampDay(entry.meeting.startedAt, locale);
      const title = cleanInline(entry.meeting.title) || fallbackTitle;
      const meetingHeader = day !== '' ? `${meetingNum}. ${title} (${day})` : `${meetingNum}. ${title}`;
      sections.push([meetingHeader, ...factLines].join('\n'));
    }
  }

  return sections.length > 1 ? sections.join('\n\n') : '';
}

/**
 * Selects checked next-meeting agenda items given a set of unchecked indices.
 * With an empty exclusion set (the default), returns all items in original order for
 * 100% backwards compatibility with `nextMeetingAgendaText` and `openItemsAgendaText`.
 */
export function selectNextMeetingAgendaItems(
  items: readonly string[],
  excludedIndices: ReadonlySet<number>,
): string[] {
  if (excludedIndices.size === 0) return [...items];
  const out: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (!excludedIndices.has(i)) out.push(items[i]!);
  }
  return out;
}

/** Computes live `selected / total` counts and whether all items are currently selected. */
export function countSelectedAgendaItems(
  total: number,
  excludedIndices: ReadonlySet<number>,
): { selected: number; total: number; allSelected: boolean } {
  const safeTotal =
    typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  let excludedValid = 0;
  if (safeTotal > 0 && excludedIndices && typeof excludedIndices[Symbol.iterator] === 'function') {
    for (const index of excludedIndices) {
      if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < safeTotal) {
        excludedValid += 1;
      }
    }
  }
  const selected = Math.max(0, safeTotal - excludedValid);
  return {
    selected,
    total: safeTotal,
    allSelected: safeTotal > 0 && selected === safeTotal,
  };
}

/** Deterministic content-readiness summary for Quick-Share sheet (stage badge + decision/action counts). */
export function getQuickShareReadiness(
  results: Pick<MeetingResults, 'published' | 'draft' | 'items'>,
): QuickShareReadiness {
  const publishedItems = results.items.filter((i) => i.stage === 'published');
  const hasPublishedAny = results.published !== null || publishedItems.length > 0;
  const stage: 'published' | 'draft' = hasPublishedAny ? 'published' : 'draft';
  const activeResult = stage === 'published' ? results.published : results.draft;
  const decisionCount = (activeResult?.decisions ?? []).filter((d) => d.trim() !== '').length;
  const itemCount = results.items.filter((i) => i.stage === stage).length;
  const hasSummary = Boolean(activeResult?.summary && activeResult.summary.trim() !== '');
  return {
    stage,
    decisionCount,
    itemCount,
    hasSummary,
  };
}

/**
 * Legacy `document.execCommand('copy')` fallback for environments where `navigator.clipboard`
 * is missing or denied. Uses a caller-provided textarea when present, or a temporary off-screen
 * textarea that is always cleaned up in `finally`.
 */
export function execCopyFallback(
  text: string,
  textarea?: HTMLTextAreaElement | null,
): boolean {
  if (typeof text !== 'string' || text === '' || typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  if (textarea) {
    try {
      textarea.focus?.();
      textarea.select?.();
      textarea.setSelectionRange?.(0, text.length);
      return document.execCommand('copy') === true;
    } catch {
      return false;
    }
  }
  if (typeof document.createElement !== 'function' || !document.body || typeof document.body.appendChild !== 'function') {
    return false;
  }
  const previouslyFocused = document.activeElement as
    | (Element & { focus?: () => void; isConnected?: boolean })
    | null
    | undefined;
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.readOnly = true;
  temp.setAttribute?.('aria-hidden', 'true');
  temp.tabIndex = -1;
  if (temp.style) {
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    temp.style.pointerEvents = 'none';
  }
  let appended = false;
  try {
    document.body.appendChild(temp);
    appended = true;
    temp.focus?.();
    temp.select?.();
    temp.setSelectionRange?.(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (appended) {
      try {
        if (typeof temp.remove === 'function') {
          temp.remove();
        } else if (temp.parentNode && typeof temp.parentNode.removeChild === 'function') {
          temp.parentNode.removeChild(temp);
        } else if (typeof document.body.removeChild === 'function') {
          document.body.removeChild(temp);
        }
      } catch {
        // Ignore cleanup errors if the temporary node was already detached.
      }
    }
    if (
      previouslyFocused &&
      previouslyFocused !== temp &&
      previouslyFocused.isConnected !== false &&
      typeof previouslyFocused.focus === 'function'
    ) {
      try {
        previouslyFocused.focus();
      } catch {
        // Ignore focus restoration errors on non-focusable or detached elements.
      }
    }
  }
}
