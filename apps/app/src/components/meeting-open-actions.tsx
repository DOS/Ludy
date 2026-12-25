// SPDX-License-Identifier: AGPL-3.0-only
// Open action items follow-up tab for /meetings (#8773, #8805, #8912):
// Live deterministic read (`meetings.action_item.open_list`) of still-open published action items across
// readable, non-expired meetings under caller RLS, with 1-click task creation, human-confirmed bulk accept
// for clean single-seat items (#8857), inline manual task form (`meetings.action_item.accept`), and 1-click
// personal Timebox scheduling (`MeetingActionTimebox`) on unassigned items when Notes is enabled (#8859).
// Works 100% with AI off; optional human-clicked controls open the budget-metered `MeetingAsk` panel or
// `{gm}` assignee suggestion when AI is available.
import { hashKey, keepPreviousData, useMutation, useQuery, type QueryKey } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useLocale, useTranslations } from 'use-intl';
import {
  ITEM_TITLE_MAX,
  OPEN_ACTIONS_PAGE_DEFAULT,
  OPEN_ACTIONS_WORDS_MAX,
  vietnamToday,
  type AssigneeAnswer,
  type OpenActionItemRow,
  type OpenActionItemsInput,
  type OpenActionItemsResponse,
  type OpenActionOwnerScope,
  type OpenFocusAsk,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { MeetingActionInboxDispatch, type CompletedActionUndoOffer } from './meeting-action-inbox-dispatch.tsx';
import { MeetingActionTimebox } from './meeting-action-timebox.tsx';
import { isAiStatusError, MeetingAsk } from './meeting-ask.tsx';
import { MeetingNextMeeting } from './meeting-next.tsx';
import { MeetingOpenFocus } from './meeting-open-focus.tsx';
import { memberLabel } from './meeting-results.tsx';
import { notesInstalled } from './notes-panel.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  ACTION_URGENCY_BUCKETS,
  buildAssigneeFilterOptions,
  buildMeetingFilterOptions,
  classifyActionUrgency,
  countActionUrgencyBuckets,
  extractVisibleAcceptedTaskIds,
  filterInboxActionRows,
  getActionInboxCopy,
  matchesActionUrgencyBucket,
  normalizeUuid,
  type ActionUrgencyBucket,
} from '../lib/meeting-action-inbox.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import {
  EMPTY_OPEN_ACTIONS_FILTERS,
  OPEN_ACTIONS_GROUP_MODES,
  clearOrgScopedOpenActionsFilters,
  copyPlainText,
  formatOpenActionsChecklistPlainText,
  hasActiveOpenActionsFilter,
  parseOpenActionsFilterUrl,
  syncOpenActionsFilterUrl,
  type OpenActionsFilters,
  type OpenActionsGroupMode,
} from '../lib/open-actions-filters.ts';
import { markMatches } from '../lib/search-fold.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import '../styles/meetings-open-actions-ux.css';

export { EMPTY_OPEN_ACTIONS_FILTERS, OPEN_ACTIONS_GROUP_MODES, type OpenActionsFilters, type OpenActionsGroupMode };

function readWindowSearch(): string {
  if (typeof window === 'undefined' || !window.location) return '';
  try {
    return window.location.search ?? '';
  } catch {
    return '';
  }
}

function nonSearchSyncKey(filters: OpenActionsFilters, groupBy: OpenActionsGroupMode): string {
  return JSON.stringify([
    filters.ownerScope,
    filters.overdueOnly,
    filters.urgency ?? 'all',
    filters.assigneeUserId ?? '',
    filters.meetingId ?? '',
    filters.partyId,
    filters.dealId,
    filters.projectId,
    groupBy,
  ]);
}

/**
 * Whether the page can turn forward: there is a next page AND the page on screen is the one asked for. While the next page loads the screen keeps showing the previous one (`keepPreviousData`, `isPlaceholderData`):
 * its `hasMore` is the old page's, so a second click would skip a page or ask for one past the end (#8815).
 */
export function canTurnNext(input: { hasMore: boolean; isPlaceholderData: boolean }): boolean {
  return input.hasMore && !input.isPlaceholderData;
}

/**
 * Whether the page can turn backward: not on page 0 AND the page on screen is settled (not placeholder data).
 */
export function canTurnPrevious(input: { page: number; isPlaceholderData: boolean }): boolean {
  return input.page > 0 && !input.isPlaceholderData;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz\s]|$)/;
const MAX_JS_DATE_MS = 8.64e15;

function isValidIsoDay(value: string): boolean {
  const match = ISO_DAY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const time = Date.UTC(year, month - 1, day);
  const probe = new Date(time);
  return (
    Number.isFinite(time) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Validates and formats an ISO calendar day or ISO timestamp via `formatDateFn`, returning `null`
 * instead of throwing or rendering a rolled-over/corrupt date on invalid input (#11149).
 */
export function safeFormatOpenActionDate(
  formatDateFn: (value: string) => string,
  value: unknown,
): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  if (clean === '') return null;
  if (ISO_DAY_RE.test(clean)) {
    if (!isValidIsoDay(clean)) return null;
  } else {
    const prefixMatch = ISO_DATETIME_DATE_PREFIX_RE.exec(clean);
    if (prefixMatch && !isValidIsoDay(prefixMatch[1]!)) return null;
    const ms = Date.parse(clean);
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return null;
  }
  try {
    const formatted = formatDateFn(clean);
    if (typeof formatted !== 'string') return null;
    const trimmed = formatted.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'invalid date') return null;
    return trimmed;
  } catch {
    return null;
  }
}

// The filters of the tab as the read takes them, with no paging: the list reads a page of them, and "what to do first" picks among the first rows of the same list.
export function openActionsFilterInput(filters: OpenActionsFilters): OpenFocusAsk {
  const q = filters.q.trim();
  return {
    ...(filters.ownerScope !== 'all' ? { ownerScope: filters.ownerScope } : {}),
    ...(filters.overdueOnly ? { overdueOnly: true } : {}),
    ...(filters.partyId !== '' ? { partyId: filters.partyId } : {}),
    ...(filters.dealId !== '' ? { dealId: filters.dealId } : {}),
    ...(filters.projectId !== '' ? { projectId: filters.projectId } : {}),
    ...(q !== '' ? { q } : {}),
  };
}

export function openActionsInput(filters: OpenActionsFilters, page: number): OpenActionItemsInput {
  const offset = page * OPEN_ACTIONS_PAGE_DEFAULT;
  const urgency = !filters.overdueOnly && filters.urgency && filters.urgency !== 'all' ? filters.urgency : undefined;
  const assigneeUserId = filters.assigneeUserId && filters.assigneeUserId !== '' ? filters.assigneeUserId : undefined;
  const meetingId = filters.meetingId && filters.meetingId !== '' ? filters.meetingId : undefined;
  return {
    ...openActionsFilterInput(filters),
    ...(urgency !== undefined ? { urgency } : {}),
    ...(assigneeUserId !== undefined ? { assigneeUserId } : {}),
    ...(meetingId !== undefined ? { meetingId } : {}),
    limit: OPEN_ACTIONS_PAGE_DEFAULT,
    ...(offset > 0 ? { offset } : {}),
  };
}

interface MemberItem {
  userId: string;
  displayName: string | null;
  email: string;
}

const EMPTY_MEMBERS: readonly MemberItem[] = [];

export interface OpenActionMeetingGroup {
  key: string;
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  isRecorder: boolean;
  rows: OpenActionItemRow[];
}

export interface OpenActionOwnerGroup {
  key: string;
  label: string;
  unassigned: boolean;
  rows: OpenActionItemRow[];
}

/** Groups loaded open action items by meeting while preserving first-appearance urgency order (#8981). */
export function groupOpenActionsByMeeting(rows: readonly OpenActionItemRow[]): OpenActionMeetingGroup[] {
  const groups = new Map<string, OpenActionMeetingGroup>();
  for (const row of rows) {
    const existing = groups.get(row.meetingId);
    if (existing) {
      if (row.isRecorder) existing.isRecorder = true;
      existing.rows.push(row);
    } else {
      groups.set(row.meetingId, {
        key: row.meetingId,
        meetingId: row.meetingId,
        meetingTitle: row.meetingTitle,
        heldAt: row.heldAt,
        isRecorder: row.isRecorder,
        rows: [row],
      });
    }
  }
  return [...groups.values()];
}

/** Resolves the deterministic owner grouping key and label for a loaded open action item (#8981). */
export function openActionOwnerMeta(
  row: OpenActionItemRow,
  members: readonly MemberItem[],
  unassignedLabel: string,
): { key: string; label: string; unassigned: boolean } {
  if (row.whoUserId) {
    const label = memberLabel(members, row.whoUserId, row.who).trim() || (row.assigneeSeat?.trim() ?? '');
    return {
      key: `user:${row.whoUserId}`,
      label: label !== '' ? label : unassignedLabel,
      unassigned: false,
    };
  }
  const seat = row.assigneeSeat?.trim() ?? '';
  if (seat !== '') {
    return {
      key: `seat:${seat.normalize('NFC').toLowerCase()}`,
      label: seat,
      unassigned: false,
    };
  }
  const spoken = row.who.trim();
  if (spoken !== '') {
    return {
      key: `spoken:${spoken.normalize('NFC').toLowerCase()}`,
      label: spoken,
      unassigned: false,
    };
  }
  return {
    key: 'unassigned',
    label: unassignedLabel,
    unassigned: true,
  };
}

/** Groups loaded open action items by assignee/owner while preserving first-appearance urgency order (#8981). */
export function groupOpenActionsByOwner(
  rows: readonly OpenActionItemRow[],
  members: readonly MemberItem[],
  unassignedLabel: string,
): OpenActionOwnerGroup[] {
  const groups = new Map<string, OpenActionOwnerGroup>();
  for (const row of rows) {
    const meta = openActionOwnerMeta(row, members, unassignedLabel);
    const existing = groups.get(meta.key);
    if (existing) {
      existing.rows.push(row);
    } else {
      groups.set(meta.key, {
        key: meta.key,
        label: meta.label,
        unassigned: meta.unassigned,
        rows: [row],
      });
    }
  }
  return [...groups.values()];
}

/** Unique non-empty open item titles for a meeting on the current page, used as a follow-up agenda fallback (#8981). */
export function meetingOpenAgendaTitles(rows: readonly OpenActionItemRow[], meetingId: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    if (row.meetingId !== meetingId) continue;
    const title = row.title.trim();
    if (title === '' || seen.has(title)) continue;
    seen.add(title);
    out.push(title);
  }
  return out;
}

/** Whether an open action row qualifies for clean 1-click / bulk task creation (#8857, #8912). */
export function isCleanBulkAcceptable(row: OpenActionItemRow): boolean {
  return !row.assigned && row.clean === true && (row.positions?.length ?? 0) === 1 && row.title.trim() !== '';
}

/** Whether an open action row is eligible for recorder non-destructive bulk dismiss (#9022). */
export function isBulkDismissEligible(row: OpenActionItemRow): boolean {
  return row.isRecorder && !row.assigned;
}

function errorCodeOf(error: unknown): string | null {
  const e = error as { code?: unknown; data?: { code?: unknown }; message?: unknown } | null;
  if (typeof e?.code === 'string' && e.code !== '') return e.code;
  if (typeof e?.data?.code === 'string' && e.data.code !== '') return e.data.code;
  if (
    error instanceof Error &&
    (error.message === 'DRAFT_STALE' ||
      error.message === 'ACTION_ITEM_ACCEPTED' ||
      error.message === 'ACTION_ITEM_DISMISSED' ||
      error.message === 'ACTION_ITEM_NOT_FOUND')
  ) {
    return error.message;
  }
  return null;
}

/** Whether a per-item accept failure is a benign concurrent conflict that bulk accept skips cleanly (#8912, #9022). */
export function isSkippableBulkAcceptError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === 'DRAFT_STALE' || code === 'ACTION_ITEM_ACCEPTED' || code === 'ACTION_ITEM_DISMISSED';
}

/** Whether a per-item dismiss failure is a benign concurrent conflict that bulk dismiss skips cleanly (#9022). */
export function isSkippableBulkDismissError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return (
    code === 'ACTION_ITEM_DISMISSED' ||
    code === 'ACTION_ITEM_ACCEPTED' ||
    code === 'ACTION_ITEM_NOT_FOUND' ||
    code === 'DRAFT_STALE'
  );
}

function hasNotesModule(): boolean {
  try {
    return notesInstalled();
  } catch {
    return false;
  }
}

function hasOrgModule(name: 'projects' | 'crm'): boolean {
  try {
    return installedModules().includes(name);
  } catch {
    return false;
  }
}

function makeUndoIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const hex = (len: number) =>
    Array.from({ length: len }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(Math.random() * 4)).toString(16)}${hex(3)}-${hex(12)}`;
}

function invalidateOpenActionQueries(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.openItems.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.agenda.prep.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
}

export type OpenActionListSnapshot = Array<[QueryKey, OpenActionItemsResponse | undefined]>;

export interface OptimisticAcceptSpec {
  row: OpenActionItemRow;
  due: string | null;
  assigneeSeat: string | null;
  whoUserId: string | null;
  overdue: boolean;
  reassignedToOtherUser: boolean;
}

export interface ApplyOpenActionsCacheInput {
  acceptById?: ReadonlyMap<string, OptimisticAcceptSpec> | undefined;
  dismissIds?: ReadonlySet<string> | undefined;
  dismissedRows?: readonly OpenActionItemRow[] | undefined;
  queryInput?: OpenActionItemsInput | undefined;
}

export interface RemoveActionItemsCacheOptions {
  removedRows?: readonly OpenActionItemRow[] | undefined;
  queryInput?: OpenActionItemsInput | undefined;
}

export interface RestoreOpenActionCachesOptions {
  removedRows?: readonly OpenActionItemRow[] | undefined;
  acceptedSpecs?: ReadonlyMap<string, OptimisticAcceptSpec> | undefined;
}

type SnapshotClient = Pick<typeof queryClient, 'getQueriesData'> &
  Partial<Pick<typeof queryClient, 'getQueryCache'>>;

type RestoreClient = Pick<typeof queryClient, 'setQueryData'> &
  Partial<Pick<typeof queryClient, 'getQueryCache'>>;

interface OptimisticWave {
  slug: string;
  baseline: OpenActionListSnapshot;
  inFlight: number;
  pendingTransitions: number;
  restoreGeneration: number;
  settled: boolean;
  pendingIds: Set<string>;
  confirmedIds: Set<string>;
  pendingAccepts: Map<string, OptimisticAcceptSpec>;
  confirmedAccepts: Map<string, OptimisticAcceptSpec>;
  dismissedRows: Map<string, OpenActionItemRow>;
}

const SNAPSHOT_QUERIES = new WeakMap<OpenActionListSnapshot, Map<string, unknown>>();
const WAVE_BY_CLIENT = new WeakMap<object, OptimisticWave>();
const ACTIVE_SLUG_BY_CLIENT = new WeakMap<object, string>();

function openListInputFromQueryKey(key: QueryKey): OpenActionItemsInput | undefined {
  const meta = key[1];
  if (Array.isArray(key[0])) {
    if (meta !== null && typeof meta === 'object' && 'input' in meta) {
      const input = (meta as { input?: unknown }).input;
      return input !== null && typeof input === 'object' ? (input as OpenActionItemsInput) : undefined;
    }
    return undefined;
  }
  const tail = key[key.length - 1];
  if (tail !== null && typeof tail === 'object' && !Array.isArray(tail)) {
    return tail as OpenActionItemsInput;
  }
  return undefined;
}

function canMatchOpenActionsQueryWithoutRow(input: OpenActionItemsInput | undefined): boolean {
  if (!input) return true;
  if (input.q !== undefined && input.q.trim() !== '') return false;
  if (input.ownerScope === 'mine') return false;
  return true;
}

function doesRowMatchOpenActionsScope(
  row: OpenActionItemRow,
  input: OpenActionItemsInput | undefined,
): boolean {
  if (!input) return true;
  if (input.ownerScope === 'unassigned' && (row.assigned || row.whoUserId !== null)) return false;
  if (
    input.partyId !== undefined &&
    !row.links.some((l) => l.kind === 'party' && l.id.toLowerCase() === input.partyId?.toLowerCase())
  ) {
    return false;
  }
  if (
    input.dealId !== undefined &&
    !row.links.some((l) => l.kind === 'deal' && l.id.toLowerCase() === input.dealId?.toLowerCase())
  ) {
    return false;
  }
  if (
    input.projectId !== undefined &&
    !row.links.some((l) => l.kind === 'project' && l.id.toLowerCase() === input.projectId?.toLowerCase())
  ) {
    return false;
  }
  if (
    input.meetingId !== undefined &&
    row.meetingId.toLowerCase() !== input.meetingId.toLowerCase()
  ) {
    return false;
  }
  if (
    input.assigneeUserId !== undefined &&
    (row.whoUserId === null || row.whoUserId.toLowerCase() !== input.assigneeUserId.toLowerCase())
  ) {
    return false;
  }
  return true;
}

function buildAcceptedRow(row: OpenActionItemRow, spec: OptimisticAcceptSpec): OpenActionItemRow {
  const { positions: _positions, savedTodo: _savedTodo, ...rest } = row;
  return {
    ...rest,
    assigned: true,
    taskStatus: 'todo',
    clean: false,
    whenDate: spec.due,
    overdue: spec.overdue,
    whoUserId: spec.whoUserId,
    assigneeSeat: spec.assigneeSeat,
  };
}

/**
 * Applies optimistic accepts and dismissals to a cached `openList` response matching the server's
 * exact query semantics (`modules/meetings/src/open-action-items.ts`): accepted items remain visible
 * in `all` (and in `mine` unless reassigned to another user) with `assigned: true` and `taskStatus: 'todo'`,
 * while being removed from `unassigned` (and `overdueOnly` when no longer overdue) with counts updated
 * accordingly; dismissed items are removed across all scopes (#9220, #9290).
 */
export function applyOptimisticOpenActionsToCache(
  cache: OpenActionItemsResponse | undefined,
  input: ApplyOpenActionsCacheInput,
): OpenActionItemsResponse | undefined {
  if (!cache) return cache;
  const acceptById = input.acceptById;
  const dismissIds = input.dismissIds;
  const hasAccepts = acceptById !== undefined && acceptById.size > 0;
  const hasDismisses = dismissIds !== undefined && dismissIds.size > 0;
  if (!hasAccepts && !hasDismisses) return cache;

  const queryInput = input.queryInput;
  const scope = queryInput?.ownerScope ?? 'all';
  const effectiveUrgency: ActionUrgencyBucket =
    queryInput?.overdueOnly === true ? 'overdue' : (queryInput?.urgency ?? 'all');
  const todayVn = vietnamToday();

  const urgencyFlags = (due: string | null, overdue: boolean) => {
    const cls = classifyActionUrgency({ whenDate: due, overdue }, todayVn);
    return {
      isToday: cls === 'today',
      isThisWeek: cls === 'today' || cls === 'this_week',
    };
  };

  const handledInRows = new Set<string>();
  let changedRows = false;
  let totalDelta = 0;
  let overdueDelta = 0;
  let todayDelta = 0;
  let thisWeekDelta = 0;
  const nextRows: OpenActionItemRow[] = [];

  for (const row of cache.rows) {
    if (hasDismisses && dismissIds.has(row.id)) {
      handledInRows.add(row.id);
      changedRows = true;
      totalDelta -= 1;
      if (row.overdue) overdueDelta -= 1;
      const oldFlags = urgencyFlags(row.whenDate, row.overdue);
      if (oldFlags.isToday) todayDelta -= 1;
      if (oldFlags.isThisWeek) thisWeekDelta -= 1;
      continue;
    }
    const spec = hasAccepts ? acceptById.get(row.id) : undefined;
    if (spec) {
      handledInRows.add(row.id);
      const oldFlags = urgencyFlags(row.whenDate, row.overdue);
      const leavesAssigneeScope =
        queryInput?.assigneeUserId !== undefined &&
        (spec.whoUserId === null || spec.whoUserId.toLowerCase() !== queryInput.assigneeUserId.toLowerCase());
      const leavesOwnerScope =
        scope === 'unassigned' || (scope === 'mine' && spec.reassignedToOtherUser) || leavesAssigneeScope;
      if (leavesOwnerScope) {
        changedRows = true;
        totalDelta -= 1;
        if (row.overdue) overdueDelta -= 1;
        if (oldFlags.isToday) todayDelta -= 1;
        if (oldFlags.isThisWeek) thisWeekDelta -= 1;
        continue;
      }
      const newFlags = urgencyFlags(spec.due, spec.overdue);
      overdueDelta += (spec.overdue ? 1 : 0) - (row.overdue ? 1 : 0);
      todayDelta += (newFlags.isToday ? 1 : 0) - (oldFlags.isToday ? 1 : 0);
      thisWeekDelta += (newFlags.isThisWeek ? 1 : 0) - (oldFlags.isThisWeek ? 1 : 0);
      if (
        effectiveUrgency !== 'all' &&
        !matchesActionUrgencyBucket({ whenDate: spec.due, overdue: spec.overdue }, effectiveUrgency, todayVn)
      ) {
        changedRows = true;
        continue;
      }
      nextRows.push(buildAcceptedRow(row, spec));
      changedRows = true;
      continue;
    }
    nextRows.push(row);
  }

  if (canMatchOpenActionsQueryWithoutRow(queryInput)) {
    if (hasDismisses && input.dismissedRows) {
      for (const row of input.dismissedRows) {
        if (!dismissIds.has(row.id) || handledInRows.has(row.id)) continue;
        handledInRows.add(row.id);
        if (doesRowMatchOpenActionsScope(row, queryInput)) {
          totalDelta -= 1;
          if (row.overdue) overdueDelta -= 1;
          const oldFlags = urgencyFlags(row.whenDate, row.overdue);
          if (oldFlags.isToday) todayDelta -= 1;
          if (oldFlags.isThisWeek) thisWeekDelta -= 1;
        }
      }
    }
    if (hasAccepts) {
      for (const [id, spec] of acceptById) {
        if (handledInRows.has(id)) continue;
        handledInRows.add(id);
        if (!doesRowMatchOpenActionsScope(spec.row, queryInput)) continue;
        const oldFlags = urgencyFlags(spec.row.whenDate, spec.row.overdue);
        const leavesAssigneeScope =
          queryInput?.assigneeUserId !== undefined &&
          (spec.whoUserId === null || spec.whoUserId.toLowerCase() !== queryInput.assigneeUserId.toLowerCase());
        if (scope === 'unassigned' || leavesAssigneeScope) {
          totalDelta -= 1;
          if (spec.row.overdue) overdueDelta -= 1;
          if (oldFlags.isToday) todayDelta -= 1;
          if (oldFlags.isThisWeek) thisWeekDelta -= 1;
        } else {
          const newFlags = urgencyFlags(spec.due, spec.overdue);
          overdueDelta += (spec.overdue ? 1 : 0) - (spec.row.overdue ? 1 : 0);
          todayDelta += (newFlags.isToday ? 1 : 0) - (oldFlags.isToday ? 1 : 0);
          thisWeekDelta += (newFlags.isThisWeek ? 1 : 0) - (oldFlags.isThisWeek ? 1 : 0);
        }
      }
    }
  }

  if (!changedRows && totalDelta === 0 && overdueDelta === 0 && todayDelta === 0 && thisWeekDelta === 0) return cache;
  return {
    ...cache,
    rows: changedRows ? nextRows : cache.rows,
    totalOpen: Math.max(0, cache.totalOpen + totalDelta),
    overdueCount: Math.max(0, cache.overdueCount + overdueDelta),
    ...(typeof cache.todayCount === 'number'
      ? { todayCount: Math.max(0, cache.todayCount + todayDelta) }
      : {}),
    ...(typeof cache.thisWeekCount === 'number'
      ? { thisWeekCount: Math.max(0, cache.thisWeekCount + thisWeekDelta) }
      : {}),
  };
}

/**
 * Optimistically removes handled action item IDs from a cached `openList` response while keeping
 * `totalOpen` and `overdueCount` consistent (including across cached pages/views when `removedRows`
 * and `queryInput` are provided; `overdueOnly` filters rows only, not scope counts) and clamped at 0 (#9220).
 */
export function removeActionItemsFromCache(
  cache: OpenActionItemsResponse | undefined,
  itemIds: ReadonlySet<string> | readonly string[],
  options?: RemoveActionItemsCacheOptions,
): OpenActionItemsResponse | undefined {
  const ids = itemIds instanceof Set ? itemIds : new Set(itemIds);
  if (!cache || ids.size === 0) return cache;
  return applyOptimisticOpenActionsToCache(cache, {
    dismissIds: ids,
    dismissedRows: options?.removedRows,
    queryInput: options?.queryInput,
  });
}

function captureSnapshotQueries(
  entries: OpenActionListSnapshot,
  client: SnapshotClient,
): Map<string, unknown> | null {
  if (typeof client.getQueryCache !== 'function') return null;
  const queryCache = client.getQueryCache();
  const map = new Map<string, unknown>();
  for (const [key] of entries) {
    const query = queryCache.find({ queryKey: key, exact: true });
    if (query) map.set(hashKey(key), query);
  }
  return map;
}

export function snapshotOpenActionCaches(
  client: SnapshotClient = queryClient,
): OpenActionListSnapshot {
  const entries = client.getQueriesData<OpenActionItemsResponse>({
    queryKey: orpc.meetings.actionItems.openList.key(),
  });
  const captured = captureSnapshotQueries(entries, client);
  if (captured) SNAPSHOT_QUERIES.set(entries, captured);
  return entries;
}

function isSnapshotKeyLive(
  expectedQueries: Map<string, unknown> | undefined,
  queryCache: ReturnType<typeof queryClient.getQueryCache> | null,
  key: QueryKey,
): boolean {
  if (!expectedQueries || !queryCache) return true;
  const expectedQuery = expectedQueries.get(hashKey(key));
  return expectedQuery === undefined || queryCache.find({ queryKey: key, exact: true }) === expectedQuery;
}

export function snapshotMatchesLiveCache(
  snapshot: OpenActionListSnapshot | null,
  client: RestoreClient = queryClient,
): boolean {
  if (!snapshot) return false;
  const expectedQueries = SNAPSHOT_QUERIES.get(snapshot);
  if (!expectedQueries || typeof client.getQueryCache !== 'function') {
    return true;
  }
  if (expectedQueries.size === 0) {
    return snapshot.length === 0;
  }
  const queryCache = client.getQueryCache();
  let matched = 0;
  for (const [key] of snapshot) {
    const expected = expectedQueries.get(hashKey(key));
    if (expected === undefined) continue;
    const live = queryCache.find({ queryKey: key, exact: true });
    if (live === expected) {
      matched += 1;
    } else if (live !== undefined) {
      return false;
    }
  }
  return matched > 0;
}

export function restoreOpenActionCaches(
  snapshot: OpenActionListSnapshot,
  keepRemovedIds?: ReadonlySet<string>,
  client: RestoreClient = queryClient,
  options?: RestoreOpenActionCachesOptions,
): void {
  const expectedQueries = SNAPSHOT_QUERIES.get(snapshot);
  const queryCache = typeof client.getQueryCache === 'function' ? client.getQueryCache() : null;
  const hasRemoved = keepRemovedIds !== undefined && keepRemovedIds.size > 0;
  const hasAccepted = options?.acceptedSpecs !== undefined && options.acceptedSpecs.size > 0;
  for (const [key, prev] of snapshot) {
    if (prev === undefined) continue;
    if (!isSnapshotKeyLive(expectedQueries, queryCache, key)) {
      continue;
    }
    const next =
      hasRemoved || hasAccepted
        ? (applyOptimisticOpenActionsToCache(prev, {
            acceptById: options?.acceptedSpecs,
            dismissIds: keepRemovedIds,
            dismissedRows: options?.removedRows,
            queryInput: openListInputFromQueryKey(key),
          }) ?? prev)
        : prev;
    client.setQueryData<OpenActionItemsResponse>(key, next);
  }
}

function hashIdentSuffix(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/** Produces a valid, unique CSS custom-ident `view-transition-name` per open-action row (#9220). */
export function openActionViewTransitionName(itemId: string): string {
  const trimmed = itemId.trim();
  if (trimmed !== '' && /^[a-zA-Z0-9_-]+$/.test(trimmed)) {
    return `open-action-${trimmed}`;
  }
  const sanitized = trimmed
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = sanitized !== '' ? sanitized : 'item';
  return `open-action-${prefix}-${hashIdentSuffix(itemId)}`;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Progressively runs a synchronous state/cache update inside `document.startViewTransition` when
 * supported and reduced motion is off, falling back immediately to `update()` otherwise (#9220).
 */
export function runOpenActionsTransition(update: () => void): void {
  if (
    typeof document === 'undefined' ||
    !('startViewTransition' in document) ||
    prefersReducedMotion()
  ) {
    update();
    return;
  }
  const start = (
    document as Document & {
      startViewTransition?: (cb: () => void) => { ready?: Promise<unknown> } | undefined;
    }
  ).startViewTransition;
  if (typeof start !== 'function') {
    update();
    return;
  }
  let ran = false;
  try {
    const transition = start.call(document, () => {
      ran = true;
      flushSync(update);
    });
    void transition?.ready?.catch(() => {});
  } catch {
    if (!ran) update();
  }
}

interface FocusableElementLike {
  disabled?: boolean;
  tabIndex?: number;
  getAttribute(name: string): string | null;
  contains?(node: unknown): boolean;
  focus?: () => void;
  querySelectorAll?(selector: string): ArrayLike<FocusableElementLike>;
}

function isFocusableControl(
  el: FocusableElementLike | null | undefined,
): el is FocusableElementLike & { focus: () => void } {
  if (!el || typeof el.focus !== 'function') return false;
  if (el.disabled === true) return false;
  if (el.tabIndex === -1) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  if (el.getAttribute('tabindex') === '-1') return false;
  return true;
}

function firstFocusableInCard(card: FocusableElementLike): (FocusableElementLike & { focus: () => void }) | null {
  if (typeof card.querySelectorAll !== 'function') return null;
  const candidates = card.querySelectorAll('button, [role="checkbox"], a[href], select, input');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    if (isFocusableControl(el)) return el;
  }
  return null;
}

function firstSurvivingInCard(
  card: FocusableElementLike,
  removingIds: ReadonlySet<string>,
  acceptingInPlaceIds?: ReadonlySet<string>,
): (FocusableElementLike & { focus: () => void }) | null {
  const id = card.getAttribute('data-open-action-id') ?? '';
  if (removingIds.has(id)) return null;
  if (!acceptingInPlaceIds?.has(id)) {
    return firstFocusableInCard(card);
  }
  if (typeof card.querySelectorAll !== 'function') return null;
  const disappearing = Array.from(
    card.querySelectorAll('[data-testid="open-action-accept-controls"], [data-testid="open-action-select"]'),
  );
  const candidates = card.querySelectorAll('button, [role="checkbox"], a[href], select, input');
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    if (!isFocusableControl(el)) continue;
    const insideDisappearing = disappearing.some(
      (container) => container === el || (typeof container.contains === 'function' && container.contains(el)),
    );
    if (!insideDisappearing) return el;
  }
  return null;
}

/**
 * Finds the nearest surviving row control (or section control) to receive focus before removing
 * a row or replacing accept controls on an accepted card that currently contains `document.activeElement` (#9220, #9290).
 */
export function findOpenActionsFocusTarget(
  sectionEl: FocusableElementLike | null,
  listEl: FocusableElementLike | null,
  activeEl: unknown,
  removingIds: ReadonlySet<string>,
  acceptingInPlaceIds?: ReadonlySet<string>,
): { focus: () => void } | null {
  if (!listEl || !activeEl) return null;
  const hasRemoving = removingIds.size > 0;
  const hasAccepting = (acceptingInPlaceIds?.size ?? 0) > 0;
  if (!hasRemoving && !hasAccepting) return null;
  if (typeof listEl.contains === 'function' && !listEl.contains(activeEl)) return null;
  if (typeof listEl.querySelectorAll !== 'function') return null;

  const cards = Array.from(listEl.querySelectorAll('[data-testid="open-action-card"]'));
  const activeIndex = cards.findIndex((card) => typeof card.contains === 'function' && card.contains(activeEl));
  if (activeIndex < 0) return null;

  const activeCard = cards[activeIndex];
  const activeId = activeCard?.getAttribute('data-open-action-id') ?? '';
  if (activeId === '') return null;

  const isRemovingActive = removingIds.has(activeId);
  const isAcceptingActive = Boolean(acceptingInPlaceIds?.has(activeId));
  if (!isRemovingActive && !isAcceptingActive) return null;

  if (isAcceptingActive && activeCard) {
    if (typeof activeCard.querySelectorAll === 'function') {
      const disappearing = Array.from(
        activeCard.querySelectorAll('[data-testid="open-action-accept-controls"], [data-testid="open-action-select"]'),
      );
      const activeWillUnmount = disappearing.some(
        (container) => container === activeEl || (typeof container.contains === 'function' && container.contains(activeEl)),
      );
      if (!activeWillUnmount) return null;
    }
    const sameCardControl = firstSurvivingInCard(activeCard, removingIds, acceptingInPlaceIds);
    if (sameCardControl) return sameCardControl;
  }

  for (let i = activeIndex + 1; i < cards.length; i += 1) {
    const card = cards[i];
    if (!card) continue;
    const control = firstSurvivingInCard(card, removingIds, acceptingInPlaceIds);
    if (control) return control;
  }

  for (let i = activeIndex - 1; i >= 0; i -= 1) {
    const card = cards[i];
    if (!card) continue;
    const control = firstSurvivingInCard(card, removingIds, acceptingInPlaceIds);
    if (control) return control;
  }

  if (sectionEl && typeof sectionEl.querySelectorAll === 'function') {
    const sectionControls = sectionEl.querySelectorAll(
      '[data-testid="open-actions-clear"], [data-testid="open-actions-group-select"], #open-actions-group-by, [data-testid="open-actions-ask-toggle"], [data-testid="open-actions-search-input"], #open-actions-q',
    );
    for (let i = 0; i < sectionControls.length; i += 1) {
      const ctrl = sectionControls[i];
      if (!isFocusableControl(ctrl)) continue;
      const insideRemovedCard = cards.some(
        (card) =>
          removingIds.has(card.getAttribute('data-open-action-id') ?? '') &&
          typeof card.contains === 'function' &&
          card.contains(ctrl),
      );
      if (!insideRemovedCard) return ctrl;
    }
  }

  return typeof listEl.focus === 'function' ? (listEl as { focus: () => void }) : null;
}

interface OpenActionAcceptDraft {
  title: string;
  due: string;
  seat: string;
  basedOnUpdatedAt: string | undefined;
}

interface AcceptOpenActionVariables {
  row: OpenActionItemRow;
  title: string;
  due: string | null;
  positionId: string;
  seatTitle: string | null;
  seatHolderUserId: string | null | undefined;
  fromForm: boolean;
  draft?: OpenActionAcceptDraft;
}

interface InternalAcceptOpenActionVariables extends AcceptOpenActionVariables {
  reqSlug: string;
  lockKey: string;
}

function SmoothDisclosure({
  open,
  children,
}: {
  open: boolean;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  const [settled, setSettled] = useState(open);
  const [prevOpen, setPrevOpen] = useState(open);
  const ref = useRef<HTMLDivElement>(null);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setRendered(true);
      setSettled(false);
    } else {
      setSettled(false);
    }
  }

  useEffect(() => {
    if (!rendered) return;
    const el = ref.current as (HTMLDivElement & { getAnimations?: () => Array<{ finished?: Promise<unknown> }> }) | null;
    const noMotion =
      prefersReducedMotion() ||
      !el ||
      typeof el.getAnimations !== 'function';
    if (open) {
      if (noMotion || el.getAnimations().length === 0) {
        setSettled(true);
        return;
      }
      let cancelled = false;
      const finish = () => {
        if (!cancelled) setSettled(true);
      };
      const onEnd = (event: Event) => {
        const propertyName = (event as { propertyName?: unknown }).propertyName;
        if (event.target === el && (typeof propertyName !== 'string' || propertyName === 'grid-template-rows')) {
          finish();
        }
      };
      el.addEventListener('transitionend', onEnd);
      const timer = setTimeout(finish, 240);
      return () => {
        cancelled = true;
        el.removeEventListener('transitionend', onEnd);
        clearTimeout(timer);
      };
    }
    if (noMotion || el.getAnimations().length === 0) {
      setRendered(false);
      return;
    }
    let cancelled = false;
    const finishClose = () => {
      if (!cancelled) setRendered(false);
    };
    const onEnd = (event: Event) => {
      const propertyName = (event as { propertyName?: unknown }).propertyName;
      if (event.target === el && (typeof propertyName !== 'string' || propertyName === 'grid-template-rows')) {
        finishClose();
      }
    };
    el.addEventListener('transitionend', onEnd);
    const timer = setTimeout(finishClose, 240);
    return () => {
      cancelled = true;
      el.removeEventListener('transitionend', onEnd);
      clearTimeout(timer);
    };
  }, [open, rendered]);

  if (!rendered) return null;
  return (
    <div
      ref={ref}
      className="meeting-open-action-disclosure"
      data-open={open ? 'true' : 'false'}
      data-settled={settled ? 'true' : 'false'}
      inert={!open || undefined}
    >
      <div className="meeting-open-action-disclosure-inner">
        {children}
      </div>
    </div>
  );
}

export function OpenActionAskAssignee({
  slug,
  itemId,
  answer,
  onAnswer,
}: {
  slug: string;
  itemId: string;
  answer: AssigneeAnswer | null;
  onAnswer: (answer: AssigneeAnswer) => void;
}) {
  const t = useTranslations('meetings.openActions.accept');
  const status = useQuery({
    ...orpc.meetings.assignee.status.queryOptions({ input: {} }),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const inFlightSeqRef = useRef<number | null>(null);
  const requestSeqRef = useRef(0);
  const activeSlugRef = useRef(slug);
  const activeItemIdRef = useRef(itemId);
  const onAnswerRef = useRef(onAnswer);
  useEffect(() => {
    onAnswerRef.current = onAnswer;
  }, [onAnswer]);
  const [isPendingReq, setIsPendingReq] = useState(false);
  const [askError, setAskError] = useState<unknown>(null);
  const [trackedScope, setTrackedScope] = useState({ slug, itemId });

  if (trackedScope.slug !== slug || trackedScope.itemId !== itemId) {
    setTrackedScope({ slug, itemId });
    setIsPendingReq(false);
    setAskError(null);
  }

  useEffect(() => {
    if (activeSlugRef.current !== slug || activeItemIdRef.current !== itemId) {
      activeSlugRef.current = slug;
      activeItemIdRef.current = itemId;
      requestSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightRef.current = false;
    }
  }, [slug, itemId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const invalidateAssigneeAiStatus = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.assignee.status.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
  };

  const ask = useMutation<AssigneeAnswer, unknown, { itemId: string; reqSlug: string; seq: number }>({
    mutationFn: async ({ itemId: reqItemId, reqSlug, seq }): Promise<AssigneeAnswer> => {
      try {
        return await orpc.meetings.assignee.suggest.call({ itemId: reqItemId });
      } finally {
        if (
          inFlightSeqRef.current === seq &&
          activeSlugRef.current === reqSlug &&
          activeItemIdRef.current === reqItemId
        ) {
          inFlightSeqRef.current = null;
          inFlightRef.current = false;
        }
      }
    },
    onSuccess: (data, vars) => {
      if (
        mountedRef.current &&
        activeSlugRef.current === vars.reqSlug &&
        data.state === 'failed' &&
        (data.errorCode === 'AI_BUDGET_EXHAUSTED' || data.errorCode === 'AI_STOPPED')
      ) {
        invalidateAssigneeAiStatus();
      }
      if (
        !mountedRef.current ||
        requestSeqRef.current !== vars.seq ||
        activeSlugRef.current !== vars.reqSlug ||
        activeItemIdRef.current !== vars.itemId
      ) {
        return;
      }
      setIsPendingReq(false);
      setAskError(null);
      onAnswerRef.current(data);
    },
    onError: (error, vars) => {
      if (mountedRef.current && activeSlugRef.current === vars.reqSlug && isAiStatusError(error)) {
        invalidateAssigneeAiStatus();
      }
      if (
        !mountedRef.current ||
        requestSeqRef.current !== vars.seq ||
        activeSlugRef.current !== vars.reqSlug ||
        activeItemIdRef.current !== vars.itemId
      ) {
        return;
      }
      setIsPendingReq(false);
      setAskError(error);
    },
    onSettled: (_data, _error, vars) => {
      if (
        inFlightSeqRef.current === vars.seq &&
        activeSlugRef.current === vars.reqSlug &&
        activeItemIdRef.current === vars.itemId
      ) {
        inFlightSeqRef.current = null;
        inFlightRef.current = false;
      }
      if (
        mountedRef.current &&
        requestSeqRef.current === vars.seq &&
        activeSlugRef.current === vars.reqSlug &&
        activeItemIdRef.current === vars.itemId
      ) {
        setIsPendingReq(false);
      }
    },
  });

  if (status.data?.enabled !== true) return null;

  const handleAsk = () => {
    if (!mountedRef.current || inFlightRef.current || isPendingReq || status.data?.enabled !== true) return;
    inFlightRef.current = true;
    const seq = ++requestSeqRef.current;
    inFlightSeqRef.current = seq;
    const reqSlug = slug;
    const reqItemId = itemId;
    setIsPendingReq(true);
    setAskError(null);
    try {
      ask.mutate({ itemId: reqItemId, reqSlug, seq });
    } catch (error) {
      if (
        inFlightSeqRef.current === seq &&
        activeSlugRef.current === reqSlug &&
        activeItemIdRef.current === reqItemId
      ) {
        inFlightSeqRef.current = null;
        inFlightRef.current = false;
      }
      if (
        mountedRef.current &&
        requestSeqRef.current === seq &&
        activeSlugRef.current === reqSlug &&
        activeItemIdRef.current === reqItemId
      ) {
        setIsPendingReq(false);
        setAskError(error);
      }
    }
  };

  const code = answer?.errorCode ?? null;
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-testid="open-action-assignee-ask">
      {answer?.state !== 'suggested' && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          loading={isPendingReq}
          disabled={isPendingReq}
          onClick={handleAsk}
          data-testid="open-action-ask-assignee"
        >
          {t('askVy')}
        </Button>
      )}
      <span aria-live="polite" className="min-w-0 break-words text-xs text-muted-foreground">
        {isPendingReq && t('askVyRunning')}
        {answer?.state === 'none' && t('askVyNone')}
        {answer?.state === 'failed' &&
          `${t('askVyFailed')} ${t(`askVyCodes.${code === 'AI_BUDGET_EXHAUSTED' || code === 'AI_STOPPED' || code === 'ASSIGNEE_BUSY' ? code : 'default'}`)}`}
      </span>
      {askError !== null && <ErrorText>{errorMessage(askError)}</ErrorText>}
    </div>
  );
}

function OpenActionAcceptForm({
  slug,
  formId,
  row,
  aiOff,
  acceptPending,
  acceptError,
  initialDraft,
  onSubmitAccept,
}: {
  slug: string;
  formId: string;
  row: OpenActionItemRow;
  aiOff: boolean;
  acceptPending: boolean;
  acceptError: unknown;
  initialDraft: OpenActionAcceptDraft | undefined;
  onSubmitAccept: (vars: AcceptOpenActionVariables) => void;
}) {
  const t = useTranslations('meetings.openActions.accept');
  const formIdPrefix = useId();
  const chart = useQuery({
    ...orpc.chart.get.queryOptions(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const initialPositions = row.positions ?? [];
  const matchingDraft =
    initialDraft && initialDraft.basedOnUpdatedAt === row.updatedAt ? initialDraft : null;
  const [title, setTitle] = useState(matchingDraft ? matchingDraft.title : row.title);
  const [due, setDue] = useState(matchingDraft ? matchingDraft.due : (row.whenDate ?? ''));
  const [seat, setSeat] = useState(
    matchingDraft
      ? matchingDraft.seat
      : initialPositions.length === 1
        ? (initialPositions[0] as { id: string }).id
        : '',
  );
  const [vy, setVy] = useState<AssigneeAnswer | null>(null);
  const [trackedFormScope, setTrackedFormScope] = useState({ slug, itemId: row.id });
  if (trackedFormScope.slug !== slug || trackedFormScope.itemId !== row.id) {
    setTrackedFormScope({ slug, itemId: row.id });
    const nextPositions = row.positions ?? [];
    setTitle(row.title);
    setDue(row.whenDate ?? '');
    setSeat(nextPositions.length === 1 ? (nextPositions[0] as { id: string }).id : '');
    setVy(null);
  }

  // Resynchronize form inputs whenever the server row changes (e.g. redaction or concurrent edit after DRAFT_STALE)
  // so a retry never resubmits stale/redacted text under a newer `basedOn` stamp (#5926, #6000).
  const prevServerRef = useRef({
    slug,
    itemId: row.id,
    updatedAt: row.updatedAt,
    title: row.title,
    whenDate: row.whenDate,
  });
  useEffect(() => {
    if (prevServerRef.current.slug !== slug || prevServerRef.current.itemId !== row.id) {
      prevServerRef.current = {
        slug,
        itemId: row.id,
        updatedAt: row.updatedAt,
        title: row.title,
        whenDate: row.whenDate,
      };
      return;
    }
    if (
      prevServerRef.current.updatedAt !== row.updatedAt ||
      prevServerRef.current.title !== row.title ||
      prevServerRef.current.whenDate !== row.whenDate
    ) {
      prevServerRef.current = {
        slug,
        itemId: row.id,
        updatedAt: row.updatedAt,
        title: row.title,
        whenDate: row.whenDate,
      };
      const nextPositions = row.positions ?? [];
      setTitle(row.title);
      setDue(row.whenDate ?? '');
      setSeat(nextPositions.length === 1 ? (nextPositions[0] as { id: string }).id : '');
      setVy(null);
    }
  }, [slug, row.id, row.updatedAt, row.title, row.whenDate, row.positions]);

  const suggested = row.whoUserId === null ? (vy?.suggestion ?? null) : null;
  const offered = suggested ? suggested.positions : (row.positions ?? []);
  const own = new Set(offered.map((p) => p.id));
  const activeChartSeats = (chart.data?.positions ?? []).filter((p) => p.status !== 'archived');
  const seats =
    activeChartSeats.length > 0
      ? activeChartSeats.toSorted((a, b) => Number(own.has(b.id)) - Number(own.has(a.id)))
      : offered;

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (hasInvalidDate(e.currentTarget)) return;
    if (title.trim() === '' || seat === '' || acceptPending) return;
    const chosenChartSeat = activeChartSeats.find((p) => p.id === seat);
    const chosenOfferedSeat = offered.find((p) => p.id === seat);
    const seatTitle = chosenChartSeat?.title ?? chosenOfferedSeat?.title ?? null;
    const seatHolder = chosenChartSeat && 'holder' in chosenChartSeat ? chosenChartSeat.holder : undefined;
    const seatHolderUserId =
      seatHolder === undefined
        ? undefined
        : seatHolder !== null && seatHolder.type === 'user'
          ? seatHolder.userId
          : null;
    onSubmitAccept({
      row,
      title: title.trim(),
      due: due || null,
      positionId: seat,
      seatTitle,
      seatHolderUserId,
      fromForm: true,
      draft: { title, due, seat, basedOnUpdatedAt: row.updatedAt },
    });
  };

  const titleId = `${formIdPrefix}-open-action-title-${row.id}`;
  const seatId = `${formIdPrefix}-open-action-seat-${row.id}`;
  const dueId = `${formIdPrefix}-open-action-due-${row.id}`;

  return (
    <form
      id={formId}
      onSubmit={handleSubmit}
      className="min-w-0 max-w-full space-y-3 rounded-md border border-border bg-muted/30 p-3"
      data-testid="open-action-accept-form"
    >
      <div className="min-w-0 space-y-1">
        <Label htmlFor={titleId}>{t('titleLabel')}</Label>
        <Input
          id={titleId}
          value={title}
          maxLength={ITEM_TITLE_MAX}
          onChange={(e) => setTitle(e.target.value)}
          className="min-w-0 w-full max-md:min-h-11"
          data-testid="open-action-accept-title"
        />
      </div>

      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <Label htmlFor={seatId}>{t('seatLabel')}</Label>
          <NativeSelect
            id={seatId}
            value={seat}
            onChange={(e) => setSeat(e.target.value)}
            className="w-full [&_select]:max-md:min-h-11"
            data-testid="open-action-accept-seat"
          >
            <NativeSelectOption value="">{t('pickSeat')}</NativeSelectOption>
            {seats.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {p.title}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={dueId}>{t('dueLabel')}</Label>
          <DateInput
            id={dueId}
            value={due}
            onChange={setDue}
            className="w-full"
            inputClassName="max-md:min-h-11"
            data-testid="open-action-accept-due"
          />
        </div>
      </div>

      {suggested && (
        <p className="min-w-0 break-words text-xs text-muted-foreground" data-testid="open-action-assignee-suggestion">
          <Badge variant="outline" className="mr-1.5">
            {t('suggestedBadge')}
          </Badge>
          {t('suggestedVy', { name: suggested.name })}{' '}
          {t(
            offered.length === 0
              ? 'suggestedNoSeat'
              : offered.length === 1
                ? 'suggestedOneSeat'
                : 'suggestedSeveralSeats',
          )}
        </p>
      )}

      {!aiOff && row.whoUserId === null && row.who.trim() !== '' && (
        <OpenActionAskAssignee
          slug={slug}
          itemId={row.id}
          answer={vy}
          onAnswer={(answer) => {
            setVy(answer);
            const held = answer.suggestion?.positions ?? [];
            if (held.length === 1) {
              setSeat((current) => (current === '' ? (held[0] as { id: string }).id : current));
            }
          }}
        />
      )}

      {!suggested && (row.positions?.length ?? 0) > 1 && (
        <p className="text-xs text-muted-foreground" data-testid="open-action-several-seats">
          {t('severalSeats')}
        </p>
      )}

      {chart.error && <ErrorText>{errorMessage(chart.error)}</ErrorText>}
      {acceptError !== null && acceptError !== undefined && (
        <div data-testid="open-action-accept-error">
          <ErrorText>{errorMessage(acceptError)}</ErrorText>
        </div>
      )}

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          className="max-md:min-h-11"
          loading={acceptPending}
          disabled={title.trim() === '' || seat === '' || acceptPending}
          data-testid="open-action-accept-submit"
        >
          {t('submit')}
        </Button>
      </div>
    </form>
  );
}

function OpenActionCard({
  slug,
  row,
  typed,
  members,
  canAccept,
  notesOn,
  projectsOn,
  crmOn,
  linkedProject,
  aiOff,
  acceptedExternally,
  dismissedExternally,
  selected,
  bulkBusy,
  formOpen,
  acceptPending,
  acceptError,
  initialDraft,
  showMeetingMeta = true,
  showScheduleAction = false,
  onScheduleFollowup,
  statusResetVersion,
  onCompletedUndoOffer,
  onStatusReverted,
  onToggleForm,
  onSubmitAccept,
  onToggleSelect,
}: {
  slug: string;
  row: OpenActionItemRow;
  typed: string;
  members: readonly MemberItem[];
  canAccept: boolean;
  notesOn: boolean;
  projectsOn: boolean;
  crmOn: boolean;
  linkedProject: { id: string; name: string } | null;
  aiOff: boolean;
  acceptedExternally: boolean;
  dismissedExternally: boolean;
  selected: boolean;
  bulkBusy: boolean;
  formOpen: boolean;
  acceptPending: boolean;
  acceptError: unknown;
  initialDraft: OpenActionAcceptDraft | undefined;
  showMeetingMeta?: boolean;
  showScheduleAction?: boolean;
  onScheduleFollowup?: ((target: { meetingId: string; meetingTitle: string }) => void) | undefined;
  statusResetVersion?: number | undefined;
  onCompletedUndoOffer?: ((offer: CompletedActionUndoOffer) => void) | undefined;
  onStatusReverted?: ((itemId: string) => void) | undefined;
  onToggleForm: (itemId: string, nextOpen: boolean) => void;
  onSubmitAccept: (vars: AcceptOpenActionVariables) => void;
  onToggleSelect: (itemId: string, next: boolean) => void;
}) {
  const t = useTranslations('meetings.openActions');
  const tFilters = useTranslations('meetings.filters');
  const tSeries = useTranslations('meetings.series');
  const f = useFormat();
  const cardIdPrefix = useId();

  const isAssigned = row.assigned || acceptedExternally;
  const isClosed = isAssigned || dismissedExternally;
  const canSelectForDismiss = canAccept && !isClosed && isBulkDismissEligible(row);
  const singleSeat = row.positions?.length === 1 ? (row.positions[0] as { id: string; title: string }) : null;
  // The 1-click task only for a clean item (no flag, an attendee matched, a date parsed, one seat: the rule of accept_clean); a flagged or incomplete one goes through the form, where a person looks at it (#8857).
  const canQuickAccept = !isClosed && canAccept && row.clean && singleSeat !== null && row.title.trim() !== '';
  const formId = `${cardIdPrefix}-open-action-accept-form-${row.id}`;
  const cardStyle = {
    ['viewTransitionName' as string]: openActionViewTransitionName(row.id),
  } as CSSProperties;

  const whoDisplay = row.whoUserId
    ? memberLabel(members, row.whoUserId, row.who)
    : (row.assigneeSeat ?? row.who);
  const formattedWhenDate = safeFormatOpenActionDate(f.date, row.whenDate);
  const dueDisplay =
    formattedWhenDate ?? (typeof row.when === 'string' && row.when.trim() !== '' ? row.when.trim() : null);
  const heldAtDisplay = safeFormatOpenActionDate(f.date, row.heldAt);

  return (
    <li
      className="meeting-open-action-row space-y-2 p-4"
      style={cardStyle}
      data-testid="open-action-card"
      data-open-action-id={row.id}
      data-overdue={row.overdue ? 'true' : 'false'}
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          {canSelectForDismiss && (
            <div className={`inline-flex shrink-0 items-center justify-center max-md:min-w-11 ${PHONE_TARGET}`}>
              <Checkbox
                checked={selected}
                disabled={bulkBusy}
                aria-label={t('dismiss.selectItem', { title: row.title })}
                data-testid="open-action-select"
                data-item-id={row.id}
                onCheckedChange={(checked) => onToggleSelect(row.id, Boolean(checked))}
              />
            </div>
          )}
          <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm font-medium text-foreground">
            {markMatches(row.title, typed).map((part, i) =>
              part.mark ? (
                <mark key={i} className="rounded bg-warning/25 px-0.5 text-foreground">
                  {part.text}
                </mark>
              ) : (
                <span key={i}>{part.text}</span>
              ),
            )}
          </p>
        </div>
        {row.overdue && (
          <Badge variant="destructive" className="shrink-0" data-testid="open-action-overdue-badge">
            {t('overdueBadge')}
          </Badge>
        )}
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs">
        {row.taskHidden === true ? (
          <Badge variant="outline" data-testid="open-action-status-hidden">
            {t('statusHidden')}
          </Badge>
        ) : row.assigned && row.taskStatus !== null ? (
          <Badge variant="outline" data-testid="open-action-task-status">
            {tSeries(`status.${row.taskStatus}`)}
          </Badge>
        ) : !row.assigned ? (
          <Badge variant="secondary" data-testid="open-action-unassigned">
            {tSeries('unassigned')}
          </Badge>
        ) : null}

        {!isAssigned && row.flags.includes('contact_in_title') && (
          <Badge variant="outline" data-testid="open-action-flag-contact">
            {t('flagContact')}
          </Badge>
        )}
        {!isAssigned && row.flags.includes('asked_aloud') && (
          <Badge variant="outline" data-testid="open-action-flag-asked-aloud">
            {t('flagAskedAloud')}
          </Badge>
        )}

        {whoDisplay !== '' && (
          <span className="min-w-0 break-words text-muted-foreground" data-testid="open-action-owner">
            {whoDisplay}
          </span>
        )}

        {dueDisplay !== null && (
          <span
            className={row.overdue ? 'font-medium text-destructive tabular-nums' : 'text-muted-foreground tabular-nums'}
            data-testid="open-action-due"
          >
            {t('dueDate', { date: dueDisplay })}
          </span>
        )}

        {row.links.map((link) => (
          <Badge
            key={`${link.kind}:${link.id}`}
            variant="outline"
            className="h-auto max-w-full whitespace-normal break-words py-0.5"
            data-testid="open-action-entity-badge"
            data-link-kind={link.kind}
          >
            <span className="sr-only">{tFilters(`kind.${link.kind}`)}: </span>
            {link.name}
          </Badge>
        ))}
      </div>

      {showMeetingMeta && (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {heldAtDisplay !== null && (
            <time dateTime={row.heldAt} className="tabular-nums">
              {heldAtDisplay}
            </time>
          )}
          <Link
            to="/$slug/meetings/$id"
            params={{ slug, id: row.meetingId }}
            className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
            data-testid="open-action-meeting-link"
          >
            {t('openMeeting', { title: row.meetingTitle })}
          </Link>
          {showScheduleAction && row.isRecorder && onScheduleFollowup && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              onClick={() => onScheduleFollowup({ meetingId: row.meetingId, meetingTitle: row.meetingTitle })}
              data-testid="open-action-schedule-followup"
              data-meeting-id={row.meetingId}
            >
              {t('schedule.button')}
            </Button>
          )}
        </div>
      )}

      {!isClosed && canAccept && (
        <div className="space-y-2 pt-1" data-testid="open-action-accept-controls">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {canQuickAccept && !formOpen && (
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                loading={acceptPending}
                disabled={acceptPending || bulkBusy}
                onClick={() => {
                  if (!singleSeat) return;
                  onSubmitAccept({
                    row,
                    title: row.title.trim(),
                    due: row.whenDate,
                    positionId: singleSeat.id,
                    seatTitle: singleSeat.title,
                    seatHolderUserId: row.whoUserId,
                    fromForm: false,
                  });
                }}
                data-testid="open-action-quick-accept"
              >
                {t('accept.quickCreate')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant={formOpen ? 'secondary' : canQuickAccept ? 'ghost' : 'outline'}
              className="max-md:min-h-11"
              aria-expanded={formOpen}
              aria-controls={formId}
              disabled={acceptPending || bulkBusy}
              onClick={() => onToggleForm(row.id, !formOpen)}
              data-testid="open-action-accept-toggle"
            >
              {formOpen ? t('accept.cancel') : canQuickAccept ? t('accept.customize') : t('accept.createTask')}
            </Button>
            {notesOn && (
              <MeetingActionTimebox
                meetingId={row.meetingId}
                actionItemId={row.id}
                preferredDueOn={row.whenDate}
                savedTodo={row.savedTodo ?? null}
                slug={slug}
                onTodoUpdated={() => {
                  void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
                }}
              />
            )}
          </div>
          {acceptError !== null && acceptError !== undefined && !formOpen && (
            <div data-testid="open-action-accept-error">
              <ErrorText>{errorMessage(acceptError)}</ErrorText>
            </div>
          )}
          <SmoothDisclosure open={formOpen}>
            <OpenActionAcceptForm
              slug={slug}
              formId={formId}
              row={row}
              aiOff={aiOff}
              acceptPending={acceptPending}
              acceptError={acceptError}
              initialDraft={initialDraft}
              onSubmitAccept={onSubmitAccept}
            />
          </SmoothDisclosure>
        </div>
      )}

      {!dismissedExternally && (
        <MeetingActionInboxDispatch
          slug={slug}
          row={row}
          canWrite={canAccept}
          projectsInstalled={projectsOn}
          crmInstalled={crmOn}
          linkedProject={linkedProject}
          disabled={bulkBusy || acceptPending || (acceptedExternally && !row.taskId)}
          statusResetVersion={statusResetVersion}
          onCompletedUndoOffer={onCompletedUndoOffer}
          onStatusReverted={onStatusReverted}
        />
      )}
    </li>
  );
}

function OpenActionGroupSection({
  headingId,
  testId,
  meetingId,
  title,
  meta,
  itemCount,
  overdueCount,
  action,
  children,
}: {
  headingId: string;
  testId: string;
  meetingId?: string | undefined;
  title: ReactNode;
  meta?: ReactNode | undefined;
  itemCount: number;
  overdueCount: number;
  action?: ReactNode | undefined;
  children: ReactNode;
}) {
  const t = useTranslations('meetings.openActions');
  return (
    <section
      aria-labelledby={headingId}
      className="overflow-hidden rounded-lg border border-border bg-card"
      data-testid={testId}
      {...(meetingId !== undefined ? { 'data-meeting-id': meetingId } : {})}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h3 id={headingId} className="min-w-0 text-sm font-semibold text-foreground">
            {title}
          </h3>
          {meta}
          <Badge variant="secondary" className="tabular-nums" data-testid="open-actions-group-count">
            {t('group.count', { count: itemCount })}
          </Badge>
          {overdueCount > 0 && (
            <Badge variant="destructive" className="tabular-nums" data-testid="open-actions-group-overdue">
              {t('overdueCount', { count: overdueCount })}
            </Badge>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function MeetingOpenActions({ slug }: { slug: string }) {
  const root = useTranslations();
  const t = useTranslations('meetings.openActions');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const inboxCopy = getActionInboxCopy(locale);
  const f = useFormat();
  const idPrefix = useId();
  const titleId = `${idPrefix}-open-actions-title`;
  const askPanelId = `${idPrefix}-open-actions-ask-panel`;
  const searchId = `${idPrefix}-open-actions-q`;
  const ownerId = `${idPrefix}-open-actions-owner`;
  const assigneeFilterId = `${idPrefix}-open-actions-assignee`;
  const meetingFilterId = `${idPrefix}-open-actions-meeting`;
  const partyId = `${idPrefix}-open-actions-party`;
  const dealId = `${idPrefix}-open-actions-deal`;
  const projectId = `${idPrefix}-open-actions-project`;
  const overdueId = `${idPrefix}-open-actions-overdue`;
  const groupById = `${idPrefix}-open-actions-group-by`;
  const [initialUrlState] = useState(() => parseOpenActionsFilterUrl(readWindowSearch()));
  const [filters, setFilters] = useState<OpenActionsFilters>(() => initialUrlState.filters);
  const [groupBy, setGroupBy] = useState<OpenActionsGroupMode>(() => initialUrlState.groupBy);
  const [scheduleTarget, setScheduleTarget] = useState<{ meetingId: string; meetingTitle: string } | null>(null);
  const [completedUndoOffer, setCompletedUndoOffer] = useState<CompletedActionUndoOffer | null>(null);
  const [statusResetVersions, setStatusResetVersions] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [undoBannerPending, setUndoBannerPending] = useState(false);
  const [undoBannerError, setUndoBannerError] = useState<unknown>(null);
  const [typed, setTyped] = useState<string>(() => initialUrlState.filters.q);
  const [page, setPage] = useState(0);
  const [askOpen, setAskOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [acceptedIds, setAcceptedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [openFormIds, setOpenFormIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingAcceptIds, setPendingAcceptIds] = useState<ReadonlySet<string>>(() => new Set());
  const [itemAcceptErrors, setItemAcceptErrors] = useState<ReadonlyMap<string, unknown>>(() => new Map());
  const [, setOptimisticTick] = useState(0);
  const [bulkConfirmOpen, setBulkConfirmOpen] = useState(false);
  const [bulkAccepting, setBulkAccepting] = useState(false);
  const [pendingBulkAcceptCount, setPendingBulkAcceptCount] = useState(0);
  const [dismissConfirmOpen, setDismissConfirmOpen] = useState(false);
  const [bulkDismissing, setBulkDismissing] = useState(false);
  const [pendingBulkDismissCount, setPendingBulkDismissCount] = useState(0);
  const [bulkError, setBulkError] = useState<unknown>(null);
  const bulkRunningRef = useRef(false);
  const acceptInFlightRef = useRef<Set<string>>(new Set());
  const orgEpochRef = useRef(0);
  const activeSlugRef = useRef(slug);
  const acceptedIdsRef = useRef<Set<string>>(new Set());
  const dismissedIdsRef = useRef<Set<string>>(new Set());
  const itemDraftsRef = useRef<Map<string, OpenActionAcceptDraft>>(new Map());
  const mountedRef = useRef(true);
  const sectionRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lastSyncedUrlRef = useRef<{ search: string; rest: string }>({
    search: initialUrlState.filters.q.trim(),
    rest: nonSearchSyncKey(initialUrlState.filters, initialUrlState.groupBy),
  });
  const searchSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyFeedback = useCallback(() => {
    copyRequestSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }, []);

  // Synchronously clear all org-scoped UI state, refs, and timers on org switch so zero Org A state leaks into Org B (#11149).
  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setFilters((cur) => {
      const next = clearOrgScopedOpenActionsFilters(cur);
      return next.q === '' ? next : { ...next, q: '' };
    });
    setTyped('');
    setPage(0);
    setScheduleTarget(null);
    setCompletedUndoOffer(null);
    setStatusResetVersions(new Map());
    setUndoBannerPending(false);
    setUndoBannerError(null);
    setAskOpen(false);
    setBulkConfirmOpen(false);
    setDismissConfirmOpen(false);
    setBulkAccepting(false);
    setPendingBulkAcceptCount(0);
    setBulkDismissing(false);
    setPendingBulkDismissCount(0);
    setBulkError(null);
    setAcceptedIds(new Set());
    setDismissedIds(new Set());
    setSelectedIds(new Set());
    setOpenFormIds(new Set());
    setPendingAcceptIds(new Set());
    setItemAcceptErrors(new Map());
    setCopied(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      acceptInFlightRef.current.clear();
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (searchSyncTimerRef.current !== null) {
        clearTimeout(searchSyncTimerRef.current);
        searchSyncTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const switchedOrg = activeSlugRef.current !== slug;
    activeSlugRef.current = slug;
    ACTIVE_SLUG_BY_CLIENT.set(queryClient, slug);
    const currentWave = WAVE_BY_CLIENT.get(queryClient);
    if (currentWave && currentWave.slug !== slug) {
      WAVE_BY_CLIENT.delete(queryClient);
    }
    if (switchedOrg) {
      orgEpochRef.current += 1;
      acceptInFlightRef.current.clear();
      acceptedIdsRef.current.clear();
      dismissedIdsRef.current.clear();
      itemDraftsRef.current.clear();
      if (searchSyncTimerRef.current !== null) {
        clearTimeout(searchSyncTimerRef.current);
        searchSyncTimerRef.current = null;
      }
    }
    bulkRunningRef.current = false;
    setBulkAccepting(false);
    setPendingBulkAcceptCount(0);
    setBulkDismissing(false);
    setPendingBulkDismissCount(0);
    setBulkError(null);
    clearCopyFeedback();
  }, [slug, clearCopyFeedback]);

  useEffect(() => {
    const effectSlug = slug;
    const nextSearch = typed.trim();
    const nextRest = nonSearchSyncKey(filters, groupBy);
    const prev = lastSyncedUrlRef.current;
    if (nextSearch === prev.search && nextRest === prev.rest) return;
    if (searchSyncTimerRef.current !== null) {
      clearTimeout(searchSyncTimerRef.current);
      searchSyncTimerRef.current = null;
    }
    const searchOnlyChange = nextRest === prev.rest && nextSearch !== '';
    if (searchOnlyChange) {
      let cancelled = false;
      searchSyncTimerRef.current = setTimeout(() => {
        searchSyncTimerRef.current = null;
        if (cancelled || !mountedRef.current || activeSlugRef.current !== effectSlug) return;
        syncOpenActionsFilterUrl({ filters: { ...filters, q: typed }, groupBy });
        lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
        if (nextSearch !== filters.q.trim()) {
          clearCopyFeedback();
          runOpenActionsTransition(() => {
            setFilters((current) => (current.q.trim() === nextSearch ? current : { ...current, q: typed }));
            setPage(0);
            setSelectedIds(new Set());
            setBulkError(null);
          });
        }
      }, 150);
      return () => {
        cancelled = true;
        if (searchSyncTimerRef.current !== null) {
          clearTimeout(searchSyncTimerRef.current);
          searchSyncTimerRef.current = null;
        }
      };
    }
    syncOpenActionsFilterUrl({ filters: { ...filters, q: typed }, groupBy });
    lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
    return undefined;
  }, [slug, filters, groupBy, typed, clearCopyFeedback]);

  const flushSearchUrlSync = () => {
    if (searchSyncTimerRef.current !== null) {
      clearTimeout(searchSyncTimerRef.current);
      searchSyncTimerRef.current = null;
    }
    const nextSearch = typed.trim();
    const nextRest = nonSearchSyncKey(filters, groupBy);
    if (nextSearch !== lastSyncedUrlRef.current.search || nextRest !== lastSyncedUrlRef.current.rest) {
      syncOpenActionsFilterUrl({ filters: { ...filters, q: typed }, groupBy });
      lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
    }
    if (nextSearch !== filters.q.trim()) {
      clearCopyFeedback();
      runOpenActionsTransition(() => {
        setFilters((current) => (current.q.trim() === nextSearch ? current : { ...current, q: typed }));
        setPage(0);
        setSelectedIds(new Set());
        setBulkError(null);
      });
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onPopState = () => {
      const nextUrlState = parseOpenActionsFilterUrl(readWindowSearch());
      lastSyncedUrlRef.current = {
        search: nextUrlState.filters.q.trim(),
        rest: nonSearchSyncKey(nextUrlState.filters, nextUrlState.groupBy),
      };
      clearCopyFeedback();
      setFilters(nextUrlState.filters);
      setTyped(nextUrlState.filters.q);
      setGroupBy(nextUrlState.groupBy);
      setPage(0);
      setSelectedIds(new Set());
      setBulkError(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, [clearCopyFeedback]);

  useModulesVersion();
  const notesOn = hasNotesModule();
  const projectsOn = hasOrgModule('projects');
  const crmOn = hasOrgModule('crm');
  const ai = useAiAvailability('meetings');
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const members = orgQuery.data?.members ?? EMPTY_MEMBERS;
  const canAccept = orgQuery.data?.role !== undefined && orgQuery.data.role !== 'viewer';
  const canSchedule = orgQuery.data?.role !== 'viewer';

  const activeFilters =
    trackedSlug === slug
      ? filters
      : (() => {
          const next = clearOrgScopedOpenActionsFilters(filters);
          return next.q === '' ? next : { ...next, q: '' };
        })();
  const activePage = trackedSlug === slug ? page : 0;

  const query = useQuery({
    ...orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput(activeFilters, activePage) }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const data = query.data;
  const partyOptions = data?.partyOptions ?? [];
  const dealOptions = data?.dealOptions ?? [];
  const projectOptions = data?.projectOptions ?? [];
  const wordsTyped = new Set(typed.split(/\s+/u).filter((w) => w !== '')).size;

  const change = (patch: Partial<OpenActionsFilters>) => {
    clearCopyFeedback();
    runOpenActionsTransition(() => {
      setFilters((current) => ({
        ...current,
        ...(patch.q === undefined && typed.trim() !== current.q.trim() ? { q: typed } : {}),
        ...patch,
      }));
      setPage(0);
      setSelectedIds(new Set());
      setBulkError(null);
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    flushSearchUrlSync();
    change({ q: typed });
  };

  const clear = () => {
    clearCopyFeedback();
    runOpenActionsTransition(() => {
      setFilters(EMPTY_OPEN_ACTIONS_FILTERS);
      setTyped('');
      setPage(0);
      setSelectedIds(new Set());
      setBulkError(null);
    });
  };

  const filtered = hasActiveOpenActionsFilter(filters);

  const visibleRows = useMemo(
    () => (!query.error && data ? data.rows.filter((row) => !dismissedIds.has(row.id)) : []),
    [query.error, data, dismissedIds],
  );
  const todayVn = vietnamToday();
  const hasServerBucketCounts = data?.todayCount !== undefined && data?.thisWeekCount !== undefined;
  const pageUrgencyCounts = useMemo(
    () => countActionUrgencyBuckets(visibleRows, todayVn),
    [visibleRows, todayVn],
  );
  const urgencyCounts = useMemo(() => {
    if (data && hasServerBucketCounts) {
      return {
        all: data.totalOpen,
        overdue: data.overdueCount,
        today: data.todayCount ?? 0,
        this_week: data.thisWeekCount ?? 0,
      };
    }
    return {
      all: data ? data.totalOpen : pageUrgencyCounts.all,
      overdue: data ? data.overdueCount : pageUrgencyCounts.overdue,
      today: pageUrgencyCounts.today,
      this_week: pageUrgencyCounts.this_week,
    };
  }, [data, hasServerBucketCounts, pageUrgencyCounts]);
  const assigneeOptions = useMemo(() => {
    if (Array.isArray(data?.assigneeOptions)) {
      return data.assigneeOptions.map((opt) => ({
        id: opt.id,
        label: memberLabel(members, opt.id, opt.name) || opt.name,
        count: 0,
      }));
    }
    return buildAssigneeFilterOptions(visibleRows, members);
  }, [data?.assigneeOptions, visibleRows, members]);
  const meetingOptions = useMemo(() => {
    if (Array.isArray(data?.meetingOptions)) {
      return data.meetingOptions.map((opt) => ({
        id: opt.id,
        label: opt.name,
        count: 0,
      }));
    }
    return buildMeetingFilterOptions(visibleRows);
  }, [data?.meetingOptions, visibleRows]);
  const activeUrgency: ActionUrgencyBucket = filters.overdueOnly ? 'overdue' : (filters.urgency ?? 'all');
  const hasServerInboxOnlyFilter =
    (!filters.overdueOnly && (filters.urgency ?? 'all') !== 'all') ||
    (filters.assigneeUserId ?? '') !== '' ||
    (filters.meetingId ?? '') !== '';
  const inboxCriteria = useMemo(
    () => ({
      urgency: filters.overdueOnly ? ('all' as const) : (filters.urgency ?? 'all'),
      assigneeUserId: filters.assigneeUserId,
      meetingId: filters.meetingId,
    }),
    [filters.overdueOnly, filters.urgency, filters.assigneeUserId, filters.meetingId],
  );
  // Server applies urgency/assignee/meeting before LIMIT/OFFSET; only run client fallback when a legacy response lacks server counts.
  const displayRows = useMemo(
    () => (data ? (hasServerBucketCounts ? data.rows : filterInboxActionRows(data.rows, inboxCriteria, todayVn)) : []),
    [data, hasServerBucketCounts, inboxCriteria, todayVn],
  );
  const filteredVisibleRows = useMemo(
    () => (hasServerBucketCounts ? visibleRows : filterInboxActionRows(visibleRows, inboxCriteria, todayVn)),
    [hasServerBucketCounts, visibleRows, inboxCriteria, todayVn],
  );
  const visibleAcceptedTaskIds = useMemo(
    () => extractVisibleAcceptedTaskIds(data?.rows ?? []),
    [data?.rows],
  );
  // Single batched Projects membership read over all visible caller-readable accepted tasks (zero N+1 reads).
  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds: visibleAcceptedTaskIds } }),
    enabled:
      trackedSlug === slug &&
      !query.isPlaceholderData &&
      projectsOn &&
      canAccept &&
      visibleAcceptedTaskIds.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const taskProjectByTaskId = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>();
    const entries = taskProjectsQuery.data;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const tid = normalizeUuid(entry.taskId);
        if (tid !== '' && entry.project && typeof entry.project.id === 'string') {
          map.set(tid, { id: entry.project.id, name: entry.project.name ?? '' });
        }
      }
    }
    return map;
  }, [taskProjectsQuery.data]);
  const unassignedOwnerLabel = t('group.unassignedOwner');
  const checklistText = useMemo(() => {
    try {
      return formatOpenActionsChecklistPlainText(filteredVisibleRows, {
        groupBy,
        locale,
        members,
        unassignedLabel: unassignedOwnerLabel,
      });
    } catch {
      return '';
    }
  }, [filteredVisibleRows, groupBy, locale, members, unassignedOwnerLabel]);

  const handleCopyChecklist = () => {
    if (filteredVisibleRows.length === 0 || query.isPlaceholderData || checklistText === '') return;
    const seq = ++copyRequestSeqRef.current;
    const count = filteredVisibleRows.length;
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    void copyPlainText(checklistText, clipboard).then((ok) => {
      if (copyRequestSeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(true);
        setCopyFailed(false);
        setCopyStatus(t('copyChecklistStatus', { count }));
        copyTimerRef.current = setTimeout(() => {
          if (copyRequestSeqRef.current !== seq) return;
          setCopied(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopyFailed(true);
        setCopyStatus(t('copyChecklistFailed'));
      }
    });
  };

  const turn = (delta: -1 | 1) => {
    if (query.isPlaceholderData) return;
    if (delta === -1 && page === 0) return;
    if (delta === 1 && !data?.hasMore) return;
    clearCopyFeedback();
    runOpenActionsTransition(() => {
      setPage((p) => Math.max(0, p + delta));
      setSelectedIds(new Set());
    });
    listRef.current?.focus();
  };

  const showAiToggle = ai.status !== 'off';
  // The click of "what to do first" reads the first rows of the list with these filters; a result belongs to the filters it was made with, so it is dropped (the component remounts) when they change.
  const focusAsk = openActionsFilterInput(activeFilters);
  const eligibleCleanRows = displayRows.filter(
    (row) => !acceptedIds.has(row.id) && !dismissedIds.has(row.id) && isCleanBulkAcceptable(row),
  );
  const dismissEligibleRows = displayRows.filter(
    (row) => !acceptedIds.has(row.id) && !dismissedIds.has(row.id) && isBulkDismissEligible(row),
  );
  const selectedEligibleRows = dismissEligibleRows.filter((row) => selectedIds.has(row.id));
  const allDismissEligibleSelected =
    dismissEligibleRows.length > 0 && selectedEligibleRows.length === dismissEligibleRows.length;
  const bulkBusy = bulkAccepting || bulkDismissing;

  const markAccepted = useCallback((itemId: string) => {
    acceptedIdsRef.current.add(itemId);
    setAcceptedIds((prev) => {
      if (prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.add(itemId);
      return next;
    });
    setSelectedIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
  }, []);

  const isWaveLive = (wave: OptimisticWave | null | undefined): wave is OptimisticWave => {
    if (!wave || activeSlugRef.current !== wave.slug) return false;
    const latestSlug = ACTIVE_SLUG_BY_CLIENT.get(queryClient);
    if (latestSlug !== undefined && latestSlug !== wave.slug) return false;
    return snapshotMatchesLiveCache(wave.baseline);
  };

  const finishWaveTransition = (wave: OptimisticWave): void => {
    wave.pendingTransitions = Math.max(0, wave.pendingTransitions - 1);
    if (wave.inFlight > 0 || wave.pendingTransitions > 0 || wave.settled) return;
    wave.settled = true;
    if (WAVE_BY_CLIENT.get(queryClient) === wave) WAVE_BY_CLIENT.delete(queryClient);
    if (isWaveLive(wave)) invalidateOpenActionQueries();
  };

  const buildAcceptSpec = (input: {
    row: OpenActionItemRow;
    due: string | null;
    seatTitle: string | null;
    seatHolderUserId: string | null | undefined;
  }): OptimisticAcceptSpec => {
    const { row, due, seatTitle, seatHolderUserId } = input;
    const whoUserId = typeof seatHolderUserId === 'string' ? seatHolderUserId : row.whoUserId;
    const reassignedToOtherUser =
      typeof seatHolderUserId === 'string' && row.whoUserId !== null && seatHolderUserId !== row.whoUserId;
    const overdue = due === row.whenDate ? row.overdue : due !== null && due < vietnamToday();
    return {
      row,
      due,
      assigneeSeat: seatTitle ?? row.assigneeSeat,
      whoUserId,
      overdue,
      reassignedToOtherUser,
    };
  };

  const applyOptimisticWave = (
    op:
      | { kind: 'accept'; specs: readonly OptimisticAcceptSpec[] }
      | { kind: 'dismiss'; rows: readonly OpenActionItemRow[] },
  ): OptimisticWave => {
    void queryClient.cancelQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
    const currentSnapshot = snapshotOpenActionCaches();
    const existingWave = WAVE_BY_CLIENT.get(queryClient) ?? null;
    const canReuseWave =
      existingWave !== null &&
      !existingWave.settled &&
      existingWave.baseline.length > 0 &&
      isWaveLive(existingWave);
    const wave: OptimisticWave = canReuseWave
      ? existingWave
      : {
          slug: activeSlugRef.current,
          baseline: currentSnapshot,
          inFlight: 0,
          pendingTransitions: 0,
          restoreGeneration: 0,
          settled: false,
          pendingIds: new Set<string>(),
          confirmedIds: new Set<string>(),
          pendingAccepts: new Map<string, OptimisticAcceptSpec>(),
          confirmedAccepts: new Map<string, OptimisticAcceptSpec>(),
          dismissedRows: new Map<string, OpenActionItemRow>(),
        };
    if (canReuseWave) {
      const seenKeys = new Set(wave.baseline.map(([key]) => hashKey(key)));
      const baselineQueries = SNAPSHOT_QUERIES.get(wave.baseline);
      const currentQueries = SNAPSHOT_QUERIES.get(currentSnapshot);
      for (const entry of currentSnapshot) {
        const keyHash = hashKey(entry[0]);
        if (!seenKeys.has(keyHash)) {
          wave.baseline.push(entry);
          const q = currentQueries?.get(keyHash);
          if (baselineQueries && q !== undefined) baselineQueries.set(keyHash, q);
        }
      }
    }
    WAVE_BY_CLIENT.set(queryClient, wave);
    const ids = new Set<string>();
    const removingIds = new Set<string>();
    const acceptingInPlaceIds = new Set<string>();
    if (op.kind === 'accept') {
      for (const spec of op.specs) {
        const id = spec.row.id;
        ids.add(id);
        wave.pendingIds.add(id);
        wave.pendingAccepts.set(id, spec);
        const leavesCurrentView =
          filters.ownerScope === 'unassigned' ||
          (filters.ownerScope === 'mine' && spec.reassignedToOtherUser) ||
          ((filters.assigneeUserId ?? '') !== '' &&
            (spec.whoUserId === null || spec.whoUserId.toLowerCase() !== filters.assigneeUserId?.toLowerCase())) ||
          (activeUrgency !== 'all' &&
            !matchesActionUrgencyBucket({ whenDate: spec.due, overdue: spec.overdue }, activeUrgency, todayVn));
        if (leavesCurrentView) removingIds.add(id);
        else acceptingInPlaceIds.add(id);
      }
    } else {
      for (const row of op.rows) {
        ids.add(row.id);
        wave.pendingIds.add(row.id);
        wave.dismissedRows.set(row.id, row);
        removingIds.add(row.id);
      }
    }
    wave.inFlight += 1;
    const focusTarget = findOpenActionsFocusTarget(
      sectionRef.current,
      listRef.current,
      typeof document !== 'undefined' ? document.activeElement : null,
      removingIds,
      acceptingInPlaceIds,
    );
    focusTarget?.focus();
    const expectedQueries = SNAPSHOT_QUERIES.get(currentSnapshot);
    const queuedAtRestoreGen = wave.restoreGeneration;
    wave.pendingTransitions += 1;
    runOpenActionsTransition(() => {
      try {
        if (!isWaveLive(wave)) return;
        const liveIds = new Set<string>();
        for (const id of ids) {
          if (wave.pendingIds.has(id) || wave.confirmedIds.has(id)) liveIds.add(id);
        }
        if (liveIds.size === 0) return;
        if (wave.restoreGeneration === queuedAtRestoreGen) {
          const queryCache = typeof queryClient.getQueryCache === 'function' ? queryClient.getQueryCache() : null;
          const liveAcceptById =
            op.kind === 'accept'
              ? new Map(
                  op.specs
                    .filter((spec) => liveIds.has(spec.row.id))
                    .map((spec) => [spec.row.id, spec] as const),
                )
              : undefined;
          for (const [key] of currentSnapshot) {
            if (!isSnapshotKeyLive(expectedQueries, queryCache, key)) continue;
            queryClient.setQueryData<OpenActionItemsResponse>(key, (old) =>
              applyOptimisticOpenActionsToCache(old, {
                acceptById: liveAcceptById,
                dismissIds: op.kind === 'dismiss' ? liveIds : undefined,
                dismissedRows: op.kind === 'dismiss' ? op.rows : undefined,
                queryInput: openListInputFromQueryKey(key),
              }),
            );
          }
        }
        if (mountedRef.current) {
          setSelectedIds((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const id of liveIds) {
              if (next.delete(id)) changed = true;
            }
            return changed ? next : prev;
          });
          setOptimisticTick((n) => n + 1);
        }
      } finally {
        finishWaveTransition(wave);
      }
    });
    return wave;
  };

  const applyOptimisticRemoval = (rowsToRemove: readonly OpenActionItemRow[]): OptimisticWave =>
    applyOptimisticWave({ kind: 'dismiss', rows: rowsToRemove });

  const applyOptimisticAccept = (specs: readonly OptimisticAcceptSpec[]): OptimisticWave =>
    applyOptimisticWave({ kind: 'accept', specs });

  const rollbackOptimisticRemoval = (
    wave: OptimisticWave,
    revertedIds: readonly string[],
    keepConfirmedIds: readonly string[] = [],
  ): void => {
    if (!isWaveLive(wave) || wave.settled) return;
    const revertSet = new Set(revertedIds);
    for (const id of revertSet) {
      wave.pendingIds.delete(id);
      wave.pendingAccepts.delete(id);
    }
    wave.pendingTransitions += 1;
    runOpenActionsTransition(() => {
      try {
        if (!isWaveLive(wave)) return;
        const keepConfirmedSet = new Set(keepConfirmedIds);
        const keepDismissIds = new Set<string>();
        for (const id of wave.dismissedRows.keys()) {
          if (
            (wave.pendingIds.has(id) || wave.confirmedIds.has(id) || keepConfirmedSet.has(id)) &&
            !revertSet.has(id)
          ) {
            keepDismissIds.add(id);
          }
        }
        const keepAcceptedSpecs = new Map<string, OptimisticAcceptSpec>();
        for (const [id, spec] of wave.pendingAccepts) {
          if (!revertSet.has(id)) keepAcceptedSpecs.set(id, spec);
        }
        for (const [id, spec] of wave.confirmedAccepts) {
          if (!revertSet.has(id)) keepAcceptedSpecs.set(id, spec);
        }
        restoreOpenActionCaches(wave.baseline, keepDismissIds, queryClient, {
          removedRows: [...wave.dismissedRows.values()],
          acceptedSpecs: keepAcceptedSpecs,
        });
        wave.restoreGeneration += 1;
        if (mountedRef.current) {
          setOptimisticTick((n) => n + 1);
        }
      } finally {
        finishWaveTransition(wave);
      }
    });
  };

  const completeOptimisticBatch = (wave: OptimisticWave, settledIds: readonly string[]): void => {
    if (!isWaveLive(wave) || wave.settled) {
      if (WAVE_BY_CLIENT.get(queryClient) === wave) WAVE_BY_CLIENT.delete(queryClient);
      return;
    }
    for (const id of settledIds) {
      wave.pendingIds.delete(id);
      wave.pendingAccepts.delete(id);
    }
    wave.inFlight = Math.max(0, wave.inFlight - 1);
    if (wave.inFlight === 0 && wave.pendingTransitions === 0) {
      wave.settled = true;
      if (WAVE_BY_CLIENT.get(queryClient) === wave) WAVE_BY_CLIENT.delete(queryClient);
      invalidateOpenActionQueries();
    }
  };

  const toggleItemForm = (itemId: string, nextOpen: boolean) => {
    if (!nextOpen) itemDraftsRef.current.delete(itemId);
    setItemAcceptErrors((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Map(prev);
      next.delete(itemId);
      return next;
    });
    setOpenFormIds((prev) => {
      const has = prev.has(itemId);
      if (has === nextOpen) return prev;
      const next = new Set(prev);
      if (nextOpen) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  };

  const singleAccept = useMutation({
    mutationFn: ({ row, title, due, positionId }: InternalAcceptOpenActionVariables) =>
      orpc.meetings.actionItems.accept.call({
        itemId: row.id,
        confirmed: true,
        title,
        due,
        positionId,
        ...(row.updatedAt === undefined ? {} : { basedOn: row.updatedAt }),
      }),
    onMutate: (vars) => {
      if (activeSlugRef.current !== vars.reqSlug) {
        return { wave: null as OptimisticWave | null };
      }
      if (vars.draft) itemDraftsRef.current.set(vars.row.id, vars.draft);
      if (mountedRef.current) {
        setPendingAcceptIds((prev) => {
          const next = new Set(prev);
          next.add(vars.row.id);
          return next;
        });
        setItemAcceptErrors((prev) => {
          if (!prev.has(vars.row.id)) return prev;
          const next = new Map(prev);
          next.delete(vars.row.id);
          return next;
        });
      }
      const wave = applyOptimisticAccept([
        buildAcceptSpec({
          row: vars.row,
          due: vars.due,
          seatTitle: vars.seatTitle,
          seatHolderUserId: vars.seatHolderUserId,
        }),
      ]);
      return { wave };
    },
    onSuccess: (_data, vars, context) => {
      const wave = context?.wave ?? null;
      if (!isWaveLive(wave)) return;
      itemDraftsRef.current.delete(vars.row.id);
      const spec = wave.pendingAccepts.get(vars.row.id);
      if (spec) {
        wave.confirmedAccepts.set(vars.row.id, spec);
        wave.pendingAccepts.delete(vars.row.id);
      }
      wave.confirmedIds.add(vars.row.id);
      if (mountedRef.current) {
        markAccepted(vars.row.id);
        setOpenFormIds((prev) => {
          if (!prev.has(vars.row.id)) return prev;
          const next = new Set(prev);
          next.delete(vars.row.id);
          return next;
        });
      } else {
        acceptedIdsRef.current.add(vars.row.id);
      }
      toast(t('accept.created'), 'success');
    },
    onError: (error, vars, context) => {
      const wave = context?.wave ?? null;
      const sameOrg = isWaveLive(wave);
      if (wave) {
        rollbackOptimisticRemoval(wave, [vars.row.id]);
      }
      if (!sameOrg) return;
      if (mountedRef.current) {
        setItemAcceptErrors((prev) => {
          const next = new Map(prev);
          next.set(vars.row.id, error);
          return next;
        });
        if (vars.fromForm) {
          setOpenFormIds((prev) => {
            if (prev.has(vars.row.id)) return prev;
            const next = new Set(prev);
            next.add(vars.row.id);
            return next;
          });
        }
      }
      toast(errorMessage(error), 'error');
    },
    onSettled: (_data, _error, vars, context) => {
      acceptInFlightRef.current.delete(vars.lockKey);
      const wave = context?.wave ?? null;
      if (mountedRef.current && wave && activeSlugRef.current === wave.slug) {
        setPendingAcceptIds((prev) => {
          if (!prev.has(vars.row.id)) return prev;
          const next = new Set(prev);
          next.delete(vars.row.id);
          return next;
        });
      }
      if (wave) {
        completeOptimisticBatch(wave, [vars.row.id]);
      }
    },
  });

  const handleSubmitAccept = (vars: AcceptOpenActionVariables) => {
    if (!mountedRef.current || bulkRunningRef.current) return;
    if (acceptedIdsRef.current.has(vars.row.id) || dismissedIdsRef.current.has(vars.row.id)) return;
    const reqSlug = activeSlugRef.current;
    const lockKey = `${orgEpochRef.current}:${reqSlug}:${vars.row.id}`;
    if (acceptInFlightRef.current.has(lockKey)) return;
    const wave = WAVE_BY_CLIENT.get(queryClient);
    if (wave && !wave.settled && isWaveLive(wave) && wave.pendingIds.has(vars.row.id)) {
      return;
    }
    acceptInFlightRef.current.add(lockKey);
    try {
      singleAccept.mutate({ ...vars, reqSlug, lockKey });
    } catch (error) {
      acceptInFlightRef.current.delete(lockKey);
      throw error;
    }
  };

  const toggleSelect = (itemId: string, nextChecked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (nextChecked) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  };

  const runBulkAccept = async (rowsToAccept: readonly OpenActionItemRow[]) => {
    if (bulkRunningRef.current || rowsToAccept.length === 0) return;
    bulkRunningRef.current = true;
    setBulkAccepting(true);
    setPendingBulkAcceptCount(rowsToAccept.length);
    setBulkConfirmOpen(false);
    setBulkError(null);
    const targetIds = rowsToAccept.map((r) => r.id);
    const wave = applyOptimisticAccept(
      rowsToAccept.map((row) => {
        const seat = row.positions?.length === 1 ? row.positions[0] : null;
        return buildAcceptSpec({
          row,
          due: row.whenDate,
          seatTitle: seat?.title ?? row.assigneeSeat,
          seatHolderUserId: row.whoUserId,
        });
      }),
    );
    const createdIds: string[] = [];
    let skipped = 0;
    let fatalError: unknown = null;
    try {
      for (const row of rowsToAccept) {
        if (!isWaveLive(wave)) break;
        const seat = row.positions?.length === 1 ? row.positions[0] : null;
        if (!seat || row.title.trim() === '') {
          skipped += 1;
          continue;
        }
        try {
          await orpc.meetings.actionItems.accept.call({
            itemId: row.id,
            confirmed: true,
            title: row.title.trim(),
            due: row.whenDate,
            positionId: seat.id,
            ...(row.updatedAt === undefined ? {} : { basedOn: row.updatedAt }),
          });
          createdIds.push(row.id);
        } catch (error: unknown) {
          if (isSkippableBulkAcceptError(error)) {
            skipped += 1;
            continue;
          }
          fatalError = error;
          break;
        }
      }
    } finally {
      if (activeSlugRef.current === wave.slug) bulkRunningRef.current = false;
      const sameOrg = isWaveLive(wave);
      if (sameOrg) {
        for (const id of createdIds) {
          acceptedIdsRef.current.add(id);
          wave.confirmedIds.add(id);
          const spec = wave.pendingAccepts.get(id);
          if (spec) {
            wave.confirmedAccepts.set(id, spec);
            wave.pendingAccepts.delete(id);
          }
        }
        const revertedIds = targetIds.filter((id) => !createdIds.includes(id));
        if (revertedIds.length > 0) {
          rollbackOptimisticRemoval(wave, revertedIds, createdIds);
        }
      }
      if (mountedRef.current && activeSlugRef.current === wave.slug) {
        setBulkAccepting(false);
        setPendingBulkAcceptCount(0);
        if (sameOrg && createdIds.length > 0) {
          setAcceptedIds((prev) => {
            const next = new Set(prev);
            for (const id of createdIds) next.add(id);
            return next;
          });
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of createdIds) next.delete(id);
            return next;
          });
        }
        if (sameOrg && fatalError !== null) {
          setBulkError(fatalError);
        }
      }
      completeOptimisticBatch(wave, targetIds);
      if (sameOrg) {
        if (fatalError !== null) {
          if (createdIds.length > 0) {
            toast(t('bulk.createdStopped', { created: String(createdIds.length) }), 'error');
          } else {
            toast(errorMessage(fatalError), 'error');
          }
        } else if (createdIds.length > 0 && skipped === 0) {
          toast(t('bulk.createdAll', { count: String(createdIds.length) }), 'success');
        } else if (createdIds.length > 0 && skipped > 0) {
          toast(t('bulk.createdPartial', { created: String(createdIds.length), skipped: String(skipped) }), 'success');
        } else if (skipped > 0) {
          toast(t('bulk.noneCreated', { skipped: String(skipped) }), 'error');
        }
      }
    }
  };

  const runBulkDismiss = async (rowsToDismiss: readonly OpenActionItemRow[]) => {
    if (bulkRunningRef.current || rowsToDismiss.length === 0) return;
    bulkRunningRef.current = true;
    setBulkDismissing(true);
    setPendingBulkDismissCount(rowsToDismiss.length);
    setDismissConfirmOpen(false);
    setBulkError(null);
    const targetIds = rowsToDismiss.map((r) => r.id);
    const wave = applyOptimisticRemoval(rowsToDismiss);
    const dismissedNow: string[] = [];
    const skippedIds: string[] = [];
    let fatalError: unknown = null;
    try {
      for (const row of rowsToDismiss) {
        if (!isWaveLive(wave)) break;
        try {
          await orpc.meetings.actionItems.dismiss.call({
            itemId: row.id,
            confirmed: true,
          });
          dismissedNow.push(row.id);
        } catch (error: unknown) {
          if (isSkippableBulkDismissError(error)) {
            skippedIds.push(row.id);
            continue;
          }
          fatalError = error;
          break;
        }
      }
    } finally {
      if (activeSlugRef.current === wave.slug) bulkRunningRef.current = false;
      const sameOrg = isWaveLive(wave);
      if (sameOrg) {
        for (const id of dismissedNow) {
          dismissedIdsRef.current.add(id);
          wave.confirmedIds.add(id);
        }
        const revertedIds = targetIds.filter((id) => !dismissedNow.includes(id));
        if (revertedIds.length > 0) {
          rollbackOptimisticRemoval(wave, revertedIds, dismissedNow);
        }
      }
      if (mountedRef.current && activeSlugRef.current === wave.slug) {
        setBulkDismissing(false);
        setPendingBulkDismissCount(0);
        const resolved = [...dismissedNow, ...skippedIds];
        if (sameOrg && dismissedNow.length > 0) {
          setDismissedIds((prev) => {
            const next = new Set(prev);
            for (const id of dismissedNow) next.add(id);
            return next;
          });
        }
        if (sameOrg && resolved.length > 0) {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const id of resolved) next.delete(id);
            return next;
          });
        }
        if (sameOrg && fatalError !== null) {
          setBulkError(fatalError);
        }
      }
      completeOptimisticBatch(wave, targetIds);
      if (sameOrg) {
        if (fatalError !== null) {
          if (dismissedNow.length > 0) {
            toast(t('dismiss.stopped', { dismissed: dismissedNow.length }), 'error');
          } else {
            toast(errorMessage(fatalError), 'error');
          }
        } else if (dismissedNow.length > 0 && skippedIds.length === 0) {
          toast(t('dismiss.doneAll', { count: dismissedNow.length }), 'success');
        } else if (dismissedNow.length > 0 && skippedIds.length > 0) {
          toast(t('dismiss.donePartial', { dismissed: dismissedNow.length, skipped: skippedIds.length }), 'success');
        } else if (skippedIds.length > 0) {
          toast(t('dismiss.noneDone', { skipped: skippedIds.length }), 'error');
        }
      }
    }
  };

  const handleUndoCompletedBanner = async () => {
    const offer = completedUndoOffer;
    if (!offer || undoBannerPending) return;
    const reqSlug = activeSlugRef.current;
    setUndoBannerPending(true);
    setUndoBannerError(null);
    try {
      await orpc.tasks.setStatus.call({
        id: offer.taskId,
        status: offer.previousStatus,
        idempotencyKey: makeUndoIdempotencyKey(),
      });
      if (activeSlugRef.current !== reqSlug) return;
      invalidateOpenActionQueries();
      if (mountedRef.current) {
        setCompletedUndoOffer((cur) => (cur?.itemId === offer.itemId ? null : cur));
        setStatusResetVersions((prev) => {
          const next = new Map(prev);
          next.set(offer.itemId, (next.get(offer.itemId) ?? 0) + 1);
          return next;
        });
      }
      toast(inboxCopy.undoneToast, 'success');
    } catch (error: unknown) {
      if (mountedRef.current && activeSlugRef.current === reqSlug) {
        setUndoBannerError(error);
        toast(errorMessage(error), 'error');
      }
    } finally {
      if (mountedRef.current && activeSlugRef.current === reqSlug) {
        setUndoBannerPending(false);
      }
    }
  };

  const renderRowList = (
    rows: readonly OpenActionItemRow[],
    opts: { showMeetingMeta: boolean; showScheduleAction: boolean; listClassName?: string; listTestId?: string },
  ) => (
    <ul
      className={opts.listClassName ?? 'divide-y'}
      {...(opts.listTestId !== undefined ? { 'data-testid': opts.listTestId } : {})}
    >
      {rows.map((row) => {
        const readableTaskId = row.taskHidden === true ? '' : normalizeUuid(row.taskId);
        const linkedProject = readableTaskId !== '' ? (taskProjectByTaskId.get(readableTaskId) ?? null) : null;
        return (
          <OpenActionCard
            key={`${slug}:${row.id}`}
            slug={slug}
            row={row}
            typed={filters.q}
            members={members}
            canAccept={canAccept}
            notesOn={notesOn}
            projectsOn={projectsOn}
            crmOn={crmOn}
            linkedProject={linkedProject}
            aiOff={ai.status === 'off'}
            acceptedExternally={acceptedIds.has(row.id)}
            dismissedExternally={dismissedIds.has(row.id)}
            selected={selectedIds.has(row.id)}
            bulkBusy={bulkBusy}
            formOpen={openFormIds.has(row.id)}
            acceptPending={pendingAcceptIds.has(row.id)}
            acceptError={itemAcceptErrors.get(row.id) ?? null}
            initialDraft={trackedSlug === slug ? itemDraftsRef.current.get(row.id) : undefined}
            showMeetingMeta={opts.showMeetingMeta}
            showScheduleAction={opts.showScheduleAction}
            onScheduleFollowup={setScheduleTarget}
            statusResetVersion={statusResetVersions.get(row.id) ?? 0}
            onCompletedUndoOffer={(offer) => {
              setUndoBannerError(null);
              setCompletedUndoOffer(offer);
            }}
            onStatusReverted={(itemId) => {
              setCompletedUndoOffer((cur) => (cur?.itemId === itemId ? null : cur));
            }}
            onToggleForm={toggleItemForm}
            onSubmitAccept={handleSubmitAccept}
            onToggleSelect={toggleSelect}
          />
        );
      })}
    </ul>
  );

  return (
    <section
      ref={sectionRef}
      className="meeting-open-actions-root space-y-4"
      aria-labelledby={titleId}
      data-testid="meeting-open-actions"
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id={titleId} className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('hint')}</p>
        </div>
        {showAiToggle && (
          <Button
            type="button"
            variant={askOpen ? 'secondary' : 'outline'}
            size="sm"
            className="shrink-0 max-md:min-h-11"
            aria-expanded={askOpen}
            aria-controls={askPanelId}
            data-testid="open-actions-ask-toggle"
            onClick={() => setAskOpen((open) => !open)}
          >
            {askOpen ? t('askHide') : t('askToggle')}
          </Button>
        )}
      </div>

      {data && (
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2"
          data-testid="open-actions-summary"
        >
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <Badge variant="secondary" className="tabular-nums" data-testid="open-actions-total-badge">
              {t('totalOpen', { count: data.totalOpen })}
            </Badge>
            {data.overdueCount > 0 && (
              <Badge variant="destructive" className="tabular-nums" data-testid="open-actions-overdue-summary">
                {t('overdueCount', { count: data.overdueCount })}
              </Badge>
            )}
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {canAccept && (eligibleCleanRows.length >= 2 || bulkAccepting) && (
              <ConfirmDialog
                open={bulkConfirmOpen}
                onOpenChange={(next) => {
                  if (!bulkBusy) setBulkConfirmOpen(next);
                }}
                disabled={bulkBusy || query.isPlaceholderData}
                title={t('bulk.confirmTitle', { count: String(eligibleCleanRows.length) })}
                description={t('bulk.confirmDescription', { count: String(eligibleCleanRows.length) })}
                confirm={t('bulk.confirmAction', { count: String(eligibleCleanRows.length) })}
                cancel={t('accept.cancel')}
                render={
                  <Button
                    type="button"
                    size="sm"
                    className={`max-w-full ${PHONE_TARGET}`}
                    loading={bulkAccepting}
                    disabled={bulkBusy || query.isPlaceholderData}
                    data-testid="open-actions-bulk-accept"
                  />
                }
                onConfirm={() => {
                  void runBulkAccept(eligibleCleanRows);
                }}
              >
                {t('bulk.button', { count: String(bulkAccepting ? pendingBulkAcceptCount : eligibleCleanRows.length) })}
              </ConfirmDialog>
            )}
            {canAccept && dismissEligibleRows.length >= 2 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={`max-w-full ${PHONE_TARGET}`}
                disabled={bulkBusy || query.isPlaceholderData}
                data-testid="open-actions-select-all-dismiss"
                onClick={() => {
                  if (allDismissEligibleSelected) {
                    setSelectedIds(new Set());
                  } else {
                    setSelectedIds(new Set(dismissEligibleRows.map((row) => row.id)));
                  }
                }}
              >
                {allDismissEligibleSelected
                  ? t('dismiss.clearSelection')
                  : t('dismiss.selectAll', { count: dismissEligibleRows.length })}
              </Button>
            )}
            {canAccept && (selectedEligibleRows.length > 0 || bulkDismissing) && (
              <ConfirmDialog
                open={dismissConfirmOpen}
                onOpenChange={(next) => {
                  if (!bulkBusy) setDismissConfirmOpen(next);
                }}
                disabled={bulkBusy || query.isPlaceholderData}
                title={t('dismiss.confirmTitle', { count: selectedEligibleRows.length })}
                description={t('dismiss.confirmDescription', { count: selectedEligibleRows.length })}
                confirm={t('dismiss.confirmAction', { count: selectedEligibleRows.length })}
                cancel={t('accept.cancel')}
                render={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={`max-w-full ${PHONE_TARGET}`}
                    loading={bulkDismissing}
                    disabled={bulkBusy || query.isPlaceholderData}
                    data-testid="open-actions-bulk-dismiss"
                  />
                }
                onConfirm={() => {
                  void runBulkDismiss(selectedEligibleRows);
                }}
              >
                {t('dismiss.button', { count: bulkDismissing ? pendingBulkDismissCount : selectedEligibleRows.length })}
              </ConfirmDialog>
            )}
          </div>
        </div>
      )}

      {data && data.rows.length > 0 && !hasServerInboxOnlyFilter && (
        <MeetingOpenFocus key={`${slug}:${JSON.stringify(focusAsk)}`} slug={slug} ask={focusAsk} />
      )}
      {bulkError !== null && (
        <div data-testid="open-actions-bulk-error">
          <ErrorText>{errorMessage(bulkError)}</ErrorText>
        </div>
      )}

      {showAiToggle && (
        <SmoothDisclosure key={slug} open={askOpen}>
          <div id={askPanelId} className="rounded-lg border border-border bg-card p-4" data-testid="open-actions-ask-panel">
            <MeetingAsk slug={slug} />
          </div>
        </SmoothDisclosure>
      )}

      <form className="space-y-3" onSubmit={submit} role="search">
        <div className="space-y-1">
          <Label htmlFor={searchId}>{t('searchLabel')}</Label>
          <div className="flex min-w-0 gap-2">
            <Input
              id={searchId}
              data-testid="open-actions-search-input"
              type="search"
              maxLength={200}
              placeholder={t('searchPlaceholder')}
              value={typed}
              onChange={(e) => {
                const next = e.target.value;
                setTyped(next);
                if (next.trim() === '' && filters.q.trim() !== '') change({ q: '' });
              }}
              onBlur={flushSearchUrlSync}
              className="min-w-0 flex-1 max-md:min-h-11"
            />
            <Button type="submit" variant="outline" className="shrink-0 max-md:min-h-11">
              {t('searchSubmit')}
            </Button>
          </div>
          {wordsTyped > OPEN_ACTIONS_WORDS_MAX && (
            <p className="text-xs text-muted-foreground" data-testid="open-actions-words-max">
              {t('wordsMax', { count: String(OPEN_ACTIONS_WORDS_MAX) })}
            </p>
          )}
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <div
            className="flex min-w-0 max-w-full flex-wrap items-center gap-2"
            role="group"
            aria-label={t('presets.group')}
            data-testid="open-actions-quick-triage"
          >
            <Button
              type="button"
              size="sm"
              variant={filters.ownerScope === 'mine' ? 'secondary' : 'outline'}
              aria-pressed={filters.ownerScope === 'mine'}
              className="max-md:min-h-11"
              data-testid="open-actions-preset-mine"
              onClick={() => change({ ownerScope: filters.ownerScope === 'mine' ? 'all' : 'mine' })}
            >
              {t('presets.mine')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={filters.ownerScope === 'unassigned' ? 'secondary' : 'outline'}
              aria-pressed={filters.ownerScope === 'unassigned'}
              className="max-md:min-h-11"
              data-testid="open-actions-preset-unassigned"
              onClick={() => change({ ownerScope: filters.ownerScope === 'unassigned' ? 'all' : 'unassigned' })}
            >
              {t('presets.unassigned')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={filters.overdueOnly ? 'secondary' : 'outline'}
              aria-pressed={filters.overdueOnly}
              className="max-md:min-h-11"
              data-testid="open-actions-preset-overdue"
              onClick={() => change({ overdueOnly: !filters.overdueOnly, urgency: undefined })}
            >
              {t('presets.overdue')}
            </Button>
            {filtered && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={clear}
                className="max-md:min-h-11"
                data-testid="open-actions-clear"
              >
                {t('clear')}
              </Button>
            )}
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:ms-auto">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={filteredVisibleRows.length === 0 || query.isPlaceholderData}
              onClick={handleCopyChecklist}
              className="max-md:min-h-11"
              data-testid="open-actions-copy-checklist"
            >
              {copied ? t('copiedChecklist') : t('copyChecklist')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              data-testid="open-actions-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>

        <div
          className="flex min-w-0 max-w-full flex-wrap items-center gap-2"
          role="group"
          aria-label={inboxCopy.urgencyGroupLabel}
          data-testid="open-actions-urgency-pills"
        >
          {ACTION_URGENCY_BUCKETS.map((bucket) => {
            const label =
              bucket === 'all'
                ? inboxCopy.urgencyAll
                : bucket === 'overdue'
                  ? inboxCopy.urgencyOverdue
                  : bucket === 'today'
                    ? inboxCopy.urgencyToday
                    : inboxCopy.urgencyThisWeek;
            const hideCount =
              !hasServerBucketCounts && filters.overdueOnly && (bucket === 'today' || bucket === 'this_week');
            const count = urgencyCounts[bucket];
            const active = activeUrgency === bucket;
            return (
              <Button
                key={bucket}
                type="button"
                size="sm"
                variant={active ? 'secondary' : 'outline'}
                aria-pressed={active}
                className="max-md:min-h-11 tabular-nums"
                data-testid={`open-actions-urgency-${bucket}`}
                onClick={() => {
                  if (bucket === 'all') {
                    change({ urgency: undefined, overdueOnly: false });
                  } else {
                    change({ urgency: bucket, overdueOnly: false });
                  }
                }}
              >
                {hideCount ? label : `${label} (${count})`}
              </Button>
            );
          })}
        </div>

        <div className="flex min-w-0 flex-wrap items-end gap-3" data-testid="open-actions-filters-row">
          <div className="min-w-0 w-full space-y-1 sm:w-44">
            <Label htmlFor={ownerId}>{t('ownerLabel')}</Label>
            <NativeSelect
              id={ownerId}
              value={filters.ownerScope}
              onChange={(e) => change({ ownerScope: e.target.value as OpenActionOwnerScope })}
              className="w-full [&_select]:max-md:min-h-11"
              data-testid="open-actions-owner-select"
            >
              <NativeSelectOption value="all">{t('ownerAll')}</NativeSelectOption>
              <NativeSelectOption value="mine">{t('ownerMine')}</NativeSelectOption>
              <NativeSelectOption value="unassigned">{t('ownerUnassigned')}</NativeSelectOption>
            </NativeSelect>
          </div>

          {(assigneeOptions.length > 0 || (filters.assigneeUserId ?? '') !== '') && (
            <div className="min-w-0 w-full space-y-1 sm:w-44">
              <Label htmlFor={assigneeFilterId}>{inboxCopy.assigneeLabel}</Label>
              <NativeSelect
                id={assigneeFilterId}
                value={filters.assigneeUserId ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  change({ assigneeUserId: val !== '' ? val : undefined });
                }}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="open-actions-assignee-select"
              >
                <NativeSelectOption value="">{inboxCopy.assigneeAll}</NativeSelectOption>
                {(filters.assigneeUserId ?? '') !== '' &&
                  !assigneeOptions.some((opt) => opt.id === filters.assigneeUserId) && (
                    <NativeSelectOption value={filters.assigneeUserId ?? ''}>
                      {memberLabel(members, filters.assigneeUserId ?? '', filters.assigneeUserId ?? '') ||
                        filters.assigneeUserId}
                    </NativeSelectOption>
                  )}
                {assigneeOptions.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.count > 0 ? `${opt.label} (${opt.count})` : opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(meetingOptions.length > 0 || (filters.meetingId ?? '') !== '') && (
            <div className="min-w-0 w-full space-y-1 sm:w-48">
              <Label htmlFor={meetingFilterId}>{inboxCopy.meetingLabel}</Label>
              <NativeSelect
                id={meetingFilterId}
                value={filters.meetingId ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  change({ meetingId: val !== '' ? val : undefined });
                }}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="open-actions-meeting-select"
              >
                <NativeSelectOption value="">{inboxCopy.meetingAll}</NativeSelectOption>
                {(filters.meetingId ?? '') !== '' &&
                  !meetingOptions.some((opt) => opt.id === filters.meetingId) && (
                    <NativeSelectOption value={filters.meetingId ?? ''}>
                      {filters.meetingId}
                    </NativeSelectOption>
                  )}
                {meetingOptions.map((opt) => (
                  <NativeSelectOption key={opt.id} value={opt.id}>
                    {opt.count > 0 ? `${opt.label} (${opt.count})` : opt.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(partyOptions.length > 0 || filters.partyId !== '') && (
            <div className="min-w-0 w-full space-y-1 sm:w-44">
              <Label htmlFor={partyId}>{t('party')}</Label>
              <NativeSelect
                id={partyId}
                value={filters.partyId}
                onChange={(e) => change({ partyId: e.target.value })}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="open-actions-party-select"
              >
                <NativeSelectOption value="">{t('anyParty')}</NativeSelectOption>
                {filters.partyId !== '' && !partyOptions.some((p) => p.id === filters.partyId) && (
                  <NativeSelectOption value={filters.partyId}>{filters.partyId}</NativeSelectOption>
                )}
                {partyOptions.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(dealOptions.length > 0 || filters.dealId !== '') && (
            <div className="min-w-0 w-full space-y-1 sm:w-44">
              <Label htmlFor={dealId}>{t('deal')}</Label>
              <NativeSelect
                id={dealId}
                value={filters.dealId}
                onChange={(e) => change({ dealId: e.target.value })}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="open-actions-deal-select"
              >
                <NativeSelectOption value="">{t('anyDeal')}</NativeSelectOption>
                {filters.dealId !== '' && !dealOptions.some((d) => d.id === filters.dealId) && (
                  <NativeSelectOption value={filters.dealId}>{filters.dealId}</NativeSelectOption>
                )}
                {dealOptions.map((d) => (
                  <NativeSelectOption key={d.id} value={d.id}>
                    {d.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(projectOptions.length > 0 || filters.projectId !== '') && (
            <div className="min-w-0 w-full space-y-1 sm:w-44">
              <Label htmlFor={projectId}>{t('project')}</Label>
              <NativeSelect
                id={projectId}
                value={filters.projectId}
                onChange={(e) => change({ projectId: e.target.value })}
                className="w-full [&_select]:max-md:min-h-11"
                data-testid="open-actions-project-select"
              >
                <NativeSelectOption value="">{t('anyProject')}</NativeSelectOption>
                {filters.projectId !== '' && !projectOptions.some((p) => p.id === filters.projectId) && (
                  <NativeSelectOption value={filters.projectId}>{filters.projectId}</NativeSelectOption>
                )}
                {projectOptions.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="flex min-h-8 max-md:min-h-11 items-center gap-2">
            <Checkbox
              id={overdueId}
              checked={filters.overdueOnly}
              onCheckedChange={(checked) => change({ overdueOnly: Boolean(checked), urgency: undefined })}
              data-testid="open-actions-overdue-checkbox"
            />
            <Label htmlFor={overdueId} className="cursor-pointer max-md:min-h-11">
              {t('overdueOnly')}
            </Label>
          </div>

          <div className="min-w-0 w-full space-y-1 sm:w-44" data-testid="open-actions-view-controls">
            <Label htmlFor={groupById}>{t('group.label')}</Label>
            <NativeSelect
              id={groupById}
              value={groupBy}
              onChange={(e) => {
                const nextMode = e.target.value as OpenActionsGroupMode;
                clearCopyFeedback();
                runOpenActionsTransition(() => setGroupBy(nextMode));
              }}
              className="w-full [&_select]:max-md:min-h-11"
              data-testid="open-actions-group-select"
            >
              <NativeSelectOption value="none">{t('group.none')}</NativeSelectOption>
              <NativeSelectOption value="meeting">{t('group.meeting')}</NativeSelectOption>
              <NativeSelectOption value="owner">{t('group.owner')}</NativeSelectOption>
            </NativeSelect>
          </div>
        </div>
      </form>

      <p role="status" className="sr-only">
        {data ? t('status', { count: f.number(displayRows.length) }) : ''}
      </p>

      {completedUndoOffer !== null && (
        <div
          role="status"
          aria-live="polite"
          className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-xs"
          data-testid="open-actions-completed-undo-banner"
        >
          <span className="min-w-0 break-words text-foreground">
            {inboxCopy.completedBannerPrefix}: <strong className="font-medium">{completedUndoOffer.title}</strong>
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={undoBannerPending}
              disabled={undoBannerPending}
              onClick={() => {
                void handleUndoCompletedBanner();
              }}
              data-testid="open-actions-completed-undo-btn"
            >
              {inboxCopy.undoButton}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={undoBannerPending}
              aria-label={inboxCopy.dismissBannerLabel}
              onClick={() => {
                setCompletedUndoOffer(null);
                setUndoBannerError(null);
              }}
              data-testid="open-actions-completed-undo-dismiss"
            >
              {inboxCopy.closeLabel}
            </Button>
          </div>
          {undoBannerError !== null && (
            <div className="w-full">
              <ErrorText>{errorMessage(undoBannerError)}</ErrorText>
            </div>
          )}
        </div>
      )}

      <div ref={listRef} tabIndex={-1} className="space-y-3 outline-none" data-testid="open-actions-region">
        {query.error && data && (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        )}
        {query.error && !data ? (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        ) : !data ? (
          <ListSkeleton rows={3} />
        ) : displayRows.length === 0 ? (
          <Empty
            compact
            title={filtered ? t('noneFiltered') : t('none')}
            hint={filtered ? undefined : t('noneHint')}
          />
        ) : groupBy === 'meeting' ? (
          <div className="space-y-4" data-testid="open-actions-grouped-meeting">
            {groupOpenActionsByMeeting(displayRows).map((group) => {
              const groupHeldAt = safeFormatOpenActionDate(f.date, group.heldAt);
              return (
                <OpenActionGroupSection
                  key={group.key}
                  headingId={`${idPrefix}-open-actions-meeting-group-${group.meetingId}`}
                  testId="open-actions-meeting-group"
                  meetingId={group.meetingId}
                  title={
                    <Link
                      to="/$slug/meetings/$id"
                      params={{ slug, id: group.meetingId }}
                      className={`break-words underline-offset-2 hover:underline focus-visible:underline ${PHONE_TARGET}`}
                      data-testid="open-actions-group-meeting-link"
                    >
                      {group.meetingTitle}
                    </Link>
                  }
                  meta={
                    groupHeldAt !== null ? (
                      <time dateTime={group.heldAt} className="text-xs text-muted-foreground tabular-nums" data-testid="open-actions-group-date">
                        {groupHeldAt}
                      </time>
                    ) : undefined
                  }
                  itemCount={group.rows.length}
                  overdueCount={group.rows.filter((r) => r.overdue).length}
                  action={
                    canSchedule && group.isRecorder ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="shrink-0 max-md:min-h-11"
                        onClick={() => setScheduleTarget({ meetingId: group.meetingId, meetingTitle: group.meetingTitle })}
                        data-testid="open-actions-schedule-followup"
                        data-meeting-id={group.meetingId}
                      >
                        {t('schedule.button')}
                      </Button>
                    ) : null
                  }
                >
                  {renderRowList(group.rows, { showMeetingMeta: false, showScheduleAction: false })}
                </OpenActionGroupSection>
              );
            })}
          </div>
        ) : groupBy === 'owner' ? (
          <div className="space-y-4" data-testid="open-actions-grouped-owner">
            {groupOpenActionsByOwner(displayRows, members, t('group.unassignedOwner')).map((group, idx) => (
              <OpenActionGroupSection
                key={group.key}
                headingId={`${idPrefix}-open-actions-owner-group-${idx}`}
                testId="open-actions-owner-group"
                title={
                  <span className="break-words" data-testid="open-actions-group-owner-name">
                    {group.label}
                  </span>
                }
                itemCount={group.rows.length}
                overdueCount={group.rows.filter((r) => r.overdue).length}
              >
                {renderRowList(group.rows, { showMeetingMeta: true, showScheduleAction: canSchedule })}
              </OpenActionGroupSection>
            ))}
          </div>
        ) : (
          renderRowList(displayRows, {
            showMeetingMeta: true,
            showScheduleAction: canSchedule,
            listClassName: 'divide-y rounded-lg border border-border bg-card',
            listTestId: 'open-actions-list',
          })
        )}

        {data && (page > 0 || data.hasMore) && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canTurnPrevious({ page, isPlaceholderData: query.isPlaceholderData })}
              onClick={() => turn(-1)}
              className="max-md:min-h-11"
              data-testid="open-actions-prev"
            >
              {t('previous')}
            </Button>
            <span className="text-xs text-muted-foreground tabular-nums">{t('page', { page: String(page + 1) })}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canTurnNext({ hasMore: data.hasMore, isPlaceholderData: query.isPlaceholderData })}
              onClick={() => turn(1)}
              className="max-md:min-h-11"
              data-testid="open-actions-next"
            >
              {t('next')}
            </Button>
          </div>
        )}
      </div>

      <Dialog
        open={scheduleTarget !== null}
        onOpenChange={(open) => {
          if (!open) setScheduleTarget(null);
        }}
      >
        <DialogContent
          closeLabel={root('common.close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
          data-testid="open-actions-followup-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('schedule.dialogTitle')}</DialogTitle>
            {scheduleTarget && <DialogDescription>{scheduleTarget.meetingTitle}</DialogDescription>}
          </DialogHeader>
          {scheduleTarget && (
            <MeetingNextMeeting
              key={scheduleTarget.meetingId}
              meetingId={scheduleTarget.meetingId}
              inDialog
              fallbackTitle={scheduleTarget.meetingTitle}
              fallbackAgenda={meetingOpenAgendaTitles(data?.rows ?? [], scheduleTarget.meetingId)}
            />
          )}
          <DialogFooter>
            <DialogClose
              render={
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  data-testid="open-actions-followup-close"
                />
              }
            >
              {t('schedule.close')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
