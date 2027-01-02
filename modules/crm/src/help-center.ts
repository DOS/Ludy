// SPDX-License-Identifier: AGPL-3.0-only
// Customer Support Help Center Slice 1 (#13306, docs/plan/help-center.md):
// - Zero-setup SME FAQ workspace inside CRM: settings, collections, Markdown articles, and 4 Vietnamese starter FAQs.
// - All writes run exclusively through Runtime.execute() with org_id tenant isolation and internal-only audit facts.
// - Deterministic AI-off core: works 100% with AI disabled; no coworker chat drawer or assistant shortcut.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_COLLECTION_SLUG_MAX,
  HELP_CENTER_DEFAULT_TITLE,
  HELP_CENTER_LIST_LIMIT_MAX,
  zHelpArticleCreateInput,
  zHelpArticleDeleteInput,
  zHelpArticleDraftFromConversationInput,
  zHelpArticleGetInput,
  zHelpArticleListInput,
  zHelpArticleUpdateInput,
  zHelpCenterInquiryLinkInput,
  zHelpCenterSettingsUpdateInput,
  zHelpCenterStarterSeedInput,
  zHelpCollectionArchiveInput,
  zHelpCollectionCreateInput,
  zHelpCollectionListInput,
  zHelpCollectionUpdateInput,
  type HelpArticleDeleted,
  type HelpArticleItem,
  type HelpArticleListResult,
  type HelpArticleStatus,
  type HelpCenterBookingOption,
  type HelpCenterSettings,
  type HelpCenterStarterSeedResult,
  type HelpCollectionItem,
  type HelpCollectionListResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());

function requireHumanUser(
  ctx: Pick<CommandContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>,
): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp ||
    ctx.actor.extension ||
    ctx.actor.bot ||
    ctx.agent ||
    ctx.memberVy ||
    ctx.memberBriefing
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên ứng dụng mới thực hiện được thao tác này');
  }
  return ctx.actor.userId;
}

export const HELP_FAQ_EXTRACT_MESSAGES_MAX = 20;
// Fetch beyond the 800-char prompt slice so literals crossing char 800 are masked in full before slicing (#13476).
export const HELP_FAQ_EXTRACT_BODY_CHARS_MAX = 2000;

export interface HelpCenterFaqExtractSource {
  conversationId: string;
  conversationStatus: string;
  language: 'vi' | 'en';
  wordsAllowed: boolean;
  aiStopped: boolean;
  knownPii: {
    names: string[];
    phones: string[];
    emails: string[];
    addresses: string[];
    orderCodes: string[];
  };
  messages: Array<{ direction: 'in' | 'out'; body: string }>;
}

// Converts Vietnamese or Latin titles into URL-safe lowercase ASCII slugs (e.g. "Chính sách đổi trả" -> "chinh-sach-doi-tra").
export function slugifyHelpTitle(raw: string, maxLen: number): string {
  const folded = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  const trimmed = folded.slice(0, maxLen).replace(/-+$/g, '');
  return trimmed || `muc-${randomUUID().slice(0, 8)}`;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505';
}

export interface HelpStarterTemplate {
  slug: string;
  title: string;
  summary: string;
  bodyMd: string;
  position: number;
}

export const HELP_CENTER_STARTER_COLLECTION = {
  slug: 'chinh-sach-ho-tro',
  title: 'Chính sách & Hỗ trợ',
  description: 'Các câu hỏi thường gặp về đổi trả, bảo hành, giao hàng và thanh toán.',
  position: 0,
} as const;

