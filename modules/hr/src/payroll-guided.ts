// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 42 S42-1 (#12350): 3-Step Guided Payroll Run readiness aggregator,
// idempotent batch sync (`hr.payroll.guided.sync_all`), idempotent 3-channel payslip
// publish (`hr.payroll.guided.publish_payslips`), 4 deterministic llmCost: 0 Ly checks,
// and AI-off baseline brief / AI status queries for S42-2 (#12351).
//
// Security & architecture invariants:
// - Zero database migrations; zero `ctx.openMany` unsealing (boolean `*_sealed IS NOT NULL` only).
// - Enforces MANAGERS + `assertLegalEntityAllowed` + `legalEntityScopeSql` on every read/write.
// - Never writes raw salary figures, employee names, emails, bank numbers, or fingerprints to WORM `audit_event`.
// - Keeps R3 MFA-gated `hr.payroll.run.approve` completely separate from R2 external `publish_payslips`.
// - Acquires locks in canonical order (`lockOvertimeRun(periodMonth)` -> ascending carryover month ->
//   ascending `lockEmployeeErasure` -> row `FOR UPDATE`) to prevent AB-BA deadlocks.
import { sql } from 'kysely';
import { kernelManifest } from '@ludy/kernel';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  HR_GUIDED_ONBOARDING_BLOCKERS_MAX,
  HR_GUIDED_VARIANCE_ROWS_MAX,
  tableWrite,
  zHrPayrollGuidedAiStatusInput,
  zHrPayrollGuidedBriefAsk,
  zHrPayrollGuidedBriefAuditInput,
  zHrPayrollGuidedPublishPayslipsInput,
  zHrPayrollGuidedStateAsk,
  zHrPayrollGuidedSyncAllInput,
  type HrContractType,
  type HrEmployeeDocumentKind,
  type HrGuidedPayrollObstacle,
  type HrGuidedPayrollRunState,
  type HrGuidedPayrollStep,
  type HrGuidedSyncSource,
  type HrGuidedSyncStatus,
  type HrGuidedTimesheetState,
  type HrLineFlag,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedBriefAuditInput,
  type HrPayrollGuidedBriefResult,
  type HrPayrollGuidedDeterministicCheck,
  type HrPayrollGuidedFinalizeStep,
  type HrPayrollGuidedInputsStep,
  type HrPayrollGuidedOnboardingBlocker,
  type HrPayrollGuidedPublishPayslipsInput,
  type HrPayrollGuidedPublishPayslipsResult,
  type HrPayrollGuidedStateAsk,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllInput,
  type HrPayrollGuidedSyncAllResult,
  type HrPayrollGuidedSyncSourceResult,
  type HrPayrollGuidedVarianceRow,
  type HrPayrollGuidedVarianceStep,
  type HrPayrollVarianceHeadcount,
  type HrPayrollVarianceMetric,
  type HrPayrollVarianceTotals,
  type LocalizationPack,
  type PayrollSettlement,
} from '@ludy/kernel-contract';
import {
  PAYROLL_RULES,
  countCompletedCalendarMonths,
  formatPayrollAmount,
  listRulesUsed,
  money,
  payrollCurrencyMinorUnits,
  type DecimalValue,
  type RuleRef,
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
  countUnsyncedAttendancePayLinesCore,
  syncAttendancePayForDraftRunCore,
} from './attendance-pay.ts';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  userOf,
  vietnamDay,
  workPermitAlertsFor,
} from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { BRANCH_ALLOCATION_WRITE_COLUMNS, hrManifest } from './manifest.ts';
import { evaluateEmployeeCompleteness } from './onboarding-completeness.ts';
import {
  isoDate as iso,
  monthEnd,
  monthStart,
  termsInForceForMonth,
} from './payroll-dates.ts';
import {
  LINE_COLUMNS,
  LINE_UPDATE_COLUMNS,
  checksOf,
  computeDraftRunStalenessCore,
  employerName,
  failedChecks,
  fingerprintOf,
  formatSyncBhxhDays,
  formatSyncUnpaidDays,
  loadApprovedStage6bByEmployee,
  loadDueScheduledPayChangesForMonth,
  lockOvertimeRun,
  openDraftPayrollRunCore,
  parseInputs,
  peopleOf,
  readTenantPayrollPack,
  recalculateDraftPayrollRunCore,
  rulesOfLines,
  runNotFound,
  syncDraftPayrollCommissionsForRunCore,
  syncLeaveForDraftRunCore,
  syncOvertimeForDraftRunCore,
  syncStage6bForDraftRunCore,
  syncStage6bPatch,
  syncStage8cForDraftRunCore,
  type GuidedSyncStepCoreResult,
  type Stage6bApprovedSummary,
  type StoredLine,
} from './payroll-run.ts';
import { computePayrollVarianceCore } from './payroll-variance.ts';
import { loadPayslipChatState, notifyPayslipChatCore } from './payslip-chat.ts';
import { loadPayslipEmailRunState, sendPayslipEmailsCore } from './payslip-email.ts';
import { publishPayslipReceiptsCore } from './payslip-policy.ts';
import {
  acquireCommissionSyncLocksCore,
  reconcileCommissionCarryoversCore,
} from './sales-commission.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';

const CHECK_ALIAS_LIMIT = 20;
const GUIDED_BRIEF_EMPLOYEE_LIMIT = 80;
const GUIDED_BRIEF_DEPARTMENT_LIMIT = 40;

function hasVnStatutoryLeak(line: {
  employee_insurance: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  breakdown?: unknown;
  has_insurance_funds?: boolean | null | undefined;
  rules_used: unknown;
}): boolean {
  if (line.employee_insurance !== null && !money(line.employee_insurance).isZero()) return true;
  if (line.employer_insurance !== null && !money(line.employer_insurance).isZero()) return true;
  if (line.union_fee !== null && !money(line.union_fee).isZero()) return true;
  if (Array.isArray(line.rules_used) && line.rules_used.length > 0) return true;
  if (line.has_insurance_funds === true) return true;
  const funds = (line.breakdown as { insurance?: { funds?: unknown } } | null)?.insurance?.funds;
  if (Array.isArray(funds) && funds.length > 0) return true;
  return false;
}

interface PendingStage6bCounts {
  advance: number;
  retroPay: number;
  expenseReimbursement: number;
  offsetDeduction: number;
}

function shouldSyncStage6bField(
  fromRequests: boolean | null | undefined,
  currentValue: string | null | undefined,
): boolean {
  return fromRequests === true || (fromRequests == null && money(currentValue ?? '0').isZero());
}

async function loadPendingStage6bByEmployee(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
): Promise<{
  byEmployee: Map<string, PendingStage6bCounts>;
  total: number;
}> {
  const [advLegacyRows, advInstRows, adjPendingRows, tripExpRows, staffExpRows] = await Promise.all(
    [
      // Legacy pre-installment approved salary advances (no installment rows), grouped per employee.
      ctx.trx
        .selectFrom('ludy_hr.salary_advance_request as r')
        .select(['r.employee_id', sql<number>`COUNT(*)::int`.as('n')])
        .where('r.org_id', '=', ctx.orgId)
        .where('r.legal_entity_id', '=', legalEntityId)
        .where('r.month', '=', month)
        .where('r.status', '=', 'approved')
        .where('r.payroll_run_id', 'is', null)
        .where(legalEntityScopeSql('r.legal_entity_id'))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('ludy_hr.salary_advance_installment as i')
                .select('i.id')
                .whereRef('i.org_id', '=', 'r.org_id')
                .whereRef('i.request_id', '=', 'r.id'),
            ),
          ),
        )
        .groupBy('r.employee_id')
        .execute(),
      // Scheduled salary advance installments whose parent request is approved (mirrors loadApprovedStage6bByEmployee).
      ctx.trx
        .selectFrom('ludy_hr.salary_advance_installment as i')
        .innerJoin('ludy_hr.salary_advance_request as r', (j) =>
          j.onRef('r.org_id', '=', 'i.org_id').onRef('r.id', '=', 'i.request_id'),
        )
        .select(['i.employee_id', sql<number>`COUNT(*)::int`.as('n')])
        .where('i.org_id', '=', ctx.orgId)
        .where('i.legal_entity_id', '=', legalEntityId)
        .where('i.month', '=', month)
        .where('i.status', '=', 'scheduled')
        .where('i.payroll_run_id', 'is', null)
        .where('r.status', '=', 'approved')
        .where(legalEntityScopeSql('i.legal_entity_id'))
        .groupBy('i.employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_adjustment_item')
        .select(['employee_id', 'kind', sql<number>`COUNT(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('month', '=', month)
        .where('status', '=', 'approved')
        .where('payroll_run_id', 'is', null)
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy(['employee_id', 'kind'])
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.business_trip_expense')
        .select(['employee_id', sql<number>`COUNT(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('status', '=', 'approved')
        .where('settlement_mode', '=', 'payroll')
        .where('settlement_month', '=', month)
        .where('payroll_run_id', 'is', null)
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.staff_expense_claim')
        .select(['employee_id', sql<number>`COUNT(*)::int`.as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('status', '=', 'approved')
        .where('settlement_mode', '=', 'payroll_reimbursement')
        .where('settlement_month', '=', month)
        .where('payroll_run_id', 'is', null)
        .where(legalEntityScopeSql('legal_entity_id'))
        .groupBy('employee_id')
        .execute(),
    ],
  );

  const byEmployee = new Map<string, PendingStage6bCounts>();
  const ensure = (empId: string): PendingStage6bCounts => {
    let bucket = byEmployee.get(empId);
    if (!bucket) {
      bucket = { advance: 0, retroPay: 0, expenseReimbursement: 0, offsetDeduction: 0 };
      byEmployee.set(empId, bucket);
    }
    return bucket;
  };

  let total = 0;
  for (const row of advLegacyRows) {
    const n = Number(row.n);
    ensure(row.employee_id).advance += n;
    total += n;
  }
  for (const row of advInstRows) {
    const n = Number(row.n);
    ensure(row.employee_id).advance += n;
    total += n;
  }
  for (const row of adjPendingRows) {
    const n = Number(row.n);
    const bucket = ensure(row.employee_id);
    if (row.kind === 'retro_pay') bucket.retroPay += n;
    else bucket.offsetDeduction += n;
    total += n;
  }
  for (const row of tripExpRows) {
    const n = Number(row.n);
    ensure(row.employee_id).expenseReimbursement += n;
    total += n;
  }
  for (const row of staffExpRows) {
    const n = Number(row.n);
    ensure(row.employee_id).expenseReimbursement += n;
    total += n;
  }

  return { byEmployee, total };
}

function countUnsyncedLeaveForDraftPayLines(
  payLines: readonly { employee_id: string; inputs: unknown }[],
  draftLeaveEntries: readonly { employee_id: string; kind: string; days: string; approved: boolean }[],
  localizationPack: LocalizationPack,
): { unsyncedLeaveCount: number; overriddenLeaveMismatchCount: number } {
  let unsyncedLeaveCount = 0;
  let overriddenLeaveMismatchCount = 0;
  if (payLines.length === 0) {
    return { unsyncedLeaveCount, overriddenLeaveMismatchCount };
  }

  const unpaidByEmp = new Map<string, string>();
  const sicknessByEmp = new Map<string, string>();
  const maternityByEmp = new Map<string, string>();
  for (const entry of draftLeaveEntries) {
    if (entry.kind === 'unpaid_leave') {
      unpaidByEmp.set(entry.employee_id, formatSyncUnpaidDays(entry.days));
    } else if (localizationPack !== 'global' && entry.approved && entry.kind === 'sickness_bhxh') {
      sicknessByEmp.set(entry.employee_id, formatSyncBhxhDays(entry.days));
    } else if (localizationPack !== 'global' && entry.approved && entry.kind === 'maternity_bhxh') {
      maternityByEmp.set(entry.employee_id, formatSyncBhxhDays(entry.days));
    }
  }

  for (const line of payLines) {
    const parsedInputs = parseInputs(line.inputs);
    const ledgerUnpaid = unpaidByEmp.get(line.employee_id);
    // Matches `syncLeaveForDraftRunCore`: untouched/pre-deploy `false`/`'0'` lines lack `unpaidLeaveManualOverride`
    // and must still sync; explicit manual waivers (`unpaidLeaveManualOverride: true`) and non-zero edits are preserved.
    const hasManualUnpaidOverride =
      ledgerUnpaid !== undefined &&
      parsedInputs.unpaidLeaveFromLedger === false &&
      (parsedInputs.unpaidLeaveManualOverride === true ||
        !money(parsedInputs.unpaidLeaveDays).isZero()) &&
      !money(parsedInputs.unpaidLeaveDays).equals(money(ledgerUnpaid));
    const unpaidOutOfSync =
      (!hasManualUnpaidOverride &&
        ledgerUnpaid !== undefined &&
        !money(parsedInputs.unpaidLeaveDays).equals(money(ledgerUnpaid))) ||
      (ledgerUnpaid === undefined &&
        parsedInputs.unpaidLeaveFromLedger === true &&
        !money(parsedInputs.unpaidLeaveDays).isZero());

    const ledgerSick = sicknessByEmp.get(line.employee_id);
    // Mirrors `resolveBhxhTarget`: `sicknessBhxhFromLedger === false` (including `'0'`) is always preserved.
    const hasManualSickOverride =
      ledgerSick !== undefined && parsedInputs.sicknessBhxhFromLedger === false;
    const sickOutOfSync =
      (!hasManualSickOverride &&
        ledgerSick !== undefined &&
        !money(parsedInputs.sicknessBhxhDays).equals(money(ledgerSick))) ||
      (ledgerSick === undefined &&
        parsedInputs.sicknessBhxhFromLedger === true &&
        !money(parsedInputs.sicknessBhxhDays).isZero());

    const ledgerMat = maternityByEmp.get(line.employee_id);
    const hasManualMatOverride =
      ledgerMat !== undefined && parsedInputs.maternityBhxhFromLedger === false;
    const matOutOfSync =
      (!hasManualMatOverride &&
        ledgerMat !== undefined &&
        !money(parsedInputs.maternityBhxhDays).equals(money(ledgerMat))) ||
      (ledgerMat === undefined &&
        parsedInputs.maternityBhxhFromLedger === true &&
        !money(parsedInputs.maternityBhxhDays).isZero());

    if (unpaidOutOfSync || sickOutOfSync || matOutOfSync) {
      unsyncedLeaveCount += 1;
    }
    const hasOverriddenMismatch =
      hasManualUnpaidOverride ||
      (hasManualSickOverride &&
        ledgerSick !== undefined &&
        !money(parsedInputs.sicknessBhxhDays).equals(money(ledgerSick))) ||
      (hasManualMatOverride &&
        ledgerMat !== undefined &&
        !money(parsedInputs.maternityBhxhDays).equals(money(ledgerMat)));
    if (hasOverriddenMismatch) {
      overriddenLeaveMismatchCount += 1;
    }
  }

  return { unsyncedLeaveCount, overriddenLeaveMismatchCount };
}

const RECOVERABLE_FINANCE_CODES: ReadonlySet<string> = new Set([
  'MODULE_OFF',
  'FINANCE_LEDGER_UNCONFIGURED',
  'FINANCE_BOOKS_UNCONFIGURED',
  'PERIOD_TOO_LARGE',
  'NOT_FOUND',
  'QUERY_NOT_FOUND',
  'COMMAND_NOT_FOUND',
]);

const COMPLIANCE_CHECK_FLAGS: ReadonlySet<HrLineFlag> = new Set([
  'refused',
  'check_minimum_wage',
  'check_deduction_cap',
  'check_overtime_cap',
  'net_below_minimum',
  'fixed_term_months_missing',
]);

function safeMoney(raw: unknown): DecimalValue {
  if (raw === null || raw === undefined) return money(0);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return money(0);
    try {
      return money(String(raw));
    } catch {
      return money(0);
    }
  }
  if (typeof raw === 'string') {
    if (raw.trim() === '') return money(0);
    try {
      return money(raw);
    } catch {
      return money(0);
    }
  }
  return money(0);
}

function formatGuidedMoney(value: DecimalValue, minorUnits: number): string {
  return minorUnits > 2
    ? formatPayrollAmount(value, minorUnits)
    : value.toDecimalPlaces(2).toFixed();
}

function formatPercent(delta: DecimalValue, baseline: DecimalValue): string | null {
  if (baseline.isZero()) return null;
  return delta.div(baseline.abs()).times(100).toDecimalPlaces(1).toFixed(1);
}

function buildGuidedMetric(
  current: DecimalValue,
  baseline: DecimalValue,
  minorUnits: number,
): HrPayrollVarianceMetric {
  const delta = current.minus(baseline);
  return {
    current: formatGuidedMoney(current, minorUnits),
    baseline: formatGuidedMoney(baseline, minorUnits),
    deltaAmount: formatGuidedMoney(delta, minorUnits),
    deltaPercent: formatPercent(delta, baseline),
  };
}

function zeroVarianceTotals(): HrPayrollVarianceTotals {
  const zeroMetric = { current: '0', baseline: '0', deltaAmount: '0', deltaPercent: null };
  return {
    gross: { ...zeroMetric },
    net: { ...zeroMetric },
    employerCost: { ...zeroMetric },
    employeeInsurance: { ...zeroMetric },
    pit: { ...zeroMetric },
  };
}

function zeroVarianceHeadcount(): HrPayrollVarianceHeadcount {
  return {
    current: 0,
    baseline: 0,
    joiners: 0,
    leavers: 0,
    unchanged: 0,
    flaggedCount: 0,
  };
}

function mapGuidedSyncStepResult(
  source: HrGuidedSyncSource,
  res: GuidedSyncStepCoreResult,
): HrPayrollGuidedSyncSourceResult {
  if (res.updatedLines > 0) {
    return {
      source,
      status: 'synced',
      updatedLines: res.updatedLines,
      skippedManualOverrides: res.skippedManualOverrides,
    };
  }
  if (res.skippedManualOverrides > 0) {
    return {
      source,
      status: 'skipped',
      updatedLines: 0,
      skippedManualOverrides: res.skippedManualOverrides,
      messageCode: 'MANUAL_OVERRIDE_PRESERVED',
    };
  }
  return {
    source,
    status: 'empty',
    updatedLines: 0,
    skippedManualOverrides: 0,
  };
}

async function queryFinanceSettlementSafely(
  ctx: QueryContext,
  runId: string,
): Promise<PayrollSettlement | null> {
  if (!ctx.installed('finance')) return null;
  try {
    const res = await ctx.query<PayrollSettlement>('finance.payroll.settlement', { runId });
    if (res.status !== 'ok') return null;
    return res.value;
  } catch (error) {
    if (error instanceof DomainError && RECOVERABLE_FINANCE_CODES.has(error.code)) {
      return null;
    }
    throw error;
  }
}

export interface EvaluateGuidedPayrollChecksInput {
  localizationPack: LocalizationPack;
  currency?: string | undefined;
  runStatus: HrGuidedPayrollRunState;
  timesheetStatus?: HrGuidedTimesheetState | undefined;
  leavePending: number;
  overtimePending: number;
  stage6bPendingSync: number;
  unsyncedCommissions: number;
  scheduledPayChangesDue?: number | undefined;
  unsyncedLeaveCount?: number | undefined;
  unsyncedAttendancePayCount?: number | undefined;
  staleCount: number;
  onboardingBlockersTotal: number;
  onboardingBlockerEmployeeIds: readonly string[];
  varianceOutlierEmployeeIds: readonly string[];
  refusedCount: number;
  refusedEmployeeIds?: readonly string[] | undefined;
  blockingRulesCount: number;
  complianceFlaggedEmployeeIds: readonly string[];
  vnStatutoryLeakEmployeeIds?: readonly string[] | undefined;
  aliasByEmployeeId: ReadonlyMap<string, string>;
}

function aliasesFor(
  employeeIds: readonly string[],
  aliasByEmployeeId: ReadonlyMap<string, string>,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const empId of employeeIds) {
    const alias = aliasByEmployeeId.get(empId);
    if (!alias || seen.has(alias)) continue;
    seen.add(alias);
    out.push(alias);
    if (out.length >= CHECK_ALIAS_LIMIT) break;
  }
  return out;
}

