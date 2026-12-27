// SPDX-License-Identifier: AGPL-3.0-only
// Website live chat widget (web_chat) configuration and virtual Inbox channel (#12307, Wave E5).
// Owners and admins configure the org's single website live chat widget (zero-setup defaults,
// explicit external allowed_origins, and key rotation); all org members can read the settings.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  WEB_CHAT_ALLOWED_ORIGINS_MAX,
  WEB_CHAT_DEFAULT_GREETING,
  WEB_CHAT_DEFAULT_OFFLINE_MESSAGE,
  WEB_CHAT_DEFAULT_TITLE,
  WEB_CHAT_PROVIDER,
  normalizeWebChatOrigin,
  zWebChatWidgetRotateKey,
  zWebChatWidgetSave,
  type WebChatAccent,
  type WebChatLocale,
  type WebChatWidgetView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

function requireHumanAdmin(ctx: CommandContext): string {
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

function generateWidgetKey(): string {
  return `wc_${randomBytes(16).toString('hex')}`;
}

function normalizeAllowedOrigins(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const normalized = normalizeWebChatOrigin(item);
    if (!normalized) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Tên miền cho phép không hợp lệ. Chỉ chấp nhận dạng https://tenmien.com (không chứa đường dẫn hoặc ký tự *).',
        { origin: item },
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  if (out.length > WEB_CHAT_ALLOWED_ORIGINS_MAX) {
    throw new DomainError(
      'VALIDATION',
      422,
      `Tối đa ${WEB_CHAT_ALLOWED_ORIGINS_MAX} tên miền được phép nhúng widget`,
      { max: String(WEB_CHAT_ALLOWED_ORIGINS_MAX) },
    );
  }
  return out;
}

interface WidgetRow {
  id: string;
  widget_key: string;
  enabled: boolean;
  show_on_bio_page: boolean;
  show_on_landing_pages: boolean;
  title: string;
  greeting: string;
  offline_message: string;
  accent: string;
  locale: string;
  require_contact_info: boolean;
  allowed_origins: string[];
  updated_at: Date;
}

function toWidgetView(row: WidgetRow): WebChatWidgetView {
  return {
    id: row.id,
    widgetKey: row.widget_key,
    enabled: row.enabled,
    showOnBioPage: row.show_on_bio_page,
    showOnLandingPages: row.show_on_landing_pages,
    title: row.title,
    greeting: row.greeting,
    offlineMessage: row.offline_message,
    accent: row.accent as WebChatAccent,
    locale: row.locale as WebChatLocale,
    requireContactInfo: row.require_contact_info,
    allowedOrigins: Array.isArray(row.allowed_origins) ? [...row.allowed_origins] : [],
    updatedAt: row.updated_at.toISOString(),
  };
}

function defaultWidgetView(): WebChatWidgetView {
  return {
    id: null,
    widgetKey: null,
    enabled: false,
    showOnBioPage: true,
    showOnLandingPages: true,
    title: WEB_CHAT_DEFAULT_TITLE,
    greeting: WEB_CHAT_DEFAULT_GREETING,
    offlineMessage: WEB_CHAT_DEFAULT_OFFLINE_MESSAGE,
    accent: 'blue',
    locale: 'vi',
    requireContactInfo: false,
    allowedOrigins: [],
    updatedAt: null,
  };
}

// Ensures the org's virtual Website Live Chat channel connection exists (carries no external credential).
export async function webChatConnectionId(ctx: CommandContext): Promise<string> {
  const find = () =>
    ctx.trx
      .selectFrom('ludy_kernel.channel_connection')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('provider', '=', WEB_CHAT_PROVIDER)
      .where('status', '<>', 'revoked')
      .orderBy('connected_at')
      .limit(1)
      .executeTakeFirst();
  const existing = await find();
  if (existing) return existing.id;
  const connectedBy =
    ctx.actor.type === 'user'
      ? ctx.actor.userId
      : (
          await ctx.trx
            .selectFrom('ludy_kernel.tenant')
            .select('created_by')
            .where('org_id', '=', ctx.orgId)
            .executeTakeFirstOrThrow()
        ).created_by;
  await ctx.trx
    .insertInto('ludy_kernel.channel_connection')
    .values({
      org_id: ctx.orgId,
      provider: WEB_CHAT_PROVIDER,
      external_account_id: 'web_chat',
      display_name: 'Chat trực tiếp website',
      status: 'active',
      connected_by: connectedBy,
      connected_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'provider', 'external_account_id']).where('status', '<>', 'revoked').doNothing())
    .execute();
  const made = await find();
  if (!made) throw new DomainError('WEB_CHAT_CONNECTION', 409, 'Không mở được kênh chat trực tiếp website');
  return made.id;
}

