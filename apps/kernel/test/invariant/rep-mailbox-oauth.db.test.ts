// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for CRM Wave J4 (#13111) 2-way sales rep mailbox OAuth, sealed credentials,
// and visibility/tenancy RLS isolation on real PostgreSQL 17:
// - Zero direct table privileges on ludy_crm.rep_mailbox_credential for ludy_app, ludy_worker,
//   ludy_tenant, and ludy_definer_tenant.
// - Exact EXECUTE grants on all 7 ludy_crm.rep_mailbox_* SECURITY DEFINER functions.
// - OAuth CSRF state bound strictly to (org_id, member_id, provider, nonce, short TTL) with
//   single-use replay rejection and mandatory PKCE code_verifier; viewers refused.
// - Sealed token envelopes never leak raw tokens into credential rows, connection rows, audit_event,
//   or outbox_event; owner-only credential_put/drop; worker-system-only credential_get (rejects
//   ludy_app and rejects ludy_worker inside agent context).
// - Restrictive RLS on rep_mailbox_message / rep_mailbox_proposal hides private_to_rep rows from
//   other members/owners in the same org and across orgs, and both mcp_sealed_closed and
//   member_vy_sealed_closed are enforced on all 3 tenant tables.
// Part of the invariant suite: self-contained under apps/kernel/test/invariant/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, DomainError, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { resealCredentials } from '../../src/credential-reseal.ts';
import { contextToken } from './fixtures/context-token.ts';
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
const SECRET = JSON.stringify({
  accessToken: 'ya29.rep-mailbox-secret-access',
  refreshToken: '1//rep-mailbox-secret-refresh',
  scopes: ['openid', 'email'],
  expiresAt: null,
});

