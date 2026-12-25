// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained security, tenancy, concurrency, public zero-PII, PDPL, org_purge, MCP, and AI/R2 invariants
// for Group Classes, Workshops, and Capacity-Capped Event Registrations with Waitlist (#12628, Wave H2).
// Set LUDY_TEST_ADMIN_URL or CROVE_TEST_ADMIN_URL to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  EngageWakeGroupSessions,
  EventType,
  GroupSessionDetailView,
  GroupSessionListResult,
  GroupSessionRegistrationView,
  GroupSessionView,
  McpGroupSessionsResult,
  PersonalDataErasure,
  PersonalDataResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  bookingView,
  groupSessionPublicCancel,
  groupSessionPublicRegister,
  groupSessionPublicStatus,
} from '../../src/booking-page.ts';
import { draftGroupSessionPromo, draftGroupSessionWaitlistOffer, groupSessionAi } from '../../src/group-session-ai.ts';
import { toolsFor } from '../../src/mcp-endpoint.ts';
import { engageWakeFeed } from '../../src/mcp-wake-engage.ts';
import { McpWriteBudget } from '../../src/mcp-write-limit.ts';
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

const GUEST_NAME_CANARY = 'GuestSecretCanary12628';
const GUEST_EMAIL_CANARY = 'guest-secret-12628@example.test';
const GUEST_PHONE_CANARY = '0987654321';
const GUEST_NOTE_CANARY = 'PrivateGuestHealthNote12628';

