// SPDX-License-Identifier: AGPL-3.0-only
// Invariant for #5888 ("Viết thành quy trình", plan section 9): a note that Vy drafted from a meeting's transcript and the recorder saved is text derived from that transcript, so the
// meeting's retention and erasure must reach it. The note is private and tainted, carries the meeting it came from (source_meeting_id, insert only), and every path that removes a meeting
// (the recorder's delete command, an owner's delete, the text-retention purge and the archive shred replay all DELETE the meeting row) removes it through the trigger of ludy_meetings.meeting.
// A note the member wrote or linked by hand, and a note of another meeting, stay.
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { NoteWritten } from '@ludy/kernel-contract';
import { Runtime, defineCommand, type CommandDef } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const ISSUER = 'meetings-procedure-note-inv';
const suite = ADMIN ? describe : describe.skip;

// A probe that calls the recorder-only erase function the way the redaction command does (no declared writes, as there), from a context the test picks (the login roles may not enter a context in raw SQL).
const eraseProbe = defineCommand({
  sideEffect: 'internal',
  name: 't5888.procedure_notes_erase',
  input: z.object({ meetingId: z.string().uuid() }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    await sql`SELECT ludy_meetings.procedure_notes_erase(${input.meetingId}::uuid)`.execute(ctx.trx);
    return { ok: true };
  },
}) as CommandDef<unknown, unknown>;