function sha256StateHash(raw: string): string {
  return `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
}

suite('CRM Wave J4 rep mailbox OAuth, credentials, and RLS invariants (#13111)', () => {
  const dbName = `ludy_test_rep_mailbox_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let appDb: Db;
  let workerDb: Db;
  const key1 = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([key1]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'rep-mailbox-inv-test' };

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asMemberSql<T extends pg.QueryResultRow>(
    userId: string,
    orgId: string,
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  async function asMemberSqlCommit<T extends pg.QueryResultRow>(
    userId: string,
    orgId: string,
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      const result = await client.query<T>(text, values);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end();
    }
  }

  async function asWorkerAgentSql<T extends pg.QueryResultRow>(
    orgId: string,
    agentId: string,
    runId: string,
    text: string,
    values: unknown[],
  ): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_worker', 'test-worker-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
        orgId,
        agentId,
        runId,
      ]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@repmbox.test`,
      name: null,
    });

  async function orgWith(roles: Array<'admin' | 'member' | 'viewer'>) {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const others: string[] = [];
    for (const role of roles) {
      const id = await person(role);
      await admin((c) =>
        c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
          orgId,
          id,
          role,
        ]),
      );
      others.push(id);
    }
    return { orgId, owner, others };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    appDb = createDb(appPool);
    const defs = {
      commands: [...buildKernelCommands({ shippedModules: ['kernel', 'crm'] }), ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('denies direct privileges on rep_mailbox_credential and restricts definer EXECUTE grants', async () => {
    const roles = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant'];
    const grants = await admin((cl) =>
      cl.query<{ role: string; privilege: string }>(
        `SELECT r AS role, p AS privilege
           FROM unnest($1::text[]) r
          CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
          WHERE has_table_privilege(r, 'ludy_crm.rep_mailbox_credential', p)`,
        [roles],
      ),
    );
    expect(grants.rows).toEqual([]);

    const execute = await admin((cl) =>
      cl.query<{ fn: string; role: string }>(
        `SELECT f AS fn, r AS role
           FROM unnest(ARRAY[
             'ludy_crm.rep_mailbox_oauth_begin(text, text, text, integer)',
             'ludy_crm.rep_mailbox_oauth_consume(text, text)',
             'ludy_crm.rep_mailbox_credential_put(uuid, text, bytea)',
             'ludy_crm.rep_mailbox_credential_drop(uuid)',
             'ludy_crm.rep_mailbox_credential_get(uuid)',
             'ludy_crm.rep_mailbox_credential_key_counts()',
             'ludy_crm.rep_mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)',
             'ludy_crm.rep_mailbox_credential_reseal_due(text, integer, timestamptz, uuid)',
             'ludy_crm.rep_mailbox_credential_reseal_get(uuid, uuid)',
             'ludy_crm.rep_mailbox_fail_expired_pending(integer, integer)',
             'ludy_crm.rep_mailbox_fail_stale_sending(integer, integer)',
             'ludy_crm.rep_mailbox_grant_shared(uuid, uuid, text, text)',
             'ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean)',
             'ludy_crm.rep_mailbox_sync_due(uuid, uuid, integer)',
             'ludy_crm.rep_mailbox_drop_orphans(integer)',
             'ludy_crm.rep_mailbox_on_party_erased()',
             'ludy_crm.rep_mailbox_on_tenant_offboarding()'
           ]) f,
           unnest($1::text[]) r
          WHERE has_function_privilege(r, f, 'EXECUTE')
          ORDER BY f COLLATE "C", r COLLATE "C"`,
        [roles],
      ),
    );
    expect(execute.rows).toEqual([
      { fn: 'ludy_crm.rep_mailbox_credential_drop(uuid)', role: 'ludy_app' },
      { fn: 'ludy_crm.rep_mailbox_credential_drop(uuid)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_get(uuid)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_key_counts()', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_put(uuid, text, bytea)', role: 'ludy_app' },
      { fn: 'ludy_crm.rep_mailbox_credential_put(uuid, text, bytea)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_reseal(uuid, uuid, text, text, text, bytea)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_reseal_due(text, integer, timestamptz, uuid)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_credential_reseal_get(uuid, uuid)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_drop_orphans(integer)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_fail_expired_pending(integer, integer)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_fail_stale_sending(integer, integer)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_grant_shared(uuid, uuid, text, text)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_oauth_begin(text, text, text, integer)', role: 'ludy_app' },
      { fn: 'ludy_crm.rep_mailbox_oauth_consume(text, text)', role: 'ludy_app' },
      { fn: 'ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean)', role: 'ludy_app' },
      { fn: 'ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean)', role: 'ludy_definer_tenant' },
      { fn: 'ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean)', role: 'ludy_tenant' },
      { fn: 'ludy_crm.rep_mailbox_private_erase(text, text, uuid[], boolean)', role: 'ludy_worker' },
      { fn: 'ludy_crm.rep_mailbox_sync_due(uuid, uuid, integer)', role: 'ludy_worker' },
    ]);

    const sealedPolicies = await admin((cl) =>
      cl.query<{ tbl: string; pol: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, p.polname::text AS pol
           FROM pg_policy p
           JOIN pg_class c ON c.oid = p.polrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'ludy_crm'
            AND c.relname IN ('rep_mailbox_connection', 'rep_mailbox_message', 'rep_mailbox_proposal')
            AND p.polname IN ('mcp_sealed_closed', 'member_vy_sealed_closed')
            AND NOT p.polpermissive
          ORDER BY 1, 2`,
      ),
    );
    expect(sealedPolicies.rows).toEqual([
      { tbl: 'ludy_crm.rep_mailbox_connection', pol: 'mcp_sealed_closed' },
      { tbl: 'ludy_crm.rep_mailbox_connection', pol: 'member_vy_sealed_closed' },
      { tbl: 'ludy_crm.rep_mailbox_message', pol: 'mcp_sealed_closed' },
      { tbl: 'ludy_crm.rep_mailbox_message', pol: 'member_vy_sealed_closed' },
      { tbl: 'ludy_crm.rep_mailbox_proposal', pol: 'mcp_sealed_closed' },
      { tbl: 'ludy_crm.rep_mailbox_proposal', pol: 'member_vy_sealed_closed' },
    ]);
  });

  it('binds OAuth state to (org, member, provider, PKCE), rejects replay, and refuses viewers', async () => {
    const orgA = await orgWith(['member', 'member', 'viewer']);
    const orgB = await orgWith(['member']);
    const rep1 = orgA.others[0]!;
    const rep2 = orgA.others[1]!;
    const viewer = orgA.others[2]!;
    const otherOrgRep = orgB.others[0]!;

    const stateHash = sha256StateHash('state-secret-nonce-1');
    const verifier = 'pkce-verifier-value-1234567890abcdefghijklmnop';

    // Viewer cannot start OAuth.
    await expect(
      api.execute(
        'crm.rep_mailbox.oauth_begin',
        { provider: 'rep_mailbox_gmail', stateHash, codeVerifier: verifier },
        { actor: asUser(viewer), orgId: orgA.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Rep 1 starts OAuth.
    await api.execute(
      'crm.rep_mailbox.oauth_begin',
      { provider: 'rep_mailbox_gmail', stateHash, codeVerifier: verifier },
      { actor: asUser(rep1), orgId: orgA.orgId },
    );

    // Wrong member in same org fails.
    await expect(
      api.execute(
        'crm.rep_mailbox.oauth_consume',
        { provider: 'rep_mailbox_gmail', stateHash },
        { actor: asUser(rep2), orgId: orgA.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Wrong org fails.
    await expect(
      api.execute(
        'crm.rep_mailbox.oauth_consume',
        { provider: 'rep_mailbox_gmail', stateHash },
        { actor: asUser(otherOrgRep), orgId: orgB.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Wrong provider fails.
    await expect(
      api.execute(
        'crm.rep_mailbox.oauth_consume',
        { provider: 'rep_mailbox_outlook', stateHash },
        { actor: asUser(rep1), orgId: orgA.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);

    // Correct (org, member, provider) consumes once and returns exact PKCE verifier.
    const consumed = await api.execute<{ codeVerifier: string }>(
      'crm.rep_mailbox.oauth_consume',
      { provider: 'rep_mailbox_gmail', stateHash },
      { actor: asUser(rep1), orgId: orgA.orgId },
    );
    expect(consumed.codeVerifier).toBe(verifier);

    // Single-use replay is rejected.
    await expect(
      api.execute(
        'crm.rep_mailbox.oauth_consume',
        { provider: 'rep_mailbox_gmail', stateHash },
        { actor: asUser(rep1), orgId: orgA.orgId },
      ),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('seals credentials, enforces owner-only put/drop & worker-system-only get, and isolates private_to_rep', async () => {
    const { orgId, owner, others } = await orgWith(['member', 'member']);
    const rep1 = others[0]!;
    const rep2 = others[1]!;

    const mailboxEmail = `rep1-${randomUUID().slice(0, 6)}@sales.example`;
    const sealed = vault.seal(SECRET, {
      orgId,
      provider: 'rep_mailbox_gmail',
      externalAccountId: mailboxEmail,
    });

    const conn = await api.execute<{ id: string }>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail,
        displayName: 'Rep 1 Gmail',
        scopes: ['openid', 'email'],
        expiresAt: null,
        sandboxMode: false,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(rep1), orgId },
    );

    // Raw tokens never appear in DB rows, audit_event, or outbox_event.
    const credRow = await admin((cl) =>
      cl.query<{ envelope: Buffer }>(
        'SELECT envelope FROM ludy_crm.rep_mailbox_credential WHERE org_id = $1 AND id = $2',
        [orgId, conn.id],
      ),
    );
    expect(credRow.rows[0]?.envelope.toString('utf8')).not.toContain('rep-mailbox-secret');
    const audits = await admin((cl) =>
      cl.query<{ text: string }>('SELECT detail::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]),
    );
    const outbox = await admin((cl) =>
      cl.query<{ text: string }>('SELECT payload::text AS text FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]),
    );
    for (const r of [...audits.rows, ...outbox.rows]) {
      expect(r.text).not.toMatch(/rep-mailbox-secret|envelope/);
    }

    // Another member cannot overwrite or drop Rep 1's credential directly via definer.
    await expect(
      asMemberSql(rep2, orgId, 'SELECT ludy_crm.rep_mailbox_credential_put($1::uuid, $2::text, $3::bytea)', [
        conn.id,
        sealed.keyId,
        sealed.envelope,
      ]),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    await expect(
      asMemberSql(rep2, orgId, 'SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);

    // ludy_app cannot call rep_mailbox_credential_get.
    await expect(
      asMemberSql(rep1, orgId, 'SELECT * FROM ludy_crm.rep_mailbox_credential_get($1::uuid)', [conn.id]),
    ).rejects.toThrow(/permission denied/i);

    // ludy_worker inside agent context (not system context) is refused before reaching sealed credentials.
    const fakeAgentId = randomUUID();
    const fakeRunId = randomUUID();
    await expect(
      asWorkerAgentSql(orgId, fakeAgentId, fakeRunId, 'SELECT * FROM ludy_crm.rep_mailbox_credential_get($1::uuid)', [
        conn.id,
      ]),
    ).rejects.toThrow(/NO_CONTEXT|AGENT_RUN_NOT_LIVE/);

    // Worker in system context retrieves sealed credential cleanly.
    const workerCtx = await worker.query<{ credential: { keyId: string; envelope: string } | null }>(
      'crm.rep_mailbox.worker_context',
      { connectionId: conn.id },
      { actor: system, orgId },
    );
    expect(workerCtx.credential?.keyId).toBe(sealed.keyId);

    // Create contact & ingest one private_to_rep message.
    const { partyId: contactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Private Contact',
        email: 'vip@client.example',
      },
      { actor: asUser(owner), orgId },
    );

    await api.execute(
      'crm.rep_mailbox.update_settings',
      { connectionId: conn.id, excludedDomains: [], defaultVisibility: 'private_to_rep' },
      { actor: asUser(rep1), orgId },
    );

    await worker.execute(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'c1',
        messages: [
          {
            providerMessageId: 'priv-1',
            threadId: 'th-priv-1',
            direction: 'inbound',
            fromEmail: 'vip@client.example',
            toEmails: [mailboxEmail],
            subject: 'Confidential terms',
            bodyHtml: null,
            bodyText: 'Private negotiation body',
            sentAt: '2026-12-26T09:00:00.000Z',
          },
        ],
      },
      { actor: system, orgId },
    );

    // Rep 1 sees 1 row; Owner and Rep 2 see 0 rows directly via SQL RLS.
    const r1Rows = await asMemberSql<{ id: string }>(
      rep1,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    const ownerRows = await asMemberSql<{ id: string }>(
      owner,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    const r2Rows = await asMemberSql<{ id: string }>(
      rep2,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    expect(r1Rows.rows).toHaveLength(1);
    expect(ownerRows.rows).toHaveLength(0);
    expect(r2Rows.rows).toHaveLength(0);
  });

  it('excludes viewers from shared_with_crm emails/proposals in SQL & Runtime, and fails closed in SQL when CRM app is off', async () => {
    const { orgId, owner, others } = await orgWith(['member', 'viewer']);
    const rep1 = others[0]!;
    const viewer = others[1]!;
    const mailboxEmail = `rep-fence-${randomUUID().slice(0, 6)}@sales.example`;
    const sealed = vault.seal(SECRET, {
      orgId,
      provider: 'rep_mailbox_gmail',
      externalAccountId: mailboxEmail,
    });

    const conn = await api.execute<{ id: string }>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail,
        displayName: 'Rep Fence Gmail',
        scopes: ['openid', 'email'],
        expiresAt: null,
        sandboxMode: false,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(rep1), orgId },
    );

    const { partyId: contactId } = await api.execute<{ partyId: string }>(
      'kernel.party.create',
      {
        kind: 'person',
        name: 'Shared Contact',
        email: 'shared-client@external.example',
      },
      { actor: asUser(owner), orgId },
    );

    const ingested = await worker.execute<{ ingested: number; dropped: number; queuedExtract: number }>(
      'crm.rep_mailbox.ingest_batch',
      {
        connectionId: conn.id,
        nextSyncCursor: 'c-shared',
        messages: [
          {
            providerMessageId: 'shared-1',
            threadId: 'th-shared-1',
            direction: 'inbound',
            fromEmail: 'shared-client@external.example',
            toEmails: [mailboxEmail],
            subject: 'Shared customer quote',
            bodyHtml: null,
            bodyText: 'Please send revised quote tomorrow.',
            sentAt: '2026-12-26T10:00:00.000Z',
          },
        ],
      },
      { actor: system, orgId },
    );
    expect(ingested.ingested).toBe(1);
    const rep1MsgRows = await asMemberSql<{ id: string }>(
      rep1,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    const msgId = rep1MsgRows.rows[0]!.id;

    await worker.execute(
      'crm.rep_mailbox.proposal_stage',
      {
        messageId: msgId,
        kind: 'follow_up_task',
        summary: 'Send revised quote tomorrow',
        proposedTaskTitle: 'Send revised quote',
        proposedDueDate: '2026-12-27',
        proposedStageId: null,
        confidence: 'high',
        actorOrigin: 'ai',
      },
      { actor: system, orgId },
    );

    // Owner sees shared_with_crm message & proposal; viewer sees 0 rows even directly via SQL RLS.
    const ownerMsgs = await asMemberSql<{ id: string }>(
      owner,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    const ownerProps = await asMemberSql<{ id: string }>(
      owner,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_proposal WHERE contact_id = $1::uuid',
      [contactId],
    );
    const viewerMsgs = await asMemberSql<{ id: string }>(
      viewer,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_message WHERE contact_id = $1::uuid',
      [contactId],
    );
    const viewerProps = await asMemberSql<{ id: string }>(
      viewer,
      orgId,
      'SELECT id FROM ludy_crm.rep_mailbox_proposal WHERE contact_id = $1::uuid',
      [contactId],
    );
    expect(ownerMsgs.rows).toHaveLength(1);
    expect(ownerProps.rows).toHaveLength(1);
    expect(viewerMsgs.rows).toHaveLength(0);
    expect(viewerProps.rows).toHaveLength(0);

    // Runtime queries reject viewer with DomainError (403).
    await expect(
      api.query('crm.rep_mailbox.list', {}, { actor: asUser(viewer), orgId }),
    ).rejects.toBeInstanceOf(DomainError);
    await expect(
      api.query('crm.rep_mailbox.contact_emails', { contactId }, { actor: asUser(viewer), orgId }),
    ).rejects.toBeInstanceOf(DomainError);

    // Prepare a live OAuth state before switching off the CRM org app.
    const stateHash = sha256StateHash('state-crm-off-check');
    const verifier = 'pkce-verifier-crm-off-1234567890abcdefghijklmnop';
    await asMemberSqlCommit(
      rep1,
      orgId,
      'SELECT ludy_crm.rep_mailbox_oauth_begin($1::text, $2::text, $3::text, $4::integer)',
      ['rep_mailbox_gmail', stateHash, verifier, 300],
    );

    // Disable CRM org app via audited command: oauth_begin/consume and credential_put fail closed in SQL,
    // while credential_drop and private_erase remain available as keeping duties (consistent with runsWhenOff & PDPL).
    await api.execute(
      'kernel.org.set_app',
      { module: 'crm', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    await expect(
      asMemberSql(
        rep1,
        orgId,
        'SELECT ludy_crm.rep_mailbox_oauth_begin($1::text, $2::text, $3::text, $4::integer)',
        ['rep_mailbox_gmail', sha256StateHash('state-crm-off-new'), verifier, 300],
      ),
    ).rejects.toThrow(/OAUTH_FORBIDDEN/);
    await expect(
      asMemberSql(
        rep1,
        orgId,
        'SELECT * FROM ludy_crm.rep_mailbox_oauth_consume($1::text, $2::text)',
        ['rep_mailbox_gmail', stateHash],
      ),
    ).rejects.toThrow(/OAUTH_FORBIDDEN/);
    await expect(
      asMemberSql(
        rep1,
        orgId,
        'SELECT ludy_crm.rep_mailbox_credential_put($1::uuid, $2::text, $3::bytea)',
        [conn.id, sealed.keyId, sealed.envelope],
      ),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);

    // Keeping-duty rep_mailbox_credential_drop rejects non-owner/viewer even while CRM is off,
    // and succeeds for the owning active editor so a user can always revoke tokens while CRM is off.
    await expect(
      asMemberSql(viewer, orgId, 'SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    await expect(
      asMemberSql(owner, orgId, 'SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    await asMemberSqlCommit(rep1, orgId, 'SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]);
    const remainingCred = await admin((cl) =>
      cl.query('SELECT 1 FROM ludy_crm.rep_mailbox_credential WHERE org_id = $1 AND id = $2', [orgId, conn.id]),
    );
    expect(remainingCred.rows).toHaveLength(0);

    // Owner-only PDPL keeping duty rep_mailbox_private_erase rejects non-owners (member/viewer),
    // succeeds for an active owner even while CRM is off, and rejects disabled owners and closed orgs.
    await expect(
      asMemberSql(
        rep1,
        orgId,
        'SELECT * FROM ludy_crm.rep_mailbox_private_erase($1::text, $2::text, $3::uuid[], $4::boolean)',
        ['email', 'shared-client@external.example', [contactId], false],
      ),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    await expect(
      asMemberSql(
        viewer,
        orgId,
        'SELECT * FROM ludy_crm.rep_mailbox_private_erase($1::text, $2::text, $3::uuid[], $4::boolean)',
        ['email', 'shared-client@external.example', [contactId], false],
      ),
    ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);

    const erasedRes = await asMemberSqlCommit<{ body_count: string; proposal_summary_count: string }>(
      owner,
      orgId,
      'SELECT body_count, proposal_summary_count FROM ludy_crm.rep_mailbox_private_erase($1::text, $2::text, $3::uuid[], $4::boolean)',
      ['email', 'shared-client@external.example', [contactId], false],
    );
    expect(Number(erasedRes.rows[0]?.body_count)).toBe(1);
    expect(Number(erasedRes.rows[0]?.proposal_summary_count)).toBe(1);

    // Disabled owner is refused by rep_mailbox_private_erase.
    await admin((cl) => cl.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [owner]));
    try {
      await expect(
        asMemberSql(
          owner,
          orgId,
          'SELECT * FROM ludy_crm.rep_mailbox_private_erase($1::text, $2::text, $3::uuid[], $4::boolean)',
          ['email', 'shared-client@external.example', [contactId], false],
        ),
      ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    } finally {
      await admin((cl) => cl.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [owner]));
    }

    // Closed/purging orgs are refused at context entry (NOT_A_MEMBER) and also mid-transaction by both
    // rep_mailbox_credential_drop and rep_mailbox_private_erase (REP_MAILBOX_FORBIDDEN) even if context was
    // entered before the org transitioned to closed.
    const openClient = async (userId: string) => {
      const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
      await client.connect();
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        contextToken(userId, orgId),
      ]);
      return client;
    };
    const repClient = await openClient(rep1);
    const ownerClient = await openClient(owner);
    await admin((cl) => cl.query("UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1", [orgId]));
    try {
      await expect(
        asMemberSql(rep1, orgId, 'SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]),
      ).rejects.toThrow(/NOT_A_MEMBER/);
      await expect(
        repClient.query('SELECT ludy_crm.rep_mailbox_credential_drop($1::uuid)', [conn.id]),
      ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
      await expect(
        ownerClient.query(
          'SELECT * FROM ludy_crm.rep_mailbox_private_erase($1::text, $2::text, $3::uuid[], $4::boolean)',
          ['email', 'shared-client@external.example', [contactId], false],
        ),
      ).rejects.toThrow(/REP_MAILBOX_FORBIDDEN/);
    } finally {
      await repClient.query('ROLLBACK').catch(() => undefined);
      await repClient.end();
      await ownerClient.query('ROLLBACK').catch(() => undefined);
      await ownerClient.end();
      await admin((cl) => cl.query("UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", [orgId]));
    }
  });

  it('reseals rep_mailbox_credential under CREDENTIAL_KEY rotation and reports unopenable keys', async () => {
    const { orgId, others } = await orgWith(['member']);
    const rep = others[0]!;
    const mailboxEmail = `rep-rotate-${randomUUID().slice(0, 6)}@sales.example`;
    const sealed = vault.seal(SECRET, {
      orgId,
      provider: 'rep_mailbox_gmail',
      externalAccountId: mailboxEmail,
    });

    const conn = await api.execute<{ id: string }>(
      'crm.rep_mailbox.connect',
      {
        provider: 'gmail',
        mailboxEmail,
        displayName: 'Rep Rotate Gmail',
        scopes: ['openid', 'email'],
        expiresAt: null,
        sandboxMode: false,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(rep), orgId },
    );

    // Without previous key, resealCredentials reports key1 as unopenable active credential.
    const key2 = parseVaultKey(randomBytes(32).toString('base64'));
    const onlyKey2 = new CredentialVault([key2]);
    const unopenableCheck = await resealCredentials({ runtime: worker, broker: onlyKey2, workerDb });
    expect(unopenableCheck.unopenable.some((k) => k.keyId === key1.id && k.active >= 1)).toBe(true);

    // With [key2, key1], resealCredentials rotates rep_mailbox_credential from key1 -> key2.
    const rotated = new CredentialVault([key2, key1]);
    const pass = await resealCredentials({ runtime: worker, broker: rotated, workerDb });
    expect(pass.resealed).toBeGreaterThanOrEqual(1);
    expect(pass.failed).toBe(0);
    expect(pass.leftActive).toBe(0);

    // Verify stored row now uses key2 and decrypts cleanly with onlyKey2.
    const after = await worker.query<{ credential: { keyId: string; envelope: string } | null }>(
      'crm.rep_mailbox.worker_context',
      { connectionId: conn.id },
      { actor: system, orgId },
    );
    expect(after.credential?.keyId).toBe(key2.id);
    const plain = onlyKey2.open(
      { keyId: after.credential!.keyId, envelope: Buffer.from(after.credential!.envelope, 'base64') },
      { orgId, provider: 'rep_mailbox_gmail', externalAccountId: mailboxEmail },
    );
    expect(plain).toBe(SECRET);
  });
});
