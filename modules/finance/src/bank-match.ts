// Bank statement lines to bank vouchers (issue #326, stage 2a). A line of the bank screen becomes a báo Có (money in) or
// báo Nợ (money out) through the voucher's own path: the user opens the voucher form from the line
// (finance.bank.line_voucher prefills it and suggests the party, domain/bank-match.ts), kernel.proposal.request runs
// finance.voucher.prepare, and approving the proposal runs finance.voucher.record (R3, four-eyes, fresh MFA). The
// voucher then names the line (cash_voucher.bank_line_id), and the database holds the link (20261020130000): the line
// is in the voucher's bank account, on its date, in its direction, for its amount, and settled by at most one voucher
// whose entry is not reversed. The checks here are the same rules, worded for the user before the database refuses.
//
// A line is open, proposed (a pending voucher proposal names it) or matched (a posted voucher settles it). Asking for a
// second voucher of a line already proposed is refused: the requests for one line are serialized by a transaction
// lock on it, the same lock the database's check takes when a voucher is posted.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BANK_PAYROLL_MATCH_BATCH_MAX,
  BANK_SIGN_DEPOSIT_BATCH_MAX,
  HR_PAYMENT_AMOUNTS_RUNS_MAX,
  MARKETPLACE_PAYOUT_COMMAND,
  PAYROLL_PAYMENT_COMMAND,
  SUPPLIER_PAYMENT_SETTLE_COMMAND,
  VOUCHER_COMMAND,
  journalVoucherCode,
  defaultCounterAccount,
  voucherCode,
  zAccountCode,
  zBankInternalTransferMatchesInput,
  zBankPayrollMatchesInput,
  zId,
  zLedgerPeriod,
  type AccountingRegime,
  type BankCashTransferCandidate,
  type BankInternalTransferCandidate,
  type BankInternalTransferMatch,
  type BankInternalTransferMatches,
  type BankLine,
  type BankLineCandidate,
  type BankLineState,
  type BankLineVoucher,
  type BankMatchReason,
  type BankOpenLines,
  type BankPayrollCandidate,
  type BankPayrollMatch,
  type BankPayrollMatches,
  type BankSignDepositCandidate,
  type BankSignDepositMatch,
  type BankSignDepositMatches,
  type HrRunPaymentAmounts,
  type PayrollPaymentKind,
  type VoucherType,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, evaluateBankMatchConfidence, money, type DecimalValue } from '@ludy/l10n-vn';
import { chartAccounts } from './accounts.ts';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { learnedParties, learnedPartiesBatch } from './bank-rules.ts';
import { remindedParties, remindedPartiesBatch } from './reminder-memo.ts';
import {
  INTERNAL_TRANSFER_MAX_DAYS,
  MAX_CANDIDATES,
  daysBetweenIsoDates,
  detectCashBankTransfer,
  detectInternalTransferPairs,
  matchLine,
  numbersIn,
  prepareMatchParties,
  type LineMatch,
  type MatchCandidate,
  type OpenInvoices,
} from './domain/bank-match.ts';
import {
  matchOpenBankingLine,
  toOpenBankingMatchHint,
  type OpenBankingIntentCandidate,
  type OpenBankingMatchResult,
} from './domain/open-banking-match.ts';
import { hasLdyInvoiceTag, matchesInvoiceTransferTag } from './domain/vietqr-collection.ts';
import { classifyLine } from './domain/bank-groups.ts';
import {
  propagateBankMatchMstToDraft,
  type BankMatchPropagationResult,
  type UnpostedBankDraft,
} from './domain/bank-match-mst.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { loadOpenForeignInvoices } from './fx-settlement.ts';
import { payoutVouchersOfLines } from './marketplace-payout-line.ts';
import { notFeedRemovedBankLine, openBankLine } from './bank-open-line.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { payrollPaymentMention } from './domain/bank-payroll.ts';
import { fiscalYearEndMonthForPeriod } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { latestRevision, reversedSource } from './source-entry.ts';
import { databaseToday } from './period-lock.ts';
import { findLinkableVouchersForLine, linesWithLinkableVouchers } from './bank-voucher-link.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
// Commands whose pending proposals hold a bank line from being open or matched again.
export const BANK_LINE_PENDING_COMMANDS: readonly string[] = [
  VOUCHER_COMMAND,
  PAYROLL_PAYMENT_COMMAND,
  MARKETPLACE_PAYOUT_COMMAND,
  SUPPLIER_PAYMENT_SETTLE_COMMAND,
];
// The reasons strong enough to ask for vouchers in bulk: what the description itself names (the code of a reminder we sent, #6709, a tax code, an invoice number).
const STRONG_REASONS: readonly BankMatchReason[] = ['reminder', 'tax_code', 'invoice'];
// The most lines finance.bank.suggestions reads at once (a busy month of one account).
export const BANK_SUGGESTIONS_MAX = 500;

// The candidates a suggestion reads: invoices of the line's amount and party balances equal to it, at most this many
// each. A line rarely has more than a handful; past this, the suggestion lists none of the extra ones.
const CANDIDATE_ROWS = 50;
// The weakest reasons (#6649) look in the open invoices of the parties that owe at least the amount: at most this many parties, and this many of their open invoices, are read, and a read that hits either bound gives
// no suggestion from them at all (a party past the cut might hold an invoice too, so "exactly one" could not be said). They are read only for the one line a person opens, with the open-balance reason.
const OPEN_PARTIES = 100;
const OPEN_INVOICE_ROWS = 500;
// The reasons that need those reads: a claim of one is checked with them (cash-voucher.ts), a claim of any other without.
export const OPEN_READ_REASONS: readonly BankMatchReason[] = ['balance', 'invoice_amount', 'invoices_sum'];
// A voucher's lý do holds at most this many characters.
const DESCRIPTION_MAX = 300;

export interface StoredBankLine {
  id: string;
  bankAccount: string;
  date: string;
  description: string;
  amount: string;
  balance: string | null;
  reference: string | null;
  // The other side's account number, digits only, when the statement had it (#2402).
  counterpartyAccount: string | null;
  ambiguous: boolean;
  importId: string;
  // The legal entity whose books the line is in (#1280); a voucher made from it is in the same entity.
  legalEntityId: string;
}

// The lines, as the org has them, in no particular order; ids of other orgs or of no line are left out.
export async function findBankLines(ctx: QueryContext, ids: readonly string[]): Promise<StoredBankLine[]> {
  if (ids.length === 0) return [];
  const rows = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select(['l.id', 'l.bank_account', 'l.value_date', 'l.description', 'l.amount', 'l.running_balance', 'l.bank_ref', 'l.counterparty_account', 'l.ambiguous', 'l.import_id', 'l.legal_entity_id'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.id', 'in', ids)
    .where(notFeedRemovedBankLine('l'))
    .execute();
  return rows.map((row) => ({
    id: row.id,
    bankAccount: row.bank_account,
    date: row.value_date,
    description: row.description,
    amount: new Decimal(row.amount).toFixed(),
    balance: row.running_balance === null ? null : new Decimal(row.running_balance).toFixed(),
    reference: row.bank_ref,
    counterpartyAccount: row.counterparty_account,
    ambiguous: row.ambiguous,
    importId: row.import_id,
    legalEntityId: row.legal_entity_id,
  }));
}

// The line, as the org has it, or null.
export async function findBankLine(ctx: QueryContext, id: string): Promise<StoredBankLine | null> {
  return (await findBankLines(ctx, [id]))[0] ?? null;
}

// The same transaction lock the database's check takes when a voucher of the line is posted (20261020130000). The database builds the key from the uuid's own text (lower case), and the contract's
// zId keeps the letter case it is given, so the id is lowered here: an upper case id in a stored proposal and the lower case one of the table take the same lock (#2516).
export const lockBankLine = (ctx: QueryContext, id: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.bank_line:${ctx.orgId}:${id.toLowerCase()}`}, 0))`.execute(ctx.trx);

// Lock one or more bank lines in deterministic lowercase order so concurrent paired-line requests never deadlock (#6764).
export async function lockBankLines(ctx: QueryContext, ids: readonly (string | null | undefined)[]): Promise<void> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)).map((id) => id.toLowerCase()))].sort();
  for (const id of unique) await lockBankLine(ctx, id);
}

