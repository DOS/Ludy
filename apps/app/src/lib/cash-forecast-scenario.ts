// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic 90-day Cash Flow What-If Scenario Simulator engine (#12642).
// Runs strictly client-side with zero DB writes, zero AI calls, and zero JS floating-point arithmetic for money:
// every balance, delta, stress factor, and rounding step goes through decimal.js (@ludy/l10n-vn) using exact
// ISO 4217 currency minor units (CURRENCY_MINOR_UNITS: 0dp VND/JPY/KRW, 2dp USD/EUR/GBP/SGD, 3dp KWD/BHD).
import {
  CASH_FORECAST_CHECKPOINTS,
  CASH_FORECAST_DAYS,
  CASH_FORECAST_DIP_WINDOW_DAYS,
  CURRENCY_MINOR_UNITS,
  type CashForecast,
  type CashForecastDay,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';

export const SCENARIO_CSV_UTF8_BOM = '\uFEFF';

export const SCENARIO_AR_SHIFT_MIN = -30;
export const SCENARIO_AR_SHIFT_MAX = 60;
export const SCENARIO_OVERDUE_RECOVERY_MIN = 0;
export const SCENARIO_OVERDUE_RECOVERY_MAX = 100;
export const SCENARIO_OVERDUE_RECOVERY_DAY = 14;
export const SCENARIO_INFLOWS_STRESS_MIN = -50;
export const SCENARIO_INFLOWS_STRESS_MAX = 50;
export const SCENARIO_DAY_MIN = 0;
export const SCENARIO_DAY_MAX = CASH_FORECAST_DAYS;
export const SCENARIO_MONTHLY_INTERVAL_DAYS = 30;
export const SCENARIO_MAX_AMOUNT_INT_DIGITS = 15;

export const SCENARIO_PRESET_IDS = [
  'ar_delay_15',
  'recover_overdue_50',
  'new_hire',
  'equipment_capex',
] as const;
export type ScenarioPresetId = (typeof SCENARIO_PRESET_IDS)[number];

export interface ScenarioInputs {
  /** AR collection shift in days: positive = delayed collection, negative = faster collection. Clamped to [-30, 60]. */
  arShiftDays: number;
  /** Percentage (0..100) of overdue receivables (`overdueReceiptsNotCounted`) assumed collected on day 14. */
  overdueRecoveryPct: number;
  /** New recurring monthly expense amount (canonical or user-typed decimal string >= 0). */
  newMonthlyExpenseAmount: string;
  /** First day offset (0..90) when the new recurring monthly expense occurs, repeating every 30 days within 0..90. */
  newMonthlyExpenseStartDay: number;
  /** One-off CapEx / equipment purchase amount (canonical or user-typed decimal string >= 0). */
  oneOffExpenseAmount: string;
  /** Day offset (0..90) when the one-off CapEx / purchase outflow occurs. */
  oneOffExpenseDay: number;
  /** Expected inflows stress adjustment in percent (-50..+50). */
  inflowsStressPct: number;
}

export const DEFAULT_SCENARIO_INPUTS: Readonly<ScenarioInputs> = {
  arShiftDays: 0,
  overdueRecoveryPct: 0,
  newMonthlyExpenseAmount: '',
  newMonthlyExpenseStartDay: 15,
  oneOffExpenseAmount: '',
  oneOffExpenseDay: 10,
  inflowsStressPct: 0,
};

export interface ScenarioPreset {
  id: ScenarioPresetId;
  inputs: ScenarioInputs;
}

export type ScenarioAmountParseResult =
  | { valid: true; canonical: string; decimal: DecimalValue }
  | { valid: false; reason: 'invalid_format' | 'negative' | 'too_many_decimals' | 'too_large' };

export interface ScenarioCheckpointComparison {
  days: 30 | 60 | 90;
  date: string;
  baselineBalance: string;
  scenarioBalance: string;
  delta: string;
}

export type ScenarioCashDipStatus = 'clear' | 'avoided' | 'triggered' | 'persists';

export interface ScenarioCashDipComparison {
  status: ScenarioCashDipStatus;
  baselineHasDip: boolean;
  scenarioHasDip: boolean;
  baselineShortfall: string;
  scenarioShortfall: string;
  shortfallDelta: string;
  scenarioDipDate: string | null;
}

export interface ScenarioProjection {
  currency: string;
  minorUnits: number;
  active: boolean;
  series: CashForecastDay[];
  baselineLow: CashForecastDay;
  low: CashForecastDay;
  lowDelta: string;
  checkpoints: ScenarioCheckpointComparison[];
  cashDip: ScenarioCashDipComparison;
  overdueRecoveredAmount: string;
  totalDelta90: string;
}

export interface ScenarioCsvLabels {
  headers: {
    section: string;
    day: string;
    date: string;
    metric: string;
    baseline: string;
    scenario: string;
    delta: string;
    currency: string;
    notes: string;
  };
  sections: {
    summary: string;
    assumptions: string;
    daily: string;
  };
  metrics: {
    checkpoint30: string;
    checkpoint60: string;
    checkpoint90: string;
    lowestBalance: string;
    cashDip30: string;
    dailyBalance: string;
    arShiftDays: string;
    overdueRecoveryPct: string;
    newMonthlyExpense: string;
    oneOffExpense: string;
    inflowsStressPct: string;
  };
  dipStatuses: Readonly<Record<ScenarioCashDipStatus, string>>;
  daysUnit: (days: number) => string;
  dayOffsetLabel: (day: number) => string;
  percentUnit: (pct: number) => string;
  lowestDateNote: (baselineDate: string, scenarioDate: string) => string;
  overdueRecoveryNote: (day: number, recoveredAmount: string) => string;
  recurringStartNote: (startDay: number) => string;
  oneOffDayNote: (day: number) => string;
  inflowTimingNote: string;
  truncatedWarning: string;
}

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const PLAIN_UNSIGNED_DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const LEADING_CONTROL_OR_INVISIBLE_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
const RAW_CONTROL_OR_INVISIBLE_PREFIX_RE = /^[\t\r\n\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/u;
const FORMULA_START_RE = /^[=+\-@]/;
const AMBIGUOUS_THOUSANDS_COMMA_RE = /^\d{1,3},\d{3}$/;

export function normalizeScenarioCurrency(currency?: string | null): string {
  const code = currency?.trim().toUpperCase();
  return code && /^[A-Z]{3}$/.test(code) ? code : 'VND';
}

export function scenarioCurrencyMinorUnits(currency?: string | null): number {
  const code = normalizeScenarioCurrency(currency);
  return CURRENCY_MINOR_UNITS[code] ?? 0;
}

export function clampScenarioInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min > 0 ? min : max < 0 ? max : 0;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded === 0 ? 0 : rounded;
}

export function quantizeScenarioDecimal(value: DecimalValue, minorUnits: number): DecimalValue {
  const rounded = value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  return rounded.isZero() ? ZERO : rounded;
}

export function formatScenarioDecimal(value: DecimalValue, minorUnits: number): string {
  return quantizeScenarioDecimal(value, minorUnits).toFixed(minorUnits);
}

/**
 * Parses a user-entered non-negative money string strictly via decimal.js without JS floats.
 * Empty input is treated as canonical zero (`0`, `0.00`, or `0.000`).
 */
export function parseScenarioAmountInput(raw: string, minorUnits: number): ScenarioAmountParseResult {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { valid: true, canonical: formatScenarioDecimal(ZERO, minorUnits), decimal: ZERO };
  }
  if (trimmed.startsWith('-')) {
    return { valid: false, reason: 'negative' };
  }
  // Allow single comma as decimal mark for locales such as Vietnamese when currency supports decimals,
  // but reject ambiguous 3-digit grouping patterns like "1,500" in 3/4-decimal currencies (KWD/BHD/CLF).
  let normalized = trimmed.replace(/\s+/g, '');
  if (minorUnits > 0 && !normalized.includes('.') && normalized.split(',').length === 2) {
    if (minorUnits >= 3 && AMBIGUOUS_THOUSANDS_COMMA_RE.test(normalized)) {
      return { valid: false, reason: 'invalid_format' };
    }
    normalized = normalized.replace(',', '.');
  }
  const match = PLAIN_UNSIGNED_DECIMAL_RE.exec(normalized);
  if (!match) {
    // Distinguish fractional digits typed in a 0-decimal currency (e.g. "10.5" or "10,5" in VND).
    if (minorUnits === 0 && /^\d+[.,]\d+$/.test(normalized)) {
      return { valid: false, reason: 'too_many_decimals' };
    }
    return { valid: false, reason: 'invalid_format' };
  }
  const intPart = (match[1] ?? '').replace(/^0+(?=\d)/, '');
  const fracPart = match[2] ?? '';
  if (intPart.length > SCENARIO_MAX_AMOUNT_INT_DIGITS) {
    return { valid: false, reason: 'too_large' };
  }
  if (fracPart.length > minorUnits) {
    return { valid: false, reason: 'too_many_decimals' };
  }
  const dec = quantizeScenarioDecimal(money(normalized), minorUnits);
  return { valid: true, canonical: formatScenarioDecimal(dec, minorUnits), decimal: dec };
}

