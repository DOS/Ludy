// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35A Slice 2 (#10870): PG17 DB integration tests for Manager-Only Portal CSAT Recovery Today Alert:
//   - MANAGER_ONLY_PROJECT_TODAY_KEYS exported from @ludy/mod-projects contains 'projects.portalCsatRecoveryNeeded'
//   - projects.today emits projects.portalCsatRecoveryNeeded (severity 'warn', numeric { count } only, zero client PII)
//     for active/done managed projects with unresolved CSAT ratings <= 3 stars (recovery_status = 'needs_recovery')
//   - Single-project href -> /projects/<projectId>?view=portal; multi-project href -> /projects?view=portfolio
//   - Ignores 4-5 star ratings and resolved/acknowledged rows
//   - Strict manager-only RBAC (org owner, admin, project owner see it; ordinary member & viewer see zero)
//   - Private-project (#2604), archived/template exclusion, and cross-org tenant isolation
//   - Calling projects.portal.csat.resolve clears the alert immediately
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTodayItems,
  type ProjectPortalLinkMutateResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  MANAGER_ONLY_PROJECT_TODAY_KEYS,
  projectsCommands,
  projectsQueries,
} from '@ludy/mod-projects';
import { portalCsatSubmit } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SESSION_KEY = Buffer.from('wave35a-s2-csat-today-test-session-key-0123456789abcdef', 'utf8');
const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

