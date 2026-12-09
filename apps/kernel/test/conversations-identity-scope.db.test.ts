// SPDX-License-Identifier: AGPL-3.0-only
// Account-scoped conversation identities (#2340) on PostgreSQL 17:
// - two accounts of the same provider in one org with the same external_user_id get distinct conversation_identity rows and never leak party_id;
// - disconnecting and reconnecting the same external account preserves account_scope, identity_id, and linked party_id;
// - CV6 erasure (erase_contact and erase_channel) stays scoped to the target account without affecting another account's identity;
// - legacy account_scope = '' rows remain compatible and erasable.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxNoticeBody } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationEvent } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { runConversationIntake } from '../src/conversations-worker.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('conversation identity account scoping on PostgreSQL (#2340)', () => {
  const dbName = `ludy_test_conv_identity_scope_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function connectSandbox(orgId: string, owner: string, externalAccountId: string, displayName: string): Promise<string> {
    const sealed = vault.seal(JSON.stringify({ accessToken: `sbx_${randomBytes(24).toString('base64url')}` }), { orgId, provider: 'sandbox', externalAccountId });
    const { connectionId } = await rt.execute<{ connectionId: string }>(
      'kernel.channel.connect',
      { provider: 'sandbox', externalAccountId, displayName, scopes: [], expiresAt: null, credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') } },
      { actor: asUser(owner), orgId },
    );
    return connectionId;
  }

  async function makeOrg(): Promise<{ orgId: string; owner: string }> {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@scope.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  async function ingestDirect(orgId: string, accountId: string, threadId: string, customerId: string, text: string, at = new Date().toISOString()): Promise<{ id: string; identity_id: string; party_id: string | null }> {
    const ev: ConversationEvent = {
      kind: 'direct',
      threadId,
      messageId: `m-${randomUUID().slice(0, 8)}`,
      direction: 'in',
      contact: { id: customerId, name: `Khách ${customerId}` },
      text,
      at,
    };
    await park(sandboxNoticeBody({ accountId, events: [ev] }));
    await intake();
    const [conv] = await rows<{ id: string; identity_id: string; party_id: string | null }>(
      'SELECT c.id, c.identity_id, c.party_id FROM ludy_kernel.conversation c JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id WHERE c.org_id = $1 AND cc.external_account_id = $2 AND c.external_thread_id = $3 ORDER BY c.created_at DESC LIMIT 1',
      [orgId, accountId, threadId],
    );
    return conv as { id: string; identity_id: string; party_id: string | null };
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
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('isolates identities and linked parties across two accounts of the same provider', async () => {
    const { orgId, owner } = await makeOrg();
    const acctA = `page-a-${randomUUID().slice(0, 6)}`;
    const acctB = `page-b-${randomUUID().slice(0, 6)}`;
    await connectSandbox(orgId, owner, acctA, 'Trang A');
    await connectSandbox(orgId, owner, acctB, 'Trang B');

    const convA1 = await ingestDirect(orgId, acctA, 'thread-a-1', 'shared-psid-1', 'Xin chào Trang A');
    const convB1 = await ingestDirect(orgId, acctB, 'thread-b-1', 'shared-psid-1', 'Xin chào Trang B');

    expect(convA1.identity_id).not.toBe(convB1.identity_id);

    const idents = await rows<{ id: string; account_scope: string; external_user_id: string }>(
      'SELECT id, account_scope, external_user_id FROM ludy_kernel.conversation_identity WHERE org_id = $1 ORDER BY account_scope',
      [orgId],
    );
    expect(idents).toHaveLength(2);
    expect(idents.map((r) => r.account_scope)).toEqual([acctA, acctB].sort());

    const { partyId: partyA } = await rt.execute<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Chị Lan Trang A' }, { actor: asUser(owner), orgId });
    await rt.execute('kernel.conversation.link_contact', { conversationId: convA1.id, partyId: partyA }, { actor: asUser(owner), orgId });

    // A new thread on Trang A inherits partyA, while Trang B's existing and new threads remain unlinked.
    const convA2 = await ingestDirect(orgId, acctA, 'thread-a-2', 'shared-psid-1', 'Hỏi thêm trên Trang A');
    const convB2 = await ingestDirect(orgId, acctB, 'thread-b-2', 'shared-psid-1', 'Hỏi thêm trên Trang B');

    expect(convA2.identity_id).toBe(convA1.identity_id);
    expect(convA2.party_id).toBe(partyA);
    expect(convB2.identity_id).toBe(convB1.identity_id);
    expect(convB2.party_id).toBeNull();

    const [b1Reload] = await rows<{ party_id: string | null }>('SELECT party_id FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [orgId, convB1.id]);
    expect(b1Reload?.party_id).toBeNull();
  });

  it('reuses the same identity and preserves linked party_id across disconnect and reconnect of the same external account', async () => {
    const { orgId, owner } = await makeOrg();
    const acct = `page-reconn-${randomUUID().slice(0, 6)}`;
    const conn1 = await connectSandbox(orgId, owner, acct, 'Trang kết nối lại');

    const conv1 = await ingestDirect(orgId, acct, 'thread-before', 'psid-reconn', 'Tin trước khi ngắt');
    const { partyId } = await rt.execute<{ partyId: string }>('kernel.party.create', { kind: 'person', name: 'Anh Minh' }, { actor: asUser(owner), orgId });
    await rt.execute('kernel.conversation.link_contact', { conversationId: conv1.id, partyId }, { actor: asUser(owner), orgId });

    await rt.execute('kernel.channel.disconnect', { connectionId: conn1 }, { actor: asUser(owner), orgId });
    const conn2 = await connectSandbox(orgId, owner, acct, 'Trang kết nối lại');
    expect(conn2).not.toBe(conn1);

    const conv2 = await ingestDirect(orgId, acct, 'thread-after', 'psid-reconn', 'Tin sau khi kết nối lại');
    expect(conv2.identity_id).toBe(conv1.identity_id);
    expect(conv2.party_id).toBe(partyId);
  });

  it('scopes CV6 erase_contact and erase_channel cleanly without affecting another account with the same external_user_id', async () => {
    const { orgId, owner } = await makeOrg();
    const acctA = `page-erase-a-${randomUUID().slice(0, 6)}`;
    const acctB = `page-erase-b-${randomUUID().slice(0, 6)}`;
    const connA = await connectSandbox(orgId, owner, acctA, 'Trang Xóa A');
    await connectSandbox(orgId, owner, acctB, 'Trang Giữ B');

    const now = new Date();
    const t0 = new Date(now.getTime() - 60_000).toISOString();
    const convA = await ingestDirect(orgId, acctA, 'erase-a-1', 'psid-same', 'Tin trên A', t0);
    const convB = await ingestDirect(orgId, acctB, 'erase-b-1', 'psid-same', 'Tin trên B', t0);

    // Erase the contact on Trang A: Trang A's identity becomes a tombstone, while Trang B's identity and threads stay intact.
    await rt.execute('kernel.conversation.erase_contact', { conversationId: convA.id, confirm: true }, { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() });

    const [identA] = await rows<{ external_user_id: string; erased_at: Date | null; account_scope: string }>(
      'SELECT external_user_id, erased_at, account_scope FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [orgId, convA.identity_id],
    );
    expect(identA?.account_scope).toBe(acctA);
    expect(identA?.erased_at).toBeInstanceOf(Date);
    expect(identA?.external_user_id).toMatch(/^erased:k1:[0-9a-f]{64}$/);

    const [identB] = await rows<{ external_user_id: string; erased_at: Date | null; account_scope: string }>(
      'SELECT external_user_id, erased_at, account_scope FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [orgId, convB.identity_id],
    );
    expect(identB?.account_scope).toBe(acctB);
    expect(identB?.erased_at).toBeNull();
    expect(identB?.external_user_id).toBe('psid-same');

    // A replayed message dated before erasure is blocked on Trang A, but a new message on Trang B succeeds.
    await park(
      sandboxNoticeBody({
        accountId: acctA,
        events: [{ kind: 'direct', threadId: 'erase-a-replay', messageId: `m-${randomUUID().slice(0, 8)}`, direction: 'in', contact: { id: 'psid-same', name: 'Khách A' }, text: 'Replay', at: t0 }],
      }),
    );
    await intake();
    const replayedA = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, 'erase-a-replay']);
    expect(replayedA).toHaveLength(0);

    const convB2 = await ingestDirect(orgId, acctB, 'erase-b-2', 'psid-same', 'Tin mới trên B', t0);
    expect(convB2.identity_id).toBe(convB.identity_id);

    // Erasing Trang A's channel leaves Trang B's threads and identity untouched.
    const convA2 = await ingestDirect(orgId, acctA, 'erase-a-new', 'psid-other', 'Khách khác trên A');
    expect(convA2.id).toBeTruthy();
    await rt.execute('kernel.conversation.erase_channel', { connectionId: connA, confirm: true }, { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() });

    const remainingB = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND identity_id = $2', [orgId, convB.identity_id]);
    expect(remainingB).toHaveLength(2);
    const remainingOtherA = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [orgId, convA2.identity_id]);
    expect(remainingOtherA).toHaveLength(0);
  });

  it('keeps legacy account_scope = "" rows compatible and erasable alongside scoped rows', async () => {
    const { orgId, owner } = await makeOrg();
    const acct = `page-legacy-${randomUUID().slice(0, 6)}`;
    const connId = await connectSandbox(orgId, owner, acct, 'Trang Legacy');

    const legacyIdentId = randomUUID();
    const legacyConvId = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'sandbox', 'psid-legacy', 'Khách cũ')",
        [orgId, legacyIdentId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, status) VALUES ($1, $2, $3, 'direct', 'legacy-thread', $4, 'new')",
        [orgId, legacyConvId, connId, legacyIdentId],
      );
    });

    // Scoped ingest for the same external_user_id coexists cleanly with the legacy '' row.
    const scopedConv = await ingestDirect(orgId, acct, 'scoped-thread', 'psid-legacy', 'Tin mới');
    expect(scopedConv.identity_id).not.toBe(legacyIdentId);

    // Erasing the legacy conversation tombstones only the legacy '' row.
    await rt.execute('kernel.conversation.erase_contact', { conversationId: legacyConvId, confirm: true }, { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() });

    const [legacyAfter] = await rows<{ account_scope: string; erased_at: Date | null }>(
      'SELECT account_scope, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [orgId, legacyIdentId],
    );
    expect(legacyAfter?.account_scope).toBe('');
    expect(legacyAfter?.erased_at).toBeInstanceOf(Date);

    const [scopedAfter] = await rows<{ account_scope: string; erased_at: Date | null }>(
      'SELECT account_scope, erased_at FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2',
      [orgId, scopedConv.identity_id],
    );
    expect(scopedAfter?.account_scope).toBe(acct);
    expect(scopedAfter?.erased_at).toBeNull();

    // A legacy unscoped ('') tombstone still blocks pre-erasure replays on a scoped connection within the 30-day window.
    const replayAt = new Date(Date.now() - 60_000).toISOString();
    await park(
      sandboxNoticeBody({
        accountId: acct,
        events: [{ kind: 'direct', threadId: 'legacy-replay-blocked', messageId: `m-${randomUUID().slice(0, 8)}`, direction: 'in', contact: { id: 'psid-legacy', name: 'Khách cũ' }, text: 'Replay', at: replayAt }],
      }),
    );
    await intake();
    const blockedReplay = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [orgId, 'legacy-replay-blocked']);
    expect(blockedReplay).toHaveLength(0);
  });
});
