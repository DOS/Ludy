// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 35D Slice 1 (#10802):
// Org-Wide Retainer Month-End Ops Engine & Idempotent 1-Click Batch Actions.
//   1) Static boundary guard: zero cross-schema SQL (ludy_finance/ludy_crm/ludy_sign) or finance imports.
//   2) projects.retainer.month_end_console: multi-currency KPI separation, all 5 health statuses,
//      carry-in/carry-out math, next-month SOP/template readiness, and <= 6 batched SQL queries.
//   3) Non-manager / viewer financial redaction, negative-margin non-leakage via health badge,
//      and private project RLS isolation.
//   4) projects.retainer.batch_month_end_rollover: carry-in calculation, double-click idempotency
//      (already_materialized), and zero duplicate milestones/tasks.
//   5) projects.retainer.batch_spawn_next_month_tasks: SOP playbook runs (run_key = 'retainer-ops:<nextPeriodKey>')
//      + retainer_template_ids via source_ref JSONB, order-independent idempotency, double-click safety.
//   6) projects.retainer.batch_request_billing_proposals: creates strictly pending create_milestone_invoice_draft
//      proposals (never auto-posts invoices), VND-only VietQR flag, double-click idempotency.
//   7) RBAC (403 for member/viewer), archived project atomic refusal (409), cross-org isolation (404),
//      and max-50 batch cap validation.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_RETAINER_OPS_BATCH_MAX,
  zProjectRetainerBatchMonthEndRolloverResult,
  zProjectRetainerBatchRequestBillingProposalsResult,
  zProjectRetainerBatchSpawnNextMonthTasksResult,
  zProjectRetainerMonthEndConsoleResult,
  type ProjectRetainerBatchMonthEndRolloverResult,
  type ProjectRetainerBatchRequestBillingProposalsResult,
  type ProjectRetainerBatchSpawnNextMonthTasksResult,
  type ProjectRetainerMonthEndConsoleResult,
  type ProjectRetainerRolloverCycleResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsManifest, projectsQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
