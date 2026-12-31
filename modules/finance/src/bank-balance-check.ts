// SPDX-License-Identifier: AGPL-3.0-only
// finance.bank.balance_check (#6771): compares each 112* bank account's last imported statement running_balance on or
// before the month's last day against the ledger's cumulative net balance (SUM(debit - credit)) of that exact 112*
// account at that date, scoped by org_id and legal_entity_id. Skips accounts with no running_balance. Read only.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zBankBalanceCheckInput,
  type BankAccountBalanceCheck,
  type BankBalanceCheck,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { bankAccount } from './bank.ts';
import { compareBankAccountBalance } from './domain/bank-balance-check.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { monthBounds } from './domain/month-close.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

async function countManualVouchersBatch(
  ctx: QueryContext,
  legalEntityId: string,
  accountCodes: readonly string[],
  asOfDates: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await sql<{ bank_account: string; n: string }>`
    SELECT
      req.bank_account,
      (
        SELECT pg_catalog.count(DISTINCT j.id)
        FROM ludy_finance.journal_entry j
        INNER JOIN ludy_finance.journal_line l
          ON l.org_id = j.org_id AND l.entry_id = j.id
        WHERE j.org_id = ${ctx.orgId}::uuid
          AND j.legal_entity_id = ${legalEntityId}::uuid
          AND l.legal_entity_id = ${legalEntityId}::uuid
          AND l.account_code = req.bank_account
          AND j.entry_date <= req.as_of_date
          AND j.source_type <> 'finance.opening_balance'
          AND j.reverses_entry_id IS NULL
          AND ${latestRevision('j')}
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id
          )
          AND NOT (
            j.source_type = ${VOUCHER_SOURCE}
            AND EXISTS (
              SELECT 1 FROM ludy_finance.cash_voucher v
              WHERE v.org_id = j.org_id AND v.id = j.source_id
                AND (
                  v.bank_line_id IS NOT NULL
                  OR v.counter_bank_line_id IS NOT NULL
                  OR (
                    v.cash_account = req.bank_account
                    AND EXISTS (
                      SELECT 1 FROM ludy_finance.bank_line_voucher_link bl
                      WHERE bl.org_id = v.org_id
                        AND bl.legal_entity_id = v.legal_entity_id
                        AND bl.voucher_id = v.id
                        AND bl.unlinked_at IS NULL
                    )
                  )
                )
            )
          )
          AND NOT (
            j.source_type = ${JOURNAL_VOUCHER_SOURCE}
            AND EXISTS (
              SELECT 1 FROM ludy_finance.journal_voucher jv
              WHERE jv.org_id = j.org_id AND jv.id = j.source_id
                AND jv.payout_bank_line_id IS NOT NULL
            )
          )
      )::text AS n
    FROM unnest(${accountCodes}::text[], ${asOfDates}::date[]) AS req(bank_account, as_of_date)`.execute(ctx.trx);
  return new Map(rows.map((r) => [r.bank_account, Number(r.n)]));
}

async function countDuplicateLinesBatch(
  ctx: QueryContext,
  legalEntityId: string,
  accountCodes: readonly string[],
  asOfDates: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await sql<{ bank_account: string; n: string }>`
    SELECT
      g.bank_account,
      COALESCE(pg_catalog.sum(g.extra), 0)::text AS n
    FROM (
      SELECT
        l.bank_account,
        (pg_catalog.count(*) - 1) AS extra
      FROM unnest(${accountCodes}::text[], ${asOfDates}::date[]) AS req(bank_account, as_of_date)
      INNER JOIN ludy_finance.bank_line l
        ON l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${legalEntityId}::uuid
       AND l.bank_account = req.bank_account
       AND l.value_date <= req.as_of_date
      GROUP BY l.bank_account, l.value_date, l.amount
      HAVING pg_catalog.count(*) > 1
        AND (
          pg_catalog.bool_or(l.ambiguous)
          OR pg_catalog.count(DISTINCT COALESCE(l.bank_ref, '')) > 1
        )
    ) g
    GROUP BY g.bank_account`.execute(ctx.trx);
  return new Map(rows.map((r) => [r.bank_account, Number(r.n)]));
}

async function countBalanceBreaksBatch(
  ctx: QueryContext,
  legalEntityId: string,
  accountCodes: readonly string[],
  asOfDates: readonly string[],
): Promise<Map<string, number>> {
  const { rows } = await sql<{ bank_account: string; n: string }>`
    SELECT
      s.bank_account,
      pg_catalog.count(*)::text AS n
    FROM (
      SELECT
        l.bank_account,
        l.amount,
        l.running_balance,
        pg_catalog.lag(l.running_balance) OVER (
          PARTITION BY l.bank_account
          ORDER BY l.value_date, l.import_id, l.position, l.id
        ) AS prev_balance
      FROM unnest(${accountCodes}::text[], ${asOfDates}::date[]) AS req(bank_account, as_of_date)
      INNER JOIN ludy_finance.bank_line l
        ON l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${legalEntityId}::uuid
       AND l.bank_account = req.bank_account
       AND l.value_date <= req.as_of_date
    ) s
    WHERE s.prev_balance IS NOT NULL
      AND s.running_balance IS NOT NULL
      AND (s.prev_balance + s.amount) <> s.running_balance
    GROUP BY s.bank_account`.execute(ctx.trx);
  return new Map(rows.map((r) => [r.bank_account, Number(r.n)]));
}