suite('Wave 35A Slice 2: Manager-Only Portal CSAT Recovery Today Alert (#10870)', () => {
  const dbName = `ludy_test_w35a_s2_csat_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function createPortalLink(orgId: string, actorId: string, projectId: string, label: string) {
    const token = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>(orgId, actorId, 'projects.portal.link.create', {
      projectId,
      label,
      tokenHash: tokenSha256(token),
      allowHandoverCsat: true,
    });
    return { link: created.link, token };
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

  it('emits manager-only projects.portalCsatRecoveryNeeded with zero PII, enforces RBAC/visibility/tenant isolation, and clears on resolve or archive', async () => {
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.portalCsatRecoveryNeeded')).toBe(true);

    const owner = await person('csat-owner');
    const admin = await person('csat-admin');
    const lead = await person('csat-lead');
    const member = await person('csat-member');
    const viewer = await person('csat-viewer');
    const otherOwner = await person('csat-other-owner');

    const { orgId } = await createOrg(rt, asUser(owner.userId), 'Org CSAT Today');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, lead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { orgId: orgB } = await createOrg(rt, asUser(otherOwner.userId), 'Org CSAT Other');

    // 1) Active project owned by lead + milestone + portal link with CSAT enabled.
    const { projectId: projectAId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Secret Client Redesign',
        ownerUserId: lead.userId,
      },
    );
    const { milestone } = await exec<{ milestone: { id: string } }>(
      orgId,
      lead.userId,
      'projects.milestone.create',
      {
        projectId: projectAId,
        name: 'Phase 1 Handover',
      },
    );
    const { taskId: sharedTaskId } = await exec<{ taskId: string }>(
      orgId,
      lead.userId,
      'projects.task.create',
      {
        projectId: projectAId,
        title: 'Homepage Handover Package',
        milestoneId: milestone.id,
        assigneePositionId: null,
      },
    );
    const portalA = await createPortalLink(orgId, lead.userId, projectAId, 'Portal A');
    await exec(orgId, lead.userId, 'projects.portal.task.add', {
      portalLinkId: portalA.link.id,
      taskId: sharedTaskId,
      clientTitle: 'Homepage Handover Package',
    });

    // Submit a 2-star project rating (needs_recovery) and a 5-star milestone rating (none).
    const lowRes = await portalCsatSubmit(
      rt,
      portalA.token,
      {
        targetKind: 'project',
        targetId: projectAId,
        rating: 2,
        authorName: 'Khach Hang Bi Mat VIP',
        note: 'Thieu tai lieu ban giao noi bo tuyet mat',
        allowTestimonialUse: true,
      },
      undefined,
      SESSION_KEY,
    );
    expect(lowRes.status).toBe('ok');
    if (lowRes.status !== 'ok') throw new Error('expected ok');
    const lowRatingId = lowRes.result.rating.id;

    const highRes = await portalCsatSubmit(
      rt,
      portalA.token,
      {
        targetKind: 'milestone',
        targetId: milestone.id,
        rating: 5,
        authorName: 'Happy Client',
        note: 'Great milestone delivery!',
        allowTestimonialUse: true,
      },
      undefined,
      SESSION_KEY,
    );
    expect(highRes.status).toBe('ok');

    // Owner, Admin, and Project Owner (lead) see portalCsatRecoveryNeeded with count=1, single-project href, zero PII.
    for (const actorId of [owner.userId, admin.userId, lead.userId]) {
      const items = zTodayItems.parse(
        await query<TodayItem[]>(orgId, actorId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
      );
      const alert = items.find((i) => i.title.key === 'projects.portalCsatRecoveryNeeded');
      expect(alert).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'portal-csat-recovery-needed',
        title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: `/projects/${projectAId}?view=portal`,
      });
      const serialized = JSON.stringify(items);
      expect(serialized).not.toContain('Khach Hang Bi Mat VIP');
      expect(serialized).not.toContain('tuyet mat');
      expect(serialized).not.toContain('Secret Client Redesign');
    }

    // Ordinary non-managing member, viewer, and Org B owner see ZERO portalCsatRecoveryNeeded alerts.
    for (const [targetOrg, actorId] of [
      [orgId, member.userId],
      [orgId, viewer.userId],
      [orgB, otherOwner.userId],
    ] as const) {
      const items = zTodayItems.parse(
        await query<TodayItem[]>(targetOrg, actorId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
      );
      expect(items.some((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toBe(false);
    }

    // 2) Private project owned by owner (lead is not a member): 1-star rating yields count=2 & portfolio href for owner,
    // while lead still sees count=1 & projectA href.
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgId,
      owner.userId,
      'projects.project.create',
      {
        name: 'Private Executive Advisory',
        visibility: 'private',
      },
    );
    const portalPrivate = await createPortalLink(orgId, owner.userId, privateProjectId, 'Private Portal');
    const privateLowRes = await portalCsatSubmit(
      rt,
      portalPrivate.token,
      {
        targetKind: 'project',
        targetId: privateProjectId,
        rating: 1,
        authorName: 'Private VIP',
        note: 'Need immediate follow-up',
      },
      undefined,
      SESSION_KEY,
    );
    expect(privateLowRes.status).toBe('ok');

    const ownerAfterPrivate = zTodayItems.parse(
      await query<TodayItem[]>(orgId, owner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(ownerAfterPrivate.find((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'portal-csat-recovery-needed',
      title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });

    const leadAfterPrivate = zTodayItems.parse(
      await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(leadAfterPrivate.find((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'portal-csat-recovery-needed',
      title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: `/projects/${projectAId}?view=portal`,
    });

    // 3) Acknowledging projectA's 2-star CSAT clears it immediately for lead and drops owner count back to 1.
    await exec(orgId, lead.userId, 'projects.portal.csat.resolve', {
      projectId: projectAId,
      ratingId: lowRatingId,
      status: 'acknowledged',
      recoveryNote: 'Scheduled follow-up call with client',
    });

    const leadAfterResolve = zTodayItems.parse(
      await query<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(leadAfterResolve.some((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toBe(false);

    const ownerAfterResolve = zTodayItems.parse(
      await query<TodayItem[]>(orgId, owner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(ownerAfterResolve.find((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'portal-csat-recovery-needed',
      title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: `/projects/${privateProjectId}?view=portal`,
    });

    // 4) Archiving privateProjectId clears the remaining alert for owner.
    await exec(orgId, owner.userId, 'projects.project.set_status', {
      projectId: privateProjectId,
      status: 'archived',
    });
    const ownerAfterArchive = zTodayItems.parse(
      await query<TodayItem[]>(orgId, owner.userId, 'projects.today', { now: '2026-12-15T03:00:00.000Z' }),
    );
    expect(ownerAfterArchive.some((i) => i.title.key === 'projects.portalCsatRecoveryNeeded')).toBe(false);
  });
});
