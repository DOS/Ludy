// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe model and bilingual copy for Mobile "Today Meetings & Action Checklist"
// (Initiative 4J-3, issue #12888). Zero Unicode property escapes, zero regex lookbehinds,
// zero em/en dashes, zero contract-package imports, 100% functional with AI off.

import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';
import { vietnamDayOfMs } from './daily-ritual-model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  formatIsoDayForLocale,
  formatTodayEventTimeRange,
  safeAgendaJoinUrl,
  type MeetingsTodayFacts,
  type MeetingsTodayItem,
  type OpenActionItemRow,
  type SeriesOpenItem,
  type UpcomingAgendaEvent,
} from './model.ts';

export const TODAY_CHECKLIST_MEETINGS_MAX = 3;
export const TODAY_CHECKLIST_ITEMS_MAX = 5;
export const TODAY_CHECKLIST_CARRYOVER_LINES_MAX = 2;
export const TODAY_CHECKLIST_FILTERS = ['mine', 'overdue', 'all'] as const;

export type TodayChecklistQuickFilter = (typeof TODAY_CHECKLIST_FILTERS)[number];
export type MobileActionTaskToggleStatus = 'done' | 'todo';
export type OptimisticTaskStatusMap = Readonly<Record<string, MobileActionTaskToggleStatus>>;
export type TodayChecklistMeetingStatus = 'in_progress' | 'starting_soon' | 'upcoming' | 'ended';

const STARTING_SOON_WINDOW_MS = 15 * 60_000;
const MAX_TITLE_LEN = 120;
const MAX_PREVIEW_LEN = 100;
const ISO_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface TodayMeetingCarryoverSummary {
  readonly overdueCount: number;
  readonly openItemsCount: number;
  readonly decisionsCount: number;
  readonly previewLines: readonly string[];
  readonly hasCarryover: boolean;
}

export interface TodayChecklistMeetingRow {
  readonly agendaId: string;
  readonly event: UpcomingAgendaEvent;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly timeRange: string;
  readonly status: TodayChecklistMeetingStatus;
  readonly recordedMeetingId: string | null;
  readonly joinUrl: string | null;
  readonly canJoinMeeting: boolean;
  readonly isPendingUpload: boolean;
  readonly canRecordNow: boolean;
  readonly canOpenBrief: boolean;
  readonly carryover: TodayMeetingCarryoverSummary;
}

export interface TodayChecklistActionRow {
  readonly row: OpenActionItemRow;
  readonly isAccepted: boolean;
  readonly isCompleted: boolean;
  readonly effectiveOverdue: boolean;
  readonly resolvedTaskId: string | null;
  readonly canToggleComplete: boolean;
  readonly canAcceptClean: boolean;
}

export interface TodayChecklistFilterCounts {
  readonly all: number;
  readonly mine: number;
  readonly overdue: number;
  readonly completed: number;
}

export interface AcceptedTaskRecord {
  readonly taskId?: string | null;
}

export interface TodayChecklistCopy {
  readonly cardHeading: string;
  readonly todaySectionTitle: string;
  readonly actionsSectionTitle: string;
  readonly offlineBadge: string;
  readonly offlineOpenActionsBanner: string;
  readonly offlineMutationHint: string;
  readonly viewerMutationHint: string;
  readonly statusLabels: Readonly<Record<TodayChecklistMeetingStatus, string>>;
  readonly carryoverPill: (overdueCount: number, openItemsCount: number, decisionsCount: number) => string | null;
  readonly viewBrief: string;
  readonly viewBriefA11y: (title: string) => string;
  readonly recordNow: string;
  readonly recordNowA11y: (title: string) => string;
  readonly openMeeting: string;
  readonly openMeetingA11y: (title: string) => string;
  readonly joinButton: string;
  readonly joinA11y: (title: string) => string;
  readonly joinError: string;
  readonly showMoreTodayMeetings: (extraCount: number) => string;
  readonly showLessTodayMeetings: string;
  readonly pendingUploadBadge: string;
  readonly filterMine: string;
  readonly filterOverdue: string;
  readonly filterOverdueWithCount: (count: number) => string;
  readonly filterAll: string;
  readonly overdueBadge: string;
  readonly doneBadge: string;
  readonly unassignedBadge: string;
  readonly hiddenTaskBadge: string;
  readonly completeButton: string;
  readonly completingButton: string;
  readonly completeA11y: (title: string) => string;
  readonly reopenButton: string;
  readonly reopeningButton: string;
  readonly reopenA11y: (title: string) => string;
  readonly createTaskButton: string;
  readonly creatingTaskButton: string;
  readonly createTaskA11y: (title: string) => string;
  readonly openSourceMeetingA11y: (title: string) => string;
  readonly viewAllActionsButton: string;
  readonly completedFeedback: string;
  readonly reopenedFeedback: string;
  readonly createdTaskFeedback: string;
  readonly taskNotFoundError: string;
  readonly taskHiddenError: string;
  readonly updateFailedError: string;
  readonly moreTodayMeetingsHint: (extraCount: number) => string;
  readonly moreEventsTruncatedNotice: string;
  readonly emptyActionsAll: string;
  readonly emptyActionsMine: string;
  readonly emptyActionsMineMore: string;
  readonly loadingActionsMine: string;
  readonly emptyActionsOverdue: string;
  readonly untitledMeeting: string;
  readonly duePrefix: (dateLabel: string) => string;
}

