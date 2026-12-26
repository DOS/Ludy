// SPDX-License-Identifier: AGPL-3.0-only
// The token of a sales order's public tracking/payment page lives after the # of its address (/-/order#<token>)
// and goes to the API in a POST JSON body only (never in the URL path or query string).
import { ORDER_TOKEN_PATTERN } from '@ludy/kernel-contract';

export { subscribeToHash } from './quote-hash.ts';

export const orderTokenOfHash = (): string | null => {
  const t = window.location.hash.replace(/^#/, '');
  return ORDER_TOKEN_PATTERN.test(t) ? t : null;
};
