// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers, urgency classification (Vietnam timezone), filter option builders, Projects & CRM
// dispatch payload builders, and bilingual copy for the Post-Meeting Action Inbox (#12887).
// 100% deterministic with AI off; zero side effects, zero network calls.
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  vietnamToday,
  type CrmActivityCreate,
  type OpenActionItemRow,
} from '@ludy/kernel-contract';
import { taskDueFromDay } from './agents.ts';

export const ACTION_URGENCY_BUCKETS = ['all', 'overdue', 'today', 'this_week'] as const;
export type ActionUrgencyBucket = (typeof ACTION_URGENCY_BUCKETS)[number];

export type ActionUrgencyClassification = 'overdue' | 'today' | 'this_week' | 'later' | 'none';

export type ActionInboxLocale = 'vi' | 'en';

export type CrmFollowUpKind = 'call' | 'note';

export const ACTION_INBOX_PROJECTS_LOOKUP_MAX = 100;
export const VIETNAM_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ActionInboxMemberLike {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface ActionUrgencyCounts {
  all: number;
  overdue: number;
  today: number;
  this_week: number;
}

export interface ActionInboxOption {
  id: string;
  label: string;
  count: number;
}

export interface ActionInboxFilterCriteria {
  urgency?: ActionUrgencyBucket | undefined;
  assigneeUserId?: string | undefined;
  meetingId?: string | undefined;
}

export interface ProjectAddTaskPayload {
  projectId: string;
  taskId: string;
  idempotencyKey: string;
}

export interface CrmFollowUpDefaults {
  partyId: string;
  partyName: string;
  dealId: string | null;
  dealName: string | null;
  kind: CrmFollowUpKind;
  title: string;
  summary: string;
  nextStepText: string;
  nextStepDueOn: string;
  createNextStepTask: boolean;
}

export interface CrmFollowUpBuildInput {
  partyId: string;
  dealId?: string | null | undefined;
  kind: CrmFollowUpKind;
  title: string;
  summary?: string | undefined;
  nextStepText?: string | undefined;
  nextStepDueOn?: string | null | undefined;
  createNextStepTask: boolean;
}

export interface TaskQuickUpdateBuildInput {
  taskId: string;
  dueOn?: string | null | undefined;
  includeDue: boolean;
  assigneePositionId?: string | null | undefined;
  includeAssignee: boolean;
  timeZone?: string | undefined;
  idempotencyKey: string;
}

export interface TaskQuickUpdatePayload {
  id: string;
  due?: string | null | undefined;
  assigneePositionId?: string | null | undefined;
  idempotencyKey: string;
}

export function normalizeUuid(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

export function isValidIsoCalendarDay(raw: string | null | undefined): raw is string {
  if (typeof raw !== 'string') return false;
  const match = ISO_DAY_RE.exec(raw.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const time = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(time)) return false;
  const probe = new Date(time);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function normalizeIsoCalendarDay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return isValidIsoCalendarDay(trimmed) ? trimmed : null;
}

function scrubInlineText(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(/\p{Cs}/gu, '')
    .replace(/\r\n?|\n|\u0085|\u2028|\u2029|\t/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return '';
  if (maxChars !== undefined && maxChars > 0) {
    return Array.from(cleaned).slice(0, maxChars).join('').trim();
  }
  return cleaned;
}

function scrubMultilineText(raw: string | null | undefined, maxChars?: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(/\p{Cs}/gu, '')
    .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/(?!\n)[\p{Cc}\p{Cf}]/gu, '')
    .normalize('NFC')
    .trim();
  if (cleaned === '') return '';
  if (maxChars !== undefined && maxChars > 0) {
    return Array.from(cleaned).slice(0, maxChars).join('').trim();
  }
  return cleaned;
}

/** Shifts a validated ISO calendar day (`YYYY-MM-DD`) by `deltaDays` in UTC calendar arithmetic. */
export function addIsoCalendarDays(isoDay: string, deltaDays: number): string {
  const valid = normalizeIsoCalendarDay(isoDay);
  if (valid === null) return isoDay;
  const match = ISO_DAY_RE.exec(valid)!;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + deltaDays);
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Returns today's calendar day (`YYYY-MM-DD`) in Vietnam timezone (`Asia/Ho_Chi_Minh`). */
export function vnTodayDay(now?: Date): string {
  return vietnamToday(now);
}

/**
 * Classifies an action item's urgency against a Vietnam calendar day (`todayIso`):
 * - `overdue`: flagged overdue or valid `whenDate < today`
 * - `today`: not overdue and valid `whenDate === today`
 * - `this_week`: not overdue and valid `today < whenDate <= today + 6 days`
 * - `later`: valid `whenDate > today + 6 days`
 * - `none`: undated or invalid date
 */
export function classifyActionUrgency(
  row: Pick<OpenActionItemRow, 'whenDate' | 'overdue'>,
  todayIso: string = vnTodayDay(),
): ActionUrgencyClassification {
  const today = normalizeIsoCalendarDay(todayIso) ?? vnTodayDay();
  const due = normalizeIsoCalendarDay(row.whenDate);
  if (row.overdue === true || (due !== null && due < today)) {
    return 'overdue';
  }
  if (due === null) return 'none';
  if (due === today) return 'today';
  const weekEnd = addIsoCalendarDays(today, 6);
  if (due <= weekEnd) return 'this_week';
  return 'later';
}

/**
 * Whether an action row matches a selected urgency filter pill in Vietnam timezone.
 * Note: `this_week` includes items due today or within the next 6 days (matching `meeting-open-focus.ts`).
 */
export function matchesActionUrgencyBucket(
  row: Pick<OpenActionItemRow, 'whenDate' | 'overdue'>,
  bucket: ActionUrgencyBucket,
  todayIso: string = vnTodayDay(),
): boolean {
  if (bucket === 'all') return true;
  const classification = classifyActionUrgency(row, todayIso);
  if (bucket === 'overdue') return classification === 'overdue';
  if (bucket === 'today') return classification === 'today';
  return classification === 'today' || classification === 'this_week';
}

/** Counts loaded rows per urgency quick-filter bucket in Vietnam timezone. */
export function countActionUrgencyBuckets(
  rows: readonly Pick<OpenActionItemRow, 'whenDate' | 'overdue'>[],
  todayIso: string = vnTodayDay(),
): ActionUrgencyCounts {
  const today = normalizeIsoCalendarDay(todayIso) ?? vnTodayDay();
  let overdue = 0;
  let todayCount = 0;
  let thisWeek = 0;
  for (const row of rows) {
    const cls = classifyActionUrgency(row, today);
    if (cls === 'overdue') {
      overdue += 1;
    } else if (cls === 'today') {
      todayCount += 1;
      thisWeek += 1;
    } else if (cls === 'this_week') {
      thisWeek += 1;
    }
  }
  return {
    all: rows.length,
    overdue,
    today: todayCount,
    this_week: thisWeek,
  };
}

/** Builds deduplicated member assignee filter options from loaded rows, resolved against org members. */
export function buildAssigneeFilterOptions(
  rows: readonly Pick<OpenActionItemRow, 'whoUserId' | 'who' | 'assigneeSeat'>[],
  members: readonly ActionInboxMemberLike[],
): ActionInboxOption[] {
  const memberMap = new Map<string, string>();
  for (const m of members) {
    const id = normalizeUuid(m.userId);
    if (id === '') continue;
    const label = scrubInlineText(m.displayName) || scrubInlineText(m.email);
    if (label !== '') memberMap.set(id, label);
  }

  const counts = new Map<string, { label: string; count: number }>();
  for (const row of rows) {
    const id = normalizeUuid(row.whoUserId);
    if (id === '') continue;
    const existing = counts.get(id);
    if (existing) {
      existing.count += 1;
      continue;
    }
    const label =
      memberMap.get(id) ||
      scrubInlineText(row.who) ||
      scrubInlineText(row.assigneeSeat) ||
      id.slice(0, 8);
    counts.set(id, { label, count: 1 });
  }

  return [...counts.entries()]
    .map(([id, meta]) => ({ id, label: meta.label, count: meta.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'vi'));
}

/** Builds deduplicated meeting filter options from loaded rows, preserving newest-held order. */
export function buildMeetingFilterOptions(
  rows: readonly Pick<OpenActionItemRow, 'meetingId' | 'meetingTitle' | 'heldAt'>[],
): ActionInboxOption[] {
  const byMeeting = new Map<string, { label: string; count: number; heldAt: string }>();
  for (const row of rows) {
    const id = normalizeUuid(row.meetingId);
    if (id === '') continue;
    const existing = byMeeting.get(id);
    if (existing) {
      existing.count += 1;
      if (existing.label === '' && row.meetingTitle.trim() !== '') {
        existing.label = scrubInlineText(row.meetingTitle);
      }
      continue;
    }
    byMeeting.set(id, {
      label: scrubInlineText(row.meetingTitle) || id.slice(0, 8),
      count: 1,
      heldAt: row.heldAt,
    });
  }

  return [...byMeeting.entries()]
    .map(([id, meta]) => ({ id, label: meta.label, count: meta.count, heldAt: meta.heldAt }))
    .sort((a, b) => b.heldAt.localeCompare(a.heldAt) || a.label.localeCompare(b.label, 'vi'))
    .map(({ id, label, count }) => ({ id, label, count }));
}

/** Filters loaded open action rows by urgency bucket, specific assignee userId, and specific meetingId. */
export function filterInboxActionRows<
  T extends Pick<OpenActionItemRow, 'whenDate' | 'overdue' | 'whoUserId' | 'meetingId'>,
>(
  rows: readonly T[],
  criteria: ActionInboxFilterCriteria,
  todayIso: string = vnTodayDay(),
): T[] {
  const urgency = criteria.urgency ?? 'all';
  const assigneeId = normalizeUuid(criteria.assigneeUserId);
  const meetingId = normalizeUuid(criteria.meetingId);
  if (urgency === 'all' && assigneeId === '' && meetingId === '') {
    return [...rows];
  }
  const today = normalizeIsoCalendarDay(todayIso) ?? vnTodayDay();
  return rows.filter((row) => {
    if (urgency !== 'all' && !matchesActionUrgencyBucket(row, urgency, today)) {
      return false;
    }
    if (assigneeId !== '' && normalizeUuid(row.whoUserId) !== assigneeId) {
      return false;
    }
    if (meetingId !== '' && normalizeUuid(row.meetingId) !== meetingId) {
      return false;
    }
    return true;
  });
}

/** Extracts unique caller-readable accepted taskIds for a single batched `orpc.projects.taskProjects` read. */
export function extractVisibleAcceptedTaskIds(
  rows: readonly Pick<OpenActionItemRow, 'assigned' | 'taskHidden' | 'taskId'>[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    if (!row.assigned || row.taskHidden === true) continue;
    const taskId = normalizeUuid(row.taskId);
    if (taskId === '' || seen.has(taskId)) continue;
    seen.add(taskId);
    out.push(taskId);
    if (out.length >= ACTION_INBOX_PROJECTS_LOOKUP_MAX) break;
  }
  return out;
}

/** Returns the first linked project ID on an action row's meeting, or empty string when none. */
export function findDefaultLinkedProjectId(row: Pick<OpenActionItemRow, 'links'>): string {
  for (const link of row.links) {
    if (link.kind === 'project') {
      const id = normalizeUuid(link.id);
      if (id !== '') return id;
    }
  }
  return '';
}

/** Returns the first linked party and deal on an action row's meeting for CRM follow-up prefill. */
export function findDefaultLinkedCrmTargets(row: Pick<OpenActionItemRow, 'links'>): {
  partyId: string;
  partyName: string;
  dealId: string | null;
  dealName: string | null;
} {
  let partyId = '';
  let partyName = '';
  let dealId: string | null = null;
  let dealName: string | null = null;
  for (const link of row.links) {
    if (link.kind === 'party' && partyId === '') {
      const id = normalizeUuid(link.id);
      if (id !== '') {
        partyId = id;
        partyName = scrubInlineText(link.name);
      }
    } else if (link.kind === 'deal' && dealId === null) {
      const id = normalizeUuid(link.id);
      if (id !== '') {
        dealId = id;
        dealName = scrubInlineText(link.name);
      }
    }
  }
  return { partyId, partyName, dealId, dealName };
}

/** Builds a validated payload for `orpc.projects.addTask`, or `null` if any required UUID is missing/invalid. */
export function buildProjectAddTaskPayload(input: {
  projectId: string;
  taskId: string;
  idempotencyKey: string;
}): ProjectAddTaskPayload | null {
  const projectId = normalizeUuid(input.projectId);
  const taskId = normalizeUuid(input.taskId);
  const idempotencyKey = normalizeUuid(input.idempotencyKey);
  if (projectId === '' || taskId === '' || idempotencyKey === '') return null;
  return { projectId, taskId, idempotencyKey };
}

/** Builds the CRM follow-up activity summary from the meeting title and the user-confirmed title. */
export function buildCrmFollowUpSummary(
  meetingTitle: string,
  title: string,
  locale: ActionInboxLocale,
): string {
  const cleanTitle = scrubInlineText(title, CRM_ACTIVITY_TITLE_MAX);
  const cleanMeeting = scrubInlineText(meetingTitle, 200);
  const summaryPrefix = locale === 'en' ? 'From meeting' : 'Từ cuộc họp';
  return scrubMultilineText(
    cleanMeeting !== '' ? `${summaryPrefix}: ${cleanMeeting}\n${cleanTitle}` : cleanTitle,
    CRM_ACTIVITY_SUMMARY_MAX,
  );
}

/** Builds default pre-filled values for the CRM Follow-Up confirmation dialog. */
export function buildCrmFollowUpDefaults(
  row: Pick<OpenActionItemRow, 'title' | 'meetingTitle' | 'whenDate' | 'assigned' | 'links'>,
  locale: ActionInboxLocale,
): CrmFollowUpDefaults {
  const linked = findDefaultLinkedCrmTargets(row);
  const cleanTitle = scrubInlineText(row.title, CRM_ACTIVITY_TITLE_MAX);
  const nextStepText = scrubInlineText(row.title, CRM_ACTIVITY_NEXT_STEP_MAX);
  const summary = buildCrmFollowUpSummary(row.meetingTitle, cleanTitle, locale);
  return {
    partyId: linked.partyId,
    partyName: linked.partyName,
    dealId: linked.dealId,
    dealName: linked.dealName,
    kind: 'call',
    title: cleanTitle,
    summary,
    nextStepText,
    nextStepDueOn: normalizeIsoCalendarDay(row.whenDate) ?? '',
    // Already-accepted items already have a task, so default to false to prevent duplicate tasks.
    createNextStepTask: !row.assigned && nextStepText !== '',
  };
}

/**
 * Builds a validated payload matching `zCrmActivityCreate` for `orpc.crm.activities.create`,
 * or `null` when required `partyId` or `title` is invalid.
 */
export function buildCrmActivityCreatePayload(
  input: CrmFollowUpBuildInput,
): CrmActivityCreate | null {
  const partyId = normalizeUuid(input.partyId);
  const title = scrubInlineText(input.title, CRM_ACTIVITY_TITLE_MAX);
  if (partyId === '' || title === '') return null;
  const dealId = normalizeUuid(input.dealId);
  const kind: CrmFollowUpKind = input.kind === 'note' ? 'note' : 'call';
  const summary = scrubMultilineText(input.summary, CRM_ACTIVITY_SUMMARY_MAX);
  const nextStepText = scrubInlineText(input.nextStepText, CRM_ACTIVITY_NEXT_STEP_MAX);
  const nextStepDueOn = normalizeIsoCalendarDay(input.nextStepDueOn);
  const createNextStepTask = Boolean(input.createNextStepTask) && nextStepText !== '';

  return {
    partyId,
    ...(dealId !== '' ? { dealId } : {}),
    kind,
    outcome: 'follow_up_needed',
    title,
    summary,
    ...(nextStepText !== '' ? { nextStepText } : {}),
    ...(nextStepDueOn !== null ? { nextStepDueOn } : {}),
    createNextStepTask,
  };
}

/**
 * Builds a validated payload for `orpc.tasks.update`, converting a Vietnam calendar day (`YYYY-MM-DD`)
 * into an ISO UTC timestamp via `taskDueFromDay` (or `null` when explicitly clearing due date).
 */
export function buildTaskQuickUpdatePayload(
  input: TaskQuickUpdateBuildInput,
): TaskQuickUpdatePayload | null {
  const id = normalizeUuid(input.taskId);
  const idempotencyKey = normalizeUuid(input.idempotencyKey);
  if (id === '' || idempotencyKey === '') return null;
  if (!input.includeDue && !input.includeAssignee) return null;

  const payload: TaskQuickUpdatePayload = { id, idempotencyKey };
  if (input.includeDue) {
    const rawDue = typeof input.dueOn === 'string' ? input.dueOn.trim() : '';
    if (rawDue === '') {
      payload.due = null;
    } else {
      const validDay = normalizeIsoCalendarDay(rawDue);
      if (validDay === null) return null;
      const iso = taskDueFromDay(validDay, input.timeZone ?? VIETNAM_TIME_ZONE);
      if (iso === null) return null;
      payload.due = iso;
    }
  }
  if (input.includeAssignee) {
    if (input.assigneePositionId === null || input.assigneePositionId === '') {
      payload.assigneePositionId = null;
    } else {
      const seatId = normalizeUuid(input.assigneePositionId);
      if (seatId === '') return null;
      payload.assigneePositionId = seatId;
    }
  }
  return payload;
}

export interface ActionInboxCopy {
  readonly urgencyGroupLabel: string;
  readonly urgencyAll: string;
  readonly urgencyOverdue: string;
  readonly urgencyToday: string;
  readonly urgencyThisWeek: string;
  readonly assigneeLabel: string;
  readonly assigneeAll: string;
  readonly meetingLabel: string;
  readonly meetingAll: string;
  readonly completeButton: string;
  readonly reopenButton: string;
  readonly completedBadge: string;
  readonly undoButton: string;
  readonly completedBannerPrefix: string;
  readonly dismissBannerLabel: string;
  readonly completedToast: string;
  readonly reopenedToast: string;
  readonly undoneToast: string;
  readonly quickEditButton: string;
  readonly quickEditTitle: string;
  readonly quickEditDueLabel: string;
  readonly quickEditClearDue: string;
  readonly quickEditSeatLabel: string;
  readonly quickEditKeepSeat: string;
  readonly quickEditUnassignSeat: string;
  readonly quickEditSave: string;
  readonly quickEditCancel: string;
  readonly quickEditSavedToast: string;
  readonly projectLinkedPrefix: string;
  readonly projectLinkedFallback: string;
  readonly pushProjectButton: string;
  readonly pushProjectTitle: string;
  readonly pushProjectHintUnassigned: string;
  readonly pushProjectHintFlagged: string;
  readonly pushProjectTitleLabel: string;
  readonly pushProjectSelectLabel: string;
  readonly pushProjectPickPlaceholder: string;
  readonly pushProjectEmpty: string;
  readonly pushProjectSeatLabel: string;
  readonly pushProjectSeatPlaceholder: string;
  readonly pushProjectConfirm: string;
  readonly pushProjectCancel: string;
  readonly pushProjectSuccessToast: string;
  readonly pushCrmButton: string;
  readonly pushCrmSavedBadge: string;
  readonly pushCrmDialogTitle: string;
  readonly pushCrmDialogDescription: string;
  readonly pushCrmSearchLabel: string;
  readonly pushCrmSearchPlaceholder: string;
  readonly pushCrmPartyLabel: string;
  readonly pushCrmPartyPlaceholder: string;
  readonly pushCrmDealLinkedPrefix: string;
  readonly pushCrmKindLabel: string;
  readonly pushCrmKindCall: string;
  readonly pushCrmKindNote: string;
  readonly pushCrmOutcomeBadge: string;
  readonly pushCrmTitleLabel: string;
  readonly pushCrmNextStepLabel: string;
  readonly pushCrmDueLabel: string;
  readonly pushCrmCreateTaskLabel: string;
  readonly pushCrmAlreadyAssignedHint: string;
  readonly pushCrmConfirm: string;
  readonly pushCrmCancel: string;
  readonly pushCrmSuccessToast: string;
  readonly pushCrmPartyRequired: string;
  readonly pushCrmTitleRequired: string;
  readonly closeLabel: string;
}

const ACTION_INBOX_COPY: Record<ActionInboxLocale, ActionInboxCopy> = {
  vi: {
    urgencyGroupLabel: 'Lọc nhanh theo mức độ gấp',
    urgencyAll: 'Tất cả',
    urgencyOverdue: 'Quá hạn',
    urgencyToday: 'Hôm nay',
    urgencyThisWeek: 'Tuần này',
    assigneeLabel: 'Thành viên',
    assigneeAll: 'Tất cả thành viên',
    meetingLabel: 'Cuộc họp',
    meetingAll: 'Tất cả cuộc họp',
    completeButton: 'Hoàn thành',
    reopenButton: 'Mở lại',
    completedBadge: 'Đã hoàn thành',
    undoButton: 'Hoàn tác',
    completedBannerPrefix: 'Đã hoàn thành',
    dismissBannerLabel: 'Ẩn thông báo',
    completedToast: 'Đã đánh dấu công việc hoàn thành.',
    reopenedToast: 'Đã mở lại công việc.',
    undoneToast: 'Đã hoàn tác trạng thái công việc.',
    quickEditButton: 'Sửa hạn / người làm',
    quickEditTitle: 'Cập nhật nhanh công việc',
    quickEditDueLabel: 'Hạn hoàn thành',
    quickEditClearDue: 'Xóa hạn',
    quickEditSeatLabel: 'Vị trí phụ trách',
    quickEditKeepSeat: 'Giữ nguyên vị trí hiện tại',
    quickEditUnassignSeat: 'Chưa giao vị trí',
    quickEditSave: 'Lưu thay đổi',
    quickEditCancel: 'Hủy',
    quickEditSavedToast: 'Đã cập nhật hạn và người phụ trách.',
    projectLinkedPrefix: 'Đã gắn Dự án',
    projectLinkedFallback: 'Đã gắn Dự án',
    pushProjectButton: 'Đẩy sang Dự án',
    pushProjectTitle: 'Đẩy việc sang Dự án',
    pushProjectHintUnassigned: 'Mục này chưa tạo công việc. Xác nhận sẽ giao việc trước rồi gắn vào dự án.',
    pushProjectHintFlagged: 'Mục này có cảnh báo cần kiểm tra lại tiêu đề trước khi tạo việc và đẩy sang Dự án.',
    pushProjectTitleLabel: 'Tiêu đề công việc',
    pushProjectSelectLabel: 'Dự án đích',
    pushProjectPickPlaceholder: 'Chọn dự án...',
    pushProjectEmpty: 'Chưa có dự án đang hoạt động hoặc tạm dừng nào mà bạn có quyền ghi.',
    pushProjectSeatLabel: 'Vị trí nhận việc',
    pushProjectSeatPlaceholder: 'Chọn vị trí phụ trách...',
    pushProjectConfirm: 'Xác nhận đẩy sang Dự án',
    pushProjectCancel: 'Hủy',
    pushProjectSuccessToast: 'Đã đẩy công việc sang Dự án.',
    pushCrmButton: 'Theo dõi CRM',
    pushCrmSavedBadge: 'Đã lưu CRM',
    pushCrmDialogTitle: 'Lưu nhắc theo dõi vào CRM',
    pushCrmDialogDescription: 'Ghi nhận lịch sử tương tác với khách hàng và hẹn bước tiếp theo từ cuộc họp.',
    pushCrmSearchLabel: 'Tìm khách hàng',
    pushCrmSearchPlaceholder: 'Nhập tên hoặc số điện thoại khách hàng...',
    pushCrmPartyLabel: 'Khách hàng',
    pushCrmPartyPlaceholder: 'Chọn khách hàng...',
    pushCrmDealLinkedPrefix: 'Gắn cùng cơ hội',
    pushCrmKindLabel: 'Hình thức tương tác',
    pushCrmKindCall: 'Cuộc gọi',
    pushCrmKindNote: 'Ghi chú',
    pushCrmOutcomeBadge: 'Cần theo dõi tiếp',
    pushCrmTitleLabel: 'Tiêu đề hoạt động',
    pushCrmNextStepLabel: 'Bước tiếp theo',
    pushCrmDueLabel: 'Hạn bước tiếp theo',
    pushCrmCreateTaskLabel: 'Tạo thêm công việc nhắc bước tiếp theo',
    pushCrmAlreadyAssignedHint: 'Mục này đã có công việc nên mặc định không tạo trùng việc mới.',
    pushCrmConfirm: 'Xác nhận lưu CRM',
    pushCrmCancel: 'Hủy',
    pushCrmSuccessToast: 'Đã lưu hoạt động theo dõi vào CRM.',
    pushCrmPartyRequired: 'Vui lòng chọn khách hàng trước khi lưu vào CRM.',
    pushCrmTitleRequired: 'Vui lòng nhập tiêu đề hoạt động CRM.',
    closeLabel: 'Đóng',
  },
  en: {
    urgencyGroupLabel: 'Filter by urgency',
    urgencyAll: 'All',
    urgencyOverdue: 'Overdue',
    urgencyToday: 'Today',
    urgencyThisWeek: 'This week',
    assigneeLabel: 'Member',
    assigneeAll: 'All members',
    meetingLabel: 'Meeting',
    meetingAll: 'All meetings',
    completeButton: 'Complete',
    reopenButton: 'Reopen',
    completedBadge: 'Completed',
    undoButton: 'Undo',
    completedBannerPrefix: 'Completed',
    dismissBannerLabel: 'Dismiss notice',
    completedToast: 'Marked task as completed.',
    reopenedToast: 'Reopened task.',
    undoneToast: 'Reverted task status.',
    quickEditButton: 'Edit due / assignee',
    quickEditTitle: 'Quick edit task',
    quickEditDueLabel: 'Due date',
    quickEditClearDue: 'Clear date',
    quickEditSeatLabel: 'Assigned seat',
    quickEditKeepSeat: 'Keep current seat',
    quickEditUnassignSeat: 'Unassigned seat',
    quickEditSave: 'Save changes',
    quickEditCancel: 'Cancel',
    quickEditSavedToast: 'Updated task due date and assignee.',
    projectLinkedPrefix: 'In Project',
    projectLinkedFallback: 'In Project',
    pushProjectButton: 'Push to Projects',
    pushProjectTitle: 'Push item to a project',
    pushProjectHintUnassigned: 'This item is not a task yet. Confirming creates the task first and links it to the project.',
    pushProjectHintFlagged: 'This item has review flags. Check and edit the title before creating the task and pushing to a project.',
    pushProjectTitleLabel: 'Task title',
    pushProjectSelectLabel: 'Target project',
    pushProjectPickPlaceholder: 'Select a project...',
    pushProjectEmpty: 'No active or on-hold projects are available to write to.',
    pushProjectSeatLabel: 'Assignee seat',
    pushProjectSeatPlaceholder: 'Select a seat...',
    pushProjectConfirm: 'Confirm push to project',
    pushProjectCancel: 'Cancel',
    pushProjectSuccessToast: 'Added task to project.',
    pushCrmButton: 'CRM Follow-Up',
    pushCrmSavedBadge: 'Logged in CRM',
    pushCrmDialogTitle: 'Log CRM follow-up activity',
    pushCrmDialogDescription: 'Record a customer touchpoint and next step from this meeting action item.',
    pushCrmSearchLabel: 'Search customer',
    pushCrmSearchPlaceholder: 'Type customer name or phone...',
    pushCrmPartyLabel: 'Customer',
    pushCrmPartyPlaceholder: 'Select customer...',
    pushCrmDealLinkedPrefix: 'Linked to deal',
    pushCrmKindLabel: 'Activity type',
    pushCrmKindCall: 'Call',
    pushCrmKindNote: 'Note',
    pushCrmOutcomeBadge: 'Follow-up needed',
    pushCrmTitleLabel: 'Activity title',
    pushCrmNextStepLabel: 'Next step',
    pushCrmDueLabel: 'Next step due date',
    pushCrmCreateTaskLabel: 'Also create a follow-up task',
    pushCrmAlreadyAssignedHint: 'This item already has a task, so creating another task is off by default.',
    pushCrmConfirm: 'Confirm CRM follow-up',
    pushCrmCancel: 'Cancel',
    pushCrmSuccessToast: 'Saved follow-up activity in CRM.',
    pushCrmPartyRequired: 'Select a customer before logging to CRM.',
    pushCrmTitleRequired: 'Enter a title for the CRM activity.',
    closeLabel: 'Close',
  },
};

export function getActionInboxCopy(locale: ActionInboxLocale): ActionInboxCopy {
  return locale === 'en' ? ACTION_INBOX_COPY.en : ACTION_INBOX_COPY.vi;
}