suite('Group Classes, Workshops & Waitlist Security Invariants (#12628)', () => {
  const dbName = `ludy_test_inv_group_sessions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'inv-group-sessions-12628',
      subject: `owner-${label}-${randomUUID()}`,
      email: `owner-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Owner ${label}`,
    });
    const adminUser = await upsertIdentity(db, {
      issuer: 'inv-group-sessions-12628',
      subject: `admin-${label}-${randomUUID()}`,
      email: `admin-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Admin ${label}`,
    });
    const member = await upsertIdentity(db, {
      issuer: 'inv-group-sessions-12628',
      subject: `member-${label}-${randomUUID()}`,
      email: `member-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Member ${label}`,
    });
    const viewer = await upsertIdentity(db, {
      issuer: 'inv-group-sessions-12628',
      subject: `viewer-${label}-${randomUUID()}`,
      email: `viewer-${label}-${randomUUID().slice(0, 8)}@example.test`,
      name: `Viewer ${label}`,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Workshop ${label}`);
    const guestEmail = `${label}-${GUEST_EMAIL_CANARY}`.toLowerCase();
    const { slug, partyId } = await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1::uuid, $2::uuid, 'admin'), ($1::uuid, $3::uuid, 'member'), ($1::uuid, $4::uuid, 'viewer')`,
        [orgId, adminUser, member, viewer],
      );
      const t = await c.query<{ slug: string }>(`SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1::uuid`, [orgId]);
      const p = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, $2, 'person', $3, $4)
         RETURNING id`,
        [orgId, `${GUEST_NAME_CANARY}-${label}`, guestEmail, GUEST_PHONE_CANARY],
      );
      return { slug: t.rows[0]!.slug, partyId: p.rows[0]!.id };
    });
    return { orgId, slug, owner, adminUser, member, viewer, partyId, guestEmail };
  }

  async function createGroupEventType(orgId: string, actorId: string, slug: string, maxAttendees = 3, waitlistEnabled = true) {
    return rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug,
        title: `Workshop ${slug}`,
        description: null,
        durationMin: 60,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 30,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'in_person',
        locationValue: '12 Nguyen Hue, Q1',
        hostUserId: actorId,
        maxAttendees,
        waitlistEnabled,
      },
      { actor: asUser(actorId), orgId },
    );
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
    pool = createDbPool({ connectionString: appUrl.toString(), max: 12 }, dbIds);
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

  it('enforces cross-tenant RLS on both tables, viewer read-only RBAC, and member host-scope isolation', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');

    const et = await createGroupEventType(orgA.orgId, orgA.owner, 'pottery-rls', 4, true);
    const startsAt = new Date(Date.now() + 72 * 3_600_000).toISOString();
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: et.id, startsAt, title: 'Lop gom sang', locationText: 'https://meet.example.test/host-only-link' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    const reg = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      {
        sessionId: session.id,
        partyId: orgA.partyId,
        visitorName: `${GUEST_NAME_CANARY}-rls`,
        email: orgA.guestEmail,
        phone: GUEST_PHONE_CANARY,
        note: GUEST_NOTE_CANARY,
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );

    // Viewer can list sessions (with private locationText redacted), but roster PII (get) and mutations are 403.
    const viewerList = await rt.query<GroupSessionListResult>(
      'crm.group_session.list',
      {},
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(viewerList.sessions.map((s) => s.id)).toContain(session.id);
    expect(viewerList.sessions.find((s) => s.id === session.id)?.locationText).toBeNull();
    await expect(
      rt.query('crm.group_session.get', { sessionId: session.id }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const viewerDenied: Array<[string, Record<string, unknown>]> = [
      ['crm.group_session.create', { eventTypeId: et.id, startsAt }],
      ['crm.group_session.update', { sessionId: session.id, title: 'Tampered' }],
      ['crm.group_session.cancel', { sessionId: session.id }],
      ['crm.group_session.register_staff', { sessionId: session.id, visitorName: 'Bad', email: 'bad@example.test' }],
      ['crm.group_session.cancel_registration', { registrationId: reg.id }],
      ['crm.group_session.check_in', { registrationId: reg.id, status: 'checked_in' }],
      ['crm.group_session.promote_waitlist', { registrationId: reg.id }],
      ['crm.group_session.mark_deposit_paid', { registrationId: reg.id }],
      ['crm.group_session.send_waitlist_offer', { registrationId: reg.id, subject: 'Hi', body: 'Spot open' }],
    ];
    for (const [cmd, input] of viewerDenied) {
      await expect(rt.execute(cmd, input, { actor: asUser(orgA.viewer), orgId: orgA.orgId }), cmd).rejects.toMatchObject({
        status: 403,
      });
    }

    // Member cannot read roster PII, view private locationText in list, mutate, or pull draft sources
    // for another host's session (host-scope check runs before status/email checks).
    const memberList = await rt.query<GroupSessionListResult>(
      'crm.group_session.list',
      {},
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(memberList.sessions.find((s) => s.id === session.id)?.locationText).toBeNull();
    await expect(
      rt.query('crm.group_session.get', { sessionId: session.id }, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_HOST_FORBIDDEN', status: 403 });
    await expect(
      rt.execute('crm.group_session.update', { sessionId: session.id, title: 'Hijack' }, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_HOST_FORBIDDEN', status: 403 });
    await expect(
      rt.execute(
        'crm.group_session.check_in',
        { registrationId: reg.id, status: 'checked_in' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_HOST_FORBIDDEN', status: 403 });
    await expect(
      rt.query(
        'crm.group_session.waitlist_offer_draft_source',
        { registrationId: reg.id },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_HOST_FORBIDDEN', status: 403 });
    await expect(
      rt.query(
        'crm.group_session.promo_draft_source',
        { sessionId: session.id, channel: 'social' },
        { actor: asUser(orgA.member), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_HOST_FORBIDDEN', status: 403 });

    // Cross-org isolation: Org B sees zero rows via Runtime and direct RLS SQL.
    await expect(
      rt.query('crm.group_session.get', { sessionId: session.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      rt.execute('crm.group_session.cancel', { sessionId: session.id }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    const appClient = await pool!.connect();
    try {
      await appClient.query('BEGIN');
      await enterUser(appClient, orgB.owner, orgB.orgId);
      const sRows = await appClient.query(`SELECT id FROM ludy_crm.group_session WHERE id = $1::uuid`, [session.id]);
      const rRows = await appClient.query(`SELECT id FROM ludy_crm.group_session_registration WHERE id = $1::uuid`, [reg.id]);
      expect(sRows.rows).toHaveLength(0);
      expect(rRows.rows).toHaveLength(0);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }
  });

  it('prevents concurrent oversell under parallel public registrations with and without waitlist', async () => {
    const org = await seedOrg('concurrency');
    const etWaitlist = await createGroupEventType(org.orgId, org.owner, 'yoga-waitlist', 2, true);
    const etStrict = await createGroupEventType(org.orgId, org.owner, 'yoga-strict', 2, false);
    const startsAt = new Date(Date.now() + 96 * 3_600_000).toISOString();

    const sWaitlist = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: etWaitlist.id, startsAt, maxAttendees: 2, waitlistEnabled: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const sStrict = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: etStrict.id, startsAt, maxAttendees: 2, waitlistEnabled: false },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // 6 parallel public registrations on capacity=2 with waitlist enabled -> exactly 2 confirmed + 4 waitlisted.
    const waitlistCalls = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        groupSessionPublicRegister(rt, org.slug, etWaitlist.slug, {
          sessionId: sWaitlist.id,
          name: `Guest W${i}`,
          email: `guest-w-${i}-${randomUUID().slice(0, 6)}@example.test`,
        }),
      ),
    );
    const confirmedW = waitlistCalls.filter((r) => r?.status === 'confirmed');
    const queuedW = waitlistCalls.filter((r) => r?.status === 'waitlisted');
    expect(confirmedW).toHaveLength(2);
    expect(queuedW).toHaveLength(4);
    expect(queuedW.map((r) => r!.waitlistPosition).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([1, 2, 3, 4]);

    // 6 parallel public registrations on capacity=2 with waitlist disabled -> exactly 2 confirmed + 4 GROUP_SESSION_FULL.
    const strictCalls = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        groupSessionPublicRegister(rt, org.slug, etStrict.slug, {
          sessionId: sStrict.id,
          name: `Guest S${i}`,
          email: `guest-s-${i}-${randomUUID().slice(0, 6)}@example.test`,
        }),
      ),
    );
    const strictOk = strictCalls.filter((r) => r.status === 'fulfilled' && r.value?.status === 'confirmed');
    const strictFail = strictCalls.filter((r) => r.status === 'rejected');
    expect(strictOk).toHaveLength(2);
    expect(strictFail).toHaveLength(4);
    for (const f of strictFail) {
      if (f.status === 'rejected') {
        expect(f.reason).toMatchObject({ code: 'GROUP_SESSION_FULL', status: 409 });
      }
    }

    const detail = await rt.query<GroupSessionDetailView>(
      'crm.group_session.get',
      { sessionId: sStrict.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(detail.session.confirmedCount).toBe(2);
    expect(detail.session.remainingSeats).toBe(0);
  });

  it('keeps public booking view, status, and cancel strictly free of other attendees PII and private join links', async () => {
    const org = await seedOrg('public-pii');
    const et = await createGroupEventType(org.orgId, org.owner, 'workshop-public-pii', 2, true);
    const startsAt = new Date(Date.now() + 96 * 3_600_000).toISOString();
    const secretJoinLink = 'https://meet.example.test/private-room-12628';
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: et.id,
        startsAt,
        title: 'Workshop Tra Dao',
        locationKind: 'video',
        locationText: secretJoinLink,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Seed attendee A with PII canaries.
    const regA = await groupSessionPublicRegister(rt, org.slug, et.slug, {
      sessionId: session.id,
      name: GUEST_NAME_CANARY,
      email: org.guestEmail,
      phone: GUEST_PHONE_CANARY,
      note: GUEST_NOTE_CANARY,
    });
    expect(regA).not.toBeNull();
    expect(regA!.status).toBe('confirmed');
    expect(regA!.locationText).toBe(secretJoinLink);
    expect(regA!.remainingSeats).toBe(1);

    // Public bookingView exposes ONLY remainingSeats/maxAttendees, ZERO attendee PII and ZERO private locationText.
    const from = new Date(Date.now()).toISOString();
    const to = new Date(Date.now() + 14 * 86_400_000).toISOString();
    const view = await bookingView(rt, org.slug, et.slug, { from, to });
    expect(view).not.toBeNull();
    expect(view!.sessions).toHaveLength(1);
    expect(view!.sessions![0]).toMatchObject({
      id: session.id,
      maxAttendees: 2,
      confirmedCount: 1,
      remainingSeats: 1,
      waitlistEnabled: true,
      isFull: false,
    });
    const viewJson = JSON.stringify(view);
    expect(viewJson).not.toContain(GUEST_NAME_CANARY);
    expect(viewJson).not.toContain(org.guestEmail);
    expect(viewJson).not.toContain(GUEST_PHONE_CANARY);
    expect(viewJson).not.toContain(GUEST_NOTE_CANARY);
    expect(viewJson).not.toContain(regA!.registrationId);
    expect(viewJson).not.toContain(secretJoinLink);

    // Guest B registers (fills 2/2) and checks status: zero Guest A PII or registrationId exposed.
    const regB = await groupSessionPublicRegister(rt, org.slug, et.slug, {
      sessionId: session.id,
      name: 'Guest B',
      email: 'guest-b@example.test',
    });
    expect(regB).not.toBeNull();
    const statusB = await groupSessionPublicStatus(rt, org.slug, et.slug, { sessionToken: regB!.token });
    expect(statusB).not.toBeNull();
    expect(statusB!.status).toBe('confirmed');
    expect(statusB!.locationText).toBe(secretJoinLink);
    expect(statusB!.remainingSeats).toBe(0);
    const statusJson = JSON.stringify(statusB);
    expect(statusJson).not.toContain(GUEST_NAME_CANARY);
    expect(statusJson).not.toContain(org.guestEmail);
    expect(statusJson).not.toContain(GUEST_PHONE_CANARY);
    expect(statusJson).not.toContain(GUEST_NOTE_CANARY);
    expect(statusJson).not.toContain(regA!.registrationId);

    // Guest C lands on waitlist -> private locationText is withheld on both register and status.
    const regC = await groupSessionPublicRegister(rt, org.slug, et.slug, {
      sessionId: session.id,
      name: 'Guest C',
      email: 'guest-c@example.test',
    });
    expect(regC!.status).toBe('waitlisted');
    expect(regC!.locationText).toBeNull();
    const statusC = await groupSessionPublicStatus(rt, org.slug, et.slug, { sessionToken: regC!.token });
    expect(statusC!.locationText).toBeNull();

    // Waitlist offer draft must never leak private locationText (join link/address) to waitlisted guests.
    const waitlistDraft = await draftGroupSessionWaitlistOffer(
      rt,
      groupSessionAi({}, new DraftBudget()),
      org.orgId,
      asUser(org.owner),
      { registrationId: regC!.registrationId, locale: 'vi' },
    );
    expect(waitlistDraft.subject).not.toContain(secretJoinLink);
    expect(waitlistDraft.body).not.toContain(secretJoinLink);

    // Invalid token returns null (opaque).
    const bogusToken = 'A'.repeat(43);
    expect(await groupSessionPublicStatus(rt, org.slug, et.slug, { sessionToken: bogusToken })).toBeNull();

    // Paid-deposit workshop: private locationText is withheld on register AND status while deposit is pending,
    // and revealed only after deposit is settled.
    const paidEt = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug: 'workshop-paid-link',
        title: 'Paid Online Workshop',
        description: null,
        durationMin: 60,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 60,
        horizonDays: 30,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: secretJoinLink,
        hostUserId: org.owner,
        maxAttendees: 3,
        waitlistEnabled: true,
        depositRequired: true,
        depositAmount: '200000',
        depositHoldMinutes: 30,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const paidSession = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: paidEt.id, startsAt, locationKind: 'video', locationText: secretJoinLink },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const paidReg = await groupSessionPublicRegister(rt, org.slug, paidEt.slug, {
      sessionId: paidSession.id,
      name: 'Unpaid Guest',
      email: 'unpaid@example.test',
    });
    expect(paidReg!.status).toBe('confirmed');
    expect(paidReg!.deposit?.status).toBe('pending');
    expect(paidReg!.locationText).toBeNull();
    const paidStatusBefore = await groupSessionPublicStatus(rt, org.slug, paidEt.slug, { sessionToken: paidReg!.token });
    expect(paidStatusBefore!.locationText).toBeNull();

    await rt.execute(
      'crm.group_session.mark_deposit_paid',
      { registrationId: paidReg!.registrationId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const paidStatusAfter = await groupSessionPublicStatus(rt, org.slug, paidEt.slug, { sessionToken: paidReg!.token });
    expect(paidStatusAfter!.locationText).toBe(secretJoinLink);

    // Guest B cancels via capability token -> releases 1 seat.
    const cancelledB = await groupSessionPublicCancel(rt, org.slug, et.slug, {
      sessionToken: regB!.token,
      action: 'cancel',
    });
    expect(cancelledB).not.toBeNull();
    expect(cancelledB!.status).toBe('cancelled');
    expect(cancelledB!.remainingSeats).toBe(1);
  });

  it('scrubs registration PII and revokes capability token on PDPL erasure, erases pending proposals, and cleans up on org_purge', async () => {
    const orgErase = await seedOrg('pdpl-erase');
    const orgSurvivor = await seedOrg('pdpl-survivor');

    const et = await createGroupEventType(orgErase.orgId, orgErase.owner, 'pdpl-class', 2, true);
    const startsAt = new Date(Date.now() + 96 * 3_600_000).toISOString();
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: et.id, startsAt, title: 'Workshop PDPL' },
      { actor: asUser(orgErase.owner), orgId: orgErase.orgId },
    );
    const reg = await groupSessionPublicRegister(rt, orgErase.slug, et.slug, {
      sessionId: session.id,
      name: `${GUEST_NAME_CANARY}-pdpl`,
      email: orgErase.guestEmail,
      phone: GUEST_PHONE_CANARY,
      note: GUEST_NOTE_CANARY,
    });
    expect(reg).not.toBeNull();

    // Also link registration to partyId, send a waitlist offer mail row for linked-party erasure coverage,
    // and create a survivor org session.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.group_session_registration SET party_id = $1::uuid WHERE org_id = $2::uuid AND id = $3::uuid`,
        [orgErase.partyId, orgErase.orgId, reg!.registrationId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by)
         VALUES
           ($1::uuid, $2::uuid, 'transactional', 'crm.group_session.send_waitlist_offer', $3::uuid, 'crm.group_session_waitlist_offer',
            $4, ludy_kernel.mail_address_hash($4), 'Linked party waitlist offer subject', '{"body":"Linked party secret body"}'::jsonb,
            '<' || $2::text || '@ludy.test>', 'queued', $5::uuid)`,
        [orgErase.orgId, randomUUID(), reg!.registrationId, orgErase.guestEmail, orgErase.owner],
      );
    });
    const etS = await createGroupEventType(orgSurvivor.orgId, orgSurvivor.owner, 'surv-class', 3, true);
    await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: etS.id, startsAt, title: 'Survivor Workshop' },
      { actor: asUser(orgSurvivor.owner), orgId: orgSurvivor.orgId },
    );

    // PDPL find locates the registration email/name/phone/note.
    const found = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: orgErase.guestEmail },
      { actor: asUser(orgErase.owner), orgId: orgErase.orgId },
    );
    expect(found.matches.some((m) => m.column === 'ludy_crm.group_session_registration.email')).toBe(true);

    // PDPL erase scrubs visitor_name, email, phone, note and revokes request_token_sha256.
    const erased = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: orgErase.guestEmail },
      { actor: asUser(orgErase.owner, true), orgId: orgErase.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.some((e) => e.column === 'ludy_crm.group_session_registration.visitor_name')).toBe(true);

    await admin(async (c) => {
      const row = await c.query<{
        visitor_name: string | null;
        email: string | null;
        phone: string | null;
        note: string | null;
        request_token_sha256: Buffer | null;
      }>(
        `SELECT visitor_name, email, phone, note, request_token_sha256
           FROM ludy_crm.group_session_registration
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgErase.orgId, reg!.registrationId],
      );
      expect(row.rows[0]?.visitor_name).toBeNull();
      expect(row.rows[0]?.email).toBeNull();
      expect(row.rows[0]?.phone).toBeNull();
      expect(row.rows[0]?.note).toBeNull();
      expect(row.rows[0]?.request_token_sha256).toBeNull();
      const linkedMail = await c.query<{ payload: unknown; subject: string | null; to_address: string | null }>(
        `SELECT payload, subject, to_address
           FROM ludy_kernel.mail_message
          WHERE org_id = $1::uuid AND source = 'crm.group_session.send_waitlist_offer' AND source_id = $2::uuid`,
        [orgErase.orgId, reg!.registrationId],
      );
      expect(linkedMail.rows[0]?.payload).toBeNull();
      expect(linkedMail.rows[0]?.subject).toBeNull();
      expect(linkedMail.rows[0]?.to_address).toBeNull();
    });

    // Revoked capability token no longer works on public status lookup.
    expect(await groupSessionPublicStatus(rt, orgErase.slug, et.slug, { sessionToken: reg!.token })).toBeNull();

    // Unlinked public waitlisted guest (party_id IS NULL, no matching party or booking) with a pending waitlist offer proposal:
    // PDPL erasure must scrub PII, cancel the waitlisted row so it cannot block open seats, AND invoke engage_proposal_erase_gone()
    // so the pending proposal payload becomes {"erased": true} and status becomes 'rejected'.
    const regFiller = await groupSessionPublicRegister(rt, orgErase.slug, et.slug, {
      sessionId: session.id,
      name: 'Seat Two Guest',
      email: 'seat-two@pdpl.test',
    });
    expect(regFiller?.status).toBe('confirmed');
    const unlinkedEmail = 'unlinked-waitlist@pdpl.test';
    const regWaitUnlinked = await groupSessionPublicRegister(rt, orgErase.slug, et.slug, {
      sessionId: session.id,
      name: 'Unlinked Waitlist Guest',
      email: unlinkedEmail,
    });
    expect(regWaitUnlinked?.status).toBe('waitlisted');

    const proposalId = randomUUID();
    const waitMailId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1::uuid, $2::uuid, 'crm.group_session_waitlist_offer_send', 'crm.group_session.send_waitlist_offer_approved', 'pending', 'Waitlist Offer', $3::jsonb, ARRAY[$4::uuid], '[]'::jsonb)`,
        [
          orgErase.orgId,
          proposalId,
          JSON.stringify({
            registrationId: regWaitUnlinked!.registrationId,
            subject: 'Private waitlist offer subject',
            body: 'Private waitlist offer body',
          }),
          orgErase.owner,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by)
         VALUES
           ($1::uuid, $2::uuid, 'transactional', 'crm.group_session.send_waitlist_offer', $3::uuid, 'crm.group_session_waitlist_offer',
            $4, ludy_kernel.mail_address_hash($4), 'Unlinked email offer subject', '{"body":"Unlinked email secret body"}'::jsonb,
            '<' || $2::text || '@ludy.test>', 'queued', $5::uuid)`,
        [orgErase.orgId, waitMailId, regWaitUnlinked!.registrationId, unlinkedEmail, orgErase.owner],
      );
    });

    await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: unlinkedEmail },
      { actor: asUser(orgErase.owner, true), orgId: orgErase.orgId, idempotencyKey: randomUUID() },
    );

    await admin(async (c) => {
      const waitRow = await c.query<{
        status: string;
        waitlist_position: number | null;
        cancel_reason: string | null;
        email: string | null;
        request_token_sha256: Buffer | null;
      }>(
        `SELECT status, waitlist_position, cancel_reason, email, request_token_sha256
           FROM ludy_crm.group_session_registration
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgErase.orgId, regWaitUnlinked!.registrationId],
      );
      expect(waitRow.rows[0]?.status).toBe('cancelled');
      expect(waitRow.rows[0]?.waitlist_position).toBeNull();
      expect(waitRow.rows[0]?.cancel_reason).toBe('erased');
      expect(waitRow.rows[0]?.email).toBeNull();
      expect(waitRow.rows[0]?.request_token_sha256).toBeNull();

      const propRow = await c.query<{ status: string; payload: unknown }>(
        `SELECT status, payload FROM ludy_kernel.proposal WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgErase.orgId, proposalId],
      );
      expect(propRow.rows[0]?.status).toBe('rejected');
      expect(propRow.rows[0]?.payload).toEqual({ erased: true });

      const mailRow = await c.query<{ payload: unknown; subject: string | null; to_address: string | null }>(
        `SELECT payload, subject, to_address FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgErase.orgId, waitMailId],
      );
      expect(mailRow.rows[0]?.payload).toBeNull();
      expect(mailRow.rows[0]?.subject).toBeNull();
      expect(mailRow.rows[0]?.to_address).toBeNull();
    });

    // Phone-based PDPL erasure must ALSO scrub waitlist-offer mail payload, subject, and to_address.
    const phoneOnlyGuestPhone = '0901234567';
    const phoneOnlyEmail = 'phone-erase-guest@pdpl.test';
    const regPhoneWait = await groupSessionPublicRegister(rt, orgErase.slug, et.slug, {
      sessionId: session.id,
      name: 'Phone Waitlist Guest',
      email: phoneOnlyEmail,
      phone: phoneOnlyGuestPhone,
    });
    expect(regPhoneWait?.status).toBe('waitlisted');
    const phoneMailId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_message
           (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by)
         VALUES
           ($1::uuid, $2::uuid, 'transactional', 'crm.group_session.send_waitlist_offer', $3::uuid, 'crm.group_session_waitlist_offer',
            $4, ludy_kernel.mail_address_hash($4), 'Phone erase offer subject', '{"body":"Phone erase secret body"}'::jsonb,
            '<' || $2::text || '@ludy.test>', 'queued', $5::uuid)`,
        [orgErase.orgId, phoneMailId, regPhoneWait!.registrationId, phoneOnlyEmail, orgErase.owner],
      );
    });
    await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: phoneOnlyGuestPhone },
      { actor: asUser(orgErase.owner, true), orgId: orgErase.orgId, idempotencyKey: randomUUID() },
    );
    await admin(async (c) => {
      const phoneMailRow = await c.query<{ payload: unknown; subject: string | null; to_address: string | null }>(
        `SELECT payload, subject, to_address FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgErase.orgId, phoneMailId],
      );
      expect(phoneMailRow.rows[0]?.payload).toBeNull();
      expect(phoneMailRow.rows[0]?.subject).toBeNull();
      expect(phoneMailRow.rows[0]?.to_address).toBeNull();
    });

    // Freeing a seat after erasing the waitlisted guests allows a new public guest to get a confirmed seat directly.
    await groupSessionPublicCancel(rt, orgErase.slug, et.slug, { sessionToken: regFiller!.token, action: 'cancel' });
    const regAfterErase = await groupSessionPublicRegister(rt, orgErase.slug, et.slug, {
      sessionId: session.id,
      name: 'Fresh Guest',
      email: 'fresh-guest@pdpl.test',
    });
    expect(regAfterErase?.status).toBe('confirmed');

    // org_purge deletes group_session_registration and group_session for purged org only.
    const dayMs = 86_400_000;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgErase.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          orgErase.orgId,
          new Date(Date.now() - 36 * dayMs),
          orgErase.owner,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await c.query('COMMIT');
    });
    const wClient = createDbClient({ connectionString: workerUrl }, dbIds);
    await wClient.connect();
    try {
      await wClient.query('BEGIN');
      await wClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgErase.orgId]);
      const r = await wClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_crm.group_session_registration']).toBe(5);
      expect(r.rows[0]?.counts.deleted['ludy_crm.group_session']).toBe(1);
      const rem = await wClient.query<{ gs: string; reg: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.group_session WHERE org_id = $1::uuid) AS gs,
                (SELECT count(*)::text FROM ludy_crm.group_session_registration WHERE org_id = $1::uuid) AS reg`,
        [orgErase.orgId],
      );
      expect(rem.rows[0]).toEqual({ gs: '0', reg: '0' });
      await wClient.query('ROLLBACK');
    } finally {
      await wClient.end();
    }

    await admin(async (c) => {
      const counts = await c.query<{ surv: string }>(
        `SELECT (SELECT count(*)::text FROM ludy_crm.group_session WHERE org_id = $1::uuid) AS surv`,
        [orgSurvivor.orgId],
      );
      expect(counts.rows[0]).toEqual({ surv: '1' });
    });
  });

  it('enforces zero-PII MCP/wake reads, AI kill-switches, R2 proposal-only waitlist offer, and fail-closed suppression', async () => {
    const org = await seedOrg('ai-mcp-r2');
    const et = await createGroupEventType(org.orgId, org.owner, 'ceramic-mcp', 1, true).catch(() => null);
    expect(et).toBeNull(); // waitlistEnabled=true requires maxAttendees > 1

    const groupEt = await createGroupEventType(org.orgId, org.owner, 'ceramic-mcp', 2, true);
    const startsAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const session = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      { eventTypeId: groupEt.id, startsAt, title: 'Workshop Gom', maxAttendees: 2, waitlistEnabled: true },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Fill 2 confirmed seats + 1 waitlisted attendee with PII canaries, then cancel 1 confirmed to create an opening.
    const r1 = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Confirmed One', email: 'c1@example.test' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: session.id, visitorName: 'Confirmed Two', email: 'c2@example.test' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const waitlisted = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      {
        sessionId: session.id,
        partyId: org.partyId,
        visitorName: GUEST_NAME_CANARY,
        email: org.guestEmail,
        phone: GUEST_PHONE_CANARY,
        note: GUEST_NOTE_CANARY,
        allowWaitlist: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(waitlisted.status).toBe('waitlisted');

    await rt.execute(
      'crm.group_session.cancel_registration',
      { registrationId: r1.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );

    // Insert company grant (owner) and member-bound grant (member).
    const companyGrantId = randomUUID();
    const memberGrantId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, 'dy-client', 'Dy', 'dy.ludy.vn', ARRAY['ludy.read', 'ludy.engage.write'], 'og-co', now(), now() + interval '7 days', $3::uuid, 'company', NULL),
           ($1::uuid, $4::uuid, $5::uuid, 'mem-client', 'Mem', 'mem.ludy.vn', ARRAY['ludy.read'], 'og-mem', now(), now() + interval '7 days', $5::uuid, 'member', $5::uuid)`,
        [org.orgId, companyGrantId, org.owner, memberGrantId, org.member],
      );
    });

    const companyMcp: UserActor = {
      type: 'user',
      userId: org.owner,
      aal: 'aal1',
      mcp: { grantId: companyGrantId, clientId: 'dy-client', clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const memberMcp: UserActor = {
      type: 'user',
      userId: org.member,
      aal: 'aal1',
      mcp: { grantId: memberGrantId, clientId: 'mem-client', clientName: 'Mem', scopes: ['ludy.read'], kind: 'member' },
    };

    // Member-bound grant refused on both MCP read and wake read.
    await expect(
      rt.query('crm.mcp.group_sessions', {}, { actor: memberMcp, orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
    await expect(
      rt.query('crm.wake.group_sessions', {}, { actor: memberMcp, orgId: org.orgId }),
    ).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });

    // Company grant MCP read marks tainted: true and leaks zero attendee PII.
    const mcpRead = await rt.query<McpGroupSessionsResult>(
      'crm.mcp.group_sessions',
      {},
      { actor: companyMcp, orgId: org.orgId },
    );
    expect(mcpRead.tainted).toBe(true);
    expect(mcpRead.sessions).toHaveLength(1);
    expect(mcpRead.sessions[0]).toMatchObject({
      sessionId: session.id,
      remainingSeats: 1,
      waitlistCount: 1,
      nextWaitlistRegistrationId: waitlisted.id,
    });
    const mcpJson = JSON.stringify(mcpRead);
    expect(mcpJson).not.toContain(GUEST_NAME_CANARY);
    expect(mcpJson).not.toContain(org.guestEmail);
    expect(mcpJson).not.toContain(GUEST_PHONE_CANARY);
    expect(mcpJson).not.toContain(GUEST_NOTE_CANARY);

    // Company grant wake read returns opening with zero PII.
    const wakeRead = await rt.query<EngageWakeGroupSessions>(
      'crm.wake.group_sessions',
      {},
      { actor: companyMcp, orgId: org.orgId },
    );
    expect(wakeRead.openings).toHaveLength(1);
    expect(wakeRead.openings[0]).toMatchObject({
      sessionId: session.id,
      registrationId: waitlisted.id,
      partyId: org.partyId,
    });
    const wakeJson = JSON.stringify(wakeRead);
    expect(wakeJson).not.toContain(GUEST_NAME_CANARY);
    expect(wakeJson).not.toContain(org.guestEmail);
    expect(wakeJson).not.toContain(GUEST_PHONE_CANARY);
    expect(wakeJson).not.toContain(GUEST_NOTE_CANARY);

    // AI kill switches: conversation_setting.auto_draft = false, org switch, module crm switch, global ai switch.
    let dyCalls = 0;
    let uyCalls = 0;
    const fakeAi = groupSessionAi(
      {
        groupSessionWaitlistOfferWords: async () => {
          dyCalls += 1;
          return {
            kind: 'words',
            words: {
              lead: 'Chao ban, buoi hoc vua co 1 cho trong moi mo lai.',
              closing: 'Moi ban phan hoi som de giu cho nhe.',
            },
          };
        },
        draftWorkshopPromo: async () => {
          uyCalls += 1;
          return {
            kind: 'ok',
            draft: {
              headline: 'Con 1 cho cho Workshop Gom',
              body: 'Workshop Gom con 1/2 cho trong, dang ky ngay de giu cho.',
              ctaLabel: 'Dang ky ngay',
              tainted: true,
            },
          };
        },
      },
      new DraftBudget(),
    );

    // 1) Enabled -> calls Dy and Uy once each.
    const dyUsed = await draftGroupSessionWaitlistOffer(rt, fakeAi, org.orgId, asUser(org.owner), {
      registrationId: waitlisted.id,
      locale: 'vi',
    });
    expect(dyUsed.ai).toBe('used');
    expect(dyUsed.tainted).toBe(true);
    expect(dyUsed.body).toContain('1/2');
    const uyUsed = await draftGroupSessionPromo(rt, fakeAi, org.orgId, asUser(org.owner), {
      sessionId: session.id,
      channel: 'social',
      language: 'vi',
    });
    expect(uyUsed.ai).toBe('used');
    expect(uyUsed.tainted).toBe(true);
    expect(dyCalls).toBe(1);
    expect(uyCalls).toBe(1);

    // 2) conversation_setting.auto_draft = false -> AI off for both Dy and Uy.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
         VALUES ($1::uuid, false)
         ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
        [org.orgId],
      );
    });
    expect(
      (await draftGroupSessionWaitlistOffer(rt, fakeAi, org.orgId, asUser(org.owner), { registrationId: waitlisted.id })).ai,
    ).toBe('off');
    expect(
      (await draftGroupSessionPromo(rt, fakeAi, org.orgId, asUser(org.owner), { sessionId: session.id, channel: 'email' })).ai,
    ).toBe('off');
    expect(dyCalls).toBe(1);
    expect(uyCalls).toBe(1);

    // 3) Global 'ai' kill switch -> AI off for both Dy and Uy.
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1::uuid`, [org.orgId]);
      await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'test global ai switch', 'invariant')`);
    });
    try {
      expect(
        (await draftGroupSessionWaitlistOffer(rt, fakeAi, org.orgId, asUser(org.owner), { registrationId: waitlisted.id })).ai,
      ).toBe('off');
      expect(
        (await draftGroupSessionPromo(rt, fakeAi, org.orgId, asUser(org.owner), { sessionId: session.id, channel: 'social' })).ai,
      ).toBe('off');
      expect(dyCalls).toBe(1);
      expect(uyCalls).toBe(1);
    } finally {
      await admin(async (c) => {
        await c.query(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'release global ai switch', 'invariant')`);
      });
    }

    // R2 MCP proposal gate: calling ludy_crm_group_session_send_waitlist_offer stages pending proposal and sends 0 mails.
    const offerTool = toolsFor(rt, companyMcp, org.orgId, new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_crm_group_session_send_waitlist_offer',
    );
    expect(offerTool).toBeDefined();
    const staged = (await offerTool!.read({
      registrationId: waitlisted.id,
      subject: 'Con cho trong cho Workshop Gom',
      body: 'Buoi hoc vua co 1/2 cho trong. Moi ban xac nhan giu cho nhe.',
    })) as { proposalId: string; status: string };
    expect(staged.status).toBe('pending');

    await admin(async (c) => {
      const m = await c.query(
        `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND source = 'crm.group_session.send_waitlist_offer'`,
        [org.orgId],
      );
      expect(m.rows).toHaveLength(0);
    });

    // Four-eyes approval by admin with fresh MFA executes crm.group_session.send_waitlist_offer and queues 1 mail.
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
        `SELECT id, template_key FROM ludy_kernel.mail_message WHERE org_id = $1::uuid AND source = 'crm.group_session.send_waitlist_offer'`,
        [org.orgId],
      );
      expect(m.rows).toHaveLength(1);
      expect(m.rows[0]?.template_key).toBe('crm.group_session_waitlist_offer');
    });

    // Duplicate waitlist offer guard: re-sending to an attendee who already received an offer is rejected (409).
    await expect(
      rt.execute(
        'crm.group_session.send_waitlist_offer',
        { registrationId: waitlisted.id, subject: 'Offer again', body: 'Spot open' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_WAITLIST_ALREADY_OFFERED', status: 409 });

    // Wake sweep suppression outside `mcp_company` RLS: an unlinked (`party_id IS NULL`) waitlisted guest at #1
    // whose email is in `mail_suppression` MUST be skipped in favor of eligible waitlisted guest #2.
    const sessWake = await rt.execute<GroupSessionView>(
      'crm.group_session.create',
      {
        eventTypeId: groupEt.id,
        startsAt: new Date(Date.now() + 30 * 3_600_000).toISOString(),
        title: 'Workshop Wake Suppression',
        maxAttendees: 2,
        waitlistEnabled: true,
      },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const seatHolder = await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: sessWake.id, visitorName: 'Seat Holder 1', email: 'holder1@wake-supp.test' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    await rt.execute<GroupSessionRegistrationView>(
      'crm.group_session.register_staff',
      { sessionId: sessWake.id, visitorName: 'Seat Holder 2', email: 'holder2@wake-supp.test' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    const suppressedUnlinkedEmail = 'suppressed-unlinked@wake-supp.test';
    const wSuppressed = await groupSessionPublicRegister(rt, org.slug, groupEt.slug, {
      sessionId: sessWake.id,
      name: 'Suppressed Unlinked Guest',
      email: suppressedUnlinkedEmail,
    });
    const wEligible = await groupSessionPublicRegister(rt, org.slug, groupEt.slug, {
      sessionId: sessWake.id,
      name: 'Eligible Unlinked Guest',
      email: 'eligible-unlinked@wake-supp.test',
    });
    expect(wSuppressed?.status).toBe('waitlisted');
    expect(wEligible?.status).toBe('waitlisted');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1::uuid, ludy_kernel.mail_address_hash($2), 'all', 'manual')
         ON CONFLICT DO NOTHING`,
        [org.orgId, suppressedUnlinkedEmail],
      );
    });
    await rt.execute(
      'crm.group_session.cancel_registration',
      { registrationId: seatHolder.id },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    // Fail-closed suppression on direct send: suppressed waitlisted guest cannot receive a waitlist offer email (422).
    await expect(
      rt.execute(
        'crm.group_session.send_waitlist_offer',
        { registrationId: wSuppressed!.registrationId, subject: 'Offer spot', body: 'Spot open' },
        { actor: asUser(org.owner), orgId: org.orgId },
      ),
    ).rejects.toMatchObject({ code: 'GROUP_SESSION_EMAIL_SUPPRESSED', status: 422 });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.agent_grant_wake
           (org_id, grant_id, url, enabled, secret_sealed, secret_hint, schedule, created_by)
         VALUES
           ($1::uuid, $2::uuid, 'https://hooks.example.com/ludy', true, '{"keyId":"k1","envelope":"enc"}'::jsonb, 'whk_00000001', 'off', $3::uuid)
         ON CONFLICT (org_id, grant_id) DO UPDATE SET enabled = true, signals_checked_at = NULL`,
        [org.orgId, companyGrantId, org.owner],
      );
    });
    const workerPool = createDbPool({ connectionString: workerUrl }, dbIds);
    try {
      const workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS, mcpEntry: 'worker' });
      workerRt.register({ queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries], commands: [...kernelCommands, ...crmCommands] });
      const wakeItems = await engageWakeFeed(workerRt).read(
        { orgId: org.orgId, grantId: companyGrantId, userId: org.owner },
        {
          kind: 'company',
          scopes: ['ludy.read', 'ludy.engage.write'],
          appsOff: [],
          unansweredHours: 4,
          replyWindowHours: 3,
          quoteDays: 5,
        },
      );
      const openingItem = wakeItems.find(
        (it) => it.type === 'engage.session_waitlist_opening' && it.data.session_id === sessWake.id,
      );
      expect(openingItem?.data.registration_id).toBe(wEligible!.registrationId);
      expect(openingItem?.data.registration_id).not.toBe(wSuppressed!.registrationId);
    } finally {
      await workerPool.end();
    }
  });
});
