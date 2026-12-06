// SPDX-License-Identifier: AGPL-3.0-only
// The pure parts of the CIT estimate card on the Kế toán Tổng quan (#6710): the quarters the picker offers. The server decides every figure, the rate and every label; nothing here recomputes one.
import { CIT_RATE_FIRST_YEAR } from '@ludy/kernel-contract';

// The most quarters the picker offers.
export const CIT_PICKER_QUARTERS = 8;

/** The quarters the picker offers, the running one first and then the earlier ones, none before the first year of the rate table (`today` is 'YYYY-MM-DD', Vietnam). A running quarter is read up to today. */
export function citQuarters(today: string): string[] {
  const year = Number(today.slice(0, 4));
  const here = year * 4 + Math.floor((Number(today.slice(5, 7)) - 1) / 3);
  const first = CIT_RATE_FIRST_YEAR * 4;
  const out: string[] = [];
  for (let i = 0; i < CIT_PICKER_QUARTERS && here - i >= first; i += 1) {
    const index = here - i;
    out.push(`${Math.floor(index / 4)}-Q${(index % 4) + 1}`);
  }
  return out;
}

/** A quarter as parts for the screen's own words ("Quarter 3/2026"). */
export function citQuarterParts(quarter: string): { year: string; n: string } {
  return { year: quarter.slice(0, 4), n: quarter.slice(6) };
}