/**
 * Returns currency-realistic OPC/SME 1-click presets sized appropriately for 0dp (VND/JPY/KRW),
 * 2dp (USD/EUR/GBP/SGD), and 3dp (KWD/BHD) book currencies.
 */
export function getScenarioPresets(currency?: string | null): readonly ScenarioPreset[] {
  const code = normalizeScenarioCurrency(currency);
  const minorUnits = scenarioCurrencyMinorUnits(code);
  let hireAmount = '3000.00';
  let capexAmount = '5000.00';

  if (code === 'VND') {
    hireAmount = '15000000';
    capexAmount = '30000000';
  } else if (code === 'KRW') {
    hireAmount = '3000000';
    capexAmount = '5000000';
  } else if (code === 'JPY') {
    hireAmount = '300000';
    capexAmount = '500000';
  } else if (minorUnits === 3) {
    hireAmount = '800.000';
    capexAmount = '1500.000';
  } else if (minorUnits === 4) {
    hireAmount = '100.0000';
    capexAmount = '200.0000';
  } else if (minorUnits === 0) {
    hireAmount = '15000';
    capexAmount = '30000';
  } else {
    hireAmount = formatScenarioDecimal(money('3000'), minorUnits);
    capexAmount = formatScenarioDecimal(money('5000'), minorUnits);
  }

  return [
    {
      id: 'ar_delay_15',
      inputs: { ...DEFAULT_SCENARIO_INPUTS, arShiftDays: 15 },
    },
    {
      id: 'recover_overdue_50',
      inputs: { ...DEFAULT_SCENARIO_INPUTS, overdueRecoveryPct: 50 },
    },
    {
      id: 'new_hire',
      inputs: {
        ...DEFAULT_SCENARIO_INPUTS,
        newMonthlyExpenseAmount: hireAmount,
        newMonthlyExpenseStartDay: 15,
      },
    },
    {
      id: 'equipment_capex',
      inputs: {
        ...DEFAULT_SCENARIO_INPUTS,
        oneOffExpenseAmount: capexAmount,
        oneOffExpenseDay: 10,
      },
    },
  ];
}

