// SPDX-License-Identifier: AGPL-3.0-only
// Invariant for #6036: an org note saved from a meeting's summary is text copied from the meeting, so the meeting's retention and erasure must reach it, as they reach a procedure note (#5888).
// The note carries the meeting it came from (source_meeting_id) and its kind (source_kind 'summary'), both insert only. Every path that removes the meeting row (the recorder's delete, an owner's
// delete, the text-retention purge, the archive shred replay) removes it through the trigger of ludy_meetings.meeting; the recorder's redaction and the owner's personal-data erasure remove it by
// their functions. The expiry of a leftover draft line does not (the note is not made from it), while it still removes a procedure note of the same meeting. A note written or linked by hand stays.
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
const ISSUER = 'meetings-summary-note-inv';
const suite = ADMIN ? describe : describe.skip;

// A probe that calls the recorder-only erase function the way the redaction command does (no declared writes, as there), from a context the test picks (the login roles may not enter a context in raw SQL).
const eraseProbe = defineCommand({
  sideEffect: 'internal',
  name: 't6036.procedure_notes_erase',
  input: z.object({ meetingId: z.string().uuid() }),
  risk: 'R1',
  access: ['owner', 'admin', 'member'],
  handler: async (ctx, input) => {
    await sql`SELECT ludy_meetings.procedure_notes_erase(${input.meetingId}::uuid)`.execute(ctx.trx);
    return { ok: true };
  },
}) as CommandDef<unknown, unknown>;

