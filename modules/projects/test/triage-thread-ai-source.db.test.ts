// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 RLS & security integration tests for Wave 35B Slice 3 (#10908):
//   - projects.triage.thread_extract_source:
//       * viewer rejected (403)
//       * caller lacking conversation access rejected (404)
//       * caller with zero visible writable projects rejected (403)
//       * cross-org caller rejected (404)
//       * private project excluded from allowlist for non-members
//       * messages bounded to 12 messages & 4000 chars total
//   - projects.triage.resolution_draft_source:
//       * viewer rejected (403)
//       * caller with conversation access but NO private-project access rejected (404)
//       * caller with project access but NO conversation access rejected (404)
//       * cross-org caller rejected (404)
//       * manual (non-conversation) triage item rejected (409)
//       * unaccepted triage item without linked task rejected (409)
//       * returns human-authored completion notes (excluding agent/run comments) & authoritative replyMaxLength
//       * archived project rejected (409)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  CONVERSATION_FACEBOOK_DIRECT_MAX,
  CONVERSATION_REPLY_MAX,
  type ConversationEvent,
  type ProjectTriageItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsManifest,
  projectsQueries,
  type ProjectTriageResolutionDraftSource,
  type ProjectTriageThreadExtractSource,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-test';
const SYSTEM = { type: 'system' as const, component: 'triage-thread-ai-source-test' };
const SHIPPED = ['projects'] as const;
const suite = ADMIN ? describe : describe.skip;

