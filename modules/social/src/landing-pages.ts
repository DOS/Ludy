// SPDX-License-Identifier: AGPL-3.0-only
// One-page campaign landing pages and lead capture forms (/p/<slug>) feeding CRM pipelines (#12123).
// Owners and admins create, edit, publish (human-only, cap 25 published per org), archive, and delete pages.
// Everyone in the org can read pages and PII-free submission metrics. Visitor PII never lands in ludy_social.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  LANDING_PAGE_CATALOG_VAT_RATES,
  LANDING_PAGE_DEFAULT_FORM_FIELDS,
  LANDING_PAGE_MAX_PUBLISHED,
  vietnamDate,
  zId,
  zLandingPageArchiveInput,
  zLandingPageCatalogRestockInput,
  zLandingPageCatalogSaveInput,
  zLandingPageCreateInput,
  zLandingPageDeleteInput,
  zLandingPagePublishInput,
  zLandingPageSubmissionLinkInput,
  zLandingPageUpdateInput,
  type LandingPageAccent,
  type LandingPageCatalogItem,
  type LandingPageCatalogItemInput,
  type LandingPageCatalogRestockOutput,
  type LandingPageCatalogSourceItem,
  type LandingPageCatalogSourceKind,
  type LandingPageCatalogSourcesOutput,
  type LandingPageCatalogVatRate,
  type LandingPageDetail,
  type LandingPageFaq,
  type LandingPageFormFields,
  type LandingPageStatus,
  type LandingPageSubmissionItem,
  type LandingPageSubmissionKind,
  type RestockWaitlistListResult,
  type LandingPageSubmissionStatus,
  type LandingPageSummary,
  type QuotePreset,
  type StockItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

function normalizeDecimal(raw: string): string {
  const s = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return s;
  const [intPartRaw, fracPartRaw] = s.split('.');
  const intPart = (intPartRaw ?? '0').replace(/^0+(?=\d)/, '');
  const fracPart = (fracPartRaw ?? '').replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

// Exact 4-decimal BigInt comparison for NUMERIC(20,4) prices (zero floating point).
function toScaledPriceUnits(raw: string): bigint {
  const [intPartRaw = '0', fracPartRaw = ''] = raw.trim().split('.');
  const frac = fracPartRaw.slice(0, 4).padEnd(4, '0');
  return BigInt(intPartRaw) * 10_000n + BigInt(frac);
}

function comparePositiveDecimals(a: string, b: string): number {
  const diff = toScaledPriceUnits(a) - toScaledPriceUnits(b);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

function isFlashWindowActive(
  flashPriceAmount: string | null,
  flashStartsAt: Date | string | null,
  flashEndsAt: Date | string | null,
  nowMs: number,
): boolean {
  if (!flashPriceAmount || !flashStartsAt || !flashEndsAt) return false;
  const startMs = new Date(flashStartsAt).getTime();
  const endMs = new Date(flashEndsAt).getTime();
  return Number.isFinite(startMs) && Number.isFinite(endMs) && nowMs >= startMs && nowMs <= endMs;
}

function isCatalogItemSoldOut(outOfStock: boolean, quantityCap: number | null, quantitySold: number): boolean {
  return outOfStock || (quantityCap !== null && quantitySold >= quantityCap);
}

interface CatalogItemDbRow {
  id: string;
  sort_order: number | null;
  source_kind: string;
  source_id: string | null;
  display_title: string;
  description: string | null;
  unit: string | null;
  media_file_id: string | null;
  unit_price: string;
  flash_price_amount: string | null;
  flash_starts_at: Date | string | null;
  flash_ends_at: Date | string | null;
  quantity_cap: number | null;
  quantity_sold: number;
  out_of_stock: boolean;
  currency: string;
  vat_rate: string;
  max_qty: number;
  active: boolean;
}

function mapCatalogItemRow(r: CatalogItemDbRow, nowMs: number): LandingPageCatalogItem {
  const unitPrice = normalizeDecimal(r.unit_price);
  const flashPriceAmount = r.flash_price_amount === null ? null : normalizeDecimal(r.flash_price_amount);
  const flashActive = isFlashWindowActive(flashPriceAmount, r.flash_starts_at, r.flash_ends_at, nowMs);
  const effectivePrice = flashActive && flashPriceAmount !== null ? flashPriceAmount : unitPrice;
  const remainingQuantity = r.quantity_cap === null ? null : Math.max(0, r.quantity_cap - r.quantity_sold);
  const soldOut = isCatalogItemSoldOut(r.out_of_stock, r.quantity_cap, r.quantity_sold);
  return {
    id: r.id,
    sortOrder: r.sort_order ?? 0,
    sourceKind: r.source_kind as LandingPageCatalogSourceKind,
    sourceId: r.source_id,
    displayTitle: r.display_title,
    description: r.description,
    unit: r.unit,
    mediaFileId: r.media_file_id,
    unitPrice,
    flashPriceAmount,
    flashStartsAt: isoOrNull(r.flash_starts_at),
    flashEndsAt: isoOrNull(r.flash_ends_at),
    flashActive,
    effectivePrice,
    quantityCap: r.quantity_cap,
    quantitySold: r.quantity_sold,
    remainingQuantity,
    outOfStock: r.out_of_stock,
    soldOut,
    currency: r.currency,
    vatRate: r.vat_rate as LandingPageCatalogVatRate,
    maxQty: r.max_qty,
    active: r.active,
  };
}

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const RESERVED_SLUGS = new Set([
  'admin',
  'api',
  'app',
  'auth',
  'bio',
  'book',
  'crove',
  'help',
  'login',
  'ludy',
  'new',
  'privacy',
  'settings',
  'signup',
  'support',
  'terms',
]);

function requireHumanUser(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp ||
    ctx.actor.extension ||
    ctx.actor.bot ||
    ctx.agent ||
    ctx.memberVy ||
    ctx.memberBriefing
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên ứng dụng mới thực hiện được việc này');
  }
  return ctx.actor.userId;
}

function assertSlugAllowed(slug: string): void {
  if (RESERVED_SLUGS.has(slug)) {
    throw new DomainError('LANDING_PAGE_SLUG_RESERVED', 422, 'Địa chỉ này được hệ thống sử dụng, vui lòng chọn tên khác', { slug });
  }
}

const MAX_HERO_IMAGE_BYTES = 10 * 1024 * 1024;

async function assertHeroImage(ctx: CommandContext, heroFileId: string | null | undefined): Promise<void> {
  if (!heroFileId) return;
  const file = await ctx.trx
    .selectFrom('ludy_kernel.file')
    .select(['content_type', 'size_bytes'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', heroFileId)
    .where('source', '=', 'social')
    .executeTakeFirst();
  if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.content_type)) {
    throw new DomainError('MEDIA_NOT_FOUND', 404, 'Không tìm thấy ảnh này trong thư viện');
  }
  if (Number(file.size_bytes) > MAX_HERO_IMAGE_BYTES) {
    throw new DomainError('MEDIA_TOO_LARGE', 422, 'Ảnh bìa vượt quá dung lượng tối đa 10 MB');
  }
}

function parseBenefits(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim())
    .slice(0, 8);
}

