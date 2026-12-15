// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28C (S28C-1, #9005): Unified Monthly Payroll Close Hub (`hr.payroll.close_hub.read`),
// AI kill-switch/budget status query (`hr.payroll.close_hub.ai_status`), and zero-PII audit
// command (`hr.payroll.close_hub.ai_audit`).
// Architecture & security invariants:
// - Zero database migrations, zero cross-module SQL into `ludy_finance`, zero `ctx.openMany` unsealing.
// - Enforces MANAGERS + permission `hr.payroll.run` + `assertLegalEntityAllowed` + `legalEntityScopeSql`.
// - Flat single-table Kysely queries + safe cross-query calls (`computePayrollGlReconcile`,
//   `computeBhxhFundReconcile`, `hr.payroll.payment.amounts`, `finance.payroll.settlement`, `computePayrollVarianceCore`).
// - All monetary totals and deltas use `decimal.js` (`money`, `toMoney`) from `@ludy/l10n-vn`.
import { sql } from 'kysely';
import {
  zHrPayrollCloseHubAiAuditCommandInput,
  zHrPayrollCloseHubAiStatusInput,
  zHrPayrollCloseHubReadInput,
  type HrPayrollBhxhReconcileResult,
  type HrPayrollCloseBhxhStatus,
  type HrPayrollCloseGateBhxhC12,
  type HrPayrollCloseGateDisbursementBank,
  type HrPayrollCloseGateGlReconcile,
  type HrPayrollCloseGatePayslipDelivery,
  type HrPayrollCloseGatePrecloseInputs,
  type HrPayrollCloseGateRunApproval,
  type HrPayrollCloseGlStatus,
  type HrPayrollCloseHubAiAuditCommandInput,
  type HrPayrollCloseHubAiStatusInput,
  type HrPayrollCloseHubAiStatusResult,
  type HrPayrollCloseHubReadInput,
  type HrPayrollCloseHubResult,
  type HrPayrollCloseOverallStatus,
  type HrPayrollClosePaymentVoucherStatus,
  type HrPayrollCloseRunState,
  type HrPayrollCloseStep,
  type HrPayrollCloseStepStatus,
  type HrPayrollGlReconcileResult,
  type HrRunPaymentAmounts,
  type HrTimesheetPeriodStatus,
  type PayrollSettlement,
} from '@ludy/kernel-contract';
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type CommandDef,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { computeBhxhFundReconcile } from './bhxh-fund-reconcile.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { monthEnd, monthStart } from './payroll-dates.ts';
import { computePayrollGlReconcile } from './payroll-gl-reconcile.ts';
import { computePayrollVarianceCore } from './payroll-variance.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';

const FROZEN_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;

