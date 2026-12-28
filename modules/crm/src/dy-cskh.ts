// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Automation Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// - Strictly org-scoped Help Center RAG retrieval over `ludy_crm.help_article` (`status = 'published'`,
//   active collection or uncategorized, `org_id = ctx.orgId`, PostgreSQL RLS). Never leaks drafts,
//   archived articles, or any other org's articles into results or prompts.
// - Safe internal lead triage persistence (`crm.dy_cskh.triage_save`) via Runtime.execute() storing
//   strictly non-PII intent/score/tier/rationale/tags in `ludy_kernel.conversation.dy_triage` (Owner
//   Decision A2: automatic safe internal write; zero outbound customer sends).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HELP_CENTER_PUBLIC_PREFIX,
  zDyConversationTriage,
  zDyConversationTriageGetInput,
  zDyConversationTriageSaveInput,
  zDyHelpReplyDraftInput,
  zDyConversationTriageInput,
  type DyConversationTriage,
  type DyConversationTriageGetResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const DY_CSKH_RAG_MESSAGES_MAX = 8;
export const DY_CSKH_RAG_CANDIDATES_MAX = 40;
export const DY_CSKH_RAG_ARTICLES_MAX = 5;
export const DY_CSKH_RAG_EXCERPT_CHARS_MAX = 1_600;
export const DY_CSKH_TRIAGE_MESSAGES_MAX = 6;

const STOP_WORDS = new Set([
  // Vietnamese conversational fillers
  'anh', 'ban', 'ben', 'biet', 'cac', 'cai', 'can', 'chi', 'cho', 'chua', 'co', 'con', 'cua', 'cung',
  'da', 'dang', 'day', 'de', 'den', 'di', 'do', 'duoc', 'em', 'gi', 'hay', 'het', 'hien', 'hoi',
  'khi', 'khong', 'ko', 'la', 'lai', 'lam', 'len', 'luc', 'ma', 'may', 'minh', 'moi', 'mot', 'muon', 'nao',
  'nay', 'neu', 'ngay', 'nha', 'nhe', 'nhieu', 'nhung', 'noi', 'nu', 'oi', 'phai', 'qua', 'quy', 'ra', 'rat',
  'roi', 'sao', 'se', 'shop', 'so', 'tai', 'ten', 'the', 'thi', 'thu', 'toi', 'trong', 'tu', 'va', 'vay', 've',
  'voi', 'vui', 'xin', 'xem', 'xong',
  // English fillers
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'for', 'from', 'have', 'hello', 'hey', 'hi',
  'how', 'i', 'if', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'our', 'please', 'thanks', 'thank', 'that',
  'the', 'this', 'to', 'us', 'we', 'what', 'when', 'where', 'which', 'who', 'will', 'with', 'would', 'you', 'your',
]);

export interface DyHelpRagCandidateArticle {
  readonly articleId: string;
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly excerpt: string;
  readonly publicPath: string;
  readonly score: number;
}

export interface DyHelpRagSource {
  readonly conversationId: string;
  readonly orgSlug: string;
  readonly orgName: string;
  readonly portalEnabled: boolean;
  readonly language: 'vi' | 'en';
  readonly wordsAllowed: boolean;
  readonly aiStopped: boolean;
  readonly messages: ReadonlyArray<{ direction: 'in' | 'out'; body: string }>;
  readonly matchedArticles: readonly DyHelpRagCandidateArticle[];
}

export interface DyTriageSource {
  readonly conversationId: string;
  readonly language: 'vi' | 'en';
  readonly wordsAllowed: boolean;
  readonly aiStopped: boolean;
  readonly lastSeq: number;
  readonly channelProvider: string;
  readonly conversationKind: string;
  readonly hasLinkedParty: boolean;
  readonly hasMatchedHelpArticle: boolean;
  readonly existingTriage: DyConversationTriage | null;
  readonly inboundMessages: readonly string[];
}

function requireHumanAppUser(
  ctx: Pick<CommandContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>,
): void {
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
}

