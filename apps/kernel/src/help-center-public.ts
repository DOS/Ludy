// SPDX-License-Identifier: AGPL-3.0-only
// Public Customer Support Help Center HTTP handlers (#13306, docs/plan/help-center.md).
// Protected path (tools/ci/protected-paths.mjs): every handler gates on publicPageAllowed (org_app_on('crm') +
// active tenant + help_center_settings.enabled + billing appEntitled) before running any narrow SECURITY DEFINER RPC,
// returning uniform null (mapped to opaque 404) when disabled, unentitled, archived, draft, or missing.
import { sql } from 'kysely';
import {
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_ORG_SLUG_MAX,
  HELP_CENTER_PUBLIC_PREFIX,
  HELP_CENTER_SEARCH_QUERY_MAX,
  HELP_CENTER_SLUG_PATTERN,
  normalizeHelpCenterEmbedOrigin,
  zHelpCenterPublicArticleResponse,
  zHelpCenterPublicInquiryInput,
  zHelpCenterPublicList,
  zHelpCenterPublicVoteInput,
  type HelpCenterPublicArticleResponse,
  type HelpCenterPublicList,
  type HelpCenterPublicVoteResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { isAutomated } from './public-edge.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const HELP_CENTER_LIST_PER_MINUTE = 60;
export const HELP_CENTER_ARTICLE_PER_MINUTE = 60;
export const HELP_CENTER_VOTE_PER_MINUTE = 20;
export const HELP_CENTER_VOTE_PER_TARGET_PER_MINUTE = 60;
export const HELP_CENTER_INQUIRY_REQUESTS_PER_MINUTE = 3;
export const HELP_CENTER_INQUIRY_PER_ORG_PER_MINUTE = 15;
export const HELP_CENTER_INQUIRY_PER_IP_PER_ORG_PER_HOUR = 5;
export const HELP_CENTER_INQUIRY_BODY_MAX = 4096;

const zVoteRpcResult = z.strictObject({
  helpfulYes: z.number().int().min(0),
  helpfulNo: z.number().int().min(0),
});

export function normalizeHelpCenterSlug(raw: string, maxLen: number): string | null {
  const slug = raw.trim().toLowerCase();
  if (slug.length === 0 || slug.length > maxLen) return null;
  return HELP_CENTER_SLUG_PATTERN.test(slug) ? slug : null;
}

export function matchPublicHelpCenterPagePath(
  pathname: string,
): { orgSlug: string; articleSlug: string | null } | null {
  const prefix = `${HELP_CENTER_PUBLIC_PREFIX}/`;
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).replace(/\/+$/, '');
  if (!rest) return null;
  const parts = rest.split('/');
  if (parts.length > 2) return null;
  let orgDecoded: string;
  let articleDecoded: string | null = null;
  try {
    orgDecoded = decodeURIComponent(parts[0] ?? '');
    if (parts.length === 2) articleDecoded = decodeURIComponent(parts[1] ?? '');
  } catch {
    return null;
  }
  const orgSlug = normalizeHelpCenterSlug(orgDecoded, HELP_CENTER_ORG_SLUG_MAX);
  if (!orgSlug) return null;
  if (articleDecoded === null) return { orgSlug, articleSlug: null };
  const articleSlug = normalizeHelpCenterSlug(articleDecoded, HELP_CENTER_ARTICLE_SLUG_MAX);
  if (!articleSlug) return null;
  return { orgSlug, articleSlug };
}

function normalizeQuery(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes('\u0000')) return null;
  return trimmed.slice(0, HELP_CENTER_SEARCH_QUERY_MAX);
}

// null: invalid slug, disabled portal, crm off/unentitled, or unknown org (uniform opaque 404).
export async function helpCenterPublicList(
  runtime: Runtime,
  orgSlugRaw: string,
  queryRaw?: string,
): Promise<HelpCenterPublicList | null> {
  const orgSlug = normalizeHelpCenterSlug(orgSlugRaw, HELP_CENTER_ORG_SLUG_MAX);
  if (!orgSlug) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug))) return null;
  const q = normalizeQuery(queryRaw);
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ payload: unknown }>`
      SELECT ludy_crm.help_center_public_list(${orgSlug}, ${q}) AS payload
    `.execute(db);
    return rows[0]?.payload ?? null;
  });
  if (!raw) return null;
  const parsed = zHelpCenterPublicList.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// null: invalid slug, draft/archived article, archived collection, disabled portal, crm off/unentitled, or missing (uniform opaque 404).
export async function helpCenterPublicArticle(
  runtime: Runtime,
  orgSlugRaw: string,
  articleSlugRaw: string,
): Promise<HelpCenterPublicArticleResponse | null> {
  const orgSlug = normalizeHelpCenterSlug(orgSlugRaw, HELP_CENTER_ORG_SLUG_MAX);
  const articleSlug = normalizeHelpCenterSlug(articleSlugRaw, HELP_CENTER_ARTICLE_SLUG_MAX);
  if (!orgSlug || !articleSlug) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ payload: unknown }>`
      SELECT ludy_crm.help_center_public_article(${orgSlug}, ${articleSlug}) AS payload
    `.execute(db);
    return rows[0]?.payload ?? null;
  });
  if (!raw) return null;
  const parsed = zHelpCenterPublicArticleResponse.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// null: invalid slug, draft/archived article, disabled portal, crm off/unentitled, or missing (uniform opaque 404).
