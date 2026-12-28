// SPDX-License-Identifier: AGPL-3.0-only
// Outside calendars (#2123, part of #1374) on PostgreSQL 17: a member connects an account, its tokens are sealed and only
// the worker reads them, the sync replaces a connection's busy blocks as a set, and a block takes slots away without
// carrying a title. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CalendarAdapter, CalendarWriteResult } from '@ludy/channel';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { LIVE_CONNECTION_PER_MINUTE, LIVE_ORG_PER_MINUTE, createOrg, kernelCommands, kernelQueries, upsertIdentity, writeBackBackoffMs, writeBackEventId, writeBackHash, type SealedCalendarCredential, type WriteBackAction } from '@ludy/kernel';
import { GOOGLE_CALENDAR_EVENTS_READ_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE, CALDAV_WRITE_SCOPE, MICROSOFT_CALENDAR_READ_SCOPE, MICROSOFT_CALENDAR_WRITE_SCOPE, calendarBinding, isVietnamHoliday, weekdayOf, zonedDate, zonedInstant } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey } from '@ludy/kernel-runtime';
import { runCalendarWriteBack } from '../src/calendar-sync.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;

// The next working day (Vietnam time, Monday to Friday, not a public holiday) at least two days from now.
function nextWorkday(): string {
  let date = zonedDate(VN, Date.now() + 2 * DAY);
  while (weekdayOf(date) > 5 || isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();
const dayRange = (date: string) => ({ from: at(date, 0), to: at(date, 1440) });

suite('outside calendars on PostgreSQL (#2123)', () => {
  const dbName = `ludy_test_calendar_conn_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'calendar-test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) => upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@calconn.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const other = await person('other');
    const viewer = await person('viewer');
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, member, other, viewer]),
    );
    const exec = <T>(user: string, command: string, input: unknown) => api.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) => api.query<T>(name, input, { actor: asUser(user), orgId });
    const sys = <T>(command: string, input: unknown) => worker.execute<T>(command, input, { actor: system, orgId });
    const sysQuery = <T>(name: string, input: unknown) => worker.query<T>(name, input, { actor: system, orgId });
    return { orgId, owner, member, other, viewer, exec, query, sys, sysQuery };
  }

  type Org = Awaited<ReturnType<typeof org>>;

  async function connect(o: Org, user: string, account = `${randomUUID().slice(0, 8)}@gmail.test`, secret = JSON.stringify({ accessToken: 'access-1', refreshToken: 'refresh-1' }), scopes = ['https://www.googleapis.com/auth/calendar.freebusy']) {
    const sealed = vault.seal(secret, calendarBinding(o.orgId, 'google', account));
    const done = await o.exec<{ connectionId: string; reconnected: boolean }>(user, 'kernel.calendar.connect', {
      provider: 'google',
      externalAccount: account,
      displayName: account,
      scopes,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    return { ...done, account };
  }

  const busy = (day: string, from: number, to: number) => ({ start: at(day, from), end: at(day, to) });
  // A connection that may write: the grant carries the events scope as well.
  const connectWriter = (o: Org, user: string, account?: string) => connect(o, user, account, undefined, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE]);
  // A confirmed booking's calendar event on a member's calendar, as the crm booking command writes it.
  async function bookingEvent(o: Org, user: string, day: string, from: number, to: number, title = 'Tư vấn: Lan') {
    const r = await admin((cl) =>
      cl.query<{ id: string }>(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', $5, 'booking', $2) RETURNING id",
        [o.orgId, user, at(day, from), at(day, to), title],
      ),
    );
    return (r.rows[0] as { id: string }).id;
  }
  const plan = async (o: Org, connectionId: string, now?: Date) => (await o.sysQuery<{ actions: WriteBackAction[] }>('kernel.calendar.writeback_plan', { connectionId, ...(now ? { now: now.toISOString() } : {}) })).actions;
  const record = (o: Org, connectionId: string, a: WriteBackAction, state: 'written' | 'removed' | 'error', error?: string) =>
    o.sys('kernel.calendar.link.record', { connectionId, eventId: a.eventId, externalId: a.externalId, state, syncedHash: a.hash, ...(error ? { error } : {}) });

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
    const as = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: as('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: as('ludy_worker', 'test-worker-pw'), max: 4 });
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

  it('lets a member connect their own account, shows it to nobody else, and refuses a viewer', async () => {
    const o = await org();
    const mine = await connect(o, o.member);
    expect(mine.reconnected).toBe(false);
    const list = await o.query<{ id: string; provider: string; displayName: string; status: string; lastSyncedAt: string | null; writeBack: boolean }[]>(o.member, 'kernel.calendar.connections', {});
    expect(list).toMatchObject([{ id: mine.connectionId, provider: 'google', displayName: mine.account, status: 'active', lastSyncedAt: null, writeBack: false }]);
    // A colleague, an owner and an admin see none of it: the row policy keeps a calendar to its member.
    expect(await o.query(o.other, 'kernel.calendar.connections', {})).toEqual([]);
    expect(await o.query(o.owner, 'kernel.calendar.connections', {})).toEqual([]);
    // Connecting the same account again is a reconnect of the same row.
    const again = await connect(o, o.member, mine.account);
    expect(again).toMatchObject({ connectionId: mine.connectionId, reconnected: true });
    await expect(connect(o, o.viewer)).rejects.toMatchObject({ status: 403 });
    // Someone else's connection is not found, not forbidden: a member cannot learn which ids exist.
    await expect(o.exec(o.other, 'kernel.calendar.disconnect', { connectionId: mine.connectionId })).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
  });

  it('seals the tokens: the API never reads them back, the worker opens them under their binding only', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await expect(o.query(o.member, 'kernel.calendar.credential', { connectionId: c.connectionId })).rejects.toMatchObject({ status: 403 });
    const sealed = await o.sysQuery<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: c.connectionId });
    expect(sealed).toMatchObject({ provider: 'google', externalAccount: c.account });
    const open = (orgId: string, account: string) => vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(orgId, 'google', account));
    expect(JSON.parse(open(o.orgId, c.account))).toEqual({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    expect(() => open(randomUUID(), c.account)).toThrow();
    expect(() => open(o.orgId, 'someone-else@gmail.test')).toThrow();
    // No Ludy login role holds a grant on the credential table, and the audit trail holds no token.
    const grants = await admin((cl) =>
      cl.query<{ role: string }>(
        `SELECT r AS role FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']) r
         CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p WHERE has_table_privilege(r, 'ludy_kernel.calendar_credential', p)`,
      ),
    );
    expect(grants.rows).toEqual([]);
    const audit = await admin((cl) => cl.query<{ text: string }>("SELECT detail::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1", [o.orgId]));
    expect(audit.rows.map((r) => r.text).join('\n')).not.toMatch(/access-1|refresh-1|envelope/);
  });

  it('gives each member their own connection for the same account', async () => {
    const o = await org();
    const mine = await connect(o, o.member, 'shared@gmail.test');
    const theirs = await connect(o, o.other, 'shared@gmail.test');
    expect(theirs.connectionId).not.toBe(mine.connectionId);
    expect(theirs.reconnected).toBe(false);
  });

  it('starts and finishes a connect attempt once, for the same member and a calendar provider only', async () => {
    const o = await org();
    const hash = `sha256:${randomBytes(32).toString('hex')}`;
    const verifier = randomBytes(48).toString('base64url');
    await o.exec(o.member, 'kernel.calendar.oauth_begin', { provider: 'google_calendar', stateHash: hash, codeVerifier: verifier });
    // Another member, or another provider, cannot finish it, and one answer covers both.
    await expect(o.exec(o.other, 'kernel.calendar.oauth_consume', { provider: 'google_calendar', stateHash: hash })).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    await expect(o.exec(o.member, 'kernel.calendar.oauth_consume', { provider: 'microsoft_calendar', stateHash: hash })).rejects.toMatchObject({ code: 'OAUTH_STATE_INVALID' });
    expect(await o.exec(o.member, 'kernel.calendar.oauth_consume', { provider: 'google_calendar', stateHash: hash })).toEqual({ codeVerifier: verifier });
    await expect(o.exec(o.member, 'kernel.calendar.oauth_consume', { provider: 'google_calendar', stateHash: hash })).rejects.toMatchObject({ code: 'OAUTH_STATE_USED' });
    // The verifier is wiped with the consume; a viewer cannot start one.
    const row = await admin((c) => c.query<{ code_verifier: string | null }>('SELECT code_verifier FROM ludy_kernel.oauth_state WHERE state_hash = $1', [hash]));
    expect(row.rows[0]?.code_verifier).toBeNull();
    await expect(o.exec(o.viewer, 'kernel.calendar.oauth_begin', { provider: 'google_calendar', stateHash: `sha256:${randomBytes(32).toString('hex')}`, codeVerifier: null })).rejects.toMatchObject({ status: 403 });
  });

  it('replaces a connection\'s busy blocks as a set, and a block takes slots away without a title', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const day = nextWorkday();
    const range = dayRange(day);
    const slots = () => o.query<{ start: string; end: string }[]>(o.member, 'kernel.calendar.slots', { ...range, durationMin: 30 });
    const before = await slots();
    expect(before.length).toBeGreaterThan(0);
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    const first = await o.sys<{ replaced: boolean; added: number; removed: number }>('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 1020)] });
    expect(first).toMatchObject({ replaced: true, added: 1, removed: 0 });
    expect(await slots()).toEqual([]);
    // The same answer again changes nothing; a different one swaps exactly the difference.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 1020)] })).toMatchObject({ added: 0, removed: 0 });
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 600)] })).toMatchObject({ added: 1, removed: 1 });
    expect((await slots()).length).toBeLessThan(before.length);
    expect((await slots()).length).toBeGreaterThan(0);
    // Only start and end are kept: no title, and the kind names the provider.
    const stored = await admin((cl) => cl.query<{ title: string | null; kind: string; source_id: string }>('SELECT title, kind, source_id FROM ludy_kernel.calendar_event WHERE source_id = $1', [c.connectionId]));
    expect(stored.rows).toEqual([{ title: null, kind: 'google', source_id: c.connectionId }]);
    // The member sees the block on their calendar and cannot cancel it by hand.
    const mine = await o.query<{ events: { id: string; kind: string; title: string | null }[] }>(o.member, 'kernel.calendar.get', range);
    const block = mine.events.find((e) => e.kind === 'google');
    expect(block).toMatchObject({ title: null });
    await expect(o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: (block as { id: string }).id })).rejects.toMatchObject({ code: 'CALENDAR_EVENT_IS_EXTERNAL' });
    // The last sync is noted on the connection.
    const list = await o.query<{ lastSyncedAt: string | null }[]>(o.member, 'kernel.calendar.connections', {});
    expect(list[0]?.lastSyncedAt).not.toBeNull();
  });

  it('merges overlapping intervals and cuts one longer than a block into pieces', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const day = nextWorkday();
    const from = at(day, 0);
    const to = new Date(Date.parse(from) + 90 * DAY).toISOString();
    const long = { start: at(day, 0), end: new Date(Date.parse(at(day, 0)) + 70 * DAY).toISOString() };
    const done = await o.sys<{ added: number }>('kernel.calendar.busy_replace', { connectionId: c.connectionId, from, to, busy: [long, busy(day, 600, 660), busy(day, 630, 700)] });
    // One merged interval of 70 days: three pieces of at most 30 days.
    expect(done.added).toBe(3);
  });

  it('disconnects in two steps: the blocks go and the member loses it at once, the worker revokes the grant, then the token and the row go', async () => {
    const o = await org();
    const a = await connect(o, o.member);
    const b = await connect(o, o.other);
    const day = nextWorkday();
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    await o.sys('kernel.calendar.busy_replace', { connectionId: a.connectionId, ...window, busy: [busy(day, 480, 540)] });
    await o.sys('kernel.calendar.busy_replace', { connectionId: b.connectionId, ...window, busy: [busy(day, 480, 540)] });
    expect(await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: a.connectionId })).toEqual({ connectionId: a.connectionId, disconnected: true });
    // Step 1: the member's list and the slots are clean at once; a block of another connection stays.
    expect(await o.query(o.member, 'kernel.calendar.connections', {})).toEqual([]);
    const left = await admin((cl) => cl.query<{ source_id: string }>('SELECT source_id FROM ludy_kernel.calendar_event WHERE org_id = $1 AND source_id IS NOT NULL', [o.orgId]));
    expect(left.rows.map((r) => r.source_id)).toEqual([b.connectionId]);
    // The token is still sealed, for the worker to revoke the grant with: the API cannot, so it could not revoke here.
    const sealed = await o.sysQuery<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: a.connectionId });
    expect(JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(o.orgId, 'google', a.account)))).toEqual({ accessToken: 'access-1', refreshToken: 'refresh-1' });
    // A sync of it stores nothing and a failure note does not bring it back; asking twice changes nothing.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: a.connectionId, ...window, busy: [busy(day, 600, 660)] })).toMatchObject({ replaced: false });
    expect(await o.sys('kernel.calendar.mark_failed', { connectionId: a.connectionId, status: 'expired', reason: 'refused (x)' })).toMatchObject({ marked: false });
    expect(await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: a.connectionId })).toMatchObject({ disconnected: true });
    // The worker's list names it as disconnecting; only the system finishes it.
    const due = await workerPool.query<{ connection_id: string }>('SELECT connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [o.orgId]);
    expect(due.rows.map((r) => r.connection_id).sort()).toEqual([a.connectionId, b.connectionId].sort());
    const states = await Promise.all([a, b].map((c) => o.sysQuery<{ status: string }>('kernel.calendar.connection_state', { connectionId: c.connectionId })));
    expect(states.map((s) => s.status)).toEqual(['disconnecting', 'active']);
    await expect(o.exec(o.member, 'kernel.calendar.finish_disconnect', { connectionId: a.connectionId, revoked: true })).rejects.toMatchObject({ status: 403 });
    // Step 2.
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: a.connectionId, revoked: true })).toEqual({ connectionId: a.connectionId, finished: true });
    const creds = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [o.orgId, a.connectionId]));
    expect(creds.rowCount).toBe(0);
    const rows = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [o.orgId, a.connectionId]));
    expect(rows.rowCount).toBe(0);
    // The audit row says whether the grant was revoked.
    const audit = await admin((cl) => cl.query<{ detail: { revoked?: boolean } }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.finish_disconnect'", [o.orgId]));
    expect(audit.rows[0]?.detail).toMatchObject({ revoked: true });
  });

  it('removes an expired connection at once (its token is gone, nothing to revoke) and finishes only a disconnecting one', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await o.sys('kernel.calendar.mark_failed', { connectionId: c.connectionId, status: 'expired', reason: 'refused (invalid_grant)' });
    expect(await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId })).toMatchObject({ disconnected: true });
    const gone = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [o.orgId, c.connectionId]));
    expect(gone.rowCount).toBe(0);
    // An active connection is not finished by the worker's command: a member who connected again keeps it.
    const kept = await connect(o, o.member);
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: kept.connectionId, revoked: false, reason: 'owner_left' })).toMatchObject({ finished: false });
    expect(await o.query<unknown[]>(o.member, 'kernel.calendar.connections', {})).toHaveLength(1);
  });

  it('leaves a newer disconnect for the next sweep when an older one ended without a revoke', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    const seen = await o.sysQuery<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: c.connectionId });
    // The member connects again and disconnects again while the worker waits on Google for the older one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await connect(o, o.member, c.account, JSON.stringify({ accessToken: 'access-6', refreshToken: 'refresh-6' }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    // The older one gave up: it must not delete the newer one's token before the worker has tried to revoke it.
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: false, reason: 'revoke_failed', ifVersion: seen.updatedAt })).toMatchObject({ finished: false });
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: c.connectionId })).resolves.toMatchObject({ provider: 'google' });
    // After a revoke the whole grant is gone, the newer token's too: it finishes.
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: true, ifVersion: seen.updatedAt })).toMatchObject({ finished: true });
  });

  it('keeps a connection the member connected again while its revoke was pending', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    const again = await connect(o, o.member, c.account, JSON.stringify({ accessToken: 'access-4', refreshToken: 'refresh-4' }));
    expect(again).toMatchObject({ connectionId: c.connectionId, reconnected: true });
    // Active again: the worker's finish does nothing, and it shows in the list.
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: true })).toMatchObject({ finished: false });
    expect(await o.query<unknown[]>(o.member, 'kernel.calendar.connections', {})).toHaveLength(1);
  });

  it('still hands the worker the token of a disconnecting connection whose member left, was demoted or was disabled', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    await admin((cl) => cl.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.member]));
    // The revoke is the one use the token has there, so it is handed out whatever became of the member.
    const sealed = await o.sysQuery<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: c.connectionId });
    expect(JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(o.orgId, 'google', c.account)))).toMatchObject({ refreshToken: 'refresh-1' });
    const due = await workerPool.query<{ connection_id: string }>('SELECT connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [o.orgId]);
    expect(due.rows).toEqual([{ connection_id: c.connectionId }]);
    expect(await o.sysQuery('kernel.calendar.connection_state', { connectionId: c.connectionId })).toMatchObject({ status: 'disconnecting' });
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: true })).toMatchObject({ finished: true });
  });

  it('hands the token of a disconnecting connection to the worker for a demoted or disabled member, and an active one still refuses', async () => {
    const o = await org();
    const viewerDemoted = await connect(o, o.member);
    const disabled = await connect(o, o.other);
    const stillActive = await connect(o, o.owner);
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: viewerDemoted.connectionId });
    await o.exec(o.other, 'kernel.calendar.disconnect', { connectionId: disabled.connectionId });
    await admin((cl) => cl.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.member]));
    await admin((cl) => cl.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.other]));
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: viewerDemoted.connectionId })).resolves.toMatchObject({ provider: 'google' });
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: disabled.connectionId })).resolves.toMatchObject({ provider: 'google' });
    // A refresh and a sync of a disconnecting connection are refused: it is the revoke's token only.
    const state = await o.sysQuery<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: viewerDemoted.connectionId });
    const next = vault.seal(JSON.stringify({ accessToken: 'x', refreshToken: 'y' }), calendarBinding(o.orgId, 'google', viewerDemoted.account));
    expect(await o.sys('kernel.calendar.refresh', { connectionId: viewerDemoted.connectionId, ifVersion: state.updatedAt, expiresAt: null, credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') } })).toMatchObject({ refreshed: false });
    // An active connection of a member who is still in the org is as before.
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: stillActive.connectionId })).resolves.toMatchObject({ provider: 'google' });
  });

  it('expires a connection the member connected again while the worker was revoking the old grant', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    const seen = await o.sysQuery<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: c.connectionId });
    // The member connects again after the worker read the state, then Google's revoke ends the whole grant.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await connect(o, o.member, c.account, JSON.stringify({ accessToken: 'access-5', refreshToken: 'refresh-5' }));
    expect(await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: true, ifVersion: seen.updatedAt })).toMatchObject({ finished: false });
    const list = await o.query<{ status: string; statusReason: string | null }[]>(o.member, 'kernel.calendar.connections', {});
    expect(list[0]).toMatchObject({ status: 'expired' });
    const sealedLeft = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [o.orgId, c.connectionId]));
    expect(sealedLeft.rowCount).toBe(0);
  });

  it('expires a refused connection (dropping its token, keeping its blocks) and notes a passing failure', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const day = nextWorkday();
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 540)] });
    await o.sys('kernel.calendar.mark_failed', { connectionId: c.connectionId, status: 'retry', reason: 'sync failed (503)' });
    let list = await o.query<{ status: string; statusReason: string | null }[]>(o.member, 'kernel.calendar.connections', {});
    expect(list[0]).toMatchObject({ status: 'active', statusReason: 'sync failed (503)' });
    // The next good sync clears the note.
    await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 540)] });
    list = await o.query(o.member, 'kernel.calendar.connections', {});
    expect(list[0]).toMatchObject({ status: 'active', statusReason: null });
    await o.sys('kernel.calendar.mark_failed', { connectionId: c.connectionId, status: 'expired', reason: 'refused (invalid_grant)' });
    list = await o.query(o.member, 'kernel.calendar.connections', {});
    expect(list[0]).toMatchObject({ status: 'expired' });
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: c.connectionId })).rejects.toMatchObject({ code: 'CALENDAR_NOT_ACTIVE' });
    // The refusal above comes before the credential lookup: the row itself is what must be gone.
    const sealedLeft = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [o.orgId, c.connectionId]));
    expect(sealedLeft.rowCount).toBe(0);
    // Its blocks stay, so time that may still be busy is not offered; a sync of an expired connection stores nothing.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [] })).toMatchObject({ replaced: false });
    const blocks = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_event WHERE source_id = $1', [c.connectionId]));
    expect(blocks.rowCount).toBe(1);
    // Connecting again brings it back, with a new token.
    const again = await connect(o, o.member, c.account, JSON.stringify({ accessToken: 'access-2', refreshToken: 'refresh-2' }));
    expect(again).toMatchObject({ connectionId: c.connectionId, reconnected: true });
    list = await o.query(o.member, 'kernel.calendar.connections', {});
    expect(list[0]).toMatchObject({ status: 'active', statusReason: null });
  });

  it('renews a token only against the version it started from', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const state = await o.sysQuery<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: c.connectionId });
    const next = vault.seal(JSON.stringify({ accessToken: 'access-9', refreshToken: 'refresh-9' }), calendarBinding(o.orgId, 'google', c.account));
    const command = { connectionId: c.connectionId, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), credential: { keyId: next.keyId, envelope: next.envelope.toString('base64') } };
    expect(await o.sys('kernel.calendar.refresh', { ...command, ifVersion: state.updatedAt })).toMatchObject({ refreshed: true });
    // The same version is now stale: a reconnect or another refresh moved it.
    expect(await o.sys('kernel.calendar.refresh', { ...command, ifVersion: state.updatedAt })).toMatchObject({ refreshed: false });
    await expect(o.exec(o.member, 'kernel.calendar.refresh', { ...command, ifVersion: state.updatedAt })).rejects.toMatchObject({ status: 403 });
  });

  it('marks a connection failed only against the version the caller saw', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const state = await o.sysQuery<{ updatedAt: string }>('kernel.calendar.connection_state', { connectionId: c.connectionId });
    // The member connects again: a newer version, and a refusal of the old token must leave it alone.
    await connect(o, o.member, c.account, JSON.stringify({ accessToken: 'access-3', refreshToken: 'refresh-3' }));
    expect(await o.sys('kernel.calendar.mark_failed', { connectionId: c.connectionId, status: 'expired', reason: 'refused (invalid_token)', ifVersion: state.updatedAt })).toMatchObject({ marked: false });
    const list = await o.query<{ status: string }[]>(o.member, 'kernel.calendar.connections', {});
    expect(list[0]?.status).toBe('active');
    const sealed = await o.sysQuery<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: c.connectionId });
    expect(JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(o.orgId, 'google', c.account)))).toEqual({ accessToken: 'access-3', refreshToken: 'refresh-3' });
  });

  it('drops the blocks that ended before the window with the sync that moved past them', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    const day = nextWorkday();
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    // A block of last week, put there as the sync of last week left it.
    await admin((cl) =>
      cl.query(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, kind, source_id, external_id, created_by) VALUES ($1, $2, now() - interval '20 days', now() - interval '20 days' + interval '1 hour', 'UTC', 'google', $3, 'old-block', $2)",
        [o.orgId, o.member, c.connectionId],
      ),
    );
    await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 480, 540)] });
    const left = await admin((cl) => cl.query<{ external_id: string }>('SELECT external_id FROM ludy_kernel.calendar_event WHERE source_id = $1', [c.connectionId]));
    expect(left.rows.map((r) => r.external_id)).not.toContain('old-block');
    expect(left.rowCount).toBe(1);
  });

  it('lets a member demoted to viewer still disconnect their own calendar', async () => {
    const o = await org();
    const c = await connect(o, o.member);
    await admin((cl) => cl.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.member]));
    expect(await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId })).toEqual({ connectionId: c.connectionId, disconnected: true });
  });

  it('turns write-back on only for the owner of a connection whose grant carries the events scope', async () => {
    const o = await org();
    const plain = await connect(o, o.member);
    const writer = await connectWriter(o, o.member);
    await expect(o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: plain.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_SCOPE_MISSING' });
    await expect(o.exec(o.other, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
    expect(await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).toEqual({ connectionId: writer.connectionId, writeBack: true });
    const list = await o.query<{ id: string; writeBack: boolean; canWriteBack: boolean }[]>(o.member, 'kernel.calendar.connections', {});
    expect(Object.fromEntries(list.map((c) => [c.id, [c.writeBack, c.canWriteBack]]))).toEqual({ [plain.connectionId]: [false, false], [writer.connectionId]: [true, true] });
    // Off is always allowed; an expired connection cannot be turned on.
    expect(await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: false })).toMatchObject({ writeBack: false });
    await o.sys('kernel.calendar.mark_failed', { connectionId: writer.connectionId, status: 'expired', reason: 'refused (invalid_grant)' });
    await expect(o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_NOT_ACTIVE' });
    // Viewers have no calendar to write to.
    await expect(o.exec(o.viewer, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).rejects.toMatchObject({ status: 403 });
  });

  // An Outlook connection (C6c, #2125): the grant names Microsoft's permissions, and only Calendars.ReadWrite (not the read, not Google's events scope) lets it write.
  const connectOutlook = async (o: Org, user: string, scopes: string[]) => {
    const account = `${randomUUID().slice(0, 8)}@outlook.test`;
    const sealed = vault.seal(JSON.stringify({ accessToken: 'access-1', refreshToken: 'refresh-1' }), calendarBinding(o.orgId, 'microsoft', account));
    const done = await o.exec<{ connectionId: string }>(user, 'kernel.calendar.connect', {
      provider: 'microsoft',
      externalAccount: account,
      displayName: account,
      scopes,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
    return done;
  };

  it('lets an Outlook connection write back only with Calendars.ReadWrite, and plans, lists and shows it like a Google one (C6c, #2125)', async () => {
    const o = await org();
    const day = nextWorkday();
    const reader = await connectOutlook(o, o.member, ['openid', MICROSOFT_CALENDAR_READ_SCOPE]);
    // Google's events scope on a Microsoft connection opens nothing.
    const wrong = await connectOutlook(o, o.member, ['openid', MICROSOFT_CALENDAR_READ_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE]);
    const writer = await connectOutlook(o, o.member, ['openid', MICROSOFT_CALENDAR_READ_SCOPE, MICROSOFT_CALENDAR_WRITE_SCOPE]);
    for (const c of [reader, wrong]) await expect(o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_SCOPE_MISSING' });
    await expect(o.exec(o.other, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
    expect(await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).toEqual({ connectionId: writer.connectionId, writeBack: true });
    const list = await o.query<{ id: string; writeBack: boolean; canWriteBack: boolean }[]>(o.member, 'kernel.calendar.connections', {});
    expect(Object.fromEntries(list.map((c) => [c.id, [c.writeBack, c.canWriteBack]]))).toEqual({ [reader.connectionId]: [false, false], [wrong.connectionId]: [false, false], [writer.connectionId]: [true, true] });
    // The booking job lists it, and the plan writes the booking (no Meet: Microsoft has none here), then deletes it on a cancel.
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([writer.connectionId]);
    const e = await bookingEvent(o, o.member, day, 540, 570);
    const [first] = await plan(o, writer.connectionId);
    expect(first).toMatchObject({ eventId: e, kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: at(day, 540), endsAt: at(day, 570), externalId: writeBackEventId(o.orgId, e, writer.connectionId) });
    expect(first?.conference).toBeFalsy();
    await record(o, writer.connectionId, first as WriteBackAction, 'written');
    expect(await plan(o, writer.connectionId)).toEqual([]);
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, e]));
    expect(await plan(o, writer.connectionId)).toMatchObject([{ eventId: e, kind: 'delete' }]);
    // A grant that lost the write permission while the switch stayed on is not written through, and leaves the job's list.
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_connection SET scopes = $3 WHERE org_id = $1 AND id = $2', [o.orgId, writer.connectionId, ['openid', MICROSOFT_CALENDAR_READ_SCOPE]]));
    expect(await plan(o, writer.connectionId)).toEqual([]);
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
  });

  // A CalDAV connection (C6d, #2126): the sealed secret holds the calendar address, the user name and the app password; only the label `caldav.write` lets a booking be written through it.
  const connectCaldav = async (o: Org, user: string, scopes: string[]) => {
    const account = `${randomUUID().slice(0, 8)}@cal.example.test`;
    const secret = JSON.stringify({ url: 'https://cal.example.test/dav/calendars/lan/personal/', username: 'lan', password: 'app-password-not-real' });
    const sealed = vault.seal(secret, calendarBinding(o.orgId, 'caldav', account));
    return o.exec<{ connectionId: string }>(user, 'kernel.calendar.connect', {
      provider: 'caldav',
      externalAccount: account,
      displayName: `Lan (${account})`,
      scopes,
      expiresAt: new Date(Date.now() + 300 * DAY).toISOString(),
      credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
    });
  };

  it('lets a CalDAV connection write back only with the caldav.write label, seals its password under its own binding, and plans and lists it like the others (C6d, #2126)', async () => {
    const o = await org();
    const day = nextWorkday();
    const readOnly = await connectCaldav(o, o.member, ['caldav']);
    const writer = await connectCaldav(o, o.member, ['caldav', CALDAV_WRITE_SCOPE]);
    await expect(o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: readOnly.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_SCOPE_MISSING' });
    expect(await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: writer.connectionId, enabled: true })).toEqual({ connectionId: writer.connectionId, writeBack: true });
    const list = await o.query<{ id: string; provider: string; writeBack: boolean; canWriteBack: boolean; canReadEvents: boolean }[]>(o.member, 'kernel.calendar.connections', {});
    expect(Object.fromEntries(list.map((c) => [c.id, [c.provider, c.writeBack, c.canWriteBack, c.canReadEvents]]))).toEqual({ [readOnly.connectionId]: ['caldav', false, false, false], [writer.connectionId]: ['caldav', true, true, false] });
    // The worker opens the password under the CalDAV binding only; the binding of another provider cannot open it.
    const sealed = await o.sysQuery<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: writer.connectionId });
    expect(sealed.provider).toBe('caldav');
    expect(() => vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(o.orgId, 'google', sealed.externalAccount))).toThrow();
    expect(JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, calendarBinding(o.orgId, 'caldav', sealed.externalAccount)))).toMatchObject({ username: 'lan' });
    // The booking job lists it, and the plan writes the booking (no Meet), then deletes it on a cancel.
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([writer.connectionId]);
    const e = await bookingEvent(o, o.member, day, 540, 570);
    const [first] = await plan(o, writer.connectionId);
    expect(first).toMatchObject({ eventId: e, kind: 'upsert', summary: 'Tư vấn: Lan', externalId: writeBackEventId(o.orgId, e, writer.connectionId) });
    expect(first?.conference).toBeFalsy();
    await record(o, writer.connectionId, first as WriteBackAction, 'written');
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, e]));
    expect(await plan(o, writer.connectionId)).toMatchObject([{ eventId: e, kind: 'delete' }]);
    // Google's events scope on a CalDAV connection opens nothing.
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_connection SET scopes = $3 WHERE org_id = $1 AND id = $2', [o.orgId, writer.connectionId, ['caldav', GOOGLE_CALENDAR_EVENTS_SCOPE]]));
    expect(await plan(o, writer.connectionId)).toEqual([]);
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
  });

  it('plans a write for a new or moved booking and a delete for a cancelled one, and nothing for what is already as written', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    const e = await bookingEvent(o, o.member, day, 540, 570);
    // Off: nothing. On: the booking, with its title, its instants and the id the kernel derives.
    expect(await plan(o, c.connectionId)).toEqual([]);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const [first] = await plan(o, c.connectionId);
    expect(first).toMatchObject({ eventId: e, kind: 'upsert', summary: 'Tư vấn: Lan', startsAt: at(day, 540), endsAt: at(day, 570), externalId: writeBackEventId(o.orgId, e, c.connectionId) });
    expect(first?.hash).toBe(writeBackHash(new Date(at(day, 540)), new Date(at(day, 570)), 'Tư vấn: Lan'));
    expect(first?.externalId).toMatch(/^[0-9a-v]{52}$/);
    await record(o, c.connectionId, first as WriteBackAction, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);
    // A move changes what is written, so it is written again.
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET starts_at = $3, ends_at = $4 WHERE org_id = $1 AND id = $2', [o.orgId, e, at(day, 600), at(day, 630)]));
    const [moved] = await plan(o, c.connectionId);
    expect(moved).toMatchObject({ kind: 'upsert', startsAt: at(day, 600) });
    await record(o, c.connectionId, moved as WriteBackAction, 'written');
    // A cancel deletes it, once.
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, e]));
    const [gone] = await plan(o, c.connectionId);
    expect(gone).toMatchObject({ eventId: e, kind: 'delete', hash: 'deleted', externalId: first?.externalId });
    await record(o, c.connectionId, gone as WriteBackAction, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);
  });

  it('writes only the connection\'s member bookings, never a manual event or another member\'s booking', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    await bookingEvent(o, o.other, day, 540, 570);
    await o.exec(o.member, 'kernel.calendar.event.add', { startsAt: at(day, 600), endsAt: at(day, 630), timeZone: VN, kind: 'manual', title: 'Họp nội bộ' });
    expect(await plan(o, c.connectionId)).toEqual([]);
    const mine = await bookingEvent(o, o.member, day, 700, 730);
    expect((await plan(o, c.connectionId)).map((a) => a.eventId)).toEqual([mine]);
  });

  it('leaves an event the member deleted by hand alone until its booking changes, and stops retrying after six failed sweeps', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const e = await bookingEvent(o, o.member, day, 540, 570);
    const [a] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, a, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET ends_at = $3 WHERE org_id = $1 AND id = $2', [o.orgId, e, at(day, 600)]));
    const [changed] = (await plan(o, c.connectionId)) as [WriteBackAction];
    expect(changed.kind).toBe('upsert');
    // Failures back off and are retried until the sixth in a row; then it waits for a change.
    for (let i = 1; i <= 5; i++) {
      await record(o, c.connectionId, changed, 'error', 'backendError');
      expect(await plan(o, c.connectionId)).toEqual([]);
      expect(await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(i) + 1000))).toHaveLength(1);
    }
    await record(o, c.connectionId, changed, 'error', 'backendError');
    expect(await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(6) + 1000))).toEqual([]);
    const row = await admin((cl) => cl.query<{ attempts: number; last_error: string }>('SELECT attempts, last_error FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND event_id = $2', [o.orgId, e]));
    expect(row.rows[0]).toEqual({ attempts: 6, last_error: 'backendError' });
    // A write that succeeds resets the count.
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET ends_at = $3 WHERE org_id = $1 AND id = $2', [o.orgId, e, at(day, 630)]));
    const [again] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, again, 'written');
    const reset = await admin((cl) => cl.query<{ attempts: number }>('SELECT attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND event_id = $2', [o.orgId, e]));
    expect(reset.rows[0]?.attempts).toBe(0);
  });

  it('lists for the booking-event job only the org\'s active connections that write back and carry the scope, for the system alone', async () => {
    const o = await org();
    const elsewhere = await org();
    const on = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: on.connectionId, enabled: true });
    await connectWriter(o, o.other);
    await connect(o, o.owner);
    const theirs = await connectWriter(elsewhere, elsewhere.member);
    await elsewhere.exec(elsewhere.member, 'kernel.calendar.write_back.set', { connectionId: theirs.connectionId, enabled: true });
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([on.connectionId]);
    await expect(o.query(o.member, 'kernel.calendar.writeback_connections', {})).rejects.toMatchObject({ status: 403 });
    // Expired, or a grant that lost the events scope while the switch stayed on, takes it out; so does off.
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_connection SET status = 'expired' WHERE org_id = $1 AND id = $2", [o.orgId, on.connectionId]));
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_connection SET status = 'active' WHERE org_id = $1 AND id = $2", [o.orgId, on.connectionId]));
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([on.connectionId]);
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_connection SET scopes = ARRAY['https://www.googleapis.com/auth/calendar.freebusy'] WHERE org_id = $1 AND id = $2", [o.orgId, on.connectionId]));
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_connection SET scopes = $3 WHERE org_id = $1 AND id = $2', [o.orgId, on.connectionId, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_SCOPE]]));
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: on.connectionId, enabled: false });
    expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);
  });

  it('the read of the member\'s meetings (B1, #3165): off by default, on only with the scope, kept by a reconnect only while the grant still carries the scope', async () => {
    const o = await org();
    const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy';
    const state = async (id: string) => (await admin((cl) => cl.query<{ read_events: boolean }>('SELECT read_events FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [o.orgId, id]))).rows[0]?.read_events;
    const first = await connect(o, o.member, undefined, undefined, [FREEBUSY]);
    expect(await state(first.connectionId)).toBe(false);
    // Without the scope the switch cannot go on, with its own code (not the write-back one).
    await expect(o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: first.connectionId, enabled: true })).rejects.toMatchObject({ code: 'CALENDAR_READ_SCOPE_MISSING' });
    // Connect again with the scope: still off (the member ticks it), then on.
    const again = await connect(o, o.member, first.account, undefined, [FREEBUSY, GOOGLE_CALENDAR_EVENTS_READ_SCOPE]);
    expect(again.connectionId).toBe(first.connectionId);
    expect(await state(first.connectionId)).toBe(false);
    await o.exec(o.member, 'kernel.calendar.read_events.set', { connectionId: first.connectionId, enabled: true });
    expect(await state(first.connectionId)).toBe(true);
    // A reconnect that keeps the scope keeps the switch; one that loses it turns the switch off.
    await connect(o, o.member, first.account, undefined, [FREEBUSY, GOOGLE_CALENDAR_EVENTS_READ_SCOPE]);
    expect(await state(first.connectionId)).toBe(true);
    await connect(o, o.member, first.account, undefined, [FREEBUSY]);
    expect(await state(first.connectionId)).toBe(false);
    // Not another member's connection.
    await connect(o, o.member, first.account, undefined, [FREEBUSY, GOOGLE_CALENDAR_EVENTS_READ_SCOPE]);
    await expect(o.exec(o.owner, 'kernel.calendar.read_events.set', { connectionId: first.connectionId, enabled: true })).rejects.toBeTruthy();
  });

  it('counts failed attempts per piece of work: a booking that changed starts again after six failures, and so does a delete after a write', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const e = await bookingEvent(o, o.member, day, 540, 570);
    const attempts = async () => (await admin((cl) => cl.query<{ attempts: number }>('SELECT attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND event_id = $2', [o.orgId, e]))).rows[0]?.attempts;
    const [first] = (await plan(o, c.connectionId)) as [WriteBackAction];
    for (let i = 0; i < 6; i++) await record(o, c.connectionId, first, 'error', 'rateLimitExceeded');
    expect(await plan(o, c.connectionId)).toEqual([]);
    // The booking moves: its first failure is the first of a new count, so it is planned again after backoff.
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET ends_at = $3 WHERE org_id = $1 AND id = $2', [o.orgId, e, at(day, 600)]));
    const [moved] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, moved, 'error', 'backendError');
    expect(await attempts()).toBe(1);
    expect(await plan(o, c.connectionId)).toEqual([]);
    expect(await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(1) + 1000))).toHaveLength(1);
    // Cancelled after the sixth failure of the write: the delete is a new piece of work.
    for (let i = 0; i < 5; i++) await record(o, c.connectionId, moved, 'error', 'backendError');
    expect(await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(6) + 1000))).toEqual([]);
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, e]));
    const [gone] = (await plan(o, c.connectionId)) as [WriteBackAction];
    expect(gone.kind).toBe('delete');
    await record(o, c.connectionId, gone, 'error', 'backendError');
    expect(await attempts()).toBe(1);
    expect(await plan(o, c.connectionId)).toEqual([]);
    expect(await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(1) + 1000))).toHaveLength(1);
  });

  it('resets error link attempts on reconnect and when re-enabling write-back, leaving written links and other connections alone (#2178)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c1 = await connectWriter(o, o.member);
    const c2 = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c1.connectionId, enabled: true });
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c2.connectionId, enabled: true });
    const eUpsert = await bookingEvent(o, o.member, day, 540, 570);
    const eDelete = await bookingEvent(o, o.member, day, 600, 630);
    const eWritten = await bookingEvent(o, o.member, day, 660, 690);
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, eDelete]));

    const actions1 = await plan(o, c1.connectionId);
    const aUpsert1 = actions1.find((a) => a.eventId === eUpsert) as WriteBackAction;
    const aDelete1 = actions1.find((a) => a.eventId === eDelete) as WriteBackAction;
    const aWritten1 = actions1.find((a) => a.eventId === eWritten) as WriteBackAction;
    for (let i = 0; i < 6; i++) {
      await record(o, c1.connectionId, aUpsert1, 'error', 'forbidden');
      await record(o, c1.connectionId, aDelete1, 'error', 'backendError');
    }
    await record(o, c1.connectionId, aWritten1, 'written');

    const actions2 = await plan(o, c2.connectionId);
    const aUpsert2 = actions2.find((a) => a.eventId === eUpsert) as WriteBackAction;
    for (let i = 0; i < 6; i++) await record(o, c2.connectionId, aUpsert2, 'error', 'backendError');
    expect(await plan(o, c1.connectionId, new Date(Date.now() + writeBackBackoffMs(6) + 1000))).toEqual([]);

    // Switching write-back off does not reset error attempts; switching it back on resets all error links on c1 only.
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c1.connectionId, enabled: false });
    const afterOff = await admin((cl) => cl.query<{ event_id: string; attempts: number }>('SELECT event_id, attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2', [o.orgId, c1.connectionId]));
    expect(Object.fromEntries(afterOff.rows.map((r) => [r.event_id, r.attempts]))).toEqual({ [eUpsert]: 6, [eDelete]: 6, [eWritten]: 0 });

    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c1.connectionId, enabled: true });
    const afterOn = await admin((cl) => cl.query<{ event_id: string; attempts: number }>('SELECT event_id, attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2', [o.orgId, c1.connectionId]));
    expect(Object.fromEntries(afterOn.rows.map((r) => [r.event_id, r.attempts]))).toEqual({ [eUpsert]: 0, [eDelete]: 0, [eWritten]: 0 });
    expect((await plan(o, c1.connectionId)).map((a) => a.eventId)).toEqual([eUpsert, eDelete]);

    // c2's error link was untouched by c1's reset; expiring and reconnecting c2 resets c2's error links.
    const c2Before = await admin((cl) => cl.query<{ attempts: number }>('SELECT attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3', [o.orgId, c2.connectionId, eUpsert]));
    expect(c2Before.rows[0]?.attempts).toBe(6);
    await o.sys('kernel.calendar.mark_failed', { connectionId: c2.connectionId, status: 'expired', reason: 'refused (invalid_grant)' });
    await connectWriter(o, o.member, c2.account);
    const c2After = await admin((cl) => cl.query<{ attempts: number }>('SELECT attempts FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3', [o.orgId, c2.connectionId, eUpsert]));
    expect(c2After.rows[0]?.attempts).toBe(0);
    expect((await plan(o, c2.connectionId)).map((a) => a.eventId)).toContain(eUpsert);
  });

  it('skips backed-off error links in the plan so bookings behind them still run (#2178)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const e1 = await bookingEvent(o, o.member, day, 540, 570);
    const e2 = await bookingEvent(o, o.member, day, 600, 630);
    const e3 = await bookingEvent(o, o.member, day, 660, 690);
    const e4 = await bookingEvent(o, o.member, day, 720, 750);
    const planned = await plan(o, c.connectionId);
    for (const id of [e1, e2, e3]) {
      const act = planned.find((a) => a.eventId === id) as WriteBackAction;
      await record(o, c.connectionId, act, 'error', 'forbidden');
    }
    // During the backoff window, e1..e3 are skipped and e4 behind them is planned at once.
    expect((await plan(o, c.connectionId)).map((a) => a.eventId)).toEqual([e4]);
    // After the backoff window passes, e1..e3 become eligible again along with e4.
    const later = new Date(Date.now() + writeBackBackoffMs(1) + 1000);
    expect((await plan(o, c.connectionId, later)).map((a) => a.eventId)).toEqual([e1, e2, e3, e4]);
    // Clear active events and verify backed-off old cancelled deletes do not block eligible owed deletes.
    for (const id of [e1, e2, e3, e4]) await record(o, c.connectionId, planned.find((a) => a.eventId === id) as WriteBackAction, 'written');
    // A conference-pending event on the elected connection skips backoff so its Meet link can still be settled.
    const meetEvent = await bookingEvent(o, o.member, day, 750, 770);
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET conference = true WHERE org_id = $1 AND id = $2', [o.orgId, meetEvent]));
    const [meetAction] = await plan(o, c.connectionId);
    expect(meetAction?.eventId).toBe(meetEvent);
    await record(o, c.connectionId, meetAction as WriteBackAction, 'error', 'backendError');
    expect((await plan(o, c.connectionId)).map((a) => a.eventId)).toEqual([meetEvent]);
    await record(o, c.connectionId, meetAction as WriteBackAction, 'written');
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET conference = false WHERE org_id = $1 AND id = $2', [o.orgId, meetEvent]));
    const owedBackedOff = await bookingEvent(o, o.member, day, 780, 810);
    const owedReady = await bookingEvent(o, o.member, day, 840, 870);
    for (const act of await plan(o, c.connectionId)) await record(o, c.connectionId, act, 'written');
    await admin((cl) =>
      cl.query(
        "UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now(), starts_at = now() - interval '4 days 1 hour', ends_at = now() - interval '4 days' WHERE org_id = $1 AND id = ANY($2::uuid[])",
        [o.orgId, [owedBackedOff, owedReady]],
      ),
    );
    const owedActions = await plan(o, c.connectionId);
    const owedFail = owedActions.find((a) => a.eventId === owedBackedOff) as WriteBackAction;
    await record(o, c.connectionId, owedFail, 'error', 'forbidden');
    expect((await plan(o, c.connectionId)).map((a) => a.eventId)).toEqual([owedReady]);
    expect((await plan(o, c.connectionId, new Date(Date.now() + writeBackBackoffMs(1) + 1000))).map((a) => a.eventId)).toEqual([owedBackedOff, owedReady]);
  });

  it('deletes by the derived id a booking cancelled before its link was stored, once, and records that nothing was there', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const e = await bookingEvent(o, o.member, day, 540, 570);
    // The write reached the provider but its record did not (a crash between the two): there is no link, then the booking is cancelled.
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, e]));
    const [gone] = (await plan(o, c.connectionId)) as [WriteBackAction];
    expect(gone).toMatchObject({ eventId: e, kind: 'delete', externalId: writeBackEventId(o.orgId, e, c.connectionId) });
    await record(o, c.connectionId, gone, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);
  });

  it('still owes the delete of a written event whose booking was cancelled and ended days ago', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const e = await bookingEvent(o, o.member, day, 540, 570);
    const [written] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, written, 'written');
    // The sweep did not run for days: the booking is cancelled and long over.
    await admin((cl) =>
      cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now(), starts_at = now() - interval '4 days 1 hour', ends_at = now() - interval '4 days' WHERE org_id = $1 AND id = $2", [o.orgId, e]),
    );
    const [gone] = (await plan(o, c.connectionId)) as [WriteBackAction];
    expect(gone).toMatchObject({ eventId: e, kind: 'delete', externalId: written.externalId });
    await record(o, c.connectionId, gone, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);
    // A cancelled booking long over that never had an event owes nothing.
    const never = await bookingEvent(o, o.member, day, 700, 730);
    await admin((cl) =>
      cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now(), starts_at = now() - interval '5 days 1 hour', ends_at = now() - interval '5 days' WHERE org_id = $1 AND id = $2", [o.orgId, never]),
    );
    expect(await plan(o, c.connectionId)).toEqual([]);
  });

  it('reaches a booking behind a thousand that need nothing', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const base = Date.parse(at(day, 0));
    const starts: string[] = [];
    const ends: string[] = [];
    for (let i = 0; i < 1000; i++) {
      starts.push(new Date(base + i * 60_000).toISOString());
      ends.push(new Date(base + i * 60_000 + 30_000).toISOString());
    }
    await admin(async (cl) => {
      const made = await cl.query<{ id: string; starts_at: Date; ends_at: Date }>(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) SELECT $1, $2, x.s, x.e, 'UTC', 'Tư vấn: Lan', 'booking', $2 FROM unnest($3::timestamptz[], $4::timestamptz[]) AS x(s, e) RETURNING id, starts_at, ends_at",
        [o.orgId, o.member, starts, ends],
      );
      const ids = made.rows.map((r) => r.id);
      const hs = made.rows.map((r) => writeBackHash(new Date(r.starts_at), new Date(r.ends_at), 'Tư vấn: Lan'));
      await cl.query(
        "INSERT INTO ludy_kernel.calendar_event_link (org_id, connection_id, event_id, user_id, external_id, state, synced_hash) SELECT $1, $2, x.id, $3, 'ext' || x.id::text, 'written', x.h FROM unnest($4::uuid[], $5::text[]) AS x(id, h)",
        [o.orgId, c.connectionId, o.member, ids, hs],
      );
    });
    expect(await plan(o, c.connectionId)).toEqual([]);
    const late = await bookingEvent(o, o.member, day, 1300, 1330);
    expect((await plan(o, c.connectionId)).map((a) => a.eventId)).toEqual([late]);
  });

  it('drops the provider\'s copy of a written booking from the busy blocks, and keeps a block that is more than that copy', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    await bookingEvent(o, o.member, day, 540, 570);
    const [a] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, a, 'written');
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    const stored = async () => (await admin((cl) => cl.query<{ starts_at: Date; ends_at: Date }>('SELECT starts_at, ends_at FROM ludy_kernel.calendar_event WHERE source_id = $1 ORDER BY starts_at', [c.connectionId]))).rows;
    // The answer holds the copy of the booking and an unrelated meeting: only the meeting is stored.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 540, 570), busy(day, 700, 730)] })).toMatchObject({ added: 1, removed: 0 });
    expect((await stored()).map((r) => r.starts_at.toISOString())).toEqual([at(day, 700)]);
    // A genuine event that overlaps the booking keeps the part outside it.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 540, 600)] })).toMatchObject({ added: 1, removed: 1 });
    expect((await stored()).map((r) => [r.starts_at.toISOString(), r.ends_at.toISOString()])).toEqual([[at(day, 570), at(day, 600)]]);
    // A second booking right after the first: both copies come back as one block, and both are cut out of it.
    await bookingEvent(o, o.member, day, 570, 600);
    const [b] = (await plan(o, c.connectionId)) as [WriteBackAction];
    await record(o, c.connectionId, b, 'written');
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [busy(day, 540, 600)] })).toMatchObject({ added: 0, removed: 1 });
    expect(await stored()).toEqual([]);
  });

  it('adds a live-read busy interval once, takes nothing of an inactive connection or another org\'s, and leaves out the stale copy of a cancelled or moved booking (#2139)', async () => {
    const o = await org();
    const elsewhere = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
    const add = (intervals: Array<{ start: string; end: string }>, org = o, id = c.connectionId) => org.sys<{ added: number }>('kernel.calendar.busy_add', { connectionId: id, busy: intervals });
    const stored = async () => (await admin((cl) => cl.query<{ starts_at: Date }>('SELECT starts_at FROM ludy_kernel.calendar_event WHERE source_id = $1 ORDER BY starts_at', [c.connectionId]))).rows.map((r) => r.starts_at.toISOString());
    // A booking written to the provider, then cancelled (its link says written until the write-back deletes the event) and one
    // moved by the host (the copy is still at the old time): neither copy is a busy time.
    const cancelled = await bookingEvent(o, o.member, day, 540, 570);
    const moved = await bookingEvent(o, o.member, day, 600, 630);
    for (const a of await plan(o, c.connectionId)) await record(o, c.connectionId, a, 'written');
    await admin((cl) => cl.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [o.orgId, cancelled]));
    await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_event SET starts_at = $3, ends_at = $4 WHERE org_id = $1 AND id = $2', [o.orgId, moved, at(day, 720), at(day, 750)]));
    expect(await add([busy(day, 540, 570)])).toMatchObject({ added: 0 });
    expect(await add([busy(day, 600, 630)])).toMatchObject({ added: 0 });
    expect(await stored()).toEqual([]);
    // A real event at another time is added, once.
    expect(await add([busy(day, 900, 960)])).toMatchObject({ added: 1 });
    expect(await add([busy(day, 900, 960)])).toMatchObject({ added: 0 });
    expect(await stored()).toEqual([at(day, 900)]);
    // Another org's connection is not found; an expired or disconnecting one takes nothing.
    await expect(add([busy(day, 1000, 1030)], elsewhere)).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
    for (const status of ['expired', 'disconnecting']) {
      await admin((cl) => cl.query('UPDATE ludy_kernel.calendar_connection SET status = $3 WHERE org_id = $1 AND id = $2', [o.orgId, c.connectionId, status]));
      expect(await add([busy(day, 1000, 1030)]), status).toMatchObject({ added: 0 });
    }
    expect(await stored()).toEqual([at(day, 900)]);
  });

  it('keeps a block a live check added after the sync began reading, and drops it for a sync that read after (#2139)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connect(o, o.member);
    const window = { from: at(day, 0), to: new Date(Date.parse(at(day, 0)) + 60 * DAY).toISOString() };
    const blocks = async () => (await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_event WHERE source_id = $1', [c.connectionId]))).rowCount;
    await o.sys('kernel.calendar.busy_add', { connectionId: c.connectionId, busy: [busy(day, 540, 570)] });
    // The sync read the provider a minute ago, before the block was added: its answer is older, the block stays.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [], readStartedAt: new Date(Date.now() - 60_000).toISOString() })).toMatchObject({ removed: 0 });
    expect(await blocks()).toBe(1);
    // A sync that began reading after the block was added, and did not see it, drops it; so does one that says nothing.
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [], readStartedAt: new Date(Date.now() + 60_000).toISOString() })).toMatchObject({ removed: 1 });
    await o.sys('kernel.calendar.busy_add', { connectionId: c.connectionId, busy: [busy(day, 540, 570)] });
    expect(await o.sys('kernel.calendar.busy_replace', { connectionId: c.connectionId, ...window, busy: [] })).toMatchObject({ removed: 1 });
    expect(await blocks()).toBe(0);
  });

  it('budgets live calls per connection and per org, counted in the database so every worker shares it (#2139)', async () => {
    const o = await org();
    const take = (connectionId: string) => o.sys<{ allowed: boolean; limit?: string }>('kernel.calendar.live_take', { connectionId });
    const connections: string[] = [];
    for (let i = 0; i < 6; i++) connections.push((await connect(o, o.member)).connectionId);
    const [first, ...rest] = connections as [string, ...string[]];
    // One connection: its cap of the minute, then refusals that are not counted (the next one is refused for the same reason).
    for (let i = 0; i < LIVE_CONNECTION_PER_MINUTE; i++) expect(await take(first), `call ${i + 1}`).toEqual({ allowed: true });
    expect(await take(first)).toEqual({ allowed: false, limit: 'connection' });
    expect(await take(first)).toEqual({ allowed: false, limit: 'connection' });
    // The org: four more connections use their caps (a refused call of the first spent none of the org's budget), so the org's
    // budget is gone after LIVE_ORG_PER_MINUTE calls in all, and the sixth connection is refused for the org.
    for (const id of rest.slice(0, 4)) for (let i = 0; i < LIVE_CONNECTION_PER_MINUTE; i++) expect((await take(id)).allowed).toBe(true);
    expect(await take(rest[4] as string)).toEqual({ allowed: false, limit: 'org' });
    // Only the calls that were allowed are counted: 5 connections of their cap, nothing for the refusals.
    const counted = await admin((cl) => cl.query<{ n: string }>("SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.calendar.live_take' AND detail->>'allowed' = 'true'", [o.orgId]));
    expect(Number(counted.rows[0]?.n)).toBe(5 * LIVE_CONNECTION_PER_MINUTE);
    expect(5 * LIVE_CONNECTION_PER_MINUTE).toBe(LIVE_ORG_PER_MINUTE);
    // Another org has its own budget.
    const other = await org();
    const theirs = (await connect(other, other.member)).connectionId;
    expect(await other.sys('kernel.calendar.live_take', { connectionId: theirs })).toEqual({ allowed: true });
    // Only the system takes from it, and only for a connection that is there and active.
    await expect(o.exec(o.member, 'kernel.calendar.live_take', { connectionId: first })).rejects.toMatchObject({ status: 403 });
    await expect(other.sys('kernel.calendar.live_take', { connectionId: first })).rejects.toMatchObject({ code: 'CALENDAR_NOT_FOUND' });
  });

  it('never lets concurrent callers go over a budget: twenty at once on one connection allow exactly its cap, seventy across six allow exactly the org\'s (#2139)', async () => {
    const o = await org();
    const take = (connectionId: string) => o.sys<{ allowed: boolean }>('kernel.calendar.live_take', { connectionId });
    const one = (await connect(o, o.member)).connectionId;
    const answers = await Promise.all(Array.from({ length: 20 }, () => take(one)));
    expect(answers.filter((a) => a.allowed)).toHaveLength(LIVE_CONNECTION_PER_MINUTE);
    const o2 = await org();
    const take2 = (connectionId: string) => o2.sys<{ allowed: boolean }>('kernel.calendar.live_take', { connectionId });
    const six: string[] = [];
    for (let i = 0; i < 6; i++) six.push((await connect(o2, o2.member)).connectionId);
    const many = await Promise.all(Array.from({ length: 70 }, (_, i) => take2(six[i % 6] as string)));
    expect(many.filter((a) => a.allowed)).toHaveLength(LIVE_ORG_PER_MINUTE);
  });

  it('records a link only for a booking event of the connection\'s member, only for the system, and drops it with the connection', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    const theirs = await bookingEvent(o, o.other, day, 540, 570);
    const mine = await bookingEvent(o, o.member, day, 600, 630);
    const action = (eventId: string): WriteBackAction => ({ eventId, externalId: writeBackEventId(o.orgId, eventId, c.connectionId), kind: 'upsert', summary: 'x', startsAt: null, endsAt: null, conference: false, hash: 'sha256:aaa' });
    await expect(record(o, c.connectionId, action(theirs), 'written')).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });
    await expect(o.exec(o.member, 'kernel.calendar.link.record', { connectionId: c.connectionId, eventId: mine, externalId: 'abcdefgh', state: 'written', syncedHash: 'x' })).rejects.toMatchObject({ status: 403 });
    // The provider's id must be the one derived for this org, event and connection (#2163): the worker deletes events by it, so
    // the database refuses a link naming any other event, one derived for another booking included.
    await expect(record(o, c.connectionId, { ...action(mine), externalId: 'abcdefghabcdefgh' }, 'written')).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(record(o, c.connectionId, { ...action(mine), externalId: writeBackEventId(o.orgId, theirs, c.connectionId) }, 'written')).rejects.toMatchObject({ code: 'VALIDATION' });
    await record(o, c.connectionId, action(mine), 'written');
    // The plan is for the worker alone.
    await expect(o.query(o.member, 'kernel.calendar.writeback_plan', { connectionId: c.connectionId })).rejects.toMatchObject({ status: 403 });
    // Disconnecting and finishing takes the links with the connection.
    await o.exec(o.member, 'kernel.calendar.disconnect', { connectionId: c.connectionId });
    await o.sys('kernel.calendar.finish_disconnect', { connectionId: c.connectionId, revoked: true });
    const left = await admin((cl) => cl.query('SELECT 1 FROM ludy_kernel.calendar_event_link WHERE org_id = $1', [o.orgId]));
    expect(left.rowCount).toBe(0);
  });

  it('lists for the sync only active connections of members who are still in the org', async () => {
    const o = await org();
    const active = await connect(o, o.member);
    const expired = await connect(o, o.other);
    await o.sys('kernel.calendar.mark_failed', { connectionId: expired.connectionId, status: 'expired', reason: 'refused (invalid_grant)' });
    const due = async () => {
      const { rows } = await workerPool.query<{ org_id: string; connection_id: string }>('SELECT org_id, connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [o.orgId]);
      return rows.map((r) => r.connection_id);
    };
    expect(await due()).toEqual([active.connectionId]);
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.member]));
    expect(await due()).toEqual([]);
    // A worker cannot read the credential of a member who left.
    await expect(o.sysQuery('kernel.calendar.credential', { connectionId: active.connectionId })).rejects.toMatchObject({ code: 'CALENDAR_OWNER_LEFT' });
    // No login role but the worker may list them.
    await expect(appPool.query('SELECT * FROM ludy_kernel.calendar_sync_due(NULL, NULL, 10)')).rejects.toThrow();
  });

  it('writes back manual events only when sync_external is opted in (Google only, including allDay) and deletes external copy on opt-out or cancel (#13257)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });

    // A Microsoft connection with write_back enabled must NOT receive manual event upserts
    const msAccount = `${randomUUID().slice(0, 8)}@outlook.test`;
    const msSealed = vault.seal(JSON.stringify({ accessToken: 'ms-access', refreshToken: 'ms-refresh' }), calendarBinding(o.orgId, 'microsoft', msAccount));
    const msConn = await o.exec<{ connectionId: string }>(o.member, 'kernel.calendar.connect', {
      provider: 'microsoft',
      externalAccount: msAccount,
      displayName: msAccount,
      scopes: [MICROSOFT_CALENDAR_READ_SCOPE, MICROSOFT_CALENDAR_WRITE_SCOPE],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      credential: { keyId: msSealed.keyId, envelope: msSealed.envelope.toString('base64') },
    });
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: msConn.connectionId, enabled: true });

    // 1. Non-opted-in manual event (default syncExternal = false) NEVER appears in writeback_plan
    const privateEv = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 540),
      endsAt: at(day, 600),
      timeZone: VN,
      title: 'Private Internal Only',
      kind: 'manual',
    });
    expect(await plan(o, c.connectionId)).toEqual([]);

    // 2. Opted-in manual event (syncExternal = true) produces a deterministic upsert action on Google only
    const syncedEv = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 660),
      endsAt: at(day, 720),
      timeZone: VN,
      title: 'Synced Team Review',
      kind: 'manual',
      syncExternal: true,
    });
    expect(await plan(o, msConn.connectionId)).toEqual([]);
    const firstPlan = await plan(o, c.connectionId);
    expect(firstPlan).toHaveLength(1);
    expect(firstPlan[0]).toMatchObject({
      eventId: syncedEv.id,
      externalId: writeBackEventId(o.orgId, syncedEv.id, c.connectionId),
      kind: 'upsert',
      summary: 'Synced Team Review',
      conference: false,
    });
    expect(firstPlan.some((a) => a.eventId === privateEv.id)).toBe(false);

    // Recording the written link makes the plan idempotent (empty)
    await record(o, c.connectionId, firstPlan[0]!, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);

    // 3. Updating title/time/allDay emits a fresh upsert with allDay + timeZone and a new content hash
    await o.exec(o.member, 'kernel.calendar.event.update', {
      eventId: syncedEv.id,
      title: 'Synced Team Review (All Day)',
      startsAt: at(day, 0),
      endsAt: at(day, 1440),
      allDay: true,
    });
    const updatePlan = await plan(o, c.connectionId);
    expect(updatePlan).toHaveLength(1);
    expect(updatePlan[0]).toMatchObject({
      eventId: syncedEv.id,
      kind: 'upsert',
      summary: 'Synced Team Review (All Day)',
      allDay: true,
      timeZone: VN,
    });
    expect(updatePlan[0]!.hash).not.toBe(firstPlan[0]!.hash);
    await record(o, c.connectionId, updatePlan[0]!, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);

    // 3b. Moving an already-synced manual event to more than a day in the past still updates Google's copy via owed links
    const pastStart = new Date(Date.now() - 3 * DAY).toISOString();
    const pastEnd = new Date(Date.now() - 3 * DAY + 3_600_000).toISOString();
    await o.exec(o.member, 'kernel.calendar.event.update', {
      eventId: syncedEv.id,
      startsAt: pastStart,
      endsAt: pastEnd,
      allDay: false,
    });
    const pastMovePlan = await plan(o, c.connectionId);
    expect(pastMovePlan).toHaveLength(1);
    expect(pastMovePlan[0]).toMatchObject({ eventId: syncedEv.id, kind: 'upsert', startsAt: pastStart, endsAt: pastEnd });
    await record(o, c.connectionId, pastMovePlan[0]!, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);
    // Direct title reset on a past synced manual event (as triggered by ludy_meetings.reset_next_meeting_block_titles)
    // automatically bumps updated_at via trigger and re-queues an upsert to overwrite the old Google title.
    await admin((cl) =>
      cl.query("UPDATE ludy_kernel.calendar_event SET title = 'Họp tiếp' WHERE org_id = $1 AND id = $2", [o.orgId, syncedEv.id]),
    );
    const pastResetPlan = await plan(o, c.connectionId);
    expect(pastResetPlan).toHaveLength(1);
    expect(pastResetPlan[0]).toMatchObject({ eventId: syncedEv.id, kind: 'upsert', summary: 'Họp tiếp' });
    await record(o, c.connectionId, pastResetPlan[0]!, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);
    // Move back into the future window for remaining opt-out / cancel checks
    await o.exec(o.member, 'kernel.calendar.event.update', {
      eventId: syncedEv.id,
      startsAt: at(day, 720),
      endsAt: at(day, 780),
      allDay: false,
    });
    const backFuturePlan = await plan(o, c.connectionId);
    expect(backFuturePlan).toHaveLength(1);
    await record(o, c.connectionId, backFuturePlan[0]!, 'written');
    expect(await plan(o, c.connectionId)).toEqual([]);

    // 4. Toggling syncExternal back to false emits a delete action and stays empty once removed
    await o.exec(o.member, 'kernel.calendar.event.update', {
      eventId: syncedEv.id,
      syncExternal: false,
    });
    const optOutPlan = await plan(o, c.connectionId);
    expect(optOutPlan).toHaveLength(1);
    expect(optOutPlan[0]).toMatchObject({ eventId: syncedEv.id, kind: 'delete' });
    await record(o, c.connectionId, optOutPlan[0]!, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);

    // 5. Re-enabling syncExternal then cancelling emits delete cleanly and becomes empty once removed
    await o.exec(o.member, 'kernel.calendar.event.update', {
      eventId: syncedEv.id,
      syncExternal: true,
    });
    const reSyncPlan = await plan(o, c.connectionId);
    expect(reSyncPlan).toHaveLength(1);
    expect(reSyncPlan[0]).toMatchObject({ eventId: syncedEv.id, kind: 'upsert' });
    await record(o, c.connectionId, reSyncPlan[0]!, 'written');
    await o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: syncedEv.id });
    const cancelPlan = await plan(o, c.connectionId);
    expect(cancelPlan).toHaveLength(1);
    expect(cancelPlan[0]).toMatchObject({ eventId: syncedEv.id, kind: 'delete' });
    await record(o, c.connectionId, cancelPlan[0]!, 'removed');
    expect(await plan(o, c.connectionId)).toEqual([]);
  });

  it('re-checks sync_external, status, and latest fields immediately before each outbound Google Calendar write in writeBackBatch (#13426)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });

    // Member isolation: single-event writeback_plan must never expose another member's event.
    const otherEv = await o.exec<{ id: string }>(o.other, 'kernel.calendar.event.add', {
      startsAt: at(day, 500),
      endsAt: at(day, 530),
      timeZone: VN,
      title: 'Other Member Synced',
      kind: 'manual',
      syncExternal: true,
    });
    const crossMember = await o.sysQuery<{ actions: WriteBackAction[] }>('kernel.calendar.writeback_plan', {
      connectionId: c.connectionId,
      eventId: otherEv.id,
    });
    expect(crossMember.actions).toEqual([]);

    // Phase 1: three newly opted-in manual events ordered by starts_at.
    // While ev1 is writing to Google, ev2 flips syncExternal=false and ev3 is cancelled.
    const ev1 = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 540),
      endsAt: at(day, 600),
      timeZone: VN,
      title: 'First Batch Event',
      kind: 'manual',
      syncExternal: true,
    });
    const ev2 = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 660),
      endsAt: at(day, 720),
      timeZone: VN,
      title: 'Opted Out Mid-Batch',
      kind: 'manual',
      syncExternal: true,
    });
    const ev3 = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 780),
      endsAt: at(day, 840),
      timeZone: VN,
      title: 'Cancelled Mid-Batch',
      kind: 'manual',
      syncExternal: true,
    });
    const ext1 = writeBackEventId(o.orgId, ev1.id, c.connectionId);
    const ext2 = writeBackEventId(o.orgId, ev2.id, c.connectionId);
    const ext3 = writeBackEventId(o.orgId, ev3.id, c.connectionId);

    const writtenCalls: Array<{ externalId: string; summary: string }> = [];
    const removedCalls: string[] = [];
    const mockAdapter = {
      provider: 'google',
      writeEvent: async (_secret: string, event: { externalId: string; summary: string }): Promise<CalendarWriteResult> => {
        writtenCalls.push({ externalId: event.externalId, summary: event.summary });
        if (event.externalId === ext1) {
          await o.exec(o.member, 'kernel.calendar.event.update', { eventId: ev2.id, syncExternal: false });
          await o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: ev3.id });
        }
        return { ok: true };
      },
      removeEvent: async (_secret: string, externalId: string): Promise<CalendarWriteResult> => {
        removedCalls.push(externalId);
        return { ok: true };
      },
    } as unknown as CalendarAdapter;

    const firstBatch = await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { google_calendar: mockAdapter } },
      { orgId: o.orgId },
    );
    expect(firstBatch).toEqual({ connections: 1, ran: 1, busy: 0, expiring: 0 });
    expect(writtenCalls).toEqual([{ externalId: ext1, summary: 'First Batch Event' }]);
    expect(writtenCalls.some((w) => w.externalId === ext2 || w.externalId === ext3)).toBe(false);
    expect(removedCalls).toEqual([]);
    const phase1Links = await admin((cl) =>
      cl.query<{ event_id: string; state: string }>(
        'SELECT event_id, state FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 ORDER BY event_id',
        [o.orgId, c.connectionId],
      ),
    );
    expect(phase1Links.rows).toEqual([{ event_id: ev1.id, state: 'written' }]);

    // Phase 2: already-synced events queued for update; while ev1 updates, evB opts out and evC updates its title again.
    const evB = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 900),
      endsAt: at(day, 960),
      timeZone: VN,
      title: 'Synced Then Opted Out',
      kind: 'manual',
      syncExternal: true,
    });
    const evC = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 1020),
      endsAt: at(day, 1080),
      timeZone: VN,
      title: 'Synced Then Edited',
      kind: 'manual',
      syncExternal: true,
    });
    const extB = writeBackEventId(o.orgId, evB.id, c.connectionId);
    const extC = writeBackEventId(o.orgId, evC.id, c.connectionId);
    const seedAdapter = {
      provider: 'google',
      writeEvent: async (): Promise<CalendarWriteResult> => ({ ok: true }),
      removeEvent: async (): Promise<CalendarWriteResult> => ({ ok: true }),
    } as unknown as CalendarAdapter;
    await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { google_calendar: seedAdapter } },
      { orgId: o.orgId },
    );

    // Queue updates for ev1, evB, and evC.
    await o.exec(o.member, 'kernel.calendar.event.update', { eventId: ev1.id, title: 'First Batch Updated' });
    await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evB.id, title: 'Stale Title Should Not Send' });
    await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evC.id, title: 'Stale Intermediate Title' });

    writtenCalls.length = 0;
    removedCalls.length = 0;
    const phase2Adapter = {
      provider: 'google',
      writeEvent: async (_secret: string, event: { externalId: string; summary: string }): Promise<CalendarWriteResult> => {
        writtenCalls.push({ externalId: event.externalId, summary: event.summary });
        if (event.externalId === ext1) {
          await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evB.id, syncExternal: false });
          await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evC.id, title: 'Fresh Mid-Batch Title' });
        }
        return { ok: true };
      },
      removeEvent: async (_secret: string, externalId: string): Promise<CalendarWriteResult> => {
        removedCalls.push(externalId);
        return { ok: true };
      },
    } as unknown as CalendarAdapter;

    await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { google_calendar: phase2Adapter } },
      { orgId: o.orgId },
    );
    // evB receives zero outbound writeEvent; evC receives the fresh title (never the stale intermediate title).
    expect(writtenCalls).toEqual([
      { externalId: ext1, summary: 'First Batch Updated' },
      { externalId: extC, summary: 'Fresh Mid-Batch Title' },
    ]);
    expect(removedCalls).toEqual([]);

    // Next write-back pass cleans up evB's pre-existing Google copy cleanly and leaves the plan empty.
    writtenCalls.length = 0;
    removedCalls.length = 0;
    await runCalendarWriteBack(
      { runtime: worker, broker: vault, adapters: { google_calendar: phase2Adapter } },
      { orgId: o.orgId },
    );
    expect(writtenCalls).toEqual([]);
    expect(removedCalls).toEqual([extB]);
    expect(await plan(o, c.connectionId)).toEqual([]);
  });

  it('deletes orphaned Google Calendar copies when worker crashes before link.record and user disables sync_external, with zero duplicates on retry (#13427)', async () => {
    const o = await org();
    const day = nextWorkday();
    const c = await connectWriter(o, o.member);
    await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });

    // Authorization & validation guards on kernel.calendar.link.prepare.
    const guardedEv = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
      startsAt: at(day, 480),
      endsAt: at(day, 510),
      timeZone: VN,
      title: 'Private Guard Event',
      kind: 'manual',
    });
    const guardedExt = writeBackEventId(o.orgId, guardedEv.id, c.connectionId);
    await expect(
      o.exec(o.member, 'kernel.calendar.link.prepare', { connectionId: c.connectionId, eventId: guardedEv.id, externalId: guardedExt }),
    ).rejects.toMatchObject({ status: 403 });
    // Non-opted-in manual event is not eligible and must not create a pending link row.
    expect(
      await o.sys<{ prepared: boolean }>('kernel.calendar.link.prepare', { connectionId: c.connectionId, eventId: guardedEv.id, externalId: guardedExt }),
    ).toMatchObject({ prepared: false });
    const noLink = await admin((cl) =>
      cl.query('SELECT 1 FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND event_id = $2', [o.orgId, guardedEv.id]),
    );
    expect(noLink.rowCount).toBe(0);

    // Fake remote Google Calendar keyed by deterministic externalId (POST with same id updates in place -> zero duplicates).
    const remoteEvents = new Map<string, { summary: string; writes: number }>();
    const fakeGoogle = {
      provider: 'google',
      writeEvent: async (_secret: string, event: { externalId: string; summary: string }): Promise<CalendarWriteResult> => {
        const prev = remoteEvents.get(event.externalId);
        remoteEvents.set(event.externalId, { summary: event.summary, writes: (prev?.writes ?? 0) + 1 });
        return { ok: true };
      },
      removeEvent: async (_secret: string, externalId: string): Promise<CalendarWriteResult> => {
        const existed = remoteEvents.delete(externalId);
        return existed ? { ok: true } : { gone: true };
      },
    } as unknown as CalendarAdapter;

    // Runtime wrapper that crashes right after Google Calendar accepts writeEvent and before link.record commits.
    const crashingWorker = new Proxy(worker, {
      get(target, prop) {
        if (prop === 'execute') {
          return async (name: string, input: unknown, opts: unknown) => {
            if (name === 'kernel.calendar.link.record') {
              throw new Error('simulated worker crash before link.record');
            }
            return target.execute(name, input as never, opts as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // Scenario 1: Crash between Google create and link.record, then user disables sync_external -> remote copy is deleted.
      const evCrashOptOut = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
        startsAt: at(day, 540),
        endsAt: at(day, 600),
        timeZone: VN,
        title: 'Crash Then Opt Out',
        kind: 'manual',
        syncExternal: true,
      });
      const extCrashOptOut = writeBackEventId(o.orgId, evCrashOptOut.id, c.connectionId);
      // Mismatched externalId on an eligible event is rejected with 422 VALIDATION.
      await expect(
        o.sys('kernel.calendar.link.prepare', { connectionId: c.connectionId, eventId: evCrashOptOut.id, externalId: 'wrongexternalid' }),
      ).rejects.toMatchObject({ status: 422 });

      await runCalendarWriteBack(
        { runtime: crashingWorker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      // Google Calendar has the created copy, and calendar_event_link already persisted 'pending' before the crash.
      expect(remoteEvents.has(extCrashOptOut)).toBe(true);
      const pendingRow = await admin((cl) =>
        cl.query<{ state: string; external_id: string; synced_hash: string }>(
          'SELECT state, external_id, synced_hash FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
          [o.orgId, c.connectionId, evCrashOptOut.id],
        ),
      );
      expect(pendingRow.rows).toEqual([{ state: 'pending', external_id: extCrashOptOut, synced_hash: 'pending' }]);

      // User disables sync_external AND even turns connection write_back off: cleanup must still discover and delete it.
      await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evCrashOptOut.id, syncExternal: false });
      await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: false });

      expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([c.connectionId]);
      expect(
        await o.sysQuery<{ hasOwedManualDeletes: boolean; hasWriteBackWork: boolean }>('kernel.calendar.connection_state', {
          connectionId: c.connectionId,
        }),
      ).toMatchObject({ hasOwedManualDeletes: true, hasWriteBackWork: true });
      expect(await plan(o, c.connectionId)).toEqual([
        expect.objectContaining({ eventId: evCrashOptOut.id, externalId: extCrashOptOut, kind: 'delete', hash: 'deleted' }),
      ]);

      const cleanupRes = await runCalendarWriteBack(
        { runtime: worker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      expect(cleanupRes).toEqual({ connections: 1, ran: 1, busy: 0, expiring: 0 });
      expect(remoteEvents.size).toBe(0);
      const removedRow = await admin((cl) =>
        cl.query<{ state: string; synced_hash: string }>(
          'SELECT state, synced_hash FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
          [o.orgId, c.connectionId, evCrashOptOut.id],
        ),
      );
      expect(removedRow.rows).toEqual([{ state: 'removed', synced_hash: 'deleted' }]);
      expect(await plan(o, c.connectionId)).toEqual([]);
      expect(await o.sysQuery<string[]>('kernel.calendar.writeback_connections', {})).toEqual([]);

      // Scenario 2: Re-enabling sync_external on the previously 'removed' link, crashing before link.record, then disabling
      // sync_external again must transition 'removed' -> 'pending' before writeEvent and cleanly delete the remote copy.
      await o.exec(o.member, 'kernel.calendar.write_back.set', { connectionId: c.connectionId, enabled: true });
      await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evCrashOptOut.id, syncExternal: true });
      await runCalendarWriteBack(
        { runtime: crashingWorker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      expect(remoteEvents.has(extCrashOptOut)).toBe(true);
      const rePendingRow = await admin((cl) =>
        cl.query<{ state: string }>(
          'SELECT state FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
          [o.orgId, c.connectionId, evCrashOptOut.id],
        ),
      );
      expect(rePendingRow.rows).toEqual([{ state: 'pending' }]);
      await o.exec(o.member, 'kernel.calendar.event.update', { eventId: evCrashOptOut.id, syncExternal: false });
      await runCalendarWriteBack(
        { runtime: worker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      expect(remoteEvents.size).toBe(0);
      expect(await plan(o, c.connectionId)).toEqual([]);

      // Scenario 3: Crash before link.record while sync_external stays true -> retry uses the same deterministic externalId
      // (zero duplicate copies), settles link to 'written', and leaves plan empty.
      const evCrashRetry = await o.exec<{ id: string }>(o.member, 'kernel.calendar.event.add', {
        startsAt: at(day, 660),
        endsAt: at(day, 720),
        timeZone: VN,
        title: 'Crash Then Retry',
        kind: 'manual',
        syncExternal: true,
      });
      const extCrashRetry = writeBackEventId(o.orgId, evCrashRetry.id, c.connectionId);
      await runCalendarWriteBack(
        { runtime: crashingWorker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      expect(remoteEvents.size).toBe(1);
      expect(remoteEvents.get(extCrashRetry)).toEqual({ summary: 'Crash Then Retry', writes: 1 });

      await runCalendarWriteBack(
        { runtime: worker, broker: vault, adapters: { google_calendar: fakeGoogle } },
        { orgId: o.orgId },
      );
      // Exact same deterministic externalId updated in place -> still 1 remote event (zero duplicates).
      expect(remoteEvents.size).toBe(1);
      expect(remoteEvents.get(extCrashRetry)).toEqual({ summary: 'Crash Then Retry', writes: 2 });
      const writtenRow = await admin((cl) =>
        cl.query<{ state: string }>(
          'SELECT state FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2 AND event_id = $3',
          [o.orgId, c.connectionId, evCrashRetry.id],
        ),
      );
      expect(writtenRow.rows).toEqual([{ state: 'written' }]);
      expect(await plan(o, c.connectionId)).toEqual([]);
    } finally {
      errSpy.mockRestore();
    }
  });
});
