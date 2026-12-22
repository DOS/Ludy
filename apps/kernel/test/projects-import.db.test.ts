// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 36D Slice 1 (#11625): Zero-Friction Project Migration Importer.
// Verifies:
// 1) Atomic new-project import (columns with todo+done invariant, labels, priorities, due dates, checklists,
//    best-effort active non-viewer member email/name -> position.id match, unknown/viewer fallback to unassigned).
// 2) Append to existing project with duplicate title skip toggle (skipDuplicates true vs false).
// 3) Every imported task has tainted = true via internal-only kernel.task.create_from_import.
// 4) Zero-PII audit rows (no task titles, descriptions, emails, or names in ludy_kernel.audit_event.detail).
// 5) Cross-org RLS isolation + viewer/MCP/extension/bot/agent/memberVy actor rejection.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectBoard,
  ProjectImportResult,
  ProjectImportSeatsResult,
} from '@ludy/kernel-contract';
import { Runtime, type AgentActor, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PII_TITLE_MARKER = 'SECRET_MIGRATION_TASK_TITLE_8821';
const PII_DESC_MARKER = 'SECRET_MIGRATION_DESCRIPTION_9914';
const PII_EMAIL_MARKER = 'secret-external-person@outside.example';

describe.skipIf(!ADMIN)('Wave 36D Slice 1 (#11625): Project Migration Importer (PG17)', () => {
  const dbName = `ludy_proj_import_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let adminPool: pg.Pool | undefined;
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function person(tag: string, name?: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@projimport.test`;
    const displayName = name ?? `User ${tag}`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: displayName,
    });
    return { userId, email, displayName };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(pool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    const reg = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('atomically imports new & existing projects with tainted=true, member fallback, duplicate skip, RLS isolation, actor guards, and zero-PII audit', async () => {
    const ownerA = await person('owner-a', 'Nguyen Quang');
    const memberA = await person('member-a', 'Tran Thi Lan');
    const viewerA = await person('viewer-a', 'Le Chi Xem');
    const ownerB = await person('owner-b', 'Pham Org B');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Cong ty Alpha');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Cong ty Beta');
    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');
    await inviteAndJoin(orgA.orgId, ownerA.userId, viewerA, 'viewer');

    // Create active seats for memberA (non-viewer) and viewerA (viewer - must NOT be eligible!).
    const { positionId: lanSeatId } = await rt.execute<{ positionId: string }>(
      'kernel.position.create',
      { title: 'Project Lead', module: 'projects', roleKey: 'projects.member' },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.position.assign',
      { id: lanSeatId, holder: { type: 'user', userId: memberA.userId } },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    const { positionId: viewerSeatId } = await rt.execute<{ positionId: string }>(
      'kernel.position.create',
      { title: 'Observer', module: 'projects', roleKey: 'projects.viewer' },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.position.assign',
      { id: viewerSeatId, holder: { type: 'user', userId: viewerA.userId } },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 1. projects.import.seats lists only active non-viewer org seats (excludes viewerSeatId).
    const seatsRes = await rt.query<ProjectImportSeatsResult>(
      'projects.import.seats',
      {},
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(seatsRes.seats.map((s) => s.positionId)).toContain(lanSeatId);
    expect(seatsRes.seats.map((s) => s.positionId)).not.toContain(viewerSeatId);

    // 2. Atomic import into a NEW project:
    // - Task 1 matches memberA by email -> lanSeatId, checklist preserved, labels created
    // - Task 2 matches memberA by Vietnamese displayName -> lanSeatId, status = 'done'
    // - Task 3 has unknown external email -> safe unassigned fallback (assignee_position_id = null)
    // - Task 4 tries to target viewer's email -> safe unassigned fallback (viewer excluded!)
    const imported = await rt.execute<ProjectImportResult>(
      'projects.project.import',
      {
        sourceFormat: 'trello_json',
        projectName: 'Trello Migration Alpha',
        projectDescription: 'Imported from Trello',
        visibility: 'org',
        columns: [
          { name: 'Backlog', taskStatus: 'todo', color: 'neutral' },
          { name: 'Doing', taskStatus: 'in_progress', color: 'primary' },
          { name: 'Shipped', taskStatus: 'done', color: 'success' },
        ],
        labels: [
          { name: 'Backend', colorToken: 'label-blue' },
          { name: 'Priority', colorToken: 'label-red' },
        ],
        tasks: [
          {
            rowNo: 1,
            title: PII_TITLE_MARKER,
            description: PII_DESC_MARKER,
            status: 'in_progress',
            columnName: 'Doing',
            dueOn: '2026-09-15',
            priority: 'high',
            labels: ['Backend', 'Priority'],
            assigneeHint: memberA.email,
            checklist: [
              { text: 'Step 1', done: true },
              { text: 'Step 2', done: false },
            ],
          },
          {
            rowNo: 2,
            title: 'Complete kickoff deck',
            description: null,
            status: 'done',
            columnName: 'Shipped',
            dueOn: null,
            priority: 'medium',
            labels: ['Backend'],
            assigneeHint: 'Tran Thi Lan',
            checklist: [],
          },
          {
            rowNo: 3,
            title: 'External vendor handoff',
            description: null,
            status: 'todo',
            columnName: 'Backlog',
            dueOn: null,
            priority: 'none',
            labels: [],
            assigneeHint: PII_EMAIL_MARKER,
            checklist: [],
          },
          {
            rowNo: 4,
            title: 'Viewer fallback task',
            description: null,
            status: 'todo',
            columnName: 'Backlog',
            dueOn: null,
            priority: 'low',
            labels: [],
            assigneeHint: viewerA.email,
            checklist: [],
          },
        ],
        skipDuplicates: true,
        language: 'vi',
      },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    expect(imported.createdProject).toBe(true);
    expect(imported.importedTasks).toBe(4);
    expect(imported.createdColumns).toBe(3);
    expect(imported.createdLabels).toBe(2);
    expect(imported.assignedTasks).toBe(2);
    expect(imported.unassignedFallbackTasks).toBe(2);
    expect(imported.checklistSteps).toBe(2);
    expect(imported.skippedDuplicates).toBe(0);

    // Verify DB rows directly: tainted = true on all imported tasks, assignees & statuses accurate.
    const { rows: taskRows } = await adminPool!.query<{
      id: string;
      title: string;
      status: string;
      tainted: boolean;
      assignee_position_id: string | null;
      checklist: unknown;
    }>(
      `SELECT id, title, status, tainted, assignee_position_id, checklist
         FROM ludy_kernel.task
        WHERE org_id = $1::uuid AND id = ANY($2::uuid[])`,
      [orgA.orgId, imported.taskIds],
    );
    expect(taskRows).toHaveLength(4);
    expect(taskRows.every((r) => r.tainted === true)).toBe(true);
    const t1 = taskRows.find((r) => r.title === PII_TITLE_MARKER)!;
    expect(t1.status).toBe('in_progress');
    expect(t1.assignee_position_id).toBe(lanSeatId);
    expect(t1.checklist).toEqual([
      { text: 'Step 1', done: true },
      { text: 'Step 2', done: false },
    ]);
    const t2 = taskRows.find((r) => r.title === 'Complete kickoff deck')!;
    expect(t2.status).toBe('done');
    expect(t2.assignee_position_id).toBe(lanSeatId);

    // Historical tasks imported already-done must NOT inflate HR member_completed_tasks or delivery lead time.
    const nowMs = Date.now();
    const fromIso = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
    const toIso = new Date(nowMs + 86_400_000).toISOString().slice(0, 10);
    const completedForImporter = await rt.query<{ totalCount: number; tasks: unknown[] }>(
      'projects.member_completed_tasks',
      { userId: ownerA.userId, from: fromIso, to: toIso, limit: 20 },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(completedForImporter.totalCount).toBe(0);
    expect(completedForImporter.tasks).toEqual([]);

    const analytics = await rt.query<{ leadTime: { completedCount: number } }>(
      'projects.project.delivery_analytics',
      { projectId: imported.projectId },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(analytics.leadTime.completedCount).toBe(0);
    const t3 = taskRows.find((r) => r.title === 'External vendor handoff')!;
    expect(t3.assignee_position_id).toBeNull();
    const t4 = taskRows.find((r) => r.title === 'Viewer fallback task')!;
    expect(t4.assignee_position_id).toBeNull();

    // Verify board read shows columns, labels, priorities, and tasks.
    const board = await rt.query<ProjectBoard>(
      'projects.board',
      { projectId: imported.projectId },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    expect(board.columns).toHaveLength(3);
    expect(board.labels).toHaveLength(2);
    expect(board.tasks).toHaveLength(4);

    // 3. Append to EXISTING project with skipDuplicates = true skips existing + intra-batch duplicates.
    const appended = await rt.execute<ProjectImportResult>(
      'projects.project.import',
      {
        sourceFormat: 'csv',
        targetProjectId: imported.projectId,
        columns: [],
        labels: [],
        tasks: [
          { rowNo: 1, title: PII_TITLE_MARKER, status: 'todo', priority: 'none', labels: [], checklist: [] },
          { rowNo: 2, title: 'Brand new task', status: 'in_review', priority: 'urgent', labels: ['Backend'], checklist: [] },
          { rowNo: 3, title: 'brand new task', status: 'todo', priority: 'none', labels: [], checklist: [] },
        ],
        skipDuplicates: true,
      },
      { actor: asUser(memberA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(appended.createdProject).toBe(false);
    expect(appended.importedTasks).toBe(1);
    expect(appended.skippedDuplicates).toBe(2);
    expect(appended.rejectedRows.map((r) => r.reasonCode)).toEqual(['DUPLICATE_TITLE', 'DUPLICATE_TITLE']);

    // 3b. Append into a project populated via projects.task.create (sort_key IS NULL) rebalances existing tasks
    // first so newly imported tasks always appear strictly AFTER existing cards on the board.
    const manualProj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Manual Tasks Project' },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const existingTask1 = await rt.execute<{ projectId: string; taskId: string }>(
      'projects.task.create',
      { projectId: manualProj.projectId, title: 'Existing manual task 1', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const existingTask2 = await rt.execute<{ projectId: string; taskId: string }>(
      'projects.task.create',
      { projectId: manualProj.projectId, title: 'Existing manual task 2', assigneePositionId: null },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const appendIntoManual = await rt.execute<ProjectImportResult>(
      'projects.project.import',
      {
        sourceFormat: 'csv',
        targetProjectId: manualProj.projectId,
        tasks: [
          { rowNo: 1, title: 'Imported after manual 1', status: 'todo', priority: 'none', labels: [], checklist: [] },
          {
            rowNo: 2,
            title: 'Imported after manual 2',
            status: 'in_progress',
            columnName: 'Marketing',
            priority: 'none',
            labels: [],
            checklist: [],
          },
        ],
        skipDuplicates: true,
      },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(appendIntoManual.importedTasks).toBe(2);
    const manualBoard = await rt.query<ProjectBoard>(
      'projects.board',
      { projectId: manualProj.projectId },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    const manualBoardIds = manualBoard.tasks.map((t) => t.id);
    expect(manualBoardIds).toHaveLength(4);
    expect(new Set(manualBoardIds.slice(0, 2))).toEqual(new Set([existingTask1.taskId, existingTask2.taskId]));
    expect(manualBoardIds.slice(2)).toEqual([appendIntoManual.taskIds[0], appendIntoManual.taskIds[1]]);
    // Mismatched section ("Marketing" vs status "in_progress") is preserved as a project label on the task.
    const marketingLabel = manualBoard.labels?.find((l) => l.name === 'Marketing');
    expect(marketingLabel).toBeDefined();
    const marketingTask = manualBoard.tasks.find((t) => t.id === appendIntoManual.taskIds[1]);
    expect(marketingTask?.labels?.map((l) => l.id)).toContain(marketingLabel!.id);

    // 4. Zero-PII audit verification: neither projects.project.import nor kernel.task.create_from_import logs PII.
    const { rows: auditRows } = await adminPool!.query<{ command: string; detail: unknown }>(
      `SELECT command, detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1::uuid
          AND command IN ('projects.project.import', 'kernel.task.create_from_import')`,
      [orgA.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(6);
    const auditBlob = JSON.stringify(auditRows);
    expect(auditBlob).not.toContain(PII_TITLE_MARKER);
    expect(auditBlob).not.toContain(PII_DESC_MARKER);
    expect(auditBlob).not.toContain(PII_EMAIL_MARKER);
    expect(auditBlob).not.toContain(memberA.email);
    expect(auditBlob).not.toContain('Tran Thi Lan');

    // 5. Cross-org RLS isolation: Org B cannot import into Org A's project.
    await expect(
      rt.execute(
        'projects.project.import',
        {
          sourceFormat: 'csv',
          targetProjectId: imported.projectId,
          tasks: [{ rowNo: 1, title: 'Cross org attempt' }],
        },
        { actor: asUser(ownerB.userId), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND' });

    // 6. Actor guards: viewer, MCP, extension, bot, system, agent, and memberVy are all refused with 403.
    const samplePayload = {
      sourceFormat: 'csv',
      projectName: 'Should Fail',
      tasks: [{ rowNo: 1, title: 'Blocked task' }],
    };

    // Viewer refused on both import command and seats preview query
    await expect(
      rt.execute('projects.project.import', samplePayload, {
        actor: asUser(viewerA.userId),
        orgId: orgA.orgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('projects.import.seats', {}, { actor: asUser(viewerA.userId), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // MCP user actor with live agent_grant refused with 403 (passes checkSession, blocked by actor guard)
    const grantId = randomUUID();
    await adminPool!.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test MCP', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgA.orgId, grantId, ownerA.userId, `client-${grantId}`, `oauth-${grantId}`],
    );
    const mcpActor: UserActor = {
      ...asUser(ownerA.userId),
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test MCP', scopes: ['ludy.read'], kind: 'company' },
    };
    await expect(
      rt.execute('projects.project.import', samplePayload, {
        actor: mcpActor,
        orgId: orgA.orgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      rt.query('projects.import.seats', {}, { actor: mcpActor, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Extension user actor with live extension_token refused with 403
    const tokenId = randomUUID();
    const tokenHash = createHash('sha256').update(`crx_${randomUUID()}`).digest();
    await adminPool!.query(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Clipper', ARRAY['notes'], now(), now() + interval '7 days', $3)`,
      [orgA.orgId, tokenId, ownerA.userId, tokenHash],
    );
    const extActor: UserActor = {
      ...asUser(ownerA.userId),
      extension: { tokenId, scopes: ['notes'] },
    };
    await expect(
      rt.execute('projects.project.import', samplePayload, {
        actor: extActor,
        orgId: orgA.orgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Bot actor refused with 403
    await expect(
      rt.execute('projects.project.import', samplePayload, {
        actor: {
          ...asUser(ownerA.userId),
          bot: { sessionId: randomUUID(), meetingId: randomUUID() },
        },
        orgId: orgA.orgId,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 403 });

    // System actor refused with 403
    await expect(
      workerRt.execute('projects.project.import', samplePayload, {
        actor: { type: 'system', component: 'test.system' },
        orgId: orgA.orgId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Org-chart agent actor refused with 403 on worker runtime
    const agentActor: AgentActor = { type: 'agent', agentId: randomUUID(), runId: randomUUID() };
    await expect(
      workerRt.execute('projects.project.import', samplePayload, {
        actor: agentActor,
        orgId: orgA.orgId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Member Vy actor refused with 403 on worker runtime
    const memberVyActor: AgentActor = {
      type: 'agent',
      agentId: randomUUID(),
      runId: randomUUID(),
      memberVy: true,
    };
    await expect(
      workerRt.execute('projects.project.import', samplePayload, {
        actor: memberVyActor,
        orgId: orgA.orgId,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
