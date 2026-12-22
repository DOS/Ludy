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
const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:$|[Tt\s])/;
const INVISIBLE_CHARS_RE = /[\p{Cf}\u034F\u115F\u1160\u180E\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/gu;
const RAW_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SCRUBBED_UUID_SENTINEL = '\uFFF9';
const EM_DASH_RE = /\u2014/g;
const HORIZONTAL_WHITESPACE_RE = /[\t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/g;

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

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeProp(obj: unknown, key: string): unknown {
  if (!isObjectRecord(obj)) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeArray<T>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      out.push(items[i] as T);
    } catch {
      // Skip elements whose getter throws.
    }
  }
  return out;
}

function safeRecordEntries<T>(items: unknown): T[] {
  if (!Array.isArray(items)) return [];
  let len: number;
  try {
    len = items.length;
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < len; i += 1) {
    let entry: unknown;
    try {
      entry = items[i];
    } catch {
      continue;
    }
    if (isObjectRecord(entry)) {
      out.push(entry as T);
    }
  }
  return out;
}

function scrubLoneSurrogates(value: string): string {
  const stripped = value.replace(/\p{Cs}/gu, '');
  return typeof stripped.toWellFormed === 'function' ? stripped.toWellFormed() : stripped;
}

function cleanInline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/[\u0085\u2028\u2029\s]+/gu, ' ')
    .replace(/\p{Cc}/gu, '')
    .normalize('NFC')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function cleanMultiline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  const lines = scrubLoneSurrogates(value)
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .replace(HORIZONTAL_WHITESPACE_RE, ' ')
    .replace(/(?!\n)\p{Cc}/gu, '')
    .normalize('NFC')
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

function normalizeIdToken(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return scrubLoneSurrogates(value)
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(/\p{Cc}/gu, '')
    .trim()
    .toLowerCase();
}

function isEnclosureUuidFiller(ch: string): boolean {
  return ch === ',' || ch === ';' || ch.trim() === '';
}

function collapseSentinelEnclosures(text: string): string {
  const out: string[] = [];
  const stack: Array<{ open: '(' | '['; outIdx: number; hasSentinel: boolean; hasOther: boolean }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? '';
    if (ch === '(' || ch === '[') {
      stack.push({ open: ch, outIdx: out.length, hasSentinel: false, hasOther: false });
      out.push(ch);
      continue;
    }
    if (ch === ')' || ch === ']') {
      const expectedOpen = ch === ')' ? '(' : '[';
      const top = stack[stack.length - 1];
      if (top !== undefined && top.open === expectedOpen) {
        stack.pop();
        if (top.hasSentinel && !top.hasOther) {
          out.length = top.outIdx;
          out.push(SCRUBBED_UUID_SENTINEL);
          const parent = stack[stack.length - 1];
          if (parent !== undefined) parent.hasSentinel = true;
        } else {
          out.push(ch);
          const parent = stack[stack.length - 1];
          if (parent !== undefined) parent.hasOther = true;
        }
      } else {
        out.push(ch);
        if (top !== undefined) top.hasOther = true;
      }
      continue;
    }
    out.push(ch);
    const top = stack[stack.length - 1];
    if (top !== undefined) {
      if (ch === SCRUBBED_UUID_SENTINEL) top.hasSentinel = true;
      else if (!isEnclosureUuidFiller(ch)) top.hasOther = true;
    }
  }
  return out.join('');
}

function scrubUuidTokens(strippedText: string): string {
  if (strippedText === '') return '';
  let out = strippedText;
  for (;;) {
    const marked = out.replace(RAW_UUID_RE, SCRUBBED_UUID_SENTINEL);
    if (marked === out) return out;
    out = collapseSentinelEnclosures(marked)
      .replace(/([([])[\t ]*\uFFF9[\t ]*/g, '$1')
      .replace(/[\t ]*\uFFF9[\t ]*([)\]])/g, '$1')
      .replaceAll(SCRUBBED_UUID_SENTINEL, '');
  }
}

