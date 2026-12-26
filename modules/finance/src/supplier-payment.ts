// SPDX-License-Identifier: AGPL-3.0-only
// A payment to a supplier approved in Ludy (#3113 S2, #3699; JOY's answers of 2026-11-14 on #3113). Ludy moves no money: an owner or an admin approves paying one received invoice to the bank
// account they saw, and the bank file and the bank-line match (S3) follow. What keeps the approved amount from going to an account the approver did not see lives in the database
// (migration 20270115130000: the 24-hour hold of a single owner or admin with a new account, `stale` when the account changes, `paid` only after the hold and to the pinned account); these
// commands feed and read it.
// - finance.supplier_payment.prepare (owners and admins; R1): checks the invoice and the supplier's one active account and builds the request for approval. It writes nothing;
//   kernel.proposal.request stores the proposal. One live payment or open request per invoice.
// - finance.supplier_payment.record (R3, a proposal command: runs only through kernel.proposal.approve, as the approver, in the approving transaction; owners and admins approve, with four-eyes and
//   the one-person path judged on the members now): re-reads the invoice and the account and refuses a request whose account is no longer the one it showed ("approve what you saw"), then
//   writes the payment as `approved`, pinning the account and the hash of its number. The database sets the hold.
// - finance.supplier_payment.confirm_account (R3, owners and admins): marks that the supplier confirmed the account by a channel known beforehand. Evidence only; it never shortens the hold.
// - finance.supplier_payment.cancel (R2, owners and admins): an approved payment is cancelled with a reason (it can then be asked for again).
// - finance.supplier_payment.list: the payments of the org or of one supplier (never a number). finance.signals.supplier_payments_waiting: rule 3's second read, ids and days only.
// Agents never run any of these.
import {
  SIGNAL_PARTIAL_VIEW_CODE,
  SUPPLIER_PAYMENT_COMMAND,
  SUPPLIER_PAYMENT_KIND,
  VOUCHER_COMMAND,
  vietnamDate,
  zSupplierPaymentCancel,
  zSupplierPaymentConfirm,
  zSupplierPaymentListInput,
  zSupplierPaymentPayload,
  zSupplierPaymentPrepare,
  zSupplierPaymentRecord,
  zFinanceSalesSignalsInput,
  zFinanceSupplierPaymentsWaitingSignals,
  type FinanceSupplierPaymentsWaitingSignal,
  type SupplierPayment,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { sql } from 'kysely';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { settledFxAmountsByDocument, lockFxDocument, lockFxPartyBalance } from './fx-settlement.ts';
import { lockSupplierBank } from './supplier-bank-account.ts';
import { assertInvoiceOpenOnPayableLedger } from './supplier-payment-payable.ts';
import { money } from '@ludy/l10n-vn';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const SUPPLIER_PAYMENT_LIST_MAX = 500;

type Trx = CommandContext['trx'];

const iso = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());
const changed = () => new DomainError('SUPPLIER_PAYMENT_CHANGED', 409, 'Tài khoản hoặc hóa đơn đã thay đổi từ lúc đề xuất này được tạo; hãy tạo đề xuất mới');
const assertBookCurrencyInvoice = (currency: string, bookCurrency: string): void => {
  if (currency.trim().toUpperCase() !== bookCurrency) {
    throw new DomainError(
      'SUPPLIER_PAYMENT_CURRENCY',
      422,
      bookCurrency === 'VND'
        ? 'Hóa đơn ngoại tệ không thanh toán qua luồng chi VND; hãy thanh toán qua chứng từ ngoại tệ để hạch toán chênh lệch tỷ giá (515/635)'
        : `Hóa đơn ngoại tệ không thanh toán qua luồng chi ${bookCurrency}; hãy thanh toán qua chứng từ ngoại tệ để hạch toán chênh lệch tỷ giá (515/635)`,
    );
  }
};

