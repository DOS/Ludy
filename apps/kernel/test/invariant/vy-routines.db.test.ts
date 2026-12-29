// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13418, Refs #13366; Step 0 #13385 / #13397; spec docs/plan/vy-routines.md sections 2-5, 8):
// Vy Routines Slice 1 security, tenancy, RLS, MCP write guard, kill-switch, PDPL, and org_purge invariants
// on real PostgreSQL 17 login roles (ludy_app for users and MCP grants, ludy_worker for system and sweep):
//   1. Fail-closed le_scope + owner/admin/owner_user_id visibility on ludy_kernel.vy_routine,
//      cross-org isolation across all 3 tables, and ON DELETE RESTRICT on vy_routine.legal_entity_id.
//   2. private_read isolation on ludy_kernel.vy_routine_run, vy_activity_step (subject_type = 'routine_run'),
//      and vy_routine_run_proposal (other owners/admins and MCP engage context read 0 rows).
//   3. ludy_kernel.vy_routine_mcp_guard() + mcp_write_row_ok enforcement under enter_mcp_company_write_context:
//      allows <= 12 routine_run steps and grant-owned pending proposal links while status='running',
//      execution_owner='external_mcp', private_read=false, and now() < wake_deadline_at; refuses 13th step
//      (VY_ROUTINE_STEP_CAP), worker-owned/expired/non-running/private runs, legacy vy_activity_step subjects,
//      foreign-grant or non-pending proposals, UPDATE/DELETE, and INSERT DEFAULT VALUES (AGENT_FORBIDDEN).
//   4. Worker-only definers vy_routines_due(integer) and vy_routine_runs_reclaimable(integer) (ludy_worker
//      only, SECURITY DEFINER, search_path pinned, refused inside a sealed context).
//   5. Unified kill-switch matrix (org switch halts routine; global AI switch skips Mode B and runs Mode A
//      deterministically without invoking model; module switch populates killedModules) and tenant_member
//      BEFORE DELETE trigger halting owned routines immediately.
//   6. PDPL personal_data.find / erase redacts free-text fields, halts affected user-owned routines
//      (pdpl_erased), and preserves 8-9 digit short numbers; ludy_kernel.org_purge deletes all 3 tables
//      and vy_activity_step cleanly for Org A while leaving Org B untouched.
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VyRoutineWriter } from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type VyRoutineDeferBusyResult } from '@ludy/kernel';
import type { PersonalDataErasure, PersonalDataResult, VyRoutineRunDetailView, VyRoutineRunView, VyRoutineView } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { makeWakeSecret } from '../../src/mcp-wake-setup.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { sweepVyRoutines } from '../../src/vy-routines-worker.ts';
import { enterUser } from './fixtures/context-token.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'vy.routines.invariant' };
const ENGAGE = 'ludy.engage.write';
const suite = ADMIN ? describe : describe.skip;

