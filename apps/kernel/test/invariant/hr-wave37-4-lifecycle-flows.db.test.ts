// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37-4 (#13754): Self-contained PostgreSQL 17 security invariant suite for HR lifecycle flow helpers:
// - Worker-only SECURITY DEFINER ludy_hr.flow_lifecycle_candidates_snapshot denies ludy_app and non-system context
// - MANAGERS RBAC (member receives 403) and strict org_id / legal_entity_id isolation on hr.flow.lifecycle_candidates
// - Zero PII, salary, CCCD, BHXH, or bank fields returned by snapshot and query
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type HrFlowLifecycleCandidate } from '@ludy/kernel-contract';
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

const FORBIDDEN_KEYS = new Set([
  'displayName',
  'display_name',
  'name',
  'baseWage',
  'base_wage',
  'probationWage',
  'probation_wage',
  'nationalId',
  'national_id_sealed',
  'bankAccount',
  'bank_account_sealed',
  'address',
  'email',
  'phone',
]);

suite('Wave 37-4 HR lifecycle flow security invariants (#13754)', () => {
  const dbName = `ludy_inv_hr_flows_13754_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let rt: Runtime;
  let ids: DbIdentifiers;
  let owner = '';
  let member = '';
  let orgA = '';
  let orgB = '';
  let entityA1 = '';
  let entityA2 = '';
  let empA1 = '';
  let empA2 = '';
  let empB1 = '';

  const todayIso = vietnamToday();
  const plusDays = (n: number): string => addCalendarDaysIso(todayIso, n)!;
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-app-pw', ludy_worker: 'inv-worker-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.roleName('ludy_app');
    appUrl.password = 'inv-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = ids.roleName('ludy_worker');
    workerUrl.password = 'inv-worker-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 4 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 4 });

    const db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });

    owner = await upsertIdentity(db, {
      issuer: 'inv-hr-flows-13754',
      subject: randomUUID(),
      email: 'owner@inv-13754.test',
      name: 'Owner',
    });
    member = await upsertIdentity(db, {
      issuer: 'inv-hr-flows-13754',
      subject: randomUUID(),
      email: 'member@inv-13754.test',
      name: 'Member',
    });

    ({ orgId: orgA } = await createOrg(rt, asUser(owner), 'Inv HR Flows Org A'));
    ({ orgId: orgB } = await createOrg(rt, asUser(owner), 'Inv HR Flows Org B'));

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgA, member],
    );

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
    const entityB1 = entB1.rows[0]!.id;

    const seed = async (orgId: string, leId: string, displayName: string): Promise<string> => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employee (org_id, id, legal_entity_id, display_name, status, created_by)
         VALUES ($1, $2, $3, $4, 'active', $5)`,
        [orgId, id, leId, displayName, owner],
      );
      await adminPool.query(
        `INSERT INTO ludy_hr.payroll_employment (
           org_id, id, legal_entity_id, employee_id, effective_from, contract_type, region,
           base_wage, term_months, fixed_term_sequence, probation_end_on, probation_wage, created_by
         )
         VALUES ($1, $2, $3, $4, $5, 'fixed_term', 'I', '49000000', 12, 1, $6, '41650000', $7)`,
        [orgId, randomUUID(), leId, id, plusDays(-45), plusDays(9), owner],
      );
      return id;
    };

    empA1 = await seed(orgA, entityA1, 'Secret Name A1');
    empA2 = await seed(orgA, entityA2, 'Secret Name A2');
    empB1 = await seed(orgB, entityB1, 'Secret Name B1');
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

  it('denies ludy_app and non-system worker calls on flow_lifecycle_candidates_snapshot', async () => {
    await expect(
      appPool.query(
        `SELECT employee_id FROM ludy_hr.flow_lifecycle_candidates_snapshot('probation', $1::date, NULL, 60, 25, NULL, NULL)`,
        [todayIso],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      workerPool.query(
        `SELECT employee_id FROM ludy_hr.flow_lifecycle_candidates_snapshot('probation', $1::date, NULL, 60, 25, NULL, NULL)`,
        [todayIso],
      ),
    ).rejects.toThrow(/NO_CONTEXT/i);
  });

  it('enforces MANAGERS RBAC, org/entity scoping, and zero PII/salary keys', async () => {
    await expect(
      rt.query(
        'hr.flow.lifecycle_candidates',
        { kind: 'probation', horizonDays: 60 },
        { actor: asUser(member), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const scoped = await rt.query<HrFlowLifecycleCandidate[]>(
      'hr.flow.lifecycle_candidates',
      { kind: 'probation', legalEntityId: entityA1, horizonDays: 60, limit: 25 },
      { actor: asUser(owner), orgId: orgA },
    );
    expect(scoped.map((r) => r.employeeId)).toEqual([empA1]);
    expect(scoped.map((r) => r.employeeId)).not.toContain(empA2);
    expect(scoped.map((r) => r.employeeId)).not.toContain(empB1);

    const json = JSON.stringify(scoped);
    expect(json).not.toContain('Secret Name');
    expect(json).not.toContain('49000000');
    expect(json).not.toContain('41650000');
    for (const row of scoped) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });
});
