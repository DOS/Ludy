// SPDX-License-Identifier: AGPL-3.0-only
// The window of a question about one customer's meetings (Meetings A3d, #9189, design note docs/design/meetings-next-ai-feature.md section 3.3) on a real database with a fake model: only the meetings that started
// inside the window are read, by Vietnam calendar days; the window never widens what the member reads (a meeting they do not read, or past its text date, stays out whatever the window); more meetings than the cap of
// 8 in the window say so (`cut`, `meetingsCut`); and a window with one meeting is refused. The existing A3 tests are in meetings-ask.db.test.ts and are unchanged.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ASK_MEETINGS_MAX, askWindowStartDay, type AskLines, type AskWindow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { plainAskLines, runMeetingAsk, type MeetingAskDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;
// The Vietnam calendar day now, and an instant that many whole days before now.
const vnToday = (): string => new Date(Date.now() + VN_OFFSET_MS).toISOString().slice(0, 10);
const daysAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();
// Like daysAgo, clamped to the start of the current Vietnam quarter so Day 1..N checks stay inside `quarter`.
const inCurrentQuarter = (days: number): string => {
  const startMs = Date.parse(`${askWindowStartDay('quarter', vnToday())}T00:00:00+07:00`);
  return new Date(Math.max(Date.now() - days * DAY_MS, startMs)).toISOString();
};
const dayBefore = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

