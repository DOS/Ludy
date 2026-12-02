// SPDX-License-Identifier: AGPL-3.0-only
// Security properties of outside calendar connections (#2123, part of #1374) on a real PostgreSQL 17:
// - tokens are stored only sealed, under a key the database never sees, bound to (org, provider, account);
// - no Crove role reads ludy_kernel.calendar_credential directly; only the worker opens a credential, in the system
//   context of its org, and for an active connection only while the member who owns it is still in the org and not
//   disabled. One deliberate exception (#2144): the credential of a DISCONNECTING connection is handed to the worker
//   whatever became of its member, because the revoke at the provider is the only use it has there; as for any
//   credential only the worker login holds EXECUTE on the definer and no tenant role reads the table (the grants and
//   the definer's system-context guard on active and disconnecting rows, including worker logins in agent contexts, are
//   what this file proves; #2154), and an expired connection has none;
// - the API login cannot open a credential, whatever actor its runtime claims to be;
// - only the member who owns a connection seals into it or drops its credential, also when calling the definers
//   directly, and never across orgs;
// - a connect attempt is single use, bound to the member, the org and a calendar provider, and refused to a viewer;
// - no token reaches an audit row, an event or a query answer.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). Set
// CROVE_TEST_ADMIN_URL to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type SealedCalendarCredential } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET = JSON.stringify({ accessToken: 'ya29.calendar-access-secret', refreshToken: '1//calendar-refresh-secret' });

