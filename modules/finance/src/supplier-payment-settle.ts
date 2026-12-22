// SPDX-License-Identifier: AGPL-3.0-only
// The settlement of an approved supplier payment (#3113 S3c, #3700; option A of the Accounting PO). Ludy never moves money: the payment was approved (S2), its bank file handed over (S3b) and the
// business made the transfer at its bank. When the bank statement line of that transfer is matched, this records it as a bank voucher (giấy báo Nợ: Dr 331 with the supplier / Cr the bank account
// of the line) that names the payment, and the payment becomes `paid`, in one approved step:
// - finance.supplier_payment.settle.prepare (R1, owners and admins; the preparer of kernel.proposal.request for the settlement): checks the payment and the line and builds the voucher proposal from the
//   payment (the supplier, the amount, the description) and the line (the bank account, the date), never from the requester. It writes nothing.
// - finance.supplier_payment.settle.record (R3, ledger policy 16: only through kernel.proposal.approve): checks everything again, records the voucher with the payment's id and posts its entry (the
//   shared voucher path), then moves the payment to `paid`; the guard of the payment and the database checks of the voucher hold the same rules.
// - finance.bank.supplier_match: the payments an open money-out line may be (read only).
// Conditions of the PO, all checked at the request and again at the approval:
//   1. the line's amount equals the payment's frozen amount and the payment is in VND; the line is not before the day the FIRST file was handed over (first_exported_at: a re-export does not move it) (the file's day itself is fine: a transfer on the day
//      of the file is normal); the payment is approved, past its hold, still on its pinned account with its invoice standing, and has been exported;
//   2. when the line carries the beneficiary's account number, its keyed hash must be the pinned account's: a different one refuses the settlement (SUPPLIER_PAYMENT_ACCOUNT_MISMATCH), never settles
//      by itself and leaves no voucher; a line without a usable number is settled on the amount and the file;
//   3. a voucher of a payment is unique, and its entry cannot be reversed while the payment is paid (SUPPLIER_PAYMENT_PAID here and a database trigger), so a reversal never frees a payment to be paid twice;
//   4. policy version 16.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BANK_SUPPLIER_MATCH_BATCH_MAX,
  SUPPLIER_PAYMENT_SETTLE_COMMAND,
  VOUCHER_KIND,
  vietnamDate,
  zBankSupplierMatch,
  zBankSupplierMatchesInput,
  zId,
  zSupplierPaymentSettlePrepare,
  zSupplierPaymentSettleProposal,
  type BankSupplierCandidate,
  type BankSupplierMatch,
  type BankSupplierMatches,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { bankLineStates, findBankLine, findBankLines, type StoredBankLine } from './bank-match.ts';
import { minorUnits, orgBookCurrency } from './book-currency.ts';
import { buildVoucherProposal, recordVoucherPayload } from './cash-voucher.ts';
import { voucherTitle } from './domain/cash-voucher.ts';
import { canonical } from './domain/money.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { matchesAccountHash } from './supplier-bank-account.ts';
import { matchesSupplierPaymentMemo } from './supplier-payment-vietqr.ts';
import { foldVietnamese } from './domain/portal-status.ts';
import { normalizeTagSegment } from './domain/vietqr-collection.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const SETTLE_ACCOUNT = '331';
const SUPPLIER_MATCH_CANDIDATES_MAX = 20;

function fitsBookLineAmount(value: DecimalValue, bookCurrency: string): boolean {
  return value.greaterThan(0) && value.lessThan('1e15') && value.decimalPlaces() <= minorUnits(bookCurrency);
}
const SUPPLIER_MATCH_BATCH_ROWS = 1000;
const VI_FOLD_FROM =
  'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
const VI_FOLD_TO =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';

type PaymentRow = {
  id: string;
  party_id: string;
  party_name: string | null;
  tax_code: string | null;
  legal_entity_id: string;
  amount: string;
  currency: string;
  status: string;
  ready: boolean;
  export_count: number;
  first_exported_at: Date | string | null;
  account_ok: boolean;
  voided: boolean;
  number_hash: string;
  hash_key_id: string;
  invoice_number: string | null;
};

