// SPDX-License-Identifier: AGPL-3.0-only
// The period-end offset of the input VAT against the output VAT (#6766 step 2): Dr 3331 / Cr 133 for the smaller of the two balances at the last day of a VAT period, once the period's return is marked filed.
// Built by the server from the ledger as an ordinary general journal voucher (finance.journal_voucher.record) asked for with {vatOffset: {period}} instead of lines, so every posting gate applies unchanged (R3,
// four-eyes, fresh MFA, period lock, balanced journal) with no database migration, and nothing posts on its own: a person approves the proposal. The same pattern as the 4212 carry (carry-result.ts, #6765).
// The entry is keyed by `[vat-offset:<period>]` in its description:
// - vatOffsetVoucherRequest: refuses a period that has not ended, a return not marked filed, balances that leave nothing to offset, and a standing offset voucher or a pending proposal for that period.
// - refuseSecondVatOffset: one non-reversed offset voucher (or pending proposal) per org, legal entity and period at a time; allowed again after reversing the previous offset voucher, provided the reversal is dated on
//   or before the period's last day. A reversal dated after it (VAT_OFFSET_REVERSAL_LATE) is refused for good: the books at the period end would show the first offset and a new one together, a wrong dated report.
// - An offset is refused while an offset of a LATER period of the entity stands (VAT_OFFSET_LATER_EXISTS): balances are cumulative, so offsetting an earlier period after a later one would take 133 below zero. The
//   opposite order is safe. The advisory lock is per entity so that this check cannot race.
// - checkVatOffsetVoucher: at approval, recomputes the expected voucher from the ledger so a stale or hand-made voucher carrying the key is refused.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { JOURNAL_VOUCHER_KIND, zId, zVatPeriod, type JournalVoucherProposal, type JournalVoucherRequest, type VatOffsetCheck, type VatOffsetProposalRequest } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { JOURNAL_VOUCHER_SOURCE, journalVoucherTotal } from './domain/journal-voucher.ts';
import {
  VAT_OFFSET_IMPORT_PREFIX,
  VAT_OFFSET_INPUT_PREFIX,
  VAT_OFFSET_KEY_PREFIX,
  VAT_OFFSET_OUTPUT_PREFIX,
  isVatOffsetVoucher,
  parseVatOffsetKey,
  vatOffsetDescription,
  vatOffsetKey,
  vatOffsetPlan,
  type VatOffsetBalance,
  type VatOffsetExpected,
} from './domain/vat-offset.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export interface StandingVatOffsetEntry {
  entryId: string;
  entryDate: string;
}

// The balances of the input accounts (133 and everything under it) and the output accounts (3331 and everything under it, never 33312) of one legal entity through a date, as the trial balance reads them (every
// entry and reversal dated on or before it).
export async function vatOffsetBalances(ctx: Ctx, legalEntityId: string, through: string): Promise<VatOffsetBalance[]> {
  const vatAccount = sql<boolean>`(l.account_code LIKE ${`${VAT_OFFSET_INPUT_PREFIX}%`} OR (l.account_code LIKE ${`${VAT_OFFSET_OUTPUT_PREFIX}%`} AND l.account_code NOT LIKE ${`${VAT_OFFSET_IMPORT_PREFIX}%`}))`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .select('l.account_code')
    .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where(vatAccount)
    .where('j.entry_date', '<=', through)
    .groupBy('l.account_code')
    .execute();
  return rows.map((r) => ({ accountCode: r.account_code, debit: r.debit ?? '0', credit: r.credit ?? '0' }));
}

