// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-2 PG17 DB integration tests (#11136, docs/plan/payroll.md section 41):
// 1. Zero-migration 3/6/12-month payroll cash-outflow projection (`hr.budget.forecast.get`)
//    combining active employment + recurring allowances, VN 23.5% statutory employer burden caps,
//    committed offers (excluding already-hired candidates), probation step-ups, issued contract
//    addendum raises, scheduled exits, unfilled headcount lines, and 13th-month Tet cliff.
// 2. Read-only Finance revenue bridge (`finance.overview` + `finance.statements.period` via
//    Runtime, zero direct ludy_finance.* SQL) with graceful `apps_off` fallback to
//    `payroll_budget_plan.target_revenue_vnd` (`finance_ledger` | `manual_target` | `unavailable`),
//    plus auto-omitting empty department/branch splits for OPCs.
// 3. Instant "+1 Hire" cost & cash runway simulator (`hr.budget.simulate_hire`) with Finance
//    ledger cash balance and Finance-off fallback.
// 4. Non-blocking advisory checks (`hr.budget.advisory_check`) for `job_opening` and `payroll_run`.
// 5. Formula-safe 3-sheet XLSX export (`hr.budget.export_xlsx`: `Budget vs Actual`,
//    `Committed Pipeline`, `3-6-12M Cash Outflow`) neutralizing `=`, `+`, `-`, `@`, `\t`, `\r`
//    and keeping `audit_event` free of raw VND/PII.
// 6. Ly 3 deterministic `llmCost: 0` checks (`budget_overrun`, `payroll_revenue_ratio_spike`,
//    `cash_cliff_60d`) + metered `hr.budget_brief` (`D1..Dn`/`B1..Bn`, AI-off/kill-switch/budget
//    fallbacks) + `hr.budget.ai_status`.
// 7. Content-free Vy watches (`payroll-budget-overrun`, `hiring-budget-alert`) in `hr.action_feed`
//    (owner/admin vs salary-isolated L1/branch manager vs viewer) and Stage 37 `hr.approval_waiting`
//    notifications with `detail: {}`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  askBudgetBrief,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrBudgetAdvisoryCheckResult,
  HrBudgetAiStatusResult,
  HrBudgetExportXlsxResult,
  HrBudgetForecastResult,
  HrBudgetPlanActionResult,
  HrBudgetSimulateHireResult,
  HrDepartmentWritten,
  HrHeadcountLineActionResult,
  HrRunWritten,
  HrWorkLocationView,
  HrWritten,
  JournalVoucherRequest,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { calculateEmployerStatutoryBurden, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectPayrollBudgetWorkbook,
  type HrBudgetBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrBudgetBrief,
  hrBudgetAi,
  type HrBudgetBriefPorts,
} from '../src/hr-budget-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

