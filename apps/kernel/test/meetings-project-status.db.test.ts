// SPDX-License-Identifier: AGPL-3.0-only
// "Tiến độ dự án qua các cuộc họp" (#9051) on a real database with a fake model: the member's Vy is offered only the published sentences (each with its kind) of the meetings linked to one project, in the last 30 days, that the
// member reads (a draft, a meeting linked to another project, a meeting the member does not read, a meeting 40 days old and a project the member cannot open show nothing), a fact that holds a contact detail is never sent to the
// model, a point that cites nothing, writes a figure the cited facts do not hold, a count or a name, or puts a non-decision in "decided" is dropped, the meetings behind a point are counted by code from its citations, what is still
// open is code's, and AI off, a spent budget, a failed call or no point that holds up all give the code-only timeline of decisions. Nothing of a fact or a point is stored (the run's result row holds counts only) or logged.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, ProjectStatusModelError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zProjectStatusAnswer, type ProjectStatusAnswer } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { projectStatusStatusOf, runMeetingProjectStatus, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { withoutFenceIds } from './meetings-prompt-text.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SentFact {
  n: number;
  kind: string;
  meeting: number;
  date: string;
  text: string;
}

suite('Vy writing the status of a project from its meetings (#9051)', () => {
  const dbName = `ludy_test_project_status_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  // The project the meetings are linked to, one of the same org the member cannot open (private), and one more the meetings are not linked to.
  let project = '';
  let otherProject = '';
  let privateProject = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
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
  const DAY = 24 * 60;

  // What the model was given (the facts of each call), and everything a handler wrote to the console.
  let modelCalls = 0;
  let lastPrompt: { system: string; user: string } | null = null;
  let sent: SentFact[][] = [];
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastPrompt = null;
    sent = [];
    setSummaryEnabled(true);
  });
  const saying = (points: (facts: SentFact[]) => { decided?: unknown[]; risks?: unknown[] }): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = { system: prompt.system, user: prompt.user };
      const data = JSON.parse(/<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}') as { facts: SentFact[] };
      sent.push(data.facts);
      return { text: JSON.stringify(points(data.facts)), usage: { inputTokens: 300, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model: saying((facts) => (facts[0] === undefined ? {} : { risks: [{ text: 'Nhà cung cấp báo trễ vật liệu.', cites: [facts.findIndex((f) => f.text.includes('báo trễ')) + 1 || 1] }] })),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }),
    ...over,
  });
  const status = (who: string, over: Partial<MeetingBriefDeps> = {}, projectId: string = project): Promise<ProjectStatusAnswer> => runMeetingProjectStatus(deps(over), orgId, asUser(who), { projectId });
  const resultRows = async () =>
    (await sqlAdmin<{ status: string; body: string | null; error_code: string | null }>(`SELECT status, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.project_status' ORDER BY created_at`, [orgId])).rows;

  async function seedMeeting(recorder: string, startMinutes: number, opts: { readers?: string[]; visibility?: 'attendees' | 'org'; title?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, $7, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users[recorder], iso(startMinutes), iso(startMinutes + 60), opts.title ?? 'Họp khách', opts.visibility ?? 'org'],
    );
    for (const who of opts.readers ?? []) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  // A meeting of the project: linked to it (or to `link`) and with a published result.
  async function projectMeeting(startMinutes: number, title: string, result: { summary?: string; decisions?: string[]; items?: string[] }, opts: { readers?: string[]; visibility?: 'attendees' | 'org'; link?: string | null } = {}): Promise<string> {
    const id = await seedMeeting('rec', startMinutes, { title, ...(opts.readers ? { readers: opts.readers } : {}), ...(opts.visibility ? { visibility: opts.visibility } : {}) });
    // The summary column cannot be empty: a heading line alone holds no sentence, so it adds no fact.
    if (opts.link !== null) await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, project_id, created_by) VALUES ($1, $2, $3, $4)`, [orgId, id, opts.link ?? project, users.rec]);
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, $4::jsonb, 'manual', 'published')`, [orgId, id, result.summary ?? '## Tóm tắt', JSON.stringify(result.decisions ?? [])]);
    for (const title of result.items ?? []) await addItem(id, title);
    return id;
  }
  async function addItem(meetingId: string, title: string, stage: 'draft' | 'published' = 'published', flags: string[] = []): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
       VALUES ($1, $2, $3, $4, '', NULL, '', NULL, $5, 'suggested', NULL, false, 15, $6::jsonb)`,
      [orgId, randomUUID(), meetingId, title, stage, JSON.stringify(flags)],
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, readAuditKey: Buffer.alloc(32, 7) }).register({
      commands: [...kernelCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...projectsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'rec', 'lan', 'nam', 'nobody', 'view']) users[key] = await upsertIdentity(db, { issuer: 'project-status', subject: key, email: `${key}@project-status.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tiếng Nói Khách')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`, [orgId, users.rec, users.lan, users.nam, users.nobody, users.view]);
    const create = async (who: string, name: string, visibility: 'org' | 'private') =>
      (await runtime.execute<{ projectId: string }>('projects.project.create', { name, visibility }, { actor: asUser(who), orgId, idempotencyKey: randomUUID() })).projectId;
    project = await create('nam', 'Dự án Alpha', 'org');
    otherProject = await create('nam', 'Dự án Beta', 'org');
    // A private project of `lan`: `nam` is not in it and cannot open it.
    privateProject = await create('lan', 'Dự án riêng', 'private');
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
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

  it('offers Vy only the published sentences of the meetings of the project in the last 30 days that the member reads, each with its kind', async () => {
    await projectMeeting(-100, 'Họp Alpha một', { summary: 'Nhà cung cấp báo trễ vật liệu.\n- Khách hỏi về tiến độ', decisions: ['Chốt gói A giá 120.000.000 đồng'], items: ['Gửi báo giá mới'] });
    await projectMeeting(-200, 'Họp Alpha hai', { summary: 'Đội thiết kế xong bản đầu.' });
    // Not of this project (no link, another project), a draft result only, a meeting the member does not read, and a meeting 40 days old.
    await projectMeeting(-300, 'Họp nội bộ không gắn dự án', { summary: 'Nội bộ bàn về lương thưởng.' }, { link: null });
    await projectMeeting(-310, 'Họp Beta', { summary: 'Dự án Beta bàn về chi phí mật.' }, { link: otherProject });
    const draftOnly = await projectMeeting(-400, 'Họp Alpha chỉ có bản nháp', { summary: 'Bản nháp chưa công bố.' });
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`, [orgId, draftOnly]);
    await projectMeeting(-500, 'Họp kín Alpha', { summary: 'Họp kín bàn về thưởng riêng.' }, { visibility: 'attendees', readers: ['lan'] });
    await projectMeeting(-40 * DAY, 'Họp Alpha cũ', { summary: 'Chuyện cũ từ lâu.' });

    const out = await status('nam');
    expect(modelCalls).toBe(1);
    const forNam = sent[0] as SentFact[];
    // Numbered from 1 in rounds over the meetings, newest first: the first fact of each, then the second of each. A meeting's own facts are its decisions, then its summary lines (a bullet is taken off), then its
    // action item titles.
    // The meeting is given as a number counting from 1 in the order read (newest first), never as its title.
    expect(forNam.map((f) => [f.n, f.kind, f.meeting, f.text])).toEqual([
      [1, 'decision', 1, 'Chốt gói A giá 120.000.000 đồng'],
      [2, 'summary', 2, 'Đội thiết kế xong bản đầu.'],
      [3, 'summary', 1, 'Nhà cung cấp báo trễ vật liệu.'],
      [4, 'summary', 1, 'Khách hỏi về tiến độ'],
      [5, 'item', 1, 'Gửi báo giá mới'],
    ]);
    for (const fact of forNam) expect(Object.keys(fact).sort()).toEqual(['date', 'kind', 'meeting', 'n', 'text']);
    const given = (lastPrompt as unknown as { user: string }).user;
    for (const secret of ['nội bộ', 'lương thưởng', 'nháp', 'chi phí mật', 'Họp kín', 'thưởng riêng', 'từ lâu', ...Object.values(users), '@project-status.test']) expect(given, secret).not.toContain(secret);
    // Neither a meeting's title nor the name of the project goes to the model.
    for (const name of ['Họp Alpha', 'Dự án Alpha']) expect(given, name).not.toContain(name);
    // What is still open is code's: the published item no one has finished, per meeting.
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 2, facts: 5, offered: 5, cut: false, dropped: 0, timeline: [] });
    expect(out.open.map((r) => [r.title, r.texts, r.more])).toEqual([['Họp Alpha một', ['Gửi báo giá mới'], 0]]);

    // `lan` reads the attendees-only meeting of the project too.
    sent = [];
    await status('lan');
    expect((sent[0] as SentFact[]).map((f) => f.text)).toContain('Họp kín bàn về thưởng riêng.');
  });

  it('never sends a fact or a meeting title that holds a contact detail to the model, and never shows one', async () => {
    await projectMeeting(
      -100,
      'Họp Alpha 0901 234 567',
      {
        summary: 'Nhà cung cấp báo trễ vật liệu.\nGọi khách theo số 0901234567\nXem https://example.test/tien-do\nNhắn số 0901​234567 giúp',
        decisions: ['Gửi báo giá cho khach@example.com', 'Gọi 0901 234 567 để chốt', 'Giữ lịch ra mắt'],
        items: ['Gọi 0987 654 321 chốt hợp đồng', 'Soạn hợp đồng'],
      },
    );
    const out = await status('nam');
    expect(modelCalls).toBe(1);
    const facts = sent[0] as SentFact[];
    expect(facts.map((f) => f.text)).toEqual(['Giữ lịch ra mắt', 'Nhà cung cấp báo trễ vật liệu.', 'Soạn hợp đồng']);
    // The title of the meeting holds a phone number: no title is given, only the number of the meeting.
    for (const fact of facts) expect(fact.meeting).toBe(1);
    const given = withoutFenceIds((lastPrompt as unknown as { user: string }).user);
    for (const secret of ['0901', '234', 'khach@example.com', 'example.test', 'Gọi khách', 'Nhắn số', '0987']) expect(given, secret).not.toContain(secret);
    // The still-open block shows no item that holds a contact detail either, and counts it among the ones not shown.
    expect(out.open.map((r) => [r.texts, r.more])).toEqual([[['Soạn hợp đồng'], 1]]);
    expect(JSON.stringify(out)).not.toMatch(/0987|khach@example/u);
  });

  it('asks nothing when no meeting of the project is in the window, for a project the member cannot open, and when every fact holds a contact detail', async () => {
    const runs = (await resultRows()).length;
    const none = { by: 'rules', why: null, decided: [], risks: [], open: [], timeline: [], meetings: 0, facts: 0, offered: 0, cut: false, dropped: 0 };
    expect(await status('nam')).toEqual(none);
    // A private project the member is not in: the same answer as a project with no meeting, so nothing says whether it exists, even when it has a meeting.
    await projectMeeting(-100, 'Họp riêng', { summary: 'Chuyện riêng của dự án kín.' }, { link: privateProject });
    expect(await status('nam', {}, privateProject)).toEqual(none);
    expect(await status('lan', {}, privateProject)).toMatchObject({ meetings: 1 });
    sent = [];
    modelCalls = 0;
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await projectMeeting(-100, 'Họp Alpha', { summary: 'Gọi khách theo số 0901234567', decisions: ['Gửi cho khach@example.com'] });
    const out = await status('nam');
    expect(out).toMatchObject({ by: 'rules', why: null, decided: [], risks: [], meetings: 1, offered: 0, timeline: [] });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs + 1);
  });

  it('counts the meetings behind a point from its citations, drops what holds no citation, a figure the facts do not hold, a count or a non-decision in "decided", and stores counts only', async () => {
    await projectMeeting(-100, 'Họp Alpha một', { summary: 'Nhà cung cấp báo trễ vật liệu.', decisions: ['Giữ lịch ra mắt vào thứ sáu'] });
    await projectMeeting(-200, 'Họp Alpha hai', { summary: 'Đội thiết kế xong bản đầu.', decisions: ['Chốt gói A giá 120.000.000 đồng'] });
    const before = (await resultRows()).length;
    const model = saying(() => ({
      // The facts are numbered in rounds: 1 and 2 are the decisions of the two meetings, 3 and 4 their summary lines.
      decided: [
        { text: 'Dự án đã chốt gói A giá 120.000.000 đồng và giữ lịch ra mắt vào thứ sáu.', cites: [1, 2] },
        { text: 'Đội thiết kế xong bản đầu.', cites: [4] },
        { text: 'Đã chốt gói A giá 150.000.000 đồng.', cites: [2] },
        { text: 'Hai dự án cùng giữ lịch.', cites: [1] },
        { text: 'Đã chốt.', cites: [99] },
      ],
      risks: [{ text: 'Nhà cung cấp báo trễ vật liệu nên có thể chậm tiến độ.', cites: [3] }, { text: 'Có thể chậm.' }],
    }));
    const out = await status('nam', { model });
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 2, facts: 4, offered: 4, cut: false, dropped: 5, timeline: [] });
    expect(out.decided.map((p) => [p.text, p.count, p.meetings.map((m) => m.title)])).toEqual([
      ['Dự án đã chốt gói A giá 120.000.000 đồng và giữ lịch ra mắt vào thứ sáu.', 2, ['Họp Alpha một', 'Họp Alpha hai']],
    ]);
    expect(out.risks.map((p) => [p.text, p.count])).toEqual([['Nhà cung cấp báo trễ vật liệu nên có thể chậm tiến độ.', 1]]);
    const rows = (await resultRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ready');
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, meetings: 2, offered: 4, decided: 1, risks: 1, dropped: 5 });
    expect(JSON.stringify(rows)).not.toMatch(/chốt|thiết kế|Họp Alpha|báo trễ/u);
    expect(logged.join('\n')).not.toMatch(/chốt|thiết kế|Họp Alpha|báo trễ/u);
  });

  it('gives the code-only timeline of decisions when no point holds up, and names the reason when the call fails', async () => {
    const idA = await projectMeeting(-100, 'Họp Alpha một', { summary: 'Nhà cung cấp báo trễ vật liệu.', decisions: ['Giữ lịch ra mắt vào thứ sáu', 'Chốt gói A'] });
    await projectMeeting(-200, 'Họp Alpha hai', { summary: 'Chỉ có tóm tắt, không có quyết định.' });
    const idC = await projectMeeting(-300, 'Họp Alpha ba', { decisions: ['Giảm giá cho khách C'] });
    const before = (await resultRows()).length;
    const timeline = (out: ProjectStatusAnswer) => out.timeline.map((r) => [r.meetingId, r.texts]);
    const expected = [
      [idA, ['Giữ lịch ra mắt vào thứ sáu', 'Chốt gói A']],
      [idC, ['Giảm giá cho khách C']],
    ];

    // Every point is dropped (a citation to nothing, a figure no fact holds): the code-only timeline stands, and the run's counts say so.
    const unusable = await status('nam', { model: saying(() => ({ decided: [{ text: 'Đã chốt gói A.', cites: [99] }], risks: [{ text: 'Có khoản 150.000.000 đồng.', cites: [1] }] })) });
    expect(unusable).toMatchObject({ by: 'rules', why: 'unusable', decided: [], risks: [], dropped: 2, meetings: 3 });
    expect(timeline(unusable)).toEqual(expected);

    const throwing = (error: Error): ModelPort => ({ generate: async () => { throw error; } });
    expect(await status('nam', { model: throwing(new ProjectStatusModelError('timeout')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await status('nam', { model: throwing(new Error('provider said Giữ lịch ra mắt')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await status('nam', { model: { generate: async () => ({ text: 'Dự án đang chậm.', usage: { inputTokens: 1, outputTokens: 1 } }) } })).toMatchObject({ by: 'rules', why: 'failed' });
    const spent = await status('nam', { model: throwing(new AiBudgetExhaustedError('org', null)) });
    expect(spent).toMatchObject({ by: 'rules', why: 'budget' });
    expect(timeline(spent)).toEqual(expected);

    const rows = (await resultRows()).slice(before);
    expect(rows.map((r) => [r.status, r.error_code])).toEqual([
      ['ready', null],
      ['failed', 'PROJECT_STATUS_TIMEOUT'],
      ['failed', 'PROJECT_STATUS_FAILED'],
      ['failed', 'PROJECT_STATUS_UNPARSABLE'],
      ['failed', 'AI_BUDGET_EXHAUSTED'],
    ]);
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, meetings: 3, offered: 5, decided: 0, risks: 0, dropped: 2 });
    expect(logged.join('\n')).not.toMatch(/Giữ lịch|Chốt gói|Giảm giá|Họp Alpha/u);
  });

  it('works with AI off: the code-only timeline is shown with no run and no call, whatever switch is off', async () => {
    const id = await projectMeeting(-100, 'Họp Alpha', { decisions: ['Giữ lịch ra mắt'], items: ['Gửi báo giá'] });
    const runs = (await resultRows()).length;
    setSummaryEnabled(false);
    const off = await status('nam');
    expect(off).toMatchObject({ by: 'rules', why: 'off', decided: [], risks: [], meetings: 1, offered: 2 });
    expect(off.timeline.map((r) => [r.meetingId, r.title, r.texts])).toEqual([[id, 'Họp Alpha', ['Giữ lịch ra mắt']]]);
    expect(off.open.map((r) => r.texts)).toEqual([['Gửi báo giá']]);
    setSummaryEnabled(true);
    expect(await status('nam', { model: null })).toMatchObject({ by: 'rules', why: 'off' });
    expect(await status('nam', { meter: () => null })).toMatchObject({ by: 'rules', why: 'off' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('takes the rate-limit ticket before the audited read: a click over the limit reads nothing and answers PROJECT_STATUS_BUSY', async () => {
    await projectMeeting(-100, 'Họp Alpha', { summary: 'Nhà cung cấp báo trễ vật liệu.', decisions: ['Giữ lịch ra mắt'] });
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 200 });
    const first = await status('nam', { budget });
    expect(first.by).toBe('vy');
    // The runtime cannot be spied on (it is not extensible): a thin wrapper records the names of the queries it is asked.
    const asked: string[] = [];
    const watched = new Proxy(runtime, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key);
        if (key === 'query' && typeof value === 'function') return (name: string, ...rest: unknown[]) => (asked.push(name), (value as (...args: unknown[]) => unknown).call(target, name, ...rest));
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await expect(status('nam', { budget, runtime: watched })).rejects.toMatchObject({ code: 'PROJECT_STATUS_BUSY', status: 429 });
    // Nothing was read: not the facts (an audited read), not even the status.
    expect(asked).toEqual([]);
    expect(modelCalls).toBe(1);
    // The ticket is given back after a run: another member is not held up by it.
    expect((await status('rec', { budget })).meetings).toBe(1);
  });

  it('shows the expected cost on the card only when Vy may be asked now, and refuses a viewer', async () => {
    const price = { inputPerMTok: '3', outputPerMTok: '15' };
    const on = await projectStatusStatusOf({ runtime, price, model: saying(() => ({})), meter: () => meter }, orgId, asUser('nam'));
    expect(on).toMatchObject({ enabled: true, reason: null, estimate: { inputTokens: 3000, outputTokens: 450 } });
    expect(on.estimate?.cost).toMatch(/^\d+(?:\.\d+)?$/u);
    const unpriced = await projectStatusStatusOf({ runtime, model: saying(() => ({})), meter: () => meter }, orgId, asUser('nam'));
    expect(unpriced.estimate).toEqual({ inputTokens: 3000, outputTokens: 450, cost: null });
    expect(await projectStatusStatusOf({ runtime, model: null, meter: () => meter }, orgId, asUser('nam'))).toEqual({ enabled: false, reason: 'off', estimate: null });
    setSummaryEnabled(false);
    expect(await projectStatusStatusOf({ runtime, price, model: saying(() => ({})), meter: () => meter }, orgId, asUser('nam'))).toMatchObject({ enabled: false, reason: 'off', estimate: null });
    setSummaryEnabled(true);
    await expect(projectStatusStatusOf({ runtime, price, model: saying(() => ({})), meter: () => meter }, orgId, asUser('view'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('never gives the model a phone number or an address that two or three neighbouring lines make together, nor an action item flagged contact_in_title', async () => {
    const id = await projectMeeting(-100, 'Họp Alpha', { summary: 'Giá chưa chốt.\nSĐT: 090\n1234567\nGiao hàng trễ.\nLiên hệ lan@\nexample.com\nChốt gói A.\nMáy chủ 10.0.0.1 báo lỗi.', decisions: ['Giữ lịch ra mắt'], items: ['Soạn hợp đồng'] });
    // Flagged when the item was written, whatever its title says now.
    await addItem(id, 'Soạn báo giá cho khách', 'published', ['contact_in_title']);
    const out = await status('nam');
    const facts = sent[0] as SentFact[];
    // A bare address ("10.0.0.1") is no fact for the model either.
    // The shared rule is deliberately careful: the line right before a cut number is held with it ("Giá chưa chốt." next to "1234567" reads as a number after a sentence), and a line that is only an address is kept out.
    expect(facts.map((f) => f.text)).toEqual(['Giữ lịch ra mắt', 'Giao hàng trễ.', 'Chốt gói A.', 'Soạn hợp đồng']);
    const given = withoutFenceIds((lastPrompt as unknown as { user: string }).user);
    for (const secret of ['090', '1234567', 'lan@', 'example.com', '10.0.0.1', 'Soạn báo giá']) expect(given, secret).not.toContain(secret);
    // The flagged item is not in the open block either, and is counted among the ones not shown.
    expect(out.open.map((r) => [r.texts, r.more])).toEqual([[['Soạn hợp đồng'], 1]]);
  });

  it('keeps a row for a meeting whose only open item is kept out for a contact detail: the card must not say nothing is open (#9072)', async () => {
    // The default summary is a heading line alone, so the meeting has no fact; its one action item carries a phone number and is flagged contact_in_title, so it is neither given nor shown, only counted.
    const id = await projectMeeting(-100, 'Họp chỉ có việc có số', {});
    await addItem(id, 'Gọi 0901 234 567', 'published', ['contact_in_title']);
    const out = await status('nam');
    expect(out.open.map((r) => [r.texts, r.more])).toEqual([[[], 1]]);
    expect(modelCalls).toBe(0);
  });

  it('reads a decision with astral characters and a summary paragraph over 2000 characters without a line break, instead of failing the whole read', async () => {
    const astral = `Chốt ${'\u{1D401}'.repeat(200)}`;
    await projectMeeting(-100, 'Họp Alpha', { summary: 'Giá cao khách chê. '.repeat(200), decisions: [astral] });
    const out = await status('nam');
    // The route's own output shape accepts it (oRPC parses it): no text is over its length, and none ends in half of a pair.
    expect(zProjectStatusAnswer.safeParse(out).success).toBe(true);
    for (const fact of sent[0] as SentFact[]) {
      expect(fact.text.length).toBeLessThanOrEqual(300);
      expect(/[\ud800-\udbff]$/u.test(fact.text)).toBe(false);
    }
    const timeline = (await status('nam', { model: null })).timeline;
    expect(timeline[0]?.texts[0]?.length).toBeLessThanOrEqual(300);
    expect(/[\ud800-\udbff]$/u.test(timeline[0]?.texts[0] ?? '')).toBe(false);
  });

  it('refuses a viewer before any run or call', async () => {
    await projectMeeting(-100, 'Họp Alpha', { decisions: ['Giữ lịch ra mắt'] });
    const runs = (await resultRows()).length;
    await expect(status('view')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(runtime.execute('meetings.project_status.start', {}, { actor: asUser('view'), orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('spreads the 60 facts Vy is given over the month and says so when facts were left out', async () => {
    // 15 meetings of 5 facts are 75 facts: Vy is given 60, four of each meeting, and the answer says it cut and how many were not given.
    for (let i = 0; i < 15; i += 1) await projectMeeting(-100 - i, `Họp Alpha lần ${i + 1}`, { summary: Array.from({ length: 5 }, (_, j) => `Ý ${j + 1} của lần ${i + 1}`).join('\n') });
    const out = await status('nam');
    const given = sent[0] as SentFact[];
    expect(given).toHaveLength(60);
    expect(new Set(given.map((f) => f.meeting)).size).toBe(15);
    expect(out).toMatchObject({ meetings: 15, facts: 75, offered: 60, cut: true });
  });

  it('reads at most the cap of facts of one meeting, leaves out the last two it kept (they may be the first pieces of a number cut off) and says it cut', async () => {
    const lines = Array.from({ length: 15 }, (_, i) => `Ý kiến số ${i + 1} của nhóm`);
    await projectMeeting(-100, 'Họp Alpha dài', { summary: lines.join('\n') });
    const out = await status('nam');
    expect((sent[0] as SentFact[]).length).toBe(10);
    expect(out).toMatchObject({ meetings: 1, offered: 10, cut: true });
  });
});
