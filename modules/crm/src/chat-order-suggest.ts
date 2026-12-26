// SPDX-License-Identifier: AGPL-3.0-only
// Bounded read-only source for Dy's Chat Commerce order draft suggestion (Wave D1, #12121):
// Reads the conversation's bounded recent inbound customer messages (under RLS and conversation_setting.auto_draft),
// linked contact summary (if any), earlier sold/quoted lines in the same currency, active CRM quote presets, and
// active Finance stock catalog items via ctx.query (selling-side fields only; zero cost/margin/supplier data).
// Nothing is written here, no agent calls it directly, and the model runs outside any DB transaction in apps/kernel.
import { sql } from 'kysely';
import {
  QUOTE_DEFAULT_VAT,
  vietnamToday,
  zChatOrderSuggestInput,
  type LocalizationPack,
  type StockItem,
  type SuggestedBundle,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import {
  loadActiveSuggestedBundlesInTrx,
  resolvePartyPriceListInTrx,
  type LoadedPartyPriceList,
} from './price-lists.ts';
import { isFinanceActive, resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';
import type { QuoteSuggestStockItem } from './quote-suggest.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const CHAT_ORDER_SUGGEST_MESSAGES_MAX = 8;
export const CHAT_ORDER_SUGGEST_EARLIER_MAX = 30;
export const CHAT_ORDER_SUGGEST_PRESETS_MAX = 30;
export const CHAT_ORDER_SUGGEST_STOCK_MAX = 60;
export const CHAT_ORDER_SUGGEST_PROMOS_MAX = 50;

export interface ChatOrderSuggestPromo {
  id: string;
  code: string;
  name: string;
  discountKind: 'percent' | 'fixed';
  discountValue: string;
  currency: string | null;
  minOrderAmount: string | null;
  maxDiscountAmount: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  maxTotalUses: number | null;
  maxUsesPerParty: number | null;
  redemptionCount: number;
  partyActiveUses: number;
}

export interface ChatOrderSuggestMessage {
  id: string;
  body: string;
}

export interface ChatOrderSuggestSource {
  conversationId: string;
  partyId: string | null;
  sourceChannel: string | null;
  currency: string;
  localizationPack: LocalizationPack;
  defaultVat: string;
  contactName: string | null;
  contactPhone: string | null;
  contactAddress: string | null;
  wordsAllowed: boolean;
  aiStopped: boolean;
  messages: ChatOrderSuggestMessage[];
  earlier: Array<{ description: string; unit: string | null; unitPrice: string; vatRate: string; stockItemId?: string }>;
  presets: Array<{ id?: string; name: string; description: string; unit: string | null; unitPrice: string; vatRate: string }>;
  stockItems: QuoteSuggestStockItem[];
  stockCatalogTruncated: boolean;
  activePromos: ChatOrderSuggestPromo[];
  activePriceList?: LoadedPartyPriceList;
  activeBundles?: SuggestedBundle[];
}

export const chatOrderSuggestSource = defineQuery({
  name: 'crm.sales_order.chat_suggest_source',
  input: zChatOrderSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<ChatOrderSuggestSource> => {
    const convRows = await sql<{
      id: string;
      party_id: string | null;
      identity_id: string | null;
      sender_unverified: boolean;
      provider: string | null;
      display_name: string | null;
      party_name: string | null;
      party_phone: string | null;
      party_address: string | null;
    }>`
      SELECT c.id,
             c.party_id,
             c.identity_id,
             c.sender_unverified,
             cc.provider,
             ci.display_name,
             p.name AS party_name,
             p.phone AS party_phone,
             p.address AS party_address
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = c.org_id AND ci.id = c.identity_id
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid AND c.id = ${input.conversationId}::uuid
      LIMIT 1`.execute(ctx.trx);
    const conv = convRows.rows[0];
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const [tenant, quoteSetting, convSetting, aiGateRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['base_currency', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.quote_setting')
        .select(['default_vat'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      sql<{ auto_draft: boolean }>`
        SELECT auto_draft FROM ludy_kernel.conversation_setting WHERE org_id = ${ctx.orgId}::uuid LIMIT 1`.execute(ctx.trx),
      sql<{ ai_stopped: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
        ) AS ai_stopped`.execute(ctx.trx),
    ]);

    const orgBaseCurrency = (tenant?.base_currency ?? 'VND').trim().toUpperCase();
    const localizationPack: LocalizationPack = tenant?.localization_pack === 'global' ? 'global' : 'vn';
    const currency = (input.currency ?? orgBaseCurrency).trim().toUpperCase();
    const defaultVat = quoteSetting?.default_vat ?? (localizationPack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
    const wordsAllowed = convSetting.rows[0]?.auto_draft ?? true;
    const aiStopped = aiGateRes.rows[0]?.ai_stopped === true;

    const messages: ChatOrderSuggestMessage[] = [];
    if (wordsAllowed && conv.identity_id !== null && !conv.sender_unverified) {
      const written = await sql<{ id: string; body: string }>`
        SELECT m.id, pg_catalog.left(m.body, 600) AS body
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ${conv.id}::uuid
          AND m.direction = 'in'
          AND m.platform_removed_at IS NULL
          AND m.author_identity_id = ${conv.identity_id}::uuid
          AND (m.kind <> 'email' OR m.sender_verified IS TRUE)
          AND m.body <> ''
        ORDER BY m.id DESC
        LIMIT ${CHAT_ORDER_SUGGEST_MESSAGES_MAX}`.execute(ctx.trx);
      messages.push(...written.rows.reverse());
    }

    const earlier: ChatOrderSuggestSource['earlier'] = [];
    if (conv.party_id) {
      const earlierRows = await sql<{
        description: string;
        unit: string | null;
        unit_price: string;
        vat_rate: string;
        stock_item_id: string | null;
      }>`
        SELECT h.description, h.unit, h.unit_price, h.vat_rate, h.stock_item_id FROM (
          SELECT DISTINCT ON (pg_catalog.lower(src.description))
                 src.description,
                 src.unit,
                 src.unit_price::text AS unit_price,
                 src.vat_rate,
                 src.stock_item_id::text AS stock_item_id,
                 src.created_at
          FROM (
            SELECT l.description, l.unit, l.unit_price, COALESCE(l.vat_rate, ${defaultVat}) AS vat_rate, l.stock_item_id, o.created_at, l.line_no
            FROM ludy_crm.sales_order_line l
            JOIN ludy_crm.sales_order o ON o.org_id = l.org_id AND o.id = l.order_id
            WHERE o.org_id = ${ctx.orgId}::uuid AND o.party_id = ${conv.party_id}::uuid AND o.currency = ${currency} AND o.status = 'confirmed' AND l.kind = 'item' AND l.unit_price IS NOT NULL
            UNION ALL
            SELECT l.description, l.unit, l.unit_price, COALESCE(l.vat_rate, ${defaultVat}) AS vat_rate, l.stock_item_id, q.created_at, l.line_no
            FROM ludy_crm.quote_line l
            JOIN ludy_crm.quote q ON q.org_id = l.org_id AND q.id = l.quote_id
            WHERE q.org_id = ${ctx.orgId}::uuid AND q.party_id = ${conv.party_id}::uuid AND q.currency = ${currency} AND l.kind = 'item' AND l.unit_price IS NOT NULL
          ) src
          ORDER BY pg_catalog.lower(src.description), src.created_at DESC, src.line_no
        ) h
        ORDER BY h.created_at DESC, h.description
        LIMIT ${CHAT_ORDER_SUGGEST_EARLIER_MAX}`.execute(ctx.trx);
      for (const r of earlierRows.rows) {
        earlier.push({
          description: r.description,
          unit: r.unit,
          unitPrice: money(r.unit_price).toFixed(),
          vatRate: r.vat_rate,
          ...(r.stock_item_id ? { stockItemId: r.stock_item_id } : {}),
        });
      }
    }

    const presetRows =
      currency === orgBaseCurrency
        ? await sql<{ id: string; name: string; description: string; unit: string | null; unit_price: string; vat_rate: string }>`
            SELECT p.id, p.name, p.description, p.unit, p.unit_price::text AS unit_price, p.vat_rate
            FROM ludy_crm.quote_preset p
            WHERE p.org_id = ${ctx.orgId}::uuid AND p.active
            ORDER BY pg_catalog.lower(p.name) ASC, p.created_at DESC, p.id ASC
            LIMIT ${CHAT_ORDER_SUGGEST_PRESETS_MAX}`.execute(ctx.trx)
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
      conv.party_id
        ? resolvePartyPriceListInTrx(ctx, conv.party_id, currency).catch((err: unknown) => {
            if (err instanceof DomainError && err.code === 'PARTY_NOT_FOUND') return null;
            throw err;
          })
        : Promise.resolve(null),
      loadActiveSuggestedBundlesInTrx(ctx, currency),
    ]);

    const stockItems: QuoteSuggestStockItem[] = [];
    let stockCatalogTruncated = false;
    if (await isFinanceActive(ctx)) {
      const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
      const lookup = await ctx.query<StockItem[]>('finance.stock_item.list', {
        includeInactive: false,
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: CHAT_ORDER_SUGGEST_STOCK_MAX + 1,
      });
      if (lookup.status === 'ok') {
        stockCatalogTruncated = lookup.value.length > CHAT_ORDER_SUGGEST_STOCK_MAX;
        const boundedItems = stockCatalogTruncated ? lookup.value.slice(0, CHAT_ORDER_SUGGEST_STOCK_MAX) : lookup.value;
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

    const promoRows = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .select([
        'id',
        'code',
        'name',
        'discount_kind',
        'discount_value',
        'currency',
        'min_order_amount',
        'max_discount_amount',
        'starts_at',
        'expires_at',
        'max_total_uses',
        'max_uses_per_party',
        'redemption_count',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'active')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(CHAT_ORDER_SUGGEST_PROMOS_MAX)
      .execute();

    const todayVn = vietnamToday(new Date());
    const expiredByPromo = new Map<string, number>();
    const partyUsesByPromo = new Map<string, number>();
    if (promoRows.length > 0) {
      const promoIds = promoRows.map((p) => p.id);
      const expiredRows = await sql<{ promo_code_id: string; n: string }>`
        SELECT r.promo_code_id, pg_catalog.count(*)::text AS n
        FROM ludy_crm.promo_redemption r
        JOIN ludy_crm.quote q
          ON q.org_id = r.org_id AND q.id = r.quote_id
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.target_kind = 'quote'
          AND r.status = 'applied'
          AND r.promo_code_id = ANY(${promoIds}::uuid[])
          AND q.status = 'sent'
          AND q.valid_until < ${todayVn}::date
        GROUP BY r.promo_code_id
      `.execute(ctx.trx);
      for (const r of expiredRows.rows) {
        expiredByPromo.set(r.promo_code_id, Number(r.n));
      }
      if (conv.party_id) {
        const usageRows = await sql<{ promo_code_id: string; n: string }>`
          SELECT r.promo_code_id, pg_catalog.count(*)::text AS n
          FROM ludy_crm.promo_redemption r
          LEFT JOIN ludy_crm.quote q
            ON q.org_id = r.org_id AND q.id = r.quote_id
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.party_id = ${conv.party_id}::uuid
            AND r.status = 'applied'
            AND r.promo_code_id = ANY(${promoIds}::uuid[])
            AND NOT (r.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < ${todayVn}::date)
          GROUP BY r.promo_code_id
        `.execute(ctx.trx);
        for (const r of usageRows.rows) {
          partyUsesByPromo.set(r.promo_code_id, Number(r.n));
        }
      }
    }

    const activePromos: ChatOrderSuggestPromo[] = promoRows.map((p) => ({
      id: p.id,
      code: p.code,
      name: p.name,
      discountKind: p.discount_kind,
      discountValue: money(p.discount_value).toFixed(),
      currency: p.currency,
      minOrderAmount: p.min_order_amount === null ? null : money(p.min_order_amount).toFixed(),
      maxDiscountAmount: p.max_discount_amount === null ? null : money(p.max_discount_amount).toFixed(),
      startsAt: p.starts_at === null ? null : new Date(p.starts_at).toISOString(),
      expiresAt: p.expires_at === null ? null : new Date(p.expires_at).toISOString(),
      maxTotalUses: p.max_total_uses,
      maxUsesPerParty: p.max_uses_per_party,
      redemptionCount: Math.max(0, p.redemption_count - (expiredByPromo.get(p.id) ?? 0)),
      partyActiveUses: partyUsesByPromo.get(p.id) ?? 0,
    }));

    return {
      conversationId: conv.id,
      partyId: conv.party_id,
      sourceChannel: conv.provider,
      currency,
      localizationPack,
      defaultVat,
      contactName: conv.party_name ?? conv.display_name ?? null,
      contactPhone: conv.party_phone ?? null,
      contactAddress: conv.party_address ?? null,
      wordsAllowed,
      aiStopped,
      messages,
      earlier,
      presets,
      stockItems,
      stockCatalogTruncated,
      activePromos,
      ...(activePriceList && activePriceList.info.source !== 'default' ? { activePriceList } : {}),
      ...(activeBundles.length > 0 ? { activeBundles } : {}),
    };
  },
});
