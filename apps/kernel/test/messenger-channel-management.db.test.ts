// SPDX-License-Identifier: AGPL-3.0-only
// Product flow database tests for Issue #13802 Slice 1:
// - Normalized active channel name uniqueness across create, rename, and unarchive
//   (case/whitespace folding, self-exclusion, archived reuse, object-linked exemptions, cross-org isolation).
// - Read cursor lastReadAt exposed on messenger.channel.list and messenger.channel.get.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_DRAFT_REDACTED_TITLE,
  type MessengerChannelView,
  type MessengerMessageSendResult,
  type MessengerMessageView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Messenger channel management uniqueness & lastReadAt (#13802)', () => {
  const dbName = `ludy_test_msg_ch_mgmt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgA = '';
  let orgB = '';
  let runtime: Runtime;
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
    pools.push(appPool);

    const defs = {
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...messengerQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(defs);

    const appDb = createDb(appPool);
    for (const key of ['ownerA', 'ownerB', 'memberA']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'msg-ch-mgmt-13802',
        subject: key,
        email: `${key}@msg-ch-mgmt.test`,
        name: `User ${key}`,
      });
    }

    orgA = (await createOrg(runtime, asUser('ownerA'), 'Org Alpha')).orgId;
    orgB = (await createOrg(runtime, asUser('ownerB'), 'Org Beta')).orgId;
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA, users.memberA],
      ),
    );
  }, 300_000);

  afterAll(async () => {
    for (const p of pools) await p.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces normalized active channel name uniqueness across create, rename, and unarchive while exempting self, object threads, and other orgs', async () => {
    const ch1 = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Ke  Toan' },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const ch2 = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'private', name: 'Ban Hang' },
      { actor: asUser('ownerA'), orgId: orgA },
    );

    // Duplicate create differing only in case / whitespace -> 409 CONFLICT.
    await expect(
      runtime.execute(
        'messenger.channel.create',
        { kind: 'public', name: '  ke toan  ' },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // Duplicate rename differing only in case / whitespace -> 409 CONFLICT.
    await expect(
      runtime.execute(
        'messenger.channel.update',
        { channelId: ch2.id, name: 'KE   TOAN' },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // Renaming a channel to its own normalized name succeeds.
    const selfRenamed = await runtime.execute<MessengerChannelView>(
      'messenger.channel.update',
      { channelId: ch1.id, name: 'ke toan' },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(selfRenamed.name).toBe('ke toan');

    // Archiving frees the name for a new active channel; unarchiving the old one fails with 409.
    await runtime.execute(
      'messenger.channel.archive',
      { channelId: ch1.id, archived: true },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const replacement = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Ke Toan' },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(replacement.id).not.toBe(ch1.id);

    await expect(
      runtime.execute(
        'messenger.channel.archive',
        { channelId: ch1.id, archived: false },
        { actor: asUser('ownerA'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });

    // Object-linked threads are exempt from active channel name uniqueness.
    const objThread1 = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Ke Toan', objectType: 'task', objectId: randomUUID() },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const objThread2 = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'ke toan', objectType: 'task', objectId: randomUUID() },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(objThread1.id).not.toBe(objThread2.id);

    // Same name in another org is allowed.
    const otherOrgCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Ke Toan' },
      { actor: asUser('ownerB'), orgId: orgB },
    );
    expect(otherOrgCh.name).toBe('Ke Toan');
  });

  it('exposes lastReadAt from channel.list and channel.get accurately before and after read.mark', async () => {
    const ch = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Doc Thong Tin' },
      { actor: asUser('ownerA'), orgId: orgA },
    );

    const sent = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: ch.id, body: 'Tin nhan dau tien' },
      { actor: asUser('ownerA'), orgId: orgA },
    );

    const listBefore = await runtime.query<MessengerChannelView[]>(
      'messenger.channel.list',
      { limit: 50 },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(listBefore.find((c) => c.id === ch.id)?.lastReadAt).toBeNull();
    const getBefore = await runtime.query<MessengerChannelView>(
      'messenger.channel.get',
      { channelId: ch.id },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(getBefore.lastReadAt).toBeNull();

    await runtime.execute(
      'messenger.read.mark',
      { channelId: ch.id, lastReadMessageId: sent.message.id },
      { actor: asUser('memberA'), orgId: orgA },
    );

    const listAfter = await runtime.query<MessengerChannelView[]>(
      'messenger.channel.list',
      { limit: 50 },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(listAfter.find((c) => c.id === ch.id)?.lastReadAt).toBe(sent.message.createdAt);
    const getAfter = await runtime.query<MessengerChannelView>(
      'messenger.channel.get',
      { channelId: ch.id },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(getAfter.lastReadAt).toBe(sent.message.createdAt);
  });

  it('redacts Vy -> Ly draft proposal titles in messenger approval cards for non-admins (#14310)', async () => {
    const ch = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Draft Redaction Check' },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    const propId = randomUUID();
    const secretTitle = 'Vy -> Ly: Nhap nhac no 2 KH (2500000 VND)';
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, $3, $4, 'pending', $5, '{}'::jsonb, ARRAY[$6]::uuid[], '[]'::jsonb)`,
        [orgA, propId, VY_LY_DRAFT_PROPOSAL_KIND, VY_LY_DRAFT_ACK_COMMAND, secretTitle, users.ownerA!],
      ),
    );

    const memberSent = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      { channelId: ch.id, body: 'Xem giup em', approvalId: propId },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(memberSent.message.approvalCard?.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);

    const memberGet = await runtime.query<MessengerMessageView>(
      'messenger.message.get',
      { channelId: ch.id, messageId: memberSent.message.id },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(memberGet.approvalCard?.title).toBe(VY_LY_DRAFT_REDACTED_TITLE);

    const memberList = await runtime.query<{ items: MessengerMessageView[] }>(
      'messenger.message.list',
      { channelId: ch.id, limit: 20 },
      { actor: asUser('memberA'), orgId: orgA },
    );
    expect(memberList.items.find((m) => m.id === memberSent.message.id)?.approvalCard?.title).toBe(
      VY_LY_DRAFT_REDACTED_TITLE,
    );

    const ownerGet = await runtime.query<MessengerMessageView>(
      'messenger.message.get',
      { channelId: ch.id, messageId: memberSent.message.id },
      { actor: asUser('ownerA'), orgId: orgA },
    );
    expect(ownerGet.approvalCard?.title).toBe(secretTitle);
  });
});
