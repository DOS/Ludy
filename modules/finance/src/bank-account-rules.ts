// SPDX-License-Identifier: AGPL-3.0-only
// Learned rules that point a bank statement line's text (when the line names no party) at a standard chart account
// (#5427), after the learned party rules of #2402:
// - Learning: inside finance.voucher.record, when a user approves a single-line voucher sourced from a bank statement
//   line with no party using an active non-custom chart account matching the entity's regime and line direction, the
//   keyed hash of the line's distinctive words (domain/bank-rule-key.ts) is recorded for that account. Plaintext words
//   are never stored.
// - Matching: finance.bank.account_suggestion checks active learned rules ahead of built-in keywords and AI. Rules whose
//   source voucher was later reversed stop teaching at read time. Multiple live accounts on one key collide and return
//   none deterministically until resolved in Settings.
// - Settings: every role lists rules for the chosen entity; owners and admins remove rules (R1, audited without key_hash).
import { sql } from 'kysely';
import { z } from 'zod';
import { isInflow, voucherCode, zId, type BankAccountRule, type VoucherType } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, bankLineAccountCodes, isBankLineRegime, type BankLineRegime } from '@ludy/l10n-vn';
import { chartAccounts } from './accounts.ts';
import { BANK_RULE_LIST_LIMIT, memberDisplayNames } from './bank-rules.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { booksOn, type BooksOn } from './books.ts';
import { bankLineKey } from './domain/bank-rule-key.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
export const BANK_ACCOUNT_RULE_KEY_VERSION = 1;

export function bankLineRegimeFor(books: BooksOn): BankLineRegime | null {
  return isBankLineRegime(books.regime) ? books.regime : null;
}

