// SPDX-License-Identifier: AGPL-3.0-only
// Issue #8640 (Wave 18C Slice 1 review follow-ups): Real PostgreSQL 17 integration tests covering:
// 1) eSign acceptance completion recovery on Projects re-enablement:
//    - sign.acceptance.completed_recent (system-only, bounded lookback/limit, tenant & private-project RLS)
//    - recoverProjectsEsignAcceptances + runProjectsAutomationDispatchJob end-to-end when Projects is toggled off/on
//    - strict per-(org_id, project_id, envelope_id) idempotency even across distinct eventIds
// 2) Canonical Comms-before-task advisory lock ordering in executeProjectAutomationDispatch:
//    - deterministic PG17 lock-order proof for chained rules (task.overdue -> task.status_changed -> post_comms_message)
//    - concurrent event dispatch + overdue sweep + projects.comms.message.convert_to_task with zero deadlocks/lost runs
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationRecordEsignCompletedResult,
  type ProjectCommsThreadGetResult,
  type ProjectCommsThreadListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import {
  recoverProjectsEsignAcceptances,
  runProjectsAutomationDispatchJob,
  type ProjectsAutomationEsignAcceptanceJob,
} from '../src/projects-automations-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-auth';
const DAY_MS = 24 * 3_600_000;
const SYSTEM = { type: 'system' as const, component: 'projects.automations' };
const suite = ADMIN ? describe : describe.skip;

