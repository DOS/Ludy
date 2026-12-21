// SPDX-License-Identifier: AGPL-3.0-only
// Stage 9C (S9-3, #6011): 1-click probation conversion & Vietnam Labor Code Art. 20 contract renewal workflow.
// Enforces deterministic Art. 20(2) 2-consecutive-fixed-term ceiling (with explicit audited statutory exceptions),
// reuses append-only `ludy_hr.payroll_employment`, and prepares pseudonymized source context for Ly (`hr.addendum_check`).
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  auditValue,
  tableWrite,
  vietnamToday,
  zHrContractRenew,
  zHrContractRenewalCheckAsk,
  zHrContractRenewalCheckAudit,
  zHrContractRenewalPreviewAsk,
  type HrArt20ExceptionCode,
  type HrContractRenewalMode,
  type HrContractRenewalPreviewResult,
  type HrContractRenewalProbationSummary,
  type HrProbationDecision,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  money,
  resolveSuggestedRenewalSchedule,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import {
  EMPLOYMENT,
  EMPLOYMENT_COLUMNS,
  MANAGERS,
  TERMS_SELECT_COLUMNS,
  assertLegalEntityAllowed,
  contractAlertsFor,
  filterResolvedContractAlerts,
  loadEmployee,
  lockEmployeeErasure,
  prepareEmploymentTerms,
  requireActive,
  termsView,
  userOf,
  type TermsRow,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  requireStage6bRole,
} from './stage6b-shared.ts';

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });

