// SPDX-License-Identifier: AGPL-3.0-only
// The revision of an AI draft a person sent back (#6510, owner decision 2026-12-04; docs/plan/social.md section 3.8): `social.mcp.draft_revise` as the runtime runs it for a company grant that holds
// `ludy.social.draft`, with the read `social.mcp.change_requests` that tells the app what to change. The database pins (what the sealed context may update) are in
// test/invariant/mcp-social-draft-revise.db.test.ts and the read's privacy pins in test/invariant/social-mcp-change-requests.db.test.ts; this file keeps the flow: a person sends it back, the app reads the
// note, revises, the channels are drafts again with a new hash, the person reads the diff and sends it to review, and each refusal. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL;
// each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { socialCommands, socialQueries } from '@ludy/mod-social';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Created {
  postId: string;
  revision: number;
  variants: Array<{ variantId: string; connectionId: string }>;
}
interface Revised {
  postId: string;
  revision: number;
  variants: Array<{ variantId: string; connectionId: string; revision: number; status: string }>;
}
interface SentBack {
  drafts: Array<{ postId: string; revision: number; text: string; channels: Array<{ variantId: string; connectionId: string; revision: number; text: string; note: string | null }> }>;
  total: number;
}

suite('the MCP draft revision (#6510)', () => {
  const dbName = `ludy_test_social_mcp_revise_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  const users = { ownerA: '', adminA: '', ownerB: '' };
  const conns = { a1: '', a2: '' };

  const browser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const mcp = (userId: string, grantId: string, scopes: readonly string[]): UserActor => ({ type: 'user', userId, aal: 'aal1', mcp: { grantId, clientId: 'client-1', clientName: 'Test client', scopes } });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  async function insertGrant(orgId: string, userId: string, scopes: string[]) {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3)`,
        [orgId, id, userId, `oauth-${id}`, `client-${id}`, scopes],
      ),
    );
    return id;
  }
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }
  async function channel(orgId: string, owner: string, name: string) {
    const id = randomUUID();
    await admin((c) =>
      c.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, 'sandbox', `acct-${id.slice(0, 8)}`, name, owner]),
    );
    return id;
  }

  const person = (userId = users.ownerA) => ({ actor: browser(userId), orgId: orgA });
  // One AI app: the owner's grant that makes the drafts, reads the requests and revises, as a connected app keeps one grant. `fresh` is another app (another grant) of the same person.
  const DRAFT_SCOPES = ['ludy.read', 'ludy.social.draft'];
  let ownerGrant = '';
  const writer = async (owner = users.ownerA, scopes: string[] = DRAFT_SCOPES, fresh = false) => ({
    actor: mcp(owner, owner === users.ownerA && scopes === DRAFT_SCOPES && !fresh ? ownerGrant : await insertGrant(orgA, owner, scopes), scopes),
    orgId: orgA,
  });
  const draft = async (input: unknown) => runtime.execute<Created>('social.mcp.draft_create', input, await writer());
  const revise = async (input: unknown, ctx?: { actor: UserActor; orgId: string }) => runtime.execute<Revised>('social.mcp.draft_revise', input, ctx ?? (await writer()));
  const asked = async (ctx?: { actor: UserActor; orgId: string }) => runtime.query<SentBack>('social.mcp.change_requests', {}, ctx ?? (await writer()));
  const post = (postId: string) => admin(async (c) => (await c.query('SELECT * FROM ludy_social.post WHERE id = $1', [postId])).rows[0]);
  const variants = (postId: string) => admin(async (c) => (await c.query('SELECT * FROM ludy_social.post_variant WHERE post_id = $1 ORDER BY position', [postId])).rows);

  // A person sends the draft to review and asks for changes on every channel.
  async function sendBack(postId: string, comment: string | undefined = 'Viết lại cho thân thiện hơn') {
    await runtime.execute('social.post.submit', { postId }, person());
    const rows = await variants(postId);
    await runtime.execute(
      'social.variant.decide',
      { postId, decision: 'changes_requested', ...(comment === undefined ? {} : { comment }), variants: rows.map((v) => ({ variantId: v.id, revision: v.revision, contentHash: v.content_hash })) },
      person(),
    );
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 6 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...socialCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...socialQueries] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'social-mcp-revise', subject: key, email: `${key}@social-mcp-revise.test`, name: null });
    }
    orgA = (await createOrg(runtime, browser(users.ownerA), 'Org A')).orgId;
    await admin((c) => c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, users.adminA]));
    conns.a1 = await channel(orgA, users.ownerA, 'Trang Facebook A');
    conns.a2 = await channel(orgA, users.ownerA, 'Kênh thứ hai');
    ownerGrant = await insertGrant(orgA, users.ownerA, DRAFT_SCOPES);
  }, 180_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('reads the reviewer\'s note, revises the post text, and the channels are drafts again with a new revision and hash, ready for a person to send to review', async () => {
    const made = await draft({ body: 'Khuyến mãi tháng 12', channels: [{ connectionId: conns.a1 }, { connectionId: conns.a2 }] });
    await sendBack(made.postId);
    const before = await variants(made.postId);
    expect(before.map((v) => v.status)).toEqual(['changes_requested', 'changes_requested']);
    const read = (await asked()).drafts.find((d) => d.postId === made.postId);
    expect(read?.channels.map((c) => c.note)).toEqual(['Viết lại cho thân thiện hơn', 'Viết lại cho thân thiện hơn']);
    const revised = await revise({ postId: made.postId, revision: read?.revision, body: 'Ưu đãi tháng 12, nhẹ nhàng hơn' });
    const after = await variants(made.postId);
    expect(after.map((v) => [v.status, v.revision, v.review_since])).toEqual([['draft', 2, null], ['draft', 2, null]]);
    expect(after.map((v) => v.content_hash)).not.toEqual(before.map((v) => v.content_hash));
    expect(revised.revision).toBe(2);
    expect(revised.variants.map((v) => [v.status, v.revision])).toEqual([['draft', 2], ['draft', 2]]);
    expect(await post(made.postId)).toMatchObject({ body: 'Ưu đãi tháng 12, nhẹ nhàng hơn', title: null, revision: 2, status: 'draft', origin: 'ai', actor_origin: 'mcp', tainted: true, author_user_id: users.ownerA });
    // It is not on the list of sent-back drafts any more, and a person can send it to review again.
    expect((await asked()).drafts.some((d) => d.postId === made.postId)).toBe(false);
    await runtime.execute('social.post.submit', { postId: made.postId }, person());
    expect((await variants(made.postId)).map((v) => v.status)).toEqual(['in_review', 'in_review']);
  });

  it('revises one channel\'s own text and leaves the other as it was', async () => {
    const made = await draft({ body: 'Bài chung', channels: [{ connectionId: conns.a1, body: 'Riêng kênh một' }, { connectionId: conns.a2, body: 'Riêng kênh hai' }] });
    await sendBack(made.postId);
    const first = made.variants[0]?.variantId as string;
    const revised = await revise({ postId: made.postId, revision: 1, channels: [{ variantId: first, body: 'Kênh một đã sửa' }] });
    expect(revised.variants.map((v) => v.variantId)).toEqual([first]);
    const rows = await variants(made.postId);
    expect(rows.map((v) => [v.body, v.status, v.revision])).toEqual([['Kênh một đã sửa', 'draft', 2], ['Riêng kênh hai', 'changes_requested', 1]]);
    // The post's own text did not move; its revision went up, because the post is always written first.
    expect(await post(made.postId)).toMatchObject({ body: 'Bài chung', revision: 2 });
  });

  it('refuses a draft that is not sent back, a person\'s draft, a stale revision, a text that changes nothing and a channel of another post', async () => {
    const plain = await draft({ body: 'Chưa gửi duyệt', channels: [{ connectionId: conns.a1 }] });
    expect((await refusal(revise({ postId: plain.postId, revision: 1, body: 'x' }))).code).toBe('DRAFT_NOT_SENT_BACK');
    const human = await runtime.execute<{ postId: string }>('social.post.create', { body: 'Bài người viết', channels: [{ connectionId: conns.a1 }] }, person());
    expect((await refusal(revise({ postId: human.postId, revision: 1, body: 'x' }))).code).toBe('DRAFT_NOT_REVISABLE');
    const sent = await draft({ body: 'Sẽ bị trả lại', channels: [{ connectionId: conns.a1 }] });
    await sendBack(sent.postId);
    expect((await refusal(revise({ postId: sent.postId, revision: 7, body: 'x' }))).code).toBe('STALE_REVISION');
    expect((await refusal(revise({ postId: sent.postId, revision: 1, body: 'Sẽ bị trả lại' }))).code).toBe('NOTHING_TO_REVISE');
    expect((await refusal(revise({ postId: sent.postId, revision: 1, channels: [{ variantId: randomUUID(), body: 'x' }] }))).code).toBe('VARIANT_NOT_FOUND');
    const other = await draft({ body: 'Bài khác', channels: [{ connectionId: conns.a2 }] });
    expect((await refusal(revise({ postId: sent.postId, revision: 1, channels: [{ variantId: other.variants[0]?.variantId, body: 'x' }] }))).code).toBe('VARIANT_NOT_FOUND');
    // A draft is revised once per round: after it, it is a draft again and a person must send it back.
    await revise({ postId: sent.postId, revision: 1, body: 'Lần sửa đầu' });
    expect((await refusal(revise({ postId: sent.postId, revision: 2, body: 'Lần sửa thứ hai' }))).code).toBe('DRAFT_NOT_SENT_BACK');
  });

  it('refuses another AI app of the same person: it neither reads the requests of the first app\'s draft nor revises it', async () => {
    const made = await draft({ body: 'Của ứng dụng thứ nhất', channels: [{ connectionId: conns.a1 }] });
    await sendBack(made.postId);
    const second = await writer(users.ownerA, DRAFT_SCOPES, true);
    expect((await asked(second)).drafts.some((d) => d.postId === made.postId)).toBe(false);
    expect((await asked()).drafts.some((d) => d.postId === made.postId)).toBe(true);
    expect((await refusal(revise({ postId: made.postId, revision: 1, body: 'x' }, second))).code).toBe('DRAFT_NOT_REVISABLE');
    expect((await variants(made.postId)).map((v) => v.status)).toEqual(['changes_requested']);
    // The first app still can.
    await revise({ postId: made.postId, revision: 1, body: 'Ứng dụng thứ nhất sửa' });
  });

  it('refuses the draft of another person\'s grant, and a grant without the draft scope; nothing else of the post changes', async () => {
    const made = await draft({ body: 'Của chủ sở hữu', channels: [{ connectionId: conns.a1 }] });
    await sendBack(made.postId);
    const admin2 = await writer(users.adminA);
    expect((await refusal(revise({ postId: made.postId, revision: 1, body: 'x' }, admin2))).code).toBe('DRAFT_NOT_REVISABLE');
    const readOnly = await refusal(revise({ postId: made.postId, revision: 1, body: 'x' }, await writer(users.ownerA, ['ludy.read'])));
    expect([readOnly.status, readOnly.details]).toEqual([403, expect.objectContaining({ rule: 'mcp_scope' })]);
    // The input takes the text and nothing else: a status, a time or any other field is refused before anything runs.
    await refusal(revise({ postId: made.postId, revision: 1, body: 'x', status: 'approved' }));
    await refusal(revise({ postId: made.postId, revision: 1 }));
    expect((await variants(made.postId)).map((v) => v.status)).toEqual(['changes_requested']);
  });
});