// The invoice a payment is for: a purchase of the org (not a sale), not voided.
async function loadInvoice(trx: Trx, orgId: string, id: string) {
  const doc = await trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_kernel.party as pa', (join) => join.onRef('pa.org_id', '=', 'd.org_id').onRef('pa.id', '=', 'd.party_id'))
    .select(['d.id', 'd.party_id', 'd.total', 'd.currency', 'd.legal_entity_id', 'd.direction', sql<string>`coalesce(pa.duplicate_of, pa.id)::text`.as('kept_party_id')])
    .where('d.org_id', '=', orgId)
    .where('d.id', '=', id.toLowerCase())
    .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document_void v WHERE v.org_id = d.org_id AND v.document_id = d.id)`)
    .executeTakeFirst();
  if (!doc || doc.direction !== 'purchase') throw new DomainError('SUPPLIER_PAYMENT_INVOICE_NOT_FOUND', 404, 'Không tìm thấy hóa đơn mua vào này');
  return doc;
}

// The supplier's active account: exactly one, so the approver is never asked to choose between two.
async function activeAccount(trx: Trx, orgId: string, partyId: string) {
  const rows = await trx
    .selectFrom('ludy_finance.supplier_bank_account')
    .select(['id', 'bank_name', 'last4', 'number_hash', 'hash_key_id', 'created_at'])
    .where('org_id', '=', orgId)
    .where('party_id', '=', partyId)
    .where('status', '=', 'active')
    .forShare()
    .execute();
  if (rows.length === 0) throw new DomainError('SUPPLIER_PAYMENT_NO_ACCOUNT', 409, 'Nhà cung cấp này chưa có tài khoản ngân hàng; hãy thêm tài khoản trước');
  if (rows.length > 1) throw new DomainError('SUPPLIER_PAYMENT_ACCOUNT_AMBIGUOUS', 409, 'Nhà cung cấp này có nhiều tài khoản đang dùng; hãy ngừng các tài khoản cũ trước');
  return rows[0] as NonNullable<(typeof rows)[number]>;
}

// One live payment per invoice and one open request: a second is refused, with the first named.
async function refuseDuplicate(ctx: CommandContext, invoiceId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${SUPPLIER_PAYMENT_COMMAND}:${invoiceId}`}, 0))`.execute(ctx.trx);
  const live = await ctx.trx
    .selectFrom('ludy_finance.supplier_payment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('purchase_document_id', '=', invoiceId)
    .where('status', 'in', ['approved', 'paid'])
    .executeTakeFirst();
  if (live) throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn này đã có khoản chi được duyệt');
  const inDisbursement = await ctx.trx
    .selectFrom('ludy_finance.disbursement_batch_item')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('purchase_document_id', '=', invoiceId)
    .where((eb) =>
      eb.or([
        eb('status', 'in', ['queued', 'submitting', 'submitted', 'succeeded', 'ambiguous']),
        eb('provider_code', 'in', ['LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE']),
      ]),
    )
    .executeTakeFirst();
  if (inDisbursement) {
    throw new DomainError('SUPPLIER_PAYMENT_IN_DISBURSEMENT', 409, 'Hóa đơn này đang nằm trong một lô chi hộ tự động');
  }
  const open = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', SUPPLIER_PAYMENT_COMMAND)
    .where('status', '=', 'pending')
    .where(sql<string>`pg_catalog.lower(payload->>'purchaseDocumentId')`, '=', invoiceId)
    .executeTakeFirst();
  if (open) throw new DomainError('SUPPLIER_PAYMENT_PENDING', 409, 'Hóa đơn này đã có đề xuất chi đang chờ duyệt', { proposalId: open.id });
  const claimed = await ctx.trx
    .selectFrom('ludy_finance.expense_claim_line as ecl')
    .innerJoin('ludy_finance.expense_claim as ec', (join) => join.onRef('ec.org_id', '=', 'ecl.org_id').onRef('ec.id', '=', 'ecl.claim_id'))
    .select('ec.id')
    .where('ecl.org_id', '=', ctx.orgId)
    .where('ecl.purchase_document_id', '=', invoiceId)
    .where('ec.status', 'not in', ['cancelled', 'rejected'])
    .executeTakeFirst();
  if (claimed) throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn này đã được gắn với đề nghị quyết toán / hoàn chi nhân viên');
}

async function refusePendingFeeSettlement(ctx: CommandContext, invoiceId: string): Promise<void> {
  const pending = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', VOUCHER_COMMAND)
    .where('status', '=', 'pending')
    .where(sql<boolean>`pg_catalog.jsonb_typeof(payload -> 'feeSettlement') = 'object'`)
    .where(sql<string>`pg_catalog.lower(payload #>> '{feeSettlement,documentId}')`, '=', invoiceId)
    .executeTakeFirst();
  if (pending) {
    throw new DomainError('INVOICE_FEE_SETTLEMENT_PENDING', 409, 'Hóa đơn này đã có đề xuất tất toán đang chờ duyệt', {
      proposalId: pending.id,
    });
  }
}

