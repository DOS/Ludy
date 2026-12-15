// SPDX-License-Identifier: AGPL-3.0-only
// The rule for a way to reach someone in a text (#7589, #7667, #8881, #8882), as a pure function: it lives here so the Meetings module (an item's title flags, an owner or due text sent outside) and the kernel's public
// page can use one rule without the page importing the module.
// What code finds wrong with an item's text: a link, an email address or a phone number in a title (a task is read by every member, and a title the model
// wrote from a transcript must not carry a way to reach someone off the page). Fixed words, never the text.
// Linear scans, no backtracking regex: a title is at most ITEM_TITLE_MAX (300) characters in the contract and in the table, and the scans are linear anyway.
export const hasLink = (lower: string): boolean => lower.includes('http://') || lower.includes('https://') || lower.includes('www.');
// An email: a non-empty part before an '@' and, between two '@' or after the last, a part with a '.' that has a character on each side of it.
function hasEmail(token: string): boolean {
  const parts = token.split('@');
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1] as string;
    const after = parts[i] as string;
    const dot = after.indexOf('.', 1);
    if (before.length > 0 && dot > 0 && dot < after.length - 1) return true;
  }
  return false;
}
// A date written with dashes or dots (2026-12-08, 08-12-2026, 08.12.2026) is a run of digits and separators too, but it is no way to reach anyone (#7667): a month of 1 to 12 and a day of 1 to 31, the year of four digits first
// or last. A longer run that only holds a date among other digits is not one.
function isDateRun(run: string): boolean {
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(run);
  const dmy = /^(\d{1,2})[-.](\d{1,2})[-.](\d{4})$/.exec(run);
  const month = Number(ymd ? ymd[2] : dmy ? dmy[2] : 0);
  const day = Number(ymd ? ymd[3] : dmy ? dmy[1] : 0);
  return (ymd !== null || dmy !== null) && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}
