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
import { createOrg, DEFAULT_MESSAGE_ID_DOMAIN, kernelCommands, kernelQueries, upsertIdentity, type ExportBatch } from '@ludy/kernel';
import {
  PORTAL_SESSION_HEADER,
  PROJECT_PORTAL_PAGE_PREFIX,
  type ProjectCreateFromTemplateResult,
  type ProjectPortalFeedbackListResult,
  type ProjectPortalFeedbackReplyResult,
  type ProjectPortalLinkCreateResult,
  type ProjectPortalLinkListResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalPublicView,
  type ProjectPortalUpdateDeleteResult,
  type ProjectPortalUpdateMutateResult,
} from '@ludy/kernel-contract';
import { contentGeneration, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { InboxReader, type AiUsage } from '@ludy/agent';
import type { MailProvider, OutboundMail } from '@ludy/mail';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries, type ProjectPortalStatusDraftSource } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { runMailJob } from '../src/mail-queue.ts';
import { MAIL_TEMPLATES } from '../src/mail-templates.ts';
import { orgPurgeCommand, purgeOrg } from '../src/org-purge.ts';
import { preparePortalStatusDraft, projectPortalAi } from '../src/project-portal-ai.ts';
import { portalView } from '../src/projects-portal.ts';
import { sweepPortalOtpCleanup } from '../src/projects-portal-worker.ts';
import { RateLimiter } from '../src/rate-limit.ts';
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
  let workerDb: ReturnType<typeof createDb>;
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
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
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
        milestoneId: null,
        latestVerdict: null,
      },
      {
        id: addedA.portalTask.id,
        title: 'Thiết kế bản xem trước',
        summary: 'Bàn giao file Figma bản 1',
        status: 'todo',
        due: '2026-12-20T00:00:00.000Z',
        milestoneId: null,
        latestVerdict: null,
      },
    ]);

    // Zero internal data leakage check.
    const serializedPublic = JSON.stringify(populated);
    expect(serializedPublic).not.toContain(hiddenTaskId);
    // Strip RFC-4122 UUIDs before substring assertions so random hex characters (e.g. "1800") never trigger false positives (#7651).
    const serializedWithoutUuids = serializedPublic.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<uuid>',
    );
    expect(serializedWithoutUuids).not.toContain('VIỆC NỘI BỘ BÍ MẬT');
    expect(serializedWithoutUuids).not.toContain('BÌNH LUẬN NỘI BỘ BÍ MẬT');
    expect(serializedWithoutUuids).not.toContain('GIỜ CÔNG NỘI BỘ BÍ MẬT');
    expect(serializedWithoutUuids).not.toContain('750000');
    expect(serializedWithoutUuids).not.toContain('5000000');
    expect(serializedWithoutUuids).not.toContain('GHI CHÚ NỘI BỘ BÍ MẬT');
    expect(serializedWithoutUuids).not.toContain('1800');
    expect(serializedWithoutUuids).not.toContain('member@portal.test');
    const forbiddenInternalKeys = [
      'minutes',
      'weeklyMinutes',
      'timeSpent',
      'hourlyRate',
      'rate',
      'budget',
      'capacity',
      'comments',
      'notes',
      'description',
    ];
    for (const key of forbiddenInternalKeys) {
      expect(populated).not.toHaveProperty(key);
      for (const task of populated.tasks) {
        expect(task).not.toHaveProperty(key);
      }
    }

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
    // The note of a deal update after a meeting is the description of its task (#6037): it is not the client's to read either.
    const NOTE_CANARY = 'GHI CHÚ SAU CUỘC HỌP BÍ MẬT GÓI THỬ 12000000';
    const fromMeeting = async (type: string, number: number, extra: Record<string, string> = {}, description: string | null = null): Promise<string> => {
      const task = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, description, source, source_ref, created_by_type, created_by_id)
         VALUES ($1, $2, $5, 'human', $3::jsonb, 'user', $4) RETURNING id`,
        [orgId, `${MEETING_TITLE} ${number}`, JSON.stringify({ type, id: randomUUID(), ...extra }), users.member, description],
      );
      const id = task.rows[0]!.id;
      await sqlAdmin(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by) VALUES ($1, $2, $3, $4, $5)`,
        [orgId, projectId, id, number, users.member],
      );
      return id;
    };
    const itemTask = await fromMeeting('meetings.action_item', 301);
    const sourceTask = await fromMeeting('meetings.meeting', 302, {}, NOTE_CANARY);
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

    // A task made from a meeting that holds a deal-update note as its description, shown with a client title and a client summary: the page has those two and never the note.
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: sourceTask, clientTitle: 'Cập nhật bước tiếp theo cho khách', clientSummary: 'Hai bên đã thống nhất bước tiếp theo' });
    const notePage = (await portalView(runtime, { token: link.token })) as { tasks: Array<{ title: string }> };
    expect(notePage.tasks.map((t) => t.title)).toContain('Cập nhật bước tiếp theo cho khách');
    expect(JSON.stringify(notePage)).not.toContain('GHI CHÚ SAU CUỘC HỌP');
    expect(JSON.stringify(notePage)).not.toContain('12000000');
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

    // Another organization's occurrence that names this organization's meeting task as its predecessor is never stamped. (A source_ref that is not an object cannot be stored: the column's CHECK refuses it, so the jsonb_typeof guards in the SQL are defensive and have no case to test.)
    const otherOrg = (await createOrg(runtime, asUser('owner'), 'Công ty khác')).orgId;
    const crossOrgId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type) VALUES ($1, $2, 'Lần lặp ở tổ chức khác', 'human', $3::jsonb, 'system')`,
      [otherOrg, crossOrgId, JSON.stringify(occurrenceOf(origin))],
    );

    // The backfill is the first statement of the migration (before the function it restates); running it is what the deployment does once.
    const migration = readFileSync(`${MIGRATIONS}/20270414030000_ludy_projects_portal_meeting_titles_gaps.sql`, 'utf8');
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
    const migration = readFileSync(`${MIGRATIONS}/20270414030000_ludy_projects_portal_meeting_titles_gaps.sql`, 'utf8');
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
    // An item with no signal at all, an item merged into one that a meeting supports (its signals moved there), and an item in a merge cycle. (A source_ref that is not an object cannot be stored: the column's CHECK refuses it.)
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
    const otherOrg = (await createOrg(runtime, asUser('owner'), 'Công ty ý tưởng khác')).orgId;
    const foreignId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, source_ref, created_by_type) VALUES ($1, $2, 'Việc ở tổ chức khác', 'human', $3::jsonb, 'system')`,
      [otherOrg, foreignId, JSON.stringify({ type: 'projects.roadmap_item', id: olderItem })],
    );
    const migration = readFileSync(`${MIGRATIONS}/20270419030000_ludy_projects_roadmap_task_meeting_via.sql`, 'utf8');
    await sqlAdmin(migration);
    expect(await sourceRefOf(olderTask)).toEqual({ type: 'projects.roadmap_item', id: olderItem, via: 'meetings.meeting' });
    expect(await sourceRefOf(plainTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(bareTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(cycleTask)).not.toHaveProperty('via');
    expect(await sourceRefOf(mergedOlderTask)).toEqual({ type: 'projects.roadmap_item', id: mergedSourceItem, via: 'meetings.meeting' });
    const foreign = await sqlAdmin<{ source_ref: Record<string, string> }>('SELECT source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [otherOrg, foreignId]);
    expect(foreign.rows[0]?.source_ref).not.toHaveProperty('via');
    // Run again: nothing changes.
    const stamp = async () => (await sqlAdmin<{ updated_at: Date }>('SELECT updated_at FROM ludy_kernel.task WHERE org_id = $1 AND id = $2', [orgId, olderTask])).rows[0]!.updated_at.toISOString();
    const before = await stamp();
    await sqlAdmin(migration);
    expect(await stamp()).toBe(before);
  });

  it('enforces Client Portal meeting title rule on pre-#6121 template tasks stamped by #6163 cleanup and excludes scrubbed steps from post-cleanup instantiation (#6163)', async () => {
    const SECRET_TPL_MEETING = 'TIÊU ĐỀ MẪU CŨ TỪ CUỘC HỌP 99000000';
    const PLAIN_TPL_TASK = 'Hạng mục thiết kế từ mẫu sạch';
    const { projectId: srcProjId } = await exec<{ projectId: string }>('member', 'projects.project.create', {
      name: 'Dự án gốc cho mẫu #6163',
    });
    const meetTaskId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, source_ref, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, $2, 'human', $3::jsonb, 'user', $4, $5) RETURNING id`,
        [orgId, SECRET_TPL_MEETING, JSON.stringify({ type: 'meetings.action_item', id: randomUUID() }), users.member, leAId],
      )
    ).rows[0]!.id;
    const plainTaskId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, $2, 'human', 'user', $3, $4) RETURNING id`,
        [orgId, PLAIN_TPL_TASK, users.member, leAId],
      )
    ).rows[0]!.id;
    await exec('member', 'projects.task.add', { projectId: srcProjId, taskId: meetTaskId });
    await exec('member', 'projects.task.add', { projectId: srcProjId, taskId: plainTaskId });

    const { templateId } = await exec<{ templateId: string }>('member', 'projects.template.create', {
      name: 'Mẫu cổng khách hàng #6163',
      sourceProjectId: srcProjId,
    });
    await sqlAdmin(`UPDATE ludy_projects.project SET template_tasks = $3::jsonb WHERE org_id = $1 AND id = $2`, [
      orgId,
      templateId,
      JSON.stringify([{ title: SECRET_TPL_MEETING }, { title: PLAIN_TPL_TASK }]),
    ]);

    // Instantiate before #6163 cleanup: task carries {type: 'projects.project', id: templateId} without `via`.
    const preProj = await exec<ProjectCreateFromTemplateResult>('member', 'projects.project.create_from_template', {
      templateId,
      name: 'Dự án trước dọn cổng #6163',
    });
    const preTasks = await sqlAdmin<{ id: string; title: string }>(
      `SELECT t.id, t.title
       FROM ludy_projects.project_task pt
       JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
       WHERE pt.org_id = $1 AND pt.project_id = $2`,
      [orgId, preProj.projectId],
    );
    const preSecretTaskId = preTasks.rows.find((r) => r.title === SECRET_TPL_MEETING)!.id;
    const prePlainTaskId = preTasks.rows.find((r) => r.title === PLAIN_TPL_TASK)!.id;

    // Run #6163 cleanup migration.
    const cleanupSql = readFileSync(`${MIGRATIONS}/20270502130000_ludy_projects_template_meeting_title_cleanup.sql`, 'utf8');
    await sqlAdmin(cleanupSql);

    // Pre-cleanup template-instantiated meeting task now requires clientTitle across list, add, public view, and Vy draft source.
    const link = await createLink('member', { projectId: preProj.projectId, label: 'Cổng dự án từ mẫu #6163', expiresInDays: 30 });
    const linkList = await ask<ProjectPortalLinkListResult>('member', 'projects.portal.link.list', { projectId: preProj.projectId });
    expect(linkList.clientTitleRequiredTaskIds).toContain(preSecretTaskId);
    expect(linkList.clientTitleRequiredTaskIds).not.toContain(prePlainTaskId);

    const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
    expect(await refuses(exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: preSecretTaskId }))).toBe(
      'PORTAL_CLIENT_TITLE_REQUIRED',
    );
    await exec('member', 'projects.portal.task.add', { portalLinkId: link.link.id, taskId: prePlainTaskId });
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, sort_order, added_by)
       VALUES ($1, $2, $3, $4, 9, $5)`,
      [orgId, link.link.id, preProj.projectId, preSecretTaskId, users.member],
    );

    const viewHidden = (await portalView(runtime, { token: link.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(viewHidden.tasks.map((t) => t.title)).toEqual([PLAIN_TPL_TASK]);
    expect(JSON.stringify(viewHidden)).not.toContain('99000000');

    const aiSrcHidden = await ask<ProjectPortalStatusDraftSource>('member', 'projects.portal.status_draft_source', {
      portalLinkId: link.link.id,
    });
    expect(aiSrcHidden.tasks.map((t) => t.title)).toEqual([PLAIN_TPL_TASK]);
    expect(JSON.stringify(aiSrcHidden)).not.toContain('99000000');

    // Setting an explicit clientTitle exposes it only under the client-friendly title.
    const ptRow = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_projects.portal_task WHERE org_id = $1 AND portal_link_id = $2 AND task_id = $3`,
      [orgId, link.link.id, preSecretTaskId],
    );
    await exec('member', 'projects.portal.task.update', {
      portalTaskId: ptRow.rows[0]!.id,
      clientTitle: 'Hạng mục bàn giao đã biên tập',
    });
    const viewShown = (await portalView(runtime, { token: link.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(viewShown.tasks.map((t) => t.title)).toEqual([PLAIN_TPL_TASK, 'Hạng mục bàn giao đã biên tập']);
    expect(JSON.stringify(viewShown)).not.toContain('99000000');

    // Post-cleanup instantiation from the scrubbed template creates only the plain task and shares safely on its own Client Portal.
    const postProj = await exec<ProjectCreateFromTemplateResult>('member', 'projects.project.create_from_template', {
      templateId,
      name: 'Dự án sau dọn cổng #6163',
    });
    expect(postProj.taskIds).toHaveLength(1);
    const postLink = await createLink('member', { projectId: postProj.projectId, label: 'Cổng sau dọn #6163', expiresInDays: 30 });
    await exec('member', 'projects.portal.task.add', { portalLinkId: postLink.link.id, taskId: postProj.taskIds[0]! });
    const postView = (await portalView(runtime, { token: postLink.token })) as Extract<
      ProjectPortalPublicView,
      { requiresEmailOtp: false }
    >;
    expect(postView.tasks.map((t) => t.title)).toEqual([PLAIN_TPL_TASK]);
    expect(JSON.stringify(postView)).not.toContain('99000000');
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
      PUBLIC_URL: 'https://localhost:8443/',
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

  it('runs Slice 2 email OTP, tainted feedback, team replies, published updates, Vy drafting, and cleanup (#5894)', async () => {
    const allowedEmail = 'client-s2@acme.test';
    const suppressedEmail = 'suppressed-s2@acme.test';
    const otpLink = await createLink('member', {
      projectId,
      label: 'Cổng OTP Acme',
      allowedEmails: [allowedEmail, suppressedEmail],
      allowClientFeedback: true,
      showDueDate: true,
    });
    const addedTask = await exec<{ portalTask: { id: string } }>('member', 'projects.portal.task.add', {
      portalLinkId: otpLink.link.id,
      taskId: taskAId,
      clientTitle: 'Bàn giao giao diện Q4',
      clientSummary: 'Kiểm thử thiết bị di động xong',
    });

    await sqlAdmin(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash($2), 'all', 'hard_bounce')`,
      [orgId, suppressedEmail],
    );

    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'test-portal-s2-jwt-secret-0123456789abcdef',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'https://localhost:8443/',
    });
    const edgeApp = createHttpApp({
      config,
      runtime: new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => ['projects'] }).register({
        commands: [...kernelCommands, ...projectsCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
      }),
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 100 }),
        otpRequest: new RateLimiter({ perMinute: 20 }),
        emailOtpRequest: new RateLimiter({ perMinute: 20 }),
        otpVerify: new RateLimiter({ perMinute: 100 }),
        emailOtpVerify: new RateLimiter({ perMinute: 100 }),
        feedback: new RateLimiter({ perMinute: 50 }),
      },
    });

    const postPortal = async (
      path: string,
      body: unknown,
      opts: { cookie?: string; sessionHeader?: string; spoofProto?: 'http' | 'https' } = {},
    ) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.cookie) headers.cookie = opts.cookie;
      if (opts.sessionHeader) headers[PORTAL_SESSION_HEADER] = opts.sessionHeader;
      if (opts.spoofProto) headers['x-forwarded-proto'] = opts.spoofProto;
      return edgeApp.request(`/api/projects/portal${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    };

    const sentMails: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'test_portal_smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: randomUUID() };
      },
      parseWebhook: () => [],
    };
    const drainMails = async () => {
      const queued = await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND status = 'queued' ORDER BY created_at ASC`,
        [orgId],
      );
      for (const row of queued.rows) {
        await runMailJob(
          {
            workerDb,
            runtime: workerRuntime,
            mailer,
            templates: MAIL_TEMPLATES,
            store,
            publicUrl: 'https://portal.example.test',
            bounceDomain: DEFAULT_MESSAGE_ID_DOMAIN,
          },
          { orgId, messageId: row.id },
        );
      }
    };

    // Unauthenticated view fails closed to OTP prompt + all 5 portal security headers.
    const gatedView = await postPortal('/view', { token: otpLink.token });
    expect(gatedView.status).toBe(200);
    expect(gatedView.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(gatedView.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await gatedView.json()).toMatchObject({ requiresEmailOtp: true, org: 'Công ty Cổng Khách Hàng' });

    // Unauthenticated feedback submission fails closed with 401 PORTAL_OTP_REQUIRED.
    const unauthFb = await postPortal('/feedback', {
      token: otpLink.token,
      portalTaskId: addedTask.portalTask.id,
      verdict: 'approved',
      authorName: 'Bypass Attempt',
    });
    expect(unauthFb.status).toBe(401);
    expect(await unauthFb.json()).toMatchObject({ code: 'PORTAL_OTP_REQUIRED' });

    // Anti-enumeration: unlisted & suppressed emails return identical { sent: true }, enqueue zero mail_message rows.
    const unlistedOtp = await postPortal('/otp/request', { token: otpLink.token, email: 'unlisted@evil.test' });
    expect(unlistedOtp.status).toBe(200);
    expect(await unlistedOtp.json()).toEqual({ sent: true });

    const supOtp = await postPortal('/otp/request', { token: otpLink.token, email: suppressedEmail });
    expect(supOtp.status).toBe(200);
    expect(await supOtp.json()).toEqual({ sent: true });
    await drainMails();
    expect(sentMails).toHaveLength(0);

    // Allowed email queues ADR-0034 mail_message with NULL otp_sha256 before worker mints at send time.
    const validReq = await postPortal('/otp/request', { token: otpLink.token, email: allowedEmail });
    expect(validReq.status).toBe(200);
    expect(await validReq.json()).toEqual({ sent: true });
    const preWorkerOtp = await sqlAdmin<{ otp_sha256: string | null }>(
      `SELECT otp_sha256 FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, otpLink.link.id],
    );
    expect(preWorkerOtp.rows[0]?.otp_sha256).toBeNull();
    const preWorkerMail = await sqlAdmin<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = 'projects.portal_otp' AND status = 'queued' ORDER BY created_at DESC LIMIT 1`,
      [orgId],
    );
    expect(JSON.stringify(preWorkerMail.rows[0]?.payload)).not.toContain(allowedEmail);

    await drainMails();
    expect(sentMails).toHaveLength(1);
    expect(sentMails[0]?.to).toBe(allowedEmail);
    const code1 = /\b(\d{6})\b/.exec(sentMails[0]!.text)?.[1];
    expect(code1).toMatch(/^\d{6}$/);

    // Constant-time hash matcher must accumulate via bitwise OR (never XOR cancellation across indices).
    const sameHash = 'ab'.repeat(32);
    const xorCancelA = `aa${'0'.repeat(62)}`;
    const xorCancelB = `bb${'0'.repeat(62)}`;
    const hashChecks = await sqlAdmin<{ eq: boolean; xor_diff: boolean; single_diff: boolean }>(
      `SELECT ludy_projects.portal_hash_matches($1, $1) AS eq,
              ludy_projects.portal_hash_matches($2, $3) AS xor_diff,
              ludy_projects.portal_hash_matches($1, $2) AS single_diff`,
      [sameHash, xorCancelA, xorCancelB],
    );
    expect(hashChecks.rows[0]).toEqual({ eq: true, xor_diff: false, single_diff: false });

    // Anti-enumeration (#6305): unlisted email returns identical 401 { verified: false, reason: 'invalid' } without Set-Cookie.
    const unlistedVerify = await postPortal('/otp/verify', {
      token: otpLink.token,
      email: 'unlisted@evil.test',
      code: '000000',
    });
    expect(unlistedVerify.status).toBe(401);
    expect(unlistedVerify.headers.get('set-cookie')).toBeNull();
    const unlistedVerifyText = await unlistedVerify.text();
    expect(JSON.parse(unlistedVerifyText)).toEqual({ verified: false, reason: 'invalid' });

    // 5 failed verify attempts lock the OTP cleanly while returning byte-identical 401 { verified: false, reason: 'invalid' }.
    const wrongCode = code1 === '000000' ? '111111' : '000000';
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const bad = await postPortal('/otp/verify', {
        token: otpLink.token,
        email: allowedEmail,
        code: wrongCode,
      });
      expect(bad.status).toBe(401);
      expect(bad.headers.get('set-cookie')).toBeNull();
      expect(await bad.text()).toBe(unlistedVerifyText);
    }
    // Even real code fails with identical opaque 401 once locked.
    const postLockReal = await postPortal('/otp/verify', {
      token: otpLink.token,
      email: allowedEmail,
      code: code1,
    });
    expect(postLockReal.status).toBe(401);
    expect(postLockReal.headers.get('set-cookie')).toBeNull();
    expect(await postLockReal.text()).toBe(unlistedVerifyText);

    // Issue fresh OTP, verify with PUBLIC_URL=https:// even under spoofed x-forwarded-proto: http (#6284),
    // and receive HttpOnly Secure SameSite=Lax cookie AND split-origin sessionToken.
    expect((await postPortal('/otp/request', { token: otpLink.token, email: allowedEmail })).status).toBe(200);
    await drainMails();
    expect(sentMails).toHaveLength(2);
    const code2Match = /\b(\d{6})\b/.exec(sentMails[1]?.text ?? '');
    expect(code2Match?.[1]).toMatch(/^\d{6}$/);
    const code2 = code2Match?.[1] ?? '';
    const okVerify = await postPortal(
      '/otp/verify',
      { token: otpLink.token, email: allowedEmail, code: code2 },
      { spoofProto: 'http' },
    );
    expect(okVerify.status).toBe(200);
    const okVerifyJson = (await okVerify.json()) as { verified: boolean; sessionToken?: string };
    expect(okVerifyJson.verified).toBe(true);
    expect(typeof okVerifyJson.sessionToken).toBe('string');
    expect(okVerifyJson.sessionToken?.startsWith('pp1.')).toBe(true);
    const sessionToken = okVerifyJson.sessionToken!;
    const setCookieHeader = okVerify.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain('ludy_portal_session=');
    expect(setCookieHeader).toContain('Path=/api/projects/portal');
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('SameSite=Lax');
    expect(setCookieHeader).toContain('Secure');
    const cookiePair = setCookieHeader.split(';')[0]!;

    // Split-origin x-ludy-portal-session header (with zero Cookie) unlocks view + feedback too (#6305).
    const headerUnlockedView = await postPortal('/view', { token: otpLink.token }, { sessionHeader: sessionToken });
    expect(headerUnlockedView.status).toBe(200);
    expect(await headerUnlockedView.json()).toMatchObject({
      requiresEmailOtp: false,
      portalLabel: 'Cổng OTP Acme',
      allowClientFeedback: true,
    });

    // Cookie unlocks view + feedback, and never mutates ludy_kernel.task.status or task_comment.
    const unlockedView = await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair });
    expect(unlockedView.status).toBe(200);
    expect(await unlockedView.json()).toMatchObject({
      requiresEmailOtp: false,
      portalLabel: 'Cổng OTP Acme',
      allowClientFeedback: true,
    });

    const commentsBefore = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.task_comment WHERE org_id = $1 AND task_id = $2`,
      [orgId, taskAId],
    );

    const fbRes = await postPortal(
      '/feedback',
      {
        token: otpLink.token,
        portalTaskId: addedTask.portalTask.id,
        verdict: 'changes_requested',
        authorName: 'Khách hàng Acme',
        body: 'Nhờ chỉnh lại màu nút xác nhận giúp dễ nhìn hơn.',
      },
      { cookie: cookiePair },
    );
    expect(fbRes.status).toBe(201);
    const fbJson = (await fbRes.json()) as { feedback: { id: string; tainted: boolean; verdict: string } };
    expect(fbJson.feedback.tainted).toBe(true);
    expect(fbJson.feedback.verdict).toBe('changes_requested');

    const taskStatusAfter = await sqlAdmin<{ status: string }>(
      `SELECT status FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
      [orgId, taskAId],
    );
    expect(taskStatusAfter.rows[0]?.status).toBe('todo');
    const commentsAfter = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.task_comment WHERE org_id = $1 AND task_id = $2`,
      [orgId, taskAId],
    );
    expect(commentsAfter.rows[0]?.cnt).toBe(commentsBefore.rows[0]?.cnt);

    // Team reply + list + human-only update lifecycle (draft hidden -> publish shown -> delete removed).
    const fbList = await ask<ProjectPortalFeedbackListResult>('member', 'projects.portal.feedback.list', {
      portalLinkId: otpLink.link.id,
    });
    expect(fbList.feedback).toHaveLength(1);
    const replied = await exec<ProjectPortalFeedbackReplyResult>('member', 'projects.portal.feedback.reply', {
      feedbackId: fbJson.feedback.id,
      replyBody: 'Đã ghi nhận và chuyển đội thiết kế xử lý trong hôm nay.',
    });
    expect(replied.feedback.replyBody).toContain('Đã ghi nhận');

    const draftUpdate = await exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
      portalLinkId: otpLink.link.id,
      title: 'Bản nháp cập nhật tuần 1',
      bodyMd: '- Đang rà soát phản hồi giao diện Q4.',
      aiAssisted: false,
    });
    const viewWithDraft = (await (
      await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair })
    ).json()) as Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>;
    expect(viewWithDraft.updates).toHaveLength(0);
    expect(viewWithDraft.feedback[0]?.replyBody).toContain('Đã ghi nhận');

    // Vy status update draft: off parity, bounded curated source (zero internal task.description/hiddenTask), and grounded AI draft.
    const aiSource = await ask<ProjectPortalStatusDraftSource>('member', 'projects.portal.status_draft_source', {
      portalLinkId: otpLink.link.id,
    });
    expect(JSON.stringify(aiSource)).not.toContain('5000000 VND');
    expect(JSON.stringify(aiSource)).not.toContain('VIỆC NỘI BỘ BÍ MẬT');
    expect(aiSource.tasks).toHaveLength(1);
    expect(aiSource.feedback).toHaveLength(1);

    const budget = new DraftBudget();
    const aiOff = await preparePortalStatusDraft(projectPortalAi(null, budget), orgId, users.member!, aiSource, 'vi');
    expect(aiOff).toEqual({ ai: 'off', title: null, bodyMd: null });

    const zeroUsage: AiUsage = { inputTokens: 80, outputTokens: 40 };
    const stubReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' },
      {
        portalStatusDraft: async () => ({
          output: {
            title: 'Cập nhật Cổng OTP Acme',
            bodyMd: 'Tiến độ dự án có 1 hạng mục:\n- Bàn giao giao diện Q4 đang xử lý phản hồi màu nút.',
          },
          usage: zeroUsage,
        }),
      },
    );
    const aiDraft = await preparePortalStatusDraft(projectPortalAi(stubReader, budget), orgId, users.member!, aiSource, 'vi');
    expect(aiDraft.ai).toBe('used');
    expect(aiDraft.title).toContain('Cập nhật');

    // A draft edited after the person looked at it is refused (#7195): the publish names the version it showed, and the new text must be seen first.
    const editedUpdate = await exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.save_draft', {
      portalLinkId: otpLink.link.id,
      updateId: draftUpdate.update.id,
      title: 'Bản nháp cập nhật tuần 1',
      bodyMd: '- Đang rà soát phản hồi giao diện Q4, đã sửa lại.',
      aiAssisted: false,
    });
    expect(editedUpdate.update.updatedAt).not.toBe(draftUpdate.update.updatedAt);
    await expect(
      exec('member', 'projects.portal.update.publish', { updateId: draftUpdate.update.id, expectedUpdatedAt: draftUpdate.update.updatedAt }),
    ).rejects.toMatchObject({ code: 'PORTAL_UPDATE_STALE', status: 409 });
    const stillDraft = (await (
      await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair })
    ).json()) as Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>;
    expect(stillDraft.updates).toHaveLength(0);

    // Still not public until explicit human publish!
    const publishedUpdate = await exec<ProjectPortalUpdateMutateResult>('member', 'projects.portal.update.publish', {
      updateId: draftUpdate.update.id,
      expectedUpdatedAt: editedUpdate.update.updatedAt,
    });
    expect(publishedUpdate.update.status).toBe('published');
    const viewWithPublished = (await (
      await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair })
    ).json()) as Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>;
    expect(viewWithPublished.updates).toHaveLength(1);
    expect(viewWithPublished.updates[0]?.title).toBe('Bản nháp cập nhật tuần 1');

    const delUpdate = await exec<ProjectPortalUpdateDeleteResult>('member', 'projects.portal.update.delete', {
      updateId: draftUpdate.update.id,
    });
    expect(delUpdate.deleted).toBe(true);

    // #6107 / #6123: meeting-derived tasks (direct meetings.* or via: meetings.* recurring) MUST NEVER fall back to
    // internal task.title on portal_link_open (OTP view) or Vy status_draft_source; omitted when client_title is null.
    const insertMeetingTask = async (title: string, sourceRef: Record<string, string>, taskNumber: number): Promise<string> => {
      const ins = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.task
           (org_id, title, source, source_ref, created_by_type, created_by_id, legal_entity_id)
         VALUES ($1, $2, 'human', $3::jsonb, 'user', $4, $5)
         RETURNING id`,
        [orgId, title, JSON.stringify(sourceRef), users.member, leAId],
      );
      const tid = ins.rows[0]!.id;
      await sqlAdmin(
        `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, task_number, added_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [orgId, projectId, tid, taskNumber, users.member],
      );
      return tid;
    };
    const meetDirectTaskId = await insertMeetingTask(
      'Họp nội bộ lương thưởng bí mật #1',
      { type: 'meetings.action_item', id: randomUUID() },
      201,
    );
    const meetViaTaskId = await insertMeetingTask(
      'Việc lặp lại từ họp ban giám đốc #2',
      { type: 'projects.recurring', via: 'meetings.action_item', id: randomUUID() },
      202,
    );
    const meetLabeledTaskId = await insertMeetingTask(
      'Tiêu đề cuộc họp riêng tư #3',
      { type: 'meetings.meeting', id: randomUUID() },
      203,
    );
    const meetBoard = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_projects.roadmap_board (org_id, slug, title, enabled, project_id, created_by)
       VALUES ($1, $2, 'Lộ trình OTP', false, $3, $4) RETURNING id`,
      [orgId, `otp-gap-${randomUUID().slice(0, 8)}`, projectId, users.member],
    );
    const meetRoadmapItem = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_projects.roadmap_item (org_id, board_id, source, public_title)
       VALUES ($1, $2, 'internal', 'Mục lộ trình nhạy cảm #4') RETURNING id`,
      [orgId, meetBoard.rows[0]!.id],
    );
    await sqlAdmin(
      `INSERT INTO ludy_projects.roadmap_signal (org_id, board_id, roadmap_item_id, source_type, source_id, created_by)
       VALUES ($1, $2, $3, 'meetings.meeting', $4, $5)`,
      [orgId, meetBoard.rows[0]!.id, meetRoadmapItem.rows[0]!.id, randomUUID(), users.member],
    );
    const meetRoadmapTaskId = await insertMeetingTask(
      'Đề xuất lộ trình từ cuộc họp riêng #4',
      { type: 'projects.roadmap_item', id: meetRoadmapItem.rows[0]!.id },
      204,
    );
    const insertLegacyUnlabeledPortalTask = async (taskId: string, sortOrder: number): Promise<string> => {
      // Bypass projects.portal.task.add so legacy client_title = NULL rows can be tested whether or not
      // #6121 rejects new unlabeled meeting-derived portal tasks at insert time.
      const ptIns = await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_projects.portal_task
           (org_id, portal_link_id, project_id, task_id, client_title, sort_order, added_by)
         VALUES ($1, $2, $3, $4, NULL, $5, $6)
         RETURNING id`,
        [orgId, otpLink.link.id, projectId, taskId, sortOrder, users.member],
      );
      return ptIns.rows[0]!.id;
    };
    const ptMeetDirectId = await insertLegacyUnlabeledPortalTask(meetDirectTaskId, 201);
    const ptMeetViaId = await insertLegacyUnlabeledPortalTask(meetViaTaskId, 202);
    const ptMeetRoadmapId = await insertLegacyUnlabeledPortalTask(meetRoadmapTaskId, 204);
    const ptMeetLabeled = await exec<{ portalTask: { id: string } }>('member', 'projects.portal.task.add', {
      portalLinkId: otpLink.link.id,
      taskId: meetLabeledTaskId,
      clientTitle: 'Mốc bàn giao đã biên tập cho khách',
    });

    const meetOpenRes = await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair });
    expect(meetOpenRes.status).toBe(200);
    const meetOpenBody = (await meetOpenRes.json()) as Extract<ProjectPortalPublicView, { requiresEmailOtp: false }>;
    expect(meetOpenBody.tasks.map((t) => t.title)).toEqual([
      'Bàn giao giao diện Q4',
      'Mốc bàn giao đã biên tập cho khách',
    ]);
    const meetOpenSerialized = JSON.stringify(meetOpenBody);
    expect(meetOpenSerialized).not.toContain('Họp nội bộ lương thưởng bí mật #1');
    expect(meetOpenSerialized).not.toContain('Việc lặp lại từ họp ban giám đốc #2');
    expect(meetOpenSerialized).not.toContain('Tiêu đề cuộc họp riêng tư #3');
    expect(meetOpenSerialized).not.toContain('Đề xuất lộ trình từ cuộc họp riêng #4');

    // Submitting feedback referencing an unlabeled meeting-derived portal task also returns 404 (no probing).
    for (const hiddenPortalTaskId of [ptMeetDirectId, ptMeetRoadmapId]) {
      const hiddenMeetFbRes = await postPortal(
        '/feedback',
        {
          token: otpLink.token,
          portalTaskId: hiddenPortalTaskId,
          verdict: 'comment',
          authorName: 'Probe',
          body: 'Trying hidden task',
        },
        { cookie: cookiePair },
      );
      expect(hiddenMeetFbRes.status).toBe(404);
    }

    const meetAiSource = await ask<ProjectPortalStatusDraftSource>('member', 'projects.portal.status_draft_source', {
      portalLinkId: otpLink.link.id,
    });
    expect(meetAiSource.tasks.map((t) => t.title)).toEqual([
      'Bàn giao giao diện Q4',
      'Mốc bàn giao đã biên tập cho khách',
    ]);
    const meetAiSerialized = JSON.stringify(meetAiSource);
    expect(meetAiSerialized).not.toContain('Họp nội bộ lương thưởng bí mật #1');
    expect(meetAiSerialized).not.toContain('Việc lặp lại từ họp ban giám đốc #2');
    expect(meetAiSerialized).not.toContain('Tiêu đề cuộc họp riêng tư #3');
    expect(meetAiSerialized).not.toContain('Đề xuất lộ trình từ cuộc họp riêng #4');

    const capturedFacts: string[] = [];
    const meetStubReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0/v1', apiKey: 'test', model: 'test-model' },
      {
        portalStatusDraft: async ({ prompt }) => {
          capturedFacts.push(prompt);
          return {
            output: {
              title: 'Cập nhật Cổng OTP Acme',
              bodyMd: 'Tiến độ dự án có 2 hạng mục:\n- Bàn giao giao diện Q4\n- Mốc bàn giao đã biên tập cho khách',
            },
            usage: zeroUsage,
          };
        },
      },
    );
    const meetAiDraft = await preparePortalStatusDraft(
      projectPortalAi(meetStubReader, budget),
      orgId,
      users.member!,
      meetAiSource,
      'vi',
    );
    expect(meetAiDraft.ai).toBe('used');
    expect(capturedFacts[0]).toContain('Mốc bàn giao đã biên tập cho khách');
    expect(capturedFacts[0]).not.toContain('Họp nội bộ lương thưởng bí mật #1');
    expect(capturedFacts[0]).not.toContain('Việc lặp lại từ họp ban giám đốc #2');
    expect(capturedFacts[0]).not.toContain('Tiêu đề cuộc họp riêng tư #3');
    expect(capturedFacts[0]).not.toContain('Đề xuất lộ trình từ cuộc họp riêng #4');

    for (const portalTaskId of [ptMeetDirectId, ptMeetViaId, ptMeetRoadmapId, ptMeetLabeled.portalTask.id]) {
      await exec('member', 'projects.portal.task.remove', { portalTaskId });
    }

    // Removing email from allowed_emails IMMEDIATELY revokes the verified cookie on view and feedback!
    await exec('member', 'projects.portal.link.update', {
      portalLinkId: otpLink.link.id,
      allowedEmails: ['other-client@acme.test'],
    });
    const revokedCookieView = await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair });
    expect(revokedCookieView.status).toBe(200);
    expect(revokedCookieView.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await revokedCookieView.json()).toMatchObject({ requiresEmailOtp: true });

    const revokedCookieFb = await postPortal(
      '/feedback',
      { token: otpLink.token, verdict: 'approved', authorName: 'Old Cookie' },
      { cookie: cookiePair },
    );
    expect(revokedCookieFb.status).toBe(401);
    expect(revokedCookieFb.headers.get('set-cookie')).toContain('Max-Age=0');

    const revokedHeaderView = await postPortal('/view', { token: otpLink.token }, { sessionHeader: sessionToken });
    expect(revokedHeaderView.status).toBe(200);
    expect(await revokedHeaderView.json()).toMatchObject({ requiresEmailOtp: true });

    const revokedHeaderFb = await postPortal(
      '/feedback',
      { token: otpLink.token, verdict: 'approved', authorName: 'Old Header' },
      { sessionHeader: sessionToken },
    );
    expect(revokedHeaderFb.status).toBe(401);

    // Anti-spam feedback cap <= 200 per link -> 429 PORTAL_FEEDBACK_LIMIT.
    const capLink = await createLink('member', {
      projectId,
      label: 'Cổng giới hạn 200',
      allowClientFeedback: true,
    });
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_feedback
         (org_id, portal_link_id, project_id, verdict, author_name, body, tainted)
       SELECT $1, $2, $3, 'comment', 'Seed Client', 'Seed comment ' || g, true
       FROM generate_series(1, 199) AS g`,
      [orgId, capLink.link.id, projectId],
    );
    const fb200 = await postPortal('/feedback', {
      token: capLink.token,
      verdict: 'approved',
      authorName: 'Final 200th Client',
    });
    expect(fb200.status).toBe(201);
    const fb201 = await postPortal('/feedback', {
      token: capLink.token,
      verdict: 'approved',
      authorName: 'Overflow Client',
    });
    expect(fb201.status).toBe(429);
    expect(await fb201.json()).toMatchObject({ code: 'PORTAL_FEEDBACK_LIMIT' });

    // Nightly keeping cleanup prunes old (>24h) expired AND invalidated-only portal_otp rows using the dedicated
    // sweep indexes (#6284) even when `projects` is toggled off, while keeping active fresh OTP rows untouched.
    const idxRows = await sqlAdmin<{ idx: string; is_partial: boolean; valid: boolean }>(
      `SELECT c.relname AS idx, i.indpred IS NOT NULL AS is_partial, i.indisvalid AS valid
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
       JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'ludy_projects'
         AND t.relname = 'portal_otp'
         AND c.relname IN ('portal_otp_expires_cleanup_idx', 'portal_otp_invalidated_cleanup_idx')
       ORDER BY c.relname ASC`,
    );
    expect(idxRows.rows).toEqual([
      { idx: 'portal_otp_expires_cleanup_idx', is_partial: false, valid: true },
      { idx: 'portal_otp_invalidated_cleanup_idx', is_partial: true, valid: true },
    ]);

    await sqlAdmin(
      `UPDATE ludy_projects.portal_otp SET created_at = now() - interval '3 days', expires_at = now() - interval '2 days'
       WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, otpLink.link.id],
    );
    // Insert one invalidated-only due row (future expires_at, past invalidated_at) and one fresh active row.
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_otp (org_id, portal_link_id, email, email_hash, ip_hash, otp_sha256, expires_at, invalidated_at, created_at)
       VALUES
         ($1, $2, 'invalidated-old@acme.test', $3, $4, NULL, now() + interval '1 day', now() - interval '2 days', now() - interval '2 days'),
         ($1, $2, 'active-fresh@acme.test', $5, $4, NULL, now() + interval '10 minutes', NULL, now())`,
      [
        orgId,
        otpLink.link.id,
        sha256Hex('invalidated-old@acme.test'),
        sha256Hex('127.0.0.1'),
        sha256Hex('active-fresh@acme.test'),
      ],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['projects']::text[] WHERE org_id = $1`, [orgId]);
    try {
      const cleanupRes = await sweepPortalOtpCleanup({ workerDb, runtime: workerRuntime });
      expect(cleanupRes.deleted).toBeGreaterThanOrEqual(3);
      const remainingOtp = await sqlAdmin<{ email: string }>(
        `SELECT email FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2`,
        [orgId, otpLink.link.id],
      );
      expect(remainingOtp.rows.map((r) => r.email)).toEqual(['active-fresh@acme.test']);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]);
    }

    await exec('member', 'projects.portal.link.revoke', { portalLinkId: otpLink.link.id });
    await exec('member', 'projects.portal.link.revoke', { portalLinkId: capLink.link.id });
  });

  it('paginates cleanup_portal_otp_due_orgs across cursor pages and advances past per-org errors (#6328)', async () => {
    const extraOrgA = (await createOrg(runtime, asUser('owner'), 'Công ty OTP Cursor A')).orgId;
    const extraOrgB = (await createOrg(runtime, asUser('owner'), 'Công ty OTP Cursor B')).orgId;
    const linkByOrg = new Map<string, string>();

    const baseLink = await createLink('owner', { projectId, label: 'Cổng phân trang chính' });
    linkByOrg.set(orgId, baseLink.link.id);

    for (const targetOrgId of [extraOrgA, extraOrgB]) {
      const createdProj = await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: `Dự án OTP ${targetOrgId.slice(0, 6)}`, visibility: 'org' },
        { actor: asUser('owner'), orgId: targetOrgId, idempotencyKey: randomUUID() },
      );
      const token = randomBytes(32).toString('base64url');
      const createdLink = await runtime.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        { projectId: createdProj.projectId, label: 'Cổng phân trang phụ', tokenHash: tokenSha256(token) },
        { actor: asUser('owner'), orgId: targetOrgId, idempotencyKey: randomUUID() },
      );
      linkByOrg.set(targetOrgId, createdLink.link.id);
    }

    const sortedOrgIds = [orgId, extraOrgA, extraOrgB].sort();
    const ipHash = sha256Hex('127.0.0.1');
    // Insert one due row per org (expired for first/third, invalidated-only for second) plus one fresh active row in the first org.
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_otp (org_id, portal_link_id, email, email_hash, ip_hash, otp_sha256, expires_at, invalidated_at, created_at)
       VALUES
         ($1, $2, 'due-0@cursor.test', $3, $4, NULL, now() - interval '2 days', NULL, now() - interval '3 days'),
         ($1, $2, 'fresh-0@cursor.test', $5, $4, NULL, now() + interval '10 minutes', NULL, now()),
         ($6, $7, 'due-1@cursor.test', $8, $4, NULL, now() + interval '1 day', now() - interval '2 days', now() - interval '3 days'),
         ($9, $10, 'due-2@cursor.test', $11, $4, NULL, now() - interval '2 days', NULL, now() - interval '3 days')`,
      [
        sortedOrgIds[0],
        linkByOrg.get(sortedOrgIds[0]!),
        sha256Hex('due-0@cursor.test'),
        ipHash,
        sha256Hex('fresh-0@cursor.test'),
        sortedOrgIds[1],
        linkByOrg.get(sortedOrgIds[1]!),
        sha256Hex('due-1@cursor.test'),
        sortedOrgIds[2],
        linkByOrg.get(sortedOrgIds[2]!),
        sha256Hex('due-2@cursor.test'),
      ],
    );

    // Step through cleanup_portal_otp_due_orgs one org per page using the p_after_org cursor.
    const cutoff = new Date(Date.now() - 24 * 3_600_000);
    const paged: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 5; i++) {
      const page: pg.QueryResult<{ org_id: string }> = await workerPool.query<{ org_id: string }>(
        `SELECT org_id FROM ludy_projects.cleanup_portal_otp_due_orgs($1::timestamptz, 1, $2::uuid)`,
        [cutoff, cursor],
      );
      if (page.rows.length === 0) break;
      expect(page.rows).toHaveLength(1);
      const nextOrg: string = page.rows[0]!.org_id;
      paged.push(nextOrg);
      cursor = nextOrg;
    }
    expect(paged).toEqual(sortedOrgIds);

    // If the first org fails during a multi-page sweep, the cursor still advances and cleans the remaining orgs.
    const errors: unknown[][] = [];
    const failingRuntime = {
      execute: (name: string, input: unknown, opts: { actor: unknown; orgId: string }) => {
        if (opts.orgId === sortedOrgIds[0]) {
          return Promise.reject(new Error('transient cleanup error'));
        }
        return workerRuntime.execute(name, input, opts as Parameters<Runtime['execute']>[2]);
      },
    } as unknown as Runtime;

    const partialRes = await sweepPortalOtpCleanup({
      workerDb,
      runtime: failingRuntime,
      batchSize: 1,
      log: { log: () => {}, error: (...args: unknown[]) => errors.push(args) },
    });
    expect(partialRes).toEqual({ orgs: 2, deleted: 2 });
    expect(errors).toHaveLength(1);

    // A follow-up sweep cleans the previously failed org and preserves the fresh active OTP row.
    const finalRes = await sweepPortalOtpCleanup({ workerDb, runtime: workerRuntime, batchSize: 1 });
    expect(finalRes).toEqual({ orgs: 1, deleted: 1 });

    const linkIds = sortedOrgIds.map((id) => linkByOrg.get(id)!);
    const remaining = await sqlAdmin<{ org_id: string; email: string }>(
      `SELECT org_id, email
         FROM ludy_projects.portal_otp
        WHERE org_id = ANY($1::uuid[])
          AND portal_link_id = ANY($2::uuid[])
        ORDER BY org_id, email`,
      [sortedOrgIds, linkIds],
    );
    expect(remaining.rows).toEqual([{ org_id: sortedOrgIds[0], email: 'fresh-0@cursor.test' }]);

    await exec('owner', 'projects.portal.link.revoke', { portalLinkId: baseLink.link.id });
  });

  it('excludes disabled user accounts (disabled_at IS NULL) across public_page_org, portal_link_view, portal_link_open, OTP, and feedback (#6126)', async () => {
    const disabledCreatorId = await upsertIdentity(db, {
      issuer: 'proj-portal',
      subject: `disabled-creator-${randomUUID()}`,
      email: `disabled-creator-${randomUUID().slice(0, 8)}@portal.test`,
      name: 'Disabled Portal Creator',
    });
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, disabledCreatorId],
    );
    const asDisabledCreator = { type: 'user' as const, userId: disabledCreatorId, aal: 'aal1' as const };
    const createForCreator = async (
      actor: typeof asDisabledCreator,
      input: { label: string; allowedEmails?: string[]; allowClientFeedback?: boolean },
    ): Promise<ProjectPortalLinkCreateResult> => {
      const token = randomBytes(32).toString('base64url');
      const res = await runtime.execute<ProjectPortalLinkMutateResult>(
        'projects.portal.link.create',
        { projectId, ...input, tokenHash: tokenSha256(token) },
        { actor, orgId, idempotencyKey: randomUUID() },
      );
      return { link: res.link, token, portalPath: `${PROJECT_PORTAL_PAGE_PREFIX}/${token}` };
    };

    const openLink = await createForCreator(asDisabledCreator, {
      label: 'Cổng công khai của tài khoản sắp khóa',
      allowClientFeedback: true,
    });
    const otpEmail = 'disabled-check@acme.test';
    const otpEmailHash = sha256Hex(otpEmail);
    const otpLink = await createForCreator(asDisabledCreator, {
      label: 'Cổng OTP của tài khoản sắp khóa',
      allowedEmails: [otpEmail],
      allowClientFeedback: true,
    });
    const activeLink = await createLink('member', {
      projectId,
      label: 'Cổng đối chứng tài khoản hoạt động',
      allowClientFeedback: true,
    });

    await runtime.execute(
      'projects.portal.task.add',
      { portalLinkId: openLink.link.id, taskId: taskAId, clientTitle: 'Hạng mục công khai' },
      { actor: asDisabledCreator, orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'projects.portal.task.add',
      { portalLinkId: otpLink.link.id, taskId: taskAId, clientTitle: 'Hạng mục OTP' },
      { actor: asDisabledCreator, orgId, idempotencyKey: randomUUID() },
    );
    await exec('member', 'projects.portal.task.add', {
      portalLinkId: activeLink.link.id,
      taskId: taskAId,
      clientTitle: 'Hạng mục tài khoản hoạt động',
    });

    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'test-portal-disabled-jwt-secret-0123456789',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
    });
    const edgeApp = createHttpApp({
      config,
      runtime: new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => ['projects'] }).register({
        commands: [...kernelCommands, ...projectsCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
      }),
      store,
      authenticate: createAuthenticator(config, db),
      pool: appPool,
      aiEnabled: false,
      portalLimits: {
        views: new RateLimiter({ perMinute: 100 }),
        otpRequest: new RateLimiter({ perMinute: 100 }),
        emailOtpRequest: new RateLimiter({ perMinute: 100 }),
        otpVerify: new RateLimiter({ perMinute: 100 }),
        emailOtpVerify: new RateLimiter({ perMinute: 100 }),
        feedback: new RateLimiter({ perMinute: 100 }),
      },
    });
    const postPortal = (path: string, body: unknown, opts: { cookie?: string; sessionHeader?: string } = {}) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.cookie) headers.cookie = opts.cookie;
      if (opts.sessionHeader) headers[PORTAL_SESSION_HEADER] = opts.sessionHeader;
      return edgeApp.request(`/api/projects/portal${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    };

    const sentMails: OutboundMail[] = [];
    const mailer: MailProvider = {
      name: 'test_portal_disabled_smtp',
      enabled: true,
      sendRetrySafety: 'idempotent',
      async send(mail) {
        sentMails.push(mail);
        return { status: 'accepted', providerMessageId: randomUUID() };
      },
      parseWebhook: () => [],
    };
    const drainOtpMail = async (otpId: string) => {
      const queued = await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_kernel.mail_message
         WHERE org_id = $1 AND source = 'projects.portal.otp_request' AND source_id = $2 AND status = 'queued'`,
        [orgId, otpId],
      );
      for (const row of queued.rows) {
        await runMailJob(
          {
            workerDb,
            runtime: workerRuntime,
            mailer,
            templates: MAIL_TEMPLATES,
            store,
            publicUrl: 'https://portal.example.test',
            bounceDomain: DEFAULT_MESSAGE_ID_DOMAIN,
          },
          { orgId, messageId: row.id },
        );
      }
    };

    const openTokenHash = tokenSha256(openLink.token);
    const otpTokenHash = tokenSha256(otpLink.token);
    const activeTokenHash = tokenSha256(activeLink.token);
    const ipHash = sha256Hex('127.0.0.1');

    // Issue and verify an OTP session BEFORE disabling the creator so we verify previously valid sessions fail closed too.
    expect((await postPortal('/otp/request', { token: otpLink.token, email: otpEmail })).status).toBe(200);
    const otp1Row = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, otpLink.link.id],
    );
    await drainOtpMail(otp1Row.rows[0]!.id);
    expect(sentMails).toHaveLength(1);
    const code1 = /\b(\d{6})\b/.exec(sentMails[0]!.text)![1]!;
    const verifyOk = await postPortal('/otp/verify', { token: otpLink.token, email: otpEmail, code: code1 });
    expect(verifyOk.status).toBe(200);
    const verifyJson = (await verifyOk.json()) as { verified: boolean; sessionToken?: string };
    expect(verifyJson.verified).toBe(true);
    const sessionToken = verifyJson.sessionToken!;
    const cookiePair = (verifyOk.headers.get('set-cookie') ?? '').split(';')[0]!;

    // Queue a second OTP BEFORE disabling so we can also test worker portal_otp_issue while disabled.
    expect((await postPortal('/otp/request', { token: otpLink.token, email: otpEmail })).status).toBe(200);
    const otp2Row = await sqlAdmin<{ id: string }>(
      `SELECT id FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, otpLink.link.id],
    );
    const otp2Id = otp2Row.rows[0]!.id;

    // Baseline while creator is active (disabled_at IS NULL): SQL definers & HTTP resolve normally.
    expect(
      (await appPool.query<{ org_id: string | null }>(`SELECT ludy_projects.public_page_org('portal_link', $1) AS org_id`, [openLink.token])).rows[0]?.org_id,
    ).toBe(orgId);
    expect(
      (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_view($1)`, [openTokenHash])).rows,
    ).toHaveLength(1);
    expect(
      (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_open($1, $2)`, [otpTokenHash, otpEmailHash])).rows,
    ).toHaveLength(1);
    expect((await postPortal('/view', { token: openLink.token })).status).toBe(200);

    try {
      // Disable user_account while leaving ludy_kernel.tenant_member intact.
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1`, [disabledCreatorId]);

      // All ludy_projects public SQL definers return NULL / 0 rows for the disabled creator's links.
      expect(
        (await appPool.query<{ org_id: string | null }>(`SELECT ludy_projects.public_page_org('portal_link', $1) AS org_id`, [openLink.token])).rows[0]?.org_id,
      ).toBeNull();
      expect(
        (await appPool.query<{ org_id: string | null }>(`SELECT ludy_projects.public_page_org('portal_link', $1) AS org_id`, [otpLink.token])).rows[0]?.org_id,
      ).toBeNull();
      expect(
        (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_view($1)`, [openTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_open($1, NULL::text)`, [openTokenHash])).rows,
      ).toHaveLength(0);
      expect(
        (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_open($1, $2)`, [otpTokenHash, otpEmailHash])).rows,
      ).toHaveLength(0);
      expect(
        (
          await appPool.query<{ res: unknown }>(
            `SELECT ludy_projects.portal_otp_request($1, $2, $3, $4, $5) AS res`,
            [otpTokenHash, otpEmail, otpEmailHash, ipHash, DEFAULT_MESSAGE_ID_DOMAIN],
          )
        ).rows[0]?.res,
      ).toBeNull();
      expect(
        (
          await appPool.query<{ res: unknown }>(
            `SELECT ludy_projects.portal_otp_verify($1, $2, $3, $4) AS res`,
            [otpTokenHash, otpEmailHash, ipHash, code1],
          )
        ).rows[0]?.res,
      ).toBeNull();
      expect(
        (
          await appPool.query<{ res: unknown }>(
            `SELECT ludy_projects.portal_feedback_submit($1, NULL::uuid, 'approved', 'Client', NULL::text, NULL::text, NULL::text) AS res`,
            [openTokenHash],
          )
        ).rows[0]?.res,
      ).toBeNull();

      // Worker OTP issuer (portal_otp_issue) also refuses when creator is disabled.
      const blockedIssue = await workerRuntime.execute<unknown>(
        'projects.portal.otp_mail_data',
        { otpId: otp2Id, wrapKey: 'a'.repeat(64) },
        { actor: { type: 'system', component: 'test.portal' }, orgId, idempotencyKey: randomUUID() },
      );
      expect(blockedIssue).toBeNull();

      // HTTP public routes all fail closed with uniform 404 PORTAL_LINK_INVALID, even with an existing OTP session.
      const expected404 = {
        code: 'PORTAL_LINK_INVALID',
        message: 'Liên kết cổng khách hàng không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
      };
      for (const res of [
        await postPortal('/view', { token: openLink.token }),
        await postPortal('/view', { token: otpLink.token }, { cookie: cookiePair }),
        await postPortal('/view', { token: otpLink.token }, { sessionHeader: sessionToken }),
        await postPortal('/otp/request', { token: otpLink.token, email: otpEmail }),
        await postPortal('/otp/verify', { token: otpLink.token, email: otpEmail, code: code1 }),
        await postPortal('/feedback', { token: openLink.token, verdict: 'approved', authorName: 'Client' }),
        await postPortal(
          '/feedback',
          { token: otpLink.token, verdict: 'approved', authorName: 'Client' },
          { cookie: cookiePair },
        ),
      ]) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual(expected404);
      }

      // Active member links continue resolving normally.
      expect(
        (await appPool.query<{ org_id: string | null }>(`SELECT ludy_projects.public_page_org('portal_link', $1) AS org_id`, [activeLink.token])).rows[0]?.org_id,
      ).toBe(orgId);
      const activePageRows = await appPool.query<{ page: ProjectPortalPublicView }>(
        `SELECT page FROM ludy_projects.portal_link_view($1)`,
        [activeTokenHash],
      );
      expect(activePageRows.rows).toHaveLength(1);
      expect(activePageRows.rows[0]?.page).toMatchObject({
        requiresEmailOtp: false,
        portalLabel: 'Cổng đối chứng tài khoản hoạt động',
      });
      expect((await postPortal('/view', { token: activeLink.token })).status).toBe(200);

      // Re-enabling the user restores portal access.
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [disabledCreatorId]);
      expect(
        (await appPool.query<{ org_id: string | null }>(`SELECT ludy_projects.public_page_org('portal_link', $1) AS org_id`, [openLink.token])).rows[0]?.org_id,
      ).toBe(orgId);
      expect(
        (await appPool.query<{ page: unknown }>(`SELECT page FROM ludy_projects.portal_link_view($1)`, [openTokenHash])).rows,
      ).toHaveLength(1);
      expect((await postPortal('/view', { token: openLink.token })).status).toBe(200);
      await drainOtpMail(otp2Id);
      expect(sentMails).toHaveLength(2);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [disabledCreatorId]);
      await runtime.execute(
        'projects.portal.link.revoke',
        { portalLinkId: openLink.link.id },
        { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() },
      );
      await runtime.execute(
        'projects.portal.link.revoke',
        { portalLinkId: otpLink.link.id },
        { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() },
      );
      await exec('member', 'projects.portal.link.revoke', { portalLinkId: activeLink.link.id });
    }
  });

  it('pins public definer grants to ludy_app, omits token_hash in offboarding export, erases PDPL PII, and runs org_purge cleanly', async () => {
    for (const fn of [
      'ludy_projects.public_page_org(text,text)',
      'ludy_projects.portal_link_view(text)',
      'ludy_projects.portal_link_open(text,text)',
      'ludy_projects.portal_otp_request(text,text,text,text,text)',
      'ludy_projects.portal_otp_verify(text,text,text,text)',
      'ludy_projects.portal_feedback_submit(text,uuid,text,text,text,text,text)',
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

    for (const workerFn of [
      'ludy_projects.portal_otp_issue(uuid,timestamp with time zone,timestamp with time zone)',
      'ludy_projects.cleanup_portal_otp_due_orgs(timestamp with time zone,integer)',
      'ludy_projects.cleanup_portal_otp_due_orgs(timestamp with time zone,integer,uuid)',
      'ludy_projects.cleanup_portal_otp_org(timestamp with time zone)',
    ]) {
      for (const role of ['public', 'ludy_tenant', 'ludy_app', 'ludy_definer_tenant']) {
        const res = await sqlAdmin<{ ok: boolean }>(
          `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
          [role, workerFn],
        );
        expect(res.rows[0]?.ok, `${role} must not execute ${workerFn}`).toBe(false);
      }
      const workerPriv = await sqlAdmin<{ ok: boolean }>(
        `SELECT has_function_privilege('ludy_worker', $1, 'EXECUTE') AS ok`,
        [workerFn],
      );
      expect(workerPriv.rows[0]?.ok, `ludy_worker executes ${workerFn}`).toBe(true);
    }

    // portal_otp MACHINERY table has zero privileges for app/tenant/worker/definer roles.
    const appOtpCheck = await appPool.connect();
    try {
      await expect(appOtpCheck.query('SELECT count(*) FROM ludy_projects.portal_otp')).rejects.toThrow();
    } finally {
      appOtpCheck.release();
    }

    const linkForPdpl = await createLink('owner', {
      projectId,
      label: 'Cổng cho alice@client.test',
      allowedEmails: ['alice@client.test'],
      allowClientFeedback: true,
    });
    const addedPdplTask = await exec<{ portalTask: { id: string } }>('owner', 'projects.portal.task.add', {
      portalLinkId: linkForPdpl.link.id,
      taskId: taskAId,
      clientTitle: 'Hồ sơ của alice@client.test',
      clientSummary: 'Liên hệ alice@client.test để duyệt',
    });
    await exec('owner', 'projects.portal.update.save_draft', {
      portalLinkId: linkForPdpl.link.id,
      title: 'Cập nhật cho alice@client.test',
      bodyMd: 'Tiến độ của alice@client.test đang hoàn tất.',
    });
    const pdplFbRes = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_projects.portal_feedback
         (org_id, portal_link_id, project_id, portal_task_id, verdict, author_name, submitter_email_hash, body, reply_body, replied_by, replied_at, tainted)
       VALUES ($1, $2, $3, $4, 'comment', 'alice@client.test', $5, 'Ghi chú từ alice@client.test', 'Đã trả lời alice@client.test', $6, now(), true)
       RETURNING id`,
      [orgId, linkForPdpl.link.id, projectId, addedPdplTask.portalTask.id, 'f'.repeat(64), users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_projects.portal_otp (org_id, portal_link_id, email, email_hash, ip_hash, otp_sha256, expires_at)
       VALUES ($1, $2, 'alice@client.test', $3, $4, NULL, now() + interval '10 minutes')`,
      [orgId, linkForPdpl.link.id, sha256Hex('alice@client.test'), sha256Hex('127.0.0.1')],
    );

    // Offboarding export omits token_hash & submitter_email_hash while keeping allowed_emails and updates.
    const exportedLines: string[] = [];
    for (const exportTable of ['projects.portal_link', 'projects.portal_feedback', 'projects.portal_update']) {
      await workerRuntime.stream(
        'kernel.org.export.snapshot',
        { table: exportTable },
        { actor: { type: 'system', component: 'test.export' }, orgId },
        async (batch) => {
          exportedLines.push(...(batch as ExportBatch).lines);
        },
      );
    }
    const exportedJson = exportedLines.join('\n');
    expect(exportedJson).not.toContain(tokenSha256(linkForPdpl.token));
    expect(exportedJson).not.toContain('f'.repeat(64));
    expect(exportedJson).toContain('alice@client.test');
    expect(exportedJson).toContain('Cập nhật cho alice@client.test');

    // PDPL erasure redacts label/clientTitle/clientSummary/feedback/update, erases MACHINERY portal_otp, and revokes link.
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

    const afterEraseFb = await sqlAdmin<{ author_name: string; body: string | null; reply_body: string | null }>(
      `SELECT author_name, body, reply_body FROM ludy_projects.portal_feedback WHERE org_id = $1 AND id = $2`,
      [orgId, pdplFbRes.rows[0]!.id],
    );
    expect(afterEraseFb.rows[0]?.author_name).not.toContain('alice@client.test');
    expect(afterEraseFb.rows[0]?.body).not.toContain('alice@client.test');
    expect(afterEraseFb.rows[0]?.reply_body).not.toContain('alice@client.test');

    const afterEraseUpdate = await sqlAdmin<{ title: string; body_md: string }>(
      `SELECT title, body_md FROM ludy_projects.portal_update WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, linkForPdpl.link.id],
    );
    expect(afterEraseUpdate.rows[0]?.title).not.toContain('alice@client.test');
    expect(afterEraseUpdate.rows[0]?.body_md).not.toContain('alice@client.test');

    const afterEraseOtp = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_projects.portal_otp WHERE org_id = $1 AND portal_link_id = $2`,
      [orgId, linkForPdpl.link.id],
    );
    expect(afterEraseOtp.rows[0]?.cnt).toBe(0);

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

    // Offboarding + org_purge cleans up all 5 Client Portal tables cleanly.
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
    for (const tbl of [
      'ludy_projects.portal_otp',
      'ludy_projects.portal_feedback',
      'ludy_projects.portal_update',
      'ludy_projects.portal_task',
      'ludy_projects.portal_link',
    ]) {
      const cnt = await sqlAdmin<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM ${tbl} WHERE org_id = $1`, [orgId]);
      expect(cnt.rows[0]?.cnt).toBe(0);
    }
  });
});
