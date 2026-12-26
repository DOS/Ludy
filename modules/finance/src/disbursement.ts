// SPDX-License-Identifier: AGPL-3.0-only
// Supplier batch payout / disbursement ("Chi ho") commands and queries (Wave 26-1, Refs #12946).
// Enforces Layer 1 kill-switches, Layer 2 R3 MFA / four-eyes / 24h holds / VND caps / mutual exclusion,
// and Layer 3 proposal-only reconciliation (zero automatic ledger posting).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DISBURSEMENT_PROVIDERS,
  type DisbursementBatchStatus,
  type DisbursementItemStatus,
  type DisbursementProviderDb,
} from '@ludy/db';
import { Decimal, money, resolveCanonicalVnBankCode, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertUsableAccounts } from './accounts.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { lockFxPartyBalance } from './fx-settlement.ts';
import { validateVoucherInvoiceAllocations } from './invoice-allocations.ts';
import { namedPaymentsByDocument } from './named-receipts.ts';
const VOUCHER_COMMAND = 'finance.voucher.record';
import {
  suggestDisbursementBatch,
  type DisbursementBatchSuggestion,
  type DisbursementCandidate,
} from './domain/disbursement-advisor.ts';
const SUPPLIER_PAYMENT_COMMAND = 'finance.supplier_payment.record';

const MANAGERS = ['owner', 'admin'] as const;
const OWNERS = ['owner'] as const;
const SYSTEM_ONLY = 'system' as const;

export const DISBURSEMENT_BATCH_KIND = 'finance.disbursement_batch';
export const DISBURSEMENT_BATCH_COMMAND = 'finance.disbursement_batch.approve_dispatch';
export const DISBURSEMENT_EVENT_QUEUED = 'finance.disbursement_batch.queued';

export const DEFAULT_MAX_BATCH_VND = '50000000.0000';
export const DEFAULT_MAX_DAILY_VND = '100000000.0000';
export const SYSTEM_CEILING_BATCH_VND = '500000000.0000';
export const SYSTEM_CEILING_DAILY_VND = '1000000000.0000';

const zUuid = z.string().uuid();
const zVndAmount = z
  .string()
  .regex(
    /^(?:(?:0\.(?=\d{1,4}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,4})?))$/,
    'Số tiền VND phải là chuỗi thập phân dương',
  );

export const isLiveTingeeDisbursementEnabled = (): boolean =>
  process.env.TINGEE_DISBURSEMENT_ENABLED === 'true';

export const isSandboxDisbursementEnabled = (): boolean =>
  process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED === 'true';

export function assertDisbursementProviderEnabled(provider: DisbursementProviderDb): void {
  if (provider === 'disbursement_tingee' && !isLiveTingeeDisbursementEnabled()) {
    throw new DomainError(
      'DISBURSEMENT_DISABLED',
      403,
      'Chi hộ tự động qua Tingee đang tắt trên hệ thống; hãy xuất file chuyển khoản thủ công',
    );
  }
  if (provider === 'disbursement_sandbox' && !isSandboxDisbursementEnabled()) {
    throw new DomainError(
      'DISBURSEMENT_DISABLED',
      403,
      'Môi trường sandbox chi hộ đang tắt trên hệ thống',
    );
  }
}

export function disbursementIdempotencyKey(orgId: string, batchId: string, supplierPaymentId: string): string {
  const hex = createHash('sha256')
    .update(`${orgId.toLowerCase()}:${batchId.toLowerCase()}:${supplierPaymentId.toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `LUDY-${hex}`;
}

export const disbursementHookKey = (): string => randomBytes(16).toString('base64url');
export const disbursementHookKeyHash = (key: string): string =>
  createHash('sha256').update(key, 'utf8').digest('hex');

export async function lockOrgDisbursementCap(trx: CommandContext['trx'], orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.disbursement_cap:${orgId}`}, 0))`.execute(
    trx,
  );
}

export async function getOrgDisbursementPolicy(
  trx: CommandContext['trx'],
  orgId: string,
): Promise<{ maxBatchAmountVnd: string; maxDailyAmountVnd: string; isCustom: boolean; updatedAt: string | null }> {
  const row = await trx
    .selectFrom('ludy_finance.disbursement_limit_policy')
    .select(['max_batch_amount_vnd', 'max_daily_amount_vnd', 'updated_at'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  if (!row) {
    return {
      maxBatchAmountVnd: DEFAULT_MAX_BATCH_VND,
      maxDailyAmountVnd: DEFAULT_MAX_DAILY_VND,
      isCustom: false,
      updatedAt: null,
    };
  }
  return {
    maxBatchAmountVnd: money(row.max_batch_amount_vnd).toFixed(4),
    maxDailyAmountVnd: money(row.max_daily_amount_vnd).toFixed(4),
    isCustom: true,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

export async function vietnamToday(trx: CommandContext['trx']): Promise<string> {
  const { rows } = await sql<{ day: string }>`
    SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS day
  `.execute(trx);
  return rows[0]?.day ?? new Date().toISOString().slice(0, 10);
}

export async function dailyDisbursementSpent(
  trx: CommandContext['trx'],
  orgId: string,
  day: string,
): Promise<string> {
  const { rows } = await sql<{ total: string }>`
    SELECT COALESCE(SUM(i.amount), 0)::text AS total
    FROM ludy_finance.disbursement_batch_item i
    WHERE i.org_id = ${orgId}::uuid
      AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
      AND (i.cap_date = ${day}::date OR (i.cap_date IS NULL AND i.status = 'queued'))
  `.execute(trx);
  return money(rows[0]?.total ?? '0').toFixed(4);
}

interface LockedPaymentRow {
  id: string;
  legal_entity_id: string;
  party_id: string;
  purchase_document_id: string;
  amount: string;
  currency: string;
  status: string;
  export_count: number;
  payable_after: Date | null;
  ready: boolean;
  account_ok: boolean;
  bank_name: string | null;
  voided: boolean;
  frozen: string | null;
  in_disbursement: boolean;
  doc_in_disbursement: boolean;
  entity_allowed: boolean;
}

function disbursementVoucherAccounts(regime: ReturnType<typeof regimeOf>): { cashAccount: string; apAccount: string } | null {
  if (regime === 'tt133') return { cashAccount: '1121', apAccount: '331' };
  if (regime === 'tt99') return { cashAccount: '112', apAccount: '331' };
  if (isInternationalRegime(regime)) {
    return {
      cashAccount: accountFor(regime, 'bank_account'),
      apAccount: accountFor(regime, 'accounts_payable'),
    };
  }
  return null;
}

async function hasSufficientOpenApBalance(
  ctx: CommandContext,
  items: ReadonlyArray<{ purchaseDocumentId: string; amount: string }>,
  excludeBatchId?: string,
): Promise<boolean> {
  if (items.length === 0) return false;
  const docIds = [...new Set(items.map((i) => i.purchaseDocumentId.toLowerCase()))].sort();
  const { rows: docs } = await sql<{
    id: string;
    legal_entity_id: string;
    kept_party_id: string;
    total: string;
  }>`
    SELECT d.id,
           d.legal_entity_id,
           coalesce(pa.duplicate_of, pa.id) AS kept_party_id,
           d.total::text AS total
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.party pa ON pa.org_id = d.org_id AND pa.id = d.party_id
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.id = ANY(${docIds}::uuid[])
      AND d.direction = 'purchase'
      AND d.total > 0
  `.execute(ctx.trx);

  const docById = new Map(docs.map((d) => [d.id.toLowerCase(), d]));
  if (docById.size !== docIds.length) return false;

  const today = await vietnamToday(ctx.trx);
  const accountsByEntity = new Map<string, { cashAccount: string; apAccount: string }>();
  const docIdsByPrefix = new Map<string, string[]>();
  for (const doc of docs) {
    let accts = accountsByEntity.get(doc.legal_entity_id);
    if (!accts) {
      const regime = regimeOf(await booksOn(ctx, doc.legal_entity_id, today));
      const resolved = disbursementVoucherAccounts(regime);
      if (!resolved) return false;
      try {
        await assertUsableAccounts(ctx, [resolved.cashAccount, resolved.apAccount], {
          legalEntityId: doc.legal_entity_id,
          date: today,
        });
      } catch (err) {
        if (err instanceof DomainError && (err.code === 'UNKNOWN_ACCOUNT' || err.code === 'ACCOUNT_INACTIVE')) {
          return false;
        }
        throw err;
      }
      accts = resolved;
      accountsByEntity.set(doc.legal_entity_id, accts);
    }
    const list = docIdsByPrefix.get(accts.apAccount) ?? [];
    list.push(doc.id);
    docIdsByPrefix.set(accts.apAccount, list);
  }

  const namedPaid = new Map<string, DecimalValue>();
  for (const [apPrefix, prefixDocIds] of docIdsByPrefix) {
    const partial = await namedPaymentsByDocument(ctx, prefixDocIds, undefined, apPrefix);
    for (const [k, v] of partial) namedPaid.set(k, v);
  }

  const batchByDoc = new Map<string, DecimalValue>();
  const batchByParty = new Map<
    string,
    {
      legalEntityId: string;
      keptPartyId: string;
      total: DecimalValue;
      docTotals: Map<string, DecimalValue>;
    }
  >();

  for (const item of items) {
    const docId = item.purchaseDocumentId.toLowerCase();
    const doc = docById.get(docId);
    if (!doc) return false;
    const itemAmt = money(item.amount);
    const paid = namedPaid.get(docId) ?? money('0');
    const remainingOpen = Decimal.max(money('0'), money(doc.total).minus(paid));
    if (remainingOpen.lt(itemAmt)) return false;

    const nextDocSum = (batchByDoc.get(docId) ?? money('0')).plus(itemAmt);
    if (nextDocSum.gt(remainingOpen)) return false;
    batchByDoc.set(docId, nextDocSum);

    const partyKey = `${doc.legal_entity_id}:${doc.kept_party_id}`;
    const existingParty = batchByParty.get(partyKey);
    if (existingParty) {
      existingParty.total = existingParty.total.plus(itemAmt);
      existingParty.docTotals.set(docId, (existingParty.docTotals.get(docId) ?? money('0')).plus(itemAmt));
    } else {
      batchByParty.set(partyKey, {
        legalEntityId: doc.legal_entity_id,
        keptPartyId: doc.kept_party_id,
        total: itemAmt,
        docTotals: new Map([[docId, itemAmt]]),
      });
    }
  }

  // Verify net AP control ledger balance (331 / international AP) per (legalEntityId, keptPartyId)
  // minus any other live disbursement items for that supplier whose voucher is not yet posted
  // (capped per item at its invoice's remaining open amount so an item settled via a separate
  // manual allocated voucher is never subtracted twice).
  for (const group of batchByParty.values()) {
    const apPrefix = accountsByEntity.get(group.legalEntityId)?.apAccount ?? '331';
    const partyGroupIdsSql = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${group.keptPartyId}::uuid OR pg.duplicate_of = ${group.keptPartyId}::uuid)`;
    const { rows: balRows } = await sql<{ balance: string }>`
      SELECT coalesce(pg_catalog.sum(l.credit - l.debit), 0)::text AS balance
      FROM ludy_finance.journal_line l
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${group.legalEntityId}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), apPrefix)}
        AND l.party_id IN (${partyGroupIdsSql})
    `.execute(ctx.trx);
    const { rows: unpostedItems } = await sql<{
      purchase_document_id: string;
      amount: string;
      doc_total: string;
    }>`
      SELECT i.purchase_document_id, i.amount::text AS amount, d.total::text AS doc_total
      FROM ludy_finance.disbursement_batch_item i
      JOIN ludy_finance.supplier_payment sp
        ON sp.org_id = i.org_id AND sp.id = i.supplier_payment_id
      JOIN ludy_finance.purchase_document d
        ON d.org_id = i.org_id AND d.id = i.purchase_document_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.legal_entity_id = ${group.legalEntityId}::uuid
        AND sp.party_id IN (${partyGroupIdsSql})
        AND i.status IN ('queued', 'submitting', 'submitted', 'ambiguous', 'succeeded')
        ${excludeBatchId ? sql`AND i.batch_id <> ${excludeBatchId}::uuid` : sql``}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.cash_voucher cv
          WHERE cv.org_id = i.org_id
            AND i.voucher_proposal_id IS NOT NULL
            AND cv.proposal_id = i.voucher_proposal_id
        )
    `.execute(ctx.trx);
    let otherUnposted = money('0');
    if (unpostedItems.length > 0) {
      const otherDocIds = [...new Set(unpostedItems.map((u) => u.purchase_document_id.toLowerCase()))];
      const otherNamedPaid = await namedPaymentsByDocument(ctx, otherDocIds, undefined, apPrefix);
      for (const u of unpostedItems) {
        const paid = otherNamedPaid.get(u.purchase_document_id.toLowerCase()) ?? money('0');
        const remainingOpen = Decimal.max(money('0'), money(u.doc_total).minus(paid));
        otherUnposted = otherUnposted.plus(Decimal.min(money(u.amount), remainingOpen));
      }
    }
    const availableBalance = money(balRows[0]?.balance ?? '0').minus(otherUnposted);
    if (availableBalance.lt(group.total)) return false;

    // Also run the exact FIFO voucher invoice allocation validator that reconcile_status will use
    // so plain unallocated manual 331 vouchers on multi-invoice suppliers fail closed before wiring funds.
    const allocations = [...group.docTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([documentId, amt]) => ({ documentId, amount: amt.toDecimalPlaces(0).toFixed(0) }));
    const allocLineTotal = allocations.reduce((sum, a) => sum.plus(money(a.amount)), money('0'));
    try {
      await validateVoucherInvoiceAllocations(ctx, {
        type: 'bank_debit',
        date: today,
        legalEntityId: group.legalEntityId,
        partyGroupId: group.keptPartyId,
        lines: [{ account: apPrefix, amount: allocLineTotal.toFixed(0) }],
        invoiceAllocations: allocations,
      });
    } catch (err) {
      if (
        err instanceof DomainError &&
        (err.code.startsWith('INVOICE_ALLOCATION_') || err.code === 'INVOICE_FEE_SETTLEMENT_PENDING')
      ) {
        return false;
      }
      throw err;
    }
  }

  return true;
}

