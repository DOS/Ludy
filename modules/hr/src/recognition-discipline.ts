// SPDX-License-Identifier: AGPL-3.0-only
// Stage 11D (#6516, S11-4): Employee recognition, peer kudos, spot-bonus payroll links,
// and Vietnam Labor Code 2019 Arts. 122-126 labor discipline & expungement commands/queries.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS,
  HR_ERASED_NAME,
  HR_RECOG_DISC_LIST_LIMIT_MAX,
  tableWrite,
  vietnamToday,
  zHrDisciplineExpunge,
  zHrRecognitionDisciplineCreate,
  zHrRecognitionDisciplineLinkBonus,
  zHrRecognitionDisciplineList,
  zHrRecognitionDisciplineRevoke,
  zHrRecognitionDisciplineSummaryAsk,
  zHrRecognitionDisciplineSummaryAudit,
  zHrSelfKudosSubmit,
  zHrSelfRecognitionDisciplineAsk,
  type HrDisciplineForm,
  type HrDisciplineProceduralWarning,
  type HrRecognitionDisciplineAiMode,
  type HrRecognitionDisciplineKind,
  type HrRecognitionDisciplineListResult,
  type HrRecognitionDisciplineStatus,
  type HrRecognitionDisciplineView,
  type HrRecognitionDisciplineWriteResult,
  type HrSelfKudosFeedItem,
  type HrSelfKudosPeerOption,
  type HrSelfRecognitionDisciplineResult,
  type HrSelfRecognitionRecordView,
} from '@ludy/kernel-contract';
import {
  addCalendarMonths,
  diffCalendarDays,
  formatIsoCalendarDate,
  money,
  parseIsoCalendarDate,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  requireActive,
  userOf,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { lockOvertimeRun } from './payroll-run.ts';
import { assertDraftOrNoPayrollRun, normalizeStage6bMoney } from './stage6b-shared.ts';

const sanitizeNoEmDash = (value: string): string => value.replace(/[\u2013\u2014]/gu, '-');

const isoTimestamp = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : String(v);

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });
const recordTarget = (input: { recordId: string }) => ({
  type: 'hr.employee_recognition_discipline',
  id: input.recordId,
});

const recordNotFound = () =>
  new DomainError('HR_RECOG_DISC_NOT_FOUND', 404, 'Không tìm thấy bản ghi khen thưởng hoặc kỷ luật này');

