// Year-end closing (issue #889), kết chuyển: the revenue, income, cost and expense accounts (classes 5 to 8) are moved
// to 911 and the year's result to 4212, as one general journal voucher dated the year's last day. It is a posting, so
// it follows the rules of every posting (plan §4.7: R3, P10 four-eyes, P11 fresh MFA, P12 eligible approvers):
// - finance.closing.prepare: a user names the year through kernel.proposal.request; this reads the ledger and builds
//   the lines (domain/year-closing.ts). It writes nothing. The year must have ended and not be locked or closed.
// - finance.closing.record: runs only through kernel.proposal.approve. It builds the lines again from the ledger and
//   refuses a proposal they no longer match (a posting dated in the year since), then posts the voucher like any NVK
//   (journal-voucher.ts), with closing_year set.
// A closing is undone by reversing its entry (finance.journal.reverse) on the year's last day; the year can then be
// closed again.
import { z } from 'zod';
import {
  JOURNAL_VOUCHER_KIND,
  YEAR_CLOSING_COMMAND,
  isInternationalRegime,
  zYearClosingProposal,
  zYearClosingRequest,
  type AccountingRegime,
  type YearClosingProposal,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { stampBooks } from './books-stamp.ts';
import { JOURNAL_VOUCHER_SOURCE, journalVoucherTitle, journalVoucherTotal } from './domain/journal-voucher.ts';
import { closingDescription, closingLines, type AccountBalance, type ClosingLine } from './domain/year-closing.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { isClosed, yearEnd } from './year-closed.ts';
import { postJournalVoucher } from './journal-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision } from './source-entry.ts';
import { databaseToday, dateLabel, periodLockedThrough } from './period-lock.ts';

// Moved to year-closed.ts (the CIT entry asks it too, and year-closing.ts imports the voucher this entry goes through); kept importable from here.
export { isClosed };

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// Each result account's debits and credits through the fiscal year's last day, every entry and reversal included, so
// what an earlier closing moved is already netted out. Of one legal entity (#1280: each entity closes its own books).
async function resultBalances(
  ctx: QueryContext,
  yearEndDate: string,
  legalEntityId: string,
  regime: AccountingRegime,
): Promise<AccountBalance[]> {
  const prefixes = isInternationalRegime(regime) ? ['4', '5', '6', '7', '8'] : ['5', '6', '7', '8', '9'];
  const rows = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as j', (join) => join.onRef('j.org_id', '=', 'l.org_id').onRef('j.id', '=', 'l.entry_id'))
    .select('l.account_code')
    .select((eb) => [eb.fn.sum<string>('l.debit').as('debit'), eb.fn.sum<string>('l.credit').as('credit')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('j.entry_date', '<=', yearEndDate)
    .where((eb) => eb.or(prefixes.map((c) => prefixConditionSql(sql.ref('l.account_code'), c))))
    .groupBy('l.account_code')
    .execute();
  return rows.map((r) => ({ accountCode: r.account_code, debit: r.debit ?? '0', credit: r.credit ?? '0' }));
}

// Whether a closing that is in force no longer covers the books (#6761): result accounts or P&L summary have a balance at the year's last day, which is what an entry dated in the year and posted after the closing leaves.
// The same ledger read and the same rule as the closing itself (closingLines is empty exactly when every such balance is zero), so a closing made again from this ledger is never empty here. Call it only for a
// year that isClosed says is closed; for a year with no closing the answer is a plain "not closed" and this says nothing. A late entry is legitimate and is not refused: this only tells the person.
export async function closingIsStale(ctx: QueryContext, year: number, legalEntityId: string, fiscalYearEndMonth: number): Promise<boolean> {
  const endDate = yearEnd(year, fiscalYearEndMonth);
  const regime = regimeOf(await booksOn(ctx, legalEntityId, endDate));
  return closingLines(await resultBalances(ctx, endDate, legalEntityId, regime), regime).length > 0;
}

// The closing of the fiscal year as a proposal payload, from the ledger as it reads now. Refuses a year with nothing to
// close, and lines a voucher cannot hold (more than its line limit, or a fraction of a dong). Unlike a voucher entered
// by hand, an inactive sub-account is not refused: its balance must be closed too.
async function buildClosing(ctx: QueryContext, year: number, yearEndDate: string, legalEntityId: string): Promise<YearClosingProposal> {
  const regime = regimeOf(await booksOn(ctx, legalEntityId, yearEndDate));
  const lines = closingLines(await resultBalances(ctx, yearEndDate, legalEntityId, regime), regime);
  if (lines.length === 0) throw new DomainError('CLOSING_EMPTY', 422, `Năm ${year} không có số dư doanh thu, chi phí để kết chuyển`);
  const built = {
    date: yearEndDate,
    description: closingDescription(year),
    lines: lines.map((l) => ({ account: l.account, party: null, debit: l.debit, credit: l.credit })),
    total: journalVoucherTotal(lines),
    closingYear: year,
    legalEntityId,
  };
  const parsed = zYearClosingProposal.safeParse(built);
  if (!parsed.success) {
    throw new DomainError('CLOSING_UNSUPPORTED', 422, `Không lập được bút toán kết chuyển năm ${year}: quá nhiều tài khoản hoặc có số tiền lẻ dưới 1 đồng; hãy kết chuyển bằng phiếu kế toán`, {
      fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
    });
  }
  return parsed.data;
}

// The fiscal year has ended by the database clock, is not locked and has no closing in force, in the legal entity.
async function assertClosable(ctx: QueryContext, year: number, legalEntityId: string, fiscalYearEndMonth: number): Promise<string> {
  const yearEndDate = yearEnd(year, fiscalYearEndMonth);
  const today = await databaseToday(ctx.trx);
  if (yearEndDate >= today) throw new DomainError('YEAR_NOT_ENDED', 422, `Năm ${year} chưa kết thúc nên chưa kết chuyển được`);
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && yearEndDate <= lockedThrough) {
    throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(yearEndDate)}`, {
      lockedThrough,
      entryDate: yearEndDate,
    });
  }
  if (await isClosed(ctx, year, legalEntityId, fiscalYearEndMonth)) {
    throw new DomainError('YEAR_CLOSED', 409, `Năm ${year} đã kết chuyển; muốn làm lại thì đảo bút toán kết chuyển với ngày ${dateLabel(yearEndDate)} trước`);
  }
  // An unreversed closing entry for the same closing_year dated after yearEndDate already closed balances through that
  // later date (for example before fiscal_year_end_month was lowered); reverse it before closing the earlier date.
  const later = await ctx.trx
    .selectFrom('ludy_finance.journal_voucher as v')
    .innerJoin('ludy_finance.journal_entry as e', (join) =>
      join.onRef('e.org_id', '=', 'v.org_id').onRef('e.source_id', '=', 'v.id').on('e.source_type', '=', JOURNAL_VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
    )
    .select(sql<string>`pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD')`.as('voucher_date'))
    .where('v.org_id', '=', ctx.orgId)
    .where('v.legal_entity_id', '=', legalEntityId)
    .where('v.closing_year', '=', year)
    .where('v.voucher_date', '>', yearEndDate)
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('ludy_finance.journal_entry as r').select(sql<number>`1`.as('one')).whereRef('r.org_id', '=', 'e.org_id').whereRef('r.reverses_entry_id', '=', 'e.id').whereRef('r.entry_date', '<=', 'v.voucher_date'))),
    )
    .orderBy('v.voucher_date', 'desc')
    .executeTakeFirst();
  if (later) {
    throw new DomainError(
      'LATER_YEAR_CLOSED',
      409,
      `Đã có bút toán kết chuyển ngày ${dateLabel(later.voucher_date)}; hãy đảo bút toán đó với ngày từ ${dateLabel(later.voucher_date)} trở về trước rồi mới kết chuyển năm ${year}`,
      { blockingDate: later.voucher_date },
    );
  }
  return yearEndDate;
}

