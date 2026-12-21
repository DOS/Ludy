// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39D S39D-1 (#11135, docs/plan/payroll.md section 41):
// Self-contained PostgreSQL 17 security invariant suite for Payroll Budget Plans,
// Headcount Budget Lines, and Salary-Isolated Manager Slots RPC:
// 1. Strict owner/admin-only direct table RLS (SELECT/INSERT/UPDATE/DELETE false) on both
//    ludy_hr.payroll_budget_plan and ludy_hr.headcount_budget_line, plus created_by anti-forgery
//    and oRPC 403 RBAC enforcement for non-admins.
// 2. DB-level salary-isolated SECURITY DEFINER RPC ludy_hr.manager_headcount_budget_slots(uuid,integer)
//    and hr.budget.headcount.slots query: owner/admin sees all active lines with zero VND fields,
//    active L1 department managers and branch managers see strictly managed scope lines with
//    accurate active headcount, open job opening count, scope-grouped remainingSlots, and zero
//    VND/salary exposure, while plain members and viewers are denied (403 oRPC / 0 SQL rows).
// 3. Sealed mcp_read / member_vy context denial on direct tables and SQL RPC.
// 4. Cross-org and legal-entity le_scope isolation on direct tables and SQL RPC.
// 5. pg_proc search_path=pg_catalog, pg_temp hardening on all 5 new Stage 39D functions.
// 6. ludy_kernel.org_purge cleanup of both tables with zero cross-org side effects.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrBudgetPlanActionResult,
  HrDepartmentWritten,
  HrHeadcountLineActionResult,
  HrHeadcountSlotListResult,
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
import { hrCommands, hrQueries } from '@ludy/mod-hr';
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
});