function scrubDigestLine(line: string): string {
  if (line === '') return '';
  return scrubUuidTokens(line)
    .replace(EM_DASH_RE, ' - ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function cleanDigestInline(value: unknown): string {
  const clean = cleanInline(value);
  if (clean === '') return '';
  return scrubDigestLine(clean);
}

function cleanDigestMultiline(value: unknown): string {
  const clean = cleanMultiline(value);
  if (clean === '') return '';
  const lines = clean.split('\n').map((line) => scrubDigestLine(line));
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

function extractValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = cleanInline(raw);
  if (clean === '') return null;
  const match = ISO_DATE_PREFIX_RE.exec(clean);
  if (!match || parseStrictIsoDay(match[1]!) === null) return null;
  return Number.isFinite(Date.parse(clean)) ? clean : null;
}

function formatDay(day: unknown, locale: 'vi' | 'en'): string {
  const clean = cleanInline(day);
  if (clean === '') return '';
  const parsed = parseStrictIsoDay(clean);
  if (parsed === null) return '';
  return locale === 'vi'
    ? `${parsed.day}/${parsed.month}/${parsed.year}`
    : `${parsed.year}-${parsed.month}-${parsed.day}`;
}

function formatTimestampDay(iso: unknown, locale: 'vi' | 'en'): string {
  const validIso = extractValidIsoTimestamp(iso);
  if (validIso === null) return '';
  let day: string;
  try {
    day = vnDateOf(validIso);
  } catch {
    return '';
  }
  return typeof day === 'string' && day !== '' ? formatDay(day, locale) : '';
}

function formatDigestTaskStatus(status: unknown, locale: 'vi' | 'en'): string {
  const cleanStatus = cleanDigestInline(status);
  if (cleanStatus === '') return '';
  const labels = locale === 'en' ? DIGEST_TASK_STATUS_LABELS.en : DIGEST_TASK_STATUS_LABELS.vi;
  if (Object.hasOwn(labels, cleanStatus)) {
    return labels[cleanStatus]!;
  }
  return cleanStatus;
}

function resolveMemberName(
  members: readonly OpenActionMemberLike[],
  userId: unknown,
  fallback: unknown,
): string {
  const needle = normalizeIdToken(userId);
  if (needle !== '' && Array.isArray(members)) {
    for (const member of safeRecordEntries<OpenActionMemberLike>(members)) {
      const memberUserId = normalizeIdToken(safeProp(member, 'userId'));
      if (memberUserId === '' || memberUserId !== needle) continue;
      const displayName = cleanDigestInline(safeProp(member, 'displayName'));
      if (displayName !== '') return displayName;
      const email = cleanDigestInline(safeProp(member, 'email'));
      if (email !== '') return email;
      break;
    }
  }
  return cleanDigestInline(fallback);
}

function resolveDigestOwner(
  item: SeriesOpenItem,
  members: readonly OpenActionMemberLike[],
): string {
  if (!isObjectRecord(item)) return '';
  const whoUserId = normalizeIdToken(safeProp(item, 'whoUserId'));
  const who = safeProp(item, 'who');
  const assigneeSeat = safeProp(item, 'assigneeSeat');
  if (whoUserId !== '') {
    return resolveMemberName(members, whoUserId, who) || cleanDigestInline(assigneeSeat);
  }
  return cleanDigestInline(assigneeSeat) || cleanDigestInline(who);
}

function matchesSearchHaystack(haystack: string, trimmedQuery: string, terms: readonly string[]): boolean {
  if (trimmedQuery === '') return true;
  if (terms.length === 0) {
    return foldWord(cleanInline(haystack)).includes(foldWord(trimmedQuery));
  }
  const words = foldSegmentWords(haystack);
  if (words.length === 0) return false;
  for (const term of terms) {
    if (!words.some((word) => word.startsWith(term))) return false;
  }
  return true;
}

function parseFactNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : null;
}

