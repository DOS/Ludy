// SPDX-License-Identifier: AGPL-3.0-only
// The hot buying leads of the Inbox list (`crm.dy_cskh.hot_leads_source`, `listHotLeadsForInbox`, #13721) on real PostgreSQL 17:
// - scores threads nobody has opened from their newest customer messages, with no model call and no write;
// - uses Dy's saved triage while no newer customer message arrived, and the messages once one did;
// - leaves out complaints, resolved threads, threads a person labelled as something else, and threads with no customer text;
// - rejects an oversized batch.
// Security invariants (viewer direct-thread denial, cross-org isolation, MCP 403 refusal, no message text leak) live in
// `apps/kernel/test/invariant/dy-hot-leads.db.test.ts`.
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
import { listHotLeadsForInbox, dyCskhAi, triageConversationForInbox } from '../src/dy-cskh-ai.ts';
import { DraftBudget } from '../src/ai-draft-limit.ts';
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
    return { orgId, owner, thread, next, save, hot };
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

  it("uses Dy's saved score until the customer writes again, edits, removes, or hides a message", async () => {
    const o = await setupOrg();
    const id = await o.thread(['Shop báo giá giúp mình']);
    await o.save(id, { intent: 'support', score: 30, tier: 'cold' });
    expect(await o.hot(o.owner, [id])).toEqual([]);

    await o.save(id, { intent: 'sales_lead', score: 91, tier: 'hot' });
    expect(await o.hot(o.owner, [id])).toEqual([{ conversationId: id, intent: 'sales_lead', score: 91 }]);

    // Editing the inbound body in place (same seq) invalidates the saved score via inboundHash mismatch.
    await rows(
      "UPDATE ludy_kernel.conversation_message SET body = 'Hàng bị lỗi rồi, mình muốn khiếu nại' WHERE org_id = $1 AND conversation_id = $2 AND seq = 1",
      [o.orgId, id],
    );
    expect(await o.hot(o.owner, [id])).toEqual([]);

    // Restoring a hot quote message and saving a score, then hiding a second inbound message with the first still visible.
    const secondId = await o.thread(['Shop hướng dẫn cách dùng với']);
    await rows(
      "INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at) SELECT org_id, $3, conversation_id, channel_connection_id, kind, 2, 'in', now(), now(), 'contact', NULL, author_identity_id, 'Shop báo giá giúp mình 30 bộ nhé', true, true, NULL, NULL FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND seq = 1",
      [o.orgId, secondId, randomUUID()],
    );
    await rows('UPDATE ludy_kernel.conversation SET last_seq = 2 WHERE org_id = $1 AND id = $2', [o.orgId, secondId]);
    await o.save(secondId, { intent: 'pricing_quote', score: 88, tier: 'hot', lastSeq: 2 });
    expect(await o.hot(o.owner, [secondId])).toEqual([{ conversationId: secondId, intent: 'pricing_quote', score: 88 }]);
    await rows(
      'UPDATE ludy_kernel.conversation_message SET hidden_at = now() WHERE org_id = $1 AND conversation_id = $2 AND seq = 2',
      [o.orgId, secondId],
    );
    expect(await o.hot(o.owner, [secondId])).toEqual([]);

    // A stale expectedInboundHash is explicitly rejected (409 CONVERSATION_TRIAGE_STALE) and leaves dy_triage untouched.
    await expect(
      rt.execute(
        'crm.dy_cskh.triage_save',
        {
          conversationId: secondId,
          triage: { intent: 'sales_lead', score: 95, tier: 'hot', rationale: 'Stale.', tags: ['sales-lead'], source: 'ai', lastSeq: 2, triagedAt: new Date().toISOString() },
          expectedInboundHash: '0'.repeat(64),
        },
        { actor: asUser(o.owner), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 409, code: 'CONVERSATION_TRIAGE_STALE' });
    expect(await o.hot(o.owner, [secondId])).toEqual([]);

    // Opening the thread without `force` after an in-place edit re-scores and saves a fresh triage instead of returning the stale cache.
    const editedTriage = await triageConversationForInbox(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      o.orgId,
      asUser(o.owner),
      { conversationId: id, locale: 'vi' },
    );
    expect(editedTriage.persisted).toBe(true);
    expect(editedTriage.triage.intent).toBe('complaint');

    // A legacy stored dy_triage without inboundHash is also re-scored and repaired on read without `force`.
    const legacyId = await o.thread(['Shop báo giá giúp mình 30 bộ nhé']);
    await rows('UPDATE ludy_kernel.conversation SET dy_triage = $3::jsonb WHERE org_id = $1 AND id = $2', [
      o.orgId,
      legacyId,
      JSON.stringify({ intent: 'support', score: 20, tier: 'cold', rationale: 'Legacy.', tags: [], source: 'deterministic', lastSeq: 1, triagedAt: new Date().toISOString() }),
    ]);
    const repaired = await triageConversationForInbox(
      rt,
      dyCskhAi(null, new DraftBudget(), new DraftBudget()),
      o.orgId,
      asUser(o.owner),
      { conversationId: legacyId, locale: 'vi' },
    );
    expect(repaired.persisted).toBe(true);
    expect(repaired.triage.intent).toBe('pricing_quote');
    expect((await o.hot(o.owner, [legacyId])).map((l) => l.conversationId)).toEqual([legacyId]);

    await o.next(id, 2, 'Hàng giao bị lỗi, mình muốn khiếu nại');
    expect(await o.hot(o.owner, [id])).toEqual([]);

    // First triage with no prior stored dy_triage rejects with CONVERSATION_TRIAGE_STALE when last_seq advanced (#13746),
    // instead of returning normalizedTriage and falsely reporting persisted: true.
    const freshId = await o.thread(['Shop báo giá giúp mình']);
    await o.next(freshId, 2, 'Thêm một tin mới nữa');
    await expect(
      o.save(freshId, { intent: 'pricing_quote', score: 85, tier: 'hot', lastSeq: 1 }),
    ).rejects.toMatchObject({ status: 409, code: 'CONVERSATION_TRIAGE_STALE' });
    const freshRow = await rows<{ dy_triage: unknown }>(
      'SELECT dy_triage FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2',
      [o.orgId, freshId],
    );
    expect(freshRow[0]?.dy_triage).toBeNull();

    // Even when a prior stored dy_triage exists, if last_seq advanced and the stored triage matches the submitted
    // lastSeq + triagedAt, triage_save rejects with CONVERSATION_TRIAGE_STALE so callers never report persisted: true.
    const matchId = await o.thread(['Shop báo giá giúp mình']);
    const sameTs = '2026-12-29T12:00:00.000Z';
    await o.save(matchId, { intent: 'pricing_quote', score: 80, tier: 'hot', lastSeq: 1, triagedAt: sameTs });
    await o.next(matchId, 2, 'Tin mới sau đó');
    await expect(
      o.save(matchId, { intent: 'pricing_quote', score: 80, tier: 'hot', lastSeq: 1, triagedAt: sameTs }),
    ).rejects.toMatchObject({ status: 409, code: 'CONVERSATION_TRIAGE_STALE' });
  });

  it('rejects an oversized batch', async () => {
    const a = await setupOrg();
    await expect(
      listHotLeadsForInbox(rt, a.orgId, asUser(a.owner), { conversationIds: Array.from({ length: DY_HOT_LEADS_BATCH_MAX + 1 }, () => randomUUID()) }),
    ).rejects.toThrow();
  });
});
