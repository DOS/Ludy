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
import { money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
} from '@ludy/kernel-runtime';
import { VOUCHER_COMMAND, VOUCHER_KIND } from './cash-voucher.ts';
import { HOLDER_PLACE, NUMBER_PLACE, supplierSubject } from './supplier-bank-account.ts';
import { SUPPLIER_PAYMENT_COMMAND } from './supplier-payment.ts';

const MANAGERS = ['owner', 'admin'] as const;
const OWNERS = ['owner'] as const;
const SYSTEM_ONLY = ['system'] as const;

export const DISBURSEMENT_BATCH_KIND = 'finance.disbursement_batch';
export const DISBURSEMENT_BATCH_COMMAND = 'finance.disbursement_batch.approve_dispatch';
export const DISBURSEMENT_EVENT_QUEUED = 'finance.disbursement_batch.queued';

export const DEFAULT_MAX_BATCH_VND = '50000000.0000';
export const DEFAULT_MAX_DAILY_VND = '100000000.0000';
export const SYSTEM_CEILING_BATCH_VND = '500000000.0000';
export const SYSTEM_CEILING_DAILY_VND = '1000000000.0000';

const LIVE_ITEM_STATUSES: readonly DisbursementItemStatus[] = [
  'queued',
  'submitting',
  'submitted',
  'succeeded',
  'ambiguous',
];

const zUuid = z.string().uuid();
const zVndAmount = z
  .string()
  .regex(/^(?:(?:0\.(?=\d{1,4}$)\d*[1-9]\d*)|(?:[1-9]\d{0,14}(?:\.\d{1,4})?))$/, 'So tien VND phai la chuoi thap phan duong');

export const isLiveTingeeDisbursementEnabled = (): boolean =>
  process.env.TINGEE_DISBURSEMENT_ENABLED === 'true';

export const isSandboxDisbursementEnabled = (): boolean =>
  process.env.TINGEE_DISBURSEMENT_SANDBOX_ENABLED === 'true';

