// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB product-flow tests for Group Classes, Workshops, and Capacity-Capped Event Registrations with Waitlist (#12628, Wave H2):
// - 1-on-1 event type unchanged regression (maxAttendees = 1, waitlistEnabled = false by default; bookingView returns slots without sessions).
// - Group session lifecycle: create (with host calendar block), update capacity (refusing shrink below confirmed), 48h underbooked detection, cancel.
// - Public registration with optional VietQR deposit, duplicate email refusal, waitlist queue, self-service cancel, staff promotion, mark deposit paid/waived.
// - 1-tap attendance check-in (checked_in / no_show / confirmed) + Wave G2 service pack credit redemption and undo + cross-party pack refusal.
// - Dy waitlist offer draft + send mail queue, and Uy workshop promo copy draft (social & email).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CustomerServicePackDetail,
  CustomerServicePackView,
  EngageWakeGroupSessions,
  EventType,
  GroupSessionDetailView,
  GroupSessionListResult,
  GroupSessionRegistrationView,
  GroupSessionSendWaitlistOfferResult,
  GroupSessionView,
  McpGroupSessionsResult,
  ServicePackTemplateView,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  bookingView,
  groupSessionPublicCancel,
  groupSessionPublicRegister,
  groupSessionPublicStatus,
} from '../src/booking-page.ts';
import { draftGroupSessionPromo, draftGroupSessionWaitlistOffer, groupSessionAi } from '../src/group-session-ai.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM Group Classes, Workshops & Waitlist (#12628, Wave H2)', () => {
  const dbName = `ludy_test_group_sessions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'test-group-sessions',
      subject: `${tag}-${randomUUID()}`,
      email: `${tag}-${randomUUID().slice(0, 8)}@sessions.test`,
      name: `Owner ${tag}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Studio ${tag}`);
    const { slug, partyId, otherPartyId } = await admin(async (c) => {
      const t = await c.query<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1::uuid`, [orgId]);
      const p1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0901234567')
         RETURNING id`,
        [orgId, `Hoc vien ${tag}`, `${tag}-student@sessions.test`],
      );
      const p2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, '0907654321')
         RETURNING id`,
        [orgId, `Hoc vien Khac ${tag}`, `${tag}-other@sessions.test`],
      );
      return { slug: t.rows[0]!.slug, partyId: p1.rows[0]!.id, otherPartyId: p2.rows[0]!.id };
    });
    return { orgId, slug, owner, partyId, otherPartyId };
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
    appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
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

  function eventTypeInput(hostUserId: string, overrides: Record<string, unknown>) {
    return {
      description: null,
      durationMin: 60,
      bufferBeforeMin: 0,
      bufferAfterMin: 0,
      minNoticeMin: 30,
      horizonDays: 60,
      dailyLimit: null,
      locationKind: 'in_person',
      locationValue: null,
      hostUserId,
      ...overrides,
    };
  }

  it('keeps existing 1-on-1 event types completely unchanged by default and blocks waitlist on capacity 1', async () => {
    const { orgId, slug, owner } = await makeOrg('one-on-one');
    const actor = asUser(owner);

    const oneOnOne = await rt.execute<EventType>(
      'crm.event_type.create',
      eventTypeInput(owner, {
        slug: 'tu-van-1-1',
        title: 'Tu van 1-1',
        durationMin: 30,
      }),
      { actor, orgId },
    );
    expect(oneOnOne.maxAttendees).toBe(1);
    expect(oneOnOne.waitlistEnabled).toBe(false);

    // Refuses waitlistEnabled = true when maxAttendees = 1.
    await expect(
      rt.execute(
        'crm.event_type.update',
        {
          ...eventTypeInput(owner, {
            slug: oneOnOne.slug,
            title: oneOnOne.title,
            durationMin: 30,
          }),
          eventTypeId: oneOnOne.id,
          maxAttendees: 1,
          waitlistEnabled: true,
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // Refuses scheduling a group session on a 1-on-1 event type (even with a maxAttendees override).
    await expect(
      rt.execute(
        'crm.group_session.create',
        { eventTypeId: oneOnOne.id, startsAt: new Date(Date.now() + 72 * 3_600_000).toISOString(), maxAttendees: 5 },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_CAPACITY_INVALID', status: 422 });

    // Public bookingView omits group sessions for 1-on-1 types.
    const view = await bookingView(rt, slug, oneOnOne.slug, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(view).not.toBeNull();
    expect(view!.sessions).toBeUndefined();
  });

  it('runs full group session lifecycle: create with calendar block, public register + deposit, waitlist fairness, self-cancel, promote with deposit, and update/cancel guards', async () => {
    const { orgId, slug, owner } = await makeOrg('lifecycle');
    const actor = asUser(owner);

    const groupType = await rt.execute<EventType>(
      'crm.event_type.create',
      eventTypeInput(owner, {
        slug: 'workshop-gom',
        title: 'Workshop Gom Thu Cong',
        durationMin: 90,
        locationValue: '45 Le Loi, Q1',
        maxAttendees: 3,
        waitlistEnabled: true,
        depositRequired: true,
        depositAmount: '200000',
        depositHoldMinutes: 30,
      }),
      { actor, orgId },
    );
    expect(groupType.maxAttendees).toBe(3);
    expect(groupType.waitlistEnabled).toBe(true);

    // Session starting in 24 hours (< 48h) flags underbooked48h while remainingSeats > 0.
    const startsAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: groupType.id,
        startsAt,
        blockHostCalendar: true,
      },
      { actor, orgId },
    );
    expect(session.maxAttendees).toBe(3);
    expect(session.remainingSeats).toBe(3);
    expect(session.underbooked48h).toBe(true);
    expect(session.calendarEventId).not.toBeNull();

    // Public register #1 -> confirmed with pending deposit and expiry timestamp.
    const r1 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Nguyen Minh',
      email: 'minh@sessions.test',
      phone: '0901111111',
    });
    expect(r1).not.toBeNull();
    expect(r1!.status).toBe('confirmed');
    expect(r1!.remainingSeats).toBe(2);
    expect(r1!.deposit?.status).toBe('pending');
    expect(r1!.deposit?.amount).toBe('200000');
    expect(r1!.deposit?.expiresAt).toBeTruthy();

    // Duplicate email on same session refused with 409 GROUP_SESSION_ALREADY_REGISTERED.
    await expect(
      groupSessionPublicRegister(rt, slug, groupType.slug, {
        sessionId: session.id,
        name: 'Nguyen Minh',
        email: 'MINH@sessions.test',
      }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_ALREADY_REGISTERED', status: 409 });

    // Public register #2 and #3 -> confirmed, session now full (3/3).
    const r2 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Tran Hoa',
      email: 'hoa@sessions.test',
    });
    const r2b = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Pham Linh',
      email: 'linh@sessions.test',
    });
    expect(r2!.status).toBe('confirmed');
    expect(r2b!.status).toBe('confirmed');
    expect(r2b!.remainingSeats).toBe(0);

    // Public register #4 -> waitlisted at position 1 with deposit = null and locationText = null.
    const r3 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Le Nam',
      email: 'nam@sessions.test',
    });
    expect(r3!.status).toBe('waitlisted');
    expect(r3!.waitlistPosition).toBe(1);
    expect(r3!.deposit).toBeNull();
    expect(r3!.locationText).toBeNull();

    // Shrinking maxAttendees below confirmed count (3 -> 2) is refused with 409 GROUP_SESSION_CAPACITY_BELOW_CONFIRMED.
    await expect(
      rt.execute('crm.group_session.update', { sessionId: session.id, maxAttendees: 2 }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_CAPACITY_BELOW_CONFIRMED', status: 409 });

    // Mark r1 deposit paid, then verify waiving an already paid deposit is refused.
    const paid = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: r1!.registrationId },
      { actor, orgId },
    );
    expect(paid.depositStatus).toBe('paid');
    expect(paid.depositPaidAt).not.toBeNull();
    await expect(
      rt.execute(
        'crm.group_session.mark_deposit_paid',
        { registrationId: r1!.registrationId, waive: true },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_DEPOSIT_ALREADY_SETTLED', status: 409 });

    // r2 self-cancels -> opens 1 seat.
    const cancelled = await groupSessionPublicCancel(rt, slug, groupType.slug, {
      sessionToken: r2!.token,
      action: 'cancel',
    });
    expect(cancelled!.status).toBe('cancelled');
    expect(cancelled!.remainingSeats).toBe(1);

    // Waitlist fairness: bookingView reports joinsWaitlist=true while r3 is waiting, and new public guest queues behind r3.
    const viewDuringWaitlist = await bookingView(rt, slug, groupType.slug, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    const sessionSummary = viewDuringWaitlist?.sessions?.find((s) => s.id === session.id);
    expect(sessionSummary?.remainingSeats).toBe(1);
    expect(sessionSummary?.joinsWaitlist).toBe(true);

    const r4 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Vo Khoa',
      email: 'khoa@sessions.test',
    });
    expect(r4!.status).toBe('waitlisted');
    expect(r4!.waitlistPosition).toBe(2);

    // Staff promotes r3 from waitlist -> confirmed with pending deposit and NO silent expiry deadline.
    const promoted = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.promote_waitlist',
      { registrationId: r3!.registrationId },
      { actor, orgId },
    );
    expect(promoted.status).toBe('confirmed');
    expect(promoted.promotedAt).not.toBeNull();
    expect(promoted.depositStatus).toBe('pending');
    expect(promoted.depositPaymentCode).toMatch(/^LUDYGS/);
    await admin(async (c) => {
      const depRow = await c.query<{ deposit_expires_at: Date | null }>(
        `SELECT deposit_expires_at FROM ludy_crm.group_session_registration WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, r3!.registrationId],
      );
      expect(depRow.rows[0]?.deposit_expires_at).toBeNull();
    });

    // Updating only startsAt shifts endsAt by the original duration (90 minutes).
    const shiftedStart = new Date(Date.now() + 30 * 3_600_000).toISOString();
    const shifted = await rt.execute<GroupSessionView>(
      'crm.group_session.update',
      { sessionId: session.id, startsAt: shiftedStart },
      { actor, orgId },
    );
    expect(Date.parse(shifted.endsAt) - Date.parse(shifted.startsAt)).toBe(90 * 60_000);

    const r3StatusPending = await groupSessionPublicStatus(rt, slug, groupType.slug, { sessionToken: r3!.token });
    expect(r3StatusPending!.status).toBe('confirmed');
    expect(r3StatusPending!.locationText).toBeNull();
    expect(r3StatusPending!.remainingSeats).toBe(0);

    // Once r3's deposit is settled, private locationText becomes visible.
    await rt.execute(
      'crm.group_session.mark_deposit_paid',
      { registrationId: r3!.registrationId },
      { actor, orgId },
    );
    const r3Status = await groupSessionPublicStatus(rt, slug, groupType.slug, { sessionToken: r3!.token });
    expect(r3Status!.status).toBe('confirmed');
    expect(r3Status!.locationText).toBe('45 Le Loi, Q1');
    expect(r3Status!.remainingSeats).toBe(0);

    // Cancel calendar-blocked session updates calendar_event cleanly and removes session from scheduled list.
    const cancelledSession = await rt.execute<GroupSessionView>(
      'crm.group_session.cancel',
      { sessionId: session.id },
      { actor, orgId },
    );
    expect(cancelledSession.status).toBe('cancelled');
    expect(cancelledSession.cancelledAt).not.toBeNull();

    await admin(async (c) => {
      const ev = await c.query<{ status: string; cancelled_at: Date | null; cancelled_by: string | null }>(
        `SELECT status, cancelled_at, cancelled_by FROM ludy_kernel.calendar_event WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, session.calendarEventId],
      );
      expect(ev.rows[0]?.status).toBe('cancelled');
      expect(ev.rows[0]?.cancelled_at).not.toBeNull();
      expect(ev.rows[0]?.cancelled_by).toBe(owner);
    });

    const listed = await rt.query<GroupSessionListResult>(
      'crm.group_session.list',
      { status: 'scheduled' },
      { actor, orgId },
    );
    expect(listed.sessions.map((s) => s.id)).not.toContain(session.id);
  });

  it('supports 1-tap attendance check-in with Wave G2 service pack credit redemption, undo, and cross-party refusal', async () => {
    const { orgId, slug, owner, partyId, otherPartyId } = await makeOrg('checkin-pack');
    const actor = asUser(owner);

    const et = await rt.execute<EventType>(
      'crm.event_type.create',
      eventTypeInput(owner, {
        slug: 'pilates-nhom',
        title: 'Pilates Nhom 5 Nguoi',
        maxAttendees: 5,
        waitlistEnabled: true,
      }),
      { actor, orgId },
    );
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: et.id, startsAt: new Date(Date.now() + 72 * 3_600_000).toISOString() },
      { actor, orgId },
    );

    const tpl = await rt.execute<ServicePackTemplateView>(
      'crm.service_pack.template.create',
      {
        name: 'Goi 5 buoi Pilates',
        totalSessions: 5,
        price: '2500000',
        currency: 'VND',
        eligibleEventTypeIds: [et.id],
      },
      { actor, orgId },
    );
    const partyPack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId, templateId: tpl.id },
      { actor, orgId },
    );
    const otherPack = await rt.execute<CustomerServicePackView>(
      'crm.service_pack.grant',
      { partyId: otherPartyId, templateId: tpl.id },
      { actor, orgId },
    );

    const reg = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      {
        sessionId: session.id,
        partyId,
        visitorName: 'Hoc vien Pilates',
        email: 'pilates@sessions.test',
      },
      { actor, orgId },
    );

    // Mark deposit paid on a no-deposit registration is refused with 409 GROUP_SESSION_DEPOSIT_NOT_REQUIRED.
    await expect(
      rt.execute('crm.group_session.mark_deposit_paid', { registrationId: reg.id }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_DEPOSIT_NOT_REQUIRED', status: 409 });

    // Roster detail surfaces the party's eligible pack only.
    const detail = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: session.id },
      { actor, orgId },
    );
    expect(detail.registrations[0]?.eligiblePacks.map((p) => p.packId)).toEqual([partyPack.id]);

    // Refuses redeeming another customer's service pack.
    await expect(
      rt.execute(
        'crm.group_session.check_in',
        { registrationId: reg.id, status: 'checked_in', redeemServicePackId: otherPack.id },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_PARTY_MISMATCH', status: 422 });

    // Check-in + redeem 1 credit from partyPack.
    const checkedIn = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.check_in',
      { registrationId: reg.id, status: 'checked_in', redeemServicePackId: partyPack.id },
      { actor, orgId },
    );
    expect(checkedIn.status).toBe('checked_in');
    expect(checkedIn.checkedInAt).not.toBeNull();
    expect(checkedIn.servicePackId).toBe(partyPack.id);
    expect(checkedIn.creditLedgerId).not.toBeNull();

    // Refuses cancelling a checked-in registration until attendance/credit is undone.
    await expect(
      rt.execute('crm.group_session.cancel_registration', { registrationId: reg.id }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_CANCEL_NOT_ALLOWED', status: 409 });

    const packAfterRedeem = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: partyPack.id },
      { actor, orgId },
    );
    expect(packAfterRedeem.pack.remainingSessions).toBe(4);

    // Undo check-in back to confirmed automatically restores the linked service pack credit (even without explicit flag).
    const undone = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.check_in',
      { registrationId: reg.id, status: 'confirmed' },
      { actor, orgId },
    );
    expect(undone.status).toBe('confirmed');
    expect(undone.servicePackId).toBeNull();
    expect(undone.creditLedgerId).toBeNull();

    const packAfterUndo = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: partyPack.id },
      { actor, orgId },
    );
    expect(packAfterUndo.pack.remainingSessions).toBe(5);

    // 1-tap no_show marking retains seat count consistently and blocks cancel_registration until undone.
    const noShow = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.check_in',
      { registrationId: reg.id, status: 'no_show' },
      { actor, orgId },
    );
    expect(noShow.status).toBe('no_show');
    const detailAfterNoShow = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: session.id },
      { actor, orgId },
    );
    expect(detailAfterNoShow.session.confirmedCount).toBe(1);
    expect(detailAfterNoShow.session.noShowCount).toBe(1);

    // Public self-registration leaves party_id null; staff roster suggests matching contact + eligible packs,
    // and staff-confirmed partyId on check_in links the contact and redeems a prepaid pack credit cleanly.
    const pubGuestEmail = await admin(async (c) => {
      const r = await c.query<{ email: string }>(
        `SELECT email FROM ludy_kernel.party WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, otherPartyId],
      );
      return r.rows[0]!.email;
    });
    const pubReg = await groupSessionPublicRegister(rt, slug, et.slug, {
      sessionId: session.id,
      name: 'Public Pack Guest',
      email: pubGuestEmail,
    });
    expect(pubReg!.status).toBe('confirmed');
    const rosterWithPub = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: session.id },
      { actor, orgId },
    );
    const pubRow = rosterWithPub.registrations.find((r) => r.id === pubReg!.registrationId);
    expect(pubRow?.partyId).toBeNull();
    expect(pubRow?.suggestedPartyId).toBe(otherPartyId);
    expect(pubRow?.eligiblePacks.map((p) => p.packId)).toContain(otherPack.id);

    const linkedCheckIn = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.check_in',
      {
        registrationId: pubReg!.registrationId,
        status: 'checked_in',
        partyId: otherPartyId,
        redeemServicePackId: otherPack.id,
      },
      { actor, orgId },
    );
    expect(linkedCheckIn.partyId).toBe(otherPartyId);
    expect(linkedCheckIn.servicePackId).toBe(otherPack.id);
    expect(linkedCheckIn.creditLedgerId).not.toBeNull();

    // Refuses relinking partyId to a different customer while a redeemed service pack credit is still attached.
    await expect(
      rt.execute(
        'crm.group_session.check_in',
        { registrationId: pubReg!.registrationId, status: 'checked_in', partyId },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'SERVICE_PACK_PARTY_MISMATCH', status: 409 });

    // Cancelling the session automatically returns prepaid service pack credits redeemed at check-in.
    await rt.execute('crm.group_session.cancel', { sessionId: session.id }, { actor, orgId });
    const otherPackAfterCancel = await rt.query<CustomerServicePackDetail>(
      'crm.service_pack.get',
      { packId: otherPack.id },
      { actor, orgId },
    );
    expect(otherPackAfterCancel.pack.remainingSessions).toBe(otherPack.totalSessions);
    const detailAfterCancel = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: session.id },
      { actor, orgId },
    );
    const pubRowAfterCancel = detailAfterCancel.registrations.find((r) => r.id === pubReg!.registrationId);
    expect(pubRowAfterCancel?.creditLedgerId).toBeNull();
  });

  it('drafts and sends grounded Dy waitlist offer emails and Uy workshop promo copy with AI off', async () => {
    const { orgId, slug, owner } = await makeOrg('ai-drafts');
    const actor = asUser(owner);

    const et = await rt.execute<EventType>(
      'crm.event_type.create',
      eventTypeInput(owner, {
        slug: 'workshop-pha-che',
        title: 'Workshop Pha Che Ca Phe',
        durationMin: 90,
        locationValue: '88 Hai Ba Trung',
        maxAttendees: 2,
        waitlistEnabled: true,
      }),
      { actor, orgId },
    );
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: et.id, startsAt: new Date(Date.now() + 36 * 3_600_000).toISOString() },
      { actor, orgId },
    );

    const r1 = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Guest 1', email: 'g1@sessions.test' },
      { actor, orgId },
    );
    await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Guest 2', email: 'g2@sessions.test' },
      { actor, orgId },
    );
    const waitlisted = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Guest 3', email: 'g3@sessions.test', allowWaitlist: true },
      { actor, orgId },
    );
    await rt.execute('crm.group_session.cancel_registration', { registrationId: r1.id }, { actor, orgId });

    const offAi = groupSessionAi({}, new DraftBudget());
    const dyDraft = await draftGroupSessionWaitlistOffer(rt, offAi, orgId, actor, {
      registrationId: waitlisted.id,
      locale: 'vi',
    });
    expect(dyDraft.ai).toBe('off');
    expect(dyDraft.tainted).toBe(false);
    expect(dyDraft.remainingSeats).toBe(1);
    expect(dyDraft.body).toContain('1/2');
    expect(dyDraft.subject).toContain('Workshop Pha Che Ca Phe');

    const sent = await rt.execute<GroupSessionSendWaitlistOfferResult>(
      'crm.group_session.send_waitlist_offer',
      {
        registrationId: waitlisted.id,
        subject: dyDraft.subject,
        body: dyDraft.body,
        locale: 'vi',
      },
      { actor, orgId },
    );
    expect(sent.registrationId).toBe(waitlisted.id);
    expect(sent.mailMessageId).toBeTruthy();

    await admin(async (c) => {
      const m = await c.query<{ source: string; template_key: string }>(
        `SELECT source, template_key FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, sent.mailMessageId],
      );
      expect(m.rows[0]).toEqual({
        source: 'crm.group_session.send_waitlist_offer',
        template_key: 'crm.group_session_waitlist_offer',
      });
    });

    const uySocial = await draftGroupSessionPromo(rt, offAi, orgId, actor, {
      sessionId: session.id,
      channel: 'social',
      language: 'vi',
    });
    expect(uySocial.ai).toBe('off');
    expect(uySocial.bookingPath).toBe(`/-/b/${slug}/${et.slug}`);
    expect(uySocial.body).toContain('1/2');

    const uyEmail = await draftGroupSessionPromo(rt, offAi, orgId, actor, {
      sessionId: session.id,
      channel: 'email',
      language: 'en',
    });
    expect(uyEmail.ai).toBe('off');
    expect(uyEmail.headline).toContain('1/2');
    expect(uyEmail.body).toContain('1 of 2');
  });

  it('enforces expired-hold capacity on mark_deposit_paid, subtracts outstanding offers in MCP/wake reads, and allows removing a former session host', async () => {
    const { orgId, slug, owner } = await makeOrg('guards');
    const actor = asUser(owner);
    const ownerAal2: UserActor = { ...actor, aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) };

    // Add a second member who will host a group session and later be removed from the org.
    const hostMember = await upsertIdentity(appDb, {
      issuer: 'test-group-sessions',
      subject: `host-remove-${randomUUID()}`,
      email: `host-${randomUUID().slice(0, 8)}@sessions.test`,
      name: 'Host Member',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')`,
        [orgId, hostMember],
      );
    });

    const groupType = await rt.execute<EventType>(
      'crm.event_type.create',
      eventTypeInput(owner, {
        slug: 'workshop-guard',
        title: 'Workshop Guard Test',
        durationMin: 60,
        maxAttendees: 2,
        waitlistEnabled: true,
        depositRequired: true,
        depositAmount: '150000',
        depositHoldMinutes: 30,
      }),
      { actor, orgId },
    );
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: groupType.id,
        hostUserId: hostMember,
        startsAt: new Date(Date.now() + 48 * 3_600_000).toISOString(),
      },
      { actor, orgId },
    );

    // Removing the member who hosted this session succeeds (no ON DELETE RESTRICT deadlock).
    await rt.execute('kernel.member.remove', { userId: hostMember }, { actor: ownerAal2, orgId });

    // Public reg #1 + #2 fill the 2 seats with pending deposits.
    const reg1 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Guest One',
      email: 'one@guards.test',
    });
    const reg2 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Guest Two',
      email: 'two@guards.test',
    });
    expect(reg1!.status).toBe('confirmed');
    expect(reg2!.status).toBe('confirmed');

    // Backdate reg1's deposit hold expiry into the past and poll public status BEFORE any other registration runs:
    // effective status must already report cancelled with no locationText or active VietQR.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session_registration
            SET deposit_expires_at = pg_catalog.now() - interval '10 minutes'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, reg1!.registrationId],
      );
    });
    const lapsedStatus = await groupSessionPublicStatus(rt, slug, groupType.slug, { sessionToken: reg1!.token });
    expect(lapsedStatus!.status).toBe('cancelled');
    expect(lapsedStatus!.locationText).toBeNull();
    expect(lapsedStatus!.cancelledAt).not.toBeNull();
    expect(lapsedStatus!.deposit?.vietQr ?? null).toBeNull();

    // Staff roster read (groupSessionGet) projects the expired hold as cancelled immediately
    // without waiting for another write command, matching public status and seat counts.
    const lapsedDetail = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: session.id },
      { actor, orgId },
    );
    expect(lapsedDetail.session.confirmedCount).toBe(1);
    const lapsedReg1 = lapsedDetail.registrations.find((r) => r.id === reg1!.registrationId);
    expect(lapsedReg1?.status).toBe('cancelled');
    expect(lapsedReg1?.cancelledAt).toBeTruthy();
    expect(
      Math.abs(Date.parse(lapsedReg1!.cancelledAt!) - Date.parse(lapsedStatus!.cancelledAt!)),
    ).toBeLessThanOrEqual(1);
    expect(lapsedReg1?.depositStatus).toBe('pending');
    expect(lapsedReg1?.depositPaymentCode).toMatch(/^LUDYGS/);
    const activeReg2Idx = lapsedDetail.registrations.findIndex((r) => r.id === reg2!.registrationId);
    const lapsedReg1Idx = lapsedDetail.registrations.findIndex((r) => r.id === reg1!.registrationId);
    expect(activeReg2Idx).toBeGreaterThanOrEqual(0);
    expect(lapsedReg1Idx).toBeGreaterThan(activeReg2Idx);
    await admin(async (c) => {
      const raw = await c.query<{ status: string }>(
        `SELECT status FROM ludy_crm.group_session_registration WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, reg1!.registrationId],
      );
      expect(raw.rows[0]?.status).toBe('confirmed');
    });

    // Now let reg3 take the freed seat.
    const reg3 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Guest Three',
      email: 'three@guards.test',
    });
    expect(reg3!.status).toBe('confirmed');

    // Now session is full (reg2 + reg3 = 2/2) and reg1 was auto-cancelled on expiry.
    // Waiving reg1 while session is full must fail with 409 GROUP_SESSION_DEPOSIT_HOLD_EXPIRED instead of overselling!
    await expect(
      rt.execute('crm.group_session.mark_deposit_paid', { registrationId: reg1!.registrationId, waive: true }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_DEPOSIT_HOLD_EXPIRED', status: 409 });

    // Recording a real late bank transfer on reg1 while session is full records depositStatus = 'paid'
    // on the cancelled expired-hold row without overselling so refunds are tracked cleanly.
    const latePaidFull = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: reg1!.registrationId },
      { actor, orgId },
    );
    expect(latePaidFull.status).toBe('cancelled');
    expect(latePaidFull.depositStatus).toBe('paid');

    // Expire reg3's hold and free a seat by cancelling reg2 -> marking reg3 paid now restores reg3 cleanly without overselling.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session_registration
            SET deposit_expires_at = pg_catalog.now() - interval '10 minutes'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, reg3!.registrationId],
      );
    });
    await groupSessionPublicCancel(rt, slug, groupType.slug, { sessionToken: reg2!.token, action: 'cancel' });
    const restored = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: reg3!.registrationId },
      { actor, orgId },
    );
    expect(restored.status).toBe('confirmed');
    expect(restored.cancelledAt).toBeNull();
    expect(restored.depositStatus).toBe('paid');

    // Fill the second seat back with a staff attendee so session is 2/2, then add w1/w2 and free 1 seat.
    const filler = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Seat Filler', email: 'filler@guards.test' },
      { actor, orgId },
    );
    const w1 = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Wait 1', email: 'w1@guards.test', allowWaitlist: true },
      { actor, orgId },
    );
    await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Wait 2', email: 'w2@guards.test', allowWaitlist: true },
      { actor, orgId },
    );
    await rt.execute('crm.group_session.cancel_registration', { registrationId: filler.id }, { actor, orgId });

    const companyGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'dy-client', 'Dy', 'dy.ludy.vn', ARRAY['ludy.read', 'ludy.engage.write'], 'og-guards', now(), now() + interval '7 days', $3::uuid, 'company', NULL)`,
        [orgId, companyGrantId, owner],
      );
    });
    const mcpActor: UserActor = {
      type: 'user',
      userId: owner,
      aal: 'aal1',
      mcp: { grantId: companyGrantId, clientId: 'dy-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };

    // Before sending offer: both MCP read and wake read report 1 opening for w1.
    const mcpBefore = await rt.query<McpGroupSessionsResult>('crm.mcp.group_sessions', {}, { actor: mcpActor, orgId });
    expect(mcpBefore.sessions.find((s) => s.sessionId === session.id)?.nextWaitlistRegistrationId).toBe(w1.id);
    const wakeBefore = await rt.query<EngageWakeGroupSessions>('crm.wake.group_sessions', {}, { actor: mcpActor, orgId });
    expect(wakeBefore.openings.map((o) => o.registrationId)).toEqual([w1.id]);

    // Offer the 1 open seat to w1 -> outstanding offer consumes the open seat so w2 is NOT also offered the same seat!
    await rt.execute(
      'crm.group_session.send_waitlist_offer',
      { registrationId: w1.id, subject: 'Co cho trong', body: 'Moi ban giu cho.' },
      { actor, orgId },
    );
    // Duplicate offer to w1 within 24h is refused with 409 GROUP_SESSION_WAITLIST_ALREADY_OFFERED.
    await expect(
      rt.execute(
        'crm.group_session.send_waitlist_offer',
        { registrationId: w1.id, subject: 'Co cho trong', body: 'Moi ban giu cho.' },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_WAITLIST_ALREADY_OFFERED', status: 409 });
    const mcpAfter = await rt.query<McpGroupSessionsResult>('crm.mcp.group_sessions', {}, { actor: mcpActor, orgId });
    const mcpRowAfter = mcpAfter.sessions.find((s) => s.sessionId === session.id);
    expect(mcpRowAfter?.hasWaitlistOpening).toBe(false);
    expect(mcpRowAfter?.nextWaitlistRegistrationId).toBeNull();
    const wakeAfter = await rt.query<EngageWakeGroupSessions>('crm.wake.group_sessions', {}, { actor: mcpActor, orgId });
    expect(wakeAfter.openings).toHaveLength(0);

    // Rescheduling the session via crm.group_session.update updates title/startsAt/endsAt in public status polling,
    // and a 30-day public bookingPage window returns sessions more than 7 days out (> 7d).
    const rescheduledStart = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const rescheduledEnd = new Date(Date.now() + 14 * 86_400_000 + 90 * 60_000).toISOString();
    await rt.execute(
      'crm.group_session.update',
      { sessionId: session.id, title: 'Deposit Guard Rescheduled', startsAt: rescheduledStart, endsAt: rescheduledEnd },
      { actor, orgId },
    );
    const rescheduledStatus = await groupSessionPublicStatus(rt, slug, groupType.slug, { sessionToken: reg3!.token });
    expect(rescheduledStatus?.title).toBe('Deposit Guard Rescheduled');
    expect(rescheduledStatus?.startsAt).toBe(rescheduledStart);
    expect(rescheduledStatus?.endsAt).toBe(rescheduledEnd);

    const monthPage = await bookingView(rt, slug, groupType.slug, {
      from: new Date().toISOString(),
      to: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(monthPage?.sessions?.some((s) => s.id === session.id && s.title === 'Deposit Guard Rescheduled')).toBe(true);

    // Guest who self-cancels after deposit expiry (cancel_reason = 'guest') is NOT re-confirmed by mark_deposit_paid.
    const reg4 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Guest Four',
      email: 'four@guards.test',
    });
    // reg4 joined waitlist behind w1/w2; promote reg4 into a separate scheduled session with deposit to test guest cancel after expiry.
    const session2 = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: groupType.id,
        title: 'Cancelled Session Deposit Test',
        startsAt: new Date(Date.now() + 10 * 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 10 * 86_400_000 + 60 * 60_000).toISOString(),
        maxAttendees: 2,
        waitlistEnabled: true,
      },
      { actor, orgId },
    );
    expect(reg4).toBeTruthy();
    const guestCancelReg = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session2.id,
      name: 'Late Self Cancel',
      email: 'selfcancel@guards.test',
    });
    const lateTransferReg = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session2.id,
      name: 'Late Transfer On Cancelled Session',
      email: 'latetransfer@guards.test',
    });
    expect(guestCancelReg!.status).toBe('confirmed');
    expect(lateTransferReg!.status).toBe('confirmed');
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session_registration
            SET deposit_expires_at = pg_catalog.now() - interval '2 minutes'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, guestCancelReg!.registrationId],
      );
    });
    // Guest deliberately self-cancels after expiry before any sweep -> cancel_reason = 'guest'.
    await groupSessionPublicCancel(rt, slug, groupType.slug, { sessionToken: guestCancelReg!.token, action: 'cancel' });
    const guestCancelPaid = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: guestCancelReg!.registrationId },
      { actor, orgId },
    );
    expect(guestCancelPaid.status).toBe('cancelled');
    expect(guestCancelPaid.depositStatus).toBe('paid');

    // Cancel session2 -> recording a late bank transfer on lateTransferReg still succeeds without restoring a seat.
    await rt.execute('crm.group_session.cancel', { sessionId: session2.id }, { actor, orgId });
    const cancelledSessionPaid = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: lateTransferReg!.registrationId },
      { actor, orgId },
    );
    expect(cancelledSessionPaid.depositStatus).toBe('paid');
    await expect(
      rt.execute(
        'crm.group_session.mark_deposit_paid',
        { registrationId: lateTransferReg!.registrationId, waive: true },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_NOT_SCHEDULED', status: 409 });

    // Late deposit on an expired hold when the guest has already re-registered with the same email:
    // records depositStatus = 'paid' on the cancelled expired-hold row for refund instead of colliding with 409 DUPLICATE_EMAIL.
    const session3 = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: groupType.id,
        title: 'Re-register Late Deposit Test',
        startsAt: new Date(Date.now() + 11 * 86_400_000).toISOString(),
        endsAt: new Date(Date.now() + 11 * 86_400_000 + 60 * 60_000).toISOString(),
        maxAttendees: 3,
        waitlistEnabled: true,
      },
      { actor, orgId },
    );
    const oldReg = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session3.id,
      name: 'Repeat Guest',
      email: 'repeat@guards.test',
    });
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session_registration
            SET deposit_expires_at = pg_catalog.now() - interval '5 minutes'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, oldReg!.registrationId],
      );
    });
    const newReg = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session3.id,
      name: 'Repeat Guest',
      email: 'repeat@guards.test',
    });
    expect(newReg!.status).toBe('confirmed');
    const dupLatePaid = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.mark_deposit_paid',
      { registrationId: oldReg!.registrationId },
      { actor, orgId },
    );
    expect(dupLatePaid.status).toBe('cancelled');
    expect(dupLatePaid.depositStatus).toBe('paid');

    // Once the session starts (starts_at <= now()), public bookingPage omits it and public self-cancellation returns 409 GROUP_SESSION_CLOSED.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session
            SET starts_at = pg_catalog.now() - interval '5 minutes',
                ends_at = pg_catalog.now() + interval '55 minutes'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, session.id],
      );
    });
    const inProgressPage = await bookingView(rt, slug, groupType.slug, {
      from: new Date(Date.now() - 3_600_000).toISOString(),
      to: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(inProgressPage?.sessions?.some((s) => s.id === session.id)).toBe(false);
    await expect(
      groupSessionPublicCancel(rt, slug, groupType.slug, { sessionToken: reg3!.token, action: 'cancel' }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_CLOSED', status: 409 });

    // Once a session has ended (ends_at <= now()), crm.group_session.cancel refuses with 409 GROUP_SESSION_CLOSED.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session
            SET starts_at = pg_catalog.now() - interval '2 hours',
                ends_at = pg_catalog.now() - interval '1 hour'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgId, session.id],
      );
    });
    await expect(
      rt.execute('crm.group_session.cancel', { sessionId: session.id }, { actor, orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_CLOSED', status: 409 });
  });
});
