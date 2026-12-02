// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7C (#5380): Executive HR & Payroll Dashboard queries, Excel/PDF exports, and
// anonymized leak-guarded digest source for AI Coworker Ly (`hr.executive_digest`).
//
// Zero new tenant tables; strictly owner/admin (`MANAGERS`) + `ctx_le_scope()` enforced;
// all money and leave liability math uses `decimal.js` (`@ludy/l10n-vn`), never JS floats.
// Excel export sets Text format (`@`) AND neutralizes leading `=`, `+`, `-`, `@`, `\t`, `\r`.
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import {
  Decimal,
  money,
  PAYROLL_RULES,
  PayrollRefusedError,
  sum,
  toMoney,
  type LeaveEntry,
} from '@ludy/l10n-vn';
import {
  HR_DEFAULT_WORKING_DAYS,
  HR_ERASED_NAME,
  zHrExecutiveDashboardAsk,
  zHrExecutiveDigestAsk,
  zHrExecutiveDigestAudit,
  zHrExecutiveExportAsk,
  type HrExecutiveDashboardAsk,
  type HrExecutiveDashboardResult,
  type HrExecutiveDepartmentSummary,
  type HrExecutiveDeptHeadcountPoint,
  type HrExecutiveDeptOvertimePoint,
  type HrExecutiveDeptPayrollPoint,
  type HrExecutiveDigestAsk,
  type HrExecutiveDigestAudit,
  type HrExecutiveExportAsk,
  type HrExecutiveExportResult,
  type HrExecutiveMonthlyTotal,
  type HrLeaveCategory,
  type HrRunStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sanitizeNoEmDash, vnMoney, vnNumber, wrapLines } from './contract-pdf.ts';
import { amountCell } from './declaration-xlsx.ts';
import { MANAGERS, vietnamDay } from './employees.ts';
import { computeAnnualLeaveBalance } from './leave.ts';
import { isoDate as iso, monthEnd, monthStart, previousMonth, termsInForceForMonth } from './payroll-dates.ts';
import { parseInputs } from './payroll-run.ts';
import { contractFonts, type FontSet } from './pdf/fonts.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type Rgb } from './pdf/writer.ts';

const UNASSIGNED_DEPT_KEY = '__unassigned__';
const UNASSIGNED_DEPT_NAME_VI = 'Chưa phân phòng ban';
const UNASSIGNED_DEPT_NAME_EN = 'Unassigned';
const EXCEL_TEXT_FMT = '@';
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface HrExecutiveDigestSource {
  legalEntityId: string;
  asOfMonth: string;
  windowMonths: 6 | 12;
  lang: 'vi' | 'en';
  kpis: HrExecutiveDashboardResult['kpis'];
  departments: Array<{
    departmentKey: string;
    departmentName: string;
    activeHeadcount: number;
    latestGross: string;
    latestEmployerCost: string;
    windowGross: string;
    windowEmployerCost: string;
    windowOvertimeHours: string;
    windowLeavers: number;
    windowNewHires: number;
  }>;
  monthlyTotals: HrExecutiveMonthlyTotal[];
  forbiddenTerms: string[];
}

/** Neutralizes spreadsheet formula injection prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`). */
export function neutralizeFormulaText(value: string): string {
  const clean = value.replace(/\u2014/g, '-');
  return FORMULA_PREFIX_RE.test(clean) ? `'${clean}` : clean;
}

function buildMonthWindow(asOfMonth: string, windowMonths: 6 | 12): string[] {
  const list: string[] = [];
  let cursor = asOfMonth;
  for (let i = 0; i < windowMonths; i += 1) {
    list.push(cursor);
    cursor = previousMonth(cursor);
  }
  return list.reverse();
}

function formatHoursDecimal(value: InstanceType<typeof Decimal>): string {
  return value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toString();
}

function computeTurnoverPct(leavers: number, startHeadcount: number, endHeadcount: number): string {
  if (leavers <= 0) return '0.0';
  const avg = new Decimal(startHeadcount).plus(endHeadcount).dividedBy(2);
  if (avg.lte(0)) return '100.0';
  return new Decimal(leavers).times(100).dividedBy(avg).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
}

export interface HrEmployeeLifecycleRecord {
  id: string;
  deptKey: string;
  hireDate: string | null;
  endedOn: string | null;
  erased: boolean;
  status: string;
}

export function isEmployeeActiveOnDate(e: HrEmployeeLifecycleRecord, dateIso: string): boolean {
  if (e.erased) return false;
  if (e.status !== 'active' && e.endedOn === null) return false;
  if (e.hireDate !== null && e.hireDate > dateIso) return false;
  if (e.endedOn !== null) return e.endedOn > dateIso;
  return true;
}

export function isEmployeeActiveBeforeStart(e: HrEmployeeLifecycleRecord, startIso: string): boolean {
  if (e.erased) return false;
  if (e.status !== 'active' && e.endedOn === null) return false;
  if (e.hireDate !== null && e.hireDate >= startIso) return false;
  if (e.endedOn !== null) return e.endedOn >= startIso;
  return true;
}

export function isEmployeeNewHireInWindow(e: HrEmployeeLifecycleRecord, startIso: string, endIso: string): boolean {
  if (e.erased) return false;
  if (e.status !== 'active' && e.endedOn === null) return false;
  return e.hireDate !== null && e.hireDate >= startIso && e.hireDate <= endIso;
}

export function isEmployeeLeaverInWindow(e: HrEmployeeLifecycleRecord, startIso: string, endIso: string): boolean {
  if (e.erased) return false;
  return e.endedOn !== null && e.endedOn >= startIso && e.endedOn <= endIso;
}