export function isScenarioActive(inputs: ScenarioInputs, currency?: string | null): boolean {
  const minorUnits = scenarioCurrencyMinorUnits(currency);
  if (clampScenarioInt(inputs.arShiftDays, SCENARIO_AR_SHIFT_MIN, SCENARIO_AR_SHIFT_MAX) !== 0) return true;
  if (clampScenarioInt(inputs.overdueRecoveryPct, SCENARIO_OVERDUE_RECOVERY_MIN, SCENARIO_OVERDUE_RECOVERY_MAX) !== 0) {
    return true;
  }
  if (clampScenarioInt(inputs.inflowsStressPct, SCENARIO_INFLOWS_STRESS_MIN, SCENARIO_INFLOWS_STRESS_MAX) !== 0) {
    return true;
  }
  const monthly = parseScenarioAmountInput(inputs.newMonthlyExpenseAmount, minorUnits);
  if (monthly.valid && monthly.decimal.greaterThan(ZERO)) return true;
  const oneOff = parseScenarioAmountInput(inputs.oneOffExpenseAmount, minorUnits);
  if (oneOff.valid && oneOff.decimal.greaterThan(ZERO)) return true;
  return false;
}

export function hasNonDefaultScenarioInputs(inputs: ScenarioInputs): boolean {
  return (
    inputs.arShiftDays !== DEFAULT_SCENARIO_INPUTS.arShiftDays ||
    inputs.overdueRecoveryPct !== DEFAULT_SCENARIO_INPUTS.overdueRecoveryPct ||
    inputs.newMonthlyExpenseAmount !== DEFAULT_SCENARIO_INPUTS.newMonthlyExpenseAmount ||
    inputs.newMonthlyExpenseStartDay !== DEFAULT_SCENARIO_INPUTS.newMonthlyExpenseStartDay ||
    inputs.oneOffExpenseAmount !== DEFAULT_SCENARIO_INPUTS.oneOffExpenseAmount ||
    inputs.oneOffExpenseDay !== DEFAULT_SCENARIO_INPUTS.oneOffExpenseDay ||
    inputs.inflowsStressPct !== DEFAULT_SCENARIO_INPUTS.inflowsStressPct
  );
}

export function matchActivePresetId(
  inputs: ScenarioInputs,
  presets: readonly ScenarioPreset[],
): ScenarioPresetId | null {
  for (const preset of presets) {
    const p = preset.inputs;
    if (
      inputs.arShiftDays === p.arShiftDays &&
      inputs.overdueRecoveryPct === p.overdueRecoveryPct &&
      inputs.newMonthlyExpenseAmount.trim() === p.newMonthlyExpenseAmount.trim() &&
      inputs.newMonthlyExpenseStartDay === p.newMonthlyExpenseStartDay &&
      inputs.oneOffExpenseAmount.trim() === p.oneOffExpenseAmount.trim() &&
      inputs.oneOffExpenseDay === p.oneOffExpenseDay &&
      inputs.inflowsStressPct === p.inflowsStressPct
    ) {
      return preset.id;
    }
  }
  return null;
}

/**
 * Allocates exact cumulative expected receipts across each 30-day checkpoint window (`[0..30]`, `[31..60]`, `[61..90]`)
 * onto daily slots strictly in decimal.js, preserving bucket sums to the exact currency minor unit.
 * Uses observed positive daily balance jumps where present, falling back to even daily distribution when
 * outflows mask inflows on every day of a window.
 */
