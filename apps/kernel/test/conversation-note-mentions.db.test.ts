// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for Front-style internal note @mentions and channel-access-scoped notifications (#12218):
// verifies mentioned_user_ids persistence, CHECK bounds, immutability, self-mention exclusion,
// channel_access private-channel isolation, direct.read gating, dispatch-time re-verification, and cross-org isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationEvent } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'conversations' };

suite('internal note @mentions & channel-access RBAC notifications (#12218)', () => {
  const dbName = `ludy_test_note_mentions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@mentions.test`, name: `Ten ${name}` }) as Promise<string>;

  let tick = 0;
  const ev = (kind: ConversationEvent['kind'], threadId: string, text: string): ConversationEvent => ({
    kind,
    threadId,
    ...(kind === 'comment_thread' ? { postId: 'post-1' } : {}),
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
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    pool = createPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 });
    db = createDb(pool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    await withClient(ADMIN, async (c) => void (await c.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`)));
  });

  it('persists valid mentions, notifies only authorized same-org channel readers (excluding self), and blocks private-channel & cross-org leakage', async () => {
    const owner = await person('owner');
    const deskAllowed = await person('desk-ok');
    const deskOtherChannel = await person('desk-other');
    const plainNoDirect = await person('plain');
    const orgBOwner = await person('orgb-owner');

    const { orgId } = await createOrg(rt, asUser(owner), `OrgA ${randomUUID().slice(0, 6)}`);
    const { orgId: orgB } = await createOrg(rt, asUser(orgBOwner), `OrgB ${randomUUID().slice(0, 6)}`);

    await rows(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')",
      [orgId, deskAllowed, deskOtherChannel, plainNoDirect],
    );
    await rows(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $4), ($1, $3, 'desk.agent', $4)",
      [orgId, deskAllowed, deskOtherChannel, owner],
    );

    const chVip = randomUUID();
    const chOther = randomUUID();
    await rows(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES
         ($1, $2, 'facebook_page', $3, 'VIP Page', 'active', $4),
         ($1, $5, 'facebook_page', $6, 'Other Page', 'active', $4)`,
      [orgId, chVip, `vip-${randomUUID().slice(0, 6)}`, owner, chOther, `oth-${randomUUID().slice(0, 6)}`],
    );

    // deskAllowed -> chVip only; deskOtherChannel -> chOther only (cannot read chVip!)
    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $5), ($1, $4, $6, $5)',
      [orgId, deskAllowed, chVip, deskOtherChannel, owner, chOther],
    );

    // Ingest a direct thread on chVip.
    await worker.execute(
      'kernel.conversation.ingest',
      { connectionId: chVip, events: [ev('direct', 'vip-dm-1', 'Bao gia VIP nhe')] },
      { actor: SYSTEM, orgId },
    );
    const convId = ((await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, 'vip-dm-1']))[0] as { id: string }).id;

    // Owner writes an internal note mentioning:
    // - owner (self -> kept in mentionedUserIds if authorized, but NEVER notified)
    // - deskAllowed (authorized same-org reader -> persisted & notified)
    // - deskOtherChannel (lacks channel_access to chVip -> filtered out, NEVER persisted or notified)
    // - plainNoDirect (lacks direct.read -> filtered out, NEVER persisted or notified)
    // - orgBOwner (different org -> filtered out, NEVER persisted or notified)
    const { noteId } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      {
        conversationId: convId,
        body: 'Nho @desk-ok kiem tra don VIP, khong de lo thong tin',
        mentionedUserIds: [owner, deskAllowed, deskOtherChannel, plainNoDirect, orgBOwner, deskAllowed],
      },
      { actor: asUser(owner), orgId },
    );

    // Verify conversation.get returns only authorized mentionedUserIds (deduplicated).
    const detail = await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(deskAllowed), orgId });
    const note = detail.notes.find((n) => n.id === noteId);
    expect(note).toBeDefined();
    expect(note?.mentionedUserIds).toEqual([owner, deskAllowed]);

    // Dispatch the emitted outbox event.
    const events = await rows<{ id: string; payload: unknown }>(
      "SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.note_mentioned' ORDER BY id DESC LIMIT 1",
      [orgId],
    );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.payload)).not.toContain('don VIP');

    await worker.execute('kernel.notification.dispatch', { eventId: events[0]!.id }, { actor: SYSTEM, orgId });

    // Only deskAllowed received a kernel.conversation_note_mention notification (never self, deskOtherChannel, plainNoDirect, or orgBOwner).
    const notices = await rows<{ user_id: string; kind: string; subject_type: string; subject_id: string; detail: unknown }>(
      "SELECT user_id, kind, subject_type, subject_id, detail FROM ludy_kernel.notification WHERE kind = 'kernel.conversation_note_mention' AND subject_id = $1",
      [convId],
    );
    expect(notices).toEqual([
      {
        user_id: deskAllowed,
        kind: 'kernel.conversation_note_mention',
        subject_type: 'kernel.conversation',
        subject_id: convId,
        detail: { noteId },
      },
    ]);

    // Dispatch-time re-verification: if channel_access is revoked before dispatch runs, zero notifications are sent.
    const { noteId: note2Id } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      { conversationId: convId, body: 'Ghi chu thu 2', mentionedUserIds: [deskAllowed] },
      { actor: asUser(owner), orgId },
    );
    await rows(
      'UPDATE ludy_kernel.channel_access SET channel_connection_id = $1 WHERE org_id = $2 AND user_id = $3',
      [chOther, orgId, deskAllowed],
    ).catch(async () => {
      // channel_access has REVOKE UPDATE; use DELETE + INSERT as admin.
      await rows('DELETE FROM ludy_kernel.channel_access WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
      await rows(
        'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)',
        [orgId, deskAllowed, chOther, owner],
      );
    });
    const ev2 = await rows<{ id: string }>(
      "SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.conversation.note_mentioned' ORDER BY id DESC LIMIT 1",
      [orgId],
    );
    const dispatchRes = await worker.execute<{ sent: number }>('kernel.notification.dispatch', { eventId: ev2[0]!.id }, { actor: SYSTEM, orgId });
    expect(dispatchRes.sent).toBe(0);
    const note2Notices = await rows(
      "SELECT id FROM ludy_kernel.notification WHERE kind = 'kernel.conversation_note_mention' AND detail->>'noteId' = $1",
      [note2Id],
    );
    expect(note2Notices).toHaveLength(0);

    // Regular member author (non-owner/admin branch) writing a note on a private direct thread:
    // restores channel_access for deskAllowed, verifies allowed reader (owner) is kept while
    // deskOtherChannel and plainNoDirect are dropped.
    await rows('DELETE FROM ludy_kernel.channel_access WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
    await rows(
      'INSERT INTO ludy_kernel.channel_access (org_id, user_id, channel_connection_id, created_by) VALUES ($1, $2, $3, $4)',
      [orgId, deskAllowed, chVip, owner],
    );
    const { noteId: memberNoteId } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      { conversationId: convId, body: 'Ghi chu cua thanh vien', mentionedUserIds: [owner, deskOtherChannel, plainNoDirect] },
      { actor: asUser(deskAllowed), orgId },
    );
    const memberNoteRow = await rows<{ mentioned_user_ids: string[] }>(
      'SELECT mentioned_user_ids FROM ludy_kernel.conversation_note WHERE id = $1',
      [memberNoteId],
    );
    expect(memberNoteRow[0]?.mentioned_user_ids).toEqual([owner]);

    // Role revocation: removing desk.agent from deskAllowed drops direct.read, so mentioning them
    // is neither stored nor notified even while channel_access remains.
    await rows('DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2', [orgId, deskAllowed]);
    const { noteId: note3Id } = await rt.execute<{ noteId: string }>(
      'kernel.conversation.note',
      { conversationId: convId, body: 'Ghi chu thu 3', mentionedUserIds: [deskAllowed] },
      { actor: asUser(owner), orgId },
    );
    const note3Row = await rows<{ mentioned_user_ids: string[] }>(
      'SELECT mentioned_user_ids FROM ludy_kernel.conversation_note WHERE id = $1',
      [note3Id],
    );
    expect(note3Row[0]?.mentioned_user_ids).toEqual([]);

    // Note immutability preserved: app role cannot UPDATE conversation_note.
    await expect(
      pool.query('UPDATE ludy_kernel.conversation_note SET mentioned_user_ids = $1 WHERE id = $2', [[], noteId]),
    ).rejects.toMatchObject({ code: '42501' });

    // CHECK constraint rejects > 20 mentions or NULL elements.
    const tooMany = Array.from({ length: 21 }, () => randomUUID());
    await expect(
      rows(
        'INSERT INTO ludy_kernel.conversation_note (org_id, conversation_id, author_user_id, body, mentioned_user_ids) VALUES ($1, $2, $3, $4, $5)',
        [orgId, convId, owner, 'Too many', tooMany],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      rows(
        'INSERT INTO ludy_kernel.conversation_note (org_id, conversation_id, author_user_id, body, mentioned_user_ids) VALUES ($1, $2, $3, $4, ARRAY[NULL::uuid])',
        [orgId, convId, owner, 'Null elem'],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Org B is completely unaffected.
    expect((await rows('SELECT id FROM ludy_kernel.notification WHERE org_id = $1', [orgB])).length).toBe(0);
  });
});