export interface HrRecognitionDisciplineAiSource {
  employeeId: string;
  departmentName: string | null;
  jobTitle: string | null;
  employeeStatus: 'active' | 'ended';
  todayVn: string;
  mode: HrRecognitionDisciplineAiMode;
  disciplineForm: HrDisciplineForm | null;
  issuedOn: string;
  hearingHeldOn: string | null;
  expungedAfterOn: string | null;
  recognitionCount: number;
  kudosCount: number;
  activeDisciplineCount: number;
  expungedDisciplineCount: number;
  recentPositiveTitles: Array<{ kind: 'recognition' | 'kudos'; title: string; issuedOn: string }>;
  recentDisciplineForms: Array<{ form: HrDisciplineForm; issuedOn: string; status: HrRecognitionDisciplineStatus }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

/**
 * Computes the statutory Labor Code 2019 Art. 126 expungement milestone date:
 * - khien_trach: +3 months
 * - keo_dai_nang_luong: +6 months
 * - cach_chuc: +3 years (36 months)
 * - sa_thai: null (dismissal terminates employment)
 */
export function computeDisciplineExpungedAfterOn(
  form: HrDisciplineForm,
  issuedOn: string,
): string | null {
  const cal = parseIsoCalendarDate(issuedOn);
  if (cal === null) return null;
  if (form === 'khien_trach') return formatIsoCalendarDate(addCalendarMonths(cal, 3));
  if (form === 'keo_dai_nang_luong') return formatIsoCalendarDate(addCalendarMonths(cal, 6));
  if (form === 'cach_chuc') return formatIsoCalendarDate(addCalendarMonths(cal, 36));
  return null;
}

export function computeDisciplineProceduralWarnings(
  entryKind: HrRecognitionDisciplineKind,
  hearingHeldOn: string | null,
  hearingReference: string | null,
): HrDisciplineProceduralWarning[] {
  if (entryKind !== 'discipline') return [];
  const warnings: HrDisciplineProceduralWarning[] = [];
  if (hearingHeldOn === null) warnings.push('missing_hearing_date');
  if (hearingReference === null || hearingReference.trim() === '') warnings.push('missing_hearing_reference');
  return warnings;
}

function computeExpungementMetrics(
  entryKind: HrRecognitionDisciplineKind,
  disciplineForm: HrDisciplineForm | null,
  status: HrRecognitionDisciplineStatus,
  expungedAfterOn: string | null,
  todayVn: string,
): { daysUntilExpungement: number | null; expungementDueSoon: boolean; expungementEligible: boolean } {
  if (entryKind !== 'discipline' || status !== 'active') {
    return { daysUntilExpungement: null, expungementDueSoon: false, expungementEligible: false };
  }
  const expungementEligible = disciplineForm !== 'sa_thai';
  if (expungedAfterOn === null) {
    return { daysUntilExpungement: null, expungementDueSoon: false, expungementEligible };
  }
  const todayCal = parseIsoCalendarDate(todayVn);
  const expCal = parseIsoCalendarDate(expungedAfterOn);
  if (todayCal === null || expCal === null) {
    return { daysUntilExpungement: null, expungementDueSoon: false, expungementEligible };
  }
  const daysUntilExpungement = diffCalendarDays(todayCal, expCal);
  return {
    daysUntilExpungement,
    expungementDueSoon: daysUntilExpungement <= HR_DISCIPLINE_EXPUNGEMENT_NOTICE_DAYS,
    expungementEligible,
  };
}

function parsePositiveSpotBonus(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const parsed = money(raw);
  if (!parsed.isFinite() || parsed.lte(0)) {
    throw new DomainError(
      'HR_RECOG_DISC_INVALID_BONUS',
      422,
      'Mức thưởng nóng phải là số tiền lớn hơn 0',
    );
  }
  return parsed.toDecimalPlaces(2).toFixed(2);
}

function formatMoneyOutput(raw: string | null): string | null {
  if (raw === null) return null;
  return normalizeStage6bMoney(raw);
}

type PeerDirectoryRow = {
  id: string;
  legal_entity_id: string;
  display_name: string;
  job_title: string | null;
  department_name: string | null;
};

async function loadActivePeerDirectory(
  trx: QueryContext['trx'],
  orgId: string,
): Promise<PeerDirectoryRow[]> {
  const { rows } = await sql<PeerDirectoryRow>`
    SELECT id, legal_entity_id, display_name, job_title, department_name
      FROM ludy_hr.team_directory_list(${orgId}::uuid, NULL::uuid)
  `.execute(trx);
  return rows;
}

async function resolveMemberDisplayNames(
  ctx: QueryContext,
  userIds: ReadonlyArray<string | null>,
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(userIds.filter((v): v is string => typeof v === 'string' && v !== '')));
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`
    SELECT user_id, display_name FROM ludy_kernel.member_profiles(${unique}::uuid[])
  `.execute(ctx.trx);
  for (const r of rows) {
    if (r.display_name && r.display_name.trim() !== '') {
      map.set(r.user_id, r.display_name.trim());
    }
  }
  return map;
}

async function assertEmployeeExists(ctx: QueryContext, employeeId: string): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  }
}

async function preReadAndLockRecord(ctx: CommandContext, recordId: string) {
  const preRead = await ctx.trx
    .selectFrom('ludy_hr.employee_recognition_discipline')
    .select(['id', 'employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', recordId)
    .executeTakeFirst();
  if (!preRead) throw recordNotFound();

  await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
  const employee = await loadEmployee(ctx, preRead.employee_id);

  const existing = await ctx.trx
    .selectFrom('ludy_hr.employee_recognition_discipline')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', recordId)
    .forUpdate()
    .executeTakeFirst();
  if (!existing) throw recordNotFound();

  return { employee, existing };
}

async function insertPendingSpotBonusAdjustment(
  ctx: CommandContext,
  employee: { id: string; legal_entity_id: string; erased_at: Date | null },
  month: string,
  amount: string,
  title: string,
  actorUserId: string,
): Promise<string> {
  await lockOvertimeRun(ctx.trx, ctx.orgId, employee.legal_entity_id, month);
  await lockEmployeeErasure(ctx.trx, ctx.orgId, employee.id);
  const freshEmployee = await loadEmployee(ctx, employee.id);
  requireActive(freshEmployee);
  await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, freshEmployee.legal_entity_id, month);

  const reason = sanitizeNoEmDash(`Thưởng nóng: ${title}`).slice(0, 2000);
  const inserted = await ctx.trx
    .insertInto('ludy_hr.payroll_adjustment_item')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: freshEmployee.legal_entity_id,
      employee_id: freshEmployee.id,
      month,
      kind: 'retro_pay',
      amount,
      reason,
      status: 'pending',
      created_by: actorUserId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();

  return inserted.id;
}

