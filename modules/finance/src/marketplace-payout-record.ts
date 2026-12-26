// SPDX-License-Identifier: AGPL-3.0-only
// The posting of a platform's payout (issue #2516, ADR-0045 point 6, plan docs/plan/stock-and-marketplaces.md section 8.4, "The payout"; Accounting PO decision 2026-11-13): ONE general journal voucher
// per settlement, Dr cash (the bank account of the transfer) for the money received, Dr 331 for the platform's fees, Dr 3331 and Dr 3335 for the tax the platform withheld, Cr 131 (the platform) for what the
// settlement posted there. The entry is built by payoutProposal (marketplace-payout-posting.ts) from the stored lines of the settlement; the bank line only has to be money in, equal to the net the
// settlement paid, and free, and nothing is built or posted until the accountant has confirmed the account map (requireConfirmedMarketplaceMap, #2520):
// - finance.marketplace_payout.prepare (R1, internal): the preparer of kernel.proposal.request for `finance.marketplace_payout.record`. The request carries the settlement and the bank line, and the lines a person classified (`adjustments`, #4303 S4: ids, kinds and exact amounts).
//   It checks the gate, that the settlement stands (it is no reversal and has none) and its posting stands (a payout before its settlement is posted is refused: "ghi sổ kỳ đối soát trước"), that no
//   payout is posted for it, the period of the transfer is open, the bank line follows the settlement and is free, and the accounts are usable, then returns the proposal. It writes nothing.
// - finance.marketplace_payout.record (R3): runs only through kernel.proposal.approve. It builds the entry again from the stored lines, in the approver's context, and refuses a stored proposal that
//   differs from it. Then, in the same transaction, it records the voucher with the settlement and the bank line on it (one voucher per settlement and one per line: unique indexes hold it,
//   20261231150000) and posts its entry. The database checks at commit that the proposal has such a voucher (ludy_finance.ledger_effect_recorded, 20261231160000).
// The 131 and 331 lines (and the 1388 line of tax withheld by mistake) name the platform's party, the one the settlement's posting created (the Sàn read of #3096 matches lines by it). The commands are made by createMarketplacePayoutCommands so a
// test registers a set with a confirmed map; the shipped set uses MARKETPLACE_POSTING_MAPS, whose payout rows are still `commentary` (the sales path and the three adjustment rows are `confirmed`, #4303 S3b and S4), so it refuses. No model call is made: everything here is deterministic over stored facts.
import { sql } from 'kysely';
import { z } from 'zod';
import { JOURNAL_VOUCHER_KIND, MARKETPLACE_PAYOUT_COMMAND, zMarketplacePayoutProposal, zMarketplacePayoutRequest, type JournalVoucherProposal, type MarketplacePayoutAdjustment, type MarketplacePayoutProposal } from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type QueryContext } from '@ludy/kernel-runtime';
import { refuseChangedBooksFirst, stampBooks } from './books-stamp.ts';
import { assertUsableAccounts } from './accounts.ts';
import { orgBookCurrency } from './book-currency.ts';
import { bankLineStates, findBankLine, lockBankLine, type StoredBankLine } from './bank-match.ts';
import { journalVoucherTitle } from './domain/journal-voucher.ts';
import { checkJournalVoucherLines, postJournalVoucher } from './journal-voucher.ts';
import { payoutOfBankLine } from './marketplace-payout-line.ts';
import { payoutPaths, payoutProposal, type PayoutProposal } from './marketplace-payout-posting.ts';
import { goodsBackOnLines } from './marketplace-return.ts';
import { postedSettlementTax, postingsOf, settlementPosted } from './marketplace-settlement-months.ts';
import { requireConfirmedMarketplaceMap, MARKETPLACE_POSTING_MAPS, type MarketplacePostingMap } from './marketplace-posting-map.ts';
import { platformPartyName } from './marketplace-settlement-record.ts';
import { booksOn, lockBooks } from './books.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
type Maps = Readonly<Record<string, MarketplacePostingMap>>;