vi.mock('@ludy/l10n-vn', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ludy/l10n-vn')>();
  return {
    ...real,
    PAYROLL_RULES: Object.freeze(
      real.PAYROLL_RULES.map((row) => Object.freeze({ ...row, status: 'confirmed' as const })),
    ),
    PAYROLL_POSTING_MAPS: Object.freeze(
      Object.fromEntries(
        Object.entries(real.PAYROLL_POSTING_MAPS).map(([regime, map]) => [
          regime,
          Object.freeze({
            ...map,
            status: 'confirmed' as const,
            adjustments: Object.freeze({ ...map.adjustments, status: 'confirmed' as const }),
          }),
        ]),
      ),
    ) as typeof real.PAYROLL_POSTING_MAPS,
  };
});

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 39D S39D-2 3/6/12M forecast, Finance bridge, advisory, XLSX, Ly & Vy (#11136)', () => {
  const dbName = `ludy_test_hr39d2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const asSystem = { type: 'system' as const, component: 'hr-notifications' };

  async function setupOrg(prefix: string, opts: { withDeptsAndBranches?: boolean } = {}) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39d2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39d2.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39D2');
    const admin = await person('admin', 'Quan Tri Nhan Su 39D2');
    const deptMgrA = await person('deptmgra', 'Truong Phong Ky Thuat 39D2');
    const branchMgrA = await person('branchmgra', 'Quan Ly Chi Nhanh Q1 39D2');
    const staff = await person('staff', 'Nhan Vien Bi Mat 39D2');
    const viewer = await person('viewer', 'Nguoi Xem 39D2');

    const { orgId } = await createOrg(rt, asMfa(owner), `Cty Stage 39D-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'viewer')`,
      [orgId, admin, deptMgrA, branchMgrA, staff, viewer],
    );

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    async function postRevenueVoucher(date: string, amount: string) {
      const voucherInput: JournalVoucherRequest = {
        date,
        description: `Doanh thu ${date}`,
        lines: [
          { account: '112', debit: amount, credit: '0' },
          { account: '511', debit: '0', credit: amount },
        ],
      };
      const { proposalId } = await exec<{ proposalId: string }>(
        admin,
        'kernel.proposal.request',
        { command: 'finance.journal_voucher.record', input: voucherInput },
      );
      const detail = await query<{ revision: number }>(owner, 'kernel.inbox.get', {
        id: proposalId,
      });
      await exec(owner, 'kernel.proposal.approve', { id: proposalId, revision: detail.revision });
    }

    let deptAId: string | null = null;
    let locAId: string | null = null;

    if (opts.withDeptsAndBranches !== false) {
      const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
        name: 'Ky Thuat San Pham',
        code: 'ENG',
        payFunction: 'admin',
      });
      deptAId = deptA.departmentId;
      await exec(owner, 'hr.department.set_manager', {
        departmentId: deptAId,
        managerUserId: deptMgrA,
      });

      const locA = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
        name: 'Chi Nhanh Quan 1',
        code: 'CN-Q1',
        address: '100 Nguyen Hue',
      });
      locAId = locA.id;
      await exec(owner, 'hr.workLocation.setManager', {
        locationId: locAId,
        managerUserId: branchMgrA,
      });
    }

    const budgetPorts = (userId: string): HrBudgetBriefPorts => ({
      read: (input) =>
        rt.query<HrBudgetBriefSourceData>('hr.budget.brief.read', input, {
          actor: asMfa(userId),
          orgId,
        }),
      isAiStopped: async () =>
        (
          await rt.query<HrBudgetAiStatusResult>('hr.budget.ai_status', {}, {
            actor: asMfa(userId),
            orgId,
          })
        ).aiStopped,
      record: (input) =>
        rt.execute('hr.budget.brief.audit', input, {
          actor: asMfa(userId),
          orgId,
          idempotencyKey: randomUUID(),
        }),
    });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      deptMgrA,
      branchMgrA,
      staff,
      viewer,
      deptAId,
      locAId,
      exec,
      query,
      postRevenueVoucher,
      budgetPorts,
    };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const rootPool = createPool({ connectionString: ADMIN as string, max: 2 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    rt = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      sessions: createSessionStatusSource('off'),
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });

    workerRt = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS,
      subjectVault,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 2 });
      await rootPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await rootPool.end();
    }
  });

  it('computes 3/6/12M cash outflow with offers, raises, exits, Tet cliff, Finance ledger bridge, and graceful apps_off fallback', async () => {
    const o = await setupOrg('forecast');

    // Active employee with recurring allowance + probation step-up + issued addendum raise.
    const emp1 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nguyen Van Ky Su Bi Mat',
      departmentId: o.deptAId!,
      homeLocationId: o.locAId!,
      jobTitle: 'Senior Engineer',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '30000000',
      },
    });

    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: emp1.employeeId,
      code: 'lunch',
      label: 'Phu cap an trua',
      amount: '1000000',
    });

    // Scheduled exit employee leaving end of 2027-01.
    const emp2 = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Thi Sap Nghi Bi Mat',
      departmentId: o.deptAId!,
      homeLocationId: o.locAId!,
      jobTitle: 'Operations Specialist',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2027-01-31' WHERE org_id = $1 AND id = $2`,
      [o.orgId, emp2.employeeId],
    );

    // Future-dated active hire starting 2027-02-01 MUST NOT be charged in 2026-12 or 2027-01.
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Le Van Tuong Lai Bi Mat',
      departmentId: o.deptAId!,
      homeLocationId: o.locAId!,
      jobTitle: 'Future Hire',
      employment: {
        effectiveFrom: '2027-02-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '18000000',
      },
    });

    // Issued contract addendum raising emp1 base wage to 40,000,000 effective 2027-01-01.
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, previous_pay_rate, new_pay_rate, status, issued_at)
       VALUES ($1, $2, $3, $4, 'PL-2027-01', '2027-01-01', 'Tang luong dinh ky', 30000000, 40000000, 'issued', now())`,
      [o.orgId, randomUUID(), o.legalEntityId, emp1.employeeId],
    );

    // Accepted job offer starting 2027-01-01 (probation 2 months @ 85%, full 20,000,000).
    // Also insert an earlier superseded 'sent' offer for the same candidate (must deduplicate to 1)
    // and an offer for a rejected candidate (must be excluded).
    const openId = randomUUID();
    const candId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, budget_min_wage, budget_max_wage, status)
       VALUES ($1, $2, $3, $4, 'Backend Engineer', 'I', 18000000, 22000000, 'open')`,
      [o.orgId, openId, o.legalEntityId, o.deptAId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Nhan Offer Bi Mat', 'offer')`,
      [o.orgId, candId, o.legalEntityId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, probation_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-2027-00-OLD', 'Superseded Offer', 18000000, 15300000, 0, 2, '2027-01-01', 'sent')`,
      [o.orgId, o.legalEntityId, candId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, probation_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-2027-01', 'Backend Engineer', 20000000, 17000000, 0, 2, '2027-01-01', 'accepted')`,
      [o.orgId, o.legalEntityId, candId, openId],
    );

    const rejectedCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Bi Tu Choi', 'rejected')`,
      [o.orgId, rejectedCandId, o.legalEntityId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-2027-REJ', 'Rejected Candidate Offer', 25000000, 0, 0, '2027-01-01', 'sent')`,
      [o.orgId, o.legalEntityId, rejectedCandId, openId],
    );

    // Already-hired candidate offer MUST NOT double count.
    const hiredCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage, hired_employee_id)
       VALUES ($1, $2, $3, $4, 'Ung Vien Da Nhan Viec', 'hired', $5)`,
      [o.orgId, hiredCandId, o.legalEntityId, openId, emp1.employeeId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-2026-OLD', 'Already Hired', 30000000, 0, 0, '2026-10-01', 'accepted')`,
      [o.orgId, o.legalEntityId, hiredCandId, openId],
    );

    // Org budget plan + department plan + manual fallback target revenue.
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '50000000',
      targetRevenueVnd: '200000000',
      targetPayrollPctOfRevenue: '25',
      employerBurdenIncluded: true,
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'department',
      departmentId: o.deptAId!,
      payrollCapVnd: '45000000',
      employerBurdenIncluded: true,
    });

    // Post live Finance revenue in 2026-12 (150,000,000 VND cash + revenue).
    await o.postRevenueVoucher('2026-12-10', '150000000');

    // Non-admin RBAC denial on forecast.get.
    for (const denied of [o.deptMgrA, o.branchMgrA, o.staff, o.viewer]) {
      await expect(
        o.query(denied, 'hr.budget.forecast.get', { startMonth: '2026-12', horizonMonths: 6 }),
      ).rejects.toThrow();
    }

    const forecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 6,
      includeTetAccrual: true,
      tetPayoutMonth: '2027-01',
      tetBonusMonths: '1',
      includePendingOffers: true,
      includePlannedHeadcount: false,
    });

    expect(forecast.months).toHaveLength(6);
    expect(forecast.revenueBridge.revenueSource).toBe('finance_ledger');
    expect(forecast.revenueBridge.financeAppEnabled).toBe(true);
    expect(forecast.revenueBridge.monthlyRevenueVnd).toBe('150000000');
    expect(forecast.revenueBridge.cashBalanceVnd).toBe('150000000');
    expect(forecast.revenueBridge.exceedsTargetRatio).toBe(true);
    expect(forecast.hasDepartments).toBe(true);
    expect(forecast.hasBranches).toBe(true);
    expect(forecast.departmentSplits).toHaveLength(1);
    expect(forecast.branchSplits).toHaveLength(1);
    expect(forecast.currentMonthVariance.status).toBe('over_budget');

    // Verify month 2026-12 (2 active employees, 0 offers, future-dated Feb hire excluded) vs
    // 2027-01 (addendum raise + accepted offer + Tet cliff, future hire still excluded) vs
    // 2027-02 (emp2 exited 2027-01-31 + future-dated hire starts 2027-02-01 -> 2 active + 1 offer).
    const dec = forecast.months[0]!;
    const jan = forecast.months[1]!;
    const feb = forecast.months[2]!;
    expect(dec.activeHeadcount).toBe(2);
    expect(dec.committedOfferHeadcount).toBe(0);
    expect(jan.activeHeadcount).toBe(2);
    expect(jan.committedOfferHeadcount).toBe(1);
    expect(jan.isTetPayoutMonth).toBe(true);
    expect(money(jan.tetPayoutCliffVnd).gt(0)).toBe(true);
    expect(jan.isCashCliff60d).toBe(true);
    expect(jan.cliffReasons).toContain('tet_payout');
    expect(jan.cliffReasons).toContain('committed_offers');
    expect(jan.cliffReasons).toContain('scheduled_raises');
    expect(feb.activeHeadcount).toBe(2); // emp2 exited 2027-01-31, future hire starts 2027-02-01
    expect(feb.committedOfferHeadcount).toBe(1);
    expect(forecast.cashCliffs60d.some((c) => c.month === '2027-01')).toBe(true);

    // Verify committedPipeline excludes already-hired, rejected-candidate, and superseded duplicate offers.
    expect(forecast.committedPipeline.some((p) => p.label === 'Already Hired')).toBe(false);
    expect(forecast.committedPipeline.some((p) => p.label === 'Rejected Candidate Offer')).toBe(false);
    expect(forecast.committedPipeline.some((p) => p.label === 'Superseded Offer')).toBe(false);
    expect(forecast.committedPipeline.filter((p) => p.itemKind === 'committed_offer')).toHaveLength(1);
    expect(forecast.committedPipeline.some((p) => p.itemKind === 'contract_addendum_raise')).toBe(true);
    expect(forecast.committedPipeline.some((p) => p.itemKind === 'scheduled_exit')).toBe(true);

    // Sensitive query hr.budget.forecast.get writes read-audit row.
    const { rows: forecastAudits } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.budget.forecast.get'`,
      [o.orgId],
    );
    expect(forecastAudits.length).toBeGreaterThanOrEqual(1);

    // All 3 deterministic checks triggered with llmCost: 0.
    expect(forecast.checks.map((c) => c.code)).toEqual([
      'budget_overrun',
      'payroll_revenue_ratio_spike',
      'cash_cliff_60d',
    ]);
    for (const chk of forecast.checks) {
      expect(chk.llmCost).toBe(0);
      expect(chk.severity).toBe('warn');
    }

    // Turn Finance off in apps_off -> gracefully falls back to manual_target (200,000,000 VND).
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'finance') WHERE org_id = $1`,
      [o.orgId],
    );
    const offForecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 3,
    });
    expect(offForecast.revenueBridge.financeAppEnabled).toBe(false);
    expect(offForecast.revenueBridge.revenueSource).toBe('manual_target');
    expect(offForecast.revenueBridge.monthlyRevenueVnd).toBe('200000000');
    expect(offForecast.revenueBridge.cashBalanceVnd).toBeNull();

    // 1-person OPC with 0 departments & 0 branches auto-omits splits cleanly.
    const opc = await setupOrg('opc', { withDeptsAndBranches: false });
    const opcForecast = await opc.query<HrBudgetForecastResult>(opc.owner, 'hr.budget.forecast.get', {
      startMonth: '2026-12',
      horizonMonths: 12,
    });
    expect(opcForecast.months).toHaveLength(12);
    expect(opcForecast.hasDepartments).toBe(false);
    expect(opcForecast.hasBranches).toBe(false);
    expect(opcForecast.departmentSplits).toEqual([]);
    expect(opcForecast.branchSplits).toEqual([]);
    expect(opcForecast.revenueBridge.revenueSource).toBe('unavailable');
  });

  it('simulates "+1 Hire" cost + cash runway impact with Finance on and budget-only fallback when Finance is off', async () => {
    const o = await setupOrg('sim');
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Hien Huu Sim',
      departmentId: o.deptAId!,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '45000000',
      employerBurdenIncluded: true,
    });
    await o.postRevenueVoucher('2026-12-05', '300000000');

    // Non-admin denied.
    await expect(
      o.query(o.deptMgrA, 'hr.budget.simulate_hire', {
        month: '2026-12',
        monthlyGrossVnd: '20000000',
      }),
    ).rejects.toThrow();

    const simLive = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-12',
      monthlyGrossVnd: '20000000',
      count: 1,
      region: 'I',
    });
    const expectedBurden = calculateEmployerStatutoryBurden({
      month: '2026-12',
      monthlyGrossVnd: '20000000',
      region: 'I',
    });
    expect(simLive.cashReserveSource).toBe('finance_ledger');
    expect(simLive.cashReserveVnd).toBe('300000000');
    expect(simLive.simulation.perHireEmployerBurdenVnd).toBe(expectedBurden.employerBurdenTotalVnd);
    expect(simLive.simulation.exceedsBudget).toBe(true);
    expect(simLive.simulation.runwayMonthsBefore).not.toBeNull();
    expect(simLive.simulation.runwayMonthsAfter).not.toBeNull();
    expect(money(simLive.simulation.runwayDeltaMonths!).isNegative()).toBe(true);

    // Unknown/invalid departmentId rejects instead of silently falling back to org variance.
    await expect(
      o.query(o.owner, 'hr.budget.simulate_hire', {
        legalEntityId: o.legalEntityId,
        month: '2026-12',
        departmentId: randomUUID(),
        monthlyGrossVnd: '20000000',
      }),
    ).rejects.toThrow();

    // Disable Finance -> budget-only delta with null runway unless manualCashReserveVnd supplied.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'finance') WHERE org_id = $1`,
      [o.orgId],
    );
    const simOff = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-12',
      monthlyGrossVnd: '20000000',
    });
    expect(simOff.cashReserveSource).toBe('unavailable');
    expect(simOff.simulation.runwayMonthsAfter).toBeNull();
    expect(simOff.simulation.exceedsBudget).toBe(true);
  });

  it('evaluates non-blocking advisory budget checks for job_opening and payroll_run without ever blocking', async () => {
    const o = await setupOrg('advisory');
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Advisory',
      departmentId: o.deptAId!,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '35000000',
      employerBurdenIncluded: true,
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'Engineer',
      approvedHeadcount: 1,
    });

    const openId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, budget_min_wage, budget_max_wage, status)
       VALUES ($1, $2, $3, $4, 'Extra Engineer', 'I', 18000000, 22000000, 'open')`,
      [o.orgId, openId, o.legalEntityId, o.deptAId],
    );

    const openAdv = await o.query<HrBudgetAdvisoryCheckResult>(o.owner, 'hr.budget.advisory_check', {
      legalEntityId: o.legalEntityId,
      targetKind: 'job_opening',
      month: '2026-12',
      jobOpeningId: openId,
      proposedHeadcount: 1,
    });
    expect(openAdv.advisoryOnly).toBe(true);
    expect(openAdv.blocked).toBe(false);
    expect(openAdv.advisoryStatus).toBe('over_budget');
    expect(openAdv.exceedsPayrollCap).toBe(true);
    expect(openAdv.exceedsHeadcountPlan).toBe(true);
    expect(openAdv.reasons).toContain('payroll_cap_exceeded');
    expect(openAdv.reasons).toContain('headcount_slots_exceeded');

    // Payroll run advisory check stays within_budget even when an unrelated job_opening exceeds headcount slots.
    const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
      legalEntityId: o.legalEntityId,
      month: '2026-12',
    });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.recalculate', { runId: run.runId });

    const runAdv = await o.query<HrBudgetAdvisoryCheckResult>(o.owner, 'hr.budget.advisory_check', {
      legalEntityId: o.legalEntityId,
      targetKind: 'payroll_run',
      payrollRunId: run.runId,
    });
    expect(runAdv.advisoryOnly).toBe(true);
    expect(runAdv.blocked).toBe(false);
    expect(runAdv.month).toBe('2026-12');
    expect(runAdv.exceedsHeadcountPlan).toBe(false);
    expect(runAdv.advisoryStatus).toBe('within_budget');
  });

  it('exports formula-safe 3-sheet XLSX neutralizing formula prefixes with zero raw VND/PII in audit_event', async () => {
    const o = await setupOrg('xlsx');
    const evilDept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: '=HYPERLINK("http://evil.test","Click")',
      code: 'EVIL',
      payFunction: 'admin',
    });
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Bi Mat XLSX',
      departmentId: evilDept.departmentId,
      jobTitle: '\t=1+1',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '25000000',
      },
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '80000000',
    });

    // Non-admin denied.
    for (const denied of [o.deptMgrA, o.branchMgrA, o.viewer]) {
      await expect(
        o.exec(denied, 'hr.budget.export_xlsx', { startMonth: '2026-12', horizonMonths: 6 }),
      ).rejects.toThrow();
    }

    const exported = await o.exec<HrBudgetExportXlsxResult>(o.owner, 'hr.budget.export_xlsx', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 6,
      lang: 'vi',
    });
    expect(exported.sheetNames).toEqual([
      'Budget vs Actual',
      'Committed Pipeline',
      '3-6-12M Cash Outflow',
    ]);
    expect(exported.monthCount).toBe(6);

    const inspected = await inspectPayrollBudgetWorkbook(Buffer.from(exported.base64, 'base64'));
    expect(inspected.sheetNames).toEqual([
      'Budget vs Actual',
      'Committed Pipeline',
      '3-6-12M Cash Outflow',
    ]);
    expect(inspected.formulaCellCount).toBe(0);
    expect(
      inspected.stringValues.some((v) => v.startsWith("'=HYPERLINK")),
    ).toBe(true);
    expect(
      inspected.stringValues.some((v) => /^[\s\t\r\n]*[=+\-@]/.test(v)),
    ).toBe(false);

    // Zero raw VND amounts or employee names in WORM audit_event (across both denied and ok rows).
    const { rows: auditRows } = await adminPool.query<{
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT outcome, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.budget.export_xlsx'`,
      [o.orgId],
    );
    expect(auditRows.filter((r) => r.outcome === 'ok')).toHaveLength(1);
    const auditJson = JSON.stringify(auditRows.map((r) => r.detail));
    expect(auditJson).not.toContain('25000000');
    expect(auditJson).not.toContain('80000000');
    expect(auditJson).not.toContain('Nhan Su Bi Mat XLSX');
  });

  it('runs Ly hr.budget_brief outside DB trx with D1..Dn/B1..Bn aliases, meter tracking, and AI-off/kill-switch/budget fallbacks', async () => {
    expect(AI_FEATURES['hr.budget_brief']).toBe('hr');
    const o = await setupOrg('lybrief');
    // A generic "Nhân sự" department name must not cause Ly's ordinary VI output ("... nhân sự.") to be falsely refused.
    await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Nhân sự',
      code: 'HR',
      payFunction: 'admin',
    });
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Tran Van Secret Name',
      departmentId: o.deptAId!,
      homeLocationId: o.locAId!,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '30000000',
      },
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '25000000',
      targetRevenueVnd: '100000000',
      targetPayrollPctOfRevenue: '20',
    });

    const statusBefore = await o.query<HrBudgetAiStatusResult>(o.owner, 'hr.budget.ai_status', {});
    expect(statusBefore.aiStopped).toBe(false);
    expect(statusBefore.aiBudgetSpent).toBe(false);

    // 1. AI-off deterministic fallback.
    const aiOff = await generateHrBudgetBrief(
      hrBudgetAi(null, new DraftBudget()),
      o.budgetPorts(o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'vi' },
    );
    expect(aiOff.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOff.tainted).toBe(true);
    expect(aiOff.humanApprovalRequired).toBe(true);
    expect(aiOff.checks).toHaveLength(3);
    expect(aiOff.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(aiOff.summary).not.toContain('Tran Van Secret Name');
    expect(aiOff.summary).not.toContain('Ky Thuat San Pham');

    // 2. Metered AI call with pseudonymized D1/B1 aliases.
    const meterCalls: string[] = [];
    const stubMeter: AiMeter = {
      admit: async (call) => {
        meterCalls.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meterCalls.push(`record:${call.feature}`);
      },
    };
    const meteredRes = await generateHrBudgetBrief(
      hrBudgetAi(
        {
          hrBudgetBrief: async (briefInput, opts) =>
            askBudgetBrief(briefInput, {
              ...opts,
              generate: async ({ prompt }) => {
                // Verify zero real names entered the prompt.
                expect(prompt).not.toContain('Tran Van Secret Name');
                expect(prompt).not.toContain('Ky Thuat San Pham');
                expect(prompt).not.toContain('Chi Nhanh Quan 1');
                expect(prompt).toContain('D1');
                expect(prompt).toContain('B1');
                return metered('hr.budget_brief', async () => ({
                  output: {
                    summary: `Kỳ ${briefInput.source.startMonth}: quỹ lương cam kết đạt ${briefInput.source.summary.actualPlusCommittedVnd} VND vượt hạn mức ${briefInput.source.summary.budgetCapVnd} VND.`,
                    highlights: [`D1 có ${briefInput.source.departmentScopes[0]!.activeHeadcount} nhân sự.`],
                    nextActions: ['Quản trị viên rà soát hạn mức quỹ lương trước khi chốt kỳ.'],
                  },
                  usage: { inputTokens: 90, outputTokens: 45 },
                }));
              },
            }),
        },
        new DraftBudget(),
      ),
      o.budgetPorts(o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'vi' },
      stubMeter,
    );
    expect(meteredRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(meterCalls).toEqual(['admit:hr.budget_brief', 'record:hr.budget_brief']);

    // 3. Budget exhausted fallback.
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudgetRes = await generateHrBudgetBrief(
      hrBudgetAi(
        {
          hrBudgetBrief: async (briefInput, opts) =>
            askBudgetBrief(briefInput, {
              ...opts,
              generate: async () =>
                metered('hr.budget_brief', async () => ({
                  output: null,
                  usage: { inputTokens: 0, outputTokens: 0 },
                })),
            }),
        },
        new DraftBudget(),
      ),
      o.budgetPorts(o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'en' },
      exhaustedMeter,
    );
    expect(overBudgetRes.ai).toEqual({ ok: false, reason: 'budget' });

    // Audit rows contain zero raw VND or employee PII, and sensitive brief.read writes before_read audit rows.
    const { rows: briefAudits } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.budget.brief.audit'`,
      [o.orgId],
    );
    expect(briefAudits.length).toBeGreaterThanOrEqual(2);
    const briefAuditJson = JSON.stringify(briefAudits);
    expect(briefAuditJson).not.toContain('30000000');
    expect(briefAuditJson).not.toContain('Tran Van Secret Name');

    const { rows: briefReadAudits } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'hr.budget.brief.read'`,
      [o.orgId],
    );
    expect(briefReadAudits.length).toBeGreaterThanOrEqual(2);
  });

  it('emits content-free Vy watches (payroll-budget-overrun, hiring-budget-alert) and Stage 37 notifications with strict salary isolation', async () => {
    const o = await setupOrg('watches');
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Watch Bi Mat',
      departmentId: o.deptAId!,
      homeLocationId: o.locAId!,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '30000000',
      },
    });

    // Save budget plan with cap below active run-rate -> triggers payroll_budget_overrun watch + Stage 37 alert.
    const planRes = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '20000000',
      employerBurdenIncluded: true,
    });

    // Add an open job opening + set approved headcount = 1 while 1 active + 1 open = 2 -> triggers hiring_budget_alert.
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, legal_entity_id, department_id, title, region, status)
       VALUES ($1, $2, $3, 'Dev 2', 'I', 'open')`,
      [o.orgId, o.legalEntityId, o.deptAId],
    );
    const hcRes = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'Engineer',
      approvedHeadcount: 1,
    });

    const nowIso = '2026-12-15T09:00:00+07:00';

    // Owner sees BOTH watches, zero VND/PII.
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: nowIso });
    expect(ownerFeed.llmCost).toBe(0);
    expect(ownerFeed.items.find((i) => i.id === 'payroll-budget-overrun')).toMatchObject({
      category: 'payroll_budget_overrun',
      href: '/hr/payroll',
      tabHint: 'budget',
      severity: 'critical',
    });
    expect(ownerFeed.items.find((i) => i.id === 'hiring-budget-alert')).toMatchObject({
      category: 'hiring_budget_alert',
      href: '/hr/payroll',
      tabHint: 'budget',
      severity: 'critical',
    });
    const ownerFeedJson = JSON.stringify(ownerFeed);
    expect(ownerFeedJson).not.toContain('30000000');
    expect(ownerFeedJson).not.toContain('20000000');
    expect(ownerFeedJson).not.toContain('Nhan Su Watch Bi Mat');

    // L1 Dept Manager sees ONLY hiring-budget-alert (href /hr/my, tabHint headcount_slots) and NEVER payroll-budget-overrun.
    const mgrFeed = await o.query<HrActionFeedResult>(o.deptMgrA, 'hr.action_feed', {
      now: nowIso,
    });
    expect(mgrFeed.llmCost).toBe(0);
    expect(mgrFeed.items.find((i) => i.id === 'payroll-budget-overrun')).toBeUndefined();
    expect(mgrFeed.items.find((i) => i.id === 'hiring-budget-alert')).toMatchObject({
      category: 'hiring_budget_alert',
      href: '/hr/my',
      tabHint: 'headcount_slots',
    });
    const mgrFeedJson = JSON.stringify(mgrFeed);
    expect(mgrFeedJson).not.toContain('30000000');
    expect(mgrFeedJson).not.toContain('20000000');
    expect(mgrFeedJson).not.toContain('Nhan Su Watch Bi Mat');

    // Regular staff and viewer get empty watches.
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', {
      now: nowIso,
    });
    expect(viewerFeed.items).toEqual([]);

    // Stage 37 content-free notifications:
    // 1. payroll_budget_overrun -> strictly admin (owner emitted it so actor skipped), NEVER deptMgrA or branchMgrA.
    const { rows: overrunOutbox } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'hr.approval.waiting'
         AND payload->>'requestKind' = 'payroll_budget_overrun'
         AND payload->>'requestId' = $2`,
      [o.orgId, planRes.plan.id],
    );
    expect(overrunOutbox).toHaveLength(1);
    await workerRt.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: overrunOutbox[0]!.id },
      { actor: asSystem, orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const { rows: overrunNotifs } = await adminPool.query<{
      user_id: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT user_id, detail FROM ludy_kernel.notification
       WHERE org_id = $1 AND dedupe_key = $2`,
      [o.orgId, `hr_approval_waiting:payroll_budget_overrun:${planRes.plan.id}:${overrunOutbox[0]!.id}`],
    );
    const overrunUsers = new Set(overrunNotifs.map((r) => r.user_id));
    expect(overrunUsers.has(o.admin)).toBe(true);
    expect(overrunUsers.has(o.deptMgrA)).toBe(false);
    expect(overrunUsers.has(o.branchMgrA)).toBe(false);
    expect(overrunUsers.has(o.staff)).toBe(false);
    for (const row of overrunNotifs) expect(row.detail).toEqual({});

    // 2. hiring_budget_alert -> admin + scoped deptMgrA, NEVER branchMgrA or staff, detail strictly {}.
    const { rows: hiringOutbox } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'hr.approval.waiting'
         AND payload->>'requestKind' = 'hiring_budget_alert'
         AND payload->>'requestId' = $2`,
      [o.orgId, hcRes.line.id],
    );
    expect(hiringOutbox).toHaveLength(1);
    await workerRt.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: hiringOutbox[0]!.id },
      { actor: asSystem, orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const { rows: hiringNotifs } = await adminPool.query<{
      user_id: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT user_id, detail FROM ludy_kernel.notification
       WHERE org_id = $1 AND dedupe_key = $2`,
      [o.orgId, `hr_approval_waiting:hiring_budget_alert:${hcRes.line.id}:${hiringOutbox[0]!.id}`],
    );
    const hiringUsers = new Set(hiringNotifs.map((r) => r.user_id));
    expect(hiringUsers.has(o.admin)).toBe(true);
    expect(hiringUsers.has(o.deptMgrA)).toBe(true);
    expect(hiringUsers.has(o.branchMgrA)).toBe(false);
    expect(hiringUsers.has(o.staff)).toBe(false);
    for (const row of hiringNotifs) expect(row.detail).toEqual({});
  });

  it('keeps dept runway entity-wide, respects employerBurdenIncluded=false, handles pre-2026 plans cleanly, and projects next-year & unpriced-role headcount lines', async () => {
    const o = await setupOrg('edge-cases');
    const deptSales = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kinh Doanh',
      code: 'SALES',
      payFunction: 'sales',
    });

    // Dept A has 1 Engineer (10M); Dept Sales has 1 big earner (90M) so Dept A is ~10% of org payroll.
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Ky Su Dept A',
      departmentId: o.deptAId!,
      jobTitle: 'Engineer',
      employment: {
        effectiveFrom: '2025-06-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '10000000',
      },
    });
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Truong Phong Sales',
      departmentId: deptSales.departmentId,
      jobTitle: 'Sales Lead',
      employment: {
        effectiveFrom: '2025-06-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '90000000',
      },
    });

    // 1. Pre-2026 plan save must NEVER fail with 500 PayrollRefusedError; forecast for 2025-12 maps to 422 HR_BUDGET_RULE_UNAVAILABLE.
    const plan2025 = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2025,
      periodMonth: '2025-12',
      scopeType: 'org',
      payrollCapVnd: '50000000',
      employerBurdenIncluded: true,
    });
    expect(plan2025.plan.fiscalYear).toBe(2025);
    await expect(
      o.query(o.owner, 'hr.budget.forecast.get', {
        legalEntityId: o.legalEntityId,
        startMonth: '2025-12',
        horizonMonths: 3,
      }),
    ).rejects.toMatchObject({ code: 'HR_BUDGET_RULE_UNAVAILABLE', status: 422 });

    // 2. Gross-only cap (employerBurdenIncluded: false) = 115M (total gross = 100M, burden-inclusive > 120M).
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '115000000',
      employerBurdenIncluded: false,
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'department',
      departmentId: o.deptAId!,
      payrollCapVnd: '25000000',
      employerBurdenIncluded: false,
    });
    await o.postRevenueVoucher('2026-12-05', '600000000');

    // 3. Unpriced filled "Engineer" (approved=1, plannedMonthlyGrossVnd=null) + priced vacant "Sales" (approved=2, 15M) in 2026
    //    AND 2027 hiring plan ("Support", approved=1, 12M starting 2027-02).
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'Engineer',
      approvedHeadcount: 1,
      plannedMonthlyGrossVnd: null,
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'Sales',
      approvedHeadcount: 2,
      plannedStartMonth: '2026-12',
      plannedMonthlyGrossVnd: '15000000',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2027,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'Support',
      approvedHeadcount: 2,
      plannedStartMonth: '2027-02',
      plannedMonthlyGrossVnd: '12000000',
    });

    const forecastGrossOnly = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 12,
      includeTetAccrual: false,
      includePlannedHeadcount: true,
    });
    // Gross-only cap 115M vs active gross 100M => currentMonthVariance is within_budget (+15M),
    // and month 0 plannedHireHeadcount = 2 ("Sales" NOT wiped out by unpriced "Engineer").
    expect(forecastGrossOnly.currentMonthVariance.status).toBe('within_budget');
    expect(forecastGrossOnly.currentMonthVariance.varianceVsCommittedVnd).toBe('15000000');
    expect(forecastGrossOnly.months[0]!.plannedHireHeadcount).toBe(2);
    // Month 0 budgetVarianceVnd uses gross-only basis (115M - (100M + 30M) = -15M, NOT subtracting employer burden).
    expect(forecastGrossOnly.months[0]!.budgetVarianceVnd).toBe('-15000000');
    // Month 2 (2027-02) projects the 2027 "Support" hiring plan (1 unfilled after 1 active dept employee = 1, 12M gross).
    const feb2027 = forecastGrossOnly.months[2]!;
    expect(feb2027.month).toBe('2027-02');
    expect(feb2027.plannedHireHeadcount).toBe(1);
    expect(feb2027.plannedHireGrossVnd).toBe('12000000');

    // 4. Simulator: dept-scoped runway must equal org-scoped runway (entity-wide burden-inclusive burn),
    //    and gross-only dept cap (25M vs 10M + 12M = 22M) must NOT false-trigger exceedsBudget!
    const orgSim = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-12',
      monthlyGrossVnd: '12000000',
      count: 1,
    });
    const deptSim = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-12',
      departmentId: o.deptAId!,
      monthlyGrossVnd: '12000000',
      count: 1,
    });
    expect(deptSim.simulation.runwayMonthsBefore).toBe(orgSim.simulation.runwayMonthsBefore);
    expect(deptSim.simulation.runwayMonthsAfter).toBe(orgSim.simulation.runwayMonthsAfter);
    expect(deptSim.simulation.exceedsBudget).toBe(false);
    expect(deptSim.simulation.budgetVarianceAfterVnd).toBe('3000000');
  });

  it('costs hourly and piece-rate staff accurately, respects allowance date windows, prevents dept-to-org year-boundary double-counting, and scopes annual overrun alerts to fiscal year', async () => {
    const o = await setupOrg('basis-allowances-fy');

    // 1. Hourly employee (50,000 VND/h * 8h * 22d = 8,800,000 VND/month) + hourly addendum raising to 80,000 VND/h (14,080,000 VND/month) on 2027-01-01.
    const hourlyEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Vien Theo Gio',
      departmentId: o.deptAId!,
      jobTitle: 'Barista',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        payBasis: 'hourly',
        hourlyRate: '50000',
        scheduledHoursPerDay: '8',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, previous_pay_rate, new_pay_rate, status, issued_at)
       VALUES ($1, $2, $3, $4, 'PL-H-01', '2027-01-01', 'Tang luong gio', 50000, 80000, 'issued', now())`,
      [o.orgId, randomUUID(), o.legalEntityId, hourlyEmp.employeeId],
    );

    // Expiring allowance (1,000,000 ends 2026-12-31) + starting allowance (2,000,000 starts 2027-01-01).
    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: hourlyEmp.employeeId,
      code: 'lunch',
      label: 'Phu cap het han',
      amount: '1000000',
      effectiveFrom: '2026-10-01',
      effectiveTo: '2026-12-31',
    });
    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: hourlyEmp.employeeId,
      code: 'transport',
      label: 'Phu cap moi 2027',
      amount: '2000000',
      effectiveFrom: '2027-01-01',
    });

    // 2. Piece-rate employee whose latest locked run had 12,000,000 VND base piece pay + 1M allowance + 2M one-off bonus (= 15M gross),
    //    plus a 1,000,000 VND non-contract allowance (namedInContract: false -> NOT counted twice and NOT insured!).
    const pieceEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Vien Khoan San Pham',
      departmentId: o.deptAId!,
      jobTitle: 'Assembler',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        payBasis: 'piece_rate',
        pieceRate: '10000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.allowance.create', {
      employeeId: pieceEmp.employeeId,
      code: 'other',
      label: 'Phu cap ngoai hop dong',
      amount: '1000000',
      namedInContract: false,
      effectiveFrom: '2026-10-01',
    });
    const pieceEmploymentId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [o.orgId, pieceEmp.employeeId],
      )
    ).rows[0]!.id;
    const lockedRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-11', 'draft', 22, $4)`,
      [o.orgId, lockedRunId, o.legalEntityId, o.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, legal_entity_id, run_id, employee_id, employment_id, kind, status, inputs, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, breakdown, created_by)
       VALUES ($1, $2, $3, $4, $5, 'pay', 'calculated', '{"pieceCount":"1200"}'::jsonb, 15000000, 1260000, 2580000, 240000, 0, 0, 13740000, 17820000, '{"pay":{"baseWage":"12000000","bonus":"2000000"}}'::jsonb, $6)`,
      [o.orgId, o.legalEntityId, lockedRunId, pieceEmp.employeeId, pieceEmploymentId, o.owner],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [o.orgId, lockedRunId, o.owner],
    );

    // 2b. Hourly worker in probation (45,000 VND/h probation -> 7,920,000/mo, NOT 45,000 VND/mo; full 50,000 VND/h -> 8,800,000/mo after 2026-12-31).
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Vien Thu Viec Theo Gio',
      departmentId: o.deptAId!,
      jobTitle: 'Junior Barista',
      employment: {
        effectiveFrom: '2026-11-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        payBasis: 'hourly',
        hourlyRate: '50000',
        scheduledHoursPerDay: '8',
        probationRoleTier: 'enterprise_manager',
        probationEndOn: '2026-12-31',
        probationWage: '45000',
      },
    });

    // 3. Expired 'sent' offer MUST NOT count in committed pipeline or outflow.
    const openId = randomUUID();
    const expiredCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, status)
       VALUES ($1, $2, $3, $4, 'Expired Role', 'I', 'open')`,
      [o.orgId, openId, o.legalEntityId, o.deptAId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Offer Het Han', 'offer')`,
      [o.orgId, expiredCandId, o.legalEntityId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, expires_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-EXPIRED', 'Expired Offer', 25000000, 0, 0, '2026-12-01', '2026-01-01', 'sent')`,
      [o.orgId, o.legalEntityId, expiredCandId, openId],
    );

    // 4. Dept-to-org headcount transition across fiscal year boundary (2026 dept line -> 2027 org line).
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId!,
      roleTitle: 'New Dev 2026',
      approvedHeadcount: 4, // 3 existing in deptA -> 1 unfilled in 2026-12
      plannedStartMonth: '2026-12',
      plannedMonthlyGrossVnd: '10000000',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2027,
      scopeType: 'org',
      roleTitle: 'Org Growth 2027',
      approvedHeadcount: 4, // 3 existing in org -> 1 unfilled in 2027-01 (must NOT add 2026 dept hire on top!)
      plannedStartMonth: '2027-01',
      plannedMonthlyGrossVnd: '15000000',
    });

    const forecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 3,
      includeTetAccrual: false,
      includePlannedHeadcount: true,
    });

    // Dec 2026:
    // - hourlyEmp: 8,800,000 + 1,000,000 (named_in_contract=true) = 9,800,000 gross & insurable
    // - pieceEmp: 12,000,000 (base piece pay from breakdown, NOT 15M gross!) + 1,000,000 (named_in_contract=false) = 13,000,000 gross, 12,000,000 insurable
    // - hourlyProb: 45,000 * 8 * 22 = 7,920,000 probation gross & insurable (NOT 45,000!)
    // Total Dec active gross = 9,800,000 + 13,000,000 + 7,920,000 = 30,720,000.
    // Total Dec insurable = 9,800,000 + 12,000,000 + 7,920,000 = 29,720,000 -> 23.5% burden = 6,984,200 (1M non-contract allowance excluded!).
    expect(forecast.months[0]!.activeGrossVnd).toBe('30720000');
    expect(forecast.months[0]!.activeEmployerBurdenVnd).toBe('6984200');
    expect(forecast.months[0]!.committedOfferHeadcount).toBe(0);
    expect(forecast.months[0]!.plannedHireHeadcount).toBe(1);
    expect(forecast.months[0]!.plannedHireGrossVnd).toBe('10000000');

    // Jan 2027:
    // - hourlyEmp: 14,080,000 + 2,000,000 new allowance (expiring 1M dropped) = 16,080,000
    // - pieceEmp: 12,000,000 + 1,000,000 = 13,000,000
    // - hourlyProb converted to full 50,000 * 8 * 22 = 8,800,000
    // Total Jan active gross = 16,080,000 + 13,000,000 + 8,800,000 = 37,880,000.
    // Planned hires = ONLY 1 from 2027 org line (15,000,000), NOT 2!
    expect(forecast.months[1]!.activeGrossVnd).toBe('37880000');
    expect(forecast.months[1]!.plannedHireHeadcount).toBe(1);
    expect(forecast.months[1]!.plannedHireGrossVnd).toBe('15000000');

    // 5. Annual plan overrun alert checks its own fiscal year (2027-01), NOT 2026-12.
    // 2026 cap is tight (10M/mo -> over budget), but 2027 annual cap is generous (600M/yr = 50M/mo -> within budget).
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '10000000',
    });
    const plan2027 = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2027,
      periodMonth: null,
      scopeType: 'org',
      payrollCapVnd: '600000000',
    });
    const { rows: spurious2027Alerts } = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.outbox_event
       WHERE org_id = $1 AND type = 'hr.approval.waiting'
         AND payload->>'requestKind' = 'payroll_budget_overrun'
         AND payload->>'requestId' = $2`,
      [o.orgId, plan2027.plan.id],
    );
    expect(spurious2027Alerts).toHaveLength(0);

    // 6. Contract transition 'none' -> 'fixed_term' at the SAME wage starts employer burden on effective date,
    //    and a synced piece-rate employment raise (10,000 -> 12,000) scales locked base pay to 14,400,000!
    const convEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Vien Chuyen Hop Dong',
      departmentId: o.deptAId!,
      jobTitle: 'Contractor To Staff',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'none',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employment.add', {
      employeeId: convEmp.employeeId,
      effectiveFrom: '2027-01-01',
      contractType: 'fixed_term',
      region: 'I',
      baseWage: '20000000',
    });
    await o.exec(o.owner, 'hr.payroll.employment.add', {
      employeeId: pieceEmp.employeeId,
      effectiveFrom: '2027-01-01',
      contractType: 'fixed_term',
      region: 'I',
      payBasis: 'piece_rate',
      pieceRate: '12000',
    });

    const transitionForecast = await o.query<HrBudgetForecastResult>(
      o.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: o.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    // Dec 2026: convEmp has contract_type='none' -> 0 burden added (still 6,984,200); active gross + 20,000,000 = 50,720,000.
    expect(transitionForecast.months[0]!.activeGrossVnd).toBe('50720000');
    expect(transitionForecast.months[0]!.activeEmployerBurdenVnd).toBe('6984200');
    // Jan 2027:
    // - pieceEmp scaled from 12,000,000 * (12,000 / 10,000) = 14,400,000 (+ 1M non-contract allowance = 15,400,000 gross)
    // - convEmp now fixed_term -> adds 23.5% * 20,000,000 = 4,700,000 burden!
    // Total Jan gross = 16,080,000 (hourlyEmp) + 15,400,000 (pieceEmp) + 8,800,000 (hourlyProb) + 20,000,000 (convEmp) = 60,280,000.
    // Total Jan insurable = 16,080,000 + 14,400,000 + 8,800,000 + 20,000,000 = 59,280,000 -> 23.5% = 13,930,800.
    expect(transitionForecast.months[1]!.activeGrossVnd).toBe('60280000');
    expect(transitionForecast.months[1]!.activeEmployerBurdenVnd).toBe('13930800');

    // 7. Stale 'terminate' probation review superseded by newer non-probation terms must NOT drop active employee.
    await adminPool.query(
      `INSERT INTO ludy_hr.probation_review
         (org_id, id, legal_entity_id, employee_id, period_start, period_end, probation_end_on, decision, decided_at)
       VALUES ($1, $2, $3, $4, '2026-10-01', '2026-11-30', '2026-11-30', 'terminate', '2026-11-25T00:00:00Z')`,
      [o.orgId, randomUUID(), o.legalEntityId, convEmp.employeeId],
    );
    const afterStaleReview = await o.query<HrBudgetForecastResult>(
      o.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: o.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    // convEmp has newer non-probation terms (2027-01-01 > 2026-11-30), so stale terminate review is ignored!
    expect(afterStaleReview.months[0]!.activeGrossVnd).toBe('50720000');
    expect(afterStaleReview.months[1]!.activeGrossVnd).toBe('60280000');

    // 8. Branch-scoped advisory check counts live branch opening slots and includes matched branch offers
    //    in the branch baseline without double-counting them in proposedIncrementalCost (#11499).
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Chi Nhanh Q1',
      homeLocationId: o.locAId!,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'work_location',
      workLocationId: o.locAId!,
      payrollCapVnd: '25000000',
      employerBurdenIncluded: true,
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locAId!,
      roleTitle: 'Branch Cashier',
      approvedHeadcount: 1,
    });
    const branchOpenId = randomUUID();
    const branchCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, work_location, region, budget_min_wage, budget_max_wage, status)
       VALUES ($1, $2, $3, 'Branch Cashier', 'CN-Q1', 'I', 15000000, 15000000, 'open')`,
      [o.orgId, branchOpenId, o.legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Chi Nhanh', 'offer')`,
      [o.orgId, branchCandId, o.legalEntityId, branchOpenId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-BRANCH-1', 'Branch Cashier', 15000000, 0, 0, '2026-12-01', 'accepted')`,
      [o.orgId, o.legalEntityId, branchCandId, branchOpenId],
    );
    const branchAdv = await o.query<HrBudgetAdvisoryCheckResult>(
      o.owner,
      'hr.budget.advisory_check',
      {
        legalEntityId: o.legalEntityId,
        targetKind: 'job_opening',
        month: '2026-12',
        jobOpeningId: branchOpenId,
        workLocationId: o.locAId!,
        proposedHeadcount: 1,
      },
    );
    // Branch split includes committed offers matched via work_location code 'CN-Q1' (18,525,000 active + 18,525,000 offer = 37,050,000),
    // so 1 proposed hire is already covered by the committed offer (no double-count), and open branch opening counts toward headcount slots.
    expect(branchAdv.currentCommittedPayrollVnd).toBe('37050000');
    expect(branchAdv.proposedIncrementalCostVnd).toBe('0');
    expect(branchAdv.projectedTotalPayrollVnd).toBe('37050000');
    expect(branchAdv.openJobOpeningCount).toBe(1);
    expect(branchAdv.exceedsPayrollCap).toBe(true);
    expect(branchAdv.exceedsHeadcountPlan).toBe(true);
    expect(branchAdv.advisoryStatus).toBe('over_budget');

    // Requesting 2 headcount on the same branch opening adds only the 1 uncommitted slot (18,525,000).
    const branchAdvTwo = await o.query<HrBudgetAdvisoryCheckResult>(
      o.owner,
      'hr.budget.advisory_check',
      {
        legalEntityId: o.legalEntityId,
        targetKind: 'job_opening',
        month: '2026-12',
        jobOpeningId: branchOpenId,
        workLocationId: o.locAId!,
        proposedHeadcount: 2,
      },
    );
    expect(branchAdvTwo.currentCommittedPayrollVnd).toBe('37050000');
    expect(branchAdvTwo.proposedIncrementalCostVnd).toBe('18525000');
    expect(branchAdvTwo.projectedTotalPayrollVnd).toBe('55575000');

    // 9. Prior 3-month Payroll % of Revenue baseline uses startMonth's employerBurdenIncluded basis (no false spike across mixed plans).
    const flatOrg = await setupOrg('flat-basis', { withDeptsAndBranches: false });
    const flatEmp = await flatOrg.exec<HrWritten>(flatOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: flatOrg.legalEntityId,
      displayName: 'Nhan Su Flat Ratio',
      employment: {
        effectiveFrom: '2026-08-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    const flatEmpRowId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [flatOrg.orgId, flatEmp.employeeId],
      )
    ).rows[0]!.id;
    // Prior month 2026-10 has gross-only plan (employerBurdenIncluded: false), while 2026-11 has burden-inclusive plan (true),
    // with identical 100M manual target revenue and identical payroll (20M gross, 24.7M employer_cost).
    await flatOrg.exec<HrBudgetPlanActionResult>(flatOrg.owner, 'hr.budget.plan.upsert', {
      legalEntityId: flatOrg.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-10',
      scopeType: 'org',
      payrollCapVnd: '30000000',
      targetRevenueVnd: '100000000',
      employerBurdenIncluded: false,
    });
    await flatOrg.exec<HrBudgetPlanActionResult>(flatOrg.owner, 'hr.budget.plan.upsert', {
      legalEntityId: flatOrg.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-11',
      scopeType: 'org',
      payrollCapVnd: '30000000',
      targetRevenueVnd: '100000000',
      employerBurdenIncluded: true,
    });
    const octRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-10', 'draft', 22, $4)`,
      [flatOrg.orgId, octRunId, flatOrg.legalEntityId, flatOrg.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, legal_entity_id, run_id, employee_id, employment_id, kind, status, inputs, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, created_by)
       VALUES ($1, $2, $3, $4, $5, 'pay', 'calculated', '{}'::jsonb, 20000000, 2100000, 4300000, 400000, 0, 0, 17900000, 24700000, $6)`,
      [flatOrg.orgId, flatOrg.legalEntityId, octRunId, flatEmp.employeeId, flatEmpRowId, flatOrg.owner],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [flatOrg.orgId, octRunId, flatOrg.owner],
    );
    const flatForecast = await flatOrg.query<HrBudgetForecastResult>(
      flatOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: flatOrg.legalEntityId,
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    expect(flatForecast.revenueBridge.payrollPctOfRevenue).toBe('24.70');
    expect(flatForecast.revenueBridge.prior3MonthAvgPayrollPct).toBe('24.70');
    expect(flatForecast.revenueBridge.ratioSpikePp).toBe('0.00');

    // 10. Negative department adjustment clamps cleanly to 0 (never throws HR_BUDGET_RULE_UNAVAILABLE),
    //     and an incomplete draft run with refused hourly pay lines falls back to active_run_rate instead of understating cost.
    const draftOrg = await setupOrg('draft-neg');
    const clawbackDept = await draftOrg.exec<HrDepartmentWritten>(draftOrg.owner, 'hr.department.add', {
      name: 'Phong Boi Hoan',
      code: 'CLAW',
      payFunction: 'admin',
    });
    const exitedEmp = await draftOrg.exec<HrWritten>(draftOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: draftOrg.legalEntityId,
      displayName: 'Nhan Su Da Nghi Clawback',
      departmentId: clawbackDept.departmentId,
      employment: {
        effectiveFrom: '2026-06-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2026-10-31' WHERE org_id = $1 AND id = $2`,
      [draftOrg.orgId, exitedEmp.employeeId],
    );
    const salariedEmp = await draftOrg.exec<HrWritten>(draftOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: draftOrg.legalEntityId,
      displayName: 'Nhan Su Luong Thang',
      departmentId: draftOrg.deptAId!,
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    const hourlyDraftEmp = await draftOrg.exec<HrWritten>(draftOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: draftOrg.legalEntityId,
      displayName: 'Nhan Su Gio Refused',
      departmentId: draftOrg.deptAId!,
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        payBasis: 'hourly',
        hourlyRate: '50000',
        scheduledHoursPerDay: '8',
      },
    });
    // Approved Oct run + approved Nov run with negative adjustment (-2,000,000) in clawbackDept must NOT crash forecast.
    const octOrigRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-10', 'draft', 22, $4)`,
      [draftOrg.orgId, octOrigRunId, draftOrg.legalEntityId, draftOrg.owner],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [draftOrg.orgId, octOrigRunId, draftOrg.owner],
    );
    const novRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-11', 'draft', 22, $4)`,
      [draftOrg.orgId, novRunId, draftOrg.legalEntityId, draftOrg.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, legal_entity_id, run_id, employee_id, kind, status, inputs, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, adjusts_run_id, note, created_by)
       VALUES ($1, $2, $3, $4, 'adjustment', 'calculated', '{}'::jsonb, -2000000, 0, 0, 0, 0, 0, -2000000, -2000000, $5, 'Thu hoi khoan tam ung', $6)`,
      [draftOrg.orgId, draftOrg.legalEntityId, novRunId, exitedEmp.employeeId, octOrigRunId, draftOrg.owner],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run SET status = 'approved', approved_by = $3, approved_at = now(), approval = '{}'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [draftOrg.orgId, novRunId, draftOrg.owner],
    );
    const negForecast = await draftOrg.query<HrBudgetForecastResult>(
      draftOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: draftOrg.legalEntityId,
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    const clawSplit = negForecast.departmentSplits.find((d) => d.scopeId === clawbackDept.departmentId);
    expect(clawSplit?.actualPayrollVnd).toBe('0');

    // Draft Dec run where salariedEmp is calculated but hourlyDraftEmp is refused -> falls back to active_run_rate (full 28.8M + burden, NOT 20M alone).
    const decDraftRunId = randomUUID();
    const salariedRowId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [draftOrg.orgId, salariedEmp.employeeId],
      )
    ).rows[0]!.id;
    const hourlyRowId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1 AND employee_id = $2 LIMIT 1`,
        [draftOrg.orgId, hourlyDraftEmp.employeeId],
      )
    ).rows[0]!.id;
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, created_by)
       VALUES ($1, $2, $3, '2026-12', 'draft', 22, $4)`,
      [draftOrg.orgId, decDraftRunId, draftOrg.legalEntityId, draftOrg.owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_line
         (org_id, legal_entity_id, run_id, employee_id, employment_id, kind, status, inputs, gross, employee_insurance, employer_insurance, union_fee, taxable_income, pit, net, employer_cost, refusal, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'pay', 'calculated', '{}'::jsonb, 20000000, 2100000, 4300000, 400000, 0, 0, 17900000, 24700000, NULL, $8),
         ($1, $2, $3, $6, $7, 'pay', 'refused', '{}'::jsonb, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'workedHours is required for hourly payBasis', $8)`,
      [
        draftOrg.orgId,
        draftOrg.legalEntityId,
        decDraftRunId,
        salariedEmp.employeeId,
        salariedRowId,
        hourlyDraftEmp.employeeId,
        hourlyRowId,
        draftOrg.owner,
      ],
    );
    const draftFallbackForecast = await draftOrg.query<HrBudgetForecastResult>(
      draftOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: draftOrg.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    expect(draftFallbackForecast.currentMonthVariance.actualSource).toBe('active_run_rate');
    // 20,000,000 + 8,800,000 = 28,800,000 gross -> * 1.235 = 35,568,000 burden-inclusive run-rate!
    expect(draftFallbackForecast.currentMonthVariance.actualPayrollVnd).toBe('35568000');

    // 11. Next-year hiring freeze (2027 headcount line set to approvedHeadcount: 0) must NOT fall back to 2026 unfilled seats!
    await draftOrg.exec<HrHeadcountLineActionResult>(draftOrg.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: draftOrg.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: '2026 Open Role',
      approvedHeadcount: 5,
      plannedStartMonth: '2026-12',
      plannedMonthlyGrossVnd: '15000000',
    });
    await draftOrg.exec<HrHeadcountLineActionResult>(draftOrg.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: draftOrg.legalEntityId,
      fiscalYear: 2027,
      scopeType: 'org',
      roleTitle: '2027 Hiring Freeze',
      approvedHeadcount: 0,
      plannedMonthlyGrossVnd: '15000000',
    });
    const freezeForecast = await draftOrg.query<HrBudgetForecastResult>(
      draftOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: draftOrg.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: true,
      },
    );
    expect(freezeForecast.months[0]!.plannedHireHeadcount).toBe(3); // 5 approved - 2 active in 2026-12
    expect(freezeForecast.months[1]!.plannedHireHeadcount).toBe(0); // 2027 explicit hiring freeze (0 approved)

    // 12. A future-starting headcount line (plannedStartMonth: '2026-12') must NOT absorb existing staff in earlier months ('2026-11').
    const futureLineOrg = await setupOrg('future-hc-line', { withDeptsAndBranches: false });
    await futureLineOrg.exec<HrWritten>(futureLineOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: futureLineOrg.legalEntityId,
      displayName: 'Ky Su Hien Huu',
      jobTitle: 'Engineer',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await futureLineOrg.exec<HrHeadcountLineActionResult>(
      futureLineOrg.owner,
      'hr.budget.headcount.upsert',
      {
        legalEntityId: futureLineOrg.legalEntityId,
        fiscalYear: 2026,
        scopeType: 'org',
        roleTitle: 'Engineer',
        approvedHeadcount: 1,
        plannedStartMonth: null,
        plannedMonthlyGrossVnd: '20000000',
      },
    );
    await futureLineOrg.exec<HrHeadcountLineActionResult>(
      futureLineOrg.owner,
      'hr.budget.headcount.upsert',
      {
        legalEntityId: futureLineOrg.legalEntityId,
        fiscalYear: 2026,
        scopeType: 'org',
        roleTitle: 'Engineer',
        approvedHeadcount: 2,
        plannedStartMonth: '2026-12',
        plannedMonthlyGrossVnd: '20000000',
      },
    );
    const futureLineForecast = await futureLineOrg.query<HrBudgetForecastResult>(
      futureLineOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: futureLineOrg.legalEntityId,
        startMonth: '2026-11',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: true,
      },
    );
    // In 2026-11: future line (starts 2026-12) is not active yet, so existing Engineer fills the NULL-start line -> 0 planned hires!
    expect(futureLineForecast.months[0]!.plannedHireHeadcount).toBe(0);
    // In 2026-12: both lines active (3 total approved - 1 existing = 2 planned hires).
    expect(futureLineForecast.months[1]!.plannedHireHeadcount).toBe(2);

    // 13. Recurring allowance expiring mid-probation updates remaining probation months AND post-probation step-up cleanly.
    const probAllowOrg = await setupOrg('prob-allow-exp', { withDeptsAndBranches: false });
    const probAllowEmp = await probAllowOrg.exec<HrWritten>(
      probAllowOrg.owner,
      'hr.payroll.employee.add',
      {
        legalEntityId: probAllowOrg.legalEntityId,
        displayName: 'Nhan Su Thu Viec Phu Cap Han',
        jobTitle: 'Director',
        employment: {
          effectiveFrom: '2026-12-01',
          contractType: 'fixed_term',
          termMonths: 12,
          region: 'I',
          baseWage: '20000000',
          probationRoleTier: 'enterprise_manager',
          probationEndOn: '2027-01-31',
          probationWage: '17000000',
        },
      },
    );
    await probAllowOrg.exec(probAllowOrg.owner, 'hr.payroll.allowance.create', {
      employeeId: probAllowEmp.employeeId,
      code: 'transport',
      label: 'Phu cap xang xe thu viec',
      amount: '2000000',
      namedInContract: true,
      effectiveFrom: '2026-12-01',
      effectiveTo: '2026-12-31',
    });
    const probAllowForecast = await probAllowOrg.query<HrBudgetForecastResult>(
      probAllowOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: probAllowOrg.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    // 2026-12: probation 17M + 2M expiring allowance = 19M gross
    expect(probAllowForecast.months[0]!.activeGrossVnd).toBe('19000000');
    // 2027-01: still in probation, allowance expired on 2026-12-31 -> 17M gross
    expect(probAllowForecast.months[1]!.activeGrossVnd).toBe('17000000');
    // 2027-02: probation converted on 2027-02-01 -> 20M formal gross (no expired allowance)
    expect(probAllowForecast.months[2]!.activeGrossVnd).toBe('20000000');
    const probStepItem = probAllowForecast.committedPipeline.find(
      (i) => i.itemKind === 'probation_step_up' && i.id === probAllowEmp.employeeId,
    );
    expect(probStepItem?.effectiveOn).toBe('2027-02-01');
    expect(probStepItem?.monthlyGrossDeltaVnd).toBe('3000000');

    // 14. Negative net monthly revenue (sales return) must reduce ytdRevenueVnd instead of being dropped.
    const negRevOrg = await setupOrg('neg-rev-ytd', { withDeptsAndBranches: false });
    await negRevOrg.postRevenueVoucher('2026-10-10', '100000000');
    // Post a 20M sales return in 2026-11 (debit 511, credit 112) -> -20,000,000 net revenue in Nov.
    const returnVoucher: JournalVoucherRequest = {
      date: '2026-11-10',
      description: 'Hang ban tra lai 2026-11',
      lines: [
        { account: '511', debit: '20000000', credit: '0' },
        { account: '112', debit: '0', credit: '20000000' },
      ],
    };
    const { proposalId: retPropId } = await negRevOrg.exec<{ proposalId: string }>(
      negRevOrg.admin,
      'kernel.proposal.request',
      { command: 'finance.journal_voucher.record', input: returnVoucher },
    );
    const retDetail = await negRevOrg.query<{ revision: number }>(
      negRevOrg.owner,
      'kernel.inbox.get',
      { id: retPropId },
    );
    await negRevOrg.exec(negRevOrg.owner, 'kernel.proposal.approve', {
      id: retPropId,
      revision: retDetail.revision,
    });
    await negRevOrg.postRevenueVoucher('2026-12-10', '100000000');
    const negRevForecast = await negRevOrg.query<HrBudgetForecastResult>(
      negRevOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: negRevOrg.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    expect(negRevForecast.revenueBridge.revenueSource).toBe('finance_ledger');
    expect(negRevForecast.revenueBridge.monthlyRevenueVnd).toBe('100000000');
    expect(negRevForecast.revenueBridge.ytdRevenueVnd).toBe('180000000');

    // 15. 12-month forecast spanning two default Tet payout cliffs (2026-02 and 2027-01) triggers BOTH cliffs.
    await negRevOrg.exec<HrWritten>(negRevOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: negRevOrg.legalEntityId,
      displayName: 'Nhan Su Hai Ky Tet',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    const dualTetForecast = await negRevOrg.query<HrBudgetForecastResult>(
      negRevOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: negRevOrg.legalEntityId,
        startMonth: '2026-02',
        horizonMonths: 12,
        includeTetAccrual: true,
        includePlannedHeadcount: false,
      },
    );
    const tetPayoutMonthsHit = dualTetForecast.months
      .filter((m) => m.isTetPayoutMonth)
      .map((m) => m.month);
    expect(tetPayoutMonthsHit).toEqual(['2026-02', '2027-01']);
    expect(dualTetForecast.totals.totalTetPayoutCliffVnd).toBe('40000000');

    // 16. Non-positive cumulative YTD ledger revenue (negative or zero) with positive current-month revenue
    //     must preserve the exact YTD sum instead of falling back to current-month ledger revenue (#11499).
    const postSalesReturnVoucher = async (
      org: Awaited<ReturnType<typeof setupOrg>>,
      date: string,
      amount: string,
    ) => {
      const voucher: JournalVoucherRequest = {
        date,
        description: `Hang ban tra lai ${date}`,
        lines: [
          { account: '511', debit: amount, credit: '0' },
          { account: '112', debit: '0', credit: amount },
        ],
      };
      const { proposalId } = await org.exec<{ proposalId: string }>(
        org.admin,
        'kernel.proposal.request',
        { command: 'finance.journal_voucher.record', input: voucher },
      );
      const detail = await org.query<{ revision: number }>(org.owner, 'kernel.inbox.get', {
        id: proposalId,
      });
      await org.exec(org.owner, 'kernel.proposal.approve', {
        id: proposalId,
        revision: detail.revision,
      });
    };

    // Case 16a: Jan -200M return + Feb +100M sales -> Feb YTD is -100M (not +100M).
    const negYtdOrg = await setupOrg('neg-ytd-sum', { withDeptsAndBranches: false });
    await negYtdOrg.exec<HrWritten>(negYtdOrg.owner, 'hr.payroll.employee.add', {
      legalEntityId: negYtdOrg.legalEntityId,
      displayName: 'Nhan Su YTD Am',
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '20000000',
      },
    });
    await postSalesReturnVoucher(negYtdOrg, '2026-01-15', '200000000');
    await negYtdOrg.postRevenueVoucher('2026-02-15', '100000000');
    const negYtdForecast = await negYtdOrg.query<HrBudgetForecastResult>(
      negYtdOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: negYtdOrg.legalEntityId,
        startMonth: '2026-02',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    expect(negYtdForecast.revenueBridge.revenueSource).toBe('finance_ledger');
    expect(negYtdForecast.revenueBridge.monthlyRevenueVnd).toBe('100000000');
    expect(negYtdForecast.revenueBridge.ytdRevenueVnd).toBe('-100000000');
    expect(negYtdForecast.revenueBridge.payrollPctOfRevenue).toBe('24.70');

    // Case 16b: Jan -100M return + Feb +100M sales -> Feb YTD is 0 (not +100M).
    const zeroYtdOrg = await setupOrg('zero-ytd-sum', { withDeptsAndBranches: false });
    await postSalesReturnVoucher(zeroYtdOrg, '2026-01-15', '100000000');
    await zeroYtdOrg.postRevenueVoucher('2026-02-15', '100000000');
    const zeroYtdForecast = await zeroYtdOrg.query<HrBudgetForecastResult>(
      zeroYtdOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: zeroYtdOrg.legalEntityId,
        startMonth: '2026-02',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePlannedHeadcount: false,
      },
    );
    expect(zeroYtdForecast.revenueBridge.revenueSource).toBe('finance_ledger');
    expect(zeroYtdForecast.revenueBridge.monthlyRevenueVnd).toBe('100000000');
    expect(zeroYtdForecast.revenueBridge.ytdRevenueVnd).toBe('0');

    // 17. Work-location-only priced headcount lines deduct started branch offers matched by
    //     job_opening.work_location against branch code or name (trimmed, case-insensitive) (#11499).
    const branchHcOrg = await setupOrg('branch-hc-offers');
    const locB = await branchHcOrg.exec<HrWorkLocationView>(
      branchHcOrg.owner,
      'hr.workLocation.create',
      {
        name: 'Chi Nhanh Quan 7',
        code: 'CN-Q7',
        address: '200 Nguyen Van Linh',
      },
    );
    // Configure priced headcount lines ONLY at work_location scope (no org/department lines).
    await branchHcOrg.exec<HrHeadcountLineActionResult>(
      branchHcOrg.owner,
      'hr.budget.headcount.upsert',
      {
        legalEntityId: branchHcOrg.legalEntityId,
        fiscalYear: 2026,
        scopeType: 'work_location',
        workLocationId: branchHcOrg.locAId!,
        roleTitle: 'Branch Cashier',
        approvedHeadcount: 3,
        plannedStartMonth: '2026-12',
        plannedMonthlyGrossVnd: '10000000',
      },
    );
    await branchHcOrg.exec<HrHeadcountLineActionResult>(
      branchHcOrg.owner,
      'hr.budget.headcount.upsert',
      {
        legalEntityId: branchHcOrg.legalEntityId,
        fiscalYear: 2026,
        scopeType: 'work_location',
        workLocationId: locB.id,
        roleTitle: 'Branch Cashier',
        approvedHeadcount: 1,
        plannedStartMonth: '2026-12',
        plannedMonthlyGrossVnd: '10000000',
      },
    );

    // Offer 1 starts 2026-12-01, matched to locA via case-insensitive trimmed code ('  cn-q1 ').
    const locCodeOpenId = randomUUID();
    const locCodeCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, work_location, region, budget_min_wage, budget_max_wage, status)
       VALUES ($1, $2, $3, 'Branch Cashier', '  cn-q1 ', 'I', 10000000, 10000000, 'open')`,
      [branchHcOrg.orgId, locCodeOpenId, branchHcOrg.legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Q1 Code', 'offer')`,
      [branchHcOrg.orgId, locCodeCandId, branchHcOrg.legalEntityId, locCodeOpenId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-Q1-CODE', 'Branch Cashier', 10000000, 0, 0, '2026-12-01', 'accepted')`,
      [branchHcOrg.orgId, branchHcOrg.legalEntityId, locCodeCandId, locCodeOpenId],
    );

    // Offer 2 starts 2027-01-01, matched to locA via case-insensitive name ('chi nhanh quan 1').
    const locNameOpenId = randomUUID();
    const locNameCandId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, work_location, region, budget_min_wage, budget_max_wage, status)
       VALUES ($1, $2, $3, 'Store Clerk', 'chi nhanh quan 1', 'I', 10000000, 10000000, 'open')`,
      [branchHcOrg.orgId, locNameOpenId, branchHcOrg.legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Q1 Name', 'offer')`,
      [branchHcOrg.orgId, locNameCandId, branchHcOrg.legalEntityId, locNameOpenId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-Q1-NAME', 'Store Clerk', 10000000, 0, 0, '2027-01-01', 'accepted')`,
      [branchHcOrg.orgId, branchHcOrg.legalEntityId, locNameCandId, locNameOpenId],
    );

    const branchHcForecast = await branchHcOrg.query<HrBudgetForecastResult>(
      branchHcOrg.owner,
      'hr.budget.forecast.get',
      {
        legalEntityId: branchHcOrg.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 3,
        includeTetAccrual: false,
        includePendingOffers: true,
        includePlannedHeadcount: true,
      },
    );
    // 2026-12: Offer 1 started at CN-Q1 -> CN-Q1 unfilled = 3 - 1 = 2, CN-Q7 unfilled = 1 -> 3 planned hires + 1 offer = 4 total (40M gross, no double-count).
    expect(branchHcForecast.months[0]!.committedOfferHeadcount).toBe(1);
    expect(branchHcForecast.months[0]!.committedOfferGrossVnd).toBe('10000000');
    expect(branchHcForecast.months[0]!.plannedHireHeadcount).toBe(3);
    expect(branchHcForecast.months[0]!.plannedHireGrossVnd).toBe('30000000');
    expect(branchHcForecast.months[0]!.totalHeadcount).toBe(4);
    expect(branchHcForecast.months[0]!.totalGrossVnd).toBe('40000000');

    // 2027-01: Offer 2 also started at CN-Q1 -> CN-Q1 unfilled = 3 - 2 = 1, CN-Q7 unfilled = 1 -> 2 planned hires + 2 offers = 4 total (40M gross).
    expect(branchHcForecast.months[1]!.committedOfferHeadcount).toBe(2);
    expect(branchHcForecast.months[1]!.committedOfferGrossVnd).toBe('20000000');
    expect(branchHcForecast.months[1]!.plannedHireHeadcount).toBe(2);
    expect(branchHcForecast.months[1]!.plannedHireGrossVnd).toBe('20000000');
    expect(branchHcForecast.months[1]!.totalHeadcount).toBe(4);
    expect(branchHcForecast.months[1]!.totalGrossVnd).toBe('40000000');

    // Both branch-matched offers resolve work_location scope in committedPipeline.
    const offerPipelineItems = branchHcForecast.committedPipeline.filter(
      (i) => i.itemKind === 'committed_offer',
    );
    expect(offerPipelineItems).toHaveLength(2);
    for (const item of offerPipelineItems) {
      expect(item.scopeType).toBe('work_location');
      expect(item.workLocationId).toBe(branchHcOrg.locAId);
    }

    // Branch splits reconcile committedOffersVnd with deducted plannedHiresVnd so totalForecastVnd is exact.
    const locASplit = branchHcForecast.branchSplits.find((b) => b.scopeId === branchHcOrg.locAId);
    const locBSplit = branchHcForecast.branchSplits.find((b) => b.scopeId === locB.id);
    expect(locASplit).toBeDefined();
    expect(locASplit!.committedOfferHeadcount).toBe(1);
    expect(locASplit!.committedOffersVnd).toBe('12350000');
    expect(locASplit!.plannedHiresVnd).toBe('24700000');
    expect(locASplit!.actualPlusCommittedVnd).toBe('12350000');
    expect(locASplit!.totalForecastVnd).toBe('37050000');
    expect(locBSplit).toBeDefined();
    expect(locBSplit!.committedOfferHeadcount).toBe(0);
    expect(locBSplit!.committedOffersVnd).toBe('0');
    expect(locBSplit!.plannedHiresVnd).toBe('12350000');
    expect(locBSplit!.actualPlusCommittedVnd).toBe('0');
    expect(locBSplit!.totalForecastVnd).toBe('12350000');
  });
});
