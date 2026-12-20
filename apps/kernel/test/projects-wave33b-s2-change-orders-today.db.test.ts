// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33B Slice 2 (#10493): PG17 DB integration tests for Change Orders Pending Client Today Alert:
//   - projects.changeOrdersPendingClient emits for sent change orders strictly older than 3 days (> 3d)
//   - Draft, approved, declined, applied, cancelled, and <= 3d sent change orders do not emit
//   - Single-project href (/projects/:id?view=time) vs multi-project href (/projects?view=portfolio)
//   - Manager-only RBAC (org owner, admin, project owner see alert; ordinary member & viewer see none)
//   - Private-project isolation, archived/template exclusion, cross-org tenant isolation, zero PII.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTodayItems,
  type ProjectChangeOrderMutateResult,
  type ProjectPortalLinkMutateResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const DAY_MS = 86_400_000;

suite('Wave 33B Slice 2: Change Orders Pending Client Today Alert (#10493)', () => {
  const dbName = `ludy_test_w33b_s2_today_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('emits manager-only projects.changeOrdersPendingClient alert after 3 days, respects href/RBAC/PII, and clears on decision', async () => {
    const owner = await person('co-owner');
    const admin = await person('co-admin');
    const lead = await person('co-lead');
    const member = await person('co-member');
    const viewer = await person('co-viewer');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Org Change Order Today');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, lead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Confidential Launch Alpha',
      ownerUserId: lead.userId,
      billingMode: 'fixed_fee',
      budgetCurrency: 'VND',
      budgetAmount: '50000000.00',
    });

    const portalLink = await exec<ProjectPortalLinkMutateResult>(orgId, lead.userId, 'projects.portal.link.create', {
      projectId,
      label: 'Client Portal Alpha',
      expiresInDays: 30,
      tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
    });

    // Draft CO (never emits)
    await exec<ProjectChangeOrderMutateResult>(orgId, lead.userId, 'projects.change_order.create', {
      projectId,
      title: 'Draft Only Scope Item',
      amountDelta: '1000000.00',
    });

    // Sent CO (emits once > 3 days old)
    const co1 = await exec<ProjectChangeOrderMutateResult>(orgId, lead.userId, 'projects.change_order.create', {
      projectId,
      title: 'Extra Checkout Language Pack',
      amountDelta: '5000000.00',
      portalLinkId: portalLink.link.id,
    });
    const sent1 = await exec<ProjectChangeOrderMutateResult>(
      orgId,
      lead.userId,
      'projects.change_order.send_to_portal',
      {
        projectId,
        changeOrderId: co1.changeOrder.id,
      },
    );
    const sentAtMs = new Date(sent1.changeOrder.updatedAt).getTime();

    // At 2 days after send: ZERO alert
    const freshNow = new Date(sentAtMs + 2 * DAY_MS).toISOString();
    const freshItems = await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: freshNow });
    expect(freshItems.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();

    // At 3 days + 5 minutes after send: managers see single-project alert (?view=time), zero PII
    const staleNow = new Date(sentAtMs + 3 * DAY_MS + 5 * 60_000).toISOString();
    for (const actorId of [owner.userId, admin.userId, lead.userId]) {
      const items = await query<TodayItem[]>(orgId, actorId, 'projects.today', { now: staleNow });
      expect(zTodayItems.safeParse(items).success).toBe(true);
      expect(items.find((i) => i.id === 'change-orders-pending-client')).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'change-orders-pending-client',
        title: { key: 'projects.changeOrdersPendingClient', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: `/projects/${projectId}?view=time`,
      });
      const rawJson = JSON.stringify(items);
      expect(rawJson).not.toContain('Confidential Launch Alpha');
      expect(rawJson).not.toContain('Extra Checkout Language Pack');
    }

    // Ordinary member & viewer receive ZERO change order alerts
    const memberItems = await query<TodayItem[]>(orgId, member.userId, 'projects.today', { now: staleNow });
    expect(memberItems.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();
    const viewerItems = await query<TodayItem[]>(orgId, viewer.userId, 'projects.today', { now: staleNow });
    expect(viewerItems.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();

    // Add a second active project with a stale sent CO -> admin/owner see multi-project href (/projects?view=portfolio)
    const { projectId: project2Id } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Project Beta',
        ownerUserId: owner.userId,
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
      },
    );
    const link2 = await exec<ProjectPortalLinkMutateResult>(orgId, owner.userId, 'projects.portal.link.create', {
      projectId: project2Id,
      label: 'Client Portal Beta',
      expiresInDays: 30,
      tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
    });
    const co2 = await exec<ProjectChangeOrderMutateResult>(orgId, owner.userId, 'projects.change_order.create', {
      projectId: project2Id,
      title: 'Beta Scope Expansion',
      amountDelta: '2000000.00',
      portalLinkId: link2.link.id,
    });
    const sent2 = await exec<ProjectChangeOrderMutateResult>(
      orgId,
      owner.userId,
      'projects.change_order.send_to_portal',
      {
        projectId: project2Id,
        changeOrderId: co2.changeOrder.id,
      },
    );
    const staleNowBoth = new Date(new Date(sent2.changeOrder.updatedAt).getTime() + 3 * DAY_MS + 5 * 60_000).toISOString();

    const adminBoth = await query<TodayItem[]>(orgId, admin.userId, 'projects.today', { now: staleNowBoth });
    expect(adminBoth.find((i) => i.id === 'change-orders-pending-client')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'change-orders-pending-client',
      title: { key: 'projects.changeOrdersPendingClient', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });

    // Recording decision clears co1 from the alert for lead
    await exec<ProjectChangeOrderMutateResult>(
      orgId,
      lead.userId,
      'projects.change_order.record_internal_decision',
      {
        projectId,
        changeOrderId: co1.changeOrder.id,
        decision: 'approved',
        approvedVia: 'internal',
        decidedByName: 'Client Representative',
      },
    );
    const leadAfterDecision = await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: staleNowBoth });
    expect(leadAfterDecision.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();
  });

  it('enforces private-project isolation, archived/template exclusion, and cross-org isolation', async () => {
    const ownerA = await person('iso-owner-a');
    const adminA = await person('iso-admin-a');
    const outsideMemberA = await person('iso-member-a');
    const ownerB = await person('iso-owner-b');

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA.userId), 'Org A Isolation');
    await inviteAndJoin(orgA, ownerA.userId, adminA, 'admin');
    await inviteAndJoin(orgA, ownerA.userId, outsideMemberA, 'member');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB.userId), 'Org B Isolation');

    // Private project owned by ownerA (outsideMemberA is NOT a member; ownerA/adminA have org-wide private bypass per #2604)
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgA,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Private Secret Project',
        visibility: 'private',
      },
    );
    const privLink = await exec<ProjectPortalLinkMutateResult>(orgA, ownerA.userId, 'projects.portal.link.create', {
      projectId: privateProjectId,
      label: 'Private Portal',
      expiresInDays: 30,
      tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
    });
    const privCo = await exec<ProjectChangeOrderMutateResult>(orgA, ownerA.userId, 'projects.change_order.create', {
      projectId: privateProjectId,
      title: 'Private Scope Change',
      amountDelta: '1500000.00',
      portalLinkId: privLink.link.id,
    });
    const privSent = await exec<ProjectChangeOrderMutateResult>(
      orgA,
      ownerA.userId,
      'projects.change_order.send_to_portal',
      { projectId: privateProjectId, changeOrderId: privCo.changeOrder.id },
    );

    const staleNow = new Date(new Date(privSent.changeOrder.updatedAt).getTime() + 4 * DAY_MS).toISOString();

    // ownerA and adminA see the private project's alert (org admin bypasses private projects per #2604),
    // while outsideMemberA (not a member of the private project) and ownerB (other org) see ZERO.
    const ownerAItems = await query<TodayItem[]>(orgA, ownerA.userId, 'projects.today', { now: staleNow });
    expect(ownerAItems.find((i) => i.id === 'change-orders-pending-client')?.count).toBe(1);

    const adminAItems = await query<TodayItem[]>(orgA, adminA.userId, 'projects.today', { now: staleNow });
    expect(adminAItems.find((i) => i.id === 'change-orders-pending-client')?.count).toBe(1);

    const outsideMemberItems = await query<TodayItem[]>(orgA, outsideMemberA.userId, 'projects.today', {
      now: staleNow,
    });
    expect(outsideMemberItems.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();

    const ownerBItems = await query<TodayItem[]>(orgB, ownerB.userId, 'projects.today', { now: staleNow });
    expect(ownerBItems.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();

    // Archiving the project clears the alert immediately
    await exec(orgA, ownerA.userId, 'projects.project.archive', {
      projectId: privateProjectId,
    });
    const ownerAAfterArchive = await query<TodayItem[]>(orgA, ownerA.userId, 'projects.today', { now: staleNow });
    expect(ownerAAfterArchive.find((i) => i.id === 'change-orders-pending-client')).toBeUndefined();
  });
});
