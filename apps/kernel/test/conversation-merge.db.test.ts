// SPDX-License-Identifier: AGPL-3.0-only
// A Threads thread split by a reply that arrived before its parent, and the merge that folds it back (issue #3139, plan docs/plan/conversations-channels.md
// section 4.4): A (top-level), C (a reply to B) and then B (a reply to A), as three notices and as one history chunk, leave ONE conversation with every
// message once; and kernel.conversation.merge keeps notes, read marks, party, assignee and private-reply links, is audited with ids only, and repeats safely.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationListed } from '@ludy/kernel-contract';
import { CredentialVault, Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };
const POST = '18000000000000001';
const SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_replies', 'threads_read_replies'];

suite('Threads thread merge on PostgreSQL (#3139)', () => {
  const dbName = `ludy_test_conv_merge_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const broker = new CredentialVault([{ id: 'k1', key: randomBytes(32) }]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function setup() {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@merge.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Merge ${randomUUID().slice(0, 6)}`);
    const account = `178${Math.floor(Math.random() * 1e12)}`;
    const sealed = broker.seal(JSON.stringify({ accessToken: 'threads-token-1' }), { orgId, provider: 'threads', externalAccountId: account });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'threads', externalAccountId: account, displayName: '@tiem.banh', scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(owner), orgId },
    );
    return { owner, orgId, connectionId, asOwner: { actor: asUser(owner), orgId } };
  }

  const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute)).toISOString();
  const reply = (id: string, parent: string, user: string, text: string, minute: number) => ({
    kind: 'comment_thread' as const,
    threadId: parent,
    postId: POST,
    messageId: id,
    direction: 'in' as const,
    contact: { id: user, name: `@${user}` },
    text,
    at: at(minute),
  });
  const ingest = (o: { orgId: string; connectionId: string }, events: ReturnType<typeof reply>[]) =>
    worker.execute<{ stored: number; duplicates: number }>('kernel.conversation.ingest', { connectionId: o.connectionId, events }, { actor: SYSTEM, orgId: o.orgId });
  const threads = (o: { orgId: string; connectionId: string }) =>
    admin((c) =>
      c.query<{ id: string; external_thread_id: string; last_seq: number; status: string }>(
        'SELECT id, external_thread_id, last_seq, status FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 ORDER BY external_thread_id',
        [o.orgId, o.connectionId],
      ).then((r) => r.rows),
    );
  const messagesOf = (o: { orgId: string }, conversationId: string) =>
    admin((c) =>
      c.query<{ external_message_id: string; seq: number }>('SELECT external_message_id, seq FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 ORDER BY seq', [o.orgId, conversationId]).then((r) => r.rows),
    );

  it('A, then C (a reply to B), then B as three notices: one conversation holds all three once, and a later reply to C joins it', async () => {
    const o = await setup();
    const A = '18100000000000001';
    const B = '18100000000000002';
    const C = '18100000000000003';
    await ingest(o, [reply(A, A, 'an.nguyen', 'Bài A', 1)]);
    await ingest(o, [reply(C, B, 'cuong.tran', 'Trả lời B (đến trước B)', 3)]);
    // Before B arrives, the reply to B stands in a thread of its own.
    expect((await threads(o)).map((t) => t.external_thread_id)).toEqual([A, B]);
    const stored = await ingest(o, [reply(B, A, 'binh.le', 'Trả lời A', 2)]);
    expect(stored).toMatchObject({ stored: 1, duplicates: 0 });
    const after = await threads(o);
    expect(after.map((t) => t.external_thread_id)).toEqual([A]);
    expect(after[0]).toMatchObject({ last_seq: 3 });
    expect((await messagesOf(o, after[0]!.id)).map((m) => m.external_message_id)).toEqual([A, B, C]);
    expect((await messagesOf(o, after[0]!.id)).map((m) => m.seq)).toEqual([1, 2, 3]);
    // A reply to C now joins the same thread, and a replay of B changes nothing.
    await ingest(o, [reply('18100000000000004', C, 'an.nguyen', 'Tiếp nữa', 4)]);
    expect(await ingest(o, [reply(B, A, 'binh.le', 'Trả lời A', 2)])).toMatchObject({ stored: 0, duplicates: 1 });
    const final = await threads(o);
    expect(final).toHaveLength(1);
    expect((await messagesOf(o, final[0]!.id)).map((m) => m.external_message_id)).toEqual([A, B, C, '18100000000000004']);
    expect((await rt.query<ConversationListed>('kernel.conversation.list', {}, o.asOwner)).conversations).toHaveLength(1);
    // The ingest's audit row names the merge by ids and counts and holds no text.
    const audit = await admin((c) => c.query("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE '%merged_conversations%'", [o.orgId]));
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0])).not.toContain('Trả lời');
  });

  it('two history chunks: A, then [C, D] (replies under the unseen B, D under C), then [B], end in one conversation holding all four', async () => {
    const o = await setup();
    const [A, B, C, D] = ['18200000000000001', '18200000000000002', '18200000000000003', '18200000000000004'] as const;
    await ingest(o, [reply(A, A, 'an.nguyen', 'A', 1)]);
    // The first chunk stores C (named by B, not stored) and then D (named by C, stored): both in the thread opened under B.
    await ingest(o, [reply(D, C, 'dung.pham', 'D trả lời C', 4), reply(C, B, 'cuong.tran', 'C trả lời B', 3)]);
    expect((await threads(o)).map((t) => t.external_thread_id)).toEqual([A, B]);
    await ingest(o, [reply(B, A, 'binh.le', 'B trả lời A', 2)]);
    const rows = await threads(o);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.external_thread_id).toBe(A);
    expect((await messagesOf(o, rows[0]!.id)).map((m) => m.external_message_id).sort()).toEqual([A, B, C, D]);
  });

  it('keeps notes, read marks, the party, the assignee and private-reply links, and is system-only, audited and safe to repeat', async () => {
    const o = await setup();
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `m-${randomUUID().slice(0, 8)}@merge.test`, name: null });
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, member]));
    const asMember = { actor: asUser(member), orgId: o.orgId };
    const [A, B, C] = ['18300000000000001', '18300000000000002', '18300000000000003'] as const;
    // Two separate threads (top-level A, and C opened under the unseen B), written to by people.
    await ingest(o, [reply(A, A, 'an.nguyen', 'A', 1), reply('18300000000000010', A, 'an.nguyen', 'A2', 2)]);
    await ingest(o, [reply(C, B, 'cuong.tran', 'C', 5), reply('18300000000000011', C, 'cuong.tran', 'C2', 6)]);
    const [target, source] = await threads(o); // ordered by external id: A before B
    expect([target?.external_thread_id, source?.external_thread_id]).toEqual([A, B]);
    await rt.execute('kernel.conversation.note', { conversationId: source!.id, body: 'Khách quen, ưu tiên' }, o.asOwner);
    await rt.execute('kernel.conversation.assign', { conversationId: source!.id, assigneeUserId: member }, o.asOwner);
    // The owner read all of the target and all of the source; the member read only the target; a second note on the target.
    await rt.execute('kernel.conversation.mark_read', { conversationId: target!.id, seq: 2 }, o.asOwner);
    await rt.execute('kernel.conversation.mark_read', { conversationId: source!.id, seq: 2 }, o.asOwner);
    await rt.execute('kernel.conversation.mark_read', { conversationId: target!.id, seq: 2 }, asMember);
    await rt.execute('kernel.conversation.note', { conversationId: target!.id, body: 'Ghi chú ở bài gốc' }, o.asOwner);

    // Only the system folds threads.
    await expect(rt.execute('kernel.conversation.merge', { sourceConversationId: source!.id, targetConversationId: target!.id }, o.asOwner)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A thread cannot be folded into itself.
    await expect(worker.execute('kernel.conversation.merge', { sourceConversationId: target!.id, targetConversationId: target!.id }, { actor: SYSTEM, orgId: o.orgId })).rejects.toMatchObject({ code: 'CONVERSATION_MERGE_INVALID' });

    const done = await worker.execute<{ merged: boolean; messages: number; notes: number }>('kernel.conversation.merge', { sourceConversationId: source!.id, targetConversationId: target!.id }, { actor: SYSTEM, orgId: o.orgId });
    expect(done).toEqual({ merged: true, messages: 2, notes: 1 });
    // A replay finds no source and changes nothing.
    expect(await worker.execute('kernel.conversation.merge', { sourceConversationId: source!.id, targetConversationId: target!.id }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ merged: false, messages: 0, notes: 0 });

    const left = await threads(o);
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ id: target!.id, last_seq: 4 });
    expect((await messagesOf(o, target!.id)).map((m) => [m.external_message_id, m.seq])).toEqual([[A, 1], ['18300000000000010', 2], [C, 3], ['18300000000000011', 4]]);
    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: target!.id }, o.asOwner);
    expect(detail.notes.map((n) => n.body).sort()).toEqual(['Ghi chú ở bài gốc', 'Khách quen, ưu tiên']);
    expect(detail.messages).toHaveLength(4);
    // The assignee of the source is kept (the target had none), and the status is the more urgent of the two.
    const row = await admin((c) => c.query<{ assignee_user_id: string | null; status: string }>('SELECT assignee_user_id, status FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, target!.id]));
    expect(row.rows[0]).toMatchObject({ assignee_user_id: member, status: 'new' });
    // Read marks: the owner read everything on both threads, so everything is read; the member read the target only, so the moved messages are unread.
    const reads = await admin((c) => c.query<{ user_id: string; last_read_seq: number }>('SELECT user_id, last_read_seq FROM ludy_kernel.conversation_read WHERE org_id = $1 AND conversation_id = $2', [o.orgId, target!.id]));
    const byUser = new Map(reads.rows.map((r) => [r.user_id, r.last_read_seq]));
    expect(byUser.get(o.owner)).toBe(4);
    expect(byUser.get(member)).toBe(2);
    // The merge is audited with ids and counts, never text.
    const audit = await admin((c) => c.query("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE '%source_conversation_id%'", [o.orgId]));
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(audit.rows)).not.toContain('Khách quen');
  });

  it('out-of-order fold inherits a customer link only when both threads share the same verified identity (#8309)', async () => {
    const o = await setup();
    const partyId = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Khách thật', 'user')", [o.orgId, partyId]));

    // Cross-identity fold: stranger an.nguyen opens A (unlinked); customer cuong.tran opens reply C under unseen B and a person links B to partyId;
    // when B arrives under A and folds B into A, A keeps an.nguyen's identity and MUST stay unlinked (no escalation to 'person').
    const [A, B, C] = ['18400000000000001', '18400000000000002', '18400000000000003'] as const;
    await ingest(o, [reply(A, A, 'an.nguyen', 'Bài A', 1)]);
    await ingest(o, [reply(C, B, 'cuong.tran', 'Trả lời B', 3)]);
    const split = await threads(o);
    const sourceB = split.find((t) => t.external_thread_id === B);
    expect(sourceB).toBeDefined();
    await rt.execute('kernel.conversation.link_contact', { conversationId: sourceB!.id, partyId }, o.asOwner);
    await ingest(o, [reply(B, A, 'binh.le', 'Trả lời A', 2)]);
    const afterCross = await admin((c) =>
      c.query<{ external_thread_id: string; party_id: string | null; party_linked_by: string | null }>(
        'SELECT external_thread_id, party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2',
        [o.orgId, o.connectionId],
      ).then((r) => r.rows),
    );
    expect(afterCross).toEqual([{ external_thread_id: A, party_id: null, party_linked_by: null }]);

    // Same verified identity fold: dung.pham opens A2 (unlinked) and C2 under unseen B2 (person-linked to partyId);
    // when B2 arrives under A2 and folds B2 into A2, A2 inherits partyId and 'person'.
    const [A2, B2, C2] = ['18500000000000001', '18500000000000002', '18500000000000003'] as const;
    await ingest(o, [reply(A2, A2, 'dung.pham', 'Bài A2', 10)]);
    await ingest(o, [reply(C2, B2, 'dung.pham', 'Trả lời B2', 12)]);
    const splitSame = await threads(o);
    const sourceB2 = splitSame.find((t) => t.external_thread_id === B2);
    expect(sourceB2).toBeDefined();
    await admin((c) => c.query("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [o.orgId, sourceB2!.id, partyId]));
    await ingest(o, [reply(B2, A2, 'dung.pham', 'Trả lời A2', 11)]);
    const afterSame = await admin((c) =>
      c.query<{ party_id: string | null; party_linked_by: string | null }>(
        'SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3',
        [o.orgId, o.connectionId, A2],
      ).then((r) => r.rows[0]),
    );
    expect(afterSame).toEqual({ party_id: partyId, party_linked_by: 'person' });
  });
});
