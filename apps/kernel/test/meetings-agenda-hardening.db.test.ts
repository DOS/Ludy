// SPDX-License-Identifier: AGPL-3.0-only
// Real-Postgres regression suite for meetings agenda hardening (#10795):
//   - Deterministic ctx.now Vietnam UTC+7 day boundary behavior across agendaList, agendaNext, agendaPrep, agendaSuggest, agendaLink, and agendaAttendeeHashes
//   - Fail-closed 404 MEETING_NOT_FOUND on expired meetings in agendaLink, agendaSuggest, and agendaAttendeeHashes while preserving { found: false } for unreadable/missing meetings
//   - Meeting -> calendar_agenda lock order (FOR NO KEY UPDATE before FOR UPDATE OF a) preventing AB-BA deadlocks with concurrent meeting.delete and failing closed on concurrent expiry
//   - Deterministic agendaPrep published decision selection and retention filtering under caller RLS
//   - Strict hostOf trailing-dot and dot-only filtering in agendaNext and Vietnamese NFD/NFC twin-calendar deduplication
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  type AgendaList,
  type AgendaNext,
  type AgendaPrep,
  type AgendaSuggestion,
  type MeetingsAttendeeHashesOutput,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, vnDay } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.agenda.hardening' };
const suite = ADMIN ? describe : describe.skip;

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;

