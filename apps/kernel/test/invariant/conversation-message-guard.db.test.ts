// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for the conversation_message update guard (#2341): in a sealed context, a legacy-GUC session or a
// context-locked transaction, ludy_kernel.conversation_message_update_guard() lets an UPDATE of body, attachments,
// platform_removed_at, send_state or send_attempt through only as the commands make it (queued -> sending -> sent, failed or
// unknown; a retry from failed or unknown; a sent reply never goes back; the body blanked once by a platform removal or replaced
// by the system actor on an inbound message that was not removed; one attachment appended). A direct UPDATE of the same columns
// that rewrites a customer's or an outbound message, moves a state the commands never move (a sent reply back to queued), or
// un-removes a message is refused, on ludy_tenant and on an RLS-bypassed connection alike; hide bookkeeping and genuine
// maintenance sessions are not restricted. Residual, by design: queued -> sent and queued -> unknown stay open because the email
// reply path settles from queued; INSERTs are not guarded.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('conversation_message update guard on PostgreSQL (#2341)', () => {
  const dbName = `ludy_test_conv_msg_guard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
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

  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string; connectionId: string };

  async function org(): Promise<Org> {
    const user = async (tag: string) =>
      (await upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${tag}-${randomUUID().slice(0, 8)}@ret-inv.test`,
        name: null,
      })) as string;
    const [owner, adm, member, viewer] = [await user('owner'), await user('admin'), await user('member'), await user('viewer')];
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await withAdmin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [
        orgId,
        adm,
        member,
        viewer,
      ]);
    });
    const connectionId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)",
        [orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner],
      );
    });
    return { orgId, owner, admin: adm, member, viewer, connectionId };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const person = (o: Org, user: string, role: string) => ({ v: 1, org: o.orgId, actor: 'user', user, role, le_scope: ['*'], flags: [] });
  const agentCtx = (o: Org) => ({
    v: 1, org: o.orgId, actor: 'agent', user: null, role: 'admin', agent: randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_company',
  });
  const systemCtx = (o: Org) => ({ v: 1, org: o.orgId, actor: 'system', le_scope: ['*'], flags: [] });

  // One statement in a transaction on an RLS-bypassed connection, after entering the given context (none: a maintenance session).
  const run = (ctx: object | null, query: string, params: unknown[] = []) =>
    withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        if (ctx) await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
        await c.query(query, params);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });

  async function thread(o: Org): Promise<string> {
    const id = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id) VALUES ($1, $2, $3, 'comment_thread', $4)",
      [o.orgId, id, o.connectionId, `t-${id}`],
    );
    return id;
  }
  let seq = 0;
  async function message(
    o: Org,
    conversationId: string,
    m: { direction: 'in' | 'out'; sendState?: string | null; sendAttempt?: number; body?: string; attachments?: string[]; removed?: boolean },
  ): Promise<string> {
    const id = randomUUID();
    seq += 1;
    await rows(
      `INSERT INTO ludy_kernel.conversation_message
         (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, send_state, send_attempt, attachments, platform_removed_at, tainted)
       VALUES ($1, $2, $3, $4, 'comment_thread', $5, $6, now(), $7, $8, $9, $10, $11::uuid[], $12, $13)`,
      [
        o.orgId, id, conversationId, o.connectionId, seq, m.direction, m.direction === 'in' ? 'contact' : 'member', m.removed ? '' : (m.body ?? 'xin chào'),
        m.direction === 'in' ? null : (m.sendState ?? 'queued'), m.sendAttempt ?? 0, m.attachments ?? [], m.removed ? new Date() : null, m.direction === 'in',
      ],
    );
    return id;
  }
  const update = (ctx: object | null, o: Org, id: string, set: string, params: unknown[] = []) =>
    run(ctx, `UPDATE ludy_kernel.conversation_message SET ${set} WHERE org_id = $1 AND id = $2`, [o.orgId, id, ...params]);
  const sendState = async (id: string) => (await rows<{ send_state: string | null; send_attempt: number }>('SELECT send_state, send_attempt FROM ludy_kernel.conversation_message WHERE id = $1', [id]))[0];

  const STATES = ['queued', 'sending', 'sent', 'failed', 'unknown'] as const;
  const ALLOWED = new Set([
    'queued>sending', 'queued>sent', 'queued>failed', 'queued>unknown', 'sending>sent', 'sending>failed', 'sending>unknown',
    'unknown>sent', 'unknown>failed', 'unknown>queued', 'failed>queued', 'failed>sent', 'sent>failed',
  ]);

  it('moves an outbound reply through exactly the transitions the commands make, for the system and for a member alike', async () => {
    const o = await org();
    const t = await thread(o);
    for (const from of STATES) {
      for (const to of STATES) {
        if (from === to) continue;
        for (const ctx of [systemCtx(o), person(o, o.member, 'member')]) {
          const id = await message(o, t, { direction: 'out', sendState: from, sendAttempt: 1 });
          const attempt = to === 'queued' ? ', send_attempt = send_attempt + 1' : '';
          const go = update(ctx, o, id, `send_state = $3${attempt}`, [to]);
          if (ALLOWED.has(`${from}>${to}`)) {
            await go;
            expect(await sendState(id), `${from}>${to}`).toEqual({ send_state: to, send_attempt: to === 'queued' ? 2 : 1 });
          } else {
            await expect(go, `${from}>${to}`).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
            expect((await sendState(id))?.send_state).toBe(from);
          }
        }
      }
    }
  });

  it('moves send_attempt only by one, with the retry from failed or unknown to queued', async () => {
    const o = await org();
    const t = await thread(o);
    const failed = await message(o, t, { direction: 'out', sendState: 'failed', sendAttempt: 1 });
    await expect(update(systemCtx(o), o, failed, "send_state = 'queued', send_attempt = send_attempt + 2")).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
    await expect(update(systemCtx(o), o, failed, 'send_attempt = send_attempt + 1')).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
    await update(systemCtx(o), o, failed, "send_state = 'queued', send_attempt = send_attempt + 1");
    expect(await sendState(failed)).toEqual({ send_state: 'queued', send_attempt: 2 });
    const sent = await message(o, t, { direction: 'out', sendState: 'sent', sendAttempt: 1 });
    await expect(update(systemCtx(o), o, sent, 'send_attempt = send_attempt + 1')).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
    const inbound = await message(o, t, { direction: 'in' });
    await expect(update(systemCtx(o), o, inbound, "send_state = 'sent'")).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
  });

  it('refuses a rewrite of a message, lets the system edit an inbound one that was not removed, and blanks a body once by a removal', async () => {
    const o = await org();
    const t = await thread(o);
    const inbound = await message(o, t, { direction: 'in', body: 'gốc' });
    const outbound = await message(o, t, { direction: 'out', sendState: 'queued', body: 'trả lời' });
    // Nobody rewrites an outbound body; a member or an agent does not rewrite a customer's either.
    // An agent is refused earlier still, by the agent write allowlist (AGENT_FORBIDDEN), before this guard runs; either way it is refused.
    const refusedBody = /CONVERSATION_MESSAGE_BODY|AGENT_FORBIDDEN/;
    for (const ctx of [systemCtx(o), person(o, o.owner, 'owner'), person(o, o.member, 'member')]) {
      await expect(update(ctx, o, outbound, "body = 'đã sửa'")).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    }
    await expect(update(agentCtx(o), o, outbound, "body = 'đã sửa'")).rejects.toThrow(refusedBody);
    for (const ctx of [person(o, o.owner, 'owner'), person(o, o.member, 'member')]) {
      await expect(update(ctx, o, inbound, "body = 'đã sửa'")).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    }
    await expect(update(agentCtx(o), o, inbound, "body = 'đã sửa'")).rejects.toThrow(refusedBody);
    await expect(update(systemCtx(o), o, inbound, "body = ''")).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    await update(systemCtx(o), o, inbound, "body = 'sửa bởi nền tảng'");
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE id = $1', [inbound]))[0]?.body).toBe('sửa bởi nền tảng');
    // The removal: body, attachments and the time together, once.
    await expect(update(systemCtx(o), o, inbound, 'platform_removed_at = now()')).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    await update(systemCtx(o), o, inbound, "body = '', attachments = '{}'::uuid[], platform_removed_at = now()");
    await expect(update(systemCtx(o), o, inbound, 'platform_removed_at = now() + interval \'1 second\'')).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    await expect(update(systemCtx(o), o, inbound, 'platform_removed_at = NULL')).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    await expect(update(systemCtx(o), o, inbound, "body = 'trở lại'")).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    // An outbound message is blanked by the same removal.
    await update(systemCtx(o), o, outbound, "body = '', attachments = '{}'::uuid[], platform_removed_at = now()");
    const removed = (await rows<{ body: string; removed: boolean }>('SELECT body, platform_removed_at IS NOT NULL AS removed FROM ludy_kernel.conversation_message WHERE id = $1', [outbound]))[0];
    expect(removed).toEqual({ body: '', removed: true });
  });

  it('appends one attachment at a time and empties them only with a removal', async () => {
    const o = await org();
    const t = await thread(o);
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const id = await message(o, t, { direction: 'in', attachments: [a] });
    await update(systemCtx(o), o, id, 'attachments = pg_catalog.array_append(attachments, $3::uuid)', [b]);
    await expect(update(systemCtx(o), o, id, 'attachments = ARRAY[$3::uuid]', [c])).rejects.toThrow(/CONVERSATION_MESSAGE_ATTACHMENTS/);
    await expect(update(systemCtx(o), o, id, 'attachments = ARRAY[$3::uuid, $4::uuid, $5::uuid, $6::uuid]', [a, b, c, randomUUID()])).rejects.toThrow(/CONVERSATION_MESSAGE_ATTACHMENTS/);
    await expect(update(systemCtx(o), o, id, "attachments = '{}'::uuid[]")).rejects.toThrow(/CONVERSATION_MESSAGE_ATTACHMENTS/);
    expect((await rows<{ n: number }>('SELECT cardinality(attachments) AS n FROM ludy_kernel.conversation_message WHERE id = $1', [id]))[0]?.n).toBe(2);
    await update(systemCtx(o), o, id, "body = '', attachments = '{}'::uuid[], platform_removed_at = now()");
    await expect(update(systemCtx(o), o, id, 'attachments = pg_catalog.array_append(attachments, $3::uuid)', [c])).rejects.toThrow(/CONVERSATION_MESSAGE_ATTACHMENTS/);
  });

  it('leaves the hide bookkeeping alone, and a genuine maintenance session unrestricted, but not a transaction that cleared its context', async () => {
    const o = await org();
    const t = await thread(o);
    const id = await message(o, t, { direction: 'out', sendState: 'sent' });
    await update(person(o, o.member, 'member'), o, id, "hide_request = 'hide', hide_attempt = 1");
    // A maintenance session (the migration runner, a backfill) may do what no command does.
    await update(null, o, id, "send_state = 'queued'");
    expect((await sendState(id))?.send_state).toBe('queued');
    await update(null, o, id, "send_state = 'sent'");
    // A transaction that entered a context and cleared its GUCs still holds the context advisory lock and is not a maintenance session.
    await expect(
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.context_reentry_guard()');
          await c.query("UPDATE ludy_kernel.conversation_message SET send_state = 'queued' WHERE org_id = $1 AND id = $2", [o.orgId, id]);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }),
    ).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
    expect((await sendState(id))?.send_state).toBe('sent');
  });

  it('refuses a body edit of a customer message in a legacy-GUC session (no verified context, so no system actor), and a NULL in any guarded column', async () => {
    const o = await org();
    const t = await thread(o);
    const inbound = await message(o, t, { direction: 'in', body: 'khách viết' });
    // ludy.org_id set with no verified context: v_actor is NULL, which is not 'system', so the edit is refused (IS DISTINCT FROM is NULL-safe).
    await expect(
      withAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query("SELECT pg_catalog.set_config('ludy.org_id', $1, true)", [o.orgId]);
          await c.query("UPDATE ludy_kernel.conversation_message SET body = 'đã sửa' WHERE org_id = $1 AND id = $2", [o.orgId, inbound]);
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }),
    ).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    // body, attachments and send_attempt are NOT NULL: a NULL never lands, whatever the guard sees first.
    for (const set of ['body = NULL', 'attachments = NULL', 'send_attempt = NULL']) {
      await expect(update(systemCtx(o), o, inbound, set)).rejects.toThrow();
      await expect(update(person(o, o.owner, 'owner'), o, inbound, set)).rejects.toThrow();
    }
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE id = $1', [inbound]))[0]?.body).toBe('khách viết');
  });

  it('refuses the same direct updates on the ludy_tenant connection a request runs on', async () => {
    const o = await org();
    const t = await thread(o);
    const sent = await message(o, t, { direction: 'out', sendState: 'sent', body: 'đã gửi' });
    const inbound = await message(o, t, { direction: 'in', body: 'khách viết' });
    const asTenant = async (query: string, params: unknown[]) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]);
        await c.query(query, params);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        c.release();
      }
    };
    await expect(asTenant("UPDATE ludy_kernel.conversation_message SET send_state = 'queued' WHERE org_id = $1 AND id = $2", [o.orgId, sent])).rejects.toThrow(/CONVERSATION_MESSAGE_SEND_STATE/);
    await expect(asTenant("UPDATE ludy_kernel.conversation_message SET body = 'viết lại' WHERE org_id = $1 AND id = $2", [o.orgId, inbound])).rejects.toThrow(/CONVERSATION_MESSAGE_BODY/);
    expect((await sendState(sent))?.send_state).toBe('sent');
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE id = $1', [inbound]))[0]?.body).toBe('khách viết');
  });
});