function requireStaffOrSystem(
  ctx: Pick<CommandContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>,
): void {
  if (ctx.actor.type === 'system') return;
  requireHumanAppUser(ctx);
}

/** Accent-folds Vietnamese/Latin text into lowercase ASCII tokens for deterministic retrieval. */
export function foldRagText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

/** Extracts unique, sanitized ASCII search tokens (length 2..32) from customer messages. */
export function extractRagSearchTokens(texts: readonly string[], maxTokens = 16): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const text of texts) {
    const folded = foldRagText(text);
    const matches = folded.match(/[a-z0-9]{2,32}/g) ?? [];
    for (const token of matches) {
      if (STOP_WORDS.has(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= maxTokens) return out;
    }
  }
  return out;
}

/**
 * Deterministically ranks org-scoped published Help Center articles against extracted customer query tokens.
 * Only articles with strictly positive lexical relevance (`score > 0`) are returned.
 */
export function rankOrgPublishedHelpArticles(
  rows: ReadonlyArray<{
    id: string;
    slug: string;
    title: string;
    summary: string;
    body_md: string;
    fts_rank: number;
  }>,
  tokens: readonly string[],
  orgSlug: string,
  limit = DY_CSKH_RAG_ARTICLES_MAX,
): DyHelpRagCandidateArticle[] {
  if (tokens.length === 0 || rows.length === 0) return [];

  const ranked: DyHelpRagCandidateArticle[] = [];
  for (const row of rows) {
    const titleFold = foldRagText(row.title);
    const summaryFold = foldRagText(row.summary);
    const bodyFold = foldRagText(row.body_md);

    let score = 0;
    let distinctHits = 0;
    for (const token of tokens) {
      let matched = false;
      if (titleFold.includes(token)) {
        score += 4;
        matched = true;
      }
      if (summaryFold.includes(token)) {
        score += 2;
        matched = true;
      }
      if (bodyFold.includes(token)) {
        score += 1;
        matched = true;
      }
      if (matched) distinctHits += 1;
    }

    // Require at least 2 distinct keyword hits when query has >= 2 tokens, or 1 hit for single-token queries,
    // OR an explicit PostgreSQL FTS rank match, preventing noisy false positives on generic words.
    const ftsBonus = Number.isFinite(row.fts_rank) && row.fts_rank > 0 ? Math.min(5, row.fts_rank * 4) : 0;
    const minDistinct = tokens.length >= 2 ? 2 : 1;
    if (distinctHits < minDistinct && ftsBonus === 0) continue;
    score += ftsBonus;
    if (score <= 0) continue;

    ranked.push({
      articleId: row.id,
      slug: row.slug,
      title: row.title,
      summary: row.summary,
      excerpt: row.body_md.slice(0, DY_CSKH_RAG_EXCERPT_CHARS_MAX),
      publicPath: `${HELP_CENTER_PUBLIC_PREFIX}/${orgSlug}/${row.slug}`,
      score: Math.round(score * 100) / 100,
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const titleCmp = a.title.localeCompare(b.title);
    if (titleCmp !== 0) return titleCmp;
    return a.articleId.localeCompare(b.articleId);
  });

  return ranked.slice(0, limit);
}

/**
 * Strictly org-scoped Help Center retrieval under the caller's tenant transaction + RLS.
 * Queries ONLY `ludy_crm.help_article` where `org_id = ctx.orgId`, `status = 'published'`,
 * and `(collection_id IS NULL OR col.archived_at IS NULL)`.
 */
export async function retrieveOrgPublishedHelpArticles(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  customerTexts: readonly string[],
  orgSlug: string,
  limit = DY_CSKH_RAG_ARTICLES_MAX,
): Promise<DyHelpRagCandidateArticle[]> {
  const tokens = extractRagSearchTokens(customerTexts, 16);
  if (tokens.length === 0) return [];

  // Every token is guaranteed /^[a-z0-9]{2,32}$/ so building an OR tsquery is safe and uses GIN search_idx.
  const orTsQuery = tokens.slice(0, 10).map((t) => `${t}:*`).join(' | ');

  const { rows } = await sql<{
    id: string;
    slug: string;
    title: string;
    summary: string;
    body_md: string;
    fts_rank: number;
  }>`
    WITH q_norm AS (
      SELECT pg_catalog.to_tsquery('simple', ${orTsQuery}) AS tsq
    )
    SELECT
      a.id,
      a.slug,
      a.title,
      a.summary,
      pg_catalog.left(a.body_md, ${DY_CSKH_RAG_EXCERPT_CHARS_MAX}) AS body_md,
      COALESCE(pg_catalog.ts_rank_cd(a.search, q.tsq), 0)::float8 AS fts_rank
    FROM ludy_crm.help_article a
    CROSS JOIN q_norm q
    LEFT JOIN ludy_crm.help_collection col
      ON col.org_id = a.org_id
     AND col.id = a.collection_id
    WHERE a.org_id = ${ctx.orgId}::uuid
      AND a.status = 'published'
      AND (a.collection_id IS NULL OR col.archived_at IS NULL)
    ORDER BY
      CASE WHEN a.search @@ q.tsq THEN 0 ELSE 1 END ASC,
      fts_rank DESC,
      a.position ASC,
      a.updated_at DESC,
      a.id ASC
    LIMIT ${DY_CSKH_RAG_CANDIDATES_MAX}
  `.execute(ctx.trx);

  return rankOrgPublishedHelpArticles(rows, tokens, orgSlug, limit);
}

function parseStoredTriage(raw: unknown): DyConversationTriage | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zDyConversationTriage.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

async function readAiGates(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<{
  wordsAllowed: boolean;
  aiStopped: boolean;
}> {
  const [convSetting, aiGateRes] = await Promise.all([
    sql<{ auto_draft: boolean }>`
      SELECT auto_draft
      FROM ludy_kernel.conversation_setting
      WHERE org_id = ${ctx.orgId}::uuid
      LIMIT 1
    `.execute(ctx.trx),
    sql<{ ai_stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'conversation', 'conversations')))
        )
      ) AS ai_stopped
    `.execute(ctx.trx),
  ]);

  return {
    wordsAllowed: convSetting.rows[0]?.auto_draft ?? true,
    aiStopped: aiGateRes.rows[0]?.ai_stopped === true,
  };
}

// ---- Queries ----

export const dyCskhHelpRagSource = defineQuery({
  name: 'crm.dy_cskh.help_rag_source',
  input: zDyHelpReplyDraftInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<DyHelpRagSource> => {
    requireHumanAppUser(ctx);

    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'sender_unverified'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const [tenant, settings, gates, msgRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      ctx.trx
        .selectFrom('ludy_crm.help_center_settings')
        .select(['enabled'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      readAiGates(ctx),
      sql<{ direction: string; body: string }>`
        SELECT
          m.direction,
          pg_catalog.left(m.body, 600) AS body
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ${conv.id}::uuid
          AND m.direction IN ('in', 'out')
          AND m.platform_removed_at IS NULL
          AND m.hidden_at IS NULL
          AND pg_catalog.btrim(m.body) <> ''
          AND (
            (m.direction = 'out' AND (m.send_state IS NULL OR m.send_state = 'sent'))
            OR m.direction = 'in'
          )
        ORDER BY m.seq DESC, m.id DESC
        LIMIT ${DY_CSKH_RAG_MESSAGES_MAX}
      `.execute(ctx.trx),
    ]);

    const messages = msgRows.rows
      .reverse()
      .filter((r): r is { direction: 'in' | 'out'; body: string } => r.direction === 'in' || r.direction === 'out');
    const customerTexts = messages.filter((m) => m.direction === 'in').map((m) => m.body);
    const matchedArticles = await retrieveOrgPublishedHelpArticles(
      ctx,
      customerTexts,
      tenant.slug,
      DY_CSKH_RAG_ARTICLES_MAX,
    );

    const language: 'vi' | 'en' = input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');

    return {
      conversationId: conv.id,
      orgSlug: tenant.slug,
      orgName: tenant.name,
      portalEnabled: settings?.enabled === true,
      language,
      wordsAllowed: gates.wordsAllowed,
      aiStopped: gates.aiStopped,
      messages,
      matchedArticles,
    };
  },
});

export const dyCskhTriageSource = defineQuery({
  name: 'crm.dy_cskh.triage_source',
  input: zDyConversationTriageInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<DyTriageSource> => {
    requireStaffOrSystem(ctx);

    const convRows = await sql<{
      id: string;
      kind: string;
      last_seq: number;
      party_id: string | null;
      dy_triage: unknown;
      provider: string | null;
    }>`
      SELECT
        c.id,
        c.kind,
        c.last_seq,
        c.party_id,
        c.dy_triage,
        cc.provider
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = c.org_id
       AND cc.id = c.channel_connection_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.id = ${input.conversationId}::uuid
      LIMIT 1
    `.execute(ctx.trx);

    const conv = convRows.rows[0];
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    const [tenant, gates, msgRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      readAiGates(ctx),
      sql<{ body: string }>`
        SELECT pg_catalog.left(m.body, 600) AS body
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.conversation_id = ${conv.id}::uuid
          AND m.direction = 'in'
          AND m.platform_removed_at IS NULL
          AND m.hidden_at IS NULL
          AND pg_catalog.btrim(m.body) <> ''
        ORDER BY m.seq DESC, m.id DESC
        LIMIT ${DY_CSKH_TRIAGE_MESSAGES_MAX}
      `.execute(ctx.trx),
    ]);

    const inboundMessages = msgRows.rows.reverse().map((r) => r.body);
    const matchedArticles =
      inboundMessages.length > 0
        ? await retrieveOrgPublishedHelpArticles(ctx, inboundMessages, tenant.slug, 1)
        : [];

    return {
      conversationId: conv.id,
      language: input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi'),
      wordsAllowed: gates.wordsAllowed,
      aiStopped: gates.aiStopped,
      lastSeq: conv.last_seq,
      channelProvider: conv.provider ?? 'unknown',
      conversationKind: conv.kind,
      hasLinkedParty: conv.party_id !== null,
      hasMatchedHelpArticle: matchedArticles.length > 0,
      existingTriage: parseStoredTriage(conv.dy_triage),
      inboundMessages,
    };
  },
});

export const dyCskhTriageGet = defineQuery({
  name: 'crm.dy_cskh.triage_get',
  input: zDyConversationTriageGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<DyConversationTriageGetResult> => {
    requireHumanAppUser(ctx);

    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'dy_triage'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }
    return { triage: parseStoredTriage(conv.dy_triage) };
  },
});

// ---- Commands ----

export const dyCskhTriageSave = defineCommand({
  name: 'crm.dy_cskh.triage_save',
  input: zDyConversationTriageSaveInput,
  // Owner Decision A2: safe internal lead intent/score/tag metadata update; zero outbound sends.
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.conversation', id: input.conversationId }),
  handler: async (ctx, input): Promise<DyConversationTriage> => {
    requireStaffOrSystem(ctx);

    const updated = await ctx.trx
      .updateTable('ludy_kernel.conversation')
      .set({
        dy_triage: JSON.stringify(input.triage),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .returning('id')
      .executeTakeFirst();

    if (!updated) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
    }

    ctx.audit({
      conversationId: input.conversationId,
      intent: input.triage.intent,
      score: input.triage.score,
      tier: input.triage.tier,
      source: input.triage.source,
      lastSeq: input.triage.lastSeq,
      tagCount: input.triage.tags.length,
    });

    return input.triage;
  },
});

export const dyCskhCommands = [dyCskhTriageSave] as const;
export const dyCskhQueries = [dyCskhHelpRagSource, dyCskhTriageSource, dyCskhTriageGet] as const;