// The state of each of the lines: the posted voucher whose entry is not reversed, else a pending voucher proposal,
// else open. Checks both primary bank_line_id and paired counter_bank_line_id (#6764).
export async function bankLineStates(ctx: QueryContext, ids: readonly string[]): Promise<Map<string, BankLineState>> {
  const states = new Map<string, BankLineState>(ids.map((id) => [id, { status: 'open' }]));
  if (ids.length === 0) return states;
  const byLower = new Map<string, string[]>();
  for (const id of ids) {
    const lower = id.toLowerCase();
    const list = byLower.get(lower);
    if (list) list.push(id);
    else byLower.set(lower, [id]);
  }
  const lowerIds = [...byLower.keys()];
  const settled = await ctx.trx
    .selectFrom('ludy_finance.cash_voucher as v')
    .innerJoin('ludy_finance.journal_entry as e', (join) =>
      join.onRef('e.org_id', '=', 'v.org_id').onRef('e.source_id', '=', 'v.id').on('e.source_type', '=', VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
    )
    .leftJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'e.org_id').onRef('r.reverses_entry_id', '=', 'e.id'))
    .select(['v.id', 'v.bank_line_id', 'v.counter_bank_line_id', 'v.voucher_type', 'v.number'])
    .where('v.org_id', '=', ctx.orgId)
    .where((eb) => eb.or([eb('v.bank_line_id', 'in', lowerIds), eb('v.counter_bank_line_id', 'in', lowerIds)]))
    .where('r.id', 'is', null)
    .execute();
  const proposed = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    // Stored payloads keep the UUID case sent by the caller (zId is z.uuid()), so match case-insensitively and map back to every matching caller key.
    .select([
      'id',
      sql<string | null>`pg_catalog.lower(payload->>'bankLineId')`.as('line_id'),
      sql<string | null>`pg_catalog.lower(payload->>'counterBankLineId')`.as('counter_line_id'),
    ])
    .where('org_id', '=', ctx.orgId)
    // A payment voucher of a pay run (#2532) settles a bank line too, so its pending proposal counts as proposed.
    // A supplier payment's settlement (#3700 S3c) holds its line too: a second voucher for the same line cannot be requested while it waits, so the one approved first cannot starve the other.
    .where('command', 'in', BANK_LINE_PENDING_COMMANDS)
    .where('status', '=', 'pending')
    .where((eb) =>
      eb.or([
        eb(sql<string>`pg_catalog.lower(payload->>'bankLineId')`, 'in', lowerIds),
        eb(sql<string>`pg_catalog.lower(payload->>'counterBankLineId')`, 'in', lowerIds),
      ]),
    )
    .orderBy('created_at')
    .execute();
  for (const p of proposed) {
    const state: BankLineState = { status: 'proposed', proposalId: p.id };
    if (p.line_id) {
      for (const id of byLower.get(p.line_id) ?? []) states.set(id, state);
    }
    if (p.counter_line_id) {
      for (const id of byLower.get(p.counter_line_id) ?? []) states.set(id, state);
    }
  }
  for (const v of settled) {
    const state: BankLineState = { status: 'matched', voucherId: v.id, code: voucherCode(v.voucher_type as VoucherType, v.number) };
    if (v.bank_line_id) {
      for (const id of byLower.get(v.bank_line_id.toLowerCase()) ?? []) states.set(id, state);
    }
    if (v.counter_bank_line_id) {
      for (const id of byLower.get(v.counter_bank_line_id.toLowerCase()) ?? []) states.set(id, state);
    }
  }
  // Active links in bank_line_voucher_link (#8168) also settle lines when their voucher's entry is not reversed.
  const linked = await ctx.trx
    .selectFrom('ludy_finance.bank_line_voucher_link as bl')
    .innerJoin('ludy_finance.cash_voucher as v', (join) => join.onRef('v.org_id', '=', 'bl.org_id').onRef('v.id', '=', 'bl.voucher_id'))
    .innerJoin('ludy_finance.journal_entry as e', (join) =>
      join.onRef('e.org_id', '=', 'v.org_id').onRef('e.source_id', '=', 'v.id').on('e.source_type', '=', VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
    )
    .leftJoin('ludy_finance.journal_entry as r', (join) => join.onRef('r.org_id', '=', 'e.org_id').onRef('r.reverses_entry_id', '=', 'e.id'))
    .select(['bl.id as link_id', 'bl.bank_line_id', 'v.id as voucher_id', 'v.voucher_type', 'v.number'])
    .where('bl.org_id', '=', ctx.orgId)
    .where('bl.bank_line_id', 'in', lowerIds)
    .where('bl.unlinked_at', 'is', null)
    .where('r.id', 'is', null)
    .execute();
  for (const row of linked) {
    const state: BankLineState = {
      status: 'matched',
      voucherId: row.voucher_id,
      code: voucherCode(row.voucher_type as VoucherType, row.number),
      linkId: row.link_id,
    };
    for (const id of byLower.get(row.bank_line_id.toLowerCase()) ?? []) states.set(id, state);
  }
  // A platform's payout (#2516) settles a line too: the general voucher that names it, shown as matched with its own code (NVK).
  for (const v of await payoutVouchersOfLines(ctx, lowerIds)) {
    const state: BankLineState = { status: 'matched', voucherId: v.id, code: journalVoucherCode(v.number) };
    for (const id of byLower.get(v.bankLineId.toLowerCase()) ?? []) states.set(id, state);
  }
  return states;
}

export const bankLineView = (line: StoredBankLine, state: BankLineState): BankLine => ({
  id: line.id,
  date: line.date,
  description: line.description,
  amount: line.amount,
  balance: line.balance,
  reference: line.reference,
  ambiguous: line.ambiguous,
  importId: line.importId,
  state,
});

// The voucher type a line makes: a báo Có for money in, a báo Nợ for money out.
export const bankVoucherType = (amount: string): VoucherType => (new Decimal(amount).isPositive() ? 'bank_credit' : 'bank_debit');

// Formats a positive bank-line amount when it fits the org's book currency minor-unit scale and zVoucherAmount (< 1e15);
// returns null when fractional precision exceeds the book currency's minor units (e.g. fractional dong or foreign-currency account).
function bookVoucherAmount(absAmount: DecimalValue, bookCurrency: string): string | null {
  if (absAmount.lessThanOrEqualTo(0) || absAmount.greaterThanOrEqualTo('1e15')) return null;
  if (absAmount.decimalPlaces() > minorUnits(bookCurrency)) return null;
  return canonical(absAmount);
}

