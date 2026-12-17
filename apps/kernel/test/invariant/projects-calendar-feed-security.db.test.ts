// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Project Calendar .ics / webcal:// feeds on PostgreSQL 17 (#9409, Refs #9407):
// - Cross-org isolation, non-member refusal, and owner_user_id = NULL fail-closed private project check (COALESCE).
// - Legal-entity task isolation inside SECURITY DEFINER project_calendar_feed_events(text).
// - Immediate auto-revoke triggers on private project member removal & org -> private visibility change.
// - Locked-down SQL EXECUTE grants (ludy_app only on public_page_org / project_calendar_feed_events); full actor RLS matrix pinned in rls-matrix.db.test.ts.
// Part of the invariant suite: keep self-contained (import only code under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCalendarFeedRotateResult,
  ProjectCalendarFeedUpsertResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { projectCalendarFeed, type ProjectCalendarFeedData } from '../../src/projects-calendar-feed.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('project calendar feed security invariants (#9409)', () => {
  const dbName = `ludy_test_proj_cal_sec_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    const root = createDbClient({ connectionString: ADMIN as string }, dbIds);
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (user: 'app' | 'worker', pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.role(user) : `ludy_${user}`;
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: login('app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: login('worker', 'test-worker-pw'), max: 4 }, dbIds);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled([appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const root = createDbClient({ connectionString: ADMIN }, dbIds);
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('enforces COALESCE fail-closed private ownership when owner_user_id IS NULL, org -> private revocation, legal-entity filtering, and SQL grant isolation', async () => {
    const db = createDb(appPool!);
    const person = (tag: string) =>
      upsertIdentity(db, {
        issuer: 'invariant',
        subject: randomUUID(),
        email: `${tag}-${randomUUID().slice(0, 8)}@projcal-sec.test`,
        name: null,
      });

    const ownerA = await person('owner-a');
    const memberA = await person('member-a');
    const entityMemberA = await person('le-a');
    const ownerB = await person('owner-b');

    const { orgId: orgA } = await createOrg(rt, asUser(ownerA), 'ProjCal Security A');
    const { orgId: orgB } = await createOrg(rt, asUser(ownerB), 'ProjCal Security B');

    let defaultEntityId = '';
    let branchEntityId = '';
    await withAdmin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')",
        [orgA, memberA, entityMemberA],
      );
      defaultEntityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgA])
      ).rows[0]!.id;
      branchEntityId = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Guard', 'branch', $2) RETURNING id",
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [orgA, entityMemberA, branchEntityId, ownerA],
      );
    });

    // 1. Private project with owner_user_id = NULL + removed project_member MUST return NULL / 404 (no three-valued NULL bypass).
    const { projectId: privProjectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Private Ownerless Invariant', visibility: 'private' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.member.add',
      { projectId: privProjectId, userId: memberA },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const privFeed = await rt.execute<ProjectCalendarFeedRotateResult>(
      'projects.calendar_feed.rotate',
      { projectId: privProjectId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(await projectCalendarFeed(rt, privFeed.token)).not.toBeNull();

    // Cross-org and non-member cannot read feed settings.
    await expect(
      rt.query('projects.calendar_feed.get', { projectId: privProjectId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      rt.query('projects.calendar_feed.get', { projectId: privProjectId }, { actor: asUser(entityMemberA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });

    // Remove memberA and null out owner_user_id directly to verify COALESCE(..., false) fail-closed check even if unrevoked row existed.
    await rt.execute(
      'projects.member.remove',
      { projectId: privProjectId, userId: memberA },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(await projectCalendarFeed(rt, privFeed.token)).toBeNull();
    await withAdmin(async (c) => {
      await c.query('UPDATE ludy_projects.project SET owner_user_id = NULL WHERE org_id = $1 AND id = $2', [
        orgA,
        privProjectId,
      ]);
      // Even if a stale unrevoked feed row existed (bypassed triggers), project_calendar_feed_events MUST return NULL cleanly.
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query('UPDATE ludy_projects.project_calendar_feed SET revoked_at = NULL WHERE project_id = $1 AND member_id = $2', [
        privProjectId,
        memberA,
      ]);
      await c.query('COMMIT');
    });
    expect(await projectCalendarFeed(rt, privFeed.token)).toBeNull();

    // 2. Legal-entity scoping & org -> private auto-revoke trigger.
    const { projectId: orgProjectId } = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Org Entity Scope Invariant', visibility: 'org' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const due = new Date(Date.now() + 2 * 86_400_000).toISOString();
    let hqTask = '';
    let branchTask = '';
    await withAdmin(async (c) => {
      const makeTask = async (title: string, entityId: string) => {
        const tid = (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, due, legal_entity_id) VALUES ($1, $2, 'human', 'user', $3::timestamptz, $4) RETURNING id",
            [orgA, title, due, entityId],
          )
        ).rows[0]!.id;
        await c.query(
          'INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)',
          [orgA, orgProjectId, tid, ownerA],
        );
        return tid;
      };
      hqTask = await makeTask('HQ Private Task', defaultEntityId);
      branchTask = await makeTask('Branch Scoped Task', branchEntityId);
    });

    const leFeed = await rt.execute<ProjectCalendarFeedUpsertResult>(
      'projects.calendar_feed.upsert',
      { projectId: orgProjectId, privacyMasked: false },
      { actor: asUser(entityMemberA), orgId: orgA },
    );
    const resolvedLe = (await projectCalendarFeed(rt, leFeed.token!)) as ProjectCalendarFeedData;
    expect(resolvedLe.tasks.map((t) => t.id)).toEqual([branchTask]);
    expect(JSON.stringify(resolvedLe)).not.toContain(hqTask);

    // Transitioning org -> private immediately revokes excluded member's feed row via trigger.
    await rt.execute(
      'projects.project.update',
      { projectId: orgProjectId, visibility: 'private' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(await projectCalendarFeed(rt, leFeed.token!)).toBeNull();

    // Worker role is denied EXECUTE on project_calendar_feed_events.
    const w = await workerPool!.connect();
    try {
      await expect(w.query("SELECT ludy_projects.project_calendar_feed_events('x')")).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      w.release();
    }
  });
});
