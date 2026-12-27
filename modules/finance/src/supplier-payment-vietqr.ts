// SPDX-License-Identifier: AGPL-3.0-only
// MFA-gated VietQR scan-to-pay read query and handover command for one approved VND supplier payment (#10711, Wave 6C-2A).
// Non-custodial: Ludy never initiates bank transfers. This sensitive read builds a standard EMVCo / NAPAS 247
// (QRIBFTTA) payload using `vietQrForBank` from `@ludy/l10n-vn` so an OPC or micro-SME owner can scan and pay
// an approved TK 331 supplier bill from their banking app instead of exporting a bulk `.xlsx` bank file.
//
// Security invariants mirrored from `finance.supplier_payment.bank_file.get`:
//   - owner/admin role only, user actor only (never member, viewer, system, worker, or AI/MCP);
//   - fresh MFA step-up within 5 minutes (policy P11, `stepUp: true` + handler guard);
//   - before_read metadata-only audit event (never records account number, holder, supplier name, amount, or qrPayload);
//   - refuses non-approved payments, already-exported payments unless `reexport: true` confirms,
//     24h new/changed-account hold (database clock), changed/retired pinned account, voided/mismatched invoice,
//     amount mismatch against frozen proposal, non-VND currency, or unsupported bank BIN;
//   - unseals the pinned supplier bank account strictly scoped to `(org_id, legal_entity_id, party_id)` only after
//     every pre-check and the audit row succeed.
import type { MemberRole } from '@ludy/db';
import {
  SUPPLIER_PAYMENT_COMMAND,
  zSupplierPaymentVietQr,
  zSupplierPaymentVietQrHandover,
  zSupplierPaymentVietQrQuery,
  type SupplierPaymentVietQr,
  type SupplierPaymentVietQrHandoverResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { VN_BANKS, money, vietQrBinOf, vietQrForBank } from '@ludy/l10n-vn';
import { sql } from 'kysely';
import { foldVietnamese } from './domain/portal-status.ts';
import { VIETQR_WIRE_TAG_MAX, normalizeTagSegment } from './domain/vietqr-collection.ts';
import {
  assertSupplierPaymentPayable,
  assertSupplierPaymentStepUp,
  cleanBankText,
  openSupplierBankAccounts,
} from './supplier-payment-bank-file.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const VIETQR_AMOUNT_MAX_CHARS = 13;

export const SUPPLIER_VIETQR_MEMO_PREFIX = 'TTHD';
const MEMO_BODY_MAX = VIETQR_WIRE_TAG_MAX - SUPPLIER_VIETQR_MEMO_PREFIX.length;

function normalizeBankKey(value: string): string {
  return foldVietnamese(value).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Exact lookup map from normalized `VN_BANKS` code, shortName, or official Vietnamese full name to bank code.
// Never uses substring matching so banks without a verified BIN (such as "Cake by VPBank") can never match another bank.
const BANK_CODE_BY_KEY: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  const register = (key: string, code: string): void => {
    if (key !== '' && !map.has(key)) map.set(key, code);
  };
  for (const bank of VN_BANKS) {
    register(normalizeBankKey(bank.code), bank.code);
    register(normalizeBankKey(bank.shortName), bank.code);
    register(normalizeBankKey(bank.name), bank.code);
  }
  for (const bank of VN_BANKS) {
    const shortKey = normalizeBankKey(bank.shortName);
    register(`NGANHANG${shortKey}`, bank.code);
    register(`NH${shortKey}`, bank.code);
  }
  // Common Vietnamese spellings for Military Commercial Joint Stock Bank (`MB` / `MBB`).
  register('MBBANK', 'MBB');
  register('NGANHANGMBBANK', 'MBB');
  register('NHMBBANK', 'MBB');
  return map;
})();

/**
 * Resolves a stored `supplier_bank_account.bank_name` to its `VN_BANKS` code and verified 6-digit NAPAS BIN,
 * or returns null when the bank name is unrecognized or has no verified transfer-supported BIN in `VN_BANK_BINS`.
 */
export function resolveSupplierBankForVietQr(bankName: string): { code: string; bin: string } | null {
  const key = normalizeBankKey(bankName);
  if (key === '') return null;
  const code = BANK_CODE_BY_KEY.get(key);
  if (!code) return null;
  const bin = vietQrBinOf(code);
  if (!bin) return null;
  return { code, bin };
}

