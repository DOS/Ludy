// SPDX-License-Identifier: AGPL-3.0-only
// Dy's brief before a customer booking on PostgreSQL 17 (#6512, from #4995): the org turns it on (off by default); the worker's sweep then prepares each confirmed booking with a known contact that starts
// within 18 hours, once per start time, as one metered model call from the contact's deal facts (no customer message, email or phone reaches the model); with no model, no budget or refused words the booking
// is prepared with the facts alone; a contact nobody knows yet, a cancelled booking and a moved one are handled by their own rule. The host reads the facts live under their own rules (a member who may
// not read a conversation does not count it; a booking they do not host is not found) and Dy's stored words with them. Nothing is sent. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL;
// each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, InboxReader, metered, type AiMeter, type MeetingBriefGenerator } from '@ludy/agent';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday, zonedDate, zonedInstant, type BookingPrep, type BookingPrepSettings, type EventType, type PipelineStage } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { bookingRequest } from '../src/booking-page.ts';
import { systemMeter } from '../src/ai-meter.ts';
import { sweepBookingPrep, sweepBookingPrepEnded } from '../src/crm-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;
const SYSTEM = { type: 'system' as const, component: 'crm.deal_stale' };
const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };
const PRICE = { inputPerMTok: '3', outputPerMTok: '15' };
const WORDS = { summary: 'Khách đang quan tâm gói kế toán năm.', points: ['Hỏi khách đã xem báo giá chưa.', 'Xác nhận nhu cầu của khách.'] };

function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();

