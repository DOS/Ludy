// SPDX-License-Identifier: AGPL-3.0-only
// Security & tenancy invariants for Engage AI reply-draft outcomes (#7951):
// 1. Cross-org isolation: Org B reads zero reply-draft outcome counts, timing, or AI costs from Org A.
// 2. Within-org RLS scope: a plain member without direct-message access sees zero direct-thread outcomes,
//    and members/viewers never see org AI draft cost figures.
// 3. DB guard & column immutability: members cannot forge system_none, cannot tamper with decided drafts or
//    is_retry, and ludy_tenant cannot UPDATE insert-only reply outcome columns on conversation_message.
// 4. Human-approval preservation: a spoofed or non-live draftId on reply is never counted as ai_draft.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDraftOutcomes, ConversationEvent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('AI reply-draft outcome security & tenancy invariants (#7951)', () => {
  const dbName = `ludy_test_draft_outcomes_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };
  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => withAdmin(async (c) => (await c.query<T>(text, params)).rows);
  async function asMemberSql<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  const person = async (tag: string) =>
    (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@inv.test`, name: null })) as string;

  async function seedOrg(label: string) {
    const owner = await person(`${label}-owner`);
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    const member = await person(`${label}-member`);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
    const connId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'zalo_oa', $3, 'Zalo Inv', $4)",
      [orgId, connId, `zalo-${randomUUID().slice(0, 8)}`, owner],
    );
    return { orgId, owner, member, connId };
  }

  async function seedDirectThread(orgId: string, connId: string, key: string): Promise<string> {
    const ev: ConversationEvent = {
      kind: 'direct',
      threadId: key,
      messageId: `m-${key}`,
      direction: 'in',
      contact: { id: `u-${key}`, name: `Khách ${key}` },
      text: 'Cho mình hỏi giá sản phẩm',
      at: new Date(Date.now() - 300_000).toISOString(),
    };
    await worker.execute('kernel.conversation.ingest', { connectionId: connId, events: [ev] }, { actor: SYSTEM, orgId });
    const found = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, key]);
    return (found[0] as { id: string }).id;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' }, dbIds);
    appUrl = urlFor('ludy_app', 'inv-app-pw');
    appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    db = createDb(appPool);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'inv-worker-pw'), max: 2 }, dbIds);
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('isolates outcomes across orgs and enforces direct-message RLS and cost visibility', async () => {
    const a = await seedOrg('A');
    const b = await seedOrg('B');
    const convA = await seedDirectThread(a.orgId, a.connId, 'org-a-direct');
    const asked = await rt.execute<{ draftId: string }>('kernel.conversation.draft_request', { conversationId: convA }, { actor: asUser(a.owner), orgId: a.orgId });
    await worker.execute('kernel.conversation.draft_record', { outcome: 'written', draftId: asked.draftId, body: 'Dạ giá 150.000đ ạ' }, { actor: SYSTEM, orgId: a.orgId });
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: convA, body: 'Dạ giá 150.000đ ạ', lastSeenSeq: 1, draftId: asked.draftId, activeMs: 10_000, elapsedMs: 20_000 },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await rows(
      "INSERT INTO ludy_kernel.org_usage (org_id, metric, amount, feature, module, input_tokens, output_tokens) VALUES ($1, 'ai_cost', 2.500000, 'conversation.draft', 'conversation', 500, 100)",
      [a.orgId],
    );

    // Org B sees zero data from Org A.
    const reportB = await rt.query<ConversationDraftOutcomes>('kernel.conversation.draft_outcomes', { days: 30 }, { actor: asUser(b.owner), orgId: b.orgId });
    expect(reportB.totals.totalReplies).toBe(0);
    expect(reportB.drafts.written).toBe(0);
    expect(reportB.aiCost.totalCost).toBe('0.000000');

    // Org A plain member (no direct-read permission) sees zero direct replies and zero cost details.
    const reportMemberA = await rt.query<ConversationDraftOutcomes>('kernel.conversation.draft_outcomes', { days: 30 }, { actor: asUser(a.member), orgId: a.orgId });
    expect(reportMemberA.totals.totalReplies).toBe(0);
    expect(reportMemberA.drafts.written).toBe(0);
    expect(reportMemberA.aiCost.costVisible).toBe(false);
    expect(reportMemberA.aiCost.totalCost).toBeNull();
  });

  it('enforces conversation_draft_guard, immutable message outcome columns, and rejects spoofed draft attribution', async () => {
    const o = await seedOrg('G');
    const conv1 = await seedDirectThread(o.orgId, o.connId, 'guard-1');
    const conv2 = await seedDirectThread(o.orgId, o.connId, 'guard-2');

    const d1 = await rt.execute<{ draftId: string }>('kernel.conversation.draft_request', { conversationId: conv1 }, { actor: asUser(o.owner), orgId: o.orgId });
    await worker.execute('kernel.conversation.draft_record', { outcome: 'written', draftId: d1.draftId, body: 'Dạ shop có hàng ạ' }, { actor: SYSTEM, orgId: o.orgId });

    // Member cannot forge discard_reason = 'system_none' on a live draft.
    await expect(
      asMemberSql(o.orgId, o.owner, (c) =>
        c.query("UPDATE ludy_kernel.conversation_draft SET state = 'discarded', discard_reason = 'system_none', body = NULL WHERE id = $1", [d1.draftId]),
      ),
    ).rejects.toMatchObject({ code: '42501', message: 'DRAFT_FORBIDDEN' });

    // Passing conv1's draftId when replying to conv2 must NEVER count conv2's reply as ai_draft.
    const sent2 = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: conv2, body: 'Tự viết trả lời cho conv2', lastSeenSeq: 1, draftId: d1.draftId, activeMs: 9_000, elapsedMs: 12_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const [msg2] = await rows<{ reply_assist_mode: string | null; reply_draft_id: string | null }>(
      'SELECT reply_assist_mode, reply_draft_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2',
      [o.orgId, sent2.messageId],
    );
    expect(msg2).toEqual({ reply_assist_mode: 'manual', reply_draft_id: null });

    // ludy_tenant cannot UPDATE insert-only reply outcome columns on conversation_message.
    await expect(
      asMemberSql(o.orgId, o.owner, (c) =>
        c.query("UPDATE ludy_kernel.conversation_message SET reply_assist_mode = 'ai_draft' WHERE id = $1", [sent2.messageId]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // Once decided, a draft's edit_band and timing cannot be altered.
    await rt.execute(
      'kernel.conversation.reply',
      { conversationId: conv1, body: 'Dạ shop có hàng ạ', lastSeenSeq: 1, draftId: d1.draftId, activeMs: 8_000, elapsedMs: 15_000 },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await expect(
      asMemberSql(o.orgId, o.owner, (c) =>
        c.query("UPDATE ludy_kernel.conversation_draft SET edit_band = 'major_edit', active_ms = 1000 WHERE id = $1", [d1.draftId]),
      ),
    ).rejects.toMatchObject({ code: '42501', message: 'DRAFT_IMMUTABLE' });
  });
});
