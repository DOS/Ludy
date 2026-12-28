// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for Wave 30-4 (Refs #13359):
// - Project budget / minimum gross-margin% target input validation and status resolution
// - Interactive overhead allocation preview calculations using decimal.js (@ludy/l10n-vn)
//   so allocated totals tie 100% to the source overhead pool with zero JS floating-point math.
import {
  type CostObjectKind,
  type CostingOverheadAccountPoolOut,
  type CostingOverheadMethod,
  type CostingOverheadPreviewOut,
  type CostingProjectPnlBucketOut,
  type CostingProjectTargetFlag,
  type CostingProjectTargetStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { COST_OBJECT_CODE_MAX } from './costing-project-pnl.ts';

type DecimalNum = InstanceType<typeof Decimal>;

const ZERO: DecimalNum = money('0');
const ONE_HUNDRED: DecimalNum = money('100');
const MAX_TARGET_BUDGET = money('1000000000000000');
const BUDGET_FORMAT_RE = /^\d{1,16}(?:\.\d{1,2})?$/;
const PCT_FORMAT_RE = /^-?\d{1,3}(?:\.\d{1,2})?$/;
const MANUAL_PCT_FORMAT_RE = /^\d{1,3}(?:\.\d{1,4})?$/;
const OVERHEAD_MONTH_RE = /^(?:20\d{2}|2100)-(?:0[1-9]|1[0-2])$/;
const RESERVED_CODES = new Set(['UNASSIGNED', 'OTHER_ASSIGNED']);

const ZERO_DECIMAL_CURRENCIES = new Set([
  'BIF', 'CLP', 'DJF', 'GNF', 'ISK', 'JPY', 'KMF', 'KRW', 'PYG', 'RWF', 'UGX', 'VND', 'VUV', 'XAF', 'XOF', 'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND']);

const MANAGER_ROLES = new Set(['owner', 'admin']);
const REQUESTER_ROLES = new Set(['owner', 'admin', 'member']);

export const OVERHEAD_MANUAL_TARGETS_MAX = 40;
export const OVERHEAD_NOTE_MAX = 120;

export function canManageCostingTargetsRole(role: string | null | undefined): boolean {
  return Boolean(role && MANAGER_ROLES.has(role));
}

export function canProposeOverheadRole(role: string | null | undefined): boolean {
  return Boolean(role && REQUESTER_ROLES.has(role));
}

export function isValidOverheadMonth(month: string): boolean {
  return OVERHEAD_MONTH_RE.test(month.trim());
}

export function minorUnitsForCurrency(currency: string): number {
  const code = currency.trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(code)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(code)) return 3;
  return 2;
}

function canonicalDecimal(value: DecimalNum): string {
  return value.isZero() ? '0' : value.toFixed();
}

