// Reversing a posted journal entry (issue #138). A reversal is itself a posting, so it follows the same approval
// rules as recording a purchase (plan §4.7: R3, P10 four-eyes, P11 step-up, P12 eligible approvers):
// - finance.journal.prepare_reversal: a user asks for a reversal through kernel.proposal.request, which runs this to
//   check the entry and build the proposal. It writes nothing.
// - finance.journal.reverse: runs only through kernel.proposal.approve, on the stored payload. It posts a NEW entry
//   through the posting path whose lines mirror the original's (debit and credit swapped), linked by
//   reverses_entry_id. It never appends lines to an existing entry.
// The database enforces the rules for every writer (20261016210000): one reversal per entry, a reversal cannot be
// reversed (post a new entry instead), no reversal dated before the original, and an exact mirror over every line.
// A request is refused while another reversal of the same entry waits for approval (#254).
// Reversing the entry of a purchase document also voids Ludy's record of that document (#165, 20261018000000): an
// append-only void row naming the reversal, in the same transaction, so the same supplier invoice can be recorded
// again with the right accounts. It corrects Ludy's records only, never the supplier's e-invoice. The database holds
// every writer to both directions: a void names the reversal of its document's entry, and such a reversal commits
// only with its void (20261018150000).
import { sql } from 'kysely';
import { z } from 'zod';
import { zJournalReversal, type DocumentDirection, type JournalReversal } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertUsableAccounts } from './accounts.ts';
import { activeFeeSettlementVoucherId } from './bank-fee-settlement.ts';
import { booksOn, dayAfter, lockBooks, type BooksOn } from './books.ts';
import { OPENING_BALANCE_SOURCE } from './domain/opening-balance.ts';
import { REVERSAL_SOURCE_TYPE } from './domain/ledger.ts';
import { activeFxSettlementVoucherId, lockFxDocument, lockFxPartyBalance } from './fx-settlement.ts';
import { postJournalEntry } from './ledger.ts';
import { marketplaceReversalNotes } from './marketplace-reversal-guard.ts';
import { chartChangeRefused } from './purchase-regime.ts';
import { refuseSupplierPaymentReversal } from './supplier-payment-settle.ts';
import { reverseDocumentStock } from './stock-lines.ts';

export { zJournalReversal, type JournalReversal };

export const REVERSAL_COMMAND = 'finance.journal.reverse';
export const REVERSAL_KIND = 'finance.journal_reversal';
const PURCHASE_SOURCE = 'finance.purchase_document';

const NOT_FOUND = () => new DomainError('ENTRY_NOT_FOUND', 404, 'Không tìm thấy bút toán');
const ALREADY_REVERSED = () => new DomainError('ALREADY_REVERSED', 409, 'Bút toán này đã được đảo');
// The database refuses a reversal that does not mirror every line of the original. Through this command that happens
// only when the approver cannot see every line (for example lines of a legal entity outside their scope): the mirror
// of the visible lines is not the whole entry. Same code and status as the runtime's mapping of 23514.
const PARTIAL_MIRROR = () =>
  new DomainError(
    'INVALID',
    422,
    'Không đảo được bút toán này vì bạn không được xem tất cả các dòng của nó, nên không tạo được bút toán đảo đầy đủ. Hãy nhờ người được xem toàn bộ bút toán duyệt đề xuất này.',
    { reason: 'partial_mirror' },
  );

