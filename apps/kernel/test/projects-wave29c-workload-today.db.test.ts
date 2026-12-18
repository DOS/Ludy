// SPDX-License-Identifier: AGPL-3.0-only
// Real PostgreSQL 17 integration tests for Wave 29C Slice 3 (#9779, Epic #9776):
//   1) projects.today deterministic PII-free workload overload & leave-conflict alerts:
//      - HR-OFF graceful degradation (0 leave conflicts, VN statutory holidays still reduce effective capacity)
//      - HR-ON approved leave capacity reduction & 14-day conflict detection with zero sensitive HR leakage
//      - RBAC isolation across owner, admin, member (own load & own leave conflicts only), and viewer ([])
//      - #2604 private-project zero-oracle RLS (invisible private tasks never leak into outsider's Today alerts)
//      - Cross-org tenancy isolation
//   2) @Vy Rebalancer end-to-end (AI-on metered under 'projects.workload_rebalance_assist' + AI-off deterministic):
//      - Exact server-side Decimal Before -> After impact percentages
//      - Atomic human-confirmed batch execution via projects.workload.rebalance_batch + 409 stale-revision rollback.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InboxReader, metered, withAiScope, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTodayItems,
  type HrSelfLeaveSubmitResult,
  type HrWritten,
  type ProjectWorkloadRebalanceBatchResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  projectsCommands,
  projectsQueries,
  type ProjectWorkloadRebalanceAssistSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { prepareProjectWorkloadRebalanceAssist, projectWorkloadAi } from '../src/project-workload-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Mon 2026-08-31 10:00+07:00 -> week 2026-08-31..2026-09-06 (Wed 2026-09-02 is VN National Day statutory holiday).
const WEEK_NOW_ISO = '2026-08-31T03:00:00.000Z';

