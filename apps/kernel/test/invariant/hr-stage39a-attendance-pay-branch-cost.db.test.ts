// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39A Slice 5 (S39A-5, #10363, docs/plan/payroll.md section 38):
// Self-contained PostgreSQL 17 security invariant suite for Attendance-Driven Pay Rules
// ("Chuyen can" bonus & per-worked-day allowances) and Actual Multi-Branch Payroll Cost Allocation:
// 1. Cross-org & legal-entity RLS isolation (le_scope, mcp_sealed_closed, member_vy_sealed_closed,
//    DELETE false, pg_proc hardening) on ludy_hr.attendance_bonus_policy and
//    ludy_hr.payroll_branch_allocation, plus full ludy_kernel.org_purge(integer) cleanup.
// 2. Strict branch-manager salary isolation: active work_location.manager_user_id (member role)
//    reads 0 rows from ludy_hr.payroll_branch_allocation via direct RLS, receives 403 on
//    hr.payroll.branch_cost.get, hr.payroll.branch_cost.export_xlsx, hr.payroll.attendance_pay.preview,
//    and hr.payroll.run.sync_attendance_pay, and receives zero branch-cost-spike or
//    chuyen-can-near-miss items in hr.action_feed.
// 3. decimal.js exact money invariants: Chuyen can qualification and near-miss boundaries (0 vs 1
//    late/early incident, unpaid leave limit, min worked days, missing checkout), per_worked_day
//    allowance calculation without double-proration on monthly contracts, 1,200,000 VND/month lunch
//    PIT-exempt cap split, and exact VND largest-remainder tie-out (SUM(branch.employer_cost_vnd)
//    === run.employer_cost, SUM(branch.gross_vnd) === run.gross, SUM(floater_cost_lent_vnd) ===
//    SUM(floater_cost_borrowed_vnd)).
// 4. Frozen-run immutability & erasure guards: hr.payroll.run.sync_attendance_pay and direct DB
//    writes to ludy_hr.payroll_branch_allocation fail closed once a payroll run is approved, paid,
//    or closed (frozen_at IS NOT NULL); recurring_allowance_write_guard blocks edits to
//    calc_basis and prorate_cap_days on erased employees.
// 5. Formula-safe XLSX & Ly PII guard: formula-safe XLSX export (=, +, -, @ branch names
//    neutralized, 0 formula cells, zero raw VND in audit_event), Ly 3 deterministic checks
//    (llmCost: 0), E1..En / B1..Bn pseudonymization, PayrollPromptLeakError leak refusal,
//    grounding refusal, and zero autonomous payroll mutations.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askAttendancePayBrief,
  buildAttendancePayBriefPrompt,
  evaluateAttendancePayDeterministicChecks,
  metered,
  withAiScope,
  type HrAttendancePayBriefInput,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zHrPayrollInputs,
  type HrActionFeedResult,
  type HrAttendanceBonusPolicyActionResult,
  type HrAttendancePayPreviewResult,
  type HrBranchPayrollCostExportResult,
  type HrBranchPayrollCostResult,
  type HrDepartmentWritten,
  type HrRecurringAllowanceActionResult,
  type HrRunSheet,
  type HrRunSyncAttendancePayResult,
  type HrRunWritten,
  type HrSelfAttendancePayResult,
  type HrShiftTemplateView,
  type HrWorkLocationView,
  type HrWritten,
  type LegalEntity,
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
import {
  calculatePerWorkedDayAllowance,
  evaluateAttendanceBonusPolicy,
  money,
  toMoney,
  type PayrollBreakdown,
} from '@ludy/l10n-vn';
import {
  hrCommands,
  hrQueries,
  inspectBranchPayrollCostWorkbook,
} from '@ludy/mod-hr';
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

const CANARY_EMP_Q1 = 'Nguyen Van CanaryPayQ1';
const CANARY_EMP_Q7 = 'Tran Thi CanaryPayQ7';
const CANARY_EMP_TD = 'Le Minh CanaryPayTD';
const CANARY_EMP_ERASED = 'Pham Van CanaryErased39A';
const CANARY_BRANCH_Q1 = 'Chi Nhanh Canary Q1 Secret';

const JUL_WORK_DAYS = [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 13, 14] as const;
const AUG_WORK_DAYS = [1, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22, 24] as const;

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