suite('projects #8640 follow-ups: eSign acceptance recovery & Comms-before-task lock order', () => {
  const dbName = `ludy_test_proj_8640_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@projects-8640.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { subject, email, userId };
  }

  const exec = <T>(userId: string, orgId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(userId: string, orgId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  async function insertCompletedAcceptanceEnvelope(params: {
    orgId: string;
    projectId: string | null;
    userId: string;
    sourceKind?: string;
    status?: string;
    certificateCode?: string | null;
    completedAt?: Date | null;
  }): Promise<string> {
    const fileId = randomUUID();
    const envelopeId = randomUUID();
    const sha256 = 'a'.repeat(64);
    const sourceKind = params.sourceKind ?? 'project_acceptance';
    const status = params.status ?? 'completed';
    const completedAt = params.completedAt === undefined ? new Date() : params.completedAt;

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, 'gen-1', 'acceptance.pdf', 'application/pdf', 128, 'sign_document', $5::uuid)`,
        [params.orgId, fileId, sha256, `org/${params.orgId}/sign/${fileId}.pdf`, params.userId],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, page_count,
           inspect_status, certificate_code, completed_at, created_by
         ) VALUES (
           $1::uuid, $2::uuid, 'Biên bản nghiệm thu', $3, $4, $5::uuid, $6::uuid,
           $7, 'gen-1', $8, 1,
           'passed', $9, $10::timestamptz, $11::uuid
         )`,
        [
          params.orgId,
          envelopeId,
          status,
          sourceKind,
          params.projectId,
          fileId,
          `org/${params.orgId}/sign/${fileId}.pdf`,
          sha256,
          params.certificateCode ?? null,
          completedAt ? completedAt.toISOString() : null,
          params.userId,
        ],
      );
    });
    return envelopeId;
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
    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: wUrl.toString(), max: 6 });
    db = createDb(pool);

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required' as const,
    };
    const sharedCommands = [...kernelCommands, ...projectsCommands, ...signCommands];
    const sharedQueries = [...kernelQueries({ inboundDomain: null }), ...projectsQueries, ...signQueries];
    rt = new Runtime(db, rtOpts).register({ commands: sharedCommands, queries: sharedQueries });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: sharedCommands,
      queries: sharedQueries,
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

  it('recovers missed eSign acceptance completions on Projects re-enablement idempotently per (org, project, envelope) with tenant & access guards', async () => {
    const ownerA = await newPerson('rec-owner-a');
    const ownerB = await newPerson('rec-owner-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Recovery Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Recovery Org B');

    const { projectId } = await exec<{ projectId: string }>(ownerA.userId, orgA.orgId, 'projects.project.create', {
      name: 'Dự án Nghiệm thu Tự Phục hồi',
    });

    // Human caller is refused with 403 on sign.acceptance.completed_recent.
    await expect(
      query(ownerA.userId, orgA.orgId, 'sign.acceptance.completed_recent', {}),
    ).rejects.toMatchObject({ status: 403 });

    // 1. Envelope completed BEFORE Projects is disabled -> recorded via live outbox eventId.
    const alreadyRecordedEnvId = await insertCompletedAcceptanceEnvelope({
      orgId: orgA.orgId,
      projectId,
      userId: ownerA.userId,
      certificateCode: 'SIGN-2027-LIVE-01',
    });
    const liveEventId = randomUUID();
    const liveRes = await runProjectsAutomationDispatchJob(
      { runtime: workerRt },
      {
        kind: 'esign_acceptance_completed',
        orgId: orgA.orgId,
        eventId: liveEventId,
        projectId,
        envelopeId: alreadyRecordedEnvId,
        certificateCode: 'SIGN-2027-LIVE-01',
      },
    );
    expect(liveRes).toEqual({ applied: 1, deferredLocked: 0 });

    // 2. Disable Projects for Org A.
    await exec(ownerA.userId, orgA.orgId, 'kernel.org.set_app', { module: 'projects', enabled: false });

    // Envelope completes in eSign while Projects is disabled -> live dispatch skips cleanly.
    const missedEnvId = await insertCompletedAcceptanceEnvelope({
      orgId: orgA.orgId,
      projectId,
      userId: ownerA.userId,
      certificateCode: 'SIGN-2027-MISSED-02',
    });
    const skippedWhileOff = await runProjectsAutomationDispatchJob(
      { runtime: workerRt },
      {
        kind: 'esign_acceptance_completed',
        orgId: orgA.orgId,
        eventId: randomUUID(),
        projectId,
        envelopeId: missedEnvId,
        certificateCode: 'SIGN-2027-MISSED-02',
      },
    );
    expect(skippedWhileOff).toEqual({ applied: 0, deferredLocked: 0 });

    // Non-qualifying envelopes must be ignored by recovery:
    // - older than 30 days
    await insertCompletedAcceptanceEnvelope({
      orgId: orgA.orgId,
      projectId,
      userId: ownerA.userId,
      certificateCode: 'SIGN-2027-OLD-99',
      completedAt: new Date(Date.now() - 45 * DAY_MS),
    });
    // - still draft (not completed)
    await insertCompletedAcceptanceEnvelope({
      orgId: orgA.orgId,
      projectId,
      userId: ownerA.userId,
      status: 'draft',
      completedAt: null,
    });
    // - standalone (not project_acceptance)
    await insertCompletedAcceptanceEnvelope({
      orgId: orgA.orgId,
      projectId: null,
      userId: ownerA.userId,
      sourceKind: 'standalone',
      certificateCode: 'SIGN-2027-STANDALONE',
    });

    // 3. Re-enable Projects for Org A and run the kernel.org.apps_changed recovery sweep.
    await exec(ownerA.userId, orgA.orgId, 'kernel.org.set_app', { module: 'projects', enabled: true });

    const queuedJobs: ProjectsAutomationEsignAcceptanceJob[] = [];
    const recoveryRes = await recoverProjectsEsignAcceptances({
      runtime: workerRt,
      orgId: orgA.orgId,
      queueName: 'projects-automation-dispatch',
      jobKey: (o, q, id) => `${o}:${q}:${id}`,
      enqueue: async (job) => {
        queuedJobs.push(job);
      },
    });
    expect(recoveryRes).toEqual({ checked: 2, enqueued: 2 });
    expect(queuedJobs.map((j) => j.envelopeId).sort()).toEqual([alreadyRecordedEnvId, missedEnvId].sort());

    // Execute every recovered job: the already-recorded envelope deduplicates (different eventId!),
    // while the missed envelope is recorded cleanly.
    const outcomes: Array<{ envelopeId: string; applied: number }> = [];
    for (const job of queuedJobs) {
      const r = await runProjectsAutomationDispatchJob({ runtime: workerRt }, job);
      outcomes.push({ envelopeId: job.envelopeId, applied: r.applied });
    }
    expect(outcomes.find((o) => o.envelopeId === alreadyRecordedEnvId)?.applied).toBe(0);
    expect(outcomes.find((o) => o.envelopeId === missedEnvId)?.applied).toBe(1);

    // Direct replay with a brand-new eventId for the same (org, project, envelope) is still deduplicated.
    const dupReplay = await workerRt.execute<ProjectAutomationRecordEsignCompletedResult>(
      'projects.automation.record_esign_completed',
      {
        projectId,
        envelopeId: missedEnvId,
        eventId: randomUUID(),
        certificateCode: 'SIGN-2027-MISSED-02',
      },
      { actor: SYSTEM, orgId: orgA.orgId },
    );
    expect(dupReplay.recorded).toBe(false);
    expect(dupReplay.deduplicated).toBe(true);
    expect(dupReplay.notified).toBe(0);

    // Verify Project Comms has exactly 2 messages (live + recovered missed) and zero duplicates.
    const threads = await query<ProjectCommsThreadListResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.list', {
      projectId,
    });
    expect(threads.threads).toHaveLength(1);
    expect(threads.threads[0]?.title).toBe(PROJECT_AUTOMATION_COMMS_THREAD_TITLE);
    expect(threads.threads[0]?.messageCount).toBe(2);

    const detail = await query<ProjectCommsThreadGetResult>(ownerA.userId, orgA.orgId, 'projects.comms.thread.get', {
      projectId,
      threadId: threads.threads[0]!.id,
    });
    expect(detail.messages.map((m) => m.body)).toEqual([
      'Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign (Mã chứng thư: SIGN-2027-LIVE-01).',
      'Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign (Mã chứng thư: SIGN-2027-MISSED-02).',
    ]);

    // Cross-tenant isolation: Org B's recovery sees zero envelopes from Org A.
    const orgBQueued: ProjectsAutomationEsignAcceptanceJob[] = [];
    const orgBRecovery = await recoverProjectsEsignAcceptances({
      runtime: workerRt,
      orgId: orgB.orgId,
      queueName: 'projects-automation-dispatch',
      jobKey: (o, q, id) => `${o}:${q}:${id}`,
      enqueue: async (job) => {
        orgBQueued.push(job);
      },
    });
    expect(orgBRecovery).toEqual({ checked: 0, enqueued: 0 });
    expect(orgBQueued).toHaveLength(0);
  });

  it('acquires the project Comms advisory lock before task locks (including chained rules) and avoids deadlocks under concurrency', async () => {
    const owner = await newPerson('lock-owner');
    const org = await createOrg(rt, asUser(owner.userId), 'Lock Order Org');

    const { projectId } = await exec<{ projectId: string }>(owner.userId, org.orgId, 'projects.project.create', {
      name: 'Dự án Kiểm thử Thứ tự Khóa',
    });

    const overdueDate = new Date(Date.now() - 2 * DAY_MS).toISOString();
    const { taskId } = await exec<{ taskId: string }>(owner.userId, org.orgId, 'projects.task.create', {
      projectId,
      title: 'Tác vụ kiểm thử khóa Comms trước Task',
      assigneePositionId: null,
      due: overdueDate,
    });

    // Rule 1 (overdue sweep): mutates task status to in_progress (no direct Comms action).
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Quá hạn -> Đang làm',
      triggerEvent: 'task.overdue',
      conditions: [],
      actions: [{ type: 'set_status', status: 'in_progress' }],
    });
    // Rule 2 (chained status_changed): posts to Project Comms.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Đổi trạng thái -> Báo Comms',
      triggerEvent: 'task.status_changed',
      conditions: [],
      actions: [{ type: 'post_comms_message', messageTemplate: 'Chained Comms: {{task.title}} -> {{task.status}}' }],
    });

    // Deterministic PG17 lock-order proof:
    // Hold the project Comms channel advisory lock on a dedicated connection, then start the overdue
    // dispatch. Because the dispatch acquires the Comms advisory lock BEFORE locking ludy_kernel.task,
    // it must block on the advisory lock while ludy_kernel.task remains unlocked (FOR UPDATE NOWAIT succeeds).
    const lockKey = `ludy_projects.project_comms_channel:${org.orgId}:${projectId}`;
    const blocker = new pg.Client({ connectionString: adminUrl });
    await blocker.connect();
    let dispatchPromise: Promise<ProjectAutomationDispatchResult> | null = null;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [lockKey]);

      dispatchPromise = workerRt.execute<ProjectAutomationDispatchResult>(
        'projects.automation.dispatch',
        {
          projectId,
          taskId,
          triggerEventId: randomUUID(),
          triggerEvent: 'task.overdue',
          overdueDays: 2,
        },
        { actor: SYSTEM, orgId: org.orgId },
      );

      // Wait until the dispatch transaction is actively waiting on the advisory lock.
      const deadline = Date.now() + 5000;
      let waitingOnAdvisory = false;
      while (Date.now() < deadline) {
        const { rows } = await withAdmin((c) =>
          c.query<{ n: string }>(
            `SELECT count(*)::text AS n
               FROM pg_locks
              WHERE locktype = 'advisory'
                AND granted = false`,
          ),
        );
        if (Number(rows[0]?.n ?? 0) > 0) {
          waitingOnAdvisory = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(waitingOnAdvisory).toBe(true);

      // While dispatch is blocked on the Comms advisory lock, the task row MUST NOT be locked yet!
      const taskLockCheck = await blocker.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.task WHERE org_id = $1::uuid AND id = $2::uuid FOR UPDATE NOWAIT`,
        [org.orgId, taskId],
      );
      expect(taskLockCheck.rows).toHaveLength(1);

      await blocker.query('COMMIT');
    } catch (err) {
      await blocker.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await blocker.end();
    }

    const firstResult = await dispatchPromise;
    expect(firstResult.applied).toBe(2);

    // Concurrency test: add a priority_changed rule that BOTH mutates task AND posts to Comms, then
    // run concurrent overdue dispatches, priority dispatches, and comms.message.convert_to_task together.
    await exec(owner.userId, org.orgId, 'projects.automation.rule.create', {
      projectId,
      name: 'Ưu tiên đổi -> Báo Comms và Chờ duyệt',
      triggerEvent: 'task.priority_changed',
      conditions: [],
      actions: [
        { type: 'set_status', status: 'in_review' },
        { type: 'post_comms_message', messageTemplate: 'Priority Comms: {{task.title}}' },
      ],
    });

    const threadsBefore = await query<ProjectCommsThreadListResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.list',
      { projectId },
    );
    const alertThreadId = threadsBefore.threads[0]!.id;
    const detailBefore = await query<ProjectCommsThreadGetResult>(
      owner.userId,
      org.orgId,
      'projects.comms.thread.get',
      { projectId, threadId: alertThreadId },
    );
    const existingMessageId = detailBefore.messages[0]!.id;

    const concurrentResults = await Promise.all([
      workerRt.execute<ProjectAutomationDispatchResult>(
        'projects.automation.dispatch',
        { projectId, taskId, triggerEventId: randomUUID(), triggerEvent: 'task.overdue', overdueDays: 2 },
        { actor: SYSTEM, orgId: org.orgId },
      ),
      workerRt.execute<ProjectAutomationDispatchResult>(
        'projects.automation.dispatch',
        { projectId, taskId, triggerEventId: randomUUID(), triggerEvent: 'task.priority_changed' },
        { actor: SYSTEM, orgId: org.orgId },
      ),
      workerRt.execute<ProjectAutomationDispatchResult>(
        'projects.automation.dispatch',
        { projectId, taskId, triggerEventId: randomUUID(), triggerEvent: 'task.priority_changed' },
        { actor: SYSTEM, orgId: org.orgId },
      ),
      exec(owner.userId, org.orgId, 'projects.comms.message.convert_to_task', {
        projectId,
        threadId: alertThreadId,
        messageId: existingMessageId,
      }),
    ]);

    expect((concurrentResults[0] as ProjectAutomationDispatchResult).applied).toBeGreaterThanOrEqual(1);
    expect((concurrentResults[1] as ProjectAutomationDispatchResult).applied).toBeGreaterThanOrEqual(1);
    expect((concurrentResults[2] as ProjectAutomationDispatchResult).applied).toBeGreaterThanOrEqual(1);

    // Zero failed runs across all concurrent dispatches (no deadlocks swallowed by savepoint).
    const failedRuns = await withAdmin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n
           FROM ludy_projects.project_automation_run
          WHERE org_id = $1::uuid
            AND project_id = $2::uuid
            AND status = 'failed'`,
        [org.orgId, projectId],
      ),
    );
    expect(Number(failedRuns.rows[0]?.n ?? 0)).toBe(0);
  });
});
