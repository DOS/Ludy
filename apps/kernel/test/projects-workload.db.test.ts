// SPDX-License-Identifier: AGPL-3.0-only
// Projects Resource Planning and Team Workload (Wave 8, Slice 1, #5461, ADR-0061) on PostgreSQL 17:
// 1) Zero-setup defaults (2400 min/week, 8 tasks/week) across all org members without member_capacity rows.
// 2) Seat-to-member rollup (merging multiple positions held by one user, unassigned/vacant bucket, separate AI agent strip).
// 3) 1w/2w/4w ISO week buckets in Asia/Ho_Chi_Minh, overdue, unscheduled, dependency-blocked, time_entry loggedMinutes, storyPoints, overload flags.
// 4) Capacity upsert RBAC (owner/admin any member, member self-only, viewer 403, agent 403) + direct SQL RLS enforcement.
// 5) projects.task.set_estimate & projects.workload.rebalance preserving TASK_CHECKED_OUT, POSITION_ARCHIVED, OUTSIDE_LEGAL_ENTITY, TASK_STALE_REVISION, and kernel.task.assigned.
// 6) le_scope isolation (hiddenByEntityCount), org export (EXPORT_TABLES), and org_purge cleanup.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  EXPORT_TABLE_NAMES,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { InboxReader } from '@ludy/agent';
import {
  isVietnamHoliday,
  type ProjectCapacityUpsertResult,
  type ProjectTaskSetEstimateResult,
  type ProjectWorkloadExportCsvResult,
  type ProjectWorkloadRebalanceBatchResult,
  type ProjectWorkloadRebalanceResult,
  type ProjectWorkloadSummary,
} from '@ludy/kernel-contract';
import { Runtime, type AgentActor, type BlobStore, sha256Hex } from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries, type ProjectWorkloadRebalanceAssistSource } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { ExportSealer, exportAad } from '../src/export-seal.ts';
import { runOrgExport } from '../src/org-export.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { prepareProjectWorkloadRebalanceAssist, projectWorkloadAi } from '../src/project-workload-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const DAY = 24 * 60 * 60 * 1000;
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error(`missing blob ${key}`);
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('projects resource planning & weekly team workload on PG17 (#5461)', () => {
  const dbName = `ludy_test_proj_wkld_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
  const exportKeyBytes = randomBytes(32);
  const sealer = new ExportSealer(exportKeyBytes);

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function newPerson(tag: string) {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-workload.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { subject, email, userId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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
    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: wUrl.toString(), max: 2 });
    db = createDb(pool);

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('aggregates cross-project weekly workload with zero-setup defaults, enforces capacity RBAC/RLS, and supports rebalance + org_purge', async () => {
    const owner = await newPerson('wkld-owner');
    const admin = await newPerson('wkld-admin');
    const memberA = await newPerson('wkld-member-a');
    const memberB = await newPerson('wkld-member-b');
    const viewer = await newPerson('wkld-viewer');
    const outsider = await newPerson('wkld-outsider');

    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Quản Lý Tải');
    const otherOrg = await createOrg(rt, asUser(outsider.userId), 'Tổ chức Ngoài');

    for (const [person, role] of [
      [admin, 'admin'],
      [memberA, 'member'],
      [memberB, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const inv = await rt.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email: person.email, role },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(person.userId) });
    }

    // Create two seats for memberA (testing multi-seat rollup into one member row), one vacant seat, one archived seat, and one AI agent seat.
    const seatA1 = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Trưởng nhóm kỹ thuật', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    const seatA2 = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Kiến trúc sư giải pháp', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute('kernel.position.assign', { id: seatA1, holder: { type: 'user', userId: memberA.userId } }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });
    await rt.execute('kernel.position.assign', { id: seatA2, holder: { type: 'user', userId: memberA.userId } }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    const seatB = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Chuyên viên vận hành', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute('kernel.position.assign', { id: seatB, holder: { type: 'user', userId: memberB.userId } }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    const vacantSeat = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Vị trí đang tuyển', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;

    const archivedSeat = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Vị trí cũ đã ngừng', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute('kernel.position.update', { id: archivedSeat, status: 'archived' }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    const aiSeat = (
      await rt.execute<{ agentId: string; positionId: string }>(
        'kernel.agent.template.install',
        { templateKey: 'finance.chief_accountant', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    );

    const { projectId: projA } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Pilot A',
    });
    const { projectId: projB } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Nội bộ B',
    });
    await exec(owner.userId, org.orgId, 'projects.project.update', { projectId: projA, pointsEnabled: true });

    // Query initial defaults to obtain exact week window in Asia/Ho_Chi_Minh.
    const initialSummary = await query<ProjectWorkloadSummary>(viewer.userId, org.orgId, 'projects.workload.summary', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(initialSummary.members).toHaveLength(5);
    const initialMemberA = initialSummary.members.find((m) => m.userId === memberA.userId)!;
    expect(initialMemberA.capacity).toEqual({
      weeklyMinutes: 2400,
      maxActiveTasks: 8,
      hasOverride: false,
      canEdit: false, // viewer cannot edit memberA's capacity
    });
    expect(initialMemberA.positionIds).toEqual(expect.arrayContaining([seatA1, seatA2]));

    const week1MidIso = `${initialSummary.window.weeks[0]!.weekEnd}T10:00:00.000Z`;
    const week2MidIso = `${initialSummary.window.weeks[1]!.weekEnd}T10:00:00.000Z`;
    const overdueIso = new Date(Date.now() - 10 * DAY).toISOString();

    // Seed tasks across two projects and both seats held by memberA, exceeding 2400 min in week 1.
    const tA1 = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Thiết kế kiến trúc DB',
        assigneePositionId: seatA1,
        due: week1MidIso,
        storyPoints: 5,
        estimatedMinutes: 1500,
      })
    ).taskId;
    const tA2 = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projB,
        title: 'Tích hợp luồng đồng bộ',
        assigneePositionId: seatA2,
        due: week1MidIso,
        estimatedMinutes: 1200,
      })
    ).taskId;
    // Blocker dependency making tA2 blocked.
    const tBlocker = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projB,
        title: 'Chờ phê duyệt kết nối',
        assigneePositionId: seatB,
        due: week2MidIso,
        estimatedMinutes: 180,
      })
    ).taskId;
    await exec(owner.userId, org.orgId, 'projects.dependency.add', {
      projectId: projB,
      blockerTaskId: tBlocker,
      blockedTaskId: tA2,
    });

    // Overdue, unscheduled, vacant-seat, and AI-seat tasks.
    const tOverdue = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Việc quá hạn tuần trước',
        assigneePositionId: seatA1,
        due: overdueIso,
        estimatedMinutes: 240,
      })
    ).taskId;
    const tUnscheduled = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Việc chưa có hạn',
        assigneePositionId: null,
        estimatedMinutes: 90,
      })
    ).taskId;
    const tVacant = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Việc trên ghế trống',
        assigneePositionId: vacantSeat,
        due: week1MidIso,
        estimatedMinutes: 60,
      })
    ).taskId;
    const tAgent = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projA,
        title: 'Đối chiếu hóa đơn tự động',
        assigneePositionId: aiSeat.positionId,
        due: week1MidIso,
        estimatedMinutes: 120,
      })
    ).taskId;

    // Log 90 minutes for memberA in week 1 via time_entry.
    await exec(memberA.userId, org.orgId, 'projects.time.log', {
      projectId: projA,
      taskId: tA1,
      startedAt: week1MidIso,
      durationMinutes: 90,
      billable: false,
    });

    const summaryAfterSeed = await query<ProjectWorkloadSummary>(memberA.userId, org.orgId, 'projects.workload.summary', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const rowA = summaryAfterSeed.members.find((m) => m.userId === memberA.userId)!;
    expect(rowA.capacity.canEdit).toBe(true);
    expect(rowA.weeks[0]!.openTasks).toBe(2);
    expect(rowA.weeks[0]!.blockedTasks).toBe(1);
    expect(rowA.weeks[0]!.estimatedMinutes).toBe(2700);
    expect(rowA.weeks[0]!.loggedMinutes).toBe(90);
    expect(rowA.weeks[0]!.storyPoints).toBe(5);
    expect(rowA.weeks[0]!.overloaded).toBe(true);
    expect(rowA.weeks[0]!.overloadReasons).toEqual(['minutes']);
    expect(rowA.overdue.openTasks).toBe(1);
    expect(rowA.overdue.tasks.map((t) => t.id)).toEqual([tOverdue]);
    // Overdue task is NOT double-counted into week 2.
    expect(rowA.weeks[1]!.tasks.map((t) => t.id)).not.toContain(tOverdue);

    expect(summaryAfterSeed.unassigned.tasks.map((t) => t.id)).toEqual(expect.arrayContaining([tUnscheduled, tVacant]));
    expect(summaryAfterSeed.unscheduled.tasks.map((t) => t.id)).toContain(tUnscheduled);
    expect(summaryAfterSeed.aiAgents).toHaveLength(1);
    expect(summaryAfterSeed.aiAgents[0]!.tasks.map((t) => t.id)).toEqual([tAgent]);
    expect(summaryAfterSeed.totals.overloadedMembersCount).toBe(1);

    // 4w horizon check.
    const summary4w = await query<ProjectWorkloadSummary>(memberA.userId, org.orgId, 'projects.workload.summary', {
      horizon: '4w',
    });
    expect(summary4w.window.weeks).toHaveLength(4);

    // Capacity upsert RBAC: member edits own, rejected on teammate, viewer/agent rejected, owner/admin edits anyone.
    const selfCap = await exec<ProjectCapacityUpsertResult>(memberA.userId, org.orgId, 'projects.capacity.upsert', {
      userId: memberA.userId,
      weeklyMinutes: 3000,
      maxActiveTasks: null,
    });
    expect(selfCap).toMatchObject({ userId: memberA.userId, weeklyMinutes: 3000, maxActiveTasks: null, hasOverride: true });

    await expect(
      exec(memberA.userId, org.orgId, 'projects.capacity.upsert', {
        userId: memberB.userId,
        weeklyMinutes: 1800,
        maxActiveTasks: 5,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      exec(viewer.userId, org.orgId, 'projects.capacity.upsert', {
        userId: viewer.userId,
        weeklyMinutes: 1800,
        maxActiveTasks: 5,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const agentActor: AgentActor = { type: 'agent', agentId: aiSeat.agentId, runId: randomUUID() };
    await expect(
      rt.execute(
        'projects.capacity.upsert',
        { userId: memberA.userId, weeklyMinutes: 1800, maxActiveTasks: 5 },
        { actor: agentActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      exec(admin.userId, org.orgId, 'projects.capacity.upsert', {
        userId: outsider.userId,
        weeklyMinutes: 1800,
        maxActiveTasks: 5,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_MEMBER_NOT_FOUND' });

    await exec(admin.userId, org.orgId, 'projects.capacity.upsert', {
      userId: memberB.userId,
      weeklyMinutes: 1200,
      maxActiveTasks: 1,
    });

    // Rebalance & set_estimate: check TASK_CHECKED_OUT, POSITION_ARCHIVED, TASK_STALE_REVISION, OUTSIDE_LEGAL_ENTITY, and happy path.
    const estUpdated = await exec<ProjectTaskSetEstimateResult>(memberA.userId, org.orgId, 'projects.task.set_estimate', {
      projectId: projA,
      taskId: tA1,
      estimatedMinutes: 600,
    });
    expect(estUpdated.estimatedMinutes).toBe(600);

    // Zero-migration estimate CAS (#5771): stale expectedEstimatedMinutes rejects with 409 TASK_STALE_REVISION
    // for both projects.task.set_estimate and projects.workload.rebalance (even when kernel task revision is unchanged).
    await expect(
      exec(memberA.userId, org.orgId, 'projects.task.set_estimate', {
        projectId: projA,
        taskId: tA1,
        estimatedMinutes: 900,
        expectedEstimatedMinutes: 1500,
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION', status: 409 });

    const estCasMatched = await exec<ProjectTaskSetEstimateResult>(memberA.userId, org.orgId, 'projects.task.set_estimate', {
      projectId: projA,
      taskId: tA1,
      estimatedMinutes: 720,
      expectedEstimatedMinutes: 600,
    });
    expect(estCasMatched.estimatedMinutes).toBe(720);

    const currentRevA1 = rowA.weeks[0]!.tasks.find((t) => t.id === tA1)!.revision;
    await expect(
      exec(memberA.userId, org.orgId, 'projects.workload.rebalance', {
        projectId: projA,
        taskId: tA1,
        estimatedMinutes: 480,
        expectedRevision: currentRevA1,
        expectedEstimatedMinutes: 600,
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION', status: 409 });

    const rebalancedEstCas = await exec<ProjectWorkloadRebalanceResult>(memberA.userId, org.orgId, 'projects.workload.rebalance', {
      projectId: projA,
      taskId: tA1,
      estimatedMinutes: 600,
      expectedRevision: currentRevA1,
      expectedEstimatedMinutes: 720,
    });
    expect(rebalancedEstCas.estimatedMinutes).toBe(600);

    await expect(
      exec(memberA.userId, org.orgId, 'projects.workload.rebalance', {
        projectId: projA,
        taskId: tA1,
        assigneePositionId: archivedSeat,
      }),
    ).rejects.toMatchObject({ code: 'POSITION_ARCHIVED' });

    await expect(
      exec(memberA.userId, org.orgId, 'projects.workload.rebalance', {
        projectId: projA,
        taskId: tA1,
        estimatedMinutes: 300,
        expectedRevision: 999,
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION' });

    // Live AI lease on tAgent blocks rebalance & set_estimate with TASK_CHECKED_OUT.
    const liveRunId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', now(), now() + interval '1 hour')`,
        [org.orgId, liveRunId, aiSeat.agentId],
      );
      await c.query(
        `UPDATE ludy_kernel.task
            SET checkout_run_id = $3, lock_expires_at = now() + interval '30 minutes'
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, tAgent, liveRunId],
      );
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance', {
        projectId: projA,
        taskId: tAgent,
        assigneePositionId: seatB,
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT' });
    await expect(
      exec(owner.userId, org.orgId, 'projects.task.set_estimate', {
        projectId: projA,
        taskId: tAgent,
        estimatedMinutes: 180,
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT' });

    // Happy rebalance: move tVacant onto seatB in week 2 with 300m estimate.
    const rebalanced = await exec<ProjectWorkloadRebalanceResult>(memberA.userId, org.orgId, 'projects.workload.rebalance', {
      projectId: projA,
      taskId: tVacant,
      assigneePositionId: seatB,
      due: week2MidIso,
      estimatedMinutes: 300,
    });
    expect(rebalanced).toMatchObject({
      projectId: projA,
      taskId: tVacant,
      assigneePositionId: seatB,
      estimatedMinutes: 300,
    });

    // Legal entity scope isolation: branch-scoped member sees hiddenByEntityCount > 0 and 0 default-entity tasks/hours,
    // and rebalancing a default-entity task to a branch-scoped seat rejects with OUTSIDE_LEGAL_ENTITY.
    let leBranch = '';
    let entityTask = '';
    const branchMember = await newPerson('wkld-branch');
    const invBranch = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: branchMember.email, role: 'member' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless('kernel.member.invite.accept', { token: invBranch.acceptPath.split('#')[1] }, { actor: asUser(branchMember.userId) });
    const branchSeat = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Kế toán chi nhánh', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute('kernel.position.assign', { id: branchSeat, holder: { type: 'user', userId: branchMember.userId } }, { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    await withAdmin(async (c) => {
      const defaultLe = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])
      ).rows[0]!.id;
      leBranch = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh Miền Nam', 'branch', $2) RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, branchMember.userId, leBranch, owner.userId],
      );
      entityTask = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.task (org_id, title, assignee_position_id, due, source, source_ref, created_by_type)
           VALUES ($1, 'Việc pháp nhân mặc định', $2, $3, 'human', $4, 'user') RETURNING id`,
          [org.orgId, seatA1, week1MidIso, JSON.stringify({ type: 'kernel.legal_entity', id: defaultLe })],
        )
      ).rows[0]!.id;
    });
    await exec(owner.userId, org.orgId, 'projects.task.add', { projectId: projA, taskId: entityTask });
    await exec(memberA.userId, org.orgId, 'projects.time.log', {
      projectId: projA,
      taskId: entityTask,
      startedAt: week1MidIso,
      durationMinutes: 45,
      billable: false,
    });

    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance', {
        projectId: projA,
        taskId: entityTask,
        assigneePositionId: branchSeat,
      }),
    ).rejects.toMatchObject({ code: 'OUTSIDE_LEGAL_ENTITY' });

    const ownerSummaryAfterEntity = await query<ProjectWorkloadSummary>(owner.userId, org.orgId, 'projects.workload.summary', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(ownerSummaryAfterEntity.members.find((m) => m.userId === memberA.userId)!.weeks[0]!.loggedMinutes).toBe(135);

    const branchSummary = await query<ProjectWorkloadSummary>(branchMember.userId, org.orgId, 'projects.workload.summary', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(branchSummary.totals.hiddenByEntityCount).toBeGreaterThanOrEqual(1);
    const branchMemberA = branchSummary.members.find((m) => m.userId === memberA.userId)!;
    expect(branchMemberA.weeks[0]!.tasks.map((t) => t.id)).not.toContain(entityTask);
    expect(branchMemberA.weeks[0]!.loggedMinutes).toBe(90);

    // Slice 2 (#5462): Formula-safe CSV export with caller-scoped le_scope isolation and AI-off parity.
    const formulaTask = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: projB,
      title: '=CMD("calc")',
      assigneePositionId: seatB,
      due: week1MidIso,
    });
    const ownerCsv = await query<ProjectWorkloadExportCsvResult>(viewer.userId, org.orgId, 'projects.workload.export_csv', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(ownerCsv.filename).toBe(
      `ludy-khoi-luong-${ownerSummaryAfterEntity.window.startDate}-${ownerSummaryAfterEntity.window.endDate}.csv`,
    );
    expect(ownerCsv.csv.startsWith('\uFEFF')).toBe(true);
    expect(ownerCsv.csv).toContain("'=CMD(\"\"calc\"\")");
    expect(ownerCsv.csv).toContain('Việc pháp nhân mặc định');

    const branchCsv = await query<ProjectWorkloadExportCsvResult>(branchMember.userId, org.orgId, 'projects.workload.export_csv', {
      horizon: '2w',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(branchCsv.csv).not.toContain('Việc pháp nhân mặc định');

    // Vy workload rebalance assist: AI-off, viewer forbidden, LE isolation, fail-closed UNKNOWN_ID, and human Apply.
    const assistSource = await query<ProjectWorkloadRebalanceAssistSource>(
      owner.userId,
      org.orgId,
      'projects.workload.rebalance_assist_source',
      { horizon: '2w', timeZone: 'Asia/Ho_Chi_Minh' },
    );
    expect(assistSource.aiAllowed).toBe(true);
    expect(assistSource.tasks.some((t) => t.taskId === formulaTask.taskId)).toBe(true);
    expect(assistSource.tasks.some((t) => t.taskId === tAgent)).toBe(false); // checkedOut task excluded

    const offAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      org.orgId,
      owner.userId,
      assistSource,
      'vi',
    );
    // Wave 18B (#8568): AI-off falls back cleanly to deterministic rule-based proposals when overloaded/conflicting.
    expect(offAssist.ai).toBe('off');
    expect(offAssist.proposals.length).toBeGreaterThanOrEqual(1);
    expect(offAssist.proposals[0]?.source).toBe('deterministic');
    expect(offAssist.proposals[0]?.tainted).toBe(true);

    // Balanced workload with AI off still returns empty proposals.
    const balancedSource: ProjectWorkloadRebalanceAssistSource = {
      ...assistSource,
      members: assistSource.members.map((m) => ({
        ...m,
        weeks: m.weeks.map((w) => ({
          ...w,
          openTasks: 0,
          estimatedMinutes: 0,
          remainingMinutes: m.weeklyMinutes,
          overloaded: false,
        })),
      })),
      tasks: assistSource.tasks.map((t) => ({ ...t, dueDate: null })),
    };
    const balancedOffAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      org.orgId,
      owner.userId,
      balancedSource,
      'vi',
    );
    expect(balancedOffAssist).toEqual({ ai: 'off', proposals: [] });

    const viewerAssistSource = await query<ProjectWorkloadRebalanceAssistSource>(
      viewer.userId,
      org.orgId,
      'projects.workload.rebalance_assist_source',
      { horizon: '2w', timeZone: 'Asia/Ho_Chi_Minh' },
    );
    expect(viewerAssistSource.aiAllowed).toBe(false);
    expect(viewerAssistSource.members).toEqual([]);
    expect(viewerAssistSource.seats).toEqual([]);
    expect(viewerAssistSource.tasks).toEqual([]);
    const viewerAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      org.orgId,
      viewer.userId,
      viewerAssistSource,
      'vi',
    );
    expect(viewerAssist).toEqual({ ai: 'forbidden', proposals: [] });

    const branchAssistSource = await query<ProjectWorkloadRebalanceAssistSource>(
      branchMember.userId,
      org.orgId,
      'projects.workload.rebalance_assist_source',
      { horizon: '2w', timeZone: 'Asia/Ho_Chi_Minh' },
    );
    expect(branchAssistSource.tasks.map((t) => t.taskId)).not.toContain(entityTask);

    const hallucinatedReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', model: 'mock', apiKey: null },
      {
        projectWorkloadRebalanceAssist: async () => ({
          output: {
            moves: [
              {
                taskId: randomUUID(),
                moveKind: 'move_assignee',
                targetAssigneePositionId: seatA1,
                targetUserId: memberA.userId,
                proposedDue: null,
                reason: 'Giao việc không tồn tại.',
              },
            ],
          },
          usage: { inputTokens: 80, outputTokens: 25 },
        }),
      },
    );
    const refusedAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(hallucinatedReader, new DraftBudget()),
      org.orgId,
      owner.userId,
      assistSource,
      'vi',
    );
    expect(refusedAssist).toEqual({ ai: 'refused', proposals: [] });

    const week2Start = ownerSummaryAfterEntity.window.weeks[1]!.weekStart;
    const validMoveDate = (() => {
      for (let offset = 0; offset < 7; offset += 1) {
        const dt = new Date(`${week2Start}T00:00:00Z`);
        dt.setUTCDate(dt.getUTCDate() + offset);
        const iso = dt.toISOString().slice(0, 10);
        if (!isVietnamHoliday(iso)) return iso;
      }
      return week2Start;
    })();
    const validReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', model: 'mock', apiKey: null },
      {
        projectWorkloadRebalanceAssist: async () => ({
          output: {
            moves: [
              {
                taskId: formulaTask.taskId,
                moveKind: 'both',
                targetAssigneePositionId: seatA1,
                targetUserId: memberA.userId,
                proposedDue: validMoveDate,
                reason: 'Chuyển việc sang tuần sau cho Nguyễn Minh để cân bằng tải.',
              },
            ],
          },
          usage: { inputTokens: 110, outputTokens: 35 },
        }),
      },
    );
    const validAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(validReader, new DraftBudget()),
      org.orgId,
      owner.userId,
      assistSource,
      'vi',
    );
    expect(validAssist.ai).toBe('used');
    expect(validAssist.proposals).toHaveLength(1);
    const prop = validAssist.proposals[0]!;
    expect(prop.tainted).toBe(true);
    expect(prop.targetAssigneePositionId).toBe(seatA1);
    expect(prop.proposedDue).toBe(validMoveDate);

    // Explicit human Apply executes projects.workload.rebalance with expectedRevision.
    const applied = await exec<ProjectWorkloadRebalanceResult>(owner.userId, org.orgId, 'projects.workload.rebalance', {
      projectId: prop.projectId,
      taskId: prop.taskId,
      assigneePositionId: prop.targetAssigneePositionId,
      due: `${prop.proposedDue}T09:00:00+07:00`,
      expectedRevision: prop.revision,
    });
    expect(applied.assigneePositionId).toBe(seatA1);

    // Org export + org_purge cleanup includes projects.member_capacity and deletes all rows cleanly.
    expect(EXPORT_TABLE_NAMES).toContain('projects.member_capacity');
    const generatedAt = new Date(Date.now() - 35 * DAY);
    const exp = await runOrgExport({ runtime: workerRt, store, sealer, retentionDays: 40 }, org.orgId, { now: () => generatedAt });
    const capPart = exp.parts.find((p) => p.table === 'projects.member_capacity');
    expect(capPart).toBeDefined();
    const lines = new TextDecoder()
      .decode(sealer.open(await store.get(capPart!.key), exportAad(org.orgId, capPart!), 'aes-256-gcm'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.some((r) => r.user_id === memberA.userId && r.weekly_minutes === 3000)).toBe(true);

    // Clear live AI lease so org_purge is not blocked by active run/task pins.
    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.task SET checkout_run_id = NULL, lock_expires_at = NULL WHERE org_id = $1 AND id = $2`, [org.orgId, tAgent]);
      await c.query(`UPDATE ludy_kernel.ai_run SET status = 'succeeded', finished_at = now() WHERE org_id = $1 AND id = $2`, [org.orgId, liveRunId]);
    });

    await rt.execute('kernel.org.offboard', { confirmSlug: org.slug }, { actor: asMfa(owner.userId), orgId: org.orgId });
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.audit_event
            SET occurred_at = CASE WHEN command = 'kernel.org.offboard' THEN $1::timestamptz ELSE $2::timestamptz END
          WHERE org_id = $3 AND command IN ('kernel.org.offboard', 'kernel.org.export.record')`,
        [new Date(Date.now() - 33 * DAY), new Date(Date.now() - 32 * DAY), org.orgId],
      );
      await c.query('COMMIT');
    });

    const purged = await purgeOrg(workerRt, 30, { ref: org.orgId, reason: 'projects-workload-test' });
    expect(purged).toMatchObject({ kind: 'purged', orgId: org.orgId });

    await withAdmin(async (c) => {
      for (const tbl of ['ludy_projects.member_capacity', 'ludy_projects.project_task', 'ludy_projects.project']) {
        const { rows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${tbl} WHERE org_id = $1`, [org.orgId]);
        expect(rows[0]?.n, tbl).toBe('0');
      }
      // Verify otherOrg remained untouched.
      const { rows: otherRows } = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.tenant WHERE org_id = $1 AND status = 'active'`, [otherOrg.orgId]);
      expect(otherRows[0]?.n).toBe('1');
    });
  });

  it('computes 6w Decimal heatmap metrics, projectBreakdown zero-oracle, HR-OFF holiday conflicts, and atomic rebalance_batch on PG17 (#9777)', async () => {
    const owner = await newPerson('w29c-owner');
    const memberA = await newPerson('w29c-member-a');
    const memberB = await newPerson('w29c-member-b');
    const viewer = await newPerson('w29c-viewer');

    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Heatmap 29C');
    for (const [person, role] of [
      [memberA, 'member'],
      [memberB, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const inv = await rt.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email: person.email, role },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(person.userId) });
    }

    const seatA = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Kỹ sư hệ thống', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute(
      'kernel.position.assign',
      { id: seatA, holder: { type: 'user', userId: memberA.userId } },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const seatB = (
      await rt.execute<{ positionId: string }>(
        'kernel.position.create',
        { title: 'Chuyên viên sản phẩm', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      )
    ).positionId;
    await rt.execute(
      'kernel.position.assign',
      { id: seatB, holder: { type: 'user', userId: memberB.userId } },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const aiSeat = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const { projectId: projAlpha } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Alpha Ops',
    });
    const { projectId: projBeta } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Beta Delivery',
    });
    const { projectId: projPrivate } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Mật Nội Bộ Riêng',
      visibility: 'private',
    });
    const { projectId: projArchived } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Đã Lưu Trữ',
    });

    // Anchor on 2026-04-27 (VN holidays: Thu 2026-04-30 and Fri 2026-05-01 -> effective capacity 3/5 * 2400 = 1440 min).
    // 03:00:00.000Z = 10:00:00+07:00 in Asia/Ho_Chi_Minh (projects.task.create expects UTC ISO datetime).
    const holidayDueIso = '2026-04-30T03:00:00.000Z';
    const week1WorkIso = '2026-04-28T03:00:00.000Z';
    const week2WorkIso = '2026-05-05T03:00:00.000Z';
    const week6WorkIso = '2026-06-03T03:00:00.000Z';

    const tAlpha1 = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projAlpha,
        title: 'Triển khai cụm lõi',
        assigneePositionId: seatA,
        due: holidayDueIso,
        estimatedMinutes: 600,
      })
    ).taskId;
    const tBeta1 = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projBeta,
        title: 'Kiểm thử phát hành',
        assigneePositionId: seatA,
        due: week1WorkIso,
        estimatedMinutes: 600,
      })
    ).taskId;
    await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId: projBeta,
      title: 'Rà soát tài liệu API',
      assigneePositionId: seatA,
      due: week1WorkIso,
      estimatedMinutes: 60,
    });
    const tPrivate = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projPrivate,
        title: 'Hồ sơ bí mật ban giám đốc',
        assigneePositionId: seatA,
        due: week1WorkIso,
        estimatedMinutes: 480,
      })
    ).taskId;
    const tWeek6 = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projAlpha,
        title: 'Đánh giá cuối chu kỳ 6 tuần',
        assigneePositionId: seatB,
        due: week6WorkIso,
        estimatedMinutes: 1920,
      })
    ).taskId;
    const tArchived = (
      await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
        projectId: projArchived,
        title: 'Việc thuộc dự án sắp lưu trữ',
        assigneePositionId: seatA,
        due: week2WorkIso,
        estimatedMinutes: 120,
      })
    ).taskId;
    await exec(owner.userId, org.orgId, 'projects.project.archive', { projectId: projArchived });

    // 1) 6w horizon + HR-OFF graceful degradation + Decimal utilizationPct, heatBand, projectBreakdown, conflict totals.
    const owner6w = await query<ProjectWorkloadSummary>(owner.userId, org.orgId, 'projects.workload.summary', {
      horizon: '6w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(owner6w.horizon).toBe('6w');
    expect(owner6w.window.weeks).toHaveLength(6);
    expect(owner6w.window.startDate).toBe('2026-04-27');
    expect(owner6w.window.endDate).toBe('2026-06-07');
    expect(owner6w.hrSyncStatus).toBe('hr_unavailable');
    expect(owner6w.totals.leaveConflictTasks).toBe(0);
    expect(owner6w.totals.holidayConflictTasks).toBe(1);

    const ownerRowA = owner6w.members.find((m) => m.userId === memberA.userId)!;
    // Member A in W1 for owner: Beta (660m, 2 tasks) + Alpha (600m, 1 task) + Private (480m, 1 task) = 1740m / 1440m = 120.83% -> 121%.
    expect(ownerRowA.weeks[0]!.effectiveWeeklyMinutes).toBe(1440);
    expect(ownerRowA.weeks[0]!.estimatedMinutes).toBe(1740);
    expect(ownerRowA.weeks[0]!.utilizationPct).toBe(121);
    expect(ownerRowA.weeks[0]!.heatBand).toBe('overloaded');
    expect(ownerRowA.weeks[0]!.hasHolidayConflict).toBe(true);
    expect(ownerRowA.weeks[0]!.hasLeaveConflict).toBe(false);
    expect(ownerRowA.weeks[0]!.projectBreakdown).toEqual([
      { projectId: projBeta, projectName: 'Beta Delivery', openTasks: 2, estimatedMinutes: 660 },
      { projectId: projAlpha, projectName: 'Alpha Ops', openTasks: 1, estimatedMinutes: 600 },
      { projectId: projPrivate, projectName: 'Mật Nội Bộ Riêng', openTasks: 1, estimatedMinutes: 480 },
    ]);

    const ownerRowB = owner6w.members.find((m) => m.userId === memberB.userId)!;
    // Member B in W1 is idle (0/1440), in W6 has 1920/2400 = 80% -> near_limit.
    expect(ownerRowB.weeks[0]!.utilizationPct).toBe(0);
    expect(ownerRowB.weeks[0]!.heatBand).toBe('idle');
    expect(ownerRowB.weeks[5]!.tasks.map((t) => t.id)).toEqual([tWeek6]);
    expect(ownerRowB.weeks[5]!.utilizationPct).toBe(80);
    expect(ownerRowB.weeks[5]!.heatBand).toBe('near_limit');

    // 2) Private-project zero-oracle on projectBreakdown & summary (#2604): memberB is NOT on projPrivate.
    const memberB6w = await query<ProjectWorkloadSummary>(memberB.userId, org.orgId, 'projects.workload.summary', {
      horizon: '6w',
      weekStart: '2026-04-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(memberB6w.projects.some((p) => p.id === projPrivate)).toBe(false);
    const memberBSeesA = memberB6w.members.find((m) => m.userId === memberA.userId)!;
    // Without projPrivate (480m): 1260 / 1440 = 87.5% -> 88% (Decimal ROUND_HALF_UP), near_limit.
    expect(memberBSeesA.weeks[0]!.estimatedMinutes).toBe(1260);
    expect(memberBSeesA.weeks[0]!.utilizationPct).toBe(88);
    expect(memberBSeesA.weeks[0]!.heatBand).toBe('near_limit');
    expect(memberBSeesA.weeks[0]!.projectBreakdown).toEqual([
      { projectId: projBeta, projectName: 'Beta Delivery', openTasks: 2, estimatedMinutes: 660 },
      { projectId: projAlpha, projectName: 'Alpha Ops', openTasks: 1, estimatedMinutes: 600 },
    ]);
    expect(memberBSeesA.weeks[0]!.projectBreakdown.some((b) => b.projectId === projPrivate)).toBe(false);

    // 3) RBAC on projects.workload.rebalance_batch: viewer 403, agent 403.
    await expect(
      exec(viewer.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [{ projectId: projAlpha, taskId: tAlpha1, estimatedMinutes: 300 }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const agentActor: AgentActor = { type: 'agent', agentId: aiSeat.agentId, runId: randomUUID() };
    await expect(
      rt.execute(
        'projects.workload.rebalance_batch',
        { moves: [{ projectId: projAlpha, taskId: tAlpha1, estimatedMinutes: 300 }] },
        { actor: agentActor, orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const countRebalancedOutbox = async (): Promise<number> =>
      withAdmin(async (c) => {
        const { rows } = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'projects.workload.rebalanced'`,
          [org.orgId],
        );
        return rows[0]?.n ?? 0;
      });

    const readTaskState = async (taskId: string) =>
      withAdmin(async (c) => {
        const { rows } = await c.query<{
          assignee_position_id: string | null;
          due: Date | null;
          revision: number;
          estimated_minutes: number | null;
        }>(
          `SELECT t.assignee_position_id, t.due, t.revision, pt.estimated_minutes
             FROM ludy_kernel.task t
             JOIN ludy_projects.project_task pt ON pt.org_id = t.org_id AND pt.task_id = t.id
            WHERE t.org_id = $1 AND t.id = $2`,
          [org.orgId, taskId],
        );
        return rows[0]!;
      });

    const beforeAlpha1 = await readTaskState(tAlpha1);
    const beforeBeta1 = await readTaskState(tBeta1);
    const outboxBefore = await countRebalancedOutbox();

    // Ensure firstTask.taskId < secondTask.taskId so firstTask always executes BEFORE secondTask in sorted lock order,
    // proving that a failure on secondTask rolls back already-applied mutations and outbox events from firstTask.
    const [firstMoveTarget, secondMoveTarget] =
      tAlpha1.localeCompare(tBeta1) < 0
        ? [
            { projectId: projAlpha, taskId: tAlpha1, before: beforeAlpha1 },
            { projectId: projBeta, taskId: tBeta1, before: beforeBeta1 },
          ]
        : [
            { projectId: projBeta, taskId: tBeta1, before: beforeBeta1 },
            { projectId: projAlpha, taskId: tAlpha1, before: beforeAlpha1 },
          ];

    // 4) Private-project zero-oracle + atomic rollback on rebalance_batch.
    await expect(
      exec(memberB.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          { projectId: firstMoveTarget.projectId, taskId: firstMoveTarget.taskId, assigneePositionId: seatB, estimatedMinutes: 300 },
          { projectId: projPrivate, taskId: tPrivate, estimatedMinutes: 120 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(memberB.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          { projectId: firstMoveTarget.projectId, taskId: firstMoveTarget.taskId, assigneePositionId: seatB, estimatedMinutes: 300 },
          { projectId: randomUUID(), taskId: tPrivate, estimatedMinutes: 120 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    expect(await readTaskState(firstMoveTarget.taskId)).toEqual(firstMoveTarget.before);
    expect(await countRebalancedOutbox()).toBe(outboxBefore);

    // 5) Atomic rollback on stale expectedRevision on second move after first move executes.
    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          {
            projectId: firstMoveTarget.projectId,
            taskId: firstMoveTarget.taskId,
            assigneePositionId: seatB,
            due: week2WorkIso,
            estimatedMinutes: 300,
            expectedRevision: firstMoveTarget.before.revision,
            expectedEstimatedMinutes: firstMoveTarget.before.estimated_minutes,
          },
          {
            projectId: secondMoveTarget.projectId,
            taskId: secondMoveTarget.taskId,
            assigneePositionId: seatB,
            expectedRevision: secondMoveTarget.before.revision + 99,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION', status: 409 });
    expect(await readTaskState(firstMoveTarget.taskId)).toEqual(firstMoveTarget.before);
    expect(await readTaskState(secondMoveTarget.taskId)).toEqual(secondMoveTarget.before);
    expect(await countRebalancedOutbox()).toBe(outboxBefore);

    // 6) Atomic rollback on stale expectedEstimatedMinutes on second move after first move executes.
    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          { projectId: firstMoveTarget.projectId, taskId: firstMoveTarget.taskId, estimatedMinutes: 300 },
          { projectId: secondMoveTarget.projectId, taskId: secondMoveTarget.taskId, estimatedMinutes: 420, expectedEstimatedMinutes: 999 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION', status: 409 });
    expect(await readTaskState(firstMoveTarget.taskId)).toEqual(firstMoveTarget.before);
    expect(await countRebalancedOutbox()).toBe(outboxBefore);

    // 7) Atomic rollback on archived project on move #2.
    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          { projectId: firstMoveTarget.projectId, taskId: firstMoveTarget.taskId, estimatedMinutes: 300 },
          { projectId: projArchived, taskId: tArchived, estimatedMinutes: 180 },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED' });
    expect(await readTaskState(firstMoveTarget.taskId)).toEqual(firstMoveTarget.before);
    expect(await countRebalancedOutbox()).toBe(outboxBefore);

    // 8) Atomic rollback on TASK_CHECKED_OUT (active AI lease) on second move after first move executes.
    const liveRunId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at)
         VALUES ($1, $2, $3, 'finance', 'running', now(), now() + interval '1 hour')`,
        [org.orgId, liveRunId, aiSeat.agentId],
      );
      await c.query(
        `UPDATE ludy_kernel.task
            SET checkout_run_id = $3, lock_expires_at = now() + interval '30 minutes'
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, secondMoveTarget.taskId, liveRunId],
      );
    });
    await expect(
      exec(owner.userId, org.orgId, 'projects.workload.rebalance_batch', {
        moves: [
          { projectId: firstMoveTarget.projectId, taskId: firstMoveTarget.taskId, assigneePositionId: seatB, estimatedMinutes: 300 },
          { projectId: secondMoveTarget.projectId, taskId: secondMoveTarget.taskId, assigneePositionId: seatB },
        ],
      }),
    ).rejects.toMatchObject({ code: 'TASK_CHECKED_OUT' });
    expect(await readTaskState(firstMoveTarget.taskId)).toEqual(firstMoveTarget.before);
    expect(await countRebalancedOutbox()).toBe(outboxBefore);

    // Clear the live lease on secondMoveTarget before the happy-path batch test.
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task SET checkout_run_id = NULL, lock_expires_at = NULL WHERE org_id = $1 AND id = $2`,
        [org.orgId, secondMoveTarget.taskId],
      );
      await c.query(`UPDATE ludy_kernel.ai_run SET status = 'succeeded', finished_at = now() WHERE org_id = $1 AND id = $2`, [org.orgId, liveRunId]);
    });

    // 9) Happy-path atomic cross-project rebalance_batch: deliberately submit [second, first] to prove caller order preservation.
    const orderedPair = [
      {
        projectId: secondMoveTarget.projectId,
        taskId: secondMoveTarget.taskId,
        assigneePositionId: seatB,
        due: week2WorkIso,
        estimatedMinutes: 420,
        expectedRevision: secondMoveTarget.before.revision,
        expectedEstimatedMinutes: secondMoveTarget.before.estimated_minutes,
      },
      {
        projectId: firstMoveTarget.projectId,
        taskId: firstMoveTarget.taskId,
        assigneePositionId: seatB,
        due: week2WorkIso,
        estimatedMinutes: 360,
        expectedRevision: firstMoveTarget.before.revision,
        expectedEstimatedMinutes: firstMoveTarget.before.estimated_minutes,
      },
    ];

    const batchResult = await exec<ProjectWorkloadRebalanceBatchResult>(
      owner.userId,
      org.orgId,
      'projects.workload.rebalance_batch',
      { moves: orderedPair },
    );
    expect(batchResult.appliedCount).toBe(2);
    expect(batchResult.results.map((r) => r.taskId)).toEqual(orderedPair.map((m) => m.taskId));
    expect(batchResult.results[0]).toMatchObject({
      projectId: secondMoveTarget.projectId,
      taskId: secondMoveTarget.taskId,
      assigneePositionId: seatB,
      estimatedMinutes: 420,
    });
    expect(batchResult.results[1]).toMatchObject({
      projectId: firstMoveTarget.projectId,
      taskId: firstMoveTarget.taskId,
      assigneePositionId: seatB,
      estimatedMinutes: 360,
    });
    expect(await countRebalancedOutbox()).toBe(outboxBefore + 2);

    const afterSecond = await readTaskState(secondMoveTarget.taskId);
    const afterFirst = await readTaskState(firstMoveTarget.taskId);
    expect(afterSecond.assignee_position_id).toBe(seatB);
    expect(afterSecond.estimated_minutes).toBe(420);
    expect(afterFirst.assignee_position_id).toBe(seatB);
    expect(afterFirst.estimated_minutes).toBe(360);

    const auditRows = await withAdmin(async (c) => {
      const { rows } = await c.query<{ detail: { appliedCount?: number; taskIds?: string[] } }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.workload.rebalance_batch' AND outcome = 'ok'`,
        [org.orgId],
      );
      return rows;
    });
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.detail.appliedCount).toBe(2);
    expect(auditRows[0]?.detail.taskIds).toEqual(orderedPair.map((m) => m.taskId));
  });
});