suite(
  'HR Stage 39A S39A-5 Attendance-Driven Pay Rules, Branch Payroll Cost Salary Isolation & Security Invariants (#10363)',
  () => {
    const dbName = `ludy_inv_hr39a5_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

    const asUser = (userId: string) => ({
      type: 'user' as const,
      userId,
      aal: 'aal1' as const,
      sessionId: randomUUID(),
    });
    const asMfa = (userId: string) => ({
      type: 'user' as const,
      userId,
      aal: 'aal2' as const,
      sessionId: randomUUID(),
      mfaAt: Math.floor(Date.now() / 1000),
    });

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
      matcher: { code?: string; message?: RegExp },
      label?: string,
    ): Promise<void> {
      await client.query('SAVEPOINT inv_sp');
      try {
        const expected: Record<string, unknown> = {};
        if (matcher.code) expected.code = matcher.code;
        if (matcher.message) expected.message = expect.stringMatching(matcher.message);
        await expect(client.query(sqlText, [...params]), label).rejects.toMatchObject(expected);
      } finally {
        await client.query('ROLLBACK TO SAVEPOINT inv_sp');
        await client.query('RELEASE SAVEPOINT inv_sp');
      }
    }

    async function seedWorkedDays(params: {
      orgId: string;
      legalEntityId: string;
      employeeId: string;
      month: string;
      days: ReadonlyArray<{
        day: number;
        workLocationId: string | null;
        workedMinutes?: number;
        lateMinutes?: number;
        missingCheckout?: boolean;
      }>;
    }): Promise<void> {
      for (const d of params.days) {
        const dd = String(d.day).padStart(2, '0');
        const workDate = `${params.month}-${dd}`;
        const startHour = 8;
        const startMin = d.lateMinutes ?? 0;
        const checkInIso = `${workDate}T${String(startHour + Math.floor(startMin / 60)).padStart(2, '0')}:${String(startMin % 60).padStart(2, '0')}:00+07:00`;
        const workedMins = d.workedMinutes ?? 480;
        const checkOutIso = d.missingCheckout ? null : `${workDate}T17:00:00+07:00`;
        await adminPool.query(
          `INSERT INTO ludy_hr.attendance_log (
             org_id, legal_entity_id, employee_id, work_date,
             checked_in_at, checked_out_at, check_in_method,
             worked_minutes, status, work_location_id
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::date, $5::timestamptz, $6::timestamptz, 'web', $7::int, $8::text, $9::uuid)`,
          [
            params.orgId,
            params.legalEntityId,
            params.employeeId,
            workDate,
            checkInIso,
            checkOutIso,
            d.missingCheckout ? null : workedMins,
            d.missingCheckout ? 'missing_checkout' : 'present',
            d.workLocationId,
          ],
        );
      }
    }

    async function setupOrg(prefix: string) {
      const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
      const db = createDb(appPool);
      const person = (role: string, name: string) =>
        upsertIdentity(db, {
          issuer: 'hr39a5-inv',
          subject: `${role}-${tag}`,
          email: `${role}-${tag}@hr39a5.test`,
          name,
        });

      const owner = await person('owner', 'Chu Doanh Nghiep');
      const admin = await person('admin', 'Quan Tri Nhan Su');
      const branchMgr = await person('brmgr', 'Quan Ly Chi Nhanh');
      const deptMgr = await person('deptmgr', 'Truong Phong');
      const staffA = await person('staffa', 'Nhan Vien A');
      const staffB = await person('staffb', 'Nhan Vien B');
      const unlinkedMember = await person('unlinked', 'Thanh Vien Chua Lien Ket');
      const viewer = await person('viewer', 'Nguoi Xem');

      const { orgId } = await createOrg(rt, asUser(owner), `Cty S39A5 ${tag}`);
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES
           ($1, $2, 'admin'),
           ($1, $3, 'member'),
           ($1, $4, 'member'),
           ($1, $5, 'member'),
           ($1, $6, 'member'),
           ($1, $7, 'member'),
           ($1, $8, 'viewer')`,
        [orgId, admin, branchMgr, deptMgr, staffA, staffB, unlinkedMember, viewer],
      );

      const leDefault = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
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

      return {
        orgId,
        leDefault,
        owner,
        admin,
        branchMgr,
        deptMgr,
        staffA,
        staffB,
        unlinkedMember,
        viewer,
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

      adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
      appPool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
      workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, dbIds);

      rt = new Runtime(createDb(appPool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        subjectVault,
        readAuditKey: randomBytes(32),
        stepUp: 'required' as const,
      }).register({
        commands: [...kernelCommands, ...hrCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      });

      workerRt = new Runtime(createDb(workerPool), {
        manifests: TEST_MANIFESTS,
        subjectVault,
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...kernelCommands, ...hrCommands, orgPurgeCommand({ store })],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
      });
    }, 420_000);

    afterAll(async () => {
      await Promise.all([appPool?.end(), workerPool?.end(), adminPool?.end()]);
      if (!ADMIN) return;
      const rootClient = new pg.Client({ connectionString: ADMIN });
      await rootClient.connect();
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootClient.end();
    });

    it('1. enforces cross-org, legal-entity le_scope, sealed mcp/member_vy RLS, DELETE false, pg_proc hardening, and org_purge cleanup', async () => {
      const orgA = await setupOrg('rls-a');
      const orgB = await setupOrg('rls-b');

      const { id: leAOther } = await orgA.exec<LegalEntity>(
        orgA.owner,
        'kernel.legal_entity.create',
        { name: 'Cong Ty Thanh Vien Khac', kind: 'branch', taxCode: null, parentId: orgA.leDefault },
        asMfa(orgA.owner),
      );

      // Seed locations, departments, employee, policy, draft run, and allocation in Org A (default LE) and Org B
      const locQ1 = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
        legalEntityId: orgA.leDefault,
        code: 'CN-Q1',
        name: 'Chi nhanh Quan 1',
      });
      const locQ7 = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
        legalEntityId: orgA.leDefault,
        code: 'CN-Q7',
        name: 'Chi nhanh Quan 7',
      });
      const deptSales = await orgA.exec<HrDepartmentWritten>(orgA.owner, 'hr.department.add', {
        legalEntityId: orgA.leDefault,
        name: 'Kinh doanh',
        payFunction: 'sales',
      });
      const deptOps = await orgA.exec<HrDepartmentWritten>(orgA.owner, 'hr.department.add', {
        legalEntityId: orgA.leDefault,
        name: 'Van hanh',
        payFunction: 'production',
      });
      const empARes = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
        legalEntityId: orgA.leDefault,
        displayName: CANARY_EMP_Q1,
        homeLocationId: locQ1.id,
        departmentId: deptSales.departmentId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '16000000',
        },
      });
      const empA = empARes.employeeId as string;
      await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.link_member', {
        employeeId: empA,
        userId: orgA.staffA,
      });

      const polOrgA = await orgA.exec<HrAttendanceBonusPolicyActionResult>(
        orgA.owner,
        'hr.payroll.attendance_bonus_policy.create',
        {
          legalEntityId: orgA.leDefault,
          name: 'Chuyen can mac dinh Org A',
          bonusAmount: '500000',
        },
      );
      const polQ1Sales = await orgA.exec<HrAttendanceBonusPolicyActionResult>(
        orgA.owner,
        'hr.payroll.attendance_bonus_policy.create',
        {
          legalEntityId: orgA.leDefault,
          name: 'Chuyen can Q1 Sales',
          bonusAmount: '800000',
          workLocationId: locQ1.id,
          departmentId: deptSales.departmentId,
        },
      );
      const polQ7 = await orgA.exec<HrAttendanceBonusPolicyActionResult>(
        orgA.owner,
        'hr.payroll.attendance_bonus_policy.create',
        {
          legalEntityId: orgA.leDefault,
          name: 'Chuyen can Q7',
          bonusAmount: '700000',
          workLocationId: locQ7.id,
        },
      );
      const polOps = await orgA.exec<HrAttendanceBonusPolicyActionResult>(
        orgA.owner,
        'hr.payroll.attendance_bonus_policy.create',
        {
          legalEntityId: orgA.leDefault,
          name: 'Chuyen can Van hanh',
          bonusAmount: '650000',
          departmentId: deptOps.departmentId,
        },
      );

      // Org B control policy to prove org_purge(Org A) never touches Org B
      const polOrgB = await orgB.exec<HrAttendanceBonusPolicyActionResult>(
        orgB.owner,
        'hr.payroll.attendance_bonus_policy.create',
        {
          legalEntityId: orgB.leDefault,
          name: 'Chuyen can Org B',
          bonusAmount: '450000',
        },
      );

      const runA = await orgA.exec<HrRunWritten>(orgA.owner, 'hr.payroll.run.open', {
        legalEntityId: orgA.leDefault,
        month: '2026-08',
        workingDays: '22',
      });
      await orgA.exec<HrRunSyncAttendancePayResult>(orgA.owner, 'hr.payroll.run.sync_attendance_pay', {
        runId: runA.runId,
      });

      const allocRowsA = (
        await adminPool.query<{ id: string }>(
          `SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1 AND run_id = $2`,
          [orgA.orgId, runA.runId],
        )
      ).rows;
      expect(allocRowsA.length).toBeGreaterThanOrEqual(1);
      const allocIdA = allocRowsA[0]!.id;

      // 1a. Catalog checks: RLS enabled, no login role owns tables, required RESTRICTIVE policies & DELETE false
      const targetTables = ['attendance_bonus_policy', 'payroll_branch_allocation'];
      const rlsCatalog = await adminPool.query<{
        relname: string;
        relrowsecurity: boolean;
        owner_name: string;
      }>(
        `SELECT c.relname, c.relrowsecurity, pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'ludy_hr' AND c.relname = ANY($1::text[])`,
        [targetTables],
      );
      expect(rlsCatalog.rows).toHaveLength(2);
      const loginRoles = new Set(
        (['tenant', 'app', 'worker', 'prober', 'reporter', 'auth_reader'] as const).map((r) => dbIds.role(r)),
      );
      for (const row of rlsCatalog.rows) {
        expect(row.relrowsecurity, `${row.relname} RLS enabled`).toBe(true);
        expect(loginRoles.has(row.owner_name), `${row.relname} must not be owned by a login role`).toBe(false);
      }

      const policies = await adminPool.query<{
        tablename: string;
        policyname: string;
        cmd: string;
        permissive: string;
        qual: string | null;
      }>(
        `SELECT tablename, policyname, cmd, permissive, qual
           FROM pg_catalog.pg_policies
          WHERE schemaname = 'ludy_hr'
            AND tablename = ANY($1::text[])`,
        [targetTables],
      );
      for (const tbl of targetTables) {
        const tblPols = policies.rows.filter((p) => p.tablename === tbl);
        expect(
          tblPols.some((p) => p.policyname === 'le_scope' && p.permissive === 'RESTRICTIVE'),
          `${tbl} le_scope restrictive policy`,
        ).toBe(true);
        expect(
          tblPols.some((p) => p.policyname === 'mcp_sealed_closed' && p.permissive === 'RESTRICTIVE'),
          `${tbl} mcp_sealed_closed restrictive policy`,
        ).toBe(true);
        expect(
          tblPols.some((p) => p.policyname === 'member_vy_sealed_closed' && p.permissive === 'RESTRICTIVE'),
          `${tbl} member_vy_sealed_closed restrictive policy`,
        ).toBe(true);
        const delPol = tblPols.find((p) => p.cmd === 'DELETE');
        expect(delPol?.permissive, `${tbl} DELETE policy restrictive`).toBe('RESTRICTIVE');
        expect(delPol?.qual, `${tbl} DELETE policy must be false`).toBe('false');
      }

      // 1b. pg_proc hardening on all 5 Stage 39A trigger guard functions (pinned search_path, EXECUTE revoked)
      const guardProcs = [
        'recurring_allowance_write_guard',
        'attendance_bonus_policy_write_guard',
        'attendance_bonus_policy_delete_guard',
        'payroll_branch_allocation_write_guard',
        'payroll_branch_allocation_delete_guard',
      ];
      const procRows = await adminPool.query<{
        proname: string;
        proconfig: string[] | null;
        public_exec: boolean;
        tenant_exec: boolean;
        app_exec: boolean;
        worker_exec: boolean;
      }>(
        `SELECT p.proname,
                p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
                pg_catalog.has_function_privilege($2::text, p.oid, 'EXECUTE') AS tenant_exec,
                pg_catalog.has_function_privilege($3::text, p.oid, 'EXECUTE') AS app_exec,
                pg_catalog.has_function_privilege($4::text, p.oid, 'EXECUTE') AS worker_exec
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'ludy_hr' AND p.proname = ANY($1::text[])`,
        [guardProcs, dbIds.role('tenant'), dbIds.role('app'), dbIds.role('worker')],
      );
      expect(new Set(procRows.rows.map((r) => r.proname))).toEqual(new Set(guardProcs));
      for (const row of procRows.rows) {
        expect(row.proconfig ?? [], `${row.proname} search_path`).toContain('search_path=pg_catalog, pg_temp');
        expect(row.public_exec, `${row.proname} PUBLIC execute revoked`).toBe(false);
        expect(row.tenant_exec, `${row.proname} tenant execute revoked`).toBe(false);
        expect(row.app_exec, `${row.proname} app execute revoked`).toBe(false);
        expect(row.worker_exec, `${row.proname} worker execute revoked`).toBe(false);
      }

      // 1c. Cross-org RLS isolation: Org B owner reads 0 Org A rows and cannot insert into Org A
      await withTenantCtx(
        { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          const p = await client.query(`SELECT id FROM ludy_hr.attendance_bonus_policy WHERE org_id = $1`, [orgA.orgId]);
          const a = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1`, [
            orgA.orgId,
          ]);
          expect(p.rowCount).toBe(0);
          expect(a.rowCount).toBe(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.attendance_bonus_policy (org_id, legal_entity_id, name, bonus_amount)
             VALUES ($1, $2, 'Cross org forge', 100000)`,
            [orgA.orgId, orgA.leDefault],
            { code: '42501' },
            'cross-org insert attendance_bonus_policy',
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_branch_allocation (
               org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method
             ) VALUES ($1, $2, $3, '2026-08', $4, 1, 'home_location')`,
            [orgA.orgId, orgA.leDefault, runA.runId, locQ7.id],
            { code: '42501' },
            'cross-org insert payroll_branch_allocation',
          );
        },
      );

      // 1d. Legal-entity le_scope RLS isolation: Org A owner scoped to leAOther sees 0 leDefault rows & cannot write
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
        async (client) => {
          const p = await client.query(`SELECT id FROM ludy_hr.attendance_bonus_policy`);
          const a = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation`);
          expect(p.rowCount).toBe(0);
          expect(a.rowCount).toBe(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.attendance_bonus_policy (org_id, legal_entity_id, name, bonus_amount)
             VALUES ($1, $2, 'Out of entity scope', 100000)`,
            [orgA.orgId, orgA.leDefault],
            { code: '42501' },
            'le_scope insert attendance_bonus_policy',
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_branch_allocation (
               org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method
             ) VALUES ($1, $2, $3, '2026-08', $4, 1, 'home_location')`,
            [orgA.orgId, orgA.leDefault, runA.runId, locQ7.id],
            { code: '42501' },
            'le_scope insert payroll_branch_allocation',
          );
        },
      );

      // 1e. Sealed actor isolation: both canonical MCP contexts AND actor='user'+role='owner' with
      //     kind in {mcp_company, mcp_tool, mcp_engage_write, member_vy} prove mcp_sealed_closed and
      //     member_vy_sealed_closed policies block reads and writes independently of actor_type='user'.
      const sealedContexts: ReadonlyArray<{ label: string; ctx: Record<string, unknown> }> = [
        ...(['mcp_company', 'mcp_tool', 'mcp_engage_write'] as const).flatMap((kind) => [
          {
            label: `canonical-mcp:${kind}`,
            ctx: {
              v: 1,
              org: orgA.orgId,
              actor: 'mcp',
              user: null,
              grantor: orgA.owner,
              role: 'admin',
              max_risk: 'R0',
              tainted: true,
              kind,
              le_scope: ['*'],
              flags: [],
            },
          },
          {
            label: `user-owner-with-kind:${kind}`,
            ctx: {
              v: 1,
              org: orgA.orgId,
              actor: 'user',
              user: orgA.owner,
              role: 'owner',
              kind,
              le_scope: ['*'],
              flags: [],
            },
          },
        ]),
        {
          label: 'user-owner-with-kind:member_vy',
          ctx: {
            v: 1,
            org: orgA.orgId,
            actor: 'user',
            user: orgA.owner,
            role: 'owner',
            kind: 'member_vy',
            le_scope: ['*'],
            flags: [],
          },
        },
      ];
      for (const { label, ctx } of sealedContexts) {
        await withTenantCtx(ctx, async (client) => {
          const p = await client.query(`SELECT id FROM ludy_hr.attendance_bonus_policy`);
          const a = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation`);
          expect(p.rowCount, `${label} sees 0 attendance_bonus_policy`).toBe(0);
          expect(a.rowCount, `${label} sees 0 payroll_branch_allocation`).toBe(0);

          const updP = await client.query(
            `UPDATE ludy_hr.attendance_bonus_policy SET name = 'hijacked' WHERE id = $1`,
            [polOrgA.policyId],
          );
          const updA = await client.query(
            `UPDATE ludy_hr.payroll_branch_allocation SET gross_vnd = 1 WHERE id = $1`,
            [allocIdA],
          );
          expect(updP.rowCount, `${label} updates 0 attendance_bonus_policy`).toBe(0);
          expect(updA.rowCount, `${label} updates 0 payroll_branch_allocation`).toBe(0);
        });
      }

      // 1f. Scoped member SELECT on attendance_bonus_policy + DELETE false even for owner
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: orgA.staffA, role: 'member', le_scope: ['*'], flags: [] },
        async (client) => {
          const visible = (
            await client.query<{ id: string }>(`SELECT id FROM ludy_hr.attendance_bonus_policy ORDER BY id`)
          ).rows.map((r) => r.id);
          expect(visible.sort()).toEqual([polOrgA.policyId, polQ1Sales.policyId].sort());
          expect(visible).not.toContain(polQ7.policyId);
          expect(visible).not.toContain(polOps.policyId);
        },
      );
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `DELETE FROM ludy_hr.attendance_bonus_policy WHERE id = $1`,
            [polOrgA.policyId],
            { code: '42501' },
            'owner delete attendance_bonus_policy',
          );
          await expectSqlRejects(
            client,
            `DELETE FROM ludy_hr.payroll_branch_allocation WHERE id = $1`,
            [allocIdA],
            { code: '42501' },
            'owner delete payroll_branch_allocation',
          );
        },
      );

      // 1g. Full ludy_kernel.org_purge(integer) cleanup of Org A while preserving Org B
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

      const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39A-5 invariant purge check' });
      expect(purged.kind).toBe('purged');

      for (const tbl of ['ludy_hr.attendance_bonus_policy', 'ludy_hr.payroll_branch_allocation']) {
        const leftA = (
          await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
        ).rows[0]?.c;
        expect(leftA, `${tbl} Org A rows after org_purge`).toBe('0');
      }
      const leftB = (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.attendance_bonus_policy WHERE org_id = $1 AND id = $2`,
          [orgB.orgId, polOrgB.policyId],
        )
      ).rows[0]?.c;
      expect(leftB, 'Org B policy survives Org A purge').toBe('1');
    }, 180_000);

    it('2. enforces strict branch-manager salary isolation across direct RLS, all Stage 39A RPCs, and hr.action_feed', async () => {
      const o = await setupOrg('brmgr');

      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: CANARY_BRANCH_Q1,
      });
      const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q7',
        name: 'Chi nhanh Quan 7',
      });
      // Assign active branch manager on Q1 and L1 department manager on Sales
      await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
        locationId: locQ1.id,
        managerUserId: o.branchMgr,
      });
      const deptSales = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
        name: 'Kinh doanh',
        payFunction: 'sales',
      });
      await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.set_manager', {
        departmentId: deptSales.departmentId,
        managerUserId: o.deptMgr,
      });

      const empARes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q1,
        homeLocationId: locQ1.id,
        departmentId: deptSales.departmentId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18500000',
        },
      });
      const empA = empARes.employeeId as string;
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empA,
        userId: o.staffA,
      });

      const empBRes = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q7,
        homeLocationId: locQ7.id,
        departmentId: deptSales.departmentId,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '14500000',
        },
      });
      const empB = empBRes.employeeId as string;

      // Active Chuyen can policy (maxLateCount=0 so 1 late check-in triggers near-miss)
      await o.exec<HrAttendanceBonusPolicyActionResult>(o.owner, 'hr.payroll.attendance_bonus_policy.create', {
        name: 'Chuyen can chuan',
        bonusAmount: '500000',
        maxLateCount: 0,
        maxEarlyLeaveCount: 0,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '10',
        allowMissingCheckout: false,
      });

      const shiftTpl = await o.exec<HrShiftTemplateView>(o.owner, 'hr.shift.template.create', {
        code: 'HC',
        name: 'Ca hanh chinh',
        startMinute: 480,
        endMinute: 1020,
        breakMinutes: 60,
        graceLateMinutes: 5,
        graceEarlyMinutes: 5,
      });
      for (const day of AUG_WORK_DAYS.slice(0, 12)) {
        const dd = String(day).padStart(2, '0');
        await adminPool.query(
          `INSERT INTO ludy_hr.shift_assignment (
             org_id, legal_entity_id, employee_id, shift_template_id, work_date, work_location_id, publish_status
           ) VALUES ($1, $2, $3, $4, $5::date, $6, 'published')`,
          [o.orgId, o.leDefault, empA, shiftTpl.id, `2026-08-${dd}`, locQ1.id],
        );
      }

      // Baseline July run -> approved & frozen so August triggers a >20% MoM branch cost spike
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empA,
        month: '2026-07',
        days: JUL_WORK_DAYS.map((day) => ({ day, workLocationId: locQ1.id })),
      });
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empB,
        month: '2026-07',
        days: JUL_WORK_DAYS.map((day) => ({ day, workLocationId: locQ7.id })),
      });
      const julRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-07',
        workingDays: '22',
      });
      const julSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: julRun.runId });
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: julRun.runId, fingerprint: julSheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );

      // August attendance: empA has 1 late check-in -> near-miss; empB gets 10M bonus -> Q7 MoM spike >20%
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empA,
        month: '2026-08',
        days: AUG_WORK_DAYS.slice(0, 12).map((day, idx) => ({
          day,
          workLocationId: locQ1.id,
          lateMinutes: idx === 0 ? 20 : 0,
        })),
      });
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empB,
        month: '2026-08',
        days: AUG_WORK_DAYS.slice(0, 12).map((day) => ({ day, workLocationId: locQ7.id })),
      });
      for (const empId of [empA, empB]) {
        await o.exec(o.owner, 'hr.payroll.leave.set', {
          employeeId: empId,
          month: '2026-08',
          kind: 'annual_leave',
          days: '10',
          approved: true,
        });
      }

      const augRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-08',
        workingDays: '22',
      });
      const augSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: augRun.runId });
      const lineB = augSheet.lines.find((l) => l.employeeId === empB)!;
      await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
        lineId: lineB.id,
        inputs: {
          ...zHrPayrollInputs.parse(lineB.inputs),
          bonus: '10000000',
        },
      });
      await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
        runId: augRun.runId,
      });

      // Confirm owner & admin see populated payroll_branch_allocation rows via direct RLS
      for (const [uid, role] of [
        [o.owner, 'owner'],
        [o.admin, 'admin'],
      ] as const) {
        await withTenantCtx(
          { v: 1, org: o.orgId, actor: 'user', user: uid, role, le_scope: ['*'], flags: [] },
          async (client) => {
            const rows = await client.query<{ id: string }>(
              `SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1 AND run_id = $2`,
              [o.orgId, augRun.runId],
            );
            expect(rows.rowCount, `${role} sees branch allocation rows`).toBeGreaterThanOrEqual(2);
          },
        );
      }

      // Direct RLS: active branch manager, L1 dept manager, linked staff, unlinked member, viewer ALL see 0 rows & fail INSERT
      for (const [label, uid, role] of [
        ['branchMgr', o.branchMgr, 'member'],
        ['deptMgr', o.deptMgr, 'member'],
        ['staffA', o.staffA, 'member'],
        ['unlinkedMember', o.unlinkedMember, 'member'],
        ['viewer', o.viewer, 'viewer'],
      ] as const) {
        await withTenantCtx(
          { v: 1, org: o.orgId, actor: 'user', user: uid, role, le_scope: ['*'], flags: [] },
          async (client) => {
            const res = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1`, [
              o.orgId,
            ]);
            expect(res.rowCount, `${label} must see 0 payroll_branch_allocation rows`).toBe(0);
            await expectSqlRejects(
              client,
              `INSERT INTO ludy_hr.payroll_branch_allocation (
                 org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method
               ) VALUES ($1, $2, $3, '2026-08', NULL, 1, 'home_location')`,
              [o.orgId, o.leDefault, augRun.runId],
              { code: '42501' },
              `${label} direct insert payroll_branch_allocation`,
            );
          },
        );
      }

      // RPC layer: active branch manager (and deptMgr, staffA, viewer) receives 403 on ALL 4 payroll cost/sync endpoints
      for (const deniedUser of [o.branchMgr, o.deptMgr, o.staffA, o.viewer]) {
        await expect(
          o.query(deniedUser, 'hr.payroll.branch_cost.get', { month: '2026-08' }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
          o.exec(deniedUser, 'hr.payroll.branch_cost.export_xlsx', { month: '2026-08', lang: 'vi' }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
          o.query(deniedUser, 'hr.payroll.attendance_pay.preview', { runId: augRun.runId }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
          o.exec(deniedUser, 'hr.payroll.run.sync_attendance_pay', { runId: augRun.runId }),
        ).rejects.toMatchObject({ status: 403 });
        await expect(
          o.query(deniedUser, 'hr.payroll.attendance_bonus_policy.list', {}),
        ).rejects.toMatchObject({ status: 403 });
      }

      // Action feed (hr.action_feed / hr.today.actionFeed):
      // Owner and admin receive both watches (llmCost: 0) with zero raw VND or canary names;
      // Branch manager, dept manager, staff, and viewer receive ZERO branch-cost-spike or chuyen-can-near-miss items.
      const ownerBranchCost = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
        month: '2026-08',
      });
      const ownerFeed = await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', {
        now: '2026-08-25T10:00:00+07:00',
      });
      expect(ownerFeed.llmCost).toBe(0);
      expect(ownerFeed.items.some((i) => i.id === 'chuyen-can-near-miss')).toBe(true);
      expect(ownerFeed.items.some((i) => i.id === 'branch-cost-spike')).toBe(true);
      const ownerFeedSerialized = JSON.stringify(ownerFeed);
      expect(ownerFeedSerialized).not.toContain(CANARY_EMP_Q1);
      expect(ownerFeedSerialized).not.toContain(CANARY_EMP_Q7);
      expect(ownerFeedSerialized).not.toContain(CANARY_BRANCH_Q1);
      expect(ownerFeedSerialized).not.toContain(ownerBranchCost.totals.employerCostVnd);

      for (const nonPayrollUser of [o.branchMgr, o.deptMgr, o.staffA, o.viewer]) {
        const feed = await o.query<HrActionFeedResult>(nonPayrollUser, 'hr.action_feed', {
          now: '2026-08-25T10:00:00+07:00',
        });
        expect(feed.llmCost).toBe(0);
        expect(
          feed.items.some((i) => i.id === 'branch-cost-spike' || i.id === 'chuyen-can-near-miss'),
        ).toBe(false);
      }

      // Linked employee self-service reads only own progress; unlinked member fails with 403 HR_SELF_NOT_LINKED
      const selfA = await o.query<HrSelfAttendancePayResult>(o.staffA, 'hr.self.attendance_pay.get', {
        month: '2026-08',
      });
      expect(selfA.employeeId).toBe(empA);
      expect(selfA.attendanceBonus?.nearMiss).toBe(true);
      expect(JSON.stringify(selfA)).not.toContain(CANARY_EMP_Q7);
      expect(JSON.stringify(selfA)).not.toContain(ownerBranchCost.totals.employerCostVnd);

      await expect(
        o.query(o.unlinkedMember, 'hr.self.attendance_pay.get', { month: '2026-08' }),
      ).rejects.toMatchObject({ code: 'HR_SELF_NOT_LINKED', status: 403 });
    }, 180_000);

    it('3. enforces decimal.js exact money invariants: Chuyen can boundaries, no double-proration, 1,200,000 VND meal PIT split, and 3-branch largest-remainder VND tie-out', async () => {
      // 3a. Pure decimal.js boundary tests for evaluateAttendanceBonusPolicy
      const strictPolicy = {
        bonusAmount: '500000',
        maxLateCount: 0,
        maxEarlyLeaveCount: 0,
        maxUnpaidLeaveDays: '0',
        minWorkedDays: '22',
        allowMissingCheckout: false,
      };
      const exactPass = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(exactPass.qualified).toBe(true);
      expect(exactPass.nearMiss).toBe(false);
      expect(exactPass.awardedAmount).toBe('500000');
      expect(exactPass.forfeitedAmount).toBe('0');

      const lateNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 1,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(lateNearMiss.qualified).toBe(false);
      expect(lateNearMiss.nearMiss).toBe(true);
      expect(lateNearMiss.nearMissReason).toBe('late_count_exceeded');
      expect(lateNearMiss.awardedAmount).toBe('0');

      const earlyNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 1,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(earlyNearMiss.qualified).toBe(false);
      expect(earlyNearMiss.nearMiss).toBe(true);
      expect(earlyNearMiss.nearMissReason).toBe('early_leave_count_exceeded');

      const unpaidNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0.5',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(unpaidNearMiss.qualified).toBe(false);
      expect(unpaidNearMiss.nearMiss).toBe(true);
      expect(unpaidNearMiss.nearMissReason).toBe('unpaid_leave_exceeded');

      const unpaidFarMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '1.5',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(unpaidFarMiss.qualified).toBe(false);
      expect(unpaidFarMiss.nearMiss).toBe(false);

      const minDaysNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '21',
        missingCheckoutCount: 0,
      });
      expect(minDaysNearMiss.qualified).toBe(false);
      expect(minDaysNearMiss.nearMiss).toBe(true);
      expect(minDaysNearMiss.nearMissReason).toBe('min_worked_days_not_met');

      const missingCheckoutNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 0,
        earlyLeaveCount: 0,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 1,
      });
      expect(missingCheckoutNearMiss.qualified).toBe(false);
      expect(missingCheckoutNearMiss.nearMiss).toBe(true);
      expect(missingCheckoutNearMiss.nearMissReason).toBe('missing_checkout');

      const multiFailNotNearMiss = evaluateAttendanceBonusPolicy(strictPolicy, {
        lateCount: 1,
        earlyLeaveCount: 1,
        unpaidLeaveDays: '0',
        workedDays: '22',
        missingCheckoutCount: 0,
      });
      expect(multiFailNotNearMiss.qualified).toBe(false);
      expect(multiFailNotNearMiss.nearMiss).toBe(false);
      expect(multiFailNotNearMiss.failedReasons).toEqual(['late_count_exceeded', 'early_leave_count_exceeded']);

      // 3b. Pure decimal.js 1,200,000 VND/month lunch PIT-exempt cap split & prorateCapDays
      const lunchOverCap = calculatePerWorkedDayAllowance({
        code: 'lunch',
        dailyRate: '70000',
        workedDays: '26',
        prorateCapDays: '22',
        month: '2026-08',
      });
      expect(lunchOverCap.capped).toBe(true);
      expect(lunchOverCap.effectiveDays).toBe('22');
      expect(lunchOverCap.amount).toBe('1540000');
      expect(lunchOverCap.capLimit).toBe('1200000');
      expect(lunchOverCap.taxExemptAmount).toBe('1200000');
      expect(lunchOverCap.taxableAmount).toBe('340000');
      expect(lunchOverCap.capExceeded).toBe(true);

      const lunchExactCap = calculatePerWorkedDayAllowance({
        code: 'lunch',
        dailyRate: '60000',
        workedDays: '20',
        prorateCapDays: '22',
        month: '2026-08',
      });
      expect(lunchExactCap.capped).toBe(false);
      expect(lunchExactCap.amount).toBe('1200000');
      expect(lunchExactCap.taxExemptAmount).toBe('1200000');
      expect(lunchExactCap.taxableAmount).toBe('0');
      expect(lunchExactCap.capExceeded).toBe(false);

      // 3c. Live DB payroll run verification:
      //     - Monthly contract: flat_monthly phone allowance IS prorated; per_worked_day lunch is NOT double-prorated!
      //     - 3-branch floater with non-divisible-by-3 wage (17,333,333 VND) worked 5 days each at Q1/Q7/TD
      //       so largest-remainder VND reconciliation is strictly exercised with 0 drift and exact floater symmetry.
      const o = await setupOrg('money');
      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: 'Chi nhanh Quan 1',
      });
      const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q7',
        name: 'Chi nhanh Quan 7',
      });
      const locTD = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-TD',
        name: 'Chi nhanh Thu Duc',
      });

      const empFloater = (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: CANARY_EMP_Q1,
          homeLocationId: locQ1.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '17333333',
          },
        })
      ).employeeId as string;
      const empQ7 = (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: CANARY_EMP_Q7,
          homeLocationId: locQ7.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '13111111',
          },
        })
      ).employeeId as string;
      const empTD = (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: CANARY_EMP_TD,
          homeLocationId: locTD.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '11777777',
          },
        })
      ).employeeId as string;

      // Flat monthly phone allowance (500,000) + per_worked_day lunch (70,000/day, cap 22)
      await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
        employeeId: empFloater,
        code: 'phone',
        label: 'Phu cap dien thoai co dinh',
        amount: '500000',
        calcBasis: 'flat_monthly',
        namedInContract: true,
        effectiveFrom: '2026-01-01',
      });
      await o.exec<HrRecurringAllowanceActionResult>(o.owner, 'hr.payroll.allowance.create', {
        employeeId: empFloater,
        code: 'lunch',
        label: 'Phu cap an trua theo ngay',
        amount: '70000',
        calcBasis: 'per_worked_day',
        prorateCapDays: '22',
        namedInContract: true,
        effectiveFrom: '2026-01-01',
      });

      // empFloater works 15 days across 3 branches equally (5d Q1, 5d Q7, 5d TD) -> 1/3 split!
      // Remaining 5 days of 20-day workweek + 6 unpaid days on a 26-working-day run tests no double-proration.
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empFloater,
        month: '2026-08',
        days: AUG_WORK_DAYS.slice(0, 15).map((day, idx) => ({
          day,
          workLocationId: idx < 5 ? locQ1.id : idx < 10 ? locQ7.id : locTD.id,
        })),
      });
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empQ7,
        month: '2026-08',
        days: AUG_WORK_DAYS.slice(0, 12).map((day) => ({ day, workLocationId: locQ7.id })),
      });
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empTD,
        month: '2026-08',
        days: AUG_WORK_DAYS.slice(0, 12).map((day) => ({ day, workLocationId: locTD.id })),
      });

      // Set 6 days unpaid leave on empFloater so monthly pay & flat_monthly phone prorate by 20/26,
      // while per_worked_day lunch synced from 15 actual worked days stays exact 15 * 70,000 = 1,050,000!
      const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-08',
        workingDays: '26',
      });
      const sheetPre = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      const lineFloaterPre = sheetPre.lines.find((l) => l.employeeId === empFloater)!;
      await o.exec(o.owner, 'hr.payroll.line.inputs.set', {
        lineId: lineFloaterPre.id,
        inputs: {
          ...zHrPayrollInputs.parse(lineFloaterPre.inputs),
          unpaidLeaveDays: '6',
        },
      });
      await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
        runId: run.runId,
      });

      const sheetSynced = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      const lineFloater = sheetSynced.lines.find((l) => l.employeeId === empFloater)!;
      const floaterInputs = zHrPayrollInputs.parse(lineFloater.inputs);
      expect(floaterInputs.allowances.find((a) => a.code === 'lunch')).toMatchObject({
        amount: '1050000',
        exemptAmount: '1050000',
        prorateWithBase: false,
      });
      const floaterBreakdown = lineFloater.breakdown as unknown as PayrollBreakdown;
      // Flat phone IS prorated by (26 - 6) / 26 = 384,615; per_worked_day lunch is NOT double-prorated (exact 1,050,000)
      expect(floaterBreakdown.pay.allowances.find((a) => a.label === 'Phu cap dien thoai co dinh')?.paid).toBe(
        '384615',
      );
      expect(floaterBreakdown.pay.allowances.find((a) => a.label === 'Phu cap an trua theo ngay')?.paid).toBe(
        '1050000',
      );

      // Verify exact VND largest-remainder tie-out across all 3 branches
      const branchCost = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
        runId: run.runId,
      });
      expect(branchCost.hasBranches).toBe(true);
      expect(branchCost.branches).toHaveLength(3);
      expect(branchCost.totals.reconciliationDriftVnd).toBe('0');

      const sumEmployerCost = toMoney(
        branchCost.branches.reduce((acc, b) => acc.plus(money(b.employerCostVnd)), money('0')),
      );
      const sumGross = toMoney(
        branchCost.branches.reduce((acc, b) => acc.plus(money(b.grossVnd)), money('0')),
      );
      const sumNet = toMoney(
        branchCost.branches.reduce((acc, b) => acc.plus(money(b.netVnd)), money('0')),
      );
      const sumFloaterLent = toMoney(
        branchCost.branches.reduce((acc, b) => acc.plus(money(b.floaterCostLentVnd)), money('0')),
      );
      const sumFloaterBorrowed = toMoney(
        branchCost.branches.reduce((acc, b) => acc.plus(money(b.floaterCostBorrowedVnd)), money('0')),
      );

      expect(sumEmployerCost).toBe(branchCost.totals.runEmployerCostVnd);
      expect(sumEmployerCost).toBe(branchCost.totals.employerCostVnd);
      expect(sumGross).toBe(branchCost.totals.runGrossVnd);
      expect(sumGross).toBe(branchCost.totals.grossVnd);
      expect(sumNet).toBe(branchCost.totals.runNetVnd);
      expect(sumNet).toBe(branchCost.totals.netVnd);
      expect(sumFloaterLent).toBe(sumFloaterBorrowed);
      expect(money(sumFloaterLent).gt(0)).toBe(true);
      expect(branchCost.totals.floaterHoursLent).toBe('80.00');
      expect(branchCost.totals.floaterHoursBorrowed).toBe('80.00');
      expect(branchCost.totals.floaterCostLentVnd).toBe(branchCost.totals.floaterCostBorrowedVnd);
    }, 180_000);

    it('4. enforces frozen-run immutability across approved/paid/closed runs and blocks calc_basis/prorate_cap_days edits on erased employees', async () => {
      const o = await setupOrg('freeze');
      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: 'Chi nhanh Quan 1',
      });
      const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q7',
        name: 'Chi nhanh Quan 7',
      });

      const empActive = (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: CANARY_EMP_Q1,
          homeLocationId: locQ1.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '15000000',
          },
        })
      ).employeeId as string;

      const empErased = (
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: CANARY_EMP_ERASED,
          homeLocationId: locQ1.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '12000000',
          },
        })
      ).employeeId as string;

      const erasedAllowance = await o.exec<HrRecurringAllowanceActionResult>(
        o.owner,
        'hr.payroll.allowance.create',
        {
          employeeId: empErased,
          code: 'lunch',
          label: 'Phu cap an trua se bi xoa',
          amount: '55000',
          calcBasis: 'per_worked_day',
          prorateCapDays: '22',
          namedInContract: true,
          effectiveFrom: '2026-01-01',
        },
      );

      // 4a. Approve run -> frozen_at stamped atomically; sync_attendance_pay and DB writes fail closed
      await seedWorkedDays({
        orgId: o.orgId,
        legalEntityId: o.leDefault,
        employeeId: empActive,
        month: '2026-07',
        days: JUL_WORK_DAYS.map((day) => ({ day, workLocationId: locQ1.id })),
      });
      const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-07',
        workingDays: '22',
      });

      // Verify draft INSERT guards: frozen_at IS NOT NULL on INSERT and month mismatch both rejected
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_branch_allocation (
               org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method, frozen_at
             ) VALUES ($1, $2, $3, '2026-07', $4, 1, 'home_location', now())`,
            [o.orgId, o.leDefault, run.runId, locQ7.id],
            { code: '23514', message: /HR_BRANCH_ALLOCATION_FROZEN_ON_INSERT/ },
            'insert with frozen_at set',
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.payroll_branch_allocation (
               org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method
             ) VALUES ($1, $2, $3, '2026-08', $4, 1, 'home_location')`,
            [o.orgId, o.leDefault, run.runId, locQ7.id],
            { code: '23514', message: /HR_BRANCH_ALLOCATION_MONTH_MISMATCH/ },
            'insert with wrong month',
          );
        },
      );

      const sheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', { runId: run.runId });
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: run.runId, fingerprint: sheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );

      const frozenRow = (
        await adminPool.query<{ id: string; frozen_at: string | null }>(
          `SELECT id, frozen_at::text FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1 AND run_id = $2 LIMIT 1`,
          [o.orgId, run.runId],
        )
      ).rows[0]!;
      expect(frozenRow.frozen_at).not.toBeNull();

      // Check fail-closed on approved, paid, AND closed run statuses
      for (const status of ['approved', 'paid', 'closed'] as const) {
        if (status !== 'approved') {
          const client = await adminPool.connect();
          let broken = false;
          try {
            await client.query('BEGIN');
            await client.query('ALTER TABLE ludy_hr.payroll_run DISABLE TRIGGER frozen_row');
            await client.query(
              `UPDATE ludy_hr.payroll_run SET status = $3 WHERE org_id = $1 AND id = $2`,
              [o.orgId, run.runId, status],
            );
            await client.query('ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row');
            await client.query('COMMIT');
          } catch (err) {
            try {
              await client.query('ROLLBACK');
            } catch {
              broken = true;
            }
            throw err;
          } finally {
            client.release(broken);
          }
        }

        await expect(
          o.exec(o.owner, 'hr.payroll.run.sync_attendance_pay', { runId: run.runId }),
        ).rejects.toMatchObject({ code: 'HR_RUN_NOT_DRAFT', status: 409 });

        await withTenantCtx(
          { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
          async (client) => {
            await expectSqlRejects(
              client,
              `UPDATE ludy_hr.payroll_branch_allocation SET gross_vnd = 99999999 WHERE org_id = $1 AND id = $2`,
              [o.orgId, frozenRow.id],
              { code: '42501', message: /HR_BRANCH_ALLOCATION_FROZEN/ },
              `update frozen allocation under ${status} run`,
            );
            await expectSqlRejects(
              client,
              `INSERT INTO ludy_hr.payroll_branch_allocation (
                 org_id, legal_entity_id, run_id, month, work_location_id, employee_count, allocation_method
               ) VALUES ($1, $2, $3, '2026-07', $4, 1, 'home_location')`,
              [o.orgId, o.leDefault, run.runId, locQ7.id],
              { code: '42501', message: /HR_BRANCH_ALLOCATION_RUN_FROZEN/ },
              `insert allocation under ${status} run`,
            );
          },
        );
      }

      // 4b. PDPL erasure: end + past-retention erase empErased, then verify recurring_allowance_write_guard
      //     blocks edits to BOTH calc_basis and prorate_cap_days on the erased employee.
      await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empErased, endedOn: '2026-08-31' });
      const erasePrep = await adminPool.connect();
      let erasePrepBroken = false;
      try {
        await erasePrep.query('BEGIN');
        await erasePrep.query('SET LOCAL session_replication_role = replica');
        await erasePrep.query(
          `UPDATE ludy_hr.payroll_employee
              SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, empErased],
        );
        await erasePrep.query('COMMIT');
      } catch (err) {
        try {
          await erasePrep.query('ROLLBACK');
        } catch {
          erasePrepBroken = true;
        }
        throw err;
      } finally {
        erasePrep.release(erasePrepBroken);
      }
      await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empErased }, asMfa(o.owner));

      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.recurring_allowance SET prorate_cap_days = 20 WHERE org_id = $1 AND id = $2`,
            [o.orgId, erasedAllowance.allowanceId],
            { code: '23514', message: /HR_RECURRING_ALLOWANCE_ERASE_IMMUTABLE/ },
            'erased employee prorate_cap_days edit',
          );
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.recurring_allowance
                SET calc_basis = 'flat_monthly', prorate_cap_days = NULL
              WHERE org_id = $1 AND id = $2`,
            [o.orgId, erasedAllowance.allowanceId],
            { code: '23514', message: /HR_RECURRING_ALLOWANCE_ERASE_IMMUTABLE/ },
            'erased employee calc_basis edit',
          );
        },
      );
      await expect(
        o.exec(o.owner, 'hr.payroll.allowance.update', {
          allowanceId: erasedAllowance.allowanceId,
          prorateCapDays: '18',
        }),
      ).rejects.toMatchObject({ code: 'HR_EMPLOYEE_ERASED', status: 409 });
    }, 180_000);

    it('5. enforces formula-safe XLSX neutralization (=, +, -, @), Ly 3 deterministic checks (llmCost: 0), E1..En/B1..Bn PII guard, PayrollPromptLeakError, and zero autonomous payroll mutations', async () => {
      const o = await setupOrg('xlsx-ly');

      // 5a. Formula-safe XLSX export with all 4 spreadsheet injection prefixes (=, +, -, @)
      const hostileBranches = [
        { code: 'CN-EQ', name: "=CMD|' /C calc'!A0" },
        { code: 'CN-PLUS', name: '+SUM(1,2)' },
        { code: 'CN-MINUS', name: '-2+3' },
        { code: 'CN-AT', name: '@SUM(A1:A2)' },
      ] as const;

      const createdLocs: HrWorkLocationView[] = [];
      for (const spec of hostileBranches) {
        const loc = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
          code: spec.code,
          name: spec.name,
        });
        createdLocs.push(loc);
        await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
          displayName: `Nhan Vien ${spec.code}`,
          homeLocationId: loc.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '15000000',
          },
        });
      }

      const run = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-08',
        workingDays: '22',
      });

      for (const lang of ['vi', 'en'] as const) {
        const exported = await o.exec<HrBranchPayrollCostExportResult>(
          o.owner,
          'hr.payroll.branch_cost.export_xlsx',
          { runId: run.runId, lang },
        );
        expect(exported.branchCount).toBe(4);
        const bytes = new Uint8Array(Buffer.from(exported.base64, 'base64'));
        const inspected = await inspectBranchPayrollCostWorkbook(bytes);
        expect(inspected.sheetNames).toHaveLength(3);
        expect(inspected.formulaCells).toBe(0);
        for (const spec of hostileBranches) {
          expect(
            inspected.stringValues.includes(`'${spec.name}`),
            `${lang} XLSX neutralizes ${spec.code}`,
          ).toBe(true);
          expect(
            inspected.stringValues.includes(spec.name),
            `${lang} XLSX never emits raw ${spec.code}`,
          ).toBe(false);
        }
      }

      // Zero raw VND totals in audit_event for export_xlsx
      const branchReport = await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
        runId: run.runId,
      });
      const exportAuditRows = (
        await adminPool.query<{ detail: unknown }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'hr.payroll.branch_cost.export_xlsx' AND outcome = 'ok'`,
          [o.orgId],
        )
      ).rows;
      expect(exportAuditRows).toHaveLength(2);
      const exportAuditStr = JSON.stringify(exportAuditRows);
      expect(exportAuditStr).not.toContain(branchReport.totals.employerCostVnd);
      expect(exportAuditStr).not.toContain(branchReport.totals.grossVnd);

      // 5b. Snapshot DB state before Ly checks, prompt-leak verification, and Vy action feed
      const snapshotDb = async () =>
        (
          await adminPool.query<{
            runs: string;
            lines: string;
            allocs: string;
            policies: string;
            run_hash: string;
          }>(
            `SELECT (SELECT count(*)::text FROM ludy_hr.payroll_run WHERE org_id = $1) AS runs,
                    (SELECT count(*)::text FROM ludy_hr.payroll_line WHERE org_id = $1) AS lines,
                    (SELECT count(*)::text FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1) AS allocs,
                    (SELECT count(*)::text FROM ludy_hr.attendance_bonus_policy WHERE org_id = $1) AS policies,
                    coalesce(
                      (SELECT md5(string_agg(id::text || ':' || status || ':' || updated_at::text, ',' ORDER BY id))
                         FROM ludy_hr.payroll_run WHERE org_id = $1),
                      ''
                    ) AS run_hash`,
            [o.orgId],
          )
        ).rows[0]!;
      const beforeDb = await snapshotDb();

      // 5c. Ly 3 deterministic checks (llmCost: 0) + metered AI feature key
      expect(AI_FEATURES['hr.attendance_pay_brief']).toBe('hr');
      const detChecks = evaluateAttendancePayDeterministicChecks({
        nearMissRows: [{ alias: 'E1', nearMiss: true }, { alias: 'E2', nearMiss: false }],
        mealCapRows: [{ alias: 'E2', taxableVnd: '200000' }, { alias: 'E3', taxableVnd: '0' }],
        branchRows: [
          { alias: 'B1', currentEmployerCostVnd: '60000000', previousEmployerCostVnd: '45000000' },
          { alias: 'B2', currentEmployerCostVnd: '20500000', previousEmployerCostVnd: '20000000' },
        ],
      });
      expect(detChecks.map((c) => c.code)).toEqual([
        'chuyen_can_near_miss',
        'meal_pit_cap_exceeded',
        'branch_labor_cost_spike',
      ]);
      for (const check of detChecks) {
        expect(check.llmCost).toBe(0);
        expect(check.count).toBe(1);
        expect(check.summaryVi).not.toMatch(/[\u2014\u2013]/);
        expect(check.summaryEn).not.toMatch(/[\u2014\u2013]/);
      }

      // 5d. Pseudonymization (E1..En / B1..Bn) & AI-off deterministic fallback
      const briefInput: HrAttendancePayBriefInput = {
        language: 'vi',
        source: {
          month: '2026-08',
          summary: {
            employeeCount: 4,
            eligibleCount: 2,
            nearMissCount: 1,
            ineligibleCount: 1,
            mealCapExceededCount: 1,
            branchCount: 4,
            branchSpikeCount: 1,
          },
          nearMissEmployees: [
            {
              alias: 'E1',
              lateCount: 1,
              earlyLeaveCount: 0,
              unpaidLeaveDays: '0',
              missingCheckoutCount: 0,
              potentialBonusVnd: '500000',
              reason: 'late',
            },
          ],
          mealCapExceededEmployees: [
            {
              alias: 'E2',
              totalVnd: '1400000',
              exemptVnd: '1200000',
              taxableVnd: '200000',
            },
          ],
          branchSpikes: [
            {
              alias: 'B1',
              currentEmployerCostVnd: '60000000',
              previousEmployerCostVnd: '45000000',
              deltaPercent: '33.3',
              floaterCostBorrowedVnd: '5000000',
              floaterCostLentVnd: '0',
            },
          ],
        },
      };

      const { prompt, allowedEAliases, allowedBAliases } = buildAttendancePayBriefPrompt(
        briefInput,
        [CANARY_EMP_Q1, CANARY_BRANCH_Q1],
      );
      expect(prompt).toContain('E1');
      expect(prompt).toContain('B1');
      expect(prompt).not.toContain(CANARY_EMP_Q1);
      expect(prompt).not.toContain(CANARY_BRANCH_Q1);
      expect(allowedEAliases.has('E1')).toBe(true);
      expect(allowedBAliases.has('B1')).toBe(true);

      const aiOffRes = await askAttendancePayBrief(briefInput, {
        aiEnabled: false,
        forbidden: [CANARY_EMP_Q1, CANARY_BRANCH_Q1],
      });
      expect(aiOffRes.usedAi).toBe(false);
      expect(aiOffRes.status).toBe('off');
      expect(aiOffRes.tainted).toBe(true);
      expect(aiOffRes.humanApprovalRequired).toBe(true);
      expect(aiOffRes.checks).toHaveLength(3);

      // Metered AI call succeeds with grounded aliases and records hr.attendance_pay_brief
      const meterEvents: string[] = [];
      const meteredRes = await withAiScope(
        {
          orgId: o.orgId,
          meter: {
            admit: async (call) => {
              meterEvents.push(`admit:${call.feature}`);
            },
            record: async (call) => {
              meterEvents.push(`record:${call.feature}`);
            },
          },
        },
        () =>
          askAttendancePayBrief(briefInput, {
            forbidden: [CANARY_EMP_Q1, CANARY_BRANCH_Q1],
            generate: async () => {
              const out = await metered('hr.attendance_pay_brief', async () => ({
                output: {
                  summary:
                    'Kỳ 2026-08: 2/4 nhân sự đạt thưởng Chuyên cần, 1 nhân sự suýt đạt và 1/4 chi nhánh tăng chi phí.',
                  highlights: [
                    'E1 suýt đạt thưởng 500.000 đồng do đi trễ 1 lần.',
                    'B1 ghi nhận 60.000.000 đồng chi phí nhân công, tăng 33,3%.',
                  ],
                  nextActions: ['HR kiểm tra chấm công E1 trước khi đồng bộ kỳ lương nháp.'],
                },
                usage: { inputTokens: 100, outputTokens: 60 },
              }));
              return { output: out.output, usage: out.usage };
            },
          }),
      );
      expect(meteredRes.usedAi).toBe(true);
      expect(meteredRes.tainted).toBe(true);
      expect(meteredRes.humanApprovalRequired).toBe(true);
      expect(meterEvents).toEqual(['admit:hr.attendance_pay_brief', 'record:hr.attendance_pay_brief']);

      // Budget exhaustion degrades cleanly to deterministic fallback
      const overBudget = await askAttendancePayBrief(briefInput, {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      });
      expect(overBudget.status).toBe('over_budget');
      expect(overBudget.usedAi).toBe(false);

      // 5e. PayrollPromptLeakError refusals (raw employee name, raw branch name, extra PII field, forbidden leak)
      expect(() =>
        buildAttendancePayBriefPrompt({
          ...briefInput,
          source: {
            ...briefInput.source,
            nearMissEmployees: [{ ...briefInput.source.nearMissEmployees[0]!, alias: CANARY_EMP_Q1 }],
          },
        }),
      ).toThrow(PayrollPromptLeakError);

      expect(() =>
        buildAttendancePayBriefPrompt({
          ...briefInput,
          source: {
            ...briefInput.source,
            branchSpikes: [{ ...briefInput.source.branchSpikes[0]!, alias: CANARY_BRANCH_Q1 }],
          },
        }),
      ).toThrow(PayrollPromptLeakError);

      await expect(
        askAttendancePayBrief(
          {
            ...briefInput,
            source: {
              ...briefInput.source,
              nearMissEmployees: [
                {
                  ...briefInput.source.nearMissEmployees[0]!,
                  // @ts-expect-error verify runtime refusal of extra PII property
                  fullName: CANARY_EMP_Q1,
                },
              ],
            },
          },
          { aiEnabled: false },
        ),
      ).rejects.toThrow(PayrollPromptLeakError);

      await expect(
        askAttendancePayBrief(briefInput, {
          aiEnabled: false,
          forbidden: ['500000'],
        }),
      ).rejects.toThrow(PayrollPromptLeakError);

      // Grounding refusal on hallucinated alias or autonomous payroll mutation claim
      const autonomousClaim = await askAttendancePayBrief(briefInput, {
        generate: async () => ({
          output: {
            summary: 'Hệ thống đã tự động duyệt kỳ lương 2026-08 cho E1.',
            highlights: [],
            nextActions: [],
          },
        }),
      });
      expect(autonomousClaim.ai.reason).toBe('refused');
      expect(autonomousClaim.usedAi).toBe(false);

      // Run read-only queries and confirm ZERO autonomous payroll mutations occurred in DB
      await o.query<HrAttendancePayPreviewResult>(o.owner, 'hr.payroll.attendance_pay.preview', {
        runId: run.runId,
      });
      await o.query<HrBranchPayrollCostResult>(o.owner, 'hr.payroll.branch_cost.get', {
        runId: run.runId,
      });
      await o.query<HrActionFeedResult>(o.owner, 'hr.action_feed', { now: '2026-08-25T10:00:00+07:00' });

      const afterDb = await snapshotDb();
      expect(afterDb).toEqual(beforeDb);
    }, 180_000);
  },
);