const notPostable = (reason: string, extra: Record<string, unknown> = {}) => new DomainError('MARKETPLACE_PAYOUT_NOT_POSTABLE', 422, reason, extra);
const mismatch = (what: string) => new DomainError('MARKETPLACE_PAYOUT_MISMATCH', 422, 'Đề xuất hạch toán không khớp kỳ đối soát hoặc dòng sao kê đã lưu; hãy lập lại đề xuất', { what });
const bankLineRefused = (status: 409 | 422, reason: string, extra: Record<string, unknown> = {}) => new DomainError('MARKETPLACE_PAYOUT_BANK_LINE', status, reason, extra);

// A voucher holds whole dong (the books have no minor unit); a payout whose sums carry a fraction is refused, never rounded.
function wholeDong(what: string, value: string): string {
  if (!/^\d{1,15}$/.test(value)) throw notPostable('Số tiền của khoản sàn trả phải là số đồng nguyên để hạch toán', { what });
  return value;
}

interface Built {
  settlementId: string;
  legalEntityId: string;
  platform: string;
  bankLineId: string;
  periodFrom: string;
  periodTo: string;
  date: string;
  proposal: PayoutProposal;
  receivable: string;
  // The account of the platform's fees (331), the line that names the platform's party beside 131.
  feePayable: string;
  // The account of what the platform owes that is not a sale (1388): the line of tax withheld by mistake names the platform's party too (#4303 S4).
  otherReceivable: string;
  // The classification the entry was built with (ids, kinds and amounts), carried in the proposal so the approver's rebuild uses the same.
  adjustments: readonly MarketplacePayoutAdjustment[];
  party: { id: string; name: string; taxCode: string | null };
}

// The bank line follows the settlement and is free: in the settlement's legal entity, money in, equal to the net the settlement paid, not before the period began, and not tied to a payout or a
// bank voucher. `pendingToo` also refuses a line another proposal already names (asking for a payout; approving the proposal that names it is the point).
async function checkBankLine(ctx: QueryContext, line: StoredBankLine, legalEntityId: string, received: string, periodFrom: string, pendingToo: boolean): Promise<void> {
  if (line.legalEntityId !== legalEntityId) throw bankLineRefused(422, 'Dòng sao kê này thuộc pháp nhân khác với kỳ đối soát', { reason: 'ENTITY' });
  if (!new Decimal(line.amount).equals(new Decimal(received))) throw bankLineRefused(422, 'Số tiền của dòng sao kê phải đúng bằng số tiền ròng sàn trả của kỳ đối soát', { reason: 'AMOUNT' });
  if (line.date < periodFrom) throw bankLineRefused(422, 'Dòng sao kê này có trước kỳ đối soát nên không phải khoản sàn trả của kỳ', { reason: 'DATE' });
  const payout = await payoutOfBankLine(ctx, line.id, { reversedToo: true });
  if (payout?.state === 'posted' || (pendingToo && payout?.state === 'proposed')) throw bankLineRefused(409, 'Dòng sao kê này đã dùng cho một khoản sàn trả', { reason: 'PAYOUT' });
  const state = (await bankLineStates(ctx, [line.id])).get(line.id);
  if (state?.status === 'matched') throw bankLineRefused(409, `Dòng sao kê này đã có chứng từ ${state.code}`, { reason: 'MATCHED' });
  if (pendingToo && state?.status === 'proposed') throw bankLineRefused(409, 'Dòng sao kê này đã có chứng từ đang chờ duyệt', { reason: 'PROPOSED' });
}

