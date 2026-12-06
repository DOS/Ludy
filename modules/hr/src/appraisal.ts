// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 13A (#6740, S13-1): Lightweight 3-step SME performance appraisal cycle
// (`review_cycle` & `review_participant`): Self -> Manager/HR -> Owner/Admin Final.
// Zero auto-rating, zero auto-promotion, zero auto-wage mutation.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { memberProfiles } from '@ludy/kernel';
import {
  auditValue,
  tableWrite,
  zHrAppraisalCycleCreate,
  zHrAppraisalCycleSetStatus,
  zHrAppraisalCyclesListAsk,
  zHrAppraisalFinalize,
  zHrAppraisalListAsk,
  zHrAppraisalManagerSubmit,
  zHrAppraisalSelfSubmit,
  zHrReviewDraftAsk,
  zHrReviewDraftAudit,
  type HrAppraisalCycleCounts,
  type HrAppraisalCycleView,
  type HrAppraisalCyclesListResult,
  type HrAppraisalEvidenceSummary,
  type HrAppraisalListResult,
  type HrAppraisalOkrFact,
  type HrAppraisalParticipantView,
  type HrAppraisalProjectTaskFact,
  type HrAppraisalRecognitionFact,
  type HrReviewCycleStatus,
  type HrReviewDraftAiState,
  type HrReviewFinalOutcome,
  type HrReviewRatingBand,
  type HrReviewStepStatus,
  type ProjectMemberCompletedTasksResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, memberLabel, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { computeKrProgressPct, computeObjectiveProgressPct } from './okr.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { assertNotSelfApprover, resolveSelfEmployee, STAFF_ROLES } from './self-helpers.ts';

const REVIEW_PARTICIPANT_TABLE = hrManifest.tables.ludy_hr.review_participant;

const cycleNotFound = () =>
  new DomainError('HR_REVIEW_CYCLE_NOT_FOUND', 404, 'Không tìm thấy kỳ đánh giá nhân sự này');
const participantNotFound = () =>
  new DomainError('HR_REVIEW_PARTICIPANT_NOT_FOUND', 404, 'Không tìm thấy hồ sơ đánh giá nhân sự này');
const cycleClosedErr = () =>
  new DomainError('HR_REVIEW_CYCLE_CLOSED', 409, 'Kỳ đánh giá đã đóng, không thể thay đổi thêm');
const cycleNotOpenErr = () =>
  new DomainError('HR_REVIEW_CYCLE_NOT_OPEN', 409, 'Kỳ đánh giá chưa ở trạng thái đang mở');
const finalizedImmutableErr = () =>
  new DomainError('HR_REVIEW_FINALIZED_IMMUTABLE', 409, 'Đánh giá đã chốt kết quả cuối cùng, không thể chỉnh sửa');
const invalidStepErr = (message: string) =>
  new DomainError('HR_REVIEW_INVALID_STEP', 409, message);

export interface HrAppraisalReviewDraftSource {
  participantId: string;
  periodLabel: string;
  okrQuarter: string | null;
  departmentLabel: string | null;
  jobTitle: string | null;
  selfRatingBand: HrReviewRatingBand | null;
  selfSummary: string | null;
  selfHighlights: string | null;
  selfChallenges: string | null;
  okrItems: Array<{
    label: string;
    title: string;
    progressPct: string;
  }>;
  recognitionCount: number;
  kudosCount: number;
  activeDisciplineCount: number;
  completedProjectTasks: Array<{
    label: string;
    title: string;
    projectName: string | null;
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface RawCycleRow {
  id: string;
  legal_entity_id: string;
  title: string;
  period_label: string;
  okr_quarter: string | null;
  starts_on: Date | string;
  ends_on: Date | string;
  self_due_on: Date | string | null;
  manager_due_on: Date | string | null;
  status: HrReviewCycleStatus;
  created_by: string | null;
  closed_by: string | null;
  closed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RawParticipantRow {
  id: string;
  legal_entity_id: string;
  cycle_id: string;
  cycle_title: string;
  period_label: string;
  okr_quarter: string | null;
  cycle_status: HrReviewCycleStatus;
  starts_on: Date | string;
  ends_on: Date | string;
  self_due_on: Date | string | null;
  manager_due_on: Date | string | null;
  employee_id: string;
  employee_name: string;
  employee_user_id: string | null;
  department_id: string | null;
  department_name: string | null;
  job_title: string | null;
  step_status: HrReviewStepStatus;
  self_summary: string | null;
  self_highlights: string | null;
  self_challenges: string | null;
  self_rating_band: HrReviewRatingBand | null;
  self_submitted_at: Date | string | null;
  manager_summary: string | null;
  manager_strengths: string | null;
  manager_growth: string | null;
  manager_rating_band: HrReviewRatingBand | null;
  manager_submitted_at: Date | string | null;
  final_rating_band: HrReviewRatingBand | null;
  final_outcome: HrReviewFinalOutcome | null;
  final_note: string | null;
  linked_okr_objective_ids: string[];
  linked_recognition_ids: string[];
  finalized_by: string | null;
  finalized_at: Date | string | null;
  erased_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function isoTs(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoTsNullable(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return isoTs(value);
}

function uniqueIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubEmployeeNameForPrompt(text: string | null, displayName: string): string | null {
  if (!text) return null;
  let out = text;
  const full = displayName.trim();
  const tokens = [
    ...(full.length > 1 ? [full] : []),
    ...full
      .split(/\s+/u)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2),
  ].sort((a, b) => b.length - a.length);
  for (const tok of tokens) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(tok)}(?![\\p{L}\\p{N}])`, 'giu');
    out = out.replace(re, 'E1');
  }
  return out;
}

function extractForbiddenNames(displayName: string): string[] {
  const names = new Set<string>();
  const trimmed = displayName.trim();
  if (trimmed.length > 1) names.add(trimmed);
  for (const part of trimmed.split(/\s+/u)) {
    const p = part.trim();
    if (p.length >= 2) names.add(p);
  }
  return [...names];
}

function emptyCounts(): HrAppraisalCycleCounts {
  return {
    total: 0,
    pendingSelf: 0,
    pendingManager: 0,
    pendingFinal: 0,
    finalized: 0,
  };
}

function toCycleView(row: RawCycleRow, counts: HrAppraisalCycleCounts): HrAppraisalCycleView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    title: row.title,
    periodLabel: row.period_label,
    okrQuarter: row.okr_quarter,
    startsOn: iso(row.starts_on),
    endsOn: iso(row.ends_on),
    selfDueOn: row.self_due_on ? iso(row.self_due_on) : null,
    managerDueOn: row.manager_due_on ? iso(row.manager_due_on) : null,
    status: row.status,
    createdBy: row.created_by,
    closedBy: row.closed_by,
    closedAt: isoTsNullable(row.closed_at),
    createdAt: isoTs(row.created_at),
    updatedAt: isoTs(row.updated_at),
    counts,
  };
}

async function loadCycleCountsMap(
  trx: QueryContext['trx'],
  orgId: string,
  cycleIds: readonly string[],
): Promise<Map<string, HrAppraisalCycleCounts>> {
  const map = new Map<string, HrAppraisalCycleCounts>();
  if (cycleIds.length === 0) return map;
  const rows = await trx
    .selectFrom('ludy_hr.review_participant')
    .select(['cycle_id', 'step_status'])
    .where('org_id', '=', orgId)
    .where('cycle_id', 'in', [...cycleIds])
    .execute();
  for (const row of rows) {
    let counts = map.get(row.cycle_id);
    if (!counts) {
      counts = emptyCounts();
      map.set(row.cycle_id, counts);
    }
    counts.total += 1;
    if (row.step_status === 'pending_self') counts.pendingSelf += 1;
    else if (row.step_status === 'pending_manager') counts.pendingManager += 1;
    else if (row.step_status === 'pending_final') counts.pendingFinal += 1;
    else if (row.step_status === 'finalized') counts.finalized += 1;
  }
  return map;
}

async function enrollCycleParticipants(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  cycleId: string,
  requestedEmployeeIds?: readonly string[],
): Promise<number> {
  let empQuery = trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'department_id', 'status', 'erased_at'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('erased_at', 'is', null);

  const uniqueRequested = uniqueIds(requestedEmployeeIds);
  if (uniqueRequested.length > 0) {
    empQuery = empQuery.where('id', 'in', uniqueRequested);
  } else {
    empQuery = empQuery.where('status', '=', 'active');
  }

  const employees = await empQuery.orderBy('display_name', 'asc').execute();
  if (uniqueRequested.length > 0 && employees.length !== uniqueRequested.length) {
    throw new DomainError(
      'HR_REVIEW_INVALID_EMPLOYEE',
      409,
      'Có nhân viên không tồn tại, đã xóa dữ liệu hoặc thuộc pháp nhân khác',
    );
  }
  if (employees.length === 0) return 0;

  const existingRows = await trx
    .selectFrom('ludy_hr.review_participant')
    .select('employee_id')
    .where('org_id', '=', orgId)
    .where('cycle_id', '=', cycleId)
    .execute();
  const existingSet = new Set(existingRows.map((r) => r.employee_id));
  const toInsert = employees.filter((e) => !existingSet.has(e.id));
  if (toInsert.length === 0) return 0;

  await trx
    .insertInto('ludy_hr.review_participant')
    .values(
      toInsert.map((e) => ({
        org_id: orgId,
        legal_entity_id: e.legal_entity_id,
        cycle_id: cycleId,
        employee_id: e.id,
        department_id: e.department_id,
        step_status: 'pending_self' as const,
      })),
    )
    .execute();

  return toInsert.length;
}

async function loadRawParticipantRows(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    participantId?: string;
    cycleId?: string;
    employeeId?: string;
    stepStatus?: HrReviewStepStatus | 'all';
    limit: number;
  },
): Promise<RawParticipantRow[]> {
  let query = trx
    .selectFrom('ludy_hr.review_participant as rp')
    .innerJoin('ludy_hr.review_cycle as c', (j) =>
      j.onRef('c.org_id', '=', 'rp.org_id').onRef('c.id', '=', 'rp.cycle_id'),
    )
    .leftJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'rp.org_id').onRef('e.id', '=', 'rp.employee_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'rp.org_id').onRef('d.id', '=', 'rp.department_id'),
    )
    .select([
      'rp.id',
      'rp.legal_entity_id',
      'rp.cycle_id',
      'c.title as cycle_title',
      'c.period_label',
      'c.okr_quarter',
      'c.status as cycle_status',
      'c.starts_on',
      'c.ends_on',
      'c.self_due_on',
      'c.manager_due_on',
      'rp.employee_id',
      'e.display_name as employee_name',
      'e.user_id as employee_user_id',
      'rp.department_id',
      'd.name as department_name',
      'e.job_title',
      'rp.step_status',
      'rp.self_summary',
      'rp.self_highlights',
      'rp.self_challenges',
      'rp.self_rating_band',
      'rp.self_submitted_at',
      'rp.manager_summary',
      'rp.manager_strengths',
      'rp.manager_growth',
      'rp.manager_rating_band',
      'rp.manager_submitted_at',
      'rp.final_rating_band',
      'rp.final_outcome',
      'rp.final_note',
      'rp.linked_okr_objective_ids',
      'rp.linked_recognition_ids',
      'rp.finalized_by',
      'rp.finalized_at',
      'rp.erased_at',
      'rp.created_at',
      'rp.updated_at',
    ])
    .where('rp.org_id', '=', orgId);

  if (filters.participantId) query = query.where('rp.id', '=', filters.participantId);
  if (filters.cycleId) query = query.where('rp.cycle_id', '=', filters.cycleId);
  if (filters.employeeId) query = query.where('rp.employee_id', '=', filters.employeeId);
  if (filters.stepStatus && filters.stepStatus !== 'all') {
    query = query.where('rp.step_status', '=', filters.stepStatus);
  }

  const [rawRows, visibleRes] = await Promise.all([
    query
      .orderBy('c.starts_on', 'desc')
      .orderBy('e.display_name', 'asc')
      .limit(filters.limit)
      .execute(),
    sql<{ id: string; display_name: string; job_title: string | null }>`
      SELECT id, display_name, job_title
        FROM ludy_hr.okr_visible_employees(${orgId}::uuid)
    `.execute(trx),
  ]);

  const visibleById = new Map(visibleRes.rows.map((v) => [v.id, v]));
  return rawRows.map((r) => {
    const visible = visibleById.get(r.employee_id);
    return {
      ...r,
      employee_name: r.employee_name ?? visible?.display_name ?? 'Nhân viên',
      employee_user_id: r.employee_user_id ?? null,
      job_title: r.job_title ?? visible?.job_title ?? null,
    } as RawParticipantRow;
  });
}

async function hydrateEvidenceMap(
  ctx: QueryContext,
  rows: readonly RawParticipantRow[],
  options: { includeTasks: boolean },
): Promise<Map<string, HrAppraisalEvidenceSummary>> {
  const map = new Map<string, HrAppraisalEvidenceSummary>();
  if (rows.length === 0) return map;

  const employeeIds = uniqueIds(rows.map((r) => r.employee_id));
  const [okrObjs, recogRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.okr_objective')
      .select(['id', 'owner_employee_id', 'title', 'quarter', 'scope', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_employee_id', 'in', employeeIds)
      .where('status', '<>', 'archived')
      .orderBy('quarter', 'desc')
      .orderBy('created_at', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.employee_recognition_discipline')
      .select(['id', 'employee_id', 'entry_kind', 'title', 'issued_on', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', employeeIds)
      .where('status', '=', 'active')
      .orderBy('issued_on', 'desc')
      .orderBy('created_at', 'desc')
      .execute(),
  ]);

  const okrIds = okrObjs.map((o) => o.id);
  const krRows =
    okrIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.okr_key_result')
          .select(['objective_id', 'metric_type', 'current_value', 'target_value', 'progress_pct'])
          .where('org_id', '=', ctx.orgId)
          .where('objective_id', 'in', okrIds)
          .execute()
      : [];

  const krsByObj = new Map<string, Array<{ progressPct: string }>>();
  for (const kr of krRows) {
    const list = krsByObj.get(kr.objective_id) ?? [];
    const pct =
      kr.progress_pct !== null && kr.progress_pct !== undefined
        ? String(money(kr.progress_pct).toDecimalPlaces(2).toFixed()).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1')
        : computeKrProgressPct(kr.metric_type, String(kr.current_value), String(kr.target_value));
    list.push({ progressPct: pct });
    krsByObj.set(kr.objective_id, list);
  }

  const okrsByEmp = new Map<string, HrAppraisalOkrFact[]>();
  for (const obj of okrObjs) {
    if (!obj.owner_employee_id) continue;
    const list = okrsByEmp.get(obj.owner_employee_id) ?? [];
    list.push({
      objectiveId: obj.id,
      title: obj.title,
      quarter: obj.quarter,
      scope: obj.scope,
      status: obj.status,
      progressPct: computeObjectiveProgressPct(krsByObj.get(obj.id) ?? []),
    });
    okrsByEmp.set(obj.owner_employee_id, list);
  }

  const recogsByEmp = new Map<
    string,
    {
      items: HrAppraisalRecognitionFact[];
      recognitionCount: number;
      kudosCount: number;
      activeDisciplineCount: number;
    }
  >();
  for (const rec of recogRows) {
    let bucket = recogsByEmp.get(rec.employee_id);
    if (!bucket) {
      bucket = { items: [], recognitionCount: 0, kudosCount: 0, activeDisciplineCount: 0 };
      recogsByEmp.set(rec.employee_id, bucket);
    }
    if (rec.entry_kind === 'discipline') {
      bucket.activeDisciplineCount += 1;
    } else {
      if (rec.entry_kind === 'recognition') bucket.recognitionCount += 1;
      else if (rec.entry_kind === 'kudos') bucket.kudosCount += 1;
      bucket.items.push({
        id: rec.id,
        entryKind: rec.entry_kind,
        title: rec.title,
        issuedOn: iso(rec.issued_on),
      });
    }
  }

  const tasksByKey = new Map<
    string,
    { projectsAvailable: boolean; completedTasksCount: number; completedTasks: HrAppraisalProjectTaskFact[] }
  >();
  if (options.includeTasks) {
    const taskLookups = new Map<string, { userId: string; from: string; to: string }>();
    for (const row of rows) {
      if (row.erased_at !== null || !row.employee_user_id) continue;
      const from = iso(row.starts_on);
      const to = iso(row.ends_on);
      const key = `${row.employee_user_id}|${from}|${to}`;
      if (!taskLookups.has(key)) {
        taskLookups.set(key, { userId: row.employee_user_id, from, to });
      }
    }
    const entries = [...taskLookups.entries()].slice(0, 30);
    await Promise.all(
      entries.map(async ([key, arg]) => {
        try {
          const res = await ctx.query<ProjectMemberCompletedTasksResult>('projects.member_completed_tasks', {
            userId: arg.userId,
            from: arg.from,
            to: arg.to,
            limit: 25,
          });
          if (res.status === 'ok') {
            tasksByKey.set(key, {
              projectsAvailable: true,
              completedTasksCount: res.value.totalCount,
              completedTasks: res.value.tasks,
            });
          } else {
            tasksByKey.set(key, {
              projectsAvailable: false,
              completedTasksCount: 0,
              completedTasks: [],
            });
          }
        } catch (err: unknown) {
          if (err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN')) {
            tasksByKey.set(key, {
              projectsAvailable: false,
              completedTasksCount: 0,
              completedTasks: [],
            });
          } else {
            throw err;
          }
        }
      }),
    );
  }

  for (const row of rows) {
    if (row.erased_at !== null) {
      map.set(row.id, {
        okrQuarter: row.okr_quarter,
        okrs: [],
        recognitions: [],
        recognitionCount: 0,
        kudosCount: 0,
        activeDisciplineCount: 0,
        projectsAvailable: false,
        completedTasksCount: 0,
        completedTasks: [],
      });
      continue;
    }

    const empOkrs = okrsByEmp.get(row.employee_id) ?? [];
    const filteredOkrs = row.okr_quarter
      ? empOkrs.filter((o) => o.quarter === row.okr_quarter)
      : empOkrs;
    const recBucket = recogsByEmp.get(row.employee_id);
    const taskKey = row.employee_user_id
      ? `${row.employee_user_id}|${iso(row.starts_on)}|${iso(row.ends_on)}`
      : null;
    const taskData = taskKey ? tasksByKey.get(taskKey) : undefined;

    map.set(row.id, {
      okrQuarter: row.okr_quarter,
      okrs: filteredOkrs.slice(0, 20),
      recognitions: (recBucket?.items ?? []).slice(0, 20),
      recognitionCount: recBucket?.recognitionCount ?? 0,
      kudosCount: recBucket?.kudosCount ?? 0,
      activeDisciplineCount: recBucket?.activeDisciplineCount ?? 0,
      projectsAvailable: taskData?.projectsAvailable ?? false,
      completedTasksCount: taskData?.completedTasksCount ?? 0,
      completedTasks: taskData?.completedTasks ?? [],
    });
  }

  return map;
}

async function hydrateParticipantViews(
  ctx: QueryContext,
  rows: readonly RawParticipantRow[],
  options: { includeTasks: boolean },
): Promise<HrAppraisalParticipantView[]> {
  if (rows.length === 0) return [];
  const callerUserId = userOf(ctx.actor);

  const [memberRow, selfEmp, managedDepts, finalizerProfiles, evidenceMap] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', callerUserId)
      .executeTakeFirstOrThrow(),
    resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId),
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('manager_user_id', '=', callerUserId)
      .where('archived_at', 'is', null)
      .execute(),
    (() => {
      const ids = uniqueIds(rows.map((r) => r.finalized_by).filter((v): v is string => v !== null));
      return ids.length > 0 ? memberProfiles(ctx.trx, ids) : Promise.resolve(new Map());
    })(),
    hydrateEvidenceMap(ctx, rows, options),
  ]);

  const role = memberRow.role as MemberRole;
  const isAdmin = role === 'owner' || role === 'admin';
  const managedDeptIds = new Set(managedDepts.map((d) => d.id));

  return rows.map((row) => {
    const isSelf = selfEmp?.id === row.employee_id;
    const isMgr = row.department_id !== null && managedDeptIds.has(row.department_id);
    const open = row.cycle_status === 'open' && row.erased_at === null;
    const canSelfSubmit = open && isSelf && row.step_status === 'pending_self';
    const canManagerSubmit =
      open &&
      !isSelf &&
      (isAdmin || isMgr) &&
      (row.step_status === 'pending_self' ||
        row.step_status === 'pending_manager' ||
        row.step_status === 'pending_final');
    const canFinalize = open && !isSelf && isAdmin && row.step_status === 'pending_final';

    const finalizer = row.finalized_by ? finalizerProfiles.get(row.finalized_by) : undefined;
    const evidence = evidenceMap.get(row.id) ?? {
      okrQuarter: row.okr_quarter,
      okrs: [],
      recognitions: [],
      recognitionCount: 0,
      kudosCount: 0,
      activeDisciplineCount: 0,
      projectsAvailable: false,
      completedTasksCount: 0,
      completedTasks: [],
    };

    return {
      id: row.id,
      legalEntityId: row.legal_entity_id,
      cycleId: row.cycle_id,
      cycleTitle: row.cycle_title,
      periodLabel: row.period_label,
      okrQuarter: row.okr_quarter,
      cycleStatus: row.cycle_status,
      startsOn: iso(row.starts_on),
      endsOn: iso(row.ends_on),
      selfDueOn: row.self_due_on ? iso(row.self_due_on) : null,
      managerDueOn: row.manager_due_on ? iso(row.manager_due_on) : null,
      employeeId: row.employee_id,
      employeeName: row.employee_name,
      departmentId: row.department_id,
      departmentName: row.department_name,
      jobTitle: row.job_title,
      stepStatus: row.step_status,
      selfSummary: row.self_summary,
      selfHighlights: row.self_highlights,
      selfChallenges: row.self_challenges,
      selfRatingBand: row.self_rating_band,
      selfSubmittedAt: isoTsNullable(row.self_submitted_at),
      managerSummary: row.manager_summary,
      managerStrengths: row.manager_strengths,
      managerGrowth: row.manager_growth,
      managerRatingBand: row.manager_rating_band,
      managerSubmittedAt: isoTsNullable(row.manager_submitted_at),
      finalRatingBand: row.final_rating_band,
      finalOutcome: row.final_outcome,
      finalNote: row.final_note,
      linkedOkrObjectiveIds: [...row.linked_okr_objective_ids],
      linkedRecognitionIds: [...row.linked_recognition_ids],
      finalizedBy: row.finalized_by,
      finalizedByName: finalizer ? memberLabel(finalizer) : null,
      finalizedAt: isoTsNullable(row.finalized_at),
      erasedAt: isoTsNullable(row.erased_at),
      createdAt: isoTs(row.created_at),
      updatedAt: isoTs(row.updated_at),
      canSelfSubmit,
      canManagerSubmit,
      canFinalize,
      evidence,
    };
  });
}

async function assertManagerOrAdminForParticipant(
  ctx: QueryContext,
  participant: RawParticipantRow,
): Promise<{ role: MemberRole }> {
  const callerUserId = userOf(ctx.actor);
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', callerUserId)
    .executeTakeFirstOrThrow();
  const role = member.role as MemberRole;
  if (role === 'viewer') {
    throw new DomainError('FORBIDDEN', 403, 'Người xem (viewer) không có quyền đánh giá nhân sự');
  }
  await assertNotSelfApprover(ctx.trx, ctx.orgId, callerUserId, role, participant.employee_id, false);
  if (role === 'owner' || role === 'admin') {
    return { role };
  }
  if (!participant.department_id) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban trực tiếp hoặc quản trị viên mới đánh giá được');
  }
  const dept = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['manager_user_id', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', participant.department_id)
    .executeTakeFirst();
  if (!dept || dept.archived_at !== null || dept.manager_user_id !== callerUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban trực tiếp hoặc quản trị viên mới đánh giá được');
  }
  return { role };
}

export const appraisalCyclesList = defineQuery({
  name: 'hr.appraisal.cycles.list',
  input: zHrAppraisalCyclesListAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAppraisalCyclesListResult> => {
    userOf(ctx.actor);
    const parsed = zHrAppraisalCyclesListAsk.parse(input);
    let q = ctx.trx
      .selectFrom('ludy_hr.review_cycle')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (parsed.legalEntityId) q = q.where('legal_entity_id', '=', parsed.legalEntityId);
    if (parsed.status !== 'all') q = q.where('status', '=', parsed.status);

    const rows = (await q
      .orderBy('starts_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(parsed.limit)
      .execute()) as RawCycleRow[];

    const countsMap = await loadCycleCountsMap(
      ctx.trx,
      ctx.orgId,
      rows.map((r) => r.id),
    );
    return {
      cycles: rows.map((r) => toCycleView(r, countsMap.get(r.id) ?? emptyCounts())),
    };
  },
});

export const appraisalCycleCreate = defineCommand({
  name: 'hr.appraisal.cycle.create',
  input: zHrAppraisalCycleCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_cycle', [
      'legal_entity_id',
      'title',
      'period_label',
      'okr_quarter',
      'starts_on',
      'ends_on',
      'self_due_on',
      'manager_due_on',
      'status',
      'created_by',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'legal_entity_id',
      'cycle_id',
      'employee_id',
      'department_id',
      'step_status',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAppraisalCycleView> => {
    const actorUserId = userOf(ctx.actor);
    const parsed = zHrAppraisalCycleCreate.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const initialStatus: HrReviewCycleStatus = parsed.openImmediately ? 'open' : 'draft';

    const inserted = (await ctx.trx
      .insertInto('ludy_hr.review_cycle')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        title: parsed.title,
        period_label: parsed.periodLabel,
        okr_quarter: parsed.okrQuarter ?? null,
        starts_on: parsed.startsOn,
        ends_on: parsed.endsOn,
        self_due_on: parsed.selfDueOn ?? null,
        manager_due_on: parsed.managerDueOn ?? null,
        status: initialStatus,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as RawCycleRow;

    let enrolledCount = 0;
    if ((parsed.employeeIds && parsed.employeeIds.length > 0) || parsed.openImmediately) {
      enrolledCount = await enrollCycleParticipants(
        ctx.trx,
        ctx.orgId,
        legalEntityId,
        inserted.id,
        parsed.employeeIds,
      );
    }

    ctx.audit({
      cycleId: inserted.id,
      legalEntityId,
      status: initialStatus,
      okrQuarter: parsed.okrQuarter ?? null,
      participantCount: enrolledCount,
    });

    const countsMap = await loadCycleCountsMap(ctx.trx, ctx.orgId, [inserted.id]);
    return toCycleView(inserted, countsMap.get(inserted.id) ?? emptyCounts());
  },
});

export const appraisalCycleSetStatus = defineCommand({
  name: 'hr.appraisal.cycle.set_status',
  input: zHrAppraisalCycleSetStatus,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.review_cycle', id: input.cycleId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_cycle', [
      'status',
      'closed_by',
      'closed_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'legal_entity_id',
      'cycle_id',
      'employee_id',
      'department_id',
      'step_status',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAppraisalCycleView> => {
    const actorUserId = userOf(ctx.actor);
    const parsed = zHrAppraisalCycleSetStatus.parse(input);

    const existing = (await ctx.trx
      .selectFrom('ludy_hr.review_cycle')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.cycleId)
      .executeTakeFirst()) as RawCycleRow | undefined;

    if (!existing) throw cycleNotFound();
    if (existing.status === 'closed') throw cycleClosedErr();

    let enrolledCount = 0;
    let updated = existing;

    if (parsed.status === 'open') {
      if (existing.status === 'draft') {
        updated = (await ctx.trx
          .updateTable('ludy_hr.review_cycle')
          .set({ status: 'open', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()) as RawCycleRow;
      }
      if (parsed.employeeIds && parsed.employeeIds.length > 0) {
        enrolledCount = await enrollCycleParticipants(
          ctx.trx,
          ctx.orgId,
          existing.legal_entity_id,
          existing.id,
          parsed.employeeIds,
        );
      } else {
        const currentParticipants = await ctx.trx
          .selectFrom('ludy_hr.review_participant')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('cycle_id', '=', existing.id)
          .limit(1)
          .execute();
        if (currentParticipants.length === 0) {
          enrolledCount = await enrollCycleParticipants(
            ctx.trx,
            ctx.orgId,
            existing.legal_entity_id,
            existing.id,
          );
        }
      }
    } else {
      updated = (await ctx.trx
        .updateTable('ludy_hr.review_cycle')
        .set({
          status: 'closed',
          closed_by: actorUserId,
          closed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow()) as RawCycleRow;
    }

    ctx.audit({
      cycleId: updated.id,
      fromStatus: existing.status,
      toStatus: updated.status,
      enrolledCount,
    });

    const countsMap = await loadCycleCountsMap(ctx.trx, ctx.orgId, [updated.id]);
    return toCycleView(updated, countsMap.get(updated.id) ?? emptyCounts());
  },
});

export const appraisalList = defineQuery({
  name: 'hr.appraisal.list',
  input: zHrAppraisalListAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAppraisalListResult> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrAppraisalListAsk.parse(input);
    const [memberRow, selfEmp, rows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .executeTakeFirstOrThrow(),
      resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId),
      loadRawParticipantRows(ctx.trx, ctx.orgId, {
        ...(parsed.cycleId ? { cycleId: parsed.cycleId } : {}),
        ...(parsed.employeeId ? { employeeId: parsed.employeeId } : {}),
        stepStatus: parsed.stepStatus,
        limit: parsed.limit,
      }),
    ]);

    const role = memberRow.role as 'owner' | 'admin' | 'member';
    const isAdmin = role === 'owner' || role === 'admin';
    let scopedRows = rows;
    if (parsed.scope === 'self') {
      scopedRows = selfEmp ? rows.filter((r) => r.employee_id === selfEmp.id) : [];
    } else if (parsed.scope === 'team') {
      scopedRows = selfEmp ? rows.filter((r) => r.employee_id !== selfEmp.id) : rows;
    }

    const participants = await hydrateParticipantViews(ctx, scopedRows, {
      includeTasks: isAdmin && scopedRows.length <= 30,
    });
    return {
      callerRole: role,
      selfEmployeeId: selfEmp?.id ?? null,
      participants,
    };
  },
});

export const appraisalSelfSubmit = defineCommand({
  name: 'hr.appraisal.self.submit',
  input: zHrAppraisalSelfSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.review_participant', id: input.participantId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'step_status',
      'self_summary',
      'self_highlights',
      'self_challenges',
      'self_rating_band',
      'self_submitted_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAppraisalParticipantView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrAppraisalSelfSubmit.parse(input);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);

    const existingList = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: parsed.participantId,
      limit: 1,
    });
    const existing = existingList[0];
    if (!existing) throw participantNotFound();
    if (!selfEmp || existing.employee_id !== selfEmp.id) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ được gửi tự đánh giá cho hồ sơ của chính mình');
    }
    if (existing.cycle_status !== 'open') throw cycleNotOpenErr();
    if (existing.erased_at !== null) throw finalizedImmutableErr();
    if (existing.step_status !== 'pending_self') {
      throw invalidStepErr('Tự đánh giá đã được gửi trước đó');
    }

    await ctx.trx
      .updateTable('ludy_hr.review_participant')
      .set({
        step_status: 'pending_manager',
        self_summary: parsed.selfSummary,
        self_highlights: parsed.selfHighlights ?? null,
        self_challenges: parsed.selfChallenges ?? null,
        self_rating_band: parsed.selfRatingBand,
        self_submitted_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      participantId: existing.id,
      cycleId: existing.cycle_id,
      employeeId: existing.employee_id,
      selfRatingBand: parsed.selfRatingBand,
      selfSummary: auditValue(REVIEW_PARTICIPANT_TABLE, 'self_summary', parsed.selfSummary),
    });

    const [memberRow, refreshed] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('role')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .executeTakeFirstOrThrow(),
      loadRawParticipantRows(ctx.trx, ctx.orgId, {
        participantId: existing.id,
        limit: 1,
      }),
    ]);
    const isAdmin = memberRow.role === 'owner' || memberRow.role === 'admin';
    const [view] = await hydrateParticipantViews(ctx, refreshed, { includeTasks: isAdmin });
    return view!;
  },
});

export const appraisalManagerSubmit = defineCommand({
  name: 'hr.appraisal.manager.submit',
  input: zHrAppraisalManagerSubmit,
  risk: 'R2',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.review_participant', id: input.participantId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'step_status',
      'manager_summary',
      'manager_strengths',
      'manager_growth',
      'manager_rating_band',
      'manager_submitted_at',
      'linked_okr_objective_ids',
      'linked_recognition_ids',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAppraisalParticipantView> => {
    const parsed = zHrAppraisalManagerSubmit.parse(input);
    const existingList = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: parsed.participantId,
      limit: 1,
    });
    const existing = existingList[0];
    if (!existing) throw participantNotFound();

    const { role } = await assertManagerOrAdminForParticipant(ctx, existing);

    if (existing.cycle_status !== 'open') throw cycleNotOpenErr();
    if (existing.erased_at !== null || existing.step_status === 'finalized') {
      throw finalizedImmutableErr();
    }

    const okrIds = uniqueIds(parsed.linkedOkrObjectiveIds);
    if (okrIds.length > 0) {
      const foundOkrs = await ctx.trx
        .selectFrom('ludy_hr.okr_objective')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', existing.legal_entity_id)
        .where('id', 'in', okrIds)
        .execute();
      if (foundOkrs.length !== okrIds.length) {
        throw new DomainError('HR_REVIEW_INVALID_OKR_LINK', 409, 'Mục tiêu OKR liên kết không hợp lệ');
      }
    }

    const recogIds = uniqueIds(parsed.linkedRecognitionIds);
    if (recogIds.length > 0) {
      const foundRecogs = await ctx.trx
        .selectFrom('ludy_hr.employee_recognition_discipline')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', existing.employee_id)
        .where('entry_kind', 'in', ['recognition', 'kudos'])
        .where('status', '=', 'active')
        .where('id', 'in', recogIds)
        .execute();
      if (foundRecogs.length !== recogIds.length) {
        throw new DomainError(
          'HR_REVIEW_INVALID_RECOGNITION_LINK',
          409,
          'Bản ghi khen thưởng/ghi nhận liên kết không hợp lệ',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_hr.review_participant')
      .set({
        step_status: 'pending_final',
        manager_summary: parsed.managerSummary,
        manager_strengths: parsed.managerStrengths ?? null,
        manager_growth: parsed.managerGrowth ?? null,
        manager_rating_band: parsed.managerRatingBand,
        manager_submitted_at: ctx.now,
        linked_okr_objective_ids: okrIds,
        linked_recognition_ids: recogIds,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      participantId: existing.id,
      cycleId: existing.cycle_id,
      employeeId: existing.employee_id,
      managerRatingBand: parsed.managerRatingBand,
      linkedOkrCount: okrIds.length,
      linkedRecognitionCount: recogIds.length,
      managerSummary: auditValue(REVIEW_PARTICIPANT_TABLE, 'manager_summary', parsed.managerSummary),
    });

    const refreshed = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: existing.id,
      limit: 1,
    });
    const isAdmin = role === 'owner' || role === 'admin';
    const [view] = await hydrateParticipantViews(ctx, refreshed, { includeTasks: isAdmin });
    return view!;
  },
});

export const appraisalFinalize = defineCommand({
  name: 'hr.appraisal.finalize',
  input: zHrAppraisalFinalize,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.review_participant', id: input.participantId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'review_participant', [
      'step_status',
      'final_rating_band',
      'final_outcome',
      'final_note',
      'finalized_by',
      'finalized_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAppraisalParticipantView> => {
    const callerUserId = userOf(ctx.actor);
    const parsed = zHrAppraisalFinalize.parse(input);
    const existingList = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: parsed.participantId,
      limit: 1,
    });
    const existing = existingList[0];
    if (!existing) throw participantNotFound();

    const memberRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', callerUserId)
      .executeTakeFirstOrThrow();
    await assertNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      memberRow.role as MemberRole,
      existing.employee_id,
      false,
    );

    if (existing.cycle_status !== 'open') throw cycleNotOpenErr();
    if (existing.erased_at !== null || existing.step_status === 'finalized') {
      throw finalizedImmutableErr();
    }
    if (existing.step_status !== 'pending_final') {
      throw invalidStepErr('Cần hoàn tất bước quản lý đánh giá trước khi chốt kết quả cuối cùng');
    }

    await ctx.trx
      .updateTable('ludy_hr.review_participant')
      .set({
        step_status: 'finalized',
        final_rating_band: parsed.finalRatingBand,
        final_outcome: parsed.finalOutcome,
        final_note: parsed.finalNote ?? null,
        finalized_by: callerUserId,
        finalized_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      participantId: existing.id,
      cycleId: existing.cycle_id,
      employeeId: existing.employee_id,
      finalRatingBand: parsed.finalRatingBand,
      finalOutcome: parsed.finalOutcome,
      finalizedBy: callerUserId,
      finalNote: auditValue(REVIEW_PARTICIPANT_TABLE, 'final_note', parsed.finalNote ?? null),
    });

    const refreshed = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: existing.id,
      limit: 1,
    });
    const [view] = await hydrateParticipantViews(ctx, refreshed, { includeTasks: true });
    return view!;
  },
});

export const appraisalReviewDraftSource = defineQuery({
  name: 'hr.appraisal.draft_source',
  input: zHrReviewDraftAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAppraisalReviewDraftSource> => {
    const parsed = zHrReviewDraftAsk.parse(input);
    const existingList = await loadRawParticipantRows(ctx.trx, ctx.orgId, {
      participantId: parsed.participantId,
      limit: 1,
    });
    const existing = existingList[0];
    if (!existing) throw participantNotFound();

    const { role } = await assertManagerOrAdminForParticipant(ctx, existing);
    const isAdmin = role === 'owner' || role === 'admin';

    const [evidenceMap, { rows: aiRows }] = await Promise.all([
      hydrateEvidenceMap(ctx, [existing], { includeTasks: isAdmin }),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
      `.execute(ctx.trx),
    ]);

    const evidence = evidenceMap.get(existing.id) ?? {
      okrQuarter: existing.okr_quarter,
      okrs: [],
      recognitions: [],
      recognitionCount: 0,
      kudosCount: 0,
      activeDisciplineCount: 0,
      projectsAvailable: false,
      completedTasksCount: 0,
      completedTasks: [],
    };

    let pCounter = 0;
    const okrItems = evidence.okrs.slice(0, 10).map((o) => {
      pCounter += 1;
      return {
        label: `P${pCounter}`,
        title: scrubEmployeeNameForPrompt(o.title, existing.employee_name) ?? o.title,
        progressPct: o.progressPct,
      };
    });
    const completedProjectTasks = evidence.completedTasks.slice(0, 15).map((t) => {
      pCounter += 1;
      return {
        label: `P${pCounter}`,
        title: scrubEmployeeNameForPrompt(t.title, existing.employee_name) ?? t.title,
        projectName: t.projectName,
      };
    });

    return {
      participantId: existing.id,
      periodLabel: existing.period_label,
      okrQuarter: existing.okr_quarter,
      departmentLabel: existing.department_name,
      jobTitle: existing.job_title,
      selfRatingBand: existing.self_rating_band,
      selfSummary: scrubEmployeeNameForPrompt(existing.self_summary, existing.employee_name),
      selfHighlights: scrubEmployeeNameForPrompt(existing.self_highlights, existing.employee_name),
      selfChallenges: scrubEmployeeNameForPrompt(existing.self_challenges, existing.employee_name),
      okrItems,
      recognitionCount: evidence.recognitionCount,
      kudosCount: evidence.kudosCount,
      activeDisciplineCount: evidence.activeDisciplineCount,
      completedProjectTasks,
      forbiddenNames: extractForbiddenNames(existing.employee_name),
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const appraisalReviewDraftAudit = defineCommand({
  name: 'hr.appraisal.draft_audit',
  input: zHrReviewDraftAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  target: (input) => ({ type: 'hr.review_participant', id: input.participantId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const parsed = zHrReviewDraftAudit.parse(input);
    ctx.audit({
      participantId: parsed.participantId,
      aiStatus: parsed.aiStatus as HrReviewDraftAiState,
      okrCount: parsed.okrCount,
      taskCount: parsed.taskCount,
    });
    return { ok: true };
  },
});

export const hrAppraisalCommands = [
  appraisalCycleCreate,
  appraisalCycleSetStatus,
  appraisalSelfSubmit,
  appraisalManagerSubmit,
  appraisalFinalize,
  appraisalReviewDraftAudit,
];

export const hrAppraisalQueries = [
  appraisalCyclesList,
  appraisalList,
  appraisalReviewDraftSource,
];
