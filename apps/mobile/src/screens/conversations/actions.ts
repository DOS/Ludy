// SPDX-License-Identifier: AGPL-3.0-only
// Conversation reply, AI draft, and read-mark action executors with strict live-window, viewer, placeholder, and offline guards (issue #4882).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import {
  evaluateReplyWindow,
  hasNamePlaceholder,
  isAuthBlockingError,
  isConversationMissingError,
  isConversationMovedError,
  isLikelyNetworkError,
  isRateLimitedError,
  isReplyWindowClosedError,
  readErrorCodeAndStatus,
  resolveReplyMax,
  type ConversationDetail,
  type OrgRole,
  type ReplyBlockReason,
} from './model.ts';
import {
  mergeQuickOrderCatalog,
  validateQuickOrderDraft,
  type QuickOrderCatalogEntry,
  type QuickOrderCreatedSummary,
  type QuickOrderDraftLine,
  type QuickOrderLink,
  type QuickOrderPaymentInfo,
} from './quick-order-model.ts';

export type ConversationActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | 'offline'
        | 'viewer'
        | 'blocked'
        | 'window-closed'
        | 'empty'
        | 'invalid-char'
        | 'too-long'
        | 'placeholder'
        | 'moved'
        | 'not-found'
        | 'uncertain'
        | 'rate-limited'
        | 'ai-off'
        | 'kernel-step-up'
        | 'auth'
        | 'refused';
      blockReason?: ReplyBlockReason;
      max?: number;
      retryAfterSeconds?: number | null;
      code?: string | null;
      message?: string;
    };

interface ConversationActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  now?: () => number;
  onKernelError?: (error: unknown) => void;
}

function mapActionError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): ConversationActionOutcome<T> {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  if (isConversationMissingError(error)) {
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'not-found', code, message };
  }
  if (isConversationMovedError(error)) {
    const { message } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'moved', code: 'CONVERSATION_MOVED', message };
  }
  if (isReplyWindowClosedError(error)) {
    const { message } = readErrorCodeAndStatus(error);
    return {
      ok: false,
      reason: 'window-closed',
      blockReason: 'window_closed',
      code: 'REPLY_WINDOW_CLOSED',
      message,
    };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    const { message } = readErrorCodeAndStatus(error);
    return {
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: rate.retryAfterSeconds,
      code: 'RATE_LIMITED',
      message,
    };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  const { code, message } = readErrorCodeAndStatus(error);
  return { ok: false, reason: 'refused', code, message };
}

interface SendConversationReplyInput {
  detail: ConversationDetail;
  body: string;
  lastSeenSeq?: number;
  draftId?: string;
  savedReplyId?: string;
  role: OrgRole;
}

export async function sendConversationReply(
  deps: ConversationActionDeps,
  input: SendConversationReplyInput,
): Promise<ConversationActionOutcome<Awaited<ReturnType<LudyClient['conversations']['reply']>>>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const nowFn = deps.now ?? (() => Date.now());
  const windowState = evaluateReplyWindow({
    replyWindowUntil: input.detail.conversation.replyWindowUntil,
    reply: input.detail.reply,
    nowMs: nowFn(),
  });
  if (!windowState.allowed) {
    return {
      ok: false,
      reason: windowState.blockReason === 'window_closed' ? 'window-closed' : 'blocked',
      blockReason: windowState.blockReason ?? 'not_supported',
    };
  }

  if (input.body.includes('\u0000')) {
    return { ok: false, reason: 'invalid-char' };
  }
  const trimmed = input.body.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  const max = resolveReplyMax(input.detail.conversation.channel.provider, input.detail.conversation.kind);
  if (trimmed.length > max) {
    return { ok: false, reason: 'too-long', max };
  }
  if (hasNamePlaceholder(trimmed)) {
    return { ok: false, reason: 'placeholder' };
  }

  try {
    const value = await deps.client.conversations.reply({
      conversationId: input.detail.conversation.id,
      body: trimmed,
      lastSeenSeq: input.lastSeenSeq ?? input.detail.conversation.lastSeq,
      ...(input.draftId ? { draftId: input.draftId } : {}),
      ...(input.savedReplyId ? { savedReplyId: input.savedReplyId } : {}),
    });
    return { ok: true, value };
  } catch (error) {
    const mapped = mapActionError<Awaited<ReturnType<LudyClient['conversations']['reply']>>>(
      error,
      deps.onKernelError,
    );
    if (!mapped.ok) {
      const { code, status, message } = readErrorCodeAndStatus(error);
      if (mapped.reason === 'offline' || (status !== null && status >= 500)) {
        return { ok: false, reason: 'uncertain', code, message };
      }
    }
    return mapped;
  }
}

