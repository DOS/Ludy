// SPDX-License-Identifier: AGPL-3.0-only
// Finance module commands and queries for Tingee payment collection and Virtual Accounts (VA) (Issue #9532).
// All state mutations run through Runtime.execute(). Verified inbound webhooks update intent tracking
// and create a pending receipt-voucher proposal; human approval is required to post journal entries.
import { randomUUID } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import { eligibleApprovers } from '@ludy/kernel';
import {
  VOUCHER_COMMAND,
  zAssignVirtualAccountInput,
  zCancelPaymentCollectionIntentInput,
  zCloseVirtualAccountInput,
  zCreatePaymentCollectionIntentInput,
  zListPaymentCollectionIntentsInput,
  zListVirtualAccountsInput,
  zRecordWebhookPaymentInput,
  type PaymentCollectionIntentView,
  type RecordWebhookPaymentResult,
  type VirtualAccountAssignmentView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { buildVoucherProposal } from './cash-voucher.ts';
import type { FinanceCommandList, FinanceQueryList } from './intake.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

function toIntentView(row: {
  id: string;
  provider: 'tingee' | 'sandbox';
  reference_kind: 'invoice' | 'quote' | 'deposit' | 'manual';
  reference_id: string;
  party_id: string | null;
  amount: string;
  currency: 'VND';
  status: 'pending' | 'paid' | 'cancelled' | 'expired';
  provider_intent_id: string | null;
  payment_url: string | null;
  qr_data: string | null;
  virtual_account_number: string | null;
  bank_code: string | null;
  description: string;
  expires_at: Date | null;
  paid_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
}): PaymentCollectionIntentView {
  return {
    id: row.id,
    provider: row.provider,
    referenceKind: row.reference_kind,
    referenceId: row.reference_id,
    partyId: row.party_id,
    amount: money(row.amount).toFixed(4),
    currency: row.currency,
    status: row.status,
    providerIntentId: row.provider_intent_id,
    paymentUrl: row.payment_url,
    qrData: row.qr_data,
    virtualAccountNumber: row.virtual_account_number,
    bankCode: row.bank_code,
    description: row.description,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    paidAt: row.paid_at ? row.paid_at.toISOString() : null,
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

function toVaView(row: {
  id: string;
  provider: 'tingee' | 'sandbox';
  scope_kind: 'partner' | 'invoice';
  reference_id: string;
  party_id: string | null;
  account_number: string;
  account_name: string;
  bank_code: string;
  provider_va_id: string | null;
  expected_amount: string | null;
  currency: 'VND';
  status: 'active' | 'closed';
  closed_at: Date | null;
  created_at: Date;
}): VirtualAccountAssignmentView {
  return {
    id: row.id,
    provider: row.provider,
    scopeKind: row.scope_kind,
    referenceId: row.reference_id,
    partyId: row.party_id,
    accountNumber: row.account_number,
    accountName: row.account_name,
    bankCode: row.bank_code,
    providerVaId: row.provider_va_id,
    expectedAmount: row.expected_amount !== null ? money(row.expected_amount).toFixed(4) : null,
    currency: row.currency,
    status: row.status,
    closedAt: row.closed_at ? row.closed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

const createIntent = defineCommand({
  name: 'finance.payment_collection.create_intent',
  input: zCreatePaymentCollectionIntentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PaymentCollectionIntentView> => {
    const normalizedAmount = money(input.amount);
    if (!normalizedAmount.gt(0)) {
      throw new DomainError('INVALID_AMOUNT', 422, 'So tien thu phai lon hon 0');
    }
    const id = randomUUID();
    const createdBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const row = await ctx.trx
      .insertInto('ludy_finance.payment_collection_intent')
      .values({
        org_id: ctx.orgId,
        id,
        provider: input.provider,
        reference_kind: input.referenceKind,
        reference_id: input.referenceId,
        party_id: input.partyId ?? null,
        amount: normalizedAmount.toFixed(4),
        currency: input.currency,
        status: 'pending',
        provider_intent_id: input.providerIntentId ?? null,
        payment_url: input.paymentUrl ?? null,
        qr_data: input.qrData ?? null,
        virtual_account_number: input.virtualAccountNumber ?? null,
        bank_code: input.bankCode ?? null,
        description: input.description,
        expires_at: input.expiresAt ? new Date(input.expiresAt) : null,
        paid_at: null,
        cancelled_at: null,
        created_by: createdBy,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      intent_id: row.id,
      provider: row.provider,
      reference_kind: row.reference_kind,
      reference_id: row.reference_id,
      amount: row.amount,
      currency: row.currency,
    });
    return toIntentView(row);
  },
});

const cancelIntent = defineCommand({
  name: 'finance.payment_collection.cancel_intent',
  input: zCancelPaymentCollectionIntentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PaymentCollectionIntentView> => {
    const existing = await ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.intentId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Khong tim thay yeu cau thu tien');
    }
    if (existing.status !== 'pending') {
      throw new DomainError('CONFLICT', 409, 'Chi co the huy yeu cau thu tien dang cho thanh toan');
    }
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.payment_collection_intent')
      .set({
        status: 'cancelled',
        cancelled_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.intentId)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ intent_id: updated.id, status: updated.status });
    return toIntentView(updated);
  },
});

const assignVa = defineCommand({
  name: 'finance.payment_collection.assign_va',
  input: zAssignVirtualAccountInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<VirtualAccountAssignmentView> => {
    const expectedAmount = input.expectedAmount !== undefined ? money(input.expectedAmount) : null;
    if (expectedAmount !== null && !expectedAmount.gt(0)) {
      throw new DomainError('INVALID_AMOUNT', 422, 'So tien du kien phai lon hon 0');
    }
    const id = randomUUID();
    const createdBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const row = await ctx.trx
      .insertInto('ludy_finance.virtual_account_assignment')
      .values({
        org_id: ctx.orgId,
        id,
        provider: input.provider,
        scope_kind: input.scopeKind,
        reference_id: input.referenceId,
        party_id: input.partyId ?? null,
        account_number: input.accountNumber,
        account_name: input.accountName,
        bank_code: input.bankCode,
        provider_va_id: input.providerVaId ?? null,
        expected_amount: expectedAmount !== null ? expectedAmount.toFixed(4) : null,
        currency: input.currency,
        status: 'active',
        closed_at: null,
        created_by: createdBy,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      va_assignment_id: row.id,
      provider: row.provider,
      scope_kind: row.scope_kind,
      reference_id: row.reference_id,
      bank_code: row.bank_code,
    });
    return toVaView(row);
  },
});

const closeVa = defineCommand({
  name: 'finance.payment_collection.close_va',
  input: zCloseVirtualAccountInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<VirtualAccountAssignmentView> => {
    const existing = await ctx.trx
      .selectFrom('ludy_finance.virtual_account_assignment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.vaAssignmentId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Khong tim thay tai khoan ao');
    }
    if (existing.status === 'closed') {
      return toVaView(existing);
    }
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_finance.virtual_account_assignment')
      .set({
        status: 'closed',
        closed_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.vaAssignmentId)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ va_assignment_id: updated.id, status: updated.status });
    return toVaView(updated);
  },
});

const recordWebhookPayment = defineCommand({
  name: 'finance.payment_collection.record_webhook_payment',
  input: zRecordWebhookPaymentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<RecordWebhookPaymentResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chi he thong moi ghi nhan duoc webhook thu tien');
    }
    const paidAmount = money(input.amount);
    if (!paidAmount.gt(0)) {
      throw new DomainError('INVALID_AMOUNT', 422, 'So tien thanh toan phai lon hon 0');
    }
    const paidAt = new Date(input.paidAt);
    const eventId = randomUUID();

    // Idempotent deduplication by (org_id, provider, external_tx_id).
    const inserted = await ctx.trx
      .insertInto('ludy_finance.payment_collection_webhook_event')
      .values({
        org_id: ctx.orgId,
        id: eventId,
        provider: input.provider,
        external_tx_id: input.externalTxId,
        intent_id: null,
        va_assignment_id: null,
        reference_id: input.referenceId ?? null,
        account_number: input.accountNumber ?? null,
        amount: paidAmount.toFixed(4),
        currency: input.currency,
        paid_at: paidAt,
        signature_sha512: input.signatureSha512,
        raw_payload: JSON.stringify(input.rawPayload),
        processing_status: 'received',
        proposal_id: null,
      })
      .onConflict((oc) => oc.columns(['org_id', 'provider', 'external_tx_id']).doNothing())
      .returning('id')
      .executeTakeFirst();

    if (!inserted) {
      const existing = await ctx.trx
        .selectFrom('ludy_finance.payment_collection_webhook_event')
        .select(['id', 'intent_id', 'va_assignment_id', 'proposal_id', 'processing_status'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('external_tx_id', '=', input.externalTxId)
        .executeTakeFirstOrThrow();
      return {
        eventId: existing.id,
        duplicate: true,
        matched: existing.processing_status === 'matched',
        intentId: existing.intent_id,
        vaAssignmentId: existing.va_assignment_id,
        proposalId: existing.proposal_id,
        processingStatus: existing.processing_status,
      };
    }

    // Deterministic matching: VA by (org_id, provider, account_number) first, then pending non-expired intent
    // scoped strictly by the same provider and exact amount match.
    let matchedVaId: string | null = null;
    let matchedPartyId: string | null = null;
    let matchedReferenceId: string | null = input.referenceId ?? null;
    if (input.accountNumber) {
      const va = await ctx.trx
        .selectFrom('ludy_finance.virtual_account_assignment')
        .select(['id', 'reference_id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('account_number', '=', input.accountNumber)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (va) {
        matchedVaId = va.id;
        matchedPartyId = va.party_id;
        matchedReferenceId = matchedReferenceId ?? va.reference_id;
      }
    }

    let matchedIntentId: string | null = null;
    if (matchedReferenceId || input.accountNumber) {
      const candidates = await ctx.trx
        .selectFrom('ludy_finance.payment_collection_intent')
        .select(['id', 'amount', 'reference_id', 'virtual_account_number', 'party_id', 'expires_at'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('status', '=', 'pending')
        .where((eb) => {
          if (matchedVaId && input.accountNumber) {
            return eb('virtual_account_number', '=', input.accountNumber);
          }
          const clauses = [];
          if (matchedReferenceId) clauses.push(eb('reference_id', '=', matchedReferenceId));
          if (input.accountNumber) clauses.push(eb('virtual_account_number', '=', input.accountNumber));
          return eb.or(clauses);
        })
        .orderBy('created_at', 'asc')
        .limit(10)
        .execute();

      const liveCandidates = candidates.filter((c) => c.expires_at === null || c.expires_at.getTime() >= paidAt.getTime());
      const exact = liveCandidates.find((c) => money(c.amount).eq(paidAmount));
      if (exact) {
        matchedIntentId = exact.id;
        matchedPartyId = matchedPartyId ?? exact.party_id;
        await ctx.trx
          .updateTable('ludy_finance.payment_collection_intent')
          .set({ status: 'paid', paid_at: paidAt, updated_at: new Date() })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', exact.id)
          .execute();
      }
    }

    const matched = matchedIntentId !== null || matchedVaId !== null;
    const processingStatus = matched ? 'matched' : 'unmatched';

    // Build a real, approvable finance.voucher.record proposal via buildVoucherProposal + eligibleApprovers.
    // Human approval is required to post any journal entry (zero automatic ledger posting).
    const vnDate = new Date(paidAt.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
    const amountRounded = paidAmount.toDecimalPlaces(2).toString();
    const description = `Thu tien ${input.provider} ${matchedReferenceId ?? input.externalTxId}`.slice(0, 300);
    const voucherRequest = {
      type: 'bank_credit' as const,
      date: vnDate,
      cashAccount: '1121',
      ...(matchedPartyId ? { partyId: matchedPartyId } : {}),
      description,
      lines: [
        {
          account: matchedPartyId ? '131' : '5111',
          amount: amountRounded,
          description,
        },
      ],
    };
    const draft = await buildVoucherProposal(ctx, voucherRequest, [], { plainVoucher: true });
    const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VOUCHER_COMMAND);
    const legalEntityId = typeof draft.payload.legalEntityId === 'string' ? draft.payload.legalEntityId : undefined;

    const proposal = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: draft.kind,
        command: draft.command,
        title: draft.title,
        payload: JSON.stringify(draft.payload),
        eligible_approvers: approvers,
        authors: JSON.stringify([{ type: 'system' }]),
        request_input: JSON.stringify(voucherRequest),
        ...(legalEntityId ? { legal_entity_id: legalEntityId } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .updateTable('ludy_finance.payment_collection_webhook_event')
      .set({
        intent_id: matchedIntentId,
        va_assignment_id: matchedVaId,
        processing_status: processingStatus,
        proposal_id: proposal.id,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', inserted.id)
      .execute();

    ctx.audit({
      webhook_event_id: inserted.id,
      provider: input.provider,
      external_tx_id: input.externalTxId,
      intent_id: matchedIntentId,
      va_assignment_id: matchedVaId,
      proposal_id: proposal.id,
      processing_status: processingStatus,
    });
    await ctx.activity('kernel.proposal', proposal.id, 'proposal.created', 'De xuat phieu thu tu webhook thanh toan');
    await ctx.emit('kernel.proposal.created', { proposalId: proposal.id, kind: draft.kind });

    return {
      eventId: inserted.id,
      duplicate: false,
      matched,
      intentId: matchedIntentId,
      vaAssignmentId: matchedVaId,
      proposalId: proposal.id,
      processingStatus,
    };
  },
});

const listIntents = defineQuery({
  name: 'finance.payment_collection.list_intents',
  input: zListPaymentCollectionIntentsInput,
  access: ALL,
  handler: async (ctx, input): Promise<PaymentCollectionIntentView[]> => {
    let q = ctx.db
      .selectFrom('ludy_finance.payment_collection_intent')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    if (input.referenceId) q = q.where('reference_id', '=', input.referenceId);
    const rows = await q.orderBy('created_at', 'desc').limit(input.limit).execute();
    return rows.map(toIntentView);
  },
});

const listVas = defineQuery({
  name: 'finance.payment_collection.list_vas',
  input: zListVirtualAccountsInput,
  access: ALL,
  handler: async (ctx, input): Promise<VirtualAccountAssignmentView[]> => {
    let q = ctx.db
      .selectFrom('ludy_finance.virtual_account_assignment')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    if (input.referenceId) q = q.where('reference_id', '=', input.referenceId);
    const rows = await q.orderBy('created_at', 'desc').limit(input.limit).execute();
    return rows.map(toVaView);
  },
});

export const paymentCollectionCommands: FinanceCommandList = [
  createIntent,
  cancelIntent,
  assignVa,
  closeVa,
  recordWebhookPayment,
];

export const paymentCollectionQueries: FinanceQueryList = [
  listIntents,
  listVas,
];
