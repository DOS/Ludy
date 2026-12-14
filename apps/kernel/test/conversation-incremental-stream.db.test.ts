// SPDX-License-Identifier: AGPL-3.0-only
// Incremental open-thread polling (`afterSeq`) and scope-filtered `conversation` SSE stream hints (#8202), on real PostgreSQL 17:
//   - `kernel.conversation.get` with `afterSeq` returns only messages with `seq > afterSeq` via `conversation_message_seq_uq`,
//     preserves thread metadata, notes, draft, and saved-reply suggestions (even on empty deltas), enforces tenancy and
//     direct-read/channel_access rules, and returns 404 for erased conversations.
//   - Conversation writes (conversation, message, note, draft, attachment -> stored, composing, erase/delete) emit
//     bounded `<org> conversation <id> ~<pub|priv>:<channel>` notifications on `ludy_stream` with zero PII.
//   - End-to-end `/api/stream` delivers `{ type: 'conversation', id }` ONLY to authorized members of the same org
//     (respecting `kernel.conversation.direct.read` and `channel_access`), never leaking private DMs or restricted
//     channels or cross-org hints, and `kernel.stream.check` mirrors `ludy_kernel.conversation_access(..., false)`.
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { STREAM_HINT_MANY_ID, type ConversationDetail, type ConversationEvent } from '@ludy/kernel-contract';
import { LocalDiskStore, Runtime } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp, type StreamDeps } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { StreamHub, createDbTicketStore, createPgNotificationSource, parseHint } from '../src/stream.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'conv-stream-8202-test-secret-0123456789-abcdefghij';
const ISSUER = 'http://localhost:9999';
const DONE = 'conv-stream-8202:done';
const SYSTEM = { type: 'system' as const, component: 'conversations' };
const suite = ADMIN ? describe : describe.skip;

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

