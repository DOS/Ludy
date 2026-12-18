// SPDX-License-Identifier: AGPL-3.0-only
// Stage 38A S38A-1 DB integration tests (#9861) on real PostgreSQL 17:
// 1. Zero-setup single-location parity when an org has zero work_location rows.
// 2. Work location CRUD (create, list, update, setManager, archive), validation, and role isolation.
// 3. Staffing target CRUD (upsert, list, archive) with branch-manager scoping.
// 4. Employee homeLocationId / allowCrossBranchShifts and geofence workLocationId wiring.
// 5. Branch-scoped roster (get, assignment upsert/delete, copy_week, publish) and cross-branch 409 conflict.
// 6. Direct SQL RLS isolation, branch-manager zero salary/wage visibility, pg_proc hardening, and org_purge.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrAttendanceLogView,
  HrEmployee,
  HrEmployeeSummary,
  HrShiftAssignmentView,
  HrShiftRosterCopyWeekResult,
  HrShiftRosterPublishResult,
  HrShiftRosterResult,
  HrShiftStaffingTargetListResult,
  HrShiftStaffingTargetView,
  HrShiftTemplateSeedResult,
  HrWorkLocationListResult,
  HrWorkLocationView,
  HrWorkplaceGeofenceListResult,
  HrWorkplaceGeofenceView,
  HrWritten,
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
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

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