const TODAY_CHECKLIST_COPY: Readonly<Record<Locale, TodayChecklistCopy>> = {
  vi: {
    cardHeading: 'Hôm nay họp gì & Việc cần làm',
    todaySectionTitle: 'Cuộc họp hôm nay',
    actionsSectionTitle: 'Việc cần làm sau họp',
    offlineBadge: 'Chế độ ngoại tuyến (chỉ xem)',
    offlineOpenActionsBanner: 'Đang ngoại tuyến (hiển thị dữ liệu đã lưu)',
    offlineMutationHint: 'Không thể cập nhật khi đang ngoại tuyến.',
    viewerMutationHint: 'Quyền chỉ xem không thể cập nhật công việc.',
    statusLabels: {
      in_progress: 'Đang diễn ra',
      starting_soon: 'Sắp bắt đầu',
      upcoming: 'Hôm nay',
      ended: 'Đã kết thúc',
    },
    carryoverPill: (overdueCount, openItemsCount, decisionsCount) => {
      if (overdueCount > 0 && openItemsCount > 0) {
        return `${overdueCount} quá hạn · ${openItemsCount} việc mở từ buổi trước`;
      }
      if (overdueCount > 0) {
        return `${overdueCount} quá hạn từ buổi trước`;
      }
      if (openItemsCount > 0) {
        return `${openItemsCount} việc mở từ buổi trước`;
      }
      if (decisionsCount > 0) {
        return `${decisionsCount} quyết định từ buổi trước`;
      }
      return null;
    },
    viewBrief: 'Xem tóm tắt',
    viewBriefA11y: (title) => `Xem tóm tắt trước họp cho ${title}`,
    recordNow: 'Ghi ngay',
    recordNowA11y: (title) => `Ghi âm ngay cuộc họp ${title}`,
    openMeeting: 'Mở cuộc họp',
    openMeetingA11y: (title) => `Mở cuộc họp ${title}`,
    joinButton: 'Tham gia',
    joinA11y: (title) => `Tham gia cuộc họp ${title}`,
    joinError: 'Không thể mở đường dẫn cuộc họp.',
    showMoreTodayMeetings: (extraCount) => `Xem thêm ${extraCount} cuộc họp hôm nay`,
    showLessTodayMeetings: 'Thu gọn lịch hôm nay',
    pendingUploadBadge: 'Đang chờ tải lên',
    filterMine: 'Của tôi',
    filterOverdue: 'Quá hạn',
    filterOverdueWithCount: (count) => (count > 0 ? `Quá hạn (${count})` : 'Quá hạn'),
    filterAll: 'Tất cả',
    overdueBadge: 'Quá hạn',
    doneBadge: 'Đã xong',
    unassignedBadge: 'Chưa tạo việc',
    hiddenTaskBadge: 'Việc bị ẩn',
    completeButton: 'Hoàn thành',
    completingButton: 'Đang hoàn thành...',
    completeA11y: (title) => `Đánh dấu hoàn thành việc ${title}`,
    reopenButton: 'Mở lại',
    reopeningButton: 'Đang mở lại...',
    reopenA11y: (title) => `Mở lại việc ${title}`,
    createTaskButton: 'Tạo việc',
    creatingTaskButton: 'Đang tạo việc...',
    createTaskA11y: (title) => `Tạo công việc cho mục ${title}`,
    openSourceMeetingA11y: (title) => `Mở chi tiết cuộc họp ${title}`,
    viewAllActionsButton: 'Xem tất cả việc',
    completedFeedback: 'Đã đánh dấu hoàn thành.',
    reopenedFeedback: 'Đã mở lại công việc.',
    createdTaskFeedback: 'Đã tạo công việc từ biên bản họp.',
    taskNotFoundError: 'Không tìm thấy công việc liên kết để cập nhật.',
    taskHiddenError: 'Bạn không có quyền truy cập công việc liên kết này.',
    updateFailedError: 'Không thể cập nhật trạng thái công việc. Hãy thử lại.',
    moreTodayMeetingsHint: (extraCount) => `Còn ${extraCount} cuộc họp khác hôm nay.`,
    moreEventsTruncatedNotice: 'Hôm nay còn thêm cuộc họp khác vượt giới hạn hiển thị nhanh.',
    emptyActionsAll: 'Chưa có việc sau họp nào đang mở.',
    emptyActionsMine: 'Bạn không có việc sau họp nào đang mở.',
    emptyActionsMineMore: 'Danh sách việc có nhiều mục hơn bản xem nhanh. Chọn "Xem tất cả việc" để lọc theo Của tôi.',
    loadingActionsMine: 'Đang tải danh sách việc của bạn...',
    emptyActionsOverdue: 'Không có việc sau họp nào quá hạn.',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
    duePrefix: (dateLabel) => `Hạn: ${dateLabel}`,
  },
  en: {
    cardHeading: 'Today Meetings & Action Checklist',
    todaySectionTitle: 'Today meetings',
    actionsSectionTitle: 'Post-meeting checklist',
    offlineBadge: 'Offline mode (read only)',
    offlineOpenActionsBanner: 'Offline (showing saved data)',
    offlineMutationHint: 'Updates are unavailable while offline.',
    viewerMutationHint: 'Viewer access cannot update tasks.',
    statusLabels: {
      in_progress: 'In progress',
      starting_soon: 'Starting soon',
      upcoming: 'Today',
      ended: 'Ended',
    },
    carryoverPill: (overdueCount, openItemsCount, decisionsCount) => {
      if (overdueCount > 0 && openItemsCount > 0) {
        return `${overdueCount} overdue · ${openItemsCount} open from prior meeting`;
      }
      if (overdueCount > 0) {
        return `${overdueCount} overdue from prior meeting`;
      }
      if (openItemsCount > 0) {
        return `${openItemsCount} open from prior meeting`;
      }
      if (decisionsCount > 0) {
        return `${decisionsCount} decision${decisionsCount === 1 ? '' : 's'} from prior meeting`;
      }
      return null;
    },
    viewBrief: 'View brief',
    viewBriefA11y: (title) => `View pre-meeting brief for ${title}`,
    recordNow: 'Record now',
    recordNowA11y: (title) => `Record meeting ${title} now`,
    openMeeting: 'Open meeting',
    openMeetingA11y: (title) => `Open meeting ${title}`,
    joinButton: 'Join',
    joinA11y: (title) => `Join meeting ${title}`,
    joinError: 'Could not open the meeting link.',
    showMoreTodayMeetings: (extraCount) =>
      `Show ${extraCount} more meeting${extraCount === 1 ? '' : 's'} today`,
    showLessTodayMeetings: 'Show fewer meetings',
    pendingUploadBadge: 'Pending upload',
    filterMine: 'Mine',
    filterOverdue: 'Overdue',
    filterOverdueWithCount: (count) => (count > 0 ? `Overdue (${count})` : 'Overdue'),
    filterAll: 'All',
    overdueBadge: 'Overdue',
    doneBadge: 'Done',
    unassignedBadge: 'Not created',
    hiddenTaskBadge: 'Task hidden',
    completeButton: 'Complete',
    completingButton: 'Completing...',
    completeA11y: (title) => `Mark action item ${title} complete`,
    reopenButton: 'Reopen',
    reopeningButton: 'Reopening...',
    reopenA11y: (title) => `Reopen action item ${title}`,
    createTaskButton: 'Create task',
    creatingTaskButton: 'Creating task...',
    createTaskA11y: (title) => `Create task for action item ${title}`,
    openSourceMeetingA11y: (title) => `Open meeting detail for ${title}`,
    viewAllActionsButton: 'View all actions',
    completedFeedback: 'Marked as complete.',
    reopenedFeedback: 'Reopened task.',
    createdTaskFeedback: 'Created task from meeting minutes.',
    taskNotFoundError: 'Could not find the linked task to update.',
    taskHiddenError: 'You do not have access to this linked task.',
    updateFailedError: 'Could not update task status. Please try again.',
    moreTodayMeetingsHint: (extraCount) =>
      `${extraCount} more meeting${extraCount === 1 ? '' : 's'} scheduled today.`,
    moreEventsTruncatedNotice: 'More meetings are scheduled today beyond this preview limit.',
    emptyActionsAll: 'No open post-meeting action items.',
    emptyActionsMine: 'No open post-meeting action items assigned to you.',
    emptyActionsMineMore: 'More action items exist beyond this preview. Tap "View all actions" to filter Mine.',
    loadingActionsMine: 'Loading your action items...',
    emptyActionsOverdue: 'No overdue post-meeting action items.',
    untitledMeeting: 'Untitled meeting',
    duePrefix: (dateLabel) => `Due: ${dateLabel}`,
  },
};

