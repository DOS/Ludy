// SPDX-License-Identifier: AGPL-3.0-only
// Product flow database tests for Issue #13395:
// - messenger.message.search: Vietnamese accent-insensitive full-text search, deleted-message
//   and archived-channel exclusion, thread reply parentMessageId linking, and punctuation-only query.
// - messenger.channel.list / messenger.channel.get unreadMentionCount tracking and read-mark reset.
// Security/tenancy isolation invariants live in test/invariant/messenger-message-search-isolation.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  MessengerChannelView,
  MessengerMessageSearchResult,
  MessengerMessageSendResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Messenger message search & unreadMentionCount (#13395)', () => {
  const dbName = `ludy_test_msg_search_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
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
    for (const key of ['owner', 'memberA']) {
      users[key] = await upsertIdentity(appDb, {
        issuer: 'msg-search-13395',
        subject: key,
        email: `${key}@msg-search.test`,
        name: `User ${key}`,
      });
    }

    const created = await createOrg(runtime, asUser('owner'), 'Cong ty Tim Kiem Chat');
    orgId = created.orgId;
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgId, users.memberA],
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

  it('finds Vietnamese messages accent-insensitively, links thread replies, excludes deleted/archived, and tracks unreadMentionCount', async () => {
    const publicCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Kế toán' },
      { actor: asUser('owner'), orgId },
    );
    const archivedCh = await runtime.execute<MessengerChannelView>(
      'messenger.channel.create',
      { kind: 'public', name: 'Kênh lưu trữ' },
      { actor: asUser('owner'), orgId },
    );

    const rootMsg = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: publicCh.id,
        body: 'Kiểm tra hóa đơn điện lực tháng 12 ngay nhé',
        mentions: [users.memberA!],
      },
      { actor: asUser('owner'), orgId },
    );
    const threadReply = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: publicCh.id,
        parentMessageId: rootMsg.message.id,
        body: 'Đã đối chiếu hóa đơn điện lực xong',
      },
      { actor: asUser('memberA'), orgId },
    );
    const deletedMsg = await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: publicCh.id,
        body: 'Bản nháp hóa đơn điện lực bị xóa',
      },
      { actor: asUser('owner'), orgId },
    );
    await runtime.execute(
      'messenger.message.delete',
      { messageId: deletedMsg.message.id },
      { actor: asUser('owner'), orgId },
    );
    await runtime.execute<MessengerMessageSendResult>(
      'messenger.message.send',
      {
        channelId: archivedCh.id,
        body: 'Tin cũ hóa đơn điện lực đã lưu trữ',
      },
      { actor: asUser('owner'), orgId },
    );
    await runtime.execute(
      'messenger.channel.archive',
      { channelId: archivedCh.id, archived: true },
      { actor: asUser('owner'), orgId },
    );

    const resA = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: 'hoa don dien luc', limit: 20 },
      { actor: asUser('memberA'), orgId },
    );
    const hitIdsA = resA.hits.map((h) => h.messageId);
    expect(hitIdsA).toContain(rootMsg.message.id);
    expect(hitIdsA).toContain(threadReply.message.id);
    expect(hitIdsA).not.toContain(deletedMsg.message.id);
    expect(resA.hits.map((h) => h.channelId)).not.toContain(archivedCh.id);

    const replyHit = resA.hits.find((h) => h.messageId === threadReply.message.id);
    expect(replyHit?.parentMessageId).toBe(rootMsg.message.id);

    // Explicit channelId scopes hits cleanly to the requested public channel.
    const scopedRes = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: 'hoa don dien luc', channelId: publicCh.id, limit: 20 },
      { actor: asUser('memberA'), orgId },
    );
    expect(scopedRes.hits.length).toBe(2);
    expect(scopedRes.hits.every((h) => h.channelId === publicCh.id)).toBe(true);

    // Punctuation-only query returns empty hits cleanly without SQL error.
    const resPunct = await runtime.query<MessengerMessageSearchResult>(
      'messenger.message.search',
      { q: '!!!' },
      { actor: asUser('memberA'), orgId },
    );
    expect(resPunct.hits).toEqual([]);

    // unreadMentionCount reflects unread mentions for memberA and resets after read.mark.
    const listBeforeRead = await runtime.query<MessengerChannelView[]>(
      'messenger.channel.list',
      { limit: 50 },
      { actor: asUser('memberA'), orgId },
    );
    const pubBeforeRead = listBeforeRead.find((c) => c.id === publicCh.id);
    expect(pubBeforeRead?.unreadMentionCount).toBe(1);

    const getBeforeRead = await runtime.query<MessengerChannelView>(
      'messenger.channel.get',
      { channelId: publicCh.id },
      { actor: asUser('memberA'), orgId },
    );
    expect(getBeforeRead.unreadMentionCount).toBe(1);

    await runtime.execute(
      'messenger.read.mark',
      { channelId: publicCh.id },
      { actor: asUser('memberA'), orgId },
    );
    const listAfterRead = await runtime.query<MessengerChannelView[]>(
      'messenger.channel.list',
      { limit: 50 },
      { actor: asUser('memberA'), orgId },
    );
    const pubAfterRead = listAfterRead.find((c) => c.id === publicCh.id);
    expect(pubAfterRead?.unreadMentionCount).toBe(0);
  });
});
