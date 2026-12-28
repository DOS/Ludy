// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13441, Refs #13379):
// ludy_kernel.agent_playbook schema, RLS, agent_write_guard, immutable trigger, runtime RBAC,
// cross-org isolation, UNIQUE(org_id, coworker_key), org_purge cleanup, and agent.profile.get budget secrecy
// on real PostgreSQL 17 login roles (ludy_app for users, ludy_worker for system and agents).
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AgentPlaybookView, AgentProfile } from '@ludy/kernel-contract';
import { Runtime, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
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

suite('AI Coworker agent_playbook RLS, write guards, immutability, profile secrecy, and org_purge (#13441)', () => {
  const dbName = `ludy_test_playbook_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let viewerA = '';
  let ownerB = '';
  let orgAgentId = '';
  let orgRunId = '';
  let vyAgentId = '';
  let vyRunId = '';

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

  async function asUserSql<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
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

  async function attemptUserSql(
    orgId: string,
    userId: string,
    text: string,
    params: unknown[],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const res = await c.query(text, params);
      await c.query('COMMIT');
      return { ok: true, rowCount: res.rowCount ?? 0 };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      const pgErr = err as { code?: string; message?: string };
      return { ok: false, code: pgErr.code ?? 'UNKNOWN', message: pgErr.message ?? String(err) };
    } finally {
      await c.end();
    }
  }

  async function asWorkerContext<T>(
    enter: (c: pg.Client) => Promise<void>,
    fn: (c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const c = createDbClient({ connectionString: workerUrl }, dbIds);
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

  async function attemptWorkerContext(
    enter: (c: pg.Client) => Promise<void>,
    text: string,
    params: unknown[],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> {
    const c = createDbClient({ connectionString: workerUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enter(c);
      const res = await c.query(text, params);
      await c.query('COMMIT');
      return { ok: true, rowCount: res.rowCount ?? 0 };
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      const pgErr = err as { code?: string; message?: string };
      return { ok: false, code: pgErr.code ?? 'UNKNOWN', message: pgErr.message ?? String(err) };
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    const maint = new pg.Client({ connectionString: ADMIN });
    await maint.connect();
    try {
      await maint.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await maint.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate(adminUrl, MIGRATIONS);
    const adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();
    try {
      dbIds = await resolveDbIdentifiers(adminClient);
      await setActiveRolePasswords(adminClient, dbIds, { app: 'ludy_app_pw', worker: 'ludy_worker_pw' });
    } finally {
      await adminClient.end();
    }

    const mkUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appUrl = mkUrl(dbIds.appRole, 'ludy_app_pw');
    workerUrl = mkUrl(dbIds.workerRole, 'ludy_worker_pw');

    const appPool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl, max: 6 }, dbIds);
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    const commands = [...kernelCommands, orgPurgeCommand];
    const queries = kernelQueries({ inboundDomain: null });

    appRt = new Runtime(appDb, noBlobs, { manifests: TEST_MANIFESTS });
    appRt.register({ commands, queries });

    workerRt = new Runtime(workerDb, noBlobs, { manifests: TEST_MANIFESTS });
    workerRt.register({ commands, queries });

    ownerA = await upsertIdentity(appDb, { email: 'owner-a@playbook.test', displayName: 'Owner A' });
    adminA = await upsertIdentity(appDb, { email: 'admin-a@playbook.test', displayName: 'Admin A' });
    memberA = await upsertIdentity(appDb, { email: 'member-a@playbook.test', displayName: 'Member A' });
    viewerA = await upsertIdentity(appDb, { email: 'viewer-a@playbook.test', displayName: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { email: 'owner-b@playbook.test', displayName: 'Owner B' });

    orgA = (await createOrg(appDb, { slug: 'playbook-org-a', name: 'Playbook Org A', ownerId: ownerA })).orgId;
    orgB = (await createOrg(appDb, { slug: 'playbook-org-b', name: 'Playbook Org B', ownerId: ownerB })).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1::uuid, $2::uuid, 'admin'),
         ($1::uuid, $3::uuid, 'member'),
         ($1::uuid, $4::uuid, 'viewer')`,
        [orgA, adminA, memberA, viewerA],
      );

      // Provision one org-chart agent + running ai_run and one member_vy agent + running ai_run for context tests.
      const tpl = await c.query<{ key: string; module: string; role_key: string }>(
        `SELECT key, module, role_key FROM ludy_kernel.agent_template WHERE key <> 'kernel.member_vy' ORDER BY key LIMIT 1`,
      );
      const t = tpl.rows[0];
      if (!t) throw new Error('expected at least one non-vy agent_template');

      const ag = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.agent (org_id, template_key, display_name, status, max_risk, daily_run_cap, kind)
         VALUES ($1::uuid, $2, 'Ly Test', 'active', 'R1', 100, 'org_chart') RETURNING id`,
        [orgA, t.key],
      );
      orgAgentId = ag.rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, status)
         VALUES ($1::uuid, 'Bookkeeper', $2, $3, $4::uuid, 'active')`,
        [orgA, t.module, t.role_key, orgAgentId],
      );
      const r1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.ai_run (org_id, agent_id, module, status, expires_at)
         VALUES ($1::uuid, $2::uuid, $3, 'running', now() + interval '10 minutes') RETURNING id`,
        [orgA, orgAgentId, t.module],
      );
      orgRunId = r1.rows[0]!.id;

      const vyAg = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.agent (org_id, template_key, display_name, status, max_risk, daily_run_cap, kind, member_user_id)
         VALUES ($1::uuid, 'kernel.member_vy', 'Vy Member', 'active', 'R0', 100, 'member_vy', $2::uuid) RETURNING id`,
        [orgA, ownerA],
      );
      vyAgentId = vyAg.rows[0]!.id;
      const r2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.ai_run (org_id, agent_id, module, status, expires_at)
         VALUES ($1::uuid, $2::uuid, 'kernel', 'running', now() + interval '10 minutes') RETURNING id`,
        [orgA, vyAgentId],
      );
      vyRunId = r2.rows[0]!.id;
    });

    // Seed an org-level AI budget so profile secrecy test verifies owner/admin sees it while member/viewer gets null.
    await appRt.execute(
      'kernel.agent.budget.set',
      { scope: 'org', target: '*', monthlyLimit: '500000', warnPercent: 80, hardStop: true },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => {});
    const maint = new pg.Client({ connectionString: ADMIN });
    await maint.connect();
    try {
      await maint.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await maint.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await maint.end();
    }
  });

  it('allows owner/admin playbook upsert with version bump, audit metadata, and UNIQUE(org_id, coworker_key)', async () => {
    const v1 = await appRt.execute<AgentPlaybookView>(
      'kernel.agent.playbook.upsert',
      {
        coworkerKey: 'finance',
        title: 'SOP Ke toan SME VN',
        instructions: 'Phan loai hoa don theo TT133, nhac duyet truoc han thue.',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(v1.coworkerKey).toBe('finance');
    expect(v1.version).toBe(1);
    expect(v1.updatedBy).toBe(ownerA);

    const v2 = await appRt.execute<AgentPlaybookView>(
      'kernel.agent.playbook.upsert',
      {
        coworkerKey: 'finance',
        title: 'SOP Ke toan SME VN (cap nhat)',
        instructions: 'Chi ghi nhan hoa don hop le co MST khop.',
      },
      { actor: asUser(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(v2.id).toBe(v1.id);
    expect(v2.version).toBe(2);
    expect(v2.updatedBy).toBe(adminA);

    // Duplicate direct INSERT for same (org_id, coworker_key) must hit UNIQUE violation (23505).
    const dup = await attemptUserSql(
      orgA,
      ownerA,
      `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'finance', 'Dup', 'Dup')`,
      [orgA],
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.code).toBe('23505');

    // Audit row records IDs/lengths only, never raw instructions prose.
    const auditRows = await admin(async (c) => {
      const res = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1::uuid AND command = 'kernel.agent.playbook.upsert' AND outcome = 'ok'
          ORDER BY occurred_at DESC LIMIT 1`,
        [orgA],
      );
      return res.rows;
    });
    expect(auditRows.length).toBe(1);
    expect(auditRows[0]?.detail.coworker_key).toBe('finance');
    expect(auditRows[0]?.detail.version).toBe(2);
    expect(JSON.stringify(auditRows[0]?.detail)).not.toContain('MST khop');
  });

  it('enforces member/viewer read-only access (SELECT allowed, INSERT/UPDATE/DELETE denied)', async () => {
    for (const userId of [memberA, viewerA]) {
      const rows = await asUserSql(orgA, userId, async (c) => {
        const res = await c.query<{ coworker_key: string; version: number }>(
          `SELECT coworker_key, version FROM ludy_kernel.agent_playbook WHERE org_id = $1::uuid`,
          [orgA],
        );
        return res.rows;
      });
      expect(rows.some((r) => r.coworker_key === 'finance')).toBe(true);

      const ins = await attemptUserSql(
        orgA,
        userId,
        `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'sales', 'No', 'No')`,
        [orgA],
      );
      expect(ins.ok).toBe(false);

      const upd = await attemptUserSql(
        orgA,
        userId,
        `UPDATE ludy_kernel.agent_playbook SET title = 'Hacked' WHERE org_id = $1::uuid AND coworker_key = 'finance'`,
        [orgA],
      );
      expect(upd.ok ? upd.rowCount : 0).toBe(0);

      const del = await attemptUserSql(
        orgA,
        userId,
        `DELETE FROM ludy_kernel.agent_playbook WHERE org_id = $1::uuid AND coworker_key = 'finance'`,
        [orgA],
      );
      expect(del.ok ? del.rowCount : 0).toBe(0);

      await expect(
        appRt.execute(
          'kernel.agent.playbook.upsert',
          { coworkerKey: 'sales', title: 'Blocked', instructions: 'Blocked' },
          { actor: asUser(userId), orgId: orgA, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('blocks org-chart agent and member_vy from reading (0 rows) and writing (AGENT_FORBIDDEN)', async () => {
    const enterOrgAgent = async (c: pg.Client) => {
      await c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgA, orgAgentId, orgRunId]);
    };
    const enterMemberVy = async (c: pg.Client) => {
      await c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgA, vyAgentId, vyRunId]);
    };

    for (const enter of [enterOrgAgent, enterMemberVy]) {
      const selected = await asWorkerContext(enter, async (c) => {
        const res = await c.query(`SELECT id FROM ludy_kernel.agent_playbook`);
        return res.rows;
      });
      expect(selected).toHaveLength(0);

      const ins = await attemptWorkerContext(
        enter,
        `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'gm', 'Bad', 'Bad')`,
        [orgA],
      );
      expect(ins.ok).toBe(false);
      if (!ins.ok) expect(ins.message).toContain('AGENT_FORBIDDEN');

      const upd = await attemptWorkerContext(
        enter,
        `UPDATE ludy_kernel.agent_playbook SET title = 'Bad' WHERE org_id = $1::uuid`,
        [orgA],
      );
      expect(upd.ok ? upd.rowCount : 0).toBe(0);
      if (!upd.ok) expect(upd.message).toContain('AGENT_FORBIDDEN');

      const del = await attemptWorkerContext(
        enter,
        `DELETE FROM ludy_kernel.agent_playbook WHERE org_id = $1::uuid`,
        [orgA],
      );
      expect(del.ok ? del.rowCount : 0).toBe(0);
      if (!del.ok) expect(del.message).toContain('AGENT_FORBIDDEN');
    }
  });

  it('allows system writes and enforces immutable columns and CHECK constraints', async () => {
    const enterSystem = async (c: pg.Client) => {
      await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
    };
    const sysIns = await attemptWorkerContext(
      enterSystem,
      `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'gm', 'Vy SOP', 'Coordinate cleanly')`,
      [orgA],
    );
    expect(sysIns.ok).toBe(true);

    // Immutable coworker_key update must raise PLAYBOOK_IMMUTABLE.
    const imm = await attemptUserSql(
      orgA,
      ownerA,
      `UPDATE ludy_kernel.agent_playbook SET coworker_key = 'sales' WHERE org_id = $1::uuid AND coworker_key = 'gm'`,
      [orgA],
    );
    expect(imm.ok).toBe(false);
    if (!imm.ok) expect(imm.message).toContain('PLAYBOOK_IMMUTABLE');

    // CHECK constraints enforce length caps.
    const tooLongTitle = await attemptUserSql(
      orgA,
      ownerA,
      `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'marketing', $2, 'ok')`,
      [orgA, 'x'.repeat(121)],
    );
    expect(tooLongTitle.ok).toBe(false);

    const tooLongInstructions = await attemptUserSql(
      orgA,
      ownerA,
      `INSERT INTO ludy_kernel.agent_playbook (org_id, coworker_key, title, instructions) VALUES ($1::uuid, 'marketing', 'Ok', $2)`,
      [orgA, 'x'.repeat(4001)],
    );
    expect(tooLongInstructions.ok).toBe(false);
  });

  it('enforces cross-org isolation, agent.profile.get budget secrecy, and org_purge cleanup', async () => {
    const orgBPlaybook = await appRt.execute<AgentPlaybookView>(
      'kernel.agent.playbook.upsert',
      { coworkerKey: 'finance', title: 'Org B SOP', instructions: 'Org B only' },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );
    expect(orgBPlaybook.version).toBe(1);

    // Owner A cannot see Org B's rows; Owner B cannot see Org A's rows.
    const rowsForA = await asUserSql(orgA, ownerA, async (c) => {
      const res = await c.query<{ org_id: string }>(`SELECT org_id FROM ludy_kernel.agent_playbook`);
      return res.rows;
    });
    expect(rowsForA.every((r) => r.org_id === orgA)).toBe(true);

    // agent.profile.get returns budgets for owner/admin and null for member/viewer.
    const ownerProfile = await appRt.query<AgentProfile>(
      'kernel.agent.profile.get',
      { coworkerKey: 'finance' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerProfile.playbook?.title).toBe('SOP Ke toan SME VN (cap nhat)');
    expect(ownerProfile.canEditPlaybook).toBe(true);
    expect(Array.isArray(ownerProfile.budgets)).toBe(true);
    expect(ownerProfile.routines).toEqual([]);

    const memberProfile = await appRt.query<AgentProfile>(
      'kernel.agent.profile.get',
      { coworkerKey: 'finance' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberProfile.playbook?.title).toBe('SOP Ke toan SME VN (cap nhat)');
    expect(memberProfile.canEditPlaybook).toBe(false);
    expect(memberProfile.budgets).toBeNull();

    // org_purge deletes Org A's playbooks while preserving Org B's playbooks.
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
    const outcome = await purgeOrg(workerRt, 30, { ref: orgA, reason: 'agent-playbook invariant purge test' });
    expect(outcome.kind).toBe('purged');
    if (outcome.kind === 'purged') {
      expect(outcome.result.counts.deleted['ludy_kernel.agent_playbook']).toBeGreaterThanOrEqual(2);
    }

    const remaining = await admin(async (c) => {
      const res = await c.query<{ org_id: string }>(`SELECT org_id FROM ludy_kernel.agent_playbook ORDER BY org_id`);
      return res.rows;
    });
    expect(remaining.some((r) => r.org_id === orgA)).toBe(false);
    expect(remaining.some((r) => r.org_id === orgB)).toBe(true);
  });
});