/**
 * Pure deterministic Stage 42 Ly check evaluator (`llmCost: 0`).
 * Always emits all 4 check codes in canonical order using pseudonymized `E1..En` aliases
 * and localization-pack-aware summaries (zero VN statutory terminology on Global orgs).
 */
export function evaluateGuidedPayrollChecks(
  input: EvaluateGuidedPayrollChecksInput,
): HrPayrollGuidedDeterministicCheck[] {
  const isDraft = input.runStatus === 'draft';
  const isGlobal = input.localizationPack === 'global';
  const unlockedTimesheet =
    isDraft && (input.timesheetStatus === 'draft' || input.timesheetStatus === 'published') ? 1 : 0;
  const unsyncedLeave = isDraft ? (input.unsyncedLeaveCount ?? 0) : 0;
  const unsyncedAttendancePay = isDraft && !isGlobal ? (input.unsyncedAttendancePayCount ?? 0) : 0;
  const tracksCommissions =
    (input.currency ?? (isGlobal ? 'USD' : 'VND')).toUpperCase() === 'VND';
  const effectiveCommissions = tracksCommissions ? input.unsyncedCommissions : 0;
  const scheduledPayChangesDue =
    isDraft || input.runStatus === 'missing'
      ? Math.max(0, input.scheduledPayChangesDue ?? 0)
      : 0;
  const effectiveStale = isDraft ? input.staleCount : 0;
  const unsyncedCount =
    unlockedTimesheet +
    input.leavePending +
    input.overtimePending +
    input.stage6bPendingSync +
    effectiveCommissions +
    scheduledPayChangesDue +
    unsyncedLeave +
    unsyncedAttendancePay +
    effectiveStale;

  const globalCommissionsVi =
    effectiveCommissions > 0 ? `, hoa hồng chưa đồng bộ: ${effectiveCommissions}` : '';
  const globalCommissionsEn =
    effectiveCommissions > 0 ? `, unsynced commissions: ${effectiveCommissions}` : '';
  const scheduledPayVi =
    scheduledPayChangesDue > 0
      ? `, điều chỉnh lương đến hạn chưa áp dụng: ${scheduledPayChangesDue}`
      : '';
  const scheduledPayEn =
    scheduledPayChangesDue > 0
      ? `, due scheduled pay changes not applied: ${scheduledPayChangesDue}`
      : '';
  const unsyncedBlocksApproval =
    (isDraft && (effectiveCommissions > 0 || effectiveStale > 0)) || scheduledPayChangesDue > 0;
  const unsyncedCheck: HrPayrollGuidedDeterministicCheck = {
    code: 'guided_unsynced_inputs',
    severity: unsyncedBlocksApproval ? 'block' : unsyncedCount > 0 ? 'warn' : 'info',
    count: unsyncedCount,
    llmCost: 0,
    aliases: [],
    summaryVi:
      unsyncedCount === 0
        ? 'Các nguồn dữ liệu đầu vào đã đồng bộ đầy đủ với kỳ lương.'
        : isGlobal
          ? `Còn ${unsyncedCount} mục chờ duyệt hoặc chưa đồng bộ vào bảng lương (chấm công chưa khóa: ${unlockedTimesheet}, nghỉ phép chờ: ${input.leavePending}, nghỉ phép chưa đồng bộ: ${unsyncedLeave}, OT chờ: ${input.overtimePending}, tạm ứng/điều chỉnh: ${input.stage6bPendingSync}${globalCommissionsVi}${scheduledPayVi}, dòng cần tính lại: ${effectiveStale}).`
          : `Còn ${unsyncedCount} mục chờ duyệt hoặc chưa đồng bộ vào bảng lương (chấm công chưa khóa: ${unlockedTimesheet}, nghỉ phép chờ: ${input.leavePending}, nghỉ phép chưa đồng bộ: ${unsyncedLeave}, OT chờ: ${input.overtimePending}, tạm ứng/điều chỉnh: ${input.stage6bPendingSync}, thưởng/phụ cấp theo công: ${unsyncedAttendancePay}, hoa hồng chưa đồng bộ: ${effectiveCommissions}${scheduledPayVi}, dòng cần tính lại: ${effectiveStale}).`,
    summaryEn:
      unsyncedCount === 0
        ? 'All payroll input sources are synced for this pay run.'
        : isGlobal
          ? `${unsyncedCount} pending or unsynced payroll input item(s) remain (unlocked timesheet: ${unlockedTimesheet}, pending leave: ${input.leavePending}, unsynced leave: ${unsyncedLeave}, pending OT: ${input.overtimePending}, unlinked adjustments/advances: ${input.stage6bPendingSync}${globalCommissionsEn}${scheduledPayEn}, stale lines: ${effectiveStale}).`
          : `${unsyncedCount} pending or unsynced payroll input item(s) remain (unlocked timesheet: ${unlockedTimesheet}, pending leave: ${input.leavePending}, unsynced leave: ${unsyncedLeave}, pending OT: ${input.overtimePending}, unlinked adjustments/advances: ${input.stage6bPendingSync}, unsynced attendance pay: ${unsyncedAttendancePay}, unsynced commissions: ${effectiveCommissions}${scheduledPayEn}, stale lines: ${effectiveStale}).`,
  };

  const onboardingCheck: HrPayrollGuidedDeterministicCheck = {
    code: 'guided_onboarding_payroll_blockers',
    severity: input.onboardingBlockersTotal > 0 ? 'warn' : 'info',
    count: input.onboardingBlockersTotal,
    llmCost: 0,
    aliases: aliasesFor(input.onboardingBlockerEmployeeIds, input.aliasByEmployeeId),
    summaryVi:
      input.onboardingBlockersTotal === 0
        ? 'Tất cả nhân sự trong kỳ đã đủ thông tin hồ sơ phục vụ trả lương.'
        : isGlobal
          ? `${input.onboardingBlockersTotal} nhân sự còn thiếu thông tin hồ sơ trả lương (giấy tờ tùy thân, mã số thuế hoặc tài khoản ngân hàng/IBAN).`
          : `${input.onboardingBlockersTotal} nhân sự còn thiếu thông tin hồ sơ trả lương (CCCD/giấy tờ, MST, tài khoản ngân hàng hoặc mã BHXH bắt buộc).`,
    summaryEn:
      input.onboardingBlockersTotal === 0
        ? 'All active employees have complete payroll onboarding fields.'
        : isGlobal
          ? `${input.onboardingBlockersTotal} employee(s) are missing required payroll onboarding fields (government ID, tax ID, or bank/IBAN payout details).`
          : `${input.onboardingBlockersTotal} employee(s) are missing required payroll onboarding fields (national ID, tax ID, bank payout, or compulsory social insurance number).`,
  };

  const outlierCount = input.varianceOutlierEmployeeIds.length;
  const varianceCheck: HrPayrollGuidedDeterministicCheck = {
    code: 'guided_variance_outlier',
    severity: outlierCount > 0 ? 'warn' : 'info',
    count: outlierCount,
    llmCost: 0,
    aliases: aliasesFor(input.varianceOutlierEmployeeIds, input.aliasByEmployeeId),
    summaryVi:
      outlierCount === 0
        ? 'Không phát hiện biến động thực lĩnh từ 20% trở lên so với tháng trước.'
        : `${outlierCount} nhân sự có biến động thực lĩnh từ 20% trở lên so với kỳ trước hoặc có dòng lỗi cần kiểm tra.`,
    summaryEn:
      outlierCount === 0
        ? 'No net pay variance outliers >= 20% against the prior run.'
        : `${outlierCount} employee(s) show net pay variance >= 20% vs baseline or have a refused line to review.`,
  };

  const vnLeakEmpIds = isGlobal ? (input.vnStatutoryLeakEmployeeIds ?? []) : [];
  const refusedEmpIds = input.refusedEmployeeIds ?? [];
  const refusedEmpIdSet = new Set(refusedEmpIds);
  const effectiveRefusedCount = Math.max(0, input.refusedCount, refusedEmpIdSet.size);
  const nonRefusedComplianceIds = [
    ...new Set([...input.complianceFlaggedEmployeeIds, ...vnLeakEmpIds]),
  ].filter((id) => !refusedEmpIdSet.has(id));
  const complianceAliasesIds = [...new Set([...refusedEmpIds, ...nonRefusedComplianceIds])];
  const complianceCount =
    effectiveRefusedCount + input.blockingRulesCount + nonRefusedComplianceIds.length;
  const complianceBlocking =
    effectiveRefusedCount > 0 || input.blockingRulesCount > 0 || vnLeakEmpIds.length > 0;
  const complianceCheck: HrPayrollGuidedDeterministicCheck = {
    code: 'guided_compliance_blockers',
    severity: complianceBlocking
      ? 'block'
      : nonRefusedComplianceIds.length > 0
        ? 'warn'
        : 'info',
    count: complianceCount,
    llmCost: 0,
    aliases: aliasesFor(complianceAliasesIds, input.aliasByEmployeeId),
    summaryVi:
      complianceCount === 0
        ? 'Không có cảnh báo tuân thủ hay dòng lương bị từ chối.'
        : isGlobal && vnLeakEmpIds.length > 0
          ? `Phát hiện ${effectiveRefusedCount} dòng từ chối tính, ${input.blockingRulesCount} quy tắc chờ xác nhận, ${vnLeakEmpIds.length} cảnh báo rò rỉ khoản trích theo quy định VN trên bảng lương Global và ${nonRefusedComplianceIds.length} nhân sự có cờ tuân thủ.`
          : `Phát hiện ${effectiveRefusedCount} dòng từ chối tính, ${input.blockingRulesCount} quy tắc chờ xác nhận và ${nonRefusedComplianceIds.length} nhân sự có cờ kiểm tra tuân thủ.`,
    summaryEn:
      complianceCount === 0
        ? 'No compliance blockers or refused payroll lines detected.'
        : isGlobal && vnLeakEmpIds.length > 0
          ? `Found ${effectiveRefusedCount} refused line(s), ${input.blockingRulesCount} unconfirmed blocking rule(s), ${vnLeakEmpIds.length} Global Mode VN statutory leak guard alert(s), and ${nonRefusedComplianceIds.length} employee(s) with compliance check flags.`
          : `Found ${effectiveRefusedCount} refused line(s), ${input.blockingRulesCount} unconfirmed blocking rule(s), and ${nonRefusedComplianceIds.length} employee(s) with compliance check flags.`,
  };

  return [unsyncedCheck, onboardingCheck, varianceCheck, complianceCheck];
}

function chooseRecommendedStep(args: {
  runStatus: HrGuidedPayrollRunState;
  headcount: number;
  staleCount: number;
  actionableStage6bPendingSync: number;
  unsyncedCommissions: number;
  scheduledPayChangesDue: number;
  unsyncedLeaveCount: number;
  unsyncedAttendancePayCount: number;
  onboardingBlockersTotal: number;
  refusedCount: number;
  blockingRulesCount: number;
  varianceOutlierCount: number;
  flaggedCount: number;
  overriddenLeaveMismatchCount: number;
}): HrGuidedPayrollStep {
  if (args.runStatus === 'missing') return 1;
  if (
    args.runStatus === 'approved' ||
    args.runStatus === 'paid' ||
    args.runStatus === 'closed'
  ) {
    return 3;
  }
  if (
    args.headcount === 0 ||
    args.staleCount > 0 ||
    args.actionableStage6bPendingSync > 0 ||
    args.unsyncedCommissions > 0 ||
    args.scheduledPayChangesDue > 0 ||
    args.unsyncedLeaveCount > 0 ||
    args.unsyncedAttendancePayCount > 0 ||
    args.onboardingBlockersTotal > 0
  ) {
    return 1;
  }
  if (
    args.refusedCount > 0 ||
    args.blockingRulesCount > 0 ||
    args.varianceOutlierCount > 0 ||
    args.flaggedCount > 0 ||
    args.overriddenLeaveMismatchCount > 0
  ) {
    return 2;
  }
  return 3;
}

interface GuidedBriefInternalMeta {
  aliasByEmployeeId: Map<string, string>;
  departmentIdByEmployeeId: Map<string, string | null>;
  allEmployeeNames: string[];
  allEmployeeIds: string[];
  unsyncedLeaveCount: number;
  unsyncedAttendancePayCount: number;
  actionableStage6bPendingSync: number;
  onboardingBlockerEmployeeIds: string[];
  onboardingMissingByEmployeeId: Map<string, string[]>;
  varianceOutlierEmployeeIds: string[];
  refusedEmployeeIds: string[];
  complianceFlaggedEmployeeIds: string[];
  vnStatutoryLeakEmployeeIds: string[];
  allBriefEmployees: Array<{
    employeeId: string;
    hasPayLine: boolean;
    currentGross: string;
    currentNet: string;
    priorNet: string | null;
    netVariancePct: string | null;
    isVarianceOutlier: boolean;
    complianceFlags: string[];
    vnStatutoryLeak: boolean;
    refused: boolean;
    reasons: string[];
  }>;
}

