// SPDX-License-Identifier: AGPL-3.0-only
// The window of the question across all the meetings a member reads (Meetings A3e, #9236, design note docs/design/meetings-next-ai-feature.md section 3.2) on a real database with a fake model: the member's own search is
// paged newest first (up to its reach of 200 hits) until the window's first day is passed, and only lines of meetings that started inside the window are read and sent. The window never widens what the member reads, a search
// that used its whole reach before the window's start says so (`cut`, `meetingsCut`), and no window reads the first page as before. The customer's window (A3d) is in meetings-ask-window.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { ASK_LINES_MAX, ASK_MEETINGS_MAX, askWindowStartDay, type AskLines, type AskWindow } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runMeetingAsk, type MeetingAskDeps } from '../src/member-vy-ports.ts';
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

suite('the window of the question across all meetings (A3e, #9236)', () => {
  const dbName = `ludy_test_askwinu_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const readLines = (question: string, window?: AskWindow, who = 'attendee') => runtime.query<AskLines>('meetings.ask.lines', { question, ...(window ? { window } : {}) }, { actor: asUser(who), orgId });
  const titlesOf = (read: AskLines): string[] => [...new Set(read.lines.map((l) => l.meetingTitle))].sort();
  // A meeting like `meeting` above, with `count` published lines `${text} ${n}` one second apart, for a search that has more hits than its reach.
  async function manyLines(title: string, startedAt: string, text: string, count: number): Promise<string> {
    const id = await meeting(title, startedAt, `${text} 0`);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       SELECT $1, $2, g, g + 1, 'Hà', $3 || ' ' || g, 'published' FROM generate_series(1, $4::int - 1) AS g`,
      [orgId, id, text, count],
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
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'attendee', 'outsider']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'askwinu', subject: key, email: `${key}@askwinu.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Cửa sổ chung')).orgId;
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

  it('a line outside the window is never read or sent: 30 days, 90 days and no window give the meetings that started inside each', async () => {
    await meeting('Unscoped recent', daysAgo(5), 'Zephyra quillon chốt 5 triệu');
    await meeting('Unscoped middle', daysAgo(40), 'Zephyra quillon chốt 4 triệu');
    await meeting('Unscoped old', daysAgo(120), 'Zephyra quillon chốt 3 triệu');
    const question = 'Zephyra quillon?';
    expect(titlesOf(await readLines(question, 'days30'))).toEqual(['Unscoped recent']);
    expect(titlesOf(await readLines(question, 'days90'))).toEqual(['Unscoped middle', 'Unscoped recent']);
    expect(titlesOf(await readLines(question, 'all'))).toEqual(['Unscoped middle', 'Unscoped old', 'Unscoped recent']);
    expect(titlesOf(await readLines(question))).toEqual(['Unscoped middle', 'Unscoped old', 'Unscoped recent']);
    // The model is given only the lines of the meetings inside the window, and no note is made: the search reached no cap.
    const out = await runMeetingAsk(deps(), orgId, asUser('attendee'), question, undefined, undefined, 'days30');
    expect(out).toMatchObject({ state: 'answered' });
    expect(lastTitles).toEqual(['Unscoped recent']);
    expect(out.meetingsCut).toBeUndefined();
    // With no window the model is given the lines of all three, as before.
    await runMeetingAsk(deps(), orgId, asUser('attendee'), question);
    expect([...new Set(lastTitles)].sort()).toEqual(['Unscoped middle', 'Unscoped old', 'Unscoped recent']);
  });

  it('the window counts Vietnam calendar days: a meeting at the start of the first day is inside, one a minute before it is outside', async () => {
    const first = askWindowStartDay('days30', vnToday()) as string;
    await meeting('Unscoped edge inside', `${first}T00:01:00+07:00`, 'Marlowe tinsel chốt 5 triệu');
    await meeting('Unscoped edge outside', `${dayBefore(first)}T23:59:00+07:00`, 'Marlowe tinsel chốt 4 triệu');
    expect(titlesOf(await readLines('Marlowe tinsel?', 'days30'))).toEqual(['Unscoped edge inside']);
    expect(titlesOf(await readLines('Marlowe tinsel?', 'all'))).toEqual(['Unscoped edge inside', 'Unscoped edge outside']);
  });

  it('this quarter reads from the first day of the calendar quarter', async () => {
    const first = askWindowStartDay('quarter', vnToday()) as string;
    await meeting('Unscoped quarter inside', `${first}T00:01:00+07:00`, 'Thistle ovenbird chốt 5 triệu');
    await meeting('Unscoped quarter outside', `${dayBefore(first)}T23:59:00+07:00`, 'Thistle ovenbird chốt 4 triệu');
    expect(titlesOf(await readLines('Thistle ovenbird?', 'quarter'))).toEqual(['Unscoped quarter inside']);
  });

  it('the window never widens what the member reads: a meeting they do not read and one past its text date stay out whatever the window', async () => {
    await meeting('Unscoped own mine', inCurrentQuarter(3), 'Obsidian pelican chốt 5 triệu');
    await meeting('Unscoped own hidden', inCurrentQuarter(2), 'Obsidian pelican chốt 15 triệu riêng', { readers: [] });
    await meeting('Unscoped own expired', inCurrentQuarter(4), 'Obsidian pelican chốt 9 triệu', { retention: 'current_date - 1' });
    const question = 'Obsidian pelican?';
    for (const window of [undefined, 'all', 'days90', 'days30', 'quarter'] as const) expect(titlesOf(await readLines(question, window)), String(window)).toEqual(['Unscoped own mine']);
    // A member who reads none of them gets nothing, in any window.
    expect((await readLines(question, 'days90', 'outsider')).lines).toEqual([]);
  });

  it('a search that used its whole reach of 200 hits before the window\'s start says so, and the lines and the answer carry it', async () => {
    // 205 matching lines in a meeting inside the window, and one older meeting the reach never comes to.
    await manyLines('Unscoped cap recent', daysAgo(2), 'Kestrel mortimer', 205);
    await meeting('Unscoped cap old', daysAgo(120), 'Kestrel mortimer chốt 3 triệu');
    const question = 'Kestrel mortimer?';
    const read = await readLines(question, 'days30');
    expect(read.cut).toBe(true);
    expect(titlesOf(read)).toEqual(['Unscoped cap recent']);
    expect(read.lines.length).toBeLessThanOrEqual(ASK_LINES_MAX);
    const out = await runMeetingAsk(deps(), orgId, asUser('attendee'), question, undefined, undefined, 'days30');
    expect(out).toMatchObject({ state: 'answered', meetingsCut: true });
    expect(lastTitles.every((t) => t === 'Unscoped cap recent')).toBe(true);
    // No window, or `all`, reads the first page of each pass as before: no note.
    expect((await readLines(question)).cut).toBeUndefined();
    expect((await readLines(question, 'all')).cut).toBeUndefined();
  });

  it('paging stops at the window\'s start: with fewer lines inside the window than the reach there is no note, and the older meeting is not read', async () => {
    await manyLines('Unscoped near recent', daysAgo(2), 'Larkspur nimbus', 60);
    await meeting('Unscoped near old', daysAgo(120), 'Larkspur nimbus chốt 3 triệu');
    const question = 'Larkspur nimbus?';
    const read = await readLines(question, 'days30');
    expect(read.cut).toBeUndefined();
    expect(titlesOf(read)).toEqual(['Unscoped near recent']);
  });

  // A3d regression asked for by the security review of #9200: a meeting the member does not read is not a row of the customer's list, so it never counts toward the cap and never sets the note.
  it('the customer window says nothing about a cut when the 9th linked meeting is one the member does not read', async () => {
    const party = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách chín họp', 'organization') RETURNING id", [orgId])).rows[0]?.id as string;
    for (let i = 1; i <= ASK_MEETINGS_MAX; i += 1) {
      const id = await meeting(`Nine ${String(i).padStart(2, '0')}`, daysAgo(i), `Pinecone harrier chốt ${i} triệu`);
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, id, party, users.recorder]);
    }
    const hidden = await meeting('Nine hidden', daysAgo(9), 'Pinecone harrier chốt 99 triệu riêng', { readers: [] });
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, hidden, party, users.recorder]);
    const read = await runtime.query<AskLines>('meetings.ask.lines', { question: 'Pinecone harrier chốt bao nhiêu?', target: { kind: 'party', targetId: party }, window: 'days30' }, { actor: asUser('attendee'), orgId });
    expect(read.cut).toBeUndefined();
    expect(titlesOf(read)).toEqual(Array.from({ length: ASK_MEETINGS_MAX }, (_, i) => `Nine ${String(i + 1).padStart(2, '0')}`));
    const answer = await runMeetingAsk(deps(), orgId, asUser('attendee'), 'Pinecone harrier chốt bao nhiêu?', undefined, { kind: 'party', targetId: party }, 'days30');
    expect(answer.meetingsCut).toBeUndefined();
  });

  it('a window with one meeting is still refused', async () => {
    await expect(runtime.query('meetings.ask.lines', { question: 'Zephyra quillon?', meetingId: randomUUID(), window: 'days30' }, { actor: asUser('attendee'), orgId })).rejects.toThrow();
  });
});
