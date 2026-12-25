// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy, concurrency, PDPL, org_purge, Customer Hub, and AI/R2 invariants
// for Prepaid Service Packages and Session Credit Packs (#12506, Wave G2).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerPortalLinkCreated,
  CustomerServicePackDetail,
  CustomerServicePackView,
  EngageWakeServicePacks,
  EventType,
  McpServicePacksResult,
  PersonalDataErasure,
  PersonalDataResult,
  ServicePackListResult,
  ServicePackRedeemResult,
  ServicePackTemplateView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import { customerPortalView } from '../../src/customer-portal-link.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
import { draftServicePackRenewalForPack, servicePackAi } from '../../src/service-pack-ai.ts';
import { enterUser } from './fixtures/context-token.ts';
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

const INTERNAL_NOTE_CANARY = 'InternalStaffSecretNote12506';
const BUYER_EMAIL_CANARY = 'pack-buyer-secret-12506@example.com';
const BUYER_NAME_CANARY = 'CustomerSecretPack12506';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

suite('Prepaid Service Packages & Session Credit Packs Security Invariants (#12506)', () => {
  const dbName = `ludy_test_inv_service_packs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool | undefined;
  let db!: Db;
  let rt!: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedOrg(label: string) {
    const owner = await upsertIdentity(db, {
      issuer: 'inv-service-packs-12506',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-service-packs-12506',
      subject: `admin-${label}-${randomUUID()}`,
      email: `admin-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Admin ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-service-packs-12506',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Studio ${label}`);
    const buyerEmail = `${label}-${BUYER_EMAIL_CANARY}`.toLowerCase();
    const partyId = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'admin'), ($1::uuid, $3::uuid, 'viewer')`,
        [orgId, adminUser, viewer],
      );
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `${BUYER_NAME_CANARY}-${label}`, buyerEmail],
      );
      return r.rows[0]!.id;
    });
    return { orgId, owner, adminUser, viewer, partyId, buyerEmail };
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 8 }, dbIds);
    db = createDb(pool);

    const wUrl = new URL(adminUrl);
    wUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerUrl = wUrl.toString();

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries];
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands, queries });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces cross-tenant RLS on all 3 tables, viewer read-only RBAC, and append-only ledger privileges', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');

    const tpl = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Gói 10 buổi', totalSessions: 10, price: '4000000', currency: 'VND', validityDays: 90 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const granted = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: orgA.partyId, templateId: tpl.id, notes: INTERNAL_NOTE_CANARY },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const detail = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: granted.id },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(detail.ledger).toHaveLength(1);

    // Viewer can read, but every mutation is refused with 403 FORBIDDEN.
    const viewerList = await rt.query<ServicePackListResult>(
      'crm.service_pack.list',
      { partyId: orgA.partyId },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerList.packs.map((p) => p.id)).toEqual([granted.id]);

    for (const [cmd, input] of [
      ['crm.service_pack.template.create', { name: 'Bad', totalSessions: 5, price: '1000', currency: 'VND' }],
      ['crm.service_pack.template.toggle', { templateId: tpl.id, active: false }],
      ['crm.service_pack.grant', { partyId: orgA.partyId, name: 'Bad', totalSessions: 3 }],
      ['crm.service_pack.redeem', { packId: granted.id, count: 1 }],
      ['crm.service_pack.adjust', { packId: granted.id, delta: 1 }],
      ['crm.service_pack.cancel', { packId: granted.id }],
      ['crm.service_pack.send_renewal', { packId: granted.id }],
    ] as const) {
      await expect(
        rt.execute(cmd, input, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
        cmd,
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }

    // Cross-org isolation via Runtime AND direct RLS query under ludy_app.
    await expect(
      rt.query('crm.service_pack.get', { packId: granted.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_NOT_FOUND', status: 404 });
    await expect(
      rt.execute('crm.service_pack.redeem', { packId: granted.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_NOT_FOUND', status: 404 });

    const appClient = await pool!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgB.owner, orgB.orgId);
      const r1 = await appClient.query(`SELECT id FROM ludy_crm.service_pack_template WHERE id = $1::uuid`, [tpl.id]);
      const r2 = await appClient.query(`SELECT id FROM ludy_crm.customer_service_pack WHERE id = $1::uuid`, [granted.id]);
      const r3 = await appClient.query(`SELECT id FROM ludy_crm.session_credit_ledger WHERE pack_id = $1::uuid`, [granted.id]);
      expect(r1.rows).toHaveLength(0);
      expect(r2.rows).toHaveLength(0);
      expect(r3.rows).toHaveLength(0);
      await appClient.query('ROLLBACK');

      // Append-only ledger: ludy_app is refused UPDATE and DELETE on session_credit_ledger (42501).
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query(
          `UPDATE ludy_crm.session_credit_ledger SET delta = 999 WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA.orgId, detail.ledger[0]!.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK');

      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query(
          `DELETE FROM ludy_crm.session_credit_ledger WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA.orgId, detail.ledger[0]!.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await appClient.query('ROLLBACK');

      // Deleting a granted pack is blocked by ON DELETE RESTRICT from session_credit_ledger (23503),
      // preventing any cascade-delete bypass of the append-only credit ledger.
      await appClient.query('BEGIN');
      await enterUser(appClient, orgA.owner, orgA.orgId);
      await expect(
        appClient.query(
          `DELETE FROM ludy_crm.customer_service_pack WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA.orgId, granted.id],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    // DB CHECK constraint rejects negative remaining_sessions even as superuser.
    await admin(async (c) => {
      await expect(
        c.query(
          `UPDATE ludy_crm.customer_service_pack SET remaining_sessions = -1 WHERE org_id = $1::uuid AND id = $2::uuid`,
          [orgA.orgId, granted.id],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  it('prevents negative balance, double-deduction, and double-undo under concurrent Promise.all contention', async () => {
    const org = await seedOrg('concurrency');
    const granted = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: org.partyId, name: 'Gói 1 buổi kiểm tra đồng thời', totalSessions: 1, price: '500000', currency: 'VND' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // 5 concurrent redeem calls against 1 remaining session: exactly 1 succeeds, 4 fail with SERVICE_PACK_INSUFFICIENT_CREDITS.
    const redeemSettled = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        rt.execute<ServicePackRedeemResult>(
          'crm.service_pack.redeem',
          { packId: granted.id, count: 1, reasonCode: 'staff_checkin' },
          { actor: asUser(org.owner), orgId: org.orgId },
        ),
      ),
    );
    const redeemedOk = redeemSettled.filter(
      (r): r is PromiseFulfilledResult<ServicePackRedeemResult> => r.status === 'fulfilled',
    );
    const redeemedErr = redeemSettled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(redeemedOk).toHaveLength(1);
    expect(redeemedErr).toHaveLength(4);
    for (const rej of redeemedErr) {
      expect(rej.reason).toMatchObject({ code: 'SERVICE_PACK_INSUFFICIENT_CREDITS', status: 409 });
    }
    const redeemEntryId = redeemedOk[0]!.value.entry.id;

    // 4 concurrent undo calls against the same redeem entry: exactly 1 succeeds, 3 fail with SERVICE_PACK_ALREADY_UNDONE.
    const undoSettled = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        rt.execute<ServicePackRedeemResult>(
          'crm.service_pack.undo',
          { packId: granted.id, ledgerEntryId: redeemEntryId },
          { actor: asUser(org.owner), orgId: org.orgId },
        ),
      ),
    );
    const undoOk = undoSettled.filter(
      (r): r is PromiseFulfilledResult<ServicePackRedeemResult> => r.status === 'fulfilled',
    );
    const undoErr = undoSettled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(undoOk).toHaveLength(1);
    expect(undoErr).toHaveLength(3);
    for (const rej of undoErr) {
      expect(rej.reason).toMatchObject({ code: 'SERVICE_PACK_ALREADY_UNDONE', status: 409 });
    }

    const after = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: granted.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(after.pack.remainingSessions).toBe(1);
    expect(after.pack.status).toBe('active');
    expect(after.ledger.map((e) => e.entryKind)).toEqual(['undo', 'redeem', 'grant']);

    // Cross-pack booking contention & party-ownership invariants:
    // Two active packs for the same customer racing on the SAME bookingId must only allow 1 redeem.
    const secondPack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: org.partyId, name: 'Gói thứ 2 kiểm tra booking', totalSessions: 2, price: '900000', currency: 'VND' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const eventType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        title: 'Buổi tập invariant',
        slug: 'buoi-tap-invariant',
        description: null,
        durationMin: 60,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 30,
        horizonDays: 30,
        dailyLimit: null,
        locationKind: 'in_person',
        locationValue: 'Phòng 1',
        hostUserId: org.owner,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const { ownBookingId, otherBookingId, unverifiedBookingId } = await admin(async (c) => {
      const other = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1::uuid, 'Other Guest', 'person') RETURNING id`,
        [org.orgId],
      );
      const makeBooking = async (partyId: string | null, unverified: boolean, startIso: string, endIso: string) => {
        const ce = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
           VALUES ($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, 'Asia/Ho_Chi_Minh', 'Booking', 'booking', $2::uuid)
           RETURNING id`,
          [org.orgId, org.owner, startIso, endIso],
        );
        const b = await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.booking
             (org_id, event_type_id, calendar_event_id, party_id, party_unverified,
              visitor_name, email, starts_at, ends_at, time_zone, status)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
                   'Guest', 'guest@example.test', $6::timestamptz, $7::timestamptz, 'Asia/Ho_Chi_Minh', 'confirmed')
           RETURNING id`,
          [org.orgId, eventType.id, ce.rows[0]!.id, partyId, unverified, startIso, endIso],
        );
        return b.rows[0]!.id;
      };
      return {
        ownBookingId: await makeBooking(org.partyId, false, '2026-12-25T02:00:00Z', '2026-12-25T03:00:00Z'),
        otherBookingId: await makeBooking(other.rows[0]!.id, false, '2026-12-25T04:00:00Z', '2026-12-25T05:00:00Z'),
        unverifiedBookingId: await makeBooking(org.partyId, true, '2026-12-25T06:00:00Z', '2026-12-25T07:00:00Z'),
      };
    });

    // Cross-customer booking redemption is refused with SERVICE_PACK_PARTY_MISMATCH (422).
    await expect(
      rt.execute(
        'crm.service_pack.redeem',
        { packId: granted.id, bookingId: otherBookingId, count: 1, reasonCode: 'booking_attended' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_PARTY_MISMATCH', status: 422 });

    // Unverified public booking with explicit packId is refused with SERVICE_PACK_PARTY_MISMATCH (422).
    await expect(
      rt.execute(
        'crm.booking.mark_attended',
        { bookingId: unverifiedBookingId, attended: true, packId: granted.id },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_PARTY_MISMATCH', status: 422 });

    // Two different packs racing on the exact same bookingId: booking row FOR UPDATE serializes both,
    // so exactly 1 succeeds and the other fails with SERVICE_PACK_BOOKING_ALREADY_REDEEMED (409).
    const crossPackRace = await Promise.allSettled([
      rt.execute<ServicePackRedeemResult>(
        'crm.service_pack.redeem',
        { packId: granted.id, bookingId: ownBookingId, count: 1, reasonCode: 'booking_attended' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
      rt.execute<ServicePackRedeemResult>(
        'crm.service_pack.redeem',
        { packId: secondPack.id, bookingId: ownBookingId, count: 1, reasonCode: 'booking_attended' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ]);
    const crossOk = crossPackRace.filter((r) => r.status === 'fulfilled');
    const crossErr = crossPackRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(crossOk).toHaveLength(1);
    expect(crossErr).toHaveLength(1);
    expect(crossErr[0]!.reason).toMatchObject({ code: 'SERVICE_PACK_BOOKING_ALREADY_REDEEMED', status: 409 });
  });

  it('projects live packs on Customer Hub across merged party cluster with zero internal notes, zero PII, and zero UUIDs', async () => {
    const org = await seedOrg('hub');
    const { dupPartyId, otherPartyId } = await admin(async (c) => {
      const dup = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of)
         VALUES ($1::uuid, 'Dup Contact', 'person', $2::uuid)
         RETURNING id`,
        [org.orgId, org.partyId],
      );
      const other = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind)
         VALUES ($1::uuid, 'Other Customer', 'person')
         RETURNING id`,
        [org.orgId],
      );
      return { dupPartyId: dup.rows[0]!.id, otherPartyId: other.rows[0]!.id };
    });

    const activePack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      {
        partyId: org.partyId,
        name: 'Gói 10 buổi Spa',
        totalSessions: 10,
        price: '3000000',
        currency: 'VND',
        validityDays: 90,
        notes: INTERNAL_NOTE_CANARY,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<ServicePackRedeemResult>(
      'crm.service_pack.redeem',
      { packId: activePack.id, count: 1, reasonCode: 'staff_checkin' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    // Grant pack directly onto the merged duplicate row (must appear via canonical cluster) and a cancelled pack (must be excluded).
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.customer_service_pack
           (org_id, party_id, name, total_sessions, remaining_sessions, price, currency, status, notes)
         VALUES ($1::uuid, $2::uuid, 'Gói từ hồ sơ gộp', 5, 3, 1500000, 'VND', 'active', $3)`,
        [org.orgId, dupPartyId, INTERNAL_NOTE_CANARY],
      );
    });
    const cancelledPack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: org.partyId, name: 'Gói đã hủy ẩn', totalSessions: 4, notes: INTERNAL_NOTE_CANARY },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<CustomerServicePackView>(
      'crm.service_pack.cancel',
      { packId: cancelledPack.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: otherPartyId, name: 'Gói khách khác', totalSessions: 6 },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    const link = await rt.execute<CustomerPortalLinkCreated>(
      'crm.customer_portal.link_create',
      { partyId: org.partyId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const hub = await customerPortalView(rt, { token: link.token });
    expect(hub).not.toBeNull();
    expect(hub!.servicePacks.map((p) => p.name).sort()).toEqual(['Gói 10 buổi Spa', 'Gói từ hồ sơ gộp']);
    const spa = hub!.servicePacks.find((p) => p.name === 'Gói 10 buổi Spa')!;
    expect(spa.remainingSessions).toBe(9);
    expect(spa.totalSessions).toBe(10);
    expect(spa.status).toBe('active');
    expect(spa.recentHistory.map((h) => h.entryKind)).toEqual(['redeem', 'grant']);

    const serialized = JSON.stringify(hub!.servicePacks);
    expect(serialized).not.toContain(INTERNAL_NOTE_CANARY);
    expect(serialized).not.toContain(BUYER_EMAIL_CANARY);
    expect(serialized).not.toContain(BUYER_NAME_CANARY);
    expect(serialized).not.toContain('Gói đã hủy ẩn');
    expect(serialized).not.toContain('Gói khách khác');
    expect(UUID_RE.test(serialized)).toBe(false);
  });

  it('covers PDPL personal-data find/erase on pack notes and removes all 3 tables on org_purge(30)', async () => {
    const orgVictim = await seedOrg('pdpl-purge-victim');
    const orgSurvivor = await seedOrg('pdpl-purge-survivor');

    const tplV = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Template Victim', totalSessions: 8, price: '2000000', currency: 'VND' },
      { actor: asUser(orgVictim.owner), orgId: orgVictim.orgId },
    );
    const customPackNameCanary = `Gói riêng ${BUYER_NAME_CANARY}`;
    const packV = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: orgVictim.partyId, templateId: tplV.id, name: customPackNameCanary, notes: INTERNAL_NOTE_CANARY },
      { actor: asUser(orgVictim.owner), orgId: orgVictim.orgId },
    );
    await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Template Survivor', totalSessions: 8, price: '2000000', currency: 'VND' },
      { actor: asUser(orgSurvivor.owner), orgId: orgSurvivor.orgId },
    );
    await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: orgSurvivor.partyId, name: 'Survivor Pack', totalSessions: 8 },
      { actor: asUser(orgSurvivor.owner), orgId: orgSurvivor.orgId },
    );

    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: orgVictim.buyerEmail },
      { actor: asUser(orgVictim.owner, true), orgId: orgVictim.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.customer_service_pack.name')).toBe(true);
    expect(found.matches.some((m) => m.column === 'ludy_crm.customer_service_pack.notes')).toBe(true);

    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: orgVictim.buyerEmail },
      { actor: asUser(orgVictim.owner, true), orgId: orgVictim.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_crm.customer_service_pack.name')?.rows).toBeGreaterThanOrEqual(1);
    expect(erased.erased.find((e) => e.column === 'ludy_crm.customer_service_pack.notes')?.rows).toBeGreaterThanOrEqual(1);

    await admin(async (c) => {
      const r = await c.query<{ name: string; notes: string | null }>(
        `SELECT name, notes FROM ludy_crm.customer_service_pack WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgVictim.orgId, packV.id],
      );
      expect(r.rows[0]?.name).not.toContain(BUYER_NAME_CANARY);
      expect(r.rows[0]?.notes).toBeNull();
    });

    // Lower-privileged viewers can no longer read the erased custom pack name or notes via crm.service_pack.list.
    const viewerListAfterErase = await rt.query<ServicePackListResult>(
      'crm.service_pack.list',
      {},
      { actor: asUser(orgVictim.viewer), orgId: orgVictim.orgId },
    );
    const serializedAfterErase = JSON.stringify(viewerListAfterErase);
    expect(serializedAfterErase).not.toContain(BUYER_NAME_CANARY);
    expect(serializedAfterErase).not.toContain(INTERNAL_NOTE_CANARY);

    // Move orgVictim to offboarding with aged offboard & export audit events, then run ludy_kernel.org_purge(30) as ludy_worker.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgVictim.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgVictim.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgVictim.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });

    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgVictim.orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_crm.session_credit_ledger']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_crm.customer_service_pack']).toBe(1);
      expect(r.rows[0]?.counts.deleted['ludy_crm.service_pack_template']).toBe(1);
      const remVictim = await wc.query<{ tpl: string; pack: string; ledger: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.service_pack_template WHERE org_id = $1::uuid) AS tpl,
                (SELECT count(*)::text FROM ludy_crm.customer_service_pack WHERE org_id = $1::uuid) AS pack,
                (SELECT count(*)::text FROM ludy_crm.session_credit_ledger WHERE org_id = $1::uuid) AS ledger`,
        [orgVictim.orgId],
      );
      expect(Number(remVictim.rows[0]?.tpl ?? 1)).toBe(0);
      expect(Number(remVictim.rows[0]?.pack ?? 1)).toBe(0);
      expect(Number(remVictim.rows[0]?.ledger ?? 1)).toBe(0);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }

    await admin(async (c) => {
      const sPack = await c.query(`SELECT 1 FROM ludy_crm.customer_service_pack WHERE org_id = $1::uuid`, [orgSurvivor.orgId]);
      expect(sPack.rows).toHaveLength(1);
    });
  });

  it('enforces zero-PII wake & audit, all AI kill switches, R2 approval gate, and fail-closed mail suppression', async () => {
    const org = await seedOrg('ai-r2');
    const granted = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      {
        partyId: org.partyId,
        name: 'Gói 10 buổi Yoga',
        totalSessions: 10,
        price: '3500000',
        currency: 'VND',
        validityDays: 10,
        notes: INTERNAL_NOTE_CANARY,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    // Deduct to 2 remaining (both low_sessions and expiring_soon).
    await rt.execute(
      'crm.service_pack.redeem',
      { packId: granted.id, count: 8, reasonCode: 'staff_checkin' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Zero PII in audit_event details for service pack commands.
    await admin(async (c) => {
      const audits = await c.query<{ detail: unknown }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1::uuid AND command LIKE 'crm.service_pack%'`,
        [org.orgId],
      );
      expect(audits.rows.length).toBeGreaterThanOrEqual(2);
      const text = JSON.stringify(audits.rows);
      expect(text).not.toContain(INTERNAL_NOTE_CANARY);
      expect(text).not.toContain(BUYER_EMAIL_CANARY);
      expect(text).not.toContain(BUYER_NAME_CANARY);
    });

    // Provision a company MCP grant for Dy to test zero-PII wake read & R2 proposal gate.
    const grantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3::uuid, 'company', NULL)`,
        [org.orgId, grantId, org.owner, `client-${grantId}`, ['ludy.read', 'ludy.engage.write'], `oauth-${grantId}`],
      );
    });
    const mcpActor: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `client-${grantId}`,
        clientName: 'Dy',
        scopes: ['ludy.read', 'ludy.engage.write'],
        kind: 'company',
      },
    };

    // Zero-PII MCP read (`crm.mcp.service_packs`) marks output tainted: true and strips PII/notes.
    const mcpRead = await rt.query<McpServicePacksResult>(
      'crm.mcp.service_packs',
      { filter: 'attention' },
      { actor: mcpActor, orgId: org.orgId },
    );
    expect(mcpRead.tainted).toBe(true);
    expect(mcpRead.attentionCount).toBe(1);
    expect(mcpRead.packs.map((p) => p.packId)).toEqual([granted.id]);
    const mcpText = JSON.stringify(mcpRead);
    expect(mcpText).not.toContain(INTERNAL_NOTE_CANARY);
    expect(mcpText).not.toContain(BUYER_EMAIL_CANARY);
    expect(mcpText).not.toContain(BUYER_NAME_CANARY);

    // Zero-PII wake read (`crm.wake.service_packs`).
    const wakeRead = await rt.query<EngageWakeServicePacks>(
      'crm.wake.service_packs',
      {},
      { actor: mcpActor, orgId: org.orgId },
    );
    expect(wakeRead.packs).toHaveLength(1);
    expect(wakeRead.packs[0]).toMatchObject({
      packId: granted.id,
      partyId: org.partyId,
      reason: 'both',
    });
    const wakeText = JSON.stringify(wakeRead);
    expect(wakeText).not.toContain(INTERNAL_NOTE_CANARY);
    expect(wakeText).not.toContain(BUYER_EMAIL_CANARY);
    expect(wakeText).not.toContain(BUYER_NAME_CANARY);
    expect(wakeText).not.toContain('Yoga');

    // AI kill switches: global 'ai', org kill_switch, module 'crm' kill_switch, and conversation_setting.auto_draft.
    let aiCalls = 0;
    const fakeAi = servicePackAi(
      {
        servicePackRenewalWords: async () => {
          aiCalls += 1;
          return {
            kind: 'words',
            words: {
              lead: 'Dạ em gửi anh/chị thông tin cập nhật gói hiện tại ạ.',
              closing: 'Anh/chị phản hồi khi muốn gia hạn gói nhé. Cảm ơn anh/chị ạ.',
            },
          };
        },
      },
      new DraftBudget(),
    );

    // 1) AI enabled -> calls model once and grounds exact 2/10 count.
    const used = await draftServicePackRenewalForPack(rt, fakeAi, org.orgId, asUser(org.owner), {
      packId: granted.id,
      locale: 'vi',
    });
    expect(used.ai).toBe('used');
    expect(used.tainted).toBe(true);
    expect(used.body).toContain('2/10');
    expect(aiCalls).toBe(1);

    // 2) conversation_setting.auto_draft = false -> AI off, deterministic fallback.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
         VALUES ($1::uuid, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [org.orgId],
      );
    });
    const autoDraftOff = await draftServicePackRenewalForPack(rt, fakeAi, org.orgId, asUser(org.owner), {
      packId: granted.id,
      locale: 'vi',
    });
    expect(autoDraftOff.ai).toBe('off');
    expect(autoDraftOff.tainted).toBe(false);
    expect(autoDraftOff.body).toContain('2/10');
    expect(aiCalls).toBe(1);

    // 3) Org-level kill_switch.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1::uuid`, [org.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'org', '*', 'test org switch', $2::uuid)`,
        [org.orgId, org.owner],
      );
    });
    const orgSwitchOff = await draftServicePackRenewalForPack(rt, fakeAi, org.orgId, asUser(org.owner), {
      packId: granted.id,
      locale: 'vi',
    });
    expect(orgSwitchOff.ai).toBe('off');
    expect(aiCalls).toBe(1);

    // 4) Module-level 'crm' kill_switch.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2::uuid WHERE org_id = $1::uuid AND released_at IS NULL`,
        [org.orgId, org.owner],
      );
      await c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
         VALUES ($1::uuid, 'module', 'crm', 'test crm switch', $2::uuid)`,
        [org.orgId, org.owner],
      );
    });
    const modSwitchOff = await draftServicePackRenewalForPack(rt, fakeAi, org.orgId, asUser(org.owner), {
      packId: granted.id,
      locale: 'vi',
    });
    expect(modSwitchOff.ai).toBe('off');
    expect(aiCalls).toBe(1);

    // 5) Global 'ai' kill_switch.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2::uuid WHERE org_id = $1::uuid AND released_at IS NULL`,
        [org.orgId, org.owner],
      );
      await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test global ai switch', 'invariant')`);
    });
    try {
      const globalSwitchOff = await draftServicePackRenewalForPack(rt, fakeAi, org.orgId, asUser(org.owner), {
        packId: granted.id,
        locale: 'vi',
      });
      expect(globalSwitchOff.ai).toBe('off');
      expect(aiCalls).toBe(1);
    } finally {
      await admin(async (c) => {
        await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'release global ai switch', 'invariant')`);
      });
    }

    // R2 MCP proposal gate: calling ludy_crm_service_pack_send_renewal stages a pending proposal and queues ZERO mails until approved.
    const renewalTool = toolsFor(rt, mcpActor, org.orgId, new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_crm_service_pack_send_renewal',
    );
    expect(renewalTool).toBeDefined();
    const staged = (await renewalTool!.read({
      packId: granted.id,
      subject: 'Nhắc gia hạn gói 10 buổi Yoga',
      body: 'Gói hiện còn 2/10 buổi. Mời anh/chị gia hạn gói tiếp theo ạ.',
      createQuote: false,
    })) as { proposalId: string; status: string };
    expect(staged.status).toBe('pending');

    // Zero mail sent before human approval.
    await admin(async (c) => {
      const m = await c.query(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND source = 'crm.service_pack.send_renewal'`,
        [org.orgId],
      );
      expect(m.rows).toHaveLength(0);
    });

    // Four-eyes approval by admin with fresh MFA executes crm.service_pack.send_renewal and queues 1 mail.
    const proposalRev = await admin(async (c) => {
      const r = await c.query<{ revision: number }>(
        `SELECT revision FROM ludy_kernel.proposal WHERE org_id = $1::uuid AND id = $2::uuid`,
        [org.orgId, staged.proposalId],
      );
      return r.rows[0]?.revision ?? 1;
    });
    await rt.execute(
      'kernel.proposal.approve',
      { id: staged.proposalId, revision: proposalRev },
      { actor: asUser(org.adminUser, true), orgId: org.orgId },
    );
    await admin(async (c) => {
      const m = await c.query<{ id: string; template_key: string }>(
        `SELECT id, template_key FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND source = 'crm.service_pack.send_renewal'`,
        [org.orgId],
      );
      expect(m.rows).toHaveLength(1);
      expect(m.rows[0]?.template_key).toBe('crm.service_pack_renewal');
    });

    // Fail-closed suppression: adding party email to mail_suppression blocks renewal send.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1::uuid, ludy_kernel.mail_address_hash($2), 'all', 'manual')
         ON CONFLICT DO NOTHING`,
        [org.orgId, org.buyerEmail],
      );
    });
    await expect(
      rt.execute(
        'crm.service_pack.send_renewal',
        { packId: granted.id },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_EMAIL_SUPPRESSED', status: 422 });
  });
});
