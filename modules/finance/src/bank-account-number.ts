// SPDX-License-Identifier: AGPL-3.0-only
// The numbers of the org's bank accounts (#2183, after #2142): an owner or admin records the digits a bank statement names
// on a bank account of an entity, so a statement that arrives by email or in the Inbox finds its account without a bank
// feed (a bank feed mapping, #2099, is the other way; both are read by finance.bank.statement_stage).
// - finance.bank_account_number.set: records a number on a bank account (a 112 account or an org sub-account under it, in
//   use). One number belongs to one bank account of an org: the same number on the same account is a no-op, on another
//   account (or as a bank feed mapping of another account) is BANK_ACCOUNT_NUMBER_TAKEN. A bank account may hold several.
//   The bank the number is at (a code of the bank list, #6709) may be given with it; the same number on the same account with another bank replaces the record (a row is never updated: it is removed and made
//   again in one transaction with the same id, recorder and time; one set event is audited, with the previous bank). `bankCode: null` says "no bank" on purpose (#6732): an existing record loses its bank the same way
//   (replaced, with the previous bank audited) and the reminder's QR stays off; omitted still keeps the bank on record.
//   A set is R3 (#6816): the number is also what the reminder mail's VietQR encodes (#6709), so a wrong number is scanned and paid without a person reading it. It needs a fresh second factor, as a
//   supplier's bank account does (supplier-bank-account.ts), and the owners are told who set it and when, with the number masked (finance.bank_number_changed, notifications.ts). Who may set it is unchanged.
// - finance.bank_account_number.clear: removes a number; the lines already imported stay. Changing a number is a clear
//   and a set; both are audited, with the number replaced by its class (the audit trail never holds an account number). A clear leaves the reminder with no account to pay into, so it stays R1.
// - finance.bank_account_number.list: the numbers the caller's entities hold, for the Settings card (owners and admins).
// A number belongs to an entity (the row is under the entity scope): the one that holds the bank account, as a feed
// mapping does. Nothing here moves money or posts a line.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { auditValue, zBankAccountNumberSet, zId, type BankAccountNumberView } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { isBankCode } from '@ludy/l10n-vn';
import { accountNumberDigits, feedAccountNumberSql } from './account-number.ts';
import { bankAccount } from './bank.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { financeManifest } from './manifest.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
// The number is a `payment` column: an audit fact keeps its class, never its digits (#1626). bank_account is the chart
// account code (112x) the number is recorded on, internal data as in bank-feed.ts, listed for this file in
// apps/kernel/test/audit-facts.test.ts.
const NUMBER = financeManifest.tables.ludy_finance.bank_account_number;
// The most numbers an org records: the Settings card lists them all, so every record stays visible and removable.
export const BANK_ACCOUNT_NUMBER_MAX = 500;

// One answer for a number that is on another bank account, whether the caller can read that row or row security hides it
// (as #2079 did for a feed mapping): nothing says which entity or account holds it.
const taken = () => new DomainError('BANK_ACCOUNT_NUMBER_TAKEN', 409, 'Số tài khoản này đã gắn với một tài khoản ngân hàng khác của tổ chức; hãy gỡ số đó ở tài khoản kia trước');

// The event a recorded number writes (#6816), told to the owners by finance.notification.dispatch. It holds ids, the chart code and the last four digits only: never the number.
export const BANK_ACCOUNT_NUMBER_CHANGED_EVENT = 'finance.bank_account_number.changed';

