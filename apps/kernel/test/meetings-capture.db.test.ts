// SPDX-License-Identifier: AGPL-3.0-only
// One meeting, one live capture (ADR-0055 slice 1, #4123) on a real database: a client that starts to record a call is a capture, a second capture of the same call is refused (naming the kind of client and
// since when, never a person, and leaving no meeting), a capture not heard from for 90 seconds is over, the person stopping ends it at once, and the call is the same under every spelling of its address and
// unrelated in another org. The calendar event of the member's own agenda is read for its address on the server. The refusal and the rows hold no address and no person.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CREATE = { title: 'Họp tuần', consentMethod: 'told_at_start' as const, visibility: 'attendees' as const, language: 'vi' as const, keepVideo: false };
interface Session {
  meeting_id: string;
  recorder_user_id: string;
  kind: string;
  agenda_id: string | null;
  meeting_key: string | null;
  ended_at: string | null;
  ended_reason: string | null;
}

suite('one meeting, one live capture (ADR-0055 slice 1, #4123)', () => {
  const dbName = `ludy_test_capture_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { ownerA: '', m1: '', m2: '', m3: '', m4: '', m5: '', m6: '', m7: '', ownerB: '', mB: '' };
  const tokens = { m1: randomUUID(), m1Two: randomUUID(), m1Desktop: randomUUID(), m2: randomUUID(), m2Desktop: randomUUID(), m3: randomUUID(), m3Two: randomUUID(), m4: randomUUID(), m5: randomUUID(), m6: randomUUID(), m7: randomUUID() };

  const app = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const ext = (userId: string, tokenId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', mfaAt: null, extension: { tokenId, scopes: ['meetings'], client: 'extension' } });
  const desk = (userId: string, tokenId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', mfaAt: null, extension: { tokenId, scopes: ['meetings'], client: 'desktop' } });
  // The start window of Ludy Desktop also reads the member's near events, which takes the agenda scope.
  const deskAgenda = (userId: string, tokenId: string): UserActor => ({ type: 'user', userId, aal: 'aal1', mfaAt: null, extension: { tokenId, scopes: ['meetings', 'agenda'], client: 'desktop' } });
  // Each test has its own calls, so what an earlier test left open never decides a later one.
  let call = 0;
  const meet = () => `abc-${String(1000 + call++).replace(/\d/g, (d) => 'abcdefghij'[Number(d)] as string).slice(0, 4)}-xyz`;
  const meetUrl = (code: string, tail = '') => `https://meet.google.com/${code}${tail}`;
  const keyOf = (org: string, code: string) => createHash('sha256').update(`${org}\ngoogle_meet\n${code}`).digest('hex');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const rows = <R extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<R>(text, params)).rows);
  const sessionsOf = (meetingId: string) =>
    rows<Session>('SELECT meeting_id, recorder_user_id, kind, agenda_id, meeting_key, ended_at::text, ended_reason FROM ludy_meetings.capture_session WHERE meeting_id = $1', [meetingId]);
  const meetingCount = async (userId: string) => Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE recorder_user_id = $1', [userId]))[0]!.n);

  const create = async (actor: UserActor, org: string, capture?: { agendaId?: string; joinUrl?: string }) =>
    (await runtime.execute<{ meetingId: string }>('meetings.meeting.create', { ...CREATE, ...(capture ? { capture } : {}) }, { actor, orgId: org })).meetingId;
  const beat = (actor: UserActor, org: string, meetingId: string, end?: boolean) =>
    runtime.execute<{ open: boolean }>('meetings.capture.heartbeat', { meetingId, ...(end === undefined ? {} : { end }) }, { actor, orgId: org });
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }
  // Ends every capture still open for these recorders, so what an earlier test left live never decides a later one.
  const endOpen = (...userIds: string[]) => rows("UPDATE ludy_meetings.capture_session SET ended_at = now(), ended_reason = 'stopped' WHERE recorder_user_id = ANY($1::uuid[]) AND ended_at IS NULL", [userIds]);
  // Sessions waiting for the recorder's advisory lock (the one capture_open, capture_beat and capture_detach take), counted by its key so another waiter in the cluster never counts; polled until `want` or 10 s.
  async function waitersOnLock(userId: string, want: number): Promise<number> {
    let waiting = 0;
    for (let i = 0; i < 100 && waiting < want; i++) {
      waiting = Number(
        (
          await rows<{ n: string }>(
            `SELECT count(*)::text AS n FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted AND ((classid::bigint << 32) | objid::bigint) = pg_catalog.hashtextextended('meetings.capture_open:' || $1::text || ':' || $2::text, 0)`,
            [orgA, userId],
          )
        )[0]!.n,
      );
      if (waiting < want) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return waiting;
  }
  const silence = (meetingId: string, seconds = 120) => rows("UPDATE ludy_meetings.capture_session SET last_seen_at = now() - ($2 || ' seconds')::interval WHERE meeting_id = $1", [meetingId, String(seconds)]);

  async function insertToken(orgId: string, userId: string, id: string, client: 'extension' | 'desktop' = 'extension') {
    await rows(
      `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by, client)
       VALUES ($1, $2, $3, $4, 'Test device', CASE WHEN $5 = 'desktop' THEN ARRAY['meetings', 'agenda'] ELSE ARRAY['meetings'] END::text[], now(), now() + interval '30 days', $3, $5)`,
      [orgId, id, userId, createHash('sha256').update(randomBytes(32)).digest(), client],
    );
  }
  // An event of the member's own calendar, with the join address the sweep would have read.
  async function agendaEvent(orgId: string, userId: string, joinUrl: string | null, startsInMinutes = 0, hours = 1) {
    // A member has one calendar connection: made on the first event, used for the rest.
    const existing = await rows<{ id: string }>('SELECT id FROM ludy_kernel.calendar_connection WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
    const connection = existing[0]?.id ?? randomUUID();
    const event = randomUUID();
    if (!existing[0]) {
      await rows(
        `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
         VALUES ($1, $2, $3, 'google', $4, 'test', '{}', true)`,
        [orgId, connection, userId, `${connection}@calendar.test`],
      );
    }
    await rows(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url)
       VALUES ($1, $2, $3, $4, $5, 'Họp khách', now() + ($7 || ' minutes')::interval, now() + ($7 || ' minutes')::interval + ($8 || ' hours')::interval, 'Asia/Ho_Chi_Minh', $6)`,
      [orgId, event, connection, userId, `ext-${event}`, joinUrl, String(startsInMinutes), String(hours)],
    );
    return event;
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
    const pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) users[key] = await upsertIdentity(db, { issuer: 'capture', subject: key, email: `${key}@capture.test`, name: null });
    orgA = (await createOrg(runtime, app(users.ownerA), 'Org A')).orgId;
    orgB = (await createOrg(runtime, app(users.ownerB), 'Org B')).orgId;
    await rows(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($4, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'member'), ($1, $8, 'member'), ($1, $9, 'member'), ($1, $10, 'member')`, [orgA, users.m1, users.m2, orgB, users.mB, users.m3, users.m4, users.m5, users.m6, users.m7]);
    await insertToken(orgA, users.m1, tokens.m1);
    await insertToken(orgA, users.m1, tokens.m1Two);
    await insertToken(orgA, users.m1, tokens.m1Desktop, 'desktop');
    await insertToken(orgA, users.m2, tokens.m2);
    await insertToken(orgA, users.m2, tokens.m2Desktop, 'desktop');
    for (const name of ['m3', 'm4', 'm5', 'm6', 'm7'] as const) await insertToken(orgA, users[name], tokens[name], 'desktop');
    await insertToken(orgA, users.m3, tokens.m3Two, 'desktop');
  }, 300_000);

  // The recorder rule (#5917) is one live capture per member, so what an earlier test left live must never decide a later one: each test starts with every capture over.
  beforeEach(async () => {
    if (ADMIN) await endOpen(...Object.values(users));
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('an extension token is always a capture, with nothing said of its call; once the first is over the next one starts', async () => {
    const first = await create(ext(users.m1, tokens.m1), orgA);
    const [row, ...more] = await sessionsOf(first);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ kind: 'extension', recorder_user_id: users.m1, agenda_id: null, meeting_key: null, ended_at: null, ended_reason: null });
    // Two at once on one recorder are one call at a time (#5917): refused while the first is live, as the recorder's own.
    expect((await refusal(create(ext(users.m1, tokens.m1Two), orgA))).code).toBe('CAPTURE_ALREADY_RUNNING');
    await beat(ext(users.m1, tokens.m1), orgA, first, true);
    const second = await create(ext(users.m1, tokens.m1Two), orgA);
    expect((await sessionsOf(second))[0]).toMatchObject({ kind: 'extension', recorder_user_id: users.m1, ended_at: null });
  });

  it('the app is a capture only when it says so, and the address is read into a hash that is all that is stored', async () => {
    const plain = await create(app(users.m1), orgA);
    expect(await sessionsOf(plain)).toEqual([]);
    const code = meet();
    const meetingId = await create(app(users.m1), orgA, { joinUrl: meetUrl(code, '?authuser=1') });
    const [row] = await sessionsOf(meetingId);
    expect(row).toMatchObject({ kind: 'app', meeting_key: keyOf(orgA, code), agenda_id: null, ended_at: null });
    // Nothing of the address is kept: not in the row, not in the audit of the start.
    const stored = (await rows<{ j: string }>('SELECT to_jsonb(s)::text AS j FROM ludy_meetings.capture_session s WHERE meeting_id = $1', [meetingId]))[0]!.j;
    expect(stored).not.toContain('meet.google.com');
    expect(stored).not.toContain(code);
    const audit = JSON.stringify((await rows('SELECT detail FROM ludy_kernel.audit_event WHERE command = $1 AND detail->>$2 = $3', ['meetings.meeting.create', 'meetingId', meetingId]))[0]);
    expect(audit).not.toContain('meet.google.com');
    expect(audit).not.toContain(code);
  });

  it('a second capture of the same call is refused, in any spelling of its address, by anyone in the org: the kind and the time only to an attendee, no person, and no meeting left behind', async () => {
    const code = meet();
    const first = await create(app(users.m1), orgA, { joinUrl: meetUrl(code) });
    const [row] = await sessionsOf(first);
    const since = (await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [first]))[0]!.s;
    const before = await meetingCount(users.m2);
    // One after the other: a started promise that is refused must have its refusal awaited at once.
    for (const attempt of [() => create(app(users.m2), orgA, { joinUrl: meetUrl(code.toUpperCase(), '/?hs=179&authuser=2') }), () => create(ext(users.m2, tokens.m2), orgA, { joinUrl: meetUrl(code, '/') })]) {
      const error = await refusal(attempt());
      expect(error.code).toBe('CAPTURE_ALREADY_RUNNING');
      expect(error.status).toBe(409);
      // A member who only knows the join address is refused the same way but is not told who holds the call or since when (#4538).
      expect(error.details).toBeUndefined();
      const said = JSON.stringify({ message: error.message, details: error.details });
      for (const secret of [users.m1, users.m2, first, code, 'meet.google.com', row!.meeting_key as string, 'app', since]) expect(said).not.toContain(secret);
    }
    // An attendee (the member's own calendar event for this call) is told the kind and the time, and nothing else: no person, no meeting and no address.
    const invite = await agendaEvent(orgA, users.m2, meetUrl(code, '?authuser=5'));
    const attendee = await refusal(create(app(users.m2), orgA, { agendaId: invite }));
    expect(attendee.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(attendee.status).toBe(409);
    expect(attendee.details).toEqual({ kind: 'app', since: new Date(since).toISOString() });
    const told = JSON.stringify({ message: attendee.message, details: attendee.details });
    for (const secret of [users.m1, users.m2, first, code, 'meet.google.com', row!.meeting_key as string]) expect(told).not.toContain(secret);
    // An event that is the member's but is another call proves nothing about this one: the address the client sends decides the call, and the refusal stays plain.
    const elsewhere = await agendaEvent(orgA, users.m2, meetUrl(meet()));
    const unrelated = await refusal(create(app(users.m2), orgA, { agendaId: elsewhere, joinUrl: meetUrl(code) }));
    expect(unrelated.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(unrelated.details).toBeUndefined();
    // The refused starts rolled back with their meetings.
    expect(await meetingCount(users.m2)).toBe(before);
    // The holder is untouched.
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_at: null, ended_reason: null });
  });

  it('the same call in another org is another call', async () => {
    const code = meet();
    const inA = await create(app(users.m1), orgA, { joinUrl: meetUrl(code) });
    const inB = await create(app(users.mB), orgB, { joinUrl: meetUrl(code) });
    const [a] = await sessionsOf(inA);
    const [b] = await sessionsOf(inB);
    expect(a!.meeting_key).toBe(keyOf(orgA, code));
    expect(b!.meeting_key).toBe(keyOf(orgB, code));
    expect(a!.meeting_key).not.toBe(b!.meeting_key);
  });

  it('a capture not heard from for 90 seconds is over when the call is started again; the first recorder is told and nothing of its recording is touched; it takes the call back when nothing holds it', async () => {
    const code = meet();
    const m1 = app(users.m1);
    const m2 = app(users.m2);
    const first = await create(m1, orgA, { joinUrl: meetUrl(code) });
    expect(await beat(m1, orgA, first)).toEqual({ open: true });
    // Heard from a moment ago: the call is held. Then 2 minutes of silence: it is free.
    await refusal(create(m2, orgA, { joinUrl: meetUrl(code) }));
    await silence(first);
    const second = await create(m2, orgA, { joinUrl: meetUrl(code) });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'lost' });
    expect((await sessionsOf(second))[0]).toMatchObject({ ended_reason: null, kind: 'app' });
    // The first recorder is still recording: its heartbeat says the capture no longer holds the call, and its meeting is untouched.
    expect(await beat(m1, orgA, first)).toEqual({ open: false });
    expect((await rows<{ ended_at: string | null }>('SELECT ended_at::text FROM ludy_meetings.meeting WHERE id = $1', [first]))[0]).toEqual({ ended_at: null });
    // Once the second capture ends, the first takes the call back with its next heartbeat.
    expect(await beat(m2, orgA, second, true)).toEqual({ open: false });
    expect(await beat(m1, orgA, first)).toEqual({ open: true });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_at: null, ended_reason: null });
  });

  it('a late heartbeat cannot take the call back for a recording that is over', async () => {
    const code = meet();
    const m1 = app(users.m1);
    const m2 = app(users.m2);
    const first = await create(m1, orgA, { joinUrl: meetUrl(code) });
    await silence(first);
    const second = await create(m2, orgA, { joinUrl: meetUrl(code) });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'lost' });
    // The first recording ends (reported stopped): its capture is finished with that reason, not left as lost.
    await runtime.execute('meetings.meeting.recording_stopped', { meetingId: first }, { actor: m1, orgId: orgA });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'stopped' });
    await beat(m2, orgA, second, true);
    // A heartbeat still in flight arrives after: the call stays free, the finished capture stays finished.
    expect(await beat(m1, orgA, first)).toEqual({ open: false });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'stopped' });
    const third = await create(m2, orgA, { joinUrl: meetUrl(code) });
    expect((await sessionsOf(third))[0]).toMatchObject({ ended_reason: null });
  });

  it('the person stopping ends the capture at once, and so does the report that a recording stopped', async () => {
    const code = meet();
    const m1 = app(users.m1);
    const first = await create(m1, orgA, { joinUrl: meetUrl(code) });
    await beat(m1, orgA, first, true);
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'stopped' });
    // A new recording of the same call, a second later, is not refused by the one that just ended.
    const again = await create(m1, orgA, { joinUrl: meetUrl(code) });
    await runtime.execute('meetings.meeting.recording_stopped', { meetingId: again }, { actor: m1, orgId: orgA });
    expect((await sessionsOf(again))[0]).toMatchObject({ ended_reason: 'stopped' });
    const third = await create(m1, orgA, { joinUrl: meetUrl(code) });
    expect((await sessionsOf(third))[0]).toMatchObject({ ended_reason: null });
  });

  it('only the recorder sends the heartbeat, and a token only for the meetings it created', async () => {
    const meetingId = await create(ext(users.m1, tokens.m1), orgA);
    const other = await refusal(beat(app(users.m2), orgA, meetingId));
    expect(['MEETING_NOT_FOUND', 'FORBIDDEN']).toContain(other.code);
    const otherToken = await refusal(beat(ext(users.m1, tokens.m1Two), orgA, meetingId));
    expect(otherToken.code).toBe('MEETING_NOT_FOUND');
    // The recorder's own token and the recorder in the app both reach it.
    expect(await beat(ext(users.m1, tokens.m1), orgA, meetingId)).toEqual({ open: true });
    expect(await beat(app(users.m1), orgA, meetingId)).toEqual({ open: true });
  });

  it('the calendar event of the member: its address gives the call when the client sends none, and an event that is not the member\'s is left out', async () => {
    const code = meet();
    const m1 = app(users.m1);
    const m2 = app(users.m2);
    const mine = await agendaEvent(orgA, users.m1, meetUrl(code));
    const theirs = await agendaEvent(orgA, users.m2, meetUrl(code, '?authuser=3'));
    const first = await create(m1, orgA, { agendaId: mine });
    expect((await sessionsOf(first))[0]).toMatchObject({ agenda_id: mine, meeting_key: keyOf(orgA, code), ended_at: null });
    // The other member's own event is the same call: refused, though the client sent no address at all.
    expect((await refusal(create(m2, orgA, { agendaId: theirs }))).code).toBe('CAPTURE_ALREADY_RUNNING');
    // An event id that is another member's is ignored, not refused and not used: here it names another call, and the capture opens without it.
    const other = meet();
    const foreign = await create(m2, orgA, { agendaId: mine, joinUrl: meetUrl(other) });
    expect((await sessionsOf(foreign))[0]).toMatchObject({ agenda_id: null, meeting_key: keyOf(orgA, other) });
    // An event with no address still holds its own identity: a second capture of that very event is refused.
    await endOpen(users.m1);
    const bare = await agendaEvent(orgA, users.m1, null);
    const bareFirst = await create(m1, orgA, { agendaId: bare });
    expect((await sessionsOf(bareFirst))[0]).toMatchObject({ agenda_id: bare, meeting_key: null });
    expect((await refusal(create(m1, orgA, { agendaId: bare }))).code).toBe('CAPTURE_ALREADY_RUNNING');
  });

  it('a start with an unreadable address or an unknown event opens a capture that conflicts with nothing', async () => {
    const m1 = app(users.m1);
    const a = await create(m1, orgA, { joinUrl: 'https://calendar.google.com/calendar/event?eid=abc' });
    expect((await sessionsOf(a))[0]).toMatchObject({ agenda_id: null, meeting_key: null, ended_at: null });
    // It names no call, so it conflicts with no other call (the recorder rule, #5917, is about the recorder, tested apart): the same member's next capture starts once this one is over.
    await endOpen(users.m1);
    const b = await create(m1, orgA, { agendaId: randomUUID() });
    expect((await sessionsOf(b))[0]).toMatchObject({ agenda_id: null, meeting_key: null, ended_at: null });
  });

  it('marks a desktop token capture as kind desktop and reports desktop on 409 CAPTURE_ALREADY_RUNNING (#4516)', async () => {
    // A desktop start that names nothing is the same call as the recorder's other live capture (#5825): the earlier tests' captures of this member are over here.
    await endOpen(users.m1, users.m2);
    const bare = await create(desk(users.m1, tokens.m1Desktop), orgA);
    expect((await sessionsOf(bare))[0]).toMatchObject({ kind: 'desktop', ended_at: null });
    expect(await beat(desk(users.m1, tokens.m1Desktop), orgA, bare)).toEqual({ open: true });
    await beat(desk(users.m1, tokens.m1Desktop), orgA, bare, true);
    expect((await sessionsOf(bare))[0]).toMatchObject({ kind: 'desktop', ended_reason: 'stopped' });

    const code = meet();
    const first = await create(desk(users.m1, tokens.m1Desktop), orgA, { joinUrl: meetUrl(code) });
    const since = (await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [first]))[0]!.s;
    const before = await meetingCount(users.m2);
    const invite = await agendaEvent(orgA, users.m2, meetUrl(code, '?authuser=7'));
    for (const contender of [app(users.m2), ext(users.m2, tokens.m2)]) {
      const denied = await refusal(create(contender, orgA, { agendaId: invite }));
      expect(denied.code).toBe('CAPTURE_ALREADY_RUNNING');
      expect(denied.status).toBe(409);
      expect(denied.details).toEqual({ kind: 'desktop', since: new Date(since).toISOString() });
    }
    expect(await meetingCount(users.m2)).toBe(before);

    // And a desktop contender conflicts cleanly with an open app capture and names 'app'.
    await beat(desk(users.m1, tokens.m1Desktop), orgA, first, true);
    const appHold = await create(app(users.m1), orgA, { joinUrl: meetUrl(code) });
    const appSince = (await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [appHold]))[0]!.s;
    const deniedDesk = await refusal(create(desk(users.m2, tokens.m2Desktop), orgA, { agendaId: invite }));
    expect(deniedDesk.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(deniedDesk.details).toEqual({ kind: 'app', since: new Date(appSince).toISOString() });
    expect(await meetingCount(users.m2)).toBe(before);
  });

  it('a desktop capture that names nothing is refused while the same recorder has any other live capture, however long ago it began: with its own kind and time, no meeting left, never another recorder\'s (#5825)', async () => {
    await endOpen(users.m1, users.m2);
    const m1 = desk(users.m1, tokens.m1Desktop);
    const first = await create(m1, orgA);
    const since = (await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [first]))[0]!.s;
    const before = await meetingCount(users.m1);
    // The same recorder again, on the desktop: one call.
    const again = await refusal(create(m1, orgA));
    expect(again.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(again.status).toBe(409);
    expect(again.details).toEqual({ kind: 'desktop', since: new Date(since).toISOString(), own: true });
    expect(await meetingCount(users.m1)).toBe(before);
    // Another recorder's desktop capture that names nothing is another call, and is told nothing of the first.
    const other = await create(desk(users.m2, tokens.m2Desktop), orgA);
    expect((await sessionsOf(other))[0]).toMatchObject({ kind: 'desktop', recorder_user_id: users.m2, ended_at: null });
    // The extension is refused too while the recorder's desktop capture is live (#5917), told as the recorder's own.
    const viaExtension = await refusal(create(ext(users.m1, tokens.m1), orgA));
    expect(viaExtension.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(viaExtension.details).toEqual({ kind: 'desktop', since: new Date(since).toISOString(), own: true });
    // Not a capture that is over: stopped, or silent for 90 seconds, each lets the next start through.
    await beat(m1, orgA, first, true);
    await endOpen(users.m1);
    const second = await create(m1, orgA);
    expect((await sessionsOf(second))[0]).toMatchObject({ kind: 'desktop', ended_at: null });
    await silence(second);
    const third = await create(m1, orgA);
    expect((await sessionsOf(third))[0]).toMatchObject({ ended_at: null });
    // A long call is still one call: the live capture is refused against however old it is.
    await rows("UPDATE ludy_meetings.capture_session SET started_at = now() - interval '3 hours' WHERE meeting_id = $1", [third]);
    expect((await refusal(create(m1, orgA))).code).toBe('CAPTURE_ALREADY_RUNNING');
    // It is refused against the recorder's live capture of any kind: the extension on a Meet tab, then the desktop for the same member.
    await endOpen(users.m1);
    const code = meet();
    const tab = await create(ext(users.m1, tokens.m1), orgA, { joinUrl: meetUrl(code) });
    const tabSince = (await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [tab]))[0]!.s;
    const beside = await refusal(create(m1, orgA));
    expect(beside.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(beside.details).toEqual({ kind: 'extension', since: new Date(tabSince).toISOString(), own: true });
  });

  it('the app restarting a few minutes into a call: refused while the first capture is still heard from, taken over once it has been silent for 90 seconds (#5825)', async () => {
    await endOpen(users.m1);
    const m1 = desk(users.m1, tokens.m1Desktop);
    const started = await create(m1, orgA);
    // 6 minutes into the call the app restarts and starts again: the first capture beat a moment ago.
    await rows("UPDATE ludy_meetings.capture_session SET started_at = now() - interval '6 minutes' WHERE meeting_id = $1", [started]);
    expect((await refusal(create(m1, orgA))).code).toBe('CAPTURE_ALREADY_RUNNING');
    // The old process never beats again: after 90 seconds the new start is let through and the old capture is over.
    await silence(started);
    const restarted = await create(m1, orgA);
    expect((await sessionsOf(started))[0]).toMatchObject({ ended_reason: 'lost' });
    expect((await sessionsOf(restarted))[0]).toMatchObject({ ended_reason: null });
  });

  it('the recorder rule covers the extension and the app too: a start of any kind is refused while the same recorder has another live capture, told as their own, never another recorder\'s (#5917)', async () => {
    await endOpen(users.m1, users.m2);
    const sinceOf = async (id: string) => new Date((await rows<{ s: string }>('SELECT started_at AS s FROM ludy_meetings.capture_session WHERE meeting_id = $1', [id]))[0]!.s).toISOString();
    // An extension capture that names nothing, then an app start, a desktop start and a second tab of the same member.
    const m1ext = ext(users.m1, tokens.m1);
    const tab = await create(m1ext, orgA);
    const tabSince = await sinceOf(tab);
    const before = await meetingCount(users.m1);
    const viaApp = await refusal(create(app(users.m1), orgA, {}));
    expect(viaApp.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(viaApp.status).toBe(409);
    expect(viaApp.details).toEqual({ kind: 'extension', since: tabSince, own: true });
    expect((await refusal(create(desk(users.m1, tokens.m1Desktop), orgA))).details).toEqual({ kind: 'extension', since: tabSince, own: true });
    expect((await refusal(create(m1ext, orgA, { joinUrl: meetUrl(meet()) }))).details).toEqual({ kind: 'extension', since: tabSince, own: true });
    // A start that names an address, an app one, is the recorder's own capture to be told of as well, whatever it named.
    expect((await refusal(create(app(users.m1), orgA, { joinUrl: meetUrl(meet()) }))).details).toEqual({ kind: 'extension', since: tabSince, own: true });
    // No meeting is left by a refused start.
    expect(await meetingCount(users.m1)).toBe(before);
    // The other way round: an app capture holds the recorder, then the extension and the desktop are refused.
    await beat(m1ext, orgA, tab, true);
    const inApp = await create(app(users.m1), orgA, {});
    expect((await sessionsOf(inApp))[0]).toMatchObject({ kind: 'app', ended_at: null });
    const appSince = await sinceOf(inApp);
    expect((await refusal(create(m1ext, orgA))).details).toEqual({ kind: 'app', since: appSince, own: true });
    expect((await refusal(create(desk(users.m1, tokens.m1Desktop), orgA))).details).toEqual({ kind: 'app', since: appSince, own: true });
    // Another recorder's start is another call: it opens, and is told nothing of the first.
    const other = await create(ext(users.m2, tokens.m2), orgA);
    expect((await sessionsOf(other))[0]).toMatchObject({ kind: 'extension', recorder_user_id: users.m2, ended_at: null });
    // Stopped, or silent for 90 seconds, each lets the next start through, whatever the kinds; the silent one is over.
    await beat(app(users.m1), orgA, inApp, true);
    const next = await create(m1ext, orgA);
    expect((await sessionsOf(next))[0]).toMatchObject({ kind: 'extension', ended_at: null });
    await silence(next);
    const afterSilence = await create(app(users.m1), orgA, {});
    expect((await sessionsOf(next))[0]).toMatchObject({ ended_reason: 'lost' });
    expect((await sessionsOf(afterSilence))[0]).toMatchObject({ kind: 'app', ended_at: null });
  });

  it('a late heartbeat of a silent extension or app capture is not taken back while the recorder has another live capture, and is once they have none (#5917)', async () => {
    await endOpen(users.m1);
    const m1ext = ext(users.m1, tokens.m1);
    const first = await create(m1ext, orgA);
    await silence(first);
    // Silent for 2 minutes: not live, so an app start is let through and the silent one is over.
    const second = await create(app(users.m1), orgA, {});
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'lost' });
    // The extension's heartbeat resumes: it does not take the call back while the app capture is live, and it never leaves two open.
    expect(await beat(m1ext, orgA, first)).toEqual({ open: false });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_reason: 'lost' });
    expect(Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.capture_session WHERE recorder_user_id = $1 AND ended_at IS NULL', [users.m1]))[0]!.n)).toBe(1);
    // Once the app capture ends, the next heartbeat takes the call back, as any lost capture does.
    expect(await beat(app(users.m1), orgA, second, true)).toEqual({ open: false });
    expect(await beat(m1ext, orgA, first)).toEqual({ open: true });
    expect((await sessionsOf(first))[0]).toMatchObject({ ended_at: null, ended_reason: null });
  });

  it('an extension and an app start of one recorder that race are serialized by the recorder\'s lock: exactly one opens, the other is told it is the recorder\'s own (#5917)', async () => {
    await endOpen(users.m1);
    const before = await meetingCount(users.m1);
    // The lock is held from a second connection, so both starts are known to be waiting on it before either may look.
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let results: Array<'opened' | DomainError> = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || $1::text || ':' || $2::text, 0))`, [orgA, users.m1]);
      const settle = (promise: Promise<string>) => promise.then(() => 'opened' as const, (e: unknown) => e as DomainError);
      const starts = [settle(create(ext(users.m1, tokens.m1), orgA)), settle(create(app(users.m1), orgA, {}))];
      expect(await waitersOnLock(users.m1, 2)).toBe(2);
      await holder.query('COMMIT');
      results = await Promise.all(starts);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(results.filter((r) => r === 'opened')).toHaveLength(1);
    const refused = results.filter((r): r is DomainError => r !== 'opened');
    expect(refused).toHaveLength(1);
    expect(refused[0]!.code).toBe('CAPTURE_ALREADY_RUNNING');
    expect(refused[0]!.details).toMatchObject({ own: true });
    expect(await meetingCount(users.m1)).toBe(before + 1);
    expect(Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.capture_session WHERE recorder_user_id = $1 AND ended_at IS NULL', [users.m1]))[0]!.n)).toBe(1);
  });

  it('the sweep of a start ends the recorder\'s own silent captures only: another member\'s silent capture of another call is left as it is (#5917)', async () => {
    await endOpen(users.m1, users.m2);
    const theirs = await create(ext(users.m2, tokens.m2), orgA);
    await silence(theirs);
    const mine = await create(ext(users.m1, tokens.m1), orgA);
    await silence(mine);
    // m1 starts again, of another call: its own silent capture is over, the other member's silent one is not touched.
    const next = await create(app(users.m1), orgA, { joinUrl: meetUrl(meet()) });
    expect((await sessionsOf(mine))[0]).toMatchObject({ ended_reason: 'lost' });
    expect((await sessionsOf(theirs))[0]).toMatchObject({ ended_at: null, ended_reason: null });
    expect((await sessionsOf(next))[0]).toMatchObject({ kind: 'app', ended_at: null });
    // The other member's heartbeat still reaches its own capture.
    expect(await beat(ext(users.m2, tokens.m2), orgA, theirs)).toEqual({ open: true });
  });

  it('two desktop starts of one recorder that race, naming nothing, are serialized by the recorder\'s lock: exactly one opens (#5825)', async () => {
    await endOpen(users.m1);
    const m1 = desk(users.m1, tokens.m1Desktop);
    const before = await meetingCount(users.m1);
    // The lock is held from a second connection, so both starts are known to be waiting on it at the same time before either may look.
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || $1::text || ':' || $2::text, 0))`, [orgA, users.m1]);
      const starts = [create(m1, orgA).then(() => 'opened' as const, (e: unknown) => e as DomainError), create(m1, orgA).then(() => 'opened' as const, (e: unknown) => e as DomainError)];
      expect(await waitersOnLock(users.m1, 2)).toBe(2);
      await holder.query('COMMIT');
      const results = await Promise.all(starts);
      expect(results.filter((r) => r === 'opened')).toHaveLength(1);
      const refused = results.filter((r): r is DomainError => r !== 'opened');
      expect(refused).toHaveLength(1);
      expect(refused[0]!.code).toBe('CAPTURE_ALREADY_RUNNING');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
    expect(await meetingCount(users.m1)).toBe(before + 1);
    expect(Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.capture_session WHERE recorder_user_id = $1 AND ended_at IS NULL', [users.m1]))[0]!.n)).toBe(1);
  });

  it('a heartbeat of a keyless desktop capture waits for the recorder\'s lock, so it cannot land between a start\'s check and its sweep (#5825)', async () => {
    await endOpen(users.m1);
    const m1 = desk(users.m1, tokens.m1Desktop);
    const live = await create(m1, orgA);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || $1::text || ':' || $2::text, 0))`, [orgA, users.m1]);
      const heartbeat = beat(m1, orgA, live);
      expect(await waitersOnLock(users.m1, 1)).toBe(1);
      await holder.query('COMMIT');
      expect(await heartbeat).toEqual({ open: true });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });

  it('a silent keyless desktop capture is ended when the recorder starts another, and its late heartbeat does not leave two open (#5825)', async () => {
    await endOpen(users.m1);
    const m1 = desk(users.m1, tokens.m1Desktop);
    const lost = await create(m1, orgA);
    await silence(lost);
    // Silent for 2 minutes: not live, so the recorder may start again; the silent one is over.
    const current = await create(m1, orgA);
    expect((await sessionsOf(lost))[0]).toMatchObject({ ended_reason: 'lost' });
    expect((await sessionsOf(current))[0]).toMatchObject({ ended_reason: null });
    // Its heartbeat resumes (the laptop woke): it does not take the call back while the other is live, and its recording is untouched.
    expect(await beat(m1, orgA, lost)).toEqual({ open: false });
    expect((await sessionsOf(lost))[0]).toMatchObject({ ended_reason: 'lost' });
    expect(Number((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.capture_session WHERE recorder_user_id = $1 AND ended_at IS NULL', [users.m1]))[0]!.n)).toBe(1);
    // Once the other one ends, it takes the call back with its next heartbeat, as any lost capture does.
    expect(await beat(m1, orgA, current, true)).toEqual({ open: false });
    expect(await beat(m1, orgA, lost)).toEqual({ open: true });
    expect((await sessionsOf(lost))[0]).toMatchObject({ ended_at: null, ended_reason: null });
  });

  it('a desktop start that names nothing is not given a calendar event: taking one needs the person to confirm it (ADR-0055 3.1 item 3, #5830)', async () => {
    await agendaEvent(orgA, users.m3, meetUrl(meet()));
    const meetingId = await create(desk(users.m3, tokens.m3), orgA);
    expect((await sessionsOf(meetingId))[0]).toMatchObject({ kind: 'desktop', agenda_id: null, meeting_key: null, ended_at: null });
    await endOpen(users.m3);
  });

  const suggest = (actor: UserActor) => runtime.query<{ enabled: boolean; events: Array<{ id: string; title: string; joinHost: string | null }>; suggestedId: string | null }>('meetings.capture.suggest', {}, { actor, orgId: orgA });

  it('the start window is offered the recorder\'s own near events with ids, and the one to ask about only when it is the only one that starts within 15 minutes (#5830)', async () => {
    // No calendar read at all: nothing to offer.
    expect(await suggest(deskAgenda(users.m7, tokens.m7))).toEqual({ enabled: false, events: [], suggestedId: null });
    // One event starting now: offered and suggested; the address is told as its host only.
    const code = meet();
    const one = await agendaEvent(orgA, users.m4, meetUrl(code));
    const answer = await suggest(deskAgenda(users.m4, tokens.m4));
    expect(answer).toMatchObject({ enabled: true, suggestedId: one });
    expect(answer.events).toHaveLength(1);
    expect(answer.events[0]).toMatchObject({ id: one, joinHost: 'meet.google.com' });
    expect(JSON.stringify(answer)).not.toContain(code);
    // Two events near: both are offered, none is suggested. One 25 minutes ahead is offered but is not a suggestion by itself.
    const a = await agendaEvent(orgA, users.m5, meetUrl(meet()));
    const b = await agendaEvent(orgA, users.m5, meetUrl(meet()), 5);
    const two = await suggest(deskAgenda(users.m5, tokens.m5));
    expect(two.events.map((e) => e.id).sort()).toEqual([a, b].sort());
    expect(two.suggestedId).toBeNull();
    const later = await agendaEvent(orgA, users.m6, meetUrl(meet()), 25);
    const ahead = await suggest(deskAgenda(users.m6, tokens.m6));
    expect(ahead).toMatchObject({ enabled: true, suggestedId: null });
    expect(ahead.events.map((e) => e.id)).toEqual([later]);
    // Not offered: more than 30 minutes ahead, a block of more than 12 hours, one already linked to a meeting, and another member's.
    await agendaEvent(orgA, users.m6, meetUrl(meet()), 90);
    await agendaEvent(orgA, users.m6, meetUrl(meet()), -60, 24);
    const linked = await agendaEvent(orgA, users.m6, meetUrl(meet()));
    await rows('UPDATE ludy_meetings.calendar_agenda SET meeting_id = $2 WHERE id = $1', [linked, await create(app(users.m6), orgA)]);
    expect((await suggest(deskAgenda(users.m6, tokens.m6))).events.map((e) => e.id)).toEqual([later]);
    // The app (a member's session) may ask; a browser extension token with the agenda scope may not; a desktop token without it may not.
    expect((await suggest(app(users.m4))).suggestedId).toBe(one);
    const browser: UserActor = { type: 'user', userId: users.m1, aal: 'aal1', mfaAt: null, extension: { tokenId: tokens.m1, scopes: ['agenda'], client: 'extension' } };
    expect((await refusal(suggest(browser))).code).toBe('FORBIDDEN');
    const noScope: UserActor = { type: 'user', userId: users.m4, aal: 'aal1', mfaAt: null, extension: { tokenId: tokens.m4, scopes: ['meetings'], client: 'desktop' } };
    expect((await refusal(suggest(noScope))).code).toBe('FORBIDDEN');
    // A read is audited naming the reader, never a title.
    const audits = await rows<{ detail: unknown }>("SELECT detail FROM ludy_kernel.audit_event WHERE command = 'meetings.capture.suggest' AND org_id = $1", [orgA]);
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain('Họp khách');
  });

  it('a desktop start that names an event must name one of the recorder\'s near events: it is then the capture\'s call; any other id is refused alike and leaves no meeting (#5830)', async () => {
    await endOpen(users.m3, users.m4, users.m5, users.m6);
    const code = meet();
    // m3 confirms its event: the capture's identity is the event and its address, and the audit says an event was confirmed (an id, no title, no address).
    const mine = await agendaEvent(orgA, users.m3, meetUrl(code, '?authuser=1'));
    const confirmed = await create(desk(users.m3, tokens.m3), orgA, { agendaId: mine });
    expect((await sessionsOf(confirmed))[0]).toMatchObject({ kind: 'desktop', agenda_id: mine, meeting_key: keyOf(orgA, code), ended_at: null });
    const audit = (await rows<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE command = 'meetings.meeting.create' AND detail->>'meetingId' = $1", [confirmed]))[0]!.detail;
    expect(audit).toMatchObject({ capture: 'desktop', eventConfirmed: true });
    expect(JSON.stringify(audit)).not.toContain(code);
    await endOpen(users.m3);
    // Refused alike (422 CAPTURE_EVENT_NOT_NEAR, no meeting): another member's event, an unknown id, one more than 30 minutes ahead, a long block, an event already linked.
    const before = await meetingCount(users.m3);
    const others = await agendaEvent(orgA, users.m4, meetUrl(meet()));
    const far = await agendaEvent(orgA, users.m3, meetUrl(meet()), 120);
    const day = await agendaEvent(orgA, users.m3, meetUrl(meet()), -30, 24);
    const done = await agendaEvent(orgA, users.m3, meetUrl(meet()));
    await rows('UPDATE ludy_meetings.calendar_agenda SET meeting_id = $2 WHERE id = $1', [done, await create(app(users.m3), orgA)]);
    const afterApp = await meetingCount(users.m3);
    for (const agendaId of [others, randomUUID(), far, day, done]) {
      const refused = await refusal(create(desk(users.m3, tokens.m3), orgA, { agendaId }));
      expect(refused.code).toBe('CAPTURE_EVENT_NOT_NEAR');
      expect(refused.status).toBe(422);
    }
    expect(await meetingCount(users.m3)).toBe(afterApp);
    expect(afterApp).toBe(before + 1);
    // The extension and the app keep ignoring an id that is not theirs (slice 1).
    const app1 = await create(app(users.m3), orgA, { agendaId: others });
    expect((await sessionsOf(app1))[0]).toMatchObject({ agenda_id: null });
  });

  it('the recorder rule also holds for a desktop start that names an event or an address: a keyless capture that is live blocks it (#5830)', async () => {
    await endOpen(users.m1, users.m2);
    await rows('DELETE FROM ludy_meetings.calendar_agenda WHERE user_id = $1', [users.m2]);
    const m2 = desk(users.m2, tokens.m2Desktop);
    const keyless = await create(m2, orgA);
    const event = await agendaEvent(orgA, users.m2, meetUrl(meet()));
    expect((await refusal(create(m2, orgA, { agendaId: event }))).code).toBe('CAPTURE_ALREADY_RUNNING');
    expect((await refusal(create(m2, orgA, { joinUrl: meetUrl(meet()) }))).code).toBe('CAPTURE_ALREADY_RUNNING');
    await beat(m2, orgA, keyless, true);
    const named = await create(m2, orgA, { agendaId: event });
    expect((await sessionsOf(named))[0]).toMatchObject({ agenda_id: event, ended_at: null });
  });

  it('"Không phải cuộc họp này": the recorder detaches the event; the capture keeps recording, a teammate\'s capture of that call is no longer refused, and no one else can detach it (#5830)', async () => {
    await endOpen(users.m3, users.m4);
    const code = meet();
    const m3 = desk(users.m3, tokens.m3);
    const m4 = desk(users.m4, tokens.m4);
    const mine = await agendaEvent(orgA, users.m3, meetUrl(code, '?authuser=1'));
    const theirs = await agendaEvent(orgA, users.m4, meetUrl(code, '?authuser=2'));
    const wrong = await create(m3, orgA, { agendaId: mine });
    // The teammate's real capture of the same call is refused while the wrong one holds it.
    expect((await refusal(create(m4, orgA, { agendaId: theirs }))).code).toBe('CAPTURE_ALREADY_RUNNING');
    // Only the recorder, and only through the token that created the meeting. Not the recorder: the meeting is hidden from them (attendees only), so it is answered as one that does not exist, and always so.
    expect((await refusal(runtime.execute('meetings.capture.detach_event', { meetingId: wrong }, { actor: m4, orgId: orgA }))).code).toBe('MEETING_NOT_FOUND');
    // The same recorder through another of their tokens: the same answer, and nothing is taken off.
    expect((await refusal(runtime.execute('meetings.capture.detach_event', { meetingId: wrong }, { actor: desk(users.m3, tokens.m3Two), orgId: orgA }))).code).toBe('MEETING_NOT_FOUND');
    expect((await sessionsOf(wrong))[0]).toMatchObject({ agenda_id: mine });
    expect((await refusal(runtime.execute('meetings.capture.detach_event', { meetingId: randomUUID() }, { actor: m3, orgId: orgA }))).code).toBe('MEETING_NOT_FOUND');
    const detached = await runtime.execute<{ meetingId: string; detached: boolean }>('meetings.capture.detach_event', { meetingId: wrong }, { actor: m3, orgId: orgA });
    expect(detached).toEqual({ meetingId: wrong, detached: true });
    expect((await sessionsOf(wrong))[0]).toMatchObject({ kind: 'desktop', agenda_id: null, meeting_key: null, ended_at: null });
    // Nothing more to take off: false, and the audit row holds ids only.
    expect((await runtime.execute<{ detached: boolean }>('meetings.capture.detach_event', { meetingId: wrong }, { actor: m3, orgId: orgA })).detached).toBe(false);
    const audit = JSON.stringify(await rows("SELECT detail FROM ludy_kernel.audit_event WHERE command = 'meetings.capture.detach_event' AND detail->>'meetingId' = $1", [wrong]));
    expect(audit).not.toContain(code);
    // The capture is still the recorder's one live capture: a second start of theirs is refused; the teammate's start now goes through.
    expect((await refusal(create(m3, orgA))).code).toBe('CAPTURE_ALREADY_RUNNING');
    const real = await create(m4, orgA, { agendaId: theirs });
    expect((await sessionsOf(real))[0]).toMatchObject({ agenda_id: theirs, meeting_key: keyOf(orgA, code), ended_at: null });
    // A browser extension token never attached an event, so it may not take one off (#11304), and an extension capture has nothing to detach for its recorder either.
    const viaExtension = await create(ext(users.m1, tokens.m1), orgA, { joinUrl: meetUrl(meet()) });
    expect((await refusal(runtime.execute('meetings.capture.detach_event', { meetingId: viaExtension }, { actor: ext(users.m1, tokens.m1), orgId: orgA }))).code).toBe('FORBIDDEN');
    expect((await runtime.execute<{ detached: boolean }>('meetings.capture.detach_event', { meetingId: viaExtension }, { actor: app(users.m1), orgId: orgA })).detached).toBe(false);
  });

  it('the recorder\'s own app session may take the event off a desktop capture too: it is the member\'s own capture, whichever client they are on (#5830)', async () => {
    await endOpen(users.m3);
    const code = meet();
    const event = await agendaEvent(orgA, users.m3, meetUrl(code));
    const meetingId = await create(desk(users.m3, tokens.m3), orgA, { agendaId: event });
    expect((await sessionsOf(meetingId))[0]).toMatchObject({ agenda_id: event, meeting_key: keyOf(orgA, code) });
    expect(await runtime.execute('meetings.capture.detach_event', { meetingId }, { actor: app(users.m3), orgId: orgA })).toEqual({ meetingId, detached: true });
    expect((await sessionsOf(meetingId))[0]).toMatchObject({ agenda_id: null, meeting_key: null, ended_at: null });
    // Another member's app session is not the recorder.
    expect((await refusal(runtime.execute('meetings.capture.detach_event', { meetingId }, { actor: app(users.m4), orgId: orgA }))).code).toBe('MEETING_NOT_FOUND');
  });
});
