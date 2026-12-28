// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for Dy AI CSKH & Sales Automation Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// 1. Strictly org-scoped Help Center RAG retrieval (`crm.dy_cskh.help_rag_source` + `draftHelpCenterReplyForConversation`):
//    - Org A's published articles NEVER appear in Org B's retrieval results, citations, or LLM prompt!
//    - Draft articles, archived articles, and published articles inside an archived collection NEVER appear.
//    - Hallucinated or cross-org `citedArticleIds` returned by the model are rejected fail-closed (`ai: 'refused'`,
//      `draft: null`, `citations: []`) while preserving Org B's deterministic `matchedArticles`.
//    - AI-off, kill-switch, `auto_draft = false`, and `AiBudgetExhaustedError` cleanly fall back to returning the org's
//      matched published Help Center articles for 1-click quick-insert, with ZERO outbound messages created.
// 2. Automatic safe internal lead triage (`crm.dy_cskh.triage_source`, `crm.dy_cskh.triage_save`, `crm.dy_cskh.triage_get`,
//    `triageConversationForInbox`):
//    - Persists internal `dy_triage` metadata strictly through `Runtime.execute()` (Owner Decision A2: safe internal write,
//      ZERO outbound sends, leaves manual `conversation.intent` / `intent_set_by` untouched).
//    - Works both with metered AI (`crm.lead_triage`) and with AI off (deterministic VI/EN fallback).
//    - Idempotent per `(conversationId, lastSeq)` unless `force: true`.
//    - Enforces RBAC & tenancy: viewer cannot mutate (403) but can read `triage_get`; MCP grants refused (403);
//      plain member without direct-thread permission gets 404; cross-org caller gets 404.
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  classifyLeadTriageWithDy,
  draftHelpCenterReplyWithDy,
  withAiScope,
  type AiConfig,
  type AiMeter,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zDyConversationTriageGetResult,
  zDyConversationTriageResult,
  zDyHelpReplyDraftResult,
  type HelpArticleItem,
  type HelpCollectionItem,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type DyHelpRagSource } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  draftHelpCenterReplyForConversation,
  dyCskhAi,
  triageConversationForInbox,
} from '../../src/dy-cskh-ai.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const STUB_AI_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm' };

