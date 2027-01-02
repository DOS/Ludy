// SPDX-License-Identifier: AGPL-3.0-only
// Restock waitlist management, zero-PII MCP & wake reads, and human-approved back-in-stock notices (#12849, Wave I5).
// Contact details live strictly on canonical `ludy_kernel.party` (zero PII columns on `ludy_crm.restock_waitlist`).
// Catalog item metadata is enriched via `ctx.query('social.landing_page.catalog_items_summary', ...)` (zero cross-module SQL).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  RESTOCK_WAITLIST_MAIL_SOURCE,
  SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT,
  vietnamDate,
  zId,
  zMcpRestockWaitlistInput,
  zRestockWaitlistCancelInput,
  zRestockWaitlistCancelResult,
  zRestockWaitlistListInput,
  zRestockWaitlistListResult,
  zRestockWaitlistMcpResult,
  zRestockWaitlistSendNoticeInput,
  zRestockWaitlistSendNoticeResult,
  zRestockWaitlistWakeResult,
  type LocalizationPack,
  type RestockWaitlistCancelResult,
  type RestockWaitlistListResult,
  type RestockWaitlistMcpResult,
  type RestockWaitlistSendNoticeResult,
  type RestockWaitlistStatus,
  type RestockWaitlistWakeResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage, isEmailUnsubscribed, isSuppressed, mailAddressHash } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const RESTOCK_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESTOCK_WAKE_GRANTS_MAX = 25;
const WAKE_ITEMS_MAX = 50;
const WAKE_IDS_PER_ITEM_MAX = 25;

export const RESTOCK_WAITLIST_MAIL_TEMPLATE = 'crm.restock_waitlist.notice';

interface CatalogItemMeta {
  id: string;
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  pageStatus: string;
  catalogEnabled: boolean;
  displayTitle: string;
  unitPrice: string;
  flashPriceAmount: string | null;
  flashStartsAt: string | null;
  flashEndsAt: string | null;
  flashActive: boolean;
  effectivePrice: string;
  currency: string;
  quantityCap: number | null;
  quantitySold: number;
  remainingQuantity: number | null;
  outOfStock: boolean;
  soldOut: boolean;
  active: boolean;
}