// The payment as the database sees it now, with its own clock and rows: the hold, the pinned account, the void.
async function loadPayment(ctx: QueryContext, paymentId: string): Promise<PaymentRow> {
  const { rows } = await sql<PaymentRow>`
    SELECT p.id, p.party_id, pa.name AS party_name, pa.tax_code, p.legal_entity_id, p.amount::text AS amount, p.currency, p.status,
           (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS ready, p.export_count, p.first_exported_at,
           (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
           EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = p.org_id AND v.document_id = p.purchase_document_id) AS voided,
           p.number_hash, p.hash_key_id, d.invoice_number
      FROM ludy_finance.supplier_payment p
      LEFT JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
      LEFT JOIN ludy_finance.purchase_document d ON d.org_id = p.org_id AND d.id = p.purchase_document_id
      LEFT JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
     WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${paymentId}::uuid`.execute(ctx.trx);
  const row = rows[0];
  if (!row) throw new DomainError('SUPPLIER_PAYMENT_NOT_FOUND', 404, 'Không tìm thấy khoản chi này');
  return row;
}

// The description of the voucher is fixed from the invoice: never free text from a requester or a bank statement.
const clean = (text: string): string => text.replace(/[\p{Cc}\s]+/gu, ' ').trim();
const settleDescription = (invoiceNumber: string | null): string => `Thanh toan hoa don ${clean(invoiceNumber ?? '')}`.trim().slice(0, 300);

// Every rule of condition 1 and 2 for a payment and a line, in the order a person would fix them. Used when the settlement is asked for and again when it is approved.
async function checkSettleable(ctx: CommandContext, p: PaymentRow, line: StoredBankLine, bookCurrency: string): Promise<void> {
  if (p.status !== 'approved') throw new DomainError('SUPPLIER_PAYMENT_NOT_APPROVED', 409, 'Khoản chi này không còn ở trạng thái đã duyệt', { paymentId: p.id });
  if (!p.ready) throw new DomainError('SUPPLIER_PAYMENT_HELD', 409, 'Khoản chi này còn trong thời gian giữ 24 giờ', { paymentId: p.id });
  if (!p.account_ok) throw new DomainError('SUPPLIER_PAYMENT_ACCOUNT_CHANGED', 409, 'Tài khoản ngân hàng của nhà cung cấp đã thay đổi từ lúc duyệt; hãy tạo đề xuất chi mới', { paymentId: p.id });
  if (p.voided) throw new DomainError('SUPPLIER_PAYMENT_DOCUMENT', 409, 'Hóa đơn của khoản chi này đã bị hủy', { paymentId: p.id });
  if (p.export_count === 0 || p.first_exported_at === null) {
    throw new DomainError('SUPPLIER_PAYMENT_NOT_EXPORTED', 409, 'Khoản chi này chưa có file chuyển khoản; hãy xuất file trước khi ghi sổ', { paymentId: p.id });
  }
  const amount = canonical(money(p.amount));
  if (p.currency.trim().toUpperCase() !== bookCurrency) {
    throw new DomainError(
      'SUPPLIER_PAYMENT_CURRENCY',
      422,
      bookCurrency === 'VND'
        ? 'Chỉ ghi sổ được khoản chi bằng VND từ dòng sao kê'
        : `Chỉ ghi sổ được khoản chi bằng ${bookCurrency} từ dòng sao kê`,
      { paymentId: p.id },
    );
  }
  const out = new Decimal(line.amount);
  const problems: string[] = [];
  if (!out.isNegative() || out.isZero()) problems.push('DIRECTION');
  if (!out.abs().equals(new Decimal(amount)) || !fitsBookLineAmount(out.abs(), bookCurrency)) problems.push('AMOUNT');
  if (line.legalEntityId !== p.legal_entity_id) problems.push('ENTITY');
  if (problems.length > 0) {
    throw new DomainError('SUPPLIER_PAYMENT_LINE_MISMATCH', 422, 'Dòng sao kê phải là tiền ra, đúng số tiền và cùng pháp nhân với khoản chi', { paymentId: p.id, problems });
  }
  if (line.date < vietnamDate(p.first_exported_at)) {
    throw new DomainError('SUPPLIER_PAYMENT_LINE_BEFORE_FILE', 422, 'Dòng sao kê có ngày trước ngày xuất file chuyển khoản nên không phải khoản chi này', { paymentId: p.id });
  }
  await beneficiaryIsApproved(ctx, p, line);
}

