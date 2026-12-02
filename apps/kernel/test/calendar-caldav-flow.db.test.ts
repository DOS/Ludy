// SPDX-License-Identifier: AGPL-3.0-only
// A CalDAV calendar from the connect to the disconnect, in one go (C6d, #2126), against a scripted CalDAV server and a real database with real row security: the member connects through the HTTP rpc
// (the REAL `CalDavAdapter` checks the address and the app password, the password is sealed under the tenant's own key and dropped), a viewer is refused, the connect is rate limited, the worker's
// sweep reads the busy times and writes a booking to the calendar and deletes it again, and a disconnect makes no call to the server (there is no grant to revoke). The password must reach no log, audit
// row, answer, address or row at rest. The stub transport throws on any address it does not know. The tests chain their state (the connection, the booking), so run the file whole, not one test. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries, type SealedCalendarCredential } from '@ludy/kernel';
import { calendarBinding } from '@ludy/kernel-contract';
import { CalDavAdapter, type Fetch } from '@ludy/channel';
import { CredentialVault, Runtime, keyedHash, parseVaultKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { runCalendarSync, syncCalendars } from '../src/calendar-sync.ts';
import { resealCredentials } from '../src/credential-reseal.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-calendar-caldav-flow-0123456789';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;
const HOST = 'cal.example.test';
const CAL_PATH = '/dav/calendars/lan/personal/';
const ALT_CAL_PATH = '/dav/calendars/lan/work/';
const CAL_PATHS = new Set([CAL_PATH, ALT_CAL_PATH]);
const USERNAME = 'Lan';
const ACCOUNT = `lan@${HOST}`;
const PASSWORD = 'caldav-app-password-not-real-0001';
const WRONG_PASSWORD = 'caldav-wrong-password-not-real-0002';
const BASIC = `Basic ${Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64')}`;
// What the server would say in its own words: it must never reach a log line or what the caller is shown.
const SERVER_WORDS = 'server-reason-not-real';
const NEVER_LOGGED = [PASSWORD, WRONG_PASSWORD, Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64'), SERVER_WORDS];
const DAY = 86_400_000;
const HOUR = 3_600_000;
// Midnight UTC three days from today, inside the sweep's window.
const BASE = Math.floor(Date.now() / DAY) * DAY + 3 * DAY;
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

interface Account { subject: string; email: string; session: string; userId: string }
const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@cal-caldav-flow.test`, session: randomUUID(), userId: '' });

interface Call { method: string; host: string; path: string; headers: Record<string, string>; body: string | null }
// A CalDAV server, as a script: the calendar's free-busy answer, and PUT and DELETE of booking resources, all behind the one password. An address or a method it does not know is logged apart AND thrown.
function caldavServer() {
  const calls: Call[] = [];
  const unexpected: string[] = [];
  const resources = new Map<string, string>();
  const hooks = {
    // The free-busy answer: the busy periods the next reads give.
    busy: [] as Array<[number, number]>,
    // Answered to every request until the test clears it: the server's own refusal, with words that must not travel.
    failWith: null as { status: number; body: string } | null,
    // Answered to DELETE requests until the test clears it (optionally scoped to one resource path).
    failDeleteWith: null as { status: number; body: string; path?: string } | null,
  };
  const fetchImpl: Fetch = async (input, init) => {
    const u = new URL(input);
    const headers = Object.fromEntries([...new Headers(init?.headers)].map(([k, v]) => [k, v]));
    const call: Call = { method: init?.method ?? 'GET', host: u.host, path: u.pathname, headers, body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    const reply = (status: number, body = '', type = 'application/xml') => new Response(status === 204 ? null : body, { status, headers: { 'content-type': type } });
    if (u.host !== HOST) {
      unexpected.push(`${call.method} ${u.host}${u.pathname}`);
      throw new Error(`the CalDAV flow test reached an address it does not know: ${call.method} ${u.host}${u.pathname}`);
    }
    if (hooks.failWith) return reply(hooks.failWith.status, hooks.failWith.body);
    if (call.method === 'DELETE' && hooks.failDeleteWith && (!hooks.failDeleteWith.path || hooks.failDeleteWith.path === u.pathname)) {
      return reply(hooks.failDeleteWith.status, hooks.failDeleteWith.body);
    }
    if (headers.authorization !== BASIC) return reply(401, `<error>${SERVER_WORDS} ${USERNAME}@${HOST}</error>`);
    if (call.method === 'REPORT' && CAL_PATHS.has(u.pathname)) {
      const periods = hooks.busy.map(([a, b]) => `FREEBUSY:${stampOf(a)}/${stampOf(b)}`);
      return reply(200, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', ...periods, 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n'), 'text/calendar');
    }
    if (call.method === 'PUT' && [...CAL_PATHS].some((p) => u.pathname.startsWith(p)) && u.pathname.endsWith('.ics')) {
      const had = resources.has(u.pathname);
      resources.set(u.pathname, call.body ?? '');
      return reply(had ? 204 : 201);
    }
    if (call.method === 'DELETE' && [...CAL_PATHS].some((p) => u.pathname.startsWith(p))) return reply(resources.delete(u.pathname) ? 204 : 404);
    unexpected.push(`${call.method} ${u.host}${u.pathname}`);
    throw new Error(`the CalDAV flow test reached an address it does not know: ${call.method} ${u.host}${u.pathname}`);
  };
  return { fetchImpl, calls, unexpected, resources, hooks };
}

suite('a CalDAV calendar from the connect to the disconnect (C6d, #2126)', () => {
  const dbName = `ludy_test_cal_caldav_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let http: ReturnType<typeof createHttpApp>;
  let makeHttp: (connectClock?: () => number, broker?: CredentialVault) => ReturnType<typeof createHttpApp>;
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const primaryVaultKey = parseVaultKey(randomBytes(32).toString('base64'));
  const vault = new CredentialVault([primaryVaultKey]);
  const stub = caldavServer();
  // The REAL adapter over the scripted transport, as the API (the connect) and the worker (the sweep) both hold it.
  const adapter = new CalDavAdapter(stub.fetchImpl);
  const owner = account('owner');
  const member = account('member');
  const other = account('other');
  const viewer = account('viewer');
  let org = { slug: '', orgId: '' };
  let connectionId = '';
  const system = { type: 'system' as const, component: 'calendar-caldav-flow-test' };
  let logs: Array<ReturnType<typeof vi.spyOn>> = [];
  const calls = () => stub.calls;

  const sqlAdmin = async <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await c.query<R>(text, params);
    } finally {
      await c.end();
    }
  };
  const tokenFor = (who: Account) =>
    new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal2', amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }], is_anonymous: false })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(who.subject).setIssuer(ISSUER).setAudience('authenticated').setIssuedAt().setExpirationTime('15m').sign(new TextEncoder().encode(SECRET));
  async function rpc(path: string, who: Account, input: unknown, options: { slug?: string | null; app?: ReturnType<typeof createHttpApp> } = {}) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const target = options.app ?? http;
    const response = await target.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(who)}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }
  const loggedText = () => logs.flatMap((spy) => spy.mock.calls.flat().map((a: unknown) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'object' && a !== null ? JSON.stringify(a) : String(a)))).join('\n');
  // Neither password, nor the server's own words, is in the log or in what the caller is shown.
  const expectNoSecrets = (shown?: unknown) => {
    for (const secret of NEVER_LOGGED) {
      expect(loggedText(), secret).not.toContain(secret);
      if (shown !== undefined) expect(JSON.stringify(shown), secret).not.toContain(secret);
    }
  };
  const connectInput = (password = PASSWORD, calPath = CAL_PATH) => ({ serverUrl: `https://${HOST}${calPath}`, username: USERNAME, password });
  const connectCaldav = (who: Account, password = PASSWORD, calPath = CAL_PATH, app?: ReturnType<typeof createHttpApp>) =>
    rpc('calendar/connectCaldav', who, connectInput(password, calPath), app ? { app } : {});
  const auditText = async () => (await sqlAdmin<{ text: string }>('SELECT detail::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1', [org.orgId])).rows.map((r) => r.text).join('\n');
  const connections = async () =>
    (await sqlAdmin<{ id: string; user_id: string; provider: string; external_account: string; display_name: string; scopes: string[]; status: string; expires_at: Date | null; write_back: boolean; read_events: boolean }>(
      'SELECT id, user_id, provider, external_account, display_name, scopes, status, expires_at, write_back, read_events FROM ludy_kernel.calendar_connection WHERE org_id = $1 ORDER BY connected_at',
      [org.orgId],
    )).rows;
  const blocks = async () => (await sqlAdmin<{ starts_at: Date; ends_at: Date; title: string | null; kind: string }>('SELECT starts_at, ends_at, title, kind FROM ludy_kernel.calendar_event WHERE org_id = $1 AND source_id = $2 ORDER BY starts_at', [org.orgId, connectionId])).rows;
  const runOne = () => runCalendarSync({ runtime: worker, broker: vault, adapters: { caldav: adapter } }, { orgId: org.orgId, connectionId });
  const sweep = () => syncCalendars({ runtime: worker, broker: vault, workerDb, adapters: { caldav: adapter }, exclusive: async <T>(run: () => Promise<T>) => ({ ran: true as const, value: await run() }) });
  async function sealedSecret(): Promise<{ url?: unknown; username?: unknown; password?: unknown }> {
    const sealed = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId: org.orgId });
    expect(sealed).toMatchObject({ provider: 'caldav', externalAccount: ACCOUNT });
    return JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(org.orgId, 'caldav', ACCOUNT))) as { url?: unknown; username?: unknown; password?: unknown };
  }

  beforeAll(async () => {
    logs = [vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'log')];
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
    const appUrl = login('ludy_app', 'test-app-pw');
    const pool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(pool, workerPool);
    const db = createDb(pool);
    workerDb = createDb(workerPool);
    const defs = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    const api = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register(defs);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(defs);
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    const authenticate = createAuthenticator(config, db);
    makeHttp = (connectClock, broker = vault) =>
      createHttpApp({
        config,
        runtime: api,
        store: {} as BlobStore,
        authenticate,
        pool,
        aiEnabled: false,
        channels: { broker, publicUrl: 'https://app.example.test', calendars: { caldav: adapter }, ...(connectClock ? { connectClock } : {}) } as never,
      });
    http = makeHttp();
    for (const who of [owner, member, other, viewer]) who.userId = String((await rpc('me/get', who, undefined, { slug: null })).body?.userId);
    const created = await rpc('org/create', owner, { name: 'Công ty CalDAV Họp', idempotencyKey: randomUUID() }, { slug: null });
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    for (const [who, role] of [[member, 'member'], [other, 'member'], [viewer, 'viewer']] as const) {
      const invite = await rpc('org/invite', owner, { email: who.email, role });
      expect(invite.status).toBe(200);
      expect((await rpc('invites/accept', who, { token: String(invite.body?.acceptPath).split('#')[1] }, { slug: null })).status).toBe(200);
    }
  }, 300_000);

  afterEach(() => {
    // The stub throws on an address it does not know: the log says it happened, so one stray call fails its own test.
    const unexpected = [...stub.unexpected];
    stub.unexpected.length = 0;
    stub.hooks.failWith = null;
    stub.hooks.failDeleteWith = null;
    expect(unexpected).toEqual([]);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers CalDAV to a member (no OAuth app is involved), and refuses a viewer\'s connect before the server is asked anything', async () => {
    expect((await rpc('calendar/caldavAvailable', member, {})).body).toBe(true);
    expect((await rpc('calendar/providers', member, {})).body).toEqual([]);
    const refused = await connectCaldav(viewer);
    expect(refused.status).toBe(403);
    expect(calls()).toHaveLength(0);
    expect(await connections()).toEqual([]);
    expectNoSecrets(refused.body);
  });

  it('connects through the rpc: the adapter checks the credential at the server, the password is sealed for this org and account, and no answer, row, address, audit row or log carries it', async () => {
    const done = await connectCaldav(member);
    expect(done.status).toBe(200);
    expect(Object.keys(done.body).sort()).toEqual(['connectionId', 'displayName', 'reconnected']);
    expect(done.body).toMatchObject({ displayName: 'Lan (cal.example.test)', reconnected: false });
    connectionId = String(done.body.connectionId);
    // The server was asked once, for the busy times of the next day, with the credential in the header only.
    expect(calls().map((c) => `${c.method} ${c.path}`)).toEqual([`REPORT ${CAL_PATH}`]);
    for (const c of calls()) {
      expect(c.headers.authorization).toBe(BASIC);
      expect(c.path).not.toContain(PASSWORD);
    }
    const [row, ...rest] = await connections();
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ id: connectionId, user_id: member.userId, provider: 'caldav', external_account: ACCOUNT, status: 'active', write_back: false, read_events: false });
    expect(row?.scopes).toEqual(['caldav', 'caldav.write']);
    expect(row?.expires_at?.getTime() ?? 0).toBeGreaterThan(Date.now() + 300 * DAY);
    expect((await rpc('calendar/connections', member, {})).body).toMatchObject([{ id: connectionId, provider: 'caldav', writeBack: false, canWriteBack: true, readEvents: false, canReadEvents: false }]);
    // Nobody else sees it: not the owner, not another member.
    expect((await rpc('calendar/connections', owner, {})).body).toEqual([]);
    expect((await rpc('calendar/connections', other, {})).body).toEqual([]);
    // The worker opens the credential under this org, provider and account only; at rest the envelope holds no part of it.
    expect(await sealedSecret()).toEqual({ url: `https://${HOST}${CAL_PATH}`, username: USERNAME, password: PASSWORD });
    const sealed = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId: org.orgId });
    const open = (orgId: string, provider: 'caldav' | 'google', accountId: string) => vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(orgId, provider, accountId));
    expect(() => open(randomUUID(), 'caldav', ACCOUNT)).toThrow();
    expect(() => open(org.orgId, 'caldav', 'someone-else@cal.example.test')).toThrow();
    expect(() => open(org.orgId, 'google', ACCOUNT)).toThrow();
    const stored = await sqlAdmin<{ envelope: Buffer }>('SELECT envelope FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [org.orgId, connectionId]);
    expect(stored.rows[0]?.envelope.includes(PASSWORD)).toBe(false);
    expect(await auditText()).not.toContain(PASSWORD);
    expectNoSecrets(done.body);
  });

  it('turns a wrong password, a server that is down and a redirect into fixed answers that hold neither the password nor the server\'s words, and stores nothing', async () => {
    const before = await connections();
    stub.calls.length = 0;
    const wrong = await connectCaldav(member, WRONG_PASSWORD);
    expect(wrong.status).toBe(422);
    expect(JSON.stringify(wrong.body)).not.toContain(WRONG_PASSWORD);
    stub.hooks.failWith = { status: 503, body: `<error>${SERVER_WORDS}</error>` };
    const down = await connectCaldav(member);
    expect(down.status).toBeGreaterThanOrEqual(500);
    stub.hooks.failWith = { status: 301, body: '' };
    const moved = await connectCaldav(member);
    expect(moved.status).toBe(422);
    expect(await connections()).toEqual(before);
    expectNoSecrets([wrong.body, down.body, moved.body]);
    expect(await auditText()).not.toContain(WRONG_PASSWORD);
  });

  it('limits a member\'s connects to a few a minute, counting the refused ones, and answers the rest before any call to the server', async () => {
    stub.calls.length = 0;
    const answers: number[] = [];
    for (let i = 0; i < 5; i += 1) answers.push((await connectCaldav(other, WRONG_PASSWORD)).status);
    expect(answers).toEqual([422, 422, 422, 422, 422]);
    const asked = calls().length;
    const limited = await connectCaldav(other, WRONG_PASSWORD);
    expect(limited.status).toBe(429);
    expect(calls()).toHaveLength(asked);
    // The limit is the member's own: another member who edits (here the owner) is not held by it.
    expect((await connectCaldav(owner, WRONG_PASSWORD)).status).toBe(422);
    expectNoSecrets(limited.body);
  });

  it('syncs through the worker\'s sweep: the real adapter reads free-busy through the scripted server, and the blocks it stores carry no title', async () => {
    stub.hooks.busy = [[BASE + 9 * HOUR, BASE + 10 * HOUR], [BASE + DAY + 14 * HOUR, BASE + DAY + 15 * HOUR]];
    stub.calls.length = 0;
    const outcome = await sweep();
    expect(outcome).toMatchObject({ synced: 1, expired: 0, retry: 0 });
    const stored = await blocks();
    expect(stored.map((b) => [b.starts_at.toISOString(), b.ends_at.toISOString()])).toEqual([
      [new Date(BASE + 9 * HOUR).toISOString(), new Date(BASE + 10 * HOUR).toISOString()],
      [new Date(BASE + DAY + 14 * HOUR).toISOString(), new Date(BASE + DAY + 15 * HOUR).toISOString()],
    ]);
    expect(stored.every((b) => b.title === null && b.kind === 'caldav')).toBe(true);
    // Only reads: no PUT or DELETE while write-back is off, and the credential travelled in the header.
    expect(calls().every((c) => c.method === 'REPORT' && c.headers.authorization === BASIC)).toBe(true);
    expect((await connections())[0]).toMatchObject({ status: 'active' });
    expectNoSecrets();
  });

  it('writes a booking to the calendar when write-back is on and removes it when the booking is cancelled, under a name derived from the kernel id, private and with no attendee', async () => {
    expect((await rpc('calendar/setWriteBack', member, { connectionId, enabled: true })).body).toEqual({ connectionId, writeBack: true });
    const booking = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', $5, 'booking', $2) RETURNING id",
      [org.orgId, member.userId, new Date(BASE + 2 * DAY + 3 * HOUR).toISOString(), new Date(BASE + 2 * DAY + 3.5 * HOUR).toISOString(), 'Tư vấn: Nguyễn Lan'],
    );
    const eventId = String(booking.rows[0]?.id);
    stub.calls.length = 0;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const puts = calls().filter((c) => c.method === 'PUT');
    expect(puts).toHaveLength(1);
    const put = puts[0] as Call;
    expect(put.path).toMatch(new RegExp(`^${CAL_PATH}ludy-[0-9a-v]{52}\\.ics$`));
    expect(put.headers.authorization).toBe(BASIC);
    expect(put.headers['content-type']).toBe('text/calendar; charset=utf-8');
    expect(put.body).toContain('SUMMARY:Tư vấn: Nguyễn Lan');
    expect(put.body).toContain('CLASS:PRIVATE');
    expect(put.body).toContain(`DTSTART:${stampOf(BASE + 2 * DAY + 3 * HOUR)}`);
    expect(put.body).not.toMatch(/ATTENDEE|ORGANIZER|LOCATION|VALARM/);
    expect(stub.resources.size).toBe(1);
    const link = await sqlAdmin<{ state: string; external_id: string }>('SELECT state, external_id FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3', [org.orgId, connectionId, eventId]);
    expect(link.rows[0]).toMatchObject({ state: 'written' });
    expect(put.path).toBe(`${CAL_PATH}ludy-${link.rows[0]?.external_id}.ics`);
    // An unchanged booking costs no call: the next sync only reads.
    stub.calls.length = 0;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    expect(calls().some((c) => c.method === 'PUT' || c.method === 'DELETE')).toBe(false);
    // A cancelled booking is deleted from the calendar.
    await sqlAdmin("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [org.orgId, eventId]);
    stub.calls.length = 0;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    expect(calls().filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([put.path]);
    expect(stub.resources.size).toBe(0);
    expect((await sqlAdmin<{ state: string }>('SELECT state FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND event_id = $2', [org.orgId, eventId])).rows[0]).toMatchObject({ state: 'removed' });
    expect(await auditText()).not.toContain(PASSWORD);
    expectNoSecrets();
  });

  it('expires the connection when the server stops accepting the password, keeping the blocks, and never asks the server for anything it did not ask before', async () => {
    stub.hooks.failWith = { status: 401, body: `<error>${SERVER_WORDS}</error>` };
    expect(await runOne()).toMatchObject({ outcome: 'expired', reason: 'unauthorized' });
    expect((await connections())[0]).toMatchObject({ status: 'expired' });
    expect((await blocks()).length).toBe(2);
    expectNoSecrets();
  });

  it('disconnects without any call to the server (there is no grant to revoke): the blocks go at once, then the worker removes the password and the row, and the audit row says no revoke was made', async () => {
    // Connect again first: the expired one is brought back by a connect of the same account.
    stub.hooks.failWith = null;
    const again = await connectCaldav(member);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ connectionId, reconnected: true });
    stub.calls.length = 0;
    expect((await rpc('calendar/disconnect', member, { connectionId })).body).toEqual({ connectionId, disconnected: true });
    expect(await blocks()).toEqual([]);
    expect((await rpc('calendar/connections', member, {})).body).toEqual([]);
    expect(await sweep()).toMatchObject({ disconnected: 1 });
    expect(calls()).toHaveLength(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connectionId])).rowCount).toBe(0);
    expect((await sqlAdmin('SELECT 1 FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [org.orgId, connectionId])).rowCount).toBe(0);
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.finish_disconnect'", [org.orgId]);
    expect(audit.rows[0]?.detail).toMatchObject({ revoked: false, reason: 'no_provider_revoke' });
    expect(await auditText()).not.toContain(PASSWORD);
    expectNoSecrets();
  });

  it('cleans up leftover ludy-*.ics events on disconnect and when reconnecting a different calendar of the same user@host (#5521 item 3)', async () => {
    let clock = 1_500_000;
    const cleanupHttp = makeHttp(() => clock);
    stub.hooks.failWith = null;
    stub.resources.clear();
    // 1. Connect CAL_PATH, write an active booking, then disconnect: the worker deletes ludy-*.ics before finish_disconnect.
    const c1 = await connectCaldav(member, PASSWORD, CAL_PATH, cleanupHttp);
    expect(c1.status).toBe(200);
    const id1 = String(c1.body.connectionId);
    expect((await rpc('calendar/setWriteBack', member, { connectionId: id1, enabled: true }, { app: cleanupHttp })).status).toBe(200);
    const booking = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', $5, 'booking', $2) RETURNING id",
      [org.orgId, member.userId, new Date(BASE + 4 * DAY + 3 * HOUR).toISOString(), new Date(BASE + 4 * DAY + 3.5 * HOUR).toISOString(), 'Họp CalDAV Cleanup'],
    );
    const bookingId = String(booking.rows[0]?.id);
    connectionId = id1;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const [ics1] = [...stub.resources.keys()];
    expect(ics1).toMatch(new RegExp(`^${CAL_PATH}ludy-[0-9a-v]{52}\\.ics$`));
    stub.calls.length = 0;
    expect((await rpc('calendar/disconnect', member, { connectionId: id1 }, { app: cleanupHttp })).body).toEqual({ connectionId: id1, disconnected: true });
    expect(await sweep()).toMatchObject({ disconnected: 1 });
    expect(calls().filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([ics1]);
    expect(stub.resources.size).toBe(0);

    // 2. Reconnect CAL_PATH after disconnect (new connectionId), write the booking, then switch to ALT_CAL_PATH without disconnecting first.
    const c2 = await connectCaldav(member, PASSWORD, CAL_PATH, cleanupHttp);
    expect(c2.status).toBe(200);
    const id2 = String(c2.body.connectionId);
    expect(id2).not.toBe(id1);
    expect((await rpc('calendar/setWriteBack', member, { connectionId: id2, enabled: true }, { app: cleanupHttp })).status).toBe(200);
    connectionId = id2;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const [ics2] = [...stub.resources.keys()];
    expect(ics2).toMatch(new RegExp(`^${CAL_PATH}ludy-[0-9a-v]{52}\\.ics$`));

    // Switch to ALT_CAL_PATH under the same Lan@cal.example.test account: id2 retires to disconnecting, id3 starts active
    // with write_back reset to false (never auto-writing customer names to a different calendar without opt-in).
    const c3 = await connectCaldav(member, PASSWORD, ALT_CAL_PATH, cleanupHttp);
    expect(c3.status).toBe(200);
    const id3 = String(c3.body.connectionId);
    expect(id3).not.toBe(id2);
    expect(c3.body).toMatchObject({ reconnected: true });
    const rowsBeforeSweep = await connections();
    expect(rowsBeforeSweep.find((r) => r.id === id2)?.status).toBe('disconnecting');
    expect(rowsBeforeSweep.find((r) => r.id === id3)).toMatchObject({ status: 'active', write_back: false });

    // Sweep cleans up id2's ludy-*.ics in CAL_PATH and removes id2; explicit opt-in then writes bookingId to ALT_CAL_PATH.
    stub.calls.length = 0;
    expect(await sweep()).toMatchObject({ disconnected: 1, synced: 1 });
    expect(calls().filter((c) => c.method === 'DELETE' && c.path.startsWith(CAL_PATH)).map((c) => c.path)).toEqual([ics2]);
    expect(stub.resources.size).toBe(0);
    expect((await rpc('calendar/setWriteBack', member, { connectionId: id3, enabled: true }, { app: cleanupHttp })).status).toBe(200);
    connectionId = id3;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const remainingKeys = [...stub.resources.keys()];
    expect(remainingKeys).toHaveLength(1);
    expect(remainingKeys[0]).toMatch(new RegExp(`^${ALT_CAL_PATH}ludy-[0-9a-v]{52}\\.ics$`));

    // 3. Reconnecting the SAME ALT_CAL_PATH (and also a legacy NULL url_hash row) keeps id3 and leaves its ludy-*.ics intact.
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET url_hash = NULL WHERE org_id = $1 AND id = $2', [org.orgId, id3]);
    stub.calls.length = 0;
    const c3Again = await connectCaldav(member, PASSWORD, ALT_CAL_PATH, cleanupHttp);
    expect(c3Again.status).toBe(200);
    expect(c3Again.body).toMatchObject({ connectionId: id3, reconnected: true });
    expect(stub.resources.size).toBe(1);

    // 4. Disconnecting id3 and immediately reconnecting CAL_PATH before sweep still keeps id3 disconnecting until sweep deletes its .ics.
    clock += 61_000;
    expect((await rpc('calendar/disconnect', member, { connectionId: id3 }, { app: cleanupHttp })).body).toEqual({ connectionId: id3, disconnected: true });
    const c4 = await connectCaldav(member, PASSWORD, CAL_PATH, cleanupHttp);
    expect(c4.status).toBe(200);
    const id4 = String(c4.body.connectionId);
    expect(id4).not.toBe(id3);
    stub.calls.length = 0;
    expect(await sweep()).toMatchObject({ disconnected: 1, synced: 1 });
    expect(calls().filter((c) => c.method === 'DELETE' && c.path.startsWith(ALT_CAL_PATH)).map((c) => c.path)).toEqual([remainingKeys[0]]);
    expect(stub.resources.size).toBe(0);

    // 5. A cancelled booking whose DELETE failed transiently (state = 'error', synced_hash = 'deleted', even after attempts >= 6)
    // is still retired cleanly on URL switch, respects the per-connection lock during disconnect, and skips permanent 4xx on
    // one file while deleting the remaining events.
    expect((await rpc('calendar/setWriteBack', member, { connectionId: id4, enabled: true }, { app: cleanupHttp })).status).toBe(200);
    connectionId = id4;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const [ics4] = [...stub.resources.keys()];
    expect(ics4).toMatch(new RegExp(`^${CAL_PATH}ludy-[0-9a-v]{52}\\.ics$`));
    await sqlAdmin("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [org.orgId, bookingId]);
    stub.hooks.failDeleteWith = { status: 503, body: 'unavailable' };
    try {
      expect(await runOne()).toMatchObject({ outcome: 'synced' });
    } finally {
      stub.hooks.failDeleteWith = null;
    }
    await sqlAdmin(
      'UPDATE ludy_kernel.calendar_event_link SET attempts = 6 WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
      [org.orgId, id4, bookingId],
    );
    expect(stub.resources.has(ics4 as string)).toBe(true);

    // Switching URL when another booking is still unlinked never reuses id4, and retiring id4 deletes ics4 under lock.
    const c5 = await connectCaldav(member, PASSWORD, ALT_CAL_PATH, cleanupHttp);
    expect(c5.status).toBe(200);
    const id5 = String(c5.body.connectionId);
    expect(id5).not.toBe(id4);
    expect(c5.body).toMatchObject({ reconnected: true });

    // A contended connection lock returns retry('busy') without running disconnect cleanup or dropping id4.
    const busyDisconnect = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: { caldav: adapter },
      exclusive: async <T>(run: () => Promise<T>) => ({ ran: true as const, value: await run() }),
      lockConnection: async () => ({ ran: false }),
    });
    expect(busyDisconnect).toMatchObject({ retry: 1, disconnected: 0 });
    expect(stub.resources.has(ics4 as string)).toBe(true);

    stub.calls.length = 0;
    expect(await sweep()).toMatchObject({ disconnected: 1, synced: 1 });
    expect(calls().filter((c) => c.method === 'DELETE' && c.path.startsWith(CAL_PATH)).map((c) => c.path)).toEqual([ics4]);
    expect(stub.resources.size).toBe(0);

    // 6. A permanent 423 on one disconnecting .ics does not abort deletion of other .ics events on the same connection.
    const extraA = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', 'Họp A', 'booking', $2) RETURNING id",
      [org.orgId, member.userId, new Date(BASE + 5 * DAY + HOUR).toISOString(), new Date(BASE + 5 * DAY + 1.5 * HOUR).toISOString()],
    );
    const extraB = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', 'Họp B', 'booking', $2) RETURNING id",
      [org.orgId, member.userId, new Date(BASE + 5 * DAY + 3 * HOUR).toISOString(), new Date(BASE + 5 * DAY + 3.5 * HOUR).toISOString()],
    );
    const extraIds = [String(extraA.rows[0]?.id), String(extraB.rows[0]?.id)];
    expect((await rpc('calendar/setWriteBack', member, { connectionId: id5, enabled: true }, { app: cleanupHttp })).status).toBe(200);
    connectionId = id5;
    expect(await runOne()).toMatchObject({ outcome: 'synced' });
    const orderedLinks = await sqlAdmin<{ external_id: string }>(
      "SELECT external_id FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND state = 'written' AND event_id = ANY($3::uuid[]) ORDER BY id ASC",
      [org.orgId, id5, extraIds],
    );
    expect(orderedLinks.rows).toHaveLength(2);
    const lockedPath = `${ALT_CAL_PATH}ludy-${orderedLinks.rows[0]?.external_id}.ics`;
    expect((await rpc('calendar/disconnect', member, { connectionId: id5 }, { app: cleanupHttp })).body).toEqual({ connectionId: id5, disconnected: true });
    // A late 'written' link.record on a disconnecting connection is skipped (#5839), while disconnect cleanup's 'removed' update still runs (#5521).
    const lateWrite = await worker.execute<{ skipped?: boolean }>(
      'kernel.calendar.link.record',
      { connectionId: id5, eventId: extraIds[0], externalId: String(orderedLinks.rows[0]?.external_id), state: 'written', syncedHash: 'sha256:late' },
      { actor: system, orgId: org.orgId },
    );
    expect(lateWrite.skipped).toBe(true);
    stub.hooks.failDeleteWith = { status: 423, body: 'locked', path: lockedPath };
    try {
      expect(await sweep()).toMatchObject({ disconnected: 1 });
    } finally {
      stub.hooks.failDeleteWith = null;
    }
    // The locked first file stays on the server while the second file was deleted (and audited as 'removed') and id5 finished disconnecting.
    expect([...stub.resources.keys()]).toEqual([lockedPath]);
    const removedAudit = await sqlAdmin<{ n: string }>(
      "SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.link.record' AND detail->>'connection_id' = $2 AND detail->>'state' = 'removed'",
      [org.orgId, id5],
    );
    expect(Number(removedAudit.rows[0]?.n)).toBeGreaterThanOrEqual(1);
    stub.resources.clear();

    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = ANY($2::uuid[])', [org.orgId, [bookingId, ...extraIds]]);
    expectNoSecrets();
  });

  it('stores an org-keyed HMAC url_hash and preserves connection identity across credential key rotation (#5977)', async () => {
    const keyedHttp = makeHttp(() => 2_000_000);
    const created2 = await rpc('org/create', member, { name: 'Công ty CalDAV Keyed Hash', idempotencyKey: randomUUID() }, { slug: null, app: keyedHttp });
    expect(created2.status).toBe(200);
    const org2 = { slug: String(created2.body?.slug), orgId: String(created2.body?.orgId) };

    const calUrl = `https://${HOST}${CAL_PATH}`;
    const unsalted = sha256Hex(calUrl);

    const c1 = await rpc('calendar/connectCaldav', member, connectInput(PASSWORD, CAL_PATH), { app: keyedHttp });
    expect(c1.status).toBe(200);
    const connId1 = String(c1.body.connectionId);

    const c2 = await rpc('calendar/connectCaldav', member, connectInput(PASSWORD, CAL_PATH), { app: keyedHttp, slug: org2.slug });
    expect(c2.status).toBe(200);
    const connId2 = String(c2.body.connectionId);

    const hashRow1 = (await sqlAdmin<{ url_hash: string | null }>('SELECT url_hash FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connId1])).rows[0];
    const hashRow2 = (await sqlAdmin<{ url_hash: string | null }>('SELECT url_hash FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org2.orgId, connId2])).rows[0];

    const [root1] = vault.deriveKeys('crove.keyed-hash.root.v1');
    const expectedHash1 = keyedHash(root1!.key, org.orgId, 'calendar_connection.url', unsalted);
    const expectedHash2 = keyedHash(root1!.key, org2.orgId, 'calendar_connection.url', unsalted);
    root1!.key.fill(0);

    expect(hashRow1?.url_hash).toBe(expectedHash1);
    expect(hashRow1?.url_hash).not.toBe(unsalted);
    expect(hashRow2?.url_hash).toBe(expectedHash2);
    expect(hashRow2?.url_hash).not.toBe(hashRow1?.url_hash);

    // Pre-upgrade legacy unsalted SHA-256 row: reconnecting the same URL preserves connId1 and upgrades url_hash to the keyed HMAC.
    await sqlAdmin('UPDATE ludy_kernel.calendar_connection SET url_hash = $3 WHERE org_id = $1 AND id = $2', [org.orgId, connId1, unsalted]);
    const c1FromLegacy = await rpc('calendar/connectCaldav', member, connectInput(PASSWORD, CAL_PATH), { app: keyedHttp });
    expect(c1FromLegacy.status).toBe(200);
    expect(c1FromLegacy.body).toMatchObject({ connectionId: connId1, reconnected: true });
    const upgradedRow1 = (await sqlAdmin<{ url_hash: string | null; status: string }>('SELECT url_hash, status FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connId1])).rows[0];
    expect(upgradedRow1).toEqual({ url_hash: expectedHash1, status: 'active' });

    // 1. Renewing during sync after key rotation (before reseal sweep) updates url_hash on connId2 alongside the new envelope.
    const nextVaultKey = parseVaultKey(randomBytes(32).toString('base64'));
    const rotatedVault = new CredentialVault([nextVaultKey, primaryVaultKey]);
    const [nextRoot] = rotatedVault.deriveKeys('crove.keyed-hash.root.v1');
    const expectedRotatedHash1 = keyedHash(nextRoot!.key, org.orgId, 'calendar_connection.url', unsalted);
    const expectedRotatedHash2 = keyedHash(nextRoot!.key, org2.orgId, 'calendar_connection.url', unsalted);
    nextRoot!.key.fill(0);

    await sqlAdmin("UPDATE ludy_kernel.calendar_connection SET expires_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2", [org2.orgId, connId2]);
    expect(await runCalendarSync({ runtime: worker, broker: rotatedVault, adapters: { caldav: adapter } }, { orgId: org2.orgId, connectionId: connId2 })).toMatchObject({ outcome: 'synced' });
    const refreshedRow2 = (await sqlAdmin<{ url_hash: string | null; status: string }>('SELECT url_hash, status FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org2.orgId, connId2])).rows[0];
    expect(refreshedRow2).toEqual({ url_hash: expectedRotatedHash2, status: 'active' });

    // 2. Resealing remaining old-key credentials updates url_hash on connId1 alongside the envelope.
    const resealOutcome = await resealCredentials({ runtime: worker, broker: rotatedVault, workerDb });
    expect(resealOutcome.resealed).toBe(1);
    const resealedRow1 = (await sqlAdmin<{ url_hash: string | null; status: string }>('SELECT url_hash, status FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connId1])).rows[0];
    expect(resealedRow1).toEqual({ url_hash: expectedRotatedHash1, status: 'active' });

    // 3. Once the previous key is retired, reconnecting the same URL in both orgs preserves connId1 and connId2.
    const newKeyOnlyVault = new CredentialVault([nextVaultKey]);
    const newKeyOnlyHttp = makeHttp(() => 2_000_000, newKeyOnlyVault);
    const c1AfterRetireOldKey = await rpc('calendar/connectCaldav', member, connectInput(PASSWORD, CAL_PATH), { app: newKeyOnlyHttp });
    expect(c1AfterRetireOldKey.status).toBe(200);
    expect(c1AfterRetireOldKey.body).toMatchObject({ connectionId: connId1, reconnected: true });
    const c2AfterRetireOldKey = await rpc('calendar/connectCaldav', member, connectInput(PASSWORD, CAL_PATH), { app: newKeyOnlyHttp, slug: org2.slug });
    expect(c2AfterRetireOldKey.status).toBe(200);
    expect(c2AfterRetireOldKey.body).toMatchObject({ connectionId: connId2, reconnected: true });
    const afterRow1 = (await sqlAdmin<{ url_hash: string | null; status: string }>('SELECT url_hash, status FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connId1])).rows[0];
    expect(afterRow1).toEqual({ url_hash: expectedRotatedHash1, status: 'active' });

    // 4. Personal-data finder/export matches calendar_connection by external_account but omits sensitive url_hash.
    const pdRes = await rpc('org/personalData', member, { value: ACCOUNT }, { app: newKeyOnlyHttp, slug: org2.slug });
    expect(pdRes.status).toBe(200);
    const calMatches = (pdRes.body.matches as Array<{ column: string; rowId: string | null; row: Record<string, unknown> }>).filter(
      (m) => m.column === 'ludy_kernel.calendar_connection.external_account' && m.rowId === connId2,
    );
    expect(calMatches).toHaveLength(1);
    expect(Object.hasOwn(calMatches[0]!.row, 'url_hash')).toBe(false);
    expect(JSON.stringify(pdRes.body)).not.toContain(expectedRotatedHash2);

    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org.orgId, connId1]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [org2.orgId, connId2]);
  });
});
