// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 1 (#10092): PG17 DB integration tests for SOP Playbook schema, deterministic
// Markdown step parser across all 9 Wave 26 VN/EN SME SOP starter templates, atomic idempotent
// execution engine, cross-org & private-project & private-SOP RLS isolation, worker-only SQL helper,
// PDPL find/erase on playbook name/steps, and org_purge cleanup.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zSopPlaybookListResult,
  zSopPlaybookMutateResult,
  zSopPlaybookPreviewFromNoteResult,
  zSopPlaybookRunNowResult,
  zSopPlaybookRunsResult,
  type PersonalDataErasure,
  type PersonalDataResult,
  type SopPlaybookListResult,
  type SopPlaybookMutateResult,
  type SopPlaybookPreviewFromNoteResult,
  type SopPlaybookRunNowResult,
  type SopPlaybookRunsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { parseSopMarkdownSteps } from '@ludy/l10n-vn';
import { notesCommands, notesQueries, starterSopNoteTemplates } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 31B Slice 1: SOP Playbooks schema, deterministic parser & atomic execution engine (#10092)', () => {
  const dbName = `ludy_test_sop_playbooks_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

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

  async function withAppClient<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      return await fn(client);
    } finally {
      client.release();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@sop-playbooks.test`;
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    db = createDb(pool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'notes', 'projects'] as const;
    const reg = {
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...notesCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...notesQueries,
        ...projectsQueries,
      ],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(reg);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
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
  });

  it('deterministically parses all 9 Wave 26 VN and EN SME SOP starter templates with zero AI calls', () => {
    const viTemplates = starterSopNoteTemplates('vi');
    const enTemplates = starterSopNoteTemplates('en');
    expect(viTemplates).toHaveLength(9);
    expect(enTemplates).toHaveLength(9);

    for (const tpl of [...viTemplates, ...enTemplates]) {
      const parsed = parseSopMarkdownSteps(tpl.body);
      expect(parsed.strategy, tpl.key).toBe('checklist');
      expect(parsed.steps.length, `${tpl.key} (${tpl.name})`).toBeGreaterThanOrEqual(3);
      expect(parsed.truncated, tpl.key).toBe(false);
      for (const step of parsed.steps) {
        expect(step.title.length, `${tpl.key} step title`).toBeGreaterThan(0);
        expect(step.defaultAssigneePositionId).toBeNull();
      }
    }
  });

  it('runs end-to-end preview, CRUD, atomic idempotent execution, holiday due dates, note linking, sync, and archive', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const org = await createOrg(rt, asUser(owner.userId), 'Wave 31B SME Studio');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    // Create an active position held by member for defaultAssigneePositionId verification.
    const { positionId: memberSeatId } = await rt.execute<{ positionId: string }>(
      'kernel.position.create',
      { title: 'Kế toán tổng hợp', module: 'projects', roleKey: 'accountant' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin((c) =>
      c.query(`UPDATE ludy_kernel.position SET holder_user_id = $1 WHERE org_id = $2 AND id = $3`, [
        member.userId,
        org.orgId,
        memberSeatId,
      ]),
    );

    // 1) Create an org-visible SOP note with nested sub-bullets & VN timing hints
    const sopNote = await exec<{ noteId: string; revision: number }>(org.orgId, owner.userId, 'notes.note.create', {
      title: 'SOP Chốt sổ kế toán tháng',
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      body: [
        '## Chuẩn bị chứng từ',
        '- [ ] Thu thập hóa đơn đầu vào (D-1)',
        '  - Kiểm tra MST công ty trên hóa đơn VAT',
        '  - Đính kèm biên bản giao nhận',
        '- [ ] Đối chiếu sao kê ngân hàng (D+1)',
        '  - Khớp số dư cuối kỳ từng tài khoản',
        '- [ ] Khóa sổ & gửi báo cáo giám đốc (3 ngày làm việc)',
      ].join('\n'),
    });

    // 2) Preview from note anchored on Wed 2026-04-29 (right before 30/4 & 1/5 + weekend!)
    const preview = await query<SopPlaybookPreviewFromNoteResult>(
      org.orgId,
      owner.userId,
      'projects.sop_playbook.preview_from_note',
      {
        noteId: sopNote.noteId,
        baseDateOn: '2026-04-29',
      },
    );
    expect(zSopPlaybookPreviewFromNoteResult.safeParse(preview).success).toBe(true);
    expect(preview.strategy).toBe('checklist');
    expect(preview.isPrivateNote).toBe(false);
    expect(preview.steps).toHaveLength(3);
    expect(preview.steps[0]).toMatchObject({
      relativeWorkingDays: -1,
      dueOn: '2026-04-28',
      checklistItems: ['Kiểm tra MST công ty trên hóa đơn VAT', 'Đính kèm biên bản giao nhận'],
    });
    // 2026-04-29 + 1 working day skips Thu 04-30, Fri 05-01, Sat 05-02, Sun 05-03 -> Mon 2026-05-04
    expect(preview.steps[1]).toMatchObject({
      relativeWorkingDays: 1,
      dueOn: '2026-05-04',
      checklistItems: ['Khớp số dư cuối kỳ từng tài khoản'],
    });
    // +3 working days -> Mon 05-04 (1), Tue 05-05 (2), Wed 05-06 (3)
    expect(preview.steps[2]).toMatchObject({
      relativeWorkingDays: 3,
      dueOn: '2026-05-06',
    });

    // 3) Create project, add member, and bind playbook with default assignee on step 0
    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Vận hành kế toán 2026',
    });
    await exec(org.orgId, owner.userId, 'projects.member.add', {
      projectId,
      userId: member.userId,
    });

    const created = await exec<SopPlaybookMutateResult>(org.orgId, owner.userId, 'projects.sop_playbook.create', {
      name: 'Chốt sổ tháng tự động',
      sourceNoteId: sopNote.noteId,
      projectId,
      cadence: 'month_end',
      scheduleConfig: { monthEndLeadWorkingDays: 2, defaultMilestonePrefix: 'Chốt sổ' },
      nextRunOn: '2026-04-29',
      steps: preview.steps.map((s, idx) => ({
        title: s.title,
        description: s.description,
        relativeWorkingDays: s.relativeWorkingDays,
        checklistItems: s.checklistItems,
        defaultAssigneePositionId: idx === 0 ? memberSeatId : null,
      })),
    });
    expect(zSopPlaybookMutateResult.safeParse(created).success).toBe(true);
    const playbookId = created.playbook.id;
    expect(created.playbook.sourceNoteId).toBe(sopNote.noteId);
    expect(created.playbook.sourceNoteRevision).toBe(sopNote.revision);

    // 4) Run atomically via run_now
    const firstRun = await exec<SopPlaybookRunNowResult>(org.orgId, owner.userId, 'projects.sop_playbook.run_now', {
      playbookId,
      runKey: '2026-04',
      baseDateOn: '2026-04-29',
    });
    expect(zSopPlaybookRunNowResult.safeParse(firstRun).success).toBe(true);
    expect(firstRun.created).toBe(true);
    expect(firstRun.deduplicated).toBe(false);
    expect(firstRun.spawnedProject).toBe(false);
    expect(firstRun.targetProjectId).toBe(projectId);
    expect(firstRun.milestoneId).toBeTruthy();
    expect(firstRun.taskIds).toHaveLength(3);
    expect(firstRun.linkedSourceNote).toBe(true);

    // Verify created tasks in DB: assignee, checklists, VN due dates, and milestone link
    const taskRows = await withAdmin((c) =>
      c.query<{
        id: string;
        title: string;
        assignee_position_id: string | null;
        due_vn: string;
        checklist: Array<{ text: string; done: boolean }>;
      }>(
        `SELECT t.id, t.title, t.assignee_position_id,
                (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS due_vn,
                t.checklist
         FROM ludy_kernel.task t
         JOIN ludy_projects.project_task pt ON pt.org_id = t.org_id AND pt.task_id = t.id
         WHERE pt.org_id = $1 AND pt.milestone_id = $2
         ORDER BY pt.sort_key ASC`,
        [org.orgId, firstRun.milestoneId],
      ),
    );
    expect(taskRows.rows).toHaveLength(3);
    expect(taskRows.rows[0]?.assignee_position_id).toBe(memberSeatId);
    expect(taskRows.rows[0]?.due_vn).toBe('2026-04-28');
    expect(taskRows.rows[0]?.checklist).toEqual([
      { text: 'Kiểm tra MST công ty trên hóa đơn VAT', done: false },
      { text: 'Đính kèm biên bản giao nhận', done: false },
    ]);
    expect(taskRows.rows[1]?.due_vn).toBe('2026-05-04');
    expect(taskRows.rows[2]?.due_vn).toBe('2026-05-06');

    // Verify note link to target project was recorded
    const linkRows = await withAdmin((c) =>
      c.query<{ target_id: string }>(
        `SELECT target_id FROM ludy_notes.link
         WHERE org_id = $1 AND note_id = $2 AND target_type = 'projects.project' AND target_id = $3`,
        [org.orgId, sopNote.noteId, projectId],
      ),
    );
    expect(linkRows.rows).toHaveLength(1);

    // 5) Idempotent duplicate run_key returns deduplicated: true with zero extra milestones/tasks/runs
    const dupRun = await exec<SopPlaybookRunNowResult>(org.orgId, owner.userId, 'projects.sop_playbook.run_now', {
      playbookId,
      runKey: '2026-04',
      baseDateOn: '2026-04-29',
    });
    expect(dupRun.created).toBe(false);
    expect(dupRun.deduplicated).toBe(true);
    expect(dupRun.run.id).toBe(firstRun.run.id);
    expect(dupRun.taskIds).toEqual([]);

    const runCountAfterDup = await withAdmin((c) =>
      c.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_projects.sop_playbook_run WHERE org_id = $1 AND playbook_id = $2`,
        [org.orgId, playbookId],
      ),
    );
    expect(Number(runCountAfterDup.rows[0]?.c)).toBe(1);

    // 6) list & runs queries work for org reader (viewer) and report live counts
    const listed = await query<SopPlaybookListResult>(org.orgId, viewer.userId, 'projects.sop_playbook.list', {
      projectId,
    });
    expect(zSopPlaybookListResult.safeParse(listed).success).toBe(true);
    expect(listed.playbooks).toHaveLength(1);
    expect(listed.playbooks[0]?.canManage).toBe(false);
    expect(listed.playbooks[0]?.latestRun?.taskCount).toBe(3);

    const runsRes = await query<SopPlaybookRunsResult>(org.orgId, viewer.userId, 'projects.sop_playbook.runs', {
      playbookId,
    });
    expect(zSopPlaybookRunsResult.safeParse(runsRes).success).toBe(true);
    expect(runsRes.runs).toHaveLength(1);

    // 7) Update SOP note and syncFromSourceNote refreshes steps & revision while preserving matched assignee
    const updatedNote = await exec<{ noteId: string; revision: number }>(org.orgId, owner.userId, 'notes.note.update', {
      noteId: sopNote.noteId,
      revision: sopNote.revision,
      body: [
        '## Chuẩn bị chứng từ',
        '- [ ] Thu thập hóa đơn đầu vào (D-1)',
        '- [ ] Đối chiếu sao kê ngân hàng (D+1)',
        '- [ ] Khóa sổ & gửi báo cáo giám đốc (3 ngày làm việc)',
        '- [ ] Lưu trữ bộ chứng từ tháng (D+4)',
      ].join('\n'),
    });

    const synced = await exec<SopPlaybookMutateResult>(org.orgId, owner.userId, 'projects.sop_playbook.update', {
      playbookId,
      syncFromSourceNote: true,
    });
    expect(synced.playbook.sourceNoteRevision).toBe(updatedNote.revision);
    expect(synced.playbook.steps).toHaveLength(4);
    expect(synced.playbook.steps[0]?.defaultAssigneePositionId).toBe(memberSeatId);

    // 8) Org-wide playbook (projectId: null) spawns a new project when run_now omits targetProjectId
    const orgPlaybook = await exec<SopPlaybookMutateResult>(org.orgId, owner.userId, 'projects.sop_playbook.create', {
      name: 'Onboarding nhân sự chuẩn',
      cadence: 'onboarding',
      steps: [
        { title: 'Cấp tài khoản công ty', relativeWorkingDays: 0, checklistItems: ['Email', 'Ludy'] },
        { title: 'Đánh giá thử việc tuần 1', relativeWorkingDays: 5, checklistItems: [] },
      ],
    });
    const spawned = await exec<SopPlaybookRunNowResult>(org.orgId, owner.userId, 'projects.sop_playbook.run_now', {
      playbookId: orgPlaybook.playbook.id,
      runKey: 'hire-an-2026-05',
      baseDateOn: '2026-05-04',
      projectName: 'Onboarding: Nguyễn Văn An',
    });
    expect(spawned.created).toBe(true);
    expect(spawned.spawnedProject).toBe(true);
    expect(spawned.taskIds).toHaveLength(2);

    // 9) Archive disables playbook, clears nextRunOn, and blocks subsequent run_now with 409 SOP_PLAYBOOK_INACTIVE
    const archived = await exec<SopPlaybookMutateResult>(org.orgId, owner.userId, 'projects.sop_playbook.archive', {
      playbookId,
    });
    expect(archived.playbook.active).toBe(false);
    expect(archived.playbook.nextRunOn).toBeNull();

    await expect(
      exec(org.orgId, owner.userId, 'projects.sop_playbook.run_now', {
        playbookId,
        runKey: '2026-05',
        baseDateOn: '2026-05-28',
      }),
    ).rejects.toMatchObject({ code: 'SOP_PLAYBOOK_INACTIVE', status: 409 });
  });

  it('enforces cross-org RLS, org-wide admin vs plain-member write RLS, private project isolation, private SOP masking, worker ACL, PDPL, and org_purge', async () => {
    const ownerA = await person('owner-a');
    const adminA = await person('admin-a');
    const memberA = await person('member-a');
    const outsiderA = await person('outsider-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Org A Isolation');
    await inviteAndJoin(orgA.orgId, ownerA.userId, adminA, 'admin');
    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');
    await inviteAndJoin(orgA.orgId, ownerA.userId, outsiderA, 'member');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Org B Isolation');

    // 1) Plain member cannot create org-wide playbook (projectId: null) via RPC OR direct SQL RLS
    await expect(
      exec(orgA.orgId, memberA.userId, 'projects.sop_playbook.create', {
        name: 'Member org-wide attempt',
        steps: [{ title: 'Step 1', relativeWorkingDays: 1, checklistItems: [] }],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await withAppClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, memberA.userId, orgA.orgId);
        await c.query('SET LOCAL ROLE ludy_tenant');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.sop_playbook (org_id, project_id, name, steps)
             VALUES ($1, NULL, 'Bypass RLS attempt', '[{"title":"x"}]'::jsonb)`,
            [orgA.orgId],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // Owner succeeds on org-wide playbook
    const orgWide = await exec<SopPlaybookMutateResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.create', {
      name: 'Quy trình bảo mật công ty (contact: pii.test@example.vn)',
      cadence: 'monthly',
      scheduleConfig: { defaultMilestonePrefix: 'Đợt xử lý pii.test@example.vn' },
      nextRunOn: '2026-04-01',
      steps: [
        {
          title: 'Kiểm tra email pii.test@example.vn',
          description: 'Liên hệ pii.test@example.vn để xác nhận',
          relativeWorkingDays: 1,
          checklistItems: ['Gửi xác nhận tới pii.test@example.vn'],
        },
      ],
    });

    // Direct SQL UPDATE & DELETE on org-wide playbook as plain member are blocked by RLS (0 rows affected)
    await withAppClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, memberA.userId, orgA.orgId);
        await c.query('SET LOCAL ROLE ludy_tenant');
        const upd = await c.query(
          `UPDATE ludy_projects.sop_playbook SET name = 'Tampered' WHERE org_id = $1 AND id = $2 RETURNING id`,
          [orgA.orgId, orgWide.playbook.id],
        );
        expect(upd.rowCount).toBe(0);
        const del = await c.query(
          `DELETE FROM ludy_projects.sop_playbook WHERE org_id = $1 AND id = $2 RETURNING id`,
          [orgA.orgId, orgWide.playbook.id],
        );
        expect(del.rowCount).toBe(0);
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // 2) Cross-org RLS isolation: Org B cannot list, inspect runs, or run Org A's playbook
    const orgBList = await query<SopPlaybookListResult>(orgB.orgId, ownerB.userId, 'projects.sop_playbook.list', {});
    expect(orgBList.playbooks).toEqual([]);
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.sop_playbook.runs', { playbookId: orgWide.playbook.id }),
    ).rejects.toMatchObject({ code: 'SOP_PLAYBOOK_NOT_FOUND', status: 404 });

    // 3) Private project isolation + private-project assignee guard
    const { projectId: privateProjectId } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Dự án bí mật M&A',
        visibility: 'private',
      },
    );
    const privatePlaybook = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      ownerA.userId,
      'projects.sop_playbook.create',
      {
        name: 'Checklist M&A bí mật',
        projectId: privateProjectId,
        steps: [{ title: 'Rà soát NDA', relativeWorkingDays: 1, checklistItems: [] }],
      },
    );
    const privateRun = await exec<SopPlaybookRunNowResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.run_now', {
      playbookId: privatePlaybook.playbook.id,
      runKey: 'ma-01',
      baseDateOn: '2026-05-04',
    });
    expect(privateRun.created).toBe(true);

    // Non-member (outsiderA) cannot see the private project's playbook or runs via RPC or SQL
    const outsiderList = await query<SopPlaybookListResult>(orgA.orgId, outsiderA.userId, 'projects.sop_playbook.list', {
      projectId: privateProjectId,
    });
    expect(outsiderList.playbooks).toEqual([]);
    await expect(
      query(orgA.orgId, outsiderA.userId, 'projects.sop_playbook.runs', { playbookId: privatePlaybook.playbook.id }),
    ).rejects.toMatchObject({ code: 'SOP_PLAYBOOK_NOT_FOUND', status: 404 });

    // 4) Private SOP note isolation & audit metadata masking
    const privateSop = await exec<{ noteId: string; revision: number }>(orgA.orgId, ownerA.userId, 'notes.note.create', {
      title: 'Private SOP draft',
      visibility: 'private',
      docKind: 'sop',
      sopStatus: 'draft',
      body: '- [ ] Bước riêng tư 1\n- [ ] Bước riêng tư 2',
    });
    // Another member cannot preview or create a playbook from ownerA's private note
    await expect(
      query(orgA.orgId, memberA.userId, 'projects.sop_playbook.preview_from_note', { noteId: privateSop.noteId }),
    ).rejects.toMatchObject({ status: 404 });

    // Creating an org-wide playbook from a private note takes a one-time snapshot and NEVER persists the private note UUID.
    const orgWideFromPrivate = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      ownerA.userId,
      'projects.sop_playbook.create',
      {
        name: 'Snapshot từ ghi chú riêng tư',
        sourceNoteId: privateSop.noteId,
      },
    );
    expect(orgWideFromPrivate.playbook.sourceNoteId).toBeNull();
    expect(orgWideFromPrivate.playbook.sourceNoteRevision).toBeNull();
    expect(orgWideFromPrivate.playbook.steps).toHaveLength(2);

    // Owner creates and runs private-project playbook from their own private note -> audit_event masks private note ID!
    const fromPrivateNote = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      ownerA.userId,
      'projects.sop_playbook.create',
      {
        name: 'Quy trình từ ghi chú riêng tư',
        sourceNoteId: privateSop.noteId,
        projectId: privateProjectId,
      },
    );
    expect(fromPrivateNote.playbook.sourceNoteId).toBe(privateSop.noteId);
    await exec<SopPlaybookRunNowResult>(orgA.orgId, ownerA.userId, 'projects.sop_playbook.run_now', {
      playbookId: fromPrivateNote.playbook.id,
      runKey: 'priv-01',
      baseDateOn: '2026-05-04',
    });

    const auditRows = await withAdmin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command IN ('projects.sop_playbook.create', 'projects.sop_playbook.run_now')
           AND detail->>'playbookId' = $2`,
        [orgA.orgId, fromPrivateNote.playbook.id],
      ),
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      expect(JSON.stringify(row.detail)).not.toContain(privateSop.noteId);
      expect(row.detail.sourceNote).toBe('private');
    }

    // 4b) Private SOP note existence-oracle & masking regression tests (#10092 P1-2):
    // Add adminA to privateProjectId so adminA can see & manage fromPrivateNote, yet CANNOT read ownerA's privateSop.
    await exec(orgA.orgId, ownerA.userId, 'projects.member.add', {
      projectId: privateProjectId,
      userId: adminA.userId,
    });
    // list({ sourceNoteId: privateSop.noteId }) MUST return [] before touching sop_playbook (no existence oracle).
    const adminOracleList = await query<SopPlaybookListResult>(
      orgA.orgId,
      adminA.userId,
      'projects.sop_playbook.list',
      { sourceNoteId: privateSop.noteId },
    );
    expect(adminOracleList.playbooks).toEqual([]);

    // list({ projectId: privateProjectId }) masks sourceNoteId/sourceNoteRevision to null for adminA.
    const adminPrivateList = await query<SopPlaybookListResult>(
      orgA.orgId,
      adminA.userId,
      'projects.sop_playbook.list',
      { projectId: privateProjectId },
    );
    const adminSeenFromPrivate = adminPrivateList.playbooks.find((p) => p.id === fromPrivateNote.playbook.id);
    expect(adminSeenFromPrivate).toBeDefined();
    expect(adminSeenFromPrivate?.sourceNoteId).toBeNull();
    expect(adminSeenFromPrivate?.sourceNoteRevision).toBeNull();

    // syncFromSourceNote on unreadable private note returns the exact same VALIDATION 422 as source_note_id IS NULL.
    let errOnNullSource: unknown;
    try {
      await exec(orgA.orgId, adminA.userId, 'projects.sop_playbook.update', {
        playbookId: privatePlaybook.playbook.id,
        syncFromSourceNote: true,
      });
    } catch (e) {
      errOnNullSource = e;
    }
    let errOnPrivateSource: unknown;
    try {
      await exec(orgA.orgId, adminA.userId, 'projects.sop_playbook.update', {
        playbookId: fromPrivateNote.playbook.id,
        syncFromSourceNote: true,
      });
    } catch (e) {
      errOnPrivateSource = e;
    }
    expect(errOnNullSource).toMatchObject({ code: 'VALIDATION', status: 422 });
    expect(errOnPrivateSource).toMatchObject({
      code: (errOnNullSource as { code: string }).code,
      status: (errOnNullSource as { status: number }).status,
      message: (errOnNullSource as { message: string }).message,
    });

    // update() and archive() by adminA mask sourceNoteId/sourceNoteRevision to null in returned view.
    const adminUpdated = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      adminA.userId,
      'projects.sop_playbook.update',
      {
        playbookId: fromPrivateNote.playbook.id,
        name: 'Quy trình từ ghi chú riêng tư (đã cập nhật)',
      },
    );
    expect(adminUpdated.playbook.sourceNoteId).toBeNull();
    expect(adminUpdated.playbook.sourceNoteRevision).toBeNull();

    const adminArchived = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      adminA.userId,
      'projects.sop_playbook.archive',
      { playbookId: fromPrivateNote.playbook.id },
    );
    expect(adminArchived.playbook.sourceNoteId).toBeNull();
    expect(adminArchived.playbook.sourceNoteRevision).toBeNull();

    // 4c) Offboarding export snapshot masks private source_note_id/source_note_revision while preserving org-visible note links.
    const orgVisibleSop = await exec<{ noteId: string; revision: number }>(
      orgA.orgId,
      ownerA.userId,
      'notes.note.create',
      {
        title: 'Org-visible SOP',
        visibility: 'org',
        docKind: 'sop',
        sopStatus: 'active',
        body: '- [ ] Bước công khai 1',
      },
    );
    const fromOrgNote = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      ownerA.userId,
      'projects.sop_playbook.create',
      {
        name: 'Quy trình từ ghi chú công khai',
        sourceNoteId: orgVisibleSop.noteId,
      },
    );
    const exportedPlaybooks: Array<{
      id: string;
      source_note_id: string | null;
      source_note_revision: number | null;
    }> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.sop_playbook' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (batch) => {
        for (const line of (batch as { lines: string[] }).lines) {
          exportedPlaybooks.push(
            JSON.parse(line) as {
              id: string;
              source_note_id: string | null;
              source_note_revision: number | null;
            },
          );
        }
      },
    );
    const exportedPrivate = exportedPlaybooks.find((p) => p.id === fromPrivateNote.playbook.id);
    expect(exportedPrivate).toBeDefined();
    expect(exportedPrivate?.source_note_id).toBeNull();
    expect(exportedPrivate?.source_note_revision).toBeNull();
    const exportedOrg = exportedPlaybooks.find((p) => p.id === fromOrgNote.playbook.id);
    expect(exportedOrg?.source_note_id).toBe(orgVisibleSop.noteId);
    expect(exportedOrg?.source_note_revision).toBe(orgVisibleSop.revision);

    // 4d) Non-template trigger runs AFTER INSERT as SECURITY INVOKER (#10092 P1-1):
    // Cross-org / unauthorized user inserting against a template project hits RLS 42501 BEFORE non-template probe;
    // authorized owner inserting against their own template project hits 23514 (SOP_PLAYBOOK_TEMPLATE_PROJECT_FORBIDDEN).
    const { projectId: templateProjectId } = await exec<{ projectId: string }>(
      orgA.orgId,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Template Project Guard Test',
      },
    );
    await withAdmin((c) =>
      c.query(`UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`, [
        orgA.orgId,
        templateProjectId,
      ]),
    );
    await withAppClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, ownerB.userId, orgB.orgId);
        await c.query('SET LOCAL ROLE ludy_tenant');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.sop_playbook (org_id, project_id, name, steps)
             VALUES ($1, $2, 'Cross-org template probe', '[{"title":"x"}]'::jsonb)`,
            [orgA.orgId, templateProjectId],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK');
      }
    });
    await withAppClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, ownerA.userId, orgA.orgId);
        await c.query('SET LOCAL ROLE ludy_tenant');
        await expect(
          c.query(
            `INSERT INTO ludy_projects.sop_playbook (org_id, project_id, name, steps)
             VALUES ($1, $2, 'Owner template check', '[{"title":"x"}]'::jsonb)`,
            [orgA.orgId, templateProjectId],
          ),
        ).rejects.toMatchObject({ code: '23514' });
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // 5) Worker-only SQL helper ludy_projects.sop_playbooks_due(p_limit):
    //    ludy_app is refused 42501; ludy_worker returns due active playbooks only.
    await withAppClient(async (c) => {
      await expect(c.query(`SELECT * FROM ludy_projects.sop_playbooks_due(10)`)).rejects.toMatchObject({
        code: '42501',
      });
    });

    const futurePlaybook = await exec<SopPlaybookMutateResult>(
      orgA.orgId,
      ownerA.userId,
      'projects.sop_playbook.create',
      {
        name: 'Future playbook',
        cadence: 'monthly',
        nextRunOn: '2099-12-31',
        steps: [{ title: 'Future step', relativeWorkingDays: 1, checklistItems: [] }],
      },
    );

    const dueRows = await workerPool.query<{ org_id: string; playbook_id: string; cadence: string }>(
      `SELECT org_id, playbook_id, cadence FROM ludy_projects.sop_playbooks_due(50)`,
    );
    const dueIds = dueRows.rows.map((r) => r.playbook_id);
    expect(dueIds).toContain(orgWide.playbook.id);
    expect(dueIds).not.toContain(futurePlaybook.playbook.id);

    // 6) System worker actor can run_now; wrong system component or ad-hoc targetProjectId is rejected 403
    await expect(
      workerRt.execute(
        'projects.sop_playbook.run_now',
        { playbookId: orgWide.playbook.id, runKey: 'sys-bad', baseDateOn: '2026-05-04' },
        { actor: { type: 'system', component: 'worker:other' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      workerRt.execute(
        'projects.sop_playbook.run_now',
        {
          playbookId: orgWide.playbook.id,
          runKey: 'sys-adhoc-target',
          baseDateOn: '2026-05-04',
          targetProjectId: privateProjectId,
        },
        {
          actor: { type: 'system', component: 'worker:projects-sop-playbook' },
          orgId: orgA.orgId,
          idempotencyKey: randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const sysRun = await workerRt.execute<SopPlaybookRunNowResult>(
      'projects.sop_playbook.run_now',
      { playbookId: orgWide.playbook.id, runKey: 'sys:pii.test@example.vn', baseDateOn: '2026-05-04' },
      {
        actor: { type: 'system', component: 'worker:projects-sop-playbook' },
        orgId: orgA.orgId,
        idempotencyKey: randomUUID(),
      },
    );
    expect(sysRun.created).toBe(true);
    expect(sysRun.spawnedProject).toBe(true);

    // Audit detail & system task source_ref must never record raw run_key free text
    const sysAuditAndTask = await withAdmin(async (c) => {
      const audits = await c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.sop_playbook.run_now' AND outcome = 'ok'
          ORDER BY occurred_at DESC LIMIT 5`,
        [orgA.orgId],
      );
      const tasks = await c.query<{ source_ref: unknown }>(
        `SELECT source_ref FROM ludy_kernel.task
          WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA.orgId, sysRun.taskIds],
      );
      return { audits: audits.rows, tasks: tasks.rows };
    });
    expect(JSON.stringify(sysAuditAndTask.audits)).not.toContain('pii.test@example.vn');
    expect(JSON.stringify(sysAuditAndTask.tasks)).not.toContain('pii.test@example.vn');

    // 7) PDPL find & erase on sop_playbook (name, steps, schedule_config) and sop_playbook_run.run_key
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: 'pii.test@example.vn' },
      { actor: asUser(ownerA.userId), orgId: orgA.orgId },
    );
    const matchedColumns = found.matches.map((m) => m.column);
    expect(matchedColumns).toContain('ludy_projects.sop_playbook.name');
    expect(matchedColumns).toContain('ludy_projects.sop_playbook.steps');
    expect(matchedColumns).toContain('ludy_projects.sop_playbook.schedule_config');
    expect(matchedColumns).toContain('ludy_projects.sop_playbook_run.run_key');

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'pii.test@example.vn' },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const erasedCols = Object.fromEntries(
      erased.erased
        .filter((e) => e.column.startsWith('ludy_projects.sop_playbook'))
        .map((e) => [e.column, e.rows]),
    );
    expect(erasedCols).toEqual({
      'ludy_projects.sop_playbook.name': 1,
      'ludy_projects.sop_playbook.steps': 1,
      'ludy_projects.sop_playbook.schedule_config': 1,
      'ludy_projects.sop_playbook_run.run_key': 1,
    });

    const afterErase = await withAdmin(async (c) => {
      const pb = await c.query<{ name: string; steps: unknown; schedule_config: unknown }>(
        `SELECT name, steps, schedule_config FROM ludy_projects.sop_playbook WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, orgWide.playbook.id],
      );
      const run = await c.query<{ run_key: string }>(
        `SELECT run_key FROM ludy_projects.sop_playbook_run WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, sysRun.run.id],
      );
      return { pb: pb.rows[0], run: run.rows[0] };
    });
    expect(afterErase.pb?.name).not.toContain('pii.test@example.vn');
    expect(JSON.stringify(afterErase.pb?.steps)).not.toContain('pii.test@example.vn');
    expect(JSON.stringify(afterErase.pb?.schedule_config)).not.toContain('pii.test@example.vn');
    expect(afterErase.run?.run_key).toBe(`[đã xóa]:${sysRun.run.id}`);

    // Arbitrary run_key mutation remains blocked by sop_playbook_run_immutable_guard (42501)
    await withAppClient(async (c) => {
      await c.query('BEGIN');
      try {
        await enterUser(c, ownerA.userId, orgA.orgId);
        await c.query('SET LOCAL ROLE ludy_tenant');
        await expect(
          c.query(
            `UPDATE ludy_projects.sop_playbook_run SET run_key = 'tampered-key' WHERE org_id = $1 AND id = $2`,
            [orgA.orgId, sysRun.run.id],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await c.query('ROLLBACK');
      }
    });

    // 8) ludy_kernel.org_purge cleanly deletes sop_playbook_run and sop_playbook (including NULL project_id)
    const dayMs = 86_400_000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA.orgId]);
        await c.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                  ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
          [
            orgA.orgId,
            new Date(Date.now() - 36 * dayMs),
            ownerA.userId,
            randomUUID(),
            '0'.repeat(64),
            new Date(Date.now() - 31 * dayMs),
            randomUUID(),
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgA.orgId]);
      const purgeRes = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      expect(purgeRes.rows[0]?.counts.deleted['ludy_projects.sop_playbook_run']).toBeGreaterThanOrEqual(2);
      expect(purgeRes.rows[0]?.counts.deleted['ludy_projects.sop_playbook']).toBeGreaterThanOrEqual(4);
      const leftPlaybooks = await wc.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_projects.sop_playbook WHERE org_id = $1`,
        [orgA.orgId],
      );
      const leftRuns = await wc.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM ludy_projects.sop_playbook_run WHERE org_id = $1`,
        [orgA.orgId],
      );
      expect(Number(leftPlaybooks.rows[0]?.c)).toBe(0);
      expect(Number(leftRuns.rows[0]?.c)).toBe(0);
      // Roll back the direct SQL org_purge test transaction so the deferred tenant_close_requires_purge
      // constraint (which requires the full kernel.org.purge audit wrapper on commit) stays clean.
      await wc.query('ROLLBACK');
    } finally {
      wc.release();
    }
  });
});
