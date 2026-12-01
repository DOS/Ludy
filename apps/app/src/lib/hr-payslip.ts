// SPDX-License-Identifier: AGPL-3.0-only
// Shared HR payslip breakdown display helpers (decoupled from admin payroll route bundle).
import { money, toMoney, type PayrollBreakdown } from '@ludy/l10n-vn';

/**
 * Separates regular bonus and retroactive pay for payslip display.
 * Handles both new stored breakdowns (where pay.retroPay is stored explicitly) and legacy
 * pre-#4597 breakdowns (where retroPay was folded into pay.bonus).
 * Uses integer VND rounding (.toDecimalPlaces(0)) matching @ludy/l10n-vn calculator.ts.
 */
export function splitBonusAndRetroPay(
  b: PayrollBreakdown,
  inputs: Record<string, unknown>,
): { bonus: string; retroPay: string; kpiCommission?: string } {
  const kpiCommission =
    typeof b.pay.kpiCommission === 'string'
      ? b.pay.kpiCommission
      : typeof inputs.kpiCommission === 'string' && money(inputs.kpiCommission).greaterThan(0)
        ? toMoney(money(inputs.kpiCommission).toDecimalPlaces(0))
        : '0';
  const kpiExtra = money(kpiCommission).greaterThan(0) ? { kpiCommission } : {};
  if (typeof b.pay.retroPay === 'string') {
    return { bonus: b.pay.bonus, retroPay: b.pay.retroPay, ...kpiExtra };
  }
  const inputRetro = typeof inputs.retroPay === 'string' ? inputs.retroPay : '0';
  if (!money(inputRetro).greaterThan(0)) {
    return { bonus: b.pay.bonus, retroPay: '0', ...kpiExtra };
  }
  const rawBonus = typeof inputs.bonus === 'string' ? toMoney(money(inputs.bonus).toDecimalPlaces(0)) : '0';
  const retro = money(b.pay.bonus).minus(money(rawBonus)).minus(money(kpiCommission));
  if (retro.greaterThan(0)) {
    return { bonus: rawBonus, retroPay: toMoney(retro), ...kpiExtra };
  }
  return { bonus: b.pay.bonus, retroPay: '0', ...kpiExtra };
}

/**
 * Reads non-taxable business trip expense reimbursement on a payroll/payslip breakdown (#5420 Stage 8A),
 * falling back to integer-rounded `inputs.expenseReimbursement` when needed.
 */
export function expenseReimbursementOf(
  b: PayrollBreakdown,
  inputs: Record<string, unknown>,
): string {
  if (typeof b.pay.expenseReimbursement === 'string') {
    return b.pay.expenseReimbursement;
  }
  const inputReimb = typeof inputs.expenseReimbursement === 'string' ? inputs.expenseReimbursement : '0';
  if (!money(inputReimb).greaterThan(0)) {
    return '0';
  }
  return toMoney(money(inputReimb).toDecimalPlaces(0));
}
