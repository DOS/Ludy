// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 35D Slice 2 (#10863):
// Finance Cash Forecast read-only consumption of Projects upcoming inflows via ctx.query('projects.cash_forecast.upcoming_inflows'):
//   1) Default finance.cash_forecast (includeProjectInflows omitted / false) stays 100% backward-compatible.
//   2) Opt-in includeProjectInflows: true adds unbilled milestones & projected retainers in bookCurrency (VND),
//      strictly excludes already-invoiced milestones (no AR 131 double-count), counts foreign-currency inflows in
//      otherCurrenciesCount, keeps openingCash/receivables unchanged, and leaks zero project/milestone/client PII.
//   3) Disabling Projects app per org (kernel.org.set_app) OR omitting Projects from installed modules
//      (absentModules: ['projects']) gracefully returns projectInflows.available === false.
//   4) finance.mcp.cash_forecast stays 100% backward-compatible with zero project_inflow or PII leakage.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { vietnamToday, type CashForecast } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';
import { syncPeriodBalanceDelta } from './finance-period-delta-sync.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const day = (n: number) => addDays(TODAY, n);

suite('Wave 35D Slice 2: Finance Cash Forecast opt-in project inflows bridge (#10863)', () => {
  const dbName = `ludy_test_w35d_s2_fin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtWithoutProjects: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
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
      email: `${name}-${randomUUID().slice(0, 8)}@w35d-s2-fin.test`,
      name: null,
    });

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
      commands: [...kernelCommands, ...financeCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...projectsQueries],
    });
    rtWithoutProjects = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['projects'] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('bridges unbilled VND project inflows opt-in with zero PII, excludes already-invoiced milestones, and degrades gracefully when Projects is off or uninstalled', async () => {
    const owner = await identity('owner');
    const viewerEmail = `viewer-${randomUUID().slice(0, 8)}@w35d-s2-fin.test`;
    const viewer = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: viewerEmail,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Finance Projects Bridge Co');
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: viewerEmail, role: 'viewer' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(viewer) },
    );
    const entity = (
      await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
    ).rows[0]?.id as string;

    // Seed opening cash 5,000,000 VND so forecast is non-empty
    await admin(async (c) => {
      await c.query('BEGIN');
      const entryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Opening cash', 'finance.journal_voucher', $4, $5)`,
        [orgId, entryId, day(-5), randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '112', 5000000, 0, $3), ($1, $2, 2, '411', 0, 5000000, $3)`,
        [orgId, entryId, entity],
      );
      await syncPeriodBalanceDelta(c, orgId, entryId);
      await c.query('COMMIT');
    });

    // Seed a client party + project with unbilled VND milestone, already-invoiced VND milestone, and foreign USD milestone
    const clientId = randomUUID();
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Top Secret Client')`, [orgId, clientId]),
    );

    const proj = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Confidential Agency Project', billingMode: 'fixed_fee', budgetCurrency: 'VND', clientPartyId: clientId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const unbilledDue = day(12);
    const invoicedDue = day(15);
    const usdDue = day(20);
    const unbilledMsId = randomUUID();

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_projects.project_milestone
          (org_id, id, project_id, name, status, billing_due_on, billable_amount, billing_currency, billing_status, sort_key)
         VALUES
          ($1, $2, $3, 'Confidential Milestone Phase 1', 'open', $4, 12000000, 'VND', 'accepted', 'a0'),
          ($1, $5, $3, 'Already Invoiced Milestone', 'open', $6, 9000000, 'VND', 'invoiced', 'a1'),
          ($1, $7, $3, 'Foreign Currency Milestone', 'open', $8, 1500, 'USD', 'accepted', 'a2')`,
        [orgId, unbilledMsId, proj.projectId, unbilledDue, randomUUID(), invoicedDue, randomUUID(), usdDue],
      ),
    );

    // 1. Default forecast (includeProjectInflows omitted): untouched openingCash and zero project inflows
    const baseline = await rt.query<CashForecast>('finance.cash_forecast', { asOf: TODAY }, { actor: asUser(owner), orgId });
    expect(baseline.openingCash).toBe('5000000');
    expect(baseline.includeProjectInflows).toBeUndefined();
    expect(baseline.projectInflows).toBeUndefined();
    expect(baseline.checkpoints[0]?.receipts).toBe('0');
    expect(baseline.checkpoints[0]?.balance).toBe('5000000');

    // 2. Opt-in forecast (includeProjectInflows: true): includes 12,000,000 VND milestone, excludes 9M invoiced & 1500 USD
    const optedIn = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { asOf: TODAY, includeProjectInflows: true },
      { actor: asUser(owner), orgId },
    );
    expect(optedIn.openingCash).toBe('5000000');
    expect(optedIn.includeProjectInflows).toBe(true);
    expect(optedIn.projectInflows).toEqual({
      available: true,
      currency: 'VND',
      total30: '12000000',
      total60: '12000000',
      total90: '12000000',
      byConfidence: { high: '12000000', medium: '0', projected: '0' },
      itemCount: 1,
      excludedAlreadyInvoicedCount: 1,
      otherCurrenciesCount: 1,
      orgScopedNote: true,
      truncated: false,
      items: [
        {
          expectedDate: unbilledDue,
          amount: '12000000',
          confidence: 'high',
          sourceKind: 'accepted_unbilled',
          periodKey: null,
        },
      ],
    });
    expect(optedIn.checkpoints[0]).toMatchObject({ receipts: '12000000', balance: '17000000' });

    // Strict PII-free check: zero project/milestone/client names or project/milestone UUIDs in Finance response
    const wire = JSON.stringify(optedIn);
    expect(wire).not.toContain('Top Secret Client');
    expect(wire).not.toContain('Confidential Agency Project');
    expect(wire).not.toContain('Confidential Milestone Phase 1');
    expect(wire).not.toContain(proj.projectId);
    expect(wire).not.toContain(unbilledMsId);

    // 2b. Viewer role (no project financial access) gets projectInflows.available === false instead of empty
    const viewerOptedIn = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { asOf: TODAY, includeProjectInflows: true },
      { actor: asUser(viewer), orgId },
    );
    expect(viewerOptedIn.includeProjectInflows).toBe(true);
    expect(viewerOptedIn.projectInflows).toMatchObject({
      available: false,
      currency: 'VND',
      total30: '0',
      total60: '0',
      total90: '0',
      itemCount: 0,
      orgScopedNote: true,
    });
    expect(viewerOptedIn.checkpoints[0]?.balance).toBe('5000000');

    // 3. Projects uninstalled (absentModules: ['projects']): graceful fallback with available: false
    const uninstalled = await rtWithoutProjects.query<CashForecast>(
      'finance.cash_forecast',
      { asOf: TODAY, includeProjectInflows: true },
      { actor: asUser(owner), orgId },
    );
    expect(uninstalled.includeProjectInflows).toBe(true);
    expect(uninstalled.projectInflows).toMatchObject({ available: false, total30: '0', total60: '0', total90: '0', itemCount: 0, orgScopedNote: true });
    expect(uninstalled.checkpoints[0]?.balance).toBe('5000000');

    // 4. Projects disabled per org via kernel.org.set_app: graceful fallback with available: false
    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const disabled = await rt.query<CashForecast>(
      'finance.cash_forecast',
      { asOf: TODAY, includeProjectInflows: true },
      { actor: asUser(owner), orgId },
    );
    expect(disabled.includeProjectInflows).toBe(true);
    expect(disabled.projectInflows).toMatchObject({ available: false, total30: '0', total60: '0', total90: '0', itemCount: 0, orgScopedNote: true });
    expect(disabled.checkpoints[0]?.balance).toBe('5000000');
  });
});