async function lockPartyApBalancesForPayments(
  ctx: CommandContext,
  paymentIds: readonly string[],
): Promise<void> {
  if (paymentIds.length === 0) return;
  const { rows } = await sql<{ legal_entity_id: string; kept_party_id: string }>`
    SELECT DISTINCT p.legal_entity_id, coalesce(pa.duplicate_of, pa.id) AS kept_party_id
    FROM ludy_finance.supplier_payment p
    JOIN ludy_kernel.party pa ON pa.org_id = p.org_id AND pa.id = p.party_id
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ANY(${paymentIds}::uuid[])
    ORDER BY p.legal_entity_id ASC, kept_party_id ASC
  `.execute(ctx.trx);
  for (const r of rows) {
    await lockFxPartyBalance(ctx, r.legal_entity_id, 'purchase', r.kept_party_id);
  }
}

async function lockAndVerifyPaymentsForDisbursement(
  ctx: CommandContext,
  rawIds: readonly string[],
): Promise<{ payments: LockedPaymentRow[]; legalEntityId: string; totalAmount: string }> {
  const ids = [...new Set(rawIds.map((id) => id.toLowerCase()))].sort();
  if (ids.length === 0) {
    throw new DomainError('DISBURSEMENT_EMPTY', 422, 'Cần chọn ít nhất một khoản chi nhà cung cấp');
  }

  // Acquire party AP locks in sorted (legal_entity_id, kept_party_id) order BEFORE supplier_payment row locks
  // to match cash-voucher.ts lock ordering and serialize AP balance reads with concurrent manual vouchers.
  await lockPartyApBalancesForPayments(ctx, ids);

  // Acquire the deterministic ascending-id row lock FIRST in its own statement so READ COMMITTED snapshots
  // always observe concurrent bank_file.export / approve_dispatch commits cleanly.
  await sql`
    SELECT p.id FROM ludy_finance.supplier_payment p
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ANY (${ids}::uuid[])
    ORDER BY p.id
    FOR UPDATE OF p
  `.execute(ctx.trx);

  const { rows } = await sql<LockedPaymentRow>`
    SELECT p.id, p.legal_entity_id, p.party_id, p.purchase_document_id,
           p.amount::text AS amount, p.currency, p.status, p.export_count, p.payable_after,
           (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS ready,
           (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
           a.bank_name,
           (v.document_id IS NOT NULL) AS voided,
           (q.payload ->> 'amount') AS frozen,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.supplier_payment_id = p.id
               AND (
                 i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                 OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
               )
           ) AS in_disbursement,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.purchase_document_id = p.purchase_document_id
               AND (
                 i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                 OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
               )
           ) AS doc_in_disbursement,
           coalesce(
             '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
               OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]),
             false
           ) AS entity_allowed
    FROM ludy_finance.supplier_payment p
    LEFT JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
    LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
    LEFT JOIN ludy_kernel.proposal q ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ANY (${ids}::uuid[])
    ORDER BY p.id
  `.execute(ctx.trx);

  const byId = new Map(rows.filter((r) => r.entity_allowed).map((r) => [r.id, r]));
  for (const id of ids) {
    if (!byId.has(id)) {
      throw new DomainError('SUPPLIER_PAYMENT_NOT_FOUND', 404, 'Không tìm thấy khoản chi nhà cung cấp', { paymentId: id });
    }
  }

  const chosen = ids.map((id) => byId.get(id)!);
  const legalEntityId = chosen[0]!.legal_entity_id;
  let total = money('0');

  for (const p of chosen) {
    if (p.legal_entity_id !== legalEntityId) {
      throw new DomainError(
        'DISBURSEMENT_ENTITY_MIXED',
        422,
        'Một lô chi hộ chỉ gồm các khoản chi của cùng một pháp nhân',
        { paymentId: p.id },
      );
    }
    if (p.currency !== 'VND') {
      throw new DomainError('DISBURSEMENT_CURRENCY_VND_ONLY', 422, 'Chi hộ Tingee chỉ hỗ trợ đồng tiền VND', {
        paymentId: p.id,
      });
    }
    if (p.status !== 'approved') {
      throw new DomainError(
        'SUPPLIER_PAYMENT_NOT_APPROVED',
        409,
        'Khoản chi không còn ở trạng thái đã duyệt',
        { paymentId: p.id },
      );
    }
    if (p.export_count > 0) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_ALREADY_EXPORTED',
        409,
        'Khoản chi này đã được xuất file chuyển khoản thủ công; không thể chi hộ tự động',
        { paymentId: p.id },
      );
    }
    if (p.in_disbursement || p.doc_in_disbursement) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_IN_DISBURSEMENT',
        409,
        'Khoản chi hoặc hóa đơn này đã nằm trong một lô chi hộ đang xử lý',
        { paymentId: p.id },
      );
    }
    if (!p.ready) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_HELD',
        409,
        'Khoản chi đang trong thời gian giữ 24 giờ cho tài khoản ngân hàng mới',
        { paymentId: p.id },
      );
    }
    if (!p.account_ok) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_ACCOUNT_CHANGED',
        409,
        'Tài khoản ngân hàng của nhà cung cấp đã thay đổi sau khi duyệt; hãy tạo đề xuất chi mới',
        { paymentId: p.id },
      );
    }
    if (!p.bank_name || !resolveCanonicalVnBankCode(p.bank_name)) {
      throw new DomainError(
        'INVALID_BENEFICIARY_BANK_CODE',
        422,
        'Ngân hàng thụ hưởng của nhà cung cấp chưa được chuẩn hóa hoặc chưa hỗ trợ chi hộ; hãy cập nhật tên ngân hàng theo danh mục chuẩn',
        { paymentId: p.id },
      );
    }
    if (p.voided) {
      throw new DomainError('SUPPLIER_PAYMENT_DOCUMENT', 409, 'Hóa đơn của khoản chi đã bị hủy', { paymentId: p.id });
    }
    if (p.frozen !== null && !money(p.frozen).eq(money(p.amount))) {
      throw new DomainError('SUPPLIER_PAYMENT_AMOUNT_MISMATCH', 409, 'Số tiền khoản chi không khớp đề xuất đã duyệt', {
        paymentId: p.id,
      });
    }
    total = total.plus(money(p.amount));
  }

  const apOpenOk = await hasSufficientOpenApBalance(
    ctx,
    chosen.map((p) => ({ purchaseDocumentId: p.purchase_document_id, amount: p.amount })),
  );
  if (!apOpenOk) {
    throw new DomainError(
      'PRE_DISPATCH_GUARD',
      409,
      'Hóa đơn đã được thanh toán hoặc vượt số dư công nợ phải trả còn lại',
    );
  }

  return { payments: chosen, legalEntityId, totalAmount: total.toFixed(4) };
}

async function assertWithinVndCaps(
  trx: CommandContext['trx'],
  orgId: string,
  batchTotalStr: string,
): Promise<{ capDate: string; maxBatchAmountVnd: string; maxDailyAmountVnd: string; dailySpentVnd: string }> {
  await lockOrgDisbursementCap(trx, orgId);
  const policy = await getOrgDisbursementPolicy(trx, orgId);
  const capDate = await vietnamToday(trx);
  const dailySpentVnd = await dailyDisbursementSpent(trx, orgId, capDate);
  const batchTotal = money(batchTotalStr);
  const maxBatch = money(policy.maxBatchAmountVnd);
  const maxDaily = money(policy.maxDailyAmountVnd);
  const projectedDaily = money(dailySpentVnd).plus(batchTotal);

  if (batchTotal.gt(maxBatch)) {
    throw new DomainError(
      'DISBURSEMENT_CAP_EXCEEDED',
      422,
      `Tổng lô chi (${batchTotal.toFixed(0)} VND) vượt hạn mức mỗi lô (${maxBatch.toFixed(0)} VND)`,
      { batchTotal: batchTotalStr, maxBatchAmountVnd: policy.maxBatchAmountVnd },
    );
  }
  if (projectedDaily.gt(maxDaily)) {
    throw new DomainError(
      'DISBURSEMENT_CAP_EXCEEDED',
      422,
      `Tổng chi trong ngày (${projectedDaily.toFixed(0)} VND) vượt hạn mức ngày (${maxDaily.toFixed(0)} VND)`,
      { dailySpentVnd, batchTotal: batchTotalStr, maxDailyAmountVnd: policy.maxDailyAmountVnd },
    );
  }
  return {
    capDate,
    maxBatchAmountVnd: policy.maxBatchAmountVnd,
    maxDailyAmountVnd: policy.maxDailyAmountVnd,
    dailySpentVnd,
  };
}

