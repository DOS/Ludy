// An org's link-in-bio page (#707), as Later (Linkin.bio), Buffer (Start Page) and Metricool (SmartLinks) give one:
// the one link an Instagram or TikTok bio allows, at PUBLIC_URL/b/<slug>. A title, a short about, an avatar from the
// media library, up to 12 buttons and a grid of recent published image posts, each counted when clicked (bio_click,
// through the page's definer). Owners and admins edit it; everyone in the org sees it and its clicks. The public page
// is drawn by the kernel from the definers, with nothing of the org beyond what the page shows.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
export const MAX_BIO_BUTTONS = 12;
export const BIO_SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
// Paths of the app and the API a slug may not look like (they share the origin, under /b/ but read by people).
const RESERVED = new Set(['admin', 'api', 'app', 'crove', 'help', 'login', 'ludy', 'new', 'settings', 'support']);

const zText = (max: number) =>
  z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().max(max));
export const zBioSave = z.strictObject({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(BIO_SLUG)
    .refine((s) => !RESERVED.has(s), 'reserved'),
  title: zText(100).pipe(z.string().min(1)),
  about: zText(300).nullable().optional(),
  avatarFileId: zId.nullable().optional(),
  buttons: z.array(z.strictObject({ label: zText(60).pipe(z.string().min(1)), url: z.url({ protocol: /^https?$/ }).max(2000) })).max(MAX_BIO_BUTTONS),
  showPosts: z.boolean(),
  published: z.boolean(),
  inquiryEnabled: z.boolean().optional(),
  webChatEnabled: z.boolean().optional(),
});

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

export const bioSave = defineCommand({
  name: 'social.bio.save',
  input: zBioSave,
  // Changes what the public page shows at once: visible to customers, an effect outside Ludy (#1578).
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input) => {
    const userId = requireUser(ctx);
    if (input.avatarFileId) {
      const file = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select('content_type')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.avatarFileId)
        .where('source', '=', 'social')
        .executeTakeFirst();
      if (!file || !['image/jpeg', 'image/png', 'image/webp'].includes(file.content_type)) throw new DomainError('MEDIA_NOT_FOUND', 404, 'Không tìm thấy ảnh này trong thư viện');
    }
    // One page per org: saves are taken one at a time, and a second save changes the page the first made.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`ludy_social.bio_page:${ctx.orgId}`}))`.execute(ctx.trx);
    const existing = await ctx.trx
      .selectFrom('ludy_social.bio_page')
      .select(['id', 'web_chat_enabled'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    const webChatEnabled = input.webChatEnabled ?? existing?.web_chat_enabled ?? true;
    const values = {
      slug: input.slug,
      title: input.title,
      about: input.about || null,
      avatar_file_id: input.avatarFileId ?? null,
      buttons: JSON.stringify(input.buttons),
      show_posts: input.showPosts,
      published: input.published,
      inquiry_enabled: input.inquiryEnabled ?? false,
      web_chat_enabled: webChatEnabled,
      updated_at: ctx.now,
    };
    const write = existing
      ? ctx.trx.updateTable('ludy_social.bio_page').set(values).where('org_id', '=', ctx.orgId).where('id', '=', existing.id).returning('id')
      : ctx.trx.insertInto('ludy_social.bio_page').values({ org_id: ctx.orgId, ...values, created_by: userId, created_at: ctx.now }).returning('id');
    const row = await write
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        if ((error as { constraint?: string }).constraint === 'bio_page_slug_uq') throw new DomainError('BIO_SLUG_TAKEN', 409, 'Địa chỉ này đã có trang khác dùng', { slug: input.slug });
        throw error;
      });
    ctx.audit({ page_id: row.id, slug: input.slug, published: input.published, inquiry_enabled: input.inquiryEnabled ?? false, web_chat_enabled: webChatEnabled });
    return { pageId: row.id, slug: input.slug };
  },
});

export interface BioPage {
  id: string;
  slug: string;
  title: string;
  about: string | null;
  avatarFileId: string | null;
  buttons: { label: string; url: string }[];
  showPosts: boolean;
  published: boolean;
  inquiryEnabled: boolean;
  webChatEnabled: boolean;
  updatedAt: string;
  // Clicks of the last 30 days, by button:<index> or post:<id>.
  clicks: Record<string, number>;
}

export const bioGet = defineQuery({
  name: 'social.bio.get',
  input: z.object({}),
  access: ALL,
  handler: async (ctx): Promise<BioPage | null> => {
    const page = await ctx.trx
      .selectFrom('ludy_social.bio_page')
      .select(['id', 'slug', 'title', 'about', 'avatar_file_id', 'buttons', 'show_posts', 'published', 'inquiry_enabled', 'web_chat_enabled', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    if (!page) return null;
    const { rows } = await sql<{ target: string; clicks: string }>`
      SELECT target, sum(clicks) AS clicks FROM ludy_social.bio_click
      WHERE org_id = ${ctx.orgId} AND page_id = ${page.id} AND day > (pg_catalog.now() AT TIME ZONE 'UTC')::date - 30
      GROUP BY target`.execute(ctx.trx);
    const buttons = (Array.isArray(page.buttons) ? page.buttons : []) as { label?: unknown; url?: unknown }[];
    return {
      id: page.id,
      slug: page.slug,
      title: page.title,
      about: page.about,
      avatarFileId: page.avatar_file_id,
      buttons: buttons.filter((b) => typeof b.label === 'string' && typeof b.url === 'string').map((b) => ({ label: b.label as string, url: b.url as string })),
      showPosts: page.show_posts,
      published: page.published,
      inquiryEnabled: page.inquiry_enabled,
      webChatEnabled: page.web_chat_enabled,
      updatedAt: page.updated_at.toISOString(),
      clicks: Object.fromEntries(rows.map((r) => [r.target, Number(r.clicks)])),
    };
  },
});

// Links an ingested Hộp thư conversation back to its ludy_social.bio_inquiry consent record (#6828).
export const bioInquiryLink = defineCommand({
  name: 'social.bio.inquiry_link',
  input: z.strictObject({ inquiryId: zId, conversationId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ linked: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    await ctx.trx
      .updateTable('ludy_social.bio_inquiry')
      .set({ conversation_id: input.conversationId })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.inquiryId)
      .where('conversation_id', 'is', null)
      .execute();
    ctx.audit({ inquiry_id: input.inquiryId, conversation_id: input.conversationId });
    return { linked: true };
  },
});

export const bioCommands = [bioSave, bioInquiryLink];
export const bioQueries = [bioGet];
