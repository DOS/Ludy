// SPDX-License-Identifier: AGPL-3.0-only
// The conversation core's worker side on PostgreSQL 17 (#2303): a notice the webhook parked is stored under the org of its
// connection and deleted at once (an unreadable one too, a poison one after five claims), a reply is sent once with the
// credential the API sealed, a worker killed after the platform's answer never sends it twice, a refused token expires the
// connection, and a hide is repeated safely. The sandbox platform stands in for a real one. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxPublisher, sandboxNoticeBody, type ConversationAdapter } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CONVERSATION_CALL_STALE_MS, type ConversationDetail, type ConversationEvent } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { failUnsendable, runConversationIntake, runConversationJob, sweepStaleHides, sweepStaleReplies } from '../src/conversations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('conversations, the worker side, on PostgreSQL (#2303)', () => {
  const dbName = `ludy_test_conversations_worker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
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
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  // Parks a body as the API's login does.
  async function park(body: Buffer, provider = 'sandbox'): Promise<void> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('SELECT ludy_kernel.conversation_inbound_enqueue($1, $2)', [provider, body]);
    } finally {
      await client.end();
    }
  }
  const waiting = async () => (await rows('SELECT 1 FROM ludy_kernel.conversation_inbound_pending')).length;
  const intake = () => runConversationIntake({ workerDb, runtime: worker, log: () => {} });

  type Org = { orgId: string; owner: string; lan: string; connectionId: string; accountId: string };
  async function org(sharedAccount?: string): Promise<Org> {
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@cw.test`, name: null })) as string;
    const lan = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `lan-${randomUUID().slice(0, 8)}@cw.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, lan]));
    // The owner connects a sandbox channel through the command, the secret sealed as the API seals it.
    const accountId = sharedAccount ?? `sandbox-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify({ accessToken: `sbx_${randomBytes(24).toString('base64url')}` }), { orgId, provider: 'sandbox', externalAccountId: accountId });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'sandbox', externalAccountId: accountId, displayName: 'Kênh thử', scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(owner), orgId },
    );
    return { orgId, owner, lan, connectionId, accountId };
  }

  const event = (threadId: string, text: string, extra: Partial<ConversationEvent> = {}): ConversationEvent => ({
    kind: 'comment_thread',
    threadId,
    postId: 'post-1',
    messageId: `m-${randomUUID().slice(0, 8)}`,
    direction: 'in',
    contact: { id: 'u-5', name: 'Khách' },
    text,
    at: new Date().toISOString(),
    ...extra,
  });
  const detail = (o: Org, id: string) => rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: id }, { actor: asUser(o.owner), orgId: o.orgId });
  const threadOf = async (o: Org, threadId: string) => (await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, threadId]))[0]?.id as string;
  const jobDeps = (adapter: ConversationAdapter) => ({ runtime: worker, broker: vault, adapter: (provider: string) => (provider === 'sandbox' ? adapter : undefined) });

  // A thread with one comment and a queued reply.
  async function queuedReply(o: Org, text = 'Dạ có ạ'): Promise<{ id: string; messageId: string }> {
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-1', 'Còn hàng không?')] }));
    await intake();
    const id = await threadOf(o, 'c-1');
    const { messageId } = await rt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: id, body: text, lastSeenSeq: 1 }, { actor: asUser(o.lan), orgId: o.orgId });
    return { id, messageId };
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
    appUrl = app.toString();
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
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

  it('fails a queued reply visibly when this worker has no channel to send it through, so a person can send it again', async () => {
    const o = await org();
    const { id, messageId } = await queuedReply(o);
    await failUnsendable(worker, { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' });
    const [row] = await rows<{ send_state: string; send_error_code: string | null }>('SELECT send_state, send_error_code FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [o.orgId, messageId]);
    expect(row).toEqual({ send_state: 'failed', send_error_code: 'CHANNEL_NOT_CONFIGURED' });
    // A person may send it again (a new attempt), which a message left queued could never be.
    await expect(rt.execute('kernel.conversation.reply_settle', { messageId, action: 'retry' }, { actor: asUser(o.lan), orgId: o.orgId })).resolves.toMatchObject({ state: 'queued' });
    expect((await detail(o, id)).conversation.id).toBe(id);
  });

  it('stores a parked notice under the org of its connection and deletes it at once', async () => {
    const o = await org();
    const other = await org();
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-1', 'Xin chào'), event('c-2', 'Giá?', { contact: { id: 'u-6', name: 'Khác' } })] }));
    expect(await waiting()).toBe(1);
    expect(await intake()).toEqual({ stored: 2, dropped: 0 });
    expect(await waiting()).toBe(0);
    expect(await rows('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1', [o.orgId])).toHaveLength(2);
    // The notice named no org and no other org's connection: nothing of it landed there.
    expect(await rows('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1', [other.orgId])).toHaveLength(0);
    // An account no connection holds: parked, claimed, found nowhere, deleted.
    await park(sandboxNoticeBody({ accountId: 'sandbox-nobody', events: [event('c-9', 'Ai đó')] }));
    expect(await intake()).toEqual({ stored: 0, dropped: 0 });
    expect(await waiting()).toBe(0);
    // Not a notice at all: dropped with nothing kept, and the rest of the queue goes on.
    await park(Buffer.from('not json'));
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-3', 'Sau đó')] }));
    expect(await intake()).toEqual({ stored: 1, dropped: 1 });
    expect(await waiting()).toBe(0);
    // A provider with no parser here: dropped too. An event the command refuses (a thread of no length) is the notice's own fault.
    await park(Buffer.from('{}'), 'facebook_page');
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('', 'x')] }));
    expect(await intake()).toEqual({ stored: 0, dropped: 1 });
    expect(await waiting()).toBe(0);
  });

  it('takes a sandbox notice to the connection it names and no other, even when two orgs chose the same sandbox key', async () => {
    const key = `sandbox-shared-${randomUUID().slice(0, 8)}`;
    const a = await org(key);
    const b = await org(key);
    await park(sandboxNoticeBody({ accountId: key, connectionId: a.connectionId, events: [event('c-1', 'Chỉ cho tổ chức A')] }));
    expect(await intake()).toEqual({ stored: 1, dropped: 0 });
    expect(await rows('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1', [a.orgId])).toHaveLength(1);
    expect(await rows('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1', [b.orgId])).toHaveLength(0);
    // A platform's notice names no connection: both orgs that connected the same page get it.
    await park(sandboxNoticeBody({ accountId: key, events: [event('c-2', 'Cho cả hai')] }));
    expect(await intake()).toEqual({ stored: 2, dropped: 0 });
  });

  it('drops a notice that waited seven days, and counts it', async () => {
    const o = await org();
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-1', 'Quá cũ')] }));
    await rows("UPDATE ludy_kernel.conversation_inbound_pending SET received_at = now() - interval '8 days'");
    const lines: string[] = [];
    expect(await runConversationIntake({ workerDb, runtime: worker, log: (m) => lines.push(m) })).toEqual({ stored: 0, dropped: 1 });
    expect(await rows('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1', [o.orgId])).toHaveLength(0);
    expect(await waiting()).toBe(0);
    // The log names its id, provider and why, never its text.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^dropped notice \d+ \(sandbox, expired\)/);
    expect(lines[0]).not.toContain('Quá cũ');
  });

  it('sends a reply once with the sealed credential, and a second job does nothing', async () => {
    const o = await org();
    const platform = new SandboxPublisher().conversations;
    const { id, messageId } = await queuedReply(o);
    const job = { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' as const };
    expect(await runConversationJob(jobDeps(platform), job)).toBe('accepted');
    expect(platform.replies).toHaveLength(1);
    expect(platform.replies[0]).toMatchObject({ text: 'Dạ có ạ', externalAccountId: o.accountId });
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'sent' });
    // The queue delivers the job again (or the relay sent a second one): the message is settled, so no second call.
    expect(await runConversationJob(jobDeps(platform), job)).toBe('settled');
    expect(platform.replies).toHaveLength(1);
  });

  it('never sends twice after a worker died: an adapter that throws after the platform took the reply leaves it unclear for a person', async () => {
    const o = await org();
    const platform = new SandboxPublisher().conversations;
    const { id, messageId } = await queuedReply(o);
    // The call goes out and the answer is lost (the process is killed, the connection drops).
    const dying: ConversationAdapter = {
      provider: 'sandbox',
      reply: async (input) => {
        await platform.reply(input);
        throw new Error('connection reset');
      },
    };
    const job = { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' as const };
    expect(await runConversationJob(jobDeps(dying), job)).toBe('unknown');
    expect(platform.replies).toHaveLength(1);
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'unknown', sendErrorCode: 'ADAPTER_ERROR' });
    // The job comes round again: nothing is sent.
    expect(await runConversationJob(jobDeps(platform), job)).toBe('settled');
    expect(platform.replies).toHaveLength(1);
    // A person sees it on the platform and sends it again as a new attempt: a second call under a new key.
    await rt.execute('kernel.conversation.reply_settle', { messageId, action: 'retry' }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), job)).toBe('accepted');
    expect(platform.replies.map((r) => r.callKey)).toEqual([`conversation.reply:${messageId}:1`, `conversation.reply:${messageId}:2`]);
  });

  it('expires the connection when the platform refuses its token, and fails the reply when the owner is gone', async () => {
    const o = await org();
    const { id, messageId } = await queuedReply(o);
    const refusing: ConversationAdapter = { provider: 'sandbox', reply: async () => ({ kind: 'rejected', error: 'token_expired', code: 'SANDBOX_TOKEN' }) };
    const job = { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' as const };
    expect(await runConversationJob(jobDeps(refusing), job)).toBe('rejected');
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'failed', sendErrorCode: 'SANDBOX_TOKEN' });
    expect(await rows('SELECT status FROM ludy_kernel.channel_connection WHERE id = $1', [o.connectionId])).toEqual([{ status: 'expired' }]);
    // A reply on an expired connection is refused up front.
    await expect(rt.execute('kernel.conversation.reply', { conversationId: id, body: 'nữa', lastSeenSeq: 2 }, { actor: asUser(o.lan), orgId: o.orgId })).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    // The member who connected it leaves the org: the credential is refused, nothing is sent, the connection is expired.
    const p = await org();
    const second = await queuedReply(p, 'Chào');
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.tenant_member SET role = 'owner' WHERE org_id = $1 AND user_id = $2", [p.orgId, p.lan]);
      await c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [p.orgId, p.owner]);
    });
    const platform = new SandboxPublisher().conversations;
    expect(await runConversationJob(jobDeps(platform), { orgId: p.orgId, messageId: second.messageId, connectionId: p.connectionId, action: 'reply' })).toBe('refused');
    expect(platform.replies).toHaveLength(0);
    expect((await detail({ ...p, owner: p.lan }, second.id)).messages[1]).toMatchObject({ sendState: 'failed', sendErrorCode: 'CHANNEL_OWNER_LEFT' });
  });

  it('settles a send nobody finished: a worker that died after begin leaves it unclear within the minute, and a late answer still counts', async () => {
    const o = await org();
    const { id, messageId } = await queuedReply(o);
    const begun = await worker.execute<{ callKey: string }>('kernel.conversation.reply_begin', { messageId }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    // Not stale yet: the sweep leaves it.
    expect(await sweepStaleReplies({ workerDb, runtime: worker, now: () => Date.now() + 120_000 })).toBe(0);
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query("UPDATE ludy_kernel.external_call SET started_at = now() - interval '11 minutes' WHERE org_id = $1 AND step = 'reply'", [o.orgId]);
      await c.query('COMMIT');
    });
    expect(await sweepStaleReplies({ workerDb, runtime: worker, now: () => Date.now() + 240_000 })).toBeGreaterThanOrEqual(1);
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'unknown', sendErrorCode: 'WORKER_LOST' });
    // The slow worker's answer arrives after all: the platform took it, so a person is not asked to send it again.
    await worker.execute('kernel.conversation.reply_record', { messageId, callKey: begun.callKey, result: { kind: 'accepted', externalId: 'late-1' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'sent', sendErrorCode: null });
  });

  it('fails the reply, not leaves it sending, when the credential cannot be opened after the call was begun', async () => {
    const o = await org();
    const { id, messageId } = await queuedReply(o);
    const broken = { ...jobDeps(new SandboxPublisher().conversations), broker: { open: () => { throw new Error('vault down'); } } as never };
    expect(await runConversationJob(broken, { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' })).toBe('credential_error');
    expect((await detail(o, id)).messages[1]).toMatchObject({ sendState: 'failed', sendErrorCode: 'CREDENTIAL_ERROR' });
  });

  it('fails the hide, not leaves it pending with no code, when the credential cannot be opened', async () => {
    const o = await org();
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-1', 'Spam', { messageId: 'm-spam' })] }));
    await intake();
    const id = await threadOf(o, 'c-1');
    const messageId = (await detail(o, id)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const broken = { ...jobDeps(new SandboxPublisher().conversations), broker: { open: () => { throw new Error('vault down'); } } as never };
    expect(await runConversationJob(broken, { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'hide' })).toBe('credential_error');
    expect((await detail(o, id)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'CREDENTIAL_ERROR' });
  });

  it('hides a comment on the platform, and repeats an unclear hide', async () => {
    const o = await org();
    const platform = new SandboxPublisher().conversations;
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-1', 'Spam', { messageId: 'm-spam' })] }));
    await intake();
    const id = await threadOf(o, 'c-1');
    const messageId = (await detail(o, id)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const job = { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'hide' as const };
    // The first answer is lost: the job fails and is repeated; hiding twice is one hide.
    const flaky: ConversationAdapter = { provider: 'sandbox', reply: platform.reply.bind(platform), hide: async () => ({ kind: 'unknown', code: 'TIMEOUT' }) };
    await expect(runConversationJob(jobDeps(flaky), job)).rejects.toThrow();
    expect((await detail(o, id)).messages[0]).toMatchObject({ hidden: false, hideRequest: 'hide' });
    expect(await runConversationJob(jobDeps(platform), job)).toBe('done');
    expect(platform.hidden.has('m-spam')).toBe(true);
    expect((await detail(o, id)).messages[0]).toMatchObject({ hidden: true, hideRequest: null });
    expect(await rows("SELECT calls, state FROM ludy_kernel.external_call WHERE org_id = $1 AND step = 'hide'", [o.orgId])).toEqual([{ calls: 2, state: 'succeeded' }]);
  });

  it('keeps provider external ids with colons untruncated in external_call.external_ref for non-Telegram providers (#3150 item 8)', async () => {
    const o = await org();
    for (const [provider, scopes, fullId] of [
      ['sandbox', [], 'at://did:plc:ewvi7nxzyoun6zhxrhs64oiz/app.bsky.feed.post/3k2yabc'],
      ['threads', ['threads_read_replies'], 'urn:li:comment:(urn:li:activity:7123456789012345678,7123456999)'],
    ] as const) {
      const accountId = `${provider}-${randomUUID().slice(0, 8)}`;
      const sealed = vault.seal(JSON.stringify({ accessToken: 'tok' }), { orgId: o.orgId, provider, externalAccountId: accountId });
      const { connectionId } = await rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        { provider, externalAccountId: accountId, displayName: 'Kênh', scopes: [...scopes], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
      const threadId = `t-${randomUUID().slice(0, 8)}`;
      await worker.execute(
        'kernel.conversation.ingest',
        { connectionId, events: [event(threadId, 'Xin hỏi', { messageId: `in-${randomUUID().slice(0, 8)}` })] },
        { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
      );
      const convId = await threadOf(o, threadId);
      const { messageId } = await rt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convId, body: 'Cảm ơn bạn', lastSeenSeq: 1 }, { actor: asUser(o.lan), orgId: o.orgId });
      const begun = await worker.execute<{ callKey: string }>('kernel.conversation.reply_begin', { messageId }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
      await worker.execute('kernel.conversation.reply_record', { messageId, callKey: begun.callKey, result: { kind: 'accepted', externalId: fullId } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
      expect(await rows('SELECT external_ref FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, begun.callKey])).toEqual([{ external_ref: fullId }]);
    }
  });

  it('clamps p_limit to 1..1000 in conversation_inbound_claim (#2331 item 1)', async () => {
    await rows('DELETE FROM ludy_kernel.conversation_inbound_pending');
    await rows("INSERT INTO ludy_kernel.conversation_inbound_pending (provider, body) SELECT 'sandbox', 'x'::bytea FROM generate_series(1, 5)");
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    const workerClient = new pg.Client({ connectionString: w.toString() });
    await workerClient.connect();
    try {
      // NULL, negative, and 0 clamp to 1 row instead of returning unbounded rows or raising.
      expect((await workerClient.query('SELECT seq FROM ludy_kernel.conversation_inbound_claim(NULL::int, 120)')).rows).toHaveLength(1);
      expect((await workerClient.query('SELECT seq FROM ludy_kernel.conversation_inbound_claim(-5::int, 120)')).rows).toHaveLength(1);
      expect((await workerClient.query('SELECT seq FROM ludy_kernel.conversation_inbound_claim(0::int, 120)')).rows).toHaveLength(1);
      // Above 1000 clamps to 1000 rows.
      await rows("INSERT INTO ludy_kernel.conversation_inbound_pending (provider, body) SELECT 'sandbox', 'x'::bytea FROM generate_series(1, 1005)");
      expect((await workerClient.query('SELECT seq FROM ludy_kernel.conversation_inbound_claim(5000::int, 120)')).rows).toHaveLength(1000);
    } finally {
      await workerClient.end();
      await rows('DELETE FROM ludy_kernel.conversation_inbound_pending');
    }
  });

  it('refuses mark_sent when external_call is failed, while clearing ambiguous external_call on unknown mark_sent (#2331 item 5)', async () => {
    const o = await org();
    const { messageId } = await queuedReply(o);
    const refusing: ConversationAdapter = {
      provider: 'sandbox',
      reply: async () => ({ kind: 'rejected', error: 'bad_request', code: 'PLATFORM_REFUSED' }),
    };
    expect(await runConversationJob(jobDeps(refusing), { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' })).toBe('rejected');
    expect(await rows('SELECT state, error_kind, error_code, finished_at IS NOT NULL AS finished FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.reply:${messageId}:1`])).toEqual([
      { state: 'failed', error_kind: 'bad_request', error_code: 'PLATFORM_REFUSED', finished: true },
    ]);
    await expect(rt.execute('kernel.conversation.reply_settle', { messageId, action: 'mark_sent' }, { actor: asUser(o.lan), orgId: o.orgId })).rejects.toMatchObject({
      code: 'MESSAGE_NOT_SETTLEABLE',
      status: 409,
    });
    expect(await rows('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.reply:${messageId}:1`])).toEqual([
      { state: 'failed' },
    ]);

    // An unknown outcome (external_call = ambiguous) transitions cleanly to succeeded on mark_sent.
    await rt.execute('kernel.conversation.reply_settle', { messageId, action: 'retry' }, { actor: asUser(o.lan), orgId: o.orgId });
    const losing: ConversationAdapter = {
      provider: 'sandbox',
      reply: async () => ({ kind: 'unknown', code: 'TIMEOUT' }),
    };
    expect(await runConversationJob(jobDeps(losing), { orgId: o.orgId, messageId, connectionId: o.connectionId, action: 'reply' })).toBe('unknown');
    await expect(rt.execute('kernel.conversation.reply_settle', { messageId, action: 'mark_sent' }, { actor: asUser(o.lan), orgId: o.orgId })).resolves.toMatchObject({ state: 'sent' });
    expect(await rows('SELECT state, error_kind, error_code, finished_at IS NOT NULL AS finished FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.reply:${messageId}:2`])).toEqual([
      { state: 'succeeded', error_kind: null, error_code: null, finished: true },
    ]);
  });

  it('sweeps stale hide requests whose retries ran out or worker died after hide_begin (#2331 item 6)', async () => {
    const o = await org();
    const platform = new SandboxPublisher().conversations;
    await park(
      sandboxNoticeBody({
        accountId: o.accountId,
        events: [event('c-stale-hide-1', 'Spam 1', { messageId: 'm-stale-1' }), event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2' })],
      }),
    );
    await intake();
    const t1 = await threadOf(o, 'c-stale-hide-1');
    const t2 = await threadOf(o, 'c-stale-hide-2');
    const m1 = (await detail(o, t1)).messages[0]?.id as string;
    const m2 = (await detail(o, t2)).messages[0]?.id as string;

    // m1: unknown outcome (e.g. retries exhausted).
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const flaky: ConversationAdapter = { provider: 'sandbox', reply: platform.reply.bind(platform), hide: async () => ({ kind: 'unknown', code: 'TIMEOUT' }) };
    await expect(runConversationJob(jobDeps(flaky), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide' })).rejects.toThrow();

    // m2: worker died after hide_begin (external_call remains started).
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });

    // Not stale yet: sweep leaves both alone.
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(0);
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hideRequest: 'hide', hideErrorCode: 'TIMEOUT' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hideRequest: 'hide', hideErrorCode: null });

    // Age both external_call rows past 10 minutes.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query("UPDATE ludy_kernel.external_call SET updated_at = now() - interval '11 minutes' WHERE org_id = $1 AND step = 'hide'", [o.orgId]);
      await c.query('COMMIT');
    });

    // While a live pg-boss job (retry/created/active) still exists for m1, sweepStaleHides keeps m1 pending.
    const liveJobId = randomUUID();
    await rows(
      `INSERT INTO ludy_jobs.job (id, name, state, singleton_key, data) VALUES ($1, 'kernel-conversation-reply', 'retry', $2, $3::jsonb)`,
      [
        liveJobId,
        `${o.orgId}:kernel-conversation-reply:hide:${m1}:${randomUUID()}`,
        JSON.stringify({ orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 1 }),
      ],
    );
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hideRequest: 'hide', hideErrorCode: 'TIMEOUT' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'WORKER_LOST' });

    // Once the live job is gone (retries exhausted / removed), m1 is swept with its original TIMEOUT error code preserved.
    await rows('DELETE FROM ludy_jobs.job WHERE id = $1', [liveJobId]);
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'TIMEOUT', hideUncertain: true });
    expect((await detail(o, t1)).messages[0]?.hideRejected).toBeUndefined();
    expect(await rows('SELECT hidden_by FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id', [o.orgId, [m1, m2]])).toEqual([
      { hidden_by: null },
      { hidden_by: null },
    ]);
    expect(await rows("SELECT state, finished_at IS NOT NULL AS finished FROM ludy_kernel.external_call WHERE org_id = $1 AND step = 'hide' ORDER BY key", [o.orgId])).toEqual([
      { state: 'failed', finished: true },
      { state: 'failed', finished: true },
    ]);

    // If a subsequent unhide attempt is rejected deterministically, hideUncertain stays true so the person can still retry unhide later.
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const rejectedHide: ConversationAdapter = {
      provider: 'sandbox',
      reply: platform.reply.bind(platform),
      hide: async () => ({ kind: 'rejected', error: 'rate_limited', code: 'RATE_LIMITED' }),
    };
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 })).toBe('rejected');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'RATE_LIMITED', hideUncertain: true, hideRejected: true });

    // A person can still reverse the uncertain hide (unhide even when hidden_at stayed null), and an older hideAttempt job does nothing.
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hideRequest: 'unhide', hideErrorCode: null });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 1 })).toBe('none');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hideRequest: 'unhide' });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 3 })).toBe('done');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: null, hideUncertain: true });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 60_000).toISOString(),
      events: [event('c-stale-hide', 'Spam', { messageId: 'm-stale-1', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t1)).messages[0]?.hideUncertain).toBeUndefined();

    // A person can also request hide again and succeed once swept.
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide' })).toBe('done');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: true, hideRequest: null, hideErrorCode: null });
    expect((await detail(o, t1)).messages[0]?.hideUncertain).toBeUndefined();

    // If an automatic retry on the same hideAttempt receives a deterministic rejection AFTER an earlier unknown outcome,
    // hideUncertain stays true so the user is still warned and given the reverse action.
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const unknownHide: ConversationAdapter = {
      provider: 'sandbox',
      reply: platform.reply.bind(platform),
      hide: async () => ({ kind: 'unknown', code: 'TIMEOUT' }),
    };
    await expect(runConversationJob(jobDeps(unknownHide), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 5 })).rejects.toThrow('hide outcome unknown');
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 5 })).toBe('rejected');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: true, hideRequest: null, hideErrorCode: 'RATE_LIMITED', hideUncertain: true, hideRejected: true });

    // If a worker dies after hide_begin (leaving external_call in started) and an automatic retry is later rejected,
    // hideUncertain remains true while that earlier call is still recent (< CONVERSATION_CALL_STALE_MS), and clears
    // once a hide/unhide succeeds after the dead call ages past CONVERSATION_CALL_STALE_MS.
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m1, hideAttempt: 6 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 6 })).toBe('rejected');
    expect((await detail(o, t1)).messages[0]).toMatchObject({ hidden: true, hideRequest: null, hideErrorCode: 'RATE_LIMITED', hideUncertain: true, hideRejected: true });
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 7 })).toBe('done');
    expect((await detail(o, t1)).messages[0]?.hideUncertain).toBe(true);
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        `conversation.hide:${m1}:6`,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    await rt.execute('kernel.conversation.hide', { messageId: m1, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m1, connectionId: o.connectionId, action: 'hide', hideAttempt: 8 })).toBe('done');
    expect((await detail(o, t1)).messages[0]?.hideUncertain).toBeUndefined();

    // A dead-lettered hide whose retries failed before hide_begin (no external_call row) is settled only when singleton_key org matches.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const mismatchedJobId = randomUUID();
    await rows(
      `INSERT INTO ludy_jobs.job (id, name, state, singleton_key, data, completed_on) VALUES ($1, 'kernel-conversation-reply', 'failed', $2, $3::jsonb, now() - interval '2 minutes')`,
      [
        mismatchedJobId,
        `${randomUUID()}:kernel-conversation-reply:hide:${m2}:${randomUUID()}`,
        JSON.stringify({ orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 }),
      ],
    );
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(0);
    await rows('DELETE FROM ludy_jobs.job WHERE id = $1', [mismatchedJobId]);

    const failedJobId = randomUUID();
    await rows(
      `INSERT INTO ludy_jobs.job (id, name, state, singleton_key, data, completed_on) VALUES ($1, 'kernel-conversation-reply', 'failed', $2, $3::jsonb, now() - interval '2 minutes')`,
      [
        failedJobId,
        `${o.orgId}:kernel-conversation-reply:hide:${m2}:${randomUUID()}`,
        JSON.stringify({ orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 }),
      ],
    );
    // An older attempt's hideAttempt mismatch on force: true does not touch the current attempt.
    await expect(worker.execute('kernel.conversation.hide_stale', { messageId: m2, force: true, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).resolves.toEqual({ settled: false });
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'HIDE_FAILED' });
    await rows('DELETE FROM ludy_jobs.job WHERE id = $1', [failedJobId]);

    // A request whose job vanished before hide_begin (no external_call, no outbox_pending, aged > 10m) is held while its
    // outbox event is still pending, then swept once the outbox row is gone without creating a job.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.conversation_message SET hide_requested_at = now() - interval '11 minutes' WHERE org_id = $1 AND id = $2", [o.orgId, m2]);
    });
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(0);
    await admin(async (c) => {
      await c.query(
        `DELETE FROM ludy_kernel.outbox_pending op
          USING ludy_kernel.outbox_event oe
         WHERE oe.org_id = op.org_id
           AND oe.id = op.event_id
           AND oe.org_id = $1
           AND oe.type = 'kernel.conversation.hide_queued'
           AND oe.payload->>'messageId' = $2`,
        [o.orgId, m2],
      );
    });
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'HIDE_FAILED' });

    // Authoritative history sync with observedAt strictly after a settled uncertain hide clears hideUncertain even
    // when the observed platform state matches stored hidden_at, whereas webhook notices without observedAt do not.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: 4 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:4`, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_stale', { messageId: m2, force: true, hideAttempt: 4 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideUncertain: true });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    // An older observedAt (before hide_uncertain_at) must not clear hideUncertain.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() - 60_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    // A fresh history sync (observedAt strictly after hide_uncertain_at) clears hideUncertain even when hidden matches.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 60_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // A stale history sync started before hide_record('done') must not revert a just-confirmed hide.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: 5 })).toBe('done');
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(true);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() - 60_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(true);

    // Rolling upgrade: a legacy hide job (no hideAttempt) with an older eventId is rejected when hide_event_id belongs to
    // the current hide_attempt, yet allowed when hide_event_id still holds an older attempt's event id.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const currentEventRow = await rows<{ hide_event_id: string }>('SELECT hide_event_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [o.orgId, m2]);
    const currentEventId = currentEventRow[0]?.hide_event_id as string;
    const staleEventId = randomUUID();
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideEventId: staleEventId })).toBe('none');
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(true);
    // Stale hide_event_id left over from attempt 5 while attempt 6 was queued by an older API: both sweepStaleHides
    // and runConversationJob must check hide_attempt ownership cleanly.
    const priorEventRows = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.hide_queued' AND payload->>'messageId' = $2 AND (payload->>'hideAttempt')::int = 5 LIMIT 1`,
      [o.orgId, m2],
    );
    await admin(async (c) => {
      await c.query(
        "UPDATE ludy_kernel.conversation_message SET hide_event_id = $3, hide_requested_at = now() - interval '11 minutes' WHERE org_id = $1 AND id = $2",
        [o.orgId, m2, priorEventRows[0]?.id],
      );
    });
    // Because hide_event_id belongs to attempt 5 (not attempt 6), sweepStaleHides skips it as recent via legacy audit.
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(0);
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideEventId: currentEventId })).toBe('done');
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(false);

    // Same-receivedAt hide then unhide in one notice batch preserves batch order (ends visible), and a newer
    // same-state history sync advances hide_observed_at so an older slow sync cannot revert state.
    const sameNoticeReceivedAt = new Date(Date.now() + 120_000).toISOString();
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: sameNoticeReceivedAt,
      events: [
        event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true }),
        event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true }),
      ],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(false);

    const newerSyncAt = new Date(Date.now() + 180_000).toISOString();
    const olderSyncAt = new Date(Date.now() + 150_000).toISOString();
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: newerSyncAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: olderSyncAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(false);

    // Sub-millisecond receivedAt ordering across separate ingest calls preserves microsecond precision, and a
    // webhook notice confirming visible state advances hide_observed_at so an older history sync cannot revert it.
    const baseMs = Date.now() + 240_000;
    const basePrefix = new Date(baseMs).toISOString().slice(0, 23);
    const hideMicrosAt = `${basePrefix}100Z`;
    const unhideMicrosAt = `${basePrefix}200Z`;
    const staleBeforeWebhookAt = new Date(baseMs - 10_000).toISOString();
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: hideMicrosAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(true);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: unhideMicrosAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(false);
    // Confirming visible again with a newer microsecond webhook notice advances hide_observed_at without changing hidden_at.
    const confirmMicrosAt = `${basePrefix}300Z`;
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: confirmMicrosAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: staleBeforeWebhookAt,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(false);

    // Superseding a pending hide whose external_call ended ambiguously carries hideUncertain forward so a
    // deterministic rejection on the replacement attempt keeps hideUncertain true.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const prevAttempt = (await rows<{ hide_attempt: number }>('SELECT hide_attempt FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [o.orgId, m2]))[0]?.hide_attempt as number;
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: prevAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${prevAttempt}`, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: prevAttempt + 1 })).toBe('rejected');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'RATE_LIMITED', hideUncertain: true, hideRejected: true });

    // A platform visible notice arriving while a hide request is pending preserves hidden_by so hide_record('done')
    // still credits the requester. Also, if an earlier attempt is still 'started' when a newer opposite attempt
    // completes 'done', hideUncertain remains true across both completions until a later history sync confirms state.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: `${basePrefix}400Z`,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const hideAttemptPending = (await rows<{ hide_attempt: number }>('SELECT hide_attempt FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [o.orgId, m2]))[0]?.hide_attempt as number;
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: `${basePrefix}500Z`,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await rows<{ hidden_by: string | null }>('SELECT hidden_by FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [o.orgId, m2]))[0]?.hidden_by).toBe(o.lan);
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: hideAttemptPending }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    // User reverses to unhide while attempt hideAttemptPending is still 'started'; unhide completes first, then stale hide finishes.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: hideAttemptPending + 1 })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    // While the earlier attempt is still actively 'started', a newer history sync must keep hideUncertain = true.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 280_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${hideAttemptPending}`, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    expect(await rows<{ state: string }>('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.hide:${m2}:${hideAttemptPending}`])).toEqual([{ state: 'succeeded' }]);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 300_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // If an earlier worker died after hide_begin leaving external_call in 'started' past CONVERSATION_CALL_STALE_MS
    // before the user superseded it, the next successful completion expires that dead 'started' call and clears hideUncertain;
    // and if that slow call later reports 'done' after being marked WORKER_LOST, hideUncertain is raised again.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const deadAttempt = hideAttemptPending + 2;
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: deadAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        `conversation.hide:${m2}:${deadAttempt}`,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: deadAttempt + 1 })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await rows<{ state: string; error_code: string | null }>('SELECT state, error_code FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.hide:${m2}:${deadAttempt}`])).toEqual([{ state: 'failed', error_code: 'WORKER_LOST' }]);
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${deadAttempt}`, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    expect(await rows<{ state: string; error_code: string | null }>('SELECT state, error_code FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, `conversation.hide:${m2}:${deadAttempt}`])).toEqual([{ state: 'failed', error_code: 'WORKER_LOST' }]);

    // Clear uncertainty via fresh history sync, then test reversed-order overlap completion AND TIMEOUT->WORKER_LOST:
    // if attempt A starts, attempt B starts concurrently (overlap), A finishes hide_record('done') FIRST and then B
    // finishes 'done' SECOND, hideUncertain must remain true after B finishes until a later history sync confirms.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 360_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const overlapA = deadAttempt + 2;
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: overlapA }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const overlapB = overlapA + 1;
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: overlapB }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    // Attempt A finishes first (stale branch), then attempt B finishes second: hideUncertain stays true!
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${overlapA}`, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${overlapB}`, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'visible' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 420_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // If a call had an earlier TIMEOUT ('ambiguous'), resumed to 'started' via hide_begin, then timed out in hide_stale
    // (preserving error_code = 'TIMEOUT' while marking external_ref = 'worker_lost'), a late 'done' still raises hideUncertain.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const retryTimeoutAttempt = overlapB + 1;
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: retryTimeoutAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${retryTimeoutAttempt}`, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: retryTimeoutAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_stale', { messageId: m2, force: true, hideAttempt: retryTimeoutAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 480_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: `conversation.hide:${m2}:${retryTimeoutAttempt}`, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });

    // Duplicate concurrent invocations of the same hideAttempt receive distinct external_call keys; a late finish
    // on the first invocation still raises hideUncertain across a subsequent unhide, and a fresh attempt started
    // after all active calls have finished clears hideUncertain on 'done' without needing a history sync.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const dupAttempt = retryTimeoutAttempt + 1;
    const w1 = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: dupAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    const w2 = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: dupAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(w1.callKey).toBe(`conversation.hide:${m2}:${dupAttempt}`);
    expect(w2.callKey).toBe(`conversation.hide:${m2}:${dupAttempt}:2`);
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: w2.callKey, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'hidden' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: true, hideRequest: null, hideUncertain: true });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: dupAttempt + 1 })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: w1.callKey, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect(await rows<{ state: string }>('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, w1.callKey])).toEqual([{ state: 'succeeded' }]);
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    // Now all prior calls have finished: a clean new attempt clears hideUncertain on 'done' without history sync.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: dupAttempt + 2 })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // hide_settled_at separates history-sync staleness from hide_observed_at, and hide_settled_call_started_at
    // lets webhook notices inside [callStart, settledAt] update hidden state while flagging hideUncertain, whereas a
    // pre-settle history sync is ignored.
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.conversation_message SET hide_observed_at = now() - interval '30 seconds' WHERE org_id = $1 AND id = $2", [o.orgId, m2]);
    });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const settleBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: dupAttempt + 3 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(settleBegin).toMatchObject({ action: 'call' });
    const betweenObserveAndSettle = (await rows<{ ts: string }>("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ts"))[0]!.ts;
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: settleBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'hidden' });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: betweenObserveAndSettle,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hidden).toBe(true);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: betweenObserveAndSettle,
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideUncertain: true });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 5_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // Secondary :2 rejected when :1 had unknown sets hideRejected = true; revoked secondary :2 arriving rejected does
    // not cancel a live :3; secondary :2 left ambiguous is closed by hide_stale.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const secAttempt = dupAttempt + 4;
    const sec1 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: secAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: sec1.callKey, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: secAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    const sec2 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: secAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(sec2.callKey).toBe(`conversation.hide:${m2}:${secAttempt}:3`);
    // Expire sec1 (base key) as worker_lost, then ensure late 'rejected' on sec1 is stale and keeps sec2 alive.
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.external_call SET state = 'failed', error_code = 'WORKER_LOST', external_ref = 'worker_lost', finished_at = now() WHERE org_id = $1 AND key = $2", [o.orgId, sec1.callKey]);
    });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: sec1.callKey, result: { kind: 'rejected', error: 'rate_limited', code: 'RATE_LIMITED' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]?.hideRequest).toBe('hide');
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: sec2.callKey, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'unknown' });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = ANY($2::text[])', [
        o.orgId,
        [`conversation.hide:${m2}:${secAttempt}:2`, sec2.callKey],
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect(await rows<{ state: string }>('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, sec2.callKey])).toEqual([{ state: 'failed' }]);
    // Next attempt: secBase ambiguous -> :2 rejected -> hideRejected must be true despite :1 having error_kind = 'unknown'.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const rejAttempt = secAttempt + 1;
    const rej1 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: rejAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: rej1.callKey, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: rejAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    const rej2 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: rejAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: rej2.callKey, result: { kind: 'rejected', error: 'rate_limited', code: 'RATE_LIMITED' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'failed' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hideRequest: null, hideUncertain: true, hideRejected: true });
    // Finish rej1 so no active call from rejAttempt stays tracked across the next independent checks on m2.
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: rej1.callKey, result: { kind: 'rejected', error: 'rate_limited', code: 'RATE_LIMITED' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });

    // Refusing a retry via refuseHideBegin (channel inactive) while an earlier invocation is still 'started' preserves
    // that call in 'started' so a late 'done' still raises hideUncertain.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const refAttempt = rejAttempt + 1;
    const ref1 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: refAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2", [o.orgId, o.connectionId]);
    });
    expect(await worker.execute<{ action: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: refAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ action: 'none' });
    expect(await rows<{ state: string }>('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, ref1.callKey])).toEqual([{ state: 'started' }]);
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: ref1.callKey, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = $2", [o.orgId, o.connectionId]);
    });

    // When a 'started' call is already older than CONVERSATION_CALL_STALE_MS and hide_begin runs again on the same
    // attempt, it does not refresh the dead call's updated_at, so reconcileActiveHideCalls expires it to worker_lost
    // and clears hideUncertain on 'done'.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const expiredRetryAttempt = refAttempt + 1;
    const exp1 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: expiredRetryAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        exp1.callKey,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: expiredRetryAttempt })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: true, hideRequest: null });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await rows<{ state: string; external_ref: string | null }>('SELECT state, external_ref FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, exp1.callKey])).toEqual([{ state: 'failed', external_ref: 'worker_lost' }]);

    // If a history sync started BEFORE a stale call crossed CONVERSATION_CALL_STALE_MS (observedAt within 10m of
    // call.updated_at) commits after the call ages past 10m, hideUncertain stays true until a newer sync runs; and
    // hide_stale settling a new attempt with no external_call while hideUncertain is true marks hideRejected = true.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const refSyncAttempt = expiredRetryAttempt + 1;
    const refCall = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: refSyncAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: refCall.callKey, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const preExpireAttempt = refSyncAttempt + 1;
    const preCall = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: preExpireAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        preCall.callKey,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    // Settle current attempt cleanly so hide_request is null while preCall (now expired in hide_active_calls) stays tracked via duplicate/refusal or reverse.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    // Force stale on an attempt with NO external_call while hideUncertain is already true -> hideRejected: true!
    await worker.execute('kernel.conversation.hide_stale', { messageId: m2, force: true, hideAttempt: preExpireAttempt + 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hideRequest: null, hideErrorCode: 'HIDE_FAILED', hideUncertain: true, hideRejected: true });
    // Snapshot taken only 3 minutes ago (after hide_uncertain_at/hide_settled_at, yet within 10m of preCall.updated_at
    // = 11m ago!) expires preCall while still keeping hideUncertain = true.
    await admin(async (c) => {
      await c.query(
        "UPDATE ludy_kernel.conversation_message SET hide_uncertain_at = now() - interval '15 minutes', hide_settled_at = now() - interval '15 minutes', hide_observed_at = now() - interval '15 minutes' WHERE org_id = $1 AND id = $2",
        [o.orgId, m2],
      );
    });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    // A second pre-expiry slow sync (2 minutes ago, still before preCall's expiry at now - 1m) must also preserve hideUncertain.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 600_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // Base call failed/worker_lost while secondary :2 is 'ambiguous': hide_begin resumes :2 rather than returning none.
    // (m2 was just confirmed hidden: true above, so toggle hidden: false to queue a new attempt.)
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const ambigAttempt = preExpireAttempt + 2;
    const ambBase = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: ambigAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(ambBase).toMatchObject({ action: 'call', callKey: `conversation.hide:${m2}:${ambigAttempt}` });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        ambBase.callKey,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    const ambSec = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: ambigAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(ambSec).toMatchObject({ action: 'call', callKey: `conversation.hide:${m2}:${ambigAttempt}:2` });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: ambSec.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'unknown' });
    const ambResumed = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: ambigAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(ambResumed).toMatchObject({ action: 'call', callKey: ambSec.callKey });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: ambSec.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'visible' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // When base :1 is already failed/worker_lost and :2 is still 'started', allocating :3 bumps hide_call_seq on
    // conversation_message without mutating the closed :1 external_call row, and sweepStaleHides still finds :3.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const allocAttempt = ambigAttempt + 1;
    const alloc1 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: allocAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = $2', [
        o.orgId,
        alloc1.callKey,
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    const alloc2 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: allocAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(alloc2.callKey).toBe(`conversation.hide:${m2}:${allocAttempt}:2`);
    const alloc3 = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: allocAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(alloc3).toMatchObject({ action: 'call', callKey: `conversation.hide:${m2}:${allocAttempt}:3` });
    await admin(async (c) => {
      await c.query('UPDATE ludy_kernel.external_call SET updated_at = $3 WHERE org_id = $1 AND key = ANY($2::text[])', [
        o.orgId,
        [alloc2.callKey, alloc3.callKey],
        new Date(Date.now() - CONVERSATION_CALL_STALE_MS - 60_000),
      ]);
    });
    expect(await sweepStaleHides({ workerDb, runtime: worker, force: true })).toBe(1);
    expect(await rows<{ state: string }>('SELECT state FROM ludy_kernel.external_call WHERE org_id = $1 AND key = $2', [o.orgId, alloc3.callKey as string])).toEqual([{ state: 'failed' }]);
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });

    // Contradicting platform notice arriving while a hide call is in-flight preserves the observed platform state
    // and keeps hideUncertain = true on hide_record('done') until a later history sync confirms state.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const contraAttempt = allocAttempt + 1;
    const contraBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: contraAttempt }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(contraBegin).toMatchObject({ action: 'call' });
    const contraBaseTs = Date.now() + 700_000;
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: new Date(contraBaseTs).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: new Date(contraBaseTs + 1_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: contraBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'visible' });
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(contraBaseTs + 2_000).toISOString(),
      events: [event('c-stale-hide-2', 'Spam 2', { messageId: 'm-stale-2', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // Sequential supersede: A finishes 'done' AFTER B was queued yet BEFORE B started -> no false hide_overlap_attempt.
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const seqBeginA = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m2, hideAttempt: contraAttempt + 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(seqBeginA).toMatchObject({ action: 'call' });
    await rt.execute('kernel.conversation.hide', { messageId: m2, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m2, callKey: seqBeginA.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBe(true);
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m2, connectionId: o.connectionId, action: 'hide', hideAttempt: contraAttempt + 2 })).toBe('done');
    expect((await detail(o, t2)).messages[0]).toMatchObject({ hidden: false, hideRequest: null });
    expect((await detail(o, t2)).messages[0]?.hideUncertain).toBeUndefined();

    // A pre-call webhook notice (receivedAt < hide_call_started_at) processed after hide_begin must NOT set
    // hide_contradicted, and repeated ingest while hide_active_calls is [] must bind text[] cleanly in CAS.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3' })] }));
    await intake();
    const t3 = await threadOf(o, 'c-stale-hide-3');
    const m3 = (await detail(o, t3)).messages[0]?.id as string;
    const preCallWebhookTs = new Date(Date.now() - 5_000).toISOString();
    await rt.execute('kernel.conversation.hide', { messageId: m3, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const preWebhookBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m3, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(preWebhookBegin).toMatchObject({ action: 'call' });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: preCallWebhookTs,
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m3, callKey: preWebhookBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'hidden' });
    expect((await detail(o, t3)).messages[0]).toMatchObject({ hidden: true, hideRequest: null });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBeUndefined();
    // Repeated sync with empty hide_active_calls ([]) verifies ::text[] CAS binding.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 5_000).toISOString(),
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t3)).messages[0]).toMatchObject({ hidden: true, hideRequest: null });

    // Pre-call webhook notice arriving AFTER hide_record('done') is ignored via completed hide_call_started_at watermark.
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: preCallWebhookTs,
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t3)).messages[0]).toMatchObject({ hidden: true, hideRequest: null });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBeUndefined();

    // Contradicting then confirming webhook notices during a call leave hide_contradicted = false on latest match.
    await rt.execute('kernel.conversation.hide', { messageId: m3, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const flipBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m3, hideAttempt: 2 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(flipBegin).toMatchObject({ action: 'call' });
    const flipBaseTs = Date.now() + 20_000;
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: new Date(flipBaseTs).toISOString(),
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: new Date(flipBaseTs + 1_000).toISOString(),
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m3, callKey: flipBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'visible' });
    expect((await detail(o, t3)).messages[0]).toMatchObject({ hidden: false, hideRequest: null });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBeUndefined();

    // Duplicate late 'done' on a revoked (worker_lost) call after history sync cleared hideUncertain must NOT re-raise hideUncertain.
    await rt.execute('kernel.conversation.hide', { messageId: m3, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const dupLateBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m3, hideAttempt: 3 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(dupLateBegin).toMatchObject({ action: 'call' });
    await admin(async (c) => {
      await c.query("UPDATE ludy_kernel.external_call SET state = 'failed', error_kind = 'unknown', error_code = 'WORKER_LOST', external_ref = 'worker_lost', finished_at = now() WHERE org_id = $1 AND key = $2", [o.orgId, dupLateBegin.callKey]);
    });
    expect(await worker.execute('kernel.conversation.hide_stale', { messageId: m3, force: true, hideAttempt: 3 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ settled: true });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m3, callKey: dupLateBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBe(true);
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(flipBaseTs + 10_000).toISOString(),
      events: [event('c-stale-hide-3', 'Spam 3', { messageId: 'm-stale-3', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m3, callKey: dupLateBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t3)).messages[0]?.hideUncertain).toBeUndefined();

    // hide_settled_call_started_at survives a subsequent failed request so pre-settled webhooks stay filtered; and
    // duplicate 'unknown' delivery on an already-ambiguous superseded call does NOT re-raise hideUncertain.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-4', 'Spam 4', { messageId: 'm-stale-4' })] }));
    await intake();
    const t4 = await threadOf(o, 'c-stale-hide-4');
    const m4 = (await detail(o, t4)).messages[0]?.id as string;
    const preSettledTs = (await rows<{ ts: string }>("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ts"))[0]!.ts;
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m4, connectionId: o.connectionId, action: 'hide', hideAttempt: 1 })).toBe('done');
    // Pre-settled webhook is filtered even WHILE a new hide_request is pending, and after it rejects.
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: preSettledTs,
      events: [event('c-stale-hide-4', 'Spam 4', { messageId: 'm-stale-4', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t4)).messages[0]?.hidden).toBe(true);
    const rejUnhide = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m4, hideAttempt: 2 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m4, callKey: rejUnhide.callKey as string, result: { kind: 'rejected', error: 'rate_limited', code: 'RATE_LIMITED' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'failed' });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: preSettledTs,
      events: [event('c-stale-hide-4', 'Spam 4', { messageId: 'm-stale-4', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t4)).messages[0]).toMatchObject({ hidden: true, hideErrorCode: 'RATE_LIMITED' });
    // Duplicate 'unknown' on superseded ambiguous call does not re-raise hideUncertain, while later 'done' does.
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const supUnkBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m4, hideAttempt: 3 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m4, callKey: supUnkBegin.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m4, connectionId: o.connectionId, action: 'hide', hideAttempt: 4 })).toBe('done');
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      observedAt: new Date(Date.now() + 30_000).toISOString(),
      events: [event('c-stale-hide-4', 'Spam 4', { messageId: 'm-stale-4', hidden: true, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect((await detail(o, t4)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m4, callKey: supUnkBegin.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t4)).messages[0]?.hideUncertain).toBeUndefined();
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m4, callKey: supUnkBegin.callKey as string, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    expect((await detail(o, t4)).messages[0]?.hideUncertain).toBe(true);

    // Opposite-direction supersede after an 'unknown' timeout preserves overlap across repeated same-direction replacements.
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const oppUnkBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m4, hideAttempt: 5 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m4, callKey: oppUnkBegin.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'unknown' });
    // Queue unhide B (attempt 6, sets hide_overlap_attempt = 6), then replace before B begins with unhide C (attempt 7).
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m4, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m4, connectionId: o.connectionId, action: 'hide', hideAttempt: 7 })).toBe('done');
    expect((await detail(o, t4)).messages[0]).toMatchObject({ hidden: true, hideRequest: null, hideUncertain: true });

    // Contradicting webhook notice inside [hide_settled_call_started_at, hide_settled_at] arriving AFTER a subsequent
    // request was queued flags hideUncertain = true even when the replacement request is rejected.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-5', 'Spam 5', { messageId: 'm-stale-5' })] }));
    await intake();
    const t5 = await threadOf(o, 'c-stale-hide-5');
    const m5 = (await detail(o, t5)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: m5, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const settle5 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m5, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    const midWindow5 = (await rows<{ ts: string }>("SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS ts"))[0]!.ts;
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m5, callKey: settle5.callKey, result: { kind: 'done' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'hidden' });
    await rt.execute('kernel.conversation.hide', { messageId: m5, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    await worker.execute('kernel.conversation.ingest', {
      connectionId: o.connectionId,
      receivedAt: midWindow5,
      events: [event('c-stale-hide-5', 'Spam 5', { messageId: 'm-stale-5', hidden: false, hiddenOnly: true })],
    }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m5, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 })).toBe('rejected');
    expect((await detail(o, t5)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true, hideRejected: true });

    // A (hide, unknown) -> B (hide, uncalled) -> C (unhide, done): A's direction stays tracked across B so C retains hideUncertain = true.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-6', 'Spam 6', { messageId: 'm-stale-6' })] }));
    await intake();
    const t6 = await threadOf(o, 'c-stale-hide-6');
    const m6 = (await detail(o, t6)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: m6, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const beginA6 = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m6, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m6, callKey: beginA6.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'unknown' });
    await rt.execute('kernel.conversation.hide', { messageId: m6, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m6, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m6, connectionId: o.connectionId, action: 'hide', hideAttempt: 3 })).toBe('done');
    expect((await detail(o, t6)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });

    // A (hide, started) -> B (hide, uncalled) -> stale A finishes 'unknown' -> C (unhide, done) keeps hideUncertain = true.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-7', 'Spam 7', { messageId: 'm-stale-7' })] }));
    await intake();
    const t7 = await threadOf(o, 'c-stale-hide-7');
    const m7 = (await detail(o, t7)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: m7, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const beginA7 = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId: m7, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    await rt.execute('kernel.conversation.hide', { messageId: m7, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m7, callKey: beginA7.callKey as string, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'stale' });
    await rt.execute('kernel.conversation.hide', { messageId: m7, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m7, connectionId: o.connectionId, action: 'hide', hideAttempt: 3 })).toBe('done');
    expect((await detail(o, t7)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });

    // hide (unknown) -> retry (rejected) -> reverse unhide (done): preserves hide_uncertain across rejected retry.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-8', 'Spam 8', { messageId: 'm-stale-8' })] }));
    await intake();
    const t8 = await threadOf(o, 'c-stale-hide-8');
    const m8 = (await detail(o, t8)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: m8, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    await expect(runConversationJob(jobDeps(unknownHide), { orgId: o.orgId, messageId: m8, connectionId: o.connectionId, action: 'hide', hideAttempt: 1 })).rejects.toThrow('hide outcome unknown');
    expect(await runConversationJob(jobDeps(rejectedHide), { orgId: o.orgId, messageId: m8, connectionId: o.connectionId, action: 'hide', hideAttempt: 1 })).toBe('rejected');
    await rt.execute('kernel.conversation.hide', { messageId: m8, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m8, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 })).toBe('done');
    expect((await detail(o, t8)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });

    // A (hide, unknown) -> B (unhide, done) -> C (unhide, done) before sync keeps ambig:hide so C still retains hideUncertain = true.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [event('c-stale-hide-9', 'Spam 9', { messageId: 'm-stale-9' })] }));
    await intake();
    const t9 = await threadOf(o, 'c-stale-hide-9');
    const m9 = (await detail(o, t9)).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: m9, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const beginA9 = await worker.execute<{ callKey: string }>('kernel.conversation.hide_begin', { messageId: m9, hideAttempt: 1 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
    expect(await worker.execute('kernel.conversation.hide_record', { messageId: m9, callKey: beginA9.callKey, result: { kind: 'unknown', code: 'TIMEOUT' } }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId })).toEqual({ state: 'unknown' });
    await rt.execute('kernel.conversation.hide', { messageId: m9, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m9, connectionId: o.connectionId, action: 'hide', hideAttempt: 2 })).toBe('done');
    expect((await detail(o, t9)).messages[0]).toMatchObject({ hidden: false, hideUncertain: true });
    await rt.execute('kernel.conversation.hide', { messageId: m9, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    expect(await runConversationJob(jobDeps(platform), { orgId: o.orgId, messageId: m9, connectionId: o.connectionId, action: 'hide', hideAttempt: 3 })).toBe('done');
    expect((await detail(o, t9)).messages[0]).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
  });
});