function formatPctDisplay(value: DecimalNum): string {
  if (value.isZero()) return '0.00';
  const fixed4 = value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
  return fixed4.replace(/(\.\d{2}\d*?)0+$/, '$1').replace(/\.(\d)$/, '.$10');
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Project target budget & minimum gross-margin% helpers
// ---------------------------------------------------------------------------

export type TargetBudgetParseError = 'budget_invalid' | 'budget_max' | 'budget_scale';
export type MinMarginParseError = 'margin_invalid' | 'margin_range';

export function parseTargetBudgetInput(
  raw: string,
  currency?: string,
): { ok: true; value: string | null } | { ok: false; error: TargetBudgetParseError } {
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (!trimmed) return { ok: true, value: null };
  if (!BUDGET_FORMAT_RE.test(trimmed)) return { ok: false, error: 'budget_invalid' };
  const parsed = money(trimmed);
  if (parsed.isNegative()) return { ok: false, error: 'budget_invalid' };
  if (parsed.gt(MAX_TARGET_BUDGET)) return { ok: false, error: 'budget_max' };
  if (currency) {
    const decimals = minorUnitsForCurrency(currency);
    const frac = trimmed.split('.')[1] ?? '';
    if (frac.length > decimals && /[1-9]/.test(frac.slice(decimals))) {
      return { ok: false, error: 'budget_scale' };
    }
    const rounded = parsed.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
    return { ok: true, value: rounded.isZero() ? '0' : rounded.toFixed() };
  }
  return { ok: true, value: parsed.isZero() ? '0' : parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed() };
}

export function parseMinGrossMarginPctInput(
  raw: string,
): { ok: true; value: string | null } | { ok: false; error: MinMarginParseError } {
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (!trimmed) return { ok: true, value: null };
  if (!PCT_FORMAT_RE.test(trimmed)) return { ok: false, error: 'margin_invalid' };
  const parsed = money(trimmed);
  if (parsed.lt(money('-100')) || parsed.gt(ONE_HUNDRED)) return { ok: false, error: 'margin_range' };
  return { ok: true, value: parsed.isZero() ? '0' : parsed.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed() };
}

export function resolveBucketTargetFlags(bucket: CostingProjectPnlBucketOut): readonly CostingProjectTargetFlag[] {
  if (bucket.targetFlags && bucket.targetFlags.length > 0) {
    return bucket.targetFlags;
  }
  const flags: CostingProjectTargetFlag[] = [];
  if (bucket.overBudget) flags.push('over_budget');
  if (bucket.lowMargin) flags.push('low_margin');
  return flags;
}

export function resolveBucketTargetStatus(bucket: CostingProjectPnlBucketOut): CostingProjectTargetStatus {
  if (bucket.targetStatus) return bucket.targetStatus;
  if (bucket.overBudget) return 'over_budget';
  if (bucket.lowMargin) return 'low_margin';
  if (bucket.targetBudget != null || bucket.minGrossMarginPct != null) return 'ok';
  return 'unconfigured';
}

// ---------------------------------------------------------------------------
// Overhead allocation modal helpers (decimal.js exact math)
// ---------------------------------------------------------------------------

export interface OverheadManualTargetDraft {
  key: string;
  kind: CostObjectKind;
  code: string;
  id: string | null;
  manualPct: string;
}

export type OverheadManualTargetError =
  | 'code_required'
  | 'code_too_long'
  | 'control_chars'
  | 'reserved_code'
  | 'duplicate_target'
  | 'invalid_pct';

export interface ManualPctSummary {
  sumPct: string;
  remainingPct: string;
  isExact100: boolean;
  errors: Record<string, OverheadManualTargetError>;
  hasErrors: boolean;
}

export interface LiveManualAllocationRow {
  key: string;
  kind: CostObjectKind;
  code: string;
  weightPct: string;
  totalAllocated: string;
}

export interface LiveManualAllocationPreview {
  rows: LiveManualAllocationRow[];
  totalAllocated: string;
  diff: string;
  reconciled: boolean;
}

export function splitEqualPercentages(count: number): string[] {
  if (count <= 0) return [];
  const base = ONE_HUNDRED.div(count).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  const out: string[] = [];
  let running = ZERO;
  for (let i = 0; i < count; i += 1) {
    if (i === count - 1) {
      out.push(ONE_HUNDRED.minus(running).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2));
    } else {
      out.push(base.toFixed(2));
      running = running.plus(base);
    }
  }
  return out;
}

export function seedManualTargetsFromBuckets(
  buckets: readonly CostingProjectPnlBucketOut[],
  max = OVERHEAD_MANUAL_TARGETS_MAX,
): OverheadManualTargetDraft[] {
  const valid = buckets.filter(
    (b): b is CostingProjectPnlBucketOut & { costObjectKind: CostObjectKind } =>
      b.costObjectKind !== null &&
      !RESERVED_CODES.has(b.costObjectCode.trim().toUpperCase()) &&
      b.costObjectCode.trim().length > 0,
  );
  const limited = valid.slice(0, Math.max(1, max));
  const shares = splitEqualPercentages(limited.length);
  return limited.map((b, idx) => ({
    key: `${b.costObjectKind}:${b.costObjectCode}:${idx}`,
    kind: b.costObjectKind,
    code: b.costObjectCode.trim().toUpperCase(),
    id: b.costObjectId,
    manualPct: shares[idx] ?? '0.00',
  }));
}

export function validateOverheadNote(note: string): 'ok' | 'too_long' | 'reserved_brackets' {
  const trimmed = note.trim();
  if (trimmed.length > OVERHEAD_NOTE_MAX) return 'too_long';
  if (trimmed.includes('[') || trimmed.includes(']')) return 'reserved_brackets';
  return 'ok';
}

