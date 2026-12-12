// SPDX-License-Identifier: AGPL-3.0-only
// Booking no-show status, 24h undo, Home line, rebook invite email, Dy wake + MCP write/proposal flow, and PDPL erasure (#8185):
// - AI-off person flow: Home (`crm.today`) surfaces `"Lịch hẹn vừa xong: khách có đến không?"` for confirmed bookings ended in the last 24h;
//   marking `no_show` (`crm.booking.mark_no_show`) works only on ended confirmed bookings (refuses future and cancelled bookings), hides the Home line,
//   and undoes within 24 hours (refuses after 24 hours with `BOOKING_NO_SHOW_UNDO_EXPIRED`).
// - Rebook invite (`crm.booking.rebook_invite`): queues at most ONE email (`source = 'crm.booking.rebook_invite'`) for `no_show` or `cancelled` bookings
//   with Ludy's fixed template, the active event type's public booking link, and an optional short note (no `.ics`, no manage token); refuses confirmed
//   bookings, duplicate invites, inactive event types, suppressed addresses (`ludy_kernel.mail_suppression` scopes `'all'` and `'marketing'`), and
//   unsubscribed Email subscriptions (`ludy_email.subscription` `status = 'unsubscribed'`) fail-closed.
// - Agent-first MCP-only end-to-end flow: `crm.mcp.bookings` (`ludy_bookings_list`) exposes `no_show`, `noShowAt`, `rebookInvitedAt`;
//   `crm.mcp.booking_mark_no_show` and `crm.mcp.booking_link_deal` execute as R1 direct writes under `ludy.engage.write`;
//   wake sweep emits one `engage.booking_no_show` (`{ booking_id, event_type_id, on }`, zero PII) per no-show booking;
//   `crm.booking.rebook_invite_approved` proposes the invite and sends one email only after MFA human approval;
//   PDPL erasure (`kernel.personal_data.erase`) sweeps `crm.booking.rebook_invite_approved` proposals via `ludy_kernel.engage_proposal_erase_gone()`.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, EngageWakeCrm, EventType, PipelineStage, TodayItem } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type McpBookings } from '@ludy/mod-crm';
import { renderBookingMail } from '../src/booking-mail.ts';
import { engageWakeFeed } from '../src/mcp-wake-engage.ts';
import { makeWakeSecret } from '../src/mcp-wake-setup.ts';
import { runWakeSweep } from '../src/mcp-wake-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SCOPES = ['ludy.read', 'ludy.engage.write'];
const HOUR_MS = 3_600_000;

