// SPDX-License-Identifier: AGPL-3.0-only
// Public Customer Support Help Center HTTP handlers (#13306, docs/plan/help-center.md).
// Protected path (tools/ci/protected-paths.mjs): every handler gates on publicPageAllowed (org_app_on('crm') +
// active tenant + help_center_settings.enabled + billing appEntitled) before running any narrow SECURITY DEFINER RPC,
// returning uniform null (mapped to opaque 404) when disabled, unentitled, archived, draft, or missing.
import { sql } from 'kysely';
import {
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_ORG_SLUG_MAX,
  HELP_CENTER_SEARCH_QUERY_MAX,
  HELP_CENTER_SLUG_PATTERN,
  zHelpCenterPublicArticleResponse,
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

const zVoteRpcResult = z.strictObject({
  helpfulYes: z.number().int().min(0),
  helpfulNo: z.number().int().min(0),
});

export function normalizeHelpCenterSlug(raw: string, maxLen: number): string | null {
  const slug = raw.trim().toLowerCase();
  if (slug.length === 0 || slug.length > maxLen) return null;
  return HELP_CENTER_SLUG_PATTERN.test(slug) ? slug : null;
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