const EXCEPTION_ADDENDUM_COLUMNS = [
  'org_id',
  'legal_entity_id',
  'employee_id',
  'employment_id',
  'addendum_number',
  'effective_on',
  'change_summary',
  'status',
  'issued_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

export interface HrContractRenewalCheckSource {
  employeeId: string;
  mode: HrContractRenewalMode;
  consecutiveFixedTermCount: number;
  previousContractType: 'indefinite' | 'fixed_term' | 'none' | null;
  activeContractStartDate?: string | null;
  previousEffectiveFrom: string | null;
  previousContractEndOn: string | null;
  previousProbationEndOn: string | null;
  previousPayBasis: 'monthly' | 'hourly' | 'piece_rate' | null;
  previousPayRate: string | null;
  previousTitle: string | null;
  latestProbationDecision: HrProbationDecision | null;
  isForeign: boolean;
  effectiveFrom: string;
  contractType: 'indefinite' | 'fixed_term' | 'none';
  contractForm: 'written' | 'electronic' | 'oral' | null;
  termMonths: number | null;
  contractEndOn: string | null;
  fixedTermSequence: number | null;
  newPayBasis: 'monthly' | 'hourly' | 'piece_rate';
  newPayRate: string;
  art20ExceptionCode: HrArt20ExceptionCode | null;
  art20ExceptionNote: string | null;
  forbiddenTerms: string[];
}

function isoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function historyRowInputOf(t: {
  effectiveFrom: string;
  contractType: 'indefinite' | 'fixed_term' | 'none';
  contractForm: 'written' | 'electronic' | 'oral' | null;
  termMonths: number | null;
  contractEndOn: string | null;
  fixedTermSequence: number | null;
  probationEndOn: string | null;
}) {
  return {
    effectiveFrom: t.effectiveFrom,
    contractType: t.contractType,
    contractForm: t.contractForm,
    termMonths: t.termMonths,
    contractEndOn: t.contractEndOn,
    fixedTermSequence: t.fixedTermSequence,
    probationEndOn: t.probationEndOn,
  };
}

export function isProbationReviewStillActive(
  review: {
    decided_at: Date | string | null;
    period_start: Date | string;
    extended_until: Date | string | null;
    probation_end_on: Date | string | null;
    period_end: Date | string;
  } | null | undefined,
  termsAsc: readonly { effectiveFrom: string; probationEndOn: string | null; createdAt: string }[],
): boolean {
  if (!review) return false;
  const cutoff = review.extended_until
    ? iso(review.extended_until)
    : review.probation_end_on
      ? iso(review.probation_end_on)
      : iso(review.period_end);
  const periodStart = iso(review.period_start);
  const decidedIso =
    review.decided_at === null || review.decided_at === undefined
      ? null
      : review.decided_at instanceof Date
        ? review.decided_at.toISOString()
        : String(review.decided_at);
  const convertedAfterReview = termsAsc.some(
    (t) =>
      t.probationEndOn === null &&
      (t.effectiveFrom > cutoff ||
        (decidedIso !== null && t.createdAt > decidedIso && t.effectiveFrom > periodStart)),
  );
  return !convertedAfterReview;
}

function effectivePayRateOf(row: {
  payBasis: 'monthly' | 'hourly' | 'piece_rate';
  baseWage: string;
  hourlyRate: string | null;
  pieceRate: string | null;
}): string {
  if (row.payBasis === 'hourly') return row.hourlyRate ?? row.baseWage;
  if (row.payBasis === 'piece_rate') return row.pieceRate ?? row.baseWage;
  return row.baseWage;
}

export const contractRenewalPreview = defineQuery({
  name: 'hr.contract.renewal_preview',
  input: zHrContractRenewalPreviewAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrContractRenewalPreviewResult> => {
    userOf(ctx.actor);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.legal_entity_id',
        'e.display_name',
        'e.job_title',
        'e.is_foreign',
        'e.user_id',
        'e.status',
        'e.erased_at',
        'd.name as department_name',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }
    await assertLegalEntityAllowed(ctx, emp.legal_entity_id);

    const [rawTerms, latestReviewRow, hiredCandidate, profiles] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['created_at', ...TERMS_SELECT_COLUMNS])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.probation_review')
        .select([
          'id',
          'decision',
          'decided_at',
          'period_start',
          'period_end',
          'probation_end_on',
          'extended_until',
          'review_note',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('decided_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['email'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', emp.legal_entity_id)
        .where('hired_employee_id', '=', emp.id)
        .where('erased_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
      emp.user_id !== null ? memberProfiles(ctx.trx, [emp.user_id]) : Promise.resolve(new Map()),
    ]);

    const termsAsc = rawTerms.map((r) => termsView(r as TermsRow));
    const termsCreatedAsc = rawTerms.map((r) => ({
      effectiveFrom: iso(r.effective_from),
      probationEndOn: r.probation_end_on === null ? null : iso(r.probation_end_on),
      createdAt: isoTimestamp(r.created_at),
    }));
    const latest = termsAsc.length > 0 ? termsAsc[termsAsc.length - 1]! : null;
    const todayVn = vietnamToday();

    const art20 = analyzeContractRenewalHistory(termsAsc.map(historyRowInputOf));

    const reviewActive = isProbationReviewStillActive(latestReviewRow, termsCreatedAsc);
    const latestProbationReview: HrContractRenewalProbationSummary | null =
      latestReviewRow && reviewActive
        ? {
            id: latestReviewRow.id,
            decision: latestReviewRow.decision as HrProbationDecision,
            decidedAt: isoTimestamp(latestReviewRow.decided_at),
            periodStart: iso(latestReviewRow.period_start),
            periodEnd: iso(latestReviewRow.period_end),
            probationEndOn: latestReviewRow.probation_end_on ? iso(latestReviewRow.probation_end_on) : null,
            extendedUntil: latestReviewRow.extended_until ? iso(latestReviewRow.extended_until) : null,
            reviewNote: latestReviewRow.review_note,
          }
        : null;

    const inferredMode: HrContractRenewalMode =
      input.mode ??
      (latest?.probationEndOn !== null && latest?.probationEndOn !== undefined
        ? 'probation_conversion'
        : latestProbationReview?.decision === 'pass'
          ? 'probation_conversion'
          : 'contract_renewal');

    const schedule = resolveSuggestedRenewalSchedule({
      mode: inferredMode,
      latestEffectiveFrom: latest?.effectiveFrom ?? null,
      latestContractType: latest?.contractType ?? null,
      latestTermMonths: latest?.termMonths ?? null,
      latestContractEndOn: latest?.contractEndOn ?? null,
      latestProbationEndOn:
        latestProbationReview?.extendedUntil ?? latest?.probationEndOn ?? latestProbationReview?.probationEndOn ?? null,
      todayVn,
      art20,
    });

    const linkedEmail = emp.user_id !== null ? (profiles.get(emp.user_id)?.email ?? null) : null;

    return {
      employeeId: emp.id,
      displayName: emp.display_name,
      legalEntityId: emp.legal_entity_id,
      departmentName: emp.department_name ?? null,
      jobTitle: emp.job_title,
      isForeign: emp.is_foreign,
      employeeEmail: hiredCandidate?.email ?? linkedEmail,
      current: latest,
      latestProbationReview,
      art20,
      suggested: {
        mode: inferredMode,
        effectiveFrom: schedule.effectiveFrom,
        contractType: schedule.contractType,
        contractForm: latest?.contractForm ?? 'electronic',
        termMonths: schedule.termMonths,
        contractEndOn: schedule.contractEndOn,
        fixedTermSequence: schedule.fixedTermSequence,
        region: latest?.region ?? 'I',
        baseWage: latest?.baseWage ?? '0',
        payFunction: latest?.payFunction ?? 'admin',
        payBasis: latest?.payBasis ?? 'monthly',
        hourlyRate: latest?.hourlyRate ?? null,
        pieceRate: latest?.pieceRate ?? null,
        scheduledHoursPerDay: latest?.scheduledHoursPerDay ?? null,
        taxResident: latest?.taxResident ?? true,
      },
      contractAlerts: filterResolvedContractAlerts(
        contractAlertsFor(
          emp.status as 'active' | 'ended',
          latest,
          todayVn,
          art20.activeContractStartDate,
        ),
        latest,
        [...termsAsc].reverse(),
      ),
    };
  },
});

