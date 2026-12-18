// SPDX-License-Identifier: AGPL-3.0-only
// Browser-side helpers for the public Finance online balance-confirmation page (#9889, Wave 5B-2).
// Token stays strictly in the URL hash fragment (/-/balance-confirm#<token>) and goes to the API only in
// the x-balance-confirm-token header and POST body (/view), never in a query string, with credentials
// omitted and no Referer.
import {
  BALANCE_CONFIRMATION_TOKEN_PATTERN,
  type BalanceConfirmationPublicRespondBody,
  type BalanceConfirmationPublicRespondResult,
  type BalanceConfirmationPublicView,
} from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { apiErrorFromResponse } from './errors.ts';

export { addNoindexMeta, copyText } from './minutes-link.ts';
export { subscribeToHash } from './quote-hash.ts';

export const BALANCE_CONFIRM_PATH = '/-/balance-confirm';
export const BALANCE_CONFIRM_TOKEN_HEADER = 'x-balance-confirm-token';
const CLAIMED_AMOUNT_PATTERN = /^-?\d+(?:\.\d{1,4})?$/;

// Reads the capability token strictly from the URL fragment (#<token>), never from the query string.
export const balanceConfirmTokenOfHash = (): string | null => {
  if (typeof window === 'undefined') return null;
  const token = window.location.hash.replace(/^#/, '');
  return BALANCE_CONFIRMATION_TOKEN_PATTERN.test(token) ? token : null;
};

// Builds the full public balance-confirmation URL carrying the capability token in the fragment.
export const balanceConfirmShareUrl = (origin: string, token: string): string =>
  `${origin.replace(/\/+$/, '')}${BALANCE_CONFIRM_PATH}#${token}`;

// Validates an already-normalized plain decimal string against the server contract (up to 4 decimal places).
export const isValidClaimedDecimal = (value: string): boolean => CLAIMED_AMOUNT_PATTERN.test(value);

export type BalanceClaimSide = 'debit' | 'credit';

// Default ledger side for counterparty claimed balance: 131 (AR) is debit-normal, 331 (AP) is credit-normal.
export const defaultClaimedBalanceSide = (direction: '131' | '331'): BalanceClaimSide =>
  direction === '331' ? 'credit' : 'debit';

// Converts a parsed decimal string into canonical ledger sign (debit - credit, i.e. negative for credit side).
// Preserves explicit manual negative input without double-negating and normalizes negative zero to non-negative zero.
export function applyClaimedBalanceSide(parsedDecimal: string, side: BalanceClaimSide): string {
  const trimmed = parsedDecimal.trim();
  if (/^-?0(?:\.0+)?$/.test(trimmed)) return trimmed.replace(/^-/, '');
  if (trimmed.startsWith('-')) return trimmed;
  return side === 'credit' ? `-${trimmed}` : trimmed;
}

// Loads the frozen balance-confirmation statement for a public token.
// Returns null on 404 (opaque invalid/expired/revoked/cancelled/unentitled).
export async function loadBalanceConfirmPublicView(
  token: string,
  doFetch: typeof fetch = fetch,
): Promise<BalanceConfirmationPublicView | null> {
  const res = await doFetch(apiUrl('/api/finance/balance-confirm/view'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [BALANCE_CONFIRM_TOKEN_HEADER]: token,
    },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as BalanceConfirmationPublicView;
}

// Submits a single-use counterparty Confirm or Dispute response against a public balance-confirmation token.
export async function submitBalanceConfirmResponse(
  params: { token: string; body: BalanceConfirmationPublicRespondBody },
  doFetch: typeof fetch = fetch,
): Promise<BalanceConfirmationPublicRespondResult> {
  const res = await doFetch(apiUrl('/api/finance/balance-confirm/respond'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [BALANCE_CONFIRM_TOKEN_HEADER]: params.token,
    },
    body: JSON.stringify(params.body),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as BalanceConfirmationPublicRespondResult;
}
