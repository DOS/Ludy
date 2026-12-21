// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" and "Viết lại đầy đủ" on a real database (Meetings A5, #3163, plan docs/plan/meetings-integrations.md section 4.4), with a fake model: the recorder's rough notes are theirs alone
// (every other member, an owner included, is refused, and the table shows them nothing), they go with the meeting, and the recorder's Vy expands them with the transcript in the same run family as the
// summary: the recorder's own lines come back verbatim, every added line rests on a second of the transcript, the result is private until the recorder copies it into a tainted draft, and nothing is shared.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { PersonalDataErasure, PersonalDataResult } from '@ludy/kernel-contract';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingSummary, runNotesEnhance, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOTES = 'báo giá khách A\nNam gửi trước thứ sáu\nhỏi lại chiết khấu';

suite('the recorder\'s rough notes and Vy\'s expansion of them (A5, #3163)', () => {
  const dbName = `ludy_test_notes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  let modelCalls = 0;
  const prompts: string[] = [];
  afterEach(() => {
    modelCalls = 0;
    prompts.length = 0;
    setSummaryEnabled(true);
  });
  const model = (text: string): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      prompts.push(`${prompt.system}\n${prompt.user}`);
      return { text, usage: { inputTokens: 100, outputTokens: 30 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (answer: string): MeetingSummaryDeps => ({ runtime, model: model(answer), meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }), timeoutMs: 2000 });

  // Segments: 0-10 "Khách A hẹn gặp lúc 9 giờ", 10-20 "Nam sẽ gửi báo giá trước thứ sáu".
  async function seedMeeting(recorder: string, readers: string[] = ['attendee']): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorder]],
    );
    for (const reader of readers) await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, users[reader]]);
    await exec(recorder, 'meetings.transcript.draft_store', {
      meetingId,
      segments: [
        { startSeconds: 0, endSeconds: 10, speakerLabel: 'Hà', text: 'Khách A hẹn gặp lúc 9 giờ' },
        { startSeconds: 10, endSeconds: 20, speakerLabel: 'Hà', text: 'Nam sẽ gửi báo giá trước thứ sáu' },
      ],
    });
    return meetingId;
  }
  const noteRows = async (meetingId: string) => (await sqlAdmin<{ body: string }>(`SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId])).rows;
  type Preview = { template: string; dropped: number; enhanced: { sections: Array<{ key: string | null; lines: Array<{ own: boolean; text: string; seconds: number | null }> }> } };
  const answer = (lines: unknown[], key = 'all') => JSON.stringify({ sections: [{ key, lines }] });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'attendee', 'stranger']) users[key] = await upsertIdentity(createDb(pool), { issuer: 'notes', subject: key, email: `${key}@notes.test`, name: key === 'recorder' ? 'Hà' : null });
    orgId = (await createOrg(runtime, asUser('owner'), 'Ghi chú')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.recorder, users.attendee, users.stranger]);
  }, 300_000);

  afterAll(async () => {
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('saves, replaces and clears the notes for the recorder alone, with no AI at all', async () => {
    setSummaryEnabled(false);
    const meetingId = await seedMeeting('recorder');
    expect(await query('recorder', 'meetings.notes.get', { meetingId })).toMatchObject({ body: '', updatedAt: null });
    const first = await exec<{ meetingId: string; saved: boolean; updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: `  ${NOTES}  ` });
    expect(first).toEqual({ meetingId, saved: true, updatedAt: expect.any(String) });
    expect(await query('recorder', 'meetings.notes.get', { meetingId })).toMatchObject({ body: NOTES });
    const replaced = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: 'một dòng mới', basedOn: first.updatedAt });
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['một dòng mới']);
    expect(await exec('recorder', 'meetings.notes.save', { meetingId, body: '   ', basedOn: replaced.updatedAt })).toEqual({ meetingId, saved: false, updatedAt: null });
    expect(await noteRows(meetingId)).toEqual([]);
    // Too long for the contract.
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'a'.repeat(6001) }))).not.toBeNull();
  });

  it('counts the limit in code points: 6000 characters outside the BMP are saved, one more is refused (#5785)', async () => {
    setSummaryEnabled(false);
    const meetingId = await seedMeeting('recorder');
    const EMOJI = '\u{1F600}';
    const full = EMOJI.repeat(6000);
    expect(full.length).toBe(12000);
    expect(await exec('recorder', 'meetings.notes.save', { meetingId, body: full })).toMatchObject({ saved: true });
    expect((await noteRows(meetingId)).map((r) => Array.from(r.body).length)).toEqual([6000]);
    // The note reads back whole, and the same text can be saved again unchanged (the editor sends back what it loaded).
    const read = await query<{ body: string; updatedAt: string }>('recorder', 'meetings.notes.get', { meetingId });
    expect(Array.from(read.body)).toHaveLength(6000);
    const saved = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: read.body, basedOn: read.updatedAt });
    expect(saved).toMatchObject({ saved: true });
    // One character more is too long, whatever its size (even with the current basedOn stamp); the note is as it was.
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: `${full}${EMOJI}`, basedOn: saved.updatedAt }))).not.toBeNull();
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: `${full}a`, basedOn: saved.updatedAt }))).not.toBeNull();
    expect((await noteRows(meetingId)).map((r) => Array.from(r.body).length)).toEqual([6000]);
  });

  it('refuses a save whose notes changed since they were loaded, and answers with the stamp the next save carries (#5786)', async () => {
    setSummaryEnabled(false);
    const meetingId = await seedMeeting('recorder');
    // No note yet: the editor loaded none (null), and that is the current state.
    const first = await exec<{ saved: boolean; updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: 'một', basedOn: null });
    expect(first).toMatchObject({ saved: true, updatedAt: expect.any(String) });
    // The answer's stamp is the one the notes read carries.
    expect(await query('recorder', 'meetings.notes.get', { meetingId })).toMatchObject({ body: 'một', updatedAt: first.updatedAt });
    // Another writer (a brief put into the notes, another tab) replaces the note after the editor loaded it.
    await exec('recorder', 'meetings.notes.save', { meetingId, body: 'một\n\nbản tóm tắt vừa thêm', basedOn: first.updatedAt });
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'một (sửa)', basedOn: first.updatedAt }))).toBe('NOTES_STALE');
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['một\n\nbản tóm tắt vừa thêm']);
    // A save from the latest stamp goes through, and its answer carries the next one.
    const latest = await query<{ updatedAt: string }>('recorder', 'meetings.notes.get', { meetingId });
    const next = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: 'một\n\nbản tóm tắt vừa thêm\nthêm dòng', basedOn: latest.updatedAt });
    expect(next).toMatchObject({ saved: true });
    expect(next.updatedAt).not.toBe(latest.updatedAt);
    // "No note" is stale once a note exists, and an old stamp is stale for a clear too.
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'x', basedOn: null }))).toBe('NOTES_STALE');
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: '', basedOn: first.updatedAt }))).toBe('NOTES_STALE');
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['một\n\nbản tóm tắt vừa thêm\nthêm dòng']);
    // Clearing from the latest stamp works and answers null; a fresh save omitting basedOn starts cleanly while overwriting or clearing an existing note without basedOn is refused (#6060).
    expect(await exec('recorder', 'meetings.notes.save', { meetingId, body: '  ', basedOn: next.updatedAt })).toEqual({ meetingId, saved: false, updatedAt: null });
    expect(await noteRows(meetingId)).toEqual([]);
    const createdWithoutStamp = await exec<{ saved: boolean; updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: 'ghi chú ban đầu giữ bí mật khach@cu.example' });
    expect(createdWithoutStamp).toMatchObject({ saved: true, updatedAt: expect.any(String) });
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'ghi đè không dấu thời gian' }))).toBe('NOTES_STALE');
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: '' }))).toBe('NOTES_STALE');
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['ghi chú ban đầu giữ bí mật khach@cu.example']);
    // After a redaction updates the note and bumps updated_at, an old editor saving pre-redaction text without basedOn or with the old stamp is refused.
    const redacted = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', {
      meetingId,
      body: 'ghi chú ban đầu giữ bí mật [đã che]',
      basedOn: createdWithoutStamp.updatedAt,
    });
    expect(redacted.updatedAt).toBeTruthy();
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'ghi chú ban đầu giữ bí mật khach@cu.example' }))).toBe('NOTES_STALE');
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'ghi chú ban đầu giữ bí mật khach@cu.example', basedOn: createdWithoutStamp.updatedAt }))).toBe('NOTES_STALE');
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['ghi chú ban đầu giữ bí mật [đã che]']);
  });

  it('holds a save on the meeting lock a put holds, and refuses it as stale when the note changed meanwhile, so the put is not lost (#5881)', async () => {
    setSummaryEnabled(false);
    const meetingId = await seedMeeting('recorder');
    const first = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', { meetingId, body: 'một', basedOn: null });
    await admin(async (c) => {
      // What put_to_notes does (brief-draft.ts): the meeting row first, then the note, in one transaction.
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, meetingId]);
      let settled = false;
      const save = refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'một (sửa của người ghi)', basedOn: first.updatedAt })).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      // The save waits on the lock: it has neither written nor refused. Without the lock it would read the stamp of the note as it was, pass, and replace the put after the commit.
      expect(settled).toBe(false);
      await c.query('UPDATE ludy_meetings.meeting_note SET body = $3, updated_at = now() + interval \'1 second\' WHERE org_id = $1 AND meeting_id = $2', [
        orgId,
        meetingId,
        'một\n\nbản tóm tắt thêm vào',
      ]);
      await c.query('COMMIT');
      expect(await save).toBe('NOTES_STALE');
    });
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['một\n\nbản tóm tắt thêm vào']);
  });

  it('shows the notes to no one but the recorder: an attendee, an owner, a member outside the meeting, and the table itself', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    expect(await refuses(query('attendee', 'meetings.notes.get', { meetingId }))).toBe('FORBIDDEN');
    expect(await refuses(exec('attendee', 'meetings.notes.save', { meetingId, body: 'của tôi' }))).toBe('FORBIDDEN');
    expect(await refuses(query('stranger', 'meetings.notes.get', { meetingId }))).toBe('MEETING_NOT_FOUND');
    // The owner of the org cannot read an attendees-only meeting at all.
    expect(await refuses(query('owner', 'meetings.notes.get', { meetingId }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(exec('owner', 'meetings.notes.save', { meetingId, body: 'của chủ' }))).toBe('MEETING_NOT_FOUND');
    expect((await noteRows(meetingId)).map((r) => r.body)).toEqual([NOTES]);
    // An attendee's note of the same meeting is never made: they cannot write the table (the command refused above), and the audit row names the meeting and a length, not the text.
    const audit = await sqlAdmin<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.notes.save' AND outcome = 'ok'`, [orgId]);
    expect(JSON.stringify(audit.rows)).not.toContain('Nam gửi');
  });

  it('goes with its meeting', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    await exec('recorder', 'meetings.meeting.delete', { meetingId });
    expect(await noteRows(meetingId)).toEqual([]);
  });

  // The finder (L5): a value in the recorder's own notes is listed where the actor is the recorder (row security as for every table); the notes of another recorder are counted for the owner per
  // recorder, never listed and never shown. The org is the data controller: the owner's erasure redacts the value in EVERY recorder's notes and reports the count per recorder.
  it('finds a value in the notes (lists the owner\'s own, counts another recorder\'s without showing them) and an erasure by the owner redacts every recorder\'s notes, counted per recorder', async () => {
    const email = 'ghi.chu.rieng@congty.example';
    const own = await seedMeeting('owner');
    await exec('owner', 'meetings.notes.save', { meetingId: own, body: `gửi hợp đồng cho ${email}\nmột dòng khác` });
    const theirs = await seedMeeting('recorder');
    const savedTheirs = await exec<{ updatedAt: string | null }>('recorder', 'meetings.notes.save', {
      meetingId: theirs,
      body: `nhắc ${email} về báo giá\n${email} lần hai`,
    });
    const clean = await seedMeeting('recorder');
    await exec('recorder', 'meetings.notes.save', { meetingId: clean, body: 'ghi chú không nhắc ai' });
    const find = () => runtime.execute<PersonalDataResult>('kernel.personal_data.find', { value: email }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    const found = await find();
    expect(found.matches.filter((m) => m.column.startsWith('ludy_meetings.')).map((m) => m.column)).toEqual(['ludy_meetings.meeting_note.body']);
    // The recorder's notes are counted for their recorder, with no text, no meeting and no title.
    expect(found.meetingText).toEqual([{ recorderUserId: users.recorder, meetings: 0, lines: 0, results: 0, items: 0, titles: 0, notes: 1 }]);
    expect(JSON.stringify(found)).not.toContain('nhắc');
    // A member who is not an owner cannot run the finder.
    const refused = await runtime.execute<PersonalDataResult>('kernel.personal_data.find', { value: email }, { actor: asUser('recorder'), orgId, idempotencyKey: randomUUID() }).then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'ERR',
    );
    expect(refused).not.toBe('ok');

    const mfa = { type: 'user' as const, userId: users.owner as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await runtime.execute<PersonalDataErasure>('kernel.personal_data.erase', { value: email }, { actor: mfa, orgId, idempotencyKey: randomUUID() });
    expect(erased.erased.find((e) => e.column === 'ludy_meetings.meeting_note.body')?.rows).toBe(2);
    // Counted per recorder: the owner's own note and the member's note, no text and no meeting.
    expect(erased.meetingNotes?.slice().sort((a, b) => a.recorderUserId.localeCompare(b.recorderUserId))).toEqual(
      [
        { recorderUserId: users.owner as string, notes: 1 },
        { recorderUserId: users.recorder as string, notes: 1 },
      ].sort((a, b) => a.recorderUserId.localeCompare(b.recorderUserId)),
    );
    expect(JSON.stringify(erased)).not.toContain('nhắc');
    expect(erased.kept.some((k) => k.column.startsWith('ludy_meetings.meeting_note'))).toBe(false);
    // Every mention is replaced, in the member's note too; the lines around it and an untouched note stay as written.
    expect((await noteRows(own)).map((r) => r.body)).toEqual(['gửi hợp đồng cho [đã xóa]\nmột dòng khác']);
    expect((await noteRows(theirs)).map((r) => r.body)).toEqual(['nhắc [đã xóa] về báo giá\n[đã xóa] lần hai']);
    // Wait: personal_data.erase must bump meeting_note.updated_at or reject stale saves so a stale editor (with old stamp or omitting basedOn) cannot put the erased email back (#6060).
    expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId: theirs, body: `nhắc ${email} về báo giá\n${email} lần hai` }))).toBe('NOTES_STALE');
    expect(
      await refuses(exec('recorder', 'meetings.notes.save', { meetingId: theirs, body: `nhắc ${email} về báo giá\n${email} lần hai`, basedOn: savedTheirs.updatedAt })),
    ).toBe('NOTES_STALE');
    expect((await noteRows(theirs)).map((r) => r.body)).toEqual(['nhắc [đã xóa] về báo giá\n[đã xóa] lần hai']);
    expect((await noteRows(clean)).map((r) => r.body)).toEqual(['ghi chú không nhắc ai']);
    expect((await find()).meetingText).toEqual([]);
    // The audit row holds counts, never the value or the text.
    const audit = JSON.stringify((await sqlAdmin(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' ORDER BY id DESC LIMIT 1`, [orgId])).rows);
    expect(audit).not.toContain(email);
    expect(audit).not.toContain('nhắc');
  });

  it('expands the notes with the transcript: own lines verbatim, added lines on a real second, a private result the recorder reads and copies into a tainted draft', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    const ai = answer([{ note: 1 }, { text: 'Khách A hẹn gặp lúc 9 giờ.', seconds: 5 }, { note: 2 }, { text: 'Giảm thêm 30%.', seconds: 12 }, { note: 3 }]);
    const out = await runNotesEnhance(deps(ai), orgId, asUser('recorder'), meetingId);
    expect(out).toMatchObject({ meetingId, state: 'ready', errorCode: null });
    expect(modelCalls).toBe(1);
    // The model was given the notes numbered and the transcript, never asked to copy a note.
    expect(prompts[0]).toContain('1: báo giá khách A');
    expect(prompts[0]).toContain('Nam sẽ gửi báo giá trước thứ sáu');
    const preview = await query<Preview>('recorder', 'meetings.notes.preview', { meetingId, runId: out.runId });
    expect(preview.enhanced.sections[0]?.lines).toEqual([
      { own: true, text: 'báo giá khách A', seconds: null },
      { own: false, text: 'Khách A hẹn gặp lúc 9 giờ.', seconds: 5 },
      { own: true, text: 'Nam gửi trước thứ sáu', seconds: null },
      { own: true, text: 'hỏi lại chiết khấu', seconds: null },
    ]);
    // "Giảm thêm 30%" carried a figure nobody said: removed and counted.
    expect(preview.dropped).toBe(1);
    // Nobody else reads the result, and it is not shared by being made.
    expect(await refuses(query('attendee', 'meetings.notes.preview', { meetingId, runId: out.runId }))).toBe('FORBIDDEN');
    expect((await query<{ draft: unknown; published: unknown }>('attendee', 'meetings.result.get', { meetingId })).draft).toBeNull();
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId });
    const got = await query<{ draft: { summary: string; tainted: boolean; decisions: string[] } | null; published: unknown }>('recorder', 'meetings.result.get', { meetingId });
    expect(got.draft).toMatchObject({ summary: 'báo giá khách A\nKhách A hẹn gặp lúc 9 giờ.\nNam gửi trước thứ sáu\nhỏi lại chiết khấu', tainted: true, decisions: [] });
    expect(got.published).toBeNull();
    // A person approves: the attendee still reads nothing, and publishing needs the recorder's read first.
    expect(await refuses(exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true }))).toBe('DRAFT_NOT_REVIEWED');
    expect((await query<{ draft: unknown }>('attendee', 'meetings.result.get', { meetingId })).draft).toBeNull();
  });

  it('fills the sections of the meeting\'s template and leaves the items a summary run suggested', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'briefing' });
    // A summary run first, whose item must survive the copy of the expansion.
    const summary = await runMeetingSummary(deps(JSON.stringify({ sections: [{ key: 'plan', text: 'Nam sẽ gửi báo giá trước thứ sáu.' }], decisions: [], items: [{ title: 'Gửi báo giá', who: 'Nam', when: 'thứ sáu', seconds: 15 }] })), orgId, asUser('recorder'), meetingId);
    expect(summary.state).toBe('ready');
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: summary.runId });
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    const out = await runNotesEnhance(
      deps(JSON.stringify({ sections: [{ key: 'plan', lines: [{ note: 2 }, { text: 'Nam sẽ gửi báo giá trước thứ sáu.', seconds: 15 }] }, { key: 'progress', lines: [{ note: 1 }] }, { key: 'nope', lines: [{ note: 3 }] }] })),
      orgId,
      asUser('recorder'),
      meetingId,
    );
    expect(prompts.at(-1)).toContain('key "progress" (Kết quả công việc kỳ trước)');
    const preview = await query<Preview>('recorder', 'meetings.notes.preview', { meetingId, runId: out.runId });
    expect(preview.template).toBe('briefing');
    expect(preview.enhanced.sections.map((s) => s.key)).toEqual(['progress', 'plan']);
    await exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: out.runId });
    const got = await query<{ draft: { summary: string } | null; items: Array<{ title: string; stage: string }> }>('recorder', 'meetings.result.get', { meetingId });
    expect(got.draft?.summary).toBe('Kết quả công việc kỳ trước\nbáo giá khách A\n\nKế hoạch kỳ tới\nNam gửi trước thứ sáu\nNam sẽ gửi báo giá trước thứ sáu.\nhỏi lại chiết khấu');
    expect(got.items.map((i) => i.title)).toEqual(['Gửi báo giá']);
    // The template changed since the run: not copied.
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'customer' });
    const again = await runNotesEnhance(deps(answer([{ note: 1 }, { text: 'Khách A hẹn gặp lúc 9 giờ.', seconds: 5 }], 'needs')), orgId, asUser('recorder'), meetingId);
    await exec('recorder', 'meetings.minutes.set_template', { meetingId, summaryTemplate: 'supplier' });
    expect(await refuses(exec('recorder', 'meetings.summary.copy_result', { meetingId, runId: again.runId }))).toBe('SUMMARY_TEMPLATE_CHANGED');
  });

  it('refuses before any run or model call: no notes, a member who is not the recorder, a switch that is off', async () => {
    const meetingId = await seedMeeting('recorder');
    expect(await refuses(runNotesEnhance(deps('{}'), orgId, asUser('recorder'), meetingId))).toBe('NOTES_EMPTY');
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    expect(await refuses(runNotesEnhance(deps('{}'), orgId, asUser('attendee'), meetingId))).toBe('FORBIDDEN');
    setSummaryEnabled(false);
    expect(await refuses(runNotesEnhance(deps('{}'), orgId, asUser('recorder'), meetingId))).toBe('SUMMARY_OFF');
    expect(modelCalls).toBe(0);
    const runs = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`, [orgId, meetingId]);
    expect(runs.rows[0]?.n).toBe('0');
  });

  it('refuses an expansion that added nothing the transcript supports, with a fixed code, and a preview of a run that is not an expansion', async () => {
    const meetingId = await seedMeeting('recorder');
    await exec('recorder', 'meetings.notes.save', { meetingId, body: NOTES });
    const empty = await runNotesEnhance(deps(answer([{ note: 1 }, { note: 2 }, { note: 3 }])), orgId, asUser('recorder'), meetingId);
    expect(empty).toMatchObject({ state: 'failed', errorCode: 'SUMMARY_EMPTY' });
    const plain = await runMeetingSummary(deps(JSON.stringify({ summary: 'Họp báo giá.', decisions: [], items: [] })), orgId, asUser('recorder'), meetingId);
    expect(await refuses(query('recorder', 'meetings.notes.preview', { meetingId, runId: plain.runId }))).toBe('SUMMARY_RESULT_NOT_FOUND');
    expect(await refuses(query('recorder', 'meetings.notes.preview', { meetingId, runId: randomUUID() }))).toBe('SUMMARY_RESULT_NOT_FOUND');
  });

  it('hardens ctx.now timestamps and retention, Unicode/NFD sanitization, invisible-only delete, canonical basedOn, and code-point audit telemetry with AI off (#10754)', async () => {
    setSummaryEnabled(false);
    const meetingId = await seedMeeting('recorder');
    const fixedMs = Math.floor((Date.now() + 15 * 86_400_000) / 1000) * 1000 + 123;
    const fixedNow = new Date(fixedMs);
    const fixedIso = fixedNow.toISOString();
    const fixedPlus7 = `${new Date(fixedMs + 7 * 3_600_000).toISOString().slice(0, -1)}+07:00`;
    const fixedPlus0 = `${fixedIso.slice(0, -1)}+00:00`;

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(fixedNow);

      // Malformed basedOn fails closed with NOTES_STALE even before any note exists.
      expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'mới', basedOn: 'not-a-timestamp' }))).toBe('NOTES_STALE');
      expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'mới', basedOn: '2026-02-30T00:00:00Z' }))).toBe('NOTES_STALE');

      // Invisible-only body on an empty meeting stores no ghost row.
      expect(await exec('recorder', 'meetings.notes.save', { meetingId, body: '\u200B\u202E\uFEFF\u034F\u{E0041}' })).toEqual({
        meetingId,
        saved: false,
        updatedAt: null,
      });
      expect(await noteRows(meetingId)).toEqual([]);

      // NFD Vietnamese, CRLF/U+2028 line breaks, preserved \t, stripped bidi/tag/control chars, and deterministic created_at/updated_at = ctx.now.
      const saved = await exec<{ saved: boolean; updatedAt: string | null }>('recorder', 'meetings.notes.save', {
        meetingId,
        body: '  Ba\u0301o\u200B gia\u0301\r\n\t\u202EDo\u0300ng 2\u202C\u2028🚀\u{E0041}  ',
      });
      expect(saved).toEqual({ meetingId, saved: true, updatedAt: fixedIso });
      const stored = await sqlAdmin<{ body: string; created_at: Date; updated_at: Date }>(
        `SELECT body, created_at, updated_at FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, meetingId],
      );
      expect(stored.rows[0]?.body).toBe('Báo giá\n\tDòng 2\n🚀');
      expect(stored.rows[0]?.created_at.toISOString()).toBe(fixedIso);
      expect(stored.rows[0]?.updated_at.toISOString()).toBe(fixedIso);

      // Audit length is Unicode code points (17), not UTF-16 code units (18).
      const saveAudit = await sqlAdmin<{ detail: { length?: number } }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.notes.save' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
        [orgId],
      );
      expect(saveAudit.rows[0]?.detail.length).toBe(Array.from('Báo giá\n\tDòng 2\n🚀').length);

      // Canonical basedOn accepts equivalent +07:00 offset and advances updated_at cleanly.
      const nextNow = new Date(fixedMs + 5000);
      vi.setSystemTime(nextNow);
      const updated = await exec<{ saved: boolean; updatedAt: string | null }>('recorder', 'meetings.notes.save', {
        meetingId,
        body: 'cập nhật',
        basedOn: fixedPlus7,
      });
      expect(updated).toEqual({ meetingId, saved: true, updatedAt: nextNow.toISOString() });

      // Invisible-only body with equivalent +00:00 basedOn deletes the existing row cleanly.
      const nextPlus0 = `${nextNow.toISOString().slice(0, -1)}+00:00`;
      expect(
        await exec('recorder', 'meetings.notes.save', {
          meetingId,
          body: ' \u200B\u202E\uFEFF\u034F\u{E0041} ',
          basedOn: nextPlus0,
        }),
      ).toEqual({ meetingId, saved: false, updatedAt: null });
      expect(await noteRows(meetingId)).toEqual([]);

      // notesAppend persists created_at/updated_at = ctx.now, falls back to star for invisible-only text, normalizes NFD, and audits code points.
      vi.setSystemTime(fixedNow);
      const appendedStar = await exec<{ saved: true; updatedAt: string }>('recorder', 'meetings.notes.append', {
        meetingId,
        elapsedSeconds: 12,
        text: '\u200B\u202E\uFEFF',
      });
      expect(appendedStar).toEqual({ meetingId, saved: true, updatedAt: fixedIso });
      const appendedRow = await sqlAdmin<{ body: string; created_at: Date; updated_at: Date }>(
        `SELECT body, created_at, updated_at FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, meetingId],
      );
      expect(appendedRow.rows[0]?.body).toBe('[00:12] ★');
      expect(appendedRow.rows[0]?.created_at.toISOString()).toBe(fixedIso);
      expect(appendedRow.rows[0]?.updated_at.toISOString()).toBe(fixedIso);

      await exec('recorder', 'meetings.notes.append', {
        meetingId,
        elapsedSeconds: 65,
        text: 'Ba\u0301o 🚀',
      });
      expect((await noteRows(meetingId)).map((r) => r.body)).toEqual(['[00:12] ★\n[01:05] Báo 🚀']);
      const appendAudit = await sqlAdmin<{ detail: { length?: number; elapsedSeconds?: number } }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.notes.append' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
        [orgId],
      );
      expect(appendAudit.rows[0]?.detail.length).toBe(Array.from('[00:12] ★\n[01:05] Báo 🚀').length);
      expect(appendAudit.rows[0]?.detail.elapsedSeconds).toBe(65);

      // Retention uses vnDay(ctx.now): setting text_retention_date = current_date + 5 expires under fixedNow (current_date + 15).
      await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date + 5 WHERE org_id = $1 AND id = $2`, [orgId, meetingId]);
      expect(await refuses(query('recorder', 'meetings.notes.get', { meetingId }))).toBe('MEETING_NOT_FOUND');
      expect(await refuses(exec('recorder', 'meetings.notes.save', { meetingId, body: 'quá hạn', basedOn: fixedPlus0 }))).toBe('MEETING_NOT_FOUND');
      expect(await refuses(exec('recorder', 'meetings.notes.append', { meetingId, elapsedSeconds: 70, text: 'quá hạn' }))).toBe('MEETING_NOT_FOUND');
    } finally {
      vi.useRealTimers();
    }
  });

  it('acquires the meeting row lock before checking ownership or retention so concurrent delete, transfer, or expiry fails closed (#10754)', async () => {
    setSummaryEnabled(false);
    const waitForLockWaiter = async (): Promise<void> => {
      for (let i = 0; i < 60; i += 1) {
        const res = await sqlAdmin<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock' AND pid <> pg_catalog.pg_backend_pid()`,
          [dbName],
        );
        if (Number(res.rows[0]?.n ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('Timed out waiting for notes command to block on meeting row lock');
    };

    // 1. Concurrent delete while notesSave waits on FOR NO KEY UPDATE -> 404 MEETING_NOT_FOUND.
    const deletedId = await seedMeeting('recorder');
    const locker1 = new pg.Client({ connectionString: adminUrl });
    await locker1.connect();
    try {
      await locker1.query('BEGIN');
      await locker1.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, deletedId]);
      const pendingSave = refuses(exec('recorder', 'meetings.notes.save', { meetingId: deletedId, body: 'không được lưu' }));
      await waitForLockWaiter();
      await locker1.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, deletedId]);
      await locker1.query('COMMIT');
      expect(await pendingSave).toBe('MEETING_NOT_FOUND');
      expect(await noteRows(deletedId)).toEqual([]);
    } finally {
      await locker1.query('ROLLBACK').catch(() => undefined);
      await locker1.end();
    }

    // 2. Concurrent recorder transfer while notesSave waits on FOR NO KEY UPDATE -> unlocked re-read yields 403 FORBIDDEN.
    const transferredId = await seedMeeting('recorder', ['attendee']);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`,
      [orgId, randomUUID(), transferredId, users.recorder],
    );
    const locker2 = new pg.Client({ connectionString: adminUrl });
    await locker2.connect();
    try {
      await locker2.query('BEGIN');
      await locker2.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, transferredId]);
      const pendingSave = refuses(exec('recorder', 'meetings.notes.save', { meetingId: transferredId, body: 'sau chuyển quyền' }));
      await waitForLockWaiter();
      await locker2.query('UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2', [
        orgId,
        transferredId,
        users.attendee,
      ]);
      await locker2.query('COMMIT');
      expect(await pendingSave).toBe('FORBIDDEN');
      expect(await noteRows(transferredId)).toEqual([]);
    } finally {
      await locker2.query('ROLLBACK').catch(() => undefined);
      await locker2.end();
    }

    // 3. Concurrent retention expiry while notesAppend waits on FOR NO KEY UPDATE -> 404 MEETING_NOT_FOUND.
    const expiredId = await seedMeeting('recorder');
    const locker3 = new pg.Client({ connectionString: adminUrl });
    await locker3.connect();
    try {
      await locker3.query('BEGIN');
      await locker3.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, expiredId]);
      const pendingAppend = refuses(exec('recorder', 'meetings.notes.append', { meetingId: expiredId, elapsedSeconds: 10, text: 'quá hạn' }));
      await waitForLockWaiter();
      await locker3.query(`UPDATE ludy_meetings.meeting SET text_retention_date = '2000-01-01'::date WHERE org_id = $1 AND id = $2`, [
        orgId,
        expiredId,
      ]);
      await locker3.query('COMMIT');
      expect(await pendingAppend).toBe('MEETING_NOT_FOUND');
      expect(await noteRows(expiredId)).toEqual([]);
    } finally {
      await locker3.query('ROLLBACK').catch(() => undefined);
      await locker3.end();
    }
  });
});
