// Security properties of channel credentials (ADR-0025, Social plan S2, issue #232) on a real PostgreSQL 17:
// - tokens are stored only sealed, under a key the database never sees, bound to (org, provider, account);
// - no Crove role reads ludy_kernel.credential directly; only the worker opens a credential, in the system context
//   of its org, and only while the member who connected the account is still in the org;
// - only owners and admins seal tokens in or drop them, also when calling the definers directly;
// - no token reaches an audit row, an event, an idempotency record or a query answer;
// - a disconnect leaves nothing to decrypt in ludy_kernel.credential. One deliberate, dated exception (owner decision of
//   2026-11-03, #2296, ADR-0025 amendment): when an ads write connection (or an ads read connection that holds a spend
//   permission) is closed, the ads module may keep a sealed copy of its token for at most seven days, only so the worker
//   can revoke the person's permissions at the platform and pause what was launched; the copy sits in the definer-only
//   table ludy_ads.ad_token_seal, no role reads it, and it is wiped when the revoke worked, after ten attempts or seven
//   days, and by the org's purge. This file names every table with an envelope column and accepts that one until its
//   expiry date; the change that adds the table (W2-1) replaces the allowance with the tests that pin its behaviour.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set
// CROVE_TEST_ADMIN_URL to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type ChannelConnectInput, type SealedChannelCredential } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, type CredentialBinding } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Every bytea column named like an envelope in a crove_ schema, by name: a new store of that shape is named here on purpose, in a reviewed change. It does
// not find a sealed value under another name or type; the review of a new table and the RLS matrix (MACHINERY lists the definer-only tables, whose
// grants it proves) are the other half.
// ludy_ads.ad_token_seal is the copy a closed ads connection keeps for at most seven days, to revoke the permissions at the platform (#2296, ADR-0025's
// amendment of 2026-11-03): its behaviour is pinned by invariant/ads-token-seal.db.test.ts and ads-token-seal-source.test.ts, which replaced the dated
// allowance the step before it carried.
const SEALED_STORES = [
  'ludy_ads.ad_token_seal.envelope',
  // #13108 (Wave J1, graduated from Step 0 #13117): CredentialBroker-sealed API access token envelope per outbound Ad Conversions API destination (definer-only MACHINERY table; pinned in ads-conversions.db.test.ts).
  'ludy_ads.conversion_destination_secret.envelope',
  // #9548 (graduated from Step 0 #9557): CredentialBroker-sealed CRM BYO enrichment connector API keys (definer-only table; pinned in enrichment-connectors.db.test.ts).
  'ludy_crm.enrichment_connector_secret.envelope',
  // #13111 (Wave J4, graduated from Step 0 #13118): CredentialBroker-sealed Gmail and Microsoft 365 OAuth tokens per sales rep mailbox connection (definer-only MACHINERY table; pinned in rep-mailbox-oauth.db.test.ts).
  'ludy_crm.rep_mailbox_credential.envelope',
  'ludy_email.dkim_key.envelope',
  // #11940 (graduated from Step 0 #11996): CredentialBroker-sealed per-org BYO email provider outbound & webhook secrets (definer-only MACHINERY table; pinned in email-provider-account.db.test.ts).
  'ludy_email.provider_account_secret.envelope',
  'ludy_hr.chat_channel_target.envelope',
  'ludy_kernel.calendar_credential.envelope',
  'ludy_kernel.credential.envelope',
  // #11758 (graduated from Step 0 #11796): CredentialBroker-sealed external Remote MCP server tokens (definer-only MACHINERY table; pinned in external-mcp-connectors.db.test.ts).
  'ludy_kernel.external_mcp_server_secret.envelope',
  'ludy_kernel.meeting_platform_credential.envelope',
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495, ADR-0071): CredentialBroker-sealed 2048-bit RSA DKIM private key per hosted custom domain (definer-only MACHINERY table; pinned in mail-hosted-domains.db.test.ts).
  'ludy_mail.hosted_dkim_key.envelope',
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404, ADR-0071): CredentialBroker-sealed Gmail/Microsoft OAuth and IMAP/SMTP credentials per mailbox (definer-only MACHINERY table; pinned in mail-credentials.db.test.ts).
  'ludy_mail.mailbox_credential.envelope',
  'ludy_meetings.chat_channel_target.envelope',
  'ludy_social.chat_alert_target.envelope',
  // #9894 (graduated from Step 0 #10002): CredentialBroker-sealed BYO social listening webhook signing secrets (definer-only table; pinned in social-listening-webhook.db.test.ts).
  'ludy_social.listening_source_secret.envelope',
];
// Stores that are allowed until a date, each with the issue and the reason. The test accepts the store being absent (the table lands in a later change) or
// present, and fails on the day after `expires` (yyyy-mm-dd), so the allowance is replaced by pinned tests or removed before then.
const SEALED_ALLOWANCES: Readonly<Record<string, { issue: string; expires: string; reason: string }>> = {
  // #13414 (Ludy Mail Slice 1, graduated from Step 0 #13404): ludy_mail.mailbox_credential.envelope graduated to SEALED_STORES above.
  // #13551 (Ludy Mail Phase 2 Slice 5b, graduated from Step 0b #13495): ludy_mail.hosted_dkim_key.envelope graduated to SEALED_STORES above.
};