// Everything the proposal and the posting share, read in the caller's context: the stored settlement and its lines, the posting that stands, the bank line, the entity's chart, the gate, and the
// platform's party. `lock` takes the locks (the platform's, which the settlement guards use, 20261126110000, and the bank line's) for the rest of the transaction.
async function buildPayout(ctx: QueryContext, maps: Maps, settlementId: string, bankLineId: string, lock: boolean, adjustments: readonly MarketplacePayoutAdjustment[] = []): Promise<Built> {
  const settlement = await ctx.trx
    .selectFrom('ludy_finance.channel_settlement')
    .select(['id', 'legal_entity_id', 'platform', 'period_start', 'period_end', 'reversal_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', settlementId)
    .executeTakeFirst();
  if (!settlement) throw new DomainError('MARKETPLACE_SETTLEMENT_NOT_FOUND', 404, 'Không tìm thấy kỳ đối soát này của sàn');
  const line = await findBankLine(ctx, bankLineId);
  if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
  const periodFrom = String(settlement.period_start).slice(0, 10);
  const periodTo = String(settlement.period_end).slice(0, 10);
  // The chart of the entity on the day the entry is dated (the day of the transfer), then the gate: the accountant has not confirmed the map, nothing is requested or posted.
  // Posting: the entity's books are locked first, so a switch of regime cannot commit between this read and the posting's commit.
  if (lock) await lockBooks(ctx, settlement.legal_entity_id);
  const regime = (await booksOn(ctx, settlement.legal_entity_id, line.date)).regime;
  // The early gate asks for the payout path (and the adjustment rows when a person classified lines); payoutProposal asks again for the household tax rows when the settlement posted tax lines.
  const map = requireConfirmedMarketplaceMap(regime, maps, payoutPaths(false, adjustments.length > 0));
  if (lock) {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`channel_settlement:${ctx.orgId}:${settlement.legal_entity_id}:${settlement.platform}`}, 0))`.execute(ctx.trx);
    await lockBankLine(ctx, line.id);
    if (!(await findBankLine(ctx, bankLineId))) {
      throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    }
  }
  if (settlement.reversal_of !== null) throw notPostable('Đây là bản đảo của một kỳ đối soát khác nên không ghi khoản sàn trả', { reason: 'REVERSAL' });
  const reversed = await ctx.trx.selectFrom('ludy_finance.channel_settlement').select('id').where('org_id', '=', ctx.orgId).where('reversal_of', '=', settlement.id).executeTakeFirst();
  if (reversed) throw notPostable('Kỳ đối soát này đã bị đảo nên không ghi khoản sàn trả', { reason: 'REVERSED' });
  // A payout before its settlement is posted is refused (Accounting PO decision 2026-11-13): there is no holding state, the settlement's posting comes first and stands. A settlement posts as one voucher
  // per month of delivery (#2516 rework, slice C1), all by one proposal in one transaction, so "posted" means the settlement has its vouchers and none is reversed; a settlement never posted, or with a month
  // reversed, is refused. The payout's own credit to 131 is built from the stored lines (their whole), which equals the sum of the months once they all stand.
  const posted = (await postingsOf(ctx, [settlement.id])).get(settlement.id) ?? [];
  if (!settlementPosted(posted)) {
    throw new DomainError('MARKETPLACE_PAYOUT_SETTLEMENT_NOT_POSTED', 409, 'Ghi sổ kỳ đối soát trước, rồi mới ghi khoản sàn trả', { settlementId: settlement.id });
  }
  const paid = await ctx.trx
    .selectFrom('ludy_finance.journal_voucher as j')
    .select('j.id')
    .where('j.org_id', '=', ctx.orgId)
    .where('j.payout_settlement_id', '=', settlement.id)
    .executeTakeFirst();
  // Any payout voucher counts, reversed or not, as the settlement's own posting does (the database holds one per settlement for good): a reversed payout is not posted again here, the accountant handles it.
  if (paid) throw new DomainError('MARKETPLACE_PAYOUT_POSTED', 409, 'Khoản sàn trả của kỳ đối soát này đã được ghi sổ');
  const lockedThrough = await periodLockedThrough(ctx, settlement.legal_entity_id);
  if (lockedThrough && line.date <= lockedThrough) {
    throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(line.date)}`, { lockedThrough, entryDate: line.date });
  }
  const lines = await ctx.trx
    .selectFrom('ludy_finance.channel_settlement_line')
    .select(['id', 'sales', 'seller_discount', 'commission', 'service_fee', 'payment_fee', 'shipping', 'tax_withheld', 'refund', 'other', 'net'])
    .where('org_id', '=', ctx.orgId)
    .where('settlement_id', '=', settlement.id)
    .execute();
  // A carrier compensation is for goods that were lost: an order whose goods came back to stock (a person's answer, or the old automatic return) cannot also have lost them, or the cost would be taken twice
  // (#4355). The order is checked, not the line: a settlement line carries the report's row key, which is not the order line's. Both the request and the approval build here, so both refuse.
  // A line that is not one of the settlement's is left to the adjustment check below (ADJUSTMENT_LINE), which comes first.
  const ownLines = new Set(lines.map((l) => String(l.id).toLowerCase()));
  const goodsBack = await goodsBackOnLines(
    ctx,
    adjustments.flatMap((a) => (a.kind === 'carrier_compensation' && ownLines.has(a.lineId.toLowerCase()) ? [a.lineId.toLowerCase()] : [])),
  );
  if (goodsBack !== null) {
    throw new DomainError('MARKETPLACE_PAYOUT_GOODS_BACK', 409, 'Hàng của đơn này đã được nhập lại kho nên không thể phân loại là hãng vận chuyển bồi thường hàng mất', { lineId: goodsBack });
  }
  // A household's withheld tax is the settlement's 3331 and 3335; only a seller that is no household can have tax withheld by mistake (#4303 S4).
  const entity = await ctx.trx.selectFrom('ludy_kernel.legal_entity').select('kind').where('org_id', '=', ctx.orgId).where('id', '=', settlement.legal_entity_id).executeTakeFirst();
  // No row is no answer: never read as "not a household" (that would open the tax-withheld-by-mistake classification).
  if (!entity) throw notPostable('Không tìm thấy pháp nhân của kỳ đối soát', { reason: 'ENTITY' });
  // The settlement's posting created the platform's party and its link, so a settlement whose posting stands has one; without it the stored books are not as the posting left them.
  const link = await ctx.trx
    .selectFrom('ludy_finance.marketplace_party as m')
    .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'm.org_id').onRef('p.id', '=', 'm.party_id'))
    .select(['p.id', 'p.name', 'p.tax_code'])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.legal_entity_id', '=', settlement.legal_entity_id)
    .where('m.platform', '=', settlement.platform)
    .executeTakeFirst();
  if (!link) throw notPostable('Không tìm thấy đối tượng của sàn mà kỳ đối soát đã tạo khi ghi sổ', { reason: 'PARTY' });
  // The tax the settlement's vouchers credited to 3331 and 3335 (a household seller): the payout debits exactly that, or none when it credited none.
  const taxPosted = await postedSettlementTax(ctx, settlement.id, map.vatPayable.code, map.pitPayable.code, map.outputVat.code);
  const proposal = payoutProposal(
    {
      regime: map.regime,
      taxSplit: money(taxPosted.vat).plus(money(taxPosted.pit)).isZero() ? null : taxPosted,
      platform: platformPartyName(settlement.platform),
      periodFrom,
      periodTo,
      partyId: link.id,
      cashAccount: line.bankAccount,
      adjustments,
      household: entity.kind === 'household',
      lines: lines.map((l) => ({
        id: l.id,
        sales: l.sales,
        sellerDiscount: l.seller_discount,
        commission: l.commission,
        serviceFee: l.service_fee,
        paymentFee: l.payment_fee,
        shipping: l.shipping,
        taxWithheld: l.tax_withheld,
        refund: l.refund,
        other: l.other,
        net: l.net,
      })),
    },
    maps,
  );
  for (const [what, value] of [['receivable', proposal.receivable], ['received', proposal.received], ['fees', proposal.fees], ['taxWithheld', proposal.taxWithheld], ['total', proposal.total]] as const) wholeDong(what, value);
  for (const l of proposal.lines) {
    wholeDong('debit', l.debit);
    wholeDong('credit', l.credit);
  }
  await checkBankLine(ctx, line, settlement.legal_entity_id, proposal.received, periodFrom, !lock);
  return {
    settlementId: settlement.id,
    legalEntityId: settlement.legal_entity_id,
    platform: settlement.platform,
    bankLineId: line.id,
    periodFrom,
    periodTo,
    date: line.date,
    proposal,
    receivable: map.receivable.code,
    feePayable: map.feePayable.code,
    otherReceivable: map.otherReceivable.code,
    adjustments,
    party: { id: link.id, name: link.name, taxCode: link.tax_code },
  };
}