export function getTodayChecklistCopy(locale: Locale): TodayChecklistCopy {
  return locale === 'en' ? TODAY_CHECKLIST_COPY.en : TODAY_CHECKLIST_COPY.vi;
}

function truncateHermesSafe(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen <= 3 ? maxLen : maxLen - 3;
  while (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code < 0xd800 || code > 0xdbff) break;
    end -= 1;
  }
  return maxLen <= 3 ? text.slice(0, end) : `${text.slice(0, end)}...`;
}

function parseIsoMs(raw: unknown): number {
  if (typeof raw !== 'string') return Number.NaN;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return Number.NaN;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function isValidIsoYmd(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const m = ISO_YMD_RE.exec(raw.trim());
  if (!m?.[1] || !m[2] || !m[3]) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() + 1 === month &&
    probe.getUTCDate() === day
  );
}

function extractSeriesItemDueDay(item: SeriesOpenItem): string | null {
  const rawDue = item.due;
  if (typeof rawDue === 'string' && rawDue.trim().length > 0) {
    const trimmed = rawDue.trim();
    if (isValidIsoYmd(trimmed)) return trimmed;
    const ms = parseIsoMs(trimmed);
    if (Number.isFinite(ms)) {
      const vnDay = vietnamDayOfMs(ms);
      if (isValidIsoYmd(vnDay)) return vnDay;
    }
  }
  if (isValidIsoYmd(item.whenDate)) {
    return item.whenDate.trim();
  }
  return null;
}

