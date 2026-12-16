// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for Project Calendar .ics / webcal:// feed (#9409, Refs #9407):
// - Default ADR-0037 privacy-masked mode ("Ludy: Cột mốc dự án" / "Ludy: Hạn dự án", NULL titles in SQL definer, zero DESCRIPTION).
// - SHA-256 token hashing only (never plaintext in DB or audit; 404 opaque for invalid/revoked/rotated/non-member/deleted-project).
// - Milestones + Tasks toggles, RFC 5545 line folding (<=75 octets), deterministic UIDs, VALARM -PT10M, Cache-Control: private, no-store.
// - Immediate auto-revoke trigger on private project member removal, viewer read-only support, template project refusal,
//   legal-entity scoped task filtering, disabled account, closed org, PROJECTS module off + runsWhenOff revoke, billing entitlement,
//   cross-tenant isolation, HTTP rate limit (429), and locked-down SQL grants.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ProjectCalendarFeedRotateResult,
  ProjectCalendarFeedUpsertResult,
  ProjectCalendarFeedView,
  ProjectMilestoneMutateResult,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { projectCalendarFeed, type ProjectCalendarFeedData } from '../src/projects-calendar-feed.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const UTF8 = new TextEncoder();
const suite = ADMIN ? describe : describe.skip;

