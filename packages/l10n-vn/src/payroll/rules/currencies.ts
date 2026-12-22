// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
// Currency minor-unit table and precision constants for multi-currency Global Mode payroll.
// Kept under `src/payroll/rules/` alongside statutory rule tables so calculator modules contain
// zero inline numeric constants (`payroll-rules.test.ts`).

/**
 * ISO 4217 minor units matching `CURRENCY_MINOR_UNITS` in `@ludy/kernel-contract`
 * and `ludy_kernel.currency` (#963, #11155, #11393).
 */
export const PAYROLL_CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  CNY: 2,
  SGD: 2,
  THB: 2,
  AUD: 2,
  CAD: 2,
  HKD: 2,
  AED: 2,
  NZD: 2,
  INR: 2,
  KWD: 3,
  BHD: 3,
  CLF: 4,
};

export const ISO_CURRENCY_CODE_LENGTH = 3;
export const CONTRACTOR_PIT_RATE_DECIMALS = 4;