export const HELP_CENTER_STARTER_ARTICLES: readonly HelpStarterTemplate[] = [
  {
    slug: 'chinh-sach-doi-tra',
    title: 'Chính sách đổi trả hàng',
    summary: 'Điều kiện, thời hạn và quy trình đổi trả sản phẩm khi khách hàng cần hỗ trợ.',
    position: 0,
    bodyMd: [
      '## Điều kiện đổi trả',
      '- Sản phẩm còn nguyên tem, nhãn mác, hóa đơn hoặc mã đơn hàng.',
      '- Yêu cầu đổi trả được gửi trong vòng **7 ngày** kể từ ngày nhận hàng.',
      '- Áp dụng cho lỗi từ nhà sản xuất, giao nhầm mẫu hoặc hư hại trong quá trình vận chuyển.',
      '',
      '## Quy trình thực hiện',
      '1. Nhắn tin kèm mã đơn hàng và ảnh/video tình trạng sản phẩm.',
      '2. Bộ phận CSKH xác nhận trong vòng 24 giờ làm việc.',
      '3. Gửi lại sản phẩm theo hướng dẫn và nhận đổi mới hoặc hoàn tiền.',
    ].join('\n'),
  },
  {
    slug: 'chinh-sach-bao-hanh',
    title: 'Chính sách bảo hành',
    summary: 'Thời gian bảo hành, phạm vi áp dụng và cách gửi yêu cầu bảo hành nhanh.',
    position: 1,
    bodyMd: [
      '## Phạm vi bảo hành',
      '- Bảo hành kỹ thuật theo đúng thời hạn ghi trên hóa đơn hoặc phiếu bảo hành điện tử.',
      '- Miễn phí sửa chữa hoặc thay thế linh kiện đối với lỗi kỹ thuật từ nhà sản xuất.',
      '',
      '## Trường hợp không áp dụng',
      '- Hư hỏng do rơi vỡ, vào nước hoặc sử dụng sai hướng dẫn.',
      '- Sản phẩm đã bị tự ý tháo mở hoặc sửa chữa tại nơi không được ủy quyền.',
      '',
      '## Cách yêu cầu bảo hành',
      '1. Cung cấp số điện thoại đặt hàng hoặc mã đơn hàng.',
      '2. Mô tả ngắn gọn lỗi gặp phải để đội ngũ kỹ thuật kiểm tra và hẹn lịch tiếp nhận.',
    ].join('\n'),
  },
  {
    slug: 'chinh-sach-giao-hang',
    title: 'Chính sách giao hàng & phí vận chuyển',
    summary: 'Thời gian giao hàng dự kiến, kiểm tra khi nhận hàng và biểu phí vận chuyển.',
    position: 2,
    bodyMd: [
      '## Thời gian giao hàng dự kiến',
      '- **Nội thành:** 1 đến 2 ngày làm việc (hỗ trợ giao hỏa tốc trong ngày khi xác nhận trước 15:00).',
      '- **Tỉnh thành khác:** 2 đến 5 ngày làm việc tùy khu vực.',
      '',
      '## Kiểm tra khi nhận hàng',
      '- Quý khách được kiểm tra ngoại quan và số lượng sản phẩm trước khi thanh toán.',
      '- Nếu kiện hàng có dấu hiệu móp méo hoặc rách niêm phong, vui lòng liên hệ CSKH ngay tại thời điểm giao.',
    ].join('\n'),
  },
  {
    slug: 'huong-dan-thanh-toan',
    title: 'Hướng dẫn thanh toán & xuất hóa đơn',
    summary: 'Các phương thức thanh toán được hỗ trợ và cách nhận hóa đơn điện tử VAT.',
    position: 3,
    bodyMd: [
      '## Phương thức thanh toán',
      '- **Chuyển khoản ngân hàng / VietQR:** Xác nhận tự động theo mã thanh toán trên đơn hàng.',
      '- **Thanh toán khi nhận hàng (COD):** Áp dụng cho các đơn hàng tiêu chuẩn trong phạm vi hỗ trợ.',
      '',
      '## Xuất hóa đơn VAT',
      '- Vui lòng cung cấp **Tên công ty, Mã số thuế, Địa chỉ và Email nhận hóa đơn** ngay khi đặt hàng.',
      '- Hóa đơn điện tử được gửi trực tiếp về email sau khi đơn hàng hoàn tất thanh toán.',
    ].join('\n'),
  },
];

