// The calendar core (#1313) on PostgreSQL 17: a member's working hours and events, who reads and changes them, free
// slots that a busy event or a public holiday takes away, and the database's own rules (no two active bookings of a
// member overlap, events bounded and ordered). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own
// database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday, vietnamHolidays, weekdayOf, zonedDate, zonedInstant, type CalendarEventView, type MyCalendar } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;

// The next working day (Vietnam time, Monday to Friday, not a public holiday) at least two days from now.
function nextWorkday(): string {
  let date = zonedDate(VN, Date.now() + 2 * DAY);
  while (weekdayOf(date) > 5 || isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}

// The next public holiday on a weekday at least two days from now.
function nextWeekdayHoliday(): string {
  const soon = zonedDate(VN, Date.now() + 2 * DAY);
  const year = Number(soon.slice(0, 4));
  const found = [...vietnamHolidays(year), ...vietnamHolidays(year + 1)].map((h) => h.date).find((d) => d >= soon && weekdayOf(d) <= 5);
  if (!found) throw new Error('no weekday holiday ahead');
  return found;
}

const dayRange = (date: string) => ({ from: new Date(zonedInstant(VN, date, 0)).toISOString(), to: new Date(zonedInstant(VN, date, 1440)).toISOString() });
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();

suite('calendar core on PostgreSQL (#1313)', () => {
  const dbName = `ludy_test_calendar_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@cal.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    const viewer = await person('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [orgId, member, viewer]));
    const exec = <T>(user: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) => rt.query<T>(name, input, { actor: asUser(user), orgId });
    return { orgId, owner, member, viewer, exec, query };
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('starts every member on the default hours, saves their own, and keeps each calendar to its member', async () => {
    const o = await org();
    const range = dayRange(nextWorkday());
    const fresh = await o.query<MyCalendar>(o.member, 'kernel.calendar.get', range);
    expect(fresh).toMatchObject({ saved: false, hours: { timeZone: VN, windows: expect.arrayContaining([{ weekday: 1, start: 480, end: 1020 }]) }, events: [] });

    const hours = { timeZone: 'Europe/Berlin', windows: [{ weekday: 3, start: 600, end: 720 }, { weekday: 1, start: 540, end: 600 }] };
    expect(await o.exec(o.member, 'kernel.calendar.hours.save', hours)).toEqual({
      saved: true,
      hours: { timeZone: 'Europe/Berlin', windows: [{ weekday: 1, start: 540, end: 600 }, { weekday: 3, start: 600, end: 720 }] },
    });
    expect((await o.query<MyCalendar>(o.member, 'kernel.calendar.get', range)).hours.timeZone).toBe('Europe/Berlin');
    // Saving again replaces the set.
    await o.exec(o.member, 'kernel.calendar.hours.save', { timeZone: VN, windows: [{ weekday: 2, start: 480, end: 600 }] });
    expect((await o.query<MyCalendar>(o.member, 'kernel.calendar.get', range)).hours).toEqual({ timeZone: VN, windows: [{ weekday: 2, start: 480, end: 600 }] });
    // The owner's calendar is untouched.
    expect((await o.query<MyCalendar>(o.owner, 'kernel.calendar.get', range)).saved).toBe(false);

    await expect(o.exec(o.member, 'kernel.calendar.hours.save', { timeZone: VN, windows: [] })).rejects.toMatchObject({ code: 'WORKING_HOURS_EMPTY' });
    await expect(o.exec(o.member, 'kernel.calendar.hours.save', { timeZone: 'Nowhere/City', windows: [{ weekday: 1, start: 0, end: 60 }] })).rejects.toMatchObject({ code: 'VALIDATION' });
    // A viewer reads their calendar and changes nothing.
    expect((await o.query<MyCalendar>(o.viewer, 'kernel.calendar.get', range)).saved).toBe(false);
    await expect(o.exec(o.viewer, 'kernel.calendar.hours.save', hours)).rejects.toMatchObject({ status: 403 });
    await expect(o.exec(o.viewer, 'kernel.calendar.event.add', { startsAt: range.from, endsAt: range.to, timeZone: VN, kind: 'time_off' })).rejects.toMatchObject({ status: 403 });

    const audit = await admin((c) => c.query<{ command: string }>("SELECT command FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'kernel.calendar.%' AND outcome = 'ok' ORDER BY occurred_at, id", [o.orgId]));
    expect(audit.rows.map((r) => r.command)).toEqual(['kernel.calendar.hours.save', 'kernel.calendar.hours.save']);
  });

  it('keeps one whole set of hours when two first saves of a member race', async () => {
    const o = await org();
    const mon = { timeZone: VN, windows: [{ weekday: 1, start: 480, end: 600 }] };
    const tue = { timeZone: VN, windows: [{ weekday: 2, start: 540, end: 720 }, { weekday: 3, start: 540, end: 720 }] };
    await Promise.all([o.exec(o.member, 'kernel.calendar.hours.save', mon), o.exec(o.member, 'kernel.calendar.hours.save', tue)]);
    const { hours } = await o.query<MyCalendar>(o.member, 'kernel.calendar.get', dayRange(nextWorkday()));
    expect([mon, tue]).toContainEqual(hours);
  });

  it('takes a busy event out of the free slots and gives it back when cancelled', async () => {
    const o = await org();
    const day = nextWorkday();
    await o.exec(o.member, 'kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 540, end: 660 })) });
    const slots = () => o.query<{ start: string; end: string }[]>(o.member, 'kernel.calendar.slots', { ...dayRange(day), durationMin: 30 });
    expect((await slots()).map((s) => s.start)).toEqual([at(day, 540), at(day, 570), at(day, 600), at(day, 630)]);

    const event = await o.exec<CalendarEventView>(o.member, 'kernel.calendar.event.add', { startsAt: at(day, 560), endsAt: at(day, 600), timeZone: VN, title: '  Họp nội bộ  ', kind: 'manual' });
    expect(event).toMatchObject({ title: 'Họp nội bộ', kind: 'manual', timeZone: VN });
    expect((await slots()).map((s) => s.start)).toEqual([at(day, 600), at(day, 630)]);
    // Another meeting may overlap it: people double-book their own meetings.
    await o.exec(o.member, 'kernel.calendar.event.add', { startsAt: at(day, 570), endsAt: at(day, 630), timeZone: VN, kind: 'manual' });
    expect((await o.query<MyCalendar>(o.member, 'kernel.calendar.get', dayRange(day))).events).toHaveLength(2);
    // The owner sees nothing of it, and cannot cancel it.
    expect((await o.query<MyCalendar>(o.owner, 'kernel.calendar.get', dayRange(day))).events).toEqual([]);
    await expect(o.exec(o.owner, 'kernel.calendar.event.cancel', { eventId: event.id })).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });

    expect(await o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: event.id })).toEqual({ eventId: event.id, cancelled: true });
    expect(await o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: event.id })).toEqual({ eventId: event.id, cancelled: true });
    expect((await o.query<MyCalendar>(o.member, 'kernel.calendar.get', dayRange(day))).events).toHaveLength(1);
    expect((await slots()).map((s) => s.start)).toEqual([at(day, 540), at(day, 630)]);

    // A day off takes the whole day.
    await o.exec(o.member, 'kernel.calendar.event.add', { startsAt: dayRange(day).from, endsAt: dayRange(day).to, timeZone: VN, kind: 'time_off' });
    expect(await slots()).toEqual([]);
  });

  it('offers no slot on a public holiday', async () => {
    const o = await org();
    const holiday = nextWeekdayHoliday();
    expect(await o.query(o.member, 'kernel.calendar.slots', { ...dayRange(holiday), durationMin: 30 })).toEqual([]);
  });

  it('refuses two active bookings of one member that overlap, and lets a cancelled one go', async () => {
    const o = await org();
    const day = nextWorkday();
    const book = (user: string, from: number, to: number) =>
      admin((c) =>
        c.query("INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, kind, created_by) VALUES ($1, $2, $3, $4, $5, 'booking', $2) RETURNING id", [
          o.orgId,
          user,
          at(day, from),
          at(day, to),
          VN,
        ]),
      );
    const first = (await book(o.member, 600, 630)).rows[0] as { id: string };
    await expect(book(o.member, 615, 645)).rejects.toThrow(/calendar_event_no_double_booking/);
    // Back to back is fine; another member, and a manual event at the same time, too.
    await book(o.member, 630, 660);
    await book(o.owner, 600, 630);
    await o.exec(o.member, 'kernel.calendar.event.add', { startsAt: at(day, 600), endsAt: at(day, 630), timeZone: VN, kind: 'manual' });
    // A member does not cancel a booking from the calendar.
    await expect(o.exec(o.member, 'kernel.calendar.event.cancel', { eventId: first.id })).rejects.toMatchObject({ code: 'CALENDAR_EVENT_IS_BOOKING' });
    await admin((c) => c.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now(), cancelled_by = user_id WHERE org_id = $1 AND id = $2", [o.orgId, first.id]));
    await book(o.member, 615, 630);
  });

  it('keeps events ordered, at most 31 days long, and a cancellation stamped', async () => {
    const o = await org();
    const insert = (starts: string, ends: string, extra = '') =>
      admin((c) => c.query(`INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, created_by${extra ? ', status' : ''}) VALUES ($1, $2, $3, $4, $5, $2${extra ? `, '${extra}'` : ''})`, [o.orgId, o.member, starts, ends, VN]));
    await expect(insert('2030-01-01T10:00:00Z', '2030-01-01T10:00:00Z')).rejects.toThrow(/calendar_event_order/);
    await expect(insert('2030-01-01T00:00:00Z', '2030-02-02T00:00:00Z')).rejects.toThrow(/calendar_event_length/);
    await expect(insert('2030-01-01T00:00:00Z', '2030-01-01T01:00:00Z', 'cancelled')).rejects.toThrow(/calendar_event_cancelled/);
    await expect(o.exec(o.member, 'kernel.calendar.event.add', { startsAt: '2030-01-01T00:00:00Z', endsAt: '2030-02-02T00:00:00Z', timeZone: VN, kind: 'time_off' })).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('supports Slice 2 internal events: allDay, validated joinUrl, attendees, update, and self-only RSVP (#13257)', async () => {
    const o = await org();
    const other = await person('other');
    const outsider = await person('outsider');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, other]));
    const day = nextWorkday();

    // Rejects dangerous joinUrl schemes (javascript:, data:) and control characters
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.add', {
        startsAt: at(day, 540),
        endsAt: at(day, 600),
        timeZone: VN,
        kind: 'manual',
        joinUrl: 'javascript:alert(1)',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.add', {
        startsAt: at(day, 540),
        endsAt: at(day, 600),
        timeZone: VN,
        kind: 'manual',
        joinUrl: 'data:text/html,<script>alert(1)</script>',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    // Rejects non-member attendeeUserIds
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.add', {
        startsAt: at(day, 540),
        endsAt: at(day, 600),
        timeZone: VN,
        kind: 'manual',
        attendeeUserIds: [outsider],
      }),
    ).rejects.toMatchObject({ code: 'CALENDAR_ATTENDEE_NOT_MEMBER' });

    // Creates internal event with joinUrl, allDay, syncExternal, and deduplicated attendees (excluding owner)
    const created = await o.exec<CalendarEventView>(o.owner, 'kernel.calendar.event.add', {
      startsAt: at(day, 540),
      endsAt: at(day, 600),
      timeZone: VN,
      title: 'Weekly Product Sync',
      kind: 'manual',
      allDay: false,
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      syncExternal: true,
      attendeeUserIds: [o.member, o.member, o.owner, other],
    });
    expect(created).toMatchObject({
      title: 'Weekly Product Sync',
      kind: 'manual',
      allDay: false,
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      syncExternal: true,
    });
    expect(created.attendees?.map((a) => a.userId).sort()).toEqual([o.member, other].sort());
    expect(created.attendees?.every((a) => a.rsvpStatus === 'pending')).toBe(true);

    // Invited member RSVPs accepted; viewer is refused 403; non-invited outsider/owner gets 404
    const rsvp = await o.exec<{ eventId: string; rsvpStatus: string; respondedAt: string }>(
      o.member,
      'kernel.calendar.event.rsvp',
      { eventId: created.id, rsvpStatus: 'accepted' },
    );
    expect(rsvp).toMatchObject({ eventId: created.id, rsvpStatus: 'accepted' });
    await expect(
      o.exec(o.viewer, 'kernel.calendar.event.rsvp', { eventId: created.id, rsvpStatus: 'accepted' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.rsvp', { eventId: created.id, rsvpStatus: 'accepted' }),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });

    // Only organizer can edit; viewer gets 403; attendee gets 404
    await expect(
      o.exec(o.viewer, 'kernel.calendar.event.update', { eventId: created.id, title: 'Nope' }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      o.exec(o.member, 'kernel.calendar.event.update', { eventId: created.id, title: 'Nope' }),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });

    // Invited member's free slots exclude an accepted invited event (busyOf counts accepted invites, not pending/declined)
    const slotsWithAccepted = await o.query<Array<{ start: string; end: string }>>(o.member, 'kernel.calendar.slots', {
      ...dayRange(day),
      durationMin: 60,
    });
    expect(slotsWithAccepted.some((s) => s.start === at(day, 540) && s.end === at(day, 600))).toBe(false);

    // Inviting a read-only viewer is rejected (viewers cannot RSVP)
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.add', {
        startsAt: at(day, 540),
        endsAt: at(day, 600),
        timeZone: VN,
        kind: 'manual',
        title: 'Viewer Invite Blocked',
        attendeeUserIds: [o.viewer],
      }),
    ).rejects.toMatchObject({ code: 'CALENDAR_ATTENDEE_NOT_MEMBER' });

    // Owner updates metadata & attendees without changing time: preserves retained attendee's accepted RSVP
    const updatedMeta = await o.exec<CalendarEventView>(o.owner, 'kernel.calendar.event.update', {
      eventId: created.id,
      title: 'Weekly Product Sync (Updated)',
      joinUrl: 'https://zoom.us/j/123456789',
      syncExternal: false,
      attendeeUserIds: [o.member],
    });
    expect(updatedMeta).toMatchObject({
      id: created.id,
      title: 'Weekly Product Sync (Updated)',
      joinUrl: 'https://zoom.us/j/123456789',
      syncExternal: false,
    });
    expect(updatedMeta.attendees).toHaveLength(1);
    expect(updatedMeta.attendees?.[0]).toMatchObject({ userId: o.member, rsvpStatus: 'accepted' });

    // Rescheduling resets retained attendee RSVPs to pending so unaccepted new slots are not blocked
    const rescheduled = await o.exec<CalendarEventView>(o.owner, 'kernel.calendar.event.update', {
      eventId: created.id,
      startsAt: at(day, 600),
      endsAt: at(day, 660),
      allDay: false,
    });
    expect(rescheduled.attendees).toHaveLength(1);
    expect(rescheduled.attendees?.[0]).toMatchObject({ userId: o.member, rsvpStatus: 'pending' });
    const slotsAfterReschedule = await o.query<Array<{ start: string; end: string }>>(o.member, 'kernel.calendar.slots', {
      ...dayRange(day),
      durationMin: 60,
    });
    expect(slotsAfterReschedule.some((s) => s.start === at(day, 600) && s.end === at(day, 660))).toBe(true);

    // Removed attendee can no longer RSVP
    await expect(
      o.exec(other, 'kernel.calendar.event.rsvp', { eventId: created.id, rsvpStatus: 'tentative' }),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_NOT_FOUND' });

    // Demoting an already-invited member to viewer must NOT block editing the event (even when resubmitting attendees)
    const demotedEvent = await o.exec<CalendarEventView>(o.owner, 'kernel.calendar.event.add', {
      startsAt: at(day, 780),
      endsAt: at(day, 840),
      timeZone: VN,
      kind: 'manual',
      title: 'Before Demotion',
      attendeeUserIds: [o.member, other],
    });
    await rt.execute(
      'kernel.member.change_role',
      { userId: other, role: 'viewer' },
      {
        actor: { type: 'user', userId: o.owner, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) },
        orgId: o.orgId,
      },
    );
    const editedAfterDemotion = await o.exec<CalendarEventView>(o.owner, 'kernel.calendar.event.update', {
      eventId: demotedEvent.id,
      title: 'After Demotion',
      attendeeUserIds: [o.member, other],
    });
    expect(editedAfterDemotion.title).toBe('After Demotion');
    expect(editedAfterDemotion.attendees?.map((a) => a.userId).sort()).toEqual([o.member, other].sort());

    // Promote back to member before testing departing-organizer cleanup
    await rt.execute(
      'kernel.member.change_role',
      { userId: other, role: 'member' },
      {
        actor: { type: 'user', userId: o.owner, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) },
        orgId: o.orgId,
      },
    );

    // Removing a member cancels active future hosted events with attendees so remaining members stay unblocked
    const otherHosted = await o.exec<CalendarEventView>(other, 'kernel.calendar.event.add', {
      startsAt: at(day, 660),
      endsAt: at(day, 720),
      timeZone: VN,
      kind: 'manual',
      title: 'Departing Organizer Sync',
      attendeeUserIds: [o.member],
    });
    await o.exec(o.member, 'kernel.calendar.event.rsvp', { eventId: otherHosted.id, rsvpStatus: 'accepted' });
    await rt.execute(
      'kernel.member.remove',
      { userId: other },
      {
        actor: { type: 'user', userId: o.owner, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) },
        orgId: o.orgId,
      },
    );
    const departedRow = await admin((c) =>
      c.query<{ status: string }>(
        'SELECT status FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2',
        [o.orgId, otherHosted.id],
      ),
    );
    expect(departedRow.rows[0]?.status).toBe('cancelled');

    // Bookings cannot be edited via kernel.calendar.event.update
    const bookingRow = await admin((c) =>
      c.query<{ id: string }>(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, kind, created_by) VALUES ($1, $2, $3, $4, $5, 'booking', $2) RETURNING id",
        [o.orgId, o.owner, at(day, 720), at(day, 750), VN],
      ),
    );
    await expect(
      o.exec(o.owner, 'kernel.calendar.event.update', { eventId: bookingRow.rows[0]!.id, title: 'Hijack' }),
    ).rejects.toMatchObject({ code: 'CALENDAR_EVENT_IS_BOOKING' });

    // Audit trail records add, rsvp, and update commands
    const audit = await admin((c) =>
      c.query<{ command: string }>(
        "SELECT command FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('kernel.calendar.event.add', 'kernel.calendar.event.rsvp', 'kernel.calendar.event.update') AND outcome = 'ok' ORDER BY occurred_at, id",
        [o.orgId],
      ),
    );
    expect(audit.rows.map((r) => r.command)).toEqual([
      'kernel.calendar.event.add',
      'kernel.calendar.event.rsvp',
      'kernel.calendar.event.update',
      'kernel.calendar.event.update',
      'kernel.calendar.event.add',
      'kernel.calendar.event.update',
      'kernel.calendar.event.add',
      'kernel.calendar.event.rsvp',
    ]);
  });
});
