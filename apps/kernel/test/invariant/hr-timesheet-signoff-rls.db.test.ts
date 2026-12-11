// SPDX-License-Identifier: AGPL-3.0-only
// Invariant DB tests for HR Stage 19 S19-1 (#8005):
// - Cross-org & legal entity scope isolation for ludy_hr.timesheet_period and ludy_hr.timesheet_confirmation.
// - Draft visibility isolation: regular employees see 0 rows while period status is 'draft',
//   and can read (never mutate when locked/erased) once 'published' or 'locked'.
// - Trigger timesheet_confirmation_guard() blocks employees & L1 managers from mutating snapshot metrics,
//   department_id, or resolution fields arbitrarily, blocks confirmation/dispute when period is locked or
//   employee is inactive/erased, and permits PDPL erasure nulling of dispute_reason/resolution_note.
// - L1 manager scope: department-scoped dispute resolution only for active subordinates (never self or other dept).
// - Worker org_purge deletes ludy_hr.timesheet_confirmation and ludy_hr.timesheet_period before payroll_employee.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { enterUser } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('HR Stage 19 timesheet sign-off RLS, guard trigger & org_purge invariants (#8005)', () => {
  const dbName = `ludy_test_hr19_rls_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (c: pg.ClientBase) => Promise<T>): Promise<T> {
    const c = await adminPool.connect();
    try {
      return await fn(c);
    } finally {
      c.release();
    }
  }

  async function inUserTx<T>(userId: string, orgId: string, fn: (c: pg.ClientBase) => Promise<T>): Promise<T> {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const wUrl = new URL(url.toString());
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();

    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: appUrl, max: 4 });
    workerPool = createPool({ connectionString: workerUrl, max: 2 });

    const root = parseVaultKey(randomBytes(32).toString('base64'));
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootDb.end();
  });

  async function seedOrgWithStaff(tag: string) {
    const db = createDb(appPool);
    const makePerson = (role: string) =>
      upsertIdentity(db, {
        issuer: 'hr19-rls',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@rls.test`,
        name: null,
      });

    const owner = await makePerson('owner');
    const mgrA = await makePerson('mgr-a');
    const staffA = await makePerson('staff-a');
    const staffB = await makePerson('staff-b');
    const viewer = await makePerson('viewer');

    const { orgId } = await createOrg(rt, asUser(owner), `HR19 RLS ${tag}`);
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
        [orgId, mgrA, staffA, staffB, viewer],
      ),
    );

    const exec = <O>(userId: string, name: string, input: unknown = {}) =>
      rt.execute<O>(name, input, { actor: asUser(userId), orgId });

    const deptARes = await exec<{ id?: string; departmentId?: string }>(owner, 'hr.department.add', {
      name: `Phòng A ${tag}`,
    });
    const deptBRes = await exec<{ id?: string; departmentId?: string }>(owner, 'hr.department.add', {
      name: `Phòng B ${tag}`,
    });
    const deptAId = deptARes.departmentId ?? deptARes.id!;
    const deptBId = deptBRes.departmentId ?? deptBRes.id!;

    await exec(owner, 'hr.department.set_manager', { departmentId: deptAId, managerUserId: mgrA });

    const empMgrRes = await exec<{ employeeId: string }>(owner, 'hr.payroll.employee.add', {
      displayName: 'Trưởng phòng A',
      departmentId: deptAId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '20000000' },
    });
    const empARes = await exec<{ employeeId: string }>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nhân viên A',
      departmentId: deptAId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });
    const empBRes = await exec<{ employeeId: string }>(owner, 'hr.payroll.employee.add', {
      displayName: 'Nhân viên B',
      departmentId: deptBId,
      employment: { effectiveFrom: '2026-01-01', contractType: 'indefinite', region: 'I', baseWage: '15000000' },
    });

    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empMgrRes.employeeId, userId: mgrA });
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empARes.employeeId, userId: staffA });
    await exec(owner, 'hr.payroll.employee.link_member', { employeeId: empBRes.employeeId, userId: staffB });

    const defaultLeId = (
      await withAdmin((c) =>
        c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, id ASC LIMIT 1`,
          [orgId],
        ),
      )
    ).rows[0]!.id;

    return {
      orgId,
      defaultLeId,
      owner,
      mgrA,
      staffA,
      staffB,
      viewer,
      deptAId,
      deptBId,
      empMgrId: empMgrRes.employeeId,
      empAId: empARes.employeeId,
      empBId: empBRes.employeeId,
    };
  }

  it('enforces cross-org isolation, draft hiding, guard column immutability, L1 dept scope, PDPL scrub & org_purge', async () => {
    const org1 = await seedOrgWithStaff(`o1-${randomUUID().slice(0, 6)}`);
    const org2 = await seedOrgWithStaff(`o2-${randomUUID().slice(0, 6)}`);

    // Seed a second legal entity in org1 to test cross-LE integrity and le_scope.
    const le2Id = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, tax_code, is_default, created_by)
         VALUES ($1, $2, 'Chi nhánh phụ', '0109998888', false, $3)`,
        [org1.orgId, le2Id, org1.owner],
      ),
    );

    // Owner inserts a DRAFT period + confirmations in org1 (default LE) and a period in org2.
    const period1Id = randomUUID();
    const confMgrId = randomUUID();
    const confAId = randomUUID();
    const confBId = randomUUID();
    await inUserTx(org1.owner, org1.orgId, async (c) => {
      await c.query(
        `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, created_by)
         VALUES ($1, $2, $3, '2026-07', 'draft', $4)`,
        [org1.orgId, period1Id, org1.defaultLeId, org1.owner],
      );
      await c.query(
        `INSERT INTO ludy_hr.timesheet_confirmation
           (org_id, id, legal_entity_id, period_id, employee_id, department_id, standard_days, worked_days, worked_hours)
         VALUES
           ($1, $2, $3, $4, $5, $6, 26, 22, 176),
           ($1, $7, $3, $4, $8, $6, 26, 20, 160),
           ($1, $9, $3, $4, $10, $11, 26, 21, 168)`,
        [
          org1.orgId,
          confMgrId,
          org1.defaultLeId,
          period1Id,
          org1.empMgrId,
          org1.deptAId,
          confAId,
          org1.empAId,
          confBId,
          org1.empBId,
          org1.deptBId,
        ],
      );
    });

    const period2Id = randomUUID();
    await inUserTx(org2.owner, org2.orgId, async (c) => {
      await c.query(
        `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, created_by)
         VALUES ($1, $2, $3, '2026-07', 'published', $4)`,
        [org2.orgId, period2Id, org2.defaultLeId, org2.owner],
      );
    });

    // Cross-org isolation: org1 owner cannot see org2's period.
    const crossOrg = await inUserTx(org1.owner, org1.orgId, (c) =>
      c.query(`SELECT id FROM ludy_hr.timesheet_period WHERE id = $1`, [period2Id]),
    );
    expect(crossOrg.rows).toEqual([]);

    // Cross-LE guard checks:
    // 1. Owner cannot link a confirmation under le2 to an employee under defaultLeId (composite FK / AFTER INSERT guard).
    await expect(
      inUserTx(org1.owner, org1.orgId, async (c) => {
        const le2PeriodId = randomUUID();
        await c.query(
          `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, created_by)
           VALUES ($1, $2, $3, '2026-08', 'draft', $4)`,
          [org1.orgId, le2PeriodId, le2Id, org1.owner],
        );
        await c.query(
          `INSERT INTO ludy_hr.timesheet_confirmation (org_id, legal_entity_id, period_id, employee_id)
           VALUES ($1, $2, $3, $4)`,
          [org1.orgId, le2Id, le2PeriodId, org1.empAId],
        );
      }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23503|23514)$/) });

    // 2. Owner cannot link a confirmation under defaultLeId to a department belonging to le2 (AFTER INSERT guard).
    await expect(
      inUserTx(org1.owner, org1.orgId, async (c) => {
        const le2DeptId = randomUUID();
        const augPeriodId = randomUUID();
        await c.query(
          `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name)
           VALUES ($1, $2, $3, 'Phòng chi nhánh phụ')`,
          [org1.orgId, le2DeptId, le2Id],
        );
        await c.query(
          `INSERT INTO ludy_hr.timesheet_period (org_id, id, legal_entity_id, month, status, created_by)
           VALUES ($1, $2, $3, '2026-08', 'draft', $4)`,
          [org1.orgId, augPeriodId, org1.defaultLeId, org1.owner],
        );
        await c.query(
          `INSERT INTO ludy_hr.timesheet_confirmation (org_id, legal_entity_id, period_id, employee_id, department_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [org1.orgId, org1.defaultLeId, augPeriodId, org1.empAId, le2DeptId],
        );
      }),
    ).rejects.toMatchObject({ code: '23514', message: expect.stringMatching(/HR_TIMESHEET_DEPARTMENT_ENTITY_MISMATCH/) });

    // Draft hiding: linked self-employee sees 0 period & 0 confirmation rows while period is 'draft'.
    const draftSelfPeriod = await inUserTx(org1.staffA, org1.orgId, (c) =>
      c.query(`SELECT id FROM ludy_hr.timesheet_period WHERE org_id = $1`, [org1.orgId]),
    );
    const draftSelfConf = await inUserTx(org1.staffA, org1.orgId, (c) =>
      c.query(`SELECT id FROM ludy_hr.timesheet_confirmation WHERE org_id = $1`, [org1.orgId]),
    );
    expect(draftSelfPeriod.rows).toEqual([]);
    expect(draftSelfConf.rows).toEqual([]);

    // Viewer sees 0 rows even after publishing.
    await inUserTx(org1.owner, org1.orgId, (c) =>
      c.query(
        `UPDATE ludy_hr.timesheet_period SET status = 'published', published_at = now(), published_by = $2 WHERE org_id = $1 AND id = $3`,
        [org1.orgId, org1.owner, period1Id],
      ),
    );
    const viewerRows = await inUserTx(org1.viewer, org1.orgId, (c) =>
      c.query(`SELECT id FROM ludy_hr.timesheet_confirmation WHERE org_id = $1`, [org1.orgId]),
    );
    expect(viewerRows.rows).toEqual([]);

    // Self-employee sees ONLY own confirmation once published, and peer cannot read it.
    const selfVisible = await inUserTx(org1.staffA, org1.orgId, (c) =>
      c.query<{ id: string }>(`SELECT id FROM ludy_hr.timesheet_confirmation WHERE org_id = $1`, [org1.orgId]),
    );
    expect(selfVisible.rows.map((r) => r.id)).toEqual([confAId]);

    // Guard blocks self-employee from tampering with worked_days or resolved_at.
    await expect(
      inUserTx(org1.staffA, org1.orgId, (c) =>
        c.query(
          `UPDATE ludy_hr.timesheet_confirmation SET worked_days = 26, updated_at = now() WHERE org_id = $1 AND id = $2`,
          [org1.orgId, confAId],
        ),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/HR_TIMESHEET_SNAPSHOT_IMMUTABLE_FOR_EMPLOYEE/) });

    await expect(
      inUserTx(org1.staffA, org1.orgId, (c) =>
        c.query(
          `UPDATE ludy_hr.timesheet_confirmation
              SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2, resolution_note = 'tampered'
            WHERE org_id = $1 AND id = $3`,
          [org1.orgId, org1.staffA, confAId],
        ),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/HR_TIMESHEET_SNAPSHOT_IMMUTABLE_FOR_EMPLOYEE/) });

    // Self-employee disputes own confirmation validly.
    await inUserTx(org1.staffA, org1.orgId, (c) =>
      c.query(
        `UPDATE ludy_hr.timesheet_confirmation
            SET status = 'disputed', disputed_at = now(), dispute_reason = 'Thiếu 1 ngày tăng ca'
          WHERE org_id = $1 AND id = $2`,
        [org1.orgId, confAId],
      ),
    );

    // L1 manager reads deptA rows (confMgrId + confAId), NOT deptB (confBId).
    const l1Visible = await inUserTx(org1.mgrA, org1.orgId, (c) =>
      c.query<{ id: string }>(
        `SELECT id FROM ludy_hr.timesheet_confirmation WHERE org_id = $1 ORDER BY id`,
        [org1.orgId],
      ),
    );
    expect(new Set(l1Visible.rows.map((r) => r.id))).toEqual(new Set([confMgrId, confAId]));

    // L1 manager cannot tamper with worked_days when resolving subordinate's dispute.
    await expect(
      inUserTx(org1.mgrA, org1.orgId, (c) =>
        c.query(
          `UPDATE ludy_hr.timesheet_confirmation
              SET status = 'resolved', worked_days = 26, resolved_at = now(), resolved_by = $2, resolution_note = 'OK'
            WHERE org_id = $1 AND id = $3`,
          [org1.orgId, org1.mgrA, confAId],
        ),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/HR_TIMESHEET_DISPUTE_RESOLVE_INVALID/) });

    // L1 manager resolves subordinate's dispute without altering snapshot metrics.
    await inUserTx(org1.mgrA, org1.orgId, (c) =>
      c.query(
        `UPDATE ludy_hr.timesheet_confirmation
            SET status = 'pending', resolved_at = now(), resolved_by = $2, resolution_note = 'Đã kiểm tra lại log'
          WHERE org_id = $1 AND id = $3`,
        [org1.orgId, org1.mgrA, confAId],
      ),
    );

    // Locked period: self-employee can still read but cannot confirm; owner cannot modify snapshot metrics either.
    await inUserTx(org1.owner, org1.orgId, (c) =>
      c.query(
        `UPDATE ludy_hr.timesheet_period SET status = 'locked', locked_at = now(), locked_by = $2 WHERE org_id = $1 AND id = $3`,
        [org1.orgId, org1.owner, period1Id],
      ),
    );
    await expect(
      inUserTx(org1.staffA, org1.orgId, (c) =>
        c.query(
          `UPDATE ludy_hr.timesheet_confirmation SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2 WHERE org_id = $1 AND id = $3`,
          [org1.orgId, org1.staffA, confAId],
        ),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/HR_TIMESHEET_PERIOD_NOT_PUBLISHED/) });

    // PDPL employee erasure scrub: after empA is erased, owner can clear dispute_reason/resolution_note
    // even if period is locked, while any other mutation on the erased row is blocked.
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_hr.payroll_employee
            SET status = 'ended',
                ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date,
                erased_at = now(),
                user_id = NULL
          WHERE org_id = $1 AND id = $2`,
        [org1.orgId, org1.empAId],
      ),
    );
    await expect(
      inUserTx(org1.owner, org1.orgId, (c) =>
        c.query(
          `UPDATE ludy_hr.timesheet_confirmation SET worked_days = 10, dispute_reason = NULL, resolution_note = NULL WHERE org_id = $1 AND id = $2`,
          [org1.orgId, confAId],
        ),
      ),
    ).rejects.toMatchObject({ message: expect.stringMatching(/HR_TIMESHEET_CONFIRMATION_ERASED_IMMUTABLE/) });

    await inUserTx(org1.owner, org1.orgId, (c) =>
      c.query(
        `UPDATE ludy_hr.timesheet_confirmation SET dispute_reason = NULL, resolution_note = NULL, updated_at = now() WHERE org_id = $1 AND id = $2`,
        [org1.orgId, confAId],
      ),
    );

    // Worker org_purge deletes timesheet_confirmation and timesheet_period before payroll_employee cleanly.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [org1.orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [
          org1.orgId,
          org1.owner,
          randomUUID(),
          randomUUID(),
          '0'.repeat(64),
          JSON.stringify({ format: 'crove.org-export.v2', file_count: 2 }),
        ],
      );
    });

    const wClient = await workerPool.connect();
    try {
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org1.orgId]);
      const purgeRes = await wClient.query<{
        outcome: string;
        counts: { deleted?: Record<string, number> };
      }>(`SELECT outcome, counts FROM ludy_kernel.org_purge(30)`);
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      const deleted = purgeRes.rows[0]?.counts?.deleted ?? {};
      expect(deleted['ludy_hr.timesheet_confirmation'] ?? 0).toBe(3);
      expect(deleted['ludy_hr.timesheet_period'] ?? 0).toBe(1);
      await expect(wClient.query('COMMIT')).rejects.toThrow(/ORG_CLOSE_UNAUDITED/);
    } finally {
      await wClient.query('ROLLBACK').catch(() => {});
      wClient.release();
    }
  });
});
