// SPDX-License-Identifier: AGPL-3.0-only
// An MCP fill of a contact's email or phone rests only on a customer link a person made (#8221, after #8188):
// - kernel.mcp.party_fill_contact from a thread whose link a connected app made (party_linked_by 'grant', including a link the MCP twin kernel.mcp.conversation_link_contact made) is refused with
//   CONVERSATION_LINK_UNCONFIRMED and writes nothing; once a person confirms the link ('person') the same fill goes through; an unlinked thread keeps working as before;
// - conversation_party_linked_by_tie_ck holds and is validated: a customer always has a mark and a mark always has a customer.
// Part of the invariant suite; imports only package code under test and ./fixtures/*. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';

suite('an MCP fill trusts only a link a person made (#8221)', () => {
  const dbName = `ludy_test_mcp_fill_linked_by_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { ownerA: '', adminA: '', memberA: '', ownerB: '' };
  let channelA = '';
  let channelB = '';
  let identA = '';
  let identB = '';
  let convUnlinkedA = '';
  let convLinkedA = '';
  let convOtherPartyA = '';
  let convB = '';
  // Step 0 (#8311): true once the per-field trust-mark migration (`ludy_kernel.party.email_trust`) has landed.
  let hasTrustCols = false;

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
  async function grant(org: string, user: string, scopes: string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company') {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Dy test client', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, user, `oauth-${id}`, `client-${id}`, scopes, kind, kind === 'member' ? user : null],
    );
    return id;
  }
  const mcpActor = (userId: string, grantId: string, scopes: string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy test client', scopes, kind },
  });
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }
  async function createParty(org: string, fields: { name?: string; email?: string | null; phone?: string | null; duplicateOf?: string | null } = {}) {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, duplicate_of, source_trust)
       VALUES ($1, $2, 'person', $3, $4, $5, $6, 'user')`,
      [org, id, fields.name ?? 'Khách hàng', fields.email ?? null, fields.phone ?? null, fields.duplicateOf ?? null],
    );
    return id;
  }

  // A fresh thread of its own identity (a link made by the twin cascades to a thread of the same identity), with no customer.
  async function newThread(body?: string): Promise<string> {
    const identity = randomUUID();
    const conversation = randomUUID();
    await q(`INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name) VALUES ($1, $2, 'facebook', $3, 'Khách lạ')`, [orgA, identity, `u-${identity}`]);
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', $4, $5, NULL, 1, now(), now())`,
      [orgA, conversation, channelA, `t-${conversation}`, identity],
    );
    if (body) {
      await q(
        `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
         VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), 'contact', $5, true, $6)`,
        [orgA, randomUUID(), conversation, channelA, body, identity],
      );
    }
    return conversation;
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
    hasTrustCols =
      (
        await q<{ ok: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'ludy_kernel' AND c.relname = 'party' AND a.attname = 'email_trust' AND NOT a.attisdropped
           ) AS ok`,
        )
      ).rows[0]?.ok === true;
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' })],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-fill-linked-by', subject: key, email: `${key}@mcp-fill-linked-by.test`, name: null });
    }
    orgA = (await createOrg(runtime, { type: 'user', userId: users.ownerA, aal: 'aal1' }, 'Org A')).orgId;
    orgB = (await createOrg(runtime, { type: 'user', userId: users.ownerB, aal: 'aal1' }, 'Org B')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.adminA, users.memberA]);

    channelA = randomUUID();
    channelB = randomUUID();
    identA = randomUUID();
    identB = randomUUID();
    convUnlinkedA = randomUUID();
    convLinkedA = randomUUID();
    convOtherPartyA = randomUUID();
    convB = randomUUID();
    const otherPartyA = await createParty(orgA, { name: 'Khách khác' });

    await q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', 'ext-a', 'Trang A', $3), ($4, $5, 'facebook_page', 'ext-b', 'Trang B', $6)`,
      [orgA, channelA, users.ownerA, orgB, channelB, users.ownerB],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'u-a-1', 'Khách A'), ($3, $4, 'facebook', 'u-b-1', 'Khách B')`,
      [orgA, identA, orgB, identB],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, last_seq, last_message_at, last_inbound_at)
       VALUES
         ($1, $2, $3, 'direct', 't-unlinked', $4, NULL, 1, now(), now()),
         ($1, $5, $3, 'direct', 't-linked', $4, NULL, 1, now(), now()),
         ($1, $6, $3, 'direct', 't-other', $4, $7, 1, now(), now()),
         ($8, $9, $10, 'direct', 't-b', $11, NULL, 1, now(), now())`,
      [orgA, convUnlinkedA, channelA, identA, convLinkedA, convOtherPartyA, otherPartyA, orgB, convB, channelB, identB],
    );
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const partyRow = async (id: string) => (await q<{ email: string | null; phone: string | null; version: number }>('SELECT email, phone, version FROM ludy_kernel.party WHERE id = $1', [id])).rows[0];
  const markOf = async (id: string) => (await q<{ party_linked_by: string | null }>('SELECT party_linked_by FROM ludy_kernel.conversation WHERE id = $1', [id])).rows[0]?.party_linked_by;

  it('refuses a fill from a thread the MCP twin linked, writes nothing, and accepts it once a person confirms the link', async () => {
    const g = await grant(orgA, users.ownerA);
    const actor = mcpActor(users.ownerA, g);
    const party = await createParty(orgA, { name: 'Chị Hoa' });
    const thread = await newThread('Sdt 0911000111, email ke-la@example.com');

    // The connected app links the stranger's thread to the customer through the twin.
    await runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: thread, partyId: party }, { actor, orgId: orgA });
    expect(await markOf(thread)).toBe('grant');

    const err = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: party, conversationId: thread, phone: '0911000111', email: 'ke-la@example.com' }, { actor, orgId: orgA }));
    expect(err.code).toBe('CONVERSATION_LINK_UNCONFIRMED');
    expect(err.status).toBe(409);
    expect(await partyRow(party)).toEqual({ email: null, phone: null, version: 1 });

    // A person confirms the link (a person's command names 'person'); the same fill now goes through.
    await q(`UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2`, [orgA, thread, party]);
    const done = await runtime.execute<{ filledFields: string[] }>('kernel.mcp.party_fill_contact', { partyId: party, conversationId: thread, phone: '0911000111' }, { actor, orgId: orgA });
    expect(done.filledFields).toEqual(['phone']);
    expect((await partyRow(party))?.phone).toBe('0911000111');
  });

  it('refuses a raw link with no mark (it fails closed as an app link) and handles unlinked threads per #8221/#8311', async () => {
    const g = await grant(orgA, users.ownerA);
    const actor = mcpActor(users.ownerA, g);
    const party = await createParty(orgA, { name: 'Anh Nam' });
    const bare = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', 't-bare', $4, $5, 1, now(), now())`,
      [orgA, bare, channelA, identA, party],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
       VALUES ($1, $2, $3, $4, 'direct', 1, 'in', now(), 'contact', 'Email nam@example.com', true, $5)`,
      [orgA, randomUUID(), bare, channelA, identA],
    );
    const unlinked = await newThread('Email nam@example.com');
    expect(await markOf(bare)).toBe('grant');
    expect((await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: party, conversationId: bare, email: 'nam@example.com' }, { actor, orgId: orgA }))).code).toBe('CONVERSATION_LINK_UNCONFIRMED');
    expect((await partyRow(party))?.email).toBeNull();

    if (hasTrustCols) {
      // Once #8311 Step 1 lands, an unlinked thread can no longer silently fill a contact via the direct R1 command.
      const errUnlinked = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: party, conversationId: unlinked, email: 'nam@example.com' }, { actor, orgId: orgA }));
      expect([errUnlinked.status, errUnlinked.code]).toEqual([409, 'CONVERSATION_NOT_LINKED']);
      expect((await partyRow(party))?.email).toBeNull();
    } else {
      const done = await runtime.execute<{ filledFields: string[] }>('kernel.mcp.party_fill_contact', { partyId: party, conversationId: unlinked, email: 'nam@example.com' }, { actor, orgId: orgA });
      expect(done.filledFields).toEqual(['email']);
    }
  });

  it('keeps a customer and a mark together: the tie check exists and is validated', async () => {
    const { rows } = await q<{ convalidated: boolean; def: string }>(
      `SELECT convalidated, pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint WHERE conname = 'conversation_party_linked_by_tie_ck' AND conrelid = 'ludy_kernel.conversation'::regclass`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.convalidated).toBe(true);
    expect(rows[0]?.def).toMatch(/party_id IS NULL.*party_linked_by IS NULL/);
    const { rows: broken } = await q<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.conversation WHERE (party_id IS NULL) <> (party_linked_by IS NULL)`);
    expect(broken[0]?.n).toBe('0');
  });
});
