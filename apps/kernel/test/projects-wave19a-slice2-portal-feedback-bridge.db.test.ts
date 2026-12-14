// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 tests for Wave 19A Slice 2 (#8702, Refs #8697):
// Client Portal Feedback -> Project Comms & Revision Task 1-Click Bridge.
// Verifies zero-setup share_to_comms, existing-thread share_to_comms, convert_to_task (tainted = true,
// taskKey allocation, high priority default for changes_requested), viewer 403, archived 409,
// cross-org / private-project / cross-project 404 isolation, and zero PII in idempotency_key & audit_event.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  type ProjectCommsChannelMutateResult,
  type ProjectCommsThreadCreateResult,
  type ProjectCommsThreadGetResult,
  type ProjectPortalFeedbackConvertToTaskResult,
  type ProjectPortalFeedbackShareToCommsResult,
  type ProjectPortalLinkMutateResult,
  type ProjectPortalTaskMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { portalFeedbackSubmit } from '../src/projects-portal.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 19A Slice 2: Portal Feedback -> Comms & Revision Task Bridge (#8702)', () => {
  const dbName = `ludy_test_w19a_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let projectId = '';
  let secondProjectId = '';
  let privateProjectId = '';
  let archivedProjectId = '';
  let otherOrgProjectId = '';
  let deliverableTaskId = '';
  let changesFeedbackId = '';
  let approvedFeedbackId = '';
  let secondProjectFeedbackId = '';
  let privateFeedbackId = '';
  let archivedFeedbackId = '';
  const users: Record<string, string> = {};
  const sessionKey = Buffer.alloc(32, 7);

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, targetOrgId = orgId, idempotencyKey = randomUUID()) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey });
  const ask = <O = unknown>(who: string, name: string, input: unknown, targetOrgId = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrgId });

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

  const tokenSha256 = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

  async function createPortalLinkAndFeedback(opts: {
    who: string;
    projId: string;
    targetOrgId?: string;
    label: string;
    taskId?: string;
    clientTitle?: string;
    verdict: 'approved' | 'changes_requested' | 'comment';
    authorName: string;
    body: string;
  }): Promise<{ linkId: string; feedbackId: string }> {
    const targetOrg = opts.targetOrgId ?? orgId;
    const token = randomBytes(32).toString('base64url');
    const created = await exec<ProjectPortalLinkMutateResult>(
      opts.who,
      'projects.portal.link.create',
      {
        projectId: opts.projId,
        label: opts.label,
        allowClientFeedback: true,
        tokenHash: tokenSha256(token),
      },
      targetOrg,
    );

    let portalTaskId: string | null = null;
    if (opts.taskId) {
      const added = await exec<ProjectPortalTaskMutateResult>(
        opts.who,
        'projects.portal.task.add',
        {
          portalLinkId: created.link.id,
          taskId: opts.taskId,
          ...(opts.clientTitle ? { clientTitle: opts.clientTitle } : {}),
        },
        targetOrg,
      );
      portalTaskId = added.portalTask.id;
    }

    const submitted = await portalFeedbackSubmit(
      runtime,
      {
        token,
        ...(portalTaskId ? { portalTaskId } : {}),
        verdict: opts.verdict,
        authorName: opts.authorName,
        body: opts.body,
      },
      undefined,
      sessionKey,
    );
    expect(submitted.status).toBe('ok');
    if (submitted.status !== 'ok') {
      throw new Error(`Expected feedback submit ok, got ${submitted.status}`);
    }
    return { linkId: created.link.id, feedbackId: submitted.result.feedback.id };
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
        issuer: 'w19a-s2-bridge',
        subject: key,
        email: `${key}@bridge.test`,
        name: `User ${key}`,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Cong ty Cau Noi Portal')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('otherOrgOwner'), 'Cong ty Khac')).orgId;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES
         ($1, $2, 'member'),
         ($1, $3, 'member'),
         ($1, $4, 'viewer')`,
      [orgId, users.member, users.outsiderMember, users.viewer],
    );

    projectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Website Ban Hang',
        visibility: 'org',
      })
    ).projectId;

    secondProjectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Phu',
        visibility: 'org',
      })
    ).projectId;

    privateProjectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Rieng Tu',
        visibility: 'private',
      })
    ).projectId;

    archivedProjectId = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Du an Luu Tru',
        visibility: 'org',
      })
    ).projectId;

    otherOrgProjectId = (
      await exec<{ projectId: string }>(
        'otherOrgOwner',
        'projects.project.create',
        { name: 'Du an Org Khac', visibility: 'org' },
        otherOrgId,
      )
    ).projectId;

    await exec('owner', 'projects.column.init_defaults', { projectId });

    const createdTask = await exec<{ taskId: string }>('owner', 'projects.task.create', {
      projectId,
      title: 'Trang chu ban giao v1',
      assigneePositionId: null,
    });
    deliverableTaskId = createdTask.taskId;

    // Enable task key prefix after seeding the deliverable task so convert_to_task allocates REV-1, REV-2, ...
    const ghConnectionId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.channel_connection
         (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'github_pat', $3, 'Test GitHub Connection', $4)`,
      [orgId, ghConnectionId, `gh-pat-${ghConnectionId.slice(0, 8)}`, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_projects.github_project_binding
         (org_id, project_id, channel_connection_id, github_enabled, task_key_prefix, next_task_number, created_by)
       VALUES ($1, $2, $3, true, 'REV', 1, $4)`,
      [orgId, projectId, ghConnectionId, users.owner],
    );

    const fbChanges = await createPortalLinkAndFeedback({
      who: 'owner',
      projId: projectId,
      label: 'Cong Ban Giao Q4',
      taskId: deliverableTaskId,
      clientTitle: 'Ban giao trang chu v1',
      verdict: 'changes_requested',
      authorName: 'Chi Lan PII-CLIENT-01',
      body: 'Can doi mau nut dat hang va tang co chu tieu de PII-BODY-01.',
    });
    changesFeedbackId = fbChanges.feedbackId;

    const fbApproved = await createPortalLinkAndFeedback({
      who: 'owner',
      projId: projectId,
      label: 'Cong Ban Giao Approved',
      verdict: 'approved',
      authorName: 'Anh Huy PII-CLIENT-02',
      body: 'Bo nhan dien da dat yeu cau PII-BODY-02.',
    });
    approvedFeedbackId = fbApproved.feedbackId;

    secondProjectFeedbackId = (
      await createPortalLinkAndFeedback({
        who: 'owner',
        projId: secondProjectId,
        label: 'Cong Du an Phu',
        verdict: 'comment',
        authorName: 'Khach Du an Phu',
        body: 'Gop y du an phu',
      })
    ).feedbackId;

    privateFeedbackId = (
      await createPortalLinkAndFeedback({
        who: 'owner',
        projId: privateProjectId,
        label: 'Cong Rieng Tu',
        verdict: 'changes_requested',
        authorName: 'Khach Rieng Tu',
        body: 'Gop y du an rieng tu',
      })
    ).feedbackId;

    archivedFeedbackId = (
      await createPortalLinkAndFeedback({
        who: 'owner',
        projId: archivedProjectId,
        label: 'Cong Luu Tru',
        verdict: 'comment',
        authorName: 'Khach Luu Tru',
        body: 'Gop y du an luu tru',
      })
    ).feedbackId;

    await exec('owner', 'projects.project.archive', { projectId: archivedProjectId });
  }, 60_000);

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    if (ADMIN && dbName) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      try {
        await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      } finally {
        await root.end();
      }
    }
  });

  it('shares portal feedback to Comms with zero setup (auto-creates default channel) and supports existing thread + custom channel', async () => {
    const shareIdemKey1 = randomUUID();
    const shared = await exec<ProjectPortalFeedbackShareToCommsResult>(
      'member',
      'projects.portal.feedback.share_to_comms',
      {
        projectId,
        feedbackId: changesFeedbackId,
        note: 'PM uu tien sua truoc thu 6 PII-NOTE-01',
      },
      orgId,
      shareIdemKey1,
    );

    expect(shared.channelId).toBeTruthy();
    expect(shared.threadId).toBeTruthy();
    expect(shared.messageId).toBeTruthy();
    expect(Object.keys(shared).sort()).toEqual(['channelId', 'messageId', 'threadId']);

    const threadDetail = await ask<ProjectCommsThreadGetResult>('member', 'projects.comms.thread.get', {
      projectId,
      threadId: shared.threadId,
    });
    expect(threadDetail.thread.channelSlug).toBe(PROJECT_COMMS_DEFAULT_CHANNEL_SLUG);
    expect(threadDetail.thread.title).toContain('Yêu cầu chỉnh sửa');
    expect(threadDetail.thread.title).toContain('Ban giao trang chu v1');
    expect(threadDetail.thread.linkedTaskId).toBe(deliverableTaskId);
    expect(threadDetail.messages).toHaveLength(1);
    const posted = threadDetail.messages[0]!;
    expect(posted.id).toBe(shared.messageId);
    expect(posted.body).toContain('Yêu cầu chỉnh sửa');
    expect(posted.body).toContain('Ban giao trang chu v1');
    expect(posted.body).toContain('Chi Lan PII-CLIENT-01');
    expect(posted.body).toContain('PII-BODY-01');
    expect(posted.body).toContain('PII-NOTE-01');

    // Share another feedback into the existing Comms thread
    const shareIdemKey2 = randomUUID();
    const appended = await exec<ProjectPortalFeedbackShareToCommsResult>(
      'owner',
      'projects.portal.feedback.share_to_comms',
      {
        projectId,
        feedbackId: approvedFeedbackId,
        threadId: shared.threadId,
      },
      orgId,
      shareIdemKey2,
    );
    expect(appended.channelId).toBe(shared.channelId);
    expect(appended.threadId).toBe(shared.threadId);
    expect(appended.messageId).not.toBe(shared.messageId);

    const updatedThread = await ask<ProjectCommsThreadGetResult>('member', 'projects.comms.thread.get', {
      projectId,
      threadId: shared.threadId,
    });
    expect(updatedThread.thread.messageCount).toBe(2);
    expect(updatedThread.messages).toHaveLength(2);
    expect(updatedThread.messages[1]!.body).toContain('Đã duyệt');
    expect(updatedThread.messages[1]!.body).toContain('Anh Huy PII-CLIENT-02');

    // Archived thread is refused with 409
    const customCh = await exec<ProjectCommsChannelMutateResult>('owner', 'projects.comms.channel.create', {
      projectId,
      name: 'Kenh Khach Hang',
    });
    const archivedThreadRes = await exec<ProjectCommsThreadCreateResult>('owner', 'projects.comms.thread.create', {
      projectId,
      channelId: customCh.channel.id,
      title: 'Chu de cu',
      body: 'Noi dung cu',
    });
    await exec('owner', 'projects.comms.thread.update', {
      projectId,
      threadId: archivedThreadRes.thread.id,
      archived: true,
    });
    await expect(
      exec('member', 'projects.portal.feedback.share_to_comms', {
        projectId,
        feedbackId: changesFeedbackId,
        threadId: archivedThreadRes.thread.id,
      }),
    ).rejects.toMatchObject({ code: 'COMMS_THREAD_ARCHIVED', status: 409 });

    // Zero PII in ludy_kernel.idempotency_key.response and audit_event.detail
    const idemRows = await sqlAdmin<{ key: string; response: unknown }>(
      `SELECT key, response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = ANY($2::text[])`,
      [orgId, [shareIdemKey1, shareIdemKey2]],
    );
    expect(idemRows.rows).toHaveLength(2);
    for (const row of idemRows.rows) {
      const serialized = JSON.stringify(row.response);
      expect(serialized).not.toContain('PII-CLIENT-01');
      expect(serialized).not.toContain('PII-BODY-01');
      expect(serialized).not.toContain('PII-NOTE-01');
      expect(serialized).not.toContain('PII-CLIENT-02');
      expect(serialized).not.toContain('PII-BODY-02');
    }

    const auditRows = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'projects.portal.feedback.share_to_comms'`,
      [orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('PII-CLIENT');
      expect(serialized).not.toContain('PII-BODY');
      expect(serialized).not.toContain('PII-NOTE');
    }
  });

  it('converts portal feedback to a tainted project task with high priority default for changes_requested, taskKey allocation, and zero PII in idempotency response', async () => {
    const idemKey1 = randomUUID();
    const convertedChanges = await exec<ProjectPortalFeedbackConvertToTaskResult>(
      'member',
      'projects.portal.feedback.convert_to_task',
      {
        projectId,
        feedbackId: changesFeedbackId,
      },
      orgId,
      idemKey1,
    );

    expect(convertedChanges.taskId).toBeTruthy();
    expect(convertedChanges.projectTaskId).toBeTruthy();
    expect(convertedChanges.taskKey).toBe('REV-1');
    expect(Object.keys(convertedChanges).sort()).toEqual(['projectTaskId', 'taskId', 'taskKey']);

    const taskRow = await sqlAdmin<{
      title: string;
      description: string | null;
      tainted: boolean;
      status: string;
    }>(
      `SELECT title, description, tainted, status
         FROM ludy_kernel.task
        WHERE org_id = $1 AND id = $2`,
      [orgId, convertedChanges.taskId],
    );
    expect(taskRow.rows[0]?.tainted).toBe(true);
    expect(taskRow.rows[0]?.status).toBe('todo');
    expect(taskRow.rows[0]?.title).toContain('Chỉnh sửa:');
    expect(taskRow.rows[0]?.title).toContain('Ban giao trang chu v1');
    expect(taskRow.rows[0]?.description).toContain('Chi Lan PII-CLIENT-01');
    expect(taskRow.rows[0]?.description).toContain('PII-BODY-01');

    const ptRow = await sqlAdmin<{
      priority: string;
      task_number: number | null;
      column_id: string | null;
      task_status: string | null;
    }>(
      `SELECT pt.priority, pt.task_number, pt.column_id, c.task_status
         FROM ludy_projects.project_task pt
         LEFT JOIN ludy_projects.project_column c ON c.org_id = pt.org_id AND c.id = pt.column_id
        WHERE pt.org_id = $1 AND pt.id = $2`,
      [orgId, convertedChanges.projectTaskId],
    );
    expect(ptRow.rows[0]?.priority).toBe('high');
    expect(ptRow.rows[0]?.task_number).toBe(1);
    expect(ptRow.rows[0]?.column_id).toBeTruthy();
    expect(ptRow.rows[0]?.task_status).toBe('todo');

    // Approved feedback defaults to 'medium' priority and supports custom title override
    const idemKey2 = randomUUID();
    const convertedApproved = await exec<ProjectPortalFeedbackConvertToTaskResult>(
      'owner',
      'projects.portal.feedback.convert_to_task',
      {
        projectId,
        feedbackId: approvedFeedbackId,
        title: 'Dong goi ban giao sau khi duyet PII-TITLE-02',
      },
      orgId,
      idemKey2,
    );
    expect(convertedApproved.taskKey).toBe('REV-2');

    const ptRow2 = await sqlAdmin<{ priority: string; tainted: boolean; title: string }>(
      `SELECT pt.priority, t.tainted, t.title
         FROM ludy_projects.project_task pt
         JOIN ludy_kernel.task t ON t.org_id = pt.org_id AND t.id = pt.task_id
        WHERE pt.org_id = $1 AND pt.id = $2`,
      [orgId, convertedApproved.projectTaskId],
    );
    expect(ptRow2.rows[0]?.priority).toBe('medium');
    expect(ptRow2.rows[0]?.tainted).toBe(true);
    expect(ptRow2.rows[0]?.title).toBe('Dong goi ban giao sau khi duyet PII-TITLE-02');

    // Zero PII in idempotency_key.response & audit_event.detail
    const idemRows = await sqlAdmin<{ key: string; response: unknown }>(
      `SELECT key, response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = ANY($2::text[])`,
      [orgId, [idemKey1, idemKey2]],
    );
    expect(idemRows.rows).toHaveLength(2);
    for (const row of idemRows.rows) {
      const serialized = JSON.stringify(row.response);
      expect(serialized).not.toContain('PII-CLIENT');
      expect(serialized).not.toContain('PII-BODY');
      expect(serialized).not.toContain('PII-TITLE');
    }

    const auditRows = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
        WHERE org_id = $1 AND command = 'projects.portal.feedback.convert_to_task'`,
      [orgId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of auditRows.rows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain('PII-CLIENT');
      expect(serialized).not.toContain('PII-BODY');
      expect(serialized).not.toContain('PII-TITLE');
    }
  });

  it('enforces viewer 403, archived project 409, cross-project 404, private-project 404, and cross-org 404 isolation', async () => {
    // Viewer -> 403 FORBIDDEN
    await expect(
      exec('viewer', 'projects.portal.feedback.share_to_comms', {
        projectId,
        feedbackId: changesFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec('viewer', 'projects.portal.feedback.convert_to_task', {
        projectId,
        feedbackId: changesFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Archived project -> 409 PROJECT_ARCHIVED
    await expect(
      exec('owner', 'projects.portal.feedback.share_to_comms', {
        projectId: archivedProjectId,
        feedbackId: archivedFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    await expect(
      exec('owner', 'projects.portal.feedback.convert_to_task', {
        projectId: archivedProjectId,
        feedbackId: archivedFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // Feedback from another project in same org -> 404 PORTAL_FEEDBACK_NOT_FOUND
    await expect(
      exec('owner', 'projects.portal.feedback.share_to_comms', {
        projectId,
        feedbackId: secondProjectFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });

    await expect(
      exec('owner', 'projects.portal.feedback.convert_to_task', {
        projectId,
        feedbackId: secondProjectFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });

    // Private project non-member -> 404 PROJECT_NOT_FOUND
    await expect(
      exec('outsiderMember', 'projects.portal.feedback.share_to_comms', {
        projectId: privateProjectId,
        feedbackId: privateFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec('outsiderMember', 'projects.portal.feedback.convert_to_task', {
        projectId: privateProjectId,
        feedbackId: privateFeedbackId,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org isolation -> 404
    await expect(
      exec(
        'otherOrgOwner',
        'projects.portal.feedback.share_to_comms',
        { projectId, feedbackId: changesFeedbackId },
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    await expect(
      exec(
        'otherOrgOwner',
        'projects.portal.feedback.share_to_comms',
        { projectId: otherOrgProjectId, feedbackId: changesFeedbackId },
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });

    await expect(
      exec(
        'otherOrgOwner',
        'projects.portal.feedback.convert_to_task',
        { projectId: otherOrgProjectId, feedbackId: changesFeedbackId },
        otherOrgId,
      ),
    ).rejects.toMatchObject({ code: 'PORTAL_FEEDBACK_NOT_FOUND', status: 404 });
  });
});
