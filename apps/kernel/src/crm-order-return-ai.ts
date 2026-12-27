// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Wave H5 (#12631) Sales Order Returns, Exchanges & Warranty Claims AI coworker (Dy):
// - Computes deterministic warranty validity (valid | expired | none), SKU 30-day defect/return spike (>= 3),
//   recommended action, and operator checklist even when AI is completely off.
// - Drafts an empathetic Vietnamese/English R2 customer reply via Dy (crm.order_return_triage) outside any DB
//   transaction, through DraftBudget + AI budget meter, honoring kill switches and falling back deterministically.
import {
  AiBudgetExhaustedError,
  buildFallbackOrderReturnReply,
  buildOrderReturnTriageChecklist,
  evaluateSkuDefectSpike,
  recommendedOrderReturnAction,
  type OrderReturnTriageCheckResult,
  type OrderReturnTriageDraftInput,
  type OrderReturnTriageWarrantyState,
} from '@ludy/agent';
import type {
  OrderReturnClaimAiState,
  OrderReturnClaimTriageDraftInput,
  OrderReturnClaimTriageDraftOutput,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { OrderReturnClaimTriageAiSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CrmOrderReturnAi {
  draftOrderReturnTriage?: ((input: OrderReturnTriageDraftInput) => Promise<OrderReturnTriageCheckResult>) | null;
  budget: DraftBudget;
}

export function crmOrderReturnAi(
  ports: {
    draftOrderReturnTriage?: ((input: OrderReturnTriageDraftInput) => Promise<OrderReturnTriageCheckResult>) | null;
  },
  budget: DraftBudget,
): CrmOrderReturnAi {
  return { ...ports, budget };
}

function resolveWarrantyState(source: OrderReturnClaimTriageAiSource): OrderReturnTriageWarrantyState {
  if (source.warrantyMonths === null) return 'none';
  return source.warrantyValidAtClaim === true ? 'valid' : 'expired';
}

export async function draftTriageForOrderReturn(
  runtime: Runtime,
  ai: CrmOrderReturnAi,
  orgId: string,
  actor: UserActor,
  input: OrderReturnClaimTriageDraftInput,
): Promise<OrderReturnClaimTriageDraftOutput> {
  const source = await runtime.query<OrderReturnClaimTriageAiSource>(
    'crm.order_return_claim.triage_ai_source',
    { claimId: input.claimId },
    { actor, orgId },
  );
  const locale: 'vi' | 'en' = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const warrantyState = resolveWarrantyState(source);
  const skuDefectSpike = source.skuDefectSpike || evaluateSkuDefectSpike(source.skuClaimCount30d);
  const recommendedAction = recommendedOrderReturnAction({
    claimType: source.claimType,
    warrantyState,
  });
  const checklist = buildOrderReturnTriageChecklist({
    locale,
    orderNumber: source.orderNumber,
    claimType: source.claimType,
    warrantyState,
    warrantyExpiresOn: source.warrantyExpiresOn,
    skuDefectSpike,
    skuClaims30d: source.skuClaimCount30d,
  });
  const draftInput: OrderReturnTriageDraftInput = {
    locale,
    orderNumber: source.orderNumber,
    claimType: source.claimType,
    itemName: source.lineDescription,
    quantity: source.quantity,
    warrantyState,
    warrantyExpiresOn: source.warrantyExpiresOn,
    skuDefectSpike,
    skuClaims30d: source.skuClaimCount30d,
    reason: source.reason,
    evidenceNote: source.evidenceNote,
    sellerName: source.sellerName,
  };
  const fallback = (state: OrderReturnClaimAiState): OrderReturnClaimTriageDraftOutput => ({
    ai: state,
    tainted: false,
    warrantyState,
    warrantyExpiresOn: source.warrantyExpiresOn,
    skuClaimCount30d: source.skuClaimCount30d,
    skuDefectSpike,
    recommendedAction,
    checklist,
    replyDraft: buildFallbackOrderReturnReply(draftInput),
    conversationId: source.conversationId,
  });

  if (source.aiStopped || !ai.draftOrderReturnTriage) return fallback('off');
  if (source.aiBudgetSpent) return fallback('budget');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ai.draftOrderReturnTriage(draftInput);
    if (res.kind !== 'ok') {
      console.error(`[crm-order-return-ai] triage draft refused: ${res.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      warrantyState,
      warrantyExpiresOn: source.warrantyExpiresOn,
      skuClaimCount30d: source.skuClaimCount30d,
      skuDefectSpike,
      recommendedAction,
      checklist,
      replyDraft: res.reply,
      conversationId: source.conversationId,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[crm-order-return-ai] triage draft failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
