// SPDX-License-Identifier: AGPL-3.0-only
// The sales coworker on the lines of a quote, on the API side (#2698, plan docs/plan/crm-quotes.md section 7). crm.quote.suggest_source runs in the member's own transaction and says what the model
// may see (the deal's title and amount, the customer's name, the customer's latest messages while the org's switch for AI on customers' words is on, and the lines of earlier quotes to them: no
// address, tax code, credential or bank account); the model call then runs here, outside any transaction, through the AI budget meter (the request's AI scope names the org and the member).
//
// It is read, never written: nothing here saves a quote, makes a link, sends, accepts or creates an order, and no agent runs it. The answer is proposals that a person applies or drops line by line;
// each applied line becomes a quote line only through that person's crm.quote.save. What the model wrote is checked in code first (packages/agent quote-lines.ts: a figure or link no source holds, a VAT
// rate a line cannot carry refuse the whole proposal; a quantity no source holds drops the line; a price no source holds is left empty). Totals are never here: the editor and the server compute them.
// When the org's switch is off nothing of the customer reaches the model and the answer says so (`words_off`). When the model is off, the AI budget is spent, the member's calls are too frequent, the
// call fails or its answer is refused, the answer names the state (`ai`) and gives nothing to apply, so the editor works as it does with AI off. A failure is named, never quoted: neither the customer's
// words nor the model's answer is logged.
import { AiBudgetExhaustedError, type InboxReader, type QuoteSuggestRequest } from '@ludy/agent';
import { CURRENCY_MINOR_UNITS, type DealMinutes, type QuoteSuggestInput, type QuoteSuggested } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  matchSuggestedBundles,
  normalizePriceItemKey,
  resolveCustomerUnitPrice,
  type QuoteSuggestSource,
} from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface QuoteAi {
  reader: Partial<Pick<InboxReader, 'quoteLines'>> | null;
  budget: DraftBudget;
}

export function quoteAi(reader: QuoteAi['reader'], budget: DraftBudget): QuoteAi {
  return { reader, budget };
}

/**
 * The published minutes of the deal's meetings the member reads, as lines of text for the model (#5889): the Meetings module's own query, asked as the member, so the reader rule of ADR-0047 decides and
 * the read is audited as every read of minutes is. Nothing is read while the model is off or the org's switch for AI on customers' words is off (the caller does not ask), and a deployment or org without
 * Meetings, or a read the member is refused, gives no lines and the suggestion goes on without them: the minutes are an extra, never a condition. Never stored and never logged.
 */
export async function minutesOfDeal(runtime: Runtime, orgId: string, actor: UserActor, dealId: string): Promise<string[]> {
  if (!runtime.installed('meetings')) return [];
  try {
    const minutes = await runtime.query<DealMinutes>('meetings.deal.minutes_excerpt', { dealId }, { actor, orgId });
    return minutes.lines.map((l) => l.text);
  } catch (error: unknown) {
    if (error instanceof DomainError) {
      console.error(`[quote-ai] minutes not read: ${error.code}`);
      return [];
    }
    throw error;
  }
}

/**
 * The suggestion for a deal, as the route runs it: the CRM source first, then the model. The minutes of the deal's meetings are asked for only by the suggestion itself, after the org's switch and the member's
 * budget have said yes, so a switch that is off, a busy member and a model that is off never cost a read or an audit row of minutes.
 */
export async function suggestQuoteForDeal(runtime: Runtime, ai: QuoteAi, orgId: string, actor: UserActor, input: QuoteSuggestInput): Promise<QuoteSuggested> {
  const source = await runtime.query<QuoteSuggestSource>('crm.quote.suggest_source', input, { actor, orgId });
  return suggestQuoteLines(ai, orgId, actor.userId, source, () => minutesOfDeal(runtime, orgId, actor, input.dealId));
}