/**
 * Builds a deterministic, ASCII-safe, zero-PII transfer memo matching `VIETQR_MEMO_PATTERN` (`^[A-Za-z0-9]{1,25}$`).
 * Preserves the normalized invoice number after `TTHD` (compacting leading zeros or keeping the trailing 21 chars
 * when longer than 21 chars) so `matchesSupplierPaymentMemo` ranks the returning bank statement line as `amount_note`.
 */
export function buildSupplierPaymentVietQrMemo(invoiceNumber: string | null | undefined, paymentId: string): string {
  const cleanInvoice = normalizeTagSegment(invoiceNumber ?? '');
  if (cleanInvoice.length === 0) {
    const fallback = paymentId.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 12);
    return `${SUPPLIER_VIETQR_MEMO_PREFIX}${fallback || 'PAYMENT'}`;
  }
  if (cleanInvoice.length <= MEMO_BODY_MAX) {
    return `${SUPPLIER_VIETQR_MEMO_PREFIX}${cleanInvoice}`;
  }
  const compact = cleanInvoice.replace(/^0+(?=[0-9])/, '');
  if (compact.length <= MEMO_BODY_MAX) {
    return `${SUPPLIER_VIETQR_MEMO_PREFIX}${compact}`;
  }
  return `${SUPPLIER_VIETQR_MEMO_PREFIX}${compact.slice(-MEMO_BODY_MAX)}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Checks whether a bank statement description matches a supplier payment's invoice number either via
 * the deterministic VietQR memo token (`TTHD...`) or the raw invoice number, both bounded by
 * non-alphanumeric delimiters (so a short memo like `TTHD1` or invoice `1` never matches `TTHD12345`).
 */
export function matchesSupplierPaymentMemo(
  description: string,
  invoiceNumber: string | null | undefined,
  paymentId: string,
): boolean {
  const foldedDesc = foldVietnamese(description).toUpperCase();
  if (foldedDesc.trim() === '') return false;
  const memo = buildSupplierPaymentVietQrMemo(invoiceNumber, paymentId);
  const tokenPattern = new RegExp(`(?<![A-Z0-9])${memo}(?![A-Z0-9])`);
  if (tokenPattern.test(foldedDesc)) return true;

  const foldedInvoice = foldVietnamese(invoiceNumber ?? '').toUpperCase();
  if (foldedInvoice === '' || !/[A-Z0-9]/.test(foldedInvoice)) return false;
  const rawPattern = new RegExp(`(?<![A-Z0-9])${escapeRegExp(foldedInvoice)}(?![A-Z0-9])`);
  return rawPattern.test(foldedDesc);
}

interface VietQrCandidate {
  id: string;
  legal_entity_id: string;
  party_id: string;
  status: string;
  currency: string;
  amount: string;
  entity_allowed: boolean;
  ready: boolean;
  account_ok: boolean;
  doc_ok: boolean;
  voided: boolean;
  in_disbursement: boolean;
  frozen: string | null;
  export_count: number;
  exported_at: Date | null;
  number_sealed: string | null;
  holder_sealed: string | null;
  bank_name: string | null;
  supplier_name: string | null;
  invoice_number: string | null;
  due_date: string | null;
}

function assertSupplierPaymentVietQrEligible(
  row: VietQrCandidate | undefined,
  paymentId: string,
  reexport: boolean,
): { row: VietQrCandidate; supplierName: string; bankName: string; resolvedBank: { code: string; bin: string }; amountVnd: string } {
  if (!row || !row.entity_allowed) {
    throw new DomainError('SUPPLIER_PAYMENT_NOT_FOUND', 404, 'Không tìm thấy khoản chi này', { paymentId });
  }

  assertSupplierPaymentPayable(row, {
    checkReexport: true,
    reexport,
    verb: 'tạo',
    object: 'mã VietQR',
  });

  if (row.in_disbursement) {
    throw new DomainError(
      'SUPPLIER_PAYMENT_IN_DISBURSEMENT',
      409,
      'Khoản chi đang nằm trong một lô chi hộ tự động nên không thể tạo mã VietQR hoặc bàn giao thủ công',
      { paymentId: row.id },
    );
  }

  const supplierName = cleanBankText(row.supplier_name ?? '');
  if (!row.doc_ok || supplierName === '') {
    throw new DomainError('SUPPLIER_PAYMENT_DOCUMENT', 409, 'Hóa đơn hoặc thông tin nhà cung cấp của khoản chi không hợp lệ', { paymentId: row.id });
  }

  if (row.currency.trim().toUpperCase() !== 'VND') {
    throw new DomainError('SUPPLIER_PAYMENT_CURRENCY', 422, 'Chỉ khoản chi bằng VND mới tạo được mã VietQR', { paymentId: row.id });
  }

  const amountDecimal = money(row.amount);
  const amountVnd = amountDecimal.toFixed(0);
  if (!amountDecimal.isInteger() || amountDecimal.lte(0) || amountVnd.length > VIETQR_AMOUNT_MAX_CHARS) {
    throw new DomainError('SUPPLIER_PAYMENT_AMOUNT_MISMATCH', 422, 'Số tiền khoản chi phải là số nguyên dương VND để tạo mã VietQR', { paymentId: row.id });
  }

  const bankName = cleanBankText(row.bank_name ?? '');
  const resolvedBank = resolveSupplierBankForVietQr(bankName);
  if (!resolvedBank) {
    throw new DomainError(
      'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK',
      422,
      'Ngân hàng của nhà cung cấp chưa có mã BIN VietQR được xác minh; hãy dùng file chuyển khoản ngân hàng',
      { paymentId: row.id },
    );
  }

  return { row, supplierName, bankName, resolvedBank, amountVnd };
}

export const supplierPaymentVietQrGet = defineQuery({
  name: 'finance.supplier_payment.vietqr.get',
  input: zSupplierPaymentVietQrQuery,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  target: (input) => ({ type: 'finance.supplier_payment', id: input.paymentId.toLowerCase() }),
  // Metadata-only audit detail written before any sealed bank field is read or decrypted.
  auditDetail: () => ({ kind: 'supplier_payment_vietqr' }),
  handler: async (ctx, input): Promise<SupplierPaymentVietQr> => {
    assertSupplierPaymentStepUp(ctx.actor);
    const paymentId = input.paymentId.toLowerCase();
    const { rows } = await sql<VietQrCandidate>`
      SELECT p.id, p.legal_entity_id, p.party_id, p.status, p.currency, p.amount::text AS amount,
             coalesce(
               '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
                 OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]),
               false
             ) AS entity_allowed,
             (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS ready,
             (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash
              AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
             (d.id IS NOT NULL AND d.direction = 'purchase' AND d.party_id = p.party_id AND d.legal_entity_id = p.legal_entity_id) AS doc_ok,
             (v.document_id IS NOT NULL) AS voided,
             EXISTS (
               SELECT 1 FROM ludy_finance.disbursement_batch_item i
               WHERE i.org_id = p.org_id
                 AND (i.supplier_payment_id = p.id OR i.purchase_document_id = p.purchase_document_id)
                 AND (
                   i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                   OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
                 )
             ) AS in_disbursement,
             (q.payload ->> 'amount') AS frozen,
             p.export_count, p.exported_at,
             a.number_sealed, a.account_holder_sealed AS holder_sealed, a.bank_name,
             pa.name AS supplier_name, d.invoice_number,
             pg_catalog.to_char(d.due_date, 'YYYY-MM-DD') AS due_date
        FROM ludy_finance.supplier_payment p
        LEFT JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
        LEFT JOIN ludy_finance.purchase_document d ON d.org_id = p.org_id AND d.id = p.purchase_document_id
        LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
        LEFT JOIN ludy_kernel.proposal q ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
       WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${paymentId}::uuid`.execute(ctx.trx);

    const { row, supplierName, bankName, resolvedBank, amountVnd } = assertSupplierPaymentVietQrEligible(
      rows[0],
      paymentId,
      input.reexport === true,
    );

    // Only unseal the supplier's bank account after every guard and the before_read audit row succeed.
    const [opened] = await openSupplierBankAccounts(ctx, [row], { verb: 'tạo', object: 'mã VietQR' });
    if (!opened) {
      throw new DomainError('SUPPLIER_PAYMENT_ACCOUNT_ERASED', 422, 'Dữ liệu ngân hàng của nhà cung cấp đã bị xóa', { paymentId: row.id });
    }

    const memo = buildSupplierPaymentVietQrMemo(row.invoice_number, row.id);
    const qrPayload = vietQrForBank(resolvedBank.code, {
      accountNumber: opened.account,
      amount: amountVnd,
      memo,
    });
    if (qrPayload === null) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_VIETQR_PAYLOAD_INVALID',
        422,
        'Không thể tạo mã VietQR hợp lệ từ thông tin tài khoản ngân hàng này',
        { paymentId: row.id },
      );
    }

    return zSupplierPaymentVietQr.parse({
      paymentId: row.id,
      supplierName,
      bankName,
      bankBin: resolvedBank.bin,
      accountNumber: opened.account,
      accountHolder: opened.holder,
      amount: amountVnd,
      currency: 'VND',
      memo,
      qrPayload,
      invoiceNumber: cleanBankText(row.invoice_number ?? ''),
      dueDate: row.due_date,
    });
  },
});

// Explicit MFA-gated hand-over confirmation after paying a supplier bill via VietQR (#10711).
// Locks the payment row (`FOR UPDATE OF p`), re-verifies every VietQR eligibility guard (including verified NAPAS BIN,
// VND integer amount, frozen proposal amount, 24h hold, pinned account, and reexport confirmation) in one transaction
// without unsealing the account number, then stamps `exported_at`/`first_exported_at`/`export_count` for settlement matching.
export const supplierPaymentVietQrConfirmHandover = defineCommand({
  name: 'finance.supplier_payment.vietqr.confirm_handover',
  input: zSupplierPaymentVietQrHandover,
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.supplier_payment', id: input.paymentId.toLowerCase() }),
  handler: async (ctx, input): Promise<SupplierPaymentVietQrHandoverResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ một chủ sở hữu hoặc quản trị viên mới xác nhận bàn giao VietQR');
    }
    assertSupplierPaymentStepUp(ctx.actor);
    const paymentId = input.paymentId.toLowerCase();
    const reexport = input.reexport === true;

    // Acquire row lock FIRST in its own statement so READ COMMITTED snapshots after lock wakeup
    // always observe committed disbursement_batch_item changes from racing reconcile_status/approve_dispatch.
    await sql`
      SELECT p.id FROM ludy_finance.supplier_payment p
       WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${paymentId}::uuid
       FOR UPDATE OF p
    `.execute(ctx.trx);

    const { rows } = await sql<VietQrCandidate>`
      SELECT p.id, p.legal_entity_id, p.party_id, p.status, p.currency, p.amount::text AS amount,
             coalesce(
               '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
                 OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]),
               false
             ) AS entity_allowed,
             (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS ready,
             (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash
              AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
             (d.id IS NOT NULL AND d.direction = 'purchase' AND d.party_id = p.party_id AND d.legal_entity_id = p.legal_entity_id) AS doc_ok,
             (v.document_id IS NOT NULL) AS voided,
             EXISTS (
               SELECT 1 FROM ludy_finance.disbursement_batch_item i
               WHERE i.org_id = p.org_id
                 AND (i.supplier_payment_id = p.id OR i.purchase_document_id = p.purchase_document_id)
                 AND (
                   i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                   OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
                 )
             ) AS in_disbursement,
             (q.payload ->> 'amount') AS frozen,
             p.export_count, p.exported_at,
             NULL::text AS number_sealed, NULL::text AS holder_sealed, a.bank_name,
             pa.name AS supplier_name, d.invoice_number,
             NULL::text AS due_date
        FROM ludy_finance.supplier_payment p
        LEFT JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
        LEFT JOIN ludy_finance.purchase_document d ON d.org_id = p.org_id AND d.id = p.purchase_document_id
        LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
        LEFT JOIN ludy_kernel.proposal q ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
       WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${paymentId}::uuid
         FOR UPDATE OF p`.execute(ctx.trx);

    const { row } = assertSupplierPaymentVietQrEligible(rows[0], paymentId, reexport);

    const updated = await sql<{ before: number }>`
      UPDATE ludy_finance.supplier_payment
         SET exported_by = ${ctx.actor.userId}::uuid,
             export_count = export_count + 1
       WHERE org_id = ${ctx.orgId}::uuid
         AND id = ${row.id}::uuid
         AND status = 'approved'
         AND (${reexport}::boolean OR export_count = 0)
      RETURNING (export_count - 1) AS before`.execute(ctx.trx);

    if (updated.rows.length !== 1) {
      throw new DomainError('SUPPLIER_PAYMENT_ALREADY_EXPORTED', 409, 'Khoản chi này đã được ghi nhận chuyển khoản; xác nhận lại nếu thật sự cần', {
        paymentId: row.id,
      });
    }

    const before = updated.rows[0]?.before ?? 0;
    ctx.audit({
      paymentId: row.id,
      currency: 'VND',
      channel: 'vietqr',
      reexport,
      again: before > 0,
    });
    return { paymentId: row.id, marked: true };
  },
});

export const supplierPaymentVietQrCommands = [supplierPaymentVietQrConfirmHandover];
export const supplierPaymentVietQrQueries = [supplierPaymentVietQrGet];
