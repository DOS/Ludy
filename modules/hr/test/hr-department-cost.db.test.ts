// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 14C (S14-3, #6973) tests:
// 1. Unit tests for month-range validation, decimal.js payroll line breakdown extraction,
//    TT133/TT99 function mapping, and formula-safe 2-sheet ExcelJS workbook inspection.
// 2. Full PG17 DB integration tests for locked-only default vs includeDraftRuns, multi-department +
//    unassigned employees, approved/reimbursed trip expenses (zero double-counting), TT133/TT99 split,
//    legal-entity & cross-org isolation, non-manager 403 refusal, and audited .xlsx export.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrDepartmentCostAsk,
  zHrDepartmentCostExportAsk,
  type HrDepartmentCostExportResult,
  type HrDepartmentCostResult,
  type HrDepartmentWritten,
  type HrRunSheet,
  type HrRunWritten,
  type HrSelfTripSubmitResult,
  type HrTripActionResult,
  type HrTripExpenseActionResult,
  type HrWritten,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { Decimal, PAYROLL_RULES, money, toMoney } from '@ludy/l10n-vn';
import {
  buildDepartmentCostWorkbook,
  departmentCostExportCommand,
  departmentCostSummaryQuery,
  extractPayrollLineCostComponents,
  hrCommands,
  hrManifest,
  hrQueries,
  inspectDepartmentCostWorkbook,
} from '../src/index.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

const setRuleStatus = (status: 'confirmed' | 'commentary') => {
  for (const row of PAYROLL_RULES) (row as { status: string }).status = status;
};

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

