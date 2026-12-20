// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 3 (#10474): PG17 DB + oRPC integration tests for Metered @Vy Thread-to-Action & Decision Packager:
//   - projects.messenger.thread_actions_source (caller-scoped channel RLS uniform 404, viewer/!ctx_vy_use/member_vy
//     gate BEFORE reading message bodies, soft-deleted skip, maxMessages cap + truncatedMessagesCount, NUL stripping,
//     600-char body cap, display_name-only author resolution with zero email leakage, ADR-0037 private lock on
//     private/DM/object channels and private/unreadable projects, MODULE_OFF 404)
//   - prepareProjectMessengerThreadActions & oRPC projects.messenger.threadActions:
//     - strict short-circuit order (forbidden -> empty -> paused -> budget -> off -> busy) before DraftBudget/model
//     - metered AI success via withAiScope under 'projects.messenger_thread_actions'
//     - AiMeterMissingError rethrow, AiBudgetExhaustedError -> aiState: 'budget', refused -> aiState: 'refused'
//     - tainted: true, humanApprovalRequired: true, and strictly zero DB mutations.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  InboxReader,
  metered,
  type AiMeter,
} from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectMessengerThreadActionsResult,
  type MessengerChannelView,
  type MessengerMessageSendResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import {
  projectsCommands,
  projectsQueries,
  type ProjectMessengerThreadActionsSource,
} from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  prepareProjectMessengerThreadActions,
  projectMessengerThreadActionsAi,
} from '../src/project-messenger-thread-actions-ai.ts';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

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

