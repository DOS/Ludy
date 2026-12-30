// SPDX-License-Identifier: AGPL-3.0-only
// Follow-up from PR #13775 (Refs #13778, #13735, #13685):
// Self-contained PostgreSQL 17 RLS invariant test for exit journey disclosure gating on
// `ludy_hr.employee_journey_item` (`employee_journey_item_select` policy).
// Verifies:
// - Direct `ludy_tenant` SELECT for a linked `member` with `ended_on IS NULL` returns 0 `exit` rows
//   (including `is_sensitive = false`), while non-sensitive `onboarding` rows remain visible.
// - Direct `ludy_tenant` SELECT for a linked `member` with `ended_on IS NOT NULL` (and `erased_at IS NULL`)
//   returns `is_sensitive = false` `exit` rows and 0 `is_sensitive = true` `exit` rows.
// - `owner` and `admin` see all `exit` rows (sensitive and non-sensitive) before and after `ended_on`.
// - Unlinked `viewer`, cross-org `owner`, and narrowed `le_scope` excluding the employee's entity see 0 rows.
// - After PDPL erasure (`erased_at IS NOT NULL`), the `member` sees 0 `exit` and `onboarding` rows.
// - Product-flow `hr.journey.self_list` matches the pre/post `ended_on` disclosure boundary.
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  HrJourneyCreateFromTemplateResult,
  HrJourneyListResult,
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
import { createSessionStatusSource } from '../../src/sessions.ts';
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
const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));

