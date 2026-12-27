// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Customer Support Help Center Slice 2 (#13307, docs/plan/help-center.md):
// 1. Dy MCP read (`crm.mcp.help_articles` / `ludy_help_articles_search`):
//    - Owner/admin company grants holding `ludy.read` only (refuses member-bound grants, member/viewer roles,
//      browser sessions, and cross-org callers).
//    - Returns `{ enabled: false, articles: [], truncated: false, tainted: true }` when Help Center is disabled.
//    - Refuses when the `crm` app is turned off for the org.
//    - Returns ONLY published articles in active collections (never drafts, archived articles, or articles in
//      archived collections), bounded to <= 10 articles and <= 2000-char excerpt, accent-insensitive Vietnamese search
//      in Postgres before bounding, punctuation-only query returns empty, control/bidi characters stripped,
//      accidental inline PII redacted, `tainted: true`, canonical public URL, and zero PII / internal columns.
// 2. Metered Inbox FAQ draft extraction (`crm.help_center.faq_extract_source` + `draftHelpArticleForConversation`):
//    - Refuses viewer role, MCP grants, plain member without direct-thread access, and cross-org callers.
//    - Enforces AI off / kill switches -> `{ ai: 'off', article: null, tainted: true }`,
//      `auto_draft = false` -> `{ ai: 'words_off', article: null, tainted: true }`,
//      unresolved / unanswered threads -> `{ ai: 'no_text', article: null, tainted: true }`.
//    - Enforces AI budget meter (`AiBudgetExhaustedError` -> `{ ai: 'budget', article: null, tainted: true }`).
//    - Validates `collectionId` before spending AI tokens and forwards it to `article_create`.
//    - Excludes hidden messages (`hidden_at IS NOT NULL`), scrubs multi-author comment PII before calling the model,
//      refuses unsafe output without writing, and writes ONLY `status = 'draft'` (`publishedAt = null`) via
//      `Runtime.execute('crm.help_center.article_create', ...)`, matching `zHelpArticleDraftFromConversationResult`.
// 3. Slice 1 P2 polish: `crm.help_center.starter_seed` safely handles repeated seeding without `23505`.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, draftHelpArticleFromConversationWithDy, withAiScope, type AiConfig, type AiMeter } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zHelpArticleDraftFromConversationResult, type HelpArticleItem, type HelpCollectionItem } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type McpHelpArticles } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { draftHelpArticleForConversation, helpCenterFaqAi } from '../../src/help-center-ai.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const STUB_AI_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' };
const HIDDEN_IN_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const RESULT_KEYS = ['articles', 'enabled', 'tainted', 'truncated'];
const ARTICLE_KEYS = [
  'collectionSlug',
  'collectionTitle',
  'excerpt',
  'id',
  'slug',
  'summary',
  'tainted',
  'title',
  'updatedAt',
  'url',
];