// The entry as the caller sees it (RLS), and whether it may be reversed. The database re-checks all of it.
async function reversibleEntry(ctx: CommandContext, reversal: JournalReversal, options: { allowExistingReversal?: boolean } = {}) {
  const entry = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select(['id', 'entry_date', 'description', 'reverses_entry_id', 'source_type', 'source_id', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', reversal.entryId)
    .executeTakeFirst();
  if (!entry) throw NOT_FOUND();
  if (entry.reverses_entry_id !== null) {
    throw new DomainError('ENTRY_IS_REVERSAL', 422, 'Đây là bút toán đảo nên không đảo lại được; hãy ghi một bút toán mới');
  }
  // The entry that posted the cost of a month of stock that was closed (#2513) stays: the month's figures were stored with it and a closed month is not reopened, so a mistake is put
  // right with a move of a later month.
  if (entry.source_type === 'finance.journal_voucher') {
    const posted = await ctx.trx
      .selectFrom('ludy_finance.journal_voucher')
      .select(['stock_closing_month', 'stock_count_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', entry.source_id)
      .executeTakeFirst();
    if (posted?.stock_closing_month) throw new DomainError('STOCK_CLOSE_ENTRY', 409, 'Bút toán này ghi giá vốn của một tháng đã đóng sổ kho nên không đảo được; hãy sửa bằng phát sinh kho của tháng sau');
    // The same for the entry that posted the difference of a count (#2513 part b): its adjustment moves are never reversed, so reversing the entry would leave the books apart from the stock.
    if (posted?.stock_count_id) throw new DomainError('STOCK_COUNT_ENTRY', 409, 'Bút toán này ghi chênh lệch của một lần kiểm kê kho nên không đảo được; hãy kiểm kê lại');
  }
  const reversed = await ctx.trx
    .selectFrom('ludy_finance.journal_entry')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('reverses_entry_id', '=', reversal.entryId)
    .executeTakeFirst();
  if (reversed && !options.allowExistingReversal) throw ALREADY_REVERSED();
  // Both are YYYY-MM-DD, so string order is date order.
  if (reversal.entryDate < entry.entry_date) {
    throw new DomainError('REVERSAL_DATE_BEFORE_ENTRY', 422, 'Ngày bút toán đảo không được trước ngày của bút toán gốc');
  }
  // An opening entry (#320) is reversed on its own date, so it cancels out at every date and the next opening entry
  // replaces it whole. A later reversal would leave both counted until then, and it can never be moved.
  if (entry.source_type === OPENING_BALANCE_SOURCE && reversal.entryDate !== entry.entry_date) {
    throw new DomainError('OPENING_REVERSAL_DATE', 422, `Bút toán số dư đầu kỳ chỉ được đảo vào đúng ngày của nó (${entry.entry_date})`, {
      entryDate: entry.entry_date,
    });
  }
  return entry;
}

// The chart an entry's lines are checked under: its date's books, and for an opening entry the day after (20270403010000: the entry opens the next day's books).
const chartDay = (entry: { entry_date: string; source_type: string }, date: string) => (entry.source_type === OPENING_BALANCE_SOURCE ? dayAfter(date) : date);

// The mirror is posted under the books in force on its own date, which may not be the entity's books when the entry was posted (a switch of regime came between). Every line is then checked against the
// new chart, and a line on a code the two circulars use for different things is refused: the mirror would cancel it under another meaning than it was posted with (BOOKS_REGIME_CHANGED, the same refusal as
// approving a proposal made under other books). The entity's books are locked first, so a switch cannot commit between this check and the reversal's own commit. An opening entry is reversed on its own date, so
// it never changes chart. When the chart is the same nothing is checked here (the database checks every line), so an account since deactivated still reverses.
async function refuseRegimeChange(ctx: CommandContext, entry: { id: string; entry_date: string; source_type: string; legal_entity_id: string }, entryDate: string): Promise<void> {
  await lockBooks(ctx, entry.legal_entity_id);
  const original = await booksOn(ctx, entry.legal_entity_id, chartDay(entry, entry.entry_date));
  const mirror = await booksOn(ctx, entry.legal_entity_id, chartDay(entry, entryDate));
  const same = (a: BooksOn, b: BooksOn) => a.regime === b.regime && a.version === b.version;
  if (same(original, mirror)) return;
  const accounts = (
    await ctx.trx.selectFrom('ludy_finance.journal_line').select('account_code').distinct().where('org_id', '=', ctx.orgId).where('entry_id', '=', entry.id).execute()
  ).map((l) => l.account_code);
  if (chartChangeRefused({ from: original, to: mirror, accounts })) {
    throw new DomainError(
      'BOOKS_REGIME_CHANGED',
      409,
      'Chế độ kế toán của sổ đã đổi từ khi ghi bút toán này; một dòng của nó dùng tài khoản mà hai thông tư hiểu khác nhau nên không đảo được. Hãy ghi một bút toán mới thay vì đảo',
      { proposed: original.regime, current: mirror.regime, proposedVersion: original.version, currentVersion: mirror.version },
    );
  }
  await assertUsableAccounts(ctx, accounts, { legalEntityId: entry.legal_entity_id, date: chartDay(entry, entryDate) });
}

// A reversal already asked for and waiting for approval (#254): a second request for the same entry is refused, as its
// approval could only fail with ALREADY_REVERSED once the first is approved. Requests for one entry are serialized by
// a transaction-level advisory lock, so two at once cannot both pass: the second waits for the first to commit, then
// finds its proposal. Open proposals are checked before the reversal itself (reversibleEntry): an approval that commits
// in between turns the proposal executed and posts the reversal together, so one of the two checks sees it. The id is
// compared lower-cased, as payloads store it (prepareReversal) and as a payload written before that may not.
// This relies on READ COMMITTED (the runtime's isolation for commands): the lookup after the lock takes a new snapshot
// and so sees a proposal committed while it waited. Under REPEATABLE READ both requests could pass.
// The lock is keyed by the entry alone (a uuid, lower-cased), so every spelling of the request takes the same lock.
export const OPEN_REVERSAL_STATUSES = ['pending', 'approved'] as const;
async function refuseOpenReversal(ctx: CommandContext, entryId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${REVERSAL_KIND}:${entryId}`}, 0))`.execute(ctx.trx);
  const open = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', REVERSAL_KIND)
    .where('status', 'in', OPEN_REVERSAL_STATUSES)
    .where(sql<string>`pg_catalog.lower(payload->>'entryId')`, '=', entryId)
    // The oldest, for a stable answer should there be more than one (proposals raised before this rule).
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  if (open) {
    throw new DomainError('REVERSAL_PENDING', 409, 'Bút toán này đã có đề xuất đảo đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó', {
      proposalId: open.id,
    });
  }
}

// A foreign-currency purchase or sales document cannot be voided while an FX settlement voucher is active on or after the reversal date (#963).
async function refuseFxSettledDocumentReversal(ctx: QueryContext, entry: { source_type: string; source_id: string }, reversalDate: string): Promise<void> {
  if (entry.source_type !== PURCHASE_SOURCE) return;
  const voucherId = await activeFxSettlementVoucherId(ctx, entry.source_id, reversalDate);
  if (voucherId) {
    throw new DomainError(
      'FX_SETTLEMENT_EXISTS',
      409,
      'Hóa đơn ngoại tệ này đã được ghi nhận thanh toán chênh lệch tỷ giá; hãy đảo chứng từ thanh toán trước khi đảo hóa đơn',
      { voucherId },
    );
  }
}

// A VND invoice settled by a net-of-fee bank voucher cannot be voided while that fee-settlement voucher stands (#10569).
async function refuseFeeSettledDocumentReversal(ctx: QueryContext, entry: { source_type: string; source_id: string }, reversalDate: string): Promise<void> {
  if (entry.source_type !== PURCHASE_SOURCE) return;
  const voucherId = await activeFeeSettlementVoucherId(ctx, entry.source_id, reversalDate);
  if (voucherId) {
    throw new DomainError(
      'FEE_SETTLEMENT_EXISTS',
      409,
      'Hóa đơn này đã được tất toán kèm phí ngân hàng; hãy đảo chứng từ tất toán trước khi đảo hóa đơn',
      { voucherId },
    );
  }
}

// Refuse reversing journal entries owned by active TK 141 employee advances or expense claims (#10238):
// (a) a purchase_document entry linked to a non-cancelled/non-rejected expense_claim_line;
// (b) an employee_advance payout entry while status is disbursed / partially_settled / settled;
// (c) an approved expense_claim settlement entry or delta voucher entry.
async function refuseEmployeeAdvanceOrClaimReversal(
  ctx: QueryContext,
  entry: { id: string; source_type: string; source_id: string },
): Promise<void> {
  if (entry.source_type === PURCHASE_SOURCE) {
    const { rows } = await sql<{ claim_id: string }>`
      SELECT ec.id AS claim_id
        FROM ludy_finance.expense_claim_line ecl
        JOIN ludy_finance.expense_claim ec
          ON ec.org_id = ecl.org_id
         AND ec.id = ecl.claim_id
       WHERE ecl.org_id = ${ctx.orgId}::uuid
         AND ecl.purchase_document_id = ${entry.source_id}::uuid
         AND ec.status NOT IN ('cancelled', 'rejected')
       LIMIT 1`.execute(ctx.trx);
    if (rows[0]) {
      throw new DomainError(
        'EXPENSE_CLAIM_DOCUMENT_LINKED',
        409,
        'Hóa đơn mua vào này đang gắn với đề nghị quyết toán / hoàn chi nhân viên nên không đảo được',
        { claimId: rows[0].claim_id },
      );
    }
  }

  const isCashVoucher = entry.source_type === 'finance.cash_voucher';
  const payoutVoucherCond = isCashVoucher ? sql`OR a.payout_voucher_id = ${entry.source_id}::uuid` : sql``;
  const { rows: advRows } = await sql<{ advance_id: string }>`
    SELECT a.id AS advance_id
      FROM ludy_finance.employee_advance a
     WHERE a.org_id = ${ctx.orgId}::uuid
       AND a.status IN ('disbursed', 'partially_settled', 'settled')
       AND (a.payout_journal_entry_id = ${entry.id}::uuid ${payoutVoucherCond})
     LIMIT 1`.execute(ctx.trx);
  if (advRows[0]) {
    throw new DomainError(
      'EMPLOYEE_ADVANCE_DISBURSED',
      409,
      'Bút toán này ghi sổ khoản tạm ứng nhân viên đã giải ngân nên không đảo được',
      { advanceId: advRows[0].advance_id },
    );
  }

  const deltaVoucherCond = isCashVoucher ? sql`OR ec.delta_voucher_id = ${entry.source_id}::uuid` : sql``;
  const { rows: claimRows } = await sql<{ claim_id: string }>`
    SELECT ec.id AS claim_id
      FROM ludy_finance.expense_claim ec
     WHERE ec.org_id = ${ctx.orgId}::uuid
       AND ec.status = 'approved'
       AND (ec.settlement_journal_entry_id = ${entry.id}::uuid ${deltaVoucherCond})
     LIMIT 1`.execute(ctx.trx);
  if (claimRows[0]) {
    throw new DomainError(
      'EXPENSE_CLAIM_APPROVED',
      409,
      'Bút toán này thuộc đề nghị quyết toán / hoàn chi nhân viên đã duyệt nên không đảo được',
      { claimId: claimRows[0].claim_id },
    );
  }

  if (isCashVoucher) {
    const { rows: refundRows } = await sql<{ proposal_id: string }>`
      SELECT p.id AS proposal_id
        FROM ludy_finance.cash_voucher v
        JOIN ludy_kernel.proposal p ON p.org_id = v.org_id AND p.id = v.proposal_id
       WHERE v.org_id = ${ctx.orgId}::uuid
         AND v.id = ${entry.source_id}::uuid
         AND p.command = 'finance.advance_request.refund_approve'
       LIMIT 1`.execute(ctx.trx);
    if (refundRows[0]) {
      throw new DomainError(
        'EMPLOYEE_ADVANCE_REFUNDED',
        409,
        'Bút toán này là phiếu thu hoàn ứng tạm ứng nhân viên đã duyệt nên không đảo được',
        { proposalId: refundRows[0].proposal_id },
      );
    }
  }
}

// The direction and party group of the document an entry records (a purchase or a sale, #313), or null for an entry with no document.
async function documentLockInfo(
  ctx: CommandContext,
  entry: { source_type: string; source_id: string },
): Promise<{ direction: DocumentDirection; partyGroupId: string | null } | null> {
  if (entry.source_type !== PURCHASE_SOURCE) return null;
  const { rows } = await sql<{ direction: DocumentDirection | null; party_group_id: string | null }>`
    SELECT d.direction,
           coalesce(p.duplicate_of, p.id, d.party_id)::text AS party_group_id
      FROM ludy_finance.purchase_document d
      LEFT JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
     WHERE d.org_id = ${ctx.orgId}::uuid
       AND d.id = ${entry.source_id}::uuid`.execute(ctx.trx);
  const row = rows[0];
  return { direction: row?.direction ?? 'purchase', partyGroupId: row?.party_group_id ?? null };
}

async function documentDirection(ctx: CommandContext, entry: { source_type: string; source_id: string }): Promise<DocumentDirection | null> {
  const info = await documentLockInfo(ctx, entry);
  return info ? info.direction : null;
}

const VOID_LABELS: Record<DocumentDirection, string> = { purchase: 'hủy chứng từ mua', sale: 'hủy chứng từ bán' };

const reversalTitle = (entry: { entry_date: string; description: string }, direction: DocumentDirection | null, notes: readonly string[] = []) =>
  `Đảo bút toán ngày ${entry.entry_date}${direction ? ` (${VOID_LABELS[direction]})` : ''}: ${entry.description}${notes.length > 0 ? ` [${notes.join('; ')}]` : ''}`.slice(0, 300);

export const prepareReversal = defineCommand({
  name: 'finance.journal.prepare_reversal',
  input: zJournalReversal,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  target: (input) => ({ type: 'finance.journal_entry', id: input.entryId.toLowerCase() }),
  handler: async (ctx, input) => {
    // One spelling of the id in every payload, so open requests are found by it.
    const request = { ...input, entryId: input.entryId.toLowerCase() };
    await refuseOpenReversal(ctx, request.entryId);
    const entry = await reversibleEntry(ctx, request);
    await refuseRegimeChange(ctx, entry, request.entryDate);
    // A marketplace settlement's or payout's entry: refused while the payout stands or the period is closed, and noted in the title for the approver (#3329).
    const notes = await marketplaceReversalNotes(ctx, entry, request.entryDate);
    // The voucher of a settled supplier payment is not reversed while the payment is paid (#3700 S3c).
    await refuseSupplierPaymentReversal(ctx, entry);
    await refuseEmployeeAdvanceOrClaimReversal(ctx, entry);
    await refuseFxSettledDocumentReversal(ctx, entry, request.entryDate);
    await refuseFeeSettledDocumentReversal(ctx, entry, request.entryDate);
    // The proposal belongs to the entry's legal entity (#1538), which the payload does not name.
    return {
      kind: REVERSAL_KIND,
      command: REVERSAL_COMMAND,
      title: reversalTitle(entry, await documentDirection(ctx, entry), notes),
      payload: request,
      legalEntityId: entry.legal_entity_id,
    };
  },
});

export const reverseEntry = defineCommand({
  name: REVERSAL_COMMAND,
  input: z.object({ payload: zJournalReversal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: REVERSAL_KIND,
  target: (input) => ({ type: 'finance.journal_entry', id: input.payload.entryId }),
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const entry = await reversibleEntry(ctx, payload, { allowExistingReversal: true });
    // Checked again at the approval: a payout posted after the request must not be left without its settlement (#3329).
    await marketplaceReversalNotes(ctx, entry, payload.entryDate);
    await refuseSupplierPaymentReversal(ctx, entry);
    await refuseEmployeeAdvanceOrClaimReversal(ctx, entry);
    return postReversal(ctx, entry, payload.entryDate, payload.reason);
  },
});

// Posts the mirror of `entry` on `entryDate` and, for a document's entry, voids the document: the approval of a
// reversal, and of a replacement invoice whose original is in the books (#916, record.ts). The caller has checked that
// the entry may be reversed on that date; the database checks it again.
export async function postReversal(
  ctx: CommandContext,
  entry: { id: string; entry_date: string; description: string; source_type: string; source_id: string; legal_entity_id: string },
  entryDate: string,
  reason: string,
) {
  if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
  // Under the entity's lock and the books of the day of the mirror, for every poster of a reversal (the approval of one and a replacement invoice).
  await refuseRegimeChange(ctx, entry, entryDate);
  // Serialize document voiding against concurrent voucher FX settlements, invoice allocations, and supplier payments
  // using the exact same lock order as cash-voucher.ts and supplier-payment.ts: lockBooks -> lockFxPartyBalance -> lockFxDocument (#9825).
  const docInfo = await documentLockInfo(ctx, entry);
  if (docInfo) {
    if (docInfo.partyGroupId) {
      await lockFxPartyBalance(ctx, entry.legal_entity_id, docInfo.direction, docInfo.partyGroupId);
    }
    await lockFxDocument(ctx, entry.source_id);
  }
  await refuseFxSettledDocumentReversal(ctx, entry, entryDate);
  await refuseFeeSettledDocumentReversal(ctx, entry, entryDate);
  await refuseEmployeeAdvanceOrClaimReversal(ctx, entry);
  const lines = await ctx.trx
    .selectFrom('ludy_finance.journal_line')
    .select(['line_no', 'account_code', 'debit', 'credit', 'party_id', 'memo', 'cost_object_kind', 'cost_object_code', 'cost_object_id'])
    .where('org_id', '=', ctx.orgId)
    .where('entry_id', '=', entry.id)
    .orderBy('line_no')
    .execute();
  const posted = await postJournalEntry(ctx, {
    entryDate,
    description: `Đảo bút toán ngày ${entry.entry_date}: ${entry.description} (lý do: ${reason})`,
    // ADR-0021 s5 (#1339): every reversal is revision 1 of ('reversal', originalEntryId).
    sourceType: REVERSAL_SOURCE_TYPE,
    sourceId: entry.id,
    sourceRevision: 1,
    reversesEntryId: entry.id,
    lines: lines.map((l) => ({
      lineNo: l.line_no,
      accountCode: l.account_code,
      debit: l.credit,
      credit: l.debit,
      partyId: l.party_id,
      memo: l.memo,
      ...(l.cost_object_kind && l.cost_object_code
        ? {
            costObject: {
              kind: l.cost_object_kind,
              code: l.cost_object_code,
              ...(l.cost_object_id ? { id: l.cost_object_id } : {}),
            },
          }
        : {}),
    })),
  }).catch((error: { code?: string; constraint?: string; message?: string }) => {
    // A concurrent or legacy ('kernel.proposal') reversal of the same entry committed first: its insert held the unique index.
    if (error?.code === '23505' && error.constraint === 'journal_entry_reverses_uq') throw ALREADY_REVERSED();
    // The original is posted, so it balances and has at least 2 lines, and the date and reversal rules were checked
    // above: a mirror the database still refuses (not a mirror, unbalanced, too few lines) was built from fewer lines
    // than the entry has, because the approver cannot see them all.
    if (error?.code === '23514' && /does not mirror the entry it reverses|does not balance|needs at least 2 lines/.test(error.message ?? '')) {
      throw PARTIAL_MIRROR();
    }
    throw error;
  });
  const journalEntryId = posted.id;
  if (entry.source_type === 'finance.journal_voucher') {
    await ctx.trx.deleteFrom('ludy_finance.ad_invoice_posting').where('org_id', '=', ctx.orgId).where('journal_voucher_id', '=', entry.source_id).execute();
  }

  // A purchase entry: void Ludy's record of its document, naming this reversal (the database checks the link).
  const voidedDocumentId = entry.source_type === PURCHASE_SOURCE ? entry.source_id : null;
  if (posted.replayed) {
    ctx.audit({ reversed_entry_id: entry.id, reversal_entry_id: journalEntryId, voided_document_id: voidedDocumentId, replayed: true });
    return { journalEntryId, reversedEntryId: entry.id, ...(voidedDocumentId ? { voidedDocumentId } : {}) };
  }
  let stockReversed = 0;
  if (voidedDocumentId) {
    await ctx.trx
      .insertInto('ludy_finance.purchase_document_void')
      .values({
        org_id: ctx.orgId,
        document_id: voidedDocumentId,
        reversal_entry_id: journalEntryId,
        reason,
        voided_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .execute();
    // The event keeps its name for sales too (finance.purchase_document holds both directions) and says which it was.
    const direction = docInfo?.direction ?? 'purchase';
    const voided = direction === 'sale' ? 'Hủy chứng từ bán do đảo bút toán' : 'Hủy chứng từ mua do đảo bút toán';
    await ctx.activity('finance.purchase_document', voidedDocumentId, direction === 'sale' ? 'sale.voided' : 'purchase.voided', voided);
    await ctx.emit('finance.purchase.voided', { documentId: voidedDocumentId, reversalEntryId: journalEntryId, direction });
    // The stock the document made goes back on the same date (#2512).
    stockReversed = await reverseDocumentStock(ctx, voidedDocumentId, entryDate);
  }
  ctx.audit({ reversed_entry_id: entry.id, reversal_entry_id: journalEntryId, voided_document_id: voidedDocumentId, ...(stockReversed > 0 ? { stock_moves_reversed: stockReversed } : {}) });
  await ctx.activity('finance.journal_entry', entry.id, 'journal_entry.reversed', 'Đảo bút toán');
  await ctx.emit('finance.journal_entry.reversed', { entryId: entry.id, reversalEntryId: journalEntryId });
  return { journalEntryId, reversedEntryId: entry.id, ...(voidedDocumentId ? { voidedDocumentId } : {}) };
}