// Drops automated/bot traffic via isAutomated(userAgent) without touching counters.
export async function helpCenterPublicVote(
  runtime: Runtime,
  orgSlugRaw: string,
  articleSlugRaw: string,
  body: unknown,
  userAgent: string | undefined,
): Promise<HelpCenterPublicVoteResult | null> {
  const orgSlug = normalizeHelpCenterSlug(orgSlugRaw, HELP_CENTER_ORG_SLUG_MAX);
  const articleSlug = normalizeHelpCenterSlug(articleSlugRaw, HELP_CENTER_ARTICLE_SLUG_MAX);
  if (!orgSlug || !articleSlug) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug))) return null;

  const parsedInput = zHelpCenterPublicVoteInput.safeParse(body);
  if (!parsedInput.success) {
    throw new DomainError('VALIDATION', 422, 'Giá trị đánh giá hữu ích không hợp lệ');
  }

  if (isAutomated(userAgent)) {
    // Verify the article is publicly visible without touching counters, preserving uniform opaque 404 for missing/draft/archived targets.
    const visible = await runtime.orgless(async (db) => {
      const { rows } = await sql<{ payload: unknown }>`
        SELECT ludy_crm.help_center_public_article(${orgSlug}, ${articleSlug}) AS payload
      `.execute(db);
      return rows[0]?.payload ?? null;
    });
    if (!visible) return null;
    return { recorded: false, helpfulYes: null, helpfulNo: null };
  }

  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ payload: unknown }>`
      SELECT ludy_crm.help_article_public_vote(${orgSlug}, ${articleSlug}, ${parsedInput.data.helpful}) AS payload
    `.execute(db);
    return rows[0]?.payload ?? null;
  });
  if (!raw) return null;
  const parsed = zVoteRpcResult.safeParse(raw);
  if (!parsed.success) return null;
  return {
    recorded: true,
    helpfulYes: parsed.data.helpfulYes,
    helpfulNo: parsed.data.helpfulNo,
  };
}

// Resolves exact validated HTTPS frame-ancestors for /-/help/:orgSlug?embed=1 (#13308).
// Returns null (which maps to frame-ancestors 'none') when slug is invalid, crm is off/unentitled,
// portal is disabled, embed_enabled is false, or embed_allowed_origins is empty.
export async function resolveHelpCenterEmbedFrameAncestors(
  runtime: Runtime,
  orgSlugRaw: string,
): Promise<string[] | null> {
  const orgSlug = normalizeHelpCenterSlug(orgSlugRaw, HELP_CENTER_ORG_SLUG_MAX);
  if (!orgSlug) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug))) return null;
  const origins = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ origins: string[] | null }>`
      SELECT ludy_crm.help_center_public_embed_origins(${orgSlug}) AS origins
    `.execute(db);
    return rows[0]?.origins ?? null;
  });
  if (!Array.isArray(origins) || origins.length === 0) return null;
  const validated = Array.from(
    new Set(
      origins
        .map((origin) => (typeof origin === 'string' ? normalizeHelpCenterEmbedOrigin(origin) : null))
        .filter((origin): origin is string => origin !== null),
    ),
  );
  return validated.length > 0 ? validated : null;
}

// Public Help Center contact inquiry submission (#13308): gates on publicPageAllowed, drops honeypot/automated
// traffic without writing to DB, and calls ludy_crm.help_center_public_inquiry_submit to record zero-PII consent
// and enqueue the tainted web_inquiry payload for the conversations worker.
export async function helpCenterPublicInquirySubmit(
  runtime: Runtime,
  orgSlugRaw: string,
  body: unknown,
  userAgent: string | undefined,
): Promise<{ accepted: true; droppedBot?: true } | null> {
  const orgSlug = normalizeHelpCenterSlug(orgSlugRaw, HELP_CENTER_ORG_SLUG_MAX);
  if (!orgSlug) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'help_center' }, orgSlug))) return null;

  const parsedInput = zHelpCenterPublicInquiryInput.safeParse(body);
  if (!parsedInput.success) {
    const firstMessage = parsedInput.error.issues[0]?.message;
    throw new DomainError(
      'VALIDATION',
      422,
      firstMessage && firstMessage.length <= 160
        ? firstMessage
        : 'Vui lòng điền đầy đủ họ tên, email hoặc số điện thoại, nội dung và xác nhận đồng ý',
    );
  }

  // Honeypot trap or automated user-agent: accept quietly without touching DB or Inbox.
  if ((parsedInput.data.website && parsedInput.data.website.trim().length > 0) || isAutomated(userAgent)) {
    return { accepted: true, droppedBot: true };
  }

  const email = parsedInput.data.email ?? '';
  const phone = parsedInput.data.phone ?? '';
  const inquiryId = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        SELECT ludy_crm.help_center_public_inquiry_submit(
          ${orgSlug},
          ${parsedInput.data.name},
          ${email},
          ${phone},
          ${parsedInput.data.message},
          ${parsedInput.data.consentVersion}
        ) AS id
      `.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const pgCode =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (pgCode === '54000') {
        throw new DomainError(
          'RATE_LIMITED',
          429,
          'Trung tâm trợ giúp đang nhận quá nhiều yêu cầu, vui lòng thử lại sau',
        );
      }
      if (pgCode === '22023') {
        throw new DomainError('VALIDATION', 422, 'Thông tin gửi lên chưa hợp lệ, vui lòng kiểm tra lại');
      }
      throw error;
    }
  });
  if (!inquiryId) return null;
  return { accepted: true };
}