function applyPriceListToQuoteLines(
  source: QuoteSuggestSource,
  lines: QuoteSuggested['lines'],
): QuoteSuggested['lines'] {
  const active = source.activePriceList;
  if (!active || !active.priceList || lines.length === 0) return lines;
  const minorUnits = CURRENCY_MINOR_UNITS[(source.currency ?? 'VND').trim().toUpperCase()] ?? 0;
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
  for (const preset of source.presets ?? []) {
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
      // Never match a preset whose unit conflicts with the line's unit (e.g. "chai" vs "thùng").
      return candidates.find((c) => normalizeUnit(c.unit) === '') ?? null;
    }
    return candidates[0] ?? null;
  };

  return lines.map((line) => {
    const matchedPreset = matchPresetForLine(line.description, line.unit);
    const matchedPresetId = matchedPreset?.id ?? null;
    // Only use an undiscounted catalog/preset price as the percentage-discount base so we never compound-discount
    // an earlier quote/order price or compute a fake floor from a customer's message price.
    const catalogBasePrice = matchedPreset?.unitPrice ?? (line.priceFrom === 'preset' ? line.unitPrice : null);
    const isMessageManualPrice = line.priceFrom === 'message' && line.unitPrice !== null;
    const isPriorOrDealPrice = (line.priceFrom === 'earlier' || line.priceFrom === 'deal') && line.unitPrice !== null;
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
        manualUnitPrice: isMessageManualPrice || isPriorOrDealPrice ? line.unitPrice : null,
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
    if (isPriorOrDealPrice) {
      // Only override an earlier/deal price when a fixed price-list rule applies, or when an undiscounted preset base exists.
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

export async function suggestQuoteLines(ai: QuoteAi, orgId: string, userId: string, source: QuoteSuggestSource, readMinutes?: () => Promise<readonly string[]>): Promise<QuoteSuggested> {
  const appliedPriceList =
    source.activePriceList && source.activePriceList.info.source !== 'default'
      ? source.activePriceList.info
      : null;
  const baseSuggestedBundles =
    source.wordsAllowed && source.activeBundles && source.activeBundles.length > 0
      ? matchSuggestedBundles(source.messages, source.activeBundles)
      : [];
  const answer = (
    state: QuoteSuggested['ai'],
    lines: QuoteSuggested['lines'] = [],
    suggestedBundles = baseSuggestedBundles,
  ): QuoteSuggested => ({
    ai: state,
    lines,
    ...(appliedPriceList ? { appliedPriceList } : {}),
    ...(suggestedBundles.length > 0 ? { suggestedBundles } : {}),
  });
  const ask = ai.reader?.quoteLines;
  if (!ask) return answer('off');
  // The org's switch comes first: with it off no word of a customer is read, so none reaches the model.
  if (!source.wordsAllowed) return answer('words_off');
  // With no words of the customer and no way to read minutes there is nothing to read, and no ticket is taken.
  if (source.messages.length === 0 && readMinutes === undefined) return answer('no_text');
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  // Whether the model was asked: a read of minutes that fails before that made no model call, so its ticket is given back.
  let asked = false;
  try {
    // The minutes are read only now: a busy coworker, an org with its switch off and a deployment without a model never read or audit them (#5889).
    const minutes = readMinutes === undefined ? [] : await readMinutes();
    if (source.messages.length === 0 && minutes.length === 0) {
      // Nothing was said anywhere: no model call, so the ticket is given back.
      ticket.refund?.();
      return answer('no_text');
    }
    const suggestedBundlesWithMinutes =
      source.activeBundles && source.activeBundles.length > 0
        ? matchSuggestedBundles([...source.messages, ...minutes], source.activeBundles)
        : baseSuggestedBundles;
    const request: QuoteSuggestRequest = {
      dealTitle: source.dealTitle,
      dealAmount: source.dealAmount,
      partyName: source.partyName,
      messages: source.messages,
      earlier: source.earlier,
      ...(source.currency ? { currency: source.currency } : {}),
      ...(source.localizationPack ? { localizationPack: source.localizationPack } : {}),
      ...(source.presets && source.presets.length > 0 ? { presets: source.presets } : {}),
      ...(source.stockItems && source.stockItems.length > 0 ? { stockItems: source.stockItems } : {}),
      ...(source.stockCatalogTruncated ? { stockCatalogTruncated: true } : {}),
      ...(minutes.length > 0 ? { minutes } : {}),
    };
    asked = true;
    const result = await ask(request);
    if (result.kind === 'none') {
      console.error(`[quote-ai] suggestion refused: ${result.code}`);
      return answer('refused', [], suggestedBundlesWithMinutes);
    }
    return answer('used', applyPriceListToQuoteLines(source, result.lines), suggestedBundlesWithMinutes);
  } catch (error: unknown) {
    if (!asked) ticket.refund?.();
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[quote-ai] suggestion failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}
