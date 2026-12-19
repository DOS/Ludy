// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 1 (#10400): PG17 DB + oRPC integration tests for Ludy Messenger <-> Projects & Notes
// 2-way deep link engine:
//   - messenger.message.get (channel + message RLS, reactions hydration, uniform 404, non-user 403)
//   - projects.task.from_messenger_message (tainted: true, structured JSONB source_ref, thread deep-link,
//     per-(orgId, projectId, messageId) idempotency with zero private-project oracle, labels, PII-free audit,
//     soft-deleted 409, archived project 409, MODULE_OFF 404)
//   - notes.note.from_messenger_thread (rootMessageId + channel window capture, maxMessages bound, deleted skip,
//     422 MESSENGER_THREAD_EMPTY, ADR-0037 fail-closed privacy for private/DM channels and private projects/tasks,
//     display_name-only Markdown with zero email leakage, tainted: true, ludy_notes.link rows, private audit redaction)
//   - projects.messenger.card_preview (mixed batch up to 20, live status/progress, display_name-only owners/assignees,
//     uniform card: null for private/le_scope/template/cross-org/missing IDs, strict zero-financial/PII allow-list)
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zMessengerMessageView,
  zNoteFromMessengerThreadResult,
  zProjectMessengerCardPreviewResult,
  zProjectTaskFromMessengerMessageResult,
  type MessengerChannelView,
  type MessengerMessageSendResult,
  type MessengerMessageView,
  type Note,
  type NoteFromMessengerThreadResult,
  type ProjectMessengerCardPreviewResult,
  type ProjectTaskFromMessengerMessageResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const FORBIDDEN_PREVIEW_KEYS = new Set([
  'budgetAmount',
  'budget_amount',
  'budgetCurrency',
  'budgetHours',
  'defaultHourlyCostRate',
  'default_hourly_cost_rate',
  'billableAmount',
  'billable_amount',
  'description',
  'email',
  'ownerEmail',
  'assigneeEmail',
  'notes',
  'privateNotes',
]);

async function expectDomainError(fn: () => Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await fn();
    expect.unreachable(`Expected DomainError(${code}, ${status})`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    const domainErr = err as DomainError;
    expect(domainErr.code).toBe(code);
    expect(domainErr.status).toBe(status);
  }
}

