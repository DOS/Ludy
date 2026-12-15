// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for Wave 14A Slice 1 (#6750, Refs #6748, ADR-0067 D-1):
// 1) #6108 visibility invariant on summary notes (attendees -> private, org -> org), including publish handoff.
// 2) Idempotent deduplication for notes.note.from_meeting_summary and notes.todo.from_meeting_action_item
//    (and combined publish + 1-click re-clicks), with trash allowing fresh recreation.
// 3) Cross-user & cross-tenant isolation: personal to-dos are strictly owner-only even from org-visible meetings,
//    handoff state leaks nothing across users, and unreadable meetings/items return 404.
// 4) Immutability of source_meeting_id and source_action_item_id (REVOKE UPDATE + BEFORE UPDATE trigger).
// 5) Erasure cascade via ludy_meetings.source_notes_drop / meeting delete / owner delete / redaction /
//    retention text shred / archive replay shred / PDPL personal_erase, while draft expiry and manual todos stay.
// 6) Notes MODULE_OFF graceful handling on meetings.result.publish and direct denial on notes.* commands/queries.
// 7) AI-off parity and DRAFT_NOT_REVIEWED human review boundary.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zNoteFromMeetingSummary,
  type MeetingResults,
  type MyWork,
  type Note,
  type NoteMeetingHandoffState,
  type NoteSummary,
  type NoteVersion,
  type NotebookWritten,
  type Todo,
  type TodoFromMeetingActionItemsResult,
  type TodoWritten,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { refreshMeetingSummaryNote, saveMeetingSummaryAsNote } from '../src/notes-meeting-summary.ts';
import { saveMeetingActionItemsAsTodos } from '../src/notes-meeting-todos.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const ISSUER = 'notes-meeting-handoff';
const SIGNING_PHRASE = 'x'.repeat(32);
const suite = ADMIN ? describe : describe.skip;

