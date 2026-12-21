// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39B Slice 5 (S39B-5, #10654, docs/plan/payroll.md section 39):
// Self-contained PostgreSQL 17 security invariant suite for Non-Trip Staff Daily Expenses
// & Petty-Cash Reimbursement:
// 1. Cross-org & legal-entity RLS isolation (apply_tenant_rls, le_scope, mcp_sealed_closed,
//    member_vy_sealed_closed, DELETE false, pg_proc hardening) on ludy_hr.staff_expense_policy
//    and ludy_hr.staff_expense_claim across two orgs and two legal entities, plus org_purge cleanup.
// 2. Anti-self-approval & sole-owner OPC guard: non-sole-owner admin, owner, and branch manager
//    refused self-approval (403 + DB trigger); sole owner in 1-person OPC allowed with
//    selfApproved: true and zero raw VND amounts or merchant PII in ludy_kernel.audit_event.
// 3. Branch-manager scoping & strict salary isolation: active is_active_location_manager sees and
//    approves/rejects ONLY non-draft claims in their managed work_location_id within
//    branch_manager_max_approve_vnd; cross-branch claims return 0 rows / 403 / 404; claims above
//    branch cap fail closed with 403 HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP; branch managers are
//    denied settle_payroll, settle_voucher, export_xlsx, policy writes, and read 0 rows from
//    payroll_employment, payroll_line, and payroll_branch_allocation.
// 4. Mutual-exclusion double-payout lock & frozen-run immutability: DB CHECK constraints,
//    write-guard triggers, and FOR UPDATE row locks guarantee single-shot settlement via EITHER
//    payroll_reimbursement OR finance_voucher (second attempt -> 409); draft payroll sync sums
//    business_trip_expense + staff_expense_claim as non-taxable expenseReimbursement via
//    decimal.js; approved/paid/closed payroll runs refuse settlement and unlinking; finance_voucher
//    creates a valid kernel.proposal.request for finance.voucher.record (VOUCHER_COMMAND).
// 5. PDPL erasure immutability: hr.payroll.employee.erase cancels draft/submitted claims, redacts
//    all 8 PII/receipt columns, preserves accounting totals/status/settlement metadata, and blocks
//    post-erasure submissions, approvals, settlements, and direct SQL writes.
// 6. Formula-safe XLSX export & Ly AI safety: hr.staff_expense.export_xlsx neutralizes =, +, -, @
//    formula payloads; Ly 3 deterministic llmCost: 0 checks (duplicate_receipt including cross-table
//    SHA-256 against business_trip_expense, monthly_soft_cap_alert, missing_vat_invoice at 200,000
//    VND default) run 100% with AI off; hr.staff_expense_brief enforces E1..En/B1..Bn
//    pseudonymization, PayrollPromptLeakError, tainted: true, and zero autonomous writes.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askStaffExpenseBrief,
  buildStaffExpenseBriefPrompt,
  evaluateStaffExpenseDeterministicChecks,
  metered,
  type AiMeter,
  type HrStaffExpenseBriefInput,
} from '@ludy/agent';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrActionFeedResult,
  HrRunSheet,
  HrRunSyncAttendancePayResult,
  HrRunWritten,
  HrSelfStaffExpenseDuplicateCheckResult,
  HrSelfTripSubmitResult,
  HrStaffExpenseActionResult,
  HrStaffExpenseExportXlsxResult,
  HrStaffExpenseListResult,
  HrStaffExpensePolicyActionResult,
  HrStaffExpenseSettlePayrollResult,
  HrStaffExpenseSettleVoucherResult,
  HrTripExpenseActionResult,
  HrWorkLocationView,
  HrWritten,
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
import { money, toMoney } from '@ludy/l10n-vn';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  hrCommands,
  hrQueries,
  inspectStaffExpenseRegisterWorkbook,
  type HrStaffExpenseBriefSourceData,
} from '@ludy/mod-hr';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  generateHrStaffExpenseBrief,
  hrStaffExpenseAi,
  type HrStaffExpenseBriefPorts,
} from '../../src/hr-staff-expense-ai.ts';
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