suite('the window of a question about one customer (A3d, #9189)', () => {
  const dbName = `ludy_test_askwin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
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

  let lastTitles: string[] = [];
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      const data = /<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}';
      const lines = (JSON.parse(data) as { lines: Array<{ n: number; meeting: string }> }).lines;
      lastTitles = lines.map((l) => l.meeting);
      return { text: JSON.stringify({ sentences: [{ text: 'Có một dòng.', cites: [lines[0]?.n] }] }), usage: { inputTokens: 100, outputTokens: 60 } };
    },
  };
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (): MeetingAskDeps => ({ runtime, model, meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }), timeoutMs: 2000 });

  // A meeting the attendee reads (the recorder's, with the attendee as a reader) that started at `startedAt`, with one published line holding `text`.
  async function meeting(title: string, startedAt: string, text: string, opts: { readers?: string[]; retention?: string } = {}): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'vi', $5::timestamptz, $5::timestamptz + interval '30 minutes', 1800, $4, 'attendees', 'ready', 'told_at_start', $4, now(), '1.0', current_date + 20, ${opts.retention ?? 'current_date + 365'})`,
      [orgId, id, title, users.recorder, startedAt],
    );
    for (const reader of opts.readers ?? ['attendee']) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[reader]]);
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, 0, 5, 'Hà', $3, 'published')`, [orgId, id, text]);
    return id;
  }
  const newParty = async (name: string): Promise<string> => (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, name])).rows[0]?.id as string;
  const linkTo = (meetingId: string, partyId: string) =>
    sqlAdmin('INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, meetingId, partyId, users.recorder]);
  const readLines = (partyId: string, question: string, window?: AskWindow, who = 'attendee') =>
    runtime.query<AskLines>('meetings.ask.lines', { question, target: { kind: 'party', targetId: partyId }, ...(window ? { window } : {}) }, { actor: asUser(who), orgId });
  const titlesOf = (read: AskLines): string[] => [...new Set(read.lines.map((l) => l.meetingTitle))].sort();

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
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'attendee', 'outsider']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'askwin', subject: key, email: `${key}@askwin.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Cửa sổ')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.recorder, users.attendee, users.outsider]);
  }, 300_000);

  afterAll(async () => {
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('a meeting outside the window is never read: 30 days, 90 days and no window give the meetings that started inside each', async () => {
    const party = await newParty('Khách cửa sổ ngày');
    const recent = await meeting('Win recent', daysAgo(5), 'Windowdays chốt giá 5 triệu');
    const middle = await meeting('Win middle', daysAgo(40), 'Windowdays chốt giá 4 triệu');
    const old = await meeting('Win old', daysAgo(120), 'Windowdays chốt giá 3 triệu');
    for (const m of [recent, middle, old]) await linkTo(m, party);
    const question = 'Windowdays chốt giá bao nhiêu?';
    expect(titlesOf(await readLines(party, question, 'days30'))).toEqual(['Win recent']);
    expect(titlesOf(await readLines(party, question, 'days90'))).toEqual(['Win middle', 'Win recent']);
    expect(titlesOf(await readLines(party, question, 'all'))).toEqual(['Win middle', 'Win old', 'Win recent']);
    expect(titlesOf(await readLines(party, question))).toEqual(['Win middle', 'Win old', 'Win recent']);
    // The model is given only the lines of the meetings inside the window.
    const out = await runMeetingAsk(deps(), orgId, asUser('attendee'), question, undefined, { kind: 'party', targetId: party }, 'days30');
    expect(out).toMatchObject({ state: 'answered' });
    expect(lastTitles).toEqual(['Win recent']);
    expect(out.meetingsCut).toBeUndefined();
  });

  it('the window counts Vietnam calendar days: a meeting at the start of the first day is inside, one a minute before it is outside', async () => {
    const party = await newParty('Khách cửa sổ biên');
    const first = askWindowStartDay('days30', vnToday()) as string;
    const inside = await meeting('Edge inside', `${first}T00:01:00+07:00`, 'Windowedge chốt giá 5 triệu');
    const outside = await meeting('Edge outside', `${dayBefore(first)}T23:59:00+07:00`, 'Windowedge chốt giá 4 triệu');
    for (const m of [inside, outside]) await linkTo(m, party);
    expect(titlesOf(await readLines(party, 'Windowedge chốt giá bao nhiêu?', 'days30'))).toEqual(['Edge inside']);
  });

  it('this quarter reads from the first day of the calendar quarter', async () => {
    const party = await newParty('Khách cửa sổ quý');
    const first = askWindowStartDay('quarter', vnToday()) as string;
    const inside = await meeting('Quarter inside', `${first}T00:01:00+07:00`, 'Windowquarter chốt giá 5 triệu');
    const outside = await meeting('Quarter outside', `${dayBefore(first)}T23:59:00+07:00`, 'Windowquarter chốt giá 4 triệu');
    for (const m of [inside, outside]) await linkTo(m, party);
    expect(titlesOf(await readLines(party, 'Windowquarter chốt giá bao nhiêu?', 'quarter'))).toEqual(['Quarter inside']);
    expect(titlesOf(await readLines(party, 'Windowquarter chốt giá bao nhiêu?', 'all'))).toEqual(['Quarter inside', 'Quarter outside']);
  });

  it('the window never widens what the member reads: a meeting they do not read, one past its text date and another customer stay out whatever the window', async () => {
    const party = await newParty('Khách cửa sổ quyền');
    const other = await newParty('Khách khác');
    const mine = await meeting('Own mine', inCurrentQuarter(3), 'Windowown chốt giá 5 triệu');
    const hidden = await meeting('Own hidden', inCurrentQuarter(2), 'Windowown chốt giá 15 triệu riêng', { readers: [] });
    const expired = await meeting('Own expired', inCurrentQuarter(4), 'Windowown chốt giá 9 triệu', { retention: 'current_date - 1' });
    const elsewhere = await meeting('Own elsewhere', inCurrentQuarter(1), 'Windowown chốt giá 7 triệu');
    for (const m of [mine, hidden, expired]) await linkTo(m, party);
    await linkTo(elsewhere, other);
    const question = 'Windowown chốt giá bao nhiêu?';
    for (const window of [undefined, 'all', 'days90', 'days30', 'quarter'] as const) expect(titlesOf(await readLines(party, question, window)), String(window)).toEqual(['Own mine']);
    // A member who reads none of them gets nothing, in any window.
    expect((await readLines(party, question, 'days90', 'outsider')).lines).toEqual([]);
  });

  it('more meetings than the cap in the window say so: the lines carry `cut` and the answer carries `meetingsCut`, and a window that leaves the cap unreached does not', async () => {
    const party = await newParty('Khách cửa sổ giới hạn');
    const made: string[] = [];
    for (let i = 1; i <= ASK_MEETINGS_MAX + 1; i += 1) {
      const id = await meeting(`Cap ${String(i).padStart(2, '0')}`, daysAgo(i), `Windowcap chốt giá ${i} triệu`);
      await linkTo(id, party);
      made.push(id);
    }
    const question = 'Windowcap chốt giá bao nhiêu?';
    const nine = await readLines(party, question, 'days30');
    expect(nine.cut).toBe(true);
    // The 8 newest are read: the oldest (9 days ago) is left out.
    expect(titlesOf(nine)).toEqual(Array.from({ length: ASK_MEETINGS_MAX }, (_, i) => `Cap ${String(i + 1).padStart(2, '0')}`));
    const answered = await runMeetingAsk(deps(), orgId, asUser('attendee'), question, undefined, { kind: 'party', targetId: party }, 'days30');
    expect(answered).toMatchObject({ state: 'answered', meetingsCut: true });
    // The plain list (no model) says it too.
    expect((await plainAskLines({ runtime, budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }) }, orgId, asUser('attendee'), { question, target: { kind: 'party', targetId: party }, window: 'days30' })).cut).toBe(true);
    // A customer whose window holds only 3 meetings reaches no cap: no note.
    const lonely = await newParty('Khách ít họp');
    for (const i of [1, 2, 3]) await linkTo(made[i] as string, lonely);
    const small = await readLines(lonely, question, 'days30');
    expect(small.cut).toBeUndefined();
    expect(titlesOf(small)).toEqual(['Cap 02', 'Cap 03', 'Cap 04']);
    const smallAnswer = await runMeetingAsk(deps(), orgId, asUser('attendee'), question, undefined, { kind: 'party', targetId: lonely }, 'days30');
    expect(smallAnswer.meetingsCut).toBeUndefined();
  });

  it('a window with one meeting is refused (A3e, #9236 allows it on the question across all meetings, in meetings-ask-window-unscoped.db.test.ts)', async () => {
    const question = 'Windowrefuse chốt giá bao nhiêu?';
    const asAttendee = { actor: asUser('attendee'), orgId };
    await expect(runtime.query('meetings.ask.lines', { question, meetingId: randomUUID(), window: 'days30' }, asAttendee)).rejects.toThrow();
  });
});