// The latest mark of the period's return by this legal entity when it is "filed" (a withdrawn mark counts as none), with the figure the return carries out ([43]).
async function filedReturn(ctx: Ctx, legalEntityId: string, period: string): Promise<{ carriedOut: string } | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.vat_return_filed')
    .select(['status', 'source', 'carried_out_amount'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('period', '=', period)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (row?.status !== 'filed' || (row.source !== 'entered' && row.source !== 'computed')) return null;
  return { carriedOut: money(row.carried_out_amount ?? '0').toFixed(0) };
}

// An offset entry of this period that was reversed by an entry dated after the period's last day: the reversal is a real entry of its own date, so the books at the period end still hold the offset, and a new one
// would sit beside it in every dated report until then.
async function lateReversalOfOffset(ctx: Ctx, legalEntityId: string, period: string, through: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .innerJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'e.org_id').onRef('r.reverses_entry_id', '=', 'e.id'))
    .select('r.entry_date')
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${vatOffsetKey(period)}) > 0`)
    .where('r.entry_date', '>', through)
    .orderBy('r.entry_date')
    .executeTakeFirst();
  return row ? String(row.entry_date).slice(0, 10) : null;
}

// Non-reversed offset entries of one entity dated after `through`, whatever their period: an offset of a later period that stands.
async function laterVatOffsetEntry(ctx: Ctx, legalEntityId: string, through: string): Promise<StandingVatOffsetEntry | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where('e.entry_date', '>', through)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${VAT_OFFSET_KEY_PREFIX}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .executeTakeFirst();
  return row ? { entryId: row.id, entryDate: String(row.entry_date).slice(0, 10) } : null;
}

// Non-reversed offset entries of one entity and period: original voucher entries carrying the key and touching both an output and an input VAT account.
export async function standingVatOffsetEntries(ctx: Ctx, legalEntityId: string, period: string): Promise<StandingVatOffsetEntry[]> {
  const touches = (alias: string, accounts: RawBuilder<boolean>) =>
    sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line ${sql.raw(alias)} WHERE ${sql.ref(`${alias}.org_id`)} = e.org_id AND ${sql.ref(`${alias}.entry_id`)} = e.id AND ${accounts})`;
  const outputSide = sql<boolean>`(b.account_code LIKE ${`${VAT_OFFSET_OUTPUT_PREFIX}%`} AND b.account_code NOT LIKE ${`${VAT_OFFSET_IMPORT_PREFIX}%`})`;
  const inputSide = sql<boolean>`a.account_code LIKE ${`${VAT_OFFSET_INPUT_PREFIX}%`}`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${vatOffsetKey(period)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .where(touches('a', inputSide))
    .where(touches('b', outputSide))
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10) }));
}

export async function pendingVatOffsetProposal(ctx: Ctx, legalEntityId: string, period: string, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'legalEntityId' = ${legalEntityId}`)
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${vatOffsetKey(period)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

// One lock per entity, not per period: the check against a later period's offset reads every offset of the entity.
async function lockVatOffset(ctx: Ctx, legalEntityId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`vat_offset:${ctx.orgId}:${legalEntityId}`}, 0))`.execute(ctx.trx);
}

async function assertNoStandingVatOffset(ctx: Ctx, legalEntityId: string, period: string): Promise<void> {
  const standing = (await standingVatOffsetEntries(ctx, legalEntityId, period))[0];
  if (standing) {
    throw new DomainError(
      'VAT_OFFSET_EXISTS',
      409,
      `Đã có bút toán bù trừ thuế GTGT kỳ ${period} chưa đảo; hãy đảo bút toán đó trước khi lập lại`,
      { entryId: standing.entryId },
    );
  }
}

export async function refuseSecondVatOffset(ctx: Ctx, legalEntityId: string, description: string, ownProposalId?: string): Promise<void> {
  const period = parseVatOffsetKey(description);
  if (period === null) return;
  await lockVatOffset(ctx, legalEntityId);
  await assertNoStandingVatOffset(ctx, legalEntityId, period);
  if (await pendingVatOffsetProposal(ctx, legalEntityId, period, ownProposalId)) {
    throw new DomainError(
      'VAT_OFFSET_PENDING',
      409,
      `Đã có đề xuất bù trừ thuế GTGT kỳ ${period} đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó trước`,
    );
  }
}

async function vatOffsetExpected(ctx: Ctx, legalEntityId: string, period: string): Promise<VatOffsetExpected> {
  const bounds = vatPeriod(period);
  const today = await databaseToday(ctx.trx);
  if (bounds.to >= today) {
    throw new DomainError('VAT_OFFSET_PERIOD_OPEN', 422, `Kỳ ${period} chưa kết thúc nên chưa bù trừ thuế GTGT được`);
  }
  const lateReversal = await lateReversalOfOffset(ctx, legalEntityId, period, bounds.to);
  if (lateReversal) {
    throw new DomainError(
      'VAT_OFFSET_REVERSAL_LATE',
      409,
      `Bút toán bù trừ thuế GTGT kỳ ${period} đã bị đảo bằng bút toán ngày ${lateReversal}, sau ngày cuối kỳ ${bounds.to}, nên sổ cuối kỳ vẫn còn bút toán đó và không lập lại bằng đề xuất này được; hãy lập phiếu kế toán tay (một bút toán đảo không đảo lại được), và lần sau hãy ghi ngày đảo không muộn hơn ${bounds.to}`,
      { entryDate: lateReversal, periodEnd: bounds.to },
    );
  }
  const later = await laterVatOffsetEntry(ctx, legalEntityId, bounds.to);
  if (later) {
    throw new DomainError(
      'VAT_OFFSET_LATER_EXISTS',
      409,
      `Đã có bút toán bù trừ thuế GTGT của kỳ sau, ngày ${later.entryDate}, chưa đảo; hãy đảo bút toán đó trước khi bù trừ kỳ ${period}`,
      { entryId: later.entryId },
    );
  }
  if (!(await filedReturn(ctx, legalEntityId, period))) {
    throw new DomainError('VAT_OFFSET_NOT_FILED', 409, `Tờ khai thuế GTGT kỳ ${period} chưa đánh dấu đã nộp; hãy đánh dấu đã nộp rồi mới bù trừ`);
  }
  const { lines } = vatOffsetPlan(await vatOffsetBalances(ctx, legalEntityId, bounds.to));
  if (lines.length === 0) {
    throw new DomainError('VAT_OFFSET_ZERO', 422, `Tại cuối kỳ ${period}, tài khoản 133 hoặc 3331 không có số dư để bù trừ`);
  }
  return { period, date: bounds.to, lines, total: journalVoucherTotal(lines) };
}

