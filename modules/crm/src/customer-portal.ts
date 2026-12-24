// SPDX-License-Identifier: AGPL-3.0-only
// Unified Customer Self-Service Hub (/-/customer#<token>) and Dy Inbox Link Suggestion (#12389, Wave F3).
// - Opaque 43-char 256-bit base64url tokens are stored SHA-256 hashed only (`ludy_crm.customer_portal_link`);
//   raw tokens are returned once on create/rotate and never persisted, audited, or exported.
// - Links bind to the canonical keeper party (`duplicate_of IS NULL`) and stop immediately on revocation,
//   expiration, or PDPL party erasure (`erased_at IS NOT NULL`).
// - Dy inbox link suggestion uses deterministic keyword detection on recent inbound customer messages and
//   checks ALL AI kill switches (global 'ai', org kill switch, module 'crm' kill switch, and
//   `conversation_setting.auto_draft`) before optional wording polish, guaranteeing 100% AI-off parity.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  CUSTOMER_PORTAL_LINK_DEFAULT_DAYS,
  CUSTOMER_PORTAL_LINK_MAX_DAYS,
  CUSTOMER_PORTAL_LINKS_MAX,
  CUSTOMER_PORTAL_PAGE_PATH,
  zCustomerPortalLinkCreate,
  zCustomerPortalLinkListInput,
  zCustomerPortalLinkRevoke,
  zId,
  type CustomerPortalInquiryTopic,
  type CustomerPortalLinkCreated,
  type CustomerPortalLinkListResult,
  type CustomerPortalLinkRevoked,
  type CustomerPortalLinkSummary,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;
const LINKS_LIST_MAX = 50;
const INQUIRY_MESSAGES_MAX = 5;
const INQUIRY_BODY_SCAN_MAX = 600;

const iso = (value: Date | string): string => new Date(value).toISOString();

export const newCustomerPortalToken = (): string => randomBytes(32).toString('base64url');
export const customerPortalTokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

function assertUserEditor(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới quản lý được liên kết cổng khách hàng');
  }
  return actor.userId;
}

interface CanonicalPartyRow {
  id: string;
  erased_at: Date | null;
}

