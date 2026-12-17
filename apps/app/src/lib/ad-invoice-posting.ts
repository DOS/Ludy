// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the unbooked ad invoices strip (#9564): strict Vietnamese/English FX rate parsing via decimal.js
// (never JS Number) and legal-entity scoping for ad accounts on /vouchers.
import { money } from '@ludy/l10n-vn';
import type { AdAccountView } from '@ludy/kernel-contract';
import { parseExchangeRate } from './exchange-rate.ts';

// Cap per-account fan-out queries on /vouchers so an org with many accounts never fires unbounded parallel fetches.
export const MAX_UNBOOKED_AD_ACCOUNTS = 20;

export function parseAdInvoiceRate(text: string): string | null {
  const canonical = parseExchangeRate(text);
  if (canonical === null) return null;
  try {
    const value = money(canonical);
    if (!value.isFinite() || value.lte(0)) return null;
    return canonical;
  } catch {
    return null;
  }
}

export function filterAdAccountsByLegalEntity<T extends Pick<AdAccountView, 'legalEntityId'>>(
  accounts: readonly T[],
  legalEntityId: string | undefined,
): T[] {
  if (!legalEntityId) return [];
  return accounts.filter((account) => account.legalEntityId === legalEntityId);
}
