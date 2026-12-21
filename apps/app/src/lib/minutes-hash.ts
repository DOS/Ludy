// SPDX-License-Identifier: AGPL-3.0-only
// The token of a shared minutes page lives after the # of its address (/-/minutes#<token>, #4822) and goes to the API in a POST body only; a hash never reaches a server log, a proxy or a Referer header.
// The page follows the hash the way the quote page does (a second link opened in the same tab does not reload it), so it reuses the same subscription.
import { MINUTES_TOKEN_PATTERN } from '@ludy/kernel-contract';

export { subscribeToHash } from './quote-hash.ts';

// 32 random bytes, base64url without padding (43 characters).
const MINUTES_TOKEN_LENGTH = 43;

// Pure hash parser with an O(1) length pre-check before running regex so oversized fragments short-circuit immediately.
export function parseMinutesTokenHash(hash: unknown): string | null {
  if (typeof hash !== 'string') return null;
  let token: string;
  if (hash.length === MINUTES_TOKEN_LENGTH + 1) {
    if (hash.charCodeAt(0) !== 0x23) return null;
    token = hash.slice(1);
  } else if (hash.length === MINUTES_TOKEN_LENGTH) {
    if (hash.charCodeAt(0) === 0x23) return null;
    token = hash;
  } else {
    return null;
  }
  return MINUTES_TOKEN_PATTERN.test(token) ? token : null;
}

// The token in the address now, or null in SSR, when window/location/hash is unavailable or throws, or when the hash is not shaped like a token.
export const minutesTokenOfHash = (): string | null => {
  if (typeof window === 'undefined' || window === null) return null;
  try {
    return parseMinutesTokenHash(window.location?.hash);
  } catch {
    return null;
  }
};
