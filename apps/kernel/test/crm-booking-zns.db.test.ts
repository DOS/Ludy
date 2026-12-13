// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS booking reminders within a monthly VND cap (#6829) on PostgreSQL 17:
// - Public booking page records explicit PDPL consent through ludy_crm.booking_request_zns; without consent, ZNS never sends.
// - Owner (with fresh MFA) approves one fixed Zalo-approved template and sets the monthly VND cap (NUMERIC / decimal.js).
// - Automatic reminders (crm.booking.remind) queue ZNS within the monthly cap even when AI is off, and hard-stop at the cap.
// - Dy proposes one-off notices via crm.booking.zns_remind_approved (ludy.engage.write, mode: proposal); a person approves in Ludy.
// - Cross-org RLS isolates booking_zns_config and booking_zns_send cleanly.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  BOOKING_ZNS_CONSENT_VERSION,
  isVietnamHoliday,
  zonedDate,
  zonedInstant,
  type BookingZnsConfigView,
  type EventType,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { ZNS_QUEUED_TIMEOUT_MINUTES, crmCommands, crmQueries, znsMonthKey, type McpBookings } from '@ludy/mod-crm';
import { bookingRequest } from '../src/booking-page.ts';
import { sweepStaleZnsQueued } from '../src/crm-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;
const SYSTEM = { type: 'system' as const, component: 'test.crm.booking.zns' };

function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();

