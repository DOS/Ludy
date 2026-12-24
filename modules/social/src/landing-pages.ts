// SPDX-License-Identifier: AGPL-3.0-only
// One-page campaign landing pages and lead capture forms (/p/<slug>) feeding CRM pipelines (#12123).
// Owners and admins create, edit, publish (human-only, cap 25 published per org), archive, and delete pages.
// Everyone in the org can read pages and PII-free submission metrics. Visitor PII never lands in ludy_social.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  LANDING_PAGE_DEFAULT_FORM_FIELDS,
  LANDING_PAGE_MAX_PUBLISHED,
  zId,
  zLandingPageArchiveInput,
  zLandingPageCreateInput,
  zLandingPageDeleteInput,
  zLandingPagePublishInput,
  zLandingPageSubmissionLinkInput,
  zLandingPageUpdateInput,
  type LandingPageAccent,
  type LandingPageDetail,
  type LandingPageFaq,
  type LandingPageFormFields,
  type LandingPageStatus,
  type LandingPageSubmissionItem,
  type LandingPageSubmissionStatus,
  type LandingPageSummary,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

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
  dealCount: number;
  emailEnrolledCount: number;
}

async function loadPageCounts(ctx: Pick<QueryContext, 'trx' | 'orgId'>, pageIds: readonly string[]): Promise<Map<string, PageCounts>> {
  const counts = new Map<string, PageCounts>();
  if (pageIds.length === 0) return counts;
  const { rows } = await sql<{ page_id: string; submissions: string; deals: string; enrolled: string }>`
    SELECT
      page_id,
      pg_catalog.count(*)::text AS submissions,
      pg_catalog.count(deal_id)::text AS deals,
      pg_catalog.count(email_enrollment_id)::text AS enrolled
    FROM ludy_social.landing_page_submission
    WHERE org_id = ${ctx.orgId}::uuid
      AND page_id = ANY(${pageIds}::uuid[])
    GROUP BY page_id
  `.execute(ctx.trx);
  for (const r of rows) {
    counts.set(r.page_id, {
      submissionCount: Number(r.submissions),
      dealCount: Number(r.deals),
      emailEnrolledCount: Number(r.enrolled),
    });
  }
  return counts;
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
  const counts = (await loadPageCounts(ctx, [row.id])).get(row.id) ?? {
    submissionCount: 0,
    dealCount: 0,
    emailEnrolledCount: 0,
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
    showTestimonials: row.show_testimonials,
    testimonialIds: Array.isArray(row.testimonial_ids) ? row.testimonial_ids : [],
    tainted: row.tainted,
    publishedAt: isoOrNull(row.published_at),
    archivedAt: isoOrNull(row.archived_at),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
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
        if ((error as { constraint?: string }).constraint === 'landing_page_slug_uq') {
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
    if (input.showTestimonials !== undefined) patch.show_testimonials = input.showTestimonials;
    if (input.testimonialIds !== undefined) patch.testimonial_ids = input.testimonialIds;
    if (input.tainted !== undefined) patch.tainted = input.tainted;

    await ctx.trx
      .updateTable('ludy_social.landing_page')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute()
      .catch((error: unknown) => {
        if ((error as { constraint?: string }).constraint === 'landing_page_slug_uq') {
          throw new DomainError('LANDING_PAGE_SLUG_TAKEN', 409, 'Địa chỉ này đã có trang khác dùng', { slug: input.slug ?? existing.slug });
        }
        throw error;
      });

    ctx.audit({ page_id: input.id, slug: input.slug ?? existing.slug, status: existing.status });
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

    const deleted = await ctx.trx
      .deleteFrom('ludy_social.landing_page')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id', 'slug'])
      .executeTakeFirst();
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
      .select(['id', 'email_enrollment_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.submissionId)
      .forUpdate()
      .executeTakeFirst();
    const existingEnrollmentId = existing?.email_enrollment_id ?? null;

    const patch: Record<string, unknown> = {};
    if (input.status !== undefined) patch.status = input.status;
    if (input.conversationId !== undefined) patch.conversation_id = input.conversationId;
    if (input.partyId !== undefined) patch.party_id = input.partyId;
    if (input.dealId !== undefined) patch.deal_id = input.dealId;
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
      status: input.status ?? null,
      conversation_id: input.conversationId ?? null,
      deal_id: input.dealId ?? null,
      email_contact_point_id: input.emailContactPointId ?? null,
      email_enrollment_id: finalEnrollmentId,
    });
    return { linked: existing !== undefined, emailEnrollmentId: finalEnrollmentId };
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
        dealCount: 0,
        emailEnrolledCount: 0,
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
        'status',
        'conversation_id',
        'party_id',
        'deal_id',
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
        status: r.status as LandingPageSubmissionStatus,
        conversationId: r.conversation_id,
        partyId: r.party_id,
        dealId: r.deal_id,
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

export const landingPageCommands = [
  landingPageCreate,
  landingPageUpdate,
  landingPagePublish,
  landingPageArchive,
  landingPageDelete,
  landingPageSubmissionLink,
];

export const landingPageQueries = [
  landingPageList,
  landingPageGet,
  landingPageAiStatus,
  landingPageSubmissions,
];
