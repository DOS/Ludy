// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers that unify Today items (orpc.today.list), open tasks (orpc.tasks.list), and Ly's HR watches
// (hrWatchesToTasks) into Claude-Duet-style rail sections and brief highlights for /$slug/vy (#10889).
import {
  sortTodayItems,
  todayCoworkerKey,
  type CoworkerKey,
  type TodayCoworkers,
  type TodayItem,
  type TodaySeverity,
  type VyActivityItem,
  type VyActivityLifecycleStatus,
  type VyActivitySubjectType,
} from '@ludy/kernel-contract';
import type { TaskItem, TaskStatus } from '../components/vy/vy-tasks-rail.tsx';
import { queueRows, todayPath } from './today.ts';
import { HR_WATCH_ID_PREFIX, hrTodayWatchHref, safeHrHref } from './vy-hr-watches.ts';

export type VyRailSection = 'important' | 'inProgress' | 'suggested' | 'tracking' | 'completed';
export const VY_RAIL_SECTION_ORDER: readonly VyRailSection[] = [
  'important',
  'inProgress',
  'suggested',
  'tracking',
  'completed',
];

export type VyRailFilter = 'all' | 'active' | 'important' | 'suggested' | 'inProgress' | 'completed';
export const VY_RAIL_FILTERS: readonly VyRailFilter[] = ['all', 'active', 'suggested', 'completed'];

export type VyRailItemSource = 'today' | 'task' | 'hrWatch' | 'proposal' | 'externalMcp' | 'routineRun';

export interface VyRailItem {
  id: string;
  source: VyRailItemSource;
  section: VyRailSection;
  title: string;
  /** Optional short secondary context for Line 2 (e.g. "Facebook (5) · Zalo (12)"). */
  subtitle?: string;
  status: TaskStatus;
  timestamp: string;
  /** Read-only coworker attribution label (Ly, Dy, Uy, Vy). Never a chat button. */
  owner?: string;
  coworkerKey?: CoworkerKey | null;
  /** Validated in-app destination path (prefixed with /<slug>/...). */
  href?: string;
  severity?: TodaySeverity;
  count?: number;
  amountLabel?: string;
  /** Slice 2 lifecycle fields for opening the Right-Side Lifecycle Drawer (Mode B). */
  subjectType?: VyActivitySubjectType;
  subjectId?: string;
  lifecycleStatus?: VyActivityLifecycleStatus;
  hasProposal?: boolean;
  proposalId?: string | null;
  taskId?: string | null;
  linkedThreadId?: string | null;
  inspectable?: boolean;
  /** Underlying task payload for legacy callers when source === 'task'. */
  task?: TaskItem;
}

const ZERO_DECIMAL_RE = /^-?0+(?:\.0+)?$/;

/** Returns true when a raw decimal money string represents zero (no floating-point math). */
export function isZeroDecimalAmount(amount: string | null | undefined): boolean {
  if (amount === null || amount === undefined) return false;
  const trimmed = amount.trim();
  return trimmed.length > 0 && ZERO_DECIMAL_RE.test(trimmed);
}

/** Returns true when a formatted money label is empty, has no digits, or contains only zero digits (e.g. "0 đ", "0.00", "$0.00", "₫"). */
export function isZeroAmountLabel(label: string | null | undefined): boolean {
  if (!label) return true;
  const digits = label.replace(/[^\d]/g, '');
  if (digits.length === 0) return true;
  return /^0+$/.test(digits);
}

function higherSeverity(a: TodaySeverity | undefined, b: TodaySeverity | undefined): TodaySeverity | undefined {
  const rank: Record<TodaySeverity, number> = { block: 0, warn: 1, info: 2 };
  if (!a) return b;
  if (!b) return a;
  return rank[a] <= rank[b] ? a : b;
}

interface PendingTodayRailEntry {
  item: VyRailItem;
  titleKey?: string;
  titleParams?: Record<string, string | number>;
}

const CHANNEL_UNANSWERED_PROVIDERS = new Set([
  'facebook_page',
  'instagram',
  'zalo_oa',
  'telegram',
  'whatsapp',
  'tiktok_shop',
  'web_chat',
  'email',
]);