async function loadSettings(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<HelpCenterSettings> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['slug', 'name'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirstOrThrow();

  const row = await ctx.trx
    .selectFrom('ludy_crm.help_center_settings')
    .select([
      'id',
      'enabled',
      'title',
      'subtitle',
      'support_email',
      'booking_event_type_id',
      'embed_enabled',
      'embed_allowed_origins',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  const eventTypes = await ctx.trx
    .selectFrom('ludy_crm.event_type')
    .select(['id', 'slug', 'title'])
    .where('org_id', '=', ctx.orgId)
    .where('active', '=', true)
    .orderBy('title', 'asc')
    .limit(100)
    .execute();

  const bookingOptions: HelpCenterBookingOption[] = eventTypes.map((e) => ({
    id: e.id,
    slug: e.slug,
    title: e.title,
  }));

  if (!row) {
    return {
      id: null,
      orgSlug: tenant.slug,
      orgName: tenant.name,
      enabled: false,
      title: HELP_CENTER_DEFAULT_TITLE,
      subtitle: '',
      supportEmail: null,
      bookingEventTypeId: null,
      embedEnabled: false,
      embedAllowedOrigins: [],
      bookingOptions,
      updatedAt: null,
    };
  }

  return {
    id: row.id,
    orgSlug: tenant.slug,
    orgName: tenant.name,
    enabled: row.enabled,
    title: row.title,
    subtitle: row.subtitle,
    supportEmail: row.support_email,
    bookingEventTypeId: row.booking_event_type_id,
    embedEnabled: row.embed_enabled,
    embedAllowedOrigins: row.embed_allowed_origins,
    bookingOptions,
    updatedAt: iso(row.updated_at),
  };
}

interface CollectionRowWithCounts {
  id: string;
  slug: string;
  title: string;
  description: string;
  position: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
  article_count: string | number;
  published_count: string | number;
}

function mapCollection(row: CollectionRowWithCounts): HelpCollectionItem {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    position: row.position,
    archivedAt: isoOrNull(row.archived_at),
    articleCount: Number(row.article_count),
    publishedCount: Number(row.published_count),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function loadCollectionById(ctx: Pick<QueryContext, 'trx' | 'orgId'>, id: string): Promise<HelpCollectionItem> {
  const { rows } = await sql<CollectionRowWithCounts>`
    SELECT
      c.id,
      c.slug,
      c.title,
      c.description,
      c.position,
      c.archived_at,
      c.created_at,
      c.updated_at,
      COALESCE(COUNT(a.id), 0) AS article_count,
      COALESCE(COUNT(a.id) FILTER (WHERE a.status = 'published'), 0) AS published_count
    FROM ludy_crm.help_collection c
    LEFT JOIN ludy_crm.help_article a
      ON a.org_id = c.org_id
     AND a.collection_id = c.id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ${id}::uuid
    GROUP BY c.org_id, c.id
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy danh mục trợ giúp');
  return mapCollection(row);
}

interface ArticleJoinedRow {
  id: string;
  collection_id: string | null;
  collection_slug: string | null;
  collection_title: string | null;
  slug: string;
  title: string;
  summary: string;
  body_md: string;
  status: HelpArticleStatus;
  position: number;
  helpful_yes: number;
  helpful_no: number;
  published_at: Date | null;
  updated_at: Date;
  created_at: Date;
}

function mapArticle(row: ArticleJoinedRow): HelpArticleItem {
  return {
    id: row.id,
    collectionId: row.collection_id,
    collectionSlug: row.collection_slug,
    collectionTitle: row.collection_title,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    bodyMd: row.body_md,
    status: row.status,
    position: row.position,
    helpfulYes: row.helpful_yes,
    helpfulNo: row.helpful_no,
    publishedAt: isoOrNull(row.published_at),
    updatedAt: iso(row.updated_at),
    createdAt: iso(row.created_at),
  };
}

async function loadArticleById(ctx: Pick<QueryContext, 'trx' | 'orgId'>, id: string): Promise<HelpArticleItem> {
  const { rows } = await sql<ArticleJoinedRow>`
    SELECT
      a.id,
      a.collection_id,
      c.slug AS collection_slug,
      c.title AS collection_title,
      a.slug,
      a.title,
      a.summary,
      a.body_md,
      a.status,
      a.position,
      a.helpful_yes,
      a.helpful_no,
      a.published_at,
      a.updated_at,
      a.created_at
    FROM ludy_crm.help_article a
    LEFT JOIN ludy_crm.help_collection c
      ON c.org_id = a.org_id
     AND c.id = a.collection_id
    WHERE a.org_id = ${ctx.orgId}::uuid
      AND a.id = ${id}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bài viết trợ giúp');
  return mapArticle(row);
}

async function assertCollectionInOrg(ctx: Pick<QueryContext, 'trx' | 'orgId'>, collectionId: string): Promise<void> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.help_collection')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', collectionId)
    .executeTakeFirst();
  if (!existing) {
    throw new DomainError('NOT_FOUND', 404, 'Danh mục trợ giúp không tồn tại');
  }
}

async function ensureUniqueSlug(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  table: 'ludy_crm.help_collection' | 'ludy_crm.help_article',
  baseSlug: string,
  maxLen: number,
  excludeId?: string,
): Promise<string> {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = attempt === 0 ? '' : `-${attempt + 1}`;
    const candidate = `${baseSlug.slice(0, maxLen - suffix.length).replace(/-+$/g, '')}${suffix}`;
    let query = ctx.trx
      .selectFrom(table)
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('slug', '=', candidate);
    if (excludeId) query = query.where('id', '!=', excludeId);
    const conflict = await query.executeTakeFirst();
    if (!conflict) return candidate;
  }
  const fallbackSuffix = `-${randomUUID().slice(0, 6)}`;
  return `${baseSlug.slice(0, maxLen - fallbackSuffix.length).replace(/-+$/g, '')}${fallbackSuffix}`;
}

// ---- Queries ----

export const helpCenterSettingsGet = defineQuery({
  name: 'crm.help_center.settings_get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<HelpCenterSettings> => loadSettings(ctx),
});

export const helpCenterCollectionList = defineQuery({
  name: 'crm.help_center.collection_list',
  input: zHelpCollectionListInput,
  access: ALL,
  handler: async (ctx, input): Promise<HelpCollectionListResult> => {
    const includeArchived = input.includeArchived ?? false;
    const { rows } = await sql<CollectionRowWithCounts>`
      SELECT
        c.id,
        c.slug,
        c.title,
        c.description,
        c.position,
        c.archived_at,
        c.created_at,
        c.updated_at,
        COALESCE(COUNT(a.id), 0) AS article_count,
        COALESCE(COUNT(a.id) FILTER (WHERE a.status = 'published'), 0) AS published_count
      FROM ludy_crm.help_collection c
      LEFT JOIN ludy_crm.help_article a
        ON a.org_id = c.org_id
       AND a.collection_id = c.id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND (${includeArchived}::boolean OR c.archived_at IS NULL)
      GROUP BY c.org_id, c.id
      ORDER BY (c.archived_at IS NOT NULL) ASC, c.position ASC, c.title ASC, c.id ASC
      LIMIT 200
    `.execute(ctx.trx);
    return { items: rows.map(mapCollection) };
  },
});

export const helpCenterArticleList = defineQuery({
  name: 'crm.help_center.article_list',
  input: zHelpArticleListInput,
  access: ALL,
  handler: async (ctx, input): Promise<HelpArticleListResult> => {
    const limit = input.limit ?? HELP_CENTER_LIST_LIMIT_MAX;
    const rawQuery = (input.q ?? '').trim();
    const filterByNullCollection = input.collectionId === null;
    const filterByCollectionId = typeof input.collectionId === 'string' ? input.collectionId : null;
    const publicOnly = input.publicOnly === true;
    const status = publicOnly ? 'published' : (input.status ?? null);

    const { rows } = await sql<ArticleJoinedRow>`
      WITH q_norm AS (
        SELECT
          ludy_kernel.search_fold(${rawQuery}) AS fold,
          ludy_kernel.search_query(${rawQuery}) AS tsq
      )
      SELECT
        a.id,
        a.collection_id,
        c.slug AS collection_slug,
        c.title AS collection_title,
        a.slug,
        a.title,
        a.summary,
        a.body_md,
        a.status,
        a.position,
        a.helpful_yes,
        a.helpful_no,
        a.published_at,
        a.updated_at,
        a.created_at
      FROM ludy_crm.help_article a
      CROSS JOIN q_norm q
      LEFT JOIN ludy_crm.help_collection c
        ON c.org_id = a.org_id
       AND c.id = a.collection_id
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND (${status}::text IS NULL OR a.status = ${status}::text)
        AND (NOT ${publicOnly}::boolean OR a.collection_id IS NULL OR c.archived_at IS NULL)
        AND (
          (${filterByNullCollection}::boolean AND a.collection_id IS NULL)
          OR (${filterByCollectionId}::uuid IS NOT NULL AND a.collection_id = ${filterByCollectionId}::uuid)
          OR (NOT ${filterByNullCollection}::boolean AND ${filterByCollectionId}::uuid IS NULL)
        )
        AND (
          q.fold = ''
          OR (q.tsq IS NOT NULL AND a.search @@ q.tsq)
          OR pg_catalog.strpos(ludy_kernel.search_fold(a.title || ' ' || a.summary), q.fold) > 0
        )
      ORDER BY a.position ASC, a.updated_at DESC, a.id ASC
      LIMIT ${limit}
    `.execute(ctx.trx);

    return { items: rows.map(mapArticle) };
  },
});

export const helpCenterArticleGet = defineQuery({
  name: 'crm.help_center.article_get',
  input: zHelpArticleGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<HelpArticleItem> => loadArticleById(ctx, input.id),
});

export const helpCenterFaqExtractSource = defineQuery({
  name: 'crm.help_center.faq_extract_source',
  input: zHelpArticleDraftFromConversationInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<HelpCenterFaqExtractSource> => {
    requireHumanUser(ctx);

    const convRows = await sql<{
      id: string;
      status: string;
      party_id: string | null;
      sender_unverified: boolean;
      display_name: string | null;
      party_name: string | null;
      party_phone: string | null;
      party_email: string | null;
      party_address: string | null;
    }>`
      SELECT c.id,
             c.status,
             c.party_id,
             c.sender_unverified,
             ci.display_name,
             p.name AS party_name,
             p.phone AS party_phone,
             p.email AS party_email,
             p.address AS party_address
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = c.org_id AND ci.id = c.identity_id
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${input.conversationId}::uuid
      LIMIT 1
    `.execute(ctx.trx);

    const conv = convRows.rows[0];
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    if (input.collectionId) {
      const col = await ctx.trx
        .selectFrom('ludy_crm.help_collection')
        .select(['id', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.collectionId)
        .executeTakeFirst();
      if (!col || col.archived_at !== null) {
        throw new DomainError('NOT_FOUND', 404, 'Danh mục trợ giúp không tồn tại');
      }
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const convSetting = await sql<{ auto_draft: boolean }>`
      SELECT auto_draft
      FROM ludy_kernel.conversation_setting
      WHERE org_id = ${ctx.orgId}::uuid
      LIMIT 1
    `.execute(ctx.trx);

    const aiGateRes = await sql<{ ai_stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'conversation', 'conversations')))
        )
      ) AS ai_stopped
    `.execute(ctx.trx);

    const orderRows = await sql<{ number: string }>`
      SELECT o.number
      FROM ludy_crm.sales_order o
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND (
          o.conversation_id = ${conv.id}::uuid
          OR (${conv.party_id}::uuid IS NOT NULL AND o.party_id = ${conv.party_id}::uuid)
        )
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT 20
    `.execute(ctx.trx);

    const language: 'vi' | 'en' = tenant?.localization_pack === 'global' ? 'en' : 'vi';
    const wordsAllowed = convSetting.rows[0]?.auto_draft ?? true;
    const aiStopped = aiGateRes.rows[0]?.ai_stopped === true;

    const cleanList = (values: Array<string | null | undefined>): string[] =>
      [...new Set(values.map((v) => (v ?? '').trim()).filter((v) => v.length >= 2))];

    const nameList: Array<string | null | undefined> = [conv.party_name, conv.display_name];
    const phoneList: Array<string | null | undefined> = [conv.party_phone];
    const emailList: Array<string | null | undefined> = [conv.party_email];
    const addressList: Array<string | null | undefined> = [conv.party_address];

    const messages: Array<{ direction: 'in' | 'out'; body: string }> = [];
    if (wordsAllowed && !aiStopped && conv.status === 'resolved') {
      const msgRows = await sql<{
        direction: string;
        body: string;
        author_display_name: string | null;
        author_party_name: string | null;
        author_party_phone: string | null;
        author_party_email: string | null;
        author_party_address: string | null;
      }>`
        SELECT
          m.direction,
          pg_catalog.left(m.body, ${HELP_FAQ_EXTRACT_BODY_CHARS_MAX}::int) AS body,
          ai.display_name AS author_display_name,
          ap.name AS author_party_name,
          ap.phone AS author_party_phone,
          ap.email AS author_party_email,
          ap.address AS author_party_address
        FROM ludy_kernel.conversation_message m
        LEFT JOIN ludy_kernel.conversation_identity ai
          ON ai.org_id = m.org_id AND ai.id = m.author_identity_id
        LEFT JOIN ludy_kernel.party ap
          ON ap.org_id = ai.org_id AND ap.id = ai.party_id
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ${conv.id}::uuid
          AND m.direction IN ('in', 'out')
          AND m.platform_removed_at IS NULL
          AND m.hidden_at IS NULL
          AND pg_catalog.btrim(m.body) <> ''
          AND (
            (m.direction = 'out' AND (m.send_state IS NULL OR m.send_state = 'sent'))
            OR (
              m.direction = 'in'
              AND NOT ${conv.sender_unverified}::boolean
              AND (m.kind <> 'email' OR m.sender_verified IS TRUE)
            )
          )
        ORDER BY m.seq DESC, m.id DESC
        LIMIT ${HELP_FAQ_EXTRACT_MESSAGES_MAX}
      `.execute(ctx.trx);

      for (const row of msgRows.rows.reverse()) {
        if (row.direction === 'in' || row.direction === 'out') {
          messages.push({ direction: row.direction, body: row.body });
          nameList.push(row.author_display_name, row.author_party_name);
          phoneList.push(row.author_party_phone);
          emailList.push(row.author_party_email);
          addressList.push(row.author_party_address);
        }
      }
    }

    const knownPii = {
      names: cleanList(nameList),
      phones: cleanList(phoneList),
      emails: cleanList(emailList),
      addresses: cleanList(addressList),
      orderCodes: cleanList(orderRows.rows.map((r) => r.number)),
    };

    return {
      conversationId: conv.id,
      conversationStatus: conv.status,
      language,
      wordsAllowed,
      aiStopped,
      knownPii,
      messages,
    };
  },
});

// ---- Commands ----

export const helpCenterSettingsUpdate = defineCommand({
  name: 'crm.help_center.settings_save',
  input: zHelpCenterSettingsUpdateInput,
  // Changes public portal visibility and content visible outside Ludy (R2/external, #1579).
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<HelpCenterSettings> => {
    requireHumanUser(ctx);

    if (input.bookingEventTypeId) {
      const ev = await ctx.trx
        .selectFrom('ludy_crm.event_type')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.bookingEventTypeId)
        .executeTakeFirst();
      if (!ev) {
        throw new DomainError('NOT_FOUND', 404, 'Loại lịch hẹn không tồn tại');
      }
    }

    const normalizedSupportEmail =
      input.supportEmail === undefined
        ? undefined
        : input.supportEmail === null || input.supportEmail === ''
          ? null
          : input.supportEmail;

    const normalizedEmbedOrigins =
      input.embedAllowedOrigins === undefined
        ? undefined
        : Array.from(new Set(input.embedAllowedOrigins));

    let existing = await ctx.trx
      .selectFrom('ludy_crm.help_center_settings')
      .select(['id', 'enabled', 'title', 'subtitle', 'support_email', 'booking_event_type_id', 'embed_enabled', 'embed_allowed_origins'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    let settingsId: string;
    let finalEnabled: boolean;
    let finalSupportEmail: string | null;
    let finalBookingEventTypeId: string | null;
    let finalEmbedEnabled: boolean;
    let finalEmbedOriginCount: number;

    if (!existing) {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.help_center_settings')
        .values({
          org_id: ctx.orgId,
          enabled: input.enabled ?? false,
          title: input.title ?? HELP_CENTER_DEFAULT_TITLE,
          subtitle: input.subtitle ?? '',
          support_email: normalizedSupportEmail ?? null,
          booking_event_type_id: input.bookingEventTypeId ?? null,
          embed_enabled: input.embedEnabled ?? false,
          embed_allowed_origins: normalizedEmbedOrigins ?? [],
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.column('org_id').doNothing())
        .returning(['id', 'enabled', 'support_email', 'booking_event_type_id', 'embed_enabled', 'embed_allowed_origins'])
        .executeTakeFirst();

      if (inserted) {
        settingsId = inserted.id;
        finalEnabled = inserted.enabled;
        finalSupportEmail = inserted.support_email;
        finalBookingEventTypeId = inserted.booking_event_type_id;
        finalEmbedEnabled = inserted.embed_enabled;
        finalEmbedOriginCount = inserted.embed_allowed_origins.length;
      } else {
        existing = await ctx.trx
          .selectFrom('ludy_crm.help_center_settings')
          .select(['id', 'enabled', 'title', 'subtitle', 'support_email', 'booking_event_type_id', 'embed_enabled', 'embed_allowed_origins'])
          .where('org_id', '=', ctx.orgId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const patch: {
          enabled?: boolean;
          title?: string;
          subtitle?: string;
          support_email?: string | null;
          booking_event_type_id?: string | null;
          embed_enabled?: boolean;
          embed_allowed_origins?: string[];
          updated_at: Date;
        } = { updated_at: ctx.now };
        if (input.enabled !== undefined) patch.enabled = input.enabled;
        if (input.title !== undefined) patch.title = input.title;
        if (input.subtitle !== undefined) patch.subtitle = input.subtitle;
        if (normalizedSupportEmail !== undefined) patch.support_email = normalizedSupportEmail;
        if (input.bookingEventTypeId !== undefined) patch.booking_event_type_id = input.bookingEventTypeId;
        if (input.embedEnabled !== undefined) patch.embed_enabled = input.embedEnabled;
        if (normalizedEmbedOrigins !== undefined) patch.embed_allowed_origins = normalizedEmbedOrigins;
        await ctx.trx
          .updateTable('ludy_crm.help_center_settings')
          .set(patch)
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        settingsId = existing.id;
        finalEnabled = patch.enabled ?? existing.enabled;
        finalSupportEmail = patch.support_email !== undefined ? patch.support_email : existing.support_email;
        finalBookingEventTypeId =
          patch.booking_event_type_id !== undefined ? patch.booking_event_type_id : existing.booking_event_type_id;
        finalEmbedEnabled = patch.embed_enabled ?? existing.embed_enabled;
        finalEmbedOriginCount = (patch.embed_allowed_origins ?? existing.embed_allowed_origins).length;
      }
    } else {
      const patch: {
        enabled?: boolean;
        title?: string;
        subtitle?: string;
        support_email?: string | null;
        booking_event_type_id?: string | null;
        embed_enabled?: boolean;
        embed_allowed_origins?: string[];
        updated_at: Date;
      } = { updated_at: ctx.now };
      if (input.enabled !== undefined) patch.enabled = input.enabled;
      if (input.title !== undefined) patch.title = input.title;
      if (input.subtitle !== undefined) patch.subtitle = input.subtitle;
      if (normalizedSupportEmail !== undefined) patch.support_email = normalizedSupportEmail;
      if (input.bookingEventTypeId !== undefined) patch.booking_event_type_id = input.bookingEventTypeId;
      if (input.embedEnabled !== undefined) patch.embed_enabled = input.embedEnabled;
      if (normalizedEmbedOrigins !== undefined) patch.embed_allowed_origins = normalizedEmbedOrigins;
      await ctx.trx
        .updateTable('ludy_crm.help_center_settings')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      settingsId = existing.id;
      finalEnabled = patch.enabled ?? existing.enabled;
      finalSupportEmail = patch.support_email !== undefined ? patch.support_email : existing.support_email;
      finalBookingEventTypeId =
        patch.booking_event_type_id !== undefined ? patch.booking_event_type_id : existing.booking_event_type_id;
      finalEmbedEnabled = patch.embed_enabled ?? existing.embed_enabled;
      finalEmbedOriginCount = (patch.embed_allowed_origins ?? existing.embed_allowed_origins).length;
    }

    ctx.audit({
      settingsId,
      enabled: finalEnabled,
      embedEnabled: finalEmbedEnabled,
      embedOriginCount: finalEmbedOriginCount,
      hasSupportEmail: finalSupportEmail !== null,
      hasBookingLink: finalBookingEventTypeId !== null,
    });

    return loadSettings(ctx);
  },
});

export const helpCenterStarterSeed = defineCommand({
  name: 'crm.help_center.starter_seed',
  input: zHelpCenterStarterSeedInput,
  // May publish starter FAQ articles visible on the public portal (R2/external, #1579).
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<HelpCenterStarterSeedResult> => {
    const userId = requireHumanUser(ctx);
    const shouldPublish = input.publish ?? true;

    let createdCollections = 0;
    let collectionId: string;
    const existingCollection = await ctx.trx
      .selectFrom('ludy_crm.help_collection')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('slug', '=', HELP_CENTER_STARTER_COLLECTION.slug)
      .forUpdate()
      .executeTakeFirst();

    if (existingCollection) {
      // Preserve admin's explicit archived_at state; never silently unarchive a collection on re-seed.
      collectionId = existingCollection.id;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.help_collection')
        .values({
          org_id: ctx.orgId,
          slug: HELP_CENTER_STARTER_COLLECTION.slug,
          title: HELP_CENTER_STARTER_COLLECTION.title,
          description: HELP_CENTER_STARTER_COLLECTION.description,
          position: HELP_CENTER_STARTER_COLLECTION.position,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'slug']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted) {
        collectionId = inserted.id;
        createdCollections = 1;
      } else {
        const raced = await ctx.trx
          .selectFrom('ludy_crm.help_collection')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('slug', '=', HELP_CENTER_STARTER_COLLECTION.slug)
          .executeTakeFirstOrThrow();
        collectionId = raced.id;
      }
    }

    const existingSlugs = new Set(
      (
        await ctx.trx
          .selectFrom('ludy_crm.help_article')
          .select('slug')
          .where('org_id', '=', ctx.orgId)
          .where(
            'slug',
            'in',
            HELP_CENTER_STARTER_ARTICLES.map((a) => a.slug),
          )
          .execute()
      ).map((r) => r.slug),
    );

    let createdArticles = 0;
    let skippedArticles = 0;
    const status: HelpArticleStatus = shouldPublish ? 'published' : 'draft';
    const publishedAt = shouldPublish ? ctx.now : null;

    for (const tpl of HELP_CENTER_STARTER_ARTICLES) {
      if (existingSlugs.has(tpl.slug)) {
        skippedArticles += 1;
        continue;
      }
      const insertedArticle = await ctx.trx
        .insertInto('ludy_crm.help_article')
        .values({
          org_id: ctx.orgId,
          collection_id: collectionId,
          slug: tpl.slug,
          title: tpl.title,
          summary: tpl.summary,
          body_md: tpl.bodyMd,
          status,
          position: tpl.position,
          published_at: publishedAt,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .onConflict((oc) => oc.columns(['org_id', 'slug']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (insertedArticle) {
        createdArticles += 1;
      } else {
        skippedArticles += 1;
      }
    }

    ctx.audit({
      collectionId,
      createdCollections,
      createdArticles,
      skippedArticles,
      published: shouldPublish,
    });

    return {
      collectionId,
      createdCollections,
      createdArticles,
      skippedArticles,
    };
  },
});

export const helpCenterCollectionCreate = defineCommand({
  name: 'crm.help_center.collection_create',
  input: zHelpCollectionCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<HelpCollectionItem> => {
    requireHumanUser(ctx);
    const slug = input.slug
      ? input.slug
      : await ensureUniqueSlug(
          ctx,
          'ludy_crm.help_collection',
          slugifyHelpTitle(input.title, HELP_CENTER_COLLECTION_SLUG_MAX),
          HELP_CENTER_COLLECTION_SLUG_MAX,
        );

    let insertedId: string;
    try {
      const row = await ctx.trx
        .insertInto('ludy_crm.help_collection')
        .values({
          org_id: ctx.orgId,
          slug,
          title: input.title,
          description: input.description ?? '',
          position: input.position ?? 0,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      insertedId = row.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CONFLICT', 409, 'Đường dẫn (slug) danh mục này đã tồn tại');
      }
      throw error;
    }

    ctx.audit({ collectionId: insertedId });
    return loadCollectionById(ctx, insertedId);
  },
});

export const helpCenterCollectionUpdate = defineCommand({
  name: 'crm.help_center.collection_update',
  input: zHelpCollectionUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'crm.help_collection', id: input.id }),
  handler: async (ctx, input): Promise<HelpCollectionItem> => {
    requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.help_collection')
      .select(['id', 'slug', 'title', 'description', 'position'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy danh mục trợ giúp');

    const patch: {
      slug?: string;
      title?: string;
      description?: string;
      position?: number;
      updated_at: Date;
    } = { updated_at: ctx.now };
    if (input.slug !== undefined) patch.slug = input.slug;
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description;
    if (input.position !== undefined) patch.position = input.position;
    try {
      await ctx.trx
        .updateTable('ludy_crm.help_collection')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CONFLICT', 409, 'Đường dẫn (slug) danh mục này đã tồn tại');
      }
      throw error;
    }

    ctx.audit({ collectionId: existing.id });
    return loadCollectionById(ctx, existing.id);
  },
});

export const helpCenterCollectionArchive = defineCommand({
  name: 'crm.help_center.collection_archive',
  input: zHelpCollectionArchiveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'crm.help_collection', id: input.id }),
  handler: async (ctx, input): Promise<HelpCollectionItem> => {
    requireHumanUser(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_crm.help_collection')
      .set({
        archived_at: input.archived ? ctx.now : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!updated) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy danh mục trợ giúp');

    ctx.audit({ collectionId: input.id, archived: input.archived });
    return loadCollectionById(ctx, input.id);
  },
});

export const helpCenterArticleCreate = defineCommand({
  name: 'crm.help_center.article_create',
  input: zHelpArticleCreateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  handler: async (ctx, input): Promise<HelpArticleItem> => {
    const userId = requireHumanUser(ctx);
    const collectionId = input.collectionId ?? null;
    if (collectionId) await assertCollectionInOrg(ctx, collectionId);

    const slug = input.slug
      ? input.slug
      : await ensureUniqueSlug(
          ctx,
          'ludy_crm.help_article',
          slugifyHelpTitle(input.title, HELP_CENTER_ARTICLE_SLUG_MAX),
          HELP_CENTER_ARTICLE_SLUG_MAX,
        );
    const status: HelpArticleStatus = input.status ?? 'draft';
    const publishedAt = status === 'published' ? ctx.now : null;

    let insertedId: string;
    try {
      const row = await ctx.trx
        .insertInto('ludy_crm.help_article')
        .values({
          org_id: ctx.orgId,
          collection_id: collectionId,
          slug,
          title: input.title,
          summary: input.summary ?? '',
          body_md: input.bodyMd ?? '',
          status,
          position: input.position ?? 0,
          published_at: publishedAt,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      insertedId = row.id;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CONFLICT', 409, 'Đường dẫn (slug) bài viết này đã tồn tại');
      }
      throw error;
    }

    ctx.audit({ articleId: insertedId, collectionId, status });
    return loadArticleById(ctx, insertedId);
  },
});

export const helpCenterArticleUpdate = defineCommand({
  name: 'crm.help_center.article_update',
  input: zHelpArticleUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'crm.help_article', id: input.id }),
  handler: async (ctx, input): Promise<HelpArticleItem> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.help_article')
      .select(['id', 'collection_id', 'slug', 'title', 'summary', 'body_md', 'status', 'position', 'published_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bài viết trợ giúp');

    const nextCollectionId = input.collectionId === undefined ? existing.collection_id : input.collectionId;
    if (nextCollectionId) await assertCollectionInOrg(ctx, nextCollectionId);

    const nextStatus: HelpArticleStatus = input.status ?? existing.status;
    const nextPublishedAt =
      nextStatus === 'published' ? (existing.published_at ?? ctx.now) : existing.published_at;

    const patch: {
      collection_id?: string | null;
      slug?: string;
      title?: string;
      summary?: string;
      body_md?: string;
      status?: HelpArticleStatus;
      position?: number;
      published_at?: Date | null;
      updated_by: string;
      updated_at: Date;
    } = {
      updated_by: userId,
      updated_at: ctx.now,
    };
    if (input.collectionId !== undefined) patch.collection_id = input.collectionId;
    if (input.slug !== undefined) patch.slug = input.slug;
    if (input.title !== undefined) patch.title = input.title;
    if (input.summary !== undefined) patch.summary = input.summary;
    if (input.bodyMd !== undefined) patch.body_md = input.bodyMd;
    if (input.status !== undefined) {
      patch.status = nextStatus;
      patch.published_at = nextPublishedAt;
    }
    if (input.position !== undefined) patch.position = input.position;

    try {
      await ctx.trx
        .updateTable('ludy_crm.help_article')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CONFLICT', 409, 'Đường dẫn (slug) bài viết này đã tồn tại');
      }
      throw error;
    }

    ctx.audit({
      articleId: existing.id,
      collectionId: nextCollectionId,
      status: nextStatus,
    });
    return loadArticleById(ctx, existing.id);
  },
});

export const helpCenterArticleDelete = defineCommand({
  name: 'crm.help_center.article_delete',
  input: zHelpArticleDeleteInput,
  // Permanent hard delete with no trash recovery (R3/irreversible, crove-os-kernel.md 4.7).
  risk: 'R3',
  sideEffect: 'irreversible',
  access: ADMINS,
  target: (input) => ({ type: 'crm.help_article', id: input.id }),
  handler: async (ctx, input): Promise<HelpArticleDeleted> => {
    requireHumanUser(ctx);
    const deleted = await ctx.trx
      .deleteFrom('ludy_crm.help_article')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy bài viết trợ giúp');

    ctx.audit({ articleId: deleted.id });
    return { id: deleted.id, deleted: true };
  },
});

export const helpCenterInquiryLink = defineCommand({
  name: 'crm.help_center.inquiry_link',
  input: zHelpCenterInquiryLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.help_center_inquiry', id: input.inquiryId }),
  handler: async (ctx, input): Promise<{ linked: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được liên kết yêu cầu trợ giúp');
    }
    const updated = await ctx.trx
      .updateTable('ludy_crm.help_center_inquiry')
      .set({ conversation_id: input.conversationId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.inquiryId)
      .where('conversation_id', 'is', null)
      .returning('id')
      .executeTakeFirst();
    ctx.audit({ inquiryId: input.inquiryId, conversationId: input.conversationId, linked: Boolean(updated) });
    return { linked: Boolean(updated) };
  },
});

export const helpCenterCommands = [
  helpCenterSettingsUpdate,
  helpCenterStarterSeed,
  helpCenterCollectionCreate,
  helpCenterCollectionUpdate,
  helpCenterCollectionArchive,
  helpCenterArticleCreate,
  helpCenterArticleUpdate,
  helpCenterArticleDelete,
  helpCenterInquiryLink,
] as const;

export const helpCenterQueries = [
  helpCenterSettingsGet,
  helpCenterCollectionList,
  helpCenterArticleList,
  helpCenterArticleGet,
  helpCenterFaqExtractSource,
] as const;
