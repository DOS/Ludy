// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 20 (S20-1, #8137): Month-over-month payroll variance workbench query.
// Compares a payroll run against a same-entity baseline run (defaulting to the nearest
// prior run with lines) using batched SQL reads and decimal.js arithmetic.
import { sql } from 'kysely';
import {
  HR_ERASED_NAME,
  HR_PAYROLL_VARIANCE_AI_MOVERS_MAX,
  HR_PAYROLL_VARIANCE_MAX_BASELINES,
  HR_PAYROLL_VARIANCE_MAX_ROWS,
  HR_PAYROLL_VARIANCE_REASONS,
  zHrPayrollVarianceAiAuditInput,
  zHrPayrollVarianceAiSourceQuery,
  zHrPayrollVarianceQuery,
  type HrPayrollInputs,
  type HrPayrollVarianceAiAuditInput,
  type HrPayrollVarianceAiDepartment,
  type HrPayrollVarianceAiMover,
  type HrPayrollVarianceAiSource,
  type HrPayrollVarianceAiSourceQuery,
  type HrPayrollVarianceAvailableBaseline,
  type HrPayrollVarianceBaselineMeta,
  type HrPayrollVarianceComponentDeltas,
  type HrPayrollVarianceDepartmentRow,
  type HrPayrollVarianceHeadcount,
  type HrPayrollVarianceMetric,
  type HrPayrollVarianceQuery,
  type HrPayrollVarianceReason,
  type HrPayrollVarianceRow,
  type HrPayrollVarianceRunMeta,
  type HrPayrollVarianceTotals,
  type HrPayrollVarianceView,
  type HrRunStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { defaultEmployeeCode } from './contract-pdf.ts';
import { MANAGERS, userOf } from './employees.ts';
import { isoDate as iso, monthEnd, monthStart } from './payroll-dates.ts';
import { parseInputs, runNotFound } from './payroll-run.ts';

interface RawVarianceLine {
  id: string;
  run_id: string;
  employee_id: string;
  employment_id: string | null;
  kind: string;
  status: string;
  inputs: unknown;
  gross: string | null;
  employee_insurance: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  taxable_income: string | null;
  pit: string | null;
  net: string | null;
  employer_cost: string | null;
  breakdown: unknown;
}

interface RawEmploymentMeta {
  id: string;
  employee_id: string;
  effective_from: string;
  base_wage: string;
  probation_end_on: string | null;
}

interface EmployeePeriodFold {
  present: boolean;
  gross: DecimalValue;
  net: DecimalValue;
  employerCost: DecimalValue;
  employeeInsurance: DecimalValue;
  pit: DecimalValue;
  baseWage: DecimalValue;
  allowances: DecimalValue;
  overtimeAndNight: DecimalValue;
  bonusAndRetro: DecimalValue;
  leaveAndBhxhReduction: DecimalValue;
  pitAndInsurance: DecimalValue;
  deductionsAndAdvance: DecimalValue;
  adjustmentGross: DecimalValue;
  hasRefused: boolean;
  payLine: RawVarianceLine | null;
  parsedInputs: HrPayrollInputs | null;
}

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

function formatMoney(value: DecimalValue): string {
  return value.toDecimalPlaces(2).toFixed();
}

function formatPercent(delta: DecimalValue, baseline: DecimalValue): string | null {
  if (baseline.isZero()) return null;
  return delta.div(baseline.abs()).times(100).toDecimalPlaces(1).toFixed(1);
}

function buildMetric(current: DecimalValue, baseline: DecimalValue): HrPayrollVarianceMetric {
  const delta = current.minus(baseline);
  return {
    current: formatMoney(current),
    baseline: formatMoney(baseline),
    deltaAmount: formatMoney(delta),
    deltaPercent: formatPercent(delta, baseline),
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

function safeParseInputs(raw: unknown): HrPayrollInputs | null {
  try {
    return parseInputs(raw);
  } catch {
    return null;
  }
}

function emptyFold(): EmployeePeriodFold {
  const zero = money(0);
  return {
    present: false,
    gross: zero,
    net: zero,
    employerCost: zero,
    employeeInsurance: zero,
    pit: zero,
    baseWage: zero,
    allowances: zero,
    overtimeAndNight: zero,
    bonusAndRetro: zero,
    leaveAndBhxhReduction: zero,
    pitAndInsurance: zero,
    deductionsAndAdvance: zero,
    adjustmentGross: zero,
    hasRefused: false,
    payLine: null,
    parsedInputs: null,
  };
}

function foldEmployeeLines(lines: readonly RawVarianceLine[]): EmployeePeriodFold {
  if (lines.length === 0) return emptyFold();
  const fold = emptyFold();
  fold.present = true;

  for (const line of lines) {
    if (line.kind === 'pay' && fold.payLine === null) {
      fold.payLine = line;
      fold.parsedInputs = safeParseInputs(line.inputs);
    }
    if (line.status === 'refused') {
      fold.hasRefused = true;
      continue;
    }
    if (line.gross === null) continue;

    const gross = safeMoney(line.gross);
    const empIns = safeMoney(line.employee_insurance);
    const pit = safeMoney(line.pit);
    const net = safeMoney(line.net);
    const employerCost = safeMoney(line.employer_cost);

    fold.gross = fold.gross.plus(gross);
    fold.net = fold.net.plus(net);
    fold.employerCost = fold.employerCost.plus(employerCost);
    fold.employeeInsurance = fold.employeeInsurance.plus(empIns);
    fold.pit = fold.pit.plus(pit);
    fold.pitAndInsurance = fold.pitAndInsurance.plus(empIns).plus(pit);

    if (line.kind === 'adjustment') {
      fold.adjustmentGross = fold.adjustmentGross.plus(gross);
      fold.bonusAndRetro = fold.bonusAndRetro.plus(gross);
      const adjDeduction = gross.minus(empIns).minus(pit).minus(net);
      fold.deductionsAndAdvance = fold.deductionsAndAdvance.plus(adjDeduction);
      continue;
    }

    const breakdown = parseJsonObject(line.breakdown);
    const pay = parseJsonObject(breakdown?.pay);
    const deductionsObj = parseJsonObject(breakdown?.deductions);

    if (pay) {
      fold.baseWage = fold.baseWage.plus(safeMoney(pay.baseWage)).plus(safeMoney(pay.otherRegularPay));
      if (Array.isArray(pay.allowances)) {
        for (const item of pay.allowances) {
          const obj = parseJsonObject(item);
          fold.allowances = fold.allowances.plus(safeMoney(obj?.paid));
        }
      }
      if (Array.isArray(pay.overtime)) {
        for (const item of pay.overtime) {
          const obj = parseJsonObject(item);
          fold.overtimeAndNight = fold.overtimeAndNight.plus(safeMoney(obj?.pay));
        }
      }
      const nightWork = parseJsonObject(pay.nightWork);
      if (nightWork) {
        fold.overtimeAndNight = fold.overtimeAndNight.plus(safeMoney(nightWork.pay));
      }
      fold.bonusAndRetro = fold.bonusAndRetro
        .plus(safeMoney(pay.bonus))
        .plus(safeMoney(pay.retroPay))
        .plus(safeMoney(pay.kpiCommission));
      fold.leaveAndBhxhReduction = fold.leaveAndBhxhReduction
        .plus(safeMoney(pay.unpaidReduction))
        .plus(safeMoney(pay.sicknessBhxhReduction))
        .plus(safeMoney(pay.maternityBhxhReduction));
    } else {
      fold.baseWage = fold.baseWage.plus(gross);
    }

    if (deductionsObj) {
      fold.deductionsAndAdvance = fold.deductionsAndAdvance.plus(safeMoney(deductionsObj.total));
    } else {
      const inputs = safeParseInputs(line.inputs);
      if (inputs) {
        let dedTotal = safeMoney(inputs.advance).plus(safeMoney(inputs.offsetDeduction));
        for (const d of inputs.deductions) {
          dedTotal = dedTotal.plus(safeMoney(d.amount));
        }
        fold.deductionsAndAdvance = fold.deductionsAndAdvance.plus(dedTotal);
      }
    }
  }

  return fold;
}

function normalizedOvertimeKey(inputs: HrPayrollInputs | null): string[] {
  if (!inputs) return [];
  return inputs.overtime
    .filter((o) => !money(o.hours).isZero())
    .map((o) => `${o.dayKind}|${o.night ? '1' : '0'}|${money(o.hours).toFixed()}`)
    .sort();
}

function normalizedDeductionsKey(inputs: HrPayrollInputs | null): string[] {
  if (!inputs) return [];
  return inputs.deductions
    .filter((d) => !money(d.amount).isZero())
    .map((d) => `${d.kind}|${safeMoney(d.amount).toFixed()}|${d.label.trim()}`)
    .sort();
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function isDateInMonth(dateVal: string | null | undefined, month: string): boolean {
  if (!dateVal) return false;
  const formatted = iso(dateVal);
  return formatted >= monthStart(month) && formatted <= monthEnd(month);
}

function detectEmployeeReasons(params: {
  hasBaselineRun: boolean;
  runMonth: string;
  current: EmployeePeriodFold;
  baseline: EmployeePeriodFold;
  deltas: HrPayrollVarianceComponentDeltas;
  employments: readonly RawEmploymentMeta[];
  employmentsById: ReadonlyMap<string, RawEmploymentMeta>;
}): HrPayrollVarianceReason[] {
  const {
    hasBaselineRun,
    runMonth,
    current,
    baseline,
    deltas,
    employments,
    employmentsById,
  } = params;
  const reasons = new Set<HrPayrollVarianceReason>();

  if (current.hasRefused || baseline.hasRefused) {
    reasons.add('refused_line');
  }

  const currEmployment = current.payLine?.employment_id
    ? employmentsById.get(current.payLine.employment_id)
    : undefined;
  const baseEmployment = baseline.payLine?.employment_id
    ? employmentsById.get(baseline.payLine.employment_id)
    : undefined;
  const firstEmployment = employments[0];

  if (
    (currEmployment?.probation_end_on != null && isDateInMonth(currEmployment.probation_end_on, runMonth)) ||
    employments.some((e) => e.probation_end_on != null && isDateInMonth(e.probation_end_on, runMonth))
  ) {
    reasons.add('probation_end');
  }

  if (!hasBaselineRun) {
    if (firstEmployment && isDateInMonth(firstEmployment.effective_from, runMonth)) {
      reasons.add('new_hire');
    }
    return HR_PAYROLL_VARIANCE_REASONS.filter((r) => reasons.has(r));
  }

  if (current.present && !baseline.present) {
    reasons.add('new_hire');
    return HR_PAYROLL_VARIANCE_REASONS.filter((r) => reasons.has(r));
  }

  if (!current.present && baseline.present) {
    reasons.add('leaver');
    return HR_PAYROLL_VARIANCE_REASONS.filter((r) => reasons.has(r));
  }

  // Both periods present: check component and input-level drivers.
  const cIn = current.parsedInputs;
  const bIn = baseline.parsedInputs;
  const leaveDeltaIsZero = money(deltas.leaveAndBhxhReduction).isZero();
  const daysNotEmployedEqual =
    cIn !== null && bIn !== null ? money(cIn.daysNotEmployed).equals(money(bIn.daysNotEmployed)) : true;
  const contractualBaseChanged =
    currEmployment !== undefined &&
    baseEmployment !== undefined &&
    !money(currEmployment.base_wage).equals(money(baseEmployment.base_wage));
  const otherRegularChanged =
    cIn !== null && bIn !== null && !money(cIn.otherRegularPay).equals(money(bIn.otherRegularPay));

  if (
    contractualBaseChanged ||
    otherRegularChanged ||
    (leaveDeltaIsZero && daysNotEmployedEqual && !money(deltas.baseWage).isZero())
  ) {
    reasons.add('base_wage_change');
  }

  if (
    !money(deltas.overtimeAndNight).isZero() ||
    !arraysEqual(normalizedOvertimeKey(cIn), normalizedOvertimeKey(bIn)) ||
    (cIn !== null && bIn !== null && !money(cIn.nightHours).equals(money(bIn.nightHours)))
  ) {
    reasons.add('overtime_change');
  }

  if (
    !money(deltas.bonusAndRetro).isZero() ||
    !current.adjustmentGross.equals(baseline.adjustmentGross) ||
    (cIn !== null &&
      bIn !== null &&
      (!money(cIn.bonus).equals(money(bIn.bonus)) ||
        !money(cIn.retroPay).equals(money(bIn.retroPay)) ||
        !money(cIn.kpiCommission ?? '0').equals(money(bIn.kpiCommission ?? '0'))))
  ) {
    reasons.add('bonus_or_retro');
  }

  if (
    !leaveDeltaIsZero ||
    (cIn !== null &&
      bIn !== null &&
      (!money(cIn.unpaidLeaveDays).equals(money(bIn.unpaidLeaveDays)) ||
        !money(cIn.sicknessBhxhDays).equals(money(bIn.sicknessBhxhDays)) ||
        !money(cIn.maternityBhxhDays).equals(money(bIn.maternityBhxhDays)) ||
        !money(cIn.daysNotEmployed).equals(money(bIn.daysNotEmployed))))
  ) {
    reasons.add('leave_or_bhxh');
  }

  if (
    !money(deltas.deductionsAndAdvance).isZero() ||
    !arraysEqual(normalizedDeductionsKey(cIn), normalizedDeductionsKey(bIn)) ||
    (cIn !== null &&
      bIn !== null &&
      (!money(cIn.advance).equals(money(bIn.advance)) ||
        !money(cIn.offsetDeduction).equals(money(bIn.offsetDeduction))))
  ) {
    reasons.add('deduction_or_advance');
  }

  const netDelta = current.net.minus(baseline.net);
  if (!baseline.net.isZero() && netDelta.abs().mul(100).greaterThan(baseline.net.abs().mul(20))) {
    reasons.add('net_jump_over_20pct');
  }

  return HR_PAYROLL_VARIANCE_REASONS.filter((r) => reasons.has(r));
}

async function assertRunScopeAccess(ctx: QueryContext, legalEntityId: string): Promise<void> {
  const { rows: scopeRows } = await sql<{
    scope: Array<string | null | undefined> | null;
  }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
  const scope = (scopeRows[0]?.scope ?? [])
    .filter((entry): entry is string => entry != null)
    .map((entry) => entry.toLowerCase());
  if (!scope.includes('*') && !scope.includes(legalEntityId.toLowerCase())) {
    throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
  }
}

export interface PayrollVarianceCoreResult {
  targetRun: HrPayrollVarianceRunMeta;
  baselineRun: HrPayrollVarianceBaselineMeta | null;
  availableBaselines: HrPayrollVarianceAvailableBaseline[];
  totals: HrPayrollVarianceTotals;
  headcount: HrPayrollVarianceHeadcount;
  departments: HrPayrollVarianceDepartmentRow[];
  allRows: HrPayrollVarianceRow[];
}

export async function computePayrollVarianceCore(
  ctx: QueryContext,
  input: { runId: string; baselineRunId?: string | undefined; includeNames: boolean },
): Promise<PayrollVarianceCoreResult> {
  userOf(ctx.actor);

  const run = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status', 'working_days'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.runId)
    .executeTakeFirst();
  if (!run) throw runNotFound();

  await assertRunScopeAccess(ctx, run.legal_entity_id);

  const priorRuns = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status', 'working_days'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', run.legal_entity_id)
    .where('month', '<', run.month)
    .orderBy('month', 'desc')
    .orderBy('id', 'asc')
    .limit(HR_PAYROLL_VARIANCE_MAX_BASELINES)
    .execute();

  const availableBaselines: HrPayrollVarianceAvailableBaseline[] = priorRuns.map((r) => ({
    id: r.id,
    month: r.month,
    status: r.status as HrRunStatus,
  }));

  let baselineRow: { id: string; month: string; status: string; working_days: string } | null = null;
  if (input.baselineRunId !== undefined) {
    const explicitBaseline = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month', 'status', 'working_days'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', run.legal_entity_id)
      .where('id', '=', input.baselineRunId)
      .where('id', '!=', run.id)
      .where('month', '<', run.month)
      .executeTakeFirst();
    if (!explicitBaseline) throw runNotFound();
    baselineRow = explicitBaseline;
  } else if (priorRuns.length > 0) {
    const autoBaseline = await ctx.trx
      .selectFrom('ludy_hr.payroll_run as r')
      .select(['r.id', 'r.month', 'r.status', 'r.working_days'])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.legal_entity_id', '=', run.legal_entity_id)
      .where('r.month', '<', run.month)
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
      .executeTakeFirst();
    baselineRow = autoBaseline ?? null;
    if (baselineRow && !availableBaselines.some((b) => b.id === baselineRow?.id)) {
      availableBaselines.push({
        id: baselineRow.id,
        month: baselineRow.month,
        status: baselineRow.status as HrRunStatus,
      });
    }
  }

  const baselineMeta: HrPayrollVarianceBaselineMeta | null = baselineRow
    ? {
        id: baselineRow.id,
        month: baselineRow.month,
        status: baselineRow.status as HrRunStatus,
        workingDays: baselineRow.working_days,
      }
    : null;

  const runIdsToLoad = baselineMeta ? [run.id, baselineMeta.id] : [run.id];
  const allLines = (await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select([
      'id',
      'run_id',
      'employee_id',
      'employment_id',
      'kind',
      'status',
      'inputs',
      'gross',
      'employee_insurance',
      'employer_insurance',
      'union_fee',
      'taxable_income',
      'pit',
      'net',
      'employer_cost',
      'breakdown',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', 'in', runIdsToLoad)
    .where('kind', 'in', ['pay', 'adjustment'])
    .orderBy('id', 'asc')
    .execute()) as RawVarianceLine[];

  const currentLinesByEmployee = new Map<string, RawVarianceLine[]>();
  const baselineLinesByEmployee = new Map<string, RawVarianceLine[]>();
  const employeeIdSet = new Set<string>();

  for (const line of allLines) {
    employeeIdSet.add(line.employee_id);
    const targetMap = line.run_id === run.id ? currentLinesByEmployee : baselineLinesByEmployee;
    const list = targetMap.get(line.employee_id);
    if (list) list.push(line);
    else targetMap.set(line.employee_id, [line]);
  }

  const employeeIds = [...employeeIdSet];
  const employeeRows =
    employeeIds.length === 0
      ? []
      : input.includeNames
        ? await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'department_id', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', employeeIds)
            .execute()
        : (
            await ctx.trx
              .selectFrom('ludy_hr.payroll_employee')
              .select(['id', 'department_id', 'erased_at'])
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', employeeIds)
              .execute()
          ).map((e) => ({ ...e, display_name: '' }));

  const departmentIds = [
    ...new Set(employeeRows.flatMap((e) => (e.department_id ? [e.department_id] : []))),
  ];
  const departmentRows =
    !input.includeNames || departmentIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.department')
          .select(['id', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', run.legal_entity_id)
          .where('id', 'in', departmentIds)
          .execute();

  const employmentRows =
    employeeIds.length === 0
      ? []
      : ((await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'employee_id', 'effective_from', 'base_wage', 'probation_end_on'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('effective_from', 'asc')
          .orderBy('id', 'asc')
          .execute()) as RawEmploymentMeta[]);

  const employeeById = new Map(employeeRows.map((e) => [e.id, e]));
  const departmentNameById = new Map(departmentRows.map((d) => [d.id, d.name]));
  const employmentsById = new Map(employmentRows.map((e) => [e.id, e]));
  const employmentsByEmployee = new Map<string, RawEmploymentMeta[]>();
  for (const empTerm of employmentRows) {
    const list = employmentsByEmployee.get(empTerm.employee_id);
    if (list) list.push(empTerm);
    else employmentsByEmployee.set(empTerm.employee_id, [empTerm]);
  }

  let totalCurrGross = money(0);
  let totalBaseGross = money(0);
  let totalCurrNet = money(0);
  let totalBaseNet = money(0);
  let totalCurrEmployerCost = money(0);
  let totalBaseEmployerCost = money(0);
  let totalCurrEmpIns = money(0);
  let totalBaseEmpIns = money(0);
  let totalCurrPit = money(0);
  let totalBasePit = money(0);

  let hcCurrent = 0;
  let hcBaseline = 0;
  let hcJoiners = 0;
  let hcLeavers = 0;
  let hcUnchanged = 0;
  let hcFlagged = 0;

  const deptAgg = new Map<
    string,
    {
      departmentId: string | null;
      departmentName: string | null;
      headcountCurrent: number;
      headcountBaseline: number;
      currentNet: DecimalValue;
      baselineNet: DecimalValue;
    }
  >();

  const allRows: HrPayrollVarianceRow[] = [];
  const hasBaselineRun = baselineMeta !== null;

  for (const employeeId of employeeIds) {
    const currFold = foldEmployeeLines(currentLinesByEmployee.get(employeeId) ?? []);
    const baseFold = foldEmployeeLines(baselineLinesByEmployee.get(employeeId) ?? []);
    const empRow = employeeById.get(employeeId);
    const departmentId = empRow?.department_id ?? null;
    const departmentName =
      input.includeNames && departmentId ? (departmentNameById.get(departmentId) ?? null) : null;
    const employeeName = !input.includeNames
      ? ''
      : empRow === undefined
        ? ''
        : empRow.erased_at !== null
          ? HR_ERASED_NAME
          : empRow.display_name;
    const employeeCode = input.includeNames ? defaultEmployeeCode(employeeId) : null;

    totalCurrGross = totalCurrGross.plus(currFold.gross);
    totalBaseGross = totalBaseGross.plus(baseFold.gross);
    totalCurrNet = totalCurrNet.plus(currFold.net);
    totalBaseNet = totalBaseNet.plus(baseFold.net);
    totalCurrEmployerCost = totalCurrEmployerCost.plus(currFold.employerCost);
    totalBaseEmployerCost = totalBaseEmployerCost.plus(baseFold.employerCost);
    totalCurrEmpIns = totalCurrEmpIns.plus(currFold.employeeInsurance);
    totalBaseEmpIns = totalBaseEmpIns.plus(baseFold.employeeInsurance);
    totalCurrPit = totalCurrPit.plus(currFold.pit);
    totalBasePit = totalBasePit.plus(baseFold.pit);

    if (currFold.present) hcCurrent += 1;
    if (baseFold.present) hcBaseline += 1;

    const deptKey = departmentId ?? '__unassigned__';
    let deptBucket = deptAgg.get(deptKey);
    if (!deptBucket) {
      deptBucket = {
        departmentId,
        departmentName,
        headcountCurrent: 0,
        headcountBaseline: 0,
        currentNet: money(0),
        baselineNet: money(0),
      };
      deptAgg.set(deptKey, deptBucket);
    }
    if (currFold.present) deptBucket.headcountCurrent += 1;
    if (baseFold.present) deptBucket.headcountBaseline += 1;
    deptBucket.currentNet = deptBucket.currentNet.plus(currFold.net);
    deptBucket.baselineNet = deptBucket.baselineNet.plus(baseFold.net);

    const deltaGross = currFold.gross.minus(baseFold.gross);
    const deltaNet = currFold.net.minus(baseFold.net);
    const deltaEmployerCost = currFold.employerCost.minus(baseFold.employerCost);
    const deltaPercent = hasBaselineRun ? formatPercent(deltaNet, baseFold.net) : null;

    const componentDeltas: HrPayrollVarianceComponentDeltas = {
      baseWage: formatMoney(currFold.baseWage.minus(baseFold.baseWage)),
      allowances: formatMoney(currFold.allowances.minus(baseFold.allowances)),
      overtimeAndNight: formatMoney(currFold.overtimeAndNight.minus(baseFold.overtimeAndNight)),
      bonusAndRetro: formatMoney(currFold.bonusAndRetro.minus(baseFold.bonusAndRetro)),
      leaveAndBhxhReduction: formatMoney(
        currFold.leaveAndBhxhReduction.minus(baseFold.leaveAndBhxhReduction),
      ),
      pitAndInsurance: formatMoney(currFold.pitAndInsurance.minus(baseFold.pitAndInsurance)),
      deductionsAndAdvance: formatMoney(
        currFold.deductionsAndAdvance.minus(baseFold.deductionsAndAdvance),
      ),
    };

    const reasons = detectEmployeeReasons({
      hasBaselineRun,
      runMonth: run.month,
      current: currFold,
      baseline: baseFold,
      deltas: componentDeltas,
      employments: employmentsByEmployee.get(employeeId) ?? [],
      employmentsById,
    });

    if (hasBaselineRun) {
      if (currFold.present && !baseFold.present) {
        hcJoiners += 1;
      } else if (!currFold.present && baseFold.present) {
        hcLeavers += 1;
      } else if (
        currFold.present &&
        baseFold.present &&
        deltaNet.isZero() &&
        deltaGross.isZero() &&
        deltaEmployerCost.isZero() &&
        reasons.length === 0
      ) {
        hcUnchanged += 1;
      }
    }
    if (reasons.length > 0) {
      hcFlagged += 1;
    }

    allRows.push({
      employeeId,
      employeeCode,
      employeeName,
      departmentId,
      departmentName,
      currentGross: formatMoney(currFold.gross),
      baselineGross: formatMoney(baseFold.gross),
      deltaGross: formatMoney(deltaGross),
      currentNet: formatMoney(currFold.net),
      baselineNet: formatMoney(baseFold.net),
      deltaNet: formatMoney(deltaNet),
      deltaPercent,
      currentEmployerCost: formatMoney(currFold.employerCost),
      baselineEmployerCost: formatMoney(baseFold.employerCost),
      deltaEmployerCost: formatMoney(deltaEmployerCost),
      componentDeltas,
      reasons,
    });
  }

  const departments: HrPayrollVarianceDepartmentRow[] = [...deptAgg.values()]
    .map((d) => {
      const deltaNet = d.currentNet.minus(d.baselineNet);
      return {
        departmentId: d.departmentId,
        departmentName: d.departmentName,
        headcountCurrent: d.headcountCurrent,
        headcountBaseline: d.headcountBaseline,
        currentNet: formatMoney(d.currentNet),
        baselineNet: formatMoney(d.baselineNet),
        deltaNet: formatMoney(deltaNet),
        deltaPercent: hasBaselineRun ? formatPercent(deltaNet, d.baselineNet) : null,
      };
    })
    .sort((a, b) => {
      const absCmp = money(b.deltaNet).abs().comparedTo(money(a.deltaNet).abs());
      if (absCmp !== 0) return absCmp;
      if (input.includeNames) {
        const nameA = a.departmentName ?? '';
        const nameB = b.departmentName ?? '';
        const nameCmp = nameA.localeCompare(nameB, 'vi');
        if (nameCmp !== 0) return nameCmp;
      }
      return (a.departmentId ?? '').localeCompare(b.departmentId ?? '');
    });

  return {
    targetRun: {
      id: run.id,
      month: run.month,
      status: run.status as HrRunStatus,
      legalEntityId: run.legal_entity_id,
      workingDays: run.working_days,
    },
    baselineRun: baselineMeta,
    availableBaselines,
    totals: {
      gross: buildMetric(totalCurrGross, totalBaseGross),
      net: buildMetric(totalCurrNet, totalBaseNet),
      employerCost: buildMetric(totalCurrEmployerCost, totalBaseEmployerCost),
      employeeInsurance: buildMetric(totalCurrEmpIns, totalBaseEmpIns),
      pit: buildMetric(totalCurrPit, totalBasePit),
    },
    headcount: {
      current: hcCurrent,
      baseline: hcBaseline,
      joiners: hcJoiners,
      leavers: hcLeavers,
      unchanged: hcUnchanged,
      flaggedCount: hcFlagged,
    },
    departments,
    allRows,
  };
}

export const payrollRunVariance = defineQuery({
  name: 'hr.payroll.run.variance',
  input: zHrPayrollVarianceQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ scope: 'hr.payroll_run_variance' }),
  handler: async (ctx, input: HrPayrollVarianceQuery): Promise<HrPayrollVarianceView> => {
    const core = await computePayrollVarianceCore(ctx, {
      runId: input.runId,
      baselineRunId: input.baselineRunId,
      includeNames: true,
    });
    const hasBaselineRun = core.baselineRun !== null;
    const minPct = input.minNetDeltaPercent !== undefined ? money(input.minNetDeltaPercent) : null;
    const filteredRows = core.allRows.filter((row) => {
      if (input.departmentId !== undefined && row.departmentId !== input.departmentId) {
        return false;
      }
      if (input.reason !== undefined && !row.reasons.includes(input.reason)) {
        return false;
      }
      if (minPct !== null && minPct.greaterThan(0)) {
        if (!hasBaselineRun) {
          return false;
        }
        if (row.deltaPercent === null) {
          if (money(row.deltaNet).isZero()) return false;
        } else if (money(row.deltaPercent).abs().lessThan(minPct)) {
          return false;
        }
      }
      return true;
    });

    filteredRows.sort((a, b) => {
      const absCmp = money(b.deltaNet).abs().comparedTo(money(a.deltaNet).abs());
      if (absCmp !== 0) return absCmp;
      const codeA = a.employeeCode ?? '';
      const codeB = b.employeeCode ?? '';
      if (codeA !== codeB) return codeA.localeCompare(codeB);
      const nameCmp = a.employeeName.localeCompare(b.employeeName, 'vi');
      if (nameCmp !== 0) return nameCmp;
      return a.employeeId.localeCompare(b.employeeId);
    });

    const totalRowCount = filteredRows.length;
    const truncated = totalRowCount > HR_PAYROLL_VARIANCE_MAX_ROWS;
    const rows = filteredRows.slice(0, HR_PAYROLL_VARIANCE_MAX_ROWS);

    return {
      run: core.targetRun,
      baselineRun: core.baselineRun,
      availableBaselines: core.availableBaselines,
      totals: core.totals,
      headcount: core.headcount,
      departments: core.departments,
      rows,
      totalRowCount,
      truncated,
    };
  },
});

export const payrollVarianceAiSource = defineQuery({
  name: 'hr.payroll.variance.ai_source',
  input: zHrPayrollVarianceAiSourceQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  auditDetail: () => ({ scope: 'hr.payroll.variance.ai_source' }),
  handler: async (ctx, input: HrPayrollVarianceAiSourceQuery): Promise<HrPayrollVarianceAiSource> => {
    const core = await computePayrollVarianceCore(ctx, {
      runId: input.runId,
      baselineRunId: input.baselineRunId,
      includeNames: false,
    });

    const namedDepts = core.departments.filter(
      (d): d is HrPayrollVarianceDepartmentRow & { departmentId: string } => d.departmentId !== null,
    );
    const deptAliasById = new Map<string, string>();
    const departments: HrPayrollVarianceAiDepartment[] = namedDepts.map((d, idx) => {
      const alias = `D${idx + 1}`;
      deptAliasById.set(d.departmentId, alias);
      return {
        alias,
        headcountCurrent: d.headcountCurrent,
        headcountBaseline: d.headcountBaseline,
        currentNet: d.currentNet,
        baselineNet: d.baselineNet,
        deltaNet: d.deltaNet,
        deltaPercent: d.deltaPercent,
      };
    });

    const sortedMovers = [...core.allRows].sort((a, b) => {
      const absCmp = money(b.deltaNet).abs().comparedTo(money(a.deltaNet).abs());
      if (absCmp !== 0) return absCmp;
      return a.employeeId.localeCompare(b.employeeId);
    });

    const totalMoverCount = sortedMovers.length;
    const truncated = totalMoverCount > HR_PAYROLL_VARIANCE_AI_MOVERS_MAX;
    const movers: HrPayrollVarianceAiMover[] = sortedMovers
      .slice(0, HR_PAYROLL_VARIANCE_AI_MOVERS_MAX)
      .map((row, idx) => ({
        alias: `E${idx + 1}`,
        departmentAlias: row.departmentId ? (deptAliasById.get(row.departmentId) ?? null) : null,
        currentGross: row.currentGross,
        baselineGross: row.baselineGross,
        deltaGross: row.deltaGross,
        currentNet: row.currentNet,
        baselineNet: row.baselineNet,
        deltaNet: row.deltaNet,
        deltaPercent: row.deltaPercent,
        currentEmployerCost: row.currentEmployerCost,
        baselineEmployerCost: row.baselineEmployerCost,
        deltaEmployerCost: row.deltaEmployerCost,
        componentDeltas: row.componentDeltas,
        reasons: row.reasons,
      }));

    return {
      currentRun: {
        id: core.targetRun.id,
        month: core.targetRun.month,
        status: core.targetRun.status,
      },
      baselineRun: core.baselineRun
        ? {
            id: core.baselineRun.id,
            month: core.baselineRun.month,
            status: core.baselineRun.status,
          }
        : null,
      totals: core.totals,
      headcount: core.headcount,
      departments,
      movers,
      totalMoverCount,
      truncated,
    };
  },
});

export const payrollVarianceAiAudit = defineCommand({
  name: 'hr.payroll.variance.ai_audit',
  input: zHrPayrollVarianceAiAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  writes: [],
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx, input: HrPayrollVarianceAiAuditInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    const parsed = zHrPayrollVarianceAiAuditInput.parse(input);
    ctx.audit({
      runId: parsed.runId,
      ...(parsed.baselineRunId !== undefined ? { baselineRunId: parsed.baselineRunId } : {}),
      outcome: parsed.outcome,
      language: parsed.language,
      ...(parsed.moverCount !== undefined ? { moverCount: parsed.moverCount } : {}),
      ...(parsed.departmentCount !== undefined ? { departmentCount: parsed.departmentCount } : {}),
    });
    return { ok: true };
  },
});

export const hrPayrollVarianceCommands = [payrollVarianceAiAudit];
export const hrPayrollVarianceQueries = [payrollRunVariance, payrollVarianceAiSource];
