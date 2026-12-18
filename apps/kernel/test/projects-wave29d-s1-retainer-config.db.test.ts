// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 1 (#9791, Refs #9790): PG17 DB integration tests for:
//   - Retainer config columns, CHECK constraints, and partial unique (org_id, project_id, retainer_period_key) index
//   - Manager-only writes (projects.retainer.update_config) and Wave 25/28A parity financial redaction on projects.retainer.status
//   - retainer_template_ids cross-project and cross-org rejection
//   - Current-cycle Asia/Ho_Chi_Minh burn calculation, carry-in rollover, and cycle milestone history
//   - Private-project (#2604) and cross-org tenant RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectMilestonesListResult,
  zProjectRetainerStatusResult,
  type ProjectMilestonesListResult,
  type ProjectRetainerStatusResult,
} from '@ludy/kernel-contract';
import { resolveRetainerPeriodWindow } from '@ludy/l10n-vn';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 29D Slice 1: retainer config schema, redaction, template validation & RLS (#9791)', () => {
  const dbName = `ludy_test_retainer_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@retainer-s1.test`;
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

  it('enforces manager-only writes, template cross-project validation, decimal burn, and financial redaction', async () => {
    const owner = await person('owner-ret');
    const member = await person('member-ret');
    const viewer = await person('viewer-ret');
    const org = await createOrg(rt, asUser(owner.userId), 'Retainer Agency S1');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'SEO Retainer 2026',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '15000000',
      budgetHours: '40',
      memberUserIds: [owner.userId, member.userId, viewer.userId],
    });
    const { projectId: otherProjectId } = await exec<{ projectId: string }>(
      org.orgId,
      owner.userId,
      'projects.project.create',
      { name: 'Other Project', memberUserIds: [owner.userId] },
    );

    const { template: ownTemplate } = await exec<{ template: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.issue_template.create',
      { projectId, name: 'Monthly SEO Audit' },
    );
    const { template: foreignTemplate } = await exec<{ template: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.issue_template.create',
      { projectId: otherProjectId, name: 'Other Project Template' },
    );

    // 1) Non-manager writes rejected
    await expect(
      exec(org.orgId, member.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        hoursCap: '40',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(org.orgId, viewer.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2) Cross-project templateId rejected
    await expect(
      exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        templateIds: [ownTemplate.id, foreignTemplate.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_RETAINER_TEMPLATE_NOT_FOUND', status: 422 });

    // 3) Auto-rollover without cadence rejected
    await expect(
      exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: null,
        autoRollover: true,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_RETAINER_INVALID_CONFIG', status: 422 });

    // 4) Manager updates retainer config with valid same-project template (deduped)
    const todayVn = await withAdmin(async (c) => {
      const r = await c.query<{ today_vn: string }>(
        `SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today_vn`,
      );
      return r.rows[0]!.today_vn;
    });
    const currentWindow = resolveRetainerPeriodWindow(todayVn, 'monthly');

    const updated = zProjectRetainerStatusResult.parse(
      await exec<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        hoursCap: '40',
        feeAmount: '15000000',
        feeCurrency: 'VND',
        rolloverMode: 'carry_unused',
        rolloverCapHours: '10',
        autoRollover: true,
        renewalOn: currentWindow.endOn,
        templateIds: [ownTemplate.id, ownTemplate.id],
      }),
    );

    expect(updated.configured).toBe(true);
    expect(updated.config.cadence).toBe('monthly');
    expect(updated.config.hoursCap).toBe('40.00');
    expect(updated.config.feeAmount).toBe('15000000.0000');
    expect(updated.config.feeCurrency).toBe('VND');
    expect(updated.config.rolloverMode).toBe('carry_unused');
    expect(updated.config.rolloverCapHours).toBe('10.00');
    expect(updated.config.autoRollover).toBe(true);
    expect(updated.config.nextCycleOn).toBe(currentWindow.nextCycleOn);
    expect(updated.config.templateIds).toEqual([ownTemplate.id]);
    expect(updated.currentCycle?.periodKey).toBe(currentWindow.periodKey);

    // 4b) Sending nextCycleOn: null from UI with autoRollover: true still auto-populates nextCycleOn
    const updatedBlankDate = zProjectRetainerStatusResult.parse(
      await exec<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'quarterly',
        autoRollover: true,
        nextCycleOn: null,
      }),
    );
    const quarterlyWindow = resolveRetainerPeriodWindow(todayVn, 'quarterly');
    expect(updatedBlankDate.config.cadence).toBe('quarterly');
    expect(updatedBlankDate.config.nextCycleOn).toBe(quarterlyWindow.nextCycleOn);

    // Switch back to monthly (even when UI echoes prior quarterly nextCycleOn) -> recomputes to monthly window
    const backToMonthly = zProjectRetainerStatusResult.parse(
      await exec<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        cadence: 'monthly',
        nextCycleOn: quarterlyWindow.nextCycleOn,
      }),
    );
    expect(backToMonthly.config.nextCycleOn).toBe(currentWindow.nextCycleOn);

    // 4c) Deleting an attached issue template prunes retainer_template_ids so subsequent saves still succeed
    await exec(org.orgId, owner.userId, 'projects.issue_template.delete', {
      projectId,
      templateId: ownTemplate.id,
    });
    const afterTemplateDelete = zProjectRetainerStatusResult.parse(
      await query<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.status', { projectId }),
    );
    expect(afterTemplateDelete.config.templateIds).toEqual([]);
    const savedAfterDelete = zProjectRetainerStatusResult.parse(
      await exec<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.update_config', {
        projectId,
        hoursCap: '40',
        templateIds: afterTemplateDelete.config.templateIds,
      }),
    );
    expect(savedAfterDelete.config.templateIds).toEqual([]);

    // 5) Materialize a billable cycle milestone for the current period and log 36h billable (90% of 40h -> warning_80)
    const { milestone: createdMs } = await exec<{ milestone: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.milestone.create',
      {
        projectId,
        name: `Retainer ${currentWindow.periodKey}`,
        billableAmount: '15000000',
        billingCurrency: 'VND',
      },
    );

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET retainer_period_key = $1,
                retainer_period_start_on = $2::date,
                retainer_period_end_on = $3::date,
                retainer_hours_cap_snapshot = 40.00,
                retainer_carry_in_hours = 5.00,
                billing_status = 'invoiced',
                invoice_ref = 'HD-RET-001',
                billed_amount = 15000000.0000
          WHERE org_id = $4::uuid AND id = $5::uuid`,
        [currentWindow.periodKey, currentWindow.startOn, currentWindow.endOn, org.orgId, createdMs.id],
      );
    });

    // Log 36h (2160 min) billable inside the current Vietnam cycle -> 36 / (40 + 5) = 80.0% -> warning_80
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: `${currentWindow.startOn}T09:00:00+07:00`,
      durationMinutes: 2160,
      billable: true,
      hourlyRate: '500000',
    });

    // 6) Manager sees full financial fields + exact burn
    const managerStatus = zProjectRetainerStatusResult.parse(
      await query<ProjectRetainerStatusResult>(org.orgId, owner.userId, 'projects.retainer.status', { projectId }),
    );
    expect(managerStatus.canManage).toBe(true);
    expect(managerStatus.config.feeAmount).toBe('15000000.0000');
    expect(managerStatus.config.feeCurrency).toBe('VND');
    expect(managerStatus.currentCycle?.effectiveCapHours).toBe('45.00');
    expect(managerStatus.currentCycle?.carryInHours).toBe('5.00');
    expect(managerStatus.currentCycle?.usedBillableHours).toBe('36.00');
    expect(managerStatus.currentCycle?.burnPct).toBe('80.0');
    expect(managerStatus.currentCycle?.burnStatus).toBe('warning_80');
    expect(managerStatus.cycles).toHaveLength(1);
    expect(managerStatus.cycles[0]).toMatchObject({
      periodKey: currentWindow.periodKey,
      billableAmount: '15000000.0000',
      billingCurrency: 'VND',
      billingStatus: 'invoiced',
      billedAmount: '15000000.0000',
      invoiceRef: 'HD-RET-001',
    });

    // 7) Member & viewer receive redacted feeAmount, feeCurrency, and milestone billing fields (Wave 25/28A parity)
    for (const nonManager of [member, viewer]) {
      const redacted = zProjectRetainerStatusResult.parse(
        await query<ProjectRetainerStatusResult>(org.orgId, nonManager.userId, 'projects.retainer.status', {
          projectId,
        }),
      );
      expect(redacted.canManage).toBe(false);
      expect(redacted.config.feeAmount).toBeNull();
      expect(redacted.config.feeCurrency).toBeNull();
      expect(redacted.currentCycle?.usedBillableHours).toBe('36.00');
      expect(redacted.currentCycle?.burnStatus).toBe('warning_80');
      expect(redacted.cycles).toHaveLength(1);
      expect(redacted.cycles[0]!.billableAmount).toBeNull();
      expect(redacted.cycles[0]!.billingCurrency).toBeNull();
      expect(redacted.cycles[0]!.billingStatus).toBeNull();
      expect(redacted.cycles[0]!.billingDueOn).toBeNull();
      expect(redacted.cycles[0]!.billedAmount).toBeNull();
      expect(redacted.cycles[0]!.collectedAmount).toBeNull();
      expect(redacted.cycles[0]!.invoiceRef).toBeNull();

      const msList = zProjectMilestonesListResult.parse(
        await query<ProjectMilestonesListResult>(org.orgId, nonManager.userId, 'projects.milestone.list', {
          projectId,
        }),
      );
      expect(msList.milestones[0]?.retainerPeriodKey).toBe(currentWindow.periodKey);
      expect(msList.milestones[0]?.retainerHoursCapSnapshot).toBe('40.00');
      expect(msList.milestones[0]?.retainerCarryInHours).toBe('5.00');
      expect(msList.milestones[0]?.billableAmount).toBeNull();
      expect(msList.milestones[0]?.billingStatus).toBeNull();
    }
  });

  it('enforces unique retainer_period_key idempotency, DB CHECK constraints, and cross-org / private RLS', async () => {
    const ownerA = await person('owner-a');
    const outsiderA = await person('outsider-a');
    const ownerB = await person('owner-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Retainer Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Retainer Org B');
    await inviteAndJoin(orgA.orgId, ownerA.userId, outsiderA, 'member');

    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Private Retainer A',
        visibility: 'private',
        billingMode: 'retainer',
        memberUserIds: [ownerA.userId],
      },
    );

    // 1) DB unique index on (org_id, project_id, retainer_period_key) prevents duplicate cycle milestones
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.project_milestone (
           org_id, project_id, name, sort_key,
           retainer_period_key, retainer_period_start_on, retainer_period_end_on,
           retainer_hours_cap_snapshot, retainer_carry_in_hours
         ) VALUES (
           $1::uuid, $2::uuid, 'Cycle 2026-Q1', 'a0',
           '2026-Q1', '2026-01-01', '2026-03-31', 120.00, 0.00
         )`,
        [orgA.orgId, privateProjectId],
      );

      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_milestone (
             org_id, project_id, name, sort_key,
             retainer_period_key, retainer_period_start_on, retainer_period_end_on
           ) VALUES (
             $1::uuid, $2::uuid, 'Cycle 2026-Q1 Dup', 'a1',
             '2026-Q1', '2026-01-01', '2026-03-31'
           )`,
          [orgA.orgId, privateProjectId],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // CHECK constraint rejects malformed period key
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_milestone (
             org_id, project_id, name, sort_key, retainer_period_key
           ) VALUES ($1::uuid, $2::uuid, 'Bad Key', 'a2', '2026-Q5')`,
          [orgA.orgId, privateProjectId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // CHECK constraint rejects end < start
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_milestone (
             org_id, project_id, name, sort_key,
             retainer_period_key, retainer_period_start_on, retainer_period_end_on
           ) VALUES ($1::uuid, $2::uuid, 'Bad Range', 'a3', '2026-02', '2026-02-28', '2026-02-01')`,
          [orgA.orgId, privateProjectId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // CHECK constraint rejects cardinality(retainer_template_ids) > 20
      const twentyOneIds = Array.from({ length: 21 }, () => randomUUID());
      await expect(
        c.query(
          `UPDATE ludy_projects.project SET retainer_template_ids = $1::uuid[] WHERE org_id = $2::uuid AND id = $3::uuid`,
          [twentyOneIds, orgA.orgId, privateProjectId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    // 2) Private project outsider in Org A & owner of Org B cannot read or update Org A's private retainer project
    await expect(
      query(orgA.orgId, outsiderA.userId, 'projects.retainer.status', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec(orgA.orgId, outsiderA.userId, 'projects.retainer.update_config', {
        projectId: privateProjectId,
        cadence: 'quarterly',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.retainer.status', { projectId: privateProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec(orgB.orgId, ownerB.userId, 'projects.retainer.update_config', {
        projectId: privateProjectId,
        cadence: 'quarterly',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // 3) Cross-org templateId rejected & archived project update rejected
    const { projectId: orgBProjectId } = await exec<{ projectId: string }>(
      orgB.orgId,
      ownerB.userId,
      'projects.project.create',
      { name: 'Org B Project', memberUserIds: [ownerB.userId] },
    );
    const { template: orgBTemplate } = await exec<{ template: { id: string } }>(
      orgB.orgId,
      ownerB.userId,
      'projects.issue_template.create',
      { projectId: orgBProjectId, name: 'Org B Template' },
    );
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.retainer.update_config', {
        projectId: privateProjectId,
        templateIds: [orgBTemplate.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_RETAINER_TEMPLATE_NOT_FOUND', status: 422 });

    await exec(orgA.orgId, ownerA.userId, 'projects.project.archive', { projectId: privateProjectId });
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.retainer.update_config', {
        projectId: privateProjectId,
        cadence: 'monthly',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
  });
});
