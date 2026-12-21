// SPDX-License-Identifier: AGPL-3.0-only
// Cross-module PostgreSQL 17 integration tests for Wave 27 Slice 2 (#9637, Refs #9635):
//   - hr.okr.tree calls projects.okr.linked_projects once in parallel under caller RLS and hydrates
//     alignedProjects + decimal.js alignedDeliverySummary on Objectives and Key Results
//   - Deduplicates direct Project -> OKR links and project_goal links cleanly
//   - Zero private-project existence oracle (#2604, #4449): non-members see ONLY visible projects and counts
//   - Graceful degradation when Projects module is OFF/disabled (alignedProjects: [], alignedDeliverySummary: undefined)
//   - Cross-org isolation: other org sees zero objectives or aligned projects
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrOkrKeyResultMutationResult,
  HrOkrObjectiveMutationResult,
  HrOkrTreeResult,
  HrWritten,
  ProjectGoalMutateResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR OKR Wave 27 Slice 2: 2-Way Linked Projects Rollup, Decimal Summary & Zero-Oracle RLS (#9637)', () => {
  const dbName = `ludy_test_w27_hr_okr_rollup_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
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

  it('hydrates alignedProjects and decimal.js summaries on hr.okr.tree, enforces zero-oracle private isolation, and degrades cleanly with Projects OFF', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'w27s2', subject: `owner-${tag}`, email: `owner-${tag}@w27.test`, name: 'Owner' });
    const insider = await upsertIdentity(db, { issuer: 'w27s2', subject: `insider-${tag}`, email: `insider-${tag}@w27.test`, name: 'Insider' });
    const outsider = await upsertIdentity(db, { issuer: 'w27s2', subject: `outsider-${tag}`, email: `outsider-${tag}@w27.test`, name: 'Outsider' });
    const otherOrgOwner = await upsertIdentity(db, { issuer: 'w27s2', subject: `other-${tag}`, email: `other-${tag}@w27.test`, name: 'Other Owner' });

    const { orgId } = await createOrg(rt, asUser(owner), `W27 Rollup Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W27 Other Org ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, insider, outsider],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid), targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor, orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Link insider and outsider to active HR employee records so company OKR RLS grants them read visibility.
    const { departmentId: deptOps } = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Operations',
      payFunction: 'production',
    });
    const insiderEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Insider Member',
        departmentId: deptOps,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: insiderEmp.employeeId as string, userId: insider },
      asMfa(owner),
    );
    const outsiderEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Outsider Member',
        departmentId: deptOps,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: outsiderEmp.employeeId as string, userId: outsider },
      asMfa(owner),
    );

    const quarter = '2027-Q2';

    // Company Objective 1 with two KRs: KR1 (percent) and KR2 (currency)
    const { objectiveId: obj1Id } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter,
      scope: 'company',
      title: 'Scale Vietnam SME Delivery',
      activate: true,
    });
    const { keyResultId: krPercentId } = await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: obj1Id,
      title: 'Complete rollout milestones 100%',
      metricType: 'percent',
      targetValue: '100',
      currentValue: '0',
    });
    const { keyResultId: krRevenueId } = await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: obj1Id,
      title: 'Reach 500M VND recurring revenue',
      metricType: 'currency',
      targetValue: '500000000',
      currentValue: '125000000',
      unit: 'VND',
    });

    // Company Objective 2 linked ONLY to a private project (for zero-oracle check)
    const { objectiveId: objPrivateOnlyId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter,
      scope: 'company',
      title: 'Strategic Partnership Expansion',
      activate: true,
    });

    // Company Objective 3 to verify a project linked directly to obj1 and via goal to obj3/krRevenue appears in BOTH
    const { objectiveId: objGoalTargetId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter,
      scope: 'company',
      title: 'Cross-Team Goal Target Objective',
      activate: true,
    });

    // 1. Org-visible project linked directly to obj1 + krPercent: 1 done, 2 open (1 overdue) -> 33% (1/3), isSlipping = true
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'SME Rollout Wave A',
      visibility: 'org',
      hrOkrObjectiveId: obj1Id,
      hrOkrKeyResultId: krPercentId,
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Done rollout task',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Overdue rollout task',
      assigneePositionId: null,
      status: 'in_progress',
      due: '2025-01-15T10:00:00.000Z',
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Pending rollout task',
      assigneePositionId: null,
      status: 'todo',
    });

    // 2. Private project (owner + insider only) linked directly to obj1 + krPercent: 3 done, 0 open -> 100% (3/3), not slipping
    const { projectId: privateProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Confidential Key Account Launch',
      visibility: 'private',
      memberUserIds: [owner, insider],
      hrOkrObjectiveId: obj1Id,
      hrOkrKeyResultId: krPercentId,
    });
    for (let i = 1; i <= 3; i++) {
      await exec(owner, 'projects.task.create', {
        projectId: privateProjId,
        title: `Private done task ${i}`,
        assigneePositionId: null,
        status: 'done',
      });
    }

    // 3. Private-only project linked directly to objPrivateOnlyId (owner only)
    const { projectId: secretOnlyProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Secret M&A Deal Room',
      visibility: 'private',
      memberUserIds: [owner],
      hrOkrObjectiveId: objPrivateOnlyId,
    });
    await exec(owner, 'projects.task.create', {
      projectId: secretOnlyProjId,
      title: 'Secret task 1',
      assigneePositionId: null,
      status: 'done',
    });

    // 4. Enable project goals and link orgProjId via:
    //    (a) a goal targeting the same obj1 + krPercent (verifying deduplication -> sources ['direct', 'goal'])
    //    (b) a second goal targeting obj1 + krRevenue (verifying multi-KR link fan-out)
    //    (c) a third goal targeting objGoalTargetId (verifying multi-Objective link fan-out)
    await exec(owner, 'projects.settings.goals_toggle', { enabled: true });
    const { goalId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Goal aligned to Rollout KR',
      quarter,
      hrOkrObjectiveId: obj1Id,
      hrOkrKeyResultId: krPercentId,
    });
    await exec(owner, 'projects.goal.link', { goalId, projectId: orgProjId });

    const { goalId: goalRevId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Goal aligned to Revenue KR',
      quarter,
      hrOkrObjectiveId: obj1Id,
      hrOkrKeyResultId: krRevenueId,
    });
    await exec(owner, 'projects.goal.link', { goalId: goalRevId, projectId: orgProjId });

    const { goalId: goalCrossObjId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Goal aligned to Cross-Team Objective',
      quarter,
      hrOkrObjectiveId: objGoalTargetId,
    });
    await exec(owner, 'projects.goal.link', { goalId: goalCrossObjId, projectId: orgProjId });

    // Owner sees BOTH orgProjId (1/3, slipping) and privateProjId (3/3, healthy) on obj1 and krPercent
    // Combined decimal rollup: (1 + 3) / (3 + 3) = 4/6 = 66.67%
    const ownerTree = await query<HrOkrTreeResult>(owner, 'hr.okr.tree', { quarter });
    expect(ownerTree.projectsAvailable).toBe(true);

    const ownerObj1 = ownerTree.objectives.find((o) => o.id === obj1Id);
    expect(ownerObj1).toBeDefined();
    expect(ownerObj1?.alignedProjects?.map((p) => p.projectId).sort()).toEqual([orgProjId, privateProjId].sort());
    expect(ownerObj1?.alignedDeliverySummary).toEqual({
      visibleProjectCount: 2,
      slippingProjectCount: 1,
      completedTasks: 4,
      totalTasks: 6,
      overdueTasks: 1,
      slippingMilestones: 0,
      deliveryProgressPct: '66.67',
    });

    const ownerKrPercent = ownerObj1?.keyResults.find((k) => k.id === krPercentId);
    expect(ownerKrPercent?.alignedProjects?.map((p) => p.projectId).sort()).toEqual([orgProjId, privateProjId].sort());
    expect(ownerKrPercent?.alignedDeliverySummary?.deliveryProgressPct).toBe('66.67');
    const orgAligned = ownerKrPercent?.alignedProjects?.find((p) => p.projectId === orgProjId);
    expect(orgAligned?.sources.sort()).toEqual(['direct', 'goal']);
    expect(orgAligned?.isSlipping).toBe(true);

    // KR2 (linked via goalRevId) and objGoalTargetId (linked via goalCrossObjId) both receive orgProjId cleanly!
    const ownerKrRevenue = ownerObj1?.keyResults.find((k) => k.id === krRevenueId);
    expect(ownerKrRevenue?.alignedProjects?.map((p) => p.projectId)).toEqual([orgProjId]);
    expect(ownerKrRevenue?.alignedDeliverySummary?.deliveryProgressPct).toBe('33.33');
    const ownerCrossObj = ownerTree.objectives.find((o) => o.id === objGoalTargetId);
    expect(ownerCrossObj?.alignedProjects?.map((p) => p.projectId)).toEqual([orgProjId]);
    expect(ownerCrossObj?.alignedDeliverySummary?.deliveryProgressPct).toBe('33.33');

    // Insider (member of privateProjId, NOT member of secretOnlyProjId) sees 2 projects on obj1, 0 on objPrivateOnlyId
    const insiderTree = await query<HrOkrTreeResult>(insider, 'hr.okr.tree', { quarter });
    const insiderObj1 = insiderTree.objectives.find((o) => o.id === obj1Id);
    expect(insiderObj1?.alignedDeliverySummary?.visibleProjectCount).toBe(2);
    expect(insiderObj1?.alignedDeliverySummary?.deliveryProgressPct).toBe('66.67');
    const insiderPrivateOnlyObj = insiderTree.objectives.find((o) => o.id === objPrivateOnlyId);
    expect(insiderPrivateOnlyObj?.alignedProjects).toEqual([]);
    expect(insiderPrivateOnlyObj?.alignedDeliverySummary).toBeUndefined();

    // Zero private-project existence oracle: Outsider sees ONLY orgProjId (1/3 = 33.33%), NEVER privateProjId or hidden counts
    const outsiderTree = await query<HrOkrTreeResult>(outsider, 'hr.okr.tree', { quarter });
    const outsiderObj1 = outsiderTree.objectives.find((o) => o.id === obj1Id);
    expect(outsiderObj1?.alignedProjects?.map((p) => p.projectId)).toEqual([orgProjId]);
    expect(outsiderObj1?.alignedDeliverySummary).toEqual({
      visibleProjectCount: 1,
      slippingProjectCount: 1,
      completedTasks: 1,
      totalTasks: 3,
      overdueTasks: 1,
      slippingMilestones: 0,
      deliveryProgressPct: '33.33',
    });
    const outsiderKrPercent = outsiderObj1?.keyResults.find((k) => k.id === krPercentId);
    expect(outsiderKrPercent?.alignedProjects?.map((p) => p.projectId)).toEqual([orgProjId]);
    expect(outsiderKrPercent?.alignedDeliverySummary?.deliveryProgressPct).toBe('33.33');
    const outsiderPrivateOnlyObj = outsiderTree.objectives.find((o) => o.id === objPrivateOnlyId);
    expect(outsiderPrivateOnlyObj?.alignedProjects).toEqual([]);
    expect(outsiderPrivateOnlyObj?.alignedDeliverySummary).toBeUndefined();
    expect(JSON.stringify(outsiderTree)).not.toContain(privateProjId);
    expect(JSON.stringify(outsiderTree)).not.toContain('Confidential Key Account Launch');
    expect(JSON.stringify(outsiderTree)).not.toContain(secretOnlyProjId);
    expect(JSON.stringify(outsiderTree)).not.toContain('Secret M&A Deal Room');

    // Cross-org isolation
    const otherTree = await query<HrOkrTreeResult>(otherOrgOwner, 'hr.okr.tree', { quarter }, otherOrgId);
    expect(otherTree.objectives).toEqual([]);

    // Projects-OFF graceful degradation
    await exec(owner, 'kernel.org.set_app', { module: 'projects', enabled: false }, asMfa(owner));
    const offTree = await query<HrOkrTreeResult>(owner, 'hr.okr.tree', { quarter });
    expect(offTree.projectsAvailable).toBe(false);
    const offObj1 = offTree.objectives.find((o) => o.id === obj1Id);
    expect(offObj1?.alignedProjects).toEqual([]);
    expect(offObj1?.alignedDeliverySummary).toBeUndefined();
    const offKrPercent = offObj1?.keyResults.find((k) => k.id === krPercentId);
    expect(offKrPercent?.alignedProjects).toEqual([]);
    expect(offKrPercent?.alignedDeliverySummary).toBeUndefined();

    // Re-enable Projects for cleanliness
    await exec(owner, 'kernel.org.set_app', { module: 'projects', enabled: true }, asMfa(owner));
  });
});