function channelUnansweredTitleKey(provider: string): string {
  const key = CHANNEL_UNANSWERED_PROVIDERS.has(provider) ? provider : 'other';
  return `conversations.channelUnanswered.${key}`;
}

function isTimestampedTodayTitleKey(titleKey: string | null | undefined): boolean {
  return titleKey?.startsWith('conversations.') === true || titleKey?.startsWith('wake.') === true;
}

function dedupeAndGroupTodayEntries(
  entries: readonly PendingTodayRailEntry[],
  slug: string,
  resolveChannelUnansweredTitle: (provider: string, count: number, fallback: string) => string,
): VyRailItem[] {
  const hasGranularConversationRow = entries.some((entry) => {
    const id = entry.item.id;
    return (
      entry.titleKey === 'conversations.oneUnanswered' ||
      entry.titleKey?.startsWith('conversations.channelUnanswered.') === true ||
      entry.titleKey === 'conversations.channelUnanswered' ||
      id.startsWith('today:conversations:conversation:') ||
      id.startsWith('today:conversations:channel:')
    );
  });

  const out: VyRailItem[] = [];
  const groupIndexByKey = new Map<string, number>();
  const groupIsAggregate = new Map<string, boolean>();

  for (const entry of entries) {
    const { item, titleKey, titleParams } = entry;
    if (
      hasGranularConversationRow &&
      (titleKey === 'conversations.unanswered' || item.id === 'today:conversations:unanswered')
    ) {
      continue;
    }

    let groupKey: string | null = null;
    let groupedProvider: string | null = null;
    let isAggregate = false;
    if (item.source === 'today') {
      const channelIdMatch = /^today:conversations:channel:(.+)$/.exec(item.id);
      if (titleKey === 'conversations.oneUnanswered' || titleKey === 'conversations.channelUnanswered') {
        const provider =
          channelIdMatch?.[1] ??
          (typeof titleParams?.provider === 'string' && titleParams.provider.length > 0
            ? titleParams.provider
            : 'other');
        groupedProvider = provider;
        isAggregate = titleKey === 'conversations.channelUnanswered';
        groupKey = `conv-provider:${item.section}:${provider}`;
      } else if (titleKey?.startsWith('conversations.channelUnanswered.')) {
        // Prefer the raw provider from item.id so distinct unknown providers (e.g. sandbox, custom_x) never collide in 'other'.
        const provider = channelIdMatch?.[1] ?? (titleKey.slice('conversations.channelUnanswered.'.length) || 'other');
        groupedProvider = provider;
        isAggregate = true;
        groupKey = `conv-provider:${item.section}:${provider}`;
      } else if (item.id.startsWith('today:conversations:conversation:')) {
        groupKey = `conv-title:${item.section}:${item.title}`;
      }
      // Non-conversation signals (e.g. wonDealNoInvoice, supplierBankChanged) may share list-level hrefs and amounts
      // while representing distinct records, so never collapse them by title key.
    }

    if (groupKey === null) {
      out.push(item);
      continue;
    }

    const existingIdx = groupIndexByKey.get(groupKey);
    if (existingIdx === undefined) {
      groupIndexByKey.set(groupKey, out.length);
      groupIsAggregate.set(groupKey, isAggregate);
      out.push(item);
      continue;
    }

    const prev = out[existingIdx]!;
    const prevWasAggregate = groupIsAggregate.get(groupKey) === true;
    // Avoid double-counting if a mixed payload pairs an aggregate channel row with an individual conversation row.
    const totalCount =
      prevWasAggregate !== isAggregate
        ? Math.max(prev.count ?? 1, item.count ?? 1)
        : (prev.count ?? 1) + (item.count ?? 1);
    groupIsAggregate.set(groupKey, prevWasAggregate || isAggregate);
    const mergedSeverity = higherSeverity(prev.severity, item.severity);
    const mergedHref =
      prev.href && item.href && prev.href === item.href
        ? prev.href
        : groupedProvider !== null
          ? todayPath(slug, '/social/inbox?status=new')
          : prev.href ?? item.href;
    const mergedTitle =
      groupedProvider !== null
        ? resolveChannelUnansweredTitle(groupedProvider, totalCount, prev.title)
        : prev.title;
    const mergedId = groupedProvider !== null ? `today:conversations:channel:${groupedProvider}` : prev.id;

    out[existingIdx] = {
      ...prev,
      id: mergedId,
      title: mergedTitle,
      count: totalCount,
      ...(mergedSeverity ? { severity: mergedSeverity } : {}),
      ...(mergedHref ? { href: mergedHref } : {}),
    };
  }

  return out;
}

