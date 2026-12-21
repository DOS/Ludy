// SPDX-License-Identifier: AGPL-3.0-only
// Link an open bank statement line to an already-posted bank voucher (issue #8168), and warn before creating a second
// voucher when a matching unlinked posted voucher already exists.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BANK_VOUCHER_LINK_WINDOW_DAYS,
  voucherCode,
  zBankLinkVoucherInput,
  zBankUnlinkVoucherInput,
  zId,
  type BankLinkVoucherResult,
  type BankLinkableVoucher,
  type BankLinkableVouchers,
  type BankUnlinkVoucherResult,
  type Check,
  type VoucherType,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { bankLineStates, bankVoucherType, findBankLine, lockBankLine, type StoredBankLine } from './bank-match.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { daysBetweenIsoDates } from './domain/bank-match.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';
import { autoCloseDocumentRequestsForBankLines } from './document-request.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const LINKABLE_VOUCHERS_LIMIT = 20;

interface LinkableVoucherRow {
  id: string;
  voucher_type: string;
  number: number;
  voucher_date: string;
  amount: string;
  description: string;
  party_id: string | null;
  party_name: string | null;
  entry_id: string;
  days_apart: number;
}

// Already-posted, unreversed, unlinked bank vouchers matching a bank line's entity, account, direction, exact amount,
// and +-7 day date window (#8168). Bounded to LINKABLE_VOUCHERS_LIMIT rows.
export async function findLinkableVouchersForLine(ctx: QueryContext, line: StoredBankLine): Promise<BankLinkableVoucher[]> {
  const bookCurrency = await orgBookCurrency(ctx);
  const absAmount = new Decimal(line.amount).abs();
  if (absAmount.isZero() || absAmount.decimalPlaces() > minorUnits(bookCurrency)) return [];
  const voucherType = bankVoucherType(line.amount);
  const { rows } = await sql<LinkableVoucherRow>`
    SELECT v.id::text AS id,
           v.voucher_type,
           v.number,
           pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date,
           v.amount::text AS amount,
           v.description,
           v.party_id::text AS party_id,
           pa.name AS party_name,
           e.id::text AS entry_id,
           pg_catalog.abs(v.voucher_date - ${line.date}::date)::int AS days_apart
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry e
      ON e.org_id = v.org_id
     AND e.source_id = v.id
     AND e.source_type = ${VOUCHER_SOURCE}
     AND e.reverses_entry_id IS NULL
     AND ${latestRevision('e')}
    LEFT JOIN ludy_kernel.party pa
      ON pa.org_id = v.org_id AND pa.id = v.party_id
    WHERE v.org_id = ${ctx.orgId}
      AND v.legal_entity_id = ${line.legalEntityId}
      AND v.voucher_type = ${voucherType}
      AND v.cash_account = ${line.bankAccount}
      AND v.amount = ${canonical(absAmount)}::numeric
      AND v.bank_line_id IS NULL
      AND v.counter_bank_line_id IS NULL
      AND v.voucher_date BETWEEN (${line.date}::date - ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
                             AND (${line.date}::date + ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.bank_line_voucher_link bl
        WHERE bl.org_id = v.org_id AND bl.voucher_id = v.id AND bl.unlinked_at IS NULL
      )
    ORDER BY pg_catalog.abs(v.voucher_date - ${line.date}::date), v.voucher_date, v.number
    LIMIT ${LINKABLE_VOUCHERS_LIMIT}`.execute(ctx.trx);

  return rows.map((r) => ({
    id: r.id,
    code: voucherCode(r.voucher_type as VoucherType, r.number),
    type: r.voucher_type as VoucherType,
    date: r.voucher_date,
    amount: new Decimal(r.amount).toFixed(),
    description: r.description,
    party: r.party_id && r.party_name !== null ? { id: r.party_id, name: r.party_name } : null,
    journalEntryId: r.entry_id,
    daysApart: Number(r.days_apart),
  }));
}