export function computeManualPctSummary(targets: readonly OverheadManualTargetDraft[]): ManualPctSummary {
  const errors: Record<string, OverheadManualTargetError> = {};
  const seen = new Set<string>();
  let total = ZERO;

  for (const row of targets) {
    const rawCode = row.code.trim();
    const upperCode = rawCode.toUpperCase();
    if (!rawCode) {
      errors[row.key] = 'code_required';
    } else if (rawCode.length > COST_OBJECT_CODE_MAX) {
      errors[row.key] = 'code_too_long';
    } else if (hasControlChars(rawCode)) {
      errors[row.key] = 'control_chars';
    } else if (RESERVED_CODES.has(upperCode)) {
      errors[row.key] = 'reserved_code';
    } else {
      const identity = `${row.kind}\0${upperCode}`;
      if (seen.has(identity)) {
        errors[row.key] = 'duplicate_target';
      } else {
        seen.add(identity);
      }
    }

    const rawPct = row.manualPct.trim();
    if (!MANUAL_PCT_FORMAT_RE.test(rawPct)) {
      if (!errors[row.key]) errors[row.key] = 'invalid_pct';
      continue;
    }
    const pct = money(rawPct);
    if (pct.isNegative() || pct.gt(ONE_HUNDRED)) {
      if (!errors[row.key]) errors[row.key] = 'invalid_pct';
      continue;
    }
    total = total.plus(pct);
  }

  const remaining = ONE_HUNDRED.minus(total);
  const isExact100 = targets.length > 0 && total.equals(ONE_HUNDRED);
  return {
    sumPct: formatPctDisplay(total),
    remainingPct: formatPctDisplay(remaining),
    isExact100,
    errors,
    hasErrors: Object.keys(errors).length > 0,
  };
}

/**
 * Exact decimal.js pool allocation mirroring modules/finance/src/domain/costing-overhead.ts:
 * ROUND_HALF_UP for prior positive-weight targets, exact remainder plug on the last positive line,
 * with a non-negative Hamilton largest-remainder safeguard for tiny pools.
 */
function allocatePoolExactClient(pool: DecimalNum, weights: readonly DecimalNum[], decimals: number): DecimalNum[] {
  const results = weights.map(() => ZERO);
  if (pool.isZero() || weights.length === 0) return results;

  const weightSum = weights.reduce((acc, w) => acc.plus(w), ZERO);
  if (weightSum.lte(ZERO)) return results;

  let lastPositiveIdx = -1;
  for (let i = 0; i < weights.length; i += 1) {
    if (weights[i]!.gt(ZERO)) lastPositiveIdx = i;
  }
  if (lastPositiveIdx === -1) return results;

  let allocatedSoFar = ZERO;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    if (w.lte(ZERO)) continue;
    if (i === lastPositiveIdx) {
      results[i] = pool.minus(allocatedSoFar);
    } else {
      const share = pool.times(w).div(weightSum).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
      results[i] = share;
      allocatedSoFar = allocatedSoFar.plus(share);
    }
  }

  if (results.some((v) => v.isNegative())) {
    const factor = new Decimal(10).pow(decimals);
    const poolUnits = pool.times(factor).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const rawUnits = weights.map((w) => (w.gt(ZERO) ? poolUnits.times(w).div(weightSum) : ZERO));
    const floorUnits = rawUnits.map((u) => u.floor());
    const usedUnits = floorUnits.reduce((acc, u) => acc.plus(u), ZERO);
    let leftover = poolUnits.minus(usedUnits);
    const remainders = rawUnits.map((u, idx) => ({
      idx,
      rem: weights[idx]!.gt(ZERO) ? u.minus(floorUnits[idx]!) : new Decimal(-1),
    }));
    // Mirror server tie-breaker (modules/finance/src/domain/costing-overhead.ts): largest remainder, then last index.
    remainders.sort((a, b) => {
      const cmp = b.rem.cmp(a.rem);
      return cmp !== 0 ? cmp : b.idx - a.idx;
    });
    for (let k = 0; leftover.gt(ZERO) && k < remainders.length; k += 1) {
      const targetIdx = remainders[k]!.idx;
      if (weights[targetIdx]!.lte(ZERO)) continue;
      floorUnits[targetIdx] = floorUnits[targetIdx]!.plus(1);
      leftover = leftover.minus(1);
    }
    return floorUnits.map((u) => u.div(factor));
  }

  return results;
}

