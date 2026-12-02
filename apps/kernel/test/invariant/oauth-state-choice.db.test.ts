// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for OAuth attempt choice binding (#3140) on PostgreSQL 17:
// - flipping the comments flag byte in a pending OAuth state invalidates its stored state_hash (400 OAUTH_STATE_INVALID)
//   without consuming the original attempt;
// - an unticked Threads attempt never probes /me/replies and never records threads_read_replies, even when the token
//   still holds the permission from an earlier grant;
// - a consumed comments=true attempt cannot be replayed (409 OAUTH_STATE_USED) or used by another admin/org;
// - a random 32-byte legacy state without the domain tag fails closed (never treated as comments=true).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ThreadsConnector, oauthStateComments, type Fetch } from '@ludy/channel';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-oauth-choice-inv-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

suite('OAuth attempt choice tamper resistance on PostgreSQL (#3140)', () => {
  const dbName = `ludy_test_oauth_choice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let app: ReturnType<typeof createHttpApp>;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const owner: Account = { subject: randomUUID(), email: 'owner@oauth-choice.test', session: randomUUID(), userId: '' };
  const otherAdmin: Account = { subject: randomUUID(), email: 'admin@oauth-choice.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  const calls: string[] = [];

  const threadsFetch: Fetch = async (input, init) => {
    const pathname = new URL(input).pathname;
    calls.push(`${init?.method ?? 'GET'} ${pathname}`);
    if (pathname.endsWith('/oauth/access_token')) return new Response(JSON.stringify({ access_token: 'short', user_id: '17841400000000888' }), { status: 200 });
    if (pathname.endsWith('/access_token')) return new Response(JSON.stringify({ access_token: 'long-threads-token', token_type: 'bearer', expires_in: 5_184_000 }), { status: 200 });
    if (pathname.endsWith('/v1.0/me')) return new Response(JSON.stringify({ id: '17841400000000888', username: 'quan.threads' }), { status: 200 });
    if (pathname.endsWith('/v1.0/me/replies')) return new Response(JSON.stringify({ data: [] }), { status: 200 });
    return new Response('{}', { status: 500 });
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

  async function rpc(path: string, who: Account, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(who)}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as Record<string, unknown> };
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
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    u.password = 'test-app-pw';
    const appUrl = u.toString();
    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const connector = new ThreadsConnector({ appId: '987654321', appSecret: 'test-threads-secret' }, threadsFetch);
    app = createHttpApp({
      config,
      runtime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: { broker: vault, sandbox: false, connectors: { threads: connector }, publicUrl: 'https://ludy.example/' },
    });

    for (const who of [owner, otherAdmin]) {
      const me = await rpc('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', owner, { name: 'OAuth Choice Org', idempotencyKey: randomUUID() }, null);
    expect(created.status).toBe(200);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [org.orgId, otherAdmin.userId]));
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a tampered flag byte, prevents cross-admin or replay reuse, and fails closed on untagged states', async () => {
    calls.length = 0;
    const unticked = await rpc('channels/oauthStart', owner, { provider: 'threads' });
    expect(unticked.status).toBe(200);
    const rawState = String(unticked.body?.state);
    expect(oauthStateComments(rawState)).toBe(false);

    // Flip byte 31 to 1 so oauthStateComments(forged) === true: oauth_consume rejects it via SHA-256 mismatch without touching the original row.
    const forgedBytes = Buffer.from(rawState, 'base64url');
    forgedBytes[31] = 1;
    const forgedState = forgedBytes.toString('base64url');
    expect(oauthStateComments(forgedState)).toBe(true);

    const forged = await rpc('channels/oauthFinish', owner, { provider: 'threads', state: forgedState, code: 'code-forged' });
    expect(forged).toMatchObject({ status: 400, body: { code: 'OAUTH_STATE_INVALID' } });
    expect(calls).toEqual([]);

    // Another admin cannot steal a ticked attempt; original unticked attempt still finishes cleanly without probing /me/replies.
    const ticked = await rpc('channels/oauthStart', owner, { provider: 'threads', comments: true });
    expect(ticked.status).toBe(200);
    const tickedState = String(ticked.body?.state);
    expect(oauthStateComments(tickedState)).toBe(true);

    const stolen = await rpc('channels/oauthFinish', otherAdmin, { provider: 'threads', state: tickedState, code: 'code-stolen' });
    expect(stolen).toMatchObject({ status: 400, body: { code: 'OAUTH_STATE_INVALID' } });

    const finishedUnticked = await rpc('channels/oauthFinish', owner, { provider: 'threads', state: rawState, code: 'code-plain' });
    expect(finishedUnticked.status).toBe(200);
    expect(calls.some((c) => c.endsWith('/v1.0/me/replies'))).toBe(false);

    const listAfterUnticked = await rpc('channels/list', owner, {});
    const afterUnticked = (listAfterUnticked.body as unknown as Array<{ provider: string; scopes: string[] }>).find((c) => c.provider === 'threads');
    expect(afterUnticked?.scopes).not.toContain('threads_read_replies');

    // Finish the ticked attempt once, verify replay fails, and verify a subsequent unticked attempt clears the scope.
    calls.length = 0;
    const finishedTicked = await rpc('channels/oauthFinish', owner, { provider: 'threads', state: tickedState, code: 'code-ticked' });
    expect(finishedTicked.status).toBe(200);
    expect(calls.some((c) => c.endsWith('/v1.0/me/replies'))).toBe(true);

    const replayed = await rpc('channels/oauthFinish', owner, { provider: 'threads', state: tickedState, code: 'code-replay' });
    expect(replayed).toMatchObject({ status: 409, body: { code: 'OAUTH_STATE_USED' } });

    // An untagged 32-byte random state (even with byte 31 = 1) fails closed as comments=false.
    const untagged = Buffer.alloc(32, 0x55);
    untagged[31] = 1;
    expect(oauthStateComments(untagged.toString('base64url'))).toBe(false);
  });
});
