// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight PDPL-safe org ad-draft preference memory for Uy (#2474, docs/plan/ads-write.md §10 W1c).
// Stores ONLY compact, non-PII ad-drafting preferences (tone, headline length, CTA style, optional bounded
// brand-voice tagline <= 120 chars, and up to 8 closed-vocabulary deterministic edit-delta preference hints).
// NEVER stores raw customer PII, raw ad spend secrets, or arbitrary free-form prompts.
import { sql, type Transaction } from 'kysely';
import type { Database, MemberRole } from '@ludy/db';
import {
  ADS_STYLE_HINTS,
  ADS_STYLE_HINTS_MAX,
  ADS_STYLE_TAGLINE_MAX,
  DEFAULT_ADS_STYLE_PROFILE,
  deriveAdStyleHintsFromEdit,
  mergeAdStyleHints,
  plainLine,
  zAdsStyleProfile,
  zAdsStyleProfileGetInput,
  zAdsStyleProfileSetInput,
  type AdStyleComparablePlan,
  type AdsStyleCtaStyle,
  type AdsStyleHeadlineLength,
  type AdsStyleHint,
  type AdsStyleProfile,
  type AdsStylePromptProfile,
  type AdsStyleTone,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
} from '@ludy/kernel-runtime';

const DRAFTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const HINT_SET = new Set<string>(ADS_STYLE_HINTS);

interface AdStyleRow {
  tone: AdsStyleTone;
  headline_length: AdsStyleHeadlineLength;
  cta_style: AdsStyleCtaStyle;
  brand_tagline: string | null;
  style_hints: string[];
  updated_at: Date | string;
}

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

const sanitizeHints = (raw: readonly string[] | null | undefined): AdsStyleHint[] =>
  (raw ?? []).filter((h): h is AdsStyleHint => HINT_SET.has(h)).slice(0, ADS_STYLE_HINTS_MAX);

const sanitizeTagline = (raw: string | null | undefined): string | null => {
  if (raw === null || raw === undefined) return null;
  const cleaned = plainLine(raw, ADS_STYLE_TAGLINE_MAX);
  return cleaned === '' ? null : cleaned;
};

const profileOfRow = (row: AdStyleRow | undefined): AdsStyleProfile => {
  if (!row) return { ...DEFAULT_ADS_STYLE_PROFILE, styleHints: [] };
  return zAdsStyleProfile.parse({
    tone: row.tone,
    headlineLength: row.headline_length,
    ctaStyle: row.cta_style,
    brandTagline: sanitizeTagline(row.brand_tagline),
    styleHints: sanitizeHints(row.style_hints),
    updatedAt: isoOf(row.updated_at),
  });
};

/**
 * Loads the org's sanitized ad-draft style profile inside an active transaction (used by `ads.campaign.draft_source`).
 * Returns `null` when no row exists or when every field is at its untouched default (zero setup overhead).
 */
export async function loadAdStyleForOrg(
  trx: Transaction<Database>,
  orgId: string,
): Promise<AdsStylePromptProfile | null> {
  const { rows } = await sql<AdStyleRow>`
    SELECT tone, headline_length, cta_style, brand_tagline, style_hints, updated_at
      FROM ludy_ads.ad_style_profile
     WHERE org_id = ${orgId}::uuid`.execute(trx);
  const row = rows[0];
  if (!row) return null;
  const brandTagline = sanitizeTagline(row.brand_tagline);
  const styleHints = sanitizeHints(row.style_hints);
  if (
    row.tone === DEFAULT_ADS_STYLE_PROFILE.tone &&
    row.headline_length === DEFAULT_ADS_STYLE_PROFILE.headlineLength &&
    row.cta_style === DEFAULT_ADS_STYLE_PROFILE.ctaStyle &&
    brandTagline === null &&
    styleHints.length === 0
  ) {
    return null;
  }
  return {
    tone: row.tone,
    headlineLength: row.headline_length,
    ctaStyle: row.cta_style,
    brandTagline,
    styleHints,
  };
}

/**
 * Deterministically captures closed-vocabulary ad-draft preference hints when a human member edits
 * an Uy-drafted campaign plan (`origin === 'ai'`) before approval/launch.
 * Updates the org's row in `ludy_ads.ad_style_profile` inside the save transaction and returns
 * the derived non-PII preference tokens (never raw text, prices, links, or customer PII).
 */