function isSeriesItemOverdue(item: SeriesOpenItem, todayDay: string): boolean {
  if (item.taskHidden === true) return false;
  const dueDay = extractSeriesItemDueDay(item);
  if (!dueDay) return false;
  return dueDay < todayDay;
}

/**
 * Pure carryover summary builder for one today meeting from its deterministic pre-meeting brief.
 * Counts overdue items, open items (excluding hidden tasks), decisions, and picks top 2 preview lines.
 */
export function buildTodayMeetingCarryoverSummary(
  item: Pick<MeetingsTodayItem, 'brief'>,
  options?: { todayDay?: string; nowMs?: number },
): TodayMeetingCarryoverSummary {
  const brief = item?.brief;
  if (!brief || typeof brief !== 'object') {
    return {
      overdueCount: 0,
      openItemsCount: 0,
      decisionsCount: 0,
      previewLines: [],
      hasCarryover: false,
    };
  }
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const todayDay =
    options?.todayDay && isValidIsoYmd(options.todayDay)
      ? options.todayDay.trim()
      : vietnamDayOfMs(nowMs);

  let overdueCount = 0;
  let openItemsCount = 0;
  const overdueTitles: string[] = [];
  const otherItemTitles: string[] = [];

  if (Array.isArray(brief.items)) {
    for (const openItem of brief.items) {
      if (!openItem || typeof openItem !== 'object') continue;
      if (openItem.taskHidden === true) continue;
      openItemsCount += 1;
      const overdue = isSeriesItemOverdue(openItem, todayDay);
      if (overdue) overdueCount += 1;
      const cleanTitle = truncateHermesSafe(
        sanitizeHermesDisplayLine(openItem.title),
        MAX_PREVIEW_LEN,
      );
      if (cleanTitle.length > 0) {
        if (overdue) {
          overdueTitles.push(cleanTitle);
        } else {
          otherItemTitles.push(cleanTitle);
        }
      }
    }
  }

  const cleanDecisions: string[] = [];
  if (Array.isArray(brief.decisions)) {
    for (const rawDecision of brief.decisions) {
      const clean = truncateHermesSafe(
        sanitizeHermesDisplayLine(rawDecision),
        MAX_PREVIEW_LEN,
      );
      if (clean.length > 0) {
        cleanDecisions.push(clean);
      }
    }
  }

  const previewLines: string[] = [];
  const seenPreview = new Set<string>();
  const pushUnique = (line: string) => {
    if (previewLines.length >= TODAY_CHECKLIST_CARRYOVER_LINES_MAX) return;
    const key = line.toLowerCase();
    if (seenPreview.has(key)) return;
    seenPreview.add(key);
    previewLines.push(line);
  };

  for (const title of overdueTitles) pushUnique(title);
  for (const title of otherItemTitles) pushUnique(title);
  for (const decision of cleanDecisions) pushUnique(decision);

  const decisionsCount = cleanDecisions.length;
  return {
    overdueCount,
    openItemsCount,
    decisionsCount,
    previewLines,
    hasCarryover: overdueCount > 0 || openItemsCount > 0 || decisionsCount > 0,
  };
}

function resolveMeetingStatus(
  startsAt: string,
  endsAt: string,
  nowMs: number,
): TodayChecklistMeetingStatus {
  const startMs = parseIsoMs(startsAt);
  const endMs = parseIsoMs(endsAt);
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
    if (nowMs >= startMs && nowMs < endMs) return 'in_progress';
    if (nowMs >= startMs - STARTING_SOON_WINDOW_MS && nowMs < startMs) return 'starting_soon';
    if (nowMs >= endMs) return 'ended';
    return 'upcoming';
  }
  if (Number.isFinite(endMs) && endMs <= nowMs) return 'ended';
  return 'upcoming';
}

function rankMeetingStatus(status: TodayChecklistMeetingStatus): number {
  if (status === 'in_progress') return 0;
  if (status === 'starting_soon') return 1;
  if (status === 'upcoming') return 2;
  return 3;
}

function normalizePendingSet(ids: ReadonlySet<string> | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  if (!ids) return out;
  for (const id of ids) {
    const clean = sanitizeHermesDisplayLine(id).toLowerCase();
    if (clean.length > 0) out.add(clean);
  }
  return out;
}

