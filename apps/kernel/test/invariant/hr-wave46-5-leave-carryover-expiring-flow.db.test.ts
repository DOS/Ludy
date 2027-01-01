// SPDX-License-Identifier: AGPL-3.0-only
// Wave 46-5 (#14248): Self-contained PostgreSQL 17 security invariant suite for hr.leave.carryover_expiring:
// - Worker-only SECURITY DEFINER ludy_hr.flow_leave_carryover_expiring_snapshot denies ludy_app,
//   ludy_tenant, ludy_definer_tenant, and PUBLIC; grants EXECUTE strictly to ludy_worker;
//   denies non-system context (42501)
// - hr.flow.leave_carryover_expiring rejects non-system callers (403 FORBIDDEN)
// - Read-only query hr.flow.leave_carryover_expiring_eval writes zero nested R0 audit_event rows (#14104)
// - Mirrors pre-expiry Q1 consumption from loadTakenDaysBeforeExpiryByEntry (approved annual_leave
//   in [to_year-01..expiry_month] only), ignores post-expiry/unapproved/non-annual leave, excludes
//   non-committed entries and erased/inactive employees
// - Enforces strict org_id / legal_entity_id / active-tenant / hr-app-on isolation and horizon guards
// - Emits strictly non-PII aggregate counts, earliest expiry date, and urgency bucket
//   (zero employee names, zero UUIDs, zero salaries, zero raw individual day balances)
// - Installs leave_carryover_expiring_review (hasAiStep=false, static content-free
//   R1 task + link-only notice, no public channel auto-binding, zero auto-expire/payout mutations)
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
  type FlowDryRunResult,
  type FlowTemplateView,
  type FlowView,
  type HrFlowLeaveCarryoverExpiring,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries, leaveCarryoverExpiryBucketOf } from '@ludy/mod-hr';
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
  'salary',
  'baseWage',
  'base_wage',
  'unusedDays',
  'unused_days',
  'carriedDays',
  'carried_days',
  'usedCarriedDays',
  'used_carried_days',
  'remainingCarriedDays',
  'remaining_carried_days',
  'payoutDays',
  'payout_days',
  'payoutAmount',
  'payout_amount',
  'departmentName',
  'department_name',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
]);

