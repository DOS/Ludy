// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant for the conversation merge's columns (#3139): ludy_tenant may UPDATE conversation_message(conversation_id, seq),
// conversation_note(conversation_id) and conversation(parent_conversation_id) so that kernel.conversation.merge can fold threads, but only the system
// actor of the row's org (or an unsealed maintenance session) may change them. A member, an owner, an agent, a system context of another org, a legacy
// org/user GUC and a context-locked transaction are refused with CONVERSATION_MOVE_FORBIDDEN, on RLS-bypassed and ludy_tenant connections alike. Clearing
// parent_conversation_id stays open (the foreign key's ON DELETE SET NULL), so an owner can still delete a thread that a private reply points at.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL)
// to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const FORBIDDEN = /CONVERSATION_MOVE_FORBIDDEN/;

suite('conversation move guard on PostgreSQL (#3139)', () => {
  const dbName = `ludy_test_conv_move_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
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
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function org() {
    const user = async (tag: string) => (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@move-inv.test`, name: null })) as string;
    const [owner, member] = [await user('owner'), await user('member')];
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await withAdmin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const connectionId = randomUUID();
    const [a, b, priv] = [randomUUID(), randomUUID(), randomUUID()];
    const [m1, m2, note] = [randomUUID(), randomUUID(), randomUUID()];
    await withAdmin(async (c) => {
      // The member holds the desk.agent role, so RLS lets them see the direct thread: the refusal below must come from the guard, not from a hidden row.
      await c.query("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)", [orgId, member, owner]);
      await c.query("INSERT INTO ludy_kernel.role_permission (role_key, permission) VALUES ('desk.agent', 'kernel.conversation.direct.read') ON CONFLICT DO NOTHING");
      await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)", [orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner]);
      for (const [id, thread, kind] of [[a, 'move-a', 'comment_thread'], [b, 'move-b', 'comment_thread'], [priv, 'private:move', 'direct']] as const) {
        await c.query('INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, last_seq) VALUES ($1, $2, $3, $4, $5, $6)', [orgId, id, connectionId, kind, thread, id === b ? 2 : 1]);
      }
      await c.query("INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body) VALUES ($1, $2, $3, $4, 'comment_thread', 1, 'in', now(), 'contact', 'một')", [orgId, m1, a, connectionId]);
      await c.query("INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body) VALUES ($1, $2, $3, $4, 'comment_thread', 2, 'in', now(), 'contact', 'hai')", [orgId, m2, b, connectionId]);
      await c.query("INSERT INTO ludy_kernel.conversation_note (org_id, id, conversation_id, author_user_id, body) VALUES ($1, $2, $3, $4, 'ghi chú')", [orgId, note, a, owner]);
    });
    return { orgId, owner, member, a, b, priv, m1, m2, note };
  }
  type Org = Awaited<ReturnType<typeof org>>;

  const system = (orgId: string) => ({ v: 1, org: orgId, actor: 'system', le_scope: ['*'], flags: [] });
  const person = (o: Org, user: string, role: string) => ({ v: 1, org: o.orgId, actor: 'user', user, role, le_scope: ['*'], flags: [] });
  const agent = (o: Org) => ({ v: 1, org: o.orgId, actor: 'agent', user: null, role: 'admin', agent: randomUUID(), run: null, position: null, module: 'kernel', max_risk: 'R0', tainted: true, le_scope: ['*'], flags: [], kind: 'mcp_company' });

  // The three statements the merge issues, each as one write.
  const moves = (o: Org) =>
    [
      ['message conversation_id', 'UPDATE ludy_kernel.conversation_message SET conversation_id = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.b, o.m1]],
      ['message seq', 'UPDATE ludy_kernel.conversation_message SET seq = seq + 5 WHERE org_id = $1 AND id = $2', [o.orgId, o.m1]],
      ['note conversation_id', 'UPDATE ludy_kernel.conversation_note SET conversation_id = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.b, o.note]],
      ['parent_conversation_id', 'UPDATE ludy_kernel.conversation SET parent_conversation_id = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.a, o.priv]],
    ] as const;
  const state = (o: Org) =>
    rows<{ conv: string; seq: number; note_conv: string; parent: string | null }>(
      `SELECT (SELECT conversation_id::text FROM ludy_kernel.conversation_message WHERE id = $1) AS conv, (SELECT seq FROM ludy_kernel.conversation_message WHERE id = $1) AS seq,
              (SELECT conversation_id::text FROM ludy_kernel.conversation_note WHERE id = $2) AS note_conv, (SELECT parent_conversation_id::text FROM ludy_kernel.conversation WHERE id = $3) AS parent`,
      [o.m1, o.note, o.priv],
    ).then((r) => r[0] as NonNullable<(typeof r)[number]>);

  const bypass = (ctx: object | null, text: string, params: unknown[], prelude?: (c: pg.Client) => Promise<unknown>) =>
    withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        if (ctx) await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
        if (prelude) await prelude(c);
        await c.query(text, params);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  const asTenant = async (o: Org, userId: string, text: string, params: unknown[]) => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(userId, o.orgId)]);
      await c.query(text, params);
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  };

  it('refuses a member, an owner, an agent, another org, a legacy GUC and a context-locked transaction, and lets the system of the row org and a maintenance session move', async () => {
    const o = await org();
    const other = await org();
    const before = await state(o);
    expect(before).toEqual({ conv: o.a, seq: 1, note_conv: o.a, parent: null });

    for (const [label, text, params] of moves(o)) {
      for (const ctx of [person(o, o.member, 'member'), person(o, o.owner, 'owner'), agent(o), system(other.orgId)]) {
        // An agent context is refused by the agent write allowlist before the guard runs; every other context meets the guard itself.
        const refusal = (ctx as { actor: string }).actor === 'agent' ? /CONVERSATION_MOVE_FORBIDDEN|AGENT_FORBIDDEN/ : FORBIDDEN;
        await expect(bypass(ctx, text, [...params]), `${label} by ${(ctx as { actor: string }).actor}`).rejects.toThrow(refusal);
      }
      // A transaction that entered a context and cleared its GUCs still holds the context advisory lock.
      await expect(bypass(null, text, [...params], (c) => c.query('SELECT ludy_kernel.context_reentry_guard()'))).rejects.toThrow(FORBIDDEN);
      for (const [guc, val] of [['ludy.org_id', o.orgId], ['ludy.user_id', o.owner]] as const) {
        await expect(bypass(null, text, [...params], (c) => c.query('SELECT pg_catalog.set_config($1, $2, true)', [guc, val]))).rejects.toThrow(FORBIDDEN);
      }
      for (const who of [o.member, o.owner]) await expect(asTenant(o, who, text, [...params]), `${label} as tenant`).rejects.toThrow(FORBIDDEN);
    }
    expect(await state(o)).toEqual(before);

    // The system of the row's org moves each of them; so does an unsealed maintenance session.
    for (const [, text, params] of moves(o)) await bypass(system(o.orgId), text, [...params]);
    expect(await state(o)).toEqual({ conv: o.b, seq: 6, note_conv: o.b, parent: o.a });
    await rows('UPDATE ludy_kernel.conversation_message SET seq = 1, conversation_id = $2 WHERE id = $1', [o.m1, o.a]);
    expect((await state(o)).conv).toBe(o.a);
  });

  it('lets anyone who may delete a thread clear the parent link, and refuses linking it without the system', async () => {
    const o = await org();
    await bypass(system(o.orgId), 'UPDATE ludy_kernel.conversation SET parent_conversation_id = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.a, o.priv]);
    // The owner deletes the parent thread: the foreign key's ON DELETE SET NULL clears the link under the owner's own context.
    await asTenant(o, o.owner, 'DELETE FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, o.a]);
    expect((await state(o)).parent).toBeNull();
    // An owner clearing it by hand is a plain unlink and stays open; setting it needs the system.
    await expect(asTenant(o, o.owner, 'UPDATE ludy_kernel.conversation SET parent_conversation_id = $2 WHERE org_id = $1 AND id = $3', [o.orgId, o.b, o.priv])).rejects.toThrow(FORBIDDEN);
  });
});