function parseFaqs(raw: unknown): LandingPageFaq[] {
  if (!Array.isArray(raw)) return [];
  const out: LandingPageFaq[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const q = (item as { question?: unknown }).question;
    const a = (item as { answer?: unknown }).answer;
    if (typeof q === 'string' && typeof a === 'string' && q.trim() !== '' && a.trim() !== '') {
      out.push({ question: q.trim(), answer: a.trim() });
    }
    if (out.length >= 8) break;
  }
  return out;
}

function parseFormFields(raw: unknown): LandingPageFormFields {
  const valid = new Set(['required', 'optional', 'hidden']);
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const mode = (key: keyof LandingPageFormFields) => {
    const val = src[key];
    return typeof val === 'string' && valid.has(val) ? (val as LandingPageFormFields[typeof key]) : LANDING_PAGE_DEFAULT_FORM_FIELDS[key];
  };
  const parsed: LandingPageFormFields = {
    name: mode('name'),
    email: mode('email'),
    phone: mode('phone'),
    company: mode('company'),
    note: mode('note'),
  };
  if (parsed.phone === 'hidden' && parsed.email === 'hidden') {
    parsed.phone = 'required';
  }
  return parsed;
}

interface PageCounts {
  submissionCount: number;
  orderCount: number;
  dealCount: number;
  emailEnrolledCount: number;
  catalogItemCount: number;
}

async function loadPageCounts(ctx: Pick<QueryContext, 'trx' | 'orgId'>, pageIds: readonly string[]): Promise<Map<string, PageCounts>> {
  const counts = new Map<string, PageCounts>();
  if (pageIds.length === 0) return counts;
  const [subRes, catRes] = await Promise.all([
    sql<{ page_id: string; submissions: string; orders: string; deals: string; enrolled: string }>`
      SELECT
        page_id,
        pg_catalog.count(*)::text AS submissions,
        pg_catalog.count(sales_order_id)::text AS orders,
        pg_catalog.count(deal_id)::text AS deals,
        pg_catalog.count(email_enrollment_id)::text AS enrolled
      FROM ludy_social.landing_page_submission
      WHERE org_id = ${ctx.orgId}::uuid
        AND page_id = ANY(${pageIds}::uuid[])
      GROUP BY page_id
    `.execute(ctx.trx),
    sql<{ page_id: string; items: string }>`
      SELECT
        page_id,
        pg_catalog.count(*)::text AS items
      FROM ludy_social.landing_page_catalog_item
      WHERE org_id = ${ctx.orgId}::uuid
        AND page_id = ANY(${pageIds}::uuid[])
        AND archived_at IS NULL
      GROUP BY page_id
    `.execute(ctx.trx),
  ]);
  for (const r of subRes.rows) {
    counts.set(r.page_id, {
      submissionCount: Number(r.submissions),
      orderCount: Number(r.orders),
      dealCount: Number(r.deals),
      emailEnrolledCount: Number(r.enrolled),
      catalogItemCount: 0,
    });
  }
  for (const r of catRes.rows) {
    const existing = counts.get(r.page_id) ?? {
      submissionCount: 0,
      orderCount: 0,
      dealCount: 0,
      emailEnrolledCount: 0,
      catalogItemCount: 0,
    };
    existing.catalogItemCount = Number(r.items);
    counts.set(r.page_id, existing);
  }
  return counts;
}