const RECOVERABLE_FINANCE_CODES: ReadonlySet<string> = new Set([
  'MODULE_OFF',
  'FINANCE_LEDGER_UNCONFIGURED',
  'FINANCE_BOOKS_UNCONFIGURED',
  'PERIOD_TOO_LARGE',
  'NOT_FOUND',
  'QUERY_NOT_FOUND',
  'COMMAND_NOT_FOUND',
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

function isRecoverableCrossModuleError(error: unknown): boolean {
  return error instanceof DomainError && RECOVERABLE_FINANCE_CODES.has(error.code);
}

async function computeGlSafely(
  ctx: CommandContext,
  month: string,
  legalEntityId: string,
): Promise<HrPayrollGlReconcileResult | null> {
  if (!ctx.installed('finance')) return null;
  try {
    return await computePayrollGlReconcile(ctx, { month, legalEntityId });
  } catch (error) {
    if (isRecoverableCrossModuleError(error)) return null;
    throw error;
  }
}

async function computeBhxhSafely(
  ctx: CommandContext,
  month: string,
  legalEntityId: string,
): Promise<HrPayrollBhxhReconcileResult | null> {
  try {
    return await computeBhxhFundReconcile(ctx, { month, legalEntityId });
  } catch (error) {
    if (isRecoverableCrossModuleError(error)) return null;
    throw error;
  }
}

async function queryPaymentAmountsSafely(
  ctx: CommandContext,
  runId: string,
): Promise<HrRunPaymentAmounts | null> {
  try {
    const res = await ctx.query<HrRunPaymentAmounts[]>('hr.payroll.payment.amounts', {
      runIds: [runId],
    });
    if (res.status !== 'ok') return null;
    return res.value.find((item) => item.runId === runId) ?? null;
  } catch (error) {
    if (isRecoverableCrossModuleError(error)) return null;
    throw error;
  }
}

async function queryFinanceSettlementSafely(
  ctx: CommandContext,
  runId: string,
): Promise<{ available: boolean; settlement: PayrollSettlement | null }> {
  if (!ctx.installed('finance')) return { available: false, settlement: null };
  try {
    const res = await ctx.query<PayrollSettlement>('finance.payroll.settlement', { runId });
    if (res.status === 'not_installed') return { available: false, settlement: null };
    return { available: true, settlement: res.value };
  } catch (error) {
    if (isRecoverableCrossModuleError(error)) return { available: false, settlement: null };
    throw error;
  }
}

function classifyGlGateStatus(args: {
  runState: HrPayrollCloseRunState;
  glRes: HrPayrollGlReconcileResult | null;
  settlement: PayrollSettlement | null;
}): HrPayrollCloseGateGlReconcile {
  const { runState, glRes, settlement } = args;
  if (!glRes || !glRes.glAvailable) {
    return {
      status: 'finance_unavailable',
      voucherPosted: false,
      glTotalDelta: '0',
    };
  }
  if (runState === 'missing' || runState === 'draft' || glRes.frozenRunCount === 0) {
    return {
      status: 'not_ready',
      voucherPosted: false,
      glTotalDelta: '0',
    };
  }

  const glTotalDelta = toMoney(money(glRes.totals.accrualDelta));
  const voucherPosted =
    settlement !== null
      ? settlement.posting.status === 'posted'
      : glRes.proposals.approvedPostingCount > 0 || !money(glRes.totals.glPeriodCredit).isZero();

  let status: HrPayrollCloseGlStatus;
  if (glRes.accounts.some((a) => a.status === 'mismatch')) {
    status = 'mismatch';
  } else if (
    !voucherPosted &&
    (glRes.accounts.some((a) => a.status === 'unposted') ||
      (money(glRes.totals.expectedAccrued).greaterThan(0) &&
        money(glRes.totals.glPeriodCredit).isZero()))
  ) {
    status = 'unposted';
  } else if (!money(glTotalDelta).isZero()) {
    status = 'mismatch';
  } else {
    status = 'matched';
  }

  return {
    status,
    voucherPosted,
    glTotalDelta,
  };
}

function classifyPaymentVoucherStatus(args: {
  financeInstalled: boolean;
  runState: HrPayrollCloseRunState;
  payableCount: number;
  paymentAmounts: HrRunPaymentAmounts | null;
  settlementCheck: { available: boolean; settlement: PayrollSettlement | null };
}): HrPayrollClosePaymentVoucherStatus {
  const { financeInstalled, runState, payableCount, paymentAmounts, settlementCheck } = args;
  if (!financeInstalled || !settlementCheck.available) {
    return 'finance_unavailable';
  }
  if (runState === 'missing' || runState === 'draft') {
    return 'not_ready';
  }
  const settlement = settlementCheck.settlement;
  if (!settlement) {
    return 'finance_unavailable';
  }
  if (runState === 'paid' || runState === 'closed') {
    return 'verified';
  }

  const netStatus = settlement.payments.net_pay.status;
  if (netStatus === 'recorded') {
    return 'verified';
  }
  if (
    payableCount === 0 &&
    paymentAmounts !== null &&
    Object.keys(paymentAmounts.amounts).length === 0
  ) {
    return 'verified';
  }
  if (
    netStatus === 'pending' ||
    settlement.payments.insurance.status === 'pending' ||
    settlement.payments.union.status === 'pending' ||
    settlement.payments.tax.status === 'pending'
  ) {
    return 'prepared';
  }
  return 'unpaid';
}

export async function computePayrollCloseHub(
  ctx: CommandContext,
  rawInput: HrPayrollCloseHubReadInput,
): Promise<HrPayrollCloseHubResult> {
  userOf(ctx.actor);
  const parsed = zHrPayrollCloseHubReadInput.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  await assertLegalEntityAllowed(ctx, entity.id);

  const month = parsed.month;
  const mStart = monthStart(month);
  const mEnd = monthEnd(month);
  const financeInstalled = ctx.installed('finance');

  // Run GL reconciliation first because `computePayrollGlReconcile` enters `WriteScope` via
  // `ctx.tryRun('finance.payroll_posting.regime', ...)`, which must not overlap sibling `ctx.trx` work (#1710).
  const glRes = await computeGlSafely(ctx, month, entity.id);

  // 1. Batch-load target month payroll run, pre-close request counts, timesheet period,
  //    departing employees, bank template presence, and BHXH C12 reconcile.
  const [
    targetRun,
    priorApprovedRun,
    pendingLeaveAgg,
    pendingOtAgg,
    pendingCorrectionAgg,
    timesheetPeriodRow,
    departingEmployees,
    bankTemplateRow,
    bhxhRes,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .select(['r.id'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', entity.id)
      .where('r.month', '<', month)
      .where('r.status', 'in', [...FROZEN_RUN_STATUSES])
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
      .orderBy('r.created_at', 'desc')
      .orderBy('r.id', 'asc')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.leave_request')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .where('start_on', '<=', mEnd)
      .where('end_on', '>=', mStart)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.overtime_request')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .where('work_date', '>=', mStart)
      .where('work_date', '<=', mEnd)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select([sql<number>`COUNT(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .where('attendance_date', '>=', mStart)
      .where('attendance_date', '<=', mEnd)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.timesheet_period')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('month', '=', month)
      .where(legalEntityScopeSql('legal_entity_id'))
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('erased_at', 'is', null)
      .where('ended_on', '>=', mStart)
      .where('ended_on', '<=', mEnd)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_bank_template')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where(legalEntityScopeSql('legal_entity_id'))
      .limit(1)
      .executeTakeFirst(),
    computeBhxhSafely(ctx, month, entity.id),
  ]);

  const runState: HrPayrollCloseRunState = targetRun
    ? (targetRun.status as HrPayrollCloseRunState)
    : 'missing';
  const runId = targetRun?.id ?? null;

  // 2. Load unsettled offboarding departures ending in `month` (flat single-table queries).
  const departingIds = departingEmployees.map((e) => e.id);
  let unsettledOffboardingCount = 0;
  if (departingIds.length > 0) {
    const [offboardingTasks, assignedAssets] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.offboarding_task')
        .select(['employee_id', 'category', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity.id)
        .where('employee_id', 'in', departingIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_asset_handover')
        .select(['employee_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity.id)
        .where('employee_id', 'in', departingIds)
        .where('status', '=', 'assigned')
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute(),
    ]);
    const pendingTaskByEmp = new Set<string>();
    const completedSettlementByEmp = new Set<string>();
    for (const t of offboardingTasks) {
      if (t.status === 'pending') pendingTaskByEmp.add(t.employee_id);
      if (t.category === 'settlement' && t.status === 'completed') {
        completedSettlementByEmp.add(t.employee_id);
      }
    }
    const assignedAssetByEmp = new Set(assignedAssets.map((a) => a.employee_id));
    for (const empId of departingIds) {
      if (
        pendingTaskByEmp.has(empId) ||
        assignedAssetByEmp.has(empId) ||
        !completedSettlementByEmp.has(empId)
      ) {
        unsettledOffboardingCount += 1;
      }
    }
  }

  // 3. Load run lines, variance vs prior approved run, payment amounts, settlement, and payslips.
  let headcount = 0;
  let refusedLinesCount = 0;
  let grossTotal = money(0);
  let empInsuranceTotal = money(0);
  let pitTotal = money(0);
  let netTotal = money(0);
  let employerCostTotal = money(0);
  let varianceWarningCount = 0;
  let varianceAnomalyCount = 0;
  const hasPriorApprovedRun = Boolean(priorApprovedRun);

  let payableCount = 0;
  let bankReadyCount = 0;
  let missingBankCount = 0;
  let publishedCount = 0;
  let confirmedCount = 0;
  let disputedCount = 0;
  let emailedCount = 0;
  let failedEmailCount = 0;

  let paymentAmounts: HrRunPaymentAmounts | null = null;
  let settlementCheck: { available: boolean; settlement: PayrollSettlement | null } = {
    available: financeInstalled,
    settlement: null,
  };

  if (targetRun) {
    const [runLines, varianceCore, receiptRows, emailRows, amountsRes, settlementRes] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'id',
            'employee_id',
            'kind',
            'status',
            'gross',
            'employee_insurance',
            'pit',
            'net',
            'employer_cost',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', '=', targetRun.id)
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute(),
        priorApprovedRun
          ? computePayrollVarianceCore(ctx, {
              runId: targetRun.id,
              baselineRunId: priorApprovedRun.id,
              includeNames: false,
            }).catch((error: unknown) => {
              if (error instanceof DomainError && error.code === 'HR_RUN_NOT_FOUND') {
                return null;
              }
              throw error;
            })
          : Promise.resolve(null),
        ctx.trx
          .selectFrom('ludy_hr.payslip_receipt')
          .select(['status'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', '=', targetRun.id)
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.payslip_email_delivery')
          .select(['status'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', '=', targetRun.id)
          .where('notice_kind', '=', 'payslip')
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute(),
        queryPaymentAmountsSafely(ctx, targetRun.id),
        queryFinanceSettlementSafely(ctx, targetRun.id),
      ]);

    paymentAmounts = amountsRes;
    settlementCheck = settlementRes;

    const netByEmployee = new Map<string, DecimalValue>();
    for (const line of runLines) {
      if (line.kind === 'pay') headcount += 1;
      if (line.status === 'refused') {
        refusedLinesCount += 1;
        continue;
      }
      if (line.status !== 'calculated') continue;

      grossTotal = grossTotal.plus(safeMoney(line.gross));
      empInsuranceTotal = empInsuranceTotal.plus(safeMoney(line.employee_insurance));
      pitTotal = pitTotal.plus(safeMoney(line.pit));
      const lineNet = safeMoney(line.net);
      netTotal = netTotal.plus(lineNet);
      employerCostTotal = employerCostTotal.plus(safeMoney(line.employer_cost));
      netByEmployee.set(
        line.employee_id,
        (netByEmployee.get(line.employee_id) ?? money(0)).plus(lineNet),
      );
    }

    if (varianceCore) {
      varianceWarningCount = varianceCore.headcount.flaggedCount;
      varianceAnomalyCount = varianceCore.allRows.filter(
        (r) =>
          r.reasons.includes('net_jump_over_20pct') || r.reasons.includes('refused_line'),
      ).length;
    }

    // Presence-only check on `bank_account_sealed IS NOT NULL` (zero `ctx.openMany`).
    const payableIds = [...netByEmployee.entries()]
      .filter(([, amt]) => amt.greaterThan(0))
      .map(([empId]) => empId);
    payableCount = payableIds.length;
    if (payableIds.length > 0) {
      const bankPresenceRows = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select([
          'id',
          'erased_at',
          sql<boolean>`bank_account_sealed IS NOT NULL`.as('has_bank_account'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity.id)
        .where('id', 'in', payableIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute();
      for (const emp of bankPresenceRows) {
        if (emp.erased_at === null && emp.has_bank_account === true) {
          bankReadyCount += 1;
        }
      }
      missingBankCount = Math.max(0, payableCount - bankReadyCount);
    }

    publishedCount = receiptRows.length;
    for (const r of receiptRows) {
      if (r.status === 'confirmed') confirmedCount += 1;
      else if (r.status === 'disputed') disputedCount += 1;
    }

    for (const e of emailRows) {
      if (e.status === 'sent') emailedCount += 1;
      else if (e.status === 'failed') failedEmailCount += 1;
    }
  }

  // 4. Assemble all 6 gate summaries.
  const runApproval: HrPayrollCloseGateRunApproval = {
    runState,
    runId,
    headcount,
    refusedLinesCount,
    totals: {
      gross: toMoney(grossTotal),
      employeeInsurance: toMoney(empInsuranceTotal),
      pit: toMoney(pitTotal),
      net: toMoney(netTotal),
      employerCost: toMoney(employerCostTotal),
    },
    hasPriorApprovedRun,
    varianceWarningCount,
    varianceAnomalyCount,
  };

  const timesheetPeriodStatus: HrTimesheetPeriodStatus | 'unopened' = timesheetPeriodRow
    ? (timesheetPeriodRow.status as HrTimesheetPeriodStatus)
    : 'unopened';
  const timesheetFrozen = timesheetPeriodStatus === 'locked';
  const pendingLeaveCount = Number(pendingLeaveAgg?.n ?? 0);
  const pendingOvertimeCount = Number(pendingOtAgg?.n ?? 0);
  const pendingAttendanceCorrectionsCount = Number(pendingCorrectionAgg?.n ?? 0);

  const precloseInputs: HrPayrollCloseGatePrecloseInputs = {
    pendingLeaveCount,
    pendingOvertimeCount,
    pendingAttendanceCorrectionsCount,
    timesheetPeriodStatus,
    timesheetFrozen,
    unsettledOffboardingCount,
  };

  const glReconcile = classifyGlGateStatus({
    runState,
    glRes,
    settlement: settlementCheck.settlement,
  });

  let bhxhStatus: HrPayrollCloseBhxhStatus = 'not_ready';
  const c12Imported = bhxhRes?.c12.imported ?? false;
  const c12TotalDelta = bhxhRes && bhxhRes.approvedRunCount > 0 ? toMoney(money(bhxhRes.c12.diffTotal)) : '0';
  const d02MovementCount = bhxhRes && bhxhRes.approvedRunCount > 0 ? bhxhRes.movements.d02Total : 0;
  const missingInsuranceNumberCount = bhxhRes?.tk1ts.missingInsuranceCount ?? 0;
  if (
    bhxhRes &&
    bhxhRes.approvedRunCount > 0 &&
    runState !== 'missing' &&
    runState !== 'draft'
  ) {
    if (!c12Imported) {
      bhxhStatus = 'missing_c12';
    } else if (
      !money(c12TotalDelta).isZero() ||
      bhxhRes.c12.missingCount > 0 ||
      bhxhRes.c12.extraCount > 0 ||
      bhxhRes.c12.diffCount > 0
    ) {
      bhxhStatus = 'mismatch';
    } else {
      bhxhStatus = 'matched';
    }
  }

  const bhxhC12: HrPayrollCloseGateBhxhC12 = {
    status: bhxhStatus,
    c12Imported,
    c12TotalDelta,
    d02MovementCount,
    missingInsuranceNumberCount,
  };

  const paymentVoucherStatus = classifyPaymentVoucherStatus({
    financeInstalled,
    runState,
    payableCount,
    paymentAmounts,
    settlementCheck,
  });

  const disbursementBank: HrPayrollCloseGateDisbursementBank = {
    payableCount,
    bankReadyCount,
    missingBankCount,
    hasBankTemplate: Boolean(bankTemplateRow),
    paymentVoucherStatus,
  };

  const payslipDelivery: HrPayrollCloseGatePayslipDelivery = {
    publishedCount,
    confirmedCount,
    disputedCount,
    emailedCount,
    failedEmailCount,
  };

  // 5. Compute ordered step statuses, counts, and overall status.
  const runStep: HrPayrollCloseStep = (() => {
    if (runState === 'missing') {
      return {
        id: 'run_approval',
        status: 'blocked',
        blockingCount: 1,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-runs',
      };
    }
    if (runState === 'draft') {
      return {
        id: 'run_approval',
        status: 'blocked',
        blockingCount: 1 + refusedLinesCount + (headcount === 0 ? 1 : 0),
        warningCount: varianceAnomalyCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-sheet',
      };
    }
    if (refusedLinesCount > 0) {
      return {
        id: 'run_approval',
        status: 'blocked',
        blockingCount: refusedLinesCount,
        warningCount: varianceAnomalyCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-sheet',
      };
    }
    if (runState === 'approved' && varianceAnomalyCount > 0) {
      return {
        id: 'run_approval',
        status: 'warning',
        blockingCount: 0,
        warningCount: varianceAnomalyCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-sheet',
      };
    }
    return {
      id: 'run_approval',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: '#hr-payroll-sheet',
    };
  })();

  const precloseStep: HrPayrollCloseStep = (() => {
    const pendingTotal =
      pendingLeaveCount +
      pendingOvertimeCount +
      pendingAttendanceCorrectionsCount +
      unsettledOffboardingCount;
    const unFrozenOpenPeriod =
      timesheetPeriodStatus === 'draft' || timesheetPeriodStatus === 'published';
    const needsFreezeWarning =
      unFrozenOpenPeriod ||
      (timesheetPeriodStatus === 'unopened' &&
        (runState === 'missing' || runState === 'draft'));

    if (pendingTotal > 0) {
      return {
        id: 'preclose_inputs',
        status: 'blocked',
        blockingCount: pendingTotal,
        warningCount: needsFreezeWarning ? 1 : 0,
        targetRoute: '/hr/attendance',
        targetSectionAnchor: '#hr-attendance-tabpanel-approvals',
      };
    }
    if (needsFreezeWarning) {
      return {
        id: 'preclose_inputs',
        status: 'warning',
        blockingCount: 0,
        warningCount: 1,
        targetRoute: '/hr/attendance',
        targetSectionAnchor: '#hr-attendance-tabpanel-timesheet',
      };
    }
    return {
      id: 'preclose_inputs',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/attendance',
      targetSectionAnchor: '#hr-attendance-tabpanel-timesheet',
    };
  })();

  const glStep: HrPayrollCloseStep = (() => {
    let status: HrPayrollCloseStepStatus = 'pending';
    let stepBlocking = 0;
    let stepWarning = 0;
    if (glReconcile.status === 'matched') {
      status = 'done';
    } else if (glReconcile.status === 'unposted' || glReconcile.status === 'mismatch') {
      status = 'blocked';
      stepBlocking = 1;
    } else if (glReconcile.status === 'finance_unavailable') {
      status = 'warning';
      stepWarning = 1;
    }
    return {
      id: 'gl_reconcile',
      status,
      blockingCount: stepBlocking,
      warningCount: stepWarning,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: '#hr-payroll-gl-reconcile',
    };
  })();

  const bhxhStep: HrPayrollCloseStep = (() => {
    let status: HrPayrollCloseStepStatus = 'pending';
    let stepBlocking = 0;
    let stepWarning = 0;
    if (bhxhC12.status === 'not_ready') {
      status = 'pending';
      stepWarning = missingInsuranceNumberCount > 0 ? 1 : 0;
    } else if (bhxhC12.status === 'mismatch') {
      status = 'blocked';
      const discrepancyItems =
        (bhxhRes?.c12.missingCount ?? 0) +
        (bhxhRes?.c12.extraCount ?? 0) +
        (bhxhRes?.c12.diffCount ?? 0);
      stepBlocking = Math.max(1, discrepancyItems);
      stepWarning = missingInsuranceNumberCount > 0 ? 1 : 0;
    } else if (bhxhC12.status === 'missing_c12') {
      status = 'warning';
      stepWarning = 1 + (missingInsuranceNumberCount > 0 ? 1 : 0);
    } else if (missingInsuranceNumberCount > 0) {
      status = 'warning';
      stepWarning = 1;
    } else {
      status = 'done';
    }
    return {
      id: 'bhxh_c12',
      status,
      blockingCount: stepBlocking,
      warningCount: stepWarning,
      targetRoute: '/hr/declarations',
      targetSectionAnchor: '#hr-declarations-bhxh',
    };
  })();

  const bankStep: HrPayrollCloseStep = (() => {
    if (runState === 'missing' || runState === 'draft') {
      return {
        id: 'disbursement_bank',
        status: missingBankCount > 0 ? 'warning' : 'pending',
        blockingCount: 0,
        warningCount: missingBankCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      };
    }
    if (runState === 'paid' || runState === 'closed') {
      if (paymentVoucherStatus === 'verified') {
        return {
          id: 'disbursement_bank',
          status: 'done',
          blockingCount: 0,
          warningCount: 0,
          targetRoute: '/hr/payroll',
          targetSectionAnchor: '#hr-payroll-disbursement',
        };
      }
      return {
        id: 'disbursement_bank',
        status: 'warning',
        blockingCount: 0,
        warningCount: 1,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      };
    }
    if (missingBankCount > 0) {
      return {
        id: 'disbursement_bank',
        status: 'blocked',
        blockingCount: missingBankCount,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      };
    }
    if (paymentVoucherStatus === 'verified') {
      return {
        id: 'disbursement_bank',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      };
    }
    return {
      id: 'disbursement_bank',
      status: 'warning',
      blockingCount: 0,
      warningCount: 1,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: '#hr-payroll-disbursement',
    };
  })();

  const payslipStep: HrPayrollCloseStep = (() => {
    if (runState === 'missing' || runState === 'draft') {
      return {
        id: 'payslip_delivery',
        status: 'pending',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-payslips',
      };
    }
    if (disputedCount > 0) {
      return {
        id: 'payslip_delivery',
        status: 'blocked',
        blockingCount: disputedCount,
        warningCount: failedEmailCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-payslips',
      };
    }
    if ((headcount > 0 && publishedCount === 0) || failedEmailCount > 0) {
      return {
        id: 'payslip_delivery',
        status: 'warning',
        blockingCount: 0,
        warningCount: (headcount > 0 && publishedCount === 0 ? 1 : 0) + failedEmailCount,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-payslips',
      };
    }
    return {
      id: 'payslip_delivery',
      status: 'done',
      blockingCount: 0,
      warningCount: 0,
      targetRoute: '/hr/payroll',
      targetSectionAnchor: '#hr-payroll-payslips',
    };
  })();

  const steps: HrPayrollCloseStep[] = [
    runStep,
    precloseStep,
    glStep,
    bhxhStep,
    bankStep,
    payslipStep,
  ];

  const completedStagesCount = steps.filter((s) => s.status === 'done').length;
  const readinessPct = Math.round((completedStagesCount / steps.length) * 100);
  const blockingCount = steps.reduce((acc, s) => acc + s.blockingCount, 0);
  const warningCount = steps.reduce((acc, s) => acc + s.warningCount, 0);

  let overallStatus: HrPayrollCloseOverallStatus;
  if (blockingCount > 0) {
    overallStatus = 'blocked';
  } else if (runState === 'closed') {
    overallStatus = 'closed';
  } else if (warningCount > 0 || completedStagesCount < steps.length) {
    overallStatus = 'attention';
  } else {
    overallStatus = 'ready';
  }

  ctx.audit({
    month,
    legalEntityId: entity.id,
    overallStatus,
    completedStagesCount,
    blockingCount,
    warningCount,
  });

  return {
    month,
    legalEntityId: entity.id,
    legalEntityName: entity.name,
    overallStatus,
    completedStagesCount,
    readinessPct,
    blockingCount,
    warningCount,
    steps,
    gates: {
      runApproval,
      precloseInputs,
      glReconcile,
      bhxhC12,
      disbursementBank,
      payslipDelivery,
    },
  };
}

export const payrollCloseHubRead = defineCommand({
  name: 'hr.payroll.close_hub.read',
  input: zHrPayrollCloseHubReadInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<HrPayrollCloseHubResult> => computePayrollCloseHub(ctx, input),
});

export const payrollCloseHubAiStatus = defineQuery({
  name: 'hr.payroll.close_hub.ai_status',
  input: zHrPayrollCloseHubAiStatusInput,
  access: MANAGERS,
  handler: async (ctx, input: HrPayrollCloseHubAiStatusInput): Promise<HrPayrollCloseHubAiStatusResult> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollCloseHubAiStatusInput.parse(input);
    if (parsed.legalEntityId !== undefined) {
      const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
      await assertLegalEntityAllowed(ctx, entity.id);
    }
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const payrollCloseHubAiAudit = defineCommand({
  name: 'hr.payroll.close_hub.ai_audit',
  input: zHrPayrollCloseHubAiAuditCommandInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrPayrollCloseHubAiAuditCommandInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollCloseHubAiAuditCommandInput.parse(input);
    const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
    await assertLegalEntityAllowed(ctx, entity.id);
    ctx.audit({
      month: parsed.month,
      legalEntityId: entity.id,
      overallStatus: parsed.overallStatus,
      aiMode: parsed.aiMode,
      blockingCount: parsed.blockingCount,
      warningCount: parsed.warningCount,
    });
    return { ok: true };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() command collection shape.
export const hrPayrollCloseHubCommands: CommandDef<any, any>[] = [
  payrollCloseHubRead,
  payrollCloseHubAiAudit,
];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrPayrollCloseHubQueries: QueryDef<any, any>[] = [payrollCloseHubAiStatus];