suite('Wave 35B Slice 3: projects.triage thread_extract_source & resolution_draft_source RLS (#10908)', () => {
  const dbName = `ludy_test_w35b_s3_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let appDb!: Db;
  let workerDb!: Db;
  let runtime!: Runtime;
  let workerRuntime!: Runtime;

  let orgId = '';
  let otherOrgId = '';
  let ownerUserId = '';
  let deskMemberUserId = '';
  let noDeskMemberUserId = '';
  let viewerUserId = '';
  let otherOrgOwnerUserId = '';
  let noProjectsOrgId = '';
  let noProjectsMemberUserId = '';

  let orgProjectId = '';
  let privateProjectId = '';

  let zaloConvId = '';
  let messengerConvId = '';
  let emailConvId = '';
  let noProjectsConvId = '';

  let orgDoneTriageId = '';
  let orgLinkedTaskId = '';
  let privateDoneTriageId = '';
  let manualTriageId = '';
  let pendingConvTriageId = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    sessionId: randomUUID(),
    aal: 'aal1' as const,
  });

  async function seedChannelConversation(params: {
    targetOrgId: string;
    connectedBy: string;
    provider: 'zalo_oa' | 'facebook_page' | 'email';
    threadId: string;
    messageId: string;
    contactId: string;
    contactName: string;
    texts: string[];
  }): Promise<string> {
    const connId = randomUUID();
    const connectedAt = '2027-07-01T07:00:00.000Z';
    await adminPool!.query(
      `INSERT INTO ludy_kernel.channel_connection
         (org_id, id, provider, external_account_id, display_name, connected_by, connected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.targetOrgId,
        connId,
        params.provider,
        `ext-${params.provider}-${randomUUID().slice(0, 8)}`,
        `Channel ${params.provider}`,
        params.connectedBy,
        connectedAt,
      ],
    );
    const isEmail = params.provider === 'email';
    const events: ConversationEvent[] = params.texts.map((text, idx) => ({
      kind: isEmail ? 'email' : 'direct',
      threadId: params.threadId,
      messageId: idx === 0 ? params.messageId : `${params.messageId}-${idx}`,
      direction: 'in',
      contact: { id: params.contactId, name: params.contactName },
      text,
      at: new Date(Date.parse('2027-07-01T08:00:00.000Z') + idx * 60_000).toISOString(),
      ...(isEmail ? { subject: 'Yeu cau cap nhat hoa don', verified: true } : {}),
    }));
    await workerRuntime.execute(
      'kernel.conversation.ingest',
      { connectionId: connId, events, receivedAt: '2027-07-01T08:30:00.000Z' },
      { actor: SYSTEM, orgId: params.targetOrgId },
    );
    const lookupThreadId = isEmail ? params.messageId : params.threadId;
    const convRes = await adminPool!.query<{ id: string }>(
      `SELECT id
       FROM ludy_kernel.conversation
       WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3`,
      [params.targetOrgId, connId, lookupThreadId],
    );
    return convRes.rows[0]!.id;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 2 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'w35b-s3-app-pw',
      ludy_worker: 'w35b-s3-worker-pw',
    });

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = u;
      url.password = pw;
      return url.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: login('ludy_app', 'w35b-s3-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'w35b-s3-worker-pw'), max: 3 });

    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const moduleDeps = {
      inboundDomain: null,
      apps: { shipped: SHIPPED, deployment: SHIPPED, entitlements: async () => ['full'] },
    };
    const manifests = [kernelManifest.tables, projectsManifest.tables];

    runtime = new Runtime(appDb, { manifests, stepUp: 'off' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries(moduleDeps), ...projectsQueries],
    });
    workerRuntime = new Runtime(workerDb, { manifests, stepUp: 'off' }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries(moduleDeps), ...projectsQueries],
    });

    ownerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-owner',
      email: 'owner-s3@example.test',
      name: 'Owner S3',
    });
    deskMemberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-desk',
      email: 'desk-s3@example.test',
      name: 'Desk Member S3',
    });
    noDeskMemberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-nodesk',
      email: 'nodesk-s3@example.test',
      name: 'NoDesk Member S3',
    });
    viewerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-viewer',
      email: 'viewer-s3@example.test',
      name: 'Viewer S3',
    });
    otherOrgOwnerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-other',
      email: 'other-s3@example.test',
      name: 'Other Org Owner',
    });
    noProjectsMemberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-s3-noproj',
      email: 'noproj-s3@example.test',
      name: 'No Projects Member',
    });

    orgId = (await createOrg(runtime, asUser(ownerUserId), 'Org W35B S3')).orgId;
    otherOrgId = (await createOrg(runtime, asUser(otherOrgOwnerUserId), 'Other Org S3')).orgId;
    noProjectsOrgId = (await createOrg(runtime, asUser(noProjectsMemberUserId), 'Empty Projects Org')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')
       ON CONFLICT DO NOTHING`,
      [orgId, deskMemberUserId, noDeskMemberUserId, viewerUserId],
    );

    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
       VALUES ($1, $2, 'desk.agent', $3)`,
      [orgId, deskMemberUserId, ownerUserId],
    );
    await adminPool.query(
      `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id)
       VALUES ($1, 'Nhan vien ho tro', 'kernel', 'desk.agent', $2)`,
      [orgId, deskMemberUserId],
    );

    orgProjectId = (
      await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an CSKH S3', memberUserIds: [ownerUserId, deskMemberUserId, noDeskMemberUserId] },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Mat S3', visibility: 'private', memberUserIds: [ownerUserId] },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    zaloConvId = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'zalo_oa',
      threadId: 's3-zalo-1',
      messageId: 's3-zalo-m1',
      contactId: 's3-z-u1',
      contactName: 'Chi Hoa',
      texts: Array.from({ length: 15 }, (_, idx) => `Tin nhan Zalo so ${idx + 1} ${'x'.repeat(350)}`),
    });

    messengerConvId = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'facebook_page',
      threadId: 's3-fb-1',
      messageId: 's3-fb-m1',
      contactId: 's3-fb-u1',
      contactName: 'Anh Nam',
      texts: ['Shop kiem tra don giup em tren Messenger.'],
    });

    emailConvId = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'email',
      threadId: 's3-email-1',
      messageId: '<s3-email-m1@example.test>',
      contactId: 'khach@example.test',
      contactName: 'Khach Email',
      texts: ['Vui long cap nhat lai hoa don thang 12.'],
    });

    noProjectsConvId = await seedChannelConversation({
      targetOrgId: noProjectsOrgId,
      connectedBy: noProjectsMemberUserId,
      provider: 'zalo_oa',
      threadId: 's3-noproj-z1',
      messageId: 's3-noproj-m1',
      contactId: 's3-np-u1',
      contactName: 'Khach NP',
      texts: ['Can ho tro gap'],
    });

    // Org-visible conversation triage item with accepted task + completion comments (1 human, 1 agent).
    // Note: task_comment_before_insert propagates task taint onto comments of conversation-sourced tasks,
    // so resolution_draft_source filters on author_type = 'user' AND run_id IS NULL.
    const createdOrgItem = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: zaloConvId,
        acceptImmediately: true,
        priority: 'high',
        title: 'Xu ly yeu cau Zalo Chi Hoa',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    orgDoneTriageId = createdOrgItem.item.id;
    orgLinkedTaskId = createdOrgItem.item.acceptedTaskId!;

    await adminPool.query(
      `UPDATE ludy_kernel.task SET status = 'done', done_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, orgLinkedTaskId],
    );

    await adminPool.query(
      `INSERT INTO ludy_kernel.task_comment (org_id, task_id, body, author_type, author_id, tainted)
       VALUES
         ($1, $2, 'Da kiem tra va cap nhat lai thong tin don hang thanh cong.', 'user', $3, false),
         ($1, $2, 'Tainted AI comment must be excluded from completion notes.', 'agent', NULL, true)`,
      [orgId, orgLinkedTaskId, ownerUserId],
    );

    // Private-project conversation triage item (owner only; deskMember has conv access but NOT project access).
    const createdPrivateItem = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: privateProjectId,
        sourceType: 'kernel.conversation',
        sourceId: messengerConvId,
        acceptImmediately: true,
        priority: 'medium',
        title: 'Yeu cau mat Messenger',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    privateDoneTriageId = createdPrivateItem.item.id;
    await adminPool.query(
      `UPDATE ludy_kernel.task SET status = 'done', done_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, createdPrivateItem.item.acceptedTaskId!],
    );

    // Manual triage item (non-conversation).
    const createdManual = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'manual',
        sourceId: null,
        priority: 'low',
        title: 'Muc thu cong khong co hoi thoai',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    manualTriageId = createdManual.item.id;

    // Pending conversation triage item (no linked task yet).
    const createdPending = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: emailConvId,
        priority: 'medium',
        title: 'Muc email chua duyet thanh viec',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    pendingConvTriageId = createdPending.item.id;
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 2 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('enforces RLS, role, writable-project, private-project isolation, and message bounds on projects.triage.thread_extract_source', async () => {
    // 1. Viewer is rejected with 403.
    await expect(
      runtime.query<ProjectTriageThreadExtractSource>(
        'projects.triage.thread_extract_source',
        { conversationId: zaloConvId },
        { actor: asUser(viewerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Member without conversation permission is rejected with 404.
    await expect(
      runtime.query<ProjectTriageThreadExtractSource>(
        'projects.triage.thread_extract_source',
        { conversationId: zaloConvId },
        { actor: asUser(noDeskMemberUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Cross-org owner is rejected with 404.
    await expect(
      runtime.query<ProjectTriageThreadExtractSource>(
        'projects.triage.thread_extract_source',
        { conversationId: zaloConvId },
        { actor: asUser(otherOrgOwnerUserId), orgId: otherOrgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 4. Caller with conversation access but ZERO writable projects is rejected with 403.
    await expect(
      runtime.query<ProjectTriageThreadExtractSource>(
        'projects.triage.thread_extract_source',
        { conversationId: noProjectsConvId },
        { actor: asUser(noProjectsMemberUserId), orgId: noProjectsOrgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Desk member sees orgProjectId ONLY (never privateProjectId) and receives bounded messages (<= 12, <= 4000 chars).
    const deskSource = await runtime.query<ProjectTriageThreadExtractSource>(
      'projects.triage.thread_extract_source',
      { conversationId: zaloConvId },
      { actor: asUser(deskMemberUserId), orgId },
    );
    expect(deskSource.conversationId).toBe(zaloConvId);
    expect(deskSource.sourceChannel).toBe('zalo');
    expect(deskSource.projects.map((p) => p.projectId)).toEqual([orgProjectId]);
    expect(deskSource.projects.some((p) => p.projectId === privateProjectId)).toBe(false);
    expect(deskSource.assignees.length).toBeGreaterThanOrEqual(1);
    expect(deskSource.messages.length).toBeLessThanOrEqual(12);
    const totalChars = deskSource.messages.reduce((sum, m) => sum + m.body.length, 0);
    expect(totalChars).toBeLessThanOrEqual(4000);
    // Newest message must be preserved inside the bounded window.
    expect(deskSource.messages[deskSource.messages.length - 1]!.body).toContain('Tin nhan Zalo so 15');
  });

  it('enforces dual RLS (project + conversation), non-tainted notes, and channel replyMaxLength on projects.triage.resolution_draft_source', async () => {
    // 1. Viewer is rejected with 403.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: orgDoneTriageId },
        { actor: asUser(viewerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Member with project access but NO conversation access is rejected with 404.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: orgDoneTriageId },
        { actor: asUser(noDeskMemberUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 3. Member with conversation access but NO private-project access is rejected with 404.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: privateDoneTriageId },
        { actor: asUser(deskMemberUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 4. Cross-org caller is rejected with 404.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: orgDoneTriageId },
        { actor: asUser(otherOrgOwnerUserId), orgId: otherOrgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 5. Non-conversation (manual) triage item is rejected with 409.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: manualTriageId },
        { actor: asUser(ownerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // 6. Pending conversation triage item with no linked task is rejected with 409.
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: pendingConvTriageId },
        { actor: asUser(ownerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 409 });

    // 7. Authorized desk member receives human-authored completion notes (excluding agent comments) and exact Zalo replyMaxLength (2000).
    const zaloRes = await runtime.query<ProjectTriageResolutionDraftSource>(
      'projects.triage.resolution_draft_source',
      { triageItemId: orgDoneTriageId },
      { actor: asUser(deskMemberUserId), orgId },
    );
    expect(zaloRes.triageItemId).toBe(orgDoneTriageId);
    expect(zaloRes.conversationId).toBe(zaloConvId);
    expect(zaloRes.sourceChannel).toBe('zalo');
    expect(zaloRes.replyMaxLength).toBe(2000);
    expect(zaloRes.task.id).toBe(orgLinkedTaskId);
    expect(zaloRes.completionNotes).toEqual([
      'Da kiem tra va cap nhat lai thong tin don hang thanh cong.',
    ]);
    expect(zaloRes.completionNotes.some((n) => n.includes('Tainted'))).toBe(false);

    // 8. Owner sees private Messenger item with exact Facebook direct replyMaxLength (2000).
    const fbRes = await runtime.query<ProjectTriageResolutionDraftSource>(
      'projects.triage.resolution_draft_source',
      { triageItemId: privateDoneTriageId },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(fbRes.sourceChannel).toBe('messenger');
    expect(fbRes.conversationKind).toBe('direct');
    expect(fbRes.replyMaxLength).toBe(CONVERSATION_FACEBOOK_DIRECT_MAX);

    // 9. Accept the email triage item: reject with 409 while task is not done, then succeed once done with email replyMaxLength (8000).
    const acceptedEmail = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.accept',
      { itemId: pendingConvTriageId },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: acceptedEmail.item.id },
        { actor: asUser(ownerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 409 });

    await adminPool!.query(
      `UPDATE ludy_kernel.task SET status = 'done', done_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, acceptedEmail.item.acceptedTaskId!],
    );
    const emailRes = await runtime.query<ProjectTriageResolutionDraftSource>(
      'projects.triage.resolution_draft_source',
      { triageItemId: acceptedEmail.item.id },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(emailRes.sourceChannel).toBe('email');
    expect(emailRes.conversationKind).toBe('email');
    expect(emailRes.replyMaxLength).toBe(CONVERSATION_REPLY_MAX);

    // 10. Archived project is rejected with 409.
    await adminPool!.query(
      `UPDATE ludy_projects.project SET status = 'archived' WHERE org_id = $1 AND id = $2`,
      [orgId, privateProjectId],
    );
    await expect(
      runtime.query<ProjectTriageResolutionDraftSource>(
        'projects.triage.resolution_draft_source',
        { triageItemId: privateDoneTriageId },
        { actor: asUser(ownerUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});