async function loadCatalogItems(ctx: Pick<QueryContext, 'trx' | 'orgId'>, pageId: string, nowMs: number = Date.now()): Promise<LandingPageCatalogItem[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_social.landing_page_catalog_item')
    .select([
      'id',
      'sort_order',
      'source_kind',
      'source_id',
      'display_title',
      'description',
      'unit',
      'media_file_id',
      'unit_price',
      'flash_price_amount',
      'flash_starts_at',
      'flash_ends_at',
      'quantity_cap',
      'quantity_sold',
      'out_of_stock',
      'currency',
      'vat_rate',
      'max_qty',
      'active',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('page_id', '=', pageId)
    .where('archived_at', 'is', null)
    .orderBy('sort_order', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.map((r) => mapCatalogItemRow(r, nowMs));
}

const isoOrNull = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());

async function loadPageDetail(ctx: Pick<QueryContext, 'trx' | 'orgId'>, id: string): Promise<LandingPageDetail> {
  const row = await ctx.trx
    .selectFrom('ludy_social.landing_page')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');
  const [countsMap, catalogItems] = await Promise.all([loadPageCounts(ctx, [row.id]), loadCatalogItems(ctx, row.id)]);
  const counts = countsMap.get(row.id) ?? {
    submissionCount: 0,
    orderCount: 0,
    dealCount: 0,
    emailEnrolledCount: 0,
    catalogItemCount: catalogItems.length,
  };
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    status: row.status as LandingPageStatus,
    headline: row.headline,
    subheadline: row.subheadline,
    heroFileId: row.hero_file_id,
    accent: row.accent as LandingPageAccent,
    benefits: parseBenefits(row.benefits),
    offerTitle: row.offer_title,
    offerHighlight: row.offer_highlight,
    offerNote: row.offer_note,
    faqs: parseFaqs(row.faqs),
    ctaLabel: row.cta_label,
    thankYouMessage: row.thank_you_message,
    formFields: parseFormFields(row.form_fields),
    pipelineId: row.pipeline_id,
    stageId: row.stage_id,
    sourceTag: row.source_tag,
    emailSequenceId: row.email_sequence_id,
    emailConsentLabel: row.email_consent_label,
    webChatEnabled: row.web_chat_enabled,
    allowPromoCode: row.allow_promo_code,
    catalogEnabled: row.catalog_enabled,
    checkoutCtaLabel: row.checkout_cta_label,
    showTestimonials: row.show_testimonials,
    testimonialIds: Array.isArray(row.testimonial_ids) ? row.testimonial_ids : [],
    tainted: row.tainted,
    publishedAt: isoOrNull(row.published_at),
    archivedAt: isoOrNull(row.archived_at),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    catalogItems,
    ...counts,
  };
}

function assertFormFieldsConsistent(formFields: LandingPageFormFields, emailSequenceId: string | null): void {
  if (emailSequenceId !== null && formFields.email === 'hidden') {
    throw new DomainError(
      'VALIDATION',
      422,
      'Không thể ẩn trường Email khi trang đang gắn chuỗi email tự động',
    );
  }
}

export const landingPageCreate = defineCommand({
  name: 'social.landing_page.create',
  input: zLandingPageCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<LandingPageDetail> => {
    const userId = requireHumanUser(ctx);
    assertSlugAllowed(input.slug);
    assertFormFieldsConsistent(
      input.formFields ?? LANDING_PAGE_DEFAULT_FORM_FIELDS,
      input.emailSequenceId ?? null,
    );
    await assertHeroImage(ctx, input.heroFileId);

    const row = await ctx.trx
      .insertInto('ludy_social.landing_page')
      .values({
        org_id: ctx.orgId,
        slug: input.slug,
        title: input.title,
        status: 'draft',
        headline: input.headline,
        subheadline: input.subheadline || null,
        hero_file_id: input.heroFileId ?? null,
        accent: input.accent ?? 'brand',
        benefits: JSON.stringify(input.benefits ?? []),
        offer_title: input.offerTitle || null,
        offer_highlight: input.offerHighlight || null,
        offer_note: input.offerNote || null,
        faqs: JSON.stringify(input.faqs ?? []),
        cta_label: input.ctaLabel ?? 'Đăng ký nhận tư vấn',
        thank_you_message: input.thankYouMessage || null,
        form_fields: JSON.stringify(input.formFields ?? LANDING_PAGE_DEFAULT_FORM_FIELDS),
        pipeline_id: input.pipelineId ?? null,
        stage_id: input.stageId ?? null,
        source_tag: input.sourceTag || null,
        email_sequence_id: input.emailSequenceId ?? null,
        email_consent_label: input.emailConsentLabel || null,
        web_chat_enabled: input.webChatEnabled ?? true,
        allow_promo_code: input.allowPromoCode ?? false,
        catalog_enabled: input.catalogEnabled ?? false,
        checkout_cta_label: input.checkoutCtaLabel || null,
        show_testimonials: input.showTestimonials ?? true,
        testimonial_ids: input.testimonialIds ?? [],
        tainted: input.tainted ?? false,
        created_by: userId,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        const constraint = (error as { constraint?: string }).constraint;
        if (constraint === 'landing_page_slug_uq' || constraint === 'landing_page_slug_tombstone_slug_uq') {
          throw new DomainError('LANDING_PAGE_SLUG_TAKEN', 409, 'Địa chỉ này đã có trang khác dùng', { slug: input.slug });
        }
        throw error;
      });

    ctx.audit({ page_id: row.id, slug: input.slug, tainted: input.tainted ?? false });
    return loadPageDetail(ctx, row.id);
  },
});

export const landingPageUpdate = defineCommand({
  name: 'social.landing_page.update',
  input: zLandingPageUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<LandingPageDetail> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select(['id', 'slug', 'status', 'form_fields', 'email_sequence_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');

    if (existing.status === 'published' && input.tainted === true) {
      throw new DomainError(
        'LANDING_PAGE_TAINTED_PUBLISH_REQUIRED',
        409,
        'Nội dung do AI soạn trên trang đang công khai cần được bạn kiểm tra và bấm Duyệt & xuất bản thay vì lưu trực tiếp',
      );
    }

    if (input.slug !== undefined) assertSlugAllowed(input.slug);
    const nextFormFields = input.formFields !== undefined ? input.formFields : parseFormFields(existing.form_fields);
    const nextEmailSequenceId =
      input.emailSequenceId !== undefined ? input.emailSequenceId : existing.email_sequence_id;
    assertFormFieldsConsistent(nextFormFields, nextEmailSequenceId);
    if (input.heroFileId !== undefined) await assertHeroImage(ctx, input.heroFileId);

    const patch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: ctx.now,
    };
    if (input.slug !== undefined) patch.slug = input.slug;
    if (input.title !== undefined) patch.title = input.title;
    if (input.headline !== undefined) patch.headline = input.headline;
    if (input.subheadline !== undefined) patch.subheadline = input.subheadline || null;
    if (input.heroFileId !== undefined) patch.hero_file_id = input.heroFileId;
    if (input.accent !== undefined) patch.accent = input.accent;
    if (input.benefits !== undefined) patch.benefits = JSON.stringify(input.benefits);
    if (input.offerTitle !== undefined) patch.offer_title = input.offerTitle || null;
    if (input.offerHighlight !== undefined) patch.offer_highlight = input.offerHighlight || null;
    if (input.offerNote !== undefined) patch.offer_note = input.offerNote || null;
    if (input.faqs !== undefined) patch.faqs = JSON.stringify(input.faqs);
    if (input.ctaLabel !== undefined) patch.cta_label = input.ctaLabel;
    if (input.thankYouMessage !== undefined) patch.thank_you_message = input.thankYouMessage || null;
    if (input.formFields !== undefined) patch.form_fields = JSON.stringify(input.formFields);
    if (input.pipelineId !== undefined) patch.pipeline_id = input.pipelineId;
    if (input.stageId !== undefined) patch.stage_id = input.stageId;
    if (input.sourceTag !== undefined) patch.source_tag = input.sourceTag || null;
    if (input.emailSequenceId !== undefined) patch.email_sequence_id = input.emailSequenceId;
    if (input.emailConsentLabel !== undefined) patch.email_consent_label = input.emailConsentLabel || null;
    if (input.webChatEnabled !== undefined) patch.web_chat_enabled = input.webChatEnabled;
    if (input.allowPromoCode !== undefined) patch.allow_promo_code = input.allowPromoCode;
    if (input.catalogEnabled !== undefined) patch.catalog_enabled = input.catalogEnabled;
    if (input.checkoutCtaLabel !== undefined) patch.checkout_cta_label = input.checkoutCtaLabel || null;
    if (input.showTestimonials !== undefined) patch.show_testimonials = input.showTestimonials;
    if (input.testimonialIds !== undefined) patch.testimonial_ids = input.testimonialIds;
    if (input.tainted !== undefined) patch.tainted = input.tainted;

    if (input.catalogItems !== undefined) {
      await replaceCatalogItemsInTrx(ctx, { pageId: input.id, items: input.catalogItems, userId });
    }

    await ctx.trx
      .updateTable('ludy_social.landing_page')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute()
      .catch((error: unknown) => {
        const constraint = (error as { constraint?: string }).constraint;
        if (constraint === 'landing_page_slug_uq' || constraint === 'landing_page_slug_tombstone_slug_uq') {
          throw new DomainError('LANDING_PAGE_SLUG_TAKEN', 409, 'Địa chỉ này đã có trang khác dùng', { slug: input.slug ?? existing.slug });
        }
        throw error;
      });

    ctx.audit({
      page_id: input.id,
      slug: input.slug ?? existing.slug,
      status: existing.status,
      ...(input.catalogItems !== undefined ? { item_count: input.catalogItems.length } : {}),
      ...(input.catalogEnabled !== undefined ? { catalog_enabled: input.catalogEnabled } : {}),
    });
    return loadPageDetail(ctx, input.id);
  },
});