// The proposal of a built payout: lines as the voucher holds them, the 131 and 331 lines naming the platform's party.
function proposalPayload(built: Built): MarketplacePayoutProposal {
  const { proposal } = built;
  return zMarketplacePayoutProposal.parse({
    date: built.date,
    description: proposal.description,
    lines: proposal.lines.map((l) => ({
      account: l.account,
      party: l.account === built.receivable || l.account === built.feePayable || (l.account === built.otherReceivable && l.debit !== '0') ? { id: built.party.id, name: built.party.name, taxCode: built.party.taxCode } : null,
      debit: l.debit,
      credit: l.credit,
      memo: l.memo,
    })),
    total: proposal.total,
    legalEntityId: built.legalEntityId,
    settlementId: built.settlementId,
    bankLineId: built.bankLineId,
    platform: built.platform,
    periodFrom: built.periodFrom,
    periodTo: built.periodTo,
    received: proposal.received,
    fees: proposal.fees,
    taxWithheld: proposal.taxWithheld,
    adjustments: [...built.adjustments],
  });
}

// What a stored proposal holds that the settlement and the bank line, rebuilt now, do not: the first difference, or null when they are the same. A line naming a party must be the line the rebuilt one
// names, with the party the link holds now; the other lines name none.
export function payoutProposalMismatch(stored: MarketplacePayoutProposal, built: MarketplacePayoutProposal): string | null {
  if (stored.settlementId.toLowerCase() !== built.settlementId.toLowerCase()) return 'settlementId';
  if (stored.bankLineId.toLowerCase() !== built.bankLineId.toLowerCase()) return 'bankLineId';
  if (!stored.legalEntityId || stored.legalEntityId.toLowerCase() !== built.legalEntityId?.toLowerCase()) return 'legalEntityId';
  if (stored.platform !== built.platform) return 'platform';
  if (stored.periodFrom !== built.periodFrom || stored.periodTo !== built.periodTo || stored.date !== built.date) return 'period';
  if (stored.description !== built.description) return 'description';
  for (const key of ['received', 'fees', 'taxWithheld', 'total'] as const) if (!money(stored[key]).equals(money(built[key]))) return key;
  if (stored.lines.length !== built.lines.length) return 'lines';
  for (const [i, line] of built.lines.entries()) {
    const have = stored.lines[i];
    if (!have || have.account !== line.account || !money(have.debit).equals(money(line.debit)) || !money(have.credit).equals(money(line.credit)) || (have.memo ?? '') !== (line.memo ?? '')) return 'lines';
    if ((have.party === null) !== (line.party === null) || (have.party !== null && line.party !== null && have.party.id.toLowerCase() !== line.party.id.toLowerCase())) return 'party';
  }
  return null;
}