export const recognitionDisciplineList = defineQuery({
  name: 'hr.recognition_discipline.list',
  input: zHrRecognitionDisciplineList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrRecognitionDisciplineListResult> => {
    if (input.employeeId) {
      await assertEmployeeExists(ctx, input.employeeId);
    }

    const todayVn = vietnamToday();
    let q = ctx.trx
      .selectFrom('ludy_hr.employee_recognition_discipline as rd')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'rd.org_id').onRef('e.id', '=', 'rd.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .leftJoin('ludy_hr.payroll_adjustment_item as a', (join) =>
        join.onRef('a.org_id', '=', 'rd.org_id').onRef('a.id', '=', 'rd.payroll_adjustment_id'),
      )
      .select([
        'rd.id',
        'rd.employee_id',
        'rd.legal_entity_id',
        'rd.entry_kind',
        'rd.discipline_form',
        'rd.title',
        'rd.summary',
        'rd.spot_bonus_amount',
        'rd.payroll_adjustment_id',
        'rd.adjustment_month',
        'rd.issued_on',
        'rd.hearing_held_on',
        'rd.hearing_reference',
        'rd.expunged_after_on',
        'rd.expunged_at',
        'rd.expunged_by',
        'rd.revoked_at',
        'rd.revoke_reason',
        'rd.status',
        'rd.recorded_by',
        'rd.created_at',
        'rd.updated_at',
        'e.display_name as employee_name',
        'e.status as employee_status',
        'e.erased_at as employee_erased_at',
        'd.name as department_name',
        'a.status as adjustment_status',
        'a.payroll_run_id as adjustment_payroll_run_id',
      ])
      .where('rd.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('rd.legal_entity_id'));

    if (input.employeeId) {
      q = q.where('rd.employee_id', '=', input.employeeId);
    }
    if (input.legalEntityId) {
      q = q.where('rd.legal_entity_id', '=', input.legalEntityId);
    }

    const rows = await q
      .orderBy(sql`CASE WHEN rd.status = 'active' THEN 0 ELSE 1 END`, 'asc')
      .orderBy('rd.issued_on', 'desc')
      .orderBy('rd.created_at', 'desc')
      .limit(500)
      .execute();

    const nameMap = await resolveMemberDisplayNames(
      ctx,
      rows.map((r) => r.recorded_by),
    );

    const counts = {
      total: rows.length,
      active: 0,
      recognition: 0,
      kudos: 0,
      discipline: 0,
      expungementDueSoon: 0,
      expunged: 0,
      revoked: 0,
    };

    const items: HrRecognitionDisciplineView[] = [];
    for (const r of rows) {
      const erased = r.employee_erased_at !== null;
      const issuedOn = iso(r.issued_on);
      const hearingHeldOn = r.hearing_held_on === null ? null : iso(r.hearing_held_on);
      const expungedAfterOn = r.expunged_after_on === null ? null : iso(r.expunged_after_on);
      const metrics = computeExpungementMetrics(
        r.entry_kind,
        r.discipline_form,
        r.status,
        expungedAfterOn,
        todayVn,
      );

      if (r.status === 'active') counts.active += 1;
      else if (r.status === 'expunged') counts.expunged += 1;
      else if (r.status === 'revoked') counts.revoked += 1;

      if (r.entry_kind === 'recognition') counts.recognition += 1;
      else if (r.entry_kind === 'kudos') counts.kudos += 1;
      else if (r.entry_kind === 'discipline') counts.discipline += 1;

      if (metrics.expungementDueSoon) counts.expungementDueSoon += 1;

      if (input.entryKind && r.entry_kind !== input.entryKind) continue;
      if (input.status && input.status !== 'all' && r.status !== input.status) continue;
      if (input.expungementDueSoon && !metrics.expungementDueSoon) continue;

      items.push({
        id: r.id,
        employeeId: r.employee_id,
        employeeName: erased ? HR_ERASED_NAME : r.employee_name,
        employeeStatus: r.employee_status,
        legalEntityId: r.legal_entity_id,
        departmentName: erased ? null : (r.department_name ?? null),
        entryKind: r.entry_kind,
        disciplineForm: r.discipline_form,
        title: erased ? '[erased]' : r.title,
        summary: erased ? null : r.summary,
        spotBonusAmount: formatMoneyOutput(r.spot_bonus_amount),
        payrollAdjustmentId: r.payroll_adjustment_id,
        adjustmentMonth: r.adjustment_month,
        adjustmentStatus: r.adjustment_status ?? null,
        adjustmentPayrollRunId: r.adjustment_payroll_run_id ?? null,
        issuedOn,
        hearingHeldOn,
        hearingReference: erased ? null : r.hearing_reference,
        expungedAfterOn,
        expungedAt: isoTimestamp(r.expunged_at),
        expungedBy: r.expunged_by,
        revokedAt: isoTimestamp(r.revoked_at),
        revokeReason: erased ? null : r.revoke_reason,
        status: r.status,
        recordedBy: r.recorded_by,
        recordedByName: r.recorded_by ? (nameMap.get(r.recorded_by) ?? null) : null,
        daysUntilExpungement: metrics.daysUntilExpungement,
        expungementDueSoon: metrics.expungementDueSoon,
        expungementEligible: metrics.expungementEligible,
        proceduralWarnings: computeDisciplineProceduralWarnings(
          r.entry_kind,
          hearingHeldOn,
          erased ? null : r.hearing_reference,
        ),
        createdAt: isoTimestamp(r.created_at) ?? '',
        updatedAt: isoTimestamp(r.updated_at) ?? '',
      });
    }

    const limit = input.limit ?? HR_RECOG_DISC_LIST_LIMIT_MAX;
    return {
      todayVn,
      items: items.slice(0, limit),
      counts,
    };
  },
});

