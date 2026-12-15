// SPDX-License-Identifier: AGPL-3.0-only
// Runtime private member MCP tools red-team and functional test suite (#7647 step 2, ADR-0049, ADR-0051 decision 2):
// tests `ludy_my_tasks`, `ludy_my_meetings`, and `ludy_my_notes` end to end through `Runtime.query` and MCP tool descriptors:
// - two members in the same org (both directions, all three tools), plus a foreign org;
// - supervisor/subordinate boundary (Bob's seat reports to Alice's: Alice never sees Bob's tasks);
// - company grant and member grant without `ludy.member.read` refused both in tool listing and direct query;
// - viewer role boundary (refused on meetings and notes, empty on tasks with zero leakage);
// - zero note body, zero unreviewed MCP AI draft note, zero transcript text, zero draft minutes, zero flagged action items, zero user IDs;
// - `text_retention_date` filtering (yesterday and today VN day excluded; tomorrow and NULL included);
// - revoke, expiry, and org-switch-off immediate generic refusal (401 MCP_GRANT_INVALID);
// - AI-off / org-switch-off preserves normal member browser screens (`kernel.task.list`, `meetings.meeting.list`, `notes.note.list`).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity, type McpMyTasks } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, type McpMyMeetings } from '@ludy/mod-meetings';
import { notesCommands, notesQueries, type McpMyNotes } from '@ludy/mod-notes';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { MCP_MEMBER_READ_SCOPE, MCP_SCOPE } from '../src/oauth-server.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PRIVATE_TOOLS = ['ludy_my_tasks', 'ludy_my_meetings', 'ludy_my_notes'] as const;
const ALICE_BODY_SENTINEL = 'ALICE_SECRET_NOTE_BODY_7647_NEVER_LEAK';
const BOB_BODY_SENTINEL = 'BOB_SECRET_NOTE_BODY_7647_NEVER_LEAK';
const AI_DRAFT_SENTINEL = 'UNREVIEWED_MCP_AI_DRAFT_NOTE_7647';
const TRANSCRIPT_SENTINEL = 'SECRET_TRANSCRIPT_LINE_7647_NEVER_LEAK';
const DRAFT_MINUTES_SENTINEL = 'UNPUBLISHED_DRAFT_MINUTES_7647';
const FLAGGED_ACTION_SENTINEL = 'FLAGGED_CONTACT_ACTION_7647_0901234567';
const TASK_DESC_SENTINEL = 'PRIVATE_TASK_DESCRIPTION_7647_NEVER_LEAK';

function vnDayOffset(days: number): string {
  const vnNow = new Date(Date.now() + 7 * 3600_000);
  vnNow.setUTCDate(vnNow.getUTCDate() + days);
  return vnNow.toISOString().slice(0, 10);
}

