// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 20 (S20-1, #8137): Month-over-month payroll variance workbench DB integration tests.
// Tests tenant/entity isolation (404), non-manager refusal (403), pay + adjustment folding with decimal.js,
// joiner/leaver/reason detection, full-population rollups under filters, auto-baseline fallback, and 200-row cap.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_PAYROLL_VARIANCE_MAX_ROWS,
  zHrPayrollVarianceQuery,
  type HrPayrollVarianceView,
  type HrRunSheet,
  type HrRunWritten,
  type HrWritten,
} from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, type Actor } from '@ludy/kernel-runtime';
import { PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 20 payroll variance workbench (#8137)', () => {
  const dbName = `ludy_test_variance_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let adminPool: pg.Pool;
  let rt: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let defaultEntityId = '';
  let branchEntityId = '';
  let ownerId = '';
  let adminUserId = '';
  let memberId = '';
  let viewerId = '';
  let otherOwnerId = '';

  let salesDeptId = '';
  let opsDeptId = '';

  let runFebId = '';
  let runMarId = '';
  let runAprEmptyId = '';
  let runMayId = '';
  let branchRunId = '';
  let branchNextRunId = '';
  let otherOrgRunId = '';

  let empRaiseId = '';
  let empOtBonusLeaveId = '';
  let empProbationId = '';
  let empLeaverId = '';
  let empNewHireId = '';
  let empRefusedId = '';
  let empUnchangedId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const exec = <O>(
    name: string,
    input: unknown,
    actor: Actor = asUser(ownerId),
    targetOrg = orgId,
  ) => rt.execute<O>(name, input, { actor, orgId: targetOrg, idempotencyKey: randomUUID() });

  const query = <O>(
    name: string,
    input: unknown,
    actor: Actor = asUser(ownerId),
    targetOrg = orgId,
  ) => rt.query<O>(name, input, { actor, orgId: targetOrg });

  const adminRows = async <T extends pg.QueryResultRow>(sqlText: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return (await c.query<T>(sqlText, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function approveRun(targetRunId: string): Promise<void> {
    for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
    try {
      const sheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId: targetRunId });
      await exec<HrRunWritten>(
        'hr.payroll.run.approve',
        { runId: targetRunId, fingerprint: sheet.fingerprint, acceptFlags: true },
        asMfa(ownerId),
      );
    } finally {
      for (const row of PAYROLL_RULES) (row as { status: string }).status = 'commentary';
    }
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

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db = createDb(pool);

    const subjectVault = new SubjectVault(
      new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]).deriveKeys(SUBJECT_WRAP_INFO),
    );

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'variance-test',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID()}@variance.test`,
      name: 'Chu doanh nghiep',
    });
    const created = await createOrg(rt, asUser(ownerId), `Cong ty Variance ${randomUUID().slice(0, 6)}`);
    orgId = created.orgId;

    const entityRows = await adminRows<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
      [orgId],
    );
    defaultEntityId = entityRows[0]!.id;

    const branchCreated = await exec<{ id: string }>('kernel.legal_entity.create', {
      name: 'Chi nhanh Variance',
      kind: 'branch',
      taxCode: null,
      parentId: null,
    });
    branchEntityId = branchCreated.id;

    adminUserId = await upsertIdentity(db, {
      issuer: 'variance-test',
      subject: `admin-${randomUUID()}`,
      email: `admin-${randomUUID()}@variance.test`,
      name: 'Quan tri vien',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'variance-test',
      subject: `member-${randomUUID()}`,
      email: `member-${randomUUID()}@variance.test`,
      name: 'Nhan vien',
    });
    viewerId = await upsertIdentity(db, {
      issuer: 'variance-test',
      subject: `viewer-${randomUUID()}`,
      email: `viewer-${randomUUID()}@variance.test`,
      name: 'Nguoi xem',
    });
    await adminRows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminUserId, memberId, viewerId],
    );

    otherOwnerId = await upsertIdentity(db, {
      issuer: 'variance-test',
      subject: `other-owner-${randomUUID()}`,
      email: `other-owner-${randomUUID()}@variance.test`,
      name: 'Chu org khac',
    });
    const otherCreated = await createOrg(rt, asUser(otherOwnerId), `Cong ty Khac ${randomUUID().slice(0, 6)}`);
    otherOrgId = otherCreated.orgId;

    salesDeptId = (
      await exec<{ departmentId: string }>('hr.department.add', {
        name: 'Kinh doanh',
        code: 'KD',
        payFunction: 'sales',
      })
    ).departmentId;
    opsDeptId = (
      await exec<{ departmentId: string }>('hr.department.add', {
        name: 'Van hanh',
        code: 'VH',
        payFunction: 'admin',
      })
    ).departmentId;

    // Seed employees active in 2026-02
    empRaiseId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Tran Van Tang Luong',
        departmentId: salesDeptId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      })
    ).employeeId as string;

    empOtBonusLeaveId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Le Thi Bien Dong',
        departmentId: opsDeptId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
        },
      })
    ).employeeId as string;

    empProbationId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Pham Van Thu Viec',
        departmentId: opsDeptId,
        employment: {
          effectiveFrom: '2026-01-15',
          contractType: 'fixed_term',
          region: 'I',
          baseWage: '12000000',
          termMonths: 12,
          probationRoleTier: 'college_or_above',
          probationEndOn: '2026-03-15',
          probationWage: '10200000',
        },
      })
    ).employeeId as string;

    empLeaverId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Hoang Van Nghi Viec',
        departmentId: salesDeptId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '14000000',
        },
      })
    ).employeeId as string;

    empUnchangedId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Nguyen Thi On Dinh',
        departmentId: opsDeptId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '16000000',
        },
      })
    ).employeeId as string;

    // Open and approve 2026-02 baseline run
    runFebId = (await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-02' })).runId;
    const febSheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId: runFebId });
    const febProbLine = febSheet.lines.find((l) => l.employeeId === empProbationId)!;
    await exec('hr.payroll.line.inputs.set', {
      lineId: febProbLine.id,
      inputs: { contractTermMonths: 12 },
    });
    await approveRun(runFebId);

    // Prepare 2026-03 changes:
    // 1. Leaver ends on 2026-02-28
    await exec('hr.payroll.employee.end', { employeeId: empLeaverId, endedOn: '2026-02-28' });
    // 2. Raise for empRaiseId (+5,000,000 -> >20% jump)
    await exec('hr.payroll.employment.add', {
      employeeId: empRaiseId,
      effectiveFrom: '2026-03-01',
      contractType: 'indefinite',
      region: 'I',
      baseWage: '22000000',
    });
    // 3. New hire in 2026-03
    empNewHireId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Vu Thi Tuyen Moi',
        departmentId: salesDeptId,
        employment: {
          effectiveFrom: '2026-03-05',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '17000000',
        },
      })
    ).employeeId as string;
    // 4. Fixed-term employee missing contractTermMonths -> refused line in 2026-03
    empRefusedId = (
      await exec<HrWritten>('hr.payroll.employee.add', {
        displayName: 'Dang Van Tu Choi',
        departmentId: opsDeptId,
        employment: {
          effectiveFrom: '2026-03-01',
          contractType: 'fixed_term',
          region: 'I',
          baseWage: '11000000',
        },
      })
    ).employeeId as string;

    // Open 2026-03 draft run
    runMarId = (await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-03' })).runId;
    const marSheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId: runMarId });

    // Set OT, bonus, unpaid leave, and advance on empOtBonusLeaveId
    const otBonusLine = marSheet.lines.find((l) => l.employeeId === empOtBonusLeaveId)!;
    await exec('hr.payroll.line.inputs.set', {
      lineId: otBonusLine.id,
      inputs: {
        overtime: [{ dayKind: 'normal_day', night: false, hours: '10' }],
        bonus: '3000000',
        unpaidLeaveDays: '2',
        advance: '1000000',
      },
    });

    // Add adjustment line on empRaiseId adjusting 2026-02 (+1,000,000 gross, +100,000 PIT -> +900,000 net)
    await exec('hr.payroll.line.adjust', {
      runId: runMarId,
      adjustsRunId: runFebId,
      employeeId: empRaiseId,
      note: 'Truy linh phu cap thang 2',
      gross: '1000000',
      pit: '100000',
    });

    // Create empty 2026-04 run and 2026-05 run to test non-empty auto-baseline preference
    runAprEmptyId = (await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-04' })).runId;
    await adminRows(
      `DELETE FROM ludy_hr.payroll_line WHERE org_id = $1 AND run_id = $2`,
      [orgId, runAprEmptyId],
    );
    runMayId = (await exec<HrRunWritten>('hr.payroll.run.open', { month: '2026-05' })).runId;

    // Branch legal entity runs (both empty) and other org run
    branchRunId = (
      await exec<HrRunWritten>('hr.payroll.run.open', {
        month: '2026-02',
        legalEntityId: branchEntityId,
      })
    ).runId;
    branchNextRunId = (
      await exec<HrRunWritten>('hr.payroll.run.open', {
        month: '2026-03',
        legalEntityId: branchEntityId,
      })
    ).runId;

    otherOrgRunId = (
      await exec<HrRunWritten>(
        'hr.payroll.run.open',
        { month: '2026-02' },
        asUser(otherOwnerId),
        otherOrgId,
      )
    ).runId;
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces cross-tenant 404, cross-legal-entity baseline 404, and non-manager 403', async () => {
    await expect(
      query('hr.payroll.run.variance', { runId: otherOrgRunId }, asUser(ownerId), orgId),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    await expect(
      query(
        'hr.payroll.run.variance',
        { runId: runMarId, baselineRunId: otherOrgRunId },
        asUser(ownerId),
        orgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    await expect(
      query(
        'hr.payroll.run.variance',
        { runId: runMarId, baselineRunId: branchRunId },
        asUser(ownerId),
        orgId,
      ),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    await expect(
      query('hr.payroll.run.variance', { runId: runMarId, baselineRunId: runMarId }, asUser(ownerId), orgId),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    await expect(
      query('hr.payroll.run.variance', { runId: runFebId, baselineRunId: runMarId }, asUser(ownerId), orgId),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_FOUND', status: 404 });

    for (const actorId of [memberId, viewerId]) {
      await expect(
        query('hr.payroll.run.variance', { runId: runMarId }, asUser(actorId), orgId),
      ).rejects.toBeInstanceOf(DomainError);
      await expect(
        query('hr.payroll.run.variance', { runId: runMarId }, asUser(actorId), orgId),
      ).rejects.toMatchObject({ status: 403 });
    }

    expect(() =>
      zHrPayrollVarianceQuery.parse({ runId: runMarId, minNetDeltaPercent: '-5' }),
    ).toThrow();
  });

  it('folds pay + adjustment lines accurately with decimal.js and detects all variance reasons', async () => {
    const res = await query<HrPayrollVarianceView>(
      'hr.payroll.run.variance',
      { runId: runMarId },
      asUser(adminUserId),
      orgId,
    );

    expect(res.run.id).toBe(runMarId);
    expect(res.run.legalEntityId).toBe(defaultEntityId);
    expect(res.run.month).toBe('2026-03');
    expect(res.baselineRun?.id).toBe(runFebId);
    expect(res.baselineRun?.month).toBe('2026-02');
    expect(res.availableBaselines.map((b) => b.id)).toEqual([runFebId]);

    // Verify totals match payroll_run.sheet exactly
    const marSheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId: runMarId });
    const febSheet = await query<HrRunSheet>('hr.payroll.run.sheet', { runId: runFebId });

    expect(money(res.totals.gross.current).equals(money(marSheet.totals.gross))).toBe(true);
    expect(money(res.totals.gross.baseline).equals(money(febSheet.totals.gross))).toBe(true);
    expect(money(res.totals.net.current).equals(money(marSheet.totals.net))).toBe(true);
    expect(money(res.totals.net.baseline).equals(money(febSheet.totals.net))).toBe(true);
    expect(money(res.totals.employerCost.current).equals(money(marSheet.totals.employerCost))).toBe(true);
    expect(money(res.totals.pit.current).equals(money(marSheet.totals.pit))).toBe(true);
    expect(money(res.totals.employeeInsurance.current).equals(money(marSheet.totals.employeeInsurance))).toBe(true);

    // Headcount: Feb had 5, Mar has 6 (1 leaver, 2 joiners: newHire + refused)
    expect(res.headcount.baseline).toBe(5);
    expect(res.headcount.current).toBe(6);
    expect(res.headcount.joiners).toBe(2);
    expect(res.headcount.leavers).toBe(1);
    expect(res.headcount.unchanged).toBe(1);
    expect(res.headcount.flaggedCount).toBe(6);

    // Check raise + adjustment folding
    const raiseRow = res.rows.find((r) => r.employeeId === empRaiseId)!;
    const raiseMarLines = marSheet.lines.filter((l) => l.employeeId === empRaiseId);
    const expectedRaiseMarNet = raiseMarLines.reduce(
      (acc, l) => acc.plus(money(l.figures?.net ?? '0')),
      money(0),
    );
    expect(money(raiseRow.currentNet).equals(expectedRaiseMarNet)).toBe(true);
    expect(raiseRow.reasons).toContain('base_wage_change');
    expect(raiseRow.reasons).toContain('bonus_or_retro');
    expect(raiseRow.reasons).toContain('net_jump_over_20pct');

    // Check OT + bonus + leave + advance
    const otRow = res.rows.find((r) => r.employeeId === empOtBonusLeaveId)!;
    expect(otRow.reasons).toContain('overtime_change');
    expect(otRow.reasons).toContain('bonus_or_retro');
    expect(otRow.reasons).toContain('leave_or_bhxh');
    expect(otRow.reasons).toContain('deduction_or_advance');
    expect(money(otRow.componentDeltas.overtimeAndNight).greaterThan(0)).toBe(true);
    expect(money(otRow.componentDeltas.bonusAndRetro).equals('3000000')).toBe(true);
    expect(money(otRow.componentDeltas.leaveAndBhxhReduction).greaterThan(0)).toBe(true);
    expect(money(otRow.componentDeltas.deductionsAndAdvance).equals('1000000')).toBe(true);

    // Check probation_end, leaver, new_hire, refused_line
    expect(res.rows.find((r) => r.employeeId === empProbationId)?.reasons).toContain('probation_end');
    expect(res.rows.find((r) => r.employeeId === empLeaverId)?.reasons).toEqual(['leaver']);
    expect(res.rows.find((r) => r.employeeId === empNewHireId)?.reasons).toContain('new_hire');
    const refusedRow = res.rows.find((r) => r.employeeId === empRefusedId)!;
    expect(refusedRow.reasons).toContain('new_hire');
    expect(refusedRow.reasons).toContain('refused_line');
    expect(res.rows.find((r) => r.employeeId === empUnchangedId)?.reasons).toEqual([]);
  });

  it('keeps full-population totals/headcount/departments when filtering rows and skips empty prior runs', async () => {
    const full = await query<HrPayrollVarianceView>('hr.payroll.run.variance', { runId: runMarId });
    const filtered = await query<HrPayrollVarianceView>('hr.payroll.run.variance', {
      runId: runMarId,
      departmentId: salesDeptId,
      reason: 'base_wage_change',
      minNetDeltaPercent: '20',
    });

    expect(filtered.totals).toEqual(full.totals);
    expect(filtered.headcount).toEqual(full.headcount);
    expect(filtered.departments).toEqual(full.departments);
    expect(filtered.totalRowCount).toBe(1);
    expect(filtered.rows).toHaveLength(1);
    expect(filtered.rows[0]?.employeeId).toBe(empRaiseId);

    const thresholdOnly = await query<HrPayrollVarianceView>('hr.payroll.run.variance', {
      runId: runMarId,
      minNetDeltaPercent: '20',
    });
    const newHireThresholdRow = thresholdOnly.rows.find((r) => r.employeeId === empNewHireId);
    expect(newHireThresholdRow).toBeDefined();
    expect(newHireThresholdRow?.baselineNet).toBe('0');
    expect(money(newHireThresholdRow!.currentNet).greaterThan(0)).toBe(true);
    expect(newHireThresholdRow?.deltaPercent).toBeNull();
    expect(thresholdOnly.rows.some((r) => r.employeeId === empUnchangedId)).toBe(false);
    expect(thresholdOnly.rows.some((r) => r.employeeId === empRefusedId)).toBe(false);

    // runMayId should auto-select runMarId (skipping empty runAprEmptyId)
    const mayVariance = await query<HrPayrollVarianceView>('hr.payroll.run.variance', { runId: runMayId });
    expect(mayVariance.baselineRun?.id).toBe(runMarId);

    // Zero-baseline run (branchRunId has no earlier runs)
    const zeroBase = await query<HrPayrollVarianceView>('hr.payroll.run.variance', { runId: branchRunId });
    expect(zeroBase.baselineRun).toBeNull();
    expect(zeroBase.availableBaselines).toEqual([]);
    expect(zeroBase.totals.net.baseline).toBe('0');
    expect(zeroBase.totals.net.deltaPercent).toBeNull();

    // Empty-only prior runs: omitting baselineRunId yields baselineRun: null, while availableBaselines lists it and explicit baselineRunId still works
    const emptyPriorOnly = await query<HrPayrollVarianceView>('hr.payroll.run.variance', {
      runId: branchNextRunId,
    });
    expect(emptyPriorOnly.baselineRun).toBeNull();
    expect(emptyPriorOnly.availableBaselines.map((b) => b.id)).toEqual([branchRunId]);

    const explicitEmptyBaseline = await query<HrPayrollVarianceView>('hr.payroll.run.variance', {
      runId: branchNextRunId,
      baselineRunId: branchRunId,
    });
    expect(explicitEmptyBaseline.baselineRun?.id).toBe(branchRunId);
  });

  it('truncates rows to 200 with totalRowCount and truncated metadata when > 200 employees exist', async () => {
    const bulkEntity = await exec<{ id: string }>('kernel.legal_entity.create', {
      name: 'Chi nhanh Bulk 205',
      kind: 'branch',
      taxCode: null,
      parentId: null,
    });
    const bulkRunId = (
      await exec<HrRunWritten>('hr.payroll.run.open', {
        month: '2026-06',
        legalEntityId: bulkEntity.id,
      })
    ).runId;

    const totalPeople = HR_PAYROLL_VARIANCE_MAX_ROWS + 5;
    const empValues: unknown[] = [];
    const empPlaceholders: string[] = [];
    const lineValues: unknown[] = [];
    const linePlaceholders: string[] = [];

    for (let i = 0; i < totalPeople; i += 1) {
      const empId = randomUUID();
      const baseIdx = i * 4;
      empPlaceholders.push(`($${baseIdx + 1}, $${baseIdx + 2}, $${baseIdx + 3}, $${baseIdx + 4})`);
      empValues.push(orgId, empId, bulkEntity.id, `Nhan vien ${String(i + 1).padStart(3, '0')}`);

      const lBase = i * 7;
      const amount = String((i + 1) * 100000);
      linePlaceholders.push(
        `($${lBase + 1}, $${lBase + 2}, $${lBase + 3}, $${lBase + 4}, 'pay', 'calculated', $${lBase + 5}, '0', '0', '0', $${lBase + 6}, '0', $${lBase + 7}, $${lBase + 7})`,
      );
      lineValues.push(orgId, bulkEntity.id, bulkRunId, empId, amount, amount, amount);
    }

    await adminRows(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name)
       VALUES ${empPlaceholders.join(', ')}`,
      empValues,
    );
    await adminRows(
      `INSERT INTO ludy_hr.payroll_line (org_id, legal_entity_id, run_id, employee_id, kind, status, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost)
       VALUES ${linePlaceholders.join(', ')}`,
      lineValues,
    );

    const bulkRes = await query<HrPayrollVarianceView>('hr.payroll.run.variance', { runId: bulkRunId });
    expect(bulkRes.totalRowCount).toBe(totalPeople);
    expect(bulkRes.truncated).toBe(true);
    expect(bulkRes.rows).toHaveLength(HR_PAYROLL_VARIANCE_MAX_ROWS);
    // Highest |deltaNet| first
    expect(money(bulkRes.rows[0]!.deltaNet).equals(String(totalPeople * 100000))).toBe(true);
  });
});
