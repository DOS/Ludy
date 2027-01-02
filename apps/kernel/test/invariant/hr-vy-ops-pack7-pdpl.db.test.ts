// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security, RBAC, and PDPL invariant suite for Vy-to-HR Pack #7
// (`timesheet_signoff_and_exceptions_pack`, #14166 / #14215 / #14519):
// - Direct single-person (k = 1) department suppression and complementary suppression across
//   both 2-department (1 multi + 1 solo) and 3-department (1 multi + 2 solo where only 1 solo
//   has confirmations) layouts, ensuring org totals minus visible rows cannot isolate a solo row.
// - Residual k = 2 recovery once both masked solo departments have confirmations.
// - `erased_at IS NULL` exclusion from signoff counts, attendance logs, late/early/snapshot
//   metrics, and department rows, while surfacing only an anonymized `retainedLockBlockerCount`
//   signal (plus `totalBlockers`, `canLockTimesheet: false`, and draft task) while unlocked,
//   and clearing it once the period is locked.
// - Stale snapshot missing-checkout blocker detection (`snapshotMissingCheckoutCount`,
//   `canLockTimesheet: false`, department visibility, draft task, VI summary marker).
// - Unpublished month behavior (`hasPeriod: false`, `periodStatus: 'not_published'`, zero
//   signoff/lock-blocker counts while preserving single-person suppression).
// - Strict zero-PII boundary: zero employee names, department names, dispute/resolution notes,
//   erased metrics, UUIDs, or org names across the dispatch payload and staged tasks.
// - AI-off determinism, zero DB side effects, and generic zero-count admin-only task staging
//   (VI/EN) only when `stageTasks: true`.
// - RBAC and tenancy denials matching `hr_operations_pulse` semantics: member, viewer,
//   cross-admin `expectedOwnerUserId`, NULL `expectedOwnerUserId`, real company/member MCP
//   grants, real `member_vy` agent context, cross-org `legalEntityId`, and same-org
//   multi-entity isolation.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under
// test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, memberVyRuntime, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import {
  createDbPool,
  createRawPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type Pack7 = Extract<
  HrVyOpsDispatchResult['pack'],
  { kind: 'timesheet_signoff_and_exceptions_pack' }
>;
type Pack7Dept = Pack7['departments'][number];

const MONTH = '2026-11';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANY_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const NUMERIC_SECRET_RE = /^\d+(\.\d+)?$/;

// Independent expected generic reminder strings so the invariant verifies both safe wording
// (no HR exception kind leakage) and language fidelity (VI vs EN).
const EXPECTED_GENERIC_TASK_TITLE_VI = 'Kiểm tra gói vận hành Nhân sự (chỉ quản trị viên)';
const EXPECTED_GENERIC_TASK_TITLE_EN = 'Review HR operations pack (admin only)';
const EXPECTED_GENERIC_TASK_DESC_VI =
  'Có hạng mục vận hành Nhân sự cần chủ sở hữu hoặc quản trị viên rà soát trong màn hình Nhân sự. Chi tiết và số lượng được ẩn khỏi đầu việc dùng chung để bảo vệ dữ liệu PDPL.';
const EXPECTED_GENERIC_TASK_DESC_EN =
  'An HR operations pack is ready for owner or admin review inside the HR app. Counts and details are omitted from shared tasks to protect PDPL privacy.';

