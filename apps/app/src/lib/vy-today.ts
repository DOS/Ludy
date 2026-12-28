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
  const result: VyRailItem[] = [];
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
      ? input.dueLabel(item.kind === 'message' ? input.formatDateTime(item.dueAt) : input.formatDate(item.dueAt))
      : input.todayLabel;

    result.push({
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
      ...(item.amount !== undefined ? { amountLabel: input.formatMoney(item.amount, item.currency) } : {}),
    });
  }

  for (const task of input.tasks) {
    if (seenIds.has(task.id) || seenTaskIds.has(task.id)) continue;
    seenIds.add(task.id);
    seenTaskIds.add(task.id);
    result.push({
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
    result.push({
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

  return result;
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
  const out: VyRailItem[] = [];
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

    const timestamp = item.dueAt
      ? input.dueLabel(input.formatDate(item.dueAt))
      : item.updatedAt
        ? input.formatDateTime(item.updatedAt)
        : input.todayLabel;

    out.push({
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
      ...(item.amount ? { amountLabel: input.formatMoney(item.amount, item.currency ?? undefined) } : {}),
      subjectType: item.subjectType,
      subjectId: item.subjectId,
      lifecycleStatus: item.lifecycleStatus,
      hasProposal: item.hasProposal,
      proposalId: item.proposalId ?? null,
      taskId: item.taskId ?? null,
      linkedThreadId: item.linkedThreadId ?? null,
      inspectable: item.inspectable || item.subjectType === 'routine_run',
    });
  }
  return out;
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
