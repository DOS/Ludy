// SPDX-License-Identifier: AGPL-3.0-only
// Wave 45-4 (#14191): Self-contained PostgreSQL 17 security invariant suite for hr.shift.staffing_gap:
// - Worker-only SECURITY DEFINER ludy_hr.flow_shift_staffing_gap_snapshot denies ludy_app, ludy_tenant,
//   ludy_definer_tenant, and PUBLIC; grants EXECUTE strictly to ludy_worker; denies non-system context (42501)
// - hr.flow.shift_staffing_gaps rejects non-system callers (403 FORBIDDEN)
// - Enforces strict org_id / legal_entity_id / active-tenant / hr-app-on isolation and date span guards
// - Excludes erased employees (erased_at IS NOT NULL) when counting assigned headcount
// - Emits strictly non-PII aggregate counts (zero employee IDs, candidate names, branch/department names)
// - Read-only query hr.flow.shift_staffing_gaps_eval writes zero nested R0 audit_event rows (#14104)
// - Blocks custom AI steps with CONFIDENTIAL_AI_BLOCKED (zero LLM calls) and blocks task interpolation
//   of confidential trigger fields with PRIVATE_SOURCE_VISIBILITY_LEAK
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
} from '@ludy/kernel';
import {
  vietnamToday,
  type FlowView,
  type HrFlowShiftStaffingGap,
} from '@ludy/kernel-contract';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { defaultStaffingGapWeekWindow, hrCommands, hrQueries } from '@ludy/mod-hr';
import { systemMeter } from '../../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../../src/automation-flows-worker.ts';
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

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };
const FORBIDDEN_KEYS = new Set([
  'employeeId',
  'employee_id',
  'displayName',
  'display_name',
  'name',
  'candidates',
  'workLocationId',
  'work_location_id',
  'workLocationName',
  'work_location_name',
  'workLocationCode',
  'work_location_code',
  'departmentId',
  'department_id',
  'departmentName',
  'department_name',
  'shiftCode',
  'shiftName',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
]);

