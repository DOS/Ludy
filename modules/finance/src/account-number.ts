// SPDX-License-Identifier: AGPL-3.0-only
// The number of a bank account as the books keep it (#2183): only its digits, 6 to 20 of them, whatever grouping the bank
// prints (spaces, dots or dashes between groups). Shared by the recording of a number (bank-account-number.ts) and the
// statement path (bank-statement-file.ts), which compare digits alone.
import { sql } from 'kysely';
import type { QueryContext } from '@ludy/kernel-runtime';

// The digits of a typed number, or null when it holds anything but digits and the usual group separators, or has fewer
// than 6 or more than 20 digits.
export function accountNumberDigits(raw: string): string | null {
  const digits = raw.replace(/[\s.-]/g, '');
  return /^\d{6,20}$/.test(digits) ? digits : null;
}

// The digits of a bank feed account's external id, as the statement path compares them (bank-statement-file.ts strips every
// non-digit in SQL, so an id such as `SBX-7770001111` is the number 7770001111). Whatever it holds, never null: an id with
// no digit gives ''.
export function feedAccountDigits(externalAccountId: string): string {
  return externalAccountId.replace(/[^0-9]/g, '');
}

// What the worker's listing says of a feed account's number, as stored (bank_feed_listed_account.account_number): null when the listing says nothing
// (the external id IS the number: the test feed, Tingee), the digits when the provider names the account by an opaque id (SePay) and reports a number of 1 to 32 digits,
// and '' for anything else (nothing reported, a letter or a separator in it, too long): the id's digits then mean nothing, and the account is left out of every number-based rule.
export function listedAccountNumber(reported: string | undefined): string | null {
  return reported === undefined ? null : /^[0-9]{1,32}$/.test(reported) ? reported : '';
}

// The providers whose external account id is opaque (SePay's UUID, Wise's profile and balance ids, Stripe's currency balance, Plaid's account_id, GoCardless's UUID), never a number. `ludy_finance.account_number_is_own` keeps the same list in SQL. A row of one of them that holds no stored number (NULL: written before the column existed) is read as ''
// (no usable number), not as the digits of the id: those digits mean nothing and could even match a real number.
const OPAQUE_ID_PROVIDERS = ['bank_sepay', 'bank_wise', 'bank_stripe', 'bank_plaid', 'bank_gocardless'] as const;
export const opaqueIdProvider = (provider: string): boolean => (OPAQUE_ID_PROVIDERS as readonly string[]).includes(provider);

// The number a feed account takes to the books, from what its listing stored (see listedAccountNumber): the stored digits, the digits of its external id
// when nothing is stored (NULL) and the provider's ids are numbers, and null for '' (the provider reported none: no number-based rule applies, and the id's digits are never read),
// which is also what NULL means for a provider with an opaque id.
export function feedAccountNumber(stored: string | null, externalAccountId: string, provider: string): string | null {
  if (stored === null) return opaqueIdProvider(provider) ? null : accountNumberDigits(feedAccountDigits(externalAccountId));
  return stored === '' ? null : stored;
}

// The same rule in SQL, over bank_feed_account's own columns: the number stored on the mapping, else the digits of the external id (the rows made before the
// column existed, and the providers whose id is the number); '' (no usable number) never equals the 6 to 20 digits a number is compared as. A NULL on a connection of a provider with an
// opaque id (SePay) is '' too: the id's digits are never read. Written for a query on bank_feed_account alone (no alias).
export const feedAccountNumberSql = sql<string>`COALESCE(ludy_finance.bank_feed_account.account_number, CASE WHEN EXISTS (SELECT 1 FROM ludy_kernel.channel_connection AS cc WHERE cc.org_id = ludy_finance.bank_feed_account.org_id AND cc.id = ludy_finance.bank_feed_account.channel_connection_id AND cc.provider = ANY (${sql.val([...OPAQUE_ID_PROVIDERS])}::text[])) THEN '' ELSE pg_catalog.regexp_replace(ludy_finance.bank_feed_account.external_account_id, '[^0-9]', '', 'g') END)`;

// The bank accounts and legal entities the org's own number `digits` is mapped to: by a bank feed mapping (#2099), whose number is the one stored on it
// or the digits of its external account id (feedAccountNumberSql), or by a number an owner or admin recorded on the bank account itself (#2183). One place for what
// counts as the org's own account number, for routing a statement (bank-statement-file.ts) and for learning no rule from it
// (bank-rules.ts). Read under the caller's own row security.
export async function mappedAccounts(ctx: QueryContext, digits: string): Promise<Array<{ bank_account: string; legal_entity_id: string }>> {
  const fed = await ctx.trx
    .selectFrom('ludy_finance.bank_feed_account')
    .select(['bank_account', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`${feedAccountNumberSql} = ${digits}`)
    .execute();
  const recorded = await ctx.trx
    .selectFrom('ludy_finance.bank_account_number')
    .select(['bank_account', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('account_number', '=', digits)
    .execute();
  return [...fed, ...recorded];
}

// Whether `digits` belongs to any of the org's own bank accounts (recorded or feed-mapped), across every legal entity of the
// org (#6393). Runs through the narrow SECURITY DEFINER `ludy_finance.account_number_is_own` so a member whose `le_scope`
// excludes another entity still never teaches an `account` rule or sees `counterpartyAccountMask` on that entity's own
// number, while leaking zero entity or account metadata.
export async function accountNumberIsOwn(ctx: QueryContext, digits: string): Promise<boolean> {
  const { rows } = await sql<{ own: boolean }>`SELECT ludy_finance.account_number_is_own(${digits}) AS own`.execute(ctx.trx);
  return rows[0]?.own === true;
}

// The number with all but its last digits hidden: enough to tell which account is meant, never the number itself. The
// last four digits, or fewer for a short number (never more than half of it less one, at least two), so most of it is
// always hidden.
export function maskAccountNumber(digits: string): string {
  const shown = Math.max(2, Math.min(4, Math.floor(digits.length / 2) - 1));
  return `${'*'.repeat(Math.min(digits.length - shown, 8))}${digits.slice(-shown)}`;
}
