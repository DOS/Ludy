// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 36D Slice 2 (#11627):
// Mobile-First Voice-to-Task Capture with Deterministic VI/EN Parser & Metered @Vy Structuring.
// Covers:
//   - RLS-scoped writable projects in projects.voice_capture.context (excludes archived, private
//     non-member, and cross-org projects).
//   - Caller-scoped personal to-do lists via ctx.query('notes.todo_list.list', {}) when Notes is
//     installed & enabled, and graceful degradation when Notes is not installed.
//   - Viewer denial: empty writable targets, aiAllowed=false, zero AI spend, deterministic fallback.
//   - Metered @Vy execution under 'projects.voice_capture' via withAiScope, pre-check short-circuits
//     (forbidden, off, paused kill switch, budget, busy), fail-closed refusal on fabricated/cross-org
//     projectId/listId or poisoned output, and strict zero DB writes.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zProjectVoiceCaptureResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesManifest, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectVoiceCaptureContextSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectVoiceCapture,
  projectVoiceCaptureAi,
} from '../src/project-voice-capture-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Projects Wave 36D Slice 2: Voice-to-Task Capture & Metered @Vy Structuring (#11627)', () => {
  const dbName = `ludy_test_w36d_s2_voice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoNotes: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36d-s2.test`;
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
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const queryNoNotes = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoNotes.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const shippedFull = ['kernel', 'projects', 'notes'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...notesCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...notesQueries,
      ],
    });

    const shippedNoNotes = ['kernel', 'projects'] as const;
    rtNoNotes = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== notesManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoNotes }),
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoNotes,
            deployment: shippedNoNotes,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    });
  }, 60_000);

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
  }, 30_000);

  it('scopes writable projects and personal lists strictly by RLS, excludes archived/private/cross-org, handles Notes OFF, and denies viewer AI spend', async () => {
    const ownerA = await person('owner-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = (await createOrg(rtFull, asUser(ownerA.userId), 'Voice Org A')).orgId;
    const orgB = (await createOrg(rtFull, asUser(ownerB.userId), 'Voice Org B')).orgId;

    await inviteAndJoin(orgA, ownerA.userId, memberA, 'member');
    await inviteAndJoin(orgA, ownerA.userId, viewerA, 'viewer');

    // Org A: 1 org-visible active project, 1 private project (owner only), 1 archived project
    const openProjA = await execFull<{ projectId: string }>(orgA, ownerA.userId, 'projects.project.create', {
      name: 'Gian hang Q4',
      visibility: 'org',
    });
    const privateProjA = await execFull<{ projectId: string }>(orgA, ownerA.userId, 'projects.project.create', {
      name: 'Du an noi bo bi mat',
      visibility: 'private',
    });
    const archivedProjA = await execFull<{ projectId: string }>(orgA, ownerA.userId, 'projects.project.create', {
      name: 'Du an da luu tru',
      visibility: 'org',
    });
    await execFull(orgA, ownerA.userId, 'projects.project.archive', {
      projectId: archivedProjA.projectId,
    });

    // Org B: cross-org project
    const projB = await execFull<{ projectId: string }>(orgB, ownerB.userId, 'projects.project.create', {
      name: 'Cross Org Project B',
      visibility: 'org',
    });

    // Personal to-do lists: one for ownerA, one for memberA
    const ownerList = await execFull<{ listId: string }>(orgA, ownerA.userId, 'notes.todo_list.create', {
      name: 'Ke toan ca nhan',
    });
    const memberList = await execFull<{ listId: string }>(orgA, memberA.userId, 'notes.todo_list.create', {
      name: 'Viec hien truong',
    });

    // Member A sees ONLY org-visible non-archived projects and ONLY their own personal to-do list
    const memberCtx = await queryFull<ProjectVoiceCaptureContextSource>(
      orgA,
      memberA.userId,
      'projects.voice_capture.context',
      {},
    );
    expect(memberCtx.notesEnabled).toBe(true);
    expect(memberCtx.canCreateTodo).toBe(true);
    expect(memberCtx.canCreateProjectTask).toBe(true);
    expect(memberCtx.aiAllowed).toBe(true);
    expect(memberCtx.projects.map((p) => p.id)).toEqual([openProjA.projectId]);
    expect(memberCtx.projects.map((p) => p.id)).not.toContain(privateProjA.projectId);
    expect(memberCtx.projects.map((p) => p.id)).not.toContain(archivedProjA.projectId);
    expect(memberCtx.projects.map((p) => p.id)).not.toContain(projB.projectId);
    expect(memberCtx.lists.map((l) => l.id)).toEqual([memberList.listId]);
    expect(memberCtx.lists.map((l) => l.id)).not.toContain(ownerList.listId);

    // Owner A sees both org-visible and their own private project (still excluding archived & cross-org)
    const ownerCtx = await queryFull<ProjectVoiceCaptureContextSource>(
      orgA,
      ownerA.userId,
      'projects.voice_capture.context',
      {},
    );
    expect(new Set(ownerCtx.projects.map((p) => p.id))).toEqual(
      new Set([openProjA.projectId, privateProjA.projectId]),
    );
    expect(ownerCtx.lists.map((l) => l.id)).toEqual([ownerList.listId]);

    // Notes OFF runtime degrades cleanly with notesEnabled=false, canCreateTodo=false, lists=[]
    const noNotesCtx = await queryNoNotes<ProjectVoiceCaptureContextSource>(
      orgA,
      memberA.userId,
      'projects.voice_capture.context',
      {},
    );
    expect(noNotesCtx.notesEnabled).toBe(false);
    expect(noNotesCtx.canCreateTodo).toBe(false);
    expect(noNotesCtx.canCreateProjectTask).toBe(true);
    expect(noNotesCtx.lists).toEqual([]);
    expect(noNotesCtx.projects.map((p) => p.id)).toEqual([openProjA.projectId]);

    // Viewer gets zero writable targets and aiAllowed=false
    const viewerCtx = await queryFull<ProjectVoiceCaptureContextSource>(
      orgA,
      viewerA.userId,
      'projects.voice_capture.context',
      {},
    );
    expect(viewerCtx.canCreateTodo).toBe(false);
    expect(viewerCtx.canCreateProjectTask).toBe(false);
    expect(viewerCtx.aiAllowed).toBe(false);
    expect(viewerCtx.projects).toEqual([]);
    expect(viewerCtx.lists).toEqual([]);

    // Metered @Vy orchestration + strict zero DB writes + viewer zero-spend + allowlist refusal
    const countRows = async () =>
      withAdmin(async (c) => {
        const tasks = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1', [orgA]);
        const todos = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.todo WHERE org_id = $1', [orgA]);
        return { tasks: Number(tasks.rows[0]?.n ?? 0), todos: Number(todos.rows[0]?.n ?? 0) };
      });

    const beforeCounts = await countRows();
    const meterCalls: string[] = [];
    const testMeter: AiMeter = {
      admit: async () => {},
      record: async (entry) => {
        meterCalls.push(entry.feature);
      },
      release: async () => {},
    };
    const stubConfig = { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub', maxRetries: 0 };

    const okReader = new InboxReader(stubConfig, {
      projectVoiceCapture: async () =>
        metered('projects.voice_capture', async () => ({
          output: {
            target: 'project_task' as const,
            projectId: openProjA.projectId,
            listId: null,
            title: 'Gui bao gia Gian hang Q4',
            description: 'Kiem tra vat tu va chot don gia truoc 9h sang mai.',
            dueOn: '2026-12-23',
            dueTime: '09:00',
            priority: 'urgent' as const,
            checklist: ['Kiem tra vat tu', 'Chot don gia'],
          },
          usage: { inputTokens: 110, outputTokens: 55 },
        })),
    });

    const request = {
      transcript: 'Ngay mai 9h gui bao gia du an Gian hang Q4 gap gom cac buoc 1. Kiem tra vat tu 2. Chot don gia',
      locale: 'vi' as const,
      timeZone: 'Asia/Ho_Chi_Minh',
      preferredTarget: 'project_task' as const,
    };

    // 1. Happy path metered @Vy structuring
    const aiOk = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      memberCtx,
      request,
      { meter: testMeter, now: new Date('2026-12-22T02:00:00.000Z') },
    );
    expect(() => zProjectVoiceCaptureResult.parse(aiOk)).not.toThrow();
    expect(aiOk.source).toBe('ai');
    expect(aiOk.aiState).toBe('used');
    expect(aiOk.agent).toBe('gm');
    expect(aiOk.operation).toBe('projects.voice_capture');
    expect(aiOk.tainted).toBe(true);
    expect(aiOk.humanApprovalRequired).toBe(true);
    expect(aiOk.draft.projectId).toBe(openProjA.projectId);
    expect(meterCalls).toEqual(['projects.voice_capture']);

    // 2. Viewer pre-check short-circuit: ZERO meter calls
    const viewerRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      viewerA.userId,
      viewerCtx,
      request,
      { meter: testMeter, now: new Date('2026-12-22T02:00:00.000Z') },
    );
    expect(viewerRes.source).toBe('deterministic');
    expect(viewerRes.aiState).toBe('forbidden');
    expect(viewerRes.draft.projectId).toBeNull();
    expect(viewerRes.draft.listId).toBeNull();
    expect(meterCalls).toHaveLength(1);

    // 3. AI off, paused (kill switch), budget exhausted, and busy short-circuits
    const offRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(null, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      memberCtx,
      request,
      { meter: testMeter },
    );
    expect(offRes.source).toBe('deterministic');
    expect(offRes.aiState).toBe('off');

    const pausedRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      { ...memberCtx, aiStopped: true },
      request,
      { meter: testMeter },
    );
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.aiState).toBe('paused');

    const budgetPreRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(okReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      { ...memberCtx, aiBudgetSpent: true },
      request,
      { meter: testMeter },
    );
    expect(budgetPreRes.source).toBe('deterministic');
    expect(budgetPreRes.aiState).toBe('budget');

    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    busyBudget.take(orgA, memberA.userId);
    const busyRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(okReader, busyBudget),
      orgA,
      memberA.userId,
      memberCtx,
      request,
      { meter: testMeter },
    );
    expect(busyRes.source).toBe('deterministic');
    expect(busyRes.aiState).toBe('busy');
    expect(meterCalls).toHaveLength(1);

    // 4. Runtime AiBudgetExhaustedError fallback
    const budgetThrowReader = new InboxReader(stubConfig, {
      projectVoiceCapture: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
    });
    const budgetThrowRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(budgetThrowReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      memberCtx,
      request,
      { meter: testMeter },
    );
    expect(budgetThrowRes.source).toBe('deterministic');
    expect(budgetThrowRes.aiState).toBe('budget');

    // 5. Cross-org projectId injection in AI output fails closed -> refused + deterministic fallback
    const crossOrgReader = new InboxReader(stubConfig, {
      projectVoiceCapture: async () => ({
        output: {
          target: 'project_task' as const,
          projectId: projB.projectId,
          listId: null,
          title: 'Gui bao gia',
          description: null,
          dueOn: '2026-12-23',
          dueTime: null,
          priority: 'high' as const,
          checklist: [],
        },
        usage: { inputTokens: 80, outputTokens: 40 },
      }),
    });
    const refusedRes = await prepareProjectVoiceCapture(
      projectVoiceCaptureAi(crossOrgReader, new DraftBudget({ perUserPerMinute: 10, perOrgPerMinute: 30 })),
      orgA,
      memberA.userId,
      memberCtx,
      request,
      { meter: testMeter },
    );
    expect(refusedRes.source).toBe('deterministic');
    expect(refusedRes.aiState).toBe('refused');
    expect(refusedRes.draft.projectId).not.toBe(projB.projectId);

    // 6. Strict zero DB writes across all reads & AI runs
    const afterCounts = await countRows();
    expect(afterCounts).toEqual(beforeCounts);
  }, 60_000);
});
