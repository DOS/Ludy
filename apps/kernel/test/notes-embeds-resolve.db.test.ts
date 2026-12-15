// SPDX-License-Identifier: AGPL-3.0-only
// Wave 21A Slice 1 (#9088, Refs #9087): PostgreSQL 17 integration tests for RLS-safe batch embed resolver
// (notes.embeds.resolve + internal projects.embeds.resolve + os.notes.resolveEmbeds ORPC endpoint):
// - Batched happy path: project tasks (taskKey, priority, projectId/Name, assigneeName, canEditStatus),
//   unassigned kernel tasks, agent-checked-out tasks (canEditStatus: false while lease live),
//   and projects (open/done/total counts excluding cancelled + top 5 open previewTasks).
// - Cross-org isolation: Org B caller requesting Org A task/project IDs receives uniform null.
// - Entity-limited member (le_scope) RLS: out-of-entity tasks resolve to null AND are excluded from
//   visible project openTaskCount/doneTaskCount/totalTaskCount and previewTasks.
// - Private project RLS: non-member receives uniform null for private project & private project tasks.
// - Projects module disabled (kernel.org.set_app enabled: false, unentitled org, and absentModules):
//   kernel tasks still resolve cleanly while project fields & projectIds resolve to null.
// - Viewer role: resolves visible embeds with canEditStatus: false.
// - Input cap (> 50 IDs) and non-user (agent) rejection.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteEmbedsResolveOutput } from '@ludy/kernel-contract';
import { Runtime, type AgentActor } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-notes-embeds-resolve-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

