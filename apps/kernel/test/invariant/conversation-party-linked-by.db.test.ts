// SPDX-License-Identifier: AGPL-3.0-only
// Who linked a thread to its customer (#8188): `ludy_kernel.conversation.party_linked_by` ('person' or 'grant', null exactly when party_id is null) is stamped by the database, never by a caller.
// - in the sealed engage write context of a company MCP grant, every link it makes or changes is 'grant', including a person's link moved to another customer, and a statement that changes the mark is
//   refused (AGENT_FORBIDDEN) whatever value it names;
// - outside that context a command names the mark: a person's link names 'person'; a link set with no mark fails closed as 'grant' (a new thread, or a thread that had no customer); no customer clears the mark;
//   a change of customer that names no mark on a thread that already has one keeps that mark (every command that does this names the mark, so this is pinned, not relied on);
// - the quote-acceptance citation (crm.quote.accept_approved) accepts only a link a person made, in the handler and in the card's verdict (source pin; the behaviour is in engage-proposals-quote-accept.db.test.ts);
// - merging conversations (kernel.conversation.merge, #8309) inherits source's customer link or promotes a matching grant link to 'person' only when both threads share the same non-null verified identity;
//   cross-identity, null-identity and unverified merges never inherit a link or escalate to 'person', and conversation_party_linked_by_tie_ck enforces null-together pairing in SQL.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/. Set LUDY_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';

