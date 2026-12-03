// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 & HTTP edge tests for Projects Client Portals Slice 1 (Refs #5893, parent #2603, ADR-0062).
// Verifies capability token hashing/rotation/expiry/revocation, uniform 404, org_app_on + billing entitlement gating,
// strict per-task allowlist, zero internal leakage (comments/notes/rates/capacity/seats), LE isolation, PDPL, and org_purge.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PROJECT_PORTAL_PAGE_PREFIX,
  type ProjectPortalLinkCreateResult,
  type ProjectPortalLinkListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { contentGeneration, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { portalView } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

function makeMemoryBlobStore(): BlobStore {
  const map = new Map<string, Uint8Array>();
  return {
    put: async (key, bytes) => {
      map.set(key, bytes);
      return contentGeneration(sha256Hex(bytes));
    },
    get: async (key) => {
      const got = map.get(key);
      if (!got) throw new Error(`missing blob ${key}`);
      return got;
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Client Portals Slice 1 (#5893, ADR-0062)', () => {
  const dbName = `ludy_test_proj_portal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgId = '';
  let leAId = '';
  let leBId = '';
  let projectId = '';
  let taskAId = '';
  let taskBId = '';
  let hiddenTaskId = '';
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId, idempotencyKey: randomUUID() });
  const ask = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId });

  async function sqlAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  }

  const store = makeMemoryBlobStore();
  const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

  const createLink = async (
    who: string,
    input: {
      projectId: string;
      label: string;
      expiresInDays?: number;
      showDueDate?: boolean;
      allowClientFeedback?: boolean;
      allowedEmails?: string[];
    },
  ): Promise<ProjectPortalLinkCreateResult> => {
    const token = randomBytes(32).toString('base64url');
    const res = await runtime.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      { ...input, tokenHash: tokenSha256(token) },
      { actor: asUser(who), orgId },
    );
    return { link: res.link, token, portalPath: `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` };
  };

  const rotateLink = async (
    who: string,
    input: { portalLinkId: string; expiresInDays?: number },
  ): Promise<ProjectPortalLinkCreateResult> => {
    const token = randomBytes(32).toString('base64url');
    const res = await runtime.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.rotate',
      { ...input, tokenHash: tokenSha256(token) },
      { actor: asUser(who), orgId },
    );
    return { link: res.link, token, portalPath: `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` };
  };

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
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    pools.push(workerPool);

    db = createDb(appPool);
    const registry = {
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(registry)
      .register({ commands: [orgPurgeCommand({ store })] });

    for (const key of ['owner', 'admin', 'member', 'otherMember', 'viewer', 'leRestricted', 'leBOnly', 'goneMember']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'proj-portal',
        subject: key,
        email: `${key}@portal.test`,
        name: `User ${key}`,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Cổng Khách Hàng')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1, $2, 'admin'),
         ($1, $3, 'member'),
         ($1, $4, 'member'),
         ($1, $5, 'viewer'),
         ($1, $6, 'member'),
         ($1, $7, 'member'),
         ($1, $8, 'member')`,
      [
        orgId,
        users.admin,
        users.member,
        users.otherMember,
        users.viewer,
        users.leRestricted,
        users.leBOnly,
        users.goneMember,
      ],
    );

    const leRows = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`,
      [orgId],
    );
    leAId = leRows.rows[0]!.id;
    const createdLeB = await runtime.execute<{ id: string }>(
      'kernel.legal_entity.create',
      { name: 'Chi nhánh B', kind: 'company', taxCode: '0301234567', parentId: null },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    leBId = createdLeB.id;

    // Restrict `leRestricted` to leA, and `leBOnly` to leB so taskB lands cleanly in leB.
    await runtime.execute(
      'kernel.member.role.assign',
      { userId: users.leRestricted, roleKey: 'external_accountant', legalEntityId: leAId },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'kernel.member.role.assign',
      { userId: users.leBOnly, roleKey: 'external_accountant', legalEntityId: leBId },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );

    const proj = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Chiến dịch Ra mắt Q4',
      visibility: 'org',
    });
    projectId = proj.projectId;

    // Insert LE-scoped tasks directly via sqlAdmin so `legal_entity_id` is set at INSERT time
    // (`task_legal_entity_fill` is ENABLE ALWAYS and raises LEGAL_ENTITY_IMMUTABLE on UPDATE).
    const insTaskA = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.task
         (org_id, title, description, source, created_by_type, created_by_id, due, legal_entity_id)
       VALUES ($1, $2, $3, 'human', 'user', $4, $5::timestamptz, $6)
       RETURNING id`,
      [orgId, 'Thiết kế trang đích', 'Mô tả nội bộ chứa mức giá 5000000 VND', users.member, '2026-12-20T00:00:00.000Z', leAId],
    );
    taskAId = insTaskA.rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by)
       VALUES ($1, $2, $3, 101, $4)`,
      [orgId, projectId, taskAId, users.member],
    );

    const insTaskB = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.task
         (org_id, title, source, created_by_type, created_by_id, due, legal_entity_id)
       VALUES ($1, $2, 'human', 'user', $3, $4::timestamptz, $5)
       RETURNING id`,
      [orgId, 'Bàn giao pháp lý chi nhánh B', users.leBOnly, '2026-12-25T00:00:00.000Z', leBId],
    );
    taskBId = insTaskB.rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by)
       VALUES ($1, $2, $3, 102, $4)`,
      [orgId, projectId, taskBId, users.leBOnly],
    );

    const tHidden = await exec<{ taskId: string }>('member', 'projects.task.create', {
      projectId,
      title: 'VIỆC NỘI BỘ BÍ MẬT KHÔNG CHIA SẺ',
      description: 'Ghi chú nội bộ nhạy cảm',
      assigneePositionId: null,
    });
    hiddenTaskId = tHidden.taskId;

    // Seed sensitive internal data (comments, time entry rates, capacity, notes) that MUST NEVER leak.
    await exec('member', 'kernel.task.comment', {
      id: taskAId,
      body: 'BÌNH LUẬN NỘI BỘ BÍ MẬT 999',
    });
    await exec('member', 'projects.time.log', {
      projectId,
      taskId: taskAId,
      startedAt: '2026-12-01T08:00:00.000Z',
      endedAt: '2026-12-01T10:00:00.000Z',
      billable: true,
      hourlyRate: '750000',
      note: 'GIỜ CÔNG NỘI BỘ BÍ MẬT',
    });
    await exec('owner', 'projects.capacity.upsert', {
      userId: users.member,
      weeklyMinutes: 1800,
      maxActiveTasks: 4,
    });
    await exec('member', 'notes.note.create', {
      title: 'GHI CHÚ NỘI BỘ BÍ MẬT',
      body: 'Nội dung ghi chú không được lộ ra cổng khách hàng',
      visibility: 'org',
      link: { targetType: 'projects.project', targetId: projectId },
    });
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('creates hashed capability links, curates allowlisted tasks, prevents internal leaks, rotates, and revokes', async () => {
    const created = await createLink('member', {
      projectId,
      label: 'Cổng Acme Q4',
      expiresInDays: 30,
      showDueDate: true,
    });

    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.portalPath).toBe(`/-/portal/${created.token}`);
    expect(created.link.label).toBe('Cổng Acme Q4');
    expect(created.link.state).toBe('live');

    // Only SHA-256 token_hash is stored; plaintext token is absent from DB, audit_event, and idempotency_key.
    const dbLink = await sqlAdmin<{ token_hash: string }>(
      `SELECT token_hash FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2`,
      [orgId, created.link.id],
    );
    expect(dbLink.rows[0]?.token_hash).toBe(tokenSha256(created.token));
    const auditRows = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'projects.portal.link.create'`,
      [orgId],
    );
    const auditSerialized = JSON.stringify(auditRows.rows);
    expect(auditSerialized).not.toContain(created.token);
    expect(auditSerialized).not.toContain('Cổng Acme Q4');
    const idemRows = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE '%' || $2 || '%'`,
      [orgId, created.token],
    );
    expect(idemRows.rows[0]?.cnt).toBe(0);

    // Before adding any task, public view returns zero tasks.
    const emptyPublic = await portalView(runtime, { token: created.token });
    expect(emptyPublic).toMatchObject({
      requiresEmailOtp: false,
      org: 'Công ty Cổng Khách Hàng',
      portalLabel: 'Cổng Acme Q4',
      showDueDate: true,
      allowClientFeedback: false,
      tasks: [],
    });

    // Add taskA with client overrides and taskB without overrides; reorder so taskB comes first.
    const addedA = await exec<{ portalTask: { id: string } }>('member', 'projects.portal.task.add', {
      portalLinkId: created.link.id,
      taskId: taskAId,
      clientTitle: 'Thiết kế bản xem trước',
      clientSummary: 'Bàn giao file Figma bản 1',
    });
    const addedB = await exec<{ portalTask: { id: string } }>('owner', 'projects.portal.task.add', {
      portalLinkId: created.link.id,
      taskId: taskBId,
    });

    await exec('member', 'projects.portal.task.reorder', {
      portalLinkId: created.link.id,
      portalTaskIds: [addedB.portalTask.id, addedA.portalTask.id],
    });

    const populated = (await portalView(runtime, { token: created.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(populated.tasks).toEqual([
      {
        id: addedB.portalTask.id,
        title: 'Bàn giao pháp lý chi nhánh B',
        summary: null,
        status: 'todo',
        due: '2026-12-25T00:00:00.000Z',
      },
      {
        id: addedA.portalTask.id,
        title: 'Thiết kế bản xem trước',
        summary: 'Bàn giao file Figma bản 1',
        status: 'todo',
        due: '2026-12-20T00:00:00.000Z',
      },
    ]);

    // Zero internal data leakage check.
    const serializedPublic = JSON.stringify(populated);
    expect(serializedPublic).not.toContain(hiddenTaskId);
    expect(serializedPublic).not.toContain('VIỆC NỘI BỘ BÍ MẬT');
    expect(serializedPublic).not.toContain('BÌNH LUẬN NỘI BỘ BÍ MẬT');
    expect(serializedPublic).not.toContain('GIỜ CÔNG NỘI BỘ BÍ MẬT');
    expect(serializedPublic).not.toContain('750000');
    expect(serializedPublic).not.toContain('5000000');
    expect(serializedPublic).not.toContain('GHI CHÚ NỘI BỘ BÍ MẬT');
    expect(serializedPublic).not.toContain('1800');
    expect(serializedPublic).not.toContain('member@portal.test');

    // Toggle showDueDate off -> due dates become null.
    await exec('member', 'projects.portal.link.update', {
      portalLinkId: created.link.id,
      showDueDate: false,
    });
    const noDue = (await portalView(runtime, { token: created.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(noDue.showDueDate).toBe(false);
    expect(noDue.tasks.every((t) => t.due === null)).toBe(true);

    // Rotate token -> old token immediately returns null, new token preserves curated tasks.
    const rotatedFirst = await rotateLink('member', {
      portalLinkId: created.link.id,
      expiresInDays: 15,
    });
    expect(rotatedFirst.token).not.toBe(created.token);
    expect(await portalView(runtime, { token: created.token })).toBeNull();
    // Rotating without `expiresInDays` preserves the configured live expiry window.
    const rotated = await rotateLink('member', {
      portalLinkId: created.link.id,
    });
    expect(rotated.token).not.toBe(rotatedFirst.token);
    expect(rotated.link.expiresAt).toBe(rotatedFirst.link.expiresAt);
    expect(await portalView(runtime, { token: rotatedFirst.token })).toBeNull();
    const afterRotate = (await portalView(runtime, { token: rotated.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(afterRotate.tasks.length).toBe(2);

    // Update & remove task.
    await exec('member', 'projects.portal.task.update', {
      portalTaskId: addedA.portalTask.id,
      clientTitle: 'Thiết kế bản chốt',
      clientSummary: null,
    });
    await exec('member', 'projects.portal.task.remove', {
      portalTaskId: addedB.portalTask.id,
    });
    const afterRemove = (await portalView(runtime, { token: rotated.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(afterRemove.tasks).toHaveLength(1);
    expect(afterRemove.tasks[0]?.title).toBe('Thiết kế bản chốt');
    expect(afterRemove.tasks[0]?.summary).toBeNull();

    // Non-empty allowed_emails triggers OTP-required view with zero tasks/portalLabel leaked (Slice 1 fail-closed).
    await exec('member', 'projects.portal.link.update', {
      portalLinkId: created.link.id,
      allowedEmails: ['client@acme.test'],
    });
    const otpGated = await portalView(runtime, { token: rotated.token });
    expect(otpGated).toEqual({
      requiresEmailOtp: true,
      org: 'Công ty Cổng Khách Hàng',
      brand: null,
      expiresAt: otpGated?.expiresAt,
    });
    await exec('member', 'projects.portal.link.update', {
      portalLinkId: created.link.id,
      allowedEmails: null,
    });

    // Revoke -> uniform null.
    await exec('member', 'projects.portal.link.revoke', { portalLinkId: created.link.id });
    expect(await portalView(runtime, { token: rotated.token })).toBeNull();
  });

  it('never shows a meeting-derived task under its own title: a client title is required to add or keep one, and a row without it stays off the public page (#6107)', async () => {
    const MEETING_TITLE = 'TIÊU ĐỀ CUỘC HỌP BÍ MẬT KHÁCH HÀNG NỢ 77000000';
    const fromMeeting = async (type: string, number: number, extra: Record<string, string> = {}): Promise<string> => {
      const task = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id)
         VALUES ($1, $2, 'human', $3::jsonb, 'user', $4) RETURNING id`,
        [orgId, `${MEETING_TITLE} ${number}`, JSON.stringify({ type, id: randomUUID(), ...extra }), users.member],
      );
      const id = task.rows[0]!.id;
      await sqlAdmin(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by) VALUES ($1, $2, $3, $4, $5)`,
        [orgId, projectId, id, number, users.member],
      );
      return id;
    };
    const itemTask = await fromMeeting('meetings.action_item', 301);
    const sourceTask = await fromMeeting('meetings.meeting', 302);
    const legacyTask = await fromMeeting('meetings.action_item', 303);
    // An occurrence of a recurring series that copied a meeting task keeps the meeting type of its origin in `via`.
    const recurringTask = await fromMeeting('projects.recurring', 304, { via: 'meetings.action_item' });
    const link = await createLink('member', { projectId, label: 'Cổng việc từ cuộc họp', expiresInDays: 30 });
    const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

    // Adding one with no client title is refused; both meeting source types and a recurring occurrence of one count. A blank title never reaches the command: the input schema trims it and refuses it first.
    for (const [taskId, clientTitle] of [[itemTask, undefined], [sourceTask, undefined], [recurringTask, undefined]] as const) {
      expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId, ...(clientTitle === undefined ? {} : { clientTitle }) }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    }
    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: itemTask, clientTitle: '   ' }))).toBe('VALIDATION');
    // With a client title it is added, and the public page shows that title only.
    const added = await exec<{ portalTask: { id: string } }>('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: itemTask, clientTitle: 'Gửi báo giá cho khách' });
    // A task that does not come from a meeting is unchanged: it shows its own title when no client title is written.
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: taskAId });
    // A row with no client title that was added before the rule: written directly, as the table allowed it.
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by) VALUES ($1, $2, $3, $4, 9, $5)`,
      [orgId, link.link.id, projectId, legacyTask, users.member],
    );
    // The same for an occurrence of a recurring series of a meeting task (the via marker), written without a title.
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by) VALUES ($1, $2, $3, $4, 10, $5)`,
      [orgId, link.link.id, projectId, recurringTask, users.member],
    );
    const page = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(page.tasks.map((t) => t.title).sort()).toEqual(['Gửi báo giá cho khách', 'Thiết kế trang đích'].sort());
    expect(JSON.stringify(page)).not.toContain('TIÊU ĐỀ CUỘC HỌP');
    expect(JSON.stringify(page)).not.toContain('77000000');

    // The title cannot be cleared afterwards, and the legacy row gets no other change until a title is given.
    expect(await refuses(exec('member', 'projects.portal.task.update', { portalTaskId: added.portalTask.id, clientTitle: null }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    const legacy = await sqlAdmin<{ id: string }>('SELECT id FROM ludy_projects.portal_task WHERE org_id = $1 AND task_id = $2', [orgId, legacyTask]);
    expect(await refuses(exec('member', 'projects.portal.task.update', { portalTaskId: legacy.rows[0]!.id, clientSummary: 'Chỉ có tóm tắt' }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    await exec('member', 'projects.portal.task.update', { portalTaskId: legacy.rows[0]!.id, clientTitle: 'Nhắc khách xác nhận lịch' });
    const after = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(after.tasks.map((t) => t.title)).toContain('Nhắc khách xác nhận lịch');
    // The via row shows once it has a client title, under that title only.
    const viaRow = await sqlAdmin<{ id: string }>('SELECT id FROM ludy_projects.portal_task WHERE org_id = $1 AND task_id = $2', [orgId, recurringTask]);
    await exec('member', 'projects.portal.task.update', { portalTaskId: viaRow.rows[0]!.id, clientTitle: 'Lịch lặp hằng tuần cho khách' });
    const viaPage = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(viaPage.tasks.map((t) => t.title)).toContain('Lịch lặp hằng tuần cho khách');
    expect(JSON.stringify(viaPage)).not.toContain('TIÊU ĐỀ CUỘC HỌP');
    expect(JSON.stringify(after)).not.toContain('TIÊU ĐỀ CUỘC HỌP');
  });

  it('backfills the meeting origin of recurring occurrences made before #6121, and never touches a series of anything else (#6123)', async () => {
    const SECRET = 'TIÊU ĐỀ LẶP TỪ CUỘC HỌP KHÁCH NỢ 88000000';
    const make = async (title: string, ref: Record<string, string>): Promise<string> => {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type, created_by_id) VALUES ($1, $2, $3, 'human', $4::jsonb, 'user', $5)`,
        [orgId, id, title, JSON.stringify(ref), users.member],
      );
      return id;
    };
    const occurrenceOf = (id: string, extra: Record<string, string> = {}) => ({ type: 'projects.recurring', id, ...extra });
    const sourceRefOf = async (id: string) => (await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0]!.source_ref;
    // A series whose origin is a meeting task: three unmarked occurrences in a row (before #6121 none carried `via`).
    const origin = await make(`${SECRET} origin`, { type: 'meetings.action_item', id: randomUUID() });
    const o1 = await make(`${SECRET} 1`, occurrenceOf(origin));
    const o2 = await make(`${SECRET} 2`, occurrenceOf(o1));
    const o3 = await make(`${SECRET} 3`, occurrenceOf(o2));
    // An unmarked occurrence of a marked one takes the same via.
    const marked = await make(`${SECRET} marked`, occurrenceOf(origin, { via: 'meetings.meeting' }));
    const afterMarked = await make(`${SECRET} after marked`, occurrenceOf(marked));
    // A series of anything else, an occurrence whose predecessor is gone, and a loop: none of them gets a via.
    const plainOrigin = await make('Việc thường lặp lại', { type: 'notes.note', id: randomUUID() });
    const p1 = await make('Việc thường 1', occurrenceOf(plainOrigin));
    const p2 = await make('Việc thường 2', occurrenceOf(p1));
    const orphan = await make('Lần lặp mất bản gốc', occurrenceOf(randomUUID()));
    const loopA = randomUUID();
    const loopB = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type, created_by_id)
       VALUES ($1, $2, 'Vòng A', 'human', $3::jsonb, 'user', $5), ($1, $4, 'Vòng B', 'human', $6::jsonb, 'user', $5)`,
      [orgId, loopA, JSON.stringify(occurrenceOf(loopB)), loopB, users.member, JSON.stringify(occurrenceOf(loopA))],
    );

    // Another organization's occurrence that names this organization's meeting task as its predecessor is never stamped, and a source_ref that is not an object is never read.
    const otherOrg = (await createOrg(runtime, asUser('owner'), 'Công ty khác')).orgId;
    const crossOrgId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type) VALUES ($1, $2, 'Lần lặp ở tổ chức khác', 'human', $3::jsonb, 'system')`,
      [otherOrg, crossOrgId, JSON.stringify(occurrenceOf(origin))],
    );
    const scalarId = randomUUID();
    const arrayId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type, created_by_id)
       VALUES ($1, $2, 'Nguồn là chuỗi', 'human', $4::jsonb, 'user', $6), ($1, $3, 'Nguồn là mảng', 'human', $5::jsonb, 'user', $6)`,
      [orgId, scalarId, arrayId, JSON.stringify('projects.recurring'), JSON.stringify([occurrenceOf(origin)]), users.member],
    );

    // The backfill is the first statement of the migration (before the function it restates); running it is what the deployment does once.
    const migration = readFileSync(`${MIGRATIONS}/20270412180000_ludy_projects_portal_meeting_titles_gaps.sql`, 'utf8');
    const backfill = migration.slice(0, migration.indexOf('CREATE OR REPLACE FUNCTION'));
    await sqlAdmin(backfill);
    expect(await sourceRefOf(o1)).toEqual({ type: 'projects.recurring', id: origin, via: 'meetings.action_item' });
    expect(await sourceRefOf(o2)).toEqual({ type: 'projects.recurring', id: o1, via: 'meetings.action_item' });
    expect(await sourceRefOf(o3)).toEqual({ type: 'projects.recurring', id: o2, via: 'meetings.action_item' });
    expect(await sourceRefOf(afterMarked)).toEqual({ type: 'projects.recurring', id: marked, via: 'meetings.meeting' });
    expect(await sourceRefOf(marked)).toEqual({ type: 'projects.recurring', id: origin, via: 'meetings.meeting' });
    for (const id of [plainOrigin, p1, p2, orphan, loopA, loopB]) expect(await sourceRefOf(id)).not.toHaveProperty('via');
    const otherOrgRef = await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [otherOrg, crossOrgId]);
    expect(otherOrgRef.rows[0]?.source_ref).toEqual({ type: 'projects.recurring', id: origin });
    const odd = await sqlAdmin<{ id: string; source_ref: unknown }>('SELECT id, source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = ANY ($2::uuid[])', [orgId, [scalarId, arrayId]]);
    expect(Object.fromEntries(odd.rows.map((r) => [r.id, r.source_ref]))).toEqual({ [scalarId]: 'projects.recurring', [arrayId]: [occurrenceOf(origin)] });
    expect(await sourceRefOf(origin)).not.toHaveProperty('via');
    // Run again: nothing changes (no row is written, so no updated_at moves).
    const stamp = async () => (await sqlAdmin<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, o3])).rows[0]!.updated_at.toISOString();
    const before = await stamp();
    await sqlAdmin(backfill);
    expect(await stamp()).toBe(before);

    // The portal now treats the backfilled occurrence as a meeting task: refused without a client title, and a row without one stays off the page.
    // An ordinary task has no source_ref at all (human-made): it must still show under its own title.
    const plain = await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, created_by_id) VALUES ($1, 'Việc không có nguồn', 'human', 'user', $2) RETURNING id`, [orgId, users.member]);
    const plainId = plain.rows[0]!.id;
    for (const [number, id] of [[401, o3], [402, p2], [403, plainId]] as const) {
      await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by) VALUES ($1, $2, $3, $4, $5)`, [orgId, projectId, id, number, users.member]);
    }
    const link = await createLink('member', { projectId, label: 'Cổng lặp từ cuộc họp', expiresInDays: 30 });
    const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: o3 }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: p2 });
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: plainId });
    await sqlAdmin(`INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by) VALUES ($1, $2, $3, $4, 9, $5)`, [orgId, link.link.id, projectId, o3, users.member]);
    const page = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(page.tasks.map((x) => x.title).sort()).toEqual(['Việc không có nguồn', 'Việc thường 2']);
    expect(JSON.stringify(page)).not.toContain('88000000');
  });

  it('treats a task made from a roadmap item that a meeting signal supports like a meeting task, and leaves any other roadmap task alone (#6123)', async () => {
    const SECRET = 'TIÊU ĐỀ MỤC LỘ TRÌNH TỪ HỌP 66000000';
    const board = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_projects.roadmap_board (org_id, slug, title, enabled, project_id, created_by) VALUES ($1, $2, 'Lộ trình thử', false, $3, $4) RETURNING id`,
      [orgId, `portal-gap-${randomUUID().slice(0, 8)}`, projectId, users.member],
    );
    const item = async (title: string, signalType: 'meetings.meeting' | 'crm.deal' | null): Promise<string> => {
      const row = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', $3) RETURNING id`,
        [orgId, board.rows[0]!.id, title],
      );
      if (signalType !== null) {
        await sqlAdmin(
          `INSERT INTO ludy_projects.roadmap_signal (org_id, board_id, roadmap_item_id, source_type, source_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
          [orgId, board.rows[0]!.id, row.rows[0]!.id, signalType, randomUUID(), users.member],
        );
      }
      return row.rows[0]!.id;
    };
    const taskOf = async (itemId: string, title: string, number: number): Promise<string> => {
      const task = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id) VALUES ($1, $2, 'human', $3::jsonb, 'user', $4) RETURNING id`,
        [orgId, title, JSON.stringify({ type: 'projects.roadmap_item', id: itemId }), users.member],
      );
      await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by) VALUES ($1, $2, $3, $4, $5)`, [orgId, projectId, task.rows[0]!.id, number, users.member]);
      return task.rows[0]!.id;
    };
    const fromMeetingSignal = await taskOf(await item(SECRET, 'meetings.meeting'), SECRET, 411);
    const fromDealSignal = await taskOf(await item('Mục có tín hiệu từ giao dịch', 'crm.deal'), 'Mục có tín hiệu từ giao dịch', 412);
    const noSignal = await taskOf(await item('Mục không có tín hiệu', null), 'Mục không có tín hiệu', 413);
    const link = await createLink('member', { projectId, label: 'Cổng từ lộ trình', expiresInDays: 30 });
    const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: fromMeetingSignal }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    // Any other roadmap task is added under its own title as before.
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: fromDealSignal });
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: noSignal });
    // A row with no client title for the meeting-supported one (written directly, as the table allows) stays off the page.
    await sqlAdmin(`INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by) VALUES ($1, $2, $3, $4, 9, $5)`, [orgId, link.link.id, projectId, fromMeetingSignal, users.member]);
    const page = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(page.tasks.map((x) => x.title).sort()).toEqual(['Mục có tín hiệu từ giao dịch', 'Mục không có tín hiệu']);
    expect(JSON.stringify(page)).not.toContain('66000000');
    // An occurrence of that task made before the rule carries no `via`: the backfill stamps it (a roadmap origin with a meeting signal), and the stamp stays when the signal is deleted later.
    const occurrence = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id) VALUES ($1, $2, 'schedule', $3::jsonb, 'system', NULL) RETURNING id`,
      [orgId, SECRET, JSON.stringify({ type: 'projects.recurring', id: fromMeetingSignal })],
    );
    const migration = readFileSync(`${MIGRATIONS}/20270412180000_ludy_projects_portal_meeting_titles_gaps.sql`, 'utf8');
    await sqlAdmin(migration.slice(0, migration.indexOf('CREATE OR REPLACE FUNCTION')));
    const stamped = await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, occurrence.rows[0]!.id]);
    expect(stamped.rows[0]?.source_ref).toEqual({ type: 'projects.recurring', id: fromMeetingSignal, via: 'meetings.meeting' });

    // With a client title it shows, under that title only; clearing it is refused.
    const row = await sqlAdmin<{ id: string }>('SELECT id FROM ludy_projects.portal_task WHERE org_id = $1 AND task_id = $2', [orgId, fromMeetingSignal]);
    await exec('member', 'projects.portal.task.update', { portalTaskId: row.rows[0]!.id, clientTitle: 'Tính năng khách đề xuất' });
    const shown = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(shown.tasks.map((x) => x.title)).toContain('Tính năng khách đề xuất');
    expect(JSON.stringify(shown)).not.toContain('66000000');
    expect(await refuses(exec('member', 'projects.portal.task.update', { portalTaskId: row.rows[0]!.id, clientTitle: null }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    // The stamp on the occurrence stays when the supporting signal is deleted later, so the occurrence is still held back.
    await sqlAdmin(`DELETE FROM ludy_projects.roadmap_signal WHERE org_id = $1 AND source_type = 'meetings.meeting'`, [orgId]);
    const stillStamped = await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, occurrence.rows[0]!.id]);
    expect(stillStamped.rows[0]?.source_ref.via).toBe('meetings.meeting');
  });

  it('stamps the meeting origin on a task converted from a roadmap item that a meeting supports, so deleting the signal or the item afterwards keeps it hidden; the backfill stamps older ones and no other (#6173)', async () => {
    const SECRET = 'TIÊU ĐỀ Ý TƯỞNG TỪ CUỘC HỌP KÍN 55000000';
    const board = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_projects.roadmap_board (org_id, slug, title, enabled, project_id, created_by) VALUES ($1, $2, 'Lộ trình chuyển đổi', false, $3, $4) RETURNING id`,
      [orgId, `portal-via-${randomUUID().slice(0, 8)}`, projectId, users.member],
    );
    const item = async (title: string, signalType: 'meetings.meeting' | 'crm.deal'): Promise<string> => {
      const row = await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', $3) RETURNING id`, [orgId, board.rows[0]!.id, title]);
      await sqlAdmin(
        `INSERT INTO ludy_projects.roadmap_signal (org_id, board_id, roadmap_item_id, source_type, source_id, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [orgId, board.rows[0]!.id, row.rows[0]!.id, signalType, randomUUID(), users.member],
      );
      return row.rows[0]!.id;
    };
    const sourceRefOf = async (id: string) => (await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0]!.source_ref;
    const meetingItem = await item(SECRET, 'meetings.meeting');
    const dealItem = await item('Ý tưởng từ giao dịch', 'crm.deal');
    const converted = (itemId: string) => exec<{ taskId: string }>('member', 'projects.roadmap.item.convert_to_task', { itemId, projectId });
    const fromMeeting = (await converted(meetingItem)).taskId;
    const fromDeal = (await converted(dealItem)).taskId;
    expect(await sourceRefOf(fromMeeting)).toEqual({ type: 'projects.roadmap_item', id: meetingItem, via: 'meetings.meeting' });
    expect(await sourceRefOf(fromDeal)).toEqual({ type: 'projects.roadmap_item', id: dealItem });

    // A merge after the conversion changes nothing about the stamp: the item merged into another one still has its task marked as meeting-derived.
    const mergeTarget = await item('Mục nhận gộp', 'crm.deal');
    const mergeSource = await item('Mục bị gộp từ cuộc họp', 'meetings.meeting');
    const mergedTask = (await converted(mergeSource)).taskId;
    await exec('member', 'projects.roadmap.item.merge', { sourceItemId: mergeSource, targetItemId: mergeTarget });
    expect(await sourceRefOf(mergedTask)).toEqual({ type: 'projects.roadmap_item', id: mergeSource, via: 'meetings.meeting' });

    // The portal holds the converted task back: refused without a client title, and a row without one (written directly) stays off the page.
    const link = await createLink('member', { projectId, label: 'Cổng ý tưởng từ cuộc họp', expiresInDays: 30 });
    const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: fromMeeting }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');
    await sqlAdmin(`INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by) VALUES ($1, $2, $3, $4, 9, $5)`, [orgId, link.link.id, projectId, fromMeeting, users.member]);
    // The signal is deleted, then the item itself (its signals go with it): the stamp keeps the task hidden and the title required.
    await sqlAdmin(`DELETE FROM ludy_projects.roadmap_signal WHERE org_id = $1 AND roadmap_item_id = $2`, [orgId, meetingItem]);
    await sqlAdmin(`DELETE FROM ludy_projects.roadmap_item WHERE org_id = $1 AND id = $2`, [orgId, meetingItem]);
    const page = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(JSON.stringify(page)).not.toContain('55000000');
    expect(page.tasks).toEqual([]);
    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: fromMeeting }))).toBe('PORTAL_CLIENT_TITLE_REQUIRED');

    // The backfill stamps the older tasks: one made before the stamp existed (no `via`) whose item has a meeting signal today, and not one whose item has a deal signal, none, or another organization's.
    const olderItem = await item('Ý tưởng cũ từ cuộc họp', 'meetings.meeting');
    const plainItem = await item('Ý tưởng cũ không tín hiệu cuộc họp', 'crm.deal');
    const older = async (itemId: string, title: string, number: number): Promise<string> => {
      const task = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id) VALUES ($1, $2, 'human', $3::jsonb, 'user', $4) RETURNING id`,
        [orgId, title, JSON.stringify({ type: 'projects.roadmap_item', id: itemId }), users.member],
      );
      await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by) VALUES ($1, $2, $3, $4, $5)`, [orgId, projectId, task.rows[0]!.id, number, users.member]);
      return task.rows[0]!.id;
    };
    const olderTask = await older(olderItem, 'Việc cũ từ ý tưởng cuộc họp', 421);
    const plainTask = await older(plainItem, 'Việc cũ từ ý tưởng giao dịch', 422);
    // An item with no signal at all, an item merged into one that a meeting supports (its signals moved there), an item in a merge cycle, and tasks whose source_ref is not an object.
    const bareItem = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', 'Ý tưởng không tín hiệu') RETURNING id`, [orgId, board.rows[0]!.id])).rows[0]!.id;
    const bareTask = await older(bareItem, 'Việc cũ không tín hiệu', 423);
    const mergedSourceItem = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', 'Ý tưởng đã gộp') RETURNING id`, [orgId, board.rows[0]!.id])).rows[0]!.id;
    await sqlAdmin(`UPDATE ludy_projects.roadmap_item SET moderation_status = 'merged', merged_into_item_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, mergedSourceItem, olderItem]);
    const mergedOlderTask = await older(mergedSourceItem, 'Việc cũ từ ý tưởng đã gộp', 424);
    const cycleA = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', 'Vòng gộp A') RETURNING id`, [orgId, board.rows[0]!.id])).rows[0]!.id;
    const cycleB = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title) VALUES ($1, $2, 'internal', 'Vòng gộp B') RETURNING id`, [orgId, board.rows[0]!.id])).rows[0]!.id;
    await sqlAdmin(`UPDATE ludy_projects.roadmap_item SET merged_into_item_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, cycleA, cycleB]);
    await sqlAdmin(`UPDATE ludy_projects.roadmap_item SET merged_into_item_id = $3 WHERE org_id = $1 AND id = $2`, [orgId, cycleB, cycleA]);
    const cycleTask = await older(cycleA, 'Việc cũ trong vòng gộp', 425);
    const nonObjectIds: string[] = [];
    for (const raw of ['"roadmap"', '[1, 2]', '7']) {
      const row = await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id) VALUES ($1, 'Việc có source_ref không phải đối tượng', 'human', $2::jsonb, 'user', $3) RETURNING id`, [orgId, raw, users.member]);
      nonObjectIds.push(row.rows[0]!.id);
    }
    const otherOrg = (await createOrg(runtime, asUser('owner'), 'Công ty ý tưởng khác')).orgId;
    const foreignId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type) VALUES ($1, $2, 'Việc ở tổ chức khác', 'human', $3::jsonb, 'system')`,
      [otherOrg, foreignId, JSON.stringify({ type: 'projects.roadmap_item', id: olderItem })],
    );
    const migration = readFileSync(`${MIGRATIONS}/20270412200000_ludy_projects_roadmap_task_meeting_via.sql`, 'utf8');
    await sqlAdmin(migration);
    expect(await sourceRefOf(olderTask)).toEqual({ type: 'projects.roadmap_item', id: olderItem, via: 'meetings.meeting' });
    expect(await sourceRefOf(plainTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(bareTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(cycleTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(mergedOlderTask)).toEqual({ type: 'projects.roadmap_item', id: mergedSourceItem, via: 'meetings.meeting' });
    const rawRefs = await sqlAdmin<{ source_ref: unknown }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY title, id', [orgId, nonObjectIds]);
    expect(rawRefs.rows.map((r) => JSON.stringify(r.source_ref)).sort()).toEqual(['"roadmap"', '7', '[1,2]']);
    const foreign = await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [otherOrg, foreignId]);
    expect(foreign.rows[0]?.source_ref).not.toHaveProperty('via');
    // Run again: nothing changes.
    const stamp = async () => (await sqlAdmin<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, olderTask])).rows[0]!.updated_at.toISOString();
    const before = await stamp();
    await sqlAdmin(migration);
    expect(await stamp()).toBe(before);
  });

  it('enforces RBAC, LE scope, creator removal fail-closed, and app/entitlement gates over HTTP', async () => {
    const linkByGone = await createLink('goneMember', {
      projectId,
      label: 'Link của nhân viên sắp nghỉ',
    });
    const addedByGone = await exec<{ portalTask: { id: string } }>('goneMember', 'projects.portal.task.add', {
      portalLinkId: linkByGone.link.id,
      taskId: taskAId,
    });

    // Viewer is read-only (403 on mutations), can read list.
    const viewerList = await ask<ProjectPortalLinkListResult>('viewer', 'projects.portal.link.list', { projectId });
    expect(viewerList.canWrite).toBe(false);
    await expect(
      createLink('viewer', { projectId, label: 'Viewer forbidden' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Other member cannot update/rotate/revoke OR mutate tasks on a link created by goneMember, while admin/owner/project owner can.
    await expect(
      exec('otherMember', 'projects.portal.link.revoke', { portalLinkId: linkByGone.link.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec('otherMember', 'projects.portal.task.add', { portalLinkId: linkByGone.link.id, taskId: hiddenTaskId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec('otherMember', 'projects.portal.task.update', {
        portalTaskId: addedByGone.portalTask.id,
        clientTitle: 'Hijacked title',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec('otherMember', 'projects.portal.task.remove', { portalTaskId: addedByGone.portalTask.id }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      exec('otherMember', 'projects.portal.task.reorder', {
        portalLinkId: linkByGone.link.id,
        portalTaskIds: [addedByGone.portalTask.id],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // LE-restricted member cannot add taskB (belongs to leB) even to their own link, and sees hiddenByLegalEntity in list.
    const linkByLeRestricted = await createLink('leRestricted', {
      projectId,
      label: 'Link của thành viên giới hạn pháp nhân',
    });
    await exec('owner', 'projects.portal.task.add', {
      portalLinkId: linkByGone.link.id,
      taskId: taskBId,
    });
    await expect(
      exec('leRestricted', 'projects.portal.task.add', {
        portalLinkId: linkByLeRestricted.link.id,
        taskId: taskBId,
      }),
    ).rejects.toMatchObject({ code: 'TASK_NOT_FOUND', status: 404 });
    const leList = await ask<ProjectPortalLinkListResult>('leRestricted', 'projects.portal.link.list', { projectId });
    const linkEntry = leList.links.find((l) => l.id === linkByGone.link.id)!;
    const hiddenRow = linkEntry.tasks.find((pt) => pt.taskId === taskBId);
    expect(hiddenRow?.hiddenByLegalEntity).toBe(true);
    expect(hiddenRow?.taskTitle).toBeNull();

    // HTTP edge test with app entitlement & org_app_on gates + security headers.
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'test-portal-jwt-secret-01234567890123456789',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
    });
    const registry = {
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    };
    const appFor = (entitled: readonly string[]) =>
      createHttpApp({
        config,
        runtime: new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => entitled }).register(registry),
        store,
        authenticate: createAuthenticator(config, db),
        pool: appPool,
        aiEnabled: false,
      });
    const post = async (app: ReturnType<typeof createHttpApp>, body: unknown) => {
      const res = await app.request('/api/projects/portal/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        body: await res.json(),
        cacheControl: res.headers.get('cache-control'),
        referrerPolicy: res.headers.get('referrer-policy'),
        nosniff: res.headers.get('x-content-type-options'),
        robots: res.headers.get('x-robots-tag'),
      };
    };

    const unentitledApp = appFor(['finance']);
    const entitledApp = appFor(['projects']);
    const expectedInvalid = await post(entitledApp, { token: 'x'.repeat(43) });
    expect(expectedInvalid.status).toBe(404);
    expect(expectedInvalid.body).toEqual({
      code: 'PORTAL_LINK_INVALID',
      message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
    });
    expect(expectedInvalid.cacheControl).toBe('no-store');
    expect(expectedInvalid.referrerPolicy).toBe('no-referrer');
    expect(expectedInvalid.nosniff).toBe('nosniff');
    expect(expectedInvalid.robots).toBe('noindex, nofollow');

    // Unentitled org -> identical opaque 404.
    expect((await post(unentitledApp, { token: linkByGone.token })).status).toBe(404);
    expect((await post(unentitledApp, { token: linkByGone.token })).body).toEqual(expectedInvalid.body);

    // Org app switch off -> identical opaque 404.
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['projects']::text[] WHERE org_id = $1`, [orgId]);
    try {
      expect((await post(entitledApp, { token: linkByGone.token })).body).toEqual(expectedInvalid.body);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]);
    }

    // Live, entitled, app on -> 200 with security headers.
    const okRes = await post(entitledApp, { token: linkByGone.token });
    expect(okRes.status).toBe(200);
    expect(okRes.cacheControl).toBe('no-store');
    expect(okRes.referrerPolicy).toBe('no-referrer');
    expect(okRes.body).toMatchObject({ requiresEmailOtp: false, portalLabel: 'Link của nhân viên sắp nghỉ' });

    // Expired link -> identical opaque 404.
    await sqlAdmin(
      `UPDATE ludy_projects.portal_link SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
      [orgId, linkByGone.link.id],
    );
    expect((await post(entitledApp, { token: linkByGone.token })).body).toEqual(expectedInvalid.body);
    await sqlAdmin(
      `UPDATE ludy_projects.portal_link SET expires_at = now() + interval '10 days' WHERE org_id = $1 AND id = $2`,
      [orgId, linkByGone.link.id],
    );

    // Creator LE restriction immediately excludes out-of-scope tasks from portal_link_view (#5893).
    await runtime.execute(
      'kernel.member.role.assign',
      { userId: users.goneMember, roleKey: 'external_accountant', legalEntityId: leBId },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );
    const restrictedPublic = await post(entitledApp, { token: linkByGone.token });
    expect(restrictedPublic.status).toBe(200);
    expect(restrictedPublic.body).toMatchObject({
      requiresEmailOtp: false,
      tasks: [expect.objectContaining({ title: 'Bàn giao pháp lý chi nhánh B' })],
    });
    expect(JSON.stringify(restrictedPublic.body)).not.toContain('Thiết kế trang đích');

    // Creator removed from tenant_member -> fails closed (404).
    await sqlAdmin(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [
      orgId,
      users.goneMember,
    ]);
    expect((await post(entitledApp, { token: linkByGone.token })).body).toEqual(expectedInvalid.body);
  });

  it('pins public definer grants to ludy_app, omits token_hash in offboarding export, erases PDPL PII, and runs org_purge cleanly', async () => {
    for (const fn of [
      'ludy_projects.public_page_org(text,text)',
      'ludy_projects.portal_link_view(text)',
    ]) {
      for (const role of ['public', 'ludy_tenant', 'ludy_worker', 'ludy_definer_tenant']) {
        const res = await sqlAdmin<{ ok: boolean }>(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
          [role, fn],
        );
        expect(res.rows[0]?.ok, `${role} must not execute ${fn}`).toBe(false);
      }
      const appPriv = await sqlAdmin<{ ok: boolean }>(
        `SELECT has_function_privilege('ludy_app', $1, 'EXECUTE') AS ok`,
        [fn],
      );
      expect(appPriv.rows[0]?.ok, `ludy_app executes ${fn}`).toBe(true);
    }

    const linkForPdpl = await createLink('owner', {
      projectId,
      label: 'Cổng cho alice@client.test',
      allowedEmails: ['alice@client.test'],
    });
    await exec('owner', 'projects.portal.task.add', {
      portalLinkId: linkForPdpl.link.id,
      taskId: taskAId,
      clientTitle: 'Hồ sơ của alice@client.test',
      clientSummary: 'Liên hệ alice@client.test để duyệt',
    });

    // Offboarding export omits token_hash while keeping allowed_emails.
    const exportedLines: string[] = [];
    await workerRuntime.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.portal_link' },
      { actor: { type: 'system', component: 'test.export' }, orgId },
      async (batch) => {
        exportedLines.push(...(batch as ExportBatch).lines);
      },
    );
    const exportedJson = exportedLines.join('\n');
    expect(exportedJson).not.toContain(tokenSha256(linkForPdpl.token));
    expect(exportedJson).toContain('alice@client.test');

    // PDPL erasure redacts label/clientTitle/clientSummary and revokes link when erasing sole allowed email.
    await runtime.execute(
      'kernel.personal_data.erase',
      { value: 'alice@client.test' },
      { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = await sqlAdmin<{ label: string; allowed_emails: string[] | null; revoked_at: Date | null }>(
      `SELECT label, allowed_emails, revoked_at FROM ludy_projects.portal_link WHERE org_id = $1 AND id = $2`,
      [orgId, linkForPdpl.link.id],
    );
    expect(afterErase.rows[0]?.label).not.toContain('alice@client.test');
    expect(afterErase.rows[0]?.allowed_emails).toBeNull();
    expect(afterErase.rows[0]?.revoked_at).not.toBeNull();

    const afterEraseTask = await sqlAdmin<{ client_title: string | null; client_summary: string | null }>(
      `SELECT client_title, client_summary FROM ludy_projects.portal_task WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, linkForPdpl.link.id],
    );
    expect(afterEraseTask.rows[0]?.client_title).not.toContain('alice@client.test');
    expect(afterEraseTask.rows[0]?.client_summary).not.toContain('alice@client.test');

    // Archived project rejects link creation/update/rotation/task edits (PROJECT_ARCHIVED) while keeping revoke as an emergency kill-switch.
    const liveBeforeArchive = await createLink('owner', {
      projectId,
      label: 'Cổng trước khi lưu trữ',
    });
    await exec('owner', 'projects.project.archive', { projectId });
    await expect(
      createLink('owner', { projectId, label: 'Tạo sau lưu trữ' }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
    await expect(
      exec('owner', 'projects.portal.link.update', { portalLinkId: liveBeforeArchive.link.id, label: 'Đổi tên sau lưu trữ' }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
    await expect(
      rotateLink('owner', { portalLinkId: liveBeforeArchive.link.id }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
    await expect(
      exec('owner', 'projects.portal.task.add', { portalLinkId: liveBeforeArchive.link.id, taskId: taskAId }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });
    const archivedList = await ask<ProjectPortalLinkListResult>('owner', 'projects.portal.link.list', { projectId });
    expect(archivedList.canWrite).toBe(false);
    expect(archivedList.links.find((l) => l.id === liveBeforeArchive.link.id)?.canManage).toBe(true);
    const revokedOnArchived = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.revoke', {
      portalLinkId: liveBeforeArchive.link.id,
    });
    expect(revokedOnArchived.link.state).toBe('revoked');

    // Offboarding + org_purge cleans up portal_task and portal_link cleanly.
    const dayMs = 24 * 60 * 60 * 1000;
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}')`,
        [
          orgId,
          new Date(Date.now() - 40 * dayMs),
          users.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
    } finally {
      await c.end();
    }

    const purged = await purgeOrg(workerRuntime, 30, { ref: orgId, reason: 'Client portal purge check' });
    expect(purged.kind).toBe('purged');
    for (const tbl of ['ludy_projects.portal_task', 'ludy_projects.portal_link']) {
      const cnt = await sqlAdmin<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ${tbl} WHERE org_id = $1`, [orgId]);
      expect(cnt.rows[0]?.cnt).toBe(0);
    }
  });
});
