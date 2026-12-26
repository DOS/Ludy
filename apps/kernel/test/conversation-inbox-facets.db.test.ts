// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for kernel.conversation.inbox_facets (#12162):
// verifies grouped counts (byAssignee, byStatus, byKind, byChannel), per-member read state,
// channel_access private-channel RBAC isolation, direct.read gating, and cross-org tenant isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationEvent, ConversationInboxFacets } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('kernel.conversation.inbox_facets (#12162)', () => {
  const dbName = `ludy_test_inbox_facets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@facets.test`, name: null }) as Promise<string>;

  let tick = 0;
  const ev = (kind: ConversationEvent['kind'], threadId: string, text: string): ConversationEvent => ({
    kind,
    threadId,
    ...(kind === 'comment_thread' ? { postId: 'post-1' } : {}),
    messageId: `msg-${threadId}-${tick++}`,
    direction: 'in',
    contact: { id: `c-${threadId}`, name: `Khach ${threadId}` },
    text,
    at: new Date(Date.now() - 300_000 + tick * 1000).toISOString(),
  });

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
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    await withClient(ADMIN, async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)));
  });

  it('returns grouped facet counts and strictly enforces channel_access RBAC, direct.read, and tenant isolation', async () => {
    const owner = await person('owner');
    const desk = await person('desk');
    const plain = await person('plain');
    const otherOwner = await person('other-owner');

    const { orgId } = await createOrg(rt, asUser(owner), `OrgA ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(rt, asUser(otherOwner), `OrgB ${randomUUID().slice(0, 6)}`);

    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
      [orgId, desk, plain],
    );
    await rows(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)",
      [orgId, desk, owner],
    );

    const chPublic = randomUUID();
    const chPrivate = randomUUID();
    const chZalo = randomUUID();
    const chRevoked = randomUUID();
    const chBank = randomUUID();
    const chAds = randomUUID();
    const chOrgB = randomUUID();

    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES
         ($1, $2, 'facebook_page', $3, 'Alpha Page', 'active', $4),
         ($1, $5, 'facebook_page', $6, 'Beta VIP Page', 'active', $4),
         ($1, $7, 'zalo_oa', $8, 'Zalo Shop', 'active', $4),
         ($1, $9, 'sandbox', $10, 'Old Revoked', 'revoked', $4),
         ($1, $11, 'bank_acb', $12, 'ACB Treasury', 'active', $4),
         ($1, $13, 'meta_ads', $14, 'Meta Ad Account', 'active', $4)`,
      [
        orgId,
        chPublic, `fb-pub-${randomUUID().slice(0, 6)}`, owner,
        chPrivate, `fb-priv-${randomUUID().slice(0, 6)}`,
        chZalo, `zalo-${randomUUID().slice(0, 6)}`,
        chRevoked, `rev-${randomUUID().slice(0, 6)}`,
        chBank, `bank-${randomUUID().slice(0, 6)}`,
        chAds, `ads-${randomUUID().slice(0, 6)}`,
      ],
    );
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'facebook_page', $3, 'OrgB Secret Page', 'active', $4)`,
      [orgB, chOrgB, `fb-orgb-${randomUUID().slice(0, 6)}`, otherOwner],
    );

    // Restrict `desk` strictly to chPublic and chZalo (NOT chPrivate).
    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4), ($1, $2, $5, $4)',
      [orgId, desk, chPublic, owner, chZalo],
    );

    // Ingest conversations across all channels:
    // chPublic: 1 comment_thread (assigned to desk, new), 1 direct (unassigned, pending via resolve+reopen or reply -> we'll resolve one)
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chPublic, events: [ev('comment_thread', 'pub-c1', 'Hoi gia'), ev('direct', 'pub-d1', 'Nhan rieng')] },
      { actor: SYSTEM, orgId },
    );
    // chPrivate: 1 comment_thread (new, unassigned), 1 direct (new, unassigned)
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chPrivate, events: [ev('comment_thread', 'priv-c1', 'VIP comment'), ev('direct', 'priv-d1', 'VIP DM')] },
      { actor: SYSTEM, orgId },
    );
    // chZalo: 1 direct (new, unassigned), 1 direct (resolved)
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chZalo, events: [ev('direct', 'zalo-d1', 'Zalo 1'), ev('direct', 'zalo-d2', 'Zalo 2')] },
      { actor: SYSTEM, orgId },
    );
    // Org B: 1 comment_thread
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chOrgB, events: [ev('comment_thread', 'orgb-c1', 'Other org')] },
      { actor: SYSTEM, orgId: orgB },
    );

    const idOf = async (targetOrg: string, ext: string) =>
      ((await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [targetOrg, ext]))[0] as { id: string }).id;

    const pubC1 = await idOf(orgId, 'pub-c1');
    const zaloD2 = await idOf(orgId, 'zalo-d2');

    // Assign pubC1 to desk, resolve zaloD2, and have desk mark pubC1 as read.
    await rt.execute('kernel.conversation.assign', { conversationId: pubC1, assigneeUserId: desk }, { actor: asUser(owner), orgId });
    await rt.execute('kernel.conversation.resolve', { conversationId: zaloD2 }, { actor: asUser(owner), orgId });
    await rt.execute('kernel.conversation.mark_read', { conversationId: pubC1, seq: 1 }, { actor: asUser(desk), orgId });

    // 1. Owner sees all 3 non-revoked channels in Org A (never Org B, never revoked).
    const ownerFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', {}, { actor: asUser(owner), orgId });
    expect(ownerFacets.byStatus).toEqual({ new: 5, pending: 0, resolved: 1 });
    expect(ownerFacets.byKind).toEqual({ comment_thread: 2, direct: 4, email: 0, lead: 0 });
    expect(ownerFacets.byAssignee).toEqual({ me: 0, unassigned: 4 });
    expect(ownerFacets.byChannel).toEqual([
      { connectionId: chPublic, provider: 'facebook_page', displayName: 'Alpha Page', openCount: 2, unreadCount: 2 },
      { connectionId: chPrivate, provider: 'facebook_page', displayName: 'Beta VIP Page', openCount: 2, unreadCount: 2 },
      { connectionId: chZalo, provider: 'zalo_oa', displayName: 'Zalo Shop', openCount: 1, unreadCount: 1 },
    ]);

    // 2. Desk member (restricted by channel_access to chPublic + chZalo) NEVER sees chPrivate or its counts.
    const deskFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', {}, { actor: asUser(desk), orgId });
    expect(deskFacets.byStatus).toEqual({ new: 3, pending: 0, resolved: 1 });
    expect(deskFacets.byKind).toEqual({ comment_thread: 1, direct: 3, email: 0, lead: 0 });
    expect(deskFacets.byAssignee).toEqual({ me: 1, unassigned: 2 });
    expect(deskFacets.byChannel).toEqual([
      // pubC1 was marked read by desk -> unreadCount is 1 (pub-d1 only), openCount is 2.
      { connectionId: chPublic, provider: 'facebook_page', displayName: 'Alpha Page', openCount: 2, unreadCount: 1 },
      { connectionId: chZalo, provider: 'zalo_oa', displayName: 'Zalo Shop', openCount: 1, unreadCount: 1 },
    ]);
    expect(deskFacets.byChannel.some((c) => c.connectionId === chPrivate)).toBe(false);

    // 3. Plain member (no channel_access restriction, but NO direct.read permission):
    // sees only comment_thread counts and never sees direct-only Zalo channel or DM counts.
    const plainFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', {}, { actor: asUser(plain), orgId });
    expect(plainFacets.byStatus).toEqual({ new: 2, pending: 0, resolved: 0 });
    expect(plainFacets.byKind).toEqual({ comment_thread: 2, direct: 0, email: 0, lead: 0 });
    expect(plainFacets.byAssignee).toEqual({ me: 0, unassigned: 1 });
    expect(plainFacets.byChannel).toEqual([
      { connectionId: chPublic, provider: 'facebook_page', displayName: 'Alpha Page', openCount: 1, unreadCount: 1 },
      { connectionId: chPrivate, provider: 'facebook_page', displayName: 'Beta VIP Page', openCount: 1, unreadCount: 1 },
    ]);
    expect(plainFacets.byChannel.some((c) => c.connectionId === chZalo)).toBe(false);

    // 4. Filtered facets: filtering by connectionId or kind narrows byStatus/byAssignee/byKind while keeping byChannel complete.
    const filteredChannel = await rt.query<ConversationInboxFacets>(
      'kernel.conversation.inbox_facets',
      { connectionId: chPublic },
      { actor: asUser(owner), orgId },
    );
    expect(filteredChannel.byStatus).toEqual({ new: 2, pending: 0, resolved: 0 });
    expect(filteredChannel.byAssignee).toEqual({ me: 0, unassigned: 1 });
    expect(filteredChannel.byChannel).toHaveLength(3);

    const filteredKind = await rt.query<ConversationInboxFacets>(
      'kernel.conversation.inbox_facets',
      { kind: 'comment_thread' },
      { actor: asUser(owner), orgId },
    );
    expect(filteredKind.byStatus).toEqual({ new: 2, pending: 0, resolved: 0 });
    expect(filteredKind.byChannel).toHaveLength(3);

    // Status-scoped byAssignee matches conversation.list row counts for the same status + assignee filters.
    const deskNewFacets = await rt.query<ConversationInboxFacets>(
      'kernel.conversation.inbox_facets',
      { status: 'new' },
      { actor: asUser(desk), orgId },
    );
    const deskNewAll = await rt.query<{ conversations: unknown[] }>('kernel.conversation.list', { status: 'new' }, { actor: asUser(desk), orgId });
    const deskNewMe = await rt.query<{ conversations: unknown[] }>('kernel.conversation.list', { status: 'new', assignee: 'me' }, { actor: asUser(desk), orgId });
    const deskNewNone = await rt.query<{ conversations: unknown[] }>('kernel.conversation.list', { status: 'new', assignee: 'none' }, { actor: asUser(desk), orgId });
    expect(deskNewFacets.byStatus.new).toBe(deskNewAll.conversations.length);
    expect(deskNewFacets.byAssignee.me).toBe(deskNewMe.conversations.length);
    expect(deskNewFacets.byAssignee.unassigned).toBe(deskNewNone.conversations.length);

    const deskResolvedFacets = await rt.query<ConversationInboxFacets>(
      'kernel.conversation.inbox_facets',
      { status: 'resolved' },
      { actor: asUser(desk), orgId },
    );
    expect(deskResolvedFacets.byAssignee).toEqual({ me: 0, unassigned: 1 });

    // 5. Org B owner sees strictly Org B's data.
    const orgBFacets = await rt.query<ConversationInboxFacets>('kernel.conversation.inbox_facets', {}, { actor: asUser(otherOwner), orgId: orgB });
    expect(orgBFacets.byStatus).toEqual({ new: 1, pending: 0, resolved: 0 });
    expect(orgBFacets.byChannel).toEqual([
      { connectionId: chOrgB, provider: 'facebook_page', displayName: 'OrgB Secret Page', openCount: 1, unreadCount: 1 },
    ]);
  });
});