suite('projects calendar ICS feed on PostgreSQL (#9409)', () => {
  const dbName = `ludy_test_proj_cal_feed_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let unentitledApp: Runtime;
  let http: (options?: { limit?: RateLimiter; runtime?: Runtime }) => ReturnType<typeof createHttpApp>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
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

  const register = (db: Db, entitlements?: () => Promise<readonly string[]>) =>
    new Runtime(db, { manifests: TEST_MANIFESTS, ...(entitlements ? { entitlements } : {}) }).register({
      commands: [
        ...kernelCommands,
        ...projectsCommands,
        orgPurgeCommand({ store: { deleteMany: async () => 0 } as unknown as BlobStore }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

  async function orgFixture() {
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${who}-${randomUUID().slice(0, 8)}@projcalfeed.test`,
        name: null,
      });
    const owner = await person('owner');
    const { orgId } = await createOrg(app, asUser(owner), `Dự án Cal ${randomUUID().slice(0, 6)}`);
    const [memberA, memberB, viewer] = [await person('a'), await person('b'), await person('viewer')];
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, memberA, memberB, viewer],
      ),
    );
    const slug = (
      await admin((c) => c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))
    ).rows[0]?.slug as string;

    const exec = <T>(userId: string, command: string, input: unknown) =>
      app.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });
    const execNoKey = <T>(userId: string, command: string, input: unknown) =>
      app.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(userId: string, name: string, input: unknown) =>
      app.query<T>(name, input, { actor: asUser(userId), orgId });
    return { orgId, slug, owner, memberA, memberB, viewer, exec, execNoKey, query };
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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    app = register(createDb(appPool));
    unentitledApp = register(createDb(appPool), async () => []);

    const config = loadConfig({
      DATABASE_URL: login('ludy_app', 'test-app-pw'),
      AUTH_JWT_SECRET: 'test-only-jwt-secret-proj-cal-feed-01234',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    http = (options) =>
      createHttpApp({
        config,
        runtime: options?.runtime ?? app,
        store: {} as BlobStore,
        authenticate: createAuthenticator(config, createDb(appPool)),
        pool: appPool,
        aiEnabled: false,
        ...(options?.limit ? { calendarFeedLimit: options.limit } : {}),
      });
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('defaults to ADR-0037 privacy-masked ICS with SQL NULL masking, milestone/task toggles, folding, and rate limits', async () => {
    const o = await orgFixture();
    const { projectId } = await o.exec<{ projectId: string }>(o.owner, 'projects.project.create', {
      name: 'Chiến dịch Ra mắt Q4 Bí mật',
      visibility: 'org',
    });

    const futureDate = new Date(Date.now() + 3 * 86_400_000);
    const targetOn = futureDate.toISOString().slice(0, 10);
    const dueIso = `${targetOn}T09:00:00.000Z`;
    const duePastIso = new Date(Date.now() - 200 * 86_400_000).toISOString();

    const { milestone } = await o.exec<ProjectMilestoneMutateResult>(o.owner, 'projects.milestone.create', {
      projectId,
      name: 'Ký hợp đồng chiến lược đối tác cấp cao',
      targetOn,
    });
    const archivedMs = await o.exec<ProjectMilestoneMutateResult>(o.owner, 'projects.milestone.create', {
      projectId,
      name: 'Cột mốc đã lưu trữ',
      targetOn,
    });
    await o.exec(o.owner, 'projects.milestone.update', {
      projectId,
      milestoneId: archivedMs.milestone.id,
      status: 'archived',
    });

    const longVietnameseTitle =
      'Hoàn thiện tài liệu đấu thầu phân hệ quản trị nhân sự và bảng lương thông minh năm 2027 🚀';
    const { taskId } = await o.exec<{ taskId: string }>(o.owner, 'projects.task.create', {
      projectId,
      title: longVietnameseTitle,
      assigneePositionId: null,
      priority: 'high',
      due: dueIso,
    });
    await o.exec<{ taskId: string }>(o.owner, 'projects.task.create', {
      projectId,
      title: 'Việc quá cũ ngoài khung 90 ngày',
      assigneePositionId: null,
      due: duePastIso,
    });
    const { taskId: cancelledTaskId } = await o.exec<{ taskId: string }>(o.owner, 'projects.task.create', {
      projectId,
      title: 'Việc đã hủy bỏ',
      assigneePositionId: null,
      due: dueIso,
    });
    await o.exec(o.owner, 'kernel.task.set_status', { id: cancelledTaskId, status: 'cancelled' });

    // Viewer can subscribe read-only; no feed initially. Passing idempotencyKey to noIdempotency commands is rejected.
    expect(await o.query<ProjectCalendarFeedView | null>(o.viewer, 'projects.calendar_feed.get', { projectId })).toBeNull();
    await expect(o.exec(o.viewer, 'projects.calendar_feed.upsert', { projectId })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_UNSUPPORTED',
    });
    const created = await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.viewer, 'projects.calendar_feed.upsert', {
      projectId,
    });
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.feed.privacyMasked).toBe(true);
    expect(created.feed.includeMilestones).toBe(true);
    expect(created.feed.includeTasks).toBe(true);

    // Definer masks projectName, milestone name, and task title to NULL in SQL when privacy_masked = true.
    const definerData = (await projectCalendarFeed(app, created.token!)) as ProjectCalendarFeedData;
    expect(definerData.slug).toBe(o.slug);
    expect(definerData.privacyMasked).toBe(true);
    expect(definerData.projectName).toBeNull();
    expect(definerData.milestones.map((m) => [m.id, m.targetOn, m.name])).toEqual([[milestone.id, targetOn, null]]);
    expect(definerData.tasks.map((t) => [t.id, t.title])).toEqual([[taskId, null]]);
    const serialized = JSON.stringify(definerData);
    expect(serialized).not.toContain('Chiến lược');
    expect(serialized).not.toContain('đấu thầu');
    expect(serialized).not.toContain('đã lưu trữ');
    expect(serialized).not.toContain('đã hủy');

    // HTTP /cal/<token>.ics serves private, no-store, text/calendar, masked summaries, VALARM, and PT15M refresh.
    const resMasked = await http().request(`/cal/${created.token!}.ics`);
    expect(resMasked.status).toBe(200);
    expect(resMasked.headers.get('content-type')).toBe('text/calendar; charset=utf-8');
    expect(resMasked.headers.get('cache-control')).toBe('private, no-store');
    expect(resMasked.headers.get('referrer-policy')).toBe('no-referrer');
    const rawMasked = await resMasked.text();
    for (const line of rawMasked.split('\r\n')) {
      expect(UTF8.encode(line).length).toBeLessThanOrEqual(75);
    }
    const unfoldedMasked = rawMasked.replace(/\r\n /g, '');
    expect(unfoldedMasked).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT15M\r\n');
    expect(unfoldedMasked).toContain('TRIGGER:-PT10M\r\n');
    expect(unfoldedMasked).toContain(`UID:feed-proj-milestone-${milestone.id}@ludy\r\n`);
    expect(unfoldedMasked).toContain(`UID:feed-proj-task-${taskId}@ludy\r\n`);
    expect(unfoldedMasked).toContain('SUMMARY:Ludy: Cột mốc dự án\r\n');
    expect(unfoldedMasked).toContain('SUMMARY:Ludy: Hạn dự án\r\n');
    expect(unfoldedMasked).not.toContain('Chiến lược');
    expect(unfoldedMasked).not.toContain('đấu thầu');

    // Unmask titles and verify milestone/task filters work cleanly (returns token: null on live preference update).
    const unmasked = await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.viewer, 'projects.calendar_feed.upsert', {
      projectId,
      privacyMasked: false,
      includeMilestones: true,
      includeTasks: false,
    });
    expect(unmasked.token).toBeNull();
    expect(unmasked.feed.privacyMasked).toBe(false);
    expect(unmasked.feed.includeTasks).toBe(false);

    const resMilestonesOnly = await http().request(`/cal/${created.token!}.ics`);
    expect(resMilestonesOnly.status).toBe(200);
    const rawMilestonesOnly = await resMilestonesOnly.text();
    const unfoldedMilestonesOnly = rawMilestonesOnly.replace(/\r\n /g, '');
    expect(unfoldedMilestonesOnly).toContain('SUMMARY:Ký hợp đồng chiến lược đối tác cấp cao\r\n');
    expect(unfoldedMilestonesOnly).not.toContain(`feed-proj-task-${taskId}`);

    await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.viewer, 'projects.calendar_feed.upsert', {
      projectId,
      includeMilestones: false,
      includeTasks: true,
    });
    const resTasksOnly = await http().request(`/cal/${created.token!}.ics`);
    expect(resTasksOnly.status).toBe(200);
    const rawTasksOnly = await resTasksOnly.text();
    for (const line of rawTasksOnly.split('\r\n')) {
      expect(UTF8.encode(line).length).toBeLessThanOrEqual(75);
    }
    const unfoldedTasksOnly = rawTasksOnly.replace(/\r\n /g, '');
    expect(unfoldedTasksOnly).toContain(`SUMMARY:${longVietnameseTitle}\r\n`);
    expect(unfoldedTasksOnly).not.toContain(`feed-proj-milestone-${milestone.id}`);

    // Rate limiting returns 429 cleanly.
    const tightLimit = new RateLimiter({ perMinute: 1 });
    const limitedApp = http({ limit: tightLimit });
    expect((await limitedApp.request(`/cal/${created.token!}.ics`)).status).toBe(200);
    expect((await limitedApp.request(`/cal/${created.token!}.ics`)).status).toBe(429);
  });

  it('stores SHA-256 hash only, rotates/revokes cleanly, rejects templates, and keeps cross-org & private boundaries strict', async () => {
    const oA = await orgFixture();
    const oB = await orgFixture();

    const { projectId } = await oA.exec<{ projectId: string }>(oA.owner, 'projects.project.create', {
      name: 'Dự án Riêng tư Mật',
      visibility: 'private',
    });

    // Non-member of private project is refused; owner adds memberA then removes memberA.
    await expect(oA.query(oA.memberA, 'projects.calendar_feed.get', { projectId })).rejects.toMatchObject({ status: 404 });
    await expect(oA.execNoKey(oA.memberA, 'projects.calendar_feed.upsert', { projectId })).rejects.toMatchObject({ status: 404 });
    await oA.exec(oA.owner, 'projects.member.add', { projectId, userId: oA.memberA });

    const createdA = await oA.execNoKey<ProjectCalendarFeedUpsertResult>(oA.memberA, 'projects.calendar_feed.upsert', { projectId });
    const rotatedA = await oA.execNoKey<ProjectCalendarFeedRotateResult>(oA.memberA, 'projects.calendar_feed.rotate', { projectId });
    expect(rotatedA.token).not.toBe(createdA.token);
    expect(await projectCalendarFeed(app, createdA.token!)).toBeNull();
    expect((await http().request(`/cal/${createdA.token!}.ics`)).status).toBe(404);
    expect((await http().request(`/cal/${rotatedA.token}.ics`)).status).toBe(200);

    // Cross-tenant isolation: Org B owner cannot read/mutate Org A project calendar feed.
    await expect(oB.query(oB.owner, 'projects.calendar_feed.get', { projectId })).rejects.toMatchObject({ status: 404 });
    await expect(oB.execNoKey(oB.owner, 'projects.calendar_feed.upsert', { projectId })).rejects.toMatchObject({ status: 404 });

    // Only SHA-256 hash in DB and zero plaintext tokens in audit_event.
    const dbHashes = await admin((c) =>
      c.query<{ token_sha256: string }>(
        'SELECT token_sha256 FROM ludy_projects.project_calendar_feed WHERE org_id = $1 AND project_id = $2 AND revoked_at IS NULL',
        [oA.orgId, projectId],
      ),
    );
    expect(dbHashes.rows).toHaveLength(1);
    expect(dbHashes.rows[0]?.token_sha256).toMatch(/^[0-9a-f]{64}$/);
    const auditDump = await admin(async (c) =>
      JSON.stringify(
        (await c.query("SELECT * FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'projects.calendar_feed.%'", [oA.orgId])).rows,
      ),
    );
    expect(auditDump).not.toContain(createdA.token!);
    expect(auditDump).not.toContain(rotatedA.token);

    // Removing memberA from private project immediately auto-revokes via trigger; re-adding does NOT revive old token.
    await oA.exec(oA.owner, 'projects.member.remove', { projectId, userId: oA.memberA });
    expect(await projectCalendarFeed(app, rotatedA.token)).toBeNull();
    expect((await http().request(`/cal/${rotatedA.token}.ics`)).status).toBe(404);
    await oA.exec(oA.owner, 'projects.member.add', { projectId, userId: oA.memberA });
    expect(await projectCalendarFeed(app, rotatedA.token)).toBeNull();

    // Template projects are rejected cleanly.
    const tpl = await oA.exec<{ templateId: string }>(oA.owner, 'projects.template.create', {
      name: 'Mẫu dự án không tạo feed',
      tasks: [{ title: 'Việc mẫu' }],
    });
    await expect(oA.execNoKey(oA.owner, 'projects.calendar_feed.upsert', { projectId: tpl.templateId })).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
    });

    // Org -> private transition revokes excluded members' feeds so re-adding later never revives them.
    const { projectId: orgProjId } = await oA.exec<{ projectId: string }>(oA.owner, 'projects.project.create', {
      name: 'Dự án chuyển riêng tư',
      visibility: 'org',
    });
    const memberFeedBeforePrivate = await oA.execNoKey<ProjectCalendarFeedUpsertResult>(
      oA.memberB,
      'projects.calendar_feed.upsert',
      { projectId: orgProjId },
    );
    expect(await projectCalendarFeed(app, memberFeedBeforePrivate.token!)).not.toBeNull();
    await oA.exec(oA.owner, 'projects.project.update', { projectId: orgProjId, visibility: 'private' });
    expect(await projectCalendarFeed(app, memberFeedBeforePrivate.token!)).toBeNull();
    await oA.exec(oA.owner, 'projects.member.add', { projectId: orgProjId, userId: oA.memberB });
    expect(await projectCalendarFeed(app, memberFeedBeforePrivate.token!)).toBeNull();
  });

  it('enforces legal-entity task filtering, module/entitlement gates, runsWhenOff revoke, disabled users, deleted projects, and SQL grants', async () => {
    const o = await orgFixture();
    const { projectId } = await o.exec<{ projectId: string }>(o.owner, 'projects.project.create', {
      name: 'Dự án Đa pháp nhân',
      visibility: 'org',
    });

    const branchEntityId = await admin(async (c) => {
      const entity = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Hà Nội', 'branch', $2) RETURNING id",
          [o.orgId, o.owner],
        )
      ).rows[0]!.id;
      await c.query(
        "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
        [o.orgId, o.memberA, entity, o.owner],
      );
      return entity;
    });
    const defaultEntityId = (
      await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [o.orgId]))
    ).rows[0]!.id;

    const due = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const addRawTask = async (title: string, legalEntityId: string | null) =>
      admin(async (c) => {
        const id = (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, due, legal_entity_id) VALUES ($1, $2, 'human', 'user', $3::timestamptz, $4) RETURNING id",
            [o.orgId, title, due, legalEntityId],
          )
        ).rows[0]!.id;
        await c.query(
          'INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)',
          [o.orgId, projectId, id, o.owner],
        );
        return id;
      });

    const hqTask = await addRawTask('Việc Trụ sở chính', defaultEntityId);
    const branchTask = await addRawTask('Việc Chi nhánh HN', branchEntityId);
    const sharedTask = await addRawTask('Việc dùng chung toàn tổ chức', null);

    const branchFeed = await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.memberA, 'projects.calendar_feed.upsert', {
      projectId,
      privacyMasked: false,
    });
    const resolvedBranch = (await projectCalendarFeed(app, branchFeed.token!)) as ProjectCalendarFeedData;
    expect(resolvedBranch.tasks.map((t) => t.id).sort()).toEqual([branchTask, sharedTask].sort());
    expect(JSON.stringify(resolvedBranch)).not.toContain(hqTask);

    // Unentitled runtime -> 404 opaque.
    expect(await projectCalendarFeed(unentitledApp, branchFeed.token!)).toBeNull();
    expect((await http({ runtime: unentitledApp }).request(`/cal/${branchFeed.token!}.ics`)).status).toBe(404);

    // Disabled user stops feed, re-enabled restores it.
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.memberA]));
    expect(await projectCalendarFeed(app, branchFeed.token!)).toBeNull();
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.memberA]));
    expect(await projectCalendarFeed(app, branchFeed.token!)).not.toBeNull();

    // Turning projects module off stops public reads while runsWhenOff revoke still works.
    await app.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(await projectCalendarFeed(app, branchFeed.token!)).toBeNull();
    expect((await http().request(`/cal/${branchFeed.token!}.ics`)).status).toBe(404);
    expect(await o.exec(o.memberA, 'projects.calendar_feed.revoke', { projectId })).toEqual({ revoked: true });
    expect(await o.exec(o.memberA, 'projects.calendar_feed.revoke', { projectId })).toEqual({ revoked: false });

    // Re-enable module, create owner feed, delete project -> ON DELETE CASCADE stops feed cleanly.
    await app.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: true },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const ownerFeed = await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.owner, 'projects.calendar_feed.upsert', {
      projectId,
    });
    const memberBFeed = await o.execNoKey<ProjectCalendarFeedUpsertResult>(o.memberB, 'projects.calendar_feed.upsert', {
      projectId,
    });
    expect(await projectCalendarFeed(app, memberBFeed.token!)).not.toBeNull();

    // Removing a member from the org stops their feed via ON DELETE CASCADE on tenant_member.
    await app.execute(
      'kernel.member.remove',
      { userId: o.memberB },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(await projectCalendarFeed(app, memberBFeed.token!)).toBeNull();

    // Closing the org stops all feeds while leaving project intact; re-activating or deleting project handles cleanup.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1", [o.orgId]));
    expect(await projectCalendarFeed(app, ownerFeed.token!)).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", [o.orgId]));

    expect(await projectCalendarFeed(app, ownerFeed.token!)).not.toBeNull();
    await admin((c) => c.query('DELETE FROM ludy_projects.project WHERE org_id = $1 AND id = $2', [o.orgId, projectId]));
    expect(await projectCalendarFeed(app, ownerFeed.token!)).toBeNull();
    expect((await http().request(`/cal/${ownerFeed.token!}.ics`)).status).toBe(404);

    const fnGrants = await admin(async (c) =>
      (
        await c.query<{ routine_name: string; grantee: string }>(
          "SELECT routine_name, grantee FROM information_schema.role_routine_grants WHERE routine_schema = 'ludy_projects' AND routine_name IN ('public_page_org', 'project_calendar_feed_events') AND grantee NOT IN ('postgres') ORDER BY 1, 2",
        )
      ).rows,
    );
    expect(fnGrants).toEqual([
      { routine_name: 'project_calendar_feed_events', grantee: 'ludy_app' },
      { routine_name: 'public_page_org', grantee: 'ludy_app' },
    ]);

    const updateCols = await admin(async (c) =>
      (
        await c.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'ludy_tenant' AND table_schema = 'ludy_projects' AND table_name = 'project_calendar_feed' AND privilege_type = 'UPDATE' ORDER BY 1",
        )
      ).rows.map((r) => r.column_name),
    );
    expect(updateCols).toEqual(['include_milestones', 'include_tasks', 'privacy_masked', 'revoked_at', 'updated_at']);

    const w = await workerPool.connect();
    try {
      await expect(w.query("SELECT ludy_projects.project_calendar_feed_events('x')")).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      w.release();
    }
  });
});