// Batched check for bankMatchGroups: returns the subset of open line ids that already have at least one matching
// unlinked posted voucher, in one query per legal entity (zero N+1).
export async function linesWithLinkableVouchers(ctx: QueryContext, lines: readonly StoredBankLine[]): Promise<Set<string>> {
  const matched = new Set<string>();
  if (lines.length === 0) return matched;
  const bookCurrency = await orgBookCurrency(ctx);
  const scale = minorUnits(bookCurrency);
  const byEntity = new Map<string, StoredBankLine[]>();
  for (const line of lines) {
    const abs = new Decimal(line.amount).abs();
    if (abs.isZero() || abs.decimalPlaces() > scale) continue;
    const list = byEntity.get(line.legalEntityId);
    if (list) list.push(line);
    else byEntity.set(line.legalEntityId, [line]);
  }
  for (const [legalEntityId, entityLines] of byEntity) {
    const tuples = entityLines.map((l) =>
      sql`(${l.id}::uuid, ${l.bankAccount}::text, ${bankVoucherType(l.amount)}::text, ${canonical(new Decimal(l.amount).abs())}::numeric, ${l.date}::date)`,
    );
    const { rows } = await sql<{ line_id: string }>`
      SELECT DISTINCT t.line_id::text AS line_id
      FROM (VALUES ${sql.join(tuples)}) AS t(line_id, bank_account, voucher_type, amount, value_date)
      WHERE EXISTS (
        SELECT 1
        FROM ludy_finance.cash_voucher v
        JOIN ludy_finance.journal_entry e
          ON e.org_id = v.org_id
         AND e.source_id = v.id
         AND e.source_type = ${VOUCHER_SOURCE}
         AND e.reverses_entry_id IS NULL
         AND ${latestRevision('e')}
        WHERE v.org_id = ${ctx.orgId}
          AND v.legal_entity_id = ${legalEntityId}
          AND v.voucher_type = t.voucher_type
          AND v.cash_account = t.bank_account
          AND v.amount = t.amount
          AND v.bank_line_id IS NULL
          AND v.counter_bank_line_id IS NULL
          AND v.voucher_date BETWEEN (t.value_date - ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
                                 AND (t.value_date + ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.bank_line_voucher_link bl
            WHERE bl.org_id = v.org_id AND bl.voucher_id = v.id AND bl.unlinked_at IS NULL
          )
      )`.execute(ctx.trx);
    for (const r of rows) matched.add(r.line_id);
  }
  return matched;
}

// Non-blocking warning attached to finance.voucher.prepare when a bank-line voucher proposal overlaps with an
// already-posted unlinked bank voucher (same account, direction, amount, +-7 days) (#8168).
export async function duplicateBankVoucherCheck(
  ctx: QueryContext,
  input: { legalEntityId: string; type: VoucherType; cashAccount: string; date: string; amount: string },
): Promise<Check | null> {
  if (input.type !== 'bank_credit' && input.type !== 'bank_debit') return null;
  const { rows } = await sql<{ voucher_type: string; number: number; voucher_date: string }>`
    SELECT v.voucher_type, v.number, pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry e
      ON e.org_id = v.org_id
     AND e.source_id = v.id
     AND e.source_type = ${VOUCHER_SOURCE}
     AND e.reverses_entry_id IS NULL
     AND ${latestRevision('e')}
    WHERE v.org_id = ${ctx.orgId}
      AND v.legal_entity_id = ${input.legalEntityId}
      AND v.voucher_type = ${input.type}
      AND v.cash_account = ${input.cashAccount}
      AND v.amount = ${input.amount}::numeric
      AND v.bank_line_id IS NULL
      AND v.counter_bank_line_id IS NULL
      AND v.voucher_date BETWEEN (${input.date}::date - ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
                             AND (${input.date}::date + ${BANK_VOUCHER_LINK_WINDOW_DAYS}::int)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.bank_line_voucher_link bl
        WHERE bl.org_id = v.org_id AND bl.voucher_id = v.id AND bl.unlinked_at IS NULL
      )
    ORDER BY pg_catalog.abs(v.voucher_date - ${input.date}::date), v.voucher_date, v.number
    LIMIT 5`.execute(ctx.trx);

  if (rows.length === 0) return null;
  const codes = rows.map((r) => `${voucherCode(r.voucher_type as VoucherType, r.number)} (${r.voucher_date})`).join(', ');
  return {
    id: 'duplicate_bank_voucher',
    status: 'warn',
    code: 'DUPLICATE_BANK_VOUCHER',
    message: `Đã có chứng từ ngân hàng chưa gắn sao kê cùng tài khoản, số tiền và ngày gần kề: ${codes}. Hãy kiểm tra trước khi lập chứng từ mới hoặc liên kết trực tiếp với chứng từ đã ghi sổ.`,
    params: {
      codes,
      count: String(rows.length),
    },
  };
}

