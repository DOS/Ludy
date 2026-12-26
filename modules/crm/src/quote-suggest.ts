// SPDX-License-Identifier: AGPL-3.0-only
// What the sales coworker may see when it proposes the lines of a quote (#2698, plan docs/plan/crm-quotes.md section 7):
// - crm.quote.suggest_source (owners, admins, members; read only): the deal's title and amount, its customer's name, the newest inbound messages of the conversations linked to the customer
//   (as far as the member may read them: row-level security applies, so a private message is read by owners, admins and holders of the direct-message permission) and the lines of earlier
//   quotes to the customer, the latest of each description. The messages are read only while the org's switch for AI on customers' words (conversation_setting.auto_draft) is on: with it off
//   none is read, and nothing of the customer reaches the model. No address, tax code, credential or bank account is read. The model is asked outside any transaction, by the API.
// Nothing is written here, no agent runs it (it is not in the agent's allowlist), and it leaves no audit row: a read of the member's own records.
import { sql } from 'kysely';
import { zQuoteSuggestInput, type LocalizationPack, type StockItem, type SuggestedBundle } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import {
  loadActiveSuggestedBundlesInTrx,
  resolvePartyPriceListInTrx,
  type LoadedPartyPriceList,
} from './price-lists.ts';
import { isFinanceActive, resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// The most messages read and the most earlier lines offered (packages/agent QUOTE_SUGGEST_MESSAGES_MAX and QUOTE_SUGGEST_EARLIER_MAX say the same).
export const SUGGEST_MESSAGES_MAX = 8;
export const SUGGEST_EARLIER_MAX = 30;
export const SUGGEST_PRESETS_MAX = 30;
export const SUGGEST_STOCK_ITEMS_MAX = 60;

export interface QuoteSuggestStockItem {
  id: string;
  sku: string;
  name: string;
  unit: string | null;
  // Current provisional on-hand quantity from Finance (decimal string); never includes cost, margin, or supplier fields.
  onHand: string;
}

export interface QuoteSuggestSource {
  dealTitle: string;
  // The deal's amount as a decimal string; null when it is zero (a deal with no amount yet).
  dealAmount: string | null;
  currency?: string;
  localizationPack?: LocalizationPack;
  partyName: string;
  // Whether the org lets customers' words reach a model (the default is yes, as for reply drafts).
  wordsAllowed: boolean;
  // The customer's newest inbound messages, oldest first; empty while the switch is off.
  messages: string[];
  earlier: Array<{ description: string; unit: string | null; unitPrice: string; vatRate: string; stockItemId?: string }>;
  presets?: Array<{ id?: string; name: string; description: string; unit: string | null; unitPrice: string; vatRate: string }>;
  stockItems?: QuoteSuggestStockItem[];
  stockCatalogTruncated?: boolean;
  activePriceList?: LoadedPartyPriceList;
  activeBundles?: SuggestedBundle[];
}

export const quoteSuggestSource = defineQuery({
  name: 'crm.quote.suggest_source',
  input: zQuoteSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<QuoteSuggestSource> => {
    const deal = await sql<{ title: string; amount: string; currency: string; party_id: string; party_name: string }>`
      SELECT d.title, d.amount::text AS amount, d.currency, d.party_id, p.name AS party_name
      FROM ludy_crm.deal d
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
      WHERE d.org_id = ${ctx.orgId}::uuid AND d.id = ${input.dealId}::uuid`.execute(ctx.trx);
    const row = deal.rows[0];
    if (!row) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
    if (input.quoteId) {
      const ownedQuote = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.quoteId)
        .where('deal_id', '=', input.dealId)
        .executeTakeFirst();
      if (!ownedQuote) throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá này');
    }
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['base_currency', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgBaseCurrency = (tenant?.base_currency ?? 'VND').trim().toUpperCase();
    const localizationPack: LocalizationPack = tenant?.localization_pack === 'global' ? 'global' : 'vn';
    const storedDealCurrency = row.currency?.trim().toUpperCase() || orgBaseCurrency;
    const currency = (input.currency ?? storedDealCurrency).trim().toUpperCase();
    const setting = await sql<{ auto_draft: boolean }>`SELECT auto_draft FROM ludy_kernel.conversation_setting WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
    const wordsAllowed = setting.rows[0]?.auto_draft ?? true;
    const messages: string[] = [];
    if (wordsAllowed) {
      const written = await sql<{ body: string }>`
        SELECT pg_catalog.left(m.body, 600) AS body
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
        WHERE c.org_id = ${ctx.orgId}::uuid AND c.party_id = ${row.party_id}::uuid AND m.direction = 'in' AND m.platform_removed_at IS NULL AND m.body <> ''
        ORDER BY m.id DESC LIMIT ${SUGGEST_MESSAGES_MAX}`.execute(ctx.trx);
      messages.push(...written.rows.map((r) => r.body).reverse());
    }
    const earlier = await sql<{ description: string; unit: string | null; unit_price: string; vat_rate: string; stock_item_id: string | null }>`
      SELECT h.description, h.unit, h.unit_price, h.vat_rate, h.stock_item_id FROM (
        SELECT DISTINCT ON (pg_catalog.lower(l.description)) l.description, l.unit, l.unit_price::text AS unit_price, l.vat_rate, l.stock_item_id::text AS stock_item_id, q.created_at
        FROM ludy_crm.quote_line l
        JOIN ludy_crm.quote q ON q.org_id = l.org_id AND q.id = l.quote_id
        WHERE q.org_id = ${ctx.orgId}::uuid AND q.party_id = ${row.party_id}::uuid AND q.currency = ${currency} AND l.kind = 'item'
        ORDER BY pg_catalog.lower(l.description), q.created_at DESC, l.line_no
      ) h
      ORDER BY h.created_at DESC, h.description
      LIMIT ${SUGGEST_EARLIER_MAX}`.execute(ctx.trx);
    // Quote presets do not carry their own currency column yet; only offer them when the deal matches the org's base currency.
    const presetRows =
      currency === orgBaseCurrency
        ? await sql<{ id: string; name: string; description: string; unit: string | null; unit_price: string; vat_rate: string }>`
            SELECT p.id, p.name, p.description, p.unit, p.unit_price::text AS unit_price, p.vat_rate
            FROM ludy_crm.quote_preset p
            WHERE p.org_id = ${ctx.orgId}::uuid AND p.active
            ORDER BY pg_catalog.lower(p.name) ASC, p.created_at DESC, p.id ASC
            LIMIT ${SUGGEST_PRESETS_MAX}`.execute(ctx.trx)
        : { rows: [] };
    const presets = presetRows.rows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      unit: r.unit,
      unitPrice: money(r.unit_price).toFixed(),
      vatRate: r.vat_rate,
    }));
    const [activePriceList, activeBundles] = await Promise.all([
      resolvePartyPriceListInTrx(ctx, row.party_id, currency).catch((err: unknown) => {
        if (err instanceof DomainError && err.code === 'PARTY_NOT_FOUND') return null;
        throw err;
      }),
      loadActiveSuggestedBundlesInTrx(ctx, currency),
    ]);
    // Bounded active Finance stock catalog via ctx.query (zero cross-module SQL, selling-side fields only; #11934).
    const stockItems: QuoteSuggestStockItem[] = [];
    let stockCatalogTruncated = false;
    if (await isFinanceActive(ctx)) {
      const legalEntityId = await resolveQuoteIssuerEntityId(ctx, input.quoteId);
      const lookup = await ctx.query<StockItem[]>('finance.stock_item.list', {
        includeInactive: false,
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: SUGGEST_STOCK_ITEMS_MAX + 1,
      });
      if (lookup.status === 'ok') {
        stockCatalogTruncated = lookup.value.length > SUGGEST_STOCK_ITEMS_MAX;
        const boundedItems = stockCatalogTruncated ? lookup.value.slice(0, SUGGEST_STOCK_ITEMS_MAX) : lookup.value;
        for (const item of boundedItems) {
          const unit = item.unit.trim();
          stockItems.push({
            id: item.id,
            sku: item.code,
            name: item.name,
            unit: unit === '' ? null : unit,
            onHand: money(item.onHand).toFixed(),
          });
        }
      }
    }
    const amount = money(row.amount);
    // Never pass a deal's amount as a price source when the quote currency differs from the deal's actual stored currency.
    const dealAmount = currency === storedDealCurrency && amount.greaterThan(0) ? amount.toFixed() : null;
    return {
      dealTitle: row.title,
      dealAmount,
      currency,
      localizationPack,
      partyName: row.party_name,
      wordsAllowed,
      messages,
      earlier: earlier.rows.map((r) => ({
        description: r.description,
        unit: r.unit,
        unitPrice: money(r.unit_price).toFixed(),
        vatRate: r.vat_rate,
        ...(r.stock_item_id ? { stockItemId: r.stock_item_id } : {}),
      })),
      ...(presets.length > 0 ? { presets } : {}),
      ...(stockItems.length > 0 ? { stockItems } : {}),
      ...(stockCatalogTruncated ? { stockCatalogTruncated: true } : {}),
      ...(activePriceList && activePriceList.info.source !== 'default' ? { activePriceList } : {}),
      ...(activeBundles.length > 0 ? { activeBundles } : {}),
    };
  },
});
