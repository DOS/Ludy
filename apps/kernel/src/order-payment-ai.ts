// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's sales order payment reminder draft (#12303, Wave E1):
// Reads minimal zero-PII order facts via crm.sales_order.payment_reminder_source under RLS,
// then asks InboxReader.orderPaymentReminderWords outside any DB transaction through the AI budget meter.
// The model receives zero order numbers, totals, transfer codes, links, or names; code validates its words
// and composes the exact facts around them, with 100% deterministic fallback when AI is off, capped, busy, or refused.
import {
  AiBudgetExhaustedError,
  buildFallbackOrderPaymentReminder,
  composeOrderPaymentReminder,
  type InboxReader,
  type OrderPaymentReminderFacts,
  type OrderPaymentReminderLocale,
} from '@ludy/agent';
import {
  ORDER_PAGE_PATH,
  ORDER_TOKEN_PATTERN,
  type OrderPaymentReminderAiState,
  type OrderPaymentReminderDraft,
  type OrderPaymentReminderDraftInput,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { OrderPaymentReminderSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface OrderPaymentAi {
  reader: Partial<Pick<InboxReader, 'orderPaymentReminderWords'>> | null;
  budget: DraftBudget;
}

export function orderPaymentAi(reader: OrderPaymentAi['reader'], budget: DraftBudget): OrderPaymentAi {
  return { reader, budget };
}

export function normalizePublicOrderUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith(`${ORDER_PAGE_PATH}#`)) {
    const token = trimmed.slice(ORDER_PAGE_PATH.length + 1);
    if (ORDER_TOKEN_PATTERN.test(token)) return `${ORDER_PAGE_PATH}#${token}`;
    throw new DomainError('VALIDATION', 422, 'Liên kết đơn hàng không hợp lệ');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError('VALIDATION', 422, 'Liên kết đơn hàng không hợp lệ');
  }
  const token = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== ORDER_PAGE_PATH ||
    parsed.search !== '' ||
    !ORDER_TOKEN_PATTERN.test(token)
  ) {
    throw new DomainError('VALIDATION', 422, 'Liên kết đơn hàng không hợp lệ');
  }
  return `${parsed.origin}${ORDER_PAGE_PATH}#${token}`;
}

export async function draftOrderPaymentReminderForOrder(
  runtime: Runtime,
  ai: OrderPaymentAi,
  orgId: string,
  actor: UserActor,
  input: OrderPaymentReminderDraftInput,
): Promise<OrderPaymentReminderDraft> {
  const source = await runtime.query<OrderPaymentReminderSource>(
    'crm.sales_order.payment_reminder_source',
    { orderId: input.orderId, ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}) },
    { actor, orgId },
  );
  const publicUrl = normalizePublicOrderUrl(input.publicUrl);
  const locale: OrderPaymentReminderLocale = input.locale ?? (source.localizationPack === 'global' ? 'en' : 'vi');
  const facts: OrderPaymentReminderFacts = {
    locale,
    orderNumber: source.orderNumber,
    total: source.total,
    currency: source.currency,
    paymentCode: source.paymentCode,
    paymentStatus: source.paymentStatus,
    hasVietQr: source.hasVietQr,
    sellerName: source.sellerName,
    publicUrl,
    milestonePosition: source.milestonePosition ?? null,
    milestoneCount: source.milestoneCount ?? null,
    milestoneLabel: source.milestoneLabel ?? null,
    milestoneDueDate: source.milestoneDueDate ?? null,
  };
  const fallback = (state: OrderPaymentReminderAiState): OrderPaymentReminderDraft => ({
    ai: state,
    tainted: false,
    message: buildFallbackOrderPaymentReminder(facts),
    orderNumber: source.orderNumber,
    total: source.total,
    currency: source.currency,
    paymentCode: source.paymentCode,
    milestonePosition: source.milestonePosition ?? null,
    milestoneLabel: source.milestoneLabel ?? null,
    milestoneDueDate: source.milestoneDueDate ?? null,
  });

  const ask = ai.reader?.orderPaymentReminderWords;
  if (source.aiBlocked || !ask) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const result = await ask(
      {
        locale,
        paymentStatus: source.paymentStatus,
        hasPublicUrl: publicUrl !== null,
        hasVietQr: source.hasVietQr,
        isMilestone: source.milestonePosition != null,
      },
      [source.sellerName],
    );
    if (result.kind === 'none') {
      console.error(`[order-payment-ai] wording refused: ${result.code}`);
      return fallback('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      message: composeOrderPaymentReminder(facts, result.words),
      orderNumber: source.orderNumber,
      total: source.total,
      currency: source.currency,
      paymentCode: source.paymentCode,
      milestonePosition: source.milestonePosition ?? null,
      milestoneLabel: source.milestoneLabel ?? null,
      milestoneDueDate: source.milestoneDueDate ?? null,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    console.error('[order-payment-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