suite('calendar credentials on PostgreSQL (#2123)', () => {
  const dbName = `ludy_test_calendar_cred_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;
  let appDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const system = { type: 'system' as const, component: 'calendar-cred-test' };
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

  const person = (name: string) => upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@calcred.test`, name: null });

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

  async function connect(orgId: string, userId: string, secret = SECRET, account = `acct-${randomUUID().slice(0, 8)}@gmail.test`) {
    const sealed = vault.seal(secret, { orgId, provider: 'calendar:google', externalAccountId: account });
    const done = await api.execute<{ connectionId: string }>(
      'kernel.calendar.connect',
      {
        provider: 'google',
        externalAccount: account,
        displayName: account,
        scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(userId), orgId },
    );
    return { connectionId: done.connectionId, account };
  }

  // Runs SQL as ludy_app in a member's context, the way the runtime enters it, skipping the commands.
  async function asMemberSql<T extends pg.QueryResultRow>(userId: string, orgId: string, text: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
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

  // Runs SQL as ludy_worker in the system context of an org, as a sync would.
  async function asWorkerSql<T extends pg.QueryResultRow>(orgId: string, text: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    const client = createDbClient({ connectionString: urlFor('ludy_worker', 'test-worker-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  // Runs SQL as ludy_worker in a live agent's context of an org (ctx_actor_type() = 'agent', not 'system').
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
      await client.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgId, agentId, runId]);
      return await client.query<T>(text, values);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }

  const sealedOf = (orgId: string, connectionId: string) => worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId });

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
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    };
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

  it('stores only the sealed envelope, bound to org, provider and account, and no token anywhere else', async () => {
    const { orgId, others } = await orgWith(['member']);
    const c = await connect(orgId, others[0] as string);
    const row = await admin((cl) => cl.query<{ envelope: Buffer }>('SELECT envelope FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [orgId, c.connectionId]));
    const stored = row.rows[0]?.envelope.toString('utf8') ?? '';
    expect(stored).not.toContain('calendar-access-secret');
    expect(stored).not.toContain('calendar-refresh-secret');
    const sealed = await sealedOf(orgId, c.connectionId);
    const open = (binding: { orgId: string; provider: string; externalAccountId: string }) => vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
    expect(open({ orgId, provider: 'calendar:google', externalAccountId: c.account })).toBe(SECRET);
    expect(() => open({ orgId: randomUUID(), provider: 'calendar:google', externalAccountId: c.account })).toThrow();
    expect(() => open({ orgId, provider: 'calendar:microsoft', externalAccountId: c.account })).toThrow();
    expect(() => open({ orgId, provider: 'calendar:google', externalAccountId: 'other@gmail.test' })).toThrow();
    // Not in the audit trail, the outbox or the connection row either.
    const audit = await admin((cl) => cl.query<{ text: string }>('SELECT detail::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1', [orgId]));
    const events = await admin((cl) => cl.query<{ text: string }>('SELECT payload::text AS text FROM ludy_kernel.outbox_event WHERE org_id = $1', [orgId]));
    const connection = await admin((cl) => cl.query<{ text: string }>('SELECT row_to_json(c)::text AS text FROM ludy_kernel.calendar_connection c WHERE org_id = $1', [orgId]));
    for (const found of [...audit.rows, ...events.rows, ...connection.rows]) expect(found.text).not.toMatch(/calendar-access-secret|calendar-refresh-secret|envelope/);
  });

  it('lets no Crove login role touch the credential table, and only the right logins execute each definer', async () => {
    const roles = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant'];
    const grants = await admin((cl) =>
      cl.query<{ role: string; privilege: string }>(
        `SELECT r AS role, p AS privilege FROM unnest($1::text[]) r CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
         WHERE has_table_privilege(r, 'ludy_kernel.calendar_credential', p)`,
        [roles],
      ),
    );
    expect(grants.rows).toEqual([]);
    const execute = await admin((cl) =>
      cl.query<{ fn: string; role: string }>(
        `SELECT f AS fn, r AS role FROM unnest(ARRAY[
            'ludy_kernel.calendar_credential_get(uuid)', 'ludy_kernel.calendar_credential_put(uuid, text, bytea)', 'ludy_kernel.calendar_credential_drop(uuid)',
            'ludy_kernel.calendar_oauth_begin(text, text, text, integer)', 'ludy_kernel.calendar_oauth_consume(text, text)', 'ludy_kernel.calendar_sync_due(uuid, uuid, integer)']) f,
          unnest($1::text[]) r WHERE has_function_privilege(r, f, 'EXECUTE') ORDER BY 1, 2`,
        [roles],
      ),
    );
    expect(execute.rows.map((r) => `${r.fn} ${r.role}`)).toEqual([
      'ludy_kernel.calendar_credential_drop(uuid) ludy_app',
      'ludy_kernel.calendar_credential_drop(uuid) ludy_worker',
      'ludy_kernel.calendar_credential_get(uuid) ludy_worker',
      'ludy_kernel.calendar_credential_put(uuid, text, bytea) ludy_app',
      'ludy_kernel.calendar_credential_put(uuid, text, bytea) ludy_worker',
      'ludy_kernel.calendar_oauth_begin(text, text, text, integer) ludy_app',
      'ludy_kernel.calendar_oauth_consume(text, text) ludy_app',
      'ludy_kernel.calendar_sync_due(uuid, uuid, integer) ludy_worker',
    ]);
  });

  it('refuses the API login every way of opening a credential, whatever actor its runtime claims', async () => {
    const { orgId, others } = await orgWith(['member']);
    const c = await connect(orgId, others[0] as string);
    // The runtime on the API login, as a system actor: the system context is the worker's alone.
    await expect(api.query('kernel.calendar.credential', { connectionId: c.connectionId }, { actor: system, orgId })).rejects.toBeDefined();
    // The definer directly, in the owner's own member context.
    await expect(asMemberSql(others[0] as string, orgId, 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [c.connectionId])).rejects.toThrow(/permission denied/);
    // The table directly.
    await expect(asMemberSql(others[0] as string, orgId, 'SELECT envelope FROM ludy_kernel.calendar_credential', [])).rejects.toThrow(/permission denied/);
    // The worker opens it only in the system context of the connection's own org.
    await expect(asWorkerSql(randomUUID(), 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [c.connectionId])).rejects.toThrow();
    const other = await orgWith([]);
    await expect(asWorkerSql(other.orgId, 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [c.connectionId])).rejects.toThrow('CALENDAR_NOT_FOUND');
    expect((await asWorkerSql(orgId, 'SELECT key_id FROM ludy_kernel.calendar_credential_get($1::uuid)', [c.connectionId])).rowCount).toBe(1);
  });

  it('opens a credential only while its member is still in the org and not disabled', async () => {
    const { orgId, others } = await orgWith(['member', 'member']);
    const gone = await connect(orgId, others[0] as string);
    const disabled = await connect(orgId, others[1] as string);
    await admin((cl) => cl.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, others[0]]));
    await expect(sealedOf(orgId, gone.connectionId)).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
    await admin((cl) => cl.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [others[1]]));
    await expect(sealedOf(orgId, disabled.connectionId)).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
    // Demoted to viewer: a viewer has no calendar of their own to sync.
    const demoted = await orgWith(['member']);
    const kept = await connect(demoted.orgId, demoted.others[0] as string);
    await admin((cl) => cl.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [demoted.orgId, demoted.others[0]]));
    await expect(sealedOf(demoted.orgId, kept.connectionId)).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
  });

  it('hands the credential of a disconnecting connection to the worker alone, whatever became of its member, and never to the API login or a tenant role', async () => {
    const { orgId, others } = await orgWith(['member', 'member', 'member', 'member', 'member']);
    const [left, demoted, expired, active, disabled] = others as [string, string, string, string, string];
    const a = await connect(orgId, left);
    const b = await connect(orgId, demoted);
    const c = await connect(orgId, expired);
    const d = await connect(orgId, active);
    const e = await connect(orgId, disabled);
    const disconnect = (user: string, connectionId: string) => api.execute('kernel.calendar.disconnect', { connectionId }, { actor: asUser(user), orgId });
    await disconnect(left, a.connectionId);
    await disconnect(demoted, b.connectionId);
    await disconnect(disabled, e.connectionId);
    await admin((cl) => cl.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [disabled]));
    await worker.execute('kernel.calendar.mark_failed', { connectionId: c.connectionId, status: 'expired', reason: 'refused (invalid_grant)' }, { actor: system, orgId });
    await admin((cl) => cl.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = ANY ($2::uuid[])', [orgId, [left, active]]));
    await admin((cl) => cl.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, demoted]));
    // The exception: all three (left, demoted to viewer, disabled) still open for the worker, under their own binding only.
    for (const c2 of [a, b, e]) {
      const sealed = await sealedOf(orgId, c2.connectionId);
      expect(JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: 'calendar:google', externalAccountId: c2.account }))).toMatchObject({ refreshToken: '1//calendar-refresh-secret' });
    }
    // Never to the API login, as any actor; never to a tenant role; not across orgs; not once expired.
    await expect(api.query('kernel.calendar.credential', { connectionId: a.connectionId }, { actor: system, orgId })).rejects.toBeDefined();
    await expect(asMemberSql(demoted, orgId, 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [b.connectionId])).rejects.toThrow(/permission denied/);
    await expect(asMemberSql(demoted, orgId, 'SELECT envelope FROM ludy_kernel.calendar_credential', [])).rejects.toThrow(/permission denied/);
    const other = await orgWith([]);
    await expect(asWorkerSql(other.orgId, 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [a.connectionId])).rejects.toThrow('CALENDAR_NOT_FOUND');
    await expect(sealedOf(orgId, c.connectionId)).rejects.toMatchObject({ code: 'CALENDAR_NOT_ACTIVE' });
    // The exception is for disconnecting rows only: an active connection of a member who left still refuses.
    await expect(sealedOf(orgId, d.connectionId)).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
  });

  it('refuses ludy_worker in an agent context with NO_CONTEXT on active and disconnecting connections (#2154)', async () => {
    const { orgId, owner, others } = await orgWith(['member', 'member']);
    const [stayed, left] = others as [string, string];
    const active = await connect(orgId, stayed);
    const discStayed = await connect(orgId, stayed);
    const discLeft = await connect(orgId, left);
    await api.execute('kernel.calendar.disconnect', { connectionId: discStayed.connectionId }, { actor: asUser(stayed), orgId });
    await api.execute('kernel.calendar.disconnect', { connectionId: discLeft.connectionId }, { actor: asUser(left), orgId });
    await admin((cl) => cl.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, left]));

    // Seed a live org-chart agent and run so enter_agent_context admits ludy_worker as ctx_actor_type() = 'agent'.
    const { agentId, positionId } = await api.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await api.execute('kernel.task.create', { title: 'Calendar guard check', assigneePositionId: positionId }, { actor: asUser(owner), orgId });
    const started = await worker.execute<{ runId: string | null }>('kernel.agent.run.start', { agentId }, { actor: system, orgId });
    expect(started.runId).toEqual(expect.any(String));
    const runId = started.runId as string;

    const actorCheck = await asWorkerAgentSql<{ actorType: string }>(orgId, agentId, runId, 'SELECT ludy_kernel.ctx_actor_type() AS "actorType"', []);
    expect(actorCheck.rows[0]?.actorType).toBe('agent');

    // The definer's ctx_actor_type() IS DISTINCT FROM 'system' guard refuses ludy_worker in an agent context,
    // including on disconnecting connections whose member is still present or has left.
    for (const conn of [active, discStayed, discLeft]) {
      await expect(
        asWorkerAgentSql(orgId, agentId, runId, 'SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [conn.connectionId]),
      ).rejects.toMatchObject({ code: '42501', message: 'NO_CONTEXT' });
      await expect(
        worker.query('kernel.calendar.credential', { connectionId: conn.connectionId }, { actor: { type: 'agent', agentId, runId }, orgId }),
      ).rejects.toBeDefined();
    }

    // ludy_worker outside any sealed context is also refused with NO_CONTEXT.
    const noCtxClient = createDbClient({ connectionString: urlFor('ludy_worker', 'test-worker-pw') }, dbIds);
    await noCtxClient.connect();
    try {
      await expect(
        noCtxClient.query('SELECT * FROM ludy_kernel.calendar_credential_get($1::uuid)', [discStayed.connectionId]),
      ).rejects.toMatchObject({ code: '42501', message: 'NO_CONTEXT' });
    } finally {
      await noCtxClient.end();
    }

    // Positive control: the same connections open cleanly for ludy_worker in the org's system context.
    for (const conn of [active, discStayed, discLeft]) {
      const opened = await asWorkerSql(orgId, 'SELECT key_id FROM ludy_kernel.calendar_credential_get($1::uuid)', [conn.connectionId]);
      expect(opened.rowCount).toBe(1);
    }
  });

  it('seals into and drops a credential only for the member who owns the connection, never across orgs', async () => {
    const a = await orgWith(['member', 'member']);
    const b = await orgWith([]);
    const mine = await connect(a.orgId, a.others[0] as string);
    const put = (user: string, orgId: string, connectionId: string) =>
      asMemberSql(user, orgId, 'SELECT ludy_kernel.calendar_credential_put($1::uuid, $2, $3::bytea)', [connectionId, 'k', Buffer.from([1])]);
    const drop = (user: string, orgId: string, connectionId: string) => asMemberSql(user, orgId, 'SELECT ludy_kernel.calendar_credential_drop($1::uuid)', [connectionId]);
    // A colleague, and the org's owner, are refused: the credential is the member's own.
    for (const who of [a.others[1] as string, a.owner]) {
      await expect(put(who, a.orgId, mine.connectionId)).rejects.toThrow('CALENDAR_FORBIDDEN');
      await expect(drop(who, a.orgId, mine.connectionId)).rejects.toThrow('CALENDAR_FORBIDDEN');
    }
    // Another org's owner finds no such connection to seal into, and cannot drop it.
    await expect(put(b.owner, b.orgId, mine.connectionId)).rejects.toThrow('CALENDAR_NOT_FOUND');
    await expect(drop(b.owner, b.orgId, mine.connectionId)).rejects.toThrow('CALENDAR_FORBIDDEN');
    // Nothing above changed it.
    expect(JSON.parse(vault.open(await sealedOf(a.orgId, mine.connectionId).then((s) => ({ keyId: s.keyId, envelope: Buffer.from(s.envelope, 'base64') })), { orgId: a.orgId, provider: 'calendar:google', externalAccountId: mine.account }))).toMatchObject({ refreshToken: '1//calendar-refresh-secret' });
    // The owner of the connection may drop it.
    await expect(drop(a.others[0] as string, a.orgId, mine.connectionId)).resolves.toBeDefined();
  });

  it('binds a connect attempt to the member, the org and a calendar provider, once', async () => {
    const a = await orgWith(['member', 'member', 'viewer']);
    const b = await orgWith([]);
    const [member, colleague, viewer] = a.others as [string, string, string];
    const hash = () => `sha256:${randomBytes(32).toString('hex')}`;
    const begin = (user: string, orgId: string, provider: string, stateHash: string, verifier: string | null = null) =>
      asMemberSql(user, orgId, 'SELECT ludy_kernel.calendar_oauth_begin($1, $2, $3, 600)', [provider, stateHash, verifier]);
    const consume = (user: string, orgId: string, provider: string, stateHash: string) => asMemberSql(user, orgId, 'SELECT * FROM ludy_kernel.calendar_oauth_consume($1, $2)', [provider, stateHash]);
    // Only calendar providers: a channel provider's attempt cannot be started through this door.
    await expect(begin(member, a.orgId, 'facebook_page', hash())).rejects.toThrow('OAUTH_INVALID');
    await expect(begin(viewer, a.orgId, 'google_calendar', hash())).rejects.toThrow('OAUTH_FORBIDDEN');
    await expect(begin(member, a.orgId, 'google_calendar', 'plain-state')).rejects.toThrow('OAUTH_INVALID');
    // An attempt lives in the database, not in a transaction that rolled back: start one and finish it with commits.
    const state = hash();
    const client = createDbClient({ connectionString: urlFor('ludy_app', 'test-app-pw') }, dbIds);
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(member, a.orgId)]);
      await client.query("SELECT ludy_kernel.calendar_oauth_begin('google_calendar', $1, NULL, 600)", [state]);
      await client.query('COMMIT');
    } finally {
      await client.end();
    }
    // The colleague, another org's member and the wrong provider all see the same refusal as no attempt.
    await expect(consume(colleague, a.orgId, 'google_calendar', state)).rejects.toThrow('OAUTH_STATE_INVALID');
    await expect(consume(b.owner, b.orgId, 'google_calendar', state)).rejects.toThrow('OAUTH_STATE_INVALID');
    await expect(consume(member, a.orgId, 'microsoft_calendar', state)).rejects.toThrow('OAUTH_STATE_INVALID');
    await expect(consume(member, a.orgId, 'facebook_page', state)).rejects.toThrow('OAUTH_STATE_INVALID');
    // The state itself never reaches the table, only its hash.
    const rows = await admin((cl) => cl.query<{ state_hash: string }>('SELECT state_hash FROM ludy_kernel.oauth_state WHERE org_id = $1', [a.orgId]));
    expect(rows.rows.map((r) => r.state_hash)).toEqual([state]);
  });
});
