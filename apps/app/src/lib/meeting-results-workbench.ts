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

function cleanInline(value: string): string {
  return value.replace(/\s+/gu, ' ').trim();
}

/** True when an action item is still suggested/unaccepted and waiting to be turned into a task. */
export function isActionItemPending(item: Pick<ActionItemView, 'status'>): boolean {
  return item.status === 'suggested';
}

/** True when an action item has already been accepted into a team task. */
export function isActionItemAssigned(item: Pick<ActionItemView, 'status'>): boolean {
  return item.status === 'accepted';
}

/** True when a non-dismissed action item is assigned to the current viewer. */
export function isActionItemMine(
  item: Pick<ActionItemView, 'status' | 'whoUserId'>,
  currentUserId: string | null | undefined,
): boolean {
  return Boolean(currentUserId) && item.status !== 'dismissed' && item.whoUserId === currentUserId;
}

/** True when a non-dismissed action item has a valid ISO due date strictly before Vietnam today. */
export function isActionItemOverdue(
  item: Pick<ActionItemView, 'status' | 'whenDate'>,
  today: string = vietnamToday(),
): boolean {
  if (item.status === 'dismissed') return false;
  const due = item.whenDate?.trim() ?? '';
  return ISO_DAY_RE.test(due) && due < today;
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
  let pending = 0;
  let mine = 0;
  let overdue = 0;
  let assigned = 0;
  let dismissed = 0;
  for (const item of items) {
    if (item.status === 'suggested') pending += 1;
    else if (item.status === 'accepted') assigned += 1;
    else if (item.status === 'dismissed') dismissed += 1;
    if (isActionItemMine(item, currentUserId)) mine += 1;
    if (isActionItemOverdue(item, today)) overdue += 1;
  }
  const all = items.length;
  const active = pending + assigned;
  const assignedPercent = active > 0 ? Math.round((assigned / active) * 100) : all > 0 ? 100 : 0;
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
  if (options.bucket === 'all') return items;
  const today = options.today ?? vietnamToday();
  const editing = options.editingItemIds;
  return items.filter(
    (item) =>
      (editing !== undefined && editing.has(item.id)) ||
      matchesActionItemBucket(item, options.bucket, options.currentUserId, today),
  );
}

/** Resolves a human-readable assignee label without ever exposing raw user UUIDs. */
export function resolveActionItemAssignee(
  item: Pick<ActionItemView, 'who' | 'whoUserId'>,
  members: readonly ActionItemMemberLike[] = [],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): string {
  const spoken = cleanInline(item.who);
  if (item.whoUserId) {
    if (resolveMemberLabel) {
      return cleanInline(resolveMemberLabel(item.whoUserId, spoken));
    }
    const found = members.find((member) => member.userId === item.whoUserId);
    if (found) {
      const name = cleanInline(found.displayName ?? '') || cleanInline(found.email);
      if (name !== '') return name;
    }
  }
  return spoken;
}

function formatDueText(
  item: Pick<ActionItemView, 'when' | 'whenDate'>,
  lang: MeetingLanguage,
): string | null {
  const iso = item.whenDate?.trim() ?? '';
  const match = ISO_DAY_RE.exec(iso);
  if (match) {
    return lang === 'vi' ? `${match[3]}/${match[2]}/${match[1]}` : iso;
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
 * published-only for non-recorders, and never unreviewed AI-tainted draft items.
 */
export function selectCopyableChecklistItems<
  T extends Pick<ActionItemView, 'title'> & {
    status?: ActionItemView['status'] | undefined;
    stage?: ActionItemView['stage'] | undefined;
    tainted?: boolean | undefined;
  },
>(items: readonly T[], options: { isRecorder?: boolean | undefined } = {}): T[] {
  return items.filter((item) => {
    if (item.status === 'dismissed') return false;
    if (cleanInline(item.title) === '') return false;
    if (options.isRecorder === false && item.stage !== undefined && item.stage !== 'published') {
      return false;
    }
    if (item.stage === 'draft' && item.tainted === true) {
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
  const lang: MeetingLanguage = options.language === 'en' ? 'en' : 'vi';
  const duePrefix = lang === 'en' ? 'Due' : 'Hạn';
  const members = options.members ?? [];
  const copyable = selectCopyableChecklistItems(items, { isRecorder: options.isRecorder });
  const lines: string[] = [];

  for (const item of copyable) {
    const title = cleanInline(item.title);
    const meta: string[] = [];
    const assignee = resolveActionItemAssignee(item, members, options.resolveMemberLabel);
    if (assignee !== '') meta.push(assignee);
    const due = formatDueText(item, lang);
    if (due !== null) meta.push(`${duePrefix} ${due}`);
    lines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' · ')})` : `- [ ] ${title}`);
  }

  return lines.join('\n');
}

function hasSummaryContent(result: Pick<NonNullable<MeetingResults['published']>, 'summary' | 'decisions'> | null): boolean {
  return result !== null && (result.summary.trim() !== '' || result.decisions.some((decision) => decision.trim() !== ''));
}

function toMinutesCopyItems(
  items: readonly Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'>[],
  members: readonly ActionItemMemberLike[],
  resolveMemberLabel?: (userId: string, fallback: string) => string,
): MinutesCopyItem[] {
  return items.map((item) => ({
    title: item.title,
    who: resolveActionItemAssignee(item, members, resolveMemberLabel),
    when: item.when,
    whenDate: item.whenDate,
  }));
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
      title: input.title,
      language: input.language,
      published: true,
      summary: input.published?.summary ?? null,
      decisions: input.published?.decisions ?? [],
      items: toMinutesCopyItems(publishedItems, members, input.resolveMemberLabel),
    });
  }

  if (!input.isRecorder) return '';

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
    title: input.title,
    language: input.language,
    published: false,
    summary: input.draft?.summary ?? null,
    decisions: input.draft?.decisions ?? [],
    items: toMinutesCopyItems(draftItems, members, input.resolveMemberLabel),
  });
}