function isEventOnVietnamDay(startsAt: string, endsAt: string, todayDay: string): boolean {
  const startMs = parseIsoMs(startsAt);
  const endMs = parseIsoMs(endsAt);
  if (!Number.isFinite(startMs)) return false;
  const startDay = vietnamDayOfMs(startMs);
  if (startDay === todayDay) return true;
  if (Number.isFinite(endMs) && endMs > startMs) {
    const endDay = vietnamDayOfMs(endMs - 1);
    if (endDay === todayDay) return true;
    return startDay < todayDay && endDay > todayDay;
  }
  return false;
}

/**
 * Builds up to `limit` (default 3) compact today meeting rows with carryover summaries,
 * live status badges, and 1-tap brief/record/open eligibility.
 */
export function buildTodayChecklistMeetings(input: {
  readonly today: MeetingsTodayFacts | null | undefined;
  readonly pendingAgendaIds?: ReadonlySet<string> | undefined;
  readonly isOffline: boolean;
  readonly isBlocked: boolean;
  readonly isRecordingActive: boolean;
  readonly role: OrgRole;
  readonly nowMs?: number | undefined;
  readonly limit?: number | null | undefined;
}): { rows: TodayChecklistMeetingRow[]; totalCount: number; extraCount: number } {
  if (input.isBlocked || !input.today?.enabled || !Array.isArray(input.today.items)) {
    return { rows: [], totalCount: 0, extraCount: 0 };
  }

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const todayDay = vietnamDayOfMs(nowMs);
  const pendingSet = normalizePendingSet(input.pendingAgendaIds);
  const maxRows =
    input.limit === null
      ? Number.POSITIVE_INFINITY
      : typeof input.limit === 'number' && Number.isInteger(input.limit) && input.limit > 0
        ? input.limit
        : TODAY_CHECKLIST_MEETINGS_MAX;

  const seen = new Set<string>();
  const built: Array<{ row: TodayChecklistMeetingRow; rank: number; startMs: number }> = [];

  for (const entry of input.today.items) {
    if (!entry || typeof entry !== 'object' || !entry.event || typeof entry.event !== 'object') {
      continue;
    }
    const cleanId = sanitizeHermesDisplayLine(entry.event.id);
    const idKey = cleanId.toLowerCase();
    if (idKey.length === 0 || seen.has(idKey)) continue;
    if (!isEventOnVietnamDay(entry.event.startsAt, entry.event.endsAt, todayDay)) continue;
    seen.add(idKey);

    const status = resolveMeetingStatus(entry.event.startsAt, entry.event.endsAt, nowMs);
    const recordedMeetingId = sanitizeHermesDisplayLine(entry.event.meetingId) || null;
    const joinUrl = safeAgendaJoinUrl(entry.event.joinUrl);
    const canJoinMeeting = !input.isOffline && !input.isBlocked && joinUrl !== null;
    const isPendingUpload = pendingSet.has(idKey);
    const cleanTitle = truncateHermesSafe(
      sanitizeHermesDisplayLine(entry.event.title),
      MAX_TITLE_LEN,
    );
    const timeRange = sanitizeHermesDisplayLine(
      formatTodayEventTimeRange(entry.event.startsAt, entry.event.endsAt),
    );
    const canRecordNow =
      !input.isOffline &&
      !input.isBlocked &&
      input.role !== 'viewer' &&
      !input.isRecordingActive &&
      recordedMeetingId === null &&
      !isPendingUpload;
    const canOpenBrief = !input.isBlocked && !input.isOffline;
    const carryover = buildTodayMeetingCarryoverSummary(entry, { todayDay, nowMs });

    built.push({
      row: {
        agendaId: cleanId,
        event: entry.event,
        title: cleanTitle,
        startsAt: entry.event.startsAt,
        endsAt: entry.event.endsAt,
        timeRange,
        status,
        recordedMeetingId,
        joinUrl,
        canJoinMeeting,
        isPendingUpload,
        canRecordNow,
        canOpenBrief,
        carryover,
      },
      rank: rankMeetingStatus(status),
      startMs: parseIsoMs(entry.event.startsAt),
    });
  }

  built.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const aMs = Number.isFinite(a.startMs) ? a.startMs : Number.POSITIVE_INFINITY;
    const bMs = Number.isFinite(b.startMs) ? b.startMs : Number.POSITIVE_INFINITY;
    if (aMs !== bMs) return aMs - bMs;
    return a.row.agendaId.localeCompare(b.row.agendaId);
  });

  const totalCount = built.length;
  const sliced =
    Number.isFinite(maxRows)
      ? built.slice(0, maxRows).map((entry) => entry.row)
      : built.map((entry) => entry.row);
  return {
    rows: sliced,
    totalCount,
    extraCount: Math.max(0, totalCount - sliced.length),
  };
}

export type RetainedCompletedRowsMap = Readonly<
  Record<string, OpenActionItemRow & { taskId?: string | null }>
>;