function computeBatchStatus(statuses: readonly DisbursementItemStatus[]): DisbursementBatchStatus {
  if (statuses.length === 0) return 'cancelled';
  if (statuses.every((s) => s === 'cancelled')) return 'cancelled';
  if (statuses.every((s) => s === 'succeeded')) return 'succeeded';
  if (statuses.every((s) => s === 'failed')) return 'failed';
  if (statuses.some((s) => s === 'ambiguous')) return 'ambiguous';
  if (statuses.some((s) => s === 'submitting')) return 'submitting';
  if (statuses.some((s) => s === 'submitted')) return 'submitted';
  if (statuses.some((s) => s === 'queued')) return 'queued';
  if (statuses.some((s) => s === 'succeeded') && statuses.some((s) => s === 'failed')) return 'partial';
  return 'submitted';
}

// ============================================================================
// Commands
// ============================================================================

const zDisbursementLimitUpdate = z.strictObject({
  maxBatchAmountVnd: zVndAmount,
  maxDailyAmountVnd: zVndAmount,
});

export const disbursementLimitUpdate = defineCommand({
  name: 'finance.disbursement_limit.update',
  input: zDisbursementLimitUpdate,
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới cập nhật được hạn mức chi hộ');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất');
    }
    const batchCap = money(input.maxBatchAmountVnd);
    const dailyCap = money(input.maxDailyAmountVnd);
    if (batchCap.gt(money(SYSTEM_CEILING_BATCH_VND)) || dailyCap.gt(money(SYSTEM_CEILING_DAILY_VND))) {
      throw new DomainError('DISBURSEMENT_CAP_CEILING', 422, 'Hạn mức vượt ngưỡng trần hệ thống cho phép');
    }
    if (dailyCap.lt(batchCap)) {
      throw new DomainError('DISBURSEMENT_CAP_INVALID', 422, 'Hạn mức ngày phải lớn hơn hoặc bằng hạn mức mỗi lô');
    }

    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const existing = await ctx.trx
      .selectFrom('ludy_finance.disbursement_limit_policy')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const maxBatchStr = batchCap.toFixed(4);
    const maxDailyStr = dailyCap.toFixed(4);

    if (existing) {
      await ctx.trx
        .updateTable('ludy_finance.disbursement_limit_policy')
        .set({
          max_batch_amount_vnd: maxBatchStr,
          max_daily_amount_vnd: maxDailyStr,
          updated_by: ctx.actor.userId,
          updated_at: sql`pg_catalog.now()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_finance.disbursement_limit_policy')
        .values({
          org_id: ctx.orgId,
          max_batch_amount_vnd: maxBatchStr,
          max_daily_amount_vnd: maxDailyStr,
          updated_by: ctx.actor.userId,
        })
        .execute();
    }

    ctx.audit({ maxBatchAmountVnd: maxBatchStr, maxDailyAmountVnd: maxDailyStr });
    return { maxBatchAmountVnd: maxBatchStr, maxDailyAmountVnd: maxDailyStr };
  },
});

const zDisbursementBatchPrepare = z.strictObject({
  provider: z.enum(DISBURSEMENT_PROVIDERS),
  supplierPaymentIds: z.array(zUuid).min(1).max(100),
});

export const zDisbursementBatchApprovePayload = z.strictObject({
  provider: z.enum(DISBURSEMENT_PROVIDERS),
  legalEntityId: zUuid,
  supplierPaymentIds: z.array(zUuid).min(1).max(100),
  totalAmount: zVndAmount,
});

async function assertActiveDisbursementConnection(
  trx: CommandContext['trx'],
  orgId: string,
  provider: DisbursementProviderDb,
): Promise<void> {
  if (provider !== 'disbursement_tingee') return;
  const conn = await trx
    .selectFrom('ludy_kernel.channel_connection')
    .select('id')
    .where('org_id', '=', orgId)
    .where('provider', '=', 'disbursement_tingee')
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!conn) {
    throw new DomainError(
      'DISBURSEMENT_CONNECTION_NOT_FOUND',
      422,
      'Chưa có kết nối chi hộ Tingee đang hoạt động; chủ sở hữu cần thiết lập kết nối trước khi tạo lô chi hộ',
    );
  }
}

export const disbursementBatchPrepare = defineCommand({
  name: 'finance.disbursement_batch.prepare',
  input: zDisbursementBatchPrepare,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tạo được đề xuất chi hộ');
    }
    assertDisbursementProviderEnabled(input.provider);
    await assertActiveDisbursementConnection(ctx.trx, ctx.orgId, input.provider);
    // Lock org disbursement cap BEFORE party AP and supplier_payment locks to match mark_submitting lock order.
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const { payments, legalEntityId, totalAmount } = await lockAndVerifyPaymentsForDisbursement(
      ctx,
      input.supplierPaymentIds,
    );
    await assertWithinVndCaps(ctx.trx, ctx.orgId, totalAmount);
    const paymentIds = payments.map((p) => p.id);
    const payload = zDisbursementBatchApprovePayload.parse({
      provider: input.provider,
      legalEntityId,
      supplierPaymentIds: paymentIds,
      totalAmount,
    });
    return {
      kind: DISBURSEMENT_BATCH_KIND,
      command: DISBURSEMENT_BATCH_COMMAND,
      title: `Chi hộ ${payments.length} khoản (${money(totalAmount).toFixed(0)} VND)`.slice(0, 300),
      payload,
      legalEntityId,
    };
  },
});

export const disbursementBatchApproveDispatch = defineCommand({
  name: 'finance.disbursement_batch.approve_dispatch',
  input: z.object({ payload: zDisbursementBatchApprovePayload, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: DISBURSEMENT_BATCH_KIND,
  handler: async (ctx, { payload: input }) => {
    if (!ctx.proposalId) {
      throw new DomainError('PROPOSAL_REQUIRED', 403, 'Cần phê duyệt đề xuất R3 trước khi gửi chi hộ');
    }
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới duyệt được lô chi hộ');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất');
    }
    assertDisbursementProviderEnabled(input.provider);
    await assertActiveDisbursementConnection(ctx.trx, ctx.orgId, input.provider);

    // Layer 2: four-eyes check using authors / co_authors on ludy_kernel.proposal (matching supplier_payment_guard).
    const { rows: approverRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = ${ctx.orgId}::uuid AND m.role IN ('owner', 'admin')
    `.execute(ctx.trx);
    const approverCount = Number(approverRows[0]?.count ?? '0');

    const { rows: selfRows } = await sql<{ is_self: boolean }>`
      SELECT coalesce(
        EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(
            CASE WHEN pg_catalog.jsonb_typeof(p.authors) = 'array' THEN p.authors ELSE '[]'::jsonb END
          ) a
          WHERE a ->> 'type' IN ('user', 'co_author')
            AND pg_catalog.lower(a ->> 'id') = pg_catalog.lower(${ctx.actor.userId}::text)
        )
        OR (p.co_authors IS NOT NULL AND ${ctx.actor.userId}::uuid = ANY (p.co_authors)),
        false
      ) AS is_self
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${ctx.proposalId}::uuid
    `.execute(ctx.trx);

    const isSelfApproved = selfRows[0]?.is_self === true;
    if (approverCount > 1 && isSelfApproved) {
      throw new DomainError(
        'FOUR_EYES_REQUIRED',
        403,
        'Tổ chức có nhiều người duyệt; người tạo lô chi hộ không được tự phê duyệt',
      );
    }

    // Lock org disbursement cap BEFORE party AP and supplier_payment locks to match mark_submitting lock order.
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const { payments, legalEntityId, totalAmount } = await lockAndVerifyPaymentsForDisbursement(
      ctx,
      input.supplierPaymentIds,
    );
    if (legalEntityId !== input.legalEntityId || !money(totalAmount).eq(money(input.totalAmount))) {
      throw new DomainError('DISBURSEMENT_PAYLOAD_MISMATCH', 409, 'Thông tin lô chi hộ không khớp với đề xuất ban đầu');
    }

    const { capDate } = await assertWithinVndCaps(ctx.trx, ctx.orgId, totalAmount);

    const batchId = randomUUID();
    const stepUpAt = ctx.actor.mfaAt ? new Date(ctx.actor.mfaAt * 1000) : ctx.now;
    await ctx.trx
      .insertInto('ludy_finance.disbursement_batch')
      .values({
        org_id: ctx.orgId,
        id: batchId,
        legal_entity_id: legalEntityId,
        provider: input.provider,
        proposal_id: ctx.proposalId,
        approved_by: ctx.actor.userId,
        approver_step_up_at: stepUpAt,
        total_amount: totalAmount,
        currency: 'VND',
        status: 'queued',
      })
      .execute();

    for (const p of payments) {
      await ctx.trx
        .insertInto('ludy_finance.disbursement_batch_item')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          batch_id: batchId,
          supplier_payment_id: p.id,
          purchase_document_id: p.purchase_document_id,
          idempotency_key: disbursementIdempotencyKey(ctx.orgId, batchId, p.id),
          amount: money(p.amount).toFixed(4),
          status: 'queued',
          cap_date: capDate,
        })
        .execute();
    }

    ctx.audit({
      batchId,
      provider: input.provider,
      itemCount: payments.length,
      totalAmount,
      ownerOverride: approverCount === 1 && isSelfApproved,
    });
    await ctx.emit('finance.disbursement_batch.queued', {
      batchId,
      provider: input.provider,
      itemCount: payments.length,
      totalAmount,
    });

    return { batchId, status: 'queued' as const, itemCount: payments.length, totalAmount };
  },
});

const zDisbursementBatchCancel = z.strictObject({
  batchId: zUuid,
  reason: z.string().trim().min(1).max(300),
});