export async function recordAdStyleEditDelta(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string,
  beforePlan: AdStyleComparablePlan,
  afterPlan: AdStyleComparablePlan,
): Promise<AdsStyleHint[]> {
  const derived = deriveAdStyleHintsFromEdit(beforePlan, afterPlan);
  if (derived.length === 0) return [];

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ads.style_profile:${ctx.orgId}`}, 0))`.execute(ctx.trx);

  const { rows } = await sql<{ style_hints: string[] }>`
    SELECT style_hints
      FROM ludy_ads.ad_style_profile
     WHERE org_id = ${ctx.orgId}::uuid
     FOR UPDATE`.execute(ctx.trx);

  const existing = sanitizeHints(rows[0]?.style_hints);
  const nextHints = mergeAdStyleHints(existing, derived);

  await sql`
    INSERT INTO ludy_ads.ad_style_profile (
      org_id, tone, headline_length, cta_style, brand_tagline, style_hints, updated_by, created_at, updated_at
    )
    VALUES (
      ${ctx.orgId}::uuid, 'balanced', 'balanced', 'auto', NULL, ${nextHints}::text[], ${userId}::uuid, ${ctx.now}, ${ctx.now}
    )
    ON CONFLICT (org_id) DO UPDATE
      SET style_hints = EXCLUDED.style_hints,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at`.execute(ctx.trx);

  return derived;
}

/** Reads the org's Uy ad-draft preference profile (returns zero-config defaults when untouched). */
export const adsStyleProfileGet = defineQuery({
  name: 'ads.style_profile.get',
  input: zAdsStyleProfileGetInput,
  access: DRAFTERS,
  handler: async (ctx): Promise<AdsStyleProfile> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đang đăng nhập mới đọc được cài đặt văn phong quảng cáo');
    }
    const { rows } = await sql<AdStyleRow>`
      SELECT tone, headline_length, cta_style, brand_tagline, style_hints, updated_at
        FROM ludy_ads.ad_style_profile
       WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
    return profileOfRow(rows[0]);
  },
});

/** Saves or resets the org's Uy ad-draft preference profile (owners and admins only, matching Ads settings). */
export const adsStyleProfileSet = defineCommand({
  name: 'ads.style_profile.set',
  input: zAdsStyleProfileSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<AdsStyleProfile> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới cập nhật được văn phong quảng cáo');
    }
    const reset = input.reset === true;
    const clearHints = reset || input.clearHints === true;

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ads.style_profile:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const { rows: existingRows } = await sql<{ brand_tagline: string | null; style_hints: string[] }>`
      SELECT brand_tagline, style_hints
        FROM ludy_ads.ad_style_profile
       WHERE org_id = ${ctx.orgId}::uuid
       FOR UPDATE`.execute(ctx.trx);

    const tone: AdsStyleTone = reset ? DEFAULT_ADS_STYLE_PROFILE.tone : input.tone;
    const headlineLength: AdsStyleHeadlineLength = reset ? DEFAULT_ADS_STYLE_PROFILE.headlineLength : input.headlineLength;
    const ctaStyle: AdsStyleCtaStyle = reset ? DEFAULT_ADS_STYLE_PROFILE.ctaStyle : input.ctaStyle;
    const brandTagline = reset
      ? null
      : input.brandTagline === undefined
        ? sanitizeTagline(existingRows[0]?.brand_tagline)
        : sanitizeTagline(input.brandTagline);
    const nextHints = clearHints ? [] : sanitizeHints(existingRows[0]?.style_hints);

    const { rows } = await sql<AdStyleRow>`
      INSERT INTO ludy_ads.ad_style_profile (
        org_id, tone, headline_length, cta_style, brand_tagline, style_hints, updated_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${tone},
        ${headlineLength},
        ${ctaStyle},
        ${brandTagline},
        ${nextHints}::text[],
        ${ctx.actor.userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id) DO UPDATE
        SET tone = EXCLUDED.tone,
            headline_length = EXCLUDED.headline_length,
            cta_style = EXCLUDED.cta_style,
            brand_tagline = EXCLUDED.brand_tagline,
            style_hints = EXCLUDED.style_hints,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at
      RETURNING tone, headline_length, cta_style, brand_tagline, style_hints, updated_at`.execute(ctx.trx);

    // Audit metadata only (closed-vocabulary enums and counts, never free-text tagline).
    const taglineConfigured = brandTagline !== null;
    ctx.audit({
      tone,
      headlineLength,
      ctaStyle,
      taglineConfigured,
      clearHints,
      reset,
      hintsCount: nextHints.length,
    });

    return profileOfRow(rows[0]);
  },
});

export const styleProfileCommands = [adsStyleProfileSet];
export const styleProfileQueries = [adsStyleProfileGet];