export const contractRenewalCheckRead = defineQuery({
  name: 'hr.contract.renewal_check.read',
  input: zHrContractRenewalCheckAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrContractRenewalCheckSource> => {
    userOf(ctx.actor);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'display_name', 'job_title', 'is_foreign', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirst();
    if (!emp) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }
    await assertLegalEntityAllowed(ctx, emp.legal_entity_id);

    const [rawTerms, latestReviewRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['created_at', ...TERMS_SELECT_COLUMNS])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.probation_review')
        .select(['decided_at', 'period_start', 'decision', 'period_end', 'probation_end_on', 'extended_until'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('decided_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ]);

    const termsAsc = rawTerms.map((r) => termsView(r as TermsRow));
    const termsCreatedAsc = rawTerms.map((r) => ({
      effectiveFrom: iso(r.effective_from),
      probationEndOn: r.probation_end_on === null ? null : iso(r.probation_end_on),
      createdAt: isoTimestamp(r.created_at),
    }));
    const latest = termsAsc.length > 0 ? termsAsc[termsAsc.length - 1]! : null;
    const art20 = analyzeContractRenewalHistory(termsAsc.map(historyRowInputOf));

    const forbiddenTerms: string[] = [];
    if (emp.display_name && emp.display_name.trim().length > 1) {
      forbiddenTerms.push(emp.display_name.trim());
    }

    const payBasis = input.payBasis ?? 'monthly';
    const newPayRate =
      payBasis === 'hourly'
        ? (input.hourlyRate ?? '0')
        : payBasis === 'piece_rate'
          ? (input.pieceRate ?? '0')
          : (input.baseWage ?? '0');

    const derivedEndOn =
      input.contractEndOn ??
      (input.contractType === 'fixed_term' && input.termMonths !== null && input.termMonths !== undefined
        ? deriveFixedTermEndDateIso(input.effectiveFrom, input.termMonths)
        : null);

    const activeDecision = isProbationReviewStillActive(latestReviewRow, termsCreatedAsc)
      ? ((latestReviewRow?.decision as HrProbationDecision | undefined) ?? null)
      : null;

    const useProbationBaseline =
      input.mode === 'probation_conversion' && latest !== null && latest.probationWage !== null;
    const previousPayBasis = useProbationBaseline ? 'monthly' : (latest?.payBasis ?? null);
    const previousPayRate = useProbationBaseline
      ? latest.probationWage
      : latest
        ? effectivePayRateOf(latest)
        : null;

    return {
      employeeId: emp.id,
      mode: input.mode,
      consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
      previousContractType: latest?.contractType ?? null,
      activeContractStartDate: art20.activeContractStartDate,
      previousEffectiveFrom: latest?.effectiveFrom ?? null,
      previousContractEndOn: latest?.contractEndOn ?? null,
      previousProbationEndOn: latest?.probationEndOn ?? null,
      previousPayBasis,
      previousPayRate,
      previousTitle: emp.job_title,
      latestProbationDecision: activeDecision,
      isForeign: emp.is_foreign,
      effectiveFrom: input.effectiveFrom,
      contractType: input.contractType,
      contractForm: input.contractForm ?? null,
      termMonths: input.termMonths ?? null,
      contractEndOn: derivedEndOn,
      fixedTermSequence: input.fixedTermSequence ?? null,
      newPayBasis: payBasis,
      newPayRate,
      art20ExceptionCode: input.art20ExceptionCode ?? null,
      art20ExceptionNote: input.art20ExceptionNote ?? null,
      forbiddenTerms,
    };
  },
});

export const contractRenewalAiStatus = defineQuery({
  name: 'hr.contract.renewal_ai_status',
  input: zHrContractRenewalPreviewAsk.pick({ employeeId: true }).partial(),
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
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
          )
        ) AS ai_stopped
    `.execute(ctx.trx);
    return { aiStopped: rows[0]?.ai_stopped === true };
  },
});

export const contractRenewalCheckAudit = defineCommand({
  name: 'hr.contract.renewal_check.audit',
  input: zHrContractRenewalCheckAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: empTarget,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      employeeId: input.employeeId,
      mode: input.mode,
      readyToRenew: input.readyToRenew,
      art20Status: input.art20Status,
      findingsCount: input.findingsCount,
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const contractRenew = defineCommand({
  name: 'hr.contract.renew',
  input: zHrContractRenew,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['advance_terms_snapshot']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', EXCEPTION_ADDENDUM_COLUMNS),
  ],
  handler: async (ctx, input): Promise<HrWritten> => {
    const actorUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);
    await assertLegalEntityAllowed(ctx, employee.legal_entity_id);
    await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, employee.legal_entity_id, input.effectiveFrom.slice(0, 7));

    const empMeta = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['is_foreign'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employeeId)
      .executeTakeFirstOrThrow();

    const rawTerms = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(TERMS_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .orderBy('effective_from', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();

    const termsAsc = rawTerms.map((r) => termsView(r as TermsRow));
    const newest = termsAsc.length > 0 ? termsAsc[termsAsc.length - 1]! : null;
    if (
      input.expectedLatestEmploymentId !== undefined &&
      (newest?.id ?? null) !== input.expectedLatestEmploymentId
    ) {
      throw new DomainError(
        'HR_CONTRACT_INVALID',
        409,
        'Hồ sơ điều khoản lao động vừa được cập nhật bởi thao tác khác. Vui lòng tải lại bản xem trước gia hạn trước khi lưu.',
      );
    }
    if (newest && input.effectiveFrom <= newest.effectiveFrom) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_NEWER',
        422,
        'Ngày hiệu lực hợp đồng mới phải sau ngày hiệu lực của dòng hợp đồng gần nhất',
      );
    }

    const decimalChanged = (a: string | null | undefined, b: string | null | undefined): boolean => {
      if (a == null && b == null) return false;
      if (a == null || b == null) return true;
      return !money(a).eq(money(b));
    };
    const nextPayBasis = input.payBasis ?? 'monthly';
    const nextBaseWage = input.baseWage ?? '0';
    const nextHourly = input.hourlyRate ?? null;
    const nextPiece = input.pieceRate ?? null;
    const nextScheduledHours = nextPayBasis === 'hourly' ? (input.scheduledHoursPerDay ?? null) : null;
    const compensationChanged =
      newest !== null &&
      (newest.payBasis !== nextPayBasis ||
        decimalChanged(newest.baseWage, nextBaseWage) ||
        decimalChanged(newest.hourlyRate, nextHourly) ||
        decimalChanged(newest.pieceRate, nextPiece) ||
        decimalChanged(newest.scheduledHoursPerDay, nextScheduledHours));
    if (compensationChanged || input.mode === 'probation_conversion') {
      await assertStage6bNotSelfApprover(
        ctx.trx,
        ctx.orgId,
        actorUserId,
        role,
        input.employeeId,
        null,
        true,
      );
    }

    if (input.contractType === 'none' && (input.contractEndOn === undefined || input.contractEndOn === null)) {
      throw new DomainError(
        'HR_CONTRACT_INVALID',
        422,
        'Hợp đồng lao động có thời hạn dưới 01 tháng phải có ngày kết thúc để kiểm tra thời hạn theo Điều 20 BLLĐ 2019',
      );
    }

    const art20 = analyzeContractRenewalHistory(termsAsc.map(historyRowInputOf));

    const derivedInputEnd =
      input.contractEndOn ??
      (input.termMonths !== undefined && input.termMonths !== null
        ? deriveFixedTermEndDateIso(input.effectiveFrom, input.termMonths)
        : null);
    const isMidTermProbationConversion =
      input.mode === 'probation_conversion' &&
      input.contractType === 'fixed_term' &&
      art20.consecutiveFixedTermCount === 1 &&
      art20.activeFixedTermEndOn !== null &&
      input.effectiveFrom <= art20.activeFixedTermEndOn &&
      derivedInputEnd === art20.activeFixedTermEndOn &&
      (input.fixedTermSequence === undefined ||
        input.fixedTermSequence === null ||
        input.fixedTermSequence === (art20.activeFixedTermSequence ?? 1));

    const isDefiniteTerm = input.contractType === 'fixed_term' || input.contractType === 'none';
    const isArt20Override = isDefiniteTerm && art20.consecutiveFixedTermCount >= 2;

    if (isArt20Override) {
      if (!input.art20ExceptionCode || !input.art20ExceptionNote) {
        throw new DomainError(
          'HR_ART20_INDEFINITE_REQUIRED',
          422,
          'Nhân viên đã ký đủ 2 hợp đồng lao động xác định thời hạn liên tiếp theo Điều 20(2) Bộ luật Lao động 2019. Lần tiếp theo phải chuyển sang hợp đồng không xác định thời hạn hoặc chọn ngoại lệ luật định kèm ghi chú kiểm toán.',
          { consecutiveFixedTermCount: art20.consecutiveFixedTermCount },
        );
      }
      if (input.art20ExceptionCode === 'foreign_employee' && !empMeta.is_foreign) {
        throw new DomainError(
          'HR_ART20_EXCEPTION_MISMATCH',
          422,
          'Hồ sơ nhân viên chưa đánh dấu là lao động nước ngoài để áp dụng ngoại lệ Điều 151(2)',
        );
      }
    }

    let resolvedSequence: number | null = null;
    if (input.contractType === 'fixed_term') {
      if (isMidTermProbationConversion) {
        resolvedSequence = art20.activeFixedTermSequence ?? art20.consecutiveFixedTermCount;
      } else if (isArt20Override) {
        resolvedSequence = 2;
      } else if (art20.consecutiveFixedTermCount === 1) {
        if (input.fixedTermSequence === 1) {
          throw new DomainError(
            'HR_CONTRACT_INVALID',
            422,
            'Nhân viên đã có 1 hợp đồng xác định thời hạn; lần gia hạn kế tiếp phải mang số lần 2 theo Điều 20(2) Bộ luật Lao động 2019',
          );
        }
        resolvedSequence = 2;
      } else {
        resolvedSequence = input.fixedTermSequence ?? 1;
      }
    } else if (input.fixedTermSequence !== undefined && input.fixedTermSequence !== null) {
      resolvedSequence = input.fixedTermSequence;
    }

    const activeTermRow = isMidTermProbationConversion
      ? (termsAsc.find((t) => t.effectiveFrom === art20.activeContractStartDate && t.termMonths !== null) ?? newest)
      : null;
    const resolvedTermMonths =
      input.termMonths !== undefined && input.termMonths !== null
        ? input.termMonths
        : isMidTermProbationConversion
          ? (activeTermRow?.termMonths ?? null)
          : input.termMonths;

    const prepared = prepareEmploymentTerms(
      {
        effectiveFrom: input.effectiveFrom,
        contractType: input.contractType,
        region: input.region,
        baseWage: input.baseWage,
        payFunction: input.payFunction,
        payBasis: input.payBasis,
        ...(input.hourlyRate !== undefined ? { hourlyRate: input.hourlyRate } : {}),
        ...(input.pieceRate !== undefined ? { pieceRate: input.pieceRate } : {}),
        ...(input.scheduledHoursPerDay !== undefined ? { scheduledHoursPerDay: input.scheduledHoursPerDay } : {}),
        taxResident: input.taxResident,
        ...(input.contractForm !== undefined ? { contractForm: input.contractForm } : {}),
        ...(resolvedTermMonths !== undefined ? { termMonths: resolvedTermMonths } : {}),
        ...(input.contractEndOn !== undefined ? { contractEndOn: input.contractEndOn } : {}),
        fixedTermSequence: resolvedSequence,
        probationRoleTier: null,
        probationEndOn: null,
        probationWage: null,
      },
      'admin',
      isMidTermProbationConversion && art20.activeContractStartDate
        ? { contractAnchorStart: art20.activeContractStartDate }
        : undefined,
    );

    const inserted = await ctx.trx
      .insertInto('ludy_hr.payroll_employment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        ...prepared,
        created_by: actorUserId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    let exceptionAddendumId: string | null = null;
    if (isArt20Override && input.art20ExceptionCode && input.art20ExceptionNote) {
      const { rows: uuidRows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
      const addendumId = uuidRows[0]?.id;
      if (!addendumId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const compactDate = prepared.effective_from.replace(/-/g, '');
      const addendumNumber = `ART20-${compactDate}-${addendumId.slice(-6).toUpperCase()}`;
      const summary = `[Ngoại lệ Điều 20(2): ${input.art20ExceptionCode}] ${input.art20ExceptionNote.trim()}`.slice(
        0,
        2000,
      );
      await ctx.trx
        .insertInto('ludy_hr.contract_addendum')
        .values({
          org_id: ctx.orgId,
          id: addendumId,
          legal_entity_id: employee.legal_entity_id,
          employee_id: input.employeeId,
          employment_id: inserted.id,
          addendum_number: addendumNumber,
          effective_on: prepared.effective_from,
          change_summary: summary,
          status: 'issued',
          issued_at: ctx.now,
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
      exceptionAddendumId = addendumId;
    }

    ctx.audit({
      employeeId: input.employeeId,
      employmentId: inserted.id,
      mode: input.mode,
      priorFixedTermCount: art20.consecutiveFixedTermCount,
      art20Override: isArt20Override,
      ...(isArt20Override && input.art20ExceptionCode
        ? {
            art20ExceptionCode: input.art20ExceptionCode,
            art20ExceptionAddendumId: exceptionAddendumId,
            art20ExceptionNoteLength: input.art20ExceptionNote?.trim().length ?? 0,
          }
        : {}),
      effectiveFrom: prepared.effective_from,
      contractType: prepared.contract_type,
      contractForm: prepared.contract_form,
      termMonths: prepared.term_months,
      contractEndOn: prepared.contract_end_on,
      fixedTermSequence: prepared.fixed_term_sequence,
      region: prepared.region,
      payFunction: prepared.pay_function,
      payBasis: prepared.pay_basis,
      scheduledHoursPerDay: prepared.scheduled_hours_per_day,
      taxResident: prepared.tax_resident,
      baseWage: auditValue(EMPLOYMENT, 'base_wage', prepared.base_wage),
      hourlyRate: auditValue(EMPLOYMENT, 'hourly_rate', prepared.hourly_rate),
      pieceRate: auditValue(EMPLOYMENT, 'piece_rate', prepared.piece_rate),
    });

    return { employeeId: input.employeeId, employmentId: inserted.id };
  },
});

export const hrContractRenewalCommands = [contractRenew, contractRenewalCheckAudit];
export const hrContractRenewalQueries = [
  contractRenewalPreview,
  contractRenewalCheckRead,
  contractRenewalAiStatus,
];
