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

function cleanInline(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
}

function cleanMultiline(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Zl}\p{Zp}]/gu, '\n')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .replaceAll('\n', '\n  ');
}

function formatDay(day: string, locale: 'vi' | 'en'): string {
  const clean = cleanInline(day);
  if (locale === 'vi') {
    const match = ISO_DAY_RE.exec(clean);
    if (match) return `${match[3]}/${match[2]}/${match[1]}`;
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

function resolveDigestOwner(
  item: SeriesOpenItem,
  members: readonly OpenActionMemberLike[],
): string {
  if (item.whoUserId) {
    return cleanInline(
      resolveMemberName(members, item.whoUserId, item.who) || (item.assigneeSeat ?? ''),
    );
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
  const clean = scope.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return clean !== '' ? clean : 'brief';
}

/** Deterministic DOM id for a numbered fact row inside `BriefBody`. */
export function briefFactDomId(scope: string, factNumber: number): string {
  return `brief-fact-${sanitizeBriefFactScope(scope)}-${factNumber}`;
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

  for (const meeting of facts.meetings) {
    let meetingFacts = 0;
    for (let i = 0; i < meeting.decisions.length; i += 1) {
      if (seen >= DIGEST_LINES_MAX) break;
      seen += 1;
      decisions += 1;
      meetingFacts += 1;
    }
    for (let i = 0; i < meeting.items.length; i += 1) {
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
  const members = options.members ?? [];
  const trimmedQuery = options.query?.trim() ?? '';
  const terms = trimmedQuery !== '' ? parseSearchTerms(trimmedQuery) : [];
  const wantDecisions = options.kind === 'all' || options.kind === 'decision';
  const wantOpen = options.kind === 'all' || options.kind === 'open';

  const filteredMeetings: FilteredDigestMeeting[] = [];
  let n = 0;
  let visibleFacts = 0;

  for (const meeting of facts.meetings) {
    const keptDecisions: NumberedDigestDecision[] = [];
    const keptItems: NumberedDigestItem[] = [];

    for (const decision of meeting.decisions) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantDecisions) continue;
      if (
        trimmedQuery === '' ||
        matchesSearchHaystack(`${meeting.title} ${decision}`, trimmedQuery, terms)
      ) {
        keptDecisions.push({ n, text: decision });
        visibleFacts += 1;
      }
    }

    for (const item of meeting.items) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantOpen) continue;
      if (trimmedQuery === '') {
        keptItems.push({ n, item });
        visibleFacts += 1;
      } else {
        const owner = resolveDigestOwner(item, members);
        const haystack = owner !== '' ? `${meeting.title} ${item.title} ${owner}` : `${meeting.title} ${item.title}`;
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
): string {
  const openLabel = locale === 'en' ? 'Open' : 'Còn dở';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const title = cleanMultiline(item.title);
  const meta: string[] = [];
  const owner = resolveDigestOwner(item, members);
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

/**
 * Formats filtered weekly digest rows into clean plain text while keeping each row's
 * original `[n]` numbering intact (never includes raw UUIDs or em dashes).
 */
export function formatFilteredDigestPlainText(
  days: DigestFacts['days'],
  filteredMeetings: readonly FilteredDigestMeeting[],
  options: FormatFilteredDigestOptions = {},
): string {
  if (filteredMeetings.length === 0) return '';
  const locale = options.locale ?? 'vi';
  const members = options.members ?? [];
  const decisionLabel = locale === 'en' ? 'Decided' : 'Đã chốt';
  const header =
    locale === 'en'
      ? `This week in your meetings (Last ${days} days, filtered)`
      : `Tuần này trong các cuộc họp của bạn (${days} ngày gần đây, đã lọc)`;

  const sections: string[] = [header];
  let meetingNum = 0;

  for (const entry of filteredMeetings) {
    const factLines: string[] = [];
    for (const decision of entry.decisions) {
      factLines.push(`- [${decision.n}] ${decisionLabel}: ${cleanMultiline(decision.text)}`);
    }
    for (const { n, item } of entry.items) {
      factLines.push(formatFilteredOpenItem(n, item, locale, members));
    }
    if (factLines.length > 0) {
      meetingNum += 1;
      const day = formatTimestampDay(entry.meeting.startedAt, locale);
      const title = cleanInline(entry.meeting.title);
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
  const safeTotal = Math.max(0, total);
  let excludedValid = 0;
  for (const index of excludedIndices) {
    if (Number.isInteger(index) && index >= 0 && index < safeTotal) {
      excludedValid += 1;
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
  if (text === '' || typeof document === 'undefined' || typeof document.execCommand !== 'function') {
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
  if (typeof document.createElement !== 'function' || !document.body) {
    return false;
  }
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.readOnly = true;
  if (temp.style) {
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    temp.style.pointerEvents = 'none';
  }
  document.body.appendChild(temp);
  try {
    temp.focus?.();
    temp.select?.();
    temp.setSelectionRange?.(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (typeof temp.remove === 'function') {
      temp.remove();
    } else {
      temp.parentNode?.removeChild(temp);
    }
  }
}