suite('who linked a thread to its customer (#8188)', () => {
  const dbName = `ludy_test_party_linked_by_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let orgId = '';
  let owner = '';
  let partyA = '';
  let partyB = '';
  let connectionId = '';
  let identityId = '';
  let otherIdentityId = '';
  let workerRuntime: Runtime;
  const pools: pg.Pool[] = [];

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const markOf = async (id: string) => (await q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0];
  // A thread written by the superuser (no sealed context), with the customer and the mark the test names.
  async function thread(partyId: string | null, mark: string | null): Promise<string> {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'comment_thread', $4, $5, $6, $7, 1, now(), now())`,
      [orgId, id, connectionId, `t-${id}`, identityId, partyId, mark],
    );
    return id;
  }

  // One transaction of the API login in the sealed engage write context of a company grant; each statement is tried in a savepoint, and `attempt` answers null when it succeeded, else the error message.
  async function inEngageWrite<T>(fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>): Promise<T> {
    const grantId = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgId, grantId, owner, `client-${grantId}`, ['ludy.read', ENGAGE], `oauth-${grantId}`],
    );
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)', [orgId, grantId, ENGAGE]);
      let n = 0;
      const attempt = async (sql: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sql, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sql) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  const inCtx = async (c: pg.Client, id: string) => (await c.query<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0];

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
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    pools.push(workerPool);
    const db = createDb(pool);
    const registered = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: 'in.test' })] };
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registered);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registered);
    owner = await upsertIdentity(db, { issuer: 'party-linked-by', subject: 'owner', email: 'owner@party-linked-by.test', name: null });
    orgId = (await createOrg(runtime, { type: 'user', userId: owner, aal: 'aal1' }, 'Org A')).orgId;
    connectionId = randomUUID();
    identityId = randomUUID();
    otherIdentityId = randomUUID();
    partyA = randomUUID();
    partyB = randomUUID();
    await q(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'facebook_page', 'ext-1', 'Trang', $3)`, [orgId, connectionId, owner]);
    await q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'u-1-12345678', 'Người lạ'), ($1, $3, 'facebook', 'u-2-87654321', 'Khách thật')`,
      [orgId, identityId, otherIdentityId],
    );
    await q(`INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust) VALUES ($1, $2, 'person', 'Khách A', 'user'), ($1, $3, 'person', 'Khách B', 'user')`, [orgId, partyA, partyB]);
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stamps every link the sealed engage context makes as the app\'s, a person\'s link moved to another customer included, and refuses a statement that names the mark', async () => {
    const fresh = await thread(null, null);
    const personal = await thread(partyA, 'person');
    await inEngageWrite(async (attempt, c) => {
      expect(await attempt('UPDATE ludy_kernel.conversation SET party_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1', [fresh, partyA, orgId])).toBeNull();
      expect(await inCtx(c, fresh)).toEqual({ party_id: partyA, party_linked_by: 'grant' });
      expect(await attempt('UPDATE ludy_kernel.conversation SET party_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1', [personal, partyB, orgId])).toBeNull();
      expect(await inCtx(c, personal)).toEqual({ party_id: partyB, party_linked_by: 'grant' });
    });
    // Changing the mark, to either value or to none, with or without a change of customer, is refused and changes nothing.
    const keptPerson = await thread(partyA, 'person');
    const keptApp = await thread(partyA, 'grant');
    await inEngageWrite(async (attempt, c) => {
      const cases: Array<[string, string, unknown[]]> = [
        [keptPerson, "UPDATE ludy_kernel.conversation SET party_linked_by = 'grant' WHERE org_id = $2 AND id = $1", []],
        [keptPerson, 'UPDATE ludy_kernel.conversation SET party_linked_by = NULL WHERE org_id = $2 AND id = $1', []],
        [keptPerson, "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'grant' WHERE org_id = $2 AND id = $1", [partyB]],
        [keptApp, "UPDATE ludy_kernel.conversation SET party_linked_by = 'person' WHERE org_id = $2 AND id = $1", []],
        [keptApp, "UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $2 AND id = $1", [partyB]],
      ];
      for (const [id, sql, extra] of cases) {
        const message = await attempt(sql, [id, orgId, ...extra]);
        expect(message, sql).not.toBeNull();
        expect(message as string, sql).toMatch(/AGENT_FORBIDDEN/);
      }
      expect(await inCtx(c, keptPerson)).toEqual({ party_id: partyA, party_linked_by: 'person' });
      expect(await inCtx(c, keptApp)).toEqual({ party_id: partyA, party_linked_by: 'grant' });
    });
    // The app that links the customer a person already linked changes nothing: it is the same customer, so the person's link stands.
    await inEngageWrite(async (attempt, c) => {
      expect(await attempt('UPDATE ludy_kernel.conversation SET party_id = $2, updated_at = now() WHERE org_id = $3 AND id = $1', [keptPerson, partyA, orgId])).toBeNull();
      expect(await inCtx(c, keptPerson)).toEqual({ party_id: partyA, party_linked_by: 'person' });
    });
    // A new thread made in the sealed context is refused by the guard (a thread is made by the intake, never by a connected app), so no link can arrive stamped otherwise.
    await inEngageWrite(async (attempt) => {
      const message = await attempt(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, party_id, party_linked_by, last_seq) VALUES ($1, $2, $3, 'comment_thread', $4, $5, 'person', 0)`,
        [orgId, randomUUID(), connectionId, `t-${randomUUID()}`, partyA],
      );
      expect(message).not.toBeNull();
    });
  });

  it('outside the sealed context a command names the mark; a link set with no mark fails closed as the app\'s, no customer clears the mark, and a change of customer that names none keeps the old mark', async () => {
    // A new thread with a customer and no mark, and a thread that had no customer given one with no mark: not a person's.
    const unnamedNew = await thread(partyA, null);
    expect(await markOf(unnamedNew)).toEqual({ party_id: partyA, party_linked_by: 'grant' });
    const bare = await thread(null, null);
    await q('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [orgId, bare, partyA]);
    expect(await markOf(bare)).toEqual({ party_id: partyA, party_linked_by: 'grant' });
    // A person's link names the mark and keeps it.
    await q("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [orgId, bare, partyA]);
    expect(await markOf(bare)).toEqual({ party_id: partyA, party_linked_by: 'person' });
    // Pinned: a change of customer that names no mark on a thread that already has one keeps that mark (the commands that change a customer all name it).
    await q('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [orgId, bare, partyB]);
    expect(await markOf(bare)).toEqual({ party_id: partyB, party_linked_by: 'person' });
    // No customer: no mark, whatever the statement names.
    await q("UPDATE ludy_kernel.conversation SET party_id = NULL, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [orgId, bare]);
    expect(await markOf(bare)).toEqual({ party_id: null, party_linked_by: null });
    // A mark that is neither word is refused by the table.
    await expect(q("UPDATE ludy_kernel.conversation SET party_linked_by = 'robot' WHERE org_id = $1 AND id = $2", [orgId, unnamedNew])).rejects.toThrow(/conversation_party_linked_by_ck|violates check/);
  });

  it('the citation of a customer\'s message accepts only a link a person made, in the handler and in the card\'s verdict', () => {
    const handler = readFileSync(`${ROOT}modules/crm/src/engage-proposals.ts`, 'utf8');
    const card = readFileSync(`${ROOT}packages/kernel/src/engage-view.ts`, 'utf8');
    // The handler reads the mark of the cited message's thread and refuses anything but a person's link with the not-the-customer code.
    expect(handler).toMatch(/c\.party_linked_by AS msg_linked_by/);
    expect(handler).toMatch(/if \(row\.msg_linked_by !== 'person'\) throw new DomainError\('ACCEPT_MESSAGE_NOT_CUSTOMER'/);
    // The card says so before it says the citation is fine.
    expect(card).toMatch(/c\.party_linked_by AS linked_by/);
    expect(card).toMatch(/row\.linked_by !== 'person' \? 'linked_by_app' : !row\.after_send/);
  });

  it('merging conversations never inherits a customer link or escalates party_linked_by to person across identities or unverified senders (#8309)', async () => {
    const mergeThread = async (opts: {
      identityId: string | null;
      partyId: string | null;
      mark: 'person' | 'grant' | null;
      senderUnverified?: boolean;
    }): Promise<string> => {
      const id = randomUUID();
      await q(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, external_post_id, identity_id, party_id, party_linked_by, sender_unverified, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'comment_thread', $4, 'post-merge-8309', $5, $6, $7, $8, 1, now(), now())`,
        [orgId, id, connectionId, `m-${id}`, opts.identityId, opts.partyId, opts.mark, opts.senderUnverified ?? false],
      );
      return id;
    };
    const mergeInto = (sourceConversationId: string, targetConversationId: string) =>
      workerRuntime.execute<{ merged: boolean }>('kernel.conversation.merge', { sourceConversationId, targetConversationId }, { actor: { type: 'system', component: 'conversations' }, orgId });

    // Cross-identity: unlinked stranger target + person-linked customer source must stay unlinked.
    const crossTarget = await mergeThread({ identityId, partyId: null, mark: null });
    const crossSource = await mergeThread({ identityId: otherIdentityId, partyId: partyA, mark: 'person' });
    expect((await mergeInto(crossSource, crossTarget)).merged).toBe(true);
    expect(await markOf(crossTarget)).toEqual({ party_id: null, party_linked_by: null });

    // Cross-identity: grant-linked target + person-linked source of the same party must NOT escalate to 'person'.
    const crossGrantTarget = await mergeThread({ identityId, partyId: partyA, mark: 'grant' });
    const crossPersonSource = await mergeThread({ identityId: otherIdentityId, partyId: partyA, mark: 'person' });
    expect((await mergeInto(crossPersonSource, crossGrantTarget)).merged).toBe(true);
    expect(await markOf(crossGrantTarget)).toEqual({ party_id: partyA, party_linked_by: 'grant' });

    // Null identity_id (on target, or on both) must never inherit a customer link.
    const nullTarget = await mergeThread({ identityId: null, partyId: null, mark: null });
    const verifiedSource = await mergeThread({ identityId: otherIdentityId, partyId: partyA, mark: 'person' });
    expect((await mergeInto(verifiedSource, nullTarget)).merged).toBe(true);
    expect(await markOf(nullTarget)).toEqual({ party_id: null, party_linked_by: null });

    const bothNullTarget = await mergeThread({ identityId: null, partyId: null, mark: null });
    const bothNullSource = await mergeThread({ identityId: null, partyId: partyA, mark: 'person' });
    expect((await mergeInto(bothNullSource, bothNullTarget)).merged).toBe(true);
    expect(await markOf(bothNullTarget)).toEqual({ party_id: null, party_linked_by: null });

    // Unverified sender on source or target, even with the same identity_id, must never inherit or escalate.
    const unverifiedSourceTarget = await mergeThread({ identityId, partyId: null, mark: null, senderUnverified: false });
    const unverifiedSource = await mergeThread({ identityId, partyId: partyA, mark: 'person', senderUnverified: true });
    expect((await mergeInto(unverifiedSource, unverifiedSourceTarget)).merged).toBe(true);
    expect(await markOf(unverifiedSourceTarget)).toEqual({ party_id: null, party_linked_by: null });

    const unverifiedTarget = await mergeThread({ identityId, partyId: null, mark: null, senderUnverified: true });
    const verifiedSameSource = await mergeThread({ identityId, partyId: partyA, mark: 'person', senderUnverified: false });
    expect((await mergeInto(verifiedSameSource, unverifiedTarget)).merged).toBe(true);
    expect(await markOf(unverifiedTarget)).toEqual({ party_id: null, party_linked_by: null });

    const unverifiedGrantTarget = await mergeThread({ identityId, partyId: partyA, mark: 'grant', senderUnverified: true });
    const verifiedSameSource2 = await mergeThread({ identityId, partyId: partyA, mark: 'person', senderUnverified: false });
    expect((await mergeInto(verifiedSameSource2, unverifiedGrantTarget)).merged).toBe(true);
    expect(await markOf(unverifiedGrantTarget)).toEqual({ party_id: partyA, party_linked_by: 'grant' });

    const verifiedGrantTarget = await mergeThread({ identityId, partyId: partyA, mark: 'grant', senderUnverified: false });
    const unverifiedSameSource2 = await mergeThread({ identityId, partyId: partyA, mark: 'person', senderUnverified: true });
    expect((await mergeInto(unverifiedSameSource2, verifiedGrantTarget)).merged).toBe(true);
    expect(await markOf(verifiedGrantTarget)).toEqual({ party_id: partyA, party_linked_by: 'grant' });

    // Same verified identity: inherits source's party and mark without escalating 'grant'.
    const samePersonTarget = await mergeThread({ identityId, partyId: null, mark: null });
    const samePersonSource = await mergeThread({ identityId, partyId: partyA, mark: 'person' });
    expect((await mergeInto(samePersonSource, samePersonTarget)).merged).toBe(true);
    expect(await markOf(samePersonTarget)).toEqual({ party_id: partyA, party_linked_by: 'person' });

    const sameGrantTarget = await mergeThread({ identityId, partyId: null, mark: null });
    const sameGrantSource = await mergeThread({ identityId, partyId: partyA, mark: 'grant' });
    expect((await mergeInto(sameGrantSource, sameGrantTarget)).merged).toBe(true);
    expect(await markOf(sameGrantTarget)).toEqual({ party_id: partyA, party_linked_by: 'grant' });

    // Same verified identity + same party promotes grant target to 'person'; different party stays 'grant'.
    const promoteTarget = await mergeThread({ identityId, partyId: partyA, mark: 'grant' });
    const promoteSource = await mergeThread({ identityId, partyId: partyA, mark: 'person' });
    expect((await mergeInto(promoteSource, promoteTarget)).merged).toBe(true);
    expect(await markOf(promoteTarget)).toEqual({ party_id: partyA, party_linked_by: 'person' });

    const diffPartyTarget = await mergeThread({ identityId, partyId: partyA, mark: 'grant' });
    const diffPartySource = await mergeThread({ identityId, partyId: partyB, mark: 'person' });
    expect((await mergeInto(diffPartySource, diffPartyTarget)).merged).toBe(true);
    expect(await markOf(diffPartyTarget)).toEqual({ party_id: partyA, party_linked_by: 'grant' });

    // Existing person-linked target keeps its own link regardless of source's identity.
    const keepPersonTarget = await mergeThread({ identityId, partyId: partyA, mark: 'person' });
    const keepPersonSource = await mergeThread({ identityId: otherIdentityId, partyId: null, mark: null });
    expect((await mergeInto(keepPersonSource, keepPersonTarget)).merged).toBe(true);
    expect(await markOf(keepPersonTarget)).toEqual({ party_id: partyA, party_linked_by: 'person' });

    // Null-together CHECK constraint is present and validated in SQL alongside the stamp trigger.
    const { rows } = await q<{ convalidated: boolean; def: string }>(
      `SELECT convalidated, pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'conversation_party_linked_by_tie_ck' AND conrelid = 'ludy_kernel.conversation'::regclass`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.convalidated).toBe(true);
    expect(rows[0]?.def).toMatch(/party_id IS NULL.*party_linked_by IS NULL/);
  });
});