suite('runtime private member MCP tools (#7647 step 2)', () => {
  const dbName = `ludy_test_mcp_member_priv_tools_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<'owner' | 'alice' | 'bob' | 'carol' | 'foreign', string> = {
    owner: '',
    alice: '',
    bob: '',
    carol: '',
    foreign: '',
  };
  let aliceNotebookId = '';
  let aliceSourceNoteId = '';
  const taskIds = { aliceOpen: '', aliceDone: '', aliceCancelled: '', bobOpen: '', foreignOpen: '' };
  const meetingIds = {
    alicePrivate: '',
    aliceSharedWithBob: '',
    aliceDraftWithBob: '',
    aliceExpiredYesterday: '',
    aliceExpiredToday: '',
    aliceFutureRetention: '',
    bobPrivate: '',
    foreignPrivate: '',
  };
  const noteIds = {
    aliceLive: '',
    aliceArchived: '',
    aliceAiDraft: '',
    bobLive: '',
    foreignLive: '',
  };
  const grants = {
    alicePrivate: '',
    alicePlain: '',
    bobPrivate: '',
    carolPrivate: '',
    ownerCompany: '',
    ownerNotesDraft: '',
    ownerPrivate: '',
  };

  const browser = (who: keyof typeof users): UserActor => ({ type: 'user', userId: users[who], aal: 'aal1' });
  const mcpActor = (who: keyof typeof users, grantId: string, kind: 'member' | 'company', scopes: string[]): UserActor => ({
    type: 'user',
    userId: users[who],
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId.slice(0, 8)}`, clientName: 'Test client', scopes, kind },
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
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  let grantCounter = 0;
  async function insertGrant(
    org: string,
    who: keyof typeof users,
    opts: { kind: 'member' | 'company'; scopes: string[]; revoked?: boolean; expired?: boolean },
  ): Promise<string> {
    const id = randomUUID();
    grantCounter += 1;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, revoked_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test client', 'client.example.com', $5::text[], $6,
               ${opts.expired ? "now() - interval '2 days'" : 'clock_timestamp()'},
               ${opts.expired ? "now() - interval '1 day'" : "now() + interval '30 days'"},
               ${opts.revoked ? 'now()' : 'NULL'}, $3, $7, ${opts.kind === 'member' ? '$3' : 'NULL'})`,
      [org, id, users[who], `client-${grantCounter}-${id}`, opts.scopes, `oauth-${id}`, opts.kind],
    );
    return id;
  }

  async function callTool<T>(actor: UserActor, name: string, args: Record<string, unknown> = {}, org = orgA): Promise<T> {
    const descriptors = visibleTools(toolsFor(runtime, actor, org, new DraftBudget(), new McpWriteBudget()), actor);
    const tool = descriptors.find((t) => t.name === name);
    if (!tool) throw new Error(`tool ${name} not visible`);
    const parsed = tool.argsSchema.parse(args);
    return (await tool.read(parsed)) as T;
  }

  function listedToolNames(actor: UserActor, org = orgA): string[] {
    return visibleTools(toolsFor(runtime, actor, org, new DraftBudget(), new McpWriteBudget()), actor).map((t) => t.name);
  }

  async function seedMeeting(
    org: string,
    recorder: keyof typeof users,
    opts: { title: string; visibility: 'attendees' | 'org'; attendee?: keyof typeof users; publish?: boolean; retentionDate?: string | null; addTranscript?: boolean; addFlaggedAction?: boolean },
  ): Promise<string> {
    const meetingId = randomUUID();
    const publish = opts.publish ?? true;
    const retention = opts.retentionDate === undefined ? vnDayOffset(30) : opts.retentionDate;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $5, 'vi', now() - interval '1 hour', now() - interval '30 minutes', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 30)`,
      [org, meetingId, users[recorder], opts.visibility, opts.title],
    );
    if (opts.attendee) {
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`, [org, randomUUID(), meetingId, users[opts.attendee]]);
    }
    if (opts.addTranscript) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
         VALUES ($1, $2, $3, 5, 12, 'Alice', $4, 'published')`,
        [org, randomUUID(), meetingId, TRANSCRIPT_SENTINEL],
      );
    }
    const prefix = publish ? '' : `${DRAFT_MINUTES_SENTINEL} `;
    await runtime.execute(
      'meetings.summary.save',
      { meetingId, summary: `${prefix}Summary for ${opts.title}`, decisions: [`${prefix}Decision for ${opts.title}`] },
      { actor: browser(recorder), orgId: org },
    );
    await runtime.execute(
      'meetings.action_item.create',
      { meetingId, title: `${prefix}Action for ${opts.title}`, who: 'An', whoUserId: null, when: 'Friday', whenDate: null, transcriptSeconds: 5 },
      { actor: browser(recorder), orgId: org },
    );
    if (opts.addFlaggedAction) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, stage, flags, transcript_seconds)
         VALUES ($1, $2, $3, $4, 'An', 'published', '["contact_in_title"]'::jsonb, 10)`,
        [org, randomUUID(), meetingId, FLAGGED_ACTION_SENTINEL],
      );
    }
    if (publish) {
      await runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, { actor: browser(recorder), orgId: org });
    }
    if (opts.retentionDate !== undefined) {
      await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = $3::date WHERE org_id = $1 AND id = $2`, [org, meetingId, retention]);
    }
    return meetingId;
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 6 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-member-priv-tools', subject: key, email: `${key}@mcp-member-priv-tools.test`, name: key });
    }
    orgA = (await createOrg(runtime, browser('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, browser('foreign'), 'Org B')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, users.alice, users.bob, users.carol],
    );
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);

    grants.alicePrivate = await insertGrant(orgA, 'alice', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE] });
    grants.alicePlain = await insertGrant(orgA, 'alice', { kind: 'member', scopes: [MCP_SCOPE] });
    grants.bobPrivate = await insertGrant(orgA, 'bob', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE] });
    grants.carolPrivate = await insertGrant(orgA, 'carol', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE] });
    grants.ownerCompany = await insertGrant(orgA, 'owner', { kind: 'company', scopes: [MCP_SCOPE] });
    grants.ownerNotesDraft = await insertGrant(orgA, 'owner', { kind: 'company', scopes: [MCP_SCOPE, 'ludy.notes.draft_write'] });
    grants.ownerPrivate = await insertGrant(orgA, 'owner', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE] });

    // Seats and tasks: Bob's seat reports to Alice's (supervisor must still NOT see subordinate's tasks in ludy_my_tasks).
    const aliceSeat = randomUUID();
    const bobSeat = randomUUID();
    const foreignSeat = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, reports_to, holder_user_id)
       VALUES ($1, $2, 'Alice Lead', 'kernel', 'member', NULL, $3),
              ($1, $4, 'Bob Member', 'kernel', 'member', $2, $5)`,
      [orgA, aliceSeat, users.alice, bobSeat, users.bob],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, reports_to, holder_user_id)
       VALUES ($1, $2, 'Foreign Lead', 'kernel', 'member', NULL, $3)`,
      [orgB, foreignSeat, users.foreign],
    );

    aliceSourceNoteId = randomUUID();
    taskIds.aliceOpen = randomUUID();
    taskIds.aliceDone = randomUUID();
    taskIds.aliceCancelled = randomUUID();
    taskIds.bobOpen = randomUUID();
    taskIds.foreignOpen = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, description, status, due, source, source_ref, created_by_type, created_by_id, assignee_position_id)
       VALUES ($1, $2, 'Alice open task', $6, 'todo', now() + interval '1 day', 'human', jsonb_build_object('type', 'notes.note', 'id', $7::text), 'user', $8, $9),
              ($1, $3, 'Alice done task', $6, 'done', now() - interval '1 day', 'human', NULL, 'user', $8, $9),
              ($1, $4, 'Alice cancelled task', $6, 'cancelled', NULL, 'human', NULL, 'user', $8, $9),
              ($1, $5, 'Bob open task', $6, 'in_progress', now() + interval '2 days', 'human', NULL, 'user', $10, $11)`,
      [orgA, taskIds.aliceOpen, taskIds.aliceDone, taskIds.aliceCancelled, taskIds.bobOpen, TASK_DESC_SENTINEL, aliceSourceNoteId, users.alice, aliceSeat, users.bob, bobSeat],
    );
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, status, source, created_by_type, created_by_id, assignee_position_id)
       VALUES ($1, $2, 'Foreign open task', 'todo', 'human', 'user', $3, $4)`,
      [orgB, taskIds.foreignOpen, users.foreign, foreignSeat],
    );

    // Meetings: published private, shared with Bob, draft, expired yesterday, expired today, future retention, Bob's private, Foreign's private.
    meetingIds.alicePrivate = await seedMeeting(orgA, 'alice', {
      title: 'Alice private meeting',
      visibility: 'attendees',
      retentionDate: null,
      addTranscript: true,
      addFlaggedAction: true,
    });
    meetingIds.aliceSharedWithBob = await seedMeeting(orgA, 'alice', {
      title: 'Alice shared with Bob',
      visibility: 'attendees',
      attendee: 'bob',
      retentionDate: vnDayOffset(7),
    });
    meetingIds.aliceDraftWithBob = await seedMeeting(orgA, 'alice', {
      title: 'Alice unpublished draft meeting',
      visibility: 'attendees',
      attendee: 'bob',
      publish: false,
      retentionDate: vnDayOffset(7),
    });
    meetingIds.aliceExpiredYesterday = await seedMeeting(orgA, 'alice', {
      title: 'Alice expired yesterday meeting',
      visibility: 'attendees',
      retentionDate: vnDayOffset(-1),
    });
    meetingIds.aliceExpiredToday = await seedMeeting(orgA, 'alice', {
      title: 'Alice expired today meeting',
      visibility: 'attendees',
      retentionDate: vnDayOffset(0),
    });
    meetingIds.aliceFutureRetention = await seedMeeting(orgA, 'alice', {
      title: 'Alice future retention meeting',
      visibility: 'attendees',
      retentionDate: vnDayOffset(1),
    });
    meetingIds.bobPrivate = await seedMeeting(orgA, 'bob', {
      title: 'Bob private meeting',
      visibility: 'attendees',
      retentionDate: vnDayOffset(30),
    });
    meetingIds.foreignPrivate = await seedMeeting(orgB, 'foreign', {
      title: 'Foreign private meeting',
      visibility: 'attendees',
      retentionDate: vnDayOffset(30),
    });

    // Notes: Alice notebook + live private note + archived note + unreviewed MCP AI draft note; Bob live note; Foreign live note.
    const nb = await runtime.execute<{ notebookId: string }>('notes.notebook.create', { name: 'Alice Notebook' }, { actor: browser('alice'), orgId: orgA });
    aliceNotebookId = nb.notebookId;
    const aliceLive = await runtime.execute<{ noteId: string }>(
      'notes.note.create',
      { title: 'Alice private note', body: ALICE_BODY_SENTINEL, visibility: 'private', notebookId: aliceNotebookId, tags: ['finance', 'q4'] },
      { actor: browser('alice'), orgId: orgA },
    );
    noteIds.aliceLive = aliceLive.noteId;
    const aliceArch = await runtime.execute<{ noteId: string }>(
      'notes.note.create',
      { title: 'Alice archived note', body: ALICE_BODY_SENTINEL, visibility: 'private', tags: ['archive'] },
      { actor: browser('alice'), orgId: orgA },
    );
    noteIds.aliceArchived = aliceArch.noteId;
    await sqlAdmin(`UPDATE ludy_notes.note SET archived_at = now() WHERE org_id = $1 AND id = $2`, [orgA, noteIds.aliceArchived]);
    // Unreviewed MCP AI draft note created via notes.mcp.draft_create (#6826, actor_origin = 'mcp', tainted = true): excluded from note_meta until human review.
    const aiDraft = await runtime.execute<{ noteId: string | null }>(
      'notes.mcp.draft_create',
      { reportMonth: '2026-11', title: AI_DRAFT_SENTINEL, body: ALICE_BODY_SENTINEL, tags: ['ai'] },
      { actor: mcpActor('owner', grants.ownerNotesDraft, 'company', [MCP_SCOPE, 'ludy.notes.draft_write']), orgId: orgA },
    );
    noteIds.aliceAiDraft = aiDraft.noteId ?? '';
    expect(noteIds.aliceAiDraft).not.toBe('');
    const bobLive = await runtime.execute<{ noteId: string }>(
      'notes.note.create',
      { title: 'Bob private note', body: BOB_BODY_SENTINEL, visibility: 'private', tags: ['bob-tag'] },
      { actor: browser('bob'), orgId: orgA },
    );
    noteIds.bobLive = bobLive.noteId;
    const foreignLive = await runtime.execute<{ noteId: string }>(
      'notes.note.create',
      { title: 'Foreign private note', body: 'FOREIGN_BODY', visibility: 'private', tags: ['foreign'] },
      { actor: browser('foreign'), orgId: orgB },
    );
    noteIds.foreignLive = foreignLive.noteId;
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('isolates ludy_my_tasks in both directions across members and orgs, excludes subordinate tasks, defaults to open, and leaks no description', async () => {
    const aliceActor = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const bobActor = mcpActor('bob', grants.bobPrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);

    const aliceOpen = await callTool<McpMyTasks>(aliceActor, 'ludy_my_tasks');
    expect(aliceOpen.tainted).toBe(true);
    expect(aliceOpen.truncated).toBe(false);
    expect(aliceOpen.tasks.map((t) => t.id)).toEqual([taskIds.aliceOpen]);
    expect(aliceOpen.tasks[0]).toMatchObject({
      id: taskIds.aliceOpen,
      title: 'Alice open task',
      state: 'todo',
      sourceLink: { type: 'notes.note', id: aliceSourceNoteId },
      path: `/tasks/${taskIds.aliceOpen}`,
    });
    expect(Object.keys(aliceOpen.tasks[0] as object).sort()).toEqual([
      'createdAt',
      'dueDate',
      'id',
      'kind',
      'parentTaskId',
      'path',
      'sourceLink',
      'state',
      'title',
      'updatedAt',
    ]);
    expect(JSON.stringify(aliceOpen)).not.toContain(TASK_DESC_SENTINEL);
    expect(JSON.stringify(aliceOpen)).not.toContain('Bob open task');
    expect(JSON.stringify(aliceOpen)).not.toContain('Foreign open task');

    const aliceDone = await callTool<McpMyTasks>(aliceActor, 'ludy_my_tasks', { status: 'done' });
    expect(aliceDone.tasks.map((t) => t.id)).toEqual([taskIds.aliceDone]);

    const bobOpen = await callTool<McpMyTasks>(bobActor, 'ludy_my_tasks');
    expect(bobOpen.tainted).toBe(true);
    expect(bobOpen.tasks.map((t) => t.id)).toEqual([taskIds.bobOpen]);
    expect(JSON.stringify(bobOpen)).not.toContain('Alice');
    expect(JSON.stringify(bobOpen)).not.toContain('Foreign');
  });

  it('isolates ludy_my_meetings in both directions, filters expired text_retention_date, and leaks zero transcripts, drafts, flagged actions, or user IDs', async () => {
    const aliceActor = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const bobActor = mcpActor('bob', grants.bobPrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);

    const aliceMeetings = await callTool<McpMyMeetings>(aliceActor, 'ludy_my_meetings');
    expect(aliceMeetings.tainted).toBe(true);
    const aliceIds = aliceMeetings.meetings.map((m) => m.id).sort();
    expect(aliceIds).toEqual([meetingIds.aliceFutureRetention, meetingIds.alicePrivate, meetingIds.aliceSharedWithBob].sort());
    // Expired yesterday, expired today, unpublished draft, Bob's private, and Foreign's private must ALL be excluded.
    for (const forbidden of [
      meetingIds.aliceExpiredYesterday,
      meetingIds.aliceExpiredToday,
      meetingIds.aliceDraftWithBob,
      meetingIds.bobPrivate,
      meetingIds.foreignPrivate,
    ]) {
      expect(aliceIds).not.toContain(forbidden);
    }
    const aliceJson = JSON.stringify(aliceMeetings);
    expect(aliceJson).not.toContain(TRANSCRIPT_SENTINEL);
    expect(aliceJson).not.toContain(DRAFT_MINUTES_SENTINEL);
    expect(aliceJson).not.toContain(FLAGGED_ACTION_SENTINEL);
    expect(aliceJson).not.toContain(users.alice);
    expect(aliceJson).not.toContain(users.bob);

    const privRow = aliceMeetings.meetings.find((m) => m.id === meetingIds.alicePrivate);
    expect(privRow?.summaryLines).toEqual(['Summary for Alice private meeting']);
    expect(privRow?.decisions).toEqual(['Decision for Alice private meeting']);
    expect(privRow?.actions).toEqual([{ title: 'Action for Alice private meeting', who: 'An', dueDate: null, status: 'open' }]);

    // Bob sees his own meeting + Alice's shared published meeting, never Alice's private or draft meetings.
    const bobMeetings = await callTool<McpMyMeetings>(bobActor, 'ludy_my_meetings');
    expect(bobMeetings.tainted).toBe(true);
    expect(bobMeetings.meetings.map((m) => m.id).sort()).toEqual([meetingIds.aliceSharedWithBob, meetingIds.bobPrivate].sort());
    const bobJson = JSON.stringify(bobMeetings);
    expect(bobJson).not.toContain('Alice private meeting');
    expect(bobJson).not.toContain(DRAFT_MINUTES_SENTINEL);
    expect(bobJson).not.toContain(TRANSCRIPT_SENTINEL);
    expect(bobJson).not.toContain('Foreign');
  });

  it('sends no owner in ludy_my_meetings for an action item whose owner text holds a phone number, an email or a link, and a plain name stays (#8882)', async () => {
    const aliceActor = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const owners: Array<[string, string]> = [
      ['Việc A 8882', 'chị Lan 0901 234 567'],
      ['Việc B 8882', 'lan@example.com'],
      ['Việc C 8882', 'xem https://example.com/lan'],
      ['Việc D 8882', 'Lan Hương'],
    ];
    const ids: string[] = [];
    try {
      for (const [i, [title, who]] of owners.entries()) {
        const id = randomUUID();
        ids.push(id);
        await sqlAdmin(
          `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, stage, flags, transcript_seconds) VALUES ($1, $2, $3, $4, $5, 'published', '[]'::jsonb, $6)`,
          [orgA, id, meetingIds.alicePrivate, title, who, 100 + i],
        );
      }
      const row = (await callTool<McpMyMeetings>(aliceActor, 'ludy_my_meetings')).meetings.find((m) => m.id === meetingIds.alicePrivate);
      const added = (row?.actions ?? []).filter((a) => a.title.endsWith('8882'));
      expect(Object.fromEntries(added.map((a) => [a.title, a.who]))).toEqual({ 'Việc A 8882': null, 'Việc B 8882': null, 'Việc C 8882': null, 'Việc D 8882': 'Lan Hương' });
      for (const secret of ['0901 234 567', 'lan@example.com', 'example.com']) expect(JSON.stringify(row), secret).not.toContain(secret);
    } finally {
      await sqlAdmin(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgA, ids]);
    }
  });

  it('leaves an item with no stored flag whose title holds a phone number out of ludy_my_meetings, and keeps a clean one (#8903)', async () => {
    const aliceActor = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const ids: string[] = [];
    try {
      // The second withheld title hides its digits behind zero-width spaces: only the rule of today, applied at read time, catches it.
      for (const [i, title] of ['Việc sạch 8903', 'Gọi anh Nam 0912345678', 'Gọi chị Ba 0912\u200b345\u200b678'].entries()) {
        const id = randomUUID();
        ids.push(id);
        await sqlAdmin(
          `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, stage, flags, transcript_seconds) VALUES ($1, $2, $3, $4, '', 'published', '[]'::jsonb, $5)`,
          [orgA, id, meetingIds.alicePrivate, title, 200 + i],
        );
      }
      const row = (await callTool<McpMyMeetings>(aliceActor, 'ludy_my_meetings')).meetings.find((m) => m.id === meetingIds.alicePrivate);
      const titles = (row?.actions ?? []).map((a) => a.title);
      expect(titles).toContain('Việc sạch 8903');
      expect(titles.some((t) => t.includes('0912345678'))).toBe(false);
      expect(titles.some((t) => t.includes('chị Ba'))).toBe(false);
      expect(JSON.stringify(row)).not.toContain('anh Nam');
      expect(JSON.stringify(row)).not.toContain('chị Ba');
    } finally {
      await sqlAdmin(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgA, ids]);
    }
  });

  it('isolates ludy_my_notes to note_meta metadata only in both directions, excludes note bodies and unreviewed MCP AI drafts, and supports filters', async () => {
    const aliceActor = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const bobActor = mcpActor('bob', grants.bobPrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);

    const aliceNotes = await callTool<McpMyNotes>(aliceActor, 'ludy_my_notes');
    expect(aliceNotes.tainted).toBe(true);
    expect(aliceNotes.truncated).toBe(false);
    expect(aliceNotes.notes.map((n) => n.id)).toEqual([noteIds.aliceLive]);
    expect(Object.keys(aliceNotes.notes[0] as object).sort()).toEqual([
      'archivedAt',
      'createdAt',
      'id',
      'notebookId',
      'pinned',
      'tags',
      'title',
      'updatedAt',
    ]);
    expect(aliceNotes.notes[0]).toMatchObject({
      id: noteIds.aliceLive,
      title: 'Alice private note',
      notebookId: aliceNotebookId,
      tags: ['finance', 'q4'],
      archivedAt: null,
    });
    const aliceJson = JSON.stringify(aliceNotes);
    expect(aliceJson).not.toContain(ALICE_BODY_SENTINEL);
    expect(aliceJson).not.toContain(BOB_BODY_SENTINEL);
    expect(aliceJson).not.toContain(AI_DRAFT_SENTINEL);
    expect(aliceJson).not.toContain('Bob private note');
    expect(aliceJson).not.toContain('Foreign');

    // includeArchived + notebookId + tag filters.
    const withArchived = await callTool<McpMyNotes>(aliceActor, 'ludy_my_notes', { includeArchived: true });
    expect(withArchived.notes.map((n) => n.id).sort()).toEqual([noteIds.aliceArchived, noteIds.aliceLive].sort());
    expect(JSON.stringify(withArchived)).not.toContain(ALICE_BODY_SENTINEL);
    expect(JSON.stringify(withArchived)).not.toContain(AI_DRAFT_SENTINEL);

    const byTag = await callTool<McpMyNotes>(aliceActor, 'ludy_my_notes', { notebookId: aliceNotebookId, tag: 'finance' });
    expect(byTag.notes.map((n) => n.id)).toEqual([noteIds.aliceLive]);
    const wrongTag = await callTool<McpMyNotes>(aliceActor, 'ludy_my_notes', { tag: 'bob-tag' });
    expect(wrongTag.notes).toEqual([]);

    const bobNotes = await callTool<McpMyNotes>(bobActor, 'ludy_my_notes');
    expect(bobNotes.tainted).toBe(true);
    expect(bobNotes.notes.map((n) => n.id)).toEqual([noteIds.bobLive]);
    const bobJson = JSON.stringify(bobNotes);
    expect(bobJson).not.toContain(BOB_BODY_SENTINEL);
    expect(bobJson).not.toContain(ALICE_BODY_SENTINEL);
    expect(bobJson).not.toContain('Alice');
    expect(bobJson).not.toContain('Foreign');
  });

  it('refuses company grants and plain member grants without ludy.member.read on tool listing, consent approval, and direct runtime queries', async () => {
    // Company grant approval with ludy.member.read is refused.
    const approveCompany = await refusal(
      runtime.execute(
        'kernel.mcp.grant.approve',
        { clientId: `c-${randomUUID()}`, clientName: 'Test', clientHost: 'client.example.com', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE], oauthGrantId: `o-${randomUUID()}`, kind: 'company' },
        { actor: browser('owner'), orgId: orgA },
      ),
    );
    expect(approveCompany.code).toBe('INVALID');

    const companyActor = mcpActor('owner', grants.ownerCompany, 'company', [MCP_SCOPE]);
    const forgedCompanyActor = mcpActor('owner', grants.ownerCompany, 'company', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const plainMemberActor = mcpActor('alice', grants.alicePlain, 'member', [MCP_SCOPE]);

    for (const actor of [companyActor, forgedCompanyActor, plainMemberActor]) {
      const names = listedToolNames(actor);
      for (const tool of PRIVATE_TOOLS) expect(names, tool).not.toContain(tool);
      for (const queryName of ['kernel.mcp.my_tasks', 'meetings.mcp.my_meetings', 'notes.mcp.my_notes']) {
        const err = await refusal(runtime.query(queryName, {}, { actor, orgId: orgA }));
        expect(err.code, queryName).toBe('FORBIDDEN');
        expect(err.details, queryName).toMatchObject({ rule: 'mcp_scope' });
      }
    }

    // Even the org owner's own member grant with ludy.member.read cannot read Alice's or Bob's private items or the owner's unreviewed MCP AI draft note.
    const ownerPrivateActor = mcpActor('owner', grants.ownerPrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    expect(await callTool<McpMyTasks>(ownerPrivateActor, 'ludy_my_tasks')).toEqual({ tasks: [], truncated: false, tainted: true });
    expect(await callTool<McpMyMeetings>(ownerPrivateActor, 'ludy_my_meetings')).toEqual({ meetings: [], truncated: false, tainted: true });
    const ownerNotes = await callTool<McpMyNotes>(ownerPrivateActor, 'ludy_my_notes');
    expect(ownerNotes).toEqual({ notes: [], truncated: false, tainted: true });
    expect(JSON.stringify(ownerNotes)).not.toContain(AI_DRAFT_SENTINEL);
  });

  it('enforces viewer role boundaries on meetings, notes, and tasks', async () => {
    const carolActor = mcpActor('carol', grants.carolPrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    for (const queryName of ['meetings.mcp.my_meetings', 'notes.mcp.my_notes']) {
      const err = await refusal(runtime.query(queryName, {}, { actor: carolActor, orgId: orgA }));
      expect(err.code, queryName).toBe('FORBIDDEN');
    }
    const carolTasks = await callTool<McpMyTasks>(carolActor, 'ludy_my_tasks');
    expect(carolTasks).toEqual({ tasks: [], truncated: false, tainted: true });
  });

  it('refuses revoked, expired, and org-switch-off grants immediately with one generic 401 across all three tools, while preserving normal member screens when AI and member grants are off', async () => {
    const revokedId = await insertGrant(orgA, 'alice', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE], revoked: true });
    const expiredId = await insertGrant(orgA, 'alice', { kind: 'member', scopes: [MCP_SCOPE, MCP_MEMBER_READ_SCOPE], expired: true });
    const revokedActor = mcpActor('alice', revokedId, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const expiredActor = mcpActor('alice', expiredId, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const liveAlice = mcpActor('alice', grants.alicePrivate, 'member', [MCP_SCOPE, MCP_MEMBER_READ_SCOPE]);
    const queries = ['kernel.mcp.my_tasks', 'meetings.mcp.my_meetings', 'notes.mcp.my_notes'] as const;

    const answers: DomainError[] = [];
    for (const actor of [revokedActor, expiredActor]) {
      for (const q of queries) answers.push(await refusal(runtime.query(q, {}, { actor, orgId: orgA })));
    }

    // Turn off the org member-grants switch AND engage the org-wide AI kill switch.
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = false WHERE org_id = $1`, [orgA]);
    const killSwitch = await runtime.execute<{ killSwitchId: string }>(
      'kernel.agent.kill_switch.engage',
      { scope: 'org', target: '*', reason: 'test AI off' },
      { actor: browser('owner'), orgId: orgA },
    );
    try {
      for (const q of queries) answers.push(await refusal(runtime.query(q, {}, { actor: liveAlice, orgId: orgA })));
      for (const err of answers) {
        expect(err.status).toBe(401);
        expect(err.code).toBe('MCP_GRANT_INVALID');
        expect(err.message).toBe(answers[0]?.message);
      }
      // Normal member browser screens keep working with AI off and member grants off.
      const normalTasks = await runtime.query<{ tasks: Array<{ id: string }> }>('kernel.task.list', {}, { actor: browser('alice'), orgId: orgA });
      expect(normalTasks.tasks.some((t) => t.id === taskIds.aliceOpen)).toBe(true);
      const normalMeetings = await runtime.query<Array<{ id: string }>>('meetings.meeting.list', {}, { actor: browser('alice'), orgId: orgA });
      expect(normalMeetings.some((m) => m.id === meetingIds.alicePrivate)).toBe(true);
      const normalNotes = await runtime.query<Array<{ id: string }>>('notes.note.list', { view: 'mine' }, { actor: browser('alice'), orgId: orgA });
      expect(normalNotes.some((n) => n.id === noteIds.aliceLive)).toBe(true);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND id = $3`, [orgA, users.owner, killSwitch.killSwitchId]);
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
    }
  });
});
