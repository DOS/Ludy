// SPDX-License-Identifier: AGPL-3.0-only
// Finance module commands and queries for Tingee payment collection and Virtual Accounts (VA) (Issue #9532).
// All state mutations run through Runtime.execute(). Verified inbound webhooks update intent tracking
// and create a pending receipt-voucher proposal; human approval is required to post journal entries.
import { randomUUID } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import {
  PAYMENT_COLLECTION_RECEIVED_EVENT,
  VOUCHER_COMMAND,
  zAssignVirtualAccountInput,
  zCancelPaymentCollectionIntentInput,
  zCashVoucherRequest,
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
// Matches packages/kernel-runtime/src/event-payload.ts CODE pattern so free-text provider memos never fail ctx.emit.
const EVENT_CODE_RE = /^[A-Za-z0-9+-][A-Za-z0-9_.:/+=,-]{0,127}$/;
const RECOVERABLE_PROPOSAL_REFUSALS = new Set([
  'PERIOD_LOCKED',
  'UNKNOWN_ACCOUNT',
  'ACCOUNT_INACTIVE',
  'PARTY_NOT_FOUND',
  'LEGAL_ENTITY_REQUIRED',
  'LEGAL_ENTITY_NOT_ALLOWED',
  'VOUCHER_INVALID',
  'UNBALANCED',
]);

function buildCollectionVoucherRequest(params: {
  provider: string;
  referenceId: string | null;
  externalTxId: string;
  paidAt: Date;
  amount: string;
  partyId: string | null;
}) {
  const vnDate = new Date(params.paidAt.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
  const description = `Thu tien ${params.provider} ${params.referenceId ?? params.externalTxId}`.slice(0, 300);
  return {
    type: 'bank_credit' as const,
    date: vnDate,
    cashAccount: '1121',
    ...(params.partyId ? { partyId: params.partyId } : {}),
    description,
    lines: [
      {
        account: params.partyId ? '131' : '3388',
        amount: params.amount,
        description,
      },
    ],
  };
}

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
      throw new DomainError('VALIDATION', 422, 'So tien thu phai lon hon 0');
    }
    if (input.partyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.partyId)
        .executeTakeFirst();
      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Khong tim thay doi tac');
      }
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
      .forUpdate()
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
      .where('status', '=', 'pending')
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('CONFLICT', 409, 'Chi co the huy yeu cau thu tien dang cho thanh toan');
    }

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
      throw new DomainError('VALIDATION', 422, 'So tien du kien phai lon hon 0');
    }
    if (input.partyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.partyId)
        .executeTakeFirst();
      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Khong tim thay doi tac');
      }
    }
    const existingActive = await ctx.trx
      .selectFrom('ludy_finance.virtual_account_assignment')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', input.provider)
      .where('account_number', '=', input.accountNumber)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (existingActive) {
      throw new DomainError('CONFLICT', 409, 'So tai khoan ao dang hoat dong');
    }
    const id = randomUUID();
    const createdBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    let row;
    try {
      row = await ctx.trx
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
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') {
        throw new DomainError('CONFLICT', 409, 'So tai khoan ao dang hoat dong');
      }
      throw error;
    }

    ctx.audit({
      va_assignment_id: row.id,
      provider: row.provider,
      scope_kind: row.scope_kind,
      reference_id: row.reference_id,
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
      .forUpdate()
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
      .where('status', '=', 'active')
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      return toVaView(existing);
    }

    ctx.audit({ va_assignment_id: updated.id, status: updated.status });
    return toVaView(updated);
  },
});

