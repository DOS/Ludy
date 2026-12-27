// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13278, Refs #13271; spec docs/plan/vy-workspace-v2.md section 3.3):
// Vy Workspace v2 Slice 2 schema, RLS, triggers, parent-first locking, strict detail validation,
// PDPL erasure, and org_purge invariants on real PostgreSQL 17 login roles (ludy_app for users,
// ludy_worker for system and agents):
//   1. Cross-org tenant isolation on ludy_kernel.vy_activity_step and ludy_kernel.member_coworker_thread.
//   2. Restrictive parent-visibility RLS on ludy_kernel.vy_activity_step:
//      - le_scope enforcement for subject_type = 'task' and subject_type = 'proposal' (read and write);
//      - private_project_scope enforcement for subject_type = 'task' (non-member reads/writes blocked);
//      - external_mcp_action_proposal agent exclusion (user/system read ok; org-chart agent reads 0 rows).
//   3. ludy_kernel.member_coworker_thread extensions (pinned_at, task_id, proposal_id):
//      - own_member_coworker_thread strict per-member privacy;
//      - SECURITY INVOKER BEFORE INSERT/UPDATE subject-visibility trigger blocking cross-LE / private-project
//        links (42501, zero UUID oracle) while still allowing rename, pin, archive, and unlink after scope loss;
//      - member_coworker_thread_single_subject_chk rejecting rows setting both task_id and proposal_id;
//      - PG 15+ column-targeted ON DELETE SET NULL (task_id / proposal_id) preserving org_id on parent delete.
//   4. AFTER DELETE cascade cleanup trigger on task, proposal, and external_mcp_action_proposal (including
//      cascading external_mcp_server deletion) leaving zero orphaned vy_activity_step rows, plus pg_proc pinning.
//   5. Parent-first locking helper (lockVyActivityParent / appendVyActivityStep):
//      - concurrent writers on task and external_mcp_action serialize with strictly monotonic step_order
//        (including ordinary member proposer on external_mcp_action via READ COMMITTED advisory lock + plain SELECT);
//      - strict detail validation rejects PII/free-text/nested objects with INVALID_INPUT (400);
//      - unauthorized or missing parent fails closed with NOT_FOUND (404).
//   6. PDPL personal-data find/erase redaction on vy_activity_step.summary (parent-locked; 10+ digit
//      phones/emails redacted in place preserving length 1..300; 8-9 digit short numbers listed instead).
//   7. ludy_kernel.org_purge deletes vy_activity_step and member_coworker_thread for the purged org while
//      leaving other orgs intact.
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createDb,
  VY_ACTIVITY_ACTOR_TYPES,
  VY_ACTIVITY_COWORKER_KEYS,
  VY_ACTIVITY_STEP_KINDS,
  VY_ACTIVITY_STEP_STATUSES,
  VY_ACTIVITY_SUBJECT_TYPES,
} from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  appendVyActivityStep,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { PersonalDataErasure, PersonalDataResult } from '@ludy/kernel-contract';
import { defineCommand, Runtime, type AgentActor, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { enterUser } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'kernel.agent' };
const suite = ADMIN ? describe : describe.skip;

