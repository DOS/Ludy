// SPDX-License-Identifier: AGPL-3.0-only
// Stage 39C S39C-1 (#10855, docs/plan/payroll.md section 40):
// Self-contained PostgreSQL 17 security invariant suite for Automated Sales Commission &
// Multi-Tier Incentive Engine:
// 1. Cross-org & legal-entity le_scope RLS isolation, sealed mcp_tool/member_vy denial,
//    DELETE false on both tables, pg_proc search_path hardening, and org_purge cleanup
//    (including self-FK clawback rows) with zero cross-org side effects.
// 2. Anti-duplicate order & clawback partial unique indexes, frozen-run & wrong-month
//    payroll sync refusal, single-shot sync immutability, and approved amount immutability.
// 3. Anti-self-approval and anti-self-cancel (Runtime + DB trigger) in multi-approver orgs
//    vs sole-owner 1-person OPC exception, L1 department-manager scoping with strict salary
//    isolation (0 rows from payroll_employment / payroll_line), and zero raw VND or free-text
//    PII in ludy_kernel.audit_event.
// 4. PDPL erasure (hr.payroll.employee.erase) redaction & post-erasure write refusal while
//    preserving approved accounting totals and CRM order numbers.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrCommissionPlanActionResult,
  HrCommissionStatementActionResult,
  HrCommissionStatementListResult,
  HrDepartmentWritten,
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

