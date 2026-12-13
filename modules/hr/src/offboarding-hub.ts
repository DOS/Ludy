// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-1, #8650): 1-Click Offboarding Settlement Hub & zero-PII AI audit command.
// Architecture & security invariants:
// - Tenant-scoped (`org_id` + RLS + `legalEntityScopeSql`) & bounded batch queries (zero N+1 reads).
// - Zero `ctx.openMany` unsealing: `03/TNCN` & `D02-LT` readiness rely solely on SQL `IS NOT NULL` flags
//   and placeholder UUID names passed to `buildD02LtListing`.
// - All monetary arithmetic uses `decimal.js` (`money()`, `toMoney()`, `sum()`) from `@ludy/l10n-vn`.
// - Zero `ctx.tryRun` calls (satisfies `job-egress.test.ts`).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrOffboardingAiAuditInput,
  zHrOffboardingSettlementHubInput,
  type HrOffboardingAiAuditInput,
  type HrOffboardingBlockerCode,
  type HrOffboardingCert03Readiness,
  type HrOffboardingD02Readiness,
  type HrOffboardingHubBlockerCounts,
  type HrOffboardingHubEmployeeRow,
  type HrOffboardingHubTotals,
  type HrOffboardingSettlementHubInput,
  type HrOffboardingSettlementHubResult,
  type HrRunStatus,
} from '@ludy/kernel-contract';
import { money, sum, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import { defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  buildD02LtListing,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { isoDate as iso, monthEnd, monthStart, previousMonth } from './payroll-dates.ts';
import { computeOffboardingSettlementFromData, safeParsePayrollInputs } from './stage8d.ts';

export const HR_OFFBOARDING_HUB_MAX_EMPLOYEES = 200;
const FROZEN_RUN_STATUSES = ['approved', 'paid', 'closed'] as const;

export function nextMonth(month: string): string {
  const [year, m] = month.split('-').map(Number) as [number, number];
  const nextYear = m === 12 ? year + 1 : year;
  const nextM = m === 12 ? 1 : m + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextM).padStart(2, '0')}`;
}

export function classifyCert03Readiness(args: {
  certificate03Issued: boolean;
  hasTaxCode: boolean;
  hasNationalId: boolean;
}): HrOffboardingCert03Readiness {
  if (args.certificate03Issued) return 'issued';
  // Circular 86/2024/TT-BTC: personal ID / CCCD serves as tax code when explicit MST is not separately entered.
  if (args.hasTaxCode || args.hasNationalId) return 'eligible';
  return 'missing_tax_code';
}

export function classifyD02DecreaseReadiness(args: {
  hasInsuranceNumber: boolean;
  employeeStatus: 'active' | 'ended';
  endedOn: string | null;
  month: string;
  d02DecreaseListed: boolean;
  c12Confirmed: boolean;
}): HrOffboardingD02Readiness {
  if (!args.hasInsuranceNumber) return 'needs_insurance_no';
  if (
    (args.c12Confirmed && args.d02DecreaseListed) ||
    (args.employeeStatus === 'ended' && args.endedOn !== null && args.endedOn < monthStart(args.month))
  ) {
    return 'reported';
  }
  return 'ready';
}

export function deriveOffboardingBlockers(args: {
  unreturnedAssetsCount: number;
  pendingTasksCount: number;
  pendingLeaveRequestsCount: number;
  pendingAttendanceCorrectionsCount: number;
  unconfirmedTimesheetsCount: number;
  openSalaryAdvancesCount: number;
  cert03Readiness: HrOffboardingCert03Readiness;
  d02DecreaseReadiness: HrOffboardingD02Readiness;
  leavePayoutEstimate: string;
  severanceEstimate: string;
  settlementSynced: boolean;
}): HrOffboardingBlockerCode[] {
  const blockers: HrOffboardingBlockerCode[] = [];
  if (args.unreturnedAssetsCount > 0) blockers.push('unreturned_assets');
  if (args.pendingTasksCount > 0) blockers.push('pending_tasks');
  if (args.pendingLeaveRequestsCount > 0) blockers.push('pending_leave');
  if (args.pendingAttendanceCorrectionsCount > 0) blockers.push('pending_attendance_corrections');
  if (args.unconfirmedTimesheetsCount > 0) blockers.push('unconfirmed_timesheets');
  if (args.openSalaryAdvancesCount > 0) blockers.push('open_salary_advances');
  if (args.cert03Readiness === 'missing_tax_code') blockers.push('missing_tax_code');
  if (args.d02DecreaseReadiness === 'needs_insurance_no') blockers.push('missing_insurance_no');
  const needsSettlementSync =
    (money(args.leavePayoutEstimate).gt(0) || money(args.severanceEstimate).gt(0)) &&
    !args.settlementSynced;
  if (needsSettlementSync) blockers.push('settlement_not_synced');
  return blockers;
}

export function computeTotalNetPayable(args: {
  estimatedFinalPayNet: string;
  leavePayoutEstimate: string;
  severanceEstimate: string;
  openAdvanceClawbackTotal: string;
  syncedLeaveAmount: string;
  syncedSeveranceAmount: string;
  syncedAdvanceAmount?: string;
}): string {
  const finalNet = money(args.estimatedFinalPayNet);
  const leaveEst = money(args.leavePayoutEstimate);
  const sevEst = money(args.severanceEstimate);
  const syncedLeave = money(args.syncedLeaveAmount);
  const syncedSev = money(args.syncedSeveranceAmount);
  const syncedAdvance = money(args.syncedAdvanceAmount ?? '0');
  const unsyncedLeave = leaveEst.gt(syncedLeave) ? leaveEst.minus(syncedLeave) : money('0');
  const unsyncedSev = sevEst.gt(syncedSev) ? sevEst.minus(syncedSev) : money('0');
  const clawback = money(args.openAdvanceClawbackTotal);
  const unsyncedClawback = clawback.gt(syncedAdvance) ? clawback.minus(syncedAdvance) : money('0');
  return toMoney(finalNet.plus(unsyncedLeave).plus(unsyncedSev).minus(unsyncedClawback));
}

export function emptyBlockerCounts(): HrOffboardingHubBlockerCounts {
  return {
    unreturned_assets: 0,
    pending_tasks: 0,
    pending_leave: 0,
    pending_attendance_corrections: 0,
    unconfirmed_timesheets: 0,
    open_salary_advances: 0,
    missing_tax_code: 0,
    missing_insurance_no: 0,
    settlement_not_synced: 0,
  };
}

export function aggregateOffboardingHubTotals(
  rows: readonly HrOffboardingHubEmployeeRow[],
  erasedCount: number,
): { totals: HrOffboardingHubTotals; blockerCounts: HrOffboardingHubBlockerCounts } {
  const blockerCounts = emptyBlockerCounts();
  let readyCount = 0;
  let blockedCount = 0;
  let finalPayNetDec: DecimalValue = money('0');
  let unusedLeaveDaysDec: DecimalValue = money('0');
  let leavePayoutDec: DecimalValue = money('0');
  let openAdvanceDec: DecimalValue = money('0');
  let severanceDec: DecimalValue = money('0');
  let totalNetPayableDec: DecimalValue = money('0');
  let unreturnedAssetsCount = 0;
  let pendingTasksCount = 0;
  let pendingLeaveRequestsCount = 0;
  let pendingAttendanceCorrectionsCount = 0;
  let unconfirmedTimesheetsCount = 0;
  let openSalaryAdvancesCount = 0;
  let cert03IssuedCount = 0;
  let cert03EligibleCount = 0;
  let cert03MissingTaxCodeCount = 0;
  let d02ReadyCount = 0;
  let d02NeedsInsuranceNoCount = 0;
  let d02ReportedCount = 0;

  for (const row of rows) {
    if (row.blockers.length === 0) readyCount += 1;
    else blockedCount += 1;
    for (const code of row.blockers) {
      blockerCounts[code] += 1;
    }

    finalPayNetDec = finalPayNetDec.plus(money(row.estimatedFinalPayNet));
    unusedLeaveDaysDec = unusedLeaveDaysDec.plus(money(row.unusedLeaveDays));
    leavePayoutDec = leavePayoutDec.plus(money(row.leavePayoutEstimate));
    openAdvanceDec = openAdvanceDec.plus(money(row.openAdvanceClawbackTotal));
    severanceDec = severanceDec.plus(money(row.severanceEstimate));
    totalNetPayableDec = totalNetPayableDec.plus(money(row.totalNetPayable));

    unreturnedAssetsCount += row.unreturnedAssetsCount;
    pendingTasksCount += row.pendingTasksCount;
    pendingLeaveRequestsCount += row.pendingLeaveRequestsCount;
    pendingAttendanceCorrectionsCount += row.pendingAttendanceCorrectionsCount;
    unconfirmedTimesheetsCount += row.unconfirmedTimesheetsCount;
    openSalaryAdvancesCount += row.openSalaryAdvancesCount;

    if (row.cert03Readiness === 'issued') cert03IssuedCount += 1;
    else if (row.cert03Readiness === 'eligible') cert03EligibleCount += 1;
    else cert03MissingTaxCodeCount += 1;

    if (row.d02DecreaseReadiness === 'reported') d02ReportedCount += 1;
    else if (row.d02DecreaseReadiness === 'needs_insurance_no') d02NeedsInsuranceNoCount += 1;
    else d02ReadyCount += 1;
  }

  const unusedDaysFormatted = unusedLeaveDaysDec.isInteger()
    ? unusedLeaveDaysDec.toFixed(0)
    : unusedLeaveDaysDec.toDecimalPlaces(2).toFixed();

  return {
    totals: {
      employeeCount: rows.length,
      readyCount,
      blockedCount,
      erasedCount,
      estimatedFinalPayNet: toMoney(finalPayNetDec),
      unusedLeaveDays: unusedDaysFormatted,
      leavePayoutEstimate: toMoney(leavePayoutDec),
      openAdvanceClawbackTotal: toMoney(openAdvanceDec),
      severanceEstimate: toMoney(severanceDec),
      totalNetPayable: toMoney(totalNetPayableDec),
      unreturnedAssetsCount,
      pendingTasksCount,
      pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount,
      openSalaryAdvancesCount,
      cert03IssuedCount,
      cert03EligibleCount,
      cert03MissingTaxCodeCount,
      d02ReadyCount,
      d02NeedsInsuranceNoCount,
      d02ReportedCount,
    },
    blockerCounts,
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function declarationBreakdownOf(raw: unknown, kind: string): DeclarationBreakdown | null {
  if (raw === null || raw === undefined || kind === 'adjustment') return null;
  const parsed = parseJsonObject(raw) as DeclarationBreakdown | null;
  if (!parsed?.insurance?.funds || !parsed?.tax) return null;
  return {
    insurance: {
      suspended: parsed.insurance.suspended,
      funds: parsed.insurance.funds.map((f) => ({
        fund: f.fund,
        wage: f.wage,
        employee: f.employee,
        employer: f.employer,
      })),
    },
    tax: parsed.tax,
  };
}

export async function computeOffboardingSettlementHub(
  ctx: QueryContext,
  rawInput: HrOffboardingSettlementHubInput,
): Promise<HrOffboardingSettlementHubResult> {
  userOf(ctx.actor);
  const parsed = zHrOffboardingSettlementHubInput.parse(rawInput);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  await assertLegalEntityAllowed(ctx, entity.id);

  const month = parsed.month;
  const prevMonth = previousMonth(month);
  const nxtMonth = nextMonth(month);
  const windowStart = monthStart(prevMonth);
  const windowEnd = monthEnd(nxtMonth);
  const taxYear = Number(month.slice(0, 4));

  // 1. Load departing/offboarding candidates (`ended_on` in [prevMonth..nextMonth] or pending offboarding tasks).
  const candidateRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'e.id',
      'e.legal_entity_id',
      'e.display_name',
      'e.job_title',
      'e.status',
      'e.ended_on',
      'e.erased_at',
      'd.name as department_name',
      sql<boolean>`e.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
      sql<boolean>`e.national_id_sealed IS NOT NULL`.as('has_national_id'),
      sql<boolean>`e.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', entity.id)
    .where(legalEntityScopeSql('e.legal_entity_id'))
    .where((eb) =>
      eb.or([
        eb.and([eb('e.ended_on', '>=', windowStart), eb('e.ended_on', '<=', windowEnd)]),
        eb.exists(
          eb
            .selectFrom('ludy_hr.offboarding_task as t')
            .select('t.id')
            .whereRef('t.org_id', '=', 'e.org_id')
            .whereRef('t.employee_id', '=', 'e.id')
            .where('t.status', '=', 'pending'),
        ),
      ]),
    )
    .orderBy(sql`e.ended_on ASC NULLS LAST`)
    .orderBy('e.display_name', 'asc')
    .orderBy('e.id', 'asc')
    .limit(HR_OFFBOARDING_HUB_MAX_EMPLOYEES)
    .execute();

  const erasedCount = candidateRows.filter((r) => r.erased_at !== null).length;
  const activeCandidates = candidateRows.filter((r) => r.erased_at === null);

  if (activeCandidates.length === 0) {
    const empty = aggregateOffboardingHubTotals([], erasedCount);
    return {
      month,
      legalEntityId: entity.id,
      legalEntityName: entity.name,
      totals: empty.totals,
      blockerCounts: empty.blockerCounts,
      employees: [],
    };
  }

  const empIds = activeCandidates.map((e) => e.id);

  // 2. Batch-load employment terms, leave entries, blockers, advances, 03/TNCN, C12, and payroll runs in parallel.
  const [
    employmentRows,
    leaveRows,
    unreturnedAssetCounts,
    pendingTaskCounts,
    pendingLeaveCounts,
    pendingCorrectionCounts,
    unconfirmedTimesheetCounts,
    scheduledInstallments,
    legacyAdvances,
    pitItems,
    c12ConfirmedRow,
    runRows,
  ] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['employee_id', 'effective_from', 'base_wage', 'contract_type'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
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
      .where('legal_entity_id', '=', entity.id)
      .where('employee_id', 'in', empIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .select(['employee_id', sql<number>`count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('status', '=', 'assigned')
      .groupBy('employee_id')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.offboarding_task')
      .select(['employee_id', sql<number>`count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('status', '=', 'pending')
      .groupBy('employee_id')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.leave_request')
      .select(['employee_id', sql<number>`count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('status', 'in', ['pending_l1', 'pending_final'])
      .groupBy('employee_id')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.attendance_correction_request')
      .select(['employee_id', sql<number>`count(*)::int`.as('n')])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', 'in', empIds)
      .where('status', 'in', ['pending', 'pending_l1', 'pending_final'])
      .groupBy('employee_id')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.timesheet_confirmation as tc')
      .innerJoin('ludy_hr.timesheet_period as tp', (j) =>
        j.onRef('tp.org_id', '=', 'tc.org_id').onRef('tp.id', '=', 'tc.period_id'),
      )
      .select(['tc.employee_id', sql<number>`count(*)::int`.as('n')])
      .where('tc.org_id', '=', ctx.orgId)
      .where('tc.employee_id', 'in', empIds)
      .where('tp.status', '!=', 'locked')
      .where('tc.status', 'in', ['pending', 'disputed'])
      .groupBy('tc.employee_id')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.salary_advance_installment as i')
      .innerJoin('ludy_hr.salary_advance_request as r', (j) =>
        j.onRef('r.org_id', '=', 'i.org_id').onRef('r.id', '=', 'i.request_id'),
      )
      .select(['i.employee_id', 'i.request_id', 'i.amount'])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.employee_id', 'in', empIds)
      .where('i.status', '=', 'scheduled')
      .where('r.status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.salary_advance_request as r')
      .leftJoin('ludy_hr.payroll_run as pr', (j) =>
        j.onRef('pr.org_id', '=', 'r.org_id').onRef('pr.id', '=', 'r.payroll_run_id'),
      )
      .select(['r.id', 'r.employee_id', 'r.amount'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.employee_id', 'in', empIds)
      .where('r.status', 'in', ['pending_l1', 'pending_final', 'approved'])
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1 FROM ludy_hr.salary_advance_installment i
           WHERE i.org_id = r.org_id AND i.request_id = r.id
        )`,
      )
      .where((eb) =>
        eb.or([eb('r.payroll_run_id', 'is', null), eb('pr.status', 'not in', [...FROZEN_RUN_STATUSES])]),
      )
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select(['employee_id', 'certificate_03_issued'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('tax_year', '=', taxYear)
      .where('erased_at', 'is', null)
      .where('employee_id', 'in', empIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.bhxh_c12_reconcile')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('period_month', '=', month)
      .where('status', '=', 'confirmed')
      .where(legalEntityScopeSql('legal_entity_id'))
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('month', '<=', nxtMonth)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('month', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(120)
      .execute(),
  ]);

  const runIds = runRows.map((r) => r.id);
  const payLineRows =
    runIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'id',
            'run_id',
            'employee_id',
            'kind',
            'adjusts_run_id',
            'gross',
            'employee_insurance',
            'employer_insurance',
            'union_fee',
            'taxable_income',
            'pit',
            'net',
            'inputs',
            'breakdown',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('run_id', 'in', runIds)
          .where('employee_id', 'in', empIds)
          .where('status', '=', 'calculated')
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  // Index loaded collections by employee_id.
  const termsByEmp = new Map<string, typeof employmentRows>();
  const startedOnByEmp = new Map<string, string>();
  const contractsByEmp = new Map<string, DeclarationContractTerm[]>();
  for (const row of employmentRows) {
    const list = termsByEmp.get(row.employee_id) ?? [];
    list.push(row);
    termsByEmp.set(row.employee_id, list);

    const eff = iso(row.effective_from);
    if (!startedOnByEmp.has(row.employee_id)) startedOnByEmp.set(row.employee_id, eff);
    const cList = contractsByEmp.get(row.employee_id) ?? [];
    cList.push({ effectiveFrom: eff, contractType: row.contract_type as DeclarationContractType });
    contractsByEmp.set(row.employee_id, cList);
  }

  const leaveByEmp = new Map<string, typeof leaveRows>();
  for (const row of leaveRows) {
    const list = leaveByEmp.get(row.employee_id) ?? [];
    list.push(row);
    leaveByEmp.set(row.employee_id, list);
  }

  const toCountMap = (rows: readonly { employee_id: string; n: number }[]) =>
    new Map(rows.map((r) => [r.employee_id, Number(r.n)]));

  const assetCountByEmp = toCountMap(unreturnedAssetCounts);
  const taskCountByEmp = toCountMap(pendingTaskCounts);
  const leavePendingByEmp = toCountMap(pendingLeaveCounts);
  const correctionPendingByEmp = toCountMap(pendingCorrectionCounts);
  const timesheetUnconfirmedByEmp = toCountMap(unconfirmedTimesheetCounts);

  const advanceAmountsByEmp = new Map<string, string[]>();
  const advanceReqIdsByEmp = new Map<string, Set<string>>();
  for (const row of scheduledInstallments) {
    const amts = advanceAmountsByEmp.get(row.employee_id) ?? [];
    amts.push(row.amount);
    advanceAmountsByEmp.set(row.employee_id, amts);
    const reqs = advanceReqIdsByEmp.get(row.employee_id) ?? new Set<string>();
    reqs.add(row.request_id);
    advanceReqIdsByEmp.set(row.employee_id, reqs);
  }
  for (const row of legacyAdvances) {
    const amts = advanceAmountsByEmp.get(row.employee_id) ?? [];
    amts.push(row.amount);
    advanceAmountsByEmp.set(row.employee_id, amts);
    const reqs = advanceReqIdsByEmp.get(row.employee_id) ?? new Set<string>();
    reqs.add(row.id);
    advanceReqIdsByEmp.set(row.employee_id, reqs);
  }

  const pitCertIssuedByEmp = new Map<string, boolean>();
  for (const item of pitItems) {
    if (item.certificate_03_issued) pitCertIssuedByEmp.set(item.employee_id, true);
  }

  const runById = new Map(runRows.map((r) => [r.id, r]));
  const approvedMonthsSet = new Set(
    runRows
      .filter((r) => (FROZEN_RUN_STATUSES as readonly string[]).includes(r.status))
      .map((r) => r.month),
  );

  // Organize pay lines per employee for severance computation and target-month net pay lookup.
  const frozenPayLinesByEmp = new Map<string, { month: string; inputs: unknown }[]>();
  const payLineCandidatesByEmpMonth = new Map<
    string,
    {
      runId: string;
      runStatus: HrRunStatus;
      lineId: string;
      net: string;
      inputs: unknown;
    }
  >();

  for (const line of payLineRows) {
    const run = runById.get(line.run_id);
    if (!run || line.kind !== 'pay') continue;
    if (run.status !== 'draft') {
      const hist = frozenPayLinesByEmp.get(line.employee_id) ?? [];
      hist.push({ month: run.month, inputs: line.inputs });
      frozenPayLinesByEmp.set(line.employee_id, hist);
    }

    const key = `${line.employee_id}:${run.month}`;
    const existing = payLineCandidatesByEmpMonth.get(key);
    const isFrozen = (FROZEN_RUN_STATUSES as readonly string[]).includes(run.status);
    const existingFrozen =
      existing !== undefined && (FROZEN_RUN_STATUSES as readonly string[]).includes(existing.runStatus);
    if (!existing || (isFrozen && !existingFrozen)) {
      payLineCandidatesByEmpMonth.set(key, {
        runId: run.id,
        runStatus: run.status as HrRunStatus,
        lineId: line.id,
        net: String(line.net ?? '0'),
        inputs: line.inputs,
      });
    }
  }

  // 3. Evaluate D02-LT decrease readiness for `month` using placeholder UUID names (zero PII).
  const d02DecreaseListedIds = new Set<string>();
  const frozenD02Lines: DeclarationLine[] = [];
  for (const line of payLineRows) {
    const run = runById.get(line.run_id);
    if (!run || !(FROZEN_RUN_STATUSES as readonly string[]).includes(run.status)) continue;
    if (run.month !== month && run.month !== prevMonth) continue;
    frozenD02Lines.push({
      month: run.month,
      employeeId: line.employee_id,
      kind: line.kind as 'pay' | 'adjustment',
      gross: String(line.gross ?? '0'),
      employeeInsurance: String(line.employee_insurance ?? '0'),
      employerInsurance: String(line.employer_insurance ?? '0'),
      unionFee: String(line.union_fee ?? '0'),
      taxableIncome: String(line.taxable_income ?? '0'),
      pit: String(line.pit ?? '0'),
      breakdown: declarationBreakdownOf(line.breakdown, line.kind),
      adjustsMonth: null,
    });
  }

  if (frozenD02Lines.length > 0) {
    const persons: DeclarationPerson[] = activeCandidates.map((e) => ({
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
      endedOn: e.ended_on === null ? null : iso(e.ended_on),
      finalizationAuthorizedYears: [],
    }));
    const employer: DeclarationEmployer = {
      name: entity.id,
      taxCode: null,
      address: null,
    };
    const { document: d02Doc } = buildD02LtListing({
      month,
      employer,
      persons,
      lines: frozenD02Lines.filter((l) => l.month === month),
      previousLines: approvedMonthsSet.has(prevMonth)
        ? frozenD02Lines.filter((l) => l.month === prevMonth && l.kind === 'pay')
        : null,
      approvedMonths: [...new Set([month, prevMonth].filter((m) => approvedMonthsSet.has(m)))].sort(),
    });
    for (const row of d02Doc.sheets[0]?.rows ?? []) {
      if (row.movement === 'Giảm lao động' && typeof row.name === 'string') {
        d02DecreaseListedIds.add(row.name);
      }
    }
  }

  const c12Confirmed = Boolean(c12ConfirmedRow);
  const today = vietnamToday(new Date());
  const currentMonth = today.slice(0, 7);
  const settlementToday = month < currentMonth ? monthEnd(month) : today;

  // 4. Assemble per-employee settlement rows using `decimal.js`.
  const employees: HrOffboardingHubEmployeeRow[] = activeCandidates.map((emp) => {
    const endedOn = emp.ended_on === null ? null : iso(emp.ended_on);
    const settlement = computeOffboardingSettlementFromData({
      termsAsc: termsByEmp.get(emp.id) ?? [],
      leaveRows: leaveByEmp.get(emp.id) ?? [],
      payLines: frozenPayLinesByEmp.get(emp.id) ?? [],
      endedOn: emp.ended_on,
      today: settlementToday,
      allowEndBeforeStartFallback: true,
    });

    const targetMonth = endedOn ? endedOn.slice(0, 7) : month;
    const payLine =
      endedOn !== null
        ? (payLineCandidatesByEmpMonth.get(`${emp.id}:${targetMonth}`) ?? null)
        : (payLineCandidatesByEmpMonth.get(`${emp.id}:${month}`) ?? null);

    const estimatedFinalPayNet = payLine ? toMoney(money(payLine.net)) : '0';
    let syncedLeaveAmount = '0';
    let syncedSeveranceAmount = '0';
    let syncedAdvanceAmount = '0';
    if (payLine) {
      const parsedInputs = safeParsePayrollInputs(payLine.inputs);
      syncedLeaveAmount = toMoney(money(parsedInputs.offboardingLeavePayout ?? '0'));
      syncedSeveranceAmount = toMoney(money(parsedInputs.offboardingSeverance ?? '0'));
      if (payLine.runStatus === 'draft' && parsedInputs.advanceFromRequests === true) {
        syncedAdvanceAmount = toMoney(money(parsedInputs.advance ?? '0'));
      }
    }

    const leaveEstDec = money(settlement.estimatedLeavePayoutAmount);
    const sevEstDec = money(settlement.severanceAmount);
    const settlementSynced =
      payLine !== null &&
      ((leaveEstDec.isZero() && sevEstDec.isZero()) ||
        (money(syncedLeaveAmount).gte(leaveEstDec) && money(syncedSeveranceAmount).gte(sevEstDec)));

    const advanceAmounts = advanceAmountsByEmp.get(emp.id) ?? [];
    const openAdvanceClawbackTotal =
      advanceAmounts.length > 0 ? toMoney(sum(advanceAmounts)) : '0';
    const openSalaryAdvancesCount = advanceReqIdsByEmp.get(emp.id)?.size ?? 0;

    const totalNetPayable = computeTotalNetPayable({
      estimatedFinalPayNet,
      leavePayoutEstimate: settlement.estimatedLeavePayoutAmount,
      severanceEstimate: settlement.severanceAmount,
      openAdvanceClawbackTotal,
      syncedLeaveAmount,
      syncedSeveranceAmount,
      syncedAdvanceAmount,
    });

    const unreturnedAssetsCount = assetCountByEmp.get(emp.id) ?? 0;
    const pendingTasksCount = taskCountByEmp.get(emp.id) ?? 0;
    const pendingLeaveRequestsCount = leavePendingByEmp.get(emp.id) ?? 0;
    const pendingAttendanceCorrectionsCount = correctionPendingByEmp.get(emp.id) ?? 0;
    const unconfirmedTimesheetsCount = timesheetUnconfirmedByEmp.get(emp.id) ?? 0;
    const blockingItemsCount =
      unreturnedAssetsCount +
      pendingTasksCount +
      pendingLeaveRequestsCount +
      pendingAttendanceCorrectionsCount +
      unconfirmedTimesheetsCount +
      openSalaryAdvancesCount;

    const cert03Readiness = classifyCert03Readiness({
      certificate03Issued: pitCertIssuedByEmp.get(emp.id) === true,
      hasTaxCode: emp.has_tax_code === true,
      hasNationalId: emp.has_national_id === true,
    });

    const d02DecreaseListed = d02DecreaseListedIds.has(emp.id);
    const d02DecreaseReadiness = classifyD02DecreaseReadiness({
      hasInsuranceNumber: emp.has_insurance_number === true,
      employeeStatus: emp.status,
      endedOn,
      month,
      d02DecreaseListed,
      c12Confirmed,
    });

    const blockers = deriveOffboardingBlockers({
      unreturnedAssetsCount,
      pendingTasksCount,
      pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount,
      openSalaryAdvancesCount,
      cert03Readiness,
      d02DecreaseReadiness,
      leavePayoutEstimate: settlement.estimatedLeavePayoutAmount,
      severanceEstimate: settlement.severanceAmount,
      settlementSynced,
    });

    return {
      employeeId: emp.id,
      displayName: emp.display_name,
      jobTitle: emp.job_title,
      departmentName: emp.department_name ?? null,
      employeeStatus: emp.status,
      endedOn,
      asOfDate: settlement.asOfDate,
      inTargetMonth: endedOn !== null && endedOn.slice(0, 7) === month,
      estimatedFinalPayNet,
      unusedLeaveDays: settlement.unusedLeaveDays,
      leavePayoutEstimate: settlement.estimatedLeavePayoutAmount,
      openAdvanceClawbackTotal,
      severanceEstimate: settlement.severanceAmount,
      totalNetPayable,
      payrollRunId: payLine?.runId ?? null,
      payrollRunStatus: payLine?.runStatus ?? null,
      payrollLineId: payLine?.lineId ?? null,
      settlementSynced,
      unreturnedAssetsCount,
      pendingTasksCount,
      pendingLeaveRequestsCount,
      pendingAttendanceCorrectionsCount,
      unconfirmedTimesheetsCount,
      openSalaryAdvancesCount,
      blockingItemsCount,
      cert03Readiness,
      d02DecreaseReadiness,
      d02DecreaseListed,
      blockers,
    };
  });

  const { totals, blockerCounts } = aggregateOffboardingHubTotals(employees, erasedCount);

  return {
    month,
    legalEntityId: entity.id,
    legalEntityName: entity.name,
    totals,
    blockerCounts,
    employees,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const offboardingSettlementHubQuery = defineQuery({
  name: 'hr.offboarding.settlement_hub',
  input: zHrOffboardingSettlementHubInput,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input) => ({
    scope: 'hr.offboarding_settlement_hub',
    period_month: `m_${input.month.replace('-', '_')}`,
  }),
  handler: async (ctx, input): Promise<HrOffboardingSettlementHubResult> =>
    computeOffboardingSettlementHub(ctx, input),
});

export const auditOffboardingHubAi = defineCommand({
  name: 'hr.offboarding.ai_audit',
  input: zHrOffboardingAiAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  handler: async (ctx, input: HrOffboardingAiAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrOffboardingAiAuditInput.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      month: parsed.month,
      legalEntityId: parsed.legalEntityId,
      outcome: parsed.outcome,
      language: parsed.language,
      employeeCount: parsed.employeeCount,
      blockedCount: parsed.blockedCount,
      cert03MissingTaxCodeCount: parsed.cert03MissingTaxCodeCount,
      d02NeedsInsuranceNoCount: parsed.d02NeedsInsuranceNoCount,
    });
    return { ok: true };
  },
});

export const hrOffboardingHubQueries = [offboardingSettlementHubQuery];
export const hrOffboardingHubCommands = [auditOffboardingHubAi];