function safeBriefLines(facts: BriefFacts): readonly BriefLine[] {
  try {
    return briefLines(facts);
  } catch {
    try {
      const previous = safeProp(facts, 'previous');
      const customer = safeProp(facts, 'customer');
      const supplier = safeProp(facts, 'supplier');
      const receivable = safeProp(facts, 'receivable');
      const sign = safeProp(facts, 'sign');
      const normalized: BriefFacts = {
        previous: isObjectRecord(previous) ? (previous as BriefFacts['previous']) : null,
        decisions: safeArray<unknown>(safeProp(facts, 'decisions')).filter(
          (d): d is string => typeof d === 'string',
        ),
        items: safeRecordEntries<SeriesOpenItem>(safeProp(facts, 'items')),
        customer: isObjectRecord(customer) ? (customer as BriefFacts['customer']) : null,
        deals: safeRecordEntries<BriefFacts['deals'][number]>(safeProp(facts, 'deals')),
        supplier: isObjectRecord(supplier) ? (supplier as BriefFacts['supplier']) : null,
        receivable: isObjectRecord(receivable) ? (receivable as BriefFacts['receivable']) : null,
        sign: isObjectRecord(sign) ? (sign as BriefFacts['sign']) : null,
        empty: Boolean(safeProp(facts, 'empty')),
      };
      return briefLines(normalized);
    } catch {
      return [];
    }
  }
}

function collectValidExcludedIndices(excludedIndices: unknown, limit: number): Set<number> {
  const excluded = new Set<number>();
  if (limit <= 0 || excludedIndices === null || excludedIndices === undefined) {
    return excluded;
  }
  let iteratorFn: unknown;
  try {
    iteratorFn = (excludedIndices as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  } catch {
    return excluded;
  }
  if (typeof iteratorFn !== 'function') {
    return excluded;
  }
  try {
    for (const index of excludedIndices as Iterable<unknown>) {
      if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < limit) {
        excluded.add(index);
        if (excluded.size >= limit) break;
      }
    }
  } catch {
    // Ignore malformed or throwing iterables and keep already-collected valid indices.
  }
  return excluded;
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
  if (filter === 'commercial') {
    return (
      section === 'deals' ||
      section === 'supplier' ||
      section === 'receivable' ||
      section === 'sign'
    );
  }
  return false;
}

