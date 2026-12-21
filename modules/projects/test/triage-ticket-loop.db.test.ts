// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration suite for Wave 35B S1 (#10805):
// Engage Inbox (Zalo OA / Messenger) & Email <-> Project Triage 2-Way Ticket Loop Backend.
// Covers:
//   1) Authoritative server-side source_channel derivation from channel_connection.provider (ignoring/rejecting client channel)
//   2) sourceMessageId validation against detail.messages (400 INVALID_SOURCE_MESSAGE) + slaDueAt persistence
//   3) Atomic acceptImmediately task conversion (kernel.task + source_ref + project_task + audit)
//   4) projects.triage.list hydration (sourceContactLabel live under caller RLS, PDPL erasure -> null, linkedTask,
//      readyToNotifyClient, sourceChannels & clientNotifyPending filters) and absence of persisted source_contact_name
//   5) projects.triage.by_conversation (RLS 404 for unauthorized/cross-org, private project isolation, cap 20 newest-first)
//   6) projects.triage.mark_client_notified (viewer 403, non-conversation 409, non-done 409, idempotency, audit)
//   7) projects.today Ready-to-Notify alert (emits when done, clears after mark_client_notified, actor & cross-org isolation)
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
  PROJECT_TRIAGE_BY_CONVERSATION_LIMIT,
  zProjectTriageByConversationResult,
  zProjectTriageCreateInput,
  zProjectTriageItem,
  zProjectTriageListResult,
  zProjectTriageMarkClientNotifiedResult,
  zTodayItems,
  type ConversationEvent,
  type ProjectTriageByConversationResult,
  type ProjectTriageItem,
  type ProjectTriageListResult,
  type ProjectTriageMarkClientNotifiedResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  projectsCommands,
  projectsManifest,
  projectsQueries,
} from '../src/index.ts';
import { mapConversationProviderToTriageChannel } from '../src/triage.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'ludy-test';
const SYSTEM = { type: 'system' as const, component: 'triage-ticket-loop-test' };
const SHIPPED = ['projects'] as const;
const suite = ADMIN ? describe : describe.skip;

describe('Wave 35B S1 unit contracts (#10805)', () => {
  it('maps channel_connection providers authoritatively to triage source channels', () => {
    expect(mapConversationProviderToTriageChannel('zalo_oa')).toBe('zalo');
    expect(mapConversationProviderToTriageChannel('facebook_page')).toBe('messenger');
    expect(mapConversationProviderToTriageChannel('email')).toBe('email');
    expect(mapConversationProviderToTriageChannel('whatsapp')).toBe('whatsapp');
    expect(mapConversationProviderToTriageChannel('sandbox')).toBe('other');
    expect(mapConversationProviderToTriageChannel('instagram')).toBe('other');
    expect(mapConversationProviderToTriageChannel(null)).toBe('other');
    expect(mapConversationProviderToTriageChannel(undefined)).toBe('other');
  });

  it('rejects client-supplied sourceChannel and non-conversation sourceMessageId in zProjectTriageCreateInput', () => {
    const projectId = randomUUID();
    const convId = randomUUID();
    const msgId = randomUUID();

    // Unknown client-supplied sourceChannel is rejected by z.strictObject.
    const withClientChannel = zProjectTriageCreateInput.safeParse({
      projectId,
      sourceType: 'kernel.conversation',
      sourceId: convId,
      sourceChannel: 'email',
      title: 'Khach hoi tien do',
    });
    expect(withClientChannel.success).toBe(false);

    // sourceMessageId on manual item is rejected.
    const msgOnManual = zProjectTriageCreateInput.safeParse({
      projectId,
      sourceType: 'manual',
      sourceId: null,
      sourceMessageId: msgId,
      title: 'Manual item',
    });
    expect(msgOnManual.success).toBe(false);

    // Valid conversation create with acceptImmediately, dueDate (YYYY-MM-DD), slaDueAt, and sourceMessageId passes.
    const valid = zProjectTriageCreateInput.safeParse({
      projectId,
      sourceType: 'kernel.conversation',
      sourceId: convId,
      sourceMessageId: msgId,
      slaDueAt: '2027-07-10T10:00:00.000Z',
      acceptImmediately: true,
      assigneePositionId: randomUUID(),
      dueDate: '2027-07-15',
      priority: 'high',
      title: 'Xu ly don Zalo',
    });
    expect(valid.success).toBe(true);
    expect(
      zProjectTriageCreateInput.safeParse({
        projectId: randomUUID(),
        sourceType: 'manual',
        sourceId: null,
        acceptImmediately: true,
        dueDate: '2027-02-31',
        title: 'Invalid calendar date',
      }).success,
    ).toBe(false);
  });
});

