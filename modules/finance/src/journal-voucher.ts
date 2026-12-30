// General journal vouchers (issue #888): phiếu kế toán khác, NVK. A voucher is a posting, so it follows the rules of
// every posting (plan §4.7: R3, P10 four-eyes, P11 fresh MFA, P12 eligible approvers):
// - finance.journal_voucher.prepare: a user enters a voucher through kernel.proposal.request, which runs this to check
//   it and build the proposal (each party as found, the total). It writes nothing. Owners, admins and members may ask.
// - finance.journal_voucher.record: runs only through kernel.proposal.approve, on the stored payload. It checks
//   everything again, inserts the voucher (the database numbers it from the kernel's series per legal
//   entity and year, NVK00001 ..., 20261103030000) and, in the same transaction,
//   posts its journal entry through the posting path, linked by source_type 'finance.journal_voucher'. The database
//   checks at commit (a deferred constraint trigger, 20261023150000) that the voucher has that entry, on its date.
// A voucher is corrected by reversing its entry (finance.journal.reverse); it keeps its number.
import { sql } from 'kysely';
import { adInvoicePostingVoucherRequest } from './ad-invoice-posting.ts';
import { z } from 'zod';
import {
  INVENTORY_PROVISION_TAG_PREFIX,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  inventoryProvisionKey,
  journalVoucherCode,
  zJournalVoucherProposal,
  zCarryResultProposalRequest,
  zVatOffsetProposalRequest,
  zFctProposalRequest,
  zCitProposalRequest,
  zCitTrueUpRequest,
  zAdInvoicePostingRequest,
  zJournalVoucherRequest,
  zSurplusResolutionRequest,
  type JournalVoucherProposal,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { journalIsBalanced, money } from '@ludy/l10n-vn';
import { refuseChangedBooks, refuseChangedBooksFirst, stampBooks } from './books-stamp.ts';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { assertUsableAccounts } from './accounts.ts';
import { autoCloseDocumentRequestsForBankLines } from './document-request.ts';
import { booksOn, lockBooks, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { canonical } from './domain/money.ts';
import { checkCitPriorVoucher, checkCitVoucher, citTrueUpVoucherRequest, citVoucherRequest, lockCitYearClosing, refuseSecondCitEntry } from './cit-proposal.ts';
import { carryResultVoucherRequest, checkCarryResultVoucher, lockCarryResultTaxProfile, refuseSecondCarryResult } from './carry-result.ts';
import { checkVatOffsetVoucher, refuseSecondVatOffset, vatOffsetKeyReserved, vatOffsetVoucherRequest } from './vat-offset.ts';
import { refuseSecondFctEntry, FCT_KEY_PREFIX, checkFctVoucher, fctKeyReserved, fctVoucherRequest, markFctAssessmentPosted } from './fct.ts';
import { refuseSecondBadDebtProvision } from './bad-debt-provision-entry.ts';
import { consumeCustomsGrant, customsKeyReserved, refuseSecondCustomsEntry } from './customs.ts';
import { checkOverheadAllocationAtApproval, consumeOverheadAllocationGrant, overheadKeyReserved, refuseSecondOverheadAllocation } from './costing-overhead.ts';
import { refuseSecondFxRevaluation } from './fx-revaluation-entry.ts';
import { VAT_OFFSET_KEY_PREFIX } from './domain/vat-offset.ts';
import {
  JOURNAL_VOUCHER_LABEL,
  JOURNAL_VOUCHER_SOURCE,
  buildJournalVoucherJournal,
  journalVoucherEntryDescription,
  journalVoucherProblems,
  journalVoucherTitle,
  journalVoucherTotal,
  type JournalVoucherProblem,
} from './domain/journal-voucher.ts';
import { postNewEntry } from './ledger.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { refuseSecondFeeAccrual } from './marketplace-fee-accrual-guard.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { checkSurplusVoucher, surplusVoucherRequest } from './stock-surplus.ts';
import { consumeFixedAssetEndGrant, lockFixedAssetDepreciation, prepareFixedAssetDisposalApproval, recordFixedAssetDisposalLink } from './fixed-asset-disposal.ts';
import {
  POS_PREVIEW_TAG_PREFIX,
  consumePosPreviewProposalGrant,
  posPreviewTagReserved,
  refuseSecondPosPreviewProposal,
  verifyPosPreviewConnectionCurrent,
} from './pos-preview-proposal.ts';

const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const INVENTORY_PROVISION_TAG_RE = /\[DPHTK:((?:20\d{2}|2100)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\]/i;
const INVENTORY_PROVISION_ACCOUNT = '2294';

function parseInventoryProvisionKey(description: string): string | null {
  if (!description.toUpperCase().includes(INVENTORY_PROVISION_TAG_PREFIX)) return null;
  const match = INVENTORY_PROVISION_TAG_RE.exec(description);
  return match?.[1] ?? null;
}

/**
 * Serializes and guards `[DPHTK:<YYYY-MM-DD>]` TT 48 inventory provision vouchers on both
 * proposal creation (`prepare`) and approval (`record`):
 * - Acquires a scoped transaction advisory lock per `(orgId, legalEntityId, asOf)`.
 * - Refuses (409 `DUPLICATE_PROVISION_PROPOSAL`) if a non-reversed `journal_entry` or another
 *   `pending`/`approved` `finance.journal_voucher.record` proposal already carries `[DPHTK:<asOf>]`.
 * - When reversing TK 2294 (net debit > 0 on `2294%`), refuses (409 `INVENTORY_PROVISION_REVERSAL_EXCEEDS_BALANCE`)
 *   if the current TK 2294 credit balance as of `voucherDate` is smaller than the requested debit.
 */
export async function refuseSecondInventoryProvision(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  description: string,
  voucherDate: string,
  lines: ReadonlyArray<{ account: string; debit: string; credit: string }>,
  ownProposalId?: string,
): Promise<void> {
  const asOf = parseInventoryProvisionKey(description);
  if (asOf === null) return;
  const tag = inventoryProvisionKey(asOf);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_dphtk:${ctx.orgId}:${legalEntityId}:${asOf}`}, 0))`.execute(
    ctx.trx,
  );

  const standingEntry = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', sql<string>`e.entry_date::text`.as('entry_date')])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.reverses_entry_id', 'is', null)
    .where(
      sql<boolean>`pg_catalog.strpos(pg_catalog.lower(COALESCE(e.description, '')), pg_catalog.lower(${tag})) > 0`,
    )
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`,
    )
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .executeTakeFirst();
  if (standingEntry) {
    throw new DomainError(
      'DUPLICATE_PROVISION_PROPOSAL',
      409,
      `Đã có bút toán dự phòng giảm giá hàng tồn kho ${tag} còn hiệu lực trong sổ: hãy đảo bút toán cũ trước khi lập bút toán mới`,
      { entryId: standingEntry.id, asOf },
    );
  }

  let pendingQuery = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(
      sql<boolean>`pg_catalog.strpos(pg_catalog.lower(COALESCE(payload ->> 'description', '')), pg_catalog.lower(${tag})) > 0`,
    )
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) pendingQuery = pendingQuery.where('id', '<>', ownProposalId);
  const existingProposal = await pendingQuery.executeTakeFirst();
  if (existingProposal) {
    throw new DomainError(
      'DUPLICATE_PROVISION_PROPOSAL',
      409,
      `Đã có đề xuất bút toán dự phòng giảm giá hàng tồn kho ${tag} đang chờ duyệt: hãy duyệt hoặc từ chối đề xuất đó trước`,
      { proposalId: existingProposal.id, asOf },
    );
  }

  const provisionBooks = await booksOn(ctx, legalEntityId, voucherDate);
  const provisionRegime = regimeOf(provisionBooks);
  const provisionAccount = isInternationalRegime(provisionRegime)
    ? accountFor(provisionRegime, 'inventory_provision')
    : INVENTORY_PROVISION_ACCOUNT;
  let netDebit2294 = money('0');
  for (const l of lines) {
    if (l.account === provisionAccount || l.account.startsWith(provisionAccount)) {
      netDebit2294 = netDebit2294.plus(money(l.debit)).minus(money(l.credit));
    }
  }
  if (netDebit2294.greaterThan(0)) {
    const { rows } = await sql<{ bal: string }>`
      SELECT COALESCE(pg_catalog.sum(l.credit - l.debit), 0)::text AS bal
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j
        ON j.org_id = l.org_id AND j.id = l.entry_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${legalEntityId}::uuid
        AND j.entry_date <= ${voucherDate}::date
        AND ${prefixConditionSql(sql.ref('l.account_code'), provisionAccount)}`.execute(ctx.trx);
    const availableBalance2294 = money(rows[0]?.bal ?? '0');
    if (availableBalance2294.lessThan(netDebit2294)) {
      throw new DomainError(
        'INVENTORY_PROVISION_REVERSAL_EXCEEDS_BALANCE',
        409,
        `Số tiền hoàn nhập dự phòng TK 2294 (${canonical(netDebit2294)}) vượt quá số dư Có hiện có tại ngày ${voucherDate} (${canonical(availableBalance2294)})`,
        {
          asOf,
          voucherDate,
          requestedDebit2294: canonical(netDebit2294),
          availableBalance2294: canonical(availableBalance2294),
        },
      );
    }
  }
}

const PROBLEM_MESSAGES: Record<JournalVoucherProblem, string> = {
  LINE_SIDE: 'Mỗi dòng ghi một bên: Nợ hoặc Có, số tiền lớn hơn 0',
  UNBALANCED: 'Tổng phát sinh Nợ và tổng phát sinh Có phải bằng nhau',
  PARTY_REQUIRED: 'Dòng hạch toán vào 131 hoặc 331 cần chọn đối tượng (khách hàng hoặc nhà cung cấp)',
  TOTAL_TOO_LARGE: 'Tổng số tiền vượt quá giới hạn cho phép',
};

// Every check of a voucher, when it is asked for and again when it is posted: its shape, its accounts (in the chart of the legal entity's books on the voucher's date, and in use) and its parties (found in the org; read
// FOR SHARE when posting, so they stay as read until commit). `entry` is the voucher's entity (left out: the default, as when it is posted) and date (#1403); a call without it checks against the org's TT133 chart.
export async function checkJournalVoucherLines(
  ctx: QueryContext,
  lines: ReadonlyArray<{ account: string; partyId: string | null; debit: string; credit: string }>,
  lock: boolean,
  entry?: { legalEntityId: string | null | undefined; date: string },
) {
  const bookCurrency = await orgBookCurrency(ctx);
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    assertBookAmount(l.debit, bookCurrency, { lineNo: i + 1, account: l.account });
    assertBookAmount(l.credit, bookCurrency, { lineNo: i + 1, account: l.account });
  }
  const books = entry ? { legalEntityId: await resolveLegalEntity(ctx, entry.legalEntityId), date: entry.date } : undefined;
  // Posting (lock): the entity's books are locked before the first read of them, so a switch of regime cannot commit between this check and the posting's commit.
  if (lock && books) await lockBooks(ctx, books.legalEntityId);
  const activeBooks = books ? await booksOn(ctx, books.legalEntityId, books.date) : undefined;
  const problems = journalVoucherProblems(lines, activeBooks ? regimeOf(activeBooks) : undefined);
  const first = problems[0];
  if (first) throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, PROBLEM_MESSAGES[first], { problems });
  await assertUsableAccounts(ctx, lines.map((l) => l.account), books);
  const ids = [...new Set(lines.flatMap((l) => (l.partyId ? [l.partyId] : [])))];
  const parties = new Map<string, { id: string; name: string; tax_code: string | null }>();
  if (ids.length > 0) {
    let query = ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name', 'tax_code']).where('org_id', '=', ctx.orgId).where('id', 'in', ids);
    if (lock) query = query.forShare();
    for (const p of await query.execute()) parties.set(p.id, p);
  }
  if (parties.size !== ids.length) throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng đã chọn; hãy chọn lại');
  return parties;
}

export const prepareJournalVoucher = defineCommand({
  name: 'finance.journal_voucher.prepare',
  // A voucher as entered, or the resolution of the surplus of a count (#3712 slice 2a): that one names a count and an account, and the lines come from the books (stock-surplus.ts); or the year-end CIT entry (#6710 slice 2):
  // that one names a year, and the lines and the amount come from the books (cit-proposal.ts); or a prior-year CIT true-up (#6774); or carrying last year's retained earnings from 4212 to 4211 (#6765): that one names the closed year (carry-result.ts); or the period-end offset of the input VAT against the output VAT (#6766): that one names the filed period (vat-offset.ts).
  input: z.union([
    zJournalVoucherRequest.extend({ fixedAssetEnd: z.never().optional() }),
    zSurplusResolutionRequest,
    zCitProposalRequest,
    zCitTrueUpRequest,
    zCarryResultProposalRequest,
    zVatOffsetProposalRequest,
    zFctProposalRequest,
    zAdInvoicePostingRequest,
  ]),
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, raw) => {
    let input: JournalVoucherRequest;
    let surplusCountId: string | null = null;
    let adInvoicePostingId: string | null = null;
    let plainRequest = false;
    if ('surplus' in raw) {
      const asked = await surplusVoucherRequest(ctx, raw);
      input = asked.request;
      surplusCountId = asked.surplusCountId;
    } else if ('cit' in raw) {
      input = await citVoucherRequest(ctx, raw);
    } else if ('citTrueUp' in raw) {
      input = await citTrueUpVoucherRequest(ctx, raw);
    } else if ('carryResult' in raw) {
      input = await carryResultVoucherRequest(ctx, raw);
    } else if ('vatOffset' in raw) {
      input = await vatOffsetVoucherRequest(ctx, raw);
    } else if ('fct' in raw) {
      input = await fctVoucherRequest(ctx, raw);
    } else if ('adInvoicePosting' in raw) {
      input = await adInvoicePostingVoucherRequest(ctx, raw);
      adInvoicePostingId = raw.adInvoicePosting.adInvoiceId;
    } else {
      // The offset's tag is the proposal's own (#6838): a voucher typed by hand with it is refused now, not only at approval, so it cannot wait in the Inbox and block the real request.
      if (raw.description.includes(VAT_OFFSET_KEY_PREFIX)) throw vatOffsetKeyReserved();
      if (raw.description.toLowerCase().includes(FCT_KEY_PREFIX)) throw fctKeyReserved();
      input = raw;
      plainRequest = true;
    }
    const lines = input.lines.map((l) => ({ ...l, partyId: l.partyId ?? null }));
    const parties = await checkJournalVoucherLines(ctx, lines, false, { legalEntityId: input.legalEntityId, date: input.date });
    // The legal entity whose books the voucher goes to (#1280), stored with the proposal so the approver posts it there.
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    // A month-end accrual of platform fees (a key in the description, slice F of #2516): one standing at a time, one waiting per platform and month.
    await refuseSecondFeeAccrual(ctx, legalEntityId, input.description);
    // The year-end CIT entry (a key in the description, #6710): one standing at a time, one waiting per entity and year.
    await refuseSecondCitEntry(ctx, legalEntityId, input.description);
    // Carrying 4212 to 4211 at the start of the new fiscal year (#6765): one standing at a time, one waiting per entity and year.
    await refuseSecondCarryResult(ctx, legalEntityId, input.description);
    // The period-end VAT offset (#6766): one standing at a time, one waiting per entity and period.
    await refuseSecondVatOffset(ctx, legalEntityId, input.description);
    // Foreign Contractor Tax assessment posting (#8573 FCT-1): one standing or pending proposal per assessment.
    await refuseSecondFctEntry(ctx, legalEntityId, input.description);
    // VNACCS customs proposal guard (#13836): reserve [CUSTOMS:...] for finance.customs.stage_proposal via transaction-local grant.
    if (plainRequest && input.description.includes('[CUSTOMS:')) {
      await consumeCustomsGrant(ctx, legalEntityId, input.description);
    } else if (!plainRequest && input.description.includes('[CUSTOMS:')) {
      throw customsKeyReserved();
    }
    await refuseSecondCustomsEntry(ctx, legalEntityId, input.description);
    // The year-end revaluation of foreign-currency balances (#6934): one standing at a time, one waiting per entity and reporting date.
    await refuseSecondFxRevaluation(ctx, legalEntityId, input.description);
    // The year-end bad-debt provision entry (#8159): one standing at a time, one waiting per entity and reporting date.
    await refuseSecondBadDebtProvision(ctx, legalEntityId, input.description);
    // Inventory provision entry ([DPHTK:<asOf>], #11094 / #11231): one standing or pending per entity and asOf date, plus TK 2294 reversal balance check.
    await refuseSecondInventoryProvision(ctx, legalEntityId, input.description, input.date, lines);
    // Overhead allocation entry ([OHA:<YYYY-MM>:<digest>], #13358): reserved for finance.costing.overhead_propose via transaction-local grant; one standing or pending per entity and month.
    if (plainRequest && input.description.toUpperCase().includes('[OHA:')) {
      await consumeOverheadAllocationGrant(ctx, legalEntityId, input.description, input.date);
    } else if (!plainRequest && input.description.toUpperCase().includes('[OHA:')) {
      throw overheadKeyReserved();
    }
    await refuseSecondOverheadAllocation(ctx, legalEntityId, input.description);
    // POS preview draft voucher proposal ([POS-PREVIEW:<shopKey>:<YYYY-MM>], Wave 41-3 #14018): reserved via exact-payload single-use grant; one active/standing proposal per shop and period.
    if (plainRequest && input.description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) {
      const grant = consumePosPreviewProposalGrant(ctx, { date: input.date, description: input.description, legalEntityId, lines }, legalEntityId);
      if (grant) {
        await verifyPosPreviewConnectionCurrent(ctx, grant);
      }
    } else if (!plainRequest && input.description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) {
      throw posPreviewTagReserved();
    }
    await refuseSecondPosPreviewProposal(ctx, input.description);
    // A month already locked (in that entity) is refused now, while the user is still on the form; the posting guard
    // refuses it again when the proposal is approved, with a lock made since.
    const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
    if (lockedThrough && input.date <= lockedThrough) {
      throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(input.date)}`, {
        lockedThrough,
        entryDate: input.date,
      });
    }
    const fixedAssetEnd = plainRequest && ctx.actor.type === 'user' ? await consumeFixedAssetEndGrant(ctx, ctx.orgId, ctx.actor.userId, legalEntityId) : null;
    const built: JournalVoucherProposal = {
      date: input.date,
      description: input.description.trim(),
      lines: lines.map((l) => {
        const party = l.partyId ? parties.get(l.partyId) : undefined;
        return {
          account: l.account,
          party: party ? { id: party.id, name: party.name, taxCode: party.tax_code } : null,
          debit: l.debit.replace(/^0+(?=\d)/, ''),
          credit: l.credit.replace(/^0+(?=\d)/, ''),
          ...(l.memo?.trim() ? { memo: l.memo.trim() } : {}),
          ...(l.costObject ? { costObject: l.costObject } : {}),
        };
      }),
      total: journalVoucherTotal(lines),
      legalEntityId,
      ...(surplusCountId === null ? {} : { surplusCountId }),
      ...(adInvoicePostingId === null ? {} : { adInvoicePosting: { adInvoiceId: adInvoicePostingId } }),
      ...(fixedAssetEnd === null ? {} : { fixedAssetEnd }),
    };
    // The payload is stored as the proposal and parsed again with this schema when it is approved. One the schema
    // refuses (a party whose stored name is longer than a voucher holds, say) could never be approved, so it is
    // refused now.
    const parsed = zJournalVoucherProposal.safeParse(built);
    if (!parsed.success) {
      throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, 'Không lập được phiếu kế toán từ dữ liệu này; hãy kiểm tra lại đối tượng và các dòng hạch toán', {
        problems: ['PROPOSAL_INVALID'],
        fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
      });
    }
    const payload = parsed.data;
    const bookCurrency = await orgBookCurrency(ctx);
    // The prior-year true-up tag is the form's alone: a voucher typed with it is refused now and again at the approval.
    await checkCitPriorVoucher(ctx, payload);
    return { kind: JOURNAL_VOUCHER_KIND, command: JOURNAL_VOUCHER_COMMAND, title: journalVoucherTitle(payload, bookCurrency), payload: await stampBooks(ctx, payload) };
  },
});

