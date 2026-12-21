// SPDX-License-Identifier: AGPL-3.0-only
// Continuity across earlier readable meetings linked to the same project, customer (party) or deal (#8698)
// on PostgreSQL 17: returns published decisions and still-open published action items (with live task status
// and `taskHidden` protection) from up to 5 earlier readable meetings sharing an authorized link; hides drafts,
// done/cancelled tasks, future/current meetings, expired retention meetings, unread attendees-only meetings,
// private-project scopes the caller cannot open, viewers, and cross-org callers.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, MeetingContextHistory, MeetingContextHistoryScope } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries, resolveAuthorizedScopes } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meeting context history across linked project, party and deal (#8698)', () => {
  const dbName = `ludy_test_ctx_hist_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let rt: Runtime;
  let rtNoExtras: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, runtime = rt) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown = {}, runtime = rt) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const history = (who: string, meetingId: string, runtime = rt) => query<MeetingContextHistory>(who, 'meetings.series.context_history', { meetingId }, runtime);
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
  const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

  async function meeting(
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
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    }
    return id;
  }

  async function addResult(meetingId: string, decisions: readonly string[], stage: 'draft' | 'published' = 'published'): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
       VALUES ($1, $2, $3, 'Tóm tắt buổi họp', $4::jsonb, 'manual', $5, $6)`,
      [orgId, randomUUID(), meetingId, JSON.stringify(decisions), stage, stage === 'draft'],
    );
  }

  async function addItem(
    meetingId: string,
    title: string,
    over: { task?: string; stage?: 'draft' | 'published'; privateProjectId?: string; dismissed?: boolean } = {},
  ): Promise<string> {
    const id = randomUUID();
    let taskId: string | null = null;
    if (over.task !== undefined && over.dismissed !== true) {
      taskId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', $4)`,
        [orgId, taskId, title, over.task],
      );
      if (over.privateProjectId) {
        await sqlAdmin(
          `INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`,
          [orgId, over.privateProjectId, taskId, users.owner],
        );
      }
    }
    const status = over.dismissed === true ? 'dismissed' : taskId === null ? 'suggested' : 'accepted';
    const dismissedBy = over.dismissed === true ? users.rec : null;
    const dismissedAt = over.dismissed === true ? new Date().toISOString() : null;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, dismissed_by, dismissed_at, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', $6, $7, $8, $9, $10, false, 10)`,
      [orgId, id, meetingId, title, users.lan, over.stage ?? 'published', status, taskId, dismissedBy, dismissedAt],
    );
    return id;
  }

  const addParty = (name: string) =>
    sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, name]).then((r) => r.rows[0]!.id);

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
    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    pool = createPool({ connectionString: login.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });
    rtNoExtras = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    for (const key of ['owner', 'rec', 'lan', 'nam', 'other', 'viewer']) {
      users[key] = await upsertIdentity(db, { issuer: 'ctx-hist', subject: key, email: `${key}@ctx-hist.test`, name: key });
    }
    orgId = (await createOrg(rt, asUser('owner'), 'Công ty Chuỗi Ngữ Cảnh')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.rec, users.lan, users.nam, users.other, users.viewer],
    );
    await exec('owner', 'crm.pipeline.setup', {});
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = $1', [orgId]);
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

  it('returns empty history for an unlinked meeting or first meeting with no earlier linked meetings', async () => {
    const alone = await meeting('rec', -10, { readers: ['lan'], title: 'Họp đơn lẻ' });
    expect(await history('lan', alone)).toEqual({
      meetingId: alone,
      scopes: [],
      meetings: [],
      hasMore: false,
      totalDecisions: 0,
      totalOpenItems: 0,
    });

    const projectId = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án A', visibility: 'org' })).projectId;
    await exec('rec', 'meetings.link.add', { meetingId: alone, kind: 'project', targetId: projectId });
    expect(await history('lan', alone)).toEqual({
      meetingId: alone,
      scopes: [{ kind: 'project', targetId: projectId, label: 'Dự án A' }],
      meetings: [],
      hasMore: false,
      totalDecisions: 0,
      totalOpenItems: 0,
    });
  });

  it('surfaces published decisions and still-open items across project, party and deal links while excluding drafts, done/cancelled tasks, future and expired meetings', async () => {
    const projectId = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án ERP', visibility: 'org' })).projectId;
    const partyId = await addParty('Công ty Á Châu');
    const dealId = (await exec<Deal>('rec', 'crm.deal.create', { partyId, title: 'Gói triển khai năm', amount: '25000000', expectedClose: '2026-12-31' })).id;

    const mOld = await meeting('rec', -600, { readers: ['lan'], title: 'Buổi 1 - Khởi động' });
    const mMid = await meeting('rec', -300, { readers: ['lan'], title: 'Buổi 2 - Chốt phạm vi' });
    const mDraftOnly = await meeting('rec', -250, { readers: ['lan'], title: 'Buổi nháp' });
    const mDoneOnly = await meeting('rec', -200, { readers: ['lan'], title: 'Buổi đã xong hết' });
    const mExpired = await meeting('rec', -900, { readers: ['lan'], title: 'Buổi hết hạn lưu trữ', expired: true });
    const mNow = await meeting('rec', -60, { readers: ['lan'], title: 'Buổi hiện tại' });
    const mFuture = await meeting('rec', 120, { readers: ['lan'], title: 'Buổi tương lai' });

    // Link current meeting to all 3 scopes.
    await exec('rec', 'meetings.link.add', { meetingId: mNow, kind: 'project', targetId: projectId });
    await exec('rec', 'meetings.link.add', { meetingId: mNow, kind: 'party', targetId: partyId });
    await exec('rec', 'meetings.link.add', { meetingId: mNow, kind: 'deal', targetId: dealId });

    // Link earlier & excluded meetings.
    await exec('rec', 'meetings.link.add', { meetingId: mOld, kind: 'party', targetId: partyId });
    await exec('rec', 'meetings.link.add', { meetingId: mOld, kind: 'deal', targetId: dealId });
    await exec('rec', 'meetings.link.add', { meetingId: mMid, kind: 'project', targetId: projectId });
    await exec('rec', 'meetings.link.add', { meetingId: mDraftOnly, kind: 'project', targetId: projectId });
    await exec('rec', 'meetings.link.add', { meetingId: mDoneOnly, kind: 'project', targetId: projectId });
    await addLinkRaw(mExpired, 'project_id', projectId);
    await exec('rec', 'meetings.link.add', { meetingId: mFuture, kind: 'project', targetId: projectId });

    // Populate published vs draft results and open vs done/cancelled items.
    await addResult(mOld, ['Chốt điều khoản thanh toán 2 đợt']);
    await addItem(mOld, 'Gửi hợp đồng mẫu', { task: 'in_progress' });
    await addItem(mOld, 'Việc đã xong', { task: 'done' });
    await addItem(mOld, 'Việc đã hủy', { task: 'cancelled' });

    await addResult(mMid, ['Dùng giao diện mới cho đợt thí điểm', 'Không đổi biểu mẫu thuế']);
    await addItem(mMid, 'Chưa giao cho ai');
    await addItem(mMid, 'Bản nháp chưa công bố', { stage: 'draft' });

    await addResult(mDraftOnly, ['Quyết định nháp không được lộ'], 'draft');
    await addItem(mDraftOnly, 'Việc nháp', { stage: 'draft' });

    await addItem(mDoneOnly, 'Đã hoàn thành', { task: 'done' });
    await addResult(mExpired, ['Quyết định đã hết hạn']);
    await addResult(mFuture, ['Quyết định tương lai']);

    const out = await history('lan', mNow);
    expect(out.scopes.map((s) => [s.kind, s.label])).toEqual([
      ['project', 'Dự án ERP'],
      ['deal', 'Gói triển khai năm'],
      ['party', 'Công ty Á Châu'],
    ]);
    expect(out.hasMore).toBe(false);
    expect(out.meetings.map((m) => m.meetingId)).toEqual([mMid, mOld]);
    expect(out.meetings[0]).toMatchObject({
      meetingId: mMid,
      title: 'Buổi 2 - Chốt phạm vi',
      matchedScopes: [{ kind: 'project', targetId: projectId, label: 'Dự án ERP' }],
      decisions: ['Dùng giao diện mới cho đợt thí điểm', 'Không đổi biểu mẫu thuế'],
    });
    expect(out.meetings[0]!.openItems.map((i) => [i.title, i.assigned, i.taskStatus])).toEqual([['Chưa giao cho ai', false, null]]);
    expect(out.meetings[1]).toMatchObject({
      meetingId: mOld,
      title: 'Buổi 1 - Khởi động',
      matchedScopes: [
        { kind: 'deal', targetId: dealId, label: 'Gói triển khai năm' },
        { kind: 'party', targetId: partyId, label: 'Công ty Á Châu' },
      ],
      decisions: ['Chốt điều khoản thanh toán 2 đợt'],
    });
    expect(out.meetings[1]!.openItems.map((i) => [i.title, i.assigned, i.taskStatus])).toEqual([['Gửi hợp đồng mẫu', true, 'in_progress']]);
    expect(out.totalDecisions).toBe(3);
    expect(out.totalOpenItems).toBe(2);

    // Without CRM/Projects installed, party scope still works cleanly without failing.
    const bare = await history('lan', mNow, rtNoExtras);
    expect(bare.scopes).toEqual([{ kind: 'party', targetId: partyId, label: 'Công ty Á Châu' }]);
    expect(bare.meetings.map((m) => m.meetingId)).toEqual([mOld]);
  });

  it('caps results to 5 newest meetings with hasMore and 5 decisions per meeting with decisionsCut', async () => {
    const partyId = await addParty('Khách hàng Dài Hạn');
    const current = await meeting('rec', -10, { readers: ['lan'], title: 'Buổi 7' });
    await exec('rec', 'meetings.link.add', { meetingId: current, kind: 'party', targetId: partyId });

    const earlierIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const mid = await meeting('rec', -(700 - i * 100), { readers: ['lan'], title: `Buổi ${i}` });
      await exec('rec', 'meetings.link.add', { meetingId: mid, kind: 'party', targetId: partyId });
      const decisions = i === 6 ? ['D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7'] : [`Quyết định buổi ${i}`];
      await addResult(mid, decisions);
      earlierIds.push(mid);
    }

    const out = await history('lan', current);
    expect(out.hasMore).toBe(true);
    expect(out.meetings).toHaveLength(5);
    expect(out.meetings.map((m) => m.meetingId)).toEqual(earlierIds.slice(1).reverse());
    expect(out.meetings[0]!.decisions).toEqual(['D1', 'D2', 'D3', 'D4', 'D5']);
    expect(out.meetings[0]!.decisionsCut).toBe(true);
    expect(out.meetings[1]!.decisionsCut).toBeUndefined();
    expect(out.totalDecisions).toBe(9);
  });

  it('hides unread attendees-only meetings, private project scopes, and marks unreadable tasks taskHidden without counting them as open', async () => {
    const publicProject = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án chung', visibility: 'org' })).projectId;
    const privateProject = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín của giám đốc', visibility: 'private', memberUserIds: [] })).projectId;

    // Earlier attendees-only meeting readable by rec only (NOT nam).
    const secretMeeting = await meeting('rec', -400, { readers: [], title: 'Họp kín lương thưởng' });
    await exec('rec', 'meetings.link.add', { meetingId: secretMeeting, kind: 'project', targetId: publicProject });
    await addResult(secretMeeting, ['Quyết định mật không được lộ']);

    // Earlier org meeting readable by both, containing one task inside privateProject (unreadable to nam).
    const sharedEarlier = await meeting('rec', -200, { visibility: 'org', title: 'Họp chung đợt trước' });
    await exec('rec', 'meetings.link.add', { meetingId: sharedEarlier, kind: 'project', targetId: publicProject });
    await addItem(sharedEarlier, 'Việc thuộc dự án kín', { task: 'done', privateProjectId: privateProject });
    await addItem(sharedEarlier, 'Việc công khai còn mở', { task: 'todo' });

    // Current meeting readable by nam, linked to publicProject.
    const current = await meeting('rec', -10, { readers: ['nam'], title: 'Họp hôm nay' });
    await exec('rec', 'meetings.link.add', { meetingId: current, kind: 'project', targetId: publicProject });

    const seenByNam = await history('nam', current);
    expect(seenByNam.meetings.map((m) => m.meetingId)).toEqual([sharedEarlier]);
    expect(JSON.stringify(seenByNam)).not.toContain('Họp kín');
    expect(JSON.stringify(seenByNam)).not.toContain('Quyết định mật');
    expect(seenByNam.meetings[0]!.openItems).toHaveLength(2);
    expect(seenByNam.meetings[0]!.openItems.find((i) => i.title === 'Việc thuộc dự án kín')).toMatchObject({
      assigned: true,
      taskStatus: null,
      taskHidden: true,
    });
    // `taskHidden` items are excluded from `totalOpenItems` (#7448).
    expect(seenByNam.totalOpenItems).toBe(1);

    // Private project scope: link two org meetings to privateProject via admin; non-member `nam` must get zero scopes and zero meetings.
    const privEarlier = await meeting('owner', -300, { visibility: 'org', title: 'Họp dự án kín 1' });
    const privCurrent = await meeting('owner', -20, { visibility: 'org', title: 'Họp dự án kín 2' });
    await addLinkRaw(privEarlier, 'project_id', privateProject, 'owner');
    await addLinkRaw(privCurrent, 'project_id', privateProject, 'owner');
    await addResult(privEarlier, ['Quyết định trong dự án kín']);

    expect(await history('nam', privCurrent)).toEqual({
      meetingId: privCurrent,
      scopes: [],
      meetings: [],
      hasMore: false,
      totalDecisions: 0,
      totalOpenItems: 0,
    });
    expect((await history('owner', privCurrent)).meetings.map((m) => m.meetingId)).toEqual([privEarlier]);

    // Unreadable meeting, viewer role, and cross-org caller are refused.
    expect(await refuses(history('other', current))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(history('viewer', current))).toBe('FORBIDDEN');
    const otherOrg = (await createOrg(rt, asUser('other'), 'Tổ chức khác')).orgId;
    expect(await refuses(rt.query('meetings.series.context_history', { meetingId: current }, { actor: asUser('other'), orgId: otherOrg }))).toBe('MEETING_NOT_FOUND');
  });

  // The refusals and the empty answers that the history relies on (#8862), each by its exact code or exact answer.
  it('refuses a current meeting past its text retention, one that does not exist, and a system actor, each with its own code (#8862)', async () => {
    const project = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án hết hạn lưu', visibility: 'org' })).projectId;
    const earlier = await meeting('rec', -400, { visibility: 'org', title: 'Họp trước của chuỗi' });
    await addLinkRaw(earlier, 'project_id', project);
    await addResult(earlier, ['Quyết định của họp trước']);
    // The current meeting is the recorder's own and linked to the same project, but its text retention ended: the gate of every read of a meeting's text answers not found, the recorder included.
    const expired = await meeting('rec', -10, { visibility: 'org', title: 'Họp hiện tại đã hết hạn lưu', expired: true });
    await addLinkRaw(expired, 'project_id', project);
    expect(await refuses(history('rec', expired))).toBe('MEETING_NOT_FOUND');
    // The control: the same link on a meeting inside its retention does return the earlier meeting.
    const live = await meeting('rec', -10, { visibility: 'org', title: 'Họp hiện tại còn hạn' });
    await addLinkRaw(live, 'project_id', project);
    expect((await history('rec', live)).meetings.map((m) => m.meetingId)).toEqual([earlier]);
    // An id that names no meeting is the same answer.
    expect(await refuses(history('rec', randomUUID()))).toBe('MEETING_NOT_FOUND');
    // A sensitive read is for signed-in people only: a system actor is refused before any meeting is read (the rule `sensitive_user_only` of the runtime's audit of sensitive reads), and nothing of the meeting is in the answer.
    const system = await rt
      .query('meetings.series.context_history', { meetingId: live }, { actor: { type: 'system', component: 'test.ctx-hist' }, orgId })
      .then(() => null, (error: unknown) => error as { code?: string; status?: number; details?: { rule?: string } });
    expect(system).toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'sensitive_user_only' } });
  });

  it('gives no history for a link whose project or deal no longer exists, even when an earlier meeting is linked to the same missing target (#8862)', async () => {
    const empty = (meetingId: string) => ({ meetingId, scopes: [], meetings: [], hasMore: false, totalDecisions: 0, totalOpenItems: 0 });
    // A project: the links hold no foreign key to it, so deleting the project leaves them dangling; the earlier meeting's decision must not surface through a project the caller can no longer open.
    const project = (await exec<{ projectId: string }>('rec', 'projects.project.create', { name: 'Dự án bị xóa', visibility: 'org' })).projectId;
    const earlierP = await meeting('rec', -400, { visibility: 'org', title: 'Họp trước của dự án bị xóa' });
    const currentP = await meeting('rec', -10, { visibility: 'org', title: 'Họp nay của dự án bị xóa' });
    await addLinkRaw(earlierP, 'project_id', project);
    await addLinkRaw(currentP, 'project_id', project);
    await addResult(earlierP, ['Quyết định của dự án đã xóa']);
    expect((await history('rec', currentP)).meetings.map((m) => m.meetingId)).toEqual([earlierP]);
    await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1 AND id = $2', [orgId, project]);
    expect(await history('rec', currentP)).toEqual(empty(currentP));

    // A deal id that names no deal (never created, or deleted: the link holds no foreign key either way): crm.deal.titles omits missing deals, which drops the scope without error.
    const deal = randomUUID();
    const earlierD = await meeting('rec', -300, { visibility: 'org', title: 'Họp trước của thương vụ bị xóa' });
    const currentD = await meeting('rec', -20, { visibility: 'org', title: 'Họp nay của thương vụ bị xóa' });
    await addLinkRaw(earlierD, 'deal_id', deal);
    await addLinkRaw(currentD, 'deal_id', deal);
    await addResult(earlierD, ['Quyết định của thương vụ đã xóa']);
    expect(await history('rec', currentD)).toEqual(empty(currentD));
  });

  it('excludes merged duplicate CRM parties from authorized scopes and earlier meeting continuity (#10117)', async () => {
    const primaryParty = await addParty('Công ty Minh Quang');
    const duplicateParty = await addParty('Công ty Minh Quang (trùng)');

    const earlierPrimary = await meeting('rec', -400, { readers: ['lan'], title: 'Họp với hồ sơ chính' });
    const earlierDuplicate = await meeting('rec', -300, { readers: ['lan'], title: 'Họp với hồ sơ trùng' });
    const currentBoth = await meeting('rec', -20, { readers: ['lan'], title: 'Họp hiện tại gắn cả hai hồ sơ' });
    const currentDupOnly = await meeting('rec', -10, { readers: ['lan'], title: 'Họp hiện tại chỉ gắn hồ sơ trùng' });

    await addLinkRaw(earlierPrimary, 'party_id', primaryParty);
    await addLinkRaw(earlierDuplicate, 'party_id', duplicateParty);
    await addLinkRaw(currentBoth, 'party_id', duplicateParty);
    await addLinkRaw(currentBoth, 'party_id', primaryParty);
    await addLinkRaw(currentDupOnly, 'party_id', duplicateParty);

    await addResult(earlierPrimary, ['Quyết định giữ lại từ hồ sơ chính']);
    await addResult(earlierDuplicate, ['Quyết định cũ của hồ sơ trùng']);

    // Before merging, both party links resolve.
    const beforeMerge = await history('lan', currentBoth);
    expect(beforeMerge.scopes.map((s) => s.targetId)).toEqual([duplicateParty, primaryParty]);
    expect(beforeMerge.meetings.map((m) => m.meetingId)).toEqual([earlierDuplicate, earlierPrimary]);

    // Merge duplicateParty into primaryParty (`duplicate_of` set).
    await sqlAdmin('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, duplicateParty, primaryParty]);

    // Merged duplicate party is excluded from scopes and never joins earlier meetings; active primary party still resolves.
    const afterMerge = await history('lan', currentBoth);
    expect(afterMerge.scopes).toEqual([{ kind: 'party', targetId: primaryParty, label: 'Công ty Minh Quang' }]);
    expect(afterMerge.meetings.map((m) => m.meetingId)).toEqual([earlierPrimary]);
    expect(JSON.stringify(afterMerge)).not.toContain('Quyết định cũ của hồ sơ trùng');
    expect(JSON.stringify(afterMerge)).not.toContain(duplicateParty);

    // A meeting linked solely to a merged duplicate party returns empty scopes and zero history.
    expect(await history('lan', currentDupOnly)).toEqual({
      meetingId: currentDupOnly,
      scopes: [],
      meetings: [],
      hasMore: false,
      totalDecisions: 0,
      totalOpenItems: 0,
    });
  });

  it('resolves multi-deal and >50-project scopes in bounded <=50 batches via crm.deal.titles and projects.project.titles without N+1 or Zod failure (#10117)', async () => {
    const activeParty = await addParty('Khách hàng Batch');
    const duplicateParty = await addParty('Khách hàng Batch trùng');
    await sqlAdmin('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, duplicateParty, activeParty]);

    // Seed 55 org-visible projects plus 1 private project (unreadable to `lan`) and 1 missing project id (57 total > 50).
    const insertedProjects = await sqlAdmin<{ id: string; name: string }>(
      `INSERT INTO ludy_projects.project (org_id, name, owner_user_id, status, visibility, created_by)
       SELECT $1, 'Dự án batch ' || g, $2, 'active', 'org', $2
       FROM pg_catalog.generate_series(1, 55) AS g
       RETURNING id, name`,
      [orgId, users.rec],
    );
    const privateProject = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín batch', visibility: 'private', memberUserIds: [] })).projectId;
    const missingProject = randomUUID();

    // Seed 52 active deals (first via command to reuse the open stage id, then 51 in one SQL batch) plus 1 missing deal id (53 total > 50).
    const firstDeal = await exec<Deal>('rec', 'crm.deal.create', { partyId: activeParty, title: 'Thương vụ batch 1', amount: '1000000', expectedClose: '2026-12-31' });
    const stageRow = await sqlAdmin<{ stage_id: string }>('SELECT stage_id FROM ludy_crm.deal WHERE org_id = $1 AND id = $2', [orgId, firstDeal.id]);
    const extraDeals = await sqlAdmin<{ id: string; title: string }>(
      `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, stage_id, sort_key, expected_close, owner_user_id, created_by, updated_by)
       SELECT $1, $2, 'Thương vụ batch ' || g, 1000000, $3, 'z' || pg_catalog.lpad(g::text, 4, '0'), '2026-12-31'::date, $4, $4, $4
       FROM pg_catalog.generate_series(2, 52) AS g
       RETURNING id, title`,
      [orgId, activeParty, stageRow.rows[0]!.stage_id, users.rec],
    );
    const allDeals = [{ id: firstDeal.id, title: firstDeal.title }, ...extraDeals.rows];
    const missingDeal = randomUUID();

    // Spy runtime to assert bounded batch calls (<= 50) and zero `crm.deal.get` N+1 calls.
    const dealTitleBatchSizes: number[] = [];
    const projectTitleBatchSizes: number[] = [];
    let dealGetCalls = 0;

    const zResolveScopesInput = z.strictObject({
      projectIds: z.array(z.string().uuid()),
      dealIds: z.array(z.string().uuid()),
      partyIds: z.array(z.string().uuid()),
    });
    const testResolveScopesQuery = defineQuery({
      name: 'meetings.test.resolve_scopes',
      input: zResolveScopesInput,
      access: ['owner', 'admin', 'member'],
      handler: (ctx, input): Promise<MeetingContextHistoryScope[]> => resolveAuthorizedScopes(ctx, input.projectIds, input.dealIds, input.partyIds),
    });

    const spyCrmQueries = crmQueries.map((q) => {
      if (q.name === 'crm.deal.titles') {
        return {
          ...q,
          handler: (ctx: QueryContext, input: unknown) => {
            dealTitleBatchSizes.push((input as { dealIds: string[] }).dealIds.length);
            return (q.handler as (c: QueryContext, i: unknown) => Promise<unknown>)(ctx, input);
          },
        };
      }
      if (q.name === 'crm.deal.get') {
        return {
          ...q,
          handler: (ctx: QueryContext, input: unknown) => {
            dealGetCalls += 1;
            return (q.handler as (c: QueryContext, i: unknown) => Promise<unknown>)(ctx, input);
          },
        };
      }
      return q;
    });
    const spyProjectQueries = projectsQueries.map((q) => {
      if (q.name === 'projects.project.titles') {
        return {
          ...q,
          handler: (ctx: QueryContext, input: unknown) => {
            projectTitleBatchSizes.push((input as { projectIds: string[] }).projectIds.length);
            return (q.handler as (c: QueryContext, i: unknown) => Promise<unknown>)(ctx, input);
          },
        };
      }
      return q;
    });

    const rtSpy = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...spyCrmQueries, ...meetingsQueries, testResolveScopesQuery, ...spyProjectQueries],
    });

    // End-to-end `meetings.series.context_history` uses `crm.deal.titles` (never `crm.deal.get`).
    const mEarlier = await meeting('rec', -200, { readers: ['lan'], title: 'Buổi trước có thương vụ' });
    const mCurrent = await meeting('rec', -20, { readers: ['lan'], title: 'Buổi hiện tại có thương vụ' });
    await addLinkRaw(mEarlier, 'deal_id', firstDeal.id);
    await addLinkRaw(mCurrent, 'project_id', insertedProjects.rows[0]!.id);
    await addLinkRaw(mCurrent, 'deal_id', firstDeal.id);
    await addLinkRaw(mCurrent, 'party_id', activeParty);
    await addResult(mEarlier, ['Chốt giá gói triển khai']);

    const e2e = await history('lan', mCurrent, rtSpy);
    expect(e2e.scopes).toEqual([
      { kind: 'project', targetId: insertedProjects.rows[0]!.id, label: insertedProjects.rows[0]!.name },
      { kind: 'deal', targetId: firstDeal.id, label: firstDeal.title },
      { kind: 'party', targetId: activeParty, label: 'Khách hàng Batch' },
    ]);
    expect(e2e.meetings.map((m) => m.meetingId)).toEqual([mEarlier]);
    expect(dealGetCalls).toBe(0);
    expect(dealTitleBatchSizes).toEqual([1]);
    expect(projectTitleBatchSizes).toEqual([1]);

    // Direct PostgreSQL/RLS test of `resolveAuthorizedScopes` with 57 projects (>50), 53 deals (>50), and active + merged parties.
    dealTitleBatchSizes.length = 0;
    projectTitleBatchSizes.length = 0;
    const projectIdsInput = [...insertedProjects.rows.map((p) => p.id), privateProject, missingProject];
    const dealIdsInput = [...allDeals.map((d) => d.id), missingDeal];
    const partyIdsInput = [duplicateParty, activeParty];

    const resolvedLan = await query<MeetingContextHistoryScope[]>(
      'lan',
      'meetings.test.resolve_scopes',
      { projectIds: projectIdsInput, dealIds: dealIdsInput, partyIds: partyIdsInput },
      rtSpy,
    );
    expect(dealGetCalls).toBe(0);
    expect(projectTitleBatchSizes).toEqual([50, 7]);
    expect(dealTitleBatchSizes).toEqual([50, 3]);
    expect(resolvedLan).toEqual([
      ...insertedProjects.rows.map((p) => ({ kind: 'project' as const, targetId: p.id, label: p.name })),
      ...allDeals.map((d) => ({ kind: 'deal' as const, targetId: d.id, label: d.title })),
      { kind: 'party' as const, targetId: activeParty, label: 'Khách hàng Batch' },
    ]);

    // Owner sees the private project in addition to the 55 org projects.
    const resolvedOwner = await query<MeetingContextHistoryScope[]>(
      'owner',
      'meetings.test.resolve_scopes',
      { projectIds: projectIdsInput, dealIds: dealIdsInput, partyIds: partyIdsInput },
      rtSpy,
    );
    expect(resolvedOwner.filter((s) => s.kind === 'project')).toHaveLength(56);
    expect(resolvedOwner.some((s) => s.kind === 'project' && s.targetId === privateProject)).toBe(true);

    // Module-off survival (CRM and Projects absent): drops deal/project scopes cleanly and keeps active party.
    const rtNoExtrasTest = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, testResolveScopesQuery],
    });
    const resolvedBare = await query<MeetingContextHistoryScope[]>(
      'lan',
      'meetings.test.resolve_scopes',
      { projectIds: projectIdsInput, dealIds: dealIdsInput, partyIds: partyIdsInput },
      rtNoExtrasTest,
    );
    expect(resolvedBare).toEqual([{ kind: 'party', targetId: activeParty, label: 'Khách hàng Batch' }]);

    // Graceful FORBIDDEN fallback when CRM/Projects title queries deny access.
    const rtForbidden = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries.map((q) =>
          q.name === 'crm.deal.titles' ? { ...q, handler: async () => Promise.reject(new DomainError('FORBIDDEN', 403, 'forbidden')) } : q,
        ),
        ...meetingsQueries,
        testResolveScopesQuery,
        ...projectsQueries.map((q) =>
          q.name === 'projects.project.titles' ? { ...q, handler: async () => Promise.reject(new DomainError('FORBIDDEN', 403, 'forbidden')) } : q,
        ),
      ],
    });
    const resolvedForbidden = await query<MeetingContextHistoryScope[]>(
      'lan',
      'meetings.test.resolve_scopes',
      { projectIds: projectIdsInput, dealIds: dealIdsInput, partyIds: partyIdsInput },
      rtForbidden,
    );
    expect(resolvedForbidden).toEqual([{ kind: 'party', targetId: activeParty, label: 'Khách hàng Batch' }]);
  });

  it('does not starve earlier qualifying meetings behind >25 recent empty, draft-only, dismissed, whitespace-only, or all-done linked meetings (#10117)', async () => {
    const partyId = await addParty('Khách hàng Chuỗi Dài');
    const privateProject = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín lọc ứng viên', visibility: 'private', memberUserIds: [] })).projectId;
    const current = await meeting('rec', 0, { readers: ['lan'], title: 'Buổi hiện tại' });
    await addLinkRaw(current, 'party_id', partyId);

    // 6 earlier qualifying meetings (oldest q1 to newest q6) covering both decisions and open action item branches.
    const q1 = await meeting('rec', -1200, { readers: ['lan'], title: 'Buổi đủ điều kiện 1' });
    const q2 = await meeting('rec', -1100, { readers: ['lan'], title: 'Buổi đủ điều kiện 2' });
    const q3 = await meeting('rec', -1000, { readers: ['lan'], title: 'Buổi đủ điều kiện 3' });
    const q4 = await meeting('rec', -900, { readers: ['lan'], title: 'Buổi đủ điều kiện 4' });
    const q5 = await meeting('rec', -800, { readers: ['lan'], title: 'Buổi đủ điều kiện 5' });
    const q6 = await meeting('rec', -700, { readers: ['lan'], title: 'Buổi đủ điều kiện 6' });
    for (const mid of [q1, q2, q3, q4, q5, q6]) {
      await addLinkRaw(mid, 'party_id', partyId);
    }

    await addResult(q1, ['Quyết định cũ nhất để kiểm tra hasMore']);
    await addItem(q2, 'Việc chưa giao buổi 2');
    await addItem(q3, 'Việc đang làm buổi 3', { task: 'in_progress' });
    await addResult(q4, ['Quyết định A buổi 4', 'Quyết định B buổi 4']);
    await addItem(q4, 'Việc chờ làm buổi 4', { task: 'todo' });
    await addItem(q4, 'Việc đã xong buổi 4', { task: 'done' });
    await addResult(q5, ['Quyết định buổi 5']);
    await addResult(q6, ['Quyết định buổi 6']);
    await addItem(q6, 'Việc trong dự án kín buổi 6', { task: 'done', privateProjectId: privateProject });

    // 30 newer non-qualifying linked meetings (> CANDIDATE_MEETINGS_MAX = 25) placed ahead of q6.
    for (let i = 0; i < 30; i++) {
      const mid = await meeting('rec', -400 + i * 10, { readers: ['lan'], title: `Buổi không đủ điều kiện ${i + 1}` });
      await addLinkRaw(mid, 'party_id', partyId);
      if (i < 8) {
        // Untranscribed / completely empty meeting.
      } else if (i < 15) {
        // Draft-only result and draft action item.
        await addResult(mid, ['Quyết định nháp không được tính'], 'draft');
        await addItem(mid, 'Việc nháp không được tính', { stage: 'draft' });
      } else if (i < 22) {
        // Published empty decisions and only done/cancelled tasks.
        await addResult(mid, []);
        await addItem(mid, 'Việc đã xong', { task: 'done' });
        await addItem(mid, 'Việc đã hủy', { task: 'cancelled' });
      } else if (i < 27) {
        // Published empty decisions and only dismissed action item.
        await addResult(mid, []);
        await addItem(mid, 'Việc đã bỏ qua', { dismissed: true });
      } else {
        // Published whitespace-only decisions (still filtered safely in TS).
        await addResult(mid, ['   ', '']);
      }
    }

    // Reader `lan` sees the 5 newest qualifying meetings with `hasMore: true` and accurate counts.
    const outLan = await history('lan', current);
    expect(outLan.hasMore).toBe(true);
    expect(outLan.meetings.map((m) => m.meetingId)).toEqual([q6, q5, q4, q3, q2]);
    expect(outLan.totalDecisions).toBe(4);
    expect(outLan.totalOpenItems).toBe(3);
    expect(outLan.meetings[0]!.openItems).toHaveLength(1);
    expect(outLan.meetings[0]!.openItems[0]).toMatchObject({ title: 'Việc trong dự án kín buổi 6', taskHidden: true });

    // Recorder `rec` can read drafts via RLS, yet SQL `stage = 'published'` still excludes draft-only meetings.
    const outRec = await history('rec', current);
    expect(outRec.hasMore).toBe(true);
    expect(outRec.meetings.map((m) => m.meetingId)).toEqual([q6, q5, q4, q3, q2]);
    expect(outRec.totalDecisions).toBe(4);
    expect(outRec.totalOpenItems).toBe(3);
  });
});