suite('HR Stage 39C S39C-1 Sales Commission Security Invariants (#10855)', () => {
  const dbName = `ludy_inv_hr39c1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function setupOrg(prefix: string, opts?: { soleOwnerOpc?: boolean }) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr39c1-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr39c1-inv.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep 39C');
    const { orgId } = await createOrg(rt, asMfa(owner), `Cty S39C ${tag}`);
    const leDefault = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;

    const exec = <O>(userId: string, name: string, input: unknown) =>
      rt.execute<O>(name, input, { actor: asMfa(userId), orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asMfa(userId), orgId });

    if (opts?.soleOwnerOpc) {
      const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
        legalEntityId: leDefault,
        displayName: 'Chu Ho Kinh Doanh OPC',
        employment: {
          effectiveFrom: '2026-01-01',
          contractType: 'indefinite',
          baseWage: '20000000',
          region: 'I',
        },
      });
      const empOwnerId = empOwner.employeeId as string;
      await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });
      return {
        orgId,
        leDefault,
        owner,
        admin: owner,
        deptMgrA: owner,
        deptMgrB: owner,
        repA: owner,
        repB: owner,
        viewer: owner,
        deptAId: '',
        deptBId: '',
        empAId: empOwnerId,
        empBId: empOwnerId,
        empOwnerId,
        exec,
        query,
      };
    }

    const admin = await person('admin', 'Quan Tri Nhan Su 39C');
    const deptMgrA = await person('deptmgra', 'Truong Phong Kinh Doanh A');
    const deptMgrB = await person('deptmgrb', 'Truong Phong Kinh Doanh B');
    const repA = await person('repa', 'Nguyen Van Sales A');
    const repB = await person('repb', 'Tran Thi Sales B');
    const viewer = await person('viewer', 'Nguoi Xem 39C');

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'member'),
              ($1, $6, 'member'),
              ($1, $7, 'viewer')`,
      [orgId, admin, deptMgrA, deptMgrB, repA, repB, viewer],
    );

    const deptA = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Nam',
      code: 'KD-MN',
      payFunction: 'sales',
    });
    const deptB = await exec<HrDepartmentWritten>(owner, 'hr.department.add', {
      name: 'Kinh doanh Mien Bac',
      code: 'KD-MB',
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

    const empA = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId: leDefault,
      displayName: 'Nguyen Van Sales A',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empAId = empA.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empAId, userId: repA });

    const empB = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId: leDefault,
      displayName: 'Tran Thi Sales B',
      departmentId: deptB.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '18000000',
        region: 'I',
      },
    });
    const empBId = empB.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBId, userId: repB });

    const empOwner = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      legalEntityId: leDefault,
      displayName: 'Chu Doanh Nghiep 39C',
      departmentId: deptA.departmentId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '30000000',
        region: 'I',
      },
    });
    const empOwnerId = empOwner.employeeId as string;
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empOwnerId, userId: owner });

    return {
      orgId,
      leDefault,
      owner,
      admin,
      deptMgrA,
      deptMgrB,
      repA,
      repB,
      viewer,
      deptAId: deptA.departmentId,
      deptBId: deptB.departmentId,
      empAId,
      empBId,
      empOwnerId,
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

  it('1. enforces cross-org, legal-entity le_scope, sealed mcp/member_vy RLS, DELETE false, pg_proc hardening, and org_purge isolation', async () => {
    const orgA = await setupOrg('rls-a');
    const orgB = await setupOrg('rls-b');

    const { id: leAOther } = await orgA.exec<LegalEntity>(orgA.owner, 'kernel.legal_entity.create', {
      name: 'Chi Nhanh Phap Nhan 2',
      kind: 'branch',
      taxCode: null,
      parentId: orgA.leDefault,
    });

    const planA = await orgA.exec<HrCommissionPlanActionResult>(
      orgA.owner,
      'hr.commission.plan.upsert',
      {
        legalEntityId: orgA.leDefault,
        name: 'Chinh sach Org A',
        presetKind: 'flat_rate',
        flatRatePct: '4',
      },
    );
    const lineA = await orgA.exec<HrCommissionStatementActionResult>(
      orgA.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgA.empAId,
        planId: planA.planId,
        grossRevenueVnd: '40000000',
      },
    );
    await orgA.exec(orgA.admin, 'hr.commission.statement.approve', { lineId: lineA.lineId });
    const clawbackA = await orgA.exec<HrCommissionStatementActionResult>(
      orgA.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgA.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: lineA.lineId,
        refundRatioPct: '50',
      },
    );

    const planB = await orgB.exec<HrCommissionPlanActionResult>(
      orgB.owner,
      'hr.commission.plan.upsert',
      {
        legalEntityId: orgB.leDefault,
        name: 'Chinh sach Org B',
        presetKind: 'flat_rate',
        flatRatePct: '3',
      },
    );
    const lineB = await orgB.exec<HrCommissionStatementActionResult>(
      orgB.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: orgB.empAId,
        planId: planB.planId,
        grossRevenueVnd: '20000000',
      },
    );

    // Cross-org isolation: Org B owner sees 0 Org A rows
    await withTenantCtx(
      { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE id = $1`, [planA.planId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE id = $1`, [lineA.lineId]);
        expect(plans.rows).toHaveLength(0);
        expect(lines.rows).toHaveLength(0);
      },
    );

    // Legal-entity le_scope isolation: owner scoped to leAOther sees 0 leDefault rows
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: [leAOther], flags: [] },
      async (client) => {
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE id = $1`, [planA.planId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE id = $1`, [lineA.lineId]);
        expect(plans.rows).toHaveLength(0);
        expect(lines.rows).toHaveLength(0);
      },
    );

    // Sealed mcp_* and member_vy contexts read 0 rows from both tables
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
        const plans = await client.query(`SELECT id FROM ludy_hr.commission_plan WHERE org_id = $1`, [orgA.orgId]);
        const lines = await client.query(`SELECT id FROM ludy_hr.commission_statement_line WHERE org_id = $1`, [orgA.orgId]);
        expect(plans.rows, `${label} plans`).toHaveLength(0);
        expect(lines.rows, `${label} lines`).toHaveLength(0);
      });
    }

    // Direct SQL DELETE is denied on both tables even for owner
    await withTenantCtx(
      { v: 1, org: orgA.orgId, actor: 'user', user: orgA.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.commission_plan WHERE org_id = $1`,
          [orgA.orgId],
          { code: '42501' },
          'commission_plan DELETE denied',
        );
        await expectSqlRejects(
          client,
          `DELETE FROM ludy_hr.commission_statement_line WHERE org_id = $1`,
          [orgA.orgId],
          { code: '42501' },
          'commission_statement_line DELETE denied',
        );
      },
    );

    // pg_proc hardening: all 5 trigger functions pin search_path = pg_catalog, pg_temp and revoke EXECUTE
    const guardProcs = [
      'commission_employee_unlink_guard',
      'commission_plan_delete_guard',
      'commission_plan_write_guard',
      'commission_statement_line_delete_guard',
      'commission_statement_line_write_guard',
    ];
    const fnRows = await adminPool.query<{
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
        WHERE n.nspname = 'ludy_hr'
          AND p.proname = ANY($1::text[])
        ORDER BY p.proname`,
      [guardProcs, dbIds.role('tenant'), dbIds.role('app'), dbIds.role('worker')],
    );
    expect(fnRows.rows.map((r) => r.proname)).toEqual(guardProcs);
    for (const fn of fnRows.rows) {
      expect(fn.proconfig ?? [], `${fn.proname} search_path`).toContain('search_path=pg_catalog, pg_temp');
      expect(fn.public_exec, `${fn.proname} PUBLIC execute revoked`).toBe(false);
      expect(fn.tenant_exec, `${fn.proname} tenant execute revoked`).toBe(false);
      expect(fn.app_exec, `${fn.proname} app execute revoked`).toBe(false);
      expect(fn.worker_exec, `${fn.proname} worker execute revoked`).toBe(false);
    }

    // org_purge(Org A) cleans up both tables (including self-FK clawback) and leaves Org B intact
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

    const purged = await purgeOrg(workerRt, 30, { ref: orgA.orgId, reason: 'Stage 39C-1 invariant purge check' });
    expect(purged.kind).toBe('purged');
    expect(clawbackA.lineId).toBeTruthy();

    for (const tbl of ['ludy_hr.commission_statement_line', 'ludy_hr.commission_plan']) {
      const leftA = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgA.orgId])
      ).rows[0]?.c;
      const leftB = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [orgB.orgId])
      ).rows[0]?.c;
      expect(leftA, `${tbl} orgA`).toBe('0');
      expect(leftB, `${tbl} orgB`).toBe('1');
    }
    expect(lineB.lineId).toBeTruthy();
  });

  it('2. enforces anti-duplicate partial unique indexes, approved amount immutability, frozen/wrong-month sync refusal, and single-shot sync immutability', async () => {
    const o = await setupOrg('imm');
    const plan = await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach co dinh 4%',
      presetKind: 'flat_rate',
      flatRatePct: '4',
    });

    const orderId = randomUUID();
    const crmLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-10', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-INV-9001', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', $8, now(), $9
       )`,
      [o.orgId, crmLineId, o.leDefault, o.empAId, plan.planId, o.deptAId, orderId, o.admin, o.owner],
    );

    const cb = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        lineKind: 'clawback',
        clawbackOfLineId: crmLineId,
        refundRatioPct: '25',
      },
    );
    expect(cb.commissionAmountVnd).toBe('-500000.00');

    // Seed a second approved line for 2026-09 to test single-shot sync onto a matching draft run
    // while keeping 2026-10 for the same-month frozen-run refusal check.
    const syncableLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-09', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-INV-9000', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', $8, now(), $9
       )`,
      [o.orgId, syncableLineId, o.leDefault, o.empAId, plan.planId, o.deptAId, randomUUID(), o.admin, o.owner],
    );

    const draftRunId = randomUUID();
    const wrongMonthDraftRunId = randomUUID();
    const frozenRunId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_run (org_id, id, legal_entity_id, month, status, working_days, approved_by, approved_at)
       VALUES ($1, $2, $3, '2026-09', 'draft', 22, NULL, NULL),
              ($1, $4, $3, '2026-11', 'draft', 22, NULL, NULL),
              ($1, $5, $3, '2026-10', 'draft', 22, NULL, NULL)`,
      [o.orgId, draftRunId, o.leDefault, wrongMonthDraftRunId, frozenRunId],
    );
    await adminPool.query(
      `UPDATE ludy_hr.payroll_run
          SET status = 'approved', approved_by = $3, approved_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, frozenRunId, o.owner],
    );

    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        // Duplicate active order line blocked by partial unique index
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.commission_statement_line (
             org_id, legal_entity_id, period_month, employee_id, line_kind, source_kind,
             source_order_id, settlement_state, split_pct, eligible_revenue_vnd,
             effective_rate_pct, commission_amount_vnd, status, created_by
           ) VALUES (
             $1, $2, '2026-10', $3, 'commission', 'crm_sales_order',
             $4, 'paid', 100.000, 50000000.00, 4.000, 2000000.00, 'draft', $5
           )`,
          [o.orgId, o.leDefault, o.empAId, orderId, o.owner],
          { code: '23505' },
          'duplicate active order line',
        );

        // Duplicate active clawback on same source line blocked by partial unique index
        await expectSqlRejects(
          client,
          `INSERT INTO ludy_hr.commission_statement_line (
             org_id, legal_entity_id, period_month, employee_id, line_kind, source_kind,
             clawback_of_line_id, settlement_state, split_pct, eligible_revenue_vnd,
             effective_rate_pct, commission_amount_vnd, status, created_by
           ) VALUES (
             $1, $2, '2026-10', $3, 'clawback', 'manual_batch',
             $4, 'manual', 100.000, 0, 4.000, -100000.00, 'draft', $5
           )`,
          [o.orgId, o.leDefault, o.empAId, crmLineId, o.owner],
          { code: '23505' },
          'duplicate active clawback',
        );

        // Cannot sync onto same-month frozen (approved) run or wrong-month draft run
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [frozenRunId, o.orgId, crmLineId],
          { message: /HR_RUN_NOT_DRAFT/ },
          'frozen run sync blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [wrongMonthDraftRunId, o.orgId, crmLineId],
          { message: /HR_RUN_NOT_DRAFT/ },
          'wrong-month run sync blocked',
        );

        // Single-shot sync onto matching-month draft run succeeds, then re-sync & amount edits fail forever
        await client.query(
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now()
            WHERE org_id = $2 AND id = $3`,
          [draftRunId, o.orgId, syncableLineId],
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET payroll_run_id = $1, synced_at = now() + interval '1 second'
            WHERE org_id = $2 AND id = $3`,
          [draftRunId, o.orgId, syncableLineId],
          { message: /HR_COMMISSION_SYNC_IMMUTABLE/ },
          're-sync blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET commission_amount_vnd = '9999999'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, syncableLineId],
          { message: /HR_COMMISSION_APPROVED_IMMUTABLE/ },
          'approved amount mutation blocked',
        );
      },
    );
  });

  it('3. enforces anti-self-approval/self-cancel vs sole-owner OPC, L1 department scoping with zero salary exposure, and zero raw VND/PII in audit_event', async () => {
    const o = await setupOrg('authz');

    // Beneficiary owner cannot unilaterally self-unlink BEFORE any draft line exists in a multi-approver org
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 403, code: 'HR_COMMISSION_SELF_UNLINK_FORBIDDEN' });

    // Line belonging to owner (beneficiary in a multi-approver org)
    const ownerLine = await o.exec<HrCommissionStatementActionResult>(
      o.admin,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-11',
        employeeId: o.empOwnerId,
        sourceOrderNumber: 'SO-SECRET-39C',
        grossRevenueVnd: '50000000',
        note: 'Ghi chu nhay cam 39C',
      },
    );

    // Beneficiary owner cannot self-approve, self-reject, or self-cancel via Runtime
    await expect(
      o.exec(o.owner, 'hr.commission.statement.approve', { lineId: ownerLine.lineId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.owner, 'hr.commission.statement.reject', { lineId: ownerLine.lineId, decisionNote: 'Tu tu choi' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.owner, 'hr.commission.statement.cancel', { lineId: ownerLine.lineId }),
    ).rejects.toMatchObject({ status: 403 });

    // Neither owner nor admin can unlink payroll_employee.user_id while a draft commission line exists
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });
    await expect(
      o.exec(o.admin, 'hr.payroll.employee.link_member', { employeeId: o.empOwnerId, userId: null }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    // An admin who approved a commission line for an unlinked employee cannot later link themselves to that employee
    const empUnlinked = await o.exec<HrWritten>(o.owner, 'hr.payroll.employee.add', {
      legalEntityId: o.leDefault,
      displayName: 'Nhan Vien Chua Lien Ket 39C',
      departmentId: o.deptAId,
      employment: {
        effectiveFrom: '2026-01-01',
        contractType: 'indefinite',
        baseWage: '15000000',
        region: 'I',
      },
    });
    const empUnlinkedId = empUnlinked.employeeId as string;
    const unlinkedLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: empUnlinkedId, grossRevenueVnd: '10000000' },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', { lineId: unlinkedLine.lineId });
    await expect(
      o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId: empUnlinkedId, userId: o.admin }),
    ).rejects.toMatchObject({ status: 409, code: 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' });

    // Direct SQL trigger also blocks beneficiary self-approve, self-cancel, and draft-time unlink
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.payroll_employee
              SET user_id = NULL
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, o.empOwnerId],
          { message: /HR_COMMISSION_DRAFT_BLOCKS_UNLINK/ },
          'SQL unlink blocked while draft commission line exists',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET status = 'approved', reviewed_by = $3, reviewed_at = now()
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, ownerLine.lineId, o.owner],
          { message: /HR_COMMISSION_SELF_APPROVAL_FORBIDDEN/ },
          'SQL self-approve blocked',
        );
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET status = 'cancelled'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, ownerLine.lineId],
          { message: /HR_COMMISSION_SELF_APPROVAL_FORBIDDEN/ },
          'SQL self-cancel blocked',
        );
      },
    );

    // Sole-owner 1-person OPC IS allowed to self-approve and self-cancel
    const opc = await setupOrg('opc', { soleOwnerOpc: true });
    const opcApproveLine = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: opc.empOwnerId, grossRevenueVnd: '30000000' },
    );
    const opcApproved = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.approve',
      { lineId: opcApproveLine.lineId },
    );
    expect(opcApproved.status).toBe('approved');
    expect(opcApproved.selfApproved).toBe(true);

    const opcCancelLine = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: opc.empOwnerId, grossRevenueVnd: '10000000' },
    );
    const opcCancelled = await opc.exec<HrCommissionStatementActionResult>(
      opc.owner,
      'hr.commission.statement.cancel',
      { lineId: opcCancelLine.lineId },
    );
    expect(opcCancelled.status).toBe('cancelled');

    // L1 department manager scoping + strict salary isolation
    const lineA = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: o.empAId, grossRevenueVnd: '20000000' },
    );
    const lineB = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: o.empBId, grossRevenueVnd: '25000000' },
    );

    const mgrAList = await o.query<HrCommissionStatementListResult>(
      o.deptMgrA,
      'hr.commission.statement.list',
      { periodMonth: '2026-11' },
    );
    const mgrAIds = mgrAList.items.map((i) => i.id);
    expect(mgrAIds).toContain(lineA.lineId);
    expect(mgrAIds).not.toContain(lineB.lineId);

    // Single-owner org WITH another eligible L1 department manager must NOT allow owner self-approval
    const singleOwnerWithL1 = await setupOrg('owner-l1', { soleOwnerOpc: true });
    const l1Mgr = await upsertIdentity(createDb(appPool), {
      issuer: 'hr39c1-inv',
      subject: `l1mgr-${randomUUID().slice(0, 8)}`,
      email: `l1mgr-${randomUUID().slice(0, 8)}@hr39c1-inv.test`,
      name: 'Truong Phong L1 Doc Lap',
    });
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [singleOwnerWithL1.orgId, l1Mgr],
    );
    const salesDept = await singleOwnerWithL1.exec<HrDepartmentWritten>(
      singleOwnerWithL1.owner,
      'hr.department.add',
      { name: 'Phong Sales L1', code: 'SALES-L1', payFunction: 'sales' },
    );
    await singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.department.set_manager', {
      departmentId: salesDept.departmentId,
      managerUserId: l1Mgr,
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee SET department_id = $3, updated_at = now() WHERE org_id = $1 AND id = $2`,
      [singleOwnerWithL1.orgId, singleOwnerWithL1.empOwnerId, salesDept.departmentId],
    );
    const ownerWithL1Line = await singleOwnerWithL1.exec<HrCommissionStatementActionResult>(
      singleOwnerWithL1.owner,
      'hr.commission.statement.create_manual',
      { periodMonth: '2026-11', employeeId: singleOwnerWithL1.empOwnerId, grossRevenueVnd: '20000000' },
    );
    await expect(
      singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.commission.statement.approve', {
        lineId: ownerWithL1Line.lineId,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      singleOwnerWithL1.exec(singleOwnerWithL1.owner, 'hr.commission.statement.cancel', {
        lineId: ownerWithL1Line.lineId,
      }),
    ).rejects.toMatchObject({ status: 403 });
    const l1Approved = await singleOwnerWithL1.exec<HrCommissionStatementActionResult>(
      l1Mgr,
      'hr.commission.statement.approve',
      { lineId: ownerWithL1Line.lineId },
    );
    expect(l1Approved.status).toBe('approved');

    // Dept A manager cannot see or approve Dept B's line (RLS hides it cleanly -> 404)
    await expect(
      o.exec(o.deptMgrA, 'hr.commission.statement.approve', { lineId: lineB.lineId }),
    ).rejects.toMatchObject({ status: 404, code: 'HR_COMMISSION_LINE_NOT_FOUND' });

    // Strict salary isolation: Dept A manager reads 0 rows from payroll_employment and payroll_line
    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.deptMgrA, role: 'member', le_scope: ['*'], flags: [] },
      async (client) => {
        const employments = await client.query(`SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1`, [o.orgId]);
        const payLines = await client.query(`SELECT id FROM ludy_hr.payroll_line WHERE org_id = $1`, [o.orgId]);
        expect(employments.rows).toHaveLength(0);
        expect(payLines.rows).toHaveLength(0);
      },
    );

    // audit_event carries zero raw VND amounts or free-text PII notes
    const auditRows = await adminPool.query<{ detail: string }>(
      `SELECT detail::text AS detail
         FROM ludy_kernel.audit_event
        WHERE org_id = $1
          AND command LIKE 'hr.commission.%'`,
      [o.orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThan(0);
    for (const r of auditRows.rows) {
      expect(r.detail).not.toContain('50000000');
      expect(r.detail).not.toContain('1500000');
      expect(r.detail).not.toContain('SO-SECRET-39C');
      expect(r.detail).not.toContain('Ghi chu nhay cam 39C');
    }
  });

  it('4. enforces PDPL erasure redaction, accounting preservation, and post-erasure write refusal', async () => {
    const o = await setupOrg('pdpl');
    const empPlan = await o.exec<HrCommissionPlanActionResult>(o.owner, 'hr.commission.plan.upsert', {
      name: 'Chinh sach rieng PDPL',
      presetKind: 'flat_rate',
      flatRatePct: '4',
      employeeId: o.empAId,
      note: 'Ghi chu nhay cam PDPL plan',
    });
    const approvedLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: 'MANUAL-PDPL-01',
        grossRevenueVnd: '25000000',
        note: 'Ghi chu dong da duyet',
      },
    );
    await o.exec(o.admin, 'hr.commission.statement.approve', {
      lineId: approvedLine.lineId,
      decisionNote: 'Ly do duyet PDPL',
    });
    const draftLine = await o.exec<HrCommissionStatementActionResult>(
      o.owner,
      'hr.commission.statement.create_manual',
      {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        sourceOrderNumber: 'MANUAL-PDPL-02',
        grossRevenueVnd: '10000000',
        note: 'Ghi chu dong nhap',
      },
    );

    const crmLineId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.commission_statement_line (
         org_id, id, legal_entity_id, period_month, employee_id, plan_id, department_id,
         line_kind, source_kind, source_order_id, source_order_number, settlement_state,
         split_pct, eligible_revenue_vnd, effective_rate_pct, commission_amount_vnd,
         status, note, decision_note, reviewed_by, reviewed_at, created_by
       ) VALUES (
         $1, $2, $3, '2026-10', $4, $5, $6,
         'commission', 'crm_sales_order', $7, 'SO-CRM-PDPL-1', 'paid',
         100.000, 50000000.00, 4.000, 2000000.00,
         'approved', 'Note CRM PDPL', 'Decision CRM PDPL', $8, now(), $9
       )`,
      [o.orgId, crmLineId, o.leDefault, o.empAId, empPlan.planId, o.deptAId, randomUUID(), o.admin, o.owner],
    );

    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: o.empAId, endedOn: '2026-10-20' });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET ended_on = ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date,
              updated_at = now()
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.empAId],
    );
    await o.exec(o.owner, 'hr.payroll.employee.erase', { employeeId: o.empAId });

    const planAfter = await adminPool.query<{ active: boolean; note: string | null }>(
      `SELECT active, note FROM ludy_hr.commission_plan WHERE org_id = $1 AND id = $2`,
      [o.orgId, empPlan.planId],
    );
    expect(planAfter.rows[0]).toEqual({ active: false, note: null });

    const linesAfter = await adminPool.query<{
      id: string;
      status: string;
      source_order_number: string | null;
      commission_amount_vnd: string;
      note: string | null;
      decision_note: string | null;
    }>(
      `SELECT id, status, source_order_number, commission_amount_vnd::text, note, decision_note
         FROM ludy_hr.commission_statement_line
        WHERE org_id = $1 AND employee_id = $2`,
      [o.orgId, o.empAId],
    );
    const byId = new Map(linesAfter.rows.map((r) => [r.id, r]));
    expect(byId.get(approvedLine.lineId)).toEqual({
      id: approvedLine.lineId,
      status: 'approved',
      source_order_number: null,
      commission_amount_vnd: '1000000.00',
      note: null,
      decision_note: null,
    });
    expect(byId.get(draftLine.lineId)).toEqual({
      id: draftLine.lineId,
      status: 'cancelled',
      source_order_number: null,
      commission_amount_vnd: '400000.00',
      note: null,
      decision_note: null,
    });
    expect(byId.get(crmLineId)).toEqual({
      id: crmLineId,
      status: 'approved',
      source_order_number: 'SO-CRM-PDPL-1',
      commission_amount_vnd: '2000000.00',
      note: null,
      decision_note: null,
    });

    // Post-erasure writes are refused both via Runtime and via direct SQL trigger
    await expect(
      o.exec(o.owner, 'hr.commission.statement.create_manual', {
        periodMonth: '2026-10',
        employeeId: o.empAId,
        grossRevenueVnd: '10000000',
      }),
    ).rejects.toMatchObject({ status: 409 });

    await withTenantCtx(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      async (client) => {
        await expectSqlRejects(
          client,
          `UPDATE ludy_hr.commission_statement_line
              SET note = 'Re-injected PII after erase'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, approvedLine.lineId],
          { message: /HR_COMMISSION_ERASE_IMMUTABLE/ },
          'post-erasure direct SQL write blocked',
        );
      },
    );
  });
});
