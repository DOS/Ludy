// SPDX-License-Identifier: AGPL-3.0-only
// "Khách nói gì tháng này" (#9050) on a real database with a fake model: the member's Vy is offered only the published sentences of the customer meetings (linked to a party or a deal) of the last 30 days that the
// member reads (a draft, a meeting that is not linked, a meeting the member does not read and a meeting 40 days old show nothing), a fact that holds a contact detail is never sent to the model, a theme that cites no
// fact sent, writes a figure the cited facts do not hold or repeats is dropped, the meetings behind a theme are counted by code from its citations (what the model says of a count is never shown), and AI off, a spent
// budget, a failed call or no theme that holds up all give the code-only list of tracked words per customer meeting. Nothing of a fact or a theme is stored (the run's result row holds counts only) or logged.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, CustomerVoiceModelError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CustomerVoiceAnswer, CustomerVoiceFacts } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { customerVoiceStatusOf, runMeetingCustomerVoice, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { withoutFenceIds } from './meetings-prompt-text.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface SentFact {
  n: number;
  // The number of the meeting (1 is the newest), never its title.
  meeting: number;
  date: string;
  text: string;
}

suite('Vy rolling up what customers said this month (#9050)', () => {
  const dbName = `ludy_test_customer_voice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const saying = (themes: (facts: SentFact[]) => unknown[]): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = { system: prompt.system, user: prompt.user };
      const data = JSON.parse(/<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}') as { facts: SentFact[] };
      sent.push(data.facts);
      return { text: JSON.stringify({ themes: themes(data.facts) }), usage: { inputTokens: 300, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model: saying((facts) => (facts[0] === undefined ? [] : [{ text: 'Khách chê giá cao.', cites: [1] }])),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }),
    ...over,
  });
  const voice = (who: string, over: Partial<MeetingBriefDeps> = {}): Promise<CustomerVoiceAnswer> => runMeetingCustomerVoice(deps(over), orgId, asUser(who));
  const rawFacts = (who: string): Promise<CustomerVoiceFacts> => runtime.query<CustomerVoiceFacts>('meetings.customer_voice.facts', {}, { actor: asUser(who), orgId });
  const resultRows = async () =>
    (await sqlAdmin<{ status: string; body: string | null; error_code: string | null }>(`SELECT status, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.customer_voice' ORDER BY created_at`, [orgId])).rows;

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
  // A customer meeting: linked to a party (or a deal) and with a published result.
  async function customerMeeting(startMinutes: number, title: string, result: { summary?: string; decisions?: string[]; items?: string[] }, opts: { readers?: string[]; visibility?: 'attendees' | 'org'; link?: 'party' | 'deal' | null } = {}): Promise<string> {
    const id = await seedMeeting('rec', startMinutes, { title, ...(opts.readers ? { readers: opts.readers } : {}), ...(opts.visibility ? { visibility: opts.visibility } : {}) });
    if (opts.link !== null) {
      const kind = opts.link ?? 'party';
      const target = kind === 'party' ? ((await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, `Khách ${title}`])).rows[0]?.id as string) : randomUUID();
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, ${kind === 'party' ? 'party_id' : 'deal_id'}, created_by) VALUES ($1, $2, $3, $4)`, [orgId, id, target, users.rec]);
    }
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, $4::jsonb, 'manual', 'published')`, [orgId, id, result.summary ?? '', JSON.stringify(result.decisions ?? [])]);
    for (const title of result.items ?? []) await addItem(id, title);
    return id;
  }
  async function addItem(meetingId: string, title: string, stage: 'draft' | 'published' = 'published'): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
       VALUES ($1, $2, $3, $4, '', NULL, '', NULL, $5, 'suggested', NULL, false, 15, '[]'::jsonb)`,
      [orgId, randomUUID(), meetingId, title, stage],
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
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'rec', 'lan', 'nam', 'nobody', 'view']) users[key] = await upsertIdentity(db, { issuer: 'customer-voice', subject: key, email: `${key}@customer-voice.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tiếng Nói Khách')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`, [orgId, users.rec, users.lan, users.nam, users.nobody, users.view]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_meetings.tracker_term WHERE org_id = $1', [orgId]);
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

  it('offers Vy only the published sentences of the customer meetings of the last 30 days that the member reads', async () => {
    await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao.\n- Khách A cần giao hàng nhanh', decisions: ['Giảm giá 5% cho khách A'], items: ['Gửi báo giá mới cho khách A'] }, { link: 'party' });
    await customerMeeting(-200, 'Họp khách B', { summary: 'Khách B hỏi về tính năng xuất hóa đơn.' }, { link: 'deal' });
    // Not a customer meeting (no link), a draft result only, a meeting the member does not read, and a meeting 40 days old.
    await customerMeeting(-300, 'Họp nội bộ không gắn khách', { summary: 'Nội bộ bàn về lương thưởng.' }, { link: null });
    const draftOnly = await customerMeeting(-400, 'Họp khách chỉ có bản nháp', { summary: 'Bản nháp chưa công bố.' }, { link: 'party' });
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`, [orgId, draftOnly]);
    await customerMeeting(-500, 'Họp kín khách C', { summary: 'Khách C đòi chiết khấu mật.' }, { visibility: 'attendees', readers: ['lan'], link: 'party' });
    await customerMeeting(-40 * DAY, 'Họp khách cũ', { summary: 'Khách cũ chê giá từ lâu.' }, { link: 'party' });

    const out = await voice('nam');
    expect(modelCalls).toBe(1);
    const forNam = sent[0] as SentFact[];
    // Numbered from 1 in rounds over the meetings, newest first: the first fact of each, then the second of each. A meeting's own facts are its decisions, then its summary lines (a bullet is taken off), then its
    // action item titles.
    expect(forNam.map((f) => [f.n, f.meeting, f.text])).toEqual([
      [1, 1, 'Giảm giá 5% cho khách A'],
      [2, 2, 'Khách B hỏi về tính năng xuất hóa đơn.'],
      [3, 1, 'Khách A chê giá cao.'],
      [4, 1, 'Khách A cần giao hàng nhanh'],
      [5, 1, 'Gửi báo giá mới cho khách A'],
    ]);
    for (const fact of forNam) expect(Object.keys(fact).sort()).toEqual(['date', 'meeting', 'n', 'text']);
    const given = (lastPrompt as unknown as { user: string }).user;
    // No meeting title reaches the model, only the meeting's number and day.
    for (const secret of ['nội bộ', 'lương thưởng', 'nháp', 'chiết khấu mật', 'Họp kín', 'Họp khách', 'từ lâu', ...Object.values(users), '@customer-voice.test']) expect(given, secret).not.toContain(secret);
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 2, facts: 5, offered: 5, cut: false, dropped: 0, terms: [] });

    // `lan` reads the attendees-only customer meeting too.
    sent = [];
    await voice('lan');
    expect(new Set((sent[0] as SentFact[]).map((f) => f.meeting)).size).toBe(3);
    expect((lastPrompt as unknown as { user: string }).user).not.toContain('Họp kín');
  });

  it('never sends a fact that holds a contact detail or a bare link to the model, alone or split over neighbouring facts', async () => {
    await customerMeeting(
      -100,
      'Họp khách 0901 234 567',
      {
        summary: [
          // Two clean lines in front: the meeting is cut at 12 facts, and the last two facts kept that the guard does not hold are left out (#9150), so these two are what is given beside the decision.
          'Khách cần giao nhanh hơn',
          'Khách hỏi về bảo hành',
          'Khách chê giá cao.',
          'Gọi khách theo số 0901234567',
          'Xem https://example.test/gia',
          'Nhắn số 0901\u200B234567 giúp',
          // A number or an address cut at a line break of the summary holds nothing in either half.
          'Chốt xong, gọi 0901',
          '234567',
          'SĐT 0912',
          '345 678',
          'Liên hệ 028',
          '38221234',
          'Email lan@',
          'congty.vn',
          // Bare links, alone.
          'Xem congty.vn/gia',
          'Mở bit.ly/abc',
          'Báo giá ở congty.com.vn',
        ].join('\n'),
        // Neighbouring decisions, and neighbouring item titles (an item title is a row of its own).
        decisions: ['Gửi báo giá cho khach@example.com', 'Gọi 0901 234 567 để chốt', 'Giảm giá cho khách', 'Gọi 0987', '654321 nhé'],
        items: ['Gọi 0977', '123456'],
      },
      { link: 'party' },
    );
    await voice('nam');
    expect(modelCalls).toBe(1);
    const facts = sent[0] as SentFact[];
    expect(facts.map((f) => f.text)).toEqual(['Giảm giá cho khách', 'Khách cần giao nhanh hơn', 'Khách hỏi về bảo hành']);
    for (const fact of facts) expect(fact.meeting).toBe(1);
    const given = withoutFenceIds((lastPrompt as unknown as { user: string }).user);
    for (const secret of ['0901', '234', '0912', '345', '028', '38221234', '0987', '654321', '0977', '123456', 'khach@example.com', 'lan@', 'congty', 'bit.ly', 'example.test', 'Gọi khách', 'Nhắn số', 'Liên hệ', 'SĐT', 'Họp khách']) expect(given, secret).not.toContain(secret);
  });

  it('leaves an action item flagged contact_in_title out of the read, as the org-wide minutes read does', async () => {
    const m = await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao.', items: ['Gửi báo giá bản mới'] }, { link: 'party' });
    await sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
       VALUES ($1, $2, $3, 'Việc có cờ liên lạc', '', NULL, '', NULL, 'published', 'suggested', NULL, false, 15, '["contact_in_title"]'::jsonb)`, [orgId, randomUUID(), m]);
    await voice('nam');
    expect((sent[0] as SentFact[]).map((f) => f.text)).toEqual(['Khách A chê giá cao.', 'Gửi báo giá bản mới']);
  });

  it('asks nothing when no customer meeting is in the window, and nothing when every fact holds a contact detail', async () => {
    const runs = (await resultRows()).length;
    expect(await voice('nam')).toEqual({ by: 'rules', why: null, themes: [], terms: [], meetings: 0, facts: 0, offered: 0, cut: false, dropped: 0 });
    await customerMeeting(-100, 'Họp khách A', { summary: 'Gọi khách theo số 0901234567', decisions: ['Gửi cho khach@example.com'] }, { link: 'party' });
    const out = await voice('nam');
    expect(out).toMatchObject({ by: 'rules', why: null, themes: [], meetings: 1, offered: 0 });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('counts the meetings behind a theme from its citations, drops what holds no citation or a figure the facts do not hold, and stores counts only', async () => {
    await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao hơn đối thủ.' }, { link: 'party' });
    await customerMeeting(-200, 'Họp khách B', { summary: 'Khách B chê giá cao.\nKhách B lo giao hàng chậm.' }, { link: 'party' });
    await customerMeeting(-300, 'Họp khách C', { summary: 'Khách C hỏi về hóa đơn điện tử.' }, { link: 'deal' });
    const before = (await resultRows()).length;
    const model = saying(() => [
      // The facts are numbered in rounds: 1 is meeting A, 2 and 4 are meeting B, 3 is meeting C. Lines 1, 2 and 4 are two meetings: two behind the theme, whatever the model says of a count.
      { text: 'Nhiều khách chê giá cao.', cites: [1, 2, 4] },
      { text: 'Khách hỏi về hóa đơn điện tử.', cites: [3] },
      { text: 'Khách chê giá cao.', cites: [99] },
      { text: 'Báo giá 150.000.000 đồng bị chê.', cites: [1] },
      { text: 'Hai khách chê giá cao.', cites: [1, 2] },
      { text: 'Khách chê giá cao.' },
    ]);
    const out = await voice('nam', { model });
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 3, facts: 4, offered: 4, cut: false, dropped: 4, terms: [] });
    expect(out.themes.map((t) => [t.text, t.count, t.meetings.map((m) => m.title)])).toEqual([
      ['Nhiều khách chê giá cao.', 2, ['Họp khách A', 'Họp khách B']],
      ['Khách hỏi về hóa đơn điện tử.', 1, ['Họp khách C']],
    ]);
    const rows = (await resultRows()).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ready');
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, meetings: 3, offered: 4, themes: 2, dropped: 4 });
    expect(JSON.stringify(rows)).not.toMatch(/giá cao|hóa đơn|Họp khách/u);
    expect(logged.join('\n')).not.toMatch(/giá cao|hóa đơn|Họp khách/u);
  });

  it('gives the code-only list of tracked words per customer meeting when no theme holds up, and names the reason when the call fails', async () => {
    await sqlAdmin('INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) VALUES ($1, $2, $3), ($1, $4, $3)', [orgId, 'giá', users.owner, 'giao hàng']);
    const idA = await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao, giá còn cao hơn đối thủ.\nKhách A cần giao hàng nhanh.' }, { link: 'party' });
    await customerMeeting(-200, 'Họp khách B', { summary: 'Khách B hỏi về hóa đơn.' }, { link: 'party' });
    const idC = await customerMeeting(-300, 'Họp khách C', { summary: 'Giảm giá cho khách C' }, { link: 'deal' });
    const before = (await resultRows()).length;
    const listed = (out: CustomerVoiceAnswer) => out.terms.map((r) => [r.meetingId, r.hits.map((h) => [h.term, h.count])]);
    const expected = [
      [idA, [['giá', 2], ['giao hàng', 1]]],
      [idC, [['giá', 1]]],
    ];

    // Every theme is dropped (a citation to nothing, a figure no fact holds): the code-only list stands, and the run's counts say so. "giá" is found with its marks only ("già" or "giả" do not count).
    const unusable = await voice('nam', { model: saying(() => [{ text: 'Khách chê giá.', cites: [99] }, { text: 'Báo giá 150.000.000 đồng.', cites: [1] }]) });
    expect(unusable).toMatchObject({ by: 'rules', why: 'unusable', themes: [], dropped: 2, meetings: 3 });
    expect(listed(unusable)).toEqual(expected);

    const throwing = (error: Error): ModelPort => ({ generate: async () => { throw error; } });
    expect(await voice('nam', { model: throwing(new CustomerVoiceModelError('timeout')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await voice('nam', { model: throwing(new Error('provider said Khách A chê giá')) })).toMatchObject({ by: 'rules', why: 'failed' });
    expect(await voice('nam', { model: { generate: async () => ({ text: 'Khách chê giá cao.', usage: { inputTokens: 1, outputTokens: 1 } }) } })).toMatchObject({ by: 'rules', why: 'failed' });
    const spent = await voice('nam', { model: throwing(new AiBudgetExhaustedError('org', null)) });
    expect(spent).toMatchObject({ by: 'rules', why: 'budget' });
    expect(listed(spent)).toEqual(expected);

    const rows = (await resultRows()).slice(before);
    expect(rows.map((r) => [r.status, r.error_code])).toEqual([
      ['ready', null],
      ['failed', 'CUSTOMER_VOICE_TIMEOUT'],
      ['failed', 'CUSTOMER_VOICE_FAILED'],
      ['failed', 'CUSTOMER_VOICE_UNPARSABLE'],
      ['failed', 'AI_BUDGET_EXHAUSTED'],
    ]);
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, meetings: 3, offered: 4, themes: 0, dropped: 2 });
    expect(logged.join('\n')).not.toMatch(/Khách A|giá cao|hóa đơn/u);
  });

  it('works with AI off: the code-only list is shown with no run and no call, whatever switch is off', async () => {
    await sqlAdmin('INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) VALUES ($1, $2, $3)', [orgId, 'giá', users.owner]);
    const id = await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao.' }, { link: 'party' });
    const runs = (await resultRows()).length;
    setSummaryEnabled(false);
    const off = await voice('nam');
    expect(off).toMatchObject({ by: 'rules', why: 'off', themes: [], meetings: 1, offered: 1 });
    expect(off.terms.map((r) => [r.meetingId, r.title, r.hits])).toEqual([[id, 'Họp khách A', [{ term: 'giá', count: 1 }]]]);
    setSummaryEnabled(true);
    expect(await voice('nam', { model: null })).toMatchObject({ by: 'rules', why: 'off' });
    expect(await voice('nam', { meter: () => null })).toMatchObject({ by: 'rules', why: 'off' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('answers CUSTOMER_VOICE_BUSY over the rate limit, before the audited facts read and with no run and no call', async () => {
    await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao.' }, { link: 'party' });
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 200 });
    const first = await voice('nam', { budget });
    expect(first.by).toBe('vy');
    const runs = (await resultRows()).length;
    const audited = async () => Number((await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND audit_event::text LIKE '%meetings.customer_voice.facts%'`, [orgId])).rows[0]?.n);
    const reads = await audited();
    await expect(voice('nam', { budget })).rejects.toMatchObject({ code: 'CUSTOMER_VOICE_BUSY', status: 429 });
    expect(modelCalls).toBe(1);
    expect((await resultRows()).length).toBe(runs);
    expect(await audited()).toBe(reads);
  });

  it('says what one run costs when Vy may be asked, and that it may not with AI off', async () => {
    expect(await customerVoiceStatusOf({ ...deps(), price: { inputPerMTok: '1', outputPerMTok: '2' } }, orgId, asUser('nam'))).toMatchObject({ enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 450 } });
    expect((await customerVoiceStatusOf({ ...deps(), price: { inputPerMTok: '1', outputPerMTok: '2' } }, orgId, asUser('nam'))).estimate?.cost).toMatch(/^\d/);
    expect((await customerVoiceStatusOf(deps(), orgId, asUser('nam'))).estimate?.cost).toBeNull();
    setSummaryEnabled(false);
    expect(await customerVoiceStatusOf(deps(), orgId, asUser('nam'))).toMatchObject({ enabled: false, reason: 'off', estimate: null });
    setSummaryEnabled(true);
    expect(await customerVoiceStatusOf({ ...deps(), model: null }, orgId, asUser('nam'))).toMatchObject({ enabled: false, reason: 'off', estimate: null });
  });

  it('refuses a viewer, who reads no meeting through this route, before any run or call', async () => {
    await customerMeeting(-100, 'Họp khách A', { summary: 'Khách A chê giá cao.' }, { link: 'party' });
    const runs = (await resultRows()).length;
    await expect(voice('view')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
  });

  it('spreads the 60 facts Vy is given over the month and says so when facts were left out', async () => {
    // 15 customer meetings of 5 facts are 75 facts: Vy is given 60, four of each meeting, and the answer says it cut and how many were not given.
    for (let i = 0; i < 15; i += 1) await customerMeeting(-100 - i, `Họp khách ${i + 1}`, { summary: Array.from({ length: 5 }, (_, j) => `Ý ${j + 1} của khách ${i + 1}`).join('\n') }, { link: 'party' });
    const out = await voice('nam');
    const given = sent[0] as SentFact[];
    expect(given).toHaveLength(60);
    expect(new Set(given.map((f) => f.meeting)).size).toBe(15);
    expect(out).toMatchObject({ meetings: 15, facts: 75, offered: 60, cut: true });
  });

  it('reads at most the cap of facts of one meeting, leaves out the last two it kept (they may be the first pieces of a number cut off) and says it cut', async () => {
    const lines = Array.from({ length: 15 }, (_, i) => `Ý kiến số ${i + 1} của khách`);
    await customerMeeting(-100, 'Họp khách dài', { summary: lines.join('\n') }, { link: 'party' });
    const out = await voice('nam');
    expect((sent[0] as SentFact[]).length).toBe(10);
    expect(out).toMatchObject({ meetings: 1, offered: 10, cut: true });
  });

  it('does not let the cap cut a phone number in the middle: the half before the cut is left out with it (and the fact before it, #9150)', async () => {
    const lines = [...Array.from({ length: 11 }, (_, i) => `Ý kiến số ${i + 1} của khách`), 'Gọi 0912', '345 678', 'Khách cần giao nhanh'];
    await customerMeeting(-100, 'Họp khách dài', { summary: lines.join('\n') }, { link: 'party' });
    const out = await voice('nam');
    const given = (sent[0] as SentFact[]).map((f) => f.text);
    expect(given).toHaveLength(10);
    expect(given.join('\n')).not.toContain('0912');
    expect(out).toMatchObject({ meetings: 1, cut: true });
  });

  it('includes NULL started_at customer meetings via coalesce(started_at, created_at) with m.id desc tie-breaking (#10274)', async () => {
    const createLiveParty = async (name: string): Promise<string> =>
      (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, name])).rows[0]?.id as string;
    const insertRawMeeting = async (opts: { id: string; title: string; startedAt: string | null; createdAt: string; summary: string }): Promise<void> => {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, created_at)
         VALUES ($1, $2, $3, 'vi', $4, NULL, NULL, $5, 'org', 'ready', 'told_at_start', $5, now(), '1.0', current_date + 20, current_date + 365, $6)`,
        [orgId, opts.id, opts.title, opts.startedAt, users.rec, opts.createdAt],
      );
      const partyId = await createLiveParty(`Khách ${opts.title}`);
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)`, [orgId, opts.id, partyId, users.rec]);
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, '[]'::jsonb, 'manual', 'published')`, [orgId, opts.id, opts.summary]);
    };

    const recentCreatedAt = iso(-30);
    const oldCreatedAt = iso(-40 * DAY);
    const tiedAt = iso(-120);
    const recentNullId = randomUUID();
    const oldNullId = randomUUID();
    const tieSmallId = '00000000-0000-4000-8000-000000000001';
    const tieLargeId = 'ffffffff-ffff-4000-8000-ffffffffffff';

    await insertRawMeeting({ id: recentNullId, title: 'Họp nhập tay không có giờ bắt đầu', startedAt: null, createdAt: recentCreatedAt, summary: 'Khách mới góp ý về tốc độ xử lý.' });
    await insertRawMeeting({ id: oldNullId, title: 'Họp cũ không có giờ bắt đầu', startedAt: null, createdAt: oldCreatedAt, summary: 'Khách cũ quá hạn 30 ngày.' });
    await insertRawMeeting({ id: tieSmallId, title: 'Họp trùng mốc nhỏ', startedAt: tiedAt, createdAt: tiedAt, summary: 'Khách mốc trùng UUID nhỏ.' });
    await insertRawMeeting({ id: tieLargeId, title: 'Họp trùng mốc lớn', startedAt: null, createdAt: tiedAt, summary: 'Khách mốc trùng UUID lớn.' });

    const facts = await rawFacts('nam');
    expect(facts.empty).toBe(false);
    expect(facts.cut).toBe(false);
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([recentNullId, tieLargeId, tieSmallId]);
    expect(facts.meetings[0]?.startedAt).toBe(new Date(recentCreatedAt).toISOString());
    expect(facts.meetings[0]?.startedAt.startsWith('1970-')).toBe(false);
    expect(facts.meetings[1]?.startedAt).toBe(new Date(tiedAt).toISOString());
    expect(facts.meetings[2]?.startedAt).toBe(new Date(tiedAt).toISOString());

    const out = await voice('nam');
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 3, facts: 3, offered: 3, cut: false });
    const given = (lastPrompt as unknown as { user: string }).user;
    expect(given).not.toContain('quá hạn 30 ngày');
    expect(given).not.toContain('1970-01-01');
    expect(logged.join('\n')).not.toMatch(/tốc độ xử lý|mốc trùng|quá hạn/u);
  });

  it('excludes meetings linked only to directly or canonically PDPL-erased parties while keeping live and deal links (#10274)', async () => {
    const createParty = async (name: string, opts: { duplicateOf?: string; erased?: boolean } = {}): Promise<string> => {
      const id = (
        await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of, erased_at)
           VALUES ($1, $2, 'organization', $3, CASE WHEN $4 THEN now() ELSE NULL END)
           RETURNING id`,
          [orgId, name, opts.duplicateOf ?? null, opts.erased ?? false],
        )
      ).rows[0]?.id as string;
      return id;
    };
    const seedLinkedMeeting = async (offsetMinutes: number, title: string, summary: string, links: Array<{ partyId?: string; dealId?: string }>): Promise<string> => {
      const id = await seedMeeting('rec', offsetMinutes, { title });
      for (const link of links) {
        if (link.partyId !== undefined) {
          await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)`, [orgId, id, link.partyId, users.rec]);
        } else if (link.dealId !== undefined) {
          await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)`, [orgId, id, link.dealId, users.rec]);
        }
      }
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, '[]'::jsonb, 'manual', 'published')`, [orgId, id, summary]);
      return id;
    };

    const directErased = await createParty('Đã xóa trực tiếp', { erased: true });
    const canonErased = await createParty('Đã xóa gốc', { erased: true });
    const dupOfErased = await createParty('Bản trùng của khách đã xóa', { duplicateOf: canonErased, erased: false });
    const canonLive = await createParty('Khách còn hoạt động', { erased: false });
    const dupOfLive = await createParty('Bản trùng của khách sống', { duplicateOf: canonLive, erased: false });

    const excludedDirect = await seedLinkedMeeting(-10, 'Họp khách xóa trực tiếp', 'Nội dung bí mật khách xóa trực tiếp.', [{ partyId: directErased }]);
    const excludedMerged = await seedLinkedMeeting(-20, 'Họp khách xóa qua gộp', 'Nội dung bí mật khách xóa qua gộp.', [{ partyId: dupOfErased }]);
    const includedDupLive = await seedLinkedMeeting(-30, 'Họp khách gộp còn sống', 'Khách gộp còn sống hỏi về bảo hành.', [{ partyId: dupOfLive }]);
    const includedErasedPlusDeal = await seedLinkedMeeting(-40, 'Họp vừa xóa khách vừa gắn deal', 'Khách gắn deal cần báo giá nhanh.', [{ partyId: directErased }, { dealId: randomUUID() }]);
    const includedBareDeal = await seedLinkedMeeting(-50, 'Họp chỉ gắn deal', 'Khách deal hỏi về tiến độ giao.', [{ dealId: randomUUID() }]);

    const facts = await rawFacts('nam');
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([includedDupLive, includedErasedPlusDeal, includedBareDeal]);
    expect(facts.meetings.map((m) => m.meetingId)).not.toContain(excludedDirect);
    expect(facts.meetings.map((m) => m.meetingId)).not.toContain(excludedMerged);
    expect(facts.cut).toBe(false);

    const out = await voice('nam');
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 3, facts: 3, offered: 3, cut: false });
    const given = (lastPrompt as unknown as { user: string }).user;
    expect(given).not.toContain('xóa trực tiếp');
    expect(given).not.toContain('xóa qua gộp');
    expect(logged.join('\n')).not.toMatch(/xóa trực tiếp|xóa qua gộp|bảo hành/u);
  });

  it('prevents empty published meetings from starving the 40-meeting cap or falsely flipping cut (#10274)', async () => {
    // 45 newer empty published customer meetings (exceeds the 40-meeting cap): blank whitespace, headings-only,
    // contact_in_title-flagged action item only, and unflagged contact-detail action item only.
    for (let i = 0; i < 45; i += 1) {
      const kind = i % 4;
      if (kind === 0) {
        await customerMeeting(-10 - i, `Họp trống trắng ${i + 1}`, { summary: '   \n\t  ', decisions: [] }, { link: 'party' });
      } else if (kind === 1) {
        await customerMeeting(-10 - i, `Họp chỉ tiêu đề ${i + 1}`, { summary: '## Tóm tắt\n-   \n### Hành động\n> ', decisions: ['   '] }, { link: 'party' });
      } else if (kind === 2) {
        const mId = await customerMeeting(-10 - i, `Họp chỉ việc cờ liên lạc ${i + 1}`, { summary: '## Tóm tắt' }, { link: 'party' });
        await sqlAdmin(
          `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags)
           VALUES ($1, $2, $3, 'Việc có cờ liên lạc', '', NULL, '', NULL, 'published', 'suggested', NULL, false, 15, '["contact_in_title"]'::jsonb)`,
          [orgId, randomUUID(), mId],
        );
      } else {
        await customerMeeting(-10 - i, `Họp chỉ việc chứa SĐT ${i + 1}`, { summary: '## Tóm tắt', items: ['Gọi khách 0901234567'] }, { link: 'party' });
      }
    }

    // 40 older real customer meetings should all fit within the 40-meeting cap with cut = false.
    const realIds: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      realIds.push(await customerMeeting(-200 - i, `Họp thật ${i + 1}`, { summary: `Khách phản hồi thật số ${i + 1}.` }, { link: 'party' }));
    }

    const exactlyForty = await rawFacts('nam');
    expect(exactlyForty.empty).toBe(false);
    expect(exactlyForty.meetings).toHaveLength(40);
    expect(exactlyForty.meetings.map((m) => m.meetingId)).toEqual(realIds);
    expect(exactlyForty.cut).toBe(false);

    // Trailing empty meetings older than the 40 real meetings must still keep cut = false.
    for (let i = 0; i < 5; i += 1) {
      await customerMeeting(-400 - i, `Họp trống đuôi ${i + 1}`, { summary: '## Kết luận\n-  ' }, { link: 'party' });
    }
    const withTrailingEmpty = await rawFacts('nam');
    expect(withTrailingEmpty.meetings).toHaveLength(40);
    expect(withTrailingEmpty.meetings.map((m) => m.meetingId)).toEqual(realIds);
    expect(withTrailingEmpty.cut).toBe(false);

    // Adding a 41st real meeting flips cut = true while keeping the 40 newest real meetings.
    const fortyFirstId = await customerMeeting(-500, 'Họp thật 41', { summary: 'Khách phản hồi thật số 41.' }, { link: 'party' });
    const overflowed = await rawFacts('nam');
    expect(overflowed.meetings).toHaveLength(40);
    expect(overflowed.meetings.map((m) => m.meetingId)).toEqual(realIds);
    expect(overflowed.meetings.map((m) => m.meetingId)).not.toContain(fortyFirstId);
    expect(overflowed.cut).toBe(true);
  });

  it('bounds action_item reads per meeting without UUID starvation and filters unflagged contact items while keeping summary/decisions for factsHeldBack (#10274)', async () => {
    const oldSmallUuid = '00000000-0000-4000-8000-000000000010';
    const newLargeUuid = 'ffffffff-ffff-4000-8000-fffffffffff0';
    const seedFixedMeeting = async (id: string, offsetMinutes: number, title: string, summary: string, decisions: string[]): Promise<void> => {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, $3, 'vi', $4, $5, 3600, $6, 'org', 'ready', 'told_at_start', $6, now(), '1.0', current_date + 20, current_date + 365)`,
        [orgId, id, title, iso(offsetMinutes), iso(offsetMinutes + 60), users.rec],
      );
      const partyId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, `Khách ${title}`])).rows[0]?.id as string;
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)`, [orgId, id, partyId, users.rec]);
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, $4::jsonb, 'manual', 'published')`, [orgId, id, summary, JSON.stringify(decisions)]);
    };

    // Older meeting with smallest UUID has 2,050 published action items (exceeded old global LIMIT 2001).
    await seedFixedMeeting(oldSmallUuid, -200, 'Họp cũ nhiều việc', '## Tóm tắt', []);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, stage, status, task_id, tainted, transcript_seconds, flags, created_at)
       SELECT $1, $2, 'Việc cũ số ' || g::text || ' cần theo dõi', '', NULL, '', NULL, 'published', 'suggested', NULL, false, 15, '[]'::jsonb, now() - ((2100 - g) * interval '1 second')
       FROM pg_catalog.generate_series(1, 2050) AS g`,
      [orgId, oldSmallUuid],
    );

    // Newer meeting with largest UUID has contact details in summary/decision (kept for downstream factsHeldBack)
    // plus unflagged contact-detail action items (dropped at read time) and a clean action item (must not be starved).
    await seedFixedMeeting(newLargeUuid, -100, 'Họp mới cần giữ việc', 'Gọi khách theo số 0901234567\nKhách cần giao sớm.', ['Gửi cho khach@example.com']);
    await addItem(newLargeUuid, 'Gọi khách 0912 345 678 ngay');
    await addItem(newLargeUuid, 'Xem https://example.test/bao-gia');
    await addItem(newLargeUuid, 'Chuẩn bị hợp đồng mẫu cho khách');

    const facts = await rawFacts('nam');
    expect(facts.cut).toBe(true);
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([newLargeUuid, oldSmallUuid]);
    const newer = facts.meetings[0];
    expect(newer?.facts).toEqual([
      'Gửi cho khach@example.com',
      'Gọi khách theo số 0901234567',
      'Khách cần giao sớm.',
      'Chuẩn bị hợp đồng mẫu cho khách',
    ]);
    expect(newer?.facts.join('\n')).not.toContain('0912');
    expect(newer?.facts.join('\n')).not.toContain('example.test');
    expect(facts.meetings[1]?.facts).toHaveLength(12);

    // Downstream factsHeldBack still strips the contact-detail summary/decision lines before calling Vy.
    const out = await voice('nam');
    expect(out).toMatchObject({ by: 'vy', why: null, meetings: 2, cut: true });
    const givenFacts = (sent[0] as SentFact[]).map((f) => f.text);
    expect(givenFacts).toContain('Khách cần giao sớm.');
    expect(givenFacts).toContain('Chuẩn bị hợp đồng mẫu cho khách');
    const promptUser = (lastPrompt as unknown as { user: string }).user;
    for (const secret of ['0901234567', '0912', 'khach@example.com', 'example.test']) expect(promptUser, secret).not.toContain(secret);
    expect(logged.join('\n')).not.toMatch(/0901234567|0912|khach@example\.com|example\.test/u);
  });

  it('retains AI-off keyword tracker hits when trailing digit/@ popping leaves facts empty (#10274)', async () => {
    await sqlAdmin('INSERT INTO ludy_meetings.tracker_term (org_id, term, created_by) VALUES ($1, $2, $3), ($1, $4, $3)', [orgId, 'giá', users.owner, 'giao hàng']);
    const lines = [
      ...Array.from({ length: 11 }, (_, i) => `Khách hỏi giá gói ${i + 1}`),
      'Khách nhắc giao hàng @',
      'Khách hỏi giá tiếp theo',
    ];
    const meetingId = await customerMeeting(-100, 'Họp khách toàn dòng số', { summary: lines.join('\n') }, { link: 'party' });

    const facts = await rawFacts('nam');
    expect(facts.empty).toBe(false);
    expect(facts.cut).toBe(true);
    expect(facts.meetings).toHaveLength(1);
    expect(facts.meetings[0]).toMatchObject({
      meetingId,
      cut: true,
    });
    expect(facts.meetings[0]?.facts).toHaveLength(12);
    expect(facts.meetings[0]?.hits).toHaveLength(2);
    expect(facts.meetings[0]?.hits).toEqual(
      expect.arrayContaining([
        { term: 'giá', count: 12 },
        { term: 'giao hàng', count: 1 },
      ]),
    );

    const runsBefore = (await resultRows()).length;
    setSummaryEnabled(false);
    const off = await voice('nam');
    expect(off).toMatchObject({ by: 'rules', why: 'off', themes: [], meetings: 1, facts: 12, offered: 0, cut: true, dropped: 0 });
    expect(off.terms).toEqual([
      {
        meetingId,
        title: 'Họp khách toàn dòng số',
        heldAt: facts.meetings[0]?.startedAt,
        hits: [
          { term: 'giá', count: 12 },
          { term: 'giao hàng', count: 1 },
        ],
      },
    ]);
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runsBefore);

    // Even with AI enabled, zero eligible facts after leaveOutCutEdge skip the model call cleanly while still returning the code-only tracker hits.
    setSummaryEnabled(true);
    const aiOnNoFacts = await voice('nam');
    expect(aiOnNoFacts).toMatchObject({ by: 'rules', why: null, themes: [], meetings: 1, facts: 12, offered: 0, cut: true, dropped: 0 });
    expect(aiOnNoFacts.terms).toEqual(off.terms);
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runsBefore);
    expect(logged.join('\n')).not.toMatch(/Họp khách toàn dòng số|Khách hỏi giá/u);
  });
});