suite('Dy AI CSKH & Sales Slice 1: cross-tenant RAG isolation, cited drafts & safe internal triage (#13371)', () => {
  const dbName = `ludy_test_dy_cskh_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${label}-owner-${randomUUID().slice(0, 8)}@dy-cskh.test`,
      name: null,
    });
    const admin = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-admin-${randomUUID().slice(0, 8)}@dy-cskh.test`,
      name: null,
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-member-${randomUUID().slice(0, 8)}@dy-cskh.test`,
      name: null,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-viewer-${randomUUID().slice(0, 8)}@dy-cskh.test`,
      name: null,
    });
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );

    const grantId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const ownerMcp: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' },
    };

    const connectionId = randomUUID();
    const identityId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, $4, 'active', $5)`,
      [orgId, connectionId, `zalo-${label}-${randomUUID().slice(0, 6)}`, `Shop ${label}`, owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'zalo', $3, $4)`,
      [orgId, identityId, `ext-${label}-${randomUUID().slice(0, 6)}`, `Customer ${label}`],
    );

    async function createConversation(
      inboundBodies: string[],
      kind: 'direct' | 'comment_thread' = 'direct',
    ) {
      const conversationId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.conversation (org_id, id, kind, channel_connection_id, external_thread_id, identity_id, status, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $7, $3, $4, $5, 'new', $6, now(), now())`,
        [orgId, conversationId, connectionId, `thread-${conversationId}`, identityId, inboundBodies.length, kind],
      );
      for (let i = 0; i < inboundBodies.length; i += 1) {
        await queryAdmin(
          `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at)
           VALUES ($1, $2, $3, $4, $8, $5, 'in', now(), now(), 'contact', NULL, $6, $7, true, true, NULL, NULL)`,
          [orgId, randomUUID(), conversationId, connectionId, i + 1, identityId, inboundBodies[i], kind],
        );
      }
      return conversationId;
    }

    return { orgId, slug, owner, admin, member, viewer, ownerMcp, createConversation };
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
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces strict cross-tenant RAG isolation, published-only filtering, citation allowlist validation, and AI-off fallback with zero outbound sends', async () => {
    const orgA = await setupOrg('alpha');
    const orgB = await setupOrg('beta');

    // Org A publishes a unique secret-keyword policy article.
    const orgAArticle = await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'alpha-secret-warranty',
        title: 'Chính sách bảo hành AlphaToken999 siêu tốc',
        summary: 'Chính sách bảo hành riêng của Org Alpha với mã AlphaToken999.',
        bodyMd: 'Org Alpha áp dụng bảo hành AlphaToken999 trong 36 tháng cho mọi thiết bị.',
        status: 'published',
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Org B enables Help Center and creates: 1 published article, 1 draft, 1 archived, and 1 published inside an archived collection.
    await rt.execute(
      'crm.help_center.settings_save',
      { enabled: true },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const orgBPublished = await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'beta-bao-hanh-12-thang',
        title: 'Chính sách bảo hành Beta 12 tháng',
        summary: 'Sản phẩm của Beta được bảo hành 12 tháng tại trung tâm chính hãng.',
        bodyMd: 'Tất cả thiết bị Beta được bảo hành 12 tháng đối với lỗi kỹ thuật từ nhà sản xuất.',
        status: 'published',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'beta-draft-bao-hanh',
        title: 'Bản nháp bảo hành nội bộ DraftSecret888',
        summary: 'Không được lộ bản nháp bảo hành.',
        bodyMd: 'Nội dung nháp bảo hành DraftSecret888 chưa xuất bản.',
        status: 'draft',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        slug: 'beta-archived-bao-hanh',
        title: 'Bài lưu trữ bảo hành ArchivedSecret777',
        summary: 'Không được lộ bài đã lưu trữ.',
        bodyMd: 'Nội dung bảo hành ArchivedSecret777 đã ngừng áp dụng.',
        status: 'archived',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    const archivedCol = await rt.execute<HelpCollectionItem>(
      'crm.help_center.collection_create',
      { title: 'Old Warranty', slug: 'old-warranty' },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    await rt.execute<HelpArticleItem>(
      'crm.help_center.article_create',
      {
        collectionId: archivedCol.id,
        slug: 'beta-hidden-col-bao-hanh',
        title: 'Bảo hành danh mục ẩn HiddenCol666',
        summary: 'Không được lộ bài trong danh mục lưu trữ.',
        bodyMd: 'Chính sách bảo hành HiddenCol666 thuộc danh mục đã lưu trữ.',
        status: 'published',
      },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    await rt.execute(
      'crm.help_center.collection_archive',
      { id: archivedCol.id, archived: true },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );

    // Org B conversation #1 asks ONLY about Org A's distinctive secret keyword -> MUST return 0 articles!
    const orgBConvAlphaProbe = await orgB.createConversation([
      'Cho hỏi AlphaToken999 hoạt động thế nào?',
    ]);
    const alphaProbeSource = await rt.query<DyHelpRagSource>(
      'crm.dy_cskh.help_rag_source',
      { conversationId: orgBConvAlphaProbe },
      { actor: asUser(orgB.admin), orgId: orgB.orgId },
    );
    expect(alphaProbeSource.matchedArticles).toEqual([]);

    // Org B conversation #2 asks about warranty + all hidden tokens -> MUST return ONLY Org B's published article!
    const orgBConvWarranty = await orgB.createConversation([
      'Shop ơi chính sách bảo hành thế nào? Có AlphaToken999 hay DraftSecret888, ArchivedSecret777, HiddenCol666 không?',
    ]);
    const ragSource = await rt.query<DyHelpRagSource>(
      'crm.dy_cskh.help_rag_source',
      { conversationId: orgBConvWarranty },
      { actor: asUser(orgB.admin), orgId: orgB.orgId },
    );
    expect(ragSource.matchedArticles.map((a) => a.articleId)).toEqual([orgBPublished.id]);
    const serializedSource = JSON.stringify(ragSource.matchedArticles);
    expect(serializedSource).not.toContain(orgAArticle.id);
    expect(serializedSource).not.toContain('AlphaToken999');
    expect(serializedSource).not.toContain('DraftSecret888');
    expect(serializedSource).not.toContain('ArchivedSecret777');
    expect(serializedSource).not.toContain('HiddenCol666');

    // RBAC & tenancy boundaries on help_rag_source: viewer (403), MCP grant (403), plain member (404), cross-org (404).
    expect(
      (await refusal(rt.query('crm.dy_cskh.help_rag_source', { conversationId: orgBConvWarranty }, { actor: asUser(orgB.viewer), orgId: orgB.orgId }))).status,
    ).toBe(403);
    expect(
      (await refusal(rt.query('crm.dy_cskh.help_rag_source', { conversationId: orgBConvWarranty }, { actor: orgB.ownerMcp, orgId: orgB.orgId }))).status,
    ).toBe(403);
    expect(
      (await refusal(rt.query('crm.dy_cskh.help_rag_source', { conversationId: orgBConvWarranty }, { actor: asUser(orgB.member), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.dy_cskh.help_rag_source', { conversationId: orgBConvWarranty }, { actor: asUser(orgA.owner), orgId: orgA.orgId }))).status,
    ).toBe(404);

    // AI-off fallback: reader is null -> draft is null, citations empty, matchedArticles STILL returned for 1-click quick-insert!
    const aiOffRes = await draftHelpCenterReplyForConversation(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      orgB.orgId,
      asUser(orgB.admin),
      { conversationId: orgBConvWarranty },
    );
    expect(zDyHelpReplyDraftResult.parse(aiOffRes)).toEqual(aiOffRes);
    expect(aiOffRes.ai).toBe('off');
    expect(aiOffRes.draft).toBeNull();
    expect(aiOffRes.citations).toEqual([]);
    expect(aiOffRes.matchedArticles.map((a) => a.articleId)).toEqual([orgBPublished.id]);
    expect(aiOffRes.portalEnabled).toBe(true);

    // Cross-org / hallucinated citation rejection: fake LLM returns Org A's real articleId -> MUST refuse fail-closed!
    const recordedFeatures: string[] = [];
    const allowMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        recordedFeatures.push(call.feature);
      },
    };
    let capturedPrompt = '';
    const hallucinatingAi = dyCskhAi(
      {
        draftHelpCenterReply: (inp) =>
          draftHelpCenterReplyWithDy(STUB_AI_CONFIG, inp, {
            generator: async (prompt) => {
              capturedPrompt = prompt.prompt;
              return {
                output: {
                  draft: 'Dạ sản phẩm được bảo hành 36 tháng theo chính sách Alpha.',
                  citedArticleIds: [orgAArticle.id],
                },
                usage: { inputTokens: 90, outputTokens: 30 },
              };
            },
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
    );

    const hallucinatedRes = await withAiScope({ orgId: orgB.orgId, meter: allowMeter }, () =>
      draftHelpCenterReplyForConversation(rt, hallucinatingAi, orgB.orgId, asUser(orgB.admin), {
        conversationId: orgBConvWarranty,
      }),
    );
    // LLM prompt sent for Org B NEVER contained Org A's article ID or draft/archived content.
    expect(capturedPrompt).not.toContain(orgAArticle.id);
    expect(capturedPrompt).not.toContain('36 tháng');
    expect(capturedPrompt).not.toContain('beta-draft-bao-hanh');
    expect(capturedPrompt).not.toContain('beta-archived-bao-hanh');
    expect(capturedPrompt).not.toContain('beta-hidden-col-bao-hanh');
    // Hallucinated cross-org citation refused fail-closed, falling back to Org B's matchedArticles!
    expect(hallucinatedRes.ai).toBe('refused');
    expect(hallucinatedRes.draft).toBeNull();
    expect(hallucinatedRes.citations).toEqual([]);
    expect(hallucinatedRes.matchedArticles.map((a) => a.articleId)).toEqual([orgBPublished.id]);
    expect(recordedFeatures).toContain('crm.help_center_reply_draft');

    // Valid grounded draft citing Org B's published article succeeds and is marked tainted: true.
    const groundedAi = dyCskhAi(
      {
        draftHelpCenterReply: (inp) =>
          draftHelpCenterReplyWithDy(STUB_AI_CONFIG, inp, {
            generator: async () => ({
              output: {
                draft: 'Dạ chào anh/chị, thiết bị Beta được bảo hành chính hãng 12 tháng đối với lỗi kỹ thuật từ nhà sản xuất ạ.',
                citedArticleIds: [orgBPublished.id],
              },
              usage: { inputTokens: 120, outputTokens: 45 },
            }),
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
    );
    const groundedRes = await withAiScope({ orgId: orgB.orgId, meter: allowMeter }, () =>
      draftHelpCenterReplyForConversation(rt, groundedAi, orgB.orgId, asUser(orgB.admin), {
        conversationId: orgBConvWarranty,
      }),
    );
    expect(zDyHelpReplyDraftResult.parse(groundedRes)).toEqual(groundedRes);
    expect(groundedRes.ai).toBe('used');
    expect(groundedRes.tainted).toBe(true);
    expect(groundedRes.draft).toContain('12 tháng');
    expect(groundedRes.citations.map((c) => c.articleId)).toEqual([orgBPublished.id]);

    // Budget exhausted -> ai: 'budget', draft: null, matchedArticles still returned.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => undefined,
    };
    const budgetRes = await withAiScope({ orgId: orgB.orgId, meter: exhaustedMeter }, () =>
      draftHelpCenterReplyForConversation(rt, groundedAi, orgB.orgId, asUser(orgB.admin), {
        conversationId: orgBConvWarranty,
      }),
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.draft).toBeNull();
    expect(budgetRes.matchedArticles.map((a) => a.articleId)).toEqual([orgBPublished.id]);

    // auto_draft = false -> ai: 'words_off', matchedArticles still returned.
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, false)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
      [orgB.orgId],
    );
    const wordsOffRes = await withAiScope({ orgId: orgB.orgId, meter: allowMeter }, () =>
      draftHelpCenterReplyForConversation(rt, groundedAi, orgB.orgId, asUser(orgB.admin), {
        conversationId: orgBConvWarranty,
      }),
    );
    expect(wordsOffRes.ai).toBe('words_off');
    expect(wordsOffRes.draft).toBeNull();
    expect(wordsOffRes.matchedArticles.map((a) => a.articleId)).toEqual([orgBPublished.id]);

    // Invariant: ZERO outbound messages were created by any RAG draft call.
    const outboundCount = await queryAdmin<{ count: string }>(
      "SELECT count(*)::text AS count FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'",
      [orgB.orgId, orgBConvWarranty],
    );
    expect(Number(outboundCount[0]?.count ?? 0)).toBe(0);
  }, 60_000);

  it('persists safe internal lead triage via Runtime.execute() with AI-off and metered AI modes, idempotent caching, RBAC, and zero outbound sends', async () => {
    const orgA = await setupOrg('triage-a');
    const orgB = await setupOrg('triage-b');

    const convId = await orgA.createConversation([
      'Chào shop, bên mình cần báo giá gấp 30 bộ hôm nay, muốn đặt hàng luôn nhé!',
    ]);
    const commentConvId = await orgA.createConversation(
      ['Shop ơi báo giá giúp mình gói này nhé!'],
      'comment_thread',
    );

    // Viewer cannot run triage_source or triage_save (403), cannot read a direct thread without direct.read (404),
    // and CAN read a comment_thread via triage_get (initially null).
    expect(
      (await refusal(rt.query('crm.dy_cskh.triage_source', { conversationId: convId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }))).status,
    ).toBe(403);
    expect(
      (await refusal(
        rt.execute(
          'crm.dy_cskh.triage_save',
          {
            conversationId: convId,
            triage: {
              intent: 'pricing_quote',
              score: 85,
              tier: 'hot',
              rationale: 'Khách hỏi báo giá.',
              tags: ['pricing-quote'],
              source: 'deterministic',
              lastSeq: 1,
              triagedAt: new Date().toISOString(),
            },
          },
          { actor: asUser(orgA.viewer), orgId: orgA.orgId },
        ),
      )).status,
    ).toBe(403);
    expect(
      (await refusal(rt.query('crm.dy_cskh.triage_get', { conversationId: convId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.dy_cskh.triage_get', { conversationId: convId }, { actor: orgA.ownerMcp, orgId: orgA.orgId }))).status,
    ).toBe(403);
    expect(
      (await refusal(rt.query('crm.dy_cskh.triage_get', { conversationId: convId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }))).status,
    ).toBe(404);
    expect(
      (await refusal(rt.query('crm.dy_cskh.triage_source', { conversationId: convId }, { actor: asUser(orgA.member), orgId: orgA.orgId }))).status,
    ).toBe(404);

    const beforeGetAdmin = await rt.query('crm.dy_cskh.triage_get', { conversationId: convId }, { actor: asUser(orgA.admin), orgId: orgA.orgId });
    expect(zDyConversationTriageGetResult.parse(beforeGetAdmin)).toEqual({ triage: null });
    const beforeGetViewer = await rt.query('crm.dy_cskh.triage_get', { conversationId: commentConvId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(zDyConversationTriageGetResult.parse(beforeGetViewer)).toEqual({ triage: null });

    // 1. AI-off deterministic triage persists via Runtime.execute().
    const detRes = await triageConversationForInbox(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      orgA.orgId,
      asUser(orgA.admin),
      { conversationId: convId, locale: 'vi' },
    );
    expect(zDyConversationTriageResult.parse(detRes)).toEqual(detRes);
    expect(detRes.ai).toBe('off');
    expect(detRes.persisted).toBe(true);
    expect(detRes.triage.source).toBe('deterministic');
    expect(detRes.triage.intent).toBe('pricing_quote');
    expect(detRes.triage.score).toBeGreaterThanOrEqual(80);
    expect(detRes.triage.tier).toBe('hot');

    // 2. Repeated call for the same lastSeq hits idempotent cache without re-writing.
    const cachedRes = await triageConversationForInbox(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      orgA.orgId,
      asUser(orgA.admin),
      { conversationId: convId, locale: 'vi' },
    );
    expect(cachedRes.ai).toBe('cached');
    expect(cachedRes.persisted).toBe(false);
    expect(cachedRes.triage.intent).toBe('pricing_quote');

    // 3. Force refresh with metered AI updates dy_triage through Runtime.execute() under crm.lead_triage.
    const recorded: string[] = [];
    const allowMeter: AiMeter = {
      admit: async () => undefined,
      record: async (call) => {
        recorded.push(call.feature);
      },
    };
    const aiTriage = dyCskhAi(
      {
        classifyLeadTriage: (inp) =>
          classifyLeadTriageWithDy(STUB_AI_CONFIG, inp, {
            generator: async () => ({
              output: {
                intent: 'pricing_quote',
                score: 92,
                rationale: 'Khách yêu cầu báo giá gấp số lượng lớn để chốt đơn trong ngày.',
                tags: ['pricing-quote', 'high-intent', 'urgent'],
              },
              usage: { inputTokens: 95, outputTokens: 35 },
            }),
          }),
      },
      new DraftBudget(),
      new DraftBudget(),
    );

    const aiRes = await withAiScope({ orgId: orgA.orgId, meter: allowMeter }, () =>
      triageConversationForInbox(rt, aiTriage, orgA.orgId, asUser(orgA.admin), {
        conversationId: convId,
        locale: 'vi',
        force: true,
      }),
    );
    expect(aiRes.ai).toBe('used');
    expect(aiRes.persisted).toBe(true);
    expect(aiRes.triage.source).toBe('ai');
    expect(aiRes.triage.score).toBe(92);
    expect(recorded).toEqual(['crm.lead_triage']);

    // Admin reads persisted direct-thread triage; viewer reads persisted comment-thread triage.
    const afterGetAdmin = await rt.query('crm.dy_cskh.triage_get', { conversationId: convId }, { actor: asUser(orgA.admin), orgId: orgA.orgId });
    expect(zDyConversationTriageGetResult.parse(afterGetAdmin).triage?.score).toBe(92);

    await triageConversationForInbox(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      orgA.orgId,
      asUser(orgA.admin),
      { conversationId: commentConvId, locale: 'vi' },
    );
    const afterGetViewer = await rt.query('crm.dy_cskh.triage_get', { conversationId: commentConvId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(zDyConversationTriageGetResult.parse(afterGetViewer).triage?.intent).toBe('pricing_quote');

    // Owner Decision A2 invariants: manual conversation.intent untouched, audit events logged accurately, ZERO outbound messages.
    const convRows = await queryAdmin<{ intent: string | null; intent_set_by: string | null }>(
      'SELECT intent, intent_set_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2',
      [orgA.orgId, convId],
    );
    expect(convRows[0]).toEqual({ intent: null, intent_set_by: null });

    const okAuditRows = await queryAdmin<{ command: string }>(
      "SELECT command FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.triage_save' AND outcome = 'ok'",
      [orgA.orgId],
    );
    expect(okAuditRows.length).toBe(3);

    const deniedAuditRows = await queryAdmin<{ command: string }>(
      "SELECT command FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.dy_cskh.triage_save' AND outcome = 'denied'",
      [orgA.orgId],
    );
    expect(deniedAuditRows.length).toBe(1);

    // Stale-seq guard: attempting to save lastSeq=0 cannot overwrite lastSeq=1.
    const staleSaved = await rt.execute<{ score: number; lastSeq: number }>(
      'crm.dy_cskh.triage_save',
      {
        conversationId: convId,
        triage: {
          intent: 'other',
          score: 10,
          tier: 'cold',
          rationale: 'Phân loại cũ.',
          tags: ['general-inquiry'],
          source: 'deterministic',
          lastSeq: 0,
          triagedAt: new Date().toISOString(),
        },
      },
      { actor: asUser(orgA.admin), orgId: orgA.orgId },
    );
    expect(staleSaved.score).toBe(92);
    expect(staleSaved.lastSeq).toBe(1);

    const outboundCount = await queryAdmin<{ count: string }>(
      "SELECT count(*)::text AS count FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'out'",
      [orgA.orgId, convId],
    );
    expect(Number(outboundCount[0]?.count ?? 0)).toBe(0);
  }, 60_000);
});
