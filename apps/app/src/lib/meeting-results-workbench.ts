// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure helpers for Meeting Detail action-item triage buckets, progress metrics,
// active-edit retention filtering, and 1-click plain-text minutes/checklist formatting (#9707).
// Works 100% with AI off using already-loaded meeting results and org member data.
import { vietnamToday, type ActionItemView, type MeetingLanguage, type MeetingResults } from '@ludy/kernel-contract';
import { formatMinutesPlainText, type MinutesCopyItem } from './minutes-copy.ts';

export const ACTION_ITEM_TRIAGE_BUCKETS = ['all', 'pending', 'mine', 'overdue', 'assigned'] as const;
export type ActionItemTriageBucket = (typeof ACTION_ITEM_TRIAGE_BUCKETS)[number];

export interface ActionItemMemberLike {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface ActionItemTriageCounts {
  all: number;
  pending: number;
  mine: number;
  overdue: number;
  assigned: number;
  dismissed: number;
  /** Active non-dismissed items (pending + assigned). */
  active: number;
  /** 0..100 integer completion percentage of assigned items out of active items. */
  assignedPercent: number;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WHITESPACE_RE = /[\r\n\t\v\f\u0085\u2028\u2029\p{White_Space}]+/gu;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanInline(value: string): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value
    .toWellFormed()
    .replace(WHITESPACE_RE, ' ')
    .replace(CONTROL_OR_BIDI_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function cleanMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value
    .toWellFormed()
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .split('\n')
    .map((line) => cleanInline(line))
    .join('\n')
    .trim();
}

function normalizeUserId(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isRawUuid(value: string): boolean {
  return CANONICAL_UUID_RE.test(value);
}

function safeNonUuidLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = cleanInline(value);
  return cleaned !== '' && !isRawUuid(cleaned) ? cleaned : '';
}

/** True when `value` is a canonical `YYYY-MM-DD` string representing a real Gregorian calendar date. */
export function isValidIsoDay(value: string): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (year < 100) probe.setUTCFullYear(year, month - 1, day);
  return (
    !Number.isNaN(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function resolveValidToday(today?: string): string {
  const trimmed = typeof today === 'string' ? today.trim() : '';
  return isValidIsoDay(trimmed) ? trimmed : vietnamToday();
}

function indexMembersByUserId(
  members: readonly ActionItemMemberLike[],
): ReadonlyMap<string, ActionItemMemberLike> {
  const map = new Map<string, ActionItemMemberLike>();
  for (const member of members) {
    const key = normalizeUserId(member.userId);
    if (key !== '' && !map.has(key)) {
      map.set(key, member);
    }
  }
  return map;
}

function resolveMemberDisplay(member: ActionItemMemberLike | undefined): string {
  if (!member) return '';
  return safeNonUuidLabel(member.displayName) || safeNonUuidLabel(member.email);
}

function resolveAssigneeFromLookup(
  item: Pick<ActionItemView, 'who' | 'whoUserId'>,
  findMember: (normalizedUserId: string) => ActionItemMemberLike | undefined,
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): string {
  const spoken = safeNonUuidLabel(item.who);
  const normalizedUserId = normalizeUserId(item.whoUserId);
  if (normalizedUserId !== '') {
    const found = findMember(normalizedUserId);
    if (resolveMemberLabel) {
      try {
        const resolved = safeNonUuidLabel(resolveMemberLabel(found ? found.userId : normalizedUserId, spoken));
        if (resolved !== '') return resolved;
      } catch {
        // Fall back cleanly to the member lookup and non-UUID spoken name.
      }
    }
    const fromMember = resolveMemberDisplay(found);
    if (fromMember !== '') return fromMember;
  }
  return spoken;
}

/** True when an action item is still suggested/unaccepted and waiting to be turned into a task. */
export function isActionItemPending(item: Pick<ActionItemView, 'status'>): boolean {
  return item.status === 'suggested';
}

/** True when an action item has already been accepted into a team task. */
export function isActionItemAssigned(item: Pick<ActionItemView, 'status'>): boolean {
  return item.status === 'accepted';
}

function isActionItemMineNormalized(
  item: Pick<ActionItemView, 'status' | 'whoUserId'>,
  normalizedViewerId: string,
): boolean {
  return normalizedViewerId !== '' && item.status !== 'dismissed' && normalizeUserId(item.whoUserId) === normalizedViewerId;
}

function isActionItemOverdueOnValidDay(
  item: Pick<ActionItemView, 'status' | 'whenDate'>,
  validToday: string,
): boolean {
  if (item.status === 'dismissed') return false;
  const due = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
  return isValidIsoDay(due) && due < validToday;
}

/** True when a non-dismissed action item is assigned to the current viewer. */
export function isActionItemMine(
  item: Pick<ActionItemView, 'status' | 'whoUserId'>,
  currentUserId: string | null | undefined,
): boolean {
  return isActionItemMineNormalized(item, normalizeUserId(currentUserId));
}

/** True when a non-dismissed action item has a valid ISO due date strictly before Vietnam today. */
export function isActionItemOverdue(
  item: Pick<ActionItemView, 'status' | 'whenDate'>,
  today: string = vietnamToday(),
): boolean {
  if (item.status === 'dismissed') return false;
  const due = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
  if (!isValidIsoDay(due)) return false;
  return due < resolveValidToday(today);
}

/** Evaluates whether a single action item belongs to a triage bucket. */
export function matchesActionItemBucket(
  item: Pick<ActionItemView, 'status' | 'whoUserId' | 'whenDate'>,
  bucket: ActionItemTriageBucket,
  currentUserId: string | null | undefined,
  today: string = vietnamToday(),
): boolean {
  switch (bucket) {
    case 'all':
      return true;
    case 'pending':
      return isActionItemPending(item);
    case 'mine':
      return isActionItemMine(item, currentUserId);
    case 'overdue':
      return isActionItemOverdue(item, today);
    case 'assigned':
      return isActionItemAssigned(item);
  }
}

/** Computes live counts and assignment progress over all action items in a single pass. */
export function summarizeActionItems(
  items: readonly Pick<ActionItemView, 'status' | 'whoUserId' | 'whenDate'>[],
  currentUserId: string | null | undefined,
  today: string = vietnamToday(),
): ActionItemTriageCounts {
  const viewerId = normalizeUserId(currentUserId);
  const effectiveToday = resolveValidToday(today);
  let pending = 0;
  let mine = 0;
  let overdue = 0;
  let assigned = 0;
  let dismissed = 0;
  for (const item of items) {
    if (item.status === 'suggested') pending += 1;
    else if (item.status === 'accepted') assigned += 1;
    else if (item.status === 'dismissed') dismissed += 1;
    if (isActionItemMineNormalized(item, viewerId)) mine += 1;
    if (isActionItemOverdueOnValidDay(item, effectiveToday)) overdue += 1;
  }
  const all = items.length;
  const active = pending + assigned;
  const assignedPercent = active > 0 ? Math.round((assigned / active) * 100) : dismissed > 0 && dismissed === all ? 100 : 0;
  return { all, pending, mine, overdue, assigned, dismissed, active, assignedPercent };
}

export interface FilterActionItemsOptions {
  bucket: ActionItemTriageBucket;
  currentUserId?: string | null | undefined;
  /** Item IDs currently open in ActionItemEditForm stay visible until saved or cancelled. */
  editingItemIds?: ReadonlySet<string> | undefined;
  today?: string | undefined;
}

/**
 * Filters action items by triage bucket while enforcing the active-edit retention guard:
 * any item whose ID is present in `editingItemIds` remains visible even when its fields
 * no longer match the active filter.
 */
export function filterActionItems<T extends Pick<ActionItemView, 'id' | 'status' | 'whoUserId' | 'whenDate'>>(
  items: readonly T[],
  options: FilterActionItemsOptions,
): readonly T[] {
  const { bucket } = options;
  if (bucket === 'all') return items;
  const editing = options.editingItemIds;
  const viewerId = bucket === 'mine' ? normalizeUserId(options.currentUserId) : '';
  const validToday = bucket === 'overdue' ? resolveValidToday(options.today) : '';
  return items.filter((item) => {
    if (editing !== undefined && editing.has(item.id)) return true;
    switch (bucket) {
      case 'pending':
        return isActionItemPending(item);
      case 'mine':
        return isActionItemMineNormalized(item, viewerId);
      case 'overdue':
        return isActionItemOverdueOnValidDay(item, validToday);
      case 'assigned':
        return isActionItemAssigned(item);
    }
  });
}

/** Resolves a human-readable assignee label without ever exposing raw user UUIDs. */
export function resolveActionItemAssignee(
  item: Pick<ActionItemView, 'who' | 'whoUserId'>,
  members: readonly ActionItemMemberLike[] = [],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): string {
  return resolveAssigneeFromLookup(
    item,
    (normalizedUserId) => members.find((member) => normalizeUserId(member.userId) === normalizedUserId),
    resolveMemberLabel,
  );
}

function formatDueText(
  item: Pick<ActionItemView, 'when' | 'whenDate'>,
  lang: MeetingLanguage,
): string | null {
  const iso = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
  if (isValidIsoDay(iso)) {
    return lang === 'vi' ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso;
  }
  const spoken = cleanInline(item.when);
  return spoken !== '' ? spoken : null;
}

export interface FormatActionChecklistOptions {
  language?: MeetingLanguage | undefined;
  isRecorder?: boolean | undefined;
  members?: readonly ActionItemMemberLike[] | undefined;
  resolveMemberLabel?: ((userId: string, fallback: string) => string) | undefined;
}

/**
 * Returns only items eligible for 1-click checklist copy: non-dismissed, non-empty title,
 * published-only unless `isRecorder === true`, and never unreviewed AI-tainted draft items.
 */
export function selectCopyableChecklistItems<
  T extends Pick<ActionItemView, 'title'> & {
    status?: ActionItemView['status'] | undefined;
    stage?: ActionItemView['stage'] | undefined;
    tainted?: boolean | undefined;
  },
>(items: readonly T[], options: { isRecorder?: boolean | undefined } = {}): T[] {
  const isRecorder = options.isRecorder === true;
  return items.filter((item) => {
    if (item.status === 'dismissed') return false;
    if (cleanInline(item.title) === '') return false;
    if (!isRecorder && item.stage !== undefined && item.stage !== 'published') {
      return false;
    }
    if (item.stage !== 'published' && item.tainted === true) {
      return false;
    }
    return true;
  });
}

/**
 * Formats currently visible copyable action items as plain-text bullets suitable for
 * instant paste into Zalo, chat, or email: `- [ ] <title> (<assignee> · Hạn <dd/MM/yyyy>)`.
 */
export function formatActionChecklistPlainText(
  items: readonly (Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'> & {
    status?: ActionItemView['status'] | undefined;
    stage?: ActionItemView['stage'] | undefined;
    tainted?: boolean | undefined;
  })[],
  options: FormatActionChecklistOptions = {},
): string {
  const copyable = selectCopyableChecklistItems(items, { isRecorder: options.isRecorder });
  if (copyable.length === 0) return '';
  const lang: MeetingLanguage = options.language === 'en' ? 'en' : 'vi';
  const duePrefix = lang === 'en' ? 'Due' : 'Hạn';
  const memberMap = indexMembersByUserId(options.members ?? []);
  const findMember = (normalizedUserId: string) => memberMap.get(normalizedUserId);
  const lines: string[] = [];

  for (const item of copyable) {
    const title = cleanInline(item.title);
    const meta: string[] = [];
    const assignee = resolveAssigneeFromLookup(item, findMember, options.resolveMemberLabel);
    if (assignee !== '') meta.push(assignee);
    const due = formatDueText(item, lang);
    if (due !== null) meta.push(`${duePrefix} ${due}`);
    lines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' · ')})` : `- [ ] ${title}`);
  }

  return lines.join('\n');
}

function hasSummaryContent(result: Pick<NonNullable<MeetingResults['published']>, 'summary' | 'decisions'> | null): boolean {
  return (
    result !== null &&
    (cleanInline(result.summary) !== '' || result.decisions.some((decision) => cleanInline(decision) !== ''))
  );
}

function toMinutesCopyItems(
  items: readonly Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'>[],
  members: readonly ActionItemMemberLike[],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): MinutesCopyItem[] {
  if (items.length === 0) return [];
  const memberMap = indexMembersByUserId(members);
  const findMember = (normalizedUserId: string) => memberMap.get(normalizedUserId);
  return items.map((item) => {
    const iso = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
    return {
      title: cleanInline(item.title),
      who: resolveAssigneeFromLookup(item, findMember, resolveMemberLabel),
      when: cleanInline(item.when),
      whenDate: isValidIsoDay(iso) ? iso : null,
    };
  });
}

export interface BuildResultsMinutesPlainTextInput {
  title: string;
  language?: MeetingLanguage | undefined;
  isRecorder: boolean;
  published: MeetingResults['published'];
  draft: MeetingResults['draft'];
  items: readonly Pick<ActionItemView, 'stage' | 'status' | 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate' | 'tainted'>[];
  members?: readonly ActionItemMemberLike[] | undefined;
  resolveMemberLabel?: ((userId: string, fallback: string) => string) | undefined;
}

/**
 * Builds deterministic plain-text meeting minutes for 1-click copy by both non-recorder readers
 * (published content only) and recorders (published content, else reviewed/manual draft).
 * Reuses `formatMinutesPlainText` and never exposes unreviewed AI drafts or raw user UUIDs.
 */
export function buildResultsMinutesPlainText(input: BuildResultsMinutesPlainTextInput): string {
  const members = input.members ?? [];
  const publishedItems = input.items.filter(
    (item) => item.stage === 'published' && item.status !== 'dismissed' && cleanInline(item.title) !== '',
  );
  const hasPublished = hasSummaryContent(input.published) || publishedItems.length > 0;

  if (hasPublished) {
    return formatMinutesPlainText({
      title: cleanInline(input.title),
      language: input.language,
      published: true,
      summary: input.published ? cleanMultiline(input.published.summary) : null,
      decisions: (input.published?.decisions ?? []).map((decision) => cleanInline(decision)).filter((d) => d !== ''),
      items: toMinutesCopyItems(publishedItems, members, input.resolveMemberLabel),
    });
  }

  if (input.isRecorder !== true) return '';

  const draftItems = input.items.filter(
    (item) => item.stage === 'draft' && item.status !== 'dismissed' && cleanInline(item.title) !== '',
  );
  const hasDraft = hasSummaryContent(input.draft) || draftItems.length > 0;
  if (!hasDraft) return '';

  // Match MeetingQuickShare / SaveSummaryAsNote AI-taint gate: unreviewed Vy drafts must be reviewed first.
  if (input.draft?.tainted || input.items.some((item) => item.stage === 'draft' && item.tainted)) {
    return '';
  }

  return formatMinutesPlainText({
    title: cleanInline(input.title),
    language: input.language,
    published: false,
    summary: input.draft ? cleanMultiline(input.draft.summary) : null,
    decisions: (input.draft?.decisions ?? []).map((decision) => cleanInline(decision)).filter((d) => d !== ''),
    items: toMinutesCopyItems(draftItems, members, input.resolveMemberLabel),
  });
}