describe('HR Stage 14C Department Cost pure unit tests (#6973)', () => {
  it('registers summary query and export command with kernel.legal_entity audit target', () => {
    expect(hrQueries.some((q) => q.name === 'hr.payroll.department_cost.summary')).toBe(true);
    expect(hrCommands.some((c) => c.name === 'hr.payroll.department_cost.export')).toBe(true);

    const entityId = '00000000-0000-7000-8000-000000000601';
    expect(departmentCostSummaryQuery.target?.({ fromMonth: '2026-10', legalEntityId: entityId })).toEqual({
      type: 'kernel.legal_entity',
      id: entityId,
    });
    expect(
      departmentCostExportCommand.target?.({ fromMonth: '2026-10', legalEntityId: entityId, lang: 'vi' }),
    ).toEqual({
      type: 'kernel.legal_entity',
      id: entityId,
    });
  });

  it('validates fromMonth <= toMonth and max 12-month span', () => {
    expect(zHrDepartmentCostAsk.parse({ fromMonth: '2026-01', toMonth: '2026-12' }).includeDraftRuns).toBe(false);
    expect(zHrDepartmentCostExportAsk.parse({ fromMonth: '2026-10' }).lang).toBe('vi');

    expect(() => zHrDepartmentCostAsk.parse({ fromMonth: '2026-10', toMonth: '2026-09' })).toThrow();
    expect(() => zHrDepartmentCostAsk.parse({ fromMonth: '2026-01', toMonth: '2027-01' })).toThrow();
    expect(() => zHrDepartmentCostExportAsk.parse({ fromMonth: '2026-01', toMonth: '2027-01' })).toThrow();
  });

  it('reconciles payroll line cost components to exact decimal.js gross and employer cost', () => {
    const payLine = extractPayrollLineCostComponents({
      kind: 'pay',
      gross: '23730000.75',
      employer_insurance: '4300000.25',
      union_fee: '400000.00',
      employer_cost: '28430001.00',
      inputs: { bonus: '1000000', retroPay: '300000', kpiCommission: '500000' },
      breakdown: {
        pay: {
          baseWage: '20000000.25',
          allowances: [
            { label: 'Ăn trưa', paid: '730000' },
            { label: 'Điện thoại', paid: '200000.50' },
          ],
          overtime: [{ dayKind: 'normal_day', night: false, hours: '4', multiple: '1.5', pay: '500000', exempt: '166667' }],
          bonus: '1000000',
          retroPay: '300000',
          kpiCommission: '500000',
          otherRegularPay: '200000',
        },
      },
    });

    expect(toMoney(payLine.baseAndWorkPay)).toBe('20000000.25');
    expect(toMoney(payLine.allowances)).toBe('930000.5');
    expect(toMoney(payLine.overtimePay)).toBe('500000');
    expect(toMoney(payLine.bonusesAndCommissions)).toBe('1500000');
    expect(toMoney(payLine.otherGrossPay)).toBe('800000');
    const summedGross = payLine.baseAndWorkPay
      .plus(payLine.allowances)
      .plus(payLine.overtimePay)
      .plus(payLine.bonusesAndCommissions)
      .plus(payLine.otherGrossPay);
    expect(summedGross.equals(payLine.grossPay)).toBe(true);
    expect(
      payLine.grossPay.plus(payLine.employerSocialInsurance).plus(payLine.employerUnionFee).equals(payLine.employerCost),
    ).toBe(true);

    const adjLine = extractPayrollLineCostComponents({
      kind: 'adjustment',
      gross: '-250000.50',
      employer_insurance: '-53750.00',
      union_fee: '-5000.00',
      employer_cost: '-308750.50',
      inputs: {},
      breakdown: null,
    });
    expect(toMoney(adjLine.otherGrossPay)).toBe('-250000.5');
    expect(toMoney(adjLine.employerCost)).toBe('-308750.5');

    // Numeric JSON fields (when parsed as JS numbers rather than strings) still convert safely via Decimal.
    const numericJsonLine = extractPayrollLineCostComponents({
      kind: 'pay',
      gross: '22000000',
      employer_insurance: '4300000',
      union_fee: '400000',
      employer_cost: '26700000',
      inputs: { bonus: 500000, retroPay: 200000, kpiCommission: 300000 },
      breakdown: {
        pay: {
          baseWage: 20000000,
          allowances: [{ label: 'Ăn trưa', paid: 1000000 }],
          overtime: [],
          bonus: 1000000,
        },
      },
    });
    expect(toMoney(numericJsonLine.baseAndWorkPay)).toBe('20000000');
    expect(toMoney(numericJsonLine.allowances)).toBe('1000000');
    expect(toMoney(numericJsonLine.bonusesAndCommissions)).toBe('800000'); // 500k regular bonus + 300k KPI
    expect(toMoney(numericJsonLine.otherGrossPay)).toBe('200000'); // 200k retro remainder
  });

  it('builds a formula-safe 2-sheet ExcelJS workbook and neutralizes formula-prefixed names', async () => {
    const sample: HrDepartmentCostResult = {
      legalEntityId: '00000000-0000-7000-8000-000000000601',
      fromMonth: '2026-09',
      toMonth: '2026-10',
      includeDraftRuns: false,
      includedRunStatuses: ['approved', 'paid', 'closed'],
      payrollRunCount: 2,
      draftRunIncludedCount: 0,
      warnings: [],
      departments: [
        {
          departmentId: '00000000-0000-7000-8000-000000000611',
          departmentCode: '+OPS',
          departmentName: '=HYPERLINK("http://evil.invalid","Vận hành")',
          employeeCount: 2,
          runLineCount: 4,
          baseAndWorkPay: '40000000',
          allowances: '1460000',
          overtimePay: '500000',
          bonusesAndCommissions: '1000000',
          otherGrossPay: '0',
          grossPay: '42960000',
          employerSocialInsurance: '8600000',
          employerUnionFee: '800000',
          employerCost: '52360000',
          approvedTripExpenses: '1250000.5',
          totalPersonnelCost: '53610000.5',
        },
      ],
      accountAllocations: [
        {
          payFunction: 'production',
          accountCode: 'TT133: 154 / TT99: 622',
          accountLabel: 'Sản xuất trực tiếp',
          grossPay: '42960000',
          employerInsuranceAndUnion: '9400000',
          totalPersonnelCost: '52360000',
        },
      ],
      totals: {
        departmentId: null,
        departmentCode: null,
        departmentName: 'Tổng cộng',
        employeeCount: 2,
        runLineCount: 4,
        baseAndWorkPay: '40000000',
        allowances: '1460000',
        overtimePay: '500000',
        bonusesAndCommissions: '1000000',
        otherGrossPay: '0',
        grossPay: '42960000',
        employerSocialInsurance: '8600000',
        employerUnionFee: '800000',
        employerCost: '52360000',
        approvedTripExpenses: '1250000.5',
        totalPersonnelCost: '53610000.5',
      },
    };

    const bytes = await buildDepartmentCostWorkbook(sample, '@Cty Mẫu', 'vi');
    const inspected = await inspectDepartmentCostWorkbook(bytes);
    expect(inspected.sheetNames).toEqual(['1. Chi phí theo phòng ban', '2. Phân bổ khoản mục TT133-TT99']);
    expect(inspected.formulaCells).toBe(0);
    expect(inspected.stringValues).toContain('\'=HYPERLINK("http://evil.invalid","Vận hành")');
    expect(inspected.stringValues).toContain("'+OPS");
    expect(inspected.stringValues).toContain("'@Cty Mẫu");
    for (const s of inspected.stringValues) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

suite('HR Stage 14C Department Cost DB integration (#6973)', () => {
  const dbName = `ludy_test_hr14c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr14c', subject: `${role}-${tag}`, email: `${role}-${tag}@hr14c.test`, name });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const member = await person('member', 'Nhân Viên Thường');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 14C ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, admin, member, viewer],
    );

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, defaultEntityId, owner, admin, member, viewer, exec, query };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });

    rt = new Runtime(createDb(appPool), {
      manifests: [kernelManifest.tables, hrManifest.tables],
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('aggregates locked payroll runs + trip expenses by department and TT133/TT99, enforces RBAC/scope, and exports safe xlsx', async () => {
    setRuleStatus('confirmed');
    const o = await setupOrg();
    const o2 = await setupOrg();

    const { departmentId: deptOps } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: '=Vận hành',
      code: 'OPS',
      payFunction: 'production',
    });
    const { departmentId: deptSales } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kinh doanh',
      code: 'SALES',
      payFunction: 'sales',
    });

    const addEmp = async (
      displayName: string,
      departmentId: string | undefined,
      payFunction: 'production' | 'sales' | 'admin',
      baseWage: string,
      userId?: string,
      legalEntityId?: string,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          ...(departmentId ? { departmentId } : {}),
          ...(legalEntityId ? { legalEntityId } : {}),
          jobTitle: 'Nhân viên',
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage,
            payFunction,
          },
        },
        asMfa(o.owner),
      );
      if (userId) {
        await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      }
      return employeeId as string;
    };

    const empOps = await addEmp('Nguyễn Văn An', deptOps, 'production', '20000000', o.member);
    await addEmp('Trần Thị Bình', deptSales, 'sales', '15000000');
    await addEmp('Lê Chưa Phân', undefined, 'admin', '12000000');

    // Open & lock 2026-09 payroll run
    const runSep = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
    const sepSheetPre = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runSep.runId });
    const opsSepLine = sepSheetPre.lines.find((l) => l.employeeId === empOps)!;
    await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: opsSepLine.id,
      inputs: {
        allowances: [{ label: 'Ăn trưa', type: 'meal_cash', amount: '730000', namedInContract: false }],
        bonus: '1000000',
        overtime: [{ dayKind: 'normal_day', night: false, hours: '4' }],
      },
    });
    const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runSep.runId });
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: runSep.runId, fingerprint: sepSheet.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );

    // Open 2026-10 as DRAFT (must be excluded by default!)
    const runOctDraft = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    expect(runOctDraft.runId).toBeTruthy();

    // Approved business trip + 2 approved expenses (1 payroll-settled in 2026-09, 1 voucher-settled in 2026-09)
    const tripSub = await o.exec<HrSelfTripSubmitResult>(o.member, 'hr.self.business_trip.submit', {
      destination: 'Đà Nẵng',
      purpose: 'Gặp khách hàng',
      startOn: '2026-09-10',
      endOn: '2026-09-12',
      estimatedAllowance: '2000000',
    });
    await o.exec<HrTripActionResult>(o.admin, 'hr.business_trip.approve_final', {
      requestId: tripSub.requestId,
      note: 'Duyệt công tác',
    });

    const exp1 = await o.exec<HrTripExpenseActionResult>(o.member, 'hr.self.business_trip_expense.submit', {
      tripRequestId: tripSub.requestId,
      category: 'transport',
      expenseOn: '2026-09-11',
      amount: '1200000.25',
      description: 'Vé máy bay',
    });
    // Mark voucher-settled expense approved directly in DB with a valid proposal FK row
    // because modules/hr test runtime omits finance.* commands (`business_trip_expense_settlement_ck`).
    const { rows: proposalRows } = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, legal_entity_id, status)
       VALUES ($1, 'finance.cash_voucher', 'finance.voucher.record', 'Hoàn ứng công tác', '{}', ARRAY[$2]::uuid[], '[]', $3, 'pending')
       RETURNING id`,
      [o.orgId, o.owner, o.defaultEntityId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.business_trip_expense
       SET status = 'approved',
           settlement_mode = 'voucher',
           settlement_month = NULL,
           payroll_run_id = NULL,
           finance_proposal_id = $4,
           reviewed_by = $2,
           reviewed_at = now(),
           updated_at = now()
       WHERE org_id = $3 AND id = $1`,
      [exp1.expenseId, o.admin, o.orgId, proposalRows[0]!.id],
    );

    const exp2 = await o.exec<HrTripExpenseActionResult>(o.member, 'hr.self.business_trip_expense.submit', {
      tripRequestId: tripSub.requestId,
      category: 'lodging',
      expenseOn: '2026-09-12',
      amount: '800000.25',
      description: 'Khách sạn',
    });
    // Approve exp2 in payroll mode for 2026-10 (since 2026-09 is already approved)
    await o.exec<HrTripExpenseActionResult>(o.admin, 'hr.business_trip_expense.approve', {
      expenseId: exp2.expenseId,
      settlementMode: 'payroll',
      settlementMonth: '2026-10',
    });

    // 1. Default query for [2026-09..2026-10]: excludes 2026-10 draft run, includes 2026-09 locked run + both approved trip expenses
    const defaultSummary = await o.query<HrDepartmentCostResult>(o.owner, 'hr.payroll.department_cost.summary', {
      fromMonth: '2026-09',
      toMonth: '2026-10',
    });
    expect(defaultSummary.includeDraftRuns).toBe(false);
    expect(defaultSummary.payrollRunCount).toBe(1);
    expect(defaultSummary.draftRunIncludedCount).toBe(0);
    expect(defaultSummary.warnings.length).toBeGreaterThan(0);
    expect(defaultSummary.departments).toHaveLength(3); // =Vận hành, Kinh doanh, Unassigned

    const opsRow = defaultSummary.departments.find((d) => d.departmentId === deptOps)!;
    const salesRow = defaultSummary.departments.find((d) => d.departmentId === deptSales)!;
    const unassignedRow = defaultSummary.departments.find((d) => d.departmentId === null)!;

    expect(opsRow.runLineCount).toBe(1);
    expect(opsRow.approvedTripExpenses).toBe('2000000.5'); // 1200000.25 + 800000.25
    expect(salesRow.approvedTripExpenses).toBe('0');
    expect(unassignedRow.approvedTripExpenses).toBe('0');
    expect(
      money(opsRow.employerCost).plus(opsRow.approvedTripExpenses).equals(money(opsRow.totalPersonnelCost)),
    ).toBe(true);

    // Sum of department totals equals summary.totals
    const sumDeptTotal = defaultSummary.departments.reduce(
      (acc, d) => acc.plus(money(d.totalPersonnelCost)),
      new Decimal(0),
    );
    expect(sumDeptTotal.equals(money(defaultSummary.totals.totalPersonnelCost))).toBe(true);
    expect(defaultSummary.totals.approvedTripExpenses).toBe('2000000.5');

    // TT133/TT99 cost-function allocation sums match totals.grossPay and totals.employerCost
    expect(defaultSummary.accountAllocations.map((a) => a.payFunction)).toEqual(['admin', 'sales', 'production']);
    const prodFn = defaultSummary.accountAllocations.find((a) => a.payFunction === 'production')!;
    expect(prodFn.accountCode).toBe('TT133: 154 / TT99: 622');
    const fnGrossSum = defaultSummary.accountAllocations.reduce((acc, a) => acc.plus(money(a.grossPay)), new Decimal(0));
    const fnCostSum = defaultSummary.accountAllocations.reduce(
      (acc, a) => acc.plus(money(a.totalPersonnelCost)),
      new Decimal(0),
    );
    expect(fnGrossSum.equals(money(defaultSummary.totals.grossPay))).toBe(true);
    expect(fnCostSum.equals(money(defaultSummary.totals.employerCost))).toBe(true);

    // Zero employee PII leaked
    const serialized = JSON.stringify(defaultSummary);
    expect(serialized).not.toContain('Nguyễn Văn An');
    expect(serialized).not.toContain('Trần Thị Bình');
    expect(serialized).not.toContain(empOps);

    // 2. includeDraftRuns: true includes 2026-10 draft run
    const withDrafts = await o.query<HrDepartmentCostResult>(o.admin, 'hr.payroll.department_cost.summary', {
      fromMonth: '2026-09',
      toMonth: '2026-10',
      includeDraftRuns: true,
    });
    expect(withDrafts.includeDraftRuns).toBe(true);
    expect(withDrafts.payrollRunCount).toBe(2);
    expect(withDrafts.draftRunIncludedCount).toBe(1);
    expect(withDrafts.totals.approvedTripExpenses).toBe('2000000.5');
    expect(
      money(withDrafts.totals.employerCost).plus(withDrafts.totals.approvedTripExpenses).equals(money(withDrafts.totals.totalPersonnelCost)),
    ).toBe(true);
    expect(money(withDrafts.totals.grossPay).gt(money(defaultSummary.totals.grossPay))).toBe(true);

    // 3. RBAC & legal-entity / cross-org isolation
    for (const denied of [o.member, o.viewer]) {
      await expect(
        o.query(denied, 'hr.payroll.department_cost.summary', { fromMonth: '2026-09', toMonth: '2026-10' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(
        o.exec(denied, 'hr.payroll.department_cost.export', { fromMonth: '2026-09', toMonth: '2026-10' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    const branch = await o.exec<LegalEntity>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhánh Hà Nội',
      kind: 'branch',
      taxCode: null,
      parentId: null,
    });
    const branchSummary = await o.query<HrDepartmentCostResult>(o.admin, 'hr.payroll.department_cost.summary', {
      legalEntityId: branch.id,
      fromMonth: '2026-09',
      toMonth: '2026-10',
    });
    expect(branchSummary.legalEntityId).toBe(branch.id);
    expect(branchSummary.payrollRunCount).toBe(0);
    expect(branchSummary.departments).toHaveLength(0);

    await expect(
      o2.query(o2.owner, 'hr.payroll.department_cost.summary', {
        legalEntityId: o.defaultEntityId,
        fromMonth: '2026-09',
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 4. Audited .xlsx export via hr.payroll.department_cost.export
    const exported = await o.exec<HrDepartmentCostExportResult>(o.owner, 'hr.payroll.department_cost.export', {
      fromMonth: '2026-09',
      toMonth: '2026-10',
      lang: 'vi',
    });
    expect(exported.mimeType).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(exported.departmentCount).toBe(3);
    expect(exported.totalPersonnelCost).toBe(defaultSummary.totals.totalPersonnelCost);

    const inspected = await inspectDepartmentCostWorkbook(Buffer.from(exported.base64, 'base64'));
    expect(inspected.sheetNames).toEqual(['1. Chi phí theo phòng ban', '2. Phân bổ khoản mục TT133-TT99']);
    expect(inspected.formulaCells).toBe(0);
    expect(inspected.stringValues).toContain("'=Vận hành");

    const auditRows = await adminPool.query<{ command: string; outcome: string }>(
      `SELECT command, outcome FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.payroll.department_cost.export'`,
      [o.orgId],
    );
    expect(auditRows.rows.filter((r) => r.outcome === 'ok')).toHaveLength(1);
    expect(auditRows.rows.filter((r) => r.outcome !== 'ok')).toHaveLength(2);
  });
});
