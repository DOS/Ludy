// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 21A Slice 2 (#9089, Refs #9087):
// Atomic project kickoff from note (projects.kickoff_from_note.confirm) + member-scoped @Vy proposal
// (projects.kickoff_from_note) with deterministic AI-off fallback, taint tracking, ADR-0037 audit masking,
// non-author wiki tolerance, private project isolation, viewer/cross-org guards, and kill switch/budget handling.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  Note,
  ProjectBoard,
  ProjectKickoffConfirmResult,
  ProjectKickoffProposeResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands } from '@ludy/mod-finance';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { kickoffFromNoteStatusOf, runProjectsKickoffFromNote, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PRIVATE_NOTE_MARKER = 'Ghi chú nội bộ 9089';

describe.skipIf(!ADMIN)('Wave 21A Slice 2 (#9089): Project Kickoff from Note (PG17)', () => {
  const dbName = `ludy_kickoff_test_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let adminPool: pg.Pool | undefined;
  let pool: pg.Pool | undefined;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', sessionId: randomUUID() });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const sqlAdmin = async <R extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<pg.QueryResult<R>> => {
    if (!adminPool) throw new Error('adminPool not open');
    return adminPool.query<R>(text, params);
  };

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@kickoff.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `User ${tag}`,
    });
    return { userId, email, name: `User ${tag}` };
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

    adminPool = new pg.Pool({ connectionString: adminUrl, max: 2 });
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const shipped = ['kernel', 'projects', 'notes', 'finance'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...financeCommands, ...notesCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...notesQueries,
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const okMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };

  it('atomically creates AI-tainted and deterministic projects, masks private note audit logs, enforces viewer/cross-org/private guards, and links safely', async () => {
    const owner = await person('owner');
    const alice = await person('alice');
    const bob = await person('bob');
    const viewer = await person('viewer');
    const otherOwner = await person('other-owner');

    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Kickoff');
    await inviteAndJoin(org.orgId, owner.userId, alice, 'member');
    await inviteAndJoin(org.orgId, owner.userId, bob, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const otherOrg = await createOrg(rt, asUser(otherOwner.userId), 'Công ty Khác');
    const { noteId: crossOrgNoteId } = await exec<{ noteId: string }>(otherOrg.orgId, otherOwner.userId, 'notes.note.create', {
      title: 'Cross-org note',
      body: '## M1\n- Cross task',
      visibility: 'org',
    });

    // Alice owns a private note containing secret text and markdown structure.
    const { noteId: privateNoteId } = await exec<{ noteId: string }>(org.orgId, alice.userId, 'notes.note.create', {
      title: `Triển khai ERP ${PRIVATE_NOTE_MARKER}`,
      body: [
        `Kế hoạch bí mật ${PRIVATE_NOTE_MARKER}`,
        '## Giai đoạn 1 (2026-12-05)',
        '- [ ] Chuẩn bị danh mục tài khoản',
        '## Giai đoạn 2 (2026-12-20)',
        '- Kiểm thử khóa sổ cuối kỳ',
      ].join('\n'),
      visibility: 'private',
    });

    // Bob creates a shared org wiki note so Alice (non-author editor) can test linkedNote: false.
    const { noteId: bobSharedNoteId } = await exec<{ noteId: string }>(org.orgId, bob.userId, 'notes.note.create', {
      title: 'Chiến dịch Tết 2027',
      body: '## Chuẩn bị nội dung (2026-12-10)\n- Chốt bộ ảnh sản phẩm',
      visibility: 'org',
    });

    const aiModel: ModelPort = {
      generate: async () => ({
        text: JSON.stringify({
          name: `Dự án ERP ${PRIVATE_NOTE_MARKER}`,
          description: 'Triển khai hệ thống mới.',
          targetOn: '2026-12-31',
          milestones: [
            { tempId: 'm-1', name: 'Giai đoạn 1', targetOn: '2026-12-05' },
            { tempId: 'm-2', name: 'Giai đoạn 2', targetOn: '2026-12-20' },
          ],
          tasks: [
            { title: 'Chuẩn bị danh mục tài khoản', milestoneTempId: 'm-1', priority: 'high', dueOn: '2026-12-03' },
            { title: 'Kiểm thử khóa sổ cuối kỳ', milestoneTempId: 'm-2', priority: 'urgent', dueOn: '2026-12-18' },
          ],
        }),
        usage: { inputTokens: 100, outputTokens: 80 },
      }),
    };
    const deps = (model: ModelPort | null = aiModel): MeetingSummaryDeps => ({
      runtime: rt,
      model,
      meter: () => okMeter,
      budget: new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 50 }),
      timeoutMs: 5_000,
    });

    // (f) Viewer is forbidden on status, propose, and confirm.
    expect(await kickoffFromNoteStatusOf(deps(), org.orgId, asUser(viewer.userId))).toEqual({
      available: false,
      reason: 'forbidden',
      resetOn: null,
    });
    await expect(
      runProjectsKickoffFromNote(deps(), org.orgId, asUser(viewer.userId), { noteId: bobSharedNoteId }),
    ).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    await expect(
      exec(org.orgId, viewer.userId, 'projects.kickoff_from_note.confirm', {
        noteId: bobSharedNoteId,
        source: 'deterministic',
        name: 'Viewer Denied',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // (g) Cross-org note ID is rejected cleanly on both propose and confirm with zero DB writes.
    await expect(
      runProjectsKickoffFromNote(deps(), org.orgId, asUser(alice.userId), { noteId: crossOrgNoteId }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });
    await expect(
      exec(org.orgId, alice.userId, 'projects.kickoff_from_note.confirm', {
        noteId: crossOrgNoteId,
        source: 'deterministic',
        name: 'Cross Org Denied',
      }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND', status: 404 });

    // Validation rollback check: bad milestoneTempId creates zero projects, milestones, or tasks.
    const projectsCountBefore = await sqlAdmin<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM ludy_projects.project WHERE org_id = $1`,
      [org.orgId],
    );
    await expect(
      exec(org.orgId, alice.userId, 'projects.kickoff_from_note.confirm', {
        noteId: privateNoteId,
        source: 'ai',
        name: 'Rollback Project',
        milestones: [{ tempId: 'm-1', name: 'Only M1' }],
        tasks: [{ title: 'Bad link', milestoneTempId: 'm-missing' }],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    const projectsCountAfterRollback = await sqlAdmin<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM ludy_projects.project WHERE org_id = $1`,
      [org.orgId],
    );
    expect(projectsCountAfterRollback.rows[0]!.c).toBe(projectsCountBefore.rows[0]!.c);

    // Propose AI kickoff from Alice's private note -> sealed member_vy_result with counts only.
    const aiProposal: ProjectKickoffProposeResult = await runProjectsKickoffFromNote(
      deps(),
      org.orgId,
      asUser(alice.userId),
      { noteId: privateNoteId, language: 'vi' },
    );
    expect(aiProposal.source).toBe('ai');
    expect(aiProposal.fallbackReason).toBeNull();
    expect(aiProposal.proposal.milestones).toHaveLength(2);
    expect(aiProposal.proposal.tasks).toHaveLength(2);

    const vyResults = await sqlAdmin<{ run_id: string; member_user_id: string; private_read: boolean; body: string }>(
      `SELECT r.id AS run_id, m.member_user_id, m.private_read, m.body
         FROM ludy_kernel.ai_run r
         JOIN ludy_kernel.member_vy_result m ON m.org_id = r.org_id AND m.run_id = r.id
        WHERE r.org_id = $1 AND r.feature = 'projects.kickoff_from_note' AND m.status = 'ready'`,
      [org.orgId],
    );
    expect(vyResults.rows).toHaveLength(1);
    const vyRow = vyResults.rows[0]!;
    expect(vyRow.member_user_id).toBe(alice.userId);
    expect(vyRow.private_read).toBe(true);
    expect(JSON.parse(vyRow.body)).toEqual({
      v: 1,
      kind: 'kickoff_from_note',
      milestones: 2,
      tasks: 2,
      droppedMilestones: 0,
      droppedTasks: 0,
    });
    expect(vyRow.body).not.toContain(PRIVATE_NOTE_MARKER);
    await expect(
      rt.query('kernel.member_vy.result.get', { runId: vyRow.run_id }, { actor: asUser(bob.userId), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'RESULT_NOT_FOUND' });

    // (a), (b), (c), (e) Alice confirms AI kickoff from her private note as a private project.
    const aiConfirmed = await exec<ProjectKickoffConfirmResult>(org.orgId, alice.userId, 'projects.kickoff_from_note.confirm', {
      noteId: privateNoteId,
      source: 'ai',
      name: `Dự án ERP ${PRIVATE_NOTE_MARKER}`,
      description: 'Triển khai hệ thống mới.',
      visibility: 'private',
      targetOn: '2026-12-31',
      milestones: [
        { tempId: 'm-1', name: 'Giai đoạn 1', targetOn: '2026-12-05' },
        { tempId: 'm-2', name: 'Giai đoạn 2', targetOn: '2026-12-20' },
      ],
      tasks: [
        { title: 'Chuẩn bị danh mục tài khoản', milestoneTempId: 'm-1', priority: 'high', due: '2026-12-03T16:59:00.000Z' },
        { title: 'Kiểm thử khóa sổ cuối kỳ', milestoneTempId: 'm-2', priority: 'urgent', due: null },
      ],
      linkSourceNote: true,
    });
    expect(aiConfirmed).toEqual({
      projectId: expect.any(String),
      projectName: `Dự án ERP ${PRIVATE_NOTE_MARKER}`,
      milestoneCount: 2,
      taskCount: 2,
      linkedNote: true,
    });

    // (e) Verify private project RLS isolation against non-member Bob (and creator Alice stays owner/member).
    await expect(
      rt.query('projects.project.get', { id: aiConfirmed.projectId }, { actor: asUser(bob.userId), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      rt.query('projects.board', { projectId: aiConfirmed.projectId }, { actor: asUser(bob.userId), orgId: org.orgId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Alice reads her private board: milestones linked, priorities & sort keys populated, tasks tainted: true.
    const aiBoard = await rt.query<ProjectBoard>(
      'projects.board',
      { projectId: aiConfirmed.projectId },
      { actor: asUser(alice.userId), orgId: org.orgId },
    );
    expect(aiBoard.project.visibility).toBe('private');
    expect(aiBoard.project.targetOn).toBe('2026-12-31');
    expect(aiBoard.milestones?.map((m) => m.name)).toEqual(['Giai đoạn 1', 'Giai đoạn 2']);
    expect(aiBoard.tasks).toHaveLength(2);
    expect(aiBoard.tasks.every((t) => t.tainted)).toBe(true);
    const ms1Id = aiBoard.milestones?.find((m) => m.name === 'Giai đoạn 1')?.id;
    const ms2Id = aiBoard.milestones?.find((m) => m.name === 'Giai đoạn 2')?.id;
    const task1 = aiBoard.tasks.find((t) => t.title === 'Chuẩn bị danh mục tài khoản');
    const task2 = aiBoard.tasks.find((t) => t.title === 'Kiểm thử khóa sổ cuối kỳ');
    expect(task1?.milestoneId).toBe(ms1Id);
    expect(task1?.priority).toBe('high');
    expect(task2?.milestoneId).toBe(ms2Id);
    expect(task2?.priority).toBe('urgent');

    const aiKernelTasks = await sqlAdmin<{ tainted: boolean; source_ref: unknown }>(
      `SELECT t.tainted, t.source_ref
         FROM ludy_projects.project_task pt
         JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = $1 AND pt.project_id = $2`,
      [org.orgId, aiConfirmed.projectId],
    );
    expect(aiKernelTasks.rows).toHaveLength(2);
    for (const row of aiKernelTasks.rows) {
      expect(row.tainted).toBe(true);
      expect(row.source_ref).toEqual({ type: 'notes.note', id: privateNoteId });
    }

    // Source note has link back to the new project.
    const privateNoteAfter = await rt.query<Note>(
      'notes.note.get',
      { noteId: privateNoteId },
      { actor: asUser(alice.userId), orgId: org.orgId },
    );
    expect(privateNoteAfter.links.some((l) => l.targetType === 'projects.project' && l.targetId === aiConfirmed.projectId)).toBe(true);

    // (c) ADR-0037 §3: projects.kickoff_from_note.confirm omits target and logs { sourceNote: 'private' }
    // (no confirm-level noteId), and NO audit row in the org ever leaks private note title/body text or PRIVATE_NOTE_MARKER.
    const confirmAudits = await sqlAdmin<{ target_type: string | null; target_id: string | null; detail: Record<string, unknown> }>(
      `SELECT target_type, target_id, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'projects.kickoff_from_note.confirm' AND detail->>'projectId' = $2`,
      [org.orgId, aiConfirmed.projectId],
    );
    expect(confirmAudits.rows).toHaveLength(1);
    const auditRow = confirmAudits.rows[0]!;
    expect(auditRow.target_type).toBeNull();
    expect(auditRow.target_id).toBeNull();
    expect(auditRow.detail.sourceNote).toBe('private');
    expect(auditRow.detail.noteId).toBeUndefined();
    expect(JSON.stringify(auditRow)).not.toContain(privateNoteId);
    expect(JSON.stringify(auditRow)).not.toContain(PRIVATE_NOTE_MARKER);

    const allKickoffAudits = await sqlAdmin<{ command: string; detail: unknown }>(
      `SELECT command, detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command IN ('projects.kickoff_from_note.confirm', 'kernel.task.create_from_note')`,
      [org.orgId],
    );
    const allAuditsBlob = JSON.stringify(allKickoffAudits.rows);
    expect(allAuditsBlob).not.toContain(PRIVATE_NOTE_MARKER);
    expect(allAuditsBlob).not.toContain('Chuẩn bị danh mục tài khoản');
    expect(allAuditsBlob).not.toContain('Kiểm thử khóa sổ cuối kỳ');

    // (b) & (d) Deterministic confirmation by non-author wiki editor (Alice confirms from Bob's shared org note):
    // succeeds with linkedNote: false instead of 403 NOTE_AUTHOR_ONLY, and creates untainted tasks (tainted: false).
    const detConfirmed = await exec<ProjectKickoffConfirmResult>(org.orgId, alice.userId, 'projects.kickoff_from_note.confirm', {
      noteId: bobSharedNoteId,
      source: 'deterministic',
      name: 'Chiến dịch Tết 2027',
      visibility: 'org',
      milestones: [{ tempId: 'm-1', name: 'Chuẩn bị nội dung', targetOn: '2026-12-10' }],
      tasks: [{ title: 'Chốt bộ ảnh sản phẩm', milestoneTempId: 'm-1', priority: 'medium', due: null }],
      linkSourceNote: true,
    });
    expect(detConfirmed).toEqual({
      projectId: expect.any(String),
      projectName: 'Chiến dịch Tết 2027',
      milestoneCount: 1,
      taskCount: 1,
      linkedNote: false,
    });

    const detKernelTasks = await sqlAdmin<{ tainted: boolean; source_ref: unknown }>(
      `SELECT t.tainted, t.source_ref
         FROM ludy_projects.project_task pt
         JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = $1 AND pt.project_id = $2`,
      [org.orgId, detConfirmed.projectId],
    );
    expect(detKernelTasks.rows).toEqual([{ tainted: false, source_ref: null }]);

    // Non-author editor confirming AI source on a shared org note also succeeds with linkedNote: false and tainted: true.
    const aiSharedConfirmed = await exec<ProjectKickoffConfirmResult>(org.orgId, alice.userId, 'projects.kickoff_from_note.confirm', {
      noteId: bobSharedNoteId,
      source: 'ai',
      name: 'Chiến dịch Tết 2027 (AI)',
      visibility: 'org',
      milestones: [{ tempId: 'm-1', name: 'Chuẩn bị nội dung', targetOn: '2026-12-10' }],
      tasks: [{ title: 'Chốt bộ ảnh sản phẩm', milestoneTempId: 'm-1', priority: 'medium', due: null }],
      linkSourceNote: true,
    });
    expect(aiSharedConfirmed).toEqual({
      projectId: expect.any(String),
      projectName: 'Chiến dịch Tết 2027 (AI)',
      milestoneCount: 1,
      taskCount: 1,
      linkedNote: false,
    });
    const aiSharedKernelTasks = await sqlAdmin<{ tainted: boolean; source_ref: unknown }>(
      `SELECT t.tainted, t.source_ref
         FROM ludy_projects.project_task pt
         JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = $1 AND pt.project_id = $2`,
      [org.orgId, aiSharedConfirmed.projectId],
    );
    expect(aiSharedKernelTasks.rows).toEqual([{ tainted: true, source_ref: { type: 'notes.note', id: bobSharedNoteId } }]);
  });

  it('returns deterministic fallback cleanly when AI is off, paused by kill switch, budget-exhausted, malformed, or failed', async () => {
    const owner = await person('owner-fb');
    const alice = await person('alice-fb');
    const org = await createOrg(rt, asUser(owner.userId), 'Công ty Fallback');
    await inviteAndJoin(org.orgId, owner.userId, alice, 'member');

    const { noteId } = await exec<{ noteId: string }>(org.orgId, alice.userId, 'notes.note.create', {
      title: 'Khai trương chi nhánh',
      body: 'Mở rộng điểm bán.\n## Tuần 1 (2026-12-01)\n- [ ] Thuê mặt bằng\n- [x] Khảo sát địa điểm',
      visibility: 'org',
    });

    let modelCalls = 0;
    const countingModel: ModelPort = {
      generate: async () => {
        modelCalls++;
        return { text: 'Not valid JSON at all', usage: { inputTokens: 30, outputTokens: 10 } };
      },
    };
    const deps = (model: ModelPort | null = countingModel): MeetingSummaryDeps => ({
      runtime: rt,
      model,
      meter: () => okMeter,
      budget: new DraftBudget({ perUserPerMinute: 20, perOrgPerMinute: 50 }),
      timeoutMs: 5_000,
    });

    // 1. AI off (model: null) -> deterministic fallback without throwing, zero model calls.
    const offRes = await runProjectsKickoffFromNote(deps(null), org.orgId, asUser(alice.userId), { noteId, language: 'vi' });
    expect(offRes.source).toBe('deterministic');
    expect(offRes.fallbackReason).toBe('off');
    expect(offRes.proposal).toEqual({
      name: 'Khai trương chi nhánh',
      description: 'Mở rộng điểm bán.',
      targetOn: null,
      milestones: [{ tempId: 'm-1', name: 'Tuần 1', targetOn: '2026-12-01' }],
      tasks: [{ title: 'Thuê mặt bằng', milestoneTempId: 'm-1', priority: null, dueOn: null }],
    });

    // 2. Kill switch engaged on module 'projects' -> deterministic fallback ('paused'), zero model calls.
    const callsBeforePause = modelCalls;
    const engagedSwitch = await rt.execute<{ killSwitchId: string; stoppedRuns: number }>(
      'kernel.agent.kill_switch.engage',
      { scope: 'module', target: 'projects' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const pausedRes = await runProjectsKickoffFromNote(deps(), org.orgId, asUser(alice.userId), { noteId, language: 'vi' });
    expect(pausedRes.source).toBe('deterministic');
    expect(pausedRes.fallbackReason).toBe('paused');
    expect(modelCalls).toBe(callsBeforePause);
    await rt.execute(
      'kernel.agent.kill_switch.release',
      { id: engagedSwitch.killSwitchId },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // 3. Model returns malformed JSON -> graceful deterministic fallback ('malformed') and provisions Alice's member_vy agent.
    const malformedRes = await runProjectsKickoffFromNote(deps(), org.orgId, asUser(alice.userId), { noteId, language: 'vi' });
    expect(malformedRes.source).toBe('deterministic');
    expect(malformedRes.fallbackReason).toBe('malformed');
    expect(malformedRes.proposal.tasks).toHaveLength(1);
    expect(modelCalls).toBe(callsBeforePause + 1);

    // 4. Budget exhausted on module 'projects' -> deterministic fallback ('budget'), zero additional model calls.
    await exec(org.orgId, alice.userId, 'kernel.member_vy.meter.record', {
      feature: 'projects.kickoff_from_note',
      inputTokens: 1000,
      outputTokens: 200,
      cost: '1.000000',
    });
    await rt.execute(
      'kernel.agent.budget.set',
      { scope: 'module', target: 'projects', monthlyLimit: '0.500000', warnPercent: 80, hardStop: true },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const budgetRes = await runProjectsKickoffFromNote(deps(), org.orgId, asUser(alice.userId), { noteId, language: 'vi' });
    expect(budgetRes.source).toBe('deterministic');
    expect(budgetRes.fallbackReason).toBe('budget');
    expect(modelCalls).toBe(callsBeforePause + 1);

    // 5. Budget raised -> recovers and calls model again.
    await rt.execute(
      'kernel.agent.budget.set',
      { scope: 'module', target: 'projects', monthlyLimit: '10.000000', warnPercent: 80, hardStop: true },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const recoveredRes = await runProjectsKickoffFromNote(deps(), org.orgId, asUser(alice.userId), { noteId, language: 'vi' });
    expect(recoveredRes.source).toBe('deterministic');
    expect(recoveredRes.fallbackReason).toBe('malformed');
    expect(modelCalls).toBe(callsBeforePause + 2);

    // 6. Trashed note still rejects with NOTE_IN_TRASH (409) instead of fabricating a project.
    await exec(org.orgId, alice.userId, 'notes.note.delete', { noteId });
    await expect(
      runProjectsKickoffFromNote(deps(null), org.orgId, asUser(alice.userId), { noteId }),
    ).rejects.toMatchObject({ code: 'NOTE_IN_TRASH', status: 409 });
  });
});
