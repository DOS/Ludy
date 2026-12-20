// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14C (S14-3, #6973): Department personnel cost summary from locked payroll runs
// and approved business trip expenses, TT133/TT99 cost-function allocation, and formula-safe Excel export.
//
// Zero new tables, zero migrations, zero LLM calls (0d AI cost), strictly MANAGERS + ctx_le_scope().
// All money math uses decimal.js (@ludy/l10n-vn). Excel export uses amountCell + Text format (@) + neutralizeFormulaText.
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import {
  money,
  PAY_FUNCTIONS,
  PAYROLL_POSTING_MAPS,
  toMoney,
  type DecimalValue,
  type PayFunction,
} from '@ludy/l10n-vn';
import {
  HR_RUN_STATUSES,
  zHrDepartmentCostAsk,
  zHrDepartmentCostExportAsk,
  type HrDepartmentCostAsk,
  type HrDepartmentCostExportAsk,
  type HrDepartmentCostExportResult,
  type HrDepartmentCostFunctionRow,
  type HrDepartmentCostResult,
  type HrDepartmentCostRow,
  type HrRunStatus,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { amountCell } from './declaration-xlsx.ts';
import { MANAGERS } from './employees.ts';
import { neutralizeFormulaText, resolveScopedEntity } from './executive-dashboard.ts';
import { isoDate as iso, monthEnd, monthStart } from './payroll-dates.ts';

const UNASSIGNED_DEPT_KEY = '__unassigned__';
const UNASSIGNED_DEPT_NAME_VI = 'Chưa phân phòng ban';
const UNASSIGNED_DEPT_NAME_EN = 'Unassigned';
const EXCEL_TEXT_FMT = '@';
const LOCKED_RUN_STATUSES: readonly HrRunStatus[] = ['approved', 'paid', 'closed'];
const ALL_RUN_STATUSES: readonly HrRunStatus[] = [...HR_RUN_STATUSES];

const PAY_FUNCTION_LABELS_VI: Record<PayFunction, string> = {
  admin: 'Quản lý doanh nghiệp',
  sales: 'Bán hàng',
  production: 'Sản xuất trực tiếp',
  overhead: 'Chi phí sản xuất chung',
  construction: 'Xây dựng cơ bản dở dang',
};

const PAY_FUNCTION_LABELS_EN: Record<PayFunction, string> = {
  admin: 'Administration',
  sales: 'Sales',
  production: 'Direct production',
  overhead: 'Factory overhead',
  construction: 'Construction in progress',
};

function buildMonthsInRange(fromMonth: string, toMonth: string): string[] {
  const months: string[] = [];
  let year = Number(fromMonth.slice(0, 4));
  let month = Number(fromMonth.slice(5, 7));
  const endYear = Number(toMonth.slice(0, 4));
  const endMonth = Number(toMonth.slice(5, 7));
  while (year < endYear || (year === endYear && month <= endMonth)) {
    months.push(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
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
  if (typeof raw === 'object' && 'toFixed' in raw && typeof (raw as { toFixed?: unknown }).toFixed === 'function') {
    try {
      return money(raw as DecimalValue);
    } catch {
      return money(0);
    }
  }
  return money(0);
}

interface LineCostComponents {
  baseAndWorkPay: DecimalValue;
  allowances: DecimalValue;
  overtimePay: DecimalValue;
  bonusesAndCommissions: DecimalValue;
  otherGrossPay: DecimalValue;
  grossPay: DecimalValue;
  employerSocialInsurance: DecimalValue;
  employerUnionFee: DecimalValue;
  employerCost: DecimalValue;
}

/**
 * Extracts deterministic payroll cost components from a calculated `payroll_line` using `decimal.js`.
 * Guarantees `baseAndWorkPay + allowances + overtimePay + bonusesAndCommissions + otherGrossPay === grossPay`
 * and `grossPay + employerSocialInsurance + employerUnionFee === employerCost`.
 */
export function extractPayrollLineCostComponents(line: {
  kind: string;
  gross: string | null;
  employer_insurance: string | null;
  union_fee: string | null;
  employer_cost: string | null;
  breakdown: unknown;
  inputs: unknown;
}): LineCostComponents {
  const grossPay = safeMoney(line.gross);
  const employerSocialInsurance = safeMoney(line.employer_insurance);
  const employerUnionFee = safeMoney(line.union_fee);
  const employerCost =
    line.employer_cost !== null
      ? safeMoney(line.employer_cost)
      : grossPay.plus(employerSocialInsurance).plus(employerUnionFee);

  let baseAndWorkPay = money(0);
  let allowances = money(0);
  let overtimePay = money(0);
  let bonusesAndCommissions = money(0);

  if (line.kind === 'pay') {
    const breakdown = parseJsonObject(line.breakdown);
    const pay = parseJsonObject(breakdown?.pay);
    const inputs = parseJsonObject(line.inputs);

    if (pay) {
      baseAndWorkPay = safeMoney(pay.baseWage);

      if (Array.isArray(pay.allowances)) {
        for (const item of pay.allowances) {
          const obj = parseJsonObject(item);
          allowances = allowances.plus(safeMoney(obj?.paid));
        }
      }

      if (Array.isArray(pay.overtime)) {
        for (const item of pay.overtime) {
          const obj = parseJsonObject(item);
          overtimePay = overtimePay.plus(safeMoney(obj?.pay));
        }
      }

      const kpiCommission =
        pay.kpiCommission !== undefined && pay.kpiCommission !== null
          ? safeMoney(pay.kpiCommission)
          : inputs?.kpiCommission !== undefined &&
              inputs?.kpiCommission !== null &&
              safeMoney(inputs.kpiCommission).gt(0)
            ? safeMoney(inputs.kpiCommission).toDecimalPlaces(0)
            : money(0);

      const bonusField = safeMoney(pay.bonus);
      let regularBonus = bonusField;
      if (
        (pay.retroPay === undefined || pay.retroPay === null) &&
        inputs?.retroPay !== undefined &&
        inputs?.retroPay !== null &&
        safeMoney(inputs.retroPay).gt(0)
      ) {
        const rawInputBonus =
          inputs.bonus !== undefined && inputs.bonus !== null
            ? safeMoney(inputs.bonus).toDecimalPlaces(0)
            : money(0);
        const retroRemainder = bonusField.minus(rawInputBonus).minus(kpiCommission);
        if (retroRemainder.gt(0)) {
          regularBonus = rawInputBonus;
        }
      }
      bonusesAndCommissions = regularBonus.plus(kpiCommission);
    }
  }

  const otherGrossPay = grossPay
    .minus(baseAndWorkPay)
    .minus(allowances)
    .minus(overtimePay)
    .minus(bonusesAndCommissions);

  return {
    baseAndWorkPay,
    allowances,
    overtimePay,
    bonusesAndCommissions,
    otherGrossPay,
    grossPay,
    employerSocialInsurance,
    employerUnionFee,
    employerCost,
  };
}

interface DeptAccumulator {
  departmentId: string | null;
  departmentCode: string | null;
  departmentName: string;
  employeeIds: Set<string>;
  runLineCount: number;
  baseAndWorkPay: DecimalValue;
  allowances: DecimalValue;
  overtimePay: DecimalValue;
  bonusesAndCommissions: DecimalValue;
  otherGrossPay: DecimalValue;
  grossPay: DecimalValue;
  employerSocialInsurance: DecimalValue;
  employerUnionFee: DecimalValue;
  employerCost: DecimalValue;
  approvedTripExpenses: DecimalValue;
}

function createDeptAccumulator(
  departmentId: string | null,
  departmentCode: string | null,
  departmentName: string,
): DeptAccumulator {
  return {
    departmentId,
    departmentCode,
    departmentName,
    employeeIds: new Set<string>(),
    runLineCount: 0,
    baseAndWorkPay: money(0),
    allowances: money(0),
    overtimePay: money(0),
    bonusesAndCommissions: money(0),
    otherGrossPay: money(0),
    grossPay: money(0),
    employerSocialInsurance: money(0),
    employerUnionFee: money(0),
    employerCost: money(0),
    approvedTripExpenses: money(0),
  };
}

function finalizeDeptRow(acc: DeptAccumulator): HrDepartmentCostRow {
  const totalPersonnelCost = acc.employerCost.plus(acc.approvedTripExpenses);
  return {
    departmentId: acc.departmentId,
    departmentCode: acc.departmentCode,
    departmentName: acc.departmentName,
    employeeCount: acc.employeeIds.size,
    runLineCount: acc.runLineCount,
    baseAndWorkPay: toMoney(acc.baseAndWorkPay),
    allowances: toMoney(acc.allowances),
    overtimePay: toMoney(acc.overtimePay),
    bonusesAndCommissions: toMoney(acc.bonusesAndCommissions),
    otherGrossPay: toMoney(acc.otherGrossPay),
    grossPay: toMoney(acc.grossPay),
    employerSocialInsurance: toMoney(acc.employerSocialInsurance),
    employerUnionFee: toMoney(acc.employerUnionFee),
    employerCost: toMoney(acc.employerCost),
    approvedTripExpenses: toMoney(acc.approvedTripExpenses),
    totalPersonnelCost: toMoney(totalPersonnelCost),
  };
}

function formatFunctionAccountCode(payFunction: PayFunction): string {
  const tt133 = PAYROLL_POSTING_MAPS.tt133.expense[payFunction];
  const tt99 = PAYROLL_POSTING_MAPS.tt99.expense[payFunction];
  return tt133 === tt99 ? tt133 : `TT133: ${tt133} / TT99: ${tt99}`;
}

function normalizePayFunction(raw: string | undefined | null): PayFunction {
  if (raw && (PAY_FUNCTIONS as readonly string[]).includes(raw)) {
    return raw as PayFunction;
  }
  return 'admin';
}

export async function computeDepartmentCostSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  input: HrDepartmentCostAsk,
  options: { lang?: 'vi' | 'en' | undefined } = {},
): Promise<{ summary: HrDepartmentCostResult; legalEntityName: string }> {
  const parsed = zHrDepartmentCostAsk.parse(input);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  const fromMonth = parsed.fromMonth;
  const toMonth = parsed.toMonth ?? parsed.fromMonth;
  const includeDraftRuns = parsed.includeDraftRuns;
  const lang = options.lang ?? parsed.lang ?? 'vi';
  const unassignedLabel = lang === 'en' ? UNASSIGNED_DEPT_NAME_EN : UNASSIGNED_DEPT_NAME_VI;
  const fnLabels = lang === 'en' ? PAY_FUNCTION_LABELS_EN : PAY_FUNCTION_LABELS_VI;
  const includedRunStatuses: HrRunStatus[] = includeDraftRuns ? [...ALL_RUN_STATUSES] : [...LOCKED_RUN_STATUSES];
  const monthsInRange = buildMonthsInRange(fromMonth, toMonth);

  const departments = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'name', 'code', 'pay_function'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .orderBy('name', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const deptMetaByKey = new Map<
    string,
    { id: string; code: string | null; name: string; payFunction: PayFunction }
  >();
  for (const d of departments) {
    deptMetaByKey.set(d.id, {
      id: d.id,
      code: d.code,
      name: d.name,
      payFunction: normalizePayFunction(d.pay_function),
    });
  }

  const employees = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'department_id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .execute();

  const empDeptKeyById = new Map<string, string>();
  for (const emp of employees) {
    const deptKey =
      emp.department_id && deptMetaByKey.has(emp.department_id) ? emp.department_id : UNASSIGNED_DEPT_KEY;
    empDeptKeyById.set(emp.id, deptKey);
  }

  const allRuns = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('month', '>=', fromMonth)
    .where('month', '<=', toMonth)
    .orderBy('month', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const includedRuns = allRuns.filter((r) => (includedRunStatuses as readonly string[]).includes(r.status));
  const draftRunsInWindow = allRuns.filter((r) => r.status === 'draft');
  const draftRunIncludedCount = includedRuns.filter((r) => r.status === 'draft').length;
  const includedRunIds = includedRuns.map((r) => r.id);

  const lines =
    includedRunIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'employee_id',
            'employment_id',
            'kind',
            'status',
            'gross',
            'employer_insurance',
            'union_fee',
            'employer_cost',
            'breakdown',
            'inputs',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', 'in', includedRunIds)
          .where('status', '=', 'calculated')
          .where('kind', 'in', ['pay', 'adjustment'])
          .execute();

  const employmentIds = [...new Set(lines.map((l) => l.employment_id).filter((id): id is string => id !== null))];
  const employments =
    employmentIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'pay_function'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', employmentIds)
          .execute();
  const payFunctionByEmploymentId = new Map<string, PayFunction>(
    employments.map((e) => [e.id, normalizePayFunction(e.pay_function)]),
  );

  // Approved business trip & non-trip staff expenses in [fromMonth..toMonth] for this legal entity.
  // Note: payroll_line.gross and payroll_line.employer_cost exclude non-taxable expenseReimbursement,
  // so counting approved business_trip_expense and staff_expense_claim rows once never double-counts payroll lines.
  const rangeStart = monthStart(fromMonth);
  const rangeEnd = monthEnd(toMonth);
  const [approvedTripExpenses, approvedStaffExpenses] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select(['employee_id', 'department_id', 'amount', 'expense_on', 'settlement_month'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', '=', 'approved')
      .where((eb) =>
        eb.or([
          eb.and([eb('settlement_month', '>=', fromMonth), eb('settlement_month', '<=', toMonth)]),
          eb.and([
            eb('settlement_month', 'is', null),
            eb('expense_on', '>=', rangeStart),
            eb('expense_on', '<=', rangeEnd),
          ]),
        ]),
      )
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.staff_expense_claim')
      .select(['employee_id', 'department_id', 'amount', 'expense_on', 'settlement_month'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity.id)
      .where('status', '=', 'approved')
      .where((eb) =>
        eb.or([
          eb.and([eb('settlement_month', '>=', fromMonth), eb('settlement_month', '<=', toMonth)]),
          eb.and([
            eb('settlement_month', 'is', null),
            eb('expense_on', '>=', rangeStart),
            eb('expense_on', '<=', rangeEnd),
          ]),
        ]),
      )
      .execute(),
  ]);
  const approvedExpenses = [...approvedTripExpenses, ...approvedStaffExpenses];

  const deptAccMap = new Map<string, DeptAccumulator>();
  const getDeptAcc = (deptKey: string): DeptAccumulator => {
    const existing = deptAccMap.get(deptKey);
    if (existing) return existing;
    if (deptKey === UNASSIGNED_DEPT_KEY) {
      const created = createDeptAccumulator(null, null, unassignedLabel);
      deptAccMap.set(deptKey, created);
      return created;
    }
    const meta = deptMetaByKey.get(deptKey);
    const created = createDeptAccumulator(
      meta?.id ?? null,
      meta?.code ?? null,
      meta?.name ?? unassignedLabel,
    );
    deptAccMap.set(deptKey, created);
    return created;
  };

  const fnAccMap = new Map<
    PayFunction,
    { grossPay: DecimalValue; employerInsuranceAndUnion: DecimalValue; totalPersonnelCost: DecimalValue }
  >();
  const getFnAcc = (pf: PayFunction) => {
    const existing = fnAccMap.get(pf);
    if (existing) return existing;
    const created = {
      grossPay: money(0),
      employerInsuranceAndUnion: money(0),
      totalPersonnelCost: money(0),
    };
    fnAccMap.set(pf, created);
    return created;
  };

  for (const line of lines) {
    const deptKey = empDeptKeyById.get(line.employee_id) ?? UNASSIGNED_DEPT_KEY;
    const deptAcc = getDeptAcc(deptKey);
    const parts = extractPayrollLineCostComponents(line);

    deptAcc.employeeIds.add(line.employee_id);
    deptAcc.runLineCount += 1;
    deptAcc.baseAndWorkPay = deptAcc.baseAndWorkPay.plus(parts.baseAndWorkPay);
    deptAcc.allowances = deptAcc.allowances.plus(parts.allowances);
    deptAcc.overtimePay = deptAcc.overtimePay.plus(parts.overtimePay);
    deptAcc.bonusesAndCommissions = deptAcc.bonusesAndCommissions.plus(parts.bonusesAndCommissions);
    deptAcc.otherGrossPay = deptAcc.otherGrossPay.plus(parts.otherGrossPay);
    deptAcc.grossPay = deptAcc.grossPay.plus(parts.grossPay);
    deptAcc.employerSocialInsurance = deptAcc.employerSocialInsurance.plus(parts.employerSocialInsurance);
    deptAcc.employerUnionFee = deptAcc.employerUnionFee.plus(parts.employerUnionFee);
    deptAcc.employerCost = deptAcc.employerCost.plus(parts.employerCost);

    const deptFallbackFn = deptKey !== UNASSIGNED_DEPT_KEY ? deptMetaByKey.get(deptKey)?.payFunction : undefined;
    const linePayFn: PayFunction =
      (line.employment_id ? payFunctionByEmploymentId.get(line.employment_id) : undefined) ??
      deptFallbackFn ??
      'admin';

    const fnAcc = getFnAcc(linePayFn);
    fnAcc.grossPay = fnAcc.grossPay.plus(parts.grossPay);
    fnAcc.employerInsuranceAndUnion = fnAcc.employerInsuranceAndUnion
      .plus(parts.employerSocialInsurance)
      .plus(parts.employerUnionFee);
    fnAcc.totalPersonnelCost = fnAcc.totalPersonnelCost.plus(parts.employerCost);
  }

  for (const exp of approvedExpenses) {
    const effectiveMonth = exp.settlement_month ?? iso(exp.expense_on).slice(0, 7);
    if (effectiveMonth < fromMonth || effectiveMonth > toMonth) continue;
    const deptKey =
      exp.department_id && deptMetaByKey.has(exp.department_id)
        ? exp.department_id
        : (empDeptKeyById.get(exp.employee_id) ?? UNASSIGNED_DEPT_KEY);
    const deptAcc = getDeptAcc(deptKey);
    deptAcc.employeeIds.add(exp.employee_id);
    deptAcc.approvedTripExpenses = deptAcc.approvedTripExpenses.plus(safeMoney(exp.amount));
  }

  const orderedDeptKeys = [...deptAccMap.keys()].sort((a, b) => {
    if (a === UNASSIGNED_DEPT_KEY) return 1;
    if (b === UNASSIGNED_DEPT_KEY) return -1;
    const nameA = deptMetaByKey.get(a)?.name ?? '';
    const nameB = deptMetaByKey.get(b)?.name ?? '';
    const cmp = nameA.localeCompare(nameB, 'vi');
    return cmp !== 0 ? cmp : a.localeCompare(b);
  });

  const departmentRows = orderedDeptKeys.map((key) => finalizeDeptRow(deptAccMap.get(key)!));

  const totalsEmployeeIds = new Set<string>();
  const totalsAcc = createDeptAccumulator(
    null,
    null,
    lang === 'en' ? 'Total' : 'Tổng cộng',
  );
  for (const key of orderedDeptKeys) {
    const acc = deptAccMap.get(key)!;
    for (const empId of acc.employeeIds) totalsEmployeeIds.add(empId);
    totalsAcc.runLineCount += acc.runLineCount;
    totalsAcc.baseAndWorkPay = totalsAcc.baseAndWorkPay.plus(acc.baseAndWorkPay);
    totalsAcc.allowances = totalsAcc.allowances.plus(acc.allowances);
    totalsAcc.overtimePay = totalsAcc.overtimePay.plus(acc.overtimePay);
    totalsAcc.bonusesAndCommissions = totalsAcc.bonusesAndCommissions.plus(acc.bonusesAndCommissions);
    totalsAcc.otherGrossPay = totalsAcc.otherGrossPay.plus(acc.otherGrossPay);
    totalsAcc.grossPay = totalsAcc.grossPay.plus(acc.grossPay);
    totalsAcc.employerSocialInsurance = totalsAcc.employerSocialInsurance.plus(acc.employerSocialInsurance);
    totalsAcc.employerUnionFee = totalsAcc.employerUnionFee.plus(acc.employerUnionFee);
    totalsAcc.employerCost = totalsAcc.employerCost.plus(acc.employerCost);
    totalsAcc.approvedTripExpenses = totalsAcc.approvedTripExpenses.plus(acc.approvedTripExpenses);
  }
  totalsAcc.employeeIds = totalsEmployeeIds;
  const totals = finalizeDeptRow(totalsAcc);

  const accountAllocations: HrDepartmentCostFunctionRow[] = PAY_FUNCTIONS.filter((pf) => fnAccMap.has(pf)).map(
    (pf) => {
      const acc = fnAccMap.get(pf)!;
      return {
        payFunction: pf,
        accountCode: formatFunctionAccountCode(pf),
        accountLabel: fnLabels[pf],
        grossPay: toMoney(acc.grossPay),
        employerInsuranceAndUnion: toMoney(acc.employerInsuranceAndUnion),
        totalPersonnelCost: toMoney(acc.totalPersonnelCost),
      };
    },
  );

  const warnings: string[] = [];
  if (includeDraftRuns && draftRunIncludedCount > 0) {
    warnings.push(
      lang === 'en'
        ? `${draftRunIncludedCount} draft payroll run(s) included; figures are provisional until approved.`
        : `Đang tính tạm ${draftRunIncludedCount} kỳ lương nháp (chưa duyệt chốt); số liệu có thể thay đổi khi duyệt.`,
    );
  } else if (!includeDraftRuns && draftRunsInWindow.length > 0) {
    warnings.push(
      lang === 'en'
        ? `${draftRunsInWindow.length} draft payroll run(s) in range excluded; only approved/paid/closed runs are summed.`
        : `Đã bỏ qua ${draftRunsInWindow.length} kỳ lương đang soạn (nháp) trong khoảng tháng; chỉ tổng hợp kỳ đã duyệt/chi/khóa.`,
    );
  }

  const coveredMonths = new Set(includedRuns.map((r) => r.month));
  const missingMonths = monthsInRange.filter((m) => !coveredMonths.has(m));
  if (missingMonths.length > 0 && includedRuns.length > 0) {
    warnings.push(
      lang === 'en'
        ? `No matching payroll run found for: ${missingMonths.join(', ')}.`
        : `Chưa có kỳ lương phù hợp cho các tháng: ${missingMonths.join(', ')}.`,
    );
  }

  return {
    summary: {
      legalEntityId: entity.id,
      fromMonth,
      toMonth,
      includeDraftRuns,
      includedRunStatuses,
      payrollRunCount: includedRuns.length,
      draftRunIncludedCount,
      warnings,
      departments: departmentRows,
      accountAllocations,
      totals,
    },
    legalEntityName: entity.name,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Formula-safe Excel (.xlsx) Export
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeFormulaText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function setMoneyCell(cell: ExcelJS.Cell, amount: string): void {
  const a = amountCell(amount);
  cell.value = a.value;
  if (a.kind === 'number') {
    cell.numFmt = a.numFmt;
  } else {
    cell.numFmt = EXCEL_TEXT_FMT;
    cell.alignment = { horizontal: 'right' };
  }
}

function setCountCell(cell: ExcelJS.Cell, count: number): void {
  cell.value = count;
  cell.numFmt = '0';
}

/** Builds a formula-injection-safe 2-sheet Excel (.xlsx) workbook for department personnel cost summary. */
export async function buildDepartmentCostWorkbook(
  summary: HrDepartmentCostResult,
  legalEntityName: string,
  lang: 'vi' | 'en' = 'vi',
  brand = 'Ludy',
): Promise<Uint8Array> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const finished = new Promise<void>((resolve, reject) => {
    sink.once('end', resolve);
    sink.once('error', reject);
  });
  finished.catch(() => undefined);

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: sink, useStyles: true, useSharedStrings: false });
  workbook.creator = brand;
  workbook.lastModifiedBy = brand;
  const isVi = lang === 'vi';

  const addTextRow = (ws: ExcelJS.Worksheet, values: string[], bold = false): void => {
    const row = ws.addRow([]);
    values.forEach((v, idx) => setSafeText(row.getCell(idx + 1), v));
    if (bold) row.font = { bold: true };
    row.commit();
  };

  try {
    // Sheet 1: Department Breakdown
    const wsDept = workbook.addWorksheet(
      (isVi ? '1. Chi phí theo phòng ban' : '1. Cost by Department').slice(0, 31),
    );
    addTextRow(
      wsDept,
      [isVi ? 'BẢNG TỔNG HỢP CHI PHÍ NHÂN SỰ THEO PHÒNG BAN' : 'DEPARTMENT PERSONNEL COST SUMMARY'],
      true,
    );
    addTextRow(wsDept, [isVi ? 'Pháp nhân' : 'Legal entity', legalEntityName]);
    addTextRow(wsDept, [
      isVi ? 'Khoảng tháng' : 'Month range',
      summary.fromMonth === summary.toMonth ? summary.fromMonth : `${summary.fromMonth} -> ${summary.toMonth}`,
    ]);
    addTextRow(wsDept, [
      isVi ? 'Kỳ lương bao gồm' : 'Included runs',
      `${summary.payrollRunCount} (${summary.includedRunStatuses.join(', ')})`,
    ]);
    if (summary.warnings.length > 0) {
      addTextRow(wsDept, [isVi ? 'Lưu ý' : 'Notes', summary.warnings.join(' | ')]);
    }
    addTextRow(wsDept, []);

    addTextRow(
      wsDept,
      isVi
        ? [
            'Phòng ban',
            'Mã phòng ban',
            'Số nhân sự',
            'Số dòng lương',
            'Lương cơ bản / công',
            'Phụ cấp',
            'Tăng ca (OT)',
            'Thưởng & KPI',
            'Thu nhập khác',
            'Tổng thu nhập (Gross)',
            'BHXH/YT/TN (DN)',
            'Kinh phí công đoàn (DN)',
            'Tổng chi phí lương DN',
            'Công tác phí đã duyệt',
            'Tổng chi phí nhân sự',
          ]
        : [
            'Department',
            'Department Code',
            'Employees',
            'Payroll Lines',
            'Base & Work Pay',
            'Allowances',
            'Overtime Pay',
            'Bonuses & Commissions',
            'Other Gross Pay',
            'Gross Pay',
            'Employer Insurance',
            'Employer Union Fee',
            'Employer Payroll Cost',
            'Approved Trip Expenses',
            'Total Personnel Cost',
          ],
      true,
    );

    const writeDeptRow = (d: HrDepartmentCostRow, bold = false): void => {
      const row = wsDept.addRow([]);
      setSafeText(row.getCell(1), d.departmentName);
      setSafeText(row.getCell(2), d.departmentCode ?? '-');
      setCountCell(row.getCell(3), d.employeeCount);
      setCountCell(row.getCell(4), d.runLineCount);
      setMoneyCell(row.getCell(5), d.baseAndWorkPay);
      setMoneyCell(row.getCell(6), d.allowances);
      setMoneyCell(row.getCell(7), d.overtimePay);
      setMoneyCell(row.getCell(8), d.bonusesAndCommissions);
      setMoneyCell(row.getCell(9), d.otherGrossPay);
      setMoneyCell(row.getCell(10), d.grossPay);
      setMoneyCell(row.getCell(11), d.employerSocialInsurance);
      setMoneyCell(row.getCell(12), d.employerUnionFee);
      setMoneyCell(row.getCell(13), d.employerCost);
      setMoneyCell(row.getCell(14), d.approvedTripExpenses);
      setMoneyCell(row.getCell(15), d.totalPersonnelCost);
      if (bold) row.font = { bold: true };
      row.commit();
    };

    for (const dept of summary.departments) {
      writeDeptRow(dept, false);
    }
    writeDeptRow(summary.totals, true);
    wsDept.commit();

    // Sheet 2: TT133/TT99 Cost Function Allocation
    const wsFn = workbook.addWorksheet(
      (isVi ? '2. Phân bổ khoản mục TT133-TT99' : '2. TT133-TT99 Allocation').slice(0, 31),
    );
    addTextRow(
      wsFn,
      [
        isVi
          ? 'PHÂN BỔ CHI PHÍ LƯƠNG THEO KHOẢN MỤC TT133 / TT99'
          : 'PAYROLL COST ALLOCATION BY TT133 / TT99 FUNCTION',
      ],
      true,
    );
    addTextRow(wsFn, [isVi ? 'Pháp nhân' : 'Legal entity', legalEntityName]);
    addTextRow(wsFn, [
      isVi ? 'Khoảng tháng' : 'Month range',
      summary.fromMonth === summary.toMonth ? summary.fromMonth : `${summary.fromMonth} -> ${summary.toMonth}`,
    ]);
    addTextRow(wsFn, []);

    addTextRow(
      wsFn,
      isVi
        ? ['Mã bộ phận', 'Tài khoản TT133 / TT99', 'Khoản mục chi phí', 'Tổng thu nhập (Gross)', 'BHXH & KPCĐ (DN)', 'Tổng chi phí lương DN']
        : ['Pay Function', 'TT133 / TT99 Account', 'Account Label', 'Gross Pay', 'Employer Ins & Union', 'Total Employer Payroll Cost'],
      true,
    );

    let fnGross = money(0);
    let fnInsUnion = money(0);
    let fnTotal = money(0);
    for (const fnRow of summary.accountAllocations) {
      const row = wsFn.addRow([]);
      setSafeText(row.getCell(1), fnRow.payFunction);
      setSafeText(row.getCell(2), fnRow.accountCode);
      setSafeText(row.getCell(3), fnRow.accountLabel);
      setMoneyCell(row.getCell(4), fnRow.grossPay);
      setMoneyCell(row.getCell(5), fnRow.employerInsuranceAndUnion);
      setMoneyCell(row.getCell(6), fnRow.totalPersonnelCost);
      row.commit();
      fnGross = fnGross.plus(money(fnRow.grossPay));
      fnInsUnion = fnInsUnion.plus(money(fnRow.employerInsuranceAndUnion));
      fnTotal = fnTotal.plus(money(fnRow.totalPersonnelCost));
    }

    const fnTotalRow = wsFn.addRow([]);
    setSafeText(fnTotalRow.getCell(1), '');
    setSafeText(fnTotalRow.getCell(2), '');
    setSafeText(fnTotalRow.getCell(3), isVi ? 'Tổng chi phí lương DN' : 'Total Employer Payroll Cost');
    setMoneyCell(fnTotalRow.getCell(4), toMoney(fnGross));
    setMoneyCell(fnTotalRow.getCell(5), toMoney(fnInsUnion));
    setMoneyCell(fnTotalRow.getCell(6), toMoney(fnTotal));
    fnTotalRow.font = { bold: true };
    fnTotalRow.commit();

    if (money(summary.totals.approvedTripExpenses).gt(0)) {
      addTextRow(wsFn, []);
      const tripRow = wsFn.addRow([]);
      setSafeText(tripRow.getCell(1), 'trip_expense');
      setSafeText(tripRow.getCell(2), '-');
      setSafeText(
        tripRow.getCell(3),
        isVi ? 'Công tác phí đã duyệt (ngoài bảng lương)' : 'Approved business trip expenses (non-payroll)',
      );
      setMoneyCell(tripRow.getCell(4), '0');
      setMoneyCell(tripRow.getCell(5), '0');
      setMoneyCell(tripRow.getCell(6), summary.totals.approvedTripExpenses);
      tripRow.commit();

      const grandRow = wsFn.addRow([]);
      setSafeText(grandRow.getCell(1), '');
      setSafeText(grandRow.getCell(2), '');
      setSafeText(grandRow.getCell(3), isVi ? 'Tổng chi phí nhân sự' : 'Grand Total Personnel Cost');
      setMoneyCell(grandRow.getCell(4), summary.totals.grossPay);
      setMoneyCell(grandRow.getCell(5), toMoney(fnInsUnion));
      setMoneyCell(grandRow.getCell(6), summary.totals.totalPersonnelCost);
      grandRow.font = { bold: true };
      grandRow.commit();
    }
    wsFn.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

/** Reads an exported department cost .xlsx workbook and returns sheet names, formula cell count, and string cells. */
export async function inspectDepartmentCostWorkbook(
  bytes: Uint8Array,
): Promise<{ sheetNames: string[]; formulaCells: number; stringValues: string[] }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(bytes) as unknown as Parameters<ExcelJS.Xlsx['load']>[0]);
  const sheetNames = wb.worksheets.map((ws) => ws.name);
  let formulaCells = 0;
  const stringValues: string[] = [];
  for (const ws of wb.worksheets) {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.formula || cell.type === ExcelJS.ValueType.Formula) formulaCells += 1;
        if (typeof cell.value === 'string') stringValues.push(cell.value);
      });
    });
  }
  return { sheetNames, formulaCells, stringValues };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Queries & Audited Commands
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const departmentCostSummaryQuery = defineQuery({
  name: 'hr.payroll.department_cost.summary',
  input: zHrDepartmentCostAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.payroll_department_cost' }),
  handler: async (ctx, input: HrDepartmentCostAsk): Promise<HrDepartmentCostResult> => {
    const { summary } = await computeDepartmentCostSummary(ctx, input);
    return summary;
  },
});