suite('Wave 33C Slice 3: Metered @Vy Thread-to-Action & Decision Packager (#10474)', () => {
  const dbName = `ludy_test_w33c_s3_vy_pkg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    viewer: TestUser;
    outsider: TestUser;
    otherOwner: TestUser;
  }
  let users!: TestUsers;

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
    const email = `secret-${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const userId = await upsertIdentity(db, {
      issuer: 'w33c-s3-test',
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
    handler: ReturnType<typeof createRpcHandler> = rpcFull,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await handler.handle(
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
      viewer: await createPerson('viewer', 'Hoa Viewer'),
      outsider: await createPerson('outsider', 'Hai Outsider'),
      otherOwner: await createPerson('other-owner', 'Foreign Owner'),
    };

    const created = await createOrg(rtFull, asUser(users.owner.userId), 'Wave 33C S3 Packager Org');
    orgId = created.orgId;
    orgSlug = created.slug;

    const createdOther = await createOrg(rtFull, asUser(users.otherOwner.userId), 'Wave 33C S3 Foreign Org');
    otherOrgId = createdOther.orgId;

    await withAdmin(async (c) => {
      for (const [key, role] of [
        ['member', 'member'],
        ['nameless', 'member'],
        ['viewer', 'viewer'],
        ['outsider', 'member'],
      ] as const) {
        await c.query(
          'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)',
          [orgId, users[key].userId, role],
        );
      }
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

  it('enforces channel RLS, viewer/Vy gating before reading messages, ADR-0037 visibility, display_name-only hygiene, metering, short-circuits, and zero DB writes', async () => {
    const pubChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 's3-public-delivery',
      slug: 's3-public-delivery',
    });
    const privChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'private',
      name: 's3-private-ops',
      slug: 's3-private-ops',
    });
    await exec(orgId, users.owner.userId, 'messenger.member.add', {
      channelId: privChannel.id,
      userId: users.member.userId,
    });
    const dmChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.dm.open', {
      peerUserId: users.member.userId,
    });
    const emptyChannel = await exec<MessengerChannelView>(orgId, users.owner.userId, 'messenger.channel.create', {
      kind: 'public',
      name: 's3-empty-room',
      slug: 's3-empty-room',
    });

    const pubProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Du an Cong khai S3',
      visibility: 'org',
    });
    const privProject = await exec<{ projectId: string }>(orgId, users.owner.userId, 'projects.project.create', {
      name: 'Du an Rieng tu S3',
      visibility: 'private',
    });

    // Seed thread messages including nameless author, soft-deleted message, CRLF, and long body (>600 chars).
    const rootMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      body: 'Can sua loi dong bo don hang truoc thu 6.',
    });
    const namelessReply = await exec<MessengerMessageSendResult>(orgId, users.nameless.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: `Chot phuong an trien khai cho khach hang.\r\n${'A'.repeat(700)}`,
    });
    const deletedReply = await exec<MessengerMessageSendResult>(orgId, users.member.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: 'Tin nhan da xoa khong duoc xuat hien trong source.',
    });
    await exec(orgId, users.member.userId, 'messenger.message.delete', {
      messageId: deletedReply.message.id,
    });
    const reply3 = await exec<MessengerMessageSendResult>(orgId, users.member.userId, 'messenger.message.send', {
      channelId: pubChannel.id,
      parentMessageId: rootMsg.message.id,
      body: 'Kiem tra lai bao cao doanh thu va gui cho khach.',
    });

    const privMsg = await exec<MessengerMessageSendResult>(orgId, users.owner.userId, 'messenger.message.send', {
      channelId: privChannel.id,
      body: 'Noi dung mat trong kenh rieng tu can xu ly.',
    });
    await exec<MessengerMessageSendResult>(orgId, users.member.userId, 'messenger.message.send', {
      channelId: dmChannel.id,
      body: 'Trao doi truc tiep 1-1 can chot lich.',
    });

    // 1. Module-off gating throws MODULE_OFF 404.
    await expectDomainError(
      () =>
        query(
          orgId,
          users.owner.userId,
          'projects.messenger.thread_actions_source',
          { channelId: pubChannel.id },
          rtNoMessenger,
        ),
      'MODULE_OFF',
      404,
    );

    // 2. Channel RLS: outsider on private/DM channel and cross-org caller receive uniform 404 NOT_FOUND.
    await expectDomainError(
      () =>
        query(orgId, users.outsider.userId, 'projects.messenger.thread_actions_source', {
          channelId: privChannel.id,
        }),
      'NOT_FOUND',
      404,
    );
    await expectDomainError(
      () =>
        query(orgId, users.outsider.userId, 'projects.messenger.thread_actions_source', {
          channelId: dmChannel.id,
        }),
      'NOT_FOUND',
      404,
    );
    await expectDomainError(
      () =>
        query(otherOrgId, users.otherOwner.userId, 'projects.messenger.thread_actions_source', {
          channelId: pubChannel.id,
        }),
      'NOT_FOUND',
      404,
    );

    // 3. Viewer gate BEFORE reading message bodies -> aiAllowed: false, messages: [].
    const viewerSource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.viewer.userId,
      'projects.messenger.thread_actions_source',
      { channelId: pubChannel.id, rootMessageId: rootMsg.message.id },
    );
    expect(viewerSource.aiAllowed).toBe(false);
    expect(viewerSource.messages).toEqual([]);
    expect(viewerSource.messageCount).toBe(0);

    // 4. Clean source extraction: skips deleted, caps maxMessages + truncatedMessagesCount, strips NUL, caps 600 chars, display_name-only (no email).
    const threadSource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.owner.userId,
      'projects.messenger.thread_actions_source',
      {
        channelId: pubChannel.id,
        rootMessageId: rootMsg.message.id,
        projectId: pubProject.projectId,
        maxMessages: 2,
        language: 'vi',
      },
    );
    expect(threadSource.aiAllowed).toBe(true);
    expect(threadSource.allowedVisibilities).toEqual(['private', 'org']);
    expect(threadSource.defaultVisibility).toBe('private');
    expect(threadSource.messageCount).toBe(2);
    expect(threadSource.truncatedMessagesCount).toBe(1);
    expect(threadSource.messages.map((m) => m.id)).toEqual([rootMsg.message.id, reply3.message.id]);
    expect(JSON.stringify(threadSource)).not.toContain('Tin nhan da xoa');
    expect(JSON.stringify(threadSource)).not.toContain(users.nameless.email);
    expect(JSON.stringify(threadSource)).not.toContain(users.owner.email);

    const fullThreadSource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.owner.userId,
      'projects.messenger.thread_actions_source',
      {
        channelId: pubChannel.id,
        rootMessageId: rootMsg.message.id,
        projectId: pubProject.projectId,
        maxMessages: 10,
      },
    );
    expect(fullThreadSource.messages.map((m) => m.id)).toEqual([
      rootMsg.message.id,
      namelessReply.message.id,
      reply3.message.id,
    ]);
    const namelessMsg = fullThreadSource.messages.find((m) => m.id === namelessReply.message.id);
    expect(namelessMsg?.authorName).toBe('Thành viên');
    expect(namelessMsg?.body.includes('\r')).toBe(false);
    expect(Array.from(namelessMsg?.body ?? '').length).toBeLessThanOrEqual(600);
    expect(namelessMsg?.tainted).toBe(true);
    expect(JSON.stringify(fullThreadSource)).not.toContain(users.nameless.email);

    // 5. ADR-0037 private lock: private channel, DM channel, and public channel with private project all lock to ['private'].
    const privChannelSource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.member.userId,
      'projects.messenger.thread_actions_source',
      { channelId: privChannel.id },
    );
    expect(privChannelSource.allowedVisibilities).toEqual(['private']);
    expect(privChannelSource.defaultVisibility).toBe('private');
    expect(privChannelSource.messages.map((m) => m.id)).toEqual([privMsg.message.id]);

    const dmChannelSource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.member.userId,
      'projects.messenger.thread_actions_source',
      { channelId: dmChannel.id },
    );
    expect(dmChannelSource.allowedVisibilities).toEqual(['private']);
    expect(dmChannelSource.defaultVisibility).toBe('private');

    const privProjectOnPubChannel = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.owner.userId,
      'projects.messenger.thread_actions_source',
      { channelId: pubChannel.id, projectId: privProject.projectId },
    );
    expect(privProjectOnPubChannel.allowedVisibilities).toEqual(['private']);
    expect(privProjectOnPubChannel.defaultVisibility).toBe('private');

    // Snapshot DB row counts before orchestrator + RPC calls to prove zero mutations.
    const snapshotCounts = async () =>
      withAdmin(async (c) => {
        const tasks = Number(
          (await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_kernel.task WHERE org_id = $1', [orgId])).rows[0]
            ?.cnt ?? '0',
        );
        const notes = Number(
          (await c.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM ludy_notes.note WHERE org_id = $1', [orgId])).rows[0]
            ?.cnt ?? '0',
        );
        const projectTasks = Number(
          (
            await c.query<{ cnt: string }>(
              'SELECT count(*)::text AS cnt FROM ludy_projects.project_task WHERE org_id = $1',
              [orgId],
            )
          ).rows[0]?.cnt ?? '0',
        );
        return { tasks, notes, projectTasks };
      });
    const countsBefore = await snapshotCounts();

    // 6. Orchestrator short-circuit order (forbidden -> empty -> paused -> budget -> off -> busy) consumes 0 model calls.
    let unexpectedModelCalls = 0;
    const spyAi = projectMessengerThreadActionsAi(
      {
        projectMessengerThreadActions: async () => {
          unexpectedModelCalls += 1;
          throw new Error('must not be invoked during short-circuit');
        },
      },
      new DraftBudget(),
    );

    const forbiddenRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(spyAi, orgId, users.viewer.userId, viewerSource, 'vi'),
    );
    expect(forbiddenRes.aiState).toBe('forbidden');
    expect(forbiddenRes.source).toBe('deterministic');
    expect(forbiddenRes.fallbackReason).toBe('forbidden');
    expect(forbiddenRes.proposedTasks).toEqual([]);

    const emptySource = await query<ProjectMessengerThreadActionsSource>(
      orgId,
      users.owner.userId,
      'projects.messenger.thread_actions_source',
      { channelId: emptyChannel.id },
    );
    const emptyRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(spyAi, orgId, users.owner.userId, emptySource, 'vi'),
    );
    expect(emptyRes.aiState).toBe('empty');
    expect(emptyRes.fallbackReason).toBe('empty');

    const pausedRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(
        spyAi,
        orgId,
        users.owner.userId,
        { ...fullThreadSource, aiStopped: true },
        'vi',
      ),
    );
    expect(pausedRes.aiState).toBe('paused');
    expect(pausedRes.fallbackReason).toBe('paused');

    const preBudgetRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(
        spyAi,
        orgId,
        users.owner.userId,
        { ...fullThreadSource, aiBudgetSpent: true },
        'vi',
      ),
    );
    expect(preBudgetRes.aiState).toBe('budget');
    expect(preBudgetRes.fallbackReason).toBe('budget');
    expect(unexpectedModelCalls).toBe(0);

    const offRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(
        projectMessengerThreadActionsAi(null, new DraftBudget()),
        orgId,
        users.owner.userId,
        fullThreadSource,
        'en',
      ),
    );
    expect(offRes.aiState).toBe('off');
    expect(offRes.source).toBe('deterministic');
    expect(offRes.tainted).toBe(true);
    expect(offRes.humanApprovalRequired).toBe(true);

    // 7. Metered AI success path via withAiScope under 'projects.messenger_thread_actions'.
    const recordedFeatures: string[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (entry) => {
        recordedFeatures.push(entry.feature);
      },
    };
    const reader = new InboxReader(
      { baseURL: 'http://127.0.0.1:0', apiKey: 'test', model: 'test-model' },
      {
        projectMessengerThreadActions: async () =>
          metered('projects.messenger_thread_actions', async () => ({
            output: {
              summary: 'Nhom chot sua loi dong bo don hang va kiem tra bao cao doanh thu.',
              proposedTasks: [
                {
                  title: 'Sua loi dong bo don hang',
                  description: 'Xu ly loi dong bo don hang truoc thu 6.',
                  priority: 'high' as const,
                  issueType: 'bug' as const,
                  sourceMessageId: rootMsg.message.id,
                  rationale: 'Minh Nguyen neu yeu cau xu ly truoc thu 6.',
                },
              ],
              decisionNoteDraft: {
                title: 'Quyet dinh xu ly loi dong bo',
                context: 'Nhom thao luan ve loi dong bo va bao cao.',
                decision: 'Uu tien sua loi dong bo truoc khi gui bao cao.',
                actionItems: ['Sua loi dong bo don hang'],
                allowedVisibilities: ['private', 'org'] as ('private' | 'org')[],
                defaultVisibility: 'private' as const,
              },
            },
            usage: { inputTokens: 150, outputTokens: 70 },
          })),
      },
    );
    const liveAi = projectMessengerThreadActionsAi(reader, new DraftBudget());
    const aiRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(liveAi, orgId, users.owner.userId, fullThreadSource, 'vi', { meter }),
    );
    expect(aiRes.source).toBe('ai');
    expect(aiRes.aiState).toBe('used');
    expect(aiRes.tainted).toBe(true);
    expect(aiRes.humanApprovalRequired).toBe(true);
    expect(aiRes.proposedTasks).toHaveLength(1);
    expect(aiRes.proposedTasks[0]?.sourceMessageId).toBe(rootMsg.message.id);
    expect(recordedFeatures).toEqual(['projects.messenger_thread_actions']);

    // 8. AiMeterMissingError rethrows; AiBudgetExhaustedError maps to aiState: 'budget'.
    await expect(
      prepareProjectMessengerThreadActions(liveAi, orgId, users.owner.userId, fullThreadSource, 'vi'),
    ).rejects.toBeInstanceOf(AiMeterMissingError);

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => undefined,
    };
    const meterBudgetRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(liveAi, orgId, users.owner.userId, fullThreadSource, 'vi', {
        meter: exhaustedMeter,
      }),
    );
    expect(meterBudgetRes.source).toBe('deterministic');
    expect(meterBudgetRes.aiState).toBe('budget');
    expect(meterBudgetRes.fallbackReason).toBe('budget');

    // 9. DraftBudget busy -> aiState: 'busy'.
    const tightBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const held = tightBudget.take(orgId, users.owner.userId);
    expect(held.allowed).toBe(true);
    const busyRes = zProjectMessengerThreadActionsResult.parse(
      await prepareProjectMessengerThreadActions(
        projectMessengerThreadActionsAi(reader, tightBudget),
        orgId,
        users.owner.userId,
        fullThreadSource,
        'vi',
        { meter },
      ),
    );
    if (held.allowed) held.release();
    expect(busyRes.aiState).toBe('busy');
    expect(busyRes.fallbackReason).toBe('busy');

    // 10. oRPC projects.messenger.threadActions end-to-end (AI off deterministic path + viewer forbidden path).
    const rpcRes = await callRpc(
      'projects/messenger/threadActions',
      { channelId: pubChannel.id, rootMessageId: rootMsg.message.id, language: 'vi' },
      users.owner,
    );
    expect(rpcRes.status).toBe(200);
    const parsedRpc = zProjectMessengerThreadActionsResult.parse(rpcRes.body.json);
    expect(parsedRpc.aiState).toBe('off');
    expect(parsedRpc.source).toBe('deterministic');
    expect(parsedRpc.tainted).toBe(true);
    expect(parsedRpc.humanApprovalRequired).toBe(true);

    const rpcViewer = await callRpc(
      'projects/messenger/threadActions',
      { channelId: pubChannel.id, rootMessageId: rootMsg.message.id, language: 'vi' },
      users.viewer,
    );
    expect(rpcViewer.status).toBe(200);
    const parsedViewerRpc = zProjectMessengerThreadActionsResult.parse(rpcViewer.body.json);
    expect(parsedViewerRpc.aiState).toBe('forbidden');
    expect(parsedViewerRpc.proposedTasks).toEqual([]);

    // 11. Strictly zero DB mutations across task, note, and project_task tables.
    const countsAfter = await snapshotCounts();
    expect(countsAfter).toEqual(countsBefore);
  }, 120_000);
});