suite('Projects Wave 29C Slice 3: Today Workload/Leave Alerts & @Vy Rebalancer Impact + Batch Apply on PG17 (#9779)', () => {
  const dbName = `ludy_test_w29c_s3_wkld_today_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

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

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...projectsQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces PII-free Today overload/leave alerts across RBAC, HR-OFF fallback, private-project RLS, and @Vy impact + atomic batch apply', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `owner-${tag}`,
      email: `owner-${tag}@w29cs3.test`,
      name: 'Chủ doanh nghiệp W29C',
    });
    const admin = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `admin-${tag}`,
      email: `admin-${tag}@w29cs3.test`,
      name: 'Quản trị W29C',
    });
    const memberA = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `member-a-${tag}`,
      email: `a-${tag}@w29cs3.test`,
      name: 'Nguyễn Minh Mật',
    });
    const memberB = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `member-b-${tag}`,
      email: `b-${tag}@w29cs3.test`,
      name: 'Trần Lan Mật',
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `viewer-${tag}`,
      email: `viewer-${tag}@w29cs3.test`,
      name: 'Người xem W29C',
    });
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'w29cs3',
      subject: `other-${tag}`,
      email: `other-${tag}@w29cs3.test`,
      name: 'Chủ org khác',
    });

    const { orgId } = await createOrg(rt, asUser(owner), `W29C S3 Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W29C S3 Other ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, admin, memberA, memberB, viewer],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid), targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor, orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    const seatA = (
      await exec<{ positionId: string }>(
        owner,
        'kernel.position.create',
        { title: 'Kế toán trưởng', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        asMfa(owner),
      )
    ).positionId;
    await exec(owner, 'kernel.position.assign', { id: seatA, holder: { type: 'user', userId: memberA } }, asMfa(owner));

    const seatB = (
      await exec<{ positionId: string }>(
        owner,
        'kernel.position.create',
        { title: 'Chuyên viên thuế', module: 'projects', roleKey: 'projects.member', reportsTo: null },
        asMfa(owner),
      )
    ).positionId;
    await exec(owner, 'kernel.position.assign', { id: seatB, holder: { type: 'user', userId: memberB } }, asMfa(owner));

    const secretProjectName = 'Dự án Kín Tuyệt Mật 9779';
    const secretTaskTitle = 'Kiểm toán chứng từ mật 9779';
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Dự án Giao hàng Q3',
    });
    const { projectId: privProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: secretProjectName,
      visibility: 'private',
    });

    // memberA in week 2026-08-31..2026-09-06 (Wed 09-02 is VN National Day -> base 2400m becomes 1920m with HR OFF):
    //   - Task 1 (orgProjId): due Thu 2026-09-03, 960m (will collide with approved leave on 09-03 once HR is ON)
    //   - Task 2 (orgProjId): due Fri 2026-09-04, 1080m
    //   Total for memberA = 2040m > 1920m (106% with HR OFF; 2040/1440 = 142% with 1 leave day when HR ON).
    const taskLeaveId = (
      await exec<{ taskId: string }>(owner, 'projects.task.create', {
        projectId: orgProjId,
        title: 'Đối soát công nợ quý 3',
        assigneePositionId: seatA,
        due: '2026-09-03T03:00:00.000Z',
        estimatedMinutes: 960,
      })
    ).taskId;

    const taskOverloadId = (
      await exec<{ taskId: string }>(owner, 'projects.task.create', {
        projectId: orgProjId,
        title: 'Lập báo cáo tài chính tuần',
        assigneePositionId: seatA,
        due: '2026-09-04T03:00:00.000Z',
        estimatedMinutes: 1080,
      })
    ).taskId;

    // Private project task assigned to memberB due Fri 2026-09-04 with 2400m (overloads memberB in owner's view,
    // but invisible to memberB since memberB is NOT a member of privProjId -> zero-oracle RLS!).
    await exec<{ taskId: string }>(owner, 'projects.task.create', {
      projectId: privProjId,
      title: secretTaskTitle,
      assigneePositionId: seatB,
      due: '2026-09-04T03:00:00.000Z',
      estimatedMinutes: 2400,
    });

    // =========================================================================
    // 1. HR-OFF graceful fallback: 0 leave conflicts, VN holiday still reduces cap
    // =========================================================================
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));

    const ownerTodayOff = zTodayItems.parse(await query<TodayItem[]>(owner, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(ownerTodayOff.find((i) => i.id === 'workload-overloaded-members')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'workload-overloaded-members',
      title: { key: 'projects.workloadOverloadedMembers', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?tab=workload&filter=overloaded',
    });
    expect(ownerTodayOff.find((i) => i.id === 'workload-leave-conflicts')).toBeUndefined();

    // memberA sees own overload (2040 / 1920 = 106%) and zero leave conflicts.
    const memberATodayOff = zTodayItems.parse(await query<TodayItem[]>(memberA, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(memberATodayOff.find((i) => i.id === 'workload-self-overloaded')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'workload-self-overloaded',
      title: { key: 'projects.workloadSelfOverloaded', params: { pct: 106 } },
      severity: 'warn',
      href: '/projects?tab=workload&filter=overloaded',
    });
    expect(memberATodayOff.find((i) => i.id === 'workload-overloaded-members')).toBeUndefined();
    expect(memberATodayOff.find((i) => i.id === 'workload-leave-conflicts')).toBeUndefined();

    // memberB is NOT a member of privProjId -> zero visible tasks -> ZERO overload alert (zero private-project oracle).
    const memberBTodayOff = zTodayItems.parse(await query<TodayItem[]>(memberB, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(memberBTodayOff.filter((i) => i.id.startsWith('workload-'))).toEqual([]);

    // viewer always receives [].
    expect(await query<TodayItem[]>(viewer, 'projects.today', { now: WEEK_NOW_ISO })).toEqual([]);

    // =========================================================================
    // 2. HR-ON: approve sensitive leave for memberA on 2026-09-03 & verify PII-free Today alerts
    // =========================================================================
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: true }, asMfa(owner));

    const empA = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Hồ sơ nhân sự kín Nguyễn Minh',
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '24000000' },
      },
      asMfa(owner),
    );
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empA.employeeId as string, userId: memberA }, asMfa(owner));

    const leaveA = await exec<HrSelfLeaveSubmitResult>(memberA, 'hr.self.leave.request_submit', {
      startOn: '2026-09-03',
      endOn: '2026-09-03',
      kind: 'sickness_bhxh',
      days: '1',
      reason: 'Lý do y tế tuyệt mật không được rò rỉ',
      hospitalDischargeOn: '2026-09-03',
      bhxhCertificateNo: '776655/C65-HD',
    });
    await exec(owner, 'hr.leave_request.approve_final', {
      requestId: leaveA.requestId,
      note: 'Ghi chú duyệt HR riêng tư',
    });

    const ownerTodayOn = zTodayItems.parse(await query<TodayItem[]>(owner, 'projects.today', { now: WEEK_NOW_ISO }));
    const adminTodayOn = zTodayItems.parse(await query<TodayItem[]>(admin, 'projects.today', { now: WEEK_NOW_ISO }));
    for (const mgrItems of [ownerTodayOn, adminTodayOn]) {
      expect(mgrItems.find((i) => i.id === 'workload-leave-conflicts')).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'workload-leave-conflicts',
        title: { key: 'projects.workloadLeaveConflicts', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: '/projects?tab=workload&filter=leave_conflict',
      });
      // Zero PII or sensitive HR fields in Today payload.
      const json = JSON.stringify(mgrItems);
      for (const forbidden of [
        secretProjectName,
        secretTaskTitle,
        'Nguyễn Minh Mật',
        'Trần Lan Mật',
        'sickness_bhxh',
        'Lý do y tế',
        '776655/C65-HD',
        '24000000',
      ]) {
        expect(json).not.toContain(forbidden);
      }
    }
    // Admin is not a member of privProjId -> sees only memberA (1 overloaded member), not memberB's private-project load!
    expect(adminTodayOn.find((i) => i.id === 'workload-overloaded-members')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'workload-overloaded-members',
      title: { key: 'projects.workloadOverloadedMembers', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?tab=workload&filter=overloaded',
    });

    // memberA sees updated self overload (2040 / 1440 = 142%) and own 1 leave conflict.
    const memberATodayOn = zTodayItems.parse(await query<TodayItem[]>(memberA, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(memberATodayOn.find((i) => i.id === 'workload-self-overloaded')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'workload-self-overloaded',
      title: { key: 'projects.workloadSelfOverloaded', params: { pct: 142 } },
      severity: 'warn',
      href: '/projects?tab=workload&filter=overloaded',
    });
    expect(memberATodayOn.find((i) => i.id === 'workload-leave-conflicts')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'workload-leave-conflicts',
      title: { key: 'projects.workloadLeaveConflicts', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?tab=workload&filter=leave_conflict',
    });

    // memberB still sees ZERO leave conflicts (never leaks memberA's leave!) and ZERO overload.
    const memberBTodayOn = zTodayItems.parse(await query<TodayItem[]>(memberB, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(memberBTodayOn.filter((i) => i.id.startsWith('workload-'))).toEqual([]);

    // Viewer & other org stay strictly isolated.
    expect(await query<TodayItem[]>(viewer, 'projects.today', { now: WEEK_NOW_ISO })).toEqual([]);
    expect(await query<TodayItem[]>(otherOrgOwner, 'projects.today', { now: WEEK_NOW_ISO }, otherOrgId)).toEqual([]);

    // =========================================================================
    // 3. @Vy Rebalancer (AI-off deterministic + AI-on metered) with Decimal Before/After impact + atomic batch apply
    // =========================================================================
    const assistSource = await query<ProjectWorkloadRebalanceAssistSource>(
      admin,
      'projects.workload.rebalance_assist_source',
      { horizon: '2w', weekStart: '2026-08-31', timeZone: 'Asia/Ho_Chi_Minh' },
    );
    expect(assistSource.aiAllowed).toBe(true);

    // AI-off deterministic fallback includes exact Decimal impact.
    const offAssist = await prepareProjectWorkloadRebalanceAssist(
      projectWorkloadAi(null, new DraftBudget()),
      orgId,
      admin,
      assistSource,
      'vi',
    );
    expect(offAssist.ai).toBe('off');
    const leavePropOff = offAssist.proposals.find((p) => p.taskId === taskLeaveId);
    expect(leavePropOff).toBeDefined();
    expect(leavePropOff?.source).toBe('deterministic');
    expect(leavePropOff?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh Mật',
      toMemberLabel: 'Trần Lan Mật',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-08-31',
      fromPctBefore: 142,
      fromPctAfter: 75, // (2040 - 960) / 1440 = 1080 / 1440 = 75%
      toPctBefore: 0,
      toPctAfter: 50, // 960 / 1920 = 50%
    });

    // AI-on metered under 'projects.workload_rebalance_assist' computes identical server-side Decimal impact.
    const meteredFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meteredFeatures.push(entry.feature);
      },
    };
    const aiReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', model: 'mock', apiKey: null },
      {
        projectWorkloadRebalanceAssist: async () =>
          metered('projects.workload_rebalance_assist', async () => ({
            output: {
              moves: [
                {
                  taskId: taskLeaveId,
                  moveKind: 'move_assignee' as const,
                  targetAssigneePositionId: seatB,
                  targetUserId: memberB,
                  proposedDue: null,
                  reason: 'Chuyển cho Chuyên viên thuế (Trần Lan Mật) vì ngày 2026-09-03 trùng lịch nghỉ.',
                },
                {
                  taskId: taskOverloadId,
                  moveKind: 'shift_due' as const,
                  targetAssigneePositionId: null,
                  targetUserId: null,
                  proposedDue: '2026-09-08',
                  reason: 'Dời sang 2026-09-08 để giảm tải tuần 36.',
                },
              ],
            },
            usage: { inputTokens: 110, outputTokens: 40 },
          })),
      },
    );
    const aiAssist = await withAiScope({ orgId, meter }, () =>
      prepareProjectWorkloadRebalanceAssist(
        projectWorkloadAi(aiReader, new DraftBudget()),
        orgId,
        admin,
        assistSource,
        'vi',
      ),
    );
    expect(meteredFeatures).toEqual(['projects.workload_rebalance_assist']);
    expect(aiAssist.ai).toBe('used');
    expect(aiAssist.proposals).toHaveLength(2);
    expect(aiAssist.proposals[0]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh Mật',
      toMemberLabel: 'Trần Lan Mật',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-08-31',
      fromPctBefore: 142,
      fromPctAfter: 75,
      toPctBefore: 0,
      toPctAfter: 50,
    });
    expect(aiAssist.proposals[1]?.impact).toEqual({
      fromMemberLabel: 'Nguyễn Minh Mật',
      toMemberLabel: 'Nguyễn Minh Mật',
      fromWeekStart: '2026-08-31',
      toWeekStart: '2026-09-07',
      fromPctBefore: 142,
      fromPctAfter: 67, // (2040 - 1080) / 1440 = 960 / 1440 = 66.666 -> 67%
      toPctBefore: 0,
      toPctAfter: 45, // 1080 / 2400 = 45%
    });

    // Execute both proposals atomically via projects.workload.rebalance_batch.
    const batchRes = await exec<ProjectWorkloadRebalanceBatchResult>(
      admin,
      'projects.workload.rebalance_batch',
      {
        moves: aiAssist.proposals.map((p) => ({
          projectId: p.projectId,
          taskId: p.taskId,
          ...(p.targetAssigneePositionId !== null ? { assigneePositionId: p.targetAssigneePositionId } : {}),
          ...(p.proposedDue !== null ? { due: `${p.proposedDue}T10:00:00.000Z` } : {}),
          expectedRevision: p.revision,
        })),
      },
    );
    expect(batchRes.appliedCount).toBe(2);
    expect(batchRes.results[0]?.assigneePositionId).toBe(seatB);
    expect(batchRes.results[1]?.due).toBe('2026-09-08T10:00:00.000Z');

    // After applying the rebalance batch, admin's workload alerts clear completely!
    const adminTodayAfter = zTodayItems.parse(await query<TodayItem[]>(admin, 'projects.today', { now: WEEK_NOW_ISO }));
    expect(adminTodayAfter.filter((i) => i.id.startsWith('workload-'))).toEqual([]);

    // Re-submitting with stale revisions fails atomically with 409 TASK_STALE_REVISION.
    await expect(
      exec(admin, 'projects.workload.rebalance_batch', {
        moves: [
          {
            projectId: orgProjId,
            taskId: taskLeaveId,
            assigneePositionId: seatA,
            expectedRevision: aiAssist.proposals[0]!.revision, // stale
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'TASK_STALE_REVISION', status: 409 });
  });
});
