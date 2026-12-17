// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL 17 integration tests for Wave 27 Slice 1 (#9636, Refs #9635):
//   - Direct Project <-> Company OKR (HR OKR) links work even when projects_goals_enabled = false
//   - DB constraints enforce KR-requires-Objective and template rows cannot hold HR OKR references
//   - Hydration on projects.project.list, projects.project.get, projects.board, and projects.portfolio.overview
//     plus hrOkrObjectiveId filtering on list and portfolio
//   - HR-OFF and viewer/cross-dept masking safety: zero leakage, unrelated edits & clear-to-null succeed while HR is OFF
//   - projects.okr.linked_projects reverse query: direct + deduplicated goal links, live task/milestone progress &
//     deterministic isSlipping, strict caller RLS with ZERO private-project existence oracle (#2604, #4449), and
//     cross-org isolation.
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
  HrWritten,
  ProjectBoard,
  ProjectDetail,
  ProjectGoalMutateResult,
  ProjectListResult,
  ProjectPortfolioOverviewResult,
  ProjectSettingsResult,
  ProjectsOkrLinkedProjectsResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 27 Slice 1: Direct Project <-> Company OKR Link & projects.okr.linked_projects (#9636)', () => {
  const dbName = `ludy_test_w27_direct_okr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('links projects directly to HR OKRs with goals OFF, enforces RLS/masking/HR-OFF safety, and runs zero-oracle linked_projects', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'w27', subject: `owner-${tag}`, email: `owner-${tag}@w27.test`, name: 'Owner' });
    const techMember = await upsertIdentity(db, { issuer: 'w27', subject: `tech-${tag}`, email: `tech-${tag}@w27.test`, name: 'Tech Member' });
    const outsiderMember = await upsertIdentity(db, { issuer: 'w27', subject: `outsider-${tag}`, email: `outsider-${tag}@w27.test`, name: 'Outsider Member' });
    const viewer = await upsertIdentity(db, { issuer: 'w27', subject: `viewer-${tag}`, email: `viewer-${tag}@w27.test`, name: 'Viewer' });
    const otherOrgOwner = await upsertIdentity(db, { issuer: 'w27', subject: `other-${tag}`, email: `other-${tag}@w27.test`, name: 'Other Owner' });

    const { orgId } = await createOrg(rt, asUser(owner), `W27 OKR Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(rt, asUser(otherOrgOwner), `W27 Other Org ${tag}`);

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, techMember, outsiderMember, viewer],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid), targetOrgId = orgId) =>
      rt.execute<O>(cmd, input, { actor, orgId: targetOrgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}, targetOrgId = orgId) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId: targetOrgId });

    // Confirm projects_goals_enabled defaults to false
    const initialSettings = await query<ProjectSettingsResult>(owner, 'projects.settings.get', {});
    expect(initialSettings.goalsEnabled).toBe(false);

    // Setup HR departments and link techMember to Engineering
    const { departmentId: deptTech } = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Engineering',
      payFunction: 'production',
    });
    const { departmentId: deptSales } = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Sales',
      payFunction: 'sales',
    });
    const techEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Tech Engineer',
        departmentId: deptTech,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: techEmp.employeeId as string, userId: techMember },
      asMfa(owner),
    );

    // Create Company OKR + KR and a Sales-only department OKR + KR
    const { objectiveId: companyObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2027-Q2',
      scope: 'company',
      title: 'Scale Vietnam SME Platform',
      activate: true,
    });
    const { keyResultId: companyKrId } = await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: companyObjId,
      title: 'Onboard 200 active SMEs',
      metricType: 'number',
      targetValue: '200',
      currentValue: '80',
      unit: 'SMEs',
    });
    const { objectiveId: salesObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2027-Q2',
      scope: 'department',
      departmentId: deptSales,
      title: 'Confidential Sales Quota Q2',
      activate: true,
    });
    const { keyResultId: salesKrId } = await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: salesObjId,
      title: 'Close 50 enterprise deals',
      metricType: 'number',
      targetValue: '50',
      currentValue: '10',
      unit: 'deals',
    });

    // 1. Direct link validation errors (even when goals OFF): mismatch and unauthorized dept OKR
    await expect(
      exec(owner, 'projects.project.create', {
        name: 'Mismatched KR Project',
        hrOkrObjectiveId: companyObjId,
        hrOkrKeyResultId: salesKrId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OKR_MISMATCH', status: 422 });

    await expect(
      exec(techMember, 'projects.project.create', {
        name: 'Unauthorized Dept OKR Project',
        hrOkrObjectiveId: salesObjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OKR_NOT_FOUND', status: 404 });

    // 2. DB constraint checks: template cannot hold HR OKR ids; KR requires objective
    await expect(
      adminPool.query(
        `INSERT INTO ludy_projects.project (org_id, name, status, is_template, hr_okr_objective_id)
         VALUES ($1, 'Bad Template', 'active', true, $2)`,
        [orgId, companyObjId],
      ),
    ).rejects.toMatchObject({ constraint: 'project_template_no_hr_okr_ck' });

    await expect(
      adminPool.query(
        `INSERT INTO ludy_projects.project (org_id, name, status, is_template, hr_okr_key_result_id)
         VALUES ($1, 'Bad Orphan KR', 'active', false, $2)`,
        [orgId, companyKrId],
      ),
    ).rejects.toMatchObject({ constraint: 'project_hr_okr_kr_requires_obj_ck' });

    // 3. Create projects directly linked to HR OKRs while projects_goals_enabled = false
    const { projectId: orgProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'SME Onboarding Revamp',
      visibility: 'org',
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    const { projectId: salesProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Sales Playbook Rollout',
      visibility: 'org',
      hrOkrObjectiveId: salesObjId,
    });
    const { projectId: privateProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Secret Acquisition Prep',
      visibility: 'private',
      memberUserIds: [owner, techMember],
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    const { projectId: unlinkedProjId } = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Internal IT Cleanup',
      visibility: 'org',
    });

    // Add tasks & overdue milestone to orgProjId so linked_projects progress & isSlipping are deterministic
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Done Task 1',
      assigneePositionId: null,
      status: 'done',
    });
    await exec(owner, 'projects.task.create', {
      projectId: orgProjId,
      title: 'Overdue Task 2',
      assigneePositionId: null,
      status: 'todo',
      due: '2020-01-15T10:00:00.000Z',
    });
    await exec(owner, 'projects.milestone.create', {
      projectId: orgProjId,
      name: 'Past Due Milestone',
      targetOn: '2020-02-01',
    });

    // 4. Verify hydration & filtering across project.list, project.get, board, and portfolio.overview
    const ownerListFiltered = await query<ProjectListResult>(owner, 'projects.project.list', {
      hrOkrObjectiveId: companyObjId,
    });
    expect(ownerListFiltered.projects.map((p) => p.id).sort()).toEqual([orgProjId, privateProjId].sort());
    expect(ownerListFiltered.projects.find((p) => p.id === orgProjId)?.hrAlignment).toMatchObject({
      objectiveId: companyObjId,
      keyResultId: companyKrId,
      accessible: true,
      objectiveTitle: 'Scale Vietnam SME Platform',
      quarter: '2027-Q2',
      scope: 'company',
      keyResultTitle: 'Onboard 200 active SMEs',
      keyResultProgressPct: '40',
    });

    const ownerDetail = await query<ProjectDetail>(owner, 'projects.project.get', { id: orgProjId });
    expect(ownerDetail.hrOkrObjectiveId).toBe(companyObjId);
    expect(ownerDetail.hrOkrKeyResultId).toBe(companyKrId);
    expect(ownerDetail.hrAlignment?.accessible).toBe(true);
    expect(ownerDetail.hrAlignment?.objectiveTitle).toBe('Scale Vietnam SME Platform');

    const ownerBoard = await query<ProjectBoard>(owner, 'projects.board', { projectId: orgProjId });
    expect(ownerBoard.project.hrOkrObjectiveId).toBe(companyObjId);
    expect(ownerBoard.project.hrAlignment?.objectiveTitle).toBe('Scale Vietnam SME Platform');

    const ownerPortfolio = await query<ProjectPortfolioOverviewResult>(owner, 'projects.portfolio.overview', {
      hrOkrObjectiveId: companyObjId,
    });
    expect(ownerPortfolio.projects.map((p) => p.id).sort()).toEqual([orgProjId, privateProjId].sort());
    expect(ownerPortfolio.projects.find((p) => p.id === orgProjId)?.hrAlignment?.accessible).toBe(true);

    // 5. Viewer and cross-department masking safety (zero title leakage, zero throw)
    const viewerDetail = await query<ProjectDetail>(viewer, 'projects.project.get', { id: orgProjId });
    expect(viewerDetail.hrOkrObjectiveId).toBe(companyObjId);
    expect(viewerDetail.hrAlignment).toEqual({
      objectiveId: companyObjId,
      keyResultId: companyKrId,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    });

    const techSalesDetail = await query<ProjectDetail>(techMember, 'projects.project.get', { id: salesProjId });
    expect(techSalesDetail.hrAlignment).toEqual({
      objectiveId: salesObjId,
      keyResultId: null,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    });

    // 6. projects.okr.linked_projects with goals OFF + zero private-project existence oracle (#2604, #4449)
    const ownerLinkedOff = await query<ProjectsOkrLinkedProjectsResult>(owner, 'projects.okr.linked_projects', {
      objectiveIds: [companyObjId],
    });
    expect(ownerLinkedOff.goalsEnabled).toBe(false);
    expect(ownerLinkedOff.truncated).toBe(false);
    expect(ownerLinkedOff.projects.map((p) => p.projectId).sort()).toEqual([orgProjId, privateProjId].sort());

    const orgProjMetrics = ownerLinkedOff.projects.find((p) => p.projectId === orgProjId);
    expect(orgProjMetrics).toMatchObject({
      projectId: orgProjId,
      name: 'SME Onboarding Revamp',
      sources: ['direct'],
      completedTasks: 1,
      totalTasks: 2,
      overdueTasks: 1,
      slippingMilestones: 1,
      completionPct: 50,
      budgetStatus: 'none',
      isSlipping: true,
    });

    // Outsider member (NOT on privateProjId) sees ONLY orgProjId with zero trace/count of privateProjId
    const outsiderLinkedOff = await query<ProjectsOkrLinkedProjectsResult>(outsiderMember, 'projects.okr.linked_projects', {
      objectiveIds: [companyObjId],
    });
    expect(outsiderLinkedOff.projects.map((p) => p.projectId)).toEqual([orgProjId]);
    expect(outsiderLinkedOff.projects.some((p) => p.projectId === privateProjId)).toBe(false);

    // Cross-org isolation: otherOrgOwner querying with org1's objectiveIds sees empty list
    const otherOrgLinked = await query<ProjectsOkrLinkedProjectsResult>(
      otherOrgOwner,
      'projects.okr.linked_projects',
      { objectiveIds: [companyObjId] },
      otherOrgId,
    );
    expect(otherOrgLinked.projects).toEqual([]);

    // 7. Enable Goals and verify deduplication of direct + goal links (and private zero-oracle still holds)
    await exec<ProjectSettingsResult>(owner, 'projects.settings.goals_toggle', { enabled: true });
    const { goalId: companyGoalId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Q2 Growth Goal',
      quarter: '2027-Q2',
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    // Link both orgProjId (already directly linked -> should deduplicate to ['direct', 'goal'])
    // and unlinkedProjId (goal-only -> ['goal']), plus privateProjId (hidden from outsiderMember).
    await exec(owner, 'projects.goal.link', { goalId: companyGoalId, projectId: orgProjId });
    await exec(owner, 'projects.goal.link', { goalId: companyGoalId, projectId: unlinkedProjId });
    await exec(owner, 'projects.goal.link', { goalId: companyGoalId, projectId: privateProjId });

    const ownerLinkedOn = await query<ProjectsOkrLinkedProjectsResult>(owner, 'projects.okr.linked_projects', {
      objectiveIds: [companyObjId],
    });
    expect(ownerLinkedOn.goalsEnabled).toBe(true);
    expect(ownerLinkedOn.projects.map((p) => p.projectId).sort()).toEqual(
      [orgProjId, privateProjId, unlinkedProjId].sort(),
    );
    expect(ownerLinkedOn.projects.find((p) => p.projectId === orgProjId)?.sources).toEqual(['direct', 'goal']);
    expect(ownerLinkedOn.projects.find((p) => p.projectId === unlinkedProjId)?.sources).toEqual(['goal']);

    const outsiderLinkedOn = await query<ProjectsOkrLinkedProjectsResult>(outsiderMember, 'projects.okr.linked_projects', {
      objectiveIds: [companyObjId],
    });
    expect(outsiderLinkedOn.projects.map((p) => p.projectId).sort()).toEqual([orgProjId, unlinkedProjId].sort());
    expect(outsiderLinkedOn.projects.some((p) => p.projectId === privateProjId)).toBe(false);

    // 8. HR-OFF safety: masking + blocking new links + allowing unrelated edits, unchanged HR ids, KR detach, and full clear
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));

    const offDetail = await query<ProjectDetail>(owner, 'projects.project.get', { id: orgProjId });
    expect(offDetail.hrAlignment).toEqual({
      objectiveId: companyObjId,
      keyResultId: companyKrId,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    });

    // Setting a NEW HR OKR while HR is OFF must fail with 409 PROJECT_GOAL_HR_OFF
    await expect(
      exec(owner, 'projects.project.update', {
        projectId: unlinkedProjId,
        hrOkrObjectiveId: companyObjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OFF', status: 409 });

    // Unrelated edits and unchanged HR IDs still succeed while HR is OFF
    await exec(owner, 'projects.project.update', {
      projectId: orgProjId,
      name: 'SME Onboarding Revamp Renamed',
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    const afterRename = await query<ProjectDetail>(owner, 'projects.project.get', { id: orgProjId });
    expect(afterRename.name).toBe('SME Onboarding Revamp Renamed');
    expect(afterRename.hrOkrObjectiveId).toBe(companyObjId);
    expect(afterRename.hrOkrKeyResultId).toBe(companyKrId);

    // Pure KR detach (hrOkrKeyResultId: null) succeeds while HR is OFF, keeping hrOkrObjectiveId
    await exec(owner, 'projects.project.update', {
      projectId: orgProjId,
      hrOkrKeyResultId: null,
    });
    const afterKrDetach = await query<ProjectDetail>(owner, 'projects.project.get', { id: orgProjId });
    expect(afterKrDetach.hrOkrObjectiveId).toBe(companyObjId);
    expect(afterKrDetach.hrOkrKeyResultId).toBeNull();

    // Full detach (hrOkrObjectiveId: null) succeeds while HR is OFF and clears hrAlignment to null
    await exec(owner, 'projects.project.update', {
      projectId: orgProjId,
      hrOkrObjectiveId: null,
    });
    const afterFullDetach = await query<ProjectDetail>(owner, 'projects.project.get', { id: orgProjId });
    expect(afterFullDetach.hrOkrObjectiveId).toBeNull();
    expect(afterFullDetach.hrOkrKeyResultId).toBeNull();
    expect(afterFullDetach.hrAlignment).toBeNull();
  });
});