// Refuses a voucher that does not follow its line, or a line already settled; with pendingToo, a line already
// proposed as well (asking for a voucher; posting the proposal that names it is the point). The line is read as the
// org has it; with legalEntityId, only a line of that legal entity (#1280) is found.
export async function checkBankLineVoucher(
  ctx: QueryContext,
  bankLineId: string,
  voucher: { type: VoucherType; date: string; cashAccount: string; total: string },
  options: { pendingToo: boolean; legalEntityId?: string | undefined },
): Promise<StoredBankLine> {
  const line = await findBankLine(ctx, bankLineId);
  if (!line || (options.legalEntityId !== undefined && line.legalEntityId !== options.legalEntityId)) throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
  const problems: string[] = [];
  if (voucher.type !== bankVoucherType(line.amount)) problems.push('TYPE');
  if (voucher.cashAccount !== line.bankAccount) problems.push('ACCOUNT');
  if (voucher.date !== line.date) problems.push('DATE');
  if (!new Decimal(voucher.total).equals(new Decimal(line.amount).abs())) problems.push('AMOUNT');
  if (problems.length > 0) {
    throw new DomainError(
      'BANK_LINE_MISMATCH',
      422,
      'Chứng từ phải theo dòng sao kê: cùng tài khoản ngân hàng, cùng ngày, cùng chiều tiền và đúng số tiền của dòng',
      { problems },
    );
  }
  const state = (await bankLineStates(ctx, [line.id])).get(line.id);
  if (state?.status === 'matched') {
    throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê này đã có chứng từ ${state.code}`, { voucherId: state.voucherId, code: state.code });
  }
  if (options.pendingToo && state?.status === 'proposed') {
    throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê này đã có chứng từ đang chờ duyệt', { proposalId: state.proposalId });
  }
  return line;
}

// Validates the paired second statement line of an internal bank-to-bank transfer (#6764): same org and legal entity,
// different bank account, exact same amount, opposite sign, dates <= 2 days apart, not already matched/proposed, and
// the voucher's single counter line posts to the paired line's bank account.
export async function checkCounterBankLineVoucher(
  ctx: QueryContext,
  counterBankLineId: string,
  primaryLine: StoredBankLine,
  voucherLines: ReadonlyArray<{ account: string; amount: string }>,
  options: { pendingToo: boolean },
): Promise<StoredBankLine> {
  if (counterBankLineId.toLowerCase() === primaryLine.id.toLowerCase()) {
    throw new DomainError('BANK_LINE_MISMATCH', 422, 'Hai dòng sao kê chuyển khoản nội bộ phải khác nhau', { problems: ['SAME_LINE'] });
  }
  const counterLine = await findBankLine(ctx, counterBankLineId);
  if (!counterLine || counterLine.legalEntityId !== primaryLine.legalEntityId) {
    throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê đối ứng trong cùng đơn vị; hãy tải lại trang ngân hàng');
  }
  const problems: string[] = [];
  if (counterLine.bankAccount === primaryLine.bankAccount) problems.push('COUNTER_ACCOUNT');
  const primaryAmt = money(primaryLine.amount);
  const counterAmt = money(counterLine.amount);
  if (!counterAmt.abs().equals(primaryAmt.abs())) problems.push('COUNTER_AMOUNT');
  if (counterAmt.isPositive() === primaryAmt.isPositive()) problems.push('COUNTER_DIRECTION');
  if (Math.abs(daysBetweenIsoDates(primaryLine.date, counterLine.date)) > INTERNAL_TRANSFER_MAX_DAYS) problems.push('COUNTER_DATE');
  if (voucherLines.length !== 1 || voucherLines[0]?.account !== counterLine.bankAccount) problems.push('COUNTER_VOUCHER_LINE');
  if (problems.length > 0) {
    throw new DomainError(
      'BANK_LINE_MISMATCH',
      422,
      'Dòng sao kê đối ứng phải khác tài khoản ngân hàng, cùng số tiền, ngược chiều, cách tối đa 2 ngày và khớp tài khoản đối ứng trên chứng từ',
      { problems },
    );
  }
  const state = (await bankLineStates(ctx, [counterLine.id])).get(counterLine.id);
  if (state?.status === 'matched') {
    throw new DomainError('BANK_LINE_MATCHED', 409, `Dòng sao kê đối ứng đã có chứng từ ${state.code}`, { voucherId: state.voucherId, code: state.code });
  }
  if (options.pendingToo && state?.status === 'proposed') {
    throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê đối ứng đang có chứng từ chờ duyệt', { proposalId: state.proposalId });
  }
  return counterLine;
}

export type PartyRow = { id: string; name: string; tax_code: string | null };

// Upper bound on parties loaded for bank matching (#8170), prioritizing the most recently updated parties.
export const BANK_MATCH_PARTIES_MAX = 5000;
const BANK_BATCH_INVOICE_ROWS = 5000;

export const readParties = (ctx: QueryContext, limit = BANK_MATCH_PARTIES_MAX): Promise<PartyRow[]> =>
  ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('updated_at', 'desc')
    .orderBy('id', 'asc')
    .limit(limit)
    .execute();

// The voucher a line makes and the party it is probably about, given the org's parties. withBalances: false leaves out
// the open-balance reason (its query is the costliest, and only finance.bank.line_voucher shows it). Invoices and
// balances are read in the line's legal entity (#1280).
async function lineVoucherFor(ctx: QueryContext, line: StoredBankLine, state: BankLineState, parties: readonly PartyRow[], withBalances = true): Promise<BankLineVoucher> {
  return (await lineMatchFor(ctx, line, state, parties, withBalances)).made;
}

// The invoices still open of the parties that owe (131 for money in) or are owed (331 for money out) at least the amount on the line's date, in the line's entity (#6649): each party's balance laid over its invoices
// newest first, the oldest taken as paid first, whole invoices only (an invoice the balance covers only in part is left out, and so is everything older). The database does the laying (a running total over the
// party's invoices, kept while it stays within the balance), so only open invoices come back, oldest first within a party. Two bounded reads (OPEN_PARTIES parties, OPEN_INVOICE_ROWS open invoices); `complete` is
// false when either bound was hit. It follows aging and the reminders in laying the balance newest first, but not in grouping duplicate parties or settling foreign-currency invoices: a hint, which a person confirms.
async function openInvoicesOf(ctx: QueryContext, line: StoredBankLine, inflow: boolean, amount: string, controlPrefix: string): Promise<OpenInvoices> {
  const side = inflow ? sql<string>`pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit)` : sql<string>`pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit)`;
  const holders = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'))
    .select(['l.party_id', side.as('balance')])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', line.legalEntityId)
    .where('l.party_id', 'is not', null)
    .where('l.account_code', 'like', `${controlPrefix}%`)
    .where('e.entry_date', '<=', line.date)
    .groupBy('l.party_id')
    .having(side, '>=', amount)
    .orderBy(side)
    .limit(OPEN_PARTIES + 1)
    .execute();
  // More parties than the bound: other parties might hold open invoices too, so nothing is trusted and the second read is not made.
  if (holders.length > OPEN_PARTIES) return { invoices: [], complete: false };
  const kept = holders.flatMap((h) => (h.party_id ? [{ partyId: h.party_id, balance: h.balance }] : []));
  if (kept.length === 0) return { invoices: [], complete: true };
  let complete = true;
  const { rows } = await sql<{ party_id: string; invoice_series: string; invoice_number: string; total: string }>`
    SELECT t.party_id, t.invoice_series, t.invoice_number, t.total
    FROM (
      SELECT d.party_id, d.invoice_series, d.invoice_number, d.total,
             pg_catalog.sum(d.total) OVER (PARTITION BY d.party_id ORDER BY d.invoice_date DESC, d.id DESC) AS running
      FROM ludy_finance.purchase_document d
      WHERE d.org_id = ${ctx.orgId} AND d.legal_entity_id = ${line.legalEntityId} AND d.direction = ${inflow ? 'sale' : 'purchase'}
        AND d.party_id = ANY(${kept.map((k) => k.partyId)}::uuid[]) AND d.invoice_date <= ${line.date}::date AND d.total > 0
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void x WHERE x.org_id = d.org_id AND x.document_id = d.id)
    ) t
    JOIN (VALUES ${sql.join(kept.map((k) => sql`(${k.partyId}::uuid, ${k.balance}::numeric)`))}) AS h(party_id, balance) ON h.party_id = t.party_id
    WHERE t.running <= h.balance
    ORDER BY t.party_id, t.running DESC
    LIMIT ${OPEN_INVOICE_ROWS + 1}`.execute(ctx.trx);
  if (rows.length > OPEN_INVOICE_ROWS) complete = false;
  return { invoices: rows.slice(0, OPEN_INVOICE_ROWS).map((r) => ({ partyId: r.party_id, series: r.invoice_series, number: r.invoice_number, total: r.total })), complete };
}

function mapOpenBankingRuleToReason(rule: NonNullable<OpenBankingMatchResult['suggested']>['rule']): BankMatchReason {
  if (rule === 'tingee_va_intent') return 'reminder';
  if (rule === 'invoice_ref_exact') return 'invoice';
  return 'name';
}

function mergeOpenBankingMatch(
  baseMatch: LineMatch,
  openBanking: OpenBankingMatchResult,
  amountStr: string,
  bookCurrency: string,
  ambiguous: boolean,
): LineMatch & { openBankingHint?: ReturnType<typeof toOpenBankingMatchHint> | undefined } {
  const ob = openBanking.suggested;
  if (!ob) return baseMatch;
  const openBankingHint = toOpenBankingMatchHint(ob);
  const mappedReason = mapOpenBankingRuleToReason(ob.rule);
  const baseIsStrong = baseMatch.suggested !== null && STRONG_REASONS.includes(baseMatch.suggested.reason);
  const hasCompetingStrong = baseMatch.candidates.some(
    (c) => c.partyId !== ob.partyId && STRONG_REASONS.includes(c.reason),
  );
  const hasCompetingReminder = baseMatch.candidates.some(
    (c) => c.partyId !== ob.partyId && c.reason === 'reminder',
  );
  const shouldUpgrade =
    (baseMatch.suggested === null && !hasCompetingStrong) ||
    (ob.rule === 'tingee_va_intent' && baseMatch.suggested?.reason !== 'reminder' && !hasCompetingReminder) ||
    (ob.rule === 'invoice_ref_exact' && !baseIsStrong && !hasCompetingStrong);

  if (!shouldUpgrade) {
    return baseMatch.suggested?.partyId === ob.partyId ? { ...baseMatch, openBankingHint } : baseMatch;
  }

  const obCandidate: MatchCandidate = {
    partyId: ob.partyId,
    reason: mappedReason,
    ...(ob.invoice ? { invoice: { series: ob.invoice.series, number: ob.invoice.number } } : {}),
  };
  const candidates: MatchCandidate[] = [
    obCandidate,
    ...baseMatch.candidates.filter((c) => c.partyId !== obCandidate.partyId),
  ].slice(0, MAX_CANDIDATES);
  const confidence = evaluateBankMatchConfidence({
    reason: obCandidate.reason,
    candidateCount: candidates.length,
    amount: amountStr,
    bookCurrency,
    isAmbiguous: ambiguous || hasCompetingStrong,
  });
  return {
    suggested: obCandidate,
    candidates,
    confidenceTier: confidence.tier,
    confidenceScore: confidence.score,
    confidenceReasons: confidence.reasons,
    openBankingHint,
  };
}

// The same, with the invoices of the line's exact amount the matcher read (party, series, number), for the grouping of
// open lines (finance.bank.match_groups): a clean line needs one of them for its party.
export async function lineMatchFor(
  ctx: QueryContext,
  line: StoredBankLine,
  state: BankLineState,
  parties: readonly PartyRow[],
  withBalances = true,
  bookCurrency?: string,
): Promise<LineMatchResult> {
  const resolvedBookCurrency = bookCurrency ?? (await orgBookCurrency(ctx));
  const amount = new Decimal(line.amount).abs();
  const type = bankVoucherType(line.amount);
  const inflow = type === 'bank_credit';
  // Sales for money in, purchases for money out, of exactly the line's book amount, not voided, issued by the line's
  // date. Both VND and foreign-currency invoices are fetched so exact-amount ambiguity stays visible; bankMatchGroups
  // keeps foreign-currency invoices out of the clean auto-approve group so FX rates/515/635 are reviewed manually.
  const invoices = await ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .leftJoin('ludy_finance.purchase_document_void as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.document_id', '=', 'd.id'))
    .select(['d.party_id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.currency', 'd.total'])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', line.legalEntityId)
    .where('d.direction', '=', inflow ? 'sale' : 'purchase')
    .where('d.total', '=', amount.toFixed())
    .where('d.invoice_date', '<=', line.date)
    .where('x.document_id', 'is', null)
    .orderBy('d.invoice_date', 'desc')
    .limit(CANDIDATE_ROWS)
    .execute();
  // When a money-in bank line carries a deterministic LDY invoice tag (#7910), also inspect open sales invoices
  // whose total is at least the line amount so partial remaining amountDue payments via dynamic VietQR match cleanly.
  const matchedInvoices = [...invoices];
  if (inflow && hasLdyInvoiceTag(line.description)) {
    const ldyCandidates = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_finance.purchase_document_void as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.document_id', '=', 'd.id'))
      .select(['d.party_id', 'd.invoice_series', 'd.invoice_number', 'd.invoice_date', 'd.currency', 'd.total'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', line.legalEntityId)
      .where('d.direction', '=', 'sale')
      .where('d.total', '>=', amount.toFixed())
      .where('d.invoice_date', '<=', line.date)
      .where('x.document_id', 'is', null)
      .orderBy('d.invoice_date', 'desc')
      .limit(OPEN_INVOICE_ROWS)
      .execute();
    const seenKeys = new Set(matchedInvoices.map((i) => `${i.party_id}:${i.invoice_series}:${i.invoice_number}`));
    for (const candidate of ldyCandidates) {
      if (!matchesInvoiceTransferTag(line.description, { series: candidate.invoice_series, number: candidate.invoice_number })) continue;
      const key = `${candidate.party_id}:${candidate.invoice_series}:${candidate.invoice_number}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      matchedInvoices.push(candidate);
    }
  }
  const intentRows = inflow
    ? await ctx.trx
        .selectFrom('ludy_finance.payment_collection_intent')
        .select(['id', 'party_id', 'provider', 'amount', 'currency', 'virtual_account_number', 'provider_intent_id', 'description', 'reference_kind', 'reference_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', line.legalEntityId)
        .where('party_id', 'is not', null)
        .where('status', 'in', ['pending', 'paid'])
        .where(sql<boolean>`pg_catalog.upper(currency) = ${resolvedBookCurrency}`)
        .where('amount', '=', amount.toFixed())
        .orderBy('created_at', 'desc')
        .limit(CANDIDATE_ROWS)
        .execute()
    : [];
  const books = await booksOn(ctx, line.legalEntityId, line.date);
  const regime = regimeOf(books);
  const controlPrefix = isInternationalRegime(regime)
    ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
    : inflow
      ? '131'
      : '331';
  // Parties whose open balance on the line's side equals the amount on the line's date: owed to the org on AR for
  // money in, owed by the org on AP for money out.
  const side = inflow ? sql<string>`pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit)` : sql<string>`pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit)`;
  const balances = !withBalances
    ? []
    : await ctx.trx
        .selectFrom('ludy_finance.journal_line as l')
        .innerJoin('ludy_finance.journal_entry as e', (join) => join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'))
        .select(['l.party_id', side.as('balance')])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.legal_entity_id', '=', line.legalEntityId)
        .where('l.party_id', 'is not', null)
        .where('l.account_code', 'like', `${controlPrefix}%`)
        .where('e.entry_date', '<=', line.date)
        .groupBy('l.party_id')
        .having(side, '=', amount.toFixed())
        .limit(CANDIDATE_ROWS)
        .execute();

  const open = withBalances ? await openInvoicesOf(ctx, line, inflow, amount.toFixed(), controlPrefix) : undefined;
  const learnedHits = await learnedParties(ctx, line);
  // The payment reminders whose transfer note the line writes (#6709): a customer pays, so only money in, and read only when the text holds a code of that shape.
  const remindedHits = inflow ? await remindedParties(ctx, line) : [];
  const partyList = parties.map((p) => ({ id: p.id, name: p.name, taxCode: p.tax_code }));
  const baseMatch = matchLine(
    { description: line.description, amount: line.amount, ambiguous: line.ambiguous },
    partyList,
    matchedInvoices.map((i) => ({ partyId: i.party_id, series: i.invoice_series, number: i.invoice_number, total: i.total })),
    balances.flatMap((b) => (b.party_id ? [{ partyId: b.party_id, balance: b.balance }] : [])),
    learnedHits.text,
    learnedHits.account,
    open,
    remindedHits,
    resolvedBookCurrency,
  );
  const openBanking = matchOpenBankingLine({
    line: {
      date: line.date,
      description: line.description,
      amount: line.amount,
      currency: resolvedBookCurrency,
      reference: line.reference,
      counterpartyAccount: line.counterpartyAccount,
    },
    parties: partyList,
    invoices: matchedInvoices.map((i) => ({
      partyId: i.party_id,
      series: i.invoice_series,
      number: i.invoice_number,
      date: i.invoice_date,
      total: i.total,
      currency: i.currency,
    })),
    intents: intentRows.map((r): OpenBankingIntentCandidate => ({
      id: r.id,
      partyId: r.party_id,
      provider: r.provider,
      amount: r.amount,
      currency: r.currency,
      virtualAccountNumber: r.virtual_account_number,
      providerIntentId: r.provider_intent_id,
      description: r.description,
      referenceKind: r.reference_kind,
      referenceId: r.reference_id,
    })),
  });
  const match = mergeOpenBankingMatch(baseMatch, openBanking, amount.toFixed(), resolvedBookCurrency, line.ambiguous);
  const byId = new Map(parties.map((p) => [p.id, p]));
  const view = (c: MatchCandidate): BankLineCandidate[] => {
    const party = byId.get(c.partyId);
    if (!party) return [];
    return [{ party: { id: party.id, name: party.name, taxCode: party.tax_code }, reason: c.reason, ...(c.invoice ? { invoice: c.invoice } : {}) }];
  };
  const description = line.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX).trim();
  const formattedVoucherAmount = bookVoucherAmount(amount, resolvedBookCurrency);
  const made: BankLineVoucher = {
    bankAccount: line.bankAccount,
    line: bankLineView(line, state),
    // A voucher holds amounts at the org's book-currency minor-unit scale, at most 15 integer digits; a line with finer
    // fractions (e.g. fractional dong or an unscaled foreign account) makes none.
    voucher:
      formattedVoucherAmount !== null
        ? {
            type,
            date: line.date,
            amount: formattedVoucherAmount,
            description: description || (inflow ? 'Thu tiền qua ngân hàng' : 'Chi tiền qua ngân hàng'),
            counterAccount: defaultCounterAccount(type, regime),
          }
        : null,
    suggested: match.suggested ? (view(match.suggested)[0] ?? null) : null,
    candidates: match.candidates.flatMap(view),
    confidenceTier: match.confidenceTier,
    confidenceScore: match.confidenceScore,
    confidenceReasons: match.confidenceReasons,
    ...(match.openBankingHint ? { openBankingHint: match.openBankingHint } : {}),
  };
  // The invoice read stops at CANDIDATE_ROWS: at that size a party's second invoice of the amount may lie past the cut, so a caller that
  // counts a party's invoices must not trust the count.
  return {
    made,
    invoices: matchedInvoices.map((i) => ({ partyId: i.party_id, series: i.invoice_series, number: i.invoice_number, currency: i.currency.trim().toUpperCase(), total: i.total })),
    truncated: invoices.length >= CANDIDATE_ROWS,
  };
}

