// SPDX-License-Identifier: AGPL-3.0-only
// The unanswered comment counts of a screen's posts on PostgreSQL 17 (#3298, plan docs/plan/conversations.md section 11): `kernel.conversation.post_counts` counts the
// comment threads still New under each (channel, platform post) pair in one grouped read, by the reader's own rule (a member limited to other channels sees none of
// this channel's), leaves out a post with none, and returns ids and a number only. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CONVERSATION_POST_COUNTS_MAX, zConversationPostCounts, type ConversationCounted, type ConversationEvent, type ConversationInboxFacets, type ConversationListed, type ConversationPostCounted } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('unanswered comment counts for a screen of posts (#3298)', () => {
  const dbName = `ludy_test_post_counts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  async function admin<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  }
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@counts.test`, name: null }) as Promise<string>;

  type Org = { orgId: string; owner: string; limited: string; connectionId: string; otherId: string };
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const limited = await person('limited');
    await admin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, limited]);
    const [connectionId, otherId] = [randomUUID(), randomUUID()];
    for (const [id, name] of [[connectionId, 'Kênh chính'], [otherId, 'Kênh khác']] as const) {
      await admin("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, $4, $5)", [orgId, id, `acct-${randomUUID().slice(0, 8)}`, name, owner]);
    }
    // The member is limited to the other channel: this channel's threads are not theirs.
    await admin('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, limited, otherId, owner]);
    return { orgId, owner, limited, connectionId, otherId };
  }
  let tick = 0;
  const comment = (threadId: string, postId: string): ConversationEvent => ({
    kind: 'comment_thread',
    threadId,
    postId,
    messageId: `m-${threadId}-${tick++}`,
    direction: 'in',
    contact: { id: `u-${threadId}`, name: `Khách ${threadId}` },
    text: `Bình luận ${threadId}`,
    at: new Date(Date.now() - 600_000 + tick * 1000).toISOString(),
  });
  const direct = (threadId: string): ConversationEvent => ({ kind: 'direct', threadId, messageId: `m-${threadId}-${tick++}`, direction: 'in', contact: { id: `u-${threadId}`, name: 'Khách' }, text: 'Nhắn riêng', at: new Date(Date.now() - 600_000 + tick * 1000).toISOString() });
  const ingest = (o: Org, events: ConversationEvent[], connectionId = o.connectionId) => worker.execute('kernel.conversation.ingest', { connectionId, events }, { actor: SYSTEM, orgId: o.orgId });
  const threadOf = async (o: Org, external: string) => ((await admin<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, external]))[0] as { id: string }).id;
  const counts = (o: Org, user: string, posts: Array<{ connectionId: string; externalPostId: string }>) =>
    rt.query<ConversationPostCounted>('kernel.conversation.post_counts', { posts }, { actor: asUser(user), orgId: o.orgId });
  const byPost = (r: ConversationPostCounted) => Object.fromEntries(r.counts.map((c) => [c.externalPostId, c.unanswered]));

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: ADMIN as string });
    await c.connect();
    await c.query(`CREATE DATABASE ${dbName}`);
    await c.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    pool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const c = new pg.Client({ connectionString: ADMIN });
    await c.connect();
    await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await c.end();
  });

  it('counts the New comment threads of each post in one read, leaves out posts with none, and ignores resolved threads and private messages', async () => {
    const o = await org();
    await ingest(o, [comment('a1', 'post-a'), comment('a2', 'post-a'), comment('a3', 'post-a'), comment('b1', 'post-b'), comment('c1', 'post-c'), direct('d1')]);
    await rt.execute('kernel.conversation.resolve', { conversationId: await threadOf(o, 'a3') }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.conversation.resolve', { conversationId: await threadOf(o, 'c1') }, { actor: asUser(o.owner), orgId: o.orgId });
    const posts = ['post-a', 'post-b', 'post-c', 'post-none'].map((externalPostId) => ({ connectionId: o.connectionId, externalPostId }));
    const got = await counts(o, o.owner, posts);
    expect(got.counts.map((c) => [c.externalPostId, c.unanswered]).sort()).toEqual([
      ['post-a', 2],
      ['post-b', 1],
    ]);
    // Ids and a number only: nothing of the customer's words or names.
    expect(JSON.stringify(got)).not.toMatch(/Bình luận|Khách/);
    expect(byPost(got)).toEqual({ 'post-a': 2, 'post-b': 1 });
    // A thread reopened with the customer's message last is New again, so it counts again.
    await rt.execute('kernel.conversation.reopen', { conversationId: await threadOf(o, 'a3') }, { actor: asUser(o.owner), orgId: o.orgId });
    const again = await counts(o, o.owner, posts);
    expect(byPost(again)).toEqual({ 'post-a': 3, 'post-b': 1 });
  });

  it('keeps a post of one channel apart from the same platform post id on another channel', async () => {
    const o = await org();
    await ingest(o, [comment('x1', 'shared')]);
    await ingest(o, [comment('y1', 'shared'), comment('y2', 'shared')], o.otherId);
    const got = await counts(o, o.owner, [
      { connectionId: o.connectionId, externalPostId: 'shared' },
      { connectionId: o.otherId, externalPostId: 'shared' },
    ]);
    const mine = got.counts.find((c) => c.connectionId === o.connectionId);
    const theirs = got.counts.find((c) => c.connectionId === o.otherId);
    expect(mine?.unanswered).toBe(1);
    expect(theirs?.unanswered).toBe(2);
  });

  it("is the reader's own number: a member limited to another channel sees none of this channel's threads", async () => {
    const o = await org();
    await ingest(o, [comment('p1', 'post-p'), comment('p2', 'post-p')]);
    await ingest(o, [comment('q1', 'post-q')], o.otherId);
    const posts = [
      { connectionId: o.connectionId, externalPostId: 'post-p' },
      { connectionId: o.otherId, externalPostId: 'post-q' },
    ];
    expect((await counts(o, o.owner, posts)).counts).toHaveLength(2);
    const limited = await counts(o, o.limited, posts);
    expect(limited.counts).toEqual([{ connectionId: o.otherId, externalPostId: 'post-q', unanswered: 1 }]);
  });

  it('refuses an empty list and more posts than one read allows, and asks the database once for a repeated post', async () => {
    const one = { connectionId: randomUUID(), externalPostId: 'p' };
    expect(zConversationPostCounts.safeParse({ posts: [] }).success).toBe(false);
    expect(zConversationPostCounts.safeParse({ posts: Array.from({ length: CONVERSATION_POST_COUNTS_MAX + 1 }, (_, i) => ({ ...one, externalPostId: `p${i}` })) }).success).toBe(false);
    expect(zConversationPostCounts.safeParse({ posts: [one, one] }).success).toBe(true);
    const o = await org();
    await ingest(o, [comment('r1', 'post-r')]);
    const ref = { connectionId: o.connectionId, externalPostId: 'post-r' };
    expect((await counts(o, o.owner, [ref, ref, ref])).counts).toEqual([{ connectionId: o.connectionId, externalPostId: 'post-r', unanswered: 1 }]);
  });

  it('returns total comment_thread counts across statuses when includeTotal is true, strictly scoped by org and channel access (#13687)', async () => {
    const o = await org();
    const otherOrg = await org();
    await ingest(o, [comment('t1', 'post-total'), comment('t2', 'post-total'), comment('t3', 'post-total'), comment('t4', 'post-only-resolved'), direct('t-direct')]);
    await ingest(otherOrg, [comment('ot1', 'post-total')]);
    await ingest(o, [comment('q1', 'post-other-ch')], o.otherId);
    // Move t2 to pending by replying, and resolve t3 and t4.
    const t2 = await threadOf(o, 't2');
    const t3 = await threadOf(o, 't3');
    const t4 = await threadOf(o, 't4');
    await rt.execute('kernel.conversation.reply', { conversationId: t2, body: 'Đang kiểm tra giúp bạn', lastSeenSeq: 1 }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.conversation.resolve', { conversationId: t3 }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('kernel.conversation.resolve', { conversationId: t4 }, { actor: asUser(o.owner), orgId: o.orgId });
    const posts = [
      { connectionId: o.connectionId, externalPostId: 'post-total' },
      { connectionId: o.connectionId, externalPostId: 'post-only-resolved' },
      { connectionId: o.connectionId, externalPostId: 'post-empty' },
      { connectionId: o.otherId, externalPostId: 'post-other-ch' },
      { connectionId: otherOrg.connectionId, externalPostId: 'post-total' },
    ];
    const ownerRes = await rt.query<ConversationPostCounted>('kernel.conversation.post_counts', { posts, includeTotal: true }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerRes.counts.sort((a, b) => a.externalPostId.localeCompare(b.externalPostId))).toEqual([
      { connectionId: o.otherId, externalPostId: 'post-other-ch', unanswered: 1 },
      { connectionId: o.connectionId, externalPostId: 'post-total', unanswered: 1 },
    ]);
    expect(ownerRes.totals?.sort((a, b) => a.externalPostId.localeCompare(b.externalPostId))).toEqual([
      { connectionId: o.connectionId, externalPostId: 'post-only-resolved', total: 1, pending: 0, resolved: 1 },
      { connectionId: o.otherId, externalPostId: 'post-other-ch', total: 1, pending: 0, resolved: 0 },
      { connectionId: o.connectionId, externalPostId: 'post-total', total: 3, pending: 1, resolved: 1 },
    ]);
    // Limited member can only see counts and totals for o.otherId, never o.connectionId or otherOrg.
    const limitedRes = await rt.query<ConversationPostCounted>('kernel.conversation.post_counts', { posts, includeTotal: true }, { actor: asUser(o.limited), orgId: o.orgId });
    expect(limitedRes.counts).toEqual([{ connectionId: o.otherId, externalPostId: 'post-other-ch', unanswered: 1 }]);
    expect(limitedRes.totals).toEqual([{ connectionId: o.otherId, externalPostId: 'post-other-ch', total: 1, pending: 0, resolved: 0 }]);
  });

  it('filters conversation.list, counts, and inbox_facets strictly to comment_thread conversations of externalPostId (#13687)', async () => {
    const o = await org();
    await ingest(o, [comment('f1', 'shared-post'), comment('f2', 'other-post'), direct('f-direct')]);
    await ingest(o, [comment('f3', 'shared-post')], o.otherId);
    const f1 = await threadOf(o, 'f1');
    const f3 = await threadOf(o, 'f3');

    // Exact (connectionId, externalPostId) avoids cross-channel collision.
    const scopedList = await rt.query<ConversationListed>('kernel.conversation.list', { status: 'new', connectionId: o.connectionId, externalPostId: 'shared-post', limit: 20 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(scopedList.conversations.map((c) => c.id)).toEqual([f1]);

    // Without connectionId, owner sees both channels' threads for shared-post, while limited member only sees o.otherId.
    const ownerAll = await rt.query<ConversationListed>('kernel.conversation.list', { status: 'new', externalPostId: 'shared-post', limit: 20 }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerAll.conversations.map((c) => c.id).sort()).toEqual([f1, f3].sort());
    const limitedAll = await rt.query<ConversationListed>('kernel.conversation.list', { status: 'new', externalPostId: 'shared-post', limit: 20 }, { actor: asUser(o.limited), orgId: o.orgId });
    expect(limitedAll.conversations.map((c) => c.id)).toEqual([f3]);

    // Counts and inboxFacets respect externalPostId and channel scope.
    const ownerCounts = await rt.query<ConversationCounted>('kernel.conversation.counts', { externalPostId: 'shared-post' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerCounts.new).toBe(2);
    const limitedCounts = await rt.query<ConversationCounted>('kernel.conversation.counts', { externalPostId: 'shared-post' }, { actor: asUser(o.limited), orgId: o.orgId });
    expect(limitedCounts.new).toBe(1);
    const ownerFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', { externalPostId: 'shared-post', connectionId: o.connectionId, status: 'new' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(ownerFacets.byStatus.new).toBe(1);
    expect(ownerFacets.byKind.direct).toBe(0);
    const limitedFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', { externalPostId: 'shared-post', status: 'new' }, { actor: asUser(o.limited), orgId: o.orgId });
    expect(limitedFacets.byStatus.new).toBe(1);
  });
});
