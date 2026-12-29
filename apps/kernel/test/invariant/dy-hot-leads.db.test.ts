// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for the hot buying leads read of the Inbox list (`crm.dy_cskh.hot_leads_source`, `listHotLeadsForInbox`, #13721):
// - a viewer or plain member without direct-thread permission never gets a direct thread's lead mark (no error revealing it exists);
// - another org gets nothing for foreign conversation IDs;
// - an MCP company grant is refused with HTTP 403 on both `listHotLeadsForInbox` and `crm.dy_cskh.hot_leads_source`;
// - customer message bodies are never returned (only `{ conversationId, intent, score }`).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zDyHotLeadsResult } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { listHotLeadsForInbox } from '../../src/dy-cskh-ai.ts';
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

suite('hot leads of the Inbox list: tenancy, access and MCP refusal (#13721)', () => {
  const dbName = `ludy_test_hot_leads_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const person = (role: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: randomUUID(),
        email: `${label}-${role}-${randomUUID().slice(0, 8)}@hot-inv.test`,
        name: null,
      });
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );

    const grantId = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const ownerMcp: UserActor = {
      ...asUser(owner),
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' },
    };

    const channel = randomUUID();
    const identity = randomUUID();
    await queryAdmin(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
       VALUES ($1, $2, 'zalo_oa', $3, $4, 'active', $5)`,
      [orgId, channel, `zalo-${label}-${randomUUID().slice(0, 6)}`, `Shop ${label}`, owner],
    );
    await queryAdmin(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'zalo', $3, $4)`,
      [orgId, identity, `ext-${label}-${randomUUID().slice(0, 6)}`, `Customer ${label}`],
    );

    const thread = async (body: string, kind: 'direct' | 'comment_thread') => {
      const id = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.conversation (org_id, id, kind, channel_connection_id, external_thread_id, identity_id, status, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'new', 1, now(), now())`,
        [orgId, id, kind, channel, `thread-${id}`, identity],
      );
      await queryAdmin(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, author_user_id, author_identity_id, body, sender_verified, tainted, send_state, hidden_at)
         VALUES ($1, $2, $3, $4, $5, 1, 'in', now(), now(), 'contact', NULL, $6, $7, true, true, NULL, NULL)`,
        [orgId, randomUUID(), id, channel, kind, identity, body],
      );
      return id;
    };

    const hot = async (actor: UserActor, ids: string[]) => {
      const result = await listHotLeadsForInbox(rt, orgId, actor, { conversationIds: ids });
      return zDyHotLeadsResult.parse(result).leads;
    };

    return { orgId, owner, member, viewer, ownerMcp, thread, hot };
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
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('denies direct threads to viewers and members without direct.read, isolates orgs, refuses MCP grants with 403, and omits message text', async () => {
    const a = await setupOrg('alpha');
    const b = await setupOrg('beta');
    const secretDirectBody = 'Shop báo giá giúp mình SecretDirect999';
    const secretCommentBody = 'Shop báo giá giúp mình SecretComment888';
    const direct = await a.thread(secretDirectBody, 'direct');
    const comment = await a.thread(secretCommentBody, 'comment_thread');

    const ownerLeads = await a.hot(asUser(a.owner), [direct, comment]);
    expect(ownerLeads.map((l) => l.conversationId).sort()).toEqual([direct, comment].sort());
    const serialized = JSON.stringify(ownerLeads);
    expect(serialized).not.toContain('SecretDirect999');
    expect(serialized).not.toContain('SecretComment888');
    for (const lead of ownerLeads) {
      expect(Object.keys(lead).sort()).toEqual(['conversationId', 'intent', 'score']);
    }

    // Viewers and plain members may read comments but not direct messages: the direct thread is omitted with no existence error.
    expect((await a.hot(asUser(a.viewer), [direct, comment])).map((l) => l.conversationId)).toEqual([comment]);
    expect((await a.hot(asUser(a.member), [direct, comment])).map((l) => l.conversationId)).toEqual([comment]);

    // Cross-org isolation: Org B gets nothing for Org A's conversation IDs.
    expect(await b.hot(asUser(b.owner), [direct, comment])).toEqual([]);

    // MCP company grants are refused with HTTP 403 on both the service helper and underlying query.
    expect((await refusal(listHotLeadsForInbox(rt, a.orgId, a.ownerMcp, { conversationIds: [comment] }))).status).toBe(403);
    expect(
      (await refusal(rt.query('crm.dy_cskh.hot_leads_source', { conversationIds: [comment] }, { actor: a.ownerMcp, orgId: a.orgId }))).status,
    ).toBe(403);
  }, 60_000);
});
