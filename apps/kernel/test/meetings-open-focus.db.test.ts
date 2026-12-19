// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab (#8899) on a real database with a fake model: the member's Vy is offered only the open rows the member reads (a meeting they do not read, a draft, a finished task show
// nothing; a private project's task day is used only for a member who can read the task, #8856), a row that holds a contact detail is never sent to the model, a pick that is not a row sent, repeats a row or has a
// reason the row's facts do not hold is dropped, and AI off, a spent budget, a failed call or no pick that holds up all give the code-built top five. Nothing of a row or a reason is stored (the run's result row holds
// counts only) or logged.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, OpenFocusModelError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { OpenFocusAnswer, OpenFocusAsk } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingOpenFocus, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { withoutFenceIds } from './meetings-prompt-text.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SentRow {
  n: number;
  title: string;
  state: 'overdue' | 'this_week' | 'later' | 'none';
  due: string | null;
  assigned: boolean;
}

suite('Vy picking what to do first on the Open actions tab (#8899)', () => {
  const dbName = `ludy_test_open_focus_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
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

  // What the model was given (the rows of each call), and everything a handler wrote to the console.
  let modelCalls = 0;
  let lastPrompt: { system: string; user: string } | null = null;
  let sent: SentRow[][] = [];
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastPrompt = null;
    sent = [];
    setSummaryEnabled(true);
  });
  const saying = (picks: (rows: SentRow[]) => unknown[]): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = { system: prompt.system, user: prompt.user };
      const data = JSON.parse(/<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}') as { rows: SentRow[] };
      sent.push(data.rows);
      return { text: JSON.stringify({ picks: picks(data.rows) }), usage: { inputTokens: 300, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model: saying((rows) => (rows[0] === undefined ? [] : [{ n: 1, reason: 'Việc cần làm sớm.' }])),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }),
    ...over,
  });
  const focus = (who: string, ask: OpenFocusAsk = {}, over: Partial<MeetingBriefDeps> = {}): Promise<OpenFocusAnswer> => runMeetingOpenFocus(deps(over), orgId, asUser(who), ask);
  const resultRows = async () =>
    (await sqlAdmin<{ status: string; body: string | null; error_code: string | null }>(`SELECT status, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.open_focus' ORDER BY created_at`, [orgId])).rows;

  async function seedMeeting(recorder: string, startMinutes: number, opts: { readers?: string[]; visibility?: 'attendees' | 'org'; title?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, $7, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users[recorder], iso(startMinutes), iso(startMinutes + 60), opts.title ?? 'Họp dự án', opts.visibility ?? 'org'],
    );
    for (const who of opts.readers ?? []) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }

  async function addItem(
    meetingId: string,
    title: string,
    opts: { stage?: 'draft' | 'published'; who?: string; whenDrafted?: string; whenDaysOffset?: number | null; taskStatus?: string; taskDueDaysOffset?: number | null; privateProjectId?: string; flags?: string[] } = {},
  ): Promise<string> {
    const id = randomUUID();
    let taskId: string | null = null;
    if (opts.taskStatus !== undefined) {
      taskId = randomUUID();
      const dueExpr = opts.taskDueDaysOffset !== undefined && opts.taskDueDaysOffset !== null ? `now() + (${opts.taskDueDaysOffset}::int * interval '1 day')` : 'NULL';
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status, due) VALUES ($1, $2, $3, 'human', 'system', $4, ${dueExpr})`, [orgId, taskId, title, opts.taskStatus]);
      if (opts.privateProjectId) await sqlAdmin('INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)', [orgId, opts.privateProjectId, taskId, users.owner]);
    }
    const whenExpr = opts.whenDaysOffset !== undefined && opts.whenDaysOffset !== null ? `(now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + ${opts.whenDaysOffset}` : 'NULL';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, ${whenExpr}, $7, $8, $9, false, 15, $10::jsonb)`,
      [orgId, id, meetingId, title, opts.who ?? '', opts.whenDrafted ?? '', opts.stage ?? 'published', taskId === null ? 'suggested' : 'accepted', taskId, JSON.stringify(opts.flags ?? [])],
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, readAuditKey: Buffer.alloc(32, 7) }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'rec', 'lan', 'nam', 'nobody']) users[key] = await upsertIdentity(db, { issuer: 'open-focus', subject: key, email: `${key}@open-focus.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Việc Ưu Tiên')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`, [orgId, users.rec, users.lan, users.nam, users.nobody]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.task WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_projects.project WHERE org_id = $1', [orgId]);
  });

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers Vy only the open rows the member reads, and a private project\'s task day only to a member who can read the task (#8856)', async () => {
    const projectPrivate = (await exec<{ projectId: string }>('owner', 'projects.project.create', { name: 'Dự án kín', visibility: 'private', memberUserIds: [] })).projectId;
    const mShared = await seedMeeting('rec', -200, { title: 'Họp triển khai' });
    const mSecret = await seedMeeting('rec', -150, { visibility: 'attendees', readers: ['lan'], title: 'Họp kín ban lãnh đạo' });
    const mPrivate = await seedMeeting('rec', -100, { title: 'Họp có việc trong dự án kín' });
    await addItem(mShared, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    await addItem(mShared, 'Soạn hợp đồng mẫu');
    await addItem(mShared, 'Một việc nháp chưa công bố', { stage: 'draft' });
    await addItem(mShared, 'Việc đã hoàn thành', { taskStatus: 'done' });
    await addItem(mSecret, 'Việc mật chỉ Lan đọc', { whenDaysOffset: -2 });
    // Spoken three days ago (late), but the task of the private project is due five days ahead.
    const idPrivate = await addItem(mPrivate, 'Việc trong dự án kín', { whenDaysOffset: -3, taskStatus: 'todo', taskDueDaysOffset: 5, privateProjectId: projectPrivate });
    const spoken = (await sqlAdmin<{ d: string }>('SELECT when_parsed::text AS d FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2', [orgId, idPrivate])).rows[0]!.d;
    const taskDue = (
      await sqlAdmin<{ d: string }>(`SELECT (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS d FROM ludy_meetings.action_item a JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id WHERE a.org_id = $1 AND a.id = $2`, [orgId, idPrivate])
    ).rows[0]!.d;
    expect(spoken).not.toBe(taskDue);

    // `nam` reads neither the attendees-only meeting nor the private project's task: the row shows the day spoken in the meeting and is overdue by it.
    await focus('nam');
    expect(modelCalls).toBe(1);
    const forNam = sent[0] as SentRow[];
    expect(forNam.map((r) => r.title).sort()).toEqual(['Gửi báo giá bản cuối', 'Soạn hợp đồng mẫu', 'Việc trong dự án kín']);
    expect(forNam.find((r) => r.title === 'Việc trong dự án kín')).toMatchObject({ state: 'overdue', due: spoken });
    expect(JSON.stringify(forNam)).not.toContain(taskDue);
    const given = (lastPrompt as unknown as { user: string }).user;
    for (const secret of ['mật', 'nháp', 'hoàn thành', 'Họp kín', ...Object.values(users), '@open-focus.test']) expect(given, secret).not.toContain(secret);
    // The model is given the four fields of a row and nothing else: no meeting, owner or due text.
    for (const row of forNam) expect(Object.keys(row).sort()).toEqual(['assigned', 'due', 'n', 'state', 'title']);
    expect(forNam.map((r) => r.n)).toEqual([1, 2, 3]);

    // The owner reads the task: its own day wins (five days ahead), so the row is due this week and not overdue.
    sent = [];
    await focus('owner');
    expect((sent[0] as SentRow[]).find((r) => r.title === 'Việc trong dự án kín')).toMatchObject({ state: 'this_week', due: taskDue });

    // `lan` reads the attendees-only meeting too.
    sent = [];
    await focus('lan');
    expect((sent[0] as SentRow[]).map((r) => r.title)).toContain('Việc mật chỉ Lan đọc');

    // A list with no row (a search that matches no item) has nothing to pick: no run and no call.
    const runs = (await resultRows()).length;
    modelCalls = 0;
    expect(await focus('nobody', { q: 'khongcoviecnaonhuthe' })).toEqual({ by: 'rules', why: null, picks: [], rows: 0, offered: 0, more: false, dropped: 0 });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('never sends a row that holds a contact detail to the model, and still lists it in the code order', async () => {
    const m = await seedMeeting('rec', -100, { title: 'Họp có việc chứa liên lạc' });
    const idFlag = await addItem(m, 'Gọi khách hàng theo số 0901234567', { whenDaysOffset: -10, flags: ['contact_in_title'] });
    // No stored flag, but the title holds an address: the rule is applied again, as the other readers of an item do.
    const idMail = await addItem(m, 'Gửi báo giá cho khach@example.com', { whenDaysOffset: -9 });
    const idWho = await addItem(m, 'Chốt lịch giao hàng', { whenDaysOffset: -8, who: 'Lan 0901234567' });
    const idWhen = await addItem(m, 'Chốt lịch nghiệm thu', { whenDaysOffset: -7, whenDrafted: 'xem https://example.test/han' });
    // A number split by a no-break space, a narrow no-break space or a zero-width space looks clean as stored but reads as a phone number once flattened for the model (copy and paste from Word or Zalo).
    const idNbsp = await addItem(m, 'Gọi khách theo số 0901\u00A0234\u00A0567', { whenDaysOffset: -6 });
    await addItem(m, 'Gọi anh Tư theo số 0912\u202F345\u202F678', { whenDaysOffset: -5 });
    await addItem(m, 'Nhắn số 0901\u200B234567 giúp', { whenDaysOffset: -4 });
    const idClean = await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -1 });

    const out = await focus('nam', {}, { model: saying(() => [{ n: 1, reason: 'Quá hạn, chưa giao cho ai.' }]) });
    expect(modelCalls).toBe(1);
    expect((sent[0] as SentRow[]).map((r) => r.title)).toEqual(['Gửi báo giá bản cuối']);
    const given = withoutFenceIds((lastPrompt as unknown as { user: string }).user);
    for (const secret of ['0901234567', 'khach@example.com', 'example.test', 'Gọi khách', 'Chốt lịch', '0901', '0912', '234', '345', 'Gọi anh', 'Nhắn số']) expect(given, secret).not.toContain(secret);
    expect(out).toMatchObject({ by: 'vy', why: null, rows: 8, offered: 1, more: false, dropped: 0 });
    expect(out.picks.map((p) => [p.id, p.reason])).toEqual([[idClean, 'Quá hạn, chưa giao cho ai.']]);

    // With AI off the code order shows every row, the ones with a contact detail too: nothing goes to the model, and the person who reads the tab reads them there anyway.
    setSummaryEnabled(false);
    modelCalls = 0;
    const off = await focus('nam');
    expect(modelCalls).toBe(0);
    expect(off).toMatchObject({ by: 'rules', why: 'off', rows: 8, offered: 1 });
    expect(off.picks.map((p) => p.id)).toEqual([idFlag, idMail, idWho, idWhen, idNbsp]);
    for (const pick of off.picks) expect(pick.reason).toBeNull();
  });

  it('asks nothing when every row holds a contact detail', async () => {
    const m = await seedMeeting('rec', -100);
    const id = await addItem(m, 'Gọi 0901234567', { whenDaysOffset: -2, flags: ['contact_in_title'] });
    const runs = (await resultRows()).length;
    const out = await focus('nam');
    expect(modelCalls).toBe(0);
    expect(out).toMatchObject({ by: 'rules', why: null, rows: 1, offered: 0 });
    expect(out.picks.map((p) => p.id)).toEqual([id]);
    expect((await resultRows()).length).toBe(runs);
  });

  it('keeps the picks that hold up, drops an invented row, a repeat and a reason the row does not hold, and stores counts only', async () => {
    const m = await seedMeeting('rec', -100, { title: 'Họp chốt báo giá' });
    const idOverdue = await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    await addItem(m, 'Soạn hợp đồng mẫu');
    const model = saying(() => [
      { n: 1, reason: 'Quá hạn, chưa giao cho ai.' },
      { n: 99, reason: 'Quá hạn.' },
      { n: 2, reason: 'Quá hạn.' },
      { n: 1, reason: 'Chưa giao cho ai.' },
      { n: 2, reason: 'Hạn 2026-01-01.' },
    ]);
    const before = (await resultRows()).length;
    const out = await focus('nam', {}, { model });
    expect(out).toMatchObject({ by: 'vy', why: null, rows: 2, offered: 2, more: false, dropped: 4 });
    expect(out.picks).toHaveLength(1);
    expect(out.picks[0]).toMatchObject({ id: idOverdue, meetingTitle: 'Họp chốt báo giá', title: 'Gửi báo giá bản cuối', overdue: true, assigned: false, reason: 'Quá hạn, chưa giao cho ai.' });
    const rows = (await resultRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ready');
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, rows: 2, offered: 2, picks: 1, dropped: 4 });
    expect(JSON.stringify(rows)).not.toMatch(/báo giá|hợp đồng|Quá hạn|Họp chốt/u);
    expect(logged.join('\n')).not.toMatch(/báo giá|hợp đồng|Quá hạn|Họp chốt/u);
  });

  it('applies the tab\'s filters to the rows Vy is given', async () => {
    const m = await seedMeeting('rec', -100);
    await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    await addItem(m, 'Soạn hợp đồng mẫu');
    await focus('nam', { overdueOnly: true });
    expect((sent[0] as SentRow[]).map((r) => r.title)).toEqual(['Gửi báo giá bản cuối']);
    sent = [];
    await focus('nam', { q: 'hợp đồng' });
    expect((sent[0] as SentRow[]).map((r) => r.title)).toEqual(['Soạn hợp đồng mẫu']);
  });

  it('reads only the first 50 rows of the list and says there are more', async () => {
    const m = await seedMeeting('rec', -100);
    for (let i = 0; i < 55; i += 1) await addItem(m, `Việc số ${String(i + 1).padStart(2, '0')}`, { whenDaysOffset: -60 + i });
    const out = await focus('nam');
    expect((sent[0] as SentRow[]).length).toBe(50);
    expect(out).toMatchObject({ rows: 50, offered: 50, more: true });
    // The list's own order is the numbering: the longest overdue first.
    expect((sent[0] as SentRow[])[0]?.title).toBe('Việc số 01');
  });

  it('gives the code-built top five when no pick holds up, and names the reason when the call fails', async () => {
    const m = await seedMeeting('rec', -100);
    const idLate = await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    const idSoon = await addItem(m, 'Chốt lịch giao hàng', { whenDaysOffset: 2 });
    const idNone = await addItem(m, 'Soạn hợp đồng mẫu');
    const order = [idLate, idSoon, idNone];
    const before = (await resultRows()).length;

    // Every pick is dropped (an invented row, a day the row does not hold): the code order stands, and the run's counts say so.
    const unusable = await focus('nam', {}, { model: saying(() => [{ n: 9, reason: 'Quá hạn.' }, { n: 1, reason: 'Quá hạn từ 2026-01-01.' }]) });
    expect(unusable).toMatchObject({ by: 'rules', why: 'unusable', dropped: 2, rows: 3, offered: 3 });
    expect(unusable.picks.map((p) => p.id)).toEqual(order);

    const throwing = (error: Error): ModelPort => ({ generate: async () => { throw error; } });
    expect(await focus('nam', {}, { model: throwing(new OpenFocusModelError('timeout')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await focus('nam', {}, { model: throwing(new Error('provider said Gửi báo giá')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await focus('nam', {}, { model: { generate: async () => ({ text: 'Việc đầu tiên là báo giá.', usage: { inputTokens: 1, outputTokens: 1 } }) } })).toMatchObject({ by: 'rules', why: 'failed' });
    const spent = await focus('nam', {}, { model: throwing(new AiBudgetExhaustedError('org', null)) });
    expect(spent).toMatchObject({ by: 'rules', why: 'budget' });
    expect(spent.picks.map((p) => p.id)).toEqual(order);

    const rows = (await resultRows()).slice(before);
    expect(rows.map((r) => [r.status, r.error_code])).toEqual([
      ['ready', null],
      ['failed', 'OPEN_FOCUS_TIMEOUT'],
      ['failed', 'OPEN_FOCUS_FAILED'],
      ['failed', 'OPEN_FOCUS_UNPARSABLE'],
      ['failed', 'AI_BUDGET_EXHAUSTED'],
    ]);
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, rows: 3, offered: 3, picks: 0, dropped: 2 });
    expect(logged.join('\n')).not.toMatch(/Gửi báo giá|Chốt lịch|Soạn hợp đồng/u);
  });

  it('works with AI off: the code order is shown with no run and no call, whatever switch is off', async () => {
    const m = await seedMeeting('rec', -100);
    const idLate = await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    await addItem(m, 'Soạn hợp đồng mẫu');
    const runs = (await resultRows()).length;
    setSummaryEnabled(false);
    expect(await focus('nam')).toMatchObject({ by: 'rules', why: 'off', rows: 2 });
    setSummaryEnabled(true);
    const noModel = await focus('nam', {}, { model: null });
    expect(noModel).toMatchObject({ by: 'rules', why: 'off', rows: 2 });
    expect(noModel.picks[0]?.id).toBe(idLate);
    const noMeter = await focus('nam', {}, { meter: () => null });
    expect(noMeter).toMatchObject({ by: 'rules', why: 'off' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('shows the code order when Vy is busy', async () => {
    const m = await seedMeeting('rec', -100);
    await addItem(m, 'Gửi báo giá bản cuối', { whenDaysOffset: -3 });
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 200 });
    const first = await focus('nam', {}, { budget });
    expect(first.by).toBe('vy');
    const second = await focus('nam', {}, { budget });
    expect(second).toMatchObject({ by: 'rules', why: 'busy', rows: 1 });
    expect(modelCalls).toBe(1);
  });
});