export async function requestConversationDraft(
  deps: ConversationActionDeps,
  input: { conversationId: string; role: OrgRole; aiEnabled: boolean },
): Promise<ConversationActionOutcome<Awaited<ReturnType<LudyClient['conversations']['draftRequest']>>>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'ai-off' };

  try {
    const value = await deps.client.conversations.draftRequest({
      conversationId: input.conversationId,
    });
    return { ok: true, value };
  } catch (error) {
    return mapActionError(error, deps.onKernelError);
  }
}

export async function discardConversationDraft(
  deps: ConversationActionDeps,
  input: { draftId: string; role: OrgRole },
): Promise<ConversationActionOutcome<Awaited<ReturnType<LudyClient['conversations']['draftDiscard']>>>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  try {
    const value = await deps.client.conversations.draftDiscard({
      draftId: input.draftId,
    });
    return { ok: true, value };
  } catch (error) {
    return mapActionError(error, deps.onKernelError);
  }
}

export async function markConversationRead(
  deps: ConversationActionDeps,
  input: { conversationId: string; seq: number },
): Promise<ConversationActionOutcome<Awaited<ReturnType<LudyClient['conversations']['markRead']>>>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.conversations.markRead({
      conversationId: input.conversationId,
      seq: input.seq,
    });
    return { ok: true, value };
  } catch (error) {
    return mapActionError(error, deps.onKernelError);
  }
}

export type QuickOrderActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | 'offline'
        | 'viewer'
        | 'no-lines'
        | 'invalid-line'
        | 'invalid-char'
        | 'kernel-step-up'
        | 'auth'
        | 'refused';
      code?: string | null;
      message?: string;
    };

export interface QuickOrderCatalogResult {
  entries: QuickOrderCatalogEntry[];
  orgBaseCurrency: string;
  currencyResolved: boolean;
  defaultVat: string;
  financeEnabled: boolean;
}

export async function loadQuickOrderCatalog(
  deps: ConversationActionDeps,
  input: { search?: string; partyId?: string | null; currency?: string } = {},
): Promise<QuickOrderActionOutcome<QuickOrderCatalogResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const query = input.search?.trim() ?? '';
  const settingCall =
    typeof deps.client.crm?.quotes?.setting === 'function'
      ? deps.client.crm.quotes.setting({})
      : Promise.resolve(null);
  const orgCall =
    typeof deps.client.org?.get === 'function' ? deps.client.org.get() : Promise.resolve(null);

  const [presetsRes, stockRes, settingRes, orgRes] = await Promise.allSettled([
    deps.client.crm.quotes.presets.list({
      ...(query ? { q: query } : {}),
      limit: 50,
    }),
    deps.client.crm.quotes.stockCatalog({
      ...(query ? { search: query } : {}),
      ...(input.partyId ? { partyId: input.partyId } : {}),
      ...(input.currency ? { currency: input.currency } : {}),
      limit: 25,
    }),
    settingCall,
    orgCall,
  ]);

  if (presetsRes.status === 'rejected' && isAuthBlockingError(presetsRes.reason)) {
    deps.onKernelError?.(presetsRes.reason);
    return { ok: false, reason: 'auth' };
  }
  if (stockRes.status === 'rejected' && isAuthBlockingError(stockRes.reason)) {
    deps.onKernelError?.(stockRes.reason);
    return { ok: false, reason: 'auth' };
  }
  if (settingRes.status === 'rejected' && isAuthBlockingError(settingRes.reason)) {
    deps.onKernelError?.(settingRes.reason);
    return { ok: false, reason: 'auth' };
  }
  if (orgRes.status === 'rejected' && isAuthBlockingError(orgRes.reason)) {
    deps.onKernelError?.(orgRes.reason);
    return { ok: false, reason: 'auth' };
  }
  if (presetsRes.status === 'rejected' && stockRes.status === 'rejected') {
    if (isLikelyNetworkError(presetsRes.reason) || isLikelyNetworkError(stockRes.reason)) {
      return { ok: false, reason: 'offline' };
    }
    const { code, message } = readErrorCodeAndStatus(presetsRes.reason);
    return { ok: false, reason: 'refused', code, message };
  }

  const presets = presetsRes.status === 'fulfilled' ? presetsRes.value : [];
  const stockItems = stockRes.status === 'fulfilled' ? stockRes.value.items : [];
  const quoteSetting = settingRes.status === 'fulfilled' ? settingRes.value : null;
  const orgDetail = orgRes.status === 'fulfilled' ? orgRes.value : null;
  const resolvedCurrency =
    orgDetail?.baseCurrency ||
    (stockRes.status === 'fulfilled' ? stockRes.value.orgBaseCurrency : null) ||
    null;
  const orgBaseCurrency = resolvedCurrency || input.currency || 'VND';
  const currencyResolved = resolvedCurrency !== null;
  const defaultVat =
    quoteSetting?.defaultVat || (orgDetail?.localizationPack === 'global' ? '0%' : '10%');
  const financeEnabled = stockRes.status === 'fulfilled' ? stockRes.value.financeEnabled : false;

  return {
    ok: true,
    value: {
      entries: mergeQuickOrderCatalog(presets, stockItems, defaultVat, orgBaseCurrency),
      orgBaseCurrency,
      currencyResolved,
      defaultVat,
      financeEnabled,
    },
  };
}

