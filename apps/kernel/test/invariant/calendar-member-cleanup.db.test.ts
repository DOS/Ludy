// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for retiring a removed or disabled member's calendar connections (#2135, follow-up of #2132 / #2123,
// updated for #5839 provider grant revocation):
// - removing a member (kernel.member.remove) immediately deletes expired and credential-less connections, and moves
//   non-expired credentialed connections to status = 'disconnecting' (clearing busy blocks, event links, and agenda
//   rows immediately while keeping the sealed credential available only to ludy_worker so the finish-disconnect sweep
//   revokes the OAuth grant at the provider and deletes the connection and credential rows);
// - disabling a user account (user_set_disabled, both 2-arg and 3-arg overloads) enforces the same across all orgs;
// - other members in the same org, the removed member's connections in other orgs, and pre-existing disconnecting
//   connections (#2144) are left untouched;
// - re-adding a removed member or re-enabling a disabled account does not restore the old connection or grant;
// - calendar_connections_retire_locked is an internal-only pinned definer (no EXECUTE for PUBLIC or any role);
// - calendar_connections_drop_for_member is a pinned definer executable only by ludy_app and ludy_worker, refusing
//   non-owners, missing context, and attempts to drop a still-active enabled member's connections;
// - calendar_connections_drop_orphans is a pinned worker-only definer (with SESSION_USER check) that sweeps orphaned
//   active/expired connections (while preserving active members, demoted viewers, and disconnecting connections);
// - calendar_credential_put refuses disabled accounts in user context.
// Keep this directory self-contained: import package code under test, never helpers from outside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CalendarAdapter, CalendarWriteResult } from '@ludy/channel';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, writeBackEventId, type SealedCalendarCredential } from '@ludy/kernel';
import { calendarBinding, type CalendarProvider } from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import { calendarConnectionsDropOrphans, runCalendarDisconnect, syncCalendars } from '../../src/calendar-sync.ts';
import { setUserDisabled } from '../../src/user-disable.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ROLES = ['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant', 'ludy_auth_reader', 'ludy_prober', 'ludy_reporter'];
const SECRET = JSON.stringify({ accessToken: 'ya29.cleanup-access', refreshToken: '1//cleanup-refresh' });