suite('meetings agenda hardening (#10795)', () => {
  const dbName = `ludy_test_agenda_hard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, targetOrg = orgId) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({
        code: (error as { code?: string }).code ?? 'ERR',
        status: (error as { status?: number }).status ?? 0,
      }),
    );

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  async function waitForLockWaiters(blockingPid: number, expectedCount = 1): Promise<void> {
    const poller = new pg.Client({ connectionString: adminUrl });
    await poller.connect();
    try {
      for (let i = 0; i < 80; i += 1) {
        const res = await poller.query<{ n: string }>(
          `WITH RECURSIVE blocked(pid) AS (
             SELECT pid
             FROM pg_catalog.pg_stat_activity
             WHERE datname = $1
               AND wait_event_type = 'Lock'
               AND $2::int = ANY(pg_catalog.pg_blocking_pids(pid))
             UNION
             SELECT a.pid
             FROM pg_catalog.pg_stat_activity a
             JOIN blocked b ON b.pid = ANY(pg_catalog.pg_blocking_pids(a.pid))
             WHERE a.datname = $1
               AND a.wait_event_type = 'Lock'
           )
           SELECT count(*)::text AS n FROM blocked`,
          [dbName, blockingPid],
        );
        if (Number(res.rows[0]?.n ?? 0) >= expectedCount) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await poller.end();
    }
    throw new Error(`Timed out waiting for ${expectedCount} waiter(s) on backend pid ${blockingPid}`);
  }

  async function connection(who: string, targetOrg = orgId): Promise<string> {
    const id = randomUUID();
    const account = `${who}-${randomUUID().slice(0, 8)}@agenda.test`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes)
       VALUES ($1, $2, $3, 'google', $4, $4, $5)`,
      [targetOrg, id, users[who], account, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
    );
    await exec(who, 'meetings.agenda.set_read_events', { connectionId: id, enabled: true }, targetOrg);
    return id;
  }

  const sweep = (connectionId: string, events: unknown[], fromIso: string, targetOrg = orgId) =>
    worker.execute<{ written: number }>('meetings.agenda.replace', { connectionId, from: fromIso, events }, { actor: SYSTEM, orgId: targetOrg });

  const makeEvent = (id: string, startsAt: Date, endsAt: Date, over: Record<string, unknown> = {}) => ({
    id,
    title: `Họp ${id}`,
    startsAt: startsAt.toISOString(),
    endsAt: endsAt.toISOString(),
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: null,
    invitees: 2,
    ...over,
  });

  async function createMeetingRow(
    recorder: string,
    opts: {
      startedAt: Date;
      endedAt: Date;
      textRetentionDate: string | null;
      seriesId?: string | null;
      title?: string;
      visibility?: 'attendees' | 'org';
      targetOrg?: string;
    },
  ): Promise<string> {
    const id = randomUUID();
    const targetOrg = opts.targetOrg ?? orgId;
    const lengthSeconds = Math.max(60, Math.round((opts.endedAt.getTime() - opts.startedAt.getTime()) / 1000));
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date,
         text_retention_date, series_id
       )
       VALUES (
         $1, $2, $3, 'vi', $4, $5, $6,
         $7, $8, 'ready', 'told_at_start', $7,
         now(), '1.0', current_date + 30,
         $9::date, $10
       )`,
      [
        targetOrg,
        id,
        opts.title ?? 'Cuộc họp kiểm thử',
        opts.startedAt.toISOString(),
        opts.endedAt.toISOString(),
        lengthSeconds,
        users[recorder],
        opts.visibility ?? 'attendees',
        opts.textRetentionDate,
        opts.seriesId ?? null,
      ],
    );
    return id;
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
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);

    const registry = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    for (const key of ['owner', 'lan', 'nam', 'otherOwner']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'agenda-hardening',
        subject: key,
        email: `${key}@agenda-hard.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Lịch Cứng')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, users.lan, users.nam],
    );
    otherOrgId = (await createOrg(runtime, asUser('otherOwner'), 'Công ty Khác')).orgId;
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_connection WHERE org_id = ANY($1::uuid[])', [[orgId, otherOrgId]]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = ANY($1::uuid[])', [[orgId, otherOrgId]]);
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces Vietnam UTC+7 day cutoffs in agendaList, agendaNext, and agendaPrep using ctx.now', async () => {
    const c = await connection('lan');
    const cutoffDay = vnDay(new Date(Date.now() + 15 * DAY_MS));
    const cutoffStartMs = Date.parse(`${cutoffDay}T00:00:00Z`) - VN_OFFSET_MS;
    const beforeMidnight = new Date(cutoffStartMs - 10 * 60_000); // 23:50+07:00 on day before cutoffDay
    const atMidnight = new Date(cutoffStartMs); // 00:00+07:00 on cutoffDay

    const seriesId = randomUUID();
    const prevId = await createMeetingRow('lan', {
      startedAt: new Date(cutoffStartMs - 2 * DAY_MS),
      endedAt: new Date(cutoffStartMs - 2 * DAY_MS + 3_600_000),
      textRetentionDate: cutoffDay,
      seriesId,
      title: 'Họp định kỳ tuần trước',
    });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, 'Tóm tắt đã công bố', $3::jsonb, 'manual', 'published', false)`,
      [orgId, prevId, JSON.stringify(['Chốt kế hoạch quý 1', 'Giữ nguyên giá gói SME', 'Bàn giao trước thứ sáu', 'Quyết định thứ tư bị cắt'])],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, 'Bản nháp nội bộ', $3::jsonb, 'manual', 'draft', true)`,
      [orgId, prevId, JSON.stringify(['Nháp không được lộ'])],
    );

    const dayBeforeMorning = new Date(cutoffStartMs - 15 * 3_600_000); // 09:00+07:00 day before
    const nextDayEarly = new Date(cutoffStartMs + 10 * 60_000); // 00:10+07:00 cutoffDay
    const dayEight = new Date(cutoffStartMs + 8 * DAY_MS);

    await sweep(
      c,
      [
        makeEvent('prev-day', dayBeforeMorning, new Date(dayBeforeMorning.getTime() + 3_600_000)),
        makeEvent('next-day-soon', nextDayEarly, new Date(nextDayEarly.getTime() + 3_600_000)),
        makeEvent('far-day', dayEight, new Date(dayEight.getTime() + 3_600_000)),
      ],
      new Date(cutoffStartMs - 3 * DAY_MS).toISOString(),
    );

    const nextDayAgendaId = (
      await sqlAdmin<{ id: string }>(
        "SELECT id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND external_id = 'next-day-soon'",
        [orgId],
      )
    ).rows[0]?.id as string;
    await sqlAdmin('UPDATE ludy_meetings.calendar_agenda SET series_id = $3 WHERE org_id = $1 AND id = $2', [orgId, nextDayAgendaId, seriesId]);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 23:50+07:00 on day before cutoffDay: prev-day is today, next-day-soon is upcoming/next, prevId is NOT expired yet.
      vi.setSystemTime(beforeMidnight);
      const todayBefore = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'today' });
      expect(todayBefore.events.map((e) => e.title)).toEqual(['Họp prev-day']);

      const upcomingBefore = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
      expect(upcomingBefore.events.map((e) => e.title)).toEqual(['Họp next-day-soon']);

      const nextBefore = await query<AgendaNext>('lan', 'meetings.agenda.next');
      expect(nextBefore.events.map((e) => e.title)).toEqual(['Họp next-day-soon']);

      const prepBefore = await query<AgendaPrep>('lan', 'meetings.agenda.prep');
      expect(prepBefore.enabled).toBe(true);
      expect(prepBefore.items).toHaveLength(1);
      expect(prepBefore.items[0]?.decisions).toEqual(['Chốt kế hoạch quý 1', 'Giữ nguyên giá gói SME', 'Bàn giao trước thứ sáu']);

      // 00:00+07:00 on cutoffDay: today swaps to next-day-soon, agendaNext still sees next-day-soon, and prevId is now expired so agendaPrep drops it.
      vi.setSystemTime(atMidnight);
      const todayAtCutoff = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'today' });
      expect(todayAtCutoff.events.map((e) => e.title)).toEqual(['Họp next-day-soon']);

      const nextAtCutoff = await query<AgendaNext>('lan', 'meetings.agenda.next');
      expect(nextAtCutoff.events.map((e) => e.title)).toEqual(['Họp next-day-soon']);

      const prepAtCutoff = await query<AgendaPrep>('lan', 'meetings.agenda.prep');
      expect(prepAtCutoff).toEqual({ enabled: true, items: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects expired meetings at the Vietnam UTC+7 cutoff in agendaLink, agendaSuggest, and agendaAttendeeHashes while keeping { found: false } for unreadable meetings', async () => {
    const c = await connection('lan');
    const cutoffDay = vnDay(new Date(Date.now() + 15 * DAY_MS));
    const cutoffStartMs = Date.parse(`${cutoffDay}T00:00:00Z`) - VN_OFFSET_MS;
    const beforeCutoff = new Date(cutoffStartMs - 1_000); // 23:59:59+07:00
    const atCutoff = new Date(cutoffStartMs); // 00:00:00+07:00

    const start1 = new Date(cutoffStartMs - 4 * 3_600_000);
    const end1 = new Date(start1.getTime() + 3_600_000);
    const start2 = new Date(cutoffStartMs - 2 * 3_600_000);
    const end2 = new Date(start2.getTime() + 3_600_000);

    const mLinked = await createMeetingRow('lan', { startedAt: start1, endedAt: end1, textRetentionDate: cutoffDay });
    const mToLink = await createMeetingRow('lan', { startedAt: start2, endedAt: end2, textRetentionDate: cutoffDay });
    const mPrivate = await createMeetingRow('lan', { startedAt: start1, endedAt: end1, textRetentionDate: cutoffDay, visibility: 'attendees' });
    await exec('lan', 'meetings.reader.add', { meetingId: mLinked, userId: users.nam });

    await sweep(
      c,
      [
        makeEvent('ev-linked', start1, end1, { attendeeEmails: ['khach@congty.test'] }),
        makeEvent('ev-free', start2, end2),
      ],
      new Date(cutoffStartMs - DAY_MS).toISOString(),
    );
    const evRows = (
      await sqlAdmin<{ id: string; external_id: string }>('SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2', [orgId, c])
    ).rows;
    const evLinkedId = evRows.find((r) => r.external_id === 'ev-linked')?.id as string;
    const evFreeId = evRows.find((r) => r.external_id === 'ev-free')?.id as string;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(beforeCutoff);
      expect(await exec('lan', 'meetings.agenda.link', { agendaId: evLinkedId, meetingId: mLinked })).toEqual({
        agendaId: evLinkedId,
        meetingId: mLinked,
      });
      expect(await query<AgendaSuggestion>('lan', 'meetings.agenda.suggest', { meetingId: mLinked })).toMatchObject({
        meetingId: mLinked,
        linked: { id: evLinkedId, meetingId: mLinked },
        suggestion: null,
      });
      const hashesLan = await query<MeetingsAttendeeHashesOutput>('lan', 'meetings.agenda.attendee_hashes', {
        targetKind: 'meeting',
        targetId: mLinked,
      });
      expect(hashesLan.found).toBe(true);
      expect(hashesLan.linkedMeetingId).toBe(mLinked);
      expect(hashesLan.hashes).toHaveLength(1);

      // Reader nam can read the meeting (found: true) but sees none of lan's private calendar hashes.
      const hashesNam = await query<MeetingsAttendeeHashesOutput>('nam', 'meetings.agenda.attendee_hashes', {
        targetKind: 'meeting',
        targetId: mLinked,
      });
      expect(hashesNam).toEqual({
        found: true,
        linkedMeetingId: mLinked,
        hashes: [],
        calendarEventIds: [],
        linkedPartyIds: [],
        linkedDealIds: [],
      });

      // Exact retention cutoff: agendaLink, agendaSuggest, and agendaAttendeeHashes all fail closed with 404 MEETING_NOT_FOUND.
      vi.setSystemTime(atCutoff);
      expect(await refuses(exec('lan', 'meetings.agenda.link', { agendaId: evFreeId, meetingId: mToLink }))).toEqual({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      const freeRow = (
        await sqlAdmin<{ meeting_id: string | null }>('SELECT meeting_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2', [orgId, evFreeId])
      ).rows[0];
      expect(freeRow?.meeting_id).toBeNull();

      expect(await refuses(query('lan', 'meetings.agenda.suggest', { meetingId: mLinked }))).toEqual({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(await refuses(query('lan', 'meetings.agenda.attendee_hashes', { targetKind: 'meeting', targetId: mLinked }))).toEqual({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(await refuses(query('nam', 'meetings.agenda.attendee_hashes', { targetKind: 'meeting', targetId: mLinked }))).toEqual({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      // Unreadable meeting (nam is not a reader) and unknown UUID preserve { found: false } rather than throwing 404.
      for (const targetId of [mPrivate, randomUUID()]) {
        expect(
          await query<MeetingsAttendeeHashesOutput>('nam', 'meetings.agenda.attendee_hashes', {
            targetKind: 'meeting',
            targetId,
          }),
        ).toEqual({
          found: false,
          linkedMeetingId: null,
          hashes: [],
          calendarEventIds: [],
          linkedPartyIds: [],
          linkedDealIds: [],
        });
      }

      // Cross-org isolation: otherOwner in otherOrg cannot read or link anything in orgId.
      expect(
        await query<MeetingsAttendeeHashesOutput>(
          'otherOwner',
          'meetings.agenda.attendee_hashes',
          { targetKind: 'meeting', targetId: mLinked },
          otherOrgId,
        ),
      ).toEqual({
        found: false,
        linkedMeetingId: null,
        hashes: [],
        calendarEventIds: [],
        linkedPartyIds: [],
        linkedDealIds: [],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('acquires ludy_meetings.meeting FOR NO KEY UPDATE before calendar_agenda FOR UPDATE OF a, serializes concurrent delete without deadlock, and fails closed on concurrent expiry', async () => {
    const c = await connection('lan');
    const nowMs = Date.now();
    const s1 = new Date(nowMs + 30 * 60_000);
    const e1 = new Date(s1.getTime() + 3_600_000);
    const s2 = new Date(nowMs + 120 * 60_000);
    const e2 = new Date(s2.getTime() + 3_600_000);
    const s3 = new Date(nowMs + 210 * 60_000);
    const e3 = new Date(s3.getTime() + 3_600_000);

    await sweep(
      c,
      [makeEvent('lock-order', s1, e1), makeEvent('expire-race', s2, e2), makeEvent('delete-race', s3, e3)],
      new Date(nowMs - DAY_MS).toISOString(),
    );
    const evRows = (
      await sqlAdmin<{ id: string; external_id: string }>('SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2', [orgId, c])
    ).rows;
    const idOf = (extId: string) => evRows.find((r) => r.external_id === extId)?.id as string;

    const mOrder = await createMeetingRow('lan', { startedAt: s1, endedAt: e1, textRetentionDate: null });
    const mExpire = await createMeetingRow('lan', { startedAt: s2, endedAt: e2, textRetentionDate: null });
    const mDelete = await createMeetingRow('lan', { startedAt: s3, endedAt: e3, textRetentionDate: null });

    // 1. Lock-order proof: while an external transaction holds FOR UPDATE on ludy_meetings.meeting,
    //    agendaLink blocks on the meeting row and has NOT locked calendar_agenda (verified via FOR UPDATE NOWAIT).
    const locker = new pg.Client({ connectionString: adminUrl });
    await locker.connect();
    try {
      await locker.query('BEGIN');
      const pid = (await locker.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid as number;
      await locker.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, mOrder]);

      const linkPromise = exec<{ agendaId: string; meetingId: string | null }>('lan', 'meetings.agenda.link', {
        agendaId: idOf('lock-order'),
        meetingId: mOrder,
      });
      await waitForLockWaiters(pid, 1);

      // A separate transaction can immediately lock calendar_agenda NOWAIT because agendaLink has not touched it yet.
      await admin(async (probe) => {
        await probe.query('BEGIN');
        try {
          const got = await probe.query(
            'SELECT id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2 FOR UPDATE NOWAIT',
            [orgId, idOf('lock-order')],
          );
          expect(got.rowCount).toBe(1);
        } finally {
          await probe.query('ROLLBACK');
        }
      });

      await locker.query('COMMIT');
      expect(await linkPromise).toEqual({ agendaId: idOf('lock-order'), meetingId: mOrder });
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      await locker.end();
    }

    // 2. Concurrent expiry while agendaLink waits on the meeting lock fails closed with 404 MEETING_NOT_FOUND.
    const expLocker = new pg.Client({ connectionString: adminUrl });
    await expLocker.connect();
    try {
      await expLocker.query('BEGIN');
      const pid = (await expLocker.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid as number;
      await expLocker.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, mExpire]);

      const linkResult = refuses(
        exec('lan', 'meetings.agenda.link', {
          agendaId: idOf('expire-race'),
          meetingId: mExpire,
        }),
      );
      await waitForLockWaiters(pid, 1);
      await expLocker.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, mExpire]);
      await expLocker.query('COMMIT');

      expect(await linkResult).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      const stillUnlinked = (
        await sqlAdmin<{ meeting_id: string | null }>('SELECT meeting_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2', [orgId, idOf('expire-race')])
      ).rows[0];
      expect(stillUnlinked?.meeting_id).toBeNull();
    } finally {
      await expLocker.query('ROLLBACK').catch(() => undefined);
      await expLocker.end();
    }

    // 3. Concurrent meetings.agenda.link + meetings.meeting.delete serializes without PG 40P01 deadlock.
    const [linkRace, deleteRace] = await Promise.allSettled([
      exec('lan', 'meetings.agenda.link', { agendaId: idOf('delete-race'), meetingId: mDelete }),
      exec('lan', 'meetings.meeting.delete', { meetingId: mDelete }),
    ]);
    expect(deleteRace.status).toBe('fulfilled');
    if (linkRace.status === 'rejected') {
      const err = linkRace.reason as { code?: string; status?: number };
      expect(err.code).not.toBe('40P01');
      expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    }
    const remaining = (
      await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, mDelete])
    ).rows[0];
    expect(Number(remaining?.n)).toBe(0);
  });

  it('strips trailing dots and drops dot-only join hosts in agendaNext', async () => {
    const c = await connection('lan');
    const nowMs = Date.now();
    const soon1 = new Date(nowMs + 10 * 60_000);
    const soon1End = new Date(soon1.getTime() + 30 * 60_000);
    const soon2 = new Date(nowMs + 12 * 60_000);
    const soon2End = new Date(soon2.getTime() + 30 * 60_000);

    await sweep(
      c,
      [
        makeEvent('dot-host', soon1, soon1End, { joinUrl: 'https://Meet.Google.COM./abc-defg-hij' }),
        makeEvent('empty-dots', soon2, soon2End, { joinUrl: 'https://.../room' }),
      ],
      new Date(nowMs - DAY_MS).toISOString(),
    );

    const next = await query<AgendaNext>('lan', 'meetings.agenda.next');
    expect(next.events).toHaveLength(2);
    expect(next.events.find((e) => e.title === 'Họp dot-host')?.joinHost).toBe('meet.google.com');
    expect(next.events.find((e) => e.title === 'Họp empty-dots')?.joinHost).toBeNull();
  });

  it('deduplicates Vietnamese NFD/NFC twin calendar invites across list, next, and suggest', async () => {
    const c1 = await connection('lan');
    const c2 = await connection('lan');
    const nowMs = Date.now();
    const twinStart = new Date(nowMs + 20 * 60_000);
    const twinEnd = new Date(twinStart.getTime() + 45 * 60_000);

    const nfdId = 'ho\u0323p-tua\u0302\u0300n-1';
    const nfcId = 'họp-tuần-1';
    expect(nfdId).not.toBe(nfcId);
    expect(nfdId.normalize('NFC')).toBe(nfcId);

    const fromIso = new Date(nowMs - DAY_MS).toISOString();
    await sweep(c1, [makeEvent(`  ${nfdId}  `, twinStart, twinEnd, { title: 'Họp tuần NFD' })], fromIso);
    await sweep(c2, [makeEvent(nfcId, twinStart, twinEnd, { title: 'Họp tuần NFC' })], fromIso);

    // Before linking: agendaNext sees one deduplicated event.
    const nextBefore = await query<AgendaNext>('lan', 'meetings.agenda.next');
    expect(nextBefore.events).toHaveLength(1);
    expect(nextBefore.events[0]?.title.startsWith('Họp tuần')).toBe(true);

    // Link the second twin copy (larger id) to a meeting far away in time so only the link (not time overlap) hides the twin.
    const twinRows = (
      await sqlAdmin<{ id: string }>(
        `SELECT id FROM ludy_meetings.calendar_agenda
         WHERE org_id = $1 AND starts_at = $2::timestamptz
         ORDER BY id ASC`,
        [orgId, twinStart.toISOString()],
      )
    ).rows;
    expect(twinRows).toHaveLength(2);
    const mLinked = await createMeetingRow('lan', {
      startedAt: new Date(nowMs - 10 * 3_600_000),
      endedAt: new Date(nowMs - 9 * 3_600_000),
      textRetentionDate: null,
    });
    await exec('lan', 'meetings.agenda.link', { agendaId: twinRows[1]?.id as string, meetingId: mLinked });

    // Upcoming list merges the NFD and NFC twins into one event keeping the linked copy.
    const upcoming = await query<AgendaList>('lan', 'meetings.agenda.list', { range: 'upcoming' });
    expect(upcoming.events).toHaveLength(1);
    expect(upcoming.events[0]?.meetingId).toBe(mLinked);

    // agendaNext hides both copies once one NFD/NFC twin is linked (no overlapping meeting exists yet).
    const nextAfter = await query<AgendaNext>('lan', 'meetings.agenda.next');
    expect(nextAfter.events).toEqual([]);

    // agendaSuggest for an overlapping recording does not suggest the unlinked NFD/NFC twin while its twin is linked.
    const mOverlap = await createMeetingRow('lan', { startedAt: twinStart, endedAt: twinEnd, textRetentionDate: null });
    const afterLinkSuggest = await query<AgendaSuggestion>('lan', 'meetings.agenda.suggest', { meetingId: mOverlap });
    expect(afterLinkSuggest).toEqual({ meetingId: mOverlap, linked: null, suggestion: null });

    // Once unlinked, the NFD and NFC raw rows merge into a single suggestion instead of cancelling each other out.
    await exec('lan', 'meetings.agenda.link', { agendaId: twinRows[1]?.id as string, meetingId: null });
    const afterUnlinkSuggest = await query<AgendaSuggestion>('lan', 'meetings.agenda.suggest', { meetingId: mOverlap });
    expect(afterUnlinkSuggest.linked).toBeNull();
    expect(afterUnlinkSuggest.suggestion?.title.startsWith('Họp tuần')).toBe(true);
  });
});
