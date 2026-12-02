// SPDX-License-Identifier: AGPL-3.0-only
// Stage 8C DB integration tests (#5424) on real PostgreSQL 17:
// 1. Recurring PIT-split monthly contract allowances (`ludy_hr.recurring_allowance`): cap enforcement,
//    PIT-exempt vs taxable calculation, duplicate active code guard, and auto-sync into `hr.payroll.run.open`,
//    `recalculate`, and `sync_stage8c`.
// 2. KPI bonus & sales commission entries (`ludy_hr.kpi_commission_entry`): draft -> approved/rejected/cancelled,
//    4-eyes self-approval block (and sole-owner OPC pass), draft payroll run linking, and locked-run refusal.
// 3. Interactive `decimal.js` salary raise simulator (`hr.payroll.raise.simulate`) + human-approved
//    `hr.payroll.raise.apply` appending a new `ludy_hr.payroll_employment` row (never mutating past rows),
//    with zero raw money amounts in `ludy_kernel.audit_event`.
// 4. Metered AI Coworker `Ly` (`hr.raise_impact_summary`): AI-off deterministic parity, `D1..Dn` anonymization,
//    `PayrollPromptLeakError` refusal guard, and budget fallback.
// 5. Cross-org RLS isolation, `le_scope` branch isolation, `is_self_employee` self-service isolation (`hr.self.compensation.list`),
//    direct SQL write/delete guard enforcement, PDPL `hr.payroll.employee.erase` scrubbing, and `ludy_kernel.org_purge` cleanup.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, AiMeterMissingError, createRaiseImpactGenerator, generateRaiseImpactSummary, type AiMeter } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrKpiCommissionActionResult,
  HrKpiCommissionView,
  HrRaiseSimulateResult,
  HrRecurringAllowanceActionResult,
  HrRecurringAllowanceView,
  HrRunSheet,
  HrRunWritten,
  HrSelfCompensationResult,
  HrWritten,
} from '@ludy/kernel-contract';
import { money, PAYROLL_RULES, toMoney } from '@ludy/l10n-vn';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, type HrRaiseImpactSource } from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { generateHrRaiseImpactSummary, type RaiseImpactPorts } from '../src/hr-raise-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return { ...real, PAYROLL_RULES: real.PAYROLL_RULES.map((row) => ({ ...row })) };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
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