describe.skipIf(!ADMIN)('HR exit journey ended_on RLS disclosure invariants (#13778)', () => {
  const dbName = `ludy_inv_hr_exit_13778_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let ids: DbIdentifiers;
  let rt: Runtime;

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
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function setupOrg(prefix: string) {
    const tag = `${prefix}-${randomUUID().slice(0, 8)}`;
    const db = createDb(appPool);
    const person = (role: string, name: string) =>
      upsertIdentity(db, {
        issuer: 'inv-hr-exit-13778',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@inv-13778.test`,
        name,
      });

    const owner = await person('owner', 'Owner Exit Inv');
    const admin = await person('admin', 'Admin Exit Inv');
    const member = await person('member', 'Member Exit Inv');
    const otherMember = await person('other-member', 'Unlinked Member Exit Inv');
    const viewer = await person('viewer', 'Viewer Exit Inv');

    const { orgId } = await createOrg(rt, asUser(owner), `Org Exit Inv ${tag}`);
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'),
              ($1, $3, 'member'),
              ($1, $4, 'member'),
              ($1, $5, 'viewer')`,
      [orgId, admin, member, otherMember, viewer],
    );

    const exec = <T>(userId: string, command: string, input: unknown) =>
      rt.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, q: string, input: unknown) =>
      rt.query<T>(q, input, { actor: asUser(userId), orgId });

    const emp = await exec<HrWritten>(owner, 'hr.payroll.employee.add', {
      displayName: 'Tran Thi Minh Thu',
      userId: member,
      employment: {
        effectiveFrom: '2026-12-01',
        contractType: 'indefinite',
        region: 'I',
        baseWage: '15000000',
      },
    });
    const employeeId = emp.employeeId as string;

    const secondLeId = randomUUID();
    await adminPool.query(
      `INSERT INTO ${ids.schema('kernel')}.legal_entity (org_id, id, name, kind, is_default, created_by)
       VALUES ($1, $2, 'Other Branch', 'branch', false, $3)`,
      [orgId, secondLeId, owner],
    );

    return { orgId, owner, admin, member, otherMember, viewer, employeeId, secondLeId, exec, query };
  }

  async function withTenantContext<T>(
    orgId: string,
    userId: string,
    role: 'owner' | 'admin' | 'member' | 'viewer',
    fn: (client: pg.PoolClient) => Promise<T>,
    leScope: readonly string[] = ['*'],
  ): Promise<T> {
    const client = await adminPool.connect();
    let broken = false;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT ${ids.schema('kernel')}.ctx_write($1::jsonb)`, [
        JSON.stringify({ v: 1, org: orgId, actor: 'user', user: userId, role, le_scope: leScope, flags: [] }),
      ]);
      await client.query(`SET LOCAL ROLE ${ids.role('tenant')}`);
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

  async function countJourneyRows(
    client: pg.PoolClient,
    orgId: string,
    employeeId: string,
    whereClause = '',
  ): Promise<number> {
    const extra = whereClause ? `AND ${whereClause}` : '';
    const res = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM ${ids.schema('hr')}.employee_journey_item
        WHERE org_id = $1 AND employee_id = $2 ${extra}`,
      [orgId, employeeId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN as string });
    await rootClient.connect();
    try {
      await rootClient.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootClient.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'inv-app-pw' }, ids);

    const appUrl = new URL(adminUrl);
    appUrl.username = ids.role('app');
    appUrl.password = 'inv-app-pw';

    adminPool = createRawPool({ connectionString: adminUrl, max: 2 });
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, ids);

    rt = new Runtime(createDb(appPool), {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    }).register({
      commands: [...kernelCommands, ...hrCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries],
    });
  }, 420_000);

  afterAll(async () => {
    await Promise.allSettled([adminPool?.end(), appPool?.end()]);
    if (ADMIN) {
      await dropTestDatabase(ADMIN, dbName);
    }
  });

  it('gates direct ludy_tenant RLS SELECT and self_list on exit items by ended_on and is_sensitive, while keeping owner/admin visibility intact', async () => {
    const o = await setupOrg('a');
    const other = await setupOrg('b');

    const onbSeed = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi' },
    );
    expect(onbSeed.insertedCount).toBeGreaterThan(0);

    const exitSeed = await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      { employeeId: o.employeeId, journeyKind: 'exit', anchorDate: '2026-12-20', language: 'en' },
    );
    expect(exitSeed.insertedCount).toBeGreaterThan(0);

    const adminOnb = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
    });
    const onbNonSensitiveCount = adminOnb.items.filter((i) => !i.isSensitive).length;
    expect(adminOnb.total).toBe(onbSeed.insertedCount);
    expect(onbNonSensitiveCount).toBeGreaterThan(0);
    expect(adminOnb.items.some((i) => i.isSensitive)).toBe(true);

    const adminExit = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    const exitTotal = adminExit.total;
    const exitNonSensitiveCount = adminExit.items.filter((i) => !i.isSensitive).length;
    const exitSensitiveCount = adminExit.items.filter((i) => i.isSensitive).length;
    expect(exitTotal).toBe(exitSeed.insertedCount);
    expect(exitNonSensitiveCount).toBeGreaterThan(0);
    expect(exitSensitiveCount).toBeGreaterThan(0);

    // 1. Pre-ended_on (ended_on IS NULL): self_list and direct RLS SELECT hide ALL exit items
    //    (including is_sensitive = false) from the linked member, while onboarding non-sensitive rows remain visible.
    const selfExitBefore = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'exit',
    });
    expect(selfExitBefore.anchorDate).toBeNull();
    expect(selfExitBefore.total).toBe(0);
    expect(selfExitBefore.items).toEqual([]);

    await withTenantContext(o.orgId, o.member, 'member', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(0);
      expect(
        await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = false`),
      ).toBe(0);
      expect(
        await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = true`),
      ).toBe(0);
      expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'onboarding'`)).toBe(
        onbNonSensitiveCount,
      );
      expect(
        await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'onboarding' AND is_sensitive = true`),
      ).toBe(0);
    });

    // Owner and admin see all exit rows (sensitive and non-sensitive) before ended_on.
    for (const [userId, role] of [
      [o.owner, 'owner'],
      [o.admin, 'admin'],
    ] as const) {
      await withTenantContext(o.orgId, userId, role, async (client) => {
        expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(exitTotal);
        expect(
          await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = false`),
        ).toBe(exitNonSensitiveCount);
        expect(
          await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = true`),
        ).toBe(exitSensitiveCount);
      });
    }

    // Unlinked viewer and cross-org owner see 0 rows.
    await withTenantContext(o.orgId, o.viewer, 'viewer', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId)).toBe(0);
    });
    await withTenantContext(other.orgId, other.owner, 'owner', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId)).toBe(0);
    });

    // 2. Post-ended_on (ended_on IS NOT NULL, erased_at IS NULL): member sees non-sensitive exit rows
    //    and 0 sensitive exit rows; owner and admin still see all exit rows.
    await o.exec(o.owner, 'hr.payroll.employee.end', {
      employeeId: o.employeeId,
      endedOn: '2026-12-20',
    });

    const selfExitAfter = await o.query<HrJourneyListResult>(o.member, 'hr.journey.self_list', {
      journeyKind: 'exit',
    });
    expect(selfExitAfter.anchorDate).toBe('2026-12-20');
    expect(selfExitAfter.total).toBe(exitNonSensitiveCount);
    expect(selfExitAfter.items.every((i) => !i.isSensitive)).toBe(true);

    await withTenantContext(o.orgId, o.member, 'member', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(
        exitNonSensitiveCount,
      );
      expect(
        await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = false`),
      ).toBe(exitNonSensitiveCount);
      expect(
        await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = true`),
      ).toBe(0);
    });

    // Narrowed le_scope excluding the employee's legal entity hides exit rows even after ended_on,
    // including for owner/admin (directly tests le_scope on employee_journey_item itself, not only
    // via the payroll_employee subquery in the self-service branch).
    for (const [userId, role] of [
      [o.owner, 'owner'],
      [o.admin, 'admin'],
      [o.member, 'member'],
    ] as const) {
      await withTenantContext(
        o.orgId,
        userId,
        role,
        async (client) => {
          expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(0);
        },
        [o.secondLeId],
      );
    }

    // Owner and admin still see all exit rows after ended_on.
    for (const [userId, role] of [
      [o.owner, 'owner'],
      [o.admin, 'admin'],
    ] as const) {
      await withTenantContext(o.orgId, userId, role, async (client) => {
        expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(exitTotal);
        expect(
          await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit' AND is_sensitive = true`),
        ).toBe(exitSensitiveCount);
      });
    }

    // Unlinked peer member, viewer, and cross-org owner still see 0 rows after ended_on.
    await withTenantContext(o.orgId, o.otherMember, 'member', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(0);
    });
    await withTenantContext(o.orgId, o.viewer, 'viewer', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId)).toBe(0);
    });
    await withTenantContext(other.orgId, other.owner, 'owner', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId)).toBe(0);
    });

    // 3. After PDPL erasure (hr.payroll.employee.erase sets erased_at and clears user_id),
    //    member sees 0 rows while owner/admin retain redacted rows.
    //    (Note: is_self_employee also guards erased_at IS NULL independently.)
    await adminPool.query(
      `UPDATE ${ids.schema('hr')}.payroll_employee
          SET ended_on = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - interval '10 years 1 day')::date
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, o.employeeId],
    );
    await rt.execute(
      'hr.payroll.employee.erase',
      { employeeId: o.employeeId },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );

    await withTenantContext(o.orgId, o.member, 'member', async (client) => {
      expect(await countJourneyRows(client, o.orgId, o.employeeId)).toBe(0);
    });
    for (const [userId, role] of [
      [o.owner, 'owner'],
      [o.admin, 'admin'],
    ] as const) {
      await withTenantContext(o.orgId, userId, role, async (client) => {
        expect(await countJourneyRows(client, o.orgId, o.employeeId, `journey_kind = 'exit'`)).toBe(exitTotal);
      });
    }
  });

  it('enforces write-once immutability on non-null anchor_date via employee_journey_item_write_guard (#13749)', async () => {
    const o = await setupOrg('anchor-guard');

    // Seed exit journey with custom anchorDate (non-null anchor_date).
    await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      { employeeId: o.employeeId, journeyKind: 'exit', anchorDate: '2027-01-10', language: 'en' },
    );
    const exitList = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'exit',
    });
    const anchoredItemId = exitList.items[0]!.id;

    // Seed onboarding journey without custom anchorDate (anchor_date IS NULL).
    await o.exec<HrJourneyCreateFromTemplateResult>(
      o.admin,
      'hr.journey.create_from_template',
      { employeeId: o.employeeId, journeyKind: 'onboarding', language: 'vi' },
    );
    const onbList = await o.query<HrJourneyListResult>(o.admin, 'hr.journey.list', {
      employeeId: o.employeeId,
      journeyKind: 'onboarding',
    });
    const unanchoredItemId = onbList.items[0]!.id;

    // Direct ludy_tenant UPDATE changing or clearing a non-null anchor_date is rejected with 42501.
    await withTenantContext(o.orgId, o.admin, 'admin', async (client) => {
      await expect(
        client.query(
          `UPDATE ${ids.schema('hr')}.employee_journey_item
              SET anchor_date = '2027-03-01'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, anchoredItemId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });
    await withTenantContext(o.orgId, o.admin, 'admin', async (client) => {
      await expect(
        client.query(
          `UPDATE ${ids.schema('hr')}.employee_journey_item
              SET anchor_date = NULL
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, anchoredItemId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Write-once NULL -> custom date backfill is allowed, then locked against further changes
    // in the same transaction (withTenantContext rolls back on exit).
    await withTenantContext(o.orgId, o.admin, 'admin', async (client) => {
      const updated = await client.query<{ anchor_date: string }>(
        `UPDATE ${ids.schema('hr')}.employee_journey_item
            SET anchor_date = '2026-12-15'
          WHERE org_id = $1 AND id = $2
          RETURNING anchor_date::text AS anchor_date`,
        [o.orgId, unanchoredItemId],
      );
      expect(updated.rows[0]?.anchor_date).toBe('2026-12-15');

      await client.query('SAVEPOINT sp_anchor_immutable');
      await expect(
        client.query(
          `UPDATE ${ids.schema('hr')}.employee_journey_item
              SET anchor_date = '2026-12-20'
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, unanchoredItemId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT sp_anchor_immutable');

      await client.query('SAVEPOINT sp_anchor_clear');
      await expect(
        client.query(
          `UPDATE ${ids.schema('hr')}.employee_journey_item
              SET anchor_date = NULL
            WHERE org_id = $1 AND id = $2`,
          [o.orgId, unanchoredItemId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT sp_anchor_clear');
    });
  });
});