export const supplierPaymentPrepare = defineCommand({
  name: 'finance.supplier_payment.prepare',
  input: zSupplierPaymentPrepare,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input) => {
    const bookCurrency = await orgBookCurrency(ctx);
    const invoiceId = input.purchaseDocumentId.toLowerCase();
    const initialDoc = await loadInvoice(ctx.trx, ctx.orgId, invoiceId);
    assertBookCurrencyInvoice(initialDoc.currency, bookCurrency);
    await lockFxPartyBalance(ctx, initialDoc.legal_entity_id, 'purchase', initialDoc.kept_party_id);
    await refuseDuplicate(ctx, invoiceId);
    await lockFxDocument(ctx, invoiceId);
    await refusePendingFeeSettlement(ctx, invoiceId);
    const doc = await loadInvoice(ctx.trx, ctx.orgId, invoiceId);
    assertBookCurrencyInvoice(doc.currency, bookCurrency);
    if ((await settledFxAmountsByDocument(ctx, [invoiceId])).has(invoiceId)) {
      throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn này đã được thanh toán qua chứng từ ngoại tệ');
    }
    await assertInvoiceOpenOnPayableLedger(ctx, { legalEntityId: doc.legal_entity_id, keptPartyId: doc.kept_party_id, documentId: invoiceId });
    // Serialize with supplier bank erasure before reading the active account so an erase cannot commit without seeing this proposal.
    await lockSupplierBank(ctx.trx, ctx.orgId, doc.party_id);
    const account = await activeAccount(ctx.trx, ctx.orgId, doc.party_id);
    const amount = canonical(money(doc.total));
    const currency = bookCurrency;
    return {
      kind: SUPPLIER_PAYMENT_KIND,
      command: SUPPLIER_PAYMENT_COMMAND,
      title: `Chi ${amount} ${currency} cho nhà cung cấp`.slice(0, 300),
      // Parsed here as well as at the approval: a request the approval could not read would sit in the Inbox stuck.
      payload: zSupplierPaymentPayload.parse({
        purchaseDocumentId: invoiceId,
        partyId: doc.party_id,
        accountId: account.id,
        bankName: account.bank_name,
        last4: account.last4,
        accountAddedOn: vietnamDate(account.created_at),
        amount,
        currency,
      }),
      // The proposal belongs to the invoice's legal entity (#1538), and its payload does not name it.
      legalEntityId: doc.legal_entity_id,
    };
  },
});

