// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 + S39D-5 Wave 2 (#11135, #11139, docs/plan/payroll.md section 41):
// Self-contained PostgreSQL 17 security invariant suite for Payroll Budget Plans,
// Headcount Budget Lines, Salary-Isolated Manager Slots RPC, 3/6/12M Cash-Outflow Engine,
// Read-Only Finance Bridge, Non-Blocking Advisory Checks, Formula-Safe 3-Sheet XLSX Export,
// Ly Deterministic Checks & Metered Brief, and Content-Free Vy Watches/Notifications:
// 1. Strict owner/admin-only direct table RLS (SELECT/INSERT/UPDATE/DELETE false) on both
//    ludy_hr.payroll_budget_plan and ludy_hr.headcount_budget_line, plus created_by anti-forgery
//    and oRPC 403 RBAC enforcement for non-admins.
// 2. DB-level salary-isolated SECURITY DEFINER RPC ludy_hr.manager_headcount_budget_slots(uuid,integer)
//    and hr.budget.headcount.slots query: owner/admin sees all active lines with zero VND fields,
//    active L1 department managers and branch managers see strictly managed scope lines with
//    accurate active headcount, open job opening count, scope-grouped remainingSlots, and zero
//    VND/salary exposure, while plain members, viewers, and archived/inactive managers are denied.
// 3. Sealed mcp_read / member_vy context denial on direct tables and SQL RPC.
// 4. Cross-org and legal-entity le_scope / b_legal_entity isolation on direct tables and SQL RPC.
// 5. pg_proc search_path=pg_catalog, pg_temp hardening on all 5 new Stage 39D functions.
// 6. ludy_kernel.org_purge cleanup of both tables with zero cross-org side effects.
// 7. Wave 2 S39D-2 RBAC across forecast.get, simulate_hire, advisory_check, export_xlsx, brief,
//    archived/inactive manager revocation, and b_legal_entity spoofing rejection.
// 8. Wave 2 read-only Finance bridge (finance.overview, zero ludy_finance.* mutations) and
//    graceful apps_off fallback to manual_target / unavailable + zero-setup OPC split omission.
// 9. Wave 2 exact decimal.js arithmetic: 23.5% VN statutory employer burden caps (21.5% + 2% KPCD),
//    committed job_offer transitions, probation_review / contract_addendum raises, ended_on exits,
//    13th-month Tet accrual/cliff, and "+1 Hire" simulator accuracy (including zero-burn OPC).
// 10. Wave 2 non-blocking hr.budget.advisory_check (advisoryOnly: true, blocked: false) never blocks
//     opening a job_opening or approving/closing a payroll_run.
// 11. Wave 2 formula-safe 3-sheet XLSX export neutralizing =, +, -, @, \t, \r across all 3 sheets
//     with zero raw VND/PII in ludy_kernel.audit_event.
// 12. Wave 2 Ly & Vy security: 3 deterministic llmCost: 0 checks with AI off, AI_FEATURES['hr.budget_brief'] = 'hr',
//     D1..Dn/B1..Bn pseudonymization, PayrollPromptLeakError rejection, tainted/humanApprovalRequired,
//     and content-free payroll-budget-overrun / hiring-budget-alert watches & Stage 37 notifications.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askBudgetBrief,
  buildBudgetBriefPrompt,
  evaluateBudgetDeterministicChecks,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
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
  HrHeadcountSlotListResult,
  HrOpeningWritten,
  HrRunSheet,
  HrRunWritten,
  HrWorkLocationView,
  HrWritten,
  JournalVoucherRequest,
  LegalEntity,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { calculateEmployerStatutoryBurden, money, simulateHireImpact } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectPayrollBudgetWorkbook,
  neutralizeBudgetCellText,
  type HrBudgetBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  generateHrBudgetBrief,
  hrBudgetAi,
  type HrBudgetBriefPorts,
} from '../../src/hr-budget-ai.ts';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import {
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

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
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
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

suite('HR Stage 39D S39D-1 Payroll Budget Security Invariants (#11135)', () => {
  const dbName = `ludy_inv_hr39d1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;
  const store = new MemoryStore();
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

  async function withTenantCtx<T>(
    ctxObj: Record<string, unknown>,
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function expectSqlRejects(
    client: pg.PoolClient,
    sqlText: string,
    params: readonly unknown[],
    code: string,
    label?: string,
  ): Promise<void> {
    await client.query('SAVEPOINT inv_s39d_sp');
    try {
      await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject({ code });
    } finally {
      await client.query('ROLLBACK TO SAVEPOINT inv_s39d_sp');
      await client.query('RELEASE SAVEPOINT inv_s39d_sp');
    }
  }

  async function setupMultiRoleOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39d1-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39d1-inv.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39D');
    const admin = await person('admin', 'Quan Tri Nhan Su 39D');
    const deptMgrA = await person('deptmgra', 'Truong Phong Ky Thuat');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Kinh Doanh');
    const branchMgrQ1 = await person('branchq1', 'Quan Ly Chi Nhanh Quan 1');
    const branchMgrQ7 = await person('branchq7', 'Quan Ly Chi Nhanh Quan 7');
    const plainMember = await person('plain', 'Nhan Vien Thuong');
    const viewer = await person('viewer', 'Nguoi Xem Bao Cao');

    const { orgId } = await createOrg(rt, asMfa(owner), `Cty S39D Inv ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'member'),
              ($1, $8, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, branchMgrQ1, branchMgrQ7, plainMember, viewer],
    );

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Ky thuat San pham',
      code: 'TECH',
      payFunction: 'admin',
    });
    const deptB = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh B2B',
      code: 'SALES',
      payFunction: 'sales',
    });
    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptA.departmentId,
      managerUserId: deptMgrA,
    });
    await exec(owner, 'hr.department.set_manager', {
      departmentId: deptB.departmentId,
      managerUserId: deptMgrB,
    });

    const locQ1 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Quan 1, TP.HCM',
      managerUserId: branchMgrQ1,
    });
    const locQ7 = await exec<HrWorkLocationView>(owner, 'hr.workLocation.create', {
      legalEntityId,
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Quan 7, TP.HCM',
      managerUserId: branchMgrQ7,
    });

    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Ky su Frontend 1',
      departmentId: deptA.departmentId,
      homeLocationId: locQ1.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '22000000',
        region: 'I',
      },
    });
    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Ky su Backend 2',
      departmentId: deptA.departmentId,
      homeLocationId: locQ1.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '28000000',
        region: 'I',
      },
    });
    await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId,
      displayName: 'Nhan vien Kinh doanh Q7',
      departmentId: deptB.departmentId,
      homeLocationId: locQ7.id,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '16000000',
        region: 'I',
      },
    });

    return {
      orgId,
      legalEntityId,
      owner,
      admin,
      deptMgrA,
      deptMgrB,
      branchMgrQ1,
      branchMgrQ7,
      plainMember,
      viewer,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      locQ1Id: locQ1.id,
      locQ1Name: locQ1.name,
      locQ7Id: locQ7.id,
      locQ7Name: locQ7.name,
      exec,
      query,
    };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.role('app');
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds.role('worker');
    workerUrl.password = 'test-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    adminPool.on('error', () => {});
    appPool.on('error', () => {});
    workerPool.on('error', () => {});

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
    workerRt = new Runtime(createDb(workerPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...financeCommands, ...hrCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end(), workerPool?.end()]);
    if (ADMIN) {
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    }
  });

  it('enforces strict owner/admin RLS, DELETE false, created_by anti-forgery, salary-isolated manager slots RPC, and sealed mcp/member_vy denial', async () => {
    const o = await setupMultiRoleOrg('rbac-slots');

    const plan = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '2400000000',
    });

    const orgLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Ke toan tong hop',
      approvedHeadcount: 5,
      plannedMonthlyGrossVnd: '22500000',
      plannedStartMonth: '2026-05',
    });
    const deptALine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su Fullstack Senior',
      approvedHeadcount: 5,
      plannedMonthlyGrossVnd: '38500000',
      plannedStartMonth: '2026-06',
    });
    const deptALine2 = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su QA Automation',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '24000000',
      plannedStartMonth: '2026-08',
    });
    const deptBLine = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptBId,
      roleTitle: 'Chuyen vien Kinh doanh B2B',
      approvedHeadcount: 3,
      plannedMonthlyGrossVnd: '19200000',
      plannedStartMonth: '2026-06',
    });
    const locQ1Line = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      roleTitle: 'Cua hang truong Quan 1',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '27700000',
      plannedStartMonth: '2026-07',
    });
    const locQ7Line = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: o.locQ7Id,
      roleTitle: 'Nhan vien Van hanh Quan 7',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '14800000',
      plannedStartMonth: '2026-07',
    });

    // Seed 1 open job opening in deptA / locQ1 and 1 closed job opening (must not count)
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, legal_entity_id, department_id, title, status, closed_at, work_location, created_by)
       VALUES ($1, $2, $3, 'Tuyen Senior Backend', 'open', NULL, $4, $5),
              ($1, $2, $3, 'Tuyen Da Dong', 'closed', now(), $4, $5)`,
      [o.orgId, o.legalEntityId, o.deptAId, o.locQ1Name, o.owner],
    );

    // 1. oRPC RBAC: non-admins receive 403 on plan.* and headcount.{list,upsert,archive}
    for (const userId of [o.deptMgrA, o.branchMgrQ1, o.plainMember, o.viewer]) {
      await expect(o.query(userId, 'hr.budget.plan.list', { fiscalYear: 2026 })).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(userId, 'hr.budget.plan.upsert', { fiscalYear: 2026, scopeType: 'org', payrollCapVnd: '1000000' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(o.query(userId, 'hr.budget.headcount.list', { fiscalYear: 2026 })).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(userId, 'hr.budget.headcount.upsert', {
          fiscalYear: 2026,
          scopeType: 'org',
          roleTitle: 'Blocked',
          approvedHeadcount: 1,
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. Direct SQL RLS on BOTH tables: non-admins see 0 rows and fail INSERT
    for (const [label, userId, role] of [
      ['deptMgrA', o.deptMgrA, 'member'],
      ['branchMgrQ1', o.branchMgrQ1, 'member'],
      ['plainMember', o.plainMember, 'member'],
      ['viewer', o.viewer, 'viewer'],
    ] as const) {
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] },
        async (client) => {
          const pRows = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE org_id = $1`, [o.orgId]);
          const hRows = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE org_id = $1`, [o.orgId]);
          expect(pRows.rows, `${label} payroll_budget_plan SELECT`).toHaveLength(0);
          expect(hRows.rows, `${label} headcount_budget_line SELECT`).toHaveLength(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_budget_plan (org_id, legal_entity_id, fiscal_year, scope_type, payroll_cap_vnd, created_by)
             VALUES ($1, $2, 2026, 'org', 1000, $3)`,
            [o.orgId, o.legalEntityId, userId],
            '42501',
            `${label} payroll_budget_plan INSERT`,
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.headcount_budget_line (org_id, legal_entity_id, fiscal_year, scope_type, role_title, approved_headcount, created_by)
             VALUES ($1, $2, 2026, 'org', 'Nope', 1, $3)`,
            [o.orgId, o.legalEntityId, userId],
            '42501',
            `${label} headcount_budget_line INSERT`,
          );
        },
      );
    }

    // Owner DELETE is rejected (no DELETE grant + RESTRICTIVE DELETE USING (false) + BEFORE DELETE guard)
    // and created_by forgery is blocked by INSERT RLS
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.payroll_budget_plan WHERE org_id = $1 AND id = $2 RETURNING id`,
          [o.orgId, plan.plan.id],
          '42501',
          'owner payroll_budget_plan DELETE rejected',
        );

        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.headcount_budget_line WHERE org_id = $1 AND id = $2 RETURNING id`,
          [o.orgId, orgLine.line.id],
          '42501',
          'owner headcount_budget_line DELETE rejected',
        );

        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.payroll_budget_plan (org_id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, created_by)
           VALUES ($1, $2, 2026, '2026-11', 'org', 1000, $3)`,
          [o.orgId, o.legalEntityId, o.admin],
          '42501',
          'owner forged created_by rejected by INSERT RLS',
        );
      },
    );

    // 3. Salary-isolated manager slots via oRPC & raw SQL RPC
    const FORBIDDEN_SALARY_KEY_RE = /(vnd|gross|salary|wage|cap|revenue|cost|budget_min|budget_max)/i;

    const ownerSlots = await o.query<HrHeadcountSlotListResult>(o.owner, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(ownerSlots.scopeRole).toBe('admin');
    expect(ownerSlots.slots).toHaveLength(6);
    expect(ownerSlots.totalApprovedHeadcount).toBe(21);
    for (const slot of ownerSlots.slots) {
      for (const k of Object.keys(slot)) {
        expect(FORBIDDEN_SALARY_KEY_RE.test(k), `owner slot key ${k}`).toBe(false);
      }
    }

    // Active L1 department manager A sees ONLY deptA lines, scope-grouped remainingSlots, zero VND
    const deptASlots = await o.query<HrHeadcountSlotListResult>(o.deptMgrA, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(deptASlots.scopeRole).toBe('manager');
    expect(deptASlots.slots).toHaveLength(2);
    expect(deptASlots.totalApprovedHeadcount).toBe(7); // 5 + 2
    expect(deptASlots.slots[0]).toMatchObject({
      id: deptALine.line.id,
      scopeType: 'department',
      departmentId: o.deptAId,
      departmentName: 'Ky thuat San pham',
      roleTitle: 'Ky su Fullstack Senior',
      approvedHeadcount: 5,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 4, // (5 + 2) scope approved - 2 active - 1 open
    });
    expect(deptASlots.slots[1]).toMatchObject({
      id: deptALine2.line.id,
      roleTitle: 'Ky su QA Automation',
      approvedHeadcount: 2,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 4,
    });
    const deptASlotsJson = JSON.stringify(deptASlots);
    expect(deptASlotsJson).not.toContain('38500000');
    expect(deptASlotsJson).not.toContain('24000000');
    expect(deptASlotsJson).not.toContain('plannedMonthlyGross');

    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.deptMgrA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        const rpcRes = await client.query(
          `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
          [o.legalEntityId, 2026],
        );
        expect(rpcRes.rows).toHaveLength(2);
        expect(rpcRes.rows.map((r) => r.id)).toEqual([deptALine.line.id, deptALine2.line.id]);
        for (const col of rpcRes.fields.map((f) => f.name)) {
          expect(FORBIDDEN_SALARY_KEY_RE.test(col), `SQL RPC col ${col}`).toBe(false);
        }
      },
    );

    // Active branch manager Q1 sees ONLY locQ1 active lines with zero VND fields
    const branchQ1Slots = await o.query<HrHeadcountSlotListResult>(o.branchMgrQ1, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(branchQ1Slots.scopeRole).toBe('manager');
    expect(branchQ1Slots.slots).toHaveLength(1);
    expect(branchQ1Slots.slots[0]).toMatchObject({
      id: locQ1Line.line.id,
      scopeType: 'work_location',
      workLocationId: o.locQ1Id,
      workLocationName: 'Chi nhanh Quan 1',
      roleTitle: 'Cua hang truong Quan 1',
      approvedHeadcount: 4,
      activeHeadcount: 2,
      openJobOpeningCount: 1,
      remainingSlots: 1,
    });
    expect(JSON.stringify(branchQ1Slots)).not.toContain('27700000');

    // Peer dept manager B and branch manager Q7 see only their own scope
    const deptBSlots = await o.query<HrHeadcountSlotListResult>(o.deptMgrB, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(deptBSlots.slots.map((s) => s.id)).toEqual([deptBLine.line.id]);
    const branchQ7Slots = await o.query<HrHeadcountSlotListResult>(o.branchMgrQ7, 'hr.budget.headcount.slots', {
      fiscalYear: 2026,
    });
    expect(branchQ7Slots.slots.map((s) => s.id)).toEqual([locQ7Line.line.id]);

    // Plain member & viewer denied (403 oRPC / 0 SQL RPC rows)
    for (const [userId, role] of [
      [o.plainMember, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await expect(
        o.query(userId, 'hr.budget.headcount.slots', { fiscalYear: 2026 }),
      ).rejects.toMatchObject({ status: 403 });
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role, le_scope: ['*'], flags: [] },
        async (client) => {
          const rpcRes = await client.query(
            `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
            [o.legalEntityId, 2026],
          );
          expect(rpcRes.rows).toHaveLength(0);
        },
      );
    }

    // 4. Sealed mcp_read and member_vy contexts are denied on direct tables AND SQL RPC
    for (const sealedKind of ['mcp_read', 'member_vy'] as const) {
      await withTenantCtx(
        {
          v: 1,
          org: o.orgId,
          actor: 'user',
          user: o.owner,
          role: 'owner',
          kind: sealedKind,
          le_scope: ['*'],
          flags: [],
        },
        async (client) => {
          const pRows = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE org_id = $1`, [o.orgId]);
          const hRows = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE org_id = $1`, [o.orgId]);
          const sRows = await client.query(
            `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
            [o.legalEntityId, 2026],
          );
          expect(pRows.rows, `${sealedKind} plan SELECT`).toHaveLength(0);
          expect(hRows.rows, `${sealedKind} line SELECT`).toHaveLength(0);
          expect(sRows.rows, `${sealedKind} slots RPC`).toHaveLength(0);
        },
      );
    }
  });

  it('enforces cross-org & le_scope isolation, pg_proc search_path hardening, and ludy_kernel.org_purge cleanup', async () => {
    const orgA = await setupMultiRoleOrg('purge-a');
    const orgB = await setupMultiRoleOrg('purge-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(orgA.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Phap nhan Phu',
      kind: 'branch',
      taxCode: null,
      parentId: orgA.legalEntityId,
    });

    const planA = await orgA.exec<HrBudgetPlanActionResult>(orgA.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '1200000000',
    });
    const lineA = await orgA.exec<HrHeadcountLineActionResult>(orgA.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: orgA.deptAId,
      roleTitle: 'Ky su DevOps',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '32000000',
    });

    const planB = await orgB.exec<HrBudgetPlanActionResult>(orgB.owner, 'hr.budget.plan.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      payrollCapVnd: '900000000',
    });
    const lineB = await orgB.exec<HrHeadcountLineActionResult>(orgB.owner, 'hr.budget.headcount.upsert', {
      fiscalYear: 2026,
      scopeType: 'org',
      roleTitle: 'Nhan su Tong hop',
      approvedHeadcount: 1,
    });

    // Cross-org isolation
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const p = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE id = $1`, [planA.plan.id]);
        const h = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE id = $1`, [lineA.line.id]);
        const s = await client.query(
          `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, 2026)`,
          [orgA.legalEntityId],
        );
        expect(p.rows).toHaveLength(0);
        expect(h.rows).toHaveLength(0);
        expect(s.rows).toHaveLength(0);
      },
    );

    // Legal-entity le_scope isolation
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
      async (client) => {
        const p = await client.query(`SELECT id FROM ludy_hr.payroll_budget_plan WHERE id = $1`, [planA.plan.id]);
        const h = await client.query(`SELECT id FROM ludy_hr.headcount_budget_line WHERE id = $1`, [lineA.line.id]);
        const s = await client.query(
          `SELECT id FROM ludy_hr.manager_headcount_budget_slots($1::uuid, 2026)`,
          [orgA.legalEntityId],
        );
        expect(p.rows).toHaveLength(0);
        expect(h.rows).toHaveLength(0);
        expect(s.rows).toHaveLength(0);
      },
    );

    // pg_proc search_path hardening on all 5 Stage 39D functions
    const fnRows = await adminPool.query<{ sig: string; proconfig: string[] | null }>(
      `SELECT p.oid::regprocedure::text AS sig, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_hr'
          AND p.proname IN (
            'payroll_budget_plan_write_guard',
            'payroll_budget_plan_delete_guard',
            'headcount_budget_line_write_guard',
            'headcount_budget_line_delete_guard',
            'manager_headcount_budget_slots'
          )`,
    );
    expect(fnRows.rows).toHaveLength(5);
    for (const row of fnRows.rows) {
      expect(row.proconfig, row.sig).toContain('search_path=pg_catalog, pg_temp');
    }

    // Offboard and purge orgA via ludy_kernel.org_purge; confirm orgA rows removed & orgB intact
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
      await pClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgA.orgId,
          new Date(Date.now() - 40 * dayMs),
          orgA.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } catch (err) {
      if (pInTx) {
        await pClient.query('ROLLBACK').catch(() => {
          pBroken = true;
        });
      }
      throw err;
    } finally {
      pClient.release(pBroken);
    }

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39D-1 invariant cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.headcount_budget_line', 'ludy_hr.payroll_budget_plan']) {
      const leftA = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
      ).rows[0]?.c;
      expect(leftA, `${tbl} orgA`).toBe('0');

      const leftB = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgB.orgId])
      ).rows[0]?.c;
      expect(Number(leftB), `${tbl} orgB intact`).toBeGreaterThanOrEqual(1);
    }

    expect(planB.plan.id).toBeTruthy();
    expect(lineB.line.id).toBeTruthy();
  });

  // ============================================================================
  // Stage 39D Wave 2 Security Invariants (S39D-5, #11139)
  // ============================================================================

  async function postRevenueVoucher(
    o: {
      admin: string;
      owner: string;
      exec: <O>(userId: string, name: string, input: unknown) => Promise<O>;
      query: <O>(userId: string, name: string, input?: unknown) => Promise<O>;
    },
    date: string,
    amount: string,
  ): Promise<void> {
    const voucherInput: JournalVoucherRequest = {
      date,
      description: `Doanh thu ${date}`,
      lines: [
        { account: '112', debit: amount, credit: '0' },
        { account: '511', debit: '0', credit: amount },
      ],
    };
    const { proposalId } = await o.exec<{ proposalId: string }>(
      o.admin,
      'kernel.proposal.request',
      { command: 'finance.journal_voucher.record', input: voucherInput },
    );
    const detail = await o.query<{ revision: number }>(o.owner, 'kernel.inbox.get', {
      id: proposalId,
    });
    await o.exec(o.owner, 'kernel.proposal.approve', { id: proposalId, revision: detail.revision });
  }

  function budgetPortsFor(
    orgId: string,
    userId: string,
  ): HrBudgetBriefPorts {
    return {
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
    };
  }

  async function setupOpcOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'hr39d5-inv',
      subject: `opc-owner-${tag}`,
      email: `opc-owner-${tag}@hr39d5-inv.test`,
      name: 'Chu OPC 39D5',
    });
    const { orgId } = await createOrg(rt, asMfa(owner), `OPC S39D5 ${tag}`);
    const legalEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });
    return { orgId, legalEntityId, owner, exec, query };
  }

  it('Wave 2: enforces strict RBAC across all S39D-2 monetary paths, revokes archived/inactive managers immediately, and rejects cross-org legal_entity_id spoofing', async () => {
    const o = await setupMultiRoleOrg('w2-rbac-revoked');
    const foreignOrg = await setupOpcOrg('w2-foreign-le');

    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '180000000',
      targetRevenueVnd: '600000000',
      targetPayrollPctOfRevenue: '30',
    });

    // Dedicated empty department & work location with their own managers to verify archive revocation
    const db = createDb(appPool);
    const tempDeptMgr = await upsertIdentity(db, {
      issuer: 'hr39d5-inv',
      subject: `temp-dept-mgr-${randomUUID().slice(0, 8)}`,
      email: `temp-dept-mgr-${randomUUID().slice(0, 8)}@hr39d5-inv.test`,
      name: 'Truong Phong Tam Thoi',
    });
    const tempBranchMgr = await upsertIdentity(db, {
      issuer: 'hr39d5-inv',
      subject: `temp-branch-mgr-${randomUUID().slice(0, 8)}`,
      email: `temp-branch-mgr-${randomUUID().slice(0, 8)}@hr39d5-inv.test`,
      name: 'Quan Ly Chi Nhanh Tam Thoi',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [o.orgId, tempDeptMgr, tempBranchMgr],
    );

    const tempDept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Phong Du An Tam',
      code: 'TMPD',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: tempDept.departmentId,
      managerUserId: tempDeptMgr,
    });
    const tempLoc = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      legalEntityId: o.legalEntityId,
      code: 'CN-TMP',
      name: 'Chi nhanh Tam Thoi',
      address: '99 Vo Van Tan, TP.HCM',
      managerUserId: tempBranchMgr,
    });

    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: tempDept.departmentId,
      roleTitle: 'Chuyen vien Tam',
      approvedHeadcount: 2,
      plannedMonthlyGrossVnd: '18500000',
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'work_location',
      workLocationId: tempLoc.id,
      roleTitle: 'Giam sat Tam',
      approvedHeadcount: 3,
      plannedMonthlyGrossVnd: '21500000',
    });

    // 1. All non-admin roles receive 403 on EVERY S39D-2 monetary query/command and brief orchestrator
    for (const userId of [
      o.deptMgrA,
      o.deptMgrB,
      o.branchMgrQ1,
      o.branchMgrQ7,
      o.plainMember,
      o.viewer,
    ]) {
      await expect(
        o.query(userId, 'hr.budget.forecast.get', { startMonth: '2026-12', horizonMonths: 6 }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.query(userId, 'hr.budget.simulate_hire', {
          month: '2026-12',
          monthlyGrossVnd: '20000000',
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.query(userId, 'hr.budget.advisory_check', {
          targetKind: 'job_opening',
          month: '2026-12',
          proposedHeadcount: 1,
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(userId, 'hr.budget.export_xlsx', { startMonth: '2026-12', horizonMonths: 3 }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.query(userId, 'hr.budget.brief.read', { startMonth: '2026-12', horizonMonths: 3 }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(o.query(userId, 'hr.budget.ai_status', {})).rejects.toMatchObject({ status: 403 });
      await expect(
        generateHrBudgetBrief(
          hrBudgetAi(null, new DraftBudget()),
          budgetPortsFor(o.orgId, userId),
          rt,
          o.orgId,
          asMfa(userId),
          { startMonth: '2026-12', horizonMonths: 3, lang: 'vi' },
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 2. While active, temp managers see strictly their own headcount slots (zero VND)
    const activeDeptSlots = await o.query<HrHeadcountSlotListResult>(
      tempDeptMgr,
      'hr.budget.headcount.slots',
      { fiscalYear: 2026 },
    );
    expect(activeDeptSlots.slots).toHaveLength(1);
    expect(JSON.stringify(activeDeptSlots)).not.toContain('18500000');

    const activeBranchSlots = await o.query<HrHeadcountSlotListResult>(
      tempBranchMgr,
      'hr.budget.headcount.slots',
      { fiscalYear: 2026 },
    );
    expect(activeBranchSlots.slots).toHaveLength(1);
    expect(JSON.stringify(activeBranchSlots)).not.toContain('21500000');

    // Archive department & work location -> managers are immediately revoked (0 SQL rows & 403 oRPC)
    await o.exec(o.owner, 'hr.department.archive', { departmentId: tempDept.departmentId });
    await o.exec(o.owner, 'hr.workLocation.archive', { locationId: tempLoc.id });

    for (const [label, userId] of [
      ['archivedDeptMgr', tempDeptMgr],
      ['archivedBranchMgr', tempBranchMgr],
    ] as const) {
      await expect(
        o.query(userId, 'hr.budget.headcount.slots', { fiscalYear: 2026 }),
        `${label} oRPC slots denied`,
      ).rejects.toMatchObject({ status: 403, code: 'HR_BUDGET_SLOTS_FORBIDDEN' });

      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: userId, role: 'member', le_scope: ['*'], flags: [] },
        async (client) => {
          const rpcRes = await client.query(
            `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
            [o.legalEntityId, 2026],
          );
          expect(rpcRes.rows, `${label} SQL RPC 0 rows`).toHaveLength(0);
        },
      );
    }

    // Active manager sees 1 row in own scope with le_scope: ['*'], and 0 SQL RPC rows with mismatched le_scope
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Ky su He thong',
      approvedHeadcount: 4,
      plannedMonthlyGrossVnd: '26000000',
    });
    await withTenantCtx(
      {
        v: 1,
        org: o.orgId,
        actor: 'user',
        user: o.deptMgrA,
        role: 'member',
        le_scope: ['*'],
        flags: [],
      },
      async (client) => {
        const rpcRes = await client.query(
          `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
          [o.legalEntityId, 2026],
        );
        expect(rpcRes.rows).toHaveLength(1);
      },
    );
    const { id: leSecondary } = await o.exec<LegalEntity>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Phap nhan 2',
      kind: 'branch',
      taxCode: null,
      parentId: o.legalEntityId,
    });
    await withTenantCtx(
      {
        v: 1,
        org: o.orgId,
        actor: 'user',
        user: o.deptMgrA,
        role: 'member',
        le_scope: [leSecondary],
        flags: [],
      },
      async (client) => {
        const rpcRes = await client.query(
          `SELECT * FROM ludy_hr.manager_headcount_budget_slots($1::uuid, $2::integer)`,
          [o.legalEntityId, 2026],
        );
        expect(rpcRes.rows).toHaveLength(0);
      },
    );

    // 3. Composite FK (org_id, legal_entity_id) rejects cross-org legal_entity_id spoofing with 23503,
    //    and b_legal_entity trigger fills the org's default legal_entity_id when omitted.
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.payroll_budget_plan (org_id, legal_entity_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, created_by)
           VALUES ($1, $2, 2026, '2026-10', 'org', 1000000, $3)`,
          [o.orgId, foreignOrg.legalEntityId, o.owner],
          '23503',
          'payroll_budget_plan cross-org legal_entity_id rejected by composite FK',
        );

        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.headcount_budget_line (org_id, legal_entity_id, fiscal_year, scope_type, role_title, approved_headcount, created_by)
           VALUES ($1, $2, 2026, 'org', 'Cross-LE Spoof', 1, $3)`,
          [o.orgId, foreignOrg.legalEntityId, o.owner],
          '23503',
          'headcount_budget_line cross-org legal_entity_id rejected by composite FK',
        );

        const filledPlan = await client.query<{ legal_entity_id: string }>(
          `INSERT INTO ludy_hr.payroll_budget_plan (org_id, fiscal_year, period_month, scope_type, payroll_cap_vnd, status, created_by)
           VALUES ($1, 2026, '2026-09', 'org', 1000000, 'archived', $2)
           RETURNING legal_entity_id`,
          [o.orgId, o.owner],
        );
        expect(filledPlan.rows[0]?.legal_entity_id).toBe(o.legalEntityId);
      },
    );
  }, 60_000);

  it('Wave 2: reads live Finance revenue via read-only bridge with ZERO mutations to ludy_finance.*, falls back cleanly on apps_off, and omits empty OPC splits', async () => {
    const o = await setupMultiRoleOrg('w2-fin-bridge');

    // Use a completed past month (2026-11) so MTD-current-month target-floor logic never makes exceedsTargetRatio wall-clock dependent.
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-11',
      scopeType: 'org',
      payrollCapVnd: '100000000',
      targetRevenueVnd: '400000000',
      targetPayrollPctOfRevenue: '25',
      employerBurdenIncluded: true,
    });

    await postRevenueVoucher(o, '2026-11-08', '250000000');

    // Snapshot every org-scoped base table in ludy_finance.* (row count + content digest) to prove strictly zero mutations
    const financeTables = (
      await adminPool.query<{ table_name: string }>(
        `SELECT t.table_name
           FROM information_schema.tables t
           JOIN information_schema.columns c
             ON c.table_schema = t.table_schema AND c.table_name = t.table_name
          WHERE t.table_schema = 'ludy_finance'
            AND t.table_type = 'BASE TABLE'
            AND c.column_name = 'org_id'
          ORDER BY t.table_name`,
      )
    ).rows.map((r) => r.table_name);
    expect(financeTables.length).toBeGreaterThan(0);

    const snapshotFinanceTables = async () => {
      const snap: Record<string, { cnt: string; digest: string }> = {};
      for (const tbl of financeTables) {
        const safeTbl = `"${tbl.replaceAll('"', '""')}"`;
        const res = await adminPool.query<{ cnt: string; digest: string }>(
          `SELECT count(*)::text AS cnt,
                  md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) AS digest
             FROM ludy_finance.${safeTbl} t
            WHERE org_id = $1`,
          [o.orgId],
        );
        snap[tbl] = res.rows[0]!;
      }
      return snap;
    };

    const before = await snapshotFinanceTables();

    const liveForecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-11',
      horizonMonths: 3,
      includeTetAccrual: false,
      includePlannedHeadcount: false,
    });
    expect(liveForecast.revenueBridge.financeAppEnabled).toBe(true);
    expect(liveForecast.revenueBridge.revenueSource).toBe('finance_ledger');
    expect(liveForecast.revenueBridge.monthlyRevenueVnd).toBe('250000000');
    expect(liveForecast.revenueBridge.cashBalanceVnd).toBe('250000000');
    // Active gross: 22M + 28M + 16M = 66M -> 23.5% burden = 15,510,000 -> total = 81,510,000 -> 81.51M / 250M = 32.60%
    expect(liveForecast.revenueBridge.payrollPctOfRevenue).toBe('32.60');
    expect(liveForecast.revenueBridge.exceedsTargetRatio).toBe(true);

    const liveSim = await o.query<HrBudgetSimulateHireResult>(o.owner, 'hr.budget.simulate_hire', {
      legalEntityId: o.legalEntityId,
      month: '2026-11',
      monthlyGrossVnd: '20000000',
    });
    expect(liveSim.cashReserveSource).toBe('finance_ledger');
    expect(liveSim.cashReserveVnd).toBe('250000000');

    // Strictly ZERO mutations to ludy_finance.* tables
    const after = await snapshotFinanceTables();
    expect(after).toEqual(before);

    // Disable Finance in apps_off -> graceful fallback to manual_target (400,000,000 VND)
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'finance') WHERE org_id = $1`,
      [o.orgId],
    );
    const offForecast = await o.query<HrBudgetForecastResult>(o.owner, 'hr.budget.forecast.get', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-11',
      horizonMonths: 3,
      includeTetAccrual: false,
      includePlannedHeadcount: false,
    });
    expect(offForecast.revenueBridge.financeAppEnabled).toBe(false);
    expect(offForecast.revenueBridge.revenueSource).toBe('manual_target');
    expect(offForecast.revenueBridge.monthlyRevenueVnd).toBe('400000000');
    expect(offForecast.revenueBridge.cashBalanceVnd).toBeNull();
    // 81,510,000 / 400,000,000 = 20.38% (<= 25% target)
    expect(offForecast.revenueBridge.payrollPctOfRevenue).toBe('20.38');
    expect(offForecast.revenueBridge.exceedsTargetRatio).toBe(false);

    const offSimNoManual = await o.query<HrBudgetSimulateHireResult>(
      o.owner,
      'hr.budget.simulate_hire',
      {
        legalEntityId: o.legalEntityId,
        month: '2026-11',
        monthlyGrossVnd: '20000000',
      },
    );
    expect(offSimNoManual.cashReserveSource).toBe('unavailable');
    expect(offSimNoManual.simulation.runwayMonthsAfter).toBeNull();

    const offSimManual = await o.query<HrBudgetSimulateHireResult>(
      o.owner,
      'hr.budget.simulate_hire',
      {
        legalEntityId: o.legalEntityId,
        month: '2026-11',
        monthlyGrossVnd: '20000000',
        manualCashReserveVnd: '500000000',
      },
    );
    expect(offSimManual.cashReserveSource).toBe('manual_override');
    expect(offSimManual.cashReserveVnd).toBe('500000000');
    expect(offSimManual.simulation.runwayMonthsAfter).not.toBeNull();

    // Zero-setup 1-person OPC (0 departments, 0 work locations) omits splits cleanly
    const opc = await setupOpcOrg('w2-opc-defaults');
    const opcForecast = await opc.query<HrBudgetForecastResult>(opc.owner, 'hr.budget.forecast.get', {
      startMonth: '2026-11',
      horizonMonths: 6,
    });
    expect(opcForecast.hasDepartments).toBe(false);
    expect(opcForecast.hasBranches).toBe(false);
    expect(opcForecast.departmentSplits).toEqual([]);
    expect(opcForecast.branchSplits).toEqual([]);
    expect(opcForecast.revenueBridge.revenueSource).toBe('unavailable');
  }, 60_000);

  it('Wave 2: verifies exact decimal.js 23.5% VN statutory caps, offers, probation/addendum raises, exits, Tet cliff, and +1 Hire simulator', async () => {
    const opc = await setupOpcOrg('w2-decimal-math');

    // Zero-burn OPC "+1 Hire" simulation (before adding any employees)
    const opcZeroBurnSim = await opc.query<HrBudgetSimulateHireResult>(
      opc.owner,
      'hr.budget.simulate_hire',
      {
        legalEntityId: opc.legalEntityId,
        month: '2026-12',
        monthlyGrossVnd: '20000000',
        count: 1,
        region: 'I',
        includeUnionFee: true,
        includeTetAccrual: true,
        manualCashReserveVnd: '200000000',
      },
    );
    expect(opcZeroBurnSim.currentMonthlyPayrollCostVnd).toBe('0');
    expect(opcZeroBurnSim.simulation.perHireEmployerBurdenVnd).toBe('4700000'); // 21.5% (4.3M) + 2% KPCD (0.4M)
    expect(opcZeroBurnSim.simulation.employerInsuranceTotalVnd).toBe('4300000');
    expect(opcZeroBurnSim.simulation.unionFeeEmployerVnd).toBe('400000');
    expect(opcZeroBurnSim.simulation.effectiveBurdenRatePct).toBe('23.50');
    expect(opcZeroBurnSim.simulation.perHireMonthlyCashCostVnd).toBe('24700000');
    expect(opcZeroBurnSim.simulation.runwayMonthsBefore).toBeNull();
    // 200,000,000 / 24,700,000 = 8.10 months
    expect(opcZeroBurnSim.simulation.runwayMonthsAfter).toBe('8.10');
    expect(opcZeroBurnSim.simulation.runwayDeltaMonths).toBeNull();

    // 1. High earner above statutory caps (120,000,000 VND, Region I):
    //    2026-12: BHXH/BHYT/KPCD capped at 20x 2,530,000 = 50,600,000; BHTN capped at 20x 5,310,000 = 106,200,000
    //    2027-01: BHTN cap increases to 20x 5,700,000 = 114,000,000
    await opc.exec<HrWritten>(opc.owner, 'hr.payroll.employee.add', {
      legalEntityId: opc.legalEntityId,
      displayName: 'Giam Doc Luong Tran',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '120000000',
      },
    });

    // 2. Probation employee (17M in 2026-12 -> 20M step-up on 2027-01-01 -> 25M addendum raise on 2027-02-01)
    const probEmp = await opc.exec<HrWritten>(opc.owner, 'hr.payroll.employee.add', {
      legalEntityId: opc.legalEntityId,
      displayName: 'Ky Su Tang Luong',
      employment: {
        effectiveFrom: '2026-11-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '20000000',
        probationRoleTier: 'enterprise_manager',
        probationEndOn: '2026-12-31',
        probationWage: '17000000',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, previous_pay_rate, new_pay_rate, status, issued_at)
       VALUES ($1, $2, $3, $4, 'PL-39D5-01', '2027-02-01', 'Dieu chinh luong', 20000000, 25000000, 'issued', now())`,
      [opc.orgId, randomUUID(), opc.legalEntityId, probEmp.employeeId],
    );

    // 3. Scheduled exit employee (15M, ended_on = 2027-01-31 -> active in Dec & Jan, dropped in Feb)
    const exitEmp = await opc.exec<HrWritten>(opc.owner, 'hr.payroll.employee.add', {
      legalEntityId: opc.legalEntityId,
      displayName: 'Nhan Su Sap Nghi',
      employment: {
        effectiveFrom: '2026-09-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '15000000',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2027-01-31' WHERE org_id = $1 AND id = $2`,
      [opc.orgId, exitEmp.employeeId],
    );

    // 4. Committed job_offer starting 2027-01-01 (probation 2 months @ 17M, then 20M from 2027-03)
    const openId = randomUUID();
    const candId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, title, region, status)
       VALUES ($1, $2, $3, 'Product Designer', 'I', 'open')`,
      [opc.orgId, openId, opc.legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Cam Ket', 'offer')`,
      [opc.orgId, candId, opc.legalEntityId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, probation_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-39D5-01', 'Product Designer', 20000000, 17000000, 0, 2, '2027-01-01', 'accepted')`,
      [opc.orgId, opc.legalEntityId, candId, openId],
    );

    const forecast = await opc.query<HrBudgetForecastResult>(opc.owner, 'hr.budget.forecast.get', {
      legalEntityId: opc.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 6,
      includeTetAccrual: true,
      tetPayoutMonth: '2027-01',
      tetBonusMonths: '1',
      includeUnionFee: true,
      includePendingOffers: true,
      includePlannedHeadcount: false,
    });

    const dec = forecast.months[0]!;
    const jan = forecast.months[1]!;
    const feb = forecast.months[2]!;
    const mar = forecast.months[3]!;

    // Verify exact capped employer burden in 2026-12: 120M (capped) + 17M + 15M = 152M gross
    const b120Dec = calculateEmployerStatutoryBurden({
      month: '2026-12',
      monthlyGrossVnd: '120000000',
      region: 'I',
    });
    const b120Jan = calculateEmployerStatutoryBurden({
      month: '2027-01',
      monthlyGrossVnd: '120000000',
      region: 'I',
    });
    const b17Dec = calculateEmployerStatutoryBurden({
      month: '2026-12',
      monthlyGrossVnd: '17000000',
      region: 'I',
    });
    const b15Dec = calculateEmployerStatutoryBurden({
      month: '2026-12',
      monthlyGrossVnd: '15000000',
      region: 'I',
    });
    // Exact statutory insurance base caps: 20x 2,530,000 = 50,600,000 (BHXH/BHYT/KPCD),
    // 20x 5,310,000 = 106,200,000 (BHTN Region I in 2026-12), 20x 5,700,000 = 114,000,000 (2027-01)
    expect(b120Dec.socialInsuranceBaseVnd).toBe('50600000');
    expect(b120Dec.unemploymentInsuranceBaseVnd).toBe('106200000');
    expect(b120Jan.socialInsuranceBaseVnd).toBe('50600000');
    expect(b120Jan.unemploymentInsuranceBaseVnd).toBe('114000000');
    expect(dec.activeGrossVnd).toBe('152000000');
    expect(dec.activeEmployerBurdenVnd).toBe(
      money(b120Dec.employerBurdenTotalVnd)
        .plus(b17Dec.employerBurdenTotalVnd)
        .plus(b15Dec.employerBurdenTotalVnd)
        .toFixed(0),
    );
    expect(dec.activeHeadcount).toBe(3);
    expect(dec.committedOfferHeadcount).toBe(0);

    // Verify 2027-01: probEmp steps up to 20M (120M + 20M + 15M = 155M active gross),
    // committed offer starts at 17M probation, and Tet payout cliff fires on active + committed gross (172M)!
    expect(jan.activeGrossVnd).toBe('155000000');
    expect(jan.committedOfferHeadcount).toBe(1);
    expect(jan.committedOfferGrossVnd).toBe('17000000');
    expect(jan.isTetPayoutMonth).toBe(true);
    expect(jan.tetPayoutCliffVnd).toBe('172000000');
    expect(jan.isCashCliff60d).toBe(true);
    expect(jan.cliffReasons).toContain('tet_payout');
    expect(jan.cliffReasons).toContain('committed_offers');

    // Verify 2027-02: exitEmp dropped (2 active), probEmp addendum raises 20M -> 25M (120M + 25M = 145M)
    expect(feb.activeHeadcount).toBe(2);
    expect(feb.activeGrossVnd).toBe('145000000');
    expect(feb.committedOfferGrossVnd).toBe('17000000');

    // Verify 2027-03: 60-day statutory probation from 2027-01-01 ends on 2027-03-01 (non-leap Feb = 28d):
    // 1 probation day @ 17M + 30 formal days @ 20M over 31 days = 19,903,226; full 20,000,000 starts in 2027-04.
    const apr = forecast.months[4]!;
    expect(mar.committedOfferGrossVnd).toBe('19903226');
    expect(apr.committedOfferGrossVnd).toBe('20000000');

    // Verify "+1 Hire" above-cap calculation matches pure l10n-vn simulateHireImpact exactly
    const cappedSim = await opc.query<HrBudgetSimulateHireResult>(
      opc.owner,
      'hr.budget.simulate_hire',
      {
        legalEntityId: opc.legalEntityId,
        month: '2026-12',
        monthlyGrossVnd: '120000000',
        count: 1,
        region: 'I',
        includeUnionFee: true,
        includeTetAccrual: true,
      },
    );
    const pureExpected = simulateHireImpact({
      month: '2026-12',
      monthlyGrossVnd: '120000000',
      count: 1,
      region: 'I',
      includeUnionFee: true,
      includeTetAccrual: true,
      currentMonthlyPayrollCostVnd: cappedSim.currentMonthlyPayrollCostVnd,
    });
    expect(cappedSim.simulation.perHireEmployerBurdenVnd).toBe(
      pureExpected.perHireEmployerBurdenVnd,
    );
    expect(cappedSim.simulation.perHireTetAccrualVnd).toBe(pureExpected.perHireTetAccrualVnd);
    expect(cappedSim.simulation.incrementalMonthlyCashCostVnd).toBe(
      pureExpected.incrementalMonthlyCashCostVnd,
    );
    expect(cappedSim.simulation.effectiveBurdenRatePct).toBe(
      pureExpected.burdenBreakdown.effectiveBurdenRatePct,
    );
  }, 60_000);

  it('Wave 2: keeps hr.budget.advisory_check strictly non-blocking so over-budget warnings never block opening a job_opening or approving a payroll_run', async () => {
    const o = await setupMultiRoleOrg('w2-non-blocking');

    // Tight org budget cap (10M/mo vs 81.51M active run-rate) + tight headcount line (1 approved vs 2 active in deptA)
    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '10000000',
      employerBurdenIncluded: true,
    });
    await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Engineer',
      approvedHeadcount: 1,
    });

    // 1. Advisory check warns over_budget for job_opening, yet owner opens a new job_opening cleanly
    const openingAdv = await o.query<HrBudgetAdvisoryCheckResult>(
      o.owner,
      'hr.budget.advisory_check',
      {
        legalEntityId: o.legalEntityId,
        targetKind: 'job_opening',
        month: '2026-12',
        departmentId: o.deptAId,
        proposedMonthlyGrossVnd: '25000000',
        proposedHeadcount: 1,
      },
    );
    expect(openingAdv.advisoryOnly).toBe(true);
    expect(openingAdv.blocked).toBe(false);
    expect(openingAdv.advisoryStatus).toBe('over_budget');
    expect(openingAdv.exceedsPayrollCap).toBe(true);
    expect(openingAdv.exceedsHeadcountPlan).toBe(true);

    const createdOpening = await o.exec<HrOpeningWritten>(o.owner, 'hr.recruiting.opening.add', {
      legalEntityId: o.legalEntityId,
      departmentId: o.deptAId,
      title: 'Senior Platform Engineer (Over-Budget Allowed)',
      region: 'I',
      budgetMinWage: '22000000',
      budgetMaxWage: '28000000',
    });
    expect(createdOpening.openingId).toBeTruthy();

    // 2. Advisory check warns over_budget for payroll_run, yet owner opens, recalculates, and approves the run cleanly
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
    expect(runAdv.advisoryStatus).toBe('over_budget');
    expect(runAdv.exceedsPayrollCap).toBe(true);

    const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    const approved = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.approve', {
      runId: run.runId,
      fingerprint: sheet.fingerprint,
      acceptFlags: true,
    });
    expect(approved.runId).toBe(run.runId);
    const approvedSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
      runId: run.runId,
    });
    expect(approvedSheet.run.status).toBe('approved');
  }, 60_000);

  it('Wave 2: neutralizes =, +, -, @, \\t, \\r formula prefixes across all 3 XLSX sheets with zero raw VND/PII in audit_event', async () => {
    // Pure sanitizer check across all 6 dangerous prefixes
    for (const raw of [
      '=HYPERLINK("http://evil.test","Click")',
      '+CMD|\' /C calc\'!A0',
      '-2+3',
      '@SUM(1,2)',
      '\t=1+1',
      '\r+1+1',
    ]) {
      const safe = neutralizeBudgetCellText(raw);
      expect(safe.startsWith("'"), `neutralizeBudgetCellText(${JSON.stringify(raw)})`).toBe(true);
    }

    const o = await setupMultiRoleOrg('w2-xlsx-safety');
    const evilDept = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: '=HYPERLINK("http://evil.test","Dept")',
      code: 'XEQ',
      payFunction: 'admin',
    });
    const evilLoc = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      legalEntityId: o.legalEntityId,
      code: 'CN-PL',
      name: '+CMD|\' /C calc\'!A0',
      address: '10 Le Lai',
    });

    // Seed employees + offer + addendum + exit carrying -, @, \t, \r prefixes into Committed Pipeline
    const addEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Bi Mat Xlsx 39D5',
      departmentId: evilDept.departmentId,
      homeLocationId: evilLoc.id,
      jobTitle: '\t=1+1',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '33330000',
      },
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.contract_addendum
         (org_id, id, legal_entity_id, employee_id, addendum_number, effective_on, change_summary, previous_pay_rate, new_pay_rate, status, issued_at)
       VALUES ($1, $2, $3, $4, 'PL-XLSX-1', '2027-01-01', 'Raise', 33330000, 38880000, 'issued', now())`,
      [o.orgId, randomUUID(), o.legalEntityId, addEmp.employeeId],
    );

    const exitEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Nghi Bi Mat Xlsx',
      departmentId: evilDept.departmentId,
      homeLocationId: evilLoc.id,
      jobTitle: '@SUM(1,2)',
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '19990000',
      },
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET status = 'ended', ended_on = '2027-01-31' WHERE org_id = $1 AND id = $2`,
      [o.orgId, exitEmp.employeeId],
    );

    const probEmp = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: 'Nhan Su Thu Viec Bi Mat Xlsx',
      departmentId: evilDept.departmentId,
      jobTitle: '\r+1+1',
      employment: {
        effectiveFrom: '2026-11-01',
        contractType: 'fixed_term',
        termMonths: 12,
        region: 'I',
        baseWage: '21110000',
        probationRoleTier: 'enterprise_manager',
        probationEndOn: '2026-12-31',
        probationWage: '18000000',
      },
    });
    expect(probEmp.employeeId).toBeTruthy();

    // Preserve raw leading \t and \r directly on DB job_title (bypassing zHrJobTitle.trim()) so XLSX pipeline rows carry all 6 prefixes end-to-end.
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET job_title = E'\\t=1+1' WHERE org_id = $1 AND id = $2`,
      [o.orgId, addEmp.employeeId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET job_title = E'\\r+1+1' WHERE org_id = $1 AND id = $2`,
      [o.orgId, probEmp.employeeId],
    );

    const openId = randomUUID();
    const candId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, id, legal_entity_id, department_id, title, region, status)
       VALUES ($1, $2, $3, $4, '-2+3', 'I', 'open')`,
      [o.orgId, openId, o.legalEntityId, evilDept.departmentId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.candidate (org_id, id, legal_entity_id, opening_id, display_name, stage)
       VALUES ($1, $2, $3, $4, 'Ung Vien Xlsx Bi Mat', 'offer')`,
      [o.orgId, candId, o.legalEntityId, openId],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.job_offer
         (org_id, legal_entity_id, candidate_id, opening_id, offer_number, job_title, offered_base_wage, allowances_wage, probation_months, start_on, status)
       VALUES ($1, $2, $3, $4, 'OFF-XLSX-1', '-2+3', 27770000, 0, 0, '2027-01-01', 'accepted')`,
      [o.orgId, o.legalEntityId, candId, openId],
    );

    await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '98765000',
    });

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
    expect(exported.pipelineCount).toBeGreaterThanOrEqual(4);

    const inspected = await inspectPayrollBudgetWorkbook(Buffer.from(exported.base64, 'base64'));
    expect(inspected.sheetNames).toEqual([
      'Budget vs Actual',
      'Committed Pipeline',
      '3-6-12M Cash Outflow',
    ]);
    expect(inspected.formulaCellCount).toBe(0);
    // No cell across any of the 3 sheets may begin with an unneutralized formula prefix
    expect(inspected.stringValues.some((v) => /^[\s\t\r\n]*[=+\-@]/.test(v))).toBe(false);
    // Verify all 6 formula prefixes are positively present in neutralized form across the exported workbook
    expect(inspected.stringValues.some((v) => v.startsWith("'=HYPERLINK"))).toBe(true);
    expect(inspected.stringValues.some((v) => v.startsWith("'+CMD"))).toBe(true);
    expect(inspected.stringValues.some((v) => v.startsWith("'-2+3"))).toBe(true);
    expect(inspected.stringValues.some((v) => v.startsWith("'@SUM(1,2)"))).toBe(true);
    expect(inspected.stringValues.some((v) => v.startsWith("'\t=1+1"))).toBe(true);
    expect(
      inspected.stringValues.some((v) => v.startsWith("'\r+1+1") || v.startsWith("'\n+1+1")),
    ).toBe(true);

    // Zero raw VND amounts or employee PII names in ludy_kernel.audit_event across all Stage 39D commands
    const { rows: auditRows } = await adminPool.query<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command LIKE 'hr.budget.%'`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const auditJson = JSON.stringify(auditRows.map((r) => r.detail));
    for (const secret of [
      '98765000',
      '33330000',
      '38880000',
      '27770000',
      'Nhan Su Bi Mat Xlsx 39D5',
      'Nhan Su Nghi Bi Mat Xlsx',
      'Ung Vien Xlsx Bi Mat',
    ]) {
      expect(auditJson, `audit_event must not contain ${secret}`).not.toContain(secret);
    }
  }, 60_000);

  it('Wave 2: enforces Ly 3 deterministic llmCost:0 checks, AI_FEATURES[hr.budget_brief], D1..Dn/B1..Bn aliases, PayrollPromptLeakError, and content-free Vy watches & Stage 37 notifications', async () => {
    expect(AI_FEATURES['hr.budget_brief']).toBe('hr');

    const o = await setupMultiRoleOrg('w2-ly-vy-sec');
    // Digit-free secret employee name so model-output PII leak check is strictly isolated from numeric grounding checks.
    const secretEmpName = 'Hoang Thi Bi Mat';
    await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.legalEntityId,
      displayName: secretEmpName,
      departmentId: o.deptAId,
      homeLocationId: o.locQ1Id,
      employment: {
        effectiveFrom: '2026-10-01',
        contractType: 'fixed_term',
        region: 'I',
        baseWage: '35000000',
      },
    });

    const planRes = await o.exec<HrBudgetPlanActionResult>(o.owner, 'hr.budget.plan.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      periodMonth: '2026-12',
      scopeType: 'org',
      payrollCapVnd: '40000000',
      targetRevenueVnd: '120000000',
      targetPayrollPctOfRevenue: '20',
      employerBurdenIncluded: true,
    });
    await adminPool.query(
      `INSERT INTO ludy_hr.job_opening (org_id, legal_entity_id, department_id, title, region, status)
       VALUES ($1, $2, $3, 'Backend Over Quota', 'I', 'open')`,
      [o.orgId, o.legalEntityId, o.deptAId],
    );
    const hcRes = await o.exec<HrHeadcountLineActionResult>(o.owner, 'hr.budget.headcount.upsert', {
      legalEntityId: o.legalEntityId,
      fiscalYear: 2026,
      scopeType: 'department',
      departmentId: o.deptAId,
      roleTitle: 'Engineer',
      approvedHeadcount: 1,
    });

    // 1. 3 deterministic checks run with llmCost: 0 and 100% AI-off parity
    const aiOffBrief = await generateHrBudgetBrief(
      hrBudgetAi(null, new DraftBudget()),
      budgetPortsFor(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      {
        legalEntityId: o.legalEntityId,
        startMonth: '2026-12',
        horizonMonths: 6,
        tetPayoutMonth: '2027-01',
        lang: 'vi',
      },
    );
    expect(aiOffBrief.ai).toEqual({ ok: false, reason: 'off' });
    expect(aiOffBrief.tainted).toBe(true);
    expect(aiOffBrief.humanApprovalRequired).toBe(true);
    expect(aiOffBrief.checks.map((c) => c.code)).toEqual([
      'budget_overrun',
      'payroll_revenue_ratio_spike',
      'cash_cliff_60d',
    ]);
    expect(aiOffBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(aiOffBrief.summary).not.toContain(secretEmpName);
    expect(aiOffBrief.summary).not.toContain('Ky thuat San pham');
    expect(aiOffBrief.summary).not.toContain('Chi nhanh Quan 1');

    // Pure deterministic check helper also returns all 3 checks at llmCost: 0
    const sourceData = await o.query<HrBudgetBriefSourceData>(o.owner, 'hr.budget.brief.read', {
      legalEntityId: o.legalEntityId,
      startMonth: '2026-12',
      horizonMonths: 6,
      tetPayoutMonth: '2027-01',
      lang: 'vi',
    });
    expect(sourceData.forbiddenTerms).toContain(secretEmpName);
    expect(sourceData.forbiddenTerms).toContain('Ky thuat San pham');
    expect(sourceData.forbiddenTerms).toContain('Chi nhanh Quan 1');
    const pureChecks = evaluateBudgetDeterministicChecks({
      orgStatus: sourceData.source.summary.orgStatus,
      overBudgetScopeCount: sourceData.source.summary.overBudgetScopeCount,
      nearCapScopeCount: sourceData.source.summary.nearCapScopeCount,
      utilizationCommittedPct: sourceData.source.summary.utilizationCommittedPct,
      revenueRatio: sourceData.source.revenueRatio,
      cashCliffs60d: sourceData.source.cashCliffs60d,
    });
    expect(pureChecks).toEqual(aiOffBrief.checks);

    // 2. PayrollPromptLeakError rejects invalid employee alias (E1) AND catches forbidden-term leaks on valid payloads
    expect(() =>
      buildBudgetBriefPrompt(
        {
          language: 'vi',
          source: {
            ...sourceData.source,
            departmentScopes: [
              {
                ...sourceData.source.departmentScopes[0]!,
                scopeAlias: 'E1',
              },
            ],
          },
        },
        sourceData.forbiddenTerms,
      ),
    ).toThrow(PayrollPromptLeakError);

    expect(() =>
      buildBudgetBriefPrompt(
        {
          language: 'vi',
          source: sourceData.source,
        },
        ['2026-12'],
      ),
    ).toThrow(PayrollPromptLeakError);

    // 3. Metered AI brief passes strictly D1..Dn / B1..Bn aliases, succeeds on clean output (control), and refuses model output PII leaks
    const meterCalls: string[] = [];
    const stubMeter: AiMeter = {
      admit: async (call) => {
        meterCalls.push(`admit:${call.feature}`);
      },
      record: async (call) => {
        meterCalls.push(`record:${call.feature}`);
      },
    };

    const cleanControlRes = await generateHrBudgetBrief(
      hrBudgetAi(
        {
          hrBudgetBrief: async (briefInput, opts) =>
            askBudgetBrief(briefInput, {
              ...opts,
              generate: async ({ prompt }) => {
                expect(prompt).toContain('D1');
                expect(prompt).toContain('B1');
                expect(prompt).not.toContain(secretEmpName);
                expect(prompt).not.toContain('Ky thuat San pham');
                expect(prompt).not.toContain('Chi nhanh Quan 1');
                return metered('hr.budget_brief', async () => ({
                  output: {
                    summary: 'Quy luong dang vuot han muc da thiet lap trong ky hien tai.',
                    highlights: ['D1 vuot han muc.'],
                    nextActions: ['Kiem tra lai ngan sach.'],
                  },
                  usage: { inputTokens: 80, outputTokens: 30 },
                }));
              },
            }),
        },
        new DraftBudget(),
      ),
      budgetPortsFor(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'vi' },
      stubMeter,
    );
    expect(cleanControlRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(cleanControlRes.tainted).toBe(true);
    expect(cleanControlRes.humanApprovalRequired).toBe(true);

    const leakRefusedRes = await generateHrBudgetBrief(
      hrBudgetAi(
        {
          hrBudgetBrief: async (briefInput, opts) =>
            askBudgetBrief(briefInput, {
              ...opts,
              generate: async () =>
                metered('hr.budget_brief', async () => ({
                  output: {
                    summary: `Nhan vien ${secretEmpName} lam vuot quy luong.`,
                    highlights: ['D1 vuot han muc.'],
                    nextActions: ['Kiem tra lai ngan sach.'],
                  },
                  usage: { inputTokens: 80, outputTokens: 30 },
                })),
            }),
        },
        new DraftBudget(),
      ),
      budgetPortsFor(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'vi' },
      stubMeter,
    );
    expect(leakRefusedRes.ai).toEqual({ ok: false, reason: 'refused' });
    expect(leakRefusedRes.tainted).toBe(true);
    expect(leakRefusedRes.humanApprovalRequired).toBe(true);
    expect(leakRefusedRes.summary).not.toContain(secretEmpName);
    expect(meterCalls).toEqual([
      'admit:hr.budget_brief',
      'record:hr.budget_brief',
      'admit:hr.budget_brief',
      'record:hr.budget_brief',
    ]);

    // Budget exhausted degrades cleanly to deterministic fallback
    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetFallback = await generateHrBudgetBrief(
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
      budgetPortsFor(o.orgId, o.owner),
      rt,
      o.orgId,
      asMfa(o.owner),
      { legalEntityId: o.legalEntityId, startMonth: '2026-12', horizonMonths: 6, lang: 'en' },
      exhaustedMeter,
    );
    expect(budgetFallback.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetFallback.tainted).toBe(true);
    expect(budgetFallback.humanApprovalRequired).toBe(true);

    // 4. Content-free Vy watches in hr.action_feed (zero VND, zero PII, salary-isolated by role)
    const nowIso = '2026-12-15T09:00:00+07:00';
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
    expect(ownerFeedJson).not.toContain('40000000');
    expect(ownerFeedJson).not.toContain('35000000');
    expect(ownerFeedJson).not.toContain(secretEmpName);

    // L1 dept manager receives ONLY hiring-budget-alert (/hr/my headcount_slots), NEVER payroll-budget-overrun
    const mgrFeed = await o.query<HrActionFeedResult>(o.deptMgrA, 'hr.action_feed', { now: nowIso });
    expect(mgrFeed.llmCost).toBe(0);
    expect(mgrFeed.items.find((i) => i.id === 'payroll-budget-overrun')).toBeUndefined();
    expect(mgrFeed.items.find((i) => i.id === 'hiring-budget-alert')).toMatchObject({
      category: 'hiring_budget_alert',
      href: '/hr/my',
      tabHint: 'headcount_slots',
    });
    const mgrFeedJson = JSON.stringify(mgrFeed);
    expect(mgrFeedJson).not.toContain('40000000');
    expect(mgrFeedJson).not.toContain('35000000');
    expect(mgrFeedJson).not.toContain(secretEmpName);

    // Plain member & viewer see neither watch
    const viewerFeed = await o.query<HrActionFeedResult>(o.viewer, 'hr.action_feed', { now: nowIso });
    expect(viewerFeed.items).toEqual([]);

    // 5. Stage 37 notifications emit strictly content-free detail: {} with role-scoped recipients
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
    const overrunRecipients = new Set(overrunNotifs.map((r) => r.user_id));
    expect(overrunRecipients.has(o.admin)).toBe(true);
    expect(overrunRecipients.has(o.deptMgrA)).toBe(false);
    expect(overrunRecipients.has(o.branchMgrQ1)).toBe(false);
    expect(overrunRecipients.has(o.plainMember)).toBe(false);
    for (const row of overrunNotifs) {
      expect(row.detail).toEqual({});
    }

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
    const hiringRecipients = new Set(hiringNotifs.map((r) => r.user_id));
    expect(hiringRecipients.has(o.admin)).toBe(true);
    expect(hiringRecipients.has(o.deptMgrA)).toBe(true);
    expect(hiringRecipients.has(o.deptMgrB)).toBe(false);
    expect(hiringRecipients.has(o.branchMgrQ1)).toBe(false);
    expect(hiringRecipients.has(o.plainMember)).toBe(false);
    for (const row of hiringNotifs) {
      expect(row.detail).toEqual({});
    }
  }, 60_000);
});
