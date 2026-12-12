// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 1 (Refs #8346, Refs #8338): Optional project budgets, decimal.js burn metrics,
// projects.today 80%/100% burn nudges, and strict org_id + #2604 private-project isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBoard,
  zProjectDetail,
  zProjectListResult,
  zProjectTimeSummaryResult,
  zTodayItems,
  type ProjectBoard,
  type ProjectDetail,
  type ProjectListResult,
  type ProjectTimeSummaryResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOW = '2026-11-15T04:00:00.000Z';

suite('Wave 17B Slice 1: optional project budgets & burn nudges (Refs #8346, #8338)', () => {
  const dbName = `ludy_test_proj_budget_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-budget.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(orgId: string, ownerId: string, user: { email: string; userId: string }, role: 'admin' | 'member' | 'viewer') {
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

  async function seedParty(orgId: string, name: string): Promise<string> {
    return withAdmin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'organization', $2) RETURNING id`,
        [orgId, name],
      );
      return res.rows[0]!.id;
    });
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
      await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('creates, updates, and clears optional project budgets across billing modes and client parties', async () => {
    const owner = await person('owner-crud');
    const org = await createOrg(db, {
      name: 'Budget Agency',
      slug: `budget-agency-${randomUUID().slice(0, 6)}`,
      ownerUserId: owner.userId,
    });
    const clientPartyId = await seedParty(org.orgId, 'Acme Client Co');

    // Default project without budget has null fields and status='none'.
    const { projectId: plainId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Internal Ops',
    });
    const plainDetail = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: plainId }),
    );
    expect(plainDetail.billingMode).toBeNull();
    expect(plainDetail.budgetAmount).toBeNull();
    expect(plainDetail.budgetCurrency).toBe('VND');
    expect(plainDetail.budgetHours).toBeNull();
    expect(plainDetail.clientPartyId).toBeNull();
    expect(plainDetail.budgetSummary).toMatchObject({
      hasBudget: false,
      status: 'none',
      spentAmount: '0.00',
      unbilledAmount: '0.00',
      burnPct: null,
      hoursUsed: '0.00',
      hoursBurnPct: null,
    });

    // Create fixed_fee project with client party.
    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Website Redesign',
      billingMode: 'fixed_fee',
      budgetAmount: '50000000',
      budgetCurrency: 'VND',
      budgetHours: '80',
      clientPartyId,
    });

    const createdDetail = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId }),
    );
    expect(createdDetail.billingMode).toBe('fixed_fee');
    expect(createdDetail.budgetAmount).toBe('50000000.00');
    expect(createdDetail.budgetCurrency).toBe('VND');
    expect(createdDetail.budgetHours).toBe('80.00');
    expect(createdDetail.clientPartyId).toBe(clientPartyId);
    expect(createdDetail.budgetSummary).toMatchObject({
      hasBudget: true,
      status: 'healthy',
      budgetAmount: '50000000.00',
      spentAmount: '0.00',
      remainingAmount: '50000000.00',
      burnPct: '0.0',
      budgetHours: '80.00',
      hoursUsed: '0.00',
      remainingHours: '80.00',
      hoursBurnPct: '0.0',
    });

    // List exposes budget metadata too.
    const listRes = zProjectListResult.parse(
      await query<ProjectListResult>(org.orgId, owner.userId, 'projects.project.list', {}),
    );
    const listed = listRes.projects.find((p) => p.id === projectId);
    expect(listed).toMatchObject({
      billingMode: 'fixed_fee',
      budgetAmount: '50000000.00',
      budgetCurrency: 'VND',
      budgetHours: '80.00',
      clientPartyId,
    });

    // Update to time_and_materials in USD, then retainer in EUR.
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      billingMode: 'time_and_materials',
      budgetAmount: '12500.5',
      budgetCurrency: 'USD',
      budgetHours: '120.25',
    });
    const tmDetail = await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId });
    expect(tmDetail.billingMode).toBe('time_and_materials');
    expect(tmDetail.budgetAmount).toBe('12500.50');
    expect(tmDetail.budgetCurrency).toBe('USD');
    expect(tmDetail.budgetHours).toBe('120.25');

    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      billingMode: 'retainer',
      budgetCurrency: 'EUR',
    });
    const retainerDetail = await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId });
    expect(retainerDetail.billingMode).toBe('retainer');
    expect(retainerDetail.budgetCurrency).toBe('EUR');

    // Clear budget back to null cleanly.
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      billingMode: null,
      budgetAmount: null,
      budgetHours: null,
      clientPartyId: null,
    });
    const clearedDetail = await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId });
    expect(clearedDetail.billingMode).toBeNull();
    expect(clearedDetail.budgetAmount).toBeNull();
    expect(clearedDetail.budgetHours).toBeNull();
    expect(clearedDetail.clientPartyId).toBeNull();
    expect(clearedDetail.budgetSummary?.hasBudget).toBe(false);
    expect(clearedDetail.budgetSummary?.status).toBe('none');
  });

  it('computes exact decimal.js burn across billable/non-billable entries and emits 80%/100% projects.today nudges', async () => {
    const owner = await person('owner-burn');
    const org = await createOrg(db, {
      name: 'Precision Studio',
      slug: `precision-studio-${randomUUID().slice(0, 6)}`,
      ownerUserId: owner.userId,
    });

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'ERP Rollout',
      billingMode: 'fixed_fee',
      budgetAmount: '1000000.00',
      budgetCurrency: 'VND',
      budgetHours: '10.00',
    });

    // Non-billable 120m entry must NOT burn budget hours or amount.
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-14T01:00:00.000Z',
      durationMinutes: 120,
      billable: false,
      hourlyRate: '500000.00',
      note: 'Internal kickoff',
    });

    // Fractional billable entries: 20m + 40m at 100000.00/h -> 33333.33 + 66666.67 = 100000.00 exactly (1.00 h).
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-14T04:00:00.000Z',
      durationMinutes: 20,
      billable: true,
      hourlyRate: '100000.00',
    });
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-14T05:00:00.000Z',
      durationMinutes: 40,
      billable: true,
      hourlyRate: '100000.00',
    });

    const healthySummary = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', {
        projectId,
        from: '2026-11-15',
        to: '2026-11-15', // Date filter returns 0 entries, but project-wide budgetSummary stays accurate!
      }),
    );
    expect(healthySummary.entries).toHaveLength(0);
    expect(healthySummary.budgetSummary).toMatchObject({
      spentAmount: '100000.00',
      unbilledAmount: '100000.00',
      remainingAmount: '900000.00',
      burnPct: '10.0',
      hoursUsed: '1.00',
      remainingHours: '9.00',
      hoursBurnPct: '10.0',
      status: 'healthy',
    });

    // Below 80%: zero budget nudges in projects.today.
    const todayHealthy = zTodayItems.parse(
      await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', { now: NOW }),
    );
    expect(todayHealthy.filter((i) => i.id.startsWith('budget-'))).toEqual([]);

    // Log 420m (7h) at 100000.00/h -> total 8.00h (80.0%) and 800000.00 (80.0%) => warning_80!
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-14T06:00:00.000Z',
      durationMinutes: 420,
      billable: true,
      hourlyRate: '100000.00',
    });

    const boardWarn = zProjectBoard.parse(
      await query<ProjectBoard>(org.orgId, owner.userId, 'projects.board', { projectId }),
    );
    expect(boardWarn.project.budgetSummary).toMatchObject({
      spentAmount: '800000.00',
      remainingAmount: '200000.00',
      burnPct: '80.0',
      hoursUsed: '8.00',
      hoursBurnPct: '80.0',
      status: 'warning_80',
    });

    const todayWarn = zTodayItems.parse(
      await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', { now: NOW }),
    );
    expect(todayWarn).toContainEqual({
      kind: 'flag',
      app: 'projects',
      id: `budget-warn:${projectId}`,
      title: { key: 'projects.budgetWarning', params: { pct: 80 } },
      severity: 'warn',
      amount: '800000.00',
      currency: 'VND',
      href: `/projects/${projectId}?view=time`,
    });

    // Log 180m (3h) at 100000.00/h -> total 11.00h (110.0%) and 1100000.00 (110.0%) => over_100!
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-14T14:00:00.000Z',
      durationMinutes: 180,
      billable: true,
      hourlyRate: '100000.00',
    });

    const overSummary = await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', {
      projectId,
    });
    expect(overSummary.budgetSummary).toMatchObject({
      spentAmount: '1100000.00',
      remainingAmount: '-100000.00',
      burnPct: '110.0',
      hoursUsed: '11.00',
      remainingHours: '-1.00',
      hoursBurnPct: '110.0',
      status: 'over_100',
    });

    const todayOver = zTodayItems.parse(
      await query<TodayItem[]>(org.orgId, owner.userId, 'projects.today', { now: NOW }),
    );
    expect(todayOver).toContainEqual({
      kind: 'flag',
      app: 'projects',
      id: `budget-over:${projectId}`,
      title: { key: 'projects.budgetExceeded', params: { pct: 110 } },
      severity: 'block',
      amount: '1100000.00',
      currency: 'VND',
      href: `/projects/${projectId}?view=time`,
    });
  });

  it('enforces org_id tenancy, RBAC, and #2604 private-project RLS on budgets and projects.today nudges', async () => {
    const ownerA = await person('owner-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(db, {
      name: 'Org A',
      slug: `org-a-budget-${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerA.userId,
    });
    const orgB = await createOrg(db, {
      name: 'Org B',
      slug: `org-b-budget-${randomUUID().slice(0, 6)}`,
      ownerUserId: ownerB.userId,
    });

    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');
    await inviteAndJoin(orgA.orgId, ownerA.userId, viewerA, 'viewer');

    const partyB = await seedParty(orgB.orgId, 'Org B Secret Client');

    // Cross-org party reference must be rejected cleanly with 404.
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.project.create', {
        name: 'Bad Cross-Org Client',
        clientPartyId: partyB,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_CLIENT_PARTY_NOT_FOUND', status: 404 });

    // Private project owned by ownerA (memberA is NOT invited).
    const { projectId: privateId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Private Retainer',
      visibility: 'private',
      billingMode: 'retainer',
      budgetAmount: '1000000.00',
      budgetCurrency: 'VND',
    });

    // Push private project over 100% burn.
    await exec(orgA.orgId, ownerA.userId, 'projects.time.log', {
      projectId: privateId,
      startedAt: '2026-11-14T08:00:00.000Z',
      durationMinutes: 120,
      billable: true,
      hourlyRate: '600000.00',
    });

    // Owner A sees the over-budget nudge.
    const ownerAToday = await query<TodayItem[]>(orgA.orgId, ownerA.userId, 'projects.today', { now: NOW });
    expect(ownerAToday.some((i) => i.id === `budget-over:${privateId}`)).toBe(true);

    // Non-member in Org A cannot see private project, its time summary, or its Today nudge (#2604 RLS).
    await expect(
      query<ProjectDetail>(orgA.orgId, memberA.userId, 'projects.project.get', { id: privateId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    const memberAToday = await query<TodayItem[]>(orgA.orgId, memberA.userId, 'projects.today', { now: NOW });
    expect(memberAToday.some((i) => i.id.includes(privateId))).toBe(false);

    // Viewer gets zero Today items.
    const viewerAToday = await query<TodayItem[]>(orgA.orgId, viewerA.userId, 'projects.today', { now: NOW });
    expect(viewerAToday).toEqual([]);

    // Org-visible project owned by ownerA: memberA cannot edit its budget (403 FORBIDDEN).
    const { projectId: orgProjectId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Shared Client Project',
      billingMode: 'fixed_fee',
      budgetAmount: '5000000.00',
    });
    await expect(
      exec(orgA.orgId, memberA.userId, 'projects.project.update', {
        projectId: orgProjectId,
        budgetAmount: '1000.00',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org isolation: Org B cannot see Org A's project or budget nudges.
    await expect(
      query<ProjectDetail>(orgB.orgId, ownerB.userId, 'projects.project.get', { id: orgProjectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    const ownerBToday = await query<TodayItem[]>(orgB.orgId, ownerB.userId, 'projects.today', { now: NOW });
    expect(ownerBToday).toEqual([]);
  });
});
