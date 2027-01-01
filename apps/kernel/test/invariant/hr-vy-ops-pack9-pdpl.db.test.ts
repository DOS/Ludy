// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security and PDPL invariant suite for Vy-to-HR Pack #9
// (`payroll_budget_and_dept_cost_pack`):
// - Cases 1-9 (#14246 / PR #14254): safe aggregates, pre-2026 degradation, complementary
//   k-anonymity suppression (including zero-pay masked departments, unassigned solo paid
//   employees, mixed insurance departments, and diverging budget/cost complement ranks),
//   joint-cell dept x payFunction guards, piece-rate run-rate suppression, per-amount
//   dept x payFunction insurance cell guard, and waged vs actual dept x branch cell guard.
// - Cases 10-12 (#14276 Slice A / PR #14277): hideOffers and solo horizon contributor
//   `cashCliffsSuppressed` oracle neutralization (month-0 offer, month+1 offer, month+1
//   recurring allowance), cost-only solo branch x function suppression with matching
//   `employer_burden_included = false`, and `employer_burden_included` mismatch suppression
//   across departments (Case 12) and isolated branches (Case 12b).
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const MONTH = '2026-10';

suite('invariant: Vy-to-HR Pack #9 PDPL suppression Cases 1-12 (#14285)', () => {
  const dbName = `ludy_inv_hr_vy_p9_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  let owner = '';
  let admin = '';
  let member = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function createBudgetCaseOrg(name: string): Promise<{ orgId: string; entityId: string }> {
    const db = createDb(appPool);
    const caseOwner = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack9-14285',
      subject: `case-owner-${randomUUID()}`,
      email: `case-owner-${randomUUID().slice(0, 8)}@inv-pack9.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')
       ON CONFLICT DO NOTHING`,
      [orgId, owner],
    );
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId };
  }

  async function seedLockedRunWithLines(
    targetOrg: string,
    targetEntity: string,
    runMonth: string,
    lines: Array<{
      employeeId: string;
      employmentId: string;
      gross: string;
      employerInsurance: string;
      unionFee: string;
      employerCost: string;
    }>,
  ): Promise<void> {
    const runId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 22, $5)`,
      [targetOrg, runId, targetEntity, runMonth, owner],
    );
    for (const l of lines) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_line
           (org_id, id, legal_entity_id, run_id, employee_id, employment_id, kind, status,
            gross, employee_insurance, employer_insurance, union_fee,
            taxable_income, pit, net, employer_cost, created_by)
         VALUES
           ($1, $2, $3, $4, $5, $6, 'pay', 'calculated',
            $7::numeric(20,2), 0.00, $8::numeric(20,2), $9::numeric(20,2),
            0.00, 0.00, $7::numeric(20,2), $10::numeric(20,2), $11)`,
        [
          targetOrg,
          randomUUID(),
          targetEntity,
          runId,
          l.employeeId,
          l.employmentId,
          l.gross,
          l.employerInsurance,
          l.unionFee,
          l.employerCost,
          owner,
        ],
      );
    }
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
       SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [targetOrg, runId, owner],
    );
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const text = JSON.stringify(payload);
    for (const secret of secrets) {
      expect(text, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  function expectPack9(
    res: HrVyOpsDispatchResult,
  ): Extract<HrVyOpsDispatchResult['pack'], { kind: 'payroll_budget_and_dept_cost_pack' }> {
    expect(res.pack.kind).toBe('payroll_budget_and_dept_cost_pack');
    if (res.pack.kind !== 'payroll_budget_and_dept_cost_pack') {
      throw new Error(`Expected payroll_budget_and_dept_cost_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  function assertBudgetScopeSuppressed(
    scope: Extract<HrVyOpsDispatchResult['pack'], { kind: 'payroll_budget_and_dept_cost_pack' }>['budgetDepartments'][number],
  ): void {
    expect(scope.suppressed).toBe(true);
    expect(scope.status).toBe('no_budget');
    expect(scope.budgetCap).toBeNull();
    expect(scope.actualPayroll).toBeNull();
    expect(scope.committedOffers).toBeNull();
    expect(scope.plannedHires).toBeNull();
    expect(scope.actualPlusCommitted).toBeNull();
    expect(scope.totalForecast).toBeNull();
    expect(scope.varianceVsActual).toBeNull();
    expect(scope.varianceVsCommitted).toBeNull();
    expect(scope.varianceVsForecast).toBeNull();
    expect(scope.utilizationActualPct).toBeNull();
    expect(scope.utilizationCommittedPct).toBeNull();
    expect(scope.utilizationForecastPct).toBeNull();
  }

  function assertCostAllocationSuppressed(
    alloc: Extract<HrVyOpsDispatchResult['pack'], { kind: 'payroll_budget_and_dept_cost_pack' }>['deptCost']['accountAllocations'][number],
  ): void {
    expect(alloc.suppressed).toBe(true);
    expect(alloc.grossPay).toBeNull();
    expect(alloc.employerInsuranceAndUnion).toBeNull();
    expect(alloc.totalPersonnelCost).toBeNull();
  }

  function assertCostDeptSuppressed(
    dept: Extract<HrVyOpsDispatchResult['pack'], { kind: 'payroll_budget_and_dept_cost_pack' }>['deptCost']['departments'][number],
  ): void {
    expect(dept.suppressed).toBe(true);
    expect(dept.grossPay).toBeNull();
    expect(dept.employerInsurance).toBeNull();
    expect(dept.employerUnionFee).toBeNull();
    expect(dept.employerCost).toBeNull();
    expect(dept.approvedTripExpenses).toBeNull();
    expect(dept.totalPersonnelCost).toBeNull();
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    const db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });

    owner = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack9-14285',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@inv-pack9.test`,
      name: null,
    });
    admin = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack9-14285',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID().slice(0, 8)}@inv-pack9.test`,
      name: null,
    });
    member = await upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack9-14285',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID().slice(0, 8)}@inv-pack9.test`,
      name: null,
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: enforces safe aggregates, member denial, pre-2026 fallback, and PDPL-safe task staging (#14246)', async () => {
    const { orgId: safeOrg, entityId: safeEntity } = await createBudgetCaseOrg('Inv Pack9 Safe Org');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [safeOrg, admin, member],
    );

    const deptAdmin = randomUUID();
    const deptSales = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Secret Admin Dept', 'ADM', 'admin', $4),
         ($1, $5, $3, 'Secret Sales Dept', 'SLS', 'sales', $4)`,
      [safeOrg, deptAdmin, safeEntity, owner, deptSales],
    );

    const empIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const emplIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const secretNames = ['Budget Alice Synthetic', 'Budget Bob Synthetic', 'Budget Carol Synthetic', 'Budget Dave Synthetic'];
    for (let i = 0; i < 4; i += 1) {
      const deptId = i < 2 ? deptAdmin : deptSales;
      const fn = i < 2 ? 'admin' : 'sales';
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'active', $6)`,
        [safeOrg, empIds[i]!, safeEntity, deptId, secretNames[i]!, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, $5, $6)`,
        [safeOrg, emplIds[i]!, safeEntity, empIds[i]!, fn, owner],
      );
    }

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [safeOrg, randomUUID(), safeEntity, MONTH, owner],
    );

    await seedLockedRunWithLines(safeOrg, safeEntity, MONTH, [
      { employeeId: empIds[0]!, employmentId: emplIds[0]!, gross: '20000000.00', employerInsurance: '4000000.00', unionFee: '400000.00', employerCost: '24400000.00' },
      { employeeId: empIds[1]!, employmentId: emplIds[1]!, gross: '20000000.00', employerInsurance: '4000000.00', unionFee: '400000.00', employerCost: '24400000.00' },
      { employeeId: empIds[2]!, employmentId: emplIds[2]!, gross: '25000000.00', employerInsurance: '5000000.00', unionFee: '500000.00', employerCost: '30500000.00' },
      { employeeId: empIds[3]!, employmentId: emplIds[3]!, gross: '25000000.00', employerInsurance: '5000000.00', unionFee: '500000.00', employerCost: '30500000.00' },
    ]);

    await expect(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
        { actor: asUser(member), orgId: safeOrg },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(owner), orgId: safeOrg },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.supportedPacks).toContain('payroll_budget_and_dept_cost_pack');

    const safeRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH, stageTasks: true, language: 'vi' },
      { actor: asUser(admin), orgId: safeOrg, idempotencyKey: `inv-p9-safe-${randomUUID().slice(0, 8)}` },
    );
    const safePack = expectPack9(safeRes);
    expect(safeRes.autoApproved).toBe(0);
    expect(safeRes.autoTerminated).toBe(0);
    expect(safeRes.outboundSendsCreated).toBe(0);
    expect(safeRes.requiresHumanApproval).toBe(true);
    expect(safePack.budgetAvailable).toBe(true);
    expect(safePack.budgetTotalsSuppressed).toBe(false);
    expect(safePack.budgetOrg.status).toBe('over_budget');
    expect(safePack.budgetOrg.actualPayroll).toBe('109800000');
    expect(safePack.budgetOrg.varianceVsActual).toBe('-9800000');
    expect(safePack.deptCost.totalsSuppressed).toBe(false);
    expect(safePack.deptCost.employerCost).toBe('109800000');
    expect(safePack.deptCost.accountAllocations).toHaveLength(2);
    const adminAlloc = safePack.deptCost.accountAllocations.find((a) => a.payFunction === 'admin');
    const salesAlloc = safePack.deptCost.accountAllocations.find((a) => a.payFunction === 'sales');
    expect(adminAlloc).toMatchObject({
      accountCode: 'TT133: 6422 / TT99: 6421',
      employeeCount: 2,
      suppressed: false,
      totalPersonnelCost: '48800000',
    });
    expect(salesAlloc).toMatchObject({
      accountCode: 'TT133: 6421 / TT99: 6411',
      employeeCount: 2,
      suppressed: false,
      totalPersonnelCost: '61000000',
    });
    expect(safePack.budgetDepartments).toHaveLength(2);
    expect(safePack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);

    expect(safeRes.stagedTaskIds).toHaveLength(1);
    const taskRow = (
      await adminPool.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [safeOrg, safeRes.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    assertNoSecrets(
      taskRow,
      ['109800000', '9800000', 'Secret', 'Budget Alice', 'Budget Bob', 'Budget Carol', 'Budget Dave'],
      'Case 1 staged task',
    );
    assertNoSecrets(
      safeRes,
      [...secretNames, 'Secret Admin Dept', 'Secret Sales Dept', ...empIds, deptAdmin, deptSales],
      'Case 1',
    );

    // Pre-2026 month with an active 2025 employment gracefully degrades to budgetAvailable: false.
    const { orgId: preOrg, entityId: preEntity } = await createBudgetCaseOrg('Inv Pack9 Pre2026 Org');
    const preEmp = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Pre2026 Synthetic', 'active', $4)`,
      [preOrg, preEmp, preEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES ($1, $2, $3, $4, '2025-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [preOrg, randomUUID(), preEntity, preEmp, owner],
    );
    const pre2026 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: '2025-12' },
      { actor: asUser(owner), orgId: preOrg, idempotencyKey: `inv-p9-pre-${randomUUID().slice(0, 8)}` },
    );
    const prePack = expectPack9(pre2026);
    expect(prePack.budgetAvailable).toBe(false);
  }, 60_000);

  it('Cases 2-5: enforces k-anonymity complementary suppression across zero-pay, unassigned, mixed-insurance, and diverging ranks (#14246)', async () => {
    // Case 2: >= 2 directly masked departments where only 1 has non-zero pay MUST also mask the
    // visible 2-person department so orgTotal - visible never isolates the solo paid employee.
    const { orgId: compOrg, entityId: compEntity } = await createBudgetCaseOrg('Inv Pack9 Comp Org');
    const cDeptPaid = randomUUID();
    const cDeptZero = randomUUID();
    const cDeptBig = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Solo Paid Dept', 'SP', 'sales', $4),
         ($1, $5, $3, 'Solo Zero Dept', 'SZ', 'admin', $4),
         ($1, $6, $3, 'Team Dept', 'TM', 'admin', $4)`,
      [compOrg, cDeptPaid, compEntity, owner, cDeptZero, cDeptBig],
    );
    const cEmpPaid = randomUUID();
    const cEmpZero = randomUUID();
    const cEmpBig1 = randomUUID();
    const cEmpBig2 = randomUUID();
    const cEmplPaid = randomUUID();
    const cEmplZero = randomUUID();
    const cEmplBig1 = randomUUID();
    const cEmplBig2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Solo Paid Name', 'active', $5),
         ($1, $6, $3, $7, 'Solo Zero Name', 'active', $5),
         ($1, $8, $3, $9, 'Team One Name', 'active', $5),
         ($1, $10, $3, $9, 'Team Two Name', 'active', $5)`,
      [compOrg, cEmpPaid, compEntity, cDeptPaid, owner, cEmpZero, cDeptZero, cEmpBig1, cDeptBig, cEmpBig2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 31234567, 'sales', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 0, 'admin', $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $10, $3, $11, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [compOrg, cEmplPaid, compEntity, cEmpPaid, owner, cEmplZero, cEmpZero, cEmplBig1, cEmpBig1, cEmplBig2, cEmpBig2],
    );
    await seedLockedRunWithLines(compOrg, compEntity, MONTH, [
      { employeeId: cEmpPaid, employmentId: cEmplPaid, gross: '31234567.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '31234567.00' },
      { employeeId: cEmpZero, employmentId: cEmplZero, gross: '0.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '0.00' },
      { employeeId: cEmpBig1, employmentId: cEmplBig1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cEmpBig2, employmentId: cEmplBig2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    // Phase 2a: verify zero-pay complementary suppression strictly BEFORE adding solo trip expense or offer.
    const compPayOnlyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: compOrg, idempotencyKey: `inv-p9-comp-pay-${randomUUID().slice(0, 8)}` },
    );
    const compPayOnlyPack = expectPack9(compPayOnlyRes);
    assertNoSecrets(
      compPayOnlyRes,
      ['31234567', 'Solo Paid Name', 'Solo Zero Name', 'Solo Paid Dept'],
      'Case 2 (pay only)',
    );
    expect(compPayOnlyPack.deptCost.departments).toHaveLength(3);
    for (const d of compPayOnlyPack.deptCost.departments) assertCostDeptSuppressed(d);
    expect(compPayOnlyPack.budgetDepartments).toHaveLength(3);
    for (const d of compPayOnlyPack.budgetDepartments) assertBudgetScopeSuppressed(d);
    expect(compPayOnlyPack.deptCost.accountAllocations).toHaveLength(2);
    for (const a of compPayOnlyPack.deptCost.accountAllocations) assertCostAllocationSuppressed(a);

    // Phase 2b: add 1 solo trip expense and 1 solo committed offer to verify independent suppression flags.
    await adminPool.query(
      `INSERT INTO ludy_hr.staff_expense_claim
         (org_id, id, legal_entity_id, employee_id, department_id, category, expense_on, amount, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'transport_grab', '2026-10-15'::date, 4567890.00, 'approved', $6)`,
      [compOrg, randomUUID(), compEntity, cEmpBig1, cDeptBig, owner],
    );
    const candId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Solo Offer Candidate', 'offer', $4)`,
      [compOrg, candId, compEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Engineer', 28765432.00, '2026-10-20'::date, 'accepted', $5)`,
      [compOrg, randomUUID(), compEntity, candId, owner],
    );

    const compRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: compOrg, idempotencyKey: `inv-p9-comp-${randomUUID().slice(0, 8)}` },
    );
    const compPack = expectPack9(compRes);
    assertNoSecrets(
      compRes,
      ['31234567', '4567890', '28765432', 'Solo Paid Name', 'Solo Zero Name', 'Solo Offer Candidate', 'Solo Paid Dept'],
      'Case 2 (with trip & offer)',
    );
    expect(compPack.deptCost.departments).toHaveLength(3);
    for (const d of compPack.deptCost.departments) assertCostDeptSuppressed(d);
    expect(compPack.budgetDepartments).toHaveLength(3);
    for (const d of compPack.budgetDepartments) assertBudgetScopeSuppressed(d);
    expect(compPack.deptCost.accountAllocations).toHaveLength(2);
    for (const a of compPack.deptCost.accountAllocations) assertCostAllocationSuppressed(a);
    expect(compPack.deptCost.tripExpensesSuppressed).toBe(true);
    expect(compPack.deptCost.approvedTripExpenses).toBeNull();
    expect(compPack.deptCost.totalPersonnelCost).toBeNull();
    expect(compPack.committedOffersSuppressed).toBe(true);
    expect(compPack.budgetOrg.committedOffers).toBeNull();
    expect(compPack.budgetOrg.actualPlusCommitted).toBeNull();
    expect(compPack.budgetOrg.totalForecast).toBeNull();

    // Case 3: Unassigned solo paid employee (omitted from departmentSplits) triggers complementary
    // suppression against a visible 2-person department so orgTotal - visible never leaks unassigned pay.
    const { orgId: unassOrg, entityId: unassEntity } = await createBudgetCaseOrg('Inv Pack9 Unassigned Org');
    const uDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Assigned Dept', 'ASG', 'admin', $4)`,
      [unassOrg, uDept, unassEntity, owner],
    );
    const uSolo = randomUUID();
    const uTeam1 = randomUUID();
    const uTeam2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, NULL, 'Unassigned Solo Name', 'active', $4),
         ($1, $5, $3, $6, 'Assigned One', 'active', $4),
         ($1, $7, $3, $6, 'Assigned Two', 'active', $4)`,
      [unassOrg, uSolo, unassEntity, owner, uTeam1, uDept, uTeam2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 41111222, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $8, $3, $9, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [unassOrg, randomUUID(), unassEntity, uSolo, owner, randomUUID(), uTeam1, randomUUID(), uTeam2],
    );
    const unassRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: unassOrg, idempotencyKey: `inv-p9-unass-${randomUUID().slice(0, 8)}` },
    );
    const unassPack = expectPack9(unassRes);
    assertNoSecrets(unassRes, ['41111222', 'Unassigned Solo Name', uSolo], 'Case 3');
    expect(unassPack.budgetDepartments).toHaveLength(1);
    assertBudgetScopeSuppressed(unassPack.budgetDepartments[0]!);

    // Case 4: 2-person department with 1 insured and 1 uninsured employee MUST be suppressed so
    // employerInsurance / unionFee never expose the insured employee's statutory wage.
    const { orgId: insOrg, entityId: insEntity } = await createBudgetCaseOrg('Inv Pack9 Mixed Ins Org');
    const iDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Mixed Ins Dept', 'MXI', 'admin', $4)`,
      [insOrg, iDept, insEntity, owner],
    );
    const iE1 = randomUUID();
    const iE2 = randomUUID();
    const iL1 = randomUUID();
    const iL2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Insured Solo', 'active', $5),
         ($1, $6, $3, $4, 'Uninsured Peer', 'active', $5)`,
      [insOrg, iE1, insEntity, iDept, owner, iE2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'none', 'I', 20000000, 'admin', $5)`,
      [insOrg, iL1, insEntity, iE1, owner, iL2, iE2],
    );
    await seedLockedRunWithLines(insOrg, insEntity, MONTH, [
      { employeeId: iE1, employmentId: iL1, gross: '20000000.00', employerInsurance: '4321000.00', unionFee: '432100.00', employerCost: '24753100.00' },
      { employeeId: iE2, employmentId: iL2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    const insRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: insOrg, idempotencyKey: `inv-p9-ins-${randomUUID().slice(0, 8)}` },
    );
    const insPack = expectPack9(insRes);
    assertNoSecrets(insRes, ['4321000', '432100', 'Insured Solo'], 'Case 4');
    expect(insPack.deptCost.totalsSuppressed).toBe(true);
    expect(insPack.deptCost.employerInsurance).toBeNull();
    expect(insPack.deptCost.employerUnionFee).toBeNull();
    expect(insPack.deptCost.departments).toHaveLength(1);
    assertCostDeptSuppressed(insPack.deptCost.departments[0]!);

    // Case 5: Diverging budget vs cost complement ranks (shared suppression set) with month-0 offers.
    // D1 and D2 each have 1 month-0 offer (safe together as 2 offer contributors), D4 has 1 employee,
    // so budget directly suppresses {D1, D2, D4} while cost initially suppresses {D4, D1}. Unification
    // must propagate D2 into cost while leaving D3 (60M, 2 emps, 2 offers) visible in both views.
    const { orgId: divOrg, entityId: divEntity } = await createBudgetCaseOrg('Inv Pack9 Div Comp Org');
    const d1 = randomUUID();
    const d2 = randomUUID();
    const d3 = randomUUID();
    const d4 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Div Dept 1', 'D1', 'admin', $4),
         ($1, $5, $3, 'Div Dept 2', 'D2', 'admin', $4),
         ($1, $6, $3, 'Div Dept 3', 'D3', 'admin', $4),
         ($1, $7, $3, 'Div Dept 4', 'D4', 'admin', $4)`,
      [divOrg, d1, divEntity, owner, d2, d3, d4],
    );
    const op1 = randomUUID();
    const op2 = randomUUID();
    const op3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Open D1', 'I', 'open', $5),
         ($1, $6, $3, $7, 'Open D2', 'I', 'open', $5),
         ($1, $8, $3, $9, 'Open D3', 'I', 'open', $5)`,
      [divOrg, op1, divEntity, d1, owner, op2, d2, op3, d3],
    );
    const dEmps: Array<{ id: string; emplId: string; dept: string; gross: string }> = [
      { id: randomUUID(), emplId: randomUUID(), dept: d1, gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d1, gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d2, gross: '25000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d2, gross: '25000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d3, gross: '30000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d3, gross: '30000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: d4, gross: '27654321.00' },
    ];
    for (const e of dEmps) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'Div Synthetic', 'active', $5)`,
        [divOrg, e.id, divEntity, e.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), 'admin', $6)`,
        [divOrg, e.emplId, divEntity, e.id, e.gross, owner],
      );
    }
    await seedLockedRunWithLines(
      divOrg,
      divEntity,
      MONTH,
      dEmps.map((e) => ({
        employeeId: e.id,
        employmentId: e.emplId,
        gross: e.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: e.gross,
      })),
    );
    const c1 = randomUUID();
    const c2 = randomUUID();
    const c3a = randomUUID();
    const c3b = randomUUID();
    for (const cid of [c1, c2, c3a, c3b]) {
      await adminPool.query(
        `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
         VALUES ($1, $2, $3, 'direct', 'Div Candidate', 'offer', $4)`,
        [divOrg, cid, divEntity, owner],
      );
    }
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, opening_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'Eng D1', 19876543.00, '2026-10-20'::date, 'accepted', $6),
         ($1, $7, $3, $8, $9, 'Eng D2', 11111111.00, '2026-10-20'::date, 'accepted', $6),
         ($1, $10, $3, $11, $12, 'Eng D3a', 20000000.00, '2026-10-20'::date, 'accepted', $6),
         ($1, $13, $3, $14, $12, 'Eng D3b', 20000000.00, '2026-10-20'::date, 'accepted', $6)`,
      [divOrg, randomUUID(), divEntity, c1, op1, owner, randomUUID(), c2, op2, randomUUID(), c3a, op3, randomUUID(), c3b],
    );
    const divRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: divOrg, idempotencyKey: `inv-p9-div-${randomUUID().slice(0, 8)}` },
    );
    const divPack = expectPack9(divRes);
    assertNoSecrets(divRes, ['27654321', '19876543', '11111111', 'Div Candidate'], 'Case 5');
    expect(divPack.budgetDepartments).toHaveLength(4);
    expect(divPack.deptCost.departments).toHaveLength(4);
    expect(divPack.suppressedBudgetDepartmentCount).toBe(divPack.deptCost.suppressedDepartmentCount);
    const visibleBudget = divPack.budgetDepartments.filter((d) => !d.suppressed);
    const visibleCost = divPack.deptCost.departments.filter((d) => !d.suppressed);
    expect(visibleBudget.length).toBeGreaterThanOrEqual(1);
    // Distinct dept totals (D1=40M, D2=50M, D3=60M, D4=27.654321M) prove BOTH views expose the exact same department set.
    expect(visibleBudget.map((d) => d.actualPayroll).sort()).toEqual(
      visibleCost.map((d) => d.employerCost).sort(),
    );
    for (const d of divPack.budgetDepartments.filter((x) => x.suppressed)) assertBudgetScopeSuppressed(d);
    for (const d of divPack.deptCost.departments.filter((x) => x.suppressed)) assertCostDeptSuppressed(d);
  }, 60_000);

  it('Cases 6-9: enforces joint-cell, piece-rate, insurance-cell, and dept x branch guards (#14246)', async () => {
    // Case 6: Visible departments alongside suppressed sales function (bidirectional joint-cell guard).
    const { orgId: jfOrg, entityId: jfEntity } = await createBudgetCaseOrg('Inv Pack9 Joint Cell Org');
    const jx = randomUUID();
    const jy = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Joint X', 'JX', 'admin', $4),
         ($1, $5, $3, 'Joint Y', 'JY', 'production', $4)`,
      [jfOrg, jx, jfEntity, owner, jy],
    );
    const jRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'sales', gross: '33445566.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jx, fn: 'admin', gross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jy, fn: 'production', gross: '22000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: jy, fn: 'production', gross: '22000000.00' },
    ];
    for (const r of jRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'Joint Synthetic', 'active', $5)`,
        [jfOrg, r.id, jfEntity, r.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [jfOrg, r.emplId, jfEntity, r.id, r.gross, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      jfOrg,
      jfEntity,
      MONTH,
      jRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.gross,
      })),
    );
    const jfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: jfOrg, idempotencyKey: `inv-p9-jf-${randomUUID().slice(0, 8)}` },
    );
    const jfPack = expectPack9(jfRes);
    assertNoSecrets(jfRes, ['33445566'], 'Case 6');
    expect(jfPack.deptCost.departments).toHaveLength(2);
    expect(jfPack.deptCost.departments.every((d) => !d.suppressed)).toBe(true);
    expect(jfPack.budgetDepartments).toHaveLength(2);
    expect(jfPack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);
    expect(jfPack.deptCost.accountAllocations).toHaveLength(3);
    for (const a of jfPack.deptCost.accountAllocations) assertCostAllocationSuppressed(a);

    // Case 7: Piece-rate employee with base_wage=0 and no locked piece pay + 1 monthly employee
    // (no payroll run): run-rate MUST suppress the dept and org budgetCap so the monthly wage never leaks.
    const { orgId: prOrg, entityId: prEntity } = await createBudgetCaseOrg('Inv Pack9 Piece Rate Org');
    const prDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Piece Dept', 'PRD', 'production', $4)`,
      [prOrg, prDept, prEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 30000000.00, true, 'active', $5)`,
      [prOrg, randomUUID(), prEntity, MONTH, owner],
    );
    const prMonthly = randomUUID();
    const prPiece = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Monthly Solo', 'active', $5),
         ($1, $6, $3, $4, 'New Piece Worker', 'active', $5)`,
      [prOrg, prMonthly, prEntity, prDept, owner, prPiece],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, pay_basis, base_wage, piece_rate, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 'monthly', 22334455, NULL, 'production', $5),
         ($1, $6, $3, $7, '2026-10-01'::date, 'indefinite', 'I', 'piece_rate', 0, 50000, 'production', $5)`,
      [prOrg, randomUUID(), prEntity, prMonthly, owner, randomUUID(), prPiece],
    );
    const prRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: prOrg, idempotencyKey: `inv-p9-pr-${randomUUID().slice(0, 8)}` },
    );
    const prPack = expectPack9(prRes);
    assertNoSecrets(prRes, ['22334455'], 'Case 7');
    expect(prPack.budgetTotalsSuppressed).toBe(true);
    expect(prPack.budgetOrg.budgetCap).toBeNull();
    expect(prPack.budgetOrg.status).toBe('no_budget');
    expect(prPack.overBudgetScopeCount).toBe(0);
    expect(prPack.nearCapScopeCount).toBe(0);
    expect(prPack.budgetDepartments).toHaveLength(1);
    assertBudgetScopeSuppressed(prPack.budgetDepartments[0]!);

    // Case 8: Per-amount dept x payFunction solo-cell guard (insurance leak when every partition has >= 2 contributors).
    const { orgId: insCellOrg, entityId: insCellEntity } = await createBudgetCaseOrg('Inv Pack9 DeptFn Ins Org');
    const icX = randomUUID();
    const icY = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'IC X', 'ICX', 'admin', $4),
         ($1, $5, $3, 'IC Y', 'ICY', 'sales', $4)`,
      [insCellOrg, icX, insCellEntity, owner, icY],
    );
    const icRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'sales', gross: '20000000.00', ins: '4455667.00', union: '445566.00', cost: '24901233.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'sales', gross: '20000000.00', ins: '0.00', union: '0.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'admin', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icX, fn: 'admin', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icY, fn: 'sales', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: icY, fn: 'sales', gross: '20000000.00', ins: '4000000.00', union: '400000.00', cost: '24400000.00' },
    ];
    for (const r of icRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'IC Synthetic', 'active', $5)`,
        [insCellOrg, r.id, insCellEntity, r.dept, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [insCellOrg, r.emplId, insCellEntity, r.id, r.gross, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      insCellOrg,
      insCellEntity,
      MONTH,
      icRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: r.ins,
        unionFee: r.union,
        employerCost: r.cost,
      })),
    );
    const icRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: insCellOrg, idempotencyKey: `inv-p9-ic-${randomUUID().slice(0, 8)}` },
    );
    const icPack = expectPack9(icRes);
    assertNoSecrets(icRes, ['4455667', '445566'], 'Case 8');
    expect(icPack.deptCost.accountAllocations).toHaveLength(2);
    for (const a of icPack.deptCost.accountAllocations) assertCostAllocationSuppressed(a);

    // Case 9: Separate waged vs actual dept x branch cell guard (locked run, zero-pay colleague in shared cell).
    const { orgId: brOrg, entityId: brEntity } = await createBudgetCaseOrg('Inv Pack9 DeptBranch Org');
    const bx = randomUUID();
    const by = randomUUID();
    const bp = randomUUID();
    const bq = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Br X', 'BX', 'admin', $4),
         ($1, $5, $3, 'Br Y', 'BY', 'admin', $4)`,
      [brOrg, bx, brEntity, owner, by],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'Loc P', 'LP', $4),
         ($1, $5, $3, 'Loc Q', 'LQ', $4)`,
      [brOrg, bp, brEntity, owner, bq],
    );
    const brRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bp, wage: '29876543.00', runGross: '29876543.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bp, wage: '20000000.00', runGross: '0.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bq, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: bx, loc: bq, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: by, loc: bp, wage: '20000000.00', runGross: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: by, loc: bp, wage: '20000000.00', runGross: '20000000.00' },
    ];
    for (const r of brRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'Br Synthetic', 'active', $6)`,
        [brOrg, r.id, brEntity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), 'admin', $6)`,
        [brOrg, r.emplId, brEntity, r.id, r.wage, owner],
      );
    }
    await seedLockedRunWithLines(
      brOrg,
      brEntity,
      MONTH,
      brRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.runGross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.runGross,
      })),
    );
    const brRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: brOrg, idempotencyKey: `inv-p9-br-${randomUUID().slice(0, 8)}` },
    );
    const brPack = expectPack9(brRes);
    assertNoSecrets(brRes, ['29876543'], 'Case 9');
    expect(brPack.budgetBranches).toHaveLength(2);
    for (const b of brPack.budgetBranches) assertBudgetScopeSuppressed(b);
  }, 60_000);

  it('Cases 10-12: neutralizes cashCliffsSuppressed oracle and enforces cost-only branch x fn and burden-mismatch suppression (#14276)', async () => {
    // Case 10: hideOffers (committedOffersSuppressed = true with budgetTotalsSuppressed = false)
    // neutralizes cashCliffCount60d and cashCliffReasons to close the 10% cap binary-search oracle.
    const { orgId: cliffOrg, entityId: cliffEntity } = await createBudgetCaseOrg('Inv Pack9 Cliff Oracle Org');
    const clDept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Cliff Dept', 'CLF', 'admin', $4)`,
      [cliffOrg, clDept, cliffEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, MONTH, owner],
    );
    const clEmp1 = randomUUID();
    const clEmp2 = randomUUID();
    const clEmpl1 = randomUUID();
    const clEmpl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Cliff One', 'active', $5),
         ($1, $6, $3, $4, 'Cliff Two', 'active', $5)`,
      [cliffOrg, clEmp1, cliffEntity, clDept, owner, clEmp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cliffOrg, clEmpl1, cliffEntity, clEmp1, owner, clEmpl2, clEmp2],
    );
    await seedLockedRunWithLines(cliffOrg, cliffEntity, MONTH, [
      { employeeId: clEmp1, employmentId: clEmpl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: clEmp2, employmentId: clEmpl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    const clCand = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Cliff Candidate', 'offer', $4)`,
      [cliffOrg, clCand, cliffEntity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Cliff Role', 30000000.00, '2026-10-05'::date, 'accepted', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, clCand, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.headcount_budget_line
         (org_id, id, legal_entity_id, fiscal_year, scope_type, role_title, approved_headcount, planned_monthly_gross_vnd, planned_start_month, status, created_by)
       VALUES ($1, $2, $3, 2026, 'org', 'Planned Cliff Engineer', 4, 50000000.00, $4, 'active', $5)`,
      [cliffOrg, randomUUID(), cliffEntity, MONTH, owner],
    );
    const clRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH, language: 'vi' },
      { actor: asUser(owner), orgId: cliffOrg, idempotencyKey: `inv-p9-cliff-${randomUUID().slice(0, 8)}` },
    );
    const clPack = expectPack9(clRes);
    assertNoSecrets(clRes, ['30000000', 'Cliff Candidate', 'Planned Cliff Engineer'], 'Case 10');
    expect(clPack.budgetTotalsSuppressed).toBe(false);
    expect(clPack.committedOffersSuppressed).toBe(true);
    expect(clPack.cashCliffsSuppressed).toBe(true);
    expect(clPack.budgetOrg.status).toBe('no_budget');
    expect(clPack.cashCliffCount60d).toBe(0);
    expect(clPack.cashCliffReasons).toEqual([]);
    expect(clRes.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');
    expect(clRes.summaryEn).toContain('60d cash cliffs: suppressed (PDPL)');
    expect(clRes.summaryVi).not.toContain('0 mốc đột biến');

    // Case 10b: Solo committed offer starting in month +1 (2026-11-05) leaves month-0 hideOffers false,
    // yet horizon-wide cliff suppression MUST still set cashCliffsSuppressed = true and stage a neutral task.
    const { orgId: cl2Org, entityId: cl2Entity } = await createBudgetCaseOrg('Inv Pack9 Future Cliff Org');
    const cl2Dept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Future Cliff Dept', 'FCL', 'admin', $4)`,
      [cl2Org, cl2Dept, cl2Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cl2Org, randomUUID(), cl2Entity, MONTH, owner],
    );
    const cl2Emp1 = randomUUID();
    const cl2Emp2 = randomUUID();
    const cl2Empl1 = randomUUID();
    const cl2Empl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Future Cliff One', 'active', $5),
         ($1, $6, $3, $4, 'Future Cliff Two', 'active', $5)`,
      [cl2Org, cl2Emp1, cl2Entity, cl2Dept, owner, cl2Emp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cl2Org, cl2Empl1, cl2Entity, cl2Emp1, owner, cl2Empl2, cl2Emp2],
    );
    await seedLockedRunWithLines(cl2Org, cl2Entity, MONTH, [
      { employeeId: cl2Emp1, employmentId: cl2Empl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cl2Emp2, employmentId: cl2Empl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    const cl2Cand = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, source, display_name, stage, created_by)
       VALUES ($1, $2, $3, 'direct', 'Future Cliff Candidate', 'offer', $4)`,
      [cl2Org, cl2Cand, cl2Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer (org_id, id, legal_entity_id, candidate_id, job_title, offered_base_wage, start_on, status, created_by)
       VALUES ($1, $2, $3, $4, 'Future Cliff Role', 30000000.00, '2026-11-05'::date, 'accepted', $5)`,
      [cl2Org, randomUUID(), cl2Entity, cl2Cand, owner],
    );
    const cl2Res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH, stageTasks: true, language: 'vi' },
      { actor: asUser(owner), orgId: cl2Org, idempotencyKey: `inv-p9-cliff2-${randomUUID().slice(0, 8)}` },
    );
    const cl2Pack = expectPack9(cl2Res);
    assertNoSecrets(cl2Res, ['30000000', 'Future Cliff Candidate'], 'Case 10b');
    expect(cl2Pack.budgetTotalsSuppressed).toBe(false);
    expect(cl2Pack.committedOffersSuppressed).toBe(false);
    expect(cl2Pack.cashCliffsSuppressed).toBe(true);
    expect(cl2Pack.cashCliffCount60d).toBe(0);
    expect(cl2Pack.cashCliffReasons).toEqual([]);
    expect(cl2Res.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');
    expect(cl2Res.summaryEn).toContain('60d cash cliffs: suppressed (PDPL)');
    expect(cl2Res.summaryVi).not.toContain('0 mốc đột biến');
    expect(cl2Res.stagedTaskIds).toHaveLength(1);
    const cl2Task = (
      await adminPool.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
        [cl2Org, cl2Res.stagedTaskIds[0]!],
      )
    ).rows[0]!;
    assertNoSecrets(cl2Task, ['30000000', 'Future Cliff Candidate', 'Future Cliff Role'], 'Case 10b staged task');

    // Case 10c: Solo recurring allowance starting in month +1 (2026-11-01) with zero offers and no
    // headcount change MUST still suppress 60-day cash cliffs via person-keyed scheduledRaises.
    const { orgId: cl3Org, entityId: cl3Entity } = await createBudgetCaseOrg('Inv Pack9 Allow Cliff Org');
    const cl3Dept = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES ($1, $2, $3, 'Allowance Cliff Dept', 'ACL', 'admin', $4)`,
      [cl3Org, cl3Dept, cl3Entity, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 100000000.00, true, 'active', $5)`,
      [cl3Org, randomUUID(), cl3Entity, MONTH, owner],
    );
    const cl3Emp1 = randomUUID();
    const cl3Emp2 = randomUUID();
    const cl3Empl1 = randomUUID();
    const cl3Empl2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, display_name, status, created_by)
       VALUES
         ($1, $2, $3, $4, 'Allowance One', 'active', $5),
         ($1, $6, $3, $4, 'Allowance Two', 'active', $5)`,
      [cl3Org, cl3Emp1, cl3Entity, cl3Dept, owner, cl3Emp2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employment
         (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5),
         ($1, $6, $3, $7, '2026-01-01'::date, 'indefinite', 'I', 20000000, 'admin', $5)`,
      [cl3Org, cl3Empl1, cl3Entity, cl3Emp1, owner, cl3Empl2, cl3Emp2],
    );
    await seedLockedRunWithLines(cl3Org, cl3Entity, MONTH, [
      { employeeId: cl3Emp1, employmentId: cl3Empl1, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
      { employeeId: cl3Emp2, employmentId: cl3Empl2, gross: '20000000.00', employerInsurance: '0.00', unionFee: '0.00', employerCost: '20000000.00' },
    ]);
    await adminPool.query(
      `INSERT INTO ludy_hr.recurring_allowance
         (org_id, id, legal_entity_id, employee_id, code, label, amount, tax_exempt_amount, named_in_contract, active, effective_from, created_by)
       VALUES ($1, $2, $3, $4, 'responsibility', 'Future Resp Allow', 12000000.00, 0.00, true, true, '2026-11-01'::date, $5)`,
      [cl3Org, randomUUID(), cl3Entity, cl3Emp1, owner],
    );
    const cl3Res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH, language: 'vi' },
      { actor: asUser(owner), orgId: cl3Org, idempotencyKey: `inv-p9-cliff3-${randomUUID().slice(0, 8)}` },
    );
    const cl3Pack = expectPack9(cl3Res);
    assertNoSecrets(cl3Res, ['12000000', 'Future Resp Allow'], 'Case 10c');
    expect(cl3Pack.budgetTotalsSuppressed).toBe(false);
    expect(cl3Pack.committedOffersSuppressed).toBe(false);
    expect(cl3Pack.cashCliffsSuppressed).toBe(true);
    expect(cl3Pack.cashCliffCount60d).toBe(0);
    expect(cl3Pack.cashCliffReasons).toEqual([]);
    expect(cl3Res.summaryVi).toContain('mốc đột biến dòng tiền 60 ngày: ẩn (PDPL)');

    // Case 11: Solo cost-only employee (gross = 0, employer_cost != 0) with employer_burden_included = false
    // across ALL scopes must still register in locsByEmp so hasSoloBudgetBranchCostFnCell suppresses budgetBranches.
    const { orgId: coOrg, entityId: coEntity } = await createBudgetCaseOrg('Inv Pack9 CostOnly BrFn Org');
    const coX = randomUUID();
    const coY = randomUUID();
    const coP = randomUUID();
    const coQ = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'CO X', 'COX', 'admin', $4),
         ($1, $5, $3, 'CO Y', 'COY', 'admin', $4)`,
      [coOrg, coX, coEntity, owner, coY],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'CO P', 'COP', $4),
         ($1, $5, $3, 'CO Q', 'COQ', $4)`,
      [coOrg, coP, coEntity, owner, coQ],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, department_id, work_location_id, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES
         ($1, $2, $3, 2026, $4, 'org', NULL, NULL, 500000000.00, false, 'active', $5),
         ($1, $6, $3, 2026, $4, 'department', $7, NULL, 300000000.00, false, 'active', $5),
         ($1, $8, $3, 2026, $4, 'department', $9, NULL, 300000000.00, false, 'active', $5),
         ($1, $10, $3, 2026, $4, 'work_location', NULL, $11, 300000000.00, false, 'active', $5),
         ($1, $12, $3, 2026, $4, 'work_location', NULL, $13, 300000000.00, false, 'active', $5)`,
      [coOrg, randomUUID(), coEntity, MONTH, owner, randomUUID(), coX, randomUUID(), coY, randomUUID(), coP, randomUUID(), coQ],
    );
    const coRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'sales', wage: '0.00', gross: '0.00', cost: '35555666.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'sales', wage: '0.00', gross: '0.00', cost: '36666777.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coX, loc: coQ, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coP, fn: 'admin', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coQ, fn: 'sales', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
      { id: randomUUID(), emplId: randomUUID(), dept: coY, loc: coQ, fn: 'sales', wage: '20000000.00', gross: '20000000.00', cost: '20000000.00' },
    ];
    for (const r of coRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'CO Synthetic', 'active', $6)`,
        [coOrg, r.id, coEntity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', $5::numeric(20,2), $6, $7)`,
        [coOrg, r.emplId, coEntity, r.id, r.wage, r.fn, owner],
      );
    }
    await seedLockedRunWithLines(
      coOrg,
      coEntity,
      MONTH,
      coRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: r.gross,
        employerInsurance: '0.00',
        unionFee: '0.00',
        employerCost: r.cost,
      })),
    );
    const coRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: coOrg, idempotencyKey: `inv-p9-co-${randomUUID().slice(0, 8)}` },
    );
    const coPack = expectPack9(coRes);
    assertNoSecrets(coRes, ['35555666', '36666777'], 'Case 11');
    expect(coPack.budgetDepartments).toHaveLength(2);
    expect(coPack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);
    expect(coPack.deptCost.accountAllocations).toHaveLength(2);
    expect(coPack.deptCost.accountAllocations.every((a) => !a.suppressed)).toBe(true);
    expect(coPack.budgetBranches).toHaveLength(2);
    for (const b of coPack.budgetBranches) assertBudgetScopeSuppressed(b);

    // Case 12: employer_burden_included mismatch (org = false, dept & branch plans omitted -> default true)
    // suppresses budgetDepartments and budgetBranches so (org - scope) cannot isolate employer burden.
    const { orgId: bmOrg, entityId: bmEntity } = await createBudgetCaseOrg('Inv Pack9 Burden Mismatch Org');
    const bmD1 = randomUUID();
    const bmD2 = randomUUID();
    const bmL1 = randomUUID();
    const bmL2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'BM D1', 'BMD1', 'admin', $4),
         ($1, $5, $3, 'BM D2', 'BMD2', 'admin', $4)`,
      [bmOrg, bmD1, bmEntity, owner, bmD2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'BM L1', 'BML1', $4),
         ($1, $5, $3, 'BM L2', 'BML2', $4)`,
      [bmOrg, bmL1, bmEntity, owner, bmL2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES ($1, $2, $3, 2026, $4, 'org', 200000000.00, false, 'active', $5)`,
      [bmOrg, randomUUID(), bmEntity, MONTH, owner],
    );
    const bmRows = [
      { id: randomUUID(), emplId: randomUUID(), dept: bmD1, loc: bmL1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD1, loc: bmL1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD2, loc: bmL2 },
      { id: randomUUID(), emplId: randomUUID(), dept: bmD2, loc: bmL2 },
    ];
    for (const r of bmRows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'BM Synthetic', 'active', $6)`,
        [bmOrg, r.id, bmEntity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000.00, 'admin', $5)`,
        [bmOrg, r.emplId, bmEntity, r.id, owner],
      );
    }
    await seedLockedRunWithLines(
      bmOrg,
      bmEntity,
      MONTH,
      bmRows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: '20000000.00',
        employerInsurance: '4000000.00',
        unionFee: '400000.00',
        employerCost: '24400000.00',
      })),
    );
    const bmRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: bmOrg, idempotencyKey: `inv-p9-bm-${randomUUID().slice(0, 8)}` },
    );
    const bmPack = expectPack9(bmRes);
    expect(bmPack.budgetDepartments).toHaveLength(2);
    for (const d of bmPack.budgetDepartments) assertBudgetScopeSuppressed(d);
    expect(bmPack.budgetBranches).toHaveLength(2);
    for (const b of bmPack.budgetBranches) assertBudgetScopeSuppressed(b);

    // Case 12b: Isolate branchHasBurdenMismatch independently of deptHasBurdenMismatch:
    // org = false, explicit dept plans = false (match org), branch plans omitted (default true).
    const { orgId: bm2Org, entityId: bm2Entity } = await createBudgetCaseOrg('Inv Pack9 Branch Burden Mismatch Org');
    const bm2D1 = randomUUID();
    const bm2D2 = randomUUID();
    const bm2L1 = randomUUID();
    const bm2L2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'BM2 D1', 'BM2D1', 'admin', $4),
         ($1, $5, $3, 'BM2 D2', 'BM2D2', 'admin', $4)`,
      [bm2Org, bm2D1, bm2Entity, owner, bm2D2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, name, code, created_by)
       VALUES
         ($1, $2, $3, 'BM2 L1', 'BM2L1', $4),
         ($1, $5, $3, 'BM2 L2', 'BM2L2', $4)`,
      [bm2Org, bm2L1, bm2Entity, owner, bm2L2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_budget_plan
         (org_id, id, legal_entity_id, fiscal_year, period_month, scope_type, department_id, work_location_id, payroll_cap_vnd, employer_burden_included, status, created_by)
       VALUES
         ($1, $2, $3, 2026, $4, 'org', NULL, NULL, 200000000.00, false, 'active', $5),
         ($1, $6, $3, 2026, $4, 'department', $7, NULL, 100000000.00, false, 'active', $5),
         ($1, $8, $3, 2026, $4, 'department', $9, NULL, 100000000.00, false, 'active', $5)`,
      [bm2Org, randomUUID(), bm2Entity, MONTH, owner, randomUUID(), bm2D1, randomUUID(), bm2D2],
    );
    const bm2Rows = [
      { id: randomUUID(), emplId: randomUUID(), dept: bm2D1, loc: bm2L1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bm2D1, loc: bm2L1 },
      { id: randomUUID(), emplId: randomUUID(), dept: bm2D2, loc: bm2L2 },
      { id: randomUUID(), emplId: randomUUID(), dept: bm2D2, loc: bm2L2 },
    ];
    for (const r of bm2Rows) {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, department_id, home_location_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, $5, 'BM2 Synthetic', 'active', $6)`,
        [bm2Org, r.id, bm2Entity, r.dept, r.loc, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment
           (org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region, base_wage, pay_function, created_by)
         VALUES ($1, $2, $3, $4, '2026-01-01'::date, 'indefinite', 'I', 20000000.00, 'admin', $5)`,
        [bm2Org, r.emplId, bm2Entity, r.id, owner],
      );
    }
    await seedLockedRunWithLines(
      bm2Org,
      bm2Entity,
      MONTH,
      bm2Rows.map((r) => ({
        employeeId: r.id,
        employmentId: r.emplId,
        gross: '20000000.00',
        employerInsurance: '4000000.00',
        unionFee: '400000.00',
        employerCost: '24400000.00',
      })),
    );
    const bm2Res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'payroll_budget_and_dept_cost_pack', month: MONTH },
      { actor: asUser(owner), orgId: bm2Org, idempotencyKey: `inv-p9-bm2-${randomUUID().slice(0, 8)}` },
    );
    const bm2Pack = expectPack9(bm2Res);
    expect(bm2Pack.budgetDepartments).toHaveLength(2);
    expect(bm2Pack.budgetDepartments.every((d) => !d.suppressed)).toBe(true);
    expect(bm2Pack.budgetBranches).toHaveLength(2);
    for (const b of bm2Pack.budgetBranches) assertBudgetScopeSuppressed(b);
  }, 60_000);
});