interface QueryClient {
  query: Pool['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const RETAINER_OPS_SOURCE = fileURLToPath(new URL('../src/retainer-ops.ts', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('Wave 35D Slice 1 boundary guard (#10802)', () => {
  it('contains zero cross-schema SQL and zero imports from finance, crm, or sign modules', () => {
    const rawSource = readFileSync(RETAINER_OPS_SOURCE, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(codeOnly).not.toMatch(/\bludy_finance\b/);
    expect(codeOnly).not.toMatch(/\bludy_crm\b/);
    expect(codeOnly).not.toMatch(/\bludy_sign\b/);
    expect(codeOnly).not.toMatch(/modules\/finance|modules\/crm|modules\/sign/);
    expect(codeOnly).not.toMatch(/@ludy\/mod-finance|@ludy\/mod-crm|@ludy\/mod-sign/);
  });
});

suite('Wave 35D Slice 1: Org-Wide Retainer Month-End Ops Engine & Batch Actions (#10802)', () => {
  const dbName = `ludy_test_w35d_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w35d-s1.test`;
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
    await setRolePasswords(adminUrl, { ludy_app: 'w35d-s1-app-pw', ludy_worker: 'w35d-s1-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'w35d-s1-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'w35d-s1-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });

    db = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    rt = new Runtime(db, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register(registry);
    workerRt = new Runtime(workerDb, {
      manifests: [kernelManifest.tables, projectsManifest.tables],
      stepUp: 'required',
    }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end(), adminPool?.end()]);
    if (!ADMIN) return;
    const root = createPool({ connectionString: ADMIN, max: 1 });
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  }, 60_000);

  it('computes month-end console KPIs, health classifications, redaction, and executes all 3 idempotent batch commands', async () => {
    const owner = await newPerson('owner');
    const member = await newPerson('member');
    const viewer = await newPerson('viewer');
    const outsider = await newPerson('outsider');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Agency Retainer Ops');
    const { orgId: otherOrgId } = await createOrg(rt, asUser(outsider.userId), 'Other Org');

    await inviteAndAccept(owner.userId, orgId, member.email, member.userId, 'member');
    await inviteAndAccept(owner.userId, orgId, viewer.email, viewer.userId, 'viewer');

    // Seed 6 projects in Org A:
    // P1: VND monthly, over_serviced (45h / 40h + negative margin), active SOP playbook + issue template
    const { projectId: p1 } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'P1 Over Serviced VND',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '20000000',
      budgetHours: '40',
      defaultHourlyCostRate: '400000',
    });
    const { template: p1Tpl } = await exec<{ template: { id: string } }>(
      orgId,
      owner.userId,
      'projects.issue_template.create',
      {
        projectId: p1,
        name: 'Monthly SEO Audit',
        issueType: 'task',
        defaultPriority: 'high',
      },
    );
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p1,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '20000000',
      feeCurrency: 'VND',
      rolloverMode: 'carry_unused',
      rolloverCapHours: '10.00',
      autoRollover: false,
      templateIds: [p1Tpl.id],
    });
    await exec(orgId, owner.userId, 'projects.sop_playbook.create', {
      name: 'P1 Monthly SOP',
      projectId: p1,
      cadence: 'monthly',
      steps: [
        { title: 'Collect monthly KPIs', relativeWorkingDays: 2 },
        { title: 'Send client report', relativeWorkingDays: 5 },
      ],
    });

    // P2: VND monthly, near_cap (34h / 40h = 85%), projectedCarryOut = 6.00
    const { projectId: p2 } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'P2 Near Cap VND',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '16000000',
      budgetHours: '40',
      defaultHourlyCostRate: '200000',
    });
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p2,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '16000000',
      feeCurrency: 'VND',
      rolloverMode: 'carry_unused',
      rolloverCapHours: '10.00',
      autoRollover: false,
    });

    // P3: USD monthly, under_utilized_churn_risk (10h / 50h = 20%), projectedCarryOut capped at 15.00
    const { projectId: p3 } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'P3 Under Utilized USD',
      billingMode: 'retainer',
      budgetCurrency: 'USD',
      budgetAmount: '5000',
      budgetHours: '50',
      defaultHourlyCostRate: '50',
    });
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p3,
      cadence: 'monthly',
      hoursCap: '50.00',
      feeAmount: '5000.00',
      feeCurrency: 'USD',
      rolloverMode: 'carry_unused',
      rolloverCapHours: '15.00',
      autoRollover: false,
    });

    // P4: USD monthly, unmaterialized for 2026-05
    const { projectId: p4 } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'P4 Unmaterialized USD',
      billingMode: 'retainer',
      budgetCurrency: 'USD',
      budgetAmount: '4000',
      budgetHours: '40',
    });
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p4,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '4000.00',
      feeCurrency: 'USD',
      rolloverMode: 'none',
      autoRollover: false,
    });

    // P5: VND monthly, 50% hours burn (healthy hours) BUT high direct expense -> negative net margin!
    // Must show over_serviced for manager, and healthy (no financial signal leak) for non-manager!
    const { projectId: p5 } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'P5 Negative Margin Hidden From Member',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '10000000',
      budgetHours: '40',
    });
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p5,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '10000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
      autoRollover: false,
    });

    // P6: Private VND retainer owned by owner (hidden from member & viewer under RLS)
    const { projectId: p6Private } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'P6 Private Retainer',
        visibility: 'private',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        budgetAmount: '12000000',
        budgetHours: '30',
      },
    );
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: p6Private,
      cadence: 'monthly',
      hoursCap: '30.00',
      feeAmount: '12000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
      autoRollover: false,
    });

    // Materialize 2026-05 for P1, P2, P3, P5, P6 (leave P4 unmaterialized)
    const rP1 = await exec<ProjectRetainerRolloverCycleResult>(
      orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: p1, targetDateOn: '2026-05-05', spawnTasks: false },
    );
    const rP2 = await exec<ProjectRetainerRolloverCycleResult>(
      orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: p2, targetDateOn: '2026-05-05', spawnTasks: false },
    );
    const rP3 = await exec<ProjectRetainerRolloverCycleResult>(
      orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: p3, targetDateOn: '2026-05-05', spawnTasks: false },
    );
    await exec<ProjectRetainerRolloverCycleResult>(orgId, owner.userId, 'projects.retainer.rollover_cycle', {
      projectId: p5,
      targetDateOn: '2026-05-05',
      spawnTasks: false,
    });
    await exec<ProjectRetainerRolloverCycleResult>(orgId, owner.userId, 'projects.retainer.rollover_cycle', {
      projectId: p6Private,
      targetDateOn: '2026-05-05',
      spawnTasks: false,
    });

    // Log May 2026 time entries and direct expenses
    // P1: 45h billable (2700 min) => labor 18M VND + 3M expense = 21M cost vs 20M fee => -1M net margin
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: p1,
      startedAt: '2026-05-10T02:00:00Z',
      durationMinutes: 2700,
      billable: true,
    });
    await exec(orgId, owner.userId, 'projects.expense.create', {
      projectId: p1,
      category: 'software',
      title: 'SEO tools license',
      incurredOn: '2026-05-12',
      amount: '3000000',
      currency: 'VND',
    });

    // P2: 34h billable (2040 min) => 85% burn => near_cap, 6h projected carry-out
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: p2,
      startedAt: '2026-05-11T02:00:00Z',
      durationMinutes: 2040,
      billable: true,
    });

    // P3: 10h billable (600 min) => 20% burn => under_utilized_churn_risk, 15h capped carry-out
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: p3,
      startedAt: '2026-05-12T02:00:00Z',
      durationMinutes: 600,
      billable: true,
    });

    // P5: 20h billable (1200 min, 50% burn) + 12M direct expense > 10M fee => -2M net margin
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: p5,
      startedAt: '2026-05-13T02:00:00Z',
      durationMinutes: 1200,
      billable: true,
    });
    await exec(orgId, owner.userId, 'projects.expense.create', {
      projectId: p5,
      category: 'contractor',
      title: 'External media buy',
      incurredOn: '2026-05-14',
      amount: '12000000',
      currency: 'VND',
    });

    // P6: 18h billable (1080 min, 60% burn) => healthy
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: p6Private,
      startedAt: '2026-05-15T02:00:00Z',
      durationMinutes: 1080,
      billable: true,
    });

    // 1. Verify month_end_console as owner + assert <= 6 batched data queries
    let dataQueries = 0;
    const pool = appPool!;
    const origConnect = pool.connect.bind(pool);
    pool.connect = (async () => {
      const client = await origConnect();
      const origQuery = client.query.bind(client);
      const origRelease = client.release.bind(client);
      client.query = ((...args: unknown[]) => {
        const sqlText =
          typeof args[0] === 'string'
            ? args[0]
            : typeof (args[0] as { text?: unknown } | undefined)?.text === 'string'
              ? String((args[0] as { text: string }).text)
              : '';
        if (/\bFROM\s+(ludy_projects\.|ludy_kernel\.member_profiles\b)/i.test(sqlText)) {
          dataQueries += 1;
        }
        return (origQuery as (...a: unknown[]) => unknown)(...args);
      }) as typeof client.query;
      client.release = ((err?: Error | boolean) => {
        client.query = origQuery;
        client.release = origRelease;
        return origRelease(err);
      }) as typeof client.release;
      return client;
    }) as typeof pool.connect;

    let ownerConsole: ProjectRetainerMonthEndConsoleResult;
    try {
      ownerConsole = await query<ProjectRetainerMonthEndConsoleResult>(
        orgId,
        owner.userId,
        'projects.retainer.month_end_console',
        { billingMonth: '2026-05' },
      );
    } finally {
      pool.connect = origConnect;
    }

    expect(dataQueries).toBeLessThanOrEqual(6);
    expect(() => zProjectRetainerMonthEndConsoleResult.parse(ownerConsole)).not.toThrow();
    expect(ownerConsole.billingMonth).toBe('2026-05');
    expect(ownerConsole.nextBillingMonth).toBe('2026-06');
    expect(ownerConsole.canManageAny).toBe(true);
    expect(ownerConsole.rows).toHaveLength(6);
    expect(ownerConsole.counts.totalProjects).toBe(6);
    expect(ownerConsole.counts.overServicedCount).toBe(2); // P1 + P5
    expect(ownerConsole.counts.nearCapCount).toBe(1); // P2
    expect(ownerConsole.counts.underUtilizedCount).toBe(1); // P3
    expect(ownerConsole.counts.healthyCount).toBe(1); // P6
    expect(ownerConsole.counts.unmaterializedCount).toBe(1); // P4

    const rowById = new Map(ownerConsole.rows.map((r) => [r.projectId, r]));
    expect(rowById.get(p1)).toMatchObject({
      healthStatus: 'over_serviced',
      overageHours: '5.00',
      feeAmount: '20000000',
      feeCurrency: 'VND',
      laborCostAmount: '18000000',
      directExpenseAmount: '3000000',
      totalCostAmount: '21000000',
      netMarginAmount: '-1000000',
      billingReadyToPropose: true,
      activePlaybookCount: 1,
      pendingPlaybookCount: 1,
      configuredTemplateCount: 1,
      pendingTemplateCount: 1,
      nextMonthSopStatus: 'pending',
    });
    expect(rowById.get(p2)).toMatchObject({
      healthStatus: 'near_cap',
      unusedHours: '6.00',
      projectedCarryOutHours: '6.00',
    });
    expect(rowById.get(p3)).toMatchObject({
      healthStatus: 'under_utilized_churn_risk',
      unusedHours: '40.00',
      projectedCarryOutHours: '15.00',
      feeCurrency: 'USD',
      feeAmount: '5000.00',
    });
    expect(rowById.get(p4)).toMatchObject({
      healthStatus: 'unmaterialized',
      milestoneMaterialized: false,
      billingReadyToPropose: false,
    });
    expect(rowById.get(p5)).toMatchObject({
      healthStatus: 'over_serviced',
      netMarginAmount: '-2000000',
    });

    // Currency-grouped KPI separation (VND vs USD never mixed)
    const vndKpi = ownerConsole.totalsByCurrency.find((k) => k.currency === 'VND');
    const usdKpi = ownerConsole.totalsByCurrency.find((k) => k.currency === 'USD');
    expect(vndKpi).toMatchObject({
      currency: 'VND',
      projectCount: 4, // P1, P2, P5, P6
      totalFeeAmount: '58000000',
    });
    expect(usdKpi).toMatchObject({
      currency: 'USD',
      projectCount: 2, // P3, P4
      totalFeeAmount: '9000.00',
    });

    // 2. Non-manager & viewer redaction + private project RLS + negative-margin non-leakage
    for (const nonManagerId of [member.userId, viewer.userId]) {
      const restricted = await query<ProjectRetainerMonthEndConsoleResult>(
        orgId,
        nonManagerId,
        'projects.retainer.month_end_console',
        { billingMonth: '2026-05' },
      );
      expect(restricted.canManageAny).toBe(false);
      expect(restricted.totalsByCurrency).toEqual([]);
      expect(restricted.rows.map((r) => r.projectId)).not.toContain(p6Private);
      expect(restricted.rows).toHaveLength(5);
      for (const r of restricted.rows) {
        expect(r.canManage).toBe(false);
        expect(r.feeAmount).toBeNull();
        expect(r.feeCurrency).toBeNull();
        expect(r.laborCostAmount).toBeNull();
        expect(r.directExpenseAmount).toBeNull();
        expect(r.totalCostAmount).toBeNull();
        expect(r.netMarginAmount).toBeNull();
        expect(r.netMarginPct).toBeNull();
        expect(r.effectiveHourlyRate).toBeNull();
        expect(r.billingStatus).toBeNull();
        expect(r.billingProposalId).toBeNull();
        expect(r.billingPending).toBe(false);
        expect(r.billingReadyToPropose).toBe(false);
      }
      // P5 has 50% hours burn + negative margin -> MUST NOT leak negative margin through healthStatus!
      const p5Restricted = restricted.rows.find((r) => r.projectId === p5);
      expect(p5Restricted?.healthStatus).toBe('healthy');
    }

    // 3. Batch command 1: batch_month_end_rollover (next_month = 2026-06) + double-click idempotency
    const rollover1 = await exec<ProjectRetainerBatchMonthEndRolloverResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_month_end_rollover',
      {
        billingMonth: '2026-05',
        projectIds: [p3, p1, p2, p4],
        target: 'next_month',
        spawnTasks: true,
      },
    );
    expect(() => zProjectRetainerBatchMonthEndRolloverResult.parse(rollover1)).not.toThrow();
    expect(rollover1.createdCount).toBe(4);
    expect(rollover1.alreadyMaterializedCount).toBe(0);
    expect(rollover1.skippedCount).toBe(0);

    const rolloverItemByProject = new Map(rollover1.items.map((item) => [item.projectId, item]));
    expect(rolloverItemByProject.get(p1)).toMatchObject({
      status: 'created',
      periodKey: '2026-06',
      carryInHours: '0.00',
      tasksCreated: 1, // cloned p1Tpl
    });
    expect(rolloverItemByProject.get(p2)).toMatchObject({
      status: 'created',
      periodKey: '2026-06',
      carryInHours: '6.00',
    });
    expect(rolloverItemByProject.get(p3)).toMatchObject({
      status: 'created',
      periodKey: '2026-06',
      carryInHours: '15.00',
    });

    // Double-click replay with brand-new idempotencyKey -> 0 duplicates, already_materialized
    const rollover2 = await exec<ProjectRetainerBatchMonthEndRolloverResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_month_end_rollover',
      {
        billingMonth: '2026-05',
        projectIds: [p1, p2, p3, p4],
        target: 'next_month',
        spawnTasks: true,
      },
    );
    expect(rollover2.createdCount).toBe(0);
    expect(rollover2.alreadyMaterializedCount).toBe(4);
    expect(rollover2.items.every((i) => i.status === 'already_materialized' && i.tasksCreated === 0)).toBe(true);

    // 4. Batch command 2: batch_spawn_next_month_tasks (SOP playbooks + template dedup) + double-click idempotency
    const spawn1 = await exec<ProjectRetainerBatchSpawnNextMonthTasksResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_spawn_next_month_tasks',
      {
        billingMonth: '2026-05',
        projectIds: [p1, p2],
      },
    );
    expect(() => zProjectRetainerBatchSpawnNextMonthTasksResult.parse(spawn1)).not.toThrow();
    expect(spawn1.spawnedProjectCount).toBe(1); // P1 ran its SOP playbook
    expect(spawn1.alreadySpawnedProjectCount).toBe(0);
    expect(spawn1.noSourceProjectCount).toBe(1); // P2 has no SOP or template
    expect(spawn1.totalPlaybooksRun).toBe(1);
    expect(spawn1.totalTemplatesSpawned).toBe(0); // p1Tpl was already cloned during rollover -> deduped!
    expect(spawn1.totalTasksCreated).toBe(2); // 2 SOP steps

    const p1SpawnItem = spawn1.items.find((i) => i.projectId === p1);
    expect(p1SpawnItem).toMatchObject({
      nextPeriodKey: '2026-06',
      runKey: 'retainer-ops:2026-06',
      status: 'spawned',
      playbooksRun: 1,
      playbooksSkipped: 0,
      templatesSpawned: 0,
      templatesSkipped: 1,
      tasksCreated: 2,
    });

    // Double-click replay -> 0 new tasks, already_spawned
    const spawn2 = await exec<ProjectRetainerBatchSpawnNextMonthTasksResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_spawn_next_month_tasks',
      {
        billingMonth: '2026-05',
        projectIds: [p1, p2],
      },
    );
    expect(spawn2.spawnedProjectCount).toBe(0);
    expect(spawn2.alreadySpawnedProjectCount).toBe(1);
    expect(spawn2.noSourceProjectCount).toBe(1);
    expect(spawn2.totalTasksCreated).toBe(0);

    // Verify console now reflects nextMonthSopStatus = 'ready' and nextMilestoneMaterialized = true
    const afterSpawnConsole = await query<ProjectRetainerMonthEndConsoleResult>(
      orgId,
      owner.userId,
      'projects.retainer.month_end_console',
      { billingMonth: '2026-05' },
    );
    const p1AfterSpawn = afterSpawnConsole.rows.find((r) => r.projectId === p1);
    expect(p1AfterSpawn).toMatchObject({
      nextMilestoneMaterialized: true,
      spawnedPlaybookCount: 1,
      pendingPlaybookCount: 0,
      spawnedTemplateCount: 1,
      pendingTemplateCount: 0,
      nextMonthSopStatus: 'ready',
    });

    // 5. Batch command 3: batch_request_billing_proposals -> pending proposals ONLY, VND-only VietQR, idempotent
    const billing1 = await exec<ProjectRetainerBatchRequestBillingProposalsResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_request_billing_proposals',
      {
        milestoneIds: [rP1.milestoneId!, rP3.milestoneId!],
        vatRate: '8%',
        createPaymentIntent: true,
      },
    );
    expect(() => zProjectRetainerBatchRequestBillingProposalsResult.parse(billing1)).not.toThrow();
    expect(billing1.createdCount).toBe(2);
    expect(billing1.alreadyProposedCount).toBe(0);
    expect(billing1.alreadyInvoicedCount).toBe(0);

    // Verify DB rows: strictly pending, create_milestone_invoice_draft, VND gets createPaymentIntent=true while USD=false
    const proposalRows = await withAdmin(async (c) => {
      const { rows } = await c.query<{
        id: string;
        milestone_id: string;
        action_type: string;
        status: string;
        payload: { createPaymentIntent: boolean; billingCurrency: string };
      }>(
        `SELECT id, milestone_id, action_type, status, payload
         FROM ludy_projects.project_automation_proposal
         WHERE org_id = $1 AND milestone_id = ANY($2::uuid[])`,
        [orgId, [rP1.milestoneId!, rP3.milestoneId!]],
      );
      return rows;
    });
    expect(proposalRows).toHaveLength(2);
    for (const row of proposalRows) {
      expect(row.action_type).toBe('create_milestone_invoice_draft');
      expect(row.status).toBe('pending');
      if (row.milestone_id === rP1.milestoneId) {
        expect(row.payload.billingCurrency).toBe('VND');
        expect(row.payload.createPaymentIntent).toBe(true);
      } else {
        expect(row.payload.billingCurrency).toBe('USD');
        expect(row.payload.createPaymentIntent).toBe(false);
      }
    }

    // Double-click replay -> 0 new proposals, already_proposed with same proposalIds
    const billing2 = await exec<ProjectRetainerBatchRequestBillingProposalsResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_request_billing_proposals',
      {
        milestoneIds: [rP1.milestoneId!, rP3.milestoneId!],
        vatRate: '8%',
        createPaymentIntent: true,
      },
    );
    expect(billing2.createdCount).toBe(0);
    expect(billing2.alreadyProposedCount).toBe(2);
    const firstProposalIds = new Set(billing1.items.map((i) => i.proposalId));
    expect(billing2.items.every((i) => i.status === 'already_proposed' && firstProposalIds.has(i.proposalId))).toBe(
      true,
    );

    // 6. RBAC refusal (403) for non-managers and viewers on all 3 batch commands
    for (const forbiddenUserId of [member.userId, viewer.userId]) {
      await expect(
        exec(orgId, forbiddenUserId, 'projects.retainer.batch_month_end_rollover', {
          billingMonth: '2026-05',
          projectIds: [p1],
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        exec(orgId, forbiddenUserId, 'projects.retainer.batch_spawn_next_month_tasks', {
          billingMonth: '2026-05',
          projectIds: [p1],
        }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        exec(orgId, forbiddenUserId, 'projects.retainer.batch_request_billing_proposals', {
          milestoneIds: [rP2.milestoneId!],
        }),
      ).rejects.toMatchObject({ status: 403 });
    }

    // 7. Archived project atomic refusal (409) with zero side effects
    const { projectId: pArchived } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'P Archived Retainer',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        budgetAmount: '5000000',
      },
    );
    await exec(orgId, owner.userId, 'projects.project.archive', { projectId: pArchived });
    await expect(
      exec(orgId, owner.userId, 'projects.retainer.batch_month_end_rollover', {
        billingMonth: '2026-05',
        projectIds: [p1, pArchived],
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      exec(orgId, owner.userId, 'projects.retainer.batch_spawn_next_month_tasks', {
        billingMonth: '2026-05',
        projectIds: [p1, pArchived],
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 8. Cross-org isolation (404)
    await expect(
      exec(otherOrgId, outsider.userId, 'projects.retainer.batch_month_end_rollover', {
        billingMonth: '2026-05',
        projectIds: [p1],
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      exec(otherOrgId, outsider.userId, 'projects.retainer.batch_request_billing_proposals', {
        milestoneIds: [rP2.milestoneId!],
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 9. Batch size cap (> 50) rejected by contract validation
    const fiftyOneIds = Array.from({ length: PROJECT_RETAINER_OPS_BATCH_MAX + 1 }, () => randomUUID());
    await expect(
      exec(orgId, owner.userId, 'projects.retainer.batch_month_end_rollover', {
        billingMonth: '2026-05',
        projectIds: fiftyOneIds,
      }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      exec(orgId, owner.userId, 'projects.retainer.batch_request_billing_proposals', {
        milestoneIds: fiftyOneIds,
      }),
    ).rejects.toMatchObject({ status: 422 });

    // 10. Regression checks: quarterly rollover, reverse-order spawn -> rollover linking, expired proposal re-propose, cross-currency safety
    const { projectId: pQuarterly } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'P7 Quarterly Cross-Currency',
        billingMode: 'retainer',
        budgetCurrency: 'VND',
        budgetAmount: '30000000',
        budgetHours: '90',
        defaultHourlyCostRate: '500000',
      },
    );
    const { template: p7Tpl } = await exec<{ template: { id: string } }>(
      orgId,
      owner.userId,
      'projects.issue_template.create',
      {
        projectId: pQuarterly,
        name: 'Quarterly Review',
        issueType: 'task',
        defaultPriority: 'medium',
      },
    );
    await exec(orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: pQuarterly,
      cadence: 'quarterly',
      hoursCap: '90.00',
      feeAmount: '6000.00',
      feeCurrency: 'USD',
      rolloverMode: 'none',
      autoRollover: false,
      templateIds: [p7Tpl.id],
    });
    const rQ2 = await exec<ProjectRetainerRolloverCycleResult>(
      orgId,
      owner.userId,
      'projects.retainer.rollover_cycle',
      { projectId: pQuarterly, targetDateOn: '2026-05-10', spawnTasks: false },
    );
    expect(rQ2.periodKey).toBe('2026-Q2');

    // Log VND-denominated labor cost on USD-billed quarterly project: must NOT subtract VND from USD!
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: pQuarterly,
      startedAt: '2026-05-15T02:00:00Z',
      durationMinutes: 600, // 10h * 500,000 VND = 5,000,000 VND
      billable: true,
    });
    const qConsole = await query<ProjectRetainerMonthEndConsoleResult>(
      orgId,
      owner.userId,
      'projects.retainer.month_end_console',
      { billingMonth: '2026-05', search: 'P7 Quarterly' },
    );
    expect(qConsole.rows).toHaveLength(1);
    expect(qConsole.rows[0]).toMatchObject({
      periodKey: '2026-Q2',
      nextPeriodKey: '2026-Q3',
      feeCurrency: 'USD',
      feeAmount: '6000.00',
      laborCostAmount: '0.00',
      netMarginAmount: '6000.00',
    });

    // Reverse order: batch_spawn_next_month_tasks BEFORE batch_month_end_rollover for quarterly project (2026-05 -> 2026-Q3)
    const qSpawn = await exec<ProjectRetainerBatchSpawnNextMonthTasksResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_spawn_next_month_tasks',
      { billingMonth: '2026-05', projectIds: [pQuarterly] },
    );
    expect(qSpawn.items[0]).toMatchObject({
      projectId: pQuarterly,
      nextPeriodKey: '2026-Q3',
      templatesSpawned: 1,
      tasksCreated: 1,
    });

    // Now roll over quarterly retainer from month 2 (2026-05): MUST materialize 2026-Q3 (NOT 2026-Q2) and link the pre-spawned task with 0 duplicates!
    const qRollover = await exec<ProjectRetainerBatchMonthEndRolloverResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_month_end_rollover',
      { billingMonth: '2026-05', projectIds: [pQuarterly], target: 'next_month', spawnTasks: true },
    );
    expect(qRollover.createdCount).toBe(1);
    expect(qRollover.items[0]).toMatchObject({
      projectId: pQuarterly,
      status: 'created',
      periodKey: '2026-Q3',
      tasksCreated: 0, // pre-spawned template task was deduped & linked, never duplicated!
    });
    const q3MilestoneId = qRollover.items[0]!.milestoneId!;
    const linkedQ3Tasks = await withAdmin(async (c) => {
      const { rows } = await c.query<{ milestone_id: string | null }>(
        `SELECT milestone_id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2`,
        [orgId, pQuarterly],
      );
      return rows;
    });
    expect(linkedQ3Tasks).toHaveLength(1);
    expect(linkedQ3Tasks[0]?.milestone_id).toBe(q3MilestoneId);

    // Expired pending billing proposal must become billingReadyToPropose = true again in month_end_console
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_automation_proposal
         SET expires_at = pg_catalog.now() - interval '1 hour'
         WHERE org_id = $1 AND milestone_id = $2`,
        [orgId, rP1.milestoneId!],
      );
    });
    const afterExpireConsole = await query<ProjectRetainerMonthEndConsoleResult>(
      orgId,
      owner.userId,
      'projects.retainer.month_end_console',
      { billingMonth: '2026-05', search: 'P1 Over Serviced' },
    );
    expect(afterExpireConsole.rows[0]).toMatchObject({
      projectId: p1,
      billingStatus: 'none',
      billingProposalId: null,
      billingReadyToPropose: true,
    });

    // 11. Regression: month_end playbook whose next_run_on is still in current month must NOT double-spawn
    //     when batch_spawn_next_month_tasks runs early for next month and the system worker later fires for next month!
    const { playbook: monthEndPb } = await exec<{ playbook: { id: string } }>(
      orgId,
      owner.userId,
      'projects.sop_playbook.create',
      {
        name: 'P2 Month-End Close SOP',
        projectId: p2,
        cadence: 'month_end',
        scheduleConfig: { autoRun: true, monthEndLeadWorkingDays: 0 },
        steps: [{ title: 'Close monthly books', relativeWorkingDays: 1 }],
      },
    );
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.sop_playbook
         SET next_run_on = '2026-05-29'::date
         WHERE org_id = $1 AND id = $2`,
        [orgId, monthEndPb.id],
      );
    });
    const earlyMonthEndSpawn = await exec<ProjectRetainerBatchSpawnNextMonthTasksResult>(
      orgId,
      owner.userId,
      'projects.retainer.batch_spawn_next_month_tasks',
      { billingMonth: '2026-05', projectIds: [p2] },
    );
    expect(earlyMonthEndSpawn.totalPlaybooksRun).toBe(1);
    expect(earlyMonthEndSpawn.totalTasksCreated).toBe(1);

    // Simulate scheduled worker later reaching 2026-06 for this same month_end playbook
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.sop_playbook
         SET next_run_on = '2026-06-30'::date
         WHERE org_id = $1 AND id = $2`,
        [orgId, monthEndPb.id],
      );
    });
    const workerDedupRun = await workerRt.execute<{ created: boolean; deduplicated: boolean; taskIds: string[] }>(
      'projects.sop_playbook.run_now',
      {
        playbookId: monthEndPb.id,
        runKey: `sched:${monthEndPb.id}:2026-06`,
        baseDateOn: '2026-06-30',
      },
      {
        actor: { type: 'system', component: 'worker:projects-sop-playbook' },
        orgId,
        idempotencyKey: randomUUID(),
      },
    );
    expect(workerDedupRun.created).toBe(false);
    expect(workerDedupRun.deduplicated).toBe(true);
    expect(workerDedupRun.taskIds).toEqual([]);
  });
});
