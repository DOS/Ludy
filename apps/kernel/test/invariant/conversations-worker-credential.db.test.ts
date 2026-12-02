// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant for conversation worker credential binding (#2331 item 2):
// runConversationJob (reply and hide) must open the credential and expire the connection named by work.connectionId
// (the message's own channel_connection_id), never a mismatched connectionId in the job payload.
// Part of the invariant suite: imports only package/worker code under test and ./fixtures/.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SandboxPublisher, sandboxNoticeBody, type ConversationAdapter } from '@ludy/channel';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ConversationDetail, ConversationEvent } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { runConversationIntake, runConversationJob } from '../../src/conversations-worker.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));

describe.skipIf(!ADMIN)('conversation worker credential binding invariant (#2331 item 2)', () => {
  const dbName = `ludy_inv_conv_cred_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  let vault: CredentialVault;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> => {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return (await client.query<T>(text, params)).rows;
    } finally {
      await client.end();
    }
  };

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

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
    db = createDb(pool);

    const w = new URL(adminUrl);
    w.username = dbIds.roleName('ludy_worker');
    w.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: w.toString(), max: 2 }, dbIds);
    workerDb = createDb(workerPool);

    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registered);
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function seedOrgWithTwoSandboxConnections() {
    const owner = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@example.test`, name: null })) as string;
    const lan = (await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `lan-${randomUUID().slice(0, 8)}@example.test`, name: null })) as string;
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const adminClient = createDbClient({ connectionString: adminUrl }, dbIds);
    await adminClient.connect();
    try {
      await adminClient.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, lan]);
    } finally {
      await adminClient.end();
    }

    const connectSandbox = async (accountId: string) => {
      const sealed = vault.seal(JSON.stringify({ accessToken: `sbx_${randomBytes(24).toString('base64url')}` }), {
        orgId,
        provider: 'sandbox',
        externalAccountId: accountId,
      });
      const { connectionId } = await rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        {
          provider: 'sandbox',
          externalAccountId: accountId,
          displayName: `Channel ${accountId}`,
          scopes: [],
          expiresAt: null,
          credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        },
        { actor: asUser(owner), orgId },
      );
      return connectionId;
    };

    const primaryAccount = `sandbox-primary-${randomUUID().slice(0, 8)}`;
    const otherAccount = `sandbox-other-${randomUUID().slice(0, 8)}`;
    const primaryConnectionId = await connectSandbox(primaryAccount);
    const otherConnectionId = await connectSandbox(otherAccount);
    return { orgId, owner, lan, primaryAccount, primaryConnectionId, otherConnectionId };
  }

  const event = (threadId: string, text: string, messageId: string): ConversationEvent => ({
    kind: 'comment_thread',
    threadId,
    postId: 'post-1',
    messageId,
    direction: 'in',
    contact: { id: 'u-5', name: 'Guest' },
    text,
    at: new Date().toISOString(),
  });

  it('opens the credential and expires the connection from work.connectionId, ignoring a mismatched job.connectionId', async () => {
    const o = await seedOrgWithTwoSandboxConnections();
    await pool.query('SELECT ludy_kernel.conversation_inbound_enqueue($1, $2)', [
      'sandbox',
      sandboxNoticeBody({ accountId: o.primaryAccount, events: [event('c-cred-1', 'Question?', 'm-in-1')] }),
    ]);
    await runConversationIntake({ workerDb, runtime: worker, log: () => {} });
    const convRows = await rows<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [o.orgId, 'c-cred-1']);
    const convId = convRows[0]?.id;
    if (!convId) throw new Error('expected conversation row to be created');
    const detail = () => rt.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: asUser(o.owner), orgId: o.orgId });

    // Reply: job carries otherConnectionId, but message belongs to o.primaryConnectionId.
    const { messageId: replyMessageId } = await rt.execute<{ messageId: string }>(
      'kernel.conversation.reply',
      { conversationId: convId, body: 'Using message connection', lastSeenSeq: 1 },
      { actor: asUser(o.lan), orgId: o.orgId },
    );
    const platform = new SandboxPublisher().conversations;
    const deps = (adapter: ConversationAdapter) => ({ runtime: worker, broker: vault, adapter: (p: string) => (p === 'sandbox' ? adapter : undefined) });
    expect(await runConversationJob(deps(platform), { orgId: o.orgId, messageId: replyMessageId, connectionId: o.otherConnectionId, action: 'reply' })).toBe('accepted');
    expect(platform.replies).toHaveLength(1);
    expect(platform.replies[0]).toMatchObject({ externalAccountId: o.primaryAccount });

    // Hide: job carries otherConnectionId, but hide opens o.primaryConnectionId.
    const inboundId = (await detail()).messages[0]?.id as string;
    await rt.execute('kernel.conversation.hide', { messageId: inboundId, hidden: true }, { actor: asUser(o.lan), orgId: o.orgId });
    const seenAccounts: string[] = [];
    const hideAdapter: ConversationAdapter = {
      provider: 'sandbox',
      reply: platform.reply.bind(platform),
      hide: async (input) => {
        seenAccounts.push(input.externalAccountId);
        return { kind: 'done' };
      },
    };
    expect(await runConversationJob(deps(hideAdapter), { orgId: o.orgId, messageId: inboundId, connectionId: o.otherConnectionId, action: 'hide' })).toBe('done');
    expect(seenAccounts).toEqual([o.primaryAccount]);

    // Token expiry expires work.connectionId (o.primaryConnectionId), leaving o.otherConnectionId active.
    await rt.execute('kernel.conversation.hide', { messageId: inboundId, hidden: false }, { actor: asUser(o.lan), orgId: o.orgId });
    const expiringAdapter: ConversationAdapter = {
      provider: 'sandbox',
      reply: platform.reply.bind(platform),
      hide: async () => ({ kind: 'rejected', error: 'token_expired', code: 'SANDBOX_EXPIRED' }),
    };
    expect(await runConversationJob(deps(expiringAdapter), { orgId: o.orgId, messageId: inboundId, connectionId: o.otherConnectionId, action: 'hide' })).toBe('rejected');
    expect(await rows('SELECT id, status FROM ludy_kernel.channel_connection WHERE id = ANY($1::uuid[]) ORDER BY id', [[o.primaryConnectionId, o.otherConnectionId].sort()])).toEqual(
      [
        { id: o.primaryConnectionId, status: 'expired' },
        { id: o.otherConnectionId, status: 'active' },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });
});
