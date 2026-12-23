// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for internal note @mentions (#12218):
// enforces private-channel channel_access isolation, direct.read gating (both owner/admin and
// regular-member author branches), dispatch-time access re-verification after channel or role
// revocation, cross-org tenant isolation, note immutability (REVOKE UPDATE), and CHECK bounds.
// Self-contained inside test/invariant/ (imports only packages under test and local fixtures).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationEvent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('invariant: internal note @mention authorization, channel isolation & immutability (#12218)', () => {
  const dbName = `ludy_inv_note_mentions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    withClient(adminUrl, async (c) => (await c.query<T>(text, params)).rows);
  const person = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@example.com`, name: `Ten ${name}` }) as Promise<string>;

  let tick = 0;
  const ev = (threadId: string, text: string): ConversationEvent => ({
    kind: 'direct',
    threadId,
    messageId: `m-${threadId}-${tick++}`,
    direction: 'in',
    contact: { id: `c-${threadId}`, name: `Khach ${threadId}` },
    text,
    at: new Date(Date.now() - 300_000 + tick * 1000).toISOString(),
  });

  beforeAll(async () => {
    await withClient(ADMIN as string, async (c) => void (await c.query(`CREATE DATABASE ${dbName}`)));
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate(adminUrl, MIGRATIONS);
    await setRolePasswords(adminUrl, { app: 'app_pw', worker: 'worker_pw' });
    pool = createPool(urlFor('ludy_app', 'app_pw'));
    workerPool = createPool(urlFor('ludy_worker', 'worker_pw'));
    db = createDb(adminUrl);
    rt = new Runtime(pool, { manifests: TEST_MANIFESTS });
    rt.registerAll(kernelCommands, kernelQueries);
    worker = new Runtime(workerPool, { manifests: TEST_MANIFESTS });
    worker.registerAll(kernelCommands, kernelQueries);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    await db?.destroy();
    if (ADMIN) {
      await withClient(ADMIN, async (c) => {
        await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
        await c.query(`DROP DATABASE IF EXISTS ${dbName}`);
      });
    }
  });

  it('enforces channel_access, direct.read, cross-org isolation, dispatch-time revocation, immutability, and CHECK bounds', async () => {
    const owner = await person('inv-owner');
    const deskAllowed = await person('inv-desk-allowed');
    const deskOther = await person('inv-desk-other');
    const plainNoDirect = await person('inv-plain');
    const orgBOwner = await person('inv-orgb-owner');

    const { orgId } = await createOrg(db, { name: 'Inv Org A', slug: 'inv-note-a', ownerUserId: owner, modules: ['kernel', 'social'] });
    const { orgId: orgB } = await createOrg(db, { name: 'Inv Org B', slug: 'inv-note-b', ownerUserId: orgBOwner, modules: ['kernel', 'social'] });

    for (const userId of [deskAllowed, deskOther, plainNoDirect]) {
      await rows('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, userId, 'member']);
    }
    for (const userId of [deskAllowed, deskOther]) {
      await rows(
        'INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, created_by) VALUES ($1, $2, $3, $4)',
        [orgId, userId, 'desk.agent', owner],
      );
    }

    const chVip = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, scopes, created_by)
         VALUES ($1, 'facebook_page', 'fb-inv-vip', 'Kenh VIP', 'active', ARRAY['messages'], $2) RETURNING id`,
        [orgId, owner],
      )
    )[0]!.id;
    const chOther = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, scopes, created_by)
         VALUES ($1, 'facebook_page', 'fb-inv-other', 'Kenh Khac', 'active', ARRAY['messages'], $2) RETURNING id`,
        [orgId, owner],
      )
    )[0]!.id;

    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4), ($1, $5, $6, $4)',
      [orgId, deskAllowed, chVip, owner, deskOther, chOther],
    );

    const { conversationIds } = await worker.execute<{ conversationIds: string[] }>(
      'kernel.conversation.ingest',
      { connectionId: chVip, events: [ev('dm-inv-1', 'Tin nhan rieng')] },
      { actor: SYSTEM, orgId },
    );
    const convId = conversationIds[0]!;

    // 1. Owner branch: unauthorized channel, missing direct.read, and foreign org are dropped.
    const { noteId } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      {
        conversationId: convId,
        body: 'Noi dung bi mat',
        mentionedUserIds: [owner, deskAllowed, deskOther, plainNoDirect, orgBOwner],
      },
      { actor: asUser(owner), orgId },
    );
    const stored = await rows<{ mentioned_user_ids: string[] }>(
      'SELECT mentioned_user_ids FROM ludy_kernel.conversation_note WHERE id = $1',
      [noteId],
    );
    expect(stored[0]?.mentioned_user_ids).toEqual([owner, deskAllowed]);

    // 2. Dispatch-time channel revocation: revoking channel_access before dispatch sends zero notifications.
    await rows('DELETE FROM ludy_kernel.channel_access WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, deskAllowed, chOther, owner],
    );
    const ev1 = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.note_mentioned' ORDER BY id DESC LIMIT 1",
      [orgId],
    );
    const dispatchRes = await worker.execute<{ sent: number }>('kernel.notification.dispatch', { eventId: ev1[0]!.id }, { actor: SYSTEM, orgId });
    expect(dispatchRes.sent).toBe(0);

    // 3. Regular member author branch + role revocation.
    await rows('DELETE FROM ludy_kernel.channel_access WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, deskAllowed, chVip, owner],
    );
    const { noteId: memberNoteId } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      { conversationId: convId, body: 'Ghi chu thanh vien', mentionedUserIds: [owner, deskOther, plainNoDirect, orgBOwner] },
      { actor: asUser(deskAllowed), orgId },
    );
    const memberStored = await rows<{ mentioned_user_ids: string[] }>(
      'SELECT mentioned_user_ids FROM ludy_kernel.conversation_note WHERE id = $1',
      [memberNoteId],
    );
    expect(memberStored[0]?.mentioned_user_ids).toEqual([owner]);

    await rows('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
    const { noteId: revokedRoleNoteId } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      { conversationId: convId, body: 'Sau khi thu hoi quyen', mentionedUserIds: [deskAllowed] },
      { actor: asUser(owner), orgId },
    );
    const revokedStored = await rows<{ mentioned_user_ids: string[] }>(
      'SELECT mentioned_user_ids FROM ludy_kernel.conversation_note WHERE id = $1',
      [revokedRoleNoteId],
    );
    expect(revokedStored[0]?.mentioned_user_ids).toEqual([]);

    // 4. Note immutability (app role cannot UPDATE conversation_note).
    await expect(
      pool.query('UPDATE ludy_kernel.conversation_note SET mentioned_user_ids = $1 WHERE id = $2', [[], noteId]),
    ).rejects.toMatchObject({ code: '42501' });

    // 5. CHECK constraint rejects > 20 mentions and NULL elements.
    await expect(
      rows(
        'INSERT INTO ludy_kernel.conversation_note (org_id, conversation_id, author_user_id, body, mentioned_user_ids) VALUES ($1, $2, $3, $4, $5)',
        [orgId, convId, owner, 'Too many', Array.from({ length: 21 }, () => randomUUID())],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      rows(
        'INSERT INTO ludy_kernel.conversation_note (org_id, conversation_id, author_user_id, body, mentioned_user_ids) VALUES ($1, $2, $3, $4, ARRAY[NULL::uuid])',
        [orgId, convId, owner, 'Null elem'],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 6. Foreign org B has zero notifications.
    expect((await rows('SELECT id FROM ludy_kernel.notification WHERE org_id = $1', [orgB])).length).toBe(0);
  });
});