export const bankAccountNumberSet = defineCommand({
  name: 'finance.bank_account_number.set',
  input: zBankAccountNumberSet,
  // It decides which bank account a statement's lines are offered to (a member still imports them) and posts nothing, but the number is where a customer is told to pay in (the reminder's text and its VietQR,
  // #6709), so a stolen session must not be enough to change it (#6816): R3, a human with a fresh second factor (policy P11), as a supplier's bank account is. Who may do it is unchanged: owners and admins.
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ id: string }> => {
    const digits = accountNumberDigits(input.accountNumber);
    if (digits === null) throw new DomainError('BANK_ACCOUNT_NUMBER_INVALID', 422, 'Số tài khoản chỉ gồm chữ số (6 đến 20 chữ số); khoảng trắng, dấu chấm và dấu gạch ngang giữa các nhóm số được bỏ qua');
    // The bank is one of the list (never typed free), so the QR names a bank the list holds (#6709).
    if (input.bankCode !== undefined && input.bankCode !== null && !isBankCode(input.bankCode)) throw new DomainError('BANK_CODE_UNKNOWN', 422, 'Ngân hàng này chưa có trong danh sách; hãy chọn một ngân hàng trong danh sách');
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    await bankAccount(ctx, input.bankAccount, true, { legalEntityId });
    // Two records of one number at once: the second waits, then finds the first's row (a lookup of a row that does not
    // exist yet locks nothing).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.bank_account_number:${ctx.orgId}:${digits}`}, 0))`.execute(ctx.trx);
    const existing = await ctx.trx
      .selectFrom('ludy_finance.bank_account_number')
      .select(['id', 'bank_account', 'legal_entity_id', 'bank_code', 'created_by', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('account_number', '=', digits)
      .executeTakeFirst();
    // The row replaced when the same number on the same account is recorded again with another bank (#6709): a row is never updated, so it is removed and made again in this transaction, under the number's lock,
    // with the same id, recorder and time, so a reminder draft holding its id and the order of the accounts stay as they were. Nothing is removed until every refusal below has been passed.
    let replaced: { id: string; bankCode: string | null; createdBy: string | null; createdAt: Date | string } | null = null;
    if (existing) {
      if (existing.bank_account !== input.bankAccount || existing.legal_entity_id !== legalEntityId) throw taken();
      if (input.bankCode === undefined || input.bankCode === existing.bank_code) return { id: existing.id };
      replaced = { id: existing.id, bankCode: existing.bank_code, createdBy: existing.created_by, createdAt: existing.created_at };
    }
    // The same number as a bank feed mapping of another bank account would make a statement for it ambiguous. Owners and
    // admins, the only callers, always hold the org-wide entity scope (enter_context seals '*' for them), so no mapping of
    // another entity is hidden from this lookup.
    const fed = await ctx.trx
      .selectFrom('ludy_finance.bank_feed_account')
      .select(['bank_account', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where(sql<boolean>`${feedAccountNumberSql} = ${digits}`)
      .execute();
    if (fed.some((f) => f.bank_account !== input.bankAccount || f.legal_entity_id !== legalEntityId)) throw taken();
    // A new record only while the card can still list them all (counted after the lookups, so the same number again is a
    // no-op even at the limit; under the org's lock, so two records at once cannot both take the last place). A replaced
    // record is not a new one: it takes its own place again.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.bank_account_number:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const held = await ctx.trx
      .selectFrom('ludy_finance.bank_account_number')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (replaced === null && Number(held.n) >= BANK_ACCOUNT_NUMBER_MAX) {
      throw new DomainError('BANK_ACCOUNT_NUMBER_LIMIT', 422, `Tổ chức đã ghi đủ số tài khoản cho phép (${BANK_ACCOUNT_NUMBER_MAX}); hãy gỡ bớt số không dùng trước khi ghi thêm`);
    }
    if (replaced) await ctx.trx.deleteFrom('ludy_finance.bank_account_number').where('org_id', '=', ctx.orgId).where('id', '=', replaced.id).execute();
    // Under the number's lock the lookups above have seen every row the caller may read. A conflict here is a row that
    // row security hides from the caller (another entity's): the same answer as a visible one.
    const inserted = await ctx.trx
      .insertInto('ludy_finance.bank_account_number')
      .values({
        org_id: ctx.orgId,
        ...(replaced ? { id: replaced.id, created_at: replaced.createdAt } : {}),
        legal_entity_id: legalEntityId,
        bank_account: input.bankAccount,
        account_number: digits,
        created_by: replaced ? replaced.createdBy : ctx.actor.type === 'user' ? ctx.actor.userId : null,
        bank_code: input.bankCode ?? null,
      })
      .onConflict((oc) => oc.columns(['org_id', 'account_number']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) throw taken();
    ctx.audit({
      numberId: inserted.id,
      bankAccount: input.bankAccount,
      legalEntityId,
      accountNumber: auditValue(NUMBER, 'account_number', digits),
      ...(input.bankCode === undefined ? {} : { bankCode: input.bankCode }),
      ...(replaced ? { previousBankCode: replaced.bankCode } : {}),
    });
    // The owners are told, from the event (the same transaction as the record, so a number never lands without its notice). `change` says whether a number was added or only its bank replaced; the last four digits mask the rest.
    await ctx.emit(BANK_ACCOUNT_NUMBER_CHANGED_EVENT, { numberId: inserted.id, bankAccount: input.bankAccount, legalEntityId, last4: digits.slice(-4), change: replaced ? 'bank' : 'new' });
    return { id: inserted.id };
  },
});

export const bankAccountNumberClear = defineCommand({
  name: 'finance.bank_account_number.clear',
  input: z.strictObject({ id: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ id: string }> => {
    const removed = await ctx.trx
      .deleteFrom('ludy_finance.bank_account_number')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id', 'bank_account', 'legal_entity_id', 'account_number'])
      .executeTakeFirst();
    if (!removed) throw new DomainError('BANK_ACCOUNT_NUMBER_NOT_FOUND', 404, 'Không tìm thấy số tài khoản này');
    ctx.audit({ numberId: removed.id, bankAccount: removed.bank_account, legalEntityId: removed.legal_entity_id, accountNumber: auditValue(NUMBER, 'account_number', removed.account_number) });
    return { id: removed.id };
  },
});

export const bankAccountNumberList = defineQuery({
  name: 'finance.bank_account_number.list',
  input: z.object({}),
  access: MANAGERS,
  handler: async (ctx): Promise<BankAccountNumberView[]> => {
    const rows = await ctx.trx
      .selectFrom('ludy_finance.bank_account_number')
      .select(['id', 'bank_account', 'account_number', 'legal_entity_id', 'bank_code', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('bank_account')
      .orderBy('account_number')
      .limit(BANK_ACCOUNT_NUMBER_MAX)
      .execute();
    return rows.map((r) => ({ id: r.id, bankAccount: r.bank_account, accountNumber: r.account_number, legalEntityId: r.legal_entity_id, createdAt: new Date(r.created_at).toISOString(), bankCode: r.bank_code }));
  },
});

export const bankAccountNumberCommands = [bankAccountNumberSet, bankAccountNumberClear];
export const bankAccountNumberQueries = [bankAccountNumberList];