const ACCOUNT_DIGITS = /^[0-9]{6,20}$/;

function accountDigits(value: string | null): string | null {
  if (value === null) return null;
  const digits = value.replace(/[\s.-]/g, '');
  return ACCOUNT_DIGITS.test(digits) ? digits : null;
}

// Condition 2: the account the money went to is the account that was approved. The statement's number, when it has a whole one, is hashed under the pinned account's hash scheme (the supplier's
// subject key for new accounts, or the legacy credential key id) and compared; the number is never stored, shown or logged. A line with no usable number says nothing either way. A shredded subject key
// or retired legacy credential key cannot compare, which refuses (the safe side).
async function beneficiaryIsApproved(ctx: CommandContext, p: PaymentRow, line: StoredBankLine): Promise<void> {
  if (line.counterpartyAccount === null) return;
  const digits = accountDigits(line.counterpartyAccount);
  // A number that is there but not a whole one cannot be compared: it refuses (the statement's own check keeps it to 6 to 20 digits, so this is the safe side, not a case).
  const same = digits !== null && (await matchesAccountHash(ctx, p.party_id, digits, p));
  if (!same) {
    throw new DomainError('SUPPLIER_PAYMENT_ACCOUNT_MISMATCH', 409, 'Tài khoản trên sao kê không khớp được với tài khoản đã duyệt (khác tài khoản, hoặc không đối chiếu được); không tự ghi sổ. Hãy kiểm tra với ngân hàng và nhà cung cấp', { paymentId: p.id });
  }
}

const lockPayment = (ctx: CommandContext, paymentId: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${SUPPLIER_PAYMENT_SETTLE_COMMAND}:${ctx.orgId}:${paymentId}`}, 0))`.execute(ctx.trx);

export const supplierPaymentSettlePrepare = defineCommand({
  name: 'finance.supplier_payment.settle.prepare',
  input: zSupplierPaymentSettlePrepare,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input) => {
    const paymentId = input.paymentId.toLowerCase();
    await lockPayment(ctx, paymentId);
    const open = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', SUPPLIER_PAYMENT_SETTLE_COMMAND)
      .where('status', '=', 'pending')
      .where(sql<string>`pg_catalog.lower(payload->'supplierPayment'->>'paymentId')`, '=', paymentId)
      .executeTakeFirst();
    if (open) throw new DomainError('SUPPLIER_PAYMENT_SETTLE_PENDING', 409, 'Khoản chi này đã có đề xuất ghi sổ đang chờ duyệt', { proposalId: open.id });
    const bookCurrency = await orgBookCurrency(ctx);
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const payment = await loadPayment(ctx, paymentId);
    await checkSettleable(ctx, payment, line, bookCurrency);
    const regime = regimeOf(await booksOn(ctx, payment.legal_entity_id, line.date));
    const settleAccount = isInternationalRegime(regime) ? accountFor(regime, 'accounts_payable') : SETTLE_ACCOUNT;
    const draft = await buildVoucherProposal(ctx, {
      type: 'bank_debit',
      date: line.date,
      cashAccount: line.bankAccount,
      partyId: payment.party_id,
      description: settleDescription(payment.invoice_number),
      lines: [{ account: settleAccount, amount: canonical(money(payment.amount)) }],
      bankLineId: line.id,
      legalEntityId: payment.legal_entity_id,
    });
    const payload = zSupplierPaymentSettleProposal.parse({ ...draft.payload, supplierPayment: { paymentId } });
    return { kind: VOUCHER_KIND, command: SUPPLIER_PAYMENT_SETTLE_COMMAND, title: voucherTitle(payload, bookCurrency), payload };
  },
});

