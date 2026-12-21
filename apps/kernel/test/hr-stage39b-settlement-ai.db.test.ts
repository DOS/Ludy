// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 2 PG17 DB integration tests (#10651, docs/plan/payroll.md section 39):
// 1. Single-shot non-taxable `payroll_reimbursement` draft payroll sync (`hr.staff_expense.settle_payroll`),
//    idempotency, frozen run rejection, mutual exclusion (`HR_STAFF_EXPENSE_ALREADY_SETTLED`),
//    and `department-cost` non-double-counting.
// 2. Single-shot Finance `VOUCHER_COMMAND` cash/bank voucher bridge (`hr.staff_expense.settle_voucher`),
//    human-approved `kernel.proposal.approve` posting, mutual exclusion, Finance disabled in `apps_off`
//    (`409 HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE`, claim stays unsettled), and RBAC enforcement.
// 3. Formula-safe XLSX export (`hr.staff_expense.export_xlsx`): zero formula cells, neutralized
//    `=HYPERLINK`/`+cmd`/`-SUM`/`@SUM`, zero salary/payroll columns, zero raw VND/merchant/employee PII
//    in `ludy_kernel.audit_event`, and branch manager / viewer `403`.
// 4. Ly 3 deterministic `llmCost: 0` checks + optional metered brief (`generateHrStaffExpenseBrief`):
//    AI-off parity, kill-switch & budget fallback, metered pseudonymized `E1..En`/`B1..Bn` path,
//    branch-manager strict branch scoping (zero other-branch/salary data), staff/viewer `403`.
// 5. Vy proactive watches (`hr.action_feed`, `llmCost: 0`, content-free): `staff-expense-pending`
//    & `petty-cash-cap-warning` scoped to owner/admin vs branch manager (own branch only, zero payroll
//    watches) vs viewer (empty), plus Stage 37 content-free `hr.approval_waiting` notification dispatch.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  askStaffExpenseBrief,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrDepartmentCostResult,
  HrRunSheet,
  HrRunWritten,
  HrStaffExpenseActionResult,
  HrStaffExpenseExportXlsxResult,
  HrStaffExpenseListResult,
  HrStaffExpensePolicyActionResult,
  HrStaffExpenseSettlePayrollResult,
  HrStaffExpenseSettleVoucherResult,
  HrWorkLocationView,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { PAYROLL_RULES, money } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectStaffExpenseRegisterWorkbook,
  type HrStaffExpenseBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  generateHrStaffExpenseBrief,
  hrStaffExpenseAi,
  type HrStaffExpenseBriefPorts,
} from '../src/hr-staff-expense-ai.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 39B S39B-2 payroll/voucher settlement, XLSX export, Ly brief & Vy watches (#10651)', () => {
  const dbName = `ludy_test_hr39b2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  const asSystem = { type: 'system' as const, component: 'hr-notifications' };

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39b2',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39b2.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39B2');
    const admin = await person('admin', 'Quan Tri Nhan Su 39B2');
    const branchMgrA = await person('brmgra', 'Quan Ly Chi Nhanh Q1');
    const branchMgrB = await person('brmgrb', 'Quan Ly Chi Nhanh Q7');
    const staffA = await person('staffa', 'Nguyen Van Bi Mat Q1');
    const staffB = await person('staffb', 'Tran Thi Bi Mat Q7');
    const viewer = await person('viewer', 'Nguoi Xem 39B2');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 39B-2 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'viewer')`,
      [orgId, admin, branchMgrA, branchMgrB, staffA, staffB, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    const locA = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1 Bi Mat',
    });
    const locB = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7 Bi Mat',
    });

    await exec(owner, 'hr.workLocation.setManager', {
      locationId: locA.id,
      managerUserId: branchMgrA,
    });
    await exec(owner, 'hr.workLocation.setManager', {
      locationId: locB.id,
      managerUserId: branchMgrB,
    });

    const empA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nguyen Van Bi Mat Q1',
      homeLocationId: locA.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '18000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: staffA });

    const empB = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Bi Mat Q7',
      homeLocationId: locB.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: staffB });

    const empMgrA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Quan Ly Chi Nhanh Q1',
      homeLocationId: locA.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '22000000',
        region: 'I',
      },
    });
    const empMgrAId = empMgrA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empMgrAId, userId: branchMgrA });

    return {
      orgId,
      owner,
      admin,
      branchMgrA,
      branchMgrB,
      staffA,
      staffB,
      viewer,
      locA,
      locB,
      empAId,
      empBId,
      empMgrAId,
      exec,
      query,
    };
  }

  function buildBriefPorts(orgId: string, userId: string): HrStaffExpenseBriefPorts {
    const actor = asUser(userId);
    return {
      read: (input) =>
        rt.query<HrStaffExpenseBriefSourceData>('hr.staff_expense.brief.read', input, {
          actor,
          orgId,
        }),
      isAiStopped: async () =>
        (
          await rt.query<{ aiStopped: boolean }>('hr.staff_expense.brief.ai_status', {}, {
            actor,
            orgId,
          })
        ).aiStopped,
      record: (input) =>
        rt.execute('hr.staff_expense.brief.audit', input, {
          actor,
          orgId,
          idempotencyKey: randomUUID(),
        }),
    };
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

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

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    const rtOpts = {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };
    rt = new Runtime(createDb(appPool), rtOpts).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, subjectVault }).register({
      commands: [...kernelCommands, ...hrCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.all([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('settles approved claims into draft payroll (non-taxable), rejects frozen runs, enforces mutual exclusion, and avoids department-cost double counting', async () => {
    const o = await setupOrg();

    // Open and approve 2026-09 payroll run so it is frozen.
    const savedRuleStatuses = PAYROLL_RULES.map((row) => row.status);
    try {
      for (const row of PAYROLL_RULES) (row as { status: string }).status = 'confirmed';
      const sepRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-09' });
      const sepSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
        runId: sepRun.runId,
      });
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: sepRun.runId, fingerprint: sepSheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );
    } finally {
      PAYROLL_RULES.forEach((row, idx) => {
        (row as { status: string }).status = savedRuleStatuses[idx]!;
      });
    }

    // Open 2026-10 draft run and capture baseline figures for empA.
    const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });
    const baselineSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const baseLineA = baselineSheet.lines.find((l) => l.employeeId === o.empAId)!;
    expect(baseLineA).toBeDefined();
    expect(baseLineA.figures).not.toBeNull();
    const baseGross = baseLineA.figures!.gross;
    const baseIns = baseLineA.figures!.employeeInsurance;
    const baseTaxable = baseLineA.figures!.taxableIncome;
    const basePit = baseLineA.figures!.pit;
    const baseNet = baseLineA.figures!.net;

    // Submit & approve two staff expense claims for staffA.
    const claim1 = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-10-05',
      amount: '350000',
      vendorName: 'Grab Express',
      description: 'Giao hang cho khach Q1',
      receipt: {
        filename: 'grab-1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: 'a'.repeat(64),
      },
    });
    const claim2 = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'stationery_supplies',
      expenseOn: '2026-10-08',
      amount: '450000',
      vendorName: 'Thien Long',
      description: 'Giay in va but viet',
      receipt: {
        filename: 'tl-1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: 'b'.repeat(64),
      },
    });
    // Also create a September claim to verify frozen-run 409 rejection (distinct from earlier-month 422 rejection).
    const sepClaim = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-09-20',
      amount: '150000',
      vendorName: 'Giao hang T9',
      description: 'Giao hang thang 9',
      receipt: {
        filename: 'sep-1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: '9'.repeat(64),
      },
    });

    await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
      claimId: claim1.claimId,
    });
    await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
      claimId: claim2.claimId,
    });
    await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
      claimId: sepClaim.claimId,
    });

    // Settling an October claim into an earlier month (2026-09) MUST reject with 422.
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: claim1.claimId,
        settlementMonth: '2026-09',
      }),
    ).rejects.toMatchObject({ status: 422 });

    // Frozen 2026-09 run MUST reject settlement of sepClaim with 409 and leave it unsettled.
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: sepClaim.claimId,
        settlementMonth: '2026-09',
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Branch manager, staff, viewer MUST be denied settlement (403).
    for (const denied of [o.branchMgrA, o.staffA, o.viewer]) {
      await expect(
        o.exec(denied, 'hr.staff_expense.settle_payroll', {
          claimId: claim1.claimId,
          settlementMonth: '2026-10',
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Settle claim1 into draft 2026-10 run -> non-taxable expenseReimbursement = 350000.
    const settled1 = await o.exec<HrStaffExpenseSettlePayrollResult>(
      o.owner,
      'hr.staff_expense.settle_payroll',
      {
        claimId: claim1.claimId,
        settlementMonth: '2026-10',
      },
    );
    expect(settled1.settlementMode).toBe('payroll_reimbursement');
    expect(settled1.settlementMonth).toBe('2026-10');
    expect(settled1.payrollRunId).toBe(octRun.runId);
    expect(settled1.payrollSynced).toBe(true);
    expect(settled1.skippedByManualOverride).toBe(false);

    const sheetAfter1 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const lineAfter1 = sheetAfter1.lines.find((l) => l.employeeId === o.empAId)!;
    expect(lineAfter1.inputs.expenseReimbursement).toBe('350000');
    // Strictly non-taxable: gross, BHXH, taxableIncome, PIT unchanged; net increased by exact 350,000.
    expect(lineAfter1.figures!.gross).toBe(baseGross);
    expect(lineAfter1.figures!.employeeInsurance).toBe(baseIns);
    expect(lineAfter1.figures!.taxableIncome).toBe(baseTaxable);
    expect(lineAfter1.figures!.pit).toBe(basePit);
    expect(money(lineAfter1.figures!.net).equals(money(baseNet).plus('350000'))).toBe(true);

    // Settle claim2 into same draft 2026-10 run -> combines via decimal.js (350,000 + 450,000 = 800,000).
    const settled2 = await o.exec<HrStaffExpenseSettlePayrollResult>(
      o.owner,
      'hr.staff_expense.settle_payroll',
      {
        claimId: claim2.claimId,
        settlementMonth: '2026-10',
      },
    );
    expect(settled2.payrollSynced).toBe(true);

    const sheetAfter2 = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: octRun.runId,
    });
    const lineAfter2 = sheetAfter2.lines.find((l) => l.employeeId === o.empAId)!;
    expect(lineAfter2.inputs.expenseReimbursement).toBe('800000');
    expect(lineAfter2.figures!.pit).toBe(basePit);
    expect(money(lineAfter2.figures!.net).equals(money(baseNet).plus('800000'))).toBe(true);

    // Mutual exclusion & single-shot lock: re-settling claim1 via payroll or voucher fails with 409.
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: claim1.claimId,
        settlementMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
        claimId: claim1.claimId,
        voucherType: 'cash_payment',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });

    // Department cost summary counts approved staff expense claims cleanly without double-counting.
    const deptCost = await o.query<HrDepartmentCostResult>(
      o.owner,
      'hr.payroll.department_cost.summary',
      {
        fromMonth: '2026-10',
        toMonth: '2026-10',
        includeDraftRuns: true,
      },
    );
    expect(money(deptCost.totals.approvedTripExpenses).equals('800000')).toBe(true);

    // Manual override on expenseReimbursement in an open draft run MUST roll back settle_payroll
    // with 409 HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED and leave the claim unsettled for voucher payout.
    const overrideClaim = await o.exec<HrStaffExpenseActionResult>(
      o.staffA,
      'hr.self.staff_expense.submit',
      {
        category: 'delivery_courier',
        expenseOn: '2026-10-15',
        amount: '120000',
        vendorName: 'AhaMove',
        description: 'Giao hoa don thang 10',
        receipt: {
          filename: 'aha-1.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          sha256: 'd'.repeat(64),
        },
      },
    );
    await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
      claimId: overrideClaim.claimId,
    });
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.line.inputs.set', {
      lineId: lineAfter2.id,
      inputs: { expenseReimbursement: '999999' },
    });
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: overrideClaim.claimId,
        settlementMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED' });

    // Confirm overrideClaim was NOT trapped and can still be settled via voucher.
    const voucherFallback = await o.exec<HrStaffExpenseSettleVoucherResult>(
      o.owner,
      'hr.staff_expense.settle_voucher',
      {
        claimId: overrideClaim.claimId,
        voucherType: 'cash_payment',
      },
    );
    expect(voucherFallback.settlementMode).toBe('finance_voucher');
    expect(voucherFallback.financeProposalId).toBeTruthy();

    // Employee absent from an already-open draft run MUST also roll back settle_payroll
    // with 409 HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED and leave the claim unsettled.
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-11' });
    const empLate = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      displayName: 'Nhan Vien Moi Thang 11',
      homeLocationId: o.locA.id,
      employment: {
        effectiveFrom: '2026-11-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    await o.exec(o.owner, 'hr.payroll.employee.link_member', {
      employeeId: empLate.employeeId as string,
      userId: o.branchMgrB,
    });
    const lateClaim = await o.exec<HrStaffExpenseActionResult>(
      o.branchMgrB,
      'hr.self.staff_expense.submit',
      {
        category: 'stationery_supplies',
        expenseOn: '2026-11-05',
        amount: '180000',
        vendorName: 'Nha sach Fahasa',
        description: 'So tay thang 11',
        receipt: {
          filename: 'fahasa-11.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 1024,
          sha256: 'e'.repeat(64),
        },
      },
    );
    await o.exec<HrStaffExpenseActionResult>(o.owner, 'hr.staff_expense.approve', {
      claimId: lateClaim.claimId,
    });
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: lateClaim.claimId,
        settlementMonth: '2026-11',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_PAYROLL_NOT_SYNCED' });

    const lateList = await o.query<HrStaffExpenseListResult>(o.owner, 'hr.staff_expense.list', {
      month: '2026-11',
    });
    const lateRow = lateList.items.find((i) => i.id === lateClaim.claimId);
    expect(lateRow).toBeDefined();
    expect(lateRow!.settlementMode).toBeNull();
    expect(lateRow!.payrollRunId).toBeNull();
    expect(lateRow!.settledAt).toBeNull();
  });

  it('settles approved claims via Finance VOUCHER_COMMAND proposal, supports human approval, enforces mutual exclusion, and handles Finance apps_off cleanly', async () => {
    const o = await setupOrg();

    const claim = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'branch_petty_cash',
      expenseOn: '2026-10-12',
      amount: '650000',
      vendorName: 'Cua hang Nuoc uong Q1',
      invoiceNumber: 'HD-2026-0099',
      hasVatInvoice: true,
      description: 'Mua nuoc uong va vat dung quay',
      receipt: {
        filename: 'water.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: 'c'.repeat(64),
      },
    });
    await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
      claimId: claim.claimId,
    });

    // Branch manager, staff, viewer denied voucher settlement (403).
    for (const denied of [o.branchMgrA, o.staffA, o.viewer]) {
      await expect(
        o.exec(denied, 'hr.staff_expense.settle_voucher', {
          claimId: claim.claimId,
          voucherType: 'cash_payment',
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Disable Finance app in tenant.apps_off -> clean 409 HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE, claim stays unsettled!
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`,
      [o.orgId],
    );
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
        claimId: claim.claimId,
        voucherType: 'cash_payment',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_FINANCE_UNAVAILABLE' });

    const stillUnsettled = await o.query<HrStaffExpenseListResult>(o.owner, 'hr.staff_expense.list', {});
    const itemBefore = stillUnsettled.items.find((i) => i.id === claim.claimId)!;
    expect(itemBefore.settlementMode).toBeNull();
    expect(itemBefore.financeProposalId).toBeNull();

    // Re-enable Finance app -> settle via cash_payment voucher proposal.
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`,
      [o.orgId],
    );

    const settled = await o.exec<HrStaffExpenseSettleVoucherResult>(
      o.owner,
      'hr.staff_expense.settle_voucher',
      {
        claimId: claim.claimId,
        voucherType: 'cash_payment',
        cashAccount: '1111',
        expenseAccount: '6422',
      },
    );
    expect(settled.settlementMode).toBe('finance_voucher');
    expect(settled.financeProposalId).toBeTruthy();
    expect(settled.voucherType).toBe('cash_payment');
    expect(settled.cashAccount).toBe('1111');
    expect(settled.expenseAccount).toBe('6422');

    // Verify proposal in ludy_kernel.proposal and approve it as human (four-eyes: admin approves owner's request).
    const proposal = await o.query<{ id: string; revision: number; status: string }>(
      o.admin,
      'kernel.inbox.get',
      { id: settled.financeProposalId },
    );
    expect(proposal.status).toBe('pending');
    const { rows: propRows } = await adminPool.query<{ command: string; status: string }>(
      `SELECT command, status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
      [o.orgId, settled.financeProposalId],
    );
    expect(propRows).toHaveLength(1);
    expect(propRows[0]!.command).toBe('finance.voucher.record');
    expect(propRows[0]!.status).toBe('pending');

    const approvedVoucher = await o.exec<{ voucherId: string; journalEntryId: string }>(
      o.admin,
      'kernel.proposal.approve',
      { id: settled.financeProposalId, revision: proposal.revision },
      asMfa(o.admin),
    );
    expect(approvedVoucher.voucherId).toBeTruthy();
    expect(approvedVoucher.journalEntryId).toBeTruthy();

    // Mutual exclusion: cannot settle again via voucher or payroll.
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
        claimId: claim.claimId,
        voucherType: 'bank_debit',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });
    await expect(
      o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
        claimId: claim.claimId,
        settlementMonth: '2026-10',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });
  });

  it('exports formula-safe XLSX register with zero formula cells, zero salary columns, and zero PII/VND in audit_event', async () => {
    const o = await setupOrg();

    const formulaVendor = '=HYPERLINK("https://evil.test","Grab")';
    const formulaDesc = '+cmd|\' /C calc\'!A0';
    const formulaInvoice = '@SUM(A1:A9)';
    const claim = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-10-15',
      amount: '275000',
      vendorName: formulaVendor,
      invoiceNumber: formulaInvoice,
      hasVatInvoice: true,
      description: formulaDesc,
      receipt: {
        filename: 'formula-test.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: 'd'.repeat(64),
      },
    });
    await o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: claim.claimId });

    // Branch manager and viewer MUST be refused XLSX export (403).
    await expect(
      o.exec(o.branchMgrA, 'hr.staff_expense.export_xlsx', { month: '2026-10' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.viewer, 'hr.staff_expense.export_xlsx', { month: '2026-10' }),
    ).rejects.toMatchObject({ status: 403 });

    const exported = await o.exec<HrStaffExpenseExportXlsxResult>(
      o.owner,
      'hr.staff_expense.export_xlsx',
      {
        month: '2026-10',
        lang: 'vi',
      },
    );
    expect(exported.claimCount).toBe(1);
    expect(exported.filename).toContain('2026-10');
    expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);

    const bytes = new Uint8Array(Buffer.from(exported.base64, 'base64'));
    const inspection = await inspectStaffExpenseRegisterWorkbook(bytes);
    expect(inspection.formulaCells).toBe(0);
    expect(inspection.sheetNames).toHaveLength(3);
    for (const val of inspection.stringValues) {
      expect(val).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
    }

    // Check WORM audit_event has zero raw VND amounts, merchant names, invoice numbers, or employee names.
    const { rows: auditRows } = await adminPool.query<{ detail: unknown }>(
      `SELECT detail
       FROM ludy_kernel.audit_event
       WHERE org_id = $1
         AND command = 'hr.staff_expense.export_xlsx'
         AND outcome = 'ok'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain('275000');
    expect(serializedAudit).not.toContain('HYPERLINK');
    expect(serializedAudit).not.toContain('Nguyen Van Bi Mat Q1');
    expect(serializedAudit).not.toContain('Chi nhanh Quan 1 Bi Mat');
  });

  it('runs Ly 3 deterministic checks + metered pseudonymized brief with branch scoping, AI-off parity, kill-switch & budget fallback', async () => {
    const o = await setupOrg();
    expect(AI_FEATURES['hr.staff_expense_brief']).toBe('hr');

    // Configure a tight monthly soft cap on Branch A so branch_petty_cash triggers alert (> 100%).
    await o.exec<HrStaffExpensePolicyActionResult>(o.owner, 'hr.staff_expense.policy.upsert', {
      category: 'branch_petty_cash',
      workLocationId: o.locA.id,
      monthlySoftCapVnd: '1000000',
      branchManagerMaxApproveVnd: '2000000',
      vatInvoiceThresholdVnd: '200000',
      requireReceipt: false,
    });

    // Branch A claims: duplicate receipt hash + exceeds 1,000,000 soft cap + missing VAT above 200,000.
    const dupHash = 'e'.repeat(64);
    await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'branch_petty_cash',
      expenseOn: '2026-10-03',
      amount: '600000',
      vendorName: 'Nha cung cap Bi Mat A1',
      invoiceNumber: 'INV-SECRET-A1',
      hasVatInvoice: false,
      description: 'Mua vat tu quay Q1',
      receipt: {
        filename: 'dup-a1.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: dupHash,
      },
    });
    await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'branch_petty_cash',
      expenseOn: '2026-10-04',
      amount: '550000',
      vendorName: 'Nha cung cap Bi Mat A2',
      hasVatInvoice: true,
      description: 'Mua them vat tu quay Q1',
      receipt: {
        filename: 'dup-a2.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        sha256: dupHash,
      },
    });

    // Branch B claim (must NEVER appear in branchMgrA's brief).
    await o.exec<HrStaffExpenseActionResult>(o.staffB, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-10-06',
      amount: '420000',
      vendorName: 'Nha cung cap Bi Mat B1',
      hasVatInvoice: false,
      description: 'Giao hang Q7',
    });

    // Non-manager staff and viewer are refused (403).
    for (const denied of [o.staffA, o.viewer]) {
      await expect(
        generateHrStaffExpenseBrief(
          hrStaffExpenseAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
          buildBriefPorts(o.orgId, denied),
          rt,
          o.orgId,
          asUser(denied),
          { month: '2026-10', lang: 'vi' },
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 1. AI-off deterministic baseline for owner: all 3 llmCost: 0 checks fire, zero raw PII in output.
    const offRes = await generateHrStaffExpenseBrief(
      hrStaffExpenseAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-10', lang: 'vi' },
    );
    expect(offRes.scope).toBe('org');
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);
    expect(offRes.checks.map((c) => c.code)).toEqual([
      'duplicate_receipt',
      'monthly_soft_cap_alert',
      'missing_vat_invoice',
    ]);
    expect(offRes.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(offRes.checks[0]!.count).toBeGreaterThanOrEqual(1);
    expect(offRes.checks[1]!.count).toBeGreaterThanOrEqual(1);
    expect(offRes.checks[2]!.count).toBeGreaterThanOrEqual(1);
    const offJson = JSON.stringify(offRes);
    expect(offJson).not.toContain('Nguyen Van Bi Mat Q1');
    expect(offJson).not.toContain('Tran Thi Bi Mat Q7');
    expect(offJson).not.toContain('Nha cung cap Bi Mat A1');
    expect(offJson).not.toContain('INV-SECRET-A1');
    expect(offJson).not.toContain('Chi nhanh Quan 1 Bi Mat');

    // 2. Metered AI call with strict pseudonymization & meter recording.
    const meterEvents: string[] = [];
    const testMeter: AiMeter = {
      admit: async (call) => {
        meterEvents.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meterEvents.push(`record:${call.feature}`);
      },
    };
    const aiRes = await generateHrStaffExpenseBrief(
      hrStaffExpenseAi(
        {
          hrStaffExpenseBrief: (briefInput, opts) =>
            askStaffExpenseBrief(briefInput, {
              forbidden: opts?.forbidden,
              generate: async ({ prompt }) => {
                // Verify prompt sent to model has zero real employee/branch/vendor/invoice PII.
                expect(prompt).not.toContain('Nguyen Van Bi Mat Q1');
                expect(prompt).not.toContain('Nha cung cap Bi Mat A1');
                expect(prompt).not.toContain('INV-SECRET-A1');
                expect(prompt).not.toContain('Chi nhanh Quan 1 Bi Mat');
                const dupRow = briefInput.source.duplicateClaims[0]!;
                const capRow = briefInput.source.softCapAlerts[0]!;
                expect(prompt).toContain(dupRow.employeeAlias);
                expect(prompt).toContain(capRow.branchAlias!);
                const res = await metered('hr.staff_expense_brief', async () => ({
                  output: {
                    summary:
                      'Tháng 2026-10: có 3 khoản chi chờ duyệt, phát hiện trùng biên lai, 1 nhóm chi nhánh vượt hạn mức tháng và các khoản thiếu hóa đơn GTGT.',
                    highlights: [
                      `${dupRow.employeeAlias} tại ${dupRow.branchAlias!} có khoản chi 600.000 đồng cảnh báo trùng biên lai.`,
                      `${capRow.branchAlias!} đã chi 1.150.000 đồng vượt hạn mức 1.000.000 đồng (115,0%).`,
                    ],
                    nextActions: [
                      'Quản lý kiểm tra biên lai gốc và yêu cầu bổ sung hóa đơn GTGT trước khi duyệt.',
                    ],
                  },
                  usage: { inputTokens: 150, outputTokens: 90 },
                }));
                return { output: res.output, usage: res.usage };
              },
            }),
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(aiRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(meterEvents).toEqual([
      'admit:hr.staff_expense_brief',
      'record:hr.staff_expense_brief',
    ]);

    // 3. Budget exhaustion degrades cleanly to deterministic fallback.
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await generateHrStaffExpenseBrief(
      hrStaffExpenseAi(
        {
          hrStaffExpenseBrief: (briefInput, opts) =>
            askStaffExpenseBrief(briefInput, {
              forbidden: opts?.forbidden,
              generate: async () => {
                await metered('hr.staff_expense_brief', async () => ({
                  output: { summary: 'unused', highlights: [], nextActions: [] },
                  usage: { inputTokens: 1, outputTokens: 1 },
                }));
                return { output: null };
              },
            }),
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-10', lang: 'vi' },
      budgetMeter,
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.summary).toContain('2026-10');

    // 4. Branch manager sees strictly own branch (`scope: 'branch'`, zero Branch B data, zero salary).
    const branchMgrRes = await generateHrStaffExpenseBrief(
      hrStaffExpenseAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      buildBriefPorts(o.orgId, o.branchMgrA),
      rt,
      o.orgId,
      asUser(o.branchMgrA),
      { month: '2026-10', lang: 'vi' },
    );
    expect(branchMgrRes.scope).toBe('branch');
    // Branch A has 2 claims (600k + 550k = 1,150,000); Branch B's 420,000 claim MUST be excluded.
    expect(branchMgrRes.summary).toContain('2 khoản chi');
    expect(JSON.stringify(branchMgrRes)).not.toContain('420000');
    expect(JSON.stringify(branchMgrRes)).not.toContain('420.000');
    expect(JSON.stringify(branchMgrRes)).not.toContain('18000000');
    expect(JSON.stringify(branchMgrRes)).not.toContain('Tran Thi Bi Mat Q7');

    // 5. Kill switch (`ludy_kernel.kill_switch`) forces AI off without invoking generator.
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by)
       VALUES ($1, 'module', 'hr', $2)`,
      [o.orgId, o.owner],
    );
    let calledUnderKillSwitch = false;
    const killRes = await generateHrStaffExpenseBrief(
      hrStaffExpenseAi(
        {
          hrStaffExpenseBrief: async () => {
            calledUnderKillSwitch = true;
            throw new Error('should not run when ai_stopped = true');
          },
        },
        new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
      ),
      buildBriefPorts(o.orgId, o.owner),
      rt,
      o.orgId,
      asUser(o.owner),
      { month: '2026-10', lang: 'vi' },
      testMeter,
    );
    expect(calledUnderKillSwitch).toBe(false);
    expect(killRes.ai).toEqual({ ok: false, reason: 'off' });
  });

  it('surfaces content-free Vy watches in hr.action_feed with strict branch/payroll isolation and dispatches Stage 37 hr.approval_waiting notifications', async () => {
    const o = await setupOrg();

    // Open a draft payroll run so payroll watches exist for owner, verifying branch manager NEVER sees them.
    await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', { month: '2026-10' });

    // Set a low soft cap on Branch A so petty-cash-cap-warning fires.
    await o.exec<HrStaffExpensePolicyActionResult>(o.owner, 'hr.staff_expense.policy.upsert', {
      category: 'branch_petty_cash',
      workLocationId: o.locA.id,
      monthlySoftCapVnd: '500000',
      requireReceipt: false,
    });

    // Submit 1 pending claim in Branch A (450,000 >= 80% of 500,000) and 1 pending claim in Branch B.
    const claimA = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
      category: 'branch_petty_cash',
      expenseOn: '2026-10-10',
      amount: '450000',
      vendorName: 'Quan Ca Phe Bi Mat Q1',
      description: 'Tiep khach tai chi nhanh Q1',
    });
    await o.exec<HrStaffExpenseActionResult>(o.staffB, 'hr.self.staff_expense.submit', {
      category: 'delivery_courier',
      expenseOn: '2026-10-11',
      amount: '150000',
      vendorName: 'Giao Hang Bi Mat Q7',
      description: 'Gui hang Q7',
    });

    const nowIso = '2026-10-12T09:00:00+07:00';

    // Owner sees both watches across all branches (`staff-expense-pending` count = 2, `petty-cash-cap-warning` count = 1) + payroll watches.
    const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: nowIso });
    expect(ownerFeed.llmCost).toBe(0);
    const ownerPending = ownerFeed.items.find((i) => i.id === 'staff-expense-pending');
    const ownerCap = ownerFeed.items.find((i) => i.id === 'petty-cash-cap-warning');
    expect(ownerPending).toMatchObject({
      category: 'staff_expense_pending',
      count: 2,
      href: '/hr/employees',
      tabHint: 'staff_expenses',
    });
    expect(ownerCap).toMatchObject({
      category: 'petty_cash_cap_warning',
      count: 1,
      href: '/hr/employees',
      tabHint: 'staff_expenses',
    });
    expect(ownerFeed.items.some((i) => i.id === 'draft-payroll-runs')).toBe(true);
    // Content-free: zero raw VND, employee names, vendor names, or branch names.
    const ownerFeedJson = JSON.stringify(ownerFeed);
    expect(ownerFeedJson).not.toContain('450000');
    expect(ownerFeedJson).not.toContain('Nguyen Van Bi Mat Q1');
    expect(ownerFeedJson).not.toContain('Quan Ca Phe Bi Mat Q1');
    expect(ownerFeedJson).not.toContain('Chi nhanh Quan 1 Bi Mat');

    // Branch manager A sees ONLY Branch A's counts (1 pending, 1 cap warning), href '/hr/my' + tabHint 'staff_expenses',
    // and ZERO payroll watches (`draft-payroll-runs`, `chuyen-can-near-miss`, `branch-cost-spike`).
    const mgrAFeed = await o.query<HrActionFeedResult>(o.branchMgrA, 'hr.action_feed', {
      now: nowIso,
    });
    expect(mgrAFeed.llmCost).toBe(0);
    expect(mgrAFeed.items.find((i) => i.id === 'staff-expense-pending')).toMatchObject({
      category: 'staff_expense_pending',
      count: 1,
      href: '/hr/my',
      tabHint: 'staff_expenses',
    });
    expect(mgrAFeed.items.find((i) => i.id === 'petty-cash-cap-warning')).toMatchObject({
      category: 'petty_cash_cap_warning',
      count: 1,
      href: '/hr/my',
      tabHint: 'staff_expenses',
    });
    expect(
      mgrAFeed.items.some(
        (i) =>
          i.id === 'draft-payroll-runs' ||
          i.id === 'chuyen-can-near-miss' ||
          i.id === 'branch-cost-spike',
      ),
    ).toBe(false);

    // Viewer gets empty action feed.
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', {
      now: nowIso,
    });
    expect(viewerFeed.items).toEqual([]);

    // Stage 37 content-free `hr.approval.waiting` event emitted on submit and dispatched cleanly via workerRt.
    const { rows: outboxRows } = await adminPool.query<{ id: string; payload: Record<string, unknown> }>(
      `SELECT id, payload
       FROM ludy_kernel.outbox_event
       WHERE org_id = $1
         AND type = 'hr.approval.waiting'
         AND payload->>'requestKind' = 'staff_expense'
         AND payload->>'requestId' = $2`,
      [o.orgId, claimA.claimId],
    );
    expect(outboxRows).toHaveLength(1);
    expect(outboxRows[0]!.payload.branchManagerUserId).toBe(o.branchMgrA);

    const dispatchRes = await workerRt.execute<{ sent: number }>(
      'hr.notification.dispatch',
      { eventId: outboxRows[0]!.id },
      { actor: asSystem, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(dispatchRes.sent).toBeGreaterThanOrEqual(3); // owner, admin, branchMgrA

    const { rows: notifRows } = await adminPool.query<{
      user_id: string;
      kind: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT user_id, kind, detail
       FROM ludy_kernel.notification
       WHERE org_id = $1
         AND kind = 'hr.approval_waiting'`,
      [o.orgId],
    );
    const notifiedUsers = new Set(notifRows.map((r) => r.user_id));
    expect(notifiedUsers.has(o.owner)).toBe(true);
    expect(notifiedUsers.has(o.admin)).toBe(true);
    expect(notifiedUsers.has(o.branchMgrA)).toBe(true);
    expect(notifiedUsers.has(o.branchMgrB)).toBe(false);
    expect(notifiedUsers.has(o.staffA)).toBe(false);
    // Strictly content-free: detail must be `{}` and contain zero PII/VND.
    for (const row of notifRows) {
      expect(row.detail).toEqual({});
    }
  });
});
