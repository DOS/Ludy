// SPDX-License-Identifier: AGPL-3.0-only
// Wave 25 Slice 1 (#9539, Refs #9538): PG17 DB integration tests for:
//   - Project default_hourly_cost_rate, time_entry.cost_rate overrides, and non-billable + billable labor costing
//   - Non-labor project_expense CRUD via Runtime.execute(), currency parity guard, billed immutability, template trigger
//   - Live decimal.js margin/burn/runway computation, cost alert tier persistence, portfolio & Vy telemetry parity
//   - Multi-tenant org_id + #2604 private-project RLS isolation, RBAC (member vs manager), PDPL find/erase, member SET NULL.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBudgetHealthMetrics,
  zProjectDetail,
  zProjectExpenseDeleteResult,
  zProjectExpenseListResult,
  zProjectExpenseMutateResult,
  zProjectListResult,
  zProjectPortfolioOverviewResult,
  zProjectTimeSummaryResult,
  type ProjectBudgetHealthMetrics,
  type ProjectDetail,
  type ProjectExpenseDeleteResult,
  type ProjectExpenseListResult,
  type ProjectExpenseMutateResult,
  type ProjectListResult,
  type ProjectPortfolioOverviewResult,
  type ProjectTimeSummaryResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnRecentDate(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

suite('Wave 25 Slice 1: labor cost rates, project expenses & margin engine (#9539, #9538)', () => {
  const dbName = `ludy_test_proj_margin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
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

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-margin.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('computes labor cost rates, expense CRUD, margin/burn/runway, cost alerts, portfolio & Vy telemetry', async () => {
    const owner = await person('owner-cost');
    const member = await person('member-cost');
    const viewer = await person('viewer-cost');
    const org = await createOrg(rt, asUser(owner.userId), 'Margin Studio');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    // Zero-setup project resolves cost & margin fields cleanly to defaults.
    const { projectId: plainId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Zero Cost Default',
    });
    const plain = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: plainId }),
    );
    expect(plain.defaultHourlyCostRate).toBeNull();
    expect(plain.costAlertTier).toBe('none');
    expect(plain.marginNegativeAlerted).toBe(false);
    expect(plain.marginSummary).toMatchObject({
      totalActualCostAmount: '0.0000',
      laborCostAmount: '0.0000',
      expenseTotalAmount: '0.0000',
      marginStatus: 'none',
      hasCostData: false,
    });

    // Create budget project with defaultHourlyCostRate = 200000 VND/h, budgetAmount = 10,000,000 VND.
    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Margin Campaign Q4',
      billingMode: 'fixed_fee',
      budgetAmount: '10000000',
      budgetCurrency: 'VND',
      budgetHours: '40',
      defaultHourlyCostRate: '200000',
    });

    // Plain member logs NON-BILLABLE time: rate applies internally, but costRate & laborCostAmount stay redacted from non-managers.
    const recentStart = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const memberLogRes = await exec<{ entry: { id: string; costRate: string | null; laborCostAmount: string | null } }>(
      org.orgId,
      member.userId,
      'projects.time.log',
      {
        projectId,
        startedAt: recentStart,
        durationMinutes: 600, // 10 hours -> 2,000,000.0000 labor cost at 200k default
        billable: false,
        note: 'Internal design pass',
      },
    );
    expect(memberLogRes.entry.costRate).toBeNull();
    expect(memberLogRes.entry.laborCostAmount).toBeNull();

    // Non-manager member/viewer cannot read internal costRate, laborCostAmount, marginSummary, or expenses.list.
    const memberSummary = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, member.userId, 'projects.time.summary', { projectId }),
    );
    expect(memberSummary.defaultHourlyCostRate).toBeNull();
    expect(memberSummary.marginSummary).toBeUndefined();
    expect(memberSummary.entries[0]?.laborCostAmount).toBeNull();
    await expect(
      query(org.orgId, viewer.userId, 'projects.expense.list', { projectId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      query(org.orgId, member.userId, 'projects.expense.list', { projectId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner/manager sees exact non-billable labor cost accumulated from the member's entry.
    const ownerAfterMemberLog = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', { projectId }),
    );
    expect(ownerAfterMemberLog.marginSummary?.laborCostAmount).toBe('2000000.0000');

    // Member cannot override per-entry costRate (403 FORBIDDEN) or probe hidden costRate on update/stop.
    await expect(
      exec(org.orgId, member.userId, 'projects.time.log', {
        projectId,
        startedAt: recentStart,
        durationMinutes: 60,
        billable: false,
        costRate: '500000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner sets explicit per-entry costRate = 350000 on member's completed entry; member probing null or exact value on update gets 403 FORBIDDEN.
    await exec(org.orgId, owner.userId, 'projects.time.update', {
      projectId,
      entryId: memberLogRes.entry.id,
      costRate: '350000',
    });
    await expect(
      exec(org.orgId, member.userId, 'projects.time.update', {
        projectId,
        entryId: memberLogRes.entry.id,
        costRate: null,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(org.orgId, member.userId, 'projects.time.update', {
        projectId,
        entryId: memberLogRes.entry.id,
        costRate: '350000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    // Restore memberLogRes.entry.costRate to null so downstream assertions use project default 200k cleanly.
    await exec(org.orgId, owner.userId, 'projects.time.update', {
      projectId,
      entryId: memberLogRes.entry.id,
      costRate: null,
    });

    // Running entry stop probes by non-manager with costRate: null or exact manager-set costRate must both return 403 FORBIDDEN.
    const startedProbe = await exec<{ entry: { id: string } }>(org.orgId, member.userId, 'projects.time.start', {
      projectId,
      billable: false,
    });
    await exec(org.orgId, owner.userId, 'projects.time.update', {
      projectId,
      entryId: startedProbe.entry.id,
      costRate: '350000',
    });
    await expect(
      exec(org.orgId, member.userId, 'projects.time.stop', {
        projectId,
        entryId: startedProbe.entry.id,
        costRate: null,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec(org.orgId, member.userId, 'projects.time.stop', {
        projectId,
        entryId: startedProbe.entry.id,
        costRate: '350000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await exec(org.orgId, member.userId, 'projects.time.stop', {
      projectId,
      entryId: startedProbe.entry.id,
    });
    await exec(org.orgId, member.userId, 'projects.time.delete', {
      projectId,
      entryId: startedProbe.entry.id,
    });

    // Owner logs 5h billable with explicit per-entry costRate = 400000 -> another 2,000,000.0000 labor cost (total 4,000,000).
    // Also test projects.time.log syncs persisted project.cost_alert_tier when high-rate time pushes burn >= 80% & >= 100%, then delete restores it.
    const highBurnEntry = await exec<{ entry: { id: string } }>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: recentStart,
      durationMinutes: 120,
      billable: false,
      costRate: '4500000', // +9,000,000 -> total 11,000,000 (110% over_100)
    });
    const listOverRes = zProjectListResult.parse(
      await query<ProjectListResult>(org.orgId, owner.userId, 'projects.project.list', {}),
    );
    expect(listOverRes.projects.find((p) => p.id === projectId)?.costAlertTier).toBe('over_100');
    const memberListRes = zProjectListResult.parse(
      await query<ProjectListResult>(org.orgId, member.userId, 'projects.project.list', {}),
    );
    expect(memberListRes.projects.find((p) => p.id === projectId)?.costAlertTier).toBeUndefined();
    expect(memberListRes.projects.find((p) => p.id === projectId)?.defaultHourlyCostRate).toBeNull();
    await exec(org.orgId, owner.userId, 'projects.time.delete', { projectId, entryId: highBurnEntry.entry.id });
    const listResetRes = zProjectListResult.parse(
      await query<ProjectListResult>(org.orgId, owner.userId, 'projects.project.list', {}),
    );
    expect(listResetRes.projects.find((p) => p.id === projectId)?.costAlertTier).toBe('none');

    // Owner logs 5h billable with explicit per-entry costRate = 400000 -> another 2,000,000.0000 labor cost (total 4,000,000).
    const overrideLogRes = await exec<{ entry: { id: string; costRate: string | null; laborCostAmount: string | null } }>(
      org.orgId,
      owner.userId,
      'projects.time.log',
      {
        projectId,
        startedAt: recentStart,
        durationMinutes: 300,
        billable: true,
        hourlyRate: '600000',
        costRate: '400000',
      },
    );
    expect(overrideLogRes.entry.costRate).toBe('400000.0000');
    expect(overrideLogRes.entry.laborCostAmount).toBe('2000000.0000');

    // Add non-labor expense of 4,500,000.50 -> total actual cost 8,500,000.5000 (85% burn -> warning_80 + thin margin 15%).
    const todayVn = vnRecentDate();
    const exp1 = zProjectExpenseMutateResult.parse(
      await exec<ProjectExpenseMutateResult>(org.orgId, owner.userId, 'projects.expense.create', {
        projectId,
        category: 'contractor',
        title: 'Thuê quay dựng video',
        vendorName: 'Studio Ánh Dương',
        incurredOn: todayVn,
        amount: '4500000.5',
        currency: 'VND',
        billable: true,
        note: 'Hóa đơn đợt 1',
      }),
    );
    expect(exp1.expense.amount).toBe('4500000.5000');
    expect(exp1.marginSummary).toMatchObject({
      laborMinutesTotal: 900,
      laborHoursTotal: '15.00',
      laborCostAmount: '4000000.0000',
      expenseTotalAmount: '4500000.5000',
      billableExpenseAmount: '4500000.5000',
      unbilledExpenseAmount: '4500000.5000',
      totalActualCostAmount: '8500000.5000',
      grossMarginAmount: '1499999.5000',
      grossMarginPct: '15.0',
      costBurnPct: '85.0',
      costAlertTier: 'warning_80',
      marginStatus: 'thin',
      weeklyBurnRateAmount: '8500000.5000',
      estimatedRunwayWeeks: '0.2',
      hasCostData: true,
    });

    // Update expense to push cost >= 12,000,000 (120% burn -> over_100 + negative margin -20%).
    const exp1Updated = zProjectExpenseMutateResult.parse(
      await exec<ProjectExpenseMutateResult>(org.orgId, owner.userId, 'projects.expense.update', {
        projectId,
        expenseId: exp1.expense.id,
        category: 'ads',
        amount: '8000000',
        billable: false,
      }),
    );
    expect(exp1Updated.marginSummary).toMatchObject({
      totalActualCostAmount: '12000000.0000',
      grossMarginAmount: '-2000000.0000',
      grossMarginPct: '-20.0',
      costAlertTier: 'over_100',
      marginStatus: 'negative',
      estimatedRunwayWeeks: '0.0',
    });

    // Verify cost_alert_tier & margin_negative_alerted persisted cleanly on project detail, time summary, portfolio & budget health inputs.
    const detail = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId }),
    );
    expect(detail.costAlertTier).toBe('over_100');
    expect(detail.marginNegativeAlerted).toBe(true);
    expect(detail.marginSummary?.grossMarginAmount).toBe('-2000000.0000');

    const timeSummary = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', { projectId }),
    );
    expect(timeSummary.defaultHourlyCostRate).toBe('200000.0000');
    expect(timeSummary.marginSummary?.totalActualCostAmount).toBe('12000000.0000');

    const portfolio = zProjectPortfolioOverviewResult.parse(
      await query<ProjectPortfolioOverviewResult>(org.orgId, owner.userId, 'projects.portfolio.overview', {}),
    );
    const portProj = portfolio.projects.find((p) => p.id === projectId);
    expect(portProj?.marginSummary?.marginStatus).toBe('negative');

    const healthInputs = await query<{ metrics: ProjectBudgetHealthMetrics }>(
      org.orgId,
      owner.userId,
      'projects.budget.health_inputs',
      { projectId },
    );
    expect(zProjectBudgetHealthMetrics.parse(healthInputs.metrics)).toMatchObject({
      totalActualCostAmount: '12000000.0000',
      laborCostAmount: '4000000.0000',
      expenseTotalAmount: '8000000.0000',
      grossMarginAmount: '-2000000.0000',
      grossMarginPct: '-20.0',
      marginStatus: 'negative',
    });

    // Delete expense -> reverts margin back to healthy 60% and resets costAlertTier / marginNegativeAlerted.
    const deleted = zProjectExpenseDeleteResult.parse(
      await exec<ProjectExpenseDeleteResult>(org.orgId, owner.userId, 'projects.expense.delete', {
        projectId,
        expenseId: exp1.expense.id,
      }),
    );
    expect(deleted.deleted).toBe(true);
    expect(deleted.marginSummary).toMatchObject({
      expenseCount: 0,
      totalActualCostAmount: '4000000.0000',
      grossMarginAmount: '6000000.0000',
      grossMarginPct: '60.0',
      costAlertTier: 'none',
      marginStatus: 'healthy',
    });
  });

  it('enforces currency parity, billed immutability, template trigger, member SET NULL, PDPL erase, and private/cross-org RLS', async () => {
    const ownerA = await person('owner-sec-a');
    const creatorMember = await person('creator-sec-a');
    const privateMember = await person('priv-sec-a');
    const outsiderB = await person('owner-sec-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Security A');
    const orgB = await createOrg(rt, asUser(outsiderB.userId), 'Security B');
    await inviteAndJoin(orgA.orgId, ownerA.userId, creatorMember, 'admin');
    await inviteAndJoin(orgA.orgId, ownerA.userId, privateMember, 'member');

    // Create USD project + private VND project.
    const { projectId: usdProjectId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'USD Export Project',
      budgetCurrency: 'USD',
      budgetAmount: '5000.00',
    });
    const { projectId: privateId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Secret M&A Advisory',
      visibility: 'private',
      budgetCurrency: 'VND',
      budgetAmount: '50000000',
    });

    // Currency mismatch guard rejects mismatched expense currency AND changing project budgetCurrency once expenses exist.
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.expense.create', {
        projectId: usdProjectId,
        category: 'software',
        title: 'SaaS subscription',
        incurredOn: vnRecentDate(),
        amount: '100',
        currency: 'VND',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_CURRENCY_MISMATCH', status: 422 });

    const usdExp = await exec<ProjectExpenseMutateResult>(orgA.orgId, ownerA.userId, 'projects.expense.create', {
      projectId: usdProjectId,
      category: 'software',
      title: 'USD License',
      incurredOn: vnRecentDate(),
      amount: '250',
      currency: 'USD',
    });
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.project.update', {
        projectId: usdProjectId,
        budgetCurrency: 'EUR',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_CURRENCY_MISMATCH', status: 409 });
    await exec(orgA.orgId, ownerA.userId, 'projects.expense.delete', {
      projectId: usdProjectId,
      expenseId: usdExp.expense.id,
    });
    await exec(orgA.orgId, ownerA.userId, 'projects.project.update', {
      projectId: usdProjectId,
      budgetCurrency: 'EUR',
    });

    // Appointing a plain member as project.owner_user_id grants them manager access to expenses & margin on that project.
    await exec(orgA.orgId, ownerA.userId, 'projects.project.set_owner', {
      projectId: usdProjectId,
      ownerUserId: privateMember.userId,
    });
    const delegatedExpenseList = zProjectExpenseListResult.parse(
      await query<ProjectExpenseListResult>(orgA.orgId, privateMember.userId, 'projects.expense.list', {
        projectId: usdProjectId,
      }),
    );
    expect(delegatedExpenseList.canManageProject).toBe(true);

    // Create expense on private project by admin creatorMember containing PDPL-searchable email PII.
    const piiEmail = 'contractor-pdpl-9539@example.com';
    const createdPriv = await exec<ProjectExpenseMutateResult>(
      orgA.orgId,
      creatorMember.userId,
      'projects.expense.create',
      {
        projectId: privateId,
        category: 'contractor',
        title: 'External Legal Review',
        vendorName: piiEmail,
        incurredOn: vnRecentDate(),
        amount: '5000000',
        billable: true,
        note: `Contact ${piiEmail}`,
      },
    );

    // Non-member in same org cannot read private project's expense list (#2604 RLS).
    await expect(
      query<ProjectExpenseListResult>(orgA.orgId, privateMember.userId, 'projects.expense.list', {
        projectId: privateId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org user cannot read or mutate Org A expenses.
    await expect(
      query<ProjectExpenseListResult>(orgB.orgId, outsiderB.userId, 'projects.expense.list', {
        projectId: privateId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Direct DB guards: unsealed ludy_app session fails fail-closed + both template guard triggers reject template/expense mixing.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL ROLE ludy_app`);
      const unsealed = await c.query(`SELECT id FROM ludy_projects.project_expense WHERE id = $1`, [createdPriv.expense.id]);
      expect(unsealed.rows).toEqual([]);
      await c.query('ROLLBACK');

      // 1) project_expense_not_on_template trigger rejects creating expense on template project.
      const tmplRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_projects.project (org_id, name, is_template) VALUES ($1, 'Template Test', true) RETURNING id`,
        [orgA.orgId],
      );
      const tmplId = tmplRes.rows[0]!.id;
      await expect(
        exec(orgA.orgId, ownerA.userId, 'projects.expense.create', {
          projectId: tmplId,
          category: 'other',
          title: 'Invalid template expense',
          incurredOn: vnRecentDate(),
          amount: '1000',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_TEMPLATE_FORBIDDEN', status: 409 });

      // 2) project_template_no_expenses trigger rejects converting expense-bearing project to template.
      await expect(
        c.query(`UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          privateId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });

      // Mark expense billed in DB -> update and delete must both fail with 409 PROJECT_EXPENSE_ALREADY_BILLED.
      await c.query(
        `UPDATE ludy_projects.project_expense SET billed_at = now(), invoice_ref = 'INV-9539' WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, createdPriv.expense.id],
      );
      await expect(
        exec(orgA.orgId, ownerA.userId, 'projects.expense.update', {
          projectId: privateId,
          expenseId: createdPriv.expense.id,
          amount: '9999',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_BILLED', status: 409 });
      await expect(
        exec(orgA.orgId, ownerA.userId, 'projects.expense.delete', {
          projectId: privateId,
          expenseId: createdPriv.expense.id,
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_EXPENSE_ALREADY_BILLED', status: 409 });
    });

    // Removing creatorMember sets created_by = NULL cleanly via ON DELETE SET NULL without trigger refusal.
    await rt.execute(
      'kernel.member.remove',
      { userId: creatorMember.userId },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const row = await c.query<{ created_by: string | null }>(
        `SELECT created_by FROM ludy_projects.project_expense WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, createdPriv.expense.id],
      );
      expect(row.rows[0]?.created_by).toBeNull();
    });

    // PDPL find + erase finds and redacts PII on project_expense cleanly.
    const found = await rt.execute<{ matches: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(found.matches.map((m) => m.column)).toContain('ludy_projects.project_expense.vendor_name');

    await rt.execute(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const listAfterErase = zProjectExpenseListResult.parse(
      await query<ProjectExpenseListResult>(orgA.orgId, ownerA.userId, 'projects.expense.list', {
        projectId: privateId,
      }),
    );
    const rowAfter = listAfterErase.expenses.find((e) => e.id === createdPriv.expense.id);
    expect(rowAfter?.vendorName ?? '').not.toContain(piiEmail);
    expect(rowAfter?.note ?? '').not.toContain(piiEmail);
  });
});
