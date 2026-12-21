// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS view models, access guards, coverage/OT selectors, clean-batch payload builder,
// error classifiers, and deterministic AI-off coverage summary for mobile L1 Team Manager Console (#9482).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  formatDecimalString,
  hrFailureMessageKey,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';

export type HrTeamManagerConsoleResult = Awaited<
  ReturnType<LudyClient['hr']['team']['managerConsole']['read']>
>;
export type HrTeamManagerDepartmentMeta = HrTeamManagerConsoleResult['departments'][number];
type HrTeamManagerCoverageDay = HrTeamManagerConsoleResult['coverageStrip'][number];
type HrTeamManagerCoverageRiskLevel = HrTeamManagerCoverageDay['riskLevel'];
export type HrTeamManagerQueueItem = HrTeamManagerConsoleResult['pendingQueue'][number];
type HrTeamManagerQueueKind = HrTeamManagerQueueItem['kind'];
export type HrTeamManagerOtCapWatchItem = HrTeamManagerConsoleResult['otCapWatch'][number];
export type HrTeamManagerConsoleAiStatusResult = Awaited<
  ReturnType<LudyClient['hr']['team']['managerConsole']['aiStatus']>
>;
export type HrTeamManagerCoverageAdviseResult = Awaited<
  ReturnType<LudyClient['hr']['team']['managerConsole']['adviseCoverage']>
>;
type HrTeamManagerAiMode = HrTeamManagerCoverageAdviseResult['ai'];
type HrApprovalsBatchDecideInput = Parameters<
  LudyClient['hr']['approvals']['batchDecide']
>[0];
export type HrApprovalsBatchDecideResult = Awaited<
  ReturnType<LudyClient['hr']['approvals']['batchDecide']>
>;

export const HR_TEAM_BATCH_MAX = 100;
export const HR_TEAM_APPROVAL_NOTE_MAX = 500;
export const TEAM_QUEUE_CATEGORIES = [
  'all',
  'leave_request',
  'overtime_request',
  'attendance_correction',
  'shift_swap',
] as const;
export type TeamQueueCategoryFilter = (typeof TEAM_QUEUE_CATEGORIES)[number];

export const TEAM_QUEUE_READINESS_FILTERS = ['all', 'clean', 'review'] as const;
export type TeamQueueReadinessFilter = (typeof TEAM_QUEUE_READINESS_FILTERS)[number];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isUnlinkedTeamManager(
  profile: Pick<HrSelfProfile, 'linked' | 'managesDepartmentCount'> | null | undefined,
  managesTeam?: boolean | null,
): boolean {
  if (!profile) return managesTeam === true;
  if (profile.linked) return false;
  return profile.managesDepartmentCount > 0 || managesTeam === true;
}

export function canOpenTeamSubTab(params: {
  role: OrgRole;
  profile: Pick<HrSelfProfile, 'linked' | 'managesDepartmentCount'> | null | undefined;
  managesTeam?: boolean | null;
}): boolean {
  if (!canAccessHrSelfService(params.role)) return false;
  if (params.managesTeam === true) return true;
  if (!params.profile) return false;
  return params.profile.linked || params.profile.managesDepartmentCount > 0;
}

export type TeamActionFailureReason =
  | HrActionFailureReason
  | 'empty-batch'
  | 'self-blocked'
  | 'batch-forbidden-kind'
  | 'validation'
  | 'conflict'
  | 'rate-limited';

