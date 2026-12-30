// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#13832, Refs #13794; mirrored from PR #13804):
// Cross-admin and NULL-owner authorization invariants for kernel.vy.routine.run_now
// on private hr_operations_pulse routines on real PostgreSQL login role ludy_app:
//   (a) Admin B triggering Admin A's private hr_operations_pulse routine receives a clean
//       Vietnamese 403 DomainError (FORBIDDEN), never raw Postgres RLS 42501.
//   (b) A private hr_operations_pulse routine with owner_user_id IS NULL returns
//       409 ROUTINE_OWNER_INELIGIBLE (haltReason: 'owner_removed').
//   (c) Admin A triggering their own private hr_operations_pulse routine succeeds
//       with privateRead: true and sourceScope: 'member_private'.
// Part of the invariant suite: keep self-contained (import only workspace packages under test and ./fixtures/*).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { VyRoutineRunView, VyRoutineView } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('kernel.vy.routine.run_now hr_operations_pulse authorization invariants (#13832)', () => {
  const dbName = `ludy_inv_hr_routine_run_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool | undefined;
  let appRt: Runtime;

  let orgId = '';
  let adminAId = '';
  let adminBId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function runNowFailure(actorId: string, routineId: string, dryRun: boolean): Promise<unknown> {
    try {
      await appRt.execute(
        'kernel.vy.routine.run_now',
        { routineId, dryRun },
        { actor: asUser(actorId), orgId, idempotencyKey: randomUUID() },
      );
      return null;
    } catch (error: unknown) {
      return error;
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });

    dbIds = await admin((c) => resolveDbIdentifiers(c));
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';

    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const appDb = createDb(appPool);

    appRt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    const mkUser = (label: string) =>
      upsertIdentity(appDb, {
        issuer: 'vy-hr-routine-inv',
        subject: randomUUID(),
        email: `${label}-${randomUUID().slice(0, 8)}@vy-hr-inv.test`,
        name: label,
      });

    const ownerId = await mkUser('owner');
    adminAId = await mkUser('admin-a');
    adminBId = await mkUser('admin-b');

    orgId = (await createOrg(appRt, asUser(ownerId), 'HR Routine RunNow Inv Org')).orgId;

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`,
        [orgId, adminAId, adminBId],
      ),
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  }, 60_000);

  it('rejects cross-admin run_now with Vietnamese 403, rejects NULL owner with 409 ROUTINE_OWNER_INELIGIBLE, and allows owner', async () => {
    const hrRoutine = await appRt.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: 'Weekly HR operations pulse',
        description: 'Anonymous aggregate HR counts only',
        instruction: 'Return aggregate anonymous HR counts only.',
        starterKind: 'custom',
        scheduleKind: 'weekly',
        scheduleCron: '0 8 * * 1',
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [
          { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
        ],
      },
      { actor: asUser(adminAId), orgId, idempotencyKey: randomUUID() },
    );

    // (a) Admin B triggering Admin A's private hr_operations_pulse routine gets a clean Vietnamese 403 DomainError (never 42501).
    for (const dryRun of [true, false]) {
      const err = await runNowFailure(adminBId, hrRoutine.id, dryRun);
      expect(err).toBeInstanceOf(DomainError);
      expect(err).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      const message = (err as DomainError).message;
      expect(message).toContain('Chỉ người phụ trách lịch chạy');
      expect(message).not.toContain('42501');
    }

    const runsAfterCrossAdmin = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND routine_id = $2`,
        [orgId, hrRoutine.id],
      ),
    );
    expect(Number(runsAfterCrossAdmin.rows[0]?.n ?? -1)).toBe(0);

    // (c) Admin A succeeds on their own private hr_operations_pulse routine.
    const ownRun = await appRt.execute<VyRoutineRunView>(
      'kernel.vy.routine.run_now',
      { routineId: hrRoutine.id, dryRun: true },
      { actor: asUser(adminAId), orgId, idempotencyKey: randomUUID() },
    );
    expect(ownRun.privateRead).toBe(true);
    expect(ownRun.sourceScope).toBe('member_private');
    expect(ownRun.status).toBe('queued');
    expect(ownRun.ownerUserId).toBe(adminAId);
    expect(ownRun.triggeredByUserId).toBe(adminAId);

    // (b) Defense in depth: an active routine with owner_user_id IS NULL returns 409 ROUTINE_OWNER_INELIGIBLE
    // (normal member removal also halts the routine via trigger and returns 409 ROUTINE_HALTED first).
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.vy_routine SET owner_user_id = NULL WHERE org_id = $1 AND id = $2`, [
        orgId,
        hrRoutine.id,
      ]),
    );

    for (const callerId of [adminBId, adminAId]) {
      const nullOwnerErr = await runNowFailure(callerId, hrRoutine.id, true);
      expect(nullOwnerErr).toBeInstanceOf(DomainError);
      expect(nullOwnerErr).toMatchObject({
        code: 'ROUTINE_OWNER_INELIGIBLE',
        status: 409,
        details: { haltReason: 'owner_removed' },
      });
      expect((nullOwnerErr as DomainError).message).not.toContain('42501');
    }

    const runsAfterNullOwner = await admin((c) =>
      c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_kernel.vy_routine_run WHERE org_id = $1 AND routine_id = $2`,
        [orgId, hrRoutine.id],
      ),
    );
    expect(Number(runsAfterNullOwner.rows[0]?.n ?? -1)).toBe(1);
  });
});
