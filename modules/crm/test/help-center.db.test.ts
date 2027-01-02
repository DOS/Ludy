// SPDX-License-Identifier: AGPL-3.0-only
// Database product-flow tests for CRM Customer Support Help Center Slice 1 (#13306):
// - Settings get/update (owner/admin only), default title, support email validation.
// - Idempotent 1-click Vietnamese 4-article starter pack seed (owner/admin only).
// - Collection CRUD + archive/restore (owner/admin/member), slug conflict handling.
// - Article CRUD + publish/draft/archive transitions + delete (owner/admin only) + accent-insensitive Vietnamese search.
// - Cross-org tenant isolation + org_purge clean removal.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HelpArticleDeleted,
  HelpArticleItem,
  HelpArticleListResult,
  HelpCenterSettings,
  HelpCenterStarterSeedResult,
  HelpCollectionItem,
  HelpCollectionListResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import {
  HELP_FAQ_EXTRACT_BODY_CHARS_MAX,
  crmCommands,
  crmManifest,
  crmQueries,
  type HelpCenterFaqExtractSource,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM Customer Support Help Center Slice 1 on PostgreSQL (#13306)', () => {
  const dbName = `ludy_test_help_center_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@help-center.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Shop');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `Help Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Lê Quản Trị');
    const member = await identity('member', 'Trần Hỗ Trợ');
    const viewer = await identity('viewer', 'Phạm Chỉ Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    return { orgId, slug, owner, admin, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const de = error as DomainError;
      expect(de.code).toBe(code);
      expect(de.status).toBe(status);
      return de;
    }
    throw new Error(`Expected DomainError ${code} (${status})`);
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerUrl = worker.toString();
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    try {
      await rootPool.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await rootPool.end();
    }
  });

  it('manages settings, idempotent 4 VN starter FAQs, collections, articles, Vietnamese search, and RBAC', async () => {
    const o = await createTestOrg();

    // Default settings before first save: disabled with default Vietnamese title.
    const initialSettings = await query<HelpCenterSettings>(o, 'crm.help_center.settings_get', {}, asUser(o.viewer));
    expect(initialSettings.enabled).toBe(false);
    expect(initialSettings.title).toBe('Trung tâm trợ giúp');
    expect(initialSettings.orgSlug).toBe(o.slug);

    // Member and viewer cannot update settings or seed starter FAQs.
    await expectDomainError(
      exec(o, 'crm.help_center.settings_save', { enabled: true }, asUser(o.member)),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      exec(o, 'crm.help_center.starter_seed', { publish: true }, asUser(o.member)),
      'FORBIDDEN',
      403,
    );

    // Owner updates settings cleanly including exact HTTPS embed allowlist normalization and deduplication (#13308).
    const savedSettings = await exec<HelpCenterSettings>(o, 'crm.help_center.settings_save', {
      enabled: true,
      title: 'Hỗ trợ khách hàng Shop ABC',
      subtitle: 'Giải đáp đơn hàng và bảo hành',
      supportEmail: 'hotro@example.com',
      embedEnabled: true,
      embedAllowedOrigins: ['HTTPS://Shop.Example.com:443', 'https://shop.example.com', 'https://support.example.vn:8443'],
    });
    expect(savedSettings.enabled).toBe(true);
    expect(savedSettings.title).toBe('Hỗ trợ khách hàng Shop ABC');
    expect(savedSettings.supportEmail).toBe('hotro@example.com');
    expect(savedSettings.embedEnabled).toBe(true);
    expect(savedSettings.embedAllowedOrigins).toEqual(['https://shop.example.com', 'https://support.example.vn:8443']);

    // Invalid embed origins (HTTP, wildcard, path) are rejected with 422.
    await expectDomainError(
      exec(o, 'crm.help_center.settings_save', { embedAllowedOrigins: ['http://insecure.example.com'] }),
      'VALIDATION',
      422,
    );
    await expectDomainError(
      exec(o, 'crm.help_center.settings_save', { embedAllowedOrigins: ['https://*.example.com'] }),
      'VALIDATION',
      422,
    );
    await expectDomainError(
      exec(o, 'crm.help_center.settings_save', { embedAllowedOrigins: ['https://example.com/subpath'] }),
      'VALIDATION',
      422,
    );

    // crm.help_center.inquiry_link is system-only (refuses user actors with 403).
    await expectDomainError(
      exec(
        o,
        'crm.help_center.inquiry_link',
        { inquiryId: randomUUID(), conversationId: randomUUID() },
        asUser(o.owner),
      ),
      'FORBIDDEN',
      403,
    );

    // Seed 4 VN starter FAQs (idempotent on second call).
    const seed1 = await exec<HelpCenterStarterSeedResult>(o, 'crm.help_center.starter_seed', { publish: true }, asUser(o.admin));
    expect(seed1.createdCollections).toBe(1);
    expect(seed1.createdArticles).toBe(4);
    expect(seed1.skippedArticles).toBe(0);

    const seed2 = await exec<HelpCenterStarterSeedResult>(o, 'crm.help_center.starter_seed', { publish: true });
    expect(seed2.createdCollections).toBe(0);
    expect(seed2.createdArticles).toBe(0);
    expect(seed2.skippedArticles).toBe(4);

    // Accent-insensitive Vietnamese search finds "Chính sách đổi trả" with unaccented query "doi tra".
    const searchRes = await query<HelpArticleListResult>(o, 'crm.help_center.article_list', { q: 'doi tra' }, asUser(o.viewer));
    expect(searchRes.items.some((a) => a.slug === 'chinh-sach-doi-tra')).toBe(true);

    // Member can create/update collections & articles, viewer cannot.
    await expectDomainError(
      exec(o, 'crm.help_center.collection_create', { title: 'Chủ đề xem' }, asUser(o.viewer)),
      'FORBIDDEN',
      403,
    );

    const col = await exec<HelpCollectionItem>(
      o,
      'crm.help_center.collection_create',
      { title: 'Vận chuyển nội thành', description: 'Thông tin giao hàng nhanh' },
      asUser(o.member),
    );
    expect(col.slug).toBe('van-chuyen-noi-thanh');

    const art = await exec<HelpArticleItem>(
      o,
      'crm.help_center.article_create',
      {
        collectionId: col.id,
        title: 'Phí giao hàng hỏa tốc',
        summary: 'Áp dụng tại TP.HCM và Hà Nội',
        bodyMd: '## Biểu phí\n- Nội thành: 30.000đ',
        status: 'draft',
      },
      asUser(o.member),
    );
    expect(art.slug).toBe('phi-giao-hang-hoa-toc');
    expect(art.status).toBe('draft');
    expect(art.publishedAt).toBeNull();

    // Publish article sets publishedAt.
    const published = await exec<HelpArticleItem>(
      o,
      'crm.help_center.article_update',
      { id: art.id, status: 'published' },
      asUser(o.member),
    );
    expect(published.status).toBe('published');
    expect(published.publishedAt).not.toBeNull();

    // Archive and restore collection.
    const archivedCol = await exec<HelpCollectionItem>(
      o,
      'crm.help_center.collection_archive',
      { id: col.id, archived: true },
      asUser(o.member),
    );
    expect(archivedCol.archivedAt).not.toBeNull();

    const activeCols = await query<HelpCollectionListResult>(o, 'crm.help_center.collection_list', { includeArchived: false });
    expect(activeCols.items.some((c) => c.id === col.id)).toBe(false);

    // Archiving collection hides its published articles from publicOnly listings (Inbox picker).
    const publicOnlyWhileArchived = await query<HelpArticleListResult>(o, 'crm.help_center.article_list', {
      status: 'published',
      publicOnly: true,
    });
    expect(publicOnlyWhileArchived.items.some((i) => i.id === art.id)).toBe(false);

    const restoredCol = await exec<HelpCollectionItem>(
      o,
      'crm.help_center.collection_archive',
      { id: col.id, archived: false },
      asUser(o.member),
    );
    expect(restoredCol.archivedAt).toBeNull();

    // Archiving the starter collection and re-running starter_seed preserves archived_at.
    await exec<HelpCollectionItem>(
      o,
      'crm.help_center.collection_archive',
      { id: seed1.collectionId, archived: true },
      asUser(o.owner),
    );
    await exec<HelpCenterStarterSeedResult>(o, 'crm.help_center.starter_seed', { publish: false });
    const colsAfterReseed = await query<HelpCollectionListResult>(o, 'crm.help_center.collection_list', {
      includeArchived: true,
    });
    const starterColAfterReseed = colsAfterReseed.items.find((c) => c.id === seed1.collectionId);
    expect(starterColAfterReseed?.archivedAt).not.toBeNull();

    // Member cannot delete articles; admin can (R3/irreversible requires fresh MFA).
    await expectDomainError(
      exec(o, 'crm.help_center.article_delete', { id: art.id }, asUser(o.member)),
      'FORBIDDEN',
      403,
    );
    const deleted = await exec<HelpArticleDeleted>(o, 'crm.help_center.article_delete', { id: art.id }, asUser(o.admin));
    expect(deleted.deleted).toBe(true);
  });

  it('fetches faq_extract_source message bodies beyond 800 chars (up to 2000) so literals crossing char 800 are preserved for masking (#13476)', async () => {
    const o = await createTestOrg();
    const partyId = randomUUID();
    const connectionId = randomUUID();
    const identityId = randomUUID();
    const conversationId = randomUUID();
    const crossingBody = `${'a '.repeat(397)}Nguyễn Văn An${' b'.repeat(700)}`;
    expect(crossingBody.length).toBeGreaterThan(HELP_FAQ_EXTRACT_BODY_CHARS_MAX);

    await adminPool.query(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES ($1, $2, 'person', 'Nguyễn Văn An')`,
      [o.orgId, partyId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook_page', 'fb-faq-13476', 'Shop FAQ', 'active', $3)`,
      [o.orgId, connectionId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'ext-faq-13476', 'Nguyễn Văn An')`,
      [o.orgId, identityId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation (org_id, id, kind, channel_connection_id, external_thread_id, identity_id, party_id, status, last_seq, resolved_at, resolved_by, last_message_at, last_inbound_at)
       VALUES ($1, $2, 'direct', $3, 'ext-thread-faq-13476', $4, $5, 'resolved', 1, now(), $6, now(), now())`,
      [o.orgId, conversationId, connectionId, identityId, partyId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), now(), 'contact', NULL, $5, $6, true, true, NULL, NULL)`,
      [o.orgId, randomUUID(), conversationId, connectionId, identityId, crossingBody],
    );

    const src = await query<HelpCenterFaqExtractSource>(
      o,
      'crm.help_center.faq_extract_source',
      { conversationId },
      asUser(o.admin),
    );
    expect(src.messages).toHaveLength(1);
    expect(src.messages[0]!.body.length).toBe(HELP_FAQ_EXTRACT_BODY_CHARS_MAX);
    expect(src.messages[0]!.body).toContain('Nguyễn Văn An');
  });

  it('enforces strict cross-org tenant isolation and cleans rows on org_purge', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();

    await exec<HelpCenterSettings>(orgA, 'crm.help_center.settings_save', { enabled: true });
    await exec<HelpCenterStarterSeedResult>(orgA, 'crm.help_center.starter_seed', { publish: true });
    await adminPool.query(
      `INSERT INTO ludy_crm.help_center_inquiry (org_id, id, consent_version) VALUES ($1, $2, 'v1')`,
      [orgA.orgId, randomUUID()],
    );
    const listA = await query<HelpArticleListResult>(orgA, 'crm.help_center.article_list', {});
    expect(listA.items.length).toBe(4);

    // Org B sees zero articles from Org A and cannot read Org A's article by ID.
    const listB = await query<HelpArticleListResult>(orgB, 'crm.help_center.article_list', {});
    expect(listB.items.length).toBe(0);

    await expectDomainError(
      query(orgB, 'crm.help_center.article_get', { id: listA.items[0]!.id }),
      'NOT_FOUND',
      404,
    );

    // Verify org_purge removes all Help Center rows for an offboarded org (matching crm-rep-style.db.test.ts).
    const dayMs = 86_400_000;
    const cAdmin = await adminPool.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await cAdmin.query('COMMIT');
    } finally {
      cAdmin.release();
    }

    const workerPool = createPool({ connectionString: workerUrl, max: 1, resetOnRelease: false });
    try {
      const wc = await workerPool.connect();
      try {
        await wc.query('BEGIN');
        await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
        const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
          `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
        );
        expect(r.rows[0]?.outcome).toBe('ok');
        expect(r.rows[0]?.counts.deleted['ludy_crm.help_article']).toBe(4);
        expect(r.rows[0]?.counts.deleted['ludy_crm.help_collection']).toBe(1);
        expect(r.rows[0]?.counts.deleted['ludy_crm.help_center_inquiry']).toBe(1);
        expect(r.rows[0]?.counts.deleted['ludy_crm.help_center_settings']).toBe(1);
        await wc.query('ROLLBACK');
      } finally {
        wc.release();
      }
    } finally {
      await workerPool.end();
    }
  });
});
