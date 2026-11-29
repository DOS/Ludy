// SPDX-License-Identifier: AGPL-3.0-only
// The key of a SePay connection (S2 of #5492). SePay gives a token no id of its own, so the connection is keyed by what the token can read: the lowest id among the active bank accounts it lists.
// Nothing of the secret goes into the key: it is stored in a plain column and shown in lists, and an id SePay itself gave each account is not a credential. A new token for the same accounts
// (a rotated one) is the same connection and replaces the sealed credential; a token that lists no active account has nothing to read and is refused before anything is sealed.
// "Lowest" is by number when both ids are digits only (shorter first, then by digits), digits before anything else, otherwise by plain character order, so the choice never depends on the order
// SePay lists them in. If that account is deleted at SePay or switched off, the lowest id changes and the next connect is a new connection (to confirm with SePay's sandbox: that account ids are stable).

/** `sepay-` plus the id must fit the 200 characters a connection's account key may hold. */
export const SEPAY_KEY_MAX_ID_LENGTH = 194;

const DIGITS = /^\d+$/;

function compareIds(a: string, b: string): number {
  const aDigits = DIGITS.test(a);
  const bDigits = DIGITS.test(b);
  if (aDigits && bDigits) return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
  if (aDigits !== bDigits) return aDigits ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `sepay-<lowest account id>`, or null when no listed account has a usable id. */
export function sepayConnectionKey(accounts: readonly { externalAccountId: string }[]): string | null {
  let lowest: string | null = null;
  for (const { externalAccountId: id } of accounts) {
    if (id.length < 1 || id.length > SEPAY_KEY_MAX_ID_LENGTH) continue;
    if (lowest === null || compareIds(id, lowest) < 0) lowest = id;
  }
  return lowest === null ? null : `sepay-${lowest}`;
}
