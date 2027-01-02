// SPDX-License-Identifier: AGPL-3.0-only
// Wave 43-5 (#14064): Self-contained PostgreSQL 17 security invariant suite for hr.overtime.cap_warning:
// - Worker-only SECURITY DEFINER ludy_hr.flow_overtime_cap_snapshot denies ludy_app (42501) and non-system context (42501)
// - hr.flow.overtime_cap_warnings rejects non-system actors (403 FORBIDDEN)
// - Enforces strict org_id / legal_entity_id isolation, excludes erased employees (erased_at IS NOT NULL),
//   and returns strictly non-PII aggregate counts (zero employee names, UUIDs, CCCDs, salaries, or individual OT rows)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type HrFlowOvertimeCapWarning } from '@ludy/kernel-contract';
import { addCalendarDaysIso } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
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
  'requestId',
  'request_id',
  'displayName',
  'display_name',
  'name',
  'reason',
  'decisionNote',
  'decision_note',
  'baseWage',
  'base_wage',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
  'hours',
]);

suite('invariant: Wave 43-5 hr.overtime.cap_warning snapshot & PDPL isolation (#14064)', () => {
  const dbName = `ludy_inv_hr_otcap_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let empA1Over = '';
  let empA1Erased = '';
  let empA2Over = '';
  let empB1Over = '';
  const todayIso = vietnamToday();
  const periodMonth = todayIso.slice(0, 7);
  const year = todayIso.slice(0, 4);
  const d1 = `${periodMonth}-01`;
  const d2 = `${periodMonth}-02`;
  const d3 = `${periodMonth}-03`;
  const d4 = `${periodMonth}-04`;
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
      issuer: 'inv-hr-otcap-14064',
      subject: randomUUID(),
      email: 'owner@inv-hr-otcap-14064.test',
      name: 'Owner',
    });
    ({ orgId: orgA } = await createOrg(appRt, asUser(owner), 'Inv OT Cap Org A'));
    ({ orgId: orgB } = await createOrg(appRt, asUser(owner), 'Inv OT Cap Org B'));

    const entA1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgA],
    );
    entityA1 = entA1.rows[0]!.id;
    entityA2 = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'Branch A2', 'branch', false, $3)`,
      [orgA, entityA2, owner],
    );
    const entB1 = await adminPool.query<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1`,
      [orgB],
    );
    entityB1 = entB1.rows[0]!.id;

    const seedEmp = async (
      orgId: string,
      leId: string,
      displayName: string,
      opts?: { status?: 'active' | 'ended'; endedOn?: string | null; erasedAt?: string | null },
    ): Promise<string> => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (
           org_id, id, legal_entity_id, display_name, status, ended_on, erased_at, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          orgId,
          id,
          leId,
          displayName,
          opts?.status ?? 'active',
          opts?.endedOn ?? null,
          opts?.erasedAt ?? null,
          owner,
        ],
      );
      return id;
    };

    const seedOt = async (
      orgId: string,
      leId: string,
      employeeId: string,
      workDate: string,
      hours: string,
      reason: string,
      status = 'approved',
    ): Promise<void> => {
      await adminPool.query(
        `INSERT INTO ludy_hr.overtime_request (
           org_id, id, legal_entity_id, employee_id, month, work_date, hours, day_type, status, reason, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6::date, $7::numeric, 'weekday', $8, $9, $10)`,
        [orgId, randomUUID(), leId, employeeId, workDate.slice(0, 7), workDate, hours, status, reason, owner],
      );
    };

    // Entity A1: 1 active employee near monthly (34h), 1 erased employee with 48h (MUST be excluded).
    empA1Over = await seedEmp(orgA, entityA1, 'Secret Active Near A1');
    await seedOt(orgA, entityA1, empA1Over, d1, '10.00', 'Secret Reason A1-1');
    await seedOt(orgA, entityA1, empA1Over, d2, '10.00', 'Secret Reason A1-2');
    await seedOt(orgA, entityA1, empA1Over, d3, '10.00', 'Secret Reason A1-3');
    await seedOt(orgA, entityA1, empA1Over, d4, '4.00', 'Secret Reason A1-4');
    // Rejected OT MUST be ignored.
    await seedOt(orgA, entityA1, empA1Over, `${year}-01-05`, '20.00', 'Rejected OT', 'rejected');

    empA1Erased = await seedEmp(orgA, entityA1, '[erased]', {
      status: 'ended',
      endedOn: addCalendarDaysIso(todayIso, -4000)!,
      erasedAt: new Date().toISOString(),
    });
    await seedOt(orgA, entityA1, empA1Erased, d1, '24.00', 'Erased OT 1');
    await seedOt(orgA, entityA1, empA1Erased, d2, '24.00', 'Erased OT 2');

    // Entity A2: 1 active employee exceeding monthly (44h) and daily 12h.
    empA2Over = await seedEmp(orgA, entityA2, 'Secret Active Over A2');
    await seedOt(orgA, entityA2, empA2Over, d1, '24.00', 'Secret Reason A2-1');
    await seedOt(orgA, entityA2, empA2Over, d2, '20.00', 'Secret Reason A2-2');

    // Org B: 1 active employee exceeding monthly (46h).
    empB1Over = await seedEmp(orgB, entityB1, 'Secret Active Over B1');
    await seedOt(orgB, entityB1, empB1Over, d1, '24.00', 'Secret Reason B1-1');
    await seedOt(orgB, entityB1, empB1Over, d2, '22.00', 'Secret Reason B1-2');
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

  it('denies ludy_app (42501) and non-system worker calls (42501) on flow_overtime_cap_snapshot', async () => {
    await expect(
      appPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_overtime_cap_snapshot($1::date, NULL)`,
        [todayIso],
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      workerPool.query(
        `SELECT legal_entity_id FROM ludy_hr.flow_overtime_cap_snapshot($1::date, NULL)`,
        [todayIso],
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects non-system callers, isolates org/entity, excludes erased employees, and leaks zero PII', async () => {
    await expect(
      appRt.execute(
        'hr.flow.overtime_cap_warnings',
        { asOfDate: todayIso },
        { actor: asUser(owner), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const scopedA1 = await workerRt.execute<HrFlowOvertimeCapWarning[]>(
      'hr.flow.overtime_cap_warnings',
      { asOfDate: todayIso, legalEntityId: entityA1 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(scopedA1).toEqual([
      {
        legalEntityId: entityA1,
        periodMonth,
        annualCapHours: 200,
        nearMonthlyCount: 1,
        overMonthlyCount: 0,
        nearAnnualCount: 0,
        overAnnualCount: 0,
        overDaily12hCount: 0,
        bucket: 'near',
      },
    ]);

    const allOrgA = await workerRt.execute<HrFlowOvertimeCapWarning[]>(
      'hr.flow.overtime_cap_warnings',
      { asOfDate: todayIso },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(allOrgA.map((r) => r.legalEntityId).sort()).toEqual([entityA1, entityA2].sort());
    expect(allOrgA.map((r) => r.legalEntityId)).not.toContain(entityB1);

    const json = JSON.stringify(allOrgA);
    for (const secret of [
      empA1Over,
      empA1Erased,
      empA2Over,
      empB1Over,
      'Secret Active',
      'Secret Reason',
      'Erased OT',
    ]) {
      expect(json).not.toContain(secret);
    }
    for (const row of allOrgA) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });
});
