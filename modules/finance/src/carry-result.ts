// SPDX-License-Identifier: AGPL-3.0-only
// Carry-forward of last year's retained earnings from 4212 to 4211 at the start of the new fiscal year (#6765).
// Built by the server from the ledger as an ordinary general journal voucher (finance.journal_voucher.record) asked for with {carryResult: {year}} instead of lines, so every posting gate applies unchanged (R3, four-eyes, fresh MFA, period lock, books regime, balanced journal) with no database migration.
// The entry is keyed by `[carry-4212:<year>]` in its description (same pattern as cit-proposal.ts and marketplace-fee-accrual-guard.ts):
// - carryResultVoucherRequest: refuses households, years not ended, years not closed, zero 4212 balance at year-end, and a duplicate carry voucher or pending proposal for that year.
// - refuseSecondCarryResult: one non-reversed carry voucher (or pending proposal) per org, legal entity and year at a time; allowed again after reversing the previous carry voucher.
// - checkCarryResultVoucher: at approval, recomputes the expected voucher from the ledger so a stale or hand-made voucher carrying the key is refused.
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_KIND,
  fiscalYearBounds,
  type CarryResultProposalRequest,
  type JournalVoucherProposal,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { JOURNAL_VOUCHER_SOURCE, journalVoucherTotal } from './domain/journal-voucher.ts';
import {
  PRIOR_RETAINED_EARNINGS_ACCOUNT,
  RETAINED_EARNINGS_ACCOUNT,
  carryResultDescription,
  carryResultKey,
  carryResultLines,
  isCarryResultVoucher,
  parseCarryResultKey,
  type CarryResultExpected,
} from './domain/year-closing.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { isClosed, yearEnd } from './year-closed.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export interface StandingCarryResultEntry {
  entryId: string;
  entryDate: string;
}

// The 4212 balance of one legal entity through the fiscal year's last day, every entry and reversal included.
export async function retainedEarningsBalance(ctx: Ctx, legalEntityId: string, yearEndDate: string): Promise<{ debit: string; credit: string }> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.account_code', '=', RETAINED_EARNINGS_ACCOUNT)
    .where('j.entry_date', '<=', yearEndDate)
    .executeTakeFirst();
  return { debit: row?.debit ?? '0', credit: row?.credit ?? '0' };
}

// Non-reversed carry-forward entries for one entity and closed fiscal year: original voucher entries carrying the key and touching both 4212 and 4211.
export async function standingCarryResultEntries(ctx: Ctx, legalEntityId: string, year: number): Promise<StandingCarryResultEntry[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', JOURNAL_VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${carryResultKey(year)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line a WHERE a.org_id = e.org_id AND a.entry_id = e.id AND a.account_code = ${RETAINED_EARNINGS_ACCOUNT})`)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line b WHERE b.org_id = e.org_id AND b.entry_id = e.id AND b.account_code = ${PRIOR_RETAINED_EARNINGS_ACCOUNT})`)
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10) }));
}

export async function isResultCarried(ctx: Ctx, year: number, legalEntityId: string): Promise<boolean> {
  return (await standingCarryResultEntries(ctx, legalEntityId, year)).length > 0;
}

export async function pendingCarryResultProposal(ctx: Ctx, legalEntityId: string, year: number, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'legalEntityId' = ${legalEntityId}`)
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${carryResultKey(year)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

export async function lockCarryResultTaxProfile(ctx: Ctx, description: string): Promise<void> {
  if (parseCarryResultKey(description) === null) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_kernel.tax_profile:${ctx.orgId}`}))`.execute(ctx.trx);
}

async function lockCarryResult(ctx: Ctx, legalEntityId: string, year: number): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`carry_result:${ctx.orgId}:${legalEntityId}:${year}`}, 0))`.execute(ctx.trx);
}

