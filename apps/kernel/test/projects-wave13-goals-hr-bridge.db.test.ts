// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end PostgreSQL 17 integration tests for the real contract-only bridge between
// ludy_projects Goals and ludy_hr Quarterly OKRs (#6619, ADR-0066):
//   - Validates & hydrates HR OKRs strictly via ctx.query('hr.okr.alignment_options', ...)
//   - Enforces HR OKR caller RLS (company OKR visible, foreign-department OKR masked with accessible: false)
//   - Degrades cleanly to standalone mode when org switches HR OFF via kernel.org.set_app({ module: 'hr', enabled: false })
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
  ProjectGoalListResult,
  ProjectGoalMutateResult,
  ProjectSettingsResult,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 13 Slice 1: Real HR OKR Contract Bridge & Toggle-Off Fallback (#6619)', () => {
  const dbName = `ludy_test_w13_hr_bridge_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('bridges Project Goals with live HR OKRs via contract query and gracefully masks when restricted or HR is OFF', async () => {
    const db = createDb(appPool);
    const tag = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(db, { issuer: 'w13b', subject: `owner-${tag}`, email: `owner-${tag}@w13b.test`, name: 'Owner' });
    const techStaff = await upsertIdentity(db, { issuer: 'w13b', subject: `tech-${tag}`, email: `tech-${tag}@w13b.test`, name: 'Tech Member' });
    const salesStaff = await upsertIdentity(db, { issuer: 'w13b', subject: `sales-${tag}`, email: `sales-${tag}@w13b.test`, name: 'Sales Member' });

    const { orgId } = await createOrg(rt, asUser(owner), `W13 HR Bridge ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, techStaff, salesStaff],
    );

    type TestActor = ReturnType<typeof asUser> | ReturnType<typeof asMfa>;
    const exec = <O>(uid: string, cmd: string, input: unknown, actor: TestActor = asUser(uid)) =>
      rt.execute<O>(cmd, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(uid: string, q: string, input: unknown = {}) =>
      rt.query<O>(q, input, { actor: asUser(uid), orgId });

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
      { employeeId: techEmp.employeeId as string, userId: techStaff },
      asMfa(owner),
    );

    const salesEmp = await exec<HrWritten>(
      owner,
      'hr.payroll.employee.add',
      {
        displayName: 'Sales Rep',
        departmentId: deptSales,
        employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '18000000' },
      },
      asMfa(owner),
    );
    await exec<HrWritten>(
      owner,
      'hr.payroll.employee.link_member',
      { employeeId: salesEmp.employeeId as string, userId: salesStaff },
      asMfa(owner),
    );

    const { objectiveId: companyObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2027-Q2',
      scope: 'company',
      title: 'Expand SME Platform',
      activate: true,
    });
    const { keyResultId: companyKrId } = await exec<HrOkrKeyResultMutationResult>(owner, 'hr.okr.kr.add', {
      objectiveId: companyObjId,
      title: 'Reach 100 active teams',
      metricType: 'number',
      targetValue: '100',
      currentValue: '40',
      unit: 'teams',
    });

    const { objectiveId: salesObjId } = await exec<HrOkrObjectiveMutationResult>(owner, 'hr.okr.objective.create', {
      quarter: '2027-Q2',
      scope: 'department',
      departmentId: deptSales,
      title: 'Sales Q2 Closed Deals',
      activate: true,
    });

    // Enable Goals in Projects
    await exec<ProjectSettingsResult>(owner, 'projects.settings.goals_toggle', { enabled: true });

    // Tech member cannot link foreign Sales department OKR
    await expect(
      exec(techStaff, 'projects.goal.create', {
        title: 'Unauthorized Cross-Dept Link',
        hrOkrObjectiveId: salesObjId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_GOAL_HR_OKR_NOT_FOUND', status: 404 });

    // Owner links both company OKR+KR and Sales department OKR
    const { goalId: companyGoalId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Deliver Platform Core',
      quarter: '2027-Q2',
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    const { goalId: salesGoalId } = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Sales Enablement Tools',
      quarter: '2027-Q2',
      hrOkrObjectiveId: salesObjId,
    });

    // Tech member sees company OKR alignment details, while foreign Sales OKR metadata is masked under HR RLS
    const techList = await query<ProjectGoalListResult>(techStaff, 'projects.goal.list', { includeHrOptions: true });
    expect(techList.hrAvailable).toBe(true);
    expect(techList.hrOkrOptions.map((o) => o.id)).toEqual([companyObjId]);
    expect(techList.goals.find((g) => g.id === companyGoalId)?.hrAlignment).toMatchObject({
      accessible: true,
      objectiveTitle: 'Expand SME Platform',
      keyResultTitle: 'Reach 100 active teams',
      keyResultProgressPct: '40',
    });
    expect(techList.goals.find((g) => g.id === salesGoalId)?.hrAlignment).toEqual({
      objectiveId: salesObjId,
      keyResultId: null,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    });

    // Turning HR module OFF keeps existing goals working standalone with masked HR metadata
    await exec(owner, 'kernel.org.set_app', { module: 'hr', enabled: false }, asMfa(owner));

    const offList = await query<ProjectGoalListResult>(owner, 'projects.goal.list', { includeHrOptions: true });
    expect(offList.hrAvailable).toBe(false);
    expect(offList.hrOkrOptions).toEqual([]);
    expect(offList.goals.find((g) => g.id === companyGoalId)?.hrAlignment).toMatchObject({
      objectiveId: companyObjId,
      keyResultId: companyKrId,
      accessible: false,
      objectiveTitle: null,
    });

    // Unrelated edits and preserved unchanged HR OKR IDs still work while HR is OFF
    const updated = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.update', {
      goalId: companyGoalId,
      title: 'Deliver Platform Core Updated',
      progressMode: 'manual',
      manualProgressPct: '75',
      hrOkrObjectiveId: companyObjId,
      hrOkrKeyResultId: companyKrId,
    });
    expect(updated.goal.computedProgressPct).toBe('75');
    expect(updated.goal.hrOkrObjectiveId).toBe(companyObjId);
    expect(updated.goal.hrOkrKeyResultId).toBe(companyKrId);

    // Pure detach of only hrOkrKeyResultId: null works while HR is OFF, keeping hrOkrObjectiveId
    const krDetached = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.update', {
      goalId: companyGoalId,
      hrOkrKeyResultId: null,
    });
    expect(krDetached.goal.hrOkrObjectiveId).toBe(companyObjId);
    expect(krDetached.goal.hrOkrKeyResultId).toBeNull();

    // Full detach of hrOkrObjectiveId: null while HR is OFF also clears cleanly
    const objDetached = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.update', {
      goalId: companyGoalId,
      hrOkrObjectiveId: null,
    });
    expect(objDetached.goal.hrOkrObjectiveId).toBeNull();
    expect(objDetached.goal.hrOkrKeyResultId).toBeNull();

    const standalone = await exec<ProjectGoalMutateResult>(owner, 'projects.goal.create', {
      title: 'Standalone Goal While HR Off',
    });
    expect(standalone.goal.hrAlignment).toBeNull();
  });
});
