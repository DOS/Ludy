// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 2 (Refs #10200): PG17 DB integration tests for the opt-in recurring SOP playbook worker:
//   - Deterministic recurring schedule math (weekly, monthly, quarterly, month_end) & period keys
//   - Due playbook selection via worker-only ludy_projects.sop_playbooks_due in bounded batches
//   - Execution via Runtime.execute() with deterministic idempotent run_key (`sched:<playbookId>:<periodKey>`)
//     and system actor allowlist (`worker:projects-sop-playbook`), advancing next_run_on atomically
//   - Idempotent double-tick & stale next_run_on deduplication (zero duplicate milestones or tasks)
//   - Skipping archived, paused (`autoRun: false`), manual, future-dated, and archived-project playbooks
//   - Per-playbook error isolation with zero PII in warning logs
//   - Cross-org & disabled-app isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SopPlaybookListResult, SopPlaybookMutateResult, SopPlaybookRunsResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  buildScheduledPlaybookRunKey,
  computeNextSopPlaybookRunOn,
  extractScheduledPeriodLabel,
  formatSopPlaybookPeriodKey,
} from '@ludy/l10n-vn';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { sweepProjectsSopPlaybooks } from '../src/projects-playbook-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('Wave 31B Slice 2: deterministic SOP playbook schedule math & period keys (#10200)', () => {
  it('computes weekly, monthly, quarterly, and month_end next run dates and period keys', () => {
    // 2026-05-04 is Monday (dow=1)
    expect(computeNextSopPlaybookRunOn('weekly', { weekday: 1, autoRun: true }, '2026-05-04')).toBe('2026-05-04');
    expect(
      computeNextSopPlaybookRunOn('weekly', { weekday: 1, autoRun: true }, '2026-05-04', { strictAfter: true }),
    ).toBe('2026-05-11');
    expect(computeNextSopPlaybookRunOn('weekly', { weekday: 5, autoRun: true }, '2026-05-04')).toBe('2026-05-08');

    expect(computeNextSopPlaybookRunOn('monthly', { dayOfMonth: 15, autoRun: true }, '2026-05-04')).toBe('2026-05-15');
    expect(
      computeNextSopPlaybookRunOn('monthly', { dayOfMonth: 15, autoRun: true }, '2026-05-15', { strictAfter: true }),
    ).toBe('2026-06-15');
    expect(
      computeNextSopPlaybookRunOn('monthly', { dayOfMonth: 1, autoRun: true }, '2026-12-10', { strictAfter: true }),
    ).toBe('2027-01-01');

    expect(computeNextSopPlaybookRunOn('quarterly', { dayOfMonth: 5, autoRun: true }, '2026-04-01')).toBe('2026-04-05');
    expect(
      computeNextSopPlaybookRunOn('quarterly', { dayOfMonth: 5, autoRun: true }, '2026-04-05', { strictAfter: true }),
    ).toBe('2026-07-05');
    expect(
      computeNextSopPlaybookRunOn('quarterly', { dayOfMonth: 1, autoRun: true }, '2026-10-15', { strictAfter: true }),
    ).toBe('2027-01-01');

    // April 2026: 04-30 is holiday (Reunification Day), so last VN working day is Wed 2026-04-29.
    expect(
      computeNextSopPlaybookRunOn('month_end', { monthEndLeadWorkingDays: 0, autoRun: true }, '2026-04-10'),
    ).toBe('2026-04-29');
    expect(
      computeNextSopPlaybookRunOn('month_end', { monthEndLeadWorkingDays: 2, autoRun: true }, '2026-04-10'),
    ).toBe('2026-04-27');

    // Manual or paused autoRun returns null
    expect(computeNextSopPlaybookRunOn('manual', { autoRun: true }, '2026-05-04')).toBeNull();
    expect(computeNextSopPlaybookRunOn('monthly', { dayOfMonth: 1, autoRun: false }, '2026-05-04')).toBeNull();

    // Period keys & deterministic run_key
    expect(formatSopPlaybookPeriodKey('weekly', '2026-05-04')).toBe('2026-W19');
    expect(formatSopPlaybookPeriodKey('monthly', '2026-05-01')).toBe('2026-05');
    expect(formatSopPlaybookPeriodKey('month_end', '2026-04-29')).toBe('2026-04');
    expect(formatSopPlaybookPeriodKey('quarterly', '2026-07-05')).toBe('2026-Q3');

    const runKey = buildScheduledPlaybookRunKey('11111111-1111-4111-8111-111111111111', 'monthly', '2026-05-01');
    expect(runKey).toBe('sched:11111111-1111-4111-8111-111111111111:2026-05');
    expect(extractScheduledPeriodLabel(runKey)).toBe('2026-05');
  });
});