function extractDailyInflows(data: CashForecast, minorUnits: number): DecimalValue[] {
  const n = data.series.length;
  const inflows: DecimalValue[] = Array.from({ length: n }, () => ZERO);
  if (n === 0) return inflows;

  const netFlows: DecimalValue[] = Array.from({ length: n }, () => ZERO);
  const opening = money(data.openingCash);
  netFlows[0] = money(data.series[0]!.balance).minus(opening);
  for (let i = 1; i < n; i += 1) {
    netFlows[i] = money(data.series[i]!.balance).minus(money(data.series[i - 1]!.balance));
  }

  const cp30 = data.checkpoints.find((c) => c.days === 30);
  const cp60 = data.checkpoints.find((c) => c.days === 60);
  const cp90 = data.checkpoints.find((c) => c.days === 90);

  const r30 = Decimal.max(money(cp30?.receipts ?? '0'), ZERO);
  const r60 = Decimal.max(money(cp60?.receipts ?? cp30?.receipts ?? '0'), r30);
  const r90 = Decimal.max(money(cp90?.receipts ?? cp60?.receipts ?? cp30?.receipts ?? '0'), r60);

  const buckets: Array<{ start: number; end: number; total: DecimalValue }> = [
    { start: 0, end: Math.min(30, n - 1), total: quantizeScenarioDecimal(r30, minorUnits) },
    { start: 31, end: Math.min(60, n - 1), total: quantizeScenarioDecimal(r60.minus(r30), minorUnits) },
    { start: 61, end: Math.min(90, n - 1), total: quantizeScenarioDecimal(r90.minus(r60), minorUnits) },
  ];

  for (const bucket of buckets) {
    if (bucket.start > bucket.end || bucket.total.lessThanOrEqualTo(ZERO)) continue;
    let positiveSum = ZERO;
    let largestIdx = -1;
    let largestPos = ZERO;
    for (let d = bucket.start; d <= bucket.end; d += 1) {
      const flow = netFlows[d]!;
      if (flow.greaterThan(ZERO)) {
        positiveSum = positiveSum.plus(flow);
        if (flow.greaterThan(largestPos)) {
          largestPos = flow;
          largestIdx = d;
        }
      }
    }

    if (positiveSum.greaterThan(ZERO) && largestIdx !== -1) {
      if (positiveSum.greaterThanOrEqualTo(bucket.total)) {
        // Observed positive net jumps cover the entire bucket: scale proportionally (never exceeding each day's jump).
        let allocated = ZERO;
        for (let d = bucket.start; d <= bucket.end; d += 1) {
          const flow = netFlows[d]!;
          if (!flow.greaterThan(ZERO)) continue;
          // Floor each daily share so allocated <= bucket.total and remainder >= 0 (never negative daily inflows).
          const share = bucket.total.times(flow).div(positiveSum).toDecimalPlaces(minorUnits, Decimal.ROUND_DOWN);
          inflows[d] = inflows[d]!.plus(share);
          allocated = allocated.plus(share);
        }
        const remainder = quantizeScenarioDecimal(bucket.total.minus(allocated), minorUnits);
        if (remainder.greaterThan(ZERO)) {
          inflows[largestIdx] = inflows[largestIdx]!.plus(remainder);
        }
      } else {
        // Some receipts were offset by same-day outflows (bucket.total > positiveSum):
        // cap each positive day at its observed net jump so masked receipts are never concentrated on a small positive day,
        // and distribute the masked residual uniformly across the window.
        let allocated = ZERO;
        for (let d = bucket.start; d <= bucket.end; d += 1) {
          const flow = netFlows[d]!;
          if (!flow.greaterThan(ZERO)) continue;
          const observed = quantizeScenarioDecimal(flow, minorUnits);
          inflows[d] = inflows[d]!.plus(observed);
          allocated = allocated.plus(observed);
        }
        const maskedResidual = quantizeScenarioDecimal(bucket.total.minus(allocated), minorUnits);
        if (maskedResidual.greaterThan(ZERO)) {
          const evenStart = bucket.start === 0 && bucket.end >= 1 ? 1 : bucket.start;
          const count = bucket.end - evenStart + 1;
          const perDay = maskedResidual.div(count).toDecimalPlaces(minorUnits, Decimal.ROUND_DOWN);
          let residualAllocated = ZERO;
          for (let d = evenStart; d <= bucket.end; d += 1) {
            inflows[d] = inflows[d]!.plus(perDay);
            residualAllocated = residualAllocated.plus(perDay);
          }
          const remainder = quantizeScenarioDecimal(maskedResidual.minus(residualAllocated), minorUnits);
          if (remainder.greaterThan(ZERO)) {
            inflows[bucket.end] = inflows[bucket.end]!.plus(remainder);
          }
        }
      }
    } else {
      const evenStart = bucket.start === 0 && bucket.end >= 1 ? 1 : bucket.start;
      const count = bucket.end - evenStart + 1;
      const perDay = bucket.total.div(count).toDecimalPlaces(minorUnits, Decimal.ROUND_DOWN);
      let allocated = ZERO;
      for (let d = evenStart; d <= bucket.end; d += 1) {
        inflows[d] = inflows[d]!.plus(perDay);
        allocated = allocated.plus(perDay);
      }
      const remainder = quantizeScenarioDecimal(bucket.total.minus(allocated), minorUnits);
      if (remainder.greaterThan(ZERO)) {
        inflows[bucket.end] = inflows[bucket.end]!.plus(remainder);
      }
    }
  }

  return inflows;
}

/**
 * Computes a pure 90-day What-If cash-flow projection strictly via decimal.js.
 */
