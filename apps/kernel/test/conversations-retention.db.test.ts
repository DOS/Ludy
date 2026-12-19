// SPDX-License-Identifier: AGPL-3.0-only
// Conversation retention, erasure and Meta's data deletion on PostgreSQL 17 (CV6, #2305): how long threads are kept and who sets it,
// the nightly purge of what is past it (per org, in batches, nothing of a message in the audit row), erasing one customer (R3,
// owners and admins), the one Meta callback that fans out to the Ads and the conversation sides under one code, and the export
// listing the conversation tables. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { platformUserHash } from '@ludy/ad-platform';
import { sandboxNoticeBody } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { EXPORT_TABLE_NAMES, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationEvent, ConversationRetention } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { purgeExpiredConversations, runConversationDeletions, runConversationIntake, runConversationSync } from '../src/conversations-worker.ts';
import { acceptMetaDeletion, conversationSignedRequestHash, metaDeletionStatus, renderMetaDeletionStatus } from '../src/meta-deletion.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = 'meta-pages-app-secret-for-the-test';

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('conversation retention, erasure and the Meta deletion callback on PostgreSQL (CV6, #2305)', () => {
  const dbName = `ludy_test_conversations_cv6_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  async function park(body: Buffer): Promise<void> {
    const client = new pg.Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('SELECT ludy_kernel.conversation_inbound_enqueue($1, $2)', ['sandbox', body]);
    } finally {
      await client.end();
    }
  }
  const intake = () => runConversationIntake({ workerDb, runtime: worker, log: () => {} });

  type Org = { orgId: string; owner: string; admin: string; lan: string; viewer: string; connectionId: string; accountId: string };
  async function org(): Promise<Org> {
    const user = async (tag: string) => (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${tag}-${randomUUID().slice(0, 8)}@cv6.test`, name: null })) as string;
    const [owner, adm, lan, viewer] = [await user('owner'), await user('admin'), await user('lan'), await user('viewer')];
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adm, lan, viewer]);
    });
    const accountId = `sandbox-${randomUUID().slice(0, 8)}`;
    const sealed = vault.seal(JSON.stringify({ accessToken: `sbx_${randomBytes(24).toString('base64url')}` }), { orgId, provider: 'sandbox', externalAccountId: accountId });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'sandbox', externalAccountId: accountId, displayName: 'Kênh thử', scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(owner), orgId },
    );
    return { orgId, owner, admin: adm, lan, viewer, connectionId, accountId };
  }

  // A thread from a customer, taken in through the intake. Its last message is aged by `months` when asked.
  async function thread(o: Org, threadId: string, text: string, customer = 'u-1', months = 0, status: 'new' | 'pending' | 'resolved' = 'new'): Promise<string> {
    const ev: ConversationEvent = { kind: 'comment_thread', threadId, postId: 'post-1', messageId: `m-${randomUUID().slice(0, 8)}`, direction: 'in', contact: { id: customer, name: `Khách ${customer}` }, text, at: new Date().toISOString() };
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [ev] }));
    await intake();
    const [row] = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, threadId]);
    const id = (row as { id: string }).id;
    if (months > 0) await rows(`UPDATE ludy_kernel.conversation SET last_message_at = now() - make_interval(months => $2, days => 3), opened_at = now() - make_interval(months => $2, days => 3) WHERE org_id = $1 AND id = $3`, [o.orgId, months, id]);
    if (status === 'resolved') {
      await rows(`UPDATE ludy_kernel.conversation SET status = 'resolved', resolved_at = COALESCE(last_message_at, opened_at) WHERE org_id = $1 AND id = $2`, [o.orgId, id]);
    } else if (status === 'pending') {
      await rows(`UPDATE ludy_kernel.conversation SET status = 'pending', resolved_at = NULL WHERE org_id = $1 AND id = $2`, [o.orgId, id]);
    }
    return id;
  }
  const threads = async (o: Org) => (await rows<{ external_thread_id: string }>('SELECT external_thread_id FROM ludy_kernel.conversation WHERE org_id = $1 ORDER BY external_thread_id', [o.orgId])).map((r) => r.external_thread_id);
  const count = async (table: string, o: Org) => Number((await rows<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.${table} WHERE org_id = $1`, [o.orgId]))[0]?.n);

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    pool = createPool({ connectionString: appUrl, max: 4 });
    db = createDb(pool);
    const w = new URL(adminUrl);
    w.username = 'ludy_worker';
    w.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: w.toString(), max: 2 });
    workerDb = createDb(workerPool);
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  describe('the retention setting', () => {
    it('is 24 months until an owner or admin chooses, readable by every member', async () => {
      const o = await org();
      for (const who of [o.owner, o.admin, o.lan, o.viewer]) {
        expect(await rt.query<ConversationRetention>('kernel.conversation.retention', {}, { actor: asUser(who), orgId: o.orgId })).toEqual({ retentionMonths: 24, isDefault: true });
      }
      const set = await rt.execute<ConversationRetention>('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(o.admin), orgId: o.orgId });
      expect(set).toEqual({ retentionMonths: 6, isDefault: false });
      expect(await rt.query('kernel.conversation.retention', {}, { actor: asUser(o.viewer), orgId: o.orgId })).toEqual({ retentionMonths: 6, isDefault: false });
      // Changed again by the owner, and to keeping everything.
      await rt.execute('kernel.conversation.retention_set', { retentionMonths: null }, { actor: asUser(o.owner), orgId: o.orgId });
      expect(await rt.query('kernel.conversation.retention', {}, { actor: asUser(o.lan), orgId: o.orgId })).toEqual({ retentionMonths: null, isDefault: false });
      expect(await count('conversation_setting', o)).toBe(1);
      // The audit row says what was chosen, nothing else.
      const [audit] = await rows<{ detail: { retention_months: number | null } }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.retention_set' AND outcome = 'ok' ORDER BY id DESC LIMIT 1", [o.orgId]);
      expect(audit?.detail).toMatchObject({ retention_months: null });
    });

    it('is refused to a member or viewer, to a month count the product does not offer, and never crosses orgs', async () => {
      const o = await org();
      const other = await org();
      for (const who of [o.lan, o.viewer]) {
        await expect(rt.execute('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(who), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      }
      await expect(rt.execute('kernel.conversation.retention_set', { retentionMonths: 3 }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 422 });
      await expect(rt.execute('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(o.owner), orgId: other.orgId })).rejects.toBeTruthy();
      expect(await count('conversation_setting', o)).toBe(0);
      expect(await count('conversation_setting', other)).toBe(0);
    });
  });

  describe('the nightly purge', () => {
    it('deletes threads past each org’s own retention, with their messages, notes, read marks and orphan identities, and nothing else', async () => {
      const a = await org();
      const b = await org();
      const c = await org();
      await rt.execute('kernel.conversation.retention_set', { retentionMonths: 12 }, { actor: asUser(a.owner), orgId: a.orgId });
      await rt.execute('kernel.conversation.retention_set', { retentionMonths: null }, { actor: asUser(c.owner), orgId: c.orgId });
      // Org a (12 months): one resolved thread 13 months old, one 11 months old. Org b (default 24): 13 and 25 months. Org c (keep): 30 months.
      const aOld = await thread(a, 'a-old', 'Tin nhắn cũ của khách', 'u-old', 13, 'resolved');
      await thread(a, 'a-new', 'Tin nhắn mới', 'u-new', 11, 'resolved');
      await thread(b, 'b-mid', 'Tin nhắn 13 tháng', 'u-mid', 13, 'resolved');
      await thread(b, 'b-old', 'Tin nhắn 25 tháng', 'u-ancient', 25, 'resolved');
      await thread(c, 'c-old', 'Tin nhắn 30 tháng', 'u-keep', 30, 'resolved');
      // A note and a read mark hang on the old thread of org a.
      await rt.execute('kernel.conversation.note', { conversationId: aOld, body: 'Ghi chú nội bộ' }, { actor: asUser(a.lan), orgId: a.orgId });
      await rt.execute('kernel.conversation.mark_read', { conversationId: aOld, seq: 1 }, { actor: asUser(a.owner), orgId: a.orgId });
      expect(await count('conversation_note', a)).toBe(1);
      const dueBefore = (await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.conversation_purge_due($1)', [1000])).rows.map((r) => r.org_id);
      expect(dueBefore).toEqual(expect.arrayContaining([a.orgId, b.orgId]));
      expect(dueBefore).not.toContain(c.orgId);
      const purged = await purgeExpiredConversations({ runtime: worker, workerDb });
      expect(purged).toBeGreaterThanOrEqual(2);
      expect(await threads(a)).toEqual(['a-new']);
      expect(await threads(b)).toEqual(['b-mid']);
      expect(await threads(c)).toEqual(['c-old']);
      // What hung on the purged thread went with it; the identity of the thread that stays stays, the orphan's does not.
      expect(await count('conversation_note', a)).toBe(0);
      expect(await count('conversation_read', a)).toBe(0);
      expect(await count('conversation_message', a)).toBe(1);
      expect((await rows<{ external_user_id: string }>('SELECT external_user_id FROM ludy_kernel.conversation_identity WHERE org_id = $1', [a.orgId])).map((r) => r.external_user_id)).toEqual(['u-new']);
      expect(await count('conversation_identity', c)).toBe(1);
      // The audit row of the purge carries counts and the retention, never a word a customer wrote.
      const audit = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.purge_expired' AND outcome = 'ok'", [a.orgId]);
      expect(audit).toHaveLength(1);
      const text = JSON.stringify(audit[0]?.detail);
      expect(text).toContain('"threads":1');
      for (const word of ['Tin nhắn cũ', 'Ghi chú nội bộ', 'Khách u-old', 'u-old']) expect(text).not.toContain(word);
      // A second pass finds nothing more, and an org that keeps everything is never listed as due.
      expect(await purgeExpiredConversations({ runtime: worker, workerDb })).toBe(0);
      expect((await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.conversation_purge_due($1)', [1000])).rows.map((r) => r.org_id)).not.toContain(c.orgId);
    });

    it('works in batches, tells the caller when more is left, and is the system’s alone', async () => {
      const o = await org();
      for (let i = 0; i < 3; i++) await thread(o, `batch-${i}`, `Tin ${i}`, `u-b${i}`, 30, 'resolved');
      await expect(rt.execute('kernel.conversation.purge_expired', { limit: 2 }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
      const first = await worker.execute<{ threads: number; more: boolean }>('kernel.conversation.purge_expired', { limit: 2 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
      expect(first).toMatchObject({ threads: 2, more: true });
      const second = await worker.execute<{ threads: number; more: boolean }>('kernel.conversation.purge_expired', { limit: 2 }, { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId });
      expect(second).toMatchObject({ threads: 1, more: false });
      expect(await threads(o)).toEqual([]);
      // The listing of due orgs is the worker login's alone.
      await expect(pool.query('SELECT * FROM ludy_kernel.conversation_purge_due(10)')).rejects.toMatchObject({ code: '42501' });
    });

    it('visits an org that keeps threads forever when an identity nobody names has sat for a day, and sweeps it (#4381)', async () => {
      const keep = await org();
      const fresh = await org();
      const named = await org();
      for (const o of [keep, fresh, named]) await rt.execute('kernel.conversation.retention_set', { retentionMonths: null }, { actor: asUser(o.owner), orgId: o.orgId });
      // Keep: a thread (its customer is named) and an identity no thread or message names, a day and more old. Fresh: such an identity made just now. Named: only the customer of a thread, however old.
      // The kept thread is 30 months old: the visit through the new branch must leave an old thread of a keep-forever org alone.
      await thread(keep, 'k-1', 'Tin của khách giữ', 'u-kept', 30, 'resolved');
      const orphan = randomUUID();
      const identity = (o: Org, id: string, who: string) => rows("INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', $3, 'Khách mồ côi')", [o.orgId, id, who]);
      await identity(keep, orphan, 'u-orphan');
      await identity(fresh, randomUUID(), 'u-fresh');
      await thread(named, 'n-1', 'Tin của khách có luồng', 'u-named');
      await rows("UPDATE ludy_kernel.conversation_identity SET created_at = now() - interval '3 days', updated_at = now() - interval '3 days' WHERE org_id = ANY ($1::uuid[])", [[keep.orgId, named.orgId]]);
      const due = async () => (await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.conversation_purge_due($1)', [1000])).rows.map((r) => r.org_id);
      const before = await due();
      expect(before).toContain(keep.orgId);
      // Not listed: an identity made a moment ago (an intake about to give it a thread), and one a thread names.
      expect(before).not.toContain(fresh.orgId);
      expect(before).not.toContain(named.orgId);
      // The purge visits the org and sweeps the identity, whatever the retention; the thread and its customer stay.
      expect(await purgeExpiredConversations({ runtime: worker, workerDb })).toBe(0);
      expect((await rows<{ external_user_id: string }>('SELECT external_user_id FROM ludy_kernel.conversation_identity WHERE org_id = $1', [keep.orgId])).map((r) => r.external_user_id)).toEqual(['u-kept']);
      expect(await threads(keep)).toEqual(['k-1']);
      expect(await count('conversation_identity', fresh)).toBe(1);
      expect(await due()).not.toContain(keep.orgId);
      // A person who only replied in a thread is named by that message, so their identity is not an orphan either.
      const replier = randomUUID();
      await identity(named, replier, 'u-replier');
      await rows("UPDATE ludy_kernel.conversation_message SET author_identity_id = $2 WHERE org_id = $1 AND direction = 'in'", [named.orgId, replier]);
      await rows("UPDATE ludy_kernel.conversation_identity SET updated_at = now() - interval '3 days' WHERE org_id = $1 AND id = $2", [named.orgId, replier]);
      expect(await due()).not.toContain(named.orgId);
    });

    it('purges after the retention is shortened, and not before it', async () => {
      const o = await org();
      await thread(o, 'short-1', 'Cũ 8 tháng', 'u-s1', 8, 'resolved');
      expect(await purgeExpiredConversations({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(0);
      expect(await threads(o)).toEqual(['short-1']);
      await rt.execute('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(o.owner), orgId: o.orgId });
      await purgeExpiredConversations({ runtime: worker, workerDb });
      expect(await threads(o)).toEqual([]);
    });

    it('exempts open and pending threads from age-based retention purge until resolved, while keeping explicit erasure unaffected (#6019)', async () => {
      const onlyOpen = await org();
      const mixed = await org();
      for (const o of [onlyOpen, mixed]) {
        await rt.execute('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(o.owner), orgId: o.orgId });
      }
      const openNewId = await thread(onlyOpen, 'open-new', 'Khách hỏi chưa đóng', 'u-open-new', 12, 'new');
      const openPendingId = await thread(onlyOpen, 'open-pending', 'Đang chờ xử lý', 'u-open-pending', 12, 'pending');
      const mixedNewId = await thread(mixed, 'mixed-new', 'Vẫn đang mở', 'u-mixed-new', 12, 'new');
      const mixedPendingId = await thread(mixed, 'mixed-pending', 'Đang chờ khách', 'u-mixed-pending', 12, 'pending');
      await thread(mixed, 'mixed-resolved', 'Đã xong từ lâu', 'u-mixed-resolved', 12, 'resolved');
      const reopenedId = await thread(mixed, 'mixed-reopened', 'Mở lại sau khi đóng', 'u-mixed-reopened', 12, 'resolved');
      await rt.execute('kernel.conversation.reopen', { conversationId: reopenedId }, { actor: asUser(mixed.owner), orgId: mixed.orgId });

      const due = async () => (await workerPool.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.conversation_purge_due($1)', [1000])).rows.map((r) => r.org_id);
      const dueBefore = await due();
      // An org holding only aged open/pending threads is not listed as due and purges nothing.
      expect(dueBefore).not.toContain(onlyOpen.orgId);
      expect(dueBefore).toContain(mixed.orgId);
      const direct = await worker.execute<{ threads: number; more: boolean }>('kernel.conversation.purge_expired', { limit: 10 }, { actor: { type: 'system', component: 'conversations' }, orgId: onlyOpen.orgId });
      expect(direct).toMatchObject({ threads: 0, more: false });
      expect(await threads(onlyOpen)).toEqual(['open-new', 'open-pending']);

      // The mixed org purges only the resolved aged thread; new, pending, and reopened threads stay intact.
      const purged = await purgeExpiredConversations({ runtime: worker, workerDb });
      expect(purged).toBe(1);
      expect(await threads(mixed)).toEqual(['mixed-new', 'mixed-pending', 'mixed-reopened']);
      expect(await due()).not.toContain(mixed.orgId);

      // Once an aged open/pending thread is resolved, it becomes eligible and is purged on the next pass.
      await rt.execute('kernel.conversation.resolve', { conversationId: mixedPendingId }, { actor: asUser(mixed.owner), orgId: mixed.orgId });
      expect(await due()).toContain(mixed.orgId);
      expect(await purgeExpiredConversations({ runtime: worker, workerDb })).toBe(1);
      expect(await threads(mixed)).toEqual(['mixed-new', 'mixed-reopened']);
      expect(await due()).not.toContain(mixed.orgId);

      // Explicit data-rights erasure still erases open/pending threads regardless of status.
      await rt.execute('kernel.conversation.erase_contact', { conversationId: openNewId, confirm: true }, { actor: asMfa(onlyOpen.owner), orgId: onlyOpen.orgId, idempotencyKey: randomUUID() });
      expect(await threads(onlyOpen)).toEqual(['open-pending']);
      expect(openPendingId).toBeDefined();
      expect(mixedNewId).toBeDefined();
    });
  });

  describe('erasing one customer', () => {
    it('deletes every thread of that customer with its messages and notes and their identity, and no one else’s, behind a fresh second factor', async () => {
      const o = await org();
      const mine = await thread(o, 'e-1', 'Số điện thoại của tôi là 0912345678', 'u-erase');
      await thread(o, 'e-2', 'Một bình luận khác của tôi', 'u-erase');
      await thread(o, 'e-3', 'Bình luận của người khác', 'u-other');
      await rt.execute('kernel.conversation.note', { conversationId: mine, body: 'Khách này hay hỏi giá' }, { actor: asUser(o.lan), orgId: o.orgId });
      const erase = (who: string, actor: typeof asMfa | typeof asUser = asMfa) => rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: mine, confirm: true }, { actor: actor(who), orgId: o.orgId, idempotencyKey: randomUUID() });
      // A member or viewer may not; an admin without a fresh second factor is asked for one first.
      await expect(erase(o.lan)).rejects.toMatchObject({ status: 403 });
      await expect(erase(o.viewer)).rejects.toMatchObject({ status: 403 });
      await expect(erase(o.admin, asUser)).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
      expect(await threads(o)).toEqual(['e-1', 'e-2', 'e-3']);
      expect(await erase(o.admin)).toEqual({ threads: 2, messages: 2 });
      expect(await threads(o)).toEqual(['e-3']);
      expect(await count('conversation_note', o)).toBe(0);
      // The erased customer's identity stays as a tombstone with no name; the other customer's is untouched.
      const people = await rows<{ external_user_id: string; display_name: string | null; erased: boolean }>('SELECT external_user_id, display_name, erased_at IS NOT NULL AS erased FROM ludy_kernel.conversation_identity WHERE org_id = $1 ORDER BY external_user_id', [o.orgId]);
      // The tombstone keeps no platform id, only a keyed hash of it: the id is nowhere in the identity row.
      expect(people).toEqual([
        { external_user_id: expect.stringMatching(/^erased:k1:[0-9a-f]{64}$/), display_name: null, erased: true },
        { external_user_id: 'u-other', display_name: 'Khách u-other', erased: false },
      ]);
      // A signed body replayed after the erasure (the same message, dated before it) brings nothing back.
      const replay: ConversationEvent = { kind: 'comment_thread', threadId: 'e-1', postId: 'post-1', messageId: 'm-replay', direction: 'in', contact: { id: 'u-erase', name: 'Khách u-erase' }, text: 'Số điện thoại của tôi là 0912345678', at: new Date(Date.now() - 60_000).toISOString() };
      await park(sandboxNoticeBody({ accountId: o.accountId, events: [replay] }));
      await intake();
      expect(await threads(o)).toEqual(['e-3']);
      // The audit row has counts and the kind, nothing of the customer.
      const [audit] = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.erase_contact' AND outcome = 'ok'", [o.orgId]);
      const text = JSON.stringify(audit?.detail);
      for (const word of ['0912345678', 'u-erase', 'Khách u-erase', 'hay hỏi giá']) expect(text).not.toContain(word);
      // Erased means erased: the thread is gone for a second try, and one org's owner cannot reach another org's thread.
      await expect(erase(o.admin)).rejects.toMatchObject({ status: 404 });
      const stranger = await org();
      await expect(rt.execute('kernel.conversation.erase_contact', { conversationId: mine, confirm: true }, { actor: asMfa(stranger.owner), orgId: stranger.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 404 });
      // If the customer writes again, a new thread opens: erasing is not blocking.
      await thread(o, 'e-4', 'Tôi quay lại', 'u-erase');
      expect(await threads(o)).toEqual(['e-3', 'e-4']);
      // A tombstone older than 30 days is dropped by the retention job, and its identity goes when no thread names it.
      await rows("UPDATE ludy_kernel.conversation_identity SET erased_at = now() - interval '31 days' WHERE org_id = $1 AND external_user_id = 'u-other'", [o.orgId]);
      await rows("DELETE FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 'e-3'", [o.orgId]);
      await purgeExpiredConversations({ runtime: worker, workerDb });
      const left = (await rows<{ external_user_id: string }>('SELECT external_user_id FROM ludy_kernel.conversation_identity WHERE org_id = $1 ORDER BY 1', [o.orgId])).map((r) => r.external_user_id);
      expect(left).toContain('u-erase');
      expect(left).not.toContain('u-other');
    });
  });

  describe('erasing a customer who replied in other people’s threads', () => {
    it('removes their replies wherever they are and keeps the thread of the customer who opened it', async () => {
      const o = await org();
      const opened = await thread(o, 'y-thread', 'Y mở bình luận', 'u-y');
      await thread(o, 'y-thread', 'X trả lời trong bình luận của Y', 'u-x');
      await thread(o, 'y-thread', 'Y trả lời tiếp', 'u-y');
      const own = await thread(o, 'x-own', 'X mở bình luận riêng', 'u-x');
      const bodies = async () => (await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 ORDER BY seq', [o.orgId, opened])).map((r) => r.body);
      expect(await bodies()).toHaveLength(3);
      const res = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: own, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      // X's own thread (one message) and X's reply in Y's thread.
      expect(res).toEqual({ threads: 1, messages: 2 });
      expect(await bodies()).toEqual(['Y mở bình luận', 'Y trả lời tiếp']);
      expect(await threads(o)).toEqual(['y-thread']);
      // Y's identity is untouched, and X's replay in Y's thread (dated before the erasure) is refused.
      const x = await rows<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.conversation_message WHERE org_id = $1 AND author_identity_id IS NOT NULL", [o.orgId]);
      expect(x[0]?.n).toBe('2');
      const replay: ConversationEvent = { kind: 'comment_thread', threadId: 'y-thread', postId: 'post-1', messageId: 'replay-x', direction: 'in', contact: { id: 'u-x', name: 'Khách u-x' }, text: 'X trả lời trong bình luận của Y', at: new Date(Date.now() - 60_000).toISOString() };
      await park(sandboxNoticeBody({ accountId: o.accountId, events: [replay] }));
      await intake();
      expect(await bodies()).toEqual(['Y mở bình luận', 'Y trả lời tiếp']);
    });
  });

  describe('erasing by one of a customer’s messages, twice, and what stays', () => {
    it('erases a customer who only replied, from their message, keeps their identity while others name it, and survives a second erasure', async () => {
      const o = await org();
      const opened = await thread(o, 'only-1', 'Y mở bình luận', 'u-y2');
      await thread(o, 'only-1', 'Z chỉ trả lời', 'u-z');
      const [reply] = await rows<{ id: string }>("SELECT m.id FROM ludy_kernel.conversation_message m WHERE m.org_id = $1 AND m.conversation_id = $2 AND m.body = 'Z chỉ trả lời'", [o.orgId, opened]);
      // Z has no thread of their own, but is named by what they wrote: the identity is not an orphan.
      await rt.execute('kernel.conversation.retention_set', { retentionMonths: 6 }, { actor: asUser(o.owner), orgId: o.orgId });
      await purgeExpiredConversations({ runtime: worker, workerDb });
      expect((await rows('SELECT 1 FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND external_user_id = $2', [o.orgId, 'u-z']))).toHaveLength(1);
      // A message that is not a customer's, or not in the thread, names nobody.
      await expect(rt.execute('kernel.conversation.erase_contact', { conversationId: opened, messageId: randomUUID(), confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ status: 404 });
      const res = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: opened, messageId: reply?.id, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      expect(res).toEqual({ threads: 0, messages: 1 });
      expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [o.orgId, opened])).map((m) => m.body)).toEqual(['Y mở bình luận']);
      // The second erasure of a customer who came back within the tombstone's 30 days replaces the tombstone and goes through.
      const back = await thread(o, 'back-1', 'Z quay lại', 'u-z');
      const again = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: back, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      expect(again).toEqual({ threads: 1, messages: 1 });
      expect(await rows("SELECT 1 FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND external_user_id LIKE 'erased:%' AND erased_at IS NOT NULL", [o.orgId])).toHaveLength(1);
    });

    it('counts the messages a thread holds when it is deleted, not its highest number', async () => {
      const o = await org();
      const opened = await thread(o, 'cnt-1', 'Y mở', 'u-y3');
      await thread(o, 'cnt-1', 'X trả lời', 'u-x3');
      const own = await thread(o, 'cnt-x', 'X mở', 'u-x3');
      await rt.execute('kernel.conversation.erase_contact', { conversationId: own, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      // The thread now holds one message though its last_seq is 2: erasing Y counts one.
      const res = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: opened, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      expect(res).toEqual({ threads: 1, messages: 1 });
    });
  });

  describe('who wrote a message', () => {
    it('names each reply’s own author, not the thread’s contact, and erases that author from their reply', async () => {
      const o = await org();
      const opened = await thread(o, 'who-1', 'Y mở bình luận', 'u-y9');
      await thread(o, 'who-1', 'X trả lời', 'u-x9');
      const read = async () => (await rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: opened }, { actor: asUser(o.owner), orgId: o.orgId })).messages;
      const before = await read();
      expect(before.map((m) => [m.body, m.authorTail])).toEqual([['Y mở bình luận', 'u-y9'], ['X trả lời', 'u-x9']]);
      // Erasure from X's reply, whatever its state (a removed reply keeps its author too, so the screen offers it).
      const [reply] = await rows<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND body = 'X trả lời'", [o.orgId, opened]);
      expect(reply?.id).toBeDefined();
      const res = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: opened, messageId: reply?.id, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
      expect(res.messages).toBe(1);
      expect((await read()).map((m) => m.body)).toEqual(['Y mở bình luận']);
    });
  });

  describe('the status page words', () => {
    it('says what each side did by its own count, and does not claim a side that matched nothing', () => {
      const at = new Date();
      const page = (accounts: number | null, connections: number | null) => renderMetaDeletionStatus({ requestedAt: at, completedAt: at, accounts, connections });
      expect(page(2, 0)).toContain('Số liệu quảng cáo');
      expect(page(2, 0)).not.toContain('tin nhắn và bình luận');
      expect(page(0, 3)).toContain('Tin nhắn và bình luận của khách');
      expect(page(0, 3)).not.toContain('quảng cáo');
      expect(page(2, 3)).toContain('số liệu quảng cáo và tài khoản quảng cáo, tin nhắn và bình luận');
      expect(page(0, 0)).toContain('không tìm thấy');
    });

    it('does not link a code to a request that is closed, and says so', async () => {
      const code = randomBytes(16).toString('hex');
      const done = randomBytes(16).toString('hex');
      await pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', [code, 'a'.repeat(64)]);
      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 0)', [code]);
      expect((await pool.query('SELECT ludy_kernel.conversation_deletion_link($1, $2) AS linked', [code, done])).rows[0].linked).toBe(false);
    });
  });

  describe('Meta’s one data deletion callback', () => {
    const signed = (userId: string, secret = SECRET, issuedAt = Math.floor(Date.now() / 1000)) => {
      const encoded = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', issued_at: issuedAt, user_id: userId })).toString('base64url');
      return `${createHmac('sha256', secret).update(encoded).digest('base64url')}.${encoded}`;
    };
    const form = (signedRequest: string) => new URLSearchParams({ signed_request: signedRequest }).toString();
    const requests = async () => Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.conversation_deletion_request'))[0]?.n);

    it('erases the conversations of the connections that person granted, in every org, and leaves the rest', async () => {
      const a = await org();
      const b = await org();
      const hash = platformUserHash(SECRET, '7001');
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = ANY ($2) AND id = ANY ($3)', [hash, [a.orgId, b.orgId], [a.connectionId, b.connectionId]]);
      await thread(a, 'cb-a1', 'Bình luận ở org a', 'u-cb1');
      await thread(b, 'cb-b1', 'Bình luận ở org b', 'u-cb2');
      // Another org's connection granted by someone else is not touched.
      const c = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(SECRET, '7002'), c.orgId]);
      await thread(c, 'cb-c1', 'Bình luận của người khác cấp quyền', 'u-cb3');

      const api = rt;
      const before = await requests();
      // Forged, the wrong secret, stale, malformed or no signed request: refused, and stored nowhere.
      expect(await acceptMetaDeletion(api, { conversations: SECRET }, form(signed('7001', 'another-secret')))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
      expect(await acceptMetaDeletion(api, { conversations: SECRET }, form(signed('7001', SECRET, Math.floor(Date.now() / 1000) - 3 * 86_400)))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
      expect(await acceptMetaDeletion(api, { conversations: SECRET }, 'nothing=1')).toEqual({ status: 400, code: 'DELETION_MALFORMED' });
      expect(await acceptMetaDeletion(api, {}, form(signed('7001')))).toEqual({ status: 401, code: 'DELETION_SIGNATURE' });
      expect(await requests()).toBe(before);

      const accepted = await acceptMetaDeletion(api, { conversations: SECRET }, form(signed('7001')));
      expect(accepted.status).toBe(200);
      const code = (accepted as { code: string }).code;
      expect(code).toMatch(/^[0-9a-f]{32}$/);
      // Only the keyed hash is stored; the Meta user id is not anywhere.
      const [stored] = await rows<{ user_hash: string }>('SELECT user_hash FROM ludy_kernel.conversation_deletion_request WHERE code = $1', [code]);
      expect(stored?.user_hash).toBe(hash);
      // A replay while the request is open gets the same code and no second row.
      expect(await acceptMetaDeletion(api, { conversations: SECRET }, form(signed('7001')))).toEqual({ status: 200, code });
      expect(await requests()).toBe(before + 1);
      // The status page says it is being handled until the worker has run.
      expect(await metaDeletionStatus(api, code)).toMatchObject({ completedAt: null });
      expect(renderMetaDeletionStatus(await metaDeletionStatus(api, code))).toContain('đang được xử lý');

      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(1);
      expect(await threads(a)).toEqual([]);
      expect(await threads(b)).toEqual([]);
      expect(await count('conversation_identity', a)).toBe(0);
      expect(await threads(c)).toEqual(['cb-c1']);
      // The connection no longer holds a credential, and its row stays for the books.
      const [conn] = await rows<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [a.orgId, a.connectionId]);
      expect(conn?.status).not.toBe('active');
      expect(await metaDeletionStatus(api, code)).toMatchObject({ connections: 2 });
      expect(renderMetaDeletionStatus(await metaDeletionStatus(api, code))).toContain('đã được xóa');
      // The audit row names the connection and counts, not the comment.
      const audit = JSON.stringify((await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.conversation.erase_connection'", [a.orgId]))[0]?.detail);
      expect(audit).not.toContain('Bình luận ở org a');
      // Run again, nothing changes (idempotent), and an unknown code has no page.
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await metaDeletionStatus(api, '0'.repeat(32))).toBeNull();
      expect(renderMetaDeletionStatus(null)).toContain('Không tìm thấy');
    });

    it('lets the owner keep a connection by taking it over: a reconnect forgets who granted it before', async () => {
      const o = await org();
      const hash = platformUserHash(SECRET, '7501');
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2 AND id = $3', [hash, o.orgId, o.connectionId]);
      await thread(o, 'keep-1', 'Giữ lại', 'u-keep');
      const sealed = vault.seal(JSON.stringify({ accessToken: `sbx_${randomBytes(24).toString('base64url')}` }), { orgId: o.orgId, provider: 'sandbox', externalAccountId: o.accountId });
      const again = await rt.execute<{ connectionId: string; reconnected: boolean }>(
        'kernel.channel.connect',
        { provider: 'sandbox', externalAccountId: o.accountId, displayName: 'Kênh thử', scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
        { actor: asUser(o.owner), orgId: o.orgId },
      );
      expect(again).toMatchObject({ connectionId: o.connectionId, reconnected: true });
      expect((await rows<{ granted_by_hash: string | null }>('SELECT granted_by_hash FROM ludy_kernel.channel_connection WHERE id = $1', [o.connectionId]))[0]?.granted_by_hash).toBeNull();
      const accepted = await acceptMetaDeletion(rt, { conversations: SECRET }, form(signed('7501')));
      expect(accepted.status).toBe(200);
      await runConversationDeletions({ runtime: worker, workerDb });
      expect(await threads(o)).toEqual(['keep-1']);
    });

    it('answers a person who granted nothing, with a completed request of none', async () => {
      const code = ((await acceptMetaDeletion(rt, { conversations: SECRET }, form(signed('7999')))) as { code: string }).code;
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(1);
      expect(await metaDeletionStatus(rt, code)).toMatchObject({ connections: 0 });
      expect(renderMetaDeletionStatus(await metaDeletionStatus(rt, code))).toContain('không tìm thấy trang nào');
    });

    it('fans a request out to the Ads side and the conversation side under one code when one app serves both', async () => {
      const o = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(SECRET, '8001'), o.orgId]);
      await thread(o, 'fan-1', 'Bình luận', 'u-fan');
      const accepted = await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, form(signed('8001')));
      expect(accepted.status).toBe(200);
      const code = (accepted as { code: string }).code;
      expect(await rows('SELECT 1 FROM ludy_ads.deletion_request WHERE code = $1', [code])).toHaveLength(1);
      expect(await rows('SELECT 1 FROM ludy_kernel.conversation_deletion_request WHERE code = $1', [code])).toHaveLength(1);
      // Complete only when both sides are: the conversation side finishes first, the page still says it is being handled.
      await runConversationDeletions({ runtime: worker, workerDb });
      expect(await metaDeletionStatus(rt, code)).toMatchObject({ completedAt: null });
      await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [code]);
      expect(await metaDeletionStatus(rt, code)).toMatchObject({ connections: 1, accounts: 0 });
      expect((await metaDeletionStatus(rt, code))?.completedAt).not.toBeNull();
      expect(renderMetaDeletionStatus(await metaDeletionStatus(rt, code))).toContain('đã được xóa');
      // A different app on each side: a request signed by one secret reaches only that side.
      const second = await acceptMetaDeletion(rt, { ads: 'the-ads-app-secret', conversations: SECRET }, form(signed('8002')));
      const code2 = (second as { code: string }).code;
      expect(await rows('SELECT 1 FROM ludy_ads.deletion_request WHERE code = $1', [code2])).toHaveLength(0);
      expect(await rows('SELECT 1 FROM ludy_kernel.conversation_deletion_request WHERE code = $1', [code2])).toHaveLength(1);
    });

    it('links the two sides under one answer when the person’s earlier request is still open on one of them, so the page waits for both', async () => {
      const o = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(SECRET, '8101'), o.orgId]);
      await thread(o, 'link-1', 'Bình luận', 'u-link');
      // The Ads side already holds an open request of this person, under its own code.
      const adsCode = randomBytes(16).toString('hex');
      await pool.query('SELECT ludy_ads.deletion_request_enqueue($1, $2)', [adsCode, platformUserHash(SECRET, '8101')]);
      const accepted = await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, form(signed('8101')));
      expect(accepted).toEqual({ status: 200, code: adsCode });
      const [conv] = await rows<{ code: string }>('SELECT code FROM ludy_kernel.conversation_deletion_request WHERE $1 = ANY (sibling_codes)', [adsCode]);
      expect(conv?.code).not.toBe(adsCode);
      // The conversation side finishes first: either code still says it is being handled, until the Ads side is done too.
      await runConversationDeletions({ runtime: worker, workerDb });
      expect(await metaDeletionStatus(rt, adsCode)).toMatchObject({ completedAt: null });
      expect(await metaDeletionStatus(rt, conv?.code as string)).toMatchObject({ completedAt: null });
      await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [adsCode]);
      expect((await metaDeletionStatus(rt, adsCode))?.completedAt).not.toBeNull();
      expect((await metaDeletionStatus(rt, conv?.code as string))?.completedAt).not.toBeNull();
    });

    it('refuses replays on both Ads and conversations sides for a shared Meta app, including joined and linked requests (#5508)', async () => {
      const o = await org();
      // A long numeric id (as Meta's are), so a hex hash cannot contain it by chance (#7204).
      const person = '820100000000000001';
      const userHash = platformUserHash(SECRET, person);
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [userHash, o.orgId]);
      await thread(o, 'replay-1', 'Bình luận ban đầu', 'u-replay-1');
      const nowSec = Math.floor(Date.now() / 1000);
      const req1 = form(signed(person, SECRET, nowSec - 120));
      const req2 = form(signed(person, SECRET, nowSec - 60));
      const accepted1 = await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, req1);
      expect(accepted1.status).toBe(200);
      const code = (accepted1 as { code: string }).code;
      // Second distinct signed request joins the open request on both sides.
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, req2)).toEqual({ status: 200, code });
      const storedHashes = await rows<{ request_hash: string }>('SELECT request_hash FROM ludy_kernel.conversation_deletion_request_hash WHERE code = $1', [code]);
      expect(storedHashes.map((r) => r.request_hash).sort()).toEqual(
        [
          conversationSignedRequestHash(new URLSearchParams(req1).get('signed_request') as string, SECRET),
          conversationSignedRequestHash(new URLSearchParams(req2).get('signed_request') as string, SECRET),
        ].sort(),
      );
      expect(JSON.stringify(storedHashes)).not.toContain(person);

      // Complete both sides.
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(1);
      await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [code]);
      expect(await threads(o)).toEqual([]);

      // Person re-links a page grant and receives a new conversation thread.
      const relinked = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [userHash, relinked.orgId]);
      await thread(relinked, 'replay-keep', 'Bình luận sau khi nối lại', 'u-replay-2');

      // Replaying either the first request or the joined request is refused on BOTH sides and erases nothing.
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, req1)).toEqual({ status: 200, code });
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, req2)).toEqual({ status: 200, code });
      expect(await rows(`SELECT count(*)::text AS n FROM ludy_ads.deletion_request WHERE user_hash = $1`, [userHash])).toEqual([{ n: '1' }]);
      expect(await rows(`SELECT count(*)::text AS n FROM ludy_kernel.conversation_deletion_request WHERE user_hash = $1`, [userHash])).toEqual([{ n: '1' }]);
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await threads(relinked)).toEqual(['replay-keep']);

      // A fresh signed request (new issued_at) is not a replay and erases the re-linked thread.
      const req3 = form(signed(person, SECRET, nowSec - 30));
      const fresh = await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, req3);
      expect(fresh.status).toBe(200);
      expect((fresh as { code: string }).code).not.toBe(code);
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(1);
      expect(await threads(relinked)).toEqual([]);
      await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [(fresh as { code: string }).code]);

      // Linked sibling_codes across sides: a replay after both sides complete returns the linked Ads code and queues nothing.
      const linkedOrg = await org();
      const linkedHash = platformUserHash(SECRET, '8202');
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [linkedHash, linkedOrg.orgId]);
      await thread(linkedOrg, 'linked-1', 'Bình luận liên kết', 'u-linked-1');
      const adsCode = randomBytes(16).toString('hex');
      await pool.query('SELECT ludy_ads.deletion_request_enqueue($1, $2)', [adsCode, linkedHash]);
      const linkedReq = form(signed('8202', SECRET, nowSec - 90));
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, linkedReq)).toEqual({ status: 200, code: adsCode });
      await runConversationDeletions({ runtime: worker, workerDb });
      await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [adsCode]);
      const relinked2 = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [linkedHash, relinked2.orgId]);
      await thread(relinked2, 'linked-keep', 'Giữ lại sau phát lại', 'u-linked-2');
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, linkedReq)).toEqual({ status: 200, code: adsCode });
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await threads(relinked2)).toEqual(['linked-keep']);

      // Failed link rolls back both replay-hash writes atomically so Meta retries are not trapped in a 503 loop.
      const fullHash = platformUserHash(SECRET, '8203');
      const fullConvCode = randomBytes(16).toString('hex');
      const siblings = Array.from({ length: 20 }, () => randomBytes(16).toString('hex'));
      await pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', [fullConvCode, fullHash]);
      await rows('UPDATE ludy_kernel.conversation_deletion_request SET sibling_codes = $2 WHERE code = $1', [fullConvCode, siblings]);
      const blockedReq = form(signed('8203', SECRET, nowSec - 45));
      expect(await acceptMetaDeletion(rt, { ads: SECRET, conversations: SECRET }, blockedReq)).toEqual({ status: 503, code: 'DELETION_BACKLOG' });
      expect(await rows('SELECT 1 FROM ludy_ads.deletion_request WHERE user_hash = $1', [fullHash])).toEqual([]);
      expect(await rows('SELECT 1 FROM ludy_ads.deletion_request_hash WHERE user_hash = $1', [fullHash])).toEqual([]);
      expect(await rows('SELECT 1 FROM ludy_kernel.conversation_deletion_request_hash WHERE user_hash = $1', [fullHash])).toEqual([]);
      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 0)', [fullConvCode]);

      // Grants and table isolation for the 3-arg and 4-arg conversations enqueue definers and hash table.
      const can = async (role: string, signature: string) =>
        (await rows<{ ok: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, signature]))[0]?.ok;
      for (const convEnqueue of [
        'ludy_kernel.conversation_deletion_enqueue(text, text, text)',
        'ludy_kernel.conversation_deletion_enqueue(text, text, text, text)',
      ]) {
        expect([await can('ludy_app', convEnqueue), await can('ludy_worker', convEnqueue), await can('ludy_tenant', convEnqueue), await can('public', convEnqueue)]).toEqual([true, false, false, false]);
      }
      await expect(pool.query('SELECT * FROM ludy_kernel.conversation_deletion_request_hash')).rejects.toMatchObject({ code: '42501' });
      await expect(workerPool.query('SELECT * FROM ludy_kernel.conversation_deletion_request_hash')).rejects.toMatchObject({ code: '42501' });
    });

    it('is reached through the one URL, signed with the Pages app’s secret, rate limited and answered with the status page', async () => {
      const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_ISSUER: 'https://issuer.test', AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
      const app = createHttpApp({
        config,
        runtime: rt,
        store: new MemoryStore(),
        authenticate: createAuthenticator(config, db),
        pool,
        aiEnabled: false,
        conversationsDeletion: { appSecret: SECRET },
      });
      const post = (body: string) => app.request('/api/ads/meta/data-deletion', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
      expect((await post(form(signed('9001', 'wrong-secret')))).status).toBe(401);
      const ok = await post(form(signed('9001')));
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { url: string; confirmation_code: string };
      expect(body.url).toBe(`${config.PUBLIC_URL}/api/ads/meta/data-deletion?code=${body.confirmation_code}`);
      const page = await app.request(`/api/ads/meta/data-deletion?code=${body.confirmation_code}`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('đang được xử lý');
      expect((await app.request(`/api/ads/meta/data-deletion?code=${'0'.repeat(32)}`)).status).toBe(404);
    });

    it('mounts the callback for a Threads-only deployment and verifies the Threads app’s secret (#3138)', async () => {
      const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: 'x'.repeat(40), AUTH_ISSUER: 'https://issuer.test', AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
      const THREADS_SECRET = 'threads-app-secret-0123456789abcdef';
      const app = createHttpApp({
        config,
        runtime: rt,
        store: new MemoryStore(),
        authenticate: createAuthenticator(config, db),
        pool,
        aiEnabled: false,
        conversationsDeletion: { threadsAppSecret: THREADS_SECRET },
      });
      const post = (body: string) => app.request('/api/ads/meta/data-deletion', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
      // The Pages app's secret does not sign for a deployment that holds only the Threads app's.
      expect((await post(form(signed('9002', SECRET)))).status).toBe(401);
      const ok = await post(form(signed('9002', THREADS_SECRET)));
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { confirmation_code: string };
      // The request is queued under the hash a Threads connection carries: keyed with the Threads app's secret.
      expect(await rows('SELECT 1 FROM ludy_kernel.conversation_deletion_request WHERE code = $1 AND user_hash = $2', [body.confirmation_code, platformUserHash(THREADS_SECRET, '9002')])).toHaveLength(1);
    });

    it('erases pre-rotation and post-rotation connections via *_PREVIOUS, aggregates status, and refuses replays across secrets (#2776)', async () => {
      const OLD_SECRET = 'meta-pages-secret-before-rotation';
      const NEW_SECRET = 'meta-pages-secret-after-rotation1';
      const preOrg = await org();
      const postOrg = await org();
      const otherOrg = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '7601'), preOrg.orgId]);
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(NEW_SECRET, '7601'), postOrg.orgId]);
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '7602'), otherOrg.orgId]);
      await thread(preOrg, 'rot-pre-1', 'Pre-rotation thread', 'u-rot-1');
      await thread(postOrg, 'rot-post-1', 'Post-rotation thread', 'u-rot-2');
      await thread(otherOrg, 'rot-other-1', 'Other user thread', 'u-rot-3');

      const nowSec = Math.floor(Date.now() / 1000);
      const apps = { conversations: NEW_SECRET, conversationsPrevious: OLD_SECRET };
      const req1 = form(signed('7601', NEW_SECRET, nowSec - 90));
      const accepted = await acceptMetaDeletion(rt, apps, req1);
      expect(accepted.status).toBe(200);
      const code = (accepted as { code: string }).code;

      const newReq = await rows<{ code: string }>('SELECT code FROM ludy_kernel.conversation_deletion_request WHERE user_hash = $1 AND completed_at IS NULL', [
        platformUserHash(NEW_SECRET, '7601'),
      ]);
      const oldReq = await rows<{ code: string }>('SELECT code FROM ludy_kernel.conversation_deletion_request WHERE user_hash = $1 AND completed_at IS NULL', [
        platformUserHash(OLD_SECRET, '7601'),
      ]);
      expect(newReq).toHaveLength(1);
      expect(oldReq).toHaveLength(1);
      expect(newReq[0]?.code).toBe(code);
      expect(oldReq[0]?.code).not.toBe(code);

      // Completing only the primary request leaves status pending while the previous-secret sibling is still open.
      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 1)', [code]);
      expect(await metaDeletionStatus(rt, code)).toMatchObject({ completedAt: null });

      // Completing the previous-secret request finishes the family and aggregates connections across both.
      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 1)', [oldReq[0]?.code]);
      expect(await metaDeletionStatus(rt, code)).toMatchObject({ connections: 2 });
      expect((await metaDeletionStatus(rt, code))?.completedAt).not.toBeNull();
      expect(renderMetaDeletionStatus(await metaDeletionStatus(rt, code))).toContain('đã được xóa');

      // Now verify full worker erasure on a fresh rotation pair signed with NEW_SECRET (and in-flight OLD_SECRET).
      const preOrg2 = await org();
      const postOrg2 = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '7603'), preOrg2.orgId]);
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(NEW_SECRET, '7603'), postOrg2.orgId]);
      await thread(preOrg2, 'rot-pre-2', 'Pre-rotation thread 2', 'u-rot-4');
      await thread(postOrg2, 'rot-post-2', 'Post-rotation thread 2', 'u-rot-5');

      const req2 = form(signed('7603', NEW_SECRET, nowSec - 60));
      const accepted2 = await acceptMetaDeletion(rt, apps, req2);
      expect(accepted2.status).toBe(200);
      const code2 = (accepted2 as { code: string }).code;
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(2);
      expect(await threads(preOrg2)).toEqual([]);
      expect(await threads(postOrg2)).toEqual([]);
      expect(await threads(otherOrg)).toEqual(['rot-other-1']);
      expect(await metaDeletionStatus(rt, code2)).toMatchObject({ connections: 2 });

      // Re-link under both old and new secret hashes, then replay req2: refused on BOTH secrets (#5508).
      const relinkedOld = await org();
      const relinkedNew = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '7603'), relinkedOld.orgId]);
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(NEW_SECRET, '7603'), relinkedNew.orgId]);
      await thread(relinkedOld, 'rot-keep-old', 'Keep old after replay', 'u-rot-6');
      await thread(relinkedNew, 'rot-keep-new', 'Keep new after replay', 'u-rot-7');
      expect(await acceptMetaDeletion(rt, apps, req2)).toEqual({ status: 200, code: code2 });
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await threads(relinkedOld)).toEqual(['rot-keep-old']);
      expect(await threads(relinkedNew)).toEqual(['rot-keep-new']);

      // In-flight request signed with OLD_SECRET (new issued_at) erases both re-linked connections.
      const req3 = form(signed('7603', OLD_SECRET, nowSec - 30));
      const accepted3 = await acceptMetaDeletion(rt, apps, req3);
      expect(accepted3.status).toBe(200);
      expect((accepted3 as { code: string }).code).not.toBe(code2);
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(2);
      expect(await threads(relinkedOld)).toEqual([]);
      expect(await threads(relinkedNew)).toEqual([]);

      // Shared Meta app (Ads + conversations) rotated together: both sides queue primary + previous and link into one status family.
      const sharedApps = { ads: NEW_SECRET, adsPrevious: OLD_SECRET, conversations: NEW_SECRET, conversationsPrevious: OLD_SECRET };
      const sharedOrg = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '8301'), sharedOrg.orgId]);
      await thread(sharedOrg, 'rot-shared-1', 'Shared pre-rotation thread', 'u-rot-8');
      const sharedReq = form(signed('8301', NEW_SECRET, nowSec - 45));
      const sharedAccepted = await acceptMetaDeletion(rt, sharedApps, sharedReq);
      expect(sharedAccepted.status).toBe(200);
      const sharedCode = (sharedAccepted as { code: string }).code;
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(2);
      expect(await threads(sharedOrg)).toEqual([]);
      // Ads primary and Ads previous are still open, so status stays pending until both complete.
      expect(await metaDeletionStatus(rt, sharedCode)).toMatchObject({ completedAt: null });
      const adsOpenRows = await rows<{ code: string }>(
        'SELECT code FROM ludy_ads.deletion_request WHERE user_hash = ANY ($1) AND completed_at IS NULL',
        [[platformUserHash(NEW_SECRET, '8301'), platformUserHash(OLD_SECRET, '8301')]],
      );
      expect(adsOpenRows).toHaveLength(2);
      for (const r of adsOpenRows) await workerPool.query('SELECT ludy_ads.deletion_request_complete($1, 0)', [r.code]);
      expect(await metaDeletionStatus(rt, sharedCode)).toMatchObject({ connections: 1, accounts: 0 });
      expect((await metaDeletionStatus(rt, sharedCode))?.completedAt).not.toBeNull();
      // Replay of the shared-app request is refused on both sides and erases nothing.
      const relinkedShared = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '8301'), relinkedShared.orgId]);
      await thread(relinkedShared, 'rot-shared-keep', 'Shared keep after replay', 'u-rot-9');
      expect(await acceptMetaDeletion(rt, sharedApps, sharedReq)).toEqual({ status: 200, code: sharedCode });
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await threads(relinkedShared)).toEqual(['rot-shared-keep']);

      // Cross-rotation replay refusal (sec-5849): SR_pre accepted and completed before rotation under { conversations: OLD_SECRET }
      // must still be refused after rotating to { conversations: NEW_SECRET, conversationsPrevious: OLD_SECRET }, opening 0 requests on NEW_SECRET.
      const crossPreOrg = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(OLD_SECRET, '8401'), crossPreOrg.orgId]);
      await thread(crossPreOrg, 'cross-pre-1', 'Pre-rotation thread for SR_pre', 'u-cross-1');
      const srPre = form(signed('8401', OLD_SECRET, nowSec - 120));
      const preAccepted = await acceptMetaDeletion(rt, { conversations: OLD_SECRET }, srPre);
      expect(preAccepted.status).toBe(200);
      const cPre = (preAccepted as { code: string }).code;
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBeGreaterThanOrEqual(1);
      expect(await threads(crossPreOrg)).toEqual([]);
      // Rotate secrets, reconnect under NEW_SECRET, and replay SR_pre within its 24h window.
      const crossPostOrg = await org();
      await rows('UPDATE ludy_kernel.channel_connection SET granted_by_hash = $1 WHERE org_id = $2', [platformUserHash(NEW_SECRET, '8401'), crossPostOrg.orgId]);
      await thread(crossPostOrg, 'cross-post-keep', 'Post-rotation reconnected thread', 'u-cross-2');
      expect(await acceptMetaDeletion(rt, apps, srPre)).toEqual({ status: 200, code: cPre });
      expect(await rows('SELECT 1 FROM ludy_kernel.conversation_deletion_request WHERE user_hash = $1', [platformUserHash(NEW_SECRET, '8401')])).toEqual([]);
      expect(await runConversationDeletions({ runtime: worker, workerDb })).toBe(0);
      expect(await threads(crossPostOrg)).toEqual(['cross-post-keep']);

      // Permissions on new kernel lock, replay, linking, and family lookup functions (#2776).
      const can = async (role: string, signature: string) =>
        (await rows<{ ok: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, signature]))[0]?.ok;
      for (const fn of [
        'ludy_kernel.conversation_deletion_link_if_open(text, text)',
        'ludy_kernel.conversation_deletion_link_pair(text, text)',
        'ludy_kernel.conversation_deletion_family(text)',
        'ludy_kernel.conversation_deletion_lock(text)',
        'ludy_kernel.conversation_deletion_replay(text, text)',
      ]) {
        expect([await can('ludy_app', fn), await can('ludy_worker', fn), await can('ludy_tenant', fn), await can('public', fn)]).toEqual([true, false, false, false]);
      }
    });

    it('indexes conversation_deletion_request.sibling_codes with a valid partial GIN index and resolves multi-hop families (#5905)', async () => {
      const idx = await rows<{ indisvalid: boolean; indexdef: string }>(
        `SELECT i.indisvalid, pg_catalog.pg_get_indexdef(i.indexrelid) AS indexdef
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'ludy_kernel' AND c.relname = 'conversation_deletion_sibling_codes_gin_idx'`,
      );
      expect(idx).toHaveLength(1);
      expect(idx[0]?.indisvalid).toBe(true);
      expect(idx[0]?.indexdef).toContain('USING gin (sibling_codes)');
      expect(idx[0]?.indexdef).toContain('cardinality(sibling_codes) > 0');
      const pgIdx = await rows<{ indexname: string }>(
        `SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'ludy_kernel' AND tablename = 'conversation_deletion_request' AND indexname = 'conversation_deletion_sibling_codes_gin_idx'`,
      );
      expect(pgIdx).toHaveLength(1);

      const convA = randomBytes(16).toString('hex');
      const convB = randomBytes(16).toString('hex');
      const convC = randomBytes(16).toString('hex');
      await pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', [convA, platformUserHash(SECRET, '59051')]);
      await pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', [convB, platformUserHash(SECRET, '59052')]);
      await pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', [convC, platformUserHash(SECRET, '59053')]);
      await pool.query('SELECT ludy_kernel.conversation_deletion_link_pair($1, $2)', [convA, convB]);
      await pool.query('SELECT ludy_kernel.conversation_deletion_link_pair($1, $2)', [convB, convC]);

      const familyB = await pool.query<{ code: string }>('SELECT code FROM ludy_kernel.conversation_deletion_family($1) ORDER BY code', [convB]);
      expect(familyB.rows.map((r) => r.code).sort()).toEqual([convA, convB].sort());
      const familyC = await pool.query<{ code: string }>('SELECT code FROM ludy_kernel.conversation_deletion_family($1) ORDER BY code', [convC]);
      expect(familyC.rows.map((r) => r.code).sort()).toEqual([convB, convC].sort());
      expect((await pool.query('SELECT code FROM ludy_kernel.conversation_deletion_family($1)', ['not-hex'])).rows).toEqual([]);
      expect((await pool.query('SELECT code FROM ludy_kernel.conversation_deletion_family($1)', [null])).rows).toEqual([]);

      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 1)', [convA]);
      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 2)', [convB]);
      expect(await metaDeletionStatus(rt, convC)).toMatchObject({ completedAt: null, connections: 3 });

      await workerPool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 4)', [convC]);
      const done = await metaDeletionStatus(rt, convC);
      expect(done).toMatchObject({ connections: 7 });
      expect(done?.completedAt).not.toBeNull();
    });

    it('keeps the deletion tables out of every tenant role’s reach, and the worker’s definers off the API login', async () => {
      await expect(pool.query('SELECT * FROM ludy_kernel.conversation_deletion_request')).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT * FROM ludy_kernel.conversation_deletion_claim(10)')).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT ludy_kernel.conversation_deletion_complete($1, 0)', ['0'.repeat(32)])).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT ludy_kernel.conversation_deletion_defer($1)', ['0'.repeat(32)])).rejects.toMatchObject({ code: '42501' });
      await expect(workerPool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', ['0'.repeat(32), '0'.repeat(64)])).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('SELECT ludy_kernel.conversation_deletion_enqueue($1, $2)', ['nope', '0'.repeat(64)])).rejects.toMatchObject({ code: '22P02' });
    });
  });

  it('is in the org’s export, with the customers’ messages and without the keyed hash of who granted a connection', async () => {
    expect(EXPORT_TABLE_NAMES).toEqual(expect.arrayContaining(['kernel.conversation', 'kernel.conversation_message', 'kernel.conversation_identity', 'kernel.conversation_note', 'kernel.conversation_setting', 'kernel.channel_access']));
  });

  it('handles k1 tombstones, legacy erased:-prefixed contacts, partial erased_at rows, and redelivery edits safely in ingest and erase_contact (#5571)', async () => {
    const o = await org();
    const convExisting = await thread(o, 'existing-partial', 'Tin ban đầu', 'u-part-existing');
    const partialIdentityId = (
      await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, convExisting])
    )[0]?.identity_id as string;
    const existingMsg = (
      await rows<{ external_message_id: string }>('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [
        o.orgId,
        convExisting,
      ])
    )[0]?.external_message_id as string;
    await rows("UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '1 minute' WHERE org_id = $1 AND id = $2", [o.orgId, partialIdentityId]);

    const batchPartialId = randomUUID();
    await rows(
      "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, account_scope, external_user_id, display_name, erased_at) VALUES ($1, $2, 'sandbox', $3, 'u-batch-partial', 'Chưa băm', now() - interval '1 hour')",
      [o.orgId, batchPartialId, o.accountId],
    );

    const k1Spoof = `erased:k1:${'a'.repeat(64)}`;
    const nowIso = new Date().toISOString();
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const res = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 't-k1', postId: 'p-1', messageId: 'm-k1', direction: 'in', contact: { id: k1Spoof, name: 'Spoof' }, text: 'x', at: nowIso },
          { kind: 'comment_thread', threadId: 'existing-partial', postId: 'post-1', messageId: existingMsg, direction: 'in', contact: { id: 'u-part-existing', name: 'Tên mới' }, text: 'Sửa trước mốc xóa', edited: true, at: pastIso },
          { kind: 'comment_thread', threadId: 't-leg', postId: 'p-1', messageId: 'm-leg', direction: 'in', contact: { id: 'erased:legacy-batch', name: 'Khách cũ' }, text: 'Chào cũ', at: nowIso },
          { kind: 'comment_thread', threadId: 't-part', postId: 'p-1', messageId: 'm-part', direction: 'in', contact: { id: 'u-batch-partial', name: 'Tên mới' }, text: 'Tin sau', at: nowIso },
          { kind: 'comment_thread', threadId: 't-ok', postId: 'p-1', messageId: 'm-ok', direction: 'in', contact: { id: 'u-batch-ok', name: 'Khách bình thường' }, text: 'Tin hợp lệ', at: nowIso },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(res).toEqual({ stored: 3, duplicates: 0, ignored: 2 });
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, existingMsg]))[0]?.body).toBe('Tin ban đầu');
    expect((await rows<{ display_name: string | null }>('SELECT display_name FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, batchPartialId]))[0]?.display_name).toBe('Chưa băm');

    // A pre-migration conversation whose identity already holds a k1 tombstone key with residual PII still scrubs and erases cleanly without failing the trigger.
    const legConvId = (await rows<{ id: string }>("SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = 't-leg'", [o.orgId]))[0]?.id as string;
    const legIdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, legConvId]))[0]?.identity_id as string;
    const legPartyId = randomUUID();
    await rows("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'person', 'Khách k1')", [o.orgId, legPartyId]);
    const legHash = `erased:k1:${'b'.repeat(64)}`;
    await rows('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, display_name = $2, party_id = $3, erased_at = NULL WHERE org_id = $4 AND id = $5', [
      legHash,
      'Tên còn sót',
      legPartyId,
      o.orgId,
      legIdentId,
    ]);
    const erased = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: legConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(erased).toEqual({ threads: 1, messages: 1 });
    const scrubbed = (await rows<{ external_user_id: string; display_name: string | null; party_id: string | null; erased_at: Date | null }>(
      'SELECT external_user_id, display_name, party_id, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [o.orgId, legIdentId],
    ))[0];
    expect(scrubbed).toMatchObject({ external_user_id: legHash, display_name: null, party_id: null });
    expect(scrubbed?.erased_at).toBeInstanceOf(Date);

    const orgHash = (provider: string, externalUserId: string) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify({ v: 1, org: o.orgId, actor: 'system', le_scope: ['*'], flags: [] })]);
          const res = await c.query<{ k: string }>("SELECT 'erased:' || ludy_kernel.conversation_identity_hash($1, $2) AS k", [provider, externalUserId]);
          await c.query('COMMIT');
          return res.rows[0]?.k as string;
        } catch (error) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw error;
        }
      });

    // A pre-migration conversation whose k1 identity already holds the real hash with NULL display_name, party_id, and erased_at still gets erased_at
    // recorded on erase_contact (blocking replayed old messages), and a platform removal notice for an already-stored message with a k1 contact id still
    // scrubs its body without creating a new thread/identity.
    const cleanK1ConvId = await thread(o, 'clean-k1-conv', 'Cần gỡ khi xóa', 'u-clean-k1');
    const cleanK1IdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, cleanK1ConvId]))[0]?.identity_id as string;
    const cleanK1MsgId = (
      await rows<{ external_message_id: string }>('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [o.orgId, cleanK1ConvId])
    )[0]?.external_message_id as string;
    const cleanK1Hash = await orgHash('sandbox', 'u-clean-k1');
    await rows('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, display_name = NULL, party_id = NULL, erased_at = NULL WHERE org_id = $2 AND id = $3', [
      cleanK1Hash,
      o.orgId,
      cleanK1IdentId,
    ]);
    const k1EditWhileNull = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'clean-k1-conv', postId: 'post-1', messageId: cleanK1MsgId, direction: 'in', contact: { id: 'u-clean-k1', name: 'Khách' }, text: 'Sửa trên k1 rỗng', edited: true, at: nowIso },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(k1EditWhileNull).toEqual({ stored: 0, duplicates: 0, ignored: 1 });
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, cleanK1MsgId]))[0]?.body).toBe('Cần gỡ khi xóa');
    const k1RemovedRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'clean-k1-conv', postId: 'post-1', messageId: cleanK1MsgId, direction: 'in', contact: { id: cleanK1Hash, name: 'Spoof' }, text: '', removed: true, at: nowIso },
          { kind: 'comment_thread', threadId: 't-k1-unseen-rem', postId: 'p-1', messageId: 'm-k1-unseen-rem', direction: 'in', contact: { id: cleanK1Hash, name: 'Spoof' }, text: '', removed: true, at: nowIso },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(k1RemovedRes).toEqual({ stored: 0, duplicates: 1, ignored: 1 });
    expect((await rows<{ body: string; platform_removed_at: Date | null }>('SELECT body, platform_removed_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, cleanK1MsgId]))[0]).toMatchObject({ body: '', platform_removed_at: expect.any(Date) });
    const cleanK1Erased = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: cleanK1ConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(cleanK1Erased).toEqual({ threads: 1, messages: 1 });
    const cleanK1After = (await rows<{ erased_at: Date | null }>('SELECT erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, cleanK1IdentId]))[0];
    expect(cleanK1After?.erased_at).toBeInstanceOf(Date);
    const cleanK1Replay = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [{ kind: 'comment_thread', threadId: 't-clean-replay', postId: 'p-1', messageId: 'm-clean-replay', direction: 'in', contact: { id: 'u-clean-k1', name: 'Cũ' }, text: 'Lặp lại', at: pastIso }],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(cleanK1Replay).toEqual({ stored: 0, duplicates: 0, ignored: 1 });

    // Re-erasing a pre-migration conversation whose k1 identity already carries an older erased_at advances the watermark so messages dated between the two erasures stay blocked.
    const staleK1ConvId = await thread(o, 'stale-k1-conv', 'Tin cũ trước xóa lại', 'u-stale-k1');
    const staleK1IdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, staleK1ConvId]))[0]?.identity_id as string;
    const staleK1Hash = await orgHash('sandbox', 'u-stale-k1');
    await rows("UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, display_name = NULL, party_id = NULL, erased_at = now() - interval '2 hours' WHERE org_id = $2 AND id = $3", [
      staleK1Hash,
      o.orgId,
      staleK1IdentId,
    ]);
    await rt.execute('kernel.conversation.erase_contact', { conversationId: staleK1ConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    const betweenIso = new Date(Date.now() - 30 * 60_000).toISOString();
    const staleK1Replay = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [{ kind: 'comment_thread', threadId: 't-stale-replay', postId: 'p-1', messageId: 'm-stale-replay', direction: 'in', contact: { id: 'u-stale-k1', name: 'Cũ' }, text: 'Lọt khe', at: betweenIso }],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(staleK1Replay).toEqual({ stored: 0, duplicates: 0, ignored: 1 });

    // Re-erasing a returned customer whose prior k1 tombstone carries a slightly-ahead erased_at consolidates the identities and preserves the watermark.
    const priorReeraseHash = await orgHash('sandbox', 'u-reerase-ref');
    const returnedConvId = await thread(o, 'returned-reerase-ref', 'Tin mới', 'u-reerase-ref');
    const returnedIdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, returnedConvId]))[0]?.identity_id as string;
    const priorReeraseIdentId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, erased_at) VALUES ($1, 'sandbox', $2, $3, now() + interval '2 minutes') RETURNING id",
        [o.orgId, o.accountId, priorReeraseHash],
      )
    )[0]?.id as string;
    const reEraseRes = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: returnedConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(reEraseRes).toEqual({ threads: 1, messages: 1 });
    expect((await rows('SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, returnedIdentId])).length).toBe(0);
    const finalReerase = (await rows<{ external_user_id: string; erased_at: Date }>('SELECT external_user_id, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, priorReeraseIdentId]))[0];
    expect(finalReerase?.external_user_id).toBe(priorReeraseHash);
    expect(finalReerase?.erased_at.getTime()).toBeGreaterThan(Date.now() + 60_000);

    // Re-erasing a returned customer whose plain-key identity carries a later erased_at than the prior k1 tombstone preserves the
    // higher watermark on the resulting tombstone and removes the superseded k1 tombstone.
    const bothHash = await orgHash('sandbox', 'u-both-erased');
    const newPlainConvId = await thread(o, 'new-plain-conv', 'Tin mới quay lại', 'u-both-erased');
    const newPlainIdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, newPlainConvId]))[0]?.identity_id as string;
    const oldK1IdentId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, erased_at) VALUES ($1, 'sandbox', $2, $3, now() + interval '1 minute') RETURNING id",
        [o.orgId, o.accountId, bothHash],
      )
    )[0]?.id as string;
    await rows("UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '2 minutes' WHERE org_id = $1 AND id = $2", [
      o.orgId,
      newPlainIdentId,
    ]);
    const fromPlainErased = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: newPlainConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(fromPlainErased).toEqual({ threads: 1, messages: 1 });
    expect((await rows('SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, oldK1IdentId])).length).toBe(0);
    const keptBoth = (await rows<{ external_user_id: string; erased_at: Date }>('SELECT external_user_id, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, newPlainIdentId]))[0];
    expect(keptBoth?.external_user_id).toBe(bothHash);
    expect(keptBoth?.erased_at.getTime()).toBeGreaterThan(Date.now() + 90_000);

    // Consolidating when a legacy k1 row still has a referencing conversation and the plain row carries a higher sub-millisecond
    // erased_at (even >5 minutes ahead of server clock) preserves the full microsecond watermark directly in PostgreSQL without failing.
    const refMicroHash = await orgHash('sandbox', 'u-ref-micro');
    const refK1ConvId = await thread(o, 'ref-k1-micro-conv', 'Tin k1 cũ giữ ref', 'u-ref-micro-placeholder');
    const refK1IdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, refK1ConvId]))[0]?.identity_id as string;
    const refPlainConvId = await thread(o, 'ref-plain-micro-conv', 'Tin mới micro', 'u-ref-micro');
    const refPlainIdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, refPlainConvId]))[0]?.identity_id as string;
    const microPrefix = new Date(Math.floor((Date.now() + 10 * 60_000) / 1000) * 1000).toISOString().slice(0, 19);
    await rows("UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, display_name = NULL, party_id = NULL, erased_at = now() + interval '1 minute' WHERE org_id = $2 AND id = $3", [
      refMicroHash,
      o.orgId,
      refK1IdentId,
    ]);
    await rows('UPDATE ludy_kernel.conversation_identity SET erased_at = $1::timestamptz WHERE org_id = $2 AND id = $3', [
      `${microPrefix}.987654Z`,
      o.orgId,
      refPlainIdentId,
    ]);
    const refMicroRes = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: refPlainConvId, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(refMicroRes).toEqual({ threads: 1, messages: 1 });
    expect((await rows('SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, refPlainIdentId])).length).toBe(0);
    const keptRefMicro = (
      await rows<{ erased_at_iso: string }>(
        "SELECT pg_catalog.to_char(erased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS erased_at_iso FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2",
        [o.orgId, refK1IdentId],
      )
    )[0];
    expect(keptRefMicro?.erased_at_iso).toBe(`${microPrefix}.987654Z`);

    // Boundary years outside 4 digits (9999-12-31T23:59:59-01:00 rolling into 10000 UTC and 0000-01-01T00:00:00Z BC) cast cleanly to PostgreSQL timestamptz.
    const boundaryRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 't-year10000', postId: 'p-1', messageId: 'm-year10000', direction: 'in', contact: { id: 'u-year10000', name: 'Năm 10000' }, text: 'Mốc 10000', at: '9999-12-31T23:59:59.654321-01:00' },
          { kind: 'comment_thread', threadId: 't-year0000', postId: 'p-1', messageId: 'm-year0000', direction: 'in', contact: { id: 'u-year0000', name: 'Năm 0000' }, text: 'Mốc 0000', at: '0000-01-01T00:00:00.123456Z' },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(boundaryRes).toEqual({ stored: 2, duplicates: 0, ignored: 0 });

    // Sub-millisecond precision + non-PostgreSQL timezone offsets (+16:00): normalizeIsoUtc preserves microsecond sent_at without throwing on offset casts.
    const subMsHash = await orgHash('sandbox', 'u-subms-check');
    const subMsBaseSec = Math.floor((Date.now() - 10_000) / 1000) * 1000;
    const subMsDate = new Date(subMsBaseSec);
    const subMsPrefix = subMsDate.toISOString().slice(0, 19);
    const plus16Prefix = new Date(subMsBaseSec + 16 * 3_600_000).toISOString().slice(0, 19);
    await rows("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, erased_at) VALUES ($1, 'sandbox', $2, $3, $4::timestamptz)", [
      o.orgId,
      o.accountId,
      subMsHash,
      `${subMsPrefix}.100100Z`,
    ]);
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 't-subms', postId: 'p-1', messageId: 'm-subms', direction: 'in', contact: { id: 'u-subms-check', name: 'Khách us' }, text: 'Sau xóa 400us', at: `${plus16Prefix}.100500+16:00` },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    const subMsEdit = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 't-subms', postId: 'p-1', messageId: 'm-subms', direction: 'in', contact: { id: 'u-subms-check', name: 'Khách us' }, text: 'Đã sửa microgiây', edited: true, at: `${plus16Prefix}.100900+16:00` },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(subMsEdit).toEqual({ stored: 0, duplicates: 1, ignored: 0 });
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-subms']))[0]?.body).toBe('Đã sửa microgiây');

    // A redelivery edit on an existing plain-key message whose author has erased_at = NULL (even when the redelivery carries a fallback
    // contact id such as commenter:<threadId> when from.id is missing) is blocked if a k1 tombstone for the stored author carries a later erased_at.
    const redelivConvId = await thread(o, 'redeliver-k1-conv', 'Nội dung gốc', 'u-redeliver-k1');
    const redelivMsgId = (
      await rows<{ external_message_id: string }>('SELECT external_message_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2', [o.orgId, redelivConvId])
    )[0]?.external_message_id as string;
    const redelivHash = await orgHash('sandbox', 'u-redeliver-k1');
    await rows("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, erased_at) VALUES ($1, 'sandbox', $2, $3, now() + interval '1 minute')", [
      o.orgId,
      o.accountId,
      redelivHash,
    ]);
    const redelivRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'redeliver-k1-conv', postId: 'post-1', messageId: redelivMsgId, direction: 'in', contact: { id: 'commenter:redeliver-k1-conv', name: 'Khách' }, text: 'Sửa lọt khe', edited: true, at: pastIso },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(redelivRes).toEqual({ stored: 0, duplicates: 0, ignored: 1 });
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, redelivMsgId]))[0]?.body).toBe('Nội dung gốc');

    // A late edit whose delivery timestamp (event.at) is after erased_at is still blocked when the stored message's sent_at preceded erased_at,
    // while a platform removal notice for that same message still scrubs its body.
    const lateEditAt = new Date(Date.now() + 120_000).toISOString();
    const lateEditRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'redeliver-k1-conv', postId: 'post-1', messageId: redelivMsgId, direction: 'in', contact: { id: 'commenter:redeliver-k1-conv', name: 'Khách' }, text: 'Sửa giao trễ', edited: true, at: lateEditAt },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(lateEditRes).toEqual({ stored: 0, duplicates: 0, ignored: 1 });
    expect((await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, redelivMsgId]))[0]?.body).toBe('Nội dung gốc');
    const lateRemRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'redeliver-k1-conv', postId: 'post-1', messageId: redelivMsgId, direction: 'in', contact: { id: 'commenter:redeliver-k1-conv', name: 'Khách' }, text: '', removed: true, at: lateEditAt },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(lateRemRes).toEqual({ stored: 0, duplicates: 1, ignored: 0 });
    expect((await rows<{ body: string; platform_removed_at: Date | null }>('SELECT body, platform_removed_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, redelivMsgId]))[0]).toMatchObject({ body: '', platform_removed_at: expect.any(Date) });

    // Completing a partial erased_at row whose erased_at is slightly ahead of now() preserves that later replay-block boundary.
    const futurePartialRes = await rt.execute<{ threads: number; messages: number }>('kernel.conversation.erase_contact', { conversationId: convExisting, confirm: true }, { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(futurePartialRes).toEqual({ threads: 1, messages: 1 });
    const completedPartial = (await rows<{ erased_at: Date }>('SELECT erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [o.orgId, partialIdentityId]))[0];
    expect(completedPartial?.erased_at.getTime()).toBeGreaterThan(Date.now() + 20_000);

    // personal_data_find counts match erase_contact when a returned customer commented on another thread, and legacy un-erased k1 rows
    // with party_id remain discoverable via linked_hits and erasable with matching counts.
    await thread(o, 'pd-host-conv', 'Bài viết chung', 'u-pd-host');
    await worker.execute(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          { kind: 'comment_thread', threadId: 'pd-host-conv', postId: 'post-1', messageId: 'm-pd-comment', direction: 'in', contact: { id: 'u-pd-commenter', name: 'Chị Linh' }, text: 'Bình luận quay lại', at: new Date().toISOString() },
        ],
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    const pdMsg = (
      await rows<{ id: string; conversation_id: string; author_identity_id: string }>(
        'SELECT id, conversation_id, author_identity_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2',
        [o.orgId, 'm-pd-comment'],
      )
    )[0];
    const pdPartyId = (
      await rows<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, kind, name, email) VALUES ($1, 'person', 'Chị Linh', 'linh-pd@test.invalid') RETURNING id", [
        o.orgId,
      ])
    )[0]?.id as string;
    await rows('UPDATE ludy_kernel.conversation_identity SET party_id = $1 WHERE org_id = $2 AND id = $3', [pdPartyId, o.orgId, pdMsg?.author_identity_id]);
    const pdK1Hash = await orgHash('sandbox', 'u-pd-commenter');
    await rows("INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, erased_at) VALUES ($1, 'sandbox', $2, $3, now() - interval '1 hour')", [
      o.orgId,
      o.accountId,
      pdK1Hash,
    ]);
    const pdFound = await rt.execute<{
      items: Array<{ identityId: string; threads: number; messages: number; eraseTarget: { conversationId: string; messageId?: string } }>;
      totalMessages: number;
    }>('kernel.conversation.personal_data_find', { value: 'linh-pd@test.invalid' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(pdFound.items).toHaveLength(1);
    expect(pdFound.items[0]).toMatchObject({
      identityId: pdMsg?.author_identity_id,
      threads: 0,
      messages: 1,
      eraseTarget: { conversationId: pdMsg?.conversation_id, messageId: pdMsg?.id },
    });
    expect(pdFound.totalMessages).toBe(1);
    const pdErased = await rt.execute<{ threads: number; messages: number }>(
      'kernel.conversation.erase_contact',
      { ...(pdFound.items[0]?.eraseTarget ?? { conversationId: '' }), confirm: true },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(pdErased).toEqual({ threads: 0, messages: 1 });
    expect((await rows('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-pd-comment'])).length).toBe(0);

    const pdLegacyK1ConvId = await thread(o, 'pd-k1-legacy', 'Luồng k1 chưa xóa', 'u-pd-k1-placeholder');
    const pdLegacyK1IdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, pdLegacyK1ConvId]))[0]?.identity_id as string;
    const pdLegacyPartyId = (
      await rows<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, kind, name, email) VALUES ($1, 'person', 'Chị Mai', 'mai-k1@test.invalid') RETURNING id", [
        o.orgId,
      ])
    )[0]?.id as string;
    const pdLegacyHash = await orgHash('sandbox', 'u-pd-legacy-k1-only');
    await rows('UPDATE ludy_kernel.conversation_identity SET external_user_id = $1, party_id = $2 WHERE org_id = $3 AND id = $4', [
      pdLegacyHash,
      pdLegacyPartyId,
      o.orgId,
      pdLegacyK1IdentId,
    ]);
    const pdLegacyFound = await rt.execute<{
      items: Array<{ identityId: string; threads: number; messages: number; eraseTarget: { conversationId: string; messageId?: string } }>;
      totalMessages: number;
    }>('kernel.conversation.personal_data_find', { value: 'mai-k1@test.invalid' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(pdLegacyFound.items).toHaveLength(1);
    expect(pdLegacyFound.items[0]).toMatchObject({
      identityId: pdLegacyK1IdentId,
      threads: 1,
      messages: 1,
      eraseTarget: { conversationId: pdLegacyK1ConvId },
    });
    const pdLegacyErased = await rt.execute<{ threads: number; messages: number }>(
      'kernel.conversation.erase_contact',
      { ...(pdLegacyFound.items[0]?.eraseTarget ?? { conversationId: '' }), confirm: true },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(pdLegacyErased).toEqual({ threads: 1, messages: 1 });
    expect((await rows('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, pdLegacyK1ConvId])).length).toBe(0);

    // A transient 409 RETRY from kernel.conversation.ingest must leave the inbound notice pending on its lease instead of dropping it.
    const retryEv: ConversationEvent = {
      kind: 'comment_thread',
      threadId: 't-retry-notice',
      postId: 'post-1',
      messageId: 'm-retry-notice',
      direction: 'in',
      contact: { id: 'u-retry-notice', name: 'Khách thử lại' },
      text: 'Tin retry',
      at: new Date().toISOString(),
    };
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [retryEv] }));
    const retryOnceRuntime = {
      execute: async () => {
        throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
      },
      query: worker.query.bind(worker),
    } as unknown as Runtime;
    const retryRes = await runConversationIntake({ workerDb, runtime: retryOnceRuntime, log: () => {} });
    expect(retryRes).toEqual({ stored: 0, dropped: 0 });
    expect(
      (await rows<{ attempts: number }>('SELECT attempts FROM ludy_kernel.conversation_inbound_pending WHERE provider = $1 AND attempts = 1', ['sandbox'])).length,
    ).toBeGreaterThanOrEqual(1);
    await rows("UPDATE ludy_kernel.conversation_inbound_pending SET claimed_until = now() - interval '1 second' WHERE provider = $1 AND attempts = 1", ['sandbox']);
    const afterRetryRes = await intake();
    expect(afterRetryRes.stored).toBeGreaterThanOrEqual(1);
    expect(
      (await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-retry-notice']))[0]?.body,
    ).toBe('Tin retry');

    // A hiddenOnly toggle followed by a restoring event with content in the same batch must not be skipped by batch pre-filtering,
    // and an unknown hiddenOnly event must remain ignored.
    const hideBase: ConversationEvent = {
      kind: 'comment_thread',
      threadId: 't-hide-seq',
      postId: 'post-1',
      messageId: 'm-hide-seq',
      direction: 'in',
      contact: { id: 'u-hide-seq', name: 'Khách hide' },
      text: 'Bình luận thử hide',
      hidden: false,
      at: new Date().toISOString(),
    };
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [hideBase] }));
    await intake();
    await park(
      sandboxNoticeBody({
        accountId: o.accountId,
        events: [
          { ...hideBase, contact: { id: `commenter:${hideBase.threadId}` }, text: '', hiddenOnly: true, hidden: true },
          { ...hideBase, hidden: false },
          { ...hideBase, messageId: 'm-hide-missing', contact: { id: `commenter:${hideBase.threadId}` }, text: '', hiddenOnly: true, hidden: true },
        ],
      }),
    );
    const hideSeqRes = await intake();
    expect(hideSeqRes).toEqual({ stored: 0, dropped: 0 });
    expect(
      (await rows<{ hidden_at: Date | null }>('SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-seq']))[0]
        ?.hidden_at,
    ).toBeNull();
    // Reverse toggle starting from hidden state: hiddenOnly unhide followed by content re-hide in one batch must end hidden.
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [{ ...hideBase, contact: { id: `commenter:${hideBase.threadId}` }, text: '', hiddenOnly: true, hidden: true }] }));
    await intake();
    expect(
      (await rows<{ hidden_at: Date | null }>('SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-seq']))[0]
        ?.hidden_at,
    ).not.toBeNull();
    await park(
      sandboxNoticeBody({
        accountId: o.accountId,
        events: [
          { ...hideBase, contact: { id: `commenter:${hideBase.threadId}` }, text: '', hiddenOnly: true, hidden: false },
          { ...hideBase, hidden: true },
        ],
      }),
    );
    await intake();
    expect(
      (await rows<{ hidden_at: Date | null }>('SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-seq']))[0]
        ?.hidden_at,
    ).not.toBeNull();
    expect(
      (await rows('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-missing'])).length,
    ).toBe(0);
    // Unchanged hiddenOnly redelivery succeeds cleanly without modifying hidden_at.
    const hiddenBefore = (
      await rows<{ hidden_at: Date | null }>('SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-seq'])
    )[0]?.hidden_at;
    expect(hiddenBefore).not.toBeNull();
    await park(sandboxNoticeBody({ accountId: o.accountId, events: [{ ...hideBase, contact: { id: `commenter:${hideBase.threadId}` }, text: '', hiddenOnly: true, hidden: true }] }));
    await intake();
    expect(
      (await rows<{ hidden_at: Date | null }>('SELECT hidden_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-hide-seq']))[0]
        ?.hidden_at?.getTime(),
    ).toBe(hiddenBefore?.getTime());

    // observedAt history sync on a partial erased identity must NOT enter preloadedHandledSet or mutate hide_observed_at.
    const obsConvId = await thread(o, 't-obs-erased', 'Tin đồng bộ đã xóa', 'u-obs-erased');
    const obsMsg = (
      await rows<{ external_message_id: string; sent_at: Date }>(
        'SELECT external_message_id, sent_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2',
        [o.orgId, obsConvId],
      )
    )[0]!;
    const obsIdentId = (await rows<{ identity_id: string }>('SELECT identity_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [o.orgId, obsConvId]))[0]!.identity_id;
    await rows("UPDATE ludy_kernel.conversation_identity SET erased_at = now() + interval '1 minute' WHERE org_id = $1 AND id = $2", [o.orgId, obsIdentId]);
    const obsIngestRes = await worker.execute<{ stored: number; duplicates: number; ignored: number }>(
      'kernel.conversation.ingest',
      {
        connectionId: o.connectionId,
        events: [
          {
            kind: 'comment_thread',
            threadId: 't-obs-erased',
            postId: 'post-1',
            messageId: obsMsg.external_message_id,
            direction: 'in',
            contact: { id: 'u-obs-erased', name: 'Khách đã xóa' },
            text: 'Tin đồng bộ đã xóa',
            hidden: false,
            at: obsMsg.sent_at.toISOString(),
          },
        ],
        observedAt: new Date(Date.now() + 120_000).toISOString(),
      },
      { actor: { type: 'system', component: 'conversations' }, orgId: o.orgId },
    );
    expect(obsIngestRes).toEqual({ stored: 0, duplicates: 0, ignored: 1 });
    expect(
      (
        await rows<{ hide_observed_at: Date | null }>(
          'SELECT hide_observed_at FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2',
          [o.orgId, obsMsg.external_message_id],
        )
      )[0]?.hide_observed_at,
    ).toBeNull();

    // runConversationSync retries transient 409 RETRY ingest errors without re-calling adapter.history.
    let historyCalls = 0;
    let ingestAttempts = 0;
    let recordedOk = false;
    const syncRetryRuntime = {
      query: worker.query.bind(worker),
      execute: async (command: string, input: unknown, opts: unknown) => {
        if (command === 'kernel.conversation.history_begin') {
          return { action: 'call', provider: 'sandbox', since: new Date(Date.now() - 60_000).toISOString(), observedAt: new Date().toISOString() };
        }
        if (command === 'kernel.conversation.ingest') {
          ingestAttempts++;
          if (ingestAttempts === 1) throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
          return worker.execute(command, input as never, opts as never);
        }
        if (command === 'kernel.conversation.history_record') {
          recordedOk = true;
          return { recorded: true };
        }
        return worker.execute(command, input as never, opts as never);
      },
    } as unknown as Runtime;
    const syncOutcome = await runConversationSync(
      {
        runtime: syncRetryRuntime,
        broker: vault,
        adapter: (provider) =>
          provider === 'sandbox'
            ? {
                provider: 'sandbox',
                reply: async () => ({ kind: 'rejected' as const, error: 'bad_request' as const, code: 'NOT_USED' }),
                history: async () => {
                  historyCalls++;
                  return {
                    kind: 'ok' as const,
                    complete: true,
                    oldest: null,
                    events: [
                      {
                        kind: 'comment_thread' as const,
                        threadId: 't-sync-retry',
                        postId: 'post-1',
                        messageId: 'm-sync-retry',
                        direction: 'in' as const,
                        contact: { id: 'u-sync-retry', name: 'Khách sync' },
                        text: 'Tin sync retry',
                        at: new Date().toISOString(),
                      },
                    ],
                  };
                },
              }
            : undefined,
      },
      { orgId: o.orgId, connectionId: o.connectionId, action: 'history' },
    );
    expect(syncOutcome).toBe('complete');
    expect(historyCalls).toBe(1);
    expect(ingestAttempts).toBe(2);
    expect(recordedOk).toBe(true);
    expect(
      (await rows<{ body: string }>('SELECT body FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [o.orgId, 'm-sync-retry']))[0]?.body,
    ).toBe('Tin sync retry');
  });
});