/** Computes deterministic section and triage-bucket counts for `BriefBody`. */
export function countBriefSections(
  facts: BriefFacts,
  precomputedLines?: readonly BriefLine[],
): BriefSectionCounts {
  if (!isObjectRecord(facts)) {
    return {
      all: 0,
      decisions: 0,
      items: 0,
      commercial: 0,
      sectionCount: 0,
      triageGroupCount: 0,
    };
  }
  const lines = Array.isArray(precomputedLines)
    ? safeRecordEntries<BriefLine>(precomputedLines)
    : precomputedLines == null
      ? safeBriefLines(facts)
      : [];
  let decisions = 0;
  let items = 0;
  let deals = 0;
  let supplier = 0;
  let receivable = 0;
  let sign = 0;

  for (const line of lines) {
    if (!isObjectRecord(line)) continue;
    switch (safeProp(line, 'kind')) {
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

  const hasSupplier = isObjectRecord(safeProp(facts, 'supplier')) && supplier > 0;
  const hasReceivable = isObjectRecord(safeProp(facts, 'receivable')) && receivable > 0;
  const hasSign = isObjectRecord(safeProp(facts, 'sign')) && sign > 0;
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
  if (!isObjectRecord(facts)) {
    return { meetings: 0, decisions: 0, open: 0, total: 0 };
  }
  let decisions = 0;
  let open = 0;
  let meetings = 0;
  let seen = 0;

  const rawMeetings = safeArray<unknown>(safeProp(facts, 'meetings'));
  for (const meeting of rawMeetings) {
    if (!isObjectRecord(meeting)) continue;
    let meetingFacts = 0;
    const rawDecisions = safeArray<unknown>(safeProp(meeting, 'decisions'));
    const rawItems = safeArray<unknown>(safeProp(meeting, 'items'));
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
  if (!isObjectRecord(facts)) {
    return { meetings: [], visibleFacts: 0, totalFacts: 0 };
  }
  const safeOptions = isObjectRecord(options) ? options : null;
  const rawMembers = safeProp(safeOptions, 'members');
  const members = Array.isArray(rawMembers) ? (rawMembers as readonly OpenActionMemberLike[]) : [];
  const trimmedQuery = cleanInline(safeProp(safeOptions, 'query'));
  const terms = trimmedQuery !== '' ? parseSearchTerms(trimmedQuery) : [];
  const rawKind = safeProp(safeOptions, 'kind');
  const kind = rawKind === undefined ? 'all' : rawKind;
  const wantDecisions = kind === 'all' || kind === 'decision';
  const wantOpen = kind === 'all' || kind === 'open';

  const filteredMeetings: FilteredDigestMeeting[] = [];
  let n = 0;
  let visibleFacts = 0;

  const rawMeetings = safeArray<unknown>(safeProp(facts, 'meetings'));
  for (const rawMeeting of rawMeetings) {
    if (!isObjectRecord(rawMeeting)) continue;
    const meeting = rawMeeting as unknown as DigestMeeting;
    const keptDecisions: NumberedDigestDecision[] = [];
    const keptItems: NumberedDigestItem[] = [];
    const rawDecisions = safeArray<unknown>(safeProp(meeting, 'decisions'));
    const rawItems = safeArray<unknown>(safeProp(meeting, 'items'));
    const meetingTitle = cleanInline(safeProp(meeting, 'title'));

    for (const decision of rawDecisions) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantDecisions) continue;
      const decisionText = typeof decision === 'string' ? decision : '';
      if (
        trimmedQuery === '' ||
        matchesSearchHaystack(`${meetingTitle} ${cleanInline(decisionText)}`, trimmedQuery, terms)
      ) {
        keptDecisions.push({ n, text: decisionText });
        visibleFacts += 1;
      }
    }

    for (const rawItem of rawItems) {
      if (n >= DIGEST_LINES_MAX) break;
      n += 1;
      if (!wantOpen || !isObjectRecord(rawItem)) continue;
      const item = rawItem as unknown as SeriesOpenItem;
      if (trimmedQuery === '') {
        keptItems.push({ n, item });
        visibleFacts += 1;
      } else {
        const owner = resolveDigestOwner(item, members);
        const itemTitle = cleanInline(safeProp(item, 'title'));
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
  n: unknown,
  item: SeriesOpenItem,
  locale: 'vi' | 'en',
  members: readonly OpenActionMemberLike[],
): string | null {
  if (!isObjectRecord(item)) return null;
  const openLabel = locale === 'en' ? 'Open' : 'Còn dở';
  const unassignedLabel = locale === 'en' ? 'Unassigned' : 'Chưa giao';
  const duePrefix = locale === 'en' ? 'Due' : 'Hạn';
  const title = cleanDigestMultiline(safeProp(item, 'title'));
  if (title === '') return null;
  const meta: string[] = [];
  const owner = resolveDigestOwner(item, members);
  if (owner !== '') meta.push(owner);
  if (safeProp(item, 'assigned')) {
    const taskStatus = safeProp(item, 'taskStatus');
    if (typeof taskStatus === 'string') {
      const statusLabel = formatDigestTaskStatus(taskStatus, locale);
      if (statusLabel !== '') meta.push(statusLabel);
    }
  } else {
    meta.push(unassignedLabel);
  }
  const due = safeProp(item, 'due');
  const whenDate = safeProp(item, 'whenDate');
  let rawDue: string | null = null;
  if (due != null) {
    const validDue = extractValidIsoTimestamp(due);
    if (validDue !== null) {
      try {
        rawDue = briefItemDue({
          due: validDue,
          whenDate: typeof whenDate === 'string' ? whenDate : null,
        });
      } catch {
        rawDue = null;
      }
    }
  } else if (typeof whenDate === 'string') {
    rawDue = whenDate;
  }
  if (typeof rawDue === 'string') {
    const formattedDue = formatDay(rawDue, locale);
    if (formattedDue !== '') {
      meta.push(`${duePrefix}: ${formattedDue}`);
    }
  }
  const factNo = parseFactNumber(n);
  const prefix = factNo !== null ? `- [${factNo}] ${openLabel}:` : `- ${openLabel}:`;
  return meta.length > 0 ? `${prefix} ${title} (${meta.join(' | ')})` : `${prefix} ${title}`;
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
  const safeEntries = safeArray<unknown>(filteredMeetings);
  if (safeEntries.length === 0) return '';
  const safeOptions = isObjectRecord(options) ? options : null;
  const locale = safeProp(safeOptions, 'locale') === 'en' ? 'en' : 'vi';
  const rawMembers = safeProp(safeOptions, 'members');
  const members = Array.isArray(rawMembers) ? (rawMembers as readonly OpenActionMemberLike[]) : [];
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

  for (const entry of safeEntries) {
    if (!isObjectRecord(entry)) continue;
    const meeting = safeProp(entry, 'meeting');
    if (!isObjectRecord(meeting)) continue;
    const factLines: string[] = [];
    const decisions = safeArray<unknown>(safeProp(entry, 'decisions'));
    const items = safeArray<unknown>(safeProp(entry, 'items'));
    for (const decision of decisions) {
      if (!isObjectRecord(decision)) continue;
      const text = cleanDigestMultiline(safeProp(decision, 'text'));
      if (text === '') continue;
      const factNo = parseFactNumber(safeProp(decision, 'n'));
      factLines.push(factNo !== null ? `- [${factNo}] ${decisionLabel}: ${text}` : `- ${decisionLabel}: ${text}`);
    }
    for (const entryItem of items) {
      if (!isObjectRecord(entryItem)) continue;
      const item = safeProp(entryItem, 'item');
      if (!isObjectRecord(item)) continue;
      const formatted = formatFilteredOpenItem(
        safeProp(entryItem, 'n'),
        item as unknown as SeriesOpenItem,
        locale,
        members,
      );
      if (formatted !== null) factLines.push(formatted);
    }
    if (factLines.length > 0) {
      meetingNum += 1;
      const day = formatTimestampDay(safeProp(meeting, 'startedAt'), locale);
      const title = cleanDigestInline(safeProp(meeting, 'title')) || fallbackTitle;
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
  const safeItems = safeArray<unknown>(items);
  if (safeItems.length === 0) return [];

  let hasIterator = false;
  if (excludedIndices !== null && excludedIndices !== undefined) {
    try {
      hasIterator = typeof (excludedIndices as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function';
    } catch {
      hasIterator = false;
    }
  }

  if (hasIterator) {
    const excluded = collectValidExcludedIndices(excludedIndices, safeItems.length);
    if (excluded.size === 0) {
      return safeItems.filter((item): item is string => typeof item === 'string');
    }
    const out: string[] = [];
    for (let i = 0; i < safeItems.length; i += 1) {
      if (!excluded.has(i) && typeof safeItems[i] === 'string') {
        out.push(safeItems[i] as string);
      }
    }
    return out;
  }

  let hasFn: unknown;
  if (excludedIndices !== null && excludedIndices !== undefined) {
    try {
      hasFn = (excludedIndices as { has?: unknown }).has;
    } catch {
      hasFn = undefined;
    }
  }
  if (typeof hasFn === 'function') {
    const out: string[] = [];
    for (let i = 0; i < safeItems.length; i += 1) {
      let isExcluded = false;
      try {
        isExcluded = Boolean((hasFn as (this: unknown, value: number) => unknown).call(excludedIndices, i));
      } catch {
        isExcluded = false;
      }
      if (!isExcluded && typeof safeItems[i] === 'string') {
        out.push(safeItems[i] as string);
      }
    }
    return out;
  }

  return safeItems.filter((item): item is string => typeof item === 'string');
}

/** Computes live `selected / total` counts and whether all items are currently selected. */
export function countSelectedAgendaItems(
  total: number,
  excludedIndices: ReadonlySet<number>,
): { selected: number; total: number; allSelected: boolean } {
  const safeTotal =
    typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  const excludedValid = collectValidExcludedIndices(excludedIndices, safeTotal).size;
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
  if (!isObjectRecord(results)) {
    return { stage: 'draft', decisionCount: 0, itemCount: 0, hasSummary: false };
  }
  const rawItems = safeRecordEntries<{ stage?: unknown }>(safeProp(results, 'items'));
  const publishedRaw = safeProp(results, 'published');
  const draftRaw = safeProp(results, 'draft');
  const published = isObjectRecord(publishedRaw) ? publishedRaw : null;
  const draft = isObjectRecord(draftRaw) ? draftRaw : null;
  const publishedItemsCount = rawItems.filter((item) => safeProp(item, 'stage') === 'published').length;
  const hasPublishedAny = published !== null || publishedItemsCount > 0;
  const stage: 'published' | 'draft' = hasPublishedAny ? 'published' : 'draft';
  const activeResult = stage === 'published' ? published : draft;
  const rawDecisions = safeArray<unknown>(safeProp(activeResult, 'decisions'));
  const decisionCount = rawDecisions.filter((d) => cleanInline(d) !== '').length;
  const itemCount =
    stage === 'published'
      ? publishedItemsCount
      : rawItems.filter((item) => safeProp(item, 'stage') === 'draft').length;
  const hasSummary = cleanInline(safeProp(activeResult, 'summary')) !== '';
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
  if (typeof text !== 'string' || text === '' || typeof document === 'undefined' || document === null) {
    return false;
  }
  let execCommand: Document['execCommand'];
  try {
    if (typeof document.execCommand !== 'function') return false;
    execCommand = document.execCommand;
  } catch {
    return false;
  }
  if (textarea) {
    try {
      textarea.focus?.();
      textarea.select?.();
      textarea.setSelectionRange?.(0, text.length);
      return execCommand.call(document, 'copy') === true;
    } catch {
      return false;
    }
  }

  let body: HTMLElement | null = null;
  let previouslyFocused: (Element & { focus?: () => void; isConnected?: boolean }) | null | undefined;
  let temp: HTMLTextAreaElement | null = null;
  let appended = false;

  try {
    if (typeof document.createElement !== 'function') return false;
    body = document.body;
    if (!body || typeof body.appendChild !== 'function') return false;
    previouslyFocused = document.activeElement as
      | (Element & { focus?: () => void; isConnected?: boolean })
      | null
      | undefined;
    temp = document.createElement('textarea');
    if (!temp) return false;
    temp.value = text;
    temp.readOnly = true;
    temp.setAttribute?.('aria-hidden', 'true');
    temp.tabIndex = -1;
    if (temp.style) {
      temp.style.position = 'fixed';
      temp.style.opacity = '0';
      temp.style.pointerEvents = 'none';
    }
    body.appendChild(temp);
    appended = true;
    temp.focus?.();
    temp.select?.();
    temp.setSelectionRange?.(0, text.length);
    return execCommand.call(document, 'copy') === true;
  } catch {
    return false;
  } finally {
    if (appended && temp) {
      try {
        if (typeof temp.remove === 'function') {
          temp.remove();
        } else if (temp.parentNode && typeof temp.parentNode.removeChild === 'function') {
          temp.parentNode.removeChild(temp);
        } else if (body && typeof body.removeChild === 'function') {
          body.removeChild(temp);
        }
      } catch {
        // Ignore cleanup errors if the temporary node was already detached.
      }
      try {
        if (
          previouslyFocused &&
          previouslyFocused !== temp &&
          previouslyFocused.isConnected !== false &&
          typeof previouslyFocused.focus === 'function'
        ) {
          previouslyFocused.focus();
        }
      } catch {
        // Ignore focus restoration errors on non-focusable or detached elements.
      }
    }
  }
}
