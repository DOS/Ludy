// SPDX-License-Identifier: AGPL-3.0-only
// Vy checking whether a meeting covered its agenda (#3959) on a real database with a fake model: only for the recorder, only on a click; the agenda is the typed lines then the open items of the previous meeting of
// the series; the model is given the numbered agenda and transcript and nothing else (no id, no email, no speaker); a "covered" claim keeps only valid cited lines and the answer shows the transcript's own words;
// nothing is stored (the run's result row holds counts only); no agenda, no transcript, a transcript too long, AI off and a reader of the meeting make no call.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AdherenceModelError, AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { AdherenceAgenda, AdherenceFacts } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { adherenceStatusOf, runMeetingAdherence, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Vy checking whether a meeting covered its agenda (#3959)', () => {
  const dbName = `ludy_test_adherence_ai_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  const iso = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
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

  // What the model was given, and everything a handler wrote to the console.
  let modelCalls = 0;
  let lastData: { agenda: Array<{ n: number; text: string }>; transcript: Array<{ n: number; t: string; text: string }> } | null = null;
  let lastSystem = '';
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastData = null;
    lastSystem = '';
    setSummaryEnabled(true);
  });
  const saying = (answer: (agenda: Array<{ n: number; text: string }>) => unknown): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastSystem = prompt.system;
      lastData = JSON.parse(/<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}') as NonNullable<typeof lastData>;
      const body = answer(lastData.agenda);
      return { text: typeof body === 'string' ? body : JSON.stringify(body), usage: { inputTokens: 900, outputTokens: 40 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model: saying((agenda) => ({ items: agenda.map((a) => (a.n === 1 ? { n: 1, covered: true, lines: [2] } : { n: a.n, covered: false, lines: [] })) })),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }),
    ...over,
  });
  const check = (who: string, meetingId: string, typed: string[] = [], over: Partial<MeetingBriefDeps> = {}) => runMeetingAdherence(deps(over), orgId, asUser(who), { meetingId, typed });
  const agendaOf = (who: string, meetingId: string) => runtime.query<AdherenceAgenda>('meetings.adherence.agenda', { meetingId }, { actor: asUser(who), orgId });
  const resultRows = async () => (await sqlAdmin<{ status: string; body: string | null; error_code: string | null }>(`SELECT status, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.adherence' ORDER BY created_at`, [orgId])).rows;

  async function meeting(title: string, startMinutes: number, series: string | null, readers: string[] = []): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365, $7)`,
      [orgId, id, users.rec, iso(startMinutes), iso(startMinutes + 60), title, series],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  const line = (meetingId: string, start: number, text: string, stage = 'draft') =>
    sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, $4::numeric, $4::numeric + 5, 'Trần Văn Nam', $5, $6)`, [orgId, randomUUID(), meetingId, start, text, stage]);
  async function openItem(meetingId: string, title: string, task?: string): Promise<void> {
    let taskId: string | null = null;
    if (task !== undefined) {
      taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', $4)`, [orgId, taskId, title, task]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', 'published', $6, $7, false, 10)`,
      [orgId, randomUUID(), meetingId, title, users.lan, taskId === null ? 'suggested' : 'accepted', taskId],
    );
  }
  // A series of two meetings: the earlier one with two open items and a finished one, the later one (the one to check) with a four-line draft transcript.
  async function seeded() {
    const series = randomUUID();
    const earlier = await meeting('Giao ban tuần trước', -7 * 24 * 60, series, ['lan']);
    await openItem(earlier, 'Gửi báo giá cho khách A', 'in_progress');
    await openItem(earlier, 'Chốt lịch giao hàng đợt 2');
    await openItem(earlier, 'Việc đã xong', 'done');
    const current = await meeting('Giao ban tuần này', -90, series, ['lan']);
    await line(current, 5, 'Chào mọi người, hôm nay mình rà lại việc tuần trước.');
    await line(current, 42, 'Báo giá khách A mình gửi chiều nay, khách đã đồng ý giá.');
    await line(current, 90, 'Hạn gói bảo trì tính từ ngày ký.');
    await line(current, 125, 'Hết giờ, mai họp tiếp.');
    return { series, earlier, current };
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
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    setSummaryEnabled(true);
    for (const key of ['owner', 'rec', 'lan', 'stranger']) users[key] = await upsertIdentity(db, { issuer: 'adherence-ai', subject: key, email: `${key}@adherence-ai.test`, name: key === 'rec' ? 'Trần Văn Nam' : key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Kiểm Tra')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.lan, users.stranger]);
  }, 300_000);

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

  it('lists the open items of the previous meeting of the series as the agenda and counts the transcript, for the recorder only; a finished item is left out', async () => {
    const s = await seeded();
    const own = await agendaOf('rec', s.current);
    expect(own.previous).toMatchObject({ meetingId: s.earlier, title: 'Giao ban tuần trước' });
    expect(own.items.map((i) => i.text).sort()).toEqual(['Chốt lịch giao hàng đợt 2', 'Gửi báo giá cho khách A']);
    expect(own).toMatchObject({ transcriptLines: 4, transcriptFits: true });
    // A reader of the meeting gets nothing: the agenda and the draft transcript are the recorder's.
    expect(await agendaOf('lan', s.current)).toMatchObject({ previous: null, items: [], transcriptLines: 0, transcriptFits: false });
    // A meeting outside any series has no open items, and the typed lines are the only agenda.
    const alone = await meeting('Họp lẻ', -30, null);
    expect(await agendaOf('rec', alone)).toMatchObject({ previous: null, items: [], transcriptLines: 0 });
  });

  it('checks the typed lines first and then the open items; the model sees the numbered agenda and transcript only; the answer holds the transcript\'s own words; the result row holds counts only', async () => {
    const s = await seeded();
    const before = (await resultRows()).length;
    const out = await check('rec', s.current, ['  Chốt giá gói bảo trì  ', 'gửi báo giá cho khách a']);
    expect(modelCalls).toBe(1);
    // The typed line first; the second typed line repeats an open item (case folded) and is kept once, as the typed one.
    expect(lastData?.agenda.map((a) => a.text)).toEqual(['Chốt giá gói bảo trì', 'gửi báo giá cho khách a', 'Chốt lịch giao hàng đợt 2']);
    expect(lastData?.transcript).toHaveLength(4);
    expect(lastData?.transcript[1]).toEqual({ n: 2, t: '00:42', text: 'Báo giá khách A mình gửi chiều nay, khách đã đồng ý giá.' });
    // Nothing else goes: no id, no email, no speaker, no title of the meeting.
    const given = JSON.stringify(lastData);
    for (const secret of [...Object.values(users), '@adherence-ai.test', 'Trần Văn Nam', 'Giao ban tuần']) expect(given, secret).not.toContain(secret);
    expect(lastSystem).toContain('Do not judge the people or the meeting');
    expect(out).toMatchObject({ state: 'checked', errorCode: null, reason: null, dropped: 0 });
    expect(out.items).toEqual([
      { n: 1, text: 'Chốt giá gói bảo trì', source: 'typed', covered: true, cites: [{ n: 2, startSeconds: 42, text: 'Báo giá khách A mình gửi chiều nay, khách đã đồng ý giá.' }] },
      { n: 2, text: 'gửi báo giá cho khách a', source: 'typed', covered: false, cites: [] },
      { n: 3, text: 'Chốt lịch giao hàng đợt 2', source: 'open_item', covered: false, cites: [] },
    ]);
    const rows = (await resultRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ready', body: JSON.stringify({ v: 1, agenda: 3, transcript: 4, covered: 1, dropped: 0 }) });
    expect(JSON.stringify(rows)).not.toMatch(/báo giá|bảo trì|giao hàng/iu);
    expect(logged.join('\n')).not.toMatch(/báo giá|bảo trì|giao hàng/iu);
    // Nothing of the check is stored on the meeting.
    const kept = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2', [orgId, s.current]);
    expect(kept.rows[0]?.n).toBe('4');
  });

  it('turns a covered claim with no valid cited line into not heard and counts it; an answer that is not the object fails with a fixed code', async () => {
    const s = await seeded();
    const claims = saying((agenda) => ({ items: agenda.map((a) => ({ n: a.n, covered: true, lines: a.n === 1 ? [] : [99] })) }));
    const out = await check('rec', s.current, ['Chốt giá gói bảo trì'], { model: claims });
    expect(out.state).toBe('checked');
    expect(out.items.every((i) => !i.covered && i.cites.length === 0)).toBe(true);
    expect(out.dropped).toBe(out.items.length);
    // A transcript line that tells the model to cover everything cannot cover an item by itself: no cited line, no claim.
    const bad = await check('rec', s.current, [], { model: saying(() => 'Mục 1 đã bàn') });
    expect(bad).toMatchObject({ state: 'failed', errorCode: 'ADHERENCE_UNPARSABLE', items: [] });
    expect((await resultRows()).at(-1)).toMatchObject({ status: 'failed', error_code: 'ADHERENCE_UNPARSABLE' });
  });

  it('makes no run and no call with no agenda, no transcript or a transcript that is too long, and says why', async () => {
    const alone = await meeting('Họp lẻ không bản ghi', -30, null);
    const runs = (await resultRows()).length;
    expect(await check('rec', alone)).toMatchObject({ state: 'none', reason: 'no_agenda', items: [] });
    expect(await check('rec', alone, ['Chốt giá'])).toMatchObject({ state: 'none', reason: 'no_transcript' });
    const long = await meeting('Họp rất dài', -30, null);
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', 'Một dòng ngắn ' || g, 'draft' FROM generate_series(0, 700) g`, [orgId, long]);
    expect(await check('rec', long, ['Chốt giá'])).toMatchObject({ state: 'none', reason: 'too_long' });
    expect(await agendaOf('rec', long)).toMatchObject({ transcriptLines: 701, transcriptFits: false });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('refuses a reader of the meeting, AI off and no model before any call; the status says the same', async () => {
    const s = await seeded();
    expect(await refuses(check('lan', s.current, ['Chốt giá']))).toBe('FORBIDDEN');
    expect(await adherenceStatusOf(deps(), orgId, asUser('lan'), s.current)).toMatchObject({ enabled: false, reason: 'not_recorder' });
    setSummaryEnabled(false);
    expect(await refuses(check('rec', s.current, ['Chốt giá']))).toBe('ADHERENCE_OFF');
    expect(await adherenceStatusOf(deps(), orgId, asUser('rec'), s.current)).toMatchObject({ enabled: false, reason: 'off' });
    setSummaryEnabled(true);
    expect(await refuses(runMeetingAdherence({ ...deps(), model: null }, orgId, asUser('rec'), { meetingId: s.current, typed: ['Chốt giá'] }))).toBe('ADHERENCE_OFF');
    expect(await adherenceStatusOf({ ...deps(), model: null }, orgId, asUser('rec'), s.current)).toMatchObject({ enabled: false, reason: 'off' });
    const on = await adherenceStatusOf(deps(), orgId, asUser('rec'), s.current);
    expect(on).toMatchObject({ enabled: true, reason: null, estimate: { inputTokens: 30000, outputTokens: 400 } });
    // Someone who reads nothing of the meeting finds no meeting.
    expect(await refuses(check('stranger', s.current, ['Chốt giá']))).toBe('MEETING_NOT_FOUND');
    expect(modelCalls).toBe(0);
  });

  it('stores a failed result with a fixed code for a timeout, a provider failure and a spent budget, and logs no agenda or transcript text', async () => {
    const s = await seeded();
    const before = (await resultRows()).length;
    const failing = (error: unknown): ModelPort => ({ generate: async () => Promise.reject(error) });
    const timeout = await check('rec', s.current, ['Chốt giá gói bảo trì'], { model: failing(new AdherenceModelError('timeout')) });
    const failed = await check('rec', s.current, ['Chốt giá gói bảo trì'], { model: failing(new AdherenceModelError('failed')) });
    const spent = await check('rec', s.current, ['Chốt giá gói bảo trì'], { model: failing(new AiBudgetExhaustedError('org', null)) });
    expect([timeout, failed, spent].map((o) => [o.state, o.errorCode])).toEqual([
      ['failed', 'ADHERENCE_TIMEOUT'],
      ['failed', 'ADHERENCE_FAILED'],
      ['failed', 'AI_BUDGET_EXHAUSTED'],
    ]);
    expect((await resultRows()).slice(before).map((r) => [r.status, r.error_code])).toEqual([
      ['failed', 'ADHERENCE_TIMEOUT'],
      ['failed', 'ADHERENCE_FAILED'],
      ['failed', 'AI_BUDGET_EXHAUSTED'],
    ]);
    expect(logged.join('\n')).not.toMatch(/báo giá|bảo trì|giao hàng/iu);
  });

  it('reads the whole of one stage: the draft when a draft exists beside a published transcript, the published lines when there is no draft, never a mix cut by the limit', async () => {
    const both = await meeting('Họp có bản nháp và bản đã công bố', -30, null);
    // 400 published lines, then the recorder's re-transcription as 400 draft lines: a limit applied before the stage would read about half of each.
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', 'Bản đã công bố ' || g, 'published' FROM generate_series(0, 399) g`, [orgId, both]);
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', 'Bản nháp ' || g, 'draft' FROM generate_series(0, 399) g`, [orgId, both]);
    expect(await agendaOf('rec', both)).toMatchObject({ transcriptLines: 400, transcriptFits: true });
    await check('rec', both, ['Chốt giá']);
    expect(lastData?.transcript).toHaveLength(400);
    expect(lastData?.transcript.every((l) => l.text.startsWith('Bản nháp'))).toBe(true);
    const published = await meeting('Họp chỉ có bản đã công bố', -30, null);
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', 'Bản đã công bố ' || g, 'published' FROM generate_series(0, 699) g`, [orgId, published]);
    expect(await agendaOf('rec', published)).toMatchObject({ transcriptLines: 700, transcriptFits: true });
    await check('rec', published, ['Chốt giá']);
    expect(lastData?.transcript).toHaveLength(700);
    expect(lastData?.transcript.every((l) => l.text.startsWith('Bản đã công bố'))).toBe(true);
  });

  it('counts what the model would be given: a transcript whose text is under the limit but whose framing is over it is refused before any run, with the reason', async () => {
    const wide = await meeting('Họp nhiều chữ', -30, null);
    // 330 lines of 355 ASCII characters: 117 KB of text, over the limit once each line carries its number and time.
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', repeat('x', 355), 'draft' FROM generate_series(0, 329) g`, [orgId, wide]);
    const runs = (await resultRows()).length;
    expect(await check('rec', wide, ['Chốt giá'])).toMatchObject({ state: 'none', reason: 'too_long' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('refuses a second check in the same minute with a busy answer before any read, and a list the model leaves half answered fails with a fixed code', async () => {
    const s = await seeded();
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 50 });
    expect(await check('rec', s.current, ['Chốt giá gói bảo trì'], { budget })).toMatchObject({ state: 'checked' });
    expect(await refuses(check('rec', s.current, ['Chốt giá gói bảo trì'], { budget }))).toBe('ADHERENCE_BUSY');
    const half = await check('rec', s.current, ['Chốt giá gói bảo trì'], { model: saying((agenda) => ({ items: [{ n: agenda[0]?.n, covered: false, lines: [] }] })) });
    expect(half).toMatchObject({ state: 'failed', errorCode: 'ADHERENCE_UNPARSABLE', items: [] });
  });
  it('says how many agenda lines the cap of twelve left out, on the agenda, the facts and the answer, and nothing when all fit (#7452)', async () => {
    const factsOf = (meetingId: string, typed: string[]) => runtime.query<AdherenceFacts>('meetings.adherence.facts', { meetingId, typed }, { actor: asUser('rec'), orgId });
    // Six open items on the previous meeting of the series and eight typed lines: the twelve are the eight typed ones and four open items, and two are left out.
    const series = randomUUID();
    const earlier = await meeting('Giao ban có nhiều việc', -7 * 24 * 60, series, ['lan']);
    for (let i = 1; i <= 6; i += 1) await openItem(earlier, `Việc còn mở số ${i}`);
    const current = await meeting('Giao ban tuần này nhiều việc', -90, series, ['lan']);
    await line(current, 5, 'Chào mọi người, hôm nay mình rà lại việc tuần trước.');
    const typed = Array.from({ length: 8 }, (_, i) => `Mục tự gõ số ${i + 1}`);
    const cut = await factsOf(current, typed);
    expect(cut.eligible).toBe(true);
    expect(cut.agenda).toHaveLength(12);
    expect(cut.agenda.filter((a) => a.source === 'typed')).toHaveLength(8);
    expect(cut.omitted).toBe(2);
    // The answer carries it, so the card can say that two points were never compared.
    const out = await check('rec', current, typed);
    expect(out).toMatchObject({ state: 'checked', omitted: 2 });
    expect(out.items).toHaveLength(12);
    // The six open items alone are listed on the agenda and fit: no count anywhere. With two typed lines the eight fit as well.
    const six = await agendaOf('rec', current);
    expect(six.items).toHaveLength(6);
    expect('omitted' in six).toBe(false);
    const fits = await factsOf(current, typed.slice(0, 2));
    expect(fits.agenda).toHaveLength(8);
    expect('omitted' in fits).toBe(false);
    expect(await check('rec', current, typed.slice(0, 2))).not.toHaveProperty('omitted');
    // A line typed twice, or typed and also an open item, is dropped as before and is not counted as left out.
    const repeated = await factsOf(current, ['Việc còn mở số 1', 'việc CÒN mở số 2']);
    expect(repeated.agenda).toHaveLength(6);
    expect('omitted' in repeated).toBe(false);

    // Fifteen open items and nothing typed: the agenda lists twelve and says three more are not there; the check compares the same twelve and says the same.
    const series15 = randomUUID();
    const earlier15 = await meeting('Giao ban mười lăm việc', -7 * 24 * 60, series15, ['lan']);
    for (let i = 1; i <= 15; i += 1) await openItem(earlier15, `Việc tồn đọng số ${i}`);
    const current15 = await meeting('Giao ban sau mười lăm việc', -90, series15, ['lan']);
    await line(current15, 5, 'Chào mọi người, hôm nay mình rà lại việc tuần trước.');
    const agenda = await agendaOf('rec', current15);
    expect(agenda.items).toHaveLength(12);
    expect(agenda.omitted).toBe(3);
    const facts = await factsOf(current15, []);
    expect(facts.agenda).toHaveLength(12);
    expect(facts.omitted).toBe(3);
    expect(await check('rec', current15)).toMatchObject({ state: 'checked', omitted: 3 });
  });

  it('hardens adherenceStart with media lock, FOR SHARE, TRANSCRIBE_RUNNING, TRANSCRIPT_EMPTY, and markAudioUsed (#10371)', async () => {
    const exec = <T = unknown>(who: string, name: string, input: Record<string, unknown>) =>
      runtime.execute<T>(name, input, { actor: asUser(who), orgId });
    const refusesDetailed = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (error: unknown) => {
          const e = error as { code?: string; status?: number };
          return { ...(e.code ? { code: e.code } : {}), ...(e.status !== undefined ? { status: e.status } : {}) };
        },
      );
    const audioUsedAt = async (meetingId: string) =>
      (await sqlAdmin<{ audio_used_at: Date | null }>('SELECT audio_used_at FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId])).rows[0]?.audio_used_at ?? null;

    // 1. Empty transcript and whitespace-only transcript both fail with TRANSCRIPT_EMPTY (422) and do not stamp audio_used_at.
    const emptyMeeting = await meeting('Họp chưa có bản ghi', -30, null);
    expect(await refusesDetailed(exec('rec', 'meetings.adherence.start', { meetingId: emptyMeeting }))).toMatchObject({ code: 'TRANSCRIPT_EMPTY', status: 422 });
    expect(await audioUsedAt(emptyMeeting)).toBeNull();

    const blankOnly = await meeting('Họp chỉ có khoảng trắng', -30, null);
    await line(blankOnly, 0, '   \t\n ', 'draft');
    await line(blankOnly, 5, '\u00a0  ', 'published');
    expect(await agendaOf('rec', blankOnly)).toMatchObject({ transcriptLines: 0, transcriptFits: false });
    expect(await runtime.query<AdherenceFacts>('meetings.adherence.facts', { meetingId: blankOnly, typed: ['Chốt giá'] }, { actor: asUser('rec'), orgId })).toMatchObject({ eligible: false, reason: 'no_transcript' });
    expect(await refusesDetailed(exec('rec', 'meetings.adherence.start', { meetingId: blankOnly }))).toMatchObject({ code: 'TRANSCRIPT_EMPTY', status: 422 });
    expect(await audioUsedAt(blankOnly)).toBeNull();

    // 2. Active meetings.transcribe run fails with TRANSCRIBE_RUNNING (409) on both direct start and runMeetingAdherence, with no audio_used_at stamp or model call.
    const transcribing = await meeting('Họp đang chép lời', -30, null);
    await line(transcribing, 5, 'Nội dung thử nghiệm');
    await exec('rec', 'kernel.member_vy.run.start', { feature: 'meetings.transcribe', subjectType: 'meeting', subjectId: transcribing });
    expect(await refusesDetailed(exec('rec', 'meetings.adherence.start', { meetingId: transcribing }))).toMatchObject({ code: 'TRANSCRIBE_RUNNING', status: 409 });
    expect(await refusesDetailed(check('rec', transcribing, ['Chốt giá']))).toMatchObject({ code: 'TRANSCRIBE_RUNNING', status: 409 });
    expect(modelCalls).toBe(0);
    expect(await audioUsedAt(transcribing)).toBeNull();

    // 3. Successful adherenceStart stamps audio_used_at once (first start wins).
    const ready = await meeting('Họp đủ điều kiện', -30, null);
    await line(ready, 5, 'Chúng ta đã thống nhất báo giá.');
    expect(await audioUsedAt(ready)).toBeNull();
    const first = await exec<{ runId: string }>('rec', 'meetings.adherence.start', { meetingId: ready });
    expect(first.runId).toBeTruthy();
    const stamped = await audioUsedAt(ready);
    expect(stamped).not.toBeNull();
    await exec('rec', 'kernel.member_vy.result.store', { runId: first.runId, outcome: { status: 'ready', body: JSON.stringify({ v: 1, agenda: 1, transcript: 1, covered: 1, dropped: 0 }) } });

    // 4. Deterministic lock-handoff: holding lockMeetingMedia blocks adherenceStart until commit, and FOR SHARE catches concurrent delete or retention expiry.
    async function startAcrossMediaLock(
      meetingId: string,
      mutateUnderLock: (holder: pg.Client) => Promise<void>,
    ): Promise<{ code?: string; status?: number } | null> {
      const holder = new pg.Client({ connectionString: adminUrl });
      await holder.connect();
      let inTx = false;
      let startPromise: Promise<{ code?: string; status?: number } | null> | null = null;
      try {
        await holder.query('BEGIN');
        inTx = true;
        await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [`meetings.live:${orgId}:${meetingId}`]);

        let settled = false;
        startPromise = refusesDetailed(exec('rec', 'meetings.adherence.start', { meetingId })).finally(() => {
          settled = true;
        });

        let waitedOnLock = false;
        const deadline = Date.now() + 5000;
        while (!settled && Date.now() < deadline) {
          const waiting = await sqlAdmin(
            "SELECT 1 FROM pg_locks WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND locktype = 'advisory' AND NOT granted LIMIT 1",
          );
          if (waiting.rows.length > 0) {
            waitedOnLock = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(waitedOnLock).toBe(true);

        await mutateUnderLock(holder);
        await holder.query('COMMIT');
        inTx = false;
        return await startPromise;
      } finally {
        if (inTx) {
          await holder.query('ROLLBACK').catch(() => undefined);
          if (startPromise) await startPromise.catch(() => undefined);
        }
        await holder.end();
      }
    }

    const deletedConcurrently = await meeting('Họp bị xóa khi chờ khóa', -30, null);
    await line(deletedConcurrently, 5, 'Nội dung trước khi xóa');
    expect(
      await startAcrossMediaLock(deletedConcurrently, async (holder) => {
        await holder.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, deletedConcurrently]);
      }),
    ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    const expiredConcurrently = await meeting('Họp hết hạn khi chờ khóa', -30, null);
    await line(expiredConcurrently, 5, 'Nội dung trước khi hết hạn');
    expect(
      await startAcrossMediaLock(expiredConcurrently, async (holder) => {
        await holder.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2', [orgId, expiredConcurrently]);
      }),
    ).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await audioUsedAt(expiredConcurrently)).toBeNull();
  });

  it('matches Vietnamese đ/Đ deduplication, truncated UTF-8 byte checks, whitespace filtering, and UTF-16 emoji safety across adherenceAgenda and adherenceFacts (#10371)', async () => {
    const factsOf = (meetingId: string, typed: string[]) => runtime.query<AdherenceFacts>('meetings.adherence.facts', { meetingId, typed }, { actor: asUser('rec'), orgId });

    // 1. Vietnamese đ/Đ vs d deduplication matches between adherenceAgenda and adherenceFacts (14 open items with 1 đ/d duplicate -> 12 listed, 1 omitted).
    const series = randomUUID();
    const earlier = await meeting('Giao ban kiểm tra đ và d', -7 * 24 * 60, series);
    await openItem(earlier, 'Đặt lịch giao hàng đợt 2');
    await openItem(earlier, 'Dat lich giao hang dot 2');
    for (let i = 1; i <= 12; i += 1) await openItem(earlier, `Hạng mục mở số ${i}`);
    const current = await meeting('Giao ban tuần sau đ và d', -90, series);
    await line(current, 0, '   \t  ', 'draft');
    await line(current, 5, 'Đã xác nhận đặt lịch giao hàng đợt 2 vào thứ sáu.', 'draft');

    const agenda = await agendaOf('rec', current);
    const facts = await factsOf(current, []);
    expect(agenda.items).toHaveLength(12);
    expect(agenda.omitted).toBe(1);
    expect(agenda.items.map((i) => i.text)).toEqual(facts.agenda.map((a) => a.text));
    expect(facts.omitted).toBe(1);
    expect(agenda.transcriptLines).toBe(1);
    expect(agenda.transcriptFits).toBe(true);
    expect(facts.transcript).toHaveLength(1);

    // Typed line with lowercase đ deduplicates against open item with uppercase Đ and keeps source 'typed'.
    const typedDedup = await factsOf(current, ['đặt lịch giao hàng đợt 2']);
    expect(typedDedup.agenda[0]).toEqual({ n: 1, text: 'đặt lịch giao hàng đợt 2', source: 'typed' });
    expect(typedDedup.agenda).toHaveLength(12);
    expect(typedDedup.omitted).toBe(1);

    // 2. Truncated byte count in adherenceAgenda does not 4x-overcount long ASCII segments (100 segments of 2000 ASCII chars -> 60,000 truncated bytes, fits under 120,000).
    const longSegments = await meeting('Họp đoạn ASCII dài', -30, null);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       SELECT $1::uuid, gen_random_uuid(), $2::uuid, g, g + 1, 'Hà', repeat('a', 2000), 'draft' FROM generate_series(0, 99) g`,
      [orgId, longSegments],
    );
    expect(await agendaOf('rec', longSegments)).toMatchObject({ transcriptLines: 100, transcriptFits: true });
    const longFacts = await factsOf(longSegments, ['Chốt tiến độ']);
    expect(longFacts.eligible).toBe(true);
    expect(longFacts.transcript).toHaveLength(100);
    expect(longFacts.transcript[0]?.text.length).toBe(600);

    // 3. Astral emoji in open items and transcript segments clamp cleanly to UTF-16 bounds without ZodError or lone surrogates.
    const emojiSeries = randomUUID();
    const emojiPrev = await meeting('Họp emoji trước', -7 * 24 * 60, emojiSeries);
    await openItem(emojiPrev, `${'a'.repeat(199)}🚀tail`);
    await openItem(emojiPrev, '🚀'.repeat(150));
    const emojiCur = await meeting('Họp emoji hiện tại', -30, emojiSeries);
    await line(emojiCur, 5, '🚀'.repeat(400), 'draft');

    const emojiAgenda = await agendaOf('rec', emojiCur);
    const emojiFacts = await factsOf(emojiCur, []);
    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    expect(emojiAgenda.items).toHaveLength(2);
    expect(emojiFacts.eligible).toBe(true);
    for (const item of emojiAgenda.items) {
      expect(item.text.length).toBeLessThanOrEqual(200);
      expect(loneSurrogate.test(item.text)).toBe(false);
    }
    expect(emojiFacts.transcript[0]?.text.length).toBe(600);
    expect(loneSurrogate.test(emojiFacts.transcript[0]?.text ?? '')).toBe(false);
  });
});