export interface CreateQuickOrderInput {
  conversationId: string;
  partyId?: string | null;
  buyerName?: string;
  buyerPhone?: string;
  buyerAddress?: string;
  currency?: string;
  lines: readonly QuickOrderDraftLine[];
  role: OrgRole;
  idempotencyKey?: string;
}

export async function createQuickOrderWithVietQr(
  deps: ConversationActionDeps & { crypto: RandomBytesPort },
  input: CreateQuickOrderInput,
): Promise<QuickOrderActionOutcome<QuickOrderCreatedSummary>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const validation = validateQuickOrderDraft({
    lines: input.lines,
    buyerName: input.buyerName,
    buyerPhone: input.buyerPhone,
    buyerAddress: input.buyerAddress,
  });
  if (!validation.ok) {
    return { ok: false, reason: validation.code };
  }

  const buyerName = input.buyerName?.trim();
  const buyerPhone = input.buyerPhone?.trim();
  const buyerAddress = input.buyerAddress?.trim();
  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(deps.crypto);

  try {
    const order = await deps.client.crm.salesOrders.createDirect({
      idempotencyKey,
      conversationId: input.conversationId,
      ...(input.partyId ? { partyId: input.partyId } : {}),
      ...(buyerName ? { buyerName } : {}),
      ...(buyerPhone ? { buyerPhone } : {}),
      ...(buyerAddress ? { buyerAddress } : {}),
      ...(input.currency ? { currency: input.currency } : {}),
      acceptedVia: 'chat',
      lines: input.lines.map((line) => ({
        kind: 'item' as const,
        description: line.description.trim(),
        ...(line.unit && line.unit.trim() !== '' ? { unit: line.unit.trim() } : {}),
        quantity: line.quantity.trim(),
        unitPrice: line.unitPrice.trim(),
        ...(line.discountPercent && line.discountPercent.trim() !== ''
          ? { discountPercent: line.discountPercent.trim() }
          : {}),
        ...(line.vatRate.trim() !== '' ? { vatRate: line.vatRate.trim() } : {}),
        ...(line.stockItemId ? { stockItemId: line.stockItemId } : {}),
        ...(line.quotePresetId ? { quotePresetId: line.quotePresetId } : {}),
      })),
    });

    const [paymentRes, linkRes] = await Promise.allSettled([
      deps.client.crm.salesOrders.paymentInfo({ orderId: order.id }),
      deps.client.crm.salesOrders.createLink({ orderId: order.id }),
    ]);

    const paymentInfo: QuickOrderPaymentInfo | null =
      paymentRes.status === 'fulfilled' ? paymentRes.value : null;
    const orderLink: QuickOrderLink | null =
      linkRes.status === 'fulfilled' ? linkRes.value : null;

    return {
      ok: true,
      value: { order, paymentInfo, orderLink },
    };
  } catch (error) {
    if (isStepUpRequired(error) || isMfaRequired(error)) {
      deps.onKernelError?.(error);
      return { ok: false, reason: 'kernel-step-up' };
    }
    if (isAuthBlockingError(error)) {
      deps.onKernelError?.(error);
      return { ok: false, reason: 'auth' };
    }
    if (isLikelyNetworkError(error)) {
      return { ok: false, reason: 'offline' };
    }
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'refused', code, message };
  }
}