suite('Wave 14A Slice 1: AI Meeting Notes -> Note + Personal To-dos Handoff (#6750)', () => {
  const dbName = `ludy_test_meeting_handoff_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let orgSlug = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  let httpApp: ReturnType<typeof createHttpApp>;
  const USER_KEYS = ['owner', 'recorder', 'attendee', 'other', 'viewer', 'outsider'] as const;
  type UserKey = (typeof USER_KEYS)[number];
  const users: Record<UserKey, string> = { owner: '', recorder: '', attendee: '', other: '', viewer: '', outsider: '' };

  const asUser = (who: UserKey) => ({ type: 'user' as const, userId: users[who], aal: 'aal1' as const });
  const asOwnerMfa = () => ({
    type: 'user' as const,
    userId: users.owner,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: UserKey, name: string, input: unknown, targetOrg = orgId) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const query = <O = unknown>(who: UserKey, name: string, input: unknown, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });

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
    admin(async (c) => (await c.query<R>(text, params)).rows);

  async function seedMeeting(
    recorder: UserKey,
    readers: readonly UserKey[],
    opts: { title?: string; visibility?: 'attendees' | 'org'; textRetentionDaysOffset?: number } = {},
  ): Promise<string> {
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
      [orgId, meetingId, users[recorder], opts.title ?? 'Họp chốt kế hoạch', opts.textRetentionDaysOffset ?? 365, opts.visibility ?? 'attendees'],
    );
    for (const reader of readers) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`,
        [orgId, randomUUID(), meetingId, users[reader]],
      );
    }
    return meetingId;
  }

  async function seedAiDraftItem(meetingId: string, title: string, opts: { tainted?: boolean; whenDate?: string | null; whoUserId?: string | null } = {}): Promise<string> {
    const itemId = randomUUID();
    const runId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, tainted, source_run_id)
         VALUES ($1, $2, $3, $4, '', $5, '', $6, 'draft', 'suggested', $7, $8)`,
        [orgId, itemId, meetingId, title, opts.whoUserId ?? null, opts.whenDate ?? null, opts.tainted ?? true, runId],
      );
      await c.query('COMMIT');
    });
    return itemId;
  }

  async function bearerFor(who: UserKey): Promise<string> {
    return new SignJWT({
      role: 'authenticated',
      email: `${who}@handoff.test`,
      session_id: randomUUID(),
      aal: 'aal1',
      is_anonymous: false,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SIGNING_PHRASE));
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(pool);
    const db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    pools.push(workerPool);

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });

    const httpConfig = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SIGNING_PHRASE,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const httpRuntime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
    }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    httpApp = createHttpApp({
      config: httpConfig,
      runtime: httpRuntime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(httpConfig, db),
      pool,
      aiEnabled: false,
    });

    for (const key of USER_KEYS) {
      users[key] = await upsertIdentity(db, { issuer: ISSUER, subject: key, email: `${key}@handoff.test`, name: null });
    }
    const created = await createOrg(runtime, asUser('owner'), 'Handoff Org');
    orgId = created.orgId;
    orgSlug = created.slug;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, users.recorder, users.attendee, users.other, users.viewer],
    );
    otherOrgId = (await createOrg(runtime, asUser('outsider'), 'Other Handoff Org')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [otherOrgId, users.recorder]);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('publishes with opt-in handoff preserving #6108 visibility, AI-off manual items, idempotency, and cross-user todo isolation', async () => {
    const privateMeetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp riêng khách A', visibility: 'attendees' });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: privateMeetingId,
      summary: 'Chốt điều khoản riêng với khách A.',
      decisions: ['Giữ mức chiết khấu 5%'],
    });
    const ownItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: privateMeetingId,
      title: 'Gửi phụ lục hợp đồng khách A',
      who: 'Recorder',
      whoUserId: users.recorder,
      when: '10/12',
      whenDate: '2026-12-10',
      transcriptSeconds: 15,
    });
    const unassignedItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: privateMeetingId,
      title: 'Lưu bản scan hợp đồng',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });
    const attendeeItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: privateMeetingId,
      title: 'Chuẩn bị tài liệu kỹ thuật',
      who: 'Attendee',
      whoUserId: users.attendee,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });

    // Publish with createNote + createPersonalTodos (AI off, manual items).
    const pub = await exec<{
      meetingId: string;
      results: number;
      items: number;
      handoff?: { noteId: string | null; todoIds: string[] };
    }>('recorder', 'meetings.result.publish', {
      meetingId: privateMeetingId,
      confirmed: true,
      createNote: true,
      createPersonalTodos: true,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(pub.results).toBe(1);
    expect(pub.items).toBe(3);
    expect(pub.handoff?.noteId).toBeTruthy();
    // Only unassigned + recorder-assigned items go to recorder's personal to-dos; attendee's item does not.
    expect(pub.handoff?.todoIds).toHaveLength(2);

    // #6108 invariant: attendees-only meeting produces a private note.
    const recNote = await query<Note>('recorder', 'notes.note.get', { noteId: pub.handoff!.noteId! });
    expect(recNote.visibility).toBe('private');
    expect(recNote.tainted).toBe(true);
    await expect(query('attendee', 'notes.note.get', { noteId: pub.handoff!.noteId! })).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND' });

    // ADR-0037 section 3: meetings.result.publish audit log never correlates private noteId with meetingId.
    const pubAudit = await sqlAdmin<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.result.publish' AND target_id = $2 ORDER BY occurred_at DESC LIMIT 1`,
      [orgId, privateMeetingId],
    );
    expect(pubAudit[0]?.detail).toMatchObject({ handoffNoteCreated: true, handoffTodoCount: 2 });
    expect(JSON.stringify(pubAudit[0]?.detail)).not.toContain(pub.handoff!.noteId!);

    // Manual action items produce untainted personal to-dos with due_on and meeting link.
    const ownTodo = await query<Todo>('recorder', 'notes.todo.get', { todoId: pub.handoff!.todoIds[0]! });
    expect(ownTodo.tainted).toBe(false);
    expect(ownTodo.sourceMeetingId).toBe(privateMeetingId);
    expect(ownTodo.dueOn).toBe('2026-12-10');
    expect(ownTodo.links).toEqual([expect.objectContaining({ targetType: 'meetings.meeting', targetId: privateMeetingId, available: true })]);

    // Idempotency: calling saveMeetingSummaryAsNote and saveMeetingActionItemsAsTodos again returns the exact same IDs.
    const repeatNote = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), { meetingId: privateMeetingId });
    expect(repeatNote.noteId).toBe(pub.handoff!.noteId);
    const repeatTodos = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), {
      meetingId: privateMeetingId,
      itemIds: [ownItem.itemId, unassignedItem.itemId],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(repeatTodos.todos.map((t) => ({ todoId: t.todoId, created: t.created }))).toEqual([
      { todoId: pub.handoff!.todoIds[0]!, created: false },
      { todoId: pub.handoff!.todoIds[1]!, created: false },
    ]);

    // Attendee saves their own action item in one click; another member / recorder cannot read attendee's personal to-do.
    const attTodo = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('attendee'), {
      meetingId: privateMeetingId,
      itemIds: [attendeeItem.itemId],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(attTodo.todos[0]?.created).toBe(true);
    await expect(query('recorder', 'notes.todo.get', { todoId: attTodo.todos[0]!.todoId })).rejects.toMatchObject({ code: 'TODO_NOT_FOUND' });
    await expect(query('owner', 'notes.todo.get', { todoId: attTodo.todos[0]!.todoId })).rejects.toMatchObject({ code: 'TODO_NOT_FOUND' });

    // Read state is strictly scoped to each caller.
    const recState = await query<NoteMeetingHandoffState>('recorder', 'notes.meeting_handoff.state', { meetingId: privateMeetingId });
    expect(recState.summaryNoteId).toBe(pub.handoff!.noteId);
    expect(recState.actionItemTodos.map((x) => x.actionItemId).sort()).toEqual([ownItem.itemId, unassignedItem.itemId].sort());

    const attState = await query<NoteMeetingHandoffState>('attendee', 'notes.meeting_handoff.state', { meetingId: privateMeetingId });
    expect(attState.summaryNoteId).toBeNull();
    expect(attState.actionItemTodos).toEqual([
      {
        actionItemId: attendeeItem.itemId,
        todoId: attTodo.todos[0]!.todoId,
        revision: 1,
        status: 'open',
        dueOn: null,
        dueTime: null,
        durationMinutes: null,
        timeZone: 'Asia/Ho_Chi_Minh',
        calendarEventId: null,
      },
    ]);

    // Org-visible meeting produces an org-visible summary note, while personal to-dos remain strictly owner-only.
    const orgMeetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp toàn công ty', visibility: 'org' });
    await exec('recorder', 'meetings.summary.save', { meetingId: orgMeetingId, summary: 'Thông báo chung quý 4.', decisions: [] });
    const orgItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: orgMeetingId,
      title: 'Cập nhật lịch nghỉ lễ',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });
    const orgPub = await exec<{ handoff?: { noteId: string | null; todoIds: string[] } }>('recorder', 'meetings.result.publish', {
      meetingId: orgMeetingId,
      confirmed: true,
      createNote: true,
      createPersonalTodos: true,
    });
    const sharedNote = await query<Note>('other', 'notes.note.get', { noteId: orgPub.handoff!.noteId! });
    expect(sharedNote.visibility).toBe('org');
    await expect(query('other', 'notes.todo.get', { todoId: orgPub.handoff!.todoIds[0]! })).rejects.toMatchObject({ code: 'TODO_NOT_FOUND' });
    const otherWork = await query<MyWork>('other', 'notes.my_work', {});
    expect(otherWork.todos.some((t) => t.id === orgPub.handoff!.todoIds[0])).toBe(false);

    // Trashing a personal to-do allows recreating a new one from the same action item,
    // and restoring the old trashed to-do returns a clean 409 until the active replacement is removed.
    await exec<TodoWritten>('recorder', 'notes.todo.delete', { todoId: orgPub.handoff!.todoIds[0]! });
    const recreated = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), {
      meetingId: orgMeetingId,
      itemIds: [orgItem.itemId],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(recreated.todos[0]?.created).toBe(true);
    expect(recreated.todos[0]?.todoId).not.toBe(orgPub.handoff!.todoIds[0]);

    await expect(
      exec('recorder', 'notes.todo.restore', { todoId: orgPub.handoff!.todoIds[0]! }),
    ).rejects.toMatchObject({ code: 'ACTION_ITEM_TODO_ALREADY_EXISTS', status: 409 });

    await exec<TodoWritten>('recorder', 'notes.todo.delete', { todoId: recreated.todos[0]!.todoId });
    await exec<TodoWritten>('recorder', 'notes.todo.restore', { todoId: orgPub.handoff!.todoIds[0]! });

    // Trashing a summary note allows recreating a new one, and restoring the old trashed note
    // returns a clean 409 until the active replacement is removed.
    await exec('recorder', 'notes.note.delete', { noteId: orgPub.handoff!.noteId! });
    const recreatedNote = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), { meetingId: orgMeetingId });
    expect(recreatedNote.noteId).not.toBe(orgPub.handoff!.noteId);
    await expect(
      exec('recorder', 'notes.note.restore', { noteId: orgPub.handoff!.noteId! }),
    ).rejects.toMatchObject({ code: 'MEETING_SUMMARY_NOTE_ALREADY_EXISTS', status: 409 });

    await exec('recorder', 'notes.note.delete', { noteId: recreatedNote.noteId });
    await exec('recorder', 'notes.note.restore', { noteId: orgPub.handoff!.noteId! });

    // On an org-visible meeting where both User A (recorder) and User B (other) saved summary notes,
    // User B's active summary note does not block User A from trashing and restoring their own note.
    const otherSummaryNote = await saveMeetingSummaryAsNote(runtime, orgId, asUser('other'), { meetingId: orgMeetingId });
    expect(otherSummaryNote.noteId).not.toBe(orgPub.handoff!.noteId);
    await exec('recorder', 'notes.note.delete', { noteId: orgPub.handoff!.noteId! });
    await exec('recorder', 'notes.note.restore', { noteId: orgPub.handoff!.noteId! });
    const restoredRecNote = await query<Note>('recorder', 'notes.note.get', { noteId: orgPub.handoff!.noteId! });
    const activeOtherNote = await query<Note>('other', 'notes.note.get', { noteId: otherSummaryNote.noteId });
    expect(restoredRecNote.deletedAt).toBeNull();
    expect(activeOtherNote.deletedAt).toBeNull();
  });

  it('refuses a personal to-do for an action item that already became a team task (#8859)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp có việc nhóm', visibility: 'org' });
    const make = (title: string) =>
      exec<{ itemId: string }>('recorder', 'meetings.action_item.create', { meetingId, title, who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null });
    const open = await make('Việc chưa nhận');
    const taken = await make('Việc đã thành việc nhóm');
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
    // The team task itself is Projects' business; here only the item's status matters, so flip it as accepting would.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_meetings.action_item SET status = 'accepted' WHERE org_id = $1 AND id = $2", [orgId, taken.itemId]);
      await c.query('COMMIT');
    });
    const input = { meetingId, timeZone: 'Asia/Ho_Chi_Minh' };

    await expect(saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), { ...input, itemIds: [taken.itemId] })).rejects.toMatchObject({
      code: 'ACTION_ITEM_ACCEPTED',
      status: 409,
    });
    // One accepted item in a list refuses the whole call, and no to-do is left behind for the open one.
    await expect(saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), { ...input, itemIds: [open.itemId, taken.itemId] })).rejects.toMatchObject({
      code: 'ACTION_ITEM_ACCEPTED',
    });
    const todosAfterRefusal = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_notes.todo WHERE org_id = $1 AND source_meeting_id = $2', [orgId, meetingId]);
    expect(todosAfterRefusal[0]!.n).toBe('0');

    // The item with no team task still saves.
    const saved = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), { ...input, itemIds: [open.itemId] });
    expect(saved.todos).toHaveLength(1);
  });

  it('enforces DRAFT_NOT_REVIEWED, marks AI-derived action item todos as tainted, rejects cross-org/unauthorized callers, and supports HTTP RPC', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp AI Vy', visibility: 'org' });
    const aiItemId = await seedAiDraftItem(meetingId, 'Gửi báo giá gói Pro từ Vy', { tainted: true, whenDate: '2026-12-20' });

    // Unreviewed AI draft cannot be turned into personal to-do before human review.
    await expect(
      saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), {
        meetingId,
        itemIds: [aiItemId],
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).rejects.toMatchObject({ code: 'DRAFT_NOT_REVIEWED', status: 409 });

    // Non-attendee cannot access attendees-only meeting items; cross-org caller cannot access orgId meeting.
    const privateId = await seedMeeting('recorder', ['attendee'], { title: 'Họp mật', visibility: 'attendees' });
    const privItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId: privateId,
      title: 'Việc mật',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: privateId, confirmed: true });
    await expect(
      saveMeetingActionItemsAsTodos(runtime, orgId, asUser('other'), {
        meetingId: privateId,
        itemIds: [privItem.itemId],
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    await expect(
      saveMeetingActionItemsAsTodos(runtime, otherOrgId, asUser('recorder'), {
        meetingId: privateId,
        itemIds: [privItem.itemId],
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Viewer cannot create personal to-dos.
    await expect(
      saveMeetingActionItemsAsTodos(runtime, orgId, asUser('viewer'), {
        meetingId: privateId,
        itemIds: [privItem.itemId],
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Recorder marks AI draft as reviewed and publishes: fromAi stays true so derived personal to-do starts tainted = true.
    await exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [aiItemId] });
    const results = await query<MeetingResults>('recorder', 'meetings.result.get', { meetingId });
    expect(results.items.find((i) => i.id === aiItemId)?.fromAi).toBe(true);
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });

    const jwt = await bearerFor('attendee');
    const rpcRes = await httpApp.request('/api/rpc/notes/todos/fromMeetingActionItem', {
      method: 'POST',
      headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json', 'x-ludy-org': orgSlug },
      body: JSON.stringify({ json: { meetingId, itemIds: [aiItemId] } }),
    });
    expect(rpcRes.status).toBe(200);
    const rpcBody = (await rpcRes.json()) as { json: TodoFromMeetingActionItemsResult };
    expect(rpcBody.json.todos).toHaveLength(1);
    const aiTodo = await query<Todo>('attendee', 'notes.todo.get', { todoId: rpcBody.json.todos[0]!.todoId });
    expect(aiTodo.tainted).toBe(true);
    expect(aiTodo.dueOn).toBe('2026-12-20');
  });

  it('enforces source column immutability and cascades deletion across meeting delete, owner delete, redaction, retention shred, replay shred, and PDPL erase', async () => {
    const tenantRole = 'ludy_tenant';
    for (const column of ['source_meeting_id', 'source_action_item_id']) {
      const priv = await sqlAdmin<{ ok: boolean }>(`SELECT has_column_privilege($1, 'ludy_notes.todo', $2, 'UPDATE') AS ok`, [tenantRole, column]);
      expect(priv[0]?.ok).toBe(false);
    }

    const createPublishedWithTodo = async (title: string) => {
      const mId = await seedMeeting('recorder', ['attendee'], { title, visibility: 'org' });
      await exec('recorder', 'meetings.summary.save', { meetingId: mId, summary: `Tóm tắt ${title}`, decisions: [] });
      await exec('recorder', 'meetings.action_item.create', {
        meetingId: mId,
        title: `Việc từ ${title}`,
        who: '',
        whoUserId: null,
        when: '',
        whenDate: null,
        transcriptSeconds: null,
      });
      const res = await exec<{ handoff?: { noteId: string | null; todoIds: string[] } }>('recorder', 'meetings.result.publish', {
        meetingId: mId,
        confirmed: true,
        createNote: true,
        createPersonalTodos: true,
      });
      return { meetingId: mId, noteId: res.handoff!.noteId!, todoId: res.handoff!.todoIds[0]! };
    };

    const manualTodo = await exec<TodoWritten>('recorder', 'notes.todo.create', {
      title: 'Việc tạo tay không gắn nguồn',
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    const mDelete = await createPublishedWithTodo('Xóa bởi người ghi');
    const mOwnerDelete = await createPublishedWithTodo('Xóa bởi chủ sở hữu');
    const mRedact = await createPublishedWithTodo('Ẩn thông tin nhạy cảm');
    const mTextShred = await createPublishedWithTodo('Hết hạn lưu văn bản');
    const mReplay = await createPublishedWithTodo('Shred replay');
    const mPdpl = await createPublishedWithTodo('Họp với pdpl.xoa@example.com');
    const mDraftExpiry = await createPublishedWithTodo('Hết hạn bản nháp lời nói');

    // Immutability check: trigger rejects even superuser/admin UPDATE on source_meeting_id or source_action_item_id.
    await expect(
      sqlAdmin(`UPDATE ludy_notes.todo SET source_meeting_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, mOwnerDelete.meetingId, mDelete.todoId]),
    ).rejects.toThrow(/TODO_SOURCE_IMMUTABLE/);
    await expect(
      sqlAdmin(`UPDATE ludy_notes.todo SET source_action_item_id = $2 WHERE org_id = $1 AND id = $3`, [orgId, randomUUID(), mDelete.todoId]),
    ).rejects.toThrow(/TODO_SOURCE_IMMUTABLE/);

    const todoExists = async (todoId: string) =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.todo WHERE org_id = $1 AND id = $2`, [orgId, todoId])).length > 0;
    const noteExists = async (noteId: string) =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.note WHERE org_id = $1 AND id = $2`, [orgId, noteId])).length > 0;

    // 1. Recorder deletes meeting -> derived note and todo deleted.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: mDelete.meetingId });
    expect(await todoExists(mDelete.todoId)).toBe(false);
    expect(await noteExists(mDelete.noteId)).toBe(false);

    // 2. Owner deletes meeting -> derived note and todo deleted.
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: mOwnerDelete.meetingId }, { actor: asOwnerMfa(), orgId });
    expect(await todoExists(mOwnerDelete.todoId)).toBe(false);
    expect(await noteExists(mOwnerDelete.noteId)).toBe(false);

    // 3. Recorder redaction -> procedure_notes_erase -> source_notes_drop deletes derived note and todo.
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: mRedact.meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Gọi 0912 345 678 để xác nhận.' }],
    });
    const candidates = await query<{ candidates: Array<{ surface: string; targetId: string; kind: string; startPos: number; version: string }> }>(
      'recorder',
      'meetings.transcript.redact_candidates',
      { meetingId: mRedact.meetingId },
    );
    const segCandidate = candidates.candidates.find((c) => c.surface === 'transcript_segment.text')!;
    await exec('recorder', 'meetings.transcript.redact', {
      meetingId: mRedact.meetingId,
      confirmed: true,
      items: [{ surface: segCandidate.surface, targetId: segCandidate.targetId, decisionIndex: null, kind: segCandidate.kind, startPos: segCandidate.startPos, version: segCandidate.version }],
    });
    expect(await todoExists(mRedact.todoId)).toBe(false);
    expect(await noteExists(mRedact.noteId)).toBe(false);

    // 4. Retention text shred -> meeting_text_purge -> trigger deletes derived note and todo.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`, [orgId, mTextShred.meetingId]);
    const textShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: mTextShred.meetingId, kind: 'text' }, { actor: { type: 'system', component: 'handoff-test' }, orgId });
    expect(textShred.applied).toBe(true);
    expect(await todoExists(mTextShred.todoId)).toBe(false);
    expect(await noteExists(mTextShred.noteId)).toBe(false);

    // 5. Archive replay shred -> meeting_replay_shred -> trigger deletes derived note and todo.
    const replayShred = await worker.execute<{ deleted: boolean }>('meetings.shred.replay', { meetingId: mReplay.meetingId }, { actor: { type: 'system', component: 'handoff-test' }, orgId });
    expect(replayShred.deleted).toBe(true);
    expect(await todoExists(mReplay.todoId)).toBe(false);
    expect(await noteExists(mReplay.noteId)).toBe(false);

    // 6. PDPL personal_data.erase -> personal_erase -> procedure_notes_drop -> source_notes_drop deletes derived note and todo.
    await runtime.execute('kernel.personal_data.erase', { value: 'pdpl.xoa@example.com' }, { actor: asOwnerMfa(), orgId, idempotencyKey: randomUUID() });
    expect(await todoExists(mPdpl.todoId)).toBe(false);
    expect(await noteExists(mPdpl.noteId)).toBe(false);

    // 7. Draft transcript expiry (kind: 'draft') keeps published summary note and personal to-do, and manual todo is untouched.
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: mDraftExpiry.meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Nháp cũ.' }],
    });
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2`, [orgId, mDraftExpiry.meetingId]);
    const draftShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: mDraftExpiry.meetingId, kind: 'draft' }, { actor: { type: 'system', component: 'handoff-test' }, orgId });
    expect(draftShred.applied).toBe(true);
    expect(await todoExists(mDraftExpiry.todoId)).toBe(true);
    expect(await noteExists(mDraftExpiry.noteId)).toBe(true);
    expect(await todoExists(manualTodo.todoId)).toBe(true);
  });

  it('skips handoff cleanly during publish when notes is disabled for the org, while refusing direct notes.* calls with MODULE_OFF', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp khi Notes tắt', visibility: 'org' });
    await exec('recorder', 'meetings.summary.save', { meetingId, summary: 'Tóm tắt khi Notes tắt.', decisions: [] });
    const item = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId,
      title: 'Việc khi Notes tắt',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });

    await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: false });
    try {
      const pub = await exec<{ results: number; items: number; handoff?: { noteId: string | null; todoIds: string[] } }>(
        'recorder',
        'meetings.result.publish',
        { meetingId, confirmed: true, createNote: true, createPersonalTodos: true },
      );
      expect(pub.results).toBe(1);
      expect(pub.items).toBe(1);
      expect(pub.handoff).toEqual({ noteId: null, todoIds: [] });

      await expect(query('recorder', 'notes.meeting_handoff.state', { meetingId })).rejects.toMatchObject({ code: 'MODULE_OFF' });
      await expect(
        saveMeetingActionItemsAsTodos(runtime, orgId, asUser('recorder'), { meetingId, itemIds: [item.itemId], timeZone: 'Asia/Ho_Chi_Minh' }),
      ).rejects.toMatchObject({ code: 'MODULE_OFF' });
    } finally {
      await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: true });
    }
  });

  it('exposes sourceMeetingId/sourceKind on NoteSummary, places summary notes into optional notebookId, and safely refreshes with version snapshotting + #6108 guard (#7084)', async () => {
    const sharedNb = await exec<NotebookWritten>('recorder', 'notes.notebook.create', {
      name: 'Sổ tay cuộc họp chung',
      visibility: 'org',
    });
    const privateNb = await exec<NotebookWritten>('recorder', 'notes.notebook.create', {
      name: 'Sổ tay riêng của recorder',
      visibility: 'private',
    });
    const otherPrivateNb = await exec<NotebookWritten>('attendee', 'notes.notebook.create', {
      name: 'Sổ tay riêng của attendee',
      visibility: 'private',
    });

    // 1. Org-visible meeting: rejects private notebook (#6108) and other user's private notebook (404), accepts shared notebook.
    const orgMeetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp tổng kết Q4', visibility: 'org' });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: orgMeetingId,
      summary: 'Chốt doanh thu quý 4.',
      decisions: ['Mở rộng kênh đại lý'],
    });
    await exec('recorder', 'meetings.action_item.create', {
      meetingId: orgMeetingId,
      title: 'Gửi kế hoạch đại lý',
      who: 'Minh',
      whoUserId: users.recorder,
      when: '15/12',
      whenDate: '2026-12-15',
      transcriptSeconds: 20,
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });

    await expect(
      saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
        meetingId: orgMeetingId,
        notebookId: privateNb.notebookId,
      }),
    ).rejects.toMatchObject({ code: 'NOTES_SHARED_NOTE_PRIVATE_NOTEBOOK', status: 422 });

    await expect(
      saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
        meetingId: orgMeetingId,
        notebookId: otherPrivateNb.notebookId,
      }),
    ).rejects.toMatchObject({ code: 'NOTEBOOK_NOT_FOUND', status: 404 });

    const saved = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
      meetingId: orgMeetingId,
      notebookId: sharedNb.notebookId,
      includeHeldAt: true,
    });

    // NoteSummary from notes.note.list exposes sourceMeetingId and sourceKind = 'summary', while manual notes expose null.
    const manualNote = await exec<{ noteId: string; revision: number }>('recorder', 'notes.note.create', {
      title: 'Ghi chú tay',
      body: 'Nội dung tay',
      visibility: 'private',
    });
    const listed = await query<NoteSummary[]>('recorder', 'notes.note.list', { view: 'mine', limit: 50 });
    const summaryItem = listed.find((n) => n.id === saved.noteId);
    const manualItem = listed.find((n) => n.id === manualNote.noteId);
    expect(summaryItem?.sourceMeetingId).toBe(orgMeetingId);
    expect(summaryItem?.sourceKind).toBe('summary');
    expect(summaryItem?.notebookId).toBe(sharedNb.notebookId);
    expect(manualItem?.sourceMeetingId).toBeNull();
    expect(manualItem?.sourceKind).toBeNull();

    // Rich format includes held time, summary, decisions, and action items checklist.
    const initialNote = await query<Note>('recorder', 'notes.note.get', { noteId: saved.noteId });
    expect(initialNote.body).toContain('_Thời gian họp:');
    expect(initialNote.body).toContain('Chốt doanh thu quý 4.');
    expect(initialNote.body).toContain('## Quyết định');
    expect(initialNote.body).toContain('## Công việc cần làm');
    expect(initialNote.body).toContain('- [ ] Gửi kế hoạch đại lý (Minh, 2026-12-15)');
    expect(initialNote.tainted).toBe(true);

    // 2. Author edits note, then meeting minutes are updated and republished -> safe refresh snapshots author's edits first.
    await exec('recorder', 'notes.note.update', {
      noteId: saved.noteId,
      revision: initialNote.revision,
      body: 'Ghi chú riêng của tác giả cần giữ lại trong lịch sử.',
    });
    const editedNote = await query<Note>('recorder', 'notes.note.get', { noteId: saved.noteId });
    expect(editedNote.tainted).toBe(false);

    await exec('recorder', 'meetings.summary.save', {
      meetingId: orgMeetingId,
      summary: 'Bản cập nhật mới: doanh thu quý 4 vượt 12%.',
      decisions: ['Mở rộng kênh đại lý', 'Tăng ngân sách hỗ trợ'],
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });

    // Non-author cannot refresh another user's note.
    await expect(
      refreshMeetingSummaryNote(runtime, orgId, asUser('attendee'), { noteId: saved.noteId }),
    ).rejects.toMatchObject({ code: 'NOTE_AUTHOR_ONLY', status: 403 });

    // Manual note cannot be refreshed from meeting summary.
    await expect(
      refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: manualNote.noteId }),
    ).rejects.toMatchObject({ code: 'NOTE_NOT_MEETING_SUMMARY', status: 409 });

    const refreshed = await refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: saved.noteId });
    expect(refreshed.revision).toBe(editedNote.revision + 1);

    const afterRefresh = await query<Note>('recorder', 'notes.note.get', { noteId: saved.noteId });
    expect(afterRefresh.body).toContain('Bản cập nhật mới: doanh thu quý 4 vượt 12%.');
    expect(afterRefresh.body).toContain('- Tăng ngân sách hỗ trợ');
    expect(afterRefresh.tainted).toBe(true);
    expect(afterRefresh.sourceMeetingId).toBe(orgMeetingId);
    expect(afterRefresh.sourceKind).toBe('summary');
    expect(afterRefresh.notebookId).toBe(sharedNb.notebookId);

    // Version history preserved the author's pre-refresh edit.
    const versions = await query<NoteVersion[]>('recorder', 'notes.note.versions', { noteId: saved.noteId });
    expect(versions.some((v) => v.body === 'Ghi chú riêng của tác giả cần giữ lại trong lịch sử.')).toBe(true);

    // 3. #6108 visibility guard on refresh: attendees-only meeting cannot refresh into a note that was later shared with org.
    const privMeetingId = await seedMeeting('recorder', ['attendee'], { title: 'Họp kín nhân sự', visibility: 'attendees' });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: privMeetingId,
      summary: 'Bản 1 họp kín.',
      decisions: [],
    });
    const pubPriv = await exec<{ handoff?: { noteId: string | null } }>('recorder', 'meetings.result.publish', {
      meetingId: privMeetingId,
      confirmed: true,
      createNote: true,
      notebookId: privateNb.notebookId,
    });
    const privNoteId = pubPriv.handoff?.noteId as string;
    expect(privNoteId).toBeTruthy();

    // Move out of private notebook and share note with org, then update attendees-only minutes.
    const privNote = await query<Note>('recorder', 'notes.note.get', { noteId: privNoteId });
    expect(privNote.notebookId).toBe(privateNb.notebookId);
    await exec('recorder', 'notes.note.update', { noteId: privNoteId, revision: privNote.revision, notebookId: null });
    await exec('recorder', 'notes.note.set_visibility', { noteId: privNoteId, visibility: 'org' });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: privMeetingId,
      summary: 'Bản 2 họp kín mới.',
      decisions: [],
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: privMeetingId, confirmed: true });

    await expect(
      refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: privNoteId }),
    ).rejects.toMatchObject({ code: 'NOTES_MEETING_VISIBILITY_RESTRICTED', status: 409 });
  });

  it('creates and promotes meeting summaries and procedures as Wave 18A SOP drafts while preserving #6108 visibility, idempotency, handoff metadata, and erasure (#8597)', async () => {
    // Contract validation: reviewDueOn requires asSop = true.
    expect(
      zNoteFromMeetingSummary.safeParse({
        meetingId: randomUUID(),
        reviewDueOn: '2027-06-01',
      }).success,
    ).toBe(false);

    // 1. Direct 1-click SOP creation from an attendees-only meeting stays private (#6108) and creates a Wave 18A SOP draft.
    const privMeetingId = await seedMeeting('recorder', ['attendee'], {
      title: 'Họp quy trình nội bộ nhóm',
      visibility: 'attendees',
    });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: privMeetingId,
      summary: 'Chốt các bước tiếp nhận yêu cầu mới trong nhóm.',
      decisions: ['Dùng biểu mẫu chuẩn trước khi bàn giao'],
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: privMeetingId, confirmed: true });

    const privSop = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
      meetingId: privMeetingId,
      includeHeldAt: true,
      asSop: true,
      reviewDueOn: '2027-06-01',
    });
    const privSopNote = await query<Note>('recorder', 'notes.note.get', { noteId: privSop.noteId });
    expect(privSopNote.visibility).toBe('private');
    expect(privSopNote.docKind).toBe('sop');
    expect(privSopNote.sopStatus).toBe('draft');
    expect(privSopNote.reviewDueOn).toBe('2027-06-01');
    expect(privSopNote.sourceMeetingId).toBe(privMeetingId);
    expect(privSopNote.sourceKind).toBe('summary');
    expect(privSopNote.tainted).toBe(true);
    await expect(query('attendee', 'notes.note.get', { noteId: privSop.noteId })).rejects.toMatchObject({
      code: 'NOTE_NOT_FOUND',
    });

    // Handoff state returns SOP metadata strictly scoped to the caller.
    const recHandoff = await query<NoteMeetingHandoffState>('recorder', 'notes.meeting_handoff.state', {
      meetingId: privMeetingId,
    });
    expect(recHandoff.summaryNoteId).toBe(privSop.noteId);
    expect(recHandoff.summaryNoteRevision).toBe(privSop.revision);
    expect(recHandoff.summaryNoteDocKind).toBe('sop');
    expect(recHandoff.summaryNoteSopStatus).toBe('draft');
    expect(recHandoff.summaryNoteReviewDueOn).toBe('2027-06-01');

    const attHandoff = await query<NoteMeetingHandoffState>('attendee', 'notes.meeting_handoff.state', {
      meetingId: privMeetingId,
    });
    expect(attHandoff.summaryNoteId).toBeNull();
    expect(attHandoff.summaryNoteDocKind).toBeNull();
    expect(attHandoff.summaryNoteSopStatus).toBeNull();

    // Deleting the source meeting still cascades erasure to the SOP draft.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: privMeetingId });
    await expect(query('recorder', 'notes.note.get', { noteId: privSop.noteId })).rejects.toMatchObject({
      code: 'NOTE_NOT_FOUND',
    });

    // 2. Existing regular summary note from an org-visible meeting promotes in-place to SOP draft without duplication,
    //    and re-running with asSop: true after activation stays idempotent (never downgrades active -> draft).
    const orgMeetingId = await seedMeeting('recorder', ['attendee'], {
      title: 'Họp chuẩn hóa quy trình bán hàng',
      visibility: 'org',
    });
    await exec('recorder', 'meetings.summary.save', {
      meetingId: orgMeetingId,
      summary: 'Thống nhất 3 bước xác nhận đơn hàng toàn công ty.',
      decisions: ['Kiểm tra tồn kho trước khi báo giá'],
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });

    const regular = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
      meetingId: orgMeetingId,
      includeHeldAt: true,
    });
    const beforePromote = await query<Note>('recorder', 'notes.note.get', { noteId: regular.noteId });
    expect(beforePromote.visibility).toBe('org');
    expect(beforePromote.docKind).toBe('note');
    expect(beforePromote.sopStatus).toBeNull();

    const promoted = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
      meetingId: orgMeetingId,
      includeHeldAt: true,
      asSop: true,
      reviewDueOn: '2027-09-15',
    });
    expect(promoted.noteId).toBe(regular.noteId);
    expect(promoted.revision).toBe(regular.revision + 1);

    const afterPromote = await query<Note>('other', 'notes.note.get', { noteId: promoted.noteId });
    expect(afterPromote.visibility).toBe('org');
    expect(afterPromote.docKind).toBe('sop');
    expect(afterPromote.sopStatus).toBe('draft');
    expect(afterPromote.reviewDueOn).toBe('2027-09-15');

    const activated = await exec<{ noteId: string; revision: number }>('recorder', 'notes.note.set_sop_status', {
      noteId: promoted.noteId,
      expectedRevision: promoted.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-09-15',
    });
    const repeatAsSop = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
      meetingId: orgMeetingId,
      asSop: true,
    });
    expect(repeatAsSop.noteId).toBe(promoted.noteId);
    expect(repeatAsSop.revision).toBe(activated.revision);
    const stillActive = await query<Note>('recorder', 'notes.note.get', { noteId: promoted.noteId });
    expect(stillActive.sopStatus).toBe('active');
    expect(stillActive.reviewDueOn).toBe('2027-09-15');
    expect(stillActive.verifiedBy).toBe(users.recorder);

    // 2b. Refreshing a verified, active SOP from republished minutes drops it to needs-review (#8860): the new text is unreviewed, so draft and no verification.
    const refreshAudits = async () =>
      sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'notes.note.refresh_from_meeting_summary' AND target_id = $2 ORDER BY occurred_at`,
        [orgId, promoted.noteId],
      );
    await exec('recorder', 'meetings.summary.save', {
      meetingId: orgMeetingId,
      summary: 'Bản sửa: 4 bước xác nhận đơn hàng, thêm bước kiểm tra công nợ.',
      decisions: ['Kiểm tra tồn kho và công nợ trước khi báo giá'],
    });
    await exec('recorder', 'meetings.result.publish', { meetingId: orgMeetingId, confirmed: true });
    const sopRefreshed = await refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: promoted.noteId });
    const afterSopRefresh = await query<Note>('recorder', 'notes.note.get', { noteId: promoted.noteId });
    expect(afterSopRefresh.body).toContain('thêm bước kiểm tra công nợ');
    expect(afterSopRefresh.docKind).toBe('sop');
    expect(afterSopRefresh.sopStatus).toBe('draft');
    expect(afterSopRefresh.verifiedBy ?? null).toBeNull();
    expect(afterSopRefresh.verifiedAt ?? null).toBeNull();
    expect(afterSopRefresh.tainted).toBe(true);
    expect(afterSopRefresh.reviewDueOn).toBe('2027-09-15');
    expect(afterSopRefresh.revision).toBe(sopRefreshed.revision);
    const sopVersions = await query<NoteVersion[]>('recorder', 'notes.note.versions', { noteId: promoted.noteId });
    expect(sopVersions.some((v) => v.body.includes('Thống nhất 3 bước xác nhận đơn hàng'))).toBe(true);
    const refreshAudit = (await refreshAudits()).at(-1)!.detail;
    expect(refreshAudit).toMatchObject({ needsReview: true, refreshedFromMeeting: true });
    expect(refreshAudit.changed).toEqual(expect.arrayContaining(['sopStatus', 'verifiedBy', 'verifiedAt']));
    // Unchanged minutes change nothing, so a re-verified SOP stays verified.
    const reverified = await exec<{ noteId: string; revision: number }>('recorder', 'notes.note.set_sop_status', {
      noteId: promoted.noteId,
      expectedRevision: afterSopRefresh.revision,
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-09-15',
    });
    const sameAgain = await refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: promoted.noteId });
    expect(sameAgain.revision).toBe(reverified.revision);
    expect((await query<Note>('recorder', 'notes.note.get', { noteId: promoted.noteId })).sopStatus).toBe('active');

    // 3. notes.note.from_meeting_procedure creates a private tainted Wave 18A SOP draft (#5888 + #8597).
    const procSaved = await exec<{ noteId: string; revision: number }>('recorder', 'notes.note.from_meeting_procedure', {
      meetingId: orgMeetingId,
      runId: randomUUID(),
      title: 'Quy trình xác nhận đơn hàng',
      body: '1. Kiểm tra tồn kho (An, 00:10)\n2. Gửi báo giá (Bình, 00:45)',
    });
    const procNote = await query<Note>('recorder', 'notes.note.get', { noteId: procSaved.noteId });
    expect(procNote.visibility).toBe('private');
    expect(procNote.docKind).toBe('sop');
    expect(procNote.sopStatus).toBe('draft');
    expect(procNote.tainted).toBe(true);
    expect(procNote.sourceMeetingId).toBe(orgMeetingId);
    expect(procNote.sourceKind).toBe('procedure');
    await expect(query('other', 'notes.note.get', { noteId: procSaved.noteId })).rejects.toMatchObject({
      code: 'NOTE_NOT_FOUND',
    });
  });

  it('returns caller-scoped timebox metadata in meetingHandoffState across timeblock and untimeblock (#8659)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee'], {
      title: 'Họp triển khai kế hoạch tuần',
      visibility: 'attendees',
    });
    await exec('recorder', 'meetings.summary.save', {
      meetingId,
      summary: 'Chốt các đầu việc cần xếp lịch trong tuần.',
      decisions: [],
    });
    const attendeeItem = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId,
      title: 'Gửi đề xuất giá cho khách hàng',
      who: 'Người dự',
      whoUserId: users.attendee,
      when: 'Thứ ba',
      whenDate: '2027-06-08',
      transcriptSeconds: null,
    });
    await exec('recorder', 'meetings.result.publish', {
      meetingId,
      confirmed: true,
    });

    const created = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('attendee'), {
      meetingId,
      itemIds: [attendeeItem.itemId],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const todo = created.todos[0]!;
    expect(todo.created).toBe(true);

    const scheduled = await exec<{ todoId: string; revision: number; calendarEventId: string; durationMinutes: number }>(
      'attendee',
      'notes.todo.timeblock',
      {
        todoId: todo.todoId,
        revision: todo.revision,
        dueOn: '2027-06-08',
        dueTime: '09:30',
        durationMinutes: 60,
        timeZone: 'Asia/Ho_Chi_Minh',
      },
    );

    const attendeeState = await query<NoteMeetingHandoffState>('attendee', 'notes.meeting_handoff.state', {
      meetingId,
    });
    expect(attendeeState.actionItemTodos).toEqual([
      {
        actionItemId: attendeeItem.itemId,
        todoId: todo.todoId,
        revision: scheduled.revision,
        status: 'open',
        dueOn: '2027-06-08',
        dueTime: '09:30',
        durationMinutes: 60,
        timeZone: 'Asia/Ho_Chi_Minh',
        calendarEventId: scheduled.calendarEventId,
      },
    ]);

    // ADR-0037 isolation: recorder and org owner never see attendee's personal to-do or timebox metadata.
    const recorderState = await query<NoteMeetingHandoffState>('recorder', 'notes.meeting_handoff.state', {
      meetingId,
    });
    expect(recorderState.actionItemTodos).toEqual([]);
    const ownerState = await query<NoteMeetingHandoffState>('owner', 'notes.meeting_handoff.state', {
      meetingId,
    });
    expect(ownerState.actionItemTodos).toEqual([]);

    const unscheduled = await exec<{ todoId: string; revision: number; clearedDueTime: boolean }>(
      'attendee',
      'notes.todo.untimeblock',
      {
        todoId: todo.todoId,
        revision: scheduled.revision,
        clearDueTime: true,
      },
    );
    const afterClear = await query<NoteMeetingHandoffState>('attendee', 'notes.meeting_handoff.state', {
      meetingId,
    });
    expect(afterClear.actionItemTodos).toEqual([
      {
        actionItemId: attendeeItem.itemId,
        todoId: todo.todoId,
        revision: unscheduled.revision,
        status: 'open',
        dueOn: '2027-06-08',
        dueTime: null,
        durationMinutes: null,
        timeZone: 'Asia/Ho_Chi_Minh',
        calendarEventId: null,
      },
    ]);
  });

  it('erases a verified org-visible SOP, its version history and a procedure SOP on every delete path, and keeps the summary SOP on draft expiry (#8862)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'handoff-sop-erase-test' };
    const seedSop = async (title: string) => {
      const meetingId = await seedMeeting('recorder', ['attendee'], { title, visibility: 'org' });
      await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Bước một của ${title}.`, decisions: [] });
      await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
      const promoted = await saveMeetingSummaryAsNote(runtime, orgId, asUser('recorder'), {
        meetingId,
        includeHeldAt: true,
        asSop: true,
        reviewDueOn: '2027-09-15',
      });
      // Republished minutes refresh the note, which leaves a version snapshot behind.
      await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Bước một và bước hai của ${title}.`, decisions: [] });
      await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
      const refreshed = await refreshMeetingSummaryNote(runtime, orgId, asUser('recorder'), { noteId: promoted.noteId });
      await exec('recorder', 'notes.note.set_sop_status', {
        noteId: promoted.noteId,
        expectedRevision: refreshed.revision,
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2027-09-15',
      });
      const procedure = await exec<{ noteId: string }>('recorder', 'notes.note.from_meeting_procedure', {
        meetingId,
        runId: randomUUID(),
        title: `Quy trình ${title}`,
        body: '1. Kiểm tra (An, 00:10)\n2. Gửi báo giá (Bình, 00:45)',
      });
      const summary = await query<Note>('recorder', 'notes.note.get', { noteId: promoted.noteId });
      expect(summary).toMatchObject({ visibility: 'org', docKind: 'sop', sopStatus: 'active' });
      return { meetingId, summaryNoteId: promoted.noteId, procedureNoteId: procedure.noteId };
    };
    const noteRows = async (ids: string[]) =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.note WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, ids])).length;
    const versionRows = async (noteId: string) =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.note_version WHERE org_id = $1 AND note_id = $2`, [orgId, noteId])).length;
    const expectGone = async (sop: { summaryNoteId: string; procedureNoteId: string }) => {
      expect(await noteRows([sop.summaryNoteId, sop.procedureNoteId])).toBe(0);
      expect(await versionRows(sop.summaryNoteId)).toBe(0);
    };

    const byDelete = await seedSop('Xóa bởi người ghi SOP');
    const byOwner = await seedSop('Xóa bởi chủ sở hữu SOP');
    const byRedact = await seedSop('Ẩn thông tin SOP');
    const byTextShred = await seedSop('Hết hạn văn bản SOP');
    const byReplay = await seedSop('Shred replay SOP');
    const byPdpl = await seedSop('Họp quy trình với sop.xoa@example.com');
    const byDraft = await seedSop('Hết hạn bản nháp SOP');

    for (const sop of [byDelete, byOwner, byRedact, byTextShred, byReplay, byPdpl, byDraft]) {
      expect(await noteRows([sop.summaryNoteId, sop.procedureNoteId])).toBe(2);
      expect(await versionRows(sop.summaryNoteId)).toBeGreaterThan(0);
    }

    // 1. The recorder deletes the meeting.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: byDelete.meetingId });
    await expectGone(byDelete);

    // 2. The owner deletes the meeting.
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: byOwner.meetingId }, { actor: asOwnerMfa(), orgId });
    await expectGone(byOwner);

    // 3. A redaction of the transcript.
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: byRedact.meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Gọi 0912 345 678 để xác nhận.' }],
    });
    const candidates = await query<{ candidates: Array<{ surface: string; targetId: string; kind: string; startPos: number; version: string }> }>(
      'recorder',
      'meetings.transcript.redact_candidates',
      { meetingId: byRedact.meetingId },
    );
    const segCandidate = candidates.candidates.find((c) => c.surface === 'transcript_segment.text')!;
    await exec('recorder', 'meetings.transcript.redact', {
      meetingId: byRedact.meetingId,
      confirmed: true,
      items: [{ surface: segCandidate.surface, targetId: segCandidate.targetId, decisionIndex: null, kind: segCandidate.kind, startPos: segCandidate.startPos, version: segCandidate.version }],
    });
    await expectGone(byRedact);

    // 4. The retention shred of the text.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`, [orgId, byTextShred.meetingId]);
    const textShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: byTextShred.meetingId, kind: 'text' }, { actor: SYSTEM, orgId });
    expect(textShred.applied).toBe(true);
    await expectGone(byTextShred);

    // 5. The archive replay shred.
    const replayShred = await worker.execute<{ deleted: boolean }>('meetings.shred.replay', { meetingId: byReplay.meetingId }, { actor: SYSTEM, orgId });
    expect(replayShred.deleted).toBe(true);
    await expectGone(byReplay);

    // 6. The personal data erase of a person named in the title.
    await runtime.execute('kernel.personal_data.erase', { value: 'sop.xoa@example.com' }, { actor: asOwnerMfa(), orgId, idempotencyKey: randomUUID() });
    await expectGone(byPdpl);

    // 7. The draft transcript expiry is not an erasure of the minutes: the summary SOP and its version history stay.
    //    The procedure SOP is drawn from the draft transcript, so it goes with it (#5888).
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: byDraft.meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Nháp cũ.' }],
    });
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2`, [orgId, byDraft.meetingId]);
    const draftShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: byDraft.meetingId, kind: 'draft' }, { actor: SYSTEM, orgId });
    expect(draftShred.applied).toBe(true);
    expect(await noteRows([byDraft.summaryNoteId])).toBe(1);
    expect(await noteRows([byDraft.procedureNoteId])).toBe(0);
    expect(await versionRows(byDraft.summaryNoteId)).toBeGreaterThan(0);
  });

  it('cancels the calendar block of a timeboxed to-do when its meeting is deleted or shredded, and leaves other blocks alone (#8862)', async () => {
    const SYSTEM = { type: 'system' as const, component: 'handoff-timebox-erase-test' };
    const seedTimeboxed = async (title: string, dueTime: string) => {
      const meetingId = await seedMeeting('recorder', ['attendee'], { title, visibility: 'attendees' });
      await exec('recorder', 'meetings.summary.save', { meetingId, summary: `Tóm tắt ${title}`, decisions: [] });
      const item = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
        meetingId,
        title: `Việc ${title}`,
        who: 'Người dự',
        whoUserId: users.attendee,
        when: 'Thứ ba',
        whenDate: '2027-06-08',
        transcriptSeconds: null,
      });
      await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
      const created = await saveMeetingActionItemsAsTodos(runtime, orgId, asUser('attendee'), {
        meetingId,
        itemIds: [item.itemId],
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      const todo = created.todos[0]!;
      const scheduled = await exec<{ revision: number; calendarEventId: string }>('attendee', 'notes.todo.timeblock', {
        todoId: todo.todoId,
        revision: todo.revision,
        dueOn: '2027-06-08',
        dueTime,
        durationMinutes: 30,
        timeZone: 'Asia/Ho_Chi_Minh',
      });
      return { meetingId, todoId: todo.todoId, eventId: scheduled.calendarEventId };
    };
    const eventOf = async (eventId: string) =>
      (
        await sqlAdmin<{ status: string; cancelled_by: string | null; cancelled_at: Date | null }>(
          `SELECT status, cancelled_by, cancelled_at FROM ludy_kernel.calendar_event WHERE org_id = $1 AND id = $2`,
          [orgId, eventId],
        )
      )[0];
    const todoRows = async (todoId: string) =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.todo WHERE org_id = $1 AND id = $2`, [orgId, todoId])).length;
    const expectCancelled = async (block: { todoId: string; eventId: string }) => {
      expect(await todoRows(block.todoId)).toBe(0);
      const event = await eventOf(block.eventId);
      expect(event?.status).toBe('cancelled');
      expect(event?.cancelled_by).toBe(users.attendee);
      expect(event?.cancelled_at).not.toBeNull();
    };

    const byDelete = await seedTimeboxed('Xếp lịch xóa họp', '09:00');
    const byOwner = await seedTimeboxed('Xếp lịch chủ xóa họp', '10:00');
    const byTextShred = await seedTimeboxed('Xếp lịch hết hạn văn bản', '11:00');
    const byReplay = await seedTimeboxed('Xếp lịch shred replay', '13:00');
    const byDraft = await seedTimeboxed('Xếp lịch hết hạn bản nháp', '14:00');
    const manual = await exec<TodoWritten>('attendee', 'notes.todo.create', { title: 'Việc tạo tay có xếp lịch', timeZone: 'Asia/Ho_Chi_Minh' });
    const manualScheduled = await exec<{ calendarEventId: string }>('attendee', 'notes.todo.timeblock', {
      todoId: manual.todoId,
      revision: manual.revision,
      dueOn: '2027-06-08',
      dueTime: '15:00',
      durationMinutes: 30,
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    for (const block of [byDelete, byOwner, byTextShred, byReplay, byDraft]) {
      expect((await eventOf(block.eventId))?.status).toBe('active');
    }
    expect((await eventOf(manualScheduled.calendarEventId))?.status).toBe('active');

    // 1. The recorder deletes the meeting.
    await exec('recorder', 'meetings.meeting.delete', { meetingId: byDelete.meetingId });
    await expectCancelled(byDelete);

    // 2. The owner deletes the meeting.
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: byOwner.meetingId }, { actor: asOwnerMfa(), orgId });
    await expectCancelled(byOwner);

    // 3. The retention shred of the text.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`, [orgId, byTextShred.meetingId]);
    const textShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: byTextShred.meetingId, kind: 'text' }, { actor: SYSTEM, orgId });
    expect(textShred.applied).toBe(true);
    await expectCancelled(byTextShred);

    // 4. The archive replay shred.
    const replayShred = await worker.execute<{ deleted: boolean }>('meetings.shred.replay', { meetingId: byReplay.meetingId }, { actor: SYSTEM, orgId });
    expect(replayShred.deleted).toBe(true);
    await expectCancelled(byReplay);

    // 5. The draft transcript expiry keeps the to-do and its block, and a to-do with no meeting keeps its block.
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: byDraft.meetingId,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'An', text: 'Nháp cũ.' }],
    });
    await sqlAdmin(`UPDATE ludy_meetings.transcript_segment SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2`, [orgId, byDraft.meetingId]);
    const draftShred = await worker.execute<{ applied: boolean }>('meetings.retention.shred', { meetingId: byDraft.meetingId, kind: 'draft' }, { actor: SYSTEM, orgId });
    expect(draftShred.applied).toBe(true);
    expect(await todoRows(byDraft.todoId)).toBe(1);
    expect((await eventOf(byDraft.eventId))?.status).toBe('active');
    expect(await todoRows(manual.todoId)).toBe(1);
    expect((await eventOf(manualScheduled.calendarEventId))?.status).toBe('active');
  });

  it('refuses the meeting to-do handoff for a system actor and a viewer, and creates no to-do (#8862)', async () => {
    const meetingId = await seedMeeting('recorder', ['attendee', 'viewer'], { title: 'Họp chốt việc cho kiểm tra quyền', visibility: 'org' });
    const item = await exec<{ itemId: string }>('recorder', 'meetings.action_item.create', {
      meetingId,
      title: 'Việc không được tạo',
      who: '',
      whoUserId: null,
      when: '',
      whenDate: null,
      transcriptSeconds: null,
    });
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
    const input = { meetingId, items: [{ actionItemId: item.itemId, title: 'Việc không được tạo' }] };
    const todosForItem = async () =>
      (await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_notes.todo WHERE org_id = $1 AND source_action_item_id = $2`, [orgId, item.itemId])).length;

    const refusal = (run: () => Promise<unknown>) =>
      run().then(
        () => null,
        (error: unknown) => error as { code?: string; status?: number },
      );
    const asSystem = await refusal(() =>
      worker.execute('notes.todo.from_meeting_action_item', input, { actor: { type: 'system', component: 'handoff-refusal-test' }, orgId }),
    );
    expect(asSystem).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const asViewer = await refusal(() => exec('viewer', 'notes.todo.from_meeting_action_item', input));
    expect(asViewer).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await todosForItem()).toBe(0);

    // Control: an attendee creates exactly one to-do from the same input.
    const created = await exec<TodoFromMeetingActionItemsResult>('attendee', 'notes.todo.from_meeting_action_item', input);
    expect(created.todos).toHaveLength(1);
    expect(await todosForItem()).toBe(1);
  });
});