suite('channel credentials on PostgreSQL (ADR-0025)', () => {
  const dbName = `ludy_test_channels_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let appDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'channel-test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(name: string) {
    return upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@channels.test`, name: null });
  }

  async function orgWith(roles: Array<'admin' | 'member' | 'viewer'>) {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const others: string[] = [];
    for (const role of roles) {
      const id = await person(role);
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role]));
      others.push(id);
    }
    return { orgId, owner, others };
  }

  function connectInput(orgId: string, secret: string, account = `acct-${randomUUID().slice(0, 8)}`, binding?: Partial<CredentialBinding>): ChannelConnectInput {
    const sealed = vault.seal(secret, { orgId, provider: 'sandbox', externalAccountId: account, ...binding });
    return {
      provider: 'sandbox',
      externalAccountId: account,
      displayName: 'Trang thử nghiệm',
      scopes: ['publish'],
      expiresAt: null,
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    };
  }

  // Runs SQL as ludy_app in a member's context, the way the runtime enters it, skipping the commands.
  async function asMemberSql<T extends pg.QueryResultRow>(userId: string, orgId: string, text: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    u.password = 'test-app-pw';
    const client = createDbClient({ connectionString: u.toString() }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  // Runs and commits SQL as ludy_worker in the system context of an org, as a provider job would.
  async function asWorkerSql<T extends pg.QueryResultRow = pg.QueryResultRow>(orgId: string, text: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    u.password = 'test-worker-pw';
    const client = createDbClient({ connectionString: u.toString() }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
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

  const connect = (orgId: string, userId: string, input: ChannelConnectInput) =>
    api.execute<{ connectionId: string; reconnected: boolean }>('kernel.channel.connect', input, { actor: asUser(userId), orgId });
  const sealedOf = (orgId: string, connectionId: string) => worker.query<SealedChannelCredential>('kernel.channel.credential', { connectionId }, { actor: system, orgId });
  const openFor = (orgId: string, s: SealedChannelCredential) =>
    vault.open({ keyId: s.keyId, envelope: Buffer.from(s.envelope, 'base64') }, { orgId, provider: s.provider, externalAccountId: s.externalAccountId });

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(user) : user;
      u.password = password;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: url('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: url('ludy_worker', 'test-worker-pw'), max: 4 }, dbIds);
    appDb = createDb(appPool);
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(defs);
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

  it('stores only the sealed envelope, which the worker opens for the bound org and account', async () => {
    const { orgId, owner } = await orgWith([]);
    const secret = `tok_${randomBytes(24).toString('hex')}`;
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, secret));
    const stored = await admin((c) => c.query<{ envelope: Buffer }>('SELECT envelope FROM ludy_kernel.credential WHERE connection_id = $1', [connectionId]));
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.envelope.includes(Buffer.from(secret))).toBe(false);
    expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe(secret);
  });

  it('gives no Crove role direct access to the credential table', async () => {
    const { rows } = await admin((c) =>
      c.query<{ role: string; op: string }>(
        `SELECT r AS role, p AS op FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']) r,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
         WHERE has_table_privilege(r, 'ludy_kernel.credential', p)`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it('names every table with an envelope column, and accepts a dated allowance for one that may outlive a disconnect', async () => {
    const { rows } = await admin((c) =>
      c.query<{ col: string }>(
        `SELECT n.nspname || '.' || c.relname || '.' || a.attname AS col
         FROM pg_catalog.pg_attribute a
         JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p') AND (n.nspname LIKE 'crove\\_%' OR n.nspname LIKE 'ludy\\_%') AND a.attnum > 0 AND NOT a.attisdropped
           AND a.atttypid = 'bytea'::regtype AND a.attname ~* 'envelope'
         ORDER BY 1`,
      ),
    );
    const today = new Date().toISOString().slice(0, 10);
    const found = rows.map((r) => r.col);
    for (const [column, { issue, expires, reason }] of Object.entries(SEALED_ALLOWANCES)) {
      expect(issue, column).toMatch(/^#\d+$/);
      expect(reason.length, column).toBeGreaterThan(20);
      expect(expires, column).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // Whether the store exists is the table's, not the column's: a table that is not there holds nothing, and the change that removes or extends the
      // allowance can then still pass this file. Where the table exists, its column must be the bytea envelope the scan finds (a text column of base64
      // under the same name would escape the scan, and the allowance would never expire), and the allowance must not have run out.
      const [schema, table] = column.split('.') as [string, string];
      const exists = (await admin((c) => c.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [`${schema}.${table}`]))).rows[0]?.ok === true;
      if (exists) {
        expect(found, `${schema}.${table} exists, so it must have the bytea envelope column ${column} that this allowance names`).toContain(column);
        expect(today <= expires, `the allowance of ${column} expired on ${expires} (${issue}): pin the behaviour in tests and remove it, or extend it by an owner decision`).toBe(true);
      }
    }
    // Nothing but the named stores and an allowed one that exists; an allowed one that does not exist yet is accepted.
    expect(found.filter((col) => !SEALED_STORES.includes(col) && !Object.hasOwn(SEALED_ALLOWANCES, col))).toEqual([]);
    expect(SEALED_STORES.filter((col) => !found.includes(col))).toEqual([]);
  });

  it('lets no Crove role touch an allowed sealed copy, where it exists', async () => {
    for (const column of Object.keys(SEALED_ALLOWANCES)) {
      const [schema, table] = column.split('.') as [string, string];
      const exists = await admin((c) => c.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [`${schema}.${table}`]));
      if (!exists.rows[0]?.ok) continue;
      const { rows } = await admin((c) =>
        c.query<{ role: string; op: string }>(
          `SELECT r AS role, p AS op FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader']) r,
                  unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
           WHERE has_table_privilege(r, $1::regclass, p) OR (p IN ('SELECT', 'INSERT', 'UPDATE') AND has_any_column_privilege(r, $1::regclass, p))`,
          [`${schema}.${table}`],
        ),
      );
      expect(rows, column).toEqual([]);
    }
  });

  it('lets only the worker read a credential out (EXECUTE matrix)', async () => {
    const { rows } = await admin((c) =>
      c.query<{ fn: string; role: string; can: boolean }>(
        `SELECT f AS fn, r AS role, has_function_privilege(r, f, 'EXECUTE') AS can
         FROM unnest(ARRAY['ludy_kernel.credential_get(uuid)', 'ludy_kernel.credential_put(uuid, text, bytea)', 'ludy_kernel.credential_drop(uuid)']) f,
              unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']) r
         ORDER BY 1, 2`,
      ),
    );
    const allowed = rows.filter((r) => r.can).map((r) => `${r.fn} ${r.role}`);
    expect(allowed).toEqual([
      'ludy_kernel.credential_drop(uuid) ludy_app',
      'ludy_kernel.credential_drop(uuid) ludy_worker',
      'ludy_kernel.credential_get(uuid) ludy_worker',
      'ludy_kernel.credential_put(uuid, text, bytea) ludy_app',
      'ludy_kernel.credential_put(uuid, text, bytea) ludy_worker',
    ]);
  });

  it('refuses the API runtime and a user context when they ask for a credential', async () => {
    const { orgId, owner } = await orgWith([]);
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, 'secret-a'));
    // The query is system-only, and the API's login role may neither enter system context nor run credential_get.
    await expect(api.query('kernel.channel.credential', { connectionId }, { actor: asUser(owner), orgId })).rejects.toMatchObject({ status: 403 });
    await expect(api.query('kernel.channel.credential', { connectionId }, { actor: system, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      admin(async (c) => (await c.query<{ can: boolean }>("SELECT has_function_privilege('ludy_app', 'ludy_kernel.enter_system_context(uuid)', 'EXECUTE') AS can")).rows[0]?.can),
    ).resolves.toBe(false);
    // A worker connection in a user context (not system) is refused by the definer itself.
    await expect(worker.query('kernel.channel.credential', { connectionId }, { actor: asUser(owner), orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('never hands one org another org’s credential', async () => {
    const a = await orgWith([]);
    const b = await orgWith([]);
    const { connectionId } = await connect(a.orgId, a.owner, connectInput(a.orgId, 'secret-of-a'));
    await expect(sealedOf(b.orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_FOUND' });
  });

  it('refuses an envelope sealed for another org or account, even when stored', async () => {
    const a = await orgWith([]);
    const b = await orgWith([]);
    const account = `acct-${randomUUID().slice(0, 8)}`;
    // Sealed for org B, stored by org A for the same account: it stores, but never opens for org A.
    const { connectionId } = await connect(a.orgId, a.owner, connectInput(a.orgId, 'replayed', account, { orgId: b.orgId }));
    const sealed = await sealedOf(a.orgId, connectionId);
    expect(() => openFor(a.orgId, sealed)).toThrow(/does not open/);
    // A correctly bound envelope opens only for its own account.
    const own = await connect(a.orgId, a.owner, connectInput(a.orgId, 'bound', account));
    expect(own.connectionId).toBe(connectionId);
    const rebound = await sealedOf(a.orgId, connectionId);
    expect(openFor(a.orgId, rebound)).toBe('bound');
    expect(() => openFor(a.orgId, { ...rebound, externalAccountId: 'other-account' })).toThrow(/does not open/);
    expect(() => openFor(b.orgId, rebound)).toThrow(/does not open/);
  });

  it('lets only owners and admins connect and disconnect, through the commands and the definers', async () => {
    const { orgId, owner, others } = await orgWith(['admin', 'member', 'viewer']);
    const [adminUser, member, viewer] = others as [string, string, string];
    await expect(connect(orgId, adminUser, connectInput(orgId, 'by-admin'))).resolves.toMatchObject({ reconnected: false });
    for (const who of [member, viewer]) {
      await expect(connect(orgId, who, connectInput(orgId, 'by-member'))).rejects.toMatchObject({ status: 403 });
    }
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, 'by-owner'));
    await expect(api.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(member), orgId })).rejects.toMatchObject({ status: 403 });
    // A member or viewer who skips the commands and calls the definers in their own context is refused by the database.
    for (const who of [member, viewer]) {
      await expect(asMemberSql(who, orgId, 'SELECT ludy_kernel.credential_put($1::uuid, $2, $3::bytea)', [connectionId, 'k', Buffer.from([1])])).rejects.toThrow(
        'CREDENTIAL_FORBIDDEN',
      );
      await expect(asMemberSql(who, orgId, 'SELECT ludy_kernel.credential_drop($1::uuid)', [connectionId])).rejects.toThrow('CREDENTIAL_FORBIDDEN');
    }
    // An owner in their own context may (rolled back here), so the refusal above is about the role.
    await expect(asMemberSql(owner, orgId, 'SELECT ludy_kernel.credential_drop($1::uuid)', [connectionId])).resolves.toBeDefined();
    // Not even the owner reads a credential out through the API's login role.
    await expect(asMemberSql(owner, orgId, 'SELECT * FROM ludy_kernel.credential_get($1::uuid)', [connectionId])).rejects.toThrow(/permission denied/);
    // credential_put refuses a connection of another org: org A's owner cannot seal into org B's connection.
    const other = await orgWith([]);
    const foreign = await connect(other.orgId, other.owner, connectInput(other.orgId, 'b-token'));
    await expect(asMemberSql(owner, orgId, 'SELECT ludy_kernel.credential_put($1::uuid, $2, $3::bytea)', [foreign.connectionId, 'k', Buffer.from([1])])).rejects.toThrow(
      'CHANNEL_NOT_FOUND',
    );
  });

  it('reconnecting an account keeps its connection and replaces its token', async () => {
    const { orgId, owner } = await orgWith([]);
    const account = `acct-${randomUUID().slice(0, 8)}`;
    const first = await connect(orgId, owner, connectInput(orgId, 'old-token', account));
    const again = await connect(orgId, owner, connectInput(orgId, 'new-token', account));
    expect(again).toEqual({ connectionId: first.connectionId, reconnected: true });
    expect(openFor(orgId, await sealedOf(orgId, first.connectionId))).toBe('new-token');
  });

  it('stops handing out a credential once the member who connected it leaves, is demoted or is disabled', async () => {
    const { orgId, others } = await orgWith(['admin', 'admin', 'admin']);
    const [leaves, demoted, disabled] = others as [string, string, string];
    const conns: Record<string, string> = {};
    for (const who of [leaves, demoted, disabled]) conns[who] = (await connect(orgId, who, connectInput(orgId, `token-${who}`))).connectionId;
    for (const who of [leaves, demoted, disabled]) expect(openFor(orgId, await sealedOf(orgId, conns[who] as string))).toBe(`token-${who}`);
    await admin(async (c) => {
      await c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, leaves]);
      await c.query("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, demoted]);
      await c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [disabled]);
    });
    for (const who of [leaves, demoted, disabled]) {
      await expect(sealedOf(orgId, conns[who] as string)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
    }
  });

  it('enforces oauth_hub_grantor_id liveness in credential_get and channel_connector_gone (#13729)', async () => {
    const goneOf = async (orgId: string, connectionId: string): Promise<boolean> => {
      const res = await asWorkerSql<{ gone: boolean }>(orgId, 'SELECT ludy_kernel.channel_connector_gone($1::uuid) AS gone', [connectionId]);
      return res.rows[0]?.gone === true;
    };
    const fbInput = (orgId: string, secret: string, account: string, hubConnectionId: string, requireActiveHubGrant = false): ChannelConnectInput => {
      const sealed = vault.seal(secret, { orgId, provider: 'facebook_page', externalAccountId: account });
      return {
        provider: 'facebook_page',
        externalAccountId: account,
        displayName: 'FB Hub Page',
        scopes: ['pages_show_list', 'pages_manage_posts'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
        oauthHub: { slug: 'facebook-page', connectionId: hubConnectionId },
        ...(requireActiveHubGrant ? { requireActiveHubGrant: true } : {}),
      };
    };

    // 1. Disabling, demoting, or removing oauth_hub_grantor_id after adminB reconnects fails closed
    //    in both credential_get and channel_connector_gone, while active grantor + active adminB succeeds.
    for (const loss of ['disable', 'demote', 'remove'] as const) {
      const { orgId, owner, others } = await orgWith(['admin']);
      const [adminB] = others as [string];
      // Keep a second active owner so demoting/removing `owner` satisfies the tenant_member_keeps_owner backstop.
      const backupOwner = await person('owner-backup');
      await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')", [orgId, backupOwner]));
      const account = `fb-${loss}-${randomUUID().slice(0, 8)}`;
      const hubConnectionId = randomUUID();
      const { connectionId } = await connect(orgId, owner, fbInput(orgId, `tok-owner-${loss}`, account, hubConnectionId));
      // adminB reconnects the existing Page through the active Hub grant: connected_by becomes adminB,
      // while oauth_hub_grantor_id remains owner.
      const reconnected = await connect(orgId, adminB, fbInput(orgId, `tok-admin-${loss}`, account, hubConnectionId, true));
      expect(reconnected).toEqual({ connectionId, reconnected: true });
      const row = await admin((c) =>
        c.query<{ connected_by: string; oauth_hub_grantor_id: string | null }>(
          'SELECT connected_by, oauth_hub_grantor_id FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
          [orgId, connectionId],
        ),
      );
      expect(row.rows[0]).toEqual({ connected_by: adminB, oauth_hub_grantor_id: owner });

      // Both active: credential_get opens and channel_connector_gone is false.
      expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe(`tok-admin-${loss}`);
      expect(await goneOf(orgId, connectionId)).toBe(false);

      // Grantor loses standing while adminB stays active admin: both must fail closed.
      await admin(async (c) => {
        if (loss === 'disable') {
          await c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [owner]);
        } else if (loss === 'demote') {
          await c.query("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, owner]);
        } else {
          await c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, owner]);
        }
      });
      await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      expect(await goneOf(orgId, connectionId)).toBe(true);
    }

    // 2. Active grantor does NOT override a lost connected_by (both must stay live).
    {
      const { orgId, owner, others } = await orgWith(['admin']);
      const [adminB] = others as [string];
      const account = `fb-conn-lost-${randomUUID().slice(0, 8)}`;
      const hubConnectionId = randomUUID();
      const { connectionId } = await connect(orgId, owner, fbInput(orgId, 'tok-owner', account, hubConnectionId));
      await connect(orgId, adminB, fbInput(orgId, 'tok-admin', account, hubConnectionId, true));
      await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [adminB]));
      await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      expect(await goneOf(orgId, connectionId)).toBe(true);
    }

    // 3. Same user as connected_by and oauth_hub_grantor_id works while active and fails closed when disabled.
    {
      const { orgId, owner } = await orgWith([]);
      const account = `fb-same-${randomUUID().slice(0, 8)}`;
      const { connectionId } = await connect(orgId, owner, fbInput(orgId, 'tok-same', account, randomUUID()));
      expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe('tok-same');
      expect(await goneOf(orgId, connectionId)).toBe(false);
      await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [owner]));
      await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      expect(await goneOf(orgId, connectionId)).toBe(true);
    }

    // 4. Legacy rows (oauth_hub_grantor_id IS NULL) continue checking connected_by only.
    {
      const { orgId, others } = await orgWith(['admin']);
      const [legacyAdmin] = others as [string];
      const { connectionId } = await connect(orgId, legacyAdmin, connectInput(orgId, 'tok-legacy'));
      const legacyRow = await admin((c) =>
        c.query<{ oauth_hub_grantor_id: string | null }>(
          'SELECT oauth_hub_grantor_id FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
          [orgId, connectionId],
        ),
      );
      expect(legacyRow.rows[0]?.oauth_hub_grantor_id).toBeNull();
      expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe('tok-legacy');
      expect(await goneOf(orgId, connectionId)).toBe(false);
      await admin((c) => c.query("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [orgId, legacyAdmin]));
      await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      expect(await goneOf(orgId, connectionId)).toBe(true);
    }

    // 5. Ads write providers enforce owner-only on oauth_hub_grantor_id as well (defense in depth),
    //    even if an out-of-band row carries an active admin grantor next to an active owner connected_by.
    {
      const { orgId, owner, others } = await orgWith(['admin']);
      const [adminGrantor] = others as [string];
      const secondOwner = await person('owner-ads-grantor');
      await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')", [orgId, secondOwner]));
      const adAccount = `sbx-ads-${randomUUID().slice(0, 8)}`;
      const sealedAds = vault.seal('tok-ads-write', { orgId, provider: 'sandboxwrite_ads', externalAccountId: adAccount });
      const { connectionId } = await api.execute<{ connectionId: string; reconnected: boolean }>(
        'kernel.channel.connect',
        {
          provider: 'sandboxwrite_ads',
          externalAccountId: adAccount,
          displayName: 'Ads Write Grantor Check',
          scopes: ['ads_management'],
          expiresAt: null,
          credential: { keyId: sealedAds.keyId, envelope: sealedAds.envelope.toString('base64') },
        },
        { actor: asUser(owner), orgId },
      );
      // Active second owner grantor is still accepted for Ads write.
      await admin((c) =>
        c.query('UPDATE ludy_kernel.channel_connection SET oauth_hub_grantor_id = $3 WHERE org_id = $1 AND id = $2', [
          orgId,
          connectionId,
          secondOwner,
        ]),
      );
      expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe('tok-ads-write');
      expect(await goneOf(orgId, connectionId)).toBe(false);
      // Active admin (non-owner) grantor fails closed in both credential_get and channel_connector_gone (active and expired).
      await admin((c) =>
        c.query('UPDATE ludy_kernel.channel_connection SET oauth_hub_grantor_id = $3 WHERE org_id = $1 AND id = $2', [
          orgId,
          connectionId,
          adminGrantor,
        ]),
      );
      await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_OWNER_LEFT' });
      expect(await goneOf(orgId, connectionId)).toBe(true);
      await admin((c) => c.query("UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2", [orgId, connectionId]));
      expect(await goneOf(orgId, connectionId)).toBe(true);
    }
  });

  it('lets the worker reseal a token (the refresh path), never into a revoked connection', async () => {
    const { orgId, owner } = await orgWith([]);
    const account = `acct-${randomUUID().slice(0, 8)}`;
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, 'before-refresh', account));
    const refreshed = vault.seal('after-refresh', { orgId, provider: 'sandbox', externalAccountId: account });
    await asWorkerSql(orgId, 'SELECT ludy_kernel.credential_put($1::uuid, $2, $3::bytea)', [connectionId, refreshed.keyId, refreshed.envelope]);
    expect(openFor(orgId, await sealedOf(orgId, connectionId))).toBe('after-refresh');
    await api.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(owner), orgId });
    await expect(asMemberSql(owner, orgId, 'SELECT ludy_kernel.credential_put($1::uuid, $2, $3::bytea)', [connectionId, 'k', Buffer.from([1])])).rejects.toThrow(
      'CHANNEL_NOT_FOUND',
    );
  });

  it('refuses to disconnect another org’s connection', async () => {
    const a = await orgWith([]);
    const b = await orgWith([]);
    const { connectionId } = await connect(a.orgId, a.owner, connectInput(a.orgId, 'a-token'));
    await expect(api.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(b.owner), orgId: b.orgId })).rejects.toMatchObject({
      code: 'CHANNEL_NOT_FOUND',
    });
    expect(openFor(a.orgId, await sealedOf(a.orgId, connectionId))).toBe('a-token');
  });

  it('turns two connects of one new account at once into a connect and a reconnect', async () => {
    const { orgId, owner } = await orgWith([]);
    const account = `acct-${randomUUID().slice(0, 8)}`;
    const results = await Promise.all([connect(orgId, owner, connectInput(orgId, 'one', account)), connect(orgId, owner, connectInput(orgId, 'two', account))]);
    expect(new Set(results.map((r) => r.connectionId)).size).toBe(1);
    expect(results.map((r) => r.reconnected).sort()).toEqual([false, true]);
  });

  it('forgets the token on disconnect and keeps the connection as history', async () => {
    const { orgId, owner } = await orgWith([]);
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, 'to-forget'));
    await api.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(owner), orgId });
    const left = await admin((c) => c.query('SELECT 1 FROM ludy_kernel.credential WHERE connection_id = $1', [connectionId]));
    expect(left.rowCount).toBe(0);
    await expect(sealedOf(orgId, connectionId)).rejects.toMatchObject({ code: 'CHANNEL_NOT_ACTIVE' });
    const listed = await api.query<Array<{ id: string; status: string }>>('kernel.channel.list', { includeRevoked: true }, { actor: asUser(owner), orgId });
    expect(listed.find((c) => c.id === connectionId)?.status).toBe('revoked');
    // Reconnecting the same account after a disconnect makes a new connection; the revoked one stays history.
    const account = listed.find((c) => c.id === connectionId) as unknown as { externalAccountId: string };
    const fresh = await connect(orgId, owner, connectInput(orgId, 'fresh', account.externalAccountId));
    expect(fresh.connectionId).not.toBe(connectionId);
  });

  it('puts no token in audit rows, events, idempotency records or answers', async () => {
    const { orgId, owner } = await orgWith([]);
    const secret = `leak_${randomBytes(24).toString('hex')}`;
    const { connectionId } = await connect(orgId, owner, connectInput(orgId, secret));
    await api.execute('kernel.channel.disconnect', { connectionId }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const listed = await api.query('kernel.channel.list', { includeRevoked: true }, { actor: asUser(owner), orgId });
    expect(JSON.stringify(listed)).not.toContain(secret);
    const dump = await admin(async (c) => {
      const parts: string[] = [];
      for (const q of [
        'SELECT detail::text AS t FROM ludy_kernel.audit_event WHERE org_id = $1',
        'SELECT payload::text AS t FROM ludy_kernel.outbox_event WHERE org_id = $1',
        'SELECT coalesce(response::text, \'\') AS t FROM ludy_kernel.idempotency_key WHERE org_id = $1',
        'SELECT row_to_json(c)::text AS t FROM ludy_kernel.channel_connection c WHERE org_id = $1',
      ]) {
        const { rows } = await c.query<{ t: string }>(q, [orgId]);
        parts.push(...rows.map((r) => r.t));
      }
      return parts.join('\n');
    });
    expect(dump.length).toBeGreaterThan(0);
    expect(dump).not.toContain(secret);
  });
});
