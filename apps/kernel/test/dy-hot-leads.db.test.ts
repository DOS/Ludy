// SPDX-License-Identifier: AGPL-3.0-only
// The hot buying leads of the Inbox list (`crm.dy_cskh.hot_leads_source`, `listHotLeadsForInbox`, #13721) on real PostgreSQL 17:
// - scores threads nobody has opened from their newest customer messages, with no model call and no write;
// - uses Dy's saved triage while no newer customer message arrived, and the messages once one did;
// - leaves out complaints, resolved threads, threads a person labelled as something else, and threads with no customer text;
// - a caller gets no thread they may not read, another org gets nothing, and an MCP grant is refused.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DY_HOT_LEADS_BATCH_MAX, zDyHotLeadsResult, type DyConversationTriage } from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { listHotLeadsForInbox } from '../src/dy-cskh-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('hot leads of the Inbox list (#13721)', () => {
  const dbName = `ludy_test_hot_leads_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => withClient(adminUrl, async (c) => (await c.query<T>(text, params)).rows);
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@hot.test`, name: null }) as Promise<string>;

  async function setupOrg() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const viewer = await person('viewer');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]);
    const channel = randomUUID();
    const identity = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by) VALUES ($1, $2, 'zalo_oa', $3, 'Shop', 'active', $4)",
      [orgId, channel, `zalo-${randomUUID().slice(0, 8)}`, owner],
    );
    await rows("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'zalo', $3, 'Chị Lan')", [
      orgId,
      identity,
      `ext-${randomUUID().slice(0, 8)}`,
    ]);
    const say = async (conversationId: string, kind: string, seq: number, body: string) => {
      await rows(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'in', now(), now(), 'contact', NULL, $7, $8, true, true, NULL, NULL)`,
        [orgId, randomUUID(), conversationId, channel, kind, seq, identity, body],
      );
    };
    const thread = async (bodies: string[], over: { kind?: 'direct' | 'comment_thread'; resolved?: boolean; intent?: string } = {}) => {
      const id = randomUUID();
      const kind = over.kind ?? 'comment_thread';
      await rows(
        `INSERT INTO ludy_kernel.conversation (org_id, id, kind, channel_connection_id, external_thread_id, identity_id, status, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'new', $7, now(), now())`,
        [orgId, id, kind, channel, `thread-${id}`, identity, bodies.length],
      );
      for (const [i, body] of bodies.entries()) await say(id, kind, i + 1, body);
      if (over.intent) await rt.execute('kernel.conversation.set_intent', { conversationId: id, intent: over.intent }, { actor: asUser(owner), orgId });
      if (over.resolved) await rows("UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = now() WHERE org_id = $1 AND id = $2", [orgId, id]);
      return id;
    };
    const next = async (id: string, seq: number, body: string) => {
      await say(id, 'comment_thread', seq, body);
      await rows('UPDATE ludy_kernel.conversation SET last_seq = $3 WHERE org_id = $1 AND id = $2', [orgId, id, seq]);
    };
    const save = (id: string, over: Partial<DyConversationTriage>) =>
      rt.execute(
        'crm.dy_cskh.triage_save',
        {
          conversationId: id,
          triage: { intent: 'other', score: 20, tier: 'cold', rationale: 'Phân loại nội bộ.', tags: ['general-inquiry'], source: 'ai', lastSeq: 1, triagedAt: new Date().toISOString(), ...over },
        },
        { actor: asUser(owner), orgId },
      );
    const hot = async (user: string, ids: string[]) => {
      const result = await listHotLeadsForInbox(rt, orgId, asUser(user), { conversationIds: ids });
      return zDyHotLeadsResult.parse(result).leads;
    };
    return { orgId, owner, viewer, thread, next, save, hot };
  }

  beforeAll(async () => {
    await withClient(ADMIN as string, async (c) => void (await c.query(`CREATE DATABASE ${dbName}`)));
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    await withClient(ADMIN, async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)));
  });

  it('scores threads nobody opened, leaves out what is no lead, and writes nothing', async () => {
    const o = await setupOrg();
    const quote = await o.thread(['Shop báo giá giúp mình 30 bộ nhé']);
    const buy = await o.thread(['Mình muốn đặt hàng luôn'], { intent: 'order_or_price' });
    const others = [
      await o.thread(['Hàng bị lỗi rồi, báo giá sửa giúp mình']),
      await o.thread(['Shop hướng dẫn cách dùng với']),
      await o.thread(['Shop báo giá giúp mình'], { resolved: true }),
      await o.thread(['Shop báo giá giúp mình'], { intent: 'spam' }),
      await o.thread([]),
    ];
    const leads = await o.hot(o.owner, [quote, buy, ...others, quote]);
    expect(new Map(leads.map((l) => [l.conversationId, l.intent]))).toEqual(
      new Map([
        [quote, 'pricing_quote'],
        [buy, 'sales_lead'],
      ]),
    );
    expect(leads).toHaveLength(2);
    expect(leads.every((l) => l.score >= 70)).toBe(true);
    const saved = await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.conversation WHERE org_id = $1 AND dy_triage IS NOT NULL', [o.orgId]);
    expect(saved[0]?.n).toBe('0');
  });

  it("uses Dy's saved score until the customer writes again", async () => {
    const o = await setupOrg();
    const id = await o.thread(['Shop báo giá giúp mình']);
    await o.save(id, { intent: 'support', score: 30, tier: 'cold' });
    expect(await o.hot(o.owner, [id])).toEqual([]);

    await o.save(id, { intent: 'sales_lead', score: 91, tier: 'hot' });
    expect(await o.hot(o.owner, [id])).toEqual([{ conversationId: id, intent: 'sales_lead', score: 91 }]);

    await o.next(id, 2, 'Hàng giao bị lỗi, mình muốn khiếu nại');
    expect(await o.hot(o.owner, [id])).toEqual([]);
  });

  it('gives no thread the caller may not read, nothing across orgs, and refuses an MCP grant and an oversized batch', async () => {
    const a = await setupOrg();
    const b = await setupOrg();
    const direct = await a.thread(['Shop báo giá giúp mình'], { kind: 'direct' });
    const comment = await a.thread(['Shop báo giá giúp mình']);

    expect((await a.hot(a.owner, [direct, comment])).map((l) => l.conversationId).sort()).toEqual([direct, comment].sort());
    // A viewer may read comments but not direct messages: the direct thread is left out, with no error that tells it exists.
    expect((await a.hot(a.viewer, [direct, comment])).map((l) => l.conversationId)).toEqual([comment]);
    expect(await b.hot(b.owner, [direct, comment])).toEqual([]);

    const grantId = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [a.orgId, grantId, a.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const mcp: UserActor = { ...asUser(a.owner), mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' } };
    await expect(listHotLeadsForInbox(rt, a.orgId, mcp, { conversationIds: [comment] })).rejects.toMatchObject({ status: 403 });
    await expect(
      listHotLeadsForInbox(rt, a.orgId, asUser(a.owner), { conversationIds: Array.from({ length: DY_HOT_LEADS_BATCH_MAX + 1 }, () => randomUUID()) }),
    ).rejects.toThrow();
  });
});
