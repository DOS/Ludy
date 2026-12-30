// SPDX-License-Identifier: AGPL-3.0-only
// Wave 42-5 (#14048): Self-contained PostgreSQL 17 security invariant suite for hr.journey.overdue:
// - Worker-only SECURITY DEFINER ludy_hr.flow_overdue_journey_candidates_snapshot denies ludy_app and non-system context
// - hr.flow.overdue_journey_candidates rejects non-system actors (403)
// - Enforces strict org_id / legal_entity_id isolation, excludes is_sensitive=true, erased employees,
//   undisclosed exit rows (#13735), and >89-day retention-window rows, with zero PII fields leaked
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type HrFlowOverdueJourneyCandidate } from '@ludy/kernel-contract';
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
  'title',
  'description',
  'assignedUserId',
  'assigned_user_id',
  'displayName',
  'display_name',
  'name',
  'baseWage',
  'base_wage',
  'nationalId',
  'bankAccount',
  'email',
  'phone',
]);

suite('invariant: Wave 42-5 hr.journey.overdue snapshot & PDPL isolation (#14048)', () => {
  const dbName = `ludy_inv_hr_jrn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let owner = '';
  let visibleItemId = '';
  let disclosedExitItemId = '';
  let sensitiveItemId = '';
  let undisclosedExitItemId = '';
  let erasedItemId = '';
  let tooOldItemId = '';
  let entityA2ItemId = '';
  let orgBItemId = '';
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
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);
    const commands = [...kernelCommands, ...hrCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...hrQueries];
    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({ commands, queries });

    owner = await upsertIdentity(appDb, {
      issuer: 'inv-hr-jrn-14048',
      subject: randomUUID(),
      email: 'owner@inv-hr-jrn-14048.test',
      name: 'Owner',
    });
    ({ orgId: orgA } = await createOrg(appRt, asUser(owner), 'Inv Journey Org A'));
    ({ orgId: orgB } = await createOrg(appRt, asUser(owner), 'Inv Journey Org B'));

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

    const seedItem = async (
      orgId: string,
      leId: string,
      employeeId: string,
      opts: {
        kind: 'onboarding' | 'exit';
        milestone: 'day_1' | 'exit';
        title: string;
        dueOn: string;
        sensitive?: boolean;
      },
    ): Promise<string> => {
      const id = randomUUID();
      await adminPool.query(
        `INSERT INTO ludy_hr.employee_journey_item (
           org_id, id, legal_entity_id, employee_id, journey_kind, milestone, category,
           title, description, owner_role, due_on, status, is_sensitive, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'paperwork', $7, 'Secret description', 'hr', $8, 'pending', $9, $10)`,
        [orgId, id, leId, employeeId, opts.kind, opts.milestone, opts.title, opts.dueOn, opts.sensitive ?? false, owner],
      );
      return id;
    };

    const empA1 = await seedEmp(orgA, entityA1, 'Secret Name A1');
    const empDisclosed = await seedEmp(orgA, entityA1, 'Secret Disclosed Exit', {
      status: 'ended',
      endedOn: plusDays(-2),
    });
    const empUndisclosed = await seedEmp(orgA, entityA1, 'Secret Undisclosed Exit');
    const empErased = await seedEmp(orgA, entityA1, '[erased]', {
      status: 'ended',
      endedOn: plusDays(-4000),
      erasedAt: new Date().toISOString(),
    });
    const empA2 = await seedEmp(orgA, entityA2, 'Secret Name A2');
    const empB1 = await seedEmp(orgB, entityB1, 'Secret Name B1');

    visibleItemId = await seedItem(orgA, entityA1, empA1, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: 'Secret Title A1',
      dueOn: plusDays(-2),
    });
    disclosedExitItemId = await seedItem(orgA, entityA1, empDisclosed, {
      kind: 'exit',
      milestone: 'exit',
      title: 'Secret Disclosed Exit Title',
      dueOn: plusDays(-3),
    });
    sensitiveItemId = await seedItem(orgA, entityA1, empA1, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: 'Sensitive Item',
      dueOn: plusDays(-5),
      sensitive: true,
    });
    undisclosedExitItemId = await seedItem(orgA, entityA1, empUndisclosed, {
      kind: 'exit',
      milestone: 'exit',
      title: 'Undisclosed Exit Item',
      dueOn: plusDays(-5),
    });
    erasedItemId = await seedItem(orgA, entityA1, empErased, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: '[erased]',
      dueOn: plusDays(-10),
    });
    tooOldItemId = await seedItem(orgA, entityA1, empA1, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: 'Retention expired item',
      dueOn: plusDays(-95),
    });
    entityA2ItemId = await seedItem(orgA, entityA2, empA2, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: 'Branch A2 item',
      dueOn: plusDays(-4),
    });
    orgBItemId = await seedItem(orgB, entityB1, empB1, {
      kind: 'onboarding',
      milestone: 'day_1',
      title: 'Org B item',
      dueOn: plusDays(-4),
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

  it('denies ludy_app and non-system worker calls on flow_overdue_journey_candidates_snapshot', async () => {
    await expect(
      appPool.query(
        `SELECT journey_item_id FROM ludy_hr.flow_overdue_journey_candidates_snapshot($1::date)`,
        [todayIso],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      workerPool.query(
        `SELECT journey_item_id FROM ludy_hr.flow_overdue_journey_candidates_snapshot($1::date)`,
        [todayIso],
      ),
    ).rejects.toThrow(/NO_CONTEXT/i);
  });

  it('rejects non-system callers, isolates org/entity/PDPL exclusions, and leaks zero PII', async () => {
    await expect(
      appRt.execute(
        'hr.flow.overdue_journey_candidates',
        { asOfDate: todayIso },
        { actor: asUser(owner), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const scoped = await workerRt.execute<HrFlowOverdueJourneyCandidate[]>(
      'hr.flow.overdue_journey_candidates',
      { asOfDate: todayIso, legalEntityId: entityA1, limit: 25 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    const found = scoped.map((r) => r.journeyItemId);
    expect(found).toHaveLength(2);
    expect(found).toContain(visibleItemId);
    expect(found).toContain(disclosedExitItemId);
    expect(found).not.toContain(sensitiveItemId);
    expect(found).not.toContain(undisclosedExitItemId);
    expect(found).not.toContain(erasedItemId);
    expect(found).not.toContain(tooOldItemId);
    expect(found).not.toContain(entityA2ItemId);
    expect(found).not.toContain(orgBItemId);

    const json = JSON.stringify(scoped);
    expect(json).not.toContain('Secret Name');
    expect(json).not.toContain('Secret Title');
    expect(json).not.toContain('Secret description');
    for (const row of scoped) {
      for (const key of Object.keys(row)) {
        expect(FORBIDDEN_KEYS.has(key)).toBe(false);
      }
    }
  });
});