// Inserts the voucher (the database numbers it) and posts its entry, in the command's transaction: the approval of a
// general journal voucher, of a year-end closing (year-closing.ts, closingYear set) and of the close of a month of stock (stock-close.ts, stockClosingMonth set) and of a count of stock (stock-count.ts, stockCountId set). The payload has been checked.
// The voucher is numbered and posted in the payload's legal entity (#1280), resolved again for the approver (absent on
// a proposal made before #1280: the entity resolved for the approver).
export async function postJournalVoucher(
  ctx: CommandContext,
  payload: JournalVoucherProposal,
  closingYear: number | null = null,
  stockClosingMonth: string | null = null,
  stockCountId: string | null = null,
  payrollRunId: string | null = null,
  settlementId: string | null = null,
  payout: { settlementId: string; bankLineId: string } | null = null,
  feeDocumentId: string | null = null,
  settlementMonth: string | null = null,
  surplusCountId: string | null = null,
) {
  if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
  const bookCurrency = await orgBookCurrency(ctx);
  for (let i = 0; i < payload.lines.length; i += 1) {
    const l = payload.lines[i]!;
    assertBookAmount(l.debit, bookCurrency, { lineNo: i + 1, account: l.account });
    assertBookAmount(l.credit, bookCurrency, { lineNo: i + 1, account: l.account });
  }
  const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
  // Posting: the books are locked, and a voucher prepared under other books than those on its date is refused (books-stamp.ts).
  await lockBooks(ctx, legalEntityId);
  await refuseChangedBooks(ctx, payload, legalEntityId, payload.lines.map((l) => l.account));
  const total = journalVoucherTotal(payload.lines);
  const journal = buildJournalVoucherJournal(payload);
  if (!journalIsBalanced(journal)) throw new DomainError('UNBALANCED', 422, 'Bút toán không cân');
  const voucher = await ctx.trx
    .insertInto('ludy_finance.journal_voucher')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: legalEntityId,
      voucher_date: payload.date,
      description: payload.description,
      proposal_id: ctx.proposalId,
      closing_year: closingYear,
      // The columns of a close and of a count are written only for one, so a database before their migrations (the tests that start there) takes any other voucher.
      ...(stockClosingMonth === null ? {} : { stock_closing_month: `${stockClosingMonth}-01` }),
      ...(stockCountId === null ? {} : { stock_count_id: stockCountId }),
      // The column of a pay run's posting is written only for one, as the others.
      ...(payrollRunId === null ? {} : { payroll_run_id: payrollRunId }),
      // The column of a marketplace settlement's posting is written only for one, as the others.
      ...(settlementId === null ? {} : { settlement_id: settlementId }),
      // A settlement's posting is one voucher per month of delivery (YYYY-MM), stored as the first day of the month.
      ...(settlementMonth === null ? {} : { settlement_month: `${settlementMonth}-01` }),
      // The columns of a platform payout's posting are written only for one, as the others.
      ...(payout === null ? {} : { payout_settlement_id: payout.settlementId, payout_bank_line_id: payout.bankLineId }),
      // The column of a marketplace fee clearing is written only for one, as the others.
      ...(feeDocumentId === null ? {} : { fee_document_id: feeDocumentId }),
      // The column of the resolution of a count's surplus is written only for one, as the others.
      ...(surplusCountId === null ? {} : { surplus_count_id: surplusCountId }),
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
    })
    .returning(['id', 'number'])
    .executeTakeFirstOrThrow();
  const code = journalVoucherCode(voucher.number);
  const journalEntryId = await postNewEntry(ctx, {
    entryDate: payload.date,
    description: journalVoucherEntryDescription(code, payload.description),
    sourceType: JOURNAL_VOUCHER_SOURCE,
    sourceId: voucher.id,
    legalEntityId,
    beforeOpening: 'later_date',
    lines: journal.map((j, i) => {
      const costObject = payload.lines[i]?.costObject ?? null;
      return {
        lineNo: j.lineNo,
        accountCode: j.accountCode,
        debit: j.debit,
        credit: j.credit,
        partyId: payload.lines[i]?.party?.id ?? null,
        memo: j.memo,
        ...(costObject ? { costObject } : {}),
      };
    }),
  });
  if (payout?.bankLineId) {
    await autoCloseDocumentRequestsForBankLines(ctx.trx, ctx.orgId, [payout.bankLineId]);
  }
  ctx.audit({ number: voucher.number, total, lines: payload.lines.length, legal_entity_id: legalEntityId, ...(closingYear ? { closingYear } : {}), ...(stockClosingMonth ? { stockClosingMonth } : {}), ...(stockCountId ? { stockCountId } : {}), ...(payrollRunId ? { payrollRunId } : {}), ...(settlementId ? { settlementId } : {}), ...(payout ? { payoutSettlementId: payout.settlementId, bankLineId: payout.bankLineId } : {}), ...(feeDocumentId ? { feeDocumentId } : {}) });
  await ctx.activity('finance.journal_voucher', voucher.id, 'journal_voucher.recorded', `Ghi sổ ${JOURNAL_VOUCHER_LABEL.toLowerCase()} ${code}`);
  await ctx.emit('finance.journal_voucher.recorded', { voucherId: voucher.id, journalEntryId, number: voucher.number });
  return { voucherId: voucher.id, journalEntryId, code };
}

