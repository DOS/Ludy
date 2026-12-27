// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for the chat recap of published minutes (#8896):
//   - readers only (a non-reader, even the org owner, and an expired text date get 404; a viewer is refused); the recorder reads it too
//   - refuses unpublished and redacted minutes with 0 model calls
//   - the code-built recap (decisions, then "• title (owner, date)") works with AI off, and leaves out a draft item, an item flagged contact_in_title and a decision with a phone number
//   - the facts are gated like the start, dismissed items stay out, the item read is bounded and concurrent starts are serialized (#10451)
//   - the prompt holds the published decisions and items only (never the summary, a transcript, a draft, a note), a failed check falls back to the code-built list, counts only are stored, no prose is logged
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { REDACTION_MARK_BY_KIND } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { chatRecapStatusOf, runMeetingChatRecap, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SECRET_TRANSCRIPT = 'Nội dung bản ghi riêng: khách hàng đồng ý chiết khấu bí mật 45% nếu ký tuần này.';
const SECRET_DRAFT = 'Bản nháp riêng của người ghi: chưa chốt thưởng nhóm 999 triệu.';
const SECRET_NOTES = 'Ghi chú riêng tư của người ghi không được phép rò rỉ.';
const SECRET_SUMMARY = 'Tóm tắt đã công bố nhưng không được gửi cho mô hình trong bản tóm tắt cho nhóm chat.';
const DRAFT_ITEM = 'Việc nháp riêng chưa công bố';
const LINK_ITEM = 'Liên hệ khách qua https://example.com/lien-he';
const PHONE_DECISION = 'Gọi 0901234567 để chốt đối tác.';

suite('chat recap of published minutes (#8896)', () => {
  const dbName = `ludy_test_chat_recap_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string; status?: number }) ?? { code: 'ERR' });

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
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    setSummaryEnabled(true);
  });

  let modelReply = '';
  let lastPrompt: { system: string; user: string; feature?: string | undefined; expected?: { inputTokens: number; outputTokens: number } | undefined } | null = null;
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = prompt;
      return { text: modelReply, usage: { inputTokens: 200, outputTokens: 80 } };
    },
  };
  const noopMeter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model,
    meter: () => noopMeter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    timeoutMs: 2000,
    ...over,
  });

  async function seedMeeting(opts: { published?: boolean; redacted?: boolean; expired?: boolean; onlyContact?: boolean } = {}) {
    const meetingId = randomUUID();
    const retentionExpr = opts.expired ? 'current_date - 1' : 'current_date + 365';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Giao ban sản phẩm', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, ${retentionExpr})`,
      [orgId, meetingId, users.recorder],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)', [
      orgId,
      randomUUID(),
      meetingId,
      users.reader,
      randomUUID(),
      users.otherReader,
    ]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       VALUES ($1, $2, $3, 'Thu Lan', $4, 0, 15, 'draft', false)`,
      [orgId, randomUUID(), meetingId, SECRET_TRANSCRIPT],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
       VALUES ($1, $2, $3, '[]'::jsonb, 'manual', 'draft')`,
      [orgId, meetingId, SECRET_DRAFT],
    );
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body) VALUES ($1, $2, $3, $4)`, [orgId, randomUUID(), meetingId, SECRET_NOTES]);
    if (opts.published !== false) {
      const decisions = opts.redacted
        ? [`Liên hệ ${REDACTION_MARK_BY_KIND.email} để nhận báo giá.`]
        : opts.onlyContact
          ? [PHONE_DECISION]
          : ['Chốt ngân sách chiến dịch tháng 12.', 'Giữ lịch phát hành vào thứ sáu.', PHONE_DECISION];
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, $3, $4::jsonb, 'manual', 'published')`,
        [orgId, meetingId, SECRET_SUMMARY, JSON.stringify(decisions)],
      );
      if (!opts.onlyContact) await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds, flags)
         VALUES
           ($1, $2, $3, 'Gửi báo giá cho khách A', 'Lan', null, 'thứ năm', 'published', 'suggested', null, false, 10, '[]'::jsonb),
           ($1, $4, $3, 'Rà soát tài liệu ra mắt', 'chị Văn Hùng', null, 'thứ sáu', 'published', 'suggested', null, false, 20, '[]'::jsonb),
           ($1, $5, $3, $7, 'Lan', null, 'tuần tới', 'published', 'suggested', null, false, 30, '["contact_in_title"]'::jsonb),
           ($1, $6, $3, $8, 'Lan', null, 'tuần tới', 'draft', 'suggested', null, false, 40, '[]'::jsonb)`,
        [orgId, randomUUID(), meetingId, randomUUID(), randomUUID(), randomUUID(), LINK_ITEM, DRAFT_ITEM],
      );
    }
    return { meetingId };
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'reader', 'otherReader', 'outsider', 'viewer']) {
      const displayName = key === 'recorder' ? 'Thu Lan' : key === 'reader' ? 'Văn Hùng' : key === 'otherReader' ? 'Minh Anh' : key;
      users[key] = await upsertIdentity(db, { issuer: 'chat-recap', subject: key, email: `${key}@chat-recap.test`, name: displayName });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Nhanh')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'viewer')`,
      [orgId, users.recorder, users.reader, users.otherReader, users.outsider, users.viewer],
    );
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const FULL = [
    '• Chốt ngân sách chiến dịch tháng 12.',
    '• Giữ lịch phát hành vào thứ sáu.',
    '• Gửi báo giá cho khách A (Lan, thứ năm)',
    '• Rà soát tài liệu ra mắt (chị Văn Hùng, thứ sáu)',
  ];

  it('enforces row visibility, refuses unpublished and redacted minutes, and builds the recap in code even when AI is off', async () => {
    const { meetingId } = await seedMeeting();
    const unpub = await seedMeeting({ published: false });
    const redacted = await seedMeeting({ redacted: true });
    const onlyContact = await seedMeeting({ onlyContact: true });
    const expired = await seedMeeting({ expired: true });

    // A non-reader (even the org owner) and an expired text date are a 404; a viewer is refused; 0 model calls.
    expect(await refuses(chatRecapStatusOf(deps(), orgId, asUser('outsider'), meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(chatRecapStatusOf(deps(), orgId, asUser('owner'), meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('outsider'), { meetingId }))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(exec('outsider', 'meetings.chat_recap.start', { meetingId }))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(chatRecapStatusOf(deps(), orgId, asUser('reader'), expired.meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(chatRecapStatusOf(deps(), orgId, asUser('viewer'), meetingId))).not.toBeNull();
    expect(await refuses(exec('viewer', 'meetings.chat_recap.start', { meetingId }))).not.toBeNull();

    // The readers and the recorder get the same code-built recap: the decisions, then each item as "• title (owner, date)".
    // Left out: the draft item, the item flagged contact_in_title, the decision with a phone number, and the published summary.
    for (const who of ['reader', 'otherReader', 'recorder']) {
      const status = await chatRecapStatusOf(deps(), orgId, asUser(who), meetingId);
      expect(status, who).toMatchObject({ meetingId, ready: true, notReadyReason: null, total: 4, available: true, reason: null });
      expect(status.lines, who).toEqual(FULL);
      expect(status.shortLines, who).toEqual(FULL.slice(0, 3));
    }

    // Unpublished and redacted minutes: nothing to recap, refused cleanly.
    expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), unpub.meetingId)).toMatchObject({ ready: false, notReadyReason: 'not_published', lines: [], shortLines: [], available: false });
    expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId: unpub.meetingId }))).toMatchObject({ code: 'CHAT_RECAP_NOT_PUBLISHED', status: 422 });
    expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), redacted.meetingId)).toMatchObject({ ready: false, notReadyReason: 'redacted', lines: [], available: false });
    expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId: redacted.meetingId }))).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });

    // Only a decision with a phone number: nothing is left to recap, so the status says so and no run is opened.
    expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), onlyContact.meetingId)).toMatchObject({ ready: false, notReadyReason: 'empty', lines: [], available: false });
    expect(await refuses(exec('reader', 'meetings.chat_recap.start', { meetingId: onlyContact.meetingId }))).toMatchObject({ code: 'CHAT_RECAP_EMPTY', status: 422 });
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId: onlyContact.meetingId })).toEqual({ state: 'none', errorCode: null, lines: [], total: 0, dropped: 0 });

    // AI off (the switch, or no model): the list is still there and Vy is not offered; asking for Vy's wording is refused.
    setSummaryEnabled(false);
    const off = await chatRecapStatusOf(deps({ model: null }), orgId, asUser('reader'), meetingId);
    expect(off).toMatchObject({ ready: true, available: false, reason: 'off', estimate: null });
    expect(off.lines).toEqual(FULL);
    expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId }))).toMatchObject({ code: 'CHAT_RECAP_OFF', status: 422 });
    setSummaryEnabled(true);
    expect(await refuses(runMeetingChatRecap(deps({ model: null }), orgId, asUser('reader'), { meetingId }))).toMatchObject({ code: 'CHAT_RECAP_OFF', status: 422 });
    expect(modelCalls).toBe(0);
  });

  it('refuses a caller without vy.use, a paused module and a spent hard budget with 0 model calls, and still gives the code-built list', async () => {
    const { meetingId } = await seedMeeting();

    await runtime.execute('kernel.member.permission.set', { userId: users.reader, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      const status = await chatRecapStatusOf(deps(), orgId, asUser('reader'), meetingId);
      expect(status).toMatchObject({ ready: true, available: false, reason: 'forbidden' });
      expect(status.lines).toEqual(FULL);
      expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId }))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.reader, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'paused' });
      expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'budget' });
      expect(await refuses(runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }
    expect(modelCalls).toBe(0);
  });

  it('gates the facts like the start, leaves out dismissed items, bounds the item read and serializes concurrent starts (#10451)', async () => {
    const { meetingId } = await seedMeeting();
    const onlyContact = await seedMeeting({ onlyContact: true });
    const facts = (who: string, id: string) => runtime.query<{ decisions: string[]; items: Array<{ title: string }> }>('meetings.chat_recap.facts', { meetingId: id }, { actor: asUser(who), orgId });

    // A dismissed item is in neither the code-built recap nor the facts, but a redaction mark on a dismissed item still blocks the recap.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds, flags, dismissed_by, dismissed_at)
       VALUES ($1, $2, $3, 'Việc đã bỏ qua không còn hiệu lực', 'Lan', null, 'thứ hai', 'published', 'dismissed', null, false, 5, '[]'::jsonb, $4, now())`,
      [orgId, randomUUID(), meetingId, users.recorder],
    );
    const status = await chatRecapStatusOf(deps(), orgId, asUser('reader'), meetingId);
    expect(status.lines).toEqual(FULL);
    const read = await facts('reader', meetingId);
    expect(read.items.map((i) => i.title)).toEqual(['Gửi báo giá cho khách A', 'Rà soát tài liệu ra mắt']);

    const redactedDismissed = await seedMeeting();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds, flags, dismissed_by, dismissed_at)
       VALUES ($1, $2, $3, $4, 'Lan', null, 'thứ hai', 'published', 'dismissed', null, false, 5, '[]'::jsonb, $5, now())`,
      [orgId, randomUUID(), redactedDismissed.meetingId, `Liên hệ ${REDACTION_MARK_BY_KIND.email.normalize('NFD')}`, users.recorder],
    );
    expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), redactedDismissed.meetingId)).toMatchObject({ ready: false, notReadyReason: 'redacted', lines: [] });
    expect(await refuses(facts('reader', redactedDismissed.meetingId))).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });
    expect(await refuses(exec('reader', 'meetings.chat_recap.start', { meetingId: redactedDismissed.meetingId }))).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });

    // The facts refuse an empty recap and every Vy gate, as the start does: a direct read never gets round them.
    expect(await refuses(facts('reader', onlyContact.meetingId))).toMatchObject({ code: 'CHAT_RECAP_EMPTY', status: 422 });
    setSummaryEnabled(false);
    expect(await refuses(facts('reader', meetingId))).toMatchObject({ code: 'CHAT_RECAP_OFF', status: 422 });
    // AI off still leaves the code-built status usable.
    expect(await chatRecapStatusOf(deps({ model: null }), orgId, asUser('reader'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'off' });
    setSummaryEnabled(true);
    await runtime.execute('kernel.member.permission.set', { userId: users.reader, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await refuses(facts('reader', meetingId))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.reader, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }
    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await refuses(facts('reader', meetingId))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    // Two starts at once by the same caller serialize under the per-(org, user) advisory lock and
    // kernel.member_vy.run.live check: strictly 1 opens a run and strictly 1 is refused with VY_RUN_BUSY (409).
    const both = await Promise.all(
      [0, 1].map(() =>
        exec<{ runId: string }>('reader', 'meetings.chat_recap.start', { meetingId }).then(
          (r) => ({ ok: true as const, runId: r.runId }),
          (e: unknown) => ({ ok: false as const, error: e as { code?: string; status?: number } }),
        ),
      ),
    );
    const started = both.filter((r) => r.ok);
    const refused = both.filter((r) => !r.ok);
    expect(started).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(typeof started[0]?.runId).toBe('string');
    expect(refused[0]?.error).toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
    // Close the single live run cleanly (proving it was not superseded) so the next test starts fresh.
    await exec('reader', 'kernel.member_vy.result.store', {
      runId: started[0]!.runId,
      outcome: { status: 'failed', errorCode: 'TEST_CLOSED' },
    });

    // Bounded read + overflow scan: > CHAT_RECAP_ACTION_ITEMS_LIMIT (200) published items still catch a
    // redaction mark on an overflow item past row 200 with 0 model calls.
    const big = await seedMeeting();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds, flags)
       SELECT $1, gen_random_uuid(), $2,
              CASE WHEN n = 205 THEN 'Liên hệ ' || $3 ELSE 'Việc phụ số ' || n END,
              'Lan', null, 'tuần tới', 'published', 'suggested', null, false, 100 + n, '[]'::jsonb
       FROM generate_series(1, 210) AS n`,
      [orgId, big.meetingId, REDACTION_MARK_BY_KIND.phone.normalize('NFD')],
    );
    expect(await chatRecapStatusOf(deps(), orgId, asUser('reader'), big.meetingId)).toMatchObject({ ready: false, notReadyReason: 'redacted', lines: [] });
    expect(await refuses(exec('reader', 'meetings.chat_recap.start', { meetingId: big.meetingId }))).toMatchObject({ code: 'CHAT_RECAP_REDACTED', status: 422 });
    expect(modelCalls).toBe(0);
  });

  it('sends the published decisions and items only, keeps Vy\'s checked lines, falls back to the code-built list when a check fails, stores counts only and logs no prose', async () => {
    const { meetingId } = await seedMeeting();
    const status = await chatRecapStatusOf(deps({ price: { inputPerMTok: '1.00', outputPerMTok: '2.00' } }), orgId, asUser('reader'), meetingId);
    expect(status.available).toBe(true);
    expect(status.estimate).toMatchObject({ inputTokens: 1500, outputTokens: 300 });

    const decision1 = 'Chốt ngân sách chiến dịch tháng 12.';
    const items = (await sqlAdmin<{ id: string; title: string }>(`SELECT id, title FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId])).rows;
    const quoteItem = items.find((i) => i.title.startsWith('Gửi báo giá'))?.id as string;

    modelReply = JSON.stringify({
      lines: [
        { text: decision1, cite: { kind: 'decision', index: 1 } },
        { text: 'Lan gửi báo giá cho khách A trước thứ năm.', cite: { kind: 'item', itemId: quoteItem } },
      ],
    });
    const answer = await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId });
    expect(answer).toEqual({
      state: 'written',
      errorCode: null,
      lines: [`• ${decision1}`, '• Lan gửi báo giá cho khách A trước thứ năm.'],
      total: 4,
      dropped: 0,
    });
    expect(modelCalls).toBe(1);
    expect(lastPrompt?.feature).toBe('meetings.chat_recap');
    expect(lastPrompt?.expected).toEqual({ inputTokens: 1500, outputTokens: 300 });
    // The prompt holds the published decisions and items only: never the summary, the draft, the transcript, a note, a draft item, a flagged item or a phone number.
    const sent = lastPrompt?.user ?? '';
    expect(sent).toContain(decision1);
    expect(sent).toContain('Rà soát tài liệu ra mắt');
    for (const secret of [SECRET_SUMMARY, SECRET_DRAFT, SECRET_TRANSCRIPT, SECRET_NOTES, DRAFT_ITEM, LINK_ITEM, 'example.com', PHONE_DECISION, '0901234567']) {
      expect(sent, secret).not.toContain(secret);
    }

    // The run stores counts only, under an ephemeral subject (never the meeting id).
    expect((await sqlAdmin('SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2', [orgId, meetingId])).rows).toHaveLength(0);
    const stored = await sqlAdmin<{ body: string | null; status: string }>(
      `SELECT r.body, r.status FROM ludy_kernel.member_vy_result r JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id WHERE r.org_id = $1 AND a.feature = 'meetings.chat_recap'`,
      [orgId],
    );
    expect(stored.rows.some((r) => r.status === 'ready' && r.body === JSON.stringify({ v: 1, lines: 2, dropped: 0, decisions: 2, items: 2, shorter: false }))).toBe(true);

    // One line that fails a check (a figure the minutes do not hold) empties the answer: the code-built list is returned instead, never a partial recap.
    modelReply = JSON.stringify({
      lines: [
        { text: decision1, cite: { kind: 'decision', index: 1 } },
        { text: 'Ngân sách được nâng lên 99.000.000 đ.', cite: { kind: 'decision', index: 1 } },
      ],
    });
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId })).toEqual({ state: 'fallback', errorCode: null, lines: FULL, total: 4, dropped: 1 });
    // A bare domain ("goo.gl/abc") is a link in the chat apps this text goes to: the line fails the check and the code-built list is returned.
    modelReply = JSON.stringify({ lines: [{ text: 'Chốt ngân sách chiến dịch tháng 12, chi tiết ở goo.gl/abc.', cite: { kind: 'decision', index: 1 } }] });
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId })).toEqual({ state: 'fallback', errorCode: null, lines: FULL, total: 4, dropped: 1 });
    // "Ngắn hơn": the short list, and a short answer from Vy.
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId, shorter: true })).toEqual({ state: 'fallback', errorCode: null, lines: FULL.slice(0, 3), total: 4, dropped: 1 });
    modelReply = JSON.stringify({ lines: [{ text: decision1, cite: { kind: 'decision', index: 1 } }] });
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId, shorter: true })).toMatchObject({ state: 'written', lines: [`• ${decision1}`] });
    expect(lastPrompt?.system).toContain('at most 3 short lines');

    // An answer that is not JSON falls back with a fixed code; an empty answer falls back without one.
    modelReply = 'not valid json';
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId })).toEqual({ state: 'fallback', errorCode: 'CHAT_RECAP_UNPARSABLE', lines: FULL, total: 4, dropped: 0 });
    modelReply = JSON.stringify({ lines: [] });
    expect(await runMeetingChatRecap(deps(), orgId, asUser('reader'), { meetingId })).toEqual({ state: 'fallback', errorCode: null, lines: FULL, total: 4, dropped: 0 });

    // No prose reached a log.
    const allLogs = logged.join('\n');
    expect(allLogs).not.toContain('chiến dịch');
    expect(allLogs).not.toContain('báo giá');
  });
});
