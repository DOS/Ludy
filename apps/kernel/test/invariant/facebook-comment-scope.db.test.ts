// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant for Facebook Page intake scope gating (#13746, #13768):
// A facebook_page connection holding pages_messaging without pages_read_user_content must:
// - drop comment_thread events (including comment edits and comment-only batches),
// - continue ingesting direct messages,
// - still accept comment_thread removal tombstones (both for missing comments and for comments
//   stored before scope narrowing, blanking their body and setting platform_removed_at).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test
// and ./fixtures/*. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a PostgreSQL 17 superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationIngested } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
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

const MESSAGING_ONLY_SCOPES = [
  'pages_show_list',
  'pages_manage_posts',
  'pages_read_engagement',
  'pages_manage_metadata',
  'pages_messaging',
];
const FULL_INBOX_SCOPES = [...MESSAGING_ONLY_SCOPES, 'pages_read_user_content'];

suite('Facebook Page pages_messaging-only comment_thread rejection invariants (#13768)', () => {
  const dbName = `ludy_test_fb_cmt_scope_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asSystem = { type: 'system' as const, component: 'fb-comment-scope-invariant' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedFacebookPage(scopes: readonly string[]) {
    const owner = (await upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `owner-${randomUUID().slice(0, 8)}@fb-scope-inv.test`,
      name: null,
    })) as string;
    const { orgId } = await createOrg(api, asUser(owner), `FB Scope Org ${randomUUID().slice(0, 6)}`);
    const connectionId = randomUUID();
    const externalAccountId = `fb-page-${randomUUID().slice(0, 12)}`;
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection
           (org_id, id, provider, external_account_id, display_name, scopes, connected_by)
         VALUES ($1, $2, 'facebook_page', $3, 'FB Page Scope Invariant', $4::text[], $5)`,
        [orgId, connectionId, externalAccountId, [...scopes], owner],
      ),
    );
    return { orgId, connectionId };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const defs = {
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('drops comment_thread events (including edits), stores direct messages, and passes missing comment tombstones', async () => {
    const { orgId, connectionId } = await seedFacebookPage(MESSAGING_ONLY_SCOPES);
    const nowIso = new Date().toISOString();

    const mixed = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_msg_only',
            postId: 'post_msg_only',
            messageId: 'cmt_msg_only',
            direction: 'in',
            contact: { id: 'cust_msg_only', name: 'Khach' },
            text: 'Comment must be dropped without pages_read_user_content',
            at: nowIso,
          },
          {
            kind: 'direct',
            threadId: 'dm_msg_only',
            messageId: 'msg_msg_only',
            direction: 'in',
            contact: { id: 'cust_msg_only', name: 'Khach' },
            text: 'Direct message must be stored with pages_messaging',
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(mixed).toMatchObject({ stored: 1, duplicates: 0, ignored: 1 });

    // Comment-only batch including an edited event must hit early return with zero rows stored.
    const commentOnly = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_msg_only',
            postId: 'post_msg_only',
            messageId: 'cmt_only_new',
            direction: 'in',
            contact: { id: 'cust_msg_only', name: 'Khach' },
            text: 'Comment-only batch must be dropped',
            at: nowIso,
          },
          {
            kind: 'comment_thread',
            threadId: 'post_msg_only',
            postId: 'post_msg_only',
            messageId: 'cmt_only_edit',
            direction: 'in',
            contact: { id: 'cust_msg_only', name: 'Khach' },
            text: 'Edited comment must not bypass scope check',
            edited: true,
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(commentOnly).toMatchObject({ stored: 0, duplicates: 0, ignored: 2 });

    const storedConversations = await withAdmin(async (c) =>
      (
        await c.query<{ kind: string }>(
          'SELECT kind FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2',
          [orgId, connectionId],
        )
      ).rows,
    );
    expect(storedConversations.map((r) => r.kind)).toEqual(['direct']);

    const storedMessages = await withAdmin(async (c) =>
      (
        await c.query<{ external_message_id: string | null; kind: string }>(
          `SELECT external_message_id, kind
             FROM ludy_kernel.conversation_message
            WHERE org_id = $1 AND channel_connection_id = $2`,
          [orgId, connectionId],
        )
      ).rows,
    );
    expect(storedMessages).toEqual([{ external_message_id: 'msg_msg_only', kind: 'direct' }]);

    // Removal tombstone for a missing comment still passes through so future/past removals are tracked.
    const tombstoneRes = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_msg_only',
            postId: 'post_msg_only',
            messageId: 'cmt_missing',
            direction: 'in',
            contact: { id: 'cust_msg_only', name: 'Khach' },
            text: '',
            removed: true,
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(tombstoneRes).toMatchObject({ stored: 1, duplicates: 0, ignored: 0 });

    const tombstones = await withAdmin(async (c) =>
      (
        await c.query<{ body: string; platform_removed_at: Date | null }>(
          `SELECT body, platform_removed_at
             FROM ludy_kernel.conversation_message
            WHERE org_id = $1 AND channel_connection_id = $2 AND external_message_id = 'cmt_missing'`,
          [orgId, connectionId],
        )
      ).rows,
    );
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]?.body).toBe('');
    expect(tombstones[0]?.platform_removed_at).not.toBeNull();
  });

  it('drops new comment_thread events after narrowing to pages_messaging-only while blanking previously stored comments on removal', async () => {
    const { orgId, connectionId } = await seedFacebookPage(FULL_INBOX_SCOPES);
    const nowIso = new Date().toISOString();

    const initial = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_narrow',
            postId: 'post_narrow',
            messageId: 'cmt_before_narrow',
            direction: 'in',
            contact: { id: 'cust_narrow', name: 'Khach' },
            text: 'Stored while pages_read_user_content was granted',
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(initial).toMatchObject({ stored: 1, duplicates: 0, ignored: 0 });

    await withAdmin((c) =>
      c.query(
        'UPDATE ludy_kernel.channel_connection SET scopes = $3::text[] WHERE org_id = $1 AND id = $2',
        [orgId, connectionId, MESSAGING_ONLY_SCOPES],
      ),
    );

    const afterNarrow = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_narrow',
            postId: 'post_narrow',
            messageId: 'cmt_after_narrow',
            direction: 'in',
            contact: { id: 'cust_narrow', name: 'Khach' },
            text: 'Must be dropped after pages_read_user_content was removed',
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(afterNarrow).toMatchObject({ stored: 0, duplicates: 0, ignored: 1 });

    // Removal for the previously stored comment still passes through and scrubs the stored body.
    const removalRes = await worker.execute<ConversationIngested>(
      'kernel.conversation.ingest',
      {
        connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 'post_narrow',
            postId: 'post_narrow',
            messageId: 'cmt_before_narrow',
            direction: 'in',
            contact: { id: 'cust_narrow', name: 'Khach' },
            text: '',
            removed: true,
            at: nowIso,
          },
        ],
      },
      { actor: asSystem, orgId },
    );
    expect(removalRes).toMatchObject({ stored: 0, duplicates: 1, ignored: 0 });

    const rows = await withAdmin(async (c) =>
      (
        await c.query<{ external_message_id: string | null; body: string; platform_removed_at: Date | null }>(
          `SELECT external_message_id, body, platform_removed_at
             FROM ludy_kernel.conversation_message
            WHERE org_id = $1 AND channel_connection_id = $2
            ORDER BY external_message_id`,
          [orgId, connectionId],
        )
      ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.external_message_id).toBe('cmt_before_narrow');
    expect(rows[0]?.body).toBe('');
    expect(rows[0]?.platform_removed_at).not.toBeNull();
  });
});