const sameLines = (a: readonly ClosingLine[], b: YearClosingProposal['lines']) =>
  a.length === b.length && a.every((l, i) => l.account === b[i]?.account && l.debit === b[i]?.debit && l.credit === b[i]?.credit && b[i]?.party === null);

export const prepareYearClosing = defineCommand({
  name: 'finance.closing.prepare',
  input: zYearClosingRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, { year, legalEntityId: requested }) => {
    // The legal entity whose year is closed (#1280), stored with the proposal so the approver posts it there.
    const legalEntityId = await resolveLegalEntity(ctx, requested);
    const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
    const yearEndDate = await assertClosable(ctx, year, legalEntityId, fyEndMonth);
    const bookCurrency = await orgBookCurrency(ctx);
    const payload = await buildClosing(ctx, year, yearEndDate, legalEntityId);
    return { kind: JOURNAL_VOUCHER_KIND, command: YEAR_CLOSING_COMMAND, title: journalVoucherTitle(payload, bookCurrency), payload: await stampBooks(ctx, payload) };
  },
});

export const recordYearClosing = defineCommand({
  name: YEAR_CLOSING_COMMAND,
  input: z.object({ payload: zYearClosingProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: JOURNAL_VOUCHER_KIND,
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const year = payload.closingYear;
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
    // Lock the org's tax_profile before closing so a concurrent fiscal_year_end_month change cannot commit mid-approval.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_kernel.tax_profile:${ctx.orgId}`}))`.execute(ctx.trx);
    // One closing of the org and entity at a time: a second approval waits here, then finds the year closed.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.year_closing:${ctx.orgId}:${legalEntityId}`}, 0))`.execute(ctx.trx);
    const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
    const yearEndDate = await assertClosable(ctx, year, legalEntityId, fyEndMonth);
    if (payload.date !== yearEndDate || payload.description !== closingDescription(year)) {
      throw new DomainError('CLOSING_STALE', 409, `Đề xuất kết chuyển năm ${year} không còn khớp sổ; hãy lập lại`);
    }
    // The lines are built again from the ledger as it reads now; a posting dated in the year since the proposal was
    // made changes them, and the proposal is refused rather than posting a closing that leaves balances behind.
    const regime = regimeOf(await booksOn(ctx, legalEntityId, yearEndDate));
    const current = closingLines(await resultBalances(ctx, yearEndDate, legalEntityId, regime), regime);
    if (!sameLines(current, payload.lines) || journalVoucherTotal(payload.lines) !== payload.total) {
      throw new DomainError('CLOSING_STALE', 409, `Sổ năm ${year} đã thay đổi từ khi lập đề xuất kết chuyển; hãy từ chối đề xuất này và lập lại`);
    }
    return postJournalVoucher(ctx, { ...payload, legalEntityId }, year);
  },
});