const prepareReceipt = defineCommand({
  name: 'finance.payment_collection.prepare_receipt',
  input: zCashVoucherRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: (ctx, input) => buildVoucherProposal(ctx, input, [], { plainVoucher: true }),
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
      throw new DomainError('VALIDATION', 422, 'So tien thanh toan phai lon hon 0');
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
        .select(['id', 'intent_id', 'va_assignment_id', 'proposal_id', 'processing_status', 'reference_id'])
        .where('org_id', '=', ctx.orgId)
        .where('provider', '=', input.provider)
        .where('external_tx_id', '=', input.externalTxId)
        .forUpdate()
        .executeTakeFirstOrThrow();

      let retriedProposalId = existing.proposal_id;
      let retriedStatus = existing.processing_status;
      if (retriedProposalId === null) {
        let retryPartyId: string | null = null;
        if (existing.va_assignment_id) {
          const vaRow = await ctx.trx
            .selectFrom('ludy_finance.virtual_account_assignment')
            .select('party_id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.va_assignment_id)
            .executeTakeFirst();
          retryPartyId = vaRow?.party_id ?? null;
        }
        if (!retryPartyId && existing.intent_id) {
          const intentRow = await ctx.trx
            .selectFrom('ludy_finance.payment_collection_intent')
            .select('party_id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.intent_id)
            .executeTakeFirst();
          retryPartyId = intentRow?.party_id ?? null;
        }
        const voucherRequest = buildCollectionVoucherRequest({
          provider: input.provider,
          referenceId: existing.reference_id,
          externalTxId: input.externalTxId,
          paidAt,
          amount: paidAmount.toString(),
          partyId: retryPartyId,
        });
        const retryAttempt = await ctx.tryRun<{ proposalId: string }>(
          'kernel.proposal.request_system',
          { command: VOUCHER_COMMAND, input: voucherRequest },
          { recover: (refusal) => RECOVERABLE_PROPOSAL_REFUSALS.has(refusal.code) },
        );
        if (retryAttempt.status === 'ok') {
          retriedProposalId = retryAttempt.value.proposalId;
          retriedStatus = existing.intent_id !== null || existing.va_assignment_id !== null ? 'matched' : 'unmatched';
          await ctx.trx
            .updateTable('ludy_finance.payment_collection_webhook_event')
            .set({ proposal_id: retriedProposalId, processing_status: retriedStatus })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', existing.id)
            .execute();
        }
      }

      return {
        eventId: existing.id,
        duplicate: true,
        matched: retriedStatus === 'matched',
        intentId: existing.intent_id,
        vaAssignmentId: existing.va_assignment_id,
        proposalId: retriedProposalId,
        processingStatus: retriedStatus,
      };
    }

    // Deterministic matching: VA by (org_id, provider, account_number) first, then pending non-expired intent
    // scoped strictly by the same provider and exact amount match.
    let matchedVaId: string | null = null;
    let matchedPartyId: string | null = null;
    let matchedReferenceId: string | null = input.referenceId ?? null;
    let matchedRowReferenceId: string | null = null;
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
        matchedRowReferenceId = va.reference_id;
      }
    }

    let matchedIntentId: string | null = null;
    let matchedReferenceKind: 'invoice' | 'quote' | 'deposit' | 'manual' | null = null;
    if (matchedReferenceId || input.accountNumber) {
      const candidates = await ctx.trx
        .selectFrom('ludy_finance.payment_collection_intent')
        .select(['id', 'amount', 'reference_kind', 'reference_id', 'virtual_account_number', 'party_id', 'expires_at'])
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
        .forUpdate()
        .execute();

      const liveCandidates = candidates.filter((c) => c.expires_at === null || c.expires_at.getTime() >= paidAt.getTime());
      const exact = liveCandidates.find((c) => money(c.amount).eq(paidAmount));
      if (exact) {
        const updated = await ctx.trx
          .updateTable('ludy_finance.payment_collection_intent')
          .set({ status: 'paid', paid_at: paidAt, updated_at: new Date() })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', exact.id)
          .where('status', '=', 'pending')
          .returning('id')
          .executeTakeFirst();
        if (updated) {
          matchedIntentId = exact.id;
          matchedReferenceKind = exact.reference_kind;
          matchedReferenceId = matchedReferenceId ?? exact.reference_id;
          matchedRowReferenceId = exact.reference_id;
          matchedPartyId = matchedPartyId ?? exact.party_id;
        }
      }
    }

    const matched = matchedIntentId !== null || matchedVaId !== null;

    // File a real, approvable finance.voucher.record proposal via ctx.tryRun('kernel.proposal.request_system', ...).
    // Expected domain refusals (e.g. PERIOD_LOCKED, ACCOUNT_INACTIVE) are recovered with processing_status = 'needs_review';
    // transient DB errors propagate so the webhook returns 500 and the provider retries.
    // Human approval is always required to post any journal entry (zero automatic ledger posting).
    const voucherRequest = buildCollectionVoucherRequest({
      provider: input.provider,
      referenceId: matchedReferenceId,
      externalTxId: input.externalTxId,
      paidAt,
      amount: paidAmount.toString(),
      partyId: matchedPartyId,
    });

    const proposalAttempt = await ctx.tryRun<{ proposalId: string }>(
      'kernel.proposal.request_system',
      { command: VOUCHER_COMMAND, input: voucherRequest },
      { recover: (refusal) => RECOVERABLE_PROPOSAL_REFUSALS.has(refusal.code) },
    );

    const proposalId = proposalAttempt.status === 'ok' ? proposalAttempt.value.proposalId : null;
    const proposalSkippedReason = proposalAttempt.status === 'refused' ? proposalAttempt.refusal.code : null;
    const processingStatus =
      proposalAttempt.status === 'refused' ? 'needs_review' : matched ? 'matched' : 'unmatched';

    await ctx.trx
      .updateTable('ludy_finance.payment_collection_webhook_event')
      .set({
        intent_id: matchedIntentId,
        va_assignment_id: matchedVaId,
        processing_status: processingStatus,
        proposal_id: proposalId,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', inserted.id)
      .execute();

    // Only emit referenceId from a matched internal intent/VA row (never raw unmatched payer memo) so
    // unverified payer PII like phone numbers or tax codes never enter the 400-day Object Lock outbox.
    const eventReferenceId =
      matchedRowReferenceId !== null && EVENT_CODE_RE.test(matchedRowReferenceId) ? matchedRowReferenceId : null;

    await ctx.emit(PAYMENT_COLLECTION_RECEIVED_EVENT, {
      eventId: inserted.id,
      provider: input.provider,
      intentId: matchedIntentId,
      vaAssignmentId: matchedVaId,
      referenceKind: matchedReferenceKind,
      referenceId: eventReferenceId,
      amount: paidAmount.toFixed(4),
      currency: input.currency,
      paidAt: paidAt.toISOString(),
      proposalId,
      processingStatus,
    });

    ctx.audit({
      webhook_event_id: inserted.id,
      provider: input.provider,
      external_tx_id: input.externalTxId,
      intent_id: matchedIntentId,
      va_assignment_id: matchedVaId,
      reference_kind: matchedReferenceKind,
      proposal_id: proposalId,
      processing_status: processingStatus,
      ...(proposalSkippedReason ? { proposal_skipped_reason: proposalSkippedReason } : {}),
    });

    return {
      eventId: inserted.id,
      duplicate: false,
      matched,
      intentId: matchedIntentId,
      vaAssignmentId: matchedVaId,
      proposalId,
      processingStatus,
    };
  },
});