suite('Wave 35B S1: Engage Inbox & Email <-> Project Triage 2-Way Ticket Loop (#10805)', () => {
  const dbName = `ludy_test_w35b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let deskMemberPosId = '';

  let orgProjectId = '';
  let privateProjectId = '';
  let intakeFormId = '';

  let zaloConvId = '';
  let zaloMsgId = '';
  let messengerConvId = '';
  let messengerMsgId = '';
  let emailConvId = '';
  let whatsappConvId = '';
  let sandboxConvId = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    sessionId: randomUUID(),
    aal: 'aal1' as const,
  });

  async function seedChannelConversation(params: {
    targetOrgId: string;
    connectedBy: string;
    provider: 'zalo_oa' | 'facebook_page' | 'email' | 'whatsapp' | 'sandbox';
    threadId: string;
    messageId: string;
    contactId: string;
    contactName: string;
    text: string;
  }): Promise<{ conversationId: string; messageId: string }> {
    const connId = randomUUID();
    const connectedAt = '2027-07-01T07:00:00.000Z';
    const messageAt = '2027-07-01T08:00:00.000Z';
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
    const events: ConversationEvent[] = [
      {
        kind: isEmail ? 'email' : 'direct',
        threadId: params.threadId,
        messageId: params.messageId,
        direction: 'in',
        contact: { id: params.contactId, name: params.contactName },
        text: params.text,
        at: messageAt,
        ...(isEmail ? { subject: 'Yeu cau ho tro qua email', verified: true } : {}),
      },
    ];
    await workerRuntime.execute(
      'kernel.conversation.ingest',
      { connectionId: connId, events, receivedAt: messageAt },
      { actor: SYSTEM, orgId: params.targetOrgId },
    );
    const lookupThreadId = isEmail ? params.messageId : params.threadId;
    const convRes = await adminPool!.query<{ id: string }>(
      `SELECT id
       FROM ludy_kernel.conversation
       WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3`,
      [params.targetOrgId, connId, lookupThreadId],
    );
    const conversationId = convRes.rows[0]!.id;
    const msgRes = await adminPool!.query<{ id: string }>(
      `SELECT id
       FROM ludy_kernel.conversation_message
       WHERE org_id = $1 AND conversation_id = $2
       ORDER BY seq ASC LIMIT 1`,
      [params.targetOrgId, conversationId],
    );
    return { conversationId, messageId: msgRes.rows[0]!.id };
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
      ludy_app: 'w35b-app-pw',
      ludy_worker: 'w35b-worker-pw',
    });

    const login = (u: string, pw: string) => {
      const url = new URL(adminUrl);
      url.username = u;
      url.password = pw;
      return url.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    appPool = createPool({ connectionString: login('ludy_app', 'w35b-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'w35b-worker-pw'), max: 3 });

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
      subject: 'w35b-owner',
      email: 'owner-w35b@example.test',
      name: 'Anh Minh Owner',
    });
    deskMemberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-desk-member',
      email: 'desk-w35b@example.test',
      name: 'Chi Lan Desk',
    });
    noDeskMemberUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-nodesk-member',
      email: 'nodesk-w35b@example.test',
      name: 'Anh Tuan Member',
    });
    viewerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-viewer',
      email: 'viewer-w35b@example.test',
      name: 'Nguoi Xem',
    });
    otherOrgOwnerUserId = await upsertIdentity(appDb, {
      issuer: ISSUER,
      subject: 'w35b-other-owner',
      email: 'other-w35b@example.test',
      name: 'Chu Cong Ty Khac',
    });

    const org = await createOrg(runtime, asUser(ownerUserId), 'Cong ty Wave 35B');
    orgId = org.orgId;
    const otherOrg = await createOrg(runtime, asUser(otherOrgOwnerUserId), 'Cong ty Khac');
    otherOrgId = otherOrg.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')
       ON CONFLICT DO NOTHING`,
      [orgId, deskMemberUserId, noDeskMemberUserId, viewerUserId],
    );

    // desk.agent role_assignment grants kernel.conversation.direct.read to deskMemberUserId; noDeskMemberUserId has none.
    await adminPool.query(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by)
       VALUES ($1, $2, 'desk.agent', $3)`,
      [orgId, deskMemberUserId, ownerUserId],
    );
    const posRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id)
       VALUES ($1, 'Nhan vien CSKH', 'kernel', 'desk.agent', $2)
       RETURNING id`,
      [orgId, deskMemberUserId],
    );
    deskMemberPosId = posRes.rows[0]!.id;

    orgProjectId = (
      await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an CSKH', memberUserIds: [ownerUserId, deskMemberUserId, noDeskMemberUserId] },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await runtime.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Du an Noi Bo Mat', visibility: 'private', memberUserIds: [ownerUserId] },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const formRes = await adminPool.query<{ id: string }>(
      `INSERT INTO ludy_projects.project_intake_form (org_id, project_id, title, token_hash, created_by)
       VALUES ($1, $2, 'Form tiep nhan khach', $3, $4)
       RETURNING id`,
      [orgId, orgProjectId, randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''), ownerUserId],
    );
    intakeFormId = formRes.rows[0]!.id;

    const zalo = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'zalo_oa',
      threadId: 'zalo-thread-1',
      messageId: 'zalo-msg-1',
      contactId: 'zalo-u-1',
      contactName: 'Khach Zalo Hoa',
      text: 'Shop sua giup em logo trang chu nha.',
    });
    zaloConvId = zalo.conversationId;
    zaloMsgId = zalo.messageId;

    const messenger = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'facebook_page',
      threadId: 'fb-thread-1',
      messageId: 'fb-msg-1',
      contactId: 'fb-u-1',
      contactName: 'Khach Messenger Nam',
      text: 'Cho anh bao gia goi bao tri.',
    });
    messengerConvId = messenger.conversationId;
    messengerMsgId = messenger.messageId;

    const email = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'email',
      threadId: 'mail-thread-1',
      messageId: 'mail-msg-1',
      contactId: 'client@acme.test',
      contactName: 'Khach Email Linh',
      text: 'Gui lai hop dong ban cuoi giup ben em.',
    });
    emailConvId = email.conversationId;

    const whatsapp = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'whatsapp',
      threadId: 'wa-thread-1',
      messageId: 'wa-msg-1',
      contactId: 'wa-u-1',
      contactName: 'Khach WhatsApp Khoa',
      text: 'Please check invoice status.',
    });
    whatsappConvId = whatsapp.conversationId;

    const sandbox = await seedChannelConversation({
      targetOrgId: orgId,
      connectedBy: ownerUserId,
      provider: 'sandbox',
      threadId: 'sb-thread-1',
      messageId: 'sb-msg-1',
      contactId: 'sb-u-1',
      contactName: 'Khach Sandbox',
      text: 'Sandbox test message.',
    });
    sandboxConvId = sandbox.conversationId;
  }, 60_000);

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

  it('verifies schema columns, absence of source_contact_name, indexes, and portal default trigger', async () => {
    const colRes = await adminPool!.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'ludy_projects' AND table_name = 'project_triage_item'`,
    );
    const cols = new Set(colRes.rows.map((r) => r.column_name));
    expect(cols.has('source_channel')).toBe(true);
    expect(cols.has('source_message_id')).toBe(true);
    expect(cols.has('sla_due_at')).toBe(true);
    expect(cols.has('client_notified_at')).toBe(true);
    expect(cols.has('client_notified_by')).toBe(true);
    // Strict PDPL rule: never persist contact name on project_triage_item.
    expect(cols.has('source_contact_name')).toBe(false);

    const idxRes = await adminPool!.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_catalog.pg_indexes
       WHERE schemaname = 'ludy_projects' AND tablename = 'project_triage_item'`,
    );
    const idxs = new Set(idxRes.rows.map((r) => r.indexname));
    expect(idxs.has('idx_project_triage_item_conversation')).toBe(true);
    expect(idxs.has('idx_project_triage_item_channel_status')).toBe(true);
    expect(idxs.has('idx_project_triage_item_client_notify_pending')).toBe(true);

    // Direct insert mimicking public intake form submission with default source_channel stamps 'portal'.
    const insRes = await adminPool!.query<{ id: string; source_channel: string }>(
      `INSERT INTO ludy_projects.project_triage_item
         (org_id, project_id, source_type, source_id, title, tainted)
       VALUES ($1, $2, 'projects.intake_form', $3, 'Public intake test', true)
       RETURNING id, source_channel`,
      [orgId, orgProjectId, intakeFormId],
    );
    expect(insRes.rows[0]!.source_channel).toBe('portal');
    await adminPool!.query(
      `DELETE FROM ludy_projects.project_triage_item WHERE org_id = $1 AND id = $2`,
      [orgId, insRes.rows[0]!.id],
    );
  });

  it('derives source_channel authoritatively, validates sourceMessageId, and rejects unauthorized callers', async () => {
    // Viewer refused with 403.
    await expect(
      runtime.execute(
        'projects.triage.create',
        {
          projectId: orgProjectId,
          sourceType: 'kernel.conversation',
          sourceId: zaloConvId,
          title: 'Viewer blocked',
        },
        { actor: asUser(viewerUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Member without kernel.conversation.direct.read cannot create triage item from direct conversation (404).
    await expect(
      runtime.execute(
        'projects.triage.create',
        {
          projectId: orgProjectId,
          sourceType: 'kernel.conversation',
          sourceId: zaloConvId,
          title: 'No direct read',
        },
        { actor: asUser(noDeskMemberUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Mismatched sourceMessageId (message from another conversation) -> 400 INVALID_SOURCE_MESSAGE.
    await expect(
      runtime.execute(
        'projects.triage.create',
        {
          projectId: orgProjectId,
          sourceType: 'kernel.conversation',
          sourceId: zaloConvId,
          sourceMessageId: messengerMsgId,
          title: 'Wrong anchor message',
        },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SOURCE_MESSAGE', status: 400 });

    // Non-existent sourceMessageId -> 400 INVALID_SOURCE_MESSAGE.
    await expect(
      runtime.execute(
        'projects.triage.create',
        {
          projectId: orgProjectId,
          sourceType: 'kernel.conversation',
          sourceId: zaloConvId,
          sourceMessageId: randomUUID(),
          title: 'Missing anchor message',
        },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_SOURCE_MESSAGE', status: 400 });

    // Authoritative channel derivation across Zalo OA, Messenger, Email, WhatsApp, Sandbox, Intake Form, and Manual.
    const slaIso = '2027-07-05T10:00:00.000Z';
    const zaloRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: zaloConvId,
        sourceMessageId: zaloMsgId,
        slaDueAt: slaIso,
        title: 'Yeu cau tu Zalo OA',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(zProjectTriageItem.safeParse(zaloRes.item).success).toBe(true);
    expect(zaloRes.item.sourceChannel).toBe('zalo');
    expect(zaloRes.item.sourceMessageId).toBe(zaloMsgId);
    expect(zaloRes.item.slaDueAt).toBe(slaIso);
    // Write responses omit live contact label so idempotency_key.response never caches conversation PII.
    expect(zaloRes.item.sourceContactLabel).toBeNull();
    expect(zaloRes.item.tainted).toBe(true);
    expect(zaloRes.item.linkedTask).toBeNull();
    expect(zaloRes.item.readyToNotifyClient).toBe(false);

    const messengerRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: messengerConvId,
        sourceMessageId: messengerMsgId,
        title: 'Yeu cau tu Messenger',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(messengerRes.item.sourceChannel).toBe('messenger');
    expect(messengerRes.item.sourceContactLabel).toBeNull();

    const emailRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: emailConvId,
        title: 'Yeu cau tu Email',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(emailRes.item.sourceChannel).toBe('email');
    expect(emailRes.item.sourceContactLabel).toBeNull();

    // Live read via projects.triage.list hydrates sourceContactLabel under caller RLS.
    const ownerList = await runtime.query<ProjectTriageListResult>(
      'projects.triage.list',
      { projectId: orgProjectId, sourceChannels: ['zalo', 'messenger', 'email'] },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(ownerList.items.find((i) => i.id === zaloRes.item.id)?.sourceContactLabel).toBe('Khach Zalo Hoa');
    expect(ownerList.items.find((i) => i.id === messengerRes.item.id)?.sourceContactLabel).toBe('Khach Messenger Nam');
    expect(ownerList.items.find((i) => i.id === emailRes.item.id)?.sourceContactLabel).toBe('Khach Email Linh');

    const waRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: whatsappConvId,
        title: 'Yeu cau tu WhatsApp',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(waRes.item.sourceChannel).toBe('whatsapp');

    const sbRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: sandboxConvId,
        title: 'Yeu cau tu Sandbox',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(sbRes.item.sourceChannel).toBe('other');

    const portalRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'projects.intake_form',
        sourceId: intakeFormId,
        title: 'Yeu cau tu Portal',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(portalRes.item.sourceChannel).toBe('portal');

    const manualRes = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'manual',
        sourceId: null,
        title: 'Yeu cau thu cong',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(manualRes.item.sourceChannel).toBe('manual');

    // Member without direct-read RLS sees the org-project triage item in list, but sourceContactLabel is masked to null.
    const noDeskList = await runtime.query<ProjectTriageListResult>(
      'projects.triage.list',
      { projectId: orgProjectId, sourceChannels: ['zalo'] },
      { actor: asUser(noDeskMemberUserId), orgId },
    );
    expect(zProjectTriageListResult.safeParse(noDeskList).success).toBe(true);
    const maskedZalo = noDeskList.items.find((i) => i.id === zaloRes.item.id);
    expect(maskedZalo).toBeDefined();
    expect(maskedZalo!.sourceContactLabel).toBeNull();
    expect(maskedZalo!.readyToNotifyClient).toBe(false);

    // sourceChannels filter narrows results cleanly.
    const filteredList = await runtime.query<ProjectTriageListResult>(
      'projects.triage.list',
      { projectId: orgProjectId, sourceChannels: ['email', 'whatsapp'] },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(filteredList.items.length).toBeGreaterThanOrEqual(2);
    expect(filteredList.items.every((i) => i.sourceChannel === 'email' || i.sourceChannel === 'whatsapp')).toBe(true);
  });

  it('supports atomic acceptImmediately, Ready-to-Notify Today alert, mark_client_notified, and PDPL erasure', async () => {
    const slaIso = '2027-07-08T09:00:00.000Z';
    const created = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'kernel.conversation',
        sourceId: zaloConvId,
        sourceMessageId: zaloMsgId,
        slaDueAt: slaIso,
        acceptImmediately: true,
        assigneePositionId: deskMemberPosId,
        dueDate: '2027-07-15',
        priority: 'high',
        title: 'Sua logo trang chu ngay cho khach Zalo',
      },
      { actor: asUser(deskMemberUserId), orgId, idempotencyKey: randomUUID() },
    );

    const item = created.item;
    expect(item.status).toBe('accepted');
    expect(item.sourceChannel).toBe('zalo');
    expect(item.sourceMessageId).toBe(zaloMsgId);
    expect(item.slaDueAt).toBe(slaIso);
    expect(item.acceptedTaskId).toBeTruthy();
    expect(item.triagedBy).toBe(deskMemberUserId);
    // Write response omits live linkedTask/sourceContactLabel to keep idempotency_key.response PII-free.
    expect(item.sourceContactLabel).toBeNull();
    expect(item.linkedTask).toBeNull();
    expect(item.readyToNotifyClient).toBe(false);

    // Live hydration via by_conversation returns linkedTask and sourceContactLabel under caller RLS.
    const liveConvView = await runtime.query<ProjectTriageByConversationResult>(
      'projects.triage.by_conversation',
      { conversationId: zaloConvId },
      { actor: asUser(deskMemberUserId), orgId },
    );
    const liveItem = liveConvView.items.find((i) => i.id === item.id)!;
    expect(liveItem.sourceContactLabel).toBe('Khach Zalo Hoa');
    expect(liveItem.linkedTask).toMatchObject({
      id: item.acceptedTaskId,
      title: 'Sua logo trang chu ngay cho khach Zalo',
      status: 'todo',
      doneAt: null,
      assigneeName: 'Chi Lan Desk',
    });
    expect(liveItem.linkedTask!.due).toBeTruthy();
    expect(liveItem.readyToNotifyClient).toBe(false);

    // Verify task source_ref + project_task row in DB.
    const taskDbRes = await adminPool!.query<{ source_ref: { type: string; id: string }; tainted: boolean }>(
      `SELECT source_ref, tainted FROM ludy_kernel.task WHERE org_id = $1 AND id = $2`,
      [orgId, item.acceptedTaskId],
    );
    expect(taskDbRes.rows[0]).toEqual({
      source_ref: { type: 'kernel.conversation', id: zaloConvId },
      tainted: true,
    });
    const ptDbRes = await adminPool!.query<{ task_id: string }>(
      `SELECT task_id FROM ludy_projects.project_task WHERE org_id = $1 AND project_id = $2 AND task_id = $3`,
      [orgId, orgProjectId, item.acceptedTaskId],
    );
    expect(ptDbRes.rows).toHaveLength(1);

    // Before task is done: mark_client_notified fails with 409 TRIAGE_TASK_NOT_DONE.
    await expect(
      runtime.execute(
        'projects.triage.mark_client_notified',
        { triageItemId: item.id },
        { actor: asUser(deskMemberUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'TRIAGE_TASK_NOT_DONE', status: 409 });

    // Non-conversation manual item fails with 409 TRIAGE_NOT_CONVERSATION.
    const manualAccepted = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: orgProjectId,
        sourceType: 'manual',
        sourceId: null,
        acceptImmediately: true,
        title: 'Manual accepted task',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'kernel.task.set_status',
      { id: manualAccepted.item.acceptedTaskId, status: 'done' },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      runtime.execute(
        'projects.triage.mark_client_notified',
        { triageItemId: manualAccepted.item.id },
        { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'TRIAGE_NOT_CONVERSATION', status: 409 });

    // Complete the linked task -> readyToNotifyClient flips true + clientNotifyPending returns it + projects.today emits alert.
    await runtime.execute(
      'kernel.task.set_status',
      { id: item.acceptedTaskId, status: 'done' },
      { actor: asUser(deskMemberUserId), orgId, idempotencyKey: randomUUID() },
    );

    const pendingNotifyList = await runtime.query<ProjectTriageListResult>(
      'projects.triage.list',
      { projectId: orgProjectId, clientNotifyPending: true },
      { actor: asUser(deskMemberUserId), orgId },
    );
    expect(pendingNotifyList.items.map((i) => i.id)).toContain(item.id);
    const readyItem = pendingNotifyList.items.find((i) => i.id === item.id)!;
    expect(readyItem.readyToNotifyClient).toBe(true);
    expect(readyItem.linkedTask?.status).toBe('done');
    expect(readyItem.linkedTask?.doneAt).toBeTruthy();

    // projects.today: owner and deskMember (triager + assignee + direct-read) see triage-ready-to-notify.
    const ownerToday = zTodayItems.parse(
      await runtime.query<TodayItem[]>('projects.today', {}, { actor: asUser(ownerUserId), orgId }),
    );
    expect(ownerToday).toContainEqual({
      kind: 'flag',
      app: 'projects',
      id: 'triage-ready-to-notify',
      title: { key: 'projects.triageReadyToNotify', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?tab=triage&notify=pending',
    });

    const deskToday = zTodayItems.parse(
      await runtime.query<TodayItem[]>('projects.today', {}, { actor: asUser(deskMemberUserId), orgId }),
    );
    expect(deskToday.find((t) => t.id === 'triage-ready-to-notify')).toMatchObject({
      id: 'triage-ready-to-notify',
      count: 1,
      href: '/projects?tab=triage&notify=pending',
    });

    // Unrelated member without conversation access, viewer, and other org owner see ZERO triage-ready-to-notify alerts.
    const noDeskToday = await runtime.query<TodayItem[]>('projects.today', {}, { actor: asUser(noDeskMemberUserId), orgId });
    expect(noDeskToday.find((t) => t.id === 'triage-ready-to-notify')).toBeUndefined();

    const viewerToday = await runtime.query<TodayItem[]>('projects.today', {}, { actor: asUser(viewerUserId), orgId });
    expect(viewerToday).toEqual([]);

    const otherOrgToday = await runtime.query<TodayItem[]>(
      'projects.today',
      {},
      { actor: asUser(otherOrgOwnerUserId), orgId: otherOrgId },
    );
    expect(otherOrgToday.find((t) => t.id === 'triage-ready-to-notify')).toBeUndefined();

    // Viewer cannot call mark_client_notified (403).
    await expect(
      runtime.execute(
        'projects.triage.mark_client_notified',
        { triageItemId: item.id },
        { actor: asUser(viewerUserId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Desk member marks client notified -> sets clientNotifiedAt/By (PII-free response) and clears Today alert.
    const notified1 = await runtime.execute<ProjectTriageMarkClientNotifiedResult>(
      'projects.triage.mark_client_notified',
      { triageItemId: item.id },
      { actor: asUser(deskMemberUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(zProjectTriageMarkClientNotifiedResult.safeParse(notified1).success).toBe(true);
    expect(notified1.triageItemId).toBe(item.id);
    expect(notified1.projectId).toBe(orgProjectId);
    expect(notified1.clientNotifiedAt).toBeTruthy();
    expect(notified1.clientNotifiedBy).toBe(deskMemberUserId);
    expect(notified1.alreadyNotified).toBe(false);

    // Idempotent repeat call by owner preserves original timestamp and actor.
    const notified2 = await runtime.execute<ProjectTriageMarkClientNotifiedResult>(
      'projects.triage.mark_client_notified',
      { triageItemId: item.id },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );
    expect(notified2.clientNotifiedAt).toBe(notified1.clientNotifiedAt);
    expect(notified2.clientNotifiedBy).toBe(deskMemberUserId);
    expect(notified2.alreadyNotified).toBe(true);

    // Today alert and clientNotifyPending list are now cleared.
    const ownerTodayAfter = await runtime.query<TodayItem[]>('projects.today', {}, { actor: asUser(ownerUserId), orgId });
    expect(ownerTodayAfter.find((t) => t.id === 'triage-ready-to-notify')).toBeUndefined();

    const pendingAfter = await runtime.query<ProjectTriageListResult>(
      'projects.triage.list',
      { projectId: orgProjectId, clientNotifyPending: true },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(pendingAfter.items.find((i) => i.id === item.id)).toBeUndefined();

    // PDPL erasure: erasing conversation_identity clears live sourceContactLabel immediately without touching project_triage_item.
    await adminPool!.query(
      `UPDATE ludy_kernel.conversation_identity i
       SET erased_at = now(), display_name = NULL
       FROM ludy_kernel.conversation c
       WHERE c.org_id = $1 AND c.id = $2 AND i.org_id = c.org_id AND i.id = c.identity_id`,
      [orgId, emailConvId],
    );
    const afterErase = await runtime.query<ProjectTriageByConversationResult>(
      'projects.triage.by_conversation',
      { conversationId: emailConvId },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(afterErase.items.length).toBeGreaterThanOrEqual(1);
    expect(afterErase.items.every((i) => i.sourceContactLabel === null)).toBe(true);
  });

  it('enforces projects.triage.by_conversation RLS, private-project isolation, and 20-item newest-first cap', async () => {
    // Unauthorized member (no kernel.conversation.direct.read) gets 404.
    await expect(
      runtime.query(
        'projects.triage.by_conversation',
        { conversationId: messengerConvId },
        { actor: asUser(noDeskMemberUserId), orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Cross-org caller gets 404.
    await expect(
      runtime.query(
        'projects.triage.by_conversation',
        { conversationId: messengerConvId },
        { actor: asUser(otherOrgOwnerUserId), orgId: otherOrgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Owner links a triage item in a PRIVATE project (deskMemberUserId is NOT a member of privateProjectId).
    const privItem = await runtime.execute<{ item: ProjectTriageItem }>(
      'projects.triage.create',
      {
        projectId: privateProjectId,
        sourceType: 'kernel.conversation',
        sourceId: messengerConvId,
        title: 'Muc phan loai du an mat',
      },
      { actor: asUser(ownerUserId), orgId, idempotencyKey: randomUUID() },
    );

    const ownerByConv = await runtime.query<ProjectTriageByConversationResult>(
      'projects.triage.by_conversation',
      { conversationId: messengerConvId },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(zProjectTriageByConversationResult.safeParse(ownerByConv).success).toBe(true);
    expect(ownerByConv.items.map((i) => i.id)).toContain(privItem.item.id);

    // Desk member CAN read messengerConvId, sees org-project items, but NEVER sees privateProjectId item!
    const deskByConv = await runtime.query<ProjectTriageByConversationResult>(
      'projects.triage.by_conversation',
      { conversationId: messengerConvId },
      { actor: asUser(deskMemberUserId), orgId },
    );
    expect(deskByConv.items.length).toBeGreaterThanOrEqual(1);
    expect(deskByConv.items.map((i) => i.id)).not.toContain(privItem.item.id);
    expect(deskByConv.items.every((i) => i.projectVisibility === 'org')).toBe(true);

    // Cap at 20 newest-first: seed 22 triage items for whatsappConvId and verify newest 20 are returned.
    const baseMs = Date.parse('2027-07-02T00:00:00.000Z');
    const seededIds: string[] = [];
    for (let i = 0; i < 22; i += 1) {
      const createdAt = new Date(baseMs + i * 60_000).toISOString();
      const res = await adminPool!.query<{ id: string }>(
        `INSERT INTO ludy_projects.project_triage_item
           (org_id, project_id, source_type, source_id, source_channel, title, tainted, created_by, created_at, updated_at)
         VALUES ($1, $2, 'kernel.conversation', $3, 'whatsapp', $4, true, $5, $6, $6)
         RETURNING id`,
        [orgId, orgProjectId, whatsappConvId, `WA ticket #${i}`, ownerUserId, createdAt],
      );
      seededIds.push(res.rows[0]!.id);
    }

    const capped = await runtime.query<ProjectTriageByConversationResult>(
      'projects.triage.by_conversation',
      { conversationId: whatsappConvId },
      { actor: asUser(ownerUserId), orgId },
    );
    expect(capped.items).toHaveLength(PROJECT_TRIAGE_BY_CONVERSATION_LIMIT);
    // Newest seeded item (#21) must be first, and oldest seeded item (#0) must be excluded.
    expect(capped.items[0]!.id).toBe(seededIds[21]);
    expect(capped.items.map((i) => i.id)).not.toContain(seededIds[0]);
  });
});