// The recorder's own count of them, which the redaction command reads before the delete (#7693), probed the same way.
const ownCountProbe = defineCommand({
  sideEffect: 'internal',
  name: 't7693.procedure_notes_own_count',
  input: z.object({ meetingId: z.string().uuid() }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    const row = (await sql<{ n: number }>`SELECT ludy_meetings.procedure_notes_own_count(${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0];
    return { n: Number(row?.n ?? 0) };
  },
}) as CommandDef<unknown, unknown>;

suite('A note made from a meeting transcript goes with the meeting (#5888)', () => {
  const dbName = `ludy_test_procedure_note_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  const USER_KEYS = ['owner', 'recorder', 'attendee', 'outsider'] as const;
  type UserKey = (typeof USER_KEYS)[number];
  const users: Record<UserKey, string> = { owner: '', recorder: '', attendee: '', outsider: '' };

  const asUser = (who: UserKey) => ({ type: 'user' as const, userId: users[who], aal: 'aal1' as const });
  const exec = <O = unknown>(who: UserKey, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: UserKey, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  async function seedMeeting(recorder: UserKey, readers: readonly UserKey[], opts: { title?: string; textRetentionDaysOffset?: number } = {}): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date
       )
       VALUES (
         $1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800,
         $3, 'attendees', 'ready', 'told_at_start', $3,
         now(), '1.0', current_date + 30, current_date + $5::int
       )`,
      [orgId, meetingId, users[recorder], opts.title ?? 'Họp quy trình', opts.textRetentionDaysOffset ?? 365],
    );
    for (const reader of readers) {
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users[reader]]);
    }
    return meetingId;
  }

  const saveProcedure = (meetingId: string, title = 'Quy trình đóng sổ cuối tháng') =>
    exec<NoteWritten>('recorder', 'notes.note.from_meeting_procedure', { meetingId, runId: randomUUID(), title, body: '1. Khóa sổ (00:10)\n2. Đối chiếu ngân hàng (00:42)' });
  const noteRows = (noteId: string) =>
    sqlAdmin<{ visibility: string; tainted: boolean; source_meeting_id: string | null; author_user_id: string }>(
      'SELECT visibility, tainted, source_meeting_id, author_user_id FROM ludy_notes.note WHERE org_id = $1 AND id = $2',
      [orgId, noteId],
    ).then((r) => r.rows);
  const linkCount = (noteId: string) =>
    sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.link WHERE org_id = $1 AND note_id = $2', [orgId, noteId]).then((r) => Number(r.rows[0]?.n ?? '0'));

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    pools.push(workerPool);

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands, eraseProbe, ownCountProbe],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    for (const key of USER_KEYS) {
      users[key] = await upsertIdentity(db, { issuer: ISSUER, subject: key, email: `${key}@procedure-note-inv.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Procedure Note Inv Org')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`, [orgId, users.recorder, users.attendee]);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves the procedure as the recorder\'s private, tainted note linked to the meeting, with its source recorded, unreadable by an attendee', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveProcedure(meetingId);
    expect(await noteRows(noteId)).toEqual([{ visibility: 'private', tainted: true, source_meeting_id: meetingId, author_user_id: users.recorder }]);
    expect(await linkCount(noteId)).toBe(1);
    // The attendee reads the meeting but not the recorder's private note.
    await expect(query('attendee', 'notes.note.get', { noteId })).rejects.toThrow();
    // No member context can clear or move the source: the column has no UPDATE grant.
    const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
    const grant = await sqlAdmin<{ ok: boolean }>(`SELECT has_column_privilege($1, 'ludy_notes.note', 'source_meeting_id', 'UPDATE') AS ok`, [tenantRole]);
    expect(grant.rows[0]?.ok).toBe(false);
  });

  it('refuses anyone but the recorder, a reader of the meeting included, and writes nothing', async () => {
    const readable = await seedMeeting('recorder', ['attendee']);
    const hidden = await seedMeeting('recorder', []);
    const before = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.note WHERE org_id = $1', [orgId]);
    // A reader of the meeting reads its transcript but did not record it: the Notes command asks the recorder rule itself.
    await expect(exec('attendee', 'notes.note.from_meeting_procedure', { meetingId: readable, runId: randomUUID(), title: 'Quy trình', body: '1. Một bước' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // A member who cannot read the meeting at all is refused too.
    await expect(exec('attendee', 'notes.note.from_meeting_procedure', { meetingId: hidden, runId: randomUUID(), title: 'Quy trình', body: '1. Một bước' })).rejects.toThrow();
    const after = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.note WHERE org_id = $1', [orgId]);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it('removes the note, with its link, when the recorder deletes the meeting, and leaves a note written by hand and the note of another meeting', async () => {
    const goneId = await seedMeeting('recorder', ['attendee']);
    const keptId = await seedMeeting('recorder', ['attendee']);
    const derived = await saveProcedure(goneId);
    const otherDerived = await saveProcedure(keptId);
    const byHand = await exec<NoteWritten>('recorder', 'notes.note.create', {
      title: 'Ghi chú tay về buổi họp',
      visibility: 'private',
      link: { targetType: 'meetings.meeting', targetId: goneId },
    });

    await exec('recorder', 'meetings.meeting.delete', { meetingId: goneId });

    expect(await noteRows(derived.noteId)).toEqual([]);
    expect(await linkCount(derived.noteId)).toBe(0);
    expect(await noteRows(otherDerived.noteId)).toHaveLength(1);
    // The note the member wrote and linked by hand has no source and is theirs: it stays (its link then shows the meeting as gone).
    expect(await noteRows(byHand.noteId)).toEqual([expect.objectContaining({ source_meeting_id: null })]);
  });

  it('removes the note\'s saved versions too, after the recorder edited it', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const saved = await saveProcedure(meetingId);
    // An edit keeps the earlier text as a version of the note (the note's history): it holds the same transcript-derived text, so it must go with the note.
    await exec('recorder', 'notes.note.update', { noteId: saved.noteId, revision: saved.revision, body: '1. Khóa sổ (00:10)\n2. Đối chiếu ngân hàng (00:42)\n3. Gửi kế toán (01:05)' });
    const versions = () => sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.note_version WHERE org_id = $1 AND note_id = $2', [orgId, saved.noteId]).then((r) => Number(r.rows[0]?.n ?? '0'));
    expect(await versions()).toBeGreaterThan(0);

    await exec('recorder', 'meetings.meeting.delete', { meetingId });
    expect(await noteRows(saved.noteId)).toEqual([]);
    expect(await versions()).toBe(0);
  });

  it('removes the note when the text retention of the meeting runs (the worker\'s meetings.retention.shred, kind text)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const keptId = await seedMeeting('recorder', ['attendee']);
    // The note is saved while the text is still kept (a meeting past its text date is gone for readers); then the date passes.
    const { noteId } = await saveProcedure(meetingId);
    const kept = await saveProcedure(keptId);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, meetingId]);

    const outcome = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId, kind: 'text' }, { actor: { type: 'system', component: 'procedure-note-inv' }, orgId });
    expect(outcome.applied).toBe(true);
    expect(await noteRows(noteId)).toEqual([]);
    // A meeting that is not due keeps its text, and its note.
    expect(await noteRows(kept.noteId)).toHaveLength(1);
  });

  it('lets only the meeting\'s recorder call procedure_notes_erase: another member, the org owner and a user of another org are refused (the function raises 42501, reported as FORBIDDEN) and the note stays', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveProcedure(meetingId);
    const failure = async (run: Promise<unknown>): Promise<string> => {
      try {
        await run;
        return 'ok';
      } catch (error: unknown) {
        const e = error as { code?: string; cause?: { code?: string } };
        return e.code ?? e.cause?.code ?? String(error);
      }
    };
    expect(await failure(exec('attendee', 't5888.procedure_notes_erase', { meetingId }))).toBe('FORBIDDEN');
    expect(await failure(exec('owner', 't5888.procedure_notes_erase', { meetingId }))).toBe('FORBIDDEN');
    const otherOrg = (await createOrg(runtime, asUser('outsider'), 'Procedure Note Other Org')).orgId;
    expect(await failure(runtime.execute('t5888.procedure_notes_erase', { meetingId }, { actor: asUser('outsider'), orgId: otherOrg }))).toBe('FORBIDDEN');
    expect(await noteRows(noteId)).toHaveLength(1);
    // The recorder's own call erases it (the path the redaction takes).
    await exec('recorder', 't5888.procedure_notes_erase', { meetingId });
    expect(await noteRows(noteId)).toEqual([]);
  });

  it('counts only the recorder\'s own notes and to-dos made from the meeting, refuses everyone but the recorder, and counts nothing of another member (#7693)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const otherMeetingId = await seedMeeting('recorder', ['attendee']);
    await saveProcedure(meetingId);
    // Another member's private note and to-do made from the same meeting, the recorder's own to-do, and a note of the recorder made from another meeting: only the recorder's two of this meeting count.
    await sqlAdmin(`INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id) VALUES ($1, $2, 'private', 'Của người khác', 'x', true, $3)`, [orgId, users.attendee, meetingId]);
    await sqlAdmin(`INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, sort_key, source_meeting_id) VALUES ($1, $2, 'Việc của người khác', 'V', $3)`, [orgId, users.attendee, meetingId]);
    await sqlAdmin(`INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, sort_key, source_meeting_id) VALUES ($1, $2, 'Việc của người ghi', 'V', $3)`, [orgId, users.recorder, meetingId]);
    await sqlAdmin(`INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_meeting_id) VALUES ($1, $2, 'private', 'Họp khác', 'x', true, $3)`, [orgId, users.recorder, otherMeetingId]);
    expect(await exec<{ n: number }>('recorder', 't7693.procedure_notes_own_count', { meetingId })).toEqual({ n: 2 });
    const failure = async (run: Promise<unknown>): Promise<string> => {
      try {
        await run;
        return 'ok';
      } catch (error: unknown) {
        const e = error as { code?: string; cause?: { code?: string } };
        return e.code ?? e.cause?.code ?? String(error);
      }
    };
    expect(await failure(exec('attendee', 't7693.procedure_notes_own_count', { meetingId }))).toBe('FORBIDDEN');
    expect(await failure(exec('owner', 't7693.procedure_notes_own_count', { meetingId }))).toBe('FORBIDDEN');
    // A user of another org, with the meeting's id, is refused the same way.
    const otherOrg = (await createOrg(runtime, asUser('outsider'), 'Own Count Other Org')).orgId;
    expect(await failure(runtime.execute('t7693.procedure_notes_own_count', { meetingId }, { actor: asUser('outsider'), orgId: otherOrg }))).toBe('FORBIDDEN');
    // Nothing was deleted by counting: both notes and both to-dos of the meeting are still there.
    expect((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.note WHERE org_id = $1 AND source_meeting_id = $2', [orgId, meetingId])).rows[0]?.n).toBe('2');
    expect((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.todo WHERE org_id = $1 AND source_meeting_id = $2', [orgId, meetingId])).rows[0]?.n).toBe('2');
  });

  it('removes the note when the unpublished draft lines it was written from expire (meetings.retention.shred, kind draft) while the meeting stays', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    await exec('recorder', 'meetings.transcript.draft_store', { meetingId, segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Mở sổ cuối tháng.' }] });
    const { noteId } = await saveProcedure(meetingId);
    // Before the 30 days are over nothing is purged and the note stays.
    const early = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId, kind: 'draft' }, { actor: { type: 'system', component: 'procedure-note-inv' }, orgId });
    expect(early.applied).toBe(false);
    expect(await noteRows(noteId)).toHaveLength(1);

    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]);
    const late = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId, kind: 'draft' }, { actor: { type: 'system', component: 'procedure-note-inv' }, orgId });
    expect(late.applied).toBe(true);
    expect(await noteRows(noteId)).toEqual([]);
    const meeting = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
    expect(meeting.rows[0]?.n).toBe('1');
  });

  it('removes the note of a meeting that the owner\'s personal-data erasure processes, and leaves the note of a meeting it does not touch', async () => {
    const email = 'khach.xoa@example.com';
    const named = await seedMeeting('recorder', ['attendee'], { title: `Họp với ${email}` });
    const other = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveProcedure(named);
    const otherNote = await saveProcedure(other);

    const asOwnerMfa = { type: 'user' as const, userId: users.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await runtime.execute('kernel.personal_data.erase', { value: email }, { actor: asOwnerMfa, orgId, idempotencyKey: randomUUID() });
    expect(await noteRows(noteId)).toEqual([]);
    expect(await noteRows(otherNote.noteId)).toHaveLength(1);
  });

  it('removes the note on the other two paths that delete the meeting row, through their real functions: the archive replay shred and the owner\'s delete', async () => {
    const replayed = await seedMeeting('recorder', ['attendee']);
    const ownerDeleted = await seedMeeting('recorder', ['attendee']);
    const first = await saveProcedure(replayed);
    const second = await saveProcedure(ownerDeleted);

    const shred = await worker.execute<{ deleted: boolean }>('meetings.shred.replay', { meetingId: replayed }, { actor: { type: 'system', component: 'procedure-note-inv' }, orgId });
    expect(shred.deleted).toBe(true);
    expect(await noteRows(first.noteId)).toEqual([]);
    expect(await linkCount(first.noteId)).toBe(0);

    // The owner is not the author of the private note, and the delete still removes it.
    const asOwnerMfa = { type: 'user' as const, userId: users.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: ownerDeleted }, { actor: asOwnerMfa, orgId });
    expect(await noteRows(second.noteId)).toEqual([]);
    expect(await linkCount(second.noteId)).toBe(0);
  });
});