/**
 * Merges server open action rows with locally retained rows so users can 1-tap Reopen
 * (and keep seeing the row during "Reopening..." until the refetch restores it from server).
 */
export function mergeRetainedCompletedRows(
  serverRows: readonly OpenActionItemRow[],
  retainedMap?: RetainedCompletedRowsMap | null,
  _optimisticMap?: OptimisticTaskStatusMap | null,
): OpenActionItemRow[] {
  const out: OpenActionItemRow[] = [];
  const seen = new Set<string>();
  for (const row of serverRows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || row.id.trim() === '') {
      continue;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  if (!retainedMap) return out;
  for (const id of Object.keys(retainedMap)) {
    if (seen.has(id)) continue;
    if (!Object.hasOwn(retainedMap, id)) continue;
    const retained = retainedMap[id];
    if (!retained || typeof retained !== 'object') continue;
    seen.add(id);
    out.push(retained);
  }
  return out;
}

/**
 * Reconciles optimistic status and retained rows against a fresh server fetch:
 * - When a locally completed row disappears from openList, marks its ID as confirmed-dropped.
 * - When a confirmed-dropped row reappears in a later openList fetch (e.g. reopened elsewhere),
 *   clears its stale local `done` flag and retained copy so server truth takes over immediately.
 * - When a locally reopened (`todo`) retained row reappears in openList, cleans up its retained copy
 *   and optimistic override cleanly.
 */
export function reconcileOptimisticCompletedAfterFetch(input: {
  optimisticMap: OptimisticTaskStatusMap;
  retainedMap: RetainedCompletedRowsMap;
  confirmedDroppedIds: ReadonlySet<string>;
  fetchedRows: readonly OpenActionItemRow[];
}): {
  optimisticMap: OptimisticTaskStatusMap;
  retainedMap: RetainedCompletedRowsMap;
  confirmedDroppedIds: ReadonlySet<string>;
  changed: boolean;
} {
  const trackedIds = new Set<string>([
    ...Object.keys(input.optimisticMap),
    ...Object.keys(input.retainedMap),
  ]);
  if (trackedIds.size === 0) {
    return {
      optimisticMap: input.optimisticMap,
      retainedMap: input.retainedMap,
      confirmedDroppedIds: input.confirmedDroppedIds,
      changed: false,
    };
  }

  const fetchedIds = new Set<string>();
  for (const row of input.fetchedRows) {
    if (row && typeof row.id === 'string' && row.id.trim() !== '') {
      fetchedIds.add(row.id);
    }
  }

  let nextOptimistic: Record<string, MobileActionTaskToggleStatus> | null = null;
  let nextRetained: Record<string, OpenActionItemRow & { taskId?: string | null }> | null = null;
  let nextDropped: Set<string> | null = null;

  for (const id of trackedIds) {
    const status = Object.hasOwn(input.optimisticMap, id) ? input.optimisticMap[id] : undefined;
    if (status === 'done') {
      if (!fetchedIds.has(id)) {
        if (!input.confirmedDroppedIds.has(id)) {
          nextDropped ??= new Set(input.confirmedDroppedIds);
          nextDropped.add(id);
        }
        continue;
      }
      if (input.confirmedDroppedIds.has(id)) {
        nextOptimistic ??= { ...input.optimisticMap };
        delete nextOptimistic[id];
        if (Object.hasOwn(input.retainedMap, id)) {
          nextRetained ??= { ...input.retainedMap };
          delete nextRetained[id];
        }
        nextDropped ??= new Set(input.confirmedDroppedIds);
        nextDropped.delete(id);
      }
      continue;
    }

    // Reopened (`todo`) returned by server, or orphan retained entry with no optimistic status: clean up.
    if (fetchedIds.has(id) || status === undefined) {
      if (Object.hasOwn(input.retainedMap, id)) {
        nextRetained ??= { ...input.retainedMap };
        delete nextRetained[id];
      }
      if (status === 'todo') {
        nextOptimistic ??= { ...input.optimisticMap };
        delete nextOptimistic[id];
      }
      if (input.confirmedDroppedIds.has(id)) {
        nextDropped ??= new Set(input.confirmedDroppedIds);
        nextDropped.delete(id);
      }
    }
  }

  const changed = nextOptimistic !== null || nextRetained !== null || nextDropped !== null;
  return {
    optimisticMap: nextOptimistic ?? input.optimisticMap,
    retainedMap: nextRetained ?? input.retainedMap,
    confirmedDroppedIds: nextDropped ?? input.confirmedDroppedIds,
    changed,
  };
}

/**
 * Computes the live overdue badge count for OpenActionsView without double-subtracting
 * completed rows that the server refetch has already excluded from `serverOverdueCount`.
 */
export function computeLiveOpenActionsOverdueCount(input: {
  serverOverdueCount: number;
  fetchedRows: readonly OpenActionItemRow[];
  dismissedIds?: Readonly<Record<string, boolean>> | null;
  optimisticMap?: OptimisticTaskStatusMap | null;
}): number {
  const baseOverdue =
    typeof input.serverOverdueCount === 'number' &&
    Number.isFinite(input.serverOverdueCount) &&
    input.serverOverdueCount > 0
      ? Math.floor(input.serverOverdueCount)
      : 0;
  let completedOverdueDelta = 0;
  for (const row of input.fetchedRows) {
    if (input.dismissedIds && Object.hasOwn(input.dismissedIds, row.id) && input.dismissedIds[row.id]) {
      continue;
    }
    if (row.overdue && isActionRowOptimisticallyDone(row, input.optimisticMap)) {
      completedOverdueDelta += 1;
    }
  }
  return Math.max(0, baseOverdue - completedOverdueDelta);
}

/**
 * Resolves the Mine-scoped preview rows for TodayActionChecklistCard.
 * Only uses the dedicated Mine query while `hasMore` is true; as soon as the main list fits
 * in one page (`hasMore === false`), returns null so the card filters the fresh complete list.
 */
export function resolveChecklistMinePreviewRows(input: {
  hasMore: boolean;
  mineFetchedRows: readonly OpenActionItemRow[] | null | undefined;
  retainedCompleted?: RetainedCompletedRowsMap | null;
  optimisticStatus?: OptimisticTaskStatusMap | null;
  userId: string | null;
}): OpenActionItemRow[] | null {
  if (!input.hasMore || !input.mineFetchedRows) {
    return null;
  }
  const retainedMine: Record<string, OpenActionItemRow & { taskId?: string | null }> = {};
  if (input.retainedCompleted) {
    for (const id of Object.keys(input.retainedCompleted)) {
      if (!Object.hasOwn(input.retainedCompleted, id)) continue;
      const item = input.retainedCompleted[id];
      if (item && isActionRowMine(item, input.userId)) {
        retainedMine[id] = item;
      }
    }
  }
  return mergeRetainedCompletedRows(input.mineFetchedRows, retainedMine, input.optimisticStatus);
}

/** Extracts an optional UUID `taskId` from an OpenActionItemRow (forward-compatible with 4J-2). */
export function extractRowTaskId(
  row: Pick<OpenActionItemRow, 'id'> & { taskId?: string | null },
  acceptedEntry?: AcceptedTaskRecord | boolean | null,
): string | null {
  const direct = (row as { taskId?: unknown }).taskId;
  if (typeof direct === 'string' && isValidUuid(direct.trim())) {
    return direct.trim();
  }
  if (acceptedEntry && typeof acceptedEntry === 'object') {
    const localTaskId = acceptedEntry.taskId;
    if (typeof localTaskId === 'string' && isValidUuid(localTaskId.trim())) {
      return localTaskId.trim();
    }
  }
  return null;
}

/** Returns true if the given action row is currently marked completed in the optimistic map. */
export function isActionRowOptimisticallyDone(
  row: Pick<OpenActionItemRow, 'id'>,
  optimisticMap?: OptimisticTaskStatusMap | null,
): boolean {
  if (!optimisticMap || !Object.hasOwn(optimisticMap, row.id)) {
    return false;
  }
  return optimisticMap[row.id] === 'done';
}

/** Pure immutable update helper for optimistic Complete / Reopen state transitions. */
export function nextOptimisticTaskStatusMap(
  prev: OptimisticTaskStatusMap,
  itemId: string,
  nextStatus: MobileActionTaskToggleStatus,
): Record<string, MobileActionTaskToggleStatus> {
  return {
    ...prev,
    [itemId]: nextStatus,
  };
}

/** Pure rollback helper to restore previous optimistic state on mutation failure. */
export function revertOptimisticTaskStatusMap(
  prev: OptimisticTaskStatusMap,
  itemId: string,
  previousStatus: MobileActionTaskToggleStatus | undefined,
): Record<string, MobileActionTaskToggleStatus> {
  const next: Record<string, MobileActionTaskToggleStatus> = { ...prev };
  if (previousStatus === undefined) {
    delete next[itemId];
  } else {
    next[itemId] = previousStatus;
  }
  return next;
}

/** Returns true when an action row belongs to the specified userId (case-insensitive UUID match). */
export function isActionRowMine(
  row: Pick<OpenActionItemRow, 'whoUserId'>,
  userId: string | null | undefined,
): boolean {
  if (typeof userId !== 'string' || typeof row.whoUserId !== 'string') return false;
  const cleanUser = userId.trim().toLowerCase();
  const cleanWho = row.whoUserId.trim().toLowerCase();
  return cleanUser.length > 0 && cleanWho.length > 0 && cleanUser === cleanWho;
}

/**
 * Merges raw open action rows with local optimistic complete/reopen status, local accept state,
 * and local dismissals into normalized checklist items.
 */
export function applyOptimisticTaskStatus(
  rows: readonly OpenActionItemRow[],
  options?: {
    optimisticMap?: OptimisticTaskStatusMap | null;
    acceptedMap?: Readonly<Record<string, AcceptedTaskRecord | boolean>> | null;
    dismissedMap?: Readonly<Record<string, boolean>> | null;
  },
): TodayChecklistActionRow[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const optimisticMap = options?.optimisticMap ?? null;
  const acceptedMap = options?.acceptedMap ?? null;
  const dismissedMap = options?.dismissedMap ?? null;
  const seen = new Set<string>();
  const out: TodayChecklistActionRow[] = [];

  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || row.id.trim() === '') {
      continue;
    }
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (dismissedMap && Object.hasOwn(dismissedMap, row.id) && dismissedMap[row.id] === true) {
      continue;
    }

    const acceptedEntry =
      acceptedMap && Object.hasOwn(acceptedMap, row.id) ? acceptedMap[row.id] : undefined;
    const isAccepted = row.assigned === true || Boolean(acceptedEntry);
    const isCompleted = isAccepted && isActionRowOptimisticallyDone(row, optimisticMap);
    const effectiveOverdue = !isCompleted && row.overdue === true;
    const resolvedTaskId = extractRowTaskId(row, acceptedEntry);
    const mergedRow: OpenActionItemRow = isAccepted && !row.assigned
      ? {
          ...row,
          assigned: true,
          taskStatus: row.taskStatus ?? 'todo',
        }
      : row;

    const hasSingleValidSeat =
      Array.isArray(mergedRow.positions) &&
      mergedRow.positions.length === 1 &&
      typeof mergedRow.positions[0]?.id === 'string' &&
      isValidUuid(mergedRow.positions[0].id);

    out.push({
      row: mergedRow,
      isAccepted,
      isCompleted,
      effectiveOverdue,
      resolvedTaskId,
      canToggleComplete: isAccepted && mergedRow.taskHidden !== true,
      canAcceptClean: !isAccepted && mergedRow.clean === true && hasSingleValidSeat,
    });
  }

  return out;
}

