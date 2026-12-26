// SPDX-License-Identifier: AGPL-3.0-only
// finance.home_money (#4785): the three money tiles on Home, read only. What customers still owe (B01 line 131), what the org still owes suppliers (B01 line 311)
// and the net balance of the bank accounts (112), as of one day (the database's today, in Vietnam, when asOf is left out). Every figure comes from the same summed
// balances finance.statements.period reads, in ONE statement (#365), restricted to the three account groups. Deterministic: no model. Who may see them is decided
// here: owners, admins and members holding a finance permission or role; for anyone else, and for an actor that is not a person, the answer is `available: false`
// with no figure, so the screen shows no tile and learns nothing of the books.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HOME_MONEY_BANK_ACCOUNTS_MAX,
  isInternationalRegime,
  zFinanceHomeMoneyInput,
  type AccountingRegime,
  type FinanceHomeMoney,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { chartAccounts } from './accounts.ts';
import { orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { BANK_ACCOUNT_PREFIX, buildHomeMoney, canSeeMoneyTotals, HOME_MONEY_PREFIXES, MONEY_PERMISSIONS, type HomeMoneyFigures } from './domain/home-money.ts';
import { buildInternationalBalanceSheet, trialBalanceFromEntries } from './domain/intl-reports.ts';
import { canonical } from './domain/money.ts';
import type { ReportEntry } from './domain/tt133-reports.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { asEntries, balances, type BalanceRow } from './statements.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

/** Account prefixes for the Home money tiles (bank, receivables, payables) by active regime. */
export function homeMoneyPrefixesFor(regime: AccountingRegime): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [
      accountFor(regime, 'bank_account'),
      accountFor(regime, 'accounts_receivable'),
      accountFor(regime, 'accounts_payable'),
    ];
  }
  return HOME_MONEY_PREFIXES;
}

/** Bank account prefix for Home money tiles by active regime ('1010' for Global, '112' for VN). */
export function bankAccountPrefixFor(regime: AccountingRegime): string {
  return isInternationalRegime(regime) ? accountFor(regime, 'bank_account') : BANK_ACCOUNT_PREFIX;
}

/** Pure Home money tile builder for international regimes (US GAAP, UK GAAP, IFRS for SMEs). */
export function buildIntlHomeMoney(
  regime: InternationalAccountingRegime,
  entries: ReportEntry[],
  legalEntityId: string,
  asOf: string,
  names: ReadonlyMap<string, string>,
  bookCurrency = 'USD',
): HomeMoneyFigures {
  const bs = buildInternationalBalanceSheet(
    regime,
    trialBalanceFromEntries(entries, { legalEntityId, asOf, bookCurrency }),
    { currency: bookCurrency },
  );
  const receivables = canonical(money(bs.currentAssets.lines.find((l) => l.key === 'accounts_receivable')?.amount ?? '0'));
  const payables = canonical(money(bs.currentLiabilities.lines.find((l) => l.key === 'accounts_payable')?.amount ?? '0'));

  const bankPrefix = accountFor(regime, 'bank_account');
  const perAccount = new Map<string, ReturnType<typeof money>>();
  for (const entry of entries) {
    if (entry.entryDate > asOf || entry.legalEntityId !== legalEntityId) continue;
    for (const l of entry.lines) {
      if (!l.accountCode.startsWith(bankPrefix)) continue;
      perAccount.set(l.accountCode, (perAccount.get(l.accountCode) ?? money(0)).plus(money(l.debit)).minus(money(l.credit)));
    }
  }
  const held = [...perAccount].filter(([, balance]) => !balance.isZero());
  const total = held.reduce((sum, [, balance]) => sum.plus(balance), money(0));
  const listed = held
    .sort((a, b) => b[1].abs().comparedTo(a[1].abs()) || a[0].localeCompare(b[0]))
    .slice(0, HOME_MONEY_BANK_ACCOUNTS_MAX)
    .map(([code, balance]) => ({ code, name: names.get(code) ?? null, balance: canonical(balance) }));
  return { receivables, payables, bank: canonical(total), bankAccounts: listed, bankAccountCount: held.length };
}

// The member's finance permissions and role keys (the assignments of this user, read inside the member's legal-entity scope).
async function financeStanding(ctx: QueryContext, userId: string): Promise<{ permissions: Set<string>; roleKeys: Set<string> }> {
  const { rows } = await sql<{ permission: string }>`
    SELECT k.p AS permission FROM unnest(ARRAY[${sql.join(MONEY_PERMISSIONS.map((p) => sql`${p}`))}]::text[]) AS k(p)
    WHERE ludy_kernel.member_has_permission(${ctx.orgId}::uuid, ${userId}::uuid, k.p)`.execute(ctx.trx);
  const assignments = await ctx.trx.selectFrom('ludy_kernel.role_assignment').select('role_key').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).execute();
  return { permissions: new Set(rows.map((r) => r.permission)), roleKeys: new Set(assignments.map((a) => a.role_key)) };
}

export async function financeHomeMoney(ctx: QueryContext, input: { asOf?: string | undefined }): Promise<FinanceHomeMoney> {
  if (ctx.actor.type !== 'user') return { available: false };
  const standing = ctx.role === 'owner' || ctx.role === 'admin' ? { permissions: new Set<string>(), roleKeys: new Set<string>() } : await financeStanding(ctx, ctx.actor.userId);
  if (!canSeeMoneyTotals({ role: ctx.role, ...standing })) return { available: false };

  // Home shows one entity's books: a caller who sees several legal entities and has none as the default has to choose one on the Kế toán screens.
  let entity: string;
  try {
    entity = await resolveLegalEntity(ctx, undefined);
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'LEGAL_ENTITY_REQUIRED' || error.code === 'LEGAL_ENTITY_NOT_ALLOWED')) return { available: false };
    throw error;
  }
  const asOf = input.asOf ?? (await databaseToday(ctx.trx));
  const [eff, bookCurrency] = await Promise.all([
    effectiveBooksRegime(ctx, entity, asOf),
    orgBookCurrency(ctx),
  ]);
  const rows = await balances(ctx, entity, null, asOf, false, homeMoneyPrefixesFor(eff.regime), undefined, eff.regime)
    .orderBy('account_code')
    .execute();
  // VN buildHomeMoney -> buildB01 checks currency against its default 'VND', so only international entries carry bookCurrency.
  const entries = asEntries(rows as BalanceRow[], asOf, entity, isInternationalRegime(eff.regime) ? bookCurrency : 'VND');
  const bankPrefix = bankAccountPrefixFor(eff.regime);
  const bankCodes = [...new Set(entries.flatMap((e) => e.lines.map((l) => l.accountCode)).filter((code) => code.startsWith(bankPrefix)))];
  const chart = await chartAccounts(ctx, bankCodes, { legalEntityId: entity, date: asOf });
  const names = new Map([...chart.values()].map((a) => [a.code, a.name]));
  const figures = isInternationalRegime(eff.regime)
    ? buildIntlHomeMoney(eff.regime, entries, entity, asOf, names, bookCurrency)
    : buildHomeMoney(entries, entity, asOf, names);
  return { available: true, asOf, ...figures };
}

export const financeHomeMoneyQuery = defineQuery({
  name: 'finance.home_money',
  input: zFinanceHomeMoneyInput,
  access: ALL,
  handler: (ctx, input): Promise<FinanceHomeMoney> => financeHomeMoney(ctx, input),
});

