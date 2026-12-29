// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13588, Refs #13271; spec docs/plan/vy-workspace-v2.md sections 3.3 and 4 Slice 4):
// Vy Workspace v2 Slice 4 topic channels & Outputs/Files security, RLS, composite FK, PDPL, and org_purge
// invariants on real PostgreSQL 17 login roles (ludy_app for users, ludy_worker for system and agents):
//   1. Strict per-member isolation on ludy_kernel.member_vy_channel (own_member_vy_channel):
//      - peer member B reads/updates/deletes 0 of member A's channels and cannot insert for member A;
//      - org admin and org owner read/update/delete 0 of member A's private channels;
//      - worker system context, org-chart agent context, and member_vy context read/write 0 rows;
//      - cross-org isolation (Org B reads/writes 0 of Org A's channels).
//   2. Column-level UPDATE grant enforcement: ludy_tenant can update only (name, scope_project_id, scope_app,
//      archived_at, updated_at); updating org_id, id, member_user_id, or created_at raises 42501.
//   3. Cross-member thread-to-channel FK enforcement: composite FK (org_id, channel_id, member_user_id)
//      prevents pointing a thread at another member's channel even if RLS were bypassed, and PG 15+ column-targeted
//      ON DELETE SET NULL (channel_id) preserves org_id and member_user_id when a channel is deleted.
//   4. Private project isolation: a non-member cannot scope a channel to a private project (NOT_FOUND 404), and
//      revoking private project membership immediately stops surfacing that project's tasks/proposals in
//      kernel.vy.activity.list and kernel.vy.outputs.list.
//   5. PDPL personal-data find & erase redacts member_vy_channel.name in place (10+ digit phones & emails
//      redacted preserving 1..80 trimmed length; 8-9 digit short numbers listed instead).
//   6. ludy_kernel.org_purge deletes Org A's member_vy_channel and member_coworker_thread rows while leaving
//      Org B intact.
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type CoworkerThreadView,
} from '@ludy/kernel';
import type {
  PersonalDataErasure,
  PersonalDataResult,
  VyActivityListResult,
  VyChannelListResult,
  VyChannelView,
  VyOutputsListResult,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { enterUser } from './fixtures/context-token.ts';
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
const SYSTEM = { type: 'system' as const, component: 'kernel.agent' };
const suite = ADMIN ? describe : describe.skip;
const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('Vy Workspace v2 Slice 4 member_vy_channel RLS, composite FK, private project, PDPL, and org_purge invariants (#13588)', () => {
  const dbName = `ludy_test_vy_chan_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appRt: Runtime;
  let workerRt: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberA = '';
  let memberB = '';
  let ownerB = '';
  let orgAgentId = '';
  let orgAgentRunId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inUrl<T>(
    url: string,
    enter: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enter(c);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      await c.end();
    }
  }

  const asMemberSql = <T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(appUrl, (c) => enterUser(c, userId, orgId), fn);

  const asSystemSql = <T>(orgId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]), fn);

  const asAgentSql = <T>(orgId: string, agentId: string, runId: string, fn: (c: pg.Client) => Promise<T>) =>
    inUrl(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgId, agentId, runId]),
      fn,
    );

  async function attemptSql(
    url: string,
    enter: (c: pg.Client) => Promise<unknown>,
    text: string,
    params: unknown[],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enter(c);
      await c.query('SAVEPOINT sp');
      try {
        const res = await c.query(text, params);
        await c.query('COMMIT');
        return { ok: true, rowCount: res.rowCount ?? 0 };
      } catch (err: unknown) {
        await c.query('ROLLBACK TO SAVEPOINT sp');
        await c.query('ROLLBACK');
        const pgErr = err as { code?: string; message?: string };
        return { ok: false, code: pgErr.code ?? '', message: pgErr.message ?? '' };
      }
    } finally {
      await c.end();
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

    dbIds = await admin((c) => resolveDbIdentifiers(c));
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const mkUrl = (role: 'ludy_app' | 'ludy_worker', pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(role) : role;
      u.password = pw;
      return u.toString();
    };
    appUrl = mkUrl('ludy_app', 'test-app-pw');
    workerUrl = mkUrl('ludy_worker', 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl, max: 4 }, dbIds);
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands, orgPurgeCommand({ store: noBlobs })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });

    const mkUser = (email: string) =>
      upsertIdentity(appDb, { issuer: 'test-iss', subject: randomUUID(), email, name: email });
    ownerA = await mkUser('owner-a@vy-chan.test');
    adminA = await mkUser('admin-a@vy-chan.test');
    memberA = await mkUser('member-a@vy-chan.test');
    memberB = await mkUser('member-b@vy-chan.test');
    ownerB = await mkUser('owner-b@vy-chan.test');

    orgA = (await createOrg(appRt, asUser(ownerA), 'Vy Chan A')).orgId;
    orgB = (await createOrg(appRt, asUser(ownerB), 'Vy Chan B')).orgId;

    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, adminA]);
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgA, memberA, memberB]);
    });

    // Install one org-chart agent with an active run to verify org-chart agent isolation.
    const installed = await appRt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant' },
      { actor: asMfa(ownerA), orgId: orgA },
    );
    await appRt.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Wake agent for vy-channels test', assigneePositionId: installed.positionId },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const started = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId: orgA },
    );
    if (!started.runId) throw new Error('expected org-chart agent run');
    orgAgentId = installed.agentId;
    orgAgentRunId = started.runId;
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces strict own_member_vy_channel RLS across peer, admin, owner, system, org-chart agent, member_vy, and cross-org', async () => {
    const channelA = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Chốt sổ tháng A', scopeApp: 'finance' },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const channelOrgB = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Kênh Org B' },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );

    // 1. Peer member B sees 0 of member A's channels and cannot update, archive, delete, or spoof insert.
    const listB = await appRt.query<VyChannelListResult>(
      'kernel.vy.channel.list',
      { includeArchived: true },
      { actor: asUser(memberB), orgId: orgA },
    );
    expect(listB.channels).toEqual([]);

    await expect(
      appRt.execute(
        'kernel.vy.channel.update',
        { channelId: channelA.id, name: 'Stolen' },
        { actor: asUser(memberB), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      appRt.execute(
        'kernel.vy.channel.archive',
        { channelId: channelA.id },
        { actor: asUser(memberB), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await asMemberSql(orgA, memberB, async (c) => {
      expect((await c.query('SELECT id FROM ludy_kernel.member_vy_channel')).rows).toEqual([]);
      expect((await c.query("UPDATE ludy_kernel.member_vy_channel SET name = 'hijack' WHERE id = $1", [channelA.id])).rowCount).toBe(0);
      expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel WHERE id = $1', [channelA.id])).rowCount).toBe(0);
    });
    const peerSpoofInsert = await attemptSql(
      appUrl,
      (c) => enterUser(c, memberB, orgA),
      `INSERT INTO ludy_kernel.member_vy_channel (org_id, member_user_id, name) VALUES ($1, $2, 'spoof')`,
      [orgA, memberA],
    );
    expect(peerSpoofInsert).toMatchObject({ ok: false, code: '42501' });

    // 2. Org admin AND org owner see 0 of member A's private channels and cannot mutate/delete them.
    for (const privUser of [adminA, ownerA]) {
      await asMemberSql(orgA, privUser, async (c) => {
        expect((await c.query('SELECT id FROM ludy_kernel.member_vy_channel WHERE id = $1', [channelA.id])).rows).toEqual([]);
        expect((await c.query("UPDATE ludy_kernel.member_vy_channel SET name = 'admin-edit' WHERE id = $1", [channelA.id])).rowCount).toBe(0);
        expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel WHERE id = $1', [channelA.id])).rowCount).toBe(0);
      });
      await expect(
        appRt.execute(
          'kernel.vy.channel.archive',
          { channelId: channelA.id },
          { actor: asUser(privUser), orgId: orgA, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    }

    // 3. Cross-org isolation: Org B sees only its own channel and 0 of Org A's.
    await asMemberSql(orgB, ownerB, async (c) => {
      const rows = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.member_vy_channel')).rows;
      expect(rows.map((r) => r.id)).toEqual([channelOrgB.id]);
      expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel WHERE id = $1', [channelA.id])).rowCount).toBe(0);
    });

    // 4. Worker system context reads/updates/deletes 0 rows and cannot insert.
    await asSystemSql(orgA, async (c) => {
      expect((await c.query('SELECT id FROM ludy_kernel.member_vy_channel')).rows).toEqual([]);
      expect((await c.query("UPDATE ludy_kernel.member_vy_channel SET name = 'sys'")).rowCount).toBe(0);
      expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel')).rowCount).toBe(0);
    });
    const sysInsert = await attemptSql(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]),
      `INSERT INTO ludy_kernel.member_vy_channel (org_id, member_user_id, name) VALUES ($1, $2, 'sys-chan')`,
      [orgA, memberA],
    );
    expect(sysInsert).toMatchObject({ ok: false, code: '42501' });

    // 5. Org-chart agent context reads/updates/deletes 0 rows and cannot insert.
    await asAgentSql(orgA, orgAgentId, orgAgentRunId, async (c) => {
      expect((await c.query('SELECT id FROM ludy_kernel.member_vy_channel')).rows).toEqual([]);
      expect((await c.query("UPDATE ludy_kernel.member_vy_channel SET name = 'agent'")).rowCount).toBe(0);
      expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel')).rowCount).toBe(0);
    });
    const agentInsert = await attemptSql(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgA, orgAgentId, orgAgentRunId]),
      `INSERT INTO ludy_kernel.member_vy_channel (org_id, member_user_id, name) VALUES ($1, $2, 'agent-chan')`,
      [orgA, memberA],
    );
    expect(agentInsert).toMatchObject({ ok: false, code: '42501' });

    // 6. member_vy agent context for the SAME memberA reads 0 rows and cannot write.
    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1, $2, 'kernel.member_vy', 'Vy', 'member_vy', $3, $3)`,
        [orgA, vyAgentId, memberA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'notes', 'notes.summary', 'running', true, now(), now() + interval '30 minutes')`,
        [orgA, vyRunId, vyAgentId],
      );
      await c.query('COMMIT');
    });

    await inUrl(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgA, vyAgentId, vyRunId]),
      async (c) => {
        expect((await c.query('SELECT id FROM ludy_kernel.member_vy_channel')).rows).toEqual([]);
        expect((await c.query("UPDATE ludy_kernel.member_vy_channel SET name = 'vy'")).rowCount).toBe(0);
        expect((await c.query('DELETE FROM ludy_kernel.member_vy_channel')).rowCount).toBe(0);
      },
    );
    const vyInsert = await attemptSql(
      workerUrl,
      (c) => c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgA, vyAgentId, vyRunId]),
      `INSERT INTO ludy_kernel.member_vy_channel (org_id, member_user_id, name) VALUES ($1, $2, 'vy-chan')`,
      [orgA, memberA],
    );
    expect(vyInsert).toMatchObject({ ok: false, code: '42501' });

    // 7. Column-level UPDATE grants: immutable columns (org_id, id, member_user_id, created_at) cannot be updated by ludy_tenant.
    for (const stmt of [
      `UPDATE ludy_kernel.member_vy_channel SET member_user_id = $2 WHERE id = $1`,
      `UPDATE ludy_kernel.member_vy_channel SET org_id = $2 WHERE id = $1`,
      `UPDATE ludy_kernel.member_vy_channel SET id = $2 WHERE id = $1`,
    ]) {
      const res = await attemptSql(appUrl, (c) => enterUser(c, memberA, orgA), stmt, [channelA.id, randomUUID()]);
      expect(res).toMatchObject({ ok: false, code: '42501' });
    }
    const createdAtUpdate = await attemptSql(
      appUrl,
      (c) => enterUser(c, memberA, orgA),
      `UPDATE ludy_kernel.member_vy_channel SET created_at = now() WHERE id = $1`,
      [channelA.id],
    );
    expect(createdAtUpdate).toMatchObject({ ok: false, code: '42501' });
  });

  it('enforces composite FK (org_id, channel_id, member_user_id) and ON DELETE SET NULL (channel_id) preserving org_id', async () => {
    const channelA = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Kênh riêng A' },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const threadB = await appRt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-gm',
        externalSessionId: `sess-b-${randomUUID()}`,
        title: 'Luồng của B',
      },
      { actor: asUser(memberB), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Command-level block: Member B cannot assign threadB to Member A's channel.
    await expect(
      appRt.execute(
        'kernel.vy.channel.assign_thread',
        { threadId: threadB.id, channelId: channelA.id },
        { actor: asUser(memberB), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // SQL-level block (even bypassing RLS via superuser/admin or direct SQL): composite FK rejects pointing threadB at Member A's channel!
    const rawFkBypass = await attemptSql(
      appUrl,
      (c) => enterUser(c, memberB, orgA),
      `UPDATE ludy_kernel.member_coworker_thread SET channel_id = $1 WHERE id = $2`,
      [channelA.id, threadB.id],
    );
    expect(rawFkBypass).toMatchObject({ ok: false, code: '23503' });

    await expect(
      admin((c) =>
        c.query(`UPDATE ludy_kernel.member_coworker_thread SET channel_id = $1 WHERE id = $2`, [channelA.id, threadB.id]),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // Member A creates a thread inside channelA, then deletes channelA: ON DELETE SET NULL (channel_id) preserves org_id & member_user_id.
    const threadA = await appRt.execute<CoworkerThreadView>(
      'kernel.coworker.thread.create',
      {
        coworkerKey: 'gm',
        externalAgentId: 'ext-agent-gm',
        externalSessionId: `sess-a-${randomUUID()}`,
        title: 'Luồng trong kênh A',
        channelId: channelA.id,
      },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(threadA.channelId).toBe(channelA.id);

    await asMemberSql(orgA, memberA, async (c) => {
      const del = await c.query('DELETE FROM ludy_kernel.member_vy_channel WHERE id = $1', [channelA.id]);
      expect(del.rowCount).toBe(1);
    });

    const afterDelete = await admin((c) =>
      c.query<{ org_id: string; member_user_id: string; channel_id: string | null }>(
        'SELECT org_id, member_user_id, channel_id FROM ludy_kernel.member_coworker_thread WHERE id = $1',
        [threadA.id],
      ),
    );
    expect(afterDelete.rows).toEqual([{ org_id: orgA, member_user_id: memberA, channel_id: null }]);
  });

  it('enforces private project isolation on channel creation, vy.activity.list, and vy.outputs.list', async () => {
    const privProjectId = (
      await appRt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án mật Slice 4', visibility: 'private', memberUserIds: [memberA] },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const privTaskId = (
      await appRt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId: privProjectId, title: 'Tác vụ dự án mật', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;

    // Non-member B cannot scope a channel to the private project (NOT_FOUND, zero UUID oracle).
    await expect(
      appRt.execute(
        'kernel.vy.channel.create',
        { name: 'Dò dự án mật', scopeProjectId: privProjectId },
        { actor: asUser(memberB), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Member A CAN scope a channel to the private project and sees privTaskId in vy.activity.list.
    const chanPrivA = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: 'Kênh dự án mật', scopeProjectId: privProjectId },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const actBeforeRevoke = await appRt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { channelId: chanPrivA.id },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(actBeforeRevoke.items.some((i) => i.taskId === privTaskId)).toBe(true);

    // Peer member B passing Member A's channelId fails closed with empty result (zero leakage).
    const peerAct = await appRt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { channelId: chanPrivA.id },
      { actor: asUser(memberB), orgId: orgA },
    );
    expect(peerAct.items).toEqual([]);
    const peerOut = await appRt.query<VyOutputsListResult>(
      'kernel.vy.outputs.list',
      { channelId: chanPrivA.id },
      { actor: asUser(memberB), orgId: orgA },
    );
    expect(peerOut.items).toEqual([]);

    // Revoke Member A from the private project: vy.activity.list immediately hides privTaskId.
    await admin((c) =>
      c.query('DELETE FROM ludy_projects.project_member WHERE org_id = $1 AND project_id = $2 AND user_id = $3', [
        orgA,
        privProjectId,
        memberA,
      ]),
    );
    const actAfterRevoke = await appRt.query<VyActivityListResult>(
      'kernel.vy.activity.list',
      { channelId: chanPrivA.id },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(actAfterRevoke.items.some((i) => i.taskId === privTaskId)).toBe(false);
  });

  it('pins PDPL channel definer metadata, execute grants, and owner-only guards', async () => {
    const fns = [
      'ludy_kernel.personal_data_redact_vy_channels(text,text)',
      'ludy_kernel.personal_data_count_vy_channels(text,text)',
    ] as const;

    const meta = await admin((c) =>
      c.query<{
        sig: string;
        prosecdef: boolean;
        proconfig: string[] | null;
        app_exec: boolean;
        public_exec: boolean;
        tenant_exec: boolean;
        worker_exec: boolean;
        definer_tenant_exec: boolean;
      }>(
        `SELECT p.oid::regprocedure::text AS sig,
                p.prosecdef,
                p.proconfig,
                pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_exec,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
                pg_catalog.has_function_privilege('ludy_definer_tenant', p.oid, 'EXECUTE') AS definer_tenant_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = ANY($1::regprocedure[])
          ORDER BY sig ASC`,
        [fns],
      ),
    );
    expect(meta.rows).toHaveLength(2);
    for (const row of meta.rows) {
      expect(row.prosecdef).toBe(true);
      expect(row.proconfig).toContain('search_path=pg_catalog, pg_temp');
      expect(row.app_exec).toBe(true);
      expect(row.public_exec).toBe(false);
      expect(row.tenant_exec).toBe(false);
      expect(row.worker_exec).toBe(false);
      expect(row.definer_tenant_exec).toBe(false);
    }

    for (const fn of ['personal_data_redact_vy_channels', 'personal_data_count_vy_channels'] as const) {
      const sqlStmt = `SELECT ludy_kernel.${fn}($1::text, $2::text)`;
      // Unsealed context refused (42501).
      const unsealed = await attemptSql(appUrl, async () => {}, sqlStmt, ['email', 'probe@example.test']);
      expect(unsealed).toMatchObject({ ok: false, code: '42501' });
      // Member and admin refused (owner-only, 42501).
      const asMember = await attemptSql(appUrl, (c) => enterUser(c, memberA, orgA), sqlStmt, ['email', 'probe@example.test']);
      expect(asMember).toMatchObject({ ok: false, code: '42501' });
      const asAdmin = await attemptSql(appUrl, (c) => enterUser(c, adminA, orgA), sqlStmt, ['email', 'probe@example.test']);
      expect(asAdmin).toMatchObject({ ok: false, code: '42501' });
      // Worker system & agent contexts lack EXECUTE privilege (42501).
      const asSys = await attemptSql(
        workerUrl,
        (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]),
        sqlStmt,
        ['email', 'probe@example.test'],
      );
      expect(asSys).toMatchObject({ ok: false, code: '42501' });
      const asAgent = await attemptSql(
        workerUrl,
        (c) => c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgA, orgAgentId, orgAgentRunId]),
        sqlStmt,
        ['email', 'probe@example.test'],
      );
      expect(asAgent).toMatchObject({ ok: false, code: '42501' });
      // Invalid kind rejected with 22023 even for owner.
      const invalidKind = await attemptSql(appUrl, (c) => enterUser(c, ownerA, orgA), sqlStmt, ['bogus', 'probe@example.test']);
      expect(invalidKind).toMatchObject({ ok: false, code: '22023' });
    }
  });

  it('redacts personal data across all org members in member_vy_channel.name, clamps to 80 chars, and isolates admins/cross-org', async () => {
    const piiEmail = 'khach-vy-13588@example.test';
    const shortEmail = 'a@test';
    const shortNum = '87654321';

    const chanOwner = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: `Hồ sơ ${piiEmail} mã ${shortNum}` },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    // Member A's private channel with the customer email plus an 8-digit short number,
    // and a second channel near 80 chars whose replacement ('[đã xóa]', 8 chars > 'a@test', 6 chars) expands past 80 chars.
    const chanMemberPii = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: `Riêng A ${piiEmail} số ${shortNum}` },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const chanMemberLong = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: `${'K'.repeat(73)} ${shortEmail}` },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    // Org B channel with the same email must stay completely untouched by Org A's erasure.
    const chanOrgBPii = await appRt.execute<VyChannelView>(
      'kernel.vy.channel.create',
      { name: `Org B ${piiEmail}` },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );

    // Admin calling find sees neither Member A's channel rows nor privateVyChannels (zero probe oracle).
    const foundAdmin = await appRt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(foundAdmin.matches.some((m) => m.column === 'ludy_kernel.member_vy_channel.name')).toBe(false);
    expect(foundAdmin.privateVyChannels).toBeUndefined();

    // Owner calling find sees own channel in matches + count-only privateVyChannels: 1 (never Member A's channel text/ID).
    const foundOwner = await appRt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const ownerChanMatches = foundOwner.matches.filter((m) => m.column === 'ludy_kernel.member_vy_channel.name');
    expect(ownerChanMatches.map((m) => m.rowId)).toEqual([chanOwner.id]);
    expect(foundOwner.privateVyChannels).toBe(1);

    // Audit event for personal_data.find must never disclose privateVyChannels to admins.
    const findAudit = await admin((c) =>
      c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.personal_data.find'
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      ),
    );
    expect(findAudit.rows[0]?.detail).not.toHaveProperty('privateVyChannels');
    expect(findAudit.rows[0]?.detail).not.toHaveProperty('private_vy_channels');

    // Owner erases piiEmail: redacts BOTH ownerA's and memberA's channels across Org A, leaving Org B intact.
    const erased = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_kernel.member_vy_channel.name')?.rows).toBe(2);

    // Audit event for personal_data.erase records only ownerA's visible channel count (1), never memberA's private channel count.
    const eraseEmailAudit = await admin((c) =>
      c.query<{ detail: { erased?: Record<string, number> } }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.personal_data.erase'
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      ),
    );
    expect(eraseEmailAudit.rows[0]?.detail.erased?.['ludy_kernel.member_vy_channel.name']).toBe(1);

    const afterErase = await admin((c) =>
      c.query<{ id: string; name: string }>(
        'SELECT id, name FROM ludy_kernel.member_vy_channel WHERE id = ANY($1::uuid[])',
        [[chanOwner.id, chanMemberPii.id, chanOrgBPii.id]],
      ),
    );
    const byId = new Map(afterErase.rows.map((r) => [r.id, r.name]));
    expect(byId.get(chanOwner.id)).toContain('[đã xóa]');
    expect(byId.get(chanOwner.id)).not.toContain(piiEmail);
    expect(byId.get(chanOwner.id)).toContain(shortNum);
    expect(byId.get(chanMemberPii.id)).toContain('[đã xóa]');
    expect(byId.get(chanMemberPii.id)).not.toContain(piiEmail);
    expect(byId.get(chanMemberPii.id)).toContain(shortNum);
    expect(byId.get(chanOrgBPii.id)).toBe(`Org B ${piiEmail}`);

    // Clamping test: redacting shortEmail ('a@test' -> '[đã xóa]') in an 80-char name succeeds and stays within 1..80 chars.
    const erasedLong = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: shortEmail },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erasedLong.erased.find((e) => e.column === 'ludy_kernel.member_vy_channel.name')?.rows).toBe(1);
    const eraseLongAudit = await admin((c) =>
      c.query<{ detail: { erased?: Record<string, number> } }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.personal_data.erase'
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      ),
    );
    expect(eraseLongAudit.rows[0]?.detail.erased?.['ludy_kernel.member_vy_channel.name']).toBeUndefined();
    const afterLong = await admin((c) =>
      c.query<{ name: string }>('SELECT name FROM ludy_kernel.member_vy_channel WHERE id = $1', [chanMemberLong.id]),
    );
    expect(afterLong.rows[0]?.name).not.toContain(shortEmail);
    expect([...(afterLong.rows[0]?.name.trim() ?? '')].length).toBeGreaterThanOrEqual(1);
    expect([...(afterLong.rows[0]?.name.trim() ?? '')].length).toBeLessThanOrEqual(80);

    // 8-digit short number: not redacted in place; kept reports 2 rows (1 owner + 1 member, zero double-counting),
    // while audit_event kept omits Member A's hidden channel count (records only owner's 1 visible row).
    const erasedShort = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: shortNum },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erasedShort.erased.some((e) => e.column === 'ludy_kernel.member_vy_channel.name')).toBe(false);
    expect(erasedShort.kept.find((k) => k.column === 'ludy_kernel.member_vy_channel.name')?.rows).toBe(2);

    const eraseShortAudit = await admin((c) =>
      c.query<{ detail: { kept?: Record<string, number> } }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'kernel.personal_data.erase'
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      ),
    );
    expect(eraseShortAudit.rows[0]?.detail.kept?.['ludy_kernel.member_vy_channel.name']).toBe(1);
  });

  it('purges Org A member_vy_channel and member_coworker_thread in ludy_kernel.org_purge without touching Org B', async () => {
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgA,
          new Date(Date.now() - 36 * dayMs),
          ownerA,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const bChansBefore = Number(
      (
        await admin((c) =>
          c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.member_vy_channel WHERE org_id = $1', [orgB]),
        )
      ).rows[0]?.n ?? 0,
    );
    expect(bChansBefore).toBeGreaterThanOrEqual(2);

    const outcome = await purgeOrg(workerRt, 30, { ref: orgA, reason: 'vy-channels invariant purge test' });
    expect(outcome.kind).toBe('purged');
    if (outcome.kind === 'purged') {
      expect(outcome.result.counts.deleted['ludy_kernel.member_vy_channel']).toBeGreaterThanOrEqual(1);
      expect(outcome.result.counts.deleted['ludy_kernel.member_coworker_thread']).toBeGreaterThanOrEqual(1);
    }

    const remaining = await admin((c) =>
      c.query<{ a_chans: string; a_threads: string; b_chans: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_kernel.member_vy_channel WHERE org_id = $1) AS a_chans,
                (SELECT count(*)::text FROM ludy_kernel.member_coworker_thread WHERE org_id = $1) AS a_threads,
                (SELECT count(*)::text FROM ludy_kernel.member_vy_channel WHERE org_id = $2) AS b_chans`,
        [orgA, orgB],
      ),
    );
    expect(Number(remaining.rows[0]?.a_chans)).toBe(0);
    expect(Number(remaining.rows[0]?.a_threads)).toBe(0);
    expect(Number(remaining.rows[0]?.b_chans)).toBe(bChansBefore);
  });
});