suite('invariant: Wave 46-5 hr.leave.carryover_expiring snapshot & PDPL isolation (#14248)', () => {
  const dbName = `ludy_inv_hr_carryover_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let empA1AtRisk = '';
  let empA1Consumed = '';
  let empA1PostExpiry = '';
  let empA1Erased = '';
  let empA1Ended = '';
  let empA2Overdue = '';
  let empB1 = '';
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
      issuer: 'inv-hr-carryover-14248',
      subject: randomUUID(),
      email: 'owner@inv-hr-carryover-14248.test',
      name: 'Owner',
    });
    ({ orgId: orgA } = await createOrg(appRt, asUser(owner), 'Inv Leave Carryover Org A'));
    ({ orgId: orgB } = await createOrg(appRt, asUser(owner), 'Inv Leave Carryover Org B'));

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

    const seedEmployee = async (
      orgId: string,
      leId: string,
      displayName: string,
      status: 'active' | 'ended' = 'active',
      erased: boolean = false,
    ) => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by
         )
         VALUES (
           $1, $2, $3, $4, $5,
           CASE WHEN $5 = 'ended' THEN '2026-12-31'::date ELSE NULL END,
           CASE WHEN $6 THEN pg_catalog.now() ELSE NULL END,
           $7
         )`,
        [orgId, id, leId, erased ? '[erased]' : displayName, status, erased, owner],
      );
      return id;
    };

    const seedCarryover = async (args: {
      orgId: string;
      leId: string;
      employeeId: string;
      fromYear: number;
      toYear: number;
      unusedDays: string;
      carriedDays: string;
      expiresOn: string;
      status?: 'preview' | 'committed' | 'expired' | 'settled' | 'cancelled';
    }) => {
      const status = args.status ?? 'committed';
      await adminPool.query(
        `INSERT INTO ludy_hr.leave_carryover_entry (
           org_id, id, legal_entity_id, employee_id, from_year, to_year,
           unused_days, carried_days, used_carried_days, expires_on,
           payout_days, payout_amount, max_carryover_days, annual_days_default,
           status, committed_by, committed_at, created_by
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           $7::numeric, $8::numeric, 0, $9::date,
           0, 0, 5, 12,
           $10,
           CASE WHEN $10 = 'preview' THEN NULL ELSE $11::uuid END,
           CASE WHEN $10 = 'preview' THEN NULL ELSE pg_catalog.now() END,
           $11::uuid
         )`,
        [
          args.orgId,
          randomUUID(),
          args.leId,
          args.employeeId,
          args.fromYear,
          args.toYear,
          args.unusedDays,
          args.carriedDays,
          args.expiresOn,
          status,
          owner,
        ],
      );
    };

    const seedLeave = async (args: {
      orgId: string;
      leId: string;
      employeeId: string;
      month: string;
      kind: 'annual_leave' | 'personal_paid' | 'unpaid_leave' | 'opening_balance';
      days: string;
      approved?: boolean;
    }) => {
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_leave_entry (
           org_id, id, legal_entity_id, employee_id, month, kind, days, approved, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8, $9)`,
        [
          args.orgId,
          randomUUID(),
          args.leId,
          args.employeeId,
          args.month,
          args.kind,
          args.days,
          args.approved ?? true,
          owner,
        ],
      );
    };

    // Entity A1 (to_year = 2027, expires 2027-03-31):
    // 1. At risk: carried 5.0, approved annual_leave 2.0 in Feb 2027 -> remaining 3.0 > 0.
    //    Unapproved 3.0 in Mar 2027 and personal_paid 2.0 in Jan 2027 MUST be ignored.
    empA1AtRisk = await seedEmployee(orgA, entityA1, 'Secret Nguyen At Risk');
    await seedCarryover({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1AtRisk,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '6.00',
      carriedDays: '5.00',
      expiresOn: '2027-03-31',
    });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1AtRisk, month: '2027-02', kind: 'annual_leave', days: '2.00', approved: true });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1AtRisk, month: '2027-03', kind: 'annual_leave', days: '3.00', approved: false });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1AtRisk, month: '2027-01', kind: 'personal_paid', days: '2.00', approved: true });

    // 2. Fully consumed before expiry: carried 3.0, approved annual_leave 1.5 in Jan + 1.5 in Mar -> remaining 0 (EXCLUDED).
    empA1Consumed = await seedEmployee(orgA, entityA1, 'Secret Tran Consumed');
    await seedCarryover({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Consumed,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '3.00',
      carriedDays: '3.00',
      expiresOn: '2027-03-31',
    });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1Consumed, month: '2027-01', kind: 'annual_leave', days: '1.50', approved: true });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1Consumed, month: '2027-03', kind: 'annual_leave', days: '1.50', approved: true });

    // 3. Post-expiry leave only: carried 4.0, approved annual_leave 4.0 in Apr 2027 (> 2027-03) -> still at risk (INCLUDED).
    empA1PostExpiry = await seedEmployee(orgA, entityA1, 'Secret Le PostExpiry');
    await seedCarryover({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1PostExpiry,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '4.00',
      carriedDays: '4.00',
      expiresOn: '2027-03-31',
    });
    await seedLeave({ orgId: orgA, leId: entityA1, employeeId: empA1PostExpiry, month: '2027-04', kind: 'annual_leave', days: '4.00', approved: true });

    // 4. Erased employee with committed carryover (seed active first to satisfy z_leave_carryover_insert_guard, then erase) -> EXCLUDED.
    empA1Erased = await seedEmployee(orgA, entityA1, 'Secret Erased', 'active', false);
    await seedCarryover({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Erased,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '5.00',
      carriedDays: '5.00',
      expiresOn: '2027-03-31',
    });
    await adminPool.query(
      `UPDATE ludy_hr.payroll_employee
          SET status = 'ended', ended_on = '2015-12-31'::date, erased_at = pg_catalog.now(), display_name = '[erased]'
        WHERE org_id = $1 AND id = $2`,
      [orgA, empA1Erased],
    );

    // 5. Inactive (ended) employee with committed carryover -> EXCLUDED.
    empA1Ended = await seedEmployee(orgA, entityA1, 'Secret Ended', 'ended', false);
    await seedCarryover({
      orgId: orgA,
      leId: entityA1,
      employeeId: empA1Ended,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '5.00',
      carriedDays: '5.00',
      expiresOn: '2027-03-31',
    });

    // 6. Non-committed statuses (preview, expired, settled, cancelled) on active employees -> EXCLUDED.
    for (const st of ['preview', 'expired', 'settled', 'cancelled'] as const) {
      const empSt = await seedEmployee(orgA, entityA1, `Secret ${st}`);
      await seedCarryover({
        orgId: orgA,
        leId: entityA1,
        employeeId: empSt,
        fromYear: 2026,
        toYear: 2027,
        unusedDays: '5.00',
        carriedDays: '5.00',
        expiresOn: '2027-03-31',
        status: st,
      });
    }

    // Entity A2: both an overdue entry (2027-03-10) AND an expiring-soon entry (2027-03-31)
    // in the same to_year MUST emit separate rows so overdue never masks upcoming expiry alerts.
    empA2Overdue = await seedEmployee(orgA, entityA2, 'Secret Pham Overdue');
    await seedCarryover({
      orgId: orgA,
      leId: entityA2,
      employeeId: empA2Overdue,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '2.50',
      carriedDays: '2.50',
      expiresOn: '2027-03-10',
    });
    const empA2Upcoming = await seedEmployee(orgA, entityA2, 'Secret Hoang Upcoming');
    await seedCarryover({
      orgId: orgA,
      leId: entityA2,
      employeeId: empA2Upcoming,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '3.00',
      carriedDays: '3.00',
      expiresOn: '2027-03-31',
    });

    // Org B: committed entry that MUST never appear in Org A queries.
    empB1 = await seedEmployee(orgB, entityB1, 'Secret Org B Employee');
    await seedCarryover({
      orgId: orgB,
      leId: entityB1,
      employeeId: empB1,
      fromYear: 2026,
      toYear: 2027,
      unusedDays: '5.00',
      carriedDays: '5.00',
      expiresOn: '2027-03-31',
    });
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

  it('grants EXECUTE on flow_leave_carryover_expiring_snapshot strictly to ludy_worker and denies non-system calls', async () => {
    const priv = await adminPool.query<{
      app_ok: boolean;
      tenant_ok: boolean;
      definer_tenant_ok: boolean;
      worker_ok: boolean;
      public_ok: boolean;
    }>(
      `SELECT
         pg_catalog.has_function_privilege($1, 'ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)', 'EXECUTE') AS app_ok,
         pg_catalog.has_function_privilege($2, 'ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)', 'EXECUTE') AS tenant_ok,
         pg_catalog.has_function_privilege($3, 'ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)', 'EXECUTE') AS definer_tenant_ok,
         pg_catalog.has_function_privilege($4, 'ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)', 'EXECUTE') AS worker_ok,
         EXISTS (
           SELECT 1
             FROM pg_catalog.pg_proc p
             CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
            WHERE p.oid = 'ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)'::regprocedure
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
        `SELECT legal_entity_id FROM ludy_hr.flow_leave_carryover_expiring_snapshot('2027-03-01'::date, 30, NULL, NULL)`,
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_leave_carryover_expiring_snapshot('2027-03-01'::date, 30, NULL, NULL)`,
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects non-system callers, isolates org/entity, mirrors Q1 leave math, writes zero R0 audit rows on _eval, and leaks zero PII', async () => {
    await expect(
      appRt.execute(
        'hr.flow.leave_carryover_expiring',
        { asOfDate: '2027-03-01', horizonDays: 30 },
        { actor: asUser(owner), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const beforeAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.leave_carryover_expiring_eval'`,
      [orgA],
    );

    const scopedA1D30 = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 30, legalEntityId: entityA1, toYear: 2027 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedA1D30).toEqual([
      {
        legalEntityId: entityA1,
        toYear: 2027,
        expiringSoonCount: 2,
        expiredUnprocessedCount: 0,
        totalAtRiskCount: 2,
        earliestExpiryOn: '2027-03-31',
        bucket: 'd30',
      },
    ]);

    const afterAudit = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'hr.flow.leave_carryover_expiring_eval'`,
      [orgA],
    );
    expect(afterAudit.rows[0]!.cnt).toBe(beforeAudit.rows[0]!.cnt);

    // Horizon buckets: d14, d7, overdue.
    const a1D14 = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-17', horizonDays: 30, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(a1D14[0]?.bucket).toBe('d14');

    const a1D7 = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-25', horizonDays: 30, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(a1D7[0]?.bucket).toBe('d7');

    // Narrow horizon excludes entries expiring beyond horizonDays.
    const a1TooEarly = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-01', horizonDays: 14, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(a1TooEarly).toEqual([]);

    const allOrgA = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-15', horizonDays: 30 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect([...new Set(allOrgA.map((r) => r.legalEntityId))].sort()).toEqual([entityA1, entityA2].sort());
    expect(allOrgA.map((r) => r.legalEntityId)).not.toContain(entityB1);
    const a2Rows = allOrgA.filter((r) => r.legalEntityId === entityA2);
    expect(a2Rows).toEqual([
      {
        legalEntityId: entityA2,
        toYear: 2027,
        expiringSoonCount: 0,
        expiredUnprocessedCount: 1,
        totalAtRiskCount: 1,
        earliestExpiryOn: '2027-03-10',
        bucket: 'overdue',
      },
      {
        legalEntityId: entityA2,
        toYear: 2027,
        expiringSoonCount: 1,
        expiredUnprocessedCount: 0,
        totalAtRiskCount: 1,
        earliestExpiryOn: '2027-03-31',
        bucket: 'd30',
      },
    ]);

    // Helper parity check.
    expect(
      leaveCarryoverExpiryBucketOf({
        asOfDate: '2027-03-31',
        earliestExpiryOn: '2027-03-31',
        expiredUnprocessedCount: 0,
        expiringSoonCount: 1,
      }),
    ).toBe('d7');

    // Invalid calendar date and out-of-range horizon refused cleanly.
    await expect(
      workerRt.query(
        'hr.flow.leave_carryover_expiring_eval',
        { asOfDate: '2027-02-30', horizonDays: 30 },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 422, code: 'VALIDATION' });

    const wcGuard = await workerPool.connect();
    try {
      await wcGuard.query('BEGIN');
      await wcGuard.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA]);
      const overHorizon = await wcGuard.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_leave_carryover_expiring_snapshot('2027-03-01'::date, 31, NULL, NULL)`,
      );
      expect(overHorizon.rows).toEqual([]);
      await wcGuard.query('ROLLBACK');
    } finally {
      wcGuard.release();
    }

    const json = JSON.stringify(allOrgA);
    for (const secret of [
      empA1AtRisk,
      empA1Consumed,
      empA1PostExpiry,
      empA1Erased,
      empA1Ended,
      empA2Overdue,
      empB1,
      'Secret Nguyen At Risk',
      'Secret Tran Consumed',
      'Secret Le PostExpiry',
      'Secret Pham Overdue',
      'Secret Org B Employee',
      '6.00',
      '5.00',
      '4.00',
      '2.50',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const row of allOrgA) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });

  it('installs leave_carryover_expiring_review with hasAiStep=false, blocks AI with CONFIDENTIAL_AI_BLOCKED, and blocks leaks with PRIVATE_SOURCE_VISIBILITY_LEAK', async () => {
    const templates = await appRt.query<FlowTemplateView[]>(
      'kernel.flow.templates.list',
      {},
      { actor: asUser(owner), orgId: orgA },
    );
    const tpl = templates.find((t) => t.templateKey === 'leave_carryover_expiring_review');
    expect(tpl).toBeDefined();
    expect(tpl!.hasAiStep).toBe(false);
    expect(tpl!.triggerEvent).toBe('hr.leave.carryover_expiring');

    const installed = await appRt.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'leave_carryover_expiring_review', enable: true, legalEntityId: entityA1 },
      { actor: asUser(owner), orgId: orgA },
    );
    expect(installed.status).toBe('enabled');
    expect(installed.steps.map((s) => s.actionType)).toEqual([
      'kernel.flow.create_task',
      'kernel.notification.dispatch',
    ]);
    expect(String(installed.steps[0]?.config.title)).not.toContain('{{');
    expect(String(installed.steps[0]?.config.description)).not.toContain('{{');
    expect(installed.steps[1]?.config).toEqual({ kind: 'kernel.flow_notice' });

    // Seed an entry expiring within 7 days of real VN today so dryRun and hydration find a live row.
    const todayVn = await adminPool.query<{ d: string }>(
      `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d`,
    );
    const todayIso = todayVn.rows[0]!.d;
    const liveYear = Number(todayIso.slice(0, 4));
    const empLive = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
       VALUES ($1, $2, $3, 'Secret Live Q1 Staff', 'active', $4)`,
      [orgA, empLive, entityA1, owner],
    );
    await adminPool.query(
      `INSERT INTO ludy_hr.leave_carryover_entry (
         org_id, id, legal_entity_id, employee_id, from_year, to_year,
         unused_days, carried_days, used_carried_days, expires_on,
         payout_days, payout_amount, max_carryover_days, annual_days_default,
         status, committed_by, committed_at, created_by
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         3.00, 3.00, 0, ($7::date + 5),
         0, 0, 5, 12,
         'committed', $8, pg_catalog.now(), $8
       )`,
      [orgA, randomUUID(), entityA1, empLive, liveYear - 1, liveYear, todayIso, owner],
    );

    // Confirm dryRun runs directly under owner RLS and matches the live row without leaking PII.
    const dryRun = await appRt.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: installed.id, limit: 10 },
      { actor: asUser(owner), orgId: orgA },
    );
    expect(dryRun.checked).toBeGreaterThanOrEqual(1);
    expect(dryRun.matched).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(dryRun)).not.toContain(empLive);
    expect(JSON.stringify(dryRun)).not.toContain(empA1AtRisk);
    expect(JSON.stringify(dryRun)).not.toContain('Secret Live Q1 Staff');
    expect(JSON.stringify(dryRun)).not.toContain('Secret Nguyen At Risk');

    // Custom AI step MUST be blocked with CONFIDENTIAL_AI_BLOCKED (0 LLM calls).
    let aiCalls = 0;
    const forbidAiRunner = {
      executeStep: async () => {
        aiCalls += 1;
        throw new Error('AI runner must never be invoked for hr.leave.carryover_expiring');
      },
    };
    const aiFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Leave Carryover Invariant AI Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.leave.carryover_expiring',
        triggerConfig: { horizonDays: 30 },
        legalEntityId: entityA1,
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { language: 'vi', fallbackText: 'Da chan AI cho canh bao chuyen phep nam.' },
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
    const rawPayload = { legalEntityId: entityA1, toYear: liveYear };
    const parked = await runAutomationFlowJob(
      { runtime: workerRt },
      {
        orgId: orgA,
        flowId: aiFlow.id,
        triggerEventId: eventId,
        triggerEventType: 'hr.leave.carryover_expiring',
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
        triggerEventType: 'hr.leave.carryover_expiring',
        rawPayload,
      },
    );
    expect(aiCalls).toBe(0);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.reasonCode).toBe('CONFIDENTIAL_AI_BLOCKED');

    // Task interpolation of confidential trigger field MUST be refused with PRIVATE_SOURCE_VISIBILITY_LEAK.
    const leakFlow = await appRt.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'HR Leave Carryover Invariant Leak Guard',
        triggerType: 'schedule',
        triggerEvent: 'hr.leave.carryover_expiring',
        triggerConfig: { horizonDays: 30 },
        legalEntityId: entityA1,
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Carryover expiry {{trigger.leaveCarryover.bucket}}' },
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
        triggerEventType: 'hr.leave.carryover_expiring',
        rawPayload,
        deferAiSteps: false,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    // Verify zero auto-expire or payout mutations occurred (ignore the seeded non-committed rows).
    const mutated = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM ludy_hr.leave_carryover_entry
        WHERE org_id = $1 AND status IN ('expired', 'settled')`,
      [orgA],
    );
    // Exactly the 2 terminal rows seeded in beforeAll (expired + settled); zero created by the flow.
    expect(mutated.rows[0]!.cnt).toBe('2');
  });

  it('refuses MODULE_OFF / returns empty rows when hr app is turned off or org is offboarding', async () => {
    await adminPool.query(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['hr']::text[] WHERE org_id = $1`,
      [orgB],
    );
    await expect(
      workerRt.query(
        'hr.flow.leave_carryover_expiring_eval',
        { asOfDate: '2027-03-15', horizonDays: 30 },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toMatchObject({ status: 404, code: 'MODULE_OFF' });

    const wcOff = await workerPool.connect();
    try {
      await wcOff.query('BEGIN');
      await wcOff.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgB]);
      const sqlOffRows = await wcOff.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_leave_carryover_expiring_snapshot('2027-03-15'::date, 30, NULL, NULL)`,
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
    const offboardingRows = await workerRt.query<HrFlowLeaveCarryoverExpiring[]>(
      'hr.flow.leave_carryover_expiring_eval',
      { asOfDate: '2027-03-15', horizonDays: 30 },
      { actor: SYSTEM_ACTOR, orgId: orgB },
    );
    expect(offboardingRows).toEqual([]);
  });
});