suite("Dy's brief before a customer booking on PostgreSQL (#6512)", () => {
  const dbName = `ludy_test_crm_booking_prep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries] });
  const person = (name: string) => upsertIdentity(createDb(appPool), { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@prep.test`, name: null });

  // The generator the reader asks (counted, so a test sees how often and what the model was told).
  function model(output: { summary: string; points: string[] } = WORDS) {
    const asked: Array<Parameters<MeetingBriefGenerator>[0]> = [];
    // The call goes through the AI budget meter's door, as the reader's default generator does (#2382): the meter counts its cost and refuses it before the model is asked when the budget is spent.
    const meetingBrief: MeetingBriefGenerator = (args) =>
      metered('crm.meeting_brief', async () => {
        asked.push(args);
        return { output, usage: { inputTokens: 5, outputTokens: 5 } };
      });
    return { asked, reader: new InboxReader(CONFIG, { meetingBrief }) };
  }

  // An org with an owner, a host who leads the type (a plain member with no direct-message permission), another member who hosts nothing and a viewer; a pipeline; one 30-minute type bookable all day.
  async function org() {
    const owner = await person('owner');
    const host = await person('host');
    const other = await person('other');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(app, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, host, other, viewer]),
    );
    const slug = (await rows<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))[0]?.slug as string;
    await app.execute('kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) }, { actor: asUser(host), orgId });
    await app.execute<EventType>(
      'crm.event_type.create',
      { slug: 'tu-van', title: 'Tư vấn thuế', description: null, durationMin: 30, bufferBeforeMin: 0, bufferAfterMin: 0, minNoticeMin: 0, horizonDays: 60, dailyLimit: null, locationKind: 'video', locationValue: 'https://meet.example.test/x', hostUserId: host },
      { actor: asUser(host), orgId },
    );
    const exec = <T>(user: string, command: string, input: unknown) => app.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) => app.query<T>(command, input, { actor: asUser(user), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const deal = (partyId: string, title = 'Gói kế toán năm') => exec<{ id: string }>(owner, 'crm.deal.create', { partyId, title, amount: '15000000', expectedClose: null });
    let n = 0;
    // A booking requested through the public page and confirmed by the worker (which makes the visitor's contact), then moved to start `hours` from now (the sweep prepares those within 18 hours).
    const book = async (hours = 6, emailOf?: string) => {
      const k = ++n;
      const email = emailOf ?? `khach${k}@example.test`;
      const day = bookableDay();
      const request = await bookingRequest(app, slug, 'tu-van', { startsAt: at(day, 540 + (k % 20) * 30), name: 'Nguyễn Văn Khách', email, phone: '0901234567', note: null, timeZone: VN });
      if (!request) throw new Error('no request');
      const id = (await rows<{ id: string }>("SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1", [orgId]))[0]!.id;
      expect(await worker.execute<{ status: string }>('crm.booking.confirm', { bookingId: id }, { actor: SYSTEM, orgId })).toMatchObject({ status: 'confirmed' });
      const shift = (h: number) =>
        rows("UPDATE ludy_crm.booking SET starts_at = now() + make_interval(mins => $3), ends_at = now() + make_interval(mins => $3 + 30) WHERE org_id = $1 AND id = $2", [orgId, id, Math.round(h * 60)]);
      await shift(hours);
      const partyId = (await rows<{ party_id: string }>('SELECT party_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [orgId, id]))[0]!.party_id;
      return { id, partyId, shift, email };
    };
    const enable = (enabled = true) => exec<BookingPrepSettings>(owner, 'crm.booking_prep.set_enabled', { enabled });
    const prep = (user: string, bookingId: string) => query<BookingPrep>(user, 'crm.booking.prep', { bookingId });
    const stored = async (bookingId: string) =>
      (await rows<{ prep_state: string | null; prep_summary: string | null; prep_points: string[] | null; prep_starts_at: string | null; starts_at: string }>('SELECT prep_state, prep_summary, prep_points, prep_starts_at::text, starts_at::text FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [orgId, bookingId]))[0]!;
    // One pass of the worker's sweep with the given reader and meter.
    const sweep = (reader: Pick<InboxReader, 'meetingBrief'> | null, meter: AiMeter | null = reader ? systemMeter(worker, { price: PRICE }) : null) => sweepBookingPrep({ runtime: worker, workerDb, reader, meter });
    // A comment on a page every member reads, and the customer's private mail (owners, admins and holders of the direct-message permission read it; the host does not), linked to the contact.
    const comment = async (partyId: string, text: string) => {
      const connectionId = randomUUID();
      await rows("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Trang Chính', $4)", [orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, owner]);
      const threadId = `t-${randomUUID().slice(0, 8)}`;
      await worker.execute('kernel.conversation.ingest', { connectionId, events: [{ kind: 'comment_thread', threadId, postId: 'post-1', messageId: `msg-${threadId}`, direction: 'in', contact: { id: 'cust-1', name: 'Khách thử' }, text, at: new Date().toISOString() }] }, { actor: SYSTEM, orgId });
      await rows('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND external_thread_id = $2', [orgId, threadId, partyId]);
    };
    const mail = async (partyId: string, text: string) => {
      const id = randomUUID();
      await worker.execute('kernel.conversation.email_ingest', { events: [{ kind: 'email', threadId: `<${id}@mau.test>`, messageId: `<${id}@mau.test>`, direction: 'in', contact: { id: 'khach@mau.test', name: 'Khách' }, text, at: new Date().toISOString(), verified: true }] }, { actor: SYSTEM, orgId });
      await rows('UPDATE ludy_kernel.conversation SET party_id = $2 WHERE org_id = $1 AND party_id IS NULL', [orgId, partyId]);
    };
    return { orgId, owner, host, other, viewer, exec, query, deal, book, enable, prep, stored, sweep, comment, mail };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);
    app = register(createDb(appPool));
    worker = register(workerDb);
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

  it('is off until an owner or an admin turns it on: nothing is prepared and the model is never asked', async () => {
    const o = await org();
    expect(await o.query<BookingPrepSettings>(o.host, 'crm.booking_prep.settings', {})).toEqual({ enabled: false });
    // Only an owner or an admin sets it; a member and a viewer cannot, and a viewer cannot read it either.
    await expect(o.exec(o.host, 'crm.booking_prep.set_enabled', { enabled: true })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(o.query(o.viewer, 'crm.booking_prep.settings', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const booking = await o.book();
    await o.deal(booking.partyId);
    const { asked, reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 0, prepared: 0 });
    expect(asked).toHaveLength(0);
    expect((await o.stored(booking.id)).prep_state).toBeNull();
    expect(await o.prep(o.host, booking.id)).toMatchObject({ state: 'off', summary: null, points: [] });
    // Turned on, it is read as on, and turned off again at any time.
    expect(await o.enable()).toEqual({ enabled: true });
    expect(await o.query<BookingPrepSettings>(o.host, 'crm.booking_prep.settings', {})).toEqual({ enabled: true });
    expect(await o.prep(o.host, booking.id)).toMatchObject({ state: 'waiting' });
    expect(await o.enable(false)).toEqual({ enabled: false });
    expect(await o.sweep(reader)).toEqual({ orgs: 0, prepared: 0 });
  });

  it("prepares a booking once with Dy's words from the deal facts alone, and charges the AI budget meter", async () => {
    const o = await org();
    await o.enable();
    const booking = await o.book();
    const deal = await o.deal(booking.partyId);
    // A private mail and a phone number the model must never see.
    await o.mail(booking.partyId, 'Tin riêng: bên chị chỉ có ngân sách nhỏ');
    // A store for another contact than the one the facts were read for (a merge during the model call) writes nothing.
    const startsIso = (await rows<{ s: string }>("SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS s FROM ludy_crm.booking WHERE org_id = $1 AND id = $2", [o.orgId, booking.id]))[0]!.s;
    expect(await worker.execute('crm.booking_prep.store', { bookingId: booking.id, startsAt: startsIso, partyId: randomUUID(), known: true, words: WORDS }, { actor: SYSTEM, orgId: o.orgId })).toEqual({ stored: false });
    expect((await o.stored(booking.id)).prep_state).toBeNull();
    const { asked, reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(asked).toHaveLength(1);
    const told = `${asked[0]?.system}\n${asked[0]?.prompt}`;
    expect(told).toContain('Gói kế toán năm');
    expect(told).not.toMatch(/khach\d*@example\.test|0901234567|ngân sách nhỏ/);
    // One metered call, counted under the CRM's brief feature.
    const ledger = await rows<{ feature: string | null; module: string | null }>("SELECT feature, module FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'ai_cost' ORDER BY created_at, id", [o.orgId]);
    expect(ledger).toEqual([{ feature: 'crm.meeting_brief', module: 'crm' }]);
    // Stored once, for this start time.
    const row = await o.stored(booking.id);
    expect(row).toMatchObject({ prep_state: 'ai', prep_summary: WORDS.summary, prep_points: WORDS.points });
    expect(row.prep_starts_at).not.toBeNull();
    // The host reads the words with the facts.
    expect(await o.prep(o.host, booking.id)).toMatchObject({
      bookingId: booking.id,
      state: 'ai',
      summary: WORDS.summary,
      points: WORDS.points,
      contact: { id: booking.partyId },
      openDeals: { count: 1, items: [{ id: deal.id, title: 'Gói kế toán năm', status: 'open', amount: '15000000' }] },
      quote: null,
    });
    // A second pass finds nothing due and asks nothing: idempotent.
    expect(await o.sweep(reader)).toEqual({ orgs: 0, prepared: 0 });
    expect(asked).toHaveLength(1);
    expect(await o.stored(booking.id)).toEqual(row);
    expect((await rows('SELECT 1 FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = $2', [o.orgId, 'ai_cost'])).length).toBe(1);
    // The audit row holds ids and a state, never Dy's words.
    const audits = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.booking_prep.store'", [o.orgId]);
    // Two runs of the store are audited: the refused one (another contact) and the real one.
    expect(audits).toHaveLength(2);
    expect(JSON.stringify(audits.map((a) => a.detail))).not.toContain('quan tâm');
  });

  it('prepares with the facts alone, once, when there is no model, no budget, or the words are refused; a contact with no open deal gets no call', async () => {
    const o = await org();
    await o.enable();
    // No model: the reader is null, so no call exists to make.
    const noModel = await o.book(5);
    await o.deal(noModel.partyId);
    expect(await o.sweep(null)).toEqual({ orgs: 1, prepared: 1 });
    expect(await o.stored(noModel.id)).toMatchObject({ prep_state: 'plain', prep_summary: null, prep_points: null });
    expect(await o.prep(o.host, noModel.id)).toMatchObject({ state: 'plain', summary: null, points: [], openDeals: { count: 1 } });
    // A later pass with a model does not ask again for a booking that is prepared.
    const later = model();
    expect(await o.sweep(later.reader)).toEqual({ orgs: 0, prepared: 0 });
    expect(later.asked).toHaveLength(0);

    // The budget is spent: the meter refuses, the model is not asked, the booking is prepared as facts.
    const spent = await o.book(6);
    await o.deal(spent.partyId);
    const refusing: AiMeter = { admit: async () => Promise.reject(new AiBudgetExhaustedError('org', null)), record: async () => {}, release: async () => {} };
    const budget = model();
    expect(await o.sweep(budget.reader, refusing)).toEqual({ orgs: 1, prepared: 1 });
    expect(budget.asked).toHaveLength(0);
    expect(await o.stored(spent.id)).toMatchObject({ prep_state: 'plain', prep_summary: null });

    // Words with a figure the facts do not hold are refused whole: the facts stand alone.
    const refused = await o.book(7);
    await o.deal(refused.partyId);
    const tampered = model({ summary: 'Giá trị 99.000.000 đồng.', points: ['Hỏi khách.', 'Chốt sớm.'] });
    expect(await o.sweep(tampered.reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(tampered.asked).toHaveLength(1);
    expect(await o.stored(refused.id)).toMatchObject({ prep_state: 'plain', prep_summary: null, prep_points: null });
  });

  it('marks a contact nobody knows yet as prepared without a call and shows nothing; a known one by another booking is prepared', async () => {
    const o = await org();
    await o.enable();
    const fresh = await o.book(5);
    const { asked, reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(asked).toHaveLength(0);
    expect(await o.stored(fresh.id)).toMatchObject({ prep_state: 'none', prep_summary: null });
    expect(await o.prep(o.host, fresh.id)).toMatchObject({ state: 'off', summary: null, openDeals: { count: 0, items: [] } });
    // The same email booked again on the public page without a deal link is marked party_unverified (#8197), so the prep sweep skips it until a member confirms the contact link.
    const again = await o.book(6, fresh.email);
    expect(again.partyId).toBe(fresh.partyId);
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 0 });
    expect(asked).toHaveLength(0);
    expect(await o.stored(again.id)).toMatchObject({ prep_state: null });
    expect(await o.prep(o.host, again.id)).toMatchObject({ state: 'off', pastBookings: { count: 0 } });
    // Once the host confirms the contact link, the second booking is prepared (facts alone, no deal to write about); the first booking is still upcoming, so it is not among the past ones.
    await o.exec(o.host, 'crm.booking.confirm_contact', { bookingId: again.id });
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(asked).toHaveLength(0);
    expect(await o.stored(again.id)).toMatchObject({ prep_state: 'plain' });
    // Stored as the facts alone, but this reader may read nothing in it (the first booking is still upcoming, so it is not an earlier one): nothing shows.
    expect(await o.prep(o.host, again.id)).toMatchObject({ state: 'off', pastBookings: { count: 0 } });
  });

  it('skips a cancelled booking, one outside the 18 hours and one that has started; a moved booking is prepared again for its new time', async () => {
    const o = await org();
    await o.enable();
    const cancelled = await o.book(5);
    const far = await o.book(30);
    const started = await o.book(-1);
    const moved = await o.book(6);
    for (const b of [cancelled, far, started, moved]) await o.deal(b.partyId);
    await o.exec(o.host, 'crm.booking.cancel', { bookingId: cancelled.id });
    const first = model();
    expect(await o.sweep(first.reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(first.asked).toHaveLength(1);
    expect((await o.stored(cancelled.id)).prep_state).toBeNull();
    expect((await o.stored(far.id)).prep_state).toBeNull();
    expect((await o.stored(started.id)).prep_state).toBeNull();
    const before = await o.stored(moved.id);
    expect(before.prep_state).toBe('ai');
    // The far booking comes within the window: the next pass prepares it.
    await far.shift(10);
    expect(await o.sweep(first.reader)).toEqual({ orgs: 1, prepared: 1 });
    expect((await o.stored(far.id)).prep_state).toBe('ai');
    // The moved booking: a brief made for the old time is not this booking's, and the pass prepares it for the new time.
    await moved.shift(7);
    expect(await o.prep(o.host, moved.id)).toMatchObject({ state: 'waiting', summary: null, points: [] });
    expect(await o.sweep(first.reader)).toEqual({ orgs: 1, prepared: 1 });
    const after = await o.stored(moved.id);
    expect(after.prep_starts_at).toBe(after.starts_at);
    expect(after.prep_starts_at).not.toBe(before.prep_starts_at);
    expect(await o.prep(o.host, moved.id)).toMatchObject({ state: 'ai' });
  });

  it("counts only the contact's earlier confirmed bookings, never a later one", async () => {
    const o = await org();
    await o.enable();
    const a = await o.book(6);
    await o.deal(a.partyId);
    const { reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 1 });
    // The same contact has one booking that started before this one and one that started after it, both already over.
    const earlier = await o.book(6, a.email);
    const later = await o.book(6, a.email);
    await earlier.shift(-8);
    await later.shift(-1);
    // This booking is over too, its brief following its time (the meeting just took place): it began between the two.
    await rows("UPDATE ludy_crm.booking SET starts_at = now() - interval '3 hours', ends_at = now() - interval '150 minutes', prep_starts_at = now() - interval '3 hours' WHERE org_id = $1 AND id = $2", [o.orgId, a.id]);
    // Unverified public email bookings do not count toward the contact's past bookings until a member confirms them (#8197).
    expect(await o.prep(o.host, a.id)).toMatchObject({ state: 'ai', pastBookings: { count: 0 } });
    await o.exec(o.host, 'crm.booking.confirm_contact', { bookingId: earlier.id });
    await o.exec(o.host, 'crm.booking.confirm_contact', { bookingId: later.id });
    const startOfEarlier = (await rows<{ starts_at: Date }>('SELECT starts_at FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, earlier.id]))[0]!.starts_at;
    const got = await o.prep(o.host, a.id);
    expect(got).toMatchObject({ state: 'ai', pastBookings: { count: 1, lastOn: zonedDate(VN, new Date(startOfEarlier).getTime()) } });
    // The later booking sees the other two before it.
    await rows("UPDATE ludy_crm.booking SET prep_state = 'plain', prep_at = now(), prep_starts_at = starts_at WHERE org_id = $1 AND id = $2", [o.orgId, later.id]);
    expect(await o.prep(o.host, later.id)).toMatchObject({ pastBookings: { count: 2 } });
  });

  it("reads the facts under the reader's own rules: a member counts only the conversations they may read, and another member, a viewer and another org get nothing", async () => {
    const o = await org();
    const other = await org();
    await o.enable();
    const booking = await o.book();
    await o.deal(booking.partyId);
    await o.mail(booking.partyId, 'Tin riêng: bên chị chỉ có ngân sách nhỏ');
    await o.sweep(null);
    // The private mail is read by the owner and not by the host: the counts differ, and no word of it is in the host's brief.
    const asOwner = await o.prep(o.owner, booking.id);
    const asHost = await o.prep(o.host, booking.id);
    expect(asOwner.conversations.count).toBe(1);
    expect(asHost.conversations).toEqual({ count: 0, lastOn: null });
    expect(JSON.stringify(asHost)).not.toContain('ngân sách nhỏ');
    // A comment on a page every member reads is counted for the host too.
    await o.comment(booking.partyId, 'Chị muốn gặp sớm một chút');
    expect((await o.prep(o.host, booking.id)).conversations.count).toBe(1);
    expect((await o.prep(o.owner, booking.id)).conversations.count).toBe(2);
    // The rest of the brief is the same for both, and holds no email, phone or message.
    expect({ ...asOwner, conversations: null }).toEqual({ ...asHost, conversations: null });
    expect(JSON.stringify(asOwner)).not.toMatch(/khach\d*@example\.test|0901234567/);
    // A member who neither hosts nor holds the booking does not find it; a viewer reads no booking; another org's owner never finds it.
    await expect(o.prep(o.other, booking.id)).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND' });
    await expect(o.prep(o.viewer, booking.id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(other.prep(other.owner, booking.id)).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND' });
    // The worker's side is the system's alone: a person cannot read its source, list what is due or store a brief.
    for (const user of [o.owner, o.host]) {
      await expect(o.query(user, 'crm.booking_prep.due', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(o.query(user, 'crm.booking_prep.source', { bookingId: booking.id, startsAt: new Date().toISOString() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(o.exec(user, 'crm.booking_prep.store', { bookingId: booking.id, startsAt: new Date().toISOString(), partyId: randomUUID(), known: true, words: null })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('sends nothing and changes no deal, and an erasure of the visitor clears Dy\'s words', async () => {
    const o = await org();
    await o.enable();
    const booking = await o.book();
    const deal = await o.deal(booking.partyId);
    const counts = async () => ({
      mail: (await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1', [o.orgId]))[0]?.n,
      messages: (await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.conversation_message WHERE org_id = $1', [o.orgId]))[0]?.n,
      deal: (await rows<{ updated_at: string }>('SELECT updated_at::text FROM ludy_crm.deal WHERE org_id = $1 AND id = $2', [o.orgId, deal.id]))[0]?.updated_at,
    });
    const before = await counts();
    const { reader } = model();
    await o.sweep(reader);
    await o.prep(o.host, booking.id);
    expect(await counts()).toEqual(before);
    expect((await o.stored(booking.id)).prep_summary).toBe(WORDS.summary);
    // The visitor asks to be erased: the booking loses the words with the name, email and phone.
    const asMfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await app.execute<{ erased: Array<{ column: string; rows: number }> }>('kernel.personal_data.erase', { value: booking.email }, { actor: asMfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(erased.erased).toEqual(
      expect.arrayContaining(['prep_summary', 'prep_points'].map((c) => expect.objectContaining({ column: `ludy_crm.booking.${c}`, rows: 1 }))),
    );
    expect(await o.stored(booking.id)).toMatchObject({ prep_summary: null, prep_points: null });
    expect(await o.prep(o.owner, booking.id)).toMatchObject({ summary: null, points: [] });
  });

  it("clears Dy's words of a contact matched only by one of its contact points, and keeps the brief's state as the facts alone", async () => {
    const o = await org();
    await o.enable();
    const booking = await o.book();
    await o.deal(booking.partyId);
    const { reader } = model();
    await o.sweep(reader);
    expect((await o.stored(booking.id)).prep_state).toBe('ai');
    // The contact has another email on a contact point that neither the booking nor the contact's own record holds.
    const alt = `alt-${randomUUID().slice(0, 8)}@prep.test`;
    await rows("INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust) VALUES ($1, $2, $3, 'email', $4, 'external')", [o.orgId, randomUUID(), booking.partyId, alt]);
    const asMfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await app.execute('kernel.personal_data.erase', { value: alt }, { actor: asMfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(await o.stored(booking.id)).toMatchObject({ prep_state: 'plain', prep_summary: null, prep_points: null });
  });

  it("clears the guest fields of bookings linked to a contact an erasure by contact point forgot, and leaves those of a contact it keeps (#6573)", async () => {
    const o = await org();
    const asMfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erase = (value: string) => app.execute('kernel.personal_data.erase', { value }, { actor: asMfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    const guest = async (bookingId: string) =>
      (await rows<{ visitor_name: string | null; email: string | null; phone: string | null; note: string | null }>('SELECT visitor_name, email, phone, note FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, bookingId]))[0]!;
    // A booking whose guest fields match nothing the probe holds, linked to a contact the erasure will find only by a contact point.
    const linked = async (kind: 'person' | 'organization') => {
      const booking = await o.book();
      const alt = `cp-${randomUUID().slice(0, 8)}@prep.test`;
      const partyId = randomUUID();
      await rows('INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, $3, $4)', [o.orgId, partyId, kind, kind === 'person' ? 'Trần Thị Liên' : 'Công ty Liên Hợp']);
      await rows("INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust) VALUES ($1, $2, $3, 'email', $4, 'external')", [o.orgId, randomUUID(), partyId, alt]);
      await rows("UPDATE ludy_crm.booking SET party_id = $3, visitor_name = 'Khách đặt hộ', email = $4, phone = '0900000111', note = 'Ghi chú riêng' WHERE org_id = $1 AND id = $2", [o.orgId, booking.id, partyId, `other-${randomUUID().slice(0, 8)}@prep.test`]);
      return { booking, alt, partyId };
    };
    const person = await linked('person');
    await erase(person.alt);
    expect(await guest(person.booking.id)).toEqual({ visitor_name: null, email: null, phone: null, note: null });
    // A company the erasure only unlinks one address from is not forgotten: its bookings keep their guests.
    const company = await linked('organization');
    await erase(company.alt);
    expect(await guest(company.booking.id)).toEqual({ visitor_name: 'Khách đặt hộ', email: expect.stringContaining('other-'), phone: '0900000111', note: 'Ghi chú riêng' });
  });

  it("clears the guest fields of bookings linked to a contact matched directly by its tax code, whether the books name it or not, and leaves the books their name and tax code (#6573, #6556)", async () => {
    const o = await org();
    const asMfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const guest = async (bookingId: string) =>
      (await rows<{ visitor_name: string | null; email: string | null; phone: string | null; note: string | null }>('SELECT visitor_name, email, phone, note FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, bookingId]))[0]!;
    // A made-up tax code (the repository holds no checksum-valid one): nine digits and their check digit, one per contact.
    const taxCode = (prefix: string) => `${prefix}${enterpriseCheckDigit(prefix)}`;
    // A contact holding only a tax code, with a booking whose guest fields match neither the tax code nor anything else the probe holds.
    const withTaxCode = async (code: string) => {
      const booking = await o.book();
      const partyId = randomUUID();
      await rows('INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code) VALUES ($1, $2, $3, $4, $5)', [o.orgId, partyId, 'person', 'Lê Văn Minh', code]);
      await rows("UPDATE ludy_crm.booking SET party_id = $3, visitor_name = 'Khách đặt hộ', email = $4, phone = '0900000111', note = 'Ghi chú riêng' WHERE org_id = $1 AND id = $2", [o.orgId, booking.id, partyId, `other-${randomUUID().slice(0, 8)}@prep.test`]);
      return { booking, partyId };
    };
    const erase = (value: string) => app.execute('kernel.personal_data.erase', { value }, { actor: asMfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    // A recorded purchase document names the party (its ledger checks are switched off for this one insert, as in personal-data.db.test.ts; a cash voucher needs a posted entry).
    let invoice = 0;
    const document = (partyId: string) =>
      admin(async (c) => {
        await c.query('BEGIN');
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query("INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total) VALUES ($1, $2, 'C26TAA', $3, '2026-09-01', 100, 10, 110)", [o.orgId, partyId, String((invoice += 1))]);
        await c.query('COMMIT');
      });
    const NONE = { visitor_name: null, email: null, phone: null, note: null };
    const forgotten = taxCode('010010911');
    const gone = await withTaxCode(forgotten);
    await erase(forgotten);
    expect(await guest(gone.booking.id)).toEqual(NONE);
    // A contact a voucher of the books names is kept (its name and tax code stay: Accounting Law 88/2015, Art. 41), but a booking is not a document: its guest fields go too.
    const named = taxCode('010010912');
    const kept = await withTaxCode(named);
    await document(kept.partyId);
    await erase(named);
    expect(await guest(kept.booking.id)).toEqual(NONE);
    expect((await rows<{ name: string; tax_code: string | null }>('SELECT name, tax_code FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, kept.partyId]))[0]).toEqual({ name: 'Lê Văn Minh', tax_code: named });
    // A person found only through a contact point and named by a document is kept the same way: the books keep the name, the booking loses its guest.
    const booking = await o.book();
    const alt = `cp-${randomUUID().slice(0, 8)}@prep.test`;
    const cpParty = randomUUID();
    await rows('INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, $3, $4)', [o.orgId, cpParty, 'person', 'Phạm Thị Hoa']);
    await rows("INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust) VALUES ($1, $2, $3, 'email', $4, 'external')", [o.orgId, randomUUID(), cpParty, alt]);
    await rows("UPDATE ludy_crm.booking SET party_id = $3, visitor_name = 'Khách đặt hộ', email = $4, phone = '0900000111', note = 'Ghi chú riêng' WHERE org_id = $1 AND id = $2", [o.orgId, booking.id, cpParty, `other-${randomUUID().slice(0, 8)}@prep.test`]);
    await document(cpParty);
    await erase(alt);
    expect(await guest(booking.id)).toEqual(NONE);
    expect((await rows<{ name: string }>('SELECT name FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, cpParty]))[0]?.name).toBe('Phạm Thị Hoa');
    // A company matched by its tax code is not a data subject and its bookings carry its staff's details: they stay.
    const companyCode = taxCode('010010913');
    const companyBooking = await o.book();
    const companyId = randomUUID();
    await rows('INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code) VALUES ($1, $2, $3, $4, $5)', [o.orgId, companyId, 'organization', 'Công ty Hoa Lan', companyCode]);
    await rows("UPDATE ludy_crm.booking SET party_id = $3, visitor_name = 'Nhân viên đặt hộ', email = $4, phone = '0900000111', note = 'Ghi chú riêng' WHERE org_id = $1 AND id = $2", [o.orgId, companyBooking.id, companyId, `other-${randomUUID().slice(0, 8)}@prep.test`]);
    // The finder does not preview it either (what the erasure leaves must be what the finder says stays).
    const foundCompany = await app.execute<{ matches: Array<{ rowId: string | null }> }>('kernel.personal_data.find', { value: companyCode }, { actor: asMfa, orgId: o.orgId });
    expect(foundCompany.matches.some((m) => m.rowId === companyBooking.id)).toBe(false);
    await erase(companyCode);
    expect(await guest(companyBooking.id)).toEqual({ visitor_name: 'Nhân viên đặt hộ', email: expect.stringContaining('other-'), phone: '0900000111', note: 'Ghi chú riêng' });
    // A person a document names who keeps another live contact point is reached by neither: its booking keeps its guest.
    const keptBooking = await o.book();
    const keptParty = randomUUID();
    const first = `cp-${randomUUID().slice(0, 8)}@prep.test`;
    await rows('INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, $3, $4)', [o.orgId, keptParty, 'person', 'Võ Thị Lan']);
    for (const value of [first, `cp-${randomUUID().slice(0, 8)}@prep.test`]) {
      await rows("INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust) VALUES ($1, $2, $3, 'email', $4, 'external')", [o.orgId, randomUUID(), keptParty, value]);
    }
    await rows("UPDATE ludy_crm.booking SET party_id = $3, visitor_name = 'Khách đặt hộ', email = $4, phone = '0900000111', note = 'Ghi chú riêng' WHERE org_id = $1 AND id = $2", [o.orgId, keptBooking.id, keptParty, `other-${randomUUID().slice(0, 8)}@prep.test`]);
    await document(keptParty);
    await erase(first);
    expect(await guest(keptBooking.id)).toEqual({ visitor_name: 'Khách đặt hộ', email: expect.stringContaining('other-'), phone: '0900000111', note: 'Ghi chú riêng' });
  });

  it("shows a booking linked to a contact the value matches in the finder, and puts the event type's title back on its calendar event when it is erased (#6556)", async () => {
    const o = await org();
    const asMfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const title = async (bookingId: string) =>
      (await rows<{ title: string }>('SELECT ev.title FROM ludy_kernel.calendar_event ev JOIN ludy_crm.booking b ON b.org_id = ev.org_id AND b.calendar_event_id = ev.id WHERE b.org_id = $1 AND b.id = $2', [o.orgId, bookingId]))[0]!.title;
    const booking = await o.book();
    expect(await title(booking.id)).toBe('Tư vấn thuế: Nguyễn Văn Khách');
    // The contact holds an email the booking does not: the finder reaches the booking only by its link.
    const value = `lien-he-${randomUUID().slice(0, 8)}@prep.test`;
    await rows('UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2', [o.orgId, booking.partyId, value]);
    const found = await app.execute<{ matches: Array<{ column: string; handling: string; rowId: string | null }> }>('kernel.personal_data.find', { value }, { actor: asMfa, orgId: o.orgId });
    expect(found.matches).toContainEqual(expect.objectContaining({ column: 'ludy_crm.booking.visitor_name', handling: 'erase', rowId: booking.id }));
    // Erased by the contact's email, the booking loses its guest and the event its visitor's name.
    await app.execute('kernel.personal_data.erase', { value }, { actor: asMfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(await title(booking.id)).toBe('Tư vấn thuế');
    expect((await rows<{ visitor_name: string | null }>('SELECT visitor_name FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, booking.id]))[0]?.visitor_name).toBeNull();
  });

  it('never asks the model twice for one start time, whatever became of the store: a refused store falls back to the facts, a failing one is not re-asked', async () => {
    const o = await org();
    await o.enable();
    const sweep = sweepBookingPrep;
    const meter = systemMeter(worker, { price: PRICE });
    // A store the database refuses once (words it would not take): the booking is stored with the facts alone, the model asked once.
    const refused = await o.book(5);
    await o.deal(refused.partyId);
    let failures = 1;
    const flaky = {
      appOn: (...a: Parameters<Runtime['appOn']>) => worker.appOn(...a),
      query: (...a: Parameters<Runtime['query']>) => worker.query(...a),
      execute: (...a: Parameters<Runtime['execute']>) => {
        if (a[0] === 'crm.booking_prep.store' && (a[1] as { words: unknown }).words !== null && failures-- > 0) return Promise.reject(new Error('refused'));
        return worker.execute(...a);
      },
    } as unknown as Runtime;
    const first = model();
    expect(await sweep({ runtime: flaky, workerDb, reader: first.reader, meter })).toEqual({ orgs: 1, prepared: 1 });
    expect(first.asked).toHaveLength(1);
    expect(await o.stored(refused.id)).toMatchObject({ prep_state: 'plain', prep_summary: null });
    // A database that is down for the store: nothing is stored, and the next pass does not ask the model again but stores the facts alone.
    const down = await o.book(6);
    await o.deal(down.partyId);
    const broken = {
      appOn: (...a: Parameters<Runtime['appOn']>) => worker.appOn(...a),
      query: (...a: Parameters<Runtime['query']>) => worker.query(...a),
      execute: (...a: Parameters<Runtime['execute']>) => (a[0] === 'crm.booking_prep.store' ? Promise.reject(new Error('down')) : worker.execute(...a)),
    } as unknown as Runtime;
    const second = model();
    expect(await sweep({ runtime: broken, workerDb, reader: second.reader, meter })).toEqual({ orgs: 1, prepared: 0 });
    expect(second.asked).toHaveLength(1);
    expect((await o.stored(down.id)).prep_state).toBeNull();
    expect(await sweep({ runtime: worker, workerDb, reader: second.reader, meter })).toEqual({ orgs: 1, prepared: 1 });
    expect(second.asked).toHaveLength(1);
    expect(await o.stored(down.id)).toMatchObject({ prep_state: 'plain', prep_summary: null });
  });

  it("tells a host nothing of what exists outside their scope: a contact known only by a private mail is `off` to the host and `plain` to the owner", async () => {
    const o = await org();
    await o.enable();
    const booking = await o.book();
    // No deal and no other booking: the only thing known of the contact is a private mail that only owners and admins may read.
    await o.mail(booking.partyId, 'Tin riêng: bên chị chỉ có ngân sách nhỏ');
    const { asked, reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 1 });
    expect(asked).toHaveLength(0);
    expect((await o.stored(booking.id)).prep_state).toBe('plain');
    expect(await o.prep(o.host, booking.id)).toMatchObject({ state: 'off', conversations: { count: 0, lastOn: null }, summary: null, points: [] });
    expect(await o.prep(o.owner, booking.id)).toMatchObject({ state: 'plain', conversations: { count: 1 } });
  });

  it("clears Dy's words once the booking has ended or is cancelled, whatever the switch says, and keeps the facts alone", async () => {
    // The orgs of the tests before this one stay in the database: what they hold is cleared first, so the counts below are this org's.
    await sweepBookingPrepEnded({ runtime: worker, workerDb });
    const o = await org();
    await o.enable();
    const ended = await o.book(5);
    const cancelled = await o.book(6);
    const upcoming = await o.book(7);
    for (const b of [ended, cancelled, upcoming]) await o.deal(b.partyId);
    const { reader } = model();
    expect(await o.sweep(reader)).toEqual({ orgs: 1, prepared: 3 });
    expect((await o.stored(ended.id)).prep_summary).toBe(WORDS.summary);
    // Nothing has ended or been cancelled yet: nothing is cleared, and a person cannot run the clear or list the orgs.
    expect(await sweepBookingPrepEnded({ runtime: worker, workerDb })).toEqual({ orgs: 0, cleared: 0 });
    await expect(o.exec(o.owner, 'crm.booking_prep.clear_ended', {})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(appPool.query('SELECT * FROM ludy_crm.booking_prep_ended_orgs(NULL, 10)')).rejects.toMatchObject({ code: '42501' });
    // A cancelled booking loses its words, the other two keep them.
    await o.exec(o.host, 'crm.booking.cancel', { bookingId: cancelled.id });
    expect(await sweepBookingPrepEnded({ runtime: worker, workerDb })).toEqual({ orgs: 1, cleared: 1 });
    expect(await o.stored(cancelled.id)).toMatchObject({ prep_state: 'plain', prep_summary: null, prep_points: null });
    expect((await o.stored(ended.id)).prep_summary).toBe(WORDS.summary);
    // The switch is turned off and one booking has ended (its brief following its time, as a meeting that took place): its words go, the upcoming booking keeps them.
    await o.enable(false);
    await rows("UPDATE ludy_crm.booking SET starts_at = now() - interval '2 hours', ends_at = now() - interval '90 minutes', prep_starts_at = now() - interval '2 hours' WHERE org_id = $1 AND id = $2", [o.orgId, ended.id]);
    expect(await sweepBookingPrepEnded({ runtime: worker, workerDb })).toEqual({ orgs: 1, cleared: 1 });
    expect(await o.stored(ended.id)).toMatchObject({ prep_state: 'plain', prep_summary: null, prep_points: null });
    expect((await o.stored(upcoming.id)).prep_summary).toBe(WORDS.summary);
    // Once, and the audit row holds a count only.
    expect(await sweepBookingPrepEnded({ runtime: worker, workerDb })).toEqual({ orgs: 0, cleared: 0 });
    const audits = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.booking_prep.clear_ended'", [o.orgId]);
    expect(JSON.stringify(audits.map((a) => a.detail))).not.toContain('quan tâm');
  });
});