suite('booking no-show status, Home line, rebook invite, and Dy MCP flow (#8185)', () => {
  const dbName = `ludy_test_booking_no_show_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let rt: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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
  const rows = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params).then((r) => r.rows));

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
    const appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 6 });
    pools.push(workerPool);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function setupOrg() {
    const suffix = randomUUID().slice(0, 8);
    const owner = await upsertIdentity(workerDb, { issuer: 'noshow-test', subject: `owner-${suffix}`, email: `owner-${suffix}@noshow.test`, name: 'Chủ Shop' });
    const adminUser = await upsertIdentity(workerDb, { issuer: 'noshow-test', subject: `admin-${suffix}`, email: `admin-${suffix}@noshow.test`, name: 'Quản trị' });
    const member = await upsertIdentity(workerDb, { issuer: 'noshow-test', subject: `member-${suffix}`, email: `member-${suffix}@noshow.test`, name: 'Nhân viên' });
    const viewer = await upsertIdentity(workerDb, { issuer: 'noshow-test', subject: `viewer-${suffix}`, email: `viewer-${suffix}@noshow.test`, name: 'Người xem' });
    const { orgId } = await createOrg(rt, asUser(owner), `Shop ${suffix}`);
    const slug = (await rows<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))[0]!.slug;
    await rows(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, adminUser, member, viewer],
    );
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });
    const eventType = await rt.execute<EventType>(
      'crm.event_type.create',
      {
        slug: `tu-van-${suffix}`,
        title: 'Tư vấn 30 phút',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 30,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: 'https://meet.example.test/tu-van',
        hostUserId: owner,
      },
      { actor: asUser(owner), orgId },
    );

    const createParty = async (name: string, email: string) =>
      (
        await rows<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, source_trust) VALUES ($1, 'person', $2, $3, 'user') RETURNING id`,
          [orgId, name, email],
        )
      )[0]!.id;

    const addBooking = async (opts: {
      hostUserId?: string;
      eventTypeId?: string;
      endsOffsetHours: number;
      status?: 'confirmed' | 'cancelled';
      partyId?: string | null;
      email?: string | null;
      visitorName?: string;
    }) => {
      const bookingId = randomUUID();
      const calEventId = randomUUID();
      const host = opts.hostUserId ?? owner;
      const status = opts.status ?? 'confirmed';
      const endsAt = new Date(Date.now() + opts.endsOffsetHours * HOUR_MS);
      const startsAt = new Date(endsAt.getTime() - 30 * 60_000);
      const cancelledAt = status === 'cancelled' ? new Date(endsAt.getTime() - HOUR_MS) : null;
      await rows(
        `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, title, starts_at, ends_at, time_zone, kind, status, cancelled_at, created_by)
         VALUES ($1, $2, $3, 'Tư vấn 30 phút', $4, $5, 'Asia/Ho_Chi_Minh', 'booking', $6, $7, $3)`,
        [orgId, calEventId, host, startsAt, endsAt, status === 'cancelled' ? 'cancelled' : 'active', cancelledAt],
      );
      await rows(
        `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, starts_at, ends_at, status, cancelled_at, visitor_name, email, time_zone, party_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Asia/Ho_Chi_Minh', $11)`,
        [
          orgId,
          bookingId,
          opts.eventTypeId ?? eventType.id,
          calEventId,
          startsAt,
          endsAt,
          status,
          cancelledAt,
          opts.visitorName ?? 'Nguyễn Văn Khách',
          opts.email === undefined ? `guest-${bookingId.slice(0, 8)}@noshow.test` : opts.email,
          opts.partyId ?? null,
        ],
      );
      return { bookingId, startsAt, endsAt };
    };

    const makeGrant = async () => {
      const grantId = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind)
         VALUES ($1, $2, $3, $4, 'Dy', 'client.example.com', $5::text[], $6, now(), now() + interval '30 days', $3, 'company')`,
        [orgId, grantId, owner, `client-${grantId}`, SCOPES, `oauth-${grantId}`],
      );
      const sealed = vault.seal(makeWakeSecret());
      await rows(
        `INSERT INTO ludy_kernel.credential (org_id, provider, ref, sealed, key_version, created_by)
         VALUES ($1, 'mcp_wake', $2, $3, $4, $5)`,
        [orgId, grantId, sealed.ciphertext, sealed.keyVersion, owner],
      );
      await rows(
        `INSERT INTO ludy_kernel.agent_grant_wake (org_id, grant_id, webhook_url, active, next_due_at, created_by)
         VALUES ($1, $2, 'https://wake.example.test/hook', true, now() - interval '1 minute', $3)`,
        [orgId, grantId, owner],
      );
      const actor: UserActor = {
        type: 'user',
        userId: owner,
        aal: 'aal1',
        mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: SCOPES, kind: 'company' },
      };
      return { grantId, actor };
    };

    return { orgId, slug, owner, adminUser, member, viewer, eventType, createParty, addBooking, makeGrant };
  }

  it('supports person mark/undo no-show, Home prompt, single rebook invite email with fixed template, and fail-closed suppression/unsubscribe guards', async () => {
    const o = await setupOrg();
    const partyOk = await o.createParty('Trần Thị Lan', 'lan@noshow.test');
    const ended = await o.addBooking({ endsOffsetHours: -2, partyId: partyOk, email: 'lan@noshow.test', visitorName: 'Trần Thị Lan' });
    const future = await o.addBooking({ endsOffsetHours: 3, email: 'future@noshow.test' });
    const cancelled = await o.addBooking({ endsOffsetHours: -3, status: 'cancelled', email: 'cancelled@noshow.test', visitorName: 'Phạm Văn Hủy' });
    const oldEnded = await o.addBooking({ endsOffsetHours: -30, email: 'old@noshow.test' });

    // 1. Home (`crm.today`) shows the 24h ended booking prompt for the host only (not member/viewer).
    const homeOwner = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(homeOwner.find((i) => i.id === 'bookings-ended-no-show-check')).toMatchObject({
      kind: 'flag',
      app: 'crm',
      count: 1,
      severity: 'info',
      title: { key: 'crm.bookingEndedNoShowCheck' },
      href: '/bookings?period=past',
    });
    expect((await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.member), orgId: o.orgId })).some((i) => i.id === 'bookings-ended-no-show-check')).toBe(false);
    expect((await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.viewer), orgId: o.orgId })).some((i) => i.id === 'bookings-ended-no-show-check')).toBe(false);

    // 2. Refuses marking future or cancelled bookings as no_show.
    await expect(
      rt.execute('crm.booking.mark_no_show', { bookingId: future.bookingId, noShow: true }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_ENDED', status: 409 });
    await expect(
      rt.execute('crm.booking.mark_no_show', { bookingId: cancelled.bookingId, noShow: true }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_CHANGEABLE', status: 409 });

    // 3. Marks ended confirmed booking as no_show; Home line clears; undo within 24h restores confirmed.
    const marked = await rt.execute<{ bookingId: string; status: string; noShowAt: string | null }>(
      'crm.booking.mark_no_show',
      { bookingId: ended.bookingId, noShow: true },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(marked).toMatchObject({ bookingId: ended.bookingId, status: 'no_show' });
    expect(marked.noShowAt).not.toBeNull();
    const homeAfterMark = await rt.query<TodayItem[]>('crm.today', {}, { actor: asUser(o.owner), orgId: o.orgId });
    expect(homeAfterMark.some((i) => i.id === 'bookings-ended-no-show-check')).toBe(false);

    const undone = await rt.execute<{ bookingId: string; status: string; noShowAt: string | null }>(
      'crm.booking.mark_no_show',
      { bookingId: ended.bookingId, noShow: false },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(undone).toEqual({ bookingId: ended.bookingId, status: 'confirmed', noShowAt: null });

    // Mark again, then test undo expiry (>24h) on oldEnded.
    await rt.execute('crm.booking.mark_no_show', { bookingId: ended.bookingId, noShow: true }, { actor: asUser(o.owner), orgId: o.orgId });
    await rt.execute('crm.booking.mark_no_show', { bookingId: oldEnded.bookingId, noShow: true }, { actor: asUser(o.owner), orgId: o.orgId });
    await rows(`UPDATE ludy_crm.booking SET no_show_at = now() - interval '25 hours' WHERE org_id = $1 AND id = $2`, [o.orgId, oldEnded.bookingId]);
    await expect(
      rt.execute('crm.booking.mark_no_show', { bookingId: oldEnded.bookingId, noShow: false }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_NO_SHOW_UNDO_EXPIRED', status: 409 });

    // 4. Rebook invite refused on confirmed booking; succeeds ONCE on no_show and ONCE on cancelled.
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: future.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_REBOOK_NOT_ELIGIBLE', status: 409 });

    const invitedNoShow = await rt.execute<{ bookingId: string; mailId: string; rebookInvitedAt: string }>(
      'crm.booking.rebook_invite',
      { bookingId: ended.bookingId, note: 'Rất tiếc hôm nay chưa gặp được chị, mời chọn giờ mới nhé.' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(invitedNoShow.bookingId).toBe(ended.bookingId);
    expect(invitedNoShow.mailId).toBeTruthy();

    // Duplicate rebook invite is refused.
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: ended.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_REBOOK_ALREADY_SENT', status: 409 });

    // Render queued rebook invite mail via booking-mail template: fixed template + public link + note, NO .ics, NO manage link.
    const mailRow = (
      await rows<{ subject: string; payload: Record<string, unknown>; source: string; status: string }>(
        `SELECT subject, payload, source, status FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2`,
        [o.orgId, invitedNoShow.mailId],
      )
    )[0]!;
    expect(mailRow.source).toBe('crm.booking.rebook_invite');
    expect(mailRow.status).toBe('queued');
    const rendered = await renderBookingMail({
      to: 'lan@noshow.test',
      subject: mailRow.subject,
      payload: mailRow.payload,
      publicUrl: 'https://app.ludy.test',
      brand: 'Ludy',
      execute: <T>(command: string, input: unknown) => worker.execute<T>(command, input, { actor: { type: 'system', component: 'mail-worker' }, orgId: o.orgId }),
    });
    expect(rendered).not.toBeNull();
    expect(rendered?.text).toContain(`https://app.ludy.test/-/b/${o.slug}/${o.eventType.slug}`);
    expect(rendered?.text).toContain('Rất tiếc hôm nay chưa gặp được chị, mời chọn giờ mới nhé.');
    expect(rendered?.text).not.toContain('#m=');
    expect(rendered?.attachments).toBeUndefined();

    // Rebook invite also works after a cancellation.
    const invitedCancelled = await rt.execute<{ bookingId: string; mailId: string }>(
      'crm.booking.rebook_invite',
      { bookingId: cancelled.bookingId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    expect(invitedCancelled.bookingId).toBe(cancelled.bookingId);

    // 5. Fail-closed suppression & unsubscribe checks.
    const suppressedAll = await o.addBooking({ endsOffsetHours: -2, status: 'cancelled', email: 'sup-all@noshow.test' });
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('sup-all@noshow.test'), 'all', 'hard_bounce')`,
      [o.orgId],
    );
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: suppressedAll.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_EMAIL_SUPPRESSED', status: 422 });

    const suppressedMkt = await o.addBooking({ endsOffsetHours: -2, status: 'cancelled', email: 'sup-mkt@noshow.test' });
    await rows(
      `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
       VALUES ($1, ludy_kernel.mail_address_hash('sup-mkt@noshow.test'), 'marketing', 'unsubscribe_marketing')`,
      [o.orgId],
    );
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: suppressedMkt.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_EMAIL_SUPPRESSED', status: 422 });

    const pUnsub = await o.createParty('Khách hủy đăng ký', 'unsub-email@noshow.test');
    const cpId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm) VALUES ($1, $2, 'email', 'unsub-email@noshow.test') RETURNING id`,
        [o.orgId, pUnsub],
      )
    )[0]!.id;
    const topicId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_email.topic (org_id, name, preference_text, is_default) VALUES ($1, 'Updates', 'Product updates', true) RETURNING id`,
        [o.orgId],
      )
    )[0]!.id;
    const consentEventId = (
      await rows<{ id: string }>(
        `INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence)
         VALUES ($1, $2, $3, 'opt_out', 'api', 'unsubscribe:one_click', '{}'::jsonb) RETURNING id`,
        [o.orgId, cpId, topicId],
      )
    )[0]!.id;
    await rows(
      `INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id) VALUES ($1, $2, $3, 'unsubscribed', $4)`,
      [o.orgId, cpId, topicId, consentEventId],
    );
    const unsubBooking = await o.addBooking({ endsOffsetHours: -2, status: 'cancelled', partyId: pUnsub, email: 'unsub-email@noshow.test' });
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: unsubBooking.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_EMAIL_SUPPRESSED', status: 422 });

    // 6. Inactive event type refuses rebook invite.
    const inactiveBooking = await o.addBooking({ endsOffsetHours: -2, status: 'cancelled', email: 'inactive-et@noshow.test' });
    await rt.execute('crm.event_type.set_active', { id: o.eventType.id, active: false }, { actor: asUser(o.owner), orgId: o.orgId });
    await expect(
      rt.execute('crm.booking.rebook_invite', { bookingId: inactiveBooking.bookingId }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_EVENT_TYPE_INACTIVE', status: 409 });
  }, 60_000);

  it('completes Dy end-to-end MCP-only flow (mark no-show, link deal, engage.booking_no_show wake, rebook proposal -> human approve) and sweeps proposals on PDPL erasure', async () => {
    const o = await setupOrg();
    const { grantId, actor: dy } = await o.makeGrant();
    const party = await o.createParty('Lê Minh Khang', 'khang@noshow.test');
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: party, title: 'Tư vấn gói năm', amount: '12000000', expectedClose: '2026-12-31' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const b1 = await o.addBooking({ endsOffsetHours: -2, partyId: party, email: 'khang@noshow.test', visitorName: 'Lê Minh Khang' });
    const bErase = await o.addBooking({ endsOffsetHours: -3, status: 'cancelled', partyId: null, email: 'erase-me@noshow.test', visitorName: 'Khách cần xóa' });

    // 1. Dy marks ended booking no_show and links it to the deal via R1 direct write twins.
    const marked = await rt.execute<{ bookingId: string; status: string; noShowAt: string | null }>(
      'crm.mcp.booking_mark_no_show',
      { bookingId: b1.bookingId, noShow: true },
      { actor: dy, orgId: o.orgId },
    );
    expect(marked).toMatchObject({ bookingId: b1.bookingId, status: 'no_show' });
    expect(marked.noShowAt).not.toBeNull();

    const linked = await rt.execute<{ bookingId: string; dealId: string | null }>(
      'crm.mcp.booking_link_deal',
      { bookingId: b1.bookingId, dealId: deal.id },
      { actor: dy, orgId: o.orgId },
    );
    expect(linked).toEqual({ bookingId: b1.bookingId, dealId: deal.id });

    // 2. Dy lists past bookings via `crm.mcp.bookings` and sees `no_show`, `noShowAt`, `rebookInvitedAt: null`, and linked deal.
    const listed = await rt.query<McpBookings>('crm.mcp.bookings', { period: 'past', limit: 25 }, { actor: dy, orgId: o.orgId });
    const found = listed.bookings.find((b) => b.id === b1.bookingId);
    expect(found).toMatchObject({
      id: b1.bookingId,
      status: 'no_show',
      rebookInvitedAt: null,
      deal: { id: deal.id },
    });
    expect(found?.noShowAt).not.toBeNull();

    // 3. `crm.wake.facts` exposes `bookingsNoShow` (ids + date only) and wake sweep emits ONE `engage.booking_no_show` wake.
    const facts = await worker.query<EngageWakeCrm>('crm.wake.facts', {}, { actor: dy, orgId: o.orgId });
    expect(facts.bookingsNoShow).toHaveLength(1);
    expect(facts.bookingsNoShow[0]).toMatchObject({ bookingId: b1.bookingId, eventTypeId: o.eventType.id });

    const sent: string[] = [];
    await runWakeSweep({
      runtime: worker,
      workerDb,
      send: async (req) => {
        sent.push(req.id);
      },
      feeds: [engageWakeFeed(worker)],
      vault,
    });
    const deliveries = await rows<{ type: string; body: { data: Record<string, string> } }>(
      `SELECT type, body FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.booking_no_show'`,
      [o.orgId, grantId],
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.body.data).toEqual({
      booking_id: b1.bookingId,
      event_type_id: o.eventType.id,
      on: facts.bookingsNoShow[0]!.on,
    });
    expect(JSON.stringify(deliveries[0]?.body)).not.toContain('khang@noshow.test');
    expect(JSON.stringify(deliveries[0]?.body)).not.toContain('Lê Minh Khang');

    // Second sweep does not duplicate the wake for the same booking.
    await rows(`UPDATE ludy_kernel.agent_grant_wake SET next_due_at = now() - interval '1 minute' WHERE org_id = $1 AND grant_id = $2`, [o.orgId, grantId]);
    await runWakeSweep({
      runtime: worker,
      workerDb,
      send: async (req) => {
        sent.push(req.id);
      },
      feeds: [engageWakeFeed(worker)],
      vault,
    });
    const deliveriesAfter = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.agent_wake_delivery WHERE org_id = $1 AND grant_id = $2 AND type = 'engage.booking_no_show'`,
      [o.orgId, grantId],
    );
    expect(deliveriesAfter).toHaveLength(1);

    // 4. Dy proposes `crm.booking.rebook_invite_approved` -> waits pending -> admin approves (four-eyes + MFA) -> queues ONE mail.
    const proposal = await rt.execute<{ proposalId: string; status: string }>(
      'crm.booking.rebook_invite_approved',
      { payload: { bookingId: b1.bookingId, note: 'Mời anh Khang đặt lại khung giờ mới ạ.' } },
      { actor: dy, orgId: o.orgId },
    );
    expect(proposal.status).toBe('pending');
    const mailsBefore = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'crm.booking.rebook_invite' AND source_id = $2`,
      [o.orgId, b1.bookingId],
    );
    expect(mailsBefore).toHaveLength(0);

    const propRow = (
      await rows<{ revision: number }>(`SELECT revision FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [o.orgId, proposal.proposalId])
    )[0];
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposal.proposalId, revision: propRow?.revision ?? 1 },
      { actor: asMfa(o.adminUser), orgId: o.orgId },
    );
    const mailsAfter = await rows<{ id: string }>(
      `SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'crm.booking.rebook_invite' AND source_id = $2`,
      [o.orgId, b1.bookingId],
    );
    expect(mailsAfter).toHaveLength(1);

    // 5. PDPL erasure of an unlinked booking sweeps pending `crm.booking.rebook_invite_approved` proposal (blanking note).
    const eraseProp = await rt.execute<{ proposalId: string; status: string }>(
      'crm.booking.rebook_invite_approved',
      { payload: { bookingId: bErase.bookingId, note: 'Ghi chú cá nhân cần xóa sạch' } },
      { actor: dy, orgId: o.orgId },
    );
    expect(eraseProp.status).toBe('pending');
    await rt.execute(
      'kernel.personal_data.erase',
      { value: 'erase-me@noshow.test' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const swept = (
      await rows<{ status: string; payload: Record<string, unknown>; decision_note: string | null }>(
        `SELECT status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
        [o.orgId, eraseProp.proposalId],
      )
    )[0]!;
    expect(swept).toEqual({
      status: 'rejected',
      payload: { erased: true },
      decision_note: 'booking erased',
    });
  }, 60_000);
});