suite('invariant: Wave 45-4 hr.shift.staffing_gap snapshot & PDPL isolation (#14191)', () => {
  const dbName = `ludy_inv_hr_shiftgap_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appRt: Runtime;
  let workerRt: Runtime;
  let ids: DbIdentifiers;
  let orgA = '';
  let orgB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let owner = '';
  let empErased = '';
  let empActive = '';
  const { dateFrom, dateTo } = defaultStaffingGapWeekWindow(vietnamToday());
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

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

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 });
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);
    const commands = [...kernelCommands, ...hrCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries];
    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    owner = await upsertIdentity(appDb, {
      issuer: 'inv-hr-shiftgap-14191',
      subject: randomUUID(),
      email: 'owner@inv-hr-shiftgap-14191.test',
      name: 'Owner',
    });
    ({ orgId: orgA } = await createOrg(appRt, asUser(owner), 'Inv Shift Gap Org A'));
    ({ orgId: orgB } = await createOrg(appRt, asUser(owner), 'Inv Shift Gap Org B'));

    const entA1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgA],
    );
    entityA1 = entA1.rows[0]!.id;
    entityA2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'Secret Branch Entity A2', 'branch', false, $3)`,
      [orgA, entityA2, owner],
    );
    const entB1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgB],
    );
    entityB1 = entB1.rows[0]!.id;

    const seedLocation = async (orgId: string, leId: string, code: string, name: string) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.work_location (org_id, id, legal_entity_id, code, name, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orgId, id, leId, code, name, owner],
      );
      return id;
    };

    const seedShiftTemplate = async (orgId: string, leId: string, code: string, name: string) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.shift_template (
           org_id, id, legal_entity_id, code, name, start_minute, end_minute, break_minutes, created_by
         )
         VALUES ($1, $2, $3, $4, $5, 480, 1020, 60, $6)`,
        [orgId, id, leId, code, name, owner],
      );
      return id;
    };

    const seedTarget = async (
      orgId: string,
      leId: string,
      locId: string,
      tplId: string,
      minHeadcount: number,
      targetHeadcount: number,
      dayOfWeek: number | null,
    ) => {
      await adminPool.query(
        `INSERT INTO ludy_hr.shift_staffing_target (
           org_id, id, legal_entity_id, work_location_id, shift_template_id, day_of_week, min_headcount, target_headcount, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [orgId, randomUUID(), leId, locId, tplId, dayOfWeek, minHeadcount, targetHeadcount, owner],
      );
    };

    const locA1 = await seedLocation(orgA, entityA1, 'Q1', 'Secret Branch Q1');
    const tplA1 = await seedShiftTemplate(orgA, entityA1, 'AM', 'Secret Morning Shift');
    // Only on Monday (day_of_week = 1, matching dateFrom): min 2, target 3.
    await seedTarget(orgA, entityA1, locA1, tplA1, 2, 3, 1);

    empActive = randomUUID();
    empErased = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by)
       VALUES
         ($1, $2, $3, 'Secret Active Staff', 'active', NULL, NULL, $5),
         ($1, $4, $3, '[erased]', 'ended', $6::date, pg_catalog.now(), $5)`,
      [orgA, empActive, entityA1, empErased, owner, addCalendarDaysIso(dateFrom, -4000)!],
    );
    // Active employee fills 1 slot; erased employee MUST be excluded so assigned_count = 1 < min_headcount 2 -> critical!
    await adminPool.query(
      `INSERT INTO ludy_hr.shift_assignment (
         org_id, id, legal_entity_id, employee_id, work_location_id, shift_template_id, work_date, created_by
       )
       VALUES
         ($1, $2, $3, $4, $5, $6, $7::date, $8),
         ($1, $9, $3, $10, $5, $6, $7::date, $8)`,
      [orgA, randomUUID(), entityA1, empActive, locA1, tplA1, dateFrom, owner, randomUUID(), empErased],
    );

    // Entity A2: warn gap only (min 0, target 1, 0 assigned on Monday).
    const locA2 = await seedLocation(orgA, entityA2, 'Q2', 'Secret Branch Q2');
    const tplA2 = await seedShiftTemplate(orgA, entityA2, 'PM', 'Secret Evening Shift');
    await seedTarget(orgA, entityA2, locA2, tplA2, 0, 1, 1);

    // Org B: critical gap that MUST never appear in Org A queries.
    const locB1 = await seedLocation(orgB, entityB1, 'B1', 'Secret Org B Branch');
    const tplB1 = await seedShiftTemplate(orgB, entityB1, 'AM', 'Secret Org B Shift');
    await seedTarget(orgB, entityB1, locB1, tplB1, 1, 2, 1);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('grants EXECUTE on flow_shift_staffing_gap_snapshot strictly to ludy_worker and denies non-system calls', async () => {
    const priv = await adminPool.query<{
      app_ok: boolean;
      tenant_ok: boolean;
      definer_tenant_ok: boolean;
      worker_ok: boolean;
      public_ok: boolean;
    }>(
      `SELECT
         pg_catalog.has_function_privilege($1, 'ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)', 'EXECUTE') AS app_ok,
         pg_catalog.has_function_privilege($2, 'ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)', 'EXECUTE') AS tenant_ok,
         pg_catalog.has_function_privilege($3, 'ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)', 'EXECUTE') AS definer_tenant_ok,
         pg_catalog.has_function_privilege($4, 'ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)', 'EXECUTE') AS worker_ok,
         EXISTS (
           SELECT 1
             FROM pg_catalog.pg_proc p
             CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
            WHERE p.oid = 'ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)'::regprocedure
              AND a.grantee = 0
              AND a.privilege_type = 'EXECUTE'
         ) AS public_ok`,
      [
        ids.roleName('ludy_app'),
        ids.roleName('ludy_tenant'),
        ids.roleName('ludy_definer_tenant'),
        ids.roleName('ludy_worker'),
      ],
    );
    expect(priv.rows[0]).toEqual({
      app_ok: false,
      tenant_ok: false,
      definer_tenant_ok: false,
      worker_ok: true,
      public_ok: false,
    });

    await expect(
      appPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_shift_staffing_gap_snapshot($1::date, $2::date, NULL)`,
        [dateFrom, dateTo],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_shift_staffing_gap_snapshot($1::date, $2::date, NULL)`,
        [dateFrom, dateTo],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects non-system callers, isolates org/entity, excludes erased employees, writes zero R0 audit rows on _eval, and leaks zero PII', async () => {
    await expect(
      appRt.execute(
        'hr.flow.shift_staffing_gaps',
        { dateFrom, dateTo },
        { actor: asUser(owner), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const beforeAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.shift_staffing_gaps_eval'`,
      [orgA],
    );

    const scopedA1 = await workerRt.query<HrFlowShiftStaffingGap[]>(
      'hr.flow.shift_staffing_gaps_eval',
      { dateFrom, dateTo, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedA1).toEqual([
      {
        legalEntityId: entityA1,
        dateFrom,
        dateTo,
        criticalCount: 1,
        warnCount: 0,
        totalGaps: 1,
        bucket: 'critical',
      },
    ]);

    const afterAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.shift_staffing_gaps_eval'`,
      [orgA],
    );
    expect(afterAudit.rows[0]!.cnt).toBe(beforeAudit.rows[0]!.cnt);

    const allOrgA = await workerRt.query<HrFlowShiftStaffingGap[]>(
      'hr.flow.shift_staffing_gaps_eval',
      { dateFrom, dateTo },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(allOrgA.map((r) => r.legalEntityId).sort()).toEqual([entityA1, entityA2].sort());
    expect(allOrgA.map((r) => r.legalEntityId)).not.toContain(entityB1);
    expect(allOrgA.find((r) => r.legalEntityId === entityA2)?.bucket).toBe('warn');

    // Inclusive 31-day boundary (+30) succeeds; 32 inclusive days (+31) is refused by runtime and SQL snapshot.
    const maxInclusiveEnd = addCalendarDaysIso(dateFrom, 30)!;
    const inclusive31Rows = await workerRt.query<HrFlowShiftStaffingGap[]>(
      'hr.flow.shift_staffing_gaps_eval',
      { dateFrom, dateTo: maxInclusiveEnd, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(inclusive31Rows).toHaveLength(1);

    const overInclusiveEnd = addCalendarDaysIso(dateFrom, 31)!;
    await expect(
      workerRt.query(
        'hr.flow.shift_staffing_gaps_eval',
        { dateFrom, dateTo: overInclusiveEnd },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });

    const wcSpan = await workerPool.connect();
    try {
      await wcSpan.query('BEGIN');
      await wcSpan.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      const spanSqlRows = await wcSpan.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_shift_staffing_gap_snapshot($1::date, $2::date, NULL)`,
        [dateFrom, overInclusiveEnd],
      );
      expect(spanSqlRows.rows).toEqual([]);
      await wcSpan.query('ROLLBACK');
    } finally {
      wcSpan.release();
    }

    const json = JSON.stringify(allOrgA);
    for (const secret of [
      empActive,
      empErased,
      'Secret Active Staff',
      'Secret Branch Q1',
      'Secret Branch Q2',
      'Secret Org B Branch',
      'Secret Morning Shift',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const row of allOrgA) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });

  it('blocks custom AI steps with CONFIDENTIAL_AI_BLOCKED and blocks confidential trigger interpolation with PRIVATE_SOURCE_VISIBILITY_LEAK', async () => {
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.shift.staffing_gap');
      },
    };
    const aiFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Shift Gap Invariant AI Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.shift.staffing_gap',
        legalEntityId: entityA1,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { language: 'vi', fallbackText: 'Da chan AI cho canh bao thieu nhan su ca.' },
          },
          {
            id: 'notify',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA },
    );
    await appRt.execute('kernel.flow.enable', { flowId: aiFlow.id }, { actor: asUser(owner), orgId: orgA });

    const eventId = randomUUID();
    const rawPayload = { legalEntityId: entityA1, dateFrom, dateTo };
    const parked = await runAutomationFlowJob(
      { runtime: workerRt },
      {
        orgId: orgA,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload,
      },
    );
    expect(parked.status).toBe('waiting_ai');

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: workerRt,
        flowAiRunner: forbidAiRunner,
        aiMeter: systemMeter(workerRt, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId: orgA,
        flowId: aiFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: eventId,
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload,
      },
    );
    expect(aiCalls).toBe(0);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    const leakFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Shift Gap Invariant Leak Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.shift.staffing_gap',
        legalEntityId: entityA1,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Shift gap {{trigger.staffingGap.bucket}}' },
          },
        ],
      },
      { actor: asUser(owner), orgId: orgA },
    );
    await appRt.execute('kernel.flow.enable', { flowId: leakFlow.id }, { actor: asUser(owner), orgId: orgA });
    const leakRes = await workerRt.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'hr.shift.staffing_gap',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
  });

  it('refuses MODULE_OFF / returns empty rows when hr app is turned off or org is offboarding', async () => {
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[] WHERE org_id = $1`,
      [orgB],
    );
    // Runtime refuses hr.* queries with MODULE_OFF (404) before reaching the handler.
    await expect(
      workerRt.query(
        'hr.flow.shift_staffing_gaps_eval',
        { dateFrom, dateTo },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });

    // SQL snapshot guard independently returns zero rows when hr is in apps_off.
    const wcOff = await workerPool.connect();
    try {
      await wcOff.query('BEGIN');
      await wcOff.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgB]);
      const sqlOffRows = await wcOff.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_shift_staffing_gap_snapshot($1::date, $2::date, NULL)`,
        [dateFrom, dateTo],
      );
      expect(sqlOffRows.rows).toEqual([]);
      await wcOff.query('ROLLBACK');
    } finally {
      wcOff.release();
    }

    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY[]::text[] WHERE org_id = $1`,
      [orgB],
    );
    const slugRow = await adminPool.query<{ slug: string }>(
      `SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1`,
      [orgB],
    );
    await appRt.execute(
      'kernel.org.offboard',
      { confirmSlug: slugRow.rows[0]!.slug },
      {
        actor: {
          type: 'user',
          userId: owner,
          aal: 'aal2',
          sessionId: randomUUID(),
          mfaAt: Math.floor(Date.now() / 1000),
        },
        orgId: orgB,
      },
    );
    const offboardingRows = await workerRt.query<HrFlowShiftStaffingGap[]>(
      'hr.flow.shift_staffing_gaps_eval',
      { dateFrom, dateTo },
      { actor: SYSTEM_ACTOR, orgId: orgB },
    );
    expect(offboardingRows).toEqual([]);
  });
});