export async function bankBalanceChecks(
  ctx: QueryContext,
  legalEntityId: string,
  month: string,
  options: { bankAccount?: string; asOfDate?: string; diagnose?: boolean } = {},
): Promise<BankAccountBalanceCheck[]> {
  const bounds = monthBounds(month);
  const { bankAccount: bankAccountCode, asOfDate, diagnose = true } = options;
  const cutoffDate = asOfDate !== undefined && asOfDate < bounds.last ? asOfDate : bounds.last;
  const { rows: lastLines } = await sql<{
    bank_account: string;
    as_of_date: string;
    statement_balance: string;
  }>`
    SELECT DISTINCT ON (l.bank_account)
      l.bank_account,
      pg_catalog.to_char(l.value_date, 'YYYY-MM-DD') AS as_of_date,
      l.running_balance::text AS statement_balance
    FROM ludy_finance.bank_line l
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND l.value_date <= ${cutoffDate}::date
      AND l.running_balance IS NOT NULL
      ${bankAccountCode !== undefined ? sql`AND l.bank_account = ${bankAccountCode}` : sql``}
    ORDER BY l.bank_account, l.value_date DESC, l.import_id DESC, l.position DESC, l.id DESC`.execute(ctx.trx);

  if (lastLines.length === 0) return [];

  const accountCodes = lastLines.map((r) => r.bank_account);
  const asOfDates = lastLines.map((r) => r.as_of_date);
  const { rows: ledgerRows } = await sql<{ bank_account: string; ledger_balance: string }>`
    SELECT
      req.bank_account,
      COALESCE(
        (
          SELECT pg_catalog.sum(l.debit - l.credit)
          FROM ludy_finance.journal_line l
          INNER JOIN ludy_finance.journal_entry j
            ON j.org_id = l.org_id AND j.id = l.entry_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.legal_entity_id = ${legalEntityId}::uuid
            AND l.account_code = req.bank_account
            AND j.entry_date <= req.as_of_date
        ),
        0
      )::text AS ledger_balance
    FROM unnest(${accountCodes}::text[], ${asOfDates}::date[]) AS req(bank_account, as_of_date)`.execute(ctx.trx);

  const ledgerByAccount = new Map(ledgerRows.map((r) => [r.bank_account, r.ledger_balance]));

  const normalized = lastLines.map((row) => {
    const statementBalance = new Decimal(row.statement_balance).toFixed();
    const ledgerBalance = new Decimal(ledgerByAccount.get(row.bank_account) ?? '0').toFixed();
    const matched = new Decimal(ledgerBalance).equals(statementBalance);
    return {
      bankAccount: row.bank_account,
      asOfDate: row.as_of_date,
      statementBalance,
      ledgerBalance,
      matched,
    };
  });

  const mismatched = diagnose ? normalized.filter((r) => !r.matched) : [];
  let manualByAccount = new Map<string, number>();
  let duplicateByAccount = new Map<string, number>();
  let breakByAccount = new Map<string, number>();
  if (mismatched.length > 0) {
    const mismatchedCodes = mismatched.map((r) => r.bankAccount);
    const mismatchedDates = mismatched.map((r) => r.asOfDate);
    manualByAccount = await countManualVouchersBatch(ctx, legalEntityId, mismatchedCodes, mismatchedDates);
    duplicateByAccount = await countDuplicateLinesBatch(ctx, legalEntityId, mismatchedCodes, mismatchedDates);
    breakByAccount = await countBalanceBreaksBatch(ctx, legalEntityId, mismatchedCodes, mismatchedDates);
  }

  return normalized.map((row) =>
    compareBankAccountBalance({
      bankAccount: row.bankAccount,
      asOfDate: row.asOfDate,
      statementBalance: row.statementBalance,
      ledgerBalance: row.ledgerBalance,
      manualVoucherCount: manualByAccount.get(row.bankAccount) ?? 0,
      duplicateLineCount: duplicateByAccount.get(row.bankAccount) ?? 0,
      balanceBreakCount: breakByAccount.get(row.bankAccount) ?? 0,
    }),
  );
}

export const bankBalanceCheck = defineQuery({
  name: 'finance.bank.balance_check',
  input: zBankBalanceCheckInput,
  access: ALL,
  handler: async (ctx, input): Promise<BankBalanceCheck> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.bankAccount !== undefined) await bankAccount(ctx, input.bankAccount, false, { legalEntityId });
    const accounts = await bankBalanceChecks(ctx, legalEntityId, input.month, {
      ...(input.bankAccount !== undefined ? { bankAccount: input.bankAccount } : {}),
      diagnose: true,
    });
    return { month: input.month, legalEntityId, accounts };
  },
});