/** Computes live badge counts across the checklist (completed items decrement open/overdue counters). */
export function countTodayChecklistBadges(
  items: readonly TodayChecklistActionRow[],
  userId: string | null | undefined,
): TodayChecklistFilterCounts {
  let all = 0;
  let mine = 0;
  let overdue = 0;
  let completed = 0;

  for (const item of items) {
    if (item.isCompleted) {
      completed += 1;
      continue;
    }
    all += 1;
    if (isActionRowMine(item.row, userId)) {
      mine += 1;
    }
    if (item.effectiveOverdue) {
      overdue += 1;
    }
  }

  return { all, mine, overdue, completed };
}

function compareChecklistActionRows(a: TodayChecklistActionRow, b: TodayChecklistActionRow): number {
  // Open rows before optimistically completed rows; overdue first; earliest due date first.
  if (a.isCompleted !== b.isCompleted) return a.isCompleted ? 1 : -1;
  if (a.effectiveOverdue !== b.effectiveOverdue) return a.effectiveOverdue ? -1 : 1;
  const aDue = isValidIsoYmd(a.row.whenDate) ? a.row.whenDate : '9999-12-31';
  const bDue = isValidIsoYmd(b.row.whenDate) ? b.row.whenDate : '9999-12-31';
  if (aDue !== bDue) return aDue.localeCompare(bDue);
  return a.row.id.localeCompare(b.row.id);
}