async function computePayrollGuidedStateWithMeta(
  ctx: QueryContext,
  rawInput: HrPayrollGuidedStateAsk,
): Promise<{
  state: HrPayrollGuidedStateResult;
  runMeta: HrPayrollGuidedInputsStep['run'];
  briefMeta: GuidedBriefInternalMeta;
}> {
  userOf(ctx.actor);
  const parsed = zHrPayrollGuidedStateAsk.parse(rawInput);

  let runRow:
    | {
        id: string;
        legal_entity_id: string;
        month: string;
        status: string;
        working_days: string;
        currency: string;
        localization_pack: string;
        approved_at: Date | string | null;
      }
    | undefined;
  let legalEntityId: string;
  let month: string;

  if (parsed.runId !== undefined) {
    runRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select([
        'id',
        'legal_entity_id',
        'month',
        'status',
        'working_days',
        'currency',
        'localization_pack',
        'approved_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.runId)
      .executeTakeFirst();
    if (!runRow) throw runNotFound();
    await assertLegalEntityAllowed(ctx, runRow.legal_entity_id);
    if (parsed.legalEntityId !== undefined && parsed.legalEntityId !== runRow.legal_entity_id) {
      throw runNotFound();
    }
    if (parsed.month !== undefined && parsed.month !== runRow.month) {
      throw runNotFound();
    }
    legalEntityId = runRow.legal_entity_id;
    month = runRow.month;
  } else {
    const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
    await assertLegalEntityAllowed(ctx, entity.id);
    legalEntityId = entity.id;
    month = parsed.month ?? vietnamDay(new Date()).slice(0, 7);
    runRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select([
        'id',
        'legal_entity_id',
        'month',
        'status',
        'working_days',
        'currency',
        'localization_pack',
        'approved_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst();
  }

  const [tenantPack, resolvedEmployerName] = await Promise.all([
    readTenantPayrollPack(ctx),
    employerName(ctx, legalEntityId),
  ]);

  const localizationPack: LocalizationPack =
    (runRow?.localization_pack as LocalizationPack | undefined) ?? tenantPack.localization_pack;
  const currency = runRow?.currency ?? tenantPack.base_currency;
  const minorUnits = payrollCurrencyMinorUnits(currency);
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const today = vietnamDay(new Date());

  // 1. Batch-load Step 1 source counts & presence-only employee onboarding columns (ZERO ctx.openMany).
  const [
    timesheetRow,
    leaveAggRows,
    otAggRows,
    pendingStage6b,
    allowanceAgg,
    attLogProbe,
    attPolicyProbe,
    globalRulesAgg,
    activeEmployees,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.leave_request')
      .select(['status', sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', 'in', ['approved', 'pending_l1', 'pending_final'])
      .where('start_on', '<=', mEnd)
      .where('end_on', '>=', mStart)
      .where(legalEntityScopeSql('legal_entity_id'))
      .groupBy('status')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select(['status', sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where('credit_to_comp_off', '=', false)
      .where('status', 'in', ['approved', 'pending_l1', 'pending_final'])
      .where(legalEntityScopeSql('legal_entity_id'))
      .groupBy('status')
      .execute(),
    loadPendingStage6bByEmployee(ctx, legalEntityId, month),
    ctx.trx
      .selectFrom('ludy_hr.recurring_allowance')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .where((eb) => eb.or([eb('effective_from', 'is', null), eb('effective_from', '<=', mEnd)]))
      .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>=', mStart)]))
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    localizationPack === 'vn'
      ? ctx.trx
          .selectFrom('ludy_hr.attendance_log')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('work_date', '>=', mStart)
          .where('work_date', '<=', mEnd)
          .where(legalEntityScopeSql('legal_entity_id'))
          .limit(1)
          .executeTakeFirst()
      : Promise.resolve(undefined),
    localizationPack === 'vn'
      ? ctx.trx
          .selectFrom('ludy_hr.attendance_bonus_policy')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('active', '=', true)
          .where((eb) => eb.or([eb('effective_from', 'is', null), eb('effective_from', '<=', mEnd)]))
          .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>=', mStart)]))
          .where(legalEntityScopeSql('legal_entity_id'))
          .limit(1)
          .executeTakeFirst()
      : Promise.resolve(undefined),
    ctx.trx
      .selectFrom('ludy_hr.global_deduction_rule')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('active', '=', true)
      .where('currency', '=', currency)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'display_name',
        'department_id',
        'status',
        'ended_on',
        'erased_at',
        'is_foreign',
        'work_permit_exempt',
        'work_permit_expires_on',
        'birth_date',
        'phone',
        'address',
        'emergency_contact',
        'bank_code',
        sql<boolean>`national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('erased_at', 'is', null)
      .where((eb) => eb.or([eb('ended_on', 'is', null), eb('ended_on', '>=', mStart)]))
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('display_name', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  let leaveApproved = 0;
  let leavePending = 0;
  for (const row of leaveAggRows) {
    if (row.status === 'approved') leaveApproved += Number(row.n);
    else leavePending += Number(row.n);
  }
  let overtimeApproved = 0;
  let overtimePending = 0;
  for (const row of otAggRows) {
    if (row.status === 'approved') overtimeApproved += Number(row.n);
    else overtimePending += Number(row.n);
  }

  const stage6bPendingByEmp = pendingStage6b.byEmployee;
  const stage6bPendingSync = pendingStage6b.total;
  const stage8cAllowances = Number(allowanceAgg?.n ?? 0);
  const attendancePayReady =
    localizationPack === 'vn' && (Boolean(attLogProbe) || Boolean(attPolicyProbe));
  const globalDeductionRulesCount = Number(globalRulesAgg?.n ?? 0);
  const timesheetStatus: HrGuidedTimesheetState = timesheetRow
    ? (timesheetRow.status as HrGuidedTimesheetState)
    : 'unopened';

  // 2. Evaluate Stage 41 onboarding payroll blockers without any `ctx.openMany` unsealing.
  // Only evaluate employees with employment terms in force during `month` (matching `peopleOf`),
  // so future hires starting in a later month never block the current month's Step 1.
  const activeEmployeeIds = activeEmployees.map((e) => e.id);
  const [empTermsRows, validDocRows] =
    activeEmployeeIds.length > 0
      ? await Promise.all([
          ctx.trx
            .selectFrom('ludy_hr.payroll_employment')
            .select([
              'id',
              'employee_id',
              'contract_type',
              'effective_from',
              'probation_end_on',
              'contract_end_on',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', activeEmployeeIds)
            .orderBy('effective_from', 'asc')
            .orderBy('id', 'asc')
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.employee_document')
            .select(['employee_id', 'document_kind'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', 'in', activeEmployeeIds)
            .where('erased_at', 'is', null)
            .where('status', '=', 'valid')
            .where((eb) => eb.or([eb('expires_on', 'is', null), eb('expires_on', '>=', today)]))
            .execute(),
        ])
      : [[], []];

  const termsAscByEmp = new Map<string, (typeof empTermsRows)[number][]>();
  for (const t of empTermsRows) {
    const list = termsAscByEmp.get(t.employee_id);
    if (list) list.push(t);
    else termsAscByEmp.set(t.employee_id, [t]);
  }
  const validDocsByEmp = new Map<string, Set<HrEmployeeDocumentKind>>();
  for (const doc of validDocRows) {
    let set = validDocsByEmp.get(doc.employee_id);
    if (!set) {
      set = new Set<HrEmployeeDocumentKind>();
      validDocsByEmp.set(doc.employee_id, set);
    }
    set.add(doc.document_kind as HrEmployeeDocumentKind);
  }

  const employeeMetaById = new Map(activeEmployees.map((e) => [e.id, e]));
  const allOnboardingBlockers: HrPayrollGuidedOnboardingBlocker[] = [];
  for (const emp of activeEmployees) {
    const empTerms = termsAscByEmp.get(emp.id) ?? [];
    const termForMonth = termsInForceForMonth(empTerms, month);
    if (!termForMonth) continue;
    const completeness = evaluateEmployeeCompleteness({
      localizationPack,
      erased: false,
      contractType: (termForMonth.contract_type as HrContractType | null) ?? null,
      hasBirthDate: emp.birth_date !== null,
      hasPhone: emp.phone !== null && emp.phone.trim().length > 0,
      hasAddress: emp.address !== null && emp.address.trim().length > 0,
      hasEmergencyContact: emp.emergency_contact !== null && emp.emergency_contact.trim().length > 0,
      hasNationalId: emp.has_national_id === true,
      hasTaxCode: emp.has_tax_code === true,
      hasInsuranceNumber: emp.has_insurance_number === true,
      hasBankCode: emp.bank_code !== null && emp.bank_code.trim().length > 0,
      hasBankAccount: emp.has_bank_account === true,
      validDocumentKinds: validDocsByEmp.get(emp.id) ?? new Set<HrEmployeeDocumentKind>(),
    });
    if (completeness.payrollBlockingMissing.length > 0) {
      allOnboardingBlockers.push({
        employeeId: emp.id,
        displayName: emp.display_name,
        payrollBlockingMissing: completeness.payrollBlockingMissing,
        completenessDone: completeness.completenessDone,
        completenessTotal: completeness.completenessTotal,
      });
    }
  }

  const onboardingBlockersTotal = allOnboardingBlockers.length;
  const onboardingBlockersTruncated =
    onboardingBlockersTotal > HR_GUIDED_ONBOARDING_BLOCKERS_MAX;
  const onboardingBlockers = allOnboardingBlockers.slice(0, HR_GUIDED_ONBOARDING_BLOCKERS_MAX);
  const onboardingBlockerIds = allOnboardingBlockers.map((b) => b.employeeId);

  // Helper matching `runApprove` (`payroll-run.ts:4166-4188`):
  // Count approved unsynced commissions strictly for paid employees on VND runs.
  async function countUnsyncedCommissionsForEmployees(
    paidEmployeeIds: readonly string[],
  ): Promise<number> {
    if (currency !== 'VND' || paidEmployeeIds.length === 0) return 0;
    const row = await ctx.trx
      .selectFrom('ludy_hr.commission_statement_line')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period_month', '=', month)
      .where('status', '=', 'approved')
      .where('payroll_run_id', 'is', null)
      .where('employee_id', 'in', [...paidEmployeeIds])
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst();
    return Number(row?.n ?? 0);
  }

  // 3. Fast path when no payroll run exists for `(legalEntityId, month)` yet.
  const dueScheduledPayChanges =
    !runRow || runRow.status === 'draft'
      ? await loadDueScheduledPayChangesForMonth(ctx, legalEntityId, month)
      : { count: 0, employeeIds: [] };
  const scheduledPayChangesDue = dueScheduledPayChanges.count;

  if (!runRow) {
    const eligiblePeople = currency === 'VND' ? await peopleOf(ctx, legalEntityId, month) : [];
    const unsyncedCommissions = await countUnsyncedCommissionsForEmployees(
      eligiblePeople.map((p) => p.employeeId),
    );
    const sources = {
      timesheetStatus,
      leaveApproved,
      leavePending,
      overtimeApproved,
      overtimePending,
      stage6bPendingSync,
      stage8cAllowances,
      attendancePayReady,
      unsyncedCommissions,
      scheduledPayChangesDue,
      globalDeductionRulesCount,
    };

    const aliasByEmployeeId = new Map<string, string>();
    allOnboardingBlockers.forEach((b, idx) => {
      aliasByEmployeeId.set(b.employeeId, `E${idx + 1}`);
    });
    const checks = evaluateGuidedPayrollChecks({
      localizationPack,
      currency,
      runStatus: 'missing',
      timesheetStatus,
      leavePending,
      overtimePending,
      stage6bPendingSync,
      unsyncedCommissions,
      scheduledPayChangesDue,
      unsyncedLeaveCount: 0,
      staleCount: 0,
      onboardingBlockersTotal,
      onboardingBlockerEmployeeIds: onboardingBlockerIds,
      varianceOutlierEmployeeIds: [],
      refusedCount: 0,
      refusedEmployeeIds: [],
      blockingRulesCount: 0,
      complianceFlaggedEmployeeIds: [],
      vnStatutoryLeakEmployeeIds: [],
      aliasByEmployeeId,
    });

    const runMeta: HrPayrollGuidedInputsStep['run'] = {
      runId: null,
      status: 'missing',
      month,
      currency,
      localizationPack,
      fingerprint: null,
      workingDays: HR_DEFAULT_WORKING_DAYS,
      approvable: false,
      obstacles: ['no_lines'],
      approvedAt: null,
      headcount: 0,
    };
    const inputsStep: HrPayrollGuidedInputsStep = {
      run: runMeta,
      sources,
      onboardingBlockers,
      onboardingBlockersTotal,
      onboardingBlockersTruncated,
    };

    const varianceStep: HrPayrollGuidedVarianceStep = {
      hasRun: false,
      baselineRunId: null,
      baselineMonth: null,
      totals: zeroVarianceTotals(),
      headcount: zeroVarianceHeadcount(),
      rows: [],
      totalRowCount: 0,
      truncated: false,
      checks,
    };

    const finalizeStep: HrPayrollGuidedFinalizeStep = {
      canApprove: false,
      requiresFlagAck: false,
      flaggedCount: 0,
      staleCount: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      payslips: {
        receipts: {
          eligibleCount: 0,
          publishedCount: 0,
          viewedCount: 0,
          confirmedCount: 0,
          disputedCount: 0,
        },
        email: {
          totalEligible: 0,
          readyToSend: 0,
          queued: 0,
          sent: 0,
          failed: 0,
          skippedNoEmail: 0,
        },
        chat: {
          enabledChannelsCount: 0,
          eligibleCount: 0,
          optedInCount: 0,
          notifiedCount: 0,
        },
      },
      payout: {
        showVietQr: localizationPack === 'vn' && currency === 'VND',
        payableCount: 0,
        bankReadyCount: 0,
        missingBankCount: 0,
        financeInstalled: ctx.installed('finance'),
        glPosted: false,
      },
    };

    const departmentIdByEmployeeId = new Map<string, string | null>();
    const allEmployeeNames: string[] = [];
    const allEmployeeIds: string[] = [];
    for (const emp of activeEmployees) {
      departmentIdByEmployeeId.set(emp.id, emp.department_id ?? null);
      if (emp.display_name) allEmployeeNames.push(emp.display_name);
      allEmployeeIds.push(emp.id);
    }
    const onboardingMissingByEmployeeId = new Map<string, string[]>();
    for (const b of allOnboardingBlockers) {
      onboardingMissingByEmployeeId.set(b.employeeId, [...b.payrollBlockingMissing]);
    }

    return {
      runMeta,
      briefMeta: {
        aliasByEmployeeId,
        departmentIdByEmployeeId,
        allEmployeeNames,
        allEmployeeIds,
        unsyncedLeaveCount: 0,
        unsyncedAttendancePayCount: 0,
        actionableStage6bPendingSync: stage6bPendingSync,
        onboardingBlockerEmployeeIds: onboardingBlockerIds,
        onboardingMissingByEmployeeId,
        varianceOutlierEmployeeIds: [],
        refusedEmployeeIds: [],
        complianceFlaggedEmployeeIds: [],
        vnStatutoryLeakEmployeeIds: [],
        allBriefEmployees: [],
      },
      state: {
        legalEntityId,
        employerName: resolvedEmployerName,
        month,
        recommendedStep: 1,
        inputs: inputsStep,
        variance: varianceStep,
        finalize: finalizeStep,
      },
    };
  }

  // 4. Run exists: load lines, variance, payslip channels, and finance settlement in parallel.
  const runStatus = runRow.status as HrGuidedPayrollRunState;
  const isDraft = runStatus === 'draft';
  const dedupePrefix = `payslip:${runRow.id}:%`;

  const [
    linesRaw,
    varianceCore,
    receiptRows,
    emailState,
    chatState,
    chatNotifiedRow,
    financeSettlement,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([...LINE_COLUMNS, 'breakdown'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', runRow.id)
      .execute(),
    computePayrollVarianceCore(ctx, { runId: runRow.id, includeNames: true }),
    ctx.trx
      .selectFrom('ludy_hr.payslip_receipt')
      .select(['status', 'viewed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', runRow.id)
      .execute(),
    loadPayslipEmailRunState(ctx, runRow.id),
    loadPayslipChatState(ctx.trx, ctx.orgId, runRow.id, false),
    ctx.trx
      .selectFrom('ludy_hr.chat_delivery')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'payslip_published')
      .where('dedupe_key', 'like', dedupePrefix)
      .where('status', 'in', ['queued', 'sending', 'sent'])
      .executeTakeFirst(),
    queryFinanceSettlementSafely(ctx, runRow.id),
  ]);

  const lines = linesRaw as (StoredLine & { breakdown: unknown })[];
  const payLines = lines.filter((l) => l.kind === 'pay');
  const payLineByEmp = new Map(payLines.map((l) => [l.employee_id, l]));
  const payLineEmployeeIds = [...new Set(payLines.map((l) => l.employee_id))];

  // Load Stage 6B summaries (proper signature: `(ctx, employeeIds, legalEntityId, month)`),
  // draft leave ledger entries (for unsynced leave detection), and baseline raw lines
  // (for exact unrounded `>= 20%` outlier check & >2-decimal currency precision like KWD).
  const [
    stage6bByEmployee,
    draftLeaveEntries,
    baselineRawLines,
    stalenessRes,
    unsyncedAttendancePayCount,
  ] = await Promise.all([
    isDraft && payLineEmployeeIds.length > 0
      ? loadApprovedStage6bByEmployee(ctx, payLineEmployeeIds, legalEntityId, month)
      : Promise.resolve(new Map<string, Stage6bApprovedSummary>()),
    isDraft && payLineEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', payLineEmployeeIds)
          .where('month', '=', month)
          .where('kind', 'in', ['unpaid_leave', 'sickness_bhxh', 'maternity_bhxh'])
          .execute()
      : Promise.resolve([]),
    varianceCore.baselineRun
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'employee_id',
            'status',
            'gross',
            'employee_insurance',
            'pit',
            'net',
            'employer_cost',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', '=', varianceCore.baselineRun.id)
          .execute()
      : Promise.resolve([]),
    isDraft
      ? computeDraftRunStalenessCore(
          ctx,
          {
            id: runRow.id,
            legal_entity_id: runRow.legal_entity_id,
            month: runRow.month,
            working_days: runRow.working_days,
            currency,
            localization_pack: localizationPack,
          },
          lines,
        )
      : Promise.resolve({ staleCount: 0, paidEmployeeIds: payLineEmployeeIds }),
    isDraft && localizationPack === 'vn' && payLines.length > 0
      ? countUnsyncedAttendancePayLinesCore(ctx, runRow.id)
      : Promise.resolve(0),
  ]);

  const staleCount = stalenessRes.staleCount;
  const unsyncedCommissions = await countUnsyncedCommissionsForEmployees(
    stalenessRes.paidEmployeeIds,
  );

  // Detect unsynced leave ledger entries on draft runs (respecting preserved manual overrides),
  // and count overridden lines whose value differs from the leave ledger so Step 2 review is recommended.
  const { unsyncedLeaveCount, overriddenLeaveMismatchCount } = isDraft
    ? countUnsyncedLeaveForDraftPayLines(payLines, draftLeaveEntries, localizationPack)
    : { unsyncedLeaveCount: 0, overriddenLeaveMismatchCount: 0 };

  // Load any employees present on `lines` that were not in `activeEmployees` (e.g. historical/erased).
  const missingMetaEmpIds = [
    ...new Set(lines.map((l) => l.employee_id).filter((id) => !employeeMetaById.has(id))),
  ];
  if (missingMetaEmpIds.length > 0) {
    const [extraEmps, extraTerms] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select([
          'id',
          'display_name',
          'department_id',
          'status',
          'ended_on',
          'erased_at',
          'is_foreign',
          'work_permit_exempt',
          'work_permit_expires_on',
          'birth_date',
          'phone',
          'address',
          'emergency_contact',
          'bank_code',
          sql<boolean>`national_id_sealed IS NOT NULL`.as('has_national_id'),
          sql<boolean>`tax_code_sealed IS NOT NULL`.as('has_tax_code'),
          sql<boolean>`insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
          sql<boolean>`bank_account_sealed IS NOT NULL`.as('has_bank_account'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', missingMetaEmpIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select([
          'id',
          'employee_id',
          'contract_type',
          'effective_from',
          'probation_end_on',
          'contract_end_on',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', 'in', missingMetaEmpIds)
        .orderBy('effective_from', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ]);
    for (const emp of extraEmps) employeeMetaById.set(emp.id, emp);
    for (const t of extraTerms) {
      const list = termsAscByEmp.get(t.employee_id);
      if (list) list.push(t);
      else termsAscByEmp.set(t.employee_id, [t]);
    }
  }

  const refusedLines = lines.filter((l) => l.status === 'refused');
  const refusedCount = refusedLines.length;
  const refusedEmployeeIds = [...new Set(refusedLines.map((l) => l.employee_id))];
  const refusedEmployeeIdSet = new Set(refusedEmployeeIds);
  const rules = rulesOfLines(lines);
  const blockingRulesCount = rules.blocking.length;
  const headcount = payLines.length;
  const fingerprint = fingerprintOf(runRow, lines);

  const obstacles: HrGuidedPayrollObstacle[] = [];
  if (lines.length === 0) obstacles.push('no_lines');
  if (refusedCount > 0) obstacles.push('refused_lines');
  if (blockingRulesCount > 0) obstacles.push('rules_commentary');
  if (isDraft && staleCount > 0) obstacles.push('stale_lines');
  if (isDraft && unsyncedCommissions > 0) obstacles.push('unsynced_commissions');
  if (isDraft && scheduledPayChangesDue > 0) obstacles.push('scheduled_pay_changes_due');
  const approvable = isDraft && obstacles.length === 0;

  // Compute per-employee line flags matching `runGet`, plus count Stage 6B items skipped due to manual overrides.
  const inMonth = (day: Date | string | null | undefined): boolean => {
    if (!day) return false;
    const formatted = iso(day);
    return formatted >= mStart && formatted <= mEnd;
  };
  const flagsByEmp = new Map<string, HrLineFlag[]>();
  const complianceFlaggedEmpIds: string[] = [];
  let flaggedCount = 0;
  let skippedStage6bPendingItems = 0;

  for (const line of payLines) {
    const emp = employeeMetaById.get(line.employee_id);
    const checks = checksOf(line.checks);
    const ownTerms = termsAscByEmp.get(line.employee_id) ?? [];
    const usedTerm = ownTerms.find((t) => t.id === line.employment_id);
    const flags: HrLineFlag[] = [];

    if (line.status === 'refused') flags.push('refused');
    if (checks.some((c) => c.id === 'minimum_wage' && !c.ok)) flags.push('check_minimum_wage');
    if (checks.some((c) => c.id === 'deduction_cap' && !c.ok)) flags.push('check_deduction_cap');
    if (checks.some((c) => c.id === 'overtime_cap' && !c.ok)) flags.push('check_overtime_cap');
    const minimum = checks.find((c) => c.id === 'minimum_wage');
    if (minimum && line.net !== null && money(line.net).lessThan(money(minimum.limit))) {
      flags.push('net_below_minimum');
    }

    const first = ownTerms[0];
    if (first && iso(first.effective_from) > mStart && iso(first.effective_from) <= mEnd) {
      flags.push('new_hire');
    }
    if (inMonth(emp?.ended_on) || inMonth(usedTerm?.contract_end_on)) {
      flags.push('ends_this_month');
    }
    if (inMonth(usedTerm?.probation_end_on)) {
      flags.push('probation_ends_this_month');
    }
    if (
      inMonth(emp?.ended_on) &&
      first &&
      emp?.ended_on &&
      countCompletedCalendarMonths(iso(first.effective_from), iso(emp.ended_on)) >= 12
    ) {
      flags.push('severance_check');
    }

    const breakdown = line.breakdown as
      | { insurance?: { suspended?: string | null }; tax?: { mode?: string } }
      | null;
    if (
      breakdown?.insurance?.suspended === 'sickness_leave' ||
      breakdown?.insurance?.suspended === 'maternity_leave'
    ) {
      flags.push('bhxh_suspended_regime');
    }
    if (breakdown?.tax?.mode === 'non_resident_flat') {
      flags.push('non_resident_flat_pit');
    }

    if (emp && emp.erased_at == null && emp.work_permit_expires_on != null) {
      const isEndedBeforePeriod = emp.ended_on != null && iso(emp.ended_on) < mStart;
      const isStillActiveToday = emp.ended_on == null || iso(emp.ended_on) >= today;
      const permitArgs = {
        status: isEndedBeforePeriod ? 'ended' : 'active',
        erased: false,
        isForeign: Boolean(emp.is_foreign),
        workPermitExempt: Boolean(emp.work_permit_exempt),
        workPermitExpiresOn: iso(emp.work_permit_expires_on),
      };
      if (
        (isDraft && isStillActiveToday && workPermitAlertsFor(permitArgs, today, 30).length > 0) ||
        workPermitAlertsFor(permitArgs, mEnd, 30).length > 0
      ) {
        flags.push('work_permit_expiring');
      }
    }

    const parsedLineInputs = parseInputs(line.inputs);
    if (isDraft) {
      const empStage6b = stage6bByEmployee.get(line.employee_id);
      const overrideCheck = syncStage6bPatch(parsedLineInputs, empStage6b);
      if (overrideCheck.manualOverrides.length > 0) {
        flags.push('stage6b_manual_override');
        const pendingEmp = stage6bPendingByEmp.get(line.employee_id);
        if (pendingEmp) {
          const skippedFields = new Set(overrideCheck.skippedManualOverrideFields);
          if (skippedFields.has('advance')) {
            skippedStage6bPendingItems += pendingEmp.advance;
          }
          if (skippedFields.has('retroPay')) {
            skippedStage6bPendingItems += pendingEmp.retroPay;
          }
          if (skippedFields.has('expenseReimbursement')) {
            skippedStage6bPendingItems += pendingEmp.expenseReimbursement;
          }
          if (skippedFields.has('offsetDeduction')) {
            skippedStage6bPendingItems += pendingEmp.offsetDeduction;
          }
        }
      }
    }
    if (
      usedTerm?.contract_type === 'fixed_term' &&
      line.status === 'refused' &&
      parsedLineInputs.contractTermMonths === null
    ) {
      flags.push('fixed_term_months_missing');
    }

    flagsByEmp.set(line.employee_id, flags);
    if (flags.length > 0) flaggedCount += 1;
    if (
      !refusedEmployeeIdSet.has(line.employee_id) &&
      flags.some((f) => COMPLIANCE_CHECK_FLAGS.has(f))
    ) {
      complianceFlaggedEmpIds.push(line.employee_id);
    }
  }

  // On draft runs, only pending Stage 6B items for employees with a pay line can be linked by `sync_all`.
  const payLineEmployeeIdSet = new Set(payLineEmployeeIds);
  let draftPaidStage6bPending = 0;
  if (isDraft) {
    for (const [empId, bucket] of stage6bPendingByEmp) {
      if (payLineEmployeeIdSet.has(empId)) {
        draftPaidStage6bPending +=
          bucket.advance +
          bucket.retroPay +
          bucket.expenseReimbursement +
          bucket.offsetDeduction;
      }
    }
  }
  const actionableStage6bPendingSync = isDraft
    ? Math.max(0, draftPaidStage6bPending - skippedStage6bPendingItems)
    : 0;

  // Fold exact unrounded current & baseline net/gross per employee for:
  // (a) exact `>= 20%` variance outlier threshold (per docs/plan/payroll.md:1572), and
  // (b) preserving >2-decimal currency precision (e.g. KWD 3 minor units) without 2-decimal truncation.
  const exactCurrentGrossByEmp = new Map<string, DecimalValue>();
  const exactCurrentNetByEmp = new Map<string, DecimalValue>();
  const exactCurrentTotals = {
    gross: money(0),
    net: money(0),
    employerCost: money(0),
    employeeInsurance: money(0),
    pit: money(0),
  };
  for (const line of lines) {
    if (line.status !== 'calculated' || line.gross === null) continue;
    const g = safeMoney(line.gross);
    const n = safeMoney(line.net);
    const ec = safeMoney(line.employer_cost);
    const ei = safeMoney(line.employee_insurance);
    const p = safeMoney(line.pit);
    exactCurrentGrossByEmp.set(
      line.employee_id,
      (exactCurrentGrossByEmp.get(line.employee_id) ?? money(0)).plus(g),
    );
    exactCurrentNetByEmp.set(
      line.employee_id,
      (exactCurrentNetByEmp.get(line.employee_id) ?? money(0)).plus(n),
    );
    exactCurrentTotals.gross = exactCurrentTotals.gross.plus(g);
    exactCurrentTotals.net = exactCurrentTotals.net.plus(n);
    exactCurrentTotals.employerCost = exactCurrentTotals.employerCost.plus(ec);
    exactCurrentTotals.employeeInsurance = exactCurrentTotals.employeeInsurance.plus(ei);
    exactCurrentTotals.pit = exactCurrentTotals.pit.plus(p);
  }

  const exactBaselineNetByEmp = new Map<string, DecimalValue>();
  const exactBaselineTotals = {
    gross: money(0),
    net: money(0),
    employerCost: money(0),
    employeeInsurance: money(0),
    pit: money(0),
  };
  for (const bLine of baselineRawLines) {
    if (bLine.status !== 'calculated' || bLine.gross === null) continue;
    const g = safeMoney(bLine.gross);
    const n = safeMoney(bLine.net);
    const ec = safeMoney(bLine.employer_cost);
    const ei = safeMoney(bLine.employee_insurance);
    const p = safeMoney(bLine.pit);
    exactBaselineNetByEmp.set(
      bLine.employee_id,
      (exactBaselineNetByEmp.get(bLine.employee_id) ?? money(0)).plus(n),
    );
    exactBaselineTotals.gross = exactBaselineTotals.gross.plus(g);
    exactBaselineTotals.net = exactBaselineTotals.net.plus(n);
    exactBaselineTotals.employerCost = exactBaselineTotals.employerCost.plus(ec);
    exactBaselineTotals.employeeInsurance = exactBaselineTotals.employeeInsurance.plus(ei);
    exactBaselineTotals.pit = exactBaselineTotals.pit.plus(p);
  }

  const hasBaselineRun = varianceCore.baselineRun !== null;
  const varianceTotals: HrPayrollVarianceTotals =
    minorUnits > 2
      ? {
          gross: buildGuidedMetric(exactCurrentTotals.gross, exactBaselineTotals.gross, minorUnits),
          net: buildGuidedMetric(exactCurrentTotals.net, exactBaselineTotals.net, minorUnits),
          employerCost: buildGuidedMetric(
            exactCurrentTotals.employerCost,
            exactBaselineTotals.employerCost,
            minorUnits,
          ),
          employeeInsurance: buildGuidedMetric(
            exactCurrentTotals.employeeInsurance,
            exactBaselineTotals.employeeInsurance,
            minorUnits,
          ),
          pit: buildGuidedMetric(exactCurrentTotals.pit, exactBaselineTotals.pit, minorUnits),
        }
      : varianceCore.totals;

  // Build deterministic pseudonymized alias map (`E1..En`) across variance rows & onboarding blockers.
  const aliasByEmployeeId = new Map<string, string>();
  let nextAlias = 1;
  for (const row of varianceCore.allRows) {
    if (!aliasByEmployeeId.has(row.employeeId)) {
      aliasByEmployeeId.set(row.employeeId, `E${nextAlias}`);
      nextAlias += 1;
    }
  }
  for (const b of allOnboardingBlockers) {
    if (!aliasByEmployeeId.has(b.employeeId)) {
      aliasByEmployeeId.set(b.employeeId, `E${nextAlias}`);
      nextAlias += 1;
    }
  }

  const varianceOutlierEmpIds = varianceCore.allRows
    .filter((r) => {
      if (r.reasons.includes('net_jump_over_20pct') || r.reasons.includes('refused_line')) {
        return true;
      }
      if (!hasBaselineRun) return false;
      const baseNet = exactBaselineNetByEmp.get(r.employeeId) ?? money(0);
      if (baseNet.isZero()) return false;
      const currNet = exactCurrentNetByEmp.get(r.employeeId) ?? money(0);
      const deltaNet = currNet.minus(baseNet);
      return deltaNet.abs().mul(100).greaterThanOrEqualTo(baseNet.abs().mul(20));
    })
    .map((r) => r.employeeId);

  const vnStatutoryLeakEmpIdSet = new Set<string>();
  if (localizationPack === 'global') {
    for (const line of lines) {
      if (hasVnStatutoryLeak(line)) {
        vnStatutoryLeakEmpIdSet.add(line.employee_id);
      }
    }
  }
  const vnStatutoryLeakEmpIds = [...vnStatutoryLeakEmpIdSet];

  const checks = evaluateGuidedPayrollChecks({
    localizationPack,
    currency,
    runStatus,
    timesheetStatus,
    leavePending,
    overtimePending,
    stage6bPendingSync: actionableStage6bPendingSync,
    unsyncedCommissions,
    scheduledPayChangesDue,
    unsyncedLeaveCount,
    unsyncedAttendancePayCount,
    staleCount,
    onboardingBlockersTotal,
    onboardingBlockerEmployeeIds: onboardingBlockerIds,
    varianceOutlierEmployeeIds: varianceOutlierEmpIds,
    refusedCount,
    refusedEmployeeIds,
    blockingRulesCount,
    complianceFlaggedEmployeeIds: complianceFlaggedEmpIds,
    vnStatutoryLeakEmployeeIds: vnStatutoryLeakEmpIds,
    aliasByEmployeeId,
  });

  const totalRowCount = varianceCore.allRows.length;
  const truncated = totalRowCount > HR_GUIDED_VARIANCE_ROWS_MAX;
  const varianceRows: HrPayrollGuidedVarianceRow[] = varianceCore.allRows
    .slice(0, HR_GUIDED_VARIANCE_ROWS_MAX)
    .map((row) => {
      const payLine = payLineByEmp.get(row.employeeId);
      if (minorUnits > 2) {
        const currGross = exactCurrentGrossByEmp.get(row.employeeId) ?? money(0);
        const currNet = exactCurrentNetByEmp.get(row.employeeId) ?? money(0);
        const baseNet = exactBaselineNetByEmp.get(row.employeeId) ?? money(0);
        const deltaNet = currNet.minus(baseNet);
        return {
          lineId: payLine?.id ?? null,
          employeeId: row.employeeId,
          employeeName: row.employeeName,
          currentGross: formatGuidedMoney(currGross, minorUnits),
          currentNet: formatGuidedMoney(currNet, minorUnits),
          priorNet: formatGuidedMoney(baseNet, minorUnits),
          deltaNet: formatGuidedMoney(deltaNet, minorUnits),
          deltaPercent: hasBaselineRun ? formatPercent(deltaNet, baseNet) : null,
          componentDeltas: row.componentDeltas,
          reasons: row.reasons,
          flags: flagsByEmp.get(row.employeeId) ?? [],
          editable: isDraft && payLine !== undefined,
        };
      }
      return {
        lineId: payLine?.id ?? null,
        employeeId: row.employeeId,
        employeeName: row.employeeName,
        currentGross: row.currentGross,
        currentNet: row.currentNet,
        priorNet: row.baselineNet,
        deltaNet: row.deltaNet,
        deltaPercent: row.deltaPercent,
        componentDeltas: row.componentDeltas,
        reasons: row.reasons,
        flags: flagsByEmp.get(row.employeeId) ?? [],
        editable: isDraft && payLine !== undefined,
      };
    });

  // Compute Step 3 bank payout readiness via boolean `bank_account_sealed IS NOT NULL` only.
  const payableIds = [...exactCurrentNetByEmp.entries()]
    .filter(([, amt]) => amt.greaterThan(0))
    .map(([empId]) => empId);
  const payableCount = payableIds.length;
  let bankReadyCount = 0;
  for (const empId of payableIds) {
    const emp = employeeMetaById.get(empId);
    if (!emp || emp.erased_at !== null) continue;
    const hasAccount = emp.has_bank_account === true;
    const hasBankCode = emp.bank_code !== null && emp.bank_code.trim().length > 0;
    if (localizationPack === 'global' ? hasAccount : hasAccount && hasBankCode) {
      bankReadyCount += 1;
    }
  }
  const missingBankCount = Math.max(0, payableCount - bankReadyCount);

  let viewedCount = 0;
  let confirmedCount = 0;
  let disputedCount = 0;
  for (const r of receiptRows) {
    if (r.viewed_at !== null) viewedCount += 1;
    if (r.status === 'confirmed') confirmedCount += 1;
    else if (r.status === 'disputed') disputedCount += 1;
  }

  const requiresFlagAck = isDraft && failedChecks(lines) > 0;
  const recommendedStep = chooseRecommendedStep({
    runStatus,
    headcount,
    staleCount,
    actionableStage6bPendingSync,
    unsyncedCommissions,
    scheduledPayChangesDue,
    unsyncedLeaveCount,
    unsyncedAttendancePayCount,
    onboardingBlockersTotal,
    refusedCount,
    blockingRulesCount,
    varianceOutlierCount: varianceOutlierEmpIds.length,
    flaggedCount,
    overriddenLeaveMismatchCount,
  });

  const sources = {
    timesheetStatus,
    leaveApproved,
    leavePending,
    overtimeApproved,
    overtimePending,
    stage6bPendingSync,
    stage8cAllowances,
    attendancePayReady,
    unsyncedCommissions,
    scheduledPayChangesDue,
    globalDeductionRulesCount,
  };

  const runMeta: HrPayrollGuidedInputsStep['run'] = {
    runId: runRow.id,
    status: runStatus,
    month: runRow.month,
    currency,
    localizationPack,
    fingerprint,
    workingDays: runRow.working_days,
    approvable,
    obstacles,
    approvedAt: runRow.approved_at ? new Date(runRow.approved_at).toISOString() : null,
    headcount,
  };

  const departmentIdByEmployeeId = new Map<string, string | null>();
  const allEmployeeNames: string[] = [];
  const allEmployeeIds: string[] = [];
  for (const emp of employeeMetaById.values()) {
    departmentIdByEmployeeId.set(emp.id, emp.department_id ?? null);
    if (emp.display_name) allEmployeeNames.push(emp.display_name);
    allEmployeeIds.push(emp.id);
  }
  const onboardingMissingByEmployeeId = new Map<string, string[]>();
  for (const b of allOnboardingBlockers) {
    onboardingMissingByEmployeeId.set(b.employeeId, [...b.payrollBlockingMissing]);
  }
  const varianceOutlierSet = new Set(varianceOutlierEmpIds);
  const allBriefEmployees = varianceCore.allRows.map((row) => {
    const payLine = payLineByEmp.get(row.employeeId);
    const currGross =
      minorUnits > 2
        ? formatGuidedMoney(exactCurrentGrossByEmp.get(row.employeeId) ?? money(0), minorUnits)
        : row.currentGross;
    const currNet =
      minorUnits > 2
        ? formatGuidedMoney(exactCurrentNetByEmp.get(row.employeeId) ?? money(0), minorUnits)
        : row.currentNet;
    const baseNetDec = exactBaselineNetByEmp.get(row.employeeId) ?? money(0);
    const priorNet = hasBaselineRun
      ? minorUnits > 2
        ? formatGuidedMoney(baseNetDec, minorUnits)
        : row.baselineNet
      : null;
    const netVariancePct = hasBaselineRun
      ? minorUnits > 2
        ? formatPercent(
            (exactCurrentNetByEmp.get(row.employeeId) ?? money(0)).minus(baseNetDec),
            baseNetDec,
          )
        : row.deltaPercent
      : null;
    const flags = (flagsByEmp.get(row.employeeId) ?? []).filter((f) => COMPLIANCE_CHECK_FLAGS.has(f));
    return {
      employeeId: row.employeeId,
      hasPayLine: payLine !== undefined,
      currentGross: currGross,
      currentNet: currNet,
      priorNet,
      netVariancePct,
      isVarianceOutlier: varianceOutlierSet.has(row.employeeId),
      complianceFlags: flags,
      vnStatutoryLeak: vnStatutoryLeakEmpIdSet.has(row.employeeId),
      refused: refusedEmployeeIdSet.has(row.employeeId),
      reasons: [...row.reasons],
    };
  });

  return {
    runMeta,
    briefMeta: {
      aliasByEmployeeId,
      departmentIdByEmployeeId,
      allEmployeeNames,
      allEmployeeIds,
      unsyncedLeaveCount,
      unsyncedAttendancePayCount,
      actionableStage6bPendingSync,
      onboardingBlockerEmployeeIds: onboardingBlockerIds,
      onboardingMissingByEmployeeId,
      varianceOutlierEmployeeIds: varianceOutlierEmpIds,
      refusedEmployeeIds,
      complianceFlaggedEmployeeIds: complianceFlaggedEmpIds,
      vnStatutoryLeakEmployeeIds: vnStatutoryLeakEmpIds,
      allBriefEmployees,
    },
    state: {
      legalEntityId,
      employerName: resolvedEmployerName,
      month,
      recommendedStep,
      inputs: {
        run: runMeta,
        sources,
        onboardingBlockers,
        onboardingBlockersTotal,
        onboardingBlockersTruncated,
      },
      variance: {
        hasRun: true,
        baselineRunId: varianceCore.baselineRun?.id ?? null,
        baselineMonth: varianceCore.baselineRun?.month ?? null,
        totals: varianceTotals,
        headcount: varianceCore.headcount,
        rows: varianceRows,
        totalRowCount,
        truncated,
        checks,
      },
      finalize: {
        canApprove: approvable,
        requiresFlagAck,
        flaggedCount,
        staleCount,
        refusedCount,
        blockingRulesCount,
        payslips: {
          receipts: {
            eligibleCount: emailState.summary.totalEligible,
            publishedCount: receiptRows.length,
            viewedCount,
            confirmedCount,
            disputedCount,
          },
          email: {
            totalEligible: emailState.summary.totalEligible,
            readyToSend: emailState.summary.readyToSend,
            queued: emailState.summary.queued,
            sent: emailState.summary.sent,
            failed: emailState.summary.failed,
            skippedNoEmail: emailState.summary.skippedNoEmail,
          },
          chat: {
            enabledChannelsCount: chatState.enabledTelegramChannelsCount,
            eligibleCount: chatState.eligibleCount,
            optedInCount: chatState.targets.length,
            notifiedCount: Number(chatNotifiedRow?.n ?? 0),
          },
        },
        payout: {
          showVietQr: localizationPack === 'vn' && currency === 'VND',
          payableCount,
          bankReadyCount,
          missingBankCount,
          financeInstalled: ctx.installed('finance'),
          glPosted: financeSettlement?.posting.status === 'posted',
        },
      },
    },
  };
}

export async function computePayrollGuidedStateCore(
  ctx: QueryContext,
  rawInput: HrPayrollGuidedStateAsk,
): Promise<HrPayrollGuidedStateResult> {
  const { state } = await computePayrollGuidedStateWithMeta(ctx, rawInput);
  return state;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const payrollGuidedState = defineQuery({
  name: 'hr.payroll.guided.state',
  input: zHrPayrollGuidedStateAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.runId
      ? { type: 'hr.payroll_run', id: input.runId }
      : input.legalEntityId
        ? { type: 'ludy_kernel.legal_entity', id: input.legalEntityId }
        : null,
  handler: async (ctx, input: HrPayrollGuidedStateAsk): Promise<HrPayrollGuidedStateResult> =>
    computePayrollGuidedStateCore(ctx, input),
});

export const payrollGuidedAiStatus = defineQuery({
  name: 'hr.payroll.guided.ai_status',
  input: zHrPayrollGuidedAiStatusInput,
  access: MANAGERS,
  handler: async (ctx): Promise<HrPayrollGuidedAiStatusResult> => {
    userOf(ctx.actor);
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const payrollGuidedBrief = defineQuery({
  name: 'hr.payroll.guided.brief',
  input: zHrPayrollGuidedBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.runId
      ? { type: 'hr.payroll_run', id: input.runId }
      : input.legalEntityId
        ? { type: 'ludy_kernel.legal_entity', id: input.legalEntityId }
        : null,
  handler: async (ctx, input): Promise<HrPayrollGuidedBriefResult> => {
    const parsed = zHrPayrollGuidedBriefAsk.parse(input);
    const lang = parsed.lang ?? 'vi';
    const [{ state, runMeta }, aiMeta] = await Promise.all([
      computePayrollGuidedStateWithMeta(ctx, {
        ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
        ...(parsed.month !== undefined ? { month: parsed.month } : {}),
        ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      }),
      readHrSelfAiMeta(ctx, false),
    ]);

    const reason = aiMeta.aiStopped ? 'off' : aiMeta.aiBudgetSpent ? 'budget' : 'off';
    const checks = state.variance.checks;
    const flaggedChecks = checks.filter((c) => c.severity !== 'info');
    const highlights =
      flaggedChecks.length > 0
        ? flaggedChecks.map((c) => (lang === 'en' ? c.summaryEn : c.summaryVi))
        : [
            lang === 'en'
              ? 'All 4 deterministic payroll readiness checks passed with zero blockers.'
              : 'Cả 4 kiểm tra tự động của kỳ lương đều sạch, không có điểm chặn.',
          ];

    const nextActions: string[] = [];
    if (state.inputs.sources.scheduledPayChangesDue > 0) {
      nextActions.push(
        lang === 'en'
          ? `Apply ${state.inputs.sources.scheduledPayChangesDue} due scheduled pay change(s) on HR Employees, then recalculate this draft payroll run before approving.`
          : `Áp dụng ${state.inputs.sources.scheduledPayChangesDue} thay đổi lương đã đến hạn trong mục Nhân sự, sau đó tính lại bảng lương nháp trước khi duyệt.`,
      );
    }
    if (state.recommendedStep === 1) {
      nextActions.push(
        lang === 'en'
          ? 'Complete Step 1: open/sync all payroll inputs and review onboarding blockers.'
          : 'Hoàn tất Bước 1: mở hoặc đồng bộ toàn bộ nguồn dữ liệu lương và bổ sung hồ sơ nhân sự còn thiếu.',
      );
    } else if (state.recommendedStep === 2) {
      nextActions.push(
        lang === 'en'
          ? 'Review Step 2 variance outliers and compliance flags before approving.'
          : 'Kiểm tra Bước 2 cho các biến động bất thường và cờ tuân thủ trước khi duyệt bảng lương.',
      );
    } else if (runMeta.status === 'draft') {
      nextActions.push(
        lang === 'en'
          ? 'Proceed to Step 3 to approve the payroll run with MFA.'
          : 'Chuyển sang Bước 3 để duyệt chốt bảng lương với xác thực MFA.',
      );
    } else {
      nextActions.push(
        lang === 'en'
          ? 'Publish payslips across Portal, Email, and Chat, then proceed with bank payout.'
          : 'Phát hành phiếu lương đồng loạt qua Cổng nhân sự, Email, Chat và thực hiện chi trả ngân hàng.',
      );
    }

    const summary =
      lang === 'en'
        ? `Month ${state.month} (${runMeta.status}): recommended Step ${state.recommendedStep}. ${flaggedChecks.length} of ${checks.length} deterministic check(s) require attention.`
        : `Kỳ lương tháng ${state.month} (${runMeta.status}): khuyến nghị Bước ${state.recommendedStep}. Có ${flaggedChecks.length}/${checks.length} kiểm tra tự động cần lưu ý.`;

    return {
      runId: runMeta.runId,
      month: state.month,
      currency: runMeta.currency,
      localizationPack: runMeta.localizationPack,
      recommendedStep: state.recommendedStep,
      checks,
      summary,
      highlights,
      nextActions,
      ai: { ok: false, reason },
      tainted: true,
      humanApprovalRequired: true,
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const payrollGuidedSyncAll = defineCommand({
  name: 'hr.payroll.guided.sync_all',
  input: zHrPayrollGuidedSyncAllInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) =>
    input.runId
      ? { type: 'hr.payroll_run', id: input.runId }
      : input.legalEntityId
        ? { type: 'ludy_kernel.legal_entity', id: input.legalEntityId }
        : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', [
      'id',
      'legal_entity_id',
      'month',
      'status',
      'working_days',
      'currency',
      'localization_pack',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [
      'legal_entity_id',
      'run_id',
      'employee_id',
      'kind',
      'created_by',
      'created_at',
      ...LINE_UPDATE_COLUMNS,
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_request', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'salary_advance_installment', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_adjustment_item', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'staff_expense_claim', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', [
      'payroll_run_id',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_branch_allocation', [
      ...BRANCH_ALLOCATION_WRITE_COLUMNS,
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'commission_statement_line', [
      'id',
      'legal_entity_id',
      'period_month',
      'employee_id',
      'plan_id',
      'department_id',
      'line_kind',
      'source_kind',
      'source_order_id',
      'source_order_number',
      'source_deal_id',
      'order_date',
      'settlement_state',
      'split_pct',
      'eligible_revenue_vnd',
      'quota_target_vnd',
      'quota_attainment_pct',
      'effective_rate_pct',
      'commission_amount_vnd',
      'clawback_of_line_id',
      'status',
      'cancelled_by',
      'note',
      'created_by',
      'created_at',
      'payroll_run_id',
      'synced_at',
      'updated_at',
    ]),
  ],
  handler: async (
    ctx: CommandContext,
    rawInput: HrPayrollGuidedSyncAllInput,
  ): Promise<HrPayrollGuidedSyncAllResult> => {
    const callerUserId = userOf(ctx.actor);
    const input = zHrPayrollGuidedSyncAllInput.parse(rawInput);

    // 1. Resolve target (legalEntityId, month) without row locks first.
    let legalEntityId: string;
    let month: string;
    if (input.runId !== undefined) {
      const peek = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'legal_entity_id', 'month'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.runId)
        .executeTakeFirst();
      if (!peek) throw runNotFound();
      await assertLegalEntityAllowed(ctx, peek.legal_entity_id);
      if (input.legalEntityId !== undefined && input.legalEntityId !== peek.legal_entity_id) {
        throw runNotFound();
      }
      if (input.month !== undefined && input.month !== peek.month) {
        throw runNotFound();
      }
      legalEntityId = peek.legal_entity_id;
      month = peek.month;
    } else {
      const entity = await resolveScopedEntity(ctx, input.legalEntityId);
      await assertLegalEntityAllowed(ctx, entity.id);
      legalEntityId = entity.id;
      month = input.month!;
    }

    // 2. Canonical lock #1: serialize against concurrent open/sync/approve on (entity, month).
    await lockOvertimeRun(ctx.trx, ctx.orgId, legalEntityId, month);

    // 3. Re-read run status under lock (no row FOR UPDATE yet).
    const existingRun =
      input.runId !== undefined
        ? await ctx.trx
            .selectFrom('ludy_hr.payroll_run')
            .select([
              'id',
              'legal_entity_id',
              'month',
              'status',
              'working_days',
              'currency',
              'localization_pack',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.runId)
            .executeTakeFirst()
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_run')
            .select([
              'id',
              'legal_entity_id',
              'month',
              'status',
              'working_days',
              'currency',
              'localization_pack',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('month', '=', month)
            .executeTakeFirst();

    if (input.runId !== undefined && !existingRun) throw runNotFound();
    if (existingRun && existingRun.status !== 'draft') {
      throw new DomainError('HR_RUN_NOT_DRAFT', 409, 'Bảng lương này đã được duyệt');
    }
    if (!existingRun && !input.openIfMissing) {
      throw runNotFound();
    }

    const tenantPack = existingRun ? null : await readTenantPayrollPack(ctx);
    const effectivePack: LocalizationPack = existingRun
      ? (existingRun.localization_pack as LocalizationPack)
      : (tenantPack?.localization_pack ?? 'vn');
    const effectiveCurrency = existingRun
      ? existingRun.currency
      : (tenantPack?.base_currency ?? 'VND');

    // 4. Canonical lock #2 (VND runs): ascending carryover month + ascending employee erasure locks
    //    BEFORE any row-level FOR UPDATE locks (matches `runApprove` currency === 'VND' gate).
    let commissionLocks: { carryoverMonth: string; preLockedEmployeeIds: Set<string> } | null =
      null;
    if (effectiveCurrency === 'VND') {
      commissionLocks = await acquireCommissionSyncLocksCore(ctx, legalEntityId, month);
    }

    // 5. Open draft run if missing and `openIfMissing: true`.
    let runId: string;
    let openedRun = false;
    let recalcSource: HrPayrollGuidedSyncSourceResult;

    if (!existingRun) {
      const opened = await openDraftPayrollRunCore(ctx, {
        month,
        legalEntityId,
        ...(input.workingDays !== undefined ? { workingDays: input.workingDays } : {}),
        skipLock: true,
      });
      runId = opened.runId;
      openedRun = true;
      recalcSource = {
        source: 'recalculate',
        status: opened.lines > 0 ? 'synced' : 'empty',
        updatedLines: opened.lines,
        skippedManualOverrides: 0,
      };
    } else {
      runId = existingRun.id;
      // Compare decimal values (e.g. '26' vs PG NUMERIC(4,1) '26.0') to keep sync_all idempotent.
      const workingDaysChanged =
        input.workingDays !== undefined &&
        !money(input.workingDays).equals(money(existingRun.working_days));
      const currentLines = (await ctx.trx
        .selectFrom('ludy_hr.payroll_line')
        .select([...LINE_COLUMNS, 'breakdown'])
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .execute()) as (StoredLine & { breakdown: unknown })[];
      const staleness = await computeDraftRunStalenessCore(
        ctx,
        {
          id: existingRun.id,
          legal_entity_id: existingRun.legal_entity_id,
          month: existingRun.month,
          working_days: existingRun.working_days,
          currency: effectiveCurrency,
          localization_pack: effectivePack,
        },
        currentLines,
      );
      if (workingDaysChanged || staleness.staleCount > 0) {
        const recalcRes = await recalculateDraftPayrollRunCore(ctx, {
          runId,
          ...(workingDaysChanged && input.workingDays !== undefined
            ? { workingDays: input.workingDays }
            : {}),
          skipLock: true,
        });
        const changedCount = Math.max(
          staleness.staleCount,
          recalcRes.added + recalcRes.removed,
          recalcRes.workingDaysChanged ? recalcRes.lines : 0,
        );
        recalcSource = {
          source: 'recalculate',
          status: changedCount > 0 ? 'synced' : 'empty',
          updatedLines: changedCount,
          skippedManualOverrides: recalcRes.skippedManualOverrideLines,
        };
      } else {
        recalcSource = {
          source: 'recalculate',
          status: 'empty',
          updatedLines: 0,
          skippedManualOverrides: 0,
        };
      }
    }

    // 6. Execute universal draft source syncs sequentially under the held run lock.
    const leaveRes = await syncLeaveForDraftRunCore(ctx, runId, {
      skipLock: true,
      preserveManualOverrides: true,
    });
    const overtimeRes = await syncOvertimeForDraftRunCore(ctx, runId, { skipLock: true });
    const stage6bRes = await syncStage6bForDraftRunCore(ctx, runId, { skipLock: true });
    const stage8cRes = await syncStage8cForDraftRunCore(ctx, runId, { skipLock: true });

    const sources: HrPayrollGuidedSyncSourceResult[] = [
      mapGuidedSyncStepResult('leave', leaveRes),
      mapGuidedSyncStepResult('overtime', overtimeRes),
      mapGuidedSyncStepResult('stage6b', stage6bRes),
      mapGuidedSyncStepResult('stage8c', stage8cRes),
    ];

    // 7. Attendance pay is VN-only; sales commissions align with `runApprove` (`currency === 'VND'`).
    if (effectivePack === 'global') {
      sources.push({
        source: 'attendance_pay',
        status: 'skipped',
        updatedLines: 0,
        skippedManualOverrides: 0,
        messageCode: 'GLOBAL_MODE_VN_ONLY',
      });
    } else {
      const attRes = await syncAttendancePayForDraftRunCore(ctx, runId, { skipLock: true });
      const attStatus: HrGuidedSyncStatus =
        attRes.updatedLineCount > 0
          ? 'synced'
          : attRes.skippedManualOverrideLines > 0
            ? 'skipped'
            : 'empty';
      sources.push({
        source: 'attendance_pay',
        status: attStatus,
        updatedLines: attRes.updatedLineCount,
        skippedManualOverrides: attRes.skippedManualOverrideLines,
        ...(attStatus === 'skipped' ? { messageCode: 'MANUAL_OVERRIDE_PRESERVED' } : {}),
      });
    }

    if (effectiveCurrency !== 'VND' || !commissionLocks) {
      sources.push({
        source: 'commission',
        status: 'skipped',
        updatedLines: 0,
        skippedManualOverrides: 0,
        messageCode: effectivePack === 'global' ? 'GLOBAL_MODE_VN_ONLY' : 'NON_VND_RUN',
      });
    } else {
      const commOut = await syncDraftPayrollCommissionsForRunCore(ctx, {
        legalEntityId,
        periodMonth: month,
        runId,
        onManualOverride: 'skip',
      });
      await reconcileCommissionCarryoversCore(ctx, {
        callerUserId,
        legalEntityId,
        periodMonth: month,
        carryoverMonth: commissionLocks.carryoverMonth,
        preLockedEmployeeIds: commissionLocks.preLockedEmployeeIds,
        art102FlooredEmployees: commOut.result.art102FlooredEmployees,
      });
      const commUpdated = commOut.result.updatedEmployeeCount;
      const commSkipped = commOut.skippedManualOverrides;
      const commStatus: HrGuidedSyncStatus =
        commUpdated > 0 ? 'synced' : commSkipped > 0 ? 'skipped' : 'empty';
      sources.push({
        source: 'commission',
        status: commStatus,
        updatedLines: commUpdated,
        skippedManualOverrides: commSkipped,
        ...(commStatus === 'skipped' ? { messageCode: 'MANUAL_OVERRIDE_PRESERVED' } : {}),
      });
    }

    sources.push(recalcSource);

    // 8. Recompute fresh approval fingerprint after all sync steps.
    const [finalRun, finalLines] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'month', 'working_days'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runId)
        .executeTakeFirstOrThrow(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_line')
        .select([...LINE_COLUMNS, 'breakdown'])
        .where('org_id', '=', ctx.orgId)
        .where('run_id', '=', runId)
        .execute(),
    ]);

    const fingerprint = fingerprintOf(
      finalRun,
      finalLines as (StoredLine & { breakdown: unknown })[],
    );
    const totalUpdatedLines = sources.reduce((acc, s) => acc + s.updatedLines, 0);
    const totalSkippedManualOverrides = sources.reduce(
      (acc, s) => acc + s.skippedManualOverrides,
      0,
    );

    // Zero PII, zero salary amounts, zero fingerprint in WORM audit_event.
    ctx.audit({
      runId,
      legalEntityId,
      month,
      openedRun,
      localizationPack: effectivePack,
      totalUpdatedLines,
      totalSkippedManualOverrides,
      sourceStatuses: Object.fromEntries(sources.map((s) => [s.source, s.status])),
    });

    return {
      runId,
      legalEntityId,
      month,
      openedRun,
      fingerprint,
      totalUpdatedLines,
      totalSkippedManualOverrides,
      sources,
    };
  },
});

export const payrollGuidedPublishPayslips = defineCommand({
  name: 'hr.payroll.guided.publish_payslips',
  input: zHrPayrollGuidedPublishPayslipsInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_receipt', [
      'legal_entity_id',
      'run_id',
      'employee_id',
      'status',
      'published_by',
      'published_at',
      'created_by',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
      'stream',
      'source',
      'source_id',
      'template_key',
      'to_address',
      'to_hash',
      'subject',
      'payload',
      'message_id_header',
      'status',
      'error_code',
      'created_by',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_email_delivery', [
      'legal_entity_id',
      'run_id',
      'employee_id',
      'notice_kind',
      'status',
      'mail_message_id',
      'recipient_hint',
      'provider_message_id',
      'error_code',
      'queued_at',
      'sent_at',
      'failed_at',
      'sent_by',
      'created_by',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (
    ctx: CommandContext,
    rawInput: HrPayrollGuidedPublishPayslipsInput,
  ): Promise<HrPayrollGuidedPublishPayslipsResult> => {
    userOf(ctx.actor);
    const input = zHrPayrollGuidedPublishPayslipsInput.parse(rawInput);

    const run = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forShare()
      .executeTakeFirst();
    if (!run) throw runNotFound();
    await assertLegalEntityAllowed(ctx, run.legal_entity_id);
    if (run.status === 'draft') {
      throw new DomainError(
        'HR_RUN_NOT_APPROVED',
        409,
        'Chỉ phát hành được phiếu lương cho bảng lương đã duyệt',
      );
    }

    let receiptsPublished = 0;
    let receiptsAlreadyPublished = 0;
    let emailsQueued = 0;
    let emailsAlreadySent = 0;
    let emailsSkippedNoEmail = 0;
    let emailsSkippedInFlight = 0;
    let emailsSkippedFailed = 0;
    let emailsSuppressed = 0;
    let chatQueued = 0;
    let chatAlreadyNotified = 0;
    let chatOptedIn = 0;

    if (input.publishReceipts) {
      const receiptRes = await publishPayslipReceiptsCore(ctx, run.id);
      receiptsPublished = receiptRes.publishedCount;
      receiptsAlreadyPublished = receiptRes.alreadyPublishedCount;
    }

    if (input.sendEmails) {
      const emailOut = await sendPayslipEmailsCore(ctx, {
        runId: run.id,
        noticeKind: 'payslip',
        resendFailed: false,
      });
      emailsQueued = emailOut.queuedCount;
      emailsAlreadySent = emailOut.skippedAlreadySentCount;
      emailsSkippedInFlight = emailOut.skippedInFlightCount;
      emailsSkippedNoEmail = emailOut.skippedNoEmailCount;
      emailsSkippedFailed = emailOut.skippedFailedCount;
      emailsSuppressed = emailOut.suppressedCount;
    }

    if (input.notifyChat) {
      const chatOut = await notifyPayslipChatCore(ctx, run.id);
      chatQueued = chatOut.queuedCount;
      chatAlreadyNotified = chatOut.deduplicatedCount;
      chatOptedIn = chatOut.optedInCount;
    }

    // Zero PII, zero salary amounts in WORM audit_event.
    ctx.audit({
      runId: run.id,
      legalEntityId: run.legal_entity_id,
      month: run.month,
      publishReceipts: input.publishReceipts,
      sendEmails: input.sendEmails,
      notifyChat: input.notifyChat,
      receiptsPublished,
      receiptsAlreadyPublished,
      emailsQueued,
      emailsAlreadySent,
      emailsSkippedNoEmail,
      emailsSkippedInFlight,
      emailsSkippedFailed,
      emailsSuppressed,
      chatQueued,
      chatAlreadyNotified,
      chatOptedIn,
    });

    return {
      runId: run.id,
      month: run.month,
      receiptsPublished,
      receiptsAlreadyPublished,
      emailsQueued,
      emailsAlreadySent,
      emailsSkippedNoEmail,
      emailsSkippedInFlight,
      emailsSkippedFailed,
      emailsSuppressed,
      chatQueued,
      chatAlreadyNotified,
      chatOptedIn,
    };
  },
});

export interface HrGuidedPayrollBriefSourceData {
  runId: string | null;
  legalEntityId: string;
  month: string;
  currency: string;
  localizationPack: LocalizationPack;
  recommendedStep: HrGuidedPayrollStep;
  lang: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  source: {
    month: string;
    priorMonth: string | null;
    currency: string;
    localizationPack: LocalizationPack;
    runStatus: HrGuidedPayrollRunState;
    recommendedStep: HrGuidedPayrollStep;
    headcount: number;
    payableCount: number;
    totalGross: string;
    totalNet: string;
    totalEmployerCost: string;
    totalEmployeeInsurance: string;
    totalPit: string;
    timesheetStatus: HrGuidedTimesheetState;
    leavePending: number;
    unsyncedLeaveCount: number;
    overtimePending: number;
    stage6bPendingSync: number;
    unsyncedAttendancePayCount: number;
    unsyncedCommissions: number;
    scheduledPayChangesDue: number;
    staleCount: number;
    refusedCount: number;
    blockingRulesCount: number;
    flaggedCount: number;
    onboardingBlockersTotal: number;
    varianceOutlierTotal: number;
    complianceFlaggedTotal: number;
    vnStatutoryLeakTotal: number;
    missingBankCount: number;
    payslipReceiptsEligible: number;
    payslipReceiptsPublished: number;
    obstacles: string[];
    onboardingBlockerAliases: string[];
    varianceOutlierAliases: string[];
    complianceFlaggedAliases: string[];
    vnStatutoryLeakAliases: string[];
    departments: Array<{
      alias: string;
      headcount: number;
      totalGross: string;
      totalNet: string;
      outlierCount: number;
      onboardingBlockerCount: number;
    }>;
    employees: Array<{
      alias: string;
      departmentAlias: string | null;
      currentGross: string;
      currentNet: string;
      priorNet: string | null;
      netVariancePct: string | null;
      isVarianceOutlier: boolean;
      hasOnboardingBlocker: boolean;
      missingOnboardingFields: string[];
      complianceFlags: string[];
      vnStatutoryLeak: boolean;
      refused: boolean;
      reasons: string[];
    }>;
  };
  forbiddenTerms: string[];
}

export const payrollGuidedBriefRead = defineQuery({
  name: 'hr.payroll.guided.brief_read',
  input: zHrPayrollGuidedBriefAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.runId
      ? { type: 'hr.payroll_run', id: input.runId }
      : input.legalEntityId
        ? { type: 'ludy_kernel.legal_entity', id: input.legalEntityId }
        : null,
  handler: async (ctx, input): Promise<HrGuidedPayrollBriefSourceData> => {
    const parsed = zHrPayrollGuidedBriefAsk.parse(input);
    const lang = parsed.lang ?? 'vi';
    const [{ state, runMeta, briefMeta }, aiMeta, orgDepts] = await Promise.all([
      computePayrollGuidedStateWithMeta(ctx, {
        ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
        ...(parsed.month !== undefined ? { month: parsed.month } : {}),
        ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      }),
      readHrSelfAiMeta(ctx, false),
      ctx.trx
        .selectFrom('ludy_hr.department')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('id', 'asc')
        .execute(),
    ]);

    const minorUnits = payrollCurrencyMinorUnits(runMeta.currency);
    const deptAliasById = new Map<string, string>();
    const deptBuckets = new Map<
      string,
      {
        alias: string;
        headcount: number;
        totalGross: DecimalValue;
        totalNet: DecimalValue;
        outlierCount: number;
        onboardingBlockerCount: number;
      }
    >();
    let nextDeptIdx = 1;
    const ensureDeptAlias = (deptId: string | null): string | null => {
      if (!deptId) return null;
      const existing = deptAliasById.get(deptId);
      if (existing) return existing;
      if (nextDeptIdx > GUIDED_BRIEF_DEPARTMENT_LIMIT) return null;
      const alias = `D${nextDeptIdx}`;
      nextDeptIdx += 1;
      deptAliasById.set(deptId, alias);
      deptBuckets.set(deptId, {
        alias,
        headcount: 0,
        totalGross: money(0),
        totalNet: money(0),
        outlierCount: 0,
        onboardingBlockerCount: 0,
      });
      return alias;
    };

    const rankedBriefRows = [...briefMeta.allBriefEmployees].sort((a, b) => {
      const aHasOnboarding = (briefMeta.onboardingMissingByEmployeeId.get(a.employeeId)?.length ?? 0) > 0;
      const bHasOnboarding = (briefMeta.onboardingMissingByEmployeeId.get(b.employeeId)?.length ?? 0) > 0;
      const score = (row: (typeof briefMeta.allBriefEmployees)[number], hasOnboarding: boolean) =>
        (row.refused ? 16 : 0) +
        (row.vnStatutoryLeak ? 8 : 0) +
        (row.complianceFlags.length > 0 ? 4 : 0) +
        (row.isVarianceOutlier ? 2 : 0) +
        (hasOnboarding ? 1 : 0);
      const diff = score(b, bHasOnboarding) - score(a, aHasOnboarding);
      if (diff !== 0) return diff;
      const aDelta = safeMoney(a.currentNet)
        .minus(a.priorNet === null ? money(0) : safeMoney(a.priorNet))
        .abs();
      const bDelta = safeMoney(b.currentNet)
        .minus(b.priorNet === null ? money(0) : safeMoney(b.priorNet))
        .abs();
      if (!bDelta.equals(aDelta)) return bDelta.gt(aDelta) ? 1 : -1;
      return a.employeeId.localeCompare(b.employeeId);
    });

    const employees: HrGuidedPayrollBriefSourceData['source']['employees'] = [];
    for (const row of rankedBriefRows) {
      const alias = briefMeta.aliasByEmployeeId.get(row.employeeId);
      if (!alias) continue;
      const deptId = briefMeta.departmentIdByEmployeeId.get(row.employeeId) ?? null;
      const deptAlias = ensureDeptAlias(deptId);
      const missingOnboarding = briefMeta.onboardingMissingByEmployeeId.get(row.employeeId) ?? [];
      const hasOnboardingBlocker = missingOnboarding.length > 0;
      if (deptId && deptBuckets.has(deptId)) {
        const bucket = deptBuckets.get(deptId)!;
        if (row.hasPayLine) bucket.headcount += 1;
        bucket.totalGross = bucket.totalGross.plus(safeMoney(row.currentGross));
        bucket.totalNet = bucket.totalNet.plus(safeMoney(row.currentNet));
        if (row.isVarianceOutlier) bucket.outlierCount += 1;
        if (hasOnboardingBlocker) bucket.onboardingBlockerCount += 1;
      }
      if (employees.length < GUIDED_BRIEF_EMPLOYEE_LIMIT) {
        employees.push({
          alias,
          departmentAlias: deptAlias,
          currentGross: row.currentGross,
          currentNet: row.currentNet,
          priorNet: row.priorNet,
          netVariancePct: row.netVariancePct,
          isVarianceOutlier: row.isVarianceOutlier,
          hasOnboardingBlocker,
          missingOnboardingFields: missingOnboarding,
          complianceFlags: row.complianceFlags,
          vnStatutoryLeak: row.vnStatutoryLeak,
          refused: row.refused,
          reasons: row.reasons,
        });
      }
    }

    const departments = [...deptBuckets.values()].map((b) => ({
      alias: b.alias,
      headcount: b.headcount,
      totalGross: formatGuidedMoney(b.totalGross, minorUnits),
      totalNet: formatGuidedMoney(b.totalNet, minorUnits),
      outlierCount: b.outlierCount,
      onboardingBlockerCount: b.onboardingBlockerCount,
    }));

    const GUIDED_BRIEF_SCHEMA_KEYWORDS = new Set([
      'draft',
      'approved',
      'paid',
      'closed',
      'missing',
      'unopened',
      'published',
      'locked',
      'global',
      'vn',
      'info',
      'warn',
      'block',
      'payroll',
      'brief',
      'risk',
      'status',
      'currency',
      'vietnamese',
      'english',
      'pre-approval',
      'approval',
      'review',
      'employee',
      'employees',
      'department',
      'departments',
      'step',
      'run',
      'net',
      'gross',
      'tax',
      'bank',
      'iban',
      'hr',
      'mfa',
      'ot',
      'pit',
      'bhxh',
      'bhyt',
      'bhtn',
      'kpcd',
      'nhân sự',
      'nhan su',
      'bảng lương',
      'bang luong',
      'lương',
      'luong',
      'thực lĩnh',
      'thuc linh',
      'hồ sơ',
      'ho so',
      'chấm công',
      'cham cong',
      'nghỉ phép',
      'nghi phep',
      'kỳ lương',
      'ky luong',
      'kiểm tra',
      'kiem tra',
      'phòng ban',
      'phong ban',
      'chi trả',
      'chi tra',
      'tuân thủ',
      'tuan thu',
      'usd',
      'vnd',
      'eur',
      'gbp',
      'jpy',
      'sgd',
      'aud',
      'cad',
      'thb',
      'myr',
      'idr',
      'php',
      'krw',
      'cny',
      'hkd',
      'twd',
      'inr',
      'kwd',
    ]);
    const isSafeForbiddenTerm = (raw: string): boolean => {
      const trimmed = raw.trim();
      if (trimmed.length < 2 || trimmed === HR_ERASED_NAME) return false;
      if (/^[ED]\d{1,4}$/iu.test(trimmed) || /^\d+$/u.test(trimmed)) return false;
      const lower = trimmed.normalize('NFC').toLowerCase();
      if (lower === runMeta.currency.toLowerCase()) return false;
      if (GUIDED_BRIEF_SCHEMA_KEYWORDS.has(lower)) return false;
      return true;
    };
    const forbiddenSet = new Set<string>();
    const addForbidden = (raw: string | null | undefined) => {
      if (!raw) return;
      const trimmed = raw.trim();
      if (isSafeForbiddenTerm(trimmed)) {
        forbiddenSet.add(trimmed);
      }
    };
    addForbidden(state.employerName);
    addForbidden(state.legalEntityId);
    addForbidden(runMeta.runId);
    for (const name of briefMeta.allEmployeeNames) addForbidden(name);
    for (const id of briefMeta.allEmployeeIds) addForbidden(id);
    for (const dept of orgDepts) {
      addForbidden(dept.name);
      addForbidden(dept.id);
    }

    const refusedIdSet = new Set(briefMeta.refusedEmployeeIds);
    const complianceFlaggedTotal = new Set(
      [
        ...briefMeta.complianceFlaggedEmployeeIds,
        ...(runMeta.localizationPack === 'global' ? briefMeta.vnStatutoryLeakEmployeeIds : []),
      ].filter((id) => !refusedIdSet.has(id)),
    ).size;

    return {
      runId: runMeta.runId,
      legalEntityId: state.legalEntityId,
      month: state.month,
      currency: runMeta.currency,
      localizationPack: runMeta.localizationPack,
      recommendedStep: state.recommendedStep,
      lang,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      source: {
        month: state.month,
        priorMonth: state.variance.baselineMonth,
        currency: runMeta.currency,
        localizationPack: runMeta.localizationPack,
        runStatus: runMeta.status,
        recommendedStep: state.recommendedStep,
        headcount: runMeta.headcount,
        payableCount: state.finalize.payout.payableCount,
        totalGross: state.variance.totals.gross.current,
        totalNet: state.variance.totals.net.current,
        totalEmployerCost: state.variance.totals.employerCost.current,
        totalEmployeeInsurance: state.variance.totals.employeeInsurance.current,
        totalPit: state.variance.totals.pit.current,
        timesheetStatus: state.inputs.sources.timesheetStatus,
        leavePending: state.inputs.sources.leavePending,
        unsyncedLeaveCount: briefMeta.unsyncedLeaveCount,
        overtimePending: state.inputs.sources.overtimePending,
        stage6bPendingSync: briefMeta.actionableStage6bPendingSync,
        unsyncedAttendancePayCount: briefMeta.unsyncedAttendancePayCount,
        unsyncedCommissions: state.inputs.sources.unsyncedCommissions,
        scheduledPayChangesDue: state.inputs.sources.scheduledPayChangesDue,
        staleCount: state.finalize.staleCount,
        refusedCount: state.finalize.refusedCount,
        blockingRulesCount: state.finalize.blockingRulesCount,
        flaggedCount: state.finalize.flaggedCount,
        onboardingBlockersTotal: state.inputs.onboardingBlockersTotal,
        varianceOutlierTotal: briefMeta.varianceOutlierEmployeeIds.length,
        complianceFlaggedTotal,
        vnStatutoryLeakTotal: briefMeta.vnStatutoryLeakEmployeeIds.length,
        missingBankCount: state.finalize.payout.missingBankCount,
        payslipReceiptsEligible: state.finalize.payslips.receipts.eligibleCount,
        payslipReceiptsPublished: state.finalize.payslips.receipts.publishedCount,
        obstacles: [...runMeta.obstacles],
        onboardingBlockerAliases: aliasesFor(
          briefMeta.onboardingBlockerEmployeeIds,
          briefMeta.aliasByEmployeeId,
        ),
        varianceOutlierAliases: aliasesFor(
          briefMeta.varianceOutlierEmployeeIds,
          briefMeta.aliasByEmployeeId,
        ),
        complianceFlaggedAliases: aliasesFor(
          briefMeta.complianceFlaggedEmployeeIds,
          briefMeta.aliasByEmployeeId,
        ),
        vnStatutoryLeakAliases: aliasesFor(
          briefMeta.vnStatutoryLeakEmployeeIds,
          briefMeta.aliasByEmployeeId,
        ),
        departments,
        employees,
      },
      forbiddenTerms: [...forbiddenSet],
    };
  },
});

export const payrollGuidedBriefAudit = defineCommand({
  name: 'hr.payroll.guided.brief_audit',
  input: zHrPayrollGuidedBriefAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrPayrollGuidedBriefAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    if (input.runId !== null) {
      const run = await ctx.trx
        .selectFrom('ludy_hr.payroll_run')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.runId)
        .executeTakeFirst();
      if (!run) throw runNotFound();
      await assertLegalEntityAllowed(ctx, run.legal_entity_id);
    }
    // Zero raw monetary amounts or employee PII in WORM audit_event.
    ctx.audit({
      runId: input.runId,
      month: input.month,
      currency: input.currency,
      lang: input.lang,
      aiOk: input.aiOk,
      aiOutcome: input.aiOutcome,
      checkCount: input.checkCount,
      flaggedCheckCount: input.flaggedCheckCount,
    });
    return { ok: true };
  },
});

export interface GuidedPayrollTodayWatchSignals {
  readyToReview: {
    runId: string;
    month: string;
    count: number;
    hasBlocking: boolean;
  } | null;
  payslipsUnpublished: {
    runId: string;
    month: string;
    count: number;
  } | null;
}

async function computeDraftRunTodayWatchSignal(
  ctx: QueryContext,
  draft: {
    id: string;
    legal_entity_id: string;
    month: string;
    currency: string;
    localization_pack: string;
  },
  today: string,
): Promise<{ count: number; hasBlocking: boolean }> {
  const legalEntityId = draft.legal_entity_id;
  const month = draft.month;
  const currency = draft.currency;
  const localizationPack: LocalizationPack =
    draft.localization_pack === 'global' ? 'global' : 'vn';
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);

  // Batch 1: minimal signal reads ONLY (zero payslip delivery state, zero finance settlement,
  // zero full variance breakdown/names/departments, zero full per-employee recalculation, zero ctx.openMany).
  const [
    timesheetRow,
    leavePendingRow,
    otPendingRow,
    pendingStage6b,
    lines,
    activeEmployees,
    baselineRun,
    attPolicyProbe,
    attLogProbe,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.leave_request')
      .select([sql<number>`pg_catalog.count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .where('start_on', '<=', mEnd)
      .where('end_on', '>=', mStart)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select([sql<number>`pg_catalog.count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .where('credit_to_comp_off', '=', false)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    loadPendingStage6bByEmployee(ctx, legalEntityId, month),
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([
        'employee_id',
        'employment_id',
        'kind',
        'status',
        'inputs',
        'checks',
        'rules_used',
        'gross',
        'pit',
        'net',
        'employee_insurance',
        'employer_insurance',
        'union_fee',
        sql<boolean>`CASE WHEN pg_catalog.jsonb_typeof(breakdown->'insurance'->'funds') = 'array' THEN pg_catalog.jsonb_array_length(breakdown->'insurance'->'funds') > 0 ELSE false END`.as(
          'has_insurance_funds',
        ),
        sql<string | null>`breakdown->'tax'->>'mode'`.as('tax_mode'),
        sql<number | null>`CASE WHEN pg_catalog.jsonb_typeof(breakdown->'tax'->'dependentsCounted') = 'number' THEN (breakdown->'tax'->>'dependentsCounted')::int ELSE NULL END`.as(
          'dependents_counted',
        ),
        sql<string | null>`breakdown->'tax'->>'incomeAfterInsurance'`.as('tax_income_after_ins'),
        sql<string | null>`breakdown->'tax'->>'personalDeduction'`.as('tax_personal_ded'),
        sql<string | null>`breakdown->'tax'->>'dependentDeduction'`.as('tax_dependent_ded'),
        sql<string | null>`breakdown->'tax'->>'pensionDeduction'`.as('tax_pension_ded'),
        sql<unknown>`CASE WHEN pg_catalog.jsonb_typeof(breakdown->'appliedDeductionRules') = 'array' THEN breakdown->'appliedDeductionRules' ELSE NULL END`.as(
          'applied_deduction_rules',
        ),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', draft.id)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'is_foreign',
        'birth_date',
        'phone',
        'address',
        'emergency_contact',
        'bank_code',
        sql<boolean>`national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('erased_at', 'is', null)
      .where((eb) => eb.or([eb('ended_on', 'is', null), eb('ended_on', '>=', mStart)]))
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .select(['r.id'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', legalEntityId)
      .where('r.month', '<', month)
      .where(legalEntityScopeSql('r.legal_entity_id'))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_hr.payroll_line as l')
            .select('l.id')
            .whereRef('l.org_id', '=', 'r.org_id')
            .whereRef('l.run_id', '=', 'r.id')
            .where('l.kind', 'in', ['pay', 'adjustment']),
        ),
      )
      .orderBy('r.month', 'desc')
      .orderBy('r.id', 'asc')
      .limit(1)
      .executeTakeFirst(),
    localizationPack === 'vn'
      ? ctx.trx
          .selectFrom('ludy_hr.attendance_bonus_policy')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('active', '=', true)
          .where(legalEntityScopeSql('legal_entity_id'))
          .limit(1)
          .executeTakeFirst()
      : Promise.resolve(undefined),
    localizationPack === 'vn'
      ? ctx.trx
          .selectFrom('ludy_hr.attendance_log')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('work_date', '>=', mStart)
          .where('work_date', '<=', mEnd)
          .where(legalEntityScopeSql('legal_entity_id'))
          .limit(1)
          .executeTakeFirst()
      : Promise.resolve(undefined),
  ]);

  const payLines = lines.filter((l) => l.kind === 'pay');
  const payLineByEmp = new Map(payLines.map((l) => [l.employee_id, l]));
  const payLineEmployeeIds = [...payLineByEmp.keys()];
  const activeEmployeeIds = activeEmployees.map((e) => e.id);

  // Batch 2: employment terms/docs for Stage 41 onboarding & line drift,
  // draft leave ledger rows, grouped baseline net/refused aggregates,
  // plus lightweight VN dependent counts / Global active deduction rules for non-structural staleness detection.
  const [
    empTermsRows,
    validDocRows,
    draftLeaveEntries,
    baselineAggRows,
    activeDepCountRows,
    activeGlobalRuleRows,
  ] = await Promise.all([
    activeEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'employee_id', 'contract_type', 'effective_from'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', activeEmployeeIds)
          .orderBy('effective_from', 'asc')
          .orderBy('id', 'asc')
          .execute()
      : Promise.resolve([]),
    activeEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.employee_document')
          .select(['employee_id', 'document_kind'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', activeEmployeeIds)
          .where('erased_at', 'is', null)
          .where('status', '=', 'valid')
          .where((eb) => eb.or([eb('expires_on', 'is', null), eb('expires_on', '>=', today)]))
          .execute()
      : Promise.resolve([]),
    payLineEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', payLineEmployeeIds)
          .where('month', '=', month)
          .where('kind', 'in', ['unpaid_leave', 'sickness_bhxh', 'maternity_bhxh'])
          .execute()
      : Promise.resolve([]),
    baselineRun
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'employee_id',
            sql<string>`COALESCE(pg_catalog.sum(CASE WHEN status = 'calculated' AND gross IS NOT NULL THEN COALESCE(net, 0) ELSE 0 END), 0)::text`.as(
              'net',
            ),
            sql<boolean>`COALESCE(pg_catalog.bool_or(status = 'refused'), false)`.as('has_refused'),
          ])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', '=', baselineRun.id)
          .where('kind', 'in', ['pay', 'adjustment'])
          .groupBy('employee_id')
          .execute()
      : Promise.resolve([]),
    localizationPack === 'vn' && payLineEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.payroll_dependent')
          .select(['employee_id', sql<number>`pg_catalog.count(*)::int`.as('n')])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', payLineEmployeeIds)
          .where('registered_on', '<=', mEnd)
          .where((eb) => eb.or([eb('ended_on', 'is', null), eb('ended_on', '>=', mStart)]))
          .groupBy('employee_id')
          .execute()
      : Promise.resolve([]),
    localizationPack === 'global' && payLineEmployeeIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.global_deduction_rule')
          .select([
            'id',
            'code',
            'label',
            'kind',
            'calc_mode',
            'flat_amount',
            'rate_pct',
            'applies_to_all',
            'employee_id',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('currency', '=', currency)
          .where('active', '=', true)
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute()
      : Promise.resolve([]),
  ]);

  const termsAscByEmp = new Map<string, (typeof empTermsRows)[number][]>();
  for (const t of empTermsRows) {
    const list = termsAscByEmp.get(t.employee_id);
    if (list) list.push(t);
    else termsAscByEmp.set(t.employee_id, [t]);
  }
  const validDocsByEmp = new Map<string, Set<HrEmployeeDocumentKind>>();
  for (const doc of validDocRows) {
    let set = validDocsByEmp.get(doc.employee_id);
    if (!set) {
      set = new Set<HrEmployeeDocumentKind>();
      validDocsByEmp.set(doc.employee_id, set);
    }
    set.add(doc.document_kind as HrEmployeeDocumentKind);
  }
  const activeDepCountByEmp = new Map<string, number>();
  for (const depRow of activeDepCountRows) {
    activeDepCountByEmp.set(depRow.employee_id, Number(depRow.n));
  }

  // Stage 41 onboarding payroll blockers + lightweight drift check (missing/changed/orphaned lines,
  // VN foreign-insurance / progressive PIT dependent changes, and Global active deduction rule changes)
  // without running per-employee payroll recalculation (`computeDraftRunStalenessCore` / `figuresOf`).
  const eligibleTermIdByEmp = new Map<string, string>();
  const isForeignByEmp = new Map<string, boolean>();
  const onboardingBlockerEmpIds: string[] = [];
  for (const emp of activeEmployees) {
    const termForMonth = termsInForceForMonth(termsAscByEmp.get(emp.id) ?? [], month);
    if (!termForMonth) continue;
    eligibleTermIdByEmp.set(emp.id, termForMonth.id);
    isForeignByEmp.set(emp.id, Boolean(emp.is_foreign));
    const completeness = evaluateEmployeeCompleteness({
      localizationPack,
      erased: false,
      contractType: (termForMonth.contract_type as HrContractType | null) ?? null,
      hasBirthDate: emp.birth_date !== null,
      hasPhone: emp.phone !== null && emp.phone.trim().length > 0,
      hasAddress: emp.address !== null && emp.address.trim().length > 0,
      hasEmergencyContact:
        emp.emergency_contact !== null && emp.emergency_contact.trim().length > 0,
      hasNationalId: emp.has_national_id === true,
      hasTaxCode: emp.has_tax_code === true,
      hasInsuranceNumber: emp.has_insurance_number === true,
      hasBankCode: emp.bank_code !== null && emp.bank_code.trim().length > 0,
      hasBankAccount: emp.has_bank_account === true,
      validDocumentKinds: validDocsByEmp.get(emp.id) ?? new Set<HrEmployeeDocumentKind>(),
    });
    if (completeness.payrollBlockingMissing.length > 0) {
      onboardingBlockerEmpIds.push(emp.id);
    }
  }

  const globalMinorUnits = localizationPack === 'global' ? payrollCurrencyMinorUnits(currency) : 0;
  let staleCount = 0;
  for (const [empId, termId] of eligibleTermIdByEmp) {
    const payLine = payLineByEmp.get(empId);
    if (!payLine || payLine.employment_id !== termId) {
      staleCount += 1;
      continue;
    }
    if (payLine.status !== 'calculated') continue;

    if (localizationPack === 'vn') {
      const lineRules = Array.isArray(payLine.rules_used) ? (payLine.rules_used as RuleRef[]) : [];
      const hasInsuranceRate = lineRules.some((r) => r.kind === 'insurance_rate');
      if (hasInsuranceRate) {
        const hasForeignRule = lineRules.some((r) => r.kind === 'foreign_insurance');
        if (hasForeignRule !== Boolean(isForeignByEmp.get(empId))) {
          staleCount += 1;
          continue;
        }
      }
      if (payLine.tax_mode === 'progressive') {
        const currentDeps = activeDepCountByEmp.get(empId) ?? 0;
        const storedDeps = payLine.dependents_counted ?? 0;
        // Crossing between 0 and 1+ dependents changes `rules_used` (`pit_deduction/dependent*`) even when PIT stays 0.
        if ((currentDeps === 0) !== (storedDeps === 0)) {
          staleCount += 1;
        } else if (currentDeps > storedDeps) {
          if (safeMoney(payLine.pit).greaterThan(0)) {
            staleCount += 1;
          }
        } else if (currentDeps < storedDeps) {
          if (safeMoney(payLine.pit).greaterThan(0)) {
            staleCount += 1;
          } else {
            const perDepDed =
              storedDeps > 0 ? safeMoney(payLine.tax_dependent_ded).div(storedDeps) : money(0);
            const newDepDed = perDepDed.mul(currentDeps);
            const newAssessable = safeMoney(payLine.tax_income_after_ins)
              .minus(safeMoney(payLine.tax_personal_ded))
              .minus(newDepDed)
              .minus(safeMoney(payLine.tax_pension_ded));
            if (newAssessable.greaterThan(0)) {
              staleCount += 1;
            }
          }
        }
      }
    } else {
      const matchingRules = activeGlobalRuleRows.filter(
        (r) => r.applies_to_all || r.employee_id === empId,
      );
      const rawStored = Array.isArray(payLine.applied_deduction_rules)
        ? (payLine.applied_deduction_rules as Array<Record<string, unknown>>)
        : [];
      const storedByRuleId = new Map<string, Record<string, unknown>>();
      let storedValid = true;
      for (const item of rawStored) {
        if (!item || typeof item !== 'object' || typeof item.ruleId !== 'string') {
          storedValid = false;
          break;
        }
        storedByRuleId.set(item.ruleId, item);
      }
      const lineGross = safeMoney(payLine.gross);
      const ruleSetChanged =
        !storedValid ||
        matchingRules.length !== storedByRuleId.size ||
        matchingRules.some((rule) => {
          const stored = storedByRuleId.get(rule.id);
          if (!stored) return true;
          if (
            stored.code !== rule.code ||
            stored.label !== rule.label ||
            stored.kind !== rule.kind ||
            stored.calcMode !== rule.calc_mode
          ) {
            return true;
          }
          const expectedAmount =
            rule.calc_mode === 'flat'
              ? safeMoney(rule.flat_amount).toDecimalPlaces(globalMinorUnits)
              : lineGross
                  .times(safeMoney(rule.rate_pct))
                  .div(100)
                  .toDecimalPlaces(globalMinorUnits);
          return !safeMoney(stored.amount).equals(expectedAmount);
        });
      if (ruleSetChanged) {
        staleCount += 1;
      }
    }
  }
  for (const empId of payLineByEmp.keys()) {
    if (!eligibleTermIdByEmp.has(empId)) {
      staleCount += 1;
    }
  }

  let draftPaidStage6bPending = 0;
  let skippedStage6bPendingItems = 0;
  let hasStoredAttendanceInputs = false;
  for (const line of payLineByEmp.values()) {
    const parsedLineInputs = parseInputs(line.inputs);
    if (
      parsedLineInputs.attendanceWorkedDays != null ||
      parsedLineInputs.attendanceBonusFromPolicy === true
    ) {
      hasStoredAttendanceInputs = true;
    }
    const pendingEmp = pendingStage6b.byEmployee.get(line.employee_id);
    if (!pendingEmp) continue;
    draftPaidStage6bPending +=
      pendingEmp.advance +
      pendingEmp.retroPay +
      pendingEmp.expenseReimbursement +
      pendingEmp.offsetDeduction;
    if (
      pendingEmp.advance > 0 &&
      !shouldSyncStage6bField(parsedLineInputs.advanceFromRequests, parsedLineInputs.advance)
    ) {
      skippedStage6bPendingItems += pendingEmp.advance;
    }
    if (
      pendingEmp.retroPay > 0 &&
      !shouldSyncStage6bField(parsedLineInputs.retroPayFromAdjustments, parsedLineInputs.retroPay)
    ) {
      skippedStage6bPendingItems += pendingEmp.retroPay;
    }
    if (
      pendingEmp.expenseReimbursement > 0 &&
      !shouldSyncStage6bField(
        parsedLineInputs.expenseReimbursementFromExpenses,
        parsedLineInputs.expenseReimbursement,
      )
    ) {
      skippedStage6bPendingItems += pendingEmp.expenseReimbursement;
    }
    if (
      pendingEmp.offsetDeduction > 0 &&
      !shouldSyncStage6bField(
        parsedLineInputs.offsetFromAdjustments,
        parsedLineInputs.offsetDeduction,
      )
    ) {
      skippedStage6bPendingItems += pendingEmp.offsetDeduction;
    }
  }
  const actionableStage6bPendingSync = Math.max(
    0,
    draftPaidStage6bPending - skippedStage6bPendingItems,
  );

  const eligibleEmployeeIds = [...eligibleTermIdByEmp.keys()];
  const needsAttendancePayCheck =
    localizationPack === 'vn' &&
    payLines.length > 0 &&
    (Boolean(attPolicyProbe) || Boolean(attLogProbe) || hasStoredAttendanceInputs);
  const [unsyncedCommissions, unsyncedAttendancePayCount, dueScheduledPayChanges] =
    await Promise.all([
      currency.toUpperCase() === 'VND' && eligibleEmployeeIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_hr.commission_statement_line')
            .select([sql<number>`pg_catalog.count(*)::int`.as('n')])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('period_month', '=', month)
            .where('status', '=', 'approved')
            .where('payroll_run_id', 'is', null)
            .where('employee_id', 'in', eligibleEmployeeIds)
            .where(legalEntityScopeSql('legal_entity_id'))
            .executeTakeFirst()
            .then((row) => Number(row?.n ?? 0))
        : Promise.resolve(0),
      needsAttendancePayCheck
        ? countUnsyncedAttendancePayLinesCore(ctx, draft.id)
        : Promise.resolve(0),
      loadDueScheduledPayChangesForMonth(ctx, legalEntityId, month),
    ]);

  const { unsyncedLeaveCount } = countUnsyncedLeaveForDraftPayLines(
    payLines,
    draftLeaveEntries,
    localizationPack,
  );

  // Fold current & baseline net per employee for exact >= 20% variance outliers + refused lines.
  const currentNetByEmp = new Map<string, DecimalValue>();
  const currentRefusedEmpIds = new Set<string>();
  const varianceEmpIdSet = new Set<string>();
  for (const line of lines) {
    if (line.kind !== 'pay' && line.kind !== 'adjustment') continue;
    varianceEmpIdSet.add(line.employee_id);
    if (line.status === 'refused') {
      currentRefusedEmpIds.add(line.employee_id);
      continue;
    }
    if (line.status === 'calculated' && line.gross !== null) {
      currentNetByEmp.set(
        line.employee_id,
        (currentNetByEmp.get(line.employee_id) ?? money(0)).plus(safeMoney(line.net)),
      );
    }
  }

  const baselineNetByEmp = new Map<string, DecimalValue>();
  const baselineRefusedEmpIds = new Set<string>();
  for (const bRow of baselineAggRows) {
    varianceEmpIdSet.add(bRow.employee_id);
    baselineNetByEmp.set(bRow.employee_id, safeMoney(bRow.net));
    if (bRow.has_refused) baselineRefusedEmpIds.add(bRow.employee_id);
  }

  const hasBaselineRun = baselineRun !== undefined;
  const varianceOutlierEmpIds: string[] = [];
  for (const empId of varianceEmpIdSet) {
    if (currentRefusedEmpIds.has(empId) || baselineRefusedEmpIds.has(empId)) {
      varianceOutlierEmpIds.push(empId);
      continue;
    }
    if (!hasBaselineRun) continue;
    const baseNet = baselineNetByEmp.get(empId) ?? money(0);
    if (baseNet.isZero()) continue;
    const currNet = currentNetByEmp.get(empId) ?? money(0);
    const deltaNet = currNet.minus(baseNet);
    if (deltaNet.abs().mul(100).greaterThanOrEqualTo(baseNet.abs().mul(20))) {
      varianceOutlierEmpIds.push(empId);
    }
  }

  // Compliance blockers: refused lines, unconfirmed blocking rules, non-refused compliance flags,
  // and Global Mode VN statutory leak guard.
  const refusedLines = lines.filter((l) => l.status === 'refused');
  const refusedCount = refusedLines.length;
  const refusedEmployeeIds = [...new Set(refusedLines.map((l) => l.employee_id))];
  const refusedEmployeeIdSet = new Set(refusedEmployeeIds);
  const blockingRulesCount = listRulesUsed(
    payLines
      .filter((l) => l.status === 'calculated')
      .map((l) => ({
        rulesUsed: Array.isArray(l.rules_used) ? (l.rules_used as RuleRef[]) : [],
      })),
    PAYROLL_RULES,
  ).commentary.length;

  const complianceFlaggedEmpIds: string[] = [];
  for (const line of payLines) {
    if (refusedEmployeeIdSet.has(line.employee_id)) continue;
    const lineChecks = checksOf(line.checks);
    const minimum = lineChecks.find((c) => c.id === 'minimum_wage');
    const hasNonRefusedComplianceFlag =
      lineChecks.some(
        (c) =>
          (c.id === 'minimum_wage' || c.id === 'deduction_cap' || c.id === 'overtime_cap') &&
          !c.ok,
      ) ||
      (minimum !== undefined && line.net !== null && money(line.net).lessThan(money(minimum.limit)));
    if (hasNonRefusedComplianceFlag) {
      complianceFlaggedEmpIds.push(line.employee_id);
    }
  }

  const vnLeakEmpIdSet = new Set<string>();
  if (localizationPack === 'global') {
    for (const line of lines) {
      if (hasVnStatutoryLeak(line)) {
        vnLeakEmpIdSet.add(line.employee_id);
      }
    }
  }

  const timesheetStatus: HrGuidedTimesheetState = timesheetRow
    ? (timesheetRow.status as HrGuidedTimesheetState)
    : 'unopened';
  const checks = evaluateGuidedPayrollChecks({
    localizationPack,
    currency,
    runStatus: 'draft',
    timesheetStatus,
    leavePending: Number(leavePendingRow?.n ?? 0),
    overtimePending: Number(otPendingRow?.n ?? 0),
    stage6bPendingSync: actionableStage6bPendingSync,
    unsyncedCommissions,
    scheduledPayChangesDue: dueScheduledPayChanges.count,
    unsyncedLeaveCount,
    unsyncedAttendancePayCount,
    staleCount,
    onboardingBlockersTotal: onboardingBlockerEmpIds.length,
    onboardingBlockerEmployeeIds: onboardingBlockerEmpIds,
    varianceOutlierEmployeeIds: varianceOutlierEmpIds,
    refusedCount,
    refusedEmployeeIds,
    blockingRulesCount,
    complianceFlaggedEmployeeIds: complianceFlaggedEmpIds,
    vnStatutoryLeakEmployeeIds: [...vnLeakEmpIdSet],
    aliasByEmployeeId: new Map(),
  });

  const count = checks.reduce((sum, c) => sum + c.count, 0);
  const hasBlocking = checks.some((c) => c.severity === 'block');
  return { count, hasBlocking };
}

/**
 * Loads Stage 42 content-free Vy guided payroll watch signals for `hr.today` (#12351).
 * Strictly owner/admin scoped via `legalEntityScopeSql`, zero `ctx.openMany` unsealing,
 * uses a lightweight draft watch-signal loader (no full payslip/staleness/variance recomputation),
 * and returns counts/month/runId ONLY (zero employee names, zero salary amounts, zero PII).
 */
export async function loadGuidedPayrollTodayWatchSignals(
  ctx: QueryContext,
): Promise<GuidedPayrollTodayWatchSignals> {
  const today = vietnamDay(new Date());
  const [draftRuns, unpublishedRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'draft')
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('month', 'desc')
      .orderBy('id', 'asc')
      .limit(3)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .innerJoin('ludy_hr.payroll_line as l', (j) =>
        j
          .onRef('l.org_id', '=', 'r.org_id')
          .onRef('l.run_id', '=', 'r.id')
          .on('l.kind', '=', 'pay')
          .on('l.status', '=', 'calculated'),
      )
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
      )
      .select([
        'r.id',
        'r.month',
        sql<number>`pg_catalog.count(l.id)::int`.as('unpublished_count'),
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.status', 'in', ['approved', 'paid'])
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('r.legal_entity_id'))
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1 FROM ludy_hr.payslip_receipt pr
           WHERE pr.org_id = r.org_id
             AND pr.run_id = r.id
             AND pr.employee_id = l.employee_id
        )`,
      )
      .groupBy(['r.id', 'r.month'])
      .orderBy('r.month', 'desc')
      .orderBy('r.id', 'asc')
      .limit(1)
      .executeTakeFirst(),
  ]);

  let readyToReview: GuidedPayrollTodayWatchSignals['readyToReview'] = null;
  for (const draft of draftRuns) {
    const { count, hasBlocking } = await computeDraftRunTodayWatchSignal(ctx, draft, today);
    if (count > 0) {
      if (hasBlocking) {
        readyToReview = { runId: draft.id, month: draft.month, count, hasBlocking: true };
        break;
      }
      if (!readyToReview) {
        readyToReview = { runId: draft.id, month: draft.month, count, hasBlocking: false };
      }
    }
  }

  const payslipsUnpublished: GuidedPayrollTodayWatchSignals['payslipsUnpublished'] =
    unpublishedRow && Number(unpublishedRow.unpublished_count) > 0
      ? {
          runId: unpublishedRow.id,
          month: unpublishedRow.month,
          count: Number(unpublishedRow.unpublished_count),
        }
      : null;

  return { readyToReview, payslipsUnpublished };
}

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() command collection shape.
export const hrPayrollGuidedCommands: CommandDef<any, any>[] = [
  payrollGuidedSyncAll,
  payrollGuidedPublishPayslips,
  payrollGuidedBriefAudit,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrPayrollGuidedQueries: QueryDef<any, any>[] = [
  payrollGuidedState,
  payrollGuidedAiStatus,
  payrollGuidedBrief,
  payrollGuidedBriefRead,
];
