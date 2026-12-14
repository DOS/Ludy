// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28A (S28-1, #8748): Unified Labor Code 2019 Art. 20/25 Probation & Contract Conversion Hub query,
// AI kill-switch status query, and zero-PII metered Ly compliance audit command.
// Architecture & security invariants:
// - Flat single-table Kysely batch queries only (zero `.leftJoin`/`.innerJoin` chains, zero N+1, lean tsc RSS).
// - Tenant-scoped (`org_id` + RLS + `legalEntityScopeSql` + `assertLegalEntityAllowed`) & `erased_at IS NULL`.
// - `hr.contract.conversion_ai_audit` (`risk: 'R0'`) records aggregate bucket counts only (zero PII/UUIDs).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrContractConversionAiAuditCommandInput,
  zHrContractConversionAiStatusAsk,
  zHrContractConversionHubInput,
  type HrAddendumEsignStatus,
  type HrAddendumStatus,
  type HrContractConversionAction,
  type HrContractConversionAiAuditCommandInput,
  type HrContractConversionAiStatusResult,
  type HrContractConversionBucket,
  type HrContractConversionHubInput,
  type HrContractConversionHubItem,
  type HrContractConversionHubResult,
  type HrContractForm,
  type HrContractType,
  type HrProbationDecision,
  type HrProbationRoleTier,
} from '@ludy/kernel-contract';
import {
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  diffCalendarDays,
  evaluateArt20OverdueConversion,
  evaluateProbationExtensionCap,
  parseIsoCalendarDate,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandDef, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { isoDate as iso } from './payroll-dates.ts';

const CONVERSION_HUB_SCAN_CAP = 2000;

const CONVERSION_BUCKET_ORDER: Readonly<Record<HrContractConversionBucket, number>> = {
  fixed_term_past_30d_auto_indefinite: 0,
  probation_overdue: 1,
  fixed_term_within_30d_deadline: 2,
  final_fixed_term_must_indefinite: 3,
  probation_ending: 4,
  fixed_term_expiring: 5,
};

type EmployeeRow = {
  id: string;
  legal_entity_id: string;
  department_id: string | null;
  display_name: string;
  job_title: string | null;
};

type DepartmentRow = {
  id: string;
  name: string;
};

type EmploymentRow = {
  id: string;
  employee_id: string;
  effective_from: Date | string;
  contract_type: string;
  contract_form: string | null;
  term_months: number | null;
  contract_end_on: Date | string | null;
  fixed_term_sequence: number | null;
  probation_role_tier: string | null;
  probation_end_on: Date | string | null;
  created_at: Date | string;
};

type ProbationReviewRow = {
  id: string;
  employee_id: string;
  decision: string;
  period_start: Date | string;
  period_end: Date | string;
  probation_end_on: Date | string | null;
  extended_until: Date | string | null;
  decided_at: Date | string;
  created_at: Date | string;
};

type AddendumRow = {
  id: string;
  employee_id: string;
  employment_id: string | null;
  addendum_number: string;
  effective_on: Date | string;
  status: string;
  esign_status: string | null;
  created_at: Date | string;
};

function isoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function isProbationReviewStillActive(
  review: ProbationReviewRow | undefined,
  termsAsc: readonly { effectiveFrom: string; probationEndOn: string | null; createdAt: string }[],
): boolean {
  if (!review) return false;
  const cutoff = review.extended_until
    ? iso(review.extended_until)
    : review.probation_end_on
      ? iso(review.probation_end_on)
      : iso(review.period_end);
  const periodStart = iso(review.period_start);
  const decidedIso = isoTimestamp(review.decided_at);
  const convertedAfterReview = termsAsc.some(
    (t) =>
      t.probationEndOn === null &&
      (t.effectiveFrom > cutoff || (t.createdAt > decidedIso && t.effectiveFrom > periodStart)),
  );
  return !convertedAfterReview;
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

async function ensureLegalEntityScope(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string | undefined,
): Promise<void> {
  if (legalEntityId === undefined) return;
  await assertLegalEntityAllowed(ctx, legalEntityId);
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }
}

export async function loadContractConversionHub(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rawInput: HrContractConversionHubInput,
): Promise<HrContractConversionHubResult> {
  const parsed = zHrContractConversionHubInput.parse(rawInput);
  await ensureLegalEntityScope(ctx, parsed.legalEntityId);

  const asOf = parsed.asOf ?? vietnamToday();
  const asOfCal = parseIsoCalendarDate(asOf);
  if (!asOfCal) {
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý ngày hệ thống');
  }

  let empQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'department_id', 'display_name', 'job_title'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'active')
    .where('erased_at', 'is', null)
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy('id', 'asc')
    .limit(CONVERSION_HUB_SCAN_CAP);

  if (parsed.legalEntityId !== undefined) {
    empQuery = empQuery.where('legal_entity_id', '=', parsed.legalEntityId);
  }

  const employees: EmployeeRow[] = await empQuery.execute();
  if (employees.length === 0) {
    return {
      asOf,
      horizonDays: parsed.horizonDays,
      legalEntityId: parsed.legalEntityId ?? null,
      hasOverdueViolations: false,
      summary: {
        totalActionable: 0,
        returnedCount: 0,
        probationOverdueCount: 0,
        probationEndingCount: 0,
        fixedTermPast30dAutoIndefiniteCount: 0,
        fixedTermWithin30dDeadlineCount: 0,
        fixedTermExpiringCount: 0,
        finalFixedTermMustIndefiniteCount: 0,
        art20AutoIndefiniteCount: 0,
        mustConvertToIndefiniteCount: 0,
        probationExceedsCapCount: 0,
        draftAddendumCount: 0,
        hasOverdueViolations: false,
      },
      items: [],
    };
  }

  const empIds = employees.map((e) => e.id);
  const deptIds = [...new Set(employees.map((e) => e.department_id).filter((id): id is string => id !== null))];

  const [departments, employments, reviews, addendums]: [
    DepartmentRow[],
    EmploymentRow[],
    ProbationReviewRow[],
    AddendumRow[],
  ] = await Promise.all([
    deptIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.department')
          .select(['id', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', deptIds)
          .execute()
      : Promise.resolve([] as DepartmentRow[]),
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
        'probation_role_tier',
        'probation_end_on',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('employee_id', 'asc')
      .orderBy('effective_from', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.probation_review')
      .select([
        'id',
        'employee_id',
        'decision',
        'period_start',
        'period_end',
        'probation_end_on',
        'extended_until',
        'decided_at',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('employee_id', 'asc')
      .orderBy('decided_at', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .select([
        'id',
        'employee_id',
        'employment_id',
        'addendum_number',
        'effective_on',
        'status',
        'esign_status',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('status', '!=', 'voided')
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('employee_id', 'asc')
      .orderBy('effective_on', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .execute(),
  ]);

  const deptNameById = new Map(departments.map((d) => [d.id, d.name]));
  const termsByEmp = new Map<string, EmploymentRow[]>();
  for (const row of employments) {
    const arr = termsByEmp.get(row.employee_id) ?? [];
    arr.push(row);
    termsByEmp.set(row.employee_id, arr);
  }
  const latestReviewByEmp = new Map<string, ProbationReviewRow>();
  for (const row of reviews) {
    if (!latestReviewByEmp.has(row.employee_id)) {
      latestReviewByEmp.set(row.employee_id, row);
    }
  }
  const latestAddendumByEmp = new Map<string, AddendumRow>();
  const art20ExceptionEmploymentIds = new Set<string>();
  for (const row of addendums) {
    if (!latestAddendumByEmp.has(row.employee_id)) {
      latestAddendumByEmp.set(row.employee_id, row);
    }
    if (row.employment_id && row.addendum_number.startsWith('ART20-')) {
      art20ExceptionEmploymentIds.add(row.employment_id);
    }
  }

  const actionable: HrContractConversionHubItem[] = [];
  let probationOverdueCount = 0;
  let probationEndingCount = 0;
  let fixedTermPast30dAutoIndefiniteCount = 0;
  let fixedTermWithin30dDeadlineCount = 0;
  let fixedTermExpiringCount = 0;
  let finalFixedTermMustIndefiniteCount = 0;
  let art20AutoIndefiniteCount = 0;
  let mustConvertToIndefiniteCount = 0;
  let probationExceedsCapCount = 0;
  let draftAddendumCount = 0;
  let art20ViolationCount = 0;

  for (const emp of employees) {
    const rawTerms = termsByEmp.get(emp.id);
    if (!rawTerms || rawTerms.length === 0) continue;
    const empTerms = rawTerms.filter((t) => iso(t.effective_from) <= asOf);
    if (empTerms.length === 0) continue;

    const latestTerm = empTerms[empTerms.length - 1];
    if (!latestTerm) continue;

    const termsCreatedAsc = empTerms.map((t) => ({
      effectiveFrom: iso(t.effective_from),
      probationEndOn: t.probation_end_on === null ? null : iso(t.probation_end_on),
      createdAt: isoTimestamp(t.created_at),
    }));
    const rawLatestReview = latestReviewByEmp.get(emp.id);
    const activeReview = isProbationReviewStillActive(rawLatestReview, termsCreatedAsc)
      ? rawLatestReview
      : undefined;

    if (activeReview?.decision === 'terminate') continue;

    const art20 = analyzeContractRenewalHistory(
      empTerms.map((t) => ({
        effectiveFrom: iso(t.effective_from),
        contractType: t.contract_type as HrContractType,
        contractForm: (t.contract_form as HrContractForm | null) ?? null,
        termMonths: t.term_months,
        contractEndOn: t.contract_end_on === null ? null : iso(t.contract_end_on),
        fixedTermSequence: t.fixed_term_sequence,
        probationEndOn: t.probation_end_on === null ? null : iso(t.probation_end_on),
      })),
    );

    const isDefiniteContract =
      latestTerm.contract_type === 'fixed_term' ||
      (latestTerm.contract_type === 'none' &&
        latestTerm.contract_end_on !== null &&
        latestTerm.probation_end_on === null);

    let contractEndOn: string | null = null;
    if (isDefiniteContract) {
      if (latestTerm.contract_end_on !== null) {
        contractEndOn = iso(latestTerm.contract_end_on);
      } else if (latestTerm.contract_type === 'fixed_term' && latestTerm.term_months !== null) {
        contractEndOn = deriveFixedTermEndDateIso(iso(latestTerm.effective_from), latestTerm.term_months);
      } else {
        contractEndOn = art20.activeFixedTermEndOn;
      }
    }

    const art20Eval = evaluateArt20OverdueConversion({
      contractEndOn,
      asOf,
      consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
    });

    const latestAddendum = latestAddendumByEmp.get(emp.id) ?? null;

    // Probation statutory metrics (when the current employment row carries probation_end_on).
    // Walk back across any contiguous probation rows (e.g. mid-probation pay/title update) for true spell start.
    const effectiveFrom = iso(latestTerm.effective_from);
    let probationStartFrom = effectiveFrom;
    if (latestTerm.probation_end_on !== null) {
      let spellIdx = empTerms.length - 1;
      while (spellIdx > 0 && empTerms[spellIdx - 1]?.probation_end_on !== null) {
        spellIdx -= 1;
      }
      const spellStartTerm = empTerms[spellIdx];
      if (spellStartTerm) {
        probationStartFrom = iso(spellStartTerm.effective_from);
      }
    }
    const rawProbationEndOn = latestTerm.probation_end_on ? iso(latestTerm.probation_end_on) : null;
    const effectiveProbationEndOn =
      rawProbationEndOn !== null
        ? activeReview?.decision === 'extend' && activeReview.extended_until
          ? iso(activeReview.extended_until)
          : rawProbationEndOn
        : null;
    const probationRoleTier = (latestTerm.probation_role_tier as HrProbationRoleTier | null) ?? null;
    const effectiveRoleTier: HrProbationRoleTier = probationRoleTier ?? 'other';

    let probationCapDays: number | null = null;
    let probationUsedDays: number | null = null;
    let probationRemainingCapDays: number | null = null;
    let maxProbationExtendedUntil: string | null = null;
    let probationExceedsCap = false;

    if (effectiveProbationEndOn !== null) {
      const boundedStartFrom =
        effectiveProbationEndOn >= probationStartFrom ? probationStartFrom : effectiveProbationEndOn;
      const capEval = evaluateProbationExtensionCap({
        probationRoleTier: effectiveRoleTier,
        probationStartOn: boundedStartFrom,
        currentProbationEndOn: effectiveProbationEndOn,
      });
      probationCapDays = capEval.capDays;
      probationUsedDays = capEval.usedDays;
      probationRemainingCapDays = capEval.remainingCapDays;
      maxProbationExtendedUntil = capEval.maxExtendedUntil;
      probationExceedsCap = capEval.exceedsCap || effectiveProbationEndOn < probationStartFrom;
    }

    let bucket: HrContractConversionBucket | null = null;
    let daysDelta = 0;
    let recommendedAction: HrContractConversionAction = 'review_probation';
    let statutoryReason = '';

    // 1. Evaluate probation first when employee is on probation and not yet finalized on an official contract.
    const probationNeedsHandling =
      effectiveProbationEndOn !== null &&
      (activeReview?.decision !== 'pass' || latestTerm.contract_type === 'none');

    if (probationNeedsHandling && effectiveProbationEndOn !== null) {
      const probEndCal = parseIsoCalendarDate(effectiveProbationEndOn);
      if (probEndCal) {
        const probDaysRemaining = diffCalendarDays(asOfCal, probEndCal);
        if (probDaysRemaining < 0 || probationExceedsCap) {
          bucket = 'probation_overdue';
          daysDelta = probDaysRemaining;
          if (probationExceedsCap) {
            recommendedAction = 'convert_to_official';
            statutoryReason = `Thử việc đã dùng ${probationUsedDays ?? 0}/${probationCapDays ?? 0} ngày, vượt trần Điều 25 BLLĐ 2019; cần chuyển chính thức hoặc chấm dứt ngay.`;
          } else if (activeReview?.decision === 'pass' || activeReview?.decision === 'extend' || (probationRemainingCapDays ?? 0) === 0) {
            recommendedAction = 'convert_to_official';
            statutoryReason = `Đã quá hạn kết thúc thử việc ${Math.abs(probDaysRemaining)} ngày (${effectiveProbationEndOn}) theo Điều 27 BLLĐ 2019; cần chuyển hợp đồng chính thức.`;
          } else {
            recommendedAction = 'review_probation';
            statutoryReason = `Đã quá hạn kết thúc thử việc ${Math.abs(probDaysRemaining)} ngày (${effectiveProbationEndOn}) theo Điều 27 BLLĐ 2019; còn tối đa ${probationRemainingCapDays ?? 0} ngày trong trần Điều 25.`;
          }
        } else if (probDaysRemaining <= parsed.horizonDays) {
          bucket = 'probation_ending';
          daysDelta = probDaysRemaining;
          if (activeReview?.decision === 'pass') {
            recommendedAction = 'convert_to_official';
            statutoryReason = `Đã đạt đánh giá thử việc; còn ${probDaysRemaining} ngày để ký hợp đồng chính thức (hạn ${effectiveProbationEndOn}).`;
          } else {
            recommendedAction = 'review_probation';
            statutoryReason = `Thử việc kết thúc sau ${probDaysRemaining} ngày (${effectiveProbationEndOn}); thông báo kết quả theo Điều 27 BLLĐ 2019.`;
          }
        }
      }
    }

    const hasArt20ExceptionForLatest = art20ExceptionEmploymentIds.has(latestTerm.id);
    const effectiveArt20AutoIndefinite =
      !hasArt20ExceptionForLatest && art20Eval.art20AutoIndefiniteTriggered;
    const effectiveMustConvertToIndefinite =
      !hasArt20ExceptionForLatest && art20Eval.mustConvertToIndefinite;
    const effectiveArt20Violation =
      !hasArt20ExceptionForLatest && art20.consecutiveFixedTermCount > 2;

    // 2. Evaluate fixed-term / Art. 20 conversion buckets when not already classified in probation.
    if (bucket === null && isDefiniteContract && contractEndOn !== null && art20Eval.daysPastExpiry !== null) {
      const daysPast = art20Eval.daysPastExpiry;
      const daysRemaining = -daysPast;
      if (effectiveArt20AutoIndefinite) {
        bucket = 'fixed_term_past_30d_auto_indefinite';
        daysDelta = daysRemaining;
        recommendedAction = 'convert_to_indefinite';
        statutoryReason = `Hợp đồng hết hạn ${daysPast} ngày (> 30 ngày kể từ ${contractEndOn}); mặc nhiên chuyển thành không xác định thời hạn theo Điều 20(2)(b) BLLĐ 2019.`;
      } else if (art20Eval.within30dDeadline || (hasArt20ExceptionForLatest && daysPast >= 0)) {
        bucket = 'fixed_term_within_30d_deadline';
        daysDelta = daysRemaining;
        if (effectiveMustConvertToIndefinite) {
          recommendedAction = 'convert_to_indefinite';
          statutoryReason = `Hợp đồng hết hạn ${daysPast} ngày (hạn chót ${art20Eval.conversionDeadlineOn}); đã đủ ${art20.consecutiveFixedTermCount} lần xác định thời hạn, bắt buộc chuyển không xác định thời hạn theo Điều 20(2).`;
        } else {
          recommendedAction = 'renew_fixed_term';
          statutoryReason = `Hợp đồng hết hạn ${daysPast} ngày; cần ký hợp đồng mới trước hạn chót ${art20Eval.conversionDeadlineOn} (Điều 20(2)(b) BLLĐ 2019).`;
        }
      } else if (effectiveArt20Violation) {
        bucket = 'final_fixed_term_must_indefinite';
        daysDelta = daysRemaining;
        recommendedAction = 'convert_to_indefinite';
        statutoryReason = `Đã ghi nhận ${art20.consecutiveFixedTermCount} hợp đồng xác định thời hạn liên tiếp, vượt trần tối đa 2 lần theo Điều 20(2) BLLĐ 2019; phải chuyển sang không xác định thời hạn.`;
      } else if (daysRemaining > 0 && daysRemaining <= parsed.horizonDays) {
        if (effectiveMustConvertToIndefinite) {
          bucket = 'final_fixed_term_must_indefinite';
          daysDelta = daysRemaining;
          recommendedAction = 'convert_to_indefinite';
          statutoryReason = `Hợp đồng xác định thời hạn lần thứ 2 sắp hết hạn sau ${daysRemaining} ngày (${contractEndOn}); lần tiếp theo phải chuyển không xác định thời hạn theo Điều 20(2) BLLĐ 2019.`;
        } else {
          bucket = 'fixed_term_expiring';
          daysDelta = daysRemaining;
          recommendedAction = 'renew_fixed_term';
          statutoryReason = `Hợp đồng xác định thời hạn sắp hết hạn sau ${daysRemaining} ngày (${contractEndOn}); chuẩn bị gia hạn hoặc chuyển đổi theo Điều 20 BLLĐ 2019.`;
        }
      }
    }

    if (bucket === null) continue;

    if (bucket === 'probation_overdue') probationOverdueCount += 1;
    else if (bucket === 'probation_ending') probationEndingCount += 1;
    else if (bucket === 'fixed_term_past_30d_auto_indefinite') fixedTermPast30dAutoIndefiniteCount += 1;
    else if (bucket === 'fixed_term_within_30d_deadline') fixedTermWithin30dDeadlineCount += 1;
    else if (bucket === 'fixed_term_expiring') fixedTermExpiringCount += 1;
    else if (bucket === 'final_fixed_term_must_indefinite') finalFixedTermMustIndefiniteCount += 1;

    if (effectiveArt20AutoIndefinite) art20AutoIndefiniteCount += 1;
    if (effectiveMustConvertToIndefinite) mustConvertToIndefiniteCount += 1;
    if (probationExceedsCap) probationExceedsCapCount += 1;
    if (latestAddendum?.status === 'draft') draftAddendumCount += 1;
    if (effectiveArt20Violation) art20ViolationCount += 1;

    actionable.push({
      employeeId: emp.id,
      employeeCode: defaultEmployeeCode(emp.id) ?? emp.id.slice(0, 8).toUpperCase(),
      displayName: emp.display_name,
      legalEntityId: emp.legal_entity_id,
      departmentId: emp.department_id,
      departmentName: emp.department_id ? (deptNameById.get(emp.department_id) ?? null) : null,
      jobTitle: emp.job_title,
      employmentId: latestTerm.id,
      effectiveFrom,
      contractType: latestTerm.contract_type as HrContractType,
      contractForm: (latestTerm.contract_form as HrContractForm | null) ?? null,
      termMonths: latestTerm.term_months,
      contractEndOn,
      bucket,
      urgencyRank: CONVERSION_BUCKET_ORDER[bucket],
      daysDelta,
      probationRoleTier,
      probationEndOn: effectiveProbationEndOn,
      probationCapDays,
      probationUsedDays,
      probationRemainingCapDays,
      maxProbationExtendedUntil,
      probationExceedsCap,
      latestProbationReviewId: activeReview?.id ?? null,
      latestProbationDecision: (activeReview?.decision as HrProbationDecision | undefined) ?? null,
      fixedTermSequence: latestTerm.fixed_term_sequence,
      consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
      daysPastContractExpiry: art20Eval.daysPastExpiry,
      conversionDeadlineOn: art20Eval.conversionDeadlineOn,
      art20AutoIndefiniteTriggered: effectiveArt20AutoIndefinite,
      mustConvertToIndefinite: effectiveMustConvertToIndefinite,
      recommendedAction,
      latestAddendumId: latestAddendum?.id ?? null,
      latestAddendumNumber: latestAddendum?.addendum_number ?? null,
      latestAddendumStatus: (latestAddendum?.status as HrAddendumStatus | undefined) ?? null,
      latestAddendumEsignStatus: (latestAddendum?.esign_status as HrAddendumEsignStatus | null | undefined) ?? null,
      statutoryReason,
    });
  }

  actionable.sort((a, b) => {
    const rankDiff = a.urgencyRank - b.urgencyRank;
    if (rankDiff !== 0) return rankDiff;
    const deltaDiff = a.daysDelta - b.daysDelta;
    if (deltaDiff !== 0) return deltaDiff;
    const nameDiff = a.displayName.localeCompare(b.displayName, 'vi');
    if (nameDiff !== 0) return nameDiff;
    return a.employeeId.localeCompare(b.employeeId);
  });

  const filtered =
    parsed.bucket !== undefined
      ? actionable.filter((item) => item.bucket === parsed.bucket)
      : actionable;
  const boundedItems = filtered.slice(0, parsed.limit);

  const hasOverdueViolations =
    probationOverdueCount > 0 ||
    fixedTermPast30dAutoIndefiniteCount > 0 ||
    fixedTermWithin30dDeadlineCount > 0 ||
    probationExceedsCapCount > 0 ||
    art20ViolationCount > 0;

  return {
    asOf,
    horizonDays: parsed.horizonDays,
    legalEntityId: parsed.legalEntityId ?? null,
    hasOverdueViolations,
    summary: {
      totalActionable: actionable.length,
      returnedCount: boundedItems.length,
      probationOverdueCount,
      probationEndingCount,
      fixedTermPast30dAutoIndefiniteCount,
      fixedTermWithin30dDeadlineCount,
      fixedTermExpiringCount,
      finalFixedTermMustIndefiniteCount,
      art20AutoIndefiniteCount,
      mustConvertToIndefiniteCount,
      probationExceedsCapCount,
      draftAddendumCount,
      hasOverdueViolations,
    },
    items: boundedItems,
  };
}

export const contractConversionHubQuery = defineQuery({
  name: 'hr.contract.conversion_hub',
  input: zHrContractConversionHubInput,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input) => ({
    scope: 'hr.contract_conversion_hub',
    ...(input.bucket !== undefined ? { bucket: input.bucket } : {}),
    horizon_days: `days_${input.horizonDays ?? 30}`,
  }),
  handler: async (ctx, input): Promise<HrContractConversionHubResult> =>
    loadContractConversionHub(ctx, input),
});

export const contractConversionAiStatusQuery = defineQuery({
  name: 'hr.contract.conversion_ai_status',
  input: zHrContractConversionAiStatusAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<HrContractConversionAiStatusResult> => {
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

export const contractConversionAiAuditCommand = defineCommand({
  name: 'hr.contract.conversion_ai_audit',
  input: zHrContractConversionAiAuditCommandInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrContractConversionAiAuditCommandInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrContractConversionAiAuditCommandInput.parse(input);
    await ensureLegalEntityScope(ctx, parsed.legalEntityId ?? undefined);
    ctx.audit({
      asOf: parsed.asOf,
      ...(parsed.legalEntityId !== undefined && parsed.legalEntityId !== null
        ? { legalEntityId: parsed.legalEntityId }
        : {}),
      outcome: parsed.outcome,
      language: parsed.language,
      totalActionable: parsed.totalActionable,
      probationOverdueCount: parsed.probationOverdueCount,
      probationEndingCount: parsed.probationEndingCount,
      fixedTermPast30dAutoIndefiniteCount: parsed.fixedTermPast30dAutoIndefiniteCount,
      fixedTermWithin30dDeadlineCount: parsed.fixedTermWithin30dDeadlineCount,
      fixedTermExpiringCount: parsed.fixedTermExpiringCount,
      finalFixedTermMustIndefiniteCount: parsed.finalFixedTermMustIndefiniteCount,
      hasOverdueViolations: parsed.hasOverdueViolations,
    });
    return { ok: true };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrQueries signature and avoids union explosion in .d.ts emit.
export const hrContractConversionQueries: QueryDef<any, any>[] = [
  contractConversionHubQuery,
  contractConversionAiStatusQuery,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() / hrCommands signature and avoids union explosion in .d.ts emit.
export const hrContractConversionCommands: CommandDef<any, any>[] = [
  contractConversionAiAuditCommand,
];