export function computeLiveManualAllocations(
  totalOverhead: string,
  currency: string,
  targets: readonly OverheadManualTargetDraft[],
  sourceAccounts?: readonly CostingOverheadAccountPoolOut[],
): LiveManualAllocationPreview | null {
  if (targets.length === 0) return null;
  let pool: DecimalNum;
  try {
    pool = money(totalOverhead);
  } catch {
    return null;
  }
  if (pool.isNegative()) return null;

  const weights: DecimalNum[] = [];
  for (const t of targets) {
    const rawPct = t.manualPct.trim();
    if (!MANUAL_PCT_FORMAT_RE.test(rawPct)) return null;
    weights.push(money(rawPct));
  }
  const weightSum = weights.reduce((acc, w) => acc.plus(w), ZERO);
  if (weightSum.lte(ZERO)) return null;

  const decimals = minorUnitsForCurrency(currency);
  // Mirror modules/finance/src/domain/costing-overhead.ts: allocate and round each source account
  // pool separately before summing per target so multi-account rounding matches the server exactly.
  const activePools: DecimalNum[] =
    sourceAccounts && sourceAccounts.length > 0
      ? sourceAccounts
          .map((a) => {
            try {
              return money(a.amount);
            } catch {
              return ZERO;
            }
          })
          .filter((a) => a.gt(ZERO))
      : [pool];

  const perTargetTotals = targets.map(() => ZERO);
  let effectivePool = ZERO;
  for (const accountPool of activePools) {
    effectivePool = effectivePool.plus(accountPool);
    const shares = allocatePoolExactClient(accountPool, weights, decimals);
    for (let i = 0; i < targets.length; i += 1) {
      perTargetTotals[i] = perTargetTotals[i]!.plus(shares[i] ?? ZERO);
    }
  }

  let totalAllocated = ZERO;
  const rows: LiveManualAllocationRow[] = targets.map((t, i) => {
    const amount = perTargetTotals[i] ?? ZERO;
    totalAllocated = totalAllocated.plus(amount);
    const pct = weights[i]!.div(weightSum).times(ONE_HUNDRED);
    return {
      key: t.key,
      kind: t.kind,
      code: t.code.trim().toUpperCase(),
      weightPct: pct.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
      totalAllocated: canonicalDecimal(amount),
    };
  });
  const diff = effectivePool.minus(totalAllocated);
  return {
    rows,
    totalAllocated: canonicalDecimal(totalAllocated),
    diff: canonicalDecimal(diff),
    reconciled: diff.isZero(),
  };
}

export function verifyOverheadPreviewTieOut(preview: CostingOverheadPreviewOut): {
  sumAllocations: string;
  sumPool: string;
  tieOutDiff: string;
  reconciled: boolean;
} {
  const sumPool = preview.sourceAccounts.reduce((acc, a) => acc.plus(money(a.amount)), ZERO);
  const sumAllocations = preview.allocations.reduce((acc, line) => acc.plus(money(line.totalAllocated)), ZERO);
  const diff = sumPool.minus(sumAllocations);
  return {
    sumAllocations: canonicalDecimal(sumAllocations),
    sumPool: canonicalDecimal(sumPool),
    tieOutDiff: canonicalDecimal(diff),
    reconciled: diff.isZero() && preview.reconciled,
  };
}

export function buildOverheadPreviewQueryInput(params: {
  month: string;
  method: CostingOverheadMethod;
  legalEntityId?: string | undefined;
  note?: string | undefined;
  manualTargets?: readonly OverheadManualTargetDraft[] | undefined;
}) {
  const cleanNote = params.note?.trim();
  const base = {
    month: params.month,
    method: params.method,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
  };
  if (params.method !== 'manual_pct') return base;
  return {
    ...base,
    targets: (params.manualTargets ?? []).map((t) => ({
      kind: t.kind,
      code: t.code.trim().toUpperCase(),
      ...(t.id ? { id: t.id } : {}),
      manualPct: t.manualPct.trim(),
    })),
  };
}
