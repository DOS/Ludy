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
import { CredentialVault, Runtime, parseVaultKey, type BlobStore } from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { runCalendarSync, syncCalendars } from '../src/calendar-sync.ts';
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
const multistatus = (props: string) =>
  `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>${CAL_PATH}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
const CALENDAR_PROPS = '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Lịch của Lan</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>';

// A CalDAV server, as a script: the calendar and its free-busy answer, and PUT and DELETE of booking resources, all behind the one password. An address or a method it does not know is logged apart AND thrown.
function caldavServer() {
  const calls: Call[] = [];
  const unexpected: string[] = [];
  const resources = new Map<string, string>();
  const hooks = {
    // The free-busy answer: the busy periods the next reads give.
    busy: [] as Array<[number, number]>,
    // Answered to every request until the test clears it: the server's own refusal, with words that must not travel.
    failWith: null as { status: number; body: string } | null,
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
    if (headers.authorization !== BASIC) return reply(401, `<error>${SERVER_WORDS} ${USERNAME}@${HOST}</error>`);
    if (call.method === 'PROPFIND' && u.pathname === CAL_PATH) return reply(207, multistatus(CALENDAR_PROPS));
    if (call.method === 'REPORT' && u.pathname === CAL_PATH) {
      const periods = hooks.busy.map(([a, b]) => `FREEBUSY:${stampOf(a)}/${stampOf(b)}`);
      return reply(200, ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', ...periods, 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n'), 'text/calendar');
    }
    if (call.method === 'PUT' && u.pathname.startsWith(CAL_PATH) && u.pathname.endsWith('.ics')) {
      const had = resources.has(u.pathname);
      resources.set(u.pathname, call.body ?? '');
      return reply(had ? 204 : 201);
    }
    if (call.method === 'DELETE' && u.pathname.startsWith(CAL_PATH)) return reply(resources.delete(u.pathname) ? 204 : 404);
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
  let worker: Runtime;
  let workerDb: ReturnType<typeof createDb>;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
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
  async function rpc(path: string, who: Account, input: unknown, options: { slug?: string | null } = {}) {
    const slug = options.slug === undefined ? org.slug : options.slug;
    const response = await http.request(`/api/rpc/${path}`, {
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
  const connectInput = (password = PASSWORD) => ({ serverUrl: `https://${HOST}${CAL_PATH}`, username: USERNAME, password });
  const connectCaldav = (who: Account, password = PASSWORD) => rpc('calendar/connectCaldav', who, connectInput(password));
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
    http = createHttpApp({
      config,
      runtime: api,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
      channels: { broker: vault, publicUrl: 'https://app.example.test', calendars: { caldav: adapter } } as never,
    });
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
    expect(done.body).toMatchObject({ displayName: 'Lịch của Lan (cal.example.test)', reconnected: false });
    connectionId = String(done.body.connectionId);
    // The server was asked to find the calendar and for the busy times, with the credential in the header only.
    expect(calls().map((c) => `${c.method} ${c.path}`)).toEqual([`PROPFIND ${CAL_PATH}`, `REPORT ${CAL_PATH}`]);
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
});
