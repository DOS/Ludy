// SPDX-License-Identifier: AGPL-3.0-only
// The year-end CIT entry (#6710, slice 2): the voucher a person approves to book the year's estimated corporate income tax, built by the server from the books, never from the requester. It is an ordinary general
// journal voucher (finance.journal_voucher.record), asked for with {cit: {year}} instead of lines, so every gate of a posting applies unchanged (R3, four-eyes, fresh MFA, the database's effect check) and nothing in the
// database changes. The key of the entry is a tag in its description (domain/cit-proposal.ts), as the month-end fee accrual's is; the voucher's preparer and its approval both ask this module:
// - citVoucherRequest builds the voucher when it is asked for: the entity's fiscal year must be the calendar year (CIT_FISCAL_YEAR otherwise: the worksheet reads calendar years), the year must have ended, must not be closed to 911 (a CIT entry dated after the closing would never reach 911), and must have something to book,
//   the year's estimate (finance.cit.estimate, fourth quarter) less the credits already on 3334 in the year (entries that still stand); a household pays no CIT. A locked period is refused by the voucher's own guard.
// - refuseSecondCitEntry: one entry for an entity and year at a time: one that still stands (not reversed) refuses a second (CIT_ENTRY_STANDS), one waiting for approval refuses another request (CIT_PROPOSAL_PENDING).
// - checkCitVoucher: at approval, a voucher with the key must be exactly what the books say now (CIT_STALE otherwise): the amount is worked out again, so a stale or a hand-made one is refused.
// A description with no key is none of this module's business. Facts only, no model: Ly explains the estimate (finance.cit.estimate), it does not decide this amount.
import { sql } from 'kysely';
import { JOURNAL_VOUCHER_KIND, type CitProposalRequest, type JournalVoucherProposal, type JournalVoucherRequest } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { booksOn } from './books.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { CIT_PAYABLE_ACCOUNT, citDescription, citExpenseAccount, citKey, citVoucherLines, isCitVoucher, parseCitKey, type CitExpected } from './domain/cit-proposal.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { isClosed } from './year-closed.ts';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

export const citFiscalYear = () =>
  new DomainError('CIT_FISCAL_YEAR', 422, 'Pháp nhân này kết thúc năm tài chính không vào 31/12; bảng ước tính thuế TNDN đọc theo năm dương lịch nên chưa đề xuất được bút toán chi phí thuế của cả năm');
export const citYearNotEnded = (year: number) => new DomainError('CIT_YEAR_NOT_ENDED', 422, `Năm ${year} chưa kết thúc nên chưa lập được bút toán chi phí thuế TNDN của cả năm`);
export const citYearClosed = (year: number) =>
  new DomainError('CIT_YEAR_CLOSED', 409, `Năm ${year} đã kết chuyển về 911 nên bút toán thuế TNDN lập sau sẽ không được kết chuyển; hãy đảo bút toán kết chuyển, lập bút toán thuế TNDN rồi kết chuyển lại`);
export const citNothingToBook = (year: number) => new DomainError('CIT_NOTHING_TO_BOOK', 422, `Năm ${year} không có khoản thuế TNDN nào cần ghi thêm: số ước tính không vượt quá số đã ghi có trên 3334`);

// The worksheet reads calendar years and the entry is dated 31 December: for a fiscal year that ends in another month neither the estimate nor the date nor the closing check would be the entity's year, so it is refused.
async function refuseNonCalendarYear(ctx: Ctx, legalEntityId: string): Promise<void> {
  if ((await readFiscalYearEndMonth(ctx, legalEntityId)) !== 12) throw citFiscalYear();
}

// The entry the books ask for in an entity and year, now: the date, the account and the amount. Refuses a year that has not ended, a year closed to 911 and a year with nothing to book.
async function citExpected(ctx: QueryContext, legalEntityId: string, year: number): Promise<CitExpected> {
  const date = `${year}-12-31`;
  await refuseNonCalendarYear(ctx, legalEntityId);
  if (date >= (await databaseToday(ctx.trx))) throw citYearNotEnded(year);
  if (await isClosed(ctx, year, legalEntityId)) throw citYearClosed(year);
  // The estimate of the whole year: the fourth quarter has ended, so it runs to 31 December. It refuses a household and a year before the rate table.
  const estimate = await financeCitEstimate(ctx, { quarter: `${year}-Q4`, legalEntityId });
  // What the estimate leaves to book: its toBook, the estimate less the credits on 3334 of entries that still stand (an entry a reversal undid is not an accrual).
  const amount = estimate.toBook;
  if (amount === '0') throw citNothingToBook(year);
  const books = await booksOn(ctx, legalEntityId, date);
  return { year, date, account: citExpenseAccount(books.regime), amount };
}