export const supplierPaymentRecord = defineCommand({
  // A literal, not SUPPLIER_PAYMENT_COMMAND: the job egress analysis reads a command's name from its source.
  name: 'finance.supplier_payment.record',
  input: zSupplierPaymentRecord,
  risk: 'R3',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: SUPPLIER_PAYMENT_KIND,
  target: (input) => ({ type: 'finance.purchase_document', id: input.payload.purchaseDocumentId }),
  handler: async (ctx, { payload }): Promise<SupplierPayment> => {
    if (!ctx.proposalId || ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const mfaAt = ctx.actor.mfaAt;
    if (typeof mfaAt !== 'number' || !Number.isFinite(mfaAt)) throw new DomainError('STEP_UP_REQUIRED', 401, 'Cần xác thực hai lớp gần đây để thực hiện việc này');
    const bookCurrency = await orgBookCurrency(ctx);
    const invoiceId = payload.purchaseDocumentId.toLowerCase();
    const initialDoc = await loadInvoice(ctx.trx, ctx.orgId, invoiceId);
    assertBookCurrencyInvoice(initialDoc.currency, bookCurrency);
    await lockFxPartyBalance(ctx, initialDoc.legal_entity_id, 'purchase', initialDoc.kept_party_id);
    await refuseDuplicate(ctx, invoiceId);
    await lockFxDocument(ctx, invoiceId);
    await refusePendingFeeSettlement(ctx, invoiceId);
    const doc = await loadInvoice(ctx.trx, ctx.orgId, invoiceId);
    assertBookCurrencyInvoice(doc.currency, bookCurrency);
    if ((await settledFxAmountsByDocument(ctx, [invoiceId])).has(invoiceId)) {
      throw new DomainError('SUPPLIER_PAYMENT_EXISTS', 409, 'Hóa đơn này đã được thanh toán qua chứng từ ngoại tệ');
    }
    await assertInvoiceOpenOnPayableLedger(ctx, {
      legalEntityId: doc.legal_entity_id,
      keptPartyId: doc.kept_party_id,
      documentId: invoiceId,
      excludeProposalId: ctx.proposalId,
    });
    const account = await activeAccount(ctx.trx, ctx.orgId, doc.party_id);
    // "Approve what you saw": the request showed this account (by its row, its last four digits and the day it was added), this supplier and this amount.
    const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').select('legal_entity_id').where('org_id', '=', ctx.orgId).where('id', '=', ctx.proposalId).executeTakeFirst();
    const amount = canonical(money(doc.total));
    const currency = bookCurrency;
    if (
      doc.party_id !== payload.partyId.toLowerCase() ||
      account.id !== payload.accountId.toLowerCase() ||
      account.last4 !== payload.last4 ||
      vietnamDate(account.created_at) !== payload.accountAddedOn ||
      !money(amount).equals(money(payload.amount)) ||
      payload.currency.trim().toUpperCase() !== currency ||
      proposal?.legal_entity_id !== doc.legal_entity_id
    ) {
      throw changed();
    }
    const row = await ctx.trx
      .insertInto('ludy_finance.supplier_payment')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: doc.legal_entity_id,
        party_id: doc.party_id,
        purchase_document_id: invoiceId,
        amount,
        currency,
        bank_account_id: account.id,
        number_hash: account.number_hash,
        hash_key_id: account.hash_key_id,
        proposal_id: ctx.proposalId,
        approved_by: ctx.actor.userId,
        approver_step_up_at: new Date(mfaAt * 1000),
      })
      .returning(['id', 'party_id', 'purchase_document_id', 'amount', 'currency', 'status', 'approved_at', 'payable_after', 'hold_reason', 'confirmed_at', 'confirmed_channel', 'stale_at', 'cancelled_at', 'paid_at', 'exported_at', 'export_count'])
      .executeTakeFirstOrThrow();
    // The party, the invoice, the account and the amount: never the number, the last four digits or the hash.
    ctx.audit({ paymentId: row.id, partyId: doc.party_id, purchaseDocumentId: invoiceId, accountId: account.id, amount, currency, holdReason: row.hold_reason });
    return toView(row, account.bank_name, account.last4);
  },
});

type PaymentRow = {
  id: string;
  party_id: string;
  purchase_document_id: string;
  amount: string;
  currency: string;
  status: string;
  approved_at: Date | string;
  payable_after: Date | string | null;
  hold_reason: string | null;
  confirmed_at: Date | string | null;
  confirmed_channel: string | null;
  stale_at: Date | string | null;
  cancelled_at: Date | string | null;
  paid_at: Date | string | null;
  exported_at: Date | string | null;
  export_count: number;
};

function toView(row: PaymentRow, bankName: string, last4: string): SupplierPayment {
  return {
    id: row.id,
    partyId: row.party_id,
    purchaseDocumentId: row.purchase_document_id,
    amount: money(row.amount).toFixed(),
    currency: row.currency,
    status: row.status as SupplierPayment['status'],
    bankName,
    last4,
    approvedAt: iso(row.approved_at) as string,
    payableAfter: iso(row.payable_after),
    holdReason: row.hold_reason as SupplierPayment['holdReason'],
    confirmedAt: iso(row.confirmed_at),
    confirmedChannel: row.confirmed_channel as SupplierPayment['confirmedChannel'],
    staleAt: iso(row.stale_at),
    cancelledAt: iso(row.cancelled_at),
    paidAt: iso(row.paid_at),
    exportedAt: iso(row.exported_at),
    exportCount: row.export_count,
  };
}

const PAYMENT_COLUMNS = ['p.id', 'p.party_id', 'p.purchase_document_id', 'p.amount', 'p.currency', 'p.status', 'p.approved_at', 'p.payable_after', 'p.hold_reason', 'p.confirmed_at', 'p.confirmed_channel', 'p.stale_at', 'p.cancelled_at', 'p.paid_at', 'p.exported_at', 'p.export_count'] as const;