suite('Wave 21A Slice 1 (#9088): notes.embeds.resolve RLS-safe batch resolver on PG17', () => {
  const dbName = `ludy_test_notes_embeds_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let fullRt: Runtime;
  let workerRt: Runtime;
  let noProjectsRt: Runtime;
  let unentitledRt: Runtime;
  let fullApp: ReturnType<typeof createHttpApp>;
  let noProjectsApp: ReturnType<typeof createHttpApp>;
  let unentitledApp: ReturnType<typeof createHttpApp>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function newPerson(tag: string, name: string | null = `User ${tag}`) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@notes-embeds.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name });
    return { subject, email, userId };
  }

  async function tokenFor(person: { subject: string; email: string }) {
    return new SignJWT({
      role: 'authenticated',
      email: person.email,
      session_id: randomUUID(),
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(person.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(
    app: ReturnType<typeof createHttpApp>,
    path: string,
    person: { subject: string; email: string },
    input: unknown,
    orgSlug?: string,
  ) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(person)}`,
        'content-type': 'application/json',
        ...(orgSlug ? { 'x-ludy-org': orgSlug } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (body && 'json' in body ? body.json : body) as Record<string, unknown> | null,
    };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown, rt = fullRt) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}, rt = fullRt) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function seedAgentAndRun(
    orgId: string,
    createdBy: string,
    displayName = 'Vy Reviewer',
  ): Promise<{ agentId: string; positionId: string; runId: string; actor: AgentActor }> {
    const agentId = randomUUID();
    const positionId = randomUUID();
    const runId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, max_risk, status, created_by)
         VALUES ($1, $2, 'finance.chief_accountant', $3, 'org_chart', 'R1', 'active', $4)`,
        [orgId, agentId, displayName, createdBy],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_agent_id, le_scope, status)
         VALUES ($1, $2, 'Trợ lý AI', 'finance', 'finance.chief_accountant', $3, ARRAY['*']::text[], 'active')`,
        [orgId, positionId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', false, now(), now() + interval '30 minutes')`,
        [orgId, runId, agentId],
      );
    });
    return { agentId, positionId, runId, actor: { type: 'agent', agentId, runId } };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-embeds-app-pw',
      ludy_worker: 'test-embeds-worker-pw',
    });

    const uApp = new URL(adminUrl);
    uApp.username = 'ludy_app';
    uApp.password = 'test-embeds-app-pw';
    const appPool = createPool({ connectionString: uApp.toString(), max: 4 });
    pools.push(appPool);
    db = createDb(appPool);

    const uWorker = new URL(adminUrl);
    uWorker.username = 'ludy_worker';
    uWorker.password = 'test-embeds-worker-pw';
    const workerPool = createPool({ connectionString: uWorker.toString(), max: 2 });
    pools.push(workerPool);

    const config = loadConfig({
      DATABASE_URL: uApp.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
      entitlements: async () => ['full'],
    };
    const kernelCmds = kernelCommands;
    const kernelQrys = kernelQueries({ inboundDomain: null });

    fullRt = new Runtime(db, rtOpts).register({
      commands: [...kernelCmds, ...notesCommands, ...projectsCommands],
      queries: [...kernelQrys, ...notesQueries, ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), rtOpts).register({
      commands: [...kernelCmds, ...notesCommands, ...projectsCommands],
      queries: [...kernelQrys, ...notesQueries, ...projectsQueries],
    });
    noProjectsRt = new Runtime(db, { ...rtOpts, absentModules: ['projects'] }).register({
      commands: [...kernelCmds, ...notesCommands],
      queries: [...kernelQrys, ...notesQueries],
    });
    unentitledRt = new Runtime(db, { ...rtOpts, entitlements: async () => ['notes'] }).register({
      commands: [...kernelCmds, ...notesCommands, ...projectsCommands],
      queries: [...kernelQrys, ...notesQueries, ...projectsQueries],
    });

    const makeApp = (runtime: Runtime) =>
      createHttpApp({
        config,
        runtime,
        store: { put: async () => '', get: async () => new Uint8Array(), delete: async () => {} },
        authenticate: createAuthenticator(config, db),
        pool: appPool,
        aiEnabled: false,
      });
    fullApp = makeApp(fullRt);
    noProjectsApp = makeApp(noProjectsRt);
    unentitledApp = makeApp(unentitledRt);
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('resolves batched task & project embeds, enforces counts/top-5 preview/taskKey/checked-out lock, viewer role, and input cap', async () => {
    const owner = await newPerson('happy-owner', 'Nguyen Chu');
    const member = await newPerson('happy-member', 'Le An');
    const viewer = await newPerson('happy-viewer', 'Tran Xem');
    const { orgId, slug } = await createOrg(fullRt, asUser(owner.userId), 'Embed Happy Org');

    const seats = await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member.userId, viewer.userId],
      );
      const seatMember = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, status)
           VALUES ($1, 'Chuyên viên', 'kernel', 'staff', $2, 'active') RETURNING id`,
          [orgId, member.userId],
        )
      ).rows[0]?.id as string;
      const seatVacant = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, status)
           VALUES ($1, 'Kế toán kho', 'kernel', 'staff', 'active') RETURNING id`,
          [orgId],
        )
      ).rows[0]?.id as string;
      return { seatMember, seatVacant };
    });

    const agentInfo = await seedAgentAndRun(orgId, owner.userId, 'Vy Kế Toán');

    const { projectId: projAlpha } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Alpha Launch',
      targetOn: '2026-12-31',
      healthStatus: 'on_track',
    });
    const { projectId: projBeta } = await exec<{ projectId: string }>(owner.userId, orgId, 'projects.project.create', {
      name: 'Beta Ops',
      healthStatus: 'at_risk',
    });
    const { projectId: projCancelledOnly } = await exec<{ projectId: string }>(
      owner.userId,
      orgId,
      'projects.project.create',
      { name: 'Cancelled Only' },
    );
    const { taskId: tCancelledOnly } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projCancelledOnly,
      title: 'Only cancelled task',
      assigneePositionId: null,
    });
    await exec(owner.userId, orgId, 'kernel.task.set_status', {
      id: tCancelledOnly,
      status: 'cancelled',
    });

    // Enable GitHub task key prefix on projAlpha BEFORE creating tasks so task_number allocates LUD-1..
    await withAdmin(async (c) => {
      const connId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
         VALUES ($1, $2, 'github_pat', $3, 'Embed Test GH', $4)`,
        [orgId, connId, `gh-${connId.slice(0, 8)}`, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_projects.github_project_binding
           (org_id, project_id, channel_connection_id, github_enabled, task_key_prefix, next_task_number, created_by)
         VALUES ($1, $2, $3, true, 'LUD', 1, $4)`,
        [orgId, projAlpha, connId, owner.userId],
      );
    });

    // Seed 7 open tasks in projAlpha (6 with due dates, 1 without), 1 done, 1 cancelled.
    const { taskId: tDue1 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 1 urgent',
      assigneePositionId: seats.seatMember,
      priority: 'urgent',
      due: '2026-12-01T09:00:00.000Z',
    });
    const { taskId: tDue2 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 2 checked out',
      assigneePositionId: agentInfo.positionId,
      priority: 'high',
      due: '2026-12-02T09:00:00.000Z',
    });
    const { taskId: tDue3 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 3 vacant seat',
      assigneePositionId: seats.seatVacant,
      priority: 'none',
      status: 'in_progress',
      due: '2026-12-03T09:00:00.000Z',
    });
    const { taskId: tDue4 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 4 waiting',
      assigneePositionId: null,
      priority: 'medium',
      status: 'waiting',
      due: '2026-12-04T09:00:00.000Z',
    });
    const { taskId: tDue5 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 5 review',
      assigneePositionId: null,
      priority: 'low',
      status: 'in_review',
      due: '2026-12-05T09:00:00.000Z',
    });
    const { taskId: tDue6 } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 6 overflow',
      assigneePositionId: null,
      due: '2026-12-06T09:00:00.000Z',
    });
    const { taskId: tNoDue } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task 7 no due',
      assigneePositionId: null,
    });
    const { taskId: tDone } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task done',
      assigneePositionId: null,
      status: 'done',
      due: '2026-11-20T09:00:00.000Z',
    });
    const { taskId: tCancelled } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projAlpha,
      title: 'Task cancelled',
      assigneePositionId: null,
      due: '2026-11-15T09:00:00.000Z',
    });
    await exec(owner.userId, orgId, 'kernel.task.set_status', {
      id: tCancelled,
      status: 'cancelled',
    });

    // Lock tDue2 with an active agent lease, and give tDue4 an expired lease (should remain editable!).
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task SET checkout_run_id = $1, lock_expires_at = now() + interval '1 hour' WHERE org_id = $2 AND id = $3`,
        [agentInfo.runId, orgId, tDue2],
      );
      await c.query(
        `UPDATE ludy_kernel.task SET checkout_run_id = $1, lock_expires_at = now() - interval '1 hour' WHERE org_id = $2 AND id = $3`,
        [agentInfo.runId, orgId, tDue4],
      );
    });

    // Task in projBeta (no GitHub binding -> taskKey: null) and standalone kernel task (no project).
    const { taskId: tBeta } = await exec<{ taskId: string }>(owner.userId, orgId, 'projects.task.create', {
      projectId: projBeta,
      title: 'Beta task',
      assigneePositionId: seats.seatMember,
      priority: 'medium',
    });
    const { taskId: tStandalone } = await exec<{ taskId: string }>(owner.userId, orgId, 'kernel.task.create', {
      title: 'Standalone task',
      assigneePositionId: seats.seatMember,
    });
    const missingId = randomUUID();

    // Empty input returns empty records.
    expect(await query<NoteEmbedsResolveOutput>(member.userId, orgId, 'notes.embeds.resolve', {})).toEqual({
      tasks: {},
      projects: {},
    });

    // Batch resolve via HTTP ORPC endpoint os.notes.resolveEmbeds with duplicate IDs.
    const rpcRes = await rpc(
      fullApp,
      'notes/resolveEmbeds',
      member,
      {
        taskIds: [tDue1, tDue2, tDue3, tDue4, tBeta, tStandalone, missingId, tDue1],
        projectIds: [projAlpha, projBeta, missingId, projAlpha],
      },
      slug,
    );
    expect(rpcRes.status).toBe(200);
    const resolved = rpcRes.body as unknown as NoteEmbedsResolveOutput;

    expect(Object.keys(resolved.tasks).sort()).toEqual(
      [tDue1, tDue2, tDue3, tDue4, tBeta, tStandalone, missingId].sort(),
    );
    expect(resolved.tasks[tDue1]).toEqual({
      id: tDue1,
      title: 'Task 1 urgent',
      status: 'todo',
      due: '2026-12-01T09:00:00.000Z',
      priority: 'urgent',
      taskKey: 'LUD-1',
      assigneeName: 'Le An',
      projectId: projAlpha,
      projectName: 'Alpha Launch',
      canEditStatus: true,
    });
    expect(resolved.tasks[tDue2]).toEqual({
      id: tDue2,
      title: 'Task 2 checked out',
      status: 'todo',
      due: '2026-12-02T09:00:00.000Z',
      priority: 'high',
      taskKey: 'LUD-2',
      assigneeName: 'Vy Kế Toán',
      projectId: projAlpha,
      projectName: 'Alpha Launch',
      canEditStatus: false,
    });
    expect(resolved.tasks[tDue3]).toEqual({
      id: tDue3,
      title: 'Task 3 vacant seat',
      status: 'in_progress',
      due: '2026-12-03T09:00:00.000Z',
      priority: null,
      taskKey: 'LUD-3',
      assigneeName: 'Kế toán kho',
      projectId: projAlpha,
      projectName: 'Alpha Launch',
      canEditStatus: true,
    });
    expect(resolved.tasks[tDue4]).toEqual({
      id: tDue4,
      title: 'Task 4 waiting',
      status: 'waiting',
      due: '2026-12-04T09:00:00.000Z',
      priority: 'medium',
      taskKey: 'LUD-4',
      assigneeName: null,
      projectId: projAlpha,
      projectName: 'Alpha Launch',
      canEditStatus: true,
    });
    expect(resolved.tasks[tBeta]).toEqual({
      id: tBeta,
      title: 'Beta task',
      status: 'todo',
      due: null,
      priority: 'medium',
      taskKey: null,
      assigneeName: 'Le An',
      projectId: projBeta,
      projectName: 'Beta Ops',
      canEditStatus: true,
    });
    expect(resolved.tasks[tStandalone]).toEqual({
      id: tStandalone,
      title: 'Standalone task',
      status: 'todo',
      due: null,
      priority: null,
      taskKey: null,
      assigneeName: 'Le An',
      projectId: null,
      projectName: null,
      canEditStatus: true,
    });
    expect(resolved.tasks[missingId]).toBeNull();

    expect(resolved.projects[projAlpha]).toEqual({
      id: projAlpha,
      name: 'Alpha Launch',
      status: 'active',
      healthStatus: 'on_track',
      targetOn: '2026-12-31',
      openTaskCount: 7,
      doneTaskCount: 1,
      totalTaskCount: 8,
      previewTasks: [
        { id: tDue1, title: 'Task 1 urgent', status: 'todo', priority: 'urgent', due: '2026-12-01T09:00:00.000Z' },
        { id: tDue2, title: 'Task 2 checked out', status: 'todo', priority: 'high', due: '2026-12-02T09:00:00.000Z' },
        { id: tDue3, title: 'Task 3 vacant seat', status: 'in_progress', priority: null, due: '2026-12-03T09:00:00.000Z' },
        { id: tDue4, title: 'Task 4 waiting', status: 'waiting', priority: 'medium', due: '2026-12-04T09:00:00.000Z' },
        { id: tDue5, title: 'Task 5 review', status: 'in_review', priority: 'low', due: '2026-12-05T09:00:00.000Z' },
      ],
    });
    expect(JSON.stringify(resolved.projects[projAlpha]?.previewTasks)).not.toContain(tDue6);
    expect(JSON.stringify(resolved.projects[projAlpha]?.previewTasks)).not.toContain(tNoDue);
    expect(JSON.stringify(resolved.projects[projAlpha]?.previewTasks)).not.toContain(tDone);
    expect(JSON.stringify(resolved.projects[projAlpha]?.previewTasks)).not.toContain(tCancelled);

    expect(resolved.projects[projBeta]).toEqual({
      id: projBeta,
      name: 'Beta Ops',
      status: 'active',
      healthStatus: 'at_risk',
      targetOn: null,
      openTaskCount: 1,
      doneTaskCount: 0,
      totalTaskCount: 1,
      previewTasks: [{ id: tBeta, title: 'Beta task', status: 'todo', priority: 'medium', due: null }],
    });
    expect(resolved.projects[missingId]).toBeNull();

    // Cancelled-only project yields 0 counts and empty previewTasks; uppercase requested UUID keys are preserved.
    const upperTaskKey = tDue1.toUpperCase();
    const edgeResolved = await query<NoteEmbedsResolveOutput>(member.userId, orgId, 'notes.embeds.resolve', {
      taskIds: [upperTaskKey],
      projectIds: [projCancelledOnly],
    });
    expect(edgeResolved.tasks[upperTaskKey]?.id).toBe(tDue1);
    expect(edgeResolved.projects[projCancelledOnly]).toEqual({
      id: projCancelledOnly,
      name: 'Cancelled Only',
      status: 'active',
      healthStatus: null,
      targetOn: null,
      openTaskCount: 0,
      doneTaskCount: 0,
      totalTaskCount: 0,
      previewTasks: [],
    });

    // Viewer role resolves embeds cleanly with canEditStatus: false.
    const viewerResolved = await query<NoteEmbedsResolveOutput>(viewer.userId, orgId, 'notes.embeds.resolve', {
      taskIds: [tDue1, tStandalone],
      projectIds: [projBeta],
    });
    expect(viewerResolved.tasks[tDue1]?.canEditStatus).toBe(false);
    expect(viewerResolved.tasks[tStandalone]?.canEditStatus).toBe(false);
    expect(viewerResolved.projects[projBeta]?.name).toBe('Beta Ops');

    // Input cap (> 50 IDs) is rejected at both Runtime and ORPC layers.
    const tooManyIds = Array.from({ length: 51 }, () => randomUUID());
    await expect(
      query(member.userId, orgId, 'notes.embeds.resolve', { taskIds: tooManyIds }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      query(member.userId, orgId, 'notes.embeds.resolve', { projectIds: tooManyIds }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    const overCapTaskRpc = await rpc(fullApp, 'notes/resolveEmbeds', member, { taskIds: tooManyIds }, slug);
    expect(overCapTaskRpc.status).toBe(400);
    const overCapProjectRpc = await rpc(fullApp, 'notes/resolveEmbeds', member, { projectIds: tooManyIds }, slug);
    expect(overCapProjectRpc.status).toBe(400);

    // Non-user agent actor is denied 403 on both notes.embeds.resolve and projects.embeds.resolve.
    await expect(
      workerRt.query('notes.embeds.resolve', { taskIds: [tDue1] }, { actor: agentInfo.actor, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      workerRt.query('projects.embeds.resolve', { projectIds: [projAlpha] }, { actor: agentInfo.actor, orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('enforces cross-org isolation, entity-limited (le_scope) RLS, private project isolation, and Projects-off degradation', async () => {
    const ownerA = await newPerson('iso-owner-a', 'Chu A');
    const limitedMember = await newPerson('iso-limited', 'Ke Toan CN');
    const nonProjectMember = await newPerson('iso-member', 'Nhan Vien Ngoai');
    const nonProjectViewer = await newPerson('iso-viewer', 'Nguoi Xem Ngoai');
    const invitedMember = await newPerson('iso-invited', 'Thanh Vien Rieng');
    const ownerB = await newPerson('iso-owner-b', 'Chu B');

    const orgA = await createOrg(fullRt, asUser(ownerA.userId), 'Iso Org A');
    const orgB = await createOrg(fullRt, asUser(ownerB.userId), 'Iso Org B');

    const { entityA, entityB, seatLimited, seatInvited } = await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer'), ($1, $5, 'member')`,
        [orgA.orgId, limitedMember.userId, nonProjectMember.userId, nonProjectViewer.userId, invitedMember.userId],
      );
      const entA = (
        await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`, [
          orgA.orgId,
        ])
      ).rows[0]?.id as string;
      const entB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhanh B', 'branch', $2) RETURNING id`,
          [orgA.orgId, ownerA.userId],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, limitedMember.userId, entA, ownerA.userId],
      );
      const sLimited = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
           VALUES ($1, 'KT CN A', 'kernel', 'staff', $2, $3::text[], 'active') RETURNING id`,
          [orgA.orgId, limitedMember.userId, [entA]],
        )
      ).rows[0]?.id as string;
      const sInvited = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, le_scope, status)
           VALUES ($1, 'PM Rieng', 'kernel', 'staff', $2, ARRAY['*']::text[], 'active') RETURNING id`,
          [orgA.orgId, invitedMember.userId],
        )
      ).rows[0]?.id as string;
      return { entityA: entA, entityB: entB, seatLimited: sLimited, seatInvited: sInvited };
    });

    // Org-visible project containing entityA and entityB tasks.
    const { projectId: orgProjId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Du an Tong hop',
      visibility: 'org',
    });

    const { taskEntAOpen, taskEntADone, taskEntBOpen, taskEntBDone } = await withAdmin(async (c) => {
      const mk = async (title: string, entityId: string, status: string, assignee: string | null) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, assignee_position_id, status)
             VALUES ($1, $2, 'human', 'user', $3, $4, $5) RETURNING id`,
            [orgA.orgId, title, entityId, assignee, status],
          )
        ).rows[0]?.id as string;
      return {
        taskEntAOpen: await mk('Viec CN A mo', entityA, 'todo', seatLimited),
        taskEntADone: await mk('Viec CN A xong', entityA, 'done', seatLimited),
        taskEntBOpen: await mk('BI_MAT_CN_B_OPEN', entityB, 'todo', null),
        taskEntBDone: await mk('BI_MAT_CN_B_DONE', entityB, 'done', null),
      };
    });
    for (const tid of [taskEntAOpen, taskEntADone, taskEntBOpen, taskEntBDone]) {
      await exec(ownerA.userId, orgA.orgId, 'projects.task.add', { projectId: orgProjId, taskId: tid });
    }

    // Private project with invitedMember + task inside it.
    const { projectId: privProjId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'BI_MAT_PRIVATE_PROJECT',
      visibility: 'private',
      memberUserIds: [invitedMember.userId],
    });
    const { taskId: privTaskId } = await exec<{ taskId: string }>(ownerA.userId, orgA.orgId, 'projects.task.create', {
      projectId: privProjId,
      title: 'BI_MAT_PRIVATE_TASK',
      assigneePositionId: seatInvited,
      priority: 'urgent',
    });

    // 1. Cross-org isolation: Org B owner gets uniform null for Org A tasks & projects.
    const randomMissing = randomUUID();
    const crossOrgRes = await query<NoteEmbedsResolveOutput>(ownerB.userId, orgB.orgId, 'notes.embeds.resolve', {
      taskIds: [taskEntAOpen, privTaskId, randomMissing],
      projectIds: [orgProjId, privProjId, randomMissing],
    });
    expect(crossOrgRes).toEqual({
      tasks: { [taskEntAOpen]: null, [privTaskId]: null, [randomMissing]: null },
      projects: { [orgProjId]: null, [privProjId]: null, [randomMissing]: null },
    });

    // 2. Entity-limited member RLS: sees entityA task, gets null for entityB task,
    //    AND entityB tasks inside orgProjId are excluded from counts and previewTasks!
    const fullOwnerView = await query<NoteEmbedsResolveOutput>(ownerA.userId, orgA.orgId, 'notes.embeds.resolve', {
      taskIds: [taskEntAOpen, taskEntBOpen],
      projectIds: [orgProjId],
    });
    expect(fullOwnerView.projects[orgProjId]).toMatchObject({
      openTaskCount: 2,
      doneTaskCount: 2,
      totalTaskCount: 4,
    });
    expect(fullOwnerView.projects[orgProjId]?.previewTasks.map((t) => t.id).sort()).toEqual(
      [taskEntAOpen, taskEntBOpen].sort(),
    );

    const limitedView = await query<NoteEmbedsResolveOutput>(limitedMember.userId, orgA.orgId, 'notes.embeds.resolve', {
      taskIds: [taskEntAOpen, taskEntBOpen, taskEntBDone],
      projectIds: [orgProjId],
    });
    expect(limitedView.tasks[taskEntAOpen]?.id).toBe(taskEntAOpen);
    expect(limitedView.tasks[taskEntBOpen]).toBeNull();
    expect(limitedView.tasks[taskEntBDone]).toBeNull();
    expect(limitedView.projects[orgProjId]).toMatchObject({
      openTaskCount: 1,
      doneTaskCount: 1,
      totalTaskCount: 2,
    });
    expect(limitedView.projects[orgProjId]?.previewTasks.map((t) => t.id)).toEqual([taskEntAOpen]);
    expect(JSON.stringify(limitedView)).not.toContain('BI_MAT_CN_B');

    // 3. Private project RLS: non-members (member & viewer) receive uniform null; invitedMember resolves both.
    const nonMemberView = await query<NoteEmbedsResolveOutput>(nonProjectMember.userId, orgA.orgId, 'notes.embeds.resolve', {
      taskIds: [privTaskId, randomMissing],
      projectIds: [privProjId, randomMissing],
    });
    expect(nonMemberView).toEqual({
      tasks: { [privTaskId]: null, [randomMissing]: null },
      projects: { [privProjId]: null, [randomMissing]: null },
    });
    const nonMemberViewerView = await query<NoteEmbedsResolveOutput>(
      nonProjectViewer.userId,
      orgA.orgId,
      'notes.embeds.resolve',
      {
        taskIds: [privTaskId],
        projectIds: [privProjId],
      },
    );
    expect(nonMemberViewerView).toEqual({
      tasks: { [privTaskId]: null },
      projects: { [privProjId]: null },
    });
    const invitedView = await query<NoteEmbedsResolveOutput>(invitedMember.userId, orgA.orgId, 'notes.embeds.resolve', {
      taskIds: [privTaskId],
      projectIds: [privProjId],
    });
    expect(invitedView.tasks[privTaskId]?.projectId).toBe(privProjId);
    expect(invitedView.tasks[privTaskId]?.projectName).toBe('BI_MAT_PRIVATE_PROJECT');
    expect(invitedView.projects[privProjId]?.id).toBe(privProjId);

    // 4. Projects module disabled via org_app_on (kernel.org.set_app enabled: false):
    //    notes.embeds.resolve still resolves visible kernel tasks with null project metadata,
    //    keeps private project tasks hidden from non-members, and maps all projectIds to null.
    await exec(ownerA.userId, orgA.orgId, 'kernel.org.set_app', { module: 'projects', enabled: false });

    const offInvitedRpc = await rpc(
      fullApp,
      'notes/resolveEmbeds',
      invitedMember,
      {
        taskIds: [taskEntAOpen, privTaskId],
        projectIds: [orgProjId, privProjId],
      },
      orgA.slug,
    );
    expect(offInvitedRpc.status).toBe(200);
    const offInvited = offInvitedRpc.body as unknown as NoteEmbedsResolveOutput;
    expect(offInvited.tasks[taskEntAOpen]).toEqual({
      id: taskEntAOpen,
      title: 'Viec CN A mo',
      status: 'todo',
      due: null,
      priority: null,
      taskKey: null,
      assigneeName: 'Ke Toan CN',
      projectId: null,
      projectName: null,
      canEditStatus: true,
    });
    expect(offInvited.tasks[privTaskId]).toEqual({
      id: privTaskId,
      title: 'BI_MAT_PRIVATE_TASK',
      status: 'todo',
      due: null,
      priority: null,
      taskKey: null,
      assigneeName: 'Thanh Vien Rieng',
      projectId: null,
      projectName: null,
      canEditStatus: true,
    });
    expect(offInvited.projects).toEqual({ [orgProjId]: null, [privProjId]: null });

    // Non-member still cannot see private project task even when projects app is off.
    const offNonMember = await query<NoteEmbedsResolveOutput>(
      nonProjectMember.userId,
      orgA.orgId,
      'notes.embeds.resolve',
      { taskIds: [privTaskId, taskEntAOpen], projectIds: [privProjId, orgProjId] },
    );
    expect(offNonMember.tasks[privTaskId]).toBeNull();
    expect(offNonMember.tasks[taskEntAOpen]?.id).toBe(taskEntAOpen);
    expect(offNonMember.projects).toEqual({ [privProjId]: null, [orgProjId]: null });

    // Re-enable projects and also verify absentModules & unentitled org degradation.
    await exec(ownerA.userId, orgA.orgId, 'kernel.org.set_app', { module: 'projects', enabled: true });

    const restored = await query<NoteEmbedsResolveOutput>(invitedMember.userId, orgA.orgId, 'notes.embeds.resolve', {
      taskIds: [privTaskId],
      projectIds: [privProjId],
    });
    expect(restored.tasks[privTaskId]?.projectId).toBe(privProjId);
    expect(restored.projects[privProjId]?.name).toBe('BI_MAT_PRIVATE_PROJECT');

    const absentRpc = await rpc(
      noProjectsApp,
      'notes/resolveEmbeds',
      invitedMember,
      { taskIds: [privTaskId], projectIds: [privProjId] },
      orgA.slug,
    );
    expect(absentRpc.status).toBe(200);
    expect(absentRpc.body).toEqual({
      tasks: {
        [privTaskId]: {
          id: privTaskId,
          title: 'BI_MAT_PRIVATE_TASK',
          status: 'todo',
          due: null,
          priority: null,
          taskKey: null,
          assigneeName: 'Thanh Vien Rieng',
          projectId: null,
          projectName: null,
          canEditStatus: true,
        },
      },
      projects: { [privProjId]: null },
    });

    const unentitledRpc = await rpc(
      unentitledApp,
      'notes/resolveEmbeds',
      invitedMember,
      { taskIds: [privTaskId], projectIds: [privProjId] },
      orgA.slug,
    );
    expect(unentitledRpc.status).toBe(200);
    expect((unentitledRpc.body as unknown as NoteEmbedsResolveOutput).projects).toEqual({ [privProjId]: null });
    expect((unentitledRpc.body as unknown as NoteEmbedsResolveOutput).tasks[privTaskId]?.projectId).toBeNull();

    // Direct query sanity on noProjectsRt & unentitledRt.
    const absentDirect = await query<NoteEmbedsResolveOutput>(
      invitedMember.userId,
      orgA.orgId,
      'notes.embeds.resolve',
      { taskIds: [privTaskId], projectIds: [privProjId] },
      noProjectsRt,
    );
    expect(absentDirect.projects[privProjId]).toBeNull();
    expect(absentDirect.tasks[privTaskId]?.id).toBe(privTaskId);
  });
});
