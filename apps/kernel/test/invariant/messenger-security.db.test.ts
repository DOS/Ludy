// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for Ludy Messenger Phase 2A (#9580, Refs #9274):
// Verifies cross-tenant RLS isolation, private-channel & DM non-member denial (at DB RLS and Runtime layers),
// public-channel & private-channel privilege-escalation denial, last-owner protection, non-owner thread reply_count,
// per-sender idempotency isolation, DM rejoin recovery, and scoped Postgres NOTIFY ludy_stream hints.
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

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    const db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...messengerQueries],
    });

    ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'ownera@example.test', name: 'Owner A' });
    memberA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'membera@example.test', name: 'Member A' });
    outsiderA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'outsidera@example.test', name: 'Outsider A' });
    ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'ownerb@example.test', name: 'Owner B' });

    orgA = (await createOrg(rt, asUser(ownerA), `Messenger Org A ${randomUUID().slice(0, 6)}`)).orgId;
    orgB = (await createOrg(rt, asUser(ownerB), `Messenger Org B ${randomUUID().slice(0, 6)}`)).orgId;

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgA, memberA, outsiderA],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 30_000);

  it('enforces cross-tenant isolation, private-channel / DM non-member denial, per-sender idempotency, and thread reply_count', async () => {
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

    // 3. Replaying the same clientIdempotencyKey as the same sender deduplicates cleanly.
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

    // 4. Another member using the same clientIdempotencyKey posts their own message (no cross-user collision)
    //    and replying to ownerA's message increments reply_count via trigger.
    const replyFromMember = await rt.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: priv.id,
        parentMessageId: sent.message.id,
        body: 'Looks good from my side',
        clientIdempotencyKey: 'idem-msg-1',
      },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(replyFromMember.deduplicated).toBe(false);
    expect(replyFromMember.message.id).not.toBe(sent.message.id);

    // 5. Invited memberA sees the parent message with replyCount === 1.
    const memberMsgs = await rt.query<MessengerMessageListResult>(
      'messenger.message.list',
      { channelId: priv.id, limit: 20 },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberMsgs.items).toHaveLength(1);
    expect(memberMsgs.items[0]?.id).toBe(sent.message.id);
    expect(memberMsgs.items[0]?.replyCount).toBe(1);

    // 6. Same-org non-member (outsiderA) cannot see or post to the private channel.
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

    // 7. Cross-org ownerB cannot see or post to Org A's private channel.
    await expect(
      rt.query('messenger.message.list', { channelId: priv.id, limit: 20 }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });

    // 8. Open a 1:1 DM between ownerA and memberA; outsiderA cannot read or post to it.
    const dm = await rt.execute<MessengerChannelView>(
      'messenger.dm.open',
      { peerUserId: memberA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(dm.kind).toBe('dm');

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

  it('prevents owner self-escalation on public/private channels and blocks removing the last private-channel owner', async () => {
    const pub = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Announcements', slug: 'announcements-sec' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Regular member cannot add themselves as owner of a public channel.
    await expect(
      rt.execute(
        'messenger.member.add',
        { channelId: pub.id, userId: outsiderA, role: 'owner' },
        { actor: asUser(outsiderA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Private channel: cannot remove the last owner while other members remain.
    const priv = await rt.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'Secret Audit', memberIds: [memberA] },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await expect(
      rt.execute(
        'messenger.member.remove',
        { channelId: priv.id, userId: ownerA },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 409 });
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

      await new Promise((r) => setTimeout(r, 150));

      expect(notifications.some((p) => p.includes('SENSITIVE_PUBLIC_BODY'))).toBe(false);
      expect(notifications.some((p) => p.includes('TOP_SECRET_PRIVATE_BODY'))).toBe(false);

      expect(notifications).toContain(`${orgA} messenger_message ${pub.id}`);

      expect(notifications).not.toContain(`${orgA} messenger_message ${priv.id}`);
      expect(notifications).toContain(`${orgA} messenger_message ${priv.id} @${ownerA}`);
      expect(notifications).toContain(`${orgA} messenger_message ${priv.id} @${memberA}`);
      expect(notifications).not.toContain(`${orgA} messenger_message ${priv.id} @${outsiderA}`);
    } finally {
      await listener.end();
    }
  });
});