const isModuleOffError = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED');

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function formatMoneyLabel(amount: string, currency: string): string {
  const cleaned = amount.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(cleaned);
  if (!match) return `${cleaned} ${currency}`;
  const intRaw = match[1]!.replace(/^0+(?=\d)/, '') || '0';
  const fracRaw = (match[2] ?? '').replace(/0+$/, '');
  if (currency === 'VND') {
    const grouped = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${grouped} ₫`;
  }
  const grouped = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return fracRaw ? `${grouped}.${fracRaw.slice(0, 2)} ${currency}` : `${grouped} ${currency}`;
}

export function formatDefaultRestockWaitlistEmail(params: {
  orgName: string;
  itemTitle: string;
  effectivePrice: string | null;
  currency: string | null;
  pageSlug: string | null;
  locale: 'vi' | 'en';
}): { subject: string; bodyText: string } {
  const priceLabel =
    params.effectivePrice && params.currency ? formatMoneyLabel(params.effectivePrice, params.currency) : null;
  if (params.locale === 'en') {
    const subject = `${params.itemTitle} is back in stock - ${params.orgName}`;
    const lines = [
      `Hello,`,
      ``,
      `Good news from ${params.orgName}: ${params.itemTitle} is back in stock.`,
      ...(priceLabel ? [`Current price: ${priceLabel}.`] : []),
      ...(params.pageSlug ? [`Use the link below to view the item and place your order.`] : []),
      ``,
      `Thank you for your interest!`,
    ];
    return { subject: subject.slice(0, 160), bodyText: lines.join('\n').slice(0, 1200) };
  }
  const subject = `Hàng đã về: ${params.itemTitle} - ${params.orgName}`;
  const lines = [
    `Chào bạn,`,
    ``,
    `${params.orgName} xin thông báo sản phẩm "${params.itemTitle}" bạn quan tâm đã có hàng trở lại.`,
    ...(priceLabel ? [`Giá hiện tại: ${priceLabel}.`] : []),
    ...(params.pageSlug ? [`Bạn có thể bấm vào liên kết bên dưới để xem sản phẩm và đặt hàng trực tiếp.`] : []),
    ``,
    `Cảm ơn bạn đã quan tâm và hẹn sớm phục vụ bạn!`,
  ];
  return { subject: subject.slice(0, 160), bodyText: lines.join('\n').slice(0, 1200) };
}

async function fetchCatalogMetaMap(
  ctx: Pick<QueryContext, 'query' | 'installed'>,
  catalogItemIds: readonly string[],
): Promise<Map<string, CatalogItemMeta>> {
  const uniqueIds = [...new Set(catalogItemIds)];
  const map = new Map<string, CatalogItemMeta>();
  if (uniqueIds.length === 0 || !ctx.installed('social')) return map;
  try {
    const res = await ctx.query<{ items: CatalogItemMeta[] }>('social.landing_page.catalog_items_summary', {
      catalogItemIds: uniqueIds,
    });
    if (res.status === 'ok') {
      for (const item of res.value.items) {
        map.set(item.id, item);
      }
    }
  } catch (error) {
    if (!isModuleOffError(error)) throw error;
  }
  return map;
}

async function resolveCanonicalPartyForWrite(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  partyId: string,
): Promise<{ canonicalId: string; name: string; email: string | null; phone: string | null; erased: boolean }> {
  const { rows } = await sql<{
    canonical_id: string;
    name: string;
    email: string | null;
    phone: string | null;
    erased_at: Date | string | null;
  }>`
    SELECT
      pk.id AS canonical_id,
      pk.name,
      pk.email,
      pk.phone,
      pk.erased_at
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party pk
      ON pk.org_id = p.org_id
     AND pk.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${partyId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy hồ sơ khách hàng');
  }
  return {
    canonicalId: row.canonical_id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    erased: row.erased_at !== null,
  };
}

export const restockWaitlistList = defineQuery({
  name: 'crm.restock_waitlist.list',
  input: zRestockWaitlistListInput,
  access: ALL,
  handler: async (ctx, input): Promise<RestockWaitlistListResult> => {
    const pageClause = input.pageId ? sql`AND rw.page_id = ${input.pageId}::uuid` : sql``;
    const itemClause = input.catalogItemId ? sql`AND rw.catalog_item_id = ${input.catalogItemId}::uuid` : sql``;
    const statusClause = input.status ? sql`AND rw.status = ${input.status}` : sql`AND rw.status <> 'erased'`;

    const [rowsRes, waitingCountRes] = await Promise.all([
      sql<{
        id: string;
        page_id: string;
        catalog_item_id: string;
        party_id: string;
        party_name: string;
        party_email: string | null;
        party_phone: string | null;
        party_erased_at: Date | string | null;
        status: string;
        consent_version: string;
        consented_at: Date | string;
        notified_at: Date | string | null;
        notified_by: string | null;
        created_at: Date | string;
        updated_at: Date | string;
      }>`
        SELECT
          rw.id,
          rw.page_id,
          rw.catalog_item_id,
          COALESCE(pk.id, rw.party_id) AS party_id,
          COALESCE(pk.name, p.name, '') AS party_name,
          COALESCE(pk.email, p.email) AS party_email,
          COALESCE(pk.phone, p.phone) AS party_phone,
          COALESCE(pk.erased_at, p.erased_at) AS party_erased_at,
          rw.status,
          rw.consent_version,
          rw.consented_at,
          rw.notified_at,
          rw.notified_by,
          rw.created_at,
          rw.updated_at
        FROM ludy_crm.restock_waitlist rw
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = rw.org_id
         AND p.id = rw.party_id
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = rw.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
        WHERE rw.org_id = ${ctx.orgId}::uuid
          ${pageClause}
          ${itemClause}
          ${statusClause}
        ORDER BY
          CASE WHEN rw.status = 'waiting' THEN 0 ELSE 1 END,
          rw.created_at ASC,
          rw.id ASC
        LIMIT ${input.limit + 1}
        OFFSET ${input.offset}
      `.execute(ctx.trx),
      sql<{ total: string }>`
        SELECT pg_catalog.count(*)::text AS total
        FROM ludy_crm.restock_waitlist rw
        WHERE rw.org_id = ${ctx.orgId}::uuid
          ${pageClause}
          ${itemClause}
          AND rw.status = 'waiting'
      `.execute(ctx.trx),
    ]);

    const hasMore = rowsRes.rows.length > input.limit;
    const pageRows = hasMore ? rowsRes.rows.slice(0, input.limit) : rowsRes.rows;

    const metaMap = await fetchCatalogMetaMap(
      ctx,
      pageRows.map((r) => r.catalog_item_id),
    );

    const items = pageRows.map((r) => {
      const meta = metaMap.get(r.catalog_item_id);
      const erased = r.party_erased_at !== null;
      return {
        id: r.id,
        pageId: r.page_id,
        catalogItemId: r.catalog_item_id,
        partyId: r.party_id,
        partyName: erased ? '' : r.party_name,
        partyEmail: erased ? null : r.party_email,
        partyPhone: erased ? null : r.party_phone,
        partyErased: erased,
        status: r.status as RestockWaitlistStatus,
        consentVersion: r.consent_version,
        consentedAt: iso(r.consented_at),
        notifiedAt: r.notified_at ? iso(r.notified_at) : null,
        notifiedBy: r.notified_by,
        createdAt: iso(r.created_at),
        updatedAt: iso(r.updated_at),
        itemTitle: meta?.displayTitle ?? null,
        pageSlug: meta?.pageSlug ?? null,
        pageTitle: meta?.pageTitle ?? null,
        effectivePrice: meta?.effectivePrice ?? null,
        unitPrice: meta?.unitPrice ?? null,
        currency: meta?.currency ?? null,
        soldOut: meta?.soldOut ?? null,
      };
    });

    return zRestockWaitlistListResult.parse({
      items,
      waitingCount: Number.parseInt(waitingCountRes.rows[0]?.total ?? '0', 10),
      hasMore,
    });
  },
});

// Sends a human-approved back-in-stock email notice to a waiting contact (#12849, Wave I5).
// Works 100% deterministically with AI off; validates canonical non-erased contact email, suppression list,
// and in-stock item status before queueing transactional mail via @ludy/kernel.
export const restockWaitlistSendNotice = defineCommand({
  name: 'crm.restock_waitlist.send_notice',
  input: zRestockWaitlistSendNoticeInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.restock_waitlist', id: input.waitlistId }),
  handler: async (ctx, input): Promise<RestockWaitlistSendNoticeResult> => {
    const userId = requireUserActor(ctx.actor);

    // Peek party_id without lock first to preserve party -> restock_waitlist lock order matching PDPL erasure.
    const peek = await ctx.trx
      .selectFrom('ludy_crm.restock_waitlist')
      .select(['party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.waitlistId)
      .executeTakeFirst();
    if (!peek || peek.status === 'erased') {
      throw new DomainError('RESTOCK_WAITLIST_NOT_FOUND', 404, 'Không tìm thấy đăng ký chờ báo có hàng');
    }
    await sql`
      SELECT id FROM ludy_kernel.party
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${peek.party_id}::uuid
      FOR SHARE
    `.execute(ctx.trx);

    const row = await ctx.trx
      .selectFrom('ludy_crm.restock_waitlist')
      .select(['id', 'page_id', 'catalog_item_id', 'party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.waitlistId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status === 'erased') {
      throw new DomainError('RESTOCK_WAITLIST_NOT_FOUND', 404, 'Không tìm thấy đăng ký chờ báo có hàng');
    }
    if (row.status !== 'waiting') {
      throw new DomainError(
        'RESTOCK_WAITLIST_NOT_WAITING',
        409,
        'Đăng ký này đã được thông báo hoặc đã hủy trước đó',
      );
    }

    const party = await resolveCanonicalPartyForWrite(ctx, row.party_id);
    if (party.erased) {
      throw new DomainError(
        'RESTOCK_WAITLIST_PARTY_ERASED',
        409,
        'Khách hàng này đã yêu cầu xóa dữ liệu cá nhân nên không thể gửi thông báo',
      );
    }
    const email = party.email?.trim() ?? '';
    if (!email || !email.includes('@')) {
      throw new DomainError(
        'RESTOCK_WAITLIST_NO_EMAIL',
        422,
        'Khách hàng chưa có địa chỉ email để gửi thông báo có hàng',
      );
    }

    const metaMap = await fetchCatalogMetaMap(ctx, [row.catalog_item_id]);
    const meta = metaMap.get(row.catalog_item_id);
    if (!meta || !meta.active || meta.pageStatus !== 'published' || !meta.catalogEnabled || meta.soldOut) {
      throw new DomainError(
        'CATALOG_ITEM_OUT_OF_STOCK',
        409,
        'Sản phẩm hiện chưa sẵn sàng mở bán trở lại; hãy đảm bảo trang đang xuất bản, bật mini-catalog và sản phẩm còn hàng trước khi gửi thông báo',
      );
    }

    const addrHash = await mailAddressHash(ctx, email);
    if (
      (await isSuppressed(ctx, addrHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, addrHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, party.canonicalId))
    ) {
      throw new DomainError(
        'RESTOCK_WAITLIST_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi thông báo',
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const locale: 'vi' | 'en' = tenant.localization_pack === 'global' ? 'en' : 'vi';
    const orgName = tenant.name.trim() || 'Shop';
    const itemTitle = meta?.displayTitle ?? (locale === 'en' ? 'Selected item' : 'Sản phẩm bạn quan tâm');
    const defaults = formatDefaultRestockWaitlistEmail({
      orgName,
      itemTitle,
      effectivePrice: meta?.effectivePrice ?? null,
      currency: meta?.currency ?? null,
      pageSlug: meta?.pageSlug ?? null,
      locale,
    });
    const subject = (input.subject?.trim() || defaults.subject).slice(0, 160);
    const bodyText = (input.bodyText?.trim() || defaults.bodyText).slice(0, 1200);

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: RESTOCK_WAITLIST_MAIL_SOURCE,
      sourceId: row.id,
      templateKey: RESTOCK_WAITLIST_MAIL_TEMPLATE,
      to: email,
      subject,
      payload: {
        waitlistId: row.id,
        pageId: row.page_id,
        catalogItemId: row.catalog_item_id,
        orgName,
        itemTitle,
        effectivePrice: meta?.effectivePrice ?? null,
        currency: meta?.currency ?? null,
        pageSlug: meta?.pageSlug ?? null,
        bodyText,
        locale,
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError(
        'RESTOCK_WAITLIST_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đang bị chặn nên không thể gửi thông báo',
      );
    }

    await ctx.trx
      .updateTable('ludy_crm.restock_waitlist')
      .set({
        status: 'notified',
        notified_at: ctx.now,
        notified_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({
      waitlistId: row.id,
      pageId: row.page_id,
      catalogItemId: row.catalog_item_id,
      mailId: mail.id,
    });

    return zRestockWaitlistSendNoticeResult.parse({
      waitlistId: row.id,
      status: 'notified',
      mailId: mail.id,
      notifiedAt: ctx.now.toISOString(),
    });
  },
});

export const restockWaitlistCancel = defineCommand({
  name: 'crm.restock_waitlist.cancel',
  input: zRestockWaitlistCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.restock_waitlist', id: input.waitlistId }),
  handler: async (ctx, input): Promise<RestockWaitlistCancelResult> => {
    requireUserActor(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_crm.restock_waitlist')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.waitlistId)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.status === 'erased') {
      throw new DomainError('RESTOCK_WAITLIST_NOT_FOUND', 404, 'Không tìm thấy đăng ký chờ báo có hàng');
    }
    if (row.status === 'waiting') {
      await ctx.trx
        .updateTable('ludy_crm.restock_waitlist')
        .set({ status: 'cancelled', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }
    ctx.audit({ waitlistId: row.id, status: row.status === 'waiting' ? 'cancelled' : row.status });
    return zRestockWaitlistCancelResult.parse({
      waitlistId: row.id,
      status: (row.status === 'waiting' ? 'cancelled' : row.status) as RestockWaitlistStatus,
    });
  },
});

export interface RestockWaitlistDraftSource {
  waitlistId: string;
  orgName: string;
  localizationPack: LocalizationPack;
  itemTitle: string;
  pageSlug: string | null;
  effectivePrice: string | null;
  currency: string | null;
  flashActive: boolean;
  flashEndsAt: string | null;
  remainingQuantity: number | null;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const restockWaitlistDraftSource = defineQuery({
  name: 'crm.restock_waitlist.draft_source',
  input: z.strictObject({ waitlistId: zId }),
  access: STAFF,
  handler: async (ctx, input): Promise<RestockWaitlistDraftSource> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.restock_waitlist')
      .select(['id', 'catalog_item_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.waitlistId)
      .executeTakeFirst();
    if (!row || row.status === 'erased') {
      throw new DomainError('RESTOCK_WAITLIST_NOT_FOUND', 404, 'Không tìm thấy đăng ký chờ báo có hàng');
    }
    const [tenant, gateRes, metaMap] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      fetchCatalogMetaMap(ctx, [row.catalog_item_id]),
    ]);
    const meta = metaMap.get(row.catalog_item_id);
    const gate = gateRes.rows[0];
    return {
      waitlistId: row.id,
      orgName: tenant.name.trim() || 'Shop',
      localizationPack: (tenant.localization_pack === 'global' ? 'global' : 'vn') as LocalizationPack,
      itemTitle: meta?.displayTitle ?? 'Sản phẩm',
      pageSlug: meta?.pageSlug ?? null,
      effectivePrice: meta?.effectivePrice ?? null,
      currency: meta?.currency ?? null,
      flashActive: meta?.flashActive ?? false,
      flashEndsAt: meta?.flashEndsAt ?? null,
      remainingQuantity: meta?.remainingQuantity ?? null,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

const zCatalogRestockedEventPayload = z.strictObject({
  pageId: zId,
  catalogItemId: zId,
  restockedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const zRestockWakeTargetsInput = z.strictObject({
  eventId: zId,
  now: z.iso.datetime({ offset: true }),
});

export interface CrmRestockWakeTargetsResult {
  pageId: string;
  catalogItemId: string;
  restockedOn: string;
  grants: string[];
  dropped: boolean;
}

// System worker command resolving active company grants for zero-PII `engage.catalog_restocked` wake delivery.
// Only wakes when at least one non-erased waiting contact exists for the restocked catalog item.
export const restockWaitlistWakeTargets = defineCommand({
  name: 'crm.restock_waitlist.wake_targets',
  input: zRestockWakeTargetsInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<CrmRestockWakeTargetsResult | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới tìm quyền kết nối cho báo thức hàng về');
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['type', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event || event.type !== SOCIAL_CATALOG_ITEM_RESTOCKED_EVENT) return null;
    const payload = zCatalogRestockedEventPayload.parse(event.payload);
    const stale = Date.parse(input.now) - event.created_at.getTime() > RESTOCK_WAKE_MAX_AGE_MS;

    let hasWaiting = false;
    if (!stale) {
      const { rows } = await sql<{ hit: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM ludy_crm.restock_waitlist rw
          JOIN ludy_kernel.party p
            ON p.org_id = rw.org_id
           AND p.id = rw.party_id
           AND p.erased_at IS NULL
          JOIN ludy_kernel.party pk
            ON pk.org_id = rw.org_id
           AND pk.id = COALESCE(p.duplicate_of, p.id)
           AND pk.erased_at IS NULL
          WHERE rw.org_id = ${ctx.orgId}::uuid
            AND rw.page_id = ${payload.pageId}::uuid
            AND rw.catalog_item_id = ${payload.catalogItemId}::uuid
            AND rw.status = 'waiting'
        ) AS hit
      `.execute(ctx.trx);
      hasWaiting = rows[0]?.hit === true;
    }

    const grants =
      stale || !hasWaiting
        ? []
        : (
            await sql<{ grant_id: string }>`
              SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, ${RESTOCK_WAKE_GRANTS_MAX}::int)
            `.execute(ctx.trx)
          ).rows.map((r) => r.grant_id);

    ctx.audit({
      eventId: input.eventId,
      pageId: payload.pageId,
      catalogItemId: payload.catalogItemId,
      dropped: stale || !hasWaiting,
      grants: grants.length,
    });

    return {
      pageId: payload.pageId,
      catalogItemId: payload.catalogItemId,
      restockedOn: payload.restockedOn,
      grants,
      dropped: stale || !hasWaiting,
    };
  },
});

// Zero-PII MCP read for Dy: returns waitlist IDs, canonical party IDs, status, email availability boolean,
// dates, and per-item waiting/notified counts (never names, emails, phones, or notes).
export const crmMcpRestockWaitlist = defineQuery({
  name: 'crm.mcp.restock_waitlist',
  input: zMcpRestockWaitlistInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<RestockWaitlistMcpResult> => {
    requireCompanyMcp(ctx.actor);
    const pageClause = input.pageId ? sql`AND rw.page_id = ${input.pageId}::uuid` : sql``;
    const itemClause = input.catalogItemId ? sql`AND rw.catalog_item_id = ${input.catalogItemId}::uuid` : sql``;
    const statusClause = input.status ? sql`AND rw.status = ${input.status}` : sql`AND rw.status <> 'erased'`;

    const [itemsRes, summaryRes] = await Promise.all([
      sql<{
        id: string;
        page_id: string;
        catalog_item_id: string;
        party_id: string;
        status: string;
        has_email: boolean;
        consented_at: Date | string;
        notified_at: Date | string | null;
      }>`
        SELECT
          rw.id,
          rw.page_id,
          rw.catalog_item_id,
          pk.id AS party_id,
          rw.status,
          (pk.email IS NOT NULL AND pg_catalog.btrim(pk.email) <> '') AS has_email,
          rw.consented_at,
          rw.notified_at
        FROM ludy_crm.restock_waitlist rw
        JOIN ludy_kernel.party p
          ON p.org_id = rw.org_id
         AND p.id = rw.party_id
         AND p.erased_at IS NULL
        JOIN ludy_kernel.party pk
          ON pk.org_id = rw.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE rw.org_id = ${ctx.orgId}::uuid
          ${pageClause}
          ${itemClause}
          ${statusClause}
        ORDER BY
          CASE WHEN rw.status = 'waiting' THEN 0 ELSE 1 END,
          rw.created_at ASC,
          rw.id ASC
        LIMIT ${input.limit}
      `.execute(ctx.trx),
      sql<{
        page_id: string;
        catalog_item_id: string;
        waiting_count: string;
        notified_count: string;
        emailable_waiting_count: string;
      }>`
        SELECT
          rw.page_id,
          rw.catalog_item_id,
          pg_catalog.count(*) FILTER (WHERE rw.status = 'waiting')::text AS waiting_count,
          pg_catalog.count(*) FILTER (WHERE rw.status = 'notified')::text AS notified_count,
          pg_catalog.count(*) FILTER (
            WHERE rw.status = 'waiting'
              AND pk.email IS NOT NULL
              AND pg_catalog.btrim(pk.email) <> ''
          )::text AS emailable_waiting_count
        FROM ludy_crm.restock_waitlist rw
        JOIN ludy_kernel.party p
          ON p.org_id = rw.org_id
         AND p.id = rw.party_id
         AND p.erased_at IS NULL
        JOIN ludy_kernel.party pk
          ON pk.org_id = rw.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE rw.org_id = ${ctx.orgId}::uuid
          ${pageClause}
          ${itemClause}
          AND rw.status <> 'erased'
        GROUP BY rw.page_id, rw.catalog_item_id
        ORDER BY rw.catalog_item_id ASC
        LIMIT 100
      `.execute(ctx.trx),
    ]);

    return zRestockWaitlistMcpResult.parse({
      items: itemsRes.rows.map((r) => ({
        waitlistId: r.id,
        pageId: r.page_id,
        catalogItemId: r.catalog_item_id,
        partyId: r.party_id,
        status: r.status as RestockWaitlistStatus,
        hasEmail: r.has_email,
        consentedOn: vietnamDate(iso(r.consented_at)),
        notifiedOn: r.notified_at ? vietnamDate(iso(r.notified_at)) : null,
      })),
      byCatalogItem: summaryRes.rows.map((r) => ({
        pageId: r.page_id,
        catalogItemId: r.catalog_item_id,
        waitingCount: Number.parseInt(r.waiting_count, 10),
        notifiedCount: Number.parseInt(r.notified_count, 10),
        emailableWaitingCount: Number.parseInt(r.emailable_waiting_count, 10),
      })),
    });
  },
});

// Zero-PII wake read for Dy (`engage.catalog_restocked`): returns waiting waitlist IDs & counts grouped by catalog item.
export const crmWakeRestockWaitlist = defineQuery({
  name: 'crm.wake.restock_waitlist',
  input: z.strictObject({
    catalogItemId: zId.optional(),
  }),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<RestockWaitlistWakeResult> => {
    requireCompanyMcp(ctx.actor);
    const itemClause = input.catalogItemId ? sql`AND rw.catalog_item_id = ${input.catalogItemId}::uuid` : sql``;
    const res = await sql<{
      page_id: string;
      catalog_item_id: string;
      waiting_count: string;
      emailable_waiting_count: string;
      waiting_ids: string[];
      oldest_created_at: Date | string | null;
    }>`
      SELECT
        rw.page_id,
        rw.catalog_item_id,
        pg_catalog.count(*)::text AS waiting_count,
        pg_catalog.count(*) FILTER (
          WHERE pk.email IS NOT NULL AND pg_catalog.btrim(pk.email) <> ''
        )::text AS emailable_waiting_count,
        (pg_catalog.array_agg(rw.id ORDER BY rw.created_at ASC, rw.id ASC))[1:${WAKE_IDS_PER_ITEM_MAX}] AS waiting_ids,
        pg_catalog.min(rw.created_at) AS oldest_created_at
      FROM ludy_crm.restock_waitlist rw
      JOIN ludy_kernel.party p
        ON p.org_id = rw.org_id
       AND p.id = rw.party_id
       AND p.erased_at IS NULL
      JOIN ludy_kernel.party pk
        ON pk.org_id = rw.org_id
       AND pk.id = COALESCE(p.duplicate_of, p.id)
       AND pk.erased_at IS NULL
      WHERE rw.org_id = ${ctx.orgId}::uuid
        AND rw.status = 'waiting'
        ${itemClause}
      GROUP BY rw.page_id, rw.catalog_item_id
      ORDER BY pg_catalog.min(rw.created_at) ASC, rw.catalog_item_id ASC
      LIMIT ${WAKE_ITEMS_MAX}
    `.execute(ctx.trx);

    return zRestockWaitlistWakeResult.parse({
      items: res.rows.map((r) => ({
        pageId: r.page_id,
        catalogItemId: r.catalog_item_id,
        waitingCount: Number.parseInt(r.waiting_count, 10),
        emailableWaitingCount: Number.parseInt(r.emailable_waiting_count, 10),
        waitingIds: Array.isArray(r.waiting_ids) ? r.waiting_ids : [],
        oldestWaitingOn: r.oldest_created_at ? vietnamDate(iso(r.oldest_created_at)) : null,
      })),
    });
  },
});

export const restockWaitlistCommands = [
  restockWaitlistSendNotice,
  restockWaitlistCancel,
  restockWaitlistWakeTargets,
];

export const restockWaitlistQueries = [
  restockWaitlistList,
  restockWaitlistDraftSource,
  crmMcpRestockWaitlist,
  crmWakeRestockWaitlist,
];