export interface LineMatchResult {
  made: BankLineVoucher;
  invoices: Array<{ partyId: string; series: string; number: string; currency: string; total: string }>;
  truncated: boolean;
}

// Checks whether an unreversed voucher in the same legal entity actually clears any amount of the matching
// AR/AP control account for any of the given (partyId, series, number, inflow) invoices, rather than trusting
// matchedBy.invoice alone (expense-only 642 vouchers have settled = 0 and stay open, while partial or full
// 131/331 settlements block a duplicate full-amount match, #13497).
export async function settledMatchedInvoices(
  ctx: QueryContext,
  legalEntityId: string,
  checks: ReadonlyArray<{ partyId: string; series: string; number: string; inflow: boolean }>,
  regime?: AccountingRegime,
): Promise<Array<{ partyId: string; series: string; number: string; inflow: boolean }>> {
  if (checks.length === 0) return [];
  const resolvedRegime = regime ?? regimeOf(await booksOn(ctx, legalEntityId, await databaseToday(ctx.trx)));
  const intl = isInternationalRegime(resolvedRegime);
  const arPrefix = intl ? accountFor(resolvedRegime, 'accounts_receivable') : '131';
  const apPrefix = intl ? accountFor(resolvedRegime, 'accounts_payable') : '331';
  const arMatch = intl
    ? sql<boolean>`(l.account_code = ${arPrefix} OR l.account_code LIKE ${`${arPrefix}.%`})`
    : prefixConditionSql(sql.ref('l.account_code'), arPrefix);
  const apMatch = intl
    ? sql<boolean>`(l.account_code = ${apPrefix} OR l.account_code LIKE ${`${apPrefix}.%`})`
    : prefixConditionSql(sql.ref('l.account_code'), apPrefix);
  const partyIds = [...new Set(checks.map((c) => c.partyId))];
  const numbers = [...new Set(checks.map((c) => c.number))];
  const { rows } = await sql<{ party_id: string; series: string; number: string; inflow: boolean }>`
    SELECT DISTINCT
           v.party_id::text AS party_id,
           p.payload #>> '{matchedBy,invoice,series}' AS series,
           p.payload #>> '{matchedBy,invoice,number}' AS number,
           (v.voucher_type IN ('cash_receipt', 'bank_credit')) AS inflow
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry j
      ON j.org_id = v.org_id
     AND j.source_id = v.id
     AND j.source_type = ${VOUCHER_SOURCE}
     AND j.reverses_entry_id IS NULL
     AND ${latestRevision('j')}
    JOIN ludy_kernel.proposal p
      ON p.org_id = v.org_id
     AND p.id = v.proposal_id
    CROSS JOIN LATERAL (
      SELECT coalesce(pg_catalog.sum(
        CASE
          WHEN v.voucher_type IN ('cash_receipt', 'bank_credit') THEN l.credit - l.debit
          ELSE l.debit - l.credit
        END
      ), 0) AS settled
      FROM ludy_finance.journal_line l
      WHERE l.org_id = j.org_id
        AND l.entry_id = j.id
        AND l.party_id = v.party_id
        AND (
          (v.voucher_type IN ('cash_receipt', 'bank_credit') AND ${arMatch})
          OR (v.voucher_type IN ('cash_payment', 'bank_debit') AND ${apMatch})
        )
    ) x
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.legal_entity_id = ${legalEntityId}::uuid
      AND v.party_id = ANY(${partyIds}::uuid[])
      AND p.payload #>> '{matchedBy,invoice,number}' = ANY(${numbers}::text[])
      AND p.payload #>> '{matchedBy,invoice,series}' IS NOT NULL
      AND x.settled > 0
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry r
        WHERE r.org_id = j.org_id
          AND r.reverses_entry_id = j.id
      )`.execute(ctx.trx);
  return rows.map((r) => ({ partyId: r.party_id, series: r.series, number: r.number, inflow: r.inflow }));
}

export interface ResolvedBankDraftPropagation {
  readonly result: BankMatchPropagationResult;
  readonly matchedBy: { kind: 'suggested'; reason: BankMatchReason; invoice: { series: string; number: string } };
}