const testAppendStepCommand = defineCommand({
  name: 'test.vy_activity.append',
  input: z.object({
    subjectType: z.enum(VY_ACTIVITY_SUBJECT_TYPES),
    subjectId: z.string().uuid(),
    kind: z.enum(VY_ACTIVITY_STEP_KINDS),
    status: z.enum(VY_ACTIVITY_STEP_STATUSES),
    coworkerKey: z.enum(VY_ACTIVITY_COWORKER_KEYS).nullable().optional(),
    actorType: z.enum(VY_ACTIVITY_ACTOR_TYPES),
    actorId: z.string().uuid().nullable().optional(),
    summary: z.string(),
    detail: z.record(z.string(), z.unknown()).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  target: (input) => ({ type: input.subjectType, id: input.subjectId }),
  handler: async (ctx, input) =>
    appendVyActivityStep(ctx.trx, {
      orgId: ctx.orgId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      kind: input.kind,
      status: input.status,
      coworkerKey: input.coworkerKey ?? null,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      summary: input.summary,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    }),
});

suite('Vy Workspace v2 Slice 2 schema, RLS, triggers, locking, PDPL, and org_purge invariants (#13278)', () => {
  const dbName = `ludy_test_vy_act_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let memberLeA = '';
  let memberLeB = '';
  let memberPrivate = '';
  let memberNonPrivate = '';
  let ownerB = '';
  let defaultEntityA = '';
  let branchEntityA = '';

  let orgTaskId = '';
  let leATaskId = '';
  let leBTaskId = '';
  let privateTaskId = '';
  let leAProposalId = '';
  let leBProposalId = '';
  let extMcpActionId = '';
  let orgBTaskId = '';
  let orgAgent: AgentActor;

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
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands, testAppendStepCommand],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands, testAppendStepCommand],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });

    const mkUser = (email: string) =>
      upsertIdentity(appDb, { issuer: 'test-iss', subject: randomUUID(), email, name: email });
    ownerA = await mkUser('owner-a@vy-act.test');
    memberLeA = await mkUser('le-a@vy-act.test');
    memberLeB = await mkUser('le-b@vy-act.test');
    memberPrivate = await mkUser('priv-mem@vy-act.test');
    memberNonPrivate = await mkUser('non-priv@vy-act.test');
    ownerB = await mkUser('owner-b@vy-act.test');

    orgA = (await createOrg(appRt, asUser(ownerA), 'Vy Act A')).orgId;
    orgB = (await createOrg(appRt, asUser(ownerB), 'Vy Act B')).orgId;

    // Fetch default entity and create second legal entity in Org A.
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

    // Add Org A members and assign entity-scoped external_accountant roles to memberLeA (defaultEntityA only) and memberLeB (branchEntityA only).
    await admin(async (c) => {
      for (const uid of [memberLeA, memberLeB, memberPrivate, memberNonPrivate]) {
        await c.query(
          `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
          [orgA, uid],
        );
      }
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4),
                ($1, $5, 'external_accountant', $6, $4)`,
        [orgA, memberLeA, defaultEntityA, ownerA, memberLeB, branchEntityA],
      );
    });

    // Create a private project containing only ownerA and memberPrivate.
    const privProjectId = (
      await appRt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án mật Vy', visibility: 'private', memberUserIds: [memberPrivate] },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).projectId;

    // Seed parent tasks, proposals, and external MCP action proposal.
    orgTaskId = (
      await appRt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Việc chung tổ chức', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;

    privateTaskId = (
      await appRt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId: privProjectId, title: 'Việc dự án mật', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;

    orgBTaskId = (
      await appRt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Việc Org B', assigneePositionId: null },
        { actor: asUser(ownerB), orgId: orgB, idempotencyKey: randomUUID() },
      )
    ).taskId;

    await admin(async (c) => {
      leATaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id)
           VALUES ($1, 'Việc pháp nhân A', 'human', 'user', $2) RETURNING id`,
          [orgA, defaultEntityA],
        )
      ).rows[0]!.id;
      leBTaskId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id)
           VALUES ($1, 'Việc pháp nhân B', 'human', 'user', $2) RETURNING id`,
          [orgA, branchEntityA],
        )
      ).rows[0]!.id;
      leAProposalId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, legal_entity_id)
           VALUES ($1, 'test', 'test.le_a', 'Đề xuất pháp nhân A', '{}', ARRAY[$2::uuid], '[]', $3) RETURNING id`,
          [orgA, ownerA, defaultEntityA],
        )
      ).rows[0]!.id;
      leBProposalId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, legal_entity_id)
           VALUES ($1, 'test', 'test.le_b', 'Đề xuất pháp nhân B', '{}', ARRAY[$2::uuid], '[]', $3) RETURNING id`,
          [orgA, ownerA, branchEntityA],
        )
      ).rows[0]!.id;
      const serverId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_server (org_id, name, server_url, auth_mode, created_by, updated_by)
           VALUES ($1, 'Test MCP', 'https://mcp.example.test', 'none', $2, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      extMcpActionId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_action_proposal (org_id, server_id, tool_name, arguments, summary, proposed_by)
           VALUES ($1, $2, 'crm.sync', '{}'::jsonb, 'Sync lead', $3) RETURNING id`,
          [orgA, serverId, ownerA],
        )
      ).rows[0]!.id;
    });

    // Install one org-chart agent with an active run to verify external_mcp_action agent exclusion.
    const installed = await appRt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant' },
      { actor: asMfa(ownerA), orgId: orgA },
    );
    await appRt.execute<{ taskId: string }>(
      'kernel.task.create',
      { title: 'Wake agent', assigneePositionId: installed.positionId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const started = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId: orgA },
    );
    if (!started.runId) throw new Error('expected agent run');
    orgAgent = { type: 'agent', agentId: installed.agentId, runId: started.runId };

    // Seed baseline vy_activity_step rows across all subjects (Org A + Org B).
    await admin(async (c) => {
      const rows: Array<[string, string, string, number, string]> = [
        [orgA, 'task', orgTaskId, 1, 'Org-wide task step'],
        [orgA, 'task', leATaskId, 1, 'Entity A task step'],
        [orgA, 'task', leBTaskId, 1, 'Entity B task step'],
        [orgA, 'task', privateTaskId, 1, 'Private project task step'],
        [orgA, 'proposal', leAProposalId, 1, 'Entity A proposal step'],
        [orgA, 'proposal', leBProposalId, 1, 'Entity B proposal step'],
        [orgA, 'external_mcp_action', extMcpActionId, 1, 'External MCP action step'],
        [orgB, 'task', orgBTaskId, 1, 'Org B task step'],
      ];
      for (const [orgId, subjectType, subjectId, stepOrder, summary] of rows) {
        await c.query(
          `INSERT INTO ludy_kernel.vy_activity_step
             (org_id, subject_type, subject_id, step_order, kind, status, coworker_key, actor_type, summary, detail)
           VALUES ($1, $2, $3, $4, 'started', 'done', 'gm', 'system', $5, '{}'::jsonb)`,
          [orgId, subjectType, subjectId, stepOrder, summary],
        );
      }
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => {});
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await root.end();
    }
  });

  it('pins search_path and zero non-owner EXECUTE grants on both new trigger functions', async () => {
    const rows = await admin(async (c) =>
      (
        await c.query<{
          proname: string;
          prosecdef: boolean;
          proconfig: string[] | null;
          pub_exec: boolean;
          app_exec: boolean;
          worker_exec: boolean;
          tenant_exec: boolean;
        }>(
          `SELECT p.proname,
                  p.prosecdef,
                  p.proconfig,
                  pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                  pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec,
                  pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS worker_exec,
                  pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS tenant_exec
             FROM pg_catalog.pg_proc p
             JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = $4
              AND p.proname IN (
                'member_coworker_thread_subject_visibility_guard',
                'vy_activity_step_cleanup_on_parent_delete'
              )
            ORDER BY p.proname`,
          [
            dbIds!.roleName('ludy_app'),
            dbIds!.roleName('ludy_worker'),
            dbIds!.roleName('ludy_tenant'),
            dbIds!.schema('kernel'),
          ],
        )
      ).rows,
    );
    expect(rows).toEqual([
      {
        proname: 'member_coworker_thread_subject_visibility_guard',
        prosecdef: false,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        worker_exec: false,
        tenant_exec: false,
      },
      {
        proname: 'vy_activity_step_cleanup_on_parent_delete',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        worker_exec: false,
        tenant_exec: false,
      },
    ]);
  });

  it('enforces cross-org isolation, le_scope, private_project_scope, and external_mcp_action agent exclusion on vy_activity_step', async () => {
    // 1. Cross-org: Org B owner only sees Org B's step, never Org A's.
    const orgBSteps = await asMemberSql(orgB, ownerB, async (c) =>
      (await c.query<{ subject_id: string }>('SELECT subject_id FROM ludy_kernel.vy_activity_step')).rows.map((r) => r.subject_id),
    );
    expect(orgBSteps).toEqual([orgBTaskId]);

    // 2. le_scope: memberLeA sees org-wide + LE A task/proposal, NEVER LE B task/proposal (or private task).
    const leASteps = await asMemberSql(orgA, memberLeA, async (c) =>
      (await c.query<{ subject_id: string }>('SELECT subject_id FROM ludy_kernel.vy_activity_step')).rows.map((r) => r.subject_id),
    );
    expect(leASteps).toContain(orgTaskId);
    expect(leASteps).toContain(leATaskId);
    expect(leASteps).toContain(leAProposalId);
    expect(leASteps).not.toContain(leBTaskId);
    expect(leASteps).not.toContain(leBProposalId);
    expect(leASteps).not.toContain(privateTaskId);

    // 3. le_scope write refusal: memberLeA cannot insert a step for LE B task or LE B proposal.
    const badLeTaskInsert = await attemptMemberSql(
      orgA,
      memberLeA,
      `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, actor_type, summary)
       VALUES ($1, 'task', $2, 2, 'checkpoint', 'done', 'user', 'Forbidden LE B write')`,
      [orgA, leBTaskId],
    );
    expect(badLeTaskInsert.ok).toBe(false);
    if (!badLeTaskInsert.ok) expect(badLeTaskInsert.code).toBe('42501');

    const badLePropInsert = await attemptMemberSql(
      orgA,
      memberLeA,
      `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, actor_type, summary)
       VALUES ($1, 'proposal', $2, 2, 'checkpoint', 'done', 'user', 'Forbidden LE B proposal write')`,
      [orgA, leBProposalId],
    );
    expect(badLePropInsert.ok).toBe(false);
    if (!badLePropInsert.ok) expect(badLePropInsert.code).toBe('42501');

    // 4. private_project_scope: memberPrivate sees privateTaskId, memberNonPrivate does NOT and cannot insert into it.
    const privVisible = await asMemberSql(orgA, memberPrivate, async (c) =>
      (await c.query<{ subject_id: string }>('SELECT subject_id FROM ludy_kernel.vy_activity_step WHERE subject_id = $1', [privateTaskId])).rows,
    );
    expect(privVisible).toHaveLength(1);

    const nonPrivVisible = await asMemberSql(orgA, memberNonPrivate, async (c) =>
      (await c.query<{ subject_id: string }>('SELECT subject_id FROM ludy_kernel.vy_activity_step WHERE subject_id = $1', [privateTaskId])).rows,
    );
    expect(nonPrivVisible).toHaveLength(0);

    const nonPrivInsert = await attemptMemberSql(
      orgA,
      memberNonPrivate,
      `INSERT INTO ludy_kernel.vy_activity_step (org_id, subject_type, subject_id, step_order, kind, status, actor_type, summary)
       VALUES ($1, 'task', $2, 2, 'checkpoint', 'done', 'user', 'Forbidden private project write')`,
      [orgA, privateTaskId],
    );
    expect(nonPrivInsert.ok).toBe(false);
    if (!nonPrivInsert.ok) expect(nonPrivInsert.code).toBe('42501');

    // 5. external_mcp_action: ownerA sees it in user context; org-chart agent reads 0 rows.
    const ownerExtMcp = await asMemberSql(orgA, ownerA, async (c) =>
      (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.vy_activity_step WHERE subject_type = 'external_mcp_action' AND subject_id = $1`,
          [extMcpActionId],
        )
      ).rows,
    );
    expect(ownerExtMcp).toHaveLength(1);

    const agentClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await agentClient.connect();
    try {
      await agentClient.query('BEGIN');
      await agentClient.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
        orgA,
        orgAgent.agentId,
        orgAgent.runId,
      ]);
      const agentExtMcp = await agentClient.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.vy_activity_step WHERE subject_type = 'external_mcp_action'`,
      );
      expect(agentExtMcp.rows).toHaveLength(0);

      // Direct writes from an org-chart agent context are refused by agent_write_guard (worker/system writes on agent's behalf).
      await agentClient.query('SAVEPOINT sp_agent_write');
      let agentWriteErr: { code?: string; message?: string } | null = null;
      try {
        await agentClient.query(
          `INSERT INTO ludy_kernel.vy_activity_step
             (org_id, subject_type, subject_id, step_order, kind, status, actor_type, summary)
           VALUES ($1, 'task', $2, 99, 'checkpoint', 'done', 'agent', 'Direct agent write refused')`,
          [orgA, orgTaskId],
        );
      } catch (err: unknown) {
        agentWriteErr = err as { code?: string; message?: string };
        await agentClient.query('ROLLBACK TO SAVEPOINT sp_agent_write');
      }
      expect(agentWriteErr?.code).toBe('42501');

      await agentClient.query('ROLLBACK');
    } finally {
      await agentClient.end();
    }
  });

  it('enforces member_coworker_thread privacy, subject-visibility trigger (including post-revocation updates), single-subject CHECK, ON DELETE SET NULL, and parent cascade cleanup', async () => {
    const extAgentId = randomUUID();

    // 1. memberLeA can create and pin a thread linked to leATaskId.
    const threadTaskId = await asMemberSql(orgA, memberLeA, async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.member_coworker_thread
           (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, title, pinned_at, task_id)
         VALUES ($1, $2, 'gm', $3, $4, 'Thread task A', pg_catalog.now(), $5)
         RETURNING id`,
        [orgA, memberLeA, extAgentId, `sess-${randomUUID()}`, leATaskId],
      );
      return r.rows[0]!.id;
    });

    // 2. own_member_coworker_thread: ownerA cannot see memberLeA's thread.
    const ownerSees = await asMemberSql(orgA, ownerA, async (c) =>
      (await c.query('SELECT id FROM ludy_kernel.member_coworker_thread WHERE id = $1', [threadTaskId])).rows,
    );
    expect(ownerSees).toHaveLength(0);

    // 3. Subject-visibility trigger: memberLeA cannot link a thread to leBTaskId, leBProposalId, or privateTaskId (42501, no FK oracle).
    for (const [col, targetId] of [
      ['task_id', leBTaskId],
      ['task_id', privateTaskId],
      ['proposal_id', leBProposalId],
    ] as const) {
      const res = await attemptMemberSql(
        orgA,
        memberLeA,
        `INSERT INTO ludy_kernel.member_coworker_thread
           (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, ${col})
         VALUES ($1, $2, 'gm', $3, $4, $5)`,
        [orgA, memberLeA, extAgentId, `sess-${randomUUID()}`, targetId],
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe('42501');
    }

    // 4. Scope revocation survival: after memberPrivate is removed from a private project, renaming, pinning,
    //    archiving, and unlinking their existing thread still succeed, while re-linking to the hidden task raises 42501.
    const tempPrivProjectId = (
      await appRt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án mật thu hồi quyền', visibility: 'private', memberUserIds: [memberPrivate] },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).projectId;
    const tempPrivTaskId = (
      await appRt.execute<{ taskId: string }>(
        'projects.task.create',
        { projectId: tempPrivProjectId, title: 'Việc mật thu hồi quyền', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;

    const revokedThreadId = await asMemberSql(orgA, memberPrivate, async (c) =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.member_coworker_thread
             (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, title, task_id)
           VALUES ($1, $2, 'gm', $3, $4, 'Initial title', $5) RETURNING id`,
          [orgA, memberPrivate, extAgentId, `sess-${randomUUID()}`, tempPrivTaskId],
        )
      ).rows[0]!.id,
    );

    await appRt.execute(
      'projects.member.remove',
      { projectId: tempPrivProjectId, userId: memberPrivate },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const renameAndArchive = await attemptMemberSql(
      orgA,
      memberPrivate,
      `UPDATE ludy_kernel.member_coworker_thread
          SET title = 'Renamed after scope loss', pinned_at = NULL, archived_at = pg_catalog.now(), updated_at = pg_catalog.now()
        WHERE org_id = $1 AND id = $2`,
      [orgA, revokedThreadId],
    );
    expect(renameAndArchive).toEqual({ ok: true, rowCount: 1 });

    const unlinkAfterRevoke = await attemptMemberSql(
      orgA,
      memberPrivate,
      `UPDATE ludy_kernel.member_coworker_thread
          SET task_id = NULL, updated_at = pg_catalog.now()
        WHERE org_id = $1 AND id = $2`,
      [orgA, revokedThreadId],
    );
    expect(unlinkAfterRevoke).toEqual({ ok: true, rowCount: 1 });

    const relinkHidden = await attemptMemberSql(
      orgA,
      memberPrivate,
      `UPDATE ludy_kernel.member_coworker_thread
          SET task_id = $3, updated_at = pg_catalog.now()
        WHERE org_id = $1 AND id = $2`,
      [orgA, revokedThreadId, tempPrivTaskId],
    );
    expect(relinkHidden.ok).toBe(false);
    if (!relinkHidden.ok) expect(relinkHidden.code).toBe('42501');

    // 5. member_coworker_thread_single_subject_chk rejects linking both task_id and proposal_id at once.
    const bothSubjects = await attemptMemberSql(
      orgA,
      memberLeA,
      `INSERT INTO ludy_kernel.member_coworker_thread
         (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, task_id, proposal_id)
       VALUES ($1, $2, 'gm', $3, $4, $5, $6)`,
      [orgA, memberLeA, extAgentId, `sess-${randomUUID()}`, leATaskId, leAProposalId],
    );
    expect(bothSubjects.ok).toBe(false);
    if (!bothSubjects.ok) expect(bothSubjects.code).toBe('23514');

    // 6. Column-targeted ON DELETE SET NULL preserves org_id AND AFTER DELETE triggers remove vy_activity_step rows
    //    for deleted task, proposal, and cascaded external_mcp_action_proposal (zero orphans).
    const tempTaskId = (
      await appRt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Temp task for SET NULL', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;
    const tempProposalId = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors)
           VALUES ($1, 'test', 'test.temp', 'Temp proposal', '{}', ARRAY[$2::uuid], '[]') RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id,
    );
    const { tempServerId, tempExtActionId } = await admin(async (c) => {
      const srv = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_server (org_id, name, server_url, auth_mode, created_by, updated_by)
           VALUES ($1, 'Temp MCP Cascade', 'https://temp-mcp.example.test', 'none', $2, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      const act = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.external_mcp_action_proposal (org_id, server_id, tool_name, arguments, summary, proposed_by)
           VALUES ($1, $2, 'crm.temp_sync', '{}'::jsonb, 'Temp sync', $3) RETURNING id`,
          [orgA, srv, memberLeA],
        )
      ).rows[0]!.id;
      return { tempServerId: srv, tempExtActionId: act };
    });

    // Attach steps to all three temporary parents (including memberLeA writing on external_mcp_action).
    await appRt.execute(
      'test.vy_activity.append',
      {
        subjectType: 'task',
        subjectId: tempTaskId,
        kind: 'started',
        status: 'done',
        actorType: 'user',
        actorId: ownerA,
        summary: 'Temp task step to cascade clean',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await appRt.execute(
      'test.vy_activity.append',
      {
        subjectType: 'proposal',
        subjectId: tempProposalId,
        kind: 'proposal_created',
        status: 'needs_attention',
        actorType: 'user',
        actorId: ownerA,
        summary: 'Temp proposal step to cascade clean',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await appRt.execute(
      'test.vy_activity.append',
      {
        subjectType: 'external_mcp_action',
        subjectId: tempExtActionId,
        kind: 'proposal_created',
        status: 'needs_attention',
        actorType: 'user',
        actorId: memberLeA,
        summary: 'Temp MCP action step to cascade clean',
      },
      { actor: asUser(memberLeA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const threadForTempTask = await asMemberSql(orgA, ownerA, async (c) =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.member_coworker_thread
             (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, task_id)
           VALUES ($1, $2, 'gm', $3, $4, $5) RETURNING id`,
          [orgA, ownerA, extAgentId, `sess-${randomUUID()}`, tempTaskId],
        )
      ).rows[0]!.id,
    );
    const threadForTempProp = await asMemberSql(orgA, ownerA, async (c) =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.member_coworker_thread
             (org_id, member_user_id, coworker_key, external_agent_id, external_session_id, proposal_id)
           VALUES ($1, $2, 'gm', $3, $4, $5) RETURNING id`,
          [orgA, ownerA, extAgentId, `sess-${randomUUID()}`, tempProposalId],
        )
      ).rows[0]!.id,
    );

    await admin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgA, tempTaskId]);
      await c.query('DELETE FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2', [orgA, tempProposalId]);
      await c.query('DELETE FROM ludy_kernel.external_mcp_server WHERE org_id = $1 AND id = $2', [orgA, tempServerId]);
    });

    const afterDelete = await admin((c) =>
      c.query<{ id: string; org_id: string; task_id: string | null; proposal_id: string | null }>(
        `SELECT id, org_id, task_id, proposal_id FROM ludy_kernel.member_coworker_thread WHERE id = ANY($1::uuid[])`,
        [[threadForTempTask, threadForTempProp]],
      ),
    );
    expect(afterDelete.rows).toHaveLength(2);
    for (const row of afterDelete.rows) {
      expect(row.org_id).toBe(orgA);
      expect(row.task_id).toBeNull();
      expect(row.proposal_id).toBeNull();
    }

    const orphanSteps = await admin((c) =>
      c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM ludy_kernel.vy_activity_step
          WHERE org_id = $1 AND subject_id = ANY($2::uuid[])`,
        [orgA, [tempTaskId, tempProposalId, tempExtActionId]],
      ),
    );
    expect(Number(orphanSteps.rows[0]?.cnt)).toBe(0);
  });

  it('serializes concurrent appendVyActivityStep calls (task and external_mcp_action), rejects unsafe detail, and fails closed on unauthorized parent', async () => {
    const lockTaskId = (
      await appRt.execute<{ taskId: string }>(
        'kernel.task.create',
        { title: 'Concurrent lock test task', assigneePositionId: null },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      )
    ).taskId;

    const results = await Promise.all([
      appRt.execute<{ stepOrder: number }>(
        'test.vy_activity.append',
        {
          subjectType: 'task',
          subjectId: lockTaskId,
          kind: 'started',
          status: 'done',
          coworkerKey: 'gm',
          actorType: 'user',
          actorId: ownerA,
          summary: 'Concurrent step A',
          detail: { seq: 1, task_id: lockTaskId, code: 'OK' },
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
      appRt.execute<{ stepOrder: number }>(
        'test.vy_activity.append',
        {
          subjectType: 'task',
          subjectId: lockTaskId,
          kind: 'tool_run',
          status: 'active',
          coworkerKey: 'finance',
          actorType: 'user',
          actorId: ownerA,
          summary: 'Concurrent step B',
          detail: { seq: 2, ok: true },
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
      appRt.execute<{ stepOrder: number }>(
        'test.vy_activity.append',
        {
          subjectType: 'task',
          subjectId: lockTaskId,
          kind: 'checkpoint',
          status: 'done',
          coworkerKey: 'gm',
          actorType: 'user',
          actorId: ownerA,
          summary: 'Concurrent step C',
          detail: { seq: 3, err: null },
        },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ]);
    expect(results.map((r) => r.stepOrder).sort((a, b) => a - b)).toEqual([1, 2, 3]);

    // Concurrent external_mcp_action appends from ordinary member proposer serialize cleanly via READ COMMITTED advisory lock + plain SELECT.
    const extResults = await Promise.all([
      appRt.execute<{ stepOrder: number }>(
        'test.vy_activity.append',
        {
          subjectType: 'external_mcp_action',
          subjectId: extMcpActionId,
          kind: 'tool_run',
          status: 'active',
          actorType: 'user',
          actorId: memberLeA,
          summary: 'Member external MCP step 1',
          detail: { tool_name: 'crm.sync', attempt: 1 },
        },
        { actor: asUser(memberLeA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
      appRt.execute<{ stepOrder: number }>(
        'test.vy_activity.append',
        {
          subjectType: 'external_mcp_action',
          subjectId: extMcpActionId,
          kind: 'checkpoint',
          status: 'done',
          actorType: 'user',
          actorId: memberLeA,
          summary: 'Member external MCP step 2',
          detail: { tool_name: 'crm.sync', attempt: 2 },
        },
        { actor: asUser(memberLeA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ]);
    // Baseline seeded step_order = 1 on extMcpActionId, so these two must receive 2 and 3.
    expect(extResults.map((r) => r.stepOrder).sort((a, b) => a - b)).toEqual([2, 3]);

    // Strict detail validation rejects emails, phone numbers, free-text prose, and nested objects.
    for (const badDetail of [
      { contact: 'khach@example.com' },
      { phone: '0901234567' },
      { phone_delimited: '090-123-4567' },
      { note: 'Free text message with spaces' },
      { nested: { a: 1 } },
      { list: ['a', 'b'] },
    ] as Record<string, unknown>[]) {
      await expect(
        appRt.execute(
          'test.vy_activity.append',
          {
            subjectType: 'task',
            subjectId: lockTaskId,
            kind: 'checkpoint',
            status: 'done',
            actorType: 'user',
            actorId: ownerA,
            summary: 'Should reject unsafe detail',
            detail: badDetail,
          },
          { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT', status: 400 });
    }

    // Unauthorized caller (memberNonPrivate on privateTaskId) fails closed with NOT_FOUND.
    await expect(
      appRt.execute(
        'test.vy_activity.append',
        {
          subjectType: 'task',
          subjectId: privateTaskId,
          kind: 'checkpoint',
          status: 'done',
          actorType: 'user',
          actorId: memberNonPrivate,
          summary: 'Should fail closed',
        },
        { actor: asUser(memberNonPrivate), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('redacts personal data in vy_activity_step.summary on PDPL erase and protects 8-9 digit short numbers', async () => {
    const piiEmail = 'khach-vy-13278@example.test';
    const shortNum = '12345678';

    await appRt.execute(
      'test.vy_activity.append',
      {
        subjectType: 'task',
        subjectId: orgTaskId,
        kind: 'checkpoint',
        status: 'done',
        coworkerKey: 'gm',
        actorType: 'user',
        actorId: ownerA,
        summary: `Gửi báo giá cho ${piiEmail} với mã đơn ${shortNum}`,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const foundEmail = await appRt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(foundEmail.matches.some((m) => m.column === 'ludy_kernel.vy_activity_step.summary')).toBe(true);

    const erasedEmail = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erasedEmail.erased.some((e) => e.column === 'ludy_kernel.vy_activity_step.summary' && e.rows >= 1)).toBe(true);

    const afterEmailErase = await admin((c) =>
      c.query<{ summary: string }>(
        `SELECT summary FROM ludy_kernel.vy_activity_step WHERE org_id = $1 AND subject_id = $2 AND summary LIKE '%[đã xóa]%'`,
        [orgA, orgTaskId],
      ),
    );
    expect(afterEmailErase.rows).toHaveLength(1);
    expect(afterEmailErase.rows[0]!.summary).not.toContain(piiEmail);
    expect(afterEmailErase.rows[0]!.summary).toContain(shortNum);

    // 8-digit short number is listed for owner review instead of redacted in place.
    const erasedShort = await appRt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: shortNum },
      { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(erasedShort.erased.some((e) => e.column === 'ludy_kernel.vy_activity_step.summary')).toBe(false);
    expect(erasedShort.kept.some((k) => k.column === 'ludy_kernel.vy_activity_step.summary')).toBe(true);
  });

  it('purges Org A vy_activity_step and member_coworker_thread in ludy_kernel.org_purge without touching Org B', async () => {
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

    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const purgeRes = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_kernel.vy_activity_step']).toBeGreaterThanOrEqual(1);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_kernel.member_coworker_thread']).toBeGreaterThanOrEqual(1);
      await wc.query('COMMIT');
    } finally {
      await wc.end();
    }

    const remaining = await admin((c) =>
      c.query<{ a_steps: string; a_threads: string; b_steps: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_kernel.vy_activity_step WHERE org_id = $1) AS a_steps,
                (SELECT count(*)::text FROM ludy_kernel.member_coworker_thread WHERE org_id = $1) AS a_threads,
                (SELECT count(*)::text FROM ludy_kernel.vy_activity_step WHERE org_id = $2) AS b_steps`,
        [orgA, orgB],
      ),
    );
    expect(Number(remaining.rows[0]?.a_steps)).toBe(0);
    expect(Number(remaining.rows[0]?.a_threads)).toBe(0);
    expect(Number(remaining.rows[0]?.b_steps)).toBe(1);
  });
});