/**
 * Applies quick filter (`mine | overdue | all`) and deterministic priority ordering.
 * Applies `limit` to open rows only and appends locally completed rows so tapping Complete
 * when >= `limit` open rows exist never hides the "Completing...", "Done", or "Reopen" controls.
 */
export function filterTodayChecklistRows(
  items: readonly TodayChecklistActionRow[],
  filter: TodayChecklistQuickFilter,
  userId: string | null | undefined,
  limit?: number,
): TodayChecklistActionRow[] {
  const openFiltered: TodayChecklistActionRow[] = [];
  const completedFiltered: TodayChecklistActionRow[] = [];

  for (const item of items) {
    const matches =
      filter === 'mine'
        ? isActionRowMine(item.row, userId)
        : filter === 'overdue'
          ? item.effectiveOverdue || (item.isCompleted && item.row.overdue === true)
          : true;
    if (!matches) continue;
    if (item.isCompleted) {
      completedFiltered.push(item);
    } else {
      openFiltered.push(item);
    }
  }

  openFiltered.sort(compareChecklistActionRows);
  completedFiltered.sort(compareChecklistActionRows);

  if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 0) {
    return [...openFiltered.slice(0, limit), ...completedFiltered];
  }
  return [...openFiltered, ...completedFiltered];
}

/** Formats an action item due date safely on Hermes for display in checklist rows. */
export function formatChecklistDueLabel(
  row: Pick<OpenActionItemRow, 'whenDate' | 'when'>,
  locale: Locale,
): string {
  if (isValidIsoYmd(row.whenDate)) {
    const formatted = sanitizeHermesDisplayLine(formatIsoDayForLocale(row.whenDate, locale));
    if (formatted.length > 0) return formatted;
  }
  return sanitizeHermesDisplayLine(row.when);
}
