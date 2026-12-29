// SPDX-License-Identifier: AGPL-3.0-only
// HR end-of-probation review domain queries and commands (#4448, Stage 5B).
// Pulls completed Ludy Cong tac (ludy_projects) tasks via ctx.query respecting org_app_on and caller RLS,
// aggregates deterministic attendance/leave/OT metrics, and stores human review decisions.
import { sql } from 'kysely';
import {
  auditValue,
  buildHrDeepLinkPath,
  tableWrite,
  validateHrChatSummaryMeta,
  vietnamToday,
  zHrProbationAiStatusAsk,
  zHrProbationBriefAudit,
  zHrProbationDecide,
  zHrProbationDueQueueQuery,
  zHrProbationList,
  zHrProbationPreviewAsk,
  zHrProbationRemindersSend,
  zHrFlowLifecycleCandidate,
  zHrFlowLifecycleCandidatesInput,
  type HrContractDaysLeftBucket,
  type HrFlowLifecycleCandidate,
  type HrProbationAttendanceSummary,
  type HrProbationDaysLeftBucket,
  type HrProbationDecideResult,
  type HrProbationDecision,
  type HrProbationDueQueueItem,
  type HrProbationDueQueueView,
  type HrProbationMilestone,
  type HrProbationPreviewResult,
  type HrProbationReminderDispatchItem,
  type HrProbationRemindersResult,
  type HrProbationReviewView,
  type HrProbationTaskFact,
  type HrSummaryMetaResult,
  type ProjectMemberCompletedTasksResult,
} from '@ludy/kernel-contract';
import {
  addCalendarDaysIso,
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  diffCalendarDays,
  money,
  parseIsoCalendarDate,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import { isProbationReviewStillActive } from './contract-renewal.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, lockEmployeeErasure, userOf } from './employees.ts';
import { assertNotSelfApprover } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const PROBATION = hrManifest.tables.ludy_hr.probation_review;

export interface HrProbationBriefSource {
  preview: HrProbationPreviewResult;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const formatDecimalString = (val: ReturnType<typeof money>): string => {
  const fixed = val.toDecimalPlaces(2).toFixed();
  return fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
};

function parseTaskSnapshot(value: unknown): HrProbationTaskFact[] {
  if (!Array.isArray(value)) return [];
  const out: HrProbationTaskFact[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.taskId !== 'string' || typeof rec.title !== 'string' || typeof rec.completedAt !== 'string') {
      continue;
    }
    out.push({
      taskId: rec.taskId,
      title: rec.title,
      projectId: typeof rec.projectId === 'string' ? rec.projectId : null,
      projectName: typeof rec.projectName === 'string' ? rec.projectName : null,
      completedAt: rec.completedAt,
    });
  }
  return out;
}

function parseAttendanceSnapshot(value: unknown): HrProbationAttendanceSummary {
  const empty: HrProbationAttendanceSummary = {
    monthCount: 0,
    annualLeaveDays: '0',
    personalPaidLeaveDays: '0',
    unpaidLeaveDays: '0',
    sicknessBhxhDays: '0',
    maternityBhxhDays: '0',
    overtimeHours: '0',
    overtimeRequestsCount: 0,
  };
  if (!value || typeof value !== 'object') return empty;
  const rec = value as Record<string, unknown>;
  return {
    monthCount: typeof rec.monthCount === 'number' ? rec.monthCount : 0,
    annualLeaveDays: typeof rec.annualLeaveDays === 'string' ? rec.annualLeaveDays : '0',
    personalPaidLeaveDays: typeof rec.personalPaidLeaveDays === 'string' ? rec.personalPaidLeaveDays : '0',
    unpaidLeaveDays: typeof rec.unpaidLeaveDays === 'string' ? rec.unpaidLeaveDays : '0',
    sicknessBhxhDays: typeof rec.sicknessBhxhDays === 'string' ? rec.sicknessBhxhDays : '0',
    maternityBhxhDays: typeof rec.maternityBhxhDays === 'string' ? rec.maternityBhxhDays : '0',
    overtimeHours: typeof rec.overtimeHours === 'string' ? rec.overtimeHours : '0',
    overtimeRequestsCount: typeof rec.overtimeRequestsCount === 'number' ? rec.overtimeRequestsCount : 0,
  };
}

async function loadProbationFactsWithMeta(
  ctx: QueryContext,
  employeeId: string,
  requestedPeriodStart?: string,
  requestedPeriodEnd?: string,
): Promise<{ preview: HrProbationPreviewResult; earliestEffectiveFrom: string | null }> {
  const emp = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'e.id',
      'e.display_name',
      'e.user_id',
      'e.job_title',
      'e.erased_at',
      'd.name as department_name',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.id', '=', employeeId)
    .executeTakeFirst();
  if (!emp) {
    throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  }
  if (emp.erased_at !== null) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
  }

  const terms = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select(['effective_from', 'probation_end_on'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', emp.id)
    .orderBy('effective_from', 'asc')
    .execute();

  const firstTerm = terms[0];
  const latestTerm = terms[terms.length - 1];
  const earliestEffectiveFrom = firstTerm ? iso(firstTerm.effective_from) : null;
  const today = vietnamToday();
  const probationEndOn = latestTerm?.probation_end_on ? iso(latestTerm.probation_end_on) : null;
  const periodStart = requestedPeriodStart ?? (earliestEffectiveFrom ?? today);
  const defaultEnd = probationEndOn && probationEndOn >= periodStart ? probationEndOn : today >= periodStart ? today : periodStart;
  const periodEnd = requestedPeriodEnd ?? defaultEnd;
  if (periodEnd < periodStart) {
    throw new DomainError('HR_PROBATION_PERIOD_INVALID', 422, 'Ngày kết thúc đánh giá phải từ ngày bắt đầu trở đi');
  }

  const startMonth = periodStart.slice(0, 7);
  const endMonth = periodEnd.slice(0, 7);
  const leaveRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_leave_entry')
    .select(['month', 'kind', 'days', 'approved'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', emp.id)
    .where('month', '>=', startMonth)
    .where('month', '<=', endMonth)
    .execute();

  const monthsSeen = new Set<string>();
  let annualLeave = money(0);
  let personalPaidLeave = money(0);
  let unpaidLeave = money(0);
  let sicknessBhxh = money(0);
  let maternityBhxh = money(0);
  for (const row of leaveRows) {
    monthsSeen.add(row.month);
    if (row.kind !== 'unpaid_leave' && !row.approved) continue;
    const d = money(row.days);
    if (row.kind === 'annual_leave') annualLeave = annualLeave.plus(d);
    else if (row.kind === 'personal_paid') personalPaidLeave = personalPaidLeave.plus(d);
    else if (row.kind === 'unpaid_leave') unpaidLeave = unpaidLeave.plus(d);
    else if (row.kind === 'sickness_bhxh') sicknessBhxh = sicknessBhxh.plus(d);
    else if (row.kind === 'maternity_bhxh') maternityBhxh = maternityBhxh.plus(d);
  }

  const otRows = await ctx.trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['month', 'hours'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', emp.id)
    .where('status', '=', 'approved')
    .where('work_date', '>=', periodStart)
    .where('work_date', '<=', periodEnd)
    .execute();

  let otHours = money(0);
  for (const row of otRows) {
    monthsSeen.add(row.month);
    otHours = otHours.plus(money(row.hours));
  }

  let projectsAvailable = false;
  let completedTasksCount = 0;
  let completedTasks: HrProbationTaskFact[] = [];
  if (emp.user_id !== null) {
    const res = await ctx.query<ProjectMemberCompletedTasksResult>('projects.member_completed_tasks', {
      userId: emp.user_id,
      from: periodStart,
      to: periodEnd,
      limit: 50,
    });
    if (res.status === 'ok') {
      projectsAvailable = true;
      completedTasksCount = res.value.totalCount;
      completedTasks = res.value.tasks;
    }
  }

  return {
    earliestEffectiveFrom,
    preview: {
      employeeId: emp.id,
      employeeName: emp.display_name,
      linkedUserId: emp.user_id,
      departmentName: emp.department_name ?? null,
      jobTitle: emp.job_title,
      probationEndOn,
      periodStart,
      periodEnd,
      projectsAvailable,
      completedTasksCount,
      completedTasks,
      attendance: {
        monthCount: monthsSeen.size,
        annualLeaveDays: formatDecimalString(annualLeave),
        personalPaidLeaveDays: formatDecimalString(personalPaidLeave),
        unpaidLeaveDays: formatDecimalString(unpaidLeave),
        sicknessBhxhDays: formatDecimalString(sicknessBhxh),
        maternityBhxhDays: formatDecimalString(maternityBhxh),
        overtimeHours: formatDecimalString(otHours),
        overtimeRequestsCount: otRows.length,
      },
    },
  };
}

async function loadProbationFacts(
  ctx: QueryContext,
  employeeId: string,
  requestedPeriodStart?: string,
  requestedPeriodEnd?: string,
): Promise<HrProbationPreviewResult> {
  const { preview } = await loadProbationFactsWithMeta(ctx, employeeId, requestedPeriodStart, requestedPeriodEnd);
  return preview;
}

export const probationPreview = defineQuery({
  name: 'hr.probation.preview',
  input: zHrProbationPreviewAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrProbationPreviewResult> => {
    userOf(ctx.actor);
    return loadProbationFacts(ctx, input.employeeId, input.periodStart, input.periodEnd);
  },
});

export const probationBriefRead = defineQuery({
  name: 'hr.probation.brief.read',
  input: zHrProbationPreviewAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrProbationBriefSource> => {
    userOf(ctx.actor);
    const preview = await loadProbationFacts(ctx, input.employeeId, input.periodStart, input.periodEnd);
    const { rows: metaRows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('hr', 'projects')))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);
    const meta = metaRows[0];
    return {
      preview,
      aiStopped: meta?.ai_stopped === true,
      aiBudgetSpent: meta?.budget_spent === true,
    };
  },
});

export const probationAiStatus = defineQuery({
  name: 'hr.probation.ai_status',
  input: zHrProbationAiStatusAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    userOf(ctx.actor);
    const { rows } = await sql<{ ai_stopped: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('hr', 'projects')))
          )
        ) AS ai_stopped
    `.execute(ctx.trx);
    return { aiStopped: rows[0]?.ai_stopped === true };
  },
});

export const probationBriefAudit = defineCommand({
  name: 'hr.probation.brief.audit',
  input: zHrProbationBriefAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      employeeId: input.employeeId,
      aiStatus: input.aiStatus,
      completedTasksCount: input.completedTasksCount,
    });
    return { ok: true };
  },
});

export const probationDecide = defineCommand({
  name: 'hr.probation.decide',
  input: zHrProbationDecide,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_employee', id: input.employeeId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'probation_review', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'reviewer_user_id',
      'probation_end_on',
      'period_start',
      'period_end',
      'completed_tasks_count',
      'completed_tasks_snapshot',
      'projects_available',
      'attendance_snapshot',
      'decision',
      'extended_until',
      'review_note',
      'ai_draft_note',
      'decided_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrProbationDecideResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = ctx.role;
    if (!role) throw new DomainError('FORBIDDEN', 403, 'Chưa xác định vai trò trong tổ chức');

    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const lockedEmp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedEmp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    if (lockedEmp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    const selfApproved = await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, input.employeeId, true);
    const { preview: facts, earliestEffectiveFrom } = await loadProbationFactsWithMeta(
      ctx,
      input.employeeId,
      input.periodStart,
      input.periodEnd,
    );

    if (input.probationEndOn !== undefined && input.probationEndOn !== null) {
      if (facts.probationEndOn !== null && input.probationEndOn !== facts.probationEndOn) {
        throw new DomainError(
          'HR_PROBATION_PERIOD_INVALID',
          422,
          'Ngày kết thúc thử việc không khớp với thông tin hợp đồng hiện tại',
        );
      }
      if (earliestEffectiveFrom !== null && input.probationEndOn < earliestEffectiveFrom) {
        throw new DomainError(
          'HR_PROBATION_PERIOD_INVALID',
          422,
          'Ngày kết thúc thử việc không thể trước ngày bắt đầu hợp đồng',
        );
      }
      if (earliestEffectiveFrom === null && input.probationEndOn < facts.periodStart) {
        throw new DomainError(
          'HR_PROBATION_PERIOD_INVALID',
          422,
          'Ngày kết thúc thử việc không thể trước ngày bắt đầu kỳ đánh giá',
        );
      }
    }
    const resolvedProbationEndOn = input.probationEndOn ?? facts.probationEndOn;
    if (
      input.decision === 'extend' &&
      resolvedProbationEndOn !== null &&
      input.extendedUntil !== undefined &&
      input.extendedUntil !== null &&
      input.extendedUntil <= resolvedProbationEndOn
    ) {
      throw new DomainError(
        'HR_PROBATION_PERIOD_INVALID',
        422,
        'Ngày gia hạn thử việc phải sau ngày kết thúc thử việc hiện tại',
      );
    }

    const inserted = await ctx.trx
      .insertInto('ludy_hr.probation_review')
      .values({
        org_id: ctx.orgId,
        employee_id: input.employeeId,
        reviewer_user_id: callerUserId,
        probation_end_on: resolvedProbationEndOn,
        period_start: facts.periodStart,
        period_end: facts.periodEnd,
        completed_tasks_count: facts.completedTasksCount,
        completed_tasks_snapshot: JSON.stringify(facts.completedTasks),
        projects_available: facts.projectsAvailable,
        attendance_snapshot: JSON.stringify(facts.attendance),
        decision: input.decision,
        extended_until: input.decision === 'extend' ? (input.extendedUntil ?? null) : null,
        review_note: input.reviewNote ?? null,
        ai_draft_note: input.aiDraftNote ?? null,
        decided_at: ctx.now,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      reviewId: inserted.id,
      employeeId: input.employeeId,
      legalEntityId: inserted.legal_entity_id,
      decision: input.decision,
      completedTasksCount: facts.completedTasksCount,
      projectsAvailable: facts.projectsAvailable,
      selfApproved,
      ...(input.reviewNote !== undefined ? { reviewNote: auditValue(PROBATION, 'review_note', input.reviewNote) } : {}),
      ...(input.aiDraftNote !== undefined && input.aiDraftNote !== null
        ? { aiDraftNote: auditValue(PROBATION, 'ai_draft_note', input.aiDraftNote) }
        : {}),
    });

    return { reviewId: inserted.id, decision: input.decision };
  },
});

export const probationList = defineQuery({
  name: 'hr.probation.list',
  input: zHrProbationList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrProbationReviewView[]> => {
    userOf(ctx.actor);
    let q = ctx.trx
      .selectFrom('ludy_hr.probation_review as r')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'r.org_id').onRef('e.id', '=', 'r.employee_id'),
      )
      .select([
        'r.id',
        'r.employee_id',
        'e.display_name as employee_name',
        'r.reviewer_user_id',
        'r.probation_end_on',
        'r.period_start',
        'r.period_end',
        'r.completed_tasks_count',
        'r.completed_tasks_snapshot',
        'r.projects_available',
        'r.attendance_snapshot',
        'r.decision',
        'r.extended_until',
        'r.review_note',
        'r.ai_draft_note',
        'r.decided_at',
        'r.created_at',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .orderBy('r.decided_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(input.limit);

    if (input.employeeId !== undefined) q = q.where('r.employee_id', '=', input.employeeId);
    if (input.decision !== undefined) q = q.where('r.decision', '=', input.decision);

    const rows = await q.execute();
    return rows.map((row) => ({
      id: row.id,
      employeeId: row.employee_id,
      employeeName: row.employee_name,
      reviewerUserId: row.reviewer_user_id,
      probationEndOn: row.probation_end_on === null ? null : iso(row.probation_end_on),
      periodStart: iso(row.period_start),
      periodEnd: iso(row.period_end),
      completedTasksCount: row.completed_tasks_count,
      completedTasks: parseTaskSnapshot(row.completed_tasks_snapshot),
      projectsAvailable: row.projects_available,
      attendance: parseAttendanceSnapshot(row.attendance_snapshot),
      decision: row.decision as HrProbationDecision,
      extendedUntil: row.extended_until === null ? null : iso(row.extended_until),
      reviewNote: row.review_note,
      aiDraftNote: row.ai_draft_note,
      decidedAt: new Date(row.decided_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
    }));
  },
});

const PROBATION_QUEUE_MAX = 100;
const PROBATION_MILESTONE_ORDER: Readonly<Record<HrProbationMilestone, number>> = {
  due_or_overdue: 0,
  end_7d_warning: 1,
  day_30_checkin: 2,
};

interface EvaluatedProbationQueueItem {
  item: HrProbationDueQueueItem;
  managerChannelId: string | null;
}

interface ProbationDueQueueBundle {
  dateVn: string;
  view: HrProbationDueQueueView;
  evaluatedItems: EvaluatedProbationQueueItem[];
  orgAdminChannelId: string | null;
  tenantSlug: string | null;
}

function buildProbationReminderMeta(item: HrProbationDueQueueItem): HrSummaryMetaResult {
  const title =
    item.milestone === 'day_30_checkin'
      ? `Ludy HR: Nhac check-in thu viec 30 ngay (${item.employeeCode})`
      : item.milestone === 'end_7d_warning'
        ? `Ludy HR: Nhan su sap ket thuc thu viec (${item.employeeCode})`
        : `Ludy HR: Den han danh gia ket thuc thu viec (${item.employeeCode})`;
  const status = item.daysRemaining < 0 ? 'overdue' : item.daysRemaining === 0 ? 'due_today' : 'upcoming';
  return validateHrChatSummaryMeta({
    event: 'probation_milestone_reminder',
    kind: item.milestone,
    date: item.milestoneDate,
    title,
    count: 1,
    status,
  });
}

async function loadProbationDueQueue(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  args: {
    legalEntityId?: string;
    milestone?: HrProbationMilestone;
    horizonDays: number;
    employeeIds?: readonly string[];
    now: Date;
  },
): Promise<ProbationDueQueueBundle> {
  if (args.legalEntityId !== undefined) {
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', args.legalEntityId)
      .executeTakeFirst();
    if (!entity) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
    await assertLegalEntityAllowed(ctx, entity.id);
  }

  const dateVn = vietnamToday(args.now);
  const todayCal = parseIsoCalendarDate(dateVn);
  const day30WindowStart = addCalendarDaysIso(dateVn, -Math.min(7, args.horizonDays));
  const horizonEnd = addCalendarDaysIso(dateVn, args.horizonDays);
  if (!todayCal || !day30WindowStart || !horizonEnd) {
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý ngày hệ thống');
  }

  let empQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'e.id',
      'e.display_name',
      'e.legal_entity_id',
      'e.department_id',
      'd.name as department_name',
      'd.manager_user_id',
      'd.archived_at as department_archived_at',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.status', '=', 'active')
    .where('e.erased_at', 'is', null)
    .where(legalEntityScopeSql('e.legal_entity_id'));
  if (args.legalEntityId !== undefined) {
    empQuery = empQuery.where('e.legal_entity_id', '=', args.legalEntityId);
  }
  if (args.employeeIds !== undefined && args.employeeIds.length > 0) {
    empQuery = empQuery.where('e.id', 'in', [...new Set(args.employeeIds)]);
  }

  const [
    tenantRow,
    employees,
    employeeEntities,
    latestEmployments,
    latestReviews,
    memberRows,
    roleAssignments,
    chatChannels,
    chatLinks,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    empQuery.execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['user_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'is not', null)
      .where('status', '=', 'active')
      .where('erased_at', 'is', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .distinctOn('employee_id')
      .select(['id', 'employee_id', 'effective_from', 'probation_end_on'])
      .where('org_id', '=', ctx.orgId)
      .where('effective_from', '<=', dateVn)
      .orderBy('employee_id', 'asc')
      .orderBy('effective_from', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.probation_review')
      .distinctOn('employee_id')
      .select(['employee_id', 'decision', 'extended_until'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('employee_id', 'asc')
      .orderBy('decided_at', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select(['user_id', 'role'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.role_assignment')
      .select(['user_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'saved_by', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.member_chat_link')
      .select(['user_id', 'channel_id'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', 'in', ['telegram', 'zalo_oa'])
      .where('revoked_at', 'is', null)
      .where('consent_given_at', 'is not', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  ]);

  const roleByUserId = new Map<string, string>();
  for (const m of memberRows) {
    roleByUserId.set(m.user_id, m.role);
  }
  const assignmentsByUser = new Map<string, Array<string | null>>();
  for (const ra of roleAssignments) {
    const arr = assignmentsByUser.get(ra.user_id) ?? [];
    arr.push(ra.legal_entity_id);
    assignmentsByUser.set(ra.user_id, arr);
  }
  const employeeEntityIdsByUser = new Map<string, Set<string>>();
  for (const row of employeeEntities) {
    if (row.user_id === null) continue;
    const set = employeeEntityIdsByUser.get(row.user_id) ?? new Set<string>();
    set.add(row.legal_entity_id);
    employeeEntityIdsByUser.set(row.user_id, set);
  }
  const inLeScope = (userId: string, legalEntityId: string): boolean => {
    const role = roleByUserId.get(userId);
    if (!role) return false;
    if (role === 'owner') return true;
    const raList = assignmentsByUser.get(userId);
    if (raList && raList.length > 0) {
      return raList.includes(null) || raList.includes(legalEntityId);
    }
    if (role === 'admin') return true;
    return employeeEntityIdsByUser.get(userId)?.has(legalEntityId) ?? false;
  };

  const standingChannels = chatChannels.filter((c) => {
    const saverRole = roleByUserId.get(c.saved_by);
    return saverRole === 'owner' || saverRole === 'admin';
  });
  const standingPersonalIds = new Set(
    standingChannels.filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa').map((c) => c.id),
  );
  const orgAdminChannel =
    standingChannels.find((c) => c.kind === 'slack') ??
    standingChannels.find((c) => c.kind === 'telegram') ??
    null;

  const personalChannelByUser = new Map<string, string>();
  for (const link of chatLinks) {
    if (!standingPersonalIds.has(link.channel_id)) continue;
    const role = roleByUserId.get(link.user_id);
    if (role !== 'owner' && role !== 'admin' && role !== 'member') continue;
    if (!personalChannelByUser.has(link.user_id)) {
      personalChannelByUser.set(link.user_id, link.channel_id);
    }
  }

  const termByEmp = new Map(latestEmployments.map((t) => [t.employee_id, t]));
  const reviewByEmp = new Map(latestReviews.map((r) => [r.employee_id, r]));

  const evaluatedAll: EvaluatedProbationQueueItem[] = [];
  let day30Count = 0;
  let endWarningCount = 0;
  let overdueCount = 0;

  for (const emp of employees) {
    const term = termByEmp.get(emp.id);
    if (!term || term.probation_end_on === null) continue;

    const latestReview = reviewByEmp.get(emp.id);
    if (latestReview && (latestReview.decision === 'pass' || latestReview.decision === 'terminate')) {
      continue;
    }

    const effectiveFrom = iso(term.effective_from);
    const effectiveEndOn =
      latestReview?.decision === 'extend' && latestReview.extended_until
        ? iso(latestReview.extended_until)
        : iso(term.probation_end_on);

    const startCal = parseIsoCalendarDate(effectiveFrom);
    const endCal = parseIsoCalendarDate(effectiveEndOn);
    if (!startCal || !endCal) continue;

    const daysToEnd = diffCalendarDays(todayCal, endCal);
    const probationSpanDays = diffCalendarDays(startCal, endCal);

    let milestone: HrProbationMilestone | null = null;
    let milestoneDate = effectiveEndOn;
    let daysRemaining = daysToEnd;

    if (daysToEnd <= 0) {
      milestone = 'due_or_overdue';
      overdueCount += 1;
    } else if (daysToEnd <= args.horizonDays) {
      milestone = 'end_7d_warning';
      endWarningCount += 1;
    } else if (!latestReview && probationSpanDays > 35) {
      const day30Date = addCalendarDaysIso(effectiveFrom, 30);
      const day30Cal = day30Date ? parseIsoCalendarDate(day30Date) : null;
      if (day30Date && day30Cal && day30Date >= day30WindowStart && day30Date <= horizonEnd) {
        milestone = 'day_30_checkin';
        milestoneDate = day30Date;
        daysRemaining = diffCalendarDays(todayCal, day30Cal);
        day30Count += 1;
      }
    }

    if (milestone === null) continue;

    const activeManagerUserId =
      emp.department_archived_at === null ? (emp.manager_user_id ?? null) : null;
    let managerChannelId: string | null = null;
    if (activeManagerUserId !== null) {
      const mgrRole = roleByUserId.get(activeManagerUserId);
      if (
        (mgrRole === 'owner' || mgrRole === 'admin' || mgrRole === 'member') &&
        inLeScope(activeManagerUserId, emp.legal_entity_id)
      ) {
        managerChannelId = personalChannelByUser.get(activeManagerUserId) ?? null;
      }
    }

    evaluatedAll.push({
      managerChannelId,
      item: {
        employeeId: emp.id,
        employmentId: term.id,
        employeeCode: defaultEmployeeCode(emp.id) ?? emp.id.slice(0, 8).toUpperCase(),
        displayName: emp.display_name,
        departmentId: emp.department_id,
        departmentName: emp.department_name ?? null,
        legalEntityId: emp.legal_entity_id,
        effectiveFrom,
        probationEndOn: effectiveEndOn,
        milestone,
        milestoneDate,
        daysRemaining,
        managerUserId: activeManagerUserId,
        hasManagerChatOptIn: managerChannelId !== null,
      },
    });
  }

  evaluatedAll.sort((a, b) => {
    const rankDiff = PROBATION_MILESTONE_ORDER[a.item.milestone] - PROBATION_MILESTONE_ORDER[b.item.milestone];
    if (rankDiff !== 0) return rankDiff;
    const dateDiff = a.item.milestoneDate.localeCompare(b.item.milestoneDate);
    if (dateDiff !== 0) return dateDiff;
    const nameDiff = a.item.displayName.localeCompare(b.item.displayName, 'vi');
    if (nameDiff !== 0) return nameDiff;
    return a.item.employeeId.localeCompare(b.item.employeeId);
  });

  const filtered =
    args.milestone !== undefined
      ? evaluatedAll.filter((entry) => entry.item.milestone === args.milestone)
      : evaluatedAll;
  const bounded = filtered.slice(0, PROBATION_QUEUE_MAX);

  return {
    dateVn,
    tenantSlug: tenantRow?.slug ?? null,
    orgAdminChannelId: orgAdminChannel?.id ?? null,
    evaluatedItems: bounded,
    view: {
      totalPending: evaluatedAll.length,
      day30Count,
      endWarningCount,
      overdueCount,
      adminChannelReady: orgAdminChannel !== null,
      items: bounded.map((entry) => entry.item),
    },
  };
}

export const probationDueQueue = defineQuery({
  name: 'hr.probation.due_queue',
  input: zHrProbationDueQueueQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.legalEntityId !== undefined ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null,
  auditDetail: (input) => ({
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
    horizon_days: `days_${input.horizonDays ?? 14}`,
  }),
  handler: async (ctx, input): Promise<HrProbationDueQueueView> => {
    userOf(ctx.actor);
    const parsed = zHrProbationDueQueueQuery.parse(input);
    const bundle = await loadProbationDueQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      horizonDays: parsed.horizonDays,
      now: new Date(),
    });
    return bundle.view;
  },
});

export const probationRemindersSend = defineCommand({
  name: 'hr.probation.reminders.send',
  input: zHrProbationRemindersSend,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'org_id',
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx, input): Promise<HrProbationRemindersResult> => {
    userOf(ctx.actor);
    const parsed = zHrProbationRemindersSend.parse(input);
    const bundle = await loadProbationDueQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.employeeIds !== undefined ? { employeeIds: parsed.employeeIds } : {}),
      horizonDays: parsed.horizonDays,
      now: ctx.now,
    });

    interface PlannedDelivery {
      employeeId: string;
      milestone: HrProbationMilestone;
      milestoneDate: string;
      channelId: string;
      recipientUserId: string | null;
      dedupeKey: string;
      deepLinkPath: string;
      summaryMetaJson: string;
    }

    const planned: PlannedDelivery[] = [];
    const skippedItems: HrProbationReminderDispatchItem[] = [];
    let skippedNoChannelCount = 0;
    let skippedRefusedCount = 0;

    for (const entry of bundle.evaluatedItems) {
      const { item, managerChannelId } = entry;
      const targetChannelId = managerChannelId ?? bundle.orgAdminChannelId;
      const recipientUserId = managerChannelId !== null ? item.managerUserId : null;

      if (!targetChannelId) {
        skippedNoChannelCount += 1;
        skippedItems.push({
          employeeId: item.employeeId,
          milestone: item.milestone,
          milestoneDate: item.milestoneDate,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: true,
        });
        continue;
      }

      const deepLinkPath = buildHrDeepLinkPath(
        bundle.tenantSlug,
        `/hr/employees?employeeId=${item.employeeId}&tab=probation`,
      );
      if (!deepLinkPath) {
        throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
      }

      const dedupeKey = `prob_rem:${item.employeeId}:${item.milestone}:${item.milestoneDate}`;
      const summaryMetaResult = buildProbationReminderMeta(item);
      if (!summaryMetaResult.ok) {
        // Fail closed per item: skip and record the refusal without aborting the rest of the org batch.
        skippedRefusedCount += 1;
        skippedItems.push({
          employeeId: item.employeeId,
          milestone: item.milestone,
          milestoneDate: item.milestoneDate,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: false,
          skippedRefused: true,
          skipCode: summaryMetaResult.code,
        });
        continue;
      }

      planned.push({
        employeeId: item.employeeId,
        milestone: item.milestone,
        milestoneDate: item.milestoneDate,
        channelId: targetChannelId,
        recipientUserId,
        dedupeKey,
        deepLinkPath,
        summaryMetaJson: JSON.stringify(summaryMetaResult.value),
      });
    }

    const queuedKeys = new Set<string>();
    const existingKeys = new Set<string>();

    if (planned.length > 0) {
      if (parsed.dryRun) {
        const existingRows = await ctx.trx
          .selectFrom('ludy_hr.chat_delivery')
          .select(['dedupe_key'])
          .where('org_id', '=', ctx.orgId)
          .where(
            'dedupe_key',
            'in',
            planned.map((p) => p.dedupeKey),
          )
          .execute();
        for (const r of existingRows) {
          existingKeys.add(r.dedupe_key);
        }
      } else {
        const insertedRows = await ctx.trx
          .insertInto('ludy_hr.chat_delivery')
          .values(
            planned.map((p) => ({
              org_id: ctx.orgId,
              channel_id: p.channelId,
              recipient_user_id: p.recipientUserId,
              kind: 'probation_milestone_reminder',
              dedupe_key: p.dedupeKey,
              deep_link_path: p.deepLinkPath,
              summary_meta: p.summaryMetaJson,
              status: 'queued' as const,
            })),
          )
          .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
          .returning(['dedupe_key'])
          .execute();
        for (const r of insertedRows) {
          queuedKeys.add(r.dedupe_key);
        }
      }
    }

    const itemKey = (employeeId: string, milestone: HrProbationMilestone, milestoneDate: string) =>
      `${employeeId}:${milestone}:${milestoneDate}`;
    const resultByItem = new Map<string, HrProbationReminderDispatchItem>();
    let queuedCount = 0;
    let deduplicatedCount = 0;

    for (const p of planned) {
      const wasQueued = !parsed.dryRun && queuedKeys.has(p.dedupeKey);
      const isDeduplicated = parsed.dryRun ? existingKeys.has(p.dedupeKey) : !wasQueued;
      if (wasQueued) queuedCount += 1;
      if (isDeduplicated) deduplicatedCount += 1;
      resultByItem.set(itemKey(p.employeeId, p.milestone, p.milestoneDate), {
        employeeId: p.employeeId,
        milestone: p.milestone,
        milestoneDate: p.milestoneDate,
        queuedChannels: wasQueued ? 1 : 0,
        deduplicated: isDeduplicated,
        skippedNoChannel: false,
      });
    }
    for (const s of skippedItems) {
      resultByItem.set(itemKey(s.employeeId, s.milestone, s.milestoneDate), s);
    }

    const items = bundle.evaluatedItems.map(
      (entry) => resultByItem.get(itemKey(entry.item.employeeId, entry.item.milestone, entry.item.milestoneDate))!,
    );

    ctx.audit({
      dateVn: bundle.dateVn,
      dryRun: parsed.dryRun,
      horizonDays: parsed.horizonDays,
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      candidatesCount: bundle.evaluatedItems.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount,
      skippedRefusedCount,
    });

    return {
      dryRun: parsed.dryRun,
      dateVn: bundle.dateVn,
      candidatesCount: bundle.evaluatedItems.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount,
      skippedRefusedCount,
      items,
    };
  },
});

export function probationDaysLeftBucket(daysLeft: number): HrProbationDaysLeftBucket {
  if (daysLeft <= 0) return 'overdue';
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 14) return 'd14';
  if (daysLeft <= 30) return 'd30';
  return 'd60';
}

export function contractDaysLeftBucket(daysLeft: number): HrContractDaysLeftBucket {
  if (daysLeft <= 0) return 'overdue';
  if (daysLeft <= 7) return 'd7';
  if (daysLeft <= 15) return 'd15';
  return 'd30';
}

// Read-only, strictly non-PII query backing Ludy Flows HR lifecycle triggers (#13754).
// Returns IDs, legal_entity_id, dates, days-left bucket, and Art. 20(2) term sequence ONLY
// (zero names, zero salary, zero CCCD, zero BHXH, zero bank account numbers).
export const flowLifecycleCandidates = defineQuery({
  name: 'hr.flow.lifecycle_candidates',
  input: zHrFlowLifecycleCandidatesInput,
  access: MANAGERS,
  target: (input) =>
    input.legalEntityId !== undefined && input.legalEntityId !== null
      ? { type: 'kernel.legal_entity', id: input.legalEntityId }
      : null,
  auditDetail: (input) => ({
    kind: input.kind,
    horizon_days: `days_${input.horizonDays ?? (input.kind === 'probation' ? 60 : 30)}`,
  }),
  handler: async (ctx, input): Promise<HrFlowLifecycleCandidate[]> => {
    userOf(ctx.actor);
    const parsed = zHrFlowLifecycleCandidatesInput.parse(input);
    if (parsed.legalEntityId !== undefined && parsed.legalEntityId !== null) {
      const entity = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parsed.legalEntityId)
        .executeTakeFirst();
      if (!entity) {
        throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
      }
      await assertLegalEntityAllowed(ctx, entity.id);
    }

    const todayIso = vietnamToday();
    const todayCal = parseIsoCalendarDate(todayIso);
    if (!todayCal) {
      throw new DomainError('INTERNAL', 500, 'Lỗi xử lý ngày hệ thống');
    }
    const horizonDays = parsed.horizonDays ?? (parsed.kind === 'probation' ? 60 : 30);
    const horizonEndIso = addCalendarDaysIso(todayIso, horizonDays);
    if (!horizonEndIso) {
      throw new DomainError('INTERNAL', 500, 'Lỗi xử lý ngày hệ thống');
    }

    // Keyset-paginate active employees in bounded batches so eligible candidates past the first
    // 500 UUIDs are never silently dropped (matching the SQL snapshot used by live sweeps).
    const batchSize = 500;
    const maxBatches = 20;
    let lastEmployeeId: string | null = null;
    const out: HrFlowLifecycleCandidate[] = [];

    for (let batch = 0; batch < maxBatches; batch += 1) {
      let empQuery = ctx.trx
        .selectFrom('ludy_hr.payroll_employee as e')
        .select(['e.id', 'e.legal_entity_id'])
        .where('e.org_id', '=', ctx.orgId)
        .where('e.status', '=', 'active')
        .where('e.erased_at', 'is', null)
        .where(legalEntityScopeSql('e.legal_entity_id'))
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('ludy_hr.payroll_employment as pe')
              .select('pe.id')
              .whereRef('pe.org_id', '=', 'e.org_id')
              .whereRef('pe.employee_id', '=', 'e.id')
              .where('pe.effective_from', '<=', todayIso)
              .where(
                parsed.kind === 'probation'
                  ? eb('pe.probation_end_on', 'is not', null)
                  : eb('pe.contract_type', '=', 'fixed_term'),
              ),
          ),
        );
      if (parsed.legalEntityId !== undefined && parsed.legalEntityId !== null) {
        empQuery = empQuery.where('e.legal_entity_id', '=', parsed.legalEntityId);
      }
      if (lastEmployeeId !== null) {
        empQuery = empQuery.where('e.id', '>', lastEmployeeId);
      }
      const employees = await empQuery.orderBy('e.id', 'asc').limit(batchSize).execute();
      if (employees.length === 0) break;

      const employeeIds = employees.map((e) => e.id);
      const [employmentRows, reviewRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select([
            'id',
            'employee_id',
            'effective_from',
            'contract_type',
            'contract_form',
            'term_months',
            'contract_end_on',
            'fixed_term_sequence',
            'probation_end_on',
            'created_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.probation_review')
          .distinctOn('employee_id')
          .select([
            'employee_id',
            'decision',
            'extended_until',
            'probation_end_on',
            'period_start',
            'period_end',
            'decided_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('employee_id', 'asc')
          .orderBy('decided_at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute(),
      ]);

      const rowsByEmp = new Map<string, typeof employmentRows>();
      for (const row of employmentRows) {
        const bucket = rowsByEmp.get(row.employee_id) ?? [];
        bucket.push(row);
        rowsByEmp.set(row.employee_id, bucket);
      }
      const reviewByEmp = new Map(reviewRows.map((r) => [r.employee_id, r]));

      for (const emp of employees) {
        const empTerms = rowsByEmp.get(emp.id) ?? [];
        const activeTerms = empTerms.filter((t) => iso(t.effective_from) <= todayIso);
        const futureTerms = empTerms.filter((t) => iso(t.effective_from) > todayIso);
        const latest = activeTerms[activeTerms.length - 1];
        if (!latest) continue;

        const termsCreatedAsc = activeTerms.map((t) => ({
          effectiveFrom: iso(t.effective_from),
          probationEndOn: t.probation_end_on === null ? null : iso(t.probation_end_on),
          createdAt: t.created_at instanceof Date ? t.created_at.toISOString() : String(t.created_at),
        }));
        const rawReview = reviewByEmp.get(emp.id);
        const activeReview = isProbationReviewStillActive(rawReview, termsCreatedAsc)
          ? rawReview
          : undefined;

        const effectiveFrom = iso(latest.effective_from);
        if (parsed.kind === 'probation') {
          if (latest.probation_end_on === null) continue;
          if (activeReview && (activeReview.decision === 'pass' || activeReview.decision === 'terminate')) {
            continue;
          }
          const dueDate =
            activeReview?.decision === 'extend' && activeReview.extended_until
              ? iso(activeReview.extended_until)
              : iso(latest.probation_end_on);
          if (dueDate > horizonEndIso) continue;
          const convertedFuture = futureTerms.some(
            (fut) => fut.probation_end_on === null && iso(fut.effective_from) > dueDate,
          );
          if (convertedFuture) continue;
          const dueCal = parseIsoCalendarDate(dueDate);
          if (!dueCal) continue;
          const daysLeft = diffCalendarDays(todayCal, dueCal);
          out.push(
            zHrFlowLifecycleCandidate.parse({
              employeeId: emp.id,
              employmentId: latest.id,
              legalEntityId: emp.legal_entity_id,
              effectiveFrom,
              dueDate,
              daysLeft,
              daysLeftBucket: probationDaysLeftBucket(daysLeft),
              contractType: latest.contract_type as 'indefinite' | 'fixed_term' | 'none',
              termMonths: latest.term_months,
              fixedTermSequence: latest.fixed_term_sequence,
              consecutiveFixedTermCount: 0,
              latestProbationDecision: (activeReview?.decision as 'pass' | 'extend' | 'terminate' | undefined) ?? null,
              art20CapReached: false,
            }),
          );
        } else {
          if (latest.contract_type !== 'fixed_term') continue;
          if (activeReview?.decision === 'terminate') continue;
          const rawEnd = latest.contract_end_on ? iso(latest.contract_end_on) : null;
          const dueDate =
            rawEnd ??
            (latest.term_months !== null
              ? deriveFixedTermEndDateIso(effectiveFrom, latest.term_months)
              : null);
          if (!dueDate || dueDate > horizonEndIso) continue;
          const renewedFuture = futureTerms.some((fut) => {
            const futStart = iso(fut.effective_from);
            if (fut.contract_type === 'indefinite' || futStart > dueDate) return true;
            const futEnd = fut.contract_end_on
              ? iso(fut.contract_end_on)
              : fut.contract_type === 'fixed_term' && fut.term_months !== null
                ? deriveFixedTermEndDateIso(futStart, fut.term_months)
                : null;
            return futEnd !== null && futEnd > dueDate;
          });
          if (renewedFuture) continue;
          const dueCal = parseIsoCalendarDate(dueDate);
          if (!dueCal) continue;
          const daysLeft = diffCalendarDays(todayCal, dueCal);
          const art20 = analyzeContractRenewalHistory(
            activeTerms.map((t) => ({
              effectiveFrom: iso(t.effective_from),
              contractType: t.contract_type as 'indefinite' | 'fixed_term' | 'none',
              contractForm: (t.contract_form as 'written' | 'electronic' | 'oral' | null) ?? null,
              termMonths: t.term_months,
              contractEndOn: t.contract_end_on ? iso(t.contract_end_on) : null,
              fixedTermSequence: t.fixed_term_sequence,
              probationEndOn: t.probation_end_on ? iso(t.probation_end_on) : null,
            })),
          );
          out.push(
            zHrFlowLifecycleCandidate.parse({
              employeeId: emp.id,
              employmentId: latest.id,
              legalEntityId: emp.legal_entity_id,
              effectiveFrom,
              dueDate,
              daysLeft,
              daysLeftBucket: contractDaysLeftBucket(daysLeft),
              contractType: latest.contract_type as 'indefinite' | 'fixed_term' | 'none',
              termMonths: latest.term_months,
              fixedTermSequence: latest.fixed_term_sequence ?? (art20.consecutiveFixedTermCount || 1),
              consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
              latestProbationDecision: null,
              art20CapReached: art20.mustConvertToIndefinite,
            }),
          );
        }
      }

      if (employees.length < batchSize) break;
      lastEmployeeId = employees[employees.length - 1]!.id;
    }

    out.sort((a, b) => {
      const dueCmp = a.dueDate.localeCompare(b.dueDate);
      if (dueCmp !== 0) return dueCmp;
      return a.employeeId.localeCompare(b.employeeId);
    });
    return out.slice(0, parsed.limit);
  },
});

export const hrProbationCommands = [probationBriefAudit, probationDecide, probationRemindersSend];
export const hrProbationQueries = [
  probationPreview,
  probationBriefRead,
  probationAiStatus,
  probationList,
  probationDueQueue,
  flowLifecycleCandidates,
];