export function assertDisbursementProviderEnabled(provider: DisbursementProviderDb): void {
  if (provider === 'disbursement_tingee' && !isLiveTingeeDisbursementEnabled()) {
    throw new DomainError(
      'DISBURSEMENT_DISABLED',
      403,
      'Chi ho tu dong qua Tingee dang tat tren he thong; hay xuat file chuyen khoan thu cong',
    );
  }
  if (provider === 'disbursement_sandbox' && !isSandboxDisbursementEnabled()) {
    throw new DomainError(
      'DISBURSEMENT_DISABLED',
      403,
      'Moi truong sandbox chi ho dang tat tren he thong',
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
  voided: boolean;
  frozen: string | null;
  in_disbursement: boolean;
  doc_in_disbursement: boolean;
  entity_allowed: boolean;
}

async function lockAndVerifyPaymentsForDisbursement(
  ctx: CommandContext,
  rawIds: readonly string[],
): Promise<{ payments: LockedPaymentRow[]; legalEntityId: string; totalAmount: string }> {
  const ids = [...new Set(rawIds.map((id) => id.toLowerCase()))].sort();
  if (ids.length === 0) {
    throw new DomainError('DISBURSEMENT_EMPTY', 422, 'Can chon it nhat mot khoan chi nha cung cap');
  }

  // Acquire the exact same ascending-id row lock on supplier_payment as bank_file.export and supplier_payment.cancel.
  const { rows } = await sql<LockedPaymentRow>`
    SELECT p.id, p.legal_entity_id, p.party_id, p.purchase_document_id,
           p.amount::text AS amount, p.currency, p.status, p.export_count, p.payable_after,
           (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS ready,
           (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
           (v.document_id IS NOT NULL) AS voided,
           (q.payload ->> 'amount') AS frozen,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.supplier_payment_id = p.id
               AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
           ) AS in_disbursement,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.purchase_document_id = p.purchase_document_id
               AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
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
    FOR UPDATE OF p
  `.execute(ctx.trx);

  const byId = new Map(rows.filter((r) => r.entity_allowed).map((r) => [r.id, r]));
  for (const id of ids) {
    if (!byId.has(id)) {
      throw new DomainError('SUPPLIER_PAYMENT_NOT_FOUND', 404, 'Khong tim thay khoan chi nha cung cap', { paymentId: id });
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
        'Mot lo chi ho chi gom cac khoan chi cua cung mot phap nhan',
        { paymentId: p.id },
      );
    }
    if (p.currency !== 'VND') {
      throw new DomainError('DISBURSEMENT_CURRENCY_VND_ONLY', 422, 'Chi ho Tingee chi ho tro dong tien VND', {
        paymentId: p.id,
      });
    }
    if (p.status !== 'approved') {
      throw new DomainError(
        'SUPPLIER_PAYMENT_NOT_APPROVED',
        409,
        'Khoan chi khong con o trang thai da duyet',
        { paymentId: p.id },
      );
    }
    if (p.export_count > 0) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_ALREADY_EXPORTED',
        409,
        'Khoan chi nay da duoc xuat file chuyen khoan thu cong; khong the chi ho tu dong',
        { paymentId: p.id },
      );
    }
    if (p.in_disbursement || p.doc_in_disbursement) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_IN_DISBURSEMENT',
        409,
        'Khoan chi hoac hoa don nay da nam trong mot lo chi ho dang xu ly',
        { paymentId: p.id },
      );
    }
    if (!p.ready) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_HELD',
        409,
        'Khoan chi dang trong thoi gian giu 24 gio cho tai khoan ngan hang moi',
        { paymentId: p.id },
      );
    }
    if (!p.account_ok) {
      throw new DomainError(
        'SUPPLIER_PAYMENT_ACCOUNT_CHANGED',
        409,
        'Tai khoan ngan hang cua nha cung cap da thay doi sau khi duyet; hay tao de xuat chi moi',
        { paymentId: p.id },
      );
    }
    if (p.voided) {
      throw new DomainError('SUPPLIER_PAYMENT_DOCUMENT', 409, 'Hoa don cua khoan chi da bi huy', { paymentId: p.id });
    }
    if (p.frozen !== null && !money(p.frozen).eq(money(p.amount))) {
      throw new DomainError('SUPPLIER_PAYMENT_AMOUNT_MISMATCH', 409, 'So tien khoan chi khong khop de xuat da duyet', {
        paymentId: p.id,
      });
    }
    total = total.plus(money(p.amount));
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
      `Tong lo chi (${batchTotal.toFixed(0)} VND) vuot han muc moi lo (${maxBatch.toFixed(0)} VND)`,
      { batchTotal: batchTotalStr, maxBatchAmountVnd: policy.maxBatchAmountVnd },
    );
  }
  if (projectedDaily.gt(maxDaily)) {
    throw new DomainError(
      'DISBURSEMENT_CAP_EXCEEDED',
      422,
      `Tong chi trong ngay (${projectedDaily.toFixed(0)} VND) vuot han muc ngay (${maxDaily.toFixed(0)} VND)`,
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
      throw new DomainError('FORBIDDEN', 403, 'Chi chu so huu moi cap nhat duoc han muc chi ho');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Can xac thuc hai lop (MFA) trong 5 phut gan nhat');
    }
    const batchCap = money(input.maxBatchAmountVnd);
    const dailyCap = money(input.maxDailyAmountVnd);
    if (batchCap.gt(money(SYSTEM_CEILING_BATCH_VND)) || dailyCap.gt(money(SYSTEM_CEILING_DAILY_VND))) {
      throw new DomainError('DISBURSEMENT_CAP_CEILING', 422, 'Han muc vuot nguong tran he thong cho phep');
    }
    if (dailyCap.lt(batchCap)) {
      throw new DomainError('DISBURSEMENT_CAP_INVALID', 422, 'Han muc ngay phai lon hon hoac bang han muc moi lo');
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
          updated_at: ctx.now,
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

export const disbursementBatchPrepare = defineCommand({
  name: 'finance.disbursement_batch.prepare',
  input: zDisbursementBatchPrepare,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chi nguoi dung moi tao duoc de xuat chi ho');
    }
    assertDisbursementProviderEnabled(input.provider);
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
      title: `Chi ho ${payments.length} khoan (${money(totalAmount).toFixed(0)} VND)`.slice(0, 300),
      payload,
      legalEntityId,
    };
  },
});

