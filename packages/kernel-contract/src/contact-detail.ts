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
// A phone-like run: digits with spaces, dots and dashes between them, nine characters or more from the first digit to the last, and not a date.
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
      if (start >= 0 && last - start + 1 >= 9 && !isDateRun(text.slice(start, last + 1))) return true;
      start = -1;
      last = -1;
    }
  }
  return false;
}
// True when the text holds a link, an email address or a phone-like run of digits (a date is not one).
export function holdsContactDetail(text: string): boolean {
  const lower = text.toLowerCase();
  return hasLink(lower) || hasPhone(text) || lower.split(/\s+/).some((token) => hasEmail(token));
}
