// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #7909 Step 1):
// Direct SQL fail-closed security boundaries & pg_proc hardening for ludy_hr.count_approved_open_slot_claims.
// Keep this directory self-contained: import only fixtures in test/invariant/ and workspace packages under test.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrDepartmentWritten,
  HrSelfShiftOpenClaimResult,
  HrShiftOpenClaimDecisionResult,
  HrShiftOpenSlotView,
  HrShiftTemplateSeedResult,
  HrWritten,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { resolveDbIdentifiers, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('invariant: ludy_hr.count_approved_open_slot_claims fail-closed boundaries (#7909)', () => {
  const dbName = `ludy_inv_hr7909_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        issuer: 'hr7909-inv',
        subject: `${label}-${role}-${tag}`,
        email: `${label}-${role}-${tag}@hr7909.test`,
        name,
      });

    const owner = await person('owner', 'Chủ Doanh Nghiệp');
    const admin = await person('admin', 'Quản Trị Nhân Sự');
    const manager = await person('manager', 'Trưởng Bộ Phận A');
    const otherMgr = await person('othermgr', 'Trưởng Bộ Phận B');
    const staffA = await person('staffa', 'Nguyễn Văn An');
    const staffB = await person('staffb', 'Trần Thị Bình');
    const staffC = await person('staffc', 'Lê Thị Cúc');
    const unlinked = await person('unlinked', 'Thành Viên Chưa Liên Kết');
    const viewer = await person('viewer', 'Người Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Inv #7909 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'),
              ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'member'), ($1, $9, 'viewer')`,
      [orgId, admin, manager, otherMgr, staffA, staffB, staffC, unlinked, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });

    return { orgId, owner, admin, manager, otherMgr, staffA, staffB, staffC, unlinked, viewer, exec };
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
    const rootPool = new pg.Client({ connectionString: ADMIN as string });
    await rootPool.connect();
    await rootPool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await rootPool.end();
  });

  it('enforces definer hardening and fails closed across tenant, role, le_scope, department, L1-delegate, and actor boundaries', async () => {
    const fnSig = `${dbIds.schema('hr')}.count_approved_open_slot_claims(uuid,uuid,uuid[])`;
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
      result_type: 'TABLE(open_slot_id uuid, approved_count integer)',
      pub_exec: false,
      auth_reader_exec: false,
      prober_exec: false,
      reporter_exec: false,
      tenant_exec: true,
      app_exec: true, // inherited via GRANT ludy_tenant TO ludy_app
      worker_exec: true, // inherited via GRANT ludy_tenant TO ludy_worker
    });

    // Direct ACL grantees: only ludy_tenant (never PUBLIC, ludy_app, ludy_worker, ludy_definer_tenant, etc.).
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

    const o = await setupOrg('main');
    const orgB = await setupOrg('other');

    const defaultEntityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`,
        [o.orgId],
      )
    ).rows[0]!.id;
    const otherEntityId = (
      await adminPool.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh phụ', 'branch', $2) RETURNING id`,
        [o.orgId, o.owner],
      )
    ).rows[0]!.id;

    const { departmentId: deptA } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Cửa hàng Quận 1',
      payFunction: 'sales',
    });
    const { departmentId: deptB } = await o.exec<HrDepartmentWritten>(o.owner, 'hr.department.add', {
      name: 'Kho Quận 7',
      payFunction: 'admin',
    });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptA, managerUserId: o.manager });
    await o.exec(o.owner, 'hr.department.set_manager', { departmentId: deptB, managerUserId: o.otherMgr });

    // Dual-role scenario: manager of deptA is ALSO an active operational L1 delegate of deptB (otherMgr -> manager).
    // Operational L1 delegation MUST NOT expose deptB open slot counts through count_approved_open_slot_claims.
    const today = (
      await adminPool.query<{ today: string }>(
        `SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today`,
      )
    ).rows[0]!.today;
    await o.exec(o.otherMgr, 'hr.approvals.delegation.create', {
      delegateUserId: o.manager,
      startsOn: today,
      endsOn: today,
    });

    const addAndLink = async (userId: string, departmentId: string, name: string) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName: name,
          departmentId,
          jobTitle: 'Nhân viên',
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '9000000' },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId!;
    };
    await addAndLink(o.staffA, deptA, 'Nguyễn Văn An');
    await addAndLink(o.staffB, deptA, 'Trần Thị Bình');
    await addAndLink(o.staffC, deptB, 'Lê Thị Cúc');

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const tplSang = seeded.templates.find((t) => t.code === 'CA_SANG')!;

    const slotDeptA = await o.exec<HrShiftOpenSlotView>(o.manager, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-10',
      departmentId: deptA,
      slotsNeeded: 2,
    });
    const slotOrgWide = await o.exec<HrShiftOpenSlotView>(o.admin, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-11',
      slotsNeeded: 2,
    });
    const slotDeptB = await o.exec<HrShiftOpenSlotView>(o.otherMgr, 'hr.shift.open_slot.create', {
      shiftTemplateId: tplSang.id,
      workDate: '2027-05-12',
      departmentId: deptB,
      slotsNeeded: 2,
    });

    const cA1 = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotDeptA.id,
    });
    const cA2 = await o.exec<HrSelfShiftOpenClaimResult>(o.staffB, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotDeptA.id,
    });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.manager, 'hr.shift.open_claim.approve', { claimId: cA1.id });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.manager, 'hr.shift.open_claim.approve', { claimId: cA2.id });

    const cOrg = await o.exec<HrSelfShiftOpenClaimResult>(o.staffA, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotOrgWide.id,
    });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.admin, 'hr.shift.open_claim.approve', { claimId: cOrg.id });

    const cB = await o.exec<HrSelfShiftOpenClaimResult>(o.staffC, 'hr.self.shift.open_claim.submit', {
      openSlotId: slotDeptB.id,
    });
    await o.exec<HrShiftOpenClaimDecisionResult>(o.otherMgr, 'hr.shift.open_claim.approve', { claimId: cB.id });

    const queryCountHelper = async (
      ctxObj: Record<string, unknown>,
      pOrgId: string,
      pEntityId: string,
      pSlotIds: string[],
    ) => {
      const client = await adminPool.connect();
      let failed = false;
      try {
        await client.query('BEGIN');
        await client.query(`SELECT ludy_kernel.ctx_write($1::jsonb)`, [JSON.stringify(ctxObj)]);
        await client.query(`SET LOCAL ROLE ${dbIds.role('tenant')}`);
        const { rows } = await client.query<{ open_slot_id: string; approved_count: number }>(
          `SELECT open_slot_id, approved_count
             FROM ludy_hr.count_approved_open_slot_claims($1::uuid, $2::uuid, $3::uuid[])`,
          [pOrgId, pEntityId, pSlotIds],
        );
        await client.query('ROLLBACK');
        return rows;
      } catch (err) {
        failed = true;
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release(failed);
      }
    };

    const allSlots = [slotDeptA.id, slotOrgWide.id, slotDeptB.id];

    // Owner/admin sees all slots in entity
    const ownerRows = await queryCountHelper(
      { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: ['*'], flags: [] },
      o.orgId,
      defaultEntityId,
      allSlots,
    );
    expect(new Map(ownerRows.map((r) => [r.open_slot_id, r.approved_count]))).toEqual(
      new Map([
        [slotDeptA.id, 2],
        [slotOrgWide.id, 1],
        [slotDeptB.id, 1],
      ]),
    );

    // DeptA staff sees deptA + org-wide, NOT deptB
    const staffARows = await queryCountHelper(
      { v: 1, org: o.orgId, actor: 'user', user: o.staffA, role: 'member', le_scope: ['*'], flags: [] },
      o.orgId,
      defaultEntityId,
      allSlots,
    );
    expect(new Map(staffARows.map((r) => [r.open_slot_id, r.approved_count]))).toEqual(
      new Map([
        [slotDeptA.id, 2],
        [slotOrgWide.id, 1],
      ]),
    );

    // Dual-role deptA manager (without payroll_employee) + active L1 delegate of deptB sees ONLY deptA,
    // and MUST NOT read org-wide slots or deptB open slot counts.
    const mgrARows = await queryCountHelper(
      { v: 1, org: o.orgId, actor: 'user', user: o.manager, role: 'member', le_scope: ['*'], flags: [] },
      o.orgId,
      defaultEntityId,
      allSlots,
    );
    expect(new Map(mgrARows.map((r) => [r.open_slot_id, r.approved_count]))).toEqual(
      new Map([[slotDeptA.id, 2]]),
    );
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.manager, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        [slotOrgWide.id],
      ),
    ).toEqual([]);

    // Cross-org p_org_id fails closed
    expect(
      await queryCountHelper(
        { v: 1, org: orgB.orgId, actor: 'user', user: orgB.owner, role: 'owner', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Unlinked member & viewer fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.unlinked, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.viewer, role: 'viewer', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Wrong or NULL-element le_scope fails closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: [otherEntityId], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', le_scope: [null], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);

    // Other-department slot IDs for dept-scoped employee & dual-role deptA manager/deptB L1-delegate fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.staffA, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        [slotDeptB.id],
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.manager, role: 'member', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        [slotDeptB.id],
      ),
    ).toEqual([]);

    // System / non-user, mcp_*, and member_vy contexts fail closed
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'system', user: null, role: null, le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'mcp_tool', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
    expect(
      await queryCountHelper(
        { v: 1, org: o.orgId, actor: 'user', user: o.owner, role: 'owner', kind: 'member_vy', le_scope: ['*'], flags: [] },
        o.orgId,
        defaultEntityId,
        allSlots,
      ),
    ).toEqual([]);
  });
});