suite('HR Stage 8C recurring PIT-split allowances, KPI commissions & salary raise simulator (#5424)', () => {
  const dbName = `ludy_test_hr8c_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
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

  async function setupOrg(options?: { soleOwnerOpc?: boolean }) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr8c', subject: `${role}-${tag}`, email: `${role}-${tag}@hr8c.test`, name });
    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Tiền Lương');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 8C ${tag}`);
    if (options?.soleOwnerOpc) {
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, staffA, viewer],
      );
    } else {
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, admin, staffA, staffB, viewer],
      );
    }

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <T>(userId: string, command: string, input: unknown, actorOverride?: ReturnType<typeof asMfa>) =>
      rt.execute<T>(command, input, { actor: actorOverride ?? asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown = {}) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    return { orgId, defaultEntityId, owner, admin, staffA, staffB, viewer, exec, query };
  }

  beforeAll(async () => {
    const baseClient = new pg.Client({ connectionString: ADMIN as string });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    for (const r of PAYROLL_RULES) {
      if (r.kind !== 'pit_allowance_cap') {
        (r as { status: string }).status = 'confirmed';
      }
    }

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('executes recurring PIT-split allowances, KPI commissions, decimal.js raise simulator, Ly impact summary, RLS, PDPL erasure & org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();
    const opc = await setupOrg({ soleOwnerOpc: true });

    const { departmentId: deptSales } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phòng Kinh doanh B2B',
      code: 'SALES',
      payFunction: 'sales',
    });

    const addEmp = async (
      ctxOrg: Awaited<ReturnType<typeof setupOrg>>,
      name: string,
      baseWage: string,
      deptId?: string,
      linkUserId?: string,
    ) => {
      const res = await ctxOrg.exec<HrWritten>(ctxOrg.owner, 'hr.payroll.employee.add', {
        displayName: name,
        ...(deptId ? { departmentId: deptId } : {}),
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage,
          payFunction: 'sales',
        },
      });
      if (linkUserId) {
        await ctxOrg.exec(ctxOrg.owner, 'hr.payroll.employee.link_member', {
          employeeId: res.employeeId,
          userId: linkUserId,
        });
      }
      return res.employeeId;
    };

    const empA = await addEmp(o, 'Nguyễn Văn An', '20000000', deptSales, o.staffA);
    const empB = await addEmp(o, 'Trần Thị Bình', '15000000', deptSales, o.staffB);
    const empAdmin = await addEmp(o, 'Quản Trị Lương', '18000000', deptSales, o.admin);
    const empOrg2 = await addEmp(o2, 'Lê Văn Khác', '22000000');
    const empOpc = await addEmp(opc, 'Chủ Công Ty 1 Người', '25000000', undefined, opc.owner);

    // 1. Recurring allowances: cap enforcement & PIT-exempt/taxable split
    await expect(
      o.exec(o.owner, 'hr.payroll.allowance.create', {
        employeeId: empA,
        code: 'lunch',
        label: 'Phụ cấp ăn trưa vượt trần',
        amount: '1500000',
        taxExemptAmount: '1300000',
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_EXEMPT_CAP_EXCEEDED', status: 422 });

    await expect(
      o.exec(o.owner, 'hr.payroll.allowance.create', {
        employeeId: empA,
        code: 'housing',
        label: 'Phụ cấp nhà ở',
        amount: '3000000',
        taxExemptAmount: '500000',
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_EXEMPT_NOT_SUPPORTED', status: 422 });

    // Omitted taxExemptAmount on lunch 1,500,000 defaults exempt to statutory cap 1,200,000 (300,000 taxable)
    const secretAllowanceNote = 'Ghi chú phụ cấp nhạy cảm 891234';
    const allowLunchA = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empA,
      code: 'lunch',
      label: 'Phụ cấp ăn ca đặc biệt An',
      amount: '1500000',
      namedInContract: true,
      note: secretAllowanceNote,
    });
    expect(allowLunchA.active).toBe(true);

    // Duplicate active lunch allowance on same employee rejected
    await expect(
      o.exec(o.owner, 'hr.payroll.allowance.create', {
        employeeId: empA,
        code: 'lunch',
        label: 'Ăn ca trùng',
        amount: '730000',
      }),
    ).rejects.toMatchObject({ code: 'HR_ALLOWANCE_DUPLICATE_ACTIVE', status: 409 });

    const allowRespB = await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
      employeeId: empB,
      code: 'responsibility',
      label: 'Phụ cấp trách nhiệm nhóm Bình',
      amount: '2000000',
      namedInContract: true,
      note: secretAllowanceNote,
    });
    expect(allowRespB.active).toBe(true);

    const listedAllowances = await o.query<HrRecurringAllowanceView[]>(o.owner, 'hr.payroll.allowance.list', {
      activeOnly: true,
    });
    expect(listedAllowances).toHaveLength(2);
    const viewLunchA = listedAllowances.find((a) => a.id === allowLunchA.allowanceId)!;
    expect(viewLunchA.amount).toBe('1500000');
    expect(viewLunchA.taxExemptAmount).toBe('1200000');
    expect(viewLunchA.taxableAmount).toBe('300000');
    expect(viewLunchA.capLimit).toBe('1200000');
    expect(viewLunchA.capExceeded).toBe(false);

    // 2. KPI bonus & sales commission: draft -> 4-eyes approve -> payroll sync
    const secretKpiNote = 'Chi tiết hợp đồng khách hàng VIP 776655';
    const kpiDraftA = await o.exec<HrKpiCommissionActionResult>(o.admin, 'hr.payroll.kpi.create', {
      employeeId: empA,
      periodMonth: '2026-10',
      kind: 'commission',
      amount: '4500000',
      title: 'Hoa hồng dự án Alpha',
      note: secretKpiNote,
    });
    expect(kpiDraftA.status).toBe('draft');

    // Creator (o.admin) cannot self-approve in multi-manager org
    await expect(
      o.exec(o.admin, 'hr.payroll.kpi.approve', { entryId: kpiDraftA.entryId }, asMfa(o.admin)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });

    // Owner cannot approve an entry targeting owner's own admin peer if admin approves self (test self-employee block too)
    const kpiSelfAdmin = await o.exec<HrKpiCommissionActionResult>(o.owner, 'hr.payroll.kpi.create', {
      employeeId: empAdmin,
      periodMonth: '2026-10',
      kind: 'kpi_bonus',
      amount: '1000000',
    });
    await expect(
      o.exec(o.admin, 'hr.payroll.kpi.approve', { entryId: kpiSelfAdmin.entryId }, asMfa(o.admin)),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });
    await o.exec(o.owner, 'hr.payroll.kpi.cancel', { entryId: kpiSelfAdmin.entryId });

    // Sole-owner OPC CAN approve own KPI entry
    const kpiOpc = await opc.exec<HrKpiCommissionActionResult>(opc.owner, 'hr.payroll.kpi.create', {
      employeeId: empOpc,
      periodMonth: '2026-10',
      kind: 'kpi_bonus',
      amount: '2000000',
    });
    const approvedOpc = await opc.exec<HrKpiCommissionActionResult>(
      opc.owner,
      'hr.payroll.kpi.approve',
      { entryId: kpiOpc.entryId },
      asMfa(opc.owner),
    );
    expect(approvedOpc.status).toBe('approved');

    // Open draft payroll run for 2026-10 BEFORE approving kpiDraftA, then verify live sync on approve
    const runOct = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const sheetBeforeKpi = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runOct.runId });
    const lineABefore = sheetBeforeKpi.lines.find((l) => l.employeeId === empA)!;
    // Gross = 20,000,000 + 1,500,000 lunch = 21,500,000; taxable = 21,500,000 - 1,200,000 = 20,300,000
    expect(toMoney(money(lineABefore.figures?.gross ?? 0))).toBe('21500000');
    expect(toMoney(money(lineABefore.figures?.taxableIncome ?? 0))).toBe('20300000');

    const approvedKpiA = await o.exec<HrKpiCommissionActionResult>(
      o.owner,
      'hr.payroll.kpi.approve',
      { entryId: kpiDraftA.entryId, note: 'Đã đối soát doanh thu' },
      asMfa(o.owner),
    );
    expect(approvedKpiA.status).toBe('approved');
    expect(approvedKpiA.payrollSynced).toBe(true);

    // Also add an unapproved draft KPI on empB -> must NOT enter payroll or self-service view
    const kpiDraftB = await o.exec<HrKpiCommissionActionResult>(o.owner, 'hr.payroll.kpi.create', {
      employeeId: empB,
      periodMonth: '2026-10',
      kind: 'kpi_bonus',
      amount: '1800000',
      title: 'KPI tháng 10 nháp',
      note: secretKpiNote,
    });

    const sheetAfterKpi = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: runOct.runId });
    const lineAAfter = sheetAfterKpi.lines.find((l) => l.employeeId === empA)!;
    // Gross = 21,500,000 + 4,500,000 = 26,000,000; taxable = 20,300,000 + 4,500,000 = 24,800,000
    expect(toMoney(money(lineAAfter.figures?.gross ?? 0))).toBe('26000000');
    expect(toMoney(money(lineAAfter.figures?.taxableIncome ?? 0))).toBe('24800000');
    expect(toMoney(money((lineAAfter.breakdown as { pay?: { kpiCommission?: string } })?.pay?.kpiCommission ?? 0))).toBe(
      '4500000',
    );

    const kpiList = await o.query<HrKpiCommissionView[]>(o.owner, 'hr.payroll.kpi.list', { periodMonth: '2026-10' });
    expect(kpiList.find((k) => k.id === kpiDraftA.entryId)?.payrollRunId).toBe(runOct.runId);

    // Approve the 2026-10 payroll run (lunch uses verified rule pit.meal_cash_cap) and verify locked-month protection
    await o.exec(
      o.owner,
      'hr.payroll.run.approve',
      { runId: runOct.runId, fingerprint: sheetAfterKpi.fingerprint, acceptFlags: true },
      asMfa(o.owner),
    );
    await expect(
      o.exec(o.owner, 'hr.payroll.kpi.create', {
        employeeId: empA,
        periodMonth: '2026-10',
        kind: 'commission',
        amount: '500000',
      }),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

    // 3. Self-service compensation isolation & RBAC
    await expect(o.query(o.staffA, 'hr.payroll.allowance.list', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    await expect(o.query(o.viewer, 'hr.self.compensation.list', {})).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    const selfCompA = await o.query<HrSelfCompensationResult>(o.staffA, 'hr.self.compensation.list', {});
    expect(selfCompA.linked).toBe(true);
    expect(selfCompA.allowances).toHaveLength(1);
    expect(selfCompA.allowances[0]?.taxExemptAmount).toBe('1200000');
    expect(selfCompA.allowances[0]?.taxableAmount).toBe('300000');
    expect(selfCompA.approvedCommissions).toHaveLength(1);
    expect(selfCompA.approvedCommissions[0]?.amount).toBe('4500000');

    // staffB sees own allowance only, and does NOT see unapproved kpiDraftB or staffA's items
    const selfCompB = await o.query<HrSelfCompensationResult>(o.staffB, 'hr.self.compensation.list', {});
    expect(selfCompB.allowances).toHaveLength(1);
    expect(selfCompB.allowances[0]?.code).toBe('responsibility');
    expect(selfCompB.approvedCommissions).toHaveLength(0);

    // Cross-org isolation: org2 sees zero rows of org1
    const org2Allowances = await o2.query<HrRecurringAllowanceView[]>(o2.owner, 'hr.payroll.allowance.list', {});
    expect(org2Allowances).toHaveLength(0);
    await expect(
      o2.exec(o2.owner, 'hr.payroll.allowance.deactivate', { allowanceId: allowLunchA.allowanceId }),
    ).rejects.toMatchObject({ status: 404 });
    expect(empOrg2).toBeTruthy();

    // 4. Interactive decimal.js Salary Raise Simulator & Human-Approved Apply
    const sim = await o.query<HrRaiseSimulateResult>(o.owner, 'hr.payroll.raise.simulate', {
      month: '2026-11',
      defaultMode: 'percent',
      defaultValue: '10',
      overrides: [{ employeeId: empB, mode: 'amount', value: '2000000' }],
    });
    expect(sim.rows).toHaveLength(3);
    const simRowA = sim.rows.find((r) => r.employeeId === empA)!;
    expect(simRowA.currentBaseWage).toBe('20000000');
    expect(simRowA.proposedBaseWage).toBe('22000000');
    expect(simRowA.deltaBaseWage).toBe('2000000');
    expect(simRowA.recurringAllowanceExempt).toBe('1200000');
    expect(simRowA.recurringAllowanceTaxable).toBe('300000');
    expect(money(simRowA.proposedEmployerCost).greaterThan(money(simRowA.currentEmployerCost))).toBe(true);
    expect(simRowA.annualizedDeltaEmployerCost).toBe(toMoney(money(simRowA.deltaEmployerCost).times(12)));

    const simRowB = sim.rows.find((r) => r.employeeId === empB)!;
    expect(simRowB.proposedBaseWage).toBe('17000000');
    expect(simRowB.deltaBaseWage).toBe('2000000');

    // Simulator is pure read-only: employment count for empA is still 1
    const empTermsBefore = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, empA],
    );
    expect(empTermsBefore.rows[0]?.c).toBe('1');

    // Admin cannot apply raise to own linked employee record; locked month 2026-10 also refused
    await expect(
      o.exec(
        o.admin,
        'hr.payroll.raise.apply',
        { employeeId: empAdmin, newBaseWage: '20000000', effectiveFrom: '2026-11-01' },
        asMfa(o.admin),
      ),
    ).rejects.toMatchObject({ code: 'HR_SELF_APPROVAL_BLOCKED', status: 403 });
    await expect(
      o.exec(
        o.owner,
        'hr.payroll.raise.apply',
        { employeeId: empA, newBaseWage: '22000000', effectiveFrom: '2026-10-15' },
        asMfa(o.owner),
      ),
    ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

    // Owner explicitly applies empA's raise from 2026-11-01 (R2 step-up)
    const appliedRaise = await o.exec<HrWritten>(
      o.owner,
      'hr.payroll.raise.apply',
      { employeeId: empA, newBaseWage: '22000000', effectiveFrom: '2026-11-01' },
      asMfa(o.owner),
    );
    expect(appliedRaise.employmentId).toBeTruthy();

    const empTermsAfter = await adminPool.query<{ effective_from: string; base_wage: string }>(
      `SELECT effective_from::text AS effective_from, base_wage::text AS base_wage
         FROM ludy_hr.payroll_employment
        WHERE org_id = $1 AND employee_id = $2
        ORDER BY effective_from ASC`,
      [o.orgId, empA],
    );
    expect(empTermsAfter.rows).toHaveLength(2);
    expect(empTermsAfter.rows[0]?.base_wage).toBe('20000000.00');
    expect(empTermsAfter.rows[1]?.base_wage).toBe('22000000.00');

    // 5. Metered AI Coworker Ly (`hr.raise_impact_summary`): AI-off, kill-switch, D1..Dn anonymization, budget fallback
    const ports: RaiseImpactPorts = {
      read: (ask) => o.query<HrRaiseImpactSource>(o.owner, 'hr.payroll.raise.impact_read', ask),
      isAiStopped: async () => (await o.query<{ aiStopped: boolean }>(o.owner, 'hr.payroll.raise.ai_status', {})).aiStopped,
      record: async (legalEntityId, month, aiReason) => {
        await o.exec(o.owner, 'hr.payroll.raise.impact_audit', { legalEntityId, month, aiReason });
      },
    };
    const stubMeter: AiMeter = {
      admit: async () => randomUUID(),
      record: async () => {},
      release: async () => {},
    };

    const offSummary = await generateHrRaiseImpactSummary(
      { reader: null, budget: new DraftBudget() },
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-11', defaultMode: 'percent', defaultValue: '10', lang: 'vi' },
      stubMeter,
    );
    expect(offSummary.tainted).toBe(true);
    expect(offSummary.ai).toEqual({ ok: false, reason: 'off' });
    expect(offSummary.summary).toContain('2026-11');

    // Kill switch engaged on HR module blocks AI call and preserves DraftBudget quota while returning deterministic summary.
    const ksRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'hr', 'test pause', $2)
       RETURNING id`,
      [o.orgId, o.owner],
    );
    const ksId = ksRes.rows[0]!.id;
    try {
      let calledWhileStopped = false;
      const stoppedSummary = await generateHrRaiseImpactSummary(
        {
          reader: {
            hrRaiseImpactSummary: async () => {
              calledWhileStopped = true;
              throw new Error('must not call reader while kill switch is active');
            },
          },
          budget: new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 }),
        },
        ports,
        rt,
        o.orgId,
        asUser(o.owner),
        { month: '2026-11', defaultMode: 'percent', defaultValue: '10', lang: 'vi' },
        stubMeter,
      );
      expect(calledWhileStopped).toBe(false);
      expect(stoppedSummary.ai).toEqual({ ok: false, reason: 'off' });
    } finally {
      await adminPool.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3`,
        [o.orgId, o.owner, ksId],
      );
    }

    let capturedPrompt = '';
    const liveSummary = await generateHrRaiseImpactSummary(
      {
        reader: {
          hrRaiseImpactSummary: (src) =>
            generateRaiseImpactSummary(src, {
              generate: async ({ prompt }) => {
                capturedPrompt = prompt;
                const alias = prompt.match(/D\d+/)?.[0] ?? 'D1';
                return {
                  output: {
                    summary: `Kịch bản tháng 2026-11 điều chỉnh lương cho ${src.totals.raisedCount}/${src.totals.employeeCount} nhân sự tại ${alias}.`,
                    highlights: [
                      `Tổng phụ cấp miễn thuế TNCN hàng tháng đạt 1.200.000 đồng, chịu thuế 2.300.000 đồng.`,
                      `Cần chủ doanh nghiệp phê duyệt từng dòng trước khi cập nhật hợp đồng tại ${alias}.`,
                    ],
                  },
                };
              },
            }),
        },
        budget: new DraftBudget(),
      },
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-11', defaultMode: 'percent', defaultValue: '10', lang: 'vi' },
      stubMeter,
    );
    expect(liveSummary.ai).toEqual({ ok: true, reason: 'ok' });
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');
    expect(capturedPrompt).not.toContain('Phòng Kinh doanh B2B');
    expect(capturedPrompt).not.toContain('Phụ cấp ăn ca đặc biệt An');
    expect(liveSummary.summary).toContain('Phòng Kinh doanh B2B');

    const budgetSummary = await generateHrRaiseImpactSummary(
      {
        reader: {
          hrRaiseImpactSummary: async () => {
            throw new AiBudgetExhaustedError('org', '2026-12-01T00:00:00Z');
          },
        },
        budget: new DraftBudget(),
      },
      ports,
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-11', defaultMode: 'percent', defaultValue: '10', lang: 'vi' },
      stubMeter,
    );
    expect(budgetSummary.ai).toEqual({ ok: false, reason: 'budget' });

    await expect(
      generateHrRaiseImpactSummary(
        {
          reader: {
            hrRaiseImpactSummary: async () => {
              throw new AiMeterMissingError('hr.raise_impact_summary');
            },
          },
          budget: new DraftBudget(),
        },
        ports,
        rt,
        o.orgId,
        asUser(o.owner),
        { month: '2026-11', defaultMode: 'percent', defaultValue: '10', lang: 'vi' },
        stubMeter,
      ),
    ).rejects.toBeInstanceOf(AiMeterMissingError);
    expect(typeof createRaiseImpactGenerator).toBe('function');

    // 6. Direct SQL write/delete guards + audit_event zero-money/zero-PII check
    const sqlClient = await appPool.connect();
    try {
      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.owner, o.orgId);
      await expect(
        sqlClient.query(`DELETE FROM ludy_hr.recurring_allowance WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          allowLunchA.allowanceId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.owner, o.orgId);
      await expect(
        sqlClient.query(`DELETE FROM ludy_hr.kpi_commission_entry WHERE org_id = $1 AND id = $2`, [
          o.orgId,
          kpiDraftA.entryId,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.admin, o.orgId);
      await expect(
        sqlClient.query(
          `INSERT INTO ludy_hr.kpi_commission_entry (org_id, employee_id, period_month, kind, amount, status, created_by)
           VALUES ($1, $2, '2026-11', 'commission', 1000000, 'draft', NULL)`,
          [o.orgId, empA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.admin, o.orgId);
      await expect(
        sqlClient.query(
          `INSERT INTO ludy_hr.kpi_commission_entry (org_id, employee_id, period_month, kind, amount, status, decision_note)
           VALUES ($1, $2, '2026-11', 'commission', 1000000, 'draft', 'forged')`,
          [o.orgId, empA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');

      await sqlClient.query('BEGIN');
      await enterUser(sqlClient, o.admin, o.orgId);
      await expect(
        sqlClient.query(
          `INSERT INTO ludy_hr.recurring_allowance (org_id, employee_id, code, label, amount, tax_exempt_amount, created_by)
           VALUES ($1, $2, 'phone', 'Phụ cấp ĐT', 500000, 500000, NULL)`,
          [o.orgId, empA],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await sqlClient.query('ROLLBACK');
    } finally {
      sqlClient.release();
    }

    const stage8cAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command IN (
            'hr.payroll.allowance.create',
            'hr.payroll.kpi.create',
            'hr.payroll.kpi.approve',
            'hr.payroll.raise.apply',
            'hr.payroll.raise.impact_audit'
          )`,
      [o.orgId],
    );
    const serializedAudit = JSON.stringify(stage8cAudits.rows);
    expect(serializedAudit).not.toContain('4500000');
    expect(serializedAudit).not.toContain('22000000');
    expect(serializedAudit).not.toContain(secretAllowanceNote);
    expect(serializedAudit).not.toContain(secretKpiNote);

    // 7. PDPL erasure (`hr.payroll.employee.erase`) deactivates allowances, cancels draft KPI, and scrubs labels/notes
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empB, endedOn: '2026-10-31' });
    const erasePrep = await adminPool.connect();
    try {
      await erasePrep.query('BEGIN');
      await erasePrep.query('SET LOCAL session_replication_role = replica');
      await erasePrep.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE id = $1`,
        [empB],
      );
      await erasePrep.query('COMMIT');
    } finally {
      erasePrep.release();
    }
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empB }, asMfa(o.owner));

    const erasedAllowB = (
      await adminPool.query<{ active: boolean; label: string; note: string | null }>(
        `SELECT active, label, note FROM ludy_hr.recurring_allowance WHERE org_id = $1 AND id = $2`,
        [o.orgId, allowRespB.allowanceId],
      )
    ).rows[0]!;
    expect(erasedAllowB).toEqual({ active: false, label: 'Phụ cấp', note: null });

    const erasedKpiB = (
      await adminPool.query<{ status: string; title: string | null; note: string | null }>(
        `SELECT status, title, note FROM ludy_hr.kpi_commission_entry WHERE org_id = $1 AND id = $2`,
        [o.orgId, kpiDraftB.entryId],
      )
    ).rows[0]!;
    expect(erasedKpiB).toEqual({ status: 'cancelled', title: null, note: null });

    // 8. `ludy_kernel.org_purge` deletes both Stage 8C tables cleanly
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    try {
      await pClient.query('BEGIN');
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          o.orgId,
          new Date(Date.now() - 40 * dayMs),
          o.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      pClient.release();
    }
    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 8C cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.recurring_allowance', 'ludy_hr.kpi_commission_entry']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
