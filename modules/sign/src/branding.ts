// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 10a (#6410, Refs #3318): custom org branding settings for public signing ceremonies and emails.
// Owners and admins configure branding via sign.branding.save / sign.branding.reset (Runtime.execute());
// all active org members read via sign.branding.get; agents read none.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database, MemberRole } from '@ludy/db';
import {
  SIGN_BRAND_ACCENT_HEX_PATTERN,
  SIGN_BRAND_DISPLAY_NAME_MAX,
  SIGN_BRAND_FOOTER_TEXT_MAX,
  SIGN_BRAND_GREETING_MAX,
  SIGN_BRAND_LOGO_MAX_BYTES,
  SIGN_BRAND_MIN_CONTRAST_ON_WHITE,
  SIGN_EMBED_ORIGINS_MAX,
  normalizeSignEmbedOrigin,
  tableWrite,
  zSignBrandingResetInput,
  zSignBrandingSaveInput,
  type SignBrandingGetResult,
  type SignBrandingResetResult,
  type SignBrandingSaveResult,
  type SignBrandingSettings,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { signManifest } from './manifest.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

const BRAND_ADMIN_ROLES: readonly MemberRole[] = ['owner', 'admin'];
const BRAND_READ_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export type SignBrandLogoType = 'image/png' | 'image/webp' | 'image/jpeg';

export interface SignMailBranding {
  displayName: string | null;
  accentColor: string | null;
  footerText: string | null;
  defaultEmailGreeting: string | null;
  hideLudyBadge: boolean;
}

const LOGO_DATA_URL_MAX = 'data:image/jpeg;base64,'.length + Math.ceil(SIGN_BRAND_LOGO_MAX_BYTES / 3) * 4;
const LOGO_DATA_URL_PATTERN =
  /^data:(image\/(?:png|webp|jpeg));base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

const SIGN_BRAND_SETTINGS_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'brand_settings', [
  'org_id',
  'display_name',
  'logo_data_url',
  'accent_color',
  'footer_text',
  'default_email_greeting',
  'hide_ludy_badge',
  'embed_enabled',
  'embed_allowed_origins',
  'api_direct_send_enabled',
  'version',
  'updated_by',
  'created_at',
  'updated_at',
]);

const SIGN_BRAND_SETTINGS_DELETE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'brand_settings', ['org_id']);

function requireUserActor(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
  }
  return ctx.actor.userId;
}

function assertNonAgentReader(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user or system context required');
  }
}

/**
 * Normalizes NFC, strips bidi/format and control characters, collapses line breaks/whitespace to single spaces,
 * and enforces the maximum length. Returns null when empty.
 */
export function normalizeSignBrandText(raw: string | null | undefined, max: number, label: string): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  if (cleaned.length > max) {
    throw new DomainError('SIGN_BRAND_TEXT_TOO_LONG', 422, `${label} must be at most ${max} characters`);
  }
  return cleaned;
}

