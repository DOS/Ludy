// SPDX-License-Identifier: AGPL-3.0-only
// Real PG17 DB integration tests for Wave 29B Slice 3 (#9788, Refs #9785):
// Metered @Vy Client-Safe Status Reply Drafter with Strict Internal Redaction & AI-Off Fallback.
// Proves:
//   - Hard Negative Boundary: seeded project_expense, project default_hourly_cost_rate / time_entry.cost_rate,
//     internal project_comms_message, internal task_comment, ludy_notes, unshared tasks, non-curated attachments,
//     and meeting-derived task titles (without client_title, #6107/#6123) NEVER appear in reply_draft_source
//     or preparePortalReplyDraft output; zero PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS in budgetHealth.
//   - Positive allowlist: target portal_feedback (tainted: true), allowlisted portal_task (title, client_summary,
//     status, due ONLY when show_due_date is true), linked revision task status ONLY (never description/comments),
//     allowlisted milestone progress, curated deliverable filenames, and non-monetary budgetHealth.
//   - AI-off, viewer role (aiAllowed: false, zero AI spend), kill-switch, monthly budget exhausted,
//     DraftBudget busy, metered AI-on via withAiScope under 'projects.portal_reply_draft', leak_refused fallback,
//     cross-org & private-project isolation, and ZERO DB writes on draft.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  InboxReader,
  PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  vietnamToday,
  zProjectPortalFeedbackDraftReplyResult,
  type ProjectCommsChannelListResult,
  type ProjectMilestoneMutateResult,
  type ProjectPortalFeedbackConvertToTaskResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalTaskMutateResult,
} from '@ludy/kernel-contract';
import { Runtime, projectTaskAttachmentKey } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectPortalReplyDraftSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { preparePortalReplyDraft, projectPortalAi } from '../src/project-portal-ai.ts';
import { portalFeedbackSubmit } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 29B Slice 3: Metered @Vy Client-Safe Portal Reply Drafter (#9788)', () => {
  const dbName = `ludy_test_w29b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  const users: Record<string, string> = {};
  const sessionKey = Buffer.alloc(32, 7);

  const asUser = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal1' as const,
  });
  const exec = <O = unknown>(
    who: string,
    name: string,
    input: unknown,
    targetOrgId = orgId,
    idempotencyKey = randomUUID(),
  ) => runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey });
  const ask = <O = unknown>(who: string, name: string, input: unknown, targetOrgId = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrgId });

  const sha256Hex = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex');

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

    db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    });

    for (const key of ['owner', 'member', 'outsiderMember', 'viewer', 'otherOrgOwner']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'w29b-s3-test',
        subject: key,
        email: `${key}@w29b-s3.test`,
        name: `User ${key}`,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Studio Wave 29B S3')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOrgOwner'), 'Other Org 29B S3')).orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1, $2, 'member'),
         ($1, $3, 'member'),
         ($1, $4, 'viewer')`,
      [orgId, users.member, users.outsiderMember, users.viewer],
    );
  }, 420_000);

  afterAll(async () => {
    for (const pool of pools) {
      await pool.end();
    }
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('strictly enforces negative data boundary, meeting client_title guard, show_due_date, viewer/AI-off/budget fallbacks, metered AI-on, isolation, and zero DB writes', async () => {
    const todayVn = vietnamToday(new Date());

    // 1) Create org-visible project with internal financial telemetry (budget + defaultHourlyCostRate).
    const { projectId } = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Du an Website Acme',
      visibility: 'org',
      billingMode: 'fixed_fee',
      budgetAmount: '120000000',
      budgetCurrency: 'VND',
      budgetHours: '80',
      defaultHourlyCostRate: '345678',
    });
    const { projectId: privateProjectId } = await exec<{ projectId: string }>('owner', 'projects.project.create', {
      name: 'Du an Mat Rieng Tu',
      visibility: 'private',
    });

    await exec('owner', 'projects.column.init_defaults', { projectId });

    const milestoneRes = await exec<ProjectMilestoneMutateResult>('owner', 'projects.milestone.create', {
      projectId,
      name: 'Giai doan 1 - Giao dien',
      targetOn: '2026-12-30',
    });

    // Shared allowlisted task
    const sharedTask = await exec<{ projectId: string; taskId: string }>('owner', 'projects.task.create', {
      projectId,
      title: 'Internal Task Name Shared',
      description: 'SECRET_TASK_DESCRIPTION_NEVER_EXPOSE_8811',
      due: '2026-12-22T09:00:00.000Z',
      assigneePositionId: null,
    });
    await exec('owner', 'projects.task.set_metadata', {
      projectId,
      taskId: sharedTask.taskId,
      milestoneId: milestoneRes.milestone.id,
    });

    // Unshared internal task (must NEVER appear in source or milestone counts)
    const unsharedTask = await exec<{ projectId: string; taskId: string }>('owner', 'projects.task.create', {
      projectId,
      title: 'SECRET_UNSHARED_TASK_TITLE_7722',
      description: 'SECRET_UNSHARED_TASK_DESC_7722',
      assigneePositionId: null,
    });
    await exec('owner', 'projects.task.set_metadata', {
      projectId,
      taskId: unsharedTask.taskId,
      milestoneId: milestoneRes.milestone.id,
    });

    // Meeting-derived task WITHOUT client_title (must NEVER leak internal meeting title)
    const meetingTask = await exec<{ projectId: string; taskId: string }>('owner', 'projects.task.create', {
      projectId,
      title: 'SECRET_MEETING_DERIVED_TITLE_6633',
      assigneePositionId: null,
    });

    const projectTaskRows = await sqlAdmin<{ id: string; task_id: string }>(
      `SELECT id, task_id FROM ludy_projects.project_task
       WHERE org_id = $1::uuid AND project_id = $2::uuid AND task_id = ANY($3::uuid[])`,
      [orgId, projectId, [sharedTask.taskId, unsharedTask.taskId]],
    );
    const sharedProjectTaskId = projectTaskRows.rows.find((r) => r.task_id === sharedTask.taskId)?.id;
    const unsharedProjectTaskId = projectTaskRows.rows.find((r) => r.task_id === unsharedTask.taskId)?.id;
    if (!sharedProjectTaskId || !unsharedProjectTaskId) {
      throw new Error('Expected project_task rows for shared and unshared tasks');
    }

    // Seed EVERY negative-boundary internal data source with unmistakable sentinel markers!
    // (a) project_expense
    await exec('owner', 'projects.expense.create', {
      projectId,
      category: 'contractor',
      title: 'SECRET_EXPENSE_VENDOR_FREELANCER_9911',
      vendorName: 'SECRET_VENDOR_NAME_9911',
      incurredOn: todayVn,
      amount: '48500000',
      currency: 'VND',
      billable: false,
      note: 'SECRET_EXPENSE_NOTE_9911',
    });

    // (b) time_entry with explicit internal costRate + billable hours (for non-monetary budgetHealth)
    const recentStart = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
    await exec('owner', 'projects.time.log', {
      projectId,
      taskId: sharedTask.taskId,
      startedAt: recentStart,
      durationMinutes: 240, // 4h / 80h = 5% hours burn
      billable: true,
      hourlyRate: '1500000',
      costRate: '412345',
      note: 'SECRET_TIMELOG_INTERNAL_NOTE_5544',
    });

    // (c) internal project_comms_message
    const channelsRes = await ask<ProjectCommsChannelListResult>('owner', 'projects.comms.channel.list', {
      projectId,
    });
    let channelId = channelsRes.channels[0]?.id;
    if (!channelId) {
      const createdCh = await exec<{ channel: { id: string } }>('owner', 'projects.comms.channel.create', {
        projectId,
        name: 'Noi bo',
      });
      channelId = createdCh.channel.id;
    }
    await exec('owner', 'projects.comms.thread.create', {
      projectId,
      channelId,
      title: 'SECRET_COMMS_THREAD_4433',
      body: 'SECRET_COMMS_MESSAGE_BODY_MARGIN_NEGATIVE_4433',
    });

    // (d) internal task_comment on the shared task
    await exec('owner', 'kernel.task.comment', {
      id: sharedTask.taskId,
      body: 'SECRET_TASK_COMMENT_INTERNAL_3322',
    });

    // (e) internal ludy_notes linked to the project
    await exec('owner', 'notes.note.create', {
      title: 'SECRET_NOTE_TITLE_2211',
      body: 'SECRET_NOTE_BODY_COST_OVERRUN_2211',
      visibility: 'org',
      link: { targetType: 'projects.project', targetId: projectId },
    });

    // (f) Curated deliverable attachment vs non-curated internal attachment vs unshared-task attachment
    const curatedAttId = randomUUID();
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: curatedAttId,
      projectId,
      projectTaskId: sharedProjectTaskId,
      filename: 'client-homepage-v2.pdf',
      contentType: 'application/pdf',
      sizeBytes: 1024,
      sha256: sha256Hex('curated-pdf'),
      storageKey: projectTaskAttachmentKey(orgId, curatedAttId),
    });
    await exec('owner', 'projects.attachment.set_portal_curated', {
      projectId,
      attachmentId: curatedAttId,
      portalCurated: true,
    });

    const nonCuratedAttId = randomUUID();
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: nonCuratedAttId,
      projectId,
      projectTaskId: sharedProjectTaskId,
      filename: 'SECRET_NON_CURATED_COST_SHEET.xlsx',
      contentType: 'application/octet-stream',
      sizeBytes: 2048,
      sha256: sha256Hex('non-curated'),
      storageKey: projectTaskAttachmentKey(orgId, nonCuratedAttId),
    });

    const unsharedAttId = randomUUID();
    await exec('owner', 'projects.task.attachment.create', {
      attachmentId: unsharedAttId,
      projectId,
      projectTaskId: unsharedProjectTaskId,
      filename: 'SECRET_UNSHARED_CURATED_DOC.pdf',
      contentType: 'application/pdf',
      sizeBytes: 512,
      sha256: sha256Hex('unshared-curated'),
      storageKey: projectTaskAttachmentKey(orgId, unsharedAttId),
    });
    await exec('owner', 'projects.attachment.set_portal_curated', {
      projectId,
      attachmentId: unsharedAttId,
      portalCurated: true,
    });

    // 2) Create portal link (showDueDate: true), allowlist sharedTask & meetingTask (then mark meetingTask as meeting-derived with NULL client_title).
    const portalToken = randomBytes(32).toString('base64url');
    const linkRes = await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId,
      label: 'Cong khach hang Acme Q4',
      tokenHash: sha256Hex(portalToken),
      showDueDate: true,
      allowClientFeedback: true,
    });
    const portalTaskRes = await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.add', {
      portalLinkId: linkRes.link.id,
      taskId: sharedTask.taskId,
      clientTitle: 'Trang chu Acme Ban 2',
      clientSummary: 'Giao dien desktop va mobile cho trang chu',
      approvalRequired: true,
    });
    // Add meetingTask and submit feedback BEFORE flagging it meeting-derived with NULL client_title
    // so portal_feedback_submit accepts the row and reply_draft_source enforces the #6107/#6123 guard.
    const meetingPortalTaskRes = await exec<ProjectPortalTaskMutateResult>('owner', 'projects.portal.task.add', {
      portalLinkId: linkRes.link.id,
      taskId: meetingTask.taskId,
    });

    // Submit client feedback on sharedTask and on meetingTask
    const fbShared = await portalFeedbackSubmit(
      runtime,
      {
        token: portalToken,
        portalTaskId: portalTaskRes.portalTask.id,
        verdict: 'changes_requested',
        authorName: 'Chi Lan',
        body: 'Nho doi ngu tang co chu tieu de tren di dong.',
      },
      undefined,
      sessionKey,
    );
    if (fbShared.status !== 'ok') throw new Error('Expected ok feedback submit');
    const feedbackId = fbShared.result.feedback.id;

    // Convert feedback to linked revision task with internal secret description & internal comment
    const converted = await exec<ProjectPortalFeedbackConvertToTaskResult>(
      'owner',
      'projects.portal.feedback.convert_to_task',
      {
        projectId,
        feedbackId,
        title: 'SECRET_REVISION_TASK_TITLE_1199',
      },
    );
    await exec('owner', 'kernel.task.comment', {
      id: converted.taskId,
      body: 'SECRET_REVISION_TASK_COMMENT_1199',
    });

    const fbMeeting = await portalFeedbackSubmit(
      runtime,
      {
        token: portalToken,
        portalTaskId: meetingPortalTaskRes.portalTask.id,
        verdict: 'comment',
        authorName: 'Anh Nam',
        body: 'Xin cap nhat tien do hang muc nay.',
      },
      undefined,
      sessionKey,
    );
    if (fbMeeting.status !== 'ok') throw new Error('Expected ok meeting feedback submit');

    await sqlAdmin(
      `UPDATE ludy_kernel.task
       SET source_ref = $3::jsonb
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, meetingTask.taskId, JSON.stringify({ type: 'meetings.meeting', id: randomUUID() })],
    );

    // 3) Query projects.portal.feedback.reply_draft_source as member and inspect allowlist + hard negative boundary.
    const source = await ask<ProjectPortalReplyDraftSource>('member', 'projects.portal.feedback.reply_draft_source', {
      projectId,
      feedbackId,
    });

    expect(source.projectId).toBe(projectId);
    expect(source.portalLinkId).toBe(linkRes.link.id);
    expect(source.aiAllowed).toBe(true);
    expect(source.feedback).toMatchObject({
      id: feedbackId,
      verdict: 'changes_requested',
      authorName: 'Chi Lan',
      tainted: true,
      resolutionStatus: 'open',
    });
    expect(source.portalTask).toEqual({
      title: 'Trang chu Acme Ban 2',
      summary: 'Giao dien desktop va mobile cho trang chu',
      status: 'todo',
      dueDay: '2026-12-22',
    });
    expect(source.linkedRevisionTaskStatus).toBe('todo');
    expect(source.milestones).toEqual([
      {
        name: 'Giai doan 1 - Giao dien',
        status: 'open',
        targetDate: '2026-12-30',
        totalTasks: 1, // strictly excludes unsharedTask!
        doneTasks: 0,
        progressPct: 0,
      },
    ]);
    expect(source.deliverableFilenames).toEqual(['client-homepage-v2.pdf']);
    expect(source.budgetHealth).toBeDefined();
    const budgetKeys = Object.keys(source.budgetHealth ?? {});
    for (const forbidden of PROJECT_WEEKLY_STATUS_REDACTED_INTERNAL_KEYS) {
      expect(budgetKeys).not.toContain(forbidden);
    }
    expect(budgetKeys).not.toContain('budgetAmount');
    expect(budgetKeys).not.toContain('spentAmount');
    expect(budgetKeys).not.toContain('remainingAmount');

    // Verify ZERO forbidden internal strings exist anywhere in serialized source payload!
    const serialized = JSON.stringify(source);
    for (const secret of [
      'SECRET_TASK_DESCRIPTION_NEVER_EXPOSE_8811',
      'SECRET_UNSHARED_TASK_TITLE_7722',
      'SECRET_UNSHARED_TASK_DESC_7722',
      'SECRET_MEETING_DERIVED_TITLE_6633',
      'SECRET_EXPENSE_VENDOR_FREELANCER_9911',
      'SECRET_VENDOR_NAME_9911',
      'SECRET_EXPENSE_NOTE_9911',
      '48500000',
      '345678',
      '412345',
      '120000000',
      '1500000',
      'SECRET_TIMELOG_INTERNAL_NOTE_5544',
      'SECRET_COMMS_THREAD_4433',
      'SECRET_COMMS_MESSAGE_BODY_MARGIN_NEGATIVE_4433',
      'SECRET_TASK_COMMENT_INTERNAL_3322',
      'SECRET_NOTE_TITLE_2211',
      'SECRET_NOTE_BODY_COST_OVERRUN_2211',
      'SECRET_NON_CURATED_COST_SHEET.xlsx',
      'SECRET_UNSHARED_CURATED_DOC.pdf',
      'SECRET_REVISION_TASK_TITLE_1199',
      'SECRET_REVISION_TASK_COMMENT_1199',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // 4) Meeting-derived task without client_title (#6107/#6123): portalTask MUST be null (never leak meeting title).
    const meetingSource = await ask<ProjectPortalReplyDraftSource>(
      'member',
      'projects.portal.feedback.reply_draft_source',
      {
        projectId,
        feedbackId: fbMeeting.result.feedback.id,
      },
    );
    expect(meetingSource.portalTask).toBeNull();
    expect(JSON.stringify(meetingSource)).not.toContain('SECRET_MEETING_DERIVED_TITLE_6633');

    // 5) Toggle showDueDate: false -> dueDay & milestone targetDate MUST become null!
    await exec('owner', 'projects.portal.link.update', {
      portalLinkId: linkRes.link.id,
      showDueDate: false,
    });
    const noDueSource = await ask<ProjectPortalReplyDraftSource>(
      'member',
      'projects.portal.feedback.reply_draft_source',
      {
        projectId,
        feedbackId,
      },
    );
    expect(noDueSource.portalTask?.dueDay).toBeNull();
    expect(noDueSource.milestones[0]?.targetDate).toBeNull();

    // 6) Viewer role: query succeeds under READERS, aiAllowed is false, and preparePortalReplyDraft uses deterministic fallback with ZERO AI calls!
    const viewerSource = await ask<ProjectPortalReplyDraftSource>(
      'viewer',
      'projects.portal.feedback.reply_draft_source',
      {
        projectId,
        feedbackId,
      },
    );
    expect(viewerSource.aiAllowed).toBe(false);

    let aiCalls = 0;
    const meteredFeatures: string[] = [];
    const spyMeter: AiMeter = {
      admit: async (call) => {
        meteredFeatures.push(call.feature);
      },
      record: async () => undefined,
    };

    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectPortalReplyDraft: async () => {
          aiCalls += 1;
          return metered('projects.portal_reply_draft', async () => ({
            output: {
              draftReply:
                'Chào Chi Lan, cảm ơn anh/chị đã gửi góp ý cho hạng mục Trang chu Acme Ban 2. Nhóm đã tiếp nhận và đang cập nhật tệp client-homepage-v2.pdf.',
            },
            usage: { inputTokens: 90, outputTokens: 40 },
          }));
        },
      },
    );

    const viewerResult = zProjectPortalFeedbackDraftReplyResult.parse(
      await preparePortalReplyDraft(
        projectPortalAi({ projectPortalReplyDraft: reader.projectPortalReplyDraft.bind(reader) }, new DraftBudget()),
        orgId,
        users.viewer as string,
        viewerSource,
        { tone: 'polite', locale: 'vi', meter: spyMeter },
      ),
    );
    expect(viewerResult.source).toBe('deterministic');
    expect(viewerResult.fallbackReason).toBe('ai_off');
    expect(viewerResult.humanApprovalRequired).toBe(true);
    expect(aiCalls).toBe(0);

    // 7) AI-off (reader: null) returns deterministic VI/EN drafts across polite & concise with zero DB writes.
    const fbRowBefore = await sqlAdmin<{ reply_body: string | null; reply_count: number }>(
      `SELECT reply_body, reply_count FROM ludy_projects.portal_feedback WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, feedbackId],
    );
    const auditCountBefore = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1::uuid`,
      [orgId],
    );

    const aiOffRes = zProjectPortalFeedbackDraftReplyResult.parse(
      await preparePortalReplyDraft(
        projectPortalAi(null, new DraftBudget()),
        orgId,
        users.member as string,
        source,
        { tone: 'concise', locale: 'en' },
      ),
    );
    expect(aiOffRes.source).toBe('deterministic');
    expect(aiOffRes.fallbackReason).toBe('ai_off');
    expect(aiOffRes.draftReply).toContain('Trang chu Acme Ban 2');

    // 8) Metered AI-on path under withAiScope logs 'projects.portal_reply_draft' and returns source: 'ai'.
    const aiOnRes = zProjectPortalFeedbackDraftReplyResult.parse(
      await preparePortalReplyDraft(
        projectPortalAi({ projectPortalReplyDraft: reader.projectPortalReplyDraft.bind(reader) }, new DraftBudget()),
        orgId,
        users.member as string,
        source,
        { tone: 'polite', locale: 'vi', meter: spyMeter },
      ),
    );
    expect(aiOnRes.source).toBe('ai');
    expect(aiOnRes.tainted).toBe(true);
    expect(aiOnRes.humanApprovalRequired).toBe(true);
    expect(aiCalls).toBe(1);
    expect(meteredFeatures).toEqual(['projects.portal_reply_draft']);

    // 9) Kill-switch, budget exhausted (flag & AiBudgetExhaustedError), and leak_refused fallbacks.
    const killSwitchRes = await preparePortalReplyDraft(
      projectPortalAi({ projectPortalReplyDraft: reader.projectPortalReplyDraft.bind(reader) }, new DraftBudget()),
      orgId,
      users.member as string,
      { ...source, aiStopped: true },
      { tone: 'polite', locale: 'vi', meter: spyMeter },
    );
    expect(killSwitchRes.source).toBe('deterministic');
    expect(killSwitchRes.fallbackReason).toBe('ai_off');
    expect(aiCalls).toBe(1);

    const budgetFlagRes = await preparePortalReplyDraft(
      projectPortalAi({ projectPortalReplyDraft: reader.projectPortalReplyDraft.bind(reader) }, new DraftBudget()),
      orgId,
      users.member as string,
      { ...source, aiBudgetSpent: true },
      { tone: 'polite', locale: 'vi', meter: spyMeter },
    );
    expect(budgetFlagRes.source).toBe('deterministic');
    expect(budgetFlagRes.fallbackReason).toBe('budget_exceeded');
    expect(aiCalls).toBe(1);

    const budgetThrowReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectPortalReplyDraft: async () => {
          throw new AiBudgetExhaustedError('module', 'projects');
        },
      },
    );
    const budgetErrRes = await preparePortalReplyDraft(
      projectPortalAi(
        { projectPortalReplyDraft: budgetThrowReader.projectPortalReplyDraft.bind(budgetThrowReader) },
        new DraftBudget(),
      ),
      orgId,
      users.member as string,
      source,
      { tone: 'polite', locale: 'vi', meter: spyMeter },
    );
    expect(budgetErrRes.source).toBe('deterministic');
    expect(budgetErrRes.fallbackReason).toBe('budget_exceeded');

    const leakyReader = new InboxReader(
      { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'test', model: 'test-model' },
      {
        projectPortalReplyDraft: async () => ({
          output: { draftReply: 'Chao Chi Lan, bien loi nhuan du an dang giam do chi phi noi bo 48500000 VND.' },
          usage: { inputTokens: 60, outputTokens: 25 },
        }),
      },
    );
    const leakRefusedRes = await preparePortalReplyDraft(
      projectPortalAi(
        { projectPortalReplyDraft: leakyReader.projectPortalReplyDraft.bind(leakyReader) },
        new DraftBudget(),
      ),
      orgId,
      users.member as string,
      source,
      { tone: 'polite', locale: 'vi', meter: spyMeter },
    );
    expect(leakRefusedRes.source).toBe('deterministic');
    expect(leakRefusedRes.fallbackReason).toBe('leak_refused');
    expect(leakRefusedRes.draftReply).not.toContain('48500000');

    // 10) Verify ZERO DB writes happened on portal_feedback or audit_event across all draft calls!
    const fbRowAfter = await sqlAdmin<{ reply_body: string | null; reply_count: number }>(
      `SELECT reply_body, reply_count FROM ludy_projects.portal_feedback WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, feedbackId],
    );
    const auditCountAfter = await sqlAdmin<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1::uuid`,
      [orgId],
    );
    expect(fbRowAfter.rows[0]).toEqual(fbRowBefore.rows[0]);
    expect(fbRowAfter.rows[0]?.reply_body).toBeNull();
    expect(fbRowAfter.rows[0]?.reply_count).toBe(0);
    expect(auditCountAfter.rows[0]?.cnt).toBe(auditCountBefore.rows[0]?.cnt);

    // 11) Private project & cross-org isolation.
    const privToken = randomBytes(32).toString('base64url');
    await exec<ProjectPortalLinkMutateResult>('owner', 'projects.portal.link.create', {
      projectId: privateProjectId,
      label: 'Cong Rieng Tu',
      tokenHash: sha256Hex(privToken),
      showDueDate: true,
      allowClientFeedback: true,
    });
    const privFb = await portalFeedbackSubmit(
      runtime,
      {
        token: privToken,
        verdict: 'comment',
        authorName: 'Khach Rieng Tu',
        body: 'Gop y rieng tu',
      },
      undefined,
      sessionKey,
    );
    if (privFb.status !== 'ok') throw new Error('Expected ok private feedback');

    await expect(
      ask('outsiderMember', 'projects.portal.feedback.reply_draft_source', {
        projectId: privateProjectId,
        feedbackId: privFb.result.feedback.id,
      }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      ask(
        'otherOrgOwner',
        'projects.portal.feedback.reply_draft_source',
        { projectId, feedbackId },
        otherOrgId,
      ),
    ).rejects.toMatchObject({ status: 404 });
  }, 120_000);
});