export const disbursementBatchApproveDispatch = defineCommand({
  name: DISBURSEMENT_BATCH_COMMAND,
  input: zDisbursementBatchApprovePayload,
  risk: 'R3',
  sideEffect: 'external',
  access: 'proposal',
  proposalKind: DISBURSEMENT_BATCH_KIND,
  handler: async (ctx, input) => {
    if (!ctx.proposalId) {
      throw new DomainError('PROPOSAL_REQUIRED', 403, 'Can phe duyet de xuat R3 truoc khi gui chi ho');
    }
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chi nguoi dung moi duyet duoc lo chi ho');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Can xac thuc hai lop (MFA) trong 5 phut gan nhat');
    }
    assertDisbursementProviderEnabled(input.provider);

    // Layer 2: four-eyes check when org has >1 eligible approver; explicit owner-override audit for 1-person OPC.
    const { rows: approverRows } = await sql<{ count: string }>`
      SELECT pg_catalog.count(*)::text AS count
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = ${ctx.orgId}::uuid AND m.role IN ('owner', 'admin')
    `.execute(ctx.trx);
    const approverCount = Number(approverRows[0]?.count ?? '0');

    const proposal = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'requested_by_user'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', ctx.proposalId)
      .executeTakeFirst();

    const isSelfApproved = Boolean(proposal?.requested_by_user && proposal.requested_by_user === ctx.actor.userId);
    if (approverCount > 1 && isSelfApproved) {
      throw new DomainError(
        'FOUR_EYES_REQUIRED',
        403,
        'To chuc co nhieu nguoi duyet; nguoi tao lo chi ho khong duoc tu phe duyet',
      );
    }

    const { payments, legalEntityId, totalAmount } = await lockAndVerifyPaymentsForDisbursement(
      ctx,
      input.supplierPaymentIds,
    );
    if (legalEntityId !== input.legalEntityId || !money(totalAmount).eq(money(input.totalAmount))) {
      throw new DomainError('DISBURSEMENT_PAYLOAD_MISMATCH', 409, 'Thong tin lo chi ho khong khop voi de xuat ban dau');
    }

    const { capDate } = await assertWithinVndCaps(ctx.trx, ctx.orgId, totalAmount);

    const batchId = randomUUID();
    const stepUpAt = ctx.actor.mfaAt ? new Date(ctx.actor.mfaAt) : ctx.now;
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
    await ctx.emit(DISBURSEMENT_EVENT_QUEUED, {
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
      throw new DomainError('FORBIDDEN', 403, 'Chi nguoi dung moi huy duoc lo chi ho');
    }
    const batch = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId.toLowerCase())
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new DomainError('DISBURSEMENT_BATCH_NOT_FOUND', 404, 'Khong tim thay lo chi ho');
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .forUpdate()
      .execute();

    if (batch.status !== 'queued' || items.some((i) => i.status !== 'queued')) {
      throw new DomainError(
        'DISBURSEMENT_ALREADY_SUBMITTED',
        409,
        'Lo chi ho da bat dau gui len ngan hang nen khong the huy',
      );
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({
        status: 'cancelled',
        cancelled_by: ctx.actor.userId,
        cancelled_at: ctx.now,
        cancel_reason: input.reason,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    ctx.audit({ batchId: batch.id, hasReason: true });
    return { batchId: batch.id, status: 'cancelled' as const };
  },
});

const zDisbursementReconcileStatus = z.strictObject({
  provider: z.enum(DISBURSEMENT_PROVIDERS),
  idempotencyKey: z.string().regex(/^LUDY-[0-9a-f]{24}$/),
  status: z.enum(['submitted', 'succeeded', 'failed', 'ambiguous']),
  providerTxId: z.string().max(128).optional(),
  providerCode: z.string().max(64).optional(),
  settledAt: z.string().optional(),
  externalTxId: z.string().min(1).max(128).optional(),
  signatureSha512: z.string().regex(/^[0-9a-f]{128}$/).optional(),
});

export const disbursementReconcileStatus = defineCommand({
  name: 'finance.disbursement.reconcile_status',
  input: zDisbursementReconcileStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    // Optional idempotent webhook event recording.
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

    const item = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select([
        'id',
        'batch_id',
        'legal_entity_id',
        'supplier_payment_id',
        'purchase_document_id',
        'amount',
        'status',
        'voucher_proposal_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .forUpdate()
      .executeTakeFirst();

    if (!item) {
      return { duplicate: false, found: false, voucherProposalId: null as string | null };
    }

    // Never regress a terminal succeeded/failed/cancelled item.
    if (item.status === 'succeeded' || item.status === 'cancelled') {
      return { duplicate: false, found: true, voucherProposalId: item.voucher_proposal_id };
    }

    let voucherProposalId = item.voucher_proposal_id;
    const settledAt = input.settledAt ? new Date(input.settledAt) : input.status === 'succeeded' ? ctx.now : null;

    // Layer 3: reconciliation creates ONLY a pending finance.voucher.record proposal (zero automatic ledger posting!).
    if (input.status === 'succeeded' && !voucherProposalId) {
      const payment = await ctx.trx
        .selectFrom('ludy_finance.supplier_payment as p')
        .innerJoin('ludy_finance.purchase_document as d', (join) =>
          join.onRef('d.org_id', '=', 'p.org_id').onRef('d.id', '=', 'p.purchase_document_id'),
        )
        .select(['p.party_id', 'p.legal_entity_id', 'p.amount', 'd.invoice_number'])
        .where('p.org_id', '=', ctx.orgId)
        .where('p.id', '=', item.supplier_payment_id)
        .executeTakeFirst();

      if (payment) {
        const proposalId = randomUUID();
        const txRef = input.providerTxId ?? input.externalTxId ?? input.idempotencyKey;
        const entryDate = await vietnamToday(ctx.trx);
        const amountStr = money(item.amount).toFixed(4);
        const description = `Chi ho Tingee thanh toan NCC (HD ${payment.invoice_number ?? ''}, ref ${txRef}, sp ${item.supplier_payment_id})`.slice(
          0,
          300,
        );

        await ctx.trx
          .insertInto('ludy_kernel.proposal')
          .values({
            org_id: ctx.orgId,
            id: proposalId,
            legal_entity_id: payment.legal_entity_id,
            kind: VOUCHER_KIND,
            command: VOUCHER_COMMAND,
            title: `De xuat ghi so phieu chi ho ${money(item.amount).toFixed(0)} VND`.slice(0, 300),
            status: 'pending',
            payload: JSON.stringify({
              payload: {
                type: 'bank_payment',
                entryDate,
                partyId: payment.party_id,
                description,
                currency: 'VND',
                lines: [
                  { accountCode: '331', debit: amountStr, credit: '0', partyId: payment.party_id },
                  { accountCode: '1121', debit: '0', credit: amountStr },
                ],
                invoiceAllocations: [{ documentId: item.purchase_document_id, amount: amountStr }],
              },
              acceptFailedChecks: false,
            }),
          })
          .execute();
        voucherProposalId = proposalId;
      }
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({
        status: input.status,
        provider_tx_id: input.providerTxId ?? input.externalTxId ?? null,
        provider_code: input.providerCode ?? null,
        settled_at: settledAt,
        voucher_proposal_id: voucherProposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.id)
      .execute();

    // Roll up batch status.
    const allItems = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', item.batch_id)
      .execute();

    const nextBatchStatus = computeBatchStatus(allItems.map((r) => r.status));
    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({ status: nextBatchStatus, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', item.batch_id)
      .execute();

    if (input.externalTxId) {
      await ctx.trx
        .updateTable('ludy_finance.disbursement_webhook_event')
        .set({ processing_status: 'processed', proposal_id: voucherProposalId })
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('external_tx_id', '=', input.externalTxId)
        .execute();
    }

    ctx.audit({
      batchId: item.batch_id,
      itemId: item.id,
      status: input.status,
      hasVoucherProposal: Boolean(voucherProposalId),
    });

    return { duplicate: false, found: true, status: input.status, voucherProposalId };
  },
});

const zDisbursementHookSet = z.strictObject({
  connectionId: zUuid,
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
      throw new DomainError('FORBIDDEN', 403, 'Chi chu so huu moi tao duoc dia chi webhook chi ho');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 403, 'Can xac thuc hai lop (MFA) trong 5 phut gan nhat');
    }
    const connection = await ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select(['provider', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.connectionId)
      .executeTakeFirst();
    if (!connection || (connection.provider !== 'disbursement_tingee' && connection.provider !== 'disbursement_sandbox')) {
      throw new DomainError('DISBURSEMENT_CONNECTION_NOT_FOUND', 404, 'Khong tim thay ket noi chi ho');
    }
    if (connection.status !== 'active') {
      throw new DomainError('DISBURSEMENT_CONNECTION_INACTIVE', 422, 'Ket noi chi ho khong con hoat dong');
    }
    const key = disbursementHookKey();
    const { rows } = await sql<{ made: boolean }>`
      SELECT ludy_finance.disbursement_hook_set(${input.connectionId}::uuid, ${disbursementHookKeyHash(key)}) AS made
    `.execute(ctx.trx);
    const created = rows[0]?.made === true;
    // Audit stores ONLY the created flag, never the plaintext key.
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

const zDisbursementMarkSubmitting = z.strictObject({
  batchId: zUuid,
});

export const disbursementBatchMarkSubmitting = defineCommand({
  name: 'finance.disbursement_batch.mark_submitting',
  input: zDisbursementMarkSubmitting,
  risk: 'R1',
  sideEffect: 'internal',
  access: SYSTEM_ONLY,
  handler: async (ctx, input) => {
    await lockOrgDisbursementCap(ctx.trx, ctx.orgId);
    const batch = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch')
      .select(['id', 'status', 'hold_until'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.batchId)
      .forUpdate()
      .executeTakeFirst();
    if (!batch || batch.status !== 'queued') return { ready: false as const, reason: 'NOT_QUEUED' };
    if (batch.hold_until && new Date(batch.hold_until).getTime() > ctx.now.getTime()) {
      return { ready: false as const, reason: 'HELD' };
    }

    const items = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item')
      .select(['id', 'amount', 'cap_date'])
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', '=', 'queued')
      .forUpdate()
      .execute();
    if (items.length === 0) return { ready: false as const, reason: 'EMPTY' };

    // Dispatch-time Vietnam-day accounting: re-verify daily cap for today's Vietnam date (prevents midnight rollover bypass).
    const today = await vietnamToday(ctx.trx);
    const policy = await getOrgDisbursementPolicy(ctx.trx, ctx.orgId);
    const { rows: otherRows } = await sql<{ total: string }>`
      SELECT COALESCE(SUM(i.amount), 0)::text AS total
      FROM ludy_finance.disbursement_batch_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.batch_id <> ${batch.id}::uuid
        AND i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
        AND (i.cap_date = ${today}::date OR (i.cap_date IS NULL AND i.status = 'queued'))
    `.execute(ctx.trx);
    const batchTotal = items.reduce((acc, i) => acc.plus(money(i.amount)), money('0'));
    const projectedDaily = money(otherRows[0]?.total ?? '0').plus(batchTotal);
    if (projectedDaily.gt(money(policy.maxDailyAmountVnd))) {
      return { ready: false as const, reason: 'DAILY_CAP_EXCEEDED' };
    }

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch_item')
      .set({
        status: 'submitting',
        cap_date: today,
        submitting_at: ctx.now,
        dispatched_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('batch_id', '=', batch.id)
      .where('status', '=', 'queued')
      .execute();

    await ctx.trx
      .updateTable('ludy_finance.disbursement_batch')
      .set({ status: 'submitting', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', batch.id)
      .execute();

    return { ready: true as const, capDate: today };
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
        .set({ status: computeBatchStatus(all.map((r) => r.status)), updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', batchId)
        .execute();
    }
    return { swept: rows.length };
  },
});

export const disbursementCommands = [
  disbursementLimitUpdate,
  disbursementBatchPrepare,
  disbursementBatchApproveDispatch,
  disbursementBatchCancel,
  disbursementBatchMarkSubmitting,
  disbursementSweepStaleSubmitting,
  disbursementReconcileStatus,
  disbursementHookSet,
];

export const disbursementDispatchPayload = defineQuery({
  name: 'finance.disbursement.dispatch_payload',
  input: z.strictObject({ batchId: zUuid }),
  access: SYSTEM_ONLY,
  sensitive: true,
  auditDetail: () => ({ kind: 'finance_disbursement_dispatch' }),
  handler: async (ctx, input) => {
    const rows = await ctx.trx
      .selectFrom('ludy_finance.disbursement_batch_item as i')
      .innerJoin('ludy_finance.supplier_payment as p', (j) =>
        j.onRef('p.org_id', '=', 'i.org_id').onRef('p.id', '=', 'i.supplier_payment_id'),
      )
      .innerJoin('ludy_finance.supplier_bank_account as a', (j) =>
        j.onRef('a.org_id', '=', 'p.org_id').onRef('a.id', '=', 'p.bank_account_id'),
      )
      .leftJoin('ludy_finance.purchase_document_void as v', (j) =>
        j.onRef('v.org_id', '=', 'p.org_id').onRef('v.document_id', '=', 'p.purchase_document_id'),
      )
      .select([
        'i.id',
        'i.idempotency_key',
        'i.amount',
        'p.party_id',
        'p.status as payment_status',
        'p.payable_after',
        'a.status as account_status',
        'a.bank_name',
        'a.number_sealed',
        'a.account_holder_sealed',
        'a.number_hash',
        'a.hash_key_id',
        'p.number_hash as pinned_hash',
        'p.hash_key_id as pinned_hash_key_id',
        'v.document_id as voided_doc_id',
      ])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.batch_id', '=', input.batchId)
      .where('i.status', '=', 'queued')
      .execute();

    if (rows.length === 0) return [];
    const opened = await ctx.openMany(
      rows.flatMap((r) => [
        { sealed: r.account_holder_sealed, place: HOLDER_PLACE, ref: supplierSubject(r.party_id) },
        { sealed: r.number_sealed, place: NUMBER_PLACE, ref: supplierSubject(r.party_id) },
      ]),
    );
    return rows.map((r, idx) => ({
      id: r.id,
      idempotencyKey: r.idempotency_key,
      amount: money(r.amount).toFixed(4),
      paymentStatus: r.payment_status,
      payableAfter: r.payable_after ? new Date(r.payable_after).toISOString() : null,
      accountStatus: r.account_status,
      bankName: r.bank_name,
      hashMatches: r.number_hash === r.pinned_hash && r.hash_key_id === r.pinned_hash_key_id,
      voided: r.voided_doc_id !== null,
      accountHolder: typeof opened[2 * idx] === 'string' ? opened[2 * idx]!.trim() : null,
      accountNumber: typeof opened[2 * idx + 1] === 'string' ? opened[2 * idx + 1]!.replace(/\s+/g, '') : null,
    }));
  },
});

export const disbursementQueries = [
  disbursementLimitGet,
  disbursementBatchList,
  disbursementHookStatus,
  disbursementDispatchPayload,
];

export const LIVE_DISBURSEMENT_ITEM_STATUSES = LIVE_ITEM_STATUSES;