suite('Help Center Slice 2: Dy MCP article search & metered FAQ draft extraction (#13307)', () => {
  const dbName = `ludy_test_help_slice2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-owner-${randomUUID().slice(0, 8)}@help-slice2.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-admin-${randomUUID().slice(0, 8)}@help-slice2.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-member-${randomUUID().slice(0, 8)}@help-slice2.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@help-slice2.test`,
      name: null,
    });
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    await queryAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
      );
      return grantId;
    };

    const mcpActor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, slug, owner, admin, member, viewer, grant, mcpActor };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('gates crm.mcp.help_articles to company owner/admin grants, hides disabled/draft/archived content, strips control chars & inline PII, and honors crm app switch', async () => {
    const a = await setupOrg('alpha');
    const b = await setupOrg('beta');

    const ownerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    const adminGrant = await a.grant(a.admin, ['ludy.read'], 'company');
    const memberBoundGrant = await a.grant(a.owner, ['ludy.read'], 'member');
    const memberRoleGrant = await a.grant(a.member, ['ludy.read'], 'company');
    const betaGrant = await b.grant(b.owner, ['ludy.read'], 'company');

    const ownerMcp = a.mcpActor(a.owner, ownerGrant, ['ludy.read'], 'company');
    const adminMcp = a.mcpActor(a.admin, adminGrant, ['ludy.read'], 'company');
    const memberBoundMcp = a.mcpActor(a.owner, memberBoundGrant, ['ludy.read'], 'member');
    const memberRoleMcp = a.mcpActor(a.member, memberRoleGrant, ['ludy.read'], 'company');
    const betaMcp = b.mcpActor(b.owner, betaGrant, ['ludy.read'], 'company');

    // Refuses browser session, member-bound grant, member role company grant (401 MCP_GRANT_INVALID), and cross-org caller.
    expect((await refusal(rt.query('crm.mcp.help_articles', {}, { actor: asUser(a.owner), orgId: a.orgId }))).status).toBe(403);
    expect((await refusal(rt.query('crm.mcp.help_articles', {}, { actor: memberBoundMcp, orgId: a.orgId }))).status).toBe(403);
    const demotedErr = await refusal(rt.query('crm.mcp.help_articles', {}, { actor: memberRoleMcp, orgId: a.orgId }));
    expect(demotedErr.status).toBe(401);
    expect(demotedErr.code).toBe('MCP_GRANT_INVALID');
    expect((await refusal(rt.query('crm.mcp.help_articles', {}, { actor: betaMcp, orgId: a.orgId }))).status).toBe(401);

    // Seed starter articles (idempotent even when run twice).
    const seed1 = await rt.execute<{ createdArticles: number }>('crm.help_center.starter_seed', { publish: true }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(seed1.createdArticles).toBe(4);
    const seed2 = await rt.execute<{ createdArticles: number; skippedArticles: number }>('crm.help_center.starter_seed', { publish: true }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(seed2.createdArticles).toBe(0);
    expect(seed2.skippedArticles).toBe(4);

    // Portal is disabled by default -> returns enabled: false and zero articles.
    const disabledRes = await rt.query<McpHelpArticles>('crm.mcp.help_articles', {}, { actor: ownerMcp, orgId: a.orgId });
    expect(disabledRes).toEqual({ enabled: false, articles: [], truncated: false, tainted: true });

    // Enable portal and add draft, archived, archived-collection, and long/bidi/inline-PII published articles.
    await rt.execute(
      'crm.help_center.settings_save',
      { enabled: true, supportEmail: 'secret-support@alpha.test' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    const archivedCol = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Old Topic', slug: 'old-topic' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        collectionId: archivedCol.id,
        slug: 'hidden-in-archived-col',
        title: 'Bài trong chủ đề lưu trữ',
        bodyMd: 'Không được lộ qua MCP',
        status: 'published',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute(
      'crm.help_center.collection_archive',
      { id: archivedCol.id, archived: true },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'draft-secret',
        title: 'Bản nháp nội bộ đổi trả',
        bodyMd: 'Chưa xuất bản',
        status: 'draft',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'archived-secret',
        title: 'Bài cũ đã lưu trữ đổi trả',
        bodyMd: 'Đã lưu trữ',
        status: 'archived',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'long-published',
        title: 'Hướng dẫn\u202Ekiểm tra\u0007đơn hàng',
        summary: 'Tóm tắt\u202Ean toàn gọi 0912345678 hoặc leak@customer.test đơn DH-2026-0099',
        bodyMd: 'Chi tiết đổi trả dài '.repeat(200),
        status: 'published',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    // Search accent-insensitively as admin company grant, including tokens split across collection title and article content.
    const found = await rt.query<McpHelpArticles>(
      'crm.mcp.help_articles',
      { query: 'chinh sach doi tra', limit: 10 },
      { actor: adminMcp, orgId: a.orgId },
    );
    expect(Object.keys(found).sort()).toEqual(RESULT_KEYS);
    expect(found.enabled).toBe(true);
    expect(found.tainted).toBe(true);
    expect(found.articles.some((art) => art.slug === 'chinh-sach-doi-tra')).toBe(true);
    expect(found.articles.some((art) => art.slug === 'draft-secret')).toBe(false);
    expect(found.articles.some((art) => art.slug === 'archived-secret')).toBe(false);
    expect(found.articles.some((art) => art.slug === 'hidden-in-archived-col')).toBe(false);

    const shippingCol = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Giao hàng', slug: 'giao-hang-topic' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        collectionId: shippingCol.id,
        slug: 'thoi-gian-van-chuyen',
        title: 'Thời gian vận chuyển',
        bodyMd: 'Trong vòng 3 ngày làm việc.',
        status: 'published',
      },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    const splitFound = await rt.query<McpHelpArticles>(
      'crm.mcp.help_articles',
      { query: 'giao hang thoi gian', limit: 10 },
      { actor: adminMcp, orgId: a.orgId },
    );
    expect(splitFound.articles.some((art) => art.slug === 'thoi-gian-van-chuyen')).toBe(true);

    // Punctuation-only query returns empty (not unfiltered list).
    const punct = await rt.query<McpHelpArticles>('crm.mcp.help_articles', { query: '!!!', limit: 10 }, { actor: adminMcp, orgId: a.orgId });
    expect(punct).toEqual({ enabled: true, articles: [], truncated: false, tainted: true });

    // Check strict projection, excerpt length bound, bidi stripping, inline PII redaction, and canonical public URL via toolsFor.
    const searchTool = toolsFor(
      rt,
      ownerMcp,
      a.orgId,
      new DraftBudget(),
      new McpWriteBudget(),
      undefined,
      'https://app.ludy.vn/',
    ).find((t) => t.name === 'ludy_help_articles_search');
    expect(searchTool).toBeDefined();

    const viaTool = (await searchTool!.read({ query: 'huong dan kiem tra chi tiet doi tra dai', limit: 10 })) as unknown as McpHelpArticles;
    expect(viaTool.enabled).toBe(true);
    expect(viaTool.articles.length).toBe(1);
    const longArt = viaTool.articles[0]!;
    expect(Object.keys(longArt).sort()).toEqual(ARTICLE_KEYS);
    expect(longArt.slug).toBe('long-published');
    expect(longArt.url).toBe(`https://app.ludy.vn/-/help/${encodeURIComponent(a.slug)}/long-published`);
    expect(longArt.excerpt.length).toBeLessThanOrEqual(2000);
    expect(HIDDEN_IN_LINE.test(longArt.title)).toBe(false);
    expect(HIDDEN_IN_LINE.test(longArt.summary)).toBe(false);
    expect(longArt.summary).not.toContain('0912345678');
    expect(longArt.summary).not.toContain('leak@customer.test');
    expect(longArt.summary).not.toContain('DH-2026-0099');
    expect(longArt.tainted).toBe(true);
    expect(JSON.stringify(viaTool)).not.toContain('secret-support@alpha.test');
    expect(JSON.stringify(viaTool)).not.toContain('updatedBy');
    expect(JSON.stringify(viaTool)).not.toContain(a.owner);

    // Turning off the crm app refuses crm.mcp.help_articles with MODULE_OFF.
    await queryAdmin('UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, $2) WHERE org_id = $1', [a.orgId, 'crm']);
    const modOffErr = await refusal(rt.query('crm.mcp.help_articles', {}, { actor: ownerMcp, orgId: a.orgId }));
    expect(modOffErr.code).toBe('MODULE_OFF');
  });

  it('extracts PII-scrubbed draft-only FAQ from resolved Inbox threads via AI meter, honors auto_draft/kill switches/budget/hidden/multi-author/collectionId', async () => {
    const a = await setupOrg('faq-org');
    const b = await setupOrg('other-org');

    const activeCollection = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Đổi trả', slug: 'doi-tra-faq' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const archivedCollection = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Cũ', slug: 'cu-faq' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rt.execute(
      'crm.help_center.collection_archive',
      { id: archivedCollection.id, archived: true },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    // Create a primary customer party + second commenter identity and a resolved conversation + open conversation.
    const partyId = randomUUID();
    const connectionId = randomUUID();
    const identityId = randomUUID();
    const secondIdentityId = randomUUID();
    const conversationId = randomUUID();
    const openConvId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, phone, email, address)
       VALUES ($1, $2, 'person', 'Nguyễn Thị Lan', '0912345678', 'lan.nguyen@example.com', '45 Hai Bà Trưng, Quận 1')`,
      [a.orgId, partyId],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook_page', 'fb-page-1', 'Shop Alpha', 'active', $3)`,
      [a.orgId, connectionId, a.owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'ext-cust-1', 'Lan Nguyễn'), ($1, $3, 'facebook', 'ext-cust-2', 'Trần Quốc Bảo')`,
      [a.orgId, identityId, secondIdentityId],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation (org_id, id, kind, channel_connection_id, external_thread_id, identity_id, party_id, status, last_seq, resolved_at, resolved_by, last_message_at, last_inbound_at)
       VALUES
         ($1, $2, 'direct', $3, 'ext-thread-1', $4, $5, 'resolved', 4, now(), $6, now(), now()),
         ($1, $7, 'direct', $3, 'ext-thread-2', $4, $5, 'new', 1, NULL, NULL, now(), now())`,
      [a.orgId, conversationId, connectionId, identityId, partyId, a.owner, openConvId],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at)
       VALUES
         ($1, $2, $3, $4, 'direct', 1, 'in', now() - interval '4 minutes', now() - interval '4 minutes', 'contact', NULL, $5, 'Chào shop, mình là Nguyễn Thị Lan, SĐT 0912345678, email lan.nguyen@example.com, đơn #DH-9081 giao tới 45 Hai Bà Trưng, Quận 1 có được đổi size không ạ?', true, true, NULL, NULL),
         ($1, $6, $3, $4, 'direct', 2, 'in', now() - interval '3 minutes', now() - interval '3 minutes', 'contact', NULL, $7, 'Trần Quốc Bảo cũng muốn hỏi thời hạn đổi size ạ.', true, true, NULL, NULL),
         ($1, $8, $3, $4, 'direct', 3, 'in', now() - interval '2 minutes', now() - interval '2 minutes', 'contact', NULL, $5, 'HIDDEN_SPAM_SNIPPET_MUST_NOT_APPEAR', true, true, NULL, now()),
         ($1, $9, $3, $4, 'direct', 4, 'out', now() - interval '1 minute', now() - interval '1 minute', 'member', $10, NULL, 'Dạ shop hỗ trợ đổi size miễn phí trong vòng 7 ngày kể từ khi nhận hàng nếu còn nguyên tem mác ạ.', true, false, 'sent', NULL),
         ($1, $11, $12, $4, 'direct', 1, 'in', now(), now(), 'contact', NULL, $5, 'Shop ơi đơn em tới đâu rồi?', true, true, NULL, NULL)`,
      [
        a.orgId,
        randomUUID(),
        conversationId,
        connectionId,
        identityId,
        randomUUID(),
        secondIdentityId,
        randomUUID(),
        randomUUID(),
        a.admin,
        randomUUID(),
        openConvId,
      ],
    );

    // Viewer, MCP grant, plain member without direct-thread permission, and cross-org caller are refused.
    expect((await refusal(rt.query('crm.help_center.faq_extract_source', { conversationId }, { actor: asUser(a.viewer), orgId: a.orgId }))).status).toBe(403);
    const ownerGrant = await a.grant(a.owner, ['ludy.read'], 'company');
    expect((await refusal(rt.query('crm.help_center.faq_extract_source', { conversationId }, { actor: a.mcpActor(a.owner, ownerGrant, ['ludy.read'], 'company'), orgId: a.orgId }))).status).toBe(403);
    expect((await refusal(rt.query('crm.help_center.faq_extract_source', { conversationId }, { actor: asUser(a.member), orgId: a.orgId }))).status).toBe(404);
    expect((await refusal(rt.query('crm.help_center.faq_extract_source', { conversationId }, { actor: asUser(b.owner), orgId: b.orgId }))).status).toBe(404);

    // Archived collectionId fails BEFORE calling AI.
    expect((await refusal(rt.query('crm.help_center.faq_extract_source', { conversationId, collectionId: archivedCollection.id }, { actor: asUser(a.admin), orgId: a.orgId }))).status).toBe(404);

    // AI off when reader is null -> { ai: 'off', article: null, tainted: true }.
    const offRes = await draftHelpArticleForConversation(
      rt,
      helpCenterFaqAi(null, new DraftBudget()),
      a.orgId,
      asUser(a.admin),
      { conversationId },
    );
    expect(offRes).toEqual({ ai: 'off', article: null, tainted: true });
    expect(zHelpArticleDraftFromConversationResult.parse(offRes)).toEqual(offRes);

    // Budget exhausted -> { ai: 'budget', article: null, tainted: true } and writes zero articles.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    const budgetAi = helpCenterFaqAi(
      {
        draftHelpArticleFromConversation: (inp) =>
          draftHelpArticleFromConversationWithDy(STUB_AI_CONFIG, inp, {
            generator: async () => {
              throw new Error('should not call model when budget exhausted');
            },
          }),
      },
      new DraftBudget(),
    );
    const budgetRes = await withAiScope({ orgId: a.orgId, meter: exhaustedMeter }, () =>
      draftHelpArticleForConversation(rt, budgetAi, a.orgId, asUser(a.admin), { conversationId }),
    );
    expect(budgetRes).toEqual({ ai: 'budget', article: null, tainted: true });

    // Unresolved conversation -> { ai: 'no_text', article: null, tainted: true } without spending tokens.
    const recordedFeatures: string[] = [];
    const allowMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        recordedFeatures.push(call.feature);
      },
    };
    const openRes = await withAiScope({ orgId: a.orgId, meter: allowMeter }, () =>
      draftHelpArticleForConversation(rt, budgetAi, a.orgId, asUser(a.admin), { conversationId: openConvId }),
    );
    expect(openRes).toEqual({ ai: 'no_text', article: null, tainted: true });

    // Unsafe model output (leaking customer PII) -> refused, zero articles written.
    const leakyAi = helpCenterFaqAi(
      {
        draftHelpArticleFromConversation: (inp) =>
          draftHelpArticleFromConversationWithDy(STUB_AI_CONFIG, inp, {
            generator: async () => ({
              output: {
                title: 'Đổi size cho Nguyễn Thị Lan',
                summary: 'Gọi 0912345678',
                bodyMd: 'Liên hệ lan.nguyen@example.com',
              },
              usage: { inputTokens: 80, outputTokens: 30 },
            }),
          }),
      },
      new DraftBudget(),
    );
    const refusedRes = await withAiScope({ orgId: a.orgId, meter: allowMeter }, () =>
      draftHelpArticleForConversation(rt, leakyAi, a.orgId, asUser(a.admin), { conversationId }),
    );
    expect(refusedRes).toEqual({ ai: 'refused', article: null, tainted: true });

    // Clean model output -> multi-author PII scrubbed, hidden message omitted, metered, saved ONLY as draft with collectionId.
    let capturedPrompt = '';
    const okAi = helpCenterFaqAi(
      {
        draftHelpArticleFromConversation: (inp) =>
          draftHelpArticleFromConversationWithDy(STUB_AI_CONFIG, inp, {
            generator: async (built) => {
              capturedPrompt = built.prompt;
              return {
                output: {
                  title: 'Chính sách đổi size sản phẩm',
                  summary: 'Hỗ trợ đổi size miễn phí trong 7 ngày khi sản phẩm còn nguyên tem mác.',
                  bodyMd: '## Điều kiện đổi size\n- Miễn phí đổi size trong vòng **7 ngày** kể từ ngày nhận hàng.\n- Sản phẩm còn nguyên tem mác.',
                },
                usage: { inputTokens: 150, outputTokens: 70 },
              };
            },
          }),
      },
      new DraftBudget(),
    );
    const okRes = await withAiScope({ orgId: a.orgId, meter: allowMeter }, () =>
      draftHelpArticleForConversation(rt, okAi, a.orgId, asUser(a.admin), {
        conversationId,
        collectionId: activeCollection.id,
      }),
    );
    expect(zHelpArticleDraftFromConversationResult.parse(okRes)).toEqual(okRes);
    expect(okRes.ai).toBe('used');
    expect(okRes.tainted).toBe(true);
    expect(okRes.article).not.toBeNull();
    expect(okRes.article!.status).toBe('draft');
    expect(okRes.article!.publishedAt).toBeNull();
    expect(okRes.article!.collectionId).toBe(activeCollection.id);
    expect(okRes.article!.title).toBe('Chính sách đổi size sản phẩm');
    expect(capturedPrompt).not.toContain('Nguyễn Thị Lan');
    expect(capturedPrompt).not.toContain('Trần Quốc Bảo');
    expect(capturedPrompt).not.toContain('HIDDEN_SPAM_SNIPPET_MUST_NOT_APPEAR');
    expect(capturedPrompt).not.toContain('0912345678');
    expect(capturedPrompt).not.toContain('lan.nguyen@example.com');
    expect(capturedPrompt).not.toContain('DH-9081');
    expect(capturedPrompt).not.toContain('45 Hai Bà Trưng');
    expect(recordedFeatures).toContain('crm.help_article_draft');

    // Verify conversation_setting.auto_draft = false returns words_off.
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, false)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
      [a.orgId],
    );
    const wordsOffRes = await withAiScope({ orgId: a.orgId, meter: allowMeter }, () =>
      draftHelpArticleForConversation(rt, okAi, a.orgId, asUser(a.admin), { conversationId }),
    );
    expect(wordsOffRes).toEqual({ ai: 'words_off', article: null, tainted: true });

    // Verify org AI kill switch stops FAQ draft extraction immediately with ai: 'off'.
    await queryAdmin(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'crm', 'maintenance', $2)`,
      [a.orgId, a.owner],
    );
    const killRes = await withAiScope({ orgId: a.orgId, meter: allowMeter }, () =>
      draftHelpArticleForConversation(rt, okAi, a.orgId, asUser(a.admin), { conversationId }),
    );
    expect(killRes).toEqual({ ai: 'off', article: null, tainted: true });
  });
});