// One pending payout proposal per settlement at a time (#3214 note 5): serialized per org and settlement so concurrent requests with different bank lines of the same amount cannot both pass.
// Reads posted voucher and pending proposal in one statement snapshot so a concurrent approval committing between checks cannot slip through under READ COMMITTED.
async function refusePendingSettlementPayout(ctx: QueryContext, settlementId: string): Promise<void> {
  const id = settlementId.toLowerCase();
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${MARKETPLACE_PAYOUT_COMMAND}:prepare:${ctx.orgId}:${id}`}, 0))`.execute(ctx.trx);
  const { rows } = await sql<{ kind: 'posted' | 'pending'; id: string }>`
    (
      SELECT 'posted'::text AS kind, j.id::text AS id
      FROM ludy_finance.journal_voucher j
      WHERE j.org_id = ${ctx.orgId}::uuid AND j.payout_settlement_id = ${id}::uuid
      LIMIT 1
    )
    UNION ALL
    (
      SELECT 'pending'::text AS kind, p.id::text AS id
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.command = ${MARKETPLACE_PAYOUT_COMMAND}
        AND p.status = 'pending'
        AND pg_catalog.lower(p.payload->>'settlementId') = ${id}
      ORDER BY p.created_at, p.id
      LIMIT 1
    )
    LIMIT 1
  `.execute(ctx.trx);
  const hit = rows[0];
  if (hit?.kind === 'posted') {
    throw new DomainError('MARKETPLACE_PAYOUT_POSTED', 409, 'Khoản sàn trả của kỳ đối soát này đã được ghi sổ');
  }
  if (hit?.kind === 'pending') {
    throw new DomainError(
      'MARKETPLACE_PAYOUT_PENDING',
      409,
      'Khoản sàn trả của kỳ đối soát này đã có đề xuất đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó',
      { proposalId: hit.id },
    );
  }
}