export async function vatOffsetVoucherRequest(ctx: QueryContext, request: VatOffsetProposalRequest): Promise<JournalVoucherRequest> {
  const legalEntityId = await resolveLegalEntity(ctx, request.vatOffset.legalEntityId);
  const period = request.vatOffset.period;
  await refuseSecondVatOffset(ctx, legalEntityId, vatOffsetDescription(period));
  const expected = await vatOffsetExpected(ctx, legalEntityId, period);
  return {
    date: expected.date,
    description: vatOffsetDescription(period),
    legalEntityId,
    lines: expected.lines.map((l) => ({ account: l.account, partyId: null, debit: l.debit, credit: l.credit })),
  };
}

// Run inside the approving transaction (kernel.proposal.approve), after the books' share lock and the entity's offset lock, so the balances are read as the approval commits them. Under READ COMMITTED an entry
// committed inside the period by another session between this read and the commit is not seen (the same gap as the 4212 carry); the period is filed, so it is unlikely, and closing it would mean a lock on every
// posting to 133 and 3331 or a stronger isolation level, which is shared core and not changed here (#6838 item 5).
export async function checkVatOffsetVoucher(ctx: QueryContext, payload: JournalVoucherProposal): Promise<void> {
  const period = parseVatOffsetKey(payload.description);
  if (period === null) return;
  const stale = () => new DomainError('VAT_OFFSET_STALE', 409, `Số dư 133 và 3331 cuối kỳ ${period} đã thay đổi từ khi lập đề xuất; hãy từ chối đề xuất này và lập lại`);
  if (!payload.legalEntityId) throw stale();
  await lockVatOffset(ctx, payload.legalEntityId);
  await assertNoStandingVatOffset(ctx, payload.legalEntityId, period);
  const expected = await vatOffsetExpected(ctx, payload.legalEntityId, period);
  if (!isVatOffsetVoucher(payload, expected)) throw stale();
}

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The tag is reserved: only the offset proposal above writes it. A hand-made voucher that carries it is refused when it is asked for (and again at approval, by checkVatOffsetVoucher), so it cannot sit in the Inbox and
// block the real request with VAT_OFFSET_PENDING.
export const vatOffsetKeyReserved = () =>
  new DomainError('VAT_OFFSET_KEY_RESERVED', 422, 'Nhãn [vat-offset:kỳ] chỉ do đề xuất bù trừ thuế GTGT tạo ra; hãy dùng đề xuất đó thay vì tự gõ nhãn');

// What the offset leaves on 133 beside what the filed return carries out ([43]): the two should be the same figure, and a difference is a warning for the accountant, not an error (the amount rule is not changed by it).
// Read only, answered with the balances through the period's last day; 133 after the offset is what 133 holds once the offset is made, or what it holds now when it is already made.
export async function vatOffsetCheck(ctx: QueryContext, legalEntityId: string, period: string): Promise<VatOffsetCheck> {
  const bounds = vatPeriod(period);
  const filed = await filedReturn(ctx, legalEntityId, period);
  const plan = vatOffsetPlan(await vatOffsetBalances(ctx, legalEntityId, bounds.to));
  const carriedOut = filed?.carriedOut ?? null;
  return { period, filed: filed !== null, offset: plan.amount, inputAfter: plan.inputAfter, carriedOut, differs: carriedOut !== null && money(plan.inputAfter).toFixed(0) !== carriedOut };
}

export const vatOffsetCheckQuery = defineQuery({
  name: 'finance.vat.offset_check',
  input: z.object({ period: zVatPeriod, legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<VatOffsetCheck> => vatOffsetCheck(ctx, await resolveLegalEntity(ctx, input.legalEntityId), input.period),
});
