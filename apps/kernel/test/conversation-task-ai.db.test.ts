// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 HTTP RPC integration tests for Dy's conversation follow-up task title suggestion (#6577):
// - conversations/suggestTaskTitle wired to memberMeter ('conversations.task_title_suggest') & Postgres RLS
// - auto_draft = false -> ai: 'off' without sending thread messages to the model
// - global/org/module kill switch -> ai: 'stopped', exhausted budget -> ai: 'budget'
// - RLS: member without kernel.conversation.direct.read cannot read DM or leak DM text into prompt (404)
// - viewer refused (403); outsider cross-org refused (404)
// - kernel.conversation.task_title_audit stores IDs and counts only (zero customer text or suggested title)
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { InboxReader } from '@ludy/agent';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import type { ConversationEvent, ConversationTaskTitleSuggestOutput } from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-conversation-task-title-0123';
const ISSUER = 'ludy-auth';
const SUITE = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.conversations.task_title' };

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

const makeAccount = (name: string): Account => ({
  subject: randomUUID(),
  email: `${name}@task-title.test`,
  session: randomUUID(),
  userId: '',
});

SUITE('Dy conversation task title suggestion over HTTP API on PostgreSQL 17 (#6577)', () => {
  const dbName = `ludy_test_conv_task_title_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let worker: Runtime;
  let fakeAiServer: ReturnType<typeof createServer>;
  let appOn: ReturnType<typeof createHttpApp>;
  let appOff: ReturnType<typeof createHttpApp>;

  const aiPrompts: string[] = [];
  let nextReplyJson = JSON.stringify({ title: 'Gửi báo giá 50 áo đồng phục cho khách' });

  const owner = makeAccount('owner');
  const desk = makeAccount('desk');
  const lan = makeAccount('lan');
  const viewer = makeAccount('viewer');
  const outsider = makeAccount('outsider');

  let org = { slug: '', orgId: '', connectionId: '' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };

  async function rows<T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  }

  async function tokenFor(who: Account) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    app: ReturnType<typeof createHttpApp>,
    path: string,
    who: Account,
    input: unknown,
    options: { slug?: string | null } = {},
  ) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'content-type': 'application/json',
        ...(slug ? { 'x-ludy-org': slug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  let tick = 0;
  const event = (kind: ConversationEvent['kind'], threadId: string, text: string): ConversationEvent => ({
    kind,
    threadId,
    ...(kind === 'comment_thread' ? { postId: 'post-1' } : {}),
    messageId: `m-${threadId}-${tick++}`,
    direction: 'in',
    contact: { id: `u-${threadId}`, name: `Khách ${threadId}` },
    text,
    at: new Date(Date.now() - 120_000 + tick * 1000).toISOString(),
  });

  const ingest = (events: ConversationEvent[]) =>
    worker.execute('kernel.conversation.ingest', { connectionId: org.connectionId, events }, { actor: SYSTEM, orgId: org.orgId });

  const threadOf = async (external: string) =>
    (await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [org.orgId, external]))[0]!.id;

  beforeAll(async () => {
    fakeAiServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        aiPrompts.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-task-title-db-test',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'test-model',
            choices: [{ index: 0, message: { role: 'assistant', content: nextReplyJson }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 70, completion_tokens: 20, total_tokens: 90 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => fakeAiServer.listen(0, '127.0.0.1', resolve));
    const addr = fakeAiServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = urlFor('ludy_app', 'test-app-pw');
    const workerUrl = urlFor('ludy_worker', 'test-worker-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    db = createDb(pool);
    const registry = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    const price = { inputPerMTok: '1.00', outputPerMTok: '2.00' };
    const reader = new InboxReader({
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-key',
      model: 'test-model',
      maxRetries: 0,
    });

    appOn = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: true,
      conversationReader: reader,
      aiMeter: (actor) => memberMeter(runtime, actor, { price }),
      aiPrice: price,
    });
    appOff = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });

    for (const who of [owner, desk, lan, viewer, outsider]) {
      const me = await rpc(appOn, 'me/get', who, undefined, { slug: null });
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }

    const created = await rpc(appOn, 'org/create', owner, { name: 'Hộp thư Tạo việc AI', idempotencyKey: randomUUID() }, { slug: null });
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId), connectionId: randomUUID() };

    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')", [
      org.orgId,
      desk.userId,
      lan.userId,
      viewer.userId,
    ]);
    await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)", [
      org.orgId,
      desk.userId,
      owner.userId,
    ]);
    await rows(
      "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Fanpage Hoa Mai', $4)",
      [org.orgId, org.connectionId, `acct-${randomUUID().slice(0, 8)}`, owner.userId],
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fakeAiServer?.close(() => resolve()));
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('suggests metered task title under RLS, enforces AI off/kill-switch/budget, and audits IDs and counts only', async () => {
    await ingest([
      event('direct', 'dm-secret', 'Bí mật DM: Khách muốn đặt 50 áo đồng phục gấp vào thứ Sáu.'),
      event('comment_thread', 'cm-public', 'Bình luận: Shop còn mẫu áo màu xanh không ạ?'),
    ]);
    const dmId = await threadOf('dm-secret');
    const commentId = await threadOf('cm-public');

    // 1. RLS & RBAC: member without direct.read (lan) gets 404 on DM and NEVER leaks DM body into AI prompt.
    const promptsBeforeRls = aiPrompts.length;
    expect((await rpc(appOn, 'conversations/suggestTaskTitle', lan, { conversationId: dmId })).status).toBe(404);
    expect(aiPrompts.length).toBe(promptsBeforeRls);
    // Viewer and outsider are refused (403); outsider in own org gets 404.
    expect((await rpc(appOn, 'conversations/suggestTaskTitle', viewer, { conversationId: commentId })).status).toBe(403);
    expect((await rpc(appOn, 'conversations/suggestTaskTitle', outsider, { conversationId: commentId })).status).toBe(403);
    const otherCreated = await rpc(appOn, 'org/create', outsider, { name: 'Tổ chức khác', idempotencyKey: randomUUID() }, { slug: null });
    expect(otherCreated.status).toBe(200);
    expect((await rpc(appOn, 'conversations/suggestTaskTitle', outsider, { conversationId: commentId }, { slug: String(otherCreated.body?.slug) })).status).toBe(404);

    // 2. AI off (appOff) returns ai: 'off', title: null without calling model.
    const offRes = await rpc(appOff, 'conversations/suggestTaskTitle', desk, { conversationId: dmId });
    expect(offRes.status).toBe(200);
    expect(offRes.body).toEqual({ ai: 'off', title: null, tainted: true });
    expect(aiPrompts.length).toBe(promptsBeforeRls);

    // 3. Happy path for desk.agent on DM: metered under conversations.task_title_suggest (module 'conversation').
    nextReplyJson = JSON.stringify({ title: 'Báo giá 50 áo đồng phục gấp trước thứ Sáu' });
    const okRes = await rpc(appOn, 'conversations/suggestTaskTitle', desk, { conversationId: dmId });
    expect(okRes.status).toBe(200);
    expect(okRes.body as ConversationTaskTitleSuggestOutput).toEqual({
      ai: 'ok',
      title: 'Báo giá 50 áo đồng phục gấp trước thứ Sáu',
      tainted: true,
    });
    expect(aiPrompts.at(-1)).toContain('Bí mật DM');

    const usageRows = await rows<{ feature: string; module: string; input_tokens: number; output_tokens: number }>(
      "SELECT feature, module, input_tokens, output_tokens FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' AND feature = 'conversations.task_title_suggest'",
      [org.orgId],
    );
    expect(usageRows).toEqual([{ feature: 'conversations.task_title_suggest', module: 'conversation', input_tokens: 70, output_tokens: 20 }]);

    // 4. Member without direct.read (lan) CAN suggest on public comment_thread, and prompt contains ONLY comment text.
    nextReplyJson = JSON.stringify({ title: 'Kiểm tra tồn kho áo màu xanh trả lời khách' });
    const commentRes = await rpc(appOn, 'conversations/suggestTaskTitle', lan, { conversationId: commentId });
    expect(commentRes.status).toBe(200);
    expect(commentRes.body).toEqual({
      ai: 'ok',
      title: 'Kiểm tra tồn kho áo màu xanh trả lời khách',
      tainted: true,
    });
    expect(aiPrompts.at(-1)).not.toContain('Bí mật DM');

    // 5. auto_draft = false -> ai: 'off' without sending messages to model.
    const promptsBeforeAutoDraftOff = aiPrompts.length;
    await rows(
      'INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false) ON CONFLICT (org_id) DO UPDATE SET auto_draft = false',
      [org.orgId],
    );
    const autoDraftOff = await rpc(appOn, 'conversations/suggestTaskTitle', owner, { conversationId: dmId });
    expect(autoDraftOff.status).toBe(200);
    expect(autoDraftOff.body).toEqual({ ai: 'off', title: null, tainted: true });
    expect(aiPrompts.length).toBe(promptsBeforeAutoDraftOff);
    await rows('UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1', [org.orgId]);

    // 6. Module kill switch ('conversations') -> ai: 'stopped' without calling model.
    const ksId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.kill_switch (id, org_id, scope, target, reason, engaged_by) VALUES ($1, $2, 'module', 'conversations', 'test stop', $3)",
      [ksId, org.orgId, owner.userId],
    );
    const stoppedRes = await rpc(appOn, 'conversations/suggestTaskTitle', owner, { conversationId: dmId });
    expect(stoppedRes.status).toBe(200);
    expect(stoppedRes.body).toEqual({ ai: 'stopped', title: null, tainted: true });
    expect(aiPrompts.length).toBe(promptsBeforeAutoDraftOff);
    await rows('UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $3 AND id = $1', [
      ksId,
      owner.userId,
      org.orgId,
    ]);

    // 7. Exhausted budget -> ai: 'budget' without calling model.
    await rows(
      "INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by) VALUES ($1, 'module', 'conversation', 0, true, $2)",
      [org.orgId, owner.userId],
    );
    const budgetRes = await rpc(appOn, 'conversations/suggestTaskTitle', owner, { conversationId: dmId });
    expect(budgetRes.status).toBe(200);
    expect(budgetRes.body).toEqual({ ai: 'budget', title: null, tainted: true });
    expect(aiPrompts.length).toBe(promptsBeforeAutoDraftOff);

    // 8. Audit rows contain ONLY IDs, states, and counts (zero customer message text or suggested title).
    const auditRows = await rows<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.task_title_audit' AND outcome = 'ok' ORDER BY id ASC",
      [org.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(5);
    for (const row of auditRows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('Bí mật DM');
      expect(serialized).not.toContain('áo đồng phục');
      expect(serialized).not.toContain('màu xanh');
      expect(serialized).not.toContain('Báo giá 50 áo');
    }
  });
});