function sniffSignBrandLogoType(bytes: Uint8Array): SignBrandLogoType | null {
  const at = (offset: number, ...expected: number[]): boolean =>
    bytes.length >= offset + expected.length && expected.every((b, i) => bytes[offset + i] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

export type SignBrandLogoCheck =
  | { ok: true; type: SignBrandLogoType; bytes: number }
  | { ok: false; reason: 'type' | 'size' };

/**
 * Validates an inline raster logo data URL (PNG, JPEG, or WEBP only; never SVG) with canonical base64,
 * decoded byte count <= 65536, and magic-byte match against the declared MIME type.
 */
export function checkSignBrandLogoDataUrl(url: string): SignBrandLogoCheck {
  if (url.length > LOGO_DATA_URL_MAX) {
    return { ok: false, reason: 'size' };
  }
  const match = LOGO_DATA_URL_PATTERN.exec(url);
  if (!match) {
    return { ok: false, reason: 'type' };
  }
  const declared = match[1] as SignBrandLogoType;
  const data = match[2] as string;
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  const bytesCount = (data.length / 4) * 3 - padding;
  if (bytesCount > SIGN_BRAND_LOGO_MAX_BYTES) {
    return { ok: false, reason: 'size' };
  }
  const head = Uint8Array.from(Buffer.from(data.slice(0, 16), 'base64'));
  if (sniffSignBrandLogoType(head) !== declared) {
    return { ok: false, reason: 'type' };
  }
  return { ok: true, type: declared, bytes: bytesCount };
}

function relativeLuminance(hex: string): number {
  const channel = (offset: number): number => {
    const c = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

/**
 * Computes WCAG 2.x contrast ratio of a #rrggbb hex color against white (#ffffff).
 */
export function signBrandContrastOnWhite(hex: string): number {
  return 1.05 / (relativeLuminance(hex) + 0.05);
}

/**
 * Normalizes a #rrggbb color to lowercase and enforces WCAG AA >= 4.5:1 contrast against #ffffff
 * so white CTA button text remains legible.
 */
export function normalizeSignBrandAccent(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SIGN_BRAND_ACCENT_HEX_PATTERN.test(normalized)) {
    throw new DomainError('SIGN_BRAND_ACCENT_INVALID', 422, 'Accent color must be a #rrggbb hex color');
  }
  if (signBrandContrastOnWhite(normalized) < SIGN_BRAND_MIN_CONTRAST_ON_WHITE) {
    throw new DomainError(
      'SIGN_BRAND_ACCENT_LOW_CONTRAST',
      422,
      'Accent color must have at least 4.5:1 contrast against white (#ffffff)',
    );
  }
  return normalized;
}

function toBrandingSettings(row: {
  display_name: string | null;
  logo_data_url: string | null;
  accent_color: string | null;
  footer_text: string | null;
  default_email_greeting: string | null;
  hide_ludy_badge: boolean;
  embed_enabled: boolean;
  embed_allowed_origins: string[];
  api_direct_send_enabled: boolean;
  version: number;
  updated_at: Date | string;
}): SignBrandingSettings {
  return {
    displayName: row.display_name,
    logoDataUrl: row.logo_data_url,
    accentColor: row.accent_color,
    footerText: row.footer_text,
    defaultEmailGreeting: row.default_email_greeting,
    hideLudyBadge: row.hide_ludy_badge,
    embedEnabled: row.embed_enabled,
    embedAllowedOrigins: Array.isArray(row.embed_allowed_origins) ? row.embed_allowed_origins : [],
    apiDirectSendEnabled: row.api_direct_send_enabled,
    version: row.version,
    updatedAt: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  };
}

function assertSensitiveSignSettingsStepUp(ctx: CommandContext, what: string): void {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('SIGN_FORBIDDEN', 403, `Only human workspace owners and admins can ${what}`);
  }
  if (ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Fresh two-factor authentication (MFA within 5 minutes) is required to ${what}`,
    );
  }
}

function normalizeSignEmbedOriginsList(raw: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeSignEmbedOrigin(item);
    if (!normalized) {
      throw new DomainError(
        'SIGN_INVALID_EMBED_ORIGIN',
        422,
        'Embed origin must be a valid https:// origin without wildcards, paths, or query strings',
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  if (out.length > SIGN_EMBED_ORIGINS_MAX) {
    throw new DomainError(
      'SIGN_TOO_MANY_EMBED_ORIGINS',
      422,
      `At most ${SIGN_EMBED_ORIGINS_MAX} embed origins are allowed`,
    );
  }
  return out.sort();
}

/**
 * Reads org branding fields needed for outbound email rendering in system mail_data commands.
 */
export async function readSignMailBranding(trx: Transaction<Database>, orgId: string): Promise<SignMailBranding | null> {
  const row = await trx
    .selectFrom('ludy_sign.brand_settings')
    .select(['display_name', 'accent_color', 'footer_text', 'default_email_greeting', 'hide_ludy_badge'])
    .where('org_id', '=', orgId)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  if (!row) return null;
  return {
    displayName: row.display_name,
    accentColor: row.accent_color,
    footerText: row.footer_text,
    defaultEmailGreeting: row.default_email_greeting,
    hideLudyBadge: row.hide_ludy_badge,
  };
}

const signBrandingGet = defineQuery({
  name: 'sign.branding.get',
  input: z.strictObject({}),
  access: BRAND_READ_ROLES,
  handler: async (ctx): Promise<SignBrandingGetResult> => {
    assertNonAgentReader(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.brand_settings')
      .select([
        'display_name',
        'logo_data_url',
        'accent_color',
        'footer_text',
        'default_email_greeting',
        'hide_ludy_badge',
        'embed_enabled',
        'embed_allowed_origins',
        'api_direct_send_enabled',
        'version',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .executeTakeFirst();
    if (!row) {
      return { configured: false, branding: null };
    }
    return { configured: true, branding: toBrandingSettings(row) };
  },
});

// The brand color alone, for the server's own work in other apps (#13858: the pictures of Creative Studio). No text, no logo.
const signBrandingAccentColor = defineQuery({
  name: 'sign.branding.accent_color',
  input: z.strictObject({}),
  access: 'system',
  handler: async (ctx): Promise<{ accentColor: string | null }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('SIGN_FORBIDDEN', 403, 'System context required');
    }
    const row = await ctx.trx
      .selectFrom('ludy_sign.brand_settings')
      .select('accent_color')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    return { accentColor: row?.accent_color ?? null };
  },
});

const signBrandingSave = defineCommand({
  name: 'sign.branding.save',
  input: zSignBrandingSaveInput,
  risk: 'R2',
  sideEffect: 'external',
  access: BRAND_ADMIN_ROLES,
  writes: [SIGN_BRAND_SETTINGS_WRITE],
  handler: async (ctx, input): Promise<SignBrandingSaveResult> => {
    const userId = requireUserActor(ctx);
    const displayName = normalizeSignBrandText(input.displayName, SIGN_BRAND_DISPLAY_NAME_MAX, 'Display name');
    const footerText = normalizeSignBrandText(input.footerText, SIGN_BRAND_FOOTER_TEXT_MAX, 'Footer text');
    const defaultEmailGreeting = normalizeSignBrandText(
      input.defaultEmailGreeting,
      SIGN_BRAND_GREETING_MAX,
      'Default email greeting',
    );

    let logoDataUrl: string | null = null;
    let logoBytes: number | null = null;
    if (input.logoDataUrl !== null && input.logoDataUrl !== undefined && input.logoDataUrl.trim().length > 0) {
      const checked = checkSignBrandLogoDataUrl(input.logoDataUrl);
      if (!checked.ok && checked.reason === 'size') {
        throw new DomainError(
          'SIGN_BRAND_LOGO_TOO_LARGE',
          413,
          `Logo exceeds ${SIGN_BRAND_LOGO_MAX_BYTES / 1024} KB decoded limit`,
        );
      }
      if (!checked.ok) {
        throw new DomainError('SIGN_BRAND_LOGO_INVALID', 422, 'Logo must be a valid PNG, JPEG, or WEBP data URL');
      }
      logoDataUrl = input.logoDataUrl;
      logoBytes = checked.bytes;
    }

    let accentColor: string | null = null;
    if (input.accentColor !== null && input.accentColor !== undefined && input.accentColor.trim().length > 0) {
      accentColor = normalizeSignBrandAccent(input.accentColor);
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_sign.brand_settings:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const existing = await ctx.trx
      .selectFrom('ludy_sign.brand_settings')
      .select(['id', 'version', 'embed_enabled', 'embed_allowed_origins', 'api_direct_send_enabled'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    const prevEmbedEnabled = existing?.embed_enabled ?? false;
    const prevEmbedOrigins = Array.isArray(existing?.embed_allowed_origins) ? existing.embed_allowed_origins : [];
    const prevDirectSendEnabled = existing?.api_direct_send_enabled ?? false;

    const nextEmbedEnabled = input.embedEnabled ?? prevEmbedEnabled;
    const nextEmbedOrigins =
      input.embedAllowedOrigins !== undefined
        ? normalizeSignEmbedOriginsList(input.embedAllowedOrigins)
        : prevEmbedOrigins;
    const nextDirectSendEnabled = input.apiDirectSendEnabled ?? prevDirectSendEnabled;

    const prevOriginSet = new Set(prevEmbedOrigins);
    const addedOrigin = nextEmbedOrigins.some((origin) => !prevOriginSet.has(origin));
    if ((!prevDirectSendEnabled && nextDirectSendEnabled) || (!prevEmbedEnabled && nextEmbedEnabled) || addedOrigin) {
      assertSensitiveSignSettingsStepUp(ctx, 'enable direct send API or allow iframe embed origins');
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const saved = existing
      ? await ctx.trx
          .updateTable('ludy_sign.brand_settings')
          .set({
            display_name: displayName,
            logo_data_url: logoDataUrl,
            accent_color: accentColor,
            footer_text: footerText,
            default_email_greeting: defaultEmailGreeting,
            hide_ludy_badge: input.hideLudyBadge,
            embed_enabled: nextEmbedEnabled,
            embed_allowed_origins: nextEmbedOrigins,
            api_direct_send_enabled: nextDirectSendEnabled,
            version: nextVersion,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .returning([
            'display_name',
            'logo_data_url',
            'accent_color',
            'footer_text',
            'default_email_greeting',
            'hide_ludy_badge',
            'embed_enabled',
            'embed_allowed_origins',
            'api_direct_send_enabled',
            'version',
            'updated_at',
          ])
          .executeTakeFirstOrThrow()
      : await ctx.trx
          .insertInto('ludy_sign.brand_settings')
          .values({
            org_id: ctx.orgId,
            display_name: displayName,
            logo_data_url: logoDataUrl,
            accent_color: accentColor,
            footer_text: footerText,
            default_email_greeting: defaultEmailGreeting,
            hide_ludy_badge: input.hideLudyBadge,
            embed_enabled: nextEmbedEnabled,
            embed_allowed_origins: nextEmbedOrigins,
            api_direct_send_enabled: nextDirectSendEnabled,
            version: 1,
            updated_by: userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning([
            'display_name',
            'logo_data_url',
            'accent_color',
            'footer_text',
            'default_email_greeting',
            'hide_ludy_badge',
            'embed_enabled',
            'embed_allowed_origins',
            'api_direct_send_enabled',
            'version',
            'updated_at',
          ])
          .executeTakeFirstOrThrow();

    // Never persist raw logoDataUrl bytes or classified displayName text into the append-only audit log.
    const hasDisplayName = displayName !== null;
    const hasFooterText = footerText !== null;
    const hasDefaultEmailGreeting = defaultEmailGreeting !== null;
    ctx.audit({
      hasDisplayName,
      accentColor,
      hasFooterText,
      hasDefaultEmailGreeting,
      hideLudyBadge: input.hideLudyBadge,
      embedEnabled: nextEmbedEnabled,
      embedOriginCount: nextEmbedOrigins.length,
      apiDirectSendEnabled: nextDirectSendEnabled,
      logoBytes,
      version: saved.version,
    });

    return { configured: true, branding: toBrandingSettings(saved) };
  },
});

const signBrandingReset = defineCommand({
  name: 'sign.branding.reset',
  input: zSignBrandingResetInput,
  risk: 'R2',
  sideEffect: 'external',
  access: BRAND_ADMIN_ROLES,
  writes: [SIGN_BRAND_SETTINGS_DELETE_WRITE],
  handler: async (ctx): Promise<SignBrandingResetResult> => {
    requireUserActor(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_sign.brand_settings:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );
    const deleted = await ctx.trx
      .deleteFrom('ludy_sign.brand_settings')
      .where('org_id', '=', ctx.orgId)
      .returning(['id'])
      .execute();
    const removed = deleted.length > 0;
    ctx.audit({ removed });
    return { reset: true, removed };
  },
});

export const signBrandingCommands: SignCommandList = [signBrandingSave, signBrandingReset];
export const signBrandingQueries: SignQueryList = [signBrandingGet, signBrandingAccentColor];
