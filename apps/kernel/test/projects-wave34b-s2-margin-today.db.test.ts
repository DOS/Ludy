// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34B Slice 2 (#10648): PG17 DB integration tests for Manager-Only Thin Margin Today Alert:
//   - MANAGER_ONLY_PROJECT_TODAY_KEYS exported from @ludy/mod-projects contains 'projects.marginThin'
//   - projects.today emits projects.marginThin (severity 'warn', href '/projects?view=profitability', PII-free count)
//     for active managed projects with 0 <= marginPct < 20
//   - Never emits projects.marginThin when a project already emits projects.marginNegative or has healthy margin >= 20%
//   - Strict manager-only RBAC (org owner, admin, project owner see it; ordinary member & viewer see zero)
//   - Private-project (#2604), archived/template exclusion, and cross-org tenant isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zTodayItems, type TodayItem } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  MANAGER_ONLY_PROJECT_TODAY_KEYS,
  projectsCommands,
  projectsQueries,
} from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 34B Slice 2: Manager-Only Thin Margin Today Alert (#10648)', () => {
  const dbName = `ludy_test_w34b_s2_margin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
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
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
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
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('emits manager-only projects.marginThin for thin margins, suppresses when negative, and enforces RBAC & tenant isolation', async () => {
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.marginThin')).toBe(true);

    const owner = await person('mt-owner');
    const admin = await person('mt-admin');
    const lead = await person('mt-lead');
    const member = await person('mt-member');
    const viewer = await person('mt-viewer');
    const otherOwner = await person('mt-other-owner');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Org Margin Thin');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, lead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { orgId: orgB } = await createOrg(rt, asUser(otherOwner.userId), 'Org Margin Other');

    // 1) Active T&M project owned by lead: 10M billable revenue, 8.5M labor cost -> 15% thin margin!
    const { projectId: thinProjectId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Secret Thin Client Engagement',
        ownerUserId: lead.userId,
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
      },
    );
    await exec(orgId, lead.userId, 'projects.time.log', {
      projectId: thinProjectId,
      startedAt: '2026-12-10T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '1000000.00',
      costRate: '850000.0000',
    });

    // 2) Active project with healthy 40% margin -> must NOT count toward marginThin.
    const { projectId: healthyProjectId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Healthy Margin Project',
        ownerUserId: owner.userId,
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
      },
    );
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: healthyProjectId,
      startedAt: '2026-12-10T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '1000000.00',
      costRate: '600000.0000',
    });

    // 3) Active project already emitting projects.marginNegative -> must NOT emit projects.marginThin!
    const { projectId: negProjectId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Negative Margin Project',
        ownerUserId: owner.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
        defaultHourlyCostRate: '1200000.0000',
      },
    );
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: negProjectId,
      startedAt: '2026-12-10T02:00:00.000Z',
      durationMinutes: 600,
      billable: false,
    });

    // Owner, Admin, and Project Owner (lead) see marginThin with count=1 and zero PII.
    for (const actorId of [owner.userId, admin.userId, lead.userId]) {
      const items = zTodayItems.parse(
        await query<TodayItem[]>(orgId, actorId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
      );
      const thinItem = items.find((i) => i.title.key === 'projects.marginThin');
      expect(thinItem).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'margin-thin',
        title: { key: 'projects.marginThin', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: '/projects?view=profitability',
      });
      expect(JSON.stringify(thinItem)).not.toContain('Secret Thin Client Engagement');
    }

    // Owner also sees marginNegative for negProjectId, proving both coexist without double-counting negProjectId.
    const ownerItems = zTodayItems.parse(
      await query<TodayItem[]>(orgId, owner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(ownerItems.some((i) => i.title.key === 'projects.marginNegative')).toBe(true);

    // Ordinary non-managing member, viewer, and Org B owner see ZERO marginThin alerts.
    const memberItems = zTodayItems.parse(
      await query<TodayItem[]>(orgId, member.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(memberItems.some((i) => i.title.key === 'projects.marginThin')).toBe(false);

    const viewerItems = zTodayItems.parse(
      await query<TodayItem[]>(orgId, viewer.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(viewerItems).toEqual([]);

    const orgBItems = zTodayItems.parse(
      await query<TodayItem[]>(orgB, otherOwner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(orgBItems).toEqual([]);

    // 4) Private thin project owned by owner: visible to owner (count=2), invisible to non-member lead (count=1).
    const { projectId: privateThinId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Private Thin Engagement',
        visibility: 'private',
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
      },
    );
    await exec(orgId, owner.userId, 'projects.time.log', {
      projectId: privateThinId,
      startedAt: '2026-12-10T02:00:00.000Z',
      durationMinutes: 600,
      billable: true,
      hourlyRate: '1000000.00',
      costRate: '900000.0000',
    });

    const ownerAfterPrivate = zTodayItems.parse(
      await query<TodayItem[]>(orgId, owner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(ownerAfterPrivate.find((i) => i.title.key === 'projects.marginThin')?.count).toBe(2);

    const leadAfterPrivate = zTodayItems.parse(
      await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(leadAfterPrivate.find((i) => i.title.key === 'projects.marginThin')?.count).toBe(1);

    // 5) Archiving thinProjectId removes it from lead's marginThin alert.
    await exec(orgId, owner.userId, 'projects.project.set_status', {
      projectId: thinProjectId,
      status: 'archived',
    });
    const leadAfterArchive = zTodayItems.parse(
      await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(leadAfterArchive.some((i) => i.title.key === 'projects.marginThin')).toBe(false);
  });
});