export function projectCashForecastScenario(
  data: CashForecast,
  inputs: ScenarioInputs,
  currency?: string | null,
): ScenarioProjection {
  const code = normalizeScenarioCurrency(currency);
  const minorUnits = scenarioCurrencyMinorUnits(code);
  const n = data.series.length;
  const maxDay = Math.max(0, n - 1);

  const arShiftDays = clampScenarioInt(inputs.arShiftDays, SCENARIO_AR_SHIFT_MIN, SCENARIO_AR_SHIFT_MAX);
  const overdueRecoveryPct = clampScenarioInt(
    inputs.overdueRecoveryPct,
    SCENARIO_OVERDUE_RECOVERY_MIN,
    SCENARIO_OVERDUE_RECOVERY_MAX,
  );
  const inflowsStressPct = clampScenarioInt(
    inputs.inflowsStressPct,
    SCENARIO_INFLOWS_STRESS_MIN,
    SCENARIO_INFLOWS_STRESS_MAX,
  );
  const monthlyStartDay = clampScenarioInt(inputs.newMonthlyExpenseStartDay, SCENARIO_DAY_MIN, maxDay);
  const oneOffDay = clampScenarioInt(inputs.oneOffExpenseDay, SCENARIO_DAY_MIN, maxDay);

  const parsedMonthly = parseScenarioAmountInput(inputs.newMonthlyExpenseAmount, minorUnits);
  const monthlyExpense = parsedMonthly.valid ? parsedMonthly.decimal : ZERO;
  const parsedOneOff = parseScenarioAmountInput(inputs.oneOffExpenseAmount, minorUnits);
  const oneOffExpense = parsedOneOff.valid ? parsedOneOff.decimal : ZERO;

  const active = isScenarioActive(inputs, code);
  const deltaFlows: DecimalValue[] = Array.from({ length: n }, () => ZERO);

  // 1 & 2. Expected inflows timing shift + expected inflows stress %
  // Uses cumulative decimal.js rounding for inflowsStressPct so 30/60/90-day totals stay exact to the minor unit.
  if (n > 0 && (arShiftDays !== 0 || inflowsStressPct !== 0)) {
    const dailyInflows = extractDailyInflows(data, minorUnits);
    const stressFactor = HUNDRED.plus(inflowsStressPct).div(HUNDRED);
    let cumulativeBase = ZERO;
    let prevCumulativeStressed = ZERO;
    for (let d = 0; d < n; d += 1) {
      const baseInflow = dailyInflows[d]!;
      if (baseInflow.isZero()) continue;
      cumulativeBase = cumulativeBase.plus(baseInflow);
      let stressedInflow: DecimalValue;
      if (inflowsStressPct === 0) {
        stressedInflow = baseInflow;
      } else {
        const nextCumulativeStressed = quantizeScenarioDecimal(cumulativeBase.times(stressFactor), minorUnits);
        stressedInflow = quantizeScenarioDecimal(nextCumulativeStressed.minus(prevCumulativeStressed), minorUnits);
        prevCumulativeStressed = nextCumulativeStressed;
      }
      deltaFlows[d] = deltaFlows[d]!.minus(baseInflow);
      const targetDay = d + arShiftDays;
      if (targetDay <= maxDay) {
        const clampedTarget = targetDay < 0 ? 0 : targetDay;
        deltaFlows[clampedTarget] = deltaFlows[clampedTarget]!.plus(stressedInflow);
      }
    }
  }

  // 3. Overdue AR recovery %
  const overduePool = Decimal.max(money(data.overdueReceiptsNotCounted), ZERO);
  const overdueRecovered =
    overdueRecoveryPct > 0 && overduePool.greaterThan(ZERO)
      ? quantizeScenarioDecimal(overduePool.times(overdueRecoveryPct).div(HUNDRED), minorUnits)
      : ZERO;
  if (n > 0 && overdueRecovered.greaterThan(ZERO)) {
    const recoveryDay = Math.min(SCENARIO_OVERDUE_RECOVERY_DAY, maxDay);
    deltaFlows[recoveryDay] = deltaFlows[recoveryDay]!.plus(overdueRecovered);
  }

  // 4. New recurring monthly expense (repeats every 30 days from startDay within 0..maxDay)
  if (n > 0 && monthlyExpense.greaterThan(ZERO)) {
    for (let d = monthlyStartDay; d <= maxDay; d += SCENARIO_MONTHLY_INTERVAL_DAYS) {
      deltaFlows[d] = deltaFlows[d]!.minus(monthlyExpense);
    }
  }

  // 5. One-off CapEx / purchase outflow
  if (n > 0 && oneOffExpense.greaterThan(ZERO)) {
    deltaFlows[oneOffDay] = deltaFlows[oneOffDay]!.minus(oneOffExpense);
  }

  // Build daily scenario series & cumulative deltas
  const cumulativeDeltas: DecimalValue[] = Array.from({ length: n }, () => ZERO);
  const series: CashForecastDay[] = [];
  let runningDelta = ZERO;
  let scenarioLowDecimal: DecimalValue | null = null;
  let scenarioLowDate = data.low.date;

  for (let i = 0; i < n; i += 1) {
    runningDelta = quantizeScenarioDecimal(runningDelta.plus(deltaFlows[i]!), minorUnits);
    cumulativeDeltas[i] = runningDelta;
    const baseDay = data.series[i]!;
    const scenBal = quantizeScenarioDecimal(money(baseDay.balance).plus(runningDelta), minorUnits);
    series.push({
      date: baseDay.date,
      balance: formatScenarioDecimal(scenBal, minorUnits),
    });
    if (scenarioLowDecimal === null || scenBal.lessThan(scenarioLowDecimal)) {
      scenarioLowDecimal = scenBal;
      scenarioLowDate = baseDay.date;
    }
  }

  const baselineLowDecimal = quantizeScenarioDecimal(money(data.low.balance), minorUnits);
  const baselineLow: CashForecastDay = {
    date: data.low.date,
    balance: formatScenarioDecimal(baselineLowDecimal, minorUnits),
  };
  const resolvedScenarioLowDecimal = scenarioLowDecimal ?? baselineLowDecimal;
  const low: CashForecastDay = {
    date: scenarioLowDate,
    balance: formatScenarioDecimal(resolvedScenarioLowDecimal, minorUnits),
  };
  const lowDelta = formatScenarioDecimal(resolvedScenarioLowDecimal.minus(baselineLowDecimal), minorUnits);

  // Build 30 / 60 / 90-day checkpoint comparison
  const checkpoints: ScenarioCheckpointComparison[] = CASH_FORECAST_CHECKPOINTS.map((days) => {
    const cp = data.checkpoints.find((c) => c.days === days);
    const cpIndex = n > 0 ? Math.min(days, maxDay) : -1;
    const cumDelta = cpIndex >= 0 ? cumulativeDeltas[cpIndex]! : ZERO;
    const baseBal = quantizeScenarioDecimal(
      money(cp?.balance ?? (cpIndex >= 0 ? data.series[cpIndex]!.balance : data.openingCash)),
      minorUnits,
    );
    const scenBal = quantizeScenarioDecimal(baseBal.plus(cumDelta), minorUnits);
    return {
      days,
      date: cp?.date ?? (cpIndex >= 0 ? data.series[cpIndex]!.date : data.asOf),
      baselineBalance: formatScenarioDecimal(baseBal, minorUnits),
      scenarioBalance: formatScenarioDecimal(scenBal, minorUnits),
      delta: formatScenarioDecimal(scenBal.minus(baseBal), minorUnits),
    };
  });

  // 30-day Cash-Dip trigger / avoidance comparison
  const dipEnd = Math.min(CASH_FORECAST_DIP_WINDOW_DAYS, maxDay);
  let baselineDipMin: DecimalValue | null = null;
  let scenarioDipMin: DecimalValue | null = null;
  let scenarioDipDate: string | null = null;
  if (n > 0) {
    for (let i = 0; i <= dipEnd; i += 1) {
      const baseBal = quantizeScenarioDecimal(money(data.series[i]!.balance), minorUnits);
      if (baselineDipMin === null || baseBal.lessThan(baselineDipMin)) {
        baselineDipMin = baseBal;
      }
      const scenBal = money(series[i]!.balance);
      if (scenarioDipMin === null || scenBal.lessThan(scenarioDipMin)) {
        scenarioDipMin = scenBal;
        scenarioDipDate = series[i]!.date;
      }
    }
  }

  const baselineHasDip = Boolean(data.cashDipAlert) || (baselineDipMin !== null && baselineDipMin.lessThan(ZERO));
  const baselineShortfallDec = data.cashDipAlert
    ? quantizeScenarioDecimal(money(data.cashDipAlert.shortfall), minorUnits)
    : baselineDipMin !== null && baselineDipMin.lessThan(ZERO)
      ? quantizeScenarioDecimal(baselineDipMin.abs(), minorUnits)
      : ZERO;

  const scenarioHasDip = n === 0 ? baselineHasDip : scenarioDipMin !== null && scenarioDipMin.lessThan(ZERO);
  const scenarioShortfallDec =
    n === 0
      ? baselineShortfallDec
      : scenarioHasDip && scenarioDipMin !== null
        ? quantizeScenarioDecimal(scenarioDipMin.abs(), minorUnits)
        : ZERO;
  const resolvedScenarioDipDate = n === 0 ? (data.cashDipAlert?.date ?? null) : scenarioHasDip ? scenarioDipDate : null;

  let dipStatus: ScenarioCashDipStatus;
  if (baselineHasDip && !scenarioHasDip) dipStatus = 'avoided';
  else if (!baselineHasDip && scenarioHasDip) dipStatus = 'triggered';
  else if (baselineHasDip && scenarioHasDip) dipStatus = 'persists';
  else dipStatus = 'clear';

  const cashDip: ScenarioCashDipComparison = {
    status: dipStatus,
    baselineHasDip,
    scenarioHasDip,
    baselineShortfall: formatScenarioDecimal(baselineShortfallDec, minorUnits),
    scenarioShortfall: formatScenarioDecimal(scenarioShortfallDec, minorUnits),
    shortfallDelta: formatScenarioDecimal(scenarioShortfallDec.minus(baselineShortfallDec), minorUnits),
    scenarioDipDate: resolvedScenarioDipDate,
  };

  const totalDelta90 = checkpoints[checkpoints.length - 1]?.delta ?? formatScenarioDecimal(ZERO, minorUnits);

  return {
    currency: code,
    minorUnits,
    active,
    series,
    baselineLow,
    low,
    lowDelta,
    checkpoints,
    cashDip,
    overdueRecoveredAmount: formatScenarioDecimal(overdueRecovered, minorUnits),
    totalDelta90,
  };
}

