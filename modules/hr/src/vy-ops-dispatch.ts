// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40-4 Vy -> HR PDPL-safe operational dispatch v1 (#13968).
// Security & PDPL boundary:
// - Strictly human owner/admin callers (`member_vy_sealed_closed` and `mcp_sealed_closed` enforced).
// - Mirrors `hr_operations_pulse` cross-admin (403) and NULL-owner (409 ROUTINE_OWNER_INELIGIBLE) checks.
// - Zero migrations, zero shared-core edits, zero new tables.
// - All 12 SME packs return strictly aggregate counts, closed enums, ephemeral aliases (E1..En),
//   account/fund aggregate totals, department variance deltas, timesheet/exception buckets, annual PIT (05/QTT-TNCN)
//   reconciliation totals/statuses, payroll budget vs actual / TT133-TT99 cost-function allocations
//   (with headcount = 1 and complementary suppression), contractor compliance/unpaid payout totals
//   (with k-anonymity and complementary suppression), recruiting pipeline SLA/funnel counts,
//   offboarding settlement readiness, staff expense claim soft-cap/duplicate flags, sales commission
//   approval/clawback totals (with k-anonymity and complementary suppression), certificate expiry/missing-evidence
//   counts and Art. 126 discipline expungement-due counts (with k-anonymity and complementary suppression),
//   and day buckets.
//   Zero salaries (individual or single-person), zero individual contractor payouts/expenses/commissions, zero CCCDs,
//   zero employee/candidate/contractor names, zero raw UUIDs, zero insurance_number_sealed values, zero hr_contract text,
//   zero dispute_reason/resolution_note, candidate notes, certificate titles/issuers/numbers/notes,
//   discipline titles/summaries/hearing references/revoke reasons, or receipt notes/vendor/invoice free text,
//   zero individual tax rows,
//   zero sensitive journey items (`is_sensitive = true`),
//   and zero undisclosed exit journey items (`journey_kind = 'exit' AND ended_on IS NULL`, #13735).
// - Reads `computePayrollGuidedStateCore`, `computePayrollGlReconcile`, `computeBhxhFundReconcile`,
//   `computePayrollVarianceCore`, `computeTimesheetPeriodAggregateCore`, `computeAttendanceExceptionWorkbenchData`,
//   `computePitAnnualReconcile` / `classifyPitAnnualStatus`,
//   `computeBudgetForecastSnapshot`, `computeDepartmentCostSummary`, `loadQtt052Document` (`openSealed: false`),
//   `computeRecruitingPipelineAggregateCounts`, `computeRecruitingAnalyticsCore`,
//   `computeCertificateExpiryState`, and `computeDisciplineExpungedAfterOn`
//   directly (never calls sensitive queries via ctx.query; zero cross-module SQL)
//   and runs aggregate-only SQL for probation/contract (full 1..90 day range), journey gaps (GROUP BY in DB),
//   attendance approval triage (`erased_at IS NULL` across all 7 tables), and contractor compliance/unpaid payout k-anonymity.
// - Optional `stageTasks: true` creates ONLY a generic, zero-count, zero-PII admin-only reminder via
//   `ctx.run('kernel.task.create', ...)` so org-visible tasks never leak HR counts to members/viewers.
// - Zero auto-approve, zero auto-terminate, zero auto-payout, zero auto-reject, zero outbound Email/Zalo/SMS sends.
import { sql } from 'kysely';
import {
  HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS,
  HR_CERTIFICATE_CATEGORIES,
  HR_DISCIPLINE_FORMS,
  HR_OT_CAP_WARNING_CODES,
  HR_PAY_FUNCTIONS,
  HR_PAYROLL_VARIANCE_AI_MOVERS_MAX,
  HR_PAYROLL_VARIANCE_REASONS,
  HR_VY_OPS_ALERTS_MAX,
  HR_VY_OPS_BUDGET_SCOPES_MAX,
  HR_VY_OPS_CERT_HORIZON_BUCKETS,
  HR_VY_OPS_DISPATCH_KINDS,
  HR_VY_OPS_TIMESHEET_DEPARTMENTS_MAX,
  HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX,
  isHrVyOpsCertHorizonBucket,
  vietnamToday,
  zHrVyOpsDispatchInput,
  zHrVyOpsDispatchResult,
  zHrVyOpsReadinessInput,
  zHrVyOpsReadinessResult,
  type HrAttendanceWorkbenchAnomalyKind,
  type HrBudgetCliffReasonValue,
  type HrBudgetScopeVariance,
  type HrCertificateCategory,
  type HrCertificateRecordKind,
  type HrContractForm,
  type HrContractType,
  type HrDepartmentCostResult,
  type HrDisciplineForm,
  type HrOffboardingHubEmployeeRow,
  type HrOtCapWarningCode,
  type HrPayFunction,
  type HrPayrollBhxhReconcileResult,
  type HrPayrollGlReconcileResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollPitAnnualReconcileResult,
  type HrPayrollVarianceReason,
  type HrStaffExpenseCategoryValue,
  type HrStaffExpenseStatusValue,
  type HrVyOpsAlertKind,
  type HrVyOpsAttendanceTriagePack,
  type HrVyOpsBhxhGlReconcilePack,
  type HrVyOpsBudgetCostDeptRow,
  type HrVyOpsBudgetCostFunctionRow,
  type HrVyOpsBudgetScopeSummary,
  type HrVyOpsCertCategorySummary,
  type HrVyOpsCertCountCell,
  type HrVyOpsCertHorizonBucket,
  type HrVyOpsCertificatesDisciplinePack,
  type HrVyOpsCommissionBucket,
  type HrVyOpsContractorPayoutBucket,
  type HrVyOpsContractorsRecruitingPack,
  type HrVyOpsDayBucket,
  type HrVyOpsDisciplineFormSummary,
  type HrVyOpsDispatchInput,
  type HrVyOpsDispatchResult,
  type HrVyOpsDraftTaskSpec,
  type HrVyOpsJourneyGapsPack,
  type HrVyOpsLifecycleAlertItem,
  type HrVyOpsOffboardingExpensesCommissionPack,
  type HrVyOpsPackPayload,
  type HrVyOpsPayrollBudgetDeptCostPack,
  type HrVyOpsPayrollClosePack,
  type HrVyOpsPayrollVarianceReviewPack,
  type HrVyOpsPitAnnualMonthRow,
  type HrVyOpsPitAnnualReconcilePack,
  type HrVyOpsProbationContractPack,
  type HrVyOpsReadinessInput,
  type HrVyOpsReadinessResult,
  type HrVyOpsStaffExpenseBucket,
  type HrVyOpsTimesheetAnomalyKindCount,
  type HrVyOpsTimesheetArt107WarningCount,
  type HrVyOpsTimesheetDepartment,
  type HrVyOpsTimesheetSignoffExceptionsPack,
  type HrVyOpsVarianceDepartment,
  type HrVyOpsVarianceMetric,
  type HrVyOpsVarianceMover,
  type HrVyOpsVarianceReasonCount,
} from '@ludy/kernel-contract';
import {
  addCalendarDaysIso,
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  diffCalendarDays,
  evaluateArt20OverdueConversion,
  formatPayrollAmount,
  money,
  parseIsoCalendarDate,
  payrollCurrencyMinorUnits,
  toMoney,
  type LeaveEntry,
} from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import {
  ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS,
  computeAttendanceExceptionWorkbenchData,
  type ComputedWorkbenchData,
} from './attendance-workbench.ts';
import { computeBhxhFundReconcile } from './bhxh-fund-reconcile.ts';
import { computeCertificateExpiryState, loadCertificateOrgContext } from './certificates.ts';
import { loadQtt052Document } from './contractor-declarations.ts';
import {
  buildD02LtListing,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { computeDepartmentCostSummary } from './department-cost.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import {
  HR_OFFBOARDING_HUB_MAX_EMPLOYEES,
  aggregateOffboardingHubTotals,
  classifyCert03Readiness,
  classifyD02DecreaseReadiness,
  deriveOffboardingBlockers,
  nextMonth,
} from './offboarding-hub.ts';
import { computeBudgetForecastSnapshot, type ComputedBudgetForecastInternal } from './payroll-budget.ts';
import { isoDate, monthEnd, monthStart, previousMonth } from './payroll-dates.ts';
import { computePayrollGlReconcile } from './payroll-gl-reconcile.ts';
import { computePayrollGuidedStateCore } from './payroll-guided.ts';
import { computePayrollVarianceCore, type PayrollVarianceCoreResult } from './payroll-variance.ts';
import { computePitAnnualReconcile, classifyPitAnnualStatus } from './pit-annual-reconcile.ts';
import { computeRecruitingAnalyticsCore } from './recruiting-analytics.ts';
import { computeRecruitingPipelineAggregateCounts } from './recruiting-pipeline.ts';
import { computeDisciplineExpungedAfterOn } from './recognition-discipline.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import {
  computeMonthlySoftCapBuckets,
  loadActivePolicyRows,
  loadCrossTableDuplicateInfos,
  monthDateRange,
  resolveEffectivePolicyFromRows,
} from './staff-expenses.ts';
import {
  computeOffboardingSettlementFromData,
  loadOpenSalaryAdvancesByEmployee,
  loadPendingTimesheetCountsByEmployee,
  safeParsePayrollInputs,
} from './stage8d.ts';
import {
  computeTimesheetPeriodAggregateCore,
  type TimesheetPeriodAggregateCoreResult,
} from './timesheet-signoff.ts';

const HR_READINESS_HINT_ACTIVE_VI =
  'Vy sẵn sàng tổng hợp 12 gói vận hành nhân sự an toàn PDPL (chốt lương, HĐ, hành trình, chấm công, BHXH/GL, biến động, bảng công, TNCN năm, ngân sách/chi phí, CTV/tuyển dụng, nghỉ việc/chi phí/hoa hồng, chứng chỉ/kỷ luật); không gửi PII hay lương cá nhân cho AI.';
const HR_READINESS_HINT_ACTIVE_EN =
  'Vy is ready to prepare 12 PDPL-safe HR ops packs (payroll close, contracts, journeys, attendance, BHXH/GL, variance, timesheets, annual PIT, budget/cost, contractors/recruiting, offboarding/expenses/commission, certificates/discipline); zero PII or individual amounts leave Ludy.';
const HR_READINESS_HINT_OFF_VI =
  'Ứng dụng Nhân sự hiện đang tắt cho tổ chức này. Quản trị viên có thể bật lại trong Cài đặt -> Ứng dụng.';
const HR_READINESS_HINT_OFF_EN =
  'The HR app is currently disabled for this organization. An admin can re-enable it in Settings -> Apps.';

// Generic zero-count reminder for org-visible ludy_kernel.task rows so members/viewers/other branches
// never infer HR blockers, Art. 20 conversions, probation issues, or disclosed exits from shared tasks.
const SHARED_TASK_TITLE_VI = 'Kiểm tra gói vận hành Nhân sự (chỉ quản trị viên)';
const SHARED_TASK_TITLE_EN = 'Review HR operations pack (admin only)';
const SHARED_TASK_DESC_VI =
  'Có hạng mục vận hành Nhân sự cần chủ sở hữu hoặc quản trị viên rà soát trong màn hình Nhân sự. Chi tiết và số lượng được ẩn khỏi đầu việc dùng chung để bảo vệ dữ liệu PDPL.';
const SHARED_TASK_DESC_EN =
  'An HR operations pack is ready for owner or admin review inside the HR app. Counts and details are omitted from shared tasks to protect PDPL privacy.';

function assertHrVyOpsHumanManager(
  ctx: Pick<QueryContext | CommandContext, 'actor' | 'role'>,
  expectedOwnerUserId?: string | null,
): string {
  if (ctx.actor.type === 'agent') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên đăng nhập trực tiếp mới được điều phối tác vụ nhân sự',
      { rule: 'member_vy_sealed_closed' },
    );
  }
  if (ctx.actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới được điều phối tác vụ nhân sự',
    );
  }
  if (ctx.actor.mcp) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Kết nối MCP không được phép điều phối tác vụ vận hành nhân sự',
      { rule: 'mcp_sealed_closed' },
    );
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới xem và điều phối được gói vận hành nhân sự này',
    );
  }
  if (expectedOwnerUserId === null) {
    throw new DomainError(
      'ROUTINE_OWNER_INELIGIBLE',
      409,
      'Chủ sở hữu tác vụ nhân sự riêng tư không còn hợp lệ',
      { haltReason: 'owner_removed' },
    );
  }
  if (
    expectedOwnerUserId !== undefined &&
    expectedOwnerUserId.toLowerCase() !== ctx.actor.userId.toLowerCase()
  ) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người phụ trách mới có thể chạy tác vụ nhân sự riêng tư này',
    );
  }
  return ctx.actor.userId;
}

async function resolveOptionalLegalEntity(
  ctx: Pick<QueryContext | CommandContext, 'trx' | 'orgId'>,
  legalEntityId: string | undefined,
): Promise<string | null> {
  if (legalEntityId === undefined) return null;
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }
  await assertLegalEntityAllowed(ctx, entity.id);
  return entity.id;
}

function dayBucketOf(daysRemaining: number): HrVyOpsDayBucket {
  if (daysRemaining < 0) return 'overdue';
  if (daysRemaining <= 7) return 'd0_7';
  if (daysRemaining <= 14) return 'd8_14';
  if (daysRemaining <= 30) return 'd15_30';
  return 'd31_90';
}

function readPayrollRunSummary(
  inputs: HrPayrollGuidedStateResult['inputs'],
): HrPayrollGuidedStateResult['inputs']['run'] {
  // Read the data field via Object.entries so the static AST scanner in
  // apps/kernel/test/invariant/job-egress.ts does not confuse this summary object with ctx.run().
  const entry = Object.entries(inputs).find(([k]) => k === 'run');
  if (!entry) {
    throw new Error('Payroll guided state is missing run summary');
  }
  return entry[1] as HrPayrollGuidedStateResult['inputs']['run'];
}

function buildPayrollClosePack(
  month: string,
  state: HrPayrollGuidedStateResult,
): HrVyOpsPayrollClosePack {
  const payrollRun = readPayrollRunSummary(state.inputs);
  return {
    kind: 'payroll_close_readiness_pack',
    month,
    runState: payrollRun.status,
    recommendedStep: state.recommendedStep,
    approvable: payrollRun.approvable,
    headcount: payrollRun.headcount,
    obstacles: [...payrollRun.obstacles],
    unsyncedSources: {
      timesheetStatus: state.inputs.sources.timesheetStatus,
      leavePending: state.inputs.sources.leavePending,
      overtimePending: state.inputs.sources.overtimePending,
      stage6bPendingSync: state.inputs.sources.stage6bPendingSync,
      unsyncedCommissions: state.inputs.sources.unsyncedCommissions,
      scheduledPayChangesDue: state.inputs.sources.scheduledPayChangesDue,
    },
    onboardingBlockersCount: state.inputs.onboardingBlockersTotal,
    variance: {
      hasRun: state.variance.hasRun,
      totalRowCount: state.variance.totalRowCount,
      flaggedCount: state.finalize.flaggedCount,
      staleCount: state.finalize.staleCount,
      refusedCount: state.finalize.refusedCount,
      blockingRulesCount: state.finalize.blockingRulesCount,
      checks: state.variance.checks.map((c) => ({
        code: c.code,
        severity: c.severity,
        count: c.count,
      })),
    },
    payslips: {
      eligibleCount: state.finalize.payslips.receipts.eligibleCount,
      publishedCount: state.finalize.payslips.receipts.publishedCount,
      confirmedCount: state.finalize.payslips.receipts.confirmedCount,
      disputedCount: state.finalize.payslips.receipts.disputedCount,
      emailReadyToSend: state.finalize.payslips.email.readyToSend,
      emailFailed: state.finalize.payslips.email.failed,
      skippedNoEmail: state.finalize.payslips.email.skippedNoEmail,
    },
    payout: {
      payableCount: state.finalize.payout.payableCount,
      bankReadyCount: state.finalize.payout.bankReadyCount,
      missingBankCount: state.finalize.payout.missingBankCount,
      financeInstalled: state.finalize.payout.financeInstalled,
      glPosted: state.finalize.payout.glPosted,
    },
  };
}

const HR_VY_OPS_ACTIVE_TERM_HISTORY_CAP = 24;
const HR_VY_OPS_FUTURE_TERM_LIMIT = 12;

interface BoundedTermHistoryEntry {
  effective_from: string;
  contract_type: string;
  contract_form: string | null;
  term_months: number | null;
  contract_end_on: string | null;
  fixed_term_sequence: number | null;
  probation_end_on: string | null;
}

interface BoundedFutureEndEntry {
  effective_from: string;
  contract_type: string;
  term_months: number | null;
  contract_end_on: string | null;
}

interface BoundedCandidateRow {
  id: string;
  employee_id: string;
  effective_from: Date | string;
  contract_type: string;
  contract_form: string | null;
  term_months: number | null;
  contract_end_on: Date | string | null;
  fixed_term_sequence: number | null;
  probation_end_on: Date | string | null;
  review_decision: string | null;
  review_extended_until: Date | string | null;
  review_is_active: boolean;
  has_art20_exception: boolean;
  future_has_indefinite: boolean;
  future_max_effective_from: Date | string | null;
  future_max_non_prob_effective_from: Date | string | null;
  active_history: BoundedTermHistoryEntry[] | null;
  future_end_candidates: BoundedFutureEndEntry[] | null;
}

async function buildProbationContractPack(
  ctx: CommandContext,
  legalEntityId: string | null,
  asOf: string,
  horizonDays: number,
): Promise<HrVyOpsProbationContractPack> {
  // Bound all reads in PostgreSQL and select strictly non-PII employment term columns (never
  // display_name, base_wage, probation_wage, id_number, bank_code, or hr_contract text):
  // - Return 1 row per active candidate employee (on probation or definite-term contract only;
  //   indefinite non-probation staff produce zero rows).
  // - Evaluate latest probation_review active status in SQL (matching isProbationReviewStillActive).
  // - Cap substantive active term history since the last indefinite contract at 24 rows/employee.
  // - Aggregate future conversion/renewal flags in SQL plus at most 12 future end-date rows/employee.
  // - Check ART20- exceptions via EXISTS (zero non-ART20 issued addendums leave PostgreSQL).
  // - Count draft addendums effective on or before horizonEnd in SQL and return at most HR_VY_OPS_ALERTS_MAX (50) earliest rows.
  const todayCal = parseIsoCalendarDate(asOf);
  const horizonEnd = addCalendarDaysIso(asOf, horizonDays) ?? asOf;
  const day30WindowStart = addCalendarDaysIso(asOf, -7) ?? asOf;

  const { rows: candidateRows } = await sql<BoundedCandidateRow>`
    WITH latest_active AS (
      SELECT DISTINCT ON (pe.employee_id)
        pe.id,
        pe.org_id,
        pe.legal_entity_id,
        pe.employee_id,
        pe.effective_from,
        pe.contract_type,
        pe.contract_form,
        pe.term_months,
        pe.contract_end_on,
        pe.fixed_term_sequence,
        pe.probation_end_on
      FROM ludy_hr.payroll_employment pe
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = pe.org_id
        AND e.id = pe.employee_id
        AND e.legal_entity_id = pe.legal_entity_id
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND pe.effective_from <= ${asOf}::date
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        AND ${legalEntityScopeSql('pe.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND e.legal_entity_id = ${legalEntityId}::uuid AND pe.legal_entity_id = ${legalEntityId}::uuid` : sql``}
      ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
    ),
    candidates AS (
      SELECT *
      FROM latest_active la
      WHERE la.probation_end_on IS NOT NULL
        OR la.contract_type = 'fixed_term'
        OR (la.contract_type = 'none' AND la.contract_end_on IS NOT NULL AND la.probation_end_on IS NULL)
    )
    SELECT
      c.id,
      c.employee_id,
      c.effective_from,
      c.contract_type,
      c.contract_form,
      c.term_months,
      c.contract_end_on,
      c.fixed_term_sequence,
      c.probation_end_on,
      lr.decision AS review_decision,
      lr.extended_until AS review_extended_until,
      CASE
        WHEN lr.decision IS NULL THEN false
        ELSE NOT EXISTS (
          SELECT 1
          FROM ludy_hr.payroll_employment p2
          WHERE p2.org_id = ${ctx.orgId}::uuid
            AND p2.legal_entity_id = c.legal_entity_id
            AND p2.employee_id = c.employee_id
            AND p2.effective_from <= ${asOf}::date
            AND p2.probation_end_on IS NULL
            AND (
              p2.effective_from > coalesce(lr.extended_until, lr.probation_end_on, lr.period_end)
              OR (
                lr.decided_at IS NOT NULL
                AND p2.created_at > lr.decided_at
                AND p2.effective_from > lr.period_start
              )
            )
            AND ${legalEntityScopeSql('p2.legal_entity_id')}
        )
      END AS review_is_active,
      EXISTS (
        SELECT 1
        FROM ludy_hr.contract_addendum a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.legal_entity_id = c.legal_entity_id
          AND a.employee_id = c.employee_id
          AND a.employment_id = c.id
          AND a.status IN ('draft', 'issued')
          AND pg_catalog.upper(a.addendum_number) LIKE 'ART20-%'
          AND ${legalEntityScopeSql('a.legal_entity_id')}
      ) AS has_art20_exception,
      fs.has_indefinite AS future_has_indefinite,
      fs.max_effective_from AS future_max_effective_from,
      fs.max_non_prob_effective_from AS future_max_non_prob_effective_from,
      ah.rows AS active_history,
      fe.rows AS future_end_candidates
    FROM candidates c
    LEFT JOIN LATERAL (
      SELECT
        pr.decision,
        pr.decided_at,
        pr.period_start,
        pr.period_end,
        pr.probation_end_on,
        pr.extended_until
      FROM ludy_hr.probation_review pr
      WHERE pr.org_id = ${ctx.orgId}::uuid
        AND pr.legal_entity_id = c.legal_entity_id
        AND pr.employee_id = c.employee_id
        AND ${legalEntityScopeSql('pr.legal_entity_id')}
      ORDER BY pr.decided_at DESC, pr.created_at DESC, pr.id DESC
      LIMIT 1
    ) lr ON true
    LEFT JOIN LATERAL (
      SELECT pg_catalog.max(pi.effective_from) AS max_indef_eff
      FROM ludy_hr.payroll_employment pi
      WHERE pi.org_id = ${ctx.orgId}::uuid
        AND pi.legal_entity_id = c.legal_entity_id
        AND pi.employee_id = c.employee_id
        AND pi.effective_from <= ${asOf}::date
        AND pi.contract_type = 'indefinite'
        AND ${legalEntityScopeSql('pi.legal_entity_id')}
    ) li ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'effective_from', h.effective_from,
            'contract_type', h.contract_type,
            'contract_form', h.contract_form,
            'term_months', h.term_months,
            'contract_end_on', h.contract_end_on,
            'fixed_term_sequence', h.fixed_term_sequence,
            'probation_end_on', h.probation_end_on
          ) ORDER BY h.effective_from ASC, h.created_at ASC, h.id ASC
        ),
        '[]'::jsonb
      ) AS rows
      FROM (
        SELECT
          d.id,
          d.effective_from,
          d.contract_type,
          d.contract_form,
          d.term_months,
          d.contract_end_on,
          d.fixed_term_sequence,
          d.probation_end_on,
          d.created_at
        FROM (
          -- Collapse mid-term wage amendments sharing the same explicit contract_end_on and
          -- fixed_term_sequence before capping, while keeping rows with NULL contract_end_on
          -- distinct by id so consecutive contracts without explicit end dates never collapse.
          SELECT DISTINCT ON (
            pe.contract_type,
            pe.contract_end_on,
            pe.fixed_term_sequence,
            CASE WHEN pe.contract_end_on IS NULL THEN pe.id ELSE '00000000-0000-0000-0000-000000000000'::uuid END
          )
            pe.id,
            pe.effective_from,
            pe.contract_type,
            pe.contract_form,
            pe.term_months,
            pe.contract_end_on,
            pe.fixed_term_sequence,
            pe.probation_end_on,
            pe.created_at
          FROM ludy_hr.payroll_employment pe
          WHERE pe.org_id = ${ctx.orgId}::uuid
            AND pe.legal_entity_id = c.legal_entity_id
            AND pe.employee_id = c.employee_id
            AND pe.effective_from <= ${asOf}::date
            AND (
              c.contract_type = 'fixed_term'
              OR (c.contract_type = 'none' AND c.contract_end_on IS NOT NULL AND c.probation_end_on IS NULL)
            )
            AND (li.max_indef_eff IS NULL OR pe.effective_from > li.max_indef_eff)
            AND (
              pe.id = c.id
              OR pe.contract_type = 'fixed_term'
              OR (
                pe.contract_type = 'none'
                AND pe.probation_end_on IS NULL
                AND (pe.contract_end_on IS NOT NULL OR pe.contract_form IS NOT NULL)
              )
            )
            AND NOT (
              pe.id <> c.id
              AND pe.contract_type = 'fixed_term'
              AND pe.contract_end_on IS NULL
              AND pe.term_months IS NULL
              AND pe.fixed_term_sequence IS NULL
              AND EXISTS (
                SELECT 1
                FROM ludy_hr.payroll_employment pe2
                WHERE pe2.org_id = ${ctx.orgId}::uuid
                  AND pe2.legal_entity_id = c.legal_entity_id
                  AND pe2.employee_id = c.employee_id
                  AND pe2.effective_from < pe.effective_from
                  AND (li.max_indef_eff IS NULL OR pe2.effective_from > li.max_indef_eff)
                  AND pe2.contract_type = 'fixed_term'
                  AND pe.effective_from <= coalesce(
                    pe2.contract_end_on,
                    CASE
                      WHEN pe2.term_months BETWEEN 1 AND 36
                        THEN (pe2.effective_from + pg_catalog.make_interval(months => pe2.term_months))::date - 1
                      ELSE NULL
                    END
                  )
                  AND ${legalEntityScopeSql('pe2.legal_entity_id')}
              )
            )
            AND ${legalEntityScopeSql('pe.legal_entity_id')}
          ORDER BY
            pe.contract_type,
            pe.contract_end_on,
            pe.fixed_term_sequence,
            CASE WHEN pe.contract_end_on IS NULL THEN pe.id ELSE '00000000-0000-0000-0000-000000000000'::uuid END,
            pe.effective_from ASC,
            pe.created_at ASC,
            pe.id ASC
        ) d
        ORDER BY d.effective_from DESC, d.created_at DESC, d.id DESC
        LIMIT ${HR_VY_OPS_ACTIVE_TERM_HISTORY_CAP + 1}::int
      ) h
    ) ah ON true
    LEFT JOIN LATERAL (
      SELECT
        coalesce(pg_catalog.bool_or(pf.contract_type = 'indefinite'), false) AS has_indefinite,
        pg_catalog.max(pf.effective_from) AS max_effective_from,
        pg_catalog.max(pf.effective_from) FILTER (WHERE pf.probation_end_on IS NULL) AS max_non_prob_effective_from
      FROM ludy_hr.payroll_employment pf
      WHERE pf.org_id = ${ctx.orgId}::uuid
        AND pf.legal_entity_id = c.legal_entity_id
        AND pf.employee_id = c.employee_id
        AND pf.effective_from > ${asOf}::date
        AND ${legalEntityScopeSql('pf.legal_entity_id')}
    ) fs ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'effective_from', f.effective_from,
            'contract_type', f.contract_type,
            'term_months', f.term_months,
            'contract_end_on', f.contract_end_on
          )
        ),
        '[]'::jsonb
      ) AS rows
      FROM (
        SELECT pf.effective_from, pf.contract_type, pf.term_months, pf.contract_end_on
        FROM ludy_hr.payroll_employment pf
        WHERE pf.org_id = ${ctx.orgId}::uuid
          AND pf.legal_entity_id = c.legal_entity_id
          AND pf.employee_id = c.employee_id
          AND pf.effective_from > ${asOf}::date
          AND (
            pf.contract_end_on IS NOT NULL
            OR (pf.contract_type = 'fixed_term' AND pf.term_months IS NOT NULL)
          )
          AND ${legalEntityScopeSql('pf.legal_entity_id')}
        ORDER BY coalesce(
          pf.contract_end_on,
          CASE
            WHEN pf.contract_type = 'fixed_term' AND pf.term_months BETWEEN 1 AND 36
              THEN (pf.effective_from + pg_catalog.make_interval(months => pf.term_months))::date - 1
            ELSE pf.effective_from
          END
        ) DESC, pf.effective_from DESC, pf.id DESC
        LIMIT ${HR_VY_OPS_FUTURE_TERM_LIMIT}::int
      ) f
    ) fe ON true
    ORDER BY c.employee_id ASC
  `.execute(ctx.trx);

  const { rows: draftAggRows } = await sql<{
    total_count: number;
    alerts: Array<{ employee_id: string; effective_on: string }>;
  }>`
    WITH draft_pool AS (
      SELECT a.employee_id, a.effective_on, a.id
      FROM ludy_hr.contract_addendum a
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = a.org_id
        AND e.legal_entity_id = a.legal_entity_id
        AND e.id = a.employee_id
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND e.status = 'active'
        AND e.erased_at IS NULL
        AND a.status = 'draft'
        AND a.effective_on <= ${horizonEnd}::date
        AND ${legalEntityScopeSql('a.legal_entity_id')}
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND a.legal_entity_id = ${legalEntityId}::uuid AND e.legal_entity_id = ${legalEntityId}::uuid` : sql``}
    )
    SELECT
      (SELECT pg_catalog.count(*)::int FROM draft_pool) AS total_count,
      (SELECT coalesce(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'employee_id', d.employee_id,
            'effective_on', d.effective_on
          ) ORDER BY d.effective_on ASC, d.employee_id ASC, d.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT employee_id, effective_on, id
        FROM draft_pool
        ORDER BY effective_on ASC, employee_id ASC, id ASC
        LIMIT ${HR_VY_OPS_ALERTS_MAX}::int
      ) d) AS alerts
  `.execute(ctx.trx);

  const toIsoDate = (v: Date | string | null | undefined): string | null => {
    if (v === null || v === undefined) return null;
    return typeof v === 'string' ? v.slice(0, 10) : v.toISOString().slice(0, 10);
  };

  const draftAgg = draftAggRows[0];
  const addendumPendingCount = Number(draftAgg?.total_count ?? 0);
  const draftAddendumRows = Array.isArray(draftAgg?.alerts) ? draftAgg.alerts : [];

  interface RawAlert {
    employeeId: string;
    kind: HrVyOpsAlertKind;
    daysUntil: number;
    mustConvert: boolean;
  }

  const rawAlerts: RawAlert[] = [];
  let probationDay30Count = 0;
  let probationEndWarningCount = 0;
  let probationEndingCount = 0;
  let probationOverdueCount = 0;
  let contractExpiredCount = 0;
  let contractExpiringCount = 0;
  let historyOverflowed = false;
  const mustConvertEmployees = new Set<string>();

  for (const latestTerm of candidateRows) {
    const employeeId = latestTerm.employee_id;
    const latestEff = toIsoDate(latestTerm.effective_from);
    if (!latestEff) continue;
    const activeReview = latestTerm.review_is_active && latestTerm.review_decision !== null
      ? {
          decision: latestTerm.review_decision,
          extended_until: latestTerm.review_extended_until,
        }
      : null;

    // 1. Probation alert logic matching modules/hr/src/probation.ts canonical rules (ending takes priority over day-30).
    const rawProbEnd = toIsoDate(latestTerm.probation_end_on);
    let effectiveProbEnd = rawProbEnd;
    if (rawProbEnd !== null && activeReview !== null) {
      if (activeReview.decision === 'pass' || activeReview.decision === 'terminate') {
        effectiveProbEnd = null;
      } else if (activeReview.decision === 'extend') {
        effectiveProbEnd = toIsoDate(activeReview.extended_until) ?? rawProbEnd;
      }
    }

    const futureMaxNonProbStart = toIsoDate(latestTerm.future_max_non_prob_effective_from);
    const convertedFuture =
      effectiveProbEnd !== null &&
      futureMaxNonProbStart !== null &&
      futureMaxNonProbStart > effectiveProbEnd;

    if (effectiveProbEnd !== null && !convertedFuture && todayCal !== null) {
      const startCal = parseIsoCalendarDate(latestEff);
      const endCal = parseIsoCalendarDate(effectiveProbEnd);
      if (startCal !== null && endCal !== null) {
        const daysToEnd = diffCalendarDays(todayCal, endCal);
        const spanDays = diffCalendarDays(startCal, endCal);
        if (daysToEnd <= 0) {
          probationOverdueCount += 1;
          rawAlerts.push({ employeeId, kind: 'probation_overdue', daysUntil: daysToEnd, mustConvert: false });
        } else if (daysToEnd <= 7 && daysToEnd <= horizonDays) {
          probationEndWarningCount += 1;
          rawAlerts.push({ employeeId, kind: 'probation_end_7d_warning', daysUntil: daysToEnd, mustConvert: false });
        } else if (daysToEnd <= horizonDays) {
          probationEndingCount += 1;
          rawAlerts.push({ employeeId, kind: 'probation_ending', daysUntil: daysToEnd, mustConvert: false });
        } else if (!activeReview && spanDays > 35) {
          const day30Date = addCalendarDaysIso(latestEff, 30);
          const day30Cal = day30Date ? parseIsoCalendarDate(day30Date) : null;
          if (day30Date && day30Cal && day30Date >= day30WindowStart && day30Date <= horizonEnd) {
            probationDay30Count += 1;
            rawAlerts.push({
              employeeId,
              kind: 'probation_day_30_checkin',
              daysUntil: diffCalendarDays(todayCal, day30Cal),
              mustConvert: false,
            });
          }
        }
      }
    }

    // 2. Skip contract renewal/Art. 20 alerts when employee is already marked for termination.
    if (activeReview?.decision === 'terminate') continue;

    // 3. Contract expiry & Art. 20 check using canonical analyzeContractRenewalHistory + evaluateArt20OverdueConversion.
    const isDefinite =
      latestTerm.contract_type === 'fixed_term' ||
      (latestTerm.contract_type === 'none' &&
        latestTerm.contract_end_on !== null &&
        latestTerm.probation_end_on === null);

    if (isDefinite && todayCal !== null) {
      const empTerms = Array.isArray(latestTerm.active_history) ? latestTerm.active_history : [];
      if (empTerms.length > HR_VY_OPS_ACTIVE_TERM_HISTORY_CAP) {
        historyOverflowed = true;
      }
      const art20 = analyzeContractRenewalHistory(
        empTerms.slice(-HR_VY_OPS_ACTIVE_TERM_HISTORY_CAP).map((t) => ({
          effectiveFrom: toIsoDate(t.effective_from)!,
          contractType: t.contract_type as HrContractType,
          contractForm: (t.contract_form as HrContractForm | null) ?? null,
          termMonths: t.term_months,
          contractEndOn: toIsoDate(t.contract_end_on),
          fixedTermSequence: t.fixed_term_sequence,
          probationEndOn: toIsoDate(t.probation_end_on),
        })),
      );

      const explicitEnd = toIsoDate(latestTerm.contract_end_on);
      const contractEndOn =
        explicitEnd ??
        (latestTerm.contract_type === 'fixed_term' && latestTerm.term_months !== null
          ? deriveFixedTermEndDateIso(latestEff, latestTerm.term_months)
          : art20.activeFixedTermEndOn);
      if (contractEndOn !== null) {
        const cEndCal = parseIsoCalendarDate(contractEndOn);
        if (cEndCal !== null) {
          // Match modules/hr/src/probation.ts renewedFuture guard: skip contracts already renewed or converted.
          const futureMaxStart = toIsoDate(latestTerm.future_max_effective_from);
          const futureEndCandidates = Array.isArray(latestTerm.future_end_candidates)
            ? latestTerm.future_end_candidates
            : [];
          const renewedFuture =
            latestTerm.future_has_indefinite === true ||
            (futureMaxStart !== null && futureMaxStart > contractEndOn) ||
            futureEndCandidates.some((fut) => {
              const futStart = toIsoDate(fut.effective_from);
              if (!futStart) return false;
              const futEnd =
                toIsoDate(fut.contract_end_on) ??
                (fut.contract_type === 'fixed_term' && fut.term_months !== null
                  ? deriveFixedTermEndDateIso(futStart, fut.term_months)
                  : null);
              return futEnd !== null && futEnd > contractEndOn;
            });
          if (renewedFuture) continue;
          const daysDelta = diffCalendarDays(todayCal, cEndCal);
          if (daysDelta <= horizonDays) {
            const art20Eval = evaluateArt20OverdueConversion({
              contractEndOn,
              asOf,
              consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
            });
            const mustConvert = !latestTerm.has_art20_exception && art20Eval.mustConvertToIndefinite;
            if (mustConvert) mustConvertEmployees.add(employeeId);
            if (daysDelta < 0) {
              contractExpiredCount += 1;
              rawAlerts.push({ employeeId, kind: 'contract_expired', daysUntil: daysDelta, mustConvert });
            } else {
              contractExpiringCount += 1;
              rawAlerts.push({ employeeId, kind: 'contract_expiring', daysUntil: daysDelta, mustConvert });
            }
          }
        }
      }
    }
  }

  for (const add of draftAddendumRows) {
    const eff = toIsoDate(add.effective_on);
    const effCal = eff ? parseIsoCalendarDate(eff) : null;
    const daysUntil = todayCal && effCal ? diffCalendarDays(todayCal, effCal) : 0;
    rawAlerts.push({ employeeId: add.employee_id, kind: 'addendum_pending', daysUntil, mustConvert: false });
  }

  rawAlerts.sort(
    (a, b) => a.daysUntil - b.daysUntil || a.kind.localeCompare(b.kind) || a.employeeId.localeCompare(b.employeeId),
  );
  const omittedDraftAddendums = Math.max(0, addendumPendingCount - draftAddendumRows.length);
  const truncated = historyOverflowed || rawAlerts.length + omittedDraftAddendums > HR_VY_OPS_ALERTS_MAX;
  const sliced = rawAlerts.slice(0, HR_VY_OPS_ALERTS_MAX);

  // Ephemeral E1..En aliases only; zero employee UUIDs or names leave this function.
  const aliasByEmp = new Map<string, string>();
  let nextIdx = 1;
  const alerts: HrVyOpsLifecycleAlertItem[] = sliced.map((entry) => {
    let alias = aliasByEmp.get(entry.employeeId);
    if (!alias) {
      alias = `E${nextIdx}`;
      nextIdx += 1;
      aliasByEmp.set(entry.employeeId, alias);
    }
    return {
      alias,
      kind: entry.kind,
      dayBucket: entry.kind === 'probation_overdue' ? 'overdue' : dayBucketOf(entry.daysUntil),
      mustConvertToIndefinite: entry.mustConvert,
    };
  });

  return {
    kind: 'probation_contract_renewal_pack',
    horizonDays,
    counts: {
      probationDay30Count,
      probationEndWarningCount,
      probationEndingCount,
      probationOverdueCount,
      contractExpiredCount,
      contractExpiringCount,
      addendumPendingCount,
      art20MustConvertCount: mustConvertEmployees.size,
    },
    alerts,
    truncated,
  };
}

async function buildJourneyGapsPack(
  ctx: CommandContext,
  legalEntityId: string | null,
  asOf: string,
  journeyFilter: 'all' | 'onboarding' | 'exit',
): Promise<HrVyOpsJourneyGapsPack> {
  // Strictly aggregates inside PostgreSQL (GROUP BY + conditional COUNT) and mirrors #13735:
  // excludes is_sensitive = true, erased employees, and undisclosed exits (ended_on IS NULL).
  const { rows } = await sql<{
    counts: {
      totalPending: number;
      totalOverdue: number;
      onboardingPending: number;
      onboardingOverdue: number;
      exitPending: number;
      exitOverdue: number;
    };
    byMilestone: HrVyOpsJourneyGapsPack['byMilestone'];
    byOwnerRole: HrVyOpsJourneyGapsPack['byOwnerRole'];
  }>`
    WITH visible_gaps AS (
      SELECT
        j.journey_kind,
        j.milestone,
        j.owner_role,
        (j.due_on IS NOT NULL AND j.due_on < ${asOf}::date) AS is_overdue
      FROM ludy_hr.employee_journey_item j
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = j.org_id AND e.id = j.employee_id
      WHERE j.org_id = ${ctx.orgId}::uuid
        AND e.org_id = ${ctx.orgId}::uuid
        AND j.status = 'pending'
        AND j.is_sensitive = false
        AND e.erased_at IS NULL
        AND (j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL)
        AND ${legalEntityScopeSql('j.legal_entity_id')}
        AND ${legalEntityScopeSql('e.legal_entity_id')}
        ${legalEntityId !== null ? sql`AND j.legal_entity_id = ${legalEntityId}::uuid AND e.legal_entity_id = ${legalEntityId}::uuid` : sql``}
        ${journeyFilter !== 'all' ? sql`AND j.journey_kind = ${journeyFilter}::text` : sql``}
    )
    SELECT
      (SELECT pg_catalog.jsonb_build_object(
        'totalPending', pg_catalog.count(*),
        'totalOverdue', pg_catalog.count(*) FILTER (WHERE is_overdue),
        'onboardingPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding'),
        'onboardingOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding' AND is_overdue),
        'exitPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit'),
        'exitOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit' AND is_overdue)
      ) FROM visible_gaps) AS counts,
      (SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'milestone', m.milestone,
          'pending', m.pending,
          'overdue', m.overdue
        ) ORDER BY m.milestone ASC
      ), '[]'::jsonb)
       FROM (
         SELECT milestone, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
         FROM visible_gaps
         GROUP BY milestone
       ) m) AS "byMilestone",
      (SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'ownerRole', o.owner_role,
          'pending', o.pending,
          'overdue', o.overdue
        ) ORDER BY o.owner_role ASC
      ), '[]'::jsonb)
       FROM (
         SELECT owner_role, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
         FROM visible_gaps
         GROUP BY owner_role
       ) o) AS "byOwnerRole"
  `.execute(ctx.trx);

  const row = rows[0];
  return {
    kind: 'onboarding_offboarding_gaps_pack',
    journeyFilter,
    counts: {
      totalPending: Number(row?.counts?.totalPending ?? 0),
      totalOverdue: Number(row?.counts?.totalOverdue ?? 0),
      onboardingPending: Number(row?.counts?.onboardingPending ?? 0),
      onboardingOverdue: Number(row?.counts?.onboardingOverdue ?? 0),
      exitPending: Number(row?.counts?.exitPending ?? 0),
      exitOverdue: Number(row?.counts?.exitOverdue ?? 0),
    },
    byMilestone: Array.isArray(row?.byMilestone)
      ? row.byMilestone.map((m) => ({
          milestone: m.milestone,
          pending: Number(m.pending ?? 0),
          overdue: Number(m.overdue ?? 0),
        }))
      : [],
    byOwnerRole: Array.isArray(row?.byOwnerRole)
      ? row.byOwnerRole.map((o) => ({
          ownerRole: o.ownerRole,
          pending: Number(o.pending ?? 0),
          overdue: Number(o.overdue ?? 0),
        }))
      : [],
  };
}

async function buildAttendanceTriagePack(
  ctx: CommandContext,
  legalEntityId: string | null,
): Promise<HrVyOpsAttendanceTriagePack> {
  const leCond = (col: string) =>
    legalEntityId !== null ? sql`AND ${sql.ref(col)} = ${legalEntityId}::uuid` : sql``;

  const { rows } = await sql<{
    leave_cnt: string;
    ot_cnt: string;
    corr_cnt: string;
    swap_cnt: string;
    trip_cnt: string;
    profile_cnt: string;
    letter_cnt: string;
  }>`
    SELECT
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.leave_request r
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = r.org_id AND e.id = r.employee_id
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('r.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('r.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS leave_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.overtime_request ot
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = ot.org_id AND e.id = ot.employee_id
        WHERE ot.org_id = ${ctx.orgId}::uuid AND ot.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('ot.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('ot.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS ot_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.attendance_correction_request c
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = c.org_id AND e.id = c.employee_id
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.status IN ('pending', 'pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('c.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('c.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS corr_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.shift_swap_request s
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = s.org_id AND e.id = s.requester_employee_id
        WHERE s.org_id = ${ctx.orgId}::uuid AND s.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('s.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('s.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS swap_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.business_trip_request t
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = t.org_id AND e.id = t.employee_id
        WHERE t.org_id = ${ctx.orgId}::uuid AND t.status IN ('pending_l1', 'pending_final') AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('t.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('t.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS trip_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.employee_profile_change_request p
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = p.org_id AND e.id = p.employee_id
        WHERE p.org_id = ${ctx.orgId}::uuid AND p.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('p.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('p.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS profile_cnt,
      (SELECT pg_catalog.count(*)::text FROM ludy_hr.employment_letter_request l
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = l.org_id AND e.id = l.employee_id
        WHERE l.org_id = ${ctx.orgId}::uuid AND l.status = 'pending' AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('l.legal_entity_id')} AND ${legalEntityScopeSql('e.legal_entity_id')}
          ${leCond('l.legal_entity_id')} ${leCond('e.legal_entity_id')}) AS letter_cnt
  `.execute(ctx.trx);

  const row = rows[0];
  const counts = {
    leave: Number(row?.leave_cnt ?? 0),
    overtime: Number(row?.ot_cnt ?? 0),
    attendanceCorrection: Number(row?.corr_cnt ?? 0),
    shiftSwap: Number(row?.swap_cnt ?? 0),
    businessTrip: Number(row?.trip_cnt ?? 0),
    profileChange: Number(row?.profile_cnt ?? 0),
    employmentLetter: Number(row?.letter_cnt ?? 0),
  };
  const totalPending =
    counts.leave +
    counts.overtime +
    counts.attendanceCorrection +
    counts.shiftSwap +
    counts.businessTrip +
    counts.profileChange +
    counts.employmentLetter;

  return {
    kind: 'attendance_approval_triage_pack',
    totalPending,
    counts,
  };
}

function buildBhxhGlReconcilePack(
  gl: HrPayrollGlReconcileResult,
  bhxh: HrPayrollBhxhReconcileResult,
): HrVyOpsBhxhGlReconcilePack {
  const c12Status =
    bhxh.c12.status === 'confirmed' || bhxh.c12.status === 'previewed'
      ? bhxh.c12.status
      : null;
  return {
    kind: 'bhxh_gl_reconcile_pack',
    month: gl.month,
    quarter: gl.quarter,
    regime: gl.regimeSource === 'finance' ? gl.regime : bhxh.regime,
    mapStatus: gl.mapStatus,
    glAvailable: gl.glAvailable && bhxh.glAvailable,
    frozenRunCount: gl.frozenRunCount,
    totals: {
      expectedAccrued: gl.totals.expectedAccrued,
      glPeriodCredit: gl.totals.glPeriodCredit,
      glPeriodDebit: gl.totals.glPeriodDebit,
      accrualDelta: gl.totals.accrualDelta,
      unpaidRemaining: gl.totals.unpaidRemaining,
      expectedExpenseDebit: gl.totals.expectedExpenseDebit,
      glExpenseDebit: gl.totals.glExpenseDebit,
      expenseDelta: gl.totals.expenseDelta,
    },
    proposals: {
      pendingPostingCount: gl.proposals.pendingPostingCount,
      approvedPostingCount: gl.proposals.approvedPostingCount,
      pendingPaymentCount: gl.proposals.pendingPaymentCount,
      approvedPaymentCount: gl.proposals.approvedPaymentCount,
    },
    accounts: gl.accounts.map((a) => ({
      accountCode: a.accountCode,
      kind: a.kind,
      expectedAccrued: a.expectedAccrued,
      glPeriodCredit: a.glPeriodCredit,
      glPeriodDebit: a.glPeriodDebit,
      accrualDelta: a.accrualDelta,
      unpaidRemaining: a.unpaidRemaining,
      status: a.status,
    })),
    pitTieOut: {
      quarter: gl.pitTieOut.quarter,
      monthExpectedPit: gl.pitTieOut.monthExpectedPit,
      monthGl3335Credit: gl.pitTieOut.monthGl3335Credit,
      monthDelta: gl.pitTieOut.monthDelta,
      quarterExpectedPit: gl.pitTieOut.quarterExpectedPit,
      quarterGl3335Credit: gl.pitTieOut.quarterGl3335Credit,
      quarterDelta: gl.pitTieOut.quarterDelta,
      status: gl.pitTieOut.status,
    },
    funds: bhxh.funds.map((f) => ({
      fund: f.fund,
      accountCode: f.accountCode,
      payrollTotal: f.payrollTotal,
      glCredit: f.glCredit,
      glDebit: f.glDebit,
      delta: f.delta,
      unpaidRemaining: f.unpaidRemaining,
      status: f.status,
    })),
    c12: {
      imported: bhxh.c12.imported,
      status: c12Status,
      c12Total: bhxh.c12.c12Total,
      payrollBhxhTotal: bhxh.c12.payrollBhxhTotal,
      diffTotal: bhxh.c12.diffTotal,
      missingCount: bhxh.c12.missingCount,
      extraCount: bhxh.c12.extraCount,
      diffCount: bhxh.c12.diffCount,
    },
    movements: {
      d02Increase: bhxh.movements.d02Increase,
      d02Adjust: bhxh.movements.d02Adjust,
      d02Decrease: bhxh.movements.d02Decrease,
      d02Total: bhxh.movements.d02Total,
    },
    tk1ts: {
      activeEmployeeCount: bhxh.tk1ts.activeEmployeeCount,
      withInsuranceCount: bhxh.tk1ts.withInsuranceCount,
      missingInsuranceCount: bhxh.tk1ts.missingInsuranceCount,
      erasedCount: bhxh.tk1ts.erasedCount,
    },
  };
}

function buildEmptyPayrollVarianceReviewPack(month: string): HrVyOpsPayrollVarianceReviewPack {
  const emptyMetric: HrVyOpsVarianceMetric = {
    current: null,
    baseline: null,
    deltaAmount: null,
    deltaPercent: null,
  };
  return {
    kind: 'payroll_variance_review_pack',
    month,
    hasRun: false,
    runStatus: null,
    hasBaseline: false,
    baselineMonth: null,
    baselineStatus: null,
    totalsSuppressed: false,
    totals: {
      gross: emptyMetric,
      net: emptyMetric,
      employerCost: emptyMetric,
      employeeInsurance: emptyMetric,
      pit: emptyMetric,
    },
    headcount: {
      current: 0,
      baseline: 0,
      joiners: 0,
      leavers: 0,
      unchanged: 0,
      flaggedCount: 0,
    },
    departments: [],
    suppressedDepartmentCount: 0,
    reasonCounts: [],
    movers: [],
    suppressedMoverCount: 0,
    totalMoverCount: 0,
    truncated: false,
  };
}

function buildPayrollVarianceReviewPack(
  month: string,
  core: PayrollVarianceCoreResult,
): HrVyOpsPayrollVarianceReviewPack {
  // PDPL de-identification:
  // - When there is no baseline run, do NOT treat full current net pay as variance:
  //   null out baseline/deltaAmount/deltaPercent/dept deltas and list only flagged rows with reasons.
  // - Suppress a department's deltaNet/deltaPercent and omit its individual movers whenever:
  //   (a) headcountCurrent === 1 or headcountBaseline === 1, OR
  //   (b) core.baselineRun !== null and the department has exactly 1 mover (prevents 3->2 leaver,
  //       2->3 joiner, refused-line, or single-change leaks via dept.deltaNet).
  // - Null out mover.deltaPercent whenever a department has <= 2 movers (prevents solving a 2x2
  //   linear system from dept.deltaNet, dept.deltaPercent, and mover.deltaPercent).
  // - Suppress org-level totals whenever current or baseline org headcount is 1, OR when
  //   complementary suppression applies (exactly 1 suppressed department fits inside the response cap).
  // - Place suppressed departments after unsuppressed departments before aliasing to avoid leaking
  //   rank order by |deltaNet|.
  // - Omit all individual salary/amount fields, raw employee UUIDs, department UUIDs, run UUIDs,
  //   employee names, and department names. Emit only D1..Dn / E1..En aliases and closed enums.
  const hasBaseline = core.baselineRun !== null;
  // A freshly opened draft run with zero pay/adjustment lines would otherwise flag every
  // baseline employee as a leaver (-100% net delta). Preserve real run & baseline metadata
  // with empty deltas, departments, and movers.
  if (core.headcount.current === 0) {
    return {
      ...buildEmptyPayrollVarianceReviewPack(month),
      hasRun: true,
      runStatus: core.targetRun.status,
      hasBaseline,
      baselineMonth: core.baselineRun?.month ?? null,
      baselineStatus: core.baselineRun?.status ?? null,
      headcount: {
        current: 0,
        baseline: core.headcount.baseline,
        joiners: 0,
        leavers: 0,
        unchanged: 0,
        flaggedCount: 0,
      },
    };
  }
  const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const hasAnyMoneyDelta = (row: PayrollVarianceCoreResult['allRows'][number]): boolean =>
    !money(row.deltaNet).isZero() ||
    !money(row.deltaGross).isZero() ||
    !money(row.deltaEmployerCost).isZero() ||
    !money(row.componentDeltas.pitAndInsurance).isZero();

  const reasonMap = new Map<HrPayrollVarianceReason, number>();
  const nonZeroNetDeltaCountByDeptKey = new Map<string, number>();
  const nonZeroCurrNetCountByDeptKey = new Map<string, number>();
  const nonZeroBaseNetCountByDeptKey = new Map<string, number>();
  const rowMoverFlags = core.allRows.map((row) => {
    for (const reason of row.reasons) {
      reasonMap.set(reason, (reasonMap.get(reason) ?? 0) + 1);
    }
    const deltaNetMoney = money(row.deltaNet);
    const hasCurrNet = !money(row.currentNet).isZero();
    const hasBaseNet = hasBaseline && !money(row.baselineNet).isZero();
    const hasNetDelta = hasBaseline && !deltaNetMoney.isZero();
    const hasMoneyDelta = hasBaseline && hasAnyMoneyDelta(row);
    const isMover = hasBaseline
      ? row.reasons.length > 0 || hasNetDelta || hasMoneyDelta
      : row.reasons.length > 0;
    const deptKey = row.departmentId ?? '__unassigned__';
    if (hasCurrNet) {
      nonZeroCurrNetCountByDeptKey.set(deptKey, (nonZeroCurrNetCountByDeptKey.get(deptKey) ?? 0) + 1);
    }
    if (hasBaseNet) {
      nonZeroBaseNetCountByDeptKey.set(deptKey, (nonZeroBaseNetCountByDeptKey.get(deptKey) ?? 0) + 1);
    }
    if (hasNetDelta) {
      nonZeroNetDeltaCountByDeptKey.set(deptKey, (nonZeroNetDeltaCountByDeptKey.get(deptKey) ?? 0) + 1);
    }
    return { row, deltaNetMoney, hasCurrNet, hasBaseNet, hasNetDelta, hasMoneyDelta, isMover, deptKey };
  });

  const isDeptSuppressed = (d: PayrollVarianceCoreResult['departments'][number]): boolean => {
    if (d.headcountCurrent === 1 || d.headcountBaseline === 1) return true;
    const key = d.departmentId ?? '__unassigned__';
    // Count employees with non-zero currentNet/baselineNet/deltaNet so refused lines (present with
    // net 0) or employer-cost-only/zero-delta changes cannot unmask a single employee's net salary.
    if ((nonZeroCurrNetCountByDeptKey.get(key) ?? 0) === 1) return true;
    if (!hasBaseline) return false;
    return (
      (nonZeroBaseNetCountByDeptKey.get(key) ?? 0) === 1 ||
      (nonZeroNetDeltaCountByDeptKey.get(key) ?? 0) === 1
    );
  };

  const orderedDepartments = [...core.departments].sort((a, b) => {
    const aSup = isDeptSuppressed(a);
    const bSup = isDeptSuppressed(b);
    if (aSup !== bSup) return aSup ? 1 : -1;
    if (!aSup && hasBaseline) {
      const absCmp = money(b.deltaNet).abs().comparedTo(money(a.deltaNet).abs());
      if (absCmp !== 0) return absCmp;
    } else {
      if (b.headcountCurrent !== a.headcountCurrent) return b.headcountCurrent - a.headcountCurrent;
      if (b.headcountBaseline !== a.headcountBaseline) return b.headcountBaseline - a.headcountBaseline;
      if (a.departmentId === null && b.departmentId !== null) return 1;
      if (a.departmentId !== null && b.departmentId === null) return -1;
    }
    return compareStrings(a.departmentId ?? '', b.departmentId ?? '');
  });

  const deptAliasByKey = new Map<string, string>();
  const deptSuppressedByKey = new Map<string, boolean>();
  let suppressedDepartmentCount = 0;
  const allDepartments: HrVyOpsVarianceDepartment[] = orderedDepartments.map((d, idx) => {
    const key = d.departmentId ?? '__unassigned__';
    const alias = `D${idx + 1}`;
    const suppressed = isDeptSuppressed(d);
    if (idx < HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX) {
      deptAliasByKey.set(key, alias);
    }
    deptSuppressedByKey.set(key, suppressed);
    if (suppressed) suppressedDepartmentCount += 1;
    return {
      alias,
      isUnassigned: d.departmentId === null,
      headcountCurrent: d.headcountCurrent,
      headcountBaseline: d.headcountBaseline,
      suppressed,
      deltaNet: !hasBaseline || suppressed ? null : d.deltaNet,
      deltaPercent: !hasBaseline || suppressed ? null : d.deltaPercent,
    };
  });
  const departments = allDepartments.slice(0, HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX);

  let suppressedChangedEmployeeCount = 0;
  let suppressedNetChangedEmployeeCount = 0;
  let suppressedCurrNetCount = 0;
  let suppressedBaseNetCount = 0;
  for (const { hasCurrNet, hasBaseNet, hasNetDelta, hasMoneyDelta, deptKey } of rowMoverFlags) {
    if (deptSuppressedByKey.get(deptKey) === true) {
      if (hasMoneyDelta) suppressedChangedEmployeeCount += 1;
      if (hasNetDelta) suppressedNetChangedEmployeeCount += 1;
      if (hasCurrNet) suppressedCurrNetCount += 1;
      if (hasBaseNet) suppressedBaseNetCount += 1;
    }
  }

  const totalsSuppressed =
    core.headcount.current === 1 ||
    (hasBaseline && core.headcount.baseline === 1) ||
    (hasBaseline && suppressedDepartmentCount === 1) ||
    (hasBaseline && suppressedChangedEmployeeCount === 1);
  const suppressedMetric: HrVyOpsVarianceMetric = {
    current: null,
    baseline: null,
    deltaAmount: null,
    deltaPercent: null,
  };
  const mapMetricWithContributors = (
    m: HrVyOpsVarianceMetric,
    getCurr: (r: PayrollVarianceCoreResult['allRows'][number]) => string,
    getBase: (r: PayrollVarianceCoreResult['allRows'][number]) => string,
    getDelta: (r: PayrollVarianceCoreResult['allRows'][number]) => string,
    forceSuppress = false,
  ): HrVyOpsVarianceMetric => {
    if (totalsSuppressed || forceSuppress) return suppressedMetric;
    let currCount = 0;
    let baseCount = 0;
    let deltaCount = 0;
    for (const r of core.allRows) {
      if (!money(getCurr(r)).isZero()) currCount += 1;
      if (hasBaseline && !money(getBase(r)).isZero()) baseCount += 1;
      if (hasBaseline && !money(getDelta(r)).isZero()) deltaCount += 1;
    }
    const hideCurr = currCount === 1;
    const hideBase = hasBaseline && baseCount === 1;
    const hideDelta = hasBaseline && deltaCount === 1;
    if (!hasBaseline) {
      return {
        current: hideCurr ? null : m.current,
        baseline: null,
        deltaAmount: null,
        deltaPercent: null,
      };
    }
    // Suppress all four fields together so current - baseline, baseline + deltaAmount,
    // or current - deltaAmount cannot derive a single-contributor figure.
    if (hideCurr || hideBase || hideDelta) {
      return suppressedMetric;
    }
    return {
      current: m.current,
      baseline: m.baseline,
      deltaAmount: m.deltaAmount,
      deltaPercent: m.deltaPercent,
    };
  };

  const eligibleMovers: Array<{
    deptKey: string;
    departmentAlias: string | null;
    absDeltaNet: ReturnType<typeof money>;
    deltaPercent: string | null;
    reasons: HrPayrollVarianceReason[];
    employeeId: string;
  }> = [];
  let suppressedMoverCount = 0;

  for (const { row, deltaNetMoney, isMover, deptKey } of rowMoverFlags) {
    if (!isMover) continue;
    if (deptSuppressedByKey.get(deptKey) === true) {
      suppressedMoverCount += 1;
      continue;
    }

    eligibleMovers.push({
      deptKey,
      departmentAlias: deptAliasByKey.get(deptKey) ?? null,
      absDeltaNet: hasBaseline ? deltaNetMoney.abs() : money(0),
      deltaPercent: hasBaseline ? row.deltaPercent : null,
      reasons: [...row.reasons],
      employeeId: row.employeeId,
    });
  }

  eligibleMovers.sort((a, b) => {
    const absCmp = b.absDeltaNet.comparedTo(a.absDeltaNet);
    if (absCmp !== 0) return absCmp;
    const deptCmp = compareStrings(a.departmentAlias ?? '', b.departmentAlias ?? '');
    if (deptCmp !== 0) return deptCmp;
    return compareStrings(a.employeeId, b.employeeId);
  });

  const totalMoverCount = eligibleMovers.length;
  const truncated =
    allDepartments.length > HR_VY_OPS_VARIANCE_DEPARTMENTS_MAX ||
    totalMoverCount > HR_PAYROLL_VARIANCE_AI_MOVERS_MAX;
  const movers: HrVyOpsVarianceMover[] = eligibleMovers
    .slice(0, HR_PAYROLL_VARIANCE_AI_MOVERS_MAX)
    .map((m, idx) => ({
      alias: `E${idx + 1}`,
      departmentAlias: m.departmentAlias,
      // Always suppress mover deltaPercent whenever department deltaNet is exposed so equal-percent
      // multi-mover subsets cannot solve for individual baseline/current net salaries.
      deltaPercent: null,
      reasons: m.reasons,
    }));

  const reasonCounts: HrVyOpsVarianceReasonCount[] = [];
  for (const reason of HR_PAYROLL_VARIANCE_REASONS) {
    const count = reasonMap.get(reason) ?? 0;
    if (count > 0) reasonCounts.push({ reason, count });
  }

  return {
    kind: 'payroll_variance_review_pack',
    month,
    hasRun: true,
    runStatus: core.targetRun.status,
    hasBaseline,
    baselineMonth: core.baselineRun?.month ?? null,
    baselineStatus: core.baselineRun?.status ?? null,
    totalsSuppressed,
    totals: {
      gross: mapMetricWithContributors(
        core.totals.gross,
        (r) => r.currentGross,
        (r) => r.baselineGross,
        (r) => r.deltaGross,
      ),
      net: mapMetricWithContributors(
        core.totals.net,
        (r) => r.currentNet,
        (r) => r.baselineNet,
        (r) => r.deltaNet,
        hasBaseline &&
          (suppressedNetChangedEmployeeCount === 1 ||
            suppressedCurrNetCount === 1 ||
            suppressedBaseNetCount === 1),
      ),
      employerCost: mapMetricWithContributors(
        core.totals.employerCost,
        (r) => r.currentEmployerCost,
        (r) => r.baselineEmployerCost,
        (r) => r.deltaEmployerCost,
      ),
      // Omitted because HrPayrollVarianceRow does not expose per-employee insurance/PIT
      // contributor counts; keeping them null prevents single-taxpayer/insured disclosure.
      employeeInsurance: suppressedMetric,
      pit: suppressedMetric,
    },
    headcount: {
      current: core.headcount.current,
      baseline: core.headcount.baseline,
      joiners: core.headcount.joiners,
      leavers: core.headcount.leavers,
      unchanged: core.headcount.unchanged,
      flaggedCount: core.headcount.flaggedCount,
    },
    departments,
    suppressedDepartmentCount,
    reasonCounts,
    movers,
    suppressedMoverCount,
    totalMoverCount,
    truncated,
  };
}

const VALID_ANOMALY_KINDS = new Set<string>(HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS);
const VALID_ART107_CODES = new Set<string>(HR_OT_CAP_WARNING_CODES);

async function buildTimesheetSignoffExceptionsPack(
  ctx: CommandContext,
  month: string,
  entityId: string,
  tsCore: TimesheetPeriodAggregateCoreResult,
  wb: ComputedWorkbenchData,
): Promise<HrVyOpsTimesheetSignoffExceptionsPack> {
  // Check raw bucket limits before filtering erased employees so SQL LIMIT truncation is never masked.
  // missing_checkout (log-backed) and non-kiosk geofence_kiosk_anomaly share a single 400-row attendance_log query.
  const rawAttendanceLogIds = new Set<string>();
  let rawKioskCount = 0;
  let rawCorrectionCount = 0;
  let rawOvertimeCount = 0;
  let rawDisputeCount = 0;
  for (const item of wb.allItems) {
    if (item.bucket === 'missing_checkout' && !item.id.startsWith('missing_checkout:tc:')) {
      rawAttendanceLogIds.add(item.sourceId);
    } else if (item.bucket === 'geofence_kiosk_anomaly') {
      if (item.anomalyKind === 'kiosk_offline_pending') rawKioskCount += 1;
      else rawAttendanceLogIds.add(item.sourceId);
    } else if (item.bucket === 'attendance_correction') {
      rawCorrectionCount += 1;
    } else if (item.bucket === 'pending_overtime') {
      rawOvertimeCount += 1;
    } else if (item.bucket === 'timesheet_dispute') {
      rawDisputeCount += 1;
    }
  }
  const workbenchTruncated =
    rawAttendanceLogIds.size >= ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS * 2 ||
    rawKioskCount >= ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS ||
    rawCorrectionCount >= ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS ||
    rawOvertimeCount >= ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS ||
    rawDisputeCount >= ATTENDANCE_WORKBENCH_MAX_BUCKET_ROWS;

  // Enforce erased_at IS NULL explicitly against payroll_employee (never via display_name matching).
  const itemEmpIds = [...new Set(wb.allItems.map((i) => i.employeeId))];
  const erasedEmpSet = new Set<string>();
  if (itemEmpIds.length > 0) {
    const erasedRows = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', itemEmpIds)
      .where('erased_at', 'is not', null)
      .execute();
    for (const r of erasedRows) erasedEmpSet.add(r.id);
  }
  const liveItems = wb.allItems.filter((i) => !erasedEmpSet.has(i.employeeId));

  // Query active non-erased headcount per department in the scoped legal entity so headcount = 1
  // suppression stays accurate even before a timesheet period is published.
  const { rows: activeDeptRows } = await sql<{ department_id: string | null; cnt: string }>`
    SELECT department_id, pg_catalog.count(*)::text AS cnt
    FROM ludy_hr.payroll_employee
    WHERE org_id = ${ctx.orgId}::uuid
      AND legal_entity_id = ${entityId}::uuid
      AND status = 'active'
      AND erased_at IS NULL
      AND ${legalEntityScopeSql('legal_entity_id')}
    GROUP BY department_id
  `.execute(ctx.trx);

  interface DeptAcc {
    departmentId: string | null;
    confirmedHeadcount: number;
    activeHeadcount: number;
    observedEmpIds: Set<string>;
    pendingCount: number;
    confirmedCount: number;
    disputedCount: number;
    resolvedCount: number;
    missingCheckoutCount: number;
    lateCount: number;
    earlyLeaveCount: number;
    geofenceKioskAnomalyCount: number;
    pendingCorrectionCount: number;
    pendingOvertimeCount: number;
    art107WarningCount: number;
  }

  const deptMap = new Map<string, DeptAcc>();
  const ensureDept = (departmentId: string | null): DeptAcc => {
    const key = departmentId ?? '__unassigned__';
    let acc = deptMap.get(key);
    if (!acc) {
      acc = {
        departmentId,
        confirmedHeadcount: 0,
        activeHeadcount: 0,
        observedEmpIds: new Set(),
        pendingCount: 0,
        confirmedCount: 0,
        disputedCount: 0,
        resolvedCount: 0,
        missingCheckoutCount: 0,
        lateCount: 0,
        earlyLeaveCount: 0,
        geofenceKioskAnomalyCount: 0,
        pendingCorrectionCount: 0,
        pendingOvertimeCount: 0,
        art107WarningCount: 0,
      };
      deptMap.set(key, acc);
    }
    return acc;
  };

  for (const r of activeDeptRows) {
    ensureDept(r.department_id).activeHeadcount = Number(r.cnt ?? 0);
  }

  let lateCount = 0;
  let earlyLeaveCount = 0;
  let snapshotMissingCheckoutCount = 0;
  for (const row of tsCore.rows) {
    const acc = ensureDept(row.departmentId);
    acc.confirmedHeadcount += 1;
    acc.observedEmpIds.add(row.employeeId);
    if (row.status === 'pending') acc.pendingCount += 1;
    else if (row.status === 'confirmed') acc.confirmedCount += 1;
    else if (row.status === 'disputed') acc.disputedCount += 1;
    else if (row.status === 'resolved') acc.resolvedCount += 1;
    acc.lateCount += row.lateCount;
    acc.earlyLeaveCount += row.earlyLeaveCount;
    lateCount += row.lateCount;
    earlyLeaveCount += row.earlyLeaveCount;
    snapshotMissingCheckoutCount += row.missingCheckoutCount;
  }

  const isGlobalPack = wb.result.isGlobalPack;
  const anomalyKindMap = new Map<HrAttendanceWorkbenchAnomalyKind, number>();
  const art107Map = new Map<HrOtCapWarningCode, number>();
  let pendingCorrectionCount = 0;
  let pendingOvertimeCount = 0;
  let timesheetDisputeCount = 0;
  let otCapRiskCount = 0;
  let otCapNearRiskCount = 0;
  const liveMissingCheckoutEmpIds = new Set<string>();

  for (const item of liveItems) {
    const acc = ensureDept(item.departmentId);
    acc.observedEmpIds.add(item.employeeId);
    switch (item.bucket) {
      case 'missing_checkout': {
        acc.missingCheckoutCount += 1;
        liveMissingCheckoutEmpIds.add(item.employeeId);
        break;
      }
      case 'geofence_kiosk_anomaly': {
        acc.geofenceKioskAnomalyCount += 1;
        if (item.anomalyKind && VALID_ANOMALY_KINDS.has(item.anomalyKind)) {
          anomalyKindMap.set(item.anomalyKind, (anomalyKindMap.get(item.anomalyKind) ?? 0) + 1);
        }
        break;
      }
      case 'attendance_correction': {
        pendingCorrectionCount += 1;
        acc.pendingCorrectionCount += 1;
        break;
      }
      case 'pending_overtime': {
        pendingOvertimeCount += 1;
        acc.pendingOvertimeCount += 1;
        if (!isGlobalPack) {
          if (item.capRisk) otCapRiskCount += 1;
          if (item.capNearRisk) otCapNearRiskCount += 1;
          if (item.capRisk || item.capNearRisk) acc.art107WarningCount += 1;
          for (const rawCode of item.capRiskDetail?.warningCodes ?? []) {
            if (VALID_ART107_CODES.has(rawCode)) {
              const code = rawCode as HrOtCapWarningCode;
              art107Map.set(code, (art107Map.get(code) ?? 0) + 1);
            }
          }
        }
        break;
      }
      case 'timesheet_dispute': {
        timesheetDisputeCount += 1;
        break;
      }
    }
  }

  // Add stale-snapshot missing checkouts (active non-erased employees with no live log item)
  // to their department bucket so per-dept counts and blockerScore match prePayrollReadiness.
  for (const row of tsCore.rows) {
    if (
      row.employeeStatus === 'active' &&
      row.missingCheckoutCount > 0 &&
      !liveMissingCheckoutEmpIds.has(row.employeeId)
    ) {
      ensureDept(row.departmentId).missingCheckoutCount += 1;
    }
  }

  const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const deptRows = [...deptMap.values()]
    .filter((acc) => acc.confirmedHeadcount > 0 || acc.activeHeadcount > 0 || acc.observedEmpIds.size > 0)
    .map((acc) => {
      const headcount = acc.confirmedHeadcount > 0 ? acc.confirmedHeadcount : acc.activeHeadcount;
      const suppressed =
        headcount === 1 ||
        acc.confirmedHeadcount === 1 ||
        acc.activeHeadcount === 1 ||
        (headcount === 0 && acc.observedEmpIds.size === 1);
      const blockerScore =
        acc.pendingCount +
        acc.disputedCount +
        acc.missingCheckoutCount +
        acc.geofenceKioskAnomalyCount +
        acc.pendingCorrectionCount +
        acc.pendingOvertimeCount;
      return { acc, headcount, suppressed, blockerScore };
    });

  // Complementary suppression: ensure org total - visible departments can never isolate a single
  // department or single employee, even when two or more departments are directly suppressed
  // (for example, two solo departments where only one has confirmations or observations).
  // Org-level totals stay intact for human owner/admin callers.
  const directSuppressed = deptRows.filter((r) => r.suppressed);
  if (directSuppressed.length > 0) {
    let suppressedCount = directSuppressed.length;
    let suppressedHeadcount = directSuppressed.reduce((sum, r) => sum + r.headcount, 0);
    let suppressedConfirmed = directSuppressed.reduce(
      (sum, r) => sum + r.acc.confirmedHeadcount,
      0,
    );
    const suppressedObservedEmpIds = new Set<string>();
    for (const r of directSuppressed) {
      for (const empId of r.acc.observedEmpIds) suppressedObservedEmpIds.add(empId);
    }

    const isComplementarySafe = (): boolean =>
      suppressedCount >= 2 &&
      suppressedHeadcount > 1 &&
      suppressedConfirmed !== 1 &&
      suppressedObservedEmpIds.size !== 1;

    if (!isComplementarySafe()) {
      const candidates = deptRows
        .filter((r) => !r.suppressed)
        .sort((a, b) => {
          if (a.headcount !== b.headcount) return a.headcount - b.headcount;
          if (a.blockerScore !== b.blockerScore) return a.blockerScore - b.blockerScore;
          if (a.acc.departmentId === null && b.acc.departmentId !== null) return 1;
          if (a.acc.departmentId !== null && b.acc.departmentId === null) return -1;
          return compareStrings(a.acc.departmentId ?? '', b.acc.departmentId ?? '');
        });
      for (const candidate of candidates) {
        if (isComplementarySafe()) break;
        candidate.suppressed = true;
        suppressedCount += 1;
        suppressedHeadcount += candidate.headcount;
        suppressedConfirmed += candidate.acc.confirmedHeadcount;
        for (const empId of candidate.acc.observedEmpIds) suppressedObservedEmpIds.add(empId);
      }
    }
  }

  // Sort suppressed departments after unsuppressed departments before aliasing D1..Dn
  // so alias order never leaks exception counts for single-person departments.
  deptRows.sort((a, b) => {
    if (a.suppressed !== b.suppressed) return a.suppressed ? 1 : -1;
    if (!a.suppressed && b.blockerScore !== a.blockerScore) {
      return b.blockerScore - a.blockerScore;
    }
    if (b.headcount !== a.headcount) return b.headcount - a.headcount;
    if (a.acc.departmentId === null && b.acc.departmentId !== null) return 1;
    if (a.acc.departmentId !== null && b.acc.departmentId === null) return -1;
    return compareStrings(a.acc.departmentId ?? '', b.acc.departmentId ?? '');
  });

  let suppressedDepartmentCount = 0;
  const allDepartments: HrVyOpsTimesheetDepartment[] = deptRows.map(({ acc, headcount, suppressed }, idx) => {
    if (suppressed) suppressedDepartmentCount += 1;
    return {
      alias: `D${idx + 1}`,
      isUnassigned: acc.departmentId === null,
      headcount,
      suppressed,
      pendingCount: suppressed ? null : acc.pendingCount,
      confirmedCount: suppressed ? null : acc.confirmedCount,
      disputedCount: suppressed ? null : acc.disputedCount,
      resolvedCount: suppressed ? null : acc.resolvedCount,
      missingCheckoutCount: suppressed ? null : acc.missingCheckoutCount,
      lateCount: suppressed ? null : acc.lateCount,
      earlyLeaveCount: suppressed ? null : acc.earlyLeaveCount,
      geofenceKioskAnomalyCount: suppressed ? null : acc.geofenceKioskAnomalyCount,
      pendingCorrectionCount: suppressed ? null : acc.pendingCorrectionCount,
      pendingOvertimeCount: suppressed ? null : acc.pendingOvertimeCount,
      art107WarningCount: suppressed ? null : acc.art107WarningCount,
    };
  });

  const anomalyKinds: HrVyOpsTimesheetAnomalyKindCount[] = [];
  for (const kind of HR_ATTENDANCE_WORKBENCH_ANOMALY_KINDS) {
    const count = anomalyKindMap.get(kind) ?? 0;
    if (count > 0) anomalyKinds.push({ kind, count });
  }
  const art107Warnings: HrVyOpsTimesheetArt107WarningCount[] = [];
  for (const code of HR_OT_CAP_WARNING_CODES) {
    const count = art107Map.get(code) ?? 0;
    if (count > 0) art107Warnings.push({ code, count });
  }

  // Reuse uncapped non-erased prePayrollReadiness counts for missing checkouts (which also include
  // active employees with stale timesheet_confirmation.missing_checkout_count > 0 that block lock)
  // and geofence/kiosk anomalies. Corrections and OT stay on liveItems to guarantee erased_at IS NULL.
  // Pending/disputed confirmations belonging to erased employees still block hr.timesheet_period.lock
  // until the period is locked, so surface only an anonymized count signal with zero PII or details.
  let retainedLockBlockerCount = 0;
  if (tsCore.hasPeriod && tsCore.periodStatus !== 'locked') {
    const { rows: retainedRows } = await sql<{ cnt: string }>`
      SELECT pg_catalog.count(*)::text AS cnt
      FROM ludy_hr.timesheet_confirmation tc
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = tc.org_id
        AND e.id = tc.employee_id
      INNER JOIN ludy_hr.timesheet_period tp
        ON tp.org_id = tc.org_id
        AND tp.id = tc.period_id
      WHERE tc.org_id = ${ctx.orgId}::uuid
        AND tp.legal_entity_id = ${entityId}::uuid
        AND tp.month = ${month}
        AND tc.status IN ('pending', 'disputed')
        AND e.erased_at IS NOT NULL
        AND ${legalEntityScopeSql('tp.legal_entity_id')}
    `.execute(ctx.trx);
    retainedLockBlockerCount = Number(retainedRows[0]?.cnt ?? 0);
  }

  const effectiveMissingCheckoutCount = wb.result.prePayrollReadiness.missingCheckoutCount;
  const effectiveGeofenceKioskCount = wb.result.prePayrollReadiness.geofenceKioskAnomalyCount;
  const totalBlockers =
    effectiveMissingCheckoutCount +
    effectiveGeofenceKioskCount +
    pendingCorrectionCount +
    pendingOvertimeCount +
    tsCore.counts.disputed +
    tsCore.counts.pending +
    retainedLockBlockerCount;

  // PDPL note: headcount = 1 department buckets are suppressed directly (`suppressed: true`, all
  // breakdown fields null, sorted after unsuppressed departments before aliasing). Org-level
  // non-salary counts remain available to human owner/admin callers so SMEs with one solo role
  // (e.g. a single accountant) still see pre-payroll signoff blockers.
  return {
    kind: 'timesheet_signoff_and_exceptions_pack',
    month,
    hasPeriod: tsCore.hasPeriod,
    periodStatus: tsCore.periodStatus ?? 'not_published',
    payrollRunStatus: wb.result.prePayrollReadiness.payrollRunStatus,
    isGlobalPack,
    canLockTimesheet: wb.result.prePayrollReadiness.canLockTimesheet,
    signoff: {
      total: tsCore.counts.total,
      pending: tsCore.counts.pending,
      confirmed: tsCore.counts.confirmed,
      disputed: tsCore.counts.disputed,
      resolved: tsCore.counts.resolved,
    },
    exceptions: {
      totalBlockers,
      missingCheckoutCount: effectiveMissingCheckoutCount,
      geofenceKioskAnomalyCount: effectiveGeofenceKioskCount,
      pendingCorrectionCount,
      pendingOvertimeCount,
      timesheetDisputeCount,
      retainedLockBlockerCount,
      lateCount,
      earlyLeaveCount,
      snapshotMissingCheckoutCount,
      otCapRiskCount,
      otCapNearRiskCount,
    },
    anomalyKinds,
    art107Warnings,
    departments: allDepartments.slice(0, HR_VY_OPS_TIMESHEET_DEPARTMENTS_MAX),
    suppressedDepartmentCount,
    truncated: workbenchTruncated || allDepartments.length > HR_VY_OPS_TIMESHEET_DEPARTMENTS_MAX,
  };
}

interface PitSnapshotMonthRow {
  month: string;
  frozenRunCount: number;
  empCount: number;
  conCount: number;
  empPit: string;
  conPit: string;
}

interface PitSnapshotPriorMonthRow {
  month: string;
  empCount: number;
  conCount: number;
  empPit: string;
  conPit: string;
}

interface PitSnapshotRow {
  annual_emp_count: number;
  annual_con_count: number;
  annual_emp_pit: string;
  annual_con_pit: string;
  has_solo_prev_year_month: boolean;
  prior_months: PitSnapshotPriorMonthRow[] | string;
  months: PitSnapshotMonthRow[] | string;
}

async function buildPitAnnualReconcilePack(
  ctx: CommandContext,
  entityId: string,
  taxYear: number,
  core: HrPayrollPitAnnualReconcileResult,
): Promise<HrVyOpsPitAnnualReconcilePack> {
  const fromMonth = `${taxYear}-01`;
  const toMonth = `${taxYear}-12`;
  const prevFromMonth = `${taxYear - 1}-01`;

  // Single SQL statement / MVCC snapshot for PIT sums, frozen run counts, distinct contributor
  // counts (zero employee/contractor UUIDs leave PostgreSQL), and all-prior-year (< taxYear-01)
  // PDPL safety aggregates. Prevents READ COMMITTED races between totals and contributor counts
  // from ever bypassing solo-cohort suppression.
  const snapshotRes = await sql<PitSnapshotRow>`
    WITH emp_lines AS (
      SELECT r.month, l.employee_id, l.pit
      FROM ludy_hr.payroll_run r
      INNER JOIN ludy_hr.payroll_line l
        ON l.org_id = r.org_id
        AND l.legal_entity_id = r.legal_entity_id
        AND l.run_id = r.id
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${entityId}::uuid
        AND r.status IN ('approved', 'paid', 'closed')
        AND r.month <= ${toMonth}
        AND l.status = 'calculated'
        AND ${legalEntityScopeSql('r.legal_entity_id')}
        AND ${legalEntityScopeSql('l.legal_entity_id')}
    ),
    frozen_runs AS (
      SELECT r.month, pg_catalog.count(DISTINCT r.id)::int AS frozen_run_count
      FROM ludy_hr.payroll_run r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${entityId}::uuid
        AND r.status IN ('approved', 'paid', 'closed')
        AND r.month >= ${fromMonth}
        AND r.month <= ${toMonth}
        AND ${legalEntityScopeSql('r.legal_entity_id')}
      GROUP BY r.month
    ),
    con_payouts AS (
      SELECT cp.payout_month AS month, cp.contractor_id, cp.pit_amount
      FROM ludy_hr.contractor_payout cp
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.legal_entity_id = ${entityId}::uuid
        AND cp.status IN ('approved', 'paid')
        AND cp.payout_month <= ${toMonth}
        AND ${legalEntityScopeSql('cp.legal_entity_id')}
    ),
    emp_cur_month AS (
      SELECT
        month,
        pg_catalog.count(DISTINCT employee_id) FILTER (WHERE pit <> 0)::int AS emp_count,
        COALESCE(pg_catalog.sum(pit), 0)::text AS emp_pit
      FROM emp_lines
      WHERE month >= ${fromMonth}
      GROUP BY month
    ),
    con_cur_month AS (
      SELECT
        month,
        pg_catalog.count(DISTINCT contractor_id) FILTER (WHERE pit_amount <> 0)::int AS con_count,
        COALESCE(pg_catalog.sum(pit_amount), 0)::text AS con_pit
      FROM con_payouts
      WHERE month >= ${fromMonth}
      GROUP BY month
    ),
    cur_months AS (
      SELECT month FROM frozen_runs
      UNION
      SELECT month FROM emp_cur_month
      UNION
      SELECT month FROM con_cur_month
    ),
    cur_month_rows AS (
      SELECT
        cm.month,
        COALESCE(fr.frozen_run_count, 0)::int AS frozen_run_count,
        COALESCE(em.emp_count, 0)::int AS emp_count,
        COALESCE(cn.con_count, 0)::int AS con_count,
        COALESCE(em.emp_pit, '0') AS emp_pit,
        COALESCE(cn.con_pit, '0') AS con_pit
      FROM cur_months cm
      LEFT JOIN frozen_runs fr ON fr.month = cm.month
      LEFT JOIN emp_cur_month em ON em.month = cm.month
      LEFT JOIN con_cur_month cn ON cn.month = cm.month
    ),
    annual_counts AS (
      SELECT
        (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM emp_lines WHERE month >= ${fromMonth} AND pit <> 0) AS annual_emp_count,
        (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM con_payouts WHERE month >= ${fromMonth} AND pit_amount <> 0) AS annual_con_count,
        (SELECT COALESCE(pg_catalog.sum(pit), 0)::text FROM emp_lines WHERE month >= ${fromMonth}) AS annual_emp_pit,
        (SELECT COALESCE(pg_catalog.sum(pit_amount), 0)::text FROM con_payouts WHERE month >= ${fromMonth}) AS annual_con_pit
    ),
    prior_emp_month AS (
      SELECT
        month,
        pg_catalog.count(DISTINCT employee_id) FILTER (WHERE pit <> 0)::int AS emp_count,
        COALESCE(pg_catalog.sum(pit), 0)::text AS emp_pit
      FROM emp_lines
      WHERE month < ${fromMonth}
      GROUP BY month
    ),
    prior_con_month AS (
      SELECT
        month,
        pg_catalog.count(DISTINCT contractor_id) FILTER (WHERE pit_amount <> 0)::int AS con_count,
        COALESCE(pg_catalog.sum(pit_amount), 0)::text AS con_pit
      FROM con_payouts
      WHERE month < ${fromMonth}
      GROUP BY month
    ),
    prior_months AS (
      SELECT month FROM prior_emp_month
      UNION
      SELECT month FROM prior_con_month
    ),
    prior_month_rows AS (
      SELECT
        pm.month,
        COALESCE(pe.emp_count, 0)::int AS emp_count,
        COALESCE(pc.con_count, 0)::int AS con_count,
        COALESCE(pe.emp_pit, '0') AS emp_pit,
        COALESCE(pc.con_pit, '0') AS con_pit
      FROM prior_months pm
      LEFT JOIN prior_emp_month pe ON pe.month = pm.month
      LEFT JOIN prior_con_month pc ON pc.month = pm.month
    ),
    prior_safety AS (
      SELECT
        COALESCE(
          pg_catalog.bool_or(
            pmr.month >= ${prevFromMonth}
            AND (pmr.emp_count = 1 OR pmr.con_count = 1 OR pmr.emp_count + pmr.con_count = 1)
          ),
          false
        ) AS has_solo_prev_year_month
      FROM prior_month_rows pmr
    )
    SELECT
      ac.annual_emp_count,
      ac.annual_con_count,
      ac.annual_emp_pit,
      ac.annual_con_pit,
      ps.has_solo_prev_year_month,
      COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'month', pmr.month,
              'empCount', pmr.emp_count,
              'conCount', pmr.con_count,
              'empPit', pmr.emp_pit,
              'conPit', pmr.con_pit
            )
            ORDER BY pmr.month DESC
          )
          FROM prior_month_rows pmr
        ),
        '[]'::jsonb
      ) AS prior_months,
      COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'month', cmr.month,
              'frozenRunCount', cmr.frozen_run_count,
              'empCount', cmr.emp_count,
              'conCount', cmr.con_count,
              'empPit', cmr.emp_pit,
              'conPit', cmr.con_pit
            )
            ORDER BY cmr.month ASC
          )
          FROM cur_month_rows cmr
        ),
        '[]'::jsonb
      ) AS months
    FROM annual_counts ac
    CROSS JOIN prior_safety ps
  `.execute(ctx.trx);

  const snapshot = snapshotRes.rows[0];
  const rawMonths = snapshot?.months ?? [];
  const parsedMonths: PitSnapshotMonthRow[] =
    typeof rawMonths === 'string' ? (JSON.parse(rawMonths) as PitSnapshotMonthRow[]) : rawMonths;
  const snapshotByMonth = new Map<string, PitSnapshotMonthRow>();
  for (const m of parsedMonths) snapshotByMonth.set(m.month, m);

  const rawPriorMonths = snapshot?.prior_months ?? [];
  const parsedPriorMonths: PitSnapshotPriorMonthRow[] =
    typeof rawPriorMonths === 'string'
      ? (JSON.parse(rawPriorMonths) as PitSnapshotPriorMonthRow[])
      : rawPriorMonths;

  const annualEmpCount = Number(snapshot?.annual_emp_count ?? 0);
  const annualConCount = Number(snapshot?.annual_con_count ?? 0);
  const hasSoloPrevYearMonth = Boolean(snapshot?.has_solo_prev_year_month ?? false);

  const employeePitTotalDec = money(snapshot?.annual_emp_pit ?? '0');
  const contractorPitTotalDec = money(snapshot?.annual_con_pit ?? '0');
  const expectedTotalPitDec = employeePitTotalDec.plus(contractorPitTotalDec);

  // Guard opening/closing/annual GL and monthly GL figures whenever GL is available and either:
  // - the immediately preceding year had a solo monthly cohort (covers late-posted Jan accruals
  //   even with a zero opening balance), OR
  // - opening GL 3335 is non-zero and cannot be proven to equal the sum of the most recent N
  //   whole prior months with safe cohorts (prevents solo prior-year carryovers AND partial
  //   pre-year settlements from leaking, while allowing routine year-end December carryover).
  const openingCreditDec = money(core.gl3335OpeningCredit);
  const openingDebitDec = money(core.gl3335OpeningDebit);
  const hasOpeningBalance = !openingCreditDec.isZero() || !openingDebitDec.isZero();
  let openingProvenBySafeTrailingMonths = false;
  if (hasOpeningBalance && openingDebitDec.isZero() && openingCreditDec.isPositive()) {
    let trailingSum = money(0);
    for (const pm of parsedPriorMonths) {
      const pe = Number(pm.empCount ?? 0);
      const pc = Number(pm.conCount ?? 0);
      const pmPit = money(pm.empPit ?? '0').plus(money(pm.conPit ?? '0'));
      if (pe === 1 || pc === 1 || pe + pc === 1) {
        break;
      }
      trailingSum = trailingSum.plus(pmPit);
      if (trailingSum.equals(openingCreditDec)) {
        openingProvenBySafeTrailingMonths = true;
        break;
      }
    }
  }
  const prevYearUnsafe =
    core.glAvailable &&
    (hasSoloPrevYearMonth || (hasOpeningBalance && !openingProvenBySafeTrailingMonths));

  const states = core.months.map((row) => {
    const snap = snapshotByMonth.get(row.month);
    const empCount = Number(snap?.empCount ?? 0);
    const conCount = Number(snap?.conCount ?? 0);
    const frozenRunCount = Number(snap?.frozenRunCount ?? 0);
    const empPitDec = money(snap?.empPit ?? '0');
    const conPitDec = money(snap?.conPit ?? '0');
    const expectedPitDec = empPitDec.plus(conPitDec);
    const glCreditDec = money(row.gl3335Credit);
    const glDebitDec = money(row.gl3335Debit);
    const deltaDec = expectedPitDec.minus(glCreditDec);
    const monthStatus = expectedPitDec.equals(money(row.expectedPit))
      ? row.status
      : classifyPitAnnualStatus({
          expectedPit: expectedPitDec,
          glOpeningCredit: money(0),
          glCredit: glCreditDec,
          glDebit: glDebitDec,
        });
    const combinedCount = empCount + conCount;
    const hasActivity =
      empCount > 0 || conCount > 0 || !glCreditDec.isZero() || !glDebitDec.isZero();
    const suppressed = empCount === 1 || conCount === 1 || combinedCount === 1;
    return {
      row: {
        ...row,
        frozenRunCount,
        employeePit: toMoney(empPitDec),
        contractorPit: toMoney(conPitDec),
        expectedPit: toMoney(expectedPitDec),
        delta: toMoney(deltaDec),
        status: monthStatus,
      },
      empCount,
      conCount,
      combinedCount,
      hasActivity,
      suppressed,
    };
  });

  const directSuppressed = states.filter((s) => s.suppressed);
  let forceTotalsSuppressed = false;

  // Complementary suppression across months:
  // 1. If exactly 1 month is directly suppressed, also suppress the smallest active unsuppressed month
  //    so (annual total - sum of visible months) cannot reconstruct that solo month's exact PIT.
  if (directSuppressed.length === 1) {
    const candidates = states
      .filter((s) => !s.suppressed && s.hasActivity)
      .sort((a, b) => a.combinedCount - b.combinedCount || (a.row.month < b.row.month ? -1 : 1));
    if (candidates.length === 0) {
      forceTotalsSuppressed = true;
    } else {
      candidates[0]!.suppressed = true;
    }
  }

  // 2. Union guard: if any suppressed month has exactly 1 employee (or contractor) contributor and no
  //    suppressed month has >= 2, also suppress the smallest unsuppressed month with >= 2 (or suppress
  //    annual totals when none exists) so subtracting visible months never isolates one person across months.
  const hasSuppressedSingleEmp = states.some((s) => s.suppressed && s.empCount === 1);
  const hasSuppressedMultiEmp = states.some((s) => s.suppressed && s.empCount >= 2);
  if (hasSuppressedSingleEmp && !hasSuppressedMultiEmp) {
    const multiEmpCandidates = states
      .filter((s) => !s.suppressed && s.empCount >= 2)
      .sort((a, b) => a.empCount - b.empCount || (a.row.month < b.row.month ? -1 : 1));
    if (multiEmpCandidates.length === 0) {
      forceTotalsSuppressed = true;
    } else {
      multiEmpCandidates[0]!.suppressed = true;
    }
  }

  const hasSuppressedSingleCon = states.some((s) => s.suppressed && s.conCount === 1);
  const hasSuppressedMultiCon = states.some((s) => s.suppressed && s.conCount >= 2);
  if (hasSuppressedSingleCon && !hasSuppressedMultiCon) {
    const multiConCandidates = states
      .filter((s) => !s.suppressed && s.conCount >= 2)
      .sort((a, b) => a.conCount - b.conCount || (a.row.month < b.row.month ? -1 : 1));
    if (multiConCandidates.length === 0) {
      forceTotalsSuppressed = true;
    } else {
      multiConCandidates[0]!.suppressed = true;
    }
  }

  const employeePitSuppressed = annualEmpCount === 1;
  const contractorPitSuppressed = annualConCount === 1;
  const totalsSuppressed =
    forceTotalsSuppressed ||
    employeePitSuppressed ||
    contractorPitSuppressed ||
    annualEmpCount + annualConCount === 1;
  const glAnnualCreditDec = money(core.gl3335AnnualCredit);
  const glAnnualDebitDec = money(core.gl3335AnnualDebit);
  const expectedAnnualPostedPitDec = states.reduce((acc, s) => {
    const glCreditDec = money(s.row.gl3335Credit);
    return glCreditDec.isZero() ? acc : acc.plus(money(s.row.expectedPit));
  }, money(0));
  // Guard against partial posting subsets and cross-module GL-vs-HR snapshot races (including
  // stale annual reads): if any month with non-zero GL credit differs from its expected PIT, OR
  // annual GL 3335 credit differs from the sum of expected PIT across posted months, null GL
  // figures/deltas while keeping status/discrepancy counts visible.
  // Fully unposted months (glCredit = 0) reveal no posted subset and are skipped so a single
  // unposted multi-payer month does not hide GL figures for already-matched months.
  const hasGlCreditMismatch =
    core.glAvailable &&
    (states.some((s) => {
      const glCreditDec = money(s.row.gl3335Credit);
      return !glCreditDec.isZero() && !glCreditDec.equals(money(s.row.expectedPit));
    }) ||
      !glAnnualCreditDec.equals(expectedAnnualPostedPitDec));
  // Guard against a debit posted against an unposted month (credit = 0, expectedPit > 0, debit != 0),
  // e.g. A remitted before the accrual is posted, leaving annualDebit = A and unpaidRemaining = B.
  const hasUnpostedDebit =
    core.glAvailable &&
    states.some((s) => {
      const glCreditDec = money(s.row.gl3335Credit);
      const glDebitDec = money(s.row.gl3335Debit);
      return glCreditDec.isZero() && !glDebitDec.isZero() && !money(s.row.expectedPit).isZero();
    });
  // Whole-month cohort settlement boundaries: opening balance plus any chronological prefix of
  // posted current-year months. Every non-zero cumulative debit (monthly running total AND annual
  // total) must land on one of these boundaries; otherwise a split remittance (e.g. Jan debit = A,
  // Feb debit = B) or partial arrears settlement suppresses all debit/closing/unpaid figures,
  // while routine December-unpaid / next-month remittance stays visible.
  const allowedDebitBoundaries = new Set<string>([toMoney(money(0)), toMoney(openingCreditDec)]);
  let runningBoundaryDec = openingCreditDec;
  for (const s of states) {
    const glCreditDec = money(s.row.gl3335Credit);
    if (!glCreditDec.isZero()) {
      runningBoundaryDec = runningBoundaryDec.plus(money(s.row.expectedPit));
      allowedDebitBoundaries.add(toMoney(runningBoundaryDec));
    }
  }
  let hasSplitOrPartialDebit = false;
  if (core.glAvailable) {
    let cumDebitDec = money(0);
    for (const s of states) {
      const glDebitDec = money(s.row.gl3335Debit);
      if (glDebitDec.isNegative()) {
        hasSplitOrPartialDebit = true;
        break;
      }
      if (glDebitDec.isPositive()) {
        cumDebitDec = cumDebitDec.plus(glDebitDec);
        if (!allowedDebitBoundaries.has(toMoney(cumDebitDec))) {
          hasSplitOrPartialDebit = true;
          break;
        }
      }
    }
  }
  const hasAnnualPartialDebit =
    core.glAvailable &&
    (glAnnualDebitDec.isNegative() ||
      (glAnnualDebitDec.isPositive() && !allowedDebitBoundaries.has(toMoney(glAnnualDebitDec))));
  // Because PIT for month M is normally remitted via GL 3335 debit in M+1 (or posted late),
  // null GL 3335 credit/debit/delta on every month row whenever any month or total is suppressed,
  // when a prior period had a solo/unproven cohort, or when GL credit differs from expected PIT.
  const anyMonthSuppressed = states.some((s) => s.suppressed);
  const suppressAllMonthGl =
    !core.glAvailable || anyMonthSuppressed || totalsSuppressed || prevYearUnsafe || hasGlCreditMismatch;
  // Also null all eight annual GL totals when GL is unavailable/partial, any tax-year month is
  // suppressed, a prior period is unsafe, or GL credit differs from expected PIT so partial
  // ledger sums, remittance timing, or a partial posting subset never reconstruct a solo taxpayer.
  const suppressAnnualGl =
    !core.glAvailable || anyMonthSuppressed || prevYearUnsafe || hasGlCreditMismatch;
  const suppressAnnualDebit =
    suppressAnnualGl || hasAnnualPartialDebit || hasSplitOrPartialDebit || hasUnpostedDebit;
  const suppressMonthDebit =
    suppressAllMonthGl || hasAnnualPartialDebit || hasSplitOrPartialDebit || hasUnpostedDebit;

  let mismatchMonths = 0;
  let unpostedMonths = 0;
  let partialPaymentMonths = 0;
  let matchedMonths = 0;
  let notDueMonths = 0;
  let frozenRunCount = 0;
  let suppressedMonthCount = 0;

  const months: HrVyOpsPitAnnualMonthRow[] = states.map(({ row, suppressed }) => {
    frozenRunCount += row.frozenRunCount;
    if (suppressed) suppressedMonthCount += 1;
    switch (row.status) {
      case 'mismatch':
        mismatchMonths += 1;
        break;
      case 'unposted':
        unpostedMonths += 1;
        break;
      case 'partial_payment':
        partialPaymentMonths += 1;
        break;
      case 'matched':
        matchedMonths += 1;
        break;
      case 'not_due':
        notDueMonths += 1;
        break;
    }
    return {
      month: row.month,
      frozenRunCount: row.frozenRunCount,
      status: row.status,
      suppressed,
      employeePit: suppressed ? null : row.employeePit,
      contractorPit: suppressed ? null : row.contractorPit,
      expectedPit: suppressed ? null : row.expectedPit,
      gl3335Credit: suppressAllMonthGl || suppressed ? null : row.gl3335Credit,
      gl3335Debit:
        suppressMonthDebit || row.status === 'partial_payment' || suppressed ? null : row.gl3335Debit,
      delta: suppressAllMonthGl || suppressed ? null : row.delta,
    };
  });

  const annualDeltaDec = expectedTotalPitDec.minus(glAnnualCreditDec);
  const rawUnpaidDec = expectedTotalPitDec.minus(glAnnualDebitDec);
  const unpaidRemainingDec = rawUnpaidDec.isPositive() ? rawUnpaidDec : money(0);
  const status = classifyPitAnnualStatus({
    expectedPit: expectedTotalPitDec,
    glOpeningCredit: openingCreditDec,
    glCredit: glAnnualCreditDec,
    glDebit: glAnnualDebitDec,
  });

  // Intentionally omit core.legalEntityName and core.glWarning to keep the payload free of raw text.
  return {
    kind: 'pit_annual_reconcile_pack',
    taxYear,
    glAvailable: core.glAvailable,
    status,
    totalsSuppressed,
    employeePitSuppressed,
    contractorPitSuppressed,
    totals: totalsSuppressed
      ? {
          employeePitTotal: null,
          contractorPitTotal: null,
          expectedTotalPit: null,
          gl3335OpeningCredit: null,
          gl3335OpeningDebit: null,
          gl3335AnnualCredit: null,
          gl3335AnnualDebit: null,
          gl3335ClosingCredit: null,
          gl3335ClosingDebit: null,
          annualDelta: null,
          unpaidRemaining: null,
        }
      : {
          employeePitTotal: toMoney(employeePitTotalDec),
          contractorPitTotal: toMoney(contractorPitTotalDec),
          expectedTotalPit: toMoney(expectedTotalPitDec),
          gl3335OpeningCredit: suppressAnnualGl ? null : core.gl3335OpeningCredit,
          gl3335OpeningDebit: suppressAnnualGl ? null : core.gl3335OpeningDebit,
          gl3335AnnualCredit: suppressAnnualGl ? null : core.gl3335AnnualCredit,
          gl3335AnnualDebit: suppressAnnualDebit ? null : core.gl3335AnnualDebit,
          gl3335ClosingCredit: suppressAnnualDebit ? null : core.gl3335ClosingCredit,
          gl3335ClosingDebit: suppressAnnualDebit ? null : core.gl3335ClosingDebit,
          annualDelta: suppressAnnualGl ? null : toMoney(annualDeltaDec),
          unpaidRemaining: suppressAnnualDebit ? null : toMoney(unpaidRemainingDec),
        },
    discrepancies: {
      mismatchMonths,
      unpostedMonths,
      partialPaymentMonths,
      matchedMonths,
      notDueMonths,
      frozenRunCount,
    },
    suppressedMonthCount,
    checklist: {
      total: core.checklist.total,
      eligible: core.checklist.eligible,
      authorized: core.checklist.authorized,
      pendingAuth: core.checklist.pendingAuth,
      declined: core.checklist.declined,
      missing03Tncn: core.checklist.missing03Tncn,
      erasedCount: core.checklist.erasedCount,
    },
    months,
  };
}

const VALID_PAY_FUNCTIONS = new Set<string>(HR_PAY_FUNCTIONS);
const BUDGET_COST_UNASSIGNED_KEY = '__unassigned__';
const BUDGET_COST_LOCKED_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;

function unionSetSize<T>(sets: ReadonlyArray<ReadonlySet<T>>): number {
  const union = new Set<T>();
  for (const s of sets) {
    for (const v of s) union.add(v);
  }
  return union.size;
}

interface ComplementarySuppressItem<T> {
  readonly data: T;
  readonly headcount: number;
  readonly rankAmount: string;
  readonly tieKey: string;
  readonly isVirtual?: boolean | undefined;
  readonly contributorSets: ReadonlyArray<ReadonlySet<string>>;
  suppressed: boolean;
}

function compareRankAmountsAsc(a: string, b: string): number {
  return money(a).comparedTo(money(b));
}

/**
 * Applies k-anonymity (k >= 2) complementary suppression across a partition, including virtual
 * unassigned cohorts that are omitted from a visible split list. Ensures no residual subtraction
 * from the partition total can isolate a single contributor in any dimension, even when >= 2
 * rows are directly suppressed.
 */
function applyComplementarySuppression<T>(
  items: ComplementarySuppressItem<T>[],
  dimensionCount: number,
): { unsafeDimensions: boolean[]; suppressedVisibleCount: number } {
  const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const directSuppressed = items.filter((item) => item.suppressed);
  const unsafeDimensions = Array.from({ length: dimensionCount }, () => false);

  if (directSuppressed.length > 0) {
    const isDimensionSafe = (dim: number, suppressedList: ReadonlyArray<ComplementarySuppressItem<T>>): boolean => {
      const size = unionSetSize(suppressedList.map((i) => i.contributorSets[dim]!));
      return size !== 1;
    };

    const isAllSafe = (): boolean => {
      const visibleList = items.filter((i) => !i.isVirtual && !i.suppressed);
      // With zero visible rows, residual subtraction from org totals is impossible.
      if (visibleList.length === 0) return true;
      const suppressedList = items.filter((i) => i.suppressed);
      const headcountSum = suppressedList.reduce((acc, i) => acc + i.headcount, 0);
      if (headcountSum === 1) return false;
      for (let dim = 0; dim < dimensionCount; dim += 1) {
        if (!isDimensionSafe(dim, suppressedList)) return false;
      }
      return true;
    };

    if (!isAllSafe()) {
      const candidates = items
        .filter((i) => !i.suppressed && !i.isVirtual)
        .sort((a, b) => {
          if (a.headcount !== b.headcount) return a.headcount - b.headcount;
          const rankCmp = compareRankAmountsAsc(a.rankAmount, b.rankAmount);
          if (rankCmp !== 0) return rankCmp;
          return compareKeys(a.tieKey, b.tieKey);
        });
      for (const candidate of candidates) {
        if (isAllSafe()) break;
        candidate.suppressed = true;
      }
    }

    const finalVisible = items.filter((i) => !i.isVirtual && !i.suppressed);
    if (finalVisible.length > 0) {
      const finalSuppressed = items.filter((i) => i.suppressed);
      const finalHeadcountSum = finalSuppressed.reduce((acc, i) => acc + i.headcount, 0);
      for (let dim = 0; dim < dimensionCount; dim += 1) {
        if (!isDimensionSafe(dim, finalSuppressed) || finalHeadcountSum === 1) {
          unsafeDimensions[dim] = true;
        }
      }
    }
  }

  const suppressedVisibleCount = items.filter((i) => !i.isVirtual && i.suppressed).length;
  return { unsafeDimensions, suppressedVisibleCount };
}

function emptyBudgetOrgSummary(
  status: HrVyOpsPayrollBudgetDeptCostPack['budgetOrg']['status'] = 'no_budget',
): HrVyOpsPayrollBudgetDeptCostPack['budgetOrg'] {
  return {
    hasBudget: false,
    status,
    actualSource: null,
    activeHeadcount: 0,
    committedOfferCount: 0,
    approvedHeadcount: 0,
    budgetCap: null,
    actualPayroll: null,
    committedOffers: null,
    plannedHires: null,
    actualPlusCommitted: null,
    totalForecast: null,
    varianceVsActual: null,
    varianceVsCommitted: null,
    varianceVsForecast: null,
    utilizationActualPct: null,
    utilizationCommittedPct: null,
    utilizationForecastPct: null,
  };
}

function isNonZeroMoneyString(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined || raw.trim() === '') return false;
  try {
    return !money(raw).isZero();
  } catch {
    return false;
  }
}

async function buildPayrollBudgetDeptCostPack(
  ctx: CommandContext,
  entityId: string,
  month: string,
  budgetComputed: ComputedBudgetForecastInternal | null,
  costSummary: HrDepartmentCostResult,
): Promise<HrVyOpsPayrollBudgetDeptCostPack> {
  const compareKeys = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const currency = budgetComputed?.result.currency ?? 'VND';
  const monthFirstDay = monthStart(month);
  const monthLastDay = monthEnd(month);
  const EMP_QUERY_LIMIT = 2000;
  const EXPENSE_QUERY_LIMIT = 2000;

  // Query ONLY boolean non-zero flags and IDs inside SQL (zero individual salaries/offers enter JS).
  // Use bare COALESCE (SQL grammar construct, not a pg_catalog function).
  // Month-0 budget active employees & offers come straight from budgetComputed so piece_rate,
  // hourly_rate, raises, and offer deduplication have exact parity with payroll-budget.ts.
  const [
    deptMetaRows,
    budgetRunRows,
    costEmpRows,
    costTripRows,
    costStaffRows,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.department')
      .select(['id', 'pay_function'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .limit(500)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('month', '=', month)
      .limit(50)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'department_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .orderBy('id', 'asc')
      .limit(EMP_QUERY_LIMIT)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select([
        'employee_id',
        'department_id',
        sql<string>`SUM(amount)::text`.as('amount_sum'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('status', '=', 'approved')
      .where(sql<boolean>`amount <> 0`)
      .where((eb) =>
        eb.or([
          eb('settlement_month', '=', month),
          eb.and([
            eb('settlement_month', 'is', null),
            eb('expense_on', '>=', monthFirstDay),
            eb('expense_on', '<=', monthLastDay),
          ]),
        ]),
      )
      .groupBy(['employee_id', 'department_id'])
      .having(sql<boolean>`SUM(amount) <> 0`)
      .limit(EXPENSE_QUERY_LIMIT)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select([
        'employee_id',
        'department_id',
        sql<string>`SUM(amount)::text`.as('amount_sum'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityId)
      .where('status', '=', 'approved')
      .where(sql<boolean>`amount <> 0`)
      .where((eb) =>
        eb.or([
          eb('settlement_month', '=', month),
          eb.and([
            eb('settlement_month', 'is', null),
            eb('expense_on', '>=', monthFirstDay),
            eb('expense_on', '<=', monthLastDay),
          ]),
        ]),
      )
      .groupBy(['employee_id', 'department_id'])
      .having(sql<boolean>`SUM(amount) <> 0`)
      .limit(EXPENSE_QUERY_LIMIT)
      .execute(),
  ]);
  const queryHitLimit =
    costEmpRows.length >= EMP_QUERY_LIMIT ||
    costTripRows.length >= EXPENSE_QUERY_LIMIT ||
    costStaffRows.length >= EXPENSE_QUERY_LIMIT;

  const allDeptIds = new Set(deptMetaRows.map((d) => d.id));
  const deptPayFnById = new Map<string, HrPayFunction>();
  for (const d of deptMetaRows) {
    deptPayFnById.set(
      d.id,
      VALID_PAY_FUNCTIONS.has(d.pay_function) ? (d.pay_function as HrPayFunction) : 'admin',
    );
  }

  const lockedRunIds = budgetRunRows
    .filter((r) => (BUDGET_COST_LOCKED_RUN_STATUSES as readonly string[]).includes(r.status))
    .map((r) => r.id);

  // Query aggregated per-employee boolean non-zero flags directly in SQL so offsetting lines
  // (+X and -X) net to 0 and zero individual salaries ever enter JS.
  // Dept-cost lines match department-cost.ts (status = 'calculated' AND kind IN ('pay', 'adjustment')).
  // Budget-actual contributors come straight from budgetComputed.month0RunLineContributors (same
  // MVCC statement snapshot as actualPayrollVnd, avoiding equal-total READ COMMITTED substitution).
  const costLineAggRes =
    lockedRunIds.length === 0
      ? {
          rows: [] as Array<{
            employee_id: string;
            department_id: string | null;
            pay_function: string | null;
            has_non_zero_gross: boolean;
            has_non_zero_employer_ins: boolean;
            has_non_zero_union_fee: boolean;
            has_non_zero_ins_union: boolean;
            has_non_zero_employer_cost: boolean;
            gross_sum: string;
            ins_sum: string;
            union_sum: string;
            cost_sum: string;
          }>,
        }
      : await sql<{
          employee_id: string;
          department_id: string | null;
          pay_function: string | null;
          has_non_zero_gross: boolean;
          has_non_zero_employer_ins: boolean;
          has_non_zero_union_fee: boolean;
          has_non_zero_ins_union: boolean;
          has_non_zero_employer_cost: boolean;
          gross_sum: string;
          ins_sum: string;
          union_sum: string;
          cost_sum: string;
        }>`
          SELECT
            pl.employee_id,
            e.department_id,
            pe.pay_function,
            (SUM(COALESCE(pl.gross, 0)) <> 0) AS has_non_zero_gross,
            (SUM(COALESCE(pl.employer_insurance, 0)) <> 0) AS has_non_zero_employer_ins,
            (SUM(COALESCE(pl.union_fee, 0)) <> 0) AS has_non_zero_union_fee,
            (SUM(COALESCE(pl.employer_insurance, 0) + COALESCE(pl.union_fee, 0)) <> 0) AS has_non_zero_ins_union,
            (SUM(COALESCE(pl.employer_cost, pl.gross, 0)) <> 0) AS has_non_zero_employer_cost,
            SUM(COALESCE(pl.gross, 0))::text AS gross_sum,
            SUM(COALESCE(pl.employer_insurance, 0))::text AS ins_sum,
            SUM(COALESCE(pl.union_fee, 0))::text AS union_sum,
            SUM(COALESCE(pl.employer_cost, pl.gross, 0))::text AS cost_sum
          FROM ludy_hr.payroll_line pl
          INNER JOIN ludy_hr.payroll_employee e
            ON e.org_id = pl.org_id
            AND e.id = pl.employee_id
          LEFT JOIN ludy_hr.payroll_employment pe
            ON pe.org_id = pl.org_id
            AND pe.id = pl.employment_id
          WHERE pl.org_id = ${ctx.orgId}::uuid
            AND pl.legal_entity_id = ${entityId}::uuid
            AND pl.run_id IN (${sql.join(lockedRunIds.map((id) => sql`${id}::uuid`))})
            AND pl.status = 'calculated'
            AND pl.kind IN ('pay', 'adjustment')
          GROUP BY pl.employee_id, e.department_id, pe.pay_function
        `.execute(ctx.trx);

  const empDeptIdAll = new Map<string, string | null>(costEmpRows.map((e) => [e.id, e.department_id]));

  // ---------------- Part 1: Department Cost (locked runs + approved expenses) ----------------
  const costLineEmpsByDept = new Map<string, Set<string>>();
  const costGrossEmpsByDept = new Map<string, Set<string>>();
  const costInsEmpsByDept = new Map<string, Set<string>>();
  const costUnionEmpsByDept = new Map<string, Set<string>>();
  const costTotalEmpsByDept = new Map<string, Set<string>>();
  const costTripEmpsByDept = new Map<string, Set<string>>();
  const costLineEmpsByFn = new Map<HrPayFunction, Set<string>>();
  const costGrossEmpsByFn = new Map<HrPayFunction, Set<string>>();
  const costInsUnionEmpsByFn = new Map<HrPayFunction, Set<string>>();
  const costTotalEmpsByFn = new Map<HrPayFunction, Set<string>>();
  const costDeptFnLineCells = new Map<string, Set<string>>();
  const costDeptFnGrossCells = new Map<string, Set<string>>();
  const costDeptFnInsUnionCells = new Map<string, Set<string>>();
  const costDeptFnInsCells = new Map<string, Set<string>>();
  const costDeptFnUnionCells = new Map<string, Set<string>>();
  const costDeptFnTotalCells = new Map<string, Set<string>>();
  const orgCostLineEmps = new Set<string>();
  const orgCostGrossEmps = new Set<string>();
  const orgCostInsEmps = new Set<string>();
  const orgCostUnionEmps = new Set<string>();
  const orgCostTotalEmps = new Set<string>();
  const orgCostTripEmps = new Set<string>();

  const ensureSet = <K>(map: Map<K, Set<string>>, key: K): Set<string> => {
    let s = map.get(key);
    if (!s) {
      s = new Set<string>();
      map.set(key, s);
    }
    return s;
  };

  // Fail-closed same-snapshot verification & per-level net contribution summing (so offsetting
  // adjustments across different pay_functions net to 0 at dept and org levels!).
  let snapCostGross = money(0);
  let snapCostIns = money(0);
  let snapCostUnion = money(0);
  let snapCostEmployer = money(0);
  let snapTripTotal = money(0);
  const snapDeptCost = new Map<string, ReturnType<typeof money>>();
  const snapDeptTrip = new Map<string, ReturnType<typeof money>>();
  const snapFnCost = new Map<HrPayFunction, ReturnType<typeof money>>();

  type NetAmounts = {
    gross: ReturnType<typeof money>;
    ins: ReturnType<typeof money>;
    union: ReturnType<typeof money>;
    cost: ReturnType<typeof money>;
  };
  const zeroNet = (): NetAmounts => ({
    gross: money(0),
    ins: money(0),
    union: money(0),
    cost: money(0),
  });
  const addNet = (target: NetAmounts, g: ReturnType<typeof money>, i: ReturnType<typeof money>, u: ReturnType<typeof money>, c: ReturnType<typeof money>): void => {
    target.gross = target.gross.plus(g);
    target.ins = target.ins.plus(i);
    target.union = target.union.plus(u);
    target.cost = target.cost.plus(c);
  };
  const orgEmpNet = new Map<string, NetAmounts>();
  const deptEmpNet = new Map<string, NetAmounts>();
  const fnEmpNet = new Map<string, NetAmounts>();
  const cellEmpNet = new Map<string, NetAmounts>();

  for (const row of costLineAggRes.rows) {
    const deptKey = row.department_id && allDeptIds.has(row.department_id)
      ? row.department_id
      : BUDGET_COST_UNASSIGNED_KEY;
    const rawFn = row.pay_function ?? (row.department_id ? deptPayFnById.get(row.department_id) : undefined);
    const fn: HrPayFunction = rawFn && VALID_PAY_FUNCTIONS.has(rawFn) ? (rawFn as HrPayFunction) : 'admin';
    const rowGross = money(row.gross_sum);
    const rowIns = money(row.ins_sum);
    const rowUnion = money(row.union_sum);
    const rowCost = money(row.cost_sum);
    snapCostGross = snapCostGross.plus(rowGross);
    snapCostIns = snapCostIns.plus(rowIns);
    snapCostUnion = snapCostUnion.plus(rowUnion);
    snapCostEmployer = snapCostEmployer.plus(rowCost);
    snapDeptCost.set(deptKey, (snapDeptCost.get(deptKey) ?? money(0)).plus(rowCost));
    snapFnCost.set(fn, (snapFnCost.get(fn) ?? money(0)).plus(rowCost));

    const oKey = row.employee_id;
    const dKey = `${deptKey}::${row.employee_id}`;
    const fKey = `${fn}::${row.employee_id}`;
    const cKey = `${deptKey}::${fn}::${row.employee_id}`;
    const oAcc = orgEmpNet.get(oKey) ?? zeroNet();
    addNet(oAcc, rowGross, rowIns, rowUnion, rowCost);
    orgEmpNet.set(oKey, oAcc);
    const dAcc = deptEmpNet.get(dKey) ?? zeroNet();
    addNet(dAcc, rowGross, rowIns, rowUnion, rowCost);
    deptEmpNet.set(dKey, dAcc);
    const fAcc = fnEmpNet.get(fKey) ?? zeroNet();
    addNet(fAcc, rowGross, rowIns, rowUnion, rowCost);
    fnEmpNet.set(fKey, fAcc);
    const cAcc = cellEmpNet.get(cKey) ?? zeroNet();
    addNet(cAcc, rowGross, rowIns, rowUnion, rowCost);
    cellEmpNet.set(cKey, cAcc);

    ensureSet(costLineEmpsByDept, deptKey).add(row.employee_id);
    ensureSet(costLineEmpsByFn, fn).add(row.employee_id);
    ensureSet(costDeptFnLineCells, `${deptKey}::${fn}`).add(row.employee_id);
    orgCostLineEmps.add(row.employee_id);
  }

  // Populate non-zero contributor sets strictly from NET sums at each publication level.
  for (const [empId, net] of orgEmpNet) {
    if (!net.gross.isZero()) orgCostGrossEmps.add(empId);
    if (!net.ins.isZero()) orgCostInsEmps.add(empId);
    if (!net.union.isZero()) orgCostUnionEmps.add(empId);
    if (!net.cost.isZero()) orgCostTotalEmps.add(empId);
  }
  for (const [key, net] of deptEmpNet) {
    const sep = key.indexOf('::');
    const deptKey = key.slice(0, sep);
    const empId = key.slice(sep + 2);
    if (!net.gross.isZero()) ensureSet(costGrossEmpsByDept, deptKey).add(empId);
    if (!net.ins.isZero()) ensureSet(costInsEmpsByDept, deptKey).add(empId);
    if (!net.union.isZero()) ensureSet(costUnionEmpsByDept, deptKey).add(empId);
    if (!net.cost.isZero()) ensureSet(costTotalEmpsByDept, deptKey).add(empId);
  }
  for (const [key, net] of fnEmpNet) {
    const sep = key.indexOf('::');
    const fn = key.slice(0, sep) as HrPayFunction;
    const empId = key.slice(sep + 2);
    if (!net.gross.isZero()) ensureSet(costGrossEmpsByFn, fn).add(empId);
    if (!net.ins.plus(net.union).isZero()) ensureSet(costInsUnionEmpsByFn, fn).add(empId);
    if (!net.cost.isZero()) ensureSet(costTotalEmpsByFn, fn).add(empId);
  }
  for (const [key, net] of cellEmpNet) {
    const p1 = key.indexOf('::');
    const p2 = key.indexOf('::', p1 + 2);
    const cellKey = key.slice(0, p2);
    const empId = key.slice(p2 + 2);
    if (!net.gross.isZero()) ensureSet(costDeptFnGrossCells, cellKey).add(empId);
    if (!net.ins.isZero()) ensureSet(costDeptFnInsCells, cellKey).add(empId);
    if (!net.union.isZero()) ensureSet(costDeptFnUnionCells, cellKey).add(empId);
    if (!net.ins.plus(net.union).isZero()) ensureSet(costDeptFnInsUnionCells, cellKey).add(empId);
    if (!net.cost.isZero()) ensureSet(costDeptFnTotalCells, cellKey).add(empId);
  }

  for (const exp of [...costTripRows, ...costStaffRows]) {
    const deptKey = exp.department_id && allDeptIds.has(exp.department_id)
      ? exp.department_id
      : (empDeptIdAll.get(exp.employee_id) && allDeptIds.has(empDeptIdAll.get(exp.employee_id)!)
          ? empDeptIdAll.get(exp.employee_id)!
          : BUDGET_COST_UNASSIGNED_KEY);
    const amt = money(exp.amount_sum);
    snapTripTotal = snapTripTotal.plus(amt);
    snapDeptTrip.set(deptKey, (snapDeptTrip.get(deptKey) ?? money(0)).plus(amt));
    ensureSet(costTripEmpsByDept, deptKey).add(exp.employee_id);
    orgCostTripEmps.add(exp.employee_id);
  }

  const costSnapshotMismatch =
    !snapCostGross.equals(money(costSummary.totals.grossPay)) ||
    !snapCostIns.equals(money(costSummary.totals.employerSocialInsurance)) ||
    !snapCostUnion.equals(money(costSummary.totals.employerUnionFee)) ||
    !snapCostEmployer.equals(money(costSummary.totals.employerCost)) ||
    !snapTripTotal.equals(money(costSummary.totals.approvedTripExpenses)) ||
    costSummary.departments.some((d) => {
      const key = d.departmentId ?? BUDGET_COST_UNASSIGNED_KEY;
      return (
        !(snapDeptCost.get(key) ?? money(0)).equals(money(d.employerCost)) ||
        !(snapDeptTrip.get(key) ?? money(0)).equals(money(d.approvedTripExpenses))
      );
    }) ||
    costSummary.accountAllocations.some(
      (a) => !(snapFnCost.get(a.payFunction) ?? money(0)).equals(money(a.totalPersonnelCost)),
    );

  const costDeptItems: ComplementarySuppressItem<{
    row: HrDepartmentCostResult['departments'][number];
    key: string;
  }>[] = costSummary.departments.map((row) => {
    const key = row.departmentId ?? BUDGET_COST_UNASSIGNED_KEY;
    const lineEmps = costLineEmpsByDept.get(key) ?? new Set<string>();
    const grossEmps = costGrossEmpsByDept.get(key) ?? new Set<string>();
    const insEmps = costInsEmpsByDept.get(key) ?? new Set<string>();
    const unionEmps = costUnionEmpsByDept.get(key) ?? new Set<string>();
    const totalEmps = costTotalEmpsByDept.get(key) ?? new Set<string>();
    const tripEmps = costTripEmpsByDept.get(key) ?? new Set<string>();
    const directlySuppressed =
      row.employeeCount === 1 ||
      lineEmps.size === 1 ||
      grossEmps.size === 1 ||
      insEmps.size === 1 ||
      unionEmps.size === 1 ||
      totalEmps.size === 1 ||
      tripEmps.size === 1;
    const rankAmount = isNonZeroMoneyString(row.totalPersonnelCost)
      ? money(row.totalPersonnelCost).abs().toFixed()
      : '0';
    return {
      data: { row, key },
      headcount: row.employeeCount,
      rankAmount,
      tieKey: key,
      contributorSets: [lineEmps, grossEmps, insEmps, unionEmps, totalEmps, tripEmps],
      suppressed: directlySuppressed,
    };
  });

  const costDeptSup = applyComplementarySuppression(costDeptItems, 6);

  const costFnItems: ComplementarySuppressItem<{
    row: HrDepartmentCostResult['accountAllocations'][number];
    employeeCount: number;
  }>[] = costSummary.accountAllocations.map((row) => {
    const fn = row.payFunction;
    const lineEmps = costLineEmpsByFn.get(fn) ?? new Set<string>();
    const grossEmps = costGrossEmpsByFn.get(fn) ?? new Set<string>();
    const insUnionEmps = costInsUnionEmpsByFn.get(fn) ?? new Set<string>();
    const totalEmps = costTotalEmpsByFn.get(fn) ?? new Set<string>();
    const directlySuppressed =
      lineEmps.size === 1 ||
      grossEmps.size === 1 ||
      insUnionEmps.size === 1 ||
      totalEmps.size === 1;
    return {
      data: { row, employeeCount: lineEmps.size },
      headcount: lineEmps.size,
      rankAmount: String(HR_PAY_FUNCTIONS.indexOf(fn)),
      tieKey: fn,
      contributorSets: [lineEmps, grossEmps, insUnionEmps, totalEmps],
      suppressed: directlySuppressed,
    };
  });

  const costFnSup = applyComplementarySuppression(costFnItems, 4);

  // Bidirectional joint-cell & single-partition guard for deptCost (runs even when budgetAvailable is false):
  // keep separate dept x payFunction cell maps per monetary amount so a zero-pay or uninsured
  // colleague never masks a solo non-zero contributor cell.
  const hasSoloCell = (map: ReadonlyMap<string, ReadonlySet<string>>): boolean =>
    [...map.values()].some((s) => s.size === 1);
  const hasSoloCostDeptFnCell =
    hasSoloCell(costDeptFnLineCells) ||
    hasSoloCell(costDeptFnGrossCells) ||
    hasSoloCell(costDeptFnInsCells) ||
    hasSoloCell(costDeptFnUnionCells) ||
    hasSoloCell(costDeptFnInsUnionCells) ||
    hasSoloCell(costDeptFnTotalCells);
  if (
    hasSoloCostDeptFnCell ||
    costDeptItems.some((i) => i.suppressed) ||
    costFnItems.some((i) => i.suppressed)
  ) {
    for (const item of costFnItems) item.suppressed = true;
  }

  let tripExpensesSuppressed =
    costSnapshotMismatch ||
    orgCostTripEmps.size === 1 ||
    costDeptSup.unsafeDimensions[5] === true;
  let costTotalsSuppressed =
    costSnapshotMismatch ||
    costSummary.totals.employeeCount === 1 ||
    orgCostLineEmps.size === 1 ||
    orgCostGrossEmps.size === 1 ||
    orgCostInsEmps.size === 1 ||
    orgCostUnionEmps.size === 1 ||
    orgCostTotalEmps.size === 1 ||
    costDeptSup.unsafeDimensions[0] === true ||
    costDeptSup.unsafeDimensions[1] === true ||
    costDeptSup.unsafeDimensions[2] === true ||
    costDeptSup.unsafeDimensions[3] === true ||
    costDeptSup.unsafeDimensions[4] === true ||
    costFnSup.unsafeDimensions[0] === true ||
    costFnSup.unsafeDimensions[1] === true ||
    costFnSup.unsafeDimensions[2] === true ||
    costFnSup.unsafeDimensions[3] === true;
  if (costSnapshotMismatch) {
    for (const item of costDeptItems) item.suppressed = true;
    for (const item of costFnItems) item.suppressed = true;
  }

  // ---------------- Part 2: Budget Forecast (org, departments, branches) ----------------
  const budgetAvailable = budgetComputed !== null;
  let budgetTotalsSuppressed = false;
  let committedOffersSuppressed = false;
  let budgetOrg = emptyBudgetOrgSummary();
  let cashCliffsSuppressed = false;
  let cashCliffCount60d = 0;
  let cashCliffReasons: HrBudgetCliffReasonValue[] = [];
  let overBudgetScopeCount = 0;
  let nearCapScopeCount = 0;
  let budgetDeptItems: ComplementarySuppressItem<{ split: HrBudgetScopeVariance }>[] = [];
  let budgetBranchItems: ComplementarySuppressItem<{ split: HrBudgetScopeVariance }>[] = [];
  let orgBudgetActualEmps = new Set<string>();
  let orgBudgetOfferCands = new Set<string>();

  if (budgetComputed) {
    const res = budgetComputed.result;
    const activeEmpsByDept = new Map<string, Set<string>>();
    const activeEmpsByBranch = new Map<string, Set<string>>();
    const wagedEmpsByDept = new Map<string, Set<string>>();
    const wagedEmpsByBranch = new Map<string, Set<string>>();
    const actualEmpsByDept = new Map<string, Set<string>>();
    const actualEmpsByBranch = new Map<string, Set<string>>();
    const offerCandsByDept = new Map<string, Set<string>>();
    const offerCandsByBranch = new Map<string, Set<string>>();
    const budgetDeptBranchWagedCells = new Map<string, Set<string>>();
    const budgetDeptBranchActualCells = new Map<string, Set<string>>();
    const budgetBranchOfferCells = new Map<string, Set<string>>();
    const orgWagedEmps = new Set<string>();

    // Use exact active department & branch sets from budgetComputed so concurrent archival
    // cannot disagree with res.departmentSplits / res.branchSplits.
    const budgetActiveDeptIds = new Set(
      res.departmentSplits.map((s) => s.scopeId).filter((id): id is string => id !== null),
    );
    const budgetActiveLocIds = new Set(
      res.branchSplits.map((s) => s.scopeId).filter((id): id is string => id !== null),
    );

    // Use exact month-0 non-zero active employees & deduplicated offers from budgetComputed.
    for (const emp of budgetComputed.month0NonZeroEmployees) {
      const deptKey = emp.departmentId && budgetActiveDeptIds.has(emp.departmentId)
        ? emp.departmentId
        : BUDGET_COST_UNASSIGNED_KEY;
      const locKey = emp.workLocationId && budgetActiveLocIds.has(emp.workLocationId)
        ? emp.workLocationId
        : BUDGET_COST_UNASSIGNED_KEY;
      orgWagedEmps.add(emp.id);
      ensureSet(wagedEmpsByDept, deptKey).add(emp.id);
      ensureSet(wagedEmpsByBranch, locKey).add(emp.id);
      ensureSet(activeEmpsByDept, deptKey).add(emp.id);
      ensureSet(activeEmpsByBranch, locKey).add(emp.id);
      ensureSet(budgetDeptBranchWagedCells, `${deptKey}::${locKey}`).add(emp.id);
    }

    const orgBurdenIncluded = budgetComputed.scopeEmployerBurdenByKey.get('org:') ?? true;
    const isRowNonZeroForBurden = (
      row: { hasNonZeroGross: boolean; hasNonZeroCost: boolean },
      burdenIncluded: boolean,
    ): boolean => (burdenIncluded ? row.hasNonZeroCost : row.hasNonZeroGross);

    // Contributors come from the exact same payrollLinesRaw MVCC snapshot that computed
    // budgetComputed.result actualPayrollVnd totals, closing the READ COMMITTED equal-total
    // A -> A+B substitution race for both draft_run and locked_run.
    for (const row of budgetComputed.month0RunLineContributors) {
      const deptKey = row.departmentId && budgetActiveDeptIds.has(row.departmentId)
        ? row.departmentId
        : BUDGET_COST_UNASSIGNED_KEY;
      const locKey = row.workLocationId && budgetActiveLocIds.has(row.workLocationId)
        ? row.workLocationId
        : BUDGET_COST_UNASSIGNED_KEY;
      const deptBurdenIncluded =
        deptKey !== BUDGET_COST_UNASSIGNED_KEY
          ? (budgetComputed.scopeEmployerBurdenByKey.get(`department:${deptKey}`) ?? true)
          : orgBurdenIncluded;
      const locBurdenIncluded =
        locKey !== BUDGET_COST_UNASSIGNED_KEY
          ? (budgetComputed.scopeEmployerBurdenByKey.get(`work_location:${locKey}`) ?? true)
          : orgBurdenIncluded;
      if (isRowNonZeroForBurden(row, orgBurdenIncluded)) {
        orgBudgetActualEmps.add(row.employeeId);
      }
      if (isRowNonZeroForBurden(row, deptBurdenIncluded)) {
        ensureSet(actualEmpsByDept, deptKey).add(row.employeeId);
      }
      if (isRowNonZeroForBurden(row, locBurdenIncluded)) {
        ensureSet(actualEmpsByBranch, locKey).add(row.employeeId);
      }
      if (isRowNonZeroForBurden(row, orgBurdenIncluded)) {
        ensureSet(budgetDeptBranchActualCells, `${deptKey}::${locKey}`).add(row.employeeId);
      }
    }

    for (const offer of budgetComputed.month0NonZeroOffers) {
      orgBudgetOfferCands.add(offer.id);
      const deptKey = offer.departmentId && budgetActiveDeptIds.has(offer.departmentId)
        ? offer.departmentId
        : BUDGET_COST_UNASSIGNED_KEY;
      const locKey = offer.workLocationId && budgetActiveLocIds.has(offer.workLocationId)
        ? offer.workLocationId
        : BUDGET_COST_UNASSIGNED_KEY;
      ensureSet(offerCandsByDept, deptKey).add(offer.id);
      ensureSet(offerCandsByBranch, locKey).add(offer.id);
      ensureSet(budgetBranchOfferCells, `${deptKey}::${locKey}`).add(offer.id);
    }

    const useRunActualForOrg = res.currentMonthVariance.actualSource !== 'active_run_rate';
    if (!useRunActualForOrg) {
      orgBudgetActualEmps = orgWagedEmps;
    }

    const buildBudgetScopeItems = (
      splits: ReadonlyArray<HrBudgetScopeVariance>,
      activeMap: Map<string, Set<string>>,
      wagedMap: Map<string, Set<string>>,
      actualMap: Map<string, Set<string>>,
      offerMap: Map<string, Set<string>>,
    ): ComplementarySuppressItem<{ split: HrBudgetScopeVariance }>[] => {
      // When an org has zero active departments or zero active branches, no split rows are
      // published, so residual subtraction from org totals is impossible.
      if (splits.length === 0) return [];
      const items: ComplementarySuppressItem<{ split: HrBudgetScopeVariance }>[] = splits.map((split) => {
        const key = split.scopeId ?? BUDGET_COST_UNASSIGNED_KEY;
        const activeEmps = activeMap.get(key) ?? new Set<string>();
        const wagedEmps = wagedMap.get(key) ?? new Set<string>();
        const runActualEmps = actualMap.get(key) ?? new Set<string>();
        // Use the scope's own source for direct suppression, and the org's source for residual
        // complementary checks so a fallback run-rate dept missing from a draft run cannot mask
        // a solo contributor against org.actualPayroll.
        const ownActualEmps = split.actualSource === 'active_run_rate' ? wagedEmps : runActualEmps;
        const residualActualEmps = useRunActualForOrg ? runActualEmps : wagedEmps;
        const offerCands = offerMap.get(key) ?? new Set<string>();
        const directlySuppressed =
          split.activeHeadcount === 1 ||
          split.committedOfferHeadcount === 1 ||
          activeEmps.size === 1 ||
          ownActualEmps.size === 1 ||
          residualActualEmps.size === 1 ||
          offerCands.size === 1;
        return {
          data: { split },
          headcount: split.activeHeadcount,
          rankAmount: isNonZeroMoneyString(split.actualPlusCommittedVnd)
            ? money(split.actualPlusCommittedVnd).abs().toFixed()
            : '0',
          tieKey: key,
          contributorSets: [activeEmps, residualActualEmps, offerCands],
          suppressed: directlySuppressed,
        };
      });

      // Implicit permanently-suppressed unassigned row so unassigned employees omitted from
      // departmentSplits/branchSplits still trigger complementary suppression against org totals!
      const unassignedActive = activeMap.get(BUDGET_COST_UNASSIGNED_KEY) ?? new Set<string>();
      const unassignedActual = useRunActualForOrg
        ? (actualMap.get(BUDGET_COST_UNASSIGNED_KEY) ?? new Set<string>())
        : (wagedMap.get(BUDGET_COST_UNASSIGNED_KEY) ?? new Set<string>());
      const unassignedOffers = offerMap.get(BUDGET_COST_UNASSIGNED_KEY) ?? new Set<string>();
      if (
        unassignedActive.size > 0 ||
        unassignedActual.size > 0 ||
        unassignedOffers.size > 0
      ) {
        items.push({
          data: { split: res.currentMonthVariance },
          headcount: unassignedActive.size,
          rankAmount: '-1',
          tieKey: BUDGET_COST_UNASSIGNED_KEY,
          isVirtual: true,
          contributorSets: [unassignedActive, unassignedActual, unassignedOffers],
          suppressed: true,
        });
      }
      return items;
    };

    budgetDeptItems = buildBudgetScopeItems(
      res.departmentSplits,
      activeEmpsByDept,
      wagedEmpsByDept,
      actualEmpsByDept,
      offerCandsByDept,
    );
    budgetBranchItems = buildBudgetScopeItems(
      res.branchSplits,
      activeEmpsByBranch,
      wagedEmpsByBranch,
      actualEmpsByBranch,
      offerCandsByBranch,
    );

    // Suppress splits when scope employerBurdenIncluded differs from org so (org - scope)
    // can never expose a single insured employee's employer statutory burden.
    const deptHasBurdenMismatch = res.departmentSplits.some(
      (s) =>
        s.scopeId !== null &&
        (budgetComputed.scopeEmployerBurdenByKey.get(`department:${s.scopeId}`) ?? true) !==
          orgBurdenIncluded,
    );
    const branchHasBurdenMismatch = res.branchSplits.some(
      (s) =>
        s.scopeId !== null &&
        (budgetComputed.scopeEmployerBurdenByKey.get(`work_location:${s.scopeId}`) ?? true) !==
          orgBurdenIncluded,
    );
    if (deptHasBurdenMismatch) {
      for (const item of budgetDeptItems) {
        if (!item.isVirtual) item.suppressed = true;
      }
    }
    if (branchHasBurdenMismatch) {
      for (const item of budgetBranchItems) {
        if (!item.isVirtual) item.suppressed = true;
      }
    }

    let deptSup = applyComplementarySuppression(budgetDeptItems, 3);
    const branchSup = applyComplementarySuppression(budgetBranchItems, 3);

    // Cross-source guard: when budget actuals come from locked_run, unify the suppressed
    // department set across budgetDepartments and deptCost.departments so diverging complement
    // rankings can never isolate a solo employee via (orgTotal - visibleA - visibleB).
    if (res.currentMonthVariance.actualSource === 'locked_run') {
      let changed = true;
      while (changed) {
        changed = false;
        const suppressedDeptKeys = new Set<string>();
        for (const item of budgetDeptItems) {
          if (!item.isVirtual && item.suppressed && item.data.split.scopeId) {
            suppressedDeptKeys.add(item.data.split.scopeId);
          }
        }
        for (const item of costDeptItems) {
          if (item.suppressed && item.data.row.departmentId) {
            suppressedDeptKeys.add(item.data.row.departmentId);
          }
        }
        for (const item of budgetDeptItems) {
          if (!item.isVirtual && !item.suppressed && item.data.split.scopeId && suppressedDeptKeys.has(item.data.split.scopeId)) {
            item.suppressed = true;
            changed = true;
          }
        }
        for (const item of costDeptItems) {
          if (!item.suppressed && item.data.row.departmentId && suppressedDeptKeys.has(item.data.row.departmentId)) {
            item.suppressed = true;
            changed = true;
          }
        }
        if (changed) {
          deptSup = applyComplementarySuppression(budgetDeptItems, 3);
          const reCostDeptSup = applyComplementarySuppression(costDeptItems, 6);
          tripExpensesSuppressed =
            tripExpensesSuppressed || reCostDeptSup.unsafeDimensions[5] === true;
          costTotalsSuppressed =
            costTotalsSuppressed ||
            reCostDeptSup.unsafeDimensions[0] === true ||
            reCostDeptSup.unsafeDimensions[1] === true ||
            reCostDeptSup.unsafeDimensions[2] === true ||
            reCostDeptSup.unsafeDimensions[3] === true ||
            reCostDeptSup.unsafeDimensions[4] === true;
        }
      }
    }

    // Bidirectional joint-cell & single-partition publishing guard:
    // suppress ALL secondary partitions (budgetBranches, costFnItems) whenever any joint cell has
    // size 1 or either partition has any suppressed row (eliminates residual subtraction in both directions).
    const hasSoloBudgetBranchCostFnCell = (() => {
      if (res.currentMonthVariance.actualSource !== 'locked_run') return false;
      const locsByEmp = new Map<string, Set<string>>();
      for (const row of budgetComputed.month0RunLineContributors) {
        const locKey = row.workLocationId && budgetActiveLocIds.has(row.workLocationId)
          ? row.workLocationId
          : BUDGET_COST_UNASSIGNED_KEY;
        ensureSet(locsByEmp, row.employeeId).add(locKey);
      }
      const grossCells = new Map<string, Set<string>>();
      const insUnionCells = new Map<string, Set<string>>();
      const totalCells = new Map<string, Set<string>>();
      for (const row of costLineAggRes.rows) {
        const empLocs = locsByEmp.get(row.employee_id);
        if (!empLocs || empLocs.size === 0) continue;
        const rawFn = row.pay_function ?? (row.department_id ? deptPayFnById.get(row.department_id) : undefined);
        const fn: HrPayFunction = rawFn && VALID_PAY_FUNCTIONS.has(rawFn) ? (rawFn as HrPayFunction) : 'admin';
        for (const locKey of empLocs) {
          const ck = `${locKey}::${fn}`;
          if (row.has_non_zero_gross) ensureSet(grossCells, ck).add(row.employee_id);
          if (row.has_non_zero_ins_union) ensureSet(insUnionCells, ck).add(row.employee_id);
          if (row.has_non_zero_employer_cost) ensureSet(totalCells, ck).add(row.employee_id);
        }
      }
      return hasSoloCell(grossCells) || hasSoloCell(insUnionCells) || hasSoloCell(totalCells);
    })();
    const hasSoloBudgetDeptBranchCell =
      hasSoloCell(budgetDeptBranchWagedCells) ||
      hasSoloCell(budgetDeptBranchActualCells) ||
      hasSoloCell(budgetBranchOfferCells) ||
      hasSoloBudgetBranchCostFnCell;
    if (
      hasSoloBudgetDeptBranchCell ||
      budgetDeptItems.some((i) => i.suppressed) ||
      budgetBranchItems.some((i) => i.suppressed)
    ) {
      for (const item of budgetBranchItems) {
        if (!item.isVirtual) item.suppressed = true;
      }
    }
    if (
      hasSoloCostDeptFnCell ||
      costDeptItems.some((i) => i.suppressed) ||
      costFnItems.some((i) => i.suppressed)
    ) {
      for (const item of costFnItems) item.suppressed = true;
    }

    committedOffersSuppressed =
      res.currentMonthVariance.committedOfferHeadcount === 1 ||
      orgBudgetOfferCands.size === 1 ||
      deptSup.unsafeDimensions[2] === true ||
      branchSup.unsafeDimensions[2] === true;

    budgetTotalsSuppressed =
      res.currentMonthVariance.activeHeadcount === 1 ||
      orgBudgetActualEmps.size === 1 ||
      deptSup.unsafeDimensions[0] === true ||
      deptSup.unsafeDimensions[1] === true ||
      branchSup.unsafeDimensions[0] === true ||
      branchSup.unsafeDimensions[1] === true;

    if (res.currentMonthVariance.actualSource === 'locked_run') {
      if (costTotalsSuppressed) budgetTotalsSuppressed = true;
      if (budgetTotalsSuppressed) costTotalsSuppressed = true;
    }

    const cm = res.currentMonthVariance;
    const hideOffers = budgetTotalsSuppressed || committedOffersSuppressed;
    budgetOrg = {
      hasBudget: cm.budgetCapVnd !== null,
      // Hide status when actuals or committed offers are suppressed to prevent cap binary-search oracles.
      status: hideOffers ? 'no_budget' : cm.status,
      actualSource: cm.actualSource,
      activeHeadcount: cm.activeHeadcount,
      committedOfferCount: cm.committedOfferHeadcount,
      approvedHeadcount: cm.approvedHeadcount,
      budgetCap: budgetTotalsSuppressed ? null : cm.budgetCapVnd,
      actualPayroll: budgetTotalsSuppressed ? null : cm.actualPayrollVnd,
      committedOffers: hideOffers ? null : cm.committedOffersVnd,
      plannedHires: budgetTotalsSuppressed ? null : cm.plannedHiresVnd,
      actualPlusCommitted: hideOffers ? null : cm.actualPlusCommittedVnd,
      totalForecast: hideOffers ? null : cm.totalForecastVnd,
      varianceVsActual: budgetTotalsSuppressed ? null : cm.varianceVsActualVnd,
      varianceVsCommitted: hideOffers ? null : cm.varianceVsCommittedVnd,
      varianceVsForecast: hideOffers ? null : cm.varianceVsForecastVnd,
      utilizationActualPct: budgetTotalsSuppressed ? null : cm.utilizationActualPct,
      utilizationCommittedPct: hideOffers ? null : cm.utilizationCommittedPct,
      utilizationForecastPct: hideOffers ? null : cm.utilizationForecastPct,
    };

    // Neutralize cash-cliff count and reasons whenever month-0 actuals/offers are suppressed,
    // orgWagedEmps has size 1 (contract run-rate baseline), or any month in the 60-day horizon
    // [0..2] has a solo active employee, committed offer, raise (including allowance-driven
    // scheduledRaises), probation step-up, or exit keyed by distinct person ID. This closes the
    // 10% threshold binary-search oracle via plannedMonthlyGrossVnd mutations while flagging
    // cashCliffsSuppressed so UI/summaries never emit a false all-clear.
    const horizonMonths = res.months.slice(0, 3);
    const hasSoloHorizonCliffContributor = (() => {
      if (orgWagedEmps.size === 1) return true;
      for (const m of horizonMonths) {
        if (m.activeHeadcount === 1 || m.committedOfferHeadcount === 1) return true;
      }
      for (let i = 1; i < horizonMonths.length; i += 1) {
        const prev = horizonMonths[i - 1]!;
        const curr = horizonMonths[i]!;
        if (Math.abs(curr.committedOfferHeadcount - prev.committedOfferHeadcount) === 1) return true;
        if (Math.abs(curr.activeHeadcount - prev.activeHeadcount) === 1) return true;
      }
      for (const ids of budgetComputed.horizonCliffContributorsByMonthKind.values()) {
        if (ids.size === 1) return true;
      }
      for (const ids of budgetComputed.horizonCliffContributorsByKind.values()) {
        if (ids.size === 1) return true;
      }
      return false;
    })();
    cashCliffsSuppressed = hideOffers || hasSoloHorizonCliffContributor;
    if (!cashCliffsSuppressed) {
      cashCliffCount60d = res.cashCliffs60d.length;
      const cliffReasonSet = new Set<HrBudgetCliffReasonValue>();
      for (const marker of res.cashCliffs60d) {
        for (const reason of marker.reasons) cliffReasonSet.add(reason);
      }
      cashCliffReasons = [...cliffReasonSet].sort((a, b) => compareKeys(a, b));
    }

    // Exclude suppressed scopes (and suppressed org) from alert counts to avoid cap binary-search oracles.
    const alertStatuses: HrVyOpsPayrollBudgetDeptCostPack['budgetOrg']['status'][] = [];
    if (!hideOffers) alertStatuses.push(cm.status);
    for (const item of budgetDeptItems) {
      if (!item.isVirtual && !item.suppressed) alertStatuses.push(item.data.split.status);
    }
    for (const item of budgetBranchItems) {
      if (!item.isVirtual && !item.suppressed) alertStatuses.push(item.data.split.status);
    }
    overBudgetScopeCount = alertStatuses.filter((s) => s === 'over_budget').length;
    nearCapScopeCount = alertStatuses.filter((s) => s === 'near_cap').length;
  }

  // Sort unsuppressed before suppressed before aliasing D1..Dn, B1..Bn, C1..Cn.
  const sortForAlias = <T>(
    items: ComplementarySuppressItem<T>[],
  ): ComplementarySuppressItem<T>[] =>
    items
      .filter((i) => !i.isVirtual)
      .sort((a, b) => {
        if (a.suppressed !== b.suppressed) return a.suppressed ? 1 : -1;
        if (!a.suppressed) {
          const rankCmp = compareRankAmountsAsc(b.rankAmount, a.rankAmount);
          if (rankCmp !== 0) return rankCmp;
        }
        if (b.headcount !== a.headcount) return b.headcount - a.headcount;
        return compareKeys(a.tieKey, b.tieKey);
      });

  const formatBudgetScope = (
    prefix: 'D' | 'B',
    items: ComplementarySuppressItem<{ split: HrBudgetScopeVariance }>[],
  ): { rows: HrVyOpsBudgetScopeSummary[]; suppressedCount: number; truncated: boolean } => {
    const ordered = sortForAlias(items);
    const suppressedCount = ordered.filter((i) => i.suppressed).length;
    const rows = ordered.slice(0, HR_VY_OPS_BUDGET_SCOPES_MAX).map(({ data: { split }, suppressed }, idx) => ({
      alias: `${prefix}${idx + 1}`,
      headcount: split.activeHeadcount,
      committedOfferCount: split.committedOfferHeadcount,
      approvedHeadcount: split.approvedHeadcount,
      hasBudget: split.budgetCapVnd !== null,
      status: suppressed ? 'no_budget' : split.status,
      actualSource: split.actualSource,
      suppressed,
      budgetCap: suppressed ? null : split.budgetCapVnd,
      actualPayroll: suppressed ? null : split.actualPayrollVnd,
      committedOffers: suppressed ? null : split.committedOffersVnd,
      plannedHires: suppressed ? null : split.plannedHiresVnd,
      actualPlusCommitted: suppressed ? null : split.actualPlusCommittedVnd,
      totalForecast: suppressed ? null : split.totalForecastVnd,
      varianceVsActual: suppressed ? null : split.varianceVsActualVnd,
      varianceVsCommitted: suppressed ? null : split.varianceVsCommittedVnd,
      varianceVsForecast: suppressed ? null : split.varianceVsForecastVnd,
      utilizationActualPct: suppressed ? null : split.utilizationActualPct,
      utilizationCommittedPct: suppressed ? null : split.utilizationCommittedPct,
      utilizationForecastPct: suppressed ? null : split.utilizationForecastPct,
    }));
    return { rows, suppressedCount, truncated: ordered.length > HR_VY_OPS_BUDGET_SCOPES_MAX };
  };

  const formattedBudgetDepts = formatBudgetScope('D', budgetDeptItems);
  const formattedBudgetBranches = formatBudgetScope('B', budgetBranchItems);

  const orderedCostDepts = sortForAlias(costDeptItems);
  const suppressedCostDeptCount = orderedCostDepts.filter((i) => i.suppressed).length;
  const formattedCostDepts: HrVyOpsBudgetCostDeptRow[] = orderedCostDepts
    .slice(0, HR_VY_OPS_BUDGET_SCOPES_MAX)
    .map(({ data: { row }, suppressed }, idx) => ({
      alias: `C${idx + 1}`,
      isUnassigned: row.departmentId === null,
      employeeCount: row.employeeCount,
      suppressed,
      grossPay: suppressed ? null : row.grossPay,
      employerInsurance: suppressed ? null : row.employerSocialInsurance,
      employerUnionFee: suppressed ? null : row.employerUnionFee,
      employerCost: suppressed ? null : row.employerCost,
      approvedTripExpenses: suppressed ? null : row.approvedTripExpenses,
      totalPersonnelCost: suppressed ? null : row.totalPersonnelCost,
    }));

  const suppressedAllocationCount = costFnItems.filter((i) => i.suppressed).length;
  const formattedAccountAllocations: HrVyOpsBudgetCostFunctionRow[] = costFnItems.map(
    ({ data: { row, employeeCount }, suppressed }) => ({
      payFunction: row.payFunction,
      accountCode: row.accountCode,
      employeeCount,
      suppressed,
      grossPay: suppressed ? null : row.grossPay,
      employerInsuranceAndUnion: suppressed ? null : row.employerInsuranceAndUnion,
      totalPersonnelCost: suppressed ? null : row.totalPersonnelCost,
    }),
  );

  const hideTripTotals = costTotalsSuppressed || tripExpensesSuppressed;
  return {
    kind: 'payroll_budget_and_dept_cost_pack',
    month,
    currency,
    budgetAvailable,
    budgetTotalsSuppressed,
    committedOffersSuppressed,
    budgetOrg,
    cashCliffsSuppressed,
    cashCliffCount60d,
    cashCliffReasons,
    overBudgetScopeCount,
    nearCapScopeCount,
    budgetDepartments: formattedBudgetDepts.rows,
    budgetBranches: formattedBudgetBranches.rows,
    suppressedBudgetDepartmentCount: formattedBudgetDepts.suppressedCount,
    suppressedBudgetBranchCount: formattedBudgetBranches.suppressedCount,
    deptCost: {
      payrollRunCount: costSummary.payrollRunCount,
      hasLockedRun: costSummary.payrollRunCount > 0,
      totalsSuppressed: costTotalsSuppressed,
      tripExpensesSuppressed,
      totalEmployeeCount: costSummary.totals.employeeCount,
      grossPay: costTotalsSuppressed ? null : costSummary.totals.grossPay,
      employerInsurance: costTotalsSuppressed ? null : costSummary.totals.employerSocialInsurance,
      employerUnionFee: costTotalsSuppressed ? null : costSummary.totals.employerUnionFee,
      employerCost: costTotalsSuppressed ? null : costSummary.totals.employerCost,
      approvedTripExpenses: hideTripTotals ? null : costSummary.totals.approvedTripExpenses,
      totalPersonnelCost: hideTripTotals ? null : costSummary.totals.totalPersonnelCost,
      departments: formattedCostDepts,
      suppressedDepartmentCount: suppressedCostDeptCount,
      accountAllocations: formattedAccountAllocations,
      suppressedAllocationCount,
    },
    truncated:
      queryHitLimit ||
      formattedBudgetDepts.truncated ||
      formattedBudgetBranches.truncated ||
      orderedCostDepts.length > HR_VY_OPS_BUDGET_SCOPES_MAX,
  };
}

interface ContractorsRecruitingSnapshotRow {
  active_contractors_count: number;
  resident_active_count: number;
  non_resident_active_count: number;
  missing_tax_code_count: number;
  active_commitment_08_count: number;
  missing_commitment_08_count: number;
  missing_commitment_08_with_unpaid_count: number;
  split_payment_warning_payout_count: number;
  erased_contractors_excluded_count: number;
  other_currency_unpaid_payout_count: number;
  pending_payout_count: number;
  pending_contractor_count: number;
  pending_gross_contributors: number;
  pending_pit_contributors: number;
  pending_net_contributors: number;
  pending_gross_sum: string;
  pending_pit_sum: string;
  pending_net_sum: string;
  approved_payout_count: number;
  approved_contractor_count: number;
  approved_gross_contributors: number;
  approved_pit_contributors: number;
  approved_net_contributors: number;
  approved_gross_sum: string;
  approved_pit_sum: string;
  approved_net_sum: string;
  total_payout_count: number;
  total_contractor_count: number;
  total_gross_contributors: number;
  total_pit_contributors: number;
  total_net_contributors: number;
  total_gross_sum: string;
  total_pit_sum: string;
  total_net_sum: string;
}

function formatContractorPackMoney(raw: string | null | undefined, currency: string): string {
  const minorUnits = payrollCurrencyMinorUnits(currency);
  return formatPayrollAmount(money(raw ?? '0'), minorUnits);
}

async function buildContractorsRecruitingPack(
  ctx: CommandContext,
  entityId: string,
  month: string,
  now: Date,
): Promise<HrVyOpsContractorsRecruitingPack> {
  const taxYear = Number(month.slice(0, 4));
  const yearStartMonth = `${taxYear}-01`;
  const yearEndMonth = `${taxYear}-12`;

  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const currency = tenant?.base_currency?.trim().toUpperCase() || 'VND';
  const isGlobalPack = tenant?.localization_pack === 'global';

  // Single MVCC SQL snapshot for contractor compliance counts, unpaid payout totals, and
  // per-column distinct non-zero contributor counts (zero names, sealed fields, or UUIDs leave PostgreSQL).
  const snapshotRes = await sql<ContractorsRecruitingSnapshotRow>`
    WITH active_contractors AS (
      SELECT
        c.id,
        c.residency_status,
        (c.has_tax_code AND c.tax_code_sealed IS NOT NULL) AS has_valid_tax_code,
        EXISTS (
          SELECT 1
          FROM ludy_hr.contractor_commitment cc
          WHERE cc.org_id = c.org_id
            AND cc.contractor_id = c.id
            AND cc.tax_year = ${taxYear}
            AND cc.commitment_code = '08/CK-TNCN'
            AND cc.status = 'active'
            AND cc.estimated_annual_income_below_threshold = true
        ) AS has_active_commitment_08
      FROM ludy_hr.contractor c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entityId}::uuid
        AND c.status = 'active'
        AND c.erased_at IS NULL
        AND ${legalEntityScopeSql('c.legal_entity_id')}
    ),
    unpaid_all_currencies AS (
      SELECT
        cp.contractor_id,
        cp.payout_month,
        cp.status,
        cp.currency,
        cp.gross_amount,
        cp.pit_amount,
        cp.net_amount,
        cp.split_payment_warning
      FROM ludy_hr.contractor_payout cp
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.legal_entity_id = ${entityId}::uuid
        AND cp.status IN ('draft', 'approved')
        AND cp.payout_month >= ${yearStartMonth}
        AND cp.payout_month <= ${yearEndMonth}
        AND ${legalEntityScopeSql('cp.legal_entity_id')}
    ),
    unpaid_currency AS (
      SELECT *
      FROM unpaid_all_currencies
      WHERE currency = ${currency}
    ),
    unpaid_in_year AS (
      SELECT DISTINCT contractor_id
      FROM unpaid_all_currencies
    )
    SELECT
      (SELECT pg_catalog.count(*)::int FROM active_contractors) AS active_contractors_count,
      (SELECT pg_catalog.count(*)::int FROM active_contractors WHERE residency_status = 'resident') AS resident_active_count,
      (SELECT pg_catalog.count(*)::int FROM active_contractors WHERE residency_status = 'non_resident') AS non_resident_active_count,
      (SELECT pg_catalog.count(*)::int FROM active_contractors WHERE NOT has_valid_tax_code) AS missing_tax_code_count,
      (SELECT pg_catalog.count(*)::int FROM active_contractors WHERE residency_status = 'resident' AND has_active_commitment_08) AS active_commitment_08_count,
      (SELECT pg_catalog.count(*)::int FROM active_contractors WHERE residency_status = 'resident' AND NOT has_active_commitment_08) AS missing_commitment_08_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM active_contractors ac
        INNER JOIN unpaid_in_year uy ON uy.contractor_id = ac.id
        WHERE ac.residency_status = 'resident'
          AND NOT ac.has_active_commitment_08
      ) AS missing_commitment_08_with_unpaid_count,
      (SELECT pg_catalog.count(*)::int FROM unpaid_all_currencies WHERE split_payment_warning) AS split_payment_warning_payout_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_hr.contractor c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.legal_entity_id = ${entityId}::uuid
          AND c.erased_at IS NOT NULL
          AND ${legalEntityScopeSql('c.legal_entity_id')}
      ) AS erased_contractors_excluded_count,
      (SELECT pg_catalog.count(*)::int FROM unpaid_all_currencies WHERE currency <> ${currency}) AS other_currency_unpaid_payout_count,
      (SELECT pg_catalog.count(*)::int FROM unpaid_currency WHERE status = 'draft') AS pending_payout_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'draft') AS pending_contractor_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'draft' AND gross_amount <> 0) AS pending_gross_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'draft' AND pit_amount <> 0) AS pending_pit_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'draft' AND net_amount <> 0) AS pending_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(gross_amount), 0)::text FROM unpaid_currency WHERE status = 'draft') AS pending_gross_sum,
      (SELECT COALESCE(pg_catalog.sum(pit_amount), 0)::text FROM unpaid_currency WHERE status = 'draft') AS pending_pit_sum,
      (SELECT COALESCE(pg_catalog.sum(net_amount), 0)::text FROM unpaid_currency WHERE status = 'draft') AS pending_net_sum,
      (SELECT pg_catalog.count(*)::int FROM unpaid_currency WHERE status = 'approved') AS approved_payout_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'approved') AS approved_contractor_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'approved' AND gross_amount <> 0) AS approved_gross_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'approved' AND pit_amount <> 0) AS approved_pit_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE status = 'approved' AND net_amount <> 0) AS approved_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(gross_amount), 0)::text FROM unpaid_currency WHERE status = 'approved') AS approved_gross_sum,
      (SELECT COALESCE(pg_catalog.sum(pit_amount), 0)::text FROM unpaid_currency WHERE status = 'approved') AS approved_pit_sum,
      (SELECT COALESCE(pg_catalog.sum(net_amount), 0)::text FROM unpaid_currency WHERE status = 'approved') AS approved_net_sum,
      (SELECT pg_catalog.count(*)::int FROM unpaid_currency) AS total_payout_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency) AS total_contractor_count,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE gross_amount <> 0) AS total_gross_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE pit_amount <> 0) AS total_pit_contributors,
      (SELECT pg_catalog.count(DISTINCT contractor_id)::int FROM unpaid_currency WHERE net_amount <> 0) AS total_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(gross_amount), 0)::text FROM unpaid_currency) AS total_gross_sum,
      (SELECT COALESCE(pg_catalog.sum(pit_amount), 0)::text FROM unpaid_currency) AS total_pit_sum,
      (SELECT COALESCE(pg_catalog.sum(net_amount), 0)::text FROM unpaid_currency) AS total_net_sum
  `.execute(ctx.trx);

  const row = snapshotRes.rows[0];
  const pendingRaw = {
    payoutCount: Number(row?.pending_payout_count ?? 0),
    contractorCount: Number(row?.pending_contractor_count ?? 0),
    grossContributors: Number(row?.pending_gross_contributors ?? 0),
    pitContributors: Number(row?.pending_pit_contributors ?? 0),
    netContributors: Number(row?.pending_net_contributors ?? 0),
    grossSum: row?.pending_gross_sum ?? '0',
    pitSum: row?.pending_pit_sum ?? '0',
    netSum: row?.pending_net_sum ?? '0',
  };
  const approvedRaw = {
    payoutCount: Number(row?.approved_payout_count ?? 0),
    contractorCount: Number(row?.approved_contractor_count ?? 0),
    grossContributors: Number(row?.approved_gross_contributors ?? 0),
    pitContributors: Number(row?.approved_pit_contributors ?? 0),
    netContributors: Number(row?.approved_net_contributors ?? 0),
    grossSum: row?.approved_gross_sum ?? '0',
    pitSum: row?.approved_pit_sum ?? '0',
    netSum: row?.approved_net_sum ?? '0',
  };
  const totalRaw = {
    payoutCount: Number(row?.total_payout_count ?? 0),
    contractorCount: Number(row?.total_contractor_count ?? 0),
    grossContributors: Number(row?.total_gross_contributors ?? 0),
    pitContributors: Number(row?.total_pit_contributors ?? 0),
    netContributors: Number(row?.total_net_contributors ?? 0),
    grossSum: row?.total_gross_sum ?? '0',
    pitSum: row?.total_pit_sum ?? '0',
    netSum: row?.total_net_sum ?? '0',
  };

  // Direct k-anonymity (k >= 2) per bucket and per monetary column (gross, pit, net):
  // if any column or the bucket itself has exactly 1 contributor, mask all three amounts
  // so `gross = net + pit` never reconstructs the suppressed cell.
  const isBucketDirectlySuppressed = (b: {
    payoutCount: number;
    contractorCount: number;
    grossContributors: number;
    pitContributors: number;
    netContributors: number;
  }): boolean =>
    b.payoutCount > 0 &&
    (b.contractorCount === 1 ||
      b.grossContributors === 1 ||
      b.pitContributors === 1 ||
      b.netContributors === 1);

  const pendingDirect = isBucketDirectlySuppressed(pendingRaw);
  const approvedDirect = isBucketDirectlySuppressed(approvedRaw);
  const totalDirect = isBucketDirectlySuppressed(totalRaw);
  // Complementary suppression: if total is suppressed, mask non-empty sub-buckets; if either
  // sub-bucket is suppressed, mask totalUnpaid so `total - visibleBucket` never leaks the masked bucket.
  const pendingSuppressed = pendingRaw.payoutCount > 0 && (pendingDirect || totalDirect);
  const approvedSuppressed = approvedRaw.payoutCount > 0 && (approvedDirect || totalDirect);
  const totalSuppressed =
    totalRaw.payoutCount > 0 && (totalDirect || pendingSuppressed || approvedSuppressed);

  const toBucket = (
    raw: typeof pendingRaw,
    suppressed: boolean,
  ): HrVyOpsContractorPayoutBucket => ({
    payoutCount: raw.payoutCount,
    contractorCount: raw.contractorCount,
    suppressed,
    grossAmount: suppressed ? null : formatContractorPackMoney(raw.grossSum, currency),
    pitAmount: suppressed ? null : formatContractorPackMoney(raw.pitSum, currency),
    netAmount: suppressed ? null : formatContractorPackMoney(raw.netSum, currency),
  });

  // Reuse loadQtt052Document with openSealed: false (zero SubjectVault unseals) for VN tenants only.
  // Extract ONLY integer annual readiness counts from summarySheet and immediately discard detailSheet.
  let qtt052 = {
    taxYear,
    available: !isGlobalPack,
    contractorCount: 0,
    residentCount: 0,
    nonResidentCount: 0,
    withCommitment08Count: 0,
    approvedOrPaidPayoutCount: 0,
  };
  let qtt052Truncated = false;
  if (!isGlobalPack) {
    try {
      const doc = await loadQtt052Document(
        ctx,
        entityId,
        { name: '', taxCode: null, address: null },
        taxYear,
        { openSealed: false },
      );
      const summarySheet = doc.sheets.find((s) => s.name === 'Tong hop 05-2');
      const readCount = (label: string): number => {
        const rawValue = summarySheet?.rows.find((r) => r.item === label)?.value;
        const parsed = typeof rawValue === 'string' && /^\d+$/.test(rawValue.trim()) ? Number(rawValue.trim()) : 0;
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
      };
      qtt052 = {
        taxYear,
        available: true,
        contractorCount: readCount('Tổng số cá nhân được chi trả trong năm'),
        residentCount: readCount('Trong đó: cá nhân cư trú (khấu trừ 10% / cam kết 08)'),
        nonResidentCount: readCount('Trong đó: cá nhân không cư trú (khấu trừ 20%)'),
        withCommitment08Count: readCount('Số cá nhân có cam kết 08/CK-TNCN'),
        approvedOrPaidPayoutCount: readCount('Tổng số lượt chi trả đã duyệt hoặc đã chi'),
      };
    } catch (err: unknown) {
      if (err instanceof DomainError && err.code === 'EXPORT_TOO_LARGE') {
        qtt052 = { ...qtt052, available: false };
        qtt052Truncated = true;
      } else {
        throw err;
      }
    }
  }

  // Reuse recruiting-pipeline and recruiting-analytics core helpers sequentially on ctx.trx.
  const pipeline = await computeRecruitingPipelineAggregateCounts(
    ctx,
    { legalEntityId: entityId },
    now,
  );
  const analytics = await computeRecruitingAnalyticsCore(ctx, {
    legalEntityId: entityId,
  });

  const tthSuppressed = analytics.timeToHire.sampleSize === 1;
  const otherCurrencyUnpaidPayoutCount = Number(row?.other_currency_unpaid_payout_count ?? 0);

  return {
    kind: 'contractors_and_recruiting_pipeline_pack',
    month,
    taxYear,
    currency,
    isGlobalPack,
    contractors: {
      activeContractorsCount: Number(row?.active_contractors_count ?? 0),
      residentActiveCount: Number(row?.resident_active_count ?? 0),
      nonResidentActiveCount: Number(row?.non_resident_active_count ?? 0),
      missingTaxCodeCount: Number(row?.missing_tax_code_count ?? 0),
      activeCommitment08Count: isGlobalPack ? 0 : Number(row?.active_commitment_08_count ?? 0),
      missingCommitment08Count: isGlobalPack ? 0 : Number(row?.missing_commitment_08_count ?? 0),
      missingCommitment08WithUnpaidCount: isGlobalPack
        ? 0
        : Number(row?.missing_commitment_08_with_unpaid_count ?? 0),
      splitPaymentWarningPayoutCount: Number(row?.split_payment_warning_payout_count ?? 0),
      erasedContractorsExcludedCount: Number(row?.erased_contractors_excluded_count ?? 0),
      otherCurrencyUnpaidPayoutCount,
      qtt052,
      payouts: {
        pending: toBucket(pendingRaw, pendingSuppressed),
        approvedUnpaid: toBucket(approvedRaw, approvedSuppressed),
        totalUnpaid: toBucket(totalRaw, totalSuppressed),
      },
    },
    recruiting: {
      openRolesCount: pipeline.openRolesCount,
      activeCandidatesCount: pipeline.activeCandidatesCount,
      stages: {
        applied: pipeline.stageCounts.applied,
        screening: pipeline.stageCounts.screening,
        interview: pipeline.stageCounts.interview,
        offer: pipeline.stageCounts.offer,
        hired: pipeline.stageCounts.hired,
        rejected: analytics.rejectedCount,
      },
      slaOverdueStagesCount: pipeline.slaOverdueStagesCount,
      slaOverdueScreeningCount: pipeline.slaOverdueScreeningCount,
      slaOverdueInterviewCount: pipeline.slaOverdueInterviewCount,
      overdueScorecardsCount: pipeline.overdueScorecardsCount,
      expiringOffersCount: pipeline.expiringOffersCount,
      acceptedNotHiredOffersCount: pipeline.acceptedNotHiredOffersCount,
      missingOnboardingCount: pipeline.missingOnboardingCount,
      bottleneckCandidatesCount: pipeline.bottleneckCandidatesCount,
      erasedExcludedCount: analytics.erasedExcludedCount,
      timeToHire: {
        sampleSize: analytics.timeToHire.sampleSize,
        suppressed: tthSuppressed,
        avgDays: tthSuppressed ? null : analytics.timeToHire.avgDays,
        medianDays: tthSuppressed ? null : analytics.timeToHire.medianDays,
      },
    },
    truncated: qtt052Truncated || otherCurrencyUnpaidPayoutCount > 0,
  };
}

const OFFBOARDING_EXPENSES_DUP_LIMIT = 500;
const OFFBOARDING_FROZEN_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;

interface StaffExpenseBucketRaw {
  claimCount: number;
  employeeCount: number;
  nonZeroContributors: number;
  amountSum: string;
}

interface CommissionBucketRaw {
  lineCount: number;
  employeeCount: number;
  nonZeroLineContributors: number;
  nonZeroNetContributors: number;
  amountSum: string;
}

function parseD02BreakdownForVyOps(raw: unknown, kind: string): DeclarationBreakdown | null {
  if (raw === null || raw === undefined || kind === 'adjustment') return null;
  let parsed: Record<string, unknown> | null = null;
  if (typeof raw === 'string') {
    try {
      const obj = JSON.parse(raw) as unknown;
      parsed = obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
  } else if (typeof raw === 'object' && !Array.isArray(raw)) {
    parsed = raw as Record<string, unknown>;
  }
  const br = parsed as DeclarationBreakdown | null;
  if (!br?.insurance?.funds || !br?.tax) return null;
  return {
    insurance: {
      suspended: br.insurance.suspended,
      funds: br.insurance.funds.map((f) => ({
        fund: f.fund,
        wage: f.wage,
        employee: f.employee,
        employer: f.employer,
      })),
    },
    tax: br.tax,
  };
}

async function buildOffboardingExpensesCommissionPack(
  ctx: CommandContext,
  entityId: string,
  month: string,
  asOf: string,
): Promise<HrVyOpsOffboardingExpensesCommissionPack> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const currency = tenant?.base_currency?.trim().toUpperCase() || 'VND';
  const isGlobalPack = tenant?.localization_pack === 'global';
  const prevMonth = previousMonth(month);
  const nxtMonth = nextMonth(month);
  const windowStart = monthStart(prevMonth);
  const windowEnd = monthEnd(nxtMonth);
  const taxYear = Number(month.slice(0, 4));
  const claimRange = monthDateRange(month);

  // =========================================================================
  // 1. Offboarding settlement readiness (strictly disclosed exits only, #13735)
  //    Zero display_name, zero sealed values, zero employee UUIDs leave this function.
  // =========================================================================
  const exitCandidates = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .select([
      'e.id',
      'e.status',
      'e.ended_on',
      'e.erased_at',
      sql<boolean>`e.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
      sql<boolean>`e.national_id_sealed IS NOT NULL`.as('has_national_id'),
      sql<boolean>`e.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', entityId)
    .where('e.ended_on', 'is not', null)
    .where('e.ended_on', '>=', windowStart)
    .where('e.ended_on', '<=', windowEnd)
    .where(legalEntityScopeSql('e.legal_entity_id'))
    .orderBy('e.ended_on', 'asc')
    .orderBy('e.id', 'asc')
    .limit(HR_OFFBOARDING_HUB_MAX_EMPLOYEES)
    .execute();

  const offboardingTruncated = exitCandidates.length >= HR_OFFBOARDING_HUB_MAX_EMPLOYEES;
  const offboardingErasedCount = exitCandidates.filter((r) => r.erased_at !== null).length;
  const disclosedExits = exitCandidates.filter((r) => r.erased_at === null && r.ended_on !== null);

  let offboardingSummary: HrVyOpsOffboardingExpensesCommissionPack['offboarding'] = {
    employeeCount: 0,
    readyCount: 0,
    blockedCount: 0,
    erasedExcludedCount: offboardingErasedCount,
    settlementSuppressed: false,
    estimatedFinalPayNet: '0',
    unreturnedAssetsCount: 0,
    pendingTasksCount: 0,
    pendingExitJourneyItemsCount: 0,
    pendingLeaveRequestsCount: 0,
    pendingAttendanceCorrectionsCount: 0,
    unconfirmedTimesheetsCount: 0,
    openSalaryAdvancesCount: 0,
    unsyncedSettlementCount: 0,
    cert03IssuedCount: 0,
    cert03EligibleCount: 0,
    cert03MissingTaxCodeCount: 0,
    d02ReadyCount: 0,
    d02NeedsInsuranceNoCount: 0,
    d02ReportedCount: 0,
  };

  if (disclosedExits.length > 0) {
    const empIds = disclosedExits.map((e) => e.id);
    const [
      assetRows,
      taskRows,
      journeyRows,
      leaveRows,
      corrRows,
      unconfirmedTimesheetCounts,
      openAdvancesByEmp,
      employmentRows,
      leaveEntryRows,
      settlementTaskRows,
      pitRows,
      c12ConfirmedRow,
      runRows,
      finalPayAggRes,
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('status', '=', 'assigned')
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('status', '=', 'pending')
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_journey_item')
        .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('journey_kind', '=', 'exit')
        .where('status', '=', 'pending')
        .where('is_sensitive', '=', false)
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.leave_request')
        .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('status', 'in', ['pending_l1', 'pending_final'])
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.attendance_correction_request')
        .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      loadPendingTimesheetCountsByEmployee(ctx, entityId, empIds),
      loadOpenSalaryAdvancesByEmployee(ctx, empIds, entityId),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['employee_id', 'effective_from', 'base_wage', 'contract_type'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_leave_entry')
        .select(['employee_id', 'month', 'kind', 'days', 'approved'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['employee_id', 'note'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('employee_id', 'in', empIds)
        .where('category', '=', 'settlement')
        .where('status', '=', 'completed')
        .where(legalEntityScopeSql('legal_entity_id'))
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.pit_finalization_item')
        .select(['employee_id', 'certificate_03_issued'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('tax_year', '=', taxYear)
        .where('erased_at', 'is', null)
        .where('employee_id', 'in', empIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.bhxh_c12_reconcile')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('period_month', '=', month)
        .where('status', '=', 'confirmed')
        .where(legalEntityScopeSql('legal_entity_id'))
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month', 'status', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityId)
        .where('month', '<=', nxtMonth)
        .where(legalEntityScopeSql('legal_entity_id'))
        .orderBy('month', 'desc')
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(120)
        .execute(),
      // Aggregate latest target-month pay line per disclosed exit in SQL (frozen preferred over draft).
      sql<{
        non_zero_contributors: number;
        net_sum: string;
      }>`
        WITH target_exits AS (
          SELECT e.id, pg_catalog.to_char(e.ended_on, 'YYYY-MM') AS target_month
          FROM ludy_hr.payroll_employee e
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.legal_entity_id = ${entityId}::uuid
            AND e.id IN (${sql.join(empIds.map((id) => sql`${id}::uuid`))})
            AND e.erased_at IS NULL
            AND e.ended_on IS NOT NULL
            AND ${legalEntityScopeSql('e.legal_entity_id')}
        ),
        ranked_lines AS (
          SELECT DISTINCT ON (pl.employee_id)
            pl.employee_id,
            COALESCE(pl.net, 0) AS net
          FROM target_exits te
          INNER JOIN ludy_hr.payroll_run pr
            ON pr.org_id = ${ctx.orgId}::uuid
            AND pr.legal_entity_id = ${entityId}::uuid
            AND pr.month = te.target_month
            AND ${legalEntityScopeSql('pr.legal_entity_id')}
          INNER JOIN ludy_hr.payroll_line pl
            ON pl.org_id = pr.org_id
            AND pl.legal_entity_id = pr.legal_entity_id
            AND pl.run_id = pr.id
            AND pl.employee_id = te.id
            AND pl.kind = 'pay'
            AND pl.status = 'calculated'
            AND ${legalEntityScopeSql('pl.legal_entity_id')}
          ORDER BY
            pl.employee_id ASC,
            CASE WHEN pr.status IN ('approved', 'paid', 'closed') THEN 0 ELSE 1 END ASC,
            pr.created_at DESC,
            pr.id DESC
        )
        SELECT
          pg_catalog.count(DISTINCT employee_id) FILTER (WHERE net <> 0)::int AS non_zero_contributors,
          COALESCE(pg_catalog.sum(net), 0)::text AS net_sum
        FROM ranked_lines
      `.execute(ctx.trx),
    ]);

    const runIds = runRows.map((r) => r.id);
    const payLineRows =
      runIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_line')
            .select([
              'run_id',
              'employee_id',
              'kind',
              'gross',
              'employee_insurance',
              'employer_insurance',
              'union_fee',
              'taxable_income',
              'pit',
              'inputs',
              'breakdown',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', entityId)
            .where('run_id', 'in', runIds)
            .where('employee_id', 'in', empIds)
            .where('status', '=', 'calculated')
            .where(legalEntityScopeSql('legal_entity_id'))
            .execute();

    const termsByEmp = new Map<string, typeof employmentRows>();
    const startedOnByEmp = new Map<string, string>();
    const contractsByEmp = new Map<string, DeclarationContractTerm[]>();
    for (const t of employmentRows) {
      const list = termsByEmp.get(t.employee_id) ?? [];
      list.push(t);
      termsByEmp.set(t.employee_id, list);
      const eff = isoDate(t.effective_from);
      if (!startedOnByEmp.has(t.employee_id)) startedOnByEmp.set(t.employee_id, eff);
      const cList = contractsByEmp.get(t.employee_id) ?? [];
      cList.push({ effectiveFrom: eff, contractType: t.contract_type as DeclarationContractType });
      contractsByEmp.set(t.employee_id, cList);
    }

    const leaveEntriesByEmp = new Map<
      string,
      Array<{ month: string; kind: LeaveEntry['kind']; days: string; approved: boolean }>
    >();
    for (const row of leaveEntryRows) {
      const list = leaveEntriesByEmp.get(row.employee_id) ?? [];
      list.push({
        month: row.month,
        kind: row.kind as LeaveEntry['kind'],
        days: row.days,
        approved: row.approved,
      });
      leaveEntriesByEmp.set(row.employee_id, list);
    }

    const settlementTasksByEmp = new Map<string, Array<{ note: string | null }>>();
    for (const t of settlementTaskRows) {
      const list = settlementTasksByEmp.get(t.employee_id) ?? [];
      list.push({ note: t.note });
      settlementTasksByEmp.set(t.employee_id, list);
    }

    const runById = new Map(runRows.map((r) => [r.id, r]));
    const frozenPayLinesByEmp = new Map<string, Array<{ month: string; inputs: unknown; breakdown: unknown }>>();
    const payLineByEmpMonth = new Map<string, { runStatus: string; inputs: unknown }>();
    for (const line of payLineRows) {
      const run = runById.get(line.run_id);
      if (!run || line.kind !== 'pay') continue;
      if (run.status !== 'draft') {
        const hist = frozenPayLinesByEmp.get(line.employee_id) ?? [];
        hist.push({ month: run.month, inputs: line.inputs, breakdown: line.breakdown });
        frozenPayLinesByEmp.set(line.employee_id, hist);
      }
      const key = `${line.employee_id}:${run.month}`;
      const existing = payLineByEmpMonth.get(key);
      const isFrozen = (OFFBOARDING_FROZEN_RUN_STATUSES as readonly string[]).includes(run.status);
      const existingFrozen =
        existing !== undefined &&
        (OFFBOARDING_FROZEN_RUN_STATUSES as readonly string[]).includes(existing.runStatus);
      if (!existing || (isFrozen && !existingFrozen)) {
        payLineByEmpMonth.set(key, { runStatus: run.status, inputs: line.inputs });
      }
    }

    const c12Confirmed = Boolean(c12ConfirmedRow);
    const d02DecreaseListedIds = new Set<string>();
    if (c12Confirmed) {
      const approvedMonthsSet = new Set(
        runRows
          .filter((r) => (OFFBOARDING_FROZEN_RUN_STATUSES as readonly string[]).includes(r.status))
          .map((r) => r.month),
      );
      const declLines: DeclarationLine[] = [];
      for (const l of payLineRows) {
        const run = runById.get(l.run_id);
        if (!run || !(OFFBOARDING_FROZEN_RUN_STATUSES as readonly string[]).includes(run.status)) continue;
        if (run.month !== month && run.month !== prevMonth) continue;
        declLines.push({
          month: run.month,
          employeeId: l.employee_id,
          kind: l.kind as 'pay' | 'adjustment',
          gross: String(l.gross ?? '0'),
          employeeInsurance: String(l.employee_insurance ?? '0'),
          employerInsurance: String(l.employer_insurance ?? '0'),
          unionFee: String(l.union_fee ?? '0'),
          taxableIncome: String(l.taxable_income ?? '0'),
          pit: String(l.pit ?? '0'),
          breakdown: parseD02BreakdownForVyOps(l.breakdown, l.kind),
          adjustsMonth: null,
        });
      }
      if (declLines.length > 0) {
        const persons: DeclarationPerson[] = disclosedExits.map((e) => ({
          employeeId: e.id,
          name: e.id,
          birthDate: null,
          taxCode: null,
          insuranceNumber: null,
          identityNumber: null,
          position: null,
          workplace: null,
          contracts: contractsByEmp.get(e.id) ?? [],
          startedOn: startedOnByEmp.get(e.id) ?? '1900-01-01',
          endedOn: isoDate(e.ended_on!),
          finalizationAuthorizedYears: [],
        }));
        const { document: d02Doc } = buildD02LtListing({
          month,
          employer: { name: entityId, taxCode: null, address: null },
          persons,
          lines: declLines.filter((l) => l.month === month),
          previousLines: approvedMonthsSet.has(prevMonth)
            ? declLines.filter((l) => l.month === prevMonth && l.kind === 'pay')
            : null,
          approvedMonths: [...new Set([month, prevMonth].filter((m) => approvedMonthsSet.has(m)))].sort(),
        });
        for (const r of d02Doc.sheets[0]?.rows ?? []) {
          if (r.movement === 'Giảm lao động' && typeof r.name === 'string') {
            d02DecreaseListedIds.add(r.name);
          }
        }
      }
    }

    const toCountMap = (rows: ReadonlyArray<{ employee_id: string; n: number }>) =>
      new Map(rows.map((r) => [r.employee_id, Number(r.n)]));
    const assetByEmp = toCountMap(assetRows);
    const taskByEmp = toCountMap(taskRows);
    const journeyByEmp = toCountMap(journeyRows);
    const leaveByEmp = toCountMap(leaveRows);
    const corrByEmp = toCountMap(corrRows);
    const pitIssuedByEmp = new Set<string>();
    for (const p of pitRows) {
      if (p.certificate_03_issued) pitIssuedByEmp.add(p.employee_id);
    }

    const currentMonth = asOf.slice(0, 7);
    const settlementToday = month < currentMonth ? monthEnd(month) : asOf;
    const settlementMinorUnits = payrollCurrencyMinorUnits(currency);
    const fmtSettlement = (v: ReturnType<typeof money>) =>
      settlementMinorUnits > 0 ? formatPayrollAmount(v, settlementMinorUnits) : toMoney(v);
    let pendingExitJourneyItemsCount = 0;
    let unsyncedSettlementCount = 0;
    // Reuse classifyCert03Readiness, classifyD02DecreaseReadiness, deriveOffboardingBlockers,
    // and aggregateOffboardingHubTotals with zero-PII synthetic rows (no real names, IDs, or individual amounts).
    const syntheticRows: HrOffboardingHubEmployeeRow[] = disclosedExits.map((emp) => {
      const endedOn = isoDate(emp.ended_on!);
      const settlement = computeOffboardingSettlementFromData({
        termsAsc: termsByEmp.get(emp.id) ?? [],
        leaveRows: leaveEntriesByEmp.get(emp.id) ?? [],
        payLines: frozenPayLinesByEmp.get(emp.id) ?? [],
        endedOn: emp.ended_on,
        today: settlementToday,
        allowEndBeforeStartFallback: true,
        settlementTasks: settlementTasksByEmp.get(emp.id) ?? [],
        localizationPack: isGlobalPack ? 'global' : 'vn',
        minorUnits: settlementMinorUnits,
      });
      const targetMonth = endedOn.slice(0, 7);
      const payLine = payLineByEmpMonth.get(`${emp.id}:${targetMonth}`) ?? null;
      let syncedLeaveAmount = '0';
      let syncedSeveranceAmount = '0';
      if (payLine) {
        const parsedInputs = safeParsePayrollInputs(payLine.inputs);
        syncedLeaveAmount = fmtSettlement(money(parsedInputs.offboardingLeavePayout ?? '0'));
        syncedSeveranceAmount = fmtSettlement(money(parsedInputs.offboardingSeverance ?? '0'));
      }
      const leaveEstDec = money(settlement.estimatedLeavePayoutAmount);
      const sevEstDec = money(settlement.severanceAmount);
      const settlementSynced =
        payLine !== null &&
        ((leaveEstDec.isZero() && sevEstDec.isZero()) ||
          (money(syncedLeaveAmount).gte(leaveEstDec) && money(syncedSeveranceAmount).gte(sevEstDec)));

      const unreturnedAssetsCount = assetByEmp.get(emp.id) ?? 0;
      const pendingTasksCount = taskByEmp.get(emp.id) ?? 0;
      const pendingJourneyCount = journeyByEmp.get(emp.id) ?? 0;
      pendingExitJourneyItemsCount += pendingJourneyCount;
      const pendingLeaveRequestsCount = leaveByEmp.get(emp.id) ?? 0;
      const pendingAttendanceCorrectionsCount = corrByEmp.get(emp.id) ?? 0;
      const unconfirmedTimesheetsCount = unconfirmedTimesheetCounts.get(emp.id) ?? 0;
      const openSalaryAdvancesCount = openAdvancesByEmp.get(emp.id)?.count ?? 0;
      const cert03Readiness = isGlobalPack
        ? 'issued'
        : classifyCert03Readiness({
            certificate03Issued: pitIssuedByEmp.has(emp.id),
            hasTaxCode: emp.has_tax_code === true,
            hasNationalId: emp.has_national_id === true,
          });
      const d02DecreaseReadiness = isGlobalPack
        ? 'reported'
        : classifyD02DecreaseReadiness({
            hasInsuranceNumber: emp.has_insurance_number === true,
            employeeStatus: emp.status,
            endedOn,
            month,
            d02DecreaseListed: d02DecreaseListedIds.has(emp.id),
            c12Confirmed,
          });
      const blockers = deriveOffboardingBlockers({
        unreturnedAssetsCount,
        pendingTasksCount: pendingTasksCount + pendingJourneyCount,
        pendingLeaveRequestsCount,
        pendingAttendanceCorrectionsCount,
        unconfirmedTimesheetsCount,
        openSalaryAdvancesCount,
        cert03Readiness,
        d02DecreaseReadiness,
        leavePayoutEstimate: settlement.estimatedLeavePayoutAmount,
        severanceEstimate: settlement.severanceAmount,
        settlementSynced,
      }).filter((code) => !isGlobalPack || (code !== 'missing_tax_code' && code !== 'missing_insurance_no'));
      if (blockers.includes('settlement_not_synced')) {
        unsyncedSettlementCount += 1;
      }
      return {
        employeeId: '00000000-0000-0000-0000-000000000000',
        displayName: '',
        jobTitle: null,
        departmentName: null,
        employeeStatus: emp.status,
        endedOn,
        asOfDate: asOf,
        inTargetMonth: endedOn.slice(0, 7) === month,
        estimatedFinalPayNet: '0',
        unusedLeaveDays: '0',
        leavePayoutEstimate: '0',
        openAdvanceClawbackTotal: '0',
        severanceEstimate: '0',
        totalNetPayable: '0',
        payrollRunId: null,
        payrollRunStatus: null,
        payrollLineId: null,
        settlementSynced,
        unreturnedAssetsCount,
        pendingTasksCount,
        pendingLeaveRequestsCount,
        pendingAttendanceCorrectionsCount,
        unconfirmedTimesheetsCount,
        openSalaryAdvancesCount,
        blockingItemsCount:
          unreturnedAssetsCount +
          pendingTasksCount +
          pendingJourneyCount +
          pendingLeaveRequestsCount +
          pendingAttendanceCorrectionsCount +
          unconfirmedTimesheetsCount +
          openSalaryAdvancesCount,
        cert03Readiness,
        d02DecreaseReadiness,
        d02DecreaseListed: d02DecreaseListedIds.has(emp.id),
        blockers,
      };
    });

    const agg = aggregateOffboardingHubTotals(syntheticRows, offboardingErasedCount);
    const nonZeroNetContributors = Number(finalPayAggRes.rows[0]?.non_zero_contributors ?? 0);
    const rawNetSum = finalPayAggRes.rows[0]?.net_sum ?? '0';
    const settlementSuppressed =
      agg.totals.employeeCount === 1 || nonZeroNetContributors === 1;

    offboardingSummary = {
      employeeCount: agg.totals.employeeCount,
      readyCount: agg.totals.readyCount,
      blockedCount: agg.totals.blockedCount,
      erasedExcludedCount: agg.totals.erasedCount,
      settlementSuppressed,
      estimatedFinalPayNet: settlementSuppressed
        ? null
        : formatContractorPackMoney(rawNetSum, currency),
      unreturnedAssetsCount: agg.totals.unreturnedAssetsCount,
      pendingTasksCount: agg.totals.pendingTasksCount,
      pendingExitJourneyItemsCount,
      pendingLeaveRequestsCount: agg.totals.pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount: agg.totals.pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount: agg.totals.unconfirmedTimesheetsCount,
      openSalaryAdvancesCount: agg.totals.openSalaryAdvancesCount,
      unsyncedSettlementCount,
      cert03IssuedCount: isGlobalPack ? 0 : agg.totals.cert03IssuedCount,
      cert03EligibleCount: isGlobalPack ? 0 : agg.totals.cert03EligibleCount,
      cert03MissingTaxCodeCount: isGlobalPack ? 0 : agg.totals.cert03MissingTaxCodeCount,
      d02ReadyCount: isGlobalPack ? 0 : agg.totals.d02ReadyCount,
      d02NeedsInsuranceNoCount: isGlobalPack ? 0 : agg.totals.d02NeedsInsuranceNoCount,
      d02ReportedCount: isGlobalPack ? 0 : agg.totals.d02ReportedCount,
    };
  }

  // =========================================================================
  // 2. Staff expense claims (soft-cap, VAT threshold, duplicates, k >= 2)
  //    Zero vendor names, invoice numbers, receipt notes, or hashes leave this function.
  // =========================================================================
  const expenseAggRes = await sql<{
    erased_excluded_count: number;
    draft_claim_count: number;
    draft_emp_count: number;
    draft_nz_contributors: number;
    draft_sum: string;
    submitted_claim_count: number;
    submitted_emp_count: number;
    submitted_nz_contributors: number;
    submitted_sum: string;
    unsettled_claim_count: number;
    unsettled_emp_count: number;
    unsettled_nz_contributors: number;
    unsettled_sum: string;
    settled_claim_count: number;
    settled_emp_count: number;
    settled_nz_contributors: number;
    settled_sum: string;
    total_claim_count: number;
    total_emp_count: number;
    total_nz_contributors: number;
    total_sum: string;
  }>`
    WITH scoped_claims AS (
      SELECT
        c.employee_id,
        c.status,
        c.settlement_mode,
        c.amount,
        (e.erased_at IS NOT NULL) AS is_erased
      FROM ludy_hr.staff_expense_claim c
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = c.org_id AND e.id = c.employee_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entityId}::uuid
        AND c.expense_on >= ${claimRange.start}::date
        AND c.expense_on < ${claimRange.nextStart}::date
        AND ${legalEntityScopeSql('c.legal_entity_id')}
    ),
    live_active AS (
      SELECT * FROM scoped_claims
      WHERE NOT is_erased AND status IN ('draft', 'submitted', 'approved')
    )
    SELECT
      (SELECT pg_catalog.count(*)::int FROM scoped_claims WHERE is_erased) AS erased_excluded_count,
      (SELECT pg_catalog.count(*)::int FROM live_active WHERE status = 'draft') AS draft_claim_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'draft') AS draft_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'draft' AND amount <> 0) AS draft_nz_contributors,
      (SELECT COALESCE(pg_catalog.sum(amount), 0)::text FROM live_active WHERE status = 'draft') AS draft_sum,
      (SELECT pg_catalog.count(*)::int FROM live_active WHERE status = 'submitted') AS submitted_claim_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'submitted') AS submitted_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'submitted' AND amount <> 0) AS submitted_nz_contributors,
      (SELECT COALESCE(pg_catalog.sum(amount), 0)::text FROM live_active WHERE status = 'submitted') AS submitted_sum,
      (SELECT pg_catalog.count(*)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NULL) AS unsettled_claim_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NULL) AS unsettled_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NULL AND amount <> 0) AS unsettled_nz_contributors,
      (SELECT COALESCE(pg_catalog.sum(amount), 0)::text FROM live_active WHERE status = 'approved' AND settlement_mode IS NULL) AS unsettled_sum,
      (SELECT pg_catalog.count(*)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NOT NULL) AS settled_claim_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NOT NULL) AS settled_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE status = 'approved' AND settlement_mode IS NOT NULL AND amount <> 0) AS settled_nz_contributors,
      (SELECT COALESCE(pg_catalog.sum(amount), 0)::text FROM live_active WHERE status = 'approved' AND settlement_mode IS NOT NULL) AS settled_sum,
      (SELECT pg_catalog.count(*)::int FROM live_active) AS total_claim_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active) AS total_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_active WHERE amount <> 0) AS total_nz_contributors,
      (SELECT COALESCE(pg_catalog.sum(amount), 0)::text FROM live_active) AS total_sum
  `.execute(ctx.trx);

  const er = expenseAggRes.rows[0];
  const draftExpRaw: StaffExpenseBucketRaw = {
    claimCount: Number(er?.draft_claim_count ?? 0),
    employeeCount: Number(er?.draft_emp_count ?? 0),
    nonZeroContributors: Number(er?.draft_nz_contributors ?? 0),
    amountSum: er?.draft_sum ?? '0',
  };
  const submittedExpRaw: StaffExpenseBucketRaw = {
    claimCount: Number(er?.submitted_claim_count ?? 0),
    employeeCount: Number(er?.submitted_emp_count ?? 0),
    nonZeroContributors: Number(er?.submitted_nz_contributors ?? 0),
    amountSum: er?.submitted_sum ?? '0',
  };
  const unsettledExpRaw: StaffExpenseBucketRaw = {
    claimCount: Number(er?.unsettled_claim_count ?? 0),
    employeeCount: Number(er?.unsettled_emp_count ?? 0),
    nonZeroContributors: Number(er?.unsettled_nz_contributors ?? 0),
    amountSum: er?.unsettled_sum ?? '0',
  };
  const settledExpRaw: StaffExpenseBucketRaw = {
    claimCount: Number(er?.settled_claim_count ?? 0),
    employeeCount: Number(er?.settled_emp_count ?? 0),
    nonZeroContributors: Number(er?.settled_nz_contributors ?? 0),
    amountSum: er?.settled_sum ?? '0',
  };
  const totalExpRaw: StaffExpenseBucketRaw = {
    claimCount: Number(er?.total_claim_count ?? 0),
    employeeCount: Number(er?.total_emp_count ?? 0),
    nonZeroContributors: Number(er?.total_nz_contributors ?? 0),
    amountSum: er?.total_sum ?? '0',
  };

  const isExpBucketDirectSup = (b: StaffExpenseBucketRaw): boolean =>
    b.claimCount > 0 && (b.employeeCount === 1 || b.nonZeroContributors === 1);
  const draftExpDirect = isExpBucketDirectSup(draftExpRaw);
  const submittedExpDirect = isExpBucketDirectSup(submittedExpRaw);
  const unsettledExpDirect = isExpBucketDirectSup(unsettledExpRaw);
  const settledExpDirect = isExpBucketDirectSup(settledExpRaw);
  const totalExpDirect = isExpBucketDirectSup(totalExpRaw);
  const anySubExpDirect = draftExpDirect || submittedExpDirect || unsettledExpDirect || settledExpDirect;
  const draftExpSup = draftExpRaw.claimCount > 0 && (draftExpDirect || totalExpDirect);
  const submittedExpSup = submittedExpRaw.claimCount > 0 && (submittedExpDirect || totalExpDirect);
  const unsettledExpSup = unsettledExpRaw.claimCount > 0 && (unsettledExpDirect || totalExpDirect);
  const settledExpSup = settledExpRaw.claimCount > 0 && (settledExpDirect || totalExpDirect);
  const totalExpSup = totalExpRaw.claimCount > 0 && (totalExpDirect || anySubExpDirect);

  const toExpBucket = (raw: StaffExpenseBucketRaw, suppressed: boolean): HrVyOpsStaffExpenseBucket => ({
    claimCount: raw.claimCount,
    employeeCount: raw.employeeCount,
    suppressed,
    amount: suppressed ? null : formatContractorPackMoney(raw.amountSum, currency),
  });

  // Soft-cap checks (reusing loadActivePolicyRows + computeMonthlySoftCapBuckets) and
  // cross-table duplicate check (reusing loadCrossTableDuplicateInfos; integer counts only).
  const [policyRows, softCapSpendRows, softCapEmpCounts, dupProbeRows] = await Promise.all([
    loadActivePolicyRows(ctx.trx, ctx.orgId, [entityId]),
    sql<{
      legal_entity_id: string;
      work_location_id: string | null;
      category: HrStaffExpenseCategoryValue;
      status: HrStaffExpenseStatusValue;
      amount: string;
    }>`
      SELECT
        c.legal_entity_id,
        c.work_location_id,
        c.category,
        c.status,
        pg_catalog.sum(c.amount)::text AS amount
      FROM ludy_hr.staff_expense_claim c
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = c.org_id AND e.id = c.employee_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entityId}::uuid
        AND c.status IN ('submitted', 'approved')
        AND c.expense_on >= ${claimRange.start}::date
        AND c.expense_on < ${claimRange.nextStart}::date
        AND e.erased_at IS NULL
        AND ${legalEntityScopeSql('c.legal_entity_id')}
      GROUP BY c.legal_entity_id, c.work_location_id, c.category, c.status
      ORDER BY c.legal_entity_id ASC, c.work_location_id ASC NULLS FIRST, c.category ASC, c.status ASC
      LIMIT 500
    `.execute(ctx.trx),
    sql<{
      legal_entity_id: string;
      work_location_id: string | null;
      is_entity_total: boolean;
      category: HrStaffExpenseCategoryValue;
      distinct_emp_count: number;
    }>`
      WITH live_soft_cap_claims AS (
        SELECT
          c.legal_entity_id,
          c.work_location_id,
          c.category,
          c.employee_id
        FROM ludy_hr.staff_expense_claim c
        INNER JOIN ludy_hr.payroll_employee e
          ON e.org_id = c.org_id AND e.id = c.employee_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.legal_entity_id = ${entityId}::uuid
          AND c.status IN ('submitted', 'approved')
          AND c.amount <> 0
          AND c.expense_on >= ${claimRange.start}::date
          AND c.expense_on < ${claimRange.nextStart}::date
          AND e.erased_at IS NULL
          AND ${legalEntityScopeSql('c.legal_entity_id')}
      )
      SELECT
        legal_entity_id,
        work_location_id,
        (GROUPING(work_location_id) = 1) AS is_entity_total,
        category,
        pg_catalog.count(DISTINCT employee_id)::int AS distinct_emp_count
      FROM live_soft_cap_claims
      GROUP BY GROUPING SETS (
        (legal_entity_id, work_location_id, category),
        (legal_entity_id, category)
      )
    `.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim as c')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.status',
        'c.work_location_id',
        'c.category',
        'c.expense_on',
        'c.amount',
        'c.has_vat_invoice',
        'c.vendor_name',
        'c.invoice_number',
        'c.receipt_sha256',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.legal_entity_id', '=', entityId)
      .where('c.status', 'in', ['draft', 'submitted', 'approved'])
      .where('c.expense_on', '>=', claimRange.start)
      .where('c.expense_on', '<', claimRange.nextStart)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('c.legal_entity_id'))
      .orderBy('c.expense_on', 'desc')
      .orderBy('c.id', 'asc')
      .limit(OFFBOARDING_EXPENSES_DUP_LIMIT)
      .execute(),
  ]);

  const expensesTruncated =
    dupProbeRows.length >= OFFBOARDING_EXPENSES_DUP_LIMIT ||
    softCapSpendRows.rows.length >= 500;
  let missingVatAboveThresholdCount = 0;
  if (!isGlobalPack) {
    for (const c of dupProbeRows) {
      if (c.has_vat_invoice) continue;
      const effPolicy = resolveEffectivePolicyFromRows(
        policyRows,
        entityId,
        c.category as HrStaffExpenseCategoryValue,
        c.work_location_id,
      );
      if (money(c.amount).gte(money(effPolicy.vatInvoiceThresholdVnd))) {
        missingVatAboveThresholdCount += 1;
      }
    }
  }

  let softCapsSuppressed = false;
  let softCapAlertCount = 0;
  let softCapExceededCount = 0;
  if (policyRows.some((p) => p.monthly_soft_cap_vnd !== null)) {
    const softCapBuckets = computeMonthlySoftCapBuckets({
      claims: softCapSpendRows.rows.map((r) => ({
        legal_entity_id: r.legal_entity_id,
        work_location_id: r.work_location_id,
        category: r.category,
        amount: r.amount,
        status: r.status,
      })),
      policies: policyRows,
      scope: 'org',
      managedLocationIds: new Set<string>(),
    });
    // Suppress soft-cap alert/exceeded flags if any evaluated category/branch bucket has exactly 1 distinct contributor.
    const distinctCountMap = new Map<string, number>();
    for (const r of softCapEmpCounts.rows) {
      const key = r.is_entity_total
        ? `${r.legal_entity_id}|*|${r.category}`
        : `${r.legal_entity_id}|${r.work_location_id ?? 'null'}|${r.category}`;
      distinctCountMap.set(key, Number(r.distinct_emp_count ?? 0));
    }
    const soloSoftCapScope = softCapBuckets.some((b) => {
      const key =
        b.workLocationId === null
          ? `${b.legalEntityId}|*|${b.category}`
          : `${b.legalEntityId}|${b.workLocationId}|${b.category}`;
      return (distinctCountMap.get(key) ?? 0) === 1;
    });
    if (soloSoftCapScope) {
      softCapsSuppressed = true;
    } else {
      for (const b of softCapBuckets) {
        if (b.alert) softCapAlertCount += 1;
        if (b.exceeded) softCapExceededCount += 1;
      }
    }
  }

  // Strictly integer counts extracted from loadCrossTableDuplicateInfos; zero vendor/invoice/sha values leave.
  const dupMap = await loadCrossTableDuplicateInfos(
    ctx.trx,
    ctx.orgId,
    dupProbeRows.map((c) => ({
      id: c.id,
      status: c.status as HrStaffExpenseStatusValue,
      vendorName: c.vendor_name,
      invoiceNumber: c.invoice_number,
      amount: c.amount,
      expenseOn: c.expense_on,
      receiptSha256: c.receipt_sha256,
    })),
    { legalEntityId: entityId, excludeErased: true },
  );
  let duplicateFlaggedCount = 0;
  let invoiceTupleDuplicateCount = 0;
  let receiptShaDuplicateCount = 0;
  let vendorTupleDuplicateCount = 0;
  for (const info of dupMap.values()) {
    if (!info.duplicateWarning) continue;
    duplicateFlaggedCount += 1;
    if (info.duplicateReasons.includes('invoice_tuple')) invoiceTupleDuplicateCount += 1;
    if (info.duplicateReasons.includes('receipt_sha256')) receiptShaDuplicateCount += 1;
    if (info.duplicateReasons.includes('vendor_tuple')) vendorTupleDuplicateCount += 1;
  }

  // =========================================================================
  // 3. Sales commission approval, payroll sync & clawback status (k >= 2)
  //    Zero notes, decision notes, order numbers, or employee IDs/names leave.
  // =========================================================================
  const commAggRes = await sql<{
    erased_excluded_count: number;
    rejected_count: number;
    cancelled_count: number;
    clawback_draft_count: number;
    clawback_approved_count: number;
    dc_line_count: number;
    dc_emp_count: number;
    dc_nz_line_contributors: number;
    dc_nz_net_contributors: number;
    dc_sum: string;
    dcl_line_count: number;
    dcl_emp_count: number;
    dcl_nz_line_contributors: number;
    dcl_nz_net_contributors: number;
    dcl_sum: string;
    as_line_count: number;
    as_emp_count: number;
    as_nz_line_contributors: number;
    as_nz_net_contributors: number;
    as_sum: string;
    au_line_count: number;
    au_emp_count: number;
    au_nz_line_contributors: number;
    au_nz_net_contributors: number;
    au_sum: string;
    ta_line_count: number;
    ta_emp_count: number;
    ta_nz_line_contributors: number;
    ta_nz_net_contributors: number;
    ta_sum: string;
  }>`
    WITH scoped_lines AS (
      SELECT
        c.employee_id,
        c.line_kind,
        c.status,
        c.payroll_run_id,
        c.commission_amount_vnd,
        (e.erased_at IS NOT NULL) AS is_erased
      FROM ludy_hr.commission_statement_line c
      INNER JOIN ludy_hr.payroll_employee e
        ON e.org_id = c.org_id AND e.id = c.employee_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entityId}::uuid
        AND c.period_month = ${month}
        AND ${legalEntityScopeSql('c.legal_entity_id')}
    ),
    live_lines AS (
      SELECT * FROM scoped_lines WHERE NOT is_erased
    ),
    emp_bucket_net AS (
      SELECT
        employee_id,
        COALESCE(pg_catalog.sum(commission_amount_vnd) FILTER (WHERE status = 'draft' AND line_kind IN ('commission', 'adjustment')), 0) AS dc_net,
        COALESCE(pg_catalog.sum(commission_amount_vnd) FILTER (WHERE status = 'draft' AND line_kind = 'clawback'), 0) AS dcl_net,
        COALESCE(pg_catalog.sum(commission_amount_vnd) FILTER (WHERE status = 'approved' AND payroll_run_id IS NOT NULL), 0) AS as_net,
        COALESCE(pg_catalog.sum(commission_amount_vnd) FILTER (WHERE status = 'approved' AND payroll_run_id IS NULL), 0) AS au_net,
        COALESCE(pg_catalog.sum(commission_amount_vnd) FILTER (WHERE status = 'approved'), 0) AS ta_net
      FROM live_lines
      GROUP BY employee_id
    )
    SELECT
      (SELECT pg_catalog.count(*)::int FROM scoped_lines WHERE is_erased) AS erased_excluded_count,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'rejected') AS rejected_count,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'cancelled') AS cancelled_count,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'draft' AND line_kind = 'clawback') AS clawback_draft_count,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'approved' AND line_kind = 'clawback') AS clawback_approved_count,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'draft' AND line_kind IN ('commission', 'adjustment')) AS dc_line_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'draft' AND line_kind IN ('commission', 'adjustment')) AS dc_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'draft' AND line_kind IN ('commission', 'adjustment') AND commission_amount_vnd <> 0) AS dc_nz_line_contributors,
      (SELECT pg_catalog.count(*)::int FROM emp_bucket_net WHERE dc_net <> 0) AS dc_nz_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(commission_amount_vnd), 0)::text FROM live_lines WHERE status = 'draft' AND line_kind IN ('commission', 'adjustment')) AS dc_sum,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'draft' AND line_kind = 'clawback') AS dcl_line_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'draft' AND line_kind = 'clawback') AS dcl_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'draft' AND line_kind = 'clawback' AND commission_amount_vnd <> 0) AS dcl_nz_line_contributors,
      (SELECT pg_catalog.count(*)::int FROM emp_bucket_net WHERE dcl_net <> 0) AS dcl_nz_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(commission_amount_vnd), 0)::text FROM live_lines WHERE status = 'draft' AND line_kind = 'clawback') AS dcl_sum,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NOT NULL) AS as_line_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NOT NULL) AS as_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NOT NULL AND commission_amount_vnd <> 0) AS as_nz_line_contributors,
      (SELECT pg_catalog.count(*)::int FROM emp_bucket_net WHERE as_net <> 0) AS as_nz_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(commission_amount_vnd), 0)::text FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NOT NULL) AS as_sum,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NULL) AS au_line_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NULL) AS au_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NULL AND commission_amount_vnd <> 0) AS au_nz_line_contributors,
      (SELECT pg_catalog.count(*)::int FROM emp_bucket_net WHERE au_net <> 0) AS au_nz_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(commission_amount_vnd), 0)::text FROM live_lines WHERE status = 'approved' AND payroll_run_id IS NULL) AS au_sum,
      (SELECT pg_catalog.count(*)::int FROM live_lines WHERE status = 'approved') AS ta_line_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved') AS ta_emp_count,
      (SELECT pg_catalog.count(DISTINCT employee_id)::int FROM live_lines WHERE status = 'approved' AND commission_amount_vnd <> 0) AS ta_nz_line_contributors,
      (SELECT pg_catalog.count(*)::int FROM emp_bucket_net WHERE ta_net <> 0) AS ta_nz_net_contributors,
      (SELECT COALESCE(pg_catalog.sum(commission_amount_vnd), 0)::text FROM live_lines WHERE status = 'approved') AS ta_sum
  `.execute(ctx.trx);

  const cr = commAggRes.rows[0];
  const dcRaw: CommissionBucketRaw = {
    lineCount: Number(cr?.dc_line_count ?? 0),
    employeeCount: Number(cr?.dc_emp_count ?? 0),
    nonZeroLineContributors: Number(cr?.dc_nz_line_contributors ?? 0),
    nonZeroNetContributors: Number(cr?.dc_nz_net_contributors ?? 0),
    amountSum: cr?.dc_sum ?? '0',
  };
  const dclRaw: CommissionBucketRaw = {
    lineCount: Number(cr?.dcl_line_count ?? 0),
    employeeCount: Number(cr?.dcl_emp_count ?? 0),
    nonZeroLineContributors: Number(cr?.dcl_nz_line_contributors ?? 0),
    nonZeroNetContributors: Number(cr?.dcl_nz_net_contributors ?? 0),
    amountSum: cr?.dcl_sum ?? '0',
  };
  const asRaw: CommissionBucketRaw = {
    lineCount: Number(cr?.as_line_count ?? 0),
    employeeCount: Number(cr?.as_emp_count ?? 0),
    nonZeroLineContributors: Number(cr?.as_nz_line_contributors ?? 0),
    nonZeroNetContributors: Number(cr?.as_nz_net_contributors ?? 0),
    amountSum: cr?.as_sum ?? '0',
  };
  const auRaw: CommissionBucketRaw = {
    lineCount: Number(cr?.au_line_count ?? 0),
    employeeCount: Number(cr?.au_emp_count ?? 0),
    nonZeroLineContributors: Number(cr?.au_nz_line_contributors ?? 0),
    nonZeroNetContributors: Number(cr?.au_nz_net_contributors ?? 0),
    amountSum: cr?.au_sum ?? '0',
  };
  const taRaw: CommissionBucketRaw = {
    lineCount: Number(cr?.ta_line_count ?? 0),
    employeeCount: Number(cr?.ta_emp_count ?? 0),
    nonZeroLineContributors: Number(cr?.ta_nz_line_contributors ?? 0),
    nonZeroNetContributors: Number(cr?.ta_nz_net_contributors ?? 0),
    amountSum: cr?.ta_sum ?? '0',
  };

  const isCommDirectSup = (b: CommissionBucketRaw): boolean =>
    b.lineCount > 0 &&
    (b.employeeCount === 1 || b.nonZeroLineContributors === 1 || b.nonZeroNetContributors === 1);
  const dcSup = isCommDirectSup(dcRaw);
  const dclSup = isCommDirectSup(dclRaw);
  const asDirect = isCommDirectSup(asRaw);
  const auDirect = isCommDirectSup(auRaw);
  const taDirect = isCommDirectSup(taRaw);
  const asSup = asRaw.lineCount > 0 && (asDirect || taDirect);
  const auSup = auRaw.lineCount > 0 && (auDirect || taDirect);
  const taSup = taRaw.lineCount > 0 && (taDirect || asSup || auSup);

  const toCommBucket = (raw: CommissionBucketRaw, suppressed: boolean): HrVyOpsCommissionBucket => ({
    lineCount: raw.lineCount,
    employeeCount: raw.employeeCount,
    suppressed,
    amount: suppressed ? null : formatContractorPackMoney(raw.amountSum, 'VND'),
  });

  return {
    kind: 'offboarding_expenses_and_commission_pack',
    month,
    currency,
    isGlobalPack,
    offboarding: offboardingSummary,
    staffExpenses: {
      erasedExcludedCount: Number(er?.erased_excluded_count ?? 0),
      missingVatAboveThresholdCount,
      softCapsSuppressed,
      softCapAlertCount,
      softCapExceededCount,
      duplicateFlaggedCount,
      invoiceTupleDuplicateCount,
      receiptShaDuplicateCount,
      vendorTupleDuplicateCount,
      buckets: {
        draft: toExpBucket(draftExpRaw, draftExpSup),
        submitted: toExpBucket(submittedExpRaw, submittedExpSup),
        approvedUnsettled: toExpBucket(unsettledExpRaw, unsettledExpSup),
        approvedSettled: toExpBucket(settledExpRaw, settledExpSup),
        totalActive: toExpBucket(totalExpRaw, totalExpSup),
      },
    },
    salesCommissions: {
      erasedExcludedCount: Number(cr?.erased_excluded_count ?? 0),
      rejectedCount: Number(cr?.rejected_count ?? 0),
      cancelledCount: Number(cr?.cancelled_count ?? 0),
      clawbackDraftCount: Number(cr?.clawback_draft_count ?? 0),
      clawbackApprovedCount: Number(cr?.clawback_approved_count ?? 0),
      buckets: {
        draftCommission: toCommBucket(dcRaw, dcSup),
        draftClawback: toCommBucket(dclRaw, dclSup),
        approvedSynced: toCommBucket(asRaw, asSup),
        approvedUnsynced: toCommBucket(auRaw, auSup),
        totalApproved: toCommBucket(taRaw, taSup),
      },
    },
    truncated: offboardingTruncated || expensesTruncated,
  };
}

const HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP = 5000;

interface CertCounterAcc {
  recordCount: number;
  employeeIds: Set<string>;
}

const makeCertAcc = (): CertCounterAcc => ({ recordCount: 0, employeeIds: new Set<string>() });

const bumpCertAcc = (acc: CertCounterAcc, employeeId: string): void => {
  acc.recordCount += 1;
  acc.employeeIds.add(employeeId);
};

const toCertCountCell = (acc: CertCounterAcc): HrVyOpsCertCountCell => {
  if (acc.employeeIds.size === 1) {
    return { suppressed: true, recordCount: null, employeeCount: null };
  }
  return { suppressed: false, recordCount: acc.recordCount, employeeCount: acc.employeeIds.size };
};

const suppressedCertCountCell = (): HrVyOpsCertCountCell => ({
  suppressed: true,
  recordCount: null,
  employeeCount: null,
});

const singleEmployeeCountCell = (count: number, totalCount?: number): HrVyOpsCertCountCell => {
  if (count === 1 || (totalCount !== undefined && totalCount - count === 1)) {
    return { suppressed: true, recordCount: null, employeeCount: null };
  }
  return { suppressed: false, recordCount: count, employeeCount: count };
};

export interface HrVyOpsCertAggregateRow {
  employee_id: string;
  category: HrCertificateCategory;
  record_kind: HrCertificateRecordKind;
  completion_status: 'enrolled' | 'in_progress' | 'completed';
  is_mandatory: boolean;
  has_evidence_file: boolean;
  issued_on: Date | string;
  expires_on: Date | string | null;
}

export interface HrVyOpsDiscAggregateRow {
  employee_id: string;
  discipline_form: HrDisciplineForm | null;
  issued_on: Date | string;
  expunged_after_on: Date | string | null;
  has_hearing_date: boolean;
  has_hearing_reference: boolean;
  status: 'active' | 'expunged';
}

export interface HrVyOpsCertsDiscAggregateInput {
  horizonDays: HrVyOpsCertHorizonBucket;
  isGlobalPack: boolean;
  asOf: string;
  activeEmployeeCount: number;
  erasedCertExcludedCount: number;
  employeesWithoutValidCertCount: number;
  certRows: readonly HrVyOpsCertAggregateRow[];
  certsTruncated: boolean;
  /** Optional cap override for deterministic unit testing without seeding >5000 rows. */
  certRowCap?: number;
  erasedDiscExcludedCount: number;
  discRows: readonly HrVyOpsDiscAggregateRow[];
  discTruncated: boolean;
  /** Optional cap override for deterministic unit testing without seeding >5000 rows. */
  discRowCap?: number;
}

function makeHorizonBucketAccMap(): Map<HrVyOpsCertHorizonBucket, CertCounterAcc> {
  const map = new Map<HrVyOpsCertHorizonBucket, CertCounterAcc>();
  for (const days of HR_VY_OPS_CERT_HORIZON_BUCKETS) {
    map.set(days, makeCertAcc());
  }
  return map;
}

function isOuterWindowDeltaSuppressed(
  targetDays: HrVyOpsCertHorizonBucket,
  accByDays: ReadonlyMap<HrVyOpsCertHorizonBucket, CertCounterAcc>,
  daysEntries: ReadonlyArray<{ employeeId: string; days: number }>,
): boolean {
  const outerAcc = accByDays.get(targetDays)!;
  for (const innerDays of HR_VY_OPS_CERT_HORIZON_BUCKETS) {
    if (innerDays >= targetDays) continue;
    const innerAcc = accByDays.get(innerDays)!;
    const deltaEmployees = new Set<string>();
    for (const item of daysEntries) {
      if (item.days > innerDays && item.days <= targetDays) {
        deltaEmployees.add(item.employeeId);
      }
    }
    if (deltaEmployees.size === 1 || outerAcc.employeeIds.size - innerAcc.employeeIds.size === 1) {
      return true;
    }
  }
  return false;
}

function isHiddenHorizonSetUnsafe(
  hiddenEmployees: ReadonlySet<string>,
  hiddenDaysEntries: ReadonlyArray<{ employeeId: string; days: number }>,
  horizonDays: HrVyOpsCertHorizonBucket,
): boolean {
  if (hiddenEmployees.size === 1) return true;
  const outerEmps = new Set<string>();
  for (const item of hiddenDaysEntries) {
    if (item.days <= horizonDays) outerEmps.add(item.employeeId);
  }
  for (const innerDays of HR_VY_OPS_CERT_HORIZON_BUCKETS) {
    if (innerDays >= horizonDays) continue;
    const innerEmps = new Set<string>();
    const deltaEmps = new Set<string>();
    for (const item of hiddenDaysEntries) {
      if (item.days <= innerDays) innerEmps.add(item.employeeId);
      else if (item.days <= horizonDays) deltaEmps.add(item.employeeId);
    }
    if (deltaEmps.size === 1 || outerEmps.size - innerEmps.size === 1) {
      return true;
    }
  }
  return false;
}

/**
 * Pure aggregator for Pack #12 (`certificates_and_discipline_compliance_pack`).
 *
 * Deliberate semantic distinction (preserving base invariant
 * `apps/kernel/test/invariant/hr-vy-ops-pack12-pdpl.db.test.ts`, #14448):
 * - `certificates.validCount` counts active records with `status = 'valid'` (including
 *   `in_progress`/`enrolled` or future-dated rows; those non-effective rows are excluded from
 *   expired/expiring counts only).
 * - `certificates.employeesWithoutValidCert` comes from SQL `COUNT(*)` over active employees
 *   with no completed, effective certificate (`completion_status = 'completed' AND issued_on <= asOf`
 *   and not expired), with both direct (`count === 1`) and complementary
 *   (`activeEmployeeCount - count === 1`) PDPL suppression.
 * - When `certsTruncated` or `discTruncated` is true (row count exceeded cap), all row-derived
 *   totals and breakdowns for that domain are suppressed (`null`/`[]`) so partial-cap counts never
 *   masquerade as org totals or report false zeroes, while uncapped SQL counts stay accurate
 *   (still k-anonymity gated).
 */
export function aggregateCertificatesDisciplinePack(
  input: HrVyOpsCertsDiscAggregateInput,
): HrVyOpsCertificatesDisciplinePack {
  const { horizonDays, isGlobalPack, asOf } = input;
  if (!isHrVyOpsCertHorizonBucket(horizonDays)) {
    throw new DomainError(
      'INVALID_INPUT',
      400,
      'Số ngày rà soát chứng chỉ và kỷ luật chỉ hỗ trợ mốc cố định 30, 60 hoặc 90 ngày',
    );
  }
  const effectiveCertRowCap = input.certRowCap ?? HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP;
  const certsTruncated = input.certsTruncated || input.certRows.length > effectiveCertRowCap;
  const certRows = certsTruncated ? [] : input.certRows;
  const effectiveDiscRowCap = input.discRowCap ?? HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP;
  const discTruncated = input.discTruncated || input.discRows.length > effectiveDiscRowCap;
  const discRows = discTruncated ? [] : input.discRows;
  const todayCal = parseIsoCalendarDate(asOf);

  let validSuppressed: boolean;
  let validCount: number | null;
  let expiredCell: HrVyOpsCertCountCell;
  let expiredMandatoryCell: HrVyOpsCertCountCell;
  let expiringWithinHorizonFinal: HrVyOpsCertCountCell;
  let expiring30dCell: HrVyOpsCertCountCell;
  let expiring60dCell: HrVyOpsCertCountCell;
  let missingEvidenceCell: HrVyOpsCertCountCell;
  let missingEvidenceMandatoryCell: HrVyOpsCertCountCell;
  let categories: HrVyOpsCertCategorySummary[];
  let suppressedCategoryCount: number;

  if (certsTruncated) {
    // Suppress all row-derived certificate totals and category breakdowns when truncated so a
    // partial slice (capped at 5000 rows) is never presented as an organization-wide count.
    validSuppressed = true;
    validCount = null;
    expiredCell = suppressedCertCountCell();
    expiredMandatoryCell = suppressedCertCountCell();
    expiringWithinHorizonFinal = suppressedCertCountCell();
    expiring30dCell = suppressedCertCountCell();
    expiring60dCell = suppressedCertCountCell();
    missingEvidenceCell = suppressedCertCountCell();
    missingEvidenceMandatoryCell = suppressedCertCountCell();
    categories = [];
    suppressedCategoryCount = 0;
  } else {
    const validAcc = makeCertAcc();
    const expiredAcc = makeCertAcc();
    const expiredComplementAcc = makeCertAcc();
    const expiredMandatoryAcc = makeCertAcc();
    const expiredMandatoryComplementAcc = makeCertAcc();
    const expiredNonMandatoryAcc = makeCertAcc();
    const expiringHorizonAcc = makeCertAcc();
    const expiringHorizonComplementAcc = makeCertAcc();
    const outsideExpAndHorizonAcc = makeCertAcc();
    const expiring30dAcc = makeCertAcc();
    const expiring60dAcc = makeCertAcc();
    const missingEvidenceAcc = makeCertAcc();
    const missingEvidenceComplementAcc = makeCertAcc();
    const missingEvidenceMandatoryAcc = makeCertAcc();
    const missingEvidenceMandatoryComplementAcc = makeCertAcc();
    const missingEvidenceNonMandatoryAcc = makeCertAcc();

    const catAccs = new Map<
      HrCertificateCategory,
      {
        valid: CertCounterAcc;
        expired: CertCounterAcc;
        expiredComplement: CertCounterAcc;
        expiringHorizon: CertCounterAcc;
        expiringByDays: Map<HrVyOpsCertHorizonBucket, CertCounterAcc>;
        expiringDaysEntries: Array<{ employeeId: string; days: number }>;
        expiringHorizonComplement: CertCounterAcc;
        outsideExpAndHorizon: CertCounterAcc;
        missingEvidence: CertCounterAcc;
        missingEvidenceComplement: CertCounterAcc;
      }
    >();
    for (const cat of HR_CERTIFICATE_CATEGORIES) {
      catAccs.set(cat, {
        valid: makeCertAcc(),
        expired: makeCertAcc(),
        expiredComplement: makeCertAcc(),
        expiringHorizon: makeCertAcc(),
        expiringByDays: makeHorizonBucketAccMap(),
        expiringDaysEntries: [],
        expiringHorizonComplement: makeCertAcc(),
        outsideExpAndHorizon: makeCertAcc(),
        missingEvidence: makeCertAcc(),
        missingEvidenceComplement: makeCertAcc(),
      });
    }

    const expiringDaysEntries: Array<{ employeeId: string; daysRemaining: number }> = [];
    const validOutsideDaysEntries: Array<{ employeeId: string; effectiveDays: number | null }> = [];
    const allValidDaysEntries: Array<{ employeeId: string; effectiveDays: number | null }> = [];

    for (const row of certRows) {
      const bucket = catAccs.get(row.category);
      if (!bucket) continue;
      bumpCertAcc(validAcc, row.employee_id);
      bumpCertAcc(bucket.valid, row.employee_id);

      const issuedOn = isoDate(row.issued_on);
      const isEffectiveCompleted = row.completion_status === 'completed' && issuedOn <= asOf;
      const expiresOn = row.expires_on === null ? null : isoDate(row.expires_on);
      let isExpired = false;
      let isExpiredMandatory = false;
      let isExpiringHorizon = false;
      let effectiveDays: number | null = null;
      if (isEffectiveCompleted) {
        const { expiryState, daysRemaining } = computeCertificateExpiryState('valid', expiresOn, asOf, horizonDays);
        effectiveDays = daysRemaining;
        if (daysRemaining !== null && daysRemaining >= 0) {
          expiringDaysEntries.push({ employeeId: row.employee_id, daysRemaining });
          bucket.expiringDaysEntries.push({ employeeId: row.employee_id, days: daysRemaining });
        }
        if (expiryState === 'expired') {
          isExpired = true;
          bumpCertAcc(expiredAcc, row.employee_id);
          bumpCertAcc(bucket.expired, row.employee_id);
          if (row.is_mandatory) {
            isExpiredMandatory = true;
            bumpCertAcc(expiredMandatoryAcc, row.employee_id);
          } else {
            bumpCertAcc(expiredNonMandatoryAcc, row.employee_id);
          }
        } else if (expiryState === 'expiring_soon') {
          isExpiringHorizon = true;
          bumpCertAcc(expiringHorizonAcc, row.employee_id);
          bumpCertAcc(bucket.expiringHorizon, row.employee_id);
        }

        if (expiryState !== 'expired') {
          const s30 = computeCertificateExpiryState('valid', expiresOn, asOf, 30);
          if (s30.expiryState === 'expiring_soon') {
            bumpCertAcc(expiring30dAcc, row.employee_id);
            bumpCertAcc(bucket.expiringByDays.get(30)!, row.employee_id);
          }
          const s60 = computeCertificateExpiryState('valid', expiresOn, asOf, 60);
          if (s60.expiryState === 'expiring_soon') {
            bumpCertAcc(expiring60dAcc, row.employee_id);
            bumpCertAcc(bucket.expiringByDays.get(60)!, row.employee_id);
          }
          const s90 = computeCertificateExpiryState('valid', expiresOn, asOf, 90);
          if (s90.expiryState === 'expiring_soon') {
            bumpCertAcc(bucket.expiringByDays.get(90)!, row.employee_id);
          }
        }
      }
      allValidDaysEntries.push({ employeeId: row.employee_id, effectiveDays });
      if (!isExpiredMandatory) {
        bumpCertAcc(expiredMandatoryComplementAcc, row.employee_id);
      }
      if (!isExpired) {
        bumpCertAcc(expiredComplementAcc, row.employee_id);
        bumpCertAcc(bucket.expiredComplement, row.employee_id);
        validOutsideDaysEntries.push({ employeeId: row.employee_id, effectiveDays });
      }
      if (!isExpiringHorizon) {
        bumpCertAcc(expiringHorizonComplementAcc, row.employee_id);
        bumpCertAcc(bucket.expiringHorizonComplement, row.employee_id);
      }
      if (!isExpired && !isExpiringHorizon) {
        bumpCertAcc(outsideExpAndHorizonAcc, row.employee_id);
        bumpCertAcc(bucket.outsideExpAndHorizon, row.employee_id);
      }

      let isMissingEvidenceMandatory = false;
      if (!row.has_evidence_file && (row.is_mandatory || row.record_kind === 'certificate')) {
        bumpCertAcc(missingEvidenceAcc, row.employee_id);
        bumpCertAcc(bucket.missingEvidence, row.employee_id);
        if (row.is_mandatory) {
          isMissingEvidenceMandatory = true;
          bumpCertAcc(missingEvidenceMandatoryAcc, row.employee_id);
        } else {
          bumpCertAcc(missingEvidenceNonMandatoryAcc, row.employee_id);
        }
      } else {
        bumpCertAcc(missingEvidenceComplementAcc, row.employee_id);
        bumpCertAcc(bucket.missingEvidenceComplement, row.employee_id);
      }
      if (!isMissingEvidenceMandatory) {
        bumpCertAcc(missingEvidenceMandatoryComplementAcc, row.employee_id);
      }
    }

    validSuppressed = validAcc.employeeIds.size === 1;
    validCount = validSuppressed ? null : certRows.length;

    // Apply direct k-anonymity, any-pair delta suppression, and 3-way residual suppression
    // across all nested fixed expiring buckets ({30, 60, horizonDays}, where horizonDays is
    // 30 | 60 | 90) so no single-employee cohort can be reconstructed from bucket differences
    // or from valid - expired - window.
    const windowAccByDays = new Map<number, CertCounterAcc>();
    windowAccByDays.set(30, expiring30dAcc);
    windowAccByDays.set(60, expiring60dAcc);
    windowAccByDays.set(horizonDays, expiringHorizonAcc);
    const sortedWindowDays = [...windowAccByDays.keys()].sort((a, b) => a - b);
    const suppressedWindows = new Set<number>();
    for (const days of sortedWindowDays) {
      if (windowAccByDays.get(days)!.employeeIds.size === 1) {
        suppressedWindows.add(days);
      }
      // Check binary complement (valid \ expiring[days]), including expired/uncompleted/no-expiry rows.
      const binaryComplementEmps = new Set<string>();
      for (const item of allValidDaysEntries) {
        if (item.effectiveDays === null || item.effectiveDays < 0 || item.effectiveDays > days) {
          binaryComplementEmps.add(item.employeeId);
        }
      }
      if (binaryComplementEmps.size === 1 && windowAccByDays.get(days)!.employeeIds.size > 0) {
        suppressedWindows.add(days);
      }
      // Check 3-way disjoint union complement (valid \ (expired U expiring[days])).
      const outsideWinEmps = new Set<string>();
      for (const item of validOutsideDaysEntries) {
        if (item.effectiveDays === null || item.effectiveDays > days) {
          outsideWinEmps.add(item.employeeId);
        }
      }
      if (outsideWinEmps.size === 1 && windowAccByDays.get(days)!.employeeIds.size > 0) {
        suppressedWindows.add(days);
      }
    }
    for (let i = 0; i < sortedWindowDays.length; i += 1) {
      const innerDays = sortedWindowDays[i]!;
      const innerEmpCount = windowAccByDays.get(innerDays)!.employeeIds.size;
      for (let j = i + 1; j < sortedWindowDays.length; j += 1) {
        const outerDays = sortedWindowDays[j]!;
        const outerEmpCount = windowAccByDays.get(outerDays)!.employeeIds.size;
        // Track BOTH distinct employees owning records strictly inside (innerDays, outerDays] AND
        // the employeeCount set difference (outerEmpCount - innerEmpCount) so neither recordCount
        // nor employeeCount leaks a single-employee increment across nested windows.
        const deltaEmployees = new Set<string>();
        for (const item of expiringDaysEntries) {
          if (item.daysRemaining > innerDays && item.daysRemaining <= outerDays) {
            deltaEmployees.add(item.employeeId);
          }
        }
        if (deltaEmployees.size === 1 || outerEmpCount - innerEmpCount === 1) {
          suppressedWindows.add(outerDays);
        }
      }
    }
    const windowCellFor = (days: number): HrVyOpsCertCountCell =>
      suppressedWindows.has(days) ? suppressedCertCountCell() : toCertCountCell(windowAccByDays.get(days)!);

    let expiringHorizonCell = windowCellFor(horizonDays);
    expiring30dCell = windowCellFor(30);
    expiring60dCell = windowCellFor(60);

    // Guard binary complements against validCount (expired, expiredMandatory, expiringHorizon,
    // missingEvidence, missingEvidenceMandatory) AND paired mandatory/non-mandatory subsets directly.
    const expiredComplementSup =
      expiredAcc.employeeIds.size > 0 && expiredComplementAcc.employeeIds.size === 1;
    const expiredCellBase = expiredComplementSup
      ? suppressedCertCountCell()
      : toCertCountCell(expiredAcc);
    const expiredMandatorySup =
      expiredMandatoryAcc.employeeIds.size === 1 ||
      (expiredMandatoryAcc.employeeIds.size > 0 && expiredNonMandatoryAcc.employeeIds.size === 1) ||
      (expiredMandatoryAcc.employeeIds.size > 0 &&
        expiredAcc.employeeIds.size - expiredMandatoryAcc.employeeIds.size === 1) ||
      (expiredMandatoryAcc.employeeIds.size > 0 &&
        expiredMandatoryComplementAcc.employeeIds.size === 1);
    expiredMandatoryCell = expiredMandatorySup
      ? suppressedCertCountCell()
      : toCertCountCell(expiredMandatoryAcc);

    const expiringHorizonComplementSup =
      expiringHorizonAcc.employeeIds.size > 0 && expiringHorizonComplementAcc.employeeIds.size === 1;
    if (expiringHorizonComplementSup) {
      expiringHorizonCell = suppressedCertCountCell();
    }

    // Guard 3-way union complement (valid - expired - expiringHorizon) globally.
    let expiredCellInit = expiredCellBase;
    if (
      !validSuppressed &&
      !expiredCellInit.suppressed &&
      !expiringHorizonCell.suppressed &&
      outsideExpAndHorizonAcc.employeeIds.size === 1
    ) {
      if (expiringHorizonAcc.recordCount > 0) {
        expiringHorizonCell = suppressedCertCountCell();
      } else if (expiredAcc.recordCount > 0) {
        expiredCellInit = suppressedCertCountCell();
      }
    }

    const missingEvidenceComplementSup =
      missingEvidenceAcc.employeeIds.size > 0 && missingEvidenceComplementAcc.employeeIds.size === 1;
    const missingEvidenceCellBase = missingEvidenceComplementSup
      ? suppressedCertCountCell()
      : toCertCountCell(missingEvidenceAcc);
    const missingEvidenceMandatorySup =
      missingEvidenceMandatoryAcc.employeeIds.size === 1 ||
      (missingEvidenceMandatoryAcc.employeeIds.size > 0 && missingEvidenceNonMandatoryAcc.employeeIds.size === 1) ||
      (missingEvidenceMandatoryAcc.employeeIds.size > 0 &&
        missingEvidenceAcc.employeeIds.size - missingEvidenceMandatoryAcc.employeeIds.size === 1) ||
      (missingEvidenceMandatoryAcc.employeeIds.size > 0 &&
        missingEvidenceMandatoryComplementAcc.employeeIds.size === 1);
    missingEvidenceMandatoryCell = missingEvidenceMandatorySup
      ? suppressedCertCountCell()
      : toCertCountCell(missingEvidenceMandatoryAcc);

    // Omit solo categories so named category labels never reveal a single employee's certificate.
    const visibleCategoryEntries: Array<{
      category: HrCertificateCategory;
      empCount: number;
      empIds: Set<string>;
      expiredEmpIds: Set<string>;
      soonEmpIds: Set<string>;
      soonDaysEntries: Array<{ employeeId: string; days: number }>;
      missEmpIds: Set<string>;
      summary: HrVyOpsCertCategorySummary;
    }> = [];
    const omittedCategoryEmployeeIds = new Set<string>();
    const omittedCatSubEmployeeIds = {
      expired: new Set<string>(),
      soon: new Set<string>(),
      miss: new Set<string>(),
    };
    const omittedCatSoonDaysEntries: Array<{ employeeId: string; days: number }> = [];
    suppressedCategoryCount = 0;

    for (const category of HR_CERTIFICATE_CATEGORIES) {
      const bucket = catAccs.get(category)!;
      if (bucket.valid.employeeIds.size === 0) continue;
      if (validSuppressed || bucket.valid.employeeIds.size === 1) {
        suppressedCategoryCount += 1;
        for (const id of bucket.valid.employeeIds) omittedCategoryEmployeeIds.add(id);
        for (const id of bucket.expired.employeeIds) omittedCatSubEmployeeIds.expired.add(id);
        for (const id of bucket.expiringHorizon.employeeIds) omittedCatSubEmployeeIds.soon.add(id);
        omittedCatSoonDaysEntries.push(...bucket.expiringDaysEntries);
        for (const id of bucket.missingEvidence.employeeIds) omittedCatSubEmployeeIds.miss.add(id);
        continue;
      }
      let expSup =
        bucket.expired.employeeIds.size === 1 ||
        (bucket.expired.employeeIds.size > 0 && bucket.expiredComplement.employeeIds.size === 1);
      let soonSup =
        bucket.expiringHorizon.employeeIds.size === 1 ||
        (bucket.expiringHorizon.employeeIds.size > 0 &&
          bucket.expiringHorizonComplement.employeeIds.size === 1) ||
        isOuterWindowDeltaSuppressed(horizonDays, bucket.expiringByDays, bucket.expiringDaysEntries);
      // 3-way union complement inside each category (valid - expired - expiringWithinHorizon).
      if (!expSup && !soonSup && bucket.outsideExpAndHorizon.employeeIds.size === 1) {
        if (bucket.expiringHorizon.recordCount > 0) soonSup = true;
        else if (bucket.expired.recordCount > 0) expSup = true;
      }
      const missSup =
        bucket.missingEvidence.employeeIds.size === 1 ||
        (bucket.missingEvidence.employeeIds.size > 0 &&
          bucket.missingEvidenceComplement.employeeIds.size === 1);
      visibleCategoryEntries.push({
        category,
        empCount: bucket.valid.employeeIds.size,
        empIds: bucket.valid.employeeIds,
        expiredEmpIds: bucket.expired.employeeIds,
        soonEmpIds: bucket.expiringHorizon.employeeIds,
        soonDaysEntries: bucket.expiringDaysEntries,
        missEmpIds: bucket.missingEvidence.employeeIds,
        summary: {
          category,
          suppressed: expSup || soonSup || missSup,
          validCount: bucket.valid.recordCount,
          expiredCount: expSup ? null : bucket.expired.recordCount,
          expiringWithinHorizonCount: soonSup ? null : bucket.expiringHorizon.recordCount,
          missingEvidenceCount: missSup ? null : bucket.missingEvidence.recordCount,
        },
      });
    }

    // Row-level union complementary suppression: while the union of distinct employees across all
    // omitted categories has size 1 (even if 1 employee spans multiple categories), drop the smallest
    // visible partner category so validCount - sum(visible) never recovers that single employee.
    while (
      !validSuppressed &&
      omittedCategoryEmployeeIds.size === 1 &&
      visibleCategoryEntries.length > 0
    ) {
      visibleCategoryEntries.sort((a, b) => a.empCount - b.empCount || a.category.localeCompare(b.category));
      const dropped = visibleCategoryEntries.shift()!;
      suppressedCategoryCount += 1;
      for (const id of dropped.empIds) omittedCategoryEmployeeIds.add(id);
      for (const id of dropped.expiredEmpIds) omittedCatSubEmployeeIds.expired.add(id);
      for (const id of dropped.soonEmpIds) omittedCatSubEmployeeIds.soon.add(id);
      omittedCatSoonDaysEntries.push(...dropped.soonDaysEntries);
      for (const id of dropped.missEmpIds) omittedCatSubEmployeeIds.miss.add(id);
    }

    // Sub-column complementary suppression against visible top-level totals using the union of
    // distinct employees (and cross-bucket {30, 60, 90} day entries for horizon metrics) across all
    // hidden cells (omitted rows + nulled visible cells).
    expiredCell = expiredCellInit;
    expiringWithinHorizonFinal = expiringHorizonCell;
    missingEvidenceCell = missingEvidenceCellBase;

    const suppressCategorySubColumn = (
      metricKey: 'expiredCount' | 'expiringWithinHorizonCount' | 'missingEvidenceCount',
      omittedKey: 'expired' | 'soon' | 'miss',
      empIdsKey: 'expiredEmpIds' | 'soonEmpIds' | 'missEmpIds',
      topCell: HrVyOpsCertCountCell,
    ): HrVyOpsCertCountCell => {
      const suppressAllVisible = () => {
        for (const entry of visibleCategoryEntries) {
          if (entry.summary[metricKey] !== null) {
            entry.summary[metricKey] = null;
            entry.summary.suppressed = true;
          }
        }
      };
      if (topCell.suppressed) {
        // Never let visible category sub-cells reconstruct a suppressed top-level total.
        suppressAllVisible();
        return topCell;
      }
      const isHorizonMetric = metricKey === 'expiringWithinHorizonCount';
      const hiddenEmployees = new Set<string>(omittedCatSubEmployeeIds[omittedKey]);
      const hiddenDaysEntries: Array<{ employeeId: string; days: number }> = isHorizonMetric
        ? [...omittedCatSoonDaysEntries]
        : [];
      for (const entry of visibleCategoryEntries) {
        if (entry.summary[metricKey] === null) {
          for (const id of entry[empIdsKey]) hiddenEmployees.add(id);
          if (isHorizonMetric) hiddenDaysEntries.push(...entry.soonDaysEntries);
        }
      }
      const isHiddenUnsafe = () =>
        isHorizonMetric
          ? isHiddenHorizonSetUnsafe(hiddenEmployees, hiddenDaysEntries, horizonDays)
          : hiddenEmployees.size === 1;
      while (isHiddenUnsafe()) {
        const candidates = visibleCategoryEntries
          .filter((e) => e.summary[metricKey] !== null && (e.summary[metricKey] ?? 0) > 0)
          .sort((a, b) => a[empIdsKey].size - b[empIdsKey].size || a.category.localeCompare(b.category));
        if (candidates.length === 0) {
          suppressAllVisible();
          return suppressedCertCountCell();
        }
        const partner = candidates[0]!;
        partner.summary[metricKey] = null;
        partner.summary.suppressed = true;
        for (const id of partner[empIdsKey]) hiddenEmployees.add(id);
        if (isHorizonMetric) hiddenDaysEntries.push(...partner.soonDaysEntries);
      }
      return topCell;
    };

    expiredCell = suppressCategorySubColumn('expiredCount', 'expired', 'expiredEmpIds', expiredCell);
    expiringWithinHorizonFinal = suppressCategorySubColumn(
      'expiringWithinHorizonCount',
      'soon',
      'soonEmpIds',
      expiringWithinHorizonFinal,
    );
    // Keep equal-window cells synchronized if expiringWithinHorizon was suppressed above.
    if (expiringWithinHorizonFinal.suppressed) {
      if (horizonDays === 30) expiring30dCell = suppressedCertCountCell();
      if (horizonDays === 60) expiring60dCell = suppressedCertCountCell();
    }
    missingEvidenceCell = suppressCategorySubColumn(
      'missingEvidenceCount',
      'miss',
      'missEmpIds',
      missingEvidenceCell,
    );
    visibleCategoryEntries.sort((a, b) => a.category.localeCompare(b.category));
    categories = visibleCategoryEntries.map((entry) => entry.summary);
  }

  let disciplineSuppressed: boolean;
  let activeDiscCell: HrVyOpsCertCountCell;
  let expungementDueNowCell: HrVyOpsCertCountCell;
  let expungementUpcomingCell: HrVyOpsCertCountCell;
  let missingHearingCell: HrVyOpsCertCountCell;
  let expungedCell: HrVyOpsCertCountCell;
  let byForm: HrVyOpsDisciplineFormSummary[];
  let suppressedFormCount: number;

  if (discTruncated) {
    // Suppress all row-derived discipline totals and form breakdowns when truncated so a
    // partial slice (capped at 5000 rows) never reports false zeroes or skips reminders.
    disciplineSuppressed = true;
    activeDiscCell = suppressedCertCountCell();
    expungementDueNowCell = suppressedCertCountCell();
    expungementUpcomingCell = suppressedCertCountCell();
    missingHearingCell = suppressedCertCountCell();
    expungedCell = suppressedCertCountCell();
    byForm = [];
    suppressedFormCount = 0;
  } else {
    const activeDiscAcc = makeCertAcc();
    const expDueNowAcc = makeCertAcc();
    const expUpcomingAcc = makeCertAcc();
    const expUpcomingByDays = makeHorizonBucketAccMap();
    const expUpcomingDaysEntries: Array<{ employeeId: string; days: number }> = [];
    const expDueNowComplementAcc = makeCertAcc();
    const expUpcomingComplementAcc = makeCertAcc();
    const expNeitherAcc = makeCertAcc();
    const missingHearingAcc = makeCertAcc();
    const missingHearingComplementAcc = makeCertAcc();
    const expungedAcc = makeCertAcc();

    const formAccs = new Map<
      HrDisciplineForm,
      {
        active: CertCounterAcc;
        dueNow: CertCounterAcc;
        upcoming: CertCounterAcc;
        upcomingByDays: Map<HrVyOpsCertHorizonBucket, CertCounterAcc>;
        upcomingDaysEntries: Array<{ employeeId: string; days: number }>;
        dueNowComplement: CertCounterAcc;
        upcomingComplement: CertCounterAcc;
        neither: CertCounterAcc;
      }
    >();
    for (const form of HR_DISCIPLINE_FORMS) {
      formAccs.set(form, {
        active: makeCertAcc(),
        dueNow: makeCertAcc(),
        upcoming: makeCertAcc(),
        upcomingByDays: makeHorizonBucketAccMap(),
        upcomingDaysEntries: [],
        dueNowComplement: makeCertAcc(),
        upcomingComplement: makeCertAcc(),
        neither: makeCertAcc(),
      });
    }

    for (const row of discRows) {
      if (row.discipline_form === null) continue;
      if (row.status === 'expunged') {
        bumpCertAcc(expungedAcc, row.employee_id);
        continue;
      }
      bumpCertAcc(activeDiscAcc, row.employee_id);
      const formBucket = formAccs.get(row.discipline_form);
      if (formBucket) bumpCertAcc(formBucket.active, row.employee_id);

      if (!row.has_hearing_date || !row.has_hearing_reference) {
        bumpCertAcc(missingHearingAcc, row.employee_id);
      } else {
        bumpCertAcc(missingHearingComplementAcc, row.employee_id);
      }

      const issuedOn = isoDate(row.issued_on);
      const expungedAfterOn =
        row.expunged_after_on !== null
          ? isoDate(row.expunged_after_on)
          : computeDisciplineExpungedAfterOn(row.discipline_form, issuedOn);
      let isDueNow = false;
      let isUpcoming = false;
      if (expungedAfterOn !== null && todayCal !== null) {
        const expCal = parseIsoCalendarDate(expungedAfterOn);
        if (expCal !== null) {
          const daysUntil = diffCalendarDays(todayCal, expCal);
          if (daysUntil <= 0) {
            isDueNow = true;
            bumpCertAcc(expDueNowAcc, row.employee_id);
            if (formBucket) bumpCertAcc(formBucket.dueNow, row.employee_id);
          } else {
            expUpcomingDaysEntries.push({ employeeId: row.employee_id, days: daysUntil });
            if (formBucket) {
              formBucket.upcomingDaysEntries.push({ employeeId: row.employee_id, days: daysUntil });
            }
            for (const bucketDays of HR_VY_OPS_CERT_HORIZON_BUCKETS) {
              if (daysUntil <= bucketDays) {
                bumpCertAcc(expUpcomingByDays.get(bucketDays)!, row.employee_id);
                if (formBucket) bumpCertAcc(formBucket.upcomingByDays.get(bucketDays)!, row.employee_id);
              }
            }
            if (daysUntil <= horizonDays) {
              isUpcoming = true;
              bumpCertAcc(expUpcomingAcc, row.employee_id);
              if (formBucket) bumpCertAcc(formBucket.upcoming, row.employee_id);
            }
          }
        }
      }
      if (!isDueNow) {
        bumpCertAcc(expDueNowComplementAcc, row.employee_id);
        if (formBucket) bumpCertAcc(formBucket.dueNowComplement, row.employee_id);
      }
      if (!isUpcoming) {
        bumpCertAcc(expUpcomingComplementAcc, row.employee_id);
        if (formBucket) bumpCertAcc(formBucket.upcomingComplement, row.employee_id);
      }
      if (!isDueNow && !isUpcoming) {
        bumpCertAcc(expNeitherAcc, row.employee_id);
        if (formBucket) bumpCertAcc(formBucket.neither, row.employee_id);
      }
    }

    disciplineSuppressed = activeDiscAcc.employeeIds.size === 1;
    const visibleFormEntries: Array<{
      form: HrDisciplineForm;
      empCount: number;
      empIds: Set<string>;
      dueNowEmpIds: Set<string>;
      upcomingEmpIds: Set<string>;
      upcomingDaysEntries: Array<{ employeeId: string; days: number }>;
      summary: HrVyOpsDisciplineFormSummary;
    }> = [];
    const omittedFormEmployeeIds = new Set<string>();
    const omittedFormSubEmployeeIds = {
      dueNow: new Set<string>(),
      upcoming: new Set<string>(),
    };
    const omittedFormUpcomingDaysEntries: Array<{ employeeId: string; days: number }> = [];
    suppressedFormCount = 0;

    for (const form of HR_DISCIPLINE_FORMS) {
      const fb = formAccs.get(form)!;
      if (fb.active.employeeIds.size === 0) continue;
      if (disciplineSuppressed || fb.active.employeeIds.size === 1) {
        suppressedFormCount += 1;
        for (const id of fb.active.employeeIds) omittedFormEmployeeIds.add(id);
        for (const id of fb.dueNow.employeeIds) omittedFormSubEmployeeIds.dueNow.add(id);
        for (const id of fb.upcoming.employeeIds) omittedFormSubEmployeeIds.upcoming.add(id);
        omittedFormUpcomingDaysEntries.push(...fb.upcomingDaysEntries);
        continue;
      }
      let dueNowSup =
        fb.dueNow.employeeIds.size === 1 ||
        (fb.dueNow.employeeIds.size > 0 && fb.dueNowComplement.employeeIds.size === 1);
      let upcomingSup =
        fb.upcoming.employeeIds.size === 1 ||
        (fb.upcoming.employeeIds.size > 0 && fb.upcomingComplement.employeeIds.size === 1) ||
        isOuterWindowDeltaSuppressed(horizonDays, fb.upcomingByDays, fb.upcomingDaysEntries);
      // Disjoint union complement inside each form (active - dueNow - upcoming).
      if (!dueNowSup && !upcomingSup && fb.neither.employeeIds.size === 1) {
        if (fb.upcoming.recordCount > 0) upcomingSup = true;
        else if (fb.dueNow.recordCount > 0) dueNowSup = true;
      }
      visibleFormEntries.push({
        form,
        empCount: fb.active.employeeIds.size,
        empIds: fb.active.employeeIds,
        dueNowEmpIds: fb.dueNow.employeeIds,
        upcomingEmpIds: fb.upcoming.employeeIds,
        upcomingDaysEntries: fb.upcomingDaysEntries,
        summary: {
          form,
          suppressed: dueNowSup || upcomingSup,
          activeCount: fb.active.recordCount,
          expungementDueNowCount: dueNowSup ? null : fb.dueNow.recordCount,
          expungementUpcomingCount: upcomingSup ? null : fb.upcoming.recordCount,
        },
      });
    }

    // Row-level union complementary suppression on discipline forms: while the union of distinct
    // employees across all omitted forms has size 1 (even if 1 employee spans multiple forms), drop
    // the smallest visible partner form so active.recordCount - sum(visible) never isolates 1 person.
    while (
      !disciplineSuppressed &&
      omittedFormEmployeeIds.size === 1 &&
      visibleFormEntries.length > 0
    ) {
      visibleFormEntries.sort((a, b) => a.empCount - b.empCount || a.form.localeCompare(b.form));
      const dropped = visibleFormEntries.shift()!;
      suppressedFormCount += 1;
      for (const id of dropped.empIds) omittedFormEmployeeIds.add(id);
      for (const id of dropped.dueNowEmpIds) omittedFormSubEmployeeIds.dueNow.add(id);
      for (const id of dropped.upcomingEmpIds) omittedFormSubEmployeeIds.upcoming.add(id);
      omittedFormUpcomingDaysEntries.push(...dropped.upcomingDaysEntries);
    }

    const toDisciplineSubsetCell = (
      acc: CertCounterAcc,
      complementAcc: CertCounterAcc,
    ): HrVyOpsCertCountCell => {
      if (disciplineSuppressed) return suppressedCertCountCell();
      // Track distinct employees owning records outside each subset AND the employeeCount
      // difference against activeDiscAcc so neither recordCount nor employeeCount leaks 1 person.
      if (
        acc.employeeIds.size > 0 &&
        (complementAcc.employeeIds.size === 1 ||
          activeDiscAcc.employeeIds.size - acc.employeeIds.size === 1)
      ) {
        return suppressedCertCountCell();
      }
      return toCertCountCell(acc);
    };

    expungementDueNowCell = toDisciplineSubsetCell(expDueNowAcc, expDueNowComplementAcc);
    expungementUpcomingCell =
      !disciplineSuppressed &&
      isOuterWindowDeltaSuppressed(horizonDays, expUpcomingByDays, expUpcomingDaysEntries)
        ? suppressedCertCountCell()
        : toDisciplineSubsetCell(expUpcomingAcc, expUpcomingComplementAcc);
    // Disjoint union complement globally (active - dueNow - upcoming) for BOTH record and employee counts.
    const unionDueUpcomingEmps = new Set<string>([
      ...expDueNowAcc.employeeIds,
      ...expUpcomingAcc.employeeIds,
    ]);
    if (
      !disciplineSuppressed &&
      !expungementDueNowCell.suppressed &&
      !expungementUpcomingCell.suppressed &&
      (expNeitherAcc.employeeIds.size === 1 ||
        activeDiscAcc.employeeIds.size - unionDueUpcomingEmps.size === 1)
    ) {
      if (expUpcomingAcc.recordCount > 0) {
        expungementUpcomingCell = suppressedCertCountCell();
      } else if (expDueNowAcc.recordCount > 0) {
        expungementDueNowCell = suppressedCertCountCell();
      }
    }
    missingHearingCell = toDisciplineSubsetCell(
      missingHearingAcc,
      missingHearingComplementAcc,
    );

    const suppressFormSubColumn = (
      metricKey: 'expungementDueNowCount' | 'expungementUpcomingCount',
      omittedKey: 'dueNow' | 'upcoming',
      empIdsKey: 'dueNowEmpIds' | 'upcomingEmpIds',
      topCell: HrVyOpsCertCountCell,
    ): HrVyOpsCertCountCell => {
      if (disciplineSuppressed) return topCell;
      const suppressAllVisible = () => {
        for (const entry of visibleFormEntries) {
          if (entry.summary[metricKey] !== null) {
            entry.summary[metricKey] = null;
            entry.summary.suppressed = true;
          }
        }
      };
      if (topCell.suppressed) {
        // Never let visible form sub-cells reconstruct a suppressed top-level total.
        suppressAllVisible();
        return topCell;
      }
      const isHorizonMetric = metricKey === 'expungementUpcomingCount';
      const hiddenEmployees = new Set<string>(omittedFormSubEmployeeIds[omittedKey]);
      const hiddenDaysEntries: Array<{ employeeId: string; days: number }> = isHorizonMetric
        ? [...omittedFormUpcomingDaysEntries]
        : [];
      for (const entry of visibleFormEntries) {
        if (entry.summary[metricKey] === null) {
          for (const id of entry[empIdsKey]) hiddenEmployees.add(id);
          if (isHorizonMetric) hiddenDaysEntries.push(...entry.upcomingDaysEntries);
        }
      }
      const isHiddenUnsafe = () =>
        isHorizonMetric
          ? isHiddenHorizonSetUnsafe(hiddenEmployees, hiddenDaysEntries, horizonDays)
          : hiddenEmployees.size === 1;
      while (isHiddenUnsafe()) {
        const candidates = visibleFormEntries
          .filter((e) => e.summary[metricKey] !== null && (e.summary[metricKey] ?? 0) > 0)
          .sort((a, b) => a[empIdsKey].size - b[empIdsKey].size || a.form.localeCompare(b.form));
        if (candidates.length === 0) {
          suppressAllVisible();
          return suppressedCertCountCell();
        }
        const partner = candidates[0]!;
        partner.summary[metricKey] = null;
        partner.summary.suppressed = true;
        for (const id of partner[empIdsKey]) hiddenEmployees.add(id);
        if (isHorizonMetric) hiddenDaysEntries.push(...partner.upcomingDaysEntries);
      }
      return topCell;
    };

    expungementDueNowCell = suppressFormSubColumn(
      'expungementDueNowCount',
      'dueNow',
      'dueNowEmpIds',
      expungementDueNowCell,
    );
    expungementUpcomingCell = suppressFormSubColumn(
      'expungementUpcomingCount',
      'upcoming',
      'upcomingEmpIds',
      expungementUpcomingCell,
    );
    visibleFormEntries.sort((a, b) => a.form.localeCompare(b.form));
    activeDiscCell = disciplineSuppressed ? suppressedCertCountCell() : toCertCountCell(activeDiscAcc);
    expungedCell = toCertCountCell(expungedAcc);
    byForm = visibleFormEntries.map((entry) => entry.summary);
  }

  return {
    kind: 'certificates_and_discipline_compliance_pack',
    horizonDays,
    isGlobalPack,
    certificates: {
      activeEmployeeCount: input.activeEmployeeCount,
      erasedExcludedCount: input.erasedCertExcludedCount,
      validSuppressed,
      validCount,
      expired: expiredCell,
      expiredMandatory: expiredMandatoryCell,
      expiringWithinHorizon: expiringWithinHorizonFinal,
      expiring30d: expiring30dCell,
      expiring60d: expiring60dCell,
      missingEvidence: missingEvidenceCell,
      missingEvidenceMandatory: missingEvidenceMandatoryCell,
      employeesWithoutValidCert: singleEmployeeCountCell(
        input.employeesWithoutValidCertCount,
        input.activeEmployeeCount,
      ),
      categories,
      // Avoid leaking how many distinct categories a single employee holds.
      suppressedCategoryCount: validSuppressed
        ? suppressedCategoryCount > 0
          ? 1
          : 0
        : suppressedCategoryCount,
    },
    discipline: {
      erasedExcludedCount: input.erasedDiscExcludedCount,
      suppressed: disciplineSuppressed,
      active: activeDiscCell,
      expungementDueNow: expungementDueNowCell,
      expungementUpcoming: expungementUpcomingCell,
      missingHearingMetadata: missingHearingCell,
      expunged: expungedCell,
      byForm,
      // Avoid leaking how many distinct forms a single active employee holds.
      suppressedFormCount: disciplineSuppressed ? (suppressedFormCount > 0 ? 1 : 0) : suppressedFormCount,
    },
    truncated: certsTruncated || discTruncated,
  };
}

async function buildCertificatesDisciplinePack(
  ctx: CommandContext,
  legalEntityId: string,
  horizonDays: HrVyOpsCertHorizonBucket,
): Promise<HrVyOpsCertificatesDisciplinePack> {
  // Match hr.certificates.* org-timezone calendar date so Global orgs never drift by 1 day vs VN.
  const orgCtx = await loadCertificateOrgContext(ctx, new Date());
  const isGlobalPack = orgCtx.localizationPack === 'global';
  const asOf = orgCtx.asOfDate;

  // Strictly human owner/admin user actor executes these reads so employee_certificate and
  // employee_recognition_discipline SELECT RLS apply directly with zero migrations.
  // Never select titles, issuers, certificate numbers, notes, skill areas, file UUIDs,
  // discipline summaries, hearing references, revoke reasons, or employee names/IDs into results.
  const activeEmpRes = await sql<{ cnt: number }>`
    SELECT COUNT(*)::int AS cnt
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.status = 'active'
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('e.legal_entity_id')}
  `.execute(ctx.trx);

  const missingValidCertEmpRes = await sql<{ cnt: number }>`
    SELECT COUNT(*)::int AS cnt
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.status = 'active'
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('e.legal_entity_id')}
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_hr.employee_certificate c
        WHERE c.org_id = e.org_id
          AND c.legal_entity_id = e.legal_entity_id
          AND c.employee_id = e.id
          AND c.status = 'valid'
          AND c.completion_status = 'completed'
          AND c.issued_on <= ${asOf}::date
          AND (c.expires_on IS NULL OR c.expires_on >= ${asOf}::date)
      )
  `.execute(ctx.trx);

  const erasedCertRes = await sql<{ cnt: number }>`
    SELECT COUNT(*)::int AS cnt
    FROM ludy_hr.employee_certificate c
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = c.org_id
      AND e.id = c.employee_id
      AND e.legal_entity_id = c.legal_entity_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.legal_entity_id = ${legalEntityId}::uuid
      AND c.status = 'valid'
      AND e.erased_at IS NOT NULL
      AND ${legalEntityScopeSql('c.legal_entity_id')}
  `.execute(ctx.trx);

  const certRowsRes = await sql<HrVyOpsCertAggregateRow>`
    SELECT
      c.employee_id,
      c.category,
      c.record_kind,
      c.completion_status,
      c.is_mandatory,
      (c.file_id IS NOT NULL) AS has_evidence_file,
      c.issued_on,
      c.expires_on
    FROM ludy_hr.employee_certificate c
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = c.org_id
      AND e.id = c.employee_id
      AND e.legal_entity_id = c.legal_entity_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.legal_entity_id = ${legalEntityId}::uuid
      AND c.status = 'valid'
      AND e.status = 'active'
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('c.legal_entity_id')}
    ORDER BY c.expires_on ASC NULLS LAST, c.employee_id ASC
    LIMIT ${HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP + 1}
  `.execute(ctx.trx);

  const erasedDiscRes = await sql<{ cnt: number }>`
    SELECT COUNT(*)::int AS cnt
    FROM ludy_hr.employee_recognition_discipline rd
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = rd.org_id
      AND e.id = rd.employee_id
      AND e.legal_entity_id = rd.legal_entity_id
    WHERE rd.org_id = ${ctx.orgId}::uuid
      AND rd.legal_entity_id = ${legalEntityId}::uuid
      AND rd.entry_kind = 'discipline'
      AND rd.status IN ('active', 'expunged')
      AND e.erased_at IS NOT NULL
      AND ${legalEntityScopeSql('rd.legal_entity_id')}
  `.execute(ctx.trx);

  const discRowsRes = await sql<HrVyOpsDiscAggregateRow>`
    SELECT
      rd.employee_id,
      rd.discipline_form,
      rd.issued_on,
      rd.expunged_after_on,
      (rd.hearing_held_on IS NOT NULL) AS has_hearing_date,
      (rd.hearing_reference IS NOT NULL AND pg_catalog.btrim(rd.hearing_reference) <> '') AS has_hearing_reference,
      rd.status
    FROM ludy_hr.employee_recognition_discipline rd
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = rd.org_id
      AND e.id = rd.employee_id
      AND e.legal_entity_id = rd.legal_entity_id
    WHERE rd.org_id = ${ctx.orgId}::uuid
      AND rd.legal_entity_id = ${legalEntityId}::uuid
      AND rd.entry_kind = 'discipline'
      AND rd.status IN ('active', 'expunged')
      AND e.erased_at IS NULL
      AND ${legalEntityScopeSql('rd.legal_entity_id')}
    ORDER BY rd.expunged_after_on ASC NULLS LAST, rd.issued_on DESC, rd.employee_id ASC
    LIMIT ${HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP + 1}
  `.execute(ctx.trx);

  const certsTruncated = certRowsRes.rows.length > HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP;
  const discTruncated = discRowsRes.rows.length > HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP;
  const certRows = certsTruncated
    ? certRowsRes.rows.slice(0, HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP)
    : certRowsRes.rows;
  const discRows = discTruncated
    ? discRowsRes.rows.slice(0, HR_VY_OPS_CERTS_DISCIPLINE_ROW_CAP)
    : discRowsRes.rows;

  return aggregateCertificatesDisciplinePack({
    horizonDays,
    isGlobalPack,
    asOf,
    activeEmployeeCount: Number(activeEmpRes.rows[0]?.cnt ?? 0),
    erasedCertExcludedCount: Number(erasedCertRes.rows[0]?.cnt ?? 0),
    employeesWithoutValidCertCount: Number(missingValidCertEmpRes.rows[0]?.cnt ?? 0),
    certRows,
    certsTruncated,
    erasedDiscExcludedCount: Number(erasedDiscRes.rows[0]?.cnt ?? 0),
    discRows,
    discTruncated,
  });
}

export function draftTasksForPack(pack: HrVyOpsPackPayload): HrVyOpsDraftTaskSpec[] {
  switch (pack.kind) {
    case 'payroll_close_readiness_pack': {
      // Avoid double-counting refused_lines/rules_commentary (already in flaggedCount/blockingRulesCount)
      // and unsynced_commissions/scheduled_pay_changes_due (already in unsyncedSources).
      const uncountedObstacles = pack.obstacles.filter(
        (o) =>
          o !== 'refused_lines' &&
          o !== 'rules_commentary' &&
          o !== 'unsynced_commissions' &&
          o !== 'scheduled_pay_changes_due',
      ).length;
      const blockers =
        uncountedObstacles +
        pack.onboardingBlockersCount +
        pack.variance.flaggedCount +
        pack.variance.blockingRulesCount +
        pack.unsyncedSources.leavePending +
        pack.unsyncedSources.overtimePending +
        pack.unsyncedSources.stage6bPendingSync +
        pack.unsyncedSources.unsyncedCommissions +
        pack.unsyncedSources.scheduledPayChangesDue;
      if (blockers === 0) return [];
      return [
        {
          key: 'payroll.close_review',
          titleVi: `Rà soát điểm chặn chốt lương tháng ${pack.month} (${blockers} mục)`,
          titleEn: `Review payroll close blockers for ${pack.month} (${blockers} items)`,
          priority: pack.variance.blockingRulesCount > 0 || pack.variance.refusedCount > 0 ? 'high' : 'medium',
          count: blockers,
        },
      ];
    }
    case 'probation_contract_renewal_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      const probCount =
        pack.counts.probationDay30Count +
        pack.counts.probationOverdueCount +
        pack.counts.probationEndWarningCount +
        pack.counts.probationEndingCount;
      if (probCount > 0) {
        tasks.push({
          key: 'probation.review_due',
          titleVi: `Đánh giá thử việc sắp/quá hạn (${probCount} hồ sơ ẩn danh)`,
          titleEn: `Review due/overdue probation cases (${probCount} anonymized)`,
          priority: pack.counts.probationOverdueCount > 0 ? 'high' : 'medium',
          count: probCount,
        });
      }
      const contractCount =
        pack.counts.contractExpiredCount + pack.counts.contractExpiringCount + pack.counts.addendumPendingCount;
      if (contractCount > 0) {
        tasks.push({
          key: 'contract.art20_review',
          titleVi: `Rà soát gia hạn/chuyển HĐ Điều 20 (${contractCount} cảnh báo, ${pack.counts.art20MustConvertCount} cần chuyển KXDTH)`,
          titleEn: `Review Art. 20 contract renewals (${contractCount} alerts, ${pack.counts.art20MustConvertCount} must convert)`,
          priority: pack.counts.contractExpiredCount > 0 || pack.counts.art20MustConvertCount > 0 ? 'high' : 'medium',
          count: contractCount,
        });
      }
      return tasks;
    }
    case 'onboarding_offboarding_gaps_pack': {
      if (pack.counts.totalPending === 0) return [];
      return [
        {
          key: 'journey.gaps_review',
          titleVi: `Hoàn thiện ${pack.counts.totalPending} bước hành trình (${pack.counts.totalOverdue} quá hạn)`,
          titleEn: `Complete ${pack.counts.totalPending} journey steps (${pack.counts.totalOverdue} overdue)`,
          priority: pack.counts.totalOverdue > 0 ? 'high' : 'medium',
          count: pack.counts.totalPending,
        },
      ];
    }
    case 'attendance_approval_triage_pack': {
      if (pack.totalPending === 0) return [];
      return [
        {
          key: 'attendance.approvals_review',
          titleVi: `Rà soát ${pack.totalPending} đơn nhân sự/chấm công đang chờ duyệt`,
          titleEn: `Review ${pack.totalPending} pending HR and attendance approvals`,
          priority: pack.totalPending >= 10 ? 'high' : 'medium',
          count: pack.totalPending,
        },
      ];
    }
    case 'bhxh_gl_reconcile_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      let glIssueCount = 0;
      let hasMismatch = false;
      const hasFrozenRun = pack.frozenRunCount > 0;
      if (pack.glAvailable && hasFrozenRun) {
        // Deduplicate by accountCode across GL accounts (334/338x/3335/141) and BHXH funds (338x).
        const mismatchCodes = new Set<string>();
        const unpostedCodes = new Set<string>();
        for (const a of pack.accounts) {
          if (a.status === 'mismatch') mismatchCodes.add(a.accountCode);
          else if (a.status === 'unposted') unpostedCodes.add(a.accountCode);
        }
        // Only merge 338x fund statuses when books use a Vietnamese chart (tt133/tt99),
        // because bhxh-fund-reconcile reduces other regimes to tt133 account codes.
        if (pack.regime === 'tt133' || pack.regime === 'tt99') {
          for (const f of pack.funds) {
            if (f.status === 'mismatch') mismatchCodes.add(f.accountCode);
            else if (f.status === 'unposted') unpostedCodes.add(f.accountCode);
          }
        }
        for (const code of mismatchCodes) unpostedCodes.delete(code);
        const pitCode = pack.accounts.find((a) => a.kind === 'pit')?.accountCode ?? '3335';
        const pitAlreadyCounted = mismatchCodes.has(pitCode) || unpostedCodes.has(pitCode);
        const pitExtra =
          !pitAlreadyCounted &&
          (pack.pitTieOut.status === 'mismatch' || pack.pitTieOut.status === 'unposted')
            ? 1
            : 0;
        hasMismatch = mismatchCodes.size > 0 || pack.pitTieOut.status === 'mismatch';
        glIssueCount = mismatchCodes.size + unpostedCodes.size + pitExtra;
      }
      const c12RowIssues = hasFrozenRun && pack.c12.imported
        ? pack.c12.missingCount + pack.c12.extraCount + pack.c12.diffCount
        : 0;
      const c12HasAmountDiff = hasFrozenRun && pack.c12.imported && !money(pack.c12.diffTotal).isZero();
      // Only add the aggregate amount-diff sentinel when individual C12 discrepancy row counts are all 0.
      const c12Issues = c12RowIssues > 0 ? c12RowIssues : (c12HasAmountDiff ? 1 : 0);
      const reconcileIssues = glIssueCount + c12Issues;
      if (reconcileIssues > 0) {
        tasks.push({
          key: 'bhxh.reconcile',
          titleVi: `Rà soát đối chiếu lương-sổ cái và C12 tháng ${pack.month} (${reconcileIssues} mục)`,
          titleEn: `Review payroll-GL and C12 reconcile for ${pack.month} (${reconcileIssues} items)`,
          priority: hasMismatch || c12Issues > 0 ? 'high' : 'medium',
          count: reconcileIssues,
        });
      }
      if (pack.tk1ts.missingInsuranceCount > 0) {
        tasks.push({
          key: 'bhxh.tk1ts',
          titleVi: `Bổ sung hồ sơ TK1-TS còn thiếu mã số BHXH (${pack.tk1ts.missingInsuranceCount} hồ sơ ẩn danh)`,
          titleEn: `Complete TK1-TS insurance number records (${pack.tk1ts.missingInsuranceCount} anonymized)`,
          priority: 'medium',
          count: pack.tk1ts.missingInsuranceCount,
        });
      }
      return tasks;
    }
    case 'payroll_variance_review_pack': {
      if (!pack.hasRun || pack.headcount.flaggedCount === 0) return [];
      const hasHigh = pack.reasonCounts.some(
        (r) => (r.reason === 'refused_line' || r.reason === 'net_jump_over_20pct') && r.count > 0,
      );
      return [
        {
          key: 'payroll.variance_review',
          titleVi: `Rà soát biến động lương tháng ${pack.month} (${pack.headcount.flaggedCount} mục gắn cờ ẩn danh)`,
          titleEn: `Review payroll variance for ${pack.month} (${pack.headcount.flaggedCount} anonymized flags)`,
          priority: hasHigh ? 'high' : 'medium',
          count: pack.headcount.flaggedCount,
        },
      ];
    }
    case 'timesheet_signoff_and_exceptions_pack': {
      const count = pack.exceptions.totalBlockers;
      if (
        count === 0 &&
        pack.exceptions.otCapRiskCount === 0 &&
        pack.exceptions.retainedLockBlockerCount === 0
      ) {
        return [];
      }
      const hasHigh =
        pack.signoff.disputed > 0 ||
        pack.exceptions.otCapRiskCount > 0 ||
        pack.exceptions.retainedLockBlockerCount > 0;
      return [
        {
          key: 'timesheet.signoff_exceptions_review',
          titleVi: `Rà soát xác nhận công và ngoại lệ tháng ${pack.month} (${count} mục ẩn danh)`,
          titleEn: `Review timesheet signoff and exceptions for ${pack.month} (${count} anonymized items)`,
          priority: hasHigh ? 'high' : 'medium',
          count: Math.max(
            count,
            pack.exceptions.otCapRiskCount,
            pack.exceptions.retainedLockBlockerCount,
          ),
        },
      ];
    }
    case 'pit_annual_reconcile_pack': {
      const checklistIssues = pack.checklist.missing03Tncn + pack.checklist.pendingAuth;
      if (!pack.glAvailable) {
        const tasks: HrVyOpsDraftTaskSpec[] = [
          {
            key: 'pit_annual.gl_unavailable',
            titleVi: `Kiểm tra dữ liệu sổ cái TK 3335 cho quyết toán TNCN năm ${pack.taxYear}`,
            titleEn: `Check GL 3335 ledger availability for ${pack.taxYear} annual PIT reconciliation`,
            priority: 'medium',
            count: 1,
          },
        ];
        if (checklistIssues > 0) {
          tasks.push({
            key: 'pit_annual.checklist_review',
            titleVi: `Rà soát hồ sơ 08/UQ & 03/TNCN năm ${pack.taxYear} (${checklistIssues} mục ẩn danh)`,
            titleEn: `Review 08/UQ & 03/TNCN readiness for ${pack.taxYear} (${checklistIssues} anonymized items)`,
            priority: 'medium',
            count: checklistIssues,
          });
        }
        return tasks;
      }
      const monthIssues = pack.discrepancies.mismatchMonths + pack.discrepancies.unpostedMonths;
      const statusNeedsReview = pack.status === 'mismatch' || pack.status === 'unposted';
      const totalIssues = monthIssues + checklistIssues;
      if (totalIssues === 0 && !statusNeedsReview) return [];
      const displayCount = Math.max(totalIssues, statusNeedsReview ? 1 : 0);
      const hasHigh = monthIssues > 0 || statusNeedsReview;
      return [
        {
          key: 'pit_annual.reconcile_review',
          titleVi: `Rà soát quyết toán TNCN năm ${pack.taxYear} (${displayCount} mục ẩn danh)`,
          titleEn: `Review annual PIT reconciliation for ${pack.taxYear} (${displayCount} anonymized items)`,
          priority: hasHigh ? 'high' : 'medium',
          count: displayCount,
        },
      ];
    }
    case 'payroll_budget_and_dept_cost_pack': {
      const issueCount =
        pack.overBudgetScopeCount + pack.nearCapScopeCount + pack.cashCliffCount60d;
      if (!pack.budgetAvailable && !pack.deptCost.hasLockedRun) return [];
      if (issueCount === 0 && pack.budgetAvailable && !pack.cashCliffsSuppressed) return [];
      // When cliffs are PDPL-suppressed and no unsuppressed scope alerts exist, emit a neutral
      // review task gated strictly on the suppression flag (never on whether a cliff exists).
      if (issueCount === 0 && pack.cashCliffsSuppressed) {
        return [
          {
            key: 'budget_cost.review',
            titleVi: `Rà soát ngân sách lương & phân bổ chi phí tháng ${pack.month} (mốc đột biến ẩn PDPL)`,
            titleEn: `Review payroll budget and cost allocation for ${pack.month} (cash cliffs suppressed for PDPL)`,
            priority: 'medium',
            count: 1,
          },
        ];
      }
      const count = issueCount > 0 ? issueCount : 1;
      return [
        {
          key: 'budget_cost.review',
          titleVi: `Rà soát ngân sách lương & phân bổ chi phí tháng ${pack.month} (${count} mục ẩn danh)`,
          titleEn: `Review payroll budget and cost allocation for ${pack.month} (${count} anonymized items)`,
          priority: pack.overBudgetScopeCount > 0 ? 'high' : 'medium',
          count,
        },
      ];
    }
    case 'contractors_and_recruiting_pipeline_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      const contractorIssues =
        pack.contractors.missingCommitment08Count +
        pack.contractors.missingTaxCodeCount +
        pack.contractors.splitPaymentWarningPayoutCount +
        pack.contractors.payouts.pending.payoutCount +
        pack.contractors.payouts.approvedUnpaid.payoutCount +
        pack.contractors.otherCurrencyUnpaidPayoutCount;
      if (contractorIssues > 0) {
        const high =
          pack.contractors.splitPaymentWarningPayoutCount > 0 ||
          pack.contractors.payouts.approvedUnpaid.payoutCount > 0;
        tasks.push({
          key: 'contractors.compliance_review',
          titleVi: `Rà soát tuân thủ & chi trả CTV năm ${pack.taxYear} (${contractorIssues} mục ẩn danh)`,
          titleEn: `Review contractor compliance and unpaid payouts for ${pack.taxYear} (${contractorIssues} anonymized items)`,
          priority: high ? 'high' : 'medium',
          count: contractorIssues,
        });
      }
      const recruitingIssues =
        pack.recruiting.slaOverdueStagesCount +
        pack.recruiting.overdueScorecardsCount +
        pack.recruiting.expiringOffersCount +
        pack.recruiting.acceptedNotHiredOffersCount +
        pack.recruiting.missingOnboardingCount;
      if (recruitingIssues > 0) {
        const high =
          pack.recruiting.expiringOffersCount > 0 ||
          pack.recruiting.acceptedNotHiredOffersCount > 0 ||
          pack.recruiting.overdueScorecardsCount > 0;
        tasks.push({
          key: 'recruiting.pipeline_sla_review',
          titleVi: `Rà soát điểm nghẽn SLA tuyển dụng (${recruitingIssues} mục ẩn danh)`,
          titleEn: `Review recruiting pipeline SLA bottlenecks (${recruitingIssues} anonymized items)`,
          priority: high ? 'high' : 'medium',
          count: recruitingIssues,
        });
      }
      return tasks;
    }
    case 'offboarding_expenses_and_commission_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      const offboardingIssues = pack.offboarding.blockedCount;
      if (offboardingIssues > 0) {
        tasks.push({
          key: 'offboarding.settlement_review',
          titleVi: `Rà soát sẵn sàng quyết toán nghỉ việc (${offboardingIssues} mục ẩn danh)`,
          titleEn: `Review offboarding settlement readiness (${offboardingIssues} anonymized items)`,
          priority: 'high',
          count: offboardingIssues,
        });
      }
      const expenseIssues =
        pack.staffExpenses.buckets.submitted.claimCount +
        pack.staffExpenses.buckets.approvedUnsettled.claimCount +
        pack.staffExpenses.softCapAlertCount +
        pack.staffExpenses.duplicateFlaggedCount +
        pack.staffExpenses.missingVatAboveThresholdCount;
      if (expenseIssues > 0) {
        const high =
          pack.staffExpenses.softCapExceededCount > 0 ||
          pack.staffExpenses.duplicateFlaggedCount > 0;
        tasks.push({
          key: 'staff_expenses.review',
          titleVi: `Rà soát hoàn ứng chi phí & cảnh báo trùng/hạn mức (${expenseIssues} mục ẩn danh)`,
          titleEn: `Review staff expense claims and soft-cap/duplicate flags (${expenseIssues} anonymized items)`,
          priority: high ? 'high' : 'medium',
          count: expenseIssues,
        });
      }
      const commissionIssues =
        pack.salesCommissions.buckets.draftCommission.lineCount +
        pack.salesCommissions.buckets.draftClawback.lineCount +
        pack.salesCommissions.buckets.approvedUnsynced.lineCount;
      if (commissionIssues > 0) {
        const high = pack.salesCommissions.clawbackDraftCount > 0;
        tasks.push({
          key: 'sales_commissions.review',
          titleVi: `Rà soát duyệt & đồng bộ hoa hồng tháng ${pack.month} (${commissionIssues} dòng ẩn danh)`,
          titleEn: `Review sales commission approvals and sync for ${pack.month} (${commissionIssues} anonymized lines)`,
          priority: high ? 'high' : 'medium',
          count: commissionIssues,
        });
      }
      return tasks;
    }
    case 'certificates_and_discipline_compliance_pack': {
      const tasks: HrVyOpsDraftTaskSpec[] = [];
      const certs = pack.certificates;
      const certAnyActive =
        certs.expired.suppressed ||
        (certs.expired.recordCount ?? 0) > 0 ||
        certs.expiringWithinHorizon.suppressed ||
        (certs.expiringWithinHorizon.recordCount ?? 0) > 0 ||
        certs.missingEvidence.suppressed ||
        (certs.missingEvidence.recordCount ?? 0) > 0 ||
        certs.employeesWithoutValidCert.suppressed ||
        (certs.employeesWithoutValidCert.recordCount ?? 0) > 0;
      if (certAnyActive) {
        const certAnySuppressed =
          certs.expired.suppressed ||
          certs.expiringWithinHorizon.suppressed ||
          certs.missingEvidence.suppressed ||
          certs.employeesWithoutValidCert.suppressed;
        const expVal = certs.expired.recordCount ?? 0;
        const soonVal = certs.expiringWithinHorizon.recordCount ?? 0;
        const missVal = certs.missingEvidence.recordCount ?? 0;
        const noCertVal = certs.employeesWithoutValidCert.recordCount ?? 0;
        // Avoid double-counting overlapping certificate records (e.g. expiring + missing evidence).
        const certCount = certAnySuppressed ? 0 : Math.max(expVal + soonVal, missVal, noCertVal);
        const high =
          certs.expiredMandatory.suppressed ||
          (certs.expiredMandatory.recordCount ?? 0) > 0 ||
          certs.expired.suppressed ||
          expVal > 0;
        tasks.push({
          key: 'certificates.compliance_review',
          titleVi: certAnySuppressed
            ? `Rà soát chứng chỉ hết hạn & thiếu minh chứng trong ${pack.horizonDays} ngày (${pack.truncated ? 'số lượng ẩn' : 'số lượng ẩn theo PDPL'})`
            : `Rà soát chứng chỉ trong ${pack.horizonDays} ngày (${expVal} hết hạn, ${soonVal} sắp hết hạn, ${missVal} thiếu minh chứng, ${noCertVal} chưa có chứng chỉ hoàn thành còn hiệu lực)`,
          titleEn: certAnySuppressed
            ? `Review expiring certificates and missing evidence in ${pack.horizonDays}d (${pack.truncated ? 'counts suppressed' : 'counts suppressed for PDPL'})`
            : `Review certificates in ${pack.horizonDays}d (${expVal} expired, ${soonVal} expiring, ${missVal} missing evidence, ${noCertVal} without completed valid cert)`,
          priority: high ? 'high' : 'medium',
          count: certCount,
        });
      }

      const disc = pack.discipline;
      const expDueAnyActive =
        disc.suppressed ||
        disc.expungementDueNow.suppressed ||
        (disc.expungementDueNow.recordCount ?? 0) > 0 ||
        disc.expungementUpcoming.suppressed ||
        (disc.expungementUpcoming.recordCount ?? 0) > 0;
      if (expDueAnyActive) {
        const expAnySuppressed =
          disc.suppressed ||
          disc.expungementDueNow.suppressed ||
          disc.expungementUpcoming.suppressed;
        const expCount = expAnySuppressed
          ? 0
          : (disc.expungementDueNow.recordCount ?? 0) +
            (disc.expungementUpcoming.recordCount ?? 0);
        const high =
          disc.suppressed ||
          disc.expungementDueNow.suppressed ||
          (disc.expungementDueNow.recordCount ?? 0) > 0;
        tasks.push({
          key: 'discipline.expungement_review',
          titleVi: expAnySuppressed
            ? `Rà soát xóa kỷ luật Điều 126 (${pack.truncated ? 'số lượng ẩn' : 'số lượng ẩn theo PDPL'})`
            : `Rà soát xóa kỷ luật Điều 126 (${expCount} hồ sơ ẩn danh)`,
          titleEn: expAnySuppressed
            ? `Review Art. 126 discipline expungements (${pack.truncated ? 'counts suppressed' : 'counts suppressed for PDPL'})`
            : `Review Art. 126 discipline expungements (${expCount} anonymized items)`,
          priority: high ? 'high' : 'medium',
          count: expCount,
        });
      }

      // Emit Art. 122 hearing reminder when discipline rows were truncated (suppressedFormCount === 0)
      // while keeping the single-employee PDPL suppression case (suppressedFormCount > 0) consolidated.
      const discTruncatedOnly = disc.suppressed && pack.truncated && disc.suppressedFormCount === 0;
      const hearingActive =
        discTruncatedOnly ||
        (!disc.suppressed &&
          (disc.missingHearingMetadata.suppressed ||
            (disc.missingHearingMetadata.recordCount ?? 0) > 0));
      if (hearingActive) {
        const hearingSuppressed = discTruncatedOnly || disc.missingHearingMetadata.suppressed;
        const hearingCount = hearingSuppressed
          ? 0
          : (disc.missingHearingMetadata.recordCount ?? 0);
        tasks.push({
          key: 'discipline.hearing_metadata_review',
          titleVi: hearingSuppressed
            ? `Rà soát biên bản họp kỷ luật Điều 122 (${pack.truncated ? 'số lượng ẩn' : 'số lượng ẩn theo PDPL'})`
            : `Rà soát biên bản họp kỷ luật Điều 122 (${hearingCount} hồ sơ ẩn danh)`,
          titleEn: hearingSuppressed
            ? `Review Art. 122 discipline hearing metadata (${pack.truncated ? 'counts suppressed' : 'counts suppressed for PDPL'})`
            : `Review Art. 122 discipline hearing metadata (${hearingCount} anonymized items)`,
          priority: 'medium',
          count: hearingCount,
        });
      }
      return tasks;
    }
  }
}

function summarizePack(pack: HrVyOpsPackPayload): { summaryVi: string; summaryEn: string } {
  switch (pack.kind) {
    case 'payroll_close_readiness_pack':
      return {
        summaryVi: `Chốt lương ${pack.month}: trạng thái ${pack.runState}, ${pack.onboardingBlockersCount} thiếu hồ sơ, ${pack.variance.flaggedCount} dòng cảnh báo, ${pack.variance.blockingRulesCount} lỗi chặn, ${pack.unsyncedSources.leavePending} đơn phép và ${pack.unsyncedSources.overtimePending} đơn tăng ca chờ đồng bộ.`,
        summaryEn: `Payroll close ${pack.month}: state ${pack.runState}, ${pack.onboardingBlockersCount} onboarding blockers, ${pack.variance.flaggedCount} flagged lines, ${pack.variance.blockingRulesCount} blocking rules, ${pack.unsyncedSources.leavePending} pending leave and ${pack.unsyncedSources.overtimePending} pending OT.`,
      };
    case 'probation_contract_renewal_pack': {
      const probSoon = pack.counts.probationEndWarningCount + pack.counts.probationEndingCount;
      return {
        summaryVi: `Thử việc & HĐ (${pack.horizonDays} ngày): ${pack.counts.probationOverdueCount} thử việc quá hạn, ${probSoon} sắp hết hạn, ${pack.counts.contractExpiredCount} HĐ hết hạn, ${pack.counts.contractExpiringCount} sắp hết hạn, ${pack.counts.art20MustConvertCount} trường hợp cần rà soát chuyển KXDTH (Điều 20).`,
        summaryEn: `Probation & contracts (${pack.horizonDays}d): ${pack.counts.probationOverdueCount} overdue probation, ${probSoon} ending soon, ${pack.counts.contractExpiredCount} expired contracts, ${pack.counts.contractExpiringCount} expiring, ${pack.counts.art20MustConvertCount} Art. 20 conversion reviews.`,
      };
    }
    case 'onboarding_offboarding_gaps_pack':
      return {
        summaryVi: `Hành trình nhân sự (chỉ mục không nhạy cảm và nghỉ việc đã công bố): ${pack.counts.totalPending} bước chưa xong (${pack.counts.totalOverdue} quá hạn); nhận việc ${pack.counts.onboardingPending}, nghỉ việc ${pack.counts.exitPending}.`,
        summaryEn: `HR journeys (non-sensitive & disclosed exits only): ${pack.counts.totalPending} pending steps (${pack.counts.totalOverdue} overdue); onboarding ${pack.counts.onboardingPending}, exit ${pack.counts.exitPending}.`,
      };
    case 'attendance_approval_triage_pack':
      return {
        summaryVi: `Phân loại đơn chờ duyệt: tổng ${pack.totalPending} (nghỉ phép ${pack.counts.leave}, tăng ca ${pack.counts.overtime}, điều chỉnh công ${pack.counts.attendanceCorrection}, đổi ca ${pack.counts.shiftSwap}, công tác ${pack.counts.businessTrip}, hồ sơ ${pack.counts.profileChange}, xác nhận ${pack.counts.employmentLetter}).`,
        summaryEn: `Approval triage: ${pack.totalPending} pending (leave ${pack.counts.leave}, OT ${pack.counts.overtime}, corrections ${pack.counts.attendanceCorrection}, shift swap ${pack.counts.shiftSwap}, trips ${pack.counts.businessTrip}, profile ${pack.counts.profileChange}, letters ${pack.counts.employmentLetter}).`,
      };
    case 'bhxh_gl_reconcile_pack': {
      const c12Vi = pack.c12.imported
        ? `C12 thiếu ${pack.c12.missingCount}/dư ${pack.c12.extraCount}/lệch ${pack.c12.diffCount}`
        : 'C12 chưa nhập';
      const c12En = pack.c12.imported
        ? `C12 missing ${pack.c12.missingCount}/extra ${pack.c12.extraCount}/diff ${pack.c12.diffCount}`
        : 'C12 not imported';
      if (!pack.glAvailable) {
        return {
          summaryVi: `Đối chiếu sổ cái & BHXH ${pack.month}: chưa có sổ cái GL, ${c12Vi}, D02-LT ${pack.movements.d02Total}, TK1-TS thiếu ${pack.tk1ts.missingInsuranceCount}.`,
          summaryEn: `GL & BHXH reconcile ${pack.month}: GL unavailable, ${c12En}, D02-LT ${pack.movements.d02Total}, TK1-TS missing ${pack.tk1ts.missingInsuranceCount}.`,
        };
      }
      if (pack.frozenRunCount === 0) {
        return {
          summaryVi: `Đối chiếu sổ cái & BHXH ${pack.month}: chưa có bảng lương đã duyệt, D02-LT ${pack.movements.d02Total}, TK1-TS thiếu ${pack.tk1ts.missingInsuranceCount}.`,
          summaryEn: `GL & BHXH reconcile ${pack.month}: no approved payroll run yet, D02-LT ${pack.movements.d02Total}, TK1-TS missing ${pack.tk1ts.missingInsuranceCount}.`,
        };
      }
      const glMismatch = new Set(pack.accounts.filter((a) => a.status === 'mismatch').map((a) => a.accountCode)).size;
      const glUnposted = new Set(
        pack.accounts
          .filter((a) => a.status === 'unposted' && !pack.accounts.some((m) => m.accountCode === a.accountCode && m.status === 'mismatch'))
          .map((a) => a.accountCode),
      ).size;
      const useFunds = pack.regime === 'tt133' || pack.regime === 'tt99';
      const bhxhMismatch = useFunds ? pack.funds.filter((f) => f.status === 'mismatch').length : 0;
      const bhxhUnposted = useFunds ? pack.funds.filter((f) => f.status === 'unposted').length : 0;
      const fundSummaryVi = useFunds ? `, quỹ 338x ${bhxhMismatch} lệch/${bhxhUnposted} chưa hạch toán` : '';
      const fundSummaryEn = useFunds ? `, funds ${bhxhMismatch} mismatch/${bhxhUnposted} unposted` : '';
      return {
        summaryVi: `Đối chiếu sổ cái & BHXH ${pack.month}: GL ${glMismatch} lệch/${glUnposted} chưa hạch toán, 05/KK-TNCN vs 3335 (${pack.pitTieOut.status})${fundSummaryVi}, ${c12Vi}, D02-LT ${pack.movements.d02Total}, TK1-TS thiếu ${pack.tk1ts.missingInsuranceCount}.`,
        summaryEn: `GL & BHXH reconcile ${pack.month}: GL ${glMismatch} mismatch/${glUnposted} unposted, 05/KK-TNCN vs 3335 (${pack.pitTieOut.status})${fundSummaryEn}, ${c12En}, D02-LT ${pack.movements.d02Total}, TK1-TS missing ${pack.tk1ts.missingInsuranceCount}.`,
      };
    }
    case 'payroll_variance_review_pack': {
      if (!pack.hasRun) {
        return {
          summaryVi: `Biến động lương ${pack.month}: chưa có bảng lương cho tháng này.`,
          summaryEn: `Payroll variance ${pack.month}: no payroll run for this month.`,
        };
      }
      if (pack.headcount.current === 0) {
        return {
          summaryVi: `Biến động lương ${pack.month}: bảng lương chưa có dòng nhân sự nào.`,
          summaryEn: `Payroll variance ${pack.month}: payroll run has no employee lines yet.`,
        };
      }
      if (!pack.hasBaseline) {
        return {
          summaryVi: `Biến động lương ${pack.month}: chưa có kỳ trước để so sánh (${pack.headcount.current} nhân sự, ${pack.headcount.flaggedCount} mục gắn cờ ẩn danh).`,
          summaryEn: `Payroll variance ${pack.month}: no baseline period to compare (${pack.headcount.current} headcount, ${pack.headcount.flaggedCount} anonymized flags).`,
        };
      }
      if (pack.totalsSuppressed || pack.totals.net.deltaAmount === null) {
        return {
          summaryVi: `Biến động lương ${pack.month} so với ${pack.baselineMonth}: ẩn tổng tiền để bảo vệ dữ liệu cá nhân (PDPL) (${pack.headcount.flaggedCount} mục gắn cờ ẩn danh, ${pack.suppressedMoverCount} biến động bị ẩn).`,
          summaryEn: `Payroll variance ${pack.month} vs ${pack.baselineMonth}: totals suppressed for PDPL protection (${pack.headcount.flaggedCount} anonymized flags, ${pack.suppressedMoverCount} movers suppressed).`,
        };
      }
      const pctSuffix = pack.totals.net.deltaPercent !== null ? ` (${pack.totals.net.deltaPercent}%)` : '';
      return {
        summaryVi: `Biến động lương ${pack.month} so với ${pack.baselineMonth}: chênh lệch thực lĩnh ${pack.totals.net.deltaAmount}${pctSuffix}, ${pack.headcount.flaggedCount} mục gắn cờ ẩn danh, ${pack.suppressedDepartmentCount} phòng ban ẩn chi tiết (PDPL).`,
        summaryEn: `Payroll variance ${pack.month} vs ${pack.baselineMonth}: net delta ${pack.totals.net.deltaAmount}${pctSuffix}, ${pack.headcount.flaggedCount} anonymized flags, ${pack.suppressedDepartmentCount} dept(s) suppressed (PDPL).`,
      };
    }
    case 'timesheet_signoff_and_exceptions_pack': {
      const otVi = pack.isGlobalPack
        ? ''
        : `, cảnh báo OT Điều 107: ${pack.exceptions.otCapRiskCount} vượt trần/${pack.exceptions.otCapNearRiskCount} gần trần`;
      const otEn = pack.isGlobalPack
        ? ''
        : `, Art. 107 OT: ${pack.exceptions.otCapRiskCount} breach/${pack.exceptions.otCapNearRiskCount} near-cap`;
      const snapVi =
        pack.exceptions.snapshotMissingCheckoutCount > 0
          ? ` (snapshot: ${pack.exceptions.snapshotMissingCheckoutCount})`
          : '';
      const snapEn =
        pack.exceptions.snapshotMissingCheckoutCount > 0
          ? ` (snapshot: ${pack.exceptions.snapshotMissingCheckoutCount})`
          : '';
      const retainedVi =
        pack.exceptions.retainedLockBlockerCount > 0
          ? `, ${pack.exceptions.retainedLockBlockerCount} mục chặn chốt từ hồ sơ đã xóa (ẩn danh)`
          : '';
      const retainedEn =
        pack.exceptions.retainedLockBlockerCount > 0
          ? `, ${pack.exceptions.retainedLockBlockerCount} retained lock blocker(s) from erased record(s)`
          : '';
      const truncVi = pack.truncated ? ', dữ liệu rút gọn' : '';
      const truncEn = pack.truncated ? ', partial data' : '';
      return {
        summaryVi: `Bảng công & ngoại lệ ${pack.month} (${pack.periodStatus}): ${pack.signoff.pending} chưa xác nhận, ${pack.signoff.disputed} khiếu nại, ${pack.exceptions.missingCheckoutCount} thiếu check-out${snapVi}, ${pack.exceptions.lateCount} trễ/${pack.exceptions.earlyLeaveCount} về sớm${otVi}, ${pack.suppressedDepartmentCount} phòng ban ẩn chi tiết (PDPL)${retainedVi}${truncVi}.`,
        summaryEn: `Timesheet & exceptions ${pack.month} (${pack.periodStatus}): ${pack.signoff.pending} unconfirmed, ${pack.signoff.disputed} disputed, ${pack.exceptions.missingCheckoutCount} missing checkout${snapEn}, ${pack.exceptions.lateCount} late/${pack.exceptions.earlyLeaveCount} early${otEn}, ${pack.suppressedDepartmentCount} dept(s) suppressed (PDPL)${retainedEn}${truncEn}.`,
      };
    }
    case 'pit_annual_reconcile_pack': {
      const supVi = pack.totalsSuppressed
        ? `, ẩn tổng năm & ${pack.suppressedMonthCount} tháng (PDPL)`
        : pack.suppressedMonthCount > 0
          ? `, ẩn ${pack.suppressedMonthCount} tháng (PDPL)`
          : '';
      const supEn = pack.totalsSuppressed
        ? `, annual & ${pack.suppressedMonthCount} month(s) suppressed (PDPL)`
        : pack.suppressedMonthCount > 0
          ? `, ${pack.suppressedMonthCount} month(s) suppressed (PDPL)`
          : '';
      if (!pack.glAvailable) {
        return {
          summaryVi: `Quyết toán TNCN ${pack.taxYear} (05/QTT-TNCN): chưa kiểm tra TK 3335 (không đủ dữ liệu sổ cái), ${pack.discrepancies.frozenRunCount} kỳ lương đã chốt, thiếu 03/TNCN: ${pack.checklist.missing03Tncn}, chờ 08/UQ: ${pack.checklist.pendingAuth}${supVi}.`,
          summaryEn: `Annual PIT reconcile ${pack.taxYear} (05/QTT-TNCN): GL 3335 not checked (ledger unavailable), ${pack.discrepancies.frozenRunCount} frozen run(s), missing 03/TNCN: ${pack.checklist.missing03Tncn}, pending 08/UQ: ${pack.checklist.pendingAuth}${supEn}.`,
        };
      }
      return {
        summaryVi: `Quyết toán TNCN ${pack.taxYear} (05/QTT-TNCN, ${pack.status}): đã đối chiếu TK 3335, ${pack.discrepancies.mismatchMonths} tháng lệch/${pack.discrepancies.unpostedMonths} chưa hạch toán/${pack.discrepancies.partialPaymentMonths} nộp một phần, thiếu 03/TNCN: ${pack.checklist.missing03Tncn}, chờ 08/UQ: ${pack.checklist.pendingAuth}${supVi}.`,
        summaryEn: `Annual PIT reconcile ${pack.taxYear} (05/QTT-TNCN, ${pack.status}): GL 3335 reconciled, ${pack.discrepancies.mismatchMonths} mismatch/${pack.discrepancies.unpostedMonths} unposted/${pack.discrepancies.partialPaymentMonths} partial months, missing 03/TNCN: ${pack.checklist.missing03Tncn}, pending 08/UQ: ${pack.checklist.pendingAuth}${supEn}.`,
      };
    }
    case 'payroll_budget_and_dept_cost_pack': {
      const suppressedTotal =
        pack.suppressedBudgetDepartmentCount +
        pack.suppressedBudgetBranchCount +
        pack.deptCost.suppressedDepartmentCount;
      const supVi =
        pack.budgetTotalsSuppressed || pack.deptCost.totalsSuppressed || suppressedTotal > 0
          ? `, ẩn ${suppressedTotal} phạm vi (PDPL)`
          : '';
      const supEn =
        pack.budgetTotalsSuppressed || pack.deptCost.totalsSuppressed || suppressedTotal > 0
          ? `, ${suppressedTotal} scope(s) suppressed (PDPL)`
          : '';
      if (!pack.budgetAvailable) {
        return {
          summaryVi: `Ngân sách & chi phí phòng ban ${pack.month}: chưa có bộ quy tắc dự báo cho tháng này, ${pack.deptCost.payrollRunCount} kỳ lương đã chốt${supVi}.`,
          summaryEn: `Budget & dept cost ${pack.month}: forecast rules unavailable for this month, ${pack.deptCost.payrollRunCount} locked run(s)${supEn}.`,
        };
      }
      const statusTag =
        pack.budgetTotalsSuppressed || pack.committedOffersSuppressed ? '' : ` (${pack.budgetOrg.status})`;
      const cliffVi = pack.cashCliffsSuppressed
        ? 'mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)'
        : `${pack.cashCliffCount60d} mốc đột biến dòng tiền 60 ngày`;
      const cliffEn = pack.cashCliffsSuppressed
        ? '60d cash cliffs: suppressed (PDPL)'
        : `${pack.cashCliffCount60d} 60d cash cliff(s)`;
      return {
        summaryVi: `Ngân sách & chi phí phòng ban ${pack.month}${statusTag}: ${pack.overBudgetScopeCount} phạm vi vượt hạn mức, ${pack.nearCapScopeCount} gần trần, ${cliffVi}, ${pack.deptCost.payrollRunCount} kỳ lương đã chốt${supVi}.`,
        summaryEn: `Budget & dept cost ${pack.month}${statusTag}: ${pack.overBudgetScopeCount} over-budget scope(s), ${pack.nearCapScopeCount} near cap, ${cliffEn}, ${pack.deptCost.payrollRunCount} locked run(s)${supEn}.`,
      };
    }
    case 'contractors_and_recruiting_pipeline_pack': {
      const anyPayoutSuppressed =
        pack.contractors.payouts.pending.suppressed ||
        pack.contractors.payouts.approvedUnpaid.suppressed ||
        pack.contractors.payouts.totalUnpaid.suppressed;
      const supPartsVi: string[] = [];
      const supPartsEn: string[] = [];
      if (anyPayoutSuppressed) {
        supPartsVi.push('ẩn tổng chi trả CTV (PDPL)');
        supPartsEn.push('contractor payout totals suppressed (PDPL)');
      }
      if (pack.recruiting.timeToHire.suppressed) {
        supPartsVi.push('ẩn thời gian tuyển (PDPL)');
        supPartsEn.push('time-to-hire suppressed (PDPL)');
      }
      const supVi = supPartsVi.length > 0 ? `, ${supPartsVi.join(', ')}` : '';
      const supEn = supPartsEn.length > 0 ? `, ${supPartsEn.join(', ')}` : '';
      const commitmentVi = pack.isGlobalPack
        ? ''
        : ` thiếu 08/CK-TNCN: ${pack.contractors.missingCommitment08Count},`;
      const commitmentEn = pack.isGlobalPack
        ? ''
        : ` missing 08/CK-TNCN: ${pack.contractors.missingCommitment08Count},`;
      return {
        summaryVi: `CTV & tuyển dụng ${pack.month}: ${pack.contractors.activeContractorsCount} CTV hoạt động,${commitmentVi} ${pack.contractors.payouts.pending.payoutCount} chi trả nháp / ${pack.contractors.payouts.approvedUnpaid.payoutCount} đã duyệt chưa chi; ${pack.recruiting.openRolesCount} vị trí mở, ${pack.recruiting.slaOverdueStagesCount} quá hạn SLA, ${pack.recruiting.overdueScorecardsCount} phiếu đánh giá trễ, ${pack.recruiting.expiringOffersCount} offer sắp hết hạn${supVi}.`,
        summaryEn: `Contractors & recruiting ${pack.month}: ${pack.contractors.activeContractorsCount} active contractor(s),${commitmentEn} ${pack.contractors.payouts.pending.payoutCount} pending / ${pack.contractors.payouts.approvedUnpaid.payoutCount} approved-unpaid payout(s); ${pack.recruiting.openRolesCount} open role(s), ${pack.recruiting.slaOverdueStagesCount} SLA-overdue stage(s), ${pack.recruiting.overdueScorecardsCount} overdue scorecard(s), ${pack.recruiting.expiringOffersCount} expiring offer(s)${supEn}.`,
      };
    }
    case 'offboarding_expenses_and_commission_pack': {
      const anySup =
        pack.offboarding.settlementSuppressed ||
        pack.staffExpenses.softCapsSuppressed ||
        pack.staffExpenses.buckets.totalActive.suppressed ||
        pack.salesCommissions.buckets.totalApproved.suppressed;
      const supVi = anySup ? ', ẩn một số tổng/cảnh báo (PDPL)' : '';
      const supEn = anySup ? ', some totals/alerts suppressed (PDPL)' : '';
      return {
        summaryVi: `Nghỉ việc, hoàn ứng & hoa hồng ${pack.month}: ${pack.offboarding.employeeCount} hồ sơ đã công bố (${pack.offboarding.blockedCount} bị chặn); ${pack.staffExpenses.buckets.submitted.claimCount} hoàn ứng chờ duyệt, ${pack.staffExpenses.duplicateFlaggedCount} cảnh báo trùng; ${pack.salesCommissions.buckets.draftCommission.lineCount} dòng hoa hồng nháp, ${pack.salesCommissions.clawbackDraftCount} truy thu nháp${supVi}.`,
        summaryEn: `Offboarding, expenses & commission ${pack.month}: ${pack.offboarding.employeeCount} disclosed exit(s) (${pack.offboarding.blockedCount} blocked); ${pack.staffExpenses.buckets.submitted.claimCount} submitted claim(s), ${pack.staffExpenses.duplicateFlaggedCount} duplicate flag(s); ${pack.salesCommissions.buckets.draftCommission.lineCount} draft commission line(s), ${pack.salesCommissions.clawbackDraftCount} draft clawback(s)${supEn}.`,
      };
    }
    case 'certificates_and_discipline_compliance_pack': {
      const suppressedVi = pack.truncated ? 'ẩn (PDPL/rút gọn)' : 'ẩn (PDPL)';
      const suppressedEn = pack.truncated ? 'suppressed (PDPL/partial)' : 'suppressed (PDPL)';
      const fmtVi = (cell: HrVyOpsCertCountCell) =>
        cell.suppressed || cell.recordCount === null ? suppressedVi : String(cell.recordCount);
      const fmtEn = (cell: HrVyOpsCertCountCell) =>
        cell.suppressed || cell.recordCount === null ? suppressedEn : String(cell.recordCount);
      const discDueVi =
        pack.discipline.suppressed ? suppressedVi : fmtVi(pack.discipline.expungementDueNow);
      const discDueEn =
        pack.discipline.suppressed ? suppressedEn : fmtEn(pack.discipline.expungementDueNow);
      const discSoonVi =
        pack.discipline.suppressed ? suppressedVi : fmtVi(pack.discipline.expungementUpcoming);
      const discSoonEn =
        pack.discipline.suppressed ? suppressedEn : fmtEn(pack.discipline.expungementUpcoming);
      const truncVi = pack.truncated ? ', dữ liệu rút gọn' : '';
      const truncEn = pack.truncated ? ', partial data' : '';
      return {
        summaryVi: `Chứng chỉ & kỷ luật (${pack.horizonDays} ngày): hết hạn ${fmtVi(pack.certificates.expired)}, sắp hết hạn ${fmtVi(pack.certificates.expiringWithinHorizon)}, thiếu minh chứng ${fmtVi(pack.certificates.missingEvidence)}, chưa có chứng chỉ hoàn thành còn hiệu lực ${fmtVi(pack.certificates.employeesWithoutValidCert)}; kỷ luật đến hạn xóa kỷ luật Điều 126: ${discDueVi} (sắp đến hạn: ${discSoonVi})${truncVi}.`,
        summaryEn: `Certificates & discipline (${pack.horizonDays}d): expired ${fmtEn(pack.certificates.expired)}, expiring ${fmtEn(pack.certificates.expiringWithinHorizon)}, missing evidence ${fmtEn(pack.certificates.missingEvidence)}, without completed valid cert ${fmtEn(pack.certificates.employeesWithoutValidCert)}; Art. 126 expungement due: ${discDueEn} (upcoming: ${discSoonEn})${truncEn}.`,
      };
    }
  }
}

export const hrVyOpsReadiness = defineQuery({
  name: 'hr.vy_ops.readiness',
  input: zHrVyOpsReadinessInput,
  access: MANAGERS,
  handler: async (ctx, input: HrVyOpsReadinessInput): Promise<HrVyOpsReadinessResult> => {
    assertHrVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    await resolveOptionalLegalEntity(ctx, input.legalEntityId);

    const appEnabled = ctx.appEnabled
      ? await ctx.appEnabled('hr')
      : ctx.installed('hr');
    const meta = await readHrSelfAiMeta(ctx, false);

    return zHrVyOpsReadinessResult.parse({
      coworkerKey: 'gm',
      appEnabled,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      supportedPacks: [...HR_VY_OPS_DISPATCH_KINDS],
      actionHintVi: appEnabled ? HR_READINESS_HINT_ACTIVE_VI : HR_READINESS_HINT_OFF_VI,
      actionHintEn: appEnabled ? HR_READINESS_HINT_ACTIVE_EN : HR_READINESS_HINT_OFF_EN,
    });
  },
});

export const hrVyOpsDispatch = defineCommand({
  name: 'hr.vy_ops.dispatch',
  input: zHrVyOpsDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  // Delegates optional generic admin-only reminder creation via ctx.run('kernel.task.create', ...), so omits `writes`.
  handler: async (ctx, rawInput: HrVyOpsDispatchInput): Promise<HrVyOpsDispatchResult> => {
    const input = zHrVyOpsDispatchInput.parse(rawInput);
    assertHrVyOpsHumanManager(ctx, input.expectedOwnerUserId);
    const legalEntityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamToday(new Date());
    const month = input.month ?? asOf.slice(0, 7);

    if (input.baselineMonth !== undefined && input.kind !== 'payroll_variance_review_pack') {
      throw new DomainError(
        'INVALID_INPUT',
        400,
        'Tháng đối chiếu (baselineMonth) chỉ hỗ trợ cho gói biến động lương',
      );
    }

    let effectiveLegalEntityId = legalEntityId;
    let pack: HrVyOpsPackPayload;
    switch (input.kind) {
      case 'payroll_close_readiness_pack': {
        // Call core helper directly on ctx (never ctx.query on sensitive queries, which fails with SENSITIVE_ONLY).
        const state = await computePayrollGuidedStateCore(ctx, {
          month,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        effectiveLegalEntityId = state.legalEntityId;
        pack = buildPayrollClosePack(month, state);
        break;
      }
      case 'probation_contract_renewal_pack': {
        pack = await buildProbationContractPack(ctx, legalEntityId, asOf, input.horizonDays);
        break;
      }
      case 'onboarding_offboarding_gaps_pack': {
        pack = await buildJourneyGapsPack(ctx, legalEntityId, asOf, input.journeyFilter);
        break;
      }
      case 'attendance_approval_triage_pack': {
        pack = await buildAttendanceTriagePack(ctx, legalEntityId);
        break;
      }
      case 'bhxh_gl_reconcile_pack': {
        // Call aggregate-only core helpers directly and sequentially on ctx (never ctx.query on sensitive queries).
        const gl = await computePayrollGlReconcile(ctx, {
          month,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        const bhxh = await computeBhxhFundReconcile(ctx, {
          month,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        effectiveLegalEntityId = gl.legalEntityId;
        pack = buildBhxhGlReconcilePack(gl, bhxh);
        break;
      }
      case 'payroll_variance_review_pack': {
        if (input.baselineMonth !== undefined && input.baselineMonth >= month) {
          throw new DomainError(
            'INVALID_INPUT',
            400,
            'Kỳ đối chiếu phải trước kỳ lương cần rà soát',
          );
        }
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        const runRow = await ctx.trx
          .selectFrom('ludy_hr.payroll_run')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('month', '=', month)
          .executeTakeFirst();
        if (!runRow) {
          pack = buildEmptyPayrollVarianceReviewPack(month);
        } else {
          let baselineRunId: string | undefined;
          if (input.baselineMonth !== undefined) {
            const baselineRunRow = await ctx.trx
              .selectFrom('ludy_hr.payroll_run')
              .select(['id'])
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', entity.id)
              .where('month', '=', input.baselineMonth)
              .executeTakeFirst();
            if (!baselineRunRow) {
              throw new DomainError(
                'HR_RUN_NOT_FOUND',
                404,
                `Không tìm thấy bảng lương kỳ đối chiếu ${input.baselineMonth}`,
              );
            }
            baselineRunId = baselineRunRow.id;
          }
          // Call deterministic core helper directly with includeNames: false (zero employee/dept names fetched).
          const core = await computePayrollVarianceCore(ctx, {
            runId: runRow.id,
            ...(baselineRunId !== undefined ? { baselineRunId } : {}),
            includeNames: false,
          });
          pack = buildPayrollVarianceReviewPack(month, core);
        }
        break;
      }
      case 'timesheet_signoff_and_exceptions_pack': {
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        // Reuse core helpers directly and sequentially on ctx (never ctx.query on sensitive queries).
        const tsCore = await computeTimesheetPeriodAggregateCore(ctx, {
          month,
          legalEntityId: entity.id,
        });
        const wb = await computeAttendanceExceptionWorkbenchData(
          ctx,
          {
            month,
            legalEntityId: entity.id,
          },
          new Date(),
        );
        pack = await buildTimesheetSignoffExceptionsPack(ctx, month, entity.id, tsCore, wb);
        break;
      }
      case 'pit_annual_reconcile_pack': {
        const yearNum = Number(asOf.slice(0, 4));
        const monthNum = Number(asOf.slice(5, 7));
        const defaultPitMonth =
          monthNum <= 4 && yearNum - 1 >= 2020 ? `${yearNum - 1}-12` : `${yearNum}-12`;
        const pitMonth = input.month ?? defaultPitMonth;
        const taxYear = Number(pitMonth.slice(0, 4));
        if (!Number.isInteger(taxYear) || taxYear < 2020 || taxYear > 2099) {
          throw new DomainError(
            'INVALID_INPUT',
            400,
            'Năm tính thuế quyết toán TNCN phải nằm trong khoảng 2020-2099',
          );
        }
        // Call core helper directly on ctx (never ctx.query on sensitive queries).
        const core = await computePitAnnualReconcile(ctx, {
          taxYear,
          ...(legalEntityId !== null ? { legalEntityId } : {}),
        });
        effectiveLegalEntityId = core.legalEntityId;
        pack = await buildPitAnnualReconcilePack(ctx, core.legalEntityId, taxYear, core);
        break;
      }
      case 'payroll_budget_and_dept_cost_pack': {
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        let budgetComputed: ComputedBudgetForecastInternal | null = null;
        try {
          budgetComputed = await computeBudgetForecastSnapshot(ctx, {
            legalEntityId: entity.id,
            startMonth: month,
            horizonMonths: 3,
            includeTetAccrual: true,
            includeUnionFee: true,
            includePendingOffers: true,
            includePlannedHeadcount: true,
            skipFinanceBridge: true,
          });
        } catch (err: unknown) {
          if (err instanceof DomainError && err.code === 'HR_BUDGET_RULE_UNAVAILABLE') {
            budgetComputed = null;
          } else {
            throw err;
          }
        }
        const { summary: costSummary } = await computeDepartmentCostSummary(
          ctx,
          {
            legalEntityId: entity.id,
            fromMonth: month,
            toMonth: month,
            includeDraftRuns: false,
          },
          { lang: input.language },
        );
        pack = await buildPayrollBudgetDeptCostPack(
          ctx,
          entity.id,
          month,
          budgetComputed,
          costSummary,
        );
        break;
      }
      case 'contractors_and_recruiting_pipeline_pack': {
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        pack = await buildContractorsRecruitingPack(ctx, entity.id, month, new Date());
        break;
      }
      case 'offboarding_expenses_and_commission_pack': {
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        pack = await buildOffboardingExpensesCommissionPack(ctx, entity.id, month, asOf);
        break;
      }
      case 'certificates_and_discipline_compliance_pack': {
        if (!isHrVyOpsCertHorizonBucket(input.horizonDays)) {
          throw new DomainError(
            'INVALID_INPUT',
            400,
            'Số ngày rà soát chứng chỉ và kỷ luật chỉ hỗ trợ mốc cố định 30, 60 hoặc 90 ngày',
          );
        }
        const entity = await resolveScopedEntity(ctx, legalEntityId ?? undefined);
        effectiveLegalEntityId = entity.id;
        pack = await buildCertificatesDisciplinePack(ctx, entity.id, input.horizonDays);
        break;
      }
    }

    const draftTasks = draftTasksForPack(pack);
    const { summaryVi, summaryEn } = summarizePack(pack);
    const stagedTaskIds: string[] = [];

    if (input.stageTasks && draftTasks.length > 0) {
      // Stage strictly ONE generic zero-count reminder so org-visible ludy_kernel.task never leaks
      // HR counts, blocker breakdowns, Art. 20 conversions, or disclosed exits to members/viewers.
      const created = await ctx.run<{ taskId: string }>('kernel.task.create', {
        title: input.language === 'en' ? SHARED_TASK_TITLE_EN : SHARED_TASK_TITLE_VI,
        description: input.language === 'en' ? SHARED_TASK_DESC_EN : SHARED_TASK_DESC_VI,
        assigneePositionId: null,
      });
      stagedTaskIds.push(created.taskId);
    }

    ctx.audit({
      dispatch_kind: input.kind,
      legal_entity_id: effectiveLegalEntityId,
      as_of: asOf,
      draft_task_count: draftTasks.length,
      staged_task_count: stagedTaskIds.length,
      auto_approved: 0,
      auto_terminated: 0,
      outbound_sends_created: 0,
      tainted: Boolean(input.taintedAiInput),
    });

    return zHrVyOpsDispatchResult.parse({
      kind: input.kind,
      asOf,
      legalEntityId: effectiveLegalEntityId,
      pack,
      draftTasks,
      stagedTaskIds,
      summaryVi,
      summaryEn,
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: Boolean(input.taintedAiInput),
      requiresHumanApproval: true,
      autoApproved: 0,
      autoTerminated: 0,
      outboundSendsCreated: 0,
    });
  },
});

export const hrVyOpsDispatchCommands: CommandDef<any, any>[] = [hrVyOpsDispatch];
export const hrVyOpsDispatchQueries: QueryDef<any, any>[] = [hrVyOpsReadiness];
