// SPDX-License-Identifier: AGPL-3.0-only
// Display normalization for payment reminders UI (#7014): matches the oneLine sanitizer used by
// modules/finance/src/payment-reminder-mail.ts so the review table and sent mail show the same text.

export function oneLine(value: string, max = 200): string {
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