export const departmentCostExportCommand = defineCommand({
  name: 'hr.payroll.department_cost.export',
  input: zHrDepartmentCostExportAsk,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: entityTargetOf,
  writes: [],
  handler: async (ctx, input: HrDepartmentCostExportAsk): Promise<HrDepartmentCostExportResult> => {
    const parsed = zHrDepartmentCostExportAsk.parse(input);
    const { summary, legalEntityName } = await computeDepartmentCostSummary(
      ctx,
      {
        legalEntityId: parsed.legalEntityId,
        fromMonth: parsed.fromMonth,
        toMonth: parsed.toMonth,
        includeDraftRuns: parsed.includeDraftRuns,
      },
      { lang: parsed.lang },
    );
    const bytes = await buildDepartmentCostWorkbook(summary, legalEntityName, parsed.lang);
    const periodTag =
      summary.fromMonth === summary.toMonth ? summary.fromMonth : `${summary.fromMonth}_${summary.toMonth}`;
    const filename =
      parsed.lang === 'en'
        ? `department-personnel-cost-${periodTag}.xlsx`
        : `chi-phi-nhan-su-phong-ban-${periodTag}.xlsx`;

    ctx.audit({
      legalEntityId: summary.legalEntityId,
      fromMonth: summary.fromMonth,
      toMonth: summary.toMonth,
      includeDraftRuns: summary.includeDraftRuns,
      departmentCount: summary.departments.length,
    });

    return {
      filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: Buffer.from(bytes).toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      departmentCount: summary.departments.length,
      totalPersonnelCost: summary.totals.totalPersonnelCost,
    };
  },
});

export const hrDepartmentCostQueries = [departmentCostSummaryQuery];
export const hrDepartmentCostCommands = [departmentCostExportCommand];
