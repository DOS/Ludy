// SPDX-License-Identifier: AGPL-3.0-only
// The overdue-item reminder's read (Meetings #6055) on a real database: `meetings.reminder.overdue_items` lists the PUBLISHED items of a meeting that are still open and past their due day, by the
// rules of the morning notice and the series' open items (no task, or a task that is todo, in progress, waiting or in review; the task's due day when it has one, else the day the item was parsed
// to), for the people who read the meeting and nobody else, with an audit row that names the meeting and never an item's text. Nothing is written by it.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ReminderOverdueItems } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { meetingReminderWordsOf, type MeetingReminderAi } from '../src/meeting-reminder-ai.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the overdue-item reminder read (#6055)', () => {
  const dbName = `ludy_test_reminder_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const query = <O = unknown>(who: string, input: unknown) => runtime.query<O>('meetings.reminder.overdue_items', input, { actor: asUser(who), orgId });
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

  // A meeting recorded by `rec`, read by `readers` (the recorder reads it as the recorder).
  async function meeting(readers: string[] = [], retention = 'current_date + 365'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp chốt tiến độ', 'vi', now() - interval '10 days', now() - interval '10 days' + interval '1 hour', 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, ${retention})`,
      [orgId, id, users.rec],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }

  // An item of a meeting. `task` is the status of the task made from it (an accepted item), `taskDue` its due moment; `parsed` the day the item was parsed to.
  async function item(meetingId: string, title: string, over: { stage?: 'draft' | 'published'; parsed?: string | null; task?: string; taskDue?: string | null } = {}): Promise<string> {
    const id = randomUUID();
    let taskId: string | null = null;
    if (over.task !== undefined) {
      taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, $3, 'human', 'system', $4, $5)`, [orgId, taskId, title, over.task, over.taskDue ?? null]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Khách', 'tuần trước', $5::date, $6, $7, $8, false, 10)`,
      [orgId, id, meetingId, title, over.parsed ?? null, over.stage ?? 'published', taskId === null ? 'suggested' : 'accepted', taskId],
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    const pool = createPool({ connectionString: login.toString(), max: 4 });
    pools.push(pool);
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'rec', 'reader', 'other', 'viewer']) users[key] = await upsertIdentity(createDb(pool), { issuer: 'reminder', subject: key, email: `${key}@reminder.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Nhắc Việc')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`, [orgId, users.rec, users.reader, users.other, users.viewer]);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const day = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString();
  const vnDayOf = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

  it('lists only the published items that are open and past their due day, by the task when there is one (a task with no due date has no day: its parsed day does not come back, #8887) and the parsed day when there is not', async () => {
    const m = await meeting(['reader']);
    const taskDue = day(-3);
    const noDate = await item(m, 'Không có hạn');
    const future = await item(m, 'Hạn còn xa', { parsed: '2099-01-10' });
    const late = await item(m, 'Gửi báo giá cho khách', { parsed: '2020-01-10' });
    const todo = await item(m, 'Chuyển khoản đợt hai', { task: 'todo', taskDue });
    const noTaskDue = await item(m, 'Gửi hợp đồng đã ký', { task: 'in_review', taskDue: null, parsed: '2020-02-01' });
    const done = await item(m, 'Đã xong từ lâu', { task: 'done', taskDue: day(-9), parsed: '2020-01-05' });
    const cancelled = await item(m, 'Đã hủy', { task: 'cancelled', taskDue: day(-9) });
    const waitingLater = await item(m, 'Task dời hạn sang tuần sau', { task: 'waiting', taskDue: day(5), parsed: '2020-01-05' });
    const draft = await item(m, 'Mới là bản nháp', { stage: 'draft', parsed: '2020-01-10' });
    for (const who of ['rec', 'reader']) {
      const out = await query<ReminderOverdueItems>(who, { meetingId: m });
      expect(out.meetingId).toBe(m);
      expect(Object.fromEntries(out.items.map((i) => [i.itemId, i.dueOn]))).toEqual({ [late]: '2020-01-10', [todo]: vnDayOf(taskDue) });
      expect(out.items.map((i) => i.title).sort()).toEqual(['Chuyển khoản đợt hai', 'Gửi báo giá cho khách']);
    }
    for (const id of [noDate, future, done, cancelled, waitingLater, draft, noTaskDue]) {
      const out = await query<ReminderOverdueItems>('rec', { meetingId: m });
      expect(out.items.map((i) => i.itemId)).not.toContain(id);
    }
  });

  // #7503: a task the caller cannot read (a private project they are not part of) may be done, so no reminder is offered for its item; the reader who can read the task still gets it.
  it('leaves out an item whose task the caller cannot read, and keeps it for a caller who can', async () => {
    const m = await meeting(['reader']);
    const project = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án riêng của nhắc việc', 'private', $2, $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id;
    const taskId = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, 'Việc ẩn đã xong', 'human', 'system', 'done', $3)`, [orgId, taskId, day(-9)]);
    await sqlAdmin(`INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)`, [orgId, project, taskId, users.owner]);
    const hidden = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, 'Việc đã xong trong dự án riêng', 'Khách', 'tuần trước', '2020-01-10'::date, 'published', 'accepted', $4, false, 10)`,
      [orgId, hidden, m, taskId],
    );
    const visible = await item(m, 'Việc quá hạn thấy được', { task: 'todo', taskDue: day(-3) });
    for (const who of ['rec', 'reader']) {
      const out = await query<ReminderOverdueItems>(who, { meetingId: m });
      expect(out.items.map((i) => i.itemId), who).toEqual([visible]);
    }
  });

  it('answers only the people who read the meeting: a member who does not, a viewer and the system get nothing, and an expired meeting is gone', async () => {
    const m = await meeting(['reader']);
    await item(m, 'Việc quá hạn của khách', { parsed: '2020-01-10' });
    expect(await refuses(query('other', { meetingId: m }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(query('viewer', { meetingId: m }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.reminder.overdue_items', { meetingId: m }, { actor: { type: 'system', component: 'test' }, orgId }))).not.toBeNull();
    expect(await refuses(query('rec', { meetingId: randomUUID() }))).toBe('MEETING_NOT_FOUND');
    const gone = await meeting([], 'current_date - 1');
    await item(gone, 'Việc của họp đã hết hạn lưu', { parsed: '2020-01-10' });
    expect(await refuses(query('rec', { meetingId: gone }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(query('rec', { meetingId: m, extra: 1 }))).not.toBeNull();
  });

  // The access of the wording route (#6055 step 2): the same roles as the read of the items, checked before a ticket is taken or the model is asked; it reads nothing.
  it('lets the roles that read the items reach the wording route and refuses a viewer, the system and an extra key', async () => {
    const words = (who: string) => runtime.query('meetings.reminder.words_access', {}, { actor: asUser(who), orgId });
    expect(await words('rec')).toMatchObject({ ok: true });
    expect(await words('reader')).toMatchObject({ ok: true });
    expect(await refuses(words('viewer'))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.reminder.words_access', {}, { actor: { type: 'system', component: 'test' }, orgId }))).not.toBeNull();
    expect(await refuses(runtime.query('meetings.reminder.words_access', { meetingId: randomUUID() }, { actor: asUser('rec'), orgId }))).not.toBeNull();
  });

  // The route's whole answer (#7502): a viewer, a member without vy.use, the deployment switch off and a kill switch are refused or answered before a ticket is taken and before the model is asked.
  it('words the reminder only for a member Vy may serve: no vy.use, Vy off or a kill switch means no ticket and no model call', async () => {
    let asked = 0;
    const ai: MeetingReminderAi = {
      reader: { meetingReminderWords: async () => { asked += 1; return { kind: 'words', words: { greeting: 'Chào anh/chị, em nhắn nhắc nhẹ về công việc ạ.', closing: 'Anh/chị cho bên em biết khi nào xong nhé.' } }; } },
      // One ask a minute per member: a refused ask that took a ticket would turn the next one away as busy.
      budget: new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 100 }),
    };
    const word = (who: string) => meetingReminderWordsOf({ runtime, ai }, orgId, asUser(who), { late: 'week', language: 'vi' });
    const setUse = (allowed: boolean) => runtime.execute('kernel.member.permission.set', { userId: users.other, permission: 'vy.use', allowed }, { actor: asUser('owner'), orgId });
    await setUse(true);
    setSummaryEnabled(true);
    try {
      // A viewer is refused before anything else.
      expect(await refuses(word('viewer'))).toBe('FORBIDDEN');
      expect(asked).toBe(0);

      // A member whose vy.use was taken away is refused, and the refused ask took no ticket.
      await setUse(false);
      try {
        expect(await refuses(word('other'))).toBe('VY_NOT_ALLOWED');
        expect(asked).toBe(0);
      } finally {
        await setUse(true);
      }
      expect((await word('other')).ai).toBe('used');
      expect(asked).toBe(1);

      // The deployment switch off: no words and no call.
      setSummaryEnabled(false);
      expect(await word('rec')).toEqual({ ai: 'off', words: null });
      setSummaryEnabled(true);
      expect(asked).toBe(1);

      // A kill switch of the org: the answer names the budget state and the model is not asked.
      await sqlAdmin(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2)`, [orgId, users.owner]);
      try {
        expect(await word('rec')).toEqual({ ai: 'budget', words: null });
      } finally {
        await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1`, [orgId, users.owner]);
      }
      expect(asked).toBe(1);
      // With everything back, the member who never asked is served: nothing above took their ticket.
      expect((await word('rec')).ai).toBe('used');
      expect(asked).toBe(2);
    } finally {
      setSummaryEnabled(false);
    }
  });

  it('leaves an audit row that names the meeting and holds no item text, and writes nothing else', async () => {
    const m = await meeting(['reader']);
    await item(m, 'Nhắc khách Hưng Phát gửi bảng lương tháng 11', { parsed: '2020-01-10' });
    const before = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    await query('reader', { meetingId: m });
    const audit = await sqlAdmin<{ text: string }>(`SELECT audit_event::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.reminder.overdue_items' AND target_id = $2`, [orgId, m]);
    expect(audit.rows.length).toBeGreaterThanOrEqual(1);
    for (const row of audit.rows) expect(row.text).not.toContain('Hưng Phát');
    const after = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.action_item WHERE org_id = $1', [orgId]);
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });
});