suite('Wave 33C Slice 1: Ludy Messenger <-> Projects & Notes 2-way deep link engine (#10400)', () => {
  const dbName = `ludy_test_w33c_s1_msg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoMessenger: Runtime;
  let rpcFull: ReturnType<typeof createRpcHandler>;

  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';

  interface TestUser {
    userId: string;
    email: string;
  }
  interface TestUsers {
    owner: TestUser;
    member: TestUser;
    nameless: TestUser;
    outsider: TestUser;
    limited: TestUser;
    otherOwner: TestUser;
  }

  let users!: TestUsers;
  let entityA = '';
  let entityB = '';
  let namedPosId = '';
  let namelessPosId = '';

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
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

  async function createPerson(tag: string, displayName: string | null): Promise<TestUser> {
    const email = `secret-${tag}-${randomUUID().slice(0, 8)}@w33c-bridge.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'w33c-test',
      subject: randomUUID(),
      email,
      name: displayName,
    });
    if (displayName === null) {
      await withAdmin((c) =>
        c.query('UPDATE ludy_kernel.user_account SET display_name = NULL WHERE id = $1', [userId]),
      );
    }
    return { userId, email };
  }

  const exec = <T>(
    targetOrgId: string,
    userId: string,
    command: string,
    input: unknown,
    rt: Runtime = rtFull,
  ) => rt.execute<T>(command, input, { actor: asUser(userId), orgId: targetOrgId, idempotencyKey: randomUUID() });

  const query = <T>(
    targetOrgId: string,
    userId: string,
    name: string,
    input: unknown,
    rt: Runtime = rtFull,
  ) => rt.query<T>(name, input, { actor: asUser(userId), orgId: targetOrgId });

  async function callRpc(
    path: string,
    input: unknown,
    who: { userId: string; email: string },
    targetSlug: string = orgSlug,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await rpcFull.handle(
      new Request(`https://api.ludy-test.example/api/rpc/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: who.userId,
            email: who.email,
            name: null,
            aal: 'aal1',
            sessionId: randomUUID(),
            mfaAt: null,
          },
          orgSlug: targetSlug,
        },
      },
    );
    expect(res.matched).toBe(true);
    const status = res.response?.status ?? 0;
    const body = (await res.response?.json().catch(() => ({}))) as Record<string, unknown>;
    return { status, body };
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

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'notes', 'messenger'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...notesCommands,
        ...messengerCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...notesQueries,
        ...messengerQueries,
      ],
    });

    const shippedNoMessenger = ['kernel', 'projects', 'notes'] as const;
    rtNoMessenger = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoMessenger }),
        ...projectsCommands,
        ...notesCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoMessenger,
            deployment: shippedNoMessenger,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
        ...notesQueries,
      ],
    });

    rpcFull = createRpcHandler(rtFull);

    users = {
      owner: await createPerson('owner', 'Minh Nguyen'),
      member: await createPerson('member', 'Lan Tran'),
      nameless: await createPerson('nameless', null),
      outsider: await createPerson('outsider', 'Hai Le'),
      limited: await createPerson('limited', 'Quang Pham'),
      otherOwner: await createPerson('other-owner', 'Other Org Owner'),
    };

    const created = await createOrg(rtFull, asUser(users.owner.userId), 'Wave 33C Messenger Bridge Org');
    orgId = created.orgId;
    orgSlug = created.slug;

    const createdOther = await createOrg(rtFull, asUser(users.otherOwner.userId), 'Wave 33C Foreign Org');
    otherOrgId = createdOther.orgId;

    await withAdmin(async (c) => {
      entityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;
      entityB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhanh B', 'branch', $2) RETURNING id`,
          [orgId, users.owner.userId],
        )
      ).rows[0]!.id;

      for (const [key, role] of [
        ['member', 'member'],
        ['nameless', 'member'],
        ['outsider', 'member'],
        ['limited', 'member'],
      ] as const) {
        await c.query(
          'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)',
          [orgId, users[key].userId, role],
        );
      }

      // Restrict `limited` to entityA (default) only so entityB tasks are hidden by le_scope RLS.
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, users.limited.userId, entityA, users.owner.userId],
      );

      namedPosId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, status)
           VALUES ($1, 'Delivery Lead', 'kernel', 'staff', $2, 'active') RETURNING id`,
          [orgId, users.member.userId],
        )
      ).rows[0]!.id;

      namelessPosId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_user_id, status)
           VALUES ($1, 'QA Support', 'kernel', 'staff', $2, 'active') RETURNING id`,
          [orgId, users.nameless.userId],
        )
      ).rows[0]!.id;
    });
  }, 300_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('enforces channel/message RLS, uniform 404, reactions hydration, and oRPC on messenger.message.get', async () => {
    const pubChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 'general-bridge',
      slug: 'general-bridge',
    });
    const privChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'private',
      name: 'secret-ops',
      slug: 'secret-ops',
    });
    await exec(orgId, users.owner.userId, 'messenger.member.add', {
      channelId: privChannel.id,
      userId: users.member.userId,
    });

    const pubMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      body: 'Chot lich giao hang thu 6',
    });
    await exec(orgId, users.member.userId, 'messenger.reaction.toggle', {
      messageId: pubMsg.message.id,
      emoji: '👍',
    });

    const privMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: privChannel.id,
      body: 'Thong tin noi bo rieng tu',
    });

    const dmChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.dm.open', {
      peerUserId: users.member.userId,
    });
    const dmMsg = await exec<MessengerMessageSendResult>(orgId, users.member.userId, 'messenger.message.send', {
      channelId: dmChannel.id,
      body: 'Tin nhan truc tiep 1-1',
    });

    // Member reads public message with hydrated reaction
    const fetchedPub = await query<MessengerMessageView>(orgId, users.member.userId, 'messenger.message.get', {
      channelId: pubChannel.id,
      messageId: pubMsg.message.id,
    });
    expect(fetchedPub.id).toBe(pubMsg.message.id);
    expect(fetchedPub.body).toBe('Chot lich giao hang thu 6');
    expect(fetchedPub.reactions).toEqual([{ emoji: '👍', count: 1, reactedByMe: true }]);

    // Private channel member reads; outsider gets uniform 404 NOT_FOUND
    const fetchedPriv = await query<MessengerMessageView>(orgId, users.member.userId, 'messenger.message.get', {
      channelId: privChannel.id,
      messageId: privMsg.message.id,
    });
    expect(fetchedPriv.id).toBe(privMsg.message.id);

    await expectDomainError(
      () =>
        query(orgId, users.outsider.userId, 'messenger.message.get', {
          channelId: privChannel.id,
          messageId: privMsg.message.id,
        }),
      'NOT_FOUND',
      404,
    );

    // DM participant reads; outsider gets 404 NOT_FOUND
    const fetchedDm = await query<MessengerMessageView>(orgId, users.owner.userId, 'messenger.message.get', {
      channelId: dmChannel.id,
      messageId: dmMsg.message.id,
    });
    expect(fetchedDm.id).toBe(dmMsg.message.id);
    await expectDomainError(
      () =>
        query(orgId, users.outsider.userId, 'messenger.message.get', {
          channelId: dmChannel.id,
          messageId: dmMsg.message.id,
        }),
      'NOT_FOUND',
      404,
    );

    // Mismatched channelId + messageId returns 404 NOT_FOUND
    await expectDomainError(
      () =>
        query(orgId, users.owner.userId, 'messenger.message.get', {
          channelId: pubChannel.id,
          messageId: privMsg.message.id,
        }),
      'NOT_FOUND',
      404,
    );

    // Cross-org lookup returns 404 NOT_FOUND
    await expectDomainError(
      () =>
        query(otherOrgId, users.otherOwner.userId, 'messenger.message.get', {
          channelId: pubChannel.id,
          messageId: pubMsg.message.id,
        }),
      'NOT_FOUND',
      404,
    );

    // Non-user actor is rejected with 403 FORBIDDEN
    await expectDomainError(
      () =>
        rtFull.query(
          'messenger.message.get',
          { channelId: pubChannel.id, messageId: pubMsg.message.id },
          { actor: { type: 'system', component: 'test.worker' }, orgId },
        ),
      'FORBIDDEN',
      403,
    );

    // oRPC messenger.messageGet round-trip
    const rpcRes = await callRpc(
      'messenger/messageGet',
      { channelId: pubChannel.id, messageId: pubMsg.message.id },
      users.member,
    );
    expect(rpcRes.status).toBe(200);
    const parsed = zMessengerMessageView.parse(rpcRes.body.json);
    expect(parsed.id).toBe(pubMsg.message.id);
  });

  it('converts Messenger messages to tainted project tasks with private-project-safe idempotency, PII-free audit, and MODULE_OFF', async () => {
    const channel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 'delivery-tasks',
      slug: 'delivery-tasks',
    });
    const secretBody = 'Kiem tra hop dong khach hang Acme 0901234567\nChi tiet giao hang dot 2';
    const sent = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: channel.id,
      body: secretBody,
    });
    const deletedMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: channel.id,
      body: 'Tin nhan se bi xoa',
    });
    await exec(orgId, users.owner.userId, 'messenger.message.delete', { messageId: deletedMsg.message.id });

    const sharedProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Shared Delivery Project',
      visibility: 'org',
    });
    const privateProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Private Executive Project',
      visibility: 'private',
    });
    const archivedProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Archived Project',
      visibility: 'org',
    });
    await exec(orgId, users.owner.userId, 'projects.project.archive', {
      projectId: archivedProject.projectId,
    });

    const label = await exec<{ label: { id: string } }>(orgId, users.owner.userId, 'projects.label.create', {
      projectId: sharedProject.projectId,
      name: 'Messenger',
      colorToken: 'primary',
    });

    // MODULE_OFF when Messenger is uninstalled
    await expectDomainError(
      () =>
        exec(
          orgId,
          users.owner.userId,
          'projects.task.from_messenger_message',
          {
            projectId: sharedProject.projectId,
            channelId: channel.id,
            messageId: sent.message.id,
          },
          rtNoMessenger,
        ),
      'MODULE_OFF',
      404,
    );

    // MODULE_OFF when Messenger is disabled for the org via kernel.org.set_app
    await exec(orgId, users.owner.userId, 'kernel.org.set_app', { module: 'messenger', enabled: false });
    try {
      await expectDomainError(
        () =>
          exec(orgId, users.owner.userId, 'projects.task.from_messenger_message', {
            projectId: sharedProject.projectId,
            channelId: channel.id,
            messageId: sent.message.id,
          }),
        'MODULE_OFF',
        404,
      );
    } finally {
      await exec(orgId, users.owner.userId, 'kernel.org.set_app', { module: 'messenger', enabled: true });
    }

    // Outsider cannot convert a message from a private channel they are not a member of (404 NOT_FOUND)
    const privOnlyChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'private',
      name: 'owner-only-tasks',
      slug: 'owner-only-tasks',
    });
    const privOnlyMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: privOnlyChannel.id,
      body: 'Private channel action item',
    });
    await expectDomainError(
      () =>
        exec(orgId, users.outsider.userId, 'projects.task.from_messenger_message', {
          projectId: sharedProject.projectId,
          channelId: privOnlyChannel.id,
          messageId: privOnlyMsg.message.id,
        }),
      'NOT_FOUND',
      404,
    );

    // Soft-deleted message rejected with 409 MESSENGER_MESSAGE_DELETED
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'projects.task.from_messenger_message', {
          projectId: sharedProject.projectId,
          channelId: channel.id,
          messageId: deletedMsg.message.id,
        }),
      'MESSENGER_MESSAGE_DELETED',
      409,
    );

    // Archived project rejected with 409 PROJECT_ARCHIVED
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'projects.task.from_messenger_message', {
          projectId: archivedProject.projectId,
          channelId: channel.id,
          messageId: sent.message.id,
        }),
      'PROJECT_ARCHIVED',
      409,
    );

    // Convert message into private project first (owner only)
    const privCreated = await exec<ProjectTaskFromMessengerMessageResult>(
      orgId,
      users.owner.userId,
      'projects.task.from_messenger_message',
      {
        projectId: privateProject.projectId,
        channelId: channel.id,
        messageId: sent.message.id,
        priority: 'high',
      },
    );
    expect(privCreated.alreadyExisted).toBe(false);
    expect(privCreated.threadPath).toBe(`/messenger/${channel.id}?message=${sent.message.id}`);

    // Repeat conversion in the SAME private project (new idempotencyKey) returns alreadyExisted: true without duplicates
    const privRepeat = await exec<ProjectTaskFromMessengerMessageResult>(
      orgId,
      users.owner.userId,
      'projects.task.from_messenger_message',
      {
        projectId: privateProject.projectId,
        channelId: channel.id,
        messageId: sent.message.id,
      },
    );
    expect(privRepeat.alreadyExisted).toBe(true);
    expect(privRepeat.taskId).toBe(privCreated.taskId);
    expect(privRepeat.projectTaskId).toBe(privCreated.projectTaskId);

    // Outsider converts the SAME message into the shared project via oRPC:
    // strictly per-(orgId, projectId, messageId), so zero collision or private-project existence oracle!
    const rpcRes = await callRpc(
      'projects/messenger/taskFromMessage',
      {
        idempotencyKey: randomUUID(),
        projectId: sharedProject.projectId,
        channelId: channel.id,
        messageId: sent.message.id,
        assigneePositionId: namedPosId,
        priority: 'urgent',
        issueType: 'bug',
        labelIds: [label.label.id],
      },
      users.outsider,
    );
    expect(rpcRes.status).toBe(200);
    const sharedCreated = zProjectTaskFromMessengerMessageResult.parse(rpcRes.body.json);
    expect(sharedCreated.alreadyExisted).toBe(false);
    expect(sharedCreated.taskId).not.toBe(privCreated.taskId);
    expect(sharedCreated.threadPath).toBe(`/messenger/${channel.id}?message=${sent.message.id}`);

    // Verify tainted: true, structured JSONB source_ref, description thread deep-link, and attached label
    await withAdmin(async (c) => {
      const taskRow = (
        await c.query<{
          title: string;
          description: string | null;
          tainted: boolean;
          source_ref: Record<string, unknown> | null;
        }>(
          'SELECT title, description, tainted, source_ref FROM ludy_kernel.task WHERE org_id = $1 AND id = $2',
          [orgId, sharedCreated.taskId],
        )
      ).rows[0]!;
      expect(taskRow.tainted).toBe(true);
      expect(taskRow.title).toBe('Kiem tra hop dong khach hang Acme 0901234567');
      expect(taskRow.description).toContain(`/messenger/${channel.id}?message=${sent.message.id}`);
      expect(taskRow.source_ref).toEqual({
        type: 'messenger.message',
        id: sent.message.id,
        channelId: channel.id,
        ref: `messenger_message:${sent.message.id}`,
        noteFromSource: true,
        titleFromSource: true,
      });

      const labelLink = await c.query<{ label_id: string }>(
        'SELECT label_id FROM ludy_projects.project_task_label WHERE org_id = $1 AND project_task_id = $2',
        [orgId, sharedCreated.projectTaskId],
      );
      expect(labelLink.rows.map((r) => r.label_id)).toEqual([label.label.id]);

      // PII-free audit check: zero cleartext message body or task title in audit_event detail
      const auditRows = await c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.task.from_messenger_message'`,
        [orgId],
      );
      expect(auditRows.rows.length).toBeGreaterThanOrEqual(3);
      const serializedAudit = JSON.stringify(auditRows.rows);
      expect(serializedAudit).not.toContain('0901234567');
      expect(serializedAudit).not.toContain('Kiem tra hop dong');
      expect(serializedAudit).not.toContain('Chi tiet giao hang');
    });
  });

  it('saves Messenger threads to Notes with ADR-0037 fail-closed privacy, display_name-only Markdown, links, and private audit redaction', async () => {
    const pubChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 'product-sync',
      slug: 'product-sync',
    });
    const emptyChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 'empty-room',
      slug: 'empty-room',
    });
    const privChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'private',
      name: 'board-private',
      slug: 'board-private',
    });
    await exec(orgId, users.owner.userId, 'messenger.member.add', {
      channelId: privChannel.id,
      userId: users.member.userId,
    });
    const dmChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.dm.open', {
      peerUserId: users.member.userId,
    });

    const orgProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Org Roadmap Project',
      visibility: 'org',
    });
    const privateProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Confidential M&A Project',
      visibility: 'private',
    });
    const privProjectTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: privateProject.projectId,
      title: 'Confidential task',
      assigneePositionId: null,
    });
    const orgProjectTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: orgProject.projectId,
      title: 'Public roadmap task',
      assigneePositionId: null,
    });

    // Seed public thread with named member, nameless member (NULL display_name), and soft-deleted reply
    const rootMsg = await exec<MessengerMessageSendResult>(orgId, users.member.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      body: 'Bat dau thao luan ke hoach Q3',
    });
    const reply1 = await exec<MessengerMessageSendResult>(orgId, users.nameless.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: 'Toi da kiem tra tien do phia QA',
    });
    const deletedReply = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: 'Tin nhan nay da xoa va khong duoc luu',
    });
    await exec(orgId, users.owner.userId, 'messenger.message.delete', { messageId: deletedReply.message.id });
    const reply2 = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: 'Chot moc ra mat ngay 15',
    });
    expect(reply1.message.id).toBeTruthy();
    expect(reply2.message.id).toBeTruthy();

    await exec(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: privChannel.id,
      body: 'Noi dung kenh rieng tu',
    });
    await exec(orgId, users.member.userId, 'messenger.message.send', {
      channelId: dmChannel.id,
      body: 'Noi dung DM 1-1',
    });

    // MODULE_OFF when Messenger is uninstalled
    await expectDomainError(
      () =>
        exec(
          orgId,
          users.owner.userId,
          'notes.note.from_messenger_thread',
          { channelId: pubChannel.id },
          rtNoMessenger,
        ),
      'MODULE_OFF',
      404,
    );

    // Empty channel returns 422 MESSENGER_THREAD_EMPTY
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: emptyChannel.id,
        }),
      'MESSENGER_THREAD_EMPTY',
      422,
    );

    // ADR-0037 fail-closed: private channel + visibility: 'org' -> 422 MESSENGER_PRIVATE_THREAD_NOTE_VISIBILITY
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: privChannel.id,
          visibility: 'org',
        }),
      'MESSENGER_PRIVATE_THREAD_NOTE_VISIBILITY',
      422,
    );

    // ADR-0037 fail-closed: DM channel + visibility: 'org' -> 422 MESSENGER_PRIVATE_THREAD_NOTE_VISIBILITY
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: dmChannel.id,
          visibility: 'org',
        }),
      'MESSENGER_PRIVATE_THREAD_NOTE_VISIBILITY',
      422,
    );

    // ADR-0037 fail-closed: public channel + private project + visibility: 'org' -> 422 NOTE_PRIVATE_PROJECT_VISIBILITY
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: pubChannel.id,
          rootMessageId: rootMsg.message.id,
          visibility: 'org',
          projectId: privateProject.projectId,
        }),
      'NOTE_PRIVATE_PROJECT_VISIBILITY',
      422,
    );

    // ADR-0037 fail-closed: public channel + task belonging to private project + visibility: 'org' -> 422
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: pubChannel.id,
          rootMessageId: rootMsg.message.id,
          visibility: 'org',
          taskId: privProjectTask.taskId,
        }),
      'NOTE_PRIVATE_PROJECT_VISIBILITY',
      422,
    );

    // ADR-0037 fail-closed: public channel + org projectId + task belonging to a DIFFERENT private project -> 422
    await expectDomainError(
      () =>
        exec(orgId, users.owner.userId, 'notes.note.from_messenger_thread', {
          channelId: pubChannel.id,
          rootMessageId: rootMsg.message.id,
          visibility: 'org',
          projectId: orgProject.projectId,
          taskId: privProjectTask.taskId,
        }),
      'NOTE_PRIVATE_PROJECT_VISIBILITY',
      422,
    );

    // Valid org-visible note from public thread linked to org project + task via oRPC
    const orgRpc = await callRpc(
      'notes/fromMessengerThread',
      {
        idempotencyKey: randomUUID(),
        channelId: pubChannel.id,
        rootMessageId: rootMsg.message.id,
        maxMessages: 10,
        title: 'Bien ban Q3 tu Messenger',
        visibility: 'org',
        tags: ['Messenger', 'Q3'],
        projectId: orgProject.projectId,
        taskId: orgProjectTask.taskId,
      },
      users.owner,
    );
    expect(orgRpc.status).toBe(200);
    const orgSaved = zNoteFromMessengerThreadResult.parse(orgRpc.body.json);
    expect(orgSaved.visibility).toBe('org');
    expect(orgSaved.capturedCount).toBe(3); // root + 2 live replies (deleted reply skipped)
    expect(orgSaved.linkedProjectId).toBe(orgProject.projectId);
    expect(orgSaved.linkedTaskId).toBe(orgProjectTask.taskId);

    const fetchedOrgNote = await query<Note>(orgId, users.member.userId, 'notes.note.get', {
      noteId: orgSaved.noteId,
    });
    expect(fetchedOrgNote.tainted).toBe(true);
    expect(fetchedOrgNote.body).toContain('Lan Tran');
    expect(fetchedOrgNote.body).toContain('Minh Nguyen');
    expect(fetchedOrgNote.body).toContain('Thành viên');
    expect(fetchedOrgNote.body).toContain('Bat dau thao luan ke hoach Q3');
    expect(fetchedOrgNote.body).toContain('Toi da kiem tra tien do phia QA');
    expect(fetchedOrgNote.body).toContain('Chot moc ra mat ngay 15');
    expect(fetchedOrgNote.body).not.toContain('Tin nhan nay da xoa');
    // Zero email leakage even for user with NULL display_name!
    expect(fetchedOrgNote.body).not.toContain(users.nameless.email);
    expect(fetchedOrgNote.body).not.toContain(users.member.email);
    expect(fetchedOrgNote.body).not.toContain(users.owner.email);
    expect(fetchedOrgNote.body).not.toContain('@w33c-bridge.test');

    // Verify ludy_notes.link rows for project + task
    await withAdmin(async (c) => {
      const links = await c.query<{ target_type: string; target_id: string }>(
        'SELECT target_type, target_id FROM ludy_notes.link WHERE org_id = $1 AND note_id = $2 ORDER BY target_type ASC',
        [orgId, orgSaved.noteId],
      );
      expect(links.rows).toEqual([
        { target_type: 'kernel.task', target_id: orgProjectTask.taskId },
        { target_type: 'projects.project', target_id: orgProject.projectId },
      ]);
    });

    // Valid private note from private channel linked to private project: verifies private audit redaction
    const secretTitle = 'Ghi chu bi mat M&A Project Alpha';
    const privSaved = await exec<NoteFromMessengerThreadResult>(
      orgId,
      users.owner.userId,
      'notes.note.from_messenger_thread',
      {
        channelId: privChannel.id,
        title: secretTitle,
        visibility: 'private',
        projectId: privateProject.projectId,
        taskId: privProjectTask.taskId,
      },
    );
    expect(privSaved.visibility).toBe('private');
    expect(privSaved.capturedCount).toBe(1);

    await withAdmin(async (c) => {
      const auditRow = (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event
            WHERE org_id = $1
              AND command = 'notes.note.from_messenger_thread'
              AND detail->>'noteId' = $2`,
          [orgId, privSaved.noteId],
        )
      ).rows[0]!;
      const serialized = JSON.stringify(auditRow.detail);
      expect(serialized).not.toContain(secretTitle);
      expect(serialized).not.toContain(privChannel.id);
      expect(serialized).not.toContain(privateProject.projectId);
      expect(serialized).not.toContain(privProjectTask.taskId);
      expect(auditRow.detail.source).toBe('private');
      expect(auditRow.detail.linkedProject).toBe('private');
      expect(auditRow.detail.linkedTask).toBe('private');
    });
  });

  it('resolves batched project & task cards via projects.messenger.card_preview with RLS, le_scope, zero oracle, and zero financial/PII leakage', async () => {
    const orgProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Client Website Revamp',
      description: 'Internal margin note: keep 65% gross margin',
      visibility: 'org',
      billingMode: 'fixed_fee',
      budgetAmount: '250000000',
      budgetCurrency: 'VND',
      defaultHourlyCostRate: '850000',
      healthStatus: 'on_track',
    });
    const privProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Hidden Executive Plan',
      visibility: 'private',
    });
    const templateProject = await exec<{ templateId: string }>(orgId, users.owner.userId, 'projects.template.create', {
      name: 'Standard Launch Template',
      sourceProjectId: orgProject.projectId,
    });
    const foreignProject = await exec<{ projectId: string }>(
      otherOrgId,
      users.otherOwner.userId,
      'projects.project.create',
      {
        name: 'Foreign Org Project',
        visibility: 'org',
      },
    );

    const openTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: orgProject.projectId,
      title: 'Thiet ke giao dien trang chu',
      description: 'Private internal implementation notes',
      assigneePositionId: namedPosId,
      priority: 'high',
      issueType: 'feature',
    });
    const namelessAssigneeTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: orgProject.projectId,
      title: 'Kiem thu tu dong',
      assigneePositionId: namelessPosId,
      priority: 'medium',
    });
    const doneTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: orgProject.projectId,
      title: 'Chot wireframe',
      assigneePositionId: null,
    });
    await exec(orgId, users.owner.userId, 'kernel.task.set_status', { id: doneTask.taskId, status: 'done' });

    const privTask = await exec<{ taskId: string }>(orgId, users.owner.userId, 'projects.task.create', {
      projectId: privProject.projectId,
      title: 'Secret private task',
      assigneePositionId: null,
    });

    // Insert a task scoped to entityB (immutable on INSERT) and attach to orgProject so `limited`
    // (restricted to entityA) cannot see it via le_scope RLS.
    const entityBTaskId = await withAdmin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.task (org_id, title, source, created_by_type, legal_entity_id, status)
             VALUES ($1, 'BI_MAT_ENTITY_B_TASK', 'human', 'user', $2, 'todo') RETURNING id`,
            [orgId, entityB],
          )
        ).rows[0]!.id,
    );
    await exec(orgId, users.owner.userId, 'projects.task.add', {
      projectId: orgProject.projectId,
      taskId: entityBTaskId,
    });

    const missingId = randomUUID();
    const batchItems = [
      { kind: 'project' as const, id: orgProject.projectId },
      { kind: 'project' as const, id: privProject.projectId },
      { kind: 'project' as const, id: templateProject.templateId },
      { kind: 'project' as const, id: foreignProject.projectId },
      { kind: 'project' as const, id: missingId },
      { kind: 'task' as const, id: openTask.taskId },
      { kind: 'task' as const, id: namelessAssigneeTask.taskId },
      { kind: 'task' as const, id: privTask.taskId },
      { kind: 'task' as const, id: entityBTaskId },
      { kind: 'task' as const, id: missingId },
    ];

    // Owner sees org + private projects and tasks, but template/foreign/missing resolve uniformly to card: null
    const ownerRpc = await callRpc('projects/messenger/cardPreview', { items: batchItems }, users.owner);
    expect(ownerRpc.status).toBe(200);
    const ownerRes = zProjectMessengerCardPreviewResult.parse(ownerRpc.body.json);
    expect(ownerRes.items).toHaveLength(batchItems.length);

    const orgCard = ownerRes.items[0]!.card;
    expect(orgCard?.kind).toBe('project');
    if (orgCard?.kind === 'project') {
      expect(orgCard.name).toBe('Client Website Revamp');
      expect(orgCard.ownerDisplayName).toBe('Minh Nguyen');
      expect(orgCard.openTaskCount).toBe(3);
      expect(orgCard.doneTaskCount).toBe(1);
      expect(orgCard.totalTaskCount).toBe(4);
      expect(orgCard.href).toBe(`/projects/${orgProject.projectId}`);
    }
    expect(ownerRes.items[1]!.card?.kind).toBe('project'); // owner sees private project
    expect(ownerRes.items[2]!.card).toBeNull(); // template project hidden
    expect(ownerRes.items[3]!.card).toBeNull(); // foreign org hidden
    expect(ownerRes.items[4]!.card).toBeNull(); // missing project -> null

    const openTaskCard = ownerRes.items[5]!.card;
    expect(openTaskCard?.kind).toBe('task');
    if (openTaskCard?.kind === 'task') {
      expect(openTaskCard.title).toBe('Thiet ke giao dien trang chu');
      expect(openTaskCard.assigneeDisplayName).toBe('Lan Tran');
      expect(openTaskCard.priority).toBe('high');
      expect(openTaskCard.issueType).toBe('feature');
      expect(openTaskCard.href).toBe(`/projects/${orgProject.projectId}?task=${openTask.taskId}`);
    }

    // Nameless assignee returns null (NEVER falls back to email!)
    const namelessCard = ownerRes.items[6]!.card;
    expect(namelessCard?.kind).toBe('task');
    if (namelessCard?.kind === 'task') {
      expect(namelessCard.assigneeDisplayName).toBeNull();
    }
    expect(ownerRes.items[7]!.card?.kind).toBe('task'); // owner sees private task
    expect(ownerRes.items[8]!.card?.kind).toBe('task'); // owner sees entityB task
    expect(ownerRes.items[9]!.card).toBeNull(); // missing task -> null

    // Strict payload allow-list & zero financial/PII leakage across the entire response
    const serialized = JSON.stringify(ownerRes);
    expect(serialized).not.toContain('250000000');
    expect(serialized).not.toContain('850000');
    expect(serialized).not.toContain('gross margin');
    expect(serialized).not.toContain('Private internal implementation notes');
    expect(serialized).not.toContain('@w33c-bridge.test');
    for (const entry of ownerRes.items) {
      if (entry.card !== null) {
        for (const key of Object.keys(entry.card)) {
          expect(FORBIDDEN_PREVIEW_KEYS.has(key)).toBe(false);
        }
      }
    }

    // Outsider gets card: null for private project and private task (uniform, zero existence oracle)
    const outsiderRes = await query<ProjectMessengerCardPreviewResult>(
      orgId,
      users.outsider.userId,
      'projects.messenger.card_preview',
      { items: batchItems },
    );
    expect(outsiderRes.items[0]!.card?.kind).toBe('project');
    expect(outsiderRes.items[1]!.card).toBeNull();
    expect(outsiderRes.items[7]!.card).toBeNull();

    // `limited` (restricted to entityA) sees entityA openTask, gets card: null for entityBTask,
    // and orgProject counts exclude entityBTask!
    const limitedRes = await query<ProjectMessengerCardPreviewResult>(
      orgId,
      users.limited.userId,
      'projects.messenger.card_preview',
      { items: batchItems },
    );
    expect(limitedRes.items[5]!.card?.kind).toBe('task');
    expect(limitedRes.items[8]!.card).toBeNull();
    expect(JSON.stringify(limitedRes)).not.toContain('BI_MAT_ENTITY_B_TASK');
    const limitedOrgCard = limitedRes.items[0]!.card;
    expect(limitedOrgCard?.kind).toBe('project');
    if (limitedOrgCard?.kind === 'project') {
      expect(limitedOrgCard.openTaskCount).toBe(2);
      expect(limitedOrgCard.doneTaskCount).toBe(1);
      expect(limitedOrgCard.totalTaskCount).toBe(3);
    }

    // Rejects batches > 20 items
    const tooMany = Array.from({ length: 21 }, () => ({ kind: 'project' as const, id: orgProject.projectId }));
    await expect(
      query(orgId, users.owner.userId, 'projects.messenger.card_preview', { items: tooMany }),
    ).rejects.toThrow();
  });
});