export function classifyTeamActionError(error: unknown): {
  reason: TeamActionFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'HR_APPROVAL_BATCH_FORBIDDEN_KIND') {
    return { reason: 'batch-forbidden-kind', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  if (
    status === 409 ||
    code === 'HR_LEAVE_REQUEST_INVALID_STATE' ||
    code === 'HR_OVERTIME_INVALID_STATE' ||
    code === 'HR_SHIFT_SWAP_NOT_PENDING' ||
    code === 'HR_SHIFT_SWAP_ASSIGNMENT_CHANGED'
  ) {
    return { reason: 'conflict', code, status, message };
  }
  return base;
}

export function teamFailureMessageKey(reason: TeamActionFailureReason): MessageKey {
  switch (reason) {
    case 'empty-batch':
      return 'hr.team.error.emptyBatch';
    case 'self-blocked':
      return 'hr.team.error.selfBlocked';
    case 'forbidden':
      return 'hr.team.error.forbidden';
    case 'batch-forbidden-kind':
      return 'hr.team.error.batchForbiddenKind';
    case 'validation':
      return 'hr.team.error.validation';
    case 'conflict':
      return 'hr.team.error.conflict';
    case 'rate-limited':
      return 'hr.team.error.rateLimited';
    case 'refused':
      return 'hr.team.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanApprovalNote(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const stripped = raw.replaceAll('\u0000', '').trim();
  if (!stripped) return undefined;
  return stripped.length <= HR_TEAM_APPROVAL_NOTE_MAX
    ? stripped
    : stripped.slice(0, HR_TEAM_APPROVAL_NOTE_MAX).trim() || undefined;
}

export function buildTeamConsoleReadInput(params?: {
  departmentId?: string | null;
  asOfDate?: string | null;
}): Parameters<LudyClient['hr']['team']['managerConsole']['read']>[0] {
  const departmentId = cleanOptionalId(params?.departmentId);
  const rawDate = params?.asOfDate?.trim();
  const asOfDate = rawDate && DATE_RE.test(rawDate) ? rawDate : undefined;
  return {
    ...(departmentId ? { departmentId } : {}),
    ...(asOfDate ? { asOfDate } : {}),
  };
}

export function buildTeamAiStatusInput(params?: {
  departmentId?: string | null;
}): Parameters<LudyClient['hr']['team']['managerConsole']['aiStatus']>[0] {
  const departmentId = cleanOptionalId(params?.departmentId);
  return departmentId ? { departmentId } : {};
}

export function buildCoverageAdviseInput(params: {
  departmentId?: string | null;
  asOfDate?: string | null;
  lang: Locale;
  withAi?: boolean;
}): Parameters<LudyClient['hr']['team']['managerConsole']['adviseCoverage']>[0] {
  const departmentId = cleanOptionalId(params.departmentId);
  const rawDate = params.asOfDate?.trim();
  const asOfDate = rawDate && DATE_RE.test(rawDate) ? rawDate : undefined;
  return {
    ...(departmentId ? { departmentId } : {}),
    ...(asOfDate ? { asOfDate } : {}),
    lang: params.lang,
    withAi: params.withAi ?? true,
  };
}

interface DepartmentSwitcherModel {
  showSwitcher: boolean;
  activeDepartment: HrTeamManagerDepartmentMeta | null;
  delegatedDepartments: HrTeamManagerDepartmentMeta[];
  delegationBadge:
    | { kind: 'from'; delegatorName: string }
    | { kind: 'active' }
    | { kind: 'multi'; count: number }
    | null;
  totalPendingCount: number;
}

export function buildDepartmentSwitcherModel(
  data: Pick<HrTeamManagerConsoleResult, 'departments' | 'selectedDepartmentId'>,
): DepartmentSwitcherModel {
  const activeDepartment =
    data.selectedDepartmentId !== null
      ? (data.departments.find((d) => d.id === data.selectedDepartmentId) ?? null)
      : null;
  const delegatedDepartments = data.departments.filter((d) => d.viaDelegation);
  const totalPendingCount = data.departments.reduce((sum, d) => sum + d.pendingCount, 0);

  let delegationBadge: DepartmentSwitcherModel['delegationBadge'] = null;
  if (activeDepartment?.viaDelegation) {
    delegationBadge = activeDepartment.delegatorName
      ? { kind: 'from', delegatorName: activeDepartment.delegatorName }
      : { kind: 'active' };
  } else if (!activeDepartment && delegatedDepartments.length > 0) {
    if (delegatedDepartments.length === 1 && delegatedDepartments[0]?.delegatorName) {
      delegationBadge = {
        kind: 'from',
        delegatorName: delegatedDepartments[0].delegatorName,
      };
    } else {
      delegationBadge = { kind: 'multi', count: delegatedDepartments.length };
    }
  }

  return {
    showSwitcher: data.departments.length > 1,
    activeDepartment,
    delegatedDepartments,
    delegationBadge,
    totalPendingCount,
  };
}

export function coverageRiskTone(
  riskLevel: HrTeamManagerCoverageRiskLevel,
): 'success' | 'warn' | 'danger' {
  if (riskLevel === 'risk') return 'danger';
  if (riskLevel === 'watch') return 'warn';
  return 'success';
}

export function coverageRiskMessageKey(riskLevel: HrTeamManagerCoverageRiskLevel): MessageKey {
  switch (riskLevel) {
    case 'normal':
      return 'hr.team.coverage.levels.normal';
    case 'watch':
      return 'hr.team.coverage.levels.watch';
    case 'risk':
      return 'hr.team.coverage.levels.risk';
  }
}

export function doesQueueItemOverlapDate(
  item: Pick<HrTeamManagerQueueItem, 'dateRange'>,
  isoDate: string,
): boolean {
  return item.dateRange.startOn <= isoDate && item.dateRange.endOn >= isoDate;
}

export function isCleanBatchItem(item: HrTeamManagerQueueItem): boolean {
  return (
    item.cleanBatchEligible &&
    !item.isSelfBlocked &&
    !item.hasCoverageOverlap &&
    !item.exceedsOtCap &&
    item.attentionFlags.length === 0
  );
}

interface CleanBatchSummary {
  cleanItems: HrTeamManagerQueueItem[];
  cleanCount: number;
  submittableCount: number;
  remainingAboveLimitCount: number;
  selfBlockedCount: number;
  overlapCount: number;
  otCapRiskCount: number;
  otherFlaggedCount: number;
  excludedCount: number;
}

export function buildCleanBatchSummary(
  items: readonly HrTeamManagerQueueItem[],
): CleanBatchSummary {
  const cleanItems = items.filter(isCleanBatchItem);
  const excludedItems = items.filter((item) => !isCleanBatchItem(item));
  const submittableCount = Math.min(cleanItems.length, HR_TEAM_BATCH_MAX);
  return {
    cleanItems,
    cleanCount: cleanItems.length,
    submittableCount,
    remainingAboveLimitCount: Math.max(0, cleanItems.length - HR_TEAM_BATCH_MAX),
    selfBlockedCount: excludedItems.filter((item) => item.isSelfBlocked).length,
    overlapCount: excludedItems.filter(
      (item) => item.hasCoverageOverlap || item.attentionFlags.includes('team_overlap'),
    ).length,
    otCapRiskCount: excludedItems.filter(
      (item) =>
        item.exceedsOtCap ||
        item.attentionFlags.some((flag) => flag.startsWith('exceeds_') || flag === 'near_annual_ot_cap'),
    ).length,
    otherFlaggedCount: excludedItems.filter(
      (item) =>
        !item.isSelfBlocked &&
        !item.hasCoverageOverlap &&
        !item.exceedsOtCap &&
        item.attentionFlags.some(
          (flag) =>
            flag !== 'team_overlap' &&
            flag !== 'near_annual_ot_cap' &&
            !flag.startsWith('exceeds_'),
        ),
    ).length,
    excludedCount: excludedItems.length,
  };
}

export function filterTeamQueueItems(
  items: readonly HrTeamManagerQueueItem[],
  filters: {
    category: TeamQueueCategoryFilter;
    readiness: TeamQueueReadinessFilter;
    coverageDate: string | null;
  },
): HrTeamManagerQueueItem[] {
  return items.filter((item) => {
    if (filters.category !== 'all' && item.kind !== filters.category) return false;
    if (filters.readiness === 'clean' && !isCleanBatchItem(item)) return false;
    if (filters.readiness === 'review' && isCleanBatchItem(item)) return false;
    if (filters.coverageDate !== null && !doesQueueItemOverlapDate(item, filters.coverageDate)) {
      return false;
    }
    return true;
  });
}

type BuiltBatchDecidePayload =
  | { ok: true; payload: HrApprovalsBatchDecideInput }
  | { ok: false; reason: 'empty-batch' | 'self-blocked' };

export function buildCleanBatchDecideInput(
  items: readonly HrTeamManagerQueueItem[],
  note?: string | null,
): BuiltBatchDecidePayload {
  const seen = new Set<string>();
  const batchItems: HrApprovalsBatchDecideInput['items'] = [];

  for (const item of items) {
    if (!isCleanBatchItem(item)) continue;
    const key = `${item.approvalPayload.kind}:${item.approvalPayload.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    batchItems.push({
      kind: item.approvalPayload.kind,
      id: item.approvalPayload.id,
    });
    if (batchItems.length >= HR_TEAM_BATCH_MAX) break;
  }

  if (batchItems.length === 0) {
    return { ok: false, reason: 'empty-batch' };
  }

  const cleanNote = cleanApprovalNote(note);
  return {
    ok: true,
    payload: {
      items: batchItems,
      decision: 'approve',
      ...(cleanNote ? { note: cleanNote } : {}),
    },
  };
}

export function buildSingleDecideInput(
  item: HrTeamManagerQueueItem,
  decision: 'approve' | 'reject',
  note?: string | null,
): BuiltBatchDecidePayload {
  if (item.isSelfBlocked) {
    return { ok: false, reason: 'self-blocked' };
  }
  const cleanNote = cleanApprovalNote(note);
  return {
    ok: true,
    payload: {
      items: [{ kind: item.approvalPayload.kind, id: item.approvalPayload.id }],
      decision,
      ...(cleanNote ? { note: cleanNote } : {}),
    },
  };
}

export function queueKindMessageKey(kind: HrTeamManagerQueueKind): MessageKey {
  switch (kind) {
    case 'leave_request':
      return 'hr.team.kinds.leave_request';
    case 'overtime_request':
      return 'hr.team.kinds.overtime_request';
    case 'attendance_correction':
      return 'hr.team.kinds.attendance_correction';
    case 'shift_swap':
      return 'hr.team.kinds.shift_swap';
  }
}

export function attentionFlagBadgeTone(flag: string): 'danger' | 'warn' | 'info' {
  if (
    flag === 'exceeds_annual_ot_cap' ||
    flag === 'exceeds_monthly_ot_cap' ||
    flag === 'exceeds_daily_ot_cap'
  ) {
    return 'danger';
  }
  if (flag === 'team_overlap' || flag === 'near_annual_ot_cap' || flag === 'correction_unmatched') {
    return 'warn';
  }
  return 'info';
}

export function attentionFlagMessageKey(flag: string): MessageKey | null {
  switch (flag) {
    case 'team_overlap':
      return 'hr.team.flags.team_overlap';
    case 'near_annual_ot_cap':
      return 'hr.team.flags.near_annual_ot_cap';
    case 'exceeds_annual_ot_cap':
      return 'hr.team.flags.exceeds_annual_ot_cap';
    case 'exceeds_monthly_ot_cap':
      return 'hr.team.flags.exceeds_monthly_ot_cap';
    case 'exceeds_daily_ot_cap':
      return 'hr.team.flags.exceeds_daily_ot_cap';
    case 'correction_unmatched':
      return 'hr.team.flags.correction_unmatched';
    default:
      return null;
  }
}

export function otWatchStatusTone(
  status: HrTeamManagerOtCapWatchItem['status'],
): 'warn' | 'danger' {
  return status === 'exceeded' ? 'danger' : 'warn';
}

export function otWatchStatusMessageKey(
  status: HrTeamManagerOtCapWatchItem['status'],
): MessageKey {
  return status === 'exceeded'
    ? 'hr.team.otWatch.status.exceeded'
    : 'hr.team.otWatch.status.warning';
}

export function formatOtHoursRatio(
  ytdHours: string,
  annualCapHours: number,
  locale: Locale,
): string {
  const formattedYtd = formatDecimalString(ytdHours, locale) || ytdHours;
  return `${formattedYtd}h / ${annualCapHours}h`;
}

export function summarizeOtWatch(items: readonly HrTeamManagerOtCapWatchItem[]): {
  totalCount: number;
  exceededCount: number;
  warningCount: number;
} {
  const exceededCount = items.filter((item) => item.status === 'exceeded').length;
  return {
    totalCount: items.length,
    exceededCount,
    warningCount: Math.max(0, items.length - exceededCount),
  };
}

export function buildDeterministicCoverageSummary(
  data: HrTeamManagerConsoleResult,
  locale: Locale,
  aiMode: HrTeamManagerAiMode = 'off',
): HrTeamManagerCoverageAdviseResult {
  const vi = locale === 'vi';
  if (!data.managesTeam) {
    const emptyMsg = vi
      ? 'Bạn hiện chưa quản lý hoặc chưa được ủy quyền duyệt cấp 1 cho bộ phận nào.'
      : 'You do not currently manage any department or hold an active L1 approval delegation.';
    return {
      ai: aiMode,
      tainted: true,
      managesTeam: false,
      asOfDate: data.asOfDate,
      selectedDepartmentId: null,
      summary: emptyMsg,
      highlights: [],
      nextActions: [],
      deterministicSummary: emptyMsg,
    };
  }

  const scopedDepts =
    data.selectedDepartmentId !== null
      ? data.departments.filter((d) => d.id === data.selectedDepartmentId)
      : data.departments;
  const deptCount = scopedDepts.length;
  const delegatedCount = scopedDepts.filter((d) => d.viaDelegation).length;
  const batch = buildCleanBatchSummary(data.pendingQueue);
  const otWatch = summarizeOtWatch(data.otCapWatch);

  const leaveCount = data.pendingQueue.filter((i) => i.kind === 'leave_request').length;
  const otCount = data.pendingQueue.filter((i) => i.kind === 'overtime_request').length;
  const correctionCount = data.pendingQueue.filter(
    (i) => i.kind === 'attendance_correction',
  ).length;
  const swapCount = data.pendingQueue.filter((i) => i.kind === 'shift_swap').length;

  const summary =
    data.kpis.pendingCount === 0 &&
    data.kpis.highRiskDaysCount === 0 &&
    data.kpis.watchDaysCount === 0 &&
    data.kpis.otCapWatchCount === 0
      ? vi
        ? `Tính từ ${data.asOfDate}: không có đơn chờ duyệt cấp 1, độ phủ 14 ngày ổn định và chưa có nhân sự chạm ngưỡng 80% trần OT năm.`
        : `As of ${data.asOfDate}: no pending L1 requests, 14-day team coverage is normal, and no members are at or above 80% of the annual OT cap.`
      : vi
        ? `Tính từ ${data.asOfDate} (${deptCount} bộ phận): có ${data.kpis.pendingCount} đơn chờ duyệt cấp 1 (${batch.cleanCount} đơn đủ điều kiện duyệt nhanh, ${batch.overlapCount} đơn trùng rủi ro độ phủ), ${data.kpis.highRiskDaysCount} ngày rủi ro cao, ${data.kpis.watchDaysCount} ngày cần chú ý trong 14 ngày tới và ${data.kpis.otCapWatchCount} nhân sự đạt từ 80% trần OT năm.`
        : `As of ${data.asOfDate} (${deptCount} department(s)): ${data.kpis.pendingCount} pending L1 request(s) (${batch.cleanCount} clean batch-eligible, ${batch.overlapCount} flagged for coverage overlap), ${data.kpis.highRiskDaysCount} high-risk day(s), ${data.kpis.watchDaysCount} watch day(s) in the next 14 days, and ${data.kpis.otCapWatchCount} member(s) at >= 80% of the annual OT cap.`;

  const highlights: string[] = [];
  if (data.kpis.pendingCount > 0) {
    highlights.push(
      vi
        ? `Phân loại chờ duyệt cấp 1: ${leaveCount} nghỉ phép, ${otCount} tăng ca, ${correctionCount} giải trình công, ${swapCount} đổi ca.`
        : `Pending L1 breakdown: ${leaveCount} leave, ${otCount} overtime, ${correctionCount} attendance correction, ${swapCount} shift swap.`,
    );
  }

  const strainedDays = data.coverageStrip.filter((d) => d.riskLevel !== 'normal');
  if (strainedDays.length > 0) {
    const worst = [...strainedDays].sort(
      (a, b) => a.projectedCoveragePct - b.projectedCoveragePct || a.coveragePct - b.coveragePct,
    )[0]!;
    highlights.push(
      vi
        ? `Ngày ${worst.dayAlias} cần lưu ý nhất (${worst.riskLevel}): độ phủ hiện tại ${worst.coveragePct}% (dự kiến ${worst.projectedCoveragePct}%, ${worst.approvedAbsenceCount} vắng đã duyệt, ${worst.pendingLeaveCount} phép chờ duyệt).`
        : `Most strained day ${worst.dayAlias} (${worst.riskLevel}): ${worst.coveragePct}% current coverage (${worst.projectedCoveragePct}% projected, ${worst.approvedAbsenceCount} approved out, ${worst.pendingLeaveCount} pending leave).`,
    );
  }

  if (otWatch.totalCount > 0) {
    highlights.push(
      vi
        ? `Theo dõi trần OT năm: ${otWatch.totalCount} nhân sự đạt từ 80% trở lên (${otWatch.exceededCount} nhân sự đã vượt 100% trần).`
        : `Annual OT cap watch: ${otWatch.totalCount} member(s) at >= 80% cap (${otWatch.exceededCount} exceeded 100%).`,
    );
  }

  if (batch.selfBlockedCount > 0 || batch.otCapRiskCount > 0) {
    highlights.push(
      vi
        ? `Lưu ý loại trừ duyệt nhanh: ${batch.selfBlockedCount} đơn tự gửi bị chặn tự duyệt và ${batch.otCapRiskCount} đơn OT có cảnh báo trần.`
        : `Batch-eligibility exclusions: ${batch.selfBlockedCount} self-submitted item(s) blocked from self-approval and ${batch.otCapRiskCount} OT item(s) with cap warnings.`,
    );
  }

  if (delegatedCount > 0) {
    highlights.push(
      vi
        ? `Đang bao gồm ${delegatedCount} bộ phận nhận ủy quyền duyệt cấp 1 còn hiệu lực.`
        : `Includes ${delegatedCount} department(s) covered via active L1 operational delegation.`,
    );
  }

  if (highlights.length === 0) {
    highlights.push(
      data.kpis.highRiskDaysCount > 0 || data.kpis.watchDaysCount > 0
        ? vi
          ? `Độ phủ 14 ngày có ${data.kpis.highRiskDaysCount} ngày rủi ro cao và ${data.kpis.watchDaysCount} ngày cần chú ý.`
          : `14-day coverage includes ${data.kpis.highRiskDaysCount} high-risk day(s) and ${data.kpis.watchDaysCount} watch day(s).`
        : vi
          ? 'Tất cả 14 ngày tới đều đạt mức độ phủ bình thường.'
          : 'All 14 upcoming days are at normal staffing coverage.',
    );
  }

  const nextActions: string[] = [];
  if (batch.cleanCount > 0) {
    nextActions.push(
      vi
        ? `Kiểm tra và duyệt nhanh ${batch.cleanCount} đơn sạch không vướng trùng lịch hay cảnh báo OT.`
        : `Review and quick-approve ${batch.cleanCount} clean eligible item(s) with no coverage or OT flags.`,
    );
  }
  if (batch.overlapCount > 0 || data.kpis.highRiskDaysCount > 0) {
    nextActions.push(
      vi
        ? `Xem xét riêng ${batch.overlapCount} đơn trùng ngày cảnh báo hoặc rủi ro để bố trí nhân sự thay thế.`
        : `Inspect ${batch.overlapCount} coverage-flagged item(s) individually and confirm backup staffing before deciding.`,
    );
  }
  if (otWatch.totalCount > 0 || batch.otCapRiskCount > 0) {
    nextActions.push(
      vi
        ? 'Điều phối lại ca hoặc phân bổ tăng ca cho nhân sự chưa chạm ngưỡng 80% trần OT năm.'
        : 'Rebalance overtime assignments toward team members below the 80% annual OT threshold.',
    );
  }
  if (nextActions.length === 0) {
    nextActions.push(
      vi
        ? 'Tiếp tục theo dõi lịch nghỉ 14 ngày tới khi có đơn mới phát sinh.'
        : 'Continue monitoring the 14-day coverage strip as new operational requests arrive.',
    );
  }

  return {
    ai: aiMode,
    tainted: true,
    managesTeam: true,
    asOfDate: data.asOfDate,
    selectedDepartmentId: data.selectedDepartmentId,
    summary,
    highlights: highlights.slice(0, 6),
    nextActions: nextActions.slice(0, 4),
    deterministicSummary: summary,
  };
}

export function lyModeBadgeTone(mode: HrTeamManagerAiMode): 'info' | 'warn' {
  return mode === 'over_budget' ? 'warn' : 'info';
}

export function lyModeMessageKey(mode: HrTeamManagerAiMode): MessageKey {
  switch (mode) {
    case 'used':
      return 'hr.team.ly.modes.used';
    case 'off':
      return 'hr.team.ly.modes.off';
    case 'over_budget':
      return 'hr.team.ly.modes.over_budget';
    case 'error':
      return 'hr.team.ly.modes.error';
  }
}
