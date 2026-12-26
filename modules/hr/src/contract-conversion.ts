// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28A (S28-1, #8748): Unified Labor Code 2019 Art. 20/25 Probation & Contract Conversion Hub query,
// AI kill-switch status query, and zero-PII metered Ly compliance audit command.
// Architecture & security invariants:
// - Flat single-table Kysely batch queries only (zero `.leftJoin`/`.innerJoin` chains, zero N+1, lean tsc RSS).
// - Tenant-scoped (`org_id` + RLS + `legalEntityScopeSql` + `assertLegalEntityAllowed`) & `erased_at IS NULL`.
// - `hr.contract.conversion_ai_audit` (`risk: 'R0'`) records aggregate bucket counts only (zero PII/UUIDs).
import { sql } from 'kysely';
import {
  isGlobalPack,
  tableWrite,
  vietnamToday,
  zHrContractConversionAiAuditCommandInput,
  zHrContractConversionAiStatusAsk,
  zHrContractConversionHubInput,
  zHrContractOneClickConvertInput,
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
  type HrContractOneClickConvertInput,
  type HrContractOneClickConvertItemResult,
  type HrContractOneClickConvertResult,
  type HrContractOneClickMode,
  type HrContractType,
  type HrPayBasis,
  type HrPayFunction,
  type HrProbationDecision,
  type HrProbationRoleTier,
  type HrRegion,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import {
  addCalendarDaysIso,
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  diffCalendarDays,
  evaluateArt20OverdueConversion,
  evaluateProbationExtensionCap,
  parseIsoCalendarDate,
  resolveSuggestedRenewalSchedule,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandDef, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import {
  EMPLOYMENT_COLUMNS,
  MANAGERS,
  TERMS_SELECT_COLUMNS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  prepareEmploymentTerms,
  termsView,
  userOf,
  type TermsRow,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { resolveSelfEmployee } from './self-helpers.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  requireStage6bRole,
} from './stage6b-shared.ts';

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

async function loadOrgGlobalPack(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<boolean> {
  const tenantLocale = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const localizationPack: LocalizationPack =
    tenantLocale?.localization_pack === 'global' ? 'global' : 'vn';
  return isGlobalPack(localizationPack);
}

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

  const [departments, employments, reviews, addendums, globalPack]: [
    DepartmentRow[],
    EmploymentRow[],
    ProbationReviewRow[],
    AddendumRow[],
    boolean,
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
    loadOrgGlobalPack(ctx),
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
    // Apply the effective_from <= asOf cutoff only for explicit historical asOf snapshots;
    // the live Hub (asOf omitted) must reflect already-signed future-dated renewals/conversions
    // (e.g., 1-click indefinite conversion effective contractEndOn + 1) so handled rows exit immediately.
    const empTerms =
      parsed.asOf !== undefined
        ? rawTerms.filter((t) => iso(t.effective_from) <= asOf)
        : rawTerms;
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

    let probationCapDays: number | null = null;
    let probationUsedDays: number | null = null;
    let probationRemainingCapDays: number | null = null;
    let maxProbationExtendedUntil: string | null = null;
    let probationExceedsCap = false;

    if (effectiveProbationEndOn !== null && !globalPack) {
      const effectiveRoleTier: HrProbationRoleTier = probationRoleTier ?? 'other';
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
          } else if (
            activeReview?.decision === 'pass' ||
            activeReview?.decision === 'extend' ||
            (!globalPack && (probationRemainingCapDays ?? 0) === 0)
          ) {
            recommendedAction = 'convert_to_official';
            statutoryReason = globalPack
              ? `Probation ended ${Math.abs(probDaysRemaining)} day(s) ago (${effectiveProbationEndOn}); convert to official employment.`
              : `Đã quá hạn kết thúc thử việc ${Math.abs(probDaysRemaining)} ngày (${effectiveProbationEndOn}) theo Điều 27 BLLĐ 2019; cần chuyển hợp đồng chính thức.`;
          } else {
            recommendedAction = 'review_probation';
            statutoryReason = globalPack
              ? `Probation ended ${Math.abs(probDaysRemaining)} day(s) ago (${effectiveProbationEndOn}); review probation outcome or extend probation.`
              : `Đã quá hạn kết thúc thử việc ${Math.abs(probDaysRemaining)} ngày (${effectiveProbationEndOn}) theo Điều 27 BLLĐ 2019; còn tối đa ${probationRemainingCapDays ?? 0} ngày trong trần Điều 25.`;
          }
        } else if (probDaysRemaining <= parsed.horizonDays) {
          bucket = 'probation_ending';
          daysDelta = probDaysRemaining;
          if (activeReview?.decision === 'pass') {
            recommendedAction = 'convert_to_official';
            statutoryReason = globalPack
              ? `Probation review passed; ${probDaysRemaining} day(s) left to finalize official employment (due ${effectiveProbationEndOn}).`
              : `Đã đạt đánh giá thử việc; còn ${probDaysRemaining} ngày để ký hợp đồng chính thức (hạn ${effectiveProbationEndOn}).`;
          } else {
            recommendedAction = 'review_probation';
            statutoryReason = globalPack
              ? `Probation ends in ${probDaysRemaining} day(s) (${effectiveProbationEndOn}); record probation review outcome.`
              : `Thử việc kết thúc sau ${probDaysRemaining} ngày (${effectiveProbationEndOn}); thông báo kết quả theo Điều 27 BLLĐ 2019.`;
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

const PROBATION_REVIEW_WRITE_COLUMNS = [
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
  'decided_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const CONVERSION_ADDENDUM_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'employee_id',
  'employment_id',
  'addendum_number',
  'effective_on',
  'change_summary',
  'previous_pay_rate',
  'new_pay_rate',
  'status',
  'issued_at',
  'created_by',
  'created_at',
  'updated_at',
] as const;

type LockedEmployeeRow = {
  id: string;
  legal_entity_id: string;
  status: string;
  erased_at: Date | string | null;
  is_foreign: boolean;
};

type FullEmploymentRow = TermsRow & {
  created_at: Date | string;
};

function payRateOfTerms(row: {
  payBasis: HrPayBasis;
  baseWage: string;
  hourlyRate: string | null;
  pieceRate: string | null;
}): string {
  if (row.payBasis === 'hourly') return row.hourlyRate ?? row.baseWage;
  if (row.payBasis === 'piece_rate') return row.pieceRate ?? row.baseWage;
  return row.baseWage;
}

function resolveNextEffectiveFrom(
  requested: string | undefined,
  newestEffectiveFrom: string,
  preferredDefault: string,
): string {
  if (requested !== undefined) {
    if (requested <= newestEffectiveFrom) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_NEWER',
        422,
        'Ngày hiệu lực hợp đồng mới phải sau ngày hiệu lực của dòng hợp đồng gần nhất',
      );
    }
    return requested;
  }
  if (preferredDefault > newestEffectiveFrom) return preferredDefault;
  const nextDay = addCalendarDaysIso(newestEffectiveFrom, 1);
  if (!nextDay) {
    throw new DomainError('HR_CONTRACT_INVALID', 422, 'Không thể xác định ngày hiệu lực kế tiếp');
  }
  return nextDay;
}

export const contractOneClickConvertCommand = defineCommand({
  name: 'hr.contract.one_click_convert',
  input: zHrContractOneClickConvertInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'probation_review', PROBATION_REVIEW_WRITE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', ['advance_terms_snapshot']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', CONVERSION_ADDENDUM_COLUMNS),
  ],
  handler: async (ctx, rawInput: HrContractOneClickConvertInput): Promise<HrContractOneClickConvertResult> => {
    const actorUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const parsed = zHrContractOneClickConvertInput.parse(rawInput);

    const sortedEmployeeIds = [...new Set(parsed.items.map((item) => item.employeeId))].sort((a, b) =>
      a.localeCompare(b),
    );

    // Acquire advisory erasure locks in sorted employee order before any FOR UPDATE row locks.
    for (const employeeId of sortedEmployeeIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, employeeId);
    }

    const lockedEmployees: LockedEmployeeRow[] = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'legal_entity_id', 'status', 'erased_at', 'is_foreign'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', sortedEmployeeIds)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const employeeById = new Map(lockedEmployees.map((row) => [row.id, row]));
    for (const employeeId of sortedEmployeeIds) {
      const emp = employeeById.get(employeeId);
      if (!emp) {
        throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
      }
      if (emp.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
      }
      if (emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Nhân viên đã ngừng làm việc');
      }
      await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
    }

    const [allEmployments, allReviews, globalPack]: [FullEmploymentRow[], ProbationReviewRow[], boolean] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['created_at', ...TERMS_SELECT_COLUMNS])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', sortedEmployeeIds)
          .where(legalEntityScopeSql('legal_entity_id'))
          .orderBy('employee_id', 'asc')
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute() as Promise<FullEmploymentRow[]>,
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
          .where('employee_id', 'in', sortedEmployeeIds)
          .where(legalEntityScopeSql('legal_entity_id'))
          .orderBy('employee_id', 'asc')
          .orderBy('decided_at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute(),
        loadOrgGlobalPack(ctx),
      ]);

    const termsByEmp = new Map<string, FullEmploymentRow[]>();
    for (const row of allEmployments) {
      const arr = termsByEmp.get(row.employee_id) ?? [];
      arr.push(row);
      termsByEmp.set(row.employee_id, arr);
    }
    const latestReviewByEmp = new Map<string, ProbationReviewRow>();
    for (const row of allReviews) {
      if (!latestReviewByEmp.has(row.employee_id)) {
        latestReviewByEmp.set(row.employee_id, row);
      }
    }

    const todayVn = vietnamToday();
    const callerSelfEmployee = await resolveSelfEmployee(ctx.trx, ctx.orgId, actorUserId);
    const results: HrContractOneClickConvertItemResult[] = [];
    const auditEntries: {
      employeeId: string;
      mode: HrContractOneClickMode;
      employmentId: string;
      probationReviewId: string | null;
      addendumId: string;
      effectiveFrom: string;
      contractType: HrContractType;
      fixedTermSequence: number | null;
      extendedUntil: string | null;
      art20Override: boolean;
      hasNote: boolean;
    }[] = [];

    for (const item of parsed.items) {
      const emp = employeeById.get(item.employeeId)!;
      const rawTerms = termsByEmp.get(item.employeeId) ?? [];
      const termsAsc = rawTerms.map((r) => termsView(r));
      const newest = termsAsc.length > 0 ? termsAsc[termsAsc.length - 1]! : null;
      if (!newest) {
        throw new DomainError(
          'HR_CONTRACT_INVALID',
          422,
          'Nhân viên chưa có dòng điều khoản lao động ban đầu để thực hiện chuyển đổi',
        );
      }
      if (
        item.expectedLatestEmploymentId !== undefined &&
        newest.id !== item.expectedLatestEmploymentId
      ) {
        throw new DomainError(
          'HR_CONTRACT_INVALID',
          409,
          'Hồ sơ điều khoản lao động vừa được cập nhật bởi thao tác khác. Vui lòng tải lại dữ liệu trước khi lưu.',
        );
      }

      if (callerSelfEmployee && callerSelfEmployee.id === item.employeeId) {
        await assertStage6bNotSelfApprover(
          ctx.trx,
          ctx.orgId,
          actorUserId,
          role,
          item.employeeId,
          null,
          true,
        );
      }

      const termsCreatedAsc = rawTerms.map((r) => ({
        effectiveFrom: iso(r.effective_from),
        probationEndOn: r.probation_end_on === null ? null : iso(r.probation_end_on),
        createdAt: isoTimestamp(r.created_at),
      }));
      const rawLatestReview = latestReviewByEmp.get(item.employeeId);
      const activeReview = isProbationReviewStillActive(rawLatestReview, termsCreatedAsc)
        ? rawLatestReview
        : undefined;

      const art20 = analyzeContractRenewalHistory(
        termsAsc.map((t) => ({
          effectiveFrom: t.effectiveFrom,
          contractType: t.contractType,
          contractForm: t.contractForm,
          termMonths: t.termMonths,
          contractEndOn: t.contractEndOn,
          fixedTermSequence: t.fixedTermSequence,
          probationEndOn: t.probationEndOn,
        })),
      );

      if (item.mode === 'extend_probation') {
        if (newest.probationEndOn === null) {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Nhân viên hiện không có giai đoạn thử việc đang hiệu lực để gia hạn',
          );
        }
        if (activeReview?.decision === 'pass' || activeReview?.decision === 'terminate') {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Đánh giá thử việc của nhân viên đã được chốt, không thể gia hạn thêm',
          );
        }

        let spellIdx = termsAsc.length - 1;
        while (spellIdx > 0 && termsAsc[spellIdx - 1]?.probationEndOn !== null) {
          spellIdx -= 1;
        }
        const probationStartFrom = termsAsc[spellIdx]?.effectiveFrom ?? newest.effectiveFrom;
        const currentProbationEndOn =
          activeReview?.decision === 'extend' && activeReview.extended_until
            ? iso(activeReview.extended_until)
            : newest.probationEndOn;

        const extendedUntil = item.extendedUntil!;
        if (extendedUntil <= currentProbationEndOn) {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Ngày gia hạn thử việc phải sau ngày kết thúc thử việc hiện tại',
          );
        }

        const boundedStart = probationStartFrom <= currentProbationEndOn ? probationStartFrom : currentProbationEndOn;
        let nextProbationRoleTier: HrProbationRoleTier | null = newest.probationRoleTier;
        if (!globalPack) {
          const effectiveRoleTier: HrProbationRoleTier = newest.probationRoleTier ?? 'other';
          nextProbationRoleTier = effectiveRoleTier;
          const capEval = evaluateProbationExtensionCap({
            probationRoleTier: effectiveRoleTier,
            probationStartOn: boundedStart,
            currentProbationEndOn,
            proposedExtendedUntil: extendedUntil,
          });
          if (capEval.exceedsCap) {
            throw new DomainError(
              'HR_PROBATION_CAP_EXCEEDED',
              422,
              `Gia hạn thử việc đến ${extendedUntil} vượt trần ${capEval.capDays} ngày theo ${capEval.cite} (tối đa đến ${capEval.maxExtendedUntil})`,
              {
                probationRoleTier: effectiveRoleTier,
                capDays: capEval.capDays,
                usedDays: capEval.usedDays,
                proposedTotalDays: capEval.proposedTotalDays,
                maxExtendedUntil: capEval.maxExtendedUntil,
              },
            );
          }
        }

        const preferredEffective =
          todayVn > newest.effectiveFrom && todayVn <= extendedUntil
            ? todayVn
            : (addCalendarDaysIso(newest.effectiveFrom, 1) ?? todayVn);
        const effectiveFrom = resolveNextEffectiveFrom(
          item.effectiveFrom,
          newest.effectiveFrom,
          preferredEffective,
        );
        if (extendedUntil < effectiveFrom) {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Ngày gia hạn thử việc không thể trước ngày hiệu lực của bản ghi gia hạn',
          );
        }

        await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, emp.legal_entity_id, effectiveFrom.slice(0, 7));

        const prepared = prepareEmploymentTerms(
          {
            effectiveFrom,
            contractType: newest.contractType,
            region: item.region ?? newest.region,
            baseWage: item.baseWage ?? newest.baseWage,
            payFunction: item.payFunction ?? newest.payFunction,
            payBasis: item.payBasis ?? newest.payBasis,
            ...(newest.hourlyRate !== null || item.hourlyRate !== undefined
              ? { hourlyRate: item.hourlyRate !== undefined ? item.hourlyRate : newest.hourlyRate }
              : {}),
            ...(newest.pieceRate !== null || item.pieceRate !== undefined
              ? { pieceRate: item.pieceRate !== undefined ? item.pieceRate : newest.pieceRate }
              : {}),
            ...(newest.scheduledHoursPerDay !== null || item.scheduledHoursPerDay !== undefined
              ? {
                  scheduledHoursPerDay:
                    item.scheduledHoursPerDay !== undefined
                      ? item.scheduledHoursPerDay
                      : newest.scheduledHoursPerDay,
                }
              : {}),
            taxResident: item.taxResident ?? newest.taxResident,
            ...(newest.contractForm !== null ? { contractForm: newest.contractForm } : {}),
            ...(newest.termMonths !== null ? { termMonths: newest.termMonths } : {}),
            ...(newest.contractEndOn !== null ? { contractEndOn: newest.contractEndOn } : {}),
            fixedTermSequence: newest.fixedTermSequence,
            probationRoleTier: nextProbationRoleTier,
            probationEndOn: extendedUntil,
            probationWage: newest.probationWage,
          },
          newest.payFunction,
          {
            ...(newest.contractType === 'fixed_term'
              ? { contractAnchorStart: art20.activeContractStartDate ?? newest.effectiveFrom }
              : {}),
            isGlobalPack: globalPack,
          },
        );

        const insertedEmployment = await ctx.trx
          .insertInto('ludy_hr.payroll_employment')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: item.employeeId,
            ...prepared,
            created_by: actorUserId,
            created_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const reviewPeriodEnd =
          currentProbationEndOn >= boundedStart ? currentProbationEndOn : boundedStart;
        const insertedReview = await ctx.trx
          .insertInto('ludy_hr.probation_review')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: item.employeeId,
            reviewer_user_id: actorUserId,
            probation_end_on: currentProbationEndOn,
            period_start: boundedStart,
            period_end: reviewPeriodEnd,
            completed_tasks_count: 0,
            completed_tasks_snapshot: '[]',
            projects_available: false,
            attendance_snapshot: '{}',
            decision: 'extend',
            extended_until: extendedUntil,
            review_note: item.note ?? null,
            decided_at: ctx.now,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const { rows: uuidRows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
        const addendumId = uuidRows[0]?.id;
        if (!addendumId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
        const compactDate = effectiveFrom.replace(/-/g, '');
        const addendumNumber = `GH-TV-${compactDate}-${addendumId.slice(-6).toUpperCase()}`;
        const noteSuffix = item.note ? ` (${item.note.trim()})` : '';
        const changeSummary = (
          globalPack
            ? `Extended probation period through ${extendedUntil}.${noteSuffix}`
            : `Gia hạn thời gian thử việc đến hết ngày ${extendedUntil} theo Điều 25 BLLĐ 2019.${noteSuffix}`
        ).slice(0, 2000);

        await ctx.trx
          .insertInto('ludy_hr.contract_addendum')
          .values({
            org_id: ctx.orgId,
            id: addendumId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: item.employeeId,
            employment_id: insertedEmployment.id,
            addendum_number: addendumNumber,
            effective_on: effectiveFrom,
            change_summary: changeSummary,
            previous_pay_rate: null,
            new_pay_rate: null,
            status: 'issued',
            issued_at: ctx.now,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();

        results.push({
          employeeId: item.employeeId,
          mode: item.mode,
          employmentId: insertedEmployment.id,
          probationReviewId: insertedReview.id,
          addendumId,
          addendumNumber,
          effectiveFrom: prepared.effective_from,
          contractType: prepared.contract_type,
          contractEndOn: prepared.contract_end_on,
          fixedTermSequence: prepared.fixed_term_sequence,
          extendedUntil,
          art20Override: false,
        });
        auditEntries.push({
          employeeId: item.employeeId,
          mode: item.mode,
          employmentId: insertedEmployment.id,
          probationReviewId: insertedReview.id,
          addendumId,
          effectiveFrom: prepared.effective_from,
          contractType: prepared.contract_type,
          fixedTermSequence: prepared.fixed_term_sequence,
          extendedUntil,
          art20Override: false,
          hasNote: Boolean(item.note),
        });
        continue;
      }

      if (item.mode === 'convert_probation') {
        if (
          newest.probationEndOn === null &&
          activeReview?.decision !== 'pass' &&
          newest.contractType !== 'none'
        ) {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Nhân viên hiện không trong giai đoạn thử việc để chuyển chính thức',
          );
        }
        if (activeReview?.decision === 'terminate') {
          throw new DomainError(
            'HR_PROBATION_PERIOD_INVALID',
            422,
            'Nhân viên đã có kết luận chấm dứt thử việc, không thể chuyển hợp đồng chính thức',
          );
        }

        const currentProbationEndOn =
          activeReview?.decision === 'extend' && activeReview.extended_until
            ? iso(activeReview.extended_until)
            : newest.probationEndOn;

        const schedule = resolveSuggestedRenewalSchedule({
          mode: 'probation_conversion',
          latestEffectiveFrom: newest.effectiveFrom,
          latestContractType: newest.contractType,
          latestTermMonths: newest.termMonths,
          latestContractEndOn: newest.contractEndOn,
          latestProbationEndOn: currentProbationEndOn,
          todayVn,
          art20,
        });

        const effectiveFrom = resolveNextEffectiveFrom(
          item.effectiveFrom,
          newest.effectiveFrom,
          schedule.effectiveFrom,
        );
        const targetContractType: HrContractType = item.contractType ?? schedule.contractType;
        if (targetContractType === 'none' && !item.contractEndOn && !schedule.contractEndOn) {
          throw new DomainError(
            'HR_CONTRACT_INVALID',
            422,
            'Hợp đồng lao động có thời hạn dưới 01 tháng phải có ngày kết thúc theo Điều 20 BLLĐ 2019',
          );
        }

        const resolvedTermMonths =
          targetContractType === 'fixed_term'
            ? item.termMonths !== undefined
              ? item.termMonths
              : item.contractEndOn !== undefined && item.contractEndOn !== null
                ? null
                : (schedule.termMonths ?? 12)
            : null;
        const resolvedContractEndOn =
          targetContractType === 'indefinite'
            ? null
            : item.contractEndOn !== undefined && item.contractEndOn !== null
              ? item.contractEndOn
              : item.termMonths !== undefined && item.termMonths !== null
                ? deriveFixedTermEndDateIso(effectiveFrom, item.termMonths)
                : (schedule.contractEndOn ??
                  (resolvedTermMonths !== null
                    ? deriveFixedTermEndDateIso(effectiveFrom, resolvedTermMonths)
                    : null));

        const isMidTermProbationConversion =
          targetContractType === 'fixed_term' &&
          art20.consecutiveFixedTermCount === 1 &&
          art20.activeFixedTermEndOn !== null &&
          effectiveFrom <= art20.activeFixedTermEndOn &&
          resolvedContractEndOn === art20.activeFixedTermEndOn &&
          (item.fixedTermSequence === undefined ||
            item.fixedTermSequence === null ||
            item.fixedTermSequence === (art20.activeFixedTermSequence ?? 1));

        const isDefiniteCurrentInProb =
          newest.contractType === 'fixed_term' ||
          (newest.contractType === 'none' && newest.contractEndOn !== null && newest.probationEndOn === null);
        const currentContractEndInProb = isDefiniteCurrentInProb
          ? (newest.contractEndOn ??
            (newest.contractType === 'fixed_term' && newest.termMonths !== null
              ? deriveFixedTermEndDateIso(newest.effectiveFrom, newest.termMonths)
              : art20.activeFixedTermEndOn))
          : null;
        const probEvalDate = effectiveFrom > todayVn ? effectiveFrom : todayVn;
        const probArt20Eval = evaluateArt20OverdueConversion({
          contractEndOn: currentContractEndInProb,
          asOf: probEvalDate,
          consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
        });

        const isDefiniteTerm = targetContractType === 'fixed_term' || targetContractType === 'none';
        const isArt20Override =
          isDefiniteTerm &&
          !isMidTermProbationConversion &&
          (art20.consecutiveFixedTermCount >= 2 || probArt20Eval.art20AutoIndefiniteTriggered);

        if (isArt20Override) {
          if (!item.art20ExceptionCode || !item.art20ExceptionNote) {
            const msg = probArt20Eval.art20AutoIndefiniteTriggered
              ? 'Hợp đồng xác định thời hạn đã quá hạn trên 30 ngày theo Điều 20(2)(b) Bộ luật Lao động 2019 và mặc nhiên chuyển sang không xác định thời hạn. Không thể ký tiếp hợp đồng xác định thời hạn nếu không có ngoại lệ luật định.'
              : 'Nhân viên đã ký đủ 2 hợp đồng lao động xác định thời hạn liên tiếp theo Điều 20(2) Bộ luật Lao động 2019. Lần tiếp theo phải chuyển sang hợp đồng không xác định thời hạn hoặc chọn ngoại lệ luật định kèm ghi chú kiểm toán.';
            throw new DomainError('HR_ART20_INDEFINITE_REQUIRED', 422, msg, {
              consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
              daysPastExpiry: probArt20Eval.daysPastExpiry,
            });
          }
          if (item.art20ExceptionCode !== 'foreign_employee') {
            throw new DomainError(
              'HR_ART20_INDEFINITE_REQUIRED',
              422,
              'Ngoại lệ ký hợp đồng xác định thời hạn sau ngưỡng Điều 20(2) khi chuyển chính thức chỉ áp dụng cho lao động nước ngoài theo Điều 151(2) BLLĐ 2019; các trường hợp khác phải chuyển sang hợp đồng không xác định thời hạn.',
              {
                consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
                daysPastExpiry: probArt20Eval.daysPastExpiry,
                art20ExceptionCode: item.art20ExceptionCode,
              },
            );
          }
          if (item.art20ExceptionCode === 'foreign_employee' && !emp.is_foreign) {
            throw new DomainError(
              'HR_ART20_EXCEPTION_MISMATCH',
              422,
              'Hồ sơ nhân viên chưa đánh dấu là lao động nước ngoài để áp dụng ngoại lệ Điều 151(2)',
            );
          }
        }

        let resolvedSequence: number | null = null;
        if (targetContractType === 'fixed_term') {
          if (isMidTermProbationConversion) {
            resolvedSequence = art20.activeFixedTermSequence ?? art20.consecutiveFixedTermCount;
          } else if (isArt20Override) {
            resolvedSequence = 2;
          } else if (art20.consecutiveFixedTermCount === 1) {
            resolvedSequence = 2;
          } else {
            resolvedSequence = item.fixedTermSequence ?? 1;
          }
        }

        await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, emp.legal_entity_id, effectiveFrom.slice(0, 7));

        const nextForm: HrContractForm =
          item.contractForm ??
          (newest.contractForm && newest.contractForm !== 'oral' ? newest.contractForm : 'electronic');
        const nextPayBasis: HrPayBasis = item.payBasis ?? newest.payBasis;
        const nextRegion: HrRegion = item.region ?? newest.region;
        const nextPayFunction: HrPayFunction = item.payFunction ?? newest.payFunction;
        const nextBaseWage = item.baseWage ?? newest.baseWage;
        const nextHourlyRate =
          nextPayBasis === 'hourly' ? (item.hourlyRate !== undefined ? item.hourlyRate : newest.hourlyRate) : null;
        const nextPieceRate =
          nextPayBasis === 'piece_rate' ? (item.pieceRate !== undefined ? item.pieceRate : newest.pieceRate) : null;
        const nextScheduledHours =
          nextPayBasis === 'hourly'
            ? (item.scheduledHoursPerDay !== undefined ? item.scheduledHoursPerDay : newest.scheduledHoursPerDay)
            : null;

        const prepared = prepareEmploymentTerms(
          {
            effectiveFrom,
            contractType: targetContractType,
            region: nextRegion,
            baseWage: nextBaseWage,
            payFunction: nextPayFunction,
            payBasis: nextPayBasis,
            ...(nextHourlyRate !== null ? { hourlyRate: nextHourlyRate } : {}),
            ...(nextPieceRate !== null ? { pieceRate: nextPieceRate } : {}),
            ...(nextScheduledHours !== null ? { scheduledHoursPerDay: nextScheduledHours } : {}),
            taxResident: item.taxResident ?? newest.taxResident,
            contractForm: nextForm,
            ...(resolvedTermMonths !== null ? { termMonths: resolvedTermMonths } : {}),
            ...(resolvedContractEndOn !== null ? { contractEndOn: resolvedContractEndOn } : {}),
            fixedTermSequence: resolvedSequence,
            probationRoleTier: null,
            probationEndOn: null,
            probationWage: null,
          },
          nextPayFunction,
          {
            ...(isMidTermProbationConversion && art20.activeContractStartDate
              ? { contractAnchorStart: art20.activeContractStartDate }
              : {}),
            isGlobalPack: globalPack,
          },
        );

        let probationReviewId: string | null = activeReview?.id ?? null;
        if (newest.probationEndOn !== null && activeReview?.decision !== 'pass') {
          let spellIdx = termsAsc.length - 1;
          while (spellIdx > 0 && termsAsc[spellIdx - 1]?.probationEndOn !== null) {
            spellIdx -= 1;
          }
          const periodStart = termsAsc[spellIdx]?.effectiveFrom ?? newest.effectiveFrom;
          const rawEnd = currentProbationEndOn ?? effectiveFrom;
          const periodEnd = rawEnd >= periodStart ? rawEnd : periodStart;
          const insertedReview = await ctx.trx
            .insertInto('ludy_hr.probation_review')
            .values({
              org_id: ctx.orgId,
              legal_entity_id: emp.legal_entity_id,
              employee_id: item.employeeId,
              reviewer_user_id: actorUserId,
              probation_end_on: currentProbationEndOn,
              period_start: periodStart,
              period_end: periodEnd,
              completed_tasks_count: 0,
              completed_tasks_snapshot: '[]',
              projects_available: false,
              attendance_snapshot: '{}',
              decision: 'pass',
              extended_until: null,
              review_note: item.note ?? null,
              decided_at: ctx.now,
              created_by: actorUserId,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          probationReviewId = insertedReview.id;
        }

        const insertedEmployment = await ctx.trx
          .insertInto('ludy_hr.payroll_employment')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: item.employeeId,
            ...prepared,
            created_by: actorUserId,
            created_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const { rows: uuidRows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
        const addendumId = uuidRows[0]?.id;
        if (!addendumId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
        const compactDate = effectiveFrom.replace(/-/g, '');
        const addendumNumber = isArt20Override
          ? `ART20-${compactDate}-${addendumId.slice(-6).toUpperCase()}`
          : `CN-HD-${compactDate}-${addendumId.slice(-6).toUpperCase()}`;
        const contractLabel =
          prepared.contract_type === 'indefinite'
            ? 'không xác định thời hạn'
            : prepared.contract_type === 'fixed_term'
              ? 'xác định thời hạn'
              : 'dưới 01 tháng';
        const globalContractLabel =
          prepared.contract_type === 'indefinite'
            ? 'indefinite-term'
            : prepared.contract_type === 'fixed_term'
              ? 'fixed-term'
              : 'under-1-month';
        const noteSuffix = item.note ? ` (${item.note.trim()})` : '';
        const changeSummary =
          isArt20Override && item.art20ExceptionCode && item.art20ExceptionNote
            ? `[Ngoại lệ Điều 20(2): ${item.art20ExceptionCode}] ${item.art20ExceptionNote.trim()}`.slice(0, 2000)
            : (globalPack
                ? `Converted to official employment (${globalContractLabel}) effective ${effectiveFrom}.${noteSuffix}`
                : `Chuyển sang hợp đồng lao động chính thức (${contractLabel}) kể từ ngày ${effectiveFrom}.${noteSuffix}`
              ).slice(0, 2000);
        const previousPayRate = newest.probationWage ?? payRateOfTerms(newest);
        const newPayRate = payRateOfTerms({
          payBasis: prepared.pay_basis,
          baseWage: prepared.base_wage,
          hourlyRate: prepared.hourly_rate,
          pieceRate: prepared.piece_rate,
        });

        await ctx.trx
          .insertInto('ludy_hr.contract_addendum')
          .values({
            org_id: ctx.orgId,
            id: addendumId,
            legal_entity_id: emp.legal_entity_id,
            employee_id: item.employeeId,
            employment_id: insertedEmployment.id,
            addendum_number: addendumNumber,
            effective_on: effectiveFrom,
            change_summary: changeSummary,
            previous_pay_rate: previousPayRate,
            new_pay_rate: newPayRate,
            status: 'issued',
            issued_at: ctx.now,
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();

        results.push({
          employeeId: item.employeeId,
          mode: item.mode,
          employmentId: insertedEmployment.id,
          probationReviewId,
          addendumId,
          addendumNumber,
          effectiveFrom: prepared.effective_from,
          contractType: prepared.contract_type,
          contractEndOn: prepared.contract_end_on,
          fixedTermSequence: prepared.fixed_term_sequence,
          extendedUntil: null,
          art20Override: isArt20Override,
        });
        auditEntries.push({
          employeeId: item.employeeId,
          mode: item.mode,
          employmentId: insertedEmployment.id,
          probationReviewId,
          addendumId,
          effectiveFrom: prepared.effective_from,
          contractType: prepared.contract_type,
          fixedTermSequence: prepared.fixed_term_sequence,
          extendedUntil: null,
          art20Override: isArt20Override,
          hasNote: Boolean(item.note),
        });
        continue;
      }

      // 'convert_contract' | 'renew_contract'
      const isDefiniteCurrent =
        newest.contractType === 'fixed_term' ||
        (newest.contractType === 'none' && newest.contractEndOn !== null && newest.probationEndOn === null);
      const currentContractEndOn = isDefiniteCurrent
        ? (newest.contractEndOn ??
          (newest.contractType === 'fixed_term' && newest.termMonths !== null
            ? deriveFixedTermEndDateIso(newest.effectiveFrom, newest.termMonths)
            : art20.activeFixedTermEndOn))
        : null;

      const schedule = resolveSuggestedRenewalSchedule({
        mode: 'contract_renewal',
        latestEffectiveFrom: newest.effectiveFrom,
        latestContractType: newest.contractType,
        latestTermMonths: newest.termMonths,
        latestContractEndOn: currentContractEndOn,
        latestProbationEndOn: null,
        todayVn,
        art20,
      });

      const effectiveFrom = resolveNextEffectiveFrom(
        item.effectiveFrom,
        newest.effectiveFrom,
        schedule.effectiveFrom,
      );
      const evalDate = effectiveFrom > todayVn ? effectiveFrom : todayVn;
      const art20Eval = evaluateArt20OverdueConversion({
        contractEndOn: currentContractEndOn,
        asOf: evalDate,
        consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
      });

      const defaultContractType: HrContractType =
        item.mode === 'convert_contract'
          ? 'indefinite'
          : art20Eval.mustConvertToIndefinite
            ? 'indefinite'
            : schedule.contractType;
      const targetContractType: HrContractType = item.contractType ?? defaultContractType;

      if (targetContractType === 'none' && !item.contractEndOn) {
        throw new DomainError(
          'HR_CONTRACT_INVALID',
          422,
          'Hợp đồng lao động có thời hạn dưới 01 tháng phải có ngày kết thúc theo Điều 20 BLLĐ 2019',
        );
      }

      const isDefiniteTarget = targetContractType === 'fixed_term' || targetContractType === 'none';
      const hasExceptionOverride = Boolean(item.art20ExceptionCode && item.art20ExceptionNote);
      const art20BlockedByCap = art20.consecutiveFixedTermCount >= 2;
      const art20BlockedBy30dOverdue = art20Eval.art20AutoIndefiniteTriggered;
      const isArt20Override = isDefiniteTarget && (art20BlockedByCap || art20BlockedBy30dOverdue);

      if (isArt20Override) {
        if (!hasExceptionOverride) {
          const message = art20BlockedBy30dOverdue
            ? 'Hợp đồng xác định thời hạn đã quá hạn trên 30 ngày theo Điều 20(2)(b) Bộ luật Lao động 2019 và mặc nhiên chuyển sang không xác định thời hạn. Không thể ký tiếp hợp đồng xác định thời hạn nếu không có ngoại lệ luật định.'
            : 'Nhân viên đã ký đủ 2 hợp đồng lao động xác định thời hạn liên tiếp theo Điều 20(2) Bộ luật Lao động 2019. Lần tiếp theo phải chuyển sang hợp đồng không xác định thời hạn hoặc chọn ngoại lệ luật định kèm ghi chú kiểm toán.';
          throw new DomainError('HR_ART20_INDEFINITE_REQUIRED', 422, message, {
            consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
            daysPastExpiry: art20Eval.daysPastExpiry,
          });
        }
        if (art20BlockedBy30dOverdue && item.art20ExceptionCode !== 'foreign_employee') {
          throw new DomainError(
            'HR_ART20_INDEFINITE_REQUIRED',
            422,
            'Hợp đồng xác định thời hạn đã quá hạn trên 30 ngày theo Điều 20(2)(b) Bộ luật Lao động 2019 nên mặc nhiên trở thành không xác định thời hạn; chỉ lao động nước ngoài theo Điều 151(2) mới được ký tiếp hợp đồng xác định thời hạn.',
            {
              consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
              daysPastExpiry: art20Eval.daysPastExpiry,
              art20ExceptionCode: item.art20ExceptionCode,
            },
          );
        }
        if (item.art20ExceptionCode === 'foreign_employee' && !emp.is_foreign) {
          throw new DomainError(
            'HR_ART20_EXCEPTION_MISMATCH',
            422,
            'Hồ sơ nhân viên chưa đánh dấu là lao động nước ngoài để áp dụng ngoại lệ Điều 151(2)',
          );
        }
      }

      let resolvedSequence: number | null = null;
      if (targetContractType === 'fixed_term') {
        if (isArt20Override) {
          resolvedSequence = 2;
        } else if (art20.consecutiveFixedTermCount === 1) {
          if (item.fixedTermSequence === 1) {
            throw new DomainError(
              'HR_CONTRACT_INVALID',
              422,
              'Nhân viên đã có 1 hợp đồng xác định thời hạn; lần gia hạn kế tiếp phải mang số lần 2 theo Điều 20(2) Bộ luật Lao động 2019',
            );
          }
          resolvedSequence = 2;
        } else {
          resolvedSequence = item.fixedTermSequence ?? 1;
        }
      }

      const resolvedTermMonths =
        targetContractType === 'fixed_term'
          ? item.termMonths !== undefined
            ? item.termMonths
            : item.contractEndOn !== undefined
              ? null
              : (newest.termMonths ?? 12)
          : null;
      const resolvedContractEndOn =
        targetContractType === 'indefinite'
          ? null
          : item.contractEndOn !== undefined
            ? item.contractEndOn
            : resolvedTermMonths !== null
              ? deriveFixedTermEndDateIso(effectiveFrom, resolvedTermMonths)
              : null;

      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, emp.legal_entity_id, effectiveFrom.slice(0, 7));

      const nextForm: HrContractForm =
        item.contractForm ??
        (newest.contractForm && newest.contractForm !== 'oral' ? newest.contractForm : 'electronic');
      const nextPayBasis: HrPayBasis = item.payBasis ?? newest.payBasis;
      const nextRegion: HrRegion = item.region ?? newest.region;
      const nextPayFunction: HrPayFunction = item.payFunction ?? newest.payFunction;
      const nextBaseWage = item.baseWage ?? newest.baseWage;
      const nextHourlyRate =
        nextPayBasis === 'hourly' ? (item.hourlyRate !== undefined ? item.hourlyRate : newest.hourlyRate) : null;
      const nextPieceRate =
        nextPayBasis === 'piece_rate' ? (item.pieceRate !== undefined ? item.pieceRate : newest.pieceRate) : null;
      const nextScheduledHours =
        nextPayBasis === 'hourly'
          ? (item.scheduledHoursPerDay !== undefined ? item.scheduledHoursPerDay : newest.scheduledHoursPerDay)
          : null;

      const prepared = prepareEmploymentTerms(
        {
          effectiveFrom,
          contractType: targetContractType,
          region: nextRegion,
          baseWage: nextBaseWage,
          payFunction: nextPayFunction,
          payBasis: nextPayBasis,
          ...(nextHourlyRate !== null ? { hourlyRate: nextHourlyRate } : {}),
          ...(nextPieceRate !== null ? { pieceRate: nextPieceRate } : {}),
          ...(nextScheduledHours !== null ? { scheduledHoursPerDay: nextScheduledHours } : {}),
          taxResident: item.taxResident ?? newest.taxResident,
          contractForm: nextForm,
          ...(resolvedTermMonths !== null ? { termMonths: resolvedTermMonths } : {}),
          ...(resolvedContractEndOn !== null ? { contractEndOn: resolvedContractEndOn } : {}),
          fixedTermSequence: resolvedSequence,
          probationRoleTier: null,
          probationEndOn: null,
          probationWage: null,
        },
        nextPayFunction,
        { isGlobalPack: globalPack },
      );

      const insertedEmployment = await ctx.trx
        .insertInto('ludy_hr.payroll_employment')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          employee_id: item.employeeId,
          ...prepared,
          created_by: actorUserId,
          created_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const { rows: uuidRows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
      const addendumId = uuidRows[0]?.id;
      if (!addendumId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
      const compactDate = effectiveFrom.replace(/-/g, '');
      const addendumNumber = isArt20Override
        ? `ART20-${compactDate}-${addendumId.slice(-6).toUpperCase()}`
        : `HDLD-${compactDate}-${addendumId.slice(-6).toUpperCase()}`;

      const noteSuffix = item.note ? ` (${item.note.trim()})` : '';
      const changeSummary = isArt20Override && item.art20ExceptionCode && item.art20ExceptionNote
        ? `[Ngoại lệ Điều 20(2): ${item.art20ExceptionCode}] ${item.art20ExceptionNote.trim()}`.slice(0, 2000)
        : prepared.contract_type === 'indefinite'
          ? (globalPack
              ? `Converted to indefinite-term contract effective ${effectiveFrom}.${noteSuffix}`
              : `Chuyển đổi sang hợp đồng lao động không xác định thời hạn theo Điều 20 BLLĐ 2019 từ ngày ${effectiveFrom}.${noteSuffix}`
            ).slice(0, 2000)
          : (globalPack
              ? `Renewed fixed-term contract (term ${prepared.fixed_term_sequence ?? 1}) from ${effectiveFrom} to ${prepared.contract_end_on ?? ''}.${noteSuffix}`
              : `Gia hạn hợp đồng lao động xác định thời hạn (lần ${prepared.fixed_term_sequence ?? 1}) từ ngày ${effectiveFrom} đến ${prepared.contract_end_on ?? ''}.${noteSuffix}`
            ).slice(0, 2000);

      const previousPayRate = payRateOfTerms(newest);
      const newPayRate = payRateOfTerms({
        payBasis: prepared.pay_basis,
        baseWage: prepared.base_wage,
        hourlyRate: prepared.hourly_rate,
        pieceRate: prepared.piece_rate,
      });

      await ctx.trx
        .insertInto('ludy_hr.contract_addendum')
        .values({
          org_id: ctx.orgId,
          id: addendumId,
          legal_entity_id: emp.legal_entity_id,
          employee_id: item.employeeId,
          employment_id: insertedEmployment.id,
          addendum_number: addendumNumber,
          effective_on: effectiveFrom,
          change_summary: changeSummary,
          previous_pay_rate: previousPayRate,
          new_pay_rate: newPayRate,
          status: 'issued',
          issued_at: ctx.now,
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();

      results.push({
        employeeId: item.employeeId,
        mode: item.mode,
        employmentId: insertedEmployment.id,
        probationReviewId: null,
        addendumId,
        addendumNumber,
        effectiveFrom: prepared.effective_from,
        contractType: prepared.contract_type,
        contractEndOn: prepared.contract_end_on,
        fixedTermSequence: prepared.fixed_term_sequence,
        extendedUntil: null,
        art20Override: isArt20Override,
      });
      auditEntries.push({
        employeeId: item.employeeId,
        mode: item.mode,
        employmentId: insertedEmployment.id,
        probationReviewId: null,
        addendumId,
        effectiveFrom: prepared.effective_from,
        contractType: prepared.contract_type,
        fixedTermSequence: prepared.fixed_term_sequence,
        extendedUntil: null,
        art20Override: isArt20Override,
        hasNote: Boolean(item.note) || Boolean(item.art20ExceptionNote),
      });
    }

    ctx.audit({
      convertedCount: results.length,
      items: [...auditEntries],
    });

    return {
      convertedCount: results.length,
      results,
    };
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
  contractOneClickConvertCommand,
];
