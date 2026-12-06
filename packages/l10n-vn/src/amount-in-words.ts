// SPDX-License-Identifier: AGPL-3.0-only
// An amount of dong read out in Vietnamese words, for the line "Số tiền (viết bằng chữ)" of a receipt or payment voucher (#6814).
//
// The amount is a decimal string and is read digit by digit as text: nothing here turns it into a JS number (money rule of AGENTS.md), and no arithmetic is done on it.
// Which inputs are read, stated once:
// - a non-negative whole number of 1 to 18 digits, with or without leading zeros ("0150000" is 150000) and with an optional fractional part that is all zeros ("1500000.00");
// - anything else is refused with `null`, never rounded or guessed: a negative number, a fractional part that is not all zeros ("1.50", an amount of dong has no hao or xu), a thousands separator,
//   a sign, an exponent, an empty string, more than 18 digits (the largest group name is "triệu tỷ", so 18 digits is the most that has a word).
//
// How it is read (the usual written form of an amount):
// - groups of three digits, named "nghìn", "triệu" and, every nine digits, "tỷ" ("một nghìn tỷ", "năm triệu tỷ");
// - a group after the first one that is read keeps its hundreds even when they are zero ("một nghìn không trăm linh năm", "một triệu không trăm linh một nghìn"); the first group read does not ("năm", "mười lăm");
// - "linh" (not "lẻ") stands for a missing tens digit before a unit: "một trăm linh năm";
// - "mười" for 10 to 19, "mươi" from 20; "mốt" after "mươi" for 1, "tư" after "mươi" for 4, "lăm" for 5 after "mười" or "mươi" ("hai mươi mốt", "ba mươi tư", "mười lăm", "hai mươi lăm"); "bốn" after "mười" ("mười bốn");
// - zero is "không"; a group that is all zeros is left out.

const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'] as const;

/** Most digits an amount can have and still be read: 10^18 - 1, whose largest group name is "triệu tỷ". */
export const AMOUNT_IN_WORDS_MAX_DIGITS = 18;

// One group of three digits. `full`: the group follows one already read, so a zero hundreds digit is said ("không trăm") and a missing tens digit is "linh".
function readGroup(group: string, full: boolean): string {
  const h = Number(group[0]);
  const t = Number(group[1]);
  const u = Number(group[2]);
  const words: string[] = [];
  if (h > 0) words.push(DIGITS[h]!, 'trăm');
  else if (full) words.push('không', 'trăm');
  if (t > 1) words.push(DIGITS[t]!, 'mươi');
  else if (t === 1) words.push('mười');
  else if (u > 0 && (h > 0 || full)) words.push('linh');
  if (u > 0) {
    if (t > 1) words.push(u === 1 ? 'mốt' : u === 4 ? 'tư' : u === 5 ? 'lăm' : DIGITS[u]!);
    else if (t === 1) words.push(u === 5 ? 'lăm' : DIGITS[u]!);
    else words.push(DIGITS[u]!);
  }
  return words.join(' ');
}

// A block of up to nine digits (triệu, nghìn, units). `readBefore`: something was read before this block, so its first non-zero group is said in full.
function readBlock(block: string, readBefore: boolean): string {
  const padded = block.padStart(9, '0');
  const names = ['triệu', 'nghìn', ''] as const;
  const words: string[] = [];
  let read = readBefore;
  for (let i = 0; i < 3; i += 1) {
    const group = padded.slice(i * 3, i * 3 + 3);
    if (group === '000') continue;
    words.push(readGroup(group, read));
    const name = names[i];
    if (name) words.push(name);
    read = true;
  }
  return words.join(' ');
}

const WHOLE = /^(\d+)(?:\.0+)?$/;

/**
 * The amount in lowercase words without the currency ("một triệu năm trăm nghìn"), or `null` for an input that is not a non-negative whole number of at most 18 digits (see the top of this file).
 */
export function amountInWords(amount: string): string | null {
  const match = WHOLE.exec(amount.trim());
  if (!match) return null;
  const digits = (match[1] as string).replace(/^0+(?=\d)/, '');
  if (digits.length > AMOUNT_IN_WORDS_MAX_DIGITS) return null;
  if (digits === '0') return DIGITS[0];
  // Nine digits at a time, from the right: the low block is read as it is, the blocks above it are billions ("tỷ") of it.
  const low = digits.slice(-9);
  const high = digits.slice(0, -9);
  const parts: string[] = [];
  if (high !== '') {
    const upper = readBlock(high, false);
    if (upper !== '') parts.push(upper, 'tỷ');
  }
  const lower = readBlock(low, parts.length > 0);
  if (lower !== '') parts.push(lower);
  return parts.join(' ');
}

/**
 * An amount of dong as it is written on a voucher: the words with a capital first letter, the currency and "chẵn" ("Một triệu năm trăm nghìn đồng chẵn"), or `null` where `amountInWords` refuses the input.
 */
export function dongInWords(amount: string): string | null {
  const words = amountInWords(amount);
  if (words === null) return null;
  return `${words.charAt(0).toLocaleUpperCase('vi')}${words.slice(1)} đồng chẵn`;
}