async function loadPayment(trx: Trx, orgId: string, id: string) {
  const row = await trx
    .selectFrom('ludy_finance.supplier_payment as p')
    .innerJoin('ludy_finance.supplier_bank_account as a', (join) => join.onRef('a.org_id', '=', 'p.org_id').onRef('a.id', '=', 'p.bank_account_id'))
    .select([...PAYMENT_COLUMNS, 'a.bank_name', 'a.last4'])
    .where('p.org_id', '=', orgId)
    .where('p.id', '=', id.toLowerCase())
    .forUpdate('p')
    .executeTakeFirst();
  if (!row) throw new DomainError('SUPPLIER_PAYMENT_NOT_FOUND', 404, 'Không tìm thấy khoản chi này');
  return row;
}

export const supplierPaymentConfirmAccount = defineCommand({
  name: 'finance.supplier_payment.confirm_account',
  input: zSupplierPaymentConfirm,
  // The marker is what an approver relies on that the supplier confirmed the account: a human with a fresh second factor.
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.supplier_payment', id: input.paymentId }),
  handler: async (ctx, input): Promise<SupplierPayment> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const row = await loadPayment(ctx.trx, ctx.orgId, input.paymentId);
    if (row.status !== 'approved') throw new DomainError('SUPPLIER_PAYMENT_NOT_APPROVED', 409, 'Khoản chi này không còn ở trạng thái đã duyệt');
    if (row.confirmed_at !== null) throw new DomainError('SUPPLIER_PAYMENT_ALREADY_CONFIRMED', 409, 'Khoản chi này đã được ghi nhận xác nhận với nhà cung cấp');
    await ctx.trx
      .updateTable('ludy_finance.supplier_payment')
      .set({ confirmed_by: ctx.actor.userId, confirmed_at: ctx.now, confirmed_channel: input.channel })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ paymentId: row.id, partyId: row.party_id, channel: input.channel });
    const fresh = await loadPayment(ctx.trx, ctx.orgId, row.id);
    return toView(fresh as unknown as PaymentRow, fresh.bank_name, fresh.last4);
  },
});

export const supplierPaymentCancel = defineCommand({
  name: 'finance.supplier_payment.cancel',
  input: zSupplierPaymentCancel,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.supplier_payment', id: input.paymentId }),
  handler: async (ctx, input): Promise<SupplierPayment> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const row = await loadPayment(ctx.trx, ctx.orgId, input.paymentId);
    if (row.status !== 'approved') throw new DomainError('SUPPLIER_PAYMENT_NOT_APPROVED', 409, 'Khoản chi này không còn ở trạng thái đã duyệt');
    const inDisbursement = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('supplier_payment_id', '=', row.id)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['queued', 'submitting', 'submitted', 'succeeded', 'ambiguous']),
          eb('provider_code', 'in', ['LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE']),
        ]),
      )
      .executeTakeFirst();
    if (inDisbursement) {
      throw new DomainError('SUPPLIER_PAYMENT_IN_DISBURSEMENT', 409, 'Khoản chi này đang thuộc một lô chi hộ nên không thể hủy trực tiếp');
    }
    await ctx.trx
      .updateTable('ludy_finance.supplier_payment')
      .set({ status: 'cancelled', cancelled_by: ctx.actor.userId, cancel_reason: input.reason })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    // The reason is free text a person typed: the audit keeps that there is one, not the text.
    ctx.audit({ paymentId: row.id, partyId: row.party_id, hasReason: true });
    const fresh = await loadPayment(ctx.trx, ctx.orgId, row.id);
    return toView(fresh as unknown as PaymentRow, fresh.bank_name, fresh.last4);
  },
});

export const supplierPaymentList = defineQuery({
  name: 'finance.supplier_payment.list',
  input: zSupplierPaymentListInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<SupplierPayment[]> => {
    let query = ctx.trx
      .selectFrom('ludy_finance.supplier_payment as p')
      .innerJoin('ludy_finance.supplier_bank_account as a', (join) => join.onRef('a.org_id', '=', 'p.org_id').onRef('a.id', '=', 'p.bank_account_id'))
      .select([...PAYMENT_COLUMNS, 'a.bank_name', 'a.last4'])
      .where('p.org_id', '=', ctx.orgId);
    if (input.partyId) query = query.where('p.party_id', '=', input.partyId.toLowerCase());
    const rows = await query.orderBy('p.approved_at', 'desc').orderBy('p.id').limit(SUPPLIER_PAYMENT_LIST_MAX + 1).execute();
    if (rows.length > SUPPLIER_PAYMENT_LIST_MAX) {
      throw new DomainError(
        'TOO_MANY_ITEMS',
        422,
        `Có hơn ${SUPPLIER_PAYMENT_LIST_MAX} khoản chi; hãy lọc theo từng nhà cung cấp để xem đầy đủ`,
        { limit: SUPPLIER_PAYMENT_LIST_MAX },
      );
    }
    return rows.map((r) => toView(r as unknown as PaymentRow, r.bank_name, r.last4));
  },
});

