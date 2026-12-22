// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39A Slice 2 (#10360, docs/plan/payroll.md section 38):
// Actual multi-branch payroll cost allocation, cross-branch floater transfer ledger,
// draft materialization & approval freeze (`ludy_hr.payroll_branch_allocation`),
// owner/admin-only read query (`hr.payroll.branch_cost.get`), and formula-safe
// 3-sheet ExcelJS export (`hr.payroll.branch_cost.export_xlsx`).
//
// Strictly owner/admin only (MANAGERS + DB RLS): branch managers, department managers,
// members, and viewers are always refused with 403. Zero raw VND amounts enter `ctx.audit`.
// All monetary and hour calculations use `decimal.js` (`@ludy/l10n-vn`) with largest-remainder
// VND reconciliation guaranteeing 0 rounding drift against payroll run totals.
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import ExcelJS from 'exceljs';
import { sql } from 'kysely';
import {
  formatPayrollAmount,
  money,
  payrollCurrencyMinorUnits,
  toMoney,
  type DecimalValue,
} from '@ludy/l10n-vn';
import {
  vietnamToday,
  zHrBranchPayrollCostAsk,
  zHrBranchPayrollCostExportAsk,
  zHrBranchPayrollCostExportResult,
  zHrBranchPayrollCostResult,
  type HrAttendancePayDeterministicCheck,
  type HrBranchAllocationMethod,
  type HrBranchFloaterTransferRow,
  type HrBranchPayrollCostAsk,
  type HrBranchPayrollCostExportAsk,
  type HrBranchPayrollCostExportResult,
  type HrBranchPayrollCostResult,
  type HrBranchPayrollCostRow,
  type HrRunStatus,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { amountCell } from './declaration-xlsx.ts';
import { MANAGERS, userOf } from './employees.ts';
import { neutralizeFormulaText, resolveScopedEntity } from './executive-dashboard.ts';
import { BRANCH_ALLOCATION_WRITE_COLUMNS } from './manifest.ts';
import { monthEnd, monthStart } from './payroll-dates.ts';

export { BRANCH_ALLOCATION_WRITE_COLUMNS };

const UNASSIGNED_KEY = '__unassigned__';
const UNASSIGNED_NAME_VI = 'Trụ sở chính / Chưa gán chi nhánh';
const UNASSIGNED_NAME_EN = 'HQ / Unassigned';
const EXCEL_TEXT_FMT = '@';
const SPIKE_THRESHOLD_PCT = money('20');

export interface WeightedBucketInput {
  key: string;
  weight: DecimalValue;
}

// `ludy_hr.payroll_branch_allocation` stores monetary columns as `numeric(16, 2)` (Stage 39A schema);
// cap branch storage minor units at 2 so 0-dp (VND/JPY) and 2-dp (USD/EUR/GBP) keep exact precision
// and 3-dp currencies (KWD/BHD) reconcile cleanly against stored scale-2 snapshots without false drift.
function branchStorageMinorUnits(currency: string): number {
  return Math.min(2, payrollCurrencyMinorUnits(currency));
}

function formatBranchMoney(value: DecimalValue, minorUnits: number): string {
  return minorUnits > 0 ? formatPayrollAmount(value, minorUnits) : toMoney(value);
}

/**
 * Largest-remainder allocation in currency minor units (`10^minorUnits`) using `decimal.js`.
 * Guarantees `SUM(result.values()) === money(totalVnd).toDecimalPlaces(minorUnits)` with exact 0 drift
 * and deterministic tie-breaking by ascending bucket key.
 */
export function allocateVndByWeights(
  totalVnd: string,
  weights: readonly WeightedBucketInput[],
  minorUnits = 0,
): Map<string, string> {
  const out = new Map<string, string>();
  const positive = weights.filter((w) => w.weight.gt(0));
  for (const w of weights) {
    out.set(w.key, '0');
  }
  const scale = money('10').pow(minorUnits);
  const total = money(totalVnd || '0').toDecimalPlaces(minorUnits);
  if (total.isZero() || positive.length === 0) {
    return out;
  }
  if (positive.length === 1) {
    out.set(positive[0]!.key, formatBranchMoney(total, minorUnits));
    return out;
  }

  let weightSum = money('0');
  for (const w of positive) {
    weightSum = weightSum.plus(w.weight);
  }
  if (weightSum.lte(0)) {
    return out;
  }

  const negative = total.isNegative();
  const absScaledTotal = total.abs().times(scale).toDecimalPlaces(0);
  let floorSum = money('0');
  const shares = positive.map((w) => {
    const exact = absScaledTotal.times(w.weight).div(weightSum);
    const floored = exact.floor();
    floorSum = floorSum.plus(floored);
    return {
      key: w.key,
      floored,
      remainder: exact.minus(floored),
    };
  });

  const leftover = absScaledTotal.minus(floorSum).toNumber();
  const sorted = [...shares].sort((a, b) => {
    if (!a.remainder.equals(b.remainder)) {
      return b.remainder.comparedTo(a.remainder);
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  const bonusKeys = new Set<string>();
  for (let i = 0; i < leftover && i < sorted.length; i += 1) {
    bonusKeys.add(sorted[i]!.key);
  }

  for (const share of shares) {
    const scaledVal = bonusKeys.has(share.key) ? share.floored.plus(1) : share.floored;
    const unscaled = scaledVal.div(scale);
    out.set(share.key, formatBranchMoney(negative ? unscaled.neg() : unscaled, minorUnits));
  }
  return out;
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
  if (raw === null || raw === undefined) return money('0');
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return money('0');
    try {
      return money(String(raw));
    } catch {
      return money('0');
    }
  }
  if (typeof raw === 'string') {
    if (raw.trim() === '') return money('0');
    try {
      return money(raw);
    } catch {
      return money('0');
    }
  }
  return money('0');
}

function nonNegVnd(value: DecimalValue, minorUnits = 0): DecimalValue {
  const rounded = value.toDecimalPlaces(minorUnits);
  return rounded.isNegative() ? money('0') : rounded;
}

function fixedHours(value: DecimalValue): string {
  return value.toDecimalPlaces(2).toFixed(2);
}

function priorMonthOf(month: string): string {
  const year = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  if (m === 1) return `${String(year - 1).padStart(4, '0')}-12`;
  return `${String(year).padStart(4, '0')}-${String(m - 1).padStart(2, '0')}`;
}

export interface BranchCostLineInput {
  employeeId: string;
  homeLocationId: string | null;
  grossVnd: string;
  employerBhxhVnd: string;
  employerBhytVnd: string;
  employerBhtnVnd: string;
  employerUnionVnd: string;
  overtimeVnd: string;
  attendanceBonusVnd: string;
  perDayAllowanceVnd: string;
  netVnd: string;
  employerCostVnd: string;
  /** Positive worked/scheduled hours per work_location_id for this employee in the month. */
  hoursByLocation: ReadonlyMap<string, DecimalValue>;
}

export interface ComputedBranchBucket {
  workLocationId: string | null;
  employeeCount: number;
  grossVnd: string;
  employerBhxhVnd: string;
  employerBhytVnd: string;
  employerBhtnVnd: string;
  employerUnionVnd: string;
  overtimeVnd: string;
  attendanceBonusVnd: string;
  perDayAllowanceVnd: string;
  netVnd: string;
  employerCostVnd: string;
  floaterHoursLent: string;
  floaterHoursBorrowed: string;
  floaterCostLentVnd: string;
  floaterCostBorrowedVnd: string;
  allocationMethod: HrBranchAllocationMethod;
}

export interface ComputedFloaterTransfer {
  fromWorkLocationId: string | null;
  toWorkLocationId: string | null;
  floaterEmployeeCount: number;
  hours: string;
  costVnd: string;
}

export interface PureBranchAllocationResult {
  buckets: ComputedBranchBucket[];
  floaterTransfers: ComputedFloaterTransfer[];
  runGrossVnd: string;
  runNetVnd: string;
  runEmployerCostVnd: string;
  reconciliationDriftVnd: string;
}

interface BucketAcc {
  workLocationId: string | null;
  employees: Set<string>;
  gross: DecimalValue;
  bhxh: DecimalValue;
  bhyt: DecimalValue;
  bhtn: DecimalValue;
  union: DecimalValue;
  overtime: DecimalValue;
  attendanceBonus: DecimalValue;
  perDayAllowance: DecimalValue;
  net: DecimalValue;
  employerCost: DecimalValue;
  floaterHoursLent: DecimalValue;
  floaterHoursBorrowed: DecimalValue;
  floaterCostLent: DecimalValue;
  floaterCostBorrowed: DecimalValue;
  usedHoursWeighted: boolean;
}

function getOrCreateBucket(map: Map<string, BucketAcc>, key: string): BucketAcc {
  const existing = map.get(key);
  if (existing) return existing;
  const created: BucketAcc = {
    workLocationId: key === UNASSIGNED_KEY ? null : key,
    employees: new Set<string>(),
    gross: money('0'),
    bhxh: money('0'),
    bhyt: money('0'),
    bhtn: money('0'),
    union: money('0'),
    overtime: money('0'),
    attendanceBonus: money('0'),
    perDayAllowance: money('0'),
    net: money('0'),
    employerCost: money('0'),
    floaterHoursLent: money('0'),
    floaterHoursBorrowed: money('0'),
    floaterCostLent: money('0'),
    floaterCostBorrowed: money('0'),
    usedHoursWeighted: false,
  };
  map.set(key, created);
  return created;
}

/**
 * Pure multi-branch payroll cost & cross-branch floater allocator.
 * Guarantees:
 * - Exact 0 VND drift between SUM(buckets) and run totals across all columns.
 * - Exact symmetry: SUM(floaterCostLentVnd) === SUM(floaterCostBorrowedVnd) and
 *   SUM(floaterHoursLent) === SUM(floaterHoursBorrowed).
 */
export function computeBranchAllocationPure(
  lines: readonly BranchCostLineInput[],
  minorUnits = 0,
): PureBranchAllocationResult {
  const buckets = new Map<string, BucketAcc>();
  const transfers = new Map<
    string,
    {
      fromKey: string;
      toKey: string;
      employees: Set<string>;
      hours: DecimalValue;
      cost: DecimalValue;
    }
  >();

  let runGross = money('0');
  let runNet = money('0');
  let runEmployerCost = money('0');
  let rawRunEmployerCost = money('0');

  for (const line of lines) {
    const rawEmployerCost = money(line.employerCostVnd);
    if (!rawEmployerCost.isNegative()) {
      rawRunEmployerCost = rawRunEmployerCost.plus(rawEmployerCost);
    }
    const lineGross = nonNegVnd(money(line.grossVnd), minorUnits);
    const lineBhxh = nonNegVnd(money(line.employerBhxhVnd), minorUnits);
    const lineBhyt = nonNegVnd(money(line.employerBhytVnd), minorUnits);
    const lineBhtn = nonNegVnd(money(line.employerBhtnVnd), minorUnits);
    const lineUnion = nonNegVnd(money(line.employerUnionVnd), minorUnits);
    const lineOvertime = nonNegVnd(money(line.overtimeVnd), minorUnits);
    const lineAttendanceBonus = nonNegVnd(money(line.attendanceBonusVnd), minorUnits);
    const linePerDayAllowance = nonNegVnd(money(line.perDayAllowanceVnd), minorUnits);
    const lineNet = nonNegVnd(money(line.netVnd), minorUnits);
    const lineEmployerCost = nonNegVnd(money(line.employerCostVnd), minorUnits);

    runGross = runGross.plus(lineGross);
    runNet = runNet.plus(lineNet);
    runEmployerCost = runEmployerCost.plus(lineEmployerCost);

    const homeKey = line.homeLocationId ?? UNASSIGNED_KEY;
    const positiveHours: WeightedBucketInput[] = [];
    for (const [locId, hrs] of line.hoursByLocation.entries()) {
      if (hrs.gt(0)) {
        positiveHours.push({ key: locId, weight: hrs });
      }
    }
    positiveHours.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const usedHoursWeighted = positiveHours.length > 0;
    const weights: WeightedBucketInput[] = usedHoursWeighted
      ? positiveHours
      : [{ key: homeKey, weight: money('1') }];

    const allocGross = allocateVndByWeights(formatBranchMoney(lineGross, minorUnits), weights, minorUnits);
    const allocBhxh = allocateVndByWeights(formatBranchMoney(lineBhxh, minorUnits), weights, minorUnits);
    const allocBhyt = allocateVndByWeights(formatBranchMoney(lineBhyt, minorUnits), weights, minorUnits);
    const allocBhtn = allocateVndByWeights(formatBranchMoney(lineBhtn, minorUnits), weights, minorUnits);
    const allocUnion = allocateVndByWeights(formatBranchMoney(lineUnion, minorUnits), weights, minorUnits);
    const allocOvertime = allocateVndByWeights(formatBranchMoney(lineOvertime, minorUnits), weights, minorUnits);
    const allocAttendanceBonus = allocateVndByWeights(formatBranchMoney(lineAttendanceBonus, minorUnits), weights, minorUnits);
    const allocPerDayAllowance = allocateVndByWeights(formatBranchMoney(linePerDayAllowance, minorUnits), weights, minorUnits);
    const allocNet = allocateVndByWeights(formatBranchMoney(lineNet, minorUnits), weights, minorUnits);
    // Allocate employerCost directly via largest-remainder so SUM(bucket.employerCost) === runEmployerCost
    // unconditionally with exact 0 minor-unit drift (even when employer_cost differs from gross + ins + union).
    const allocEmployerCost = allocateVndByWeights(formatBranchMoney(lineEmployerCost, minorUnits), weights, minorUnits);

    for (const w of weights) {
      const b = getOrCreateBucket(buckets, w.key);
      b.employees.add(line.employeeId);
      if (usedHoursWeighted) b.usedHoursWeighted = true;

      const bGross = money(allocGross.get(w.key) ?? '0');
      const bBhxh = money(allocBhxh.get(w.key) ?? '0');
      const bBhyt = money(allocBhyt.get(w.key) ?? '0');
      const bBhtn = money(allocBhtn.get(w.key) ?? '0');
      const bUnion = money(allocUnion.get(w.key) ?? '0');
      const bOt = money(allocOvertime.get(w.key) ?? '0');
      const bBonus = money(allocAttendanceBonus.get(w.key) ?? '0');
      const bPerDay = money(allocPerDayAllowance.get(w.key) ?? '0');
      const bNet = money(allocNet.get(w.key) ?? '0');
      const bEmployerCost = money(allocEmployerCost.get(w.key) ?? '0');

      b.gross = b.gross.plus(bGross);
      b.bhxh = b.bhxh.plus(bBhxh);
      b.bhyt = b.bhyt.plus(bBhyt);
      b.bhtn = b.bhtn.plus(bBhtn);
      b.union = b.union.plus(bUnion);
      b.overtime = b.overtime.plus(bOt);
      b.attendanceBonus = b.attendanceBonus.plus(bBonus);
      b.perDayAllowance = b.perDayAllowance.plus(bPerDay);
      b.net = b.net.plus(bNet);
      b.employerCost = b.employerCost.plus(bEmployerCost);

      // Cross-branch floater tracking: employee worked at a branch other than their assigned home branch.
      // Employees with no assigned home branch (UNASSIGNED_KEY) do not generate synthetic floater transfers.
      if (usedHoursWeighted && homeKey !== UNASSIGNED_KEY && w.key !== homeKey && w.key !== UNASSIGNED_KEY) {
        const hrsRounded = w.weight.toDecimalPlaces(2);
        const homeBucket = getOrCreateBucket(buckets, homeKey);
        b.floaterHoursBorrowed = b.floaterHoursBorrowed.plus(hrsRounded);
        b.floaterCostBorrowed = b.floaterCostBorrowed.plus(bEmployerCost);
        homeBucket.floaterHoursLent = homeBucket.floaterHoursLent.plus(hrsRounded);
        homeBucket.floaterCostLent = homeBucket.floaterCostLent.plus(bEmployerCost);

        const pairKey = `${homeKey}->${w.key}`;
        const existingPair = transfers.get(pairKey) ?? {
          fromKey: homeKey,
          toKey: w.key,
          employees: new Set<string>(),
          hours: money('0'),
          cost: money('0'),
        };
        existingPair.employees.add(line.employeeId);
        existingPair.hours = existingPair.hours.plus(hrsRounded);
        existingPair.cost = existingPair.cost.plus(bEmployerCost);
        transfers.set(pairKey, existingPair);
      }
    }
  }

  let allocatedEmployerCost = money('0');
  const outBuckets: ComputedBranchBucket[] = [...buckets.entries()]
    .sort(([a], [b]) => {
      if (a === UNASSIGNED_KEY && b !== UNASSIGNED_KEY) return 1;
      if (b === UNASSIGNED_KEY && a !== UNASSIGNED_KEY) return -1;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(([, b]) => {
      allocatedEmployerCost = allocatedEmployerCost.plus(b.employerCost);
      return {
        workLocationId: b.workLocationId,
        employeeCount: b.employees.size,
        grossVnd: formatBranchMoney(b.gross, minorUnits),
        employerBhxhVnd: formatBranchMoney(b.bhxh, minorUnits),
        employerBhytVnd: formatBranchMoney(b.bhyt, minorUnits),
        employerBhtnVnd: formatBranchMoney(b.bhtn, minorUnits),
        employerUnionVnd: formatBranchMoney(b.union, minorUnits),
        overtimeVnd: formatBranchMoney(b.overtime, minorUnits),
        attendanceBonusVnd: formatBranchMoney(b.attendanceBonus, minorUnits),
        perDayAllowanceVnd: formatBranchMoney(b.perDayAllowance, minorUnits),
        netVnd: formatBranchMoney(b.net, minorUnits),
        employerCostVnd: formatBranchMoney(b.employerCost, minorUnits),
        floaterHoursLent: fixedHours(b.floaterHoursLent),
        floaterHoursBorrowed: fixedHours(b.floaterHoursBorrowed),
        floaterCostLentVnd: formatBranchMoney(b.floaterCostLent, minorUnits),
        floaterCostBorrowedVnd: formatBranchMoney(b.floaterCostBorrowed, minorUnits),
        allocationMethod: b.usedHoursWeighted ? 'hours_weighted' : 'home_location',
      };
    });

  const outTransfers: ComputedFloaterTransfer[] = [...transfers.values()]
    .sort((a, b) => {
      if (a.fromKey !== b.fromKey) return a.fromKey < b.fromKey ? -1 : 1;
      return a.toKey < b.toKey ? -1 : a.toKey > b.toKey ? 1 : 0;
    })
    .map((t) => ({
      fromWorkLocationId: t.fromKey === UNASSIGNED_KEY ? null : t.fromKey,
      toWorkLocationId: t.toKey === UNASSIGNED_KEY ? null : t.toKey,
      floaterEmployeeCount: t.employees.size,
      hours: fixedHours(t.hours),
      costVnd: formatBranchMoney(t.cost, minorUnits),
    }));

  const drift = allocatedEmployerCost.minus(rawRunEmployerCost).toDecimalPlaces(minorUnits);
  return {
    buckets: outBuckets,
    floaterTransfers: outTransfers,
    runGrossVnd: formatBranchMoney(runGross, minorUnits),
    runNetVnd: formatBranchMoney(runNet, minorUnits),
    runEmployerCostVnd: formatBranchMoney(runEmployerCost, minorUnits),
    reconciliationDriftVnd: formatBranchMoney(drift, minorUnits),
  };
}

function extractLineComponents(
  line: {
    employee_id: string;
    gross: string | null;
    employer_insurance: string | null;
    union_fee: string | null;
    net: string | null;
    employer_cost: string | null;
    breakdown: unknown;
    inputs: unknown;
  },
  minorUnits = 0,
): Omit<BranchCostLineInput, 'homeLocationId' | 'hoursByLocation'> {
  const gross = nonNegVnd(safeMoney(line.gross), minorUnits);
  const employerInsTotal = nonNegVnd(safeMoney(line.employer_insurance), minorUnits);
  const unionFee = nonNegVnd(safeMoney(line.union_fee), minorUnits);
  const net = nonNegVnd(safeMoney(line.net), minorUnits);
  const employerCost =
    line.employer_cost !== null
      ? nonNegVnd(safeMoney(line.employer_cost), minorUnits)
      : gross.plus(employerInsTotal).plus(unionFee);

  const breakdown = parseJsonObject(line.breakdown);
  const pay = parseJsonObject(breakdown?.pay);
  const insurance = parseJsonObject(breakdown?.insurance);
  const inputs = parseJsonObject(line.inputs);

  let bhxh = money('0');
  let bhyt = money('0');
  let bhtn = money('0');
  if (Array.isArray(insurance?.funds) && insurance.funds.length > 0) {
    for (const rawFund of insurance.funds) {
      const f = parseJsonObject(rawFund);
      const fund = typeof f?.fund === 'string' ? f.fund : '';
      const employerAmt = nonNegVnd(safeMoney(f?.employer), minorUnits);
      if (fund === 'retirement_death' || fund === 'sickness_maternity' || fund === 'work_accident') {
        bhxh = bhxh.plus(employerAmt);
      } else if (fund === 'health') {
        bhyt = bhyt.plus(employerAmt);
      } else if (fund === 'unemployment') {
        bhtn = bhtn.plus(employerAmt);
      }
    }
    // Reconcile any rounding difference in breakdown funds back to employer_insurance column.
    const fundDiff = employerInsTotal.minus(bhxh).minus(bhyt).minus(bhtn);
    if (!fundDiff.isZero()) {
      bhxh = nonNegVnd(bhxh.plus(fundDiff), minorUnits);
    }
  } else {
    bhxh = employerInsTotal;
  }

  let overtime = money('0');
  if (Array.isArray(pay?.overtime)) {
    for (const rawOt of pay.overtime) {
      const otObj = parseJsonObject(rawOt);
      overtime = overtime.plus(nonNegVnd(safeMoney(otObj?.pay), minorUnits));
    }
  }
  const nightWork = parseJsonObject(pay?.nightWork);
  if (nightWork) {
    overtime = overtime.plus(nonNegVnd(safeMoney(nightWork.pay), minorUnits));
  }

  const attendanceBonus =
    pay?.attendanceBonus !== undefined && pay?.attendanceBonus !== null
      ? nonNegVnd(safeMoney(pay.attendanceBonus), minorUnits)
      : nonNegVnd(safeMoney(inputs?.attendanceBonus), minorUnits);

  let perDayAllowance = money('0');
  if (Array.isArray(inputs?.allowances)) {
    const paidByLabel = new Map<string, DecimalValue[]>();
    if (Array.isArray(pay?.allowances)) {
      for (const rawA of pay.allowances) {
        const obj = parseJsonObject(rawA);
        const label = typeof obj?.label === 'string' ? obj.label : '';
        const list = paidByLabel.get(label) ?? [];
        list.push(nonNegVnd(safeMoney(obj?.paid), minorUnits));
        paidByLabel.set(label, list);
      }
    }
    for (const rawIn of inputs.allowances) {
      const obj = parseJsonObject(rawIn);
      if (obj?.calcBasis === 'per_worked_day') {
        const label = typeof obj.label === 'string' ? obj.label : '';
        const queue = paidByLabel.get(label);
        const paid = queue && queue.length > 0 ? queue.shift()! : nonNegVnd(safeMoney(obj.amount), minorUnits);
        perDayAllowance = perDayAllowance.plus(paid);
      }
    }
  }

  return {
    employeeId: line.employee_id,
    grossVnd: formatBranchMoney(gross, minorUnits),
    employerBhxhVnd: formatBranchMoney(bhxh, minorUnits),
    employerBhytVnd: formatBranchMoney(bhyt, minorUnits),
    employerBhtnVnd: formatBranchMoney(bhtn, minorUnits),
    employerUnionVnd: formatBranchMoney(unionFee, minorUnits),
    overtimeVnd: formatBranchMoney(overtime, minorUnits),
    attendanceBonusVnd: formatBranchMoney(attendanceBonus, minorUnits),
    perDayAllowanceVnd: formatBranchMoney(perDayAllowance, minorUnits),
    netVnd: formatBranchMoney(net, minorUnits),
    employerCostVnd: formatBranchMoney(employerCost, minorUnits),
  };
}

async function computeLiveRunBranchAllocation(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  run: { id: string; legal_entity_id: string; month: string; currency?: string },
): Promise<{
  hasBranches: boolean;
  locationsById: Map<string, { id: string; code: string; name: string }>;
  allocation: PureBranchAllocationResult;
}> {
  const start = monthStart(run.month);
  const end = monthEnd(run.month);

  const [locationRows, payLines, runCurrencyRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.work_location')
      .select(['id', 'code', 'name', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', run.legal_entity_id)
      .orderBy('code', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([
        'employee_id',
        'status',
        'gross',
        'employer_insurance',
        'union_fee',
        'net',
        'employer_cost',
        'breakdown',
        'inputs',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', run.id)
      .where('kind', '=', 'pay')
      .where('status', '=', 'calculated')
      .orderBy('employee_id', 'asc')
      .execute(),
    run.currency !== undefined
      ? Promise.resolve({ currency: run.currency })
      : ctx.trx
          .selectFrom('ludy_hr.payroll_run')
          .select('currency')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', run.id)
          .executeTakeFirst(),
  ]);
  const runMinorUnits = branchStorageMinorUnits(runCurrencyRow?.currency ?? 'VND');

  const activeLocations = locationRows.filter((l) => l.archived_at === null);
  const locationsById = new Map(
    locationRows.map((l) => [l.id, { id: l.id, code: l.code, name: l.name }]),
  );

  if (activeLocations.length === 0) {
    return {
      hasBranches: false,
      locationsById,
      allocation: {
        buckets: [],
        floaterTransfers: [],
        runGrossVnd: '0',
        runNetVnd: '0',
        runEmployerCostVnd: '0',
        reconciliationDriftVnd: '0',
      },
    };
  }

  const empIds = [...new Set(payLines.map((l) => l.employee_id))];
  if (empIds.length === 0) {
    return {
      hasBranches: true,
      locationsById,
      allocation: {
        buckets: [],
        floaterTransfers: [],
        runGrossVnd: '0',
        runNetVnd: '0',
        runEmployerCostVnd: '0',
        reconciliationDriftVnd: '0',
      },
    };
  }

  const [empRows, attendanceRows, shiftRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'home_location_id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', run.legal_entity_id)
      .where('id', 'in', empIds)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.attendance_log')
      .select(['employee_id', 'work_location_id', 'worked_minutes', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', run.legal_entity_id)
      .where('employee_id', 'in', empIds)
      .where('work_date', '>=', start)
      .where('work_date', '<=', end)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.shift_assignment as sa')
      .innerJoin('ludy_hr.shift_template as st', (j) =>
        j.onRef('st.org_id', '=', 'sa.org_id').onRef('st.id', '=', 'sa.shift_template_id'),
      )
      .select([
        'sa.employee_id',
        'sa.work_location_id',
        'st.start_minute',
        'st.end_minute',
        'st.break_minutes',
        'st.crosses_midnight',
      ])
      .where('sa.org_id', '=', ctx.orgId)
      .where('sa.legal_entity_id', '=', run.legal_entity_id)
      .where('sa.employee_id', 'in', empIds)
      .where('sa.publish_status', '=', 'published')
      .where('sa.work_date', '>=', start)
      .where('sa.work_date', '<=', end)
      .execute(),
  ]);

  const homeByEmp = new Map<string, string | null>(
    empRows.map((e) => [e.id, e.home_location_id ?? null]),
  );

  // 1. Actual worked hours from attendance_log per (employee, work_location_id).
  // Logs without a work_location_id are credited to the employee's home branch (or UNASSIGNED_KEY)
  // rather than dropped, so mixed null-location and branch logs weight costs accurately.
  const actualHoursByEmp = new Map<string, Map<string, DecimalValue>>();
  for (const row of attendanceRows) {
    if (
      row.status === 'missing_checkout' ||
      row.worked_minutes === null ||
      row.worked_minutes <= 0
    ) {
      continue;
    }
    const locKey = row.work_location_id ?? homeByEmp.get(row.employee_id) ?? UNASSIGNED_KEY;
    const mins = Math.min(1440, row.worked_minutes);
    const hrs = money(String(mins)).div(60);
    let byLoc = actualHoursByEmp.get(row.employee_id);
    if (!byLoc) {
      byLoc = new Map<string, DecimalValue>();
      actualHoursByEmp.set(row.employee_id, byLoc);
    }
    byLoc.set(locKey, (byLoc.get(locKey) ?? money('0')).plus(hrs));
  }

  // 2. Fallback scheduled shift hours from published shift_assignment joined to shift_template.
  const shiftHoursByEmp = new Map<string, Map<string, DecimalValue>>();
  for (const row of shiftRows) {
    const locKey = row.work_location_id ?? homeByEmp.get(row.employee_id) ?? UNASSIGNED_KEY;
    const rawMins =
      row.end_minute - row.start_minute + (row.crosses_midnight ? 1440 : 0) - row.break_minutes;
    if (rawMins <= 0) continue;
    const hrs = money(String(rawMins)).div(60);
    let byLoc = shiftHoursByEmp.get(row.employee_id);
    if (!byLoc) {
      byLoc = new Map<string, DecimalValue>();
      shiftHoursByEmp.set(row.employee_id, byLoc);
    }
    byLoc.set(locKey, (byLoc.get(locKey) ?? money('0')).plus(hrs));
  }

  const lineInputs: BranchCostLineInput[] = payLines.map((line) => {
    const components = extractLineComponents(line, runMinorUnits);
    const actual = actualHoursByEmp.get(line.employee_id);
    const scheduled = shiftHoursByEmp.get(line.employee_id);
    const hoursByLocation =
      actual && actual.size > 0
        ? actual
        : scheduled && scheduled.size > 0
          ? scheduled
          : new Map<string, DecimalValue>();
    return {
      ...components,
      homeLocationId: homeByEmp.get(line.employee_id) ?? null,
      hoursByLocation,
    };
  });

  return {
    hasBranches: true,
    locationsById,
    allocation: computeBranchAllocationPure(lineInputs, runMinorUnits),
  };
}

/**
 * Materializes draft branch allocations into `ludy_hr.payroll_branch_allocation` (frozen_at = null).
 * Never executes DELETE (blocked by DB delete guard and RLS): stale draft rows for branches
 * that no longer have allocations are zeroed out via UPDATE.
 */
export async function materializeDraftBranchAllocations(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  run: { id: string; legal_entity_id: string; month: string },
): Promise<number> {
  const { hasBranches, allocation } = await computeLiveRunBranchAllocation(ctx, run);
  const existingRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_branch_allocation')
    .select(['id', 'work_location_id', 'frozen_at'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .execute();

  const existingByKey = new Map(
    existingRows.map((r) => [r.work_location_id ?? UNASSIGNED_KEY, r]),
  );

  const activeKeys = new Set<string>();
  const bucketsToWrite = hasBranches ? allocation.buckets : [];
  for (const bucket of bucketsToWrite) {
    const key = bucket.workLocationId ?? UNASSIGNED_KEY;
    activeKeys.add(key);
    const existing = existingByKey.get(key);
    if (existing) {
      if (existing.frozen_at !== null) continue;
      await ctx.trx
        .updateTable('ludy_hr.payroll_branch_allocation')
        .set({
          employee_count: bucket.employeeCount,
          gross_vnd: bucket.grossVnd,
          employer_bhxh_vnd: bucket.employerBhxhVnd,
          employer_bhyt_vnd: bucket.employerBhytVnd,
          employer_bhtn_vnd: bucket.employerBhtnVnd,
          employer_union_vnd: bucket.employerUnionVnd,
          overtime_vnd: bucket.overtimeVnd,
          attendance_bonus_vnd: bucket.attendanceBonusVnd,
          per_day_allowance_vnd: bucket.perDayAllowanceVnd,
          net_vnd: bucket.netVnd,
          employer_cost_vnd: bucket.employerCostVnd,
          floater_hours_lent: bucket.floaterHoursLent,
          floater_hours_borrowed: bucket.floaterHoursBorrowed,
          floater_cost_lent_vnd: bucket.floaterCostLentVnd,
          floater_cost_borrowed_vnd: bucket.floaterCostBorrowedVnd,
          allocation_method: bucket.allocationMethod,
          computed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_hr.payroll_branch_allocation')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: run.legal_entity_id,
          run_id: run.id,
          month: run.month,
          work_location_id: bucket.workLocationId,
          employee_count: bucket.employeeCount,
          gross_vnd: bucket.grossVnd,
          employer_bhxh_vnd: bucket.employerBhxhVnd,
          employer_bhyt_vnd: bucket.employerBhytVnd,
          employer_bhtn_vnd: bucket.employerBhtnVnd,
          employer_union_vnd: bucket.employerUnionVnd,
          overtime_vnd: bucket.overtimeVnd,
          attendance_bonus_vnd: bucket.attendanceBonusVnd,
          per_day_allowance_vnd: bucket.perDayAllowanceVnd,
          net_vnd: bucket.netVnd,
          employer_cost_vnd: bucket.employerCostVnd,
          floater_hours_lent: bucket.floaterHoursLent,
          floater_hours_borrowed: bucket.floaterHoursBorrowed,
          floater_cost_lent_vnd: bucket.floaterCostLentVnd,
          floater_cost_borrowed_vnd: bucket.floaterCostBorrowedVnd,
          allocation_method: bucket.allocationMethod,
          computed_at: ctx.now,
          frozen_at: null,
          updated_at: ctx.now,
        })
        .execute();
    }
  }

  // Zero out stale draft rows (never DELETE).
  for (const [key, existing] of existingByKey.entries()) {
    if (activeKeys.has(key) || existing.frozen_at !== null) continue;
    await ctx.trx
      .updateTable('ludy_hr.payroll_branch_allocation')
      .set({
        employee_count: 0,
        gross_vnd: '0',
        employer_bhxh_vnd: '0',
        employer_bhyt_vnd: '0',
        employer_bhtn_vnd: '0',
        employer_union_vnd: '0',
        overtime_vnd: '0',
        attendance_bonus_vnd: '0',
        per_day_allowance_vnd: '0',
        net_vnd: '0',
        employer_cost_vnd: '0',
        floater_hours_lent: '0',
        floater_hours_borrowed: '0',
        floater_cost_lent_vnd: '0',
        floater_cost_borrowed_vnd: '0',
        computed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
  }

  return bucketsToWrite.length;
}

/**
 * Freeze-only UPDATE executed immediately after `payroll_run.status` transitions to `'approved'`.
 * Modifies ONLY `frozen_at` and `updated_at` so `payroll_branch_allocation_write_guard` permits
 * the freeze transition and locks all historical figures permanently.
 */
export async function freezeBranchAllocations(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  runId: string,
): Promise<void> {
  await ctx.trx
    .updateTable('ludy_hr.payroll_branch_allocation')
    .set({
      frozen_at: ctx.now,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', runId)
    .where('frozen_at', 'is', null)
    .execute();
}

async function loadPriorMonthBranchSnapshot(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
  currentCurrency: string,
): Promise<{
  month: string;
  runId: string;
  totalEmployerCost: DecimalValue;
  byLocationKey: Map<string, { employerCost: DecimalValue; floaterBorrowed: DecimalValue }>;
} | null> {
  const prevMonth = priorMonthOf(month);
  const prevRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'currency'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', prevMonth)
    .where('currency', '=', currentCurrency)
    .where('status', '<>', 'draft')
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!prevRun) return null;
  const prevMinorUnits = branchStorageMinorUnits(prevRun.currency);

  const stored = await ctx.trx
    .selectFrom('ludy_hr.payroll_branch_allocation')
    .select(['work_location_id', 'employer_cost_vnd', 'floater_cost_borrowed_vnd', 'employee_count'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', prevRun.id)
    .where('frozen_at', 'is not', null)
    .execute();

  // Only compare MoM against an immutable frozen prior-month snapshot;
  // legacy non-draft runs approved before snapshots existed have no frozen baseline.
  if (stored.length === 0) return null;

  const byLocationKey = new Map<string, { employerCost: DecimalValue; floaterBorrowed: DecimalValue }>();
  let totalEmployerCost = money('0');
  for (const row of stored) {
    const empCost = nonNegVnd(safeMoney(row.employer_cost_vnd), prevMinorUnits);
    const floaterCost = nonNegVnd(safeMoney(row.floater_cost_borrowed_vnd), prevMinorUnits);
    if (row.employee_count === 0 && empCost.isZero() && floaterCost.isZero()) continue;
    const key = row.work_location_id ?? UNASSIGNED_KEY;
    byLocationKey.set(key, { employerCost: empCost, floaterBorrowed: floaterCost });
    totalEmployerCost = totalEmployerCost.plus(empCost);
  }
  return { month: prevMonth, runId: prevRun.id, totalEmployerCost, byLocationKey };
}

function momDeltaPct(current: DecimalValue, prior: DecimalValue | null): string | null {
  if (prior === null || prior.lte(0)) return null;
  return current.minus(prior).div(prior).times(100).toDecimalPlaces(1).toFixed(1);
}

async function computeBranchPayrollCostReport(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  input: {
    runId?: string | undefined;
    month?: string | undefined;
    legalEntityId?: string | undefined;
    lang: 'vi' | 'en';
  },
): Promise<{ report: HrBranchPayrollCostResult; legalEntityName: string; currency: string }> {
  const isVi = input.lang === 'vi';
  let run:
    | {
        id: string;
        legal_entity_id: string;
        month: string;
        status: HrRunStatus;
        currency: string;
      }
    | undefined;

  let legalEntityId: string;
  let legalEntityName: string;
  let targetMonth: string;

  if (input.runId !== undefined) {
    const found = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();
    if (!found) {
      throw new DomainError('HR_RUN_NOT_FOUND', 404, 'Không tìm thấy bảng lương này');
    }
    const entity = await resolveScopedEntity(ctx, found.legal_entity_id);
    legalEntityId = entity.id;
    legalEntityName = entity.name;
    run = {
      id: found.id,
      legal_entity_id: found.legal_entity_id,
      month: found.month,
      status: found.status as HrRunStatus,
      currency: found.currency,
    };
    targetMonth = found.month;
  } else {
    const entity = await resolveScopedEntity(ctx, input.legalEntityId);
    legalEntityId = entity.id;
    legalEntityName = entity.name;
    let q = ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'legal_entity_id', 'month', 'status', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (input.month !== undefined) {
      q = q.where('month', '=', input.month);
    }
    const found = await q.orderBy('month', 'desc').orderBy('created_at', 'desc').limit(1).executeTakeFirst();
    if (found) {
      run = {
        id: found.id,
        legal_entity_id: found.legal_entity_id,
        month: found.month,
        status: found.status as HrRunStatus,
        currency: found.currency,
      };
      targetMonth = found.month;
    } else {
      targetMonth = input.month ?? vietnamToday(new Date()).slice(0, 7);
    }
  }

  const activeLocationCountRow = await ctx.trx
    .selectFrom('ludy_hr.work_location')
    .select(['id', 'code', 'name', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .orderBy('code', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const locationsById = new Map(
    activeLocationCountRow.map((l) => [l.id, { id: l.id, code: l.code, name: l.name }]),
  );
  const activeBranchesCount = activeLocationCountRow.filter((l) => l.archived_at === null).length;

  const emptyTotals = {
    employeeCount: 0,
    grossVnd: '0',
    employerBhxhVnd: '0',
    employerBhytVnd: '0',
    employerBhtnVnd: '0',
    employerUnionVnd: '0',
    overtimeVnd: '0',
    attendanceBonusVnd: '0',
    perDayAllowanceVnd: '0',
    netVnd: '0',
    employerCostVnd: '0',
    floaterHoursLent: '0.00',
    floaterHoursBorrowed: '0.00',
    floaterCostLentVnd: '0',
    floaterCostBorrowedVnd: '0',
    runGrossVnd: '0',
    runNetVnd: '0',
    runEmployerCostVnd: '0',
    reconciliationDriftVnd: '0',
  };

  if (!run) {
    return {
      legalEntityName,
      currency: 'VND',
      report: zHrBranchPayrollCostResult.parse({
        legalEntityId,
        runId: null,
        month: targetMonth,
        runStatus: null,
        hasBranches: activeBranchesCount > 0,
        frozen: false,
        frozenAt: null,
        computedAt: null,
        llmCost: 0,
        branches: [],
        floaterTransfers: [],
        totals: emptyTotals,
        priorMonth: null,
        deterministicChecks: [],
      }),
    };
  }
  const runCurrency = run.currency;
  const runMinorUnits = branchStorageMinorUnits(runCurrency);

  const storedRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_branch_allocation')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .execute();

  const frozenRows = storedRows.filter((r) => r.frozen_at !== null);
  const isFrozen = frozenRows.length > 0;
  const hasBranches = isFrozen ? true : activeBranchesCount > 0;

  if (!hasBranches) {
    return {
      legalEntityName,
      currency: runCurrency,
      report: zHrBranchPayrollCostResult.parse({
        legalEntityId,
        runId: run.id,
        month: run.month,
        runStatus: run.status,
        hasBranches: false,
        frozen: false,
        frozenAt: null,
        legacySnapshotMissing: false,
        computedAt: null,
        llmCost: 0,
        branches: [],
        floaterTransfers: [],
        totals: emptyTotals,
        priorMonth: null,
        deterministicChecks: [],
      }),
    };
  }

  // Legacy non-draft runs approved before branch snapshots existed have no frozen allocation rows.
  // Never fabricate a historical branch split from today's mutable home locations or shifts.
  if (run.status !== 'draft' && !isFrozen) {
    return {
      legalEntityName,
      currency: runCurrency,
      report: zHrBranchPayrollCostResult.parse({
        legalEntityId,
        runId: run.id,
        month: run.month,
        runStatus: run.status,
        hasBranches: true,
        frozen: false,
        frozenAt: null,
        legacySnapshotMissing: true,
        computedAt: null,
        llmCost: 0,
        branches: [],
        floaterTransfers: [],
        totals: emptyTotals,
        priorMonth: null,
        deterministicChecks: [
          {
            code: 'legacy_snapshot_missing',
            severity: 'info',
            count: 1,
            aliases: [],
            summaryVi:
              'Kỳ lương này được duyệt trước khi bật ảnh chụp phân bổ chi nhánh nên chưa có dữ liệu chi phí theo chi nhánh cố định.',
            summaryEn:
              'This payroll run was approved before branch cost snapshots were enabled, so no frozen branch cost snapshot exists.',
            llmCost: 0,
          },
        ],
      }),
    };
  }

  // Only run full live allocation when draft (not frozen), or when frozen has non-zero floater transfers to detail.
  const frozenHasFloaters =
    isFrozen &&
    frozenRows.some((r) => nonNegVnd(safeMoney(r.floater_cost_lent_vnd), runMinorUnits).gt(0));
  const liveCalc =
    !isFrozen || frozenHasFloaters ? await computeLiveRunBranchAllocation(ctx, run) : null;

  // For frozen (approved/paid/closed) runs, always serve the immutable frozen snapshot rows!
  // For draft runs, compute live from current draft payroll lines + attendance/shifts so totals stay 100% fresh.
  const effectiveBuckets: ComputedBranchBucket[] = isFrozen
    ? frozenRows
        .filter((r) => {
          const empCost = nonNegVnd(safeMoney(r.employer_cost_vnd), runMinorUnits);
          const lentCost = nonNegVnd(safeMoney(r.floater_cost_lent_vnd), runMinorUnits);
          return r.employee_count > 0 || empCost.gt(0) || lentCost.gt(0);
        })
        .sort((a, b) => {
          const ka = a.work_location_id ?? UNASSIGNED_KEY;
          const kb = b.work_location_id ?? UNASSIGNED_KEY;
          if (ka === UNASSIGNED_KEY && kb !== UNASSIGNED_KEY) return 1;
          if (kb === UNASSIGNED_KEY && ka !== UNASSIGNED_KEY) return -1;
          return ka < kb ? -1 : ka > kb ? 1 : 0;
        })
        .map((r) => ({
          workLocationId: r.work_location_id,
          employeeCount: r.employee_count,
          grossVnd: formatBranchMoney(nonNegVnd(safeMoney(r.gross_vnd), runMinorUnits), runMinorUnits),
          employerBhxhVnd: formatBranchMoney(nonNegVnd(safeMoney(r.employer_bhxh_vnd), runMinorUnits), runMinorUnits),
          employerBhytVnd: formatBranchMoney(nonNegVnd(safeMoney(r.employer_bhyt_vnd), runMinorUnits), runMinorUnits),
          employerBhtnVnd: formatBranchMoney(nonNegVnd(safeMoney(r.employer_bhtn_vnd), runMinorUnits), runMinorUnits),
          employerUnionVnd: formatBranchMoney(nonNegVnd(safeMoney(r.employer_union_vnd), runMinorUnits), runMinorUnits),
          overtimeVnd: formatBranchMoney(nonNegVnd(safeMoney(r.overtime_vnd), runMinorUnits), runMinorUnits),
          attendanceBonusVnd: formatBranchMoney(nonNegVnd(safeMoney(r.attendance_bonus_vnd), runMinorUnits), runMinorUnits),
          perDayAllowanceVnd: formatBranchMoney(nonNegVnd(safeMoney(r.per_day_allowance_vnd), runMinorUnits), runMinorUnits),
          netVnd: formatBranchMoney(nonNegVnd(safeMoney(r.net_vnd), runMinorUnits), runMinorUnits),
          employerCostVnd: formatBranchMoney(nonNegVnd(safeMoney(r.employer_cost_vnd), runMinorUnits), runMinorUnits),
          floaterHoursLent: fixedHours(safeMoney(r.floater_hours_lent)),
          floaterHoursBorrowed: fixedHours(safeMoney(r.floater_hours_borrowed)),
          floaterCostLentVnd: formatBranchMoney(nonNegVnd(safeMoney(r.floater_cost_lent_vnd), runMinorUnits), runMinorUnits),
          floaterCostBorrowedVnd: formatBranchMoney(nonNegVnd(safeMoney(r.floater_cost_borrowed_vnd), runMinorUnits), runMinorUnits),
          allocationMethod: r.allocation_method as HrBranchAllocationMethod,
        }))
    : liveCalc!.allocation.buckets;

  const priorSnapshot = await loadPriorMonthBranchSnapshot(ctx, legalEntityId, run.month, runCurrency);

  const labelFor = (locId: string | null) => {
    if (locId === null) {
      return {
        code: null,
        name: isVi ? UNASSIGNED_NAME_VI : UNASSIGNED_NAME_EN,
      };
    }
    const loc = locationsById.get(locId);
    return {
      code: loc?.code ?? null,
      name: loc?.name ?? (isVi ? UNASSIGNED_NAME_VI : UNASSIGNED_NAME_EN),
    };
  };

  let totGross = money('0');
  let totBhxh = money('0');
  let totBhyt = money('0');
  let totBhtn = money('0');
  let totUnion = money('0');
  let totOt = money('0');
  let totBonus = money('0');
  let totPerDay = money('0');
  let totNet = money('0');
  let totEmpCost = money('0');
  let totFloaterHrsLent = money('0');
  let totFloaterHrsBorrowed = money('0');
  let totFloaterCostLent = money('0');
  let totFloaterCostBorrowed = money('0');

  const spikeAliases: string[] = [];
  const branches: HrBranchPayrollCostRow[] = effectiveBuckets.map((b, idx) => {
    const key = b.workLocationId ?? UNASSIGNED_KEY;
    const locLabel = labelFor(b.workLocationId);
    const curCost = money(b.employerCostVnd);
    const curFloaterBorrowed = money(b.floaterCostBorrowedVnd);
    const priorEntry = priorSnapshot?.byLocationKey.get(key) ?? null;
    const priorCost = priorEntry ? priorEntry.employerCost : null;
    const deltaVnd = priorCost !== null ? formatBranchMoney(curCost.minus(priorCost), runMinorUnits) : null;
    const deltaPct = momDeltaPct(curCost, priorCost);

    const empSpike =
      priorCost !== null && priorCost.gt(0) && curCost.minus(priorCost).div(priorCost).times(100).gte(SPIKE_THRESHOLD_PCT);
    const floaterSpike =
      priorEntry !== null &&
      priorEntry.floaterBorrowed.gt(0) &&
      curFloaterBorrowed.minus(priorEntry.floaterBorrowed).div(priorEntry.floaterBorrowed).times(100).gte(SPIKE_THRESHOLD_PCT);
    if (empSpike || floaterSpike) {
      spikeAliases.push(`B${idx + 1}`);
    }

    totGross = totGross.plus(b.grossVnd);
    totBhxh = totBhxh.plus(b.employerBhxhVnd);
    totBhyt = totBhyt.plus(b.employerBhytVnd);
    totBhtn = totBhtn.plus(b.employerBhtnVnd);
    totUnion = totUnion.plus(b.employerUnionVnd);
    totOt = totOt.plus(b.overtimeVnd);
    totBonus = totBonus.plus(b.attendanceBonusVnd);
    totPerDay = totPerDay.plus(b.perDayAllowanceVnd);
    totNet = totNet.plus(b.netVnd);
    totEmpCost = totEmpCost.plus(b.employerCostVnd);
    totFloaterHrsLent = totFloaterHrsLent.plus(b.floaterHoursLent);
    totFloaterHrsBorrowed = totFloaterHrsBorrowed.plus(b.floaterHoursBorrowed);
    totFloaterCostLent = totFloaterCostLent.plus(b.floaterCostLentVnd);
    totFloaterCostBorrowed = totFloaterCostBorrowed.plus(b.floaterCostBorrowedVnd);

    return {
      workLocationId: b.workLocationId,
      workLocationCode: locLabel.code,
      workLocationName: locLabel.name,
      employeeCount: b.employeeCount,
      grossVnd: b.grossVnd,
      employerBhxhVnd: b.employerBhxhVnd,
      employerBhytVnd: b.employerBhytVnd,
      employerBhtnVnd: b.employerBhtnVnd,
      employerUnionVnd: b.employerUnionVnd,
      overtimeVnd: b.overtimeVnd,
      attendanceBonusVnd: b.attendanceBonusVnd,
      perDayAllowanceVnd: b.perDayAllowanceVnd,
      netVnd: b.netVnd,
      employerCostVnd: b.employerCostVnd,
      floaterHoursLent: b.floaterHoursLent,
      floaterHoursBorrowed: b.floaterHoursBorrowed,
      floaterCostLentVnd: b.floaterCostLentVnd,
      floaterCostBorrowedVnd: b.floaterCostBorrowedVnd,
      netFloaterCostVnd: formatBranchMoney(money(b.floaterCostBorrowedVnd).minus(money(b.floaterCostLentVnd)), runMinorUnits),
      allocationMethod: b.allocationMethod,
      priorMonthEmployerCostVnd: priorCost !== null ? formatBranchMoney(priorCost, runMinorUnits) : null,
      momDeltaVnd: deltaVnd,
      momDeltaPct: deltaPct,
    };
  });

  // For frozen runs, only emit live floater transfers when their sum matches the frozen lent total
  // so post-approval profile/shift edits never produce transfer rows contradicting frozen branch totals.
  const rawTransfers = liveCalc?.allocation.floaterTransfers ?? [];
  const rawTransfersSum = rawTransfers.reduce((acc, t) => acc.plus(money(t.costVnd)), money('0'));
  const transfersToEmit =
    !isFrozen || rawTransfersSum.equals(totFloaterCostLent) ? rawTransfers : [];

  const floaterTransfers: HrBranchFloaterTransferRow[] = transfersToEmit.map((t) => {
    const fromLabel = labelFor(t.fromWorkLocationId);
    const toLabel = labelFor(t.toWorkLocationId);
    return {
      fromWorkLocationId: t.fromWorkLocationId,
      fromWorkLocationCode: fromLabel.code,
      fromWorkLocationName: fromLabel.name,
      toWorkLocationId: t.toWorkLocationId,
      toWorkLocationCode: toLabel.code,
      toWorkLocationName: toLabel.name,
      floaterEmployeeCount: t.floaterEmployeeCount,
      hours: t.hours,
      costVnd: t.costVnd,
    };
  });

  // Independent SQL aggregate over the run's calculated pay lines for genuine drift reconciliation.
  const runLineAgg = await ctx.trx
    .selectFrom('ludy_hr.payroll_line')
    .select([
      sql<number>`COUNT(*)::int`.as('cnt'),
      sql<string>`COALESCE(SUM(gross::numeric), 0)::text`.as('sum_gross'),
      sql<string>`COALESCE(SUM(net::numeric), 0)::text`.as('sum_net'),
      sql<string>`COALESCE(SUM(employer_cost::numeric), 0)::text`.as('sum_employer_cost'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .where('kind', '=', 'pay')
    .where('status', '=', 'calculated')
    .executeTakeFirst();
  const runEmployeeCount = Number(runLineAgg?.cnt ?? 0);
  const roundedRunEmployerCost = nonNegVnd(safeMoney(runLineAgg?.sum_employer_cost), runMinorUnits);
  const runGrossVnd = formatBranchMoney(nonNegVnd(safeMoney(runLineAgg?.sum_gross), runMinorUnits), runMinorUnits);
  const runNetVnd = formatBranchMoney(nonNegVnd(safeMoney(runLineAgg?.sum_net), runMinorUnits), runMinorUnits);
  const runEmployerCostVnd = formatBranchMoney(roundedRunEmployerCost, runMinorUnits);
  const driftVnd = formatBranchMoney(totEmpCost.minus(roundedRunEmployerCost).toDecimalPlaces(runMinorUnits), runMinorUnits);

  const deterministicChecks: HrAttendancePayDeterministicCheck[] = [];
  if (spikeAliases.length > 0) {
    deterministicChecks.push({
      code: 'branch_labor_cost_spike',
      severity: 'warn',
      count: spikeAliases.length,
      aliases: spikeAliases,
      summaryVi: `${spikeAliases.length} chi nhánh tăng chi phí nhân công thực tế hoặc chi phí điều chuyển từ 20% trở lên so với tháng trước.`,
      summaryEn: `${spikeAliases.length} branch(es) increased actual employer labor cost or borrowed floater cost by 20% or more month over month.`,
      llmCost: 0,
    });
  }

  const frozenAtIso = isFrozen
    ? new Date(frozenRows[0]!.frozen_at as Date | string).toISOString()
    : null;
  const computedAtIso =
    storedRows.length > 0
      ? new Date(storedRows[0]!.computed_at as Date | string).toISOString()
      : null;

  const priorMonth = priorSnapshot
    ? {
        month: priorSnapshot.month,
        runId: priorSnapshot.runId,
        employerCostVnd: formatBranchMoney(priorSnapshot.totalEmployerCost, runMinorUnits),
        momDeltaVnd: formatBranchMoney(totEmpCost.minus(priorSnapshot.totalEmployerCost), runMinorUnits),
        momDeltaPct: momDeltaPct(totEmpCost, priorSnapshot.totalEmployerCost),
      }
    : null;

  return {
    legalEntityName,
    currency: runCurrency,
    report: zHrBranchPayrollCostResult.parse({
      legalEntityId,
      runId: run.id,
      month: run.month,
      runStatus: run.status,
      hasBranches: true,
      frozen: isFrozen,
      frozenAt: frozenAtIso,
      computedAt: computedAtIso,
      llmCost: 0,
      branches,
      floaterTransfers,
      totals: {
        employeeCount: runEmployeeCount,
        grossVnd: formatBranchMoney(totGross, runMinorUnits),
        employerBhxhVnd: formatBranchMoney(totBhxh, runMinorUnits),
        employerBhytVnd: formatBranchMoney(totBhyt, runMinorUnits),
        employerBhtnVnd: formatBranchMoney(totBhtn, runMinorUnits),
        employerUnionVnd: formatBranchMoney(totUnion, runMinorUnits),
        overtimeVnd: formatBranchMoney(totOt, runMinorUnits),
        attendanceBonusVnd: formatBranchMoney(totBonus, runMinorUnits),
        perDayAllowanceVnd: formatBranchMoney(totPerDay, runMinorUnits),
        netVnd: formatBranchMoney(totNet, runMinorUnits),
        employerCostVnd: formatBranchMoney(totEmpCost, runMinorUnits),
        floaterHoursLent: fixedHours(totFloaterHrsLent),
        floaterHoursBorrowed: fixedHours(totFloaterHrsBorrowed),
        floaterCostLentVnd: formatBranchMoney(totFloaterCostLent, runMinorUnits),
        floaterCostBorrowedVnd: formatBranchMoney(totFloaterCostBorrowed, runMinorUnits),
        runGrossVnd,
        runNetVnd,
        runEmployerCostVnd,
        reconciliationDriftVnd: driftVnd,
      },
      priorMonth,
      deterministicChecks,
    }),
  };
}

/**
 * Lightweight count-only helper for `hr.today.actionFeed` (`branch-cost-spike` watch).
 * Owner/admin only; returns strictly an integer count of branches with >= 20% MoM spike (zero VND/PII).
 */
export async function computeBranchCostSpikeCountForEntity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  month: string,
): Promise<number> {
  // Strictly compare materialized `payroll_branch_allocation` rows (draft rows written by sync,
  // frozen rows written by approve) so Home `hr.action_feed` loads never scan `attendance_log`
  // or `shift_assignment`. Live recomputation runs only when the owner opens `hr.payroll.branch_cost.get`.
  const [curRun, prevRun] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'status', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', month)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('month', '=', priorMonthOf(month))
      .where('status', '<>', 'draft')
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (!curRun || !prevRun || curRun.currency !== prevRun.currency) return 0;
  const curMinor = branchStorageMinorUnits(curRun.currency);
  const prevMinor = branchStorageMinorUnits(prevRun.currency);

  const [curStored, prevStored] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_hr.payroll_branch_allocation')
      .select(['work_location_id', 'employer_cost_vnd', 'floater_cost_borrowed_vnd', 'employee_count', 'frozen_at'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', curRun.id)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payroll_branch_allocation')
      .select(['work_location_id', 'employer_cost_vnd', 'floater_cost_borrowed_vnd', 'employee_count'])
      .where('org_id', '=', ctx.orgId)
      .where('run_id', '=', prevRun.id)
      .where('frozen_at', 'is not', null)
      .execute(),
  ]);

  if (prevStored.length === 0) return 0;

  const effectiveCurStored =
    curRun.status !== 'draft' ? curStored.filter((r) => r.frozen_at !== null) : curStored;
  if (effectiveCurStored.length === 0) return 0;

  const prevByKey = new Map<string, { employerCost: DecimalValue; floaterBorrowed: DecimalValue }>();
  for (const r of prevStored) {
    const empCost = nonNegVnd(safeMoney(r.employer_cost_vnd), prevMinor);
    const floater = nonNegVnd(safeMoney(r.floater_cost_borrowed_vnd), prevMinor);
    if (r.employee_count === 0 && empCost.isZero() && floater.isZero()) continue;
    prevByKey.set(r.work_location_id ?? UNASSIGNED_KEY, {
      employerCost: empCost,
      floaterBorrowed: floater,
    });
  }
  let spikeCount = 0;
  for (const r of effectiveCurStored) {
    const empCost = nonNegVnd(safeMoney(r.employer_cost_vnd), curMinor);
    const floater = nonNegVnd(safeMoney(r.floater_cost_borrowed_vnd), curMinor);
    if (r.employee_count === 0 && empCost.isZero() && floater.isZero()) continue;
    const prior = prevByKey.get(r.work_location_id ?? UNASSIGNED_KEY);
    if (!prior) continue;
    const empSpiked =
      prior.employerCost.gt(0) &&
      empCost.minus(prior.employerCost).div(prior.employerCost).times(100).gte(SPIKE_THRESHOLD_PCT);
    const floaterSpiked =
      prior.floaterBorrowed.gt(0) &&
      floater.minus(prior.floaterBorrowed).div(prior.floaterBorrowed).times(100).gte(SPIKE_THRESHOLD_PCT);
    if (empSpiked || floaterSpiked) spikeCount += 1;
  }
  return spikeCount;
}

// -------------------------------------------------------------------------------------------------
// Formula-safe 3-sheet ExcelJS Export
// -------------------------------------------------------------------------------------------------

function setSafeText(cell: ExcelJS.Cell, value: string): void {
  cell.value = neutralizeFormulaText(value);
  cell.numFmt = EXCEL_TEXT_FMT;
}

function setMoneyCell(cell: ExcelJS.Cell, vnd: string): void {
  const a = amountCell(vnd);
  cell.value = a.value;
  if (a.kind === 'number') {
    cell.numFmt = a.numFmt;
  } else {
    cell.numFmt = EXCEL_TEXT_FMT;
    cell.alignment = { horizontal: 'right' };
  }
}

function setDecimalCell(cell: ExcelJS.Cell, value: string): void {
  const num = Number(money(value).toDecimalPlaces(2).toFixed(2));
  cell.value = Number.isFinite(num) ? num : 0;
  cell.numFmt = '#,##0.00';
}

function addTextRow(ws: ExcelJS.Worksheet, values: readonly string[], bold = false): void {
  const row = ws.addRow([]);
  for (let i = 0; i < values.length; i += 1) {
    setSafeText(row.getCell(i + 1), values[i] ?? '');
  }
  if (bold) row.font = { bold: true };
  row.commit();
}

export async function buildBranchPayrollCostWorkbook(
  report: HrBranchPayrollCostResult,
  legalEntityName: string,
  lang: 'vi' | 'en',
  currency = 'VND',
): Promise<Uint8Array> {
  const isVi = lang === 'vi';
  const chunks: Buffer[] = [];
  const sink = new PassThrough();
  const finished = new Promise<void>((resolve, reject) => {
    sink.on('data', (chunk: Buffer) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    sink.on('end', resolve);
    sink.on('error', reject);
  });

  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream: sink,
    useStyles: true,
    useSharedStrings: true,
  });

  try {
    // Sheet 1: Summary
    const wsSummary = workbook.addWorksheet((isVi ? '1. Tổng hợp' : '1. Summary').slice(0, 31));
    addTextRow(
      wsSummary,
      [
        isVi
          ? 'BÁO CÁO CHI PHÍ LƯƠNG THỰC TẾ THEO CHI NHÁNH'
          : 'ACTUAL MULTI-BRANCH PAYROLL COST REPORT',
      ],
      true,
    );
    addTextRow(wsSummary, [isVi ? 'Pháp nhân' : 'Legal entity', legalEntityName]);
    addTextRow(wsSummary, [isVi ? 'Tháng lương' : 'Payroll month', report.month]);
    addTextRow(wsSummary, [
      isVi ? 'Trạng thái bảng lương' : 'Run status',
      report.runStatus ?? (isVi ? 'Chưa có kỳ lương' : 'No payroll run'),
    ]);
    addTextRow(wsSummary, [
      isVi ? 'Đã khóa theo kỳ duyệt' : 'Frozen snapshot',
      report.frozen ? (isVi ? 'Đã khóa' : 'Frozen') : isVi ? 'Nháp' : 'Draft',
    ]);
    addTextRow(wsSummary, []);
    addTextRow(wsSummary, [isVi ? 'Chỉ tiêu' : 'Metric', isVi ? 'Giá trị' : 'Value'], true);

    const writeSummaryMoney = (label: string, vnd: string) => {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), label);
      setMoneyCell(row.getCell(2), vnd);
      row.commit();
    };
    const writeSummaryInt = (label: string, n: number) => {
      const row = wsSummary.addRow([]);
      setSafeText(row.getCell(1), label);
      row.getCell(2).value = n;
      row.getCell(2).numFmt = '#,##0';
      row.commit();
    };

    writeSummaryInt(isVi ? 'Số chi nhánh có chi phí' : 'Branches with cost', report.branches.length);
    writeSummaryInt(isVi ? 'Tổng số nhân sự' : 'Total employees', report.totals.employeeCount);
    writeSummaryMoney(isVi ? 'Tổng thu nhập gộp (Gross)' : 'Total Gross Pay', report.totals.grossVnd);
    writeSummaryMoney(isVi ? 'BHXH đơn vị đóng' : 'Employer BHXH', report.totals.employerBhxhVnd);
    writeSummaryMoney(isVi ? 'BHYT đơn vị đóng' : 'Employer BHYT', report.totals.employerBhytVnd);
    writeSummaryMoney(isVi ? 'BHTN đơn vị đóng' : 'Employer BHTN', report.totals.employerBhtnVnd);
    writeSummaryMoney(isVi ? 'KPCĐ đơn vị đóng' : 'Employer Union Fee', report.totals.employerUnionVnd);
    writeSummaryMoney(isVi ? 'Tiền tăng ca & làm đêm' : 'Overtime & Night Pay', report.totals.overtimeVnd);
    writeSummaryMoney(isVi ? 'Thưởng Chuyên cần' : 'Attendance Bonus', report.totals.attendanceBonusVnd);
    writeSummaryMoney(isVi ? 'Phụ cấp theo ngày công' : 'Per-Worked-Day Allowances', report.totals.perDayAllowanceVnd);
    writeSummaryMoney(isVi ? 'Tổng thực lĩnh (Net)' : 'Total Net Pay', report.totals.netVnd);
    writeSummaryMoney(isVi ? 'Tổng chi phí nhân công DN' : 'Total Employer Cost', report.totals.employerCostVnd);
    writeSummaryMoney(isVi ? 'Chênh lệch đối soát bảng lương' : 'Payroll Reconciliation Drift', report.totals.reconciliationDriftVnd);
    writeSummaryMoney(isVi ? 'Tổng chi phí điều chuyển cho mượn' : 'Total Floater Cost Lent', report.totals.floaterCostLentVnd);
    writeSummaryMoney(isVi ? 'Tổng chi phí điều chuyển đi mượn' : 'Total Floater Cost Borrowed', report.totals.floaterCostBorrowedVnd);
    wsSummary.commit();

    // Sheet 2: Branch Cost Breakdown
    const wsBranches = workbook.addWorksheet(
      (isVi ? '2. Chi phí theo chi nhánh' : '2. Branch Cost Breakdown').slice(0, 31),
    );
    addTextRow(
      wsBranches,
      isVi
        ? [
            'Mã chi nhánh',
            'Tên chi nhánh',
            'Số NV',
            'Phương pháp',
            'Thu nhập gộp (Gross)',
            'BHXH DN',
            'BHYT DN',
            'BHTN DN',
            'KPCĐ DN',
            'Tăng ca',
            'Thưởng Chuyên cần',
            'Phụ cấp ngày công',
            'Thực lĩnh (Net)',
            'Tổng chi phí DN',
            'Giờ cho mượn',
            'Giờ đi mượn',
            'Chi phí cho mượn',
            'Chi phí đi mượn',
            'Chênh lệch MoM (%)',
          ]
        : [
            'Branch Code',
            'Branch Name',
            'Headcount',
            'Method',
            'Gross Pay',
            'Employer BHXH',
            'Employer BHYT',
            'Employer BHTN',
            'Employer Union',
            'Overtime',
            'Attendance Bonus',
            'Per-Day Allowance',
            'Net Pay',
            'Total Employer Cost',
            'Floater Hrs Lent',
            'Floater Hrs Borrowed',
            'Floater Cost Lent',
            'Floater Cost Borrowed',
            'MoM Change (%)',
          ],
      true,
    );

    for (const b of report.branches) {
      const row = wsBranches.addRow([]);
      setSafeText(row.getCell(1), b.workLocationCode ?? '');
      setSafeText(row.getCell(2), b.workLocationName);
      row.getCell(3).value = b.employeeCount;
      row.getCell(3).numFmt = '#,##0';
      setSafeText(row.getCell(4), b.allocationMethod);
      setMoneyCell(row.getCell(5), b.grossVnd);
      setMoneyCell(row.getCell(6), b.employerBhxhVnd);
      setMoneyCell(row.getCell(7), b.employerBhytVnd);
      setMoneyCell(row.getCell(8), b.employerBhtnVnd);
      setMoneyCell(row.getCell(9), b.employerUnionVnd);
      setMoneyCell(row.getCell(10), b.overtimeVnd);
      setMoneyCell(row.getCell(11), b.attendanceBonusVnd);
      setMoneyCell(row.getCell(12), b.perDayAllowanceVnd);
      setMoneyCell(row.getCell(13), b.netVnd);
      setMoneyCell(row.getCell(14), b.employerCostVnd);
      setDecimalCell(row.getCell(15), b.floaterHoursLent);
      setDecimalCell(row.getCell(16), b.floaterHoursBorrowed);
      setMoneyCell(row.getCell(17), b.floaterCostLentVnd);
      setMoneyCell(row.getCell(18), b.floaterCostBorrowedVnd);
      setSafeText(row.getCell(19), b.momDeltaPct !== null ? `${b.momDeltaPct}%` : '');
      row.commit();
    }

    const totRow = wsBranches.addRow([]);
    setSafeText(totRow.getCell(1), '');
    setSafeText(totRow.getCell(2), isVi ? 'Tổng cộng' : 'Total');
    totRow.getCell(3).value = report.totals.employeeCount;
    totRow.getCell(3).numFmt = '#,##0';
    setSafeText(totRow.getCell(4), '');
    setMoneyCell(totRow.getCell(5), report.totals.grossVnd);
    setMoneyCell(totRow.getCell(6), report.totals.employerBhxhVnd);
    setMoneyCell(totRow.getCell(7), report.totals.employerBhytVnd);
    setMoneyCell(totRow.getCell(8), report.totals.employerBhtnVnd);
    setMoneyCell(totRow.getCell(9), report.totals.employerUnionVnd);
    setMoneyCell(totRow.getCell(10), report.totals.overtimeVnd);
    setMoneyCell(totRow.getCell(11), report.totals.attendanceBonusVnd);
    setMoneyCell(totRow.getCell(12), report.totals.perDayAllowanceVnd);
    setMoneyCell(totRow.getCell(13), report.totals.netVnd);
    setMoneyCell(totRow.getCell(14), report.totals.employerCostVnd);
    setDecimalCell(totRow.getCell(15), report.totals.floaterHoursLent);
    setDecimalCell(totRow.getCell(16), report.totals.floaterHoursBorrowed);
    setMoneyCell(totRow.getCell(17), report.totals.floaterCostLentVnd);
    setMoneyCell(totRow.getCell(18), report.totals.floaterCostBorrowedVnd);
    setSafeText(
      totRow.getCell(19),
      report.priorMonth?.momDeltaPct !== null && report.priorMonth?.momDeltaPct !== undefined
        ? `${report.priorMonth.momDeltaPct}%`
        : '',
    );
    totRow.font = { bold: true };
    totRow.commit();
    wsBranches.commit();

    // Sheet 3: Cross-Branch Floater Transfer
    const wsFloater = workbook.addWorksheet(
      (isVi ? '3. Điều chuyển liên chi nhánh' : '3. Cross-Branch Floater').slice(0, 31),
    );
    addTextRow(
      wsFloater,
      isVi
        ? [
            'Mã chi nhánh cho mượn',
            'Chi nhánh cho mượn (Gốc)',
            'Mã chi nhánh nhận',
            'Chi nhánh nhận (Làm thực tế)',
            'Số NV điều chuyển',
            'Số giờ điều chuyển',
            `Chi phí phân bổ (${currency})`,
          ]
        : [
            'From Branch Code',
            'From Branch (Home)',
            'To Branch Code',
            'To Branch (Host)',
            'Floater Employees',
            'Floater Hours',
            `Allocated Cost (${currency})`,
          ],
      true,
    );

    let transferHrs = money('0');
    let transferCost = money('0');
    for (const t of report.floaterTransfers) {
      const row = wsFloater.addRow([]);
      setSafeText(row.getCell(1), t.fromWorkLocationCode ?? '');
      setSafeText(row.getCell(2), t.fromWorkLocationName);
      setSafeText(row.getCell(3), t.toWorkLocationCode ?? '');
      setSafeText(row.getCell(4), t.toWorkLocationName);
      row.getCell(5).value = t.floaterEmployeeCount;
      row.getCell(5).numFmt = '#,##0';
      setDecimalCell(row.getCell(6), t.hours);
      setMoneyCell(row.getCell(7), t.costVnd);
      row.commit();
      transferHrs = transferHrs.plus(t.hours);
      transferCost = transferCost.plus(t.costVnd);
    }

    const floaterTotRow = wsFloater.addRow([]);
    setSafeText(floaterTotRow.getCell(1), '');
    setSafeText(floaterTotRow.getCell(2), isVi ? 'Tổng điều chuyển' : 'Total Floater Transfers');
    setSafeText(floaterTotRow.getCell(3), '');
    setSafeText(floaterTotRow.getCell(4), '');
    setSafeText(floaterTotRow.getCell(5), '');
    setDecimalCell(floaterTotRow.getCell(6), fixedHours(transferHrs));
    setMoneyCell(floaterTotRow.getCell(7), toMoney(transferCost));
    floaterTotRow.font = { bold: true };
    floaterTotRow.commit();
    wsFloater.commit();

    await workbook.commit();
  } catch (error) {
    sink.destroy();
    throw error;
  }

  await finished;
  return new Uint8Array(Buffer.concat(chunks));
}

/** Reads an exported branch payroll cost workbook and returns sheet names, formula count, and string cells. */
export async function inspectBranchPayrollCostWorkbook(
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

// -------------------------------------------------------------------------------------------------
// Owner/Admin-only Query & Command
// -------------------------------------------------------------------------------------------------

const targetOfBranchCost = (input: { runId?: string | undefined; legalEntityId?: string | undefined }) =>
  input.runId
    ? { type: 'hr.payroll_run', id: input.runId }
    : input.legalEntityId
      ? { type: 'kernel.legal_entity', id: input.legalEntityId }
      : null;

export const hrPayrollBranchCostGet = defineQuery({
  name: 'hr.payroll.branch_cost.get',
  input: zHrBranchPayrollCostAsk,
  access: MANAGERS,
  sensitive: true,
  target: targetOfBranchCost,
  auditDetail: () => ({ scope: 'hr.payroll_branch_cost' }),
  handler: async (ctx, input: HrBranchPayrollCostAsk): Promise<HrBranchPayrollCostResult> => {
    userOf(ctx.actor);
    const parsed = zHrBranchPayrollCostAsk.parse(input);
    const { report } = await computeBranchPayrollCostReport(ctx, parsed);
    return report;
  },
});

export const hrPayrollBranchCostExportXlsx = defineCommand({
  name: 'hr.payroll.branch_cost.export_xlsx',
  input: zHrBranchPayrollCostExportAsk,
  risk: 'R1',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOfBranchCost,
  writes: [],
  handler: async (
    ctx,
    input: HrBranchPayrollCostExportAsk,
  ): Promise<HrBranchPayrollCostExportResult> => {
    userOf(ctx.actor);
    const parsed = zHrBranchPayrollCostExportAsk.parse(input);
    const { report, legalEntityName, currency } = await computeBranchPayrollCostReport(ctx, parsed);
    const bytes = await buildBranchPayrollCostWorkbook(report, legalEntityName, parsed.lang, currency);
    const filename =
      parsed.lang === 'en'
        ? `branch-payroll-cost-${report.month}.xlsx`
        : `chi-phi-luong-chi-nhanh-${report.month}.xlsx`;

    // Zero raw VND amounts in WORM audit_event.
    ctx.audit({
      legalEntityId: report.legalEntityId,
      runId: report.runId,
      month: report.month,
      frozen: report.frozen,
      branchCount: report.branches.length,
      floaterTransferCount: report.floaterTransfers.length,
    });

    return zHrBranchPayrollCostExportResult.parse({
      filename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: Buffer.from(bytes).toString('base64'),
      sha256: createHash('sha256').update(bytes).digest('hex'),
      branchCount: report.branches.length,
      totalEmployerCostVnd: report.totals.employerCostVnd,
    });
  },
});

export const hrBranchPayrollCostQueries = [hrPayrollBranchCostGet];
export const hrBranchPayrollCostCommands = [hrPayrollBranchCostExportXlsx];