export const recognitionDisciplineCreate = defineCommand({
  name: 'hr.recognition_discipline.create',
  input: zHrRecognitionDisciplineCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'id',
      'legal_entity_id',
      'employee_id',
      'month',
      'kind',
      'amount',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', [
      'id',
      'legal_entity_id',
      'employee_id',
      'entry_kind',
      'discipline_form',
      'title',
      'summary',
      'spot_bonus_amount',
      'payroll_adjustment_id',
      'adjustment_month',
      'issued_on',
      'hearing_held_on',
      'hearing_reference',
      'expunged_after_on',
      'status',
      'recorded_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecognitionDisciplineWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const cleanTitle = sanitizeNoEmDash(input.title);
    const cleanSummary = input.summary ? sanitizeNoEmDash(input.summary) : null;

    if (input.entryKind === 'discipline') {
      if (!input.disciplineForm) {
        throw new DomainError(
          'HR_DISCIPLINE_FORM_REQUIRED',
          422,
          'Bản ghi kỷ luật lao động phải chọn hình thức xử lý theo Điều 124 BLLĐ 2019',
        );
      }
      if (
        input.spotBonusAmount !== undefined &&
        input.spotBonusAmount !== null
      ) {
        throw new DomainError(
          'HR_RECOG_DISC_BONUS_FORBIDDEN',
          422,
          'Không được gắn thưởng nóng vào bản ghi kỷ luật lao động',
        );
      }
      if (input.adjustmentMonth !== undefined && input.adjustmentMonth !== null) {
        throw new DomainError(
          'HR_RECOG_DISC_BONUS_FORBIDDEN',
          422,
          'Không được gắn tháng điều chỉnh lương vào bản ghi kỷ luật lao động',
        );
      }
      if (input.createPayrollAdjustment) {
        throw new DomainError(
          'HR_RECOG_DISC_BONUS_FORBIDDEN',
          422,
          'Kỷ luật lao động không tạo khoản điều chỉnh lương (Điều 127 cấm phạt tiền, cắt lương)',
        );
      }

      const hearingHeldOn = input.hearingHeldOn ?? null;
      if (hearingHeldOn !== null && hearingHeldOn > input.issuedOn) {
        throw new DomainError(
          'HR_DISCIPLINE_INVALID_DATES',
          422,
          'Ngày họp xử lý kỷ luật không thể sau ngày ban hành quyết định',
        );
      }
      const hearingReference = input.hearingReference ? sanitizeNoEmDash(input.hearingReference) : null;
      const expungedAfterOn = computeDisciplineExpungedAfterOn(input.disciplineForm, input.issuedOn);
      const id = randomUUID();

      await ctx.trx
        .insertInto('ludy_hr.employee_recognition_discipline')
        .values({
          org_id: ctx.orgId,
          id,
          legal_entity_id: employee.legal_entity_id,
          employee_id: employee.id,
          entry_kind: 'discipline',
          discipline_form: input.disciplineForm,
          title: cleanTitle,
          summary: cleanSummary,
          spot_bonus_amount: null,
          payroll_adjustment_id: null,
          adjustment_month: null,
          issued_on: input.issuedOn,
          hearing_held_on: hearingHeldOn,
          hearing_reference: hearingReference,
          expunged_after_on: expungedAfterOn,
          expunged_at: null,
          expunged_by: null,
          revoked_at: null,
          revoked_by: null,
          revoke_reason: null,
          status: 'active',
          recorded_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();

      const proceduralWarnings = computeDisciplineProceduralWarnings(
        'discipline',
        hearingHeldOn,
        hearingReference,
      );

      ctx.audit({
        recordId: id,
        employeeId: employee.id,
        entryKind: 'discipline',
        disciplineForm: input.disciplineForm,
        issuedOn: input.issuedOn,
        hearingHeldOn,
        expungedAfterOn,
        proceduralWarningsCount: proceduralWarnings.length,
        status: 'active',
      });

      return {
        recordId: id,
        entryKind: 'discipline',
        status: 'active',
        expungedAfterOn,
        payrollAdjustmentId: null,
        proceduralWarnings,
      };
    }

    // Recognition or Manager-recorded Kudos
    if (input.disciplineForm !== undefined && input.disciplineForm !== null) {
      throw new DomainError(
        'HR_RECOG_DISC_FORM_FORBIDDEN',
        422,
        'Khen thưởng hoặc lời cảm ơn không mang hình thức kỷ luật',
      );
    }
    if (
      (input.hearingHeldOn !== undefined && input.hearingHeldOn !== null) ||
      (input.hearingReference !== undefined && input.hearingReference !== null)
    ) {
      throw new DomainError(
        'HR_RECOG_DISC_HEARING_FORBIDDEN',
        422,
        'Thông tin họp xử lý kỷ luật chỉ áp dụng cho bản ghi kỷ luật',
      );
    }

    const spotBonusAmount = parsePositiveSpotBonus(input.spotBonusAmount);
    const adjustmentMonth = input.adjustmentMonth ?? null;
    if (input.createPayrollAdjustment && (spotBonusAmount === null || adjustmentMonth === null)) {
      throw new DomainError(
        'HR_RECOG_DISC_BONUS_MONTH_REQUIRED',
        422,
        'Cần nhập số tiền thưởng nóng và tháng kỳ lương để tạo đề xuất điều chỉnh bảng lương',
      );
    }
    if (spotBonusAmount !== null && input.createPayrollAdjustment && adjustmentMonth === null) {
      throw new DomainError(
        'HR_RECOG_DISC_BONUS_MONTH_REQUIRED',
        422,
        'Cần chọn tháng kỳ lương cho khoản thưởng nóng',
      );
    }

    let payrollAdjustmentId: string | null = null;
    if (input.createPayrollAdjustment && spotBonusAmount !== null && adjustmentMonth !== null) {
      payrollAdjustmentId = await insertPendingSpotBonusAdjustment(
        ctx,
        employee,
        adjustmentMonth,
        spotBonusAmount,
        cleanTitle,
        actorUserId,
      );
    }

    const id = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.employee_recognition_discipline')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: employee.legal_entity_id,
        employee_id: employee.id,
        entry_kind: input.entryKind,
        discipline_form: null,
        title: cleanTitle,
        summary: cleanSummary,
        spot_bonus_amount: spotBonusAmount,
        payroll_adjustment_id: payrollAdjustmentId,
        adjustment_month: adjustmentMonth,
        issued_on: input.issuedOn,
        hearing_held_on: null,
        hearing_reference: null,
        expunged_after_on: null,
        expunged_at: null,
        expunged_by: null,
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
        status: 'active',
        recorded_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      recordId: id,
      employeeId: employee.id,
      entryKind: input.entryKind,
      issuedOn: input.issuedOn,
      hasSpotBonus: spotBonusAmount !== null,
      payrollAdjustmentId,
      adjustmentMonth,
      status: 'active',
    });

    return {
      recordId: id,
      entryKind: input.entryKind,
      status: 'active',
      expungedAfterOn: null,
      payrollAdjustmentId,
      proceduralWarnings: [],
    };
  },
});

