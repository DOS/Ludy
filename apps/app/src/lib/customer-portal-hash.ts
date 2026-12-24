// SPDX-License-Identifier: AGPL-3.0-only
// The token of a contact's Unified Customer Self-Service Hub page lives after the # of its address
// (/-/customer#<token>) and goes to the API in a POST JSON body only (never in the URL path or query string).
import { CUSTOMER_PORTAL_TOKEN_PATTERN } from '@ludy/kernel-contract';

export { subscribeToHash } from './quote-hash.ts';

export const customerPortalTokenOfHash = (): string | null => {
  if (typeof window === 'undefined') return null;
  const t = window.location.hash.replace(/^#/, '');
  return CUSTOMER_PORTAL_TOKEN_PATTERN.test(t) ? t : null;
};