// The voucher a person asked for with {cit: {year}}: built from the books, dated 31 December. The voucher's own checks (the chart, a locked period, the books' regime) run on it after, as for any voucher.
export async function citVoucherRequest(ctx: QueryContext, request: CitProposalRequest): Promise<JournalVoucherRequest> {
  const legalEntityId = await resolveLegalEntity(ctx, request.cit.legalEntityId);
  const year = request.cit.year;
  await refuseNonCalendarYear(ctx, legalEntityId);
  // The second entry is refused before the amount is read: after one is posted the amount would read as nothing to book, which says less.
  await refuseSecondCitEntry(ctx, legalEntityId, citDescription(year));
  const expected = await citExpected(ctx, legalEntityId, year);
  return {
    date: expected.date,
    description: citDescription(year),
    legalEntityId,
    lines: citVoucherLines(expected.account, expected.amount).map((l) => ({ account: l.account, partyId: null, debit: l.debit, credit: l.credit })),
  };
}

export interface StandingCitEntry {
  entryId: string;
  entryDate: string;
}

// The entries of an entity that carry the key of a year and still stand: an original (not a reversal) with no reversal, on the voucher source. A tag typed on any other voucher is not a CIT entry: it must debit a
// CIT expense account (821) and credit 3334.
export async function standingCitEntries(ctx: Ctx, legalEntityId: string, year: number): Promise<StandingCitEntry[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', 'finance.journal_voucher')
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${citKey(year)}) > 0`)
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line d WHERE d.org_id = e.org_id AND d.entry_id = e.id AND d.account_code LIKE '821%' AND d.debit > 0)`)
    .where(sql<boolean>`EXISTS (SELECT 1 FROM ludy_finance.journal_line c WHERE c.org_id = e.org_id AND c.entry_id = e.id AND c.account_code LIKE ${`${CIT_PAYABLE_ACCOUNT}%`} AND c.credit > 0)`)
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .execute();
  return rows.map((r) => ({ entryId: r.id, entryDate: String(r.entry_date).slice(0, 10) }));
}

// The id of a proposal for that year's entry waiting for approval (or approved and not yet run), other than `ownProposalId`.
export async function pendingCitProposal(ctx: Ctx, legalEntityId: string, year: number, ownProposalId?: string): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'legalEntityId' = ${legalEntityId}`)
    .where(sql<boolean>`pg_catalog.strpos(payload->>'description', ${citKey(year)}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  return (await query.executeTakeFirst())?.id ?? null;
}

// The rule, asked when a general journal voucher is requested and again when it is approved (`ownProposalId`: the proposal being approved, which is not "another"). The entity and year's lock serializes two requests at once.
export async function refuseSecondCitEntry(ctx: Ctx, legalEntityId: string, description: string, ownProposalId?: string): Promise<void> {
  const year = parseCitKey(description);
  if (year === null) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`cit_entry:${ctx.orgId}:${legalEntityId}:${year}`}, 0))`.execute(ctx.trx);
  const standing = (await standingCitEntries(ctx, legalEntityId, year))[0];
  if (standing) {
    throw new DomainError('CIT_ENTRY_STANDS', 409, `Đã có bút toán chi phí thuế TNDN năm ${year} chưa đảo: hãy đảo bút toán đó trước khi lập bút toán mới`, { entryId: standing.entryId });
  }
  if (await pendingCitProposal(ctx, legalEntityId, year, ownProposalId)) {
    throw new DomainError('CIT_PROPOSAL_PENDING', 409, `Đã có đề xuất bút toán chi phí thuế TNDN năm ${year} đang chờ duyệt: hãy duyệt hoặc từ chối đề xuất đó`);
  }
}

// The approval's check, on the stored payload: a voucher with the key is exactly the entry the books ask for now, in its own legal entity. The amount is worked out again from the books, so a proposal made before a later
// posting changed the year's profit or its 3334 credits, and a voucher a person made by hand with the key, are refused rather than posted.
export async function checkCitVoucher(ctx: QueryContext, payload: JournalVoucherProposal): Promise<void> {
  const year = parseCitKey(payload.description);
  if (year === null) return;
  const stale = () => new DomainError('CIT_STALE', 409, `Số liệu thuế TNDN năm ${year} đã thay đổi từ khi lập đề xuất; hãy từ chối đề xuất này và lập lại`);
  if (!payload.legalEntityId) throw stale();
  const expected = await citExpected(ctx, payload.legalEntityId, year);
  if (!isCitVoucher(payload, expected)) throw stale();
}
