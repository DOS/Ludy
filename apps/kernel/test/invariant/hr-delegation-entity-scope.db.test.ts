// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #9245):
// Fail-closed legal-entity boundary enforcement for operational HR L1 approval delegations
// (scope = 'hr_operational') keyed strictly by (org_id, delegator_user_id, legal_entity_id):
// - pg_proc hardening & EXECUTE ACL matrix for ludy_hr.is_active_operational_l1_delegate(uuid, uuid)
//   and ludy_hr.lock_active_department_l1_actor(uuid, uuid)
// - Direct SQL fail-closed checks across cross-entity, cross-org, restricted ctx_le_scope,
//   unlinked multi-delegator, entity-mismatched delegation, system, mcp_tool, and member_vy contexts
// - RLS enforcement on ludy_hr.department (hr_department_select), ludy_hr.leave_request
//   (hr_leave_request_select), and ludy_hr.approval_delegation (approval_delegation_insert)
// - Runtime & self-helpers.ts boundaries (hr.approvals.delegation.create, hr.approvals.inbox,
//   hr.team.manager_console.read, hr.leave_request.approve_l1, hr.approvals.batch_decide, and
//   direct assertL1Authority on a readable department row).
// Keep this directory self-contained: import only fixtures in test/invariant/ and workspace packages under test.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  type HrApprovalsBatchDecideResult,
  type HrApprovalsInboxResult,
  type HrApprovalDelegationView,
  type HrDepartmentWritten,
  type HrSelfLeaveSubmitResult,
  type HrTeamManagerConsoleResult,
  type HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  type Actor,
} from '@ludy/kernel-runtime';
import { assertL1Authority, hrCommands, hrQueries } from '@ludy/mod-hr';
import { contextToken } from './fixtures/context-token.ts';
import { resolveDbIdentifiers, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addDaysIso(baseIso: string, deltaDays: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  return dt.toISOString().slice(0, 10);
}

suite('invariant: HR hr_operational delegation legal-entity boundaries (#9245)', () => {
  const dbName = `ludy_inv_hr9245_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let rt: Runtime;
  let dbIds: DbIdentifiers;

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

  async function setupOrg(label: string) {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'hr9245-inv',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr9245.test`,
        name,
      });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrA = await person('mgra', 'Truong Phong A');
    const mgrB = await person('mgrb', 'Truong Phong B');
    const crossDelegate = await person('xdel', 'Uy Quyen Cheo Phong');
    const sameDeptDelegate = await person('sdel', 'Uy Quyen Cung Phong');
    const unlinkedDelegate = await person('udel', 'Uy Quyen Chua Lien Ket');
    const endedDelegate = await person('edel', 'Nhan Su Da Nghi');
    const staffA1 = await person('staffa1', 'Nhan Vien Entity A');
    const staffB1 = await person('staffb1', 'Nhan Vien Entity B');
    const staffB2 = await person('staffb2', 'Nhan Vien Entity B Khac');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Inv #9245 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'),
              ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'member'), ($1, $9, 'member'),
              ($1, $10, 'member'), ($1, $11, 'member'), ($1, $12, 'viewer')`,
      [
        orgId,
        admin,
        mgrA,
        mgrB,
        crossDelegate,
        sameDeptDelegate,
        unlinkedDelegate,
        endedDelegate,
        staffA1,
        staffB1,
        staffB2,
        viewer,
      ],
    );

    const exec = <O>(userId: string, command: string, input: unknown, actor: Actor = asUser(userId)) =>
      rt.execute<O>(command, input, { actor, orgId, idempotencyKey: randomUUID() });
    const query = <O>(userId: string, q: string, input: unknown) =>
      rt.query<O>(q, input, { actor: asUser(userId), orgId });

    return {
      orgId,
      owner,
      admin,
      mgrA,
      mgrB,
      crossDelegate,
      sameDeptDelegate,
      unlinkedDelegate,
      endedDelegate,
      staffA1,
      staffB1,
      staffB2,
      viewer,
      exec,
      query,
    };
  }

  async function withTenantContext<T>(
    ctxObj: Record<string, unknown>,
    fn: (c: pg.ClientBase) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let failed = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
      await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
      const out = await fn(client);
      await client.query('ROLLBACK');
      return out;
    } catch (err) {
      failed = true;
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release(failed);
    }
  }

  beforeAll(async () => {
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    dbIds = await resolveDbIdentifiers(adminUrl);

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: null,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('hardens delegate SQL definers and isolates SQL RLS, L1 guards, and delegation creation strictly by (delegator_user_id, legal_entity_id)', async () => {
    const hrSchema = dbIds.schema('hr');
    for (const fnSig of [
      `${hrSchema}.is_active_operational_l1_delegate(uuid,uuid)`,
      `${hrSchema}.lock_active_department_l1_actor(uuid,uuid)`,
    ]) {
      const fnProc = (
        await adminPool.query<{
          prosecdef: boolean;
          proconfig: string[] | null;
          result_type: string;
          pub_exec: boolean;
          auth_reader_exec: boolean;
          prober_exec: boolean;
          reporter_exec: boolean;
          tenant_exec: boolean;
          app_exec: boolean;
          worker_exec: boolean;
        }>(
          `SELECT p.prosecdef,
                  p.proconfig,
                  pg_catalog.pg_get_function_result(p.oid) AS result_type,
                  pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                  pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE') AS auth_reader_exec,
                  pg_catalog.has_function_privilege($3, p.oid, 'EXECUTE') AS prober_exec,
                  pg_catalog.has_function_privilege($4, p.oid, 'EXECUTE') AS reporter_exec,
                  pg_catalog.has_function_privilege($5, p.oid, 'EXECUTE') AS tenant_exec,
                  pg_catalog.has_function_privilege($6, p.oid, 'EXECUTE') AS app_exec,
                  pg_catalog.has_function_privilege($7, p.oid, 'EXECUTE') AS worker_exec
             FROM pg_catalog.pg_proc p
            WHERE p.oid = $1::pg_catalog.regprocedure`,
          [
            fnSig,
            dbIds.role('auth_reader'),
            dbIds.role('prober'),
            dbIds.role('reporter'),
            dbIds.role('tenant'),
            dbIds.role('app'),
            dbIds.role('worker'),
          ],
        )
      ).rows[0];
      expect(fnProc).toEqual({
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        result_type: 'boolean',
        pub_exec: false,
        auth_reader_exec: false,
        prober_exec: false,
        reporter_exec: false,
        tenant_exec: true,
        app_exec: true,
        worker_exec: true,
      });

      const directAcl = await adminPool.query<{ grantee: string; grantable: boolean }>(
        `SELECT COALESCE(r.rolname, 'PUBLIC') AS grantee, a.is_grantable AS grantable
           FROM pg_catalog.pg_proc p
           CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
           LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
          WHERE p.oid = pg_catalog.to_regprocedure($1::text)::oid
            AND a.privilege_type = 'EXECUTE'
            AND a.grantee <> p.proowner
          ORDER BY 1`,
        [fnSig],
      );
      expect(directAcl.rows.map((r) => [r.grantee, r.grantable])).toEqual([[dbIds.role('tenant'), false]]);
    }

    const o = await setupOrg('main');
    const org2 = await setupOrg('other');
    const todayVn = vietnamToday(new Date());
    const tomorrowVn = addDaysIso(todayVn, 1);
    const hireYear = Number(todayVn.slice(0, 4)) - 1;

    const leA = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
        [o.orgId],
      )
    ).rows[0]!.id;
    const branch = await o.exec<{ id: string }>(o.owner, 'kernel.legal_entity.create', {
      name: 'Chi nhanh Mien Nam',
      kind: 'branch',
      taxCode: null,
      parentId: leA,
    });
    const leB = branch.id;

    const deptEntityA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leA,
      name: 'Phong A',
      code: 'DEPT_A',
      payFunction: 'sales',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptEntityA.departmentId,
      managerUserId: o.mgrA,
    });

    const deptOtherA = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leA,
      name: 'Phong Khac A',
      code: 'OTH_A',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptOtherA.departmentId,
      managerUserId: o.mgrB,
    });

    const deptEntityB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leB,
      name: 'Phong B',
      code: 'DEPT_B',
      payFunction: 'admin',
    });
    const deptOtherB = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      legalEntityId: leB,
      name: 'Phong Khac B',
      code: 'OTH_B',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptOtherB.departmentId,
      managerUserId: o.owner,
    });

    const addEntityEmp = async (
      displayName: string,
      userId: string,
      departmentId: string,
      legalEntityId: string,
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          departmentId,
          legalEntityId,
          employment: {
            effectiveFrom: `${hireYear}-01-01`,
            contractType: 'indefinite',
            region: 'I',
            baseWage: '15000000',
            payFunction: 'admin',
          },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId!;
    };

    await addEntityEmp('Nhan Vien A1', o.staffA1, deptEntityA.departmentId, leA);
    await addEntityEmp('Uy Quyen Cung Phong A', o.sameDeptDelegate, deptEntityA.departmentId, leA);
    await addEntityEmp('Uy Quyen Cheo Phong A', o.crossDelegate, deptOtherA.departmentId, leA);
    const empEnded = await addEntityEmp('Nhan Su Da Nghi A', o.endedDelegate, deptOtherA.departmentId, leA);
    await o.exec(o.owner, 'hr.payroll.employee.end', { employeeId: empEnded, endedOn: todayVn }, asMfa(o.owner));
    const empB1 = await addEntityEmp('Nhan Vien B1', o.staffB1, deptEntityB.departmentId, leB);
    await addEntityEmp('Nhan Vien B2', o.staffB2, deptEntityB.departmentId, leB);
    await addEntityEmp('Chu Doanh Nghiep B', o.owner, deptOtherB.departmentId, leB);

    const leaveA = await o.exec<HrSelfLeaveSubmitResult>(o.staffA1, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Don Entity A',
    });
    expect(leaveA.status).toBe('pending_l1');

    // Create active hr_operational delegations from mgrA strictly in Entity A before mgrA is also
    // assigned as manager of deptEntityB.
    const delCrossA = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.crossDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity A cross-dept',
    });
    const delSameDeptA = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.sameDeptDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity A same-dept',
    });
    const delUnlinkedA = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.unlinkedDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity A unlinked',
    });
    const delEndedA = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.endedDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity A ended',
    });
    const delStaffB2A = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      delegateUserId: o.staffB2,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity A for staffB2 in Entity B',
    });
    expect(
      [delCrossA, delSameDeptA, delUnlinkedA, delEndedA, delStaffB2A].every((d) => d.legalEntityId === leA),
    ).toBe(true);

    // Assign mgrA as manager of deptEntityB (in Entity B) and submit leaveB.
    await o.exec(o.owner, 'hr.department.set_manager', {
      departmentId: deptEntityB.departmentId,
      managerUserId: o.mgrA,
    });
    const leaveB = await o.exec<HrSelfLeaveSubmitResult>(o.staffB1, 'hr.self.leave.request_submit', {
      startOn: todayVn,
      endOn: todayVn,
      kind: 'unpaid_leave',
      days: '1',
      reason: 'Don Entity B',
    });
    expect(leaveB.status).toBe('pending_l1');

    // 1. Direct SQL fail-closed checks under ludy_tenant for is_active_operational_l1_delegate,
    // lock_active_department_l1_actor, hr_department_select, and hr_leave_request_select.
    const crossSql = await withTenantContext(
      { v: 1, org: o.orgId, actor: 'user', user: o.crossDelegate, role: 'member', le_scope: ['*'], flags: [] },
      async (c) => {
        const fnRes = (
          await c.query<{
            allow_a: boolean;
            allow_b: boolean;
            lock_a: boolean;
            lock_b: boolean;
          }>(
            `SELECT
               ludy_hr.is_active_operational_l1_delegate($1::uuid, $2::uuid) AS allow_a,
               ludy_hr.is_active_operational_l1_delegate($1::uuid, $3::uuid) AS allow_b,
               ludy_hr.lock_active_department_l1_actor($1::uuid, $2::uuid) AS lock_a,
               ludy_hr.lock_active_department_l1_actor($1::uuid, $3::uuid) AS lock_b`,
            [o.orgId, deptEntityA.departmentId, deptEntityB.departmentId],
          )
        ).rows[0]!;
        const visibleDepts = (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_hr.department WHERE org_id = $1 ORDER BY id`,
            [o.orgId],
          )
        ).rows.map((r) => r.id);
        const visibleLeaves = (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_hr.leave_request WHERE org_id = $1 ORDER BY id`,
            [o.orgId],
          )
        ).rows.map((r) => r.id);
        return { fnRes, visibleDepts, visibleLeaves };
      },
    );
    expect(crossSql.fnRes).toEqual({
      allow_a: true,
      allow_b: false,
      lock_a: true,
      lock_b: false,
    });
    expect(crossSql.visibleDepts).toEqual(
      [deptEntityA.departmentId, deptOtherA.departmentId].sort(),
    );
    expect(crossSql.visibleLeaves).toEqual([leaveA.requestId]);

    // Restricted le_scope ([leB]) refuses Entity A access even with an active Entity A delegation.
    const leScopedSql = await withTenantContext(
      { v: 1, org: o.orgId, actor: 'user', user: o.crossDelegate, role: 'member', le_scope: [leB], flags: [] },
      async (c) =>
        (
          await c.query<{ allow_a: boolean; allow_b: boolean; lock_a: boolean; lock_b: boolean }>(
            `SELECT
               ludy_hr.is_active_operational_l1_delegate($1::uuid, $2::uuid) AS allow_a,
               ludy_hr.is_active_operational_l1_delegate($1::uuid, $3::uuid) AS allow_b,
               ludy_hr.lock_active_department_l1_actor($1::uuid, $2::uuid) AS lock_a,
               ludy_hr.lock_active_department_l1_actor($1::uuid, $3::uuid) AS lock_b`,
            [o.orgId, deptEntityA.departmentId, deptEntityB.departmentId],
          )
        ).rows[0]!,
    );
    expect(leScopedSql).toEqual({ allow_a: false, allow_b: false, lock_a: false, lock_b: false });

    // Cross-org and non-user contexts (system, mcp_tool, member_vy) fail closed.
    for (const ctxObj of [
      { v: 1, org: org2.orgId, actor: 'user', user: org2.owner, role: 'owner', le_scope: ['*'], flags: [] },
      { v: 1, org: o.orgId, actor: 'system', user: null, role: null, le_scope: ['*'], flags: [] },
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'mcp_tool', le_scope: ['*'], flags: [] },
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'member_vy', le_scope: ['*'], flags: [] },
    ]) {
      const denied = await withTenantContext(ctxObj, async (c) =>
        (
          await c.query<{ allow_a: boolean; lock_a: boolean }>(
            `SELECT
               ludy_hr.is_active_operational_l1_delegate($1::uuid, $2::uuid) AS allow_a,
               ludy_hr.lock_active_department_l1_actor($1::uuid, $2::uuid) AS lock_a`,
            [o.orgId, deptEntityA.departmentId],
          )
        ).rows[0]!,
      );
      expect(denied).toEqual({ allow_a: false, lock_a: false });
    }

    // 2. Direct approval_delegation_insert RLS guard: member mgrB cannot INSERT a delegation for leB (unmanaged).
    await expect(
      withTenantContext(
        { v: 1, org: o.orgId, actor: 'user', user: o.mgrB, role: 'member', le_scope: ['*'], flags: [] },
        async (c) => {
          await c.query(
            `INSERT INTO ludy_hr.approval_delegation (
               org_id, legal_entity_id, delegator_user_id, delegate_user_id,
               starts_on, ends_on, scope, status, created_by
             ) VALUES ($1, $2, $3, $4, $5::date, $6::date, 'hr_operational', 'active', $3)`,
            [o.orgId, leB, o.mgrB, o.unlinkedDelegate, todayVn, tomorrowVn],
          );
        },
      ),
    ).rejects.toMatchObject({ code: '42501' });

    // 3. Runtime & self-helpers.ts TS boundaries:
    // staffB2 belongs to deptEntityB (so hr_department_select lets them read deptEntityB via is_self_department),
    // yet holds only (mgrA, leA). assertL1Authority MUST reject with 403 via isActiveOperationalDelegateForDelegator(legalEntityId = leB).
    const appDb = createDb(appPool);
    await expect(
      appDb.transaction().execute(async (trx) => {
        await sql`SELECT ludy_kernel.enter_user_context(${o.orgId}::uuid, ${contextToken(o.staffB2, o.orgId)}::text)`.execute(
          trx,
        );
        await assertL1Authority(trx, o.orgId, o.staffB2, {
          employee_id: empB1,
          department_id: deptEntityB.departmentId,
        });
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Direct L1 approve and batch_decide on leaveB stay blocked (404 HR_LEAVE_REQUEST_NOT_FOUND via RLS)
    // for every Entity A delegate and leave leaveB untouched in pending_l1.
    for (const delUser of [o.crossDelegate, o.sameDeptDelegate, o.staffB2]) {
      const inbox = await o.query<HrApprovalsInboxResult>(delUser, 'hr.approvals.inbox', {});
      expect(inbox.items.map((i) => i.id)).toEqual([leaveA.requestId]);
      await expect(
        o.exec(delUser, 'hr.leave_request.approve_l1', { requestId: leaveB.requestId }),
      ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });
      await expect(
        o.exec(delUser, 'hr.approvals.batch_decide', {
          items: [{ kind: 'leave_request', id: leaveB.requestId }],
          decision: 'approve',
        }),
      ).rejects.toMatchObject({ code: 'HR_LEAVE_REQUEST_NOT_FOUND', status: 404 });
    }
    const leaveBRow = (
      await adminPool.query<{ status: string }>(
        `SELECT status FROM ludy_hr.leave_request WHERE org_id = $1 AND id = $2`,
        [o.orgId, leaveB.requestId],
      )
    ).rows[0];
    expect(leaveBRow?.status).toBe('pending_l1');

    // Ended employee & unlinked two-delegation boundary ((mgrA, leA) + (owner, leB) while mgrA manages deptEntityB).
    const endedConsole = await o.query<HrTeamManagerConsoleResult>(
      o.endedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(endedConsole.departments.map((d) => d.id)).toEqual([deptEntityA.departmentId]);
    await expect(
      o.query(o.endedDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const delOwnerB = await o.exec<HrApprovalDelegationView>(o.owner, 'hr.approvals.delegation.create', {
      delegateUserId: o.unlinkedDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity B owner unlinked',
    });
    expect(delOwnerB.legalEntityId).toBe(leB);
    const unlinkedTwoDel = await o.query<HrTeamManagerConsoleResult>(
      o.unlinkedDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(unlinkedTwoDel.departments.map((d) => d.id).sort()).toEqual(
      [deptEntityA.departmentId, deptOtherB.departmentId].sort(),
    );
    expect(unlinkedTwoDel.departments.some((d) => d.id === deptEntityB.departmentId)).toBe(false);
    await expect(
      o.query(o.unlinkedDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityB.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Delegation creation authorization & Entity-mismatched SQL row containment.
    await expect(
      o.exec(o.mgrA, 'hr.approvals.delegation.create', {
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_LEGAL_ENTITY_REQUIRED', status: 422 });
    await expect(
      o.exec(o.mgrB, 'hr.approvals.delegation.create', {
        legalEntityId: leB,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      o.exec(o.admin, 'hr.approvals.delegation.create', {
        delegatorUserId: o.mgrB,
        legalEntityId: leB,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'HR_APPROVAL_DELEGATION_ENTITY_UNMANAGED', status: 422 });
    await expect(
      o.exec(o.viewer, 'hr.approvals.delegation.create', {
        legalEntityId: leA,
        delegateUserId: o.unlinkedDelegate,
        startsOn: todayVn,
        endsOn: tomorrowVn,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Entity-mismatched delegation inserted directly via SQL ((mgrB, leB) while mgrB manages deptOtherA in leA)
    // grants zero access to staffB1 (even when linked in leB).
    await adminPool.query(
      `INSERT INTO ludy_hr.approval_delegation (
         org_id, legal_entity_id, delegator_user_id, delegate_user_id,
         starts_on, ends_on, scope, status, created_by
       ) VALUES ($1, $2, $3, $4, $5::date, $6::date, 'hr_operational', 'active', $7)`,
      [o.orgId, leB, o.mgrB, o.staffB1, todayVn, tomorrowVn, o.owner],
    );
    const mismatchConsole = await o.query<HrTeamManagerConsoleResult>(
      o.staffB1,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(mismatchConsole.managesTeam).toBe(false);
    expect(mismatchConsole.departments).toEqual([]);
    await expect(
      o.query(o.staffB1, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptOtherA.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Dual-entity delegation for mgrA (leA + leB) & immediate revoke of leA preserves leB and blocks leA.
    const delCrossB = await o.exec<HrApprovalDelegationView>(o.mgrA, 'hr.approvals.delegation.create', {
      legalEntityId: leB,
      delegateUserId: o.crossDelegate,
      startsOn: todayVn,
      endsOn: tomorrowVn,
      note: 'Entity B cross-dept',
    });
    expect(delCrossB.legalEntityId).toBe(leB);
    await o.exec(o.mgrA, 'hr.approvals.delegation.revoke', { delegationId: delCrossA.id });
    const afterRevoke = await o.query<HrTeamManagerConsoleResult>(
      o.crossDelegate,
      'hr.team.manager_console.read',
      { asOfDate: todayVn },
    );
    expect(afterRevoke.departments.map((d) => d.id)).toEqual([deptEntityB.departmentId]);
    await expect(
      o.query(o.crossDelegate, 'hr.team.manager_console.read', {
        asOfDate: todayVn,
        departmentId: deptEntityA.departmentId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const batchB = await o.exec<HrApprovalsBatchDecideResult>(o.crossDelegate, 'hr.approvals.batch_decide', {
      items: [{ kind: 'leave_request', id: leaveB.requestId }],
      decision: 'approve',
      note: 'Duyet don Entity B sau uy quyen Entity B',
    });
    expect(batchB.processedCount).toBe(1);
    expect(batchB.results[0]).toMatchObject({
      kind: 'leave_request',
      id: leaveB.requestId,
      status: 'pending_final',
      viaDelegation: true,
    });
  }, 120_000);
});
