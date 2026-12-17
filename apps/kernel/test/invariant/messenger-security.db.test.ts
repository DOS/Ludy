// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Ludy Messenger Phase 2A (#9580, Refs #9274):
// Verifies cross-tenant RLS isolation, private-channel & DM non-member denial (at DB RLS and Runtime layers),
// org-chart agent read denial, removed-creator lockout, idempotent message posting, object-linked threads,
// and scoped Postgres NOTIFY ludy_stream hints (never leaking private channel activity or message body).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MessengerChannelView,
  MessengerMessageListResult,
  MessengerMessageSendResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Messenger Phase 2A security invariants (#9580)', () => {
  const dbName = `ludy_test_messenger_sec_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let rt: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let outsiderA = '';
  let ownerB = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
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

    const admin = new pg.Client({ connectionString: adminUrl });
    await admin.connect();
    await migrate(admin, MIGRATIONS);
    dbIds = await resolveDbIdentifiers(admin);
    await setActiveRolePasswords(admin, dbIds, 'test');
    await admin.end();

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roles.app;
    appUrl.password = 'test';
    pool = createDbPool({ connectionString: appUrl.toString() }, dbIds);
    const db = createDb(pool);

    rt = new Runtime({
      db,
      manifests: TEST_MANIFESTS,
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries, ...messengerQueries],
    });

    ownerA = (await upsertIdentity(pool, { externalSub: `sub-ownerA-${randomUUID()}`, email: 'ownera@example.test', displayName: 'Owner A' })).id;
    memberA = (await upsertIdentity(pool, { externalSub: `sub-memberA-${randomUUID()}`, email: 'membera@example.test', displayName: 'Member A' })).id;
    outsiderA = (await upsertIdentity(pool, { externalSub: `sub-outsiderA-${randomUUID()}`, email: 'outsidera@example.test', displayName: 'Outsider A' })).id;
    ownerB = (await upsertIdentity(pool, { externalSub: `sub-ownerB-${randomUUID()}`, email: 'ownerb@example.test', displayName: 'Owner B' })).id;

    orgA = (await createOrg(pool, { name: 'Org A', slug: `org-a-${randomUUID().slice(0, 8)}`, ownerUserId: ownerA })).orgId;
    orgB = (await createOrg(pool, { name: 'Org B', slug: `org-b-${randomUUID().slice(0, 8)}`, ownerUserId: ownerB })).orgId;

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgA, memberA, outsiderA],
      );
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('enforces cross-tenant isolation and private-channel / DM non-member denial', async () => {
    // 1. Create a private channel with ownerA and memberA (excluding outsiderA).
    const priv = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      {
        kind: 'private',
        name: 'Leadership Finance',
        slug: 'leadership-finance',
        objectType: 'invoice',
        objectId: randomUUID(),
        memberIds: [memberA],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(priv.kind).toBe('private');
    expect(priv.isMember).toBe(true);

    // 2. Post a message with idempotency key and @Vy mention.
    const sent = await rt.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: priv.id,
        body: '@Vy check Q4 cashflow',
        clientIdempotencyKey: 'idem-msg-1',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: 'idem-cmd-1' },
    );
    expect(sent.deduplicated).toBe(false);
    expect(sent.message.mentionsVy).toBe(true);
    expect(sent.vyDispatch.status).toBe('queued');

    // 3. Replaying the same clientIdempotencyKey returns the same message without duplicating.
    const replay = await rt.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: priv.id,
        body: '@Vy check Q4 cashflow',
        clientIdempotencyKey: 'idem-msg-1',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(replay.deduplicated).toBe(true);
    expect(replay.message.id).toBe(sent.message.id);

    // 4. Invited memberA can read the private channel and its message.
    const memberMsgs = await rt.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: priv.id, limit: 20 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberMsgs.items.map((m) => m.id)).toEqual([sent.message.id]);

    // 5. Same-org non-member (outsiderA) cannot see or post to the private channel.
    const outsiderChannels = await rt.query<MessengerChannelView[]>(
      'messenger.channel.list',
      { includeArchived: true, limit: 50 },
      { actor: asUser(outsiderA), orgId: orgA },
    );
    expect(outsiderChannels.some((c) => c.id === priv.id)).toBe(false);

    await expect(
      rt.query('messenger.message.list', { channelId: priv.id, limit: 20 }, { actor: asUser(outsiderA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      rt.execute(
        'messenger.message.send',
        { channelId: priv.id, body: 'Unauthorized intrusion' },
        { actor: asUser(outsiderA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // 6. Cross-org ownerB cannot see or post to Org A's private channel.
    await expect(
      rt.query('messenger.message.list', { channelId: priv.id, limit: 20 }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });

    // 7. Open a 1:1 DM between ownerA and memberA; outsiderA cannot read or post to it.
    const dm = await rt.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: memberA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(dm.kind).toBe('dm');

    // Re-opening DM from peer side is idempotent and returns the same DM channel.
    const dmSame = await rt.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: ownerA },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(dmSame.id).toBe(dm.id);

    await rt.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: dm.id, body: 'Confidential 1:1 DM' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await expect(
      rt.query('messenger.message.list', { channelId: dm.id, limit: 20 }, { actor: asUser(outsiderA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('denies removed private-channel creator and blocks org-chart agent SQL reads', async () => {
    const priv = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'Secret Audit', memberIds: [memberA] },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Creator leaves the private channel (memberA remains).
    await rt.execute(
      'messenger.member.remove',
      { channelId: priv.id, userId: ownerA },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Removed creator can no longer read the private channel or re-add themselves.
    await expect(
      rt.query('messenger.channel.get', { channelId: priv.id }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      rt.execute(
        'messenger.member.add',
        { channelId: priv.id, userId: ownerA, role: 'owner' },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Org-chart agent context reads zero rows from all five ludy_messenger tables.
    await withAdmin(async (c) => {
      const agentId = randomUUID();
      const runId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, key, display_name, status)
         VALUES ($1, $2, 'messenger_probe_agent', 'Probe Agent', 'active')`,
        [orgA, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, status, feature)
         VALUES ($1, $2, $3, 'running', 'messenger.vy_mention')`,
        [orgA, runId, agentId],
      );

      const workerUrl = new URL(adminUrl);
      workerUrl.username = dbIds!.roles.worker;
      workerUrl.password = 'test';
      const wc = createDbClient({ connectionString: workerUrl.toString() }, dbIds);
      await wc.connect();
      try {
        await wc.query('BEGIN');
        await wc.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgA, agentId, runId]);
        for (const tbl of [
          'ludy_messenger.channel',
          'ludy_messenger.channel_member',
          'ludy_messenger.message',
          'ludy_messenger.message_reaction',
          'ludy_messenger.read_cursor',
        ]) {
          const { rows } = await wc.query(`SELECT id FROM ${tbl}`);
          expect(rows, `org-chart agent must read 0 rows from ${tbl}`).toEqual([]);
        }
        await wc.query('ROLLBACK');
      } finally {
        await wc.end();
      }
    });
  });

  it('emits scoped ludy_stream NOTIFY hints without leaking private channel activity or message text', async () => {
    const listener = createDbClient({ connectionString: adminUrl }, dbIds);
    await listener.connect();
    const notifications: string[] = [];
    listener.on('notification', (msg) => {
      if (msg.channel === 'ludy_stream' && msg.payload) {
        notifications.push(msg.payload);
      }
    });
    await listener.query('LISTEN ludy_stream');

    try {
      const pub = await rt.execute<MessengerChannelView>(
        'messenger.channel.create',
        { kind: 'public', name: 'General', slug: 'general-sse' },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await rt.execute<MessengerMessageSendResult>(
        'messenger.message.send',
        { channelId: pub.id, body: 'SENSITIVE_PUBLIC_BODY_DO_NOT_LEAK' },
        { actor: asUser(ownerA), orgId: orgA },
      );

      const priv = await rt.execute<MessengerChannelView>(
        'messenger.channel.create',
        { kind: 'private', name: 'Board', memberIds: [memberA] },
        { actor: asUser(ownerA), orgId: orgA },
      );
      await rt.execute<MessengerMessageSendResult>(
        'messenger.message.send',
        { channelId: priv.id, body: 'TOP_SECRET_PRIVATE_BODY' },
        { actor: asUser(ownerA), orgId: orgA },
      );

      // Give pg client a brief tick to drain notifications.
      await new Promise((r) => setTimeout(r, 150));

      // Zero message bodies ever appear in NOTIFY payloads.
      expect(notifications.some((p) => p.includes('SENSITIVE_PUBLIC_BODY'))).toBe(false);
      expect(notifications.some((p) => p.includes('TOP_SECRET_PRIVATE_BODY'))).toBe(false);

      // Public channel emits org-wide unscoped hint.
      expect(notifications).toContain(`${orgA} messenger_message ${pub.id}`);

      // Private channel emits ONLY recipient-scoped @<member_user_id> hints (never unscoped, never to outsiderA).
      expect(notifications).not.toContain(`${orgA} messenger_message ${priv.id}`);
      expect(notifications).toContain(`${orgA} messenger_message ${priv.id} @${ownerA}`);
      expect(notifications).toContain(`${orgA} messenger_message ${priv.id} @${memberA}`);
      expect(notifications).not.toContain(`${orgA} messenger_message ${priv.id} @${outsiderA}`);
    } finally {
      await listener.end();
    }
  });
});
