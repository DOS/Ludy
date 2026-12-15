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
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, MeetingListInput, MeetingListItem, OpenActionItemsInput, OpenActionItemsResponse } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { saveMeetingActionItemsAsTodos } from '../src/notes-meeting-todos.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meetings entity filters and open action items (#8773)', () => {
  const dbName = `ludy_test_open_act_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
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

    const db = createDb(pool);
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
});
