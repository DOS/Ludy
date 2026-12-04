// SPDX-License-Identifier: AGPL-3.0-only
// YouTube comments end-to-end on PostgreSQL 17 (issue #3134, plan docs/plan/conversations-channels.md section 4.5): the opt-in, the poll that stores
// comment threads under the video (so Social's post tab lists them), Dy's draft, a reply sent exactly once through YouTubePublisher and counted in
// units, the daily polling budget with a fake clock, a spent project quota that holds polling and sending until the reset, the adaptive interval the
// relay's due list follows, erasure, and no customer text in audit or outbox rows.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { YouTubePublisher, type ConversationAdapter, type Fetch } from '@ludy/channel';
import { metered, type AiUsage, type ReplyDraftRequest, type ReplyDraftResult } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CONVERSATION_PROVIDER_RULES, YOUTUBE_COMMENT_SCOPE, YOUTUBE_ORG_DAILY_BUDGET_UNITS, YOUTUBE_POLL_BUDGET_UNITS, YOUTUBE_POLL_MAX_UNITS, type ConversationDetail, type ConversationListed, type YoutubeCommentsStatus } from '@ludy/kernel-contract';
import { CredentialVault, Runtime } from '@ludy/kernel-runtime';
import { dueConversationSync, runConversationDraft, runConversationJob, runConversationSync } from '../src/conversations-worker.ts';
import { systemMeter } from '../src/ai-meter.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const APP = { clientId: '123456789012-abcdefgh12345678.apps.googleusercontent.com', clientSecret: 'test-google-secret-not-real' };
const CHANNEL = 'UCabcdefghijklmnopqrstuv';
const OTHER_CHANNEL = 'UCzyxwvutsrqponmlkjihgfe';
const CUSTOMER = 'UCcustomercustomercustom';
const VIDEO = 'dQw4w9WgXcQ';
const SECRET_TEXT = 'Số điện thoại 0909123456 của khách Lê Thị Hoa';
const THREAD = 'UgxAAAAAAAAAAAAAAAAAAAAAAAAB';
const SECOND = 'UgxBBBBBBBBBBBBBBBBBBBBBBBBC';
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly', YOUTUBE_COMMENT_SCOPE];
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('YouTube comments on PostgreSQL (#3134)', () => {
  const dbName = `ludy_test_youtube_conv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  afterEach(() => {
    vi.useRealTimers();
  });

  const comment = (id: string, text: string, at: string, over: { author?: string; name?: string; parentId?: string } = {}) => ({
    id,
    snippet: { authorDisplayName: over.name ?? '@le.thi.hoa', authorChannelId: { value: over.author ?? CUSTOMER }, textDisplay: text, publishedAt: at, ...(over.parentId ? { parentId: over.parentId } : {}) },
  });

  it('opt-in, poll, draft, send once, count units, budget, quota hold, interval, erase', async () => {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-conv.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `member-${randomUUID().slice(0, 8)}@yt-conv.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `YouTube ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const asOwner = { actor: asUser(owner), orgId };
    const asMember = { actor: asUser(member), orgId };
    const connect = (accountId: string, scopes: string[]) => {
      const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: accountId });
      return rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        { provider: 'youtube', externalAccountId: accountId, displayName: 'Tiệm Bánh B', scopes, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        asOwner,
      );
    };
    const { connectionId } = await connect(CHANNEL, SCOPES);
    const narrow = await connect(OTHER_CHANNEL, SCOPES.slice(0, 2));

    const platform: { method: string; path: string; body: unknown }[] = [];
    const replyId = `${THREAD}.9aBcDeFgHiJ`;
    const nowIso = () => new Date().toISOString();
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? 'GET';
      platform.push({ method, path: url.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
      if (method === 'GET' && url.pathname === '/youtube/v3/commentThreads') {
        return json({
          items: [
            { id: THREAD, snippet: { videoId: VIDEO, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: comment(THREAD, SECRET_TEXT, nowIso()) } },
            { id: SECOND, snippet: { videoId: VIDEO, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: comment(SECOND, 'Mua ở đâu vậy shop?', nowIso(), { author: 'UCsecondcustomersecond12', name: '@nguoi.mua' }) } },
          ],
        });
      }
      if (method === 'POST' && url.pathname === '/youtube/v3/comments') return json({ id: replyId });
      return new Response('{}', { status: 404 });
    };
    const publisher = new YouTubePublisher(APP, fetchImpl);
    const sendDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? publisher.conversations : undefined) };
    const status = async (user = asOwner) => (await rt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, user)).find((s) => s.connectionId === connectionId) as YoutubeCommentsStatus;
    const listCalls = () => platform.filter((c) => c.path === '/youtube/v3/commentThreads').length;

    // Off by default: nothing is read, no platform call is made, and everyone sees the switch.
    expect(await status(asMember)).toMatchObject({ enabled: false, scopeGranted: true, pollUnitsUsed: 0, pollBudget: YOUTUBE_POLL_BUDGET_UNITS });
    expect(await runConversationSync(sendDeps, { action: 'history', orgId, connectionId })).toBe('none');
    expect(platform).toEqual([]);
    // The switch is for owners and admins; a channel without the comment scope reconnects first.
    await expect(rt.execute('kernel.conversation.youtube_comments_set', { connectionId, enabled: true }, asMember)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(rt.execute('kernel.conversation.youtube_comments_set', { connectionId: narrow.connectionId, enabled: true }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_SCOPE_MISSING' });
    // Events pushed at an off channel are ignored, however they arrive.
    const early = await worker.execute<{ stored: number; ignored: number }>(
      'kernel.conversation.ingest',
      { connectionId, events: [{ kind: 'comment_thread', threadId: THREAD, postId: VIDEO, messageId: THREAD, direction: 'in', contact: { id: CUSTOMER }, text: 'x', at: nowIso() }] },
      { actor: SYSTEM, orgId },
    );
    expect(early).toMatchObject({ stored: 0, ignored: 1 });

    // The opt-in: due at once for the relay (the first read), then within the next minutes not due again.
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId, enabled: true }, asOwner);
    expect((await dueConversationSync(workerDb, { history: ['youtube'], profile: [] })).map((j) => j.connectionId)).toContain(connectionId);
    expect(await runConversationSync(sendDeps, { action: 'history', orgId, connectionId })).toBe('complete');
    expect(listCalls()).toBe(1);
    // One list request is one unit; the poll is counted and the next one is scheduled by the interval, so the relay does not ask again now.
    expect(await status()).toMatchObject({ enabled: true, pollUnitsUsed: 1, replyUnitsUsed: 0, blockedUntil: null });
    expect((await dueConversationSync(workerDb, { history: ['youtube'], profile: [] })).map((j) => j.connectionId)).not.toContain(connectionId);
    const nextAt = (await status()).nextPollAt as string;
    expect(Date.parse(nextAt)).toBeGreaterThan(Date.now() + 14 * 60_000);
    // When its time comes it is due again.
    await admin((c) => c.query("UPDATE ludy_kernel.channel_connection SET history_next_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2", [orgId, connectionId]));
    expect((await dueConversationSync(workerDb, { history: ['youtube'], profile: [] })).map((j) => j.connectionId)).toContain(connectionId);

    // The threads are stored as comment threads under the video, so Social's post tab lists them.
    const listed = await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwner);
    expect(listed.conversations).toHaveLength(2);
    expect(listed.conversations.find((c) => c.contact.displayName === '@le.thi.hoa')).toMatchObject({ kind: 'comment_thread', unread: true, channel: { provider: 'youtube' } });
    const underVideo = await rt.query<ConversationListed>('kernel.conversation.list', { posts: [{ connectionId, externalPostId: VIDEO }] }, asOwner);
    expect(underVideo.conversations).toHaveLength(2);
    // The same poll again changes nothing (the ingest is idempotent on the comment id): still two threads, one message each.
    expect(await runConversationSync(sendDeps, { action: 'history', orgId, connectionId })).toBe('complete');
    expect((await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwner)).conversations).toHaveLength(2);
    const convId = listed.conversations.find((c) => c.contact.displayName === '@le.thi.hoa')!.id;
    let detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner);
    expect(detail.messages).toHaveLength(1);
    expect(detail.messages[0]).toMatchObject({ direction: 'in', body: SECRET_TEXT });

    // Dy's draft for the new comment thread: asked, written by the system job through the AI budget meter within the draft's own limit, tainted, and live for the
    // person to read; it sends nothing (the reply below is the person's own press of Send).
    const asked = await rt.execute<{ draftId: string; queued: boolean }>('kernel.conversation.draft_request', { conversationId: convId }, asOwner);
    expect(asked.queued).toBe(true);
    const seen: ReplyDraftRequest[] = [];
    const usage: AiUsage = { inputTokens: 1000, outputTokens: 200 };
    const writer = {
      draft: async (req: ReplyDraftRequest, onUsage?: (u: AiUsage) => void): Promise<ReplyDraftResult> => {
        await metered('conversation.draft', async () => {
          seen.push(req);
          return { usage };
        });
        onUsage?.(usage);
        return { kind: 'draft', body: 'Dạ bột mì số 11 ạ, bạn ghé tiệm nhé!' };
      },
    };
    expect(await runConversationDraft({ runtime: worker, writer, meter: systemMeter(worker, { price: { inputPerMTok: '1000', outputPerMTok: '3000' } }) }, { orgId, draftId: asked.draftId, conversationId: convId })).toBe('written');
    expect(seen[0]).toMatchObject({ maxChars: 2000, messages: [{ from: 'customer', text: SECRET_TEXT }] });
    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner);
    expect(detail.draft).toMatchObject({ state: 'live', source: 'asked', tainted: true });
    expect(detail.messages).toHaveLength(1);
    expect(platform.filter((c) => c.method === 'POST')).toHaveLength(0);

    // A reply: over the rule is refused, and the person's own Send goes out exactly once as comments.insert under the thread (hiding has its own test below).
    // YouTube's rule is the core's own 8,000, which the input schema already enforces.
    await expect(rt.execute('kernel.conversation.reply', { conversationId: convId, body: 'x'.repeat(8001), lastSeenSeq: 1 }, asOwner)).rejects.toMatchObject({ code: 'VALIDATION' });
    const { messageId } = await rt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convId, body: 'Dạ bột mì số 11 ạ!', lastSeenSeq: 1 }, asOwner);
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId, action: 'reply' })).toBe('accepted');
    expect(await runConversationJob(sendDeps, { orgId, connectionId, messageId, action: 'reply' })).toBe('settled');
    const inserts = platform.filter((c) => c.method === 'POST' && c.path === '/youtube/v3/comments');
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.body).toEqual({ snippet: { parentId: THREAD, textOriginal: 'Dạ bột mì số 11 ạ!' } });
    detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner);
    expect(detail.messages.at(-1)).toMatchObject({ direction: 'out', sendState: 'sent' });
    const stored = await admin(async (c) => (await c.query<{ external_message_id: string | null }>('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE id = $1', [messageId])).rows[0]?.external_message_id);
    expect(stored).toBe(replyId);
    // The reply cost 50 units of the project's day, counted beside the polling and never against its budget.
    expect(await status()).toMatchObject({ pollUnitsUsed: 2, replyUnitsUsed: 50 });

    // The daily budget with a fake clock: a poll that might not fit the rest of the day does not start (no platform call), the held connection waits for
    // the reset, and after it the counters start again. Never more than the budget is spent.
    // The clock starts 20 hours before the day's reset, so the polls below all fall inside one quota day whatever the hour the test runs at.
    let resetAt = (await status()).resetAt;
    const start = Date.parse(resetAt) - 20 * 3_600_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    let polls = 0;
    const before = listCalls();
    const counting: ConversationAdapter = {
      provider: 'youtube',
      reply: publisher.conversations.reply.bind(publisher.conversations),
      history: async () => {
        polls++;
        return { kind: 'ok', events: [], complete: true, oldest: null, units: YOUTUBE_POLL_MAX_UNITS };
      },
    };
    const budgetDeps = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? counting : undefined) };
    let held = 0;
    for (let i = 0; i < 79; i++) {
      vi.setSystemTime(new Date(start + (i + 1) * 15 * 60_000));
      const out = await runConversationSync(budgetDeps, { action: 'history', orgId, connectionId });
      if (out === 'none') held++;
      expect((await status()).pollUnitsUsed).toBeLessThanOrEqual(YOUTUBE_POLL_BUDGET_UNITS);
    }
    // 2 units already used; each poll that starts costs up to 8, so the budget stops the polls at the last one that fits.
    expect(polls).toBe(Math.floor((YOUTUBE_POLL_BUDGET_UNITS - 2) / YOUTUBE_POLL_MAX_UNITS));
    expect(held).toBeGreaterThan(0);
    expect(listCalls()).toBe(before);
    const heldStatus = await status();
    expect(heldStatus.pollUnitsUsed).toBeLessThanOrEqual(YOUTUBE_POLL_BUDGET_UNITS);
    expect(Date.parse(heldStatus.nextPollAt as string)).toBeGreaterThanOrEqual(Date.parse(heldStatus.resetAt) - 1);
    // After the reset, polling resumes with fresh counters.
    vi.setSystemTime(new Date(Date.parse(resetAt) + 1000));
    expect(await runConversationSync(budgetDeps, { action: 'history', orgId, connectionId })).toBe('complete');
    expect(await status()).toMatchObject({ pollUnitsUsed: YOUTUBE_POLL_MAX_UNITS, replyUnitsUsed: 0 });
    resetAt = (await status()).resetAt;

    // The platform's own quota spent: the poll's failure is recorded with its unit, holds polling to the reset, and a person's Send is refused up front
    // with the reason (no call is made); after the reset sending is allowed again.
    const spent: ConversationAdapter = {
      provider: 'youtube',
      reply: counting.reply.bind(counting),
      history: async () => ({ kind: 'failed', retry: false, code: 'YOUTUBE_QUOTA', units: 1, quotaUntil: new Date(resetAt) }),
    };
    vi.setSystemTime(new Date(Date.parse(resetAt) + 60_000));
    resetAt = (await status()).resetAt;
    expect(await runConversationSync({ ...budgetDeps, adapter: () => spent }, { action: 'history', orgId, connectionId })).toBe('failed');
    const blocked = await status();
    expect(blocked.blockedUntil).not.toBeNull();
    expect(Date.parse(blocked.nextPollAt as string)).toBeGreaterThanOrEqual(Date.parse(blocked.blockedUntil as string) - 1);
    const callsBefore = platform.length;
    // The thread holds the customer's comment and the one answer: the next Send is the third message.
    await expect(rt.execute('kernel.conversation.reply', { conversationId: convId, body: 'Thêm một câu nữa', lastSeenSeq: 2 }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_QUOTA_SPENT' });
    expect(platform.length).toBe(callsBefore);
    vi.setSystemTime(new Date(Date.parse(blocked.blockedUntil as string) + 1000));
    expect((await status()).blockedUntil).toBeNull();
    await rt.execute('kernel.conversation.reply', { conversationId: convId, body: 'Thêm một câu nữa', lastSeenSeq: 2 }, asOwner);
    vi.useRealTimers();

    // Turning it off stops the polling (no call) and keeps what was stored.
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId, enabled: false }, asOwner);
    const offCalls = platform.length;
    expect(await runConversationSync(sendDeps, { action: 'history', orgId, connectionId })).toBe('none');
    expect(platform.length).toBe(offCalls);
    expect((await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwner)).conversations).toHaveLength(2);

    // Erasing the customer works on YouTube rows as on any channel's: the thread, its messages and the channel id (kept only as a tombstone) go.
    const mfa = { type: 'user' as const, userId: owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: convId, confirm: true }, { actor: mfa, orgId, idempotencyKey: randomUUID() });
    expect(erased.threads).toBe(1);
    const left = await admin((c) => c.query('SELECT 1 FROM ludy_kernel.conversation_message WHERE org_id = $1 AND body ILIKE $2', [orgId, '%0909123456%']));
    expect(left.rows).toHaveLength(0);
    const names = await admin((c) => c.query<{ external_user_id: string }>('SELECT external_user_id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND provider = $2', [orgId, 'youtube']));
    expect(names.rows.map((r) => r.external_user_id)).not.toContain(CUSTOMER);

    // No customer text, name or channel id reaches audit_event or outbox_event.
    for (const table of ['audit_event', 'outbox_event']) {
      const leaked = await admin((c) => c.query(`SELECT 1 FROM ludy_kernel.${table} t WHERE org_id = $1 AND (row_to_json(t)::text ILIKE $2 OR row_to_json(t)::text ILIKE $3 OR row_to_json(t)::text ILIKE $4 OR row_to_json(t)::text ILIKE $5)`, [orgId, '%0909123456%', '%le.thi.hoa%', `%${CUSTOMER}%`, '%Mua ở đâu%']));
      expect(leaked.rows).toHaveLength(0);
    }
  });

  it('hides a comment (held for review) and shows it again, counted in units, refused without the scope or while the quota is spent (#3808)', async () => {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-hide.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `viewer-${randomUUID().slice(0, 8)}@yt-hide.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `YouTube hide ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [orgId, viewer]));
    const asOwner = { actor: asUser(owner), orgId };
    const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: CHANNEL });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'youtube', externalAccountId: CHANNEL, displayName: 'Tiệm Bánh C', scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      asOwner,
    );
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId, enabled: true }, asOwner);
    const at = new Date().toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId, events: [{ kind: 'comment_thread', threadId: THREAD, postId: VIDEO, messageId: THREAD, direction: 'in', contact: { id: CUSTOMER }, text: SECRET_TEXT, at }] },
      { actor: SYSTEM, orgId },
    );
    const convId = (await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwner)).conversations[0]!.id;
    const message = async () => (await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner)).messages[0]!;
    const messageId = (await message()).id;

    const platform: { method: string; path: string; id: string | null; status: string | null; body: unknown }[] = [];
    let answer: { status: number; body?: unknown } = { status: 204 };
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      platform.push({ method: init?.method ?? 'GET', path: url.pathname, id: url.searchParams.get('id'), status: url.searchParams.get('moderationStatus'), body: init?.body });
      return answer.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(answer.body ?? {}), { status: answer.status });
    };
    const deps = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? new YouTubePublisher(APP, fetchImpl).conversations : undefined) };
    const job = { orgId, connectionId, messageId, action: 'hide' as const };
    const units = async () => (await rt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asOwner)).find((s) => s.connectionId === connectionId)!.replyUnitsUsed;
    const calls = () => admin(async (c) => (await c.query<{ target: string; state: string; retry_safety: string; calls: number }>("SELECT target, state, retry_safety, calls FROM ludy_kernel.external_call WHERE org_id = $1 AND step = 'hide' ORDER BY started_at", [orgId])).rows);

    // The contract: YouTube hides, and the thread says this grant may.
    expect(CONVERSATION_PROVIDER_RULES.youtube?.canHide).toBe(true);
    expect((await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner)).hideAllowed).toBe(true);
    // A viewer cannot hide.
    await expect(rt.execute('kernel.conversation.hide', { messageId, hidden: true }, { actor: asUser(viewer), orgId })).rejects.toMatchObject({ status: 403 });

    // Hide: the command queues it, the job makes one call that holds the comment for review (never `rejected`, which cannot be undone), 50 units counted.
    await rt.execute('kernel.conversation.hide', { messageId, hidden: true }, asOwner);
    expect(await message()).toMatchObject({ hidden: false, hideRequest: 'hide' });
    expect(platform).toEqual([]);
    expect(await runConversationJob(deps, job)).toBe('done');
    expect(platform).toEqual([{ method: 'POST', path: '/youtube/v3/comments/setModerationStatus', id: THREAD, status: 'heldForReview', body: undefined }]);
    expect(await message()).toMatchObject({ hidden: true, hideRequest: null, hideErrorCode: null });
    expect(await units()).toBe(50);
    expect(await calls()).toEqual([{ target: 'youtube', state: 'succeeded', retry_safety: 'idempotent', calls: 1 }]);
    // The same job again makes no second call (the call is settled).
    expect(await runConversationJob(deps, job)).toBe('none');
    expect(platform).toHaveLength(1);

    // Show again: published, 50 more units, the message is visible again.
    await rt.execute('kernel.conversation.hide', { messageId, hidden: false }, asOwner);
    expect(await runConversationJob(deps, job)).toBe('done');
    expect(platform[1]).toMatchObject({ status: 'published', id: THREAD });
    expect(await message()).toMatchObject({ hidden: false, hideRequest: null });
    expect(await units()).toBe(100);

    // A refusal (the quota spent on YouTube's side) leaves the comment as it was, shows the code, spends no unit of ours,
    // and sets quota_blocked_until automatically so the next hide is refused up front without another call (#3149).
    answer = { status: 403, body: { error: { code: 403, message: 'refused', errors: [{ reason: 'quotaExceeded' }] } } };
    await rt.execute('kernel.conversation.hide', { messageId, hidden: true }, asOwner);
    expect(await runConversationJob(deps, job)).toBe('rejected');
    expect(await message()).toMatchObject({ hidden: false, hideRequest: null, hideErrorCode: 'YOUTUBE_QUOTA' });
    expect(await units()).toBe(100);
    expect((await calls()).at(-1)).toMatchObject({ state: 'failed' });
    const blockedAfterHide = (await rt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asOwner)).find((s) => s.connectionId === connectionId);
    expect(blockedAfterHide?.blockedUntil).not.toBeNull();
    answer = { status: 204 };

    // While the quota is known to be spent the command is refused up front with the reason, and no call is made.
    const before = platform.length;
    await expect(rt.execute('kernel.conversation.hide', { messageId, hidden: true }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_QUOTA_SPENT' });
    expect(platform).toHaveLength(before);
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET quota_blocked_until = NULL WHERE org_id = $1 AND id = $2', [orgId, connectionId]));

    // A late YOUTUBE_QUOTA rejection arriving after its started external_call was closed as worker_lost still blocks
    // quota_blocked_until without cancelling the active hide request.
    await rt.execute('kernel.conversation.hide', { messageId, hidden: true }, asOwner);
    const lateQuotaBegin = await worker.execute<{ action: string; callKey?: string }>('kernel.conversation.hide_begin', { messageId }, { actor: SYSTEM, orgId });
    expect(lateQuotaBegin).toMatchObject({ action: 'call' });
    await admin((c) => c.query("UPDATE ludy_kernel.external_call SET state = 'failed', error_kind = 'unknown', error_code = 'WORKER_LOST', external_ref = 'worker_lost', finished_at = now() WHERE org_id = $1 AND key = $2", [orgId, lateQuotaBegin.callKey]));
    expect(await worker.execute('kernel.conversation.hide_record', { messageId, callKey: lateQuotaBegin.callKey as string, result: { kind: 'rejected', error: 'rate_limited', code: 'YOUTUBE_QUOTA' } }, { actor: SYSTEM, orgId })).toEqual({ state: 'stale' });
    expect(await message()).toMatchObject({ hidden: false, hideRequest: 'hide' });
    const blockedAfterLateRevoked = (await rt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asOwner)).find((s) => s.connectionId === connectionId);
    expect(blockedAfterLateRevoked?.blockedUntil).not.toBeNull();
    const lateAttempt = (await admin((c) => c.query<{ hide_attempt: number }>('SELECT hide_attempt FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2', [orgId, messageId]))).rows[0]!.hide_attempt;
    expect(await worker.execute('kernel.conversation.hide_stale', { messageId, force: true, hideAttempt: lateAttempt }, { actor: SYSTEM, orgId })).toEqual({ settled: true });
    expect(await message()).toMatchObject({ hidden: false, hideRequest: null, hideUncertain: true });
    expect((await message()).hideRejected).toBeUndefined();
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET quota_blocked_until = NULL WHERE org_id = $1 AND id = $2', [orgId, connectionId]));

    // A grant without the comment scope (narrowed by the owner after the comments came in): no button (hideAllowed false) and the command is refused.
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET scopes = $3 WHERE org_id = $1 AND id = $2', [orgId, connectionId, SCOPES.slice(0, 2)]));
    expect((await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, asOwner)).hideAllowed).toBe(false);
    await expect(rt.execute('kernel.conversation.hide', { messageId, hidden: true }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_SCOPE_MISSING' });
    expect(platform).toHaveLength(before);
    expect(await message()).toMatchObject({ hidden: false, hideRequest: null });

    // The audit rows and events of the whole flow carry no comment text, name or channel id.
    for (const table of ['audit_event', 'outbox_event']) {
      const leaked = await admin((c) => c.query(`SELECT 1 FROM ludy_kernel.${table} t WHERE org_id = $1 AND (row_to_json(t)::text ILIKE $2 OR row_to_json(t)::text ILIKE $3)`, [orgId, '%0909123456%', `%${CUSTOMER}%`]));
      expect(leaked.rows).toHaveLength(0);
    }
    const audited = await admin((c) => c.query<{ n: string }>("SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.hide' AND outcome = 'ok'", [orgId]));
    expect(Number(audited.rows[0]?.n)).toBeGreaterThanOrEqual(3);
  });

  it('enforces the per-org daily Google quota fair share across channels, replies, hides, in-flight sends, and revoked channels (#3149)', async () => {
    const orgBudget = 120;
    const cappedReg = {
      commands: buildKernelCommands({ youtubeOrgDailyBudget: orgBudget }),
      queries: kernelQueries({ inboundDomain: null, youtubeOrgDailyBudget: orgBudget }),
    };
    const cappedRt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(cappedReg);
    const cappedWorker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(cappedReg);

    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-cap.test`, name: null });
    const { orgId } = await createOrg(cappedRt, asUser(owner), `YouTube Cap ${randomUUID().slice(0, 6)}`);
    const asOwner = { actor: asUser(owner), orgId };
    const connect = (accountId: string, name: string) => {
      const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: accountId });
      return cappedRt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        { provider: 'youtube', externalAccountId: accountId, displayName: name, scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        asOwner,
      );
    };
    const chA = (await connect(CHANNEL, 'Kênh A')).connectionId;
    const chB = (await connect(OTHER_CHANNEL, 'Kênh B')).connectionId;
    await cappedRt.execute('kernel.conversation.youtube_comments_set', { connectionId: chA, enabled: true }, asOwner);
    await cappedRt.execute('kernel.conversation.youtube_comments_set', { connectionId: chB, enabled: true }, asOwner);

    const at = new Date().toISOString();
    await cappedWorker.execute(
      'kernel.conversation.ingest',
      { connectionId: chA, events: [{ kind: 'comment_thread', threadId: THREAD, postId: VIDEO, messageId: THREAD, direction: 'in', contact: { id: CUSTOMER }, text: 'Hỏi giá kênh A', at }] },
      { actor: SYSTEM, orgId },
    );
    await cappedWorker.execute(
      'kernel.conversation.ingest',
      { connectionId: chB, events: [{ kind: 'comment_thread', threadId: SECOND, postId: VIDEO, messageId: SECOND, direction: 'in', contact: { id: CUSTOMER }, text: 'Hỏi giá kênh B', at }] },
      { actor: SYSTEM, orgId },
    );
    const convs = (await cappedRt.query<ConversationListed>('kernel.conversation.list', {}, asOwner)).conversations;
    const convA = convs.find((c) => c.channel.connectionId === chA)!.id;
    const convB = convs.find((c) => c.channel.connectionId === chB)!.id;
    const msgAId = (await cappedRt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convA }, asOwner)).messages[0]!.id;

    let replySeq = 0;
    let pollCalls = 0;
    const adapter: ConversationAdapter = {
      provider: 'youtube',
      reply: async () => ({ kind: 'accepted', externalId: `${THREAD}.r${++replySeq}abcdefghi` }),
      hide: async () => ({ kind: 'done' }),
      history: async () => {
        pollCalls++;
        return { kind: 'ok', events: [], complete: true, oldest: null, units: YOUTUBE_POLL_MAX_UNITS };
      },
    };
    const deps = { runtime: cappedWorker, broker, adapter: (p: string) => (p === 'youtube' ? adapter : undefined) };
    const statusOf = async (id: string) => (await cappedRt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asOwner)).find((s) => s.connectionId === id)!;

    // Reply 1 on Channel A (50 units): accepted and counted in orgUnitsUsed.
    const r1 = await cappedRt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convA, body: 'Trả lời 1', lastSeenSeq: 1 }, asOwner);
    expect(await runConversationJob(deps, { orgId, connectionId: chA, messageId: r1.messageId, action: 'reply' })).toBe('accepted');
    expect(await statusOf(chA)).toMatchObject({ replyUnitsUsed: 50, orgUnitsUsed: 50, orgBudget });
    expect(await statusOf(chB)).toMatchObject({ replyUnitsUsed: 0, orgUnitsUsed: 50, orgBudget });

    // Reply 2 queued on Channel B reserves 50 in-flight units (50 + 50 = 100 <= 120).
    const r2 = await cappedRt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convB, body: 'Trả lời 2', lastSeenSeq: 1 }, asOwner);
    // While Reply 2 is still queued, a 3rd reply on Channel A (50 spent + 50 in-flight + 50 = 150 > 120) is refused up front.
    await expect(cappedRt.execute('kernel.conversation.reply', { conversationId: convA, body: 'Trả lời 3', lastSeenSeq: 2 }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_ORG_QUOTA_SPENT' });
    // And a hide on Channel A (50 units) is also refused up front while org cap cannot fit 50 more units.
    await expect(cappedRt.execute('kernel.conversation.hide', { messageId: msgAId, hidden: true }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_ORG_QUOTA_SPENT' });

    // Finish Reply 2 -> orgUnitsUsed is now 100 (50 on A + 50 on B).
    expect(await runConversationJob(deps, { orgId, connectionId: chB, messageId: r2.messageId, action: 'reply' })).toBe('accepted');
    expect(await statusOf(chA)).toMatchObject({ orgUnitsUsed: 100, orgBudget });

    // Polls (8 units max each): 2 polls fit (100 + 8 = 108, 108 + 8 = 116), the 3rd poll (116 + 8 = 124 > 120) is held until reset.
    expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chA })).toBe('complete');
    expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chB })).toBe('complete');
    expect(pollCalls).toBe(2);
    expect(await statusOf(chA)).toMatchObject({ pollUnitsUsed: 8, orgUnitsUsed: 116, orgBudget });
    expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chA })).toBe('none');
    expect(pollCalls).toBe(2);
    const heldA = await statusOf(chA);
    expect(Date.parse(heldA.nextPollAt as string)).toBeGreaterThanOrEqual(Date.parse(heldA.resetAt) - 1);

    // Disconnecting Channel B does NOT erase its 58 units from today's org total (cannot bypass fair share by reconnecting).
    await cappedRt.execute('kernel.channel.disconnect', { connectionId: chB }, asOwner);
    expect(await statusOf(chA)).toMatchObject({ orgUnitsUsed: 116, orgBudget });
    expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chA })).toBe('none');
    expect(pollCalls).toBe(2);

    // After Pacific midnight reset, orgUnitsUsed drops to 0 and polling + replying resume.
    const resetMs = Date.parse(heldA.resetAt);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(resetMs + 1000));
      expect(await statusOf(chA)).toMatchObject({ pollUnitsUsed: 0, replyUnitsUsed: 0, orgUnitsUsed: 0, orgBudget });
      expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chA })).toBe('complete');
      expect(pollCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sets quota_blocked_until when a reply is refused for Google quota, failing already-queued replies fast and holding all org channels (#3149)', async () => {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-qblock.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `YouTube Block ${randomUUID().slice(0, 6)}`);
    const asOwner = { actor: asUser(owner), orgId };
    const connect = (accountId: string, name: string) => {
      const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: accountId });
      return rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        { provider: 'youtube', externalAccountId: accountId, displayName: name, scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        asOwner,
      );
    };
    const chA = (await connect(CHANNEL, 'Kênh Chính')).connectionId;
    const chB = (await connect(OTHER_CHANNEL, 'Kênh Phụ')).connectionId;
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId: chA, enabled: true }, asOwner);
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId: chB, enabled: true }, asOwner);
    const at = new Date().toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: chA,
        events: [
          { kind: 'comment_thread', threadId: THREAD, postId: VIDEO, messageId: THREAD, direction: 'in', contact: { id: CUSTOMER }, text: 'Bình luận 1', at },
          { kind: 'comment_thread', threadId: SECOND, postId: VIDEO, messageId: SECOND, direction: 'in', contact: { id: CUSTOMER }, text: 'Bình luận 2', at },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chB, events: [{ kind: 'comment_thread', threadId: 'UgxCCCCCCCCCCCCCCCCCCCCCCCC', postId: VIDEO, messageId: 'UgxCCCCCCCCCCCCCCCCCCCCCCCC', direction: 'in', contact: { id: CUSTOMER }, text: 'Bình luận kênh B', at }] },
      { actor: SYSTEM, orgId },
    );
    const convs = (await rt.query<ConversationListed>('kernel.conversation.list', {}, asOwner)).conversations;
    const [convA1, convA2] = convs.filter((c) => c.channel.connectionId === chA).map((c) => c.id) as [string, string];
    const convB = convs.find((c) => c.channel.connectionId === chB)!.id;

    // Queue two replies on Channel A before Google reports quotaExceeded.
    const r1 = await rt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convA1, body: 'Trả lời A1', lastSeenSeq: 1 }, asOwner);
    const r2 = await rt.execute<{ messageId: string }>('kernel.conversation.reply', { conversationId: convA2, body: 'Trả lời A2', lastSeenSeq: 1 }, asOwner);

    const platformCalls: string[] = [];
    const fetchImpl: Fetch = async (input, init) => {
      const url = new URL(input);
      platformCalls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      return new Response(JSON.stringify({ error: { code: 403, message: 'quotaExceeded', errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 });
    };
    const deps = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? new YouTubePublisher(APP, fetchImpl).conversations : undefined) };

    // First reply hits Google quotaExceeded -> rejected and sets quota_blocked_until + history_next_at.
    expect(await runConversationJob(deps, { orgId, connectionId: chA, messageId: r1.messageId, action: 'reply' })).toBe('rejected');
    expect(platformCalls).toEqual(['POST /youtube/v3/comments']);
    const statuses = await rt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asOwner);
    const statusA = statuses.find((s) => s.connectionId === chA)!;
    const statusB = statuses.find((s) => s.connectionId === chB)!;
    expect(statusA.blockedUntil).not.toBeNull();
    expect(statusB.blockedUntil).toBe(statusA.blockedUntil);
    expect(Date.parse(statusA.nextPollAt as string)).toBeGreaterThanOrEqual(Date.parse(statusA.blockedUntil as string) - 1);

    // Second already-queued reply fails fast inside reply_begin WITHOUT calling Google.
    expect(await runConversationJob(deps, { orgId, connectionId: chA, messageId: r2.messageId, action: 'reply' })).toBe('quota_blocked');
    expect(platformCalls).toHaveLength(1);
    const detailA2 = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convA2 }, asOwner);
    expect(detailA2.messages.at(-1)).toMatchObject({ sendState: 'failed', sendErrorCode: 'YOUTUBE_QUOTA' });

    // New replies, retries, hides, and polls on Channel B are also held up front with zero API calls.
    await expect(rt.execute('kernel.conversation.reply', { conversationId: convB, body: 'Trả lời B', lastSeenSeq: 1 }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_QUOTA_SPENT' });
    await expect(rt.execute('kernel.conversation.reply_settle', { messageId: r1.messageId, action: 'retry' }, asOwner)).rejects.toMatchObject({ code: 'YOUTUBE_QUOTA_SPENT' });
    expect(await runConversationSync(deps, { action: 'history', orgId, connectionId: chB })).toBe('none');
    expect(platformCalls).toHaveLength(1);
  });

  it('uses the injected clock in youtube_comments and aligns viewer access and channel_access scoping with channel list queries (#3149)', async () => {
    let clock = new Date('2026-11-13T12:00:00Z');
    const clockedRt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null, now: () => clock })],
    });
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-view.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `viewer-${randomUUID().slice(0, 8)}@yt-view.test`, name: null });
    const scopedViewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `scoped-${randomUUID().slice(0, 8)}@yt-view.test`, name: null });
    const { orgId } = await createOrg(clockedRt, asUser(owner), `YouTube View ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer'), ($1, $3, 'viewer')", [orgId, viewer, scopedViewer]));
    const asOwner = { actor: asUser(owner), orgId };
    const asViewer = { actor: asUser(viewer), orgId };
    const asScopedViewer = { actor: asUser(scopedViewer), orgId };
    const connect = (accountId: string, name: string) => {
      const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: accountId });
      return clockedRt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        { provider: 'youtube', externalAccountId: accountId, displayName: name, scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        asOwner,
      );
    };
    const chA = (await connect(CHANNEL, 'Kênh Công Khai A')).connectionId;
    const chB = (await connect(OTHER_CHANNEL, 'Kênh Công Khai B')).connectionId;
    await admin((c) => c.query('INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, scopedViewer, chA, owner]));

    // Seed live counters expiring at 2026-11-14T08:01:00Z (Pacific midnight reset for 2026-11-13T12:00:00Z).
    const resetAt = '2026-11-14T08:01:00.000Z';
    await admin((c) =>
      c.query('UPDATE ludy_kernel.channel_connection SET comments_enabled = true, quota_reset_at = $3, quota_poll_units = 10, quota_reply_units = 50, quota_blocked_until = $3 WHERE org_id = $1 AND id = $2', [
        orgId,
        chA,
        resetAt,
      ]),
    );
    await admin((c) =>
      c.query('UPDATE ludy_kernel.channel_connection SET comments_enabled = true, quota_reset_at = $3, quota_poll_units = 5, quota_reply_units = 100 WHERE org_id = $1 AND id = $2', [
        orgId,
        chB,
        resetAt,
      ]),
    );

    // Unscoped viewer matches kernel.channel.list (sees displayName and operational usage counters for all active YouTube channels, cannot mutate).
    const listedChannels = await clockedRt.query<Array<{ id: string; displayName: string }>>('kernel.channel.list', {}, asViewer);
    expect(listedChannels.map((c) => c.displayName).sort()).toEqual(['Kênh Công Khai A', 'Kênh Công Khai B']);
    const viewerRows = await clockedRt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asViewer);
    expect(viewerRows).toHaveLength(2);
    expect(viewerRows.find((r) => r.connectionId === chA)).toMatchObject({
      displayName: 'Kênh Công Khai A',
      pollUnitsUsed: 10,
      replyUnitsUsed: 50,
      orgUnitsUsed: 165,
      orgBudget: YOUTUBE_ORG_DAILY_BUDGET_UNITS,
      resetAt,
      blockedUntil: resetAt,
    });
    await expect(clockedRt.execute('kernel.conversation.youtube_comments_set', { connectionId: chA, enabled: false }, asViewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Channel-scoped viewer sees only their permitted channel (matching social.channel.waiting and conversation.list).
    const scopedRows = await clockedRt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asScopedViewer);
    expect(scopedRows.map((r) => r.connectionId)).toEqual([chA]);
    expect(scopedRows[0]).toMatchObject({ displayName: 'Kênh Công Khai A', orgUnitsUsed: 165, orgBudget: YOUTUBE_ORG_DAILY_BUDGET_UNITS });

    // Advancing the injected clock past resetAt rolls counters and blockedUntil over without relying on wall clock or fake timers.
    clock = new Date('2026-11-14T08:01:01.000Z');
    const afterReset = await clockedRt.query<YoutubeCommentsStatus[]>('kernel.conversation.youtube_comments', {}, asViewer);
    expect(afterReset.find((r) => r.connectionId === chA)).toMatchObject({
      pollUnitsUsed: 0,
      replyUnitsUsed: 0,
      orgUnitsUsed: 0,
      blockedUntil: null,
      resetAt: '2026-11-15T08:01:00.000Z',
    });
  });

  it('rotates hide_uncertain_cursor by actually-checked items across <=25 and >25 batches, resumes uncertain page tokens, and preserves events on mid-pass quota (#2331)', async () => {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@yt-rot.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `YouTube rot ${randomUUID().slice(0, 6)}`);
    const asOwner = { actor: asUser(owner), orgId };
    const sealed = broker.seal(JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' }), { orgId, provider: 'youtube', externalAccountId: CHANNEL });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'youtube', externalAccountId: CHANNEL, displayName: 'Kênh Xoay', scopes: SCOPES, expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      asOwner,
    );
    await rt.execute('kernel.conversation.youtube_comments_set', { connectionId, enabled: true }, asOwner);

    // 25 uncertain comments across 25 distinct videos (0..23 deleted/missing on platform, 24 live on page 1 of its video).
    // Each poll spends 3 main pages + 1 heldForReview = 4 units, leaving only 4 targeted units (< 25 batch size).
    const total25 = 25;
    const videoOf = (i: number) => `vid${String(i).padStart(2, '0')}xxxxxx`.slice(0, 11);
    const idOf = (i: number) => `UgxROT${String(i).padStart(2, '0')}AAAAAAAAAAAAAAAAAAAA`;
    const events25 = Array.from({ length: total25 }, (_, i) => ({
      kind: 'comment_thread' as const,
      threadId: idOf(i),
      postId: videoOf(i),
      messageId: idOf(i),
      direction: 'in' as const,
      contact: { id: `${CUSTOMER}-${i}` },
      text: `Bình luận ${i}`,
      at: new Date(Date.now() - (total25 - i) * 1000).toISOString(),
    }));
    await worker.execute('kernel.conversation.ingest', { connectionId, events: events25 }, { actor: SYSTEM, orgId });
    await admin((c) => c.query("UPDATE ludy_kernel.conversation_message SET hide_uncertain = true, hide_uncertain_at = now() - interval '1 hour' WHERE org_id = $1 AND channel_connection_id = $2", [orgId, connectionId]));

    let pageCounter = 0;
    const checkedOrder: string[] = [];
    const fetch25: Fetch = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/youtube/v3/commentThreads') {
        const videoId = url.searchParams.get('videoId');
        const mod = url.searchParams.get('moderationStatus');
        if (videoId) {
          checkedOrder.push(videoId);
          if (videoId === videoOf(24)) {
            return new Response(JSON.stringify({
              items: [{ id: idOf(24), snippet: { videoId, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: { ...comment(idOf(24), 'Live 24', new Date().toISOString()), snippet: { ...comment(idOf(24), 'Live 24', new Date().toISOString()).snippet, moderationStatus: 'published' } } } }],
            }), { status: 200 });
          }
          // Missing from page 1 of published comments (buried on an older page) without returning 404 commentNotFound so cursor rotation is tested across all 25 rows.
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        if (mod === 'heldForReview') {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        pageCounter += 1;
        const pageMod = pageCounter % 3;
        return new Response(JSON.stringify({ items: [], ...(pageMod !== 0 ? { nextPageToken: `MP_${pageMod}` } : {}) }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const deps25 = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? new YouTubePublisher(APP, fetch25).conversations : undefined) };
    // 7 polls * 4 targeted units = 28 slots, so item 24 (the 25th row) MUST be reached and resolved without getting starved by 0..23.
    for (let pass = 0; pass < 7; pass++) {
      expect(await runConversationSync(deps25, { action: 'history', orgId, connectionId })).toBe('complete');
    }
    expect(checkedOrder).toContain(videoOf(24));
    const tailRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hidden_at: Date | null }>(
        'SELECT hide_uncertain, hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, idOf(24)],
      ),
    );
    expect(tailRow.rows[0]).toMatchObject({ hide_uncertain: false, hidden_at: null });

    // Multi-page videoId token persistence + mid-pass quota preservation across 2 polls on the remaining buried comment (0).
    await admin((c) =>
      c.query("UPDATE ludy_kernel.conversation_message SET hide_uncertain = (external_message_id = $3), hide_uncheckable = false, hide_recheck_after = NULL WHERE org_id = $1 AND channel_connection_id = $2", [orgId, connectionId, idOf(0)]),
    );
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET hide_uncertain_cursor = NULL, hide_uncertain_pages = \'{}\'::jsonb, quota_poll_units = 0, quota_blocked_until = NULL WHERE org_id = $1 AND id = $2', [orgId, connectionId]));

    const tFresh = 'UgxFRESHEVENTTTTTTTTTTTTTTTT';
    let quotaHit = false;
    const vidTokensSeen: Array<string | null> = [];
    const fetchPaged: Fetch = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/youtube/v3/commentThreads') {
        const videoId = url.searchParams.get('videoId');
        const mod = url.searchParams.get('moderationStatus');
        const pt = url.searchParams.get('pageToken');
        if (mod === 'heldForReview') return new Response(JSON.stringify({ items: [] }), { status: 200 });
        if (videoId === videoOf(0)) {
          vidTokensSeen.push(pt);
          if (!pt) {
            return new Response(JSON.stringify({ items: [], nextPageToken: 'PAGE_2_TOKEN' }), { status: 200 });
          }
          if (!quotaHit) {
            quotaHit = true;
            return new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 });
          }
          return new Response(JSON.stringify({
            items: [{ id: idOf(0), snippet: { videoId, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: { ...comment(idOf(0), 'Buried 0', new Date().toISOString()), snippet: { ...comment(idOf(0), 'Buried 0', new Date().toISOString()).snippet, moderationStatus: 'heldForReview' } } } }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          items: [{ id: tFresh, snippet: { videoId: VIDEO, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: comment(tFresh, 'Fresh on page 1', new Date().toISOString()) } }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const depsPaged = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? new YouTubePublisher(APP, fetchPaged).conversations : undefined) };
    // Poll 1: ingests tFresh, fetches video0 page 1 -> saves PAGE_2_TOKEN, then video0 page 2 hits quotaExceeded.
    // Must STILL persist tFresh, PAGE_2_TOKEN, and quota_blocked_until!
    expect(await runConversationSync(depsPaged, { action: 'history', orgId, connectionId })).toBe('complete');
    const freshRow = await admin((c) =>
      c.query('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3', [orgId, connectionId, tFresh]),
    );
    expect(freshRow.rows).toHaveLength(1);
    const connAfterQuota = await admin((c) =>
      c.query<{ quota_blocked_until: Date | null; hide_uncertain_pages: { targets?: Record<string, string> } }>(
        'SELECT quota_blocked_until, hide_uncertain_pages FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(connAfterQuota.rows[0]?.quota_blocked_until).not.toBeNull();
    expect(connAfterQuota.rows[0]?.hide_uncertain_pages?.targets?.[`video:${videoOf(0)}`]).toBe('PAGE_2_TOKEN');

    // Clear quota hold for Poll 2: resumes directly from PAGE_2_TOKEN and confirms idOf(0) hidden_at != null!
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET quota_blocked_until = NULL, quota_poll_units = 0 WHERE org_id = $1 AND id = $2', [orgId, connectionId]));
    expect(await runConversationSync(depsPaged, { action: 'history', orgId, connectionId })).toBe('complete');
    expect(vidTokensSeen).toEqual([null, 'PAGE_2_TOKEN', 'PAGE_2_TOKEN']);
    const zeroRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hidden_at: Date | null }>(
        'SELECT hide_uncertain, hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, idOf(0)],
      ),
    );
    expect(zeroRow.rows[0]?.hide_uncertain).toBe(false);
    expect(zeroRow.rows[0]?.hidden_at).not.toBeNull();

    // When main history hits quota mid-pagination (page 1 has events, page 2 throws quotaExceeded), page 1's events ARE saved
    // AND history_synced_at is preserved (NOT moved to now) so the next poll after quota reset still re-reads missed pages.
    const tPage1BeforeQuota = 'UgxPAGEONEBEFOREQUOTAAAAAAAA';
    const beforeSyncedRow = await admin((c) =>
      c.query<{ history_synced_at: Date }>(
        'SELECT history_synced_at FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    const prevSyncedAt = beforeSyncedRow.rows[0]?.history_synced_at;
    let mainPageCall = 0;
    const fetchMidPageQuota: Fetch = async (input) => {
      const url = new URL(input);
      if (url.pathname === '/youtube/v3/commentThreads') {
        mainPageCall += 1;
        if (mainPageCall === 1) {
          return new Response(
            JSON.stringify({
              items: [{ id: tPage1BeforeQuota, snippet: { videoId: VIDEO, channelId: CHANNEL, totalReplyCount: 0, topLevelComment: comment(tPage1BeforeQuota, 'Saved before p2 quota', new Date().toISOString()) } }],
              nextPageToken: 'MAIN_P2',
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } }), { status: 403 });
      }
      return new Response('{}', { status: 404 });
    };
    const depsMidQuota = { runtime: worker, broker, adapter: (p: string) => (p === 'youtube' ? new YouTubePublisher(APP, fetchMidPageQuota).conversations : undefined) };
    expect(await runConversationSync(depsMidQuota, { action: 'history', orgId, connectionId })).toBe('gap');
    const savedPage1 = await admin((c) =>
      c.query('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3', [orgId, connectionId, tPage1BeforeQuota]),
    );
    expect(savedPage1.rows).toHaveLength(1);
    const afterMidQuota = await admin((c) =>
      c.query<{ history_synced_at: Date; quota_blocked_until: Date | null }>(
        'SELECT history_synced_at, quota_blocked_until FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(afterMidQuota.rows[0]?.history_synced_at.getTime()).toBe(prevSyncedAt?.getTime());
    expect(afterMidQuota.rows[0]?.quota_blocked_until).not.toBeNull();
    // Clear the quota hold before subsequent sub-tests that exercise history_begin on this connection.
    await admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET quota_blocked_until = NULL, quota_poll_units = 0, history_next_at = NULL WHERE org_id = $1 AND id = $2', [orgId, connectionId]));

    // Erasing a customer strips their thread:<external_thread_id> target from hide_uncertain_pages (while keeping live uncertain targets),
    // and resolving top-level uncertainty reclaims video:<postId> even if a reply on the same video stays uncertain.
    const tEraseThread = 'UgxERASETHREADDDDDDDDDDDDDDD';
    const tEraseReply = `${tEraseThread}.R1111111111`;
    const tLiveVideoThread = 'UgxLIVEVIDEOTHREADDDDDDDDDDD';
    const tLiveVideoReply = `${tLiveVideoThread}.R2222222222`;
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: tEraseThread,
            postId: VIDEO,
            messageId: tEraseThread,
            direction: 'in',
            contact: { id: 'UCerasecontact1234567890' },
            text: 'Xóa tôi đi',
            at: new Date().toISOString(),
          },
          {
            kind: 'comment_thread',
            threadId: tEraseThread,
            postId: VIDEO,
            messageId: tEraseReply,
            direction: 'in',
            contact: { id: 'UCerasereply12345678901' },
            text: 'Phản hồi trong luồng sắp xóa',
            at: new Date().toISOString(),
          },
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoThread,
            direction: 'in',
            contact: { id: 'UClivecontact12345678901' },
            text: 'Còn chưa rõ',
            at: new Date().toISOString(),
          },
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoReply,
            direction: 'in',
            contact: { id: 'UClivereply123456789012' },
            text: 'Phản hồi chưa rõ trên cùng video',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    await admin((c) =>
      c.query(
        "UPDATE ludy_kernel.conversation_message SET hide_uncertain = true, hide_uncertain_at = now() - interval '1 hour' WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id IN ($3, $4, $5)",
        [orgId, connectionId, tEraseReply, tLiveVideoThread, tLiveVideoReply],
      ),
    );
    await admin((c) =>
      c.query('UPDATE ludy_kernel.channel_connection SET hide_uncertain_pages = $1::jsonb WHERE org_id = $2 AND id = $3', [
        JSON.stringify({ targets: { [`thread:${tEraseThread}`]: 'R_TOK', [`video:${VIDEO}`]: 'V_TOK' } }),
        orgId,
        connectionId,
      ]),
    );
    const eraseConv = await admin((c) =>
      c.query<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [orgId, connectionId, tEraseThread]),
    );
    const mfaErase = { type: 'user' as const, userId: owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.conversation.erase_contact', { conversationId: eraseConv.rows[0]!.id, confirm: true }, { actor: mfaErase, orgId, idempotencyKey: randomUUID() });
    const afterErase = await admin((c) =>
      c.query<{ hide_uncertain_pages: { targets?: Record<string, string> } }>(
        'SELECT hide_uncertain_pages FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(afterErase.rows[0]?.hide_uncertain_pages?.targets?.[`thread:${tEraseThread}`]).toBeUndefined();
    expect(afterErase.rows[0]?.hide_uncertain_pages?.targets?.[`video:${VIDEO}`]).toBe('V_TOK');

    // Stale history_record carrying an already-erased thread:<id> cannot re-introduce it into hide_uncertain_pages,
    // and once top-level tLiveVideoThread is no longer hide_uncertain, history_begin reclaims video:${VIDEO} even while tLiveVideoReply remains hide_uncertain.
    await worker.execute(
      'kernel.conversation.history_record',
      {
        connectionId,
        complete: true,
        gapFrom: null,
        gapTo: null,
        uncertain: { pages: { targets: { [`thread:${tEraseThread}`]: 'STALE_R_TOK', [`video:${VIDEO}`]: 'V_TOK' } } },
      },
      { actor: SYSTEM, orgId },
    );
    const afterStaleRecord = await admin((c) =>
      c.query<{ hide_uncertain_pages: { targets?: Record<string, string> } }>(
        'SELECT hide_uncertain_pages FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(afterStaleRecord.rows[0]?.hide_uncertain_pages?.targets?.[`thread:${tEraseThread}`]).toBeUndefined();
    expect(afterStaleRecord.rows[0]?.hide_uncertain_pages?.targets?.[`video:${VIDEO}`]).toBe('V_TOK');

    await admin((c) =>
      c.query('UPDATE ludy_kernel.conversation_message SET hide_uncertain = false WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3', [orgId, connectionId, tLiveVideoThread]),
    );
    await worker.execute('kernel.conversation.history_begin', { connectionId }, { actor: SYSTEM, orgId });
    const afterReclaim = await admin((c) =>
      c.query<{ hide_uncertain_pages: { targets?: Record<string, string> } }>(
        'SELECT hide_uncertain_pages FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(afterReclaim.rows[0]?.hide_uncertain_pages?.targets?.[`video:${VIDEO}`]).toBeUndefined();

    // Deferred-only reply with existingOnly: true never resurrects an erased thread or creates an orphan identity,
    // and observed hiddenOnly events skip unknown/settled rows while settling active hide_uncertain rows.
    const existingOnlyRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: tEraseThread,
            postId: VIDEO,
            messageId: `${tEraseThread}.R9999999999`,
            direction: 'in',
            contact: { id: 'UCerasedcocommenter99999', name: 'Người bình luận khác' },
            text: 'Bình luận mới trong luồng đã xóa',
            at: new Date().toISOString(),
            existingOnly: true,
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    expect(existingOnlyRes).toMatchObject({ stored: 0, ignored: 1 });
    const resurrected = await admin((c) =>
      c.query('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [orgId, connectionId, tEraseThread]),
    );
    expect(resurrected.rows).toHaveLength(0);
    const createdCocommenter = await admin((c) =>
      c.query("SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND provider = 'youtube' AND external_user_id = 'UCerasedcocommenter99999'", [orgId]),
    );
    expect(createdCocommenter.rows).toHaveLength(0);

    const newerSameStateSyncAt = new Date(Date.now() + 60_000).toISOString();
    const olderStaleSyncAt = new Date(Date.now() + 30_000).toISOString();
    const hiddenBatchRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId,
        observedAt: newerSameStateSyncAt,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'UgxUNKNOWNSIBLINGGGGGGGGGGGG',
            postId: VIDEO,
            messageId: 'UgxUNKNOWNSIBLINGGGGGGGGGGGG',
            direction: 'in',
            contact: { id: 'UCunknownsibling12345678' },
            text: 'x',
            at: new Date().toISOString(),
            hidden: false,
            hiddenOnly: true,
          },
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoThread,
            direction: 'in',
            contact: { id: 'UClivecontact12345678901' },
            text: 'Còn chưa rõ',
            at: new Date().toISOString(),
            hidden: false,
            hiddenOnly: true,
          },
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoReply,
            direction: 'in',
            contact: { id: 'UClivereply123456789012' },
            text: 'Phản hồi chưa rõ trên cùng video',
            at: new Date().toISOString(),
            hidden: true,
            hiddenOnly: true,
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    expect(hiddenBatchRes).toMatchObject({ stored: 0, duplicates: 2, ignored: 1 });
    // Even though tLiveVideoThread was already visible and settled, newerSameStateSyncAt updated hide_observed_at,
    // so an older delayed sync claiming hidden: true cannot revert it.
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId,
        observedAt: olderStaleSyncAt,
        events: [
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoThread,
            direction: 'in',
            contact: { id: 'UClivecontact12345678901' },
            text: 'Còn chưa rõ',
            at: new Date().toISOString(),
            hidden: true,
            hiddenOnly: true,
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    const liveTopRow = await admin((c) =>
      c.query<{ hidden_at: Date | null }>(
        'SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tLiveVideoThread],
      ),
    );
    expect(liveTopRow.rows[0]?.hidden_at).toBeNull();
    const settledReplyRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hidden_at: Date | null }>(
        'SELECT hide_uncertain, hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tLiveVideoReply],
      ),
    );
    expect(settledReplyRow.rows[0]?.hide_uncertain).toBe(false);
    expect(settledReplyRow.rows[0]?.hidden_at).not.toBeNull();

    // Duplicate full-event batch advances hide_observed_at too, and stale expectedPagesVersion merges rather than dropping newer deferredThreads.
    const fullSyncAt = new Date(Date.now() + 90_000).toISOString();
    const olderAfterFullSyncAt = new Date(Date.now() + 75_000).toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId,
        observedAt: fullSyncAt,
        events: [
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoThread,
            direction: 'in',
            contact: { id: 'UClivecontact12345678901' },
            text: 'Còn chưa rõ',
            at: new Date().toISOString(),
            hidden: false,
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId,
        observedAt: olderAfterFullSyncAt,
        events: [
          {
            kind: 'comment_thread',
            threadId: tLiveVideoThread,
            postId: VIDEO,
            messageId: tLiveVideoThread,
            direction: 'in',
            contact: { id: 'UClivecontact12345678901' },
            text: 'Còn chưa rõ',
            at: new Date().toISOString(),
            hidden: true,
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    const afterFullSyncRow = await admin((c) =>
      c.query<{ hidden_at: Date | null }>(
        'SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tLiveVideoThread],
      ),
    );
    expect(afterFullSyncRow.rows[0]?.hidden_at).toBeNull();

    const newerBegin = await worker.execute<{ uncertainPagesVersion?: string }>('kernel.conversation.history_begin', { connectionId }, { actor: SYSTEM, orgId });
    await worker.execute(
      'kernel.conversation.history_record',
      {
        connectionId,
        complete: true,
        gapFrom: null,
        gapTo: null,
        uncertain: {
          expectedPagesVersion: newerBegin.uncertainPagesVersion,
          pages: { deferredThreads: [{ id: tLiveVideoThread, videoId: VIDEO, since: new Date().toISOString(), pageToken: 'REPLIES_PAGE_2' }] },
        },
      },
      { actor: SYSTEM, orgId },
    );
    await worker.execute(
      'kernel.conversation.history_record',
      {
        connectionId,
        complete: true,
        gapFrom: null,
        gapTo: null,
        uncertain: {
          expectedPagesVersion: 'stale-version-mismatch',
          pages: {},
        },
      },
      { actor: SYSTEM, orgId },
    );
    const mergedPages = await admin((c) =>
      c.query<{ hide_uncertain_pages: { deferredThreads?: Array<{ id: string; pageToken?: string }> } }>(
        'SELECT hide_uncertain_pages FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
        [orgId, connectionId],
      ),
    );
    expect(mergedPages.rows[0]?.hide_uncertain_pages?.deferredThreads?.map((d) => d.id)).toEqual([tLiveVideoThread]);
    // The reply page a thread stopped at (#3143) is stored with it, so the next poll continues from there.
    expect(mergedPages.rows[0]?.hide_uncertain_pages?.deferredThreads?.[0]?.pageToken).toBe('REPLIES_PAGE_2');

    // uncheckableTargets keeps hide_uncertain = true and hidden_at unchanged, scopes permanent vs 24h backoff strictly
    // to polled messageIds at checkedAt, and skips newer hide attempts started after checkedAt.
    const tDeadVidThread = 'UgxDEADVIDEOTHREADDDDDDDDDDD';
    const tNewerOnSameVid = 'UgxNEWERSAMEVIDEODDDDDDDDDDD';
    const tTempOffThread = 'UgxTEMPOFFTHREADDDDDDDDDDDDD';
    const DEAD_VIDEO = 'dEaDvIdEo01';
    const TEMP_VIDEO = 'tEmPvIdEo02';
    const beforeCheckedAt = new Date(Date.now() - 10_000).toISOString();
    const afterCheckedAt = new Date(Date.now() + 10_000).toISOString();
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: tDeadVidThread,
            postId: DEAD_VIDEO,
            messageId: tDeadVidThread,
            direction: 'in',
            contact: { id: 'UCdeadvideo1234567890123' },
            text: 'Video sắp xóa',
            at: new Date().toISOString(),
          },
          {
            kind: 'comment_thread',
            threadId: tNewerOnSameVid,
            postId: DEAD_VIDEO,
            messageId: tNewerOnSameVid,
            direction: 'in',
            contact: { id: 'UCnewersamevid1234567890' },
            text: 'Bình luận mới hơn trên cùng video',
            at: new Date().toISOString(),
          },
          {
            kind: 'comment_thread',
            threadId: tTempOffThread,
            postId: TEMP_VIDEO,
            messageId: tTempOffThread,
            direction: 'in',
            contact: { id: 'UCtempoff123456789012345' },
            text: 'Bình luận tạm tắt',
            at: new Date().toISOString(),
          },
        ],
      },
      { actor: SYSTEM, orgId },
    );
    await admin((c) =>
      c.query(
        'UPDATE ludy_kernel.conversation_message SET hide_uncertain = true, hide_uncertain_at = $3 WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id IN ($4, $5)',
        [orgId, connectionId, beforeCheckedAt, tDeadVidThread, tTempOffThread],
      ),
    );
    await admin((c) =>
      c.query(
        'UPDATE ludy_kernel.conversation_message SET hide_uncertain = true, hide_uncertain_at = $3 WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $4',
        [orgId, connectionId, afterCheckedAt, tNewerOnSameVid],
      ),
    );
    await worker.execute(
      'kernel.conversation.history_record',
      {
        connectionId,
        complete: true,
        gapFrom: null,
        gapTo: null,
        uncertain: {
          checkedAt: new Date().toISOString(),
          uncheckableTargets: [
            { target: `video:${DEAD_VIDEO}`, messageIds: [tDeadVidThread, tNewerOnSameVid], permanent: true },
            { target: `video:${TEMP_VIDEO}`, messageIds: [tTempOffThread], permanent: false },
          ],
        },
      },
      { actor: SYSTEM, orgId },
    );
    const deadRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hide_uncheckable: boolean; hidden_at: Date | null }>(
        'SELECT hide_uncertain, hide_uncheckable, hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tDeadVidThread],
      ),
    );
    expect(deadRow.rows[0]).toMatchObject({ hide_uncertain: true, hide_uncheckable: true, hidden_at: null });
    const newerRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hide_uncheckable: boolean }>(
        'SELECT hide_uncertain, hide_uncheckable FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tNewerOnSameVid],
      ),
    );
    expect(newerRow.rows[0]).toMatchObject({ hide_uncertain: true, hide_uncheckable: false });
    const tempRow = await admin((c) =>
      c.query<{ hide_uncertain: boolean; hide_uncheckable: boolean; hide_recheck_after: Date | null }>(
        'SELECT hide_uncertain, hide_uncheckable, hide_recheck_after FROM ludy_kernel.conversation_message WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = $3',
        [orgId, connectionId, tTempOffThread],
      ),
    );
    expect(tempRow.rows[0]?.hide_uncertain).toBe(true);
    expect(tempRow.rows[0]?.hide_uncheckable).toBe(false);
    expect(tempRow.rows[0]?.hide_recheck_after).not.toBeNull();
    const afterUncheckableBegin = await worker.execute<{ uncertainComments?: Array<{ messageId: string }> }>('kernel.conversation.history_begin', { connectionId }, { actor: SYSTEM, orgId });
    const nextIds = (afterUncheckableBegin.uncertainComments ?? []).map((u) => u.messageId);
    expect(nextIds).not.toContain(tDeadVidThread);
    expect(nextIds).not.toContain(tTempOffThread);
    expect(nextIds).toContain(tNewerOnSameVid);
  });
});