// Evaluates pure MST/name propagation onto an unposted bank draft when the bank line satisfies
// the same clean-group invariants as finance.bank.match_groups: single strong candidate,
// single exact-amount book-currency invoice, party open balance covers the line amount,
// invoice not already settled through a group voucher, and no linkable posted bank voucher exists.
export async function resolvePropagatedBankDraftParty(
  ctx: QueryContext,
  line: StoredBankLine,
  draft: UnpostedBankDraft,
  parties?: readonly PartyRow[],
): Promise<ResolvedBankDraftPropagation | null> {
  if (draft.posted || draft.periodLocked || line.ambiguous) return null;
  const bookCurrency = await orgBookCurrency(ctx);
  const partyRows = parties ?? (await readParties(ctx));
  const matchResult = await lineMatchFor(ctx, line, { status: 'open' }, partyRows, false, bookCurrency);
  const suggested = matchResult.made.suggested;
  if (!suggested || matchResult.truncated || matchResult.made.candidates.length !== 1) return null;
  if (!STRONG_REASONS.includes(suggested.reason)) return null;

  const exactInvoices = matchResult.invoices.filter((i) => i.partyId === suggested.party.id);
  if (exactInvoices.length !== 1) return null;
  const exact = exactInvoices[0]!;
  if (exact.currency !== bookCurrency) return null;

  // Enforce bank-groups clean invariants before auto-propagating partner identity.
  const amount = new Decimal(line.amount).abs();
  const inflow = new Decimal(line.amount).isPositive();
  const today = await databaseToday(ctx.trx);
  const regime = regimeOf(await booksOn(ctx, line.legalEntityId, today));
  const controlPrefix = isInternationalRegime(regime)
    ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
    : inflow
      ? '131'
      : '331';
  const side = inflow
    ? sql<string>`pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit)`
    : sql<string>`pg_catalog.sum(l.credit) - pg_catalog.sum(l.debit)`;
  const balRow = await ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .select(side.as('balance'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', line.legalEntityId)
    .where('l.party_id', '=', suggested.party.id)
    .where('l.account_code', 'like', `${controlPrefix}%`)
    .executeTakeFirst();
  const openBalance = balRow?.balance != null ? new Decimal(balRow.balance) : null;
  if (!openBalance || openBalance.lessThan(amount)) return null;

  const settled = await settledMatchedInvoices(
    ctx,
    line.legalEntityId,
    [{ partyId: suggested.party.id, series: exact.series, number: exact.number, inflow }],
    regime,
  );
  if (settled.some((r) => r.partyId === suggested.party.id && r.series === exact.series && r.number === exact.number && r.inflow === inflow)) {
    return null;
  }

  const hasExisting = await linesWithLinkableVouchers(ctx, [line]);
  if (hasExisting.has(line.id)) return null;

  const classified = classifyLine({
    suggested: { reason: suggested.reason },
    candidates: matchResult.made.candidates.length,
    flaggedAtImport: line.ambiguous,
    exactInvoices: [{ series: exact.series, number: exact.number }],
    balanceCovers: true,
  });
  if (classified.group !== 'clean') return null;

  const matchedParty = partyRows.find((p) => p.id === suggested.party.id);
  if (!matchedParty) return null;

  const result = propagateBankMatchMstToDraft({
    draft,
    bankLine: {
      amount: line.amount,
      description: line.description,
      ambiguous: line.ambiguous,
    },
    match: {
      group: 'clean',
      why: null,
      candidateCount: matchResult.made.candidates.length,
      suggestedPartyId: suggested.party.id,
      matchedInvoices: [
        {
          orgId: ctx.orgId,
          legalEntityId: line.legalEntityId,
          partyId: matchedParty.id,
          series: exact.series,
          number: exact.number,
          total: exact.total,
          partnerTaxCode: matchedParty.tax_code,
          partnerName: matchedParty.name,
        },
      ],
    },
  });

  if (!result.propagated) return null;
  // Already verified against lineMatchFor, so callers can reuse matchedBy without re-reading parties/invoices.
  const invoice = { series: exact.series, number: exact.number };
  return {
    result,
    matchedBy: { kind: 'suggested', reason: suggested.reason, invoice },
  };
}

// Batched variant of lineMatchFor(..., withBalances = false) for a list of open bank lines (#8170):
// loads exact-amount invoices, LDY-tagged invoices, learned party rules, and reminder memos once per legal entity,
// and precomputes party name keys once per request instead of per line.
export async function lineMatchesFor(
  ctx: QueryContext,
  lines: readonly StoredBankLine[],
  parties: readonly PartyRow[],
  bookCurrency?: string,
  // false leaves the learned rules out: a settled line read again (#14426) would hit the rule its own voucher taught.
  useLearned = true,
): Promise<Map<string, LineMatchResult>> {
  const results = new Map<string, LineMatchResult>();
  if (lines.length === 0) return results;
  const resolvedBookCurrency = bookCurrency ?? (await orgBookCurrency(ctx));

  const preparedParties = prepareMatchParties(parties.map((p) => ({ id: p.id, name: p.name, taxCode: p.tax_code })));
  const partyById = new Map(parties.map((p) => [p.id, p]));
  const view = (c: MatchCandidate): BankLineCandidate[] => {
    const party = partyById.get(c.partyId);
    if (!party) return [];
    return [{ party: { id: party.id, name: party.name, taxCode: party.tax_code }, reason: c.reason, ...(c.invoice ? { invoice: c.invoice } : {}) }];
  };

  const byEntity = new Map<string, StoredBankLine[]>();
  for (const line of lines) {
    const list = byEntity.get(line.legalEntityId);
    if (list) list.push(line);
    else byEntity.set(line.legalEntityId, [line]);
  }

  type InvoiceRow = {
    party_id: string;
    invoice_series: string;
    invoice_number: string;
    currency: string;
    total: string;
    invoice_date: string;
  };

  for (const [legalEntityId, entityLines] of byEntity) {
    const saleAmounts = new Set<string>();
    const purchaseAmounts = new Set<string>();
    let maxSaleDate: string | null = null;
    let maxPurchaseDate: string | null = null;
    const inflowLines: StoredBankLine[] = [];
    const ldyLines: StoredBankLine[] = [];
    let minLdyAmount: InstanceType<typeof Decimal> | null = null;
    let maxLdyDate: string | null = null;

    for (const line of entityLines) {
      const amount = new Decimal(line.amount).abs();
      const amountStr = amount.toFixed();
      const inflow = bankVoucherType(line.amount) === 'bank_credit';
      if (inflow) {
        inflowLines.push(line);
        saleAmounts.add(amountStr);
        if (maxSaleDate === null || line.date > maxSaleDate) maxSaleDate = line.date;
        if (hasLdyInvoiceTag(line.description)) {
          ldyLines.push(line);
          if (minLdyAmount === null || amount.lessThan(minLdyAmount)) minLdyAmount = amount;
          if (maxLdyDate === null || line.date > maxLdyDate) maxLdyDate = line.date;
        }
      } else {
        purchaseAmounts.add(amountStr);
        if (maxPurchaseDate === null || line.date > maxPurchaseDate) maxPurchaseDate = line.date;
      }
    }

    const loadDirectionInvoices = async (
      direction: 'sale' | 'purchase',
      amounts: Set<string>,
      maxDate: string | null,
    ): Promise<{ byAmount: Map<string, InvoiceRow[]>; batchTruncated: boolean }> => {
      const byAmount = new Map<string, InvoiceRow[]>();
      if (amounts.size === 0 || maxDate === null) return { byAmount, batchTruncated: false };
      const amountList = [...amounts];
      const rows = await ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .leftJoin('ludy_finance.purchase_document_void as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.document_id', '=', 'd.id'))
        .select(['d.party_id', 'd.invoice_series', 'd.invoice_number', 'd.currency', 'd.total', 'd.invoice_date'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('d.direction', '=', direction)
        .where(sql<boolean>`d.total = ANY(${amountList}::numeric[])`)
        .where('d.invoice_date', '<=', maxDate)
        .where('x.document_id', 'is', null)
        .orderBy('d.invoice_date', 'desc')
        .limit(BANK_BATCH_INVOICE_ROWS)
        .execute();
      for (const r of rows) {
        const key = new Decimal(r.total).toFixed();
        const list = byAmount.get(key);
        if (list) list.push(r);
        else byAmount.set(key, [r]);
      }
      return { byAmount, batchTruncated: rows.length >= BANK_BATCH_INVOICE_ROWS };
    };

    const saleLoaded = await loadDirectionInvoices('sale', saleAmounts, maxSaleDate);
    const purchaseLoaded = await loadDirectionInvoices('purchase', purchaseAmounts, maxPurchaseDate);

    const ldyCandidates: InvoiceRow[] =
      ldyLines.length > 0 && minLdyAmount !== null && maxLdyDate !== null
        ? await ctx.trx
            .selectFrom('ludy_finance.purchase_document as d')
            .leftJoin('ludy_finance.purchase_document_void as x', (join) => join.onRef('x.org_id', '=', 'd.org_id').onRef('x.document_id', '=', 'd.id'))
            .select(['d.party_id', 'd.invoice_series', 'd.invoice_number', 'd.currency', 'd.total', 'd.invoice_date'])
            .where('d.org_id', '=', ctx.orgId)
            .where('d.legal_entity_id', '=', legalEntityId)
            .where('d.direction', '=', 'sale')
            .where('d.total', '>=', minLdyAmount.toFixed())
            .where('d.invoice_date', '<=', maxLdyDate)
            .where('x.document_id', 'is', null)
            .orderBy('d.invoice_date', 'desc')
            .limit(OPEN_INVOICE_ROWS)
            .execute()
        : [];

    const intentsByAmount = new Map<string, OpenBankingIntentCandidate[]>();
    if (saleAmounts.size > 0) {
      const saleAmountList = [...saleAmounts];
      const intentRows = await ctx.trx
        .selectFrom('ludy_finance.payment_collection_intent')
        .select(['id', 'party_id', 'provider', 'amount', 'currency', 'virtual_account_number', 'provider_intent_id', 'description', 'reference_kind', 'reference_id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('party_id', 'is not', null)
        .where('status', 'in', ['pending', 'paid'])
        .where(sql<boolean>`pg_catalog.upper(currency) = ${resolvedBookCurrency}`)
        .where(sql<boolean>`amount = ANY(${saleAmountList}::numeric[])`)
        .orderBy('created_at', 'desc')
        .limit(BANK_BATCH_INVOICE_ROWS)
        .execute();
      for (const r of intentRows) {
        const key = new Decimal(r.amount).toFixed();
        const item: OpenBankingIntentCandidate = {
          id: r.id,
          partyId: r.party_id,
          provider: r.provider,
          amount: r.amount,
          currency: r.currency,
          virtualAccountNumber: r.virtual_account_number,
          providerIntentId: r.provider_intent_id,
          description: r.description,
          referenceKind: r.reference_kind,
          referenceId: r.reference_id,
        };
        const list = intentsByAmount.get(key);
        if (list) list.push(item);
        else intentsByAmount.set(key, [item]);
      }
    }

    const learnedByLine: Awaited<ReturnType<typeof learnedPartiesBatch>> = useLearned ? await learnedPartiesBatch(ctx, legalEntityId, entityLines) : new Map();
    const remindedByLine = await remindedPartiesBatch(ctx, legalEntityId, inflowLines);
    const maxLineDate = entityLines.reduce((max, l) => (l.date > max ? l.date : max), entityLines[0]!.date);
    const entityRegime = regimeOf(await booksOn(ctx, legalEntityId, maxLineDate));
    const partyList = parties.map((p) => ({ id: p.id, name: p.name, taxCode: p.tax_code }));

    for (const line of entityLines) {
      const amount = new Decimal(line.amount).abs();
      const amountStr = amount.toFixed();
      const type = bankVoucherType(line.amount);
      const inflow = type === 'bank_credit';
      const loaded = inflow ? saleLoaded : purchaseLoaded;
      const rawExact = (loaded.byAmount.get(amountStr) ?? []).filter((inv) => inv.invoice_date <= line.date);
      const invoices = rawExact.slice(0, CANDIDATE_ROWS);
      const matchedInvoices = [...invoices];

      if (inflow && hasLdyInvoiceTag(line.description) && ldyCandidates.length > 0) {
        const seenKeys = new Set(matchedInvoices.map((i) => `${i.party_id}:${i.invoice_series}:${i.invoice_number}`));
        for (const candidate of ldyCandidates) {
          if (candidate.invoice_date > line.date) continue;
          if (new Decimal(candidate.total).lessThan(amount)) continue;
          if (!matchesInvoiceTransferTag(line.description, { series: candidate.invoice_series, number: candidate.invoice_number })) continue;
          const key = `${candidate.party_id}:${candidate.invoice_series}:${candidate.invoice_number}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          matchedInvoices.push(candidate);
        }
      }

      const learnedHits = learnedByLine.get(line.id) ?? { text: [], account: [] };
      const remindedHits = inflow ? (remindedByLine.get(line.id) ?? []) : [];
      const baseMatch = matchLine(
        { description: line.description, amount: line.amount, ambiguous: line.ambiguous },
        preparedParties,
        matchedInvoices.map((i) => ({ partyId: i.party_id, series: i.invoice_series, number: i.invoice_number, total: i.total })),
        [],
        learnedHits.text,
        learnedHits.account,
        undefined,
        remindedHits,
        resolvedBookCurrency,
      );
      const openBanking = matchOpenBankingLine({
        line: {
          date: line.date,
          description: line.description,
          amount: line.amount,
          currency: resolvedBookCurrency,
          reference: line.reference,
          counterpartyAccount: line.counterpartyAccount,
        },
        parties: partyList,
        invoices: matchedInvoices.map((i) => ({
          partyId: i.party_id,
          series: i.invoice_series,
          number: i.invoice_number,
          date: i.invoice_date,
          total: i.total,
          currency: i.currency,
        })),
        intents: inflow ? (intentsByAmount.get(amountStr) ?? []) : [],
      });
      const match = mergeOpenBankingMatch(baseMatch, openBanking, amountStr, resolvedBookCurrency, line.ambiguous);
      const description = line.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX).trim();
      const formattedVoucherAmount = bookVoucherAmount(amount, resolvedBookCurrency);
      const made: BankLineVoucher = {
        bankAccount: line.bankAccount,
        line: bankLineView(line, { status: 'open' }),
        voucher:
          formattedVoucherAmount !== null
            ? {
                type,
                date: line.date,
                amount: formattedVoucherAmount,
                description: description || (inflow ? 'Thu tiền qua ngân hàng' : 'Chi tiền qua ngân hàng'),
                counterAccount: defaultCounterAccount(type, entityRegime),
              }
            : null,
        suggested: match.suggested ? (view(match.suggested)[0] ?? null) : null,
        candidates: match.candidates.flatMap(view),
        confidenceTier: match.confidenceTier,
        confidenceScore: match.confidenceScore,
        confidenceReasons: match.confidenceReasons,
        ...(match.openBankingHint ? { openBankingHint: match.openBankingHint } : {}),
      };
      results.set(line.id, {
        made,
        invoices: matchedInvoices.map((i) => ({ partyId: i.party_id, series: i.invoice_series, number: i.invoice_number, currency: i.currency.trim().toUpperCase(), total: i.total })),
        truncated: loaded.batchTruncated || invoices.length >= CANDIDATE_ROWS,
      });
    }
  }
  return results;
}

// The voucher a line makes and the party it is probably about, for the voucher form. Reads only; the user confirms the
// party when entering the voucher, and an approver checks it again.
export const bankLineVoucher = defineQuery({
  name: 'finance.bank.line_voucher',
  input: z.object({ bankLineId: zId }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankLineVoucher> => {
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const state = (await bankLineStates(ctx, [line.id])).get(line.id) ?? { status: 'open' };
    const made = await lineVoucherFor(ctx, line, state, await readParties(ctx));
    const inflow = new Decimal(line.amount).isPositive();
    const candidatePartyIds = made.candidates.map((c) => c.party.id);
    const mentionedNumbers = [...numbersIn(line.description)];
    const foreignInvoices =
      candidatePartyIds.length > 0 || mentionedNumbers.length > 0
        ? (
            await loadOpenForeignInvoices(ctx, {
              legalEntityId: line.legalEntityId,
              direction: inflow ? 'sale' : 'purchase',
              partyIds: candidatePartyIds,
              invoiceNumbers: mentionedNumbers,
              beforeDate: line.date,
              limit: 20,
            })
          ).map(({ partyGroupId: _group, ...invoice }) => invoice)
        : [];
    const internalTransfer =
      state.status === 'open' && made.voucher !== null
        ? (await internalTransferMatchesForLines(ctx, [line])).get(line.id.toLowerCase())
        : undefined;
    const hasInternalTransfer = internalTransfer !== undefined && (internalTransfer.pairs.length > 0 || internalTransfer.cashTransfer !== null);
    const existingVouchers = state.status === 'open' ? await findLinkableVouchersForLine(ctx, line) : [];
    return {
      ...made,
      ...(foreignInvoices.length > 0 ? { foreignInvoices } : {}),
      ...(hasInternalTransfer ? { internalTransfer } : {}),
      ...(existingVouchers.length > 0 ? { existingVouchers } : {}),
    };
  },
});

// The open lines of an account and period whose party stands out by a strong reason (its tax code, or an invoice of the
// amount, named in the description), with the voucher each makes (stage 2b): the bank screen offers to ask for all of
// them at once, each through kernel.proposal.request as a user would. At most BANK_SUGGESTIONS_MAX open lines are read (the open rule is applied before the bound, #8167).
export const bankSuggestions = defineQuery({
  name: 'finance.bank.suggestions',
  input: z.object({ bankAccount: zAccountCode, period: zLedgerPeriod, legalEntityId: zId.optional() }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankLineVoucher[]> => {
    // The lines of one legal entity (#1280).
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const period = ledgerPeriod(input.period, await fiscalYearEndMonthForPeriod(ctx, input.period, legalEntityId));
    // The open lines only, in statement order, one more than the bound to tell whether the period holds more (#8167): the open rule is applied BEFORE the limit, so booked lines never use up the bound.
    const found = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select('l.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.bank_account', '=', input.bankAccount)
      .where('l.value_date', '>=', period.from)
      .where('l.value_date', '<=', period.to)
      .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
      .orderBy('l.value_date')
      .orderBy('l.import_id')
      .orderBy('l.position')
      .limit(BANK_SUGGESTIONS_MAX + 1)
      .execute();
    const ids = found.slice(0, BANK_SUGGESTIONS_MAX);
    const states = await bankLineStates(ctx, ids.map((r) => r.id));
    const open = await findBankLines(ctx, ids.filter((r) => states.get(r.id)?.status === 'open').map((r) => r.id));
    const byId = new Map(open.map((l) => [l.id, l]));
    const parties = await readParties(ctx);
    const orderedOpen = ids.flatMap(({ id }) => {
      const line = byId.get(id);
      return line ? [line] : [];
    });
    const matchedByLine = await lineMatchesFor(ctx, orderedOpen, parties);
    const out: BankLineVoucher[] = [];
    // In statement order. The open-balance reason is never strong, so its query is skipped: a tie it would add sits
    // below the strong reason that decides.
    for (const line of orderedOpen) {
      const result = matchedByLine.get(line.id);
      if (!result) continue;
      const { made } = result;
      if (made.voucher && made.suggested && STRONG_REASONS.includes(made.suggested.reason)) out.push(made);
    }
    return out;
  },
});

// The open lines of each bank account (no unreversed cash or payout voucher, no pending voucher proposal): how many,
// how many flagged as ambiguous at import, and the oldest one's date. The Inbox lists them as statement lines to
// resolve (stage 2b). The lines of one legal entity (#1280).
export const bankOpenLines = defineQuery({
  name: 'finance.bank.open_lines',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<BankOpenLines> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const rows = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select([
        'l.bank_account',
        sql<string>`pg_catalog.count(*)`.as('open'),
        sql<string>`pg_catalog.count(*) FILTER (WHERE l.ambiguous)`.as('ambiguous'),
        sql<string>`pg_catalog.to_char(pg_catalog.min(l.value_date), 'YYYY-MM-DD')`.as('oldest'),
      ])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
      .groupBy('l.bank_account')
      .orderBy('l.bank_account')
      .execute();
    return {
      accounts: rows.map((r) => ({ bankAccount: r.bank_account, open: Number(r.open), ambiguous: Number(r.ambiguous), oldest: r.oldest })),
    };
  },
});

function matchPayrollCandidatesForLine(
  line: StoredBankLine,
  runs: readonly HrRunPaymentAmounts[],
  taken: ReadonlySet<string>,
): BankPayrollCandidate[] {
  const wanted = new Decimal(line.amount).abs();
  const candidates: BankPayrollCandidate[] = [];
  for (const run of runs) {
    for (const kind of Object.keys(run.amounts) as PayrollPaymentKind[]) {
      const amount = run.amounts[kind];
      if (amount === undefined || taken.has(`${run.runId.toLowerCase()}:${kind}`) || !new Decimal(amount).equals(wanted)) continue;
      candidates.push({ runId: run.runId, month: run.month, kind, amount, reason: payrollPaymentMention(line.description, kind) ? 'amount_note' : 'amount' });
    }
  }
  // The description's words first, then the newest month.
  candidates.sort((a, b) => Number(b.reason === 'amount_note') - Number(a.reason === 'amount_note') || (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
  return candidates;
}

// The payroll payments a money-out line may be (#2532): the payments of the legal entity's posted pay runs that are neither recorded nor asked for and whose amount equals the line's. Code decides, by
// the amount and the direction; the words of the description only rank. For owners and admins, who ask for a payment. The amounts come from the HR module's totals by cost department (hr.payroll.payment.amounts):
// nothing per person is read here, and a deployment without the HR module answers no candidates. Read only: the payment is asked for and approved as any other.
export const bankPayrollMatch = defineQuery({
  name: 'finance.bank.payroll_match',
  input: z.object({ bankLineId: zId }),
  access: ['owner', 'admin'] as const,
  handler: async (ctx, input): Promise<BankPayrollMatch> => {
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const none: BankPayrollMatch = { bankLineId: line.id, date: line.date, candidates: [] };
    // Only money out of the bank, and only a line nothing settles or waits on.
    const out = new Decimal(line.amount);
    if (!out.isNegative() || out.isZero()) return none;
    if (((await bankLineStates(ctx, [line.id])).get(line.id)?.status ?? 'open') !== 'open') return none;
    // A run whose posting was reversed is not offered (#2854): its entry has a reversal, so there is nothing left to pay against.
    const posted = await ctx.trx
      .selectFrom('ludy_finance.journal_voucher as j')
      .innerJoin('ludy_finance.journal_entry as e', (join) =>
        join.onRef('e.org_id', '=', 'j.org_id').onRef('e.source_id', '=', 'j.id').on('e.source_type', '=', JOURNAL_VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
      )
      .select('j.payroll_run_id')
      .where('j.org_id', '=', ctx.orgId)
      .where('j.legal_entity_id', '=', line.legalEntityId)
      .where('j.payroll_run_id', 'is not', null)
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('ludy_finance.journal_entry as r').select('r.id').whereRef('r.org_id', '=', 'e.org_id').whereRef('r.reverses_entry_id', '=', 'e.id'))),
      )
      // The newest 24 runs: a run has one live posting voucher (a reversed one is left out above), so a voucher here is a run. Older unpaid runs are not offered; two years of months is the window (#2918).
      .orderBy('j.voucher_date', 'desc')
      .limit(24)
      .execute();
    const runIds = posted.map((r) => r.payroll_run_id as string);
    if (runIds.length === 0) return none;
    // What is paid or asked for already, by run and kind. A payment voucher that was reversed does not hold its kind (#2854), so it is offered again.
    const taken = new Set<string>();
    const paid = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as v')
      .select(['v.payroll_run_id', 'v.payroll_payment_kind'])
      .where('v.org_id', '=', ctx.orgId)
      .where('v.payroll_run_id', 'in', runIds)
      .where(sql<boolean>`NOT ${reversedSource('v', VOUCHER_SOURCE)}`)
      .execute();
    for (const v of paid) taken.add(`${v.payroll_run_id}:${v.payroll_payment_kind}`);
    const open = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(sql<string>`request_input ->> 'runId'`.as('run_id'))
      .select(sql<string>`request_input ->> 'kind'`.as('kind'))
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', PAYROLL_PAYMENT_COMMAND)
      .where('status', '=', 'pending')
      .execute();
    for (const p of open) taken.add(`${p.run_id.toLowerCase()}:${p.kind}`);
    const amounts = await ctx.query<HrRunPaymentAmounts[]>('hr.payroll.payment.amounts', { runIds });
    if (amounts.status !== 'ok') return none;
    return { bankLineId: line.id, date: line.date, candidates: matchPayrollCandidatesForLine(line, amounts.value, taken) };
  },
});

// Batched lookup of payroll payment matches across up to BANK_PAYROLL_MATCH_BATCH_MAX open money-out lines (#8170).
// Loads the newest 24 posted payroll runs per legal entity, paid vouchers, pending proposals, and HR payment amounts once per request.
export const bankPayrollMatches = defineQuery({
  name: 'finance.bank.payroll_matches',
  input: zBankPayrollMatchesInput,
  access: ['owner', 'admin'] as const,
  handler: async (ctx, input): Promise<BankPayrollMatches> => {
    const orderedUniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of input.bankLineIds.slice(0, BANK_PAYROLL_MATCH_BATCH_MAX)) {
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      orderedUniqueIds.push(id);
    }
    if (orderedUniqueIds.length === 0) return { matches: [] };

    const lines = await findBankLines(ctx, orderedUniqueIds);
    const byId = new Map(lines.map((line) => [line.id.toLowerCase(), line]));
    const outflowLines = lines.filter((line) => {
      const out = new Decimal(line.amount);
      return out.isNegative() && !out.isZero();
    });
    const states = outflowLines.length > 0 ? await bankLineStates(ctx, outflowLines.map((l) => l.id)) : new Map();
    const openOutflowLines = outflowLines.filter((l) => (states.get(l.id)?.status ?? 'open') === 'open');
    const openOutflowSet = new Set(openOutflowLines.map((l) => l.id.toLowerCase()));

    const entityIds = [...new Set(openOutflowLines.map((l) => l.legalEntityId))];
    const runIdsByEntity = new Map<string, Set<string>>();
    const allRunIdSet = new Set<string>();
    for (const legalEntityId of entityIds) {
      const posted = await ctx.trx
        .selectFrom('ludy_finance.journal_voucher as j')
        .innerJoin('ludy_finance.journal_entry as e', (join) =>
          join.onRef('e.org_id', '=', 'j.org_id').onRef('e.source_id', '=', 'j.id').on('e.source_type', '=', JOURNAL_VOUCHER_SOURCE).on('e.reverses_entry_id', 'is', null).on(latestRevision('e')),
        )
        .select('j.payroll_run_id')
        .where('j.org_id', '=', ctx.orgId)
        .where('j.legal_entity_id', '=', legalEntityId)
        .where('j.payroll_run_id', 'is not', null)
        .where(({ not, exists, selectFrom }) =>
          not(exists(selectFrom('ludy_finance.journal_entry as r').select('r.id').whereRef('r.org_id', '=', 'e.org_id').whereRef('r.reverses_entry_id', '=', 'e.id'))),
        )
        .orderBy('j.voucher_date', 'desc')
        .limit(24)
        .execute();
      const set = new Set<string>();
      for (const r of posted) {
        const runId = r.payroll_run_id as string;
        set.add(runId.toLowerCase());
        allRunIdSet.add(runId);
      }
      runIdsByEntity.set(legalEntityId, set);
    }

    const allRunIds = [...allRunIdSet];
    const taken = new Set<string>();
    const allRuns: HrRunPaymentAmounts[] = [];
    if (allRunIds.length > 0) {
      const paid = await ctx.trx
        .selectFrom('ludy_finance.cash_voucher as v')
        .select(['v.payroll_run_id', 'v.payroll_payment_kind'])
        .where('v.org_id', '=', ctx.orgId)
        .where('v.payroll_run_id', 'in', allRunIds)
        .where(sql<boolean>`NOT ${reversedSource('v', VOUCHER_SOURCE)}`)
        .execute();
      for (const v of paid) taken.add(`${String(v.payroll_run_id).toLowerCase()}:${v.payroll_payment_kind}`);
      const open = await ctx.trx
        .selectFrom('ludy_kernel.proposal')
        .select(sql<string>`request_input ->> 'runId'`.as('run_id'))
        .select(sql<string>`request_input ->> 'kind'`.as('kind'))
        .where('org_id', '=', ctx.orgId)
        .where('command', '=', PAYROLL_PAYMENT_COMMAND)
        .where('status', '=', 'pending')
        .execute();
      for (const p of open) taken.add(`${p.run_id.toLowerCase()}:${p.kind}`);
      for (let i = 0; i < allRunIds.length; i += HR_PAYMENT_AMOUNTS_RUNS_MAX) {
        const chunk = allRunIds.slice(i, i + HR_PAYMENT_AMOUNTS_RUNS_MAX);
        const amounts = await ctx.query<HrRunPaymentAmounts[]>('hr.payroll.payment.amounts', { runIds: chunk });
        if (amounts.status === 'ok') allRuns.push(...amounts.value);
      }
    }

    const runsByEntity = new Map<string, HrRunPaymentAmounts[]>();
    for (const [legalEntityId, runSet] of runIdsByEntity) {
      runsByEntity.set(
        legalEntityId,
        allRuns.filter((run) => runSet.has(run.runId.toLowerCase())),
      );
    }

    const matches: BankPayrollMatch[] = [];
    for (const id of orderedUniqueIds) {
      const line = byId.get(id.toLowerCase());
      if (!line) continue;
      if (!openOutflowSet.has(line.id.toLowerCase())) {
        matches.push({ bankLineId: line.id, date: line.date, candidates: [] });
        continue;
      }
      const entityRuns = runsByEntity.get(line.legalEntityId) ?? [];
      matches.push({
        bankLineId: line.id,
        date: line.date,
        candidates: entityRuns.length > 0 ? matchPayrollCandidatesForLine(line, entityRuns, taken) : [],
      });
    }
    return { matches };
  },
});

interface SignDepositCandidateRow {
  envelopeId: string;
  title: string;
  completedAt: string;
  amount: string;
  currency: 'VND';
  memoToken: string;
  financeBankAccount: string | null;
  signerName: string | null;
  signerNoticeAt: string | null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeMemoToken(haystack: string, memoToken: string): boolean {
  const token = memoToken.trim();
  if (!token) return false;
  const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(token)}(?![A-Za-z0-9])`, 'i');
  return re.test(haystack);
}

function matchSignDepositCandidatesForLine(
  line: StoredBankLine,
  depositRows: readonly SignDepositCandidateRow[],
): BankSignDepositCandidate[] {
  const lineAmount = new Decimal(line.amount);
  const haystack = [line.description ?? '', line.reference ?? ''].filter(Boolean).join(' ');
  const candidates: BankSignDepositCandidate[] = [];
  for (const c of depositRows) {
    if (c.currency !== 'VND') continue;
    if (c.financeBankAccount && c.financeBankAccount !== line.bankAccount) continue;
    let candAmount: ReturnType<typeof Decimal.abs>;
    try {
      candAmount = new Decimal(c.amount);
    } catch {
      continue;
    }
    if (!candAmount.eq(lineAmount)) continue;
    if (!containsWholeMemoToken(haystack, c.memoToken)) continue;
    candidates.push({
      envelopeId: c.envelopeId,
      title: c.title,
      completedAt: c.completedAt,
      amount: lineAmount.toFixed(),
      currency: 'VND',
      memoToken: c.memoToken,
      financeBankAccount: c.financeBankAccount,
      signerName: c.signerName,
      signerNoticeAt: c.signerNoticeAt,
      reason: 'amount_memo',
      voucherType: 'bank_credit',
      suggestedDebitAccount: line.bankAccount,
      suggestedCreditAccount: defaultCounterAccount('bank_credit'),
    });
  }
  return candidates;
}

// Completed non-confidential eSign envelopes whose frozen VietQR deposit amount equals an open money-in bank line
// AND whose CK-<CODE> memo token matches case-insensitively as a whole token in description/reference (#4723).
// Read-only prefill hint for Báo Có; zero auto-posting.
export const bankSignDepositMatch = defineQuery({
  name: 'finance.bank.sign_deposit_match',
  input: z.object({ bankLineId: zId }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankSignDepositMatch> => {
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const none: BankSignDepositMatch = { bankLineId: line.id, date: line.date, candidates: [] };
    const lineAmount = new Decimal(line.amount);
    if (lineAmount.lte(0)) return none;
    if (((await bankLineStates(ctx, [line.id])).get(line.id)?.status ?? 'open') !== 'open') return none;

    const result = await ctx.query<SignDepositCandidateRow[]>('sign.deposit.match_candidates', {});
    if (result.status !== 'ok') {
      return none;
    }

    return {
      bankLineId: line.id,
      date: line.date,
      candidates: matchSignDepositCandidatesForLine(line, result.value),
    };
  },
});

// Batched lookup across up to 50 money-in bank lines in one query round-trip (#4837).
export const bankSignDepositMatches = defineQuery({
  name: 'finance.bank.sign_deposit_matches',
  input: z.strictObject({ bankLineIds: z.array(zId).max(BANK_SIGN_DEPOSIT_BATCH_MAX) }),
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankSignDepositMatches> => {
    const orderedUniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of input.bankLineIds) {
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      orderedUniqueIds.push(id);
    }
    if (orderedUniqueIds.length === 0) {
      return { matches: [] };
    }

    const lines = await findBankLines(ctx, orderedUniqueIds);
    const byId = new Map(lines.map((line) => [line.id.toLowerCase(), line]));
    const inflowIds = lines
      .filter((line) => new Decimal(line.amount).gt(0))
      .map((line) => line.id);

    const states = inflowIds.length > 0 ? await bankLineStates(ctx, inflowIds) : new Map();
    const openInflowIds = inflowIds.filter((id) => (states.get(id)?.status ?? 'open') === 'open');
    const candidateRows =
      openInflowIds.length > 0
        ? await ctx.query<SignDepositCandidateRow[]>('sign.deposit.match_candidates', {})
        : null;
    const deposits = candidateRows?.status === 'ok' ? candidateRows.value : [];
    const openSet = new Set(openInflowIds.map((id) => id.toLowerCase()));

    const matches: BankSignDepositMatch[] = [];
    for (const id of orderedUniqueIds) {
      const line = byId.get(id.toLowerCase());
      if (!line) continue;
      if (!openSet.has(line.id.toLowerCase()) || deposits.length === 0) {
        matches.push({ bankLineId: line.id, date: line.date, candidates: [] });
        continue;
      }
      matches.push({
        bankLineId: line.id,
        date: line.date,
        candidates: matchSignDepositCandidatesForLine(line, deposits),
      });
    }
    return { matches };
  },
});

const INTERNAL_TRANSFER_CANDIDATE_ROWS = 500;

function shiftIsoDate(date: string, deltaDays: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

// Batched internal transfer pair detector + cash deposit/withdrawal (111 <-> 112) hint for open bank lines (#6764).
// Reads candidate lines once per legal entity (bounded) and resolves account names once per entity: zero N+1.
export async function internalTransferMatchesForLines(
  ctx: QueryContext,
  openLines: readonly StoredBankLine[],
): Promise<Map<string, BankInternalTransferMatch>> {
  const out = new Map<string, BankInternalTransferMatch>();
  if (openLines.length === 0) return out;
  const bookCurrency = await orgBookCurrency(ctx);

  const byEntity = new Map<string, StoredBankLine[]>();
  for (const line of openLines) {
    const list = byEntity.get(line.legalEntityId);
    if (list) list.push(line);
    else byEntity.set(line.legalEntityId, [line]);
  }

  for (const [legalEntityId, entityLines] of byEntity) {
    const wholeLines = entityLines.filter((l) => {
      const amt = money(l.amount).abs();
      return bookVoucherAmount(amt, bookCurrency) !== null;
    });
    for (const line of entityLines) {
      out.set(line.id.toLowerCase(), { bankLineId: line.id, pairs: [], cashTransfer: null });
    }
    if (wholeLines.length === 0) continue;

    let minDate = wholeLines[0]!.date;
    let maxDate = wholeLines[0]!.date;
    const counterAmounts = new Set<string>();
    for (const l of wholeLines) {
      if (l.date < minDate) minDate = l.date;
      if (l.date > maxDate) maxDate = l.date;
      counterAmounts.add(money(l.amount).negated().toFixed());
    }
    const windowFrom = shiftIsoDate(minDate, -INTERNAL_TRANSFER_MAX_DAYS);
    const windowTo = shiftIsoDate(maxDate, INTERNAL_TRANSFER_MAX_DAYS);
    const amountList = [...counterAmounts];

    const rawCandidates = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select(['l.id', 'l.bank_account', 'l.value_date', 'l.description', 'l.amount', 'l.running_balance', 'l.bank_ref', 'l.counterparty_account', 'l.ambiguous', 'l.import_id', 'l.legal_entity_id'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.value_date', '>=', windowFrom)
      .where('l.value_date', '<=', windowTo)
      .where(notFeedRemovedBankLine('l'))
      .where(sql<boolean>`l.amount = ANY(${amountList}::numeric[])`)
      .orderBy('l.value_date')
      .orderBy('l.id')
      .limit(INTERNAL_TRANSFER_CANDIDATE_ROWS)
      .execute();

    const candidateStates = rawCandidates.length > 0 ? await bankLineStates(ctx, rawCandidates.map((r) => r.id)) : new Map<string, BankLineState>();
    const openCandidates: StoredBankLine[] = rawCandidates
      .filter((r) => (candidateStates.get(r.id)?.status ?? 'open') === 'open')
      .map((row) => ({
        id: row.id,
        bankAccount: row.bank_account,
        date: row.value_date,
        description: row.description,
        amount: new Decimal(row.amount).toFixed(),
        balance: row.running_balance === null ? null : new Decimal(row.running_balance).toFixed(),
        reference: row.bank_ref,
        counterpartyAccount: row.counterparty_account,
        ambiguous: row.ambiguous,
        importId: row.import_id,
        legalEntityId: row.legal_entity_id,
      }));

    const entityRegime = regimeOf(await booksOn(ctx, legalEntityId, maxDate));
    const intlCashCode = isInternationalRegime(entityRegime) ? accountFor(entityRegime, 'cash_on_hand') : null;
    const neededCodes = new Set<string>(intlCashCode ? [intlCashCode] : ['1111', '111']);
    for (const c of openCandidates) neededCodes.add(c.bankAccount);
    const chart = await chartAccounts(ctx, [...neededCodes], { legalEntityId, date: maxDate });
    const cashAcc = intlCashCode
      ? chart.get(intlCashCode)?.active
        ? chart.get(intlCashCode)
        : undefined
      : chart.get('1111')?.active
        ? chart.get('1111')
        : chart.get('111')?.active
          ? chart.get('111')
          : undefined;

    for (const line of wholeLines) {
      const pairs: BankInternalTransferCandidate[] = detectInternalTransferPairs(line, openCandidates).map((p) => ({
        kind: 'bank_to_bank',
        counterBankLineId: p.counterLineId,
        counterBankAccount: p.counterBankAccount,
        counterBankAccountName: chart.get(p.counterBankAccount)?.name ?? p.counterBankAccount,
        counterDate: p.counterDate,
        counterDescription: p.counterDescription,
        amount: canonical(money(p.amount)),
        daysApart: p.daysApart,
      }));
      const cashHint = detectCashBankTransfer(line);
      const cashTransfer: BankCashTransferCandidate | null =
        cashHint && cashAcc
          ? {
              kind: cashHint.kind,
              counterAccount: cashAcc.code,
              counterAccountName: cashAcc.name,
              amount: canonical(money(line.amount).abs()),
            }
          : null;
      out.set(line.id.toLowerCase(), { bankLineId: line.id, pairs, cashTransfer });
    }
  }

  return out;
}

// Batched lookup of internal bank-to-bank transfer pairs and cash deposit/withdrawal hints across up to 50 open bank lines (#6764).
export const bankInternalTransferMatches = defineQuery({
  name: 'finance.bank.internal_transfer_matches',
  input: zBankInternalTransferMatchesInput,
  access: REQUESTERS,
  handler: async (ctx, input): Promise<BankInternalTransferMatches> => {
    const orderedUniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of input.bankLineIds) {
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      orderedUniqueIds.push(id);
    }
    if (orderedUniqueIds.length === 0) return { matches: [] };

    const lines = await findBankLines(ctx, orderedUniqueIds);
    const byId = new Map(lines.map((line) => [line.id.toLowerCase(), line]));
    const states = lines.length > 0 ? await bankLineStates(ctx, lines.map((l) => l.id)) : new Map<string, BankLineState>();
    const openLines = lines.filter((l) => (states.get(l.id)?.status ?? 'open') === 'open');
    const computed = await internalTransferMatchesForLines(ctx, openLines);

    const matches: BankInternalTransferMatch[] = [];
    for (const id of orderedUniqueIds) {
      const line = byId.get(id.toLowerCase());
      if (!line) continue;
      matches.push(computed.get(line.id.toLowerCase()) ?? { bankLineId: line.id, pairs: [], cashTransfer: null });
    }
    return { matches };
  },
});