export async function resolveScopedEntity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  requested: string | undefined,
): Promise<{ id: string; name: string }> {
  const { rows: scopeRows } = await sql<{
    scope: Array<string | null | undefined> | null;
  }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
  const scope = (scopeRows[0]?.scope ?? [])
    .filter((entry): entry is string => entry != null)
    .map((entry) => entry.toLowerCase());
  if (scope.length === 0) {
    throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
  }
  const isWildcard = scope.includes('*');

  if (requested !== undefined) {
    const normalizedRequested = requested.toLowerCase();
    if (!isWildcard && !scope.includes(normalizedRequested)) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }
    if (!UUID_RE.test(normalizedRequested)) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', normalizedRequested)
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
    return row;
  }

  let q = ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('is_default', 'desc')
    .orderBy('id', 'asc');
  if (!isWildcard) {
    const validIds = scope.filter((entry) => UUID_RE.test(entry));
    if (validIds.length === 0) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }
    q = q.where('id', 'in', validIds);
  }
  const row = await q.executeTakeFirst();
  if (!row) {
    if (!isWildcard) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền truy cập pháp nhân này');
    }
    throw new DomainError('HR_LEGAL_ENTITY_REQUIRED', 422, 'Không tìm thấy pháp nhân hợp lệ trong phạm vi hiện tại');
  }
  return { id: row.id, name: row.name };
}