export const recognitionDisciplineLinkBonus = defineCommand({
  name: 'hr.recognition_discipline.link_bonus',
  input: zHrRecognitionDisciplineLinkBonus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: recordTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'id',
      'legal_entity_id',
      'employee_id',
      'month',
      'kind',
      'amount',
      'reason',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', [
      'spot_bonus_amount',
      'payroll_adjustment_id',
      'adjustment_month',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecognitionDisciplineWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { employee, existing } = await preReadAndLockRecord(ctx, input.recordId);
    requireActive(employee);

    if (existing.status !== 'active') {
      throw new DomainError(
        'HR_RECOG_DISC_ALREADY_CLOSED',
        409,
        'Chỉ gắn thưởng nóng được cho bản ghi đang còn hiệu lực',
      );
    }
    if (existing.entry_kind === 'discipline') {
      throw new DomainError(
        'HR_RECOG_DISC_BONUS_FORBIDDEN',
        422,
        'Không được gắn thưởng nóng vào bản ghi kỷ luật lao động',
      );
    }
    if (existing.payroll_adjustment_id !== null) {
      throw new DomainError(
        'HR_RECOG_DISC_BONUS_LOCKED',
        409,
        'Bản ghi khen thưởng này đã liên kết đề xuất thưởng nóng trên bảng lương',
      );
    }

    const spotBonusAmount = parsePositiveSpotBonus(input.spotBonusAmount)!;
    const payrollAdjustmentId = await insertPendingSpotBonusAdjustment(
      ctx,
      employee,
      input.adjustmentMonth,
      spotBonusAmount,
      existing.title,
      actorUserId,
    );

    await ctx.trx
      .updateTable('ludy_hr.employee_recognition_discipline')
      .set({
        spot_bonus_amount: spotBonusAmount,
        payroll_adjustment_id: payrollAdjustmentId,
        adjustment_month: input.adjustmentMonth,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      recordId: existing.id,
      employeeId: existing.employee_id,
      entryKind: existing.entry_kind,
      payrollAdjustmentId,
      adjustmentMonth: input.adjustmentMonth,
      status: 'active',
    });

    return {
      recordId: existing.id,
      entryKind: existing.entry_kind,
      status: 'active',
      expungedAfterOn: null,
      payrollAdjustmentId,
      proceduralWarnings: [],
    };
  },
});