suite('invariant: Vy-to-HR Pack #7 timesheet signoff and exceptions PDPL and RBAC (#14519)', () => {
  const dbName = `ludy_inv_hr_vy_p7_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const companyMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Vy MCP',
      scopes: ['ludy.read'],
      kind: 'company',
    },
  });

  const memberMcp = (userId: string, grantId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: {
      grantId,
      clientId: `client-${grantId}`,
      clientName: 'Member MCP',
      scopes: ['ludy.read'],
      kind: 'member',
    },
  });

  async function expectRefused(
    promise: Promise<unknown>,
    status: number,
    code?: string,
  ): Promise<DomainError> {
    try {
      await promise;
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      const de = err as DomainError;
      expect(de.status).toBe(status);
      if (code !== undefined) expect(de.code).toBe(code);
      return de;
    }
    throw new Error(`Expected DomainError(${status}${code ? `, ${code}` : ''}) but call resolved`);
  }

  function expectPack7(res: HrVyOpsDispatchResult): Pack7 {
    expect(res.kind).toBe('timesheet_signoff_and_exceptions_pack');
    expect(res.pack.kind).toBe('timesheet_signoff_and_exceptions_pack');
    if (res.pack.kind !== 'timesheet_signoff_and_exceptions_pack') {
      throw new Error(`Expected timesheet_signoff_and_exceptions_pack, got ${res.pack.kind}`);
    }
    return res.pack;
  }

  function assertDeptSuppressedNull(dept: Pack7Dept, label: string): void {
    expect(dept, `${label} must be suppressed with all breakdown counts null`).toMatchObject({
      suppressed: true,
      pendingCount: null,
      confirmedCount: null,
      disputedCount: null,
      resolvedCount: null,
      missingCheckoutCount: null,
      lateCount: null,
      earlyLeaveCount: null,
      geofenceKioskAnomalyCount: null,
      pendingCorrectionCount: null,
      pendingOvertimeCount: null,
      art107WarningCount: null,
    });
  }

  function assertNoSecrets(payload: unknown, secrets: readonly string[], label: string): void {
    const serializedFull = JSON.stringify(payload);
    // Strip confirmed random UUID output fields before pure-numeric substring checks and
    // blanket UUID scanning so random legalEntityId/stagedTaskIds never flake while any
    // unexpected UUID (confirmation, attendance log, OT request, employee, dept, period) fails.
    let serializedSanitized = serializedFull;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
      if (typeof clone.legalEntityId === 'string' && UUID_RE.test(clone.legalEntityId)) {
        clone.legalEntityId = '<uuid>';
      }
      if (Array.isArray(clone.stagedTaskIds)) {
        clone.stagedTaskIds = clone.stagedTaskIds.map((id) =>
          typeof id === 'string' && UUID_RE.test(id) ? '<uuid>' : id,
        );
      }
      serializedSanitized = JSON.stringify(clone);
    }
    expect(serializedSanitized, `${label} leaked unexpected UUID`).not.toMatch(UUID_ANY_RE);
    for (const secret of secrets) {
      const haystack = NUMERIC_SECRET_RE.test(secret) ? serializedSanitized : serializedFull;
      expect(haystack, `${label} leaked forbidden value: ${secret}`).not.toContain(secret);
    }
  }

  async function assertGenericZeroCountTask(
    orgId: string,
    taskId: string,
    language: 'vi' | 'en',
    secrets: readonly string[],
    label: string,
  ): Promise<void> {
    const taskRow = (
      await adminPool.query<{
        title: string;
        description: string;
        assignee_position_id: string | null;
      }>(
        `SELECT title, description, assignee_position_id
         FROM ludy_kernel.task
         WHERE org_id = $1 AND id = $2`,
        [orgId, taskId],
      )
    ).rows[0]!;
    expect(taskRow.assignee_position_id, `${label} must be unassigned admin-only`).toBeNull();
    expect(taskRow.title, `${label} must match expected generic ${language} title`).toBe(
      language === 'en' ? EXPECTED_GENERIC_TASK_TITLE_EN : EXPECTED_GENERIC_TASK_TITLE_VI,
    );
    expect(
      taskRow.description,
      `${label} must match expected generic ${language} description`,
    ).toBe(language === 'en' ? EXPECTED_GENERIC_TASK_DESC_EN : EXPECTED_GENERIC_TASK_DESC_VI);
    expect(taskRow.title, `${label} title must contain zero digits`).not.toMatch(/\d/);
    expect(taskRow.description, `${label} description must contain zero digits`).not.toMatch(/\d/);
    assertNoSecrets(taskRow, secrets, label);
  }

  async function mkUser(tag: string): Promise<string> {
    const db = createDb(appPool);
    return upsertIdentity(db, {
      issuer: 'inv-hr-vy-pack7-14519',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@inv-pack7.test`,
      name: null,
    });
  }

  // Fresh owner per org avoids hitting the org_create_per_day = 5 limit.
  async function createCaseOrg(
    name: string,
  ): Promise<{ orgId: string; entityId: string; caseOwner: string }> {
    const caseOwner = await mkUser('case-owner');
    const { orgId } = await createOrg(rt, asUser(caseOwner), name);
    const entityId = (
      await adminPool.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgId],
      )
    ).rows[0]!.id;
    return { orgId, entityId, caseOwner };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' },
      ids,
    );

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 }, ids);
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, ids);
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 }, ids);

    const appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...hrQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all([workerPool?.end(), appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('Case 1: enforces single-person and complementary suppression, erased exclusion, stale snapshot blocker, unpublished month, AI-off determinism, zero PII, zero DB side effects, and generic VI task staging', async () => {
    const orgName = 'Inv Pack7 Timesheet Org A';
    const { orgId, entityId, caseOwner } = await createCaseOrg(orgName);
    const admin = await mkUser('c1-admin');
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [orgId, admin],
    );

    const readiness = await rt.query<HrVyOpsReadinessResult>(
      HR_VY_OPS_READINESS_QUERY,
      {},
      { actor: asUser(admin), orgId },
    );
    expect(readiness.appEnabled).toBe(true);
    expect(readiness.coworkerKey).toBe('gm');
    expect(readiness.supportedPacks).toContain('timesheet_signoff_and_exceptions_pack');

    const deptMultiId = randomUUID();
    const deptSoloId = randomUUID();
    const deptSolo2Id = randomUUID();
    const deptMultiName = 'Engineering Secret 14519';
    const deptSoloName = 'Solo Finance 14519';
    const deptSolo2Name = 'Solo Legal 14519';
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, 'ENG', 'production', $5),
         ($1, $6, $3, $7, 'FIN', 'admin', $5),
         ($1, $8, $3, $9, 'LEG', 'admin', $5)`,
      [
        orgId,
        deptMultiId,
        entityId,
        deptMultiName,
        caseOwner,
        deptSoloId,
        deptSoloName,
        deptSolo2Id,
        deptSolo2Name,
      ],
    );

    const empM1 = randomUUID();
    const empM2 = randomUUID();
    const empSolo = randomUUID();
    const empSolo2 = randomUUID();
    const empErased = randomUUID();
    const nameM1 = 'Nguyen Van One 14519';
    const nameM2 = 'Tran Thi Two 14519';
    const nameSolo = 'Pham Solo 14519';
    const nameSolo2 = 'Le Solo Two 14519';
    const nameErased = 'Erased Ghost 14519';
    const disputeNote = 'Private dispute note for 14519';
    const resolutionNote = 'Private resolution note for 14519';
    const soloDisputeNote = 'Solo employee dispute note for 14519';
    const erasedDisputeNote = 'Erased employee dispute note for 14519';

    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $3, $4, $5, 'active', NULL, NULL, $6),
         ($1, $7, $3, $4, $8, 'active', NULL, NULL, $6),
         ($1, $9, $3, $10, $11, 'active', NULL, NULL, $6),
         ($1, $12, $3, $13, $14, 'active', NULL, NULL, $6),
         ($1, $15, $3, $4, $16, 'ended', '2015-01-01'::date, pg_catalog.now(), $6)`,
      [
        orgId,
        empM1,
        entityId,
        deptMultiId,
        nameM1,
        caseOwner,
        empM2,
        nameM2,
        empSolo,
        deptSoloId,
        nameSolo,
        empSolo2,
        deptSolo2Id,
        nameSolo2,
        empErased,
        nameErased,
      ],
    );

    const periodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, periodId, entityId, MONTH, caseOwner],
    );

    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count,
          status, disputed_at, dispute_reason, resolution_note)
       VALUES
         ($1, $2, $3, $4, $5, $6, 2, 1, 1, 'disputed', pg_catalog.now(), $7, $8),
         ($1, $9, $3, $4, $10, $6, 1, 0, 0, 'pending', NULL, NULL, NULL),
         ($1, $11, $3, $4, $12, $13, 5, 0, 0, 'disputed', pg_catalog.now(), $14, NULL),
         ($1, $15, $3, $4, $16, $6, 99, 99, 99, 'disputed', pg_catalog.now(), $17, NULL)`,
      [
        orgId,
        randomUUID(),
        entityId,
        periodId,
        empM1,
        deptMultiId,
        disputeNote,
        resolutionNote,
        randomUUID(),
        empM2,
        randomUUID(),
        empSolo,
        deptSoloId,
        soloDisputeNote,
        randomUUID(),
        empErased,
        erasedDisputeNote,
      ],
    );

    // Attendance logs: 1 missing checkout + out_of_zone for empM1, plus 1 for empErased (excluded).
    await adminPool.query(
      `INSERT INTO ludy_hr.attendance_log
         (org_id, id, legal_entity_id, employee_id, work_date, checked_in_at, checked_out_at, status, geofence_status, created_by)
       VALUES
         ($1, $2, $3, $4, '2026-11-05'::date, '2026-11-05T01:00:00Z'::timestamptz, NULL, 'missing_checkout', 'out_of_zone', $5),
         ($1, $6, $3, $7, '2026-11-06'::date, '2026-11-06T01:00:00Z'::timestamptz, NULL, 'missing_checkout', 'not_configured', $5)`,
      [orgId, randomUUID(), entityId, empM1, caseOwner, randomUUID(), empErased],
    );

    // Overtime requests: 2 approved (40h) + 1 pending_final (14h) trigger Art. 107 warnings.
    await adminPool.query(
      `INSERT INTO ludy_hr.overtime_request
         (org_id, id, legal_entity_id, employee_id, department_id, month, work_date, hours, day_type, status, created_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, '2026-11-02'::date, 20.00, 'weekday', 'approved', $7),
         ($1, $8, $3, $4, $5, $6, '2026-11-03'::date, 20.00, 'weekday', 'approved', $7),
         ($1, $9, $3, $4, $5, $6, '2026-11-10'::date, 14.00, 'weekday', 'pending_final', $7)`,
      [
        orgId,
        randomUUID(),
        entityId,
        empM1,
        deptMultiId,
        MONTH,
        caseOwner,
        randomUUID(),
        randomUUID(),
      ],
    );

    const periodBefore = (
      await adminPool.query(
        `SELECT status, locked_at, locked_by FROM ludy_hr.timesheet_period WHERE org_id = $1 AND id = $2`,
        [orgId, periodId],
      )
    ).rows;
    const confirmationsBefore = (
      await adminPool.query(
        `SELECT id, status, late_count, early_leave_count, missing_checkout_count,
                dispute_reason, resolution_note, updated_at
         FROM ludy_hr.timesheet_confirmation
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;
    const logsBefore = (
      await adminPool.query(
        `SELECT id, status, geofence_status, updated_at
         FROM ludy_hr.attendance_log
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;
    const otBefore = (
      await adminPool.query(
        `SELECT id, status, hours, updated_at
         FROM ludy_hr.overtime_request
         WHERE org_id = $1
         ORDER BY id`,
        [orgId],
      )
    ).rows;

    const res = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, stageTasks: true, language: 'vi' },
      {
        actor: asUser(admin),
        orgId,
        idempotencyKey: `inv-p7-c1-${randomUUID().slice(0, 8)}`,
      },
    );

    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(false);
    expect(res.autoApproved).toBe(0);
    expect(res.autoTerminated).toBe(0);
    expect(res.outboundSendsCreated).toBe(0);
    expect(res.requiresHumanApproval).toBe(true);
    expect(res.stagedTaskIds).toHaveLength(1);

    const pack = expectPack7(res);
    expect(pack.hasPeriod).toBe(true);
    expect(pack.periodStatus).toBe('published');
    // Erased employee row excluded from signoff and exception totals.
    expect(pack.signoff).toEqual({
      total: 3,
      pending: 1,
      confirmed: 0,
      disputed: 2,
      resolved: 0,
    });
    expect(pack.exceptions).toMatchObject({
      totalBlockers: 7,
      missingCheckoutCount: 1,
      geofenceKioskAnomalyCount: 1,
      pendingOvertimeCount: 1,
      timesheetDisputeCount: 2,
      retainedLockBlockerCount: 1,
      lateCount: 8,
      earlyLeaveCount: 1,
      snapshotMissingCheckoutCount: 1,
      otCapRiskCount: 1,
    });
    expect(pack.anomalyKinds).toEqual([{ kind: 'geofence_outside', count: 1 }]);
    expect(pack.art107Warnings).toEqual(
      expect.arrayContaining([
        { code: 'daily_combined_12h_exceeded', count: 1 },
        { code: 'monthly_ot_exceeded', count: 1 },
      ]),
    );
    // Complementary suppression: 2 solo depts where only 1 has confirmations must also suppress
    // the multi-person dept so org totals minus visible rows cannot isolate the solo row.
    expect(pack.suppressedDepartmentCount).toBe(3);
    expect(pack.departments).toHaveLength(3);
    for (const dept of pack.departments) {
      assertDeptSuppressedNull(dept, `Case 1 ${dept.alias}`);
    }

    const secrets = [
      orgName,
      deptMultiName,
      deptSoloName,
      deptSolo2Name,
      deptMultiId,
      deptSoloId,
      deptSolo2Id,
      periodId,
      empM1,
      empM2,
      empSolo,
      empSolo2,
      empErased,
      nameM1,
      nameM2,
      nameSolo,
      nameSolo2,
      nameErased,
      disputeNote,
      resolutionNote,
      soloDisputeNote,
      erasedDisputeNote,
    ];
    assertNoSecrets(res, secrets, 'Case 1 Pack #7 result');
    const contentSerialized = JSON.stringify({
      pack: res.pack,
      draftTasks: res.draftTasks,
      summaryVi: res.summaryVi,
      summaryEn: res.summaryEn,
    });
    expect(contentSerialized, 'Case 1 leaked erased confirmation metric 99').not.toContain('99');
    await assertGenericZeroCountTask(
      orgId,
      res.stagedTaskIds[0]!,
      'vi',
      secrets,
      'Case 1 staged VI task',
    );

    // Zero DB side effects on timesheet, attendance, or overtime tables.
    expect(
      (
        await adminPool.query(
          `SELECT status, locked_at, locked_by FROM ludy_hr.timesheet_period WHERE org_id = $1 AND id = $2`,
          [orgId, periodId],
        )
      ).rows,
    ).toEqual(periodBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, late_count, early_leave_count, missing_checkout_count,
                  dispute_reason, resolution_note, updated_at
           FROM ludy_hr.timesheet_confirmation
           WHERE org_id = $1
           ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(confirmationsBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, geofence_status, updated_at
           FROM ludy_hr.attendance_log
           WHERE org_id = $1
           ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(logsBefore);
    expect(
      (
        await adminPool.query(
          `SELECT id, status, hours, updated_at
           FROM ludy_hr.overtime_request
           WHERE org_id = $1
           ORDER BY id`,
          [orgId],
        )
      ).rows,
    ).toEqual(otBefore);

    // Unpublished month returns hasPeriod: false cleanly while preserving single-person suppression.
    const emptyRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-08' },
      {
        actor: asUser(admin),
        orgId,
        idempotencyKey: `inv-p7-c1-empty-${randomUUID().slice(0, 8)}`,
      },
    );
    const emptyPack = expectPack7(emptyRes);
    expect(emptyPack.hasPeriod).toBe(false);
    expect(emptyPack.periodStatus).toBe('not_published');
    expect(emptyPack.signoff.total).toBe(0);
    expect(emptyPack.exceptions.retainedLockBlockerCount).toBe(0);
    expect(emptyPack.suppressedDepartmentCount).toBe(2);
    expect(emptyPack.departments).toHaveLength(3);
    expect(emptyPack.departments[0]).toMatchObject({
      alias: 'D1',
      headcount: 2,
      suppressed: false,
      pendingCount: 0,
      confirmedCount: 0,
      disputedCount: 0,
      resolvedCount: 0,
      missingCheckoutCount: 0,
      lateCount: 0,
      earlyLeaveCount: 0,
    });
    assertDeptSuppressedNull(emptyPack.departments[1]!, 'Case 1 unpublished D2');
    assertDeptSuppressedNull(emptyPack.departments[2]!, 'Case 1 unpublished D3');
    assertNoSecrets(emptyRes, secrets, 'Case 1 unpublished month');

    // Stale snapshot blocker: clean attendance logs + confirmed row + missing_checkout_count = 1
    // must still report totalBlockers = 1, D1 missingCheckoutCount = 1, canLockTimesheet = false,
    // and draft a review task with snapshot marker in VI summary.
    const staleMonth = '2026-09';
    const stalePeriodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, stalePeriodId, entityId, staleMonth, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status, confirmed_at, confirmed_by)
       VALUES
         ($1, $2, $3, $4, $5, $6, 0, 0, 1, 'confirmed', pg_catalog.now(), $7),
         ($1, $8, $3, $4, $9, $6, 0, 0, 0, 'confirmed', pg_catalog.now(), $7)`,
      [
        orgId,
        randomUUID(),
        entityId,
        stalePeriodId,
        empM1,
        deptMultiId,
        caseOwner,
        randomUUID(),
        empM2,
      ],
    );
    const staleRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: staleMonth },
      {
        actor: asUser(admin),
        orgId,
        idempotencyKey: `inv-p7-c1-stale-${randomUUID().slice(0, 8)}`,
      },
    );
    const stalePack = expectPack7(staleRes);
    expect(stalePack.canLockTimesheet).toBe(false);
    expect(stalePack.exceptions.missingCheckoutCount).toBe(1);
    expect(stalePack.exceptions.snapshotMissingCheckoutCount).toBe(1);
    expect(stalePack.exceptions.totalBlockers).toBe(1);
    expect(stalePack.exceptions.retainedLockBlockerCount).toBe(0);
    expect(stalePack.suppressedDepartmentCount).toBe(2);
    expect(stalePack.departments[0]).toMatchObject({
      alias: 'D1',
      headcount: 2,
      suppressed: false,
      missingCheckoutCount: 1,
    });
    assertDeptSuppressedNull(stalePack.departments[1]!, 'Case 1 stale D2');
    assertDeptSuppressedNull(stalePack.departments[2]!, 'Case 1 stale D3');
    expect(staleRes.draftTasks).toHaveLength(1);
    expect(staleRes.summaryVi).toContain('snapshot: 1');
    assertNoSecrets(staleRes, [...secrets, stalePeriodId], 'Case 1 stale snapshot');
  }, 60_000);

  it('Case 2: enforces 2-department complementary suppression (1 multi + 1 solo suppresses both)', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack7 Comp 2-Dept Org');
    const deptMulti = randomUUID();
    const deptSolo = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Comp Multi 14519', 'CM', 'production', $4),
         ($1, $5, $3, 'Comp Solo 14519', 'CS', 'admin', $4)`,
      [orgId, deptMulti, entityId, caseOwner, deptSolo],
    );
    const e1 = randomUUID();
    const e2 = randomUUID();
    const e3 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Comp Emp 1', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Comp Emp 2', 'active', NULL, $5),
         ($1, $7, $3, $8, 'Comp Solo Emp', 'active', NULL, $5)`,
      [orgId, e1, entityId, deptMulti, caseOwner, e2, e3, deptSolo],
    );
    const periodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, periodId, entityId, MONTH, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES
         ($1, $2, $3, $4, $5, $6, 2, 0, 0, 'confirmed'),
         ($1, $7, $3, $4, $8, $6, 1, 0, 0, 'confirmed'),
         ($1, $9, $3, $4, $10, $11, 5, 0, 0, 'disputed')`,
      [
        orgId,
        randomUUID(),
        entityId,
        periodId,
        e1,
        deptMulti,
        randomUUID(),
        e2,
        randomUUID(),
        e3,
        deptSolo,
      ],
    );

    const compRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p7-c2-${randomUUID().slice(0, 8)}`,
      },
    );
    const pack = expectPack7(compRes);
    expect(pack.suppressedDepartmentCount).toBe(2);
    expect(pack.departments).toHaveLength(2);
    for (const dept of pack.departments) {
      assertDeptSuppressedNull(dept, `Case 2 ${dept.alias}`);
    }
    assertNoSecrets(
      compRes,
      [
        'Inv Pack7 Comp 2-Dept Org',
        'Comp Multi 14519',
        'Comp Solo 14519',
        'Comp Emp 1',
        'Comp Emp 2',
        'Comp Solo Emp',
        deptMulti,
        deptSolo,
        periodId,
        e1,
        e2,
        e3,
      ],
      'Case 2 complementary suppression',
    );
  }, 60_000);

  it('Case 3: prevents differencing with 2 masked departments until residual k >= 2 (#14215)', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack7 2-Masked 1-Conf Org');
    const dMulti = randomUUID();
    const dSoloA = randomUUID();
    const dSoloB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, 'Multi 14519', 'M1', 'production', $4),
         ($1, $5, $3, 'Solo A 14519', 'SA', 'admin', $4),
         ($1, $6, $3, 'Solo B 14519', 'SB', 'admin', $4)`,
      [orgId, dMulti, entityId, caseOwner, dSoloA, dSoloB],
    );
    const e1 = randomUUID();
    const e2 = randomUUID();
    const eSoloA = randomUUID();
    const eSoloB = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $3, $4, 'Emp Multi 1', 'active', NULL, $5),
         ($1, $6, $3, $4, 'Emp Multi 2', 'active', NULL, $5),
         ($1, $7, $3, $8, 'Emp Solo A', 'active', NULL, $5),
         ($1, $9, $3, $10, 'Emp Solo B', 'active', NULL, $5)`,
      [orgId, e1, entityId, dMulti, caseOwner, e2, eSoloA, dSoloA, eSoloB, dSoloB],
    );
    const periodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, periodId, entityId, MONTH, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES
         ($1, $2, $3, $4, $5, $6, 1, 0, 0, 'confirmed'),
         ($1, $7, $3, $4, $8, $6, 2, 0, 0, 'confirmed'),
         ($1, $9, $3, $4, $10, $11, 7, 3, 0, 'disputed')`,
      [
        orgId,
        randomUUID(),
        entityId,
        periodId,
        e1,
        dMulti,
        randomUUID(),
        e2,
        randomUUID(),
        eSoloA,
        dSoloA,
      ],
    );

    const oneConfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p7-c3-a1-${randomUUID().slice(0, 8)}`,
      },
    );
    const oneConfPack = expectPack7(oneConfRes);
    expect(oneConfPack.suppressedDepartmentCount).toBe(3);
    expect(oneConfPack.departments).toHaveLength(3);
    for (const dept of oneConfPack.departments) {
      assertDeptSuppressedNull(dept, `Case 3 one-conf ${dept.alias}`);
    }
    expect(oneConfPack.departments.filter((d) => !d.suppressed)).toHaveLength(0);
    expect(oneConfPack.signoff).toEqual({
      total: 3,
      pending: 0,
      confirmed: 2,
      disputed: 1,
      resolved: 0,
    });
    const case3Secrets = [
      'Inv Pack7 2-Masked 1-Conf Org',
      'Multi 14519',
      'Solo A 14519',
      'Solo B 14519',
      'Emp Multi 1',
      'Emp Multi 2',
      'Emp Solo A',
      'Emp Solo B',
      dMulti,
      dSoloA,
      dSoloB,
      periodId,
      e1,
      e2,
      eSoloA,
      eSoloB,
    ];
    assertNoSecrets(oneConfRes, case3Secrets, 'Case 3 one-conf');

    // Adding a confirmation for the second solo department yields residual k = 2 across the
    // 2 masked departments, so the multi-person department stays visible again.
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, 0, 'confirmed')`,
      [orgId, randomUUID(), entityId, periodId, eSoloB, dSoloB],
    );
    const twoConfRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p7-c3-a2-${randomUUID().slice(0, 8)}`,
      },
    );
    const twoConfPack = expectPack7(twoConfRes);
    expect(twoConfPack.suppressedDepartmentCount).toBe(2);
    expect(twoConfPack.departments.filter((d) => !d.suppressed)).toHaveLength(1);
    expect(twoConfPack.departments[0]).toMatchObject({
      alias: 'D1',
      headcount: 2,
      suppressed: false,
      confirmedCount: 2,
      lateCount: 3,
    });
    assertDeptSuppressedNull(twoConfPack.departments[1]!, 'Case 3 two-conf D2');
    assertDeptSuppressedNull(twoConfPack.departments[2]!, 'Case 3 two-conf D3');
    assertNoSecrets(twoConfRes, case3Secrets, 'Case 3 two-conf');
  }, 60_000);

  it('Case 4: surfaces erased-employee-only lock blockers without PII or metrics until period is locked (#14215)', async () => {
    const { orgId, entityId, caseOwner } = await createCaseOrg('Inv Pack7 Erased Blocker Org');
    const erasedEmpId = randomUUID();
    const erasedName = 'Erased Only Blocker 14519';
    const erasedReason = 'Private erased blocker note 14519';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES ($1, $2, $3, $4, 'ended', '2015-01-01'::date, pg_catalog.now(), $5)`,
      [orgId, erasedEmpId, entityId, erasedName, caseOwner],
    );
    const periodId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, periodId, entityId, MONTH, caseOwner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id,
          late_count, early_leave_count, missing_checkout_count, status, dispute_reason)
       VALUES ($1, $2, $3, $4, $5, 42, 13, 9, 'pending', $6)`,
      [orgId, randomUUID(), entityId, periodId, erasedEmpId, erasedReason],
    );

    const erasedRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, stageTasks: true },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p7-c4-er-${randomUUID().slice(0, 8)}`,
      },
    );
    const erasedPack = expectPack7(erasedRes);
    expect(erasedPack.canLockTimesheet).toBe(false);
    expect(erasedPack.signoff).toEqual({
      total: 0,
      pending: 0,
      confirmed: 0,
      disputed: 0,
      resolved: 0,
    });
    expect(erasedPack.exceptions).toMatchObject({
      retainedLockBlockerCount: 1,
      totalBlockers: 1,
      lateCount: 0,
      earlyLeaveCount: 0,
      snapshotMissingCheckoutCount: 0,
    });
    expect(erasedPack.departments).toHaveLength(0);
    expect(erasedRes.draftTasks).toHaveLength(1);
    expect(erasedRes.draftTasks[0]).toMatchObject({
      key: 'timesheet.signoff_exceptions_review',
      priority: 'high',
      count: 1,
    });
    expect(erasedRes.stagedTaskIds).toHaveLength(1);
    expect(erasedRes.summaryEn).toContain('retained lock blocker');
    expect(erasedRes.summaryVi).toContain('hồ sơ đã xóa');

    assertNoSecrets(
      erasedRes,
      [erasedEmpId, erasedName, erasedReason, periodId, 'Inv Pack7 Erased Blocker Org'],
      'Case 4 erased lock blocker',
    );
    const erasedContentSerialized = JSON.stringify({
      pack: erasedRes.pack,
      draftTasks: erasedRes.draftTasks,
      summaryVi: erasedRes.summaryVi,
      summaryEn: erasedRes.summaryEn,
    });
    for (const secret of ['42', '13', '9']) {
      expect(erasedContentSerialized, `Case 4 leaked erased metric: ${secret}`).not.toContain(
        secret,
      );
    }
    await assertGenericZeroCountTask(
      orgId,
      erasedRes.stagedTaskIds[0]!,
      'vi',
      [erasedEmpId, erasedName, erasedReason],
      'Case 4 staged task',
    );

    // Once the period is locked, the retained erased confirmation no longer blocks locking.
    await adminPool.query(
      `UPDATE ludy_hr.timesheet_period
       SET status = 'locked', locked_at = pg_catalog.now(), locked_by = $2
       WHERE org_id = $1 AND id = $3`,
      [orgId, caseOwner, periodId],
    );
    const lockedRes = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
      {
        actor: asUser(caseOwner),
        orgId,
        idempotencyKey: `inv-p7-c4-lk-${randomUUID().slice(0, 8)}`,
      },
    );
    const lockedPack = expectPack7(lockedRes);
    expect(lockedPack.periodStatus).toBe('locked');
    expect(lockedPack.exceptions.retainedLockBlockerCount).toBe(0);
    expect(lockedPack.exceptions.totalBlockers).toBe(0);
    expect(lockedRes.draftTasks).toHaveLength(0);
  }, 60_000);

  it('Case 5: denies member, viewer, cross-admin, NULL owner, company/member MCP, member_vy, cross-org entity, isolates same-org entities, and stages generic EN reminder only when requested', async () => {
    const { orgId, entityId: entityA1, caseOwner: owner } = await createCaseOrg(
      'Inv Pack7 RBAC Org',
    );
    const { entityId: otherEntityId } = await createCaseOrg('Inv Pack7 Other Org');
    const adminA = await mkUser('c5-admin-a');
    const adminB = await mkUser('c5-admin-b');
    const member = await mkUser('c5-member');
    const viewer = await mkUser('c5-viewer');
    const entityA2 = randomUUID();
    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();

    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, is_default, created_by)
       VALUES ($1, $2, 'Inv Pack7 Branch 2', false, $3)`,
      [orgId, entityA2, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, adminA, adminB, member, viewer],
    );
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`,
      [orgId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
       VALUES ($1, $2, $3, $4, 'Vy MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'company')`,
      [orgId, companyGrantId, owner, `client-${companyGrantId}`, `oauth-${companyGrantId}`],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
         (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Member MCP', 'client.example.com', ARRAY['ludy.read'], $5, pg_catalog.now(), pg_catalog.now() + interval '30 days', $3, 'member', $3)`,
      [orgId, memberGrantId, owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );

    // Non-admin roles
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(member), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
        { actor: asUser(member), orgId, idempotencyKey: `inv-p7-mem-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: asUser(viewer), orgId }),
      403,
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
        { actor: asUser(viewer), orgId, idempotencyKey: `inv-p7-vw-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );

    // Cross-admin (403) and NULL owner (409) on both readiness and dispatch
    await expectRefused(
      rt.query(
        HR_VY_OPS_READINESS_QUERY,
        { expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.query(
        HR_VY_OPS_READINESS_QUERY,
        { expectedOwnerUserId: null },
        { actor: asUser(adminA), orgId },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, expectedOwnerUserId: adminA },
        { actor: asUser(adminB), orgId, idempotencyKey: `inv-p7-xa-${randomUUID().slice(0, 8)}` },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, expectedOwnerUserId: null },
        { actor: asUser(adminA), orgId, idempotencyKey: `inv-p7-null-${randomUUID().slice(0, 8)}` },
      ),
      409,
      'ROUTINE_OWNER_INELIGIBLE',
    );

    // MCP sealed closed (company + member grants)
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: companyMcp(owner, companyGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
        {
          actor: companyMcp(owner, companyGrantId),
          orgId,
          idempotencyKey: `inv-p7-cmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.query(HR_VY_OPS_READINESS_QUERY, {}, { actor: memberMcp(owner, memberGrantId), orgId }),
      403,
      'FORBIDDEN',
    );
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH },
        {
          actor: memberMcp(owner, memberGrantId),
          orgId,
          idempotencyKey: `inv-p7-mmcp-${randomUUID().slice(0, 8)}`,
        },
      ),
      403,
      'FORBIDDEN',
    );

    // Real member_vy agent context sealed closed
    const started = await workerRt.execute<{ agentId: string; runId: string }>(
      'kernel.member_vy.run.start_daily',
      { userId: owner, feature: 'vy.routine_run', subjectId: randomUUID() },
      { actor: { type: 'system', component: 'vy.routines.worker' }, orgId },
    );
    const vyRt = memberVyRuntime(workerRt, orgId, {
      agentId: started.agentId,
      runId: started.runId,
    });
    await expectRefused(vyRt.query(HR_VY_OPS_READINESS_QUERY, {}), 403);
    await expectRefused(
      vyRt.execute(HR_VY_OPS_DISPATCH_COMMAND, {
        kind: 'timesheet_signoff_and_exceptions_pack',
        month: MONTH,
      }),
      403,
    );

    // Cross-org entity refused cleanly with 404
    await expectRefused(
      rt.execute(
        HR_VY_OPS_DISPATCH_COMMAND,
        { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, legalEntityId: otherEntityId },
        { actor: asUser(owner), orgId, idempotencyKey: `inv-p7-xorg-${randomUUID().slice(0, 8)}` },
      ),
      404,
      'HR_LEGAL_ENTITY_NOT_FOUND',
    );

    // Same-org multi-entity isolation: entityA1 safe 2-person dept vs entityA2 solo dept.
    const deptA1 = randomUUID();
    const deptA2 = randomUUID();
    const deptA1Name = 'Entity A1 Multi Dept 14519';
    const deptA2Name = 'Entity A2 Solo Dept 14519';
    await adminPool.query(
      `INSERT INTO ludy_hr.department (org_id, id, legal_entity_id, name, code, pay_function, created_by)
       VALUES
         ($1, $2, $3, $4, 'A1M', 'production', $5),
         ($1, $6, $7, $8, 'A2S', 'admin', $5)`,
      [orgId, deptA1, entityA1, deptA1Name, owner, deptA2, entityA2, deptA2Name],
    );

    const eA1a = randomUUID();
    const eA1b = randomUUID();
    const eA2 = randomUUID();
    const a2Note = 'Entity A2 secret dispute note 14519';
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee
         (org_id, id, legal_entity_id, department_id, display_name, status, ended_on, created_by)
       VALUES
         ($1, $2, $5, $6, 'Entity A1 Emp A 14519', 'active', NULL, $9),
         ($1, $3, $5, $6, 'Entity A1 Emp B 14519', 'active', NULL, $9),
         ($1, $4, $7, $8, 'Entity A2 Solo Emp 14519', 'active', NULL, $9)`,
      [orgId, eA1a, eA1b, eA2, entityA1, deptA1, entityA2, deptA2, owner],
    );

    const periodA1 = randomUUID();
    const periodA2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_period
         (org_id, id, legal_entity_id, month, status, published_at, published_by, created_by)
       VALUES
         ($1, $2, $3, $4, 'published', pg_catalog.now(), $5, $5),
         ($1, $6, $7, $4, 'published', pg_catalog.now(), $5, $5)`,
      [orgId, periodA1, entityA1, MONTH, owner, periodA2, entityA2],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.timesheet_confirmation
         (org_id, id, legal_entity_id, period_id, employee_id, department_id,
          late_count, early_leave_count, missing_checkout_count, status, disputed_at, dispute_reason)
       VALUES
         ($1, $2, $3, $4, $5, $6, 2, 0, 0, 'confirmed', NULL, NULL),
         ($1, $7, $3, $4, $8, $6, 3, 0, 0, 'confirmed', NULL, NULL),
         ($1, $9, $10, $11, $12, $13, 37, 0, 0, 'disputed', pg_catalog.now(), $14)`,
      [
        orgId,
        randomUUID(),
        entityA1,
        periodA1,
        eA1a,
        deptA1,
        randomUUID(),
        eA1b,
        randomUUID(),
        entityA2,
        periodA2,
        eA2,
        deptA2,
        a2Note,
      ],
    );

    const taskCountBefore = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;

    const resA1 = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      { kind: 'timesheet_signoff_and_exceptions_pack', month: MONTH, legalEntityId: entityA1 },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p7-e1-${randomUUID().slice(0, 8)}` },
    );
    const packA1 = expectPack7(resA1);
    expect(resA1.legalEntityId).toBe(entityA1);
    expect(resA1.stagedTaskIds).toEqual([]);
    expect(packA1.signoff).toEqual({
      total: 2,
      pending: 0,
      confirmed: 2,
      disputed: 0,
      resolved: 0,
    });
    expect(packA1.exceptions.lateCount).toBe(5);
    expect(packA1.suppressedDepartmentCount).toBe(0);
    expect(packA1.departments[0]).toMatchObject({
      alias: 'D1',
      headcount: 2,
      suppressed: false,
      confirmedCount: 2,
      lateCount: 5,
    });
    assertNoSecrets(
      resA1,
      [
        deptA1Name,
        deptA2Name,
        deptA1,
        deptA2,
        eA1a,
        eA1b,
        eA2,
        a2Note,
        'Entity A1 Emp A 14519',
        'Entity A1 Emp B 14519',
        'Entity A2 Solo Emp 14519',
        'Inv Pack7 Branch 2',
      ],
      'Case 5 entityA1 isolation',
    );
    const resA1Content = JSON.stringify({
      pack: resA1.pack,
      draftTasks: resA1.draftTasks,
      summaryVi: resA1.summaryVi,
      summaryEn: resA1.summaryEn,
    });
    expect(resA1Content, 'Case 5 entityA1 leaked entityA2 late count 37').not.toContain('37');

    const resA2NoTask = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'timesheet_signoff_and_exceptions_pack',
        month: MONTH,
        legalEntityId: entityA2,
        stageTasks: false,
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p7-e2-${randomUUID().slice(0, 8)}` },
    );
    const packA2 = expectPack7(resA2NoTask);
    expect(resA2NoTask.legalEntityId).toBe(entityA2);
    expect(resA2NoTask.stagedTaskIds).toEqual([]);
    expect(packA2.signoff).toEqual({
      total: 1,
      pending: 0,
      confirmed: 0,
      disputed: 1,
      resolved: 0,
    });
    expect(packA2.suppressedDepartmentCount).toBe(1);
    expect(packA2.departments).toHaveLength(1);
    assertDeptSuppressedNull(packA2.departments[0]!, 'Case 5 entityA2 D1');
    assertNoSecrets(
      resA2NoTask,
      [
        deptA1Name,
        deptA2Name,
        deptA1,
        deptA2,
        eA1a,
        eA1b,
        eA2,
        a2Note,
        'Entity A1 Emp A 14519',
        'Entity A1 Emp B 14519',
        'Entity A2 Solo Emp 14519',
        'Inv Pack7 Branch 2',
      ],
      'Case 5 entityA2 isolation',
    );

    const taskCountAfterNoStage = (
      await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ludy_kernel.task WHERE org_id = $1`,
        [orgId],
      )
    ).rows[0]!.cnt;
    expect(taskCountAfterNoStage).toBe(taskCountBefore);

    // stageTasks: true with language: 'en' creates strictly one generic zero-count EN reminder.
    const resA2En = await rt.execute<HrVyOpsDispatchResult>(
      HR_VY_OPS_DISPATCH_COMMAND,
      {
        kind: 'timesheet_signoff_and_exceptions_pack',
        month: MONTH,
        legalEntityId: entityA2,
        stageTasks: true,
        language: 'en',
      },
      { actor: asUser(adminA), orgId, idempotencyKey: `inv-p7-e2-en-${randomUUID().slice(0, 8)}` },
    );
    expect(resA2En.stagedTaskIds).toHaveLength(1);
    await assertGenericZeroCountTask(
      orgId,
      resA2En.stagedTaskIds[0]!,
      'en',
      [deptA2Name, a2Note, 'Entity A2 Solo Emp 14519', '37', eA2],
      'Case 5 staged EN task',
    );
  }, 60_000);
});