const CANARY_EMP_Q1 = 'Nguyen Van CanaryExpQ1';
const CANARY_EMP_Q7 = 'Tran Thi CanaryExpQ7';
const CANARY_BRANCH_Q1 = 'Chi Nhanh Canary Exp Q1';
const CANARY_VENDOR_SECRET = 'Cua Hang Canary Bi Mat 39B';
const CANARY_INVOICE_SECRET = 'HD-CANARY-39B-9988';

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
  'HR Stage 39B S39B-5 Staff Daily Expenses & Petty-Cash Security Invariants (#10654)',
  () => {
    const dbName = `ludy_inv_hr39b5_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

    async function setupOrg(prefix: string, opts?: { soleOwnerOpc?: boolean }) {
      const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
      const db = createDb(appPool);
      const person = (role: string, name: string) =>
        upsertIdentity(db, {
          issuer: 'hr39b5-inv',
          subject: `${role}-${tag}`,
          email: `${role}-${tag}@hr39b5.test`,
          name,
        });

      const owner = await person('owner', 'Chu Doanh Nghiep 39B5');
      const { orgId } = await createOrg(rt, asUser(owner), `Cty S39B5 ${tag}`);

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

      if (opts?.soleOwnerOpc) {
        return {
          orgId,
          leDefault,
          owner,
          admin: owner,
          branchMgrA: owner,
          branchMgrB: owner,
          staffA: owner,
          staffB: owner,
          viewer: owner,
          exec,
          query,
        };
      }

      const admin = await person('admin', 'Quan Tri Nhan Su 39B5');
      const branchMgrA = await person('brmgra', 'Quan Ly Chi Nhanh Q1');
      const branchMgrB = await person('brmgrb', 'Quan Ly Chi Nhanh Q7');
      const staffA = await person('staffa', CANARY_EMP_Q1);
      const staffB = await person('staffb', CANARY_EMP_Q7);
      const viewer = await person('viewer', 'Nguoi Xem 39B5');

      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES
           ($1, $2, 'admin'),
           ($1, $3, 'member'),
           ($1, $4, 'member'),
           ($1, $5, 'member'),
           ($1, $6, 'member'),
           ($1, $7, 'viewer')`,
        [orgId, admin, branchMgrA, branchMgrB, staffA, staffB, viewer],
      );

      return {
        orgId,
        leDefault,
        owner,
        admin,
        branchMgrA,
        branchMgrB,
        staffA,
        staffB,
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
        commands: [...kernelCommands, ...hrCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
      });

      workerRt = new Runtime(createDb(workerPool), {
        manifests: TEST_MANIFESTS,
        subjectVault,
        readAuditKey: randomBytes(32),
      }).register({
        commands: [...kernelCommands, ...hrCommands, ...financeCommands, orgPurgeCommand({ store })],
        queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...financeQueries],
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
        { name: 'Cong Ty Thanh Vien Khac 39B', kind: 'branch', taxCode: null, parentId: orgA.leDefault },
        asMfa(orgA.owner),
      );

      const locA = await orgA.exec<HrWorkLocationView>(orgA.owner, 'hr.workLocation.create', {
        legalEntityId: orgA.leDefault,
        code: 'CN-Q1',
        name: 'Chi nhanh Quan 1',
      });
      const empARes = await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.add', {
        legalEntityId: orgA.leDefault,
        displayName: CANARY_EMP_Q1,
        homeLocationId: locA.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '16000000',
        },
      });
      const empAId = empARes.employeeId as string;
      await orgA.exec<HrWritten>(orgA.owner, 'hr.payroll.employee.link_member', {
        employeeId: empAId,
        userId: orgA.staffA,
      });

      const polA = await orgA.exec<HrStaffExpensePolicyActionResult>(
        orgA.owner,
        'hr.staff_expense.policy.upsert',
        {
          legalEntityId: orgA.leDefault,
          workLocationId: locA.id,
          category: 'branch_petty_cash',
          monthlySoftCapVnd: '3000000',
          branchManagerMaxApproveVnd: '1500000',
          vatInvoiceThresholdVnd: '200000',
          requireReceipt: false,
        },
      );
      const claimA = await orgA.exec<HrStaffExpenseActionResult>(
        orgA.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'branch_petty_cash',
          expenseOn: '2026-10-10',
          amount: '320000',
          vendorName: 'Cua hang Org A',
          description: 'Chi vat tu quay Q1',
        },
      );

      // Seed control policy + claim in Org B to prove org_purge(Org A) never touches Org B
      const empBRes = await orgB.exec<HrWritten>(orgB.owner, 'hr.payroll.employee.add', {
        legalEntityId: orgB.leDefault,
        displayName: 'Nhan Vien Org B',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      });
      await orgB.exec<HrWritten>(orgB.owner, 'hr.payroll.employee.link_member', {
        employeeId: empBRes.employeeId as string,
        userId: orgB.staffA,
      });
      const polB = await orgB.exec<HrStaffExpensePolicyActionResult>(
        orgB.owner,
        'hr.staff_expense.policy.upsert',
        {
          legalEntityId: orgB.leDefault,
          category: 'transport_grab',
          monthlySoftCapVnd: '2000000',
          branchManagerMaxApproveVnd: '1000000',
          vatInvoiceThresholdVnd: '200000',
          requireReceipt: false,
        },
      );
      const claimB = await orgB.exec<HrStaffExpenseActionResult>(
        orgB.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'transport_grab',
          expenseOn: '2026-10-10',
          amount: '150000',
          vendorName: 'Grab Org B',
        },
      );

      // 1a. Catalog checks: RLS enabled, no login role owns tables, required RESTRICTIVE policies & DELETE false
      const targetTables = ['staff_expense_policy', 'staff_expense_claim'];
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

      // 1b. pg_proc hardening on all 4 Stage 39B trigger guard functions
      const guardProcs = [
        'staff_expense_policy_write_guard',
        'staff_expense_policy_delete_guard',
        'staff_expense_claim_write_guard',
        'staff_expense_claim_delete_guard',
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
          const p = await client.query(`SELECT id FROM ludy_hr.staff_expense_policy WHERE org_id = $1`, [orgA.orgId]);
          const c = await client.query(`SELECT id FROM ludy_hr.staff_expense_claim WHERE org_id = $1`, [orgA.orgId]);
          expect(p.rowCount).toBe(0);
          expect(c.rowCount).toBe(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.staff_expense_policy (org_id, legal_entity_id, category, created_by)
             VALUES ($1, $2, 'utilities_other', $3)`,
            [orgA.orgId, orgA.leDefault, orgB.owner],
            { code: '42501' },
            'cross-org insert staff_expense_policy',
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.staff_expense_claim (org_id, legal_entity_id, employee_id, category, expense_on, amount, created_by)
             VALUES ($1, $2, $3, 'transport_grab', '2026-10-10', 100000, $4)`,
            [orgA.orgId, orgA.leDefault, empAId, orgB.owner],
            { code: '42501' },
            'cross-org insert staff_expense_claim',
          );
        },
      );

      // 1d. Legal-entity le_scope RLS isolation: Org A owner scoped to leAOther sees 0 leDefault rows & cannot write
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
        async (client) => {
          const p = await client.query(`SELECT id FROM ludy_hr.staff_expense_policy`);
          const c = await client.query(`SELECT id FROM ludy_hr.staff_expense_claim`);
          expect(p.rowCount).toBe(0);
          expect(c.rowCount).toBe(0);

          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.staff_expense_policy (org_id, legal_entity_id, category, created_by)
             VALUES ($1, $2, 'utilities_other', $3)`,
            [orgA.orgId, orgA.leDefault, orgA.owner],
            { code: '42501' },
            'le_scope insert staff_expense_policy',
          );
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.staff_expense_claim (org_id, legal_entity_id, employee_id, category, expense_on, amount, created_by)
             VALUES ($1, $2, $3, 'transport_grab', '2026-10-10', 100000, $4)`,
            [orgA.orgId, orgA.leDefault, empAId, orgA.owner],
            { code: '42501' },
            'le_scope insert staff_expense_claim',
          );
        },
      );

      // 1e. Sealed actor isolation: canonical MCP & user-owner with mcp_*/member_vy kind read/update 0 rows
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
          const p = await client.query(`SELECT id FROM ludy_hr.staff_expense_policy`);
          const c = await client.query(`SELECT id FROM ludy_hr.staff_expense_claim`);
          expect(p.rowCount, `${label} sees 0 staff_expense_policy`).toBe(0);
          expect(c.rowCount, `${label} sees 0 staff_expense_claim`).toBe(0);

          const updP = await client.query(
            `UPDATE ludy_hr.staff_expense_policy SET active = false WHERE id = $1`,
            [polA.policyId],
          );
          const updC = await client.query(
            `UPDATE ludy_hr.staff_expense_claim SET description = 'hijacked' WHERE id = $1`,
            [claimA.claimId],
          );
          expect(updP.rowCount, `${label} updates 0 staff_expense_policy`).toBe(0);
          expect(updC.rowCount, `${label} updates 0 staff_expense_claim`).toBe(0);
        });
      }

      // 1f. No DELETE grant for ludy_tenant + delete-guard triggers reject direct DELETE outside org_purge
      await withTenantCtx(
        { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `DELETE FROM ludy_hr.staff_expense_policy WHERE id = $1`,
            [polA.policyId],
            { code: '42501' },
            'tenant role has no DELETE grant on staff_expense_policy',
          );
          await expectSqlRejects(
            client,
            `DELETE FROM ludy_hr.staff_expense_claim WHERE id = $1`,
            [claimA.claimId],
            { code: '42501' },
            'tenant role has no DELETE grant on staff_expense_claim',
          );
        },
      );
      const delGuardClient = await adminPool.connect();
      let delGuardBroken = false;
      try {
        await delGuardClient.query('BEGIN');
        await expectSqlRejects(
          delGuardClient,
          `DELETE FROM ludy_hr.staff_expense_policy WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, polA.policyId],
          { code: '42501', message: /HR_STAFF_EXPENSE_POLICY_DELETE_FORBIDDEN/ },
          'staff_expense_policy_delete_guard blocks delete outside org_purge',
        );
        await expectSqlRejects(
          delGuardClient,
          `DELETE FROM ludy_hr.staff_expense_claim WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, claimA.claimId],
          { code: '42501', message: /HR_STAFF_EXPENSE_CLAIM_DELETE_FORBIDDEN/ },
          'staff_expense_claim_delete_guard blocks delete outside org_purge',
        );
        await delGuardClient.query('ROLLBACK');
      } catch (err) {
        await delGuardClient.query('ROLLBACK').catch(() => {
          delGuardBroken = true;
        });
        throw err;
      } finally {
        delGuardClient.release(delGuardBroken);
      }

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

      const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39B-5 invariant purge check' });
      expect(purged.kind).toBe('purged');

      for (const tbl of ['ludy_hr.staff_expense_claim', 'ludy_hr.staff_expense_policy']) {
        const leftA = (
          await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
        ).rows[0]?.c;
        expect(leftA, `${tbl} Org A rows after org_purge`).toBe('0');
      }
      const leftPolB = (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.staff_expense_policy WHERE org_id = $1 AND id = $2`,
          [orgB.orgId, polB.policyId],
        )
      ).rows[0]?.c;
      const leftClaimB = (
        await adminPool.query<{ c: string }>(
          `SELECT count(*)::text AS c FROM ludy_hr.staff_expense_claim WHERE org_id = $1 AND id = $2`,
          [orgB.orgId, claimB.claimId],
        )
      ).rows[0]?.c;
      expect(leftPolB, 'Org B policy survives Org A purge').toBe('1');
      expect(leftClaimB, 'Org B claim survives Org A purge').toBe('1');
    }, 180_000);

    it('2. enforces anti-self-approval for non-sole-owners and sole-owner OPC guard with zero raw VND in audit_event', async () => {
      // 2a. Multi-approver org: owner, admin, and branch manager MUST be refused self-approval (403 + DB trigger)
      const multi = await setupOrg('self-multi');
      const locA = await multi.exec<HrWorkLocationView>(multi.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: 'Chi nhanh Q1',
      });
      await multi.exec<HrWorkLocationView>(multi.owner, 'hr.workLocation.setManager', {
        locationId: locA.id,
        managerUserId: multi.branchMgrA,
      });

      const addLinked = async (userId: string, name: string) => {
        const res = await multi.exec<HrWritten>(multi.owner, 'hr.payroll.employee.add', {
          displayName: name,
          homeLocationId: locA.id,
          employment: {
            effectiveFrom: '2026-01-01',
            contractType: 'indefinite',
            region: 'I',
            baseWage: '18000000',
          },
        });
        const empId = res.employeeId as string;
        await multi.exec<HrWritten>(multi.owner, 'hr.payroll.employee.link_member', {
          employeeId: empId,
          userId,
        });
        return empId;
      };

      await addLinked(multi.owner, 'Owner Multi');
      await addLinked(multi.admin, 'Admin Multi');
      await addLinked(multi.branchMgrA, 'BranchMgr Multi');

      const ownerClaim = await multi.exec<HrStaffExpenseActionResult>(
        multi.owner,
        'hr.self.staff_expense.submit',
        { category: 'transport_grab', expenseOn: '2026-10-10', amount: '240000' },
      );
      const adminClaim = await multi.exec<HrStaffExpenseActionResult>(
        multi.admin,
        'hr.self.staff_expense.submit',
        { category: 'delivery_courier', expenseOn: '2026-10-11', amount: '310000' },
      );
      const mgrClaim = await multi.exec<HrStaffExpenseActionResult>(
        multi.branchMgrA,
        'hr.self.staff_expense.submit',
        { category: 'stationery_supplies', expenseOn: '2026-10-12', amount: '190000' },
      );

      await expect(
        multi.exec(multi.owner, 'hr.staff_expense.approve', { claimId: ownerClaim.claimId }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_SELF_APPROVAL_BLOCKED' });

      await expect(
        multi.exec(multi.admin, 'hr.staff_expense.approve', { claimId: adminClaim.claimId }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_SELF_APPROVAL_BLOCKED' });

      await expect(
        multi.exec(multi.branchMgrA, 'hr.staff_expense.approve', { claimId: mgrClaim.claimId }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_SELF_APPROVAL_BLOCKED' });

      // Direct SQL self-approval bypass attempt MUST also fail closed in z_staff_expense_claim_write_guard
      await withTenantCtx(
        { v: 1, org: multi.orgId, actor: 'user', user: multi.admin, role: 'admin', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.staff_expense_claim
                SET status = 'approved', reviewed_by = $2, reviewed_at = now()
              WHERE org_id = $1 AND id = $3`,
            [multi.orgId, multi.admin, adminClaim.claimId],
            { code: '42501', message: /HR_STAFF_EXPENSE_SELF_APPROVAL_FORBIDDEN/ },
            'direct SQL self-approval admin blocked',
          );
        },
      );

      // Peer approval succeeds with selfApproved: false
      const peerApproved = await multi.exec<HrStaffExpenseActionResult>(
        multi.owner,
        'hr.staff_expense.approve',
        { claimId: adminClaim.claimId },
      );
      expect(peerApproved.status).toBe('approved');
      expect(peerApproved.selfApproved).toBe(false);

      // 2b. 1-person sole-owner OPC: sole owner MAY self-approve and is audited with selfApproved: true
      const opc = await setupOrg('self-opc', { soleOwnerOpc: true });
      const opcEmp = await opc.exec<HrWritten>(opc.owner, 'hr.payroll.employee.add', {
        displayName: 'Chu Doanh Nghiep OPC 39B5',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '20000000',
        },
      });
      await opc.exec<HrWritten>(opc.owner, 'hr.payroll.employee.link_member', {
        employeeId: opcEmp.employeeId as string,
        userId: opc.owner,
      });

      const opcClaim = await opc.exec<HrStaffExpenseActionResult>(
        opc.owner,
        'hr.self.staff_expense.submit',
        {
          category: 'client_hospitality',
          expenseOn: '2026-10-14',
          amount: '475000',
          vendorName: CANARY_VENDOR_SECRET,
          invoiceNumber: CANARY_INVOICE_SECRET,
          hasVatInvoice: true,
          description: 'Tiep khach hang OPC bi mat',
        },
      );
      const opcApproved = await opc.exec<HrStaffExpenseActionResult>(
        opc.owner,
        'hr.staff_expense.approve',
        { claimId: opcClaim.claimId, note: 'Tu duyet theo chinh sach OPC' },
      );
      expect(opcApproved.status).toBe('approved');
      expect(opcApproved.selfApproved).toBe(true);

      // Verify audit_event carries selfApproved: true and ZERO raw VND amounts or merchant PII
      const auditRows = (
        await adminPool.query<{ command: string; detail: Record<string, unknown>; row_text: string }>(
          `SELECT command, detail, audit_event::text AS row_text
             FROM ludy_kernel.audit_event
            WHERE org_id = $1
              AND (command LIKE 'hr.staff_expense.%' OR command LIKE 'hr.self.staff_expense.%')`,
          [opc.orgId],
        )
      ).rows;
      expect(auditRows.length).toBeGreaterThanOrEqual(2);
      const approveAudit = auditRows.find((r) => r.command === 'hr.staff_expense.approve');
      expect(approveAudit?.detail.selfApproved).toBe(true);
      for (const row of auditRows) {
        for (const forbidden of [
          '475000',
          '475.000',
          CANARY_VENDOR_SECRET,
          CANARY_INVOICE_SECRET,
          'Chu Doanh Nghiep OPC 39B5',
          'Tiep khach hang OPC bi mat',
        ]) {
          expect(row.row_text, `${row.command} must not leak ${forbidden}`).not.toContain(forbidden);
        }
      }
    }, 180_000);

    it('3. enforces branch-manager scoping, branch approval cap, denied settlement/export, and strict salary isolation', async () => {
      const o = await setupOrg('brmgr');

      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: CANARY_BRANCH_Q1,
      });
      const locQ7 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q7',
        name: 'Chi nhanh Quan 7',
      });
      await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
        locationId: locQ1.id,
        managerUserId: o.branchMgrA,
      });
      await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
        locationId: locQ7.id,
        managerUserId: o.branchMgrB,
      });

      // Configure Branch Q1 cap = 1,500,000 VND and monthly soft cap = 2,000,000 VND
      await o.exec<HrStaffExpensePolicyActionResult>(o.owner, 'hr.staff_expense.policy.upsert', {
        workLocationId: locQ1.id,
        category: 'branch_petty_cash',
        monthlySoftCapVnd: '2000000',
        branchManagerMaxApproveVnd: '1500000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: false,
      });

      const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q1,
        homeLocationId: locQ1.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '19000000',
        },
      });
      const empAId = empA.employeeId as string;
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empAId,
        userId: o.staffA,
      });

      const empB = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q7,
        homeLocationId: locQ7.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '17000000',
        },
      });
      const empBId = empB.employeeId as string;
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empBId,
        userId: o.staffB,
      });

      // Seed real payroll_employment, payroll_line, and payroll_branch_allocation rows so isolation is non-vacuous
      const draftRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-10',
        workingDays: '22',
      });
      await o.exec<HrRunSyncAttendancePayResult>(o.owner, 'hr.payroll.run.sync_attendance_pay', {
        runId: draftRun.runId,
      });
      const seededSalaryCounts = (
        await adminPool.query<{ emp: string; lines: string; allocs: string }>(
          `SELECT (SELECT count(*)::text FROM ludy_hr.payroll_employment WHERE org_id = $1) AS emp,
                  (SELECT count(*)::text FROM ludy_hr.payroll_line WHERE org_id = $1) AS lines,
                  (SELECT count(*)::text FROM ludy_hr.payroll_branch_allocation WHERE org_id = $1) AS allocs`,
          [o.orgId],
        )
      ).rows[0]!;
      expect(Number(seededSalaryCounts.emp)).toBeGreaterThanOrEqual(2);
      expect(Number(seededSalaryCounts.lines)).toBeGreaterThanOrEqual(2);
      expect(Number(seededSalaryCounts.allocs)).toBeGreaterThanOrEqual(2);

      // Staff A claims in Branch Q1: draft, under-cap (to approve), under-cap (to reject), over-cap (> 1.5M)
      const q1Draft = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'branch_petty_cash',
        expenseOn: '2026-10-05',
        amount: '300000',
        saveAsDraft: true,
      });
      const q1Approve = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'branch_petty_cash',
        expenseOn: '2026-10-06',
        amount: '900000',
      });
      const q1Reject = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'branch_petty_cash',
        expenseOn: '2026-10-07',
        amount: '400000',
      });
      const q1OverCap = await o.exec<HrStaffExpenseActionResult>(o.staffA, 'hr.self.staff_expense.submit', {
        category: 'branch_petty_cash',
        expenseOn: '2026-10-08',
        amount: '1800000',
      });

      // Staff B claim in Branch Q7
      const q7Claim = await o.exec<HrStaffExpenseActionResult>(o.staffB, 'hr.self.staff_expense.submit', {
        category: 'delivery_courier',
        expenseOn: '2026-10-08',
        amount: '500000',
      });

      // 3a. Branch Manager A sees ONLY non-draft Q1 claims (0 drafts, 0 Q7 claims)
      const listA = await o.query<HrStaffExpenseListResult>(o.branchMgrA, 'hr.staff_expense.list', {});
      expect(listA.scope).toBe('branch');
      expect(listA.canManagePolicies).toBe(false);
      expect(listA.managedLocationIds).toEqual([locQ1.id]);
      const seenIdsA = listA.items.map((i) => i.id);
      expect(seenIdsA).toContain(q1Approve.claimId);
      expect(seenIdsA).toContain(q1Reject.claimId);
      expect(seenIdsA).toContain(q1OverCap.claimId);
      expect(seenIdsA).not.toContain(q1Draft.claimId);
      expect(seenIdsA).not.toContain(q7Claim.claimId);

      // Filtering by foreign branch Q7 fails closed with 403 HR_STAFF_EXPENSE_BRANCH_FORBIDDEN
      await expect(
        o.query(o.branchMgrA, 'hr.staff_expense.list', { workLocationId: locQ7.id }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' });
      await expect(
        o.query(o.branchMgrA, 'hr.staff_expense.brief.read', { workLocationId: locQ7.id, month: '2026-10' }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' });

      // Cross-branch approve/reject on Q7 claim fails closed (RLS hides row -> 404 HR_STAFF_EXPENSE_NOT_FOUND)
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: q7Claim.claimId }),
      ).rejects.toMatchObject({ status: 404, code: 'HR_STAFF_EXPENSE_NOT_FOUND' });
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.reject', { claimId: q7Claim.claimId, note: 'Cross branch' }),
      ).rejects.toMatchObject({ status: 404, code: 'HR_STAFF_EXPENSE_NOT_FOUND' });

      // Direct SQL as Branch Manager A sees/updates 0 rows for Q7 claim and 0 rows for Q1 draft
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.branchMgrA, role: 'member', le_scope: ['*'], flags: [] },
        async (client) => {
          const crossSelect = await client.query(
            `SELECT id FROM ludy_hr.staff_expense_claim WHERE id = ANY($1::uuid[])`,
            [[q7Claim.claimId, q1Draft.claimId]],
          );
          expect(crossSelect.rowCount).toBe(0);

          const crossUpdate = await client.query(
            `UPDATE ludy_hr.staff_expense_claim
                SET status = 'approved', reviewed_by = $2, reviewed_at = now()
              WHERE id = $1`,
            [q7Claim.claimId, o.branchMgrA],
          );
          expect(crossUpdate.rowCount).toBe(0);

          // Over-cap direct SQL approval fails closed in trigger with HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.staff_expense_claim
                SET status = 'approved', reviewed_by = $2, reviewed_at = now()
              WHERE id = $1`,
            [q1OverCap.claimId, o.branchMgrA],
            { code: '42501', message: /HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP/ },
            'branch manager over-cap direct SQL rejected',
          );
        },
      );

      // 3b. Branch Manager A approves under-cap, rejects under-cap, and is blocked on over-cap (403)
      const okApprove = await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: q1Approve.claimId,
      });
      expect(okApprove.status).toBe('approved');
      const okReject = await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.reject', {
        claimId: q1Reject.claimId,
        note: 'Khong dung quy dinh',
      });
      expect(okReject.status).toBe('rejected');

      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.approve', { claimId: q1OverCap.claimId }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP' });

      // 3c. Branch Manager A is denied settle_payroll, settle_voucher, export_xlsx, and policy writes (403)
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.settle_payroll', {
          claimId: q1Approve.claimId,
          settlementMonth: '2026-10',
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.settle_voucher', {
          claimId: q1Approve.claimId,
          voucherType: 'cash_payment',
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.export_xlsx', { month: '2026-10' }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        o.exec(o.branchMgrA, 'hr.staff_expense.policy.upsert', {
          category: 'branch_petty_cash',
          workLocationId: locQ1.id,
          branchManagerMaxApproveVnd: '99999999',
        }),
      ).rejects.toMatchObject({ status: 403 });

      // 3d. Strict salary isolation: branch manager has ZERO access to payroll_employment, payroll_line,
      //     and payroll_branch_allocation via direct RLS, and receives ZERO payroll watches in hr.action_feed
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.branchMgrA, role: 'member', le_scope: ['*'], flags: [] },
        async (client) => {
          const empRows = await client.query(`SELECT id FROM ludy_hr.payroll_employment`);
          const lineRows = await client.query(`SELECT id FROM ludy_hr.payroll_line`);
          const allocRows = await client.query(`SELECT id FROM ludy_hr.payroll_branch_allocation`);
          expect(empRows.rowCount, 'branch manager sees 0 payroll_employment rows').toBe(0);
          expect(lineRows.rowCount, 'branch manager sees 0 payroll_line rows').toBe(0);
          expect(allocRows.rowCount, 'branch manager sees 0 payroll_branch_allocation rows').toBe(0);
        },
      );

      const feedMgrA = await o.query<HrActionFeedResult>(o.branchMgrA, 'hr.action_feed', {
        now: '2026-10-20T10:00:00+07:00',
      });
      const feedIds = feedMgrA.items.map((item) => item.id);
      expect(feedIds).toContain('staff-expense-pending');
      expect(feedIds).toContain('petty-cash-cap-warning');
      expect(feedIds).not.toContain('draft-payroll-runs');
      expect(feedIds).not.toContain('chuyen-can-near-miss');
      expect(feedIds).not.toContain('branch-cost-spike');
      for (const item of feedMgrA.items) {
        if (item.id === 'staff-expense-pending' || item.id === 'petty-cash-cap-warning') {
          expect(item.href).toBe('/hr/my');
        }
      }
    }, 180_000);

    it('4. enforces mutual-exclusion double-payout lock, non-taxable decimal.js payroll sync (trip + daily), frozen-run immutability (approved/paid/closed), and finance_voucher proposal bridge', async () => {
      const o = await setupOrg('settle');

      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: 'Chi nhanh Q1',
      });
      await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
        locationId: locQ1.id,
        managerUserId: o.branchMgrA,
      });

      const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q1,
        homeLocationId: locQ1.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '22000000',
        },
      });
      const empAId = empA.employeeId as string;
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empAId,
        userId: o.staffA,
      });

      // Verify both DB CHECK constraints exist on ludy_hr.staff_expense_claim
      const checkConstraints = (
        await adminPool.query<{ conname: string }>(
          `SELECT con.conname
             FROM pg_catalog.pg_constraint con
             JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
             JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
            WHERE nsp.nspname = 'ludy_hr'
              AND rel.relname = 'staff_expense_claim'
              AND con.contype = 'c'`,
        )
      ).rows.map((r) => r.conname);
      expect(checkConstraints).toContain('staff_expense_claim_no_double_payout_ck');
      expect(checkConstraints).toContain('staff_expense_claim_settlement_ck');

      // Open draft 2026-10 payroll run and capture baseline figures
      const octRun = await o.exec<HrRunWritten>(o.owner, 'hr.payroll.run.open', {
        month: '2026-10',
        workingDays: '22',
      });
      const baseSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
        runId: octRun.runId,
      });
      const baseLine = baseSheet.lines.find((l) => l.employeeId === empAId)!;
      expect(baseLine.figures).not.toBeNull();
      const baseGross = baseLine.figures!.gross;
      const baseIns = baseLine.figures!.employeeInsurance;
      const baseTaxable = baseLine.figures!.taxableIncome;
      const basePit = baseLine.figures!.pit;
      const baseNet = baseLine.figures!.net;

      // 4a. Seed approved business_trip_expense (420,000.50) + approved staff_expense_claim (350,000.25)
      const trip = await o.exec<HrSelfTripSubmitResult>(o.staffA, 'hr.self.business_trip.submit', {
        destination: 'Da Nang',
        startOn: '2026-10-04',
        endOn: '2026-10-05',
        purpose: 'Gap khach hang mien Trung',
        estimatedAllowance: '1000000',
      });
      if (trip.status === 'pending_l1') {
        await o.exec(o.owner, 'hr.business_trip.approve_l1', { requestId: trip.requestId });
      }
      await o.exec(o.owner, 'hr.business_trip.approve_final', { requestId: trip.requestId });
      const tripExp = await o.exec<HrTripExpenseActionResult>(
        o.staffA,
        'hr.self.business_trip_expense.submit',
        {
          tripRequestId: trip.requestId,
          category: 'transport',
          expenseOn: '2026-10-04',
          amount: '420000.50',
          vendorName: 'Vietjet Air',
          invoiceNumber: 'VJ-1004',
        },
      );
      await o.exec<HrTripExpenseActionResult>(o.owner, 'hr.business_trip_expense.approve', {
        expenseId: tripExp.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      });

      const payrollClaim = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'delivery_courier',
          expenseOn: '2026-10-08',
          amount: '350000.25',
          vendorName: 'Grab Express',
          invoiceNumber: 'GRB-1008',
          hasVatInvoice: true,
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: payrollClaim.claimId,
      });

      const settledPayroll = await o.exec<HrStaffExpenseSettlePayrollResult>(
        o.owner,
        'hr.staff_expense.settle_payroll',
        { claimId: payrollClaim.claimId, settlementMonth: '2026-10' },
      );
      expect(settledPayroll.settlementMode).toBe('payroll_reimbursement');
      expect(settledPayroll.payrollRunId).toBe(octRun.runId);
      expect(settledPayroll.payrollSynced).toBe(true);

      // Verify exact decimal.js sum (420000.50 + 350000.25 = 770000.75) as non-taxable expenseReimbursement
      const syncedSheet = await o.query<HrRunSheet>(o.owner, 'hr.payroll.run.sheet', {
        runId: octRun.runId,
      });
      const syncedLine = syncedSheet.lines.find((l) => l.employeeId === empAId)!;
      expect(syncedLine.figures).not.toBeNull();
      const expectedReimb = money('420000.50').plus('350000.25');
      expect(typeof syncedLine.inputs.expenseReimbursement).toBe('string');
      expect(toMoney(money(syncedLine.inputs.expenseReimbursement as string))).toBe(
        toMoney(expectedReimb),
      );
      expect(toMoney(money(syncedLine.figures!.gross))).toBe(toMoney(money(baseGross)));
      expect(toMoney(money(syncedLine.figures!.employeeInsurance))).toBe(toMoney(money(baseIns)));
      expect(toMoney(money(syncedLine.figures!.taxableIncome))).toBe(toMoney(money(baseTaxable)));
      expect(toMoney(money(syncedLine.figures!.pit))).toBe(toMoney(money(basePit)));
      // Payroll calculator rounds non-taxable expenseReimbursement to whole VND (ROUND_HALF_UP) when adding to net.
      expect(toMoney(money(syncedLine.figures!.net))).toBe(
        toMoney(money(baseNet).plus(expectedReimb.toDecimalPlaces(0))),
      );

      // Mutual exclusion: payroll-settled claim refuses second payroll or voucher settlement (409)
      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
          claimId: payrollClaim.claimId,
          settlementMonth: '2026-10',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });
      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
          claimId: payrollClaim.claimId,
          voucherType: 'cash_payment',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });

      // 4b. Finance voucher settlement creates valid kernel.proposal for finance.voucher.record
      const voucherClaim = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'branch_petty_cash',
          expenseOn: '2026-10-09',
          amount: '650000',
          vendorName: 'Nuoc uong Q1',
          invoiceNumber: 'HD-Q1-1009',
          hasVatInvoice: true,
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: voucherClaim.claimId,
      });

      const settledVoucher = await o.exec<HrStaffExpenseSettleVoucherResult>(
        o.owner,
        'hr.staff_expense.settle_voucher',
        {
          claimId: voucherClaim.claimId,
          voucherType: 'cash_payment',
          cashAccount: '1111',
          expenseAccount: '6422',
        },
      );
      expect(settledVoucher.settlementMode).toBe('finance_voucher');
      expect(settledVoucher.financeProposalId).toBeTruthy();

      const propRows = (
        await adminPool.query<{ command: string; status: string }>(
          `SELECT command, status FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [o.orgId, settledVoucher.financeProposalId],
        )
      ).rows;
      expect(propRows).toEqual([{ command: 'finance.voucher.record', status: 'pending' }]);

      // Four-eyes human approval of Finance voucher proposal succeeds cleanly
      const proposal = await o.query<{ id: string; revision: number; status: string }>(
        o.admin,
        'kernel.inbox.get',
        { id: settledVoucher.financeProposalId },
      );
      const posted = await o.exec<{ voucherId: string; journalEntryId: string }>(
        o.admin,
        'kernel.proposal.approve',
        { id: settledVoucher.financeProposalId, revision: proposal.revision },
        asMfa(o.admin),
      );
      expect(posted.voucherId).toBeTruthy();
      expect(posted.journalEntryId).toBeTruthy();

      // Mutual exclusion: voucher-settled claim refuses second voucher or payroll settlement (409)
      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
          claimId: voucherClaim.claimId,
          voucherType: 'bank_debit',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });
      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
          claimId: voucherClaim.claimId,
          settlementMonth: '2026-10',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_ALREADY_SETTLED' });

      // 4c. Direct DB double-payout & write-guard probes on unsettled + settled claims
      const extraClaim = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'stationery_supplies',
          expenseOn: '2026-10-10',
          amount: '180000',
          vendorName: 'Fahasa Q1',
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: extraClaim.claimId,
      });

      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          // Setting BOTH payroll_run_id and finance_proposal_id fails closed
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.staff_expense_claim
                SET settlement_mode = 'finance_voucher',
                    settlement_month = '2026-10',
                    payroll_run_id = $2,
                    finance_proposal_id = $3,
                    settled_at = now()
              WHERE id = $1`,
            [extraClaim.claimId, octRun.runId, settledVoucher.financeProposalId],
            { code: '42501' },
            'direct SQL double-payout rejected by write guard',
          );

          // Switching already finance_voucher claim back to payroll_reimbursement fails closed
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.staff_expense_claim
                SET settlement_mode = 'payroll_reimbursement',
                    settlement_month = '2026-10',
                    finance_proposal_id = NULL
              WHERE id = $1`,
            [voucherClaim.claimId],
            { code: '42501', message: /HR_STAFF_EXPENSE_SETTLEMENT_IMMUTABLE/ },
            'direct SQL switch voucher -> payroll rejected',
          );
        },
      );

      // 4d. Frozen-run immutability across ALL 3 frozen statuses: approved, paid, closed
      await o.exec(
        o.owner,
        'hr.payroll.run.approve',
        { runId: octRun.runId, fingerprint: syncedSheet.fingerprint, acceptFlags: true },
        asMfa(o.owner),
      );

      const frozenStatuses = ['approved', 'paid', 'closed'] as const;
      for (const frozenStatus of frozenStatuses) {
        if (frozenStatus !== 'approved') {
          const freezeClient = await adminPool.connect();
          let freezeBroken = false;
          try {
            await freezeClient.query('BEGIN');
            await freezeClient.query(`ALTER TABLE ludy_hr.payroll_run DISABLE TRIGGER frozen_row`);
            await freezeClient.query(
              `UPDATE ludy_hr.payroll_run SET status = $2 WHERE org_id = $1 AND id = $3`,
              [o.orgId, frozenStatus, octRun.runId],
            );
            await freezeClient.query(`ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row`);
            await freezeClient.query('COMMIT');
          } catch (err) {
            await freezeClient.query('ROLLBACK').catch(() => {
              freezeBroken = true;
            });
            throw err;
          } finally {
            freezeClient.release(freezeBroken);
          }
        }

        // Application settlement into frozen run rejects with 409 HR_RUN_NOT_DRAFT
        await expect(
          o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
            claimId: extraClaim.claimId,
            settlementMonth: '2026-10',
          }),
          `settle_payroll rejected under ${frozenStatus} run`,
        ).rejects.toMatchObject({ status: 409, code: 'HR_RUN_NOT_DRAFT' });

        // Direct SQL unlinking of already-linked claim from frozen run fails closed
        await withTenantCtx(
          { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
          async (client) => {
            await expectSqlRejects(
              client,
              `UPDATE ludy_hr.staff_expense_claim SET payroll_run_id = NULL WHERE id = $1`,
              [payrollClaim.claimId],
              { code: '42501', message: /HR_STAFF_EXPENSE_SETTLEMENT_IMMUTABLE/ },
              `direct SQL unlink from ${frozenStatus} run rejected`,
            );
          },
        );
      }
    }, 180_000);

    it('5. enforces PDPL erasure immutability: cancels open claims, redacts PII/receipt metadata, preserves accounting totals, and blocks post-erasure writes', async () => {
      const o = await setupOrg('pdpl');
      const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: 'Chi nhanh Q1',
      });
      const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: 'Le Van PDPL Erased 39B',
        homeLocationId: locQ1.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '15000000',
        },
      });
      const empAId = empA.employeeId as string;
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empAId,
        userId: o.staffA,
      });

      const receiptA = {
        filename: 'pdpl-receipt-a.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 2048,
        sha256: '1'.repeat(64),
      };
      const receiptB = {
        filename: 'pdpl-receipt-b.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 2048,
        sha256: '2'.repeat(64),
      };
      const receiptC = {
        filename: 'pdpl-receipt-c.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 2048,
        sha256: '3'.repeat(64),
      };
      const receiptD = {
        filename: 'pdpl-receipt-d.pdf',
        mimeType: 'application/pdf' as const,
        sizeBytes: 2048,
        sha256: '4'.repeat(64),
      };

      // 1. Draft claim
      const draftClaim = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'transport_grab',
          expenseOn: '2026-10-01',
          amount: '110000',
          vendorName: 'Grab Draft PII',
          invoiceNumber: 'INV-DRAFT-1',
          description: 'Mo ta nhap PII',
          receipt: receiptA,
          saveAsDraft: true,
        },
      );
      // 2. Submitted claim
      const submittedClaim = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'delivery_courier',
          expenseOn: '2026-10-02',
          amount: '220000',
          vendorName: 'GHN Submitted PII',
          invoiceNumber: 'INV-SUB-2',
          description: 'Mo ta cho duyet PII',
          receipt: receiptB,
        },
      );
      // 3. Approved unsettled claim
      const approvedUnsettled = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'stationery_supplies',
          expenseOn: '2026-10-03',
          amount: '330000',
          vendorName: 'Fahasa Approved PII',
          invoiceNumber: 'INV-APP-3',
          description: 'Mo ta da duyet PII',
          receipt: receiptC,
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.owner, 'hr.staff_expense.approve', {
        claimId: approvedUnsettled.claimId,
        note: 'Ghi chu duyet PII 3',
      });
      // 4. Approved settled claim (finance_voucher)
      const approvedSettled = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'branch_petty_cash',
          expenseOn: '2026-10-04',
          amount: '440000',
          vendorName: 'Cua hang Settled PII',
          invoiceNumber: 'INV-SET-4',
          hasVatInvoice: true,
          description: 'Mo ta da quyet toan PII',
          receipt: receiptD,
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.owner, 'hr.staff_expense.approve', {
        claimId: approvedSettled.claimId,
        note: 'Ghi chu duyet PII 4',
      });
      const settled = await o.exec<HrStaffExpenseSettleVoucherResult>(
        o.owner,
        'hr.staff_expense.settle_voucher',
        { claimId: approvedSettled.claimId, voucherType: 'cash_payment' },
      );

      // End employee, advance past 10-year retention window, execute PDPL erasure
      await o.exec(o.owner, 'hr.payroll.employee.end', {
        employeeId: empAId,
        endedOn: '2026-10-15',
      });
      await adminPool.query(
        `UPDATE ludy_hr.payroll_employee
            SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
          WHERE org_id = $1 AND id = $2`,
        [o.orgId, empAId],
      );
      await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: empAId }, asMfa(o.owner));

      // Verify exact post-erasure column state across all 4 claims
      const rows = (
        await adminPool.query<{
          id: string;
          status: string;
          amount: string;
          category: string;
          settlement_mode: string | null;
          finance_proposal_id: string | null;
          vendor_name: string | null;
          invoice_number: string | null;
          description: string | null;
          receipt_filename: string | null;
          receipt_mime_type: string | null;
          receipt_size_bytes: number | null;
          receipt_sha256: string | null;
          decision_note: string | null;
        }>(
          `SELECT id, status, amount::text, category, settlement_mode, finance_proposal_id,
                  vendor_name, invoice_number, description,
                  receipt_filename, receipt_mime_type, receipt_size_bytes, receipt_sha256, decision_note
             FROM ludy_hr.staff_expense_claim
            WHERE org_id = $1 AND employee_id = $2`,
          [o.orgId, empAId],
        )
      ).rows;
      const byId = new Map(rows.map((r) => [r.id, r]));

      const redactedNulls = {
        vendor_name: null,
        invoice_number: null,
        description: null,
        receipt_filename: null,
        receipt_mime_type: null,
        receipt_size_bytes: null,
        receipt_sha256: null,
        decision_note: null,
      };
      expect(byId.get(draftClaim.claimId)).toEqual({
        id: draftClaim.claimId,
        status: 'cancelled',
        amount: '110000.00',
        category: 'transport_grab',
        settlement_mode: null,
        finance_proposal_id: null,
        ...redactedNulls,
      });
      expect(byId.get(submittedClaim.claimId)).toEqual({
        id: submittedClaim.claimId,
        status: 'cancelled',
        amount: '220000.00',
        category: 'delivery_courier',
        settlement_mode: null,
        finance_proposal_id: null,
        ...redactedNulls,
      });
      expect(byId.get(approvedUnsettled.claimId)).toEqual({
        id: approvedUnsettled.claimId,
        status: 'approved',
        amount: '330000.00',
        category: 'stationery_supplies',
        settlement_mode: null,
        finance_proposal_id: null,
        ...redactedNulls,
      });
      expect(byId.get(approvedSettled.claimId)).toEqual({
        id: approvedSettled.claimId,
        status: 'approved',
        amount: '440000.00',
        category: 'branch_petty_cash',
        settlement_mode: 'finance_voucher',
        finance_proposal_id: settled.financeProposalId,
        ...redactedNulls,
      });

      // Post-erasure submissions, approvals, and settlements are blocked
      await expect(
        o.exec(o.staffA, 'hr.self.staff_expense.submit', {
          category: 'transport_grab',
          expenseOn: '2026-10-20',
          amount: '100000',
        }),
      ).rejects.toMatchObject({ status: 403, code: 'HR_SELF_NOT_LINKED' });

      await expect(
        o.exec(o.owner, 'hr.staff_expense.approve', { claimId: submittedClaim.claimId }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE' });

      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_payroll', {
          claimId: approvedUnsettled.claimId,
          settlementMonth: '2026-10',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_EMPLOYEE_ERASED' });

      await expect(
        o.exec(o.owner, 'hr.staff_expense.settle_voucher', {
          claimId: approvedUnsettled.claimId,
          voucherType: 'cash_payment',
        }),
      ).rejects.toMatchObject({ status: 409, code: 'HR_EMPLOYEE_ERASED' });

      // Direct SQL inserts and updates for erased employee fail closed in write guard
      await withTenantCtx(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
        async (client) => {
          await expectSqlRejects(
            client,
            `INSERT INTO ludy_hr.staff_expense_claim (org_id, legal_entity_id, employee_id, category, expense_on, amount, created_by)
             VALUES ($1, $2, $3, 'transport_grab', '2026-10-20', 100000, $4)`,
            [o.orgId, o.leDefault, empAId, o.owner],
            { code: '42501', message: /HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE/ },
            'direct SQL insert for erased employee blocked',
          );
          await expectSqlRejects(
            client,
            `UPDATE ludy_hr.staff_expense_claim SET vendor_name = 'Re-injected PII' WHERE id = $1`,
            [approvedUnsettled.claimId],
            { code: '42501', message: /HR_STAFF_EXPENSE_ERASE_IMMUTABLE/ },
            'direct SQL re-inject PII on erased employee claim blocked',
          );
        },
      );
    }, 180_000);

    it('6. enforces formula-safe XLSX export, cross-table SHA-256 Ly deterministic checks (AI off), E1..En/B1..Bn pseudonymization, PayrollPromptLeakError, and zero autonomous writes', async () => {
      const o = await setupOrg('xlsx-ai');
      expect(AI_FEATURES['hr.staff_expense_brief']).toBe('hr');

      const locFormula = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
        code: 'CN-Q1',
        name: '-SUM(1,2) Chi nhanh Q1',
      });
      await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
        locationId: locFormula.id,
        managerUserId: o.branchMgrA,
      });

      const empA = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
        displayName: CANARY_EMP_Q1,
        homeLocationId: locFormula.id,
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          region: 'I',
          baseWage: '18000000',
        },
      });
      await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.link_member', {
        employeeId: empA.employeeId as string,
        userId: o.staffA,
      });

      // Configure monthly soft cap = 500,000 VND so branch_petty_cash triggers monthly_soft_cap_alert
      await o.exec<HrStaffExpensePolicyActionResult>(o.owner, 'hr.staff_expense.policy.upsert', {
        workLocationId: locFormula.id,
        category: 'branch_petty_cash',
        monthlySoftCapVnd: '500000',
        branchManagerMaxApproveVnd: '2000000',
        vatInvoiceThresholdVnd: '200000',
        requireReceipt: false,
      });

      // Seed an approved business_trip_expense with CROSS_TABLE_SHA to prove cross-table SHA-256 duplicate detection
      const crossTableSha = 'f'.repeat(64);
      const trip = await o.exec<HrSelfTripSubmitResult>(o.staffA, 'hr.self.business_trip.submit', {
        destination: 'Hai Phong',
        startOn: '2026-10-05',
        endOn: '2026-10-06',
        purpose: 'Khao sat chi nhanh',
        estimatedAllowance: '800000',
      });
      if (trip.status === 'pending_l1') {
        await o.exec(o.owner, 'hr.business_trip.approve_l1', { requestId: trip.requestId });
      }
      await o.exec(o.owner, 'hr.business_trip.approve_final', { requestId: trip.requestId });
      const tripExp = await o.exec<HrTripExpenseActionResult>(
        o.staffA,
        'hr.self.business_trip_expense.submit',
        {
          tripRequestId: trip.requestId,
          category: 'transport',
          expenseOn: '2026-10-05',
          amount: '310000',
          vendorName: 'Taxi Mai Linh',
          invoiceNumber: 'ML-TRIP-01',
          receipt: {
            filename: 'trip-receipt.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1024,
            sha256: crossTableSha,
          },
        },
      );
      await o.exec<HrTripExpenseActionResult>(o.owner, 'hr.business_trip_expense.approve', {
        expenseId: tripExp.expenseId,
        settlementMode: 'payroll',
        settlementMonth: '2026-10',
      });

      // Verify pre-submit cross-table duplicate check detects SHA-256 against business_trip_expense
      const crossDupProbe = await o.query<HrSelfStaffExpenseDuplicateCheckResult>(
        o.staffA,
        'hr.self.staff_expense.check_duplicate',
        {
          expenseOn: '2026-10-12',
          amount: '450000',
          vendorName: 'Different Vendor Name',
          invoiceNumber: 'DIFF-INV-99',
          receiptSha256: crossTableSha,
        },
      );
      expect(crossDupProbe.duplicateWarning).toBe(true);
      expect(crossDupProbe.duplicateReasons).toContain('receipt_sha256');

      // Submit formula-injection claims (=, +, -, @) + cross-table SHA-256 + >=200,000 missing VAT
      const formulaClaim1 = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'branch_petty_cash',
          expenseOn: '2026-10-12',
          amount: '450000',
          vendorName: '=HYPERLINK("https://evil.test","Grab")',
          invoiceNumber: '@SUM(A1:A9)',
          hasVatInvoice: false,
          description: "+cmd|' /C calc'!A0",
          receipt: {
            filename: 'dup-cross.pdf',
            mimeType: 'application/pdf',
            sizeBytes: 1024,
            sha256: crossTableSha,
          },
        },
      );
      expect(formulaClaim1.duplicateWarning).toBe(true);
      expect(formulaClaim1.duplicateReasons).toContain('receipt_sha256');

      const formulaClaim2 = await o.exec<HrStaffExpenseActionResult>(
        o.staffA,
        'hr.self.staff_expense.submit',
        {
          category: 'branch_petty_cash',
          expenseOn: '2026-10-13',
          amount: '199999',
          vendorName: '-2+3+cmd|calc!A0',
          invoiceNumber: 'INV-UNDER-200K',
          hasVatInvoice: false,
          description: '=1+1',
        },
      );
      await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: formulaClaim1.claimId,
      });
      await o.exec<HrStaffExpenseActionResult>(o.branchMgrA, 'hr.staff_expense.approve', {
        claimId: formulaClaim2.claimId,
      });

      // 6a. Formula-safe XLSX export in both VI and EN: 0 formula cells, all =, +, -, @ neutralized, 0 VND in audit
      for (const lang of ['vi', 'en'] as const) {
        const exported = await o.exec<HrStaffExpenseExportXlsxResult>(
          o.owner,
          'hr.staff_expense.export_xlsx',
          { month: '2026-10', lang },
        );
        expect(exported.claimCount).toBe(2);
        expect(exported.sha256).toMatch(/^[0-9a-f]{64}$/);
        const bytes = new Uint8Array(Buffer.from(exported.base64, 'base64'));
        const inspection = await inspectStaffExpenseRegisterWorkbook(bytes);
        expect(inspection.formulaCells, `${lang} XLSX must have 0 formula cells`).toBe(0);
        expect(inspection.sheetNames).toHaveLength(3);
        for (const val of inspection.stringValues) {
          expect(val, `${lang} neutralized cell`).not.toMatch(/^(?:[\s\p{C}]*[=+\-@]|[\t\r\n])/u);
        }
        // Confirm neutralized strings preserved with leading apostrophe and zero salary columns leaked
        expect(inspection.stringValues.some((v) => v.startsWith("'=HYPERLINK"))).toBe(true);
        expect(inspection.stringValues.some((v) => v.startsWith("'+cmd|"))).toBe(true);
        expect(inspection.stringValues.some((v) => v.startsWith("'-SUM(1,2)"))).toBe(true);
        expect(inspection.stringValues.some((v) => v.startsWith("'@SUM(A1:A9)"))).toBe(true);
        expect(inspection.stringValues.some((v) => v.includes('18000000'))).toBe(false);
      }

      const exportAuditRows = (
        await adminPool.query<{ detail: unknown }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'hr.staff_expense.export_xlsx' AND outcome = 'ok'`,
          [o.orgId],
        )
      ).rows;
      expect(exportAuditRows).toHaveLength(2);
      const exportAuditJson = JSON.stringify(exportAuditRows);
      expect(exportAuditJson).not.toContain('450000');
      expect(exportAuditJson).not.toContain('199999');
      expect(exportAuditJson).not.toContain('HYPERLINK');
      expect(exportAuditJson).not.toContain(CANARY_EMP_Q1);

      // 6b. Snapshot DB state before Ly deterministic checks + AI brief to prove ZERO autonomous writes
      const snapshotDb = async () =>
        (
          await adminPool.query<{
            claims: string;
            policies: string;
            proposals: string;
            claim_hash: string;
          }>(
            `SELECT (SELECT count(*)::text FROM ludy_hr.staff_expense_claim WHERE org_id = $1) AS claims,
                    (SELECT count(*)::text FROM ludy_hr.staff_expense_policy WHERE org_id = $1) AS policies,
                    (SELECT count(*)::text FROM ludy_kernel.proposal WHERE org_id = $1) AS proposals,
                    coalesce(
                      (SELECT md5(string_agg(id::text || ':' || status || ':' || coalesce(settlement_mode, '') || ':' || updated_at::text, ',' ORDER BY id))
                         FROM ludy_hr.staff_expense_claim WHERE org_id = $1),
                      ''
                    ) AS claim_hash`,
            [o.orgId],
          )
        ).rows[0]!;
      const beforeDb = await snapshotDb();

      // 6c. Ly 3 deterministic llmCost: 0 checks with AI OFF (cross-table SHA-256, soft cap, 200,000 VND VAT default)
      const detBoundary = evaluateStaffExpenseDeterministicChecks({
        duplicateRows: [{ alias: 'E1', duplicateWarning: true, duplicateReasons: ['receipt_sha256'] }],
        softCapRows: [{ branchAlias: 'B1', category: 'branch_petty_cash', spentVnd: '450000', monthlySoftCapVnd: '500000' }],
        vatRows: [
          { alias: 'E1', amountVnd: '199999', hasVatInvoice: false },
          { alias: 'E2', amountVnd: '200000', hasVatInvoice: false },
        ],
      });
      expect(detBoundary.map((c) => c.code)).toEqual([
        'duplicate_receipt',
        'monthly_soft_cap_alert',
        'missing_vat_invoice',
      ]);
      expect(detBoundary.every((c) => c.llmCost === 0)).toBe(true);
      expect(detBoundary[2]!.count).toBe(1); // 200,000 included, 199,999 excluded

      const aiOffBrief = await generateHrStaffExpenseBrief(
        hrStaffExpenseAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
        buildBriefPorts(o.orgId, o.owner),
        rt,
        o.orgId,
        asUser(o.owner),
        { month: '2026-10', lang: 'vi' },
      );
      expect(aiOffBrief.ai).toEqual({ ok: false, reason: 'off' });
      expect(aiOffBrief.tainted).toBe(true);
      expect(aiOffBrief.humanApprovalRequired).toBe(true);
      expect(aiOffBrief.checks.map((c) => c.code)).toEqual([
        'duplicate_receipt',
        'monthly_soft_cap_alert',
        'missing_vat_invoice',
      ]);
      expect(aiOffBrief.checks.every((c) => c.llmCost === 0)).toBe(true);
      // Cross-table SHA-256 duplicate (1), monthly soft cap exceeded (649,999 / 500,000 -> 1), VAT missing (450,000 >= 200,000 -> 1; 199,999 excluded)
      expect(aiOffBrief.checks[0]!.count).toBe(1);
      expect(aiOffBrief.checks[1]!.count).toBe(1);
      expect(aiOffBrief.checks[2]!.count).toBe(1);

      const offJson = JSON.stringify(aiOffBrief);
      expect(offJson).not.toContain(CANARY_EMP_Q1);
      expect(offJson).not.toContain('HYPERLINK');
      expect(offJson).not.toContain('SUM(A1:A9)');
      expect(offJson).not.toContain('-SUM(1,2)');

      // 6d. Metered hr.staff_expense_brief verifies E1..En / B1..Bn pseudonymization and meter accounting
      const meterEvents: string[] = [];
      const meter: AiMeter = {
        admit: async (call) => {
          meterEvents.push(`admit:${call.feature}`);
        },
        record: async (call) => {
          meterEvents.push(`record:${call.feature}`);
        },
      };
      const aiOnBrief = await generateHrStaffExpenseBrief(
        hrStaffExpenseAi(
          {
            hrStaffExpenseBrief: (briefInput, opts) =>
              askStaffExpenseBrief(briefInput, {
                forbidden: opts?.forbidden,
                generate: async ({ prompt }) => {
                  expect(prompt).not.toContain(CANARY_EMP_Q1);
                  expect(prompt).not.toContain('HYPERLINK');
                  expect(prompt).not.toContain('-SUM(1,2)');
                  const dupRow = briefInput.source.duplicateClaims[0]!;
                  const capRow = briefInput.source.softCapAlerts[0]!;
                  expect(dupRow.employeeAlias).toMatch(/^E\d+$/);
                  expect(capRow.branchAlias).toMatch(/^B\d+$/);
                  expect(prompt).toContain(dupRow.employeeAlias);
                  expect(prompt).toContain(capRow.branchAlias!);
                  const res = await metered('hr.staff_expense_brief', async () => ({
                    output: {
                      summary:
                        'Tháng 2026-10: có 2 khoản chi, phát hiện 1 khoản trùng biên lai, 1 nhóm chi nhánh vượt hạn mức tháng và 1 khoản thiếu hóa đơn GTGT.',
                      highlights: [
                        `${dupRow.employeeAlias} tại ${dupRow.branchAlias!} có khoản chi 450.000 đồng cảnh báo trùng biên lai.`,
                        `${capRow.branchAlias!} đã chi 649.999 đồng vượt hạn mức 500.000 đồng.`,
                      ],
                      nextActions: [
                        'Quản lý đối chiếu biên lai gốc và hóa đơn GTGT trước khi quyết toán.',
                      ],
                    },
                    usage: { inputTokens: 120, outputTokens: 80 },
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
        meter,
      );
      expect(aiOnBrief.ai).toEqual({ ok: true, reason: 'ok' });
      expect(aiOnBrief.tainted).toBe(true);
      expect(aiOnBrief.humanApprovalRequired).toBe(true);
      expect(meterEvents).toEqual(['admit:hr.staff_expense_brief', 'record:hr.staff_expense_brief']);

      // 6e. PayrollPromptLeakError refusals (raw employee name, raw branch name, extra PII property, forbidden canary)
      const safeBriefInput: HrStaffExpenseBriefInput = {
        language: 'vi',
        source: {
          month: '2026-10',
          scope: 'org',
          summary: {
            claimCount: 2,
            submittedCount: 0,
            approvedCount: 2,
            approvedUnsettledCount: 2,
            settledPayrollCount: 0,
            settledVoucherCount: 0,
            totalSubmittedVnd: '0',
            totalApprovedVnd: '649999',
            duplicateReceiptCount: 1,
            softCapAlertCount: 1,
            softCapExceededCount: 1,
            missingVatCount: 1,
          },
          duplicateClaims: [
            {
              employeeAlias: 'E1',
              branchAlias: 'B1',
              category: 'branch_petty_cash',
              amountVnd: '450000',
              reasons: ['receipt_sha256'],
            },
          ],
          softCapAlerts: [
            {
              branchAlias: 'B1',
              category: 'branch_petty_cash',
              spentVnd: '649999',
              monthlySoftCapVnd: '500000',
              utilizationPct: '130.0',
              exceeded: true,
            },
          ],
          missingVatClaims: [
            {
              employeeAlias: 'E1',
              branchAlias: 'B1',
              category: 'branch_petty_cash',
              amountVnd: '450000',
              vatThresholdVnd: '200000',
            },
          ],
        },
      };

      expect(() =>
        buildStaffExpenseBriefPrompt({
          ...safeBriefInput,
          source: {
            ...safeBriefInput.source,
            duplicateClaims: [{ ...safeBriefInput.source.duplicateClaims[0]!, employeeAlias: CANARY_EMP_Q1 }],
          },
        }),
      ).toThrow(PayrollPromptLeakError);

      expect(() =>
        buildStaffExpenseBriefPrompt({
          ...safeBriefInput,
          source: {
            ...safeBriefInput.source,
            softCapAlerts: [{ ...safeBriefInput.source.softCapAlerts[0]!, branchAlias: CANARY_BRANCH_Q1 }],
          },
        }),
      ).toThrow(PayrollPromptLeakError);

      await expect(
        askStaffExpenseBrief(
          {
            ...safeBriefInput,
            source: {
              ...safeBriefInput.source,
              duplicateClaims: [
                {
                  ...safeBriefInput.source.duplicateClaims[0]!,
                  // @ts-expect-error verify runtime refusal of extra PII property
                  vendorName: CANARY_VENDOR_SECRET,
                },
              ],
            },
          },
          { aiEnabled: false },
        ),
      ).rejects.toThrow(PayrollPromptLeakError);

      await expect(
        askStaffExpenseBrief(safeBriefInput, {
          aiEnabled: false,
          forbidden: ['450000'],
        }),
      ).rejects.toThrow(PayrollPromptLeakError);

      // Grounding refusal when model claims autonomous approval/payout
      const autoMutateAttempt = await askStaffExpenseBrief(safeBriefInput, {
        generate: async () => ({
          output: {
            summary: 'Hệ thống đã tự động duyệt và tự động chi trả 450.000 đồng cho E1.',
            highlights: [],
            nextActions: [],
          },
        }),
      });
      expect(autoMutateAttempt.usedAi).toBe(false);
      expect(autoMutateAttempt.ai.reason).toBe('refused');
      expect(autoMutateAttempt.tainted).toBe(true);
      expect(autoMutateAttempt.humanApprovalRequired).toBe(true);

      // Budget exhaustion & kill switch degrade cleanly to deterministic fallback
      const budgetFallback = await askStaffExpenseBrief(safeBriefInput, {
        generate: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      });
      expect(budgetFallback.usedAi).toBe(false);
      expect(budgetFallback.ai.reason).toBe('budget');

      await adminPool.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by)
         VALUES ($1, 'module', 'hr', $2)`,
        [o.orgId, o.owner],
      );
      let invokedUnderKillSwitch = false;
      const killSwitchRes = await generateHrStaffExpenseBrief(
        hrStaffExpenseAi(
          {
            hrStaffExpenseBrief: async () => {
              invokedUnderKillSwitch = true;
              throw new Error('must not run under kill switch');
            },
          },
          new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 }),
        ),
        buildBriefPorts(o.orgId, o.owner),
        rt,
        o.orgId,
        asUser(o.owner),
        { month: '2026-10', lang: 'vi' },
      );
      expect(invokedUnderKillSwitch).toBe(false);
      expect(killSwitchRes.ai).toEqual({ ok: false, reason: 'off' });

      // Confirm ZERO autonomous writes occurred to staff_expense_claim, staff_expense_policy, or proposal
      const afterDb = await snapshotDb();
      expect(afterDb).toEqual(beforeDb);
    }, 180_000);
  },
);