async function assertNoStandingCarryResult(ctx: Ctx, legalEntityId: string, year: number): Promise<void> {
  const standing = (await standingCarryResultEntries(ctx, legalEntityId, year))[0];
  if (standing) {
    throw new DomainError(
      'CARRY_RESULT_EXISTS',
      409,
      `Đã có bút toán chuyển số dư 4212 năm ${year} sang 4211 chưa đảo; hãy đảo bút toán đó trước khi lập lại`,
      { entryId: standing.entryId },
    );
  }
}

export async function refuseSecondCarryResult(ctx: Ctx, legalEntityId: string, description: string, ownProposalId?: string): Promise<void> {
  const year = parseCarryResultKey(description);
  if (year === null) return;
  await lockCarryResult(ctx, legalEntityId, year);
  await assertNoStandingCarryResult(ctx, legalEntityId, year);
  if (await pendingCarryResultProposal(ctx, legalEntityId, year, ownProposalId)) {
    throw new DomainError(
      'CARRY_RESULT_PENDING',
      409,
      `Đã có đề xuất chuyển số dư 4212 năm ${year} sang 4211 đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó trước`,
    );
  }
}

async function carryResultExpected(ctx: QueryContext, legalEntityId: string, year: number): Promise<CarryResultExpected> {
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (entity?.kind === 'household') {
    throw new DomainError('CARRY_RESULT_NOT_FOR_HOUSEHOLD', 422, 'Hộ kinh doanh không có bút toán kết chuyển 4212 sang 4211');
  }
  const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  const yearEndDate = yearEnd(year, fyEndMonth);
  const today = await databaseToday(ctx.trx);
  if (yearEndDate >= today) {
    throw new DomainError('CARRY_RESULT_YEAR_NOT_ENDED', 422, `Năm ${year} chưa kết thúc nên chưa chuyển số dư 4212 sang 4211 được`);
  }
  if (!(await isClosed(ctx, year, legalEntityId, fyEndMonth))) {
    throw new DomainError('CARRY_RESULT_YEAR_NOT_CLOSED', 409, `Năm ${year} chưa kết chuyển cuối năm về 4212; hãy lập bút toán kết chuyển cuối năm trước`);
  }
  const balance = await retainedEarningsBalance(ctx, legalEntityId, yearEndDate);
  const lines = carryResultLines(balance);
  if (lines.length === 0) {
    throw new DomainError('CARRY_RESULT_ZERO', 422, `Tài khoản 4212 tại cuối năm ${year} có số dư bằng 0 nên không cần chuyển sang 4211`);
  }
  const carryDate = fiscalYearBounds(year + 1, fyEndMonth).from;
  return { year, date: carryDate, lines, total: journalVoucherTotal(lines) };
}

export async function carryResultVoucherRequest(ctx: QueryContext, request: CarryResultProposalRequest): Promise<JournalVoucherRequest> {
  const legalEntityId = await resolveLegalEntity(ctx, request.carryResult.legalEntityId);
  const year = request.carryResult.year;
  await refuseSecondCarryResult(ctx, legalEntityId, carryResultDescription(year));
  const expected = await carryResultExpected(ctx, legalEntityId, year);
  return {
    date: expected.date,
    description: carryResultDescription(year),
    legalEntityId,
    lines: expected.lines.map((l) => ({ account: l.account, partyId: null, debit: l.debit, credit: l.credit })),
  };
}

export async function checkCarryResultVoucher(ctx: QueryContext, payload: JournalVoucherProposal): Promise<void> {
  const year = parseCarryResultKey(payload.description);
  if (year === null) return;
  const stale = () =>
    new DomainError('CARRY_RESULT_STALE', 409, `Số dư 4212 cuối năm ${year} đã thay đổi từ khi lập đề xuất; hãy từ chối đề xuất này và lập lại`);
  if (!payload.legalEntityId) throw stale();
  await lockCarryResult(ctx, payload.legalEntityId, year);
  await assertNoStandingCarryResult(ctx, payload.legalEntityId, year);
  await lockCarryResultTaxProfile(ctx, payload.description);
  const expected = await carryResultExpected(ctx, payload.legalEntityId, year);
  if (!isCarryResultVoucher(payload, expected)) throw stale();
}