suite('removed or disabled member calendar connection cleanup on PostgreSQL (#2135)', () => {
  const dbName = `ludy_test_cal_cleanup_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let api: Runtime;
  let worker: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const system = { type: 'system' as const, component: 'calendar-cleanup-test' };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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

  async function withRole<T>(role: 'ludy_app' | 'ludy_worker', fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const password = role === 'ludy_app' ? 'test-app-pw' : 'test-worker-pw';
    const client = createDbClient({ connectionString: urlFor(role, password) }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asMemberSql<T extends pg.QueryResultRow>(userId: string, orgId: string, text: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    return withRole('ludy_app', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        return await client.query<T>(text, values);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    });
  }

  async function person(name: string) {
    const email = `${name}-${randomUUID().slice(0, 8)}@calclean.test`;
    const id = await upsertIdentity(appDb, { issuer: 'test', subject: randomUUID(), email, name: null });
    return { id, email };
  }

  async function createOrgWithMembers(members: Array<{ id: string; role: 'admin' | 'member' | 'viewer' }>) {
    const owner = await person('owner');
    const { orgId, slug } = await createOrg(api, asUser(owner.id), `Org ${randomUUID().slice(0, 6)}`);
    for (const m of members) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, m.id, m.role]));
    }
    return { orgId, slug, owner };
  }

  async function connect(
    orgId: string,
    userId: string,
    provider: 'google' | 'microsoft' | 'caldav' = 'google',
    account = `acct-${randomUUID().slice(0, 8)}@${provider}.test`,
  ) {
    const sealed = vault.seal(SECRET, { orgId, provider: `calendar:${provider}`, externalAccountId: account });
    const done = await api.execute<{ connectionId: string }>(
      'kernel.calendar.connect',
      {
        provider,
        externalAccount: account,
        displayName: account,
        scopes: provider === 'caldav' ? ['caldav'] : ['https://www.googleapis.com/auth/calendar.freebusy'],
        expiresAt: null,
        credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
      },
      { actor: asUser(userId), orgId },
    );
    return { connectionId: done.connectionId, account };
  }

  let seedSlot = 0;

  async function seedDependents(orgId: string, userId: string, connectionId: string, provider: 'google' | 'microsoft' | 'caldav' = 'google') {
    seedSlot += 1;
    const baseMs = Date.now() + seedSlot * 7_200_000;
    const start = new Date(baseMs).toISOString();
    const end = new Date(baseMs + 3_600_000).toISOString();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, source_id, external_id, created_by)
         VALUES ($1, $2, $3, $4, 'UTC', NULL, $5, $6, $7, $2)`,
        [orgId, userId, start, end, provider, connectionId, `busy-${randomUUID().slice(0, 8)}`],
      );
      const booking = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
         VALUES ($1, $2, $3, $4, 'UTC', 'Booking', 'booking', $2) RETURNING id`,
        [orgId, userId, start, end],
      );
      await c.query(
        `INSERT INTO ludy_kernel.calendar_event_link (org_id, connection_id, event_id, user_id, external_id, state, synced_hash)
         VALUES ($1, $2, $3, $4, $5, 'written', 'sha256:abc')`,
        [orgId, connectionId, booking.rows[0]?.id, userId, `ext${randomUUID().replaceAll('-', '').slice(0, 12)}`],
      );
      await c.query(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone)
         VALUES ($1, $2, $3, $4, 'Standup', $5, $6, 'UTC')`,
        [orgId, connectionId, userId, `ag-${randomUUID().slice(0, 8)}`, start, end],
      );
    });
  }

  async function countForConnection(orgId: string, connectionId: string) {
    return admin(async (c) => {
      const [conn, cred, busy, link, agenda] = await Promise.all([
        c.query('SELECT 1 FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId]),
        c.query('SELECT 1 FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [orgId, connectionId]),
        c.query('SELECT 1 FROM ludy_kernel.calendar_event WHERE org_id = $1 AND source_id = $2', [orgId, connectionId]),
        c.query('SELECT 1 FROM ludy_kernel.calendar_event_link WHERE org_id = $1 AND connection_id = $2', [orgId, connectionId]),
        c.query('SELECT 1 FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2', [orgId, connectionId]),
      ]);
      return {
        connections: conn.rowCount ?? 0,
        credentials: cred.rowCount ?? 0,
        busyBlocks: busy.rowCount ?? 0,
        eventLinks: link.rowCount ?? 0,
        agendaRows: agenda.rowCount ?? 0,
      };
    });
  }

  async function connectionStatus(orgId: string, connectionId: string): Promise<string | null> {
    const res = await admin((c) =>
      c.query<{ status: string }>('SELECT status FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId]),
    );
    return res.rows[0]?.status ?? null;
  }

  async function expectDeletedImmediately(orgId: string, connectionId: string): Promise<void> {
    expect(await countForConnection(orgId, connectionId)).toEqual({
      connections: 0,
      credentials: 0,
      busyBlocks: 0,
      eventLinks: 0,
      agendaRows: 0,
    });
    expect(await connectionStatus(orgId, connectionId)).toBeNull();
    await expect(worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId })).rejects.toMatchObject({
      code: 'CALENDAR_NOT_FOUND',
    });
  }

  async function expectDisconnectingForRevoke(orgId: string, connectionId: string): Promise<void> {
    const [counts, status] = await Promise.all([countForConnection(orgId, connectionId), connectionStatus(orgId, connectionId)]);
    await expect(api.query('kernel.calendar.credential', { connectionId }, { actor: system, orgId })).rejects.toBeDefined();
    expect(status).toBe('disconnecting');
    expect(counts).toEqual({
      connections: 1,
      credentials: 1,
      busyBlocks: 0,
      eventLinks: 0,
      agendaRows: 0,
    });
    const sealed = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId }, { actor: system, orgId });
    const opened = vault.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      calendarBinding(orgId, sealed.provider as CalendarProvider, sealed.externalAccount),
    );
    expect(opened).toBe(SECRET);
  }

  function makeMockAdapters() {
    const revokes: Array<{ provider: CalendarProvider; secret: string }> = [];
    const build = (provider: CalendarProvider, oauthProvider: CalendarAdapter['oauthProvider']): CalendarAdapter => ({
      provider,
      oauthProvider,
      pkce: provider !== 'caldav',
      authorizeUrl: () => 'https://example.test/',
      exchange: async () => {
        throw new Error('not used');
      },
      refresh: async () => ({ secret: SECRET, expiresAt: null }),
      busy: async () => ({ busy: [] }),
      writeEvent: async (): Promise<CalendarWriteResult> => ({ ok: true }),
      removeEvent: async (): Promise<CalendarWriteResult> => ({ ok: true }),
      revoke: async (secret) => {
        revokes.push({ provider, secret });
        return provider === 'google' ? { revoked: true } : { revoked: false, reason: 'no_provider_revoke' };
      },
      events: async () => ({ events: [] }),
    });
    return {
      revokes,
      adapters: {
        google_calendar: build('google', 'google_calendar'),
        microsoft_calendar: build('microsoft', 'microsoft_calendar'),
        caldav: build('caldav', 'caldav'),
      } satisfies Record<string, CalendarAdapter>,
    };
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
    workerDb = createDb(workerPool);
    const defs = { commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) };
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(defs);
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

  it('pins definer shape, search_path, EXECUTE matrix, and SESSION_USER guard for cleanup definers', async () => {
    const dropForMember = 'ludy_kernel.calendar_connections_drop_for_member(uuid)';
    const dropOrphans = 'ludy_kernel.calendar_connections_drop_orphans(integer)';
    const retireLocked = 'ludy_kernel.calendar_connections_retire_locked(uuid[],uuid[])';
    const googlePending = 'ludy_kernel.calendar_google_disconnect_pending(text)';
    const googleLock = 'ludy_kernel.calendar_google_lock_accounts(text[])';
    const { matrix, shapes } = await admin(async (c) => {
      const m = await c.query<{ fn: string; role: string }>(
        `SELECT f AS fn, r AS role
         FROM unnest(ARRAY[$2::text, $3::text, $4::text, $5::text, $6::text]) f, unnest($1::text[]) r
         WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')
         ORDER BY 1, 2`,
        [ROLES, dropForMember, dropOrphans, retireLocked, googlePending, googleLock],
      );
      const s = await c.query<{ name: string; definer: boolean; config: string[]; is_public: boolean }>(
        `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
                EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS is_public
         FROM pg_proc p
         WHERE p.oid IN ($1::regprocedure, $2::regprocedure, $3::regprocedure, $4::regprocedure, $5::regprocedure)
         ORDER BY 1`,
        [dropForMember, dropOrphans, retireLocked, googlePending, googleLock],
      );
      return { matrix: m.rows, shapes: s.rows };
    });
    expect(matrix).toEqual([
      { fn: dropForMember, role: 'ludy_app' },
      { fn: dropForMember, role: 'ludy_worker' },
      { fn: dropOrphans, role: 'ludy_worker' },
      { fn: googlePending, role: 'ludy_app' },
      { fn: googlePending, role: 'ludy_worker' },
    ]);
    expect(shapes).toEqual([
      { name: 'calendar_connections_drop_for_member', definer: true, config: ['search_path=pg_catalog, pg_temp'], is_public: false },
      { name: 'calendar_connections_drop_orphans', definer: true, config: ['search_path=pg_catalog, pg_temp'], is_public: false },
      { name: 'calendar_connections_retire_locked', definer: true, config: ['search_path=pg_catalog, pg_temp'], is_public: false },
      { name: 'calendar_google_disconnect_pending', definer: true, config: ['search_path=pg_catalog, pg_temp'], is_public: false },
      { name: 'calendar_google_lock_accounts', definer: true, config: ['search_path=pg_catalog, pg_temp'], is_public: false },
    ]);

    // ludy_app cannot execute calendar_connections_drop_orphans, and the SESSION_USER check holds even if EXECUTE is granted.
    await expect(withRole('ludy_app', (c) => c.query('SELECT ludy_kernel.calendar_connections_drop_orphans(10)'))).rejects.toThrow(/permission denied/);
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(`GRANT EXECUTE ON FUNCTION ${dropOrphans} TO ludy_app`);
        await c.query('SET SESSION AUTHORIZATION ludy_app');
        await expect(c.query('SELECT ludy_kernel.calendar_connections_drop_orphans(10)')).rejects.toMatchObject({
          code: '42501',
          message: 'CALENDAR_FORBIDDEN',
        });
      } finally {
        await c.query('ROLLBACK');
      }
    });
  });

  it('transitions a removed member\'s credentialed active connections to disconnecting for worker revoke, deletes expired/credential-less connections immediately, spares other members/orgs, and does not restore on re-add', async () => {
    const member = await person('leaver');
    const colleague = await person('staying');
    const orgA = await createOrgWithMembers([
      { id: member.id, role: 'member' },
      { id: colleague.id, role: 'member' },
    ]);
    const orgB = await createOrgWithMembers([{ id: member.id, role: 'member' }]);

    const activeGoogle = await connect(orgA.orgId, member.id, 'google');
    const activeCaldav = await connect(orgA.orgId, member.id, 'caldav');
    const noCredGoogle = await connect(orgA.orgId, member.id, 'google');
    const expiredMs = await connect(orgA.orgId, member.id, 'microsoft');
    const disconnectingGoogle = await connect(orgA.orgId, member.id, 'google');
    const colleagueConn = await connect(orgA.orgId, colleague.id, 'google');
    const otherOrgConn = await connect(orgB.orgId, member.id, 'google');

    await seedDependents(orgA.orgId, member.id, activeGoogle.connectionId, 'google');
    await seedDependents(orgA.orgId, member.id, activeCaldav.connectionId, 'caldav');
    await seedDependents(orgA.orgId, member.id, noCredGoogle.connectionId, 'google');
    await seedDependents(orgA.orgId, member.id, expiredMs.connectionId, 'microsoft');
    await seedDependents(orgA.orgId, colleague.id, colleagueConn.connectionId, 'google');
    await seedDependents(orgB.orgId, member.id, otherOrgConn.connectionId, 'google');

    await admin((c) =>
      c.query('UPDATE ludy_kernel.calendar_connection SET write_back = true, read_events = true WHERE org_id = $1 AND id = $2', [
        orgA.orgId,
        activeGoogle.connectionId,
      ]),
    );
    await admin((c) => c.query('DELETE FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [orgA.orgId, noCredGoogle.connectionId]));
    await worker.execute('kernel.calendar.mark_failed', { connectionId: expiredMs.connectionId, status: 'expired', reason: 'refused (invalid_grant)' }, { actor: system, orgId: orgA.orgId });
    await api.execute('kernel.calendar.disconnect', { connectionId: disconnectingGoogle.connectionId }, { actor: asUser(member.id), orgId: orgA.orgId });

    await api.execute('kernel.member.remove', { userId: member.id }, { actor: asMfa(orgA.owner.id), orgId: orgA.orgId });

    // Expired and credential-less connections are deleted immediately; credentialed active connections move to
    // status = 'disconnecting' with busy blocks, event links, and agenda cache cleared while keeping the sealed
    // credential accessible only to ludy_worker for provider grant revocation.
    await expectDeletedImmediately(orgA.orgId, expiredMs.connectionId);
    await expectDeletedImmediately(orgA.orgId, noCredGoogle.connectionId);
    await expectDisconnectingForRevoke(orgA.orgId, activeGoogle.connectionId);
    await expectDisconnectingForRevoke(orgA.orgId, activeCaldav.connectionId);

    // A late in-flight write-back outcome after the connection became disconnecting does not recreate calendar_event_link.
    const lateBookingId = await admin(async (c) => {
      const s = new Date(Date.now() + 90_000_000).toISOString();
      const e = new Date(Date.now() + 93_600_000).toISOString();
      const row = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
         VALUES ($1, $2, $3, $4, 'UTC', 'Late booking', 'booking', $2) RETURNING id`,
        [orgA.orgId, member.id, s, e],
      );
      return row.rows[0]?.id as string;
    });
    const lateLink = await worker.execute<{ skipped?: boolean }>(
      'kernel.calendar.link.record',
      {
        connectionId: activeGoogle.connectionId,
        eventId: lateBookingId,
        externalId: writeBackEventId(orgA.orgId, lateBookingId, activeGoogle.connectionId),
        state: 'written',
        syncedHash: 'sha256:late',
      },
      { actor: system, orgId: orgA.orgId },
    );
    expect(lateLink.skipped).toBe(true);
    expect((await countForConnection(orgA.orgId, activeGoogle.connectionId)).eventLinks).toBe(0);

    // Pre-existing disconnecting connection in orgA stays so the worker can finish revoking the grant (#2144).
    const disconnectingCounts = await countForConnection(orgA.orgId, disconnectingGoogle.connectionId);
    expect(disconnectingCounts.connections).toBe(1);
    expect(disconnectingCounts.credentials).toBe(1);

    // Colleague's connection in orgA and removed member's connection in orgB are completely untouched.
    expect(await countForConnection(orgA.orgId, colleagueConn.connectionId)).toEqual({
      connections: 1,
      credentials: 1,
      busyBlocks: 1,
      eventLinks: 1,
      agendaRows: 1,
    });
    expect(await countForConnection(orgB.orgId, otherOrgConn.connectionId)).toEqual({
      connections: 1,
      credentials: 1,
      busyBlocks: 1,
      eventLinks: 1,
      agendaRows: 1,
    });

    // Re-adding the member does not restore the connections, and connecting the exact same externalAccount is refused
    // until the worker finishes revoking the old grant (so the pending credential is not overwritten and old
    // write_back/read_events flags cannot be inherited).
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgA.orgId, member.id]));
    const listed = await api.query<unknown[]>('kernel.calendar.connections', {}, { actor: asUser(member.id), orgId: orgA.orgId });
    expect(listed).toEqual([]);
    const resealed = vault.seal(SECRET, calendarBinding(orgA.orgId, 'google', activeGoogle.account));
    await expect(
      api.execute(
        'kernel.calendar.connect',
        {
          provider: 'google',
          externalAccount: activeGoogle.account,
          displayName: activeGoogle.account,
          scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
          expiresAt: null,
          credential: { keyId: resealed.keyId, envelope: resealed.envelope.toString('base64') },
        },
        { actor: asUser(member.id), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CALENDAR_DISCONNECT_PENDING', status: 409 });
    const due = await workerPool.query<{ connection_id: string }>('SELECT connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [orgA.orgId]);
    expect(due.rows.map((r) => r.connection_id).sort()).toEqual(
      [colleagueConn.connectionId, disconnectingGoogle.connectionId, activeGoogle.connectionId, activeCaldav.connectionId].sort(),
    );

    // Worker finish-disconnect sweep revokes the grants at the providers and deletes the disconnecting rows.
    const mock = makeMockAdapters();
    const sweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: mock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(sweep.disconnected).toBe(3);
    expect(mock.revokes).toHaveLength(3);
    expect(mock.revokes.filter((r) => r.provider === 'google')).toEqual([
      { provider: 'google', secret: SECRET },
      { provider: 'google', secret: SECRET },
    ]);
    expect(mock.revokes.filter((r) => r.provider === 'caldav')).toEqual([{ provider: 'caldav', secret: SECRET }]);
    await expectDeletedImmediately(orgA.orgId, activeGoogle.connectionId);
    await expectDeletedImmediately(orgA.orgId, activeCaldav.connectionId);
    await expectDeletedImmediately(orgA.orgId, disconnectingGoogle.connectionId);
    expect(await connectionStatus(orgA.orgId, colleagueConn.connectionId)).toBe('active');
    expect(await connectionStatus(orgB.orgId, otherOrgConn.connectionId)).toBe('active');

    // Once the old revoke finished, reconnecting the same externalAccount creates a fresh connection with defaults.
    const freshReconnect = await api.execute<{ connectionId: string; reconnected: boolean }>(
      'kernel.calendar.connect',
      {
        provider: 'google',
        externalAccount: activeGoogle.account,
        displayName: activeGoogle.account,
        scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
        expiresAt: null,
        credential: { keyId: resealed.keyId, envelope: resealed.envelope.toString('base64') },
      },
      { actor: asUser(member.id), orgId: orgA.orgId },
    );
    expect(freshReconnect.reconnected).toBe(false);
    expect(freshReconnect.connectionId).not.toBe(activeGoogle.connectionId);
    const freshListed = await api.query<Array<{ id: string; writeBack: boolean; readEvents: boolean }>>('kernel.calendar.connections', {}, { actor: asUser(member.id), orgId: orgA.orgId });
    expect(freshListed).toEqual([expect.objectContaining({ id: freshReconnect.connectionId, writeBack: false, readEvents: false })]);
  });

  it('refuses direct abuse of calendar_connections_drop_for_member by non-owners, without context, on active members, or across orgs', async () => {
    const adminUser = await person('admin');
    const member = await person('member');
    const viewer = await person('viewer');
    const orgA = await createOrgWithMembers([
      { id: adminUser.id, role: 'admin' },
      { id: member.id, role: 'member' },
      { id: viewer.id, role: 'viewer' },
    ]);
    const orgB = await createOrgWithMembers([]);
    const connA = await connect(orgA.orgId, member.id, 'google');

    // No context.
    await expect(withRole('ludy_app', (c) => c.query('SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid)', [member.id]))).rejects.toThrow('NO_CONTEXT');
    // Non-owners refused.
    for (const actor of [adminUser.id, member.id, viewer.id]) {
      await expect(asMemberSql(actor, orgA.orgId, 'SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid)', [member.id])).rejects.toThrow('CALENDAR_FORBIDDEN');
    }
    // Even the org's owner cannot wipe an active, enabled member's calendar connections.
    await expect(asMemberSql(orgA.owner.id, orgA.orgId, 'SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid)', [member.id])).rejects.toThrow('CALENDAR_FORBIDDEN');
    // Another org's owner cannot touch orgA's connections.
    const crossOrg = await asMemberSql<{ n: number }>(orgB.owner.id, orgB.orgId, 'SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid) AS n', [member.id]);
    expect(crossOrg.rows[0]?.n).toBe(0);
    // Original connection and credential remain intact.
    expect((await countForConnection(orgA.orgId, connA.connectionId)).connections).toBe(1);
    expect((await countForConnection(orgA.orgId, connA.connectionId)).credentials).toBe(1);

    // Worker system context can retire a removed member's connection in that org (and still refuses active members).
    await withRole('ludy_worker', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
        await expect(client.query('SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid)', [member.id])).rejects.toThrow('CALENDAR_FORBIDDEN');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    });
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgA.orgId, member.id]));
    const sysDropped = await withRole('ludy_worker', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA.orgId]);
        const r = await client.query<{ n: number }>('SELECT ludy_kernel.calendar_connections_drop_for_member($1::uuid) AS n', [member.id]);
        await client.query('COMMIT');
        return r.rows[0]?.n ?? 0;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      }
    });
    expect(sysDropped).toBe(1);
    await expectDisconnectingForRevoke(orgA.orgId, connA.connectionId);
    const mock = makeMockAdapters();
    expect(await runCalendarDisconnect({ runtime: worker, broker: vault, adapters: mock.adapters }, { orgId: orgA.orgId, connectionId: connA.connectionId })).toEqual({
      outcome: 'disconnected',
      revoked: true,
    });
    expect(mock.revokes).toEqual([{ provider: 'google', secret: SECRET }]);
    await expectDeletedImmediately(orgA.orgId, connA.connectionId);
  });

  it('transitions all credentialed connections across all orgs to disconnecting when an account is disabled via user_set_disabled, deletes expired rows immediately, revokes in worker sweep, and does not restore on re-enable', async () => {
    const target = await person('disabled-user');
    const peer = await person('peer-user');
    const orgA = await createOrgWithMembers([
      { id: target.id, role: 'member' },
      { id: peer.id, role: 'member' },
    ]);
    const orgB = await createOrgWithMembers([{ id: target.id, role: 'member' }]);

    const connA = await connect(orgA.orgId, target.id, 'google');
    const expiredA = await connect(orgA.orgId, target.id, 'microsoft');
    const connB = await connect(orgB.orgId, target.id, 'caldav');
    const disconnectingB = await connect(orgB.orgId, target.id, 'microsoft');
    const peerConn = await connect(orgA.orgId, peer.id, 'google');

    await seedDependents(orgA.orgId, target.id, connA.connectionId, 'google');
    await seedDependents(orgA.orgId, target.id, expiredA.connectionId, 'microsoft');
    await seedDependents(orgB.orgId, target.id, connB.connectionId, 'caldav');
    await seedDependents(orgA.orgId, peer.id, peerConn.connectionId, 'google');
    await worker.execute('kernel.calendar.mark_failed', { connectionId: expiredA.connectionId, status: 'expired', reason: 'refused (invalid_grant)' }, { actor: system, orgId: orgA.orgId });
    await api.execute('kernel.calendar.disconnect', { connectionId: disconnectingB.connectionId }, { actor: asUser(target.id), orgId: orgB.orgId });

    // Disable via the 3-arg operator path (setUserDisabled -> ludy_kernel.user_set_disabled(text, boolean, text)).
    const disabled = await setUserDisabled(worker, true, { ref: target.email, reason: 'Offboarding security action', code: 'security' });
    expect(disabled).toMatchObject({ userId: target.id, changed: true, orgs: 2 });

    await expectDeletedImmediately(orgA.orgId, expiredA.connectionId);
    await expectDisconnectingForRevoke(orgA.orgId, connA.connectionId);
    await expectDisconnectingForRevoke(orgB.orgId, connB.connectionId);
    // Disconnecting connection preserved for provider revocation; peer's connection untouched.
    expect((await countForConnection(orgB.orgId, disconnectingB.connectionId)).connections).toBe(1);
    expect(await countForConnection(orgA.orgId, peerConn.connectionId)).toEqual({
      connections: 1,
      credentials: 1,
      busyBlocks: 1,
      eventLinks: 1,
      agendaRows: 1,
    });

    // Re-enable the account: old connections do not come back.
    await setUserDisabled(worker, false, { ref: target.id, reason: 'Re-enabled after review', code: 'request' });
    expect(await api.query<unknown[]>('kernel.calendar.connections', {}, { actor: asUser(target.id), orgId: orgA.orgId })).toEqual([]);
    expect(await api.query<unknown[]>('kernel.calendar.connections', {}, { actor: asUser(target.id), orgId: orgB.orgId })).toEqual([]);

    // Also verify the 2-arg user_set_disabled(text, boolean) overload moves active connections to disconnecting and preserves existing disconnecting ones.
    const freshAfterReenable = await connect(orgA.orgId, target.id, 'google');
    const freshDisconnecting = await connect(orgA.orgId, target.id, 'microsoft');
    await seedDependents(orgA.orgId, target.id, freshAfterReenable.connectionId, 'google');
    await api.execute('kernel.calendar.disconnect', { connectionId: freshDisconnecting.connectionId }, { actor: asUser(target.id), orgId: orgA.orgId });
    await withRole('ludy_worker', (c) => c.query('SELECT * FROM ludy_kernel.user_set_disabled($1, true)', [target.id]));
    await expectDisconnectingForRevoke(orgA.orgId, freshAfterReenable.connectionId);
    expect((await countForConnection(orgA.orgId, freshDisconnecting.connectionId)).connections).toBe(1);

    // Worker finish-disconnect sweep revokes all 5 disconnecting connections even while the user account is disabled.
    const mock = makeMockAdapters();
    const sweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: mock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(sweep.disconnected).toBe(5);
    expect(mock.revokes).toHaveLength(5);
    for (const gone of [connA, connB, disconnectingB, freshAfterReenable, freshDisconnecting]) {
      await expectDeletedImmediately(gone === connB || gone === disconnectingB ? orgB.orgId : orgA.orgId, gone.connectionId);
    }
    expect(await connectionStatus(orgA.orgId, peerConn.connectionId)).toBe('active');
  });

  it('sweeps orphaned connections via calendar_connections_drop_orphans / syncCalendars while preserving active members, demoted viewers, and disconnecting connections, and refuses calendar_credential_put for disabled accounts', async () => {
    const rawRemoved = await person('raw-removed');
    const rawDisabled = await person('raw-disabled');
    const demotedViewer = await person('demoted-viewer');
    const activeMember = await person('active-member');
    const disconnectingRemoved = await person('disconnecting-removed');
    const o = await createOrgWithMembers([
      { id: rawRemoved.id, role: 'member' },
      { id: rawDisabled.id, role: 'member' },
      { id: demotedViewer.id, role: 'member' },
      { id: activeMember.id, role: 'member' },
      { id: disconnectingRemoved.id, role: 'member' },
    ]);

    const cRemoved = await connect(o.orgId, rawRemoved.id, 'google');
    const cExpiredRemoved = await connect(o.orgId, rawRemoved.id, 'microsoft');
    const cNoCredRemoved = await connect(o.orgId, rawRemoved.id, 'google');
    const cDisabled = await connect(o.orgId, rawDisabled.id, 'caldav');
    const cViewer = await connect(o.orgId, demotedViewer.id, 'google');
    const cActive = await connect(o.orgId, activeMember.id, 'google');
    const cDisconnecting = await connect(o.orgId, disconnectingRemoved.id, 'google');

    await seedDependents(o.orgId, rawRemoved.id, cRemoved.connectionId, 'google');
    await seedDependents(o.orgId, rawRemoved.id, cExpiredRemoved.connectionId, 'microsoft');
    await seedDependents(o.orgId, rawRemoved.id, cNoCredRemoved.connectionId, 'google');
    await seedDependents(o.orgId, rawDisabled.id, cDisabled.connectionId, 'caldav');
    await admin((c) => c.query('DELETE FROM ludy_kernel.calendar_credential WHERE org_id = $1 AND id = $2', [o.orgId, cNoCredRemoved.connectionId]));
    await worker.execute('kernel.calendar.mark_failed', { connectionId: cExpiredRemoved.connectionId, status: 'expired', reason: 'refused (invalid_grant)' }, { actor: system, orgId: o.orgId });
    await api.execute('kernel.calendar.disconnect', { connectionId: cDisconnecting.connectionId }, { actor: asUser(disconnectingRemoved.id), orgId: o.orgId });

    // Simulate a mid-transaction disable: enter user context while enabled, disable on another connection, then attempt
    // calendar_credential_put in the already-open transaction. calendar_credential_put itself must refuse CALENDAR_FORBIDDEN.
    await withRole('ludy_app', async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(rawDisabled.id, o.orgId)]);
        await admin(async (c) => {
          await c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = ANY($2::uuid[])', [o.orgId, [rawRemoved.id, disconnectingRemoved.id]]);
          await c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [rawDisabled.id]);
          await c.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, demotedViewer.id]);
        });
        await expect(
          client.query('SELECT ludy_kernel.calendar_credential_put($1::uuid, $2, $3::bytea)', [cDisabled.connectionId, 'k', Buffer.from([1, 2, 3])]),
        ).rejects.toThrow('CALENDAR_FORBIDDEN');
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
      }
    });

    // Orphan sweep deletes expired/credential-less orphans immediately and transitions credentialed orphans to
    // disconnecting (with dependents cleared), while sparing demoted viewers, active members, and disconnecting rows.
    const sweepOutcome = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: {},
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
      listDue: async () => [],
    });
    expect(sweepOutcome.orphansDropped).toBeGreaterThanOrEqual(4);
    expect(await calendarConnectionsDropOrphans(workerDb)).toBe(0);

    await expectDeletedImmediately(o.orgId, cExpiredRemoved.connectionId);
    await expectDeletedImmediately(o.orgId, cNoCredRemoved.connectionId);
    await expectDisconnectingForRevoke(o.orgId, cRemoved.connectionId);
    await expectDisconnectingForRevoke(o.orgId, cDisabled.connectionId);
    // Demoted viewer, active member, and disconnecting connection remain intact.
    expect((await countForConnection(o.orgId, cViewer.connectionId)).connections).toBe(1);
    expect((await countForConnection(o.orgId, cActive.connectionId)).connections).toBe(1);
    expect((await countForConnection(o.orgId, cDisconnecting.connectionId)).connections).toBe(1);
    const due = await workerPool.query<{ connection_id: string }>('SELECT connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [o.orgId]);
    expect(due.rows.map((r) => r.connection_id).sort()).toEqual(
      [cActive.connectionId, cDisconnecting.connectionId, cRemoved.connectionId, cDisabled.connectionId].sort(),
    );

    // Subsequent worker sweep revokes and deletes all disconnecting orphans while sparing cViewer and cActive.
    const mock = makeMockAdapters();
    const finishSweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: mock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(finishSweep.disconnected).toBe(3);
    expect(mock.revokes).toHaveLength(3);
    await expectDeletedImmediately(o.orgId, cRemoved.connectionId);
    await expectDeletedImmediately(o.orgId, cDisabled.connectionId);
    expect(await connectionStatus(o.orgId, cViewer.connectionId)).toBe('active');
    expect(await connectionStatus(o.orgId, cActive.connectionId)).toBe('active');
  });

  it('preserves a shared Google OAuth grant across orgs/users, serializes concurrent removals, blocks cross-org reconnect while revoke is pending, and revokes once the last active org retires', async () => {
    const userA = await person('shared-google-a');
    const userB = await person('shared-google-b');
    const userC = await person('shared-google-c');
    const orgA = await createOrgWithMembers([{ id: userA.id, role: 'member' }]);
    const orgB = await createOrgWithMembers([{ id: userB.id, role: 'member' }]);
    const orgC = await createOrgWithMembers([{ id: userC.id, role: 'member' }]);
    const sharedAccount = `shared-${randomUUID().slice(0, 8)}@gmail.test`;

    const connA = await connect(orgA.orgId, userA.id, 'google', sharedAccount);
    const connB = await connect(orgB.orgId, userB.id, 'google', sharedAccount);
    await seedDependents(orgA.orgId, userA.id, connA.connectionId, 'google');
    await seedDependents(orgB.orgId, userB.id, connB.connectionId, 'google');

    // Removing userA from orgA deletes orgA's row immediately without calling Google revoke, leaving userB's connection
    // in orgB active even across distinct Ludy user_ids.
    await api.execute('kernel.member.remove', { userId: userA.id }, { actor: asMfa(orgA.owner.id), orgId: orgA.orgId });
    await expectDeletedImmediately(orgA.orgId, connA.connectionId);
    expect(await connectionStatus(orgB.orgId, connB.connectionId)).toBe('active');
    const orgBSealed = await worker.query<SealedCalendarCredential>('kernel.calendar.credential', { connectionId: connB.connectionId }, { actor: system, orgId: orgB.orgId });
    expect(orgBSealed.externalAccount).toBe(sharedAccount);

    // Removing userB from orgB (now the last active org holding that Google grant) moves connB to disconnecting.
    await api.execute('kernel.member.remove', { userId: userB.id }, { actor: asMfa(orgB.owner.id), orgId: orgB.orgId });
    await expectDisconnectingForRevoke(orgB.orgId, connB.connectionId);

    // While connB's revoke is pending, connecting the same Google account in orgC is refused so the pending revoke
    // cannot invalidate a newly issued grant in orgC.
    const sealedC = vault.seal(SECRET, calendarBinding(orgC.orgId, 'google', sharedAccount));
    await expect(
      api.execute(
        'kernel.calendar.connect',
        {
          provider: 'google',
          externalAccount: sharedAccount,
          displayName: sharedAccount,
          scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
          expiresAt: null,
          credential: { keyId: sealedC.keyId, envelope: sealedC.envelope.toString('base64') },
        },
        { actor: asUser(userC.id), orgId: orgC.orgId },
      ),
    ).rejects.toMatchObject({ code: 'CALENDAR_DISCONNECT_PENDING', status: 409 });

    const mock = makeMockAdapters();
    const sweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: mock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(sweep.disconnected).toBe(1);
    expect(mock.revokes).toEqual([{ provider: 'google', secret: SECRET }]);
    await expectDeletedImmediately(orgB.orgId, connB.connectionId);

    // Once the revoke completes, orgC can connect the Google account cleanly.
    const connectedC = await connect(orgC.orgId, userC.id, 'google', sharedAccount);
    expect(await connectionStatus(orgC.orgId, connectedC.connectionId)).toBe('active');

    // Concurrent removals of two connections sharing the same Google account serialize via the account advisory lock:
    // exactly one deletes immediately and the other moves to disconnecting for worker revocation.
    const concUser1 = await person('conc-google-1');
    const concUser2 = await person('conc-google-2');
    const concOrg1 = await createOrgWithMembers([{ id: concUser1.id, role: 'member' }]);
    const concOrg2 = await createOrgWithMembers([{ id: concUser2.id, role: 'member' }]);
    const concAccount = `conc-${randomUUID().slice(0, 8)}@gmail.test`;
    const concConn1 = await connect(concOrg1.orgId, concUser1.id, 'google', concAccount);
    const concConn2 = await connect(concOrg2.orgId, concUser2.id, 'google', concAccount);
    await Promise.all([
      api.execute('kernel.member.remove', { userId: concUser1.id }, { actor: asMfa(concOrg1.owner.id), orgId: concOrg1.orgId }),
      api.execute('kernel.member.remove', { userId: concUser2.id }, { actor: asMfa(concOrg2.owner.id), orgId: concOrg2.orgId }),
    ]);
    const [s1, s2] = await Promise.all([connectionStatus(concOrg1.orgId, concConn1.connectionId), connectionStatus(concOrg2.orgId, concConn2.connectionId)]);
    expect([s1, s2].sort()).toEqual(['disconnecting', null].sort());
    const concMock = makeMockAdapters();
    const concSweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: concMock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(concSweep.disconnected).toBe(1);
    expect(concMock.revokes).toEqual([{ provider: 'google', secret: SECRET }]);
    await expectDeletedImmediately(concOrg1.orgId, concConn1.connectionId);
    await expectDeletedImmediately(concOrg2.orgId, concConn2.connectionId);
  });

  it('retires and revokes a disabled user\'s connection inside an offboarding org without syncing active connections in that org, and keeps link.record working on expired connections', async () => {
    const target = await person('offboard-disabled');
    const peer = await person('offboard-peer');
    const offOrg = await createOrgWithMembers([
      { id: target.id, role: 'member' },
      { id: peer.id, role: 'member' },
    ]);
    const targetConn = await connect(offOrg.orgId, target.id, 'google');
    const peerConn = await connect(offOrg.orgId, peer.id, 'google');
    await seedDependents(offOrg.orgId, target.id, targetConn.connectionId, 'google');
    await seedDependents(offOrg.orgId, peer.id, peerConn.connectionId, 'google');

    await api.execute('kernel.org.offboard', { confirmSlug: offOrg.slug }, { actor: asMfa(offOrg.owner.id), orgId: offOrg.orgId });
    await withRole('ludy_worker', (c) => c.query('SELECT * FROM ludy_kernel.user_set_disabled($1, true)', [target.id]));

    await expectDisconnectingForRevoke(offOrg.orgId, targetConn.connectionId);
    const due = await workerPool.query<{ connection_id: string }>('SELECT connection_id FROM ludy_kernel.calendar_sync_due(NULL, NULL, 1000) WHERE org_id = $1', [offOrg.orgId]);
    expect(due.rows.map((r) => r.connection_id)).toEqual([targetConn.connectionId]);

    const mock = makeMockAdapters();
    const sweep = await syncCalendars({
      runtime: worker,
      broker: vault,
      workerDb,
      adapters: mock.adapters,
      exclusive: async (run) => ({ ran: true as const, value: await run() }),
    });
    expect(sweep.disconnected).toBe(1);
    expect(mock.revokes).toEqual([{ provider: 'google', secret: SECRET }]);
    await expectDeletedImmediately(offOrg.orgId, targetConn.connectionId);
    // Peer's active connection in the offboarding org was neither synced nor touched.
    expect((await countForConnection(offOrg.orgId, peerConn.connectionId)).busyBlocks).toBe(1);

    // An expired connection (not disconnecting) still records a late write-back link so reconnect preserves it.
    const expOrg = await createOrgWithMembers([{ id: peer.id, role: 'member' }]);
    const expConn = await connect(expOrg.orgId, peer.id, 'google');
    await worker.execute('kernel.calendar.mark_failed', { connectionId: expConn.connectionId, status: 'expired', reason: 'refused (invalid_grant)' }, { actor: system, orgId: expOrg.orgId });
    const bookingId = await admin(async (c) => {
      const s = new Date(Date.now() + 97_200_000).toISOString();
      const e = new Date(Date.now() + 100_800_000).toISOString();
      const row = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
         VALUES ($1, $2, $3, $4, 'UTC', 'Expired link booking', 'booking', $2) RETURNING id`,
        [expOrg.orgId, peer.id, s, e],
      );
      return row.rows[0]?.id as string;
    });
    const expLink = await worker.execute<{ skipped?: boolean }>(
      'kernel.calendar.link.record',
      {
        connectionId: expConn.connectionId,
        eventId: bookingId,
        externalId: writeBackEventId(expOrg.orgId, bookingId, expConn.connectionId),
        state: 'written',
        syncedHash: 'sha256:exp',
      },
      { actor: system, orgId: expOrg.orgId },
    );
    expect(expLink.skipped).toBeUndefined();
    expect((await countForConnection(expOrg.orgId, expConn.connectionId)).eventLinks).toBe(1);
  });
});
