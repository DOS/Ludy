// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC micro-enterprise profile DB tests (issue #8905, TT58-1; parent #8461) on PostgreSQL 17.
// Covers eligibility guards (household, TT99), date floor (>= 2026-07-01), fiscal-year-start alignment,
// locked-period refusal, append-only immutability, non-destructive opt-out, role/user-only access,
// metadata-only audit, and cross-org + legal-entity RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Tt58ProfileView } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Circular 58/2026 micro-enterprise profile (#8905)', () => {
  const dbName = `ludy_test_tt58_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@tt58.test`,
      name: null,
    });

  type TestOrg = {
    orgId: string;
    owner: string;
    adminUser: string;
    member: string;
    viewer: string;
    company: string;
    secondCompany: string;
    household: string;
  };

  async function makeOrg(): Promise<TestOrg> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Micro Co ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([
      identity('admin'),
      identity('member'),
      identity('viewer'),
    ]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    const company = (
      await admin((c) =>
        c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]),
      )
    ).rows[0]?.id as string;
    const secondCompany = randomUUID();
    const household = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Branch LLC', 'company', $4), ($1, $3, 'Household Biz', 'household', $4)",
        [orgId, secondCompany, household, owner],
      ),
    );
    return { orgId, owner, adminUser, member, viewer, company, secondCompany, household };
  }

  const exec = <T>(o: TestOrg, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const qry = <T>(o: TestOrg, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function expectCode(promise: Promise<unknown>, code: string) {
    try {
      await promise;
      expect.unreachable(`expected DomainError ${code}`);
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe(code);
    }
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('defaults to TT133, supports append-only opt-in, group changes, and non-destructive opt-out', async () => {
    const o = await makeOrg();

    const initial = await qry<Tt58ProfileView>(o, 'finance.tt58.profile_get', {
      legalEntityId: o.company,
      date: '2027-01-01',
    });
    expect(initial.eligible).toBe(true);
    expect(initial.booksRegime).toBe('tt133');
    expect(initial.active).toBeNull();
    expect(initial.history).toEqual([]);
    expect(initial.earliestEffectiveFrom).toBe('2027-01-01');

    // Owner opts in to Group 1 from 2027-01-01.
    const optedIn = await exec<Tt58ProfileView>(o, 'finance.tt58.profile_set', {
      legalEntityId: o.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'income',
    });
    expect(optedIn.active?.enabled).toBe(true);
    expect(optedIn.active?.vatMethod).toBe('deduction');
    expect(optedIn.active?.citMethod).toBe('income');
    expect(optedIn.history).toHaveLength(1);
    expect(optedIn.earliestEffectiveFrom).toBe('2028-01-01');

    // Duplicate or earlier effective date is refused (append-only order).
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.company,
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'percentage',
        citMethod: 'percentage',
      }),
      'TT58_PROFILE_ORDER',
    );

    // Admin appends Group 4 from 2028-01-01.
    const changed = await exec<Tt58ProfileView>(
      o,
      'finance.tt58.profile_set',
      {
        legalEntityId: o.company,
        effectiveFrom: '2028-01-01',
        enabled: true,
        vatMethod: 'percentage',
        citMethod: 'percentage',
      },
      o.adminUser,
    );
    expect(changed.history).toHaveLength(2);
    expect(changed.active?.vatMethod).toBe('percentage');
    expect(changed.active?.citMethod).toBe('percentage');

    // Non-destructive opt-out from 2029-01-01.
    const optedOut = await exec<Tt58ProfileView>(o, 'finance.tt58.profile_set', {
      legalEntityId: o.company,
      effectiveFrom: '2029-01-01',
      enabled: false,
      vatMethod: 'percentage',
      citMethod: 'percentage',
    });
    expect(optedOut.active?.enabled).toBe(false);
    expect(optedOut.history).toHaveLength(3);

    // Historical reads still see the exact profile in force in each year.
    const in2027 = await qry<Tt58ProfileView>(
      o,
      'finance.tt58.profile_get',
      { legalEntityId: o.company, date: '2027-06-15' },
      o.viewer,
    );
    expect(in2027.active?.enabled).toBe(true);
    expect(in2027.active?.vatMethod).toBe('deduction');
    expect(in2027.active?.citMethod).toBe('income');

    const in2028 = await qry<Tt58ProfileView>(
      o,
      'finance.tt58.profile_get',
      { legalEntityId: o.company, year: 2028 },
      o.member,
    );
    expect(in2028.active?.enabled).toBe(true);
    expect(in2028.active?.vatMethod).toBe('percentage');
    expect(in2028.active?.citMethod).toBe('percentage');

    // Metadata-only audit event recorded.
    const audits = await admin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        "SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.tt58.profile_set' AND outcome = 'ok' ORDER BY occurred_at",
        [o.orgId],
      ),
    );
    expect(audits.rows).toHaveLength(3);
    expect(audits.rows[0]?.detail).toMatchObject({
      legalEntityId: o.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'income',
    });
  });

  it('enforces eligibility guards (household, TT99), date floor, fiscal-year-start alignment, and period locks', async () => {
    const o = await makeOrg();

    // Household entity refused.
    const hhView = await qry<Tt58ProfileView>(o, 'finance.tt58.profile_get', {
      legalEntityId: o.household,
      date: '2027-01-01',
    });
    expect(hhView.eligible).toBe(false);
    expect(hhView.ineligibleReason).toBe('HOUSEHOLD');
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.household,
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'deduction',
        citMethod: 'income',
      }),
      'TT58_HOUSEHOLD_NOT_ELIGIBLE',
    );

    // Date before 2026-07-01 refused.
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.company,
        effectiveFrom: '2026-01-01',
        enabled: true,
        vatMethod: 'deduction',
        citMethod: 'income',
      }),
      'TT58_DATE_BEFORE_EFFECTIVE',
    );

    // Mid-fiscal-year date refused for Dec FY-end org.
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.company,
        effectiveFrom: '2026-07-01',
        enabled: true,
        vatMethod: 'deduction',
        citMethod: 'income',
      }),
      'TT58_NOT_FISCAL_YEAR_START',
    );

    // Non-December fiscal year (end month = 6 -> start 07-01) accepts 2026-07-01.
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.tax_profile WHERE org_id = $1', [o.orgId]);
      await c.query(
        'INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by) VALUES ($1, 6, $2)',
        [o.orgId, o.owner],
      );
    });
    const julStart = await exec<Tt58ProfileView>(o, 'finance.tt58.profile_set', {
      legalEntityId: o.company,
      effectiveFrom: '2026-07-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'percentage',
    });
    expect(julStart.active?.effectiveFrom).toBe('2026-07-01');

    // Reset FY end month to 12 for remaining checks on secondCompany.
    await admin((c) =>
      c.query('UPDATE ludy_kernel.tax_profile SET fiscal_year_end_month = 12 WHERE org_id = $1', [o.orgId]),
    );

    // TT99 entity refused.
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from, created_by) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01', $3)",
        [o.orgId, o.secondCompany, o.owner],
      ),
    );
    const tt99View = await qry<Tt58ProfileView>(o, 'finance.tt58.profile_get', {
      legalEntityId: o.secondCompany,
      date: '2027-01-01',
    });
    expect(tt99View.eligible).toBe(false);
    expect(tt99View.ineligibleReason).toBe('TT99_ACTIVE');
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.secondCompany,
        effectiveFrom: '2027-01-01',
        enabled: true,
        vatMethod: 'deduction',
        citMethod: 'income',
      }),
      'TT58_TT99_NOT_ELIGIBLE',
    );

    // Locked period refuses effective_from <= locked_through.
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through) VALUES ($1, $2, '2026-01-01', '2027-01-31') ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_through = '2027-01-31'",
        [o.orgId, o.company],
      ),
    );
    await expectCode(
      exec(o, 'finance.tt58.profile_set', {
        legalEntityId: o.company,
        effectiveFrom: '2027-01-01',
        enabled: false,
        vatMethod: 'deduction',
        citMethod: 'percentage',
      }),
      'TT58_PROFILE_LOCKED',
    );
  });

  it('enforces role/user-only authorization, append-only DB immutability, and cross-org RLS isolation', async () => {
    const orgA = await makeOrg();
    const orgB = await makeOrg();

    // Member and viewer cannot write.
    await expectCode(
      exec(
        orgA,
        'finance.tt58.profile_set',
        {
          legalEntityId: orgA.company,
          effectiveFrom: '2027-01-01',
          enabled: true,
          vatMethod: 'deduction',
          citMethod: 'income',
        },
        orgA.member,
      ),
      'FORBIDDEN',
    );
    await expectCode(
      exec(
        orgA,
        'finance.tt58.profile_set',
        {
          legalEntityId: orgA.company,
          effectiveFrom: '2027-01-01',
          enabled: true,
          vatMethod: 'deduction',
          citMethod: 'income',
        },
        orgA.viewer,
      ),
      'FORBIDDEN',
    );

    // System actor cannot write (user-only).
    await expectCode(
      rt.execute(
        'finance.tt58.profile_set',
        {
          legalEntityId: orgA.company,
          effectiveFrom: '2027-01-01',
          enabled: true,
          vatMethod: 'deduction',
          citMethod: 'income',
        },
        { actor: { type: 'system', component: 'worker' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
      'FORBIDDEN',
    );

    const saved = await exec<Tt58ProfileView>(orgA, 'finance.tt58.profile_set', {
      legalEntityId: orgA.company,
      effectiveFrom: '2027-01-01',
      enabled: true,
      vatMethod: 'deduction',
      citMethod: 'income',
    });
    const rowId = saved.active?.id as string;

    // Cross-org isolation: orgB cannot see orgA's profile rows or query orgA's legal entity.
    const orgBView = await qry<Tt58ProfileView>(orgB, 'finance.tt58.profile_get', {
      legalEntityId: orgB.company,
      date: '2027-01-01',
    });
    expect(orgBView.history).toEqual([]);
    await expect(
      qry<Tt58ProfileView>(orgB, 'finance.tt58.profile_get', {
        legalEntityId: orgA.company,
        date: '2027-01-01',
      }),
    ).rejects.toThrow();

    // Append-only DB immutability: UPDATE and DELETE are refused for ludy_tenant and even table owner trigger.
    await expect(
      admin((c) =>
        c.query('UPDATE ludy_finance.micro_enterprise_profile SET enabled = false WHERE org_id = $1 AND id = $2', [
          orgA.orgId,
          rowId,
        ]),
      ),
    ).rejects.toThrow();
    await expect(
      admin((c) =>
        c.query('DELETE FROM ludy_finance.micro_enterprise_profile WHERE org_id = $1 AND id = $2', [
          orgA.orgId,
          rowId,
        ]),
      ),
    ).rejects.toThrow();
  });
});