// The commands over a set of account maps. A test passes its own with a confirmed map; the shipped set is made from MARKETPLACE_POSTING_MAPS.
export function createMarketplacePayoutCommands(options: { maps?: Maps } = {}) {
  const maps = options.maps ?? MARKETPLACE_POSTING_MAPS;

  const prepare = defineCommand({
    name: 'finance.marketplace_payout.prepare',
    input: zMarketplacePayoutRequest,
    risk: 'R1',
    sideEffect: 'internal',
    access: REQUESTERS,
    writes: [],
    handler: async (ctx, input) => {
      if ((await orgBookCurrency(ctx)) !== 'VND') {
        throw new DomainError('MARKETPLACE_REQUIRES_VND', 422, 'Hạch toán tiền sàn trả hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND');
      }
      const built = await buildPayout(ctx, maps, input.settlementId, input.bankLineId, false, input.adjustments ?? []);
      await assertUsableAccounts(ctx, built.proposal.lines.map((l) => l.account), { legalEntityId: built.legalEntityId, date: built.date });
      await refusePendingSettlementPayout(ctx, built.settlementId);
      const payload = proposalPayload(built);
      return { kind: JOURNAL_VOUCHER_KIND, command: MARKETPLACE_PAYOUT_COMMAND, title: journalVoucherTitle(payload), payload: await stampBooks(ctx, payload) };
    },
  });

  const record = defineCommand({
    // A literal, not the shared constant: the job-egress analyzer reads a command's name from the source (the contract's MARKETPLACE_PAYOUT_COMMAND equals it).
    name: 'finance.marketplace_payout.record',
    input: z.object({ payload: zMarketplacePayoutProposal, acceptFailedChecks: z.boolean().default(false) }),
    risk: 'R3',
    sideEffect: 'financial',
    access: 'proposal',
    proposalKind: JOURNAL_VOUCHER_KIND,
    handler: async (ctx, { payload }) => {
      if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
      if ((await orgBookCurrency(ctx)) !== 'VND') {
        throw new DomainError('MARKETPLACE_REQUIRES_VND', 422, 'Hạch toán tiền sàn trả hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND');
      }
      // The entry is built again from the stored settlement and bank line, in the approver's context, and the stored proposal must equal it: a proposal row not written by the preparer (raw SQL) cannot
      // post lines the settlement does not hold, nor into another entity, nor settle a line the transfer does not match.
      // The stored classification is an input, so it is not compared with itself: buildPayout checks it against the stored lines again (exact amounts, one kind per line, no household), and the entry it builds is
      // compared line by line with the stored one below, so a changed cost, amount or kind that no longer yields the stored lines is refused.
      const built = await buildPayout(ctx, maps, payload.settlementId, payload.bankLineId, true, payload.adjustments);
      const rebuilt = proposalPayload(built);
      // The books the proposal was prepared under (stamped when they are not TT133 2026.1) are held before anything is compared with them (#5320).
      await refuseChangedBooksFirst(ctx, { date: rebuilt.date, legalEntityId: rebuilt.legalEntityId, regime: payload.regime, chartVersion: payload.chartVersion }, rebuilt.lines.map((l) => l.account));
      const wrong = payoutProposalMismatch(payload, rebuilt);
      if (wrong) throw mismatch(wrong);
      const voucher: JournalVoucherProposal = { date: rebuilt.date, description: rebuilt.description, lines: rebuilt.lines, total: rebuilt.total, legalEntityId: rebuilt.legalEntityId, regime: payload.regime, chartVersion: payload.chartVersion };
      // The shape, the accounts and the parties checked as any voucher's, the parties read FOR SHARE so they stay as read until commit.
      await checkJournalVoucherLines(ctx, voucher.lines.map((l) => ({ account: l.account, partyId: l.party?.id ?? null, debit: l.debit, credit: l.credit })), true, { legalEntityId: voucher.legalEntityId, date: voucher.date });
      return postJournalVoucher(ctx, voucher, null, null, null, null, null, { settlementId: built.settlementId, bankLineId: built.bankLineId });
    },
  });

  return { prepare, record, commands: [prepare, record] };
}

export const marketplacePayoutCommands = createMarketplacePayoutCommands().commands;