suite('incremental conversation.get (afterSeq) and conversation stream hints (#8202)', () => {
  const dbName = `ludy_test_conv_stream_8202_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let worker: Runtime;
  let hub: StreamHub;
  let app: ReturnType<typeof createHttpApp>;
  let orgA = '';
  let slugA = '';
  let orgB = '';
  let slugB = '';
  let ch1 = '';
  let ch2 = '';
  let chB = '';
  const accounts = new Map<string, { subject: string; email: string; session: string }>();
  const userIds = new Map<string, string>();
  let tick = 0;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function token(name: string, mfa = false) {
    let who = accounts.get(name);
    if (!who) {
      who = { subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@conv8202.test`, session: randomUUID() };
      accounts.set(name, who);
    }
    const now = Math.floor(Date.now() / 1000);
    const extra = mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : { aal: 'aal1' };
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, is_anonymous: false, ...extra })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, name: string, input: unknown, org: string | null, mfa = false) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(name, mfa)}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json()) as { json?: Record<string, unknown> };
    return { status: response.status, body: (body.json ?? body) as Record<string, unknown> };
  }

  function actorOf(name: string, mfa = false) {
    return {
      type: 'user' as const,
      userId: userIds.get(name) as string,
      aal: (mfa ? 'aal2' : 'aal1') as 'aal1' | 'aal2',
      sessionId: accounts.get(name)?.session as string,
      mfaAt: mfa ? Math.floor(Date.now() / 1000) : null,
    };
  }

  async function join(slug: string, owner: string, name: string, role: 'admin' | 'member' | 'viewer') {
    await token(name);
    const invited = await rpc('org/invite', owner, { email: accounts.get(name)?.email, role }, slug, true);
    expect(invited.status).toBe(200);
    const accepted = await rpc('invites/accept', name, { token: String(invited.body.acceptPath).split('#')[1] }, null);
    expect(accepted.status).toBe(200);
    userIds.set(name, String((await rpc('me/get', name, undefined, null)).body.userId));
  }

  async function streamFor(name: string, slug: string) {
    const issued = await app.request('/api/stream/tickets', {
      method: 'POST',
      headers: { authorization: `Bearer ${await token(name)}`, 'x-ludy-org': slug },
    });
    expect(issued.status).toBe(200);
    const { ticket } = (await issued.json()) as { ticket: string };
    const response = await app.request(`/api/stream?ticket=${ticket}`, { headers: { 'x-forwarded-for': '198.51.100.1' } });
    expect(response.status).toBe(200);
    const events: SseEvent[] = [];
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const lines = block.split('\n');
            const event = lines.find((l) => l.startsWith('event: '))?.slice(7);
            const data = lines.find((l) => l.startsWith('data: '))?.slice(6);
            if (event && data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
          }
        }
      } catch {
        // cancelled
      }
    })();
    const waitFor = async (predicate: (e: SseEvent[]) => boolean, ms: number) => {
      const until = Date.now() + ms;
      while (!predicate(events)) {
        if (Date.now() > until) throw new Error(`timed out; events: ${JSON.stringify(events)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitFor((e) => e.some((x) => x.event === 'ready'), 5_000);
    return { events, waitFor, cancel: () => reader.cancel().catch(() => {}) };
  }

  async function hintsOf(action: () => Promise<unknown>): Promise<string[]> {
    const listener = new pg.Client({ connectionString: adminUrl });
    await listener.connect();
    const payloads: string[] = [];
    let done: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    listener.on('notification', (m) => {
      if (m.channel !== 'ludy_stream' || !m.payload) return;
      if (m.payload === DONE) done();
      else payloads.push(m.payload);
    });
    await listener.query('LISTEN ludy_stream');
    try {
      await action();
      await admin((c) => c.query(`SELECT pg_catalog.pg_notify('ludy_stream', $1)`, [DONE]));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        finished,
        new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out; ${payloads.length} payloads`)), 10_000))),
      ]).finally(() => clearTimeout(timer));
      return payloads;
    } finally {
      await listener.end();
    }
  }

  const event = (kind: ConversationEvent['kind'], threadId: string, text: string, name = `Khách ${threadId}`): ConversationEvent => ({
    kind,
    threadId,
    ...(kind === 'comment_thread' ? { postId: 'post-1' } : {}),
    messageId: `m-${threadId}-${tick++}`,
    direction: 'in',
    contact: { id: `u-${threadId}`, name },
    text,
    at: new Date(Date.now() - 600_000 + tick * 1000).toISOString(),
  });

  const ingest = (orgId: string, connectionId: string, events: ConversationEvent[]) =>
    worker.execute('kernel.conversation.ingest', { connectionId, events }, { actor: SYSTEM, orgId });

  const threadOf = async (orgId: string, external: string) =>
    (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, external]))).rows[0]!.id;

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
    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    appUrl = appU.toString();
    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';
    pool = createPool({ connectionString: appUrl, max: 8 });
    workerPool = createPool({ connectionString: workerU.toString(), max: 4 });
    const db = createDb(pool);
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      TRUSTED_PROXY_HOPS: '1',
    });
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    hub = new StreamHub(createPgNotificationSource({ connectionString: appUrl }));
    hub.start();
    const stream: StreamDeps = {
      hub,
      tickets: createDbTicketStore(pool),
      slots: new ConcurrencyLimiter({ total: 50, perKey: 10 }),
      recheckSeconds: 1,
    };
    app = createHttpApp({
      config,
      runtime,
      store: new LocalDiskStore(joinPath(tmpdir(), dbName)),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      rateLimiter: null,
      stream,
    });
    const until = Date.now() + 10_000;
    while (!hub.ready) {
      if (Date.now() > until) throw new Error('the stream listener did not start');
      await new Promise((r) => setTimeout(r, 25));
    }

    const createdA = await rpc('org/create', 'ownerA', { name: `OrgA ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() }, null);
    expect(createdA.status).toBe(200);
    slugA = String(createdA.body.slug);
    orgA = String(createdA.body.orgId);
    userIds.set('ownerA', String((await rpc('me/get', 'ownerA', undefined, null)).body.userId));

    const createdB = await rpc('org/create', 'ownerB', { name: `OrgB ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() }, null);
    expect(createdB.status).toBe(200);
    slugB = String(createdB.body.slug);
    orgB = String(createdB.body.orgId);
    userIds.set('ownerB', String((await rpc('me/get', 'ownerB', undefined, null)).body.userId));

    // Members in Org A: commentsOnly (member without direct.read), desk (member with desk.agent), ch1Only (desk.agent limited to ch1), viewer.
    await join(slugA, 'ownerA', 'commentsOnly', 'member');
    await join(slugA, 'ownerA', 'desk', 'member');
    await join(slugA, 'ownerA', 'ch1Only', 'member');
    await join(slugA, 'ownerA', 'viewer', 'viewer');

    ch1 = randomUUID();
    ch2 = randomUUID();
    chB = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox', 'acct-ch1', 'Kênh 1', $3),
                ($1, $4, 'sandbox', 'acct-ch2', 'Kênh 2', $3),
                ($5, $6, 'sandbox', 'acct-chB', 'Kênh B', $7)`,
        [orgA, ch1, userIds.get('ownerA'), ch2, orgB, chB, userIds.get('ownerB')],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
         VALUES ($1, $2, 'desk.agent', $4), ($1, $3, 'desk.agent', $4)`,
        [orgA, userIds.get('desk'), userIds.get('ch1Only'), userIds.get('ownerA')],
      );
      await c.query(
        `INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by)
         VALUES ($1, $2, $3, $4)`,
        [orgA, userIds.get('ch1Only'), ch1, userIds.get('ownerA')],
      );
    });
  }, 300_000);

  afterAll(async () => {
    await hub?.stop();
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns only messages with seq > afterSeq, keeps metadata/notes/suggestions accurate, uses conversation_message_seq_uq, and enforces tenancy/RLS', async () => {
    // Seed a saved reply that matches "phí ship" so we verify suggestions survive empty incremental deltas.
    await runtime.execute(
      'kernel.conversation.saved_reply_create',
      { title: 'Phí giao hàng', body: 'Phí giao hàng nội thành 25k', keywords: ['ship'] },
      { actor: actorOf('ownerA'), orgId: orgA },
    );
    await ingest(orgA, ch1, [
      event('direct', 'inc-1', 'Cho em hỏi giá áo'),
      event('direct', 'inc-1', 'Phí ship bao nhiêu ạ?'),
    ]);
    const convId = await threadOf(orgA, 'inc-1');

    // Full read (afterSeq omitted) returns both messages in ascending seq order.
    const full = await runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: actorOf('ownerA'), orgId: orgA });
    expect(full.messages.map((m) => m.seq)).toEqual([1, 2]);
    expect(full.suggestions.map((s) => s.title)).toEqual(['Phí giao hàng']);

    // Incremental read after seq 2 with no new messages returns empty messages delta, but still reflects fresh status/notes/suggestions.
    await runtime.execute('kernel.conversation.assign', { conversationId: convId, assigneeUserId: userIds.get('desk') }, { actor: actorOf('ownerA'), orgId: orgA });
    await runtime.execute('kernel.conversation.note', { conversationId: convId, body: 'Khách hỏi phí ship' }, { actor: actorOf('ownerA'), orgId: orgA });
    const emptyDelta = await runtime.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: convId, afterSeq: 2 },
      { actor: actorOf('ownerA'), orgId: orgA },
    );
    expect(emptyDelta.messages).toEqual([]);
    expect(emptyDelta.conversation.assigneeUserId).toBe(userIds.get('desk'));
    expect(emptyDelta.conversation.lastSeq).toBe(2);
    expect(emptyDelta.notes.map((n) => n.body)).toEqual(['Khách hỏi phí ship']);
    expect(emptyDelta.suggestions.map((s) => s.title)).toEqual(['Phí giao hàng']);

    // New message arrives (seq 3): afterSeq=2 returns ONLY seq 3.
    await ingest(orgA, ch1, [event('direct', 'inc-1', 'Mình ở Quận 1')]);
    const delta3 = await runtime.query<ConversationDetail>(
      'kernel.conversation.get',
      { conversationId: convId, afterSeq: 2 },
      { actor: actorOf('ownerA'), orgId: orgA },
    );
    expect(delta3.messages.map((m) => m.seq)).toEqual([3]);
    expect(delta3.messages[0]?.body).toBe('Mình ở Quận 1');
    expect(delta3.conversation.lastSeq).toBe(3);

    // Tenancy and direct-read authorization apply identically with afterSeq.
    await expect(
      runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId, afterSeq: 1 }, { actor: actorOf('ownerB'), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId, afterSeq: 1 }, { actor: actorOf('commentsOnly'), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });

    // EXPLAIN confirms the afterSeq message query uses conversation_message_seq_uq (no sequential scan).
    const plan = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL enable_seqscan = off');
        const { rows } = await c.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT id, seq FROM ludy_kernel.conversation_message
           WHERE org_id = $1 AND conversation_id = $2 AND seq > $3
           ORDER BY seq DESC LIMIT 500`,
          [orgA, convId, 2],
        );
        return rows.map((r) => r['QUERY PLAN']).join('\n');
      } finally {
        await c.query('ROLLBACK');
      }
    });
    expect(plan).toContain('conversation_message_seq_uq');

    // Out-of-int4-range afterSeq is rejected at input validation (never reaches PG integer overflow).
    await expect(
      runtime.query<ConversationDetail>(
        'kernel.conversation.get',
        { conversationId: convId, afterSeq: 2_147_483_648 },
        { actor: actorOf('ownerA'), orgId: orgA },
      ),
    ).rejects.toThrow();

    // Erased conversation returns 404 even when afterSeq is passed.
    await runtime.execute(
      'kernel.conversation.erase_contact',
      { conversationId: convId, confirm: true },
      { actor: actorOf('ownerA', true), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await expect(
      runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId, afterSeq: 2 }, { actor: actorOf('ownerA'), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('mirrors ludy_kernel.conversation_access(..., false) in kernel.stream.check for every role and channel scope', async () => {
    await ingest(orgA, ch1, [event('comment_thread', 'scope-pub-1', 'Comment ch1'), event('direct', 'scope-priv-1', 'DM ch1')]);
    await ingest(orgA, ch2, [event('comment_thread', 'scope-pub-2', 'Comment ch2'), event('direct', 'scope-priv-2', 'DM ch2')]);
    const threads = [
      { id: await threadOf(orgA, 'scope-pub-1'), kind: 'comment_thread' as const, ch: ch1 },
      { id: await threadOf(orgA, 'scope-priv-1'), kind: 'direct' as const, ch: ch1 },
      { id: await threadOf(orgA, 'scope-pub-2'), kind: 'comment_thread' as const, ch: ch2 },
      { id: await threadOf(orgA, 'scope-priv-2'), kind: 'direct' as const, ch: ch2 },
    ];
    for (const name of ['ownerA', 'desk', 'commentsOnly', 'ch1Only', 'viewer']) {
      const check = await runtime.query<{ conversations: { direct: boolean; channels: '*' | string[] } }>('kernel.stream.check', {}, { actor: actorOf(name), orgId: orgA });
      for (const th of threads) {
        const expected =
          (th.kind === 'comment_thread' || check.conversations.direct) &&
          (check.conversations.channels === '*' || check.conversations.channels.includes(th.ch));
        const c = await pool.connect();
        let reads = false;
        try {
          await c.query('BEGIN');
          await enterUser(c, userIds.get(name) as string, orgA);
          reads = (await c.query('SELECT 1 FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [orgA, th.id])).rowCount === 1;
        } finally {
          await c.query('ROLLBACK');
          c.release();
        }
        expect(expected, `${name} ${th.kind} ${th.ch}`).toBe(reads);
      }
    }
  });

  it('emits minimal PII-free conversation hints on writes and delivers SSE hints strictly to authorized same-org streams', async () => {
    const ownerAStream = await streamFor('ownerA', slugA);
    const deskStream = await streamFor('desk', slugA);
    const commentsOnlyStream = await streamFor('commentsOnly', slugA);
    const ch1OnlyStream = await streamFor('ch1Only', slugA);
    const ownerBStream = await streamFor('ownerB', slugB);
    try {
      const got = (events: SseEvent[], id: string) => events.some((x) => x.event === 'invalidate' && x.data.type === 'conversation' && x.data.id === id);

      // 1. Public comment on ch1 and private DM on ch1 + public comment on ch2.
      let pub1 = '';
      let priv1 = '';
      let pub2 = '';
      const payloads = await hintsOf(async () => {
        await ingest(orgA, ch1, [
          event('comment_thread', 'sse-pub-1', 'Nội dung bí mật comment 1', 'Nguyễn Văn Bí Mật'),
          event('direct', 'sse-priv-1', 'Số điện thoại bí mật 0912345678', 'Trần Thị Riêng Tư'),
        ]);
        await ingest(orgA, ch2, [event('comment_thread', 'sse-pub-2', 'Bình luận kênh 2', 'Lê Văn Hai')]);
        pub1 = await threadOf(orgA, 'sse-pub-1');
        priv1 = await threadOf(orgA, 'sse-priv-1');
        pub2 = await threadOf(orgA, 'sse-pub-2');
      });
      const convPayloads = payloads.filter((p) => p.includes(' conversation '));
      expect(convPayloads).toContain(`${orgA} conversation ${pub1} ~pub:${ch1}`);
      expect(convPayloads).toContain(`${orgA} conversation ${priv1} ~priv:${ch1}`);
      expect(convPayloads).toContain(`${orgA} conversation ${pub2} ~pub:${ch2}`);
      for (const p of convPayloads) {
        expect(p).not.toMatch(/bí mật|0912345678|Nguyễn|Trần|Riêng Tư|kênh 2/i);
        expect(parseHint(p)?.hint.type).toBe('conversation');
      }

      // 2. Verify SSE delivery matches exact authorization rules.
      await ownerAStream.waitFor((e) => got(e, pub1) && got(e, priv1) && got(e, pub2), 5_000);
      await deskStream.waitFor((e) => got(e, pub1) && got(e, priv1) && got(e, pub2), 5_000);
      await commentsOnlyStream.waitFor((e) => got(e, pub1) && got(e, pub2), 5_000);
      await ch1OnlyStream.waitFor((e) => got(e, pub1) && got(e, priv1), 5_000);

      // Wait briefly to confirm unauthorized hints never leak.
      await new Promise((r) => setTimeout(r, 300));
      expect(got(commentsOnlyStream.events, priv1)).toBe(false);
      expect(got(ch1OnlyStream.events, pub2)).toBe(false);
      expect(got(ownerBStream.events, pub1)).toBe(false);
      expect(got(ownerBStream.events, priv1)).toBe(false);
      expect(got(ownerBStream.events, pub2)).toBe(false);

      // Every SSE invalidate event carries ONLY { id, type } (never audience or channel).
      for (const s of [ownerAStream, deskStream, commentsOnlyStream, ch1OnlyStream, ownerBStream]) {
        for (const e of s.events.filter((x) => x.event === 'invalidate')) {
          expect(Object.keys(e.data).sort()).toEqual(['id', 'type']);
        }
      }

      // 3. Note, status/assignee update, in-place message hide/redaction/delete, attachment stored, draft, composing, and erase emit scoped hints with zero PII.
      const notePayloads = await hintsOf(() =>
        runtime.execute('kernel.conversation.note', { conversationId: priv1, body: 'Ghi chú nội bộ bí mật' }, { actor: actorOf('ownerA'), orgId: orgA }),
      );
      expect(notePayloads.filter((p) => p.includes(' conversation '))).toEqual([`${orgA} conversation ${priv1} ~priv:${ch1}`]);
      expect(notePayloads.join('\n')).not.toContain('Ghi chú nội bộ');

      const resolvePayloads = await hintsOf(() =>
        runtime.execute('kernel.conversation.resolve', { conversationId: pub1 }, { actor: actorOf('ownerA'), orgId: orgA }),
      );
      expect(resolvePayloads.filter((p) => p.includes(' conversation '))).toEqual([`${orgA} conversation ${pub1} ~pub:${ch1}`]);

      // In-place message redaction (UPDATE), stored attachment (UPDATE -> stored), and message delete emit `conversation_message`.
      const msg1Id = (
        await admin((c) =>
          c.query<{ id: string }>('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 ORDER BY seq ASC LIMIT 1', [orgA, pub1]),
        )
      ).rows[0]!.id;
      const redactPayloads = await hintsOf(() =>
        admin((c) =>
          c.query(`UPDATE ludy_kernel.conversation_message SET body = '', platform_removed_at = now() WHERE org_id = $1 AND id = $2`, [orgA, msg1Id]),
        ),
      );
      expect(redactPayloads.filter((p) => p.includes(' conversation_message '))).toEqual([`${orgA} conversation_message ${pub1} ~pub:${ch1}`]);

      const attachId = randomUUID();
      const sha = 'a'.repeat(64);
      const storageKey = `conversation/${orgA}/${sha}`;
      const attachPayloads = await hintsOf(() =>
        admin(async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.conversation_attachment (org_id, id, message_id, channel_connection_id, kind, state, source_url, storage_key)
             VALUES ($1, $2, $3, $4, 'comment_thread', 'pending', 'https://example.test/img.png', $5)`,
            [orgA, attachId, msg1Id, ch1, storageKey],
          );
          await c.query(
            `UPDATE ludy_kernel.conversation_attachment
             SET state = 'stored', source_url = NULL, generation = 'content:' || $3, sha256 = $3, content_type = 'image/png', size_bytes = 128, width = 10, height = 10, stored_at = now()
             WHERE org_id = $1 AND id = $2`,
            [orgA, attachId, sha],
          );
        }),
      );
      expect(attachPayloads.filter((p) => p.includes(' conversation_message '))).toEqual([`${orgA} conversation_message ${pub1} ~pub:${ch1}`]);

      // Draft insert/update and composing insert/delete emit `conversation`.
      const draftPayloads = await hintsOf(() =>
        admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.conversation_draft (org_id, conversation_id, channel_connection_id, kind, basis_seq, source, state, body)
             VALUES ($1, $2, $3, 'direct', 1, 'asked', 'live', 'Nội dung nháp bí mật')`,
            [orgA, priv1, ch1],
          ),
        ),
      );
      expect(draftPayloads.filter((p) => p.includes(' conversation '))).toEqual([`${orgA} conversation ${priv1} ~priv:${ch1}`]);
      expect(draftPayloads.join('\n')).not.toContain('Nội dung nháp');

      const composingPayloads = await hintsOf(() =>
        admin(async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.conversation_composing (org_id, conversation_id, channel_connection_id, kind, user_id, expires_at)
             VALUES ($1, $2, $3, 'direct', $4, now() + interval '60 seconds')`,
            [orgA, priv1, ch1, userIds.get('ownerA')],
          );
          await c.query(`DELETE FROM ludy_kernel.conversation_composing WHERE org_id = $1 AND conversation_id = $2`, [orgA, priv1]);
        }),
      );
      expect(composingPayloads.filter((p) => p.includes(' conversation '))).toContain(`${orgA} conversation ${priv1} ~priv:${ch1}`);

      // Partial message DELETE emits `conversation_message`.
      const msgDeletePayloads = await hintsOf(() =>
        admin((c) => c.query(`DELETE FROM ludy_kernel.conversation_message WHERE org_id = $1 AND id = $2`, [orgA, msg1Id])),
      );
      expect(msgDeletePayloads.filter((p) => p.includes(' conversation_message '))).toEqual([`${orgA} conversation_message ${pub1} ~pub:${ch1}`]);

      // Erase contact removes pub2 thread and emits `conversation`.
      const erasePayloads = await hintsOf(() =>
        runtime.execute(
          'kernel.conversation.erase_contact',
          { conversationId: pub2, confirm: true },
          { actor: actorOf('ownerA', true), orgId: orgA, idempotencyKey: randomUUID() },
        ),
      );
      expect(erasePayloads.filter((p) => p.includes(' conversation '))).toContain(`${orgA} conversation ${pub2} ~pub:${ch2}`);

      // 4. Mid-stream revocation of desk.agent stops subsequent private conversation hints on deskStream after recheck (1s).
      await admin((c) =>
        c.query(`DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2 AND role_key = 'desk.agent'`, [orgA, userIds.get('desk')]),
      );
      await new Promise((r) => setTimeout(r, 2_000));
      await ingest(orgA, ch1, [event('direct', 'sse-priv-after-revoke', 'Tin nhắn sau khi thu hồi quyền')]);
      const privAfterRevoke = await threadOf(orgA, 'sse-priv-after-revoke');
      await ownerAStream.waitFor((e) => got(e, privAfterRevoke), 5_000);
      await new Promise((r) => setTimeout(r, 300));
      expect(got(deskStream.events, privAfterRevoke)).toBe(false);
    } finally {
      await ownerAStream.cancel();
      await deskStream.cancel();
      await commentsOnlyStream.cancel();
      await ch1OnlyStream.cancel();
      await ownerBStream.cancel();
    }
  });

  it('bounds bulk conversation writes in one transaction to 20 ids plus one nil sentinel per (org, audience, channel)', async () => {
    const bulkOrg = (await createOrg(runtime, { type: 'user', userId: await upsertIdentity(createDb(pool), { issuer: 'bulk', subject: `b-${randomUUID()}`, email: `b-${randomUUID().slice(0, 8)}@conv8202.test`, name: null }), aal: 'aal1' }, `Bulk ${randomUUID().slice(0, 6)}`)).orgId;
    const bulkCh = randomUUID();
    const bulkOwner = (await admin((c) => c.query<{ user_id: string }>('SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 LIMIT 1', [bulkOrg]))).rows[0]!.user_id;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'sandbox', 'acct-bulk', 'Bulk', $3)`,
        [bulkOrg, bulkCh, bulkOwner],
      ),
    );
    const payloads = await hintsOf(() =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id)
             SELECT $1::uuid, $2::uuid, 'direct', 'bulk-th-' || i FROM generate_series(1, 30) i`,
            [bulkOrg, bulkCh],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      }),
    );
    const convHints = payloads.filter((p) => p.startsWith(`${bulkOrg} conversation `));
    expect(convHints).toHaveLength(21);
    expect(convHints[20]).toBe(`${bulkOrg} conversation ${STREAM_HINT_MANY_ID} ~priv:${bulkCh}`);
    expect(new Set(convHints.slice(0, 20)).size).toBe(20);
  });
});