function notReversedVoucherSql(orgRef: ReturnType<typeof sql.ref>, voucherRef: ReturnType<typeof sql.ref>) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry j
    JOIN ludy_finance.journal_entry x ON x.org_id = j.org_id AND x.reverses_entry_id = j.id
    WHERE j.org_id = ${orgRef} AND j.source_id = ${voucherRef} AND j.source_type = ${VOUCHER_SOURCE} AND j.reverses_entry_id IS NULL
  )`;
}

export async function learnedAccount(
  ctx: QueryContext,
  line: { description: string; legalEntityId: string },
  options: readonly { code: string; name: string }[],
): Promise<{ code: string; name: string } | null> {
  if (options.length === 0) return null;
  const key = bankLineKey(line.description);
  if (key === null) return null;
  const codes = options.map((o) => o.code);
  const { rows } = await sql<{ account_code: string }>`
    SELECT DISTINCT r.account_code
    FROM ludy_finance.bank_account_rule r
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${line.legalEntityId}
      AND r.key_version = ${BANK_ACCOUNT_RULE_KEY_VERSION}
      AND r.key_hash = ludy_finance.bank_account_rule_hash(${BANK_ACCOUNT_RULE_KEY_VERSION}, ${key})
      AND r.account_code = ANY (${codes}::text[])
      AND ${notReversedVoucherSql(sql.ref('r.org_id'), sql.ref('r.source_voucher_id'))}`.execute(ctx.trx);
  // Collisions on one key yield multiple accounts and return none deterministically.
  if (rows.length !== 1) return null;
  const matched = rows[0]?.account_code;
  return options.find((o) => o.code === matched) ?? null;
}

export interface LearnBankAccountInput {
  voucherId: string;
  voucherType: VoucherType;
  date: string;
  legalEntityId: string;
  lineDescription: string;
  amount: string;
  accountCode: string;
}

export async function learnAccountFromVoucher(
  ctx: CommandContext,
  input: LearnBankAccountInput,
): Promise<{ id: string; accountCode: string } | null> {
  if (ctx.actor.type !== 'user') return null;
  const bookCurrency = await orgBookCurrency(ctx);
  const amount = new Decimal(input.amount);
  if (amount.isZero() || amount.decimalPlaces() > minorUnits(bookCurrency)) return null;
  const key = bankLineKey(input.lineDescription);
  if (key === null) return null;
  const books = await booksOn(ctx, input.legalEntityId, input.date);
  const regime = bankLineRegimeFor(books);
  if (regime === null) return null;
  const direction = isInflow(input.voucherType) ? 'in' : 'out';
  if (!bankLineAccountCodes(regime, direction).includes(input.accountCode)) return null;
  const chart = await chartAccounts(ctx, [input.accountCode], { legalEntityId: input.legalEntityId, date: input.date });
  const account = chart.get(input.accountCode);
  if (!account || !account.active || account.custom) return null;

  // Drop a stale reversed rule for the same key and account so re-learning inserts cleanly without needing UPDATE.
  await sql`
    DELETE FROM ludy_finance.bank_account_rule r
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${input.legalEntityId}
      AND r.key_version = ${BANK_ACCOUNT_RULE_KEY_VERSION}
      AND r.key_hash = ludy_finance.bank_account_rule_hash(${BANK_ACCOUNT_RULE_KEY_VERSION}, ${key})
      AND r.account_code = ${input.accountCode}
      AND NOT ${notReversedVoucherSql(sql.ref('r.org_id'), sql.ref('r.source_voucher_id'))}`.execute(ctx.trx);

  const { rows } = await sql<{ id: string }>`
    INSERT INTO ludy_finance.bank_account_rule (org_id, legal_entity_id, key_version, key_hash, account_code, confirmed_by, confirmed_at, source_voucher_id)
    VALUES (${ctx.orgId}, ${input.legalEntityId}, ${BANK_ACCOUNT_RULE_KEY_VERSION}, ludy_finance.bank_account_rule_hash(${BANK_ACCOUNT_RULE_KEY_VERSION}, ${key}), ${input.accountCode}, ${ctx.actor.userId}, ${ctx.now}, ${input.voucherId})
    ON CONFLICT ON CONSTRAINT bank_account_rule_key_uq DO NOTHING
    RETURNING id`.execute(ctx.trx);
  const id = rows[0]?.id;
  return id ? { id, accountCode: input.accountCode } : null;
}

export const bankAccountRulesList = defineQuery({
  name: 'finance.bank_account_rules.list',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<BankAccountRule[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { rows } = await sql<{
      id: string;
      account_code: string;
      account_name: string | null;
      confirmed_by: string | null;
      confirmed_at: Date;
      source_voucher_id: string;
      voucher_type: VoucherType;
      number: number;
    }>`
      SELECT r.id, r.account_code, COALESCE(ca.name, a.name) AS account_name, r.confirmed_by, r.confirmed_at, r.source_voucher_id, v.voucher_type, v.number
      FROM ludy_finance.bank_account_rule r
      JOIN ludy_finance.cash_voucher v ON v.org_id = r.org_id AND v.id = r.source_voucher_id
      LEFT JOIN LATERAL (
        SELECT b.regime, b.chart_version
        FROM ludy_finance.legal_entity_books b
        WHERE b.org_id = v.org_id AND b.legal_entity_id = v.legal_entity_id AND b.effective_from <= v.voucher_date
        ORDER BY b.effective_from DESC
        LIMIT 1
      ) b ON true
      LEFT JOIN ludy_finance.chart_account ca ON ca.regime = b.regime AND ca.version = b.chart_version AND ca.code = r.account_code
      LEFT JOIN ludy_finance.account a ON a.code = r.account_code
      WHERE r.org_id = ${ctx.orgId}
        AND r.legal_entity_id = ${legalEntityId}
        AND ${notReversedVoucherSql(sql.ref('r.org_id'), sql.ref('r.source_voucher_id'))}
      ORDER BY r.confirmed_at DESC, r.id DESC
      LIMIT ${BANK_RULE_LIST_LIMIT}`.execute(ctx.trx);
    const names = await memberDisplayNames(ctx, rows.map((r) => r.confirmed_by));
    return rows.map((r) => ({
      id: r.id,
      accountCode: r.account_code,
      accountName: r.account_name,
      confirmedBy: r.confirmed_by ? (names.get(r.confirmed_by) ?? null) : null,
      confirmedAt: r.confirmed_at.toISOString(),
      voucher: { voucherId: r.source_voucher_id, code: voucherCode(r.voucher_type, r.number) },
    }));
  },
});

export const removeBankAccountRule = defineCommand({
  name: 'finance.bank_account_rule.remove',
  input: z.object({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.bank_account_rule', id: input.id }),
  handler: async (ctx, { id }) => {
    const removed = await ctx.trx
      .deleteFrom('ludy_finance.bank_account_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', id)
      .returning(['account_code', 'confirmed_by', 'source_voucher_id', 'legal_entity_id'])
      .executeTakeFirst();
    if (!removed) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc này; có thể đã có người xóa');
    // Audit provenance only; never store or expose key_hash or bank statement text.
    ctx.audit({
      ruleId: id,
      accountCode: removed.account_code,
      confirmedBy: removed.confirmed_by,
      sourceVoucherId: removed.source_voucher_id,
      legalEntityId: removed.legal_entity_id,
    });
    return { id };
  },
});

export const bankAccountRuleCommands = [removeBankAccountRule];
export const bankAccountRuleQueries = [bankAccountRulesList];
