// SPDX-License-Identifier: AGPL-3.0-only
// Browsing the items of a MISA connection's catalogue (#4153, follow-up of S3b #4124 of #4103), on a real PostgreSQL 17: who may ask, one waiting request per connection, the worker's record (system only), the list
// private to the member who asked, emptied on close, on expiry and with the connection, the guard that keeps a tenant login from writing a list, and that a planted catalogue name reaches no audit row, event, idempotency
// key or job and no column once the list is closed.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-misa-amis-item-lookup-0123456789';
const ISSUER = 'ludy-auth';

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

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

// A planted access code, and a planted catalogue name: the name lives in the connection row's list for the person who asked and nowhere else.
const PLANTED = `planted-access-code-${randomBytes(6).toString('hex')}`;
const NAME = `TEN-MAT-HANG-RIENG-${randomBytes(6).toString('hex')}`;

const suite = ADMIN ? describe : describe.skip;

suite('MISA AMIS item lookup (#4153)', () => {
  const dbName = `ludy_test_misa_amis_item_lookup_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  // The worker's runtime (the system actor of the test job) and the one the API uses.
  let worker: Runtime;
  let api: Runtime;
  let vault: CredentialVault;
  // The deployment that holds the integrator's ClientID, and one that does not.
  let app: ReturnType<typeof createHttpApp>;
  let offApp: ReturnType<typeof createHttpApp>;
  const owner: Account = { subject: randomUUID(), email: 'owner@misa-amis-item-lookup.test', session: randomUUID(), userId: '' };
  const adminUser: Account = { subject: randomUUID(), email: 'admin@misa-amis-item-lookup.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@misa-amis-item-lookup.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@misa-amis-item-lookup.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@misa-amis-item-lookup.test', session: randomUUID(), userId: '' };
  let slug = '';
  let orgId = '';
  let otherSlug = '';
  let otherOrgId = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => admin(async (c) => (await c.query<T>(text, values)).rows);

  async function tokenFor(who: Account) {
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }
  async function rpc(path: string, token: string, input: unknown, org: string | null = slug, on: ReturnType<typeof createHttpApp> = app) {
    const response = await on.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const text = await response.text();
    const body = (text ? JSON.parse(text) : null) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, text, body: (body && 'json' in body ? body.json : body) as any };
  }
  const call = async (path: string, who: Account, input?: unknown, on: ReturnType<typeof createHttpApp> = app, org: string | null = slug) => rpc(`misaAmis/${path}`, await tokenFor(who), input, org, on);
  const connectInput = (extra: Record<string, unknown> = {}) => ({ legalEntityId: null, accessCode: PLANTED, ...extra });
  const asUser = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const db = createDb(pool);
    const register = (target: ReturnType<typeof createDb>, sessions = false) =>
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' as const } : {}) }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    const runtime = register(db, true);
    api = runtime;
    worker = register(createDb(workerPool));
    const config = loadConfig({ DATABASE_URL: login('ludy_app', 'test-app-pw'), AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const deps = { config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false };
    app = createHttpApp({ ...deps, channels: { broker: vault, sandbox: false, misaAmis: true } });
    offApp = createHttpApp({ ...deps, channels: { broker: vault, sandbox: false } });

    for (const who of [owner, adminUser, member, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Kế toán AMIS', idempotencyKey: randomUUID() }, null);
    slug = String(created.body?.slug);
    orgId = String(created.body?.orgId);
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser.userId, member.userId, viewer.userId]);
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty khác', idempotencyKey: randomUUID() }, null);
    otherSlug = String(other.body?.slug);
    otherOrgId = String(other.body?.orgId);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });


  const SYSTEM = { type: 'system' as const, component: 'finance.misa_amis' };
  let connectionId = '';
  const LIST = { items: [{ code: 'CA_PHE', name: NAME }, { code: 'DV_CHUNG', name: null }], truncated: false };
  const row = async () =>
    (await rows<{ state: string | null; term: string | null; by: string | null; failure: string | null; result: unknown; expires: Date | null; requested: Date | null }>(
      'SELECT item_lookup_state AS state, item_lookup_term AS term, item_lookup_requested_by AS by, item_lookup_failure AS failure, item_lookup_result AS result, item_lookup_expires_at AS expires, item_lookup_requested_at AS requested FROM ludy_finance.misa_amis_connection WHERE org_id = $1 AND id = $2',
      [orgId, connectionId],
    ))[0]!;
  const events = async () => (await rows<{ payload: { connection_id?: string } }>("SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.misa_amis_item_lookup.requested' ORDER BY id", [orgId])).map((r) => r.payload);
  const requestedAt = async () => new Date((await row()).requested!).toISOString();
  const record = async (input: Record<string, unknown>, at?: string) => worker.execute('finance.misa_amis_item_lookup.record', { connectionId, requestedAt: at ?? (await requestedAt()), ...input }, { actor: SYSTEM, orgId });
  // Requests are limited to one a minute per member and connection (counted from the audit rows of the earlier requests), so a test that asks again as the same member first moves those rows back in time: the
  // append-only trigger is switched off for that one statement, in the test's own database, by the database's owner.
  const unthrottle = () =>
    admin(async (c) => {
      await c.query('ALTER TABLE ludy_kernel.audit_event DISABLE TRIGGER append_only_row');
      try {
        await c.query("UPDATE ludy_kernel.audit_event SET occurred_at = occurred_at - interval '5 minutes' WHERE org_id = $1 AND command = 'finance.misa_amis_item_lookup.request'", [orgId]);
      } finally {
        await c.query('ALTER TABLE ludy_kernel.audit_event ENABLE TRIGGER append_only_row');
      }
    });
  const ask = async (who: Account, input: unknown) => {
    await unthrottle();
    return call('itemLookups/request', who, input);
  };
  const get = (who: Account) => api.query<{ state: string; failure: string | null; term: string | null; other: boolean; items: Array<{ code: string; name: string | null }>; truncated: boolean }>('finance.misa_amis_item_lookup.get', { id: connectionId }, { actor: asUser(who), orgId });
  const columnsEmpty = async () => {
    const r = await row();
    return r.state === null && r.term === null && r.by === null && r.failure === null && r.result === null && r.expires === null && r.requested === null;
  };

  it('connects the fixture connection', async () => {
    const connected = await call('connections/connect', owner, connectInput());
    expect(connected.status).toBe(200);
    connectionId = String(connected.body.id);
    expect(await columnsEmpty()).toBe(true);
  });

  it('files a request for an owner or admin only, queues the worker once, and answers a second press with the one that waits', async () => {
    for (const who of [member, viewer]) expect((await call('itemLookups/request', who, { id: connectionId })).status).toBe(403);
    expect((await row()).state).toBeNull();
    expect(await ask(adminUser, { id: connectionId, term: 'cà phê' })).toMatchObject({ status: 200, body: { queued: true, running: false } });
    expect(await row()).toMatchObject({ state: 'requested', term: 'cà phê', by: adminUser.userId, failure: null, result: null });
    // The event carries the connection id and nothing else (no term).
    expect(await events()).toEqual([{ connection_id: connectionId }]);
    // The same member pressing again for the same term returns the one that waits: no second event.
    expect(await call('itemLookups/request', adminUser, { id: connectionId, term: 'cà phê' })).toMatchObject({ status: 200, body: { queued: false, running: true } });
    expect(await events()).toHaveLength(1);
    // Another term, or another member, files anew and replaces it.
    expect(await ask(owner, { id: connectionId })).toMatchObject({ status: 200, body: { queued: true, running: false } });
    expect(await row()).toMatchObject({ state: 'requested', term: null, by: owner.userId });
    expect(await events()).toHaveLength(2);
    // The expiry is at most ten minutes after the request.
    const r = await row();
    expect(new Date(r.expires!).getTime() - new Date(r.requested!).getTime()).toBe(600_000);
  });

  it('refuses where the connector is off, for a connection that is not there, and for another org\'s connection', async () => {
    await expect(call('itemLookups/request', owner, { id: connectionId }, offApp)).resolves.toMatchObject({ status: 404, body: { code: 'MISA_AMIS_DISABLED' } });
    await expect(call('itemLookups/request', owner, { id: randomUUID() })).resolves.toMatchObject({ status: 404, body: { code: 'MISA_AMIS_CONNECTION_NOT_FOUND' } });
    await expect(call('itemLookups/request', outsider, { id: connectionId }, app, otherSlug)).resolves.toMatchObject({ status: 404, body: { code: 'MISA_AMIS_CONNECTION_NOT_FOUND' } });
    await expect(call('itemLookups/request', owner, { id: connectionId, term: '' })).resolves.toMatchObject({ status: 400 });
    await expect(call('itemLookups/request', owner, { id: connectionId, term: 'x'.repeat(65) })).resolves.toMatchObject({ status: 400 });
  });

  it('hands the worker the waiting request, and the worker alone: a user is refused the target and the record', async () => {
    expect(await worker.query('finance.misa_amis_item_lookup.target', { id: connectionId }, { actor: SYSTEM, orgId })).toMatchObject({ action: 'lookup', id: connectionId, product: 'amis', term: null, requestedAt: await requestedAt() });
    await expect(api.query('finance.misa_amis_item_lookup.target', { id: connectionId }, { actor: asUser(owner), orgId })).rejects.toMatchObject({ status: 403 });
    await expect(api.execute('finance.misa_amis_item_lookup.record', { connectionId, requestedAt: new Date().toISOString(), state: 'failed', failure: 'unreachable', list: null }, { actor: asUser(owner), orgId })).rejects.toMatchObject({ status: 403 });
    await expect(api.execute('finance.misa_amis_item_lookup.expire', {}, { actor: asUser(owner), orgId })).rejects.toMatchObject({ status: 403 });
    expect(await worker.query('finance.misa_amis_item_lookup.target', { id: randomUUID() }, { actor: SYSTEM, orgId })).toEqual({ action: 'none', reason: 'not_found' });
    expect((await row()).state).toBe('requested');
  });

  it('shows a waiting request as waiting to the member who asked, and as another member\'s to everyone else', async () => {
    expect(await get(owner)).toMatchObject({ state: 'requested', other: false, items: [] });
    expect(await get(adminUser)).toMatchObject({ state: 'none', other: true, items: [], truncated: false });
    // Members and viewers are not owners or admins: refused.
    expect((await call('itemLookups/get', member, { id: connectionId })).status).toBe(403);
  });

  it('refuses a record that is malformed, and ignores one for an older request', async () => {
    await expect(record({ state: 'ready', failure: 'credentials', list: LIST })).rejects.toMatchObject({ code: 'MISA_AMIS_ITEM_LOOKUP_INVALID' });
    await expect(record({ state: 'ready', failure: null, list: null })).rejects.toMatchObject({ code: 'MISA_AMIS_ITEM_LOOKUP_INVALID' });
    await expect(record({ state: 'failed', failure: null, list: null })).rejects.toMatchObject({ code: 'MISA_AMIS_ITEM_LOOKUP_INVALID' });
    await expect(record({ state: 'failed', failure: 'unreachable', list: LIST })).rejects.toMatchObject({ code: 'MISA_AMIS_ITEM_LOOKUP_INVALID' });
    await expect(record({ state: 'failed', failure: 'unknown_reason', list: null })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(record({ state: 'ready', failure: null, list: { items: Array.from({ length: 301 }, (_, i) => ({ code: `C${i}`, name: null })), truncated: true } })).rejects.toMatchObject({ code: 'VALIDATION' });
    expect((await row()).state).toBe('requested');
    expect(await record({ state: 'ready', failure: null, list: LIST }, new Date(Date.now() - 3_600_000).toISOString())).toEqual({ recorded: false });
    expect((await row()).state).toBe('requested');
  });

  it('records the list for the request taken, shows it to the member who asked alone, and a second record changes nothing', async () => {
    expect(await record({ state: 'ready', failure: null, list: LIST })).toEqual({ recorded: true });
    expect(await row()).toMatchObject({ state: 'ready', failure: null, result: LIST });
    expect(await get(owner)).toEqual({ state: 'ready', failure: null, term: null, other: false, items: LIST.items, truncated: false });
    // Another administrator sees that another member's list is current, and none of it; a person who is not an owner or admin is refused.
    const other = await get(adminUser);
    expect(other).toMatchObject({ state: 'none', other: true, items: [] });
    expect(JSON.stringify(other)).not.toContain(NAME);
    expect(await record({ state: 'failed', failure: 'unreachable', list: null }, new Date((await row()).requested!).toISOString())).toEqual({ recorded: false });
    expect((await row()).state).toBe('ready');
    // The worker is not handed a request that has been answered.
    expect(await worker.query('finance.misa_amis_item_lookup.target', { id: connectionId }, { actor: SYSTEM, orgId })).toEqual({ action: 'none', reason: 'not_requested' });
  });

  it('empties the list when the member who asked closes it, and leaves another member\'s alone', async () => {
    expect(await call('itemLookups/close', adminUser, { id: connectionId })).toMatchObject({ status: 200, body: { closed: false } });
    expect((await row()).state).toBe('ready');
    expect(await call('itemLookups/close', owner, { id: connectionId })).toMatchObject({ status: 200, body: { closed: true } });
    expect(await columnsEmpty()).toBe(true);
    expect(await get(owner)).toMatchObject({ state: 'none', other: false, items: [] });
    // Closing again, or closing a list that is not there, says nothing was closed.
    expect(await call('itemLookups/close', owner, { id: connectionId })).toMatchObject({ status: 200, body: { closed: false } });
  });

  it('records a fixed failure reason and no list, and a record of a request that was closed meanwhile is dropped', async () => {
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    const at = await requestedAt();
    expect(await record({ state: 'failed', failure: 'catalogue_too_large', list: null }, at)).toEqual({ recorded: true });
    expect(await get(owner)).toMatchObject({ state: 'failed', failure: 'catalogue_too_large', items: [] });
    await call('itemLookups/close', owner, { id: connectionId });
    expect(await record({ state: 'ready', failure: null, list: LIST }, at)).toEqual({ recorded: false });
    expect(await columnsEmpty()).toBe(true);
  });

  it('shows nothing of a list past its time, and the expire job and any next request empty it', async () => {
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    await record({ state: 'ready', failure: null, list: LIST });
    // Time passes: the time is moved back by the owner of the database (a tenant login cannot).
    await rows("UPDATE ludy_finance.misa_amis_connection SET item_lookup_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, connectionId]);
    expect(await get(owner)).toMatchObject({ state: 'none', items: [] });
    expect(await worker.query('finance.misa_amis_item_lookup.target', { id: connectionId }, { actor: SYSTEM, orgId })).toEqual({ action: 'none', reason: 'not_requested' });
    expect(await worker.execute('finance.misa_amis_item_lookup.expire', {}, { actor: SYSTEM, orgId })).toEqual({ expired: 1 });
    expect(await columnsEmpty()).toBe(true);
    // A list that is still within its time is left by the expire job.
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    expect(await worker.execute('finance.misa_amis_item_lookup.expire', {}, { actor: SYSTEM, orgId })).toEqual({ expired: 0 });
    expect((await row()).state).toBe('requested');
    // The next request of another member empties an expired list first and files its own.
    await rows("UPDATE ludy_finance.misa_amis_connection SET item_lookup_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, connectionId]);
    expect(await ask(adminUser, { id: connectionId })).toMatchObject({ body: { queued: true } });
    expect(await row()).toMatchObject({ state: 'requested', by: adminUser.userId });
    await call('itemLookups/close', adminUser, { id: connectionId });
  });

  it('lets the tenant role write only a new request in its own name that ends within 30 minutes, never a list, a reason, another member\'s name or a longer time (the guard)', async () => {
    // As the owner of the org (through the sealed context, as the tenant role); every attempt is rolled back.
    const attempt = (set: string, values: unknown[] = []) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(owner.userId, orgId)]);
          await c.query('SET LOCAL ROLE ludy_tenant');
          const done = await c.query(`UPDATE ludy_finance.misa_amis_connection SET ${set} WHERE org_id = $1 AND id = $2`, [orgId, connectionId, ...values]);
          return { updated: done.rowCount };
        } catch (error) {
          return { error: (error as { message?: string }).message ?? 'error' };
        } finally {
          await c.query('ROLLBACK');
        }
      });
    const forged = await attempt("item_lookup_state = 'ready', item_lookup_requested_by = '" + owner.userId + "', item_lookup_requested_at = now(), item_lookup_expires_at = now() + interval '5 minutes', item_lookup_result = '{\"items\":[],\"truncated\":false}'::jsonb");
    expect(forged.error).toMatch(/MISA_AMIS_ITEM_LOOKUP_STATE/);
    const long = await attempt("item_lookup_state = 'requested', item_lookup_requested_by = '" + owner.userId + "', item_lookup_requested_at = now(), item_lookup_expires_at = now() + interval '2 hours'");
    expect(long.error).toMatch(/MISA_AMIS_ITEM_LOOKUP_STATE/);
    const theirs = await attempt("item_lookup_state = 'requested', item_lookup_requested_by = '" + adminUser.userId + "', item_lookup_requested_at = now(), item_lookup_expires_at = now() + interval '5 minutes'");
    expect(theirs.error).toMatch(/MISA_AMIS_ITEM_LOOKUP_STATE/);
    const failed = await attempt("item_lookup_state = 'failed', item_lookup_failure = 'credentials'");
    expect(failed.error).toBeDefined();
    // Its own new request, short, with no list, is what the guard lets through; clearing every column is allowed too.
    expect(await attempt("item_lookup_state = 'requested', item_lookup_requested_by = '" + owner.userId + "', item_lookup_requested_at = now(), item_lookup_expires_at = now() + interval '5 minutes'")).toEqual({ updated: 1 });
    expect(await attempt('item_lookup_state = NULL, item_lookup_term = NULL, item_lookup_requested_by = NULL, item_lookup_requested_at = NULL, item_lookup_expires_at = NULL, item_lookup_failure = NULL, item_lookup_result = NULL')).toEqual({ updated: 1 });
    // A new row: the tenant role may insert a connection with no list, never one with a list or a request filled in (the guard also fires on INSERT).
    const insert = (extra: string) =>
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          const entity = randomUUID();
          const channel = randomUUID();
          await c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh thử danh sách', 'branch', $3)", [orgId, entity, owner.userId]);
          await c.query("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'accounting_misa_amis', $3, 'AMIS thử', $4)", [orgId, channel, `a-${entity}`, owner.userId]);
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(owner.userId, orgId)]);
          await c.query('SET LOCAL ROLE ludy_tenant');
          const columns = extra === '' ? '' : `, ${extra.split('=')[0]!.trim()}`;
          const values = extra === '' ? '' : `, ${extra.split('=').slice(1).join('=').trim()}`;
          const done = await c.query(`INSERT INTO ludy_finance.misa_amis_connection (org_id, legal_entity_id, channel_connection_id${columns}) VALUES ($1, $2, $3${values})`, [orgId, entity, channel]);
          return { inserted: done.rowCount };
        } catch (error) {
          return { error: (error as { message?: string }).message ?? 'error' };
        } finally {
          await c.query('ROLLBACK');
        }
      });
    expect(await insert('')).toEqual({ inserted: 1 });
    expect((await insert("item_lookup_state = 'requested'")).error).toBeDefined();
    expect((await insert("item_lookup_term = 'x'")).error).toMatch(/MISA_AMIS_ITEM_LOOKUP_STATE/);
    expect((await insert("item_lookup_result = '{\"items\":[],\"truncated\":false}'::jsonb")).error).toBeDefined();
    // Nothing of the attempts stayed.
    expect(await columnsEmpty()).toBe(true);
  });

  it('lets a member file one real request a minute per connection whatever the term, closing the list or a press that only returned the waiting request does not change that, and another member is not held back', async () => {
    await unthrottle();
    expect(await call('itemLookups/request', owner, { id: connectionId, term: 'một' })).toMatchObject({ status: 200, body: { queued: true } });
    const events = async () => (await rows("SELECT 1 FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.misa_amis_item_lookup.requested'", [orgId])).length;
    const before = await events();
    // The same press again returns the one that waits; another term, or the same one after the list is closed, is refused.
    expect(await call('itemLookups/request', owner, { id: connectionId, term: 'một' })).toMatchObject({ status: 200, body: { queued: false, running: true } });
    const other = await call('itemLookups/request', owner, { id: connectionId, term: 'hai' });
    expect(other).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(await call('itemLookups/close', owner, { id: connectionId })).toMatchObject({ body: { closed: true } });
    expect(await call('itemLookups/request', owner, { id: connectionId })).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
    expect(await events()).toBe(before);
    // Another member asks at once: the limit is per member.
    expect(await call('itemLookups/request', adminUser, { id: connectionId })).toMatchObject({ status: 200, body: { queued: true } });
    // A minute later the first member may ask again.
    await unthrottle();
    expect(await call('itemLookups/request', owner, { id: connectionId, term: 'hai' })).toMatchObject({ status: 200, body: { queued: true } });
    expect(await call('itemLookups/close', owner, { id: connectionId })).toMatchObject({ body: { closed: true } });
  });

  it('empties a list that is past its time while Finance is switched off (the expire command runs whenever its app is off)', async () => {
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    expect(await record({ state: 'ready', failure: null, list: LIST })).toEqual({ recorded: true });
    await rows("UPDATE ludy_finance.misa_amis_connection SET item_lookup_expires_at = now() - interval '1 second' WHERE org_id = $1 AND id = $2", [orgId, connectionId]);
    const setApp = (enabled: boolean) => api.execute('kernel.org.set_app', { module: 'finance', enabled }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    await setApp(false);
    try {
      // The gate is on: a finance definition without a reason to run while the app is off is refused.
      await expect(worker.query('finance.misa_amis_item_lookup.target', { id: connectionId }, { actor: SYSTEM, orgId })).rejects.toMatchObject({ code: 'MODULE_OFF' });
      // The delayed expiry still runs and empties the list.
      expect(await worker.execute('finance.misa_amis_item_lookup.expire', {}, { actor: SYSTEM, orgId })).toEqual({ expired: 1 });
      expect(await columnsEmpty()).toBe(true);
    } finally {
      await setApp(true);
    }
  });

  it('keeps a planted catalogue name out of every audit row, event, idempotency key and job, and leaves no column holding it once the list is closed (the key test)', async () => {
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    expect(await record({ state: 'ready', failure: null, list: LIST })).toEqual({ recorded: true });
    // While the list is open the name is in the connection row's list column and in no other table the system keeps.
    expect(JSON.stringify((await get(owner)).items)).toContain(NAME);
    const everywhere = async () => {
      const dumps: string[] = [];
      for (const table of ['ludy_kernel.audit_event', 'ludy_kernel.outbox_event', 'ludy_kernel.idempotency_key', 'ludy_jobs.job']) {
        dumps.push(...(await rows<{ t: string }>(`SELECT to_jsonb(x)::text AS t FROM ${table} x`)).map((r) => r.t));
      }
      return dumps.join('\n');
    };
    const open = await everywhere();
    expect(open).not.toContain(NAME);
    expect(open).not.toContain('DV_CHUNG');
    expect(open).not.toContain(PLANTED);
    // The audit rows of the lookup commands exist, with booleans and fixed codes only (record's input_sha256 is a hash of its input).
    const audit = await rows<{ command: string; detail: unknown }>("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.misa_amis_item_lookup.%' ORDER BY command", [orgId]);
    expect(audit.map((a) => a.command)).toEqual(expect.arrayContaining(['finance.misa_amis_item_lookup.record', 'finance.misa_amis_item_lookup.request']));
    // Closed: every column is empty and the name is in nothing the database keeps in a readable table.
    expect(await call('itemLookups/close', owner, { id: connectionId })).toMatchObject({ body: { closed: true } });
    expect(await columnsEmpty()).toBe(true);
    expect(await everywhere()).not.toContain(NAME);
    expect((await rows<{ t: string }>('SELECT to_jsonb(c)::text AS t FROM ludy_finance.misa_amis_connection c WHERE org_id = $1', [orgId])).map((r) => r.t).join('')).not.toContain(NAME);
  });

  it('empties the list with the connection (a disconnect), and another org reads none', async () => {
    expect(await ask(owner, { id: connectionId })).toMatchObject({ body: { queued: true } });
    await record({ state: 'ready', failure: null, list: LIST });
    expect(await api.query('finance.misa_amis_item_lookup.get', { id: connectionId }, { actor: asUser(outsider), orgId: otherOrgId })).toMatchObject({ state: 'none', items: [] });
    expect((await call('connections/disconnect', owner, { id: connectionId })).status).toBe(200);
    expect(await rows('SELECT 1 FROM ludy_finance.misa_amis_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId])).toEqual([]);
    expect(await get(owner)).toMatchObject({ state: 'none', items: [] });
    // A record that comes after the disconnect finds nothing to record into.
    expect(await record({ state: 'ready', failure: null, list: LIST }, new Date().toISOString())).toEqual({ recorded: false });
  });
});