async function resolveCanonicalParty(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
  lock = false,
): Promise<CanonicalPartyRow | null> {
  const { rows } = await sql<CanonicalPartyRow>`
    WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
      SELECT p.id, p.duplicate_of, 1
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${partyId}::uuid
      UNION ALL
      SELECT p.id, p.duplicate_of, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
    ),
    canonical AS (
      SELECT id FROM party_chain WHERE duplicate_of IS NULL ORDER BY depth DESC LIMIT 1
    )
    SELECT p.id, p.erased_at
    FROM ludy_kernel.party p
    JOIN canonical c ON c.id = p.id
    WHERE p.org_id = ${ctx.orgId}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ?? null;
}

function foldInquiryText(raw: string): string {
  return raw
    .slice(0, INQUIRY_BODY_SCAN_MAX)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const TOPIC_PATTERNS: ReadonlyArray<{ topic: CustomerPortalInquiryTopic; patterns: readonly RegExp[] }> = [
  {
    topic: 'order',
    patterns: [
      /\bdon hang\b/,
      /\bma van don\b/,
      /\bvan don\b/,
      /\btrang thai don\b/,
      /\bgiao hang\b/,
      /\bship(?:ping|ment)?\b/,
      /\bthanh toan don\b/,
      /\bvietqr\b/,
      /\bchuyen khoan\b/,
      /\bhoa don\b/,
      /\border status\b/,
      /\bmy order\b/,
      /\btracking\b/,
      /\bdelivery status\b/,
      /\binvoice\b/,
      /\bpayment link\b/,
      /\bpay my order\b/,
    ],
  },
  {
    topic: 'quote',
    patterns: [
      /\bbao gia\b/,
      /\bbang gia\b/,
      /\bxem lai bao gia\b/,
      /\blink bao gia\b/,
      /\bquotation\b/,
      /\bquotes?\b/,
      /\bproposal\b/,
      /\bestimate\b/,
    ],
  },
  {
    topic: 'retainer',
    patterns: [
      /\bgoi dinh ky\b/,
      /\bgoi duy tri\b/,
      /\bgoi thang\b/,
      /\bgia han\b/,
      /\bchu ky (?:thanh toan|gia han|goi)\b/,
      /\bretainer\b/,
      /\bsubscription\b/,
      /\brenewal\b/,
      /\brecurring\b/,
      /\bmonthly plan\b/,
    ],
  },
  {
    topic: 'booking',
    patterns: [
      /\blich hen\b/,
      /\bdat lich\b/,
      /\bgio hen\b/,
      /\bcuoc hen\b/,
      /\bbookings?\b/,
      /\bappointment\b/,
      /\bmeeting time\b/,
      /\breschedule\b/,
    ],
  },
  {
    topic: 'general',
    patterns: [
      /\blich su mua\b/,
      /\bxem lai don\b/,
      /\bcong khach hang\b/,
      /\blink theo doi\b/,
      /\bcustomer portal\b/,
      /\bself[- ]service\b/,
      /\border history\b/,
      /\btracking link\b/,
    ],
  },
];

// Deterministic VI/EN detector for inbound customer messages asking about orders, quotes, retainers, bookings, or history.
export function detectCustomerPortalInquiryTopics(messages: readonly string[]): CustomerPortalInquiryTopic[] {
  const combined = messages
    .slice(0, INQUIRY_MESSAGES_MAX)
    .map(foldInquiryText)
    .filter((line) => line.length > 0)
    .join('\n');
  if (combined.length === 0) return [];
  const found: CustomerPortalInquiryTopic[] = [];
  for (const entry of TOPIC_PATTERNS) {
    if (entry.patterns.some((re) => re.test(combined))) {
      found.push(entry.topic);
    }
  }
  return found;
}

// Create (or rotate) a Unified Customer Self-Service Hub link (`/-/customer#<token>`) for a contact (#12389).
// `noIdempotency: true` because raw tokens are never stored and must never be replayed out of idempotency_key.response.
export const customerPortalLinkCreate = defineCommand({
  name: 'crm.customer_portal.link_create',
  input: zCustomerPortalLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  noIdempotency: true,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<CustomerPortalLinkCreated> => {
    const userId = assertUserEditor(ctx.actor);
    const canonical = await resolveCanonicalParty(ctx, input.partyId, true);
    if (!canonical) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    if (canonical.erased_at !== null) {
      throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã được xóa dữ liệu cá nhân nên không thể tạo liên kết cổng khách hàng');
    }

    let rotatedCount = 0;
    if (input.rotate) {
      const { rows: revoked } = await sql<{ id: string }>`
        WITH RECURSIVE cluster(id, depth) AS (
          SELECT p.id, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        UPDATE ludy_crm.customer_portal_link cpl
           SET revoked_at = ${ctx.now},
               revoked_by = ${userId}::uuid
         WHERE cpl.org_id = ${ctx.orgId}::uuid
           AND cpl.revoked_at IS NULL
           AND (cpl.expires_at IS NULL OR cpl.expires_at > ${ctx.now})
           AND cpl.party_id IN (SELECT id FROM cluster)
        RETURNING cpl.id`.execute(ctx.trx);
      rotatedCount = revoked.length;
    }

    const { rows: liveLinks } = await sql<{ id: string }>`
      WITH RECURSIVE cluster(id, depth) AS (
        SELECT p.id, 1
          FROM ludy_kernel.party p
         WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
        UNION
        SELECT p.id, c.depth + 1
          FROM cluster c
          JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
         WHERE c.depth < 10
      )
      SELECT cpl.id
        FROM ludy_crm.customer_portal_link cpl
       WHERE cpl.org_id = ${ctx.orgId}::uuid
         AND cpl.revoked_at IS NULL
         AND (cpl.expires_at IS NULL OR cpl.expires_at > ${ctx.now})
         AND cpl.party_id IN (SELECT id FROM cluster)
       ORDER BY cpl.created_at ASC, cpl.id ASC`.execute(ctx.trx);

    let evictedCount = 0;
    if (liveLinks.length >= CUSTOMER_PORTAL_LINKS_MAX) {
      const toEvict = liveLinks.slice(0, liveLinks.length - CUSTOMER_PORTAL_LINKS_MAX + 1).map((l) => l.id);
      const evicted = await ctx.trx
        .updateTable('ludy_crm.customer_portal_link')
        .set({ revoked_at: ctx.now, revoked_by: userId })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', toEvict)
        .where('revoked_at', 'is', null)
        .returning('id')
        .execute();
      evictedCount = evicted.length;
    }

    let expiresAt: Date | null = null;
    if (input.expiresInDays !== null) {
      const days = input.expiresInDays ?? CUSTOMER_PORTAL_LINK_DEFAULT_DAYS;
      // Stay safely inside the DB CHECK `expires_at <= created_at + interval '365 days'`.
      const durationMs = days >= CUSTOMER_PORTAL_LINK_MAX_DAYS ? days * DAY_MS - 60_000 : days * DAY_MS;
      expiresAt = new Date(ctx.now.getTime() + durationMs);
    }

    const token = newCustomerPortalToken();
    const row = await ctx.trx
      .insertInto('ludy_crm.customer_portal_link')
      .values({
        org_id: ctx.orgId,
        party_id: canonical.id,
        token_sha256: customerPortalTokenHash(token),
        expires_at: expiresAt,
        created_by: userId,
        created_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      partyId: input.partyId,
      canonicalPartyId: canonical.id,
      linkId: row.id,
      rotated: Boolean(input.rotate),
      rotatedCount,
      evictedCount,
      hasExpiry: expiresAt !== null,
    });
    return {
      linkId: row.id,
      partyId: input.partyId,
      canonicalPartyId: canonical.id,
      token,
      path: `${CUSTOMER_PORTAL_PAGE_PATH}#${token}`,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      rotatedCount,
      evictedCount,
    };
  },
});

export const customerPortalLinkRevoke = defineCommand({
  name: 'crm.customer_portal.link_revoke',
  input: zCustomerPortalLinkRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<CustomerPortalLinkRevoked> => {
    const userId = assertUserEditor(ctx.actor);
    const peek = await ctx.trx
      .selectFrom('ludy_crm.customer_portal_link')
      .select(['id', 'party_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .executeTakeFirst();
    if (!peek) {
      throw new DomainError('CUSTOMER_PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng này');
    }
    // Lock the canonical party BEFORE any customer_portal_link row (matching link_create lock order) so
    // concurrent revokeAll / rotate / link_create calls serialize cleanly without deadlocks or missed links.
    const canonical = input.revokeAll ? await resolveCanonicalParty(ctx, peek.party_id, true) : null;
    const link = await ctx.trx
      .selectFrom('ludy_crm.customer_portal_link')
      .select(['id', 'party_id', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .forUpdate()
      .executeTakeFirst();
    if (!link) {
      throw new DomainError('CUSTOMER_PORTAL_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết cổng khách hàng này');
    }
    let revokedAt = link.revoked_at;
    let revokedCount = 0;
    if (input.revokeAll) {
      const rootPartyId = canonical?.id ?? link.party_id;
      const { rows: revoked } = await sql<{ id: string }>`
        WITH RECURSIVE cluster(id, depth) AS (
          SELECT p.id, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${rootPartyId}::uuid
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        UPDATE ludy_crm.customer_portal_link cpl
           SET revoked_at = ${ctx.now},
               revoked_by = ${userId}::uuid
         WHERE cpl.org_id = ${ctx.orgId}::uuid
           AND cpl.revoked_at IS NULL
           AND (cpl.id = ${link.id}::uuid OR cpl.party_id IN (SELECT id FROM cluster))
        RETURNING cpl.id`.execute(ctx.trx);
      revokedCount = revoked.length;
      if (revokedAt === null || revokedCount > 0) {
        revokedAt = revokedAt ?? ctx.now;
      }
      if (revokedCount > 0) {
        ctx.audit({ linkId: link.id, partyId: link.party_id, revokeAll: true, revokedCount });
      }
    } else if (revokedAt === null) {
      await ctx.trx
        .updateTable('ludy_crm.customer_portal_link')
        .set({ revoked_at: ctx.now, revoked_by: userId })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', link.id)
        .where('revoked_at', 'is', null)
        .execute();
      revokedAt = ctx.now;
      revokedCount = 1;
      ctx.audit({ linkId: link.id, partyId: link.party_id, revokeAll: false, revokedCount: 1 });
    }
    return {
      linkId: link.id,
      partyId: link.party_id,
      revokedAt: iso(revokedAt ?? ctx.now),
      revokedCount,
    };
  },
});

export const customerPortalLinksList = defineQuery({
  name: 'crm.customer_portal.links_list',
  input: zCustomerPortalLinkListInput,
  access: ALL,
  handler: async (ctx, input): Promise<CustomerPortalLinkListResult> => {
    const canonical = await resolveCanonicalParty(ctx, input.partyId, false);
    if (!canonical) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    const [{ rows }, { rows: activeCountRows }] = await Promise.all([
      sql<{
        id: string;
        party_id: string;
        expires_at: Date | string | null;
        created_at: Date | string;
        revoked_at: Date | string | null;
        first_viewed_at: Date | string | null;
        last_viewed_at: Date | string | null;
        views: number;
      }>`
        WITH RECURSIVE cluster(id, depth) AS (
          SELECT p.id, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        SELECT cpl.id, cpl.party_id, cpl.expires_at, cpl.created_at,
               cpl.revoked_at, cpl.first_viewed_at, cpl.last_viewed_at, cpl.views
          FROM ludy_crm.customer_portal_link cpl
         WHERE cpl.org_id = ${ctx.orgId}::uuid
           AND cpl.party_id IN (SELECT id FROM cluster)
         ORDER BY (cpl.revoked_at IS NULL AND (cpl.expires_at IS NULL OR cpl.expires_at > now())) DESC,
                  cpl.created_at DESC,
                  cpl.id DESC
         LIMIT ${LINKS_LIST_MAX}`.execute(ctx.trx),
      sql<{ active_count: string }>`
        WITH RECURSIVE cluster(id, depth) AS (
          SELECT p.id, 1
            FROM ludy_kernel.party p
           WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
          UNION
          SELECT p.id, c.depth + 1
            FROM cluster c
            JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
           WHERE c.depth < 10
        )
        SELECT count(*)::text AS active_count
          FROM ludy_crm.customer_portal_link cpl
         WHERE cpl.org_id = ${ctx.orgId}::uuid
           AND cpl.party_id IN (SELECT id FROM cluster)
           AND cpl.revoked_at IS NULL
           AND (cpl.expires_at IS NULL OR cpl.expires_at > now())`.execute(ctx.trx),
    ]);

    const nowMs = Date.now();
    const partyErased = canonical.erased_at !== null;
    const links: CustomerPortalLinkSummary[] = rows.map((row) => {
      const active =
        !partyErased &&
        row.revoked_at === null &&
        (row.expires_at === null || new Date(row.expires_at).getTime() > nowMs);
      return {
        id: row.id,
        partyId: row.party_id,
        expiresAt: row.expires_at ? iso(row.expires_at) : null,
        createdAt: iso(row.created_at),
        revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
        firstViewedAt: row.first_viewed_at ? iso(row.first_viewed_at) : null,
        lastViewedAt: row.last_viewed_at ? iso(row.last_viewed_at) : null,
        views: Number(row.views ?? 0),
        active,
      };
    });
    const activeLink = links.find((l) => l.active) ?? null;
    const activeCount = partyErased ? 0 : Number(activeCountRows[0]?.active_count ?? 0);
    return {
      partyId: input.partyId,
      canonicalPartyId: canonical.id,
      hasActiveLink: activeLink !== null,
      activeLinkId: activeLink?.id ?? null,
      activeCount,
      links,
    };
  },
});

export interface CustomerPortalInboxSuggestionSource {
  conversationId: string;
  partyId: string | null;
  hasActivePortalLink: boolean;
  activeLinkId: string | null;
  portalUrlVerified: boolean;
  topics: CustomerPortalInquiryTopic[];
  eligible: boolean;
  localizationPack: LocalizationPack;
  sellerName: string;
  aiBlocked: boolean;
}

const zInboxSuggestSourceInput = z.strictObject({
  conversationId: zId,
  portalTokenSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

// Reads minimal zero-PII signals from a conversation under caller RLS (respecting conversation_access)
// to decide whether Dy should suggest attaching the customer's active portal hub link in an Inbox reply draft (#12389).
export const customerPortalInboxSuggestionSource = defineQuery({
  name: 'crm.customer_portal.inbox_suggestion_source',
  input: zInboxSuggestSourceInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<CustomerPortalInboxSuggestionSource> => {
    const conv = await ctx.trx
      .selectFrom('ludy_kernel.conversation')
      .select(['id', 'party_id', 'kind', 'party_linked_by', 'sender_unverified'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.conversationId)
      .executeTakeFirst();
    if (!conv) {
      throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy hội thoại này');
    }

    const [messages, tenant, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.conversation_message')
        .select(['body'])
        .where('org_id', '=', ctx.orgId)
        .where('conversation_id', '=', conv.id)
        .where('direction', '=', 'in')
        .where('body', 'is not', null)
        .orderBy('seq', 'desc')
        .limit(INQUIRY_MESSAGES_MAX)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked`.execute(ctx.trx),
    ]);

    const topics = detectCustomerPortalInquiryTopics(
      messages.map((m) => m.body).filter((b): b is string => typeof b === 'string'),
    );

    // Never suggest private customer portal capability links in public comment threads, leads,
    // AI-grant-linked contacts (`party_linked_by !== 'person'`), or unverified sender threads (`sender_unverified`).
    const verifiedPrivateThread =
      (conv.kind === 'direct' || conv.kind === 'email') &&
      conv.party_linked_by === 'person' &&
      conv.sender_unverified !== true;
    let canonicalPartyId: string | null = null;
    let activeLinkId: string | null = null;
    let portalUrlVerified = false;
    if (verifiedPrivateThread && conv.party_id) {
      const canonical = await resolveCanonicalParty(ctx, conv.party_id, false);
      if (canonical && canonical.erased_at === null) {
        canonicalPartyId = canonical.id;
        const { rows: linkRows } = await sql<{ id: string }>`
          WITH RECURSIVE cluster(id, depth) AS (
            SELECT p.id, 1
              FROM ludy_kernel.party p
             WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
            UNION
            SELECT p.id, c.depth + 1
              FROM cluster c
              JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
             WHERE c.depth < 10
          )
          SELECT cpl.id
            FROM ludy_crm.customer_portal_link cpl
           WHERE cpl.org_id = ${ctx.orgId}::uuid
             AND cpl.revoked_at IS NULL
             AND (cpl.expires_at IS NULL OR cpl.expires_at > now())
             AND cpl.party_id IN (SELECT id FROM cluster)
           ORDER BY cpl.created_at DESC, cpl.id DESC
           LIMIT 1`.execute(ctx.trx);
        activeLinkId = linkRows[0]?.id ?? null;

        if (activeLinkId !== null && input.portalTokenSha256) {
          const { rows: matchRows } = await sql<{ id: string }>`
            WITH RECURSIVE cluster(id, depth) AS (
              SELECT p.id, 1
                FROM ludy_kernel.party p
               WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${canonical.id}::uuid
              UNION
              SELECT p.id, c.depth + 1
                FROM cluster c
                JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of = c.id
               WHERE c.depth < 10
            )
            SELECT cpl.id
              FROM ludy_crm.customer_portal_link cpl
             WHERE cpl.org_id = ${ctx.orgId}::uuid
               AND cpl.token_sha256 = ${input.portalTokenSha256}
               AND cpl.revoked_at IS NULL
               AND (cpl.expires_at IS NULL OR cpl.expires_at > now())
               AND cpl.party_id IN (SELECT id FROM cluster)
             LIMIT 1`.execute(ctx.trx);
          portalUrlVerified = matchRows.length > 0;
        }
      }
    }

    const hasActivePortalLink = activeLinkId !== null;
    const eligible = verifiedPrivateThread && topics.length > 0 && canonicalPartyId !== null && hasActivePortalLink;
    return {
      conversationId: conv.id,
      partyId: canonicalPartyId,
      hasActivePortalLink,
      activeLinkId,
      portalUrlVerified,
      topics,
      eligible,
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      sellerName: (tenant?.name ?? '').trim() || 'Shop',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export const customerPortalCommands = [
  customerPortalLinkCreate,
  customerPortalLinkRevoke,
];

export const customerPortalQueries = [
  customerPortalLinksList,
  customerPortalInboxSuggestionSource,
];
