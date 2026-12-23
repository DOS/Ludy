// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's Chat Commerce order draft suggestion (Wave D1, #12121):
// Runs crm.sales_order.chat_suggest_source in the member's transaction under RLS, then calls
// InboxReader.chatOrderDraft outside any DB transaction through the AI budget meter.
// Read-only, never stores or logs customer words or model answers; falls back cleanly with AI off.
import { AiBudgetExhaustedError, type ChatOrderSuggestRequest, type InboxReader } from '@ludy/agent';
import type { ChatOrderSuggested, ChatOrderSuggestInput } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { ChatOrderSuggestSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ChatOrderAi {
  reader: Partial<Pick<InboxReader, 'chatOrderDraft'>> | null;
  budget: DraftBudget;
}

export function chatOrderAi(reader: ChatOrderAi['reader'], budget: DraftBudget): ChatOrderAi {
  return { reader, budget };
}

export async function suggestChatOrderForConversation(
  runtime: Runtime,
  ai: ChatOrderAi,
  orgId: string,
  actor: UserActor,
  input: ChatOrderSuggestInput,
): Promise<ChatOrderSuggested> {
  const source = await runtime.query<ChatOrderSuggestSource>('crm.sales_order.chat_suggest_source', input, { actor, orgId });
  return suggestChatOrderDraft(ai, orgId, actor.userId, source);
}

export async function suggestChatOrderDraft(
  ai: ChatOrderAi,
  orgId: string,
  userId: string,
  source: ChatOrderSuggestSource,
): Promise<ChatOrderSuggested> {
  const empty = (state: ChatOrderSuggested['ai']): ChatOrderSuggested => ({
    ai: state,
    tainted: true,
    buyerName: source.contactName,
    buyerPhone: source.contactPhone,
    buyerAddress: source.contactAddress,
    citedMessageId: null,
    lines: [],
  });
  const ask = ai.reader?.chatOrderDraft;
  if (!ask) return empty('off');
  if (!source.wordsAllowed) return empty('words_off');
  if (source.messages.length === 0) return empty('no_text');
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');
  try {
    const request: ChatOrderSuggestRequest = {
      conversationId: source.conversationId,
      sourceChannel: source.sourceChannel,
      currency: source.currency,
      localizationPack: source.localizationPack,
      contactName: source.contactName,
      contactPhone: source.contactPhone,
      contactAddress: source.contactAddress,
      messages: source.messages,
      earlier: source.earlier,
      ...(source.presets.length > 0 ? { presets: source.presets } : {}),
      ...(source.stockItems.length > 0 ? { stockItems: source.stockItems } : {}),
      ...(source.stockCatalogTruncated ? { stockCatalogTruncated: true } : {}),
    };
    const result = await ask(request);
    if (result.kind === 'none') {
      console.error(`[chat-order-ai] suggestion refused: ${result.code}`);
      return empty('refused');
    }
    return {
      ai: 'used',
      tainted: true,
      buyerName: result.buyerName,
      buyerPhone: result.buyerPhone,
      buyerAddress: result.buyerAddress,
      citedMessageId: result.citedMessageId,
      lines: result.lines,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return empty('budget');
    console.error('[chat-order-ai] suggestion failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}