export const landingPagePublish = defineCommand({
  name: 'social.landing_page.publish',
  input: zLandingPagePublishInput,
  // Human-only gate: publishes the page to public /p/<slug> or reverts to draft. Uy can never invoke this.
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<LandingPageDetail> => {
    const userId = requireHumanUser(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_social.landing_page:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select(['id', 'slug', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');

    if (input.publish) {
      if (existing.status !== 'published') {
        const { rows } = await sql<{ total: string }>`
          SELECT pg_catalog.count(*)::text AS total
          FROM ludy_social.landing_page
          WHERE org_id = ${ctx.orgId}::uuid
            AND status = 'published'
            AND id <> ${input.id}::uuid
        `.execute(ctx.trx);
        if (Number(rows[0]?.total ?? '0') >= LANDING_PAGE_MAX_PUBLISHED) {
          throw new DomainError(
            'LANDING_PAGE_LIMIT_REACHED',
            409,
            `Mỗi tổ chức chỉ có tối đa ${LANDING_PAGE_MAX_PUBLISHED} trang đích đang xuất bản. Hãy gỡ hoặc lưu trữ bớt trang cũ.`,
            { limit: LANDING_PAGE_MAX_PUBLISHED },
          );
        }
      }
      await ctx.trx
        .updateTable('ludy_social.landing_page')
        .set({
          status: 'published',
          published_at: ctx.now,
          published_by: userId,
          archived_at: null,
          tainted: false,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_social.landing_page')
        .set({
          status: 'draft',
          archived_at: null,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .execute();
    }

    ctx.audit({ page_id: input.id, slug: existing.slug, publish: input.publish });
    return loadPageDetail(ctx, input.id);
  },
});

export const landingPageArchive = defineCommand({
  name: 'social.landing_page.archive',
  input: zLandingPageArchiveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<LandingPageDetail> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select(['id', 'slug'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');

    await ctx.trx
      .updateTable('ludy_social.landing_page')
      .set({
        status: 'archived',
        archived_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();

    ctx.audit({ page_id: input.id, slug: existing.slug });
    return loadPageDetail(ctx, input.id);
  },
});

export const landingPageDelete = defineCommand({
  name: 'social.landing_page.delete',
  input: zLandingPageDeleteInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<{ id: string; deleted: true }> => {
    requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select(['id', 'slug', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');
    if (existing.status === 'published') {
      throw new DomainError(
        'LANDING_PAGE_DELETE_PUBLISHED',
        409,
        'Trang đang công khai cần được lưu trữ thay vì xóa để giữ lịch sử đồng ý và chuyển đổi',
      );
    }
    const anySubmission = await ctx.trx
      .selectFrom('ludy_social.landing_page_submission')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('page_id', '=', input.id)
      .limit(1)
      .executeTakeFirst();
    if (anySubmission) {
      throw new DomainError(
        'LANDING_PAGE_HAS_SUBMISSIONS',
        409,
        'Trang đã có lượt đăng ký cần được lưu trữ thay vì xóa để giữ bằng chứng đồng ý PDPL và nguồn UTM',
      );
    }
    if (ctx.installed('crm')) {
      try {
        const activeWaitlist = await ctx.query<RestockWaitlistListResult>('crm.restock_waitlist.list', {
          pageId: input.id,
          limit: 1,
        });
        const hasWaitlist =
          (activeWaitlist.status === 'ok' && activeWaitlist.value.items.length > 0) ||
          (await (async () => {
            const erasedWaitlist = await ctx.query<RestockWaitlistListResult>('crm.restock_waitlist.list', {
              pageId: input.id,
              status: 'erased',
              limit: 1,
            });
            return erasedWaitlist.status === 'ok' && erasedWaitlist.value.items.length > 0;
          })());
        if (hasWaitlist) {
          throw new DomainError(
            'LANDING_PAGE_HAS_SUBMISSIONS',
            409,
            'Trang đã có khách đăng ký chờ báo có hàng cần được lưu trữ thay vì xóa để giữ bằng chứng đồng ý PDPL',
          );
        }
      } catch (error) {
        if (!isModuleOffError(error)) throw error;
      }
    }

    let deleted: { id: string; slug: string } | undefined;
    try {
      deleted = await ctx.trx
        .deleteFrom('ludy_social.landing_page')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning(['id', 'slug'])
        .executeTakeFirst();
    } catch (error) {
      if ((error as { code?: string }).code === '23503') {
        throw new DomainError(
          'LANDING_PAGE_HAS_SUBMISSIONS',
          409,
          'Trang đã có khách đăng ký chờ báo có hàng cần được lưu trữ thay vì xóa để giữ bằng chứng đồng ý PDPL',
        );
      }
      throw error;
    }
    if (!deleted) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');

    ctx.audit({ page_id: deleted.id, slug: deleted.slug });
    return { id: deleted.id, deleted: true };
  },
});

export const landingPageSubmissionLink = defineCommand({
  name: 'social.landing_page.submission_link',
  input: zLandingPageSubmissionLinkInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ linked: boolean; emailEnrollmentId: string | null }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page_submission')
      .select(['id', 'email_enrollment_id', 'status', 'sales_order_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.submissionId)
      .forUpdate()
      .executeTakeFirst();
    const existingEnrollmentId = existing?.email_enrollment_id ?? null;

    const patch: Record<string, unknown> = {};
    // A checkout already linked to its order stays processed when a later follow-up step runs out of retries.
    const keepsProcessed = input.status === 'failed' && existing?.status === 'processed' && existing.sales_order_id !== null;
    if (input.status !== undefined && !keepsProcessed) patch.status = input.status;
    if (input.conversationId !== undefined) patch.conversation_id = input.conversationId;
    if (input.partyId !== undefined) patch.party_id = input.partyId;
    if (input.dealId !== undefined) patch.deal_id = input.dealId;
    if (input.salesOrderId !== undefined) patch.sales_order_id = input.salesOrderId;
    if (input.emailContactPointId !== undefined) patch.email_contact_point_id = input.emailContactPointId;
    if (input.emailEnrollmentId !== undefined && input.emailEnrollmentId !== null && existingEnrollmentId === null) {
      patch.email_enrollment_id = input.emailEnrollmentId;
    }

    if (existing && Object.keys(patch).length > 0) {
      await ctx.trx
        .updateTable('ludy_social.landing_page_submission')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.submissionId)
        .execute();
    }

    const finalEnrollmentId =
      existingEnrollmentId ?? (input.emailEnrollmentId !== undefined ? input.emailEnrollmentId : null);

    ctx.audit({
      submission_id: input.submissionId,
      status: keepsProcessed ? 'processed' : (input.status ?? null),
      conversation_id: input.conversationId ?? null,
      deal_id: input.dealId ?? null,
      email_contact_point_id: input.emailContactPointId ?? null,
      email_enrollment_id: finalEnrollmentId,
    });
    return { linked: existing !== undefined, emailEnrollmentId: finalEnrollmentId };
  },
});

const isModuleOffError = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED');

const CATALOG_VAT_SET = new Set<string>(LANDING_PAGE_CATALOG_VAT_RATES);

function normalizeCatalogVat(raw: string | null | undefined): LandingPageCatalogVatRate {
  if (!raw) return '0%';
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'exempt' || trimmed === 'kct' || trimmed === 'kkknt') return 'exempt';
  const withPct = trimmed.endsWith('%') ? trimmed : `${trimmed}%`;
  return CATALOG_VAT_SET.has(withPct) ? (withPct as LandingPageCatalogVatRate) : '0%';
}

// Checks every media image, quote preset, stock item and currency of a catalog, then replaces the page's items.
// The caller holds the page row lock; any refusal rolls back the whole command.
async function replaceCatalogItemsInTrx(
  ctx: CommandContext,
  input: { pageId: string; items: readonly LandingPageCatalogItemInput[]; userId: string },
): Promise<void> {
  const { userId } = input;
  const mediaIds = [...new Set(input.items.map((item) => item.mediaFileId).filter((id): id is string => Boolean(id)))];
  for (const fileId of mediaIds) {
    await assertHeroImage(ctx, fileId);
  }

  const presetIds = [...new Set(input.items.filter((i) => i.sourceKind === 'quote_preset' && i.sourceId).map((i) => (i.sourceId as string).toLowerCase()))];
  if (presetIds.length > 0) {
    let lookup: Awaited<ReturnType<CommandContext['query']>>;
    try {
      lookup = await ctx.query<QuotePreset[]>('crm.quote_preset.list', {
        includeArchived: true,
        ids: presetIds,
        limit: presetIds.length,
      });
    } catch (error) {
      if (isModuleOffError(error)) {
        throw new DomainError('CATALOG_SOURCE_UNAVAILABLE', 422, 'Mô-đun CRM đang tắt nên chưa thể gắn mẫu báo giá vào danh mục bán hàng');
      }
      throw error;
    }
    if (lookup.status !== 'ok') {
      throw new DomainError('CATALOG_SOURCE_UNAVAILABLE', 422, 'Mô-đun CRM chưa sẵn sàng nên chưa thể gắn mẫu báo giá');
    }
    const validSet = new Set((lookup.value as QuotePreset[]).map((p) => p.id.toLowerCase()));
    for (const id of presetIds) {
      if (!validSet.has(id)) {
        throw new DomainError('CATALOG_SOURCE_NOT_FOUND', 404, 'Không tìm thấy mẫu báo giá được chọn trong doanh nghiệp');
      }
    }
  }

  const stockIds = [...new Set(input.items.filter((i) => i.sourceKind === 'stock_item' && i.sourceId).map((i) => (i.sourceId as string).toLowerCase()))];
  if (stockIds.length > 0) {
    let lookup: Awaited<ReturnType<CommandContext['query']>>;
    try {
      lookup = await ctx.query<StockItem[]>('finance.stock_item.list', { includeInactive: false, ids: stockIds });
    } catch (error) {
      if (isModuleOffError(error)) {
        throw new DomainError('CATALOG_SOURCE_UNAVAILABLE', 422, 'Mô-đun Kế toán đang tắt nên chưa thể gắn mặt hàng kho vào danh mục bán hàng');
      }
      throw error;
    }
    if (lookup.status !== 'ok') {
      throw new DomainError('CATALOG_SOURCE_UNAVAILABLE', 422, 'Mô-đun Kế toán chưa sẵn sàng nên chưa thể gắn mặt hàng kho');
    }
    const validSet = new Set((lookup.value as StockItem[]).filter((s) => s.active).map((s) => s.id.toLowerCase()));
    for (const id of stockIds) {
      if (!validSet.has(id)) {
        throw new DomainError('CATALOG_SOURCE_NOT_FOUND', 404, 'Mặt hàng kho được chọn không tồn tại hoặc đã ngừng hoạt động');
      }
    }
  }

  const currencies = [...new Set(input.items.map((item) => item.currency))];
  if (currencies.length > 0) {
    const validCurrencies = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select('code')
      .where('code', 'in', currencies)
      .execute();
    const validSet = new Set(validCurrencies.map((c) => c.code));
    for (const code of currencies) {
      if (!validSet.has(code)) {
        throw new DomainError('INVALID_CURRENCY', 422, 'Đơn vị tiền tệ không được hỗ trợ');
      }
    }
  }

  for (const item of input.items) {
    if (item.flashPriceAmount != null) {
      if (comparePositiveDecimals(item.flashPriceAmount, item.unitPrice) >= 0) {
        throw new DomainError('FLASH_PRICE_INVALID', 422, 'Giá Flash Sale phải nhỏ hơn giá bán gốc');
      }
    }
  }

  // Lock existing live (non-archived) catalog items in deterministic UUID order and upsert in place so
  // existing IDs, `quantity_sold` counters, and restock waitlist links are preserved across catalog edits (#12849).
  const ownedRows = await ctx.trx
    .selectFrom('ludy_social.landing_page_catalog_item')
    .select(['id', 'quantity_cap', 'quantity_sold', 'out_of_stock', 'active'])
    .where('org_id', '=', ctx.orgId)
    .where('page_id', '=', input.pageId)
    .where('archived_at', 'is', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  const ownedById = new Map(ownedRows.map((r) => [r.id, r]));
  const reusedIds = new Set<string>();
  const restockedItemIds: string[] = [];

  const seenInputIds = new Set<string>();
  for (const item of input.items) {
    if (item.id) {
      if (seenInputIds.has(item.id)) {
        throw new DomainError('VALIDATION', 422, 'Danh sách sản phẩm có mã mục trùng lặp');
      }
      seenInputIds.add(item.id);
    }
    if (item.id && ownedById.has(item.id) && !reusedIds.has(item.id)) {
      const existing = ownedById.get(item.id)!;
      if (item.quantityCap != null && item.quantityCap < existing.quantity_sold) {
        throw new DomainError(
          'QUANTITY_CAP_BELOW_SOLD',
          422,
          'Giới hạn số lượng không thể nhỏ hơn số lượng đã bán',
          { catalogItemId: existing.id, quantitySold: existing.quantity_sold },
        );
      }
      reusedIds.add(existing.id);
    }
  }

  const archiveRemovedRow = async (catalogItemId: string) => {
    await ctx.trx
      .updateTable('ludy_social.landing_page_catalog_item')
      .set({
        archived_at: ctx.now,
        active: false,
        sort_order: null,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', catalogItemId)
      .execute();
  };

  const removedRows = ownedRows.filter((r) => !reusedIds.has(r.id));
  const waitlistItemIds = new Set<string>();
  const candidateRemoved = removedRows.filter((r) => r.quantity_sold === 0 && !r.out_of_stock);
  if (candidateRemoved.length > 0 && ctx.installed('crm')) {
    try {
      for (const candidate of candidateRemoved) {
        const wl = await ctx.query<RestockWaitlistListResult>('crm.restock_waitlist.list', {
          catalogItemId: candidate.id,
          limit: 1,
        });
        if (wl.status === 'ok' && wl.value.items.length > 0) {
          waitlistItemIds.add(candidate.id);
        }
      }
    } catch (error) {
      if (!isModuleOffError(error)) throw error;
    }
  }
  for (const removed of removedRows) {
    // Archive removed items that already have sales, are marked out-of-stock, or have restock waitlist history
    // so historical order and waitlist references stay intact without cross-module SQL FKs and without
    // permanently consuming the 12-item live catalog limit (#12849).
    if (removed.quantity_sold > 0 || removed.out_of_stock || waitlistItemIds.has(removed.id)) {
      await archiveRemovedRow(removed.id);
      continue;
    }
    await ctx.trx
      .deleteFrom('ludy_social.landing_page_catalog_item')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', removed.id)
      .execute();
  }

  const assignedReused = new Set<string>();
  for (let idx = 0; idx < input.items.length; idx++) {
    const item = input.items[idx]!;
    const keepId = item.id && ownedById.has(item.id) && !assignedReused.has(item.id) ? item.id : undefined;
    const flashPrice = item.flashPriceAmount != null ? normalizeDecimal(item.flashPriceAmount) : null;
    const flashStartsAt = flashPrice !== null && item.flashStartsAt ? new Date(item.flashStartsAt) : null;
    const flashEndsAt = flashPrice !== null && item.flashEndsAt ? new Date(item.flashEndsAt) : null;
    const nextCap = item.quantityCap ?? null;
    const nextOutOfStock = item.outOfStock ?? false;

    if (keepId) {
      assignedReused.add(keepId);
      const existing = ownedById.get(keepId)!;
      const wasSoldOut = isCatalogItemSoldOut(existing.out_of_stock, existing.quantity_cap, existing.quantity_sold);
      const nowSoldOut = isCatalogItemSoldOut(nextOutOfStock, nextCap, existing.quantity_sold);
      await ctx.trx
        .updateTable('ludy_social.landing_page_catalog_item')
        .set({
          sort_order: idx,
          source_kind: item.sourceKind,
          source_id: item.sourceKind === 'custom' ? null : (item.sourceId ?? null),
          display_title: item.displayTitle,
          description: item.description || null,
          unit: item.unit || null,
          media_file_id: item.mediaFileId ?? null,
          unit_price: normalizeDecimal(item.unitPrice),
          flash_price_amount: flashPrice,
          flash_starts_at: flashStartsAt,
          flash_ends_at: flashEndsAt,
          quantity_cap: nextCap,
          out_of_stock: nextOutOfStock,
          currency: item.currency,
          vat_rate: item.vatRate,
          max_qty: item.maxQty,
          active: item.active,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', keepId)
        .execute();
      if (wasSoldOut && !nowSoldOut && item.active) {
        restockedItemIds.push(keepId);
      }
    } else {
      await ctx.trx
        .insertInto('ludy_social.landing_page_catalog_item')
        .values({
          org_id: ctx.orgId,
          page_id: input.pageId,
          sort_order: idx,
          source_kind: item.sourceKind,
          source_id: item.sourceKind === 'custom' ? null : (item.sourceId ?? null),
          display_title: item.displayTitle,
          description: item.description || null,
          unit: item.unit || null,
          media_file_id: item.mediaFileId ?? null,
          unit_price: normalizeDecimal(item.unitPrice),
          flash_price_amount: flashPrice,
          flash_starts_at: flashStartsAt,
          flash_ends_at: flashEndsAt,
          quantity_cap: nextCap,
          quantity_sold: 0,
          out_of_stock: nextOutOfStock,
          archived_at: null,
          currency: item.currency,
          vat_rate: item.vatRate,
          max_qty: item.maxQty,
          active: item.active,
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }
  }

  const restockedOn = vietnamDate(ctx.now.toISOString());
  for (const catalogItemId of restockedItemIds) {
    await ctx.emit('social.catalog_item.restocked', {
      pageId: input.pageId,
      catalogItemId,
      restockedOn,
    });
  }
}

// Replaces the ordered mini-catalog items (0..12) attached to a Landing Page (#12504, Wave G1).
// Validates every media image in ludy_kernel.file and every quote_preset / stock_item reference
// through cross-module queries (zero cross-module SQL). Works 100% with AI off.
export const landingPageCatalogSave = defineCommand({
  name: 'social.landing_page.catalog_save',
  input: zLandingPageCatalogSaveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'social.landing_page', id: input.pageId }),
  handler: async (ctx, input): Promise<LandingPageDetail> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page')
      .select(['id', 'slug'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.pageId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích này');

    await replaceCatalogItemsInTrx(ctx, { pageId: input.pageId, items: input.items, userId });

    const pagePatch: Record<string, unknown> = {
      updated_by: userId,
      updated_at: ctx.now,
    };
    if (input.catalogEnabled !== undefined) pagePatch.catalog_enabled = input.catalogEnabled;
    if (input.checkoutCtaLabel !== undefined) pagePatch.checkout_cta_label = input.checkoutCtaLabel || null;
    await ctx.trx
      .updateTable('ludy_social.landing_page')
      .set(pagePatch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.pageId)
      .execute();

    ctx.audit({
      page_id: input.pageId,
      slug: existing.slug,
      item_count: input.items.length,
      catalog_enabled: input.catalogEnabled ?? null,
    });
    return loadPageDetail(ctx, input.pageId);
  },
});

// Lists active CRM quote presets and Finance stock items for the Landing Page mini-catalog picker (#12504).
export const landingPageCatalogSources = defineQuery({
  name: 'social.landing_page.catalog_sources',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<LandingPageCatalogSourcesOutput> => {
    let crmEnabled = false;
    let financeEnabled = false;
    const presets: LandingPageCatalogSourceItem[] = [];
    const stockItems: LandingPageCatalogSourceItem[] = [];

    const orgRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const baseCurrency = orgRow?.base_currency ?? 'VND';

    if (ctx.installed('crm')) {
      try {
        const res = await ctx.query<QuotePreset[]>('crm.quote_preset.list', { includeArchived: false, limit: 100 });
        if (res.status === 'ok') {
          crmEnabled = true;
          for (const preset of res.value) {
            presets.push({
              sourceKind: 'quote_preset',
              sourceId: preset.id,
              displayTitle: preset.name.slice(0, 160),
              description: preset.description ? preset.description.slice(0, 400) : null,
              unit: preset.unit ? preset.unit.slice(0, 30) : null,
              unitPrice: normalizeDecimal(preset.unitPrice),
              currency: baseCurrency,
              vatRate: normalizeCatalogVat(preset.vatRate),
              sku: null,
            });
          }
        }
      } catch (error) {
        if (!isModuleOffError(error)) throw error;
      }
    }

    if (ctx.installed('finance')) {
      try {
        const res = await ctx.query<StockItem[]>('finance.stock_item.list', { includeInactive: false, limit: 100 });
        if (res.status === 'ok') {
          financeEnabled = true;
          for (const item of res.value) {
            if (!item.active) continue;
            stockItems.push({
              sourceKind: 'stock_item',
              sourceId: item.id,
              displayTitle: item.name.slice(0, 160),
              description: null,
              unit: item.unit ? item.unit.slice(0, 30) : null,
              unitPrice: null,
              currency: baseCurrency,
              vatRate: '0%',
              sku: item.code,
            });
          }
        }
      } catch (error) {
        if (!isModuleOffError(error)) throw error;
      }
    }

    return { crmEnabled, financeEnabled, presets, stockItems };
  },
});

export const landingPageList = defineQuery({
  name: 'social.landing_page.list',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<{ pages: LandingPageSummary[]; publishedCount: number; publishedLimit: number }> => {
    const [rows, publishedCountRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_social.landing_page')
        .select([
          'id',
          'slug',
          'title',
          'status',
          'headline',
          'accent',
          'pipeline_id',
          'stage_id',
          'source_tag',
          'email_sequence_id',
          'web_chat_enabled',
          'allow_promo_code',
          'catalog_enabled',
          'checkout_cta_label',
          'show_testimonials',
          'tainted',
          'published_at',
          'archived_at',
          'updated_at',
          'created_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .orderBy(sql`CASE WHEN status = 'published' THEN 0 ELSE 1 END`, 'asc')
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(200)
        .execute(),
      sql<{ total: string }>`
        SELECT pg_catalog.count(*)::text AS total
        FROM ludy_social.landing_page
        WHERE org_id = ${ctx.orgId}::uuid
          AND status = 'published'
      `.execute(ctx.trx),
    ]);

    const countsByPage = await loadPageCounts(
      ctx,
      rows.map((r) => r.id),
    );
    const publishedCount = Number(publishedCountRes.rows[0]?.total ?? '0');
    const pages: LandingPageSummary[] = rows.map((row) => {
      const counts = countsByPage.get(row.id) ?? {
        submissionCount: 0,
        orderCount: 0,
        dealCount: 0,
        emailEnrolledCount: 0,
        catalogItemCount: 0,
      };
      return {
        id: row.id,
        slug: row.slug,
        title: row.title,
        status: row.status as LandingPageStatus,
        headline: row.headline,
        accent: row.accent as LandingPageAccent,
        pipelineId: row.pipeline_id,
        stageId: row.stage_id,
        sourceTag: row.source_tag,
        emailSequenceId: row.email_sequence_id,
        webChatEnabled: row.web_chat_enabled,
        allowPromoCode: row.allow_promo_code,
        catalogEnabled: row.catalog_enabled,
        checkoutCtaLabel: row.checkout_cta_label,
        showTestimonials: row.show_testimonials,
        tainted: row.tainted,
        publishedAt: isoOrNull(row.published_at),
        archivedAt: isoOrNull(row.archived_at),
        updatedAt: new Date(row.updated_at).toISOString(),
        createdAt: new Date(row.created_at).toISOString(),
        ...counts,
      };
    });

    return {
      pages,
      publishedCount,
      publishedLimit: LANDING_PAGE_MAX_PUBLISHED,
    };
  },
});

export const landingPageGet = defineQuery({
  name: 'social.landing_page.get',
  input: z.strictObject({ id: zId }),
  access: ALL,
  handler: async (ctx, input): Promise<{ page: LandingPageDetail; aiStopped: boolean; aiBudgetSpent: boolean }> => {
    const page = await loadPageDetail(ctx, input.id);
    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'social'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);
    const gate = aiGateRes.rows[0];
    return {
      page,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

export const landingPageAiStatus = defineQuery({
  name: 'social.landing_page.ai_status',
  input: z.strictObject({}),
  access: ADMINS,
  handler: async (
    ctx,
  ): Promise<{
    aiStopped: boolean;
    aiBudgetSpent: boolean;
    brandVoice: { description: string; useWords: string[]; avoidWords: string[] } | null;
  }> => {
    const aiGateRes = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'social'))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);
    const gate = aiGateRes.rows[0];
    const voice = await ctx.trx
      .selectFrom('ludy_social.brand_voice')
      .select(['description', 'use_words', 'avoid_words'])
      .where('org_id', '=', ctx.orgId)
      .where('channel_connection_id', 'is', null)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return {
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
      brandVoice: voice
        ? {
            description: voice.description,
            useWords: voice.use_words,
            avoidWords: voice.avoid_words,
          }
        : null,
    };
  },
});

export const landingPageSubmissions = defineQuery({
  name: 'social.landing_page.submissions',
  input: z.strictObject({ pageId: zId, limit: z.number().int().min(1).max(100).optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<{ items: LandingPageSubmissionItem[] }> => {
    const rows = await ctx.trx
      .selectFrom('ludy_social.landing_page_submission')
      .select([
        'id',
        'page_id',
        'submission_kind',
        'status',
        'conversation_id',
        'party_id',
        'deal_id',
        'sales_order_id',
        'email_enrollment_id',
        'promo_code_id',
        'consent_version',
        'consented_at',
        'email_marketing_consent',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'utm_term',
        'referrer_host',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('page_id', '=', input.pageId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? 50)
      .execute();

    return {
      items: rows.map((r) => ({
        id: r.id,
        pageId: r.page_id,
        submissionKind: r.submission_kind as LandingPageSubmissionKind,
        status: r.status as LandingPageSubmissionStatus,
        conversationId: r.conversation_id,
        partyId: r.party_id,
        dealId: r.deal_id,
        salesOrderId: r.sales_order_id,
        emailEnrollmentId: r.email_enrollment_id,
        promoCodeId: r.promo_code_id,
        consentVersion: r.consent_version,
        consentedAt: new Date(r.consented_at).toISOString(),
        emailMarketingConsent: r.email_marketing_consent,
        utmSource: r.utm_source,
        utmMedium: r.utm_medium,
        utmCampaign: r.utm_campaign,
        utmContent: r.utm_content,
        utmTerm: r.utm_term,
        referrerHost: r.referrer_host,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  },
});

// Restocks a sold-out or limited-quantity mini-catalog item (#12849, Wave I5).
// Atomically increases quantity_cap (or removes cap) and clears out_of_stock; emits zero-PII
// `social.catalog_item.restocked` outbox event when transitioning from sold-out to in-stock.
export const landingPageCatalogRestock = defineCommand({
  name: 'social.catalog_item.restock',
  input: zLandingPageCatalogRestockInput,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  target: (input) => ({ type: 'social.landing_page', id: input.pageId }),
  handler: async (ctx, input): Promise<LandingPageCatalogRestockOutput> => {
    const userId = requireHumanUser(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.landing_page_catalog_item')
      .select([
        'id',
        'page_id',
        'sort_order',
        'source_kind',
        'source_id',
        'display_title',
        'description',
        'unit',
        'media_file_id',
        'unit_price',
        'flash_price_amount',
        'flash_starts_at',
        'flash_ends_at',
        'quantity_cap',
        'quantity_sold',
        'out_of_stock',
        'currency',
        'vat_rate',
        'max_qty',
        'active',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('page_id', '=', input.pageId)
      .where('id', '=', input.catalogItemId)
      .where('archived_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('CATALOG_ITEM_NOT_FOUND', 404, 'Không tìm thấy sản phẩm trong danh mục trang đích');
    }

    const wasSoldOut = isCatalogItemSoldOut(existing.out_of_stock, existing.quantity_cap, existing.quantity_sold);
    let nextCap: number | null = existing.quantity_cap;
    if (input.clearQuantityCap === true) {
      nextCap = null;
    } else if (input.addQuantity !== undefined) {
      const base = existing.quantity_cap !== null ? Math.max(existing.quantity_cap, existing.quantity_sold) : existing.quantity_sold;
      nextCap = Math.min(1_000_000, base + input.addQuantity);
    }
    const nextOutOfStock = input.clearOutOfStock ? false : existing.out_of_stock;
    const nowSoldOut = isCatalogItemSoldOut(nextOutOfStock, nextCap, existing.quantity_sold);

    await ctx.trx
      .updateTable('ludy_social.landing_page_catalog_item')
      .set({
        quantity_cap: nextCap,
        out_of_stock: nextOutOfStock,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const restockedEventEmitted = wasSoldOut && !nowSoldOut && existing.active;
    if (restockedEventEmitted) {
      await ctx.emit('social.catalog_item.restocked', {
        pageId: input.pageId,
        catalogItemId: existing.id,
        restockedOn: vietnamDate(ctx.now.toISOString()),
      });
    }

    ctx.audit({
      page_id: input.pageId,
      catalog_item_id: existing.id,
      was_sold_out: wasSoldOut,
      now_sold_out: nowSoldOut,
      restocked_event_emitted: restockedEventEmitted,
    });

    const updatedItem = mapCatalogItemRow(
      {
        ...existing,
        quantity_cap: nextCap,
        out_of_stock: nextOutOfStock,
      },
      ctx.now.getTime(),
    );

    return {
      item: updatedItem,
      wasSoldOut,
      nowSoldOut,
      restockedEventEmitted,
    };
  },
});

const zCatalogReleaseReservationInput = z.strictObject({
  pageId: zId,
  items: z
    .array(
      z.strictObject({
        catalogItemId: zId,
        quantity: z.number().int().min(1).max(10_000),
      }),
    )
    .min(1)
    .max(50),
});

// Releases quantity_sold reservations when an unpaid landing-page checkout order is cancelled (#12849, Wave I5).
// Invoked from crm.sales_order.cancel via ctx.run (zero cross-module SQL). Locks rows in deterministic UUID order.
export const landingPageCatalogReleaseReservation = defineCommand({
  name: 'social.catalog_item.release_reservation',
  input: zCatalogReleaseReservationInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'] as readonly MemberRole[],
  target: (input) => ({ type: 'social.landing_page', id: input.pageId }),
  handler: async (ctx, input): Promise<{ releasedCount: number }> => {
    // Strictly an internal sub-command of crm.sales_order.cancel: never callable directly via RPC.
    if (ctx.parentCommand !== 'crm.sales_order.cancel') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được hoàn suất khi hủy đơn hàng');
    }
    const byId = new Map<string, number>();
    for (const item of input.items) {
      byId.set(item.catalogItemId, (byId.get(item.catalogItemId) ?? 0) + item.quantity);
    }
    const orderedIds = [...byId.keys()].sort();
    let releasedCount = 0;
    const restockedIds: string[] = [];

    for (const catalogItemId of orderedIds) {
      const qty = byId.get(catalogItemId) ?? 0;
      if (qty <= 0) continue;
      const existing = await ctx.trx
        .selectFrom('ludy_social.landing_page_catalog_item')
        .select(['id', 'active', 'archived_at', 'out_of_stock', 'quantity_cap', 'quantity_sold'])
        .where('org_id', '=', ctx.orgId)
        .where('page_id', '=', input.pageId)
        .where('id', '=', catalogItemId)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) continue;
      const wasSoldOut = isCatalogItemSoldOut(existing.out_of_stock, existing.quantity_cap, existing.quantity_sold);
      const nextSold = Math.max(0, existing.quantity_sold - qty);
      const nowSoldOut = isCatalogItemSoldOut(existing.out_of_stock, existing.quantity_cap, nextSold);
      await ctx.trx
        .updateTable('ludy_social.landing_page_catalog_item')
        .set({
          quantity_sold: nextSold,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      releasedCount += 1;
      if (existing.active && existing.archived_at === null && wasSoldOut && !nowSoldOut) {
        restockedIds.push(existing.id);
      }
    }

    const restockedOn = vietnamDate(ctx.now.toISOString());
    for (const catalogItemId of restockedIds) {
      await ctx.emit('social.catalog_item.restocked', {
        pageId: input.pageId,
        catalogItemId,
        restockedOn,
      });
    }

    ctx.audit({ page_id: input.pageId, released_count: releasedCount, restocked_count: restockedIds.length });
    return { releasedCount };
  },
});

export interface CatalogItemSummaryForCrm {
  id: string;
  pageId: string;
  pageSlug: string;
  pageTitle: string;
  pageStatus: LandingPageStatus;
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

// Non-PII catalog item metadata lookup for cross-module CRM queries without direct SQL on ludy_social (#12849).
export const landingPageCatalogItemsSummary = defineQuery({
  name: 'social.landing_page.catalog_items_summary',
  input: z.strictObject({
    catalogItemIds: z.array(zId).min(1).max(200),
  }),
  access: ALL,
  handler: async (ctx, input): Promise<{ items: CatalogItemSummaryForCrm[] }> => {
    const rows = await ctx.trx
      .selectFrom('ludy_social.landing_page_catalog_item as ci')
      .innerJoin('ludy_social.landing_page as lp', (join) =>
        join.onRef('lp.org_id', '=', 'ci.org_id').onRef('lp.id', '=', 'ci.page_id'),
      )
      .select([
        'ci.id',
        'ci.page_id',
        'lp.slug as page_slug',
        'lp.title as page_title',
        'lp.status as page_status',
        'lp.catalog_enabled as catalog_enabled',
        'ci.display_title',
        'ci.unit_price',
        'ci.flash_price_amount',
        'ci.flash_starts_at',
        'ci.flash_ends_at',
        'ci.quantity_cap',
        'ci.quantity_sold',
        'ci.out_of_stock',
        'ci.currency',
        'ci.active',
      ])
      .where('ci.org_id', '=', ctx.orgId)
      .where('ci.id', 'in', input.catalogItemIds)
      .execute();
    const nowMs = Date.now();
    return {
      items: rows.map((r) => {
        const unitPrice = normalizeDecimal(r.unit_price);
        const flashPriceAmount = r.flash_price_amount === null ? null : normalizeDecimal(r.flash_price_amount);
        const flashActive = isFlashWindowActive(flashPriceAmount, r.flash_starts_at, r.flash_ends_at, nowMs);
        const effectivePrice = flashActive && flashPriceAmount !== null ? flashPriceAmount : unitPrice;
        const remainingQuantity = r.quantity_cap === null ? null : Math.max(0, r.quantity_cap - r.quantity_sold);
        const soldOut = isCatalogItemSoldOut(r.out_of_stock, r.quantity_cap, r.quantity_sold);
        return {
          id: r.id,
          pageId: r.page_id,
          pageSlug: r.page_slug,
          pageTitle: r.page_title,
          pageStatus: r.page_status as LandingPageStatus,
          catalogEnabled: r.catalog_enabled,
          displayTitle: r.display_title,
          unitPrice,
          flashPriceAmount,
          flashStartsAt: isoOrNull(r.flash_starts_at),
          flashEndsAt: isoOrNull(r.flash_ends_at),
          flashActive,
          effectivePrice,
          currency: r.currency,
          quantityCap: r.quantity_cap,
          quantitySold: r.quantity_sold,
          remainingQuantity,
          outOfStock: r.out_of_stock,
          soldOut,
          active: r.active,
        };
      }),
    };
  },
});

export const landingPageCommands = [
  landingPageCreate,
  landingPageUpdate,
  landingPagePublish,
  landingPageArchive,
  landingPageDelete,
  landingPageSubmissionLink,
  landingPageCatalogSave,
  landingPageCatalogRestock,
  landingPageCatalogReleaseReservation,
];

export const landingPageQueries = [
  landingPageList,
  landingPageGet,
  landingPageAiStatus,
  landingPageSubmissions,
  landingPageCatalogSources,
  landingPageCatalogItemsSummary,
];