export const disciplineExpunge = defineCommand({
  name: 'hr.recognition_discipline.expunge',
  input: zHrDisciplineExpunge,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: recordTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', [
      'status',
      'expunged_at',
      'expunged_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecognitionDisciplineWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { existing } = await preReadAndLockRecord(ctx, input.recordId);

    if (existing.entry_kind !== 'discipline') {
      throw new DomainError(
        'HR_DISCIPLINE_EXPUNGE_ONLY',
        422,
        'Chỉ bản ghi kỷ luật lao động mới thực hiện xóa kỷ luật theo Điều 126',
      );
    }
    if (existing.discipline_form === 'sa_thai') {
      throw new DomainError(
        'HR_DISCIPLINE_DISMISSAL_NOT_EXPUNGEABLE',
        422,
        'Hình thức sa thải chấm dứt hợp đồng lao động, không áp dụng xóa kỷ luật',
      );
    }
    if (existing.status !== 'active') {
      throw new DomainError(
        'HR_RECOG_DISC_ALREADY_CLOSED',
        409,
        'Bản ghi kỷ luật này đã được xóa kỷ luật hoặc thu hồi trước đó',
      );
    }

    const todayVn = vietnamToday();
    const expungedAfterOn = existing.expunged_after_on ? iso(existing.expunged_after_on) : null;
    const expungedEarly = expungedAfterOn !== null && todayVn < expungedAfterOn;

    await ctx.trx
      .updateTable('ludy_hr.employee_recognition_discipline')
      .set({
        status: 'expunged',
        expunged_at: ctx.now,
        expunged_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      recordId: existing.id,
      employeeId: existing.employee_id,
      disciplineForm: existing.discipline_form,
      expungedAfterOn,
      expungedEarly,
      status: 'expunged',
    });

    return {
      recordId: existing.id,
      entryKind: 'discipline',
      status: 'expunged',
      expungedAfterOn,
      payrollAdjustmentId: null,
      proceduralWarnings: [],
    };
  },
});

