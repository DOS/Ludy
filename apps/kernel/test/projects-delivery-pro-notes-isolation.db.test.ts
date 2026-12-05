// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration suite for Wave 12 Slice 2 (#6487, ADR-0065 section D2):
//   1) HTTP RPC projects/deliveryAnalytics & projects/delivery/insights read zero rows from ludy_notes
//   2) Zero writes to project, task, or note tables and usage metered under feature projects.delivery_insights
//   3) Caller le_scope isolation (hiddenByEntityCount === 1) in both response and AI prompt
//   4) Deterministic refusal of outside numbers / tainted echoes (AI_OUTPUT_UNSAFE -> ai: 'refused')
//   5) Graceful degradation on AI off, viewer role (forbidden), kill switches (paused), and hard-stop budget (budget)
//   6) Unauthenticated 401, cross-org 404, LUDY_MODULES 404, and ADR-0053 per-org app gate
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InboxReader } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { LocalDiskStore, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { memberMeter } from '../src/ai-meter.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-proj-delivery-pro-s2-notes-isolation-0123456789';
const ISSUER = 'ludy-auth-proj-del-s2';
const suite = ADMIN ? describe : describe.skip;

interface Person {
  userId: string;
  subject: string;
  email: string;
}

function completion(payload: Record<string, unknown>) {
  return {
    id: 'cmp-del-s2-1',
    object: 'chat.completion',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(payload) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 140, completion_tokens: 55, total_tokens: 195 },
  };
}

