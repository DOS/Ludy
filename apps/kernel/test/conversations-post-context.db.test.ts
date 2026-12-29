// SPDX-License-Identifier: AGPL-3.0-only
// Original post context lookup for comment threads on PostgreSQL 17 (#13677): post_variant precedence (including content_frozen),
// external_post fallback, strict org_id + channel_connection_id + external_post_id scoping, https-only validation with facebook_page
// fallback, social-uninstalled resilience, and draft_source inclusion for comment threads.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type DraftSource } from '@ludy/kernel';
import type { ConversationDetail, ConversationEvent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('conversation postContext lookup (#13677)', () => {
  const dbName = `ludy_test_conv_post_ctx_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  let rtNoSocial: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    withClient(adminUrl, async (c) => (await c.query<T>(text, params)).rows);
  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@postctx.test`,
      name: null,
    }) as Promise<string>;

  async function seedOrg(provider: 'facebook_page' | 'instagram' = 'facebook_page') {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const connectionId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, $3, $4, 'Kênh test', $5)`,
      [orgId, connectionId, provider, `acct-${randomUUID().slice(0, 8)}`, owner],
    );
    return { orgId, owner, connectionId };
  }

  let tick = 0;
  async function ingestComment(orgId: string, connectionId: string, postId: string, threadId: string, text = 'Giá sao shop?') {
    const event: ConversationEvent = {
      kind: 'comment_thread',
      threadId,
      postId,
      messageId: `m-${threadId}-${tick++}`,
      direction: 'in',
      contact: { id: `u-${threadId}`, name: 'Khách' },
      text,
      at: new Date(Date.now() - 60_000 + tick * 1000).toISOString(),
    };
    await worker.execute('kernel.conversation.ingest', { connectionId, events: [event] }, { actor: SYSTEM, orgId });
    const [row] = await rows<{ id: string }>(
      'SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2',
      [orgId, threadId],
    );
    return row!.id;
  }

  beforeAll(async () => {
    await withClient(ADMIN as string, async (c) => void (await c.query(`CREATE DATABASE ${dbName}`)));
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    pool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    const fullRegistry = {
      commands: [...kernelCommands, ...socialCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...socialQueries],
    };
    const kernelOnlyRegistry = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(fullRegistry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(fullRegistry);
    rtNoSocial = new Runtime(db, { manifests: TEST_MANIFESTS }).register(kernelOnlyRegistry);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    await withClient(ADMIN, async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)));
  });

  it('returns post_variant excerpt and canonical permalink, respecting content_frozen and org isolation', async () => {
    const a = await seedOrg('facebook_page');
    const b = await seedOrg('facebook_page');
    const postA = randomUUID();
    const postB = randomUUID();
    const hash = `sha256:${'a'.repeat(64)}`;

    // Org A: non-frozen published variant inheriting base post.body.
    await rows(`INSERT INTO ludy_social.post (org_id, id, body, status) VALUES ($1, $2, 'Bài gốc từ Org A', 'published')`, [a.orgId, postA]);
    await rows(
      `INSERT INTO ludy_social.post_variant (org_id, post_id, channel_connection_id, provider, content_hash, status, content_frozen, body, external_post_id, external_url, published_at)
       VALUES ($1, $2, $3, 'facebook_page', $4, 'published', false, NULL, '100_200', 'https://www.facebook.com/orgA/posts/200', now())`,
      [a.orgId, postA, a.connectionId, hash],
    );

    // Org B: different post with the same external_post_id to verify strict tenant isolation.
    await rows(`INSERT INTO ludy_social.post (org_id, id, body, status) VALUES ($1, $2, 'Bí mật Org B', 'published')`, [b.orgId, postB]);
    await rows(
      `INSERT INTO ludy_social.post_variant (org_id, post_id, channel_connection_id, provider, content_hash, status, content_frozen, body, external_post_id, external_url, published_at)
       VALUES ($1, $2, $3, 'facebook_page', $4, 'published', true, 'Bí mật Org B', '100_200', 'https://www.facebook.com/orgB/posts/200', now())`,
      [b.orgId, postB, b.connectionId, hash],
    );

    const convA = await ingestComment(a.orgId, a.connectionId, '100_200', 't-a-1');
    const detailA = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convA }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailA.postContext).toEqual({
      excerpt: 'Bài gốc từ Org A',
      permalink: 'https://www.facebook.com/orgA/posts/200',
    });

    // Frozen variant ignores base post.body when variant.body is NULL.
    const frozenPost = randomUUID();
    await rows(`INSERT INTO ludy_social.post (org_id, id, body, status) VALUES ($1, $2, 'Không được đọc', 'published')`, [a.orgId, frozenPost]);
    await rows(
      `INSERT INTO ludy_social.post_variant (org_id, post_id, channel_connection_id, provider, content_hash, status, content_frozen, body, title, external_post_id, external_url, published_at)
       VALUES ($1, $2, $3, 'facebook_page', $4, 'published', true, NULL, 'Tiêu đề bản đông cứng', '100_201', 'javascript:alert(1)', now())`,
      [a.orgId, frozenPost, a.connectionId, hash],
    );
    const convFrozen = await ingestComment(a.orgId, a.connectionId, '100_201', 't-a-frozen');
    const detailFrozen = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convFrozen }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailFrozen.postContext).toEqual({
      excerpt: 'Tiêu đề bản đông cứng',
      permalink: 'https://www.facebook.com/100_201',
    });

    // When social module is not registered on the runtime, facebook_page still gets the safe fallback permalink.
    const detailNoSocial = await rtNoSocial.query<ConversationDetail>('kernel.conversation.get', { conversationId: convA }, { actor: asUser(a.owner), orgId: a.orgId });
    expect(detailNoSocial.postContext).toEqual({
      permalink: 'https://www.facebook.com/100_200',
    });
  });

  it('falls back to external_post excerpt/permalink, applies facebook_page fallback, and exposes postContext in draft_source', async () => {
    const fb = await seedOrg('facebook_page');
    const ig = await seedOrg('instagram');

    await rows(
      `INSERT INTO ludy_social.external_post (org_id, channel_connection_id, external_post_id, excerpt, permalink, published_at)
       VALUES ($1, $2, 'ext_1', 'Bài đăng trực tiếp trên Facebook Page', 'https://www.facebook.com/shop/posts/ext_1', now())`,
      [fb.orgId, fb.connectionId],
    );
    const convExt = await ingestComment(fb.orgId, fb.connectionId, 'ext_1', 't-fb-ext');
    const detailExt = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convExt }, { actor: asUser(fb.owner), orgId: fb.orgId });
    expect(detailExt.postContext).toEqual({
      excerpt: 'Bài đăng trực tiếp trên Facebook Page',
      permalink: 'https://www.facebook.com/shop/posts/ext_1',
    });

    // Unsynced Facebook post still returns safe fallback permalink.
    const convUnsyncedFb = await ingestComment(fb.orgId, fb.connectionId, '999_888', 't-fb-unsynced');
    const detailUnsyncedFb = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convUnsyncedFb }, { actor: asUser(fb.owner), orgId: fb.orgId });
    expect(detailUnsyncedFb.postContext).toEqual({
      permalink: 'https://www.facebook.com/999_888',
    });

    // Unsynced Instagram post without permalink omits postContext.
    const convUnsyncedIg = await ingestComment(ig.orgId, ig.connectionId, 'ig_unsynced', 't-ig-unsynced');
    const detailUnsyncedIg = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convUnsyncedIg }, { actor: asUser(ig.owner), orgId: ig.orgId });
    expect(detailUnsyncedIg.postContext).toBeUndefined();

    // draft_source includes read-only postContext for comment threads.
    const [last] = await rows<{ last_seq: number }>('SELECT last_seq FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [fb.orgId, convExt]);
    const draftId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.conversation_draft (org_id, id, conversation_id, channel_connection_id, kind, basis_seq, source, state)
       VALUES ($1, $2, $3, $4, 'comment_thread', $5, 'asked', 'requested')`,
      [fb.orgId, draftId, convExt, fb.connectionId, last!.last_seq],
    );
    const source = await worker.query<DraftSource | null>('kernel.conversation.draft_source', { draftId }, { actor: SYSTEM, orgId: fb.orgId });
    expect(source?.postContext).toEqual({
      excerpt: 'Bài đăng trực tiếp trên Facebook Page',
      permalink: 'https://www.facebook.com/shop/posts/ext_1',
    });
  });
});