export const supplierPaymentSettleRecord = defineCommand({
  // A literal, not the shared constant: the job-egress analyzer reads a command's name from the source.
  name: 'finance.supplier_payment.settle.record',
  input: z.object({ payload: zSupplierPaymentSettleProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: VOUCHER_KIND,
  target: (input) => ({ type: 'finance.supplier_payment', id: input.payload.supplierPayment.paymentId }),
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const bookCurrency = await orgBookCurrency(ctx);
    const paymentId = payload.supplierPayment.paymentId.toLowerCase();
    await lockPayment(ctx, paymentId);
    const payment = await loadPayment(ctx, paymentId);
    // The stored proposal is the voucher the preparer builds from the payment, and no other: a row written some other way is refused, so a requester cannot choose a party, an amount or a line.
    const amount = canonical(money(payment.amount));
    const recordRegime = regimeOf(await booksOn(ctx, payment.legal_entity_id, payload.date));
    const expectedSettleAccount = isInternationalRegime(recordRegime) ? accountFor(recordRegime, 'accounts_payable') : SETTLE_ACCOUNT;
    const [only] = payload.lines;
    const same =
      payload.type === 'bank_debit' &&
      payload.party?.id === payment.party_id &&
      payload.personName === null &&
      payload.legalEntityId === payment.legal_entity_id &&
      payload.description === settleDescription(payment.invoice_number) &&
      payload.lines.length === 1 &&
      only?.account === expectedSettleAccount &&
      money(only.amount).equals(money(amount)) &&
      money(payload.total).equals(money(amount)) &&
      payload.bankLineId !== undefined;
    if (!same) throw new DomainError('SUPPLIER_PAYMENT_SETTLE_MISMATCH', 422, 'Đề xuất ghi sổ không khớp khoản chi đã duyệt; hãy lập lại đề xuất', { paymentId });
    const line = await findBankLine(ctx, payload.bankLineId as string);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    await checkSettleable(ctx, payment, line, bookCurrency);
    const recorded = await recordVoucherPayload(ctx, payload, null, paymentId);
    // The payment is paid by this voucher; the guard checks the hold, the account, the invoice, the file and the voucher once more, and a payment that moved since is refused, not forced.
    const moved = await ctx.trx
      .updateTable('ludy_finance.supplier_payment')
      .set({ status: 'paid' })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', paymentId)
      .where('status', '=', 'approved')
      .returning('id')
      .executeTakeFirst();
    if (!moved) throw new DomainError('SUPPLIER_PAYMENT_NOT_APPROVED', 409, 'Khoản chi này không còn ở trạng thái đã duyệt', { paymentId });
    ctx.audit({ supplier_payment_id: paymentId });
    return { ...recorded, paymentId };
  },
});

// The payments an open money-out line may be. Code decides by the amount and the rules above; the invoice number in the description only ranks. Read only.
// When the line carries no beneficiary account number and two or more approved, exported payments match its exact amount on that legal entity, `ambiguous` is true (#3788).
export const bankSupplierMatch = defineQuery({
  name: 'finance.bank.supplier_match',
  input: z.object({ bankLineId: zId }),
  access: MANAGERS,
  handler: async (ctx, input): Promise<BankSupplierMatch> => {
    const bookCurrency = await orgBookCurrency(ctx);
    const scale = minorUnits(bookCurrency);
    const line = await findBankLine(ctx, input.bankLineId);
    if (!line) throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng sao kê; hãy tải lại trang ngân hàng');
    const none: BankSupplierMatch = { bankLineId: line.id, date: line.date, candidates: [], ambiguous: false, matchCount: 0 };
    const out = new Decimal(line.amount);
    if (!out.isNegative() || out.isZero()) return none;
    const wanted = out.abs();
    const wantedText = canonical(wanted);
    if (!fitsBookLineAmount(wanted, bookCurrency)) return none;
    if (((await bankLineStates(ctx, [line.id])).get(line.id)?.status ?? 'open') !== 'open') return none;
    const foldedDesc = foldVietnamese(line.description).toUpperCase();
    const normalizedDesc = normalizeTagSegment(line.description);
    const { rows } = await sql<{
      id: string;
      party_id: string;
      party_name: string | null;
      invoice_number: string | null;
      amount: string;
      exported_at: Date | string;
      total_matches: number;
    }>`
      SELECT p.id, p.party_id, pa.name AS party_name, d.invoice_number, p.amount::text AS amount, p.exported_at,
             count(*) OVER ()::int AS total_matches
        FROM ludy_finance.supplier_payment p
        JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
          AND a.status = 'active' AND a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id
        LEFT JOIN ludy_finance.purchase_document d ON d.org_id = p.org_id AND d.id = p.purchase_document_id
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
        CROSS JOIN LATERAL (
          SELECT
            pg_catalog.btrim(pg_catalog.regexp_replace(
              pg_catalog.upper(pg_catalog.translate(pg_catalog.normalize(COALESCE(d.invoice_number, ''), 'NFC'), ${VI_FOLD_FROM}, ${VI_FOLD_TO})),
              '[[:space:]]+', ' ', 'g'
            )) AS inv_folded,
            pg_catalog.regexp_replace(
              pg_catalog.upper(pg_catalog.translate(pg_catalog.normalize(COALESCE(d.invoice_number, ''), 'NFC'), ${VI_FOLD_FROM}, ${VI_FOLD_TO})),
              '[^A-Z0-9]+', '', 'g'
            ) AS inv_clean
        ) AS norm
       WHERE p.org_id = ${ctx.orgId}::uuid AND p.legal_entity_id = ${line.legalEntityId}::uuid AND p.status = 'approved' AND p.currency = ${bookCurrency}
         AND p.exported_at IS NOT NULL AND p.export_count > 0 AND p.first_exported_at IS NOT NULL
         AND (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now())
         AND p.amount = ${wantedText}::numeric
         AND (p.first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${line.date}::date AND p.amount = pg_catalog.trunc(p.amount, ${scale}::int)
         AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = p.org_id AND v.document_id = p.purchase_document_id)
         AND NOT EXISTS (SELECT 1 FROM ludy_kernel.proposal q WHERE q.org_id = p.org_id AND q.command = ${SUPPLIER_PAYMENT_SETTLE_COMMAND} AND q.status = 'pending'
                           AND pg_catalog.lower(q.payload->'supplierPayment'->>'paymentId') = p.id::text)
       ORDER BY (
         (norm.inv_clean <> '' AND norm.inv_folded <> '' AND ${foldedDesc} <> '' AND pg_catalog.strpos(${foldedDesc}, norm.inv_folded) > 0)
         OR (${normalizedDesc} <> '' AND pg_catalog.strpos(
           ${normalizedDesc},
           'TTHD' || CASE
             WHEN norm.inv_clean = '' THEN pg_catalog.left(pg_catalog.upper(pg_catalog.replace(p.id::text, '-', '')), 12)
             WHEN pg_catalog.length(norm.inv_clean) <= 21 THEN norm.inv_clean
             ELSE pg_catalog.right(pg_catalog.regexp_replace(norm.inv_clean, '^0+(?=[0-9])', ''), 21)
           END
         ) > 0)
       ) DESC, p.exported_at DESC, p.id
       LIMIT ${SUPPLIER_MATCH_BATCH_ROWS}`.execute(ctx.trx);
    const matchedRows = rows.filter((r) => money(r.amount).equals(wanted));
    const ranked = matchedRows
      .map((r) => ({
        id: r.id,
        exportedAtMs: new Date(r.exported_at).getTime(),
        candidate: {
          paymentId: r.id,
          partyId: r.party_id,
          partyName: r.party_name ?? '',
          invoiceNumber: r.invoice_number ?? '',
          amount: money(r.amount).toFixed(),
          exportedAt: new Date(r.exported_at).toISOString(),
          reason: (matchesSupplierPaymentMemo(line.description, r.invoice_number, r.id) ? 'amount_note' : 'amount') as 'amount' | 'amount_note',
        },
      }))
      .sort(
        (a, b) =>
          Number(b.candidate.reason === 'amount_note') - Number(a.candidate.reason === 'amount_note') ||
          b.exportedAtMs - a.exportedAtMs ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    const candidates: BankSupplierCandidate[] = ranked.slice(0, SUPPLIER_MATCH_CANDIDATES_MAX).map((r) => r.candidate);
    const matchCount = matchedRows.length > 0 ? Math.max(matchedRows.length, matchedRows[0]?.total_matches ?? 0) : 0;
    const hasBeneficiaryAccount = accountDigits(line.counterpartyAccount) !== null;
    const ambiguous = !hasBeneficiaryAccount && matchCount >= 2;
    return zBankSupplierMatch.parse({ bankLineId: line.id, date: line.date, candidates, ambiguous, matchCount });
  },
});

// The entry of a settlement's voucher is not reversed while its payment is paid (SUPPLIER_PAYMENT_PAID): checked when the reversal is asked for and again when it is approved; the database holds it too
// (20270116140000). Every other entry is let through.
export async function refuseSupplierPaymentReversal(ctx: QueryContext, entry: { source_type: string; source_id: string }): Promise<void> {
  if (entry.source_type !== 'finance.cash_voucher') return;
  const { rows } = await sql<{ payment_id: string }>`
    SELECT v.supplier_payment_id AS payment_id
      FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.supplier_payment p ON p.org_id = v.org_id AND p.id = v.supplier_payment_id AND p.status = 'paid'
     WHERE v.org_id = ${ctx.orgId}::uuid AND v.id = ${entry.source_id}::uuid AND v.supplier_payment_id IS NOT NULL`.execute(ctx.trx);
  if (rows[0]) throw new DomainError('SUPPLIER_PAYMENT_PAID', 409, 'Chứng từ này ghi sổ một khoản chi nhà cung cấp đã chi nên không đảo được', { paymentId: rows[0].payment_id });
}

// Batched lookup of approved supplier payments across up to BANK_SUPPLIER_MATCH_BATCH_MAX open money-out lines (#8170).
// Loads candidate supplier payments once per request instead of per line; results match finance.bank.supplier_match.
export const bankSupplierMatches = defineQuery({
  name: 'finance.bank.supplier_matches',
  input: zBankSupplierMatchesInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<BankSupplierMatches> => {
    const orderedUniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of input.bankLineIds.slice(0, BANK_SUPPLIER_MATCH_BATCH_MAX)) {
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      orderedUniqueIds.push(id);
    }
    if (orderedUniqueIds.length === 0) return { matches: [] };

    const bookCurrency = await orgBookCurrency(ctx);
    const scale = minorUnits(bookCurrency);
    const lines = await findBankLines(ctx, orderedUniqueIds);
    const byId = new Map(lines.map((line) => [line.id.toLowerCase(), line]));
    const eligibleLines: Array<{ line: StoredBankLine; wantedText: string }> = [];
    for (const line of lines) {
      const out = new Decimal(line.amount);
      if (!out.isNegative() || out.isZero()) continue;
      const wanted = out.abs();
      const wantedText = canonical(wanted);
      if (!fitsBookLineAmount(wanted, bookCurrency)) continue;
      eligibleLines.push({ line, wantedText });
    }

    const states = eligibleLines.length > 0 ? await bankLineStates(ctx, eligibleLines.map((e) => e.line.id)) : new Map();
    const openEligible = eligibleLines.filter((e) => (states.get(e.line.id)?.status ?? 'open') === 'open');
    const openEligibleById = new Map(openEligible.map((e) => [e.line.id.toLowerCase(), e.wantedText]));

    type BatchSupplierRow = {
      id: string;
      legal_entity_id: string;
      party_id: string;
      party_name: string | null;
      invoice_number: string | null;
      amount: string;
      exported_at: Date | string;
      first_exported_day: string;
    };
    const rowsByBucket = new Map<string, Array<BatchSupplierRow & { exportedAtMs: number; exportedAtIso: string; amountText: string }>>();
    if (openEligible.length > 0) {
      const legalEntityIds = [...new Set(openEligible.map((e) => e.line.legalEntityId))];
      const wantedAmounts = [...new Set(openEligible.map((e) => e.wantedText))];
      let maxDate = openEligible[0]!.line.date;
      for (const e of openEligible) {
        if (e.line.date > maxDate) maxDate = e.line.date;
      }
      const { rows } = await sql<BatchSupplierRow>`
        SELECT p.id, p.legal_entity_id, p.party_id, pa.name AS party_name, d.invoice_number, p.amount::text AS amount, p.exported_at,
               pg_catalog.to_char((p.first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS first_exported_day
          FROM ludy_finance.supplier_payment p
          JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
            AND a.status = 'active' AND a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id
          LEFT JOIN ludy_finance.purchase_document d ON d.org_id = p.org_id AND d.id = p.purchase_document_id
          LEFT JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
         WHERE p.org_id = ${ctx.orgId}::uuid
           AND p.legal_entity_id = ANY(${legalEntityIds}::uuid[])
           AND p.status = 'approved'
           AND p.currency = ${bookCurrency}
           AND p.exported_at IS NOT NULL AND p.export_count > 0 AND p.first_exported_at IS NOT NULL
           AND (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now())
           AND p.amount = ANY(${wantedAmounts}::numeric[])
           AND (p.first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= ${maxDate}::date
           AND p.amount = pg_catalog.trunc(p.amount, ${scale}::int)
           AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = p.org_id AND v.document_id = p.purchase_document_id)
           AND NOT EXISTS (SELECT 1 FROM ludy_kernel.proposal q WHERE q.org_id = p.org_id AND q.command = ${SUPPLIER_PAYMENT_SETTLE_COMMAND} AND q.status = 'pending'
                             AND pg_catalog.lower(q.payload->'supplierPayment'->>'paymentId') = p.id::text)
         ORDER BY p.exported_at DESC, p.id
         LIMIT ${SUPPLIER_MATCH_BATCH_ROWS}`.execute(ctx.trx);
      for (const row of rows) {
        const amountText = money(row.amount).toFixed();
        const key = `${row.legal_entity_id}:${amountText}`;
        const exportedDate = new Date(row.exported_at);
        const entry = { ...row, exportedAtMs: exportedDate.getTime(), exportedAtIso: exportedDate.toISOString(), amountText };
        const list = rowsByBucket.get(key);
        if (list) list.push(entry);
        else rowsByBucket.set(key, [entry]);
      }
    }

    const matches: BankSupplierMatch[] = [];
    for (const id of orderedUniqueIds) {
      const line = byId.get(id.toLowerCase());
      if (!line) continue;
      const wantedText = openEligibleById.get(line.id.toLowerCase());
      if (wantedText === undefined) {
        matches.push({ bankLineId: line.id, date: line.date, candidates: [], ambiguous: false, matchCount: 0 });
        continue;
      }
      const bucket = rowsByBucket.get(`${line.legalEntityId}:${wantedText}`) ?? [];
      const matchedRows = bucket.filter((r) => r.first_exported_day <= line.date);
      const ranked = matchedRows
        .map((r) => ({
          id: r.id,
          exportedAtMs: r.exportedAtMs,
          candidate: {
            paymentId: r.id,
            partyId: r.party_id,
            partyName: r.party_name ?? '',
            invoiceNumber: r.invoice_number ?? '',
            amount: r.amountText,
            exportedAt: r.exportedAtIso,
            reason: (matchesSupplierPaymentMemo(line.description, r.invoice_number, r.id) ? 'amount_note' : 'amount') as 'amount' | 'amount_note',
          },
        }))
        .sort(
          (a, b) =>
            Number(b.candidate.reason === 'amount_note') - Number(a.candidate.reason === 'amount_note') ||
            b.exportedAtMs - a.exportedAtMs ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        );
      const candidates: BankSupplierCandidate[] = ranked.slice(0, SUPPLIER_MATCH_CANDIDATES_MAX).map((r) => r.candidate);
      const matchCount = matchedRows.length;
      const hasBeneficiaryAccount = accountDigits(line.counterpartyAccount) !== null;
      const ambiguous = !hasBeneficiaryAccount && matchCount >= 2;
      matches.push(zBankSupplierMatch.parse({ bankLineId: line.id, date: line.date, candidates, ambiguous, matchCount }));
    }
    return { matches };
  },
});

export const supplierPaymentSettleCommands = [supplierPaymentSettlePrepare, supplierPaymentSettleRecord];
export const supplierPaymentSettleQueries = [bankSupplierMatch, bankSupplierMatches];