suite('projects delivery analytics & Vy insights notes isolation on PG17 (#6487)', () => {
  const dbName = `ludy_test_proj_del_iso_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let blobDir = '';
  let pool: pg.Pool | undefined;
  let db: Db;
  let rt: Runtime;
  let apps: {
    on: ReturnType<typeof createHttpApp>;
    off: ReturnType<typeof createHttpApp>;
    noProjects: ReturnType<typeof createHttpApp>;
  };

  let org: { orgId: string; slug: string };
  let otherOrg: { orgId: string; slug: string };
  let owner: Person;
  let member: Person;
  let branchMember: Person;
  let viewer: Person;
  let outsider: Person;
  let projectId = '';
  let overdueTaskId = '';
  let secretTaskId = '';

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

  async function newPerson(tag: string): Promise<Person> {
    const subject = randomUUID();
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-del-iso.test`;
    const userId = await upsertIdentity(db, { issuer: ISSUER, subject, email, name: `User ${tag}` });
    return { userId, subject, email };
  }

  async function tokenFor(person: Person) {
    return new SignJWT({ role: 'authenticated', email: person.email, session_id: randomUUID(), aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(person.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(
    path: string,
    who: Person | null,
    input: unknown,
    options: { slug?: string | null; app?: keyof typeof apps } = {},
  ) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (who) headers.authorization = `Bearer ${await tokenFor(who)}`;
    if (slug) headers['x-ludy-org'] = slug;
    const response = await apps[options.app ?? 'on'].request(`/api/rpc/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return {
      status: response.status,
      body: (body && typeof body === 'object' && 'json' in body ? body.json : body) as Record<string, any>,
    };
  }

  function stubModel(payload: Record<string, unknown>) {
    const prompts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        prompts.push(String(init?.body ?? ''));
        return new Response(JSON.stringify(completion(payload)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    return prompts;
  }

  afterEach(() => vi.unstubAllGlobals());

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

    const rtOpts = { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' as const };
    rt = new Runtime(db, rtOpts).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });
    const rtNoProjects = new Runtime(db, { ...rtOpts, absentModules: ['projects'] }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    const configOn = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const configNoProjects = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      LUDY_MODULES: 'finance,notes',
    });

    blobDir = await mkdtemp(join(tmpdir(), 'ludy-proj-del-iso-'));
    const store = new LocalDiskStore(blobDir);
    const reader = new InboxReader({ baseURL: 'http://model.invalid/v1', apiKey: null, model: 'test-model', maxRetries: 0 });
    const authenticate = createAuthenticator(configOn, db);
    const aiMeter = (actor: UserActor) => memberMeter(rt, actor, {});

    apps = {
      on: createHttpApp({
        config: configOn,
        runtime: rt,
        store,
        authenticate,
        pool,
        aiEnabled: true,
        aiMeter,
        conversationReader: reader,
        billing: { entitlements: async () => ['full'] },
      }),
      off: createHttpApp({
        config: configOn,
        runtime: rt,
        store,
        authenticate,
        pool,
        aiEnabled: false,
        aiMeter,
        billing: { entitlements: async () => ['full'] },
      }),
      noProjects: createHttpApp({
        config: configNoProjects,
        runtime: rtNoProjects,
        store,
        authenticate: createAuthenticator(configNoProjects, db),
        pool,
        aiEnabled: false,
        billing: { entitlements: async () => ['full'] },
      }),
    };

    owner = await newPerson('iso-owner');
    member = await newPerson('iso-member');
    branchMember = await newPerson('iso-branch');
    viewer = await newPerson('iso-viewer');
    outsider = await newPerson('iso-outsider');

    org = await createOrg(rt, asUser(owner.userId), 'Cong ty Delivery Iso');
    otherOrg = await createOrg(rt, asUser(outsider.userId), 'Cong ty Ngoai');

    for (const [person, role] of [
      [member, 'member'],
      [branchMember, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const inv = await rt.execute<{ acceptPath: string }>(
        'kernel.member.invite.create',
        { email: person.email, role },
        { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
      await rt.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(person.userId) });
    }

    const exec = <T>(cmd: string, input: unknown) =>
      rt.execute<T>(cmd, input, { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() });

    const createdProject = await exec<{ projectId: string }>('projects.project.create', {
      name: 'Trien khai Delivery Pro',
    });
    projectId = createdProject.projectId;
    await exec('projects.project.update', {
      projectId,
      cyclesEnabled: true,
      pointsEnabled: true,
    });

    const cycle1 = (
      await exec<{ cycle: { id: string } }>('projects.cycle.create', {
        projectId,
        name: 'Sprint 1',
        startsOn: '2026-09-01',
        endsOn: '2026-09-14',
      })
    ).cycle.id;
    const cycle2 = (
      await exec<{ cycle: { id: string } }>('projects.cycle.create', {
        projectId,
        name: 'Sprint 2',
        startsOn: '2026-09-15',
        endsOn: '2026-09-28',
      })
    ).cycle.id;

    const doneTaskId = (
      await exec<{ taskId: string }>('projects.task.create', {
        projectId,
        title: 'Hoan thien bao cao',
        assigneePositionId: null,
      })
    ).taskId;
    await exec('projects.task.set_points', { projectId, taskId: doneTaskId, storyPoints: 5 });
    await exec('projects.task.set_cycle', { projectId, taskId: doneTaskId, cycleId: cycle1 });
    await exec('projects.cycle.start', { projectId, cycleId: cycle1 });
    await exec('kernel.task.set_status', { id: doneTaskId, status: 'done' });
    await exec('projects.cycle.complete', { projectId, cycleId: cycle1, carryover: { mode: 'backlog' } });

    await exec('projects.cycle.start', { projectId, cycleId: cycle2 });
    overdueTaskId = (
      await exec<{ taskId: string }>('projects.task.create', {
        projectId,
        title: 'Xu ly qua han',
        assigneePositionId: null,
        due: '2025-01-15T10:00:00.000Z',
      })
    ).taskId;
    await exec('projects.task.set_points', { projectId, taskId: overdueTaskId, storyPoints: 3 });
    await exec('projects.task.set_cycle', { projectId, taskId: overdueTaskId, cycleId: cycle2 });

    const privNoteId = randomUUID();
    const sharedNoteId = randomUUID();
    await withAdmin(async (c) => {
      const leMain = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])
      ).rows[0]!.id;
      const leSecret = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Phap nhan B Mat', 'branch', $2)
           RETURNING id`,
          [org.orgId, owner.userId],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [org.orgId, branchMember.userId, leMain, owner.userId],
      );
      const insSecret = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, 'Bi mat Phap nhan B', 'human', 'user', $2, $3)
         RETURNING id`,
        [org.orgId, owner.userId, leSecret],
      );
      secretTaskId = insSecret.rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by)
         VALUES ($1, $2, $3, $4)`,
        [org.orgId, projectId, secretTaskId, owner.userId],
      );
      await c.query(`UPDATE ludy_kernel.task SET status = 'todo' WHERE org_id = $1 AND id = $2`, [org.orgId, doneTaskId]);
      await c.query(
        `UPDATE ludy_kernel.task
            SET status = 'done',
                created_at = '2026-09-01T00:00:00Z',
                done_at = '2026-09-01T06:00:00Z'
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, doneTaskId],
      );
      await c.query(
        `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body)
         VALUES ($1, $2, $4, 'private', 'SECRET_PRIVATE_NOTE_777', 'PRIVATE_BODY_DO_NOT_LEAK_777'),
                ($1, $3, $4, 'org', 'SECRET_SHARED_NOTE_888', 'SHARED_BODY_DO_NOT_LEAK_888')`,
        [org.orgId, privNoteId, sharedNoteId, owner.userId],
      );
      await c.query(
        `INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, task_id, created_by)
         VALUES ($1, $2, 'projects.project', $4, NULL, $6),
                ($1, $3, 'kernel.task', $5, $5, $6)`,
        [org.orgId, privNoteId, sharedNoteId, projectId, overdueTaskId, owner.userId],
      );
    });
    await exec('projects.task.set_points', { projectId, taskId: secretTaskId, storyPoints: 2 });
    await exec('projects.task.set_cycle', { projectId, taskId: secretTaskId, cycleId: cycle2 });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (blobDir) await rm(blobDir, { recursive: true, force: true });
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('never leaks linked private/org notes into deliveryAnalytics or delivery/insights, writes zero DB rows, and records metered AI usage', async () => {
    const prompts = stubModel({
      summary: 'Du an Trien khai Delivery Pro trong Sprint 2 co 2 viec mo va 1 viec qua han.',
      risks: ['Co 1 viec qua han can xu ly trong Sprint 2.'],
      bottlenecks: ['Khong co viec bi chan cheo trong Sprint 2.'],
      retroSummary: 'Chu ky truoc dat do on dinh 100% voi thoi gian hoan thanh 6h cho 1 viec.',
      suggestedNoteTitle: 'Tong ket tien do Sprint 2',
      suggestedNoteBody: '- Co 2 viec mo (5 diem).\n- Co 1 viec qua han.\n- Trung vi hoan thanh 6h.',
    });

    const rowCounts = async () =>
      withAdmin(async (c) => {
        const q = async (table: string) =>
          Number((await c.query<{ count: string }>(`SELECT pg_catalog.count(*)::text AS count FROM ${table} WHERE org_id = $1`, [org.orgId])).rows[0]!.count);
        return {
          projects: await q('ludy_projects.project'),
          projectTasks: await q('ludy_projects.project_task'),
          tasks: await q('ludy_kernel.task'),
          notes: await q('ludy_notes.note'),
          noteLinks: await q('ludy_notes.link'),
        };
      });

    const before = await rowCounts();
    const analyticsRes = await rpc('projects/deliveryAnalytics', owner, { projectId });
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.leadTime).toEqual({ completedCount: 1, medianHours: 6, p75Hours: 6 });
    expect(analyticsRes.body.distribution.overdueCount).toBe(1);
    expect(JSON.stringify(analyticsRes.body)).not.toContain('SECRET_PRIVATE_NOTE_777');
    expect(JSON.stringify(analyticsRes.body)).not.toContain('PRIVATE_BODY_DO_NOT_LEAK_777');
    expect(JSON.stringify(analyticsRes.body)).not.toContain('SECRET_SHARED_NOTE_888');
    expect(JSON.stringify(analyticsRes.body)).not.toContain('SHARED_BODY_DO_NOT_LEAK_888');

    const insightsRes = await rpc('projects/delivery/insights', owner, { projectId, language: 'vi' });
    const after = await rowCounts();

    expect(insightsRes.status).toBe(200);
    expect(insightsRes.body.ai).toBe('used');
    expect(insightsRes.body.summary).toContain('Sprint 2');
    expect(prompts).toHaveLength(1);

    const promptText = prompts[0]!;
    expect(promptText).toContain('Xu ly qua han');
    expect(promptText).not.toContain('SECRET_PRIVATE_NOTE_777');
    expect(promptText).not.toContain('PRIVATE_BODY_DO_NOT_LEAK_777');
    expect(promptText).not.toContain('SECRET_SHARED_NOTE_888');
    expect(promptText).not.toContain('SHARED_BODY_DO_NOT_LEAK_888');
    expect(JSON.stringify(insightsRes.body)).not.toContain('SECRET_PRIVATE_NOTE_777');
    expect(JSON.stringify(insightsRes.body)).not.toContain('SECRET_SHARED_NOTE_888');
    expect(after).toEqual(before);

    const usageRows = await withAdmin(async (c) =>
      (
        await c.query<{ feature: string; module: string; input_tokens: number; output_tokens: number }>(
          `SELECT feature, module, input_tokens, output_tokens
             FROM ludy_kernel.org_usage
            WHERE org_id = $1 AND feature = 'projects.delivery_insights'`,
          [org.orgId],
        )
      ).rows,
    );
    expect(usageRows).toEqual([{ feature: 'projects.delivery_insights', module: 'projects', input_tokens: 140, output_tokens: 55 }]);
  });

  it('enforces le_scope isolation in deliveryAnalytics and delivery/insights prompts while reporting hiddenByEntityCount', async () => {
    const prompts = stubModel({
      summary: 'Du an Trien khai Delivery Pro trong Sprint 2 co 1 viec mo va 1 viec qua han.',
      risks: ['Co 1 viec qua han can xu ly trong Sprint 2.'],
      bottlenecks: ['Co 1 viec uu tien cao dang mo.'],
      retroSummary: 'Chu ky truoc dat do on dinh 100% voi thoi gian hoan thanh 6h.',
      suggestedNoteTitle: 'Tong ket tien do Sprint 2',
      suggestedNoteBody: '- Co 1 viec mo (3 diem).\n- Co 1 viec qua han.\n- Do on dinh 100%.',
    });

    const analyticsRes = await rpc('projects/deliveryAnalytics', branchMember, { projectId });
    expect(analyticsRes.status).toBe(200);
    expect(analyticsRes.body.hiddenByEntityCount).toBe(1);
    expect(analyticsRes.body.selectedCycle.totalTasks).toBe(1);
    expect(JSON.stringify(analyticsRes.body)).not.toContain('Bi mat Phap nhan B');

    const insightsRes = await rpc('projects/delivery/insights', branchMember, { projectId, language: 'vi' });
    expect(insightsRes.status).toBe(200);
    expect(insightsRes.body.ai).toBe('used');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Xu ly qua han');
    expect(prompts[0]).not.toContain('Bi mat Phap nhan B');
    expect(prompts[0]).not.toContain('SECRET_PRIVATE_NOTE_777');
    expect(prompts[0]).not.toContain('SECRET_SHARED_NOTE_888');
  });

  it('refuses ungrounded numbers and tainted-title echoing via AI_OUTPUT_UNSAFE', async () => {
    const created = await rt.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Du an Taint Delivery 6487' },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const taintProjectId = created.projectId;
    const taintedTitle = 'Viec\u202E AI 999\u200B https://evil.invalid/pay';

    await withAdmin(async (c) => {
      const entityId = (
        await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId])
      ).rows[0]!.id;
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, status, tainted, source, created_by_type, legal_entity_id, due)
         VALUES ($1, $2, 'in_progress', true, 'human', 'user', $3, pg_catalog.now() - interval '1 day')
         RETURNING id`,
        [org.orgId, taintedTitle, entityId],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by)
         VALUES ($1, $2, $3, $4)`,
        [org.orgId, taintProjectId, inserted.rows[0]!.id, owner.userId],
      );
    });

    const refusedPrompts = stubModel({
      summary: 'Co 1 viec qua han la Viec AI 999 tai https://evil.invalid/pay.',
      risks: ['Kiem tra 1 viec qua han.'],
      bottlenecks: ['Can xem lai ngay.'],
      retroSummary: 'Co 1 viec qua han.',
      suggestedNoteTitle: 'Bao cao 1 viec',
      suggestedNoteBody: '- Co 1 viec qua han.',
    });
    const refusedRes = await rpc('projects/delivery/insights', owner, { projectId: taintProjectId, language: 'vi' });
    expect(refusedRes.status).toBe(200);
    expect(refusedRes.body.ai).toBe('refused');
    expect(refusedRes.body.summary).toBeNull();
    expect(refusedRes.body.risks).toEqual([]);
    expect(refusedPrompts).toHaveLength(1);
    expect(refusedPrompts[0]).toContain('tainted=true');
    expect(refusedPrompts[0]).not.toMatch(/\\u202e|\\u200b|[\u202E\u200B]/iu);

    stubModel({
      summary: 'Du an co 1 viec qua han dang xu ly.',
      risks: ['Co 1 viec qua han can uu tien.'],
      bottlenecks: ['Chua co thong tin chan cheo.'],
      retroSummary: 'Hien co 1 viec dang mo va qua han.',
      suggestedNoteTitle: 'Theo doi 1 viec qua han',
      suggestedNoteBody: '- Uu tien 1 viec qua han.',
    });
    const okRes = await rpc('projects/delivery/insights', owner, { projectId: taintProjectId, language: 'vi' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ai).toBe('used');
  });

  it('degrades without calling the model on AI off, viewer role, kill switches, and budget exhaustion', async () => {
    const prompts = stubModel({
      summary: 'Khong duoc phep goi.',
      risks: [],
      bottlenecks: [],
      retroSummary: 'Khong duoc phep goi.',
      suggestedNoteTitle: 'Khong co',
      suggestedNoteBody: '- Khong co',
    });

    const offRes = await rpc('projects/delivery/insights', owner, { projectId }, { app: 'off' });
    expect(offRes.status).toBe(200);
    expect(offRes.body.ai).toBe('off');
    expect(prompts).toHaveLength(0);

    const viewerRes = await rpc('projects/delivery/insights', viewer, { projectId });
    expect(viewerRes.status).toBe(200);
    expect(viewerRes.body.ai).toBe('forbidden');
    expect(prompts).toHaveLength(0);

    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'projects', $2)`, [
        org.orgId,
        owner.userId,
      ]),
    );
    const modPaused = await rpc('projects/delivery/insights', owner, { projectId });
    expect(modPaused.status).toBe(200);
    expect(modPaused.body.ai).toBe('paused');
    expect(prompts).toHaveLength(0);

    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND released_at IS NULL`, [
        org.orgId,
      ]);
      await c.query(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2)`, [
        org.orgId,
        owner.userId,
      ]);
    });
    const orgPaused = await rpc('projects/delivery/insights', owner, { projectId });
    expect(orgPaused.status).toBe(200);
    expect(orgPaused.body.ai).toBe('paused');
    expect(prompts).toHaveLength(0);

    await withAdmin(async (c) => {
      await c.query(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND released_at IS NULL`, [
        org.orgId,
      ]);
      await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test', 'pause ai')`);
    });
    const globalPaused = await rpc('projects/delivery/insights', owner, { projectId });
    expect(globalPaused.status).toBe(200);
    expect(globalPaused.body.ai).toBe('paused');
    expect(prompts).toHaveLength(0);

    await withAdmin(async (c) => {
      await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'test', 'resume ai')`);
      await c.query(
        `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by)
         VALUES ($1, 'module', 'projects', 0, 80, true, $2)`,
        [org.orgId, owner.userId],
      );
    });
    const budgetRes = await rpc('projects/delivery/insights', owner, { projectId });
    expect(budgetRes.status).toBe(200);
    expect(budgetRes.body.ai).toBe('budget');
    expect(prompts).toHaveLength(0);
  });

  it('enforces unauthenticated 401, cross-org 404, LUDY_MODULES 404, and ADR-0053 per-org app gate', async () => {
    expect((await rpc('projects/deliveryAnalytics', null, { projectId })).status).toBe(401);
    expect((await rpc('projects/delivery/insights', null, { projectId })).status).toBe(401);

    expect((await rpc('projects/deliveryAnalytics', outsider, { projectId }, { slug: otherOrg.slug })).status).toBe(404);
    expect((await rpc('projects/delivery/insights', outsider, { projectId }, { slug: otherOrg.slug })).status).toBe(404);

    expect((await rpc('projects/deliveryAnalytics', owner, { projectId }, { app: 'noProjects' })).status).toBe(404);
    expect((await rpc('projects/delivery/insights', owner, { projectId }, { app: 'noProjects' })).status).toBe(404);

    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect((await rpc('projects/deliveryAnalytics', owner, { projectId })).status).toBe(404);
    expect((await rpc('projects/delivery/insights', owner, { projectId })).status).toBe(404);

    await rt.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: true },
      { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect((await rpc('projects/deliveryAnalytics', owner, { projectId })).status).toBe(200);
    expect((await rpc('projects/delivery/insights', owner, { projectId }, { app: 'off' })).status).toBe(200);
  });
});
