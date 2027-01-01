// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB product-flow tests for Prepaid Service Packages and Session Credit Packs (#12506, Wave G2):
// - Package template CRUD (create, update, toggle active/inactive, eligible event types).
// - Granting packs from Contact and from confirmed Sales Order (and rejecting cross-party orders).
// - Booking attendance auto-deduction (`crm.booking.mark_attended`), eligible event-type enforcement,
//   1-click undo restoring balance & status, and duplicate booking redemption refusal.
// - Manual check-in, undo, credit adjustment, cancel, expired pack refusal, and AI-off attention list.
// - Grounded renewal draft & send with optional draft renewal quote creation in CRM.
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { QUOTE_DEFAULT_VAT } from '@ludy/kernel-contract';
import type {
  BookingMarkAttendedResult,
  CustomerServicePackDetail,
  CustomerServicePackView,
  Deal,
  EventType,
  PipelineStage,
  Quote,
  QuoteDecided,
  QuoteSent,
  ServicePackListResult,
  ServicePackRedeemResult,
  ServicePackSendRenewalResult,
  ServicePackTemplateListResult,
  ServicePackTemplateView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { draftServicePackRenewalForPack, servicePackAi } from '../src/service-pack-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM & Bookings Prepaid Service Packages and Session Credit Packs (#12506, Wave G2)', () => {
  const dbName = `ludy_test_service_packs_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function makeOrg(tag: string) {
    const owner = await upsertIdentity(appDb, {
      issuer: 'test-service-packs',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@packs.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Studio ${tag}`);
    const { partyId, otherPartyId } = await admin(async (c) => {
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `Khách ${tag}`, `${tag}-customer@packs.test`],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0907654321')
         RETURNING id`,
        [orgId, `Khách Khác ${tag}`, `${tag}-other@packs.test`],
      );
      return { partyId: p1.rows[0]!.id, otherPartyId: p2.rows[0]!.id };
    });
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    return { orgId, owner, partyId, otherPartyId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    appDb = createDb(appPool);
    rt = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('manages package templates and grants packs from Contact and confirmed Sales Order', async () => {
    const { orgId, owner, partyId, otherPartyId } = await makeOrg('templates-orders');
    const actor = asUser(owner);

    const tpl = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Gói 10 buổi Pilates', totalSessions: 10, price: '4500000', currency: 'VND', validityDays: 90 },
      { actor, orgId },
    );
    expect(tpl.totalSessions).toBe(10);
    expect(tpl.price).toBe('4500000');
    expect(tpl.active).toBe(true);

    const updated = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.update',
      { templateId: tpl.id, price: '4800000', validityDays: 120 },
      { actor, orgId },
    );
    expect(updated.price).toBe('4800000');
    expect(updated.validityDays).toBe(120);

    // Confirm a sales order for partyId and grant pack linked to it.
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId, title: 'Mua gói Pilates', amount: '4800000', expectedClose: '2031-12-31' },
      { actor, orgId },
    );
    const draft = await rt.execute<Quote>('crm.quote.save', { dealId: deal.id, lines: [] }, { actor, orgId });
    const saved = await rt.execute<Quote>(
      'crm.quote.save',
      {
        quoteId: draft.id,
        version: draft.version,
        validUntil: '2031-12-31',
        lines: [{ kind: 'item', description: 'Gói 10 buổi Pilates', unit: 'gói', quantity: '1', unitPrice: '4800000', vatRate: '0%' }],
      },
      { actor, orgId },
    );
    const sentQuote = await rt.execute<QuoteSent>(
      'crm.quote.send',
      { quoteId: saved.id, version: saved.version, via: 'link' },
      { actor, orgId },
    );
    const accepted = await rt.execute<QuoteDecided>(
      'crm.quote.accept',
      { quoteId: sentQuote.quote.id, version: sentQuote.quote.version, acceptedVia: 'in_person' },
      { actor, orgId },
    );
    expect(accepted.orderId).toBeTruthy();

    const granted = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, templateId: tpl.id, salesOrderId: accepted.orderId!, quoteId: saved.id },
      { actor, orgId },
    );
    expect(granted.remainingSessions).toBe(10);
    expect(granted.salesOrderId).toBe(accepted.orderId);

    const detail = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: granted.id },
      { actor, orgId },
    );
    expect(detail.ledger).toHaveLength(1);
    expect(detail.ledger[0]).toMatchObject({ entryKind: 'grant', delta: 10, balanceAfter: 10, reasonCode: 'order_grant' });

    // Refuses linking another customer's sales order.
    await expect(
      rt.execute(
        'crm.service_pack.grant',
        { partyId: otherPartyId, templateId: tpl.id, salesOrderId: accepted.orderId! },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'ORDER_PARTY_MISMATCH', status: 422 });

    // Refuses linking a cancelled sales order.
    await rt.execute(
      'crm.sales_order.cancel',
      { orderId: accepted.orderId!, version: 1, reason: 'Khách hủy đơn test' },
      { actor, orgId },
    );
    await expect(
      rt.execute(
        'crm.service_pack.grant',
        { partyId, templateId: tpl.id, salesOrderId: accepted.orderId! },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_ORDER_NOT_CONFIRMED', status: 409 });

    // Inactive template cannot be granted.
    await rt.execute('crm.service_pack.template.toggle', { templateId: tpl.id, active: false }, { actor, orgId });
    const activeOnly = await rt.query<ServicePackTemplateListResult>(
      'crm.service_pack.template.list',
      { activeOnly: true },
      { actor, orgId },
    );
    expect(activeOnly.templates).toHaveLength(0);
    await expect(
      rt.execute('crm.service_pack.grant', { partyId, templateId: tpl.id }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_TEMPLATE_INACTIVE', status: 409 });
  });

  it('auto-deducts eligible pack on booking attendance, enforces event-type eligibility, and cleanly undoes', async () => {
    const { orgId, owner, partyId } = await makeOrg('booking-attend');
    const actor = asUser(owner);

    const eligibleType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        title: 'Buổi tập Pilates 1:1',
        slug: 'pilates-1-1',
        description: null,
        durationMin: 60,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 30,
        horizonDays: 30,
        dailyLimit: null,
        locationKind: 'in_person',
        locationValue: 'Phòng tập 1',
        hostUserId: owner,
      },
      { actor, orgId },
    );
    const otherType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        title: 'Tư vấn dinh dưỡng',
        slug: 'dinh-duong',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 30,
        horizonDays: 30,
        dailyLimit: null,
        locationKind: 'in_person',
        locationValue: 'Phòng tư vấn',
        hostUserId: owner,
      },
      { actor, orgId },
    );

    const pack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      {
        partyId,
        name: 'Gói 1 buổi Pilates',
        totalSessions: 1,
        price: '600000',
        currency: 'VND',
        eligibleEventTypeIds: [eligibleType.id],
      },
      { actor, orgId },
    );

    // Seed two confirmed bookings (one eligible, one ineligible) for partyId.
    const { eligibleBookingId, ineligibleBookingId } = await admin(async (c) => {
      const insertBooking = async (eventTypeId: string, startIso: string, endIso: string) => {
        const ce = await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by)
           VALUES ($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, 'Asia/Ho_Chi_Minh', 'Booking', 'booking', $2::uuid)
           RETURNING id`,
          [orgId, owner, startIso, endIso],
        );
        const b = await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.booking
             (org_id, event_type_id, calendar_event_id, party_id, party_unverified,
              visitor_name, email, starts_at, ends_at, time_zone, status)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, false,
                   'Khách', 'booking-attend-customer@packs.test', $5::timestamptz, $6::timestamptz, 'Asia/Ho_Chi_Minh', 'confirmed')
           RETURNING id`,
          [orgId, eventTypeId, ce.rows[0]!.id, partyId, startIso, endIso],
        );
        return b.rows[0]!.id;
      };
      const eligibleBookingId = await insertBooking(eligibleType.id, '2026-12-24T02:00:00Z', '2026-12-24T03:00:00Z');
      const ineligibleBookingId = await insertBooking(otherType.id, '2026-12-24T04:00:00Z', '2026-12-24T04:30:00Z');
      return { eligibleBookingId, ineligibleBookingId };
    });

    // Ineligible booking with explicit packId is refused.
    await expect(
      rt.execute(
        'crm.booking.mark_attended',
        { bookingId: ineligibleBookingId, attended: true, packId: pack.id },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_BOOKING_INELIGIBLE', status: 422 });

    // Ineligible booking without explicit packId marks attended cleanly without touching the pack.
    const ineligibleRes = await rt.execute<BookingMarkAttendedResult>(
      'crm.booking.mark_attended',
      { bookingId: ineligibleBookingId, attended: true },
      { actor, orgId },
    );
    expect(ineligibleRes.attended).toBe(true);
    expect(ineligibleRes.redeemedPackId).toBeNull();

    // Eligible booking auto-deducts 1 credit and marks pack exhausted (0/1).
    const attended = await rt.execute<BookingMarkAttendedResult>(
      'crm.booking.mark_attended',
      { bookingId: eligibleBookingId, attended: true },
      { actor, orgId },
    );
    expect(attended.attended).toBe(true);
    expect(attended.redeemedPackId).toBe(pack.id);
    expect(attended.redeemedLedgerEntryId).toBeTruthy();

    const afterDeduct = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: pack.id },
      { actor, orgId },
    );
    expect(afterDeduct.pack.remainingSessions).toBe(0);
    expect(afterDeduct.pack.status).toBe('exhausted');

    // Attended booking refuses both no-show and host cancel until attendance is undone.
    await expect(
      rt.execute('crm.booking.mark_no_show', { bookingId: eligibleBookingId, noShow: true }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_ALREADY_ATTENDED', status: 409 });
    await expect(
      rt.execute('crm.booking.cancel', { bookingId: eligibleBookingId }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_ALREADY_ATTENDED', status: 409 });

    // Undo attendance restores the credit and flips pack status back to active.
    const undone = await rt.execute<BookingMarkAttendedResult>(
      'crm.booking.mark_attended',
      { bookingId: eligibleBookingId, attended: false },
      { actor, orgId },
    );
    expect(undone.attended).toBe(false);
    expect(undone.undoneLedgerEntryId).toBeTruthy();

    const afterUndo = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: pack.id },
      { actor, orgId },
    );
    expect(afterUndo.pack.remainingSessions).toBe(1);
    expect(afterUndo.pack.status).toBe('active');
    expect(afterUndo.ledger.map((e) => e.entryKind)).toEqual(['undo', 'redeem', 'grant']);

    // Re-attend, cancel the pack, then undo attendance: booking un-attends cleanly with creditRestoreSkipped: true.
    await rt.execute<BookingMarkAttendedResult>(
      'crm.booking.mark_attended',
      { bookingId: eligibleBookingId, attended: true },
      { actor, orgId },
    );
    await rt.execute('crm.service_pack.cancel', { packId: pack.id }, { actor, orgId });
    const undoneCancelled = await rt.execute<BookingMarkAttendedResult>(
      'crm.booking.mark_attended',
      { bookingId: eligibleBookingId, attended: false },
      { actor, orgId },
    );
    expect(undoneCancelled.attended).toBe(false);
    expect(undoneCancelled.undoneLedgerEntryId).toBeNull();
    expect(undoneCancelled.creditRestoreSkipped).toBe(true);
  });

  it('supports manual check-in, adjust, expired refusal, AI-off attention list, and grounded renewal with draft quote', async () => {
    const { orgId, owner, partyId } = await makeOrg('attention-renewal');
    const actor = asUser(owner);

    // Pack 1: healthy (8/10 remaining, 90 days validity) -> not in attention list.
    const healthy = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, name: 'Gói 10 buổi khỏe', totalSessions: 10, price: '4000000', currency: 'VND', validityDays: 90 },
      { actor, orgId },
    );
    await rt.execute<ServicePackRedeemResult>(
      'crm.service_pack.redeem',
      { packId: healthy.id, count: 2, reasonCode: 'staff_checkin' },
      { actor, orgId },
    );

    // Pack 2: low sessions (2/10 remaining) -> in attention list with low_sessions.
    const low = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, name: 'Gói 10 buổi sắp hết', totalSessions: 10, price: '5000000', currency: 'VND', validityDays: 90 },
      { actor, orgId },
    );
    await rt.execute<ServicePackRedeemResult>(
      'crm.service_pack.redeem',
      { packId: low.id, count: 8, reasonCode: 'staff_checkin' },
      { actor, orgId },
    );

    // Pack 3: expired in the past -> cannot redeem (SERVICE_PACK_EXPIRED).
    const expired = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, name: 'Gói hết hạn', totalSessions: 5, price: '1000000', currency: 'VND', validityDays: 10 },
      { actor, orgId },
    );
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.customer_service_pack
         SET granted_at = now() - interval '12 days', expires_at = now() - interval '2 days'
         WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, expired.id],
      );
    });
    await expect(
      rt.execute('crm.service_pack.redeem', { packId: expired.id, count: 1 }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_EXPIRED', status: 409 });

    // Adjust healthy pack (+1) and refuse negative adjustment (-20).
    const adj = await rt.execute<ServicePackRedeemResult>(
      'crm.service_pack.adjust',
      { packId: healthy.id, delta: 1 },
      { actor, orgId },
    );
    expect(adj.pack.remainingSessions).toBe(9);
    await expect(
      rt.execute('crm.service_pack.adjust', { packId: healthy.id, delta: -20 }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_INSUFFICIENT_CREDITS', status: 409 });

    // AI-off attention list returns only the low pack.
    const attention = await rt.query<ServicePackListResult>(
      'crm.service_pack.list',
      { filter: 'attention' },
      { actor, orgId },
    );
    expect(attention.attentionCount).toBe(1);
    expect(attention.packs.map((p) => p.id)).toEqual([low.id]);
    expect(attention.packs[0]!.attentionReason).toBe('low_sessions');

    // Deterministic AI-off draft (reader = null) + sendRenewal with createQuote: true.
    const draft = await draftServicePackRenewalForPack(rt, servicePackAi(null, new DraftBudget()), orgId, actor, {
      packId: low.id,
      locale: 'vi',
    });
    expect(draft.ai).toBe('off');
    expect(draft.tainted).toBe(false);
    expect(draft.body).toContain('2/10');

    const sent = await rt.execute<ServicePackSendRenewalResult>(
      'crm.service_pack.send_renewal',
      { packId: low.id, subject: draft.subject, body: draft.body, createQuote: true },
      { actor, orgId },
    );
    expect(sent.mailId).toBeTruthy();
    expect(sent.quoteId).toBeTruthy();
    expect(sent.renewalRemindedAt).toBeTruthy();

    // Verify draft quote exists with QUOTE_DEFAULT_VAT (10%) and mail_message uses crm.service_pack_renewal template.
    await admin(async (c) => {
      const q = await c.query<{ status: string }>(`SELECT status FROM ludy_crm.quote WHERE org_id = $1::uuid AND id = $2::uuid`, [
        orgId,
        sent.quoteId,
      ]);
      expect(q.rows[0]?.status).toBe('draft');
      const ql = await c.query<{ vat_rate: string }>(
        `SELECT vat_rate FROM ludy_crm.quote_line WHERE org_id = $1::uuid AND quote_id = $2::uuid ORDER BY line_no`,
        [orgId, sent.quoteId],
      );
      expect(ql.rows[0]?.vat_rate).toBe(QUOTE_DEFAULT_VAT);
      const m = await c.query<{ template_key: string; source: string }>(
        `SELECT template_key, source FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, sent.mailId],
      );
      expect(m.rows[0]?.source).toBe('crm.service_pack.send_renewal');
      expect(m.rows[0]?.template_key).toBe('crm.service_pack_renewal');
    });

    // PDPL phone-probe erasure scrubs queued service pack renewal mail payload/subject/to_address and suppresses it.
    const mfaActor: UserActor = { ...actor, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await rt.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: '0901234567' },
      { actor: mfaActor, orgId, idempotencyKey: randomUUID() },
    );
    const counts = new Map(erased.erased.map((e) => [e.column, e.rows]));
    expect(counts.get('ludy_kernel.mail_message.payload')).toBe(1);
    expect(counts.get('ludy_kernel.mail_message.subject')).toBe(1);
    expect(counts.get('ludy_kernel.mail_message.to_address')).toBe(1);
    const scrubbedMail = await admin((c) =>
      c.query<{ payload: unknown; subject: string | null; to_address: string | null; status: string }>(
        `SELECT payload, subject, to_address, status
           FROM ludy_kernel.mail_message
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, sent.mailId],
      ),
    );
    expect(scrubbedMail.rows[0]).toMatchObject({
      payload: null,
      subject: null,
      to_address: null,
      status: 'suppressed',
    });
  });

  it('uses 0% default VAT for global org renewal quotes without quote_setting (#14177)', async () => {
    const { orgId, owner, partyId } = await makeOrg('global-vat');
    const actor = asUser(owner);
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.tenant SET localization_pack = 'global' WHERE org_id = $1::uuid`, [orgId]),
    );
    const tpl = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      { name: 'Global 10-Session Pack', totalSessions: 10, price: '500', currency: 'USD', validityDays: 90 },
      { actor, orgId },
    );
    const pack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, templateId: tpl.id },
      { actor, orgId },
    );
    const sent = await rt.execute<ServicePackSendRenewalResult>(
      'crm.service_pack.send_renewal',
      {
        packId: pack.id,
        subject: 'Renewal reminder',
        body: 'Renew your global pack.',
        createQuote: true,
      },
      { actor, orgId },
    );
    expect(sent.quoteId).toBeTruthy();
    await admin(async (c) => {
      const ql = await c.query<{ vat_rate: string }>(
        `SELECT vat_rate FROM ludy_crm.quote_line WHERE org_id = $1::uuid AND quote_id = $2::uuid ORDER BY line_no`,
        [orgId, sent.quoteId],
      );
      expect(ql.rows[0]?.vat_rate).toBe('0%');
    });
  });
});