suite('HR Stage 38A S38A-1 work locations, staffing targets & branch manager RLS (#9861)', () => {
  const dbName = `ludy_test_hr38a1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function withTenantUser<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'viewer',
    fn: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', $3::text,
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [orgId, userId, role],
      );
      await client.query('SET LOCAL ROLE ludy_tenant');
      const result = await fn(client);
      await client.query('ROLLBACK');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {
        broken = true;
      });
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, { issuer: 'hr38a1', subject: `${role}-${tag}`, email: `${role}-${tag}@hr38a1.test`, name });

    const owner = await person('owner', 'Chu Doanh Nghiep');
    const admin = await person('admin', 'Quan Tri Nhan Su');
    const mgrQ1 = await person('mgrq1', 'Quan Ly Chi Nhanh Q1');
    const mgrQ7 = await person('mgrq7', 'Quan Ly Chi Nhanh Q7');
    const staffA = await person('staffa', 'Nguyen Van An');
    const staffB = await person('staffb', 'Tran Thi Binh');
    const viewer = await person('viewer', 'Nguoi Xem');

    const { orgId } = await createOrg(rt, asUser(owner), `Cty Stage 38A-1 ${tag}`);
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [orgId, admin, mgrQ1, mgrQ7, staffA, staffB, viewer],
    );

    const exec = <O>(
      userId: string,
      name: string,
      input: unknown,
      actor: ReturnType<typeof asUser> | ReturnType<typeof asMfa> = asUser(userId),
    ) => rt.execute<O>(name, input, { actor, orgId });
    const query = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.query<O>(name, input, { actor: asUser(userId), orgId });

    return { orgId, owner, admin, mgrQ1, mgrQ7, staffA, staffB, viewer, exec, query };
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

  it('supports zero-setup single-location parity, work location & staffing target CRUD, branch-scoped rosters, strict branch-manager RLS, and org_purge', async () => {
    const o = await setupOrg();
    const o2 = await setupOrg();

    // 1. Zero-setup single-location parity (org has 0 work_location rows)
    const emptyLocs = await o.query<HrWorkLocationListResult>(o.owner, 'hr.workLocation.list', {});
    expect(emptyLocs.locations).toEqual([]);

    const seeded = await o.exec<HrShiftTemplateSeedResult>(o.admin, 'hr.shift.template.seed_defaults', {});
    const morningTpl = seeded.templates.find((t) => t.code === 'CA_SANG');
    const afternoonTpl = seeded.templates.find((t) => t.code === 'CA_CHIEU');
    expect(morningTpl).toBeTruthy();
    expect(afternoonTpl).toBeTruthy();

    const addEmp = async (
      displayName: string,
      userId: string,
      wage: string,
      extra: { homeLocationId?: string; allowCrossBranchShifts?: boolean } = {},
    ) => {
      const { employeeId } = await o.exec<HrWritten>(
        o.owner,
        'hr.payroll.employee.add',
        {
          displayName,
          jobTitle: 'Nhan vien cua hang',
          homeLocationId: extra.homeLocationId,
          allowCrossBranchShifts: extra.allowCrossBranchShifts,
          employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: wage },
        },
        asMfa(o.owner),
      );
      await o.exec(o.owner, 'hr.payroll.employee.link_member', { employeeId, userId }, asMfa(o.owner));
      return employeeId as string;
    };

    const empA = await addEmp('Nguyen Van An', o.staffA, '10000000');
    const empB = await addEmp('Tran Thi Binh', o.staffB, '12000000');

    // Roster works identically with zero work locations (workLocationId remains null)
    const singleAssign = await o.exec<HrShiftAssignmentView>(o.admin, 'hr.shift.assignment.upsert', {
      employeeId: empA,
      shiftTemplateId: morningTpl!.id,
      workDate: '2027-05-03',
      publishStatus: 'draft',
    });
    expect(singleAssign.workLocationId).toBeNull();
    expect(singleAssign.workLocationCode).toBeNull();
    expect(singleAssign.workLocationName).toBeNull();

    const singleRoster = await o.query<HrShiftRosterResult>(o.admin, 'hr.shift.roster.get', {
      weekStart: '2027-05-03',
    });
    expect(singleRoster.assignments.some((a) => a.id === singleAssign.id && a.workLocationId === null)).toBe(true);
    expect(singleRoster.manageableLocationIds).toEqual([]);

    const singleCopy = await o.exec<HrShiftRosterCopyWeekResult>(o.admin, 'hr.shift.roster.copy_week', {
      sourceWeekStart: '2027-05-03',
      targetWeekStart: '2027-05-10',
      repeatWeeks: 1,
      publishStatus: 'draft',
    });
    expect(singleCopy.createdCount).toBe(1);

    const singlePub = await o.exec<HrShiftRosterPublishResult>(o.admin, 'hr.shift.roster.publish', {
      weekStart: '2027-05-03',
    });
    expect(singlePub.publishedCount).toBe(1);

    // 2. Work location CRUD & manager assignment
    await expect(
      o.exec(o.mgrQ1, 'hr.workLocation.create', { code: 'CN_BAD', name: 'Forbidden' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.workLocation.list', {})).rejects.toMatchObject({ status: 403 });

    // Viewer and outside-org user cannot be assigned as branch manager
    await expect(
      o.exec(o.owner, 'hr.workLocation.create', {
        code: 'CN_VIEWER',
        name: 'Viewer Manager',
        managerUserId: o.viewer,
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      o.exec(o.owner, 'hr.workLocation.create', {
        code: 'CN_OUTSIDE',
        name: 'Outside Manager',
        managerUserId: o2.owner,
      }),
    ).rejects.toMatchObject({ code: 'HR_MEMBER_NOT_FOUND', status: 404 });

    const locQ1 = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-Q1',
      name: 'Chi nhanh Quan 1',
      address: '123 Le Loi, Q1, TP.HCM',
      managerUserId: o.mgrQ1,
    });
    expect(locQ1.code).toBe('CN-Q1');
    expect(locQ1.managerUserId).toBe(o.mgrQ1);
    expect(locQ1.archivedAt).toBeNull();

    const locQ7 = await o.exec<HrWorkLocationView>(o.admin, 'hr.workLocation.create', {
      code: 'CN-Q7',
      name: 'Chi nhanh Quan 7',
      address: '456 Nguyen Van Linh, Q7, TP.HCM',
    });
    const locQ7WithMgr = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.setManager', {
      locationId: locQ7.id,
      managerUserId: o.mgrQ7,
    });
    expect(locQ7WithMgr.managerUserId).toBe(o.mgrQ7);

    // Duplicate code (case-insensitive) rejected with 409
    await expect(
      o.exec(o.owner, 'hr.workLocation.create', {
        code: 'cn-q1',
        name: 'Duplicate Q1',
      }),
    ).rejects.toMatchObject({ code: 'HR_WORK_LOCATION_CODE_TAKEN', status: 409 });

    const locTemp = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.create', {
      code: 'CN-TMP',
      name: 'Chi nhanh Tam',
    });
    const locTempUpdated = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.update', {
      locationId: locTemp.id,
      name: 'Chi nhanh Tam Da Sua',
      address: '789 Vo Van Tan, Q3',
    });
    expect(locTempUpdated.name).toBe('Chi nhanh Tam Da Sua');

    const locTempArchived = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.archive', {
      locationId: locTemp.id,
    });
    expect(locTempArchived.archivedAt).toBeTruthy();

    // Idempotent archive
    const locTempArchivedAgain = await o.exec<HrWorkLocationView>(o.owner, 'hr.workLocation.archive', {
      locationId: locTemp.id,
    });
    expect(locTempArchivedAgain.archivedAt).toBe(locTempArchived.archivedAt);

    // Update and setManager rejected on archived location
    await expect(
      o.exec(o.owner, 'hr.workLocation.update', { locationId: locTemp.id, name: 'Should fail' }),
    ).rejects.toMatchObject({ code: 'HR_WORK_LOCATION_ARCHIVED', status: 409 });
    await expect(
      o.exec(o.owner, 'hr.workLocation.setManager', { locationId: locTemp.id, managerUserId: o.mgrQ1 }),
    ).rejects.toMatchObject({ code: 'HR_WORK_LOCATION_ARCHIVED', status: 409 });

    // Active staff can list non-archived work locations for branch badges
    const staffLocs = await o.query<HrWorkLocationListResult>(o.staffA, 'hr.workLocation.list', {
      includeArchived: true,
    });
    expect(staffLocs.locations.map((l) => l.code).sort()).toEqual(['CN-Q1', 'CN-Q7']);

    const adminAllLocs = await o.query<HrWorkLocationListResult>(o.admin, 'hr.workLocation.list', {
      includeArchived: true,
    });
    expect(adminAllLocs.locations.map((l) => l.code).sort()).toEqual(['CN-Q1', 'CN-Q7', 'CN-TMP']);

    // 3. Employee homeLocationId / allowCrossBranchShifts & Geofence workLocationId wiring
    await o.exec(
      o.owner,
      'hr.payroll.employee.edit',
      {
        employeeId: empA,
        homeLocationId: locQ1.id,
        allowCrossBranchShifts: false,
      },
      asMfa(o.owner),
    );
    const empADetail = await o.query<HrEmployee>(o.owner, 'hr.payroll.employee.get', { employeeId: empA });
    expect(empADetail.homeLocationId).toBe(locQ1.id);
    expect(empADetail.homeLocationCode).toBe('CN-Q1');
    expect(empADetail.homeLocationName).toBe('Chi nhanh Quan 1');
    expect(empADetail.allowCrossBranchShifts).toBe(false);

    const empList = await o.query<HrEmployeeSummary[]>(o.owner, 'hr.payroll.employee.list', {});
    const empARow = empList.find((e) => e.id === empA);
    expect(empARow?.homeLocationId).toBe(locQ1.id);
    expect(empARow?.homeLocationCode).toBe('CN-Q1');
    expect(empARow?.allowCrossBranchShifts).toBe(false);

    const geoQ1 = await o.exec<HrWorkplaceGeofenceView>(o.admin, 'hr.attendance.geofence.create', {
      name: 'Geofence Q1',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      workLocationId: locQ1.id,
      enabled: true,
    });
    expect(geoQ1.workLocationId).toBe(locQ1.id);

    const geoUpdated = await o.exec<HrWorkplaceGeofenceView>(o.admin, 'hr.attendance.geofence.update', {
      geofenceId: geoQ1.id,
      name: 'Geofence Q7',
      latitude: 10.7769,
      longitude: 106.7009,
      radiusMeters: 120,
      workLocationId: locQ7.id,
      enabled: true,
    });
    expect(geoUpdated.workLocationId).toBe(locQ7.id);

    const geoList = await o.query<HrWorkplaceGeofenceListResult>(o.admin, 'hr.attendance.geofence.list', {});
    expect(geoList.geofences.find((g) => g.id === geoQ1.id)?.workLocationId).toBe(locQ7.id);

    // 4. Staffing target CRUD & branch-manager scoping
    await expect(
      o.exec(o.owner, 'hr.shift.staffingTarget.upsert', {
        workLocationId: locQ1.id,
        shiftTemplateId: morningTpl!.id,
        dayOfWeek: 1,
        minHeadcount: 4,
        targetHeadcount: 2,
      }),
    ).rejects.toThrow();

    // Branch manager Q1 can create, update, list, and archive targets for Q1
    const q1Target = await o.exec<HrShiftStaffingTargetView>(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl!.id,
      dayOfWeek: 1,
      minHeadcount: 2,
      targetHeadcount: 4,
    });
    expect(q1Target.workLocationId).toBe(locQ1.id);
    expect(q1Target.workLocationCode).toBe('CN-Q1');
    expect(q1Target.minHeadcount).toBe(2);
    expect(q1Target.targetHeadcount).toBe(4);

    // Natural-key upsert updates existing target in place
    const q1TargetUpdated = await o.exec<HrShiftStaffingTargetView>(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ1.id,
      shiftTemplateId: morningTpl!.id,
      dayOfWeek: 1,
      minHeadcount: 3,
      targetHeadcount: 5,
    });
    expect(q1TargetUpdated.id).toBe(q1Target.id);
    expect(q1TargetUpdated.minHeadcount).toBe(3);
    expect(q1TargetUpdated.targetHeadcount).toBe(5);

    // Branch manager Q1 cannot create target for Q7 or org-wide (null workLocationId)
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
        workLocationId: locQ7.id,
        shiftTemplateId: morningTpl!.id,
        dayOfWeek: 1,
        minHeadcount: 1,
        targetHeadcount: 2,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.staffingTarget.upsert', {
        workLocationId: null,
        shiftTemplateId: morningTpl!.id,
        dayOfWeek: 1,
        minHeadcount: 1,
        targetHeadcount: 2,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Non-manager staff and viewer denied on staffing targets
    await expect(o.query(o.staffA, 'hr.shift.staffingTarget.list', {})).rejects.toMatchObject({ status: 403 });
    await expect(o.query(o.viewer, 'hr.shift.staffingTarget.list', {})).rejects.toMatchObject({ status: 403 });

    // Owner creates Q7 target; mgrQ1 list sees only Q1, mgrQ7 sees only Q7
    const q7Target = await o.exec<HrShiftStaffingTargetView>(o.owner, 'hr.shift.staffingTarget.upsert', {
      workLocationId: locQ7.id,
      shiftTemplateId: afternoonTpl!.id,
      dayOfWeek: null,
      minHeadcount: 1,
      targetHeadcount: 3,
    });
    const mgrQ1Targets = await o.query<HrShiftStaffingTargetListResult>(o.mgrQ1, 'hr.shift.staffingTarget.list', {});
    expect(mgrQ1Targets.targets.map((t) => t.id)).toEqual([q1Target.id]);

    // mgrQ1 cannot archive Q7 target, can archive own Q1 target
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.staffingTarget.archive', { targetId: q7Target.id }),
    ).rejects.toMatchObject({ status: 404 });

    const q1Archived = await o.exec<HrShiftStaffingTargetView>(o.mgrQ1, 'hr.shift.staffingTarget.archive', {
      targetId: q1Target.id,
    });
    expect(q1Archived.archivedAt).toBeTruthy();

    // 5. Branch-scoped roster operations for branch manager (NOT a department manager)
    const q1Assign = await o.exec<HrShiftAssignmentView>(o.mgrQ1, 'hr.shift.assignment.upsert', {
      employeeId: empA,
      shiftTemplateId: morningTpl!.id,
      workDate: '2027-05-17',
      workLocationId: locQ1.id,
      publishStatus: 'draft',
    });
    expect(q1Assign.workLocationId).toBe(locQ1.id);
    expect(q1Assign.workLocationCode).toBe('CN-Q1');
    expect(q1Assign.workLocationName).toBe('Chi nhanh Quan 1');

    // mgrQ1 cannot assign shifts to Q7 or without a branch
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empB,
        shiftTemplateId: morningTpl!.id,
        workDate: '2027-05-17',
        workLocationId: locQ7.id,
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empB,
        shiftTemplateId: morningTpl!.id,
        workDate: '2027-05-17',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // mgrQ7 assigns empB at Q7 on 2027-05-17; mgrQ1 trying to assign empB at Q1 same day gets 409 conflict
    const q7Assign = await o.exec<HrShiftAssignmentView>(o.mgrQ7, 'hr.shift.assignment.upsert', {
      employeeId: empB,
      shiftTemplateId: afternoonTpl!.id,
      workDate: '2027-05-17',
      workLocationId: locQ7.id,
      publishStatus: 'draft',
    });
    expect(q7Assign.workLocationId).toBe(locQ7.id);

    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.upsert', {
        employeeId: empB,
        shiftTemplateId: morningTpl!.id,
        workDate: '2027-05-17',
        workLocationId: locQ1.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_ASSIGNMENT_CONFLICT', status: 409 });

    // Branch manager Q7 (linked active employee) assigning empA (homeLocationId=Q1, allowCrossBranchShifts=false) to Q7 gets 403 HR_SHIFT_CROSS_BRANCH_DISALLOWED
    await addEmp('Quan Ly Chi Nhanh Q7', o.mgrQ7, '15000000');
    await expect(
      o.exec(o.mgrQ7, 'hr.shift.assignment.upsert', {
        employeeId: empA,
        shiftTemplateId: afternoonTpl!.id,
        workDate: '2027-05-18',
        workLocationId: locQ7.id,
      }),
    ).rejects.toMatchObject({ code: 'HR_SHIFT_CROSS_BRANCH_DISALLOWED', status: 403 });

    // Branch-scoped roster.get, copy_week, publish, and delete
    const mgrQ1Roster = await o.query<HrShiftRosterResult>(o.mgrQ1, 'hr.shift.roster.get', {
      weekStart: '2027-05-17',
      workLocationId: locQ1.id,
    });
    expect(mgrQ1Roster.manageableLocationIds).toEqual([locQ1.id]);
    expect(mgrQ1Roster.assignments.map((a) => a.id)).toEqual([q1Assign.id]);

    // mgrQ1 cannot read Q7 roster
    await expect(
      o.query(o.mgrQ1, 'hr.shift.roster.get', { weekStart: '2027-05-17', workLocationId: locQ7.id }),
    ).rejects.toMatchObject({ status: 403 });

    const q1Copy = await o.exec<HrShiftRosterCopyWeekResult>(o.mgrQ1, 'hr.shift.roster.copy_week', {
      sourceWeekStart: '2027-05-17',
      targetWeekStart: '2027-05-24',
      repeatWeeks: 1,
      workLocationId: locQ1.id,
      publishStatus: 'draft',
    });
    expect(q1Copy.createdCount).toBe(1);

    const q1Pub = await o.exec<HrShiftRosterPublishResult>(o.mgrQ1, 'hr.shift.roster.publish', {
      weekStart: '2027-05-17',
      workLocationId: locQ1.id,
    });
    expect(q1Pub.publishedCount).toBe(1);

    // mgrQ1 cannot delete Q7's shift assignment (RLS hides it -> 404)
    await expect(
      o.exec(o.mgrQ1, 'hr.shift.assignment.delete', { assignmentId: q7Assign.id }),
    ).rejects.toMatchObject({ status: 404 });

    // mgrQ1 can delete own branch's copied assignment
    const nextWeekRoster = await o.query<HrShiftRosterResult>(o.mgrQ1, 'hr.shift.roster.get', {
      weekStart: '2027-05-24',
      workLocationId: locQ1.id,
    });
    expect(nextWeekRoster.assignments).toHaveLength(1);
    const delRes = await o.exec<{ deleted: boolean }>(o.mgrQ1, 'hr.shift.assignment.delete', {
      assignmentId: nextWeekRoster.assignments[0]!.id,
    });
    expect(delRes.deleted).toBe(true);

    // 6. Direct SQL RLS isolation, out-of-zone geofence guard, zero salary/wage exposure, pg_proc hardening & org_purge
    // Out-of-zone advisory self check-in MUST NOT stamp work_location_id even when geofence_id is populated
    await withTenantUser(o.orgId, o.staffA, 'member', async (client) => {
      const verdict = (
        await client.query<{
          status: string;
          geofence_id: string | null;
          distance_meters: number | null;
          wifi_verified: boolean | null;
        }>(
          `SELECT status, geofence_id, distance_meters, wifi_verified
             FROM ludy_hr.verify_attendance_geofence($1::uuid, $2::uuid, 'checkin', $3::double precision, $4::double precision, NULL, NULL)`,
          [o.orgId, locQ1.legalEntityId, 10.788, 106.7009],
        )
      ).rows[0]!;
      expect(verdict.status).toBe('out_of_zone');
      expect(verdict.geofence_id).toBe(geoQ1.id);
      await expect(
        client.query(
          `INSERT INTO ludy_hr.attendance_log (
             org_id, legal_entity_id, employee_id, work_date, checked_in_at, check_in_method,
             status, geofence_id, geofence_status, geofence_distance_meters, wifi_verified,
             exception_status, work_location_id, created_by
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
             pg_catalog.now(), 'web', 'missing_checkout', $4::uuid, $5, $6, $7, 'pending', $8::uuid, $9::uuid
           )`,
          [
            o.orgId,
            locQ1.legalEntityId,
            empA,
            verdict.geofence_id,
            verdict.status,
            verdict.distance_meters,
            verdict.wifi_verified,
            locQ7.id,
            o.staffA,
          ],
        ),
      ).rejects.toThrow(/self check-in work_location_id must match verified geofence or be null/);
    });

    // Create branch-tagged attendance logs for Q1 and Q7
    const logA = await o.exec<HrAttendanceLogView>(o.staffA, 'hr.self.attendance.check_in', {
      method: 'web',
      note: 'Check-in Q1',
    });
    const logB = await o.exec<HrAttendanceLogView>(o.staffB, 'hr.self.attendance.check_in', {
      method: 'web',
      note: 'Check-in Q7',
    });
    // Tag attendance logs with work_location_id under an authorized owner context (attendance_log_update_guard is ENABLE ALWAYS)
    const tagClient = await adminPool.connect();
    let tagBroken = false;
    try {
      await tagClient.query('BEGIN');
      await tagClient.query(
        `SELECT ludy_kernel.ctx_write(jsonb_build_object(
          'v', 1, 'org', $1::uuid, 'actor', 'user', 'user', $2::uuid, 'role', 'owner',
          'le_scope', '["*"]'::jsonb, 'flags', '[]'::jsonb
        ))`,
        [o.orgId, o.owner],
      );
      await tagClient.query('SET LOCAL ROLE ludy_tenant');
      await tagClient.query(
        `UPDATE ludy_hr.attendance_log SET work_location_id = $2 WHERE org_id = $1 AND id = $3`,
        [o.orgId, locQ1.id, logA.id],
      );
      await tagClient.query(
        `UPDATE ludy_hr.attendance_log SET work_location_id = $2 WHERE org_id = $1 AND id = $3`,
        [o.orgId, locQ7.id, logB.id],
      );
      await tagClient.query('COMMIT');
    } catch (err) {
      await tagClient.query('ROLLBACK').catch(() => {
        tagBroken = true;
      });
      throw err;
    } finally {
      tagClient.release(tagBroken);
    }

    await withTenantUser(o.orgId, o.mgrQ1, 'member', async (client) => {
      const helper = await client.query<{ own: boolean; other: boolean; cross_org: boolean }>(
        `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS own,
                ludy_hr.is_active_location_manager($1::uuid, $3::uuid) AS other,
                ludy_hr.is_active_location_manager($4::uuid, $2::uuid) AS cross_org`,
        [o.orgId, locQ1.id, locQ7.id, o2.orgId],
      );
      expect(helper.rows[0]).toEqual({ own: true, other: false, cross_org: false });

      // Sees only own branch shift_assignment, shift_staffing_target, and attendance_log
      const visibleShifts = await client.query<{ id: string }>(
        `SELECT id FROM ludy_hr.shift_assignment WHERE org_id = $1 AND work_date = '2027-05-17'`,
        [o.orgId],
      );
      expect(visibleShifts.rows.map((r) => r.id)).toEqual([q1Assign.id]);

      const visibleTargets = await client.query<{ id: string }>(
        `SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`,
        [o.orgId],
      );
      expect(visibleTargets.rows.map((r) => r.id)).toEqual([q1Target.id]);

      const visibleLogs = await client.query<{ id: string }>(
        `SELECT id FROM ludy_hr.attendance_log WHERE org_id = $1`,
        [o.orgId],
      );
      expect(visibleLogs.rows.map((r) => r.id)).toEqual([logA.id]);

      // NEVER exposes salary or wage tables to a branch manager
      const employments = await client.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_employment WHERE org_id = $1`,
        [o.orgId],
      );
      expect(employments.rows).toEqual([]);

      const payrollLines = await client.query<{ id: string }>(
        `SELECT id FROM ludy_hr.payroll_line WHERE org_id = $1`,
        [o.orgId],
      );
      expect(payrollLines.rows).toEqual([]);
    });

    // Cross-org RLS isolation: Org 2 owner sees zero rows of Org 1 work_location / shift_staffing_target
    await withTenantUser(o2.orgId, o2.owner, 'owner', async (client) => {
      const otherLocs = await client.query(`SELECT id FROM ludy_hr.work_location WHERE org_id = $1`, [o.orgId]);
      expect(otherLocs.rows).toEqual([]);
      const otherTargets = await client.query(
        `SELECT id FROM ludy_hr.shift_staffing_target WHERE org_id = $1`,
        [o.orgId],
      );
      expect(otherTargets.rows).toEqual([]);
    });

    // Archiving a location immediately revokes is_active_location_manager and branch RLS
    await o.exec(o.owner, 'hr.workLocation.archive', { locationId: locQ1.id });
    await withTenantUser(o.orgId, o.mgrQ1, 'member', async (client) => {
      const helperAfter = await client.query<{ own: boolean }>(
        `SELECT ludy_hr.is_active_location_manager($1::uuid, $2::uuid) AS own`,
        [o.orgId, locQ1.id],
      );
      expect(helperAfter.rows[0]?.own).toBe(false);
      const visibleShiftsAfter = await client.query(
        `SELECT id FROM ludy_hr.shift_assignment WHERE org_id = $1 AND work_location_id = $2`,
        [o.orgId, locQ1.id],
      );
      expect(visibleShiftsAfter.rows).toEqual([]);
    });

    // SECURITY DEFINER pg_proc hardening check
    const fnMeta = (
      await adminPool.query<{
        prosecdef: boolean;
        proconfig: string[];
        pub_exec: boolean;
        auth_reader_exec: boolean;
        tenant_exec: boolean;
      }>(
        `SELECT p.prosecdef,
                p.proconfig,
                pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
                pg_catalog.has_function_privilege('ludy_auth_reader', p.oid, 'EXECUTE') AS auth_reader_exec,
                pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec
           FROM pg_catalog.pg_proc p
          WHERE p.oid = 'ludy_hr.is_active_location_manager(uuid, uuid)'::pg_catalog.regprocedure`,
      )
    ).rows[0];
    expect(fnMeta).toEqual({
      prosecdef: true,
      proconfig: ['search_path=pg_catalog, pg_temp'],
      pub_exec: false,
      auth_reader_exec: false,
      tenant_exec: true,
    });

    // org_purge cleanly removes shift_staffing_target and work_location rows
    const dayMs = 24 * 60 * 60 * 1000;
    const pClient = await adminPool.connect();
    let pInTx = false;
    let pBroken = false;
    try {
      await pClient.query('BEGIN');
      pInTx = true;
      await pClient.query('SET LOCAL session_replication_role = replica');
      await pClient.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await pClient.query('COMMIT');
      pInTx = false;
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

    const purged = await purgeOrg(workerRt, 30, { ref: o.orgId, reason: 'Stage 38A-1 test cleanup' });
    expect(purged.kind).toBe('purged');

    for (const tbl of ['ludy_hr.shift_staffing_target', 'ludy_hr.work_location']) {
      const left = (
        await adminPool.query<{ c: string }>(`SELECT count(*)::text AS c FROM ${tbl} WHERE org_id = $1`, [o.orgId])
      ).rows[0]?.c;
      expect(left, tbl).toBe('0');
    }
  });
});
