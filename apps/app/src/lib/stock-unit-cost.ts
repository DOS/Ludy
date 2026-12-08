// SPDX-License-Identifier: AGPL-3.0-only
// A unit cost of stock as a person types it (DESIGN.md 4.2): the forms of a money amount ("32832000", "32.832.000", "32,832,000", "20,5"), through parseMoneyInput, so no digit is lost
// and no JS number is made. A unit cost may carry up to four decimals (zStockUnitCost), which parseMoneyInput does not read (it takes one or two, and "12.345" is twelve thousand three hundred
// forty-five), so three or four decimals are read only in the unambiguous forms: "12,3456" or "1.234,567" (decimal comma, as groupMoneyInput writes them) and "12.3456" (four decimals).
import { groupMoneyInput, parseMoneyInput } from './money-input.ts';

const trimZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');
const VI_LONG_DECIMAL = /^((?:[1-9]\d{0,2}(?:\.\d{3})+|\d+)),(\d{3,4})$/;
const FOUR_DECIMALS = /^(\d+)\.(\d{4})$/;

// The canonical decimal string of a unit cost, or null when what was typed is not one (empty, zero, a letter, a wrong group mark, more than four decimals).
export function parseUnitCostInput(text: string): string | null {
  const t = text.replace(/[\s  ]/g, '');
  const canonical = parseMoneyInput(t) ?? longDecimal(t);
  if (canonical === null || !/^(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,4})?$/.test(canonical) || /^0(?:\.0+)?$/.test(canonical)) return null;
  return canonical;
}

function longDecimal(t: string): string | null {
  const vi = VI_LONG_DECIMAL.exec(t);
  if (vi) return `${trimZeros((vi[1] as string).split('.').join(''))}.${vi[2]}`;
  const four = FOUR_DECIMALS.exec(t);
  return four ? `${trimZeros(four[1] as string)}.${four[2]}` : null;
}

// What the field shows after the person leaves it: the unit cost written the Vietnamese way when it is valid, as typed when it is not.
export function tidyUnitCostInput(text: string): string {
  const canonical = parseUnitCostInput(text);
  return canonical === null ? text : groupMoneyInput(canonical);
}