export const recordJournalVoucher = defineCommand({
  name: JOURNAL_VOUCHER_COMMAND,
  input: z.object({ payload: zJournalVoucherProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: JOURNAL_VOUCHER_KIND,
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const lines = payload.lines.map((l) => ({ account: l.account, partyId: l.party?.id ?? null, debit: l.debit, credit: l.credit }));
    // Global lock order for carry-result approvals (#6765): tax_profile -> period_lock -> carry_result, matching set_books_regime / revert_books_regime and recordYearClosing to prevent AB-BA deadlocks.
    await lockCarryResultTaxProfile(ctx, payload.description);
    // Global lock order for CIT / prior-year CIT approvals (#8547): tax_profile -> year_closing -> period_lock -> cit_entry, matching recordYearClosing to prevent AB-BA deadlocks.
    await lockCitYearClosing(ctx, payload);
    // Serialize deferred fixed-asset disposal approvals with monthly depreciation approvals (#8506) before lockBooks.
    await lockFixedAssetDepreciation(ctx, payload);
    // Books switched since the voucher was prepared: refused as such before its accounts are read in the new chart (#5320).
    await refuseChangedBooksFirst(ctx, payload, payload.lines.map((l) => l.account));
    // The stored payload is checked as if new: a sub-account deactivated or a party gone since it was asked for is
    // refused here. The total is the lines' sum, never taken from the payload as is.
    await checkJournalVoucherLines(ctx, lines, true, { legalEntityId: payload.legalEntityId, date: payload.date });
    // Asked again at the approval: an accrual posted since the request, or another proposal of the same accrual, refuses this one.
    if (payload.legalEntityId) await refuseSecondFeeAccrual(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // The same for the year-end CIT entry, which must also be exactly what the books say now (cit-proposal.ts): a stale amount or a hand-made voucher with the key is refused.
    if (payload.legalEntityId) await refuseSecondCitEntry(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    await checkCitVoucher(ctx, payload);
    await checkCitPriorVoucher(ctx, payload);
    // The same for carrying 4212 to 4211 (#6765): one standing per entity and year, and must match the closing 4212 balance now.
    if (payload.legalEntityId) await refuseSecondCarryResult(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    await checkCarryResultVoucher(ctx, payload);
    // The same for the period-end VAT offset (#6766): one standing per entity and period, and exactly the offset the 133 and 3331 balances call for now.
    if (payload.legalEntityId) await refuseSecondVatOffset(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // The same for the year-end revaluation entry (#6934): asked again at the approval, so one posted or proposed since the request refuses this one.
    if (payload.legalEntityId) await refuseSecondFxRevaluation(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // The same for the year-end bad-debt provision entry (#8159).
    if (payload.legalEntityId) await refuseSecondBadDebtProvision(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // Foreign Contractor Tax assessment posting (#8573 FCT-1): refuse duplicate posted entry or concurrent proposal.
    if (payload.legalEntityId) await refuseSecondFctEntry(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // VNACCS customs proposal guard (#13836): refuse duplicate posted entry or concurrent proposal at approval time.
    if (payload.legalEntityId) await refuseSecondCustomsEntry(ctx, payload.legalEntityId, payload.description, ctx.proposalId);
    // Inventory provision entry ([DPHTK:<asOf>], #11094 / #11231): re-checked under advisory lock at approval time to prevent concurrent double-posting and stale TK 2294 over-reversals.
    const provisionLegalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
    await refuseSecondInventoryProvision(
      ctx,
      provisionLegalEntityId,
      payload.description,
      payload.date,
      lines,
      ctx.proposalId,
    );
    // Overhead allocation entry ([OHA:<YYYY-MM>:<digest>], #13358): keep identical lock order after inventory provision, reuse resolved entity, and verify live balances have not drifted.
    await refuseSecondOverheadAllocation(ctx, provisionLegalEntityId, payload.description, ctx.proposalId);
    await checkOverheadAllocationAtApproval(ctx, provisionLegalEntityId, payload);
    // POS preview draft voucher proposal ([POS-PREVIEW:<sha24>], Wave 41-3 #14018): prevent duplicate active/executed proposals under advisory lock.
    await refuseSecondPosPreviewProposal(ctx, payload.description, ctx.proposalId);
    await checkVatOffsetVoucher(ctx, payload);
    const fctChecked = await checkFctVoucher(ctx, payload);
    if (!money(journalVoucherTotal(lines)).equals(money(payload.total))) {
      throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, 'Tổng số tiền không khớp các dòng của phiếu', { problems: ['TOTAL_MISMATCH'] });
    }
    // The resolution of a count's surplus (stock-surplus.ts): the amount is worked out again from the count and a proposal that is not exactly that voucher is refused.
    await checkSurplusVoucher(ctx, payload, ctx.proposalId);
    // Deferred fixed-asset disposal (#8506): lock asset FOR UPDATE, re-validate open months and 214/811 amounts,
    // set ended_month/end_reason/ended_by, post the voucher, and insert fixed_asset_end_proposal atomically.
    const finalizedAsset = payload.fixedAssetEnd ? await prepareFixedAssetDisposalApproval(ctx, payload) : null;
    const result = await postJournalVoucher(ctx, payload, null, null, null, null, null, null, null, null, payload.surplusCountId ?? null);
    if (payload.adInvoicePosting) {
      try {
        await ctx.trx
          .insertInto('ludy_finance.ad_invoice_posting')
          .values({ org_id: ctx.orgId, ad_invoice_id: payload.adInvoicePosting.adInvoiceId, journal_voucher_id: result.voucherId, proposal_id: ctx.proposalId })
          .execute();
      } catch (err: any) {
        if (err.code === '23505') throw new DomainError('AD_INVOICE_ALREADY_POSTED', 409, 'Hóa đơn quảng cáo này đã được hạch toán.');
        throw err;
      }
    }
    if (finalizedAsset) await recordFixedAssetDisposalLink(ctx, finalizedAsset);
    if (fctChecked) await markFctAssessmentPosted(ctx, fctChecked.assessmentId, result.journalEntryId);
    return result;
  },
});