export const recognitionDisciplineRevoke = defineCommand({
  name: 'hr.recognition_discipline.revoke',
  input: zHrRecognitionDisciplineRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: recordTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', [
      'status',
      'revoked_at',
      'revoked_by',
      'revoke_reason',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecognitionDisciplineWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { existing } = await preReadAndLockRecord(ctx, input.recordId);

    if (existing.status !== 'active') {
      throw new DomainError(
        'HR_RECOG_DISC_ALREADY_CLOSED',
        409,
        'Bản ghi này đã được xử lý hoặc thu hồi trước đó',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.employee_recognition_discipline')
      .set({
        status: 'revoked',
        revoked_at: ctx.now,
        revoked_by: actorUserId,
        revoke_reason: input.reason ? sanitizeNoEmDash(input.reason) : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      recordId: existing.id,
      employeeId: existing.employee_id,
      entryKind: existing.entry_kind,
      status: 'revoked',
    });

    return {
      recordId: existing.id,
      entryKind: existing.entry_kind,
      status: 'revoked',
      expungedAfterOn: existing.expunged_after_on ? iso(existing.expunged_after_on) : null,
      payrollAdjustmentId: existing.payroll_adjustment_id,
      proceduralWarnings: [],
    };
  },
});

export const selfRecognitionDisciplineList = defineQuery({
  name: 'hr.self.recognition_discipline.list',
  input: zHrSelfRecognitionDisciplineAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx): Promise<HrSelfRecognitionDisciplineResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    const todayVn = vietnamToday();
    const [myRows, kudosRows, directoryRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.employee_recognition_discipline')
        .select([
          'id',
          'entry_kind',
          'discipline_form',
          'title',
          'summary',
          'spot_bonus_amount',
          'adjustment_month',
          'issued_on',
          'hearing_held_on',
          'expunged_after_on',
          'expunged_at',
          'status',
          'recorded_by',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', selfEmp.id)
        .orderBy(sql`CASE WHEN status = 'active' THEN 0 ELSE 1 END`, 'asc')
        .orderBy('issued_on', 'desc')
        .orderBy('created_at', 'desc')
        .limit(HR_RECOG_DISC_LIST_LIMIT_MAX)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_recognition_discipline as rd')
        .select([
          'rd.id',
          'rd.employee_id',
          'rd.title',
          'rd.summary',
          'rd.issued_on',
          'rd.recorded_by',
          'rd.created_at',
        ])
        .where('rd.org_id', '=', ctx.orgId)
        .where('rd.entry_kind', '=', 'kudos')
        .where('rd.status', '=', 'active')
        .orderBy('rd.issued_on', 'desc')
        .orderBy('rd.created_at', 'desc')
        .limit(50)
        .execute(),
      loadActivePeerDirectory(ctx.trx, ctx.orgId),
    ]);

    const peerMap = new Map(directoryRows.map((p) => [p.id, p]));
    const peerRows = directoryRows.filter((p) => p.id !== selfEmp.id).slice(0, 200);

    const nameMap = await resolveMemberDisplayNames(
      ctx,
      [...myRows.map((r) => r.recorded_by), ...kudosRows.map((r) => r.recorded_by)],
    );

    const myRecords: HrSelfRecognitionRecordView[] = myRows.map((r) => {
      const expungedAfterOn = r.expunged_after_on === null ? null : iso(r.expunged_after_on);
      const metrics = computeExpungementMetrics(
        r.entry_kind,
        r.discipline_form,
        r.status,
        expungedAfterOn,
        todayVn,
      );
      return {
        id: r.id,
        entryKind: r.entry_kind,
        disciplineForm: r.discipline_form,
        title: r.title,
        summary: r.summary,
        spotBonusAmount: formatMoneyOutput(r.spot_bonus_amount),
        adjustmentMonth: r.adjustment_month,
        issuedOn: iso(r.issued_on),
        hearingHeldOn: r.hearing_held_on === null ? null : iso(r.hearing_held_on),
        expungedAfterOn,
        expungedAt: isoTimestamp(r.expunged_at),
        status: r.status,
        recordedByName: r.recorded_by ? (nameMap.get(r.recorded_by) ?? null) : null,
        daysUntilExpungement: metrics.daysUntilExpungement,
        createdAt: isoTimestamp(r.created_at) ?? '',
      };
    });

    const kudosFeed: HrSelfKudosFeedItem[] = [];
    for (const r of kudosRows) {
      const peer = peerMap.get(r.employee_id);
      if (!peer) continue;
      kudosFeed.push({
        id: r.id,
        employeeId: r.employee_id,
        employeeName: peer.display_name,
        departmentName: peer.department_name ?? null,
        title: r.title,
        summary: r.summary,
        issuedOn: iso(r.issued_on),
        recordedByName: r.recorded_by ? (nameMap.get(r.recorded_by) ?? null) : null,
        createdAt: isoTimestamp(r.created_at) ?? '',
      });
    }

    const peerOptions: HrSelfKudosPeerOption[] = peerRows.map((p) => ({
      id: p.id,
      displayName: p.display_name,
      departmentName: p.department_name ?? null,
      jobTitle: p.job_title ?? null,
    }));

    return {
      todayVn,
      selfEmployeeId: selfEmp.id,
      myRecords,
      kudosFeed,
      peerOptions,
    };
  },
});

export const selfKudosSubmit = defineCommand({
  name: 'hr.self.kudos.submit',
  input: zHrSelfKudosSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_recognition_discipline', [
      'id',
      'legal_entity_id',
      'employee_id',
      'entry_kind',
      'discipline_form',
      'title',
      'summary',
      'spot_bonus_amount',
      'payroll_adjustment_id',
      'adjustment_month',
      'issued_on',
      'status',
      'recorded_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecognitionDisciplineWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, actorUserId);
    if (!selfEmp) throw selfNotLinked();
    if (input.employeeId === selfEmp.id) {
      throw new DomainError(
        'HR_KUDOS_SELF_FORBIDDEN',
        422,
        'Không thể tự gửi lời cảm ơn cho chính mình',
      );
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const directoryRows = await loadActivePeerDirectory(ctx.trx, ctx.orgId);
    const targetEmp = directoryRows.find((p) => p.id === input.employeeId);
    if (!targetEmp) {
      throw new DomainError(
        'HR_EMPLOYEE_NOT_FOUND',
        404,
        'Không tìm thấy đồng nghiệp đang làm việc trong phạm vi đơn vị của bạn',
      );
    }

    const issuedOn = input.issuedOn ?? vietnamToday();
    const id = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.employee_recognition_discipline')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: targetEmp.legal_entity_id,
        employee_id: targetEmp.id,
        entry_kind: 'kudos',
        discipline_form: null,
        title: sanitizeNoEmDash(input.title),
        summary: input.summary ? sanitizeNoEmDash(input.summary) : null,
        spot_bonus_amount: null,
        payroll_adjustment_id: null,
        adjustment_month: null,
        issued_on: issuedOn,
        hearing_held_on: null,
        hearing_reference: null,
        expunged_after_on: null,
        expunged_at: null,
        expunged_by: null,
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
        status: 'active',
        recorded_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      recordId: id,
      employeeId: targetEmp.id,
      fromEmployeeId: selfEmp.id,
      entryKind: 'kudos',
      issuedOn,
      status: 'active',
    });

    return {
      recordId: id,
      entryKind: 'kudos',
      status: 'active',
      expungedAfterOn: null,
      payrollAdjustmentId: null,
      proceduralWarnings: [],
    };
  },
});