// Rule 3's second read (V5, #3113; contract in packages/kernel-contract/src/signals.ts): asked with the suppliers whose account changed recently, it answers for each asked supplier with a payment
// waiting how many and their total. Waiting is a payment approved and not yet paid (a payment on hold included) or one asked for and not yet approved (a pending finance.supplier_payment.record
// proposal). A party and the parties marked as its duplicates are one supplier, counted once, under the kept party when it is asked, else the first asked id of the group. The total adds the payments in dong: a payment in another currency counts in `count`
// but not in `amount`, since two currencies are never added. Ids, a count and an amount only.
//
// The honesty rule: a supplier that is not listed has nothing waiting, so the read REFUSES a caller who cannot see every legal entity (SIGNAL_PARTIAL_VIEW), never the part they can see; a
// caller that is not a user gets FORBIDDEN.
export const financeSupplierPaymentsWaitingSignals = defineQuery({
  name: 'finance.signals.supplier_payments_waiting',
  input: zFinanceSalesSignalsInput,
  access: ALL,
  // An AI app the owner or an admin connected may run this read (ADR-0051): ids, a count and an amount only, never a number or a name.
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<FinanceSupplierPaymentsWaitingSignal[]> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (scope[0]?.whole !== true) throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Bạn chỉ xem được một phần sổ sách nên chưa kiểm tra được khoản chi nhà cung cấp đang chờ');
    const bookCurrency = await orgBookCurrency(ctx);
    const asked = input.partyIds.map((id) => sql`${id}::uuid`);
    const { rows } = await sql<{ party_id: string; count: number; amount: string }>`
      WITH asked AS (
        SELECT id, kept FROM (
          SELECT a.id, coalesce(a.duplicate_of, a.id) AS kept,
                 row_number() OVER (PARTITION BY coalesce(a.duplicate_of, a.id) ORDER BY (a.id = coalesce(a.duplicate_of, a.id)) DESC, a.id) AS rn
            FROM ludy_kernel.party a
           WHERE a.org_id = ${ctx.orgId}::uuid AND a.id IN (${sql.join(asked)})
        ) g WHERE rn = 1
      ), waiting AS (
        SELECT coalesce(pa.duplicate_of, pa.id) AS kept, p.amount, p.currency
          FROM ludy_finance.supplier_payment p
          JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
         WHERE p.org_id = ${ctx.orgId}::uuid AND p.status = 'approved'
        UNION ALL
        SELECT coalesce(pa.duplicate_of, pa.id) AS kept, CASE WHEN q.payload ->> 'amount' ~ '^[0-9]{1,16}(\\.[0-9]{1,4})?$' THEN (q.payload ->> 'amount')::numeric ELSE 0 END AS amount, q.payload ->> 'currency' AS currency
          FROM ludy_kernel.proposal q
          JOIN ludy_kernel.party pa ON pa.org_id = q.org_id AND pa.id::text = pg_catalog.lower(q.payload ->> 'partyId')
         WHERE q.org_id = ${ctx.orgId}::uuid AND q.command = ${SUPPLIER_PAYMENT_COMMAND} AND q.status = 'pending'
      )
      SELECT asked.id AS party_id, count(*)::int AS count, coalesce(sum(w.amount) FILTER (WHERE w.currency = ${bookCurrency}), 0)::text AS amount
        FROM asked
        JOIN waiting w ON w.kept = asked.kept
       GROUP BY asked.id
       ORDER BY asked.id`.execute(ctx.trx);
    return zFinanceSupplierPaymentsWaitingSignals.parse(rows.map((r) => ({ partyId: r.party_id, count: r.count, amount: money(r.amount).toFixed() })));
  },
});

export const supplierPaymentCommands = [supplierPaymentPrepare, supplierPaymentRecord, supplierPaymentConfirmAccount, supplierPaymentCancel];
export const supplierPaymentQueries = [supplierPaymentList, financeSupplierPaymentsWaitingSignals];