export const disbursementBatchCancel = defineCommand({
  name: 'finance.disbursement_batch.cancel',
  input: zDisbursementBatchCancel,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.disbursement_batch', id: input.batchId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới hủy được lô chi hộ');
    }
    const batch = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId.toLowerCase())
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('DISBURSEMENT_BATCH_NOT_FOUND', 404, 'Không tìm thấy lô chi hộ');
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .forUpdate()
      .execute();

    if (batch.status !== 'queued' || items.some((i) => i.status !== 'queued' && i.status !== 'failed')) {
      throw new DomainError(
        'DISBURSEMENT_ALREADY_SUBMITTED',
        409,
        'Lô chi hộ đã bắt đầu gửi lên ngân hàng nên không thể hủy',
      );
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({ status: 'cancelled', updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', '=', 'queued')
      .execute();

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({
        status: 'cancelled',
        cancelled_by: ctx.actor.userId,
        cancelled_at: sql`pg_catalog.now()`,
        cancel_reason: input.reason,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    ctx.audit({ batchId: batch.id, hasReason: true });
    return { batchId: batch.id, status: 'cancelled' as const };
  },
});

const zDisbursementMarkSubmitting = z.strictObject({
  batchId: zUuid,
  connectionId: zUuid.optional(),
});

export const disbursementBatchMarkSubmitting = defineCommand({
  name: 'finance.disbursement_batch.mark_submitting',
  input: zDisbursementMarkSubmitting,
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const { rows: batchRows } = await sql<{
      id: string;
      provider: DisbursementProviderDb;
      status: string;
      created_at: Date | string;
      hold_ready: boolean;
    }>`
      SELECT b.id, b.provider, b.status, b.created_at, (b.hold_until IS NULL OR b.hold_until <= pg_catalog.now()) AS hold_ready
      FROM ludy_finance.disbursement_batch b
      WHERE b.org_id = ${ctx.orgId}::uuid AND b.id = ${input.batchId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const batch = batchRows[0];
    if (!batch || batch.status !== 'queued') return { ready: false as const, reason: 'NOT_QUEUED' };
    if (!batch.hold_ready) return { ready: false as const, reason: 'HELD' };

    // Re-verify active Tingee connection (and exact connectionId when supplied) under lockOrgDisbursementCap
    // so disconnect_tingee / credential rotation cannot race mark_submitting.
    if (batch.provider === 'disbursement_tingee') {
      let connQuery = ctx.trx
        .selectFrom('ludy_kernel.channel_connection')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', 'disbursement_tingee')
        .where('status', '=', 'active');
      if (input.connectionId) {
        connQuery = connQuery.where('id', '=', input.connectionId.toLowerCase());
      }
      const activeConn = await connQuery.executeTakeFirst();
      if (!activeConn) {
        await ctx.trx
          .updateTable('ludy_finance.disbursement_batch_item')
          .set({ status: 'failed', provider_code: 'NO_ACTIVE_CONNECTION', updated_at: sql`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('batch_id', '=', batch.id)
          .where('status', '=', 'queued')
          .execute();
        const allAfter = await ctx.trx
          .selectFrom('ludy_finance.disbursement_batch_item')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('batch_id', '=', batch.id)
          .execute();
        await ctx.trx
          .updateTable('ludy_finance.disbursement_batch')
          .set({ status: computeBatchStatus(allAfter.map((r) => r.status)), updated_at: sql`pg_catalog.now()` })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', batch.id)
          .execute();
        return { ready: false as const, reason: 'NO_ACTIVE_CONNECTION' };
      }
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select(['id', 'supplier_payment_id', 'purchase_document_id', 'amount', 'cap_date'])
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', '=', 'queued')
      .forUpdate()
      .execute();
    if (items.length === 0) return { ready: false as const, reason: 'EMPTY' };

    // P1 TOCTOU guard: re-verify every linked supplier_payment, pinned bank account hash, 24h hold,
    // non-voided purchase document, and frozen proposal amount under FOR UPDATE OF p before submitting.
    const paymentIds = [...new Set(items.map((i) => i.supplier_payment_id))].sort();
    // Serialize with concurrent manual voucher posting in cash-voucher.ts lock order (party lock before supplier_payment).
    await lockPartyApBalancesForPayments(ctx, paymentIds);
    const { rows: guardRows } = await sql<{
      id: string;
      status: string;
      payable_ready: boolean;
      account_ok: boolean;
      voided: boolean;
      frozen_amount: string | null;
    }>`
      SELECT p.id, p.status,
             (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS payable_ready,
             (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash
              AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
             (v.document_id IS NOT NULL) AS voided,
             (q.payload ->> 'amount') AS frozen_amount
      FROM ludy_finance.supplier_payment p
      LEFT JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
      LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
      LEFT JOIN ludy_kernel.proposal q ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ANY(${paymentIds}::uuid[])
      ORDER BY p.id ASC
      FOR UPDATE OF p
    `.execute(ctx.trx);
    const guardById = new Map(guardRows.map((r) => [r.id, r]));
    const anyHeld = items.some((i) => guardById.get(i.supplier_payment_id)?.payable_ready === false);
    if (anyHeld) return { ready: false as const, reason: 'HELD' };

    const { rows: dupRows } = await sql<{ id: string }>`
      SELECT i.id
      FROM ludy_finance.disbursement_batch_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.batch_id <> ${batch.id}::uuid
        AND i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
        AND (
          i.supplier_payment_id = ANY(${paymentIds}::uuid[])
          OR i.purchase_document_id = ANY(${[...new Set(items.map((x) => x.purchase_document_id))]}::uuid[])
        )
      LIMIT 1
    `.execute(ctx.trx);

    const anyInvalid =
      dupRows.length > 0 ||
      items.some((i) => {
        const g = guardById.get(i.supplier_payment_id);
        if (!g) return true;
        if (g.status !== 'approved' || !g.account_ok || g.voided) return true;
        if (g.frozen_amount !== null && !money(g.frozen_amount).eq(money(i.amount))) return true;
        return false;
      }) ||
      !(await hasSufficientOpenApBalance(
        ctx,
        items.map((i) => ({ purchaseDocumentId: i.purchase_document_id, amount: i.amount })),
        batch.id,
      ));
    if (anyInvalid) {
      await ctx.trx
        .updateTable('ludy_finance.disbursement_batch_item')
        .set({ status: 'failed', provider_code: 'PRE_DISPATCH_GUARD', updated_at: sql`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('batch_id', '=', batch.id)
        .where('status', '=', 'queued')
        .execute();
      const allAfter = await ctx.trx
        .selectFrom('ludy_finance.disbursement_batch_item')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('batch_id', '=', batch.id)
        .execute();
      await ctx.trx
        .updateTable('ludy_finance.disbursement_batch')
        .set({ status: computeBatchStatus(allAfter.map((r) => r.status)), updated_at: sql`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batch.id)
        .execute();
      return { ready: false as const, reason: 'PRE_DISPATCH_GUARD' };
    }

    // Dispatch-time Vietnam-day accounting: re-verify daily cap for today's Vietnam date.
    // Count today's in-flight/settled items plus ONLY earlier queued batches by (created_at, id)
    // so two carried-over queued batches never deadlock each other when the daily cap is tightened.
    const today = await vietnamToday(ctx.trx);
    const policy = await getOrgDisbursementPolicy(ctx.trx, ctx.orgId);
    const { rows: otherRows } = await sql<{ total: string }>`
      SELECT COALESCE(SUM(i.amount), 0)::text AS total
      FROM ludy_finance.disbursement_batch_item i
      INNER JOIN ludy_finance.disbursement_batch ob
        ON ob.org_id = i.org_id AND ob.id = i.batch_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.batch_id <> ${batch.id}::uuid
        AND (
          (i.status IN ('submitting', 'submitted', 'succeeded', 'ambiguous') AND i.cap_date = ${today}::date)
          OR (
            i.status = 'queued'
            AND ob.total_amount <= ${policy.maxBatchAmountVnd}::numeric
            AND ob.total_amount <= ${policy.maxDailyAmountVnd}::numeric
            AND (ob.created_at < ${batch.created_at}::timestamptz OR (ob.created_at = ${batch.created_at}::timestamptz AND ob.id < ${batch.id}::uuid))
          )
        )
    `.execute(ctx.trx);
    const batchTotal = items.reduce((acc, i) => acc.plus(money(i.amount)), money('0'));
    if (batchTotal.gt(money(policy.maxBatchAmountVnd))) {
      return { ready: false as const, reason: 'BATCH_CAP_EXCEEDED' };
    }
    const projectedDaily = money(otherRows[0]?.total ?? '0').plus(batchTotal);
    if (projectedDaily.gt(money(policy.maxDailyAmountVnd))) {
      return { ready: false as const, reason: 'DAILY_CAP_EXCEEDED' };
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({
        status: 'submitting',
        cap_date: today,
        submitting_at: sql`pg_catalog.now()`,
        dispatched_at: sql`pg_catalog.now()`,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', '=', 'queued')
      .execute();

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({ status: 'submitting', updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    return { ready: true as const, capDate: today };
  },
});

export const disbursementItemClaimForSubmit = defineCommand({
  name: 'finance.disbursement_item.claim_for_submit',
  input: z.strictObject({
    idempotencyKey: z.string().regex(/^LUDY-[0-9a-f]{24}$/),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    const { rows } = await sql<{
      id: string;
      batch_id: string;
      supplier_payment_id: string;
      purchase_document_id: string;
    }>`
      SELECT i.id, i.batch_id, i.supplier_payment_id, i.purchase_document_id
      FROM ludy_finance.disbursement_batch_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.idempotency_key = ${input.idempotencyKey}
        AND i.status = 'submitting'
      FOR UPDATE OF i
    `.execute(ctx.trx);
    const claimedRow = rows[0];
    if (!claimedRow) return { claimed: false };

    // P0 guard: if a late success/mismatch webhook arrived for an earlier failed attempt on this
    // same payment or invoice while this batch was submitting, supersede this item instead of double-paying.
    const { rows: lateDupRows } = await sql<{ id: string }>`
      SELECT i.id
      FROM ludy_finance.disbursement_batch_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.id <> ${claimedRow.id}::uuid
        AND i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
        AND (
          i.supplier_payment_id = ${claimedRow.supplier_payment_id}::uuid
          OR i.purchase_document_id = ${claimedRow.purchase_document_id}::uuid
        )
      LIMIT 1
    `.execute(ctx.trx);
    if (lateDupRows.length > 0) {
      await ctx.trx
        .updateTable('ludy_finance.disbursement_batch_item')
        .set({
          status: 'failed',
          provider_code: 'SUPERSEDED_BY_LATE_SUCCESS',
          updated_at: sql`pg_catalog.now()`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claimedRow.id)
        .execute();
      const allItems = await ctx.trx
        .selectFrom('ludy_finance.disbursement_batch_item')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('batch_id', '=', claimedRow.batch_id)
        .execute();
      await ctx.trx
        .updateTable('ludy_finance.disbursement_batch')
        .set({ status: computeBatchStatus(allItems.map((r) => r.status)), updated_at: sql`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claimedRow.batch_id)
        .execute();
      return { claimed: false };
    }

    // Heartbeat submitting_at on this item and sibling submitting items in the same active batch so a slow
    // multi-item batch never has its unsent tail swept to ambiguous mid-dispatch.
    await sql`
      UPDATE ludy_finance.disbursement_batch_item
      SET submitting_at = pg_catalog.now(), updated_at = pg_catalog.now()
      WHERE org_id = ${ctx.orgId}::uuid
        AND batch_id = ${claimedRow.batch_id}::uuid
        AND status = 'submitting'
    `.execute(ctx.trx);
    return { claimed: true };
  },
});

export const disbursementBatchRequeueDue = defineCommand({
  name: 'finance.disbursement_batch.requeue_due',
  input: z.strictObject({ batchId: zUuid }),
  risk: 'R2',
  sideEffect: 'external',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    const { rows } = await sql<{ id: string; provider: DisbursementProviderDb; ready: boolean }>`
      SELECT b.id,
             b.provider,
             (
               b.status = 'queued'
               AND (b.hold_until IS NULL OR b.hold_until <= pg_catalog.now())
               AND EXISTS (
                 SELECT 1 FROM ludy_finance.disbursement_batch_item i
                 WHERE i.org_id = b.org_id AND i.batch_id = b.id AND i.status = 'queued'
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM ludy_finance.disbursement_batch_item i
                 JOIN ludy_finance.supplier_payment p
                   ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
                 WHERE i.org_id = b.org_id
                   AND i.batch_id = b.id
                   AND i.status = 'queued'
                   AND p.payable_after IS NOT NULL
                   AND p.payable_after > pg_catalog.now()
               )
             ) AS ready
      FROM ludy_finance.disbursement_batch b
      WHERE b.org_id = ${ctx.orgId}::uuid AND b.id = ${input.batchId}::uuid
    `.execute(ctx.trx);
    const batch = rows[0];
    if (!batch || !batch.ready) return { requeued: false as const };
    await ctx.emit(DISBURSEMENT_EVENT_QUEUED, {
      batchId: batch.id,
      provider: batch.provider,
      carryOver: true,
    });
    return { requeued: true as const };
  },
});

export const disbursementSweepStaleSubmitting = defineCommand({
  name: 'finance.disbursement.sweep_stale_submitting',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx) => {
    const { rows } = await sql<{ id: string; batch_id: string }>`
      UPDATE ludy_finance.disbursement_batch_item
      SET status = 'ambiguous', provider_code = 'SUBMITTING_TIMEOUT', updated_at = pg_catalog.now()
      WHERE org_id = ${ctx.orgId}::uuid
        AND status = 'submitting'
        AND submitting_at < pg_catalog.now() - interval '2 minutes'
      RETURNING id, batch_id
    `.execute(ctx.trx);
    for (const batchId of new Set(rows.map((r) => r.batch_id))) {
      const all = await ctx.trx
        .selectFrom('ludy_finance.disbursement_batch_item')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('batch_id', '=', batchId)
        .execute();
      await ctx.trx
        .updateTable('ludy_finance.disbursement_batch')
        .set({ status: computeBatchStatus(all.map((r) => r.status)), updated_at: sql`pg_catalog.now()` })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batchId)
        .execute();
    }
    return { swept: rows.length };
  },
});

const zDisbursementReconcileStatus = z.strictObject({
  provider: z.enum(DISBURSEMENT_PROVIDERS),
  idempotencyKey: z.string().regex(/^LUDY-[0-9a-f]{24}$/),
  status: z.enum(['submitted', 'succeeded', 'failed', 'ambiguous']),
  reportedAmount: zVndAmount.optional(),
  providerTxId: z.string().max(128).optional(),
  providerCode: z.string().max(64).optional(),
  settledAt: z.string().optional(),
  externalTxId: z.string().min(1).max(128).optional(),
  signatureSha512: z.string().regex(/^[0-9a-f]{128}$/).optional(),
  onlyIfQueued: z.boolean().optional(),
});

const RECOVERABLE_VOUCHER_PROPOSAL_ERRORS = new Set([
  'PERIOD_LOCKED',
  'BOOKS_NOT_CONFIGURED',
  'ACCOUNT_NOT_FOUND',
  'UNKNOWN_ACCOUNT',
  'ACCOUNT_INACTIVE',
  'VALIDATION',
  'INVOICE_ALLOCATION_OVERSETTLED',
  'INVOICE_ALLOCATION_INVALID',
  'INVOICE_FEE_SETTLEMENT_PENDING',
  'VOUCHER_INVALID',
]);

async function requestDisbursementVoucherProposal(
  ctx: CommandContext,
  item: {
    supplier_payment_id: string;
    purchase_document_id: string;
    amount: string;
  },
  txRef: string,
): Promise<{ proposalId: string | null; manualReconcileRequired: boolean }> {
  const payment = await ctx.trx
    .selectFrom('ludy_finance.supplier_payment as p')
    .innerJoin('ludy_finance.purchase_document as d', (join) =>
      join.onRef('d.org_id', '=', 'p.org_id').onRef('d.id', '=', 'p.purchase_document_id'),
    )
    .select(['p.party_id', 'p.legal_entity_id', 'p.status', 'd.invoice_number'])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', item.supplier_payment_id)
    .executeTakeFirst();

  if (!payment) return { proposalId: null, manualReconcileRequired: false };
  // If the supplier_payment was cancelled or went stale after a manual failed resolution,
  // a linked voucher proposal could never be approved (SUPPLIER_PAYMENT_NOT_APPROVED); route to manual accounting.
  if (payment.status !== 'approved') return { proposalId: null, manualReconcileRequired: true };

  const entryDate = await vietnamToday(ctx.trx);
  const regime = regimeOf(await booksOn(ctx, payment.legal_entity_id, entryDate));
  const voucherAccounts = disbursementVoucherAccounts(regime);
  if (!voucherAccounts) return { proposalId: null, manualReconcileRequired: false };

  const wholeVnd = money(item.amount).toDecimalPlaces(0).toFixed(0);
  const description = `Chi hộ Tingee thanh toán NCC (HĐ ${payment.invoice_number ?? ''}, ref ${txRef}, sp ${item.supplier_payment_id})`.slice(
    0,
    300,
  );
  const voucherRequest = {
    type: 'bank_debit' as const,
    legalEntityId: payment.legal_entity_id,
    date: entryDate,
    cashAccount: voucherAccounts.cashAccount,
    partyId: payment.party_id,
    description,
    lines: [{ account: voucherAccounts.apAccount, amount: wholeVnd }],
    invoiceAllocations: [{ documentId: item.purchase_document_id, amount: wholeVnd }],
  };
  const requestCommand =
    ctx.actor.type === 'system' ? 'kernel.proposal.request_system' : 'kernel.proposal.request';
  const attempt = await ctx.tryRun<{ proposalId: string }>(
    requestCommand,
    { command: VOUCHER_COMMAND, input: voucherRequest },
    { recover: (refusal) => RECOVERABLE_VOUCHER_PROPOSAL_ERRORS.has(refusal.code) },
  );
  if (attempt.status === 'ok') {
    return { proposalId: attempt.value.proposalId, manualReconcileRequired: false };
  }
  const manualReconcileRequired =
    attempt.refusal.code === 'INVOICE_ALLOCATION_OVERSETTLED' ||
    attempt.refusal.code === 'INVOICE_ALLOCATION_INVALID';
  return { proposalId: null, manualReconcileRequired };
}

export const disbursementReconcileStatus = defineCommand({
  name: 'finance.disbursement.reconcile_status',
  input: zDisbursementReconcileStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    // Acquire org disbursement cap lock BEFORE batch/item locks to match approve_dispatch and mark_submitting
    // lock ordering and serialize late-success conflict checks against concurrent re-batch approvals.
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);

    if (input.externalTxId && input.signatureSha512) {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.disbursement_webhook_event')
        .values({
          org_id: ctx.orgId,
          provider: input.provider,
          external_tx_id: input.externalTxId,
          signature_sha512: input.signatureSha512,
          processing_status: 'received',
        })
        .onConflict((oc) => oc.constraint('disbursement_webhook_event_tx_uq').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!inserted) {
        return { duplicate: true, voucherProposalId: null as string | null };
      }
    }

    // P1 cross-provider guard + batch lock: join disbursement_batch requiring b.provider = input.provider
    // and lock both item and batch rows so a sandbox webhook/poll can never reconcile a live Tingee item
    // and concurrent reconciliations compute batch status atomically.
    const { rows: itemRows } = await sql<{
      id: string;
      batch_id: string;
      legal_entity_id: string;
      supplier_payment_id: string;
      purchase_document_id: string;
      amount: string;
      status: DisbursementItemStatus;
      provider_tx_id: string | null;
      provider_code: string | null;
      settled_at: Date | string | null;
      voucher_proposal_id: string | null;
    }>`
      SELECT i.id, i.batch_id, i.legal_entity_id, i.supplier_payment_id, i.purchase_document_id,
             i.amount::text AS amount, i.status, i.provider_tx_id, i.provider_code, i.settled_at, i.voucher_proposal_id
      FROM ludy_finance.disbursement_batch_item i
      INNER JOIN ludy_finance.disbursement_batch b
        ON b.org_id = i.org_id AND b.id = i.batch_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.idempotency_key = ${input.idempotencyKey}
        AND b.provider = ${input.provider}
      FOR UPDATE OF i, b
    `.execute(ctx.trx);
    const item = itemRows[0];

    if (!item) {
      return { duplicate: false, found: false, voucherProposalId: null as string | null };
    }

    if (item.status === 'cancelled') {
      return { duplicate: false, found: true, status: item.status, voucherProposalId: item.voucher_proposal_id };
    }

    if (input.onlyIfQueued && item.status !== 'queued') {
      return { duplicate: false, found: true, status: item.status, voucherProposalId: item.voucher_proposal_id };
    }

    // P1 guard: evaluate AMOUNT_MISMATCH BEFORE the succeeded early return so a signed webhook reporting
    // a mismatched amount on an already-succeeded item (even with voucher_proposal_id !== null) flags
    // ambiguous + AMOUNT_MISMATCH while preserving voucher_proposal_id for audit trail.
    const amountMismatch =
      input.reportedAmount !== undefined && !money(input.reportedAmount).eq(money(item.amount));

    // P1 guard: once a webhook flagged AMOUNT_MISMATCH or LATE_MISMATCH_DUPLICATE, a subsequent status poll
    // or non-mismatch webhook must NEVER clear it or create a voucher proposal without human amount confirmation.
    if (
      !amountMismatch &&
      (item.provider_code === 'AMOUNT_MISMATCH' || item.provider_code === 'LATE_MISMATCH_DUPLICATE')
    ) {
      return { duplicate: false, found: true, status: item.status, voucherProposalId: item.voucher_proposal_id };
    }

    // P1 guard: allow retry when succeeded item still has voucher_proposal_id === null (e.g. after PERIOD_LOCKED),
    // while keeping already-settled succeeded items terminal unless amountMismatch was detected above.
    if (!amountMismatch && item.status === 'succeeded' && item.voucher_proposal_id !== null) {
      return { duplicate: false, found: true, status: item.status, voucherProposalId: item.voucher_proposal_id };
    }

    // Preserve durable LATE_SUCCESS_DUPLICATE / LATE_MISMATCH_DUPLICATE evidence until a human resolves it.
    if (
      item.status === 'failed' &&
      (item.provider_code === 'LATE_SUCCESS_DUPLICATE' || item.provider_code === 'LATE_MISMATCH_DUPLICATE') &&
      input.status === 'failed'
    ) {
      return { duplicate: false, found: true, status: 'failed' as const, voucherProposalId: null };
    }

    const effectiveStatus: DisbursementItemStatus = amountMismatch
      ? 'ambiguous'
      : item.status === 'succeeded'
        ? 'succeeded'
        : input.status;
    let effectiveProviderCode = amountMismatch ? 'AMOUNT_MISMATCH' : (input.providerCode ?? item.provider_code ?? null);

    // P0/P1 guard: if an item was manually resolved as failed and the invoice/payment was already placed
    // in a new live batch, lock conflicting live items:
    // - If every conflicting item is still queued (unsent), fail/cancel those queued items so the second
    //   payout is NEVER sent, then let this original item proceed through normal reconciliation + voucher proposal.
    // - If any conflicting item was already sent, preserve durable LATE_*_DUPLICATE evidence without throwing.
    if (item.status === 'failed' && effectiveStatus !== 'failed') {
      // Lock conflicting batches in ascending id order BEFORE locking their items to match mark_submitting lock order.
      const { rows: conflictBatchRows } = await sql<{ batch_id: string }>`
        SELECT DISTINCT i.batch_id
        FROM ludy_finance.disbursement_batch_item i
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.id <> ${item.id}::uuid
          AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
          AND (i.supplier_payment_id = ${item.supplier_payment_id}::uuid OR i.purchase_document_id = ${item.purchase_document_id}::uuid)
        ORDER BY i.batch_id ASC
      `.execute(ctx.trx);
      const conflictBatchIds = conflictBatchRows.map((r) => r.batch_id).filter((id) => id !== item.batch_id);
      if (conflictBatchIds.length > 0) {
        await sql`
          SELECT b.id
          FROM ludy_finance.disbursement_batch b
          WHERE b.org_id = ${ctx.orgId}::uuid AND b.id = ANY(${conflictBatchIds}::uuid[])
          ORDER BY b.id ASC
          FOR UPDATE OF b
        `.execute(ctx.trx);
      }
      const { rows: conflictRows } = await sql<{ id: string; batch_id: string; status: DisbursementItemStatus }>`
        SELECT i.id, i.batch_id, i.status
        FROM ludy_finance.disbursement_batch_item i
        WHERE i.org_id = ${ctx.orgId}::uuid
          AND i.id <> ${item.id}::uuid
          AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
          AND (i.supplier_payment_id = ${item.supplier_payment_id}::uuid OR i.purchase_document_id = ${item.purchase_document_id}::uuid)
        ORDER BY i.id ASC
        FOR UPDATE OF i
      `.execute(ctx.trx);
      // Acquire unconditional FOR UPDATE OF p lock FIRST in its own statement so READ COMMITTED
      // serializes with concurrent bank-file export and VietQR handover before reading export_count/status.
      await sql`
        SELECT p.id
        FROM ludy_finance.supplier_payment p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND (p.id = ${item.supplier_payment_id}::uuid OR p.purchase_document_id = ${item.purchase_document_id}::uuid)
        ORDER BY p.id ASC
        FOR UPDATE OF p
      `.execute(ctx.trx);

      const { rows: manualRailConflict } = await sql<{ id: string }>`
        SELECT p.id
        FROM ludy_finance.supplier_payment p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND (p.id = ${item.supplier_payment_id}::uuid OR p.purchase_document_id = ${item.purchase_document_id}::uuid)
          AND (p.export_count > 0 OR p.status = 'paid')
        ORDER BY p.id ASC
        LIMIT 1
      `.execute(ctx.trx);

      if (conflictRows.length > 0 || manualRailConflict.length > 0) {
        const allQueued = manualRailConflict.length === 0 && conflictRows.every((r) => r.status === 'queued');
        if (allQueued) {
          const conflictIds = conflictRows.map((r) => r.id);
          await ctx.trx
            .updateTable('ludy_finance.disbursement_batch_item')
            .set({
              status: 'failed',
              provider_code: 'SUPERSEDED_BY_LATE_SUCCESS',
              updated_at: sql`pg_catalog.now()`,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', conflictIds)
            .execute();
          for (const conflictBatchId of new Set(conflictRows.map((r) => r.batch_id))) {
            const batchItems = await ctx.trx
              .selectFrom('ludy_finance.disbursement_batch_item')
              .select('status')
              .where('org_id', '=', ctx.orgId)
              .where('batch_id', '=', conflictBatchId)
              .execute();
            await ctx.trx
              .updateTable('ludy_finance.disbursement_batch')
              .set({ status: computeBatchStatus(batchItems.map((r) => r.status)), updated_at: sql`pg_catalog.now()` })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', conflictBatchId)
              .execute();
          }
        } else {
          const dupCode =
            amountMismatch || item.provider_code === 'LATE_MISMATCH_DUPLICATE'
              ? 'LATE_MISMATCH_DUPLICATE'
              : effectiveStatus === 'succeeded' || item.provider_code === 'LATE_SUCCESS_DUPLICATE'
                ? 'LATE_SUCCESS_DUPLICATE'
                : 'LATE_IN_FLIGHT_DUPLICATE';
          await ctx.trx
            .updateTable('ludy_finance.disbursement_batch_item')
            .set({
              provider_tx_id: input.providerTxId ?? input.externalTxId ?? item.provider_tx_id ?? null,
              provider_code: dupCode,
              updated_at: sql`pg_catalog.now()`,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', item.id)
            .execute();
          if (input.externalTxId) {
            await ctx.trx
              .updateTable('ludy_finance.disbursement_webhook_event')
              .set({ processing_status: 'failed', proposal_id: null })
              .where('org_id', '=', ctx.orgId)
              .where('provider', '=', input.provider)
              .where('external_tx_id', '=', input.externalTxId)
              .execute();
          }
          ctx.audit({
            batchId: item.batch_id,
            itemId: item.id,
            status: 'failed',
            lateDuplicateDetected: true,
            providerCode: dupCode,
          });
          return { duplicate: false, found: true, status: 'failed' as const, voucherProposalId: null };
        }
      }
    }

    let voucherProposalId = item.voucher_proposal_id;
    const existingSettledAt = item.settled_at ? new Date(item.settled_at) : null;
    const settledAt = amountMismatch
      ? existingSettledAt
      : effectiveStatus === 'succeeded'
        ? (input.settledAt ? new Date(input.settledAt) : (existingSettledAt ?? ctx.now))
        : null;

    // Layer 3: reconciliation routes through kernel.proposal.request_system (finance.voucher.prepare ->
    // stamped zCashVoucherProposal, eligible_approvers, authors, activity, kernel.proposal.created) and
    // NEVER auto-posts journal_entry/journal_line or marks supplier_payment paid before human approval.
    if (effectiveStatus === 'succeeded' && !voucherProposalId) {
      const txRef = input.providerTxId ?? input.externalTxId ?? item.provider_tx_id ?? input.idempotencyKey;
      const result = await requestDisbursementVoucherProposal(ctx, item, txRef);
      if (result.proposalId) {
        voucherProposalId = result.proposalId;
      } else if (result.manualReconcileRequired) {
        effectiveProviderCode = 'MANUAL_RECONCILE_REQUIRED';
      }
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({
        status: effectiveStatus,
        provider_tx_id: input.providerTxId ?? input.externalTxId ?? item.provider_tx_id ?? null,
        provider_code: effectiveProviderCode,
        settled_at: settledAt,
        voucher_proposal_id: voucherProposalId,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const allItems = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', item.batch_id)
      .execute();

    const nextBatchStatus = computeBatchStatus(allItems.map((r) => r.status));
    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({ status: nextBatchStatus, updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.batch_id)
      .execute();

    if (input.externalTxId) {
      await ctx.trx
        .updateTable('ludy_finance.disbursement_webhook_event')
        .set({
          processing_status: amountMismatch ? 'failed' : 'processed',
          proposal_id: voucherProposalId,
        })
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('external_tx_id', '=', input.externalTxId)
        .execute();
    }

    ctx.audit({
      batchId: item.batch_id,
      itemId: item.id,
      status: effectiveStatus,
      amountMismatch,
      hasVoucherProposal: Boolean(voucherProposalId),
    });

    return { duplicate: false, found: true, status: effectiveStatus, voucherProposalId };
  },
});

const zNonNegativeVndAmount = z
  .string()
  .regex(
    /^(?:0(?:\.0{1,4})?|(?:0\.(?=\d{1,4}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,4})?))$/,
    'Số tiền xác nhận VND phải là chuỗi thập phân không âm',
  );

const zDisbursementItemResolveAmbiguous = z.strictObject({
  itemId: zUuid,
  resolution: z.enum(['failed', 'succeeded']),
  reason: z.string().trim().min(1).max(300),
  confirmedAmountVnd: zNonNegativeVndAmount.optional(),
  providerTxId: z.string().trim().min(1).max(128).optional(),
  settledAt: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((value) => !Number.isNaN(Date.parse(value)), 'Thời gian thanh toán không hợp lệ')
    .optional(),
});

async function voucherProposalState(
  trx: CommandContext['trx'],
  orgId: string,
  proposalId: string,
): Promise<{ status: string | null; hasUnreversedVoucher: boolean; hasAnyVoucher: boolean }> {
  const proposal = await trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'status'])
    .where('org_id', '=', orgId)
    .where('id', '=', proposalId)
    .forUpdate()
    .executeTakeFirst();
  const { rows } = await sql<{ any_v: boolean; unreversed_v: boolean }>`
    SELECT
      EXISTS (
        SELECT 1 FROM ludy_finance.cash_voucher v
        WHERE v.org_id = ${orgId}::uuid AND v.proposal_id = ${proposalId}::uuid
      ) AS any_v,
      EXISTS (
        SELECT 1
        FROM ludy_finance.cash_voucher v
        JOIN ludy_finance.journal_entry j
          ON j.org_id = v.org_id AND j.source_id = v.id
         AND j.source_type = 'finance.cash_voucher'
         AND j.reverses_entry_id IS NULL
        WHERE v.org_id = ${orgId}::uuid
          AND v.proposal_id = ${proposalId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id
          )
      ) AS unreversed_v
  `.execute(trx);
  return {
    status: proposal?.status ?? null,
    hasAnyVoucher: rows[0]?.any_v === true,
    hasUnreversedVoucher: rows[0]?.unreversed_v === true,
  };
}

export const disbursementItemResolveAmbiguous = defineCommand({
  name: 'finance.disbursement_item.resolve_ambiguous',
  input: zDisbursementItemResolveAmbiguous,
  risk: 'R3',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.disbursement_batch_item', id: input.itemId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xác nhận kết quả đối soát thủ công được');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất');
    }

    const { rows } = await sql<{
      id: string;
      batch_id: string;
      supplier_payment_id: string;
      purchase_document_id: string;
      idempotency_key: string;
      amount: string;
      status: DisbursementItemStatus;
      provider_tx_id: string | null;
      provider_code: string | null;
      settled_at: Date | string | null;
      voucher_proposal_id: string | null;
    }>`
      SELECT i.id, i.batch_id, i.supplier_payment_id, i.purchase_document_id, i.idempotency_key,
             i.amount::text AS amount, i.status, i.provider_tx_id, i.provider_code, i.settled_at, i.voucher_proposal_id
      FROM ludy_finance.disbursement_batch_item i
      INNER JOIN ludy_finance.disbursement_batch b
        ON b.org_id = i.org_id AND b.id = i.batch_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.id = ${input.itemId.toLowerCase()}::uuid
      FOR UPDATE OF i, b
    `.execute(ctx.trx);

    const item = rows[0];
    if (!item) {
      throw new DomainError('DISBURSEMENT_ITEM_NOT_FOUND', 404, 'Không tìm thấy khoản chi hộ cần xử lý');
    }
    const LATE_DUP_CODES = new Set(['LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE']);
    const isResolvable =
      item.status === 'ambiguous' || (item.status === 'failed' && item.provider_code !== null && LATE_DUP_CODES.has(item.provider_code));
    if (!isResolvable) {
      throw new DomainError(
        'DISBURSEMENT_ITEM_NOT_AMBIGUOUS',
        409,
        'Chỉ có thể xử lý thủ công các khoản chi hộ đang ở trạng thái cần đối soát lại',
      );
    }

    if (input.resolution === 'failed') {
      const siblingSubmitting = await ctx.trx
        .selectFrom('ludy_finance.disbursement_batch_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('batch_id', '=', item.batch_id)
        .where('status', '=', 'submitting')
        .executeTakeFirst();
      if (siblingSubmitting) {
        throw new DomainError(
          'DISBURSEMENT_BATCH_STILL_SUBMITTING',
          409,
          'Lô chi hộ vẫn đang trong quá trình gửi ngân hàng; hãy đợi hoàn tất trước khi xác nhận thất bại',
        );
      }
    }

    const REQUIRES_CONFIRMED_AMOUNT = new Set([
      'AMOUNT_MISMATCH',
      'LATE_MISMATCH_DUPLICATE',
      'LATE_SUCCESS_DUPLICATE',
    ]);
    if (
      item.provider_code !== null &&
      REQUIRES_CONFIRMED_AMOUNT.has(item.provider_code) &&
      input.confirmedAmountVnd === undefined
    ) {
      throw new DomainError(
        'DISBURSEMENT_AMOUNT_MISMATCH_MANUAL_REQUIRED',
        422,
        'Khoản chi có sai lệch số tiền hoặc nghi chi trùng cần nhập số tiền ngân hàng thực chi đã xác minh',
      );
    }
    if (input.confirmedAmountVnd !== undefined) {
      const confirmed = money(input.confirmedAmountVnd);
      if (input.resolution === 'succeeded' && !confirmed.eq(money(item.amount))) {
        throw new DomainError(
          'DISBURSEMENT_AMOUNT_MISMATCH_MANUAL_REQUIRED',
          422,
          'Số tiền ngân hàng thực chi không khớp số tiền khoản chi; hãy giữ nguyên trạng thái khóa và xử lý điều chỉnh kế toán thủ công',
        );
      }
      if (input.resolution === 'failed' && !confirmed.eq(money('0'))) {
        throw new DomainError(
          'DISBURSEMENT_AMOUNT_MISMATCH_MANUAL_REQUIRED',
          422,
          'Ngân hàng đã trừ tiền nên không thể mở khóa hóa đơn để chi lại; hãy xử lý điều chỉnh kế toán thủ công',
        );
      }
    }

    let voucherProposalId = item.voucher_proposal_id;
    let effectiveProviderCode: string =
      input.resolution === 'failed' ? 'MANUAL_RESOLVED_FAILED' : 'MANUAL_RESOLVED_SUCCEEDED';
    let effectiveProviderTxId = item.provider_tx_id;
    let settledAt: Date | null = item.settled_at ? new Date(item.settled_at) : null;

    if (input.resolution === 'failed' && voucherProposalId) {
      const state = await voucherProposalState(ctx.trx, ctx.orgId, voucherProposalId);
      // Once a voucher proposal has been approved or posted, supplier_payment is permanently paid
      // (supplier_payment_guard forbids leaving paid), so automatic unlock via failed is impossible.
      if (state.hasAnyVoucher || state.status === 'approved') {
        throw new DomainError(
          'DISBURSEMENT_VOUCHER_ALREADY_POSTED',
          409,
          'Khoản chi này đã có phiếu chi được duyệt hoặc ghi sổ nên không thể mở khóa tự động; hãy xử lý điều chỉnh kế toán thủ công',
        );
      }
      if (state.status === 'pending') {
        await ctx.run('kernel.proposal.reject', {
          id: voucherProposalId,
          reason: `Hủy đề xuất phiếu chi do xác nhận chi hộ thất bại: ${input.reason}`.slice(0, 500),
        });
      }
      voucherProposalId = null;
    }

    if (input.resolution === 'succeeded') {
      if (item.status === 'failed') {
        const { rows: liveConflict } = await sql<{ id: string }>`
          SELECT i.id
          FROM ludy_finance.disbursement_batch_item i
          WHERE i.org_id = ${ctx.orgId}::uuid
            AND i.id <> ${item.id}::uuid
            AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
            AND (i.supplier_payment_id = ${item.supplier_payment_id}::uuid OR i.purchase_document_id = ${item.purchase_document_id}::uuid)
          LIMIT 1
          FOR UPDATE OF i
        `.execute(ctx.trx);
        if (liveConflict.length > 0) {
          throw new DomainError(
            'DISBURSEMENT_DUPLICATE_CONFLICT',
            409,
            'Hóa đơn hoặc khoản chi này đang có lệnh chi hộ khác còn hiệu lực; hãy xử lý lệnh trùng trước khi xác nhận thành công',
          );
        }
      }
      effectiveProviderTxId = input.providerTxId ?? item.provider_tx_id ?? null;
      settledAt = input.settledAt ? new Date(input.settledAt) : (settledAt ?? ctx.now);
      if (voucherProposalId) {
        const state = await voucherProposalState(ctx.trx, ctx.orgId, voucherProposalId);
        // Keep the existing proposal only if it is still pending or backed by an unreversed posted voucher.
        const stillValid =
          state.status === 'pending' ||
          state.hasUnreversedVoucher ||
          (state.status === 'approved' && !state.hasAnyVoucher);
        if (!stillValid) {
          voucherProposalId = null;
        }
      }
      if (!voucherProposalId) {
        const txRef = effectiveProviderTxId ?? item.idempotency_key;
        const result = await requestDisbursementVoucherProposal(ctx, item, txRef);
        if (result.proposalId) {
          voucherProposalId = result.proposalId;
        } else if (result.manualReconcileRequired) {
          effectiveProviderCode = 'MANUAL_RECONCILE_REQUIRED';
        }
      }
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({
        status: input.resolution,
        provider_tx_id: effectiveProviderTxId,
        provider_code: effectiveProviderCode,
        settled_at: settledAt,
        voucher_proposal_id: voucherProposalId,
        updated_at: sql`pg_catalog.now()`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    const allItems = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', item.batch_id)
      .execute();

    const nextBatchStatus = computeBatchStatus(allItems.map((r) => r.status));
    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({ status: nextBatchStatus, updated_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.batch_id)
      .execute();

    ctx.audit({
      batchId: item.batch_id,
      itemId: item.id,
      resolution: input.resolution,
      previousProviderCode: item.provider_code,
      hasReason: true,
      reasonLength: input.reason.length,
      hasVoucherProposal: Boolean(voucherProposalId),
    });

    return {
      itemId: item.id,
      batchId: item.batch_id,
      status: input.resolution,
      batchStatus: nextBatchStatus,
      voucherProposalId,
    };
  },
});

const zDisbursementHookSet = z.strictObject({
  connectionId: zUuid,
});

export const disbursementDisconnectTingee = defineCommand({
  name: 'finance.disbursement.disconnect_tingee',
  input: zDisbursementHookSet,
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới ngắt kết nối kênh chi hộ Tingee');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để ngắt kết nối chi hộ Tingee');
    }
    // Serialize with mark_submitting so a batch cannot enter submitting while disconnecting.
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId.toLowerCase())
      .executeTakeFirst();
    if (!conn || conn.provider !== 'disbursement_tingee' || conn.status !== 'active') {
      throw new DomainError('DISBURSEMENT_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối chi hộ Tingee');
    }
    const { rows: inFlightRows } = await sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_finance.disbursement_batch_item i
      INNER JOIN ludy_finance.disbursement_batch b
        ON b.org_id = i.org_id AND b.id = i.batch_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND b.provider = 'disbursement_tingee'
        AND i.status IN ('submitting', 'submitted', 'ambiguous')
    `.execute(ctx.trx);
    if (Number(inFlightRows[0]?.n ?? '0') > 0) {
      throw new DomainError(
        'DISBURSEMENT_IN_FLIGHT',
        409,
        'Đang có khoản chi hộ Tingee đang xử lý hoặc chờ đối soát; hãy hoàn tất hoặc xử lý đối soát trước khi ngắt kết nối',
      );
    }
    await ctx.run('kernel.channel.disconnect', { connectionId: conn.id });
    ctx.audit({ connectionId: conn.id });
    return { connectionId: conn.id, status: 'revoked' as const };
  },
});

export const disbursementHookSet = defineCommand({
  name: 'finance.disbursement.hook_set',
  input: zDisbursementHookSet,
  risk: 'R3',
  sideEffect: 'internal',
  access: OWNERS,
  noIdempotency: true,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới tạo được địa chỉ webhook chi hộ');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất');
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!connection || (connection.provider !== 'disbursement_tingee' && connection.provider !== 'disbursement_sandbox')) {
      throw new DomainError('DISBURSEMENT_CONNECTION_NOT_FOUND', 404, 'Không tìm thấy kết nối chi hộ');
    }
    if (connection.status !== 'active') {
      throw new DomainError('DISBURSEMENT_CONNECTION_INACTIVE', 422, 'Kết nối chi hộ không còn hoạt động');
    }
    const key = disbursementHookKey();
    const { rows } = await sql<{ made: boolean }>`
      SELECT ludy_finance.disbursement_hook_set(${input.connectionId}::uuid, ${disbursementHookKeyHash(key)}) AS made
    `.execute(ctx.trx);
    const created = rows[0]?.made === true;
    ctx.audit({ created });
    return { provider: connection.provider, key, created };
  },
});

// ============================================================================
// Queries
// ============================================================================

export const disbursementLimitGet = defineQuery({
  name: 'finance.disbursement_limit.get',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx) => {
    const policy = await getOrgDisbursementPolicy(ctx.trx, ctx.orgId);
    const day = await vietnamToday(ctx.trx);
    const dailySpentVnd = await dailyDisbursementSpent(ctx.trx, ctx.orgId, day);
    return {
      ...policy,
      dailySpentVnd,
      systemCeilingBatchVnd: SYSTEM_CEILING_BATCH_VND,
      systemCeilingDailyVnd: SYSTEM_CEILING_DAILY_VND,
      liveEnabled: isLiveTingeeDisbursementEnabled(),
      sandboxEnabled: isSandboxDisbursementEnabled(),
    };
  },
});

export const disbursementBatchList = defineQuery({
  name: 'finance.disbursement_batch.list',
  input: z.strictObject({ limit: z.number().int().min(1).max(100).default(50) }),
  access: MANAGERS,
  handler: async (ctx, input) => {
    const batches = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch')
      .select([
        'id',
        'legal_entity_id',
        'provider',
        'proposal_id',
        'approved_by',
        'total_amount',
        'currency',
        'hold_until',
        'status',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .limit(input.limit)
      .execute();

    const batchIds = batches.map((b) => b.id);
    const items =
      batchIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_finance.disbursement_batch_item')
            .select([
              'id',
              'batch_id',
              'supplier_payment_id',
              'purchase_document_id',
              'idempotency_key',
              'amount',
              'status',
              'provider_tx_id',
              'provider_code',
              'settled_at',
              'voucher_proposal_id',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('batch_id', 'in', batchIds)
            .orderBy('created_at', 'asc')
            .execute()
        : [];

    const byBatch = new Map<string, typeof items>();
    for (const item of items) {
      const list = byBatch.get(item.batch_id) ?? [];
      list.push(item);
      byBatch.set(item.batch_id, list);
    }

    return batches.map((b) => ({
      id: b.id,
      legalEntityId: b.legal_entity_id,
      provider: b.provider,
      proposalId: b.proposal_id,
      approvedBy: b.approved_by,
      totalAmount: money(b.total_amount).toFixed(4),
      currency: b.currency,
      holdUntil: b.hold_until ? new Date(b.hold_until).toISOString() : null,
      status: b.status,
      createdAt: new Date(b.created_at).toISOString(),
      updatedAt: new Date(b.updated_at).toISOString(),
      items: (byBatch.get(b.id) ?? []).map((i) => ({
        id: i.id,
        supplierPaymentId: i.supplier_payment_id,
        purchaseDocumentId: i.purchase_document_id,
        idempotencyKey: i.idempotency_key,
        amount: money(i.amount).toFixed(4),
        status: i.status,
        providerTxId: i.provider_tx_id,
        providerCode: i.provider_code,
        settledAt: i.settled_at ? new Date(i.settled_at).toISOString() : null,
        voucherProposalId: i.voucher_proposal_id,
      })),
    }));
  },
});

export const disbursementHookStatus = defineQuery({
  name: 'finance.disbursement.hook',
  input: zDisbursementHookSet,
  access: MANAGERS,
  handler: async (ctx, input) => {
    const { rows } = await sql<{
      created_at: Date | string;
      rotated_at: Date | string | null;
      last_seen_at: Date | string | null;
      rejected_count: number;
      stopped: boolean;
    }>`
      SELECT created_at, rotated_at, last_seen_at, rejected_count, stopped
      FROM ludy_finance.disbursement_hook_status(${input.connectionId}::uuid)
    `.execute(ctx.trx);
    const row = rows[0];
    if (!row) {
      return { exists: false, createdAt: null, rotatedAt: null, lastSeenAt: null, rejectedCount: 0, stopped: false };
    }
    const iso = (v: Date | string | null) => (v === null ? null : new Date(v).toISOString());
    return {
      exists: true,
      createdAt: iso(row.created_at),
      rotatedAt: iso(row.rotated_at),
      lastSeenAt: iso(row.last_seen_at),
      rejectedCount: Number(row.rejected_count),
      stopped: row.stopped,
    };
  },
});

// Worker-only system queries (run through Runtime with tenant context so RLS & SubjectVault work cleanly).
export const disbursementConnectionGet = defineQuery({
  name: 'finance.disbursement.connection_get',
  input: z.strictObject({ connectionId: zUuid.optional() }),
  access: MANAGERS,
  handler: async (ctx, input) => {
    let query = ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['id', 'display_name', 'external_account_id', 'connected_at'])
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', 'disbursement_tingee')
      .where('status', '=', 'active');
    if (input.connectionId) {
      query = query.where('id', '=', input.connectionId.toLowerCase());
    }
    const conn = await query.orderBy('connected_at', 'desc').executeTakeFirst();
    if (!conn) return null;
    const { rows: inFlightRows } = await sql<{ n: string }>`
      SELECT pg_catalog.count(*)::text AS n
      FROM ludy_finance.disbursement_batch_item i
      INNER JOIN ludy_finance.disbursement_batch b
        ON b.org_id = i.org_id AND b.id = i.batch_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND b.provider = 'disbursement_tingee'
        AND i.status IN ('submitting', 'submitted', 'ambiguous')
    `.execute(ctx.trx);
    return {
      connectionId: conn.id,
      displayName: conn.display_name,
      externalAccountId: conn.external_account_id,
      connectedAt: new Date(conn.connected_at).toISOString(),
      inFlightCount: Number(inFlightRows[0]?.n ?? '0'),
    };
  },
});

export const disbursementActiveConnection = defineQuery({
  name: 'finance.disbursement.active_connection',
  input: z.strictObject({ provider: z.enum(DISBURSEMENT_PROVIDERS) }),
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    const conn = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', input.provider)
      .where('status', '=', 'active')
      .orderBy('connected_at', 'desc')
      .executeTakeFirst();
    return { connectionId: conn?.id ?? null };
  },
});

export const disbursementDispatchContext = defineQuery({
  name: 'finance.disbursement.dispatch_context',
  input: z.strictObject({ batchId: zUuid }),
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    const { rows: batchRows } = await sql<{
      id: string;
      provider: DisbursementProviderDb;
      status: DisbursementBatchStatus;
      hold_ready: boolean;
    }>`
      SELECT b.id, b.provider, b.status,
             (b.hold_until IS NULL OR b.hold_until <= pg_catalog.now()) AS hold_ready
      FROM ludy_finance.disbursement_batch b
      WHERE b.org_id = ${ctx.orgId}::uuid AND b.id = ${input.batchId}::uuid
    `.execute(ctx.trx);
    const batch = batchRows[0];
    if (!batch) return null;

    const conn =
      batch.provider === 'disbursement_tingee'
        ? await ctx.trx
            .selectFrom('ludy_kernel.channel_connection')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('provider', '=', 'disbursement_tingee')
            .where('status', '=', 'active')
            .orderBy('connected_at', 'desc')
            .executeTakeFirst()
        : null;

    const { rows } = await sql<{
      id: string;
      idempotency_key: string;
      amount: string;
      party_id: string;
      payment_status: string;
      payable_ready: boolean;
      account_status: string;
      bank_name: string;
      number_sealed: string;
      account_holder_sealed: string;
      hash_matches: boolean;
      voided: boolean;
      frozen_amount: string | null;
    }>`
      SELECT i.id, i.idempotency_key, i.amount::text AS amount, p.party_id,
             p.status AS payment_status,
             (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS payable_ready,
             a.status AS account_status, a.bank_name, a.number_sealed, a.account_holder_sealed,
             (a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS hash_matches,
             (v.document_id IS NOT NULL) AS voided,
             (q.payload ->> 'amount') AS frozen_amount
      FROM ludy_finance.disbursement_batch_item i
      JOIN ludy_finance.supplier_payment p ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
      JOIN ludy_finance.supplier_bank_account a ON a.org_id = p.org_id AND a.id = p.bank_account_id
      LEFT JOIN ludy_finance.purchase_document_void v ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
      LEFT JOIN ludy_kernel.proposal q ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
      WHERE i.org_id = ${ctx.orgId}::uuid AND i.batch_id = ${input.batchId}::uuid AND i.status = 'queued'
      ORDER BY i.created_at ASC
    `.execute(ctx.trx);

    return {
      batch: {
        id: batch.id,
        provider: batch.provider,
        status: batch.status,
        holdReady: batch.hold_ready,
      },
      connectionId: conn?.id ?? null,
      items: rows.map((r) => ({
        id: r.id,
        partyId: r.party_id,
        idempotencyKey: r.idempotency_key,
        amount: money(r.amount).toFixed(4),
        paymentStatus: r.payment_status,
        payableReady: r.payable_ready,
        accountStatus: r.account_status,
        bankName: r.bank_name,
        hashMatches: r.hash_matches,
        voided: r.voided,
        frozenMatches: r.frozen_amount === null || money(r.frozen_amount).eq(money(r.amount)),
        accountHolderSealed: r.account_holder_sealed,
        numberSealed: r.number_sealed,
      })),
    };
  },
});

export const disbursementTouchPolled = defineCommand({
  name: 'finance.disbursement.touch_polled',
  input: z.strictObject({
    idempotencyKey: z.string().regex(/^LUDY-[0-9a-f]{24}$/),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({ last_polled_at: sql`pg_catalog.now()` })
      .where('org_id', '=', ctx.orgId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .execute();
    return { touched: true as const };
  },
});

export const disbursementCommands = [
  disbursementLimitUpdate,
  disbursementBatchPrepare,
  disbursementBatchApproveDispatch,
  disbursementBatchCancel,
  disbursementBatchMarkSubmitting,
  disbursementBatchRequeueDue,
  disbursementItemClaimForSubmit,
  disbursementSweepStaleSubmitting,
  disbursementReconcileStatus,
  disbursementItemResolveAmbiguous,
  disbursementTouchPolled,
  disbursementDisconnectTingee,
  disbursementHookSet,
];

export const disbursementSuggestBatch = defineQuery({
  name: 'finance.disbursement.suggest_batch',
  input: z.strictObject({
    legalEntityId: zUuid.optional(),
  }),
  access: MANAGERS,
  handler: async (ctx, input): Promise<DisbursementBatchSuggestion> => {
    const policy = await getOrgDisbursementPolicy(ctx.trx, ctx.orgId);
    const todayYmd = await vietnamToday(ctx.trx);
    const dailySpentVnd = await dailyDisbursementSpent(ctx.trx, ctx.orgId, todayYmd);

    const requestedLe = input.legalEntityId ? input.legalEntityId.toLowerCase() : null;
    const { rows } = await sql<{
      payment_id: string;
      legal_entity_id: string;
      party_id: string;
      supplier_name: string;
      purchase_document_id: string;
      invoice_number: string;
      invoice_date: string;
      due_date: string | null;
      amount: string;
      currency: string;
      approved_at: Date | string;
      export_count: number;
      payable_after: Date | string | null;
      payable_ready: boolean;
      account_ok: boolean;
      bank_name: string | null;
      last4: string | null;
      voided: boolean;
      frozen_amount: string | null;
      in_disbursement: boolean;
      doc_in_disbursement: boolean;
    }>`
      SELECT p.id AS payment_id,
             p.legal_entity_id,
             p.party_id,
             pa.name AS supplier_name,
             p.purchase_document_id,
             d.invoice_number,
             d.invoice_date::text AS invoice_date,
             d.due_date::text AS due_date,
             p.amount::text AS amount,
             p.currency,
             p.approved_at,
             p.export_count,
             p.payable_after,
             (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS payable_ready,
             (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash
              AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
             a.bank_name,
             a.last4,
             (v.document_id IS NOT NULL) AS voided,
             (q.payload ->> 'amount') AS frozen_amount,
             EXISTS (
               SELECT 1 FROM ludy_finance.disbursement_batch_item i
               WHERE i.org_id = p.org_id AND i.supplier_payment_id = p.id
                 AND (
                   i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                   OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
                 )
             ) AS in_disbursement,
             EXISTS (
               SELECT 1 FROM ludy_finance.disbursement_batch_item i
               WHERE i.org_id = p.org_id AND i.purchase_document_id = p.purchase_document_id
                 AND (
                   i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                   OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
                 )
             ) AS doc_in_disbursement
      FROM ludy_finance.supplier_payment p
      JOIN ludy_finance.purchase_document d
        ON d.org_id = p.org_id AND d.id = p.purchase_document_id
      JOIN ludy_kernel.party pa
        ON pa.org_id = p.org_id AND pa.id = p.party_id
      LEFT JOIN ludy_finance.supplier_bank_account a
        ON a.org_id = p.org_id AND a.id = p.bank_account_id
      LEFT JOIN ludy_finance.purchase_document_void v
        ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
      LEFT JOIN ludy_kernel.proposal q
        ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.status = 'approved'
        AND coalesce(
          '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
            OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]),
          false
        )
        AND (${requestedLe}::uuid IS NULL OR p.legal_entity_id = ${requestedLe}::uuid)
      ORDER BY d.due_date ASC NULLS LAST, d.invoice_date ASC, p.approved_at ASC, p.id ASC
      LIMIT 500
    `.execute(ctx.trx);

    const candidates: DisbursementCandidate[] = rows.map((r) => ({
      paymentId: r.payment_id,
      legalEntityId: r.legal_entity_id,
      partyId: r.party_id,
      supplierName: r.supplier_name,
      purchaseDocumentId: r.purchase_document_id,
      invoiceNumber: r.invoice_number,
      invoiceDate: r.invoice_date,
      dueDate: r.due_date,
      amount: money(r.amount).toFixed(4),
      currency: r.currency,
      approvedAt: new Date(r.approved_at).toISOString(),
      exportCount: Number(r.export_count),
      payableAfter: r.payable_after ? new Date(r.payable_after).toISOString() : null,
      payableReady: r.payable_ready,
      accountOk: r.account_ok,
      bankName: r.bank_name,
      last4: r.last4,
      voided: r.voided,
      amountMatchesProposal: r.frozen_amount === null || money(r.frozen_amount).eq(money(r.amount)),
      inLiveDisbursement: r.in_disbursement,
      docInLiveDisbursement: r.doc_in_disbursement,
    }));

    return suggestDisbursementBatch({
      candidates,
      legalEntityId: requestedLe,
      maxBatchAmountVnd: policy.maxBatchAmountVnd,
      maxDailyAmountVnd: policy.maxDailyAmountVnd,
      dailySpentVnd,
      todayYmd,
      nowIso: new Date().toISOString(),
    });
  },
});

export const disbursementQueries = [
  disbursementLimitGet,
  disbursementBatchList,
  disbursementSuggestBatch,
  disbursementHookStatus,
  disbursementConnectionGet,
  disbursementActiveConnection,
  disbursementDispatchContext,
];