export const recognitionDisciplineAiSource = defineQuery({
  name: 'hr.recognition_discipline.ai_source',
  input: zHrRecognitionDisciplineSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrRecognitionDisciplineAiSource> => {
    userOf(ctx.actor);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.display_name',
        'e.job_title',
        'e.status',
        'e.erased_at',
        'd.name as department_name',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .executeTakeFirst();
    if (!emp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }

    const todayVn = vietnamToday();
    const [{ rows: aiRows }, records] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_hr.employee_recognition_discipline')
        .select([
          'entry_kind',
          'discipline_form',
          'title',
          'issued_on',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('issued_on', 'desc')
        .orderBy('created_at', 'desc')
        .limit(50)
        .execute(),
    ]);

    let recognitionCount = 0;
    let kudosCount = 0;
    let activeDisciplineCount = 0;
    let expungedDisciplineCount = 0;
    const recentPositiveTitles: Array<{ kind: 'recognition' | 'kudos'; title: string; issuedOn: string }> = [];
    const recentDisciplineForms: Array<{
      form: HrDisciplineForm;
      issuedOn: string;
      status: HrRecognitionDisciplineStatus;
    }> = [];

    for (const r of records) {
      if (r.entry_kind === 'recognition' && r.status === 'active') {
        recognitionCount += 1;
        if (recentPositiveTitles.length < 5) {
          recentPositiveTitles.push({ kind: 'recognition', title: r.title, issuedOn: iso(r.issued_on) });
        }
      } else if (r.entry_kind === 'kudos' && r.status === 'active') {
        kudosCount += 1;
        if (recentPositiveTitles.length < 5) {
          recentPositiveTitles.push({ kind: 'kudos', title: r.title, issuedOn: iso(r.issued_on) });
        }
      } else if (r.entry_kind === 'discipline') {
        if (r.status === 'active') activeDisciplineCount += 1;
        else if (r.status === 'expunged') expungedDisciplineCount += 1;
        if (r.discipline_form && recentDisciplineForms.length < 5) {
          recentDisciplineForms.push({
            form: r.discipline_form,
            issuedOn: iso(r.issued_on),
            status: r.status,
          });
        }
      }
    }

    const issuedOn = input.issuedOn ?? todayVn;
    const disciplineForm = input.disciplineForm ?? null;
    const expungedAfterOn =
      input.mode === 'discipline_checklist' && disciplineForm !== null
        ? computeDisciplineExpungedAfterOn(disciplineForm, issuedOn)
        : null;

    const forbiddenNames: string[] = [];
    if (emp.display_name.trim().length > 1) {
      forbiddenNames.push(emp.display_name.trim());
    }

    return {
      employeeId: emp.id,
      departmentName: emp.department_name ?? null,
      jobTitle: emp.job_title,
      employeeStatus: emp.status,
      todayVn,
      mode: input.mode,
      disciplineForm,
      issuedOn,
      hearingHeldOn: input.hearingHeldOn ?? null,
      expungedAfterOn,
      recognitionCount,
      kudosCount,
      activeDisciplineCount,
      expungedDisciplineCount,
      recentPositiveTitles,
      recentDisciplineForms,
      forbiddenNames,
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const recognitionDisciplineAiAudit = defineCommand({
  name: 'hr.recognition_discipline.summary_audit',
  input: zHrRecognitionDisciplineSummaryAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: empTarget,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      employeeId: input.employeeId,
      mode: input.mode,
      aiStatus: input.aiStatus,
      recordCount: input.recordCount,
    });
    return { ok: true };
  },
});

export const hrRecognitionDisciplineCommands = [
  recognitionDisciplineCreate,
  recognitionDisciplineLinkBonus,
  disciplineExpunge,
  recognitionDisciplineRevoke,
  selfKudosSubmit,
  recognitionDisciplineAiAudit,
];

export const hrRecognitionDisciplineQueries = [
  recognitionDisciplineList,
  selfRecognitionDisciplineList,
  recognitionDisciplineAiSource,
];