suite('Wave 31B Slice 2: opt-in recurring SOP playbook worker DB integration (#10200)', () => {
  const dbName = `ludy_test_playbook_wkr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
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

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@playbook-worker.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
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
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('sweeps due playbooks across orgs, deduplicates double-ticks, skips archived/paused/app-off, and isolates errors with zero PII logs', async () => {
    const ownerA = await person('owner-a');
    const ownerB = await person('owner-b');
    const ownerC = await person('owner-c');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Playbook Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Playbook Org B');
    const orgC = await createOrg(rt, asUser(ownerC.userId), 'Playbook Org C');

    const { projectId: projA } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Vận hành Org A',
    });
    const { projectId: projAFailing } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      { name: 'Dự án đầy mốc Org A' },
    );
    const { projectId: projB } = await exec<{ projectId: string }>(orgB.orgId, ownerB.userId, 'projects.project.create', {
      name: 'Vận hành Org B',
    });
    const { projectId: projC } = await exec<{ projectId: string }>(orgC.orgId, ownerC.userId, 'projects.project.create', {
      name: 'Vận hành Org C (tắt app)',
    });

    // Due monthly playbook in Org A
    const dueA = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Chốt sổ hàng tháng A',
      projectId: projA,
      cadence: 'monthly',
      scheduleConfig: { dayOfMonth: 1, autoRun: true, defaultMilestonePrefix: 'Chốt sổ A' },
      nextRunOn: '2026-04-01',
      steps: [
        { title: 'Đối chiếu sổ phụ ngân hàng', relativeWorkingDays: 1, checklistItems: ['Tải sao kê'] },
        { title: 'Khóa sổ và xuất báo cáo', relativeWorkingDays: 3, checklistItems: [] },
      ],
    });

    // Archived playbook in Org A (must be skipped)
    const archivedA = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Playbook đã lưu trữ',
      projectId: projA,
      cadence: 'weekly',
      scheduleConfig: { weekday: 1, autoRun: true },
      nextRunOn: '2026-04-06',
      steps: [{ title: 'Bước lưu trữ', relativeWorkingDays: 1, checklistItems: [] }],
    });
    await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.archive', {
      playbookId: archivedA.playbook.id,
    });

    // Paused playbook in Org A (autoRun: false -> nextRunOn cleared to null, must be skipped)
    const pausedA = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Playbook tạm dừng',
      projectId: projA,
      cadence: 'monthly',
      scheduleConfig: { dayOfMonth: 1, autoRun: false },
      nextRunOn: '2026-04-01',
      steps: [{ title: 'Bước tạm dừng', relativeWorkingDays: 1, checklistItems: [] }],
    });
    expect(pausedA.playbook.nextRunOn).toBeNull();

    // Future playbook in Org A (must be skipped)
    const futureA = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Playbook tương lai',
      projectId: projA,
      cadence: 'monthly',
      scheduleConfig: { dayOfMonth: 1, autoRun: true },
      nextRunOn: '2099-12-01',
      steps: [{ title: 'Bước tương lai', relativeWorkingDays: 1, checklistItems: [] }],
    });

    // Failing playbook in Org A: saturate projAFailing with 50 active milestones so run_now fails with PROJECT_MILESTONES_MAX
    await withAdmin(async (c) => {
      for (let i = 1; i <= 50; i += 1) {
        await c.query(
          `INSERT INTO ludy_projects.project_milestone (org_id, project_id, name, status, sort_key)
           VALUES ($1, $2, $3, 'open', $4)`,
          [orgA.orgId, projAFailing, `Cap Milestone ${i}`, `m${String(i).padStart(4, '0')}`],
        );
      }
    });
    const failingA = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Playbook lỗi pii.secret@example.vn',
      projectId: projAFailing,
      cadence: 'monthly',
      scheduleConfig: { dayOfMonth: 1, autoRun: true },
      nextRunOn: '2026-03-01', // Earlier than dueA/dueB so it is processed FIRST in ORDER BY next_run_on ASC
      steps: [{ title: 'Bước lỗi', relativeWorkingDays: 1, checklistItems: [] }],
    });

    // Due weekly playbook in Org B (must still execute despite failingA erroring first!)
    const dueB = await exec<SopPlaybookMutateResult>(orgB.orgId, ownerB.userId, 'projects.sop_playbook.create', {
      name: 'Kiểm tra tuần Org B',
      projectId: projB,
      cadence: 'weekly',
      scheduleConfig: { weekday: 1, autoRun: true, defaultMilestonePrefix: 'Tuần B' },
      nextRunOn: '2026-04-06',
      steps: [{ title: 'Tổng hợp chỉ số tuần', relativeWorkingDays: 2, checklistItems: [] }],
    });

    // Due playbook in Org C, then turn OFF projects app for Org C (must be skipped)
    const dueC = await exec<SopPlaybookMutateResult>(orgC.orgId, ownerC.userId, 'projects.sop_playbook.create', {
      name: 'Playbook Org C bị tắt app',
      projectId: projC,
      cadence: 'monthly',
      scheduleConfig: { dayOfMonth: 1, autoRun: true },
      nextRunOn: '2026-04-01',
      steps: [{ title: 'Bước Org C', relativeWorkingDays: 1, checklistItems: [] }],
    });
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(ownerC.userId), orgId: orgC.orgId, idempotencyKey: randomUUID() },
    );

    // 1) First worker sweep with bounded batch size (pageSize: 2)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let createdCount = 0;
    try {
      createdCount = await sweepProjectsSopPlaybooks({ runtime: workerRt, workerDb, pageSize: 2 });
    } finally {
      const warnCalls = warnSpy.mock.calls.map((args) => args.map(String).join(' '));
      warnSpy.mockRestore();
      // Failing playbook logged only truncated ID + error code, never PII
      expect(warnCalls.some((msg) => msg.includes(failingA.playbook.id.slice(0, 8)) && msg.includes('PROJECT_MILESTONES_MAX'))).toBe(true);
      expect(warnCalls.join('\n')).not.toContain('pii.secret@example.vn');
      expect(warnCalls.join('\n')).not.toContain(failingA.playbook.name);
    }

    expect(createdCount).toBe(2);

    // Verify Org A's due playbook ran once, created 1 milestone (with clean period label) & 2 tasks, and advanced next_run_on
    const runsA = await query<SopPlaybookRunsResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.runs', {
      playbookId: dueA.playbook.id,
    });
    expect(runsA.runs).toHaveLength(1);
    expect(runsA.runs[0]!.runKey).toBe(buildScheduledPlaybookRunKey(dueA.playbook.id, 'monthly', '2026-04-01'));
    expect(runsA.runs[0]!.taskCount).toBe(2);

    const listA = await query<SopPlaybookListResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.list', {
      projectId: projA,
      includeArchived: true,
    });
    const refreshedDueA = listA.playbooks.find((p) => p.id === dueA.playbook.id)!;
    expect(refreshedDueA.nextRunOn).not.toBeNull();
    expect(refreshedDueA.nextRunOn! > '2026-04-01').toBe(true);
    expect(refreshedDueA.lastRunAt).not.toBeNull();

    // Verify human-readable milestone name uses period label (2026-04), not raw UUID run_key
    const msNameA = await withAdmin(async (c) => {
      const r = await c.query<{ name: string }>(
        `SELECT name FROM ludy_projects.project_milestone WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, runsA.runs[0]!.milestoneId],
      );
      return r.rows[0]?.name;
    });
    expect(msNameA).toBe('Chốt sổ A (2026-04)');

    // Verify Org B's due playbook ran strictly within Org B (cross-org isolation)
    const runsB = await query<SopPlaybookRunsResult>(orgB.orgId, ownerB.userId, 'projects.sop_playbook.runs', {
      playbookId: dueB.playbook.id,
    });
    expect(runsB.runs).toHaveLength(1);
    expect(runsB.runs[0]!.runKey).toBe(buildScheduledPlaybookRunKey(dueB.playbook.id, 'weekly', '2026-04-06'));
    expect(runsB.runs[0]!.taskCount).toBe(1);

    // Org B cannot see Org A's playbooks or runs
    const listB = await query<SopPlaybookListResult>(orgB.orgId, ownerB.userId, 'projects.sop_playbook.list', {
      includeArchived: true,
    });
    expect(listB.playbooks.map((p) => p.id)).toEqual([dueB.playbook.id]);

    // Archived, paused, future, and disabled-app Org C playbooks all have 0 runs
    const skippedRunCounts = await withAdmin(async (c) => {
      const r = await c.query<{ playbook_id: string; cnt: string }>(
        `SELECT playbook_id, count(*)::text AS cnt
           FROM ludy_projects.sop_playbook_run
          WHERE playbook_id = ANY($1::uuid[])
          GROUP BY playbook_id`,
        [[archivedA.playbook.id, pausedA.playbook.id, futureA.playbook.id, failingA.playbook.id, dueC.playbook.id]],
      );
      return r.rows;
    });
    expect(skippedRunCounts).toEqual([]);

    // 2) Immediate second tick creates 0 runs (next_run_on already advanced!)
    const warnSpy2 = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let secondCreated = -1;
    try {
      secondCreated = await sweepProjectsSopPlaybooks({ runtime: workerRt, workerDb });
    } finally {
      warnSpy2.mockRestore();
    }
    expect(secondCreated).toBe(0);

    // 3) Double-tick / stale next_run_on retry test: rewind dueA.next_run_on back to 2026-04-01;
    //    worker must deduplicate by run_key, create 0 duplicate tasks/milestones, and advance next_run_on again!
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.sop_playbook SET next_run_on = '2026-04-01' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, dueA.playbook.id],
      );
    });
    const warnSpy3 = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let dedupCreated = -1;
    try {
      dedupCreated = await sweepProjectsSopPlaybooks({ runtime: workerRt, workerDb });
    } finally {
      warnSpy3.mockRestore();
    }
    expect(dedupCreated).toBe(0);

    const afterDedupRunsA = await query<SopPlaybookRunsResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.runs', {
      playbookId: dueA.playbook.id,
    });
    expect(afterDedupRunsA.runs).toHaveLength(1);

    const afterDedupNextRun = await withAdmin(async (c) => {
      const r = await c.query<{ next_run_on: string | null; task_cnt: string }>(
        `SELECT sp.next_run_on::text AS next_run_on,
                (SELECT count(*)::text FROM ludy_projects.project_task pt WHERE pt.org_id = sp.org_id AND pt.project_id = sp.project_id) AS task_cnt
           FROM ludy_projects.sop_playbook sp
          WHERE sp.org_id = $1 AND sp.id = $2`,
        [orgA.orgId, dueA.playbook.id],
      );
      return r.rows[0];
    });
    expect(afterDedupNextRun?.next_run_on).not.toBeNull();
    expect(afterDedupNextRun!.next_run_on! > '2026-04-01').toBe(true);
    expect(Number(afterDedupNextRun?.task_cnt)).toBe(2);
  });
});