suite('A note saved from a meeting summary goes with the meeting (#6036)', () => {
  const dbName = `ludy_test_summary_note_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedMeeting(recorder: UserKey, readers: readonly UserKey[], opts: { title?: string; textRetentionDaysOffset?: number; visibility?: 'attendees' | 'org' } = {}): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date
       )
       VALUES (
         $1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800,
         $3, $6, 'ready', 'told_at_start', $3,
         now(), '1.0', current_date + 30, current_date + $5::int
       )`,
      [orgId, meetingId, users[recorder], opts.title ?? 'Họp quy trình', opts.textRetentionDaysOffset ?? 365, opts.visibility ?? 'attendees'],
    );
    for (const reader of readers) {
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users[reader]]);
    }
    return meetingId;
  }

  const saveSummary = (who: UserKey, meetingId: string, title = 'Tóm tắt họp đóng sổ') =>
    exec<NoteWritten>(who, 'notes.note.from_meeting_summary', { meetingId, title, body: 'Chốt giá 120 triệu cho khách Minh Phát.\n\n## Quyết định\n- Giao hàng ngày 5' });
  const saveProcedure = (meetingId: string, title = 'Quy trình đóng sổ cuối tháng') =>
    exec<NoteWritten>('recorder', 'notes.note.from_meeting_procedure', { meetingId, runId: randomUUID(), title, body: '1. Khóa sổ (00:10)\n2. Đối chiếu ngân hàng (00:42)' });
  const noteRows = (noteId: string) =>
    sqlAdmin<{ visibility: string; tainted: boolean; source_meeting_id: string | null; source_kind: string; author_user_id: string }>(
      'SELECT visibility, tainted, source_meeting_id, source_kind, author_user_id FROM ludy_notes.note WHERE org_id = $1 AND id = $2',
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
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands, eraseProbe],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    for (const key of USER_KEYS) {
      users[key] = await upsertIdentity(db, { issuer: ISSUER, subject: key, email: `${key}@summary-note-inv.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Summary Note Inv Org')).orgId;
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

  it('saves the summary as a tainted note linked to the meeting, private to its author when the meeting is for attendees only and org-visible when the meeting is, with its source and kind recorded, and no member context can change them (#6108)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveSummary('attendee', meetingId);
    // The note's audience is the meeting's (#6108): this meeting is for attendees only, so the note is its author's private note.
    expect(await noteRows(noteId)).toEqual([{ visibility: 'private', tainted: true, source_meeting_id: meetingId, source_kind: 'summary', author_user_id: users.attendee }]);
    expect(await linkCount(noteId)).toBe(1);
    // An org-visible meeting keeps the shared note.
    const orgMeetingId = await seedMeeting('recorder', ['attendee'], { visibility: 'org' });
    const orgNote = await saveSummary('attendee', orgMeetingId);
    expect(await noteRows(orgNote.noteId)).toEqual([{ visibility: 'org', tainted: true, source_meeting_id: orgMeetingId, source_kind: 'summary', author_user_id: users.attendee }]);
    expect(await linkCount(orgNote.noteId)).toBe(1);
    const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
    for (const column of ['source_meeting_id', 'source_kind']) {
      const grant = await sqlAdmin<{ ok: boolean }>(`SELECT has_column_privilege($1, 'ludy_notes.note', $2, 'UPDATE') AS ok`, [tenantRole, column]);
      expect(grant.rows[0]?.ok).toBe(false);
    }
    // A summary note without its meeting cannot exist (the CHECK), even for the table owner.
    await expect(
      sqlAdmin(`INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body, tainted, source_kind) VALUES ($1, $2, 'org', 'Không nguồn', 'x', true, 'summary')`, [orgId, users.attendee]),
    ).rejects.toThrow(/note_source_kind_needs_meeting/);
    // The procedure note keeps its kind.
    const procedure = await saveProcedure(meetingId);
    expect((await noteRows(procedure.noteId))[0]?.source_kind).toBe('procedure');
  });

  it('removes the note, its link and its versions when the recorder deletes the meeting, an edit by the author included, and leaves a note written by hand and the note of another meeting', async () => {
    const goneId = await seedMeeting('recorder', ['attendee']);
    const keptId = await seedMeeting('recorder', ['attendee']);
    const saved = await saveSummary('attendee', goneId);
    const other = await saveSummary('attendee', keptId);
    const byHand = await exec<NoteWritten>('attendee', 'notes.note.create', { title: 'Ghi chú tay', visibility: 'org', link: { targetType: 'meetings.meeting', targetId: goneId } });
    await exec('attendee', 'notes.note.update', { noteId: saved.noteId, revision: saved.revision, body: 'Chốt giá 130 triệu cho khách Minh Phát.' });
    const versions = () => sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.note_version WHERE org_id = $1 AND note_id = $2', [orgId, saved.noteId]).then((r) => Number(r.rows[0]?.n ?? '0'));
    expect(await versions()).toBeGreaterThan(0);

    await exec('recorder', 'meetings.meeting.delete', { meetingId: goneId });

    expect(await noteRows(saved.noteId)).toEqual([]);
    expect(await linkCount(saved.noteId)).toBe(0);
    expect(await versions()).toBe(0);
    expect(await noteRows(other.noteId)).toHaveLength(1);
    expect(await noteRows(byHand.noteId)).toEqual([expect.objectContaining({ source_meeting_id: null })]);
  });

  it('removes the note when the text retention of the meeting runs, and not the note of a meeting that is not due', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const keptId = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveSummary('recorder', meetingId);
    const kept = await saveSummary('recorder', keptId);
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
    const outcome = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId, kind: 'text' }, { actor: { type: 'system', component: 'summary-note-inv' }, orgId });
    expect(outcome.applied).toBe(true);
    expect(await noteRows(noteId)).toEqual([]);
    expect(await noteRows(kept.noteId)).toHaveLength(1);
  });

  it('removes the note on the other two paths that delete the meeting row, through their real functions: the archive replay shred and the owner\'s delete', async () => {
    const replayed = await seedMeeting('recorder', ['attendee']);
    const ownerDeleted = await seedMeeting('recorder', ['attendee']);
    const first = await saveSummary('attendee', replayed);
    const second = await saveSummary('attendee', ownerDeleted);
    const shred = await worker.execute<{ deleted: boolean }>('meetings.shred.replay', { meetingId: replayed }, { actor: { type: 'system', component: 'summary-note-inv' }, orgId });
    expect(shred.deleted).toBe(true);
    expect(await noteRows(first.noteId)).toEqual([]);
    const asOwnerMfa = { type: 'user' as const, userId: users.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: ownerDeleted }, { actor: asOwnerMfa, orgId });
    expect(await noteRows(second.noteId)).toEqual([]);
    expect(await linkCount(second.noteId)).toBe(0);
  });

  it('removes the note on the recorder\'s redaction path (procedure_notes_erase, recorder only), and refuses another member', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveSummary('attendee', meetingId);
    await expect(exec('attendee', 't6036.procedure_notes_erase', { meetingId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await noteRows(noteId)).toHaveLength(1);
    await exec('recorder', 't6036.procedure_notes_erase', { meetingId });
    expect(await noteRows(noteId)).toEqual([]);
  });

  it('removes the note of a meeting that the owner\'s personal-data erasure processes, and leaves the note of a meeting it does not touch', async () => {
    const email = 'khach.xoa@example.com';
    const named = await seedMeeting('recorder', ['attendee'], { title: `Họp với ${email}` });
    const other = await seedMeeting('recorder', ['attendee']);
    const { noteId } = await saveSummary('attendee', named);
    const otherNote = await saveSummary('attendee', other);
    const asOwnerMfa = { type: 'user' as const, userId: users.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await runtime.execute('kernel.personal_data.erase', { value: email }, { actor: asOwnerMfa, orgId, idempotencyKey: randomUUID() });
    expect(await noteRows(noteId)).toEqual([]);
    expect(await noteRows(otherNote.noteId)).toHaveLength(1);
  });

  it('keeps the note when a leftover draft line of the meeting expires, while the procedure note of the same meeting goes', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee']);
    await exec('recorder', 'meetings.transcript.draft_store', { meetingId, segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Mở sổ cuối tháng.' }] });
    const summary = await saveSummary('attendee', meetingId);
    const procedure = await saveProcedure(meetingId);
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]);
    const late = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId, kind: 'draft' }, { actor: { type: 'system', component: 'summary-note-inv' }, orgId });
    expect(late.applied).toBe(true);
    expect(await noteRows(procedure.noteId)).toEqual([]);
    expect(await noteRows(summary.noteId)).toHaveLength(1);
  });
});