/**
 * Escapes a text CSV cell per RFC 4180 and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, control characters, whitespace, and invisible Unicode prefixes such as BOM/ZWSP).
 */
export function sanitizeScenarioCsvCell(raw: string): string {
  const strippedLeading = raw.replace(LEADING_CONTROL_OR_INVISIBLE_RE, '');
  const needsNeutralize =
    RAW_CONTROL_OR_INVISIBLE_PREFIX_RE.test(raw) ||
    FORMULA_START_RE.test(raw) ||
    FORMULA_START_RE.test(strippedLeading);
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Formats a canonical signed decimal cell for RFC 4180 CSV without JS floating-point conversion,
 * neutralizing any non-decimal or formula-like/control-prefixed payload.
 */
export function formatScenarioCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(raw)) {
    return NEGATIVE_ZERO_RE.test(raw) ? raw.slice(1) : raw;
  }
  return sanitizeScenarioCsvCell(raw);
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV comparing Baseline vs Scenario
 * across 30/60/90-day checkpoints, lowest balance, 30-day cash dip, active assumptions, and all 91 daily balances.
 */
export function buildCashForecastScenarioCsv(
  data: CashForecast,
  inputs: ScenarioInputs,
  projection: ScenarioProjection,
  labels: ScenarioCsvLabels,
): string {
  const currency = projection.currency;
  const header = [
    labels.headers.section,
    labels.headers.day,
    labels.headers.date,
    labels.headers.metric,
    labels.headers.baseline,
    labels.headers.scenario,
    labels.headers.delta,
    labels.headers.currency,
    labels.headers.notes,
  ];
  const lines: string[] = [header.map(sanitizeScenarioCsvCell).join(',')];

  const pushRow = (row: {
    section: string;
    day: string;
    date: string;
    metric: string;
    baseline: string;
    scenario: string;
    delta: string;
    numeric?: boolean;
    notes?: string;
  }): void => {
    const formatVal = row.numeric ? formatScenarioCsvDecimalCell : sanitizeScenarioCsvCell;
    lines.push(
      [
        sanitizeScenarioCsvCell(row.section),
        sanitizeScenarioCsvCell(row.day),
        sanitizeScenarioCsvCell(row.date),
        sanitizeScenarioCsvCell(row.metric),
        formatVal(row.baseline),
        formatVal(row.scenario),
        formatVal(row.delta),
        sanitizeScenarioCsvCell(currency),
        sanitizeScenarioCsvCell(row.notes ?? ''),
      ].join(','),
    );
  };

  // Summary section: 30/60/90 checkpoints, lowest balance, 30-day cash dip
  const cpMetrics: Record<30 | 60 | 90, string> = {
    30: labels.metrics.checkpoint30,
    60: labels.metrics.checkpoint60,
    90: labels.metrics.checkpoint90,
  };
  for (const cp of projection.checkpoints) {
    pushRow({
      section: labels.sections.summary,
      day: String(cp.days),
      date: cp.date,
      metric: cpMetrics[cp.days],
      baseline: cp.baselineBalance,
      scenario: cp.scenarioBalance,
      delta: cp.delta,
      numeric: true,
      notes: data.truncated ? labels.truncatedWarning : '',
    });
  }

  pushRow({
    section: labels.sections.summary,
    day: '',
    date: projection.low.date,
    metric: labels.metrics.lowestBalance,
    baseline: projection.baselineLow.balance,
    scenario: projection.low.balance,
    delta: projection.lowDelta,
    numeric: true,
    notes: labels.lowestDateNote(projection.baselineLow.date, projection.low.date),
  });

  pushRow({
    section: labels.sections.summary,
    day: String(CASH_FORECAST_DIP_WINDOW_DAYS),
    date: projection.cashDip.scenarioDipDate ?? data.cashDipAlert?.date ?? '',
    metric: labels.metrics.cashDip30,
    baseline: projection.cashDip.baselineShortfall,
    scenario: projection.cashDip.scenarioShortfall,
    delta: projection.cashDip.shortfallDelta,
    numeric: true,
    notes: labels.dipStatuses[projection.cashDip.status],
  });

  // Assumptions section
  const arShift = clampScenarioInt(inputs.arShiftDays, SCENARIO_AR_SHIFT_MIN, SCENARIO_AR_SHIFT_MAX);
  const overduePct = clampScenarioInt(
    inputs.overdueRecoveryPct,
    SCENARIO_OVERDUE_RECOVERY_MIN,
    SCENARIO_OVERDUE_RECOVERY_MAX,
  );
  const stressPct = clampScenarioInt(
    inputs.inflowsStressPct,
    SCENARIO_INFLOWS_STRESS_MIN,
    SCENARIO_INFLOWS_STRESS_MAX,
  );
  const maxDay = Math.max(0, data.series.length - 1);
  const monthlyStart = clampScenarioInt(inputs.newMonthlyExpenseStartDay, SCENARIO_DAY_MIN, maxDay);
  const oneOffDay = clampScenarioInt(inputs.oneOffExpenseDay, SCENARIO_DAY_MIN, maxDay);
  const parsedMonthly = parseScenarioAmountInput(inputs.newMonthlyExpenseAmount, projection.minorUnits);
  const parsedOneOff = parseScenarioAmountInput(inputs.oneOffExpenseAmount, projection.minorUnits);

  const recoveryDay = Math.min(SCENARIO_OVERDUE_RECOVERY_DAY, maxDay);
  pushRow({
    section: labels.sections.assumptions,
    day: '',
    date: data.asOf,
    metric: labels.metrics.arShiftDays,
    baseline: labels.daysUnit(0),
    scenario: labels.daysUnit(arShift),
    delta: labels.daysUnit(arShift),
    numeric: false,
    notes: labels.inflowTimingNote,
  });

  pushRow({
    section: labels.sections.assumptions,
    day: String(recoveryDay),
    date: data.series[recoveryDay]?.date ?? data.asOf,
    metric: labels.metrics.overdueRecoveryPct,
    baseline: labels.percentUnit(0),
    scenario: labels.percentUnit(overduePct),
    delta: projection.overdueRecoveredAmount,
    numeric: false,
    notes: labels.overdueRecoveryNote(recoveryDay, projection.overdueRecoveredAmount),
  });

  pushRow({
    section: labels.sections.assumptions,
    day: String(monthlyStart),
    date: data.series[monthlyStart]?.date ?? data.asOf,
    metric: labels.metrics.newMonthlyExpense,
    baseline: formatScenarioDecimal(ZERO, projection.minorUnits),
    scenario: parsedMonthly.valid ? parsedMonthly.canonical : formatScenarioDecimal(ZERO, projection.minorUnits),
    delta: parsedMonthly.valid ? parsedMonthly.canonical : formatScenarioDecimal(ZERO, projection.minorUnits),
    numeric: true,
    notes: labels.recurringStartNote(monthlyStart),
  });

  pushRow({
    section: labels.sections.assumptions,
    day: String(oneOffDay),
    date: data.series[oneOffDay]?.date ?? data.asOf,
    metric: labels.metrics.oneOffExpense,
    baseline: formatScenarioDecimal(ZERO, projection.minorUnits),
    scenario: parsedOneOff.valid ? parsedOneOff.canonical : formatScenarioDecimal(ZERO, projection.minorUnits),
    delta: parsedOneOff.valid ? parsedOneOff.canonical : formatScenarioDecimal(ZERO, projection.minorUnits),
    numeric: true,
    notes: labels.oneOffDayNote(oneOffDay),
  });

  pushRow({
    section: labels.sections.assumptions,
    day: '',
    date: data.asOf,
    metric: labels.metrics.inflowsStressPct,
    baseline: labels.percentUnit(0),
    scenario: labels.percentUnit(stressPct),
    delta: labels.percentUnit(stressPct),
    numeric: false,
    notes: labels.inflowTimingNote,
  });

  // Daily 90-day comparison section
  for (let i = 0; i < data.series.length; i += 1) {
    const baseDay = data.series[i]!;
    const scenDay = projection.series[i] ?? baseDay;
    const baseDec = quantizeScenarioDecimal(money(baseDay.balance), projection.minorUnits);
    const scenDec = quantizeScenarioDecimal(money(scenDay.balance), projection.minorUnits);
    pushRow({
      section: labels.sections.daily,
      day: labels.dayOffsetLabel(i),
      date: baseDay.date,
      metric: labels.metrics.dailyBalance,
      baseline: formatScenarioDecimal(baseDec, projection.minorUnits),
      scenario: formatScenarioDecimal(scenDec, projection.minorUnits),
      delta: formatScenarioDecimal(scenDec.minus(baseDec), projection.minorUnits),
      numeric: true,
    });
  }

  return `${SCENARIO_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeScenarioCsvFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function scenarioCsvFilename(asOf: string, orgSlug?: string): string {
  const slugSegment = orgSlug ? sanitizeScenarioCsvFilenameSegment(orgSlug, '') : '';
  const asOfSegment = sanitizeScenarioCsvFilenameSegment(asOf, 'as-of');
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return `${prefix}cash-forecast-scenario-${asOfSegment}.csv`;
}

export function downloadScenarioCsv(filename: string, csvContent: string): void {
  const withoutExt = filename.replace(/\.csv$/i, '');
  const safeFilename = `${sanitizeScenarioCsvFilenameSegment(withoutExt, 'cash-forecast-scenario', 120)}.csv`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1000);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