// An amount of money is a long run of digits too, but it is no way to reach anyone (#8894). The rule (PO decisions after the two security reviews of #8898), applied to a run of digits and its separators, D being the number
// of its digits:
// - never an amount: a run that has a '+' before it (looked for over any number of spaces, no-break and other white space, format characters and opening brackets ( [ { <), or a '84' closed by a bracket before it
//   (84) 84] 84} 84>, read as +84; and a piece that starts with 0 or is not shaped like an amount (plain digits, or one to three digits and then groups of exactly three split by dots or single spaces);
// - a run that holds both a dot group and a space is split at its spaces (the words after a space with no dot stay together, 901 234 567 is one piece) and each piece is judged on its own: the run is an amount only when
//   every piece is, so 1.500.000 901.234.567 is a phone number behind an amount;
// - D of 9 or more (a phone, or a longer run, an international number or one inside a longer run): an amount only when it ends in 000000 and is written with dots or has a currency mark right after it (đ, ₫, vnd, vnđ,
//   đồng, dong, usd, eur, $, €): so 100.000.000, 1.500.000.000 and 250 000 000 VND stay amounts, and 901.234.567, 901234567đ, 84 901 234 567 đ and 1.234.567.890.123 stay phone numbers;
// - D of 7 or 8 (a local landline has this shape too): written with dots, an amount with a currency mark or ending in 000 (1.500.000, 12.345.678đ); written with spaces, an amount only with a currency mark and
//   ending in 000 (1 500 000 đ), so 38.221.234 and 38 221 234 đ stay phone numbers;
// - D under 7: an amount when it is written with dots as thousands separators or has a currency mark right after it.
const CURRENCY_AFTER = /^ {0,2}(?:đ|₫|vnd|vnđ|đồng|dong|usd|eur|\$|€)(?![\p{L}\p{N}])/iu;
const AMOUNT_SHAPE = /^(?:[1-9]\d*|[1-9]\d{0,2}(?:[. ]\d{3})+)$/;
const SKIPPED_BEFORE = /^[\s\p{Cf}([{<]$/u;
const isDigitChar = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
// A '+' (or an 84 closed by a bracket) right before the run, however far the spaces, hidden characters and opening brackets between them go. One pass back from the run, no regular expression on the whole prefix.
function plusBehind(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && SKIPPED_BEFORE.test(text[i] as string)) i -= 1;
  if (i < 0) return false;
  const c = text[i] as string;
  if (c === '+') return true;
  return (c === ')' || c === ']' || c === '}' || c === '>') && text[i - 1] === '4' && text[i - 2] === '8' && !isDigitChar(text[i - 3]);
}
function pieceIsAmount(piece: string, after: string): boolean {
  if (!AMOUNT_SHAPE.test(piece)) return false;
  const digits = piece.replace(/\D/g, '');
  const dotted = piece.includes('.');
  const currency = CURRENCY_AFTER.test(after);
  if (digits.length >= 9) return digits.endsWith('000000') && (dotted || currency);
  if (digits.length >= 7) return dotted ? currency || digits.endsWith('000') : currency && digits.endsWith('000');
  return dotted || currency;
}
// The pieces of a run that holds both dots and spaces: a token with a dot is a piece, the tokens with no dot between them stay together. An empty token (two spaces) leaves a piece that is no amount.
function mixedPieces(run: string): string[] {
  const pieces: string[] = [];
  let plain: string[] = [];
  for (const token of run.split(' ')) {
    if (token.includes('.')) {
      if (plain.length > 0) pieces.push(plain.join(' '));
      plain = [];
      pieces.push(token);
    } else plain.push(token);
  }
  if (plain.length > 0) pieces.push(plain.join(' '));
  return pieces;
}
function isAmountRun(text: string, start: number, last: number): boolean {
  if (plusBehind(text, start)) return false;
  const run = text.slice(start, last + 1);
  const after = text.slice(last + 1, last + 10);
  if (!run.includes('.') || !run.includes(' ')) return pieceIsAmount(run, after);
  const pieces = mixedPieces(run);
  return pieces.every((piece, i) => pieceIsAmount(piece, i === pieces.length - 1 ? after : ''));
}
// A phone-like run: digits with spaces, dots and dashes between them, nine characters or more from the first digit to the last, and neither a date nor an amount.
function hasPhone(text: string): boolean {
  let start = -1;
  let last = -1;
  for (let i = 0; i <= text.length; i += 1) {
    const c = i < text.length ? (text[i] as string) : '';
    const digit = c >= '0' && c <= '9';
    if (digit) {
      if (start < 0) start = i;
      last = i;
    } else if (!(c === ' ' || c === '\t' || c === '\n' || c === '.' || c === '-')) {
      if (start >= 0 && last - start + 1 >= 9 && !isDateRun(text.slice(start, last + 1)) && !isAmountRun(text, start, last)) return true;
      start = -1;
      last = -1;
    }
  }
  return false;
}
// The text the way the renderers print it (#8894): NFKC (full-width digits and the full-width at sign become plain ones, a no-break space a space), format characters dropped (zero-width spaces and joiners, the soft hyphen),
// every other white space a plain space, the dashes of typography (en and em dash, the minus sign) a plain dash, and the brackets of an area or country code written before a number, (090) 1234567, [028] 38221234 or
// (+84) 901234567, taken off so the code joins the digits. Only a code that starts with 0 or is 84 counts, so a bracketed year or a count such as (2026) or (1000) stays as it is.
const BRACKETED_CODE = /[([](\+?84|0\d{1,3})[)\]][ ]?/gu;
export function normaliseContactText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s/gu, ' ')
    .replace(/[\u2010-\u2015\u2212]/gu, '-')
    .replace(BRACKETED_CODE, (_whole: string, code: string) => `${code === '84' ? '+84' : code} `);
}
function scan(text: string): boolean {
  const lower = text.toLowerCase();
  return hasLink(lower) || hasPhone(text) || lower.split(/\s+/).some((token) => hasEmail(token));
}
// True when the text holds a link, an email address or a phone-like run of digits (a date or an amount is not one). The raw text and the normalised one are both looked at, so a number the renderers would print readably is
// found even when it is hidden in the raw text by a separator, a full-width digit or a bracket.
export function holdsContactDetail(text: string): boolean {
  if (scan(text)) return true;
  const normal = normaliseContactText(text);
  return normal !== text && scan(normal);
}
