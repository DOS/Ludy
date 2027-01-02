// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 DB & RLS tests for #8773:
// 1. `meetings.meeting.list` entity filters (`partyId`, `dealId`, `projectId`), RLS-resolved `links`, and batched `openActionCount`.
// 2. `meetings.action_item.open_list` published open action items across readable non-expired meetings, overdue detection,
//    owner/entity/overdue/diacritic-folded search filters, RLS isolation (attendees-only meetings, expired retention,
//    draft items, done/cancelled tasks, private projects/tasks, duplicate parties), UUIDs in any case and non-Latin search terms (#8815).
//    The viewer, system-actor and cross-org refusals are invariants: test/invariant/meetings-open-actions-access.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  OPEN_ACTIONS_OPTIONS_MAX,
  type Deal,
  type DigestFacts,
  type MeetingListInput,
  type MeetingListItem,
  type MeetingResults,
  type OpenActionItemsInput,
  type OpenActionItemsResponse,
  type SeriesOpenItems,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { saveMeetingActionItemsAsTodos } from '../src/notes-meeting-todos.ts';
import { contextToken } from './invariant/fixtures/context-token.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meetings entity filters and open action items (#8773)', () => {
  const dbName = `ludy_test_open_act_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let rtNoExtras: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, runtime = rt) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}, runtime = rt, targetOrg = orgId) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId: targetOrg });
  const listMeetings = (who: string, input: MeetingListInput = {}, runtime = rt) =>
    query<MeetingListItem[]>(who, 'meetings.meeting.list', input, runtime);
  const openActions = (who: string, input: OpenActionItemsInput = {}, runtime = rt, targetOrg = orgId) =>
    query<OpenActionItemsResponse>(who, 'meetings.action_item.open_list', input, runtime, targetOrg);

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
  const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

  async function seedMeeting(
    recorder: string,
    startMinutes: number,
    opts: { readers?: string[]; visibility?: 'attendees' | 'org'; title?: string; expired?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    const retentionExpr = opts.expired ? 'current_date - 1' : 'current_date + 365';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, $7, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, ${retentionExpr})`,
      [orgId, id, users[recorder], iso(startMinutes), iso(startMinutes + 60), opts.title ?? 'Họp dự án', opts.visibility ?? 'attendees'],
    );
    for (const who of opts.readers ?? []) {
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [
        orgId,
        randomUUID(),
        id,
        users[who],
      ]);
    }
    return id;
  }

  async function addItem(
    meetingId: string,
    title: string,
    opts: {
      stage?: 'draft' | 'published';
      who?: string;
      whoUser?: string | null;
      whenDrafted?: string;
      whenDaysOffset?: number | null;
      taskStatus?: string;
      taskDueDaysOffset?: number | null;
      privateProjectId?: string;
      seatId?: string;
      flags?: string[];
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    let taskId: string | null = null;
    if (opts.taskStatus !== undefined) {
      taskId = randomUUID();
      const dueExpr =
        opts.taskDueDaysOffset !== undefined && opts.taskDueDaysOffset !== null
          ? `now() + (${opts.taskDueDaysOffset}::int * interval '1 day')`
          : 'NULL';
      await sqlAdmin(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due, assignee_position_id) VALUES ($1, $2, $3, 'human', 'system', $4, ${dueExpr}, $5)`,
        [orgId, taskId, title, opts.taskStatus, opts.seatId ?? null],
      );
      if (opts.privateProjectId) {
        await sqlAdmin(
          `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`,
          [orgId, opts.privateProjectId, taskId, users.owner],
        );
      }
    }
    const whenExpr =
      opts.whenDaysOffset !== undefined && opts.whenDaysOffset !== null
        ? `(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${opts.whenDaysOffset}`
        : 'NULL';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
       VALUES ($1, $2, $3, $4, $5, $6, $7, ${whenExpr}, $8, $9, $10, false, 15, $11::jsonb)`,
      [
        orgId,
        id,
        meetingId,
        title,
        opts.who ?? '',
        opts.whoUser ? users[opts.whoUser] : null,
        opts.whenDrafted ?? '',
        opts.stage ?? 'published',
        taskId === null ? 'suggested' : 'accepted',
        taskId,
        JSON.stringify(opts.flags ?? []),
      ],
    );
    return id;
  }

  const addParty = (name: string) =>
    sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [
      orgId,
      name,
    ]).then((r) => r.rows[0]!.id);

  async function addLinkRaw(meetingId: string, col: 'project_id' | 'party_id' | 'deal_id', targetId: string, by = 'rec'): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, ${col}, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), meetingId, targetId, users[by]],
    );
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
    const appLogin = new URL(adminUrl);
    appLogin.username = 'ludy_app';
    appLogin.password = 'test-app-pw';
    pool = createPool({ connectionString: appLogin.toString(), max: 4 });

    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, readAuditKey: Buffer.alloc(32, 7) }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...notesQueries, ...projectsQueries],
    });
    rtNoExtras = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });

    for (const key of ['owner', 'rec', 'lan', 'nam', 'viewer']) {
      users[key] = await upsertIdentity(db, { issuer: 'open-act', subject: key, email: `${key}@open-act.test`, name: key });
    }
    orgId = (await createOrg(rt, asUser('owner'), 'Công ty Việc Tồn Đọng')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, users.rec, users.lan, users.nam, users.viewer],
    );
    await exec('owner', 'crm.pipeline.setup', {});
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_notes.todo WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.calendar_event WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = $1', [orgId]);
    await sqlAdmin("DELETE FROM ludy_kernel.position WHERE org_id = $1 AND title LIKE 'Vị trí thử%'", [orgId]);
    await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_crm.deal WHERE org_id = $1', [orgId]);
    await sqlAdmin('UPDATE ludy_kernel.party SET duplicate_of = NULL WHERE org_id = $1 AND duplicate_of IS NOT NULL', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.party WHERE org_id = $1', [orgId]);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('returns RLS-resolved links & openActionCount on meetings.meeting.list and filters by party, deal, and project', async () => {
    const partyA = await addParty('Công ty Hoa Sen');
    const dealA = (await exec<Deal>('rec', 'crm.deal.create', { partyId: partyA, title: 'Gói ERP Q4', amount: '12000000', expectedClose: '2026-12-31' })).id;
    const projectPublic = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án ERP', visibility: 'org' })).projectId;
    const projectPrivate = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án mật', visibility: 'private', memberUserIds: [] })).projectId;

    const m1 = await seedMeeting('rec', -120, { visibility: 'org', title: 'Họp triển khai Hoa Sen' });
    const m2 = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp nội bộ' });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'party', targetId: partyA });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'deal', targetId: dealA });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'project', targetId: projectPublic });
    await addLinkRaw(m2, 'project_id', projectPrivate, 'owner');

    await addItem(m1, 'Gửi hợp đồng', { taskStatus: 'in_progress', whoUser: 'lan', who: 'Lan' });
    await addItem(m1, 'Chưa giao', {});
    await addItem(m1, 'Đã xong', { taskStatus: 'done' });
    await addItem(m1, 'Bản nháp', { stage: 'draft' });

    const allForLan = await listMeetings('lan');
    const row1 = allForLan.find((m) => m.id === m1);
    const row2 = allForLan.find((m) => m.id === m2);
    expect(row1?.openActionCount).toBe(2);
    expect(row1?.links).toEqual([
      { kind: 'party', id: partyA, name: 'Công ty Hoa Sen' },
      { kind: 'deal', id: dealA, name: 'Gói ERP Q4' },
      { kind: 'project', id: projectPublic, name: 'Dự án ERP' },
    ]);
    // Private project link is omitted for non-member `lan`, visible to `owner`.
    expect(row2?.links).toEqual([]);
    expect((await listMeetings('owner')).find((m) => m.id === m2)?.links).toEqual([{ kind: 'project', id: projectPrivate, name: 'Dự án mật' }]);

    // Server-side entity filters work for accessible targets and return empty for inaccessible private project (no link-existence oracle).
    expect((await listMeetings('lan', { partyId: partyA })).map((m) => m.id)).toEqual([m1]);
    expect((await listMeetings('lan', { dealId: dealA })).map((m) => m.id)).toEqual([m1]);
    expect((await listMeetings('lan', { projectId: projectPublic })).map((m) => m.id)).toEqual([m1]);
    expect(await listMeetings('lan', { projectId: projectPrivate })).toEqual([]);
    expect((await listMeetings('owner', { projectId: projectPrivate })).map((m) => m.id)).toEqual([m2]);

    // Without CRM/Projects installed, party links and counts still return cleanly.
    const bare = await listMeetings('lan', {}, rtNoExtras);
    expect(bare.find((m) => m.id === m1)?.links).toEqual([{ kind: 'party', id: partyA, name: 'Công ty Hoa Sen' }]);
    expect(bare.find((m) => m.id === m1)?.openActionCount).toBe(2);
  });

  it('lists published open action items with overdue ordering, filters, RLS isolation, and privacy boundaries', async () => {
    const partyA = await addParty('Khách hàng Á Châu');
    const dealA = (await exec<Deal>('rec', 'crm.deal.create', { partyId: partyA, title: 'Gói năm 2027', amount: '30000000', expectedClose: '2027-01-15' })).id;
    const projectPublic = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án Kế toán', visibility: 'org' })).projectId;
    const projectPrivate = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án Bí mật', visibility: 'private', memberUserIds: [] })).projectId;

    const mShared = await seedMeeting('rec', -200, { visibility: 'org', title: 'Họp triển khai Á Châu' });
    const mSecret = await seedMeeting('rec', -150, { visibility: 'attendees', readers: ['lan'], title: 'Họp kín ban lãnh đạo' });
    const mExpired = await seedMeeting('rec', -500, { visibility: 'org', expired: true, title: 'Họp đã hết hạn lưu trữ' });
    const mPrivProj = await seedMeeting('owner', -250, { visibility: 'org', title: 'Họp gắn dự án kín' });

    await exec('rec', 'meetings.link.add', { meetingId: mShared, kind: 'party', targetId: partyA });
    await exec('rec', 'meetings.link.add', { meetingId: mShared, kind: 'deal', targetId: dealA });
    await exec('rec', 'meetings.link.add', { meetingId: mShared, kind: 'project', targetId: projectPublic });
    await addLinkRaw(mPrivProj, 'project_id', projectPrivate, 'owner');

    const idOverdue = await addItem(mShared, 'Gửi báo giá chiết khấu', { whoUser: 'nam', who: 'Nam', whenDaysOffset: -3, taskStatus: 'todo', taskDueDaysOffset: -3 });
    const idUpcoming = await addItem(mShared, 'Chuẩn bị tài liệu nghiệm thu', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 5, taskStatus: 'in_progress', taskDueDaysOffset: 5 });
    const idUnassigned = await addItem(mShared, 'Rà soát điều khoản bảo hành', {});
    await addItem(mShared, 'Nháp chưa công bố', { stage: 'draft', whoUser: 'nam' });
    await addItem(mShared, 'Công việc đã hoàn thành', { taskStatus: 'done', whoUser: 'nam' });
    await addItem(mShared, 'Công việc đã hủy', { taskStatus: 'cancelled', whoUser: 'nam' });

    // Items on attendees-only meeting (unreadable to `nam`), expired meeting, and private-project task.
    await addItem(mSecret, 'Việc mật chỉ Lan đọc', { whoUser: 'lan', whenDaysOffset: -2 });
    await addItem(mExpired, 'Việc từ buổi hết hạn', { whoUser: 'nam', whenDaysOffset: -5 });
    const idHiddenTask = await addItem(mPrivProj, 'Việc gắn task trong dự án kín', { taskStatus: 'done', taskDueDaysOffset: -4, privateProjectId: projectPrivate });

    // `nam` sees only open published items from readable non-expired meetings; overdue first, then upcoming, then undated.
    const resNam = await openActions('nam');
    expect(resNam.rows.map((r) => r.id)).toEqual([idOverdue, idUpcoming, idUnassigned, idHiddenTask]);
    expect(resNam.totalOpen).toBe(4);
    expect(resNam.overdueCount).toBe(1);
    expect(JSON.stringify(resNam)).not.toContain('Việc mật chỉ Lan đọc');
    expect(JSON.stringify(resNam)).not.toContain('Nháp chưa công bố');
    expect(JSON.stringify(resNam)).not.toContain('Công việc đã hoàn thành');
    expect(JSON.stringify(resNam)).not.toContain('Việc từ buổi hết hạn');
    expect(JSON.stringify(resNam)).not.toContain('Dự án Bí mật');

    // Hidden private-project task is marked taskHidden without leaking its private due date or done status.
    const hiddenRow = resNam.rows.find((r) => r.id === idHiddenTask);
    expect(hiddenRow).toMatchObject({ assigned: true, taskStatus: null, taskHidden: true, overdue: false, whenDate: null });

    // Filter options omit private project for `nam`.
    expect(resNam.partyOptions).toEqual([{ id: partyA, name: 'Khách hàng Á Châu' }]);
    expect(resNam.dealOptions).toEqual([{ id: dealA, name: 'Gói năm 2027 (Khách hàng Á Châu)' }]);
    expect(resNam.projectOptions).toEqual([{ id: projectPublic, name: 'Dự án Kế toán' }]);

    // Owner scope filters (`mine`, `unassigned`).
    expect((await openActions('nam', { ownerScope: 'mine' })).rows.map((r) => r.id)).toEqual([idOverdue]);
    // "Unassigned" lists only what nobody holds and no task was made from; the item whose task is hidden from `nam` is assigned (its card says so) and is not listed (#8855).
    expect((await openActions('nam', { ownerScope: 'unassigned' })).rows.map((r) => r.id)).toEqual([idUnassigned]);

    // Overdue filter preserves totalOpen of current scope and returns only overdue rows.
    const overdueRes = await openActions('nam', { overdueOnly: true });
    expect(overdueRes.rows.map((r) => r.id)).toEqual([idOverdue]);
    expect(overdueRes.overdueCount).toBe(1);
    expect(overdueRes.totalOpen).toBe(4);

    // Diacritic-folded search matches unaccented Vietnamese and sensitive read audit omits raw query text.
    const secretQuery = 'bao gia chiet khau';
    expect((await openActions('nam', { q: secretQuery })).rows.map((r) => r.id)).toEqual([idOverdue]);
    const auditRows = await sqlAdmin<{ row: string; input_sha256: string | null }>(
      `SELECT pg_catalog.row_to_json(a)::text AS row, a.input_sha256
       FROM ludy_kernel.audit_event a
       WHERE a.org_id = $1 AND a.command = 'meetings.action_item.open_list'
       ORDER BY a.id DESC LIMIT 1`,
      [orgId],
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]?.input_sha256).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(auditRows.rows[0]?.row).not.toContain(secretQuery);

    // Entity filters work for authorized targets and refuse existence probing on private project.
    expect((await openActions('nam', { partyId: partyA })).rows.map((r) => r.id)).toEqual([idOverdue, idUpcoming, idUnassigned]);
    expect((await openActions('nam', { dealId: dealA })).rows.map((r) => r.id)).toEqual([idOverdue, idUpcoming, idUnassigned]);
    expect((await openActions('nam', { projectId: projectPublic })).rows.map((r) => r.id)).toEqual([idOverdue, idUpcoming, idUnassigned]);
    const probePrivate = await openActions('nam', { projectId: projectPrivate });
    expect(probePrivate.rows).toEqual([]);
    expect(probePrivate.totalOpen).toBe(0);
    expect(probePrivate.overdueCount).toBe(0);

    // Pagination works cleanly.
    const page1 = await openActions('nam', { limit: 2, offset: 0 });
    expect(page1.rows).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    const page2 = await openActions('nam', { limit: 2, offset: 2 });
    expect(page2.rows).toHaveLength(2);
    expect(page2.hasMore).toBe(false);

    // Reader `lan` sees the attendees-only meeting item too.
    expect((await openActions('lan')).rows.some((r) => r.title === 'Việc mật chỉ Lan đọc')).toBe(true);

    // Works cleanly without CRM/Projects modules installed.
    const bare = await openActions('nam', {}, rtNoExtras);
    expect(bare.partyOptions).toEqual([{ id: partyA, name: 'Khách hàng Á Châu' }]);
    expect(bare.dealOptions).toEqual([]);
    expect(bare.projectOptions).toEqual([]);

    // The refusals of a viewer and of a system actor, and the isolation of a caller in another org, are invariants now: test/invariant/meetings-open-actions-access.db.test.ts (#8815).
  });

  it('marks an item clean only by the rule of accept_clean, and carries its flags, so the 1-click task is offered to a clean item alone (#8857)', async () => {
    const seat = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status) VALUES ($1, $2, 'Vị trí thử Một ghế', 'kernel', 'member', $3, 'active')`,
      [orgId, seat, users.lan],
    );
    const meetingId = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp việc sạch' });
    const idClean = await addItem(meetingId, 'Gửi báo giá cho khách', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2 });
    const idContact = await addItem(meetingId, 'Gọi 0912345678 hỏi giá', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2, flags: ['contact_in_title'] });
    const idAsked = await addItem(meetingId, 'Hạn nộp báo cáo là khi nào', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2, flags: ['asked_aloud'] });
    const idBoth = await addItem(meetingId, 'Gửi mail info@example.com', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2, flags: ['contact_in_title', 'asked_aloud'] });
    const idUndated = await addItem(meetingId, 'Việc chưa có ngày', { whoUser: 'lan', who: 'Lan' });
    const idNoSeat = await addItem(meetingId, 'Việc của người không giữ ghế', { whoUser: 'nam', who: 'Nam', whenDaysOffset: 2 });
    const idUnnamed = await addItem(meetingId, 'Việc chưa gọi tên ai', { whenDaysOffset: 2 });
    const idAccepted = await addItem(meetingId, 'Việc đã thành task', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2, taskStatus: 'todo', taskDueDaysOffset: 2 });
    const res = await openActions('nam');
    const row = (id: string) => res.rows.find((r) => r.id === id);

    expect(row(idClean)).toMatchObject({ flags: [], clean: true });
    expect(row(idContact)).toMatchObject({ flags: ['contact_in_title'], clean: false });
    expect(row(idAsked)).toMatchObject({ flags: ['asked_aloud'], clean: false });
    expect(row(idBoth)).toMatchObject({ flags: ['contact_in_title', 'asked_aloud'], clean: false });
    expect(row(idUndated)).toMatchObject({ flags: [], clean: false });
    expect(row(idNoSeat)).toMatchObject({ flags: [], clean: false });
    expect(row(idUnnamed)).toMatchObject({ flags: [], clean: false });
    expect(row(idAccepted)).toMatchObject({ flags: [], clean: false, assigned: true });
    // The flagged items still list and can still be accepted by a person through the form (the command is the same); only the 1-click offer is withheld.
    const accepted = await exec<{ itemId: string; taskId: string }>('rec', 'meetings.action_item.accept', {
      itemId: idContact,
      confirmed: true,
      title: 'Gọi 0912345678 hỏi giá',
      due: null,
      positionId: seat,
      basedOn: row(idContact)?.updatedAt,
    });
    expect(accepted.itemId).toBe(idContact);
  });

  it('falls back to the spoken date for a reader who cannot read the task, and takes the task\'s own due for one who can (#8856, #8869)', async () => {
    const projectPrivate = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín hạn khác', visibility: 'private', memberUserIds: [] })).projectId;
    const meetingId = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp hạn trong dự án kín' });
    // Spoken three days ago (late), but the task of the private project is due five days ahead: the two dates differ.
    const idItem = await addItem(meetingId, 'Việc trong dự án kín có hạn khác', { whenDaysOffset: -3, taskStatus: 'todo', taskDueDaysOffset: 5, privateProjectId: projectPrivate });
    const spoken = (await sqlAdmin<{ d: string }>('SELECT when_parsed::text AS d FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, idItem])).rows[0]!.d;
    const taskDue = (
      await sqlAdmin<{ d: string }>(
        `SELECT (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS d FROM ludy_meetings.action_item a JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id WHERE a.org_id = $1 AND a.id = $2`,
        [orgId, idItem],
      )
    ).rows[0]!.d;
    expect(spoken).not.toBe(taskDue);

    // `nam` is no member of the private project: the task is hidden, so the item shows the date spoken in the meeting and is overdue by it (the task's own date and status are not leaked).
    const hidden = (await openActions('nam')).rows.find((r) => r.id === idItem);
    expect(hidden).toMatchObject({ taskHidden: true, taskStatus: null, whenDate: spoken, overdue: true });
    expect(JSON.stringify(hidden)).not.toContain(taskDue);
    // The owner reads the task: its own due date wins (five days ahead), so the item is not overdue.
    const seen = (await openActions('owner')).rows.find((r) => r.id === idItem);
    expect(seen).toMatchObject({ taskStatus: 'todo', whenDate: taskDue, overdue: false });
    expect(seen?.taskHidden).toBeUndefined();
  });

  it('takes the due date from the task once there is one: a due date cleared on accept is not brought back from the spoken date (#8856)', async () => {
    const meetingId = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp giao việc hạn' });
    // Spoken three days ago, then accepted with the due date cleared: the task has no due, so the item is not overdue and has no date.
    const idCleared = await addItem(meetingId, 'Việc đã bỏ hạn', { whenDaysOffset: -3, taskStatus: 'todo' });
    // Spoken three days ago, task due five days ahead (the person moved it): the task's date wins, so it is not overdue.
    const idMoved = await addItem(meetingId, 'Việc đã dời hạn', { whenDaysOffset: -3, taskStatus: 'todo', taskDueDaysOffset: 5 });
    // Spoken three days ago, task due two days ago: overdue by the task's date.
    const idLate = await addItem(meetingId, 'Việc trễ hạn của task', { whenDaysOffset: -3, taskStatus: 'todo', taskDueDaysOffset: -2 });
    // No task yet: the spoken date still counts (three days ago: overdue).
    const idSpoken = await addItem(meetingId, 'Việc chỉ có ngày nói', { whenDaysOffset: -3 });
    const res = await openActions('nam');
    const row = (id: string) => res.rows.find((r) => r.id === id);
    expect(row(idCleared)).toMatchObject({ overdue: false, whenDate: null });
    expect(row(idMoved)).toMatchObject({ overdue: false });
    expect(row(idMoved)?.whenDate).not.toBeNull();
    expect(row(idLate)).toMatchObject({ overdue: true });
    expect(row(idSpoken)).toMatchObject({ overdue: true });
    expect(res.overdueCount).toBe(2);
    expect((await openActions('nam', { overdueOnly: true })).rows.map((r) => r.id).sort()).toEqual([idLate, idSpoken].sort());
    // Overdue first, then dated, then undated: the cleared item sorts with the undated ones, after the dated.
    expect(res.rows[res.rows.length - 1]?.id).toBe(idCleared);
  });

  it('lists under Unassigned only what nobody holds and no task was made from, not an item accepted onto a vacant seat (#8855)', async () => {
    const vacantSeat = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status) VALUES ($1, $2, 'Vị trí thử Còn trống', 'kernel', 'member', NULL, 'active')`,
      [orgId, vacantSeat],
    );
    const heldSeat = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status) VALUES ($1, $2, 'Vị trí thử Có người', 'kernel', 'member', $3, 'active')`,
      [orgId, heldSeat, users.lan],
    );
    const meetingId = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp giao việc trống' });
    const idNobody = await addItem(meetingId, 'Việc chưa ai nhận', {});
    const idNamed = await addItem(meetingId, 'Việc đã gọi tên Lan', { whoUser: 'lan', who: 'Lan' });
    const idVacant = await addItem(meetingId, 'Việc đã giao cho ghế trống', { taskStatus: 'todo', seatId: vacantSeat });
    const idHeld = await addItem(meetingId, 'Việc đã giao cho ghế của Lan', { taskStatus: 'todo', seatId: heldSeat });
    const ids = (res: OpenActionItemsResponse) => res.rows.map((r) => r.id).sort();

    // The vacant-seat item is assigned (its task exists), so "Unassigned" omits it; an item that only names Lan is not unassigned either (as before).
    const unassigned = await openActions('nam', { ownerScope: 'unassigned' });
    expect(ids(unassigned)).toEqual([idNobody]);
    expect(unassigned.totalOpen).toBe(1);
    expect(unassigned.rows.every((r) => !r.assigned)).toBe(true);
    // "Mine" for Lan: the item that names her and the one on her seat; the vacant seat is no one's.
    expect(ids(await openActions('lan', { ownerScope: 'mine' }))).toEqual([idNamed, idHeld].sort());
    // "All" still lists the four, with the vacant-seat item marked assigned.
    const all = await openActions('nam');
    expect(ids(all)).toEqual([idNobody, idNamed, idVacant, idHeld].sort());
    expect(all.rows.find((r) => r.id === idVacant)?.assigned).toBe(true);
  });

  it('reads entity filter UUIDs in any case and matches a search term the fold empties on the raw text, never every row (#8815)', async () => {
    const partyA = await addParty('Khách hàng Chữ Hoa');
    const dealA = (await exec<Deal>('rec', 'crm.deal.create', { partyId: partyA, title: 'Gói chữ hoa', amount: '1000000', expectedClose: '2027-02-01' })).id;
    const projectPublic = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án chữ hoa', visibility: 'org' })).projectId;
    const projectPrivate = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín chữ hoa', visibility: 'private', memberUserIds: [] })).projectId;
    const meetingId = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp thử tìm kiếm' });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'party', targetId: partyA });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'deal', targetId: dealA });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'project', targetId: projectPublic });
    const idCjk = await addItem(meetingId, 'Gửi báo giá 会议 kế hoạch', {});
    const idPlain = await addItem(meetingId, 'Gửi báo giá thường', {});
    const idEmoji = await addItem(meetingId, 'Mở 🚀 chiến dịch', {});
    const ids = (res: OpenActionItemsResponse) => res.rows.map((r) => r.id).sort();
    const all = [idCjk, idPlain, idEmoji].sort();

    // A UUID written in upper case reads the same target (the resolvers answer in lower case); an unreadable target stays unreadable in either case.
    const cases: Array<[string, OpenActionItemsInput, OpenActionItemsInput]> = [
      ['party', { partyId: partyA }, { partyId: partyA.toUpperCase() }],
      ['deal', { dealId: dealA }, { dealId: dealA.toUpperCase() }],
      ['project', { projectId: projectPublic }, { projectId: projectPublic.toUpperCase() }],
    ];
    for (const [label, lower, upper] of cases) {
      expect(ids(await openActions('nam', lower)), `${label} lower`).toEqual(all);
      expect(ids(await openActions('nam', upper)), `${label} upper`).toEqual(all);
    }
    for (const projectId of [projectPrivate, projectPrivate.toUpperCase()]) {
      const probe = await openActions('nam', { projectId });
      expect(probe.rows).toEqual([]);
      expect(probe.totalOpen).toBe(0);
    }

    // A word of a script the fold drops (CJK, an emoji) is matched on the raw text; before the fix it matched every row.
    expect(ids(await openActions('nam', { q: '会议' }))).toEqual([idCjk]);
    expect(ids(await openActions('nam', { q: '🚀' }))).toEqual([idEmoji]);
    expect(await openActions('nam', { q: '日本語' })).toMatchObject({ rows: [], totalOpen: 0 });
    // Mixed words: each word applies, and a mixed word needs both its folded part and its unfolded run.
    expect(ids(await openActions('nam', { q: '会议 ke hoach' }))).toEqual([idCjk]);
    expect(ids(await openActions('nam', { q: 'bao gia会议' }))).toEqual([idCjk]);
    expect(ids(await openActions('nam', { q: '会议 日本語' }))).toEqual([]);
    // Latin words still fold diacritics and match the meeting's title too.
    expect(ids(await openActions('nam', { q: 'bao gia' }))).toEqual([idCjk, idPlain].sort());
    expect(ids(await openActions('nam', { q: 'tim kiem' }))).toEqual(all);
  });

  it('returns updatedAt and batched active seats for suggested items and supports basedOn accept (#8805)', async () => {
    const addSeat = async (who: string, title: string, status: 'active' | 'archived' = 'active') => {
      const id = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status)
         VALUES ($1, $2, $3, 'kernel', 'member', $4, $5)`,
        [orgId, id, title, users[who], status],
      );
      return id;
    };

    const lanSeat = await addSeat('lan', 'Vị trí thử Kế toán', 'active');
    await addSeat('lan', 'Vị trí thử Đã lưu trữ', 'archived');
    const namSeat1 = await addSeat('nam', 'Vị trí thử Kinh doanh', 'active');
    const namSeat2 = await addSeat('nam', 'Vị trí thử CSKH', 'active');

    const meetingId = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp giao việc tuần' });
    const idSingle = await addItem(meetingId, 'Gửi hợp đồng bản chính', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 3 });
    const idMulti = await addItem(meetingId, 'Chốt lịch đào tạo khách hàng', { whoUser: 'nam', who: 'Nam', whenDaysOffset: 4 });
    const idUnmatched = await addItem(meetingId, 'Kiểm tra bảng giá mới', { whoUser: null, who: 'Anh Minh' });
    const idAccepted = await addItem(meetingId, 'Đã giao từ trước', { whoUser: 'lan', who: 'Lan', taskStatus: 'todo' });

    const before = await openActions('rec');
    const rowSingle = before.rows.find((r) => r.id === idSingle);
    const rowMulti = before.rows.find((r) => r.id === idMulti);
    const rowUnmatched = before.rows.find((r) => r.id === idUnmatched);
    const rowAccepted = before.rows.find((r) => r.id === idAccepted);

    expect(rowSingle?.assigned).toBe(false);
    expect(rowSingle?.isRecorder).toBe(true);
    expect(typeof rowSingle?.updatedAt).toBe('string');
    expect(rowSingle?.positions).toEqual([{ id: lanSeat, title: 'Vị trí thử Kế toán' }]);
    expect((await openActions('nam')).rows.find((r) => r.id === idSingle)?.isRecorder).toBe(false);

    expect(rowMulti?.assigned).toBe(false);
    expect(typeof rowMulti?.updatedAt).toBe('string');
    expect(rowMulti?.positions).toHaveLength(2);
    expect(rowMulti?.positions?.map((p) => p.id).sort()).toEqual([namSeat1, namSeat2].sort());

    expect(rowUnmatched?.assigned).toBe(false);
    expect(typeof rowUnmatched?.updatedAt).toBe('string');
    expect(rowUnmatched?.positions).toEqual([]);

    expect(rowAccepted?.assigned).toBe(true);
    expect(typeof rowAccepted?.updatedAt).toBe('string');
    expect(rowAccepted?.positions).toBeUndefined();

    // Accept the single-seat item using the exact `basedOn: row.updatedAt` stamp returned by open_list.
    const accepted = await exec<{ itemId: string; taskId: string }>('rec', 'meetings.action_item.accept', {
      itemId: idSingle,
      confirmed: true,
      title: 'Gửi hợp đồng bản chính (đã soát)',
      due: rowSingle?.whenDate ?? null,
      positionId: lanSeat,
      basedOn: rowSingle?.updatedAt,
    });
    expect(accepted.itemId).toBe(idSingle);
    expect(accepted.taskId).toBeTruthy();

    // After accept, open_list reflects the assigned task and omits suggested positions.
    const after = await openActions('rec');
    const nowAssigned = after.rows.find((r) => r.id === idSingle);
    expect(nowAssigned).toMatchObject({
      assigned: true,
      taskStatus: 'todo',
      assigneeSeat: 'Vị trí thử Kế toán',
    });
    expect(nowAssigned?.positions).toBeUndefined();

    // Duplicate accept fails cleanly with ACTION_ITEM_ACCEPTED.
    await expect(
      exec('rec', 'meetings.action_item.accept', {
        itemId: idSingle,
        confirmed: true,
        title: 'Gửi hợp đồng bản chính',
        due: null,
        positionId: lanSeat,
        basedOn: rowSingle?.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'ACTION_ITEM_ACCEPTED' });

    // Stale basedOn after concurrent update fails cleanly with DRAFT_STALE.
    await sqlAdmin(
      "UPDATE ludy_meetings.action_item SET updated_at = updated_at + interval '5 seconds' WHERE org_id = $1 AND id = $2",
      [orgId, idMulti],
    );
    await expect(
      exec('rec', 'meetings.action_item.accept', {
        itemId: idMulti,
        confirmed: true,
        title: rowMulti?.title ?? 'Chốt lịch đào tạo khách hàng',
        due: null,
        positionId: namSeat1,
        basedOn: rowMulti?.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'DRAFT_STALE' });

    // Viewer cannot accept action items.
    await expect(
      exec('viewer', 'meetings.action_item.accept', {
        itemId: idUnmatched,
        confirmed: true,
        title: rowUnmatched?.title ?? 'Kiểm tra bảng giá mới',
        due: null,
        positionId: lanSeat,
        basedOn: rowUnmatched?.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  // The refusals of accepting (#8862): each one is pinned by its exact code, with the item left as it was, so removing the guard that raises it fails a test.
  const addSeatFor = async (who: string, title: string): Promise<string> => {
    const id = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status) VALUES ($1, $2, $3, 'kernel', 'member', $4, 'active')`, [orgId, id, title, users[who]]);
    return id;
  };
  const statusOf = async (itemId: string) => (await sqlAdmin<{ status: string; task_id: string | null }>('SELECT status, task_id FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, itemId])).rows[0];

  it('refuses accepting an item of an attendees-only meeting the caller does not read, and an item of a meeting past its text retention, each with its own code and the item left suggested (#8862)', async () => {
    const seat = await addSeatFor('lan', 'Vị trí thử Nhận việc riêng');
    const accept = (who: string, itemId: string) =>
      exec(who, 'meetings.action_item.accept', { itemId, confirmed: true, title: 'Việc của cuộc họp riêng', due: null, positionId: seat });

    // A member who is not the recorder and not a reader of an attendees-only meeting sees no row of it (RLS), so the item is not found: the same answer as for an id that does not exist.
    const privateMeeting = await seedMeeting('rec', -90, { visibility: 'attendees', title: 'Họp riêng của người ghi' });
    const privateItem = await addItem(privateMeeting, 'Việc của cuộc họp riêng', { whoUser: 'lan', who: 'Lan' });
    await expect(accept('nam', privateItem)).rejects.toMatchObject({ code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
    await expect(accept('nam', randomUUID())).rejects.toMatchObject({ code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
    expect(await statusOf(privateItem)).toMatchObject({ status: 'suggested', task_id: null });

    // The recorder of a meeting whose text retention has ended: the gate every read and write of a meeting's text passes (openMeeting) answers that the meeting is not found, and no task is made.
    const expiredMeeting = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp đã hết hạn lưu', expired: true });
    const expiredItem = await addItem(expiredMeeting, 'Việc của cuộc họp đã hết hạn', { whoUser: 'lan', who: 'Lan' });
    await expect(accept('rec', expiredItem)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await statusOf(expiredItem)).toMatchObject({ status: 'suggested', task_id: null });
    expect(Number((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1', [orgId])).rows[0]!.n)).toBe(0);

    // The control: the recorder of the readable meeting does accept its item, so the refusals above are the guards and not a broken fixture.
    const done = await exec<{ itemId: string; taskId: string }>('rec', 'meetings.action_item.accept', { itemId: privateItem, confirmed: true, title: 'Việc của cuộc họp riêng', due: null, positionId: seat });
    expect(done.itemId).toBe(privateItem);
    expect(await statusOf(privateItem)).toMatchObject({ status: 'accepted', task_id: done.taskId });
  });

  it('lets only one of two accepts of the same item at the same time make the task: the other rolls back with ACTION_ITEM_ACCEPTED and no second task remains (#8862)', async () => {
    const seat = await addSeatFor('lan', 'Vị trí thử Nhận đồng thời');
    const meetingId = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp nhận việc đồng thời' });
    const itemId = await addItem(meetingId, 'Việc nhận cùng lúc', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2 });
    const row = (await openActions('rec')).rows.find((r) => r.id === itemId);
    expect(row?.assigned).toBe(false);
    const accept = () => exec<{ itemId: string; taskId: string }>('rec', 'meetings.action_item.accept', { itemId, confirmed: true, title: 'Việc nhận cùng lúc', due: null, positionId: seat, basedOn: row?.updatedAt });

    const results = await Promise.allSettled([accept(), accept()]);
    const made = results.filter((r): r is PromiseFulfilledResult<{ itemId: string; taskId: string }> => r.status === 'fulfilled');
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(made).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({ code: 'ACTION_ITEM_ACCEPTED', status: 409 });
    // The refused one made nothing that stays: one task with this title, and the item points at it.
    expect(Number((await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1 AND title = $2', [orgId, 'Việc nhận cùng lúc'])).rows[0]!.n)).toBe(1);
    expect(await statusOf(itemId)).toMatchObject({ status: 'accepted', task_id: made[0]?.value.taskId });
  });

  it('batch-loads caller-private savedTodo for unassigned rows only, omits it on assigned rows, and degrades cleanly when Notes is off (#8912)', async () => {
    const lanSeat = await addSeatFor('lan', 'Vị trí thử Timebox');
    const m1 = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp lịch cá nhân 1' });
    const m2 = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp lịch cá nhân 2' });
    const itemA = await addItem(m1, 'Gửi báo giá đợt 1', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 2 });
    const itemB = await addItem(m2, 'Chuẩn bị biên bản nghiệm thu', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 3 });
    const itemC = await addItem(m2, 'Kiểm tra lịch giao hàng', { whoUser: 'nam', who: 'Nam', whenDaysOffset: 4 });

    // Lan saves personal to-dos for itemA and itemB, and timeblocks itemA.
    const savedA = await saveMeetingActionItemsAsTodos(rt, orgId, asUser('lan'), {
      meetingId: m1,
      itemIds: [itemA],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const todoA = savedA.todos[0]!;
    const scheduledA = await exec<{ todoId: string; revision: number; calendarEventId: string; durationMinutes: number }>(
      'lan',
      'notes.todo.timeblock',
      {
        todoId: todoA.todoId,
        revision: todoA.revision,
        dueOn: '2027-06-08',
        dueTime: '09:30',
        durationMinutes: 60,
        timeZone: 'Asia/Ho_Chi_Minh',
      },
    );
    const savedB = await saveMeetingActionItemsAsTodos(rt, orgId, asUser('lan'), {
      meetingId: m2,
      itemIds: [itemB],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const todoB = savedB.todos[0]!;

    // Caller `lan` sees her own batch-loaded savedTodo metadata on unassigned rows across multiple meetings.
    const forLan = await openActions('lan');
    const rowA = forLan.rows.find((r) => r.id === itemA);
    const rowB = forLan.rows.find((r) => r.id === itemB);
    const rowC = forLan.rows.find((r) => r.id === itemC);
    expect(rowA?.savedTodo).toEqual({
      actionItemId: itemA,
      todoId: todoA.todoId,
      revision: scheduledA.revision,
      status: 'open',
      dueOn: '2027-06-08',
      dueTime: '09:30',
      durationMinutes: 60,
      timeZone: 'Asia/Ho_Chi_Minh',
      calendarEventId: scheduledA.calendarEventId,
    });
    expect(rowB?.savedTodo).toMatchObject({
      actionItemId: itemB,
      todoId: todoB.todoId,
      revision: todoB.revision,
      status: 'open',
      dueTime: null,
      calendarEventId: null,
    });
    expect(rowC?.savedTodo).toBeNull();

    // Strict caller privacy under RLS: neither `nam` nor org `owner` ever sees `lan`'s personal to-dos.
    const forNam = await openActions('nam');
    expect(forNam.rows.find((r) => r.id === itemA)?.savedTodo).toBeNull();
    expect(forNam.rows.find((r) => r.id === itemB)?.savedTodo).toBeNull();
    expect(JSON.stringify(forNam)).not.toContain(todoA.todoId);
    expect(JSON.stringify(forNam)).not.toContain(scheduledA.calendarEventId);

    const forOwner = await openActions('owner');
    expect(forOwner.rows.find((r) => r.id === itemA)?.savedTodo).toBeNull();
    expect(forOwner.rows.find((r) => r.id === itemB)?.savedTodo).toBeNull();
    expect(JSON.stringify(forOwner)).not.toContain(todoA.todoId);

    // Once an item becomes an assigned team task, savedTodo is omitted (#8859).
    await exec('lan', 'meetings.action_item.accept', {
      itemId: itemA,
      confirmed: true,
      title: 'Gửi báo giá đợt 1',
      due: rowA?.whenDate ?? null,
      positionId: lanSeat,
      basedOn: rowA?.updatedAt,
    });
    const afterAccept = await openActions('lan');
    const assignedA = afterAccept.rows.find((r) => r.id === itemA);
    expect(assignedA?.assigned).toBe(true);
    expect(assignedA?.savedTodo).toBeUndefined();

    // Soft-deleted personal to-dos are excluded.
    await sqlAdmin('UPDATE ludy_notes.todo SET deleted_at = now() WHERE org_id = $1 AND id = $2', [orgId, todoB.todoId]);
    expect((await openActions('lan')).rows.find((r) => r.id === itemB)?.savedTodo).toBeNull();

    // Graceful degradation when Notes is uninstalled or switched off for the org (savedTodo is null, no error).
    const savedC = await saveMeetingActionItemsAsTodos(rt, orgId, asUser('lan'), {
      meetingId: m2,
      itemIds: [itemC],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect((await openActions('lan')).rows.find((r) => r.id === itemC)?.savedTodo?.todoId).toBe(savedC.todos[0]!.todoId);
    expect((await openActions('lan', {}, rtNoExtras)).rows.find((r) => r.id === itemC)?.savedTodo).toBeNull();

    await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: false });
    try {
      expect((await openActions('lan')).rows.find((r) => r.id === itemC)?.savedTodo).toBeNull();
    } finally {
      await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: true });
    }
  });

  it('non-destructively dismisses published unaccepted items for the recorder alone, preserves minutes & tasks, and excludes dismissed rows everywhere (#9022)', async () => {
    const partyA = await addParty('Khách hàng Duyệt Bỏ Qua');
    const dealA = (
      await exec<Deal>('rec', 'crm.deal.create', {
        partyId: partyA,
        title: 'Gói Enterprise 2027',
        amount: '50000000',
        expectedClose: '2027-02-01',
      })
    ).id;
    const projectA = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án Triển khai', visibility: 'org' })).projectId;
    const lanSeat = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status)
       VALUES ($1, $2, 'Vị trí thử Phụ trách', 'kernel', 'member', $3, 'active')
       RETURNING id`,
      [orgId, randomUUID(), users.lan],
    ).then((r) => r.rows[0]!.id);

    // Seed an org-visible meeting with published summary, accepted task item, two suggested items (one overdue), and one draft item.
    const m1 = await seedMeeting('rec', -120, { visibility: 'org', title: 'Họp rà soát tuần' });
    const mFollowup = await seedMeeting('rec', -10, { visibility: 'org', title: 'Họp tuần kế tiếp' });
    const privateMeeting = await seedMeeting('rec', -90, { visibility: 'attendees', readers: ['lan'], title: 'Họp nội bộ' });
    await exec('rec', 'meetings.series.set', { meetingId: mFollowup, previousMeetingId: m1 });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'party', targetId: partyA });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'deal', targetId: dealA });
    await exec('rec', 'meetings.link.add', { meetingId: m1, kind: 'project', targetId: projectA });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
       VALUES ($1, $2, 'Biên bản chốt kế hoạch.', '["Giữ nguyên mốc bàn giao"]'::jsonb, 'manual', 'published'),
              ($1, $3, 'Biên bản cuộc họp riêng.', '[]'::jsonb, 'manual', 'published')`,
      [orgId, m1, privateMeeting],
    );

    const sensitiveDismissTitle = 'Bỏ qua nội dung mật không ghi log 987654';
    const idSuggested = await addItem(m1, sensitiveDismissTitle, {
      whoUser: 'lan',
      who: 'Lan',
      whenDaysOffset: -2,
    });
    const idSecond = await addItem(m1, 'Việc mở khác vẫn giữ', {
      whoUser: 'lan',
      who: 'Lan',
      whenDaysOffset: 2,
    });
    const idAccepted = await addItem(m1, 'Việc đã tạo thành công việc nhóm', {
      whoUser: 'lan',
      who: 'Lan',
      taskStatus: 'todo',
      taskDueDaysOffset: 1,
      seatId: lanSeat,
    });
    const idDraft = await addItem(m1, 'Việc bản nháp chưa công bố', { stage: 'draft' });
    const idPrivate = await addItem(privateMeeting, 'Việc cuộc họp riêng', { whenDaysOffset: -3 });

    // Non-recorders, viewers, accepted items, and drafts cannot dismiss via command.
    await expect(exec('lan', 'meetings.action_item.dismiss', { itemId: idSuggested, confirmed: true })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(exec('owner', 'meetings.action_item.dismiss', { itemId: idSuggested, confirmed: true })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(exec('nam', 'meetings.action_item.dismiss', { itemId: idPrivate, confirmed: true })).rejects.toMatchObject({
      code: 'ACTION_ITEM_NOT_FOUND',
    });
    await expect(exec('viewer', 'meetings.action_item.dismiss', { itemId: idSuggested, confirmed: true })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(exec('rec', 'meetings.action_item.dismiss', { itemId: idAccepted, confirmed: true })).rejects.toMatchObject({
      code: 'ACTION_ITEM_ACCEPTED',
    });
    await expect(exec('rec', 'meetings.action_item.dismiss', { itemId: idDraft, confirmed: true })).rejects.toMatchObject({
      code: 'ACTION_ITEM_NOT_PUBLISHED',
    });

    // Recorder dismisses the published unaccepted item cleanly.
    const dismissed = await exec<{ itemId: string; dismissed: boolean }>('rec', 'meetings.action_item.dismiss', {
      itemId: idSuggested,
      confirmed: true,
    });
    expect(dismissed).toEqual({ itemId: idSuggested, dismissed: true });

    const persisted = (
      await sqlAdmin<{ status: string; dismissed_by: string | null; dismissed_at: Date | null; task_id: string | null }>(
        'SELECT status, dismissed_by, dismissed_at, task_id FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2',
        [orgId, idSuggested],
      )
    ).rows[0];
    expect(persisted?.status).toBe('dismissed');
    expect(persisted?.dismissed_by).toBe(users.rec);
    expect(persisted?.dismissed_at).toBeInstanceOf(Date);
    expect(persisted?.task_id).toBeNull();

    // Duplicate dismiss, accept, accept_clean, and personal to-do handoff all refuse/skip the dismissed item cleanly.
    await expect(exec('rec', 'meetings.action_item.dismiss', { itemId: idSuggested, confirmed: true })).rejects.toMatchObject({
      code: 'ACTION_ITEM_DISMISSED',
    });
    await expect(
      exec('rec', 'meetings.action_item.accept', {
        itemId: idSuggested,
        confirmed: true,
        title: sensitiveDismissTitle,
        due: null,
        positionId: lanSeat,
      }),
    ).rejects.toMatchObject({ code: 'ACTION_ITEM_DISMISSED' });
    await expect(
      saveMeetingActionItemsAsTodos(rt, orgId, asUser('rec'), {
        meetingId: m1,
        itemIds: [idSuggested],
        timeZone: 'Asia/Ho_Chi_Minh',
      }),
    ).rejects.toMatchObject({ code: 'ACTION_ITEM_DISMISSED' });
    expect((await openActions('rec')).rows.find((r) => r.id === idSuggested)).toBeUndefined();

    // Audit event records only meetingId & itemId, never the item title text.
    const audits = (
      await sqlAdmin<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.action_item.dismiss' AND outcome = 'ok' ORDER BY occurred_at DESC LIMIT 1`,
        [orgId],
      )
    ).rows;
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toEqual({ meetingId: m1, itemId: idSuggested });
    expect(JSON.stringify(audits[0]?.detail)).not.toContain(sensitiveDismissTitle);

    // Dismissed item disappears from Open actions, counts, series, digest, and overdue sweeps while preserving minutes & accepted tasks.
    const openRec = await openActions('rec');
    expect(openRec.rows.map((r) => r.id)).not.toContain(idSuggested);
    expect(openRec.rows.map((r) => r.id)).toContain(idSecond);
    expect(openRec.rows.map((r) => r.id)).toContain(idAccepted);
    expect(openRec.totalOpen).toBe(3); // idSecond, idAccepted, idPrivate
    expect(openRec.overdueCount).toBe(1); // idPrivate only (idSuggested was -2 days overdue and is excluded)

    const m1Summary = (await listMeetings('rec')).find((m) => m.id === m1);
    expect(m1Summary?.openActionCount).toBe(2); // idSecond + idAccepted

    const seriesItems = await query<SeriesOpenItems>('rec', 'meetings.series.open_items', { meetingId: mFollowup });
    expect(seriesItems.items.map((i) => i.id)).not.toContain(idSuggested);
    expect(seriesItems.items.map((i) => i.id)).toContain(idSecond);
    expect(seriesItems.items.map((i) => i.id)).toContain(idAccepted);

    const digest = await query<DigestFacts>('rec', 'meetings.digest.facts', { days: 7 });
    const m1Digest = digest.meetings.find((m) => m.meetingId === m1);
    expect(m1Digest?.items.map((i) => i.id)).not.toContain(idSuggested);
    expect(m1Digest?.items.map((i) => i.id)).toContain(idSecond);

    // Meeting minutes & accepted task remain preserved intact on meetings.result.get and ludy_kernel.task.
    const results = await query<MeetingResults>('lan', 'meetings.result.get', { meetingId: m1 });
    expect(results.published?.summary).toBe('Biên bản chốt kế hoạch.');
    expect(results.published?.decisions).toEqual(['Giữ nguyên mốc bàn giao']);
    expect(results.items.find((i) => i.id === idSuggested)).toMatchObject({ status: 'dismissed', clean: false });
    expect(results.items.find((i) => i.id === idAccepted)?.status).toBe('accepted');
    const acceptedTaskCount = (
      await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1 AND status = 'todo'`, [orgId])
    ).rows[0]?.n;
    expect(Number(acceptedTaskCount)).toBeGreaterThanOrEqual(1);

    // Dismissing the remaining open items removes linked target options on open_list.
    await exec('rec', 'meetings.action_item.dismiss', { itemId: idSecond, confirmed: true });
    // Dismissing idSuggested did not affect accept_clean on suggested items; test accept_clean refuses with NO_CLEAN_ITEMS when only dismissed/accepted remain on m1.
    const cleanOnlyMeeting = await seedMeeting('rec', -50, { visibility: 'org', title: 'Họp chỉ còn việc bỏ qua' });
    const idCleanDismissed = await addItem(cleanOnlyMeeting, 'Việc sạch sẽ bị bỏ qua', {
      whoUser: 'lan',
      who: 'Lan',
      whenDaysOffset: 2,
    });
    await exec('rec', 'meetings.action_item.dismiss', { itemId: idCleanDismissed, confirmed: true });
    await expect(exec('rec', 'meetings.action_item.accept_clean', { meetingId: cleanOnlyMeeting, confirmed: true })).rejects.toMatchObject({
      code: 'NO_CLEAN_ITEMS',
    });

    // Worker overdue query excludes dismissed items too.
    const todayVn = (await sqlAdmin<{ day: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text AS day`)).rows[0]!.day;
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerClient = new pg.Client({ connectionString: workerUrl.toString() });
    await workerClient.connect();
    try {
      const overdue = await workerClient.query<{ action_item_id: string }>(
        `SELECT action_item_id FROM ludy_meetings.automation_overdue_action_items($1::uuid, $2::date, 200)`,
        [orgId, todayVn],
      );
      expect(overdue.rows.map((r) => r.action_item_id)).not.toContain(idSuggested);
      expect(overdue.rows.map((r) => r.action_item_id)).toContain(idPrivate);

      // ludy_worker is denied calling action_item_dismiss directly.
      await expect(
        workerClient.query(`SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await workerClient.end();
    }

    // Direct PostgreSQL checks: definer SQL constraints, column privileges, routine ACLs, direct SQL UPDATE/DELETE refusals, and SQL accept refusal on dismissed item.
    const privs = (
      await sqlAdmin<{ column_name: string }>(
        `SELECT column_name FROM information_schema.column_privileges
         WHERE table_schema = 'ludy_meetings' AND table_name = 'action_item'
           AND privilege_type = 'UPDATE' AND grantee = 'ludy_tenant'`,
      )
    ).rows.map((r) => r.column_name);
    for (const forbidden of ['status', 'dismissed_by', 'dismissed_at']) {
      expect(privs).not.toContain(forbidden);
    }

    const routineGrants = (
      await sqlAdmin<{ grantee: string }>(
        `SELECT grantee FROM information_schema.routine_privileges
         WHERE routine_schema = 'ludy_meetings' AND routine_name = 'action_item_dismiss' AND privilege_type = 'EXECUTE'`,
      )
    ).rows
      .map((r) => r.grantee)
      .filter((g) => g !== 'postgres');
    expect(routineGrants.sort()).toEqual(['ludy_app']);

    // Check constraints reject inconsistent dismissed state or task_id on dismissed row.
    await expect(
      sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status)
         VALUES ($1, $2, $3, 'Không hợp lệ', 'published', 'dismissed')`,
        [orgId, randomUUID(), m1],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const attemptAs = async (who: string | null, queryOrg: string, text: string, params: unknown[] = []) => {
      const c = new pg.Client({ connectionString: appUrl.toString() });
      await c.connect();
      try {
        await c.query('BEGIN');
        if (who !== null) {
          await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
            queryOrg,
            contextToken(users[who] as string, queryOrg),
          ]);
        }
        try {
          const res = await c.query(text, params);
          return { code: null as string | null, rows: res.rowCount ?? 0 };
        } catch (err) {
          return { code: (err as { code?: string }).code ?? 'ERR', rows: 0 };
        }
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        await c.end();
      }
    };

    // Direct SQL UPDATE on status/dismissed_by/dismissed_at and DELETE on published/dismissed rows are refused.
    expect((await attemptAs('rec', orgId, `UPDATE ludy_meetings.action_item SET status = 'suggested' WHERE id = $1`, [idSuggested])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `UPDATE ludy_meetings.action_item SET dismissed_by = NULL WHERE id = $1`, [idSuggested])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `UPDATE ludy_meetings.action_item SET dismissed_at = NULL WHERE id = $1`, [idSuggested])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `DELETE FROM ludy_meetings.action_item WHERE id = $1`, [idSuggested])).rows).toBe(0);
    expect((await attemptAs('lan', orgId, `DELETE FROM ludy_meetings.action_item WHERE id = $1`, [idSuggested])).rows).toBe(0);

    // Direct SQL calls to action_item_dismiss enforce context, recorder-only, stage, accepted/dismissed state, and cross-org rejection.
    expect((await attemptAs(null, orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [randomUUID(), idPrivate])).code).toBe('42501');
    expect((await attemptAs('lan', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate])).code).toBe('42501');
    expect((await attemptAs('nam', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate])).code).toBe('42501');
    expect((await attemptAs('owner', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idAccepted])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idDraft])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idSuggested])).code).toBe('42501');
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idPrivate])).code).toBeNull();

    // Direct SQL action_item_accept refuses already-dismissed item even with a matching task.
    const orphanTaskId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, source_ref)
       VALUES ($1, $2, 'Task kiểm tra', 'human', 'user', $3::jsonb)`,
      [orgId, orphanTaskId, JSON.stringify({ type: 'meetings.action_item', id: idSuggested })],
    );
    expect(
      (await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_accept($1::uuid, $2::uuid, $3::uuid)`, [orgId, idSuggested, orphanTaskId])).code,
    ).toBe('42501');

    // Expired retention meeting item is refused cleanly by action_item_dismiss.
    const expiredMeeting = await seedMeeting('rec', -200, { expired: true, title: 'Họp hết hạn lưu trữ' });
    const idExpired = await addItem(expiredMeeting, 'Việc cuộc họp hết hạn', {});
    await expect(exec('rec', 'meetings.action_item.dismiss', { itemId: idExpired, confirmed: true })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
    });
    expect((await attemptAs('rec', orgId, `SELECT ludy_meetings.action_item_dismiss($1::uuid, $2::uuid)`, [orgId, idExpired])).code).toBe('42501');
  });

  const buildStubRuntime = (handlers: {
    crm?: (dealIds: readonly string[]) => Promise<Array<{ id: string; title: string; partyName: string }>>;
    projects?: (projectIds: readonly string[]) => Promise<Array<{ id: string; name: string }>>;
    notes?: (actionItemIds: readonly string[]) => Promise<unknown[]>;
  }) => {
    const crmHandler = handlers.crm;
    const projectsHandler = handlers.projects;
    const notesHandler = handlers.notes;
    return new Runtime(db, { manifests: TEST_MANIFESTS, readAuditKey: Buffer.alloc(32, 7) }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...meetingsQueries,
        ...(crmHandler
          ? [
              defineQuery({
                name: 'crm.deal.titles',
                input: z.strictObject({ dealIds: z.array(z.string()).max(50) }),
                access: ['owner', 'admin', 'member', 'viewer'],
                handler: async (_ctx, input) => crmHandler(input.dealIds),
              }),
            ]
          : []),
        ...(projectsHandler
          ? [
              defineQuery({
                name: 'projects.project.titles',
                input: z.strictObject({ projectIds: z.array(z.string()).max(50) }),
                access: ['owner', 'admin', 'member', 'viewer'],
                handler: async (_ctx, input) => projectsHandler(input.projectIds),
              }),
            ]
          : []),
        ...(notesHandler
          ? [
              defineQuery({
                name: 'notes.meeting_handoff.action_item_todos',
                input: z.strictObject({ actionItemIds: z.array(z.string()).max(100) }),
                access: ['owner', 'admin', 'member'],
                handler: async (_ctx, input) => notesHandler(input.actionItemIds),
              }),
            ]
          : []),
      ],
    });
  };

  it('excludes erased and duplicate parties from links, partyOptions, and entity filter probing on open_list and meeting.list (#10129)', async () => {
    const activeParty = await addParty('Khách hàng Đang Hoạt Động');
    const erasedParty = await addParty('Khách hàng Đã Xóa Bí Mật');
    const duplicateParty = await addParty('Khách hàng Trùng Lặp');

    const meetingId = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp gắn khách hàng bị xóa' });
    await addLinkRaw(meetingId, 'party_id', activeParty, 'rec');
    await addLinkRaw(meetingId, 'party_id', erasedParty, 'rec');
    await addLinkRaw(meetingId, 'party_id', duplicateParty, 'rec');
    const itemId = await addItem(meetingId, 'Gửi biên bản cho khách hàng', { whoUser: 'nam', who: 'Nam', whenDaysOffset: 2 });

    // Keep the recognizable name on the erased row so the test proves erased_at IS NULL (not redaction text) hides it.
    await sqlAdmin('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [orgId, erasedParty]);
    await sqlAdmin('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, duplicateParty, activeParty]);

    const res = await openActions('nam');
    expect(res.rows.map((r) => r.id)).toEqual([itemId]);
    expect(res.partyOptions).toEqual([{ id: activeParty, name: 'Khách hàng Đang Hoạt Động' }]);
    expect(res.rows[0]?.links).toEqual([{ kind: 'party', id: activeParty, name: 'Khách hàng Đang Hoạt Động' }]);
    expect(JSON.stringify(res)).not.toContain('Khách hàng Đã Xóa Bí Mật');
    expect(JSON.stringify(res)).not.toContain(erasedParty);
    expect(JSON.stringify(res)).not.toContain(duplicateParty);

    // Probing an erased or duplicate party returns empty without leaking link existence (lowercase and uppercase UUID).
    for (const target of [erasedParty, erasedParty.toUpperCase(), duplicateParty, duplicateParty.toUpperCase()]) {
      const probeOpen = await openActions('nam', { partyId: target });
      expect(probeOpen.rows).toEqual([]);
      expect(probeOpen.totalOpen).toBe(0);
      expect(probeOpen.overdueCount).toBe(0);
      expect(await listMeetings('nam', { partyId: target })).toEqual([]);
    }

    // Active party still filters cleanly, and meeting.list omits erased and duplicate party chips.
    expect((await openActions('nam', { partyId: activeParty })).rows.map((r) => r.id)).toEqual([itemId]);
    const listed = await listMeetings('nam', { partyId: activeParty });
    expect(listed.map((m) => m.id)).toEqual([meetingId]);
    expect(listed[0]?.links).toEqual([{ kind: 'party', id: activeParty, name: 'Khách hàng Đang Hoạt Động' }]);
  });

  it('handles MODULE_OFF, FORBIDDEN, and NOT_FOUND/DEAL_NOT_FOUND cleanly without masking unexpected errors (#10129)', async () => {
    const partyA = await addParty('Khách hàng Tắt Mô-đun');
    const dealA = (
      await exec<Deal>('rec', 'crm.deal.create', {
        partyId: partyA,
        title: 'Gói CRM Kiểm Thử',
        amount: '15000000',
        expectedClose: '2027-03-01',
      })
    ).id;
    const projectA = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án Kiểm Thử', visibility: 'org' })).projectId;

    const meetingId = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp kiểm thử tắt ứng dụng' });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'party', targetId: partyA });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'deal', targetId: dealA });
    await exec('rec', 'meetings.link.add', { meetingId, kind: 'project', targetId: projectA });
    const itemId = await addItem(meetingId, 'Rà soát điều khoản hợp đồng', { whoUser: 'lan', who: 'Lan', whenDaysOffset: 3 });

    const saved = await saveMeetingActionItemsAsTodos(rt, orgId, asUser('lan'), {
      meetingId,
      itemIds: [itemId],
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    const todoId = saved.todos[0]!.todoId;

    // 1. Real Runtime with registered optional modules switched off for the org via kernel.org.set_app.
    try {
      await exec('owner', 'kernel.org.set_app', { module: 'crm', enabled: false });
      const crmOffOpen = await openActions('lan');
      expect(crmOffOpen.rows.map((r) => r.id)).toEqual([itemId]);
      expect(crmOffOpen.partyOptions).toEqual([{ id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(crmOffOpen.dealOptions).toEqual([]);
      expect(crmOffOpen.projectOptions).toEqual([{ id: projectA, name: 'Dự án Kiểm Thử' }]);
      expect(crmOffOpen.rows[0]?.links).toEqual([
        { kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' },
        { kind: 'project', id: projectA, name: 'Dự án Kiểm Thử' },
      ]);
      expect(crmOffOpen.rows[0]?.savedTodo?.todoId).toBe(todoId);
      expect((await openActions('lan', { dealId: dealA })).rows).toEqual([]);
      expect((await listMeetings('lan'))[0]?.links).toEqual([
        { kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' },
        { kind: 'project', id: projectA, name: 'Dự án Kiểm Thử' },
      ]);
      expect(await listMeetings('lan', { dealId: dealA })).toEqual([]);

      await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: false });
      const projectsOffOpen = await openActions('lan');
      expect(projectsOffOpen.rows.map((r) => r.id)).toEqual([itemId]);
      expect(projectsOffOpen.partyOptions).toEqual([{ id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(projectsOffOpen.dealOptions).toEqual([]);
      expect(projectsOffOpen.projectOptions).toEqual([]);
      expect(projectsOffOpen.rows[0]?.links).toEqual([{ kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(projectsOffOpen.rows[0]?.savedTodo?.todoId).toBe(todoId);
      expect((await openActions('lan', { projectId: projectA })).rows).toEqual([]);
      expect((await listMeetings('lan'))[0]?.links).toEqual([{ kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(await listMeetings('lan', { projectId: projectA })).toEqual([]);

      await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: false });
      const allThreeOffOpen = await openActions('lan');
      expect(allThreeOffOpen.rows.map((r) => r.id)).toEqual([itemId]);
      expect(allThreeOffOpen.rows[0]?.savedTodo).toBeNull();
      expect(allThreeOffOpen.rows[0]?.links).toEqual([{ kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
    } finally {
      await exec('owner', 'kernel.org.set_app', { module: 'crm', enabled: true });
      await exec('owner', 'kernel.org.set_app', { module: 'projects', enabled: true });
      await exec('owner', 'kernel.org.set_app', { module: 'notes', enabled: true });
    }

    // Re-enabling restores all cross-module options, links, and savedTodo.
    const restored = await openActions('lan');
    expect(restored.dealOptions).toEqual([{ id: dealA, name: 'Gói CRM Kiểm Thử (Khách hàng Tắt Mô-đun)' }]);
    expect(restored.projectOptions).toEqual([{ id: projectA, name: 'Dự án Kiểm Thử' }]);
    expect(restored.rows[0]?.savedTodo?.todoId).toBe(todoId);

    // 2. Direct DomainError MODULE_OFF, NOT_FOUND, DEAL_NOT_FOUND, PROJECT_NOT_FOUND, and FORBIDDEN thrown by cross-module queries.
    const statusFor = (code: string) => (code === 'FORBIDDEN' ? 403 : 404);
    const domainErrorCases: Array<{
      label: string;
      crmCode: string;
      projectsCode: string;
      notesCode: string;
    }> = [
      { label: 'MODULE_OFF on all three', crmCode: 'MODULE_OFF', projectsCode: 'MODULE_OFF', notesCode: 'MODULE_OFF' },
      { label: 'DEAL_NOT_FOUND / PROJECT_NOT_FOUND / NOT_FOUND', crmCode: 'DEAL_NOT_FOUND', projectsCode: 'PROJECT_NOT_FOUND', notesCode: 'NOT_FOUND' },
      { label: 'NOT_FOUND / NOT_FOUND / FORBIDDEN', crmCode: 'NOT_FOUND', projectsCode: 'NOT_FOUND', notesCode: 'FORBIDDEN' },
      { label: 'FORBIDDEN on all three', crmCode: 'FORBIDDEN', projectsCode: 'FORBIDDEN', notesCode: 'FORBIDDEN' },
    ];
    for (const c of domainErrorCases) {
      const stubRt = buildStubRuntime({
        crm: async () => {
          throw new DomainError(c.crmCode, statusFor(c.crmCode), c.label);
        },
        projects: async () => {
          throw new DomainError(c.projectsCode, statusFor(c.projectsCode), c.label);
        },
        notes: async () => {
          throw new DomainError(c.notesCode, statusFor(c.notesCode), c.label);
        },
      });
      const openRes = await openActions('lan', {}, stubRt);
      expect(openRes.rows.map((r) => r.id), c.label).toEqual([itemId]);
      expect(openRes.partyOptions, c.label).toEqual([{ id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(openRes.dealOptions, c.label).toEqual([]);
      expect(openRes.projectOptions, c.label).toEqual([]);
      expect(openRes.rows[0]?.links, c.label).toEqual([{ kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(openRes.rows[0]?.savedTodo, c.label).toBeNull();
      expect((await openActions('lan', { dealId: dealA }, stubRt)).rows, `${c.label} deal filter`).toEqual([]);
      expect((await openActions('lan', { projectId: projectA }, stubRt)).rows, `${c.label} project filter`).toEqual([]);
      const meetingsRes = await listMeetings('lan', {}, stubRt);
      expect(meetingsRes[0]?.links, `${c.label} meeting.list`).toEqual([{ kind: 'party', id: partyA, name: 'Khách hàng Tắt Mô-đun' }]);
      expect(await listMeetings('lan', { dealId: dealA }, stubRt), `${c.label} meeting.list deal filter`).toEqual([]);
      expect(await listMeetings('lan', { projectId: projectA }, stubRt), `${c.label} meeting.list project filter`).toEqual([]);
    }

    // 3. Unexpected runtime/database errors are never swallowed by cross-module helpers.
    const crmBoomRt = buildStubRuntime({
      crm: async () => {
        throw new Error('CRM database failure');
      },
      projects: async () => [],
      notes: async () => [],
    });
    await expect(openActions('lan', {}, crmBoomRt)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(listMeetings('lan', {}, crmBoomRt)).rejects.toMatchObject({ code: 'INTERNAL' });

    const projectsBoomRt = buildStubRuntime({
      crm: async () => [],
      projects: async () => {
        throw new Error('Projects database failure');
      },
      notes: async () => [],
    });
    await expect(openActions('lan', {}, projectsBoomRt)).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(listMeetings('lan', {}, projectsBoomRt)).rejects.toMatchObject({ code: 'INTERNAL' });

    const notesBoomRt = buildStubRuntime({
      crm: async () => [],
      projects: async () => [],
      notes: async () => {
        throw new Error('Notes database failure');
      },
    });
    await expect(openActions('lan', {}, notesBoomRt)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('prevents filter-option starvation past 50 erased/duplicate parties, private projects, and unreadable deals within bounded scan budget (#10129)', async () => {
    const activeParty = await addParty('Khách hàng Hợp Lệ Sau 50');
    const activeDeal = (
      await exec<Deal>('rec', 'crm.deal.create', {
        partyId: activeParty,
        title: 'Cơ hội Hợp Lệ Sau 50',
        amount: '25000000',
        expectedClose: '2027-04-01',
      })
    ).id;
    const activeProject = (
      await exec<{ projectId: string }>('rec', 'projects.project.create', {
        name: 'Dự án Công Khai Sau 50',
        visibility: 'org',
      })
    ).projectId;

    // Older meeting holding the readable targets (past row 50 in recency order).
    const olderMeeting = await seedMeeting('rec', -500, { visibility: 'org', title: 'Họp cũ có mục tiêu hợp lệ' });
    await addItem(olderMeeting, 'Việc mở của buổi họp cũ', { whoUser: 'nam', who: 'Nam', whenDaysOffset: 2 });

    // Seed 55 newer meetings (> LINKS_READ = 50), each with a published open action item and:
    // - an erased (30) or duplicate (25) party,
    // - a private project owned by `owner` (unreadable to `nam`),
    // - a stale/deleted deal UUID (unreadable in CRM).
    const fillerCount = 55;
    await admin(async (c) => {
      const fillerParties = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, id, name, kind, erased_at, duplicate_of)
           SELECT
             $1::uuid,
             pg_catalog.gen_random_uuid(),
             CASE WHEN i <= 30 THEN 'Khách đã xóa ' || i ELSE 'Khách trùng ' || i END,
             'organization',
             CASE WHEN i <= 30 THEN now() ELSE NULL END,
             CASE WHEN i > 30 THEN $3::uuid ELSE NULL END
           FROM pg_catalog.generate_series(1, $2::int) AS i
           RETURNING id`,
          [orgId, fillerCount, activeParty],
        )
      ).rows.map((r) => r.id);

      const fillerProjects = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_projects.project (org_id, id, name, owner_user_id, created_by, visibility)
           SELECT $1::uuid, pg_catalog.gen_random_uuid(), 'Dự án kín ' || i, $3::uuid, $3::uuid, 'private'
           FROM pg_catalog.generate_series(1, $2::int) AS i
           RETURNING id`,
          [orgId, fillerCount, users.owner],
        )
      ).rows.map((r) => r.id);

      const fillerMeetings = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_meetings.meeting (
             org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
             visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
             consent_notice_version, audio_retention_date, text_retention_date
           )
           SELECT
             $1::uuid,
             pg_catalog.gen_random_uuid(),
             'Họp chắn trước ' || i,
             'vi',
             now() - ((10 + i) * interval '1 minute'),
             now() - ((10 + i) * interval '1 minute') + interval '30 minutes',
             1800,
             $3::uuid,
             'org',
             'ready',
             'told_at_start',
             $3::uuid,
             now(),
             '1.0',
             current_date + 20,
             current_date + 365
           FROM pg_catalog.generate_series(1, $2::int) AS i
           RETURNING id`,
          [orgId, fillerCount, users.rec],
        )
      ).rows.map((r) => r.id);

      await c.query(
        `INSERT INTO ludy_meetings.action_item (
           org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, tainted, transcript_seconds, flags
         )
         SELECT $1::uuid, pg_catalog.gen_random_uuid(), m_id, 'Việc chắn ' || ord, '', NULL, '', 'published', 'suggested', false, 15, '[]'::jsonb
         FROM pg_catalog.unnest($2::uuid[]) WITH ORDINALITY AS t(m_id, ord)`,
        [orgId, fillerMeetings],
      );

      await c.query(
        `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by)
         SELECT $1::uuid, pg_catalog.gen_random_uuid(), t.m_id, t.p_id, $4::uuid
         FROM unnest($2::uuid[], $3::uuid[]) AS t(m_id, p_id)`,
        [orgId, fillerMeetings, fillerParties, users.rec],
      );

      await c.query(
        `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, project_id, created_by)
         SELECT $1::uuid, pg_catalog.gen_random_uuid(), t.m_id, t.pr_id, $4::uuid
         FROM unnest($2::uuid[], $3::uuid[]) AS t(m_id, pr_id)`,
        [orgId, fillerMeetings, fillerProjects, users.owner],
      );

      await c.query(
        `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by)
         SELECT $1::uuid, pg_catalog.gen_random_uuid(), m_id, pg_catalog.gen_random_uuid(), $3::uuid
         FROM pg_catalog.unnest($2::uuid[]) AS t(m_id)`,
        [orgId, fillerMeetings, users.rec],
      );
    });

    // Insert the older meeting's links AFTER the 55 filler links so resolveMeetingLinksBatch (ordered by created_at, id)
    // places activeParty, activeDeal, and activeProject in chunk 1 (> TITLE_BATCH_MAX = 50), exercising multi-chunk resolution.
    await addLinkRaw(olderMeeting, 'party_id', activeParty, 'rec');
    await addLinkRaw(olderMeeting, 'deal_id', activeDeal, 'rec');
    await addLinkRaw(olderMeeting, 'project_id', activeProject, 'rec');

    // For `nam`: all 55 erased/duplicate parties, 55 private projects, and 55 stale deals are skipped and the readable targets past row 50 still appear.
    const resNam = await openActions('nam');
    expect(resNam.partyOptions).toEqual([{ id: activeParty, name: 'Khách hàng Hợp Lệ Sau 50' }]);
    expect(resNam.dealOptions).toEqual([{ id: activeDeal, name: 'Cơ hội Hợp Lệ Sau 50 (Khách hàng Hợp Lệ Sau 50)' }]);
    expect(resNam.projectOptions).toEqual([{ id: activeProject, name: 'Dự án Công Khai Sau 50' }]);
    expect(JSON.stringify(resNam)).not.toContain('Khách đã xóa');
    expect(JSON.stringify(resNam)).not.toContain('Khách trùng');
    expect(JSON.stringify(resNam)).not.toContain('Dự án kín');

    // For `owner`: private projects are readable up to OPEN_ACTIONS_OPTIONS_MAX (50), while erased/duplicate parties remain excluded.
    const resOwner = await openActions('owner');
    expect(resOwner.projectOptions).toHaveLength(OPEN_ACTIONS_OPTIONS_MAX);
    expect(resOwner.partyOptions).toEqual([{ id: activeParty, name: 'Khách hàng Hợp Lệ Sau 50' }]);

    // resolvePartyNamesBatch chunks > 50 unique partyIds across a 60-meeting page without losing the active party or leaking inactive ones.
    const meetingsPage = await listMeetings('nam', { limit: 60 });
    expect(meetingsPage).toHaveLength(fillerCount + 1);
    const olderRow = meetingsPage.find((m) => m.id === olderMeeting);
    expect(olderRow?.links).toEqual([
      { kind: 'party', id: activeParty, name: 'Khách hàng Hợp Lệ Sau 50' },
      { kind: 'deal', id: activeDeal, name: 'Cơ hội Hợp Lệ Sau 50' },
      { kind: 'project', id: activeProject, name: 'Dự án Công Khai Sau 50' },
    ]);
    for (const fillerRow of meetingsPage.filter((m) => m.id !== olderMeeting)) {
      expect(fillerRow.links).toEqual([]);
    }

    // Bounded scan stops immediately after batch 0 when a module reports MODULE_OFF (no wasted extra offset batches or link chunks).
    let crmCalls = 0;
    const moduleOffCountingRt = buildStubRuntime({
      crm: async () => {
        crmCalls += 1;
        throw new DomainError('MODULE_OFF', 404, 'CRM off');
      },
      projects: async () => [],
      notes: async () => [],
    });
    const noRowsOpen = await openActions('nam', { q: 'KhongTrungVoiViecNao10129' }, moduleOffCountingRt);
    expect(noRowsOpen.dealOptions).toEqual([]);
    expect(noRowsOpen.partyOptions).toEqual([{ id: activeParty, name: 'Khách hàng Hợp Lệ Sau 50' }]);
    expect(crmCalls).toBe(1);

    crmCalls = 0;
    const offPage = await listMeetings('nam', { limit: 60 }, moduleOffCountingRt);
    expect(offPage.find((m) => m.id === olderMeeting)?.links).toEqual([{ kind: 'party', id: activeParty, name: 'Khách hàng Hợp Lệ Sau 50' }]);
    expect(crmCalls).toBe(1);
  });

  it('filters by urgency buckets, assigneeUserId, and meetingId in Postgres, exposes RLS-safe taskId, and hides unreadable meetings from options (#12887)', async () => {
    const seatLan = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.position (org_id, id, title, module, role_key, holder_user_id, status)
       VALUES ($1, $2, 'Vị trí thử Hộp việc Lan', 'kernel', 'member', $3, 'active')`,
      [orgId, seatLan, users.lan],
    );
    const projectPrivate = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', {
        name: 'Dự án kín hộp việc 4J2',
        visibility: 'private',
        memberUserIds: [],
      })
    ).projectId;

    const meetingOrgA = await seedMeeting('rec', -120, { visibility: 'org', title: 'Họp giao ban đầu tuần' });
    const meetingOrgB = await seedMeeting('rec', -60, { visibility: 'org', title: 'Họp chốt kế hoạch tháng' });
    const meetingSecret = await seedMeeting('rec', -30, {
      visibility: 'attendees',
      readers: ['lan'],
      title: 'Họp riêng chỉ Lan và người ghi đọc',
    });

    // Overdue (-1 day), accepted onto seat held by `lan` (who_parsed intentionally null so seat holder wins).
    const idOverdueSeat = await addItem(meetingOrgA, 'Việc quá hạn của ghế Lan', {
      whenDaysOffset: -1,
      taskStatus: 'todo',
      taskDueDaysOffset: -1,
      seatId: seatLan,
    });
    // Due exact today (0 days), unaccepted item attributed to `nam` via who_parsed.
    const idTodayNam = await addItem(meetingOrgA, 'Việc đến hạn hôm nay của Nam', {
      whoUser: 'nam',
      who: 'Anh Nam',
      whenDaysOffset: 0,
    });
    // Due exact today + 6 days (inclusive upper boundary of `this_week`), accepted task in org scope.
    const idWeekEdge = await addItem(meetingOrgB, 'Việc biên ngày thứ 6 tuần này', {
      whoUser: 'nam',
      who: 'Anh Nam',
      whenDaysOffset: 6,
      taskStatus: 'in_progress',
      taskDueDaysOffset: 6,
    });
    // Due exact today + 7 days (outside `this_week`), in private project so hidden from `nam` under caller RLS.
    const idDay7Hidden = await addItem(meetingOrgB, 'Việc ngày thứ 7 trong dự án kín', {
      whenDaysOffset: 7,
      taskStatus: 'todo',
      taskDueDaysOffset: 7,
      privateProjectId: projectPrivate,
    });
    // Undated unaccepted item in org meeting B.
    const idUndated = await addItem(meetingOrgB, 'Việc chưa có hạn', {});
    // Attendees-only meeting item for `owner` (unreadable by `nam`, readable by `lan`).
    const idSecretOwner = await addItem(meetingSecret, 'Việc mật của Owner', {
      whoUser: 'owner',
      who: 'Chủ doanh nghiệp',
      whenDaysOffset: 0,
    });

    const hiddenTaskId = (
      await sqlAdmin<{ task_id: string }>('SELECT task_id FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, idDay7Hidden])
    ).rows[0]!.task_id.toLowerCase();
    const readableTaskId = (
      await sqlAdmin<{ task_id: string }>('SELECT task_id FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, idOverdueSeat])
    ).rows[0]!.task_id.toLowerCase();

    // 1. Default view for `nam`: sees 5 org items, exact whole-scope counts, RLS-safe taskId, and zero leak of secret meeting/assignee/hidden taskId.
    const allNam = await openActions('nam');
    expect(allNam.totalOpen).toBe(5);
    expect(allNam.overdueCount).toBe(1);
    expect(allNam.todayCount).toBe(1);
    expect(allNam.thisWeekCount).toBe(2);
    expect(allNam.rows.find((r) => r.id === idOverdueSeat)?.taskId).toBe(readableTaskId);
    expect(allNam.rows.find((r) => r.id === idTodayNam)?.taskId).toBeNull();
    const hiddenRowForNam = allNam.rows.find((r) => r.id === idDay7Hidden);
    expect(hiddenRowForNam).toMatchObject({ assigned: true, taskHidden: true, taskId: null, taskStatus: null });
    expect(JSON.stringify(allNam)).not.toContain(hiddenTaskId);
    expect(JSON.stringify(allNam)).not.toContain(meetingSecret);
    expect(allNam.meetingOptions?.map((m) => m.id).sort()).toEqual([meetingOrgA, meetingOrgB].sort());
    expect(allNam.assigneeOptions?.map((a) => a.id).sort()).toEqual([users.lan, users.nam].sort());

    // Owner can read the private project's task and receives its lowercase taskId.
    const allOwner = await openActions('owner');
    const seenRowForOwner = allOwner.rows.find((r) => r.id === idDay7Hidden);
    expect(seenRowForOwner?.taskHidden).toBeUndefined();
    expect(seenRowForOwner?.taskId).toBe(hiddenTaskId);

    // Reader `lan` sees the attendees-only meeting and `owner` in options.
    const allLan = await openActions('lan');
    expect(allLan.rows.some((r) => r.id === idSecretOwner)).toBe(true);
    expect(allLan.meetingOptions?.some((m) => m.id === meetingSecret)).toBe(true);
    expect(allLan.assigneeOptions?.some((a) => a.id === users.owner)).toBe(true);

    // 2. Urgency buckets + exact boundaries (`today` = 0, `this_week` = 0..6 inclusive, +7 and undated excluded) while counts stay whole-scope.
    const overdueRes = await openActions('nam', { urgency: 'overdue' });
    expect(overdueRes.rows.map((r) => r.id)).toEqual([idOverdueSeat]);
    expect(overdueRes).toMatchObject({ totalOpen: 5, overdueCount: 1, todayCount: 1, thisWeekCount: 2 });

    const todayRes = await openActions('nam', { urgency: 'today' });
    expect(todayRes.rows.map((r) => r.id)).toEqual([idTodayNam]);
    expect(todayRes).toMatchObject({ totalOpen: 5, overdueCount: 1, todayCount: 1, thisWeekCount: 2 });

    const thisWeekRes = await openActions('nam', { urgency: 'this_week' });
    expect(thisWeekRes.rows.map((r) => r.id).sort()).toEqual([idTodayNam, idWeekEdge].sort());
    expect(thisWeekRes.rows.some((r) => r.id === idDay7Hidden || r.id === idUndated)).toBe(false);
    expect(thisWeekRes).toMatchObject({ totalOpen: 5, overdueCount: 1, todayCount: 1, thisWeekCount: 2 });

    // 3. `assigneeUserId` matches seat holder (`lan`) and unaccepted `who_parsed` (`nam`), including uppercase UUID input.
    const bySeatHolder = await openActions('nam', { assigneeUserId: users.lan!.toUpperCase() });
    expect(bySeatHolder.rows.map((r) => r.id)).toEqual([idOverdueSeat]);
    expect(bySeatHolder).toMatchObject({ totalOpen: 1, overdueCount: 1, todayCount: 0, thisWeekCount: 0 });

    const byWhoParsed = await openActions('nam', { assigneeUserId: users.nam });
    expect(byWhoParsed.rows.map((r) => r.id).sort()).toEqual([idTodayNam, idWeekEdge].sort());
    expect(byWhoParsed).toMatchObject({ totalOpen: 2, overdueCount: 0, todayCount: 1, thisWeekCount: 2 });

    // 4. `meetingId` restricts rows and counts to one readable meeting, and returns empty for an unreadable attendees-only meeting.
    const byMeetingA = await openActions('nam', { meetingId: meetingOrgA.toUpperCase() });
    expect(byMeetingA.rows.map((r) => r.id).sort()).toEqual([idOverdueSeat, idTodayNam].sort());
    expect(byMeetingA).toMatchObject({ totalOpen: 2, overdueCount: 1, todayCount: 1, thisWeekCount: 1 });

    const byUnreadableMeeting = await openActions('nam', { meetingId: meetingSecret });
    expect(byUnreadableMeeting.rows).toEqual([]);
    expect(byUnreadableMeeting).toMatchObject({ totalOpen: 0, overdueCount: 0, todayCount: 0, thisWeekCount: 0 });

    // Arbitrary outside-org assigneeUserId matches zero rows and leaks nothing.
    const byOutsideAssignee = await openActions('nam', { assigneeUserId: randomUUID() });
    expect(byOutsideAssignee.rows).toEqual([]);
    expect(byOutsideAssignee).toMatchObject({ totalOpen: 0, overdueCount: 0, todayCount: 0, thisWeekCount: 0 });
  });

  it('exposes RLS- and tenant-filtered hasCrmLink / hasProjectLink flags past the 10-badge cap (#12554)', async () => {
    const partyNames = Array.from({ length: 11 }, (_, i) => `Khách hàng Vượt 10 #${String(i + 1).padStart(2, '0')}`);
    const partyIds: string[] = [];
    for (const name of partyNames) {
      partyIds.push(await addParty(name));
    }
    const erasedPartyIds: string[] = [];
    for (let i = 0; i < 11; i += 1) {
      const id = await addParty(`Khách hàng Đã Xóa #${i + 1}`);
      await sqlAdmin('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [orgId, id]);
      erasedPartyIds.push(id);
    }
    const dealParty = await addParty('Khách hàng Thương Vụ');
    const dealOk = (
      await exec<Deal>('rec', 'crm.deal.create', { partyId: dealParty, title: 'Cơ hội sau 11 khách đã xóa', amount: '5000000', expectedClose: '2026-12-31' })
    ).id;
    const projectPublic = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án Sau Mốc 10', visibility: 'org' })).projectId;
    const projectPrivate = (
      await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án Kín Sau Mốc 10', visibility: 'private', memberUserIds: [] })
    ).projectId;

    const mPublicBeyond10 = await seedMeeting('rec', -120, { visibility: 'org', title: 'Họp 12 liên kết công khai' });
    const mPrivateBeyond10 = await seedMeeting('owner', -110, { visibility: 'org', title: 'Họp 12 liên kết kín' });
    const mErasedPlusDeal = await seedMeeting('rec', -100, { visibility: 'org', title: 'Họp khách đã xóa kèm deal' });
    const mErasedOnly = await seedMeeting('rec', -90, { visibility: 'org', title: 'Họp chỉ có khách đã xóa' });
    const mNoLinks = await seedMeeting('rec', -80, { visibility: 'org', title: 'Họp chưa gắn hồ sơ' });
    const mCrossOrgOnly = await seedMeeting('rec', -70, { visibility: 'org', title: 'Họp trỏ sai org' });

    for (const pid of partyIds) {
      await addLinkRaw(mPublicBeyond10, 'party_id', pid, 'rec');
      await addLinkRaw(mPrivateBeyond10, 'party_id', pid, 'owner');
    }
    await addLinkRaw(mPublicBeyond10, 'project_id', projectPublic, 'rec');
    await addLinkRaw(mPrivateBeyond10, 'project_id', projectPrivate, 'owner');

    for (const pid of erasedPartyIds) {
      await addLinkRaw(mErasedPlusDeal, 'party_id', pid, 'rec');
      await addLinkRaw(mErasedOnly, 'party_id', pid, 'rec');
    }
    await addLinkRaw(mErasedPlusDeal, 'deal_id', dealOk, 'rec');

    // Cross-org isolation: link rows in orgId pointing to deal/project belonging to another org must never flip flags.
    const otherStamp = Date.now();
    const otherOrgOwner = await upsertIdentity(db, {
      issuer: 'open-act',
      subject: `other-owner-${otherStamp}`,
      email: `other-owner-${otherStamp}@open-act.test`,
      name: 'Other Org Owner',
    });
    const otherOrgId = (await createOrg(rt, { type: 'user', userId: otherOrgOwner, aal: 'aal1' }, 'Công ty Khác 12554')).orgId;
    try {
      const otherExec = <O = unknown>(name: string, input: unknown) =>
        rt.execute<O>(name, input, { actor: { type: 'user', userId: otherOrgOwner, aal: 'aal1' }, orgId: otherOrgId });
      await otherExec('crm.pipeline.setup', {});
      const otherParty = (
        await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách Org Khác', 'organization') RETURNING id", [
          otherOrgId,
        ])
      ).rows[0]!.id;
      const otherDeal = (
        await otherExec<Deal>('crm.deal.create', { partyId: otherParty, title: 'Deal Org Khác', amount: '9000000', expectedClose: '2026-12-31' })
      ).id;
      const otherProject = (
        await otherExec<{ projectId: string }>('projects.project.create', { name: 'Dự án Org Khác', visibility: 'org' })
      ).projectId;

      await addLinkRaw(mCrossOrgOnly, 'deal_id', otherDeal, 'rec');
      await addLinkRaw(mCrossOrgOnly, 'project_id', otherProject, 'rec');

      const forLan = await listMeetings('lan');
      const lanPublic = forLan.find((m) => m.id === mPublicBeyond10);
      expect(lanPublic?.links).toHaveLength(10);
      expect(lanPublic?.links?.every((l) => l.kind === 'party')).toBe(true);
      expect(lanPublic?.hasCrmLink).toBe(true);
      expect(lanPublic?.hasProjectLink).toBe(true);

      const lanPrivate = forLan.find((m) => m.id === mPrivateBeyond10);
      expect(lanPrivate?.links).toHaveLength(10);
      expect(lanPrivate?.hasCrmLink).toBe(true);
      expect(lanPrivate?.hasProjectLink).toBe(false);

      const lanErasedDeal = forLan.find((m) => m.id === mErasedPlusDeal);
      expect(lanErasedDeal?.links).toEqual([{ kind: 'deal', id: dealOk, name: 'Cơ hội sau 11 khách đã xóa' }]);
      expect(lanErasedDeal?.hasCrmLink).toBe(true);
      expect(lanErasedDeal?.hasProjectLink).toBe(false);

      const lanErasedOnly = forLan.find((m) => m.id === mErasedOnly);
      expect(lanErasedOnly?.links).toEqual([]);
      expect(lanErasedOnly?.hasCrmLink).toBe(false);
      expect(lanErasedOnly?.hasProjectLink).toBe(false);

      const lanNoLinks = forLan.find((m) => m.id === mNoLinks);
      expect(lanNoLinks?.links).toEqual([]);
      expect(lanNoLinks?.hasCrmLink).toBe(false);
      expect(lanNoLinks?.hasProjectLink).toBe(false);

      const lanCrossOrg = forLan.find((m) => m.id === mCrossOrgOnly);
      expect(lanCrossOrg?.links).toEqual([]);
      expect(lanCrossOrg?.hasCrmLink).toBe(false);
      expect(lanCrossOrg?.hasProjectLink).toBe(false);

      const forOwner = await listMeetings('owner');
      const ownerPrivate = forOwner.find((m) => m.id === mPrivateBeyond10);
      expect(ownerPrivate?.links).toHaveLength(10);
      expect(ownerPrivate?.hasCrmLink).toBe(true);
      expect(ownerPrivate?.hasProjectLink).toBe(true);

      // Without CRM/Projects installed, party links still set hasCrmLink while project stays false.
      const barePublic = (await listMeetings('lan', {}, rtNoExtras)).find((m) => m.id === mPublicBeyond10);
      expect(barePublic?.links).toHaveLength(10);
      expect(barePublic?.hasCrmLink).toBe(true);
      expect(barePublic?.hasProjectLink).toBe(false);
    } finally {
      await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1', [otherOrgId]);
      await sqlAdmin('DELETE FROM ludy_crm.deal WHERE org_id = $1', [otherOrgId]);
      await sqlAdmin('DELETE FROM ludy_kernel.party WHERE org_id = $1', [otherOrgId]);
    }
  });
});
