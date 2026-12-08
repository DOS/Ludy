// SPDX-License-Identifier: AGPL-3.0-only
// A decimal separator a translation dropped or moved (meetings translate, #7176): "Giảm giá 2,5 phần trăm" translated as "Discount of 25 percent" is a figure ten times larger. The digit-run check of
// meeting-translation.ts ignores separators, so 2,5 and 25 are the same run, and the amount check (translation-amounts.ts) reads only a number with a scale word or a currency, so a bare percent, a count
// or a plain decimal passed. This reads each figure of the two texts as a value written by its digits and its decimal position, and says whether one text holds a decimal figure that the other text writes
// with the same digits at another position. Pure and deterministic, no model, no clock; the caller refuses the segment the same way as an invented number (INVENTED_NUMBER), so no code is new.
//   - A figure is the number tokens of the text as meeting-summary.ts finds them (digit groups joined by one separator, a dot or a comma). Full-width digits are read as digits.
//   - One group is an integer. Two groups with one or two digits after the separator are a decimal in vi and en alike ("2,5" and "2.5" are two and a half; "12,50" is 12.5). Two groups with exactly
//     three digits after the separator are a thousands group ("1,250" and "1.250" are 1250) unless the first group is a zero ("0,500" is a half). More than three digits after it are a decimal.
//     Three groups or more ("1.250.000", "14.11.2026") are a thousands run or a date, and are not read here: the other checks have them.
//   - A decimal figure of one text that the other text writes with the same value is fine ("2,5" and "2.5"). One that it writes only as another value with the same digits ("2,5" and "25", "0,5" and "5")
//     is moved. A figure that the other text does not write at all is not this check's: the dropped-figure mark has it.
// Linear in the text: one scan for the tokens, a set lookup for each.
import { numbersIn } from './meeting-summary.ts';

const stripZeros = (digits: string): string => digits.replace(/^0+(?=\d)/, '');

/** The value of a figure as a canonical string (integer digits, or digits, a dot and the fraction without trailing zeros), or null for a figure with three groups or more. */
export function canonicalFigure(token: string): string | null {
  const groups = token.split(/[.,]/);
  if (groups.length === 1) return stripZeros(groups[0] as string);
  if (groups.length > 2) return null;
  const whole = groups[0] as string;
  const fraction = groups[1] as string;
  // Three digits after the only separator are a thousands group, unless the figure starts with a zero (0.500 is a half).
  if (fraction.length === 3 && stripZeros(whole) !== '0') return stripZeros(`${whole}${fraction}`);
  const trimmed = fraction.replace(/0+$/, '');
  return trimmed === '' ? stripZeros(whole) : `${stripZeros(whole)}.${trimmed}`;
}

const digitsOf = (token: string): string => stripZeros(token.replace(/[.,]/g, ''));

/** Whether a token is written as a decimal: two groups, and not a thousands group (the same rule as above, so "5,0" is a decimal that is worth 5, and "1,250" is not). */
function writtenAsDecimal(token: string): boolean {
  const groups = token.split(/[.,]/);
  if (groups.length !== 2) return false;
  return !((groups[1] as string).length === 3 && stripZeros(groups[0] as string) !== '0');
}

interface Figure {
  canonical: string;
  digits: string;
  decimal: boolean;
}
function figuresIn(text: string): Figure[] {
  const out: Figure[] = [];
  for (const token of numbersIn(text)) {
    const canonical = canonicalFigure(token);
    if (canonical !== null) out.push({ canonical, digits: digitsOf(token), decimal: writtenAsDecimal(token) });
  }
  return out;
}

// Whether a decimal figure of `from` is missing from `to` while `to` writes the same digits at another position.
function movedOneWay(from: readonly Figure[], to: readonly Figure[]): boolean {
  const values = new Set(to.map((f) => f.canonical));
  return from.some((f) => f.decimal && !values.has(f.canonical) && to.some((t) => t.digits === f.digits));
}

/** Whether the translation writes a decimal figure of the source with its decimal point moved or dropped, or the source writes one that the translation moved (a figure turned into a decimal). */
export function decimalMoved(source: string, translation: string): boolean {
  const from = figuresIn(source);
  const to = figuresIn(translation);
  return movedOneWay(from, to) || movedOneWay(to, from);
}