export const webChatWidgetGet = defineQuery({
  name: 'kernel.web_chat.get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<WebChatWidgetView> => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.web_chat_widget')
      .select([
        'id',
        'widget_key',
        'enabled',
        'show_on_bio_page',
        'show_on_landing_pages',
        'title',
        'greeting',
        'offline_message',
        'accent',
        'locale',
        'require_contact_info',
        'allowed_origins',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    return row ? toWidgetView(row) : defaultWidgetView();
  },
});

export const webChatWidgetSave = defineCommand({
  name: 'kernel.web_chat.save',
  input: zWebChatWidgetSave,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx, input): Promise<WebChatWidgetView> => {
    const userId = requireHumanAdmin(ctx);
    const normalizedOrigins =
      input.allowedOrigins !== undefined ? normalizeAllowedOrigins(input.allowedOrigins) : undefined;

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.web_chat_widget:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_kernel.web_chat_widget')
      .select([
        'id',
        'widget_key',
        'enabled',
        'show_on_bio_page',
        'show_on_landing_pages',
        'title',
        'greeting',
        'offline_message',
        'accent',
        'locale',
        'require_contact_info',
        'allowed_origins',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();

    const next = {
      enabled: input.enabled,
      show_on_bio_page: input.showOnBioPage ?? existing?.show_on_bio_page ?? true,
      show_on_landing_pages: input.showOnLandingPages ?? existing?.show_on_landing_pages ?? true,
      title: input.title ?? existing?.title ?? WEB_CHAT_DEFAULT_TITLE,
      greeting: input.greeting ?? existing?.greeting ?? WEB_CHAT_DEFAULT_GREETING,
      offline_message: input.offlineMessage ?? existing?.offline_message ?? WEB_CHAT_DEFAULT_OFFLINE_MESSAGE,
      accent: input.accent ?? (existing?.accent as WebChatAccent | undefined) ?? 'blue',
      locale: input.locale ?? (existing?.locale as WebChatLocale | undefined) ?? 'vi',
      require_contact_info: input.requireContactInfo ?? existing?.require_contact_info ?? false,
      allowed_origins: normalizedOrigins ?? (existing?.allowed_origins ?? []),
    };

    const row = existing
      ? await ctx.trx
          .updateTable('ludy_kernel.web_chat_widget')
          .set({
            ...next,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returning([
            'id',
            'widget_key',
            'enabled',
            'show_on_bio_page',
            'show_on_landing_pages',
            'title',
            'greeting',
            'offline_message',
            'accent',
            'locale',
            'require_contact_info',
            'allowed_origins',
            'updated_at',
          ])
          .executeTakeFirstOrThrow()
      : await ctx.trx
          .insertInto('ludy_kernel.web_chat_widget')
          .values({
            org_id: ctx.orgId,
            widget_key: generateWidgetKey(),
            ...next,
            created_by: userId,
            updated_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning([
            'id',
            'widget_key',
            'enabled',
            'show_on_bio_page',
            'show_on_landing_pages',
            'title',
            'greeting',
            'offline_message',
            'accent',
            'locale',
            'require_contact_info',
            'allowed_origins',
            'updated_at',
          ])
          .executeTakeFirstOrThrow();

    if (row.enabled) {
      await webChatConnectionId(ctx);
    }

    ctx.audit({
      widget_id: row.id,
      enabled: row.enabled,
      show_on_bio_page: row.show_on_bio_page,
      show_on_landing_pages: row.show_on_landing_pages,
      accent: row.accent,
      locale: row.locale,
      require_contact_info: row.require_contact_info,
      allowed_origins_count: row.allowed_origins.length,
    });
    return toWidgetView(row);
  },
});

export const webChatWidgetRotateKey = defineCommand({
  name: 'kernel.web_chat.rotate_key',
  input: zWebChatWidgetRotateKey,
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  handler: async (ctx): Promise<WebChatWidgetView> => {
    const userId = requireHumanAdmin(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.web_chat_widget:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const existing = await ctx.trx
      .selectFrom('ludy_kernel.web_chat_widget')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('WEB_CHAT_WIDGET_NOT_FOUND', 404, 'Chưa khởi tạo widget chat trực tiếp cho tổ chức này');
    }

    const row = await ctx.trx
      .updateTable('ludy_kernel.web_chat_widget')
      .set({
        widget_key: generateWidgetKey(),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'widget_key',
        'enabled',
        'show_on_bio_page',
        'show_on_landing_pages',
        'title',
        'greeting',
        'offline_message',
        'accent',
        'locale',
        'require_contact_info',
        'allowed_origins',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({ widget_id: row.id, rotated: true });
    return toWidgetView(row);
  },
});

export const webChatCommands = [webChatWidgetSave, webChatWidgetRotateKey];
export const webChatQueries = [webChatWidgetGet];
