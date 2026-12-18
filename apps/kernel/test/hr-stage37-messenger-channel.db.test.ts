// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 (S37-2, #9728): Ludy Messenger native HR notification channel (zero external secrets),
// idempotent messenger.message.system_post delivery without CredentialBroker, fail-closed PDPL
// blocking of payslip/salary payloads targeting group channels, and salary-free HR object-linked
// threads (hr_opening, hr_shift_roster, hr_leave_request) rejecting payroll/salary object types.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zMessengerObjectType,
  type HrChatChannelListResult,
  type MessengerChannelView,
  type MessengerMessageListResult,
  type MessengerMessageSystemPostResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { hrCommands, hrQueries } from '@ludy/mod-hr';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { runHrChatJob } from '../src/hr-chat-job.ts';
import {
  HrChatSaveBudget,
  HrChatTestBudget,
  saveHrChatChannel,
  testHrChatChannel,
  type HrChatDeps,
} from '../src/hr-chat-save.ts';
import { runHrChatSweep } from '../src/hr-chat-sweep.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'hr.chat.test' };

suite('HR Stage 37 S37-2 Ludy Messenger native HR channel and salary-free HR object threads (#9728)', () => {
  const dbName = `ludy_test_hr37_msg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const users: Record<string, string> = {};

  const asUser = (who: string): UserActor => ({
    type: 'user',
    userId: users[who]!,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ) => withAdmin((c) => c.query<R>(text, params));

  const hrChatDepsNoBroker = (): HrChatDeps => ({
    runtime,
    broker: null,
    publicUrl: 'https://app.ludy.vn',
    saves: new HrChatSaveBudget(100),
    tests: new HrChatTestBudget(100),
  });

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

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    workerDb = createDb(workerPool);

    const defs = {
      commands: [...kernelCommands, ...hrCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...hrQueries, ...messengerQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);

    const appDb = createDb(appPool);
    for (const key of ['owner', 'admin', 'member', 'otherOwner']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'hr37',
        subject: key,
        email: `${key}@hr37.test`,
        name: `User ${key}`,
      });
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty Stage 37 Messenger');
    orgId = created.orgId;
    orgSlug = created.slug;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [orgId, users.admin, users.member],
    );

    const createdOther = await createOrg(runtime, asUser('otherOwner'), 'Other Org Stage 37');
    otherOrgId = createdOther.orgId;
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_hr.chat_channel WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_messenger.channel WHERE org_id IN ($1, $2)', [orgId, otherOrgId]);
  });

  it('connects a native ludy_messenger HR channel with zero broker/secrets and delivers idempotently via worker sweep', async () => {
    const msgChannel = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'hr-alerts', slug: 'hr-alerts' },
      { actor: asUser('owner'), orgId },
    );

    const saved = await saveHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'ludy_messenger', label: 'Kenh HR noi bo', messengerChannelId: msgChannel.id },
    );
    expect(saved.kind).toBe('ludy_messenger');
    expect(saved.messengerChannelId).toBe(msgChannel.id);

    // Zero sealed rows in ludy_hr.chat_channel_target
    const sealedRows = await sqlAdmin<{ id: string }>(
      'SELECT id FROM ludy_hr.chat_channel_target WHERE org_id = $1 AND channel_id = $2',
      [orgId, saved.id],
    );
    expect(sealedRows.rows).toHaveLength(0);

    // Test delivery without broker
    const testRes = await testHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { channelId: saved.id },
    );
    expect(testRes.ok).toBe(true);
    expect(testRes.deliveryId).toBeTruthy();

    // Run worker sweep with broker: null
    const sweep = await runHrChatSweep({
      runtime: worker,
      workerDb,
      broker: null,
      publicUrl: 'https://app.ludy.vn',
    });
    expect(sweep.sent).toBe(1);

    // Verify system message landed in Ludy Messenger
    const messages = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: msgChannel.id, limit: 20 },
      { actor: asUser('owner'), orgId },
    );
    expect(messages.items).toHaveLength(1);
    expect(messages.items[0]?.senderKind).toBe('system');
    expect(messages.items[0]?.authorUserId).toBeNull();
    expect(messages.items[0]?.body).toContain('Ludy HR');

    // Verify messenger.message.system_post idempotency via message_system_idempotency_uq
    const idempKey = `hr-chat:${testRes.deliveryId}`;
    const dup = await worker.execute<MessengerMessageSystemPostResult>(
      'messenger.message.system_post',
      {
        channelId: msgChannel.id,
        body: 'Duplicate attempt',
        clientIdempotencyKey: idempKey,
      },
      { actor: SYSTEM_ACTOR, orgId },
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.message.id).toBe(messages.items[0]?.id);

    // Non-system actors cannot invoke messenger.message.system_post
    await expect(
      runtime.execute(
        'messenger.message.system_post',
        { channelId: msgChannel.id, body: 'Spoofed' },
        { actor: asUser('owner'), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Worker-only ludy_hr.chat_delivery_context_v2(uuid) stays pinned to SECURITY DEFINER, search_path, and ludy_worker EXECUTE only
    const definerMeta = await sqlAdmin<{ secdef: boolean; config: string[] | null; worker_can: boolean; app_can: boolean; pub_can: boolean }>(
      `SELECT p.prosecdef AS secdef,
              p.proconfig AS config,
              pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_can,
              pg_catalog.has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app_can,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_can
         FROM pg_catalog.pg_proc p
        WHERE p.oid = pg_catalog.to_regprocedure('ludy_hr.chat_delivery_context_v2(uuid)')::oid`,
    );
    expect(definerMeta.rows[0]?.secdef).toBe(true);
    expect(definerMeta.rows[0]?.config ?? []).toContain('search_path=pg_catalog, pg_temp');
    expect(definerMeta.rows[0]?.worker_can).toBe(true);
    expect(definerMeta.rows[0]?.app_can).toBe(false);
    expect(definerMeta.rows[0]?.pub_can).toBe(false);

    // Deleting the linked Messenger channel fails closed on subsequent delivery while preserving HR delivery audit history
    await sqlAdmin('DELETE FROM ludy_messenger.channel WHERE org_id = $1 AND id = $2', [orgId, msgChannel.id]);
    const afterDeleteRes = await runtime.execute<{ deliveryId: string }>(
      'hr.chat.enqueue',
      {
        channelId: saved.id,
        kind: 'approval_digest',
        dedupeKey: `deleted-ch:${randomUUID()}`,
        deepLinkPath: '/hr/employees',
        summaryMeta: { event: 'approval_digest', title: 'Ludy HR: Pending approval' },
      },
      { actor: asUser('owner'), orgId },
    );
    const deletedOutcome = await runHrChatJob(
      { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
      { orgId, id: afterDeleteRes.deliveryId },
    );
    expect(deletedOutcome).toBe('skipped');
    const afterDeleteListed = await runtime.query<HrChatChannelListResult>(
      'hr.chat.channels',
      {},
      { actor: asUser('owner'), orgId },
    );
    expect(afterDeleteListed.deliveries.length).toBeGreaterThanOrEqual(2);
  });

  it('rejects archived, inaccessible private, and cross-org Messenger channels and non-admin callers', async () => {
    const archivedCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'hr-old', slug: 'hr-old' },
      { actor: asUser('owner'), orgId },
    );
    await runtime.execute(
      'messenger.channel.archive',
      { channelId: archivedCh.id, archived: true },
      { actor: asUser('owner'), orgId },
    );

    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { kind: 'ludy_messenger', label: 'Archived', messengerChannelId: archivedCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_ARCHIVED', status: 409 });

    // Private channel owned by member (admin is not a member -> must not be accessible)
    const privateMemberCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'member-secret', slug: 'member-secret' },
      { actor: asUser('member'), orgId },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId, orgSlug, actor: asUser('admin'), role: 'admin' },
        { kind: 'ludy_messenger', label: 'No Access', messengerChannelId: privateMemberCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND', status: 404 });

    // Cross-org channel
    const otherOrgCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'other-general', slug: 'other-general' },
      { actor: asUser('otherOwner'), orgId: otherOrgId },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { kind: 'ludy_messenger', label: 'Cross Org', messengerChannelId: otherOrgCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_NOT_FOUND', status: 404 });

    // 1:1 DM channel cannot be connected as an org-level HR notification channel
    const dmCh = await runtime.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: users.member },
      { actor: asUser('owner'), orgId },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
        { kind: 'ludy_messenger', label: 'DM Not Allowed', messengerChannelId: dmCh.id },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_MESSENGER_CHANNEL_KIND_INVALID', status: 422 });

    // Member cannot save HR channel
    const pubCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'team-hr', slug: 'team-hr' },
      { actor: asUser('owner'), orgId },
    );
    await expect(
      saveHrChatChannel(
        hrChatDepsNoBroker(),
        { orgId, orgSlug, actor: asUser('member'), role: 'member' },
        { kind: 'ludy_messenger', label: 'Member Try', messengerChannelId: pubCh.id },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('fails closed with HR_CHAT_PDPL_FORBIDDEN_FIELD when payslip_published or salary payload targets a ludy_messenger channel', async () => {
    const msgChannel = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'hr-pdpl-guard', slug: 'hr-pdpl-guard' },
      { actor: asUser('owner'), orgId },
    );
    const saved = await saveHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId, orgSlug, actor: asUser('owner'), role: 'owner' },
      { kind: 'ludy_messenger', label: 'PDPL Guard Channel', messengerChannelId: msgChannel.id },
    );

    // 1. Command-level rejection in hr.chat.enqueue (payslip + employee PII)
    await expect(
      runtime.execute(
        'hr.chat.enqueue',
        {
          channelId: saved.id,
          kind: 'payslip_published',
          dedupeKey: `pdpl-block:${randomUUID()}`,
          deepLinkPath: '/hr/my',
          summaryMeta: { event: 'payslip_published', title: 'Ludy HR: New notice' },
        },
        { actor: asUser('owner'), orgId },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', status: 422 });

    await expect(
      runtime.execute(
        'hr.chat.enqueue',
        {
          channelId: saved.id,
          kind: 'probation_milestone_reminder',
          dedupeKey: `pdpl-emp-block:${randomUUID()}`,
          deepLinkPath: '/hr/employees',
          summaryMeta: { event: 'probation_milestone_reminder', employee_name: 'Nguyen Van A', title: 'Ludy HR: Probation' },
        },
        { actor: asUser('owner'), orgId },
      ),
    ).rejects.toMatchObject({ code: 'HR_CHAT_PDPL_FORBIDDEN_FIELD', status: 422 });

    // 2. Worker-level fail-closed guard even if a row is inserted directly in DB
    const directRes = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_hr.chat_delivery
         (org_id, channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status)
       VALUES ($1, $2, NULL, 'payslip_published', $3, '/hr/my', '{"event":"payslip_published","title":"Ludy HR: Update"}'::jsonb, 'queued')
       RETURNING id`,
      [orgId, saved.id, `direct-payslip:${randomUUID()}`],
    );
    const deliveryId = directRes.rows[0]!.id;

    const outcome = await runHrChatJob(
      { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
      { orgId, id: deliveryId },
    );
    expect(outcome).toBe('skipped');

    const deliveryRow = await sqlAdmin<{ status: string; last_error_code: string | null }>(
      'SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgId, deliveryId],
    );
    expect(deliveryRow.rows[0]?.status).toBe('skipped');
    expect(deliveryRow.rows[0]?.last_error_code).toBe('HR_CHAT_PDPL_FORBIDDEN_FIELD');

    const messages = await runtime.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: msgChannel.id, limit: 20 },
      { actor: asUser('owner'), orgId },
    );
    expect(messages.items).toHaveLength(0);
  });

  it('supports salary-free HR object types (hr_opening, hr_shift_roster, hr_leave_request) and rejects payroll/salary types at contract and DB CHECK levels', async () => {
    for (const objectType of ['hr_opening', 'hr_shift_roster', 'hr_leave_request'] as const) {
      expect(zMessengerObjectType.safeParse(objectType).success).toBe(true);
      const objectId = randomUUID();
      const ch = await runtime.execute<MessengerChannelView>(
        'messenger.channel.create',
        {
          kind: objectType === 'hr_leave_request' ? 'private' : 'public',
          name: `Discuss ${objectType}`,
          objectType,
          objectId,
        },
        { actor: asUser('owner'), orgId },
      );
      expect(ch.objectType).toBe(objectType);
      expect(ch.objectId).toBe(objectId);

      const posted = await worker.execute<MessengerMessageSystemPostResult>(
        'messenger.message.system_post',
        {
          channelId: ch.id,
          body: `System update for ${objectType}`,
          objectType,
          objectId,
          clientIdempotencyKey: `obj:${objectType}:${objectId}`,
        },
        { actor: SYSTEM_ACTOR, orgId },
      );
      expect(posted.message.objectType).toBe(objectType);
      expect(posted.message.objectId).toBe(objectId);
    }

    // Public hr_leave_request channels must be rejected at both contract and DB CHECK levels
    await expect(
      runtime.execute(
        'messenger.channel.create',
        {
          kind: 'public',
          name: 'Public leave forbidden',
          objectType: 'hr_leave_request',
          objectId: randomUUID(),
        },
        { actor: asUser('owner'), orgId },
      ),
    ).rejects.toThrow();

    await expect(
      sqlAdmin(
        `INSERT INTO ludy_messenger.channel (org_id, kind, name, object_type, object_id)
         VALUES ($1, 'public', 'Public leave DB forbidden', 'hr_leave_request', $2)`,
        [orgId, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const baseChannel = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'hr-check-base', slug: 'hr-check-base' },
      { actor: asUser('owner'), orgId },
    );

    // Explicitly forbidden payroll/salary object types must fail at both Zod and DB CHECK levels
    for (const forbidden of ['hr_payslip', 'hr_payroll_run', 'hr_salary', 'hr_contract']) {
      expect(zMessengerObjectType.safeParse(forbidden).success).toBe(false);

      await expect(
        sqlAdmin(
          `INSERT INTO ludy_messenger.channel (org_id, kind, name, object_type, object_id)
           VALUES ($1, 'public', 'Forbidden', $2, $3)`,
          [orgId, forbidden, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        sqlAdmin(
          `INSERT INTO ludy_messenger.message (org_id, channel_id, sender_kind, body, object_type, object_id)
           VALUES ($1, $2, 'system', 'Forbidden msg', $3, $4)`,
          [orgId, baseChannel.id, forbidden, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }

    // Pairing CHECK on ludy_hr.chat_channel: kind='ludy_messenger' <=> messenger_channel_id IS NOT NULL
    await expect(
      sqlAdmin(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by, messenger_channel_id)
         VALUES ($1, 'ludy_messenger', 'Missing FK', true, $2, NULL)`,
        [orgId, users.owner],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      sqlAdmin(
        `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by, messenger_channel_id)
         VALUES ($1, 'telegram', 'Unexpected FK', true, $2, $3)`,
        [orgId, users.owner, baseChannel.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('preserves queued external Telegram deliveries when broker is null and skips private Messenger delivery when saved_by leaves the channel', async () => {
    // 1. Queued Telegram delivery stays queued (never permanently skipped) when broker is null
    const tgChRes = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_hr.chat_channel (org_id, kind, label, enabled, saved_by)
       VALUES ($1, 'telegram', 'TG Wait Broker', true, $2)
       RETURNING id`,
      [orgId, users.owner],
    );
    const tgDelRes = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_hr.chat_delivery
         (org_id, channel_id, recipient_user_id, kind, dedupe_key, deep_link_path, summary_meta, status)
       VALUES ($1, $2, NULL, 'test', $3, '/hr/my', '{"event":"test","title":"Ludy HR: Wait"}'::jsonb, 'queued')
       RETURNING id`,
      [orgId, tgChRes.rows[0]!.id, `tg-wait:${randomUUID()}`],
    );
    const tgDelId = tgDelRes.rows[0]!.id;

    const sweepRes = await runHrChatSweep({
      runtime: worker,
      workerDb,
      broker: null,
      publicUrl: 'https://app.ludy.vn',
    });
    expect(sweepRes.failed).toBe(1);

    const tgAfter = await sqlAdmin<{ status: string; last_error_code: string | null; next_attempt_at: Date | null }>(
      'SELECT status, last_error_code, next_attempt_at FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgId, tgDelId],
    );
    expect(tgAfter.rows[0]?.status).toBe('failed');
    expect(tgAfter.rows[0]?.last_error_code).toBe('BROKER_NOT_CONFIGURED');
    expect(tgAfter.rows[0]?.next_attempt_at).not.toBeNull();

    // 2. Private Messenger channel stops receiving alerts when saved_by leaves the channel
    const privCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'hr-priv-standing', slug: 'hr-priv-standing', memberIds: [users.admin] },
      { actor: asUser('owner'), orgId },
    );
    const saved = await saveHrChatChannel(
      hrChatDepsNoBroker(),
      { orgId, orgSlug, actor: asUser('admin'), role: 'admin' },
      { kind: 'ludy_messenger', label: 'Private HR', messengerChannelId: privCh.id },
    );
    const queued = await runtime.execute<{ deliveryId: string }>(
      'hr.chat.enqueue',
      {
        channelId: saved.id,
        kind: 'approval_digest',
        dedupeKey: `priv-left:${randomUUID()}`,
        deepLinkPath: '/hr/employees',
        summaryMeta: { event: 'approval_digest', title: 'Ludy HR: Pending approval' },
      },
      { actor: asUser('admin'), orgId },
    );

    // Remove admin (saved_by) from the private channel before worker runs
    await runtime.execute(
      'messenger.member.remove',
      { channelId: privCh.id, userId: users.admin },
      { actor: asUser('owner'), orgId },
    );

    const privOutcome = await runHrChatJob(
      { runtime: worker, broker: null, publicUrl: 'https://app.ludy.vn' },
      { orgId, id: queued.deliveryId },
    );
    expect(privOutcome).toBe('skipped');

    const privAfter = await sqlAdmin<{ status: string; last_error_code: string | null }>(
      'SELECT status, last_error_code FROM ludy_hr.chat_delivery WHERE org_id = $1 AND id = $2',
      [orgId, queued.deliveryId],
    );
    expect(privAfter.rows[0]?.status).toBe('skipped');
    expect(privAfter.rows[0]?.last_error_code).toBe('CHAT_ALERT_OWNER_LEFT');
  });
});