suite('Zalo ZNS booking reminders within a monthly cap (#6829)', () => {
  const dbName = `ludy_test_crm_zns_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;

  const asUser = (userId: string, mfa = false): UserActor => ({
    type: 'user',
    userId,
    aal: mfa ? 'aal2' : 'aal1',
    ...(mfa ? { sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) } : {}),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    const passwords = { app: `app_${randomUUID()}`, worker: `wrk_${randomUUID()}` };
    await setRolePasswords(adminUrl, { ludy_app: passwords.app, ludy_worker: passwords.worker });

    const roleUrl = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: roleUrl('ludy_app', passwords.app), max: 4 });
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', passwords.worker), max: 4 });
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    const root = new pg.Client({ connectionString: base.toString() });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function setupOrg() {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@zns.test`, name: null });
    const adminUser = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `admin-${randomUUID().slice(0, 8)}@zns.test`, name: null });
    const { orgId } = await createOrg(app, asUser(owner), `Shop ${randomUUID().slice(0, 6)}`);
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]));
    const slug = (await admin((c) => c.query<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))).rows[0]?.slug as string;
    await app.execute('kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) }, { actor: asUser(owner), orgId });
    const type = await app.execute<EventType>(
      'crm.event_type.create',
      {
        slug: 'tu-van-zns',
        title: 'Tu van dich vu',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'phone',
        locationValue: null,
        hostUserId: owner,
      },
      { actor: asUser(owner), orgId },
    );
    const connId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, status, connected_by)
         VALUES ($1, $2, 'zalo_oa', $3, 'Shop Zalo OA', 'active', $4)`,
        [orgId, connId, `oa_${randomUUID().slice(0, 8)}`, owner],
      ),
    );
    return { orgId, slug, owner, adminUser, type, connId };
  }

  it('enforces owner MFA config, PDPL consent, monthly VND cap, AI-off auto reminders, and Dy one-off proposal approval', async () => {
    const o = await setupOrg();
    const other = await setupOrg();

    // Non-owner cannot set ZNS config; owner without MFA cannot set ZNS config.
    const cfgInput = {
      enabled: true,
      channelConnectionId: o.connId,
      templateId: 'zns_tmpl_001',
      templateName: 'Nhac lich hen',
      templatePreview: 'Xin chao {{customer_name}}, lich hen {{booking_title}} luc {{booking_time}}.',
      unitCostVnd: '350.00',
      monthlyCapVnd: '700.00',
    };
    await expect(app.execute('crm.booking.zns_config_set', cfgInput, { actor: asUser(o.adminUser, true), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(app.execute('crm.booking.zns_config_set', cfgInput, { actor: asUser(o.owner, false), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(app.execute('crm.booking.zns_config_set', { ...cfgInput, monthlyCapVnd: '200.00' }, { actor: asUser(o.owner, true), orgId: o.orgId })).rejects.toMatchObject({
      code: 'BOOKING_ZNS_CAP_BELOW_UNIT',
    });

    // Owner with fresh MFA approves template and sets 700 VND cap (room for 2 sends of 350 VND).
    await expect(app.execute('crm.booking.zns_config_set', cfgInput, { actor: asUser(o.owner, true), orgId: o.orgId })).resolves.toMatchObject({ enabled: true });

    // Cross-org isolation: other org sees unconfigured.
    const otherCfg = await app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(other.owner), orgId: other.orgId });
    expect(otherCfg.configured).toBe(false);

    // Public booking request WITHOUT consent records no zns_consent_at.
    const day = bookableDay(4);
    const slot1 = at(day, 540);
    const slot2 = at(day, 600);
    await bookingRequest(app, o.slug, o.type.slug, {
      startsAt: slot1,
      name: 'Khach Khong Dong Y',
      email: 'noconsent@zns.test',
      phone: '0901234567',
      note: null,
      timeZone: VN,
    });
    // Public booking request WITH explicit PDPL consent records zns_consent_at + version + unproven source='page_unverified' (#8197).
    await bookingRequest(app, o.slug, o.type.slug, {
      startsAt: slot2,
      name: 'Khach Dong Y',
      email: 'consent@zns.test',
      phone: '0909876543',
      note: null,
      timeZone: VN,
      znsConsent: true,
      znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION,
    });

    const rows = (
      await admin((c) =>
        c.query<{ id: string; email: string; zns_consent_at: Date | null; zns_consent_version: string | null; zns_consent_source: string | null }>(
          'SELECT id, email, zns_consent_at, zns_consent_version, zns_consent_source FROM ludy_crm.booking WHERE org_id = $1 ORDER BY starts_at',
          [o.orgId],
        ),
      )
    ).rows;
    expect(rows).toHaveLength(2);
    const [noConsentBooking, consentBooking] = rows as [(typeof rows)[number], (typeof rows)[number]];
    expect(noConsentBooking.zns_consent_at).toBeNull();
    expect(noConsentBooking.zns_consent_source).toBeNull();
    expect(consentBooking.zns_consent_at).not.toBeNull();
    expect(consentBooking.zns_consent_version).toBe(BOOKING_ZNS_CONSENT_VERSION);
    expect(consentBooking.zns_consent_source).toBe('page_unverified');

    await worker.execute('crm.booking.confirm', { bookingId: noConsentBooking.id }, { actor: SYSTEM, orgId: o.orgId });
    await worker.execute('crm.booking.confirm', { bookingId: consentBooking.id }, { actor: SYSTEM, orgId: o.orgId });

    // One-off ZNS reminder refuses booking without PDPL consent.
    await expect(app.execute('crm.booking.zns_remind', { bookingId: noConsentBooking.id }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'BOOKING_ZNS_NO_CONSENT',
    });

    // Unproven public-page consent (#8197): auto reminder skips without queuing, and one-off ZNS remind + Dy's proposal are refused.
    await worker.execute('crm.booking.remind', { bookingId: consentBooking.id, startsAt: slot2, lead: '1h' }, { actor: SYSTEM, orgId: o.orgId });
    const afterUnproven = await app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterUnproven.spentVnd).toBe('0.00');
    expect(afterUnproven.queuedCount).toBe(0);
    await expect(app.execute('crm.booking.zns_remind', { bookingId: consentBooking.id }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'BOOKING_ZNS_CONSENT_UNPROVEN',
    });

    // Dy's proposal for an unproven phone is also refused on approval and directs to ludy_conversation_reply.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, 'dy-client', 'Dy', 'dy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $4, now(), now() + interval '30 days', $3, 'company')`,
        [o.orgId, grantId, o.owner, `oauth-${grantId}`],
      ),
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: 'dy-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const unprovenProposal = await app.execute<{ proposalId: string; status: string }>(
      'crm.booking.zns_remind_approved',
      { payload: { bookingId: consentBooking.id } },
      { actor: dyActor, orgId: o.orgId },
    );
    await expect(
      app.execute('kernel.proposal.approve', { id: unprovenProposal.proposalId, revision: 1 }, { actor: asUser(o.adminUser, true), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_ZNS_CONSENT_UNPROVEN' });

    // Member confirms ZNS consent on the booking -> makes it proven ('manual') and records who confirmed in audit_event.
    await expect(
      app.execute('crm.booking.confirm_zns_consent', { bookingId: consentBooking.id }, { actor: asUser(o.adminUser), orgId: o.orgId }),
    ).resolves.toEqual({ bookingId: consentBooking.id, consentProven: true, znsConsentSource: 'manual' });
    const confirmAudit = (
      await admin((c) =>
        c.query<{ actor_id: string | null; detail: Record<string, unknown> }>(
          "SELECT actor_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.booking.confirm_zns_consent' AND outcome = 'ok' AND target_id = $2",
          [o.orgId, consentBooking.id],
        ),
      )
    ).rows[0];
    expect(confirmAudit?.actor_id).toBe(o.adminUser);
    expect(confirmAudit?.detail).toMatchObject({ confirmedBy: o.adminUser, previousSource: 'page_unverified', znsConsentSource: 'manual' });

    // Automatic reminder (AI off: system actor, no AI call) now queues 1 ZNS send (350 VND) for the proven booking.
    await worker.execute('crm.booking.remind', { bookingId: consentBooking.id, startsAt: slot2, lead: '24h' }, { actor: SYSTEM, orgId: o.orgId });
    const afterFirst = await app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterFirst.spentVnd).toBe('350.00');
    expect(afterFirst.remainingVnd).toBe('350.00');
    expect(afterFirst.queuedCount).toBe(1);

    // Dy proposes a one-off ZNS reminder via MCP grant (ludy.engage.write); person approves -> queues 2nd send (total 700 VND).
    const proposed = await app.execute<{ proposalId: string; status: string }>(
      'crm.booking.zns_remind_approved',
      { payload: { bookingId: consentBooking.id } },
      { actor: dyActor, orgId: o.orgId },
    );
    expect(proposed.status).toBe('pending');
    const approved = await app.execute<{ sendId: string; status: string; costVnd: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser(o.adminUser, true), orgId: o.orgId },
    );
    expect(approved.status).toBe('queued');
    expect(approved.costVnd).toBe('350.00');

    // Cap reached (700 / 700 VND): 3rd send is hard-stopped with BOOKING_ZNS_CAP_REACHED.
    await expect(app.execute('crm.booking.zns_remind', { bookingId: consentBooking.id }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'BOOKING_ZNS_CAP_REACHED',
    });

    // Disabling ZNS (kill-switch) blocks pre-send read (returns null) and settling as SKIPPED_BEFORE_SEND releases the cap reservation cleanly.
    await app.execute('crm.booking.zns_config_disable', {}, { actor: asUser(o.adminUser), orgId: o.orgId });
    const skippedPayload = await worker.query('crm.booking.zns_send_read', { sendId: approved.sendId }, { actor: SYSTEM, orgId: o.orgId });
    expect(skippedPayload).toBeNull();
    await worker.execute('crm.booking.zns_send_settle', { sendId: approved.sendId, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND' }, { actor: SYSTEM, orgId: o.orgId });
    const afterSkip = await app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(afterSkip.enabled).toBe(false);
    expect(afterSkip.spentVnd).toBe('350.00');
    expect(afterSkip.remainingVnd).toBe('350.00');
    expect(afterSkip.failedCount).toBe(1);
  });

  it('proves consent via verified Zalo OA shared phone and enforces the per-phone monthly ZNS ceiling (#8197)', async () => {
    const o = await setupOrg();
    await app.execute(
      'crm.booking.zns_config_set',
      {
        enabled: true,
        channelConnectionId: o.connId,
        templateId: 'zns_tmpl_002',
        templateName: 'Nhac lich hen',
        templatePreview: 'Xin chao {{customer_name}}, lich hen {{booking_title}} luc {{booking_time}}.',
        unitCostVnd: '350.00',
        monthlyCapVnd: '10000.00',
      },
      { actor: asUser(o.owner, true), orgId: o.orgId },
    );

    // Seed a live canonical party with a live Zalo OA conversation identity and a verified shared phone contact_point (#8183).
    const zaloPartyId = randomUUID();
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone) VALUES ($1, $2, 'person', 'Chị Zalo', 'zalo-follower@zns.test', '0912345678')", [o.orgId, zaloPartyId]);
      await c.query(
        "INSERT INTO ludy_kernel.conversation_identity (org_id, provider, account_scope, external_user_id, display_name, party_id) VALUES ($1, 'zalo_oa', $2, 'zalo_uid_001', 'Chị Zalo', $3)",
        [o.orgId, o.connId, zaloPartyId],
      );
      await c.query(
        "INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, source_trust, verified_at) VALUES ($1, $2, 'phone', '84912345678', 'system', now())",
        [o.orgId, zaloPartyId],
      );
    });

    const day = bookableDay(5);
    const slot = at(day, 600);
    await bookingRequest(app, o.slug, o.type.slug, {
      startsAt: slot,
      name: 'Chị Zalo',
      email: 'fresh-zalo@zns.test',
      phone: '0912345678',
      note: null,
      timeZone: VN,
      znsConsent: true,
      znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION,
    });
    const bookingId = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1', [o.orgId]))).rows[0]!.id;
    await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });

    // Confirm upgraded consent source to 'zalo_share_info' because the phone matches a verified Zalo OA shared phone.
    const confirmed = (
      await admin((c) => c.query<{ zns_consent_source: string | null }>('SELECT zns_consent_source FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, bookingId]))
    ).rows[0];
    expect(confirmed?.zns_consent_source).toBe('zalo_share_info');

    // Auto reminder succeeds, and up to 4 sends per phone per month succeed; the 5th hits BOOKING_ZNS_PHONE_CAP_REACHED despite plenty of org VND cap left.
    await worker.execute('crm.booking.remind', { bookingId, startsAt: slot, lead: '24h' }, { actor: SYSTEM, orgId: o.orgId });
    for (let i = 0; i < 3; i += 1) {
      await expect(app.execute('crm.booking.zns_remind', { bookingId }, { actor: asUser(o.owner), orgId: o.orgId })).resolves.toMatchObject({ status: 'queued' });
    }
    await expect(app.execute('crm.booking.zns_remind', { bookingId }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({
      code: 'BOOKING_ZNS_PHONE_CAP_REACHED',
      status: 409,
    });
    // Raw phone number is never stored in booking_zns_send; only a 64-hex keyed hash is stored.
    const hashes = (await admin((c) => c.query<{ phone_hash: string | null }>('SELECT phone_hash FROM ludy_crm.booking_zns_send WHERE org_id = $1', [o.orgId]))).rows;
    expect(hashes).toHaveLength(4);
    for (const h of hashes) expect(h.phone_hash).toMatch(/^[0-9a-f]{64}$/);

    // Forward-migration definer check: ludy_crm.booking_request_zns keeps exact signature and ludy_app-only EXECUTE grant.
    const grants = (
      await admin((c) =>
        c.query<{ role: string; can: boolean }>(
          `SELECT r.role,
                  pg_catalog.has_function_privilege(
                    r.role,
                    'ludy_crm.booking_request_zns(text,text,timestamptz,text,text,text,text,text,bytea,uuid,text)',
                    'EXECUTE'
                  ) AS can
           FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)`,
        ),
      )
    ).rows;
    expect(grants.map((g) => [g.role, g.can])).toEqual([
      ['ludy_app', true],
      ['ludy_worker', false],
      ['ludy_tenant', false],
      ['ludy_definer_tenant', false],
      ['public', false],
    ]);
  });

  it('measures staleness from claim time (never settling unclaimed rows after an outage), tracks unknownCount, and blocks duplicate claim/settle (#8201 C3, #8366)', async () => {
    const o = await setupOrg();
    await app.execute(
      'crm.booking.zns_config_set',
      {
        enabled: true,
        channelConnectionId: o.connId,
        templateId: 'zns_tmpl_003',
        templateName: 'Nhac lich hen',
        templatePreview: 'Xin chao {{customer_name}}, lich hen {{booking_title}} luc {{booking_time}}.',
        unitCostVnd: '350.00',
        monthlyCapVnd: '10000.00',
      },
      { actor: asUser(o.owner, true), orgId: o.orgId },
    );
    const slot = at(bookableDay(5), 540);
    await bookingRequest(app, o.slug, o.type.slug, { startsAt: slot, name: 'Khach Ket Hang', email: 'stale@zns.test', phone: '0900000111', note: null, timeZone: VN, znsConsent: true, znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION });
    const bookingId = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1', [o.orgId]))).rows[0]?.id as string;
    await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });
    await app.execute('crm.booking.confirm_zns_consent', { bookingId }, { actor: asUser(o.adminUser), orgId: o.orgId });
    const monthKey = znsMonthKey(new Date());
    const seed = (lead: string, status: string, createdAgeMinutes: number, claimedAgeMinutes: number | null) =>
      admin((c) =>
        c.query<{ id: string }>(
          `INSERT INTO ludy_crm.booking_zns_send (org_id, booking_id, channel_connection_id, template_id, month_key, lead, cost_vnd, status, created_at, claimed_at)
           VALUES (
             $1, $2, $3, 'zns_tmpl_003', $4, $5, 350, $6,
             pg_catalog.now() - make_interval(mins => $7),
             CASE WHEN $8::int IS NULL THEN NULL ELSE pg_catalog.now() - make_interval(mins => $8::int) END
           ) RETURNING id`,
          [o.orgId, bookingId, o.connId, monthKey, lead, status, createdAgeMinutes, claimedAgeMinutes],
        ),
      ).then((r) => r.rows[0]?.id as string);
    // Four rows:
    // - staleClaimed: claimed > 30m ago -> must settle to unknown.
    // - unclaimedOld: created 2h ago (worker outage > 30m), claimed_at IS NULL -> must NOT settle!
    // - freshClaimed: created 2h ago, claimed 5m ago -> must NOT settle!
    // - sent: already settled -> untouched.
    const [staleClaimed, unclaimedOld, freshClaimed, sent] = [
      await seed('24h', 'queued', ZNS_QUEUED_TIMEOUT_MINUTES + 45, ZNS_QUEUED_TIMEOUT_MINUTES + 30),
      await seed('1h', 'queued', 120, null),
      await seed('one_off', 'queued', 120, 5),
      await seed('one_off', 'sent', ZNS_QUEUED_TIMEOUT_MINUTES + 30, ZNS_QUEUED_TIMEOUT_MINUTES + 30),
    ];
    const usage = () => app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(o.owner), orgId: o.orgId });
    const before = await usage();
    expect(before).toMatchObject({ sentCount: 1, queuedCount: 3, failedCount: 0, unknownCount: 0, spentVnd: '1400.00' });

    // Only the system settles or claims: a person cannot.
    await expect(app.execute('crm.booking.zns_stale_settle', {}, { actor: asUser(o.owner, true), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(app.execute('crm.booking.zns_send_claim', { sendId: unclaimedOld }, { actor: asUser(o.owner, true), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });

    // The worker's own listing names the org, and the sweep settles ONLY staleClaimed.
    const listed = await workerPool.query<{ org_id: string }>("SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 500)");
    expect(listed.rows.map((r) => r.org_id)).toContain(o.orgId);
    const swept = await sweepStaleZnsQueued({ runtime: worker, workerDb: createDb(workerPool) });
    expect(swept.settled).toBeGreaterThanOrEqual(1);
    const states = Object.fromEntries(
      (
        await admin((c) =>
          c.query<{ id: string; status: string; error_code: string | null; settled_at: Date | null; claimed_at: Date | null }>(
            'SELECT id, status, error_code, settled_at, claimed_at FROM ludy_crm.booking_zns_send WHERE org_id = $1',
            [o.orgId],
          ),
        )
      ).rows.map((r) => [r.id, r]),
    );
    expect(states[staleClaimed]).toMatchObject({ status: 'unknown', error_code: 'STALE_QUEUED' });
    expect(states[staleClaimed]?.settled_at).not.toBeNull();
    expect(states[unclaimedOld]).toMatchObject({ status: 'queued', error_code: null, settled_at: null, claimed_at: null });
    expect(states[freshClaimed]).toMatchObject({ status: 'queued', error_code: null, settled_at: null });
    expect(states[sent]).toMatchObject({ status: 'sent' });
    // The unknown row still counts toward spend, queuedCount drops by 1, and unknownCount rises to 1.
    expect(await usage()).toMatchObject({ sentCount: 1, queuedCount: 2, failedCount: 0, unknownCount: 1, spentVnd: '1400.00' });
    // A late delivery job finds staleClaimed already settled and moves nothing.
    expect(await worker.execute('crm.booking.zns_send_settle', { sendId: staleClaimed, status: 'sent', providerMsgId: 'late' }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ settled: false });
    // Nothing stale-claimed is left (even though unclaimedOld was created 2h ago), so the org leaves the stale list.
    const again = await workerPool.query<{ org_id: string }>("SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 500)");
    expect(again.rows.map((r) => r.org_id)).not.toContain(o.orgId);

    // Outage recovery: unclaimedOld is still readable, claimable exactly once, protected against pre-claim skip overwrite, and settleable as sent.
    expect(await worker.query('crm.booking.zns_send_read', { sendId: unclaimedOld }, { actor: SYSTEM, orgId: o.orgId })).not.toBeNull();
    expect(await worker.execute('crm.booking.zns_send_claim', { sendId: unclaimedOld }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ claimed: true });
    expect(await worker.execute('crm.booking.zns_send_claim', { sendId: unclaimedOld }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ claimed: false });
    expect(await worker.query('crm.booking.zns_send_read', { sendId: unclaimedOld }, { actor: SYSTEM, orgId: o.orgId })).toBeNull();
    expect(
      await worker.execute('crm.booking.zns_send_settle', { sendId: unclaimedOld, status: 'failed', errorCode: 'SKIPPED_BEFORE_SEND', onlyUnclaimed: true }, { actor: SYSTEM, orgId: o.orgId }),
    ).toEqual({ settled: false });
    expect(await worker.execute('crm.booking.zns_send_settle', { sendId: unclaimedOld, status: 'sent', providerMsgId: 'recovered-1' }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ settled: true });
    expect(await usage()).toMatchObject({ sentCount: 2, queuedCount: 1, failedCount: 0, unknownCount: 1, spentVnd: '1400.00' });

    // Dy sees the unknown ZNS send on ludy_bookings_list (crm.mcp.bookings) so a human can follow up by hand.
    const grantId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.test', ARRAY['ludy.read'], $5, now(), now() + interval '7 days', $3, 'company')`,
        [o.orgId, grantId, o.owner, `client-${grantId}`, `oauth-${grantId}`],
      ),
    );
    const dyActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read'], kind: 'company' },
    };
    const listedBookings = await app.query<McpBookings>('crm.mcp.bookings', { period: 'upcoming' }, { actor: dyActor, orgId: o.orgId });
    const bookingView = listedBookings.bookings.find((b) => b.id === bookingId);
    expect(bookingView?.znsSends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ lead: '24h', status: 'unknown' }),
        expect.objectContaining({ lead: '1h', status: 'sent' }),
      ]),
    );
  });

  it('skips orgs with CRM disabled in zns_stale_queued_orgs without starving CRM-enabled orgs (#8366)', async () => {
    const o1 = await setupOrg();
    const o2 = await setupOrg();
    // Pick the smaller orgId to have CRM disabled so a limit-1 query proves it cannot starve the later CRM-enabled org.
    const [offOrg, onOrg] = o1.orgId < o2.orgId ? [o1, o2] : [o2, o1];
    const seedStaleClaimed = async (org: Awaited<ReturnType<typeof setupOrg>>, email: string) => {
      await bookingRequest(app, org.slug, org.type.slug, { startsAt: at(bookableDay(7), 600), name: 'Khach App Off', email, phone: '0900000333', note: null, timeZone: VN });
      const bId = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1', [org.orgId]))).rows[0]?.id as string;
      const monthKey = znsMonthKey(new Date());
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_crm.booking_zns_send (org_id, booking_id, channel_connection_id, template_id, month_key, lead, cost_vnd, status, created_at, claimed_at)
           VALUES ($1, $2, $3, 'zns_tmpl_off', $4, '24h', 350, 'queued', pg_catalog.now() - interval '2 hours', pg_catalog.now() - interval '2 hours')`,
          [org.orgId, bId, org.connId, monthKey],
        ),
      );
    };
    await seedStaleClaimed(offOrg, 'off@zns.test');
    await seedStaleClaimed(onOrg, 'on@zns.test');
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['crm']::text[], apps_version = apps_version + 1 WHERE org_id = $1", [offOrg.orgId]));

    // Definer excludes offOrg and does not let offOrg consume a batch slot to starve onOrg (verified with p_limit = 1).
    const pageFull = await workerPool.query<{ org_id: string }>(
      "SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 500)",
    );
    expect(pageFull.rows.map((r) => r.org_id)).not.toContain(offOrg.orgId);
    expect(pageFull.rows.map((r) => r.org_id)).toContain(onOrg.orgId);
    const pageOne = await workerPool.query<{ org_id: string }>(
      "SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 1)",
    );
    expect(pageOne.rows.map((r) => r.org_id)).not.toContain(offOrg.orgId);
    expect(pageOne.rows).toHaveLength(1);
    expect(pageOne.rows[0]?.org_id).toBe(onOrg.orgId);

    const swept = await sweepStaleZnsQueued({ runtime: worker, workerDb: createDb(workerPool) });
    expect(swept.settled).toBeGreaterThanOrEqual(1);
    const offStatus = (await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_crm.booking_zns_send WHERE org_id = $1', [offOrg.orgId]))).rows[0]?.status;
    const onStatus = (await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_crm.booking_zns_send WHERE org_id = $1', [onOrg.orgId]))).rows[0]?.status;
    expect(offStatus).toBe('queued');
    expect(onStatus).toBe('unknown');

    // Once CRM is re-enabled for offOrg, the definer lists it and the sweep settles it cleanly.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[], apps_version = apps_version + 1 WHERE org_id = $1", [offOrg.orgId]));
    const afterReenable = await workerPool.query<{ org_id: string }>(
      "SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 500)",
    );
    expect(afterReenable.rows.map((r) => r.org_id)).toContain(offOrg.orgId);
    await sweepStaleZnsQueued({ runtime: worker, workerDb: createDb(workerPool) });
    const settledOff = (await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_crm.booking_zns_send WHERE org_id = $1', [offOrg.orgId]))).rows[0]?.status;
    expect(settledOff).toBe('unknown');
  });

  it('refuses the app login to the stale listing, and the automatic reminder is not queued again once its send is unknown (#8201, C3)', async () => {
    const o = await setupOrg();
    await app.execute(
      'crm.booking.zns_config_set',
      {
        enabled: true,
        channelConnectionId: o.connId,
        templateId: 'zns_tmpl_004',
        templateName: 'Nhac lich hen',
        templatePreview: 'Xin chao {{customer_name}}, lich hen {{booking_title}} luc {{booking_time}}.',
        unitCostVnd: '350.00',
        monthlyCapVnd: '10000.00',
      },
      { actor: asUser(o.owner, true), orgId: o.orgId },
    );
    // The listing is the worker login's alone: the app login (every person's and member's session runs on it) has no EXECUTE on it.
    await expect(appPool.query("SELECT org_id FROM ludy_crm.zns_stale_queued_orgs(pg_catalog.now() - interval '30 minutes', NULL, 10)")).rejects.toMatchObject({ code: '42501' });

    const slot = at(bookableDay(6), 540);
    await bookingRequest(app, o.slug, o.type.slug, { startsAt: slot, name: 'Khach Nhac Lai', email: 'again@zns.test', phone: '0900000222', note: null, timeZone: VN, znsConsent: true, znsConsentVersion: BOOKING_ZNS_CONSENT_VERSION });
    const bookingId = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1', [o.orgId]))).rows[0]?.id as string;
    await worker.execute('crm.booking.confirm', { bookingId }, { actor: SYSTEM, orgId: o.orgId });
    await app.execute('crm.booking.confirm_zns_consent', { bookingId }, { actor: asUser(o.adminUser), orgId: o.orgId });
    // The automatic 24h reminder queues one send; the worker claims it before HTTP and then dies, so it stays queued past the claim timeout and the sweep settles it as unknown.
    await worker.execute('crm.booking.remind', { bookingId, startsAt: slot, lead: '24h' }, { actor: SYSTEM, orgId: o.orgId });
    const sends = () => admin((c) => c.query<{ id: string; status: string }>("SELECT id, status FROM ludy_crm.booking_zns_send WHERE org_id = $1 AND booking_id = $2 AND lead = '24h'", [o.orgId, bookingId])).then((r) => r.rows);
    const queued = await sends();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.status).toBe('queued');
    await worker.execute('crm.booking.zns_send_claim', { sendId: queued[0]?.id }, { actor: SYSTEM, orgId: o.orgId });
    await admin((c) => c.query("UPDATE ludy_crm.booking_zns_send SET claimed_at = pg_catalog.now() - interval '2 hours' WHERE org_id = $1 AND id = $2", [o.orgId, queued[0]?.id]));
    await sweepStaleZnsQueued({ runtime: worker, workerDb: createDb(workerPool) });
    expect((await sends())[0]?.status).toBe('unknown');
    // The same reminder again (a replayed job): the unknown send still blocks it, so no second message and no second charge.
    await worker.execute('crm.booking.remind', { bookingId, startsAt: slot, lead: '24h' }, { actor: SYSTEM, orgId: o.orgId });
    const after = await sends();
    expect(after).toHaveLength(1);
    expect(after[0]?.status).toBe('unknown');
    expect(await app.query<BookingZnsConfigView>('crm.booking.zns_config', {}, { actor: asUser(o.owner), orgId: o.orgId })).toMatchObject({ spentVnd: '350.00', unknownCount: 1 });
  });
});