export async function computeExecutiveDashboard(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  input: HrExecutiveDashboardAsk,
  options: { includeForbiddenTerms?: boolean | undefined; lang?: 'vi' | 'en' | undefined } = {},
): Promise<{ dashboard: HrExecutiveDashboardResult; forbiddenTerms: string[] }> {
  const parsed = zHrExecutiveDashboardAsk.parse(input);
  const entity = await resolveScopedEntity(ctx, parsed.legalEntityId);
  const asOfMonth = parsed.asOfMonth ?? vietnamDay(new Date()).slice(0, 7);
  const windowMonths = parsed.months;
  const months = buildMonthWindow(asOfMonth, windowMonths);
  const firstMonth = months[0]!;
  const lang = options.lang ?? 'vi';
  const unassignedLabel = lang === 'en' ? UNASSIGNED_DEPT_NAME_EN : UNASSIGNED_DEPT_NAME_VI;

  const departments = await ctx.trx
    .selectFrom('ludy_hr.department')
    .select(['id', 'name', 'code', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .orderBy('name', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const deptMetaByKey = new Map<string, { id: string | null; code: string | null; name: string; archived: boolean }>();
  for (const d of departments) {
    deptMetaByKey.set(d.id, { id: d.id, code: d.code, name: d.name, archived: d.archived_at !== null });
  }

  const employees = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(
      options.includeForbiddenTerms
        ? ['id', 'department_id', 'status', 'ended_on', 'erased_at', 'display_name']
        : ['id', 'department_id', 'status', 'ended_on', 'erased_at'],
    )
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .orderBy('id', 'asc')
    .execute();

  const employeeIds = employees.map((e) => e.id);
  const employments =
    employeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['employee_id', 'effective_from', 'base_wage'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .orderBy('effective_from', 'asc')
          .execute();

  const termsByEmployee = new Map<string, Array<{ effective_from: string; base_wage: string }>>();
  for (const t of employments) {
    const list = termsByEmployee.get(t.employee_id) ?? [];
    list.push({ effective_from: iso(t.effective_from), base_wage: t.base_wage });
    termsByEmployee.set(t.employee_id, list);
  }

  const forbiddenTerms: string[] = [];
  if (options.includeForbiddenTerms) {
    if (entity.name.trim().length >= 2) forbiddenTerms.push(entity.name.trim());
  }

  const empLifeList: HrEmployeeLifecycleRecord[] = [];
  const empDeptKeyById = new Map<string, string>();
  for (const emp of employees) {
    const erased = emp.erased_at !== null;
    const deptKey = emp.department_id && deptMetaByKey.has(emp.department_id) ? emp.department_id : UNASSIGNED_DEPT_KEY;
    empDeptKeyById.set(emp.id, deptKey);
    const terms = termsByEmployee.get(emp.id) ?? [];
    const hireDate = terms[0]?.effective_from ?? null;
    const endedOn = emp.ended_on ? iso(emp.ended_on) : null;
    empLifeList.push({
      id: emp.id,
      deptKey,
      hireDate,
      endedOn,
      erased,
      status: emp.status,
    });
    if (options.includeForbiddenTerms && !erased) {
      const displayName = (emp as { display_name?: string }).display_name;
      if (displayName && displayName !== HR_ERASED_NAME && displayName.trim().length >= 2) {
        forbiddenTerms.push(displayName.trim());
      }
      forbiddenTerms.push(emp.id);
    }
  }

  const isActiveOnDate = isEmployeeActiveOnDate;
  const isActiveBeforeStart = isEmployeeActiveBeforeStart;

  // Load payroll runs <= asOfMonth (we pick the latest <= asOfMonth for KPI, and window runs for trends).
  const runs = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('month', '<=', asOfMonth)
    .orderBy('month', 'desc')
    .orderBy('id', 'asc')
    .execute();

  const latestRun = runs[0] ?? null;
  const runByMonth = new Map<string, { id: string; month: string; status: HrRunStatus }>();
  for (const r of runs) {
    if (!runByMonth.has(r.month) && r.month >= firstMonth && r.month <= asOfMonth) {
      runByMonth.set(r.month, { id: r.id, month: r.month, status: r.status as HrRunStatus });
    }
  }
  const relevantRunIds = [...new Set([...runByMonth.values()].map((r) => r.id).concat(latestRun ? [latestRun.id] : []))];
  const payrollLines =
    relevantRunIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select(['run_id', 'employee_id', 'kind', 'status', 'gross', 'net', 'employer_cost', 'inputs'])
          .where('org_id', '=', ctx.orgId)
          .where('run_id', 'in', relevantRunIds)
          .execute();

  // Latest run KPIs
  let payrollGrossTotal = '0';
  let payrollNetTotal = '0';
  let payrollEmployerCostTotal = '0';
  if (latestRun) {
    const latestCalcLines = payrollLines.filter((l) => l.run_id === latestRun.id && l.status === 'calculated');
    payrollGrossTotal = toMoney(sum(latestCalcLines.map((l) => l.gross ?? '0')));
    payrollNetTotal = toMoney(sum(latestCalcLines.map((l) => l.net ?? '0')));
    payrollEmployerCostTotal = toMoney(sum(latestCalcLines.map((l) => l.employer_cost ?? '0')));
  }

  // Annual leave balance liability for active employees as of asOfMonth
  const leaveYear = asOfMonth.slice(0, 4);
  const activeAsOfEmployees = empLifeList.filter((e) => isActiveOnDate(e, monthEnd(asOfMonth)));
  const activeLeaveIds = activeAsOfEmployees.map((e) => e.id);

  const leaveRows =
    activeLeaveIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_leave_entry')
          .select(['employee_id', 'month', 'kind', 'days', 'approved'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entity.id)
          .where('employee_id', 'in', activeLeaveIds)
          .where('month', '>=', `${leaveYear}-01`)
          .where('month', '<=', asOfMonth)
          .execute();

  const leaveEntriesByEmp = new Map<string, LeaveEntry[]>();
  for (const row of leaveRows) {
    if (row.kind !== 'unpaid_leave' && !row.approved) continue;
    const list = leaveEntriesByEmp.get(row.employee_id) ?? [];
    list.push({ kind: row.kind, month: row.month, days: row.days, approved: row.approved });
    leaveEntriesByEmp.set(row.employee_id, list);
  }

  // Optional leave baseline overrides from the employee's latest pay line in leaveYear
  const yearRunIds = new Set(runs.filter((r) => r.month.startsWith(`${leaveYear}-`)).map((r) => r.id));
  const leavePrefsByEmp = new Map<string, { category: HrLeaveCategory; standardAnnualDays: string | null }>();
  if (yearRunIds.size > 0) {
    const runMonthMap = new Map(runs.map((r) => [r.id, r.month]));
    const payInputs = payrollLines
      .filter((l) => yearRunIds.has(l.run_id) && l.kind === 'pay')
      .sort((a, b) => (runMonthMap.get(b.run_id) ?? '').localeCompare(runMonthMap.get(a.run_id) ?? ''));
    for (const line of payInputs) {
      if (leavePrefsByEmp.has(line.employee_id)) continue;
      const parsedInputs = parseInputs(line.inputs);
      leavePrefsByEmp.set(line.employee_id, {
        category: parsedInputs.leaveCategory,
        standardAnnualDays: parsedInputs.standardAnnualDays,
      });
    }
  }

  let remainingLeaveDaysDec = new Decimal(0);
  let leaveLiabilityDec = new Decimal(0);
  let leaveLiabilityEmployees = 0;

  for (const emp of activeAsOfEmployees) {
    if (!emp.hireDate) continue;
    const pref = leavePrefsByEmp.get(emp.id);
    try {
      const bal = computeAnnualLeaveBalance(
        {
          year: leaveYear,
          category: pref?.category ?? 'standard',
          ...(pref?.standardAnnualDays ? { standardAnnualDays: pref.standardAnnualDays } : {}),
          hireDate: emp.hireDate,
          endedOn: emp.endedOn,
          asOfMonth,
          entries: leaveEntriesByEmp.get(emp.id) ?? [],
        },
        PAYROLL_RULES,
      );
      const rem = money(bal.remainingAnnualDays);
      leaveLiabilityEmployees += 1;
      if (rem.greaterThan(0)) {
        remainingLeaveDaysDec = remainingLeaveDaysDec.plus(rem);
        const term = termsInForceForMonth(termsByEmployee.get(emp.id) ?? [], asOfMonth);
        if (term && money(term.base_wage).greaterThan(0)) {
          const dailyWage = money(term.base_wage).dividedBy(HR_DEFAULT_WORKING_DAYS);
          const empLiability = rem.times(dailyWage).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
          leaveLiabilityDec = leaveLiabilityDec.plus(empLiability);
        }
      }
    } catch (error) {
      if (!(error instanceof PayrollRefusedError)) throw error;
    }
  }

  // Approved overtime requests in the window
  const overtimeRows = await ctx.trx
    .selectFrom('ludy_hr.overtime_request')
    .select(['employee_id', 'department_id', 'month', 'hours'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity.id)
    .where('status', '=', 'approved')
    .where('month', '>=', firstMonth)
    .where('month', '<=', asOfMonth)
    .execute();

  // Determine ordered list of active/relevant department keys to report
  const activeDeptKeys = new Set<string>();
  for (const d of departments) {
    if (d.archived_at === null) activeDeptKeys.add(d.id);
  }
  for (const e of empLifeList) {
    if (!e.erased && e.deptKey !== UNASSIGNED_DEPT_KEY) activeDeptKeys.add(e.deptKey);
    if (!e.erased && e.deptKey === UNASSIGNED_DEPT_KEY) activeDeptKeys.add(UNASSIGNED_DEPT_KEY);
  }
  for (const l of payrollLines) {
    const dk = empDeptKeyById.get(l.employee_id) ?? UNASSIGNED_DEPT_KEY;
    activeDeptKeys.add(dk);
  }
  for (const ot of overtimeRows) {
    const dk =
      ot.department_id && deptMetaByKey.has(ot.department_id)
        ? ot.department_id
        : (empDeptKeyById.get(ot.employee_id) ?? UNASSIGNED_DEPT_KEY);
    activeDeptKeys.add(dk);
  }

  const orderedDeptKeys = [...activeDeptKeys].sort((a, b) => {
    if (a === UNASSIGNED_DEPT_KEY) return 1;
    if (b === UNASSIGNED_DEPT_KEY) return -1;
    const nameA = deptMetaByKey.get(a)?.name ?? '';
    const nameB = deptMetaByKey.get(b)?.name ?? '';
    const cmp = nameA.localeCompare(nameB, 'vi');
    return cmp !== 0 ? cmp : a.localeCompare(b);
  });

  const deptInfoOf = (key: string): { departmentId: string | null; departmentCode: string | null; departmentName: string } => {
    if (key === UNASSIGNED_DEPT_KEY) {
      return { departmentId: null, departmentCode: null, departmentName: unassignedLabel };
    }
    const meta = deptMetaByKey.get(key);
    return {
      departmentId: key,
      departmentCode: meta?.code ?? null,
      departmentName: meta?.name ?? unassignedLabel,
    };
  };

  // Build 3 department trend series + monthly totals
  const payrollByDepartment: HrExecutiveDeptPayrollPoint[] = [];
  const overtimeByDepartment: HrExecutiveDeptOvertimePoint[] = [];
  const headcountByDepartment: HrExecutiveDeptHeadcountPoint[] = [];
  const monthlyTotals: HrExecutiveMonthlyTotal[] = [];

  for (const month of months) {
    const mStart = monthStart(month);
    const mEnd = monthEnd(month);
    const run = runByMonth.get(month) ?? null;
    const runLines = run ? payrollLines.filter((l) => l.run_id === run.id && l.status === 'calculated') : [];
    const monthOtRows = overtimeRows.filter((ot) => ot.month === month);

    let monthStartCount = 0;
    let monthActiveCount = 0;
    let monthNewHires = 0;
    let monthLeavers = 0;

    for (const emp of empLifeList) {
      if (isActiveBeforeStart(emp, mStart)) monthStartCount += 1;
      if (isActiveOnDate(emp, mEnd)) monthActiveCount += 1;
      if (isEmployeeNewHireInWindow(emp, mStart, mEnd)) monthNewHires += 1;
      if (isEmployeeLeaverInWindow(emp, mStart, mEnd)) monthLeavers += 1;
    }

    const monthGross = toMoney(sum(runLines.map((l) => l.gross ?? '0')));
    const monthNet = toMoney(sum(runLines.map((l) => l.net ?? '0')));
    const monthEmployerCost = toMoney(sum(runLines.map((l) => l.employer_cost ?? '0')));
    const monthOtDec = monthOtRows.reduce((acc, r) => acc.plus(r.hours), new Decimal(0));

    monthlyTotals.push({
      month,
      activeHeadcount: monthActiveCount,
      newHires: monthNewHires,
      leavers: monthLeavers,
      turnoverRatePct: computeTurnoverPct(monthLeavers, monthStartCount, monthActiveCount),
      payrollGross: monthGross,
      payrollNet: monthNet,
      payrollEmployerCost: monthEmployerCost,
      overtimeHours: formatHoursDecimal(monthOtDec),
      runStatus: run?.status ?? null,
    });

    for (const deptKey of orderedDeptKeys) {
      const info = deptInfoOf(deptKey);

      const deptLines = runLines.filter((l) => (empDeptKeyById.get(l.employee_id) ?? UNASSIGNED_DEPT_KEY) === deptKey);
      const deptHeadcountPaid = new Set(deptLines.filter((l) => l.kind === 'pay').map((l) => l.employee_id)).size;
      payrollByDepartment.push({
        month,
        ...info,
        headcount: deptHeadcountPaid,
        gross: toMoney(sum(deptLines.map((l) => l.gross ?? '0'))),
        net: toMoney(sum(deptLines.map((l) => l.net ?? '0'))),
        employerCost: toMoney(sum(deptLines.map((l) => l.employer_cost ?? '0'))),
        runStatus: run?.status ?? null,
      });

      const deptOt = monthOtRows.filter((ot) => {
        const dk =
          ot.department_id && deptMetaByKey.has(ot.department_id)
            ? ot.department_id
            : (empDeptKeyById.get(ot.employee_id) ?? UNASSIGNED_DEPT_KEY);
        return dk === deptKey;
      });
      const deptOtDec = deptOt.reduce((acc, r) => acc.plus(r.hours), new Decimal(0));
      overtimeByDepartment.push({
        month,
        ...info,
        overtimeHours: formatHoursDecimal(deptOtDec),
        requestCount: deptOt.length,
      });

      let dStart = 0;
      let dActive = 0;
      let dHires = 0;
      let dLeavers = 0;
      for (const emp of empLifeList) {
        if (emp.deptKey !== deptKey) continue;
        if (isActiveBeforeStart(emp, mStart)) dStart += 1;
        if (isActiveOnDate(emp, mEnd)) dActive += 1;
        if (isEmployeeNewHireInWindow(emp, mStart, mEnd)) dHires += 1;
        if (isEmployeeLeaverInWindow(emp, mStart, mEnd)) dLeavers += 1;
      }
      headcountByDepartment.push({
        month,
        ...info,
        activeHeadcount: dActive,
        newHires: dHires,
        leavers: dLeavers,
        turnoverRatePct: computeTurnoverPct(dLeavers, dStart, dActive),
      });
    }
  }

  // Current asOfMonth KPIs
  const asOfStart = monthStart(asOfMonth);
  const asOfEnd = monthEnd(asOfMonth);
  let startHeadcount = 0;
  let activeHeadcount = 0;
  let newHiresCount = 0;
  let leaversCount = 0;
  for (const emp of empLifeList) {
    if (isActiveBeforeStart(emp, asOfStart)) startHeadcount += 1;
    if (isActiveOnDate(emp, asOfEnd)) activeHeadcount += 1;
    if (isEmployeeNewHireInWindow(emp, asOfStart, asOfEnd)) newHiresCount += 1;
    if (isEmployeeLeaverInWindow(emp, asOfStart, asOfEnd)) leaversCount += 1;
  }

  // Department snapshot summaries
  const latestRunLines = latestRun ? payrollLines.filter((l) => l.run_id === latestRun.id && l.status === 'calculated') : [];
  const deptSummaries: HrExecutiveDepartmentSummary[] = orderedDeptKeys.map((deptKey) => {
    const info = deptInfoOf(deptKey);
    const activeCount = empLifeList.filter((e) => e.deptKey === deptKey && isActiveOnDate(e, asOfEnd)).length;
    const latestDeptLines = latestRunLines.filter((l) => (empDeptKeyById.get(l.employee_id) ?? UNASSIGNED_DEPT_KEY) === deptKey);
    const winPayroll = payrollByDepartment.filter((p) => p.departmentId === info.departmentId);
    const winOt = overtimeByDepartment.filter((o) => o.departmentId === info.departmentId);
    const winHc = headcountByDepartment.filter((h) => h.departmentId === info.departmentId);
    return {
      ...info,
      activeHeadcount: activeCount,
      latestGross: toMoney(sum(latestDeptLines.map((l) => l.gross ?? '0'))),
      latestNet: toMoney(sum(latestDeptLines.map((l) => l.net ?? '0'))),
      latestEmployerCost: toMoney(sum(latestDeptLines.map((l) => l.employer_cost ?? '0'))),
      windowGross: toMoney(sum(winPayroll.map((p) => p.gross))),
      windowEmployerCost: toMoney(sum(winPayroll.map((p) => p.employerCost))),
      windowOvertimeHours: formatHoursDecimal(winOt.reduce((acc, o) => acc.plus(o.overtimeHours), new Decimal(0))),
      windowLeavers: winHc.reduce((acc, h) => acc + h.leavers, 0),
      windowNewHires: winHc.reduce((acc, h) => acc + h.newHires, 0),
    };
  });

  return {
    dashboard: {
      legalEntityId: entity.id,
      legalEntityName: entity.name,
      asOfMonth,
      windowMonths,
      months,
      llmCost: 0,
      kpis: {
        activeHeadcount,
        startHeadcount,
        newHiresCount,
        leaversCount,
        turnoverRatePct: computeTurnoverPct(leaversCount, startHeadcount, activeHeadcount),
        latestPayrollMonth: latestRun ? latestRun.month : null,
        latestPayrollStatus: latestRun ? (latestRun.status as HrRunStatus) : null,
        payrollGrossTotal,
        payrollNetTotal,
        payrollEmployerCostTotal,
        remainingLeaveDaysTotal: formatHoursDecimal(remainingLeaveDaysDec),
        leaveLiabilityAmount: toMoney(leaveLiabilityDec),
        leaveLiabilityEmployees,
      },
      departments: deptSummaries,
      monthlyTotals,
      trends: {
        payrollByDepartment,
        overtimeByDepartment,
        headcountByDepartment,
      },
    },
    forbiddenTerms: [...new Set(forbiddenTerms)],
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Excel (.xlsx) Export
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

function setNumberCell(cell: ExcelJS.Cell, value: number | string): void {
  const str = String(value).trim();
  if (/^\d{1,9}(\.\d{1,2})?$/.test(str)) {
    cell.value = Number(str);
    cell.numFmt = str.includes('.') ? '#,##0.##' : '0';
    return;
  }
  setSafeText(cell, str);
}

/** Builds a formula-injection-safe Excel (.xlsx) workbook for the HR Executive Dashboard. */
export async function buildExecutiveDashboardWorkbook(
  dashboard: HrExecutiveDashboardResult,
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
  try {
    // Sheet 1: KPI Summary & Department Snapshot
    const wsSummary = workbook.addWorksheet(isVi ? 'Tong quan' : 'Overview');
    const addTextRow = (ws: ExcelJS.Worksheet, values: string[], bold = false): void => {
      const row = ws.addRow([]);
      values.forEach((v, idx) => setSafeText(row.getCell(idx + 1), v));
      if (bold) row.font = { bold: true };
      row.commit();
    };

    addTextRow(wsSummary, [isVi ? 'BÁO CÁO ĐIỀU HÀNH NHÂN SỰ & QUỸ LƯƠNG' : 'HR & PAYROLL EXECUTIVE DASHBOARD'], true);
    addTextRow(wsSummary, [isVi ? 'Pháp nhân' : 'Legal entity', dashboard.legalEntityName]);
    addTextRow(wsSummary, [isVi ? 'Kỳ báo cáo' : 'As-of month', dashboard.asOfMonth]);
    addTextRow(wsSummary, [isVi ? 'Chuỗi xu hướng' : 'Trend window', `${dashboard.windowMonths} ${isVi ? 'tháng' : 'months'}`]);
    addTextRow(wsSummary, []);

    addTextRow(wsSummary, [isVi ? 'Chỉ số KPI chính' : 'Key Performance Indicators', isVi ? 'Giá trị' : 'Value'], true);
    const kpiRows: Array<[string, string | number, 'money' | 'number' | 'text']> = [
      [isVi ? 'Nhân sự đang làm việc' : 'Active headcount', dashboard.kpis.activeHeadcount, 'number'],
      [isVi ? 'Tuyển mới trong tháng' : 'New hires in month', dashboard.kpis.newHiresCount, 'number'],
      [isVi ? 'Nghỉ việc trong tháng' : 'Leavers in month', dashboard.kpis.leaversCount, 'number'],
      [isVi ? 'Tỷ lệ nghỉ việc tháng (%)' : 'Monthly turnover rate (%)', dashboard.kpis.turnoverRatePct, 'number'],
      [isVi ? 'Kỳ lương gần nhất' : 'Latest payroll month', dashboard.kpis.latestPayrollMonth ?? '-', 'text'],
      [isVi ? 'Tổng thu nhập (Gross)' : 'Payroll gross total', dashboard.kpis.payrollGrossTotal, 'money'],
      [isVi ? 'Thực lĩnh (Net)' : 'Payroll net total', dashboard.kpis.payrollNetTotal, 'money'],
      [isVi ? 'Tổng chi phí doanh nghiệp' : 'Total employer cost', dashboard.kpis.payrollEmployerCostTotal, 'money'],
      [isVi ? 'Số ngày phép năm còn lại' : 'Remaining annual leave days', dashboard.kpis.remainingLeaveDaysTotal, 'number'],
      [isVi ? 'Ước tính nghĩa vụ phép năm (VND)' : 'Estimated leave liability (VND)', dashboard.kpis.leaveLiabilityAmount, 'money'],
    ];
    for (const [label, val, kind] of kpiRows) {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), label);
      if (kind === 'money') setMoneyCell(row.getCell(2), String(val));
      else if (kind === 'number') setNumberCell(row.getCell(2), val);
      else setSafeText(row.getCell(2), String(val));
      row.commit();
    }

    addTextRow(wsSummary, []);
    addTextRow(
      wsSummary,
      isVi
        ? ['Phòng ban', 'Mã', 'Nhân sự', 'Gross kỳ gần nhất', 'Chi phí DN kỳ gần nhất', 'Tổng chi phí DN kỳ', 'Giờ OT kỳ', 'Nghỉ việc kỳ']
        : ['Department', 'Code', 'Active', 'Latest Gross', 'Latest Employer Cost', 'Window Employer Cost', 'Window OT Hours', 'Window Leavers'],
      true,
    );
    for (const dept of dashboard.departments) {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), dept.departmentName);
      setSafeText(row.getCell(2), dept.departmentCode ?? '-');
      setNumberCell(row.getCell(3), dept.activeHeadcount);
      setMoneyCell(row.getCell(4), dept.latestGross);
      setMoneyCell(row.getCell(5), dept.latestEmployerCost);
      setMoneyCell(row.getCell(6), dept.windowEmployerCost);
      setNumberCell(row.getCell(7), dept.windowOvertimeHours);
      setNumberCell(row.getCell(8), dept.windowLeavers);
      row.commit();
    }
    wsSummary.commit();

    // Sheet 2: Department Payroll Trend
    const wsPayroll = workbook.addWorksheet(isVi ? 'Quy luong phong ban' : 'Department Payroll');
    addTextRow(
      wsPayroll,
      isVi
        ? ['Tháng', 'Phòng ban', 'Mã', 'Số người tính lương', 'Tổng thu nhập', 'Thực lĩnh', 'Chi phí doanh nghiệp', 'Trạng thái bảng lương']
        : ['Month', 'Department', 'Code', 'Paid Headcount', 'Gross', 'Net', 'Employer Cost', 'Run Status'],
      true,
    );
    for (const p of dashboard.trends.payrollByDepartment) {
      const row = wsPayroll.addRow([]);
      setSafeText(row.getCell(1), p.month);
      setSafeText(row.getCell(2), p.departmentName);
      setSafeText(row.getCell(3), p.departmentCode ?? '-');
      setNumberCell(row.getCell(4), p.headcount);
      setMoneyCell(row.getCell(5), p.gross);
      setMoneyCell(row.getCell(6), p.net);
      setMoneyCell(row.getCell(7), p.employerCost);
      setSafeText(row.getCell(8), p.runStatus ?? '-');
      row.commit();
    }
    wsPayroll.commit();

    // Sheet 3: Department Overtime & Headcount/Turnover Trend
    const wsOps = workbook.addWorksheet(isVi ? 'OT & Bien dong' : 'Overtime & Headcount');
    addTextRow(
      wsOps,
      isVi
        ? ['Tháng', 'Phòng ban', 'Mã', 'Nhân sự cuối tháng', 'Tuyển mới', 'Nghỉ việc', 'Tỷ lệ nghỉ (%)', 'Giờ OT đã duyệt', 'Số đơn OT']
        : ['Month', 'Department', 'Code', 'Active Headcount', 'New Hires', 'Leavers', 'Turnover (%)', 'Approved OT Hours', 'OT Requests'],
      true,
    );
    const otMap = new Map(
      dashboard.trends.overtimeByDepartment.map((o) => [`${o.month}:${o.departmentId ?? UNASSIGNED_DEPT_KEY}`, o]),
    );
    for (const h of dashboard.trends.headcountByDepartment) {
      const ot = otMap.get(`${h.month}:${h.departmentId ?? UNASSIGNED_DEPT_KEY}`);
      const row = wsOps.addRow([]);
      setSafeText(row.getCell(1), h.month);
      setSafeText(row.getCell(2), h.departmentName);
      setSafeText(row.getCell(3), h.departmentCode ?? '-');
      setNumberCell(row.getCell(4), h.activeHeadcount);
      setNumberCell(row.getCell(5), h.newHires);
      setNumberCell(row.getCell(6), h.leavers);
      setNumberCell(row.getCell(7), h.turnoverRatePct);
      setNumberCell(row.getCell(8), ot?.overtimeHours ?? '0');
      setNumberCell(row.getCell(9), ot?.requestCount ?? 0);
      row.commit();
    }
    wsOps.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

/** Reads an exported executive dashboard .xlsx workbook and summarizes sheet names, formula count, and string cells. */
export async function inspectExecutiveDashboardWorkbook(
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
// PDF Summary Export (reuses Be Vietnam Pro fonts & pure PDF 1.7 writer from ./contract-pdf.ts + ./pdf/)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

const PDF_MARGIN = 44;
const PDF_WIDTH = A4_WIDTH - PDF_MARGIN * 2;
const PDF_TOP = A4_HEIGHT - PDF_MARGIN;
const PDF_BOTTOM = PDF_MARGIN + 28;
const PDF_INK: Rgb = [0.09, 0.1, 0.14];
const PDF_MUTED: Rgb = [0.38, 0.41, 0.47];
const PDF_RULE: Rgb = [0.76, 0.78, 0.83];
const PDF_PANEL: Rgb = [0.97, 0.98, 0.99];

class ExecutivePdfWriter {
  private readonly doc: PdfDocument;
  private readonly fonts: FontSet;
  private page;
  private y = PDF_TOP;

  constructor(fonts: FontSet, title: string, author: string) {
    this.fonts = fonts;
    this.doc = new PdfDocument(fonts, {
      title: sanitizeNoEmDash(title),
      author: sanitizeNoEmDash(author),
      subject: sanitizeNoEmDash(title),
    });
    this.page = this.doc.addPage();
  }

  ensureSpace(height: number): void {
    if (this.y - height >= PDF_BOTTOM) return;
    this.page = this.doc.addPage();
    this.y = PDF_TOP;
  }

  heading(text: string, size = 13): void {
    const clean = sanitizeNoEmDash(text);
    for (const line of wrapLines(this.fonts, clean, 'bold', size, PDF_WIDTH)) {
      this.ensureSpace(size + 6);
      this.page.text(PDF_MARGIN, this.y - size, line, { weight: 'bold', size, color: PDF_INK });
      this.y -= size + 5;
    }
  }

  subheading(text: string): void {
    const clean = sanitizeNoEmDash(text);
    this.y -= 6;
    this.ensureSpace(18);
    this.page.text(PDF_MARGIN, this.y - 10.5, clean, { weight: 'bold', size: 10.5, color: PDF_INK });
    this.y -= 15;
    this.page.line(PDF_MARGIN, this.y, A4_WIDTH - PDF_MARGIN, this.y, { width: 0.6, color: PDF_RULE });
    this.y -= 8;
  }

  textLine(text: string, muted = false, size = 9.5): void {
    const clean = sanitizeNoEmDash(text);
    for (const line of wrapLines(this.fonts, clean, 'regular', size, PDF_WIDTH)) {
      this.ensureSpace(13.5);
      this.page.text(PDF_MARGIN, this.y - size, line, {
        weight: 'regular',
        size,
        color: muted ? PDF_MUTED : PDF_INK,
      });
      this.y -= 13.5;
    }
  }

  kpiBox(pairs: ReadonlyArray<readonly [string, string]>): void {
    const boxHeight = pairs.length * 16 + 12;
    this.ensureSpace(boxHeight + 6);
    const boxY = this.y - boxHeight;
    this.page.rect(PDF_MARGIN, boxY, PDF_WIDTH, boxHeight, { fill: PDF_PANEL, stroke: PDF_RULE, lineWidth: 0.6 });
    let cursorY = this.y - 16;
    for (const [label, value] of pairs) {
      const cleanLabel = sanitizeNoEmDash(label);
      const cleanVal = sanitizeNoEmDash(value);
      this.page.text(PDF_MARGIN + 10, cursorY, cleanLabel, { weight: 'regular', size: 9.5, color: PDF_MUTED });
      const valWidth = this.fonts.measure(cleanVal, 'bold', 9.5);
      this.page.text(PDF_MARGIN + PDF_WIDTH - 10 - valWidth, cursorY, cleanVal, { weight: 'bold', size: 9.5, color: PDF_INK });
      cursorY -= 16;
    }
    this.y = boxY - 8;
  }

  tableRow(cells: ReadonlyArray<{ text: string; width: number; align?: 'left' | 'right'; bold?: boolean }>): void {
    this.ensureSpace(15);
    let x = PDF_MARGIN;
    for (const cell of cells) {
      const weight = cell.bold ? 'bold' : 'regular';
      let clean = sanitizeNoEmDash(cell.text);
      while (clean.length > 3 && this.fonts.measure(clean, weight, 8.5) > cell.width - 6) {
        clean = `${clean.slice(0, -4)}...`;
      }
      const drawX =
        cell.align === 'right' ? x + cell.width - 4 - this.fonts.measure(clean, weight, 8.5) : x + 2;
      this.page.text(drawX, this.y - 8.5, clean, { weight, size: 8.5, color: PDF_INK });
      x += cell.width;
    }
    this.y -= 14;
  }

  toBytes(): Uint8Array {
    return this.doc.toBytes();
  }
}

/** Renders a clean deterministic A4 summary PDF for the HR Executive Dashboard. */
export function renderExecutiveDashboardPdf(
  dashboard: HrExecutiveDashboardResult,
  lang: 'vi' | 'en' = 'vi',
  brand = 'Ludy',
): Uint8Array {
  const fonts = contractFonts();
  const isVi = lang === 'vi';
  const title = isVi
    ? `Báo cáo điều hành nhân sự & quỹ lương (${dashboard.asOfMonth})`
    : `HR & Payroll Executive Summary (${dashboard.asOfMonth})`;
  const writer = new ExecutivePdfWriter(fonts, title, brand);

  writer.heading(isVi ? 'BÁO CÁO ĐIỀU HÀNH NHÂN SỰ & QUỸ LƯƠNG' : 'HR & PAYROLL EXECUTIVE SUMMARY', 13);
  writer.textLine(
    isVi
      ? `Pháp nhân: ${dashboard.legalEntityName} | Kỳ báo cáo: ${dashboard.asOfMonth} | Xu hướng: ${dashboard.windowMonths} tháng`
      : `Legal entity: ${dashboard.legalEntityName} | As-of month: ${dashboard.asOfMonth} | Window: ${dashboard.windowMonths} months`,
    true,
  );
  writer.textLine('', false, 6);

  writer.subheading(isVi ? '1. Chỉ số KPI tổng hợp' : '1. Key Performance Indicators');
  const k = dashboard.kpis;
  writer.kpiBox([
    [isVi ? 'Nhân sự đang làm việc' : 'Active headcount', `${k.activeHeadcount}`],
    [
      isVi ? 'Tỷ lệ nghỉ việc tháng' : 'Monthly turnover rate',
      `${isVi ? k.turnoverRatePct.replace('.', ',') : k.turnoverRatePct}% (${k.leaversCount} / ${k.startHeadcount}-${k.activeHeadcount})`,
    ],
    [
      isVi ? `Tổng thu nhập (${k.latestPayrollMonth ?? '-'})` : `Payroll gross (${k.latestPayrollMonth ?? '-'})`,
      `${vnMoney(k.payrollGrossTotal)} VND`,
    ],
    [
      isVi ? `Thực lĩnh (${k.latestPayrollMonth ?? '-'})` : `Payroll net (${k.latestPayrollMonth ?? '-'})`,
      `${vnMoney(k.payrollNetTotal)} VND`,
    ],
    [
      isVi ? `Tổng chi phí doanh nghiệp (${k.latestPayrollMonth ?? '-'})` : `Employer cost (${k.latestPayrollMonth ?? '-'})`,
      `${vnMoney(k.payrollEmployerCostTotal)} VND`,
    ],
    [
      isVi ? 'Nghĩa vụ phép năm còn lại' : 'Remaining annual leave liability',
      `${vnNumber(k.remainingLeaveDaysTotal)} ${isVi ? 'ngày' : 'days'} (${vnMoney(k.leaveLiabilityAmount)} VND)`,
    ],
  ]);

  writer.subheading(
    isVi ? `2. Tổng hợp theo phòng ban (${dashboard.windowMonths} tháng)` : `2. Department Summary (${dashboard.windowMonths} months)`,
  );
  writer.tableRow([
    { text: isVi ? 'Phòng ban' : 'Department', width: 155, bold: true },
    { text: isVi ? 'Nhân sự' : 'Active', width: 55, align: 'right', bold: true },
    { text: isVi ? 'Gross gần nhất' : 'Latest Gross', width: 100, align: 'right', bold: true },
    { text: isVi ? 'Chi phí DN (kỳ)' : 'Employer (Win)', width: 105, align: 'right', bold: true },
    { text: isVi ? 'OT (giờ)' : 'OT (h)', width: 52, align: 'right', bold: true },
    { text: isVi ? 'Nghỉ' : 'Left', width: 40, align: 'right', bold: true },
  ]);
  for (const d of dashboard.departments) {
    writer.tableRow([
      { text: d.departmentName, width: 155 },
      { text: String(d.activeHeadcount), width: 55, align: 'right' },
      { text: vnMoney(d.latestGross), width: 100, align: 'right' },
      { text: vnMoney(d.windowEmployerCost), width: 105, align: 'right' },
      { text: vnNumber(d.windowOvertimeHours), width: 52, align: 'right' },
      { text: String(d.windowLeavers), width: 40, align: 'right' },
    ]);
  }

  writer.subheading(
    isVi ? `3. Xu hướng hàng tháng (${dashboard.windowMonths} tháng)` : `3. Monthly Trend (${dashboard.windowMonths} months)`,
  );
  writer.tableRow([
    { text: isVi ? 'Tháng' : 'Month', width: 70, bold: true },
    { text: isVi ? 'Nhân sự' : 'Active', width: 65, align: 'right', bold: true },
    { text: isVi ? 'Nghỉ (%)' : 'Turn %', width: 65, align: 'right', bold: true },
    { text: isVi ? 'Tổng thu nhập' : 'Gross', width: 110, align: 'right', bold: true },
    { text: isVi ? 'Chi phí DN' : 'Employer Cost', width: 115, align: 'right', bold: true },
    { text: isVi ? 'OT (giờ)' : 'OT (h)', width: 82, align: 'right', bold: true },
  ]);
  for (const m of dashboard.monthlyTotals) {
    writer.tableRow([
      { text: m.month, width: 70 },
      { text: String(m.activeHeadcount), width: 65, align: 'right' },
      { text: `${isVi ? m.turnoverRatePct.replace('.', ',') : m.turnoverRatePct}%`, width: 65, align: 'right' },
      { text: vnMoney(m.payrollGross), width: 110, align: 'right' },
      { text: vnMoney(m.payrollEmployerCost), width: 115, align: 'right' },
      { text: vnNumber(m.overtimeHours), width: 82, align: 'right' },
    ]);
  }

  writer.textLine('', false, 6);
  writer.textLine(
    isVi
      ? 'Ghi chú: Báo cáo chỉ tổng hợp số liệu cấp phòng ban, không chứa thông tin cá nhân chi tiết.'
      : 'Note: Department-level aggregate report only; zero individual employee PII included.',
    true,
    8.5,
  );

  return writer.toBytes();
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Queries & Audit Commands
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const executiveDashboardQuery = defineQuery({
  name: 'hr.executive.dashboard',
  input: zHrExecutiveDashboardAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.executive_dashboard' }),
  handler: async (ctx, input: HrExecutiveDashboardAsk): Promise<HrExecutiveDashboardResult> => {
    const { dashboard } = await computeExecutiveDashboard(ctx, input, { includeForbiddenTerms: false });
    return dashboard;
  },
});

export const executiveExportQuery = defineQuery({
  name: 'hr.executive.export',
  input: zHrExecutiveExportAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: (input: { format: string }) => ({ scope: 'hr.executive_dashboard', format: input.format }),
  handler: async (ctx, input: HrExecutiveExportAsk): Promise<HrExecutiveExportResult> => {
    const parsed = zHrExecutiveExportAsk.parse(input);
    const { dashboard } = await computeExecutiveDashboard(
      ctx,
      { legalEntityId: parsed.legalEntityId, months: parsed.months, asOfMonth: parsed.asOfMonth },
      { includeForbiddenTerms: false, lang: parsed.lang },
    );
    const bytes =
      parsed.format === 'xlsx'
        ? await buildExecutiveDashboardWorkbook(dashboard, parsed.lang)
        : renderExecutiveDashboardPdf(dashboard, parsed.lang);
    const contentType =
      parsed.format === 'xlsx'
        ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : 'application/pdf';
    const filename = `hr-executive-${dashboard.asOfMonth}-${dashboard.windowMonths}m.${parsed.format}`;
    return {
      legalEntityId: dashboard.legalEntityId,
      asOfMonth: dashboard.asOfMonth,
      windowMonths: dashboard.windowMonths,
      format: parsed.format,
      filename,
      contentType,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      dataBase64: Buffer.from(bytes).toString('base64'),
    };
  },
});

export const executiveDigestReadQuery = defineQuery({
  name: 'hr.executive.digest.read',
  input: zHrExecutiveDigestAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.executive_digest' }),
  handler: async (ctx, input: HrExecutiveDigestAsk): Promise<HrExecutiveDigestSource> => {
    const parsed = zHrExecutiveDigestAsk.parse(input);
    const { dashboard, forbiddenTerms } = await computeExecutiveDashboard(
      ctx,
      { legalEntityId: parsed.legalEntityId, months: parsed.months, asOfMonth: parsed.asOfMonth },
      {
        includeForbiddenTerms: true,
        lang: parsed.lang,
      },
    );
    return {
      legalEntityId: dashboard.legalEntityId,
      asOfMonth: dashboard.asOfMonth,
      windowMonths: dashboard.windowMonths,
      lang: parsed.lang,
      kpis: dashboard.kpis,
      departments: dashboard.departments.map((d) => ({
        departmentKey: d.departmentId ?? UNASSIGNED_DEPT_KEY,
        departmentName: d.departmentName,
        activeHeadcount: d.activeHeadcount,
        latestGross: d.latestGross,
        latestEmployerCost: d.latestEmployerCost,
        windowGross: d.windowGross,
        windowEmployerCost: d.windowEmployerCost,
        windowOvertimeHours: d.windowOvertimeHours,
        windowLeavers: d.windowLeavers,
        windowNewHires: d.windowNewHires,
      })),
      monthlyTotals: dashboard.monthlyTotals,
      forbiddenTerms,
    };
  },
});

export const executiveDigestAuditCommand = defineCommand({
  name: 'hr.executive.digest.audit',
  input: zHrExecutiveDigestAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input: HrExecutiveDigestAudit) => ({ type: 'kernel.legal_entity', id: input.legalEntityId }),
  writes: [],
  handler: async (ctx, input: HrExecutiveDigestAudit): Promise<{ ok: true }> => {
    const parsed = zHrExecutiveDigestAudit.parse(input);
    await resolveScopedEntity(ctx, parsed.legalEntityId);
    ctx.audit({
      legalEntityId: parsed.legalEntityId,
      asOfMonth: parsed.asOfMonth,
      windowMonths: parsed.windowMonths,
      aiReason: parsed.aiReason,
    });
    return { ok: true };
  },
});

export const hrExecutiveQueries = [executiveDashboardQuery, executiveExportQuery, executiveDigestReadQuery];
export const hrExecutiveCommands = [executiveDigestAuditCommand];
