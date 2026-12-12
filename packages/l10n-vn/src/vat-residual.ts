// SPDX-License-Identifier: AGPL-3.0-only
// Shared deterministic residual allocation helper (Audit #8165 Section C, issue #8295).
//
// When rounded line, rate, or bucket estimates must sum to an exact invoice or ledger target
// (VAT per line in MISA exports, VAT per rate in 01/GTGT returns, FX-converted lines and VAT
// tables, whole-dong invoice line rounding, and household-tax trade splits), every caller uses
// this single decimal.js helper so invoice lines, VAT returns, and exports never disagree by
// 1 VND on ties.
//
// Deterministic tie-breaking rule (canonical order across Finance):
// Among eligible entries, the entire rounding residual `target - sum(estimates)` is added to the
// single entry selected by:
//   1. Largest absolute weight (`|weight|`);
//   2. On equal `|weight|`, highest `priority` (when provided, e.g. higher VAT rate percent
//      10 > 8 > 5 so MISA line VAT exports and 01/GTGT VAT returns agree regardless of line order);
//   3. On equal `|weight|` and equal `priority`, first eligible entry (lowest index in caller order).
//
// All arithmetic runs in decimal.js (`@ludy/l10n-vn` money helpers), never JS numbers.
import { money, sum, type DecimalValue } from './money.ts';

export interface ResidualCandidate {
  /** Signed weight whose absolute value (`|weight|`) ranks entries to absorb any rounding residual. */
  weight: DecimalValue;
  /**
   * Optional secondary tie-breaker compared when `|weight|` is tied (higher value wins).
   * For VAT allocations, callers pass the VAT rate percentage (e.g. `10` > `8` > `5`) so equal-amount
   * lines and rate buckets resolve to the higher rate deterministically regardless of line order.
   * Defaults to `0` when omitted or `null`.
   */
  priority?: DecimalValue | null | undefined;
  /** Whether this entry is eligible to absorb a non-zero residual (defaults to `true`). */
  eligible?: boolean | undefined;
}

export interface ResidualEntry extends ResidualCandidate {
  /** Pre-rounded estimate for this entry (already rounded to the caller's target scale). */
  estimate: DecimalValue;
}

export interface ResidualAllocation {
  /** Adjusted amounts whose exact sum equals `target` whenever `residual` is zero or `recipientIndex >= 0`. */
  amounts: DecimalValue[];
  /** Signed rounding residual (`target - sum(estimates)`). */
  residual: DecimalValue;
  /** Index of the entry that absorbed a non-zero residual, or `-1` when `residual` is zero or no entry was eligible. */
  recipientIndex: number;
}

const ZERO = money(0);

/**
 * Picks the single eligible index that absorbs a rounding residual under the canonical tie-breaking rule:
 *   1. Largest `|weight|`
 *   2. Highest `priority` (default `0`)
 *   3. Lowest index (first eligible entry in caller order)
 *
 * Returns `-1` when no entry is eligible.
 */
export function pickResidualIndex(candidates: readonly ResidualCandidate[]): number {
  let best = -1;
  let bestWeight = ZERO;
  let bestPriority = ZERO;

  for (let i = 0; i < candidates.length; i += 1) {
    const entry = candidates[i];
    if (!entry || entry.eligible === false) continue;

    const absWeight = entry.weight.abs();
    const priority = entry.priority ?? ZERO;

    if (best === -1) {
      best = i;
      bestWeight = absWeight;
      bestPriority = priority;
      continue;
    }

    const weightCmp = absWeight.comparedTo(bestWeight);
    if (weightCmp > 0 || (weightCmp === 0 && priority.comparedTo(bestPriority) > 0)) {
      best = i;
      bestWeight = absWeight;
      bestPriority = priority;
    }
  }

  return best;
}

/**
 * Allocates the rounding residual `target - sum(entries.estimate)` onto the single recipient selected
 * by `pickResidualIndex`, guaranteeing exact zero-sum residual conservation (`sum(amounts) === target`)
 * whenever a non-zero residual has at least one eligible recipient.
 *
 * Throws when `residual` is non-zero and no entry is eligible to carry it.
 */
export function allocateResidual(entries: readonly ResidualEntry[], target: DecimalValue): ResidualAllocation {
  const amounts = entries.map((e) => e.estimate);
  const residual = target.minus(sum(amounts));
  if (residual.isZero()) {
    return { amounts, residual, recipientIndex: -1 };
  }
  const recipientIndex = pickResidualIndex(entries);
  if (recipientIndex === -1) {
    throw new Error(`Residual ${residual.toFixed()} has no eligible entry to carry it`);
  }
  amounts[recipientIndex] = amounts[recipientIndex]!.plus(residual);
  return { amounts, residual, recipientIndex };
}