function formatDueTimestamp(
  dueAt: string,
  includeTime: boolean,
  formatDate: (iso: string) => string,
  formatDateTime: (iso: string) => string,
  dueLabel: (formatted: string) => string,
): string {
  return dueLabel(includeTime ? formatDateTime(dueAt) : formatDate(dueAt));
}

export interface VyRailGroup {
  section: VyRailSection;
  items: VyRailItem[];
}

export type GreetingPeriod = 'morning' | 'afternoon' | 'evening';

/** Returns the time-of-day greeting bucket for local hours. */
export function timeOfDayGreetingKey(date: Date = new Date()): GreetingPeriod {
  const hour = date.getHours();
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  return 'evening';
}

/**
 * Validates that a TodayItem href is a safe in-app relative path: starts with `/`, never `//` or `/\`,
 * no scheme, whitespace, backslash, control chars, or dot-traversal segments.
 */
export function safeTodayHref(href: string): string | null {
  if (href.length === 0 || href.length > 2000) return null;
  if (!/^\/(?![/\\])[^\\\s\p{C}]*$/u.test(href)) return null;
  const path = href.split(/[?#]/, 1)[0] ?? '';
  if (path.includes('//')) return null;
  if (path.split('/').some((seg) => seg === '.' || seg === '..' || /^%2e/i.test(seg) || /%2f|%5c/i.test(seg))) {
    return null;
  }
  return href;
}

/** Resolves a validated TodayItem path inside the org (matching TodayList's HR focus rules). */
export function safeTodayItemPath(slug: string, item: Pick<TodayItem, 'app' | 'id' | 'href'>): string | null {
  const safe = safeTodayHref(item.href);
  if (safe === null) return null;
  const watchHref = item.app === 'hr' ? hrTodayWatchHref(item.id, safe) : null;
  if (watchHref !== null) return todayPath(slug, watchHref);
  if (item.app === 'hr' && safe === '/hr/employees') {
    if (item.id === 'probation-ending') return todayPath(slug, '/hr/employees?focus=probation');
    if (item.id === 'contracts-expiring' || item.id === 'contracts-expired') {
      return todayPath(slug, '/hr/employees?focus=expiring');
    }
  }
  return todayPath(slug, safe);
}

/** Returns the top `max` highest-priority actionable Today items with valid in-app paths. */
export function topBriefTodayItems(items: readonly TodayItem[], max = 3): TodayItem[] {
  if (max <= 0) return [];
  return sortTodayItems(queueRows(items))
    .filter((item) => safeTodayHref(item.href) !== null)
    .slice(0, max);
}

/** Maps a TodayItem to its Duet-style rail section and legacy TaskStatus. */
export function todayItemSection(item: Pick<TodayItem, 'kind' | 'severity'>): { section: VyRailSection; status: TaskStatus } {
  if (item.kind === 'flag' || item.severity === 'block' || item.severity === 'warn') {
    return { section: 'important', status: 'needsInput' };
  }
  if (item.kind === 'deadline' || item.kind === 'message') {
    return { section: 'important', status: 'needsInput' };
  }
  return { section: 'suggested', status: 'readyForReview' };
}

/** Maps a TaskStatus (from user tasks or HR watches) to its Duet-style rail section. */
export function taskStatusToSection(status: TaskStatus): VyRailSection {
  if (status === 'needsInput') return 'important';
  if (status === 'inProgress') return 'inProgress';
  if (status === 'readyForReview' || status === 'suggested') return 'suggested';
  if (status === 'tracking') return 'tracking';
  return 'inProgress';
}

/** Normalizes either a VyRailFilter or legacy TaskStatus into a VyRailFilter. */
export function normalizeRailFilter(filter: VyRailFilter | TaskStatus): VyRailFilter {
  if (
    filter === 'all' ||
    filter === 'active' ||
    filter === 'important' ||
    filter === 'suggested' ||
    filter === 'inProgress' ||
    filter === 'completed'
  ) {
    return filter;
  }
  if (filter === 'needsInput') return 'active';
  if (filter === 'readyForReview') return 'suggested';
  return 'all';
}

/** Maps legacy TaskItem[] (used by standalone tests) into VyRailItem[]. */
export function taskItemsToVyRailItems(tasks: readonly TaskItem[], slug?: string): VyRailItem[] {
  const out: VyRailItem[] = [];
  for (const task of tasks) {
    const isHr = task.id.startsWith(HR_WATCH_ID_PREFIX);
    if (isHr) {
      const safe = task.href ? safeHrHref(task.href) : null;
      if (safe === null) continue;
      out.push({
        id: task.id,
        source: 'hrWatch',
        section: taskStatusToSection(task.status),
        title: task.title,
        status: task.status,
        timestamp: task.timestamp,
        ...(task.owner ? { owner: task.owner } : {}),
        href: slug ? todayPath(slug, safe) : safe,
        task,
      });
    } else {
      out.push({
        id: task.id,
        source: 'task',
        section: taskStatusToSection(task.status),
        title: task.title,
        status: task.status,
        timestamp: task.timestamp,
        ...(task.owner ? { owner: task.owner } : {}),
        task,
      });
    }
  }
  return out;
}

export interface BuildVyRailItemsInput {
  slug: string;
  todayItems: readonly TodayItem[];
  coworkers: TodayCoworkers;
  tasks: readonly TaskItem[];
  hrWatches: readonly TaskItem[];
  resolveTodayTitle: (item: TodayItem) => string;
  formatMoney: (amount: string, currency?: string) => string;
  formatDate: (iso: string) => string;
  formatDateTime: (iso: string) => string;
  todayLabel: string;
  dueLabel: (formatted: string) => string;
}

function proposalAnnotationSeverity(items: readonly TodayItem[]): TodaySeverity | undefined {
  let highest: TodaySeverity | undefined;
  for (const item of items) {
    if (item.annotates !== 'proposal') continue;
    if (item.severity === 'block') return 'block';
    if (item.severity === 'warn') highest = 'warn';
  }
  return highest;
}

/**
 * Combines and deduplicates Today items, user tasks, and Ly's HR watches into unified VyRailItem objects.
 * Priority order for deduplication: TodayItem -> user TaskItem -> HR watch (HR watches keep distinct IDs even when sharing a screen).
 */
export function buildVyRailItems(input: BuildVyRailItemsInput): VyRailItem[] {
  const pendingToday: PendingTodayRailEntry[] = [];
  const tail: VyRailItem[] = [];
  const seenIds = new Set<string>();
  const seenTaskIds = new Set<string>();

  const proposalSeverity = proposalAnnotationSeverity(input.todayItems);
  const sortedToday = sortTodayItems(queueRows(input.todayItems));
  for (const item of sortedToday) {
    const path = safeTodayItemPath(input.slug, item);
    if (path === null) continue;
    const id = `today:${item.app}:${item.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const taskMatch = /\/tasks\/([^/?#]+)$/i.exec(path);
    if (taskMatch?.[1]) {
      try {
        seenTaskIds.add(decodeURIComponent(taskMatch[1]));
      } catch {
        seenTaskIds.add(taskMatch[1]);
      }
    }

    const effectiveSeverity =
      item.severity ?? (item.kind === 'proposal' && proposalSeverity ? proposalSeverity : undefined);
    const { section, status } = todayItemSection({ kind: item.kind, severity: effectiveSeverity });
    const coworkerName = input.coworkers[todayCoworkerKey(item.app)];
    const timestamp = item.dueAt
      ? formatDueTimestamp(
          item.dueAt,
          item.kind === 'message' || isTimestampedTodayTitleKey(item.title.key),
          input.formatDate,
          input.formatDateTime,
          input.dueLabel,
        )
      : input.todayLabel;
    const formattedAmount =
      item.amount !== undefined && !isZeroDecimalAmount(item.amount)
        ? input.formatMoney(item.amount, item.currency)
        : '';
    const amountLabel = formattedAmount && !isZeroAmountLabel(formattedAmount) ? formattedAmount : undefined;

    pendingToday.push({
      item: {
        id,
        source: 'today',
        section,
        title: input.resolveTodayTitle(item),
        status,
        timestamp,
        owner: coworkerName,
        href: path,
        ...(effectiveSeverity ? { severity: effectiveSeverity } : {}),
        ...(item.count !== undefined ? { count: item.count } : {}),
        ...(amountLabel ? { amountLabel } : {}),
      },
      titleKey: item.title.key,
      ...(item.title.params ? { titleParams: item.title.params } : {}),
    });
  }

  for (const task of input.tasks) {
    if (seenIds.has(task.id) || seenTaskIds.has(task.id)) continue;
    seenIds.add(task.id);
    seenTaskIds.add(task.id);
    tail.push({
      id: task.id,
      source: 'task',
      section: taskStatusToSection(task.status),
      title: task.title,
      status: task.status,
      timestamp: task.timestamp,
      ...(task.owner ? { owner: task.owner } : {}),
      task,
    });
  }

  for (const watch of input.hrWatches) {
    if (seenIds.has(watch.id)) continue;
    const safe = watch.href ? safeHrHref(watch.href) : null;
    if (safe === null) continue;
    const path = todayPath(input.slug, safe);
    seenIds.add(watch.id);
    tail.push({
      id: watch.id,
      source: 'hrWatch',
      section: taskStatusToSection(watch.status),
      title: watch.title,
      status: watch.status,
      timestamp: watch.timestamp,
      ...(watch.owner ? { owner: watch.owner } : {}),
      href: path,
      task: watch,
    });
  }

  const groupedToday = dedupeAndGroupTodayEntries(pendingToday, input.slug, (provider, count, fallback) => {
    const key = channelUnansweredTitleKey(provider);
    const synthetic: TodayItem = {
      kind: 'message',
      app: 'conversations',
      id: `channel:${provider}`,
      title: { key, params: { count } },
      count,
      href: '/social/inbox?status=new',
    };
    const resolved = input.resolveTodayTitle(synthetic);
    return resolved && !resolved.endsWith(key) ? resolved : fallback;
  });

  return [...groupedToday, ...tail];
}

export interface MapVyActivityItemsInput {
  slug: string;
  items: readonly VyActivityItem[];
  resolveTodayTitleKey: (key: string, params?: Record<string, string | number>) => string;
  resolveHrWatchTitleKey: (key: string) => string;
  formatMoney: (amount: string, currency?: string) => string;
  formatDate: (iso: string) => string;
  formatDateTime: (iso: string) => string;
  todayLabel: string;
  dueLabel: (formatted: string) => string;
}

function sectionForActivityItem(item: VyActivityItem): VyRailSection {
  if (item.group === 'completed') return 'completed';
  if (item.group === 'suggested') return 'suggested';
  if (item.lifecycleStatus === 'working' || item.lifecycleStatus === 'started' || item.lifecycleStatus === 'approved') {
    return 'inProgress';
  }
  return 'important';
}

function legacyTaskStatusForActivity(lifecycleStatus: VyActivityLifecycleStatus): TaskStatus {
  if (lifecycleStatus === 'ready_for_review') return 'readyForReview';
  if (lifecycleStatus === 'working' || lifecycleStatus === 'started' || lifecycleStatus === 'approved') return 'inProgress';
  if (lifecycleStatus === 'suggested') return 'suggested';
  if (lifecycleStatus === 'needs_attention' || lifecycleStatus === 'failed') return 'needsInput';
  return 'tracking';
}

/**
 * Converts server-returned VyActivityItem rows (orpc.vy.activity.list) into VyRailItem cards
 * with validated in-app paths, coworker attribution, and Mode B drawer metadata (#13279).
 */
export function vyActivityItemsToVyRailItems(input: MapVyActivityItemsInput): VyRailItem[] {
  const entries: PendingTodayRailEntry[] = [];
  for (const item of input.items) {
    let title = item.title;
    if (item.subjectType === 'today_signal' && item.titleKey) {
      title = input.resolveTodayTitleKey(item.titleKey, item.titleParams);
    } else if (item.subjectType === 'hr_watch' && item.titleKey) {
      title = input.resolveHrWatchTitleKey(item.titleKey);
    }

    let href: string | undefined;
    if (item.subjectType === 'hr_watch') {
      const safe = item.deepLink ? safeHrHref(item.deepLink) : null;
      if (safe === null) continue;
      href = todayPath(input.slug, safe);
    } else if (item.subjectType === 'today_signal' && item.deepLink) {
      const appMatch = /^today:([^:]+):/.exec(item.id);
      const app = (appMatch?.[1] ?? 'kernel') as TodayItem['app'];
      const resolved = safeTodayItemPath(input.slug, { app, id: item.subjectId, href: item.deepLink });
      if (resolved !== null) {
        href = resolved;
      }
    } else if (item.deepLink) {
      const safe = safeTodayHref(item.deepLink);
      if (safe !== null) {
        href = todayPath(input.slug, safe);
      }
    }

    const source: VyRailItemSource =
      item.subjectType === 'hr_watch'
        ? 'hrWatch'
        : item.subjectType === 'today_signal'
          ? 'today'
          : item.subjectType === 'proposal'
            ? 'proposal'
            : item.subjectType === 'external_mcp_action'
              ? 'externalMcp'
              : item.subjectType === 'routine_run'
                ? 'routineRun'
                : 'task';

    const isMessageTimestamp = item.subjectType === 'today_signal' && isTimestampedTodayTitleKey(item.titleKey);
    const timestamp = item.dueAt
      ? formatDueTimestamp(item.dueAt, isMessageTimestamp, input.formatDate, input.formatDateTime, input.dueLabel)
      : item.updatedAt
        ? input.formatDateTime(item.updatedAt)
        : input.todayLabel;

    const formattedAmount =
      item.amount && !isZeroDecimalAmount(item.amount)
        ? input.formatMoney(item.amount, item.currency ?? undefined)
        : '';
    const amountLabel = formattedAmount && !isZeroAmountLabel(formattedAmount) ? formattedAmount : undefined;

    entries.push({
      item: {
        id: item.id,
        source,
        section: sectionForActivityItem(item),
        title,
        status: legacyTaskStatusForActivity(item.lifecycleStatus),
        timestamp,
        ...(item.coworkerName ? { owner: item.coworkerName } : {}),
        coworkerKey: item.coworkerKey,
        ...(href ? { href } : {}),
        ...(item.severity ? { severity: item.severity } : {}),
        ...(item.count !== undefined ? { count: item.count } : {}),
        ...(amountLabel ? { amountLabel } : {}),
        subjectType: item.subjectType,
        subjectId: item.subjectId,
        lifecycleStatus: item.lifecycleStatus,
        hasProposal: item.hasProposal,
        proposalId: item.proposalId ?? null,
        taskId: item.taskId ?? null,
        linkedThreadId: item.linkedThreadId ?? null,
        inspectable: item.inspectable || item.subjectType === 'routine_run',
      },
      ...(item.subjectType === 'today_signal' && item.titleKey ? { titleKey: item.titleKey } : {}),
      ...(item.subjectType === 'today_signal' && item.titleParams ? { titleParams: item.titleParams } : {}),
    });
  }
  return dedupeAndGroupTodayEntries(entries, input.slug, (provider, count, fallback) => {
    const key = channelUnansweredTitleKey(provider);
    const resolved = input.resolveTodayTitleKey(key, { count });
    return resolved && !resolved.endsWith(key) ? resolved : fallback;
  });
}

/** Filters and groups VyRailItems into non-empty Duet sections in canonical order. */
export function groupVyRailItems(items: readonly VyRailItem[], filter: VyRailFilter | TaskStatus): VyRailGroup[] {
  const activeFilter = normalizeRailFilter(filter);
  const filtered =
    activeFilter === 'all'
      ? items
      : activeFilter === 'active'
        ? items.filter((item) => item.section === 'important' || item.section === 'inProgress' || item.section === 'tracking')
        : items.filter((item) => item.section === activeFilter);
  const groups: VyRailGroup[] = [];
  for (const section of VY_RAIL_SECTION_ORDER) {
    const sectionItems = filtered.filter((item) => item.section === section);
    if (sectionItems.length > 0) {
      groups.push({ section, items: sectionItems });
    }
  }
  return groups;
}