export const bankLinkableVouchers = defineQuery({
  name: 'finance.bank.linkable_vouchers',
  input: z.object({ bankLineId: zId }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankLinkableVouchers> => {
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const state = (await bankLineStates(ctx, [line.id])).get(line.id);
    if ((state?.status ?? 'open') !== 'open') {
      return { bankLineId: line.id, vouchers: [] };
    }
    return {
      bankLineId: line.id,
      vouchers: await findLinkableVouchersForLine(ctx, line),
    };
  },
});

export const bankLinkVoucher = defineCommand({
  name: 'finance.bank.link_voucher',
  input: zBankLinkVoucherInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankLinkVoucherResult> => {
    await lockBankLine(ctx, input.bankLineId);
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line || (input.legalEntityId !== undefined && line.legalEntityId !== input.legalEntityId)) {
      throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    }
    const legalEntityId = await resolveLegalEntity(ctx, line.legalEntityId);
    const state = (await bankLineStates(ctx, [line.id])).get(line.id);
    if (state?.status === 'matched') {
      throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê này đã có chứng từ ${state.code}`, { voucherId: state.voucherId, code: state.code });
    }
    if (state?.status === 'proposed') {
      throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê này đang có chứng từ chờ duyệt', { proposalId: state.proposalId });
    }

    const voucher = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .select(['v.id', 'v.legal_entity_id', 'v.voucher_type', 'v.number', 'v.voucher_date', 'v.cash_account', 'v.amount', 'v.bank_line_id', 'v.counter_bank_line_id'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.id', '=', input.voucherId)
      .executeTakeFirst();

    if (!voucher || voucher.legal_entity_id !== legalEntityId) {
      throw new DomainError('VOUCHER_NOT_FOUND', 422, 'Không tìm thấy chứng từ trong cùng đơn vị; hãy tải lại trang');
    }
    if (voucher.voucher_type !== 'bank_credit' && voucher.voucher_type !== 'bank_debit') {
      throw new DomainError('BANK_LINE_MISMATCH', 422, 'Chỉ liên kết được giấy báo Có hoặc giấy báo Nợ với dòng sao kê', { problems: ['TYPE'] });
    }
    if (voucher.bank_line_id !== null || voucher.counter_bank_line_id !== null) {
      throw new DomainError('VOUCHER_ALREADY_ATTACHED', 409, 'Chứng từ này đã gắn với một dòng sao kê khác');
    }

    const problems: string[] = [];
    if (voucher.voucher_type !== bankVoucherType(line.amount)) problems.push('TYPE');
    if (voucher.cash_account !== line.bankAccount) problems.push('ACCOUNT');
    if (!new Decimal(voucher.amount).equals(new Decimal(line.amount).abs())) problems.push('AMOUNT');
    if (Math.abs(daysBetweenIsoDates(line.date, voucher.voucher_date)) > BANK_VOUCHER_LINK_WINDOW_DAYS) problems.push('DATE');
    if (problems.length > 0) {
      throw new DomainError(
        'BANK_LINE_MISMATCH',
        422,
        `Chứng từ phải cùng tài khoản ngân hàng, cùng chiều tiền, đúng số tiền và trong vòng ${BANK_VOUCHER_LINK_WINDOW_DAYS} ngày so với dòng sao kê`,
        { problems },
      );
    }

    const entry = await ctx.trx
      .selectFrom('ludy_finance.journal_entry as e')
      .leftJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'e.org_id').onRef('r.reverses_entry_id', '=', 'e.id'))
      .select(['e.id', 'r.id as reversal_id'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.source_type', '=', VOUCHER_SOURCE)
      .where('e.source_id', '=', voucher.id)
      .where('e.reverses_entry_id', 'is', null)
      .where(latestRevision('e'))
      .executeTakeFirst();

    if (!entry || entry.reversal_id !== null) {
      throw new DomainError('VOUCHER_REVERSED', 422, 'Chứng từ chưa ghi sổ hoặc đã bị ghi đảo nên không thể liên kết');
    }

    const existingVoucherLink = await ctx.trx
      .selectFrom('ludy_finance.bank_line_voucher_link')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('voucher_id', '=', voucher.id)
      .where('unlinked_at', 'is', null)
      .executeTakeFirst();
    if (existingVoucherLink) {
      throw new DomainError('VOUCHER_ALREADY_LINKED', 409, 'Chứng từ này đã được liên kết với một dòng sao kê khác');
    }

    // If an active link on this line points to a voucher whose entry has since been reversed, close that stale link
    // under the line lock so the partial unique index lets the reopened line link to a replacement voucher.
    const staleLinks = await ctx.trx
      .selectFrom('ludy_finance.bank_line_voucher_link as bl')
      .select('bl.id')
      .where('bl.org_id', '=', ctx.orgId)
      .where('bl.bank_line_id', '=', line.id)
      .where('bl.unlinked_at', 'is', null)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('ludy_finance.journal_entry as e')
              .select('e.id')
              .whereRef('e.org_id', '=', 'bl.org_id')
              .whereRef('e.source_id', '=', 'bl.voucher_id')
              .where('e.source_type', '=', VOUCHER_SOURCE)
              .where('e.reverses_entry_id', 'is', null)
              .where(latestRevision('e'))
              .where(({ not, exists, selectFrom }) =>
                not(
                  exists(
                    selectFrom('ludy_finance.journal_entry as r')
                      .select('r.id')
                      .whereRef('r.org_id', '=', 'e.org_id')
                      .whereRef('r.reverses_entry_id', '=', 'e.id'),
                  ),
                ),
              ),
          ),
        ),
      )
      .execute();
    if (staleLinks.length > 0) {
      await ctx.trx
        .updateTable('ludy_finance.bank_line_voucher_link')
        .set({
          unlinked_at: sql<Date>`pg_catalog.now()`,
          unlinked_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', staleLinks.map((r) => r.id))
        .where('unlinked_at', 'is', null)
        .execute();
    }

    const inserted = await ctx.trx
      .insertInto('ludy_finance.bank_line_voucher_link')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        bank_line_id: line.id,
        voucher_id: voucher.id,
        linked_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
        unlinked_by: null,
        unlinked_at: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((error: { code?: string; constraint?: string; message?: string }) => {
        if (error?.code === '23505') {
          if (error.constraint === 'bank_line_voucher_link_active_voucher_uq') {
            throw new DomainError('VOUCHER_ALREADY_LINKED', 409, 'Chứng từ này vừa được liên kết với dòng sao kê khác');
          }
          throw new DomainError('BANK_LINE_MATCHED', 409, 'Dòng sao kê này vừa được đối chiếu bởi chứng từ khác; hãy tải lại trang');
        }
        throw error;
      });

    const code = voucherCode(voucher.voucher_type as VoucherType, voucher.number);
    ctx.audit({
      link_id: inserted.id,
      bank_line_id: line.id,
      voucher_id: voucher.id,
      code,
    });
    await autoCloseDocumentRequestsForBankLines(ctx.trx, ctx.orgId, [line.id]);
    return { linkId: inserted.id, bankLineId: line.id, voucherId: voucher.id, code };
  },
});

export const bankUnlinkVoucher = defineCommand({
  name: 'finance.bank.unlink_voucher',
  input: zBankUnlinkVoucherInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankUnlinkVoucherResult> => {
    let lookup = ctx.trx
      .selectFrom('ludy_finance.bank_line_voucher_link')
      .select(['id', 'bank_line_id', 'voucher_id'])
      .where('org_id', '=', ctx.orgId)
      .where('unlinked_at', 'is', null);
    if (input.linkId) lookup = lookup.where('id', '=', input.linkId);
    if (input.bankLineId) lookup = lookup.where('bank_line_id', '=', input.bankLineId);
    const active = await lookup.executeTakeFirst();
    if (!active) {
      throw new DomainError('BANK_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết đang hiệu lực để gỡ');
    }

    await lockBankLine(ctx, active.bank_line_id);
    const updated = await ctx.trx
      .updateTable('ludy_finance.bank_line_voucher_link')
      .set({
        unlinked_at: sql<Date>`pg_catalog.now()`,
        unlinked_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', active.id)
      .where('unlinked_at', 'is', null)
      .returning(['id', 'bank_line_id', 'voucher_id'])
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError('BANK_LINK_NOT_FOUND', 404, 'Liên kết này vừa được gỡ trước đó');
    }

    ctx.audit({
      link_id: updated.id,
      bank_line_id: updated.bank_line_id,
      voucher_id: updated.voucher_id,
    });
    return {
      linkId: updated.id,
      bankLineId: updated.bank_line_id,
      voucherId: updated.voucher_id,
    };
  },
});

export const bankVoucherLinkCommands = [bankLinkVoucher, bankUnlinkVoucher];
export const bankVoucherLinkQueries = [bankLinkableVouchers];
