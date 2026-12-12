// SPDX-License-Identifier: AGPL-3.0-only
// The CRM twins an AI coworker asks with (epic #3857, E4, issue #3863; ADR-0051 decision 10): sending a quote and moving or cancelling a booking. For each: the call leaves one pending, tainted proposal and
// changes nothing; a rejection changes nothing, ever; an approval runs the original command once, as the approver, with every check it has (a quote edited since is stale, a booking time that is taken or a booking
// that is no longer changeable) judged then and leaving the proposal pending when it refuses. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrg, upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday, zonedDate, zonedInstant, type Deal, type EventType, type PipelineStage, type Quote } from '@ludy/kernel-contract';
import type { UserActor } from '@ludy/kernel-runtime';
import { bookingRequest } from '../src/booking-page.ts';
import { ADMIN, ENGAGE_SCOPE, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;

// A day at least three days ahead that is not a Vietnamese public holiday, in Vietnam time.
function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();
const item = (over: Record<string, unknown> = {}) => ({ kind: 'item' as const, description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });

suite('the CRM proposal twins (#3863)', () => {
  let h: Harness;
  let slug = '';
  let eventTypeId = '';
  let partyId = '';
  let dealId = '';
  const day = bookableDay();
  beforeAll(async () => {
    h = await startHarness('engage_crm');
    slug = (await h.q<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [h.orgId])).rows[0]?.slug as string;
    // The owner hosts a 30-minute call, bookable all day every day in Vietnam time.
    await exec('kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) });
    eventTypeId = (
      await exec<EventType>('crm.event_type.create', {
        slug: 'tu-van',
        title: 'Tư vấn thuế',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: 'https://meet.example.test/x',
        hostUserId: h.owner,
      })
    ).id;
    partyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, tax_code, address) VALUES ($1, 'Công ty Khách', 'organization', 'khach@example.test', '0901234567', '0312345678', '12 Lê Lợi, Quận 1') RETURNING id", [h.orgId])).rows[0]?.id as string;
    await exec<PipelineStage[]>('crm.pipeline.setup', {});
    dealId = (await exec<Deal>('crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' })).id;
  }, 300_000);
  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });

  // A draft quote with one priced line, ready to send.
  async function readyQuote(): Promise<Quote> {
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    return exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
  }
  const quoteRow = async (quoteId: string) => (await h.q<{ status: string; version: number; sent_via: string | null }>('SELECT status, version, sent_via FROM ludy_crm.quote WHERE org_id = $1 AND id = $2', [h.orgId, quoteId])).rows[0];

  // A confirmed booking of the type at `minute` of the day: the visitor's request, then the worker's confirmation.
  let guests = 0;
  async function booking(minute: number) {
    guests += 1;
    await bookingRequest(h.runtime, slug, 'tu-van', { startsAt: at(day, minute), name: 'Nguyễn Văn Khách', email: `khach${guests}@example.test`, phone: '0901234567', note: 'Hỏi về thuế', timeZone: VN });
    const row = (await h.q<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND starts_at = $2', [h.orgId, at(day, minute)])).rows[0];
    const bookingId = row?.id as string;
    await h.system('test.crm.booking', 'crm.booking.confirm', { bookingId });
    return bookingId;
  }
  const bookingRow = async (bookingId: string) => {
    const row = (await h.q<{ status: string; starts_at: Date }>('SELECT status, starts_at FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [h.orgId, bookingId])).rows[0];
    return { status: row?.status, startsAt: row?.starts_at.toISOString() };
  };

  it('quote send: waits as a tainted proposal, the quote stays a draft until a person approves, then it is sent once; a quote edited since is refused as stale', async () => {
    const quote = await readyQuote();
    const { actor } = await h.grant();
    const payload = { quoteId: quote.id, version: quote.version, via: 'link' };
    const made = await h.propose(actor, 'crm.quote.send_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.quote.send_approved', kind: 'crm.quote_send', tainted: true, payload });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    // The original never ran: the quote is still a draft.
    expect(await h.ran('crm.quote.send')).toBe(0);
    expect(await quoteRow(quote.id)).toMatchObject({ status: 'draft', version: quote.version, sent_via: null });

    // Someone edits the quote while the proposal waits: the original's own version check refuses at the approval, the proposal stays pending, nothing is sent.
    const edited = await exec<Quote>('crm.quote.save', { quoteId: quote.id, version: quote.version, lines: [item({ quantity: '3' })] });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'STALE_VERSION' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.quote.send', made.proposalId)).toBe(0);
    expect(await quoteRow(quote.id)).toMatchObject({ status: 'draft', version: edited.version });

    // A proposal made on what stands now goes through once.
    const fresh = await h.propose(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: edited.version, via: 'link' });
    await h.approve(fresh.proposalId);
    expect((await h.proposal(fresh.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.quote.send', fresh.proposalId)).toBe(1);
    expect(await quoteRow(quote.id)).toMatchObject({ status: 'sent', sent_via: 'link' });
    // A second approval finds nothing to approve: no second send.
    await expect(h.approve(fresh.proposalId)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions('crm.quote.send', fresh.proposalId)).toBe(1);
    expect(await h.ran('crm.quote.send')).toBe(1);
  });

  it('quote send: a rejected proposal never sends, a key the original does not declare is refused, and a person cannot call the twin', async () => {
    const quote = await readyQuote();
    const { actor } = await h.grant();
    const made = await h.propose(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'link' });
    await h.reject(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('rejected');
    await expect(h.approve(made.proposalId)).rejects.toBeDefined();
    expect(await h.executions('crm.quote.send', made.proposalId)).toBe(0);
    expect(await quoteRow(quote.id)).toMatchObject({ status: 'draft', sent_via: null });

    await expect(h.propose(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'link', approvedBy: 'manager' })).rejects.toBeDefined();
    await expect(exec('crm.quote.send_approved', { payload: { quoteId: quote.id, version: quote.version, via: 'link' } })).rejects.toMatchObject({ status: 403 });
    expect(await quoteRow(quote.id)).toMatchObject({ status: 'draft' });
  });

  it('booking move: waits as a tainted proposal, the booking keeps its time until a person approves, then it moves once; a time taken meanwhile is refused', async () => {
    const id = await booking(540);
    const { actor } = await h.grant();
    const payload = { bookingId: id, startsAt: at(day, 720) };
    const made = await h.propose(actor, 'crm.booking.move_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.booking.move_approved', kind: 'crm.booking_move', tainted: true, payload });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    expect(await h.ran('crm.booking.move')).toBe(0);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 540) });

    // The new time is taken while it waits: the original's own check refuses at the approval, the proposal stays pending, the booking stays where it was.
    await exec('kernel.calendar.event.add', { startsAt: at(day, 720), endsAt: at(day, 750), timeZone: VN, title: 'Bận', kind: 'manual' });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'BOOKING_TIME_TAKEN' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.booking.move', made.proposalId)).toBe(0);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 540) });

    // A free time goes through once.
    const free = await h.propose(actor, 'crm.booking.move_approved', { bookingId: id, startsAt: at(day, 780) });
    await h.approve(free.proposalId);
    expect((await h.proposal(free.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.booking.move', free.proposalId)).toBe(1);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 780) });
    // A second approval finds nothing to approve: no second move.
    await expect(h.approve(free.proposalId)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions('crm.booking.move', free.proposalId)).toBe(1);
    expect(await h.ran('crm.booking.move')).toBe(1);
  });

  it('booking move: a rejected proposal never moves, a key the original does not declare is refused, and a person cannot call the twin', async () => {
    const id = await booking(840);
    const { actor } = await h.grant();
    const made = await h.propose(actor, 'crm.booking.move_approved', { bookingId: id, startsAt: at(day, 900) });
    await h.reject(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('rejected');
    await expect(h.approve(made.proposalId)).rejects.toBeDefined();
    expect(await h.executions('crm.booking.move', made.proposalId)).toBe(0);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 840) });

    await expect(h.propose(actor, 'crm.booking.move_approved', { bookingId: id, startsAt: at(day, 900), approvedBy: 'manager' })).rejects.toBeDefined();
    await expect(exec('crm.booking.move_approved', { payload: { bookingId: id, startsAt: at(day, 900) } })).rejects.toMatchObject({ status: 403 });
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 840) });
  });

  it('booking cancel: waits as a tainted proposal, the booking stays until a person approves, then it is cancelled once; a booking cancelled meanwhile is refused as not changeable', async () => {
    const id = await booking(960);
    const { actor } = await h.grant();
    const payload = { bookingId: id };
    const made = await h.propose(actor, 'crm.booking.cancel_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.booking.cancel_approved', kind: 'crm.booking_cancel', tainted: true, payload });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    expect(await h.ran('crm.booking.cancel')).toBe(0);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 960) });

    await h.approve(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.booking.cancel', made.proposalId)).toBe(1);
    expect(await bookingRow(id)).toEqual({ status: 'cancelled', startsAt: at(day, 960) });
    // A second approval finds nothing to approve: no second cancel.
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions('crm.booking.cancel', made.proposalId)).toBe(1);
    expect(await h.ran('crm.booking.cancel')).toBe(1);

    // A person cancels another booking while a proposal for it waits: the original's own check refuses at the approval, and the proposal stays pending with no run under it.
    const other = await booking(1020);
    const stale = await h.propose(actor, 'crm.booking.cancel_approved', { bookingId: other });
    await exec('crm.booking.cancel', { bookingId: other });
    await expect(h.approve(stale.proposalId)).rejects.toMatchObject({ code: 'BOOKING_NOT_CHANGEABLE' });
    expect((await h.proposal(stale.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.booking.cancel', stale.proposalId)).toBe(0);
  });

  it('booking cancel: a rejected proposal never cancels, a key the original does not declare is refused, and a person cannot call the twin', async () => {
    const id = await booking(1080);
    const { actor } = await h.grant();
    const made = await h.propose(actor, 'crm.booking.cancel_approved', { bookingId: id });
    await h.reject(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('rejected');
    await expect(h.approve(made.proposalId)).rejects.toBeDefined();
    expect(await h.executions('crm.booking.cancel', made.proposalId)).toBe(0);
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 1080) });

    await expect(h.propose(actor, 'crm.booking.cancel_approved', { bookingId: id, approvedBy: 'manager' })).rejects.toBeDefined();
    await expect(exec('crm.booking.cancel_approved', { payload: { bookingId: id } })).rejects.toMatchObject({ status: 403 });
    expect(await bookingRow(id)).toEqual({ status: 'confirmed', startsAt: at(day, 1080) });
  });

  it('booking create (#6576): waits as a tainted proposal, books the slot and queues confirmation mails once approved by owner/admin, and never on reject', async () => {
    const slot = at(day, 1140);
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const payload = { eventTypeId, partyId, startsAt: slot, note: 'Trao đổi thuế quý' };
    const made = await h.propose(actor, 'crm.booking.create_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.booking.create_approved', kind: 'crm.booking_create', tainted: true, payload });
    expect(await h.ran('crm.booking.create')).toBe(0);
    expect((await h.q<{ n: number }>('SELECT count(*)::int AS n FROM ludy_crm.booking WHERE org_id = $1 AND starts_at = $2', [h.orgId, slot])).rows[0]?.n).toBe(0);

    // Payload immutability: neither an MCP grant nor a person can edit an Engage proposal before approval.
    await expect(h.runtime.execute('kernel.proposal.edit', { id: made.proposalId, revision: 1, dueDate: '2026-12-31' }, { actor, orgId: h.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(exec('kernel.proposal.edit', { id: made.proposalId, revision: 1, dueDate: '2026-12-31' })).rejects.toMatchObject({ code: 'NOT_EDITABLE', status: 422 });

    // Admin (second eligible approver under four-eyes) approves: booking, calendar event, party activity, confirmation mails, and scheduled outbox event are written once.
    const adminUser = await upsertIdentity(h.db, { issuer: 'engage-crm', subject: `admin-${randomUUID()}`, email: `admin-${randomUUID().slice(0, 8)}@engage-crm.test`, name: 'Admin' });
    await h.q("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [h.orgId, adminUser]);
    const approved = (await h.approve(made.proposalId, adminUser)) as { bookingId: string; status: string; startsAt: string };
    expect(approved.status).toBe('confirmed');
    expect(approved.startsAt).toBe(slot);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.booking.create', made.proposalId)).toBe(1);

    const created = (await h.q<{ status: string; party_id: string; visitor_name: string; email: string; phone: string | null; note: string | null; calendar_event_id: string | null }>(
      'SELECT status, party_id, visitor_name, email, phone, note, calendar_event_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2',
      [h.orgId, approved.bookingId],
    )).rows[0];
    expect(created).toMatchObject({ status: 'confirmed', party_id: partyId, visitor_name: 'Công ty Khách', email: 'khach@example.test', phone: '0901234567', note: 'Trao đổi thuế quý' });
    expect(created?.calendar_event_id).toBeTruthy();

    const mails = (await h.q<{ recipient: string; to_address: string }>(
      "SELECT payload ->> 'recipient' AS recipient, to_address FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'crm.booking.confirmed' AND source_id = $2 ORDER BY payload ->> 'recipient'",
      [h.orgId, approved.bookingId],
    )).rows;
    expect(mails.map((m) => m.recipient)).toEqual(['visitor']);
    expect(mails[0]?.to_address).toBe('khach@example.test');

    const sched = (await h.q<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'crm.booking.scheduled' AND payload ->> 'booking_id' = $2", [h.orgId, approved.bookingId])).rows[0]?.n;
    expect(sched).toBe(1);
    const act = (await h.q<{ kind: string }>("SELECT kind FROM ludy_kernel.activity WHERE org_id = $1 AND record_type = 'kernel.party' AND record_id = $2 AND kind = 'crm.booking.confirmed'", [h.orgId, partyId])).rows;
    expect(act.length).toBeGreaterThanOrEqual(1);

    // Second approval fails: no double booking.
    await expect(h.approve(made.proposalId, adminUser)).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await h.executions('crm.booking.create', made.proposalId)).toBe(1);

    // Rejected proposal creates nothing; direct user call to the twin is 403; unknown key is rejected.
    const rejectedSlot = at(day, 1200);
    const toReject = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: rejectedSlot });
    await h.reject(toReject.proposalId, adminUser);
    expect((await h.proposal(toReject.proposalId)).status).toBe('rejected');
    expect((await h.q<{ n: number }>('SELECT count(*)::int AS n FROM ludy_crm.booking WHERE org_id = $1 AND starts_at = $2', [h.orgId, rejectedSlot])).rows[0]?.n).toBe(0);
    await expect(h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: rejectedSlot, approvedBy: 'owner' })).rejects.toBeDefined();
    await expect(exec('crm.booking.create_approved', { payload: { eventTypeId, partyId, startsAt: rejectedSlot } })).rejects.toMatchObject({ status: 403 });
  });

  it('booking create (#6576): refuses at approval when slot is taken meanwhile, event type is inactive, contact lacks email, cross-org ids, or proposal expired', async () => {
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const approver = await h.addOwner();

    // 1. Slot taken while waiting -> BOOKING_TIME_TAKEN, proposal remains pending.
    const takenSlot = at(day, 1260);
    const takenProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: takenSlot });
    await exec('kernel.calendar.event.add', { startsAt: takenSlot, endsAt: at(day, 1290), timeZone: VN, title: 'Bận', kind: 'manual' });
    await expect(h.approve(takenProp.proposalId, approver)).rejects.toMatchObject({ code: 'BOOKING_TIME_TAKEN', status: 409 });
    expect((await h.proposal(takenProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.booking.create', takenProp.proposalId)).toBe(0);

    // 2. Event type archived while waiting -> BOOKING_TIME_UNAVAILABLE even when the host's calendar is completely free at that slot; re-activating lets the same proposal succeed.
    const freeArchiveDay = bookableDay(4);
    const freeArchiveSlot = at(freeArchiveDay, 600);
    const archivedType = await exec<EventType>('crm.event_type.create', {
      slug: 'tam-dung',
      title: 'Tạm dừng',
      description: null,
      durationMin: 30,
      bufferBeforeMin: 0,
      bufferAfterMin: 0,
      minNoticeMin: 0,
      horizonDays: 60,
      dailyLimit: null,
      locationKind: 'phone',
      locationValue: null,
      hostUserId: h.owner,
    });
    const archivedProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId: archivedType.id, partyId, startsAt: freeArchiveSlot });
    await exec('crm.event_type.set_active', { eventTypeId: archivedType.id, active: false });
    await expect(h.approve(archivedProp.proposalId, approver)).rejects.toMatchObject({ code: 'BOOKING_TIME_UNAVAILABLE', status: 409 });
    expect((await h.proposal(archivedProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.booking.create', archivedProp.proposalId)).toBe(0);
    await exec('crm.event_type.set_active', { eventTypeId: archivedType.id, active: true });
    await expect(h.approve(archivedProp.proposalId, approver)).resolves.toMatchObject({ status: 'confirmed', startsAt: freeArchiveSlot });
    expect(await h.executions('crm.booking.create', archivedProp.proposalId)).toBe(1);

    // 3. Cross-org event type or cross-org contact -> refused (404).
    const foreignUser = await upsertIdentity(h.db, { issuer: 'engage-crm', subject: `foreign-${randomUUID()}`, email: `foreign-${randomUUID().slice(0, 8)}@engage-crm.test`, name: 'Foreign' });
    const foreignOrg = (await createOrg(h.runtime, h.person(foreignUser), 'Other org')).orgId;
    const foreignPartyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Khách B', 'person', 'b@example.test') RETURNING id", [foreignOrg])).rows[0]?.id as string;
    const foreignEventTypeId = (
      await h.runtime.execute<EventType>(
        'crm.event_type.create',
        { slug: 'khac', title: 'Loại B', description: null, durationMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, horizonDays: 60, dailyLimit: null, locationKind: 'phone', locationValue: null, hostUserId: foreignUser },
        { actor: h.person(foreignUser), orgId: foreignOrg },
      )
    ).id;
    const crossPartyProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId: foreignPartyId, startsAt: at(day, 1320) });
    await expect(h.approve(crossPartyProp.proposalId, approver)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    const crossTypeProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId: foreignEventTypeId, partyId, startsAt: at(day, 1320) });
    await expect(h.approve(crossTypeProp.proposalId, approver)).rejects.toMatchObject({ code: 'EVENT_TYPE_NOT_FOUND', status: 404 });

    // 4. Contact without email -> BOOKING_EMAIL_REQUIRED (422).
    const noEmailPartyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách chưa có email', 'person') RETURNING id", [h.orgId])).rows[0]?.id as string;
    const noEmailProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId: noEmailPartyId, startsAt: at(day, 1320) });
    await expect(h.approve(noEmailProp.proposalId, approver)).rejects.toMatchObject({ code: 'BOOKING_EMAIL_REQUIRED', status: 422 });

    // 4b. Contact whose email is suppressed (scope 'all') -> BOOKING_EMAIL_SUPPRESSED (422), proposal remains pending with 0 executions (#6604).
    const suppressedPartyId = (
      await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Khách chặn mail', 'person', 'suppressed-book@example.test') RETURNING id", [h.orgId])
    ).rows[0]?.id as string;
    await h.q(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) SELECT $1, ludy_kernel.mail_address_hash('suppressed-book@example.test'), 'all', 'hard_bounce'",
      [h.orgId],
    );
    const suppressedProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId: suppressedPartyId, startsAt: at(day, 1320) });
    await expect(h.approve(suppressedProp.proposalId, approver)).rejects.toMatchObject({ code: 'BOOKING_EMAIL_SUPPRESSED', status: 422 });
    expect((await h.proposal(suppressedProp.proposalId)).status).toBe('pending');
    expect(await h.executions('crm.booking.create', suppressedProp.proposalId)).toBe(0);

    // 5. Expired proposal -> PROPOSAL_EXPIRED (409).
    const expProp = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 1320) });
    await h.q("UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = $2", [h.orgId, expProp.proposalId]);
    await expect(h.approve(expProp.proposalId, approver)).rejects.toMatchObject({ code: 'PROPOSAL_EXPIRED', status: 409 });
  });

  it('booking create (#6576): refuses member-bound grants and enforces 20-per-grant pending proposal cap', async () => {
    const memberGrantId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.org', ARRAY['ludy.read', 'ludy.member.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
      [h.orgId, memberGrantId, h.owner, `client-${memberGrantId}`, `oauth-${memberGrantId}`],
    );
    const validMemberActor: UserActor = { type: 'user', userId: h.owner, aal: 'aal1', mcp: { grantId: memberGrantId, clientId: `client-${memberGrantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.member.read'], kind: 'member' } };
    await expect(h.propose(validMemberActor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 1380) })).rejects.toMatchObject({ status: 403 });
    const forgedMemberActor: UserActor = { type: 'user', userId: h.owner, aal: 'aal1', mcp: { grantId: memberGrantId, clientId: `client-${memberGrantId}`, clientName: 'Dy', scopes: ['ludy.read', ENGAGE_SCOPE], kind: 'member' } };
    await expect(h.propose(forgedMemberActor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 1380) })).rejects.toMatchObject({ status: 403 });

    // Fresh company grant hits the 20-pending-proposal cap on the 21st call.
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    for (let i = 0; i < 20; i++) {
      const res = await h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 1380) });
      expect(res.status).toBe('pending');
    }
    await expect(h.propose(actor, 'crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 1380) })).rejects.toMatchObject({ code: 'MCP_PROPOSAL_CAP', status: 409 });
  });

  it('booking create (#6576): refuses a viewer or a member who does not host the event type when called directly', async () => {
    const memberId = await upsertIdentity(h.db, { issuer: 'engage-crm', subject: `member-${randomUUID()}`, email: `member-${randomUUID().slice(0, 8)}@engage-crm.test`, name: 'Member' });
    await h.q("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [h.orgId, memberId]);
    const viewerId = await upsertIdentity(h.db, { issuer: 'engage-crm', subject: `viewer-${randomUUID()}`, email: `viewer-${randomUUID().slice(0, 8)}@engage-crm.test`, name: 'Viewer' });
    await h.q("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [h.orgId, viewerId]);

    await expect(
      h.runtime.execute('crm.booking.create', { eventTypeId, partyId, startsAt: at(day, 1410) }, { actor: h.person(memberId), orgId: h.orgId }),
    ).rejects.toMatchObject({ code: 'BOOKING_HOST_FORBIDDEN', status: 403 });
    await expect(
      h.runtime.execute('crm.booking.create', { eventTypeId, partyId, startsAt: at(day, 1410) }, { actor: h.person(viewerId), orgId: h.orgId }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('default booking type proposal (#8207): Dy proposes {}, Inbox shows resolved org title and link, approval creates an editable 30-min default type hosted by the approver, and rejects smuggled or direct calls', async () => {
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const approver = await h.addOwner();
    const tenantName = (await h.q<{ name: string }>('SELECT name FROM ludy_kernel.tenant WHERE org_id = $1', [h.orgId])).rows[0]?.name as string;

    // 1. Dy proposes {} (zero setup defaults): pending tainted proposal, zero rows created yet.
    const made = await h.propose(actor, 'crm.event_type.create_approved', {});
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.event_type.create_approved', kind: 'crm.event_type_create', tainted: true, payload: {} });
    expect(await h.executions('crm.event_type.create', made.proposalId)).toBe(0);

    // 2. Inbox view resolves title and public booking path from tenant defaults so approver sees exact target.
    const inboxView = await h.runtime.query<{ engage?: { about: Array<{ label: string; value: string }> } | null }>(
      'kernel.inbox.get',
      { id: made.proposalId },
      { actor: h.person(approver), orgId: h.orgId },
    );
    expect(inboxView.engage?.about).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: 'eventType', value: expect.stringContaining(tenantName) }),
        expect.objectContaining({ label: 'bookingLink', value: expect.stringContaining(`/-/b/${slug}/`) }),
      ]),
    );

    // 3. Direct call without proposal is forbidden; smuggled hostUserId or google_meet is refused at validation.
    await expect(exec('crm.event_type.create_approved', { payload: {} })).rejects.toMatchObject({ status: 403 });
    await expect(h.propose(actor, 'crm.event_type.create_approved', { hostUserId: h.owner })).rejects.toBeDefined();
    await expect(h.propose(actor, 'crm.event_type.create_approved', { locationKind: 'google_meet' })).rejects.toBeDefined();

    // 4. Approving creates the 30-minute default event type hosted by the approving admin/owner.
    const created = (await h.approve(made.proposalId, approver)) as EventType;
    expect(created).toMatchObject({
      durationMin: 30,
      minNoticeMin: 120,
      horizonDays: 30,
      locationKind: 'in_person',
      hostUserId: approver,
      assignment: 'single',
      coHostUserIds: [],
      active: true,
    });
    expect(created.title).toContain(tenantName);
    expect(await h.executions('crm.event_type.create', made.proposalId)).toBe(1);

    // 5. The created default type is editable later through crm.event_type.update.
    const edited = await h.runtime.execute<EventType>(
      'crm.event_type.update',
      {
        eventTypeId: created.id,
        slug: created.slug,
        title: 'Lịch hẹn đã chỉnh sửa',
        description: 'Gặp tại tiệm',
        durationMin: 45,
        bufferBeforeMin: 5,
        bufferAfterMin: 5,
        minNoticeMin: 180,
        horizonDays: 14,
        dailyLimit: 8,
        dueBackDays: null,
        locationKind: 'phone',
        locationValue: '0901234567',
        hostUserId: approver,
        assignment: 'single',
        coHostUserIds: [],
      },
      { actor: h.person(approver), orgId: h.orgId },
    );
    expect(edited).toMatchObject({ id: created.id, title: 'Lịch hẹn đã chỉnh sửa', durationMin: 45, locationKind: 'phone' });

    // 6. Proposing {} a second time picks a non-colliding `-2` slug automatically; explicit taken slug is refused at approval.
    const second = await h.propose(actor, 'crm.event_type.create_approved', {});
    const created2 = (await h.approve(second.proposalId, approver)) as EventType;
    expect(created2.slug).toBe(`${created.slug}-2`);

    const colliding = await h.propose(actor, 'crm.event_type.create_approved', { slug: created.slug });
    await expect(h.approve(colliding.proposalId, approver)).rejects.toMatchObject({ code: 'EVENT_TYPE_SLUG_TAKEN', status: 409 });
    expect((await h.proposal(colliding.proposalId)).status).toBe('pending');
  });
});
