// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Dy's Chat Commerce order draft suggestion (Wave D1, #12121; promo detection #12387):
// Runs crm.sales_order.chat_suggest_source in the member's transaction under RLS, then calls
// InboxReader.chatOrderDraft outside any DB transaction through the AI budget meter.
// Enforces AI kill switches (global AI, org, module='crm') and auto_draft; when AI is off or paused,
// still runs deterministic active promo-code detection against the org's own active promo rows.
// Read-only, never stores or logs customer words or model answers.
import {
  AiBudgetExhaustedError,
  extractDeterministicPromoCode,
  type ChatOrderSuggestRequest,
  type InboxReader,
} from '@ludy/agent';
import {
  CURRENCY_MINOR_UNITS,
  type ChatOrderSuggested,
  type ChatOrderSuggestedPromo,
  type ChatOrderSuggestInput,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import {
  matchSuggestedBundles,
  normalizePriceItemKey,
  resolveCustomerUnitPrice,
  validatePromoRow,
  type ChatOrderSuggestPromo,
  type ChatOrderSuggestSource,
} from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ChatOrderAi {
  reader: Partial<Pick<InboxReader, 'chatOrderDraft'>> | null;
  budget: DraftBudget;
}

export function chatOrderAi(reader: ChatOrderAi['reader'], budget: DraftBudget): ChatOrderAi {
  return { reader, budget };
}

function estimateLinesSubtotal(lines: readonly { quantity: string; unitPrice: string | null }[]): DecimalValue {
  let subtotal = new Decimal(0);
  for (const line of lines) {
    if (!line.unitPrice) continue;
    try {
      const qty = money(line.quantity);
      const price = money(line.unitPrice);
      if (qty.greaterThan(0) && price.greaterThan(0)) {
        subtotal = subtotal.plus(qty.times(price));
      }
    } catch {
      // Ignore unparseable preview line; server-side create_direct validates exact amounts.
    }
  }
  return subtotal;
}

function evaluatePromoCandidate(
  promo: ChatOrderSuggestPromo,
  source: ChatOrderSuggestSource,
  estimatedSubtotal: DecimalValue,
): ChatOrderSuggestedPromo {
  const now = new Date();
  let valid = true;
  let reason: string | null = null;
  if (estimatedSubtotal.greaterThan(0)) {
    const verdict = validatePromoRow(
      {
        status: 'active',
        starts_at: promo.startsAt,
        expires_at: promo.expiresAt,
        currency: promo.currency,
        min_order_amount: promo.minOrderAmount,
        max_discount_amount: promo.maxDiscountAmount,
        max_total_uses: promo.maxTotalUses,
        max_uses_per_party: promo.maxUsesPerParty,
        redemption_count: promo.redemptionCount,
        discount_kind: promo.discountKind,
        discount_value: promo.discountValue,
      },
      {
        subtotal: estimatedSubtotal.toFixed(),
        vatAmount: '0',
        currency: source.currency,
        partyActiveUses: promo.partyActiveUses,
        now,
      },
    );
    valid = verdict.ok;
    reason = verdict.ok ? null : verdict.message;
  } else {
    if (promo.startsAt && new Date(promo.startsAt).getTime() > now.getTime()) {
      valid = false;
      reason = 'Mã ưu đãi chưa đến thời gian áp dụng';
    } else if (promo.expiresAt && new Date(promo.expiresAt).getTime() <= now.getTime()) {
      valid = false;
      reason = 'Mã ưu đãi đã hết hạn sử dụng';
    } else if (promo.currency && promo.currency !== source.currency) {
      valid = false;
      reason = `Mã ưu đãi chỉ áp dụng cho đơn tiền tệ ${promo.currency}`;
    } else if (promo.maxTotalUses !== null && promo.redemptionCount >= promo.maxTotalUses) {
      valid = false;
      reason = 'Mã ưu đãi đã hết lượt sử dụng';
    } else if (promo.maxUsesPerParty !== null && promo.partyActiveUses >= promo.maxUsesPerParty) {
      valid = false;
      reason = 'Khách hàng này đã dùng hết số lượt cho phép của mã ưu đãi';
    }
  }
  return {
    promoCodeId: promo.id,
    code: promo.code,
    name: promo.name,
    discountKind: promo.discountKind,
    discountValue: promo.discountValue,
    currency: promo.currency,
    valid,
    reason,
  };
}

function resolveSuggestedPromo(
  source: ChatOrderSuggestSource,
  lines: readonly { quantity: string; unitPrice: string | null }[],
  aiMentionedCode?: string | null,
): ChatOrderSuggestedPromo | null {
  if (!source.wordsAllowed || source.messages.length === 0 || source.activePromos.length === 0) {
    return null;
  }
  const byCode = new Map(source.activePromos.map((p) => [p.code, p]));
  const aiCode = aiMentionedCode?.trim().toUpperCase() ?? null;
  const matched =
    (aiCode ? byCode.get(aiCode) : undefined) ??
    (() => {
      const det = extractDeterministicPromoCode(
        source.messages,
        source.activePromos.map((p) => p.code),
      );
      return det ? byCode.get(det) : undefined;
    })();
  if (!matched) return null;
  return evaluatePromoCandidate(matched, source, estimateLinesSubtotal(lines));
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

function applyPriceListToChatOrderLines(
  source: ChatOrderSuggestSource,
  lines: ChatOrderSuggested['lines'],
): ChatOrderSuggested['lines'] {
  const active = source.activePriceList;
  if (!active || !active.priceList || lines.length === 0) return lines;
  const minorUnits = CURRENCY_MINOR_UNITS[source.currency.trim().toUpperCase()] ?? 0;
  const normalizeUnit = (value: string | null | undefined): string =>
    value ? value.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ') : '';
  type PresetEntry = { id: string | null; unitPrice: string; unit: string | null };
  const presetsByKey = new Map<string, PresetEntry[]>();
  const addPreset = (key: string, entry: PresetEntry) => {
    if (!key) return;
    const list = presetsByKey.get(key) ?? [];
    list.push(entry);
    presetsByKey.set(key, list);
  };
  for (const preset of source.presets) {
    const entry: PresetEntry = { id: preset.id ?? null, unitPrice: preset.unitPrice, unit: preset.unit ?? null };
    addPreset(normalizePriceItemKey(preset.description), entry);
    addPreset(normalizePriceItemKey(preset.name), entry);
  }
  const matchPresetForLine = (description: string, lineUnit: string | null | undefined): PresetEntry | null => {
    const candidates = presetsByKey.get(normalizePriceItemKey(description));
    if (!candidates || candidates.length === 0) return null;
    const wantUnit = normalizeUnit(lineUnit);
    if (wantUnit) {
      const exact = candidates.find((c) => normalizeUnit(c.unit) === wantUnit);
      if (exact) return exact;
      return candidates.find((c) => normalizeUnit(c.unit) === '') ?? null;
    }
    return candidates[0] ?? null;
  };

  return lines.map((line) => {
    const matchedPreset = matchPresetForLine(line.description, line.unit);
    const matchedPresetId = matchedPreset?.id ?? null;
    const catalogBasePrice = matchedPreset?.unitPrice ?? (line.priceFrom === 'preset' ? line.unitPrice : null);
    const isMessageManualPrice = line.priceFrom === 'message' && line.unitPrice !== null;
    const isPriorPrice = line.priceFrom === 'earlier' && line.unitPrice !== null;
    const resolved = resolveCustomerUnitPrice({
      priceList: active.priceList,
      items: active.items,
      minorUnits,
      line: {
        stockItemId: line.stockItemId ?? null,
        quotePresetId: matchedPresetId,
        description: line.description,
        unit: line.unit ?? null,
        quantity: line.quantity,
        baseUnitPrice: catalogBasePrice,
        manualUnitPrice: isMessageManualPrice || isPriorPrice ? line.unitPrice : null,
      },
    });
    if (isMessageManualPrice) {
      if (resolved.floorUnitPrice !== null || resolved.matchedMinQuantity !== null) {
        return {
          ...line,
          floorUnitPrice: resolved.floorUnitPrice,
          belowFloor: resolved.belowFloor,
          matchedMinQuantity: resolved.matchedMinQuantity,
        };
      }
      return line;
    }
    if (isPriorPrice) {
      if (
        resolved.resolvedUnitPrice !== null &&
        (resolved.appliedRule === 'item_fixed' ||
          (catalogBasePrice !== null &&
            resolved.appliedRule !== 'base_default' &&
            resolved.appliedRule !== 'none'))
      ) {
        return {
          ...line,
          unitPrice: resolved.resolvedUnitPrice,
          priceFrom: 'price_list',
          floorUnitPrice: resolved.floorUnitPrice,
          belowFloor:
            resolved.floorUnitPrice !== null &&
            money(resolved.resolvedUnitPrice).lt(money(resolved.floorUnitPrice)),
          matchedMinQuantity: resolved.matchedMinQuantity,
        };
      }
      if (resolved.floorUnitPrice !== null || resolved.matchedMinQuantity !== null) {
        return {
          ...line,
          floorUnitPrice: resolved.floorUnitPrice,
          belowFloor: resolved.belowFloor,
          matchedMinQuantity: resolved.matchedMinQuantity,
        };
      }
      return line;
    }
    if (
      resolved.resolvedUnitPrice !== null &&
      resolved.appliedRule !== 'base_default' &&
      resolved.appliedRule !== 'none'
    ) {
      return {
        ...line,
        unitPrice: resolved.resolvedUnitPrice,
        priceFrom: 'price_list',
        floorUnitPrice: resolved.floorUnitPrice,
        belowFloor:
          resolved.floorUnitPrice !== null &&
          money(resolved.resolvedUnitPrice).lt(money(resolved.floorUnitPrice)),
        matchedMinQuantity: resolved.matchedMinQuantity,
      };
    }
    if (resolved.floorUnitPrice !== null || resolved.matchedMinQuantity !== null) {
      return {
        ...line,
        floorUnitPrice: resolved.floorUnitPrice,
        belowFloor: resolved.belowFloor,
        matchedMinQuantity: resolved.matchedMinQuantity,
      };
    }
    return line;
  });
}

export async function suggestChatOrderDraft(
  ai: ChatOrderAi,
  orgId: string,
  userId: string,
  source: ChatOrderSuggestSource,
): Promise<ChatOrderSuggested> {
  const deterministicPromo = resolveSuggestedPromo(source, [], null);
  const appliedPriceList =
    source.activePriceList && source.activePriceList.info.source !== 'default'
      ? source.activePriceList.info
      : null;
  const suggestedBundles =
    source.wordsAllowed && source.activeBundles && source.activeBundles.length > 0
      ? matchSuggestedBundles(
          source.messages.map((m) => m.body),
          source.activeBundles,
        )
      : [];
  const empty = (state: ChatOrderSuggested['ai']): ChatOrderSuggested => ({
    ai: state,
    tainted: true,
    buyerName: source.contactName,
    buyerPhone: source.contactPhone,
    buyerAddress: source.contactAddress,
    citedMessageId: null,
    lines: [],
    ...(deterministicPromo ? { suggestedPromo: deterministicPromo } : {}),
    ...(appliedPriceList ? { appliedPriceList } : {}),
    ...(suggestedBundles.length > 0 ? { suggestedBundles } : {}),
  });
  const ask = ai.reader?.chatOrderDraft;
  if (!ask || source.aiStopped) return empty('off');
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
    const pricedLines = applyPriceListToChatOrderLines(source, result.lines);
    const suggestedPromo = resolveSuggestedPromo(source, pricedLines, result.mentionedPromoCode);
    return {
      ai: 'used',
      tainted: true,
      buyerName: result.buyerName,
      buyerPhone: result.buyerPhone,
      buyerAddress: result.buyerAddress,
      citedMessageId: result.citedMessageId,
      lines: pricedLines,
      ...(suggestedPromo ? { suggestedPromo } : {}),
      ...(appliedPriceList ? { appliedPriceList } : {}),
      ...(suggestedBundles.length > 0 ? { suggestedBundles } : {}),
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return empty('budget');
    console.error('[chat-order-ai] suggestion failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}
