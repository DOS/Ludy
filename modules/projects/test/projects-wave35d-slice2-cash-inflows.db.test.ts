// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 35D Slice 2 (#10863):
// projects.cash_forecast.upcoming_inflows read-only cross-module contract query:
//   1) Static boundary guard: zero ludy_finance SQL and zero finance module imports.
//   2) Unbilled milestones (high/medium confidence) + projected future retainer cycles (monthly & quarterly).
//   3) Strict double-count exclusion: billing_status IN (invoiced, partially_collected, collected),
//      finance_draft_id IS NOT NULL, or billed_amount > 0 are excluded and counted.
//   4) Retainer cycle deduplication by periodKey/window and retainer_renewal_on cap.
//   5) Currency isolation (VND vs USD) and otherCurrenciesCount without mixing currencies.
//   6) summaryOnly: true strictly omits projectName, milestoneName, clientName, projectId, milestoneId.
//   7) Manager-only visibility (owner/admin/project-owner only; member non-owner & viewer see nothing) and cross-org RLS.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectCashForecastUpcomingInflowsResult,
  type ProjectCashForecastUpcomingInflowsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const CASH_INFLOWS_SOURCE = fileURLToPath(new URL('../src/retainer-cash-inflows.ts', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('Wave 35D Slice 2 projects boundary guard (#10863)', () => {
  it('contains zero cross-schema Finance SQL and zero imports from finance modules', () => {
    const rawSource = readFileSync(CASH_INFLOWS_SOURCE, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_finance\b/);
    expect(codeOnly).not.toMatch(/modules\/finance|@ludy\/mod-finance/);
  });
});

suite('Wave 35D Slice 2: projects.cash_forecast.upcoming_inflows (#10863)', () => {
  const dbName = `ludy_test_w35d_s2_proj_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let db: Db;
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
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: QueryClient) => Promise<T>): Promise<T> {
    const client = await adminPool!.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function newPerson(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w35d-s2.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'crove-auth',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { email, userId };
  }

  async function inviteAndAccept(
    ownerId: string,
    orgId: string,
    email: string,
    userId: string,
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown = {}) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = createPool({ connectionString: ADMIN as string, max: 1 });
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'w35d-s2-app-pw', ludy_worker: 'w35d-s2-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w35d-s2-app-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(appPool);

    rt = new Runtime(db, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }, 60_000);

  it('computes 30/60/90-day buckets, enforces double-count exclusion, retainer dedup, currency isolation, PII-free summaryOnly, and RBAC/RLS', async () => {
    const owner = await newPerson('owner');
    const member = await newPerson('member');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Agency Cash Bridge');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org Cash Bridge');

    await inviteAndAccept(owner.userId, orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    const clientId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Secret Client Acme')`,
        [orgId, clientId],
      ),
    );

    // 1. Active fixed-fee VND project (owned by owner) with unbilled + excluded already-invoiced milestones
    const fixedProj = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Secret Fixed Website',
      billingMode: 'fixed_fee',
      budgetCurrency: 'VND',
      clientPartyId: clientId,
    });

    // 2. Active monthly VND retainer project (owned by owner) with materialized 2026-12 + archived 2027-01 + projected 2027-02
    const retainerVnd = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Secret VND Retainer',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      clientPartyId: clientId,
    });
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: retainerVnd.projectId,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '20000000',
      feeCurrency: 'VND',
      renewalOn: '2027-02-28',
    });

    // 2b. Active retainer with feeAmount set but cadence still NULL: must NOT default to monthly
    const retainerNoCadence = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Unconfigured Retainer',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
    });
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.project SET retainer_fee_amount = 9999999, retainer_cadence = NULL WHERE org_id = $1 AND id = $2`,
        [orgId, retainerNoCadence.projectId],
      ),
    );

    // 3. Active USD project owned by member (tests currency isolation + member-owner visibility)
    const usdProj = await exec<{ projectId: string }>(orgId, member.userId, 'projects.project.create', {
      name: 'Member USD Sprint',
      billingMode: 'fixed_fee',
      budgetCurrency: 'USD',
    });

    const AS_OF = '2026-12-10';

    // Seed milestones directly to exercise all billing_status, finance_draft_id, billed_amount, and retainer dedup paths
    const msAcceptedId = randomUUID();
    const msScheduledId = randomUUID();
    const msInvoicedId = randomUUID();
    const msDraftLinkedId = randomUUID();
    const msBilledAmountId = randomUUID();
    const msRetainerDecId = randomUUID();
    const msRetainerJanArchivedId = randomUUID();
    const msUsdId = randomUUID();
    const draftId = randomUUID();

    await withAdmin(async (c) => {
      // High confidence: accepted unbilled in d30 (2026-12-20)
      await c.query(
        `INSERT INTO ludy_projects.project_milestone
          (org_id, id, project_id, name, status, target_on, billing_due_on, billable_amount, billing_currency, billing_status, sort_key)
         VALUES
          ($1, $2, $3, 'Secret Milestone Accepted', 'open', '2026-12-20', '2026-12-20', 10000000, 'VND', 'accepted', 'a0'),
          ($1, $4, $3, 'Scheduled Phase 2', 'open', '2027-01-15', NULL, 15000000, 'VND', 'none', 'a1'),
          ($1, $5, $3, 'Already Invoiced AR 131', 'open', '2026-12-18', '2026-12-18', 30000000, 'VND', 'invoiced', 'a2'),
          ($1, $6, $3, 'Draft Linked In Finance', 'open', '2026-12-22', '2026-12-22', 12000000, 'VND', 'accepted', 'a3'),
          ($1, $7, $3, 'Partially Billed Amount', 'open', '2026-12-25', '2026-12-25', 8000000, 'VND', 'accepted', 'a4')`,
        [orgId, msAcceptedId, fixedProj.projectId, msScheduledId, msInvoicedId, msDraftLinkedId, msBilledAmountId],
      );
      await c.query(
        `UPDATE ludy_projects.project_milestone SET finance_draft_id = $2 WHERE org_id = $1 AND id = $3`,
        [orgId, draftId, msDraftLinkedId],
      );
      await c.query(
        `UPDATE ludy_projects.project_milestone SET billed_amount = 2000000 WHERE org_id = $1 AND id = $2`,
        [orgId, msBilledAmountId],
      );

      // Materialized 2026-12 retainer milestone (already collected -> excluded AND dedupes 2026-12)
      // plus archived unbilled 2027-01 retainer milestone (excluded from inflows AND dedupes 2027-01 so it is never re-projected!)
      await c.query(
        `INSERT INTO ludy_projects.project_milestone
          (org_id, id, project_id, name, status, billing_due_on, billable_amount, billing_currency, billing_status,
           retainer_period_key, retainer_period_start_on, retainer_period_end_on, sort_key)
         VALUES
          ($1, $2, $3, 'Gói định kỳ 2026-12', 'open', '2026-12-31', 20000000, 'VND', 'collected',
           '2026-12', '2026-12-01', '2026-12-31', 'a0'),
          ($1, $4, $3, 'Gói định kỳ 2027-01 (đã lưu trữ)', 'archived', '2027-01-31', 20000000, 'VND', 'none',
           '2027-01', '2027-01-01', '2027-01-31', 'a1')`,
        [orgId, msRetainerDecId, retainerVnd.projectId, msRetainerJanArchivedId],
      );

      // USD milestone on member's project in d30 (2026-12-28)
      await c.query(
        `INSERT INTO ludy_projects.project_milestone
          (org_id, id, project_id, name, status, billing_due_on, billable_amount, billing_currency, billing_status, sort_key)
         VALUES
          ($1, $2, $3, 'USD Delivery', 'open', '2026-12-28', 2500.50, 'USD', 'invoice_proposed', 'a0')`,
        [orgId, msUsdId, usdProj.projectId],
      );
    });

    // A. Owner full view (all currencies, summaryOnly: false)
    const full = await query<ProjectCashForecastUpcomingInflowsResult>(
      orgId,
      owner.userId,
      'projects.cash_forecast.upcoming_inflows',
      { asOf: AS_OF, horizonDays: 90, summaryOnly: false },
    );
    expect(() => zProjectCashForecastUpcomingInflowsResult.parse(full)).not.toThrow();
    expect(full.canManageAny).toBe(true);
    expect(full.excludedAlreadyInvoicedCount).toBe(4); // invoiced (30M) + draftLinked (12M) + billedAmount (8M) + collected retainer (20M) = 70M
    expect(full.excludedAlreadyInvoicedAmount).toBe('70000000');
    expect(full.otherCurrenciesCount).toBe(0);

    // Expected items:
    // - 2026-12-20 VND 10M (high / accepted_unbilled) [d30]
    // - 2026-12-28 USD 2500.5 (high / invoice_proposed) [d30]
    // - 2027-01-15 VND 15M (medium / scheduled_milestone, via target_on fallback) [d60]
    // - 2027-02-28 VND 20M (projected / projected_retainer for 2027-02; 2026-12 collected deduped; 2027-01 archived deduped; null-cadence skipped) [d90]
    expect(full.items).toHaveLength(4);
    expect(full.items.map((i) => [i.expectedDate, i.currency, i.amount, i.confidence, i.sourceKind])).toEqual([
      ['2026-12-20', 'VND', '10000000', 'high', 'accepted_unbilled'],
      ['2026-12-28', 'USD', '2500.5', 'high', 'invoice_proposed'],
      ['2027-01-15', 'VND', '15000000', 'medium', 'scheduled_milestone'],
      ['2027-02-28', 'VND', '20000000', 'projected', 'projected_retainer'],
    ]);
    expect(full.buckets).toEqual([
      {
        currency: 'VND',
        d30: { total: '10000000', high: '10000000', medium: '0', projected: '0', itemCount: 1 },
        d60: { total: '25000000', high: '10000000', medium: '15000000', projected: '0', itemCount: 2 },
        d90: { total: '45000000', high: '10000000', medium: '15000000', projected: '20000000', itemCount: 3 },
      },
      {
        currency: 'USD',
        d30: { total: '2500.5', high: '2500.5', medium: '0', projected: '0', itemCount: 1 },
        d60: { total: '2500.5', high: '2500.5', medium: '0', projected: '0', itemCount: 1 },
        d90: { total: '2500.5', high: '2500.5', medium: '0', projected: '0', itemCount: 1 },
      },
    ]);

    // B. Finance consumption mode: currency = 'VND', summaryOnly = true (zero PII leakage + otherCurrenciesCount = 1)
    const summaryVnd = await query<ProjectCashForecastUpcomingInflowsResult>(
      orgId,
      owner.userId,
      'projects.cash_forecast.upcoming_inflows',
      { asOf: AS_OF, horizonDays: 90, currency: 'VND', summaryOnly: true },
    );
    expect(summaryVnd.items).toHaveLength(3);
    expect(summaryVnd.otherCurrenciesCount).toBe(1);
    expect(summaryVnd.excludedAlreadyInvoicedCount).toBe(4);
    const wireSummary = JSON.stringify(summaryVnd);
    expect(wireSummary).not.toContain('Secret Client Acme');
    expect(wireSummary).not.toContain('Secret Fixed Website');
    expect(wireSummary).not.toContain('Secret Milestone Accepted');
    expect(wireSummary).not.toContain('Secret VND Retainer');
    expect(wireSummary).not.toContain(fixedProj.projectId);
    expect(wireSummary).not.toContain(msAcceptedId);
    for (const item of summaryVnd.items) {
      expect('projectName' in item).toBe(false);
      expect('milestoneName' in item).toBe(false);
      expect('clientName' in item).toBe(false);
      expect('projectId' in item).toBe(false);
      expect('milestoneId' in item).toBe(false);
    }

    // C. Member only sees projects they manage (their own USD project; never owner's VND projects)
    const memberView = await query<ProjectCashForecastUpcomingInflowsResult>(
      orgId,
      member.userId,
      'projects.cash_forecast.upcoming_inflows',
      { asOf: AS_OF, horizonDays: 90 },
    );
    expect(memberView.canManageAny).toBe(true);
    expect(memberView.items).toHaveLength(1);
    expect(memberView.items[0]?.currency).toBe('USD');
    expect(JSON.stringify(memberView)).not.toContain('Secret Fixed Website');

    // D. Viewer sees zero financial inflows (strict manager-only visibility)
    const viewerView = await query<ProjectCashForecastUpcomingInflowsResult>(
      orgId,
      viewer.userId,
      'projects.cash_forecast.upcoming_inflows',
      { asOf: AS_OF, horizonDays: 90 },
    );
    expect(viewerView.canManageAny).toBe(false);
    expect(viewerView.items).toEqual([]);
    expect(viewerView.buckets).toEqual([]);
    expect(viewerView.excludedAlreadyInvoicedCount).toBe(0);

    // E. Cross-org RLS isolation + owner with 0 active projects still gets canManageAny: true (empty state, not redacted)
    const outsiderView = await query<ProjectCashForecastUpcomingInflowsResult>(
      otherOrgId,
      outsider.userId,
      'projects.cash_forecast.upcoming_inflows',
      { asOf: AS_OF, horizonDays: 90 },
    );
    expect(outsiderView.canManageAny).toBe(true);
    expect(outsiderView.items).toEqual([]);
    expect(outsiderView.buckets).toEqual([]);
  });
});
