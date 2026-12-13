// SPDX-License-Identifier: AGPL-3.0-only
// A booking's link to a deal (#3103, docs/plan/calendar.md "Deal links") on PostgreSQL 17: ludy_crm.booking.deal_id is keyed with the org, so a booking of one org can never
// name a deal of another, whoever writes it (a member, the worker's system context, the public page's definer), and an org's members cannot reach another org's booking to change
// its link. A deal that is deleted leaves its bookings in place with the link cleared; the public page's definer is executable by the API's login alone.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
// Set CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BookingDealChanged, DealBookings } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface OrgRows {
  orgId: string;
  slug: string;
  owner: string;
  party: string;
  deal: string;
  eventType: string;
  booking: string;
}

suite('a booking never names another org\'s deal on PostgreSQL (#3103)', () => {
  const dbName = `ludy_test_booking_deal_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let runtime!: Runtime;
  let a: OrgRows;
  let b: OrgRows;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  // Runs fn as a login role, after entering a context when one is given; always rolled back.
  async function inContext<T>(url: string, enter: ((c: pg.Client) => Promise<unknown>) | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      if (enter) await enter(c);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  const asMember = <T>(o: OrgRows, fn: (c: pg.Client) => Promise<T>) =>
    inContext(appUrl, (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(o.owner, o.orgId)]), fn);
  const asSystem = <T>(o: OrgRows, fn: (c: pg.Client) => Promise<T>) => inContext(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]), fn);
  // What a statement did: its row count, or the SQLSTATE of its refusal.
  const outcome = (p: Promise<pg.QueryResult>) =>
    p.then(
      (r) => ({ rows: r.rowCount ?? 0, code: '' }),
      (error: { code?: string }) => ({ rows: -1, code: error.code ?? '?' }),
    );
  const dealOf = async (c: pg.Client, o: OrgRows) => (await c.query<{ deal_id: string | null }>('SELECT deal_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, o.booking])).rows[0]?.deal_id;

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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...crmQueries],
    });
    const make = async (name: string): Promise<OrgRows> => {
      const owner = await upsertIdentity(db, { issuer: 'booking-deal-link', subject: name, email: `${name}@booking-deal-link.test`, name: null });
      const { orgId } = await createOrg(runtime, asUser(owner), `Công ty ${name}`);
      return admin(async (c) => {
        const slug = (await c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId])).rows[0]!.slug;
        const party = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách', 'person') RETURNING id", [orgId])).rows[0]!.id;
        const stage = (await c.query<{ id: string }>("INSERT INTO ludy_crm.pipeline_stage (org_id, name, kind, position) VALUES ($1, 'Mới', 'open', 1) RETURNING id", [orgId])).rows[0]!.id;
        const deal = (await c.query<{ id: string }>("INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, 'Cơ hội', $3, 'V', $4) RETURNING id", [orgId, party, stage, owner])).rows[0]!.id;
        const eventType = (await c.query<{ id: string }>("INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, 'tu-van', 'Tư vấn', 30, $2, $2) RETURNING id", [orgId, owner])).rows[0]!.id;
        const start = new Date(Date.UTC(2032, 0, 1, name === 'a' ? 1 : 3));
        const event = (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', 'Tư vấn', 'booking', $2) RETURNING id",
            [orgId, owner, start.toISOString(), new Date(start.getTime() + 1_800_000).toISOString()],
          )
        ).rows[0]!.id;
        const booking = (
          await c.query<{ id: string }>(
            "INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, visitor_name, email, time_zone) VALUES ($1, $2, $3, $4, 'confirmed', $5, 'Khách', 'khach@booking-deal-link.test', 'Asia/Ho_Chi_Minh') RETURNING id",
            [orgId, eventType, start.toISOString(), new Date(start.getTime() + 1_800_000).toISOString(), event],
          )
        ).rows[0]!.id;
        return { orgId, slug, owner, party, deal, eventType, booking };
      });
    };
    a = await make('a');
    b = await make('b');
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('refuses a deal of another org from every writer, and takes the org\'s own', async () => {
    const link = (c: pg.Client, deal: string) => outcome(c.query('UPDATE ludy_crm.booking SET deal_id = $3 WHERE org_id = $1 AND id = $2', [a.orgId, a.booking, deal]));
    // A member of org A, and the worker's system context for org A: another org's deal breaks the (org_id, deal_id) key; the org's own deal links.
    for (const as of [asMember, asSystem]) {
      expect(await as(a, (c) => link(c, b.deal))).toEqual({ rows: -1, code: '23503' });
      expect(await as(a, (c) => link(c, randomUUID()))).toEqual({ rows: -1, code: '23503' });
      expect(await as(a, async (c) => [await link(c, a.deal), await dealOf(c, a)])).toEqual([{ rows: 1, code: '' }, a.deal]);
    }
    // A new booking of org A that names org B's deal is refused as well.
    const insert = (c: pg.Client, deal: string) =>
      outcome(
        c.query(
          "INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, visitor_name, email, time_zone, deal_id) VALUES ($1, $2, now() + interval '2 days', now() + interval '2 days 30 minutes', 'pending', 'Khách', 'moi@booking-deal-link.test', 'Asia/Ho_Chi_Minh', $3)",
          [a.orgId, a.eventType, deal],
        ),
      );
    expect(await asMember(a, (c) => insert(c, b.deal))).toEqual({ rows: -1, code: '23503' });
    expect(await asMember(a, (c) => insert(c, a.deal))).toEqual({ rows: 1, code: '' });
    // Nothing of that stayed: every write above was rolled back.
    expect(await admin((c) => dealOf(c, a))).toBeNull();
  });

  it('shows org B nothing of org A\'s booking and lets it change none of its links', async () => {
    await admin((c) => c.query('UPDATE ludy_crm.booking SET deal_id = $3 WHERE org_id = $1 AND id = $2', [a.orgId, a.booking, a.deal]));
    try {
      for (const as of [asMember, asSystem]) {
        expect(await as(b, async (c) => (await c.query('SELECT 1 FROM ludy_crm.booking WHERE org_id = $1', [a.orgId])).rowCount)).toBe(0);
        // The write names org A's row from org B's context: no row is visible to change, so nothing changes.
        expect(await as(b, (c) => outcome(c.query('UPDATE ludy_crm.booking SET deal_id = NULL WHERE org_id = $1 AND id = $2', [a.orgId, a.booking])))).toEqual({ rows: 0, code: '' });
        // A booking row written for org A from org B's context is refused by the row policy, whatever deal it names.
        const forged = (c: pg.Client, deal: string | null) =>
          outcome(
            c.query(
              "INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, visitor_name, email, time_zone, deal_id) VALUES ($1, $2, now() + interval '3 days', now() + interval '3 days 30 minutes', 'pending', 'Khách', 'x@booking-deal-link.test', 'Asia/Ho_Chi_Minh', $3)",
              [a.orgId, a.eventType, deal],
            ),
          );
        expect(await as(b, (c) => forged(c, null))).toEqual({ rows: -1, code: '42501' });
        expect(await as(b, (c) => forged(c, b.deal))).toEqual({ rows: -1, code: '42501' });
      }
      expect(await admin((c) => dealOf(c, a))).toBe(a.deal);
    } finally {
      await admin((c) => c.query('UPDATE ludy_crm.booking SET deal_id = NULL WHERE org_id = $1 AND id = $2', [a.orgId, a.booking]));
    }
  });

  it('clears the link of a deal that is deleted and keeps the booking', async () => {
    await admin((c) => c.query('UPDATE ludy_crm.booking SET deal_id = $3 WHERE org_id = $1 AND id = $2', [a.orgId, a.booking, a.deal]));
    const seen = await asMember(a, async (c) => {
      await c.query('DELETE FROM ludy_crm.deal WHERE org_id = $1 AND id = $2', [a.orgId, a.deal]);
      return (await c.query<{ status: string; deal_id: string | null }>('SELECT status, deal_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [a.orgId, a.booking])).rows[0];
    });
    expect(seen).toEqual({ status: 'confirmed', deal_id: null });
    await admin((c) => c.query('UPDATE ludy_crm.booking SET deal_id = NULL WHERE org_id = $1 AND id = $2', [a.orgId, a.booking]));
  });

  it('lets a request name a deal of its own org alone, and only the API\'s login run the definer', async () => {
    const request = (c: pg.Client, org: OrgRows, deal: string | null) =>
      c
        .query<{ id: string | null }>(
          "SELECT ludy_crm.booking_request_deal($1, 'tu-van', now() + interval '2 days', 'Khách web', 'web@booking-deal-link.test', NULL, NULL, 'Asia/Ho_Chi_Minh', $2::bytea, $3::uuid) AS id",
          [org.slug, `\\x${randomBytes(32).toString('hex')}`, deal],
        )
        .then((r) => r.rows[0]?.id ?? null);
    const dealOfRequest = async (c: pg.Client, org: OrgRows, id: string | null) =>
      (await c.query<{ deal_id: string | null }>('SELECT deal_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [org.orgId, id])).rows[0]?.deal_id;
    // Org A's request that names org A's deal keeps it; one that names org B's deal, or nothing, has none, and the answer is the same: a booking id.
    expect(
      await inContext(appUrl, null, async (c) => {
        const own = await request(c, a, a.deal);
        const foreign = await request(c, a, b.deal);
        const none = await request(c, a, null);
        // The API's login reads no row without a context: org A's owner reads what the definer wrote, in the same transaction.
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(a.owner, a.orgId)]);
        return [own !== null, foreign !== null, none !== null, await dealOfRequest(c, a, own), await dealOfRequest(c, a, foreign), await dealOfRequest(c, a, none)];
      }),
    ).toEqual([true, true, true, a.deal, null, null]);
    // Only ludy_app executes it, as it does booking_request.
    const grants = await admin(async (c) =>
      (
        await c.query<{ role: string; can: boolean }>(
          `SELECT r.role, has_function_privilege(r.role, 'ludy_crm.booking_request_deal(text,text,timestamptz,text,text,text,text,text,bytea,uuid)', 'EXECUTE') AS can
           FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)`,
        )
      ).rows,
    );
    expect(grants.map((g) => [g.role, g.can])).toEqual([
      ['ludy_app', true],
      ['ludy_worker', false],
      ['ludy_tenant', false],
      ['ludy_definer_tenant', false],
      ['public', false],
    ]);
  });

  it('records deal_link_source = page only when booking_request_deal attaches a deal of the same org (#3116)', async () => {
    const request = (c: pg.Client, org: OrgRows, deal: string | null) =>
      c
        .query<{ id: string | null }>(
          "SELECT ludy_crm.booking_request_deal($1, 'tu-van', now() + interval '3 days', 'Khách web', 'web2@booking-deal-link.test', NULL, NULL, 'Asia/Ho_Chi_Minh', $2::bytea, $3::uuid) AS id",
          [org.slug, `\\x${randomBytes(32).toString('hex')}`, deal],
        )
        .then((r) => r.rows[0]?.id ?? null);
    const linkOf = async (c: pg.Client, org: OrgRows, id: string | null) =>
      (await c.query<{ deal_id: string | null; deal_link_source: string | null }>('SELECT deal_id, deal_link_source FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [org.orgId, id])).rows[0];
    expect(
      await inContext(appUrl, null, async (c) => {
        const own = await request(c, a, a.deal);
        const foreign = await request(c, a, b.deal);
        const none = await request(c, a, null);
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(a.owner, a.orgId)]);
        return [await linkOf(c, a, own), await linkOf(c, a, foreign), await linkOf(c, a, none)];
      }),
    ).toEqual([
      { deal_id: a.deal, deal_link_source: 'page' },
      { deal_id: null, deal_link_source: null },
      { deal_id: null, deal_link_source: null },
    ]);
  });

  it('enforces host and role authorization on crm.booking.link_deal, unlink_deal, and crm.deal.bookings mine scope through Runtime (#3116)', async () => {
    const host = await upsertIdentity(db, { issuer: 'booking-deal-link', subject: 'host-a', email: 'host-a@booking-deal-link.test', name: null });
    const other = await upsertIdentity(db, { issuer: 'booking-deal-link', subject: 'other-a', email: 'other-a@booking-deal-link.test', name: null });
    const adminMember = await upsertIdentity(db, { issuer: 'booking-deal-link', subject: 'admin-a', email: 'admin-a@booking-deal-link.test', name: null });
    const viewer = await upsertIdentity(db, { issuer: 'booking-deal-link', subject: 'viewer-a', email: 'viewer-a@booking-deal-link.test', name: null });
    const hostBooking = await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'admin'), ($1, $5, 'viewer')",
        [a.orgId, host, other, adminMember, viewer],
      );
      const hostType = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, 'tu-van-host', 'Tư vấn riêng', 30, $2, $2) RETURNING id",
          [a.orgId, host],
        )
      ).rows[0]!.id;
      const start = new Date(Date.UTC(2032, 0, 1, 2));
      const hostEvent = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, $3, $4, 'Asia/Ho_Chi_Minh', 'Tư vấn riêng', 'booking', $2) RETURNING id",
          [a.orgId, host, start.toISOString(), new Date(start.getTime() + 1_800_000).toISOString()],
        )
      ).rows[0]!.id;
      return (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, visitor_name, email, time_zone) VALUES ($1, $2, $3, $4, 'confirmed', $5, 'Khách host', 'khach-host@booking-deal-link.test', 'Asia/Ho_Chi_Minh') RETURNING id",
          [a.orgId, hostType, start.toISOString(), new Date(start.getTime() + 1_800_000).toISOString(), hostEvent],
        )
      ).rows[0]!.id;
    });
    const exec = <T>(orgId: string, userId: string, command: string, input: unknown) => runtime.execute<T>(command, input, { actor: asUser(userId), orgId });
    const query = <T>(orgId: string, userId: string, name: string, input: unknown) => runtime.query<T>(name, input, { actor: asUser(userId), orgId });

    try {
      // Non-host member and viewer cannot link a booking; a host cannot link a booking hosted by someone else.
      await expect(exec(a.orgId, other, 'crm.booking.link_deal', { bookingId: hostBooking, dealId: a.deal })).rejects.toMatchObject({ code: 'BOOKING_HOST_FORBIDDEN', status: 403 });
      await expect(exec(a.orgId, host, 'crm.booking.link_deal', { bookingId: a.booking, dealId: a.deal })).rejects.toMatchObject({ code: 'BOOKING_HOST_FORBIDDEN', status: 403 });
      await expect(exec(a.orgId, viewer, 'crm.booking.link_deal', { bookingId: hostBooking, dealId: a.deal })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      // Cross-org deal and cross-org booking are refused at Runtime level too.
      await expect(exec(a.orgId, host, 'crm.booking.link_deal', { bookingId: hostBooking, dealId: b.deal })).rejects.toMatchObject({ code: 'DEAL_NOT_FOUND', status: 404 });
      await expect(exec(b.orgId, b.owner, 'crm.booking.link_deal', { bookingId: hostBooking, dealId: b.deal })).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND', status: 404 });

      // The host links their own booking; an admin links the owner's booking.
      expect(await exec<BookingDealChanged>(a.orgId, host, 'crm.booking.link_deal', { bookingId: hostBooking, dealId: a.deal })).toEqual({ bookingId: hostBooking, dealId: a.deal });
      expect(await exec<BookingDealChanged>(a.orgId, adminMember, 'crm.booking.link_deal', { bookingId: a.booking, dealId: a.deal })).toEqual({ bookingId: a.booking, dealId: a.deal });

      // Non-host member, another host, and viewer cannot unlink a booking they do not host.
      await expect(exec(a.orgId, other, 'crm.booking.unlink_deal', { bookingId: hostBooking })).rejects.toMatchObject({ code: 'BOOKING_HOST_FORBIDDEN', status: 403 });
      await expect(exec(a.orgId, host, 'crm.booking.unlink_deal', { bookingId: a.booking })).rejects.toMatchObject({ code: 'BOOKING_HOST_FORBIDDEN', status: 403 });
      await expect(exec(a.orgId, viewer, 'crm.booking.unlink_deal', { bookingId: hostBooking })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      // crm.deal.bookings: owner and admin see all of the deal's bookings; a member sees only bookings they lead or hold (mine scope); viewer is 403; other org is 404.
      expect((await query<DealBookings>(a.orgId, a.owner, 'crm.deal.bookings', { dealId: a.deal })).upcoming.map((x) => x.id)).toEqual([a.booking, hostBooking]);
      expect((await query<DealBookings>(a.orgId, adminMember, 'crm.deal.bookings', { dealId: a.deal })).upcoming.map((x) => x.id)).toEqual([a.booking, hostBooking]);
      expect((await query<DealBookings>(a.orgId, host, 'crm.deal.bookings', { dealId: a.deal })).upcoming.map((x) => x.id)).toEqual([hostBooking]);
      expect(await query<DealBookings>(a.orgId, other, 'crm.deal.bookings', { dealId: a.deal })).toEqual({ upcoming: [], past: [] });
      await expect(query(a.orgId, viewer, 'crm.deal.bookings', { dealId: a.deal })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      await expect(query(b.orgId, b.owner, 'crm.deal.bookings', { dealId: a.deal })).rejects.toMatchObject({ code: 'DEAL_NOT_FOUND', status: 404 });

      // Host unlinks their own booking; admin unlinks the owner's booking.
      expect(await exec<BookingDealChanged>(a.orgId, host, 'crm.booking.unlink_deal', { bookingId: hostBooking })).toEqual({ bookingId: hostBooking, dealId: null });
      expect(await exec<BookingDealChanged>(a.orgId, adminMember, 'crm.booking.unlink_deal', { bookingId: a.booking })).toEqual({ bookingId: a.booking, dealId: null });
    } finally {
      await admin((c) => c.query('UPDATE ludy_crm.booking SET deal_id = NULL, deal_link_source = NULL WHERE org_id = $1', [a.orgId]));
    }
  });

  it('stamps deal_vouched_party_id in booking_request_signed_deal only when all four bindings match live canonical rows, and grants EXECUTE to ludy_app alone (#8250)', async () => {
    const requestSigned = (
      c: pg.Client,
      org: OrgRows,
      tokenOrgId: string,
      tokenEventTypeId: string,
      dealId: string,
      vouchedPartyId: string,
    ) =>
      c
        .query<{ id: string | null }>(
          "SELECT ludy_crm.booking_request_signed_deal($1, 'tu-van', now() + interval '4 days', 'Khách ký', 'signed@booking-deal-link.test', NULL, NULL, 'Asia/Ho_Chi_Minh', $2::bytea, $3::uuid, $4::uuid, $5::uuid, $6::uuid, NULL) AS id",
          [org.slug, `\\x${randomBytes(32).toString('hex')}`, tokenOrgId, tokenEventTypeId, dealId, vouchedPartyId],
        )
        .then((r) => r.rows[0]?.id ?? null);
    const vouchOf = async (c: pg.Client, org: OrgRows, id: string | null) =>
      (
        await c.query<{ deal_id: string | null; deal_link_source: string | null; deal_vouched_party_id: string | null }>(
          'SELECT deal_id, deal_link_source, deal_vouched_party_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2',
          [org.orgId, id],
        )
      ).rows[0];

    const extraParty = await admin(async (c) => {
      const p = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách khác', 'person') RETURNING id", [a.orgId])).rows[0]!.id;
      const erased = (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, erased_at) VALUES ($1, 'Đã xóa', 'person', now()) RETURNING id", [a.orgId])).rows[0]!.id;
      const stage = (await c.query<{ id: string }>('SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 LIMIT 1', [a.orgId])).rows[0]!.id;
      const erasedDeal = (
        await c.query<{ id: string }>(
          "INSERT INTO ludy_crm.deal (org_id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, 'Cơ hội xóa', $3, 'Z', $4) RETURNING id",
          [a.orgId, erased, stage, a.owner],
        )
      ).rows[0]!.id;
      return { otherParty: p, erasedParty: erased, erasedDeal };
    });

    expect(
      await inContext(appUrl, null, async (c) => {
        const valid = await requestSigned(c, a, a.orgId, a.eventType, a.deal, a.party);
        const wrongOrg = await requestSigned(c, a, b.orgId, a.eventType, a.deal, a.party);
        const wrongType = await requestSigned(c, a, a.orgId, b.eventType, a.deal, a.party);
        const wrongDeal = await requestSigned(c, a, a.orgId, a.eventType, b.deal, a.party);
        const wrongParty = await requestSigned(c, a, a.orgId, a.eventType, a.deal, extraParty.otherParty);
        const erasedParty = await requestSigned(c, a, a.orgId, a.eventType, extraParty.erasedDeal, extraParty.erasedParty);
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(a.owner, a.orgId)]);
        return [
          await vouchOf(c, a, valid),
          await vouchOf(c, a, wrongOrg),
          await vouchOf(c, a, wrongType),
          await vouchOf(c, a, wrongDeal),
          await vouchOf(c, a, wrongParty),
          await vouchOf(c, a, erasedParty),
        ];
      }),
    ).toEqual([
      { deal_id: a.deal, deal_link_source: 'page', deal_vouched_party_id: a.party },
      { deal_id: null, deal_link_source: null, deal_vouched_party_id: null },
      { deal_id: null, deal_link_source: null, deal_vouched_party_id: null },
      { deal_id: null, deal_link_source: null, deal_vouched_party_id: null },
      { deal_id: null, deal_link_source: null, deal_vouched_party_id: null },
      { deal_id: null, deal_link_source: null, deal_vouched_party_id: null },
    ]);

    const grants = await admin(async (c) =>
      (
        await c.query<{ role: string; can: boolean }>(
          `SELECT r.role, has_function_privilege(r.role, 'ludy_crm.booking_request_signed_deal(text,text,timestamptz,text,text,text,text,text,bytea,uuid,uuid,uuid,uuid,text)', 'EXECUTE') AS can
           FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)`,
        )
      ).rows,
    );
    expect(grants.map((g) => [g.role, g.can])).toEqual([
      ['ludy_app', true],
      ['ludy_worker', false],
      ['ludy_tenant', false],
      ['ludy_definer_tenant', false],
      ['public', false],
    ]);
  });
});