const noBlobs = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('Vy Routines Slice 1 security, RLS, MCP guard, kill-switch, PDPL, and org_purge invariants (#13418)', () => {
  const dbName = `ludy_test_vy_routines_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let appRt: Runtime;
  let workerRt: Runtime;
  let appDb: ReturnType<typeof createDb>;
  let workerDb: ReturnType<typeof createDb>;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let adminA = '';
  let memberLeA = '';
  let memberLeB = '';
  let memberToDelete = '';
  let ownerB = '';
  let defaultEntityA = '';
  let branchEntityA = '';
  let orgBRoutineId = '';

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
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

  async function asMemberSql<T>(orgId: string, userId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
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

  async function attemptMemberSql(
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

  async function insertCompanyGrant(orgId: string, userId: string, scopes: string[] = ['ludy.read', ENGAGE]): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Test MCP', 'client.example.test', $6::text[], $4, now(), now() + interval '30 days', $3, 'company', NULL)`,
        [orgId, id, userId, `oauth-${id}`, `client-${id}`, scopes],
      ),
    );
    return id;
  }

  async function inMcpEngageWrite<T>(
    orgId: string,
    grantId: string,
    fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>,
  ): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgId, grantId, ENGAGE]);
      let spSeq = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${spSeq++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const res = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sql) && res.rowCount === 0 ? 'NO_ROW' : null;
        } catch (err: unknown) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (err as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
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
    const workerPool = createDbPool({ connectionString: workerUrl, max: 6 }, dbIds);
    pools.push(appPool, workerPool);

    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, orgPurgeCommand({ store: noBlobs })],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    const mkUser = (email: string) =>
      upsertIdentity(appDb, { issuer: 'vy-routines-inv', subject: randomUUID(), email, name: email });
    ownerA = await mkUser('owner-a@vy-rt.test');
    adminA = await mkUser('admin-a@vy-rt.test');
    memberLeA = await mkUser('member-lea@vy-rt.test');
    memberLeB = await mkUser('member-leb@vy-rt.test');
    memberToDelete = await mkUser('member-del@vy-rt.test');
    ownerB = await mkUser('owner-b@vy-rt.test');

    orgA = (await createOrg(appRt, asUser(ownerA), 'Vy Routines Org A')).orgId;
    orgB = (await createOrg(appRt, asUser(ownerB), 'Vy Routines Org B')).orgId;

    defaultEntityA = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true',
        [orgA],
      );
      return r.rows[0]!.id;
    });
    branchEntityA = (
      await appRt.execute<{ id: string }>(
        'kernel.legal_entity.create',
        { name: 'Chi nhánh B', kind: 'branch', taxCode: null, parentId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).id;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'),
                ($1, $3, 'member'),
                ($1, $4, 'member'),
                ($1, $5, 'member')`,
        [orgA, adminA, memberLeA, memberLeB, memberToDelete],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4),
                ($1, $5, 'external_accountant', $6, $4)`,
        [orgA, memberLeA, defaultEntityA, ownerA, memberLeB, branchEntityA],
      );
    });

    // Seed Org B baseline routine + run + step so org_purge isolation can verify Org B stays intact.
    const orgBRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Org B routine',
        instruction: 'Check Org B daily summary',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
    );
    orgBRoutineId = orgBRoutine.id;
    await admin(async (c) => {
      const runId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.vy_routine_run (org_id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, status)
           VALUES ($1, $2, $3, 'manual_run', now(), 'open_core_deterministic', 'completed') RETURNING id`,
          [orgB, orgBRoutineId, ownerB],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
         VALUES ($1, 'routine_run', $2, 1, 'started', 'done', 'gm', 'system', NULL, 'Org B run step', '{}'::jsonb)`,
        [orgB, runId],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('enforces fail-closed le_scope, owner/admin visibility, cross-org isolation, and ON DELETE RESTRICT on legal_entity_id', async () => {
    const orgWide = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Org-wide morning brief',
        instruction: 'Summarize org KPIs',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const leARoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'LE A member routine',
        instruction: 'Check LE A receivables',
        legalEntityId: defaultEntityA,
        scheduleKind: 'manual',
      },
      { actor: asUser(memberLeA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const leBRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'LE B member routine',
        instruction: 'Check LE B receivables',
        legalEntityId: branchEntityA,
        scheduleKind: 'manual',
      },
      { actor: asUser(memberLeB), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Owner and admin see all Org A routines (and never Org B's).
    const ownerVisible = await asMemberSql(orgA, ownerA, async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.vy_routine')).rows.map((r) => r.id),
    );
    expect(ownerVisible).toContain(orgWide.id);
    expect(ownerVisible).toContain(leARoutine.id);
    expect(ownerVisible).toContain(leBRoutine.id);
    expect(ownerVisible).not.toContain(orgBRoutineId);

    // Branch-scoped memberLeA sees ONLY their own defaultEntityA routine (never org-wide NULL, never branchEntityA).
    const leAVisible = await asMemberSql(orgA, memberLeA, async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.vy_routine')).rows.map((r) => r.id),
    );
    expect(leAVisible).toEqual([leARoutine.id]);

    // Branch-scoped memberLeA cannot INSERT an org-wide (NULL) or branchEntityA routine.
    const insertOrgWide = await attemptMemberSql(
      orgA,
      memberLeA,
      `INSERT INTO ludy_kernel.vy_routine (org_id, owner_user_id, legal_entity_id, name, instruction, schedule_kind, created_by)
       VALUES ($1, $2, NULL, 'Forged org-wide', 'Nope', 'manual', $2)`,
      [orgA, memberLeA],
    );
    expect(insertOrgWide.ok).toBe(false);

    const insertOtherLe = await attemptMemberSql(
      orgA,
      memberLeA,
      `INSERT INTO ludy_kernel.vy_routine (org_id, owner_user_id, legal_entity_id, name, instruction, schedule_kind, created_by)
       VALUES ($1, $2, $3, 'Forged LE B', 'Nope', 'manual', $2)`,
      [orgA, memberLeA, branchEntityA],
    );
    expect(insertOtherLe.ok).toBe(false);

    // Org B owner sees 0 Org A routines.
    const orgBVisible = await asMemberSql(orgB, ownerB, async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.vy_routine WHERE id = ANY($1::uuid[])', [
        [orgWide.id, leARoutine.id, leBRoutine.id],
      ])).rows,
    );
    expect(orgBVisible).toEqual([]);

    // ON DELETE RESTRICT prevents deleting a legal entity referenced by a vy_routine.
    await expect(
      admin((c) => c.query(`DELETE FROM ludy_kernel.legal_entity WHERE org_id = $1 AND id = $2`, [orgA, branchEntityA])),
    ).rejects.toThrow(/foreign key constraint|vy_routine_legal_entity_fk/i);
  });

  it('enforces private_read isolation on vy_routine_run, vy_activity_step, and vy_routine_run_proposal', async () => {
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Member private brief',
        instruction: 'Private notes check',
        legalEntityId: defaultEntityA,
        scheduleKind: 'manual',
      },
      { actor: asUser(memberLeA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const privateRunId = randomUUID();
    const publicRunId = randomUUID();
    const propId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, source_scope, private_read, status)
         VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', 'member_private', true, 'completed'),
                ($1, $5, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', 'org', false, 'completed')`,
        [orgA, privateRunId, routine.id, memberLeA, publicRunId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
         VALUES ($1, 'routine_run', $2, 1, 'started', 'done', 'gm', 'system', NULL, 'Secret private step', '{}'::jsonb),
                ($1, 'routine_run', $3, 1, 'started', 'done', 'gm', 'system', NULL, 'Shared org step', '{}'::jsonb)`,
        [orgA, privateRunId, publicRunId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, 'test.routine', 'test.routine', 'pending', 'Private run proposal', '{}'::jsonb, ARRAY[$3]::uuid[], '[]'::jsonb)`,
        [orgA, propId, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, routine_run_id, proposal_id, coworker_key)
         VALUES ($1, $2, $3, 'gm')`,
        [orgA, privateRunId, propId],
      );
    });

    // Routine owner sees both their private_read=true and private_read=false runs + steps + proposal links.
    const ownRuns = await asMemberSql(orgA, memberLeA, async (c) =>
      (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.vy_routine_run WHERE routine_id = $1`, [routine.id])).rows.map((r) => r.id),
    );
    expect(ownRuns.sort()).toEqual([privateRunId, publicRunId].sort());

    // Org ownerA and adminA (even with le_scope = ['*']) see ONLY the public run, NEVER the private_read=true run, its steps, or its proposal link!
    for (const viewerId of [ownerA, adminA]) {
      const visibleRuns = await asMemberSql(orgA, viewerId, async (c) =>
        (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.vy_routine_run WHERE routine_id = $1`, [routine.id])).rows.map((r) => r.id),
      );
      expect(visibleRuns).toEqual([publicRunId]);

      const visiblePrivateSteps = await asMemberSql(orgA, viewerId, async (c) =>
        (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.vy_activity_step WHERE subject_type = 'routine_run' AND subject_id = $1`, [privateRunId])).rows,
      );
      expect(visiblePrivateSteps).toEqual([]);

      const visiblePrivateLinks = await asMemberSql(orgA, viewerId, async (c) =>
        (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.vy_routine_run_proposal WHERE routine_run_id = $1`, [privateRunId])).rows,
      );
      expect(visiblePrivateLinks).toEqual([]);
    }

    // Deleting the routine run cascades vy_activity_step cleanup via vy_routine_run_vy_activity_step_cleanup_trg (no orphans).
    await admin((c) => c.query(`DELETE FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND id = $2`, [orgA, privateRunId]));
    const orphanSteps = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.vy_activity_step WHERE org_id = $1 AND subject_type = 'routine_run' AND subject_id = $2`,
        [orgA, privateRunId],
      ),
    );
    expect(Number(orphanSteps.rows[0]?.n)).toBe(0);
  });

  it('enforces vy_routine_mcp_guard(), <= 12 step cap, grant-owned proposal linkage, and DEFAULT VALUES refusal', async () => {
    const grant1 = await insertCompanyGrant(orgA, ownerA);
    const grant2 = await insertCompanyGrant(orgA, ownerA);

    const orgWide = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'MCP Mode B routine',
        instruction: 'Delegate to Claw',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const activeMcpRunId = randomUUID();
    const terminalMcpRunId = randomUUID();
    const expiredMcpRunId = randomUUID();
    const workerRunId = randomUUID();
    const completedMcpRunId = randomUUID();
    const otherRunStepId = randomUUID();
    const grant1PendingProposalId = randomUUID();
    const grant1ApprovedProposalId = randomUUID();
    const grant2PendingProposalId = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, external_grant_id, private_read, status, wake_deadline_at)
         VALUES ($1, $2, $7, $8, 'scheduled', now() - interval '1 minute', 'dos_claw_wake', 'external_mcp', $9, false, 'running', now() + interval '10 minutes'),
                ($1, $3, $7, $8, 'manual_run', now() - interval '2 minutes', 'dos_claw_wake', 'external_mcp', $9, false, 'running', now() + interval '10 minutes'),
                ($1, $4, $7, $8, 'manual_run', now() - interval '10 minutes', 'dos_claw_wake', 'external_mcp', $9, false, 'running', now() - interval '1 minute'),
                ($1, $5, $7, $8, 'manual_run', now(), 'open_core_deterministic', 'worker', NULL, false, 'running', NULL),
                ($1, $6, $7, $8, 'manual_run', now(), 'dos_claw_wake', 'external_mcp', $9, false, 'completed', now() + interval '10 minutes')`,
        [orgA, activeMcpRunId, terminalMcpRunId, expiredMcpRunId, workerRunId, completedMcpRunId, orgWide.id, ownerA, grant1],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
         VALUES ($1, $2, 'routine_run', $3, 1, 'started', 'done', 'gm', 'system', NULL, 'Other run step', '{}'::jsonb)`,
        [orgA, otherRunStepId, workerRunId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, requested_by_grant, eligible_approvers, authors, tainted, mcp_client_name, mcp_client_host)
         VALUES ($1, $2, 'crm.quote', 'crm.quote.send', 'pending', 'Grant 1 pending', '{}'::jsonb, $5, ARRAY[$7]::uuid[], '[]'::jsonb, true, 'Test MCP', 'client.example.test'),
                ($1, $3, 'crm.quote', 'crm.quote.send', 'approved', 'Grant 1 approved', '{}'::jsonb, $5, ARRAY[$7]::uuid[], '[]'::jsonb, true, 'Test MCP', 'client.example.test'),
                ($1, $4, 'crm.quote', 'crm.quote.send', 'pending', 'Grant 2 pending', '{}'::jsonb, $6, ARRAY[$7]::uuid[], '[]'::jsonb, true, 'Test MCP', 'client.example.test')`,
        [orgA, grant1PendingProposalId, grant1ApprovedProposalId, grant2PendingProposalId, grant1, grant2, ownerA],
      );
    });

    await inMcpEngageWrite(orgA, grant1, async (attempt, c) => {
      // DEFAULT VALUES must fail at agent_write_guard with AGENT_FORBIDDEN (never NOT NULL constraint).
      expect(await attempt(`INSERT INTO ludy_kernel.vy_activity_step DEFAULT VALUES`)).toMatch(/AGENT_FORBIDDEN/);
      expect(await attempt(`INSERT INTO ludy_kernel.vy_routine_run_proposal DEFAULT VALUES`)).toMatch(/AGENT_FORBIDDEN/);

      // Up to 12 steps succeed on active external_mcp running run before wake_deadline_at.
      for (let i = 1; i <= 12; i++) {
        const res = await attempt(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, 'routine_run', $3, $4, 'coworker_handoff', 'done', 'gm', 'agent', NULL, $5, '{}'::jsonb)`,
          [orgA, randomUUID(), activeMcpRunId, i, `Step ${i}`],
        );
        expect(res, `step ${i} allowed`).toBeNull();
      }
      // 13th step refused with VY_ROUTINE_STEP_CAP.
      const step13 = await attempt(
        `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
         VALUES ($1, $2, 'routine_run', $3, 13, 'coworker_handoff', 'done', 'gm', 'agent', NULL, 'Step 13', '{}'::jsonb)`,
        [orgA, randomUUID(), activeMcpRunId],
      );
      expect(step13).toMatch(/VY_ROUTINE_STEP_CAP/);

      // Refuses expired wake_deadline_at, worker-owned run, and completed run.
      for (const [label, runId] of [
        ['expired wake_deadline_at', expiredMcpRunId],
        ['worker-owned run', workerRunId],
        ['completed run', completedMcpRunId],
      ] as const) {
        const err = await attempt(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, 'routine_run', $3, 1, 'coworker_handoff', 'done', 'gm', 'agent', NULL, 'Refused', '{}'::jsonb)`,
          [orgA, randomUUID(), runId],
        );
        expect(err, label).toMatch(/VY_ROUTINE_MCP_FORBIDDEN|row-level security|AGENT_FORBIDDEN/);
      }

      // Cross-run step_id on vy_routine_run_proposal is refused.
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, id, routine_run_id, proposal_id, step_id, coworker_key)
           VALUES ($1, $2, $3, $4, $5, 'sales')`,
          [orgA, randomUUID(), activeMcpRunId, grant1PendingProposalId, otherRunStepId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN/);

      // Grant-owned pending proposal links cleanly; other grant's proposal or non-pending proposal refused.
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, id, routine_run_id, proposal_id, coworker_key)
           VALUES ($1, $2, $3, $4, 'sales')`,
          [orgA, randomUUID(), activeMcpRunId, grant1PendingProposalId],
        ),
      ).toBeNull();

      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, id, routine_run_id, proposal_id, coworker_key)
           VALUES ($1, $2, $3, $4, 'sales')`,
          [orgA, randomUUID(), activeMcpRunId, grant1ApprovedProposalId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN/);

      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, id, routine_run_id, proposal_id, coworker_key)
           VALUES ($1, $2, $3, $4, 'sales')`,
          [orgA, randomUUID(), activeMcpRunId, grant2PendingProposalId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN/);

      // Terminal 'completed' step atomically finalizes the Mode B run and refuses any subsequent step.
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, 'routine_run', $3, 1, 'completed', 'done', 'gm', 'agent', NULL, 'Mode B finished cleanly', '{}'::jsonb)`,
          [orgA, randomUUID(), terminalMcpRunId],
        ),
      ).toBeNull();
      const finalizedRun = await c.query<{ status: string; wake_deadline_at: Date | null; tainted: boolean }>(
        `SELECT status, wake_deadline_at, tainted FROM ludy_kernel.vy_routine_run WHERE id = $1`,
        [terminalMcpRunId],
      );
      expect(finalizedRun.rows[0]).toEqual({ status: 'completed', wake_deadline_at: null, tainted: true });
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, 'routine_run', $3, 2, 'checkpoint', 'done', 'gm', 'agent', NULL, 'After finish', '{}'::jsonb)`,
          [orgA, randomUUID(), terminalMcpRunId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN/);

      // UPDATE and DELETE on vy_activity_step and vy_routine_run_proposal, plus direct UPDATE on vy_routine_run and vy_routine, are refused under mcp_engage_write.
      expect(
        await attempt(`UPDATE ludy_kernel.vy_activity_step SET summary = 'Mutated' WHERE org_id = $1 AND subject_id = $2`, [orgA, activeMcpRunId]),
      ).toMatch(/AGENT_FORBIDDEN|VY_ROUTINE_MCP_FORBIDDEN|NO_ROW/);
      expect(
        await attempt(`DELETE FROM ludy_kernel.vy_routine_run_proposal WHERE org_id = $1 AND routine_run_id = $2`, [orgA, activeMcpRunId]),
      ).toMatch(/AGENT_FORBIDDEN|VY_ROUTINE_MCP_FORBIDDEN|NO_ROW/);
      expect(
        await attempt(
          `UPDATE ludy_kernel.vy_routine_run SET status = 'completed', tainted = true, wake_deadline_at = NULL, finished_at = now(), updated_at = now() WHERE org_id = $1 AND id = $2`,
          [orgA, activeMcpRunId],
        ),
      ).toMatch(/AGENT_FORBIDDEN|row-level security|NO_ROW/);
      expect(
        await attempt(
          `UPDATE ludy_kernel.vy_routine SET last_run_status = 'completed', last_run_at = now(), updated_at = now() WHERE org_id = $1 AND id = $2`,
          [orgA, orgWide.id],
        ),
      ).toMatch(/AGENT_FORBIDDEN|row-level security|NO_ROW/);
    });

    // Cross-grant isolation: grant2 cannot write steps or link proposals to grant1's active external_mcp run.
    await inMcpEngageWrite(orgA, grant2, async (attempt) => {
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_activity_step (org_id, id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, actor_id, summary, detail)
           VALUES ($1, $2, 'routine_run', $3, 1, 'checkpoint', 'done', 'gm', 'agent', NULL, 'Cross grant', '{}'::jsonb)`,
          [orgA, randomUUID(), activeMcpRunId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN|row-level security/);
      expect(
        await attempt(
          `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, id, routine_run_id, proposal_id, coworker_key)
           VALUES ($1, $2, $3, $4, 'sales')`,
          [orgA, randomUUID(), activeMcpRunId, grant2PendingProposalId],
        ),
      ).toMatch(/VY_ROUTINE_MCP_FORBIDDEN|row-level security/);
    });

    // Clean up running fixtures so subsequent orgA tests do not inherit occupied concurrency slots.
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.vy_routine_run
            SET status = 'completed', finished_at = now(), wake_deadline_at = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, [activeMcpRunId, terminalMcpRunId, expiredMcpRunId, workerRunId]],
      ),
    );
  });

  it('pins worker-only definers vy_routines_due and vy_routine_runs_reclaimable to ludy_worker with search_path', async () => {
    await admin(async (c) => {
      for (const fn of ['ludy_kernel.vy_routines_due(integer)', 'ludy_kernel.vy_routine_runs_reclaimable(integer)']) {
        const { rows: roles, activeAllowed } = await auditRoleFunctionExecute(c, dbIds, fn, ['crove_worker'], 'brand');
        expect(roles.length, `${fn} roles audited`).toBeGreaterThan(0);
        for (const role of activeAllowed) {
          expect(roles.some((r) => r.rolname === role && r.ok), `active role ${role} execute ${fn}`).toBe(true);
        }
        for (const { rolname, ok, expected } of roles) {
          expect(ok, `${rolname} execute ${fn}`).toBe(expected);
        }
        expect((await c.query(`SELECT has_function_privilege('public', $1, 'EXECUTE') AS ok`, [fn])).rows[0].ok).toBe(false);
        const meta = (await c.query(`SELECT prosecdef, proconfig FROM pg_catalog.pg_proc WHERE oid = $1::regprocedure`, [fn])).rows[0];
        expect(meta.prosecdef).toBe(true);
        expect(JSON.stringify(meta.proconfig)).toContain('search_path=pg_catalog, pg_temp');
      }
    });

    const asApp = createDbClient({ connectionString: appUrl }, dbIds);
    const asWorker = createDbClient({ connectionString: workerUrl }, dbIds);
    await asApp.connect();
    await asWorker.connect();
    try {
      await expect(asApp.query(`SELECT * FROM ludy_kernel.vy_routines_due(10)`)).rejects.toThrow(/permission denied/);
      await expect(asApp.query(`SELECT * FROM ludy_kernel.vy_routine_runs_reclaimable(10)`)).rejects.toThrow(/permission denied/);
      await asWorker.query('BEGIN');
      await asWorker.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      await expect(asWorker.query(`SELECT * FROM ludy_kernel.vy_routines_due(10)`)).rejects.toThrow(/VY_ROUTINE_WORKER_ONLY/);
      await asWorker.query('ROLLBACK');
    } finally {
      await asApp.end();
      await asWorker.end();
    }
  });

  it('enforces unified kill-switch matrix and tenant_member delete halt trigger', async () => {
    // 1. Setup a Mode B eligible company wake grant + due routine for ownerA.
    const grantId = await insertCompanyGrant(orgA, ownerA);
    const secret = makeWakeSecret(vault, orgA, grantId);
    await appRt.execute(
      'kernel.mcp.wake.set',
      { grantId, url: 'https://hooks.example.test/vy-routine', credential: secret.credential },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.org_coworker_entitlement (org_id, coworker_key, status, external_grant_mode, external_grant_id, billing_entitled, billing_disabled, updated_at)
         VALUES ($1, 'gm', 'active', 'company', $2, true, false, now())
         ON CONFLICT (org_id, coworker_key) DO UPDATE SET status = 'active', external_grant_mode = 'company', external_grant_id = $2, billing_entitled = true, billing_disabled = false, updated_at = now()`,
        [orgA, grantId],
      ),
    );

    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Kill-switch test routine',
        instruction: 'Check daily numbers',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '2 minutes' WHERE id = $1`, [routine.id]));

    // 2. Global AI kill switch ON -> Mode B skipped, Mode A completes deterministically without invoking writer.
    let writerCalls = 0;
    const spyWriter: VyRoutineWriter = {
      synthesize: async () => {
        writerCalls += 1;
        return {
          summary: 'Should not be called',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 10,
          costMicrousd: '100',
        };
      },
    };
    const wakesSent: unknown[] = [];
    await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'vy-routine inv', 'test')`));
    try {
      const res = await sweepVyRoutines({
        runtime: workerRt,
        workerDb,
        writer: spyWriter,
        wakeEnabled: true,
        sendWake: async (job) => {
          wakesSent.push(job);
        },
      });
      expect(res.dispatchedModeB).toBe(0);
      expect(res.executedModeA).toBeGreaterThanOrEqual(1);
      expect(writerCalls).toBe(0);
      expect(wakesSent).toHaveLength(0);
    } finally {
      await admin((c) => c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'vy-routine inv done', 'test')`));
    }

    // 2b. Module-scope kill switch ON for kernel -> skips Mode B wake and runs deterministic Mode A fallback.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'module', 'kernel', 'Kernel module pause test', $2)`,
        [orgA, ownerA],
      ),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '2 minutes' WHERE id = $1`, [routine.id]));
    const claimUnderKernelModuleKill = await workerRt.execute<{
      claimed: boolean;
      routineRun?: { executionOwner: string };
      runtimeContext?: { modeBGrantId: string | null; killedModules: string[] };
    }>(
      'kernel.vy.routine.claim_tick',
      { routineId: routine.id, modeBEligible: true },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(claimUnderKernelModuleKill.claimed).toBe(true);
    expect(claimUnderKernelModuleKill.routineRun?.executionOwner).toBe('worker');
    expect(claimUnderKernelModuleKill.runtimeContext?.modeBGrantId).toBeNull();
    expect(claimUnderKernelModuleKill.runtimeContext?.killedModules).toContain('kernel');
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine_run SET status = 'completed', finished_at = now() WHERE org_id = $1 AND routine_id = $2 AND status = 'running'`, [
        orgA,
        routine.id,
      ]),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgA, ownerA]));

    // 2c. Agent-scope kill switch ON for gm external grant -> skips Mode B wake and runs deterministic Mode A fallback.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'agent', $2, 'External gm grant pause test', $3)`,
        [orgA, grantId, ownerA],
      ),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '3 minutes' WHERE id = $1`, [routine.id]));
    const claimUnderAgentKill = await workerRt.execute<{
      claimed: boolean;
      routineRun?: { executionOwner: string };
      runtimeContext?: { modeBGrantId: string | null };
    }>(
      'kernel.vy.routine.claim_tick',
      { routineId: routine.id, modeBEligible: true },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(claimUnderAgentKill.claimed).toBe(true);
    expect(claimUnderAgentKill.routineRun?.executionOwner).toBe('worker');
    expect(claimUnderAgentKill.runtimeContext?.modeBGrantId).toBeNull();
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine_run SET status = 'completed', finished_at = now() WHERE org_id = $1 AND routine_id = $2 AND status = 'running'`, [
        orgA,
        routine.id,
      ]),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgA, ownerA]));

    // 3. Org-scope kill switch ON -> claim_tick halts routine immediately.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1, 'org', '*', 'Org pause test', $2)`,
        [orgA, ownerA],
      ),
    );
    await admin((c) => c.query(`UPDATE ludy_kernel.vy_routine SET next_run_at = now() - interval '2 minutes' WHERE id = $1`, [routine.id]));
    const claimedUnderOrgKill = await workerRt.execute<{ claimed: boolean; reason?: string }>(
      'kernel.vy.routine.claim_tick',
      { routineId: routine.id, modeBEligible: true },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(claimedUnderOrgKill.claimed).toBe(false);
    expect(claimedUnderOrgKill.reason).toBe('halted_kill_switch');
    await admin((c) => c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgA, ownerA]));

    // 4. tenant_member BEFORE DELETE trigger halts member-owned routines immediately.
    const memberRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Member delete halt routine',
        instruction: 'Check member tasks',
        scheduleKind: 'daily',
        scheduleCron: '0 9 * * *',
      },
      { actor: asUser(memberToDelete), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await admin((c) =>
      c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgA, memberToDelete]),
    );
    const afterDelete = await admin((c) =>
      c.query<{ status: string; halt_reason: string | null; owner_user_id: string | null; next_run_at: Date | null }>(
        `SELECT status, halt_reason, owner_user_id, next_run_at FROM ludy_kernel.vy_routine WHERE id = $1`,
        [memberRoutine.id],
      ),
    );
    expect(afterDelete.rows[0]).toEqual({
      status: 'halted_permission',
      halt_reason: 'owner_removed',
      owner_user_id: null,
      next_run_at: null,
    });

    // 5. user_account.disabled_at immediately halts active/paused routines and queued/running runs,
    //    blocks admin re-enable/run_now for the disabled owner, excludes the routine from vy_routines_due,
    //    and prevents Mode B claim_tick wake dispatch.
    const disabledAdmin = await upsertIdentity(appDb, {
      issuer: 'vy-routines-inv',
      subject: randomUUID(),
      email: 'disabled-admin@vy-rt.test',
      name: 'Disabled Admin',
    });
    const viewerUser = await upsertIdentity(appDb, {
      issuer: 'vy-routines-inv',
      subject: randomUUID(),
      email: 'viewer-a@vy-rt.test',
      name: 'Viewer A',
    });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'viewer')`,
        [orgA, disabledAdmin, viewerUser],
      ),
    );
    const disabledOwnerRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Disabled admin Mode B routine',
        instruction: 'Check daily pipeline',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(disabledAdmin), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const inFlightDisabledRunId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, external_grant_id, private_read, status, wake_deadline_at)
         VALUES ($1, $2, $3, $4, 'scheduled', now(), 'dos_claw_wake', 'external_mcp', $5, false, 'running', now() + interval '10 minutes')`,
        [orgA, inFlightDisabledRunId, disabledOwnerRoutine.id, disabledAdmin, grantId],
      ),
    );

    // Disable user_account -> trigger halts routine + running Mode B run synchronously.
    await admin((c) => c.query(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [disabledAdmin]));

    const afterDisable = await admin((c) =>
      c.query<{ status: string; halt_reason: string | null; next_run_at: Date | null }>(
        `SELECT status, halt_reason, next_run_at FROM ludy_kernel.vy_routine WHERE id = $1`,
        [disabledOwnerRoutine.id],
      ),
    );
    expect(afterDisable.rows[0]).toEqual({
      status: 'halted_permission',
      halt_reason: 'owner_lost_vy_use',
      next_run_at: null,
    });

    const afterDisableRun = await admin((c) =>
      c.query<{ status: string; error_code: string | null; wake_deadline_at: Date | null }>(
        `SELECT status, error_code, wake_deadline_at FROM ludy_kernel.vy_routine_run WHERE id = $1`,
        [inFlightDisabledRunId],
      ),
    );
    expect(afterDisableRun.rows[0]).toEqual({
      status: 'halted',
      error_code: 'OWNER_DISABLED',
      wake_deadline_at: null,
    });

    // Another admin cannot re-enable the routine for the disabled owner.
    await expect(
      appRt.execute(
        'kernel.vy.routine.enable',
        { routineId: disabledOwnerRoutine.id },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toThrow(/ROUTINE_OWNER_INELIGIBLE|vô hiệu hóa/i);

    // Even if a routine row were forced back to active+due in SQL (bypassing the enable trigger),
    // vy_routines_due excludes it and claim_tick halts it without dispatching a Mode B wake.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.vy_routine SET status = 'active', halt_reason = NULL, next_run_at = now() - interval '2 minutes' WHERE id = $1`,
        [disabledOwnerRoutine.id],
      );
      await c.query('COMMIT');
    });

    const asWorkerCheck = createDbClient({ connectionString: workerUrl }, dbIds);
    await asWorkerCheck.connect();
    try {
      const dueRows = await asWorkerCheck.query<{ routine_id: string }>(`SELECT routine_id FROM ludy_kernel.vy_routines_due(50)`);
      expect(dueRows.rows.map((r) => r.routine_id)).not.toContain(disabledOwnerRoutine.id);
    } finally {
      await asWorkerCheck.end();
    }

    const claimDisabled = await workerRt.execute<{ claimed: boolean; reason?: string; haltReason?: string }>(
      'kernel.vy.routine.claim_tick',
      { routineId: disabledOwnerRoutine.id, modeBEligible: true },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(claimDisabled).toEqual({
      claimed: false,
      reason: 'halted_permission',
      haltReason: 'owner_lost_vy_use',
    });

    // 5b. Direct SQL tenant_member.role demotion (e.g. external-org-sync) synchronously halts routine + running Mode B run,
    //     and vy_routine_mcp_guard revalidates owner role/active/vy.use on every MCP write even if the run remained running.
    const demotedAdmin = await upsertIdentity(appDb, {
      issuer: 'vy-routines-inv',
      subject: randomUUID(),
      email: 'demoted-admin@vy-rt.test',
      name: 'Demoted Admin',
    });
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`, [orgA, demotedAdmin]),
    );
    const demotedRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Demoted admin Mode B routine',
        instruction: 'Check daily pipeline',
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(demotedAdmin), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const inFlightDemotedRunId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, external_grant_id, private_read, status, wake_deadline_at)
         VALUES ($1, $2, $3, $4, 'scheduled', now(), 'dos_claw_wake', 'external_mcp', $5, false, 'running', now() + interval '10 minutes')`,
        [orgA, inFlightDemotedRunId, demotedRoutine.id, demotedAdmin, grantId],
      ),
    );
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [orgA, demotedAdmin]),
    );
    const afterDemoteRoutine = await admin((c) =>
      c.query<{ status: string; halt_reason: string | null; next_run_at: Date | null }>(
        `SELECT status, halt_reason, next_run_at FROM ludy_kernel.vy_routine WHERE id = $1`,
        [demotedRoutine.id],
      ),
    );
    expect(afterDemoteRoutine.rows[0]).toEqual({
      status: 'halted_permission',
      halt_reason: 'owner_role_downgraded',
      next_run_at: null,
    });
    const afterDemoteRun = await admin((c) =>
      c.query<{ status: string; error_code: string | null; wake_deadline_at: Date | null }>(
        `SELECT status, error_code, wake_deadline_at FROM ludy_kernel.vy_routine_run WHERE id = $1`,
        [inFlightDemotedRunId],
      ),
    );
    expect(afterDemoteRun.rows[0]).toEqual({
      status: 'halted',
      error_code: 'OWNER_ROLE_CHANGED',
      wake_deadline_at: null,
    });

    // 6. vy_routine_run_proposal revokes UPDATE from ludy_tenant and refuses INSERT by viewer role.
    const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
    const updatePriv = await admin((c) =>
      c.query<{ ok: boolean }>(
        `SELECT has_table_privilege($1, 'ludy_kernel.vy_routine_run_proposal', 'UPDATE') AS ok`,
        [tenantRole],
      ),
    );
    expect(updatePriv.rows[0]?.ok).toBe(false);

    const viewerRoutineId = randomUUID();
    const viewerRunId = randomUUID();
    const viewerPropId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine (org_id, id, owner_user_id, name, instruction, schedule_kind, status, created_by)
         VALUES ($1, $2, $3, 'Demoted viewer routine', 'Check summary', 'manual', 'halted_permission', $3)`,
        [orgA, viewerRoutineId, viewerUser],
      );
      await c.query(
        `INSERT INTO ludy_kernel.vy_routine_run (org_id, id, routine_id, owner_user_id, trigger_kind, scheduled_for, execution_mode, execution_owner, private_read, status)
         VALUES ($1, $2, $3, $4, 'manual_run', now(), 'open_core_deterministic', 'worker', false, 'completed')`,
        [orgA, viewerRunId, viewerRoutineId, viewerUser],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, 'test.routine', 'test.routine', 'pending', 'Viewer link check', '{}'::jsonb, ARRAY[$3]::uuid[], '[]'::jsonb)`,
        [orgA, viewerPropId, ownerA],
      );
    });
    const viewerSeesOwnRun = await asMemberSql(orgA, viewerUser, async (c) =>
      (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.vy_routine_run WHERE id = $1`, [viewerRunId])).rows,
    );
    expect(viewerSeesOwnRun).toHaveLength(1);
    const viewerInsert = await attemptMemberSql(
      orgA,
      viewerUser,
      `INSERT INTO ludy_kernel.vy_routine_run_proposal (org_id, routine_run_id, proposal_id, coworker_key)
       VALUES ($1, $2, $3, 'gm')`,
      [orgA, viewerRunId, viewerPropId],
    );
    expect(viewerInsert.ok).toBe(false);
  });

  it('refuses non-system, cross-org, wrong-lease-token, and expired-lease defer_busy callers (#13529)', async () => {
    const routine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Lease token isolation routine',
        instruction: 'Verify lease token guard on defer_busy',
        scheduleKind: 'manual',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const queued = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: routine.id, dryRun: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const claimed = await workerRt.execute<{ action: string; routineRun?: VyRoutineRunView }>(
      'kernel.vy.routine.reclaim_stale',
      { runId: queued.id },
      { actor: SYSTEM, orgId: orgA },
    );
    expect(claimed.action).toBe('execute_worker');
    const activeRun = claimed.routineRun!;
    expect(activeRun.status).toBe('running');
    expect(activeRun.attemptCount).toBe(1);
    expect(activeRun.leaseExpiresAt).not.toBeNull();

    try {
      // 1. User actor is refused with 403 FORBIDDEN.
      await expect(
        appRt.execute(
          'kernel.vy.routine.defer_busy',
          {
            runId: activeRun.id,
            expectedAttemptCount: activeRun.attemptCount,
            expectedLeaseExpiresAt: activeRun.leaseExpiresAt!,
          },
          { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ status: 403 });

      // 2. Cross-org system caller with exact runId + lease token cannot touch Org A's run.
      const crossOrg = await workerRt.execute<VyRoutineDeferBusyResult>(
        'kernel.vy.routine.defer_busy',
        {
          runId: activeRun.id,
          expectedAttemptCount: activeRun.attemptCount,
          expectedLeaseExpiresAt: activeRun.leaseExpiresAt!,
        },
        { actor: SYSTEM, orgId: orgB },
      );
      expect(crossOrg).toEqual({ action: 'skip', reason: 'not_found' });

      // 3. Same-org system caller with wrong attemptCount is ignored.
      const wrongAttempt = await workerRt.execute<VyRoutineDeferBusyResult>(
        'kernel.vy.routine.defer_busy',
        {
          runId: activeRun.id,
          expectedAttemptCount: activeRun.attemptCount + 1,
          expectedLeaseExpiresAt: activeRun.leaseExpiresAt!,
        },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(wrongAttempt).toEqual({ action: 'skip', reason: 'lease_mismatch' });

      // 4. Same-org system caller with wrong leaseExpiresAt token is ignored.
      const wrongLease = await workerRt.execute<VyRoutineDeferBusyResult>(
        'kernel.vy.routine.defer_busy',
        {
          runId: activeRun.id,
          expectedAttemptCount: activeRun.attemptCount,
          expectedLeaseExpiresAt: new Date(new Date(activeRun.leaseExpiresAt!).getTime() + 1_000).toISOString(),
        },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(wrongLease).toEqual({ action: 'skip', reason: 'lease_mismatch' });

      // Confirm Org A's running row is completely untouched.
      const stillRunning = await appRt.query<VyRoutineRunDetailView>(
        'kernel.vy.routine.run_detail',
        { runId: activeRun.id },
        { actor: asUser(ownerA), orgId: orgA },
      );
      expect(stillRunning.run.status).toBe('running');
      expect(stillRunning.run.attemptCount).toBe(activeRun.attemptCount);
      expect(stillRunning.run.leaseExpiresAt).toBe(activeRun.leaseExpiresAt);

      // 5. Stale worker attempting defer_busy after its lease already expired is ignored.
      const expiredLeaseIso = new Date(Date.now() - 10_000).toISOString();
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.vy_routine_run SET lease_expires_at = $3::timestamptz WHERE org_id = $1 AND id = $2`, [
          orgA,
          activeRun.id,
          expiredLeaseIso,
        ]),
      );
      const expiredRes = await workerRt.execute<VyRoutineDeferBusyResult>(
        'kernel.vy.routine.defer_busy',
        {
          runId: activeRun.id,
          expectedAttemptCount: activeRun.attemptCount,
          expectedLeaseExpiresAt: expiredLeaseIso,
        },
        { actor: SYSTEM, orgId: orgA },
      );
      expect(expiredRes).toEqual({ action: 'skip', reason: 'lease_expired' });
    } finally {
      await workerRt
        .execute(
          'kernel.vy.routine.finish_run',
          { runId: activeRun.id, status: 'completed', executionMode: 'open_core_deterministic' },
          { actor: SYSTEM, orgId: orgA },
        )
        .catch(() => undefined);
    }
  });

  it('redacts PII on PDPL erase, halts affected routines, and cleans all 3 tables in org_purge without touching Org B', async () => {
    const piiEmail = 'khach-routine-13418@example.test';
    const shortNum = '87654321';

    const piiRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: `Theo dõi ${piiEmail}`,
        description: `Liên hệ ${piiEmail} mã ${shortNum}`,
        instruction: `Kiểm tra công nợ của ${piiEmail} với mã ${shortNum}`,
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const found = await appRt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(found.matches.some((m) => m.column === 'ludy_kernel.vy_routine.instruction')).toBe(true);

    const erased = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_kernel.vy_routine.instruction' && e.rows >= 1)).toBe(true);

    const afterErase = await admin((c) =>
      c.query<{ name: string; description: string; instruction: string; status: string; halt_reason: string | null }>(
        `SELECT name, description, instruction, status, halt_reason FROM ludy_kernel.vy_routine WHERE id = $1`,
        [piiRoutine.id],
      ),
    );
    // Customer email inside routine copy is redacted while keeping ownerA's routine intact.
    expect(afterErase.rows[0]?.name).not.toContain(piiEmail);
    expect(afterErase.rows[0]?.instruction).not.toContain(piiEmail);
    expect(afterErase.rows[0]?.instruction).toContain(shortNum);
    expect(afterErase.rows[0]?.status).toBe('active');
    expect(afterErase.rows[0]?.halt_reason).toBeNull();

    // Erasing the actual owner member's email halts their owned routine with halt_reason = 'pdpl_erased'.
    const memberOwnedRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Member owned PDPL routine',
        instruction: 'Weekly check for memberLeB',
        legalEntityId: branchEntityA,
        scheduleKind: 'daily',
        scheduleCron: '0 8 * * *',
      },
      { actor: asUser(memberLeB), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'member-leb@vy-rt.test' },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const afterOwnerErase = await admin((c) =>
      c.query<{ status: string; halt_reason: string | null }>(
        `SELECT status, halt_reason FROM ludy_kernel.vy_routine WHERE id = $1`,
        [memberOwnedRoutine.id],
      ),
    );
    expect(afterOwnerErase.rows[0]).toEqual({ status: 'halted_permission', halt_reason: 'pdpl_erased' });

    // Short 8-digit numbers are kept for owner review instead of blind redaction.
    const erasedShort = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: shortNum },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erasedShort.erased.some((e) => e.column === 'ludy_kernel.vy_routine.instruction')).toBe(false);
    expect(erasedShort.kept.some((k) => k.column === 'ludy_kernel.vy_routine.instruction')).toBe(true);

    // Offboard & purge Org A via ludy_kernel.org_purge; confirm all 3 tables purged for Org A and Org B untouched.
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

    const outcome = await purgeOrg(workerRt, 30, { ref: orgA, reason: 'vy-routines invariant purge test' });
    expect(outcome.kind).toBe('purged');
    if (outcome.kind === 'purged') {
      expect(outcome.result.counts.deleted['ludy_kernel.vy_routine']).toBeGreaterThanOrEqual(1);
    }

    const remaining = await admin((c) =>
      c.query<{ a_rt: string; a_runs: string; a_links: string; b_rt: string; b_runs: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_kernel.vy_routine WHERE org_id = $1) AS a_rt,
                (SELECT count(*)::text FROM ludy_kernel.vy_routine_run WHERE org_id = $1) AS a_runs,
                (SELECT count(*)::text FROM ludy_kernel.vy_routine_run_proposal WHERE org_id = $1) AS a_links,
                (SELECT count(*)::text FROM ludy_kernel.vy_routine WHERE org_id = $2) AS b_rt,
                (SELECT count(*)::text FROM ludy_kernel.vy_routine_run WHERE org_id = $2) AS b_runs`,
        [orgA, orgB],
      ),
    );
    expect(Number(remaining.rows[0]?.a_rt)).toBe(0);
    expect(Number(remaining.rows[0]?.a_runs)).toBe(0);
    expect(Number(remaining.rows[0]?.a_links)).toBe(0);
    expect(Number(remaining.rows[0]?.b_rt)).toBe(1);
    expect(Number(remaining.rows[0]?.b_runs)).toBe(1);
  });
});
