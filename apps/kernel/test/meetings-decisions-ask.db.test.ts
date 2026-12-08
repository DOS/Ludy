// SPDX-License-Identifier: AGPL-3.0-only
// Real-DB tests for "Hỏi Vy về các quyết định" (Meetings #6257 slice 2): CANARY isolation across attendees-only, cross-org, draft-only, retention-expired, and out-of-scope meetings;
// balanced selection across up to 8 meetings / 40 decisions; grounded citations & first-cited `sources` ordering; counts-only `member_vy_result.body` & sensitive audit row (no question/answer stored);
// AI off, vy.use forbidden, kill switches, budget exhaustion, DraftBudget rate limit + refund on 0 matches, and `VY_RUN_NOT_LIVE` discard with `hits` fallback.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { DecisionAskAnswer, DecisionAskInput, DecisionAskLines } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { askStatusOf, runMeetingDecisionsAsk, type MeetingAskDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3_600_000;

const vnDay = (offset: number): string => new Date(Date.now() + VN_MS + offset * DAY_MS).toISOString().slice(0, 10);
const vnInstant = (day: string, hour = 9): string => new Date(Date.parse(`${day}T00:00:00Z`) - VN_MS + hour * 3_600_000).toISOString();

suite('ask Vy about published decisions (#6257 slice 2)', () => {
  const dbName = `ludy_test_decisions_ask_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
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

  let modelCalls = 0;
  let lastData: { question: string; decisions: Array<{ n: number; meeting: string; date: string; position: number; text: string }> } | null = null;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );

  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastData = null;
    setSummaryEnabled(true);
  });

  const answering = (pick: (decisions: Array<{ n: number; meeting: string; date: string; position: number; text: string }>) => Array<{ text: string; cites: unknown[] }>): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      const data = /<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}';
      lastData = JSON.parse(data) as NonNullable<typeof lastData>;
      return { text: JSON.stringify({ sentences: pick(lastData.decisions) }), usage: { inputTokens: 100, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingAskDeps> = {}): MeetingAskDeps => ({
    runtime,
    model: answering((decisions) => [{ text: decisions[0]?.text ?? 'Có một quyết định.', cites: [decisions[0]?.n] }]),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    timeoutMs: 2000,
    ...over,
  });
  const ask = (who: string, input: DecisionAskInput, over: Partial<MeetingAskDeps> = {}, targetOrg = orgId): Promise<DecisionAskAnswer> =>
    runMeetingDecisionsAsk(deps(over), targetOrg, asUser(who), input);
  const askLines = (who: string, input: DecisionAskInput, targetOrg = orgId) =>
    runtime.query<DecisionAskLines>('meetings.decisions.ask_lines', input, { actor: asUser(who), orgId: targetOrg });

  async function meeting(
    over: {
      daysAgo?: number;
      hour?: number;
      visibility?: 'attendees' | 'org';
      readers?: string[];
      title?: string;
      seriesId?: string | null;
      decisions?: unknown[];
      draft?: unknown[];
      org?: string;
      recorder?: string;
      retention?: string;
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    const org = over.org ?? orgId;
    const recorder = over.recorder ?? 'recorder';
    const held = vnInstant(vnDay(-(over.daysAgo ?? 1)), over.hour ?? 9);
    const retention = over.retention ?? 'current_date + 365';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $5, 'vi', $4::timestamptz, $4::timestamptz + interval '1 hour', 3600, $3, $6, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, ${retention}, $7)`,
      [org, id, users[recorder], held, over.title ?? `Họp ${id.slice(0, 4)}`, over.visibility ?? 'org', over.seriesId ?? null],
    );
    for (const who of over.readers ?? []) {
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [org, randomUUID(), id, users[who]]);
    }
    if (over.decisions !== undefined) await insertResult(id, 'published', over.decisions, org);
    if (over.draft !== undefined) await insertResult(id, 'draft', over.draft, org);
    return id;
  }

  async function insertResult(meetingId: string, stage: 'draft' | 'published', decisions: unknown[], org = orgId): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted) VALUES ($1, $2, $3, 'Tóm tắt', $4::jsonb, 'manual', $5, false)`,
      [org, randomUUID(), meetingId, JSON.stringify(decisions), stage],
    );
  }

  async function link(meetingId: string, column: 'deal_id' | 'project_id', targetId: string): Promise<void> {
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, ${column}, created_by) VALUES ($1, $2, $3, $4, $5)`, [orgId, randomUUID(), meetingId, targetId, users.recorder]);
  }

  const resultRows = async () =>
    (
      await sqlAdmin<{ status: string; feature: string; subject_type: string; body: string | null; error_code: string | null }>(
        `SELECT status, feature, subject_type, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.ask' ORDER BY created_at`,
        [orgId],
      )
    ).rows;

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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    setSummaryEnabled(true);
    for (const key of ['owner', 'admin', 'recorder', 'attendee', 'outsider', 'viewer', 'foreign']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'dec-ask', subject: key, email: `${key}@dec-ask.test`, name: key });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Hỏi Quyết Định')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('foreign'), 'Công ty Khác')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.admin, users.recorder, users.attendee, users.outsider, users.viewer],
    );
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [otherOrgId, users.recorder]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = ANY($1::uuid[])', [[orgId, otherOrgId]]);
    await sqlAdmin('DELETE FROM ludy_kernel.member_vy_result WHERE org_id = ANY($1::uuid[])', [[orgId, otherOrgId]]);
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

  it('CANARY: isolates attendees-only, draft-only, expired-retention, cross-org, and non-reader decisions from the model and answer', async () => {
    const visible = await meeting({ daysAgo: 2, title: 'Họp công khai', visibility: 'org', decisions: ['CanaryAlpha đồng ý chiết khấu 8% cho hợp đồng năm'] });
    await meeting({
      daysAgo: 1,
      title: 'Họp kín ban giám đốc',
      visibility: 'attendees',
      readers: [],
      decisions: ['CanaryAlpha CANARY-PRIVATE-9911 chiết khấu bí mật 40%'],
      draft: ['CanaryAlpha CANARY-DRAFT-9922 chiết khấu nháp 50%'],
    });
    await meeting({
      daysAgo: 1,
      title: 'Họp nháp của người ghi',
      visibility: 'org',
      draft: ['CanaryAlpha CANARY-RECORDER-DRAFT-9933 không công bố'],
    });
    await meeting({
      daysAgo: 10,
      title: 'Họp hết hạn lưu văn bản',
      visibility: 'org',
      retention: 'current_date - 1',
      decisions: ['CanaryAlpha CANARY-EXPIRED-9944 đã hết hạn'],
    });
    await meeting({
      org: otherOrgId,
      recorder: 'foreign',
      daysAgo: 1,
      title: 'Họp công ty khác',
      visibility: 'org',
      decisions: ['CanaryAlpha CANARY-FOREIGN-9955 của công ty khác'],
    });

    // Even the recorder never sees their unpublished draft in decisions.ask_lines.
    const recLines = await askLines('recorder', { question: 'CanaryAlpha chiết khấu bao nhiêu?' });
    expect(recLines.lines.some((l) => l.text.includes('CANARY-RECORDER-DRAFT-9933'))).toBe(false);
    expect(recLines.lines.some((l) => l.text.includes('CANARY-DRAFT-9922'))).toBe(false);

    // An attendee / member who does not read the attendees-only meeting never leaks any CANARY token.
    const out = await ask('attendee', { question: 'CanaryAlpha chiết khấu bao nhiêu?' }, {
      model: answering((decisions) => [{ text: 'CanaryAlpha đồng ý chiết khấu 8% cho hợp đồng năm.', cites: [decisions[0]?.n] }]),
    });
    expect(out.state).toBe('answered');
    expect(out.sources).toHaveLength(1);
    expect(out.sources[0]).toMatchObject({ meetingId: visible, meetingTitle: 'Họp công khai', position: 1 });
    expect(JSON.stringify(lastData)).not.toContain('CANARY-');
    expect(JSON.stringify(out)).not.toContain('CANARY-');

    // A viewer is refused by role access before any read.
    await expect(refuses(ask('viewer', { question: 'CanaryAlpha chiết khấu bao nhiêu?' }))).resolves.toBe('FORBIDDEN');
    // An org-level non-reader of an attendees-only meeting gets zero lines when only private meetings exist.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, visible]);
    modelCalls = 0;
    const none = await ask('outsider', { question: 'CanaryAlpha chiết khấu bao nhiêu?' });
    expect(none).toEqual({ state: 'none', errorCode: null, sentences: [], sources: [], hits: [], dropped: 0 });
    expect(modelCalls).toBe(0);
  });

  it('applies scope filters (seriesId, dealId, projectId, from, to) and balances general questions across up to 8 meetings / 40 decisions', async () => {
    const seriesA = randomUUID();
    const seriesB = randomUUID();
    const dealA = randomUUID();
    const projectA = randomUUID();
    const m1 = await meeting({ daysAgo: 5, title: 'Họp Series A', seriesId: seriesA, decisions: ['ScopeFilter chốt gói 10 triệu'] });
    const m2 = await meeting({ daysAgo: 3, title: 'Họp Series B', seriesId: seriesB, decisions: ['ScopeFilter CANARY-WRONG-SERIES 99 triệu'] });
    await link(m1, 'deal_id', dealA);
    await link(m2, 'project_id', projectA);

    const bySeries = await ask('attendee', { question: 'ScopeFilter chốt bao nhiêu?', seriesId: seriesA });
    expect(bySeries.state).toBe('answered');
    expect(bySeries.sources.map((s) => s.meetingId)).toEqual([m1]);
    expect(JSON.stringify(lastData)).not.toContain('CANARY-WRONG-SERIES');

    const byDeal = await askLines('attendee', { question: 'ScopeFilter chốt bao nhiêu?', dealId: dealA });
    expect(byDeal.lines.map((l) => l.meetingId)).toEqual([m1]);

    const byProject = await askLines('attendee', { question: 'ScopeFilter chốt bao nhiêu?', projectId: projectA });
    expect(byProject.lines.map((l) => l.meetingId)).toEqual([m2]);

    const byRange = await askLines('attendee', { question: 'ScopeFilter chốt bao nhiêu?', from: vnDay(-5), to: vnDay(-4) });
    expect(byRange.lines.map((l) => l.meetingId)).toEqual([m1]);

    // General question (only stop words -> words.length === 0) across 10 meetings with 8 decisions each: balanced and capped at 40 decisions across at most 8 meetings.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]);
    for (let i = 0; i < 10; i += 1) {
      await meeting({
        daysAgo: i + 1,
        title: `Họp chung ${i + 1}`,
        decisions: Array.from({ length: 8 }, (_, k) => `Quyết định chung ${i + 1}.${k + 1}`),
      });
    }
    const general = await askLines('attendee', { question: 'Có gì không?' });
    expect(general.lines).toHaveLength(40);
    expect(new Set(general.lines.map((l) => l.meetingId)).size).toBe(8);
  });

  it('orders sources in first-cited order, keeps hits fallback on none/failed, stores counts-only body and sensitive audit row without question text', async () => {
    const mOlder = await meeting({ daysAgo: 4, title: 'Họp 1', decisions: ['SecretOrder01 chốt giá 15 triệu', '   '] });
    const mNewer = await meeting({ daysAgo: 1, title: 'Họp 2', decisions: ['SecretOrder01 chốt giao hàng ngày 20/11'] });

    const out = await ask('attendee', { question: 'SecretOrder01 là gì?' }, {
      model: answering((decisions) => [
        // Cite newer decision first (decisions[0] = mNewer), then older decision (decisions[1] = mOlder), plus an ungrounded invented sentence that gets dropped.
        { text: 'Giao hàng ngày 20/11.', cites: [decisions[0]?.n] },
        { text: 'Giá chốt là 15 triệu.', cites: [decisions[1]?.n] },
        { text: 'Xem https://evil.invalid/pay ngay.', cites: [decisions[0]?.n] },
      ]),
    });
    expect(out.state).toBe('answered');
    expect(out.dropped).toBe(1);
    expect(out.sentences).toEqual([
      { text: 'Giao hàng ngày 20/11.', sources: [0] },
      { text: 'Giá chốt là 15 triệu.', sources: [1] },
    ]);
    expect(out.sources.map((s) => s.meetingId)).toEqual([mNewer, mOlder]);

    // Counts-only body stored in member_vy_result; question/answer nowhere in ludy_kernel or logs.
    const rows = await resultRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ready', feature: 'meetings.ask', subject_type: 'meetings.ask' });
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, lines: 2, sentences: 2, sources: 2, dropped: 1 });

    const tables = await sqlAdmin<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'ludy_kernel' AND table_type = 'BASE TABLE' ORDER BY 1, 2`,
    );
    for (const t of tables.rows) {
      const found = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ${t.table_schema}.${t.table_name} x WHERE x::text LIKE '%SecretOrder01%'`);
      expect(Number(found.rows[0]?.n), `${t.table_schema}.${t.table_name}`).toBe(0);
    }
    expect(logged.join('\n')).not.toContain('SecretOrder01');
    const audit = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.decisions.ask_lines'`, [orgId]);
    expect(Number(audit.rows[0]?.n)).toBeGreaterThan(0);

    // None fallback when all sentences are dropped keeps hits.
    const droppedAll = await ask('attendee', { question: 'SecretOrder01 là gì?' }, {
      model: answering((decisions) => [{ text: 'Giá chốt là 99 triệu.', cites: [decisions[0]?.n] }]),
    });
    expect(droppedAll.state).toBe('none');
    expect(droppedAll.dropped).toBe(1);
    expect(droppedAll.hits).toHaveLength(2);

    // Failed fallback keeps hits.
    const failed = await ask('attendee', { question: 'SecretOrder01 là gì?' }, {
      model: { generate: async () => { throw new AiBudgetExhaustedError('org', null); } },
    });
    expect(failed).toMatchObject({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', sentences: [], sources: [], dropped: 0 });
    expect(failed.hits).toHaveLength(2);
  });

  it('enforces AI off, vy.use, kill switches, budget exhaustion, rate limit with 0-match refund, and VY_RUN_NOT_LIVE discard', async () => {
    await meeting({ daysAgo: 1, title: 'Họp trạng thái', decisions: ['GateCheck99 đồng ý thanh toán 10 triệu'] });

    setSummaryEnabled(false);
    expect(await askStatusOf({ runtime, price: undefined, model: deps().model, meter: () => meter }, orgId, asUser('attendee'))).toEqual({ enabled: false, reason: 'off', estimate: null });
    expect(await refuses(ask('attendee', { question: 'GateCheck99 là gì?' }))).toBe('ASK_OFF');
    setSummaryEnabled(true);

    expect(await refuses(ask('attendee', { question: 'GateCheck99 là gì?' }, { model: null }))).toBe('ASK_OFF');

    // Kill switch (org and module)
    const killId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'meetings', $2) RETURNING id`,
        [orgId, users.owner],
      )
    ).rows[0]?.id as string;
    try {
      expect(await refuses(ask('attendee', { question: 'GateCheck99 là gì?' }))).toBe('AI_BUDGET_EXHAUSTED');
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND id = $2`, [orgId, killId]);
    }

    // vy.use forbidden
    await exec('owner', 'kernel.member.permission.set', { userId: users.outsider, permission: 'vy.use', allowed: false });
    expect(await refuses(ask('outsider', { question: 'GateCheck99 là gì?' }))).toBe('VY_NOT_ALLOWED');

    // Module budget exhausted
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by) VALUES ($1, 'module', 'meetings', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'meetings'), true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await refuses(ask('attendee', { question: 'GateCheck99 là gì?' }))).toBe('AI_BUDGET_EXHAUSTED');
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    // DraftBudget refunds slot when lines.length === 0, and enforces per-user limit when lines exist
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 100 });
    expect(await ask('attendee', { question: 'KhôngCóTừNàoKhớpHết999?' }, { budget })).toMatchObject({ state: 'none', hits: [] });
    expect((await ask('attendee', { question: 'GateCheck99 là gì?' }, { budget })).state).toBe('answered');
    expect(await refuses(ask('attendee', { question: 'GateCheck99 là gì?' }, { budget }))).toBe('ASK_BUSY');
    expect(modelCalls).toBe(1);

    // VY_RUN_NOT_LIVE when run ends before store discards the answer and returns AI_STOPPED with hits
    let cancelledModelCalls = 0;
    const cancelledModel: ModelPort = {
      generate: async () => {
        cancelledModelCalls += 1;
        const running = await sqlAdmin<{ id: string }>(
          `SELECT id FROM ludy_kernel.ai_run WHERE org_id = $1 AND status = 'running' ORDER BY started_at DESC LIMIT 1`,
          [orgId],
        );
        const runId = running.rows[0]?.id as string;
        await exec('attendee', 'kernel.member_vy.run.cancel', { runId });
        return { text: JSON.stringify({ sentences: [{ text: 'GateCheck99 đồng ý thanh toán 10 triệu.', cites: [1] }] }), usage: { inputTokens: 10, outputTokens: 5 } };
      },
    };
    const stopped = await ask('attendee', { question: 'GateCheck99 là gì?' }, { model: cancelledModel });
    expect(stopped).toMatchObject({ state: 'failed', errorCode: 'AI_STOPPED', sentences: [], sources: [], dropped: 0 });
    expect(stopped.hits).toHaveLength(1);
    expect(cancelledModelCalls).toBe(1);
    expect(modelCalls).toBe(1);
  });

  it('widens secondary passes in meetings.decisions.ask_lines so older higher-ranked matches behind >15 newer partial matches surface first (#6370)', async () => {
    const olderStrong = await meeting({
      daysAgo: 20,
      title: 'Họp cũ khớp 3 từ',
      decisions: ['PassAlpha01 PassBeta02 PassDelta chốt điều khoản cũ'],
    });
    for (let d = 1; d <= 3; d += 1) {
      await meeting({
        daysAgo: d,
        title: `Họp mới ${d}`,
        decisions: [
          ...Array.from({ length: 6 }, (_, i) => `PassAlpha01 mục mới ${d}.${i + 1}`),
          ...Array.from({ length: 6 }, (_, i) => `PassBeta02 mục mới ${d}.${i + 1}`),
        ],
      });
    }

    const res = await askLines('attendee', { question: 'PassAlpha01 PassBeta02 PassGamma PassDelta là gì?' });
    expect(res.lines).toHaveLength(37);
    expect(res.lines[0]?.meetingId).toBe(olderStrong);
    expect(res.lines[0]?.text).toBe('PassAlpha01 PassBeta02 PassDelta chốt điều khoản cũ');

    // Even when pass 1 fills 40 rows of a single keyword, pass 2 still runs and surfaces a higher-ranked older match.
    const olderSecondary = await meeting({
      daysAgo: 25,
      title: 'Họp cũ khớp pass 2',
      decisions: ['StarveBeta02 StarveGamma chốt ngân sách cũ'],
    });
    for (let d = 1; d <= 2; d += 1) {
      await meeting({
        daysAgo: d,
        title: `Họp mới Starve ${d}`,
        decisions: Array.from({ length: 20 }, (_, i) => `StarveAlpha01 mục mới ${d}.${i + 1}`),
      });
    }

    const secondaryRes = await askLines('attendee', { question: 'StarveAlpha01 StarveBeta02 StarveGamma là gì?' });
    expect(secondaryRes.lines).toHaveLength(40);
    expect(secondaryRes.lines[0]?.meetingId).toBe(olderSecondary);
    expect(secondaryRes.lines[0]?.text).toBe('StarveBeta02 StarveGamma chốt ngân sách cũ');
  });
  // #7574: an attendees-only meeting reached through a deal or a project is read by Vy only for its real readers.
  it('reads the decisions of an attendees-only meeting through a deal or a project only for its recorder and readers (#7574)', async () => {
    const deal = randomUUID();
    const project = randomUUID();
    const m = await meeting({ visibility: 'attendees', readers: ['attendee'], decisions: ['LinkedPrivate đồng ý chiết khấu 7% cho khách'] });
    await link(m, 'deal_id', deal);
    await link(m, 'project_id', project);
    for (const scope of [{ dealId: deal }, { projectId: project }]) {
      expect((await askLines('attendee', { question: 'LinkedPrivate chiết khấu bao nhiêu?', ...scope })).lines.map((l) => l.meetingId)).toEqual([m]);
      expect((await askLines('recorder', { question: 'LinkedPrivate chiết khấu bao nhiêu?', ...scope })).lines.map((l) => l.meetingId)).toEqual([m]);
      expect((await askLines('outsider', { question: 'LinkedPrivate chiết khấu bao nhiêu?', ...scope })).lines).toEqual([]);
    }
    // And the answer: the outsider's Vy is given nothing of it.
    expect(await ask('outsider', { question: 'LinkedPrivate chiết khấu bao nhiêu?', dealId: deal })).toMatchObject({ state: 'none', sources: [], hits: [] });
    expect(modelCalls).toBe(0);
  });

  // #7574: the recorder's real delete takes the decisions out of the lines Vy reads.
  it('leaves nothing for Vy to read of a meeting the recorder deletes with the real command (#7574)', async () => {
    const m = await meeting({ daysAgo: 1, decisions: ['DelCheck55 đồng ý thanh toán 12 triệu'] });
    expect((await askLines('attendee', { question: 'DelCheck55 là gì?' })).lines.map((l) => l.meetingId)).toEqual([m]);
    await exec('recorder', 'meetings.meeting.delete', { meetingId: m });
    expect((await askLines('attendee', { question: 'DelCheck55 là gì?' })).lines).toEqual([]);
    expect(await ask('attendee', { question: 'DelCheck55 là gì?' })).toMatchObject({ state: 'none', sources: [], hits: [] });
    expect(modelCalls).toBe(0);
  });

  // #7574: every switch that stops Vy stops this one before a model call: the org's, and the operator's global one for AI.
  it('stops at the org kill switch and at the operator global AI switch, with no model call (#7574)', async () => {
    await meeting({ daysAgo: 1, title: 'Họp công tắc', decisions: ['SwitchCheck77 đồng ý thanh toán 10 triệu'] });
    const killId = (
      await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'org', '*', $2) RETURNING id`, [orgId, users.owner])
    ).rows[0]?.id as string;
    try {
      expect(await refuses(ask('attendee', { question: 'SwitchCheck77 là gì?' }))).toBe('AI_BUDGET_EXHAUSTED');
      expect(modelCalls).toBe(0);
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = engaged_by WHERE org_id = $1 AND id = $2`, [orgId, killId]);
    }
    await sqlAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', true, 'thử', 'ops')`);
    try {
      expect(await refuses(ask('attendee', { question: 'SwitchCheck77 là gì?' }))).toBe('AI_BUDGET_EXHAUSTED');
      expect(modelCalls).toBe(0);
    } finally {
      await sqlAdmin(`SELECT ludy_kernel.global_kill_switch_set('ai', false, 'xong', 'ops')`);
    }
    // Released, the same question is answered.
    expect((await ask('attendee', { question: 'SwitchCheck77 là gì?' })).state).toBe('answered');
  });
});