const listIntents = defineQuery({
  name: 'finance.payment_collection.list_intents',
  input: zListPaymentCollectionIntentsInput,
  access: ALL,
  handler: async (ctx, input): Promise<PaymentCollectionIntentView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_finance.payment_collection_intent')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    if (input.referenceId) q = q.where('reference_id', '=', input.referenceId);
    if (input.referenceIds && input.referenceIds.length > 0) {
      q = q.where('reference_id', 'in', input.referenceIds);
    }
    const rows = await q.orderBy('created_at', 'desc').limit(input.limit).execute();
    return rows.map(toIntentView);
  },
});

const listVas = defineQuery({
  name: 'finance.payment_collection.list_vas',
  input: zListVirtualAccountsInput,
  access: ALL,
  handler: async (ctx, input): Promise<VirtualAccountAssignmentView[]> => {
    let q = ctx.trx
      .selectFrom('ludy_finance.virtual_account_assignment')
      .selectAll()
      .where('org_id', '=', ctx.orgId);
    if (input.status) q = q.where('status', '=', input.status);
    if (input.referenceId) q = q.where('reference_id', '=', input.referenceId);
    if (input.referenceIds && input.referenceIds.length > 0) {
      q = q.where('reference_id', 'in', input.referenceIds);
    }
    const rows = await q.orderBy('created_at', 'desc').limit(input.limit).execute();
    return rows.map(toVaView);
  },
});

export const paymentCollectionCommands: FinanceCommandList = [
  createIntent,
  cancelIntent,
  assignVa,
  closeVa,
  prepareReceipt,
  recordWebhookPayment,
];

export const paymentCollectionQueries: FinanceQueryList = [
  listIntents,
  listVas,
];
