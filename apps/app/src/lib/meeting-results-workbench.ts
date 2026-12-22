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
// Strip C0/C1 controls, Unicode format/zero-width/BiDi chars (\p{Cf}), and blank invisible fillers.
const CONTROL_OR_INVISIBLE_RE =
  /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0]+/gu;
const RAW_UUID_PATTERN =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const RAW_UUID_EMAIL_PATTERN =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])@[^\s),;]+/gi;
const PAREN_UUID_PATTERN =
  /\(\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])(?:@[^\s)]+)?\s*\)/gi;

function isObjectRecord(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isActionItemTriageBucket(value: unknown): boolean {
  return (
    value === 'all' ||
    value === 'pending' ||
    value === 'mine' ||
    value === 'overdue' ||
    value === 'assigned'
  );
}

function cleanInline(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return value
    .toWellFormed()
    .replace(WHITESPACE_RE, ' ')
    .replace(CONTROL_OR_INVISIBLE_RE, '')
    .replace(/ {2,}/g, ' ')
    .normalize('NFC')
    .trim();
}

function scrubRawUuidsFromLine(cleanedLine: string): string {
  if (cleanedLine === '') return '';
  return cleanedLine
    .replace(PAREN_UUID_PATTERN, '')
    .replace(RAW_UUID_EMAIL_PATTERN, '')
    .replace(RAW_UUID_PATTERN, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function cleanInlineNoUuid(value: unknown): string {
  return scrubRawUuidsFromLine(cleanInline(value));
}

function cleanMultilineNoUuid(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const lines = value
    .toWellFormed()
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .split('\n')
    .map((line) => scrubRawUuidsFromLine(cleanInline(line)));
  let start = 0;
  while (start < lines.length && lines[start] === '') start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end] === '') end -= 1;
  return start <= end ? lines.slice(start, end + 1).join('\n') : '';
}

function normalizeUserId(value: unknown): string {
  return cleanInline(value).toLowerCase();
}

function safeNonUuidLabel(value: unknown): string {
  return cleanInlineNoUuid(value);
}

function buildNormalizedIdSet(ids: unknown): ReadonlySet<string> | null {
  if (!(ids instanceof Set) || ids.size === 0) return null;
  const normalized = new Set<string>();
  for (const id of ids) {
    const key = normalizeUserId(id);
    if (key !== '') normalized.add(key);
  }
  return normalized.size > 0 ? normalized : null;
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
  members: readonly ActionItemMemberLike[] | null | undefined,
): ReadonlyMap<string, ActionItemMemberLike> {
  const map = new Map<string, ActionItemMemberLike>();
  if (!Array.isArray(members)) return map;
  for (const member of members) {
    if (!isObjectRecord(member)) continue;
    const key = normalizeUserId(member.userId);
    if (key !== '' && !map.has(key)) {
      map.set(key, member);
    }
  }
  return map;
}

function resolveMemberDisplay(member: ActionItemMemberLike | undefined): string {
  if (member === undefined || !isObjectRecord(member)) return '';
  return safeNonUuidLabel(member.displayName) || safeNonUuidLabel(member.email);
}

function resolveAssigneeFromLookup(
  item: Pick<ActionItemView, 'who' | 'whoUserId'>,
  findMember: (normalizedUserId: string) => ActionItemMemberLike | undefined,
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): string {
  if (!isObjectRecord(item)) return '';
  const spoken = safeNonUuidLabel(item.who);
  const normalizedUserId = normalizeUserId(item.whoUserId);
  if (normalizedUserId !== '') {
    const found = findMember(normalizedUserId);
    if (typeof resolveMemberLabel === 'function') {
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
  return isObjectRecord(item) && item.status === 'suggested';
}

/** True when an action item has already been accepted into a team task. */
export function isActionItemAssigned(item: Pick<ActionItemView, 'status'>): boolean {
  return isObjectRecord(item) && item.status === 'accepted';
}

function isActionItemMineNormalized(
  item: Pick<ActionItemView, 'status' | 'whoUserId'>,
  normalizedViewerId: string,
): boolean {
  return (
    isObjectRecord(item) &&
    normalizedViewerId !== '' &&
    item.status !== 'dismissed' &&
    normalizeUserId(item.whoUserId) === normalizedViewerId
  );
}

function isActionItemOverdueOnValidDay(
  item: Pick<ActionItemView, 'status' | 'whenDate'>,
  validToday: string,
): boolean {
  if (!isObjectRecord(item) || item.status === 'dismissed') return false;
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
  if (!isObjectRecord(item) || item.status === 'dismissed') return false;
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
  if (!isObjectRecord(item)) return false;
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
    default:
      return false;
  }
}

/** Computes live counts and assignment progress over all action items in a single pass. */
export function summarizeActionItems(
  items: readonly Pick<ActionItemView, 'status' | 'whoUserId' | 'whenDate'>[],
  currentUserId: string | null | undefined,
  today: string = vietnamToday(),
): ActionItemTriageCounts {
  if (!Array.isArray(items)) {
    return { all: 0, pending: 0, mine: 0, overdue: 0, assigned: 0, dismissed: 0, active: 0, assignedPercent: 0 };
  }
  const viewerId = normalizeUserId(currentUserId);
  const effectiveToday = resolveValidToday(today);
  let all = 0;
  let pending = 0;
  let mine = 0;
  let overdue = 0;
  let assigned = 0;
  let dismissed = 0;
  for (const item of items) {
    if (!isObjectRecord(item)) continue;
    all += 1;
    if (item.status === 'suggested') pending += 1;
    else if (item.status === 'accepted') assigned += 1;
    else if (item.status === 'dismissed') dismissed += 1;
    if (isActionItemMineNormalized(item, viewerId)) mine += 1;
    if (isActionItemOverdueOnValidDay(item, effectiveToday)) overdue += 1;
  }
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
  if (!Array.isArray(items) || !isObjectRecord(options)) return [];
  const { bucket } = options;
  if (!isActionItemTriageBucket(bucket)) return [];
  if (bucket === 'all') {
    let allValid = true;
    for (let i = 0; i < items.length; i += 1) {
      if (!isObjectRecord(items[i])) {
        allValid = false;
        break;
      }
    }
    return allValid ? items : items.filter((item) => isObjectRecord(item));
  }
  const normalizedEditing = buildNormalizedIdSet(options.editingItemIds);
  const viewerId = bucket === 'mine' ? normalizeUserId(options.currentUserId) : '';
  const validToday = bucket === 'overdue' ? resolveValidToday(options.today) : '';
  return items.filter((item) => {
    if (!isObjectRecord(item)) return false;
    if (normalizedEditing !== null) {
      const itemId = normalizeUserId(item.id);
      if (itemId !== '' && normalizedEditing.has(itemId)) return true;
    }
    switch (bucket) {
      case 'pending':
        return isActionItemPending(item);
      case 'mine':
        return isActionItemMineNormalized(item, viewerId);
      case 'overdue':
        return isActionItemOverdueOnValidDay(item, validToday);
      case 'assigned':
        return isActionItemAssigned(item);
      default:
        return false;
    }
  });
}

/** Resolves a human-readable assignee label without ever exposing raw user UUIDs. */
export function resolveActionItemAssignee(
  item: Pick<ActionItemView, 'who' | 'whoUserId'>,
  members: readonly ActionItemMemberLike[] = [],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): string {
  const safeMembers = Array.isArray(members) ? members : [];
  return resolveAssigneeFromLookup(
    item,
    (normalizedUserId) =>
      safeMembers.find((member) => isObjectRecord(member) && normalizeUserId(member.userId) === normalizedUserId),
    resolveMemberLabel,
  );
}

function formatDueText(
  item: Pick<ActionItemView, 'when' | 'whenDate'>,
  lang: MeetingLanguage,
): string | null {
  if (!isObjectRecord(item)) return null;
  const iso = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
  if (isValidIsoDay(iso)) {
    return lang === 'vi' ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso;
  }
  const spoken = cleanInlineNoUuid(item.when);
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
  if (!Array.isArray(items)) return [];
  const isRecorder = isObjectRecord(options) && options.isRecorder === true;
  return items.filter((item) => {
    if (!isObjectRecord(item)) return false;
    if (item.status === 'dismissed') return false;
    if (cleanInlineNoUuid(item.title) === '') return false;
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
  if (!Array.isArray(items)) return '';
  const safeOptions: FormatActionChecklistOptions = isObjectRecord(options) ? options : {};
  const copyable = selectCopyableChecklistItems(items, { isRecorder: safeOptions.isRecorder });
  if (copyable.length === 0) return '';
  const lang: MeetingLanguage = safeOptions.language === 'en' ? 'en' : 'vi';
  const duePrefix = lang === 'en' ? 'Due' : 'Hạn';
  const memberMap = indexMembersByUserId(safeOptions.members);
  const findMember = (normalizedUserId: string) => memberMap.get(normalizedUserId);
  const resolveLabel = typeof safeOptions.resolveMemberLabel === 'function' ? safeOptions.resolveMemberLabel : undefined;
  const lines: string[] = [];

  for (const item of copyable) {
    const title = cleanInlineNoUuid(item.title);
    if (title === '') continue;
    const meta: string[] = [];
    const assignee = resolveAssigneeFromLookup(item, findMember, resolveLabel);
    if (assignee !== '') meta.push(assignee);
    const due = formatDueText(item, lang);
    if (due !== null) meta.push(`${duePrefix} ${due}`);
    lines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' · ')})` : `- [ ] ${title}`);
  }

  return lines.join('\n');
}

function hasSummaryContent(
  result: Pick<NonNullable<MeetingResults['published']>, 'summary' | 'decisions'> | null | undefined,
): boolean {
  if (result === null || result === undefined || !isObjectRecord(result)) return false;
  if (cleanMultilineNoUuid(result.summary) !== '') return true;
  if (!Array.isArray(result.decisions)) return false;
  return result.decisions.some((decision) => cleanInlineNoUuid(decision) !== '');
}

function toMinutesCopyItems(
  items: readonly Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'>[],
  members: readonly ActionItemMemberLike[],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): MinutesCopyItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const memberMap = indexMembersByUserId(members);
  const findMember = (normalizedUserId: string) => memberMap.get(normalizedUserId);
  const out: MinutesCopyItem[] = [];
  for (const item of items) {
    if (!isObjectRecord(item)) continue;
    const title = cleanInlineNoUuid(item.title);
    if (title === '') continue;
    const iso = typeof item.whenDate === 'string' ? item.whenDate.trim() : '';
    out.push({
      title,
      who: resolveAssigneeFromLookup(item, findMember, resolveMemberLabel),
      when: cleanInlineNoUuid(item.when),
      whenDate: isValidIsoDay(iso) ? iso : null,
    });
  }
  return out;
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
  if (!isObjectRecord(input)) return '';
  const members = Array.isArray(input.members) ? input.members : [];
  const items = Array.isArray(input.items) ? input.items : [];
  const published = isObjectRecord(input.published) ? input.published : null;
  const draft = isObjectRecord(input.draft) ? input.draft : null;
  const resolveLabel = typeof input.resolveMemberLabel === 'function' ? input.resolveMemberLabel : undefined;

  const publishedItems = items.filter(
    (item) =>
      isObjectRecord(item) &&
      item.stage === 'published' &&
      item.status !== 'dismissed' &&
      cleanInlineNoUuid(item.title) !== '',
  );
  const hasPublished = hasSummaryContent(published) || publishedItems.length > 0;

  if (hasPublished) {
    const publishedDecisions =
      published !== null && Array.isArray(published.decisions)
        ? published.decisions.map((decision) => cleanInlineNoUuid(decision)).filter((d) => d !== '')
        : [];
    return formatMinutesPlainText({
      title: cleanInlineNoUuid(input.title),
      language: input.language,
      published: true,
      summary: published !== null ? cleanMultilineNoUuid(published.summary) : null,
      decisions: publishedDecisions,
      items: toMinutesCopyItems(publishedItems, members, resolveLabel),
    });
  }

  if (input.isRecorder !== true) return '';

  const draftItems = items.filter(
    (item) =>
      isObjectRecord(item) &&
      item.stage === 'draft' &&
      item.status !== 'dismissed' &&
      cleanInlineNoUuid(item.title) !== '',
  );
  const hasDraft = hasSummaryContent(draft) || draftItems.length > 0;
  if (!hasDraft) return '';

  // Match MeetingQuickShare / SaveSummaryAsNote AI-taint gate: unreviewed Vy drafts must be reviewed first,
  // while already-dismissed draft items no longer block copying a clean reviewed draft.
  if (
    draft?.tainted === true ||
    items.some(
      (item) =>
        isObjectRecord(item) &&
        item.stage === 'draft' &&
        item.status !== 'dismissed' &&
        item.tainted === true,
    )
  ) {
    return '';
  }

  const draftDecisions =
    draft !== null && Array.isArray(draft.decisions)
      ? draft.decisions.map((decision) => cleanInlineNoUuid(decision)).filter((d) => d !== '')
      : [];
  return formatMinutesPlainText({
    title: cleanInlineNoUuid(input.title),
    language: input.language,
    published: false,
    summary: draft !== null ? cleanMultilineNoUuid(draft.summary) : null,
    decisions: draftDecisions,
    items: toMinutesCopyItems(draftItems, members, resolveLabel),
  });
}
