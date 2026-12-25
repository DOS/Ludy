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
  EventType,
  GroupSessionDetailView,
  GroupSessionListResult,
  GroupSessionRegistrationView,
  GroupSessionSendWaitlistOfferResult,
  GroupSessionView,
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

    // Refuses scheduling a group session on a 1-on-1 event type.
    await expect(
      rt.execute(
        'crm.group_session.create',
        { eventTypeId: oneOnOne.id, startsAt: new Date(Date.now() + 72 * 3_600_000).toISOString() },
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

    // Waitlist fairness: while r3 is waiting, a new public guest queues behind r3 instead of jumping ahead.
    const r4 = await groupSessionPublicRegister(rt, slug, groupType.slug, {
      sessionId: session.id,
      name: 'Vo Khoa',
      email: 'khoa@sessions.test',
    });
    expect(r4!.status).toBe('waitlisted');
    expect(r4!.waitlistPosition).toBe(2);

    // Staff promotes r3 from waitlist -> confirmed with pending deposit initialized from event type.
    const promoted = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.promote_waitlist',
      { registrationId: r3!.registrationId },
      { actor, orgId },
    );
    expect(promoted.status).toBe('confirmed');
    expect(promoted.promotedAt).not.toBeNull();
    expect(promoted.depositStatus).toBe('pending');
    expect(promoted.depositPaymentCode).toMatch(/^LUDYGS/);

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
    const { orgId, owner, partyId, otherPartyId } = await makeOrg('checkin-pack');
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

    // Undo check-in back to confirmed + undo service pack credit restores remainingSessions = 5.
    const undone = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.check_in',
      { registrationId: reg.id, status: 'confirmed', undoServicePackCredit: true },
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
    expect(uyEmail.body).toContain('1/2');
  });
});
