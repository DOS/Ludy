// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for the check of published minutes before they are shared (#9049):
//   - recorder only (a reader gets "not the recorder" and a 403 from the commands, a non-reader and an expired text date get 404, a viewer is refused)
//   - refuses unpublished minutes with 0 model calls; minutes left with nothing to read after the contact rule are "empty"
//   - the prompt holds the published lines only (never a draft, a transcript, a note, a draft item, a flagged item or a phone number)
//   - the model's answer is only numbers and categories: a valid one gives the published lines with a fixed category, a broken one is a failure (never "nothing found")
//   - the result row holds counts only; no prose reaches a log or an audit row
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
import { shareCheckStatusOf, runMeetingShareCheck, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { withoutFenceIds } from './meetings-prompt-text.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SECRET_TRANSCRIPT = 'Nội dung bản ghi riêng: khách hàng đồng ý chiết khấu bí mật 45% nếu ký tuần này.';
const SECRET_DRAFT = 'Bản nháp riêng của người ghi: chưa chốt thưởng nhóm 999 triệu.';
const SECRET_NOTES = 'Ghi chú riêng tư của người ghi không được phép rò rỉ.';
const SUMMARY = 'Họp giao ban sản phẩm tháng 12.';
const DRAFT_ITEM = 'Việc nháp riêng chưa công bố';
const LINK_ITEM = 'Liên hệ khách qua https://example.com/lien-he';
const PHONE_DECISION = 'Gọi 0901234567 để chốt đối tác.';

suite('share check of published minutes (#9049)', () => {
  const dbName = `ludy_test_share_check_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
        [orgId, meetingId, opts.onlyContact ? PHONE_DECISION : SUMMARY, JSON.stringify(decisions)],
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
      users[key] = await upsertIdentity(db, { issuer: 'share-check', subject: key, email: `${key}@share-check.test`, name: displayName });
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

  // The published lines Vy reads for a normal seed, numbered: the summary sentence, two decisions (the one with a phone number is kept out), two items (the one flagged contact_in_title is kept out).
  const LINES = [
    { n: 1, kind: 'summary', text: SUMMARY },
    { n: 2, kind: 'decision', text: 'Chốt ngân sách chiến dịch tháng 12.' },
    { n: 3, kind: 'decision', text: 'Giữ lịch phát hành vào thứ sáu.' },
    { n: 4, kind: 'item', text: 'Gửi báo giá cho khách A' },
    { n: 5, kind: 'item', text: 'Rà soát tài liệu ra mắt' },
  ] as const;
  const READY = { ready: true, notReadyReason: null, lines: 5, skipped: 2, more: false, available: true, reason: null };

  it('is for the recorder only: a reader is told it is not theirs, a non-reader and an expired date are a 404, a viewer is refused, and nothing is sent to the model', async () => {
    const { meetingId } = await seedMeeting();
    const unpub = await seedMeeting({ published: false });
    const onlyContact = await seedMeeting({ onlyContact: true });
    const expired = await seedMeeting({ expired: true });

    expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), meetingId)).toMatchObject({ meetingId, ...READY });
    for (const who of ['reader', 'otherReader']) {
      expect(await shareCheckStatusOf(deps(), orgId, asUser(who), meetingId), who).toMatchObject({ ready: false, notReadyReason: 'not_recorder', lines: 0, available: false });
      expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser(who), { meetingId })), who).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(await refuses(exec(who, 'meetings.share_check.start', { meetingId })), who).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(await refuses(runtime.query('meetings.share_check.facts', { meetingId }, { actor: asUser(who), orgId })), who).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    }
    // The owner of the org is not the recorder and does not read an attendees-only meeting: a 404, as for the minutes page.
    expect(await refuses(shareCheckStatusOf(deps(), orgId, asUser('owner'), meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(shareCheckStatusOf(deps(), orgId, asUser('outsider'), meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('outsider'), { meetingId }))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(shareCheckStatusOf(deps(), orgId, asUser('reader'), expired.meetingId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    // A viewer is refused by the role, on the read and on the command.
    expect(await refuses(shareCheckStatusOf(deps(), orgId, asUser('viewer'), meetingId))).not.toBeNull();
    expect(await refuses(exec('viewer', 'meetings.share_check.start', { meetingId }))).not.toBeNull();
    expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('viewer'), { meetingId }))).not.toBeNull();

    // Unpublished minutes, and minutes with only lines that hold a contact detail: nothing to read, refused cleanly, no run opened.
    expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), unpub.meetingId)).toMatchObject({ ready: false, notReadyReason: 'not_published', lines: 0, available: false });
    expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId: unpub.meetingId }))).toMatchObject({ code: 'SHARE_CHECK_NOT_PUBLISHED', status: 422 });
    expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), onlyContact.meetingId)).toMatchObject({ ready: false, notReadyReason: 'empty', lines: 0, available: false });
    expect(await runtime.query('meetings.share_check.facts', { meetingId: onlyContact.meetingId }, { actor: asUser('recorder'), orgId })).toMatchObject({
      meetingId: onlyContact.meetingId,
      lines: [],
    });
    expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId: onlyContact.meetingId }))).toMatchObject({ code: 'SHARE_CHECK_EMPTY', status: 422 });
    expect(await refuses(exec('recorder', 'meetings.share_check.start', { meetingId: onlyContact.meetingId }))).toMatchObject({ code: 'SHARE_CHECK_EMPTY', status: 422 });

    // AI off (the switch, or no model): the recorder is not offered the check and asking for it is refused.
    setSummaryEnabled(false);
    expect(await shareCheckStatusOf(deps({ model: null }), orgId, asUser('recorder'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'off', estimate: null });
    expect(await refuses(runtime.query('meetings.share_check.facts', { meetingId }, { actor: asUser('recorder'), orgId }))).toMatchObject({ code: 'SHARE_CHECK_OFF', status: 422 });
    expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId }))).toMatchObject({ code: 'SHARE_CHECK_OFF', status: 422 });
    setSummaryEnabled(true);
    expect(await refuses(runMeetingShareCheck(deps({ model: null }), orgId, asUser('recorder'), { meetingId }))).toMatchObject({ code: 'SHARE_CHECK_OFF', status: 422 });
    expect(modelCalls).toBe(0);
  });

  it('refuses a recorder without vy.use, a paused module and a spent hard budget with 0 model calls', async () => {
    const { meetingId } = await seedMeeting();

    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'forbidden' });
      expect(await refuses(runtime.query('meetings.share_check.facts', { meetingId }, { actor: asUser('recorder'), orgId }))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId }))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    const engaged = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'paused' });
      expect(await refuses(runtime.query('meetings.share_check.facts', { meetingId }, { actor: asUser('recorder'), orgId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: engaged.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`,
      [orgId, users.owner],
    );
    try {
      expect(await shareCheckStatusOf(deps(), orgId, asUser('recorder'), meetingId)).toMatchObject({ ready: true, available: false, reason: 'budget' });
      expect(await refuses(runtime.query('meetings.share_check.facts', { meetingId }, { actor: asUser('recorder'), orgId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
      expect(await refuses(runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId }))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }
    expect(modelCalls).toBe(0);
  });

  it('sends the published lines only, shows the flagged published lines with a fixed category, stores counts only and logs and audits no prose', async () => {
    const { meetingId } = await seedMeeting();
    const status = await shareCheckStatusOf(deps({ price: { inputPerMTok: '1.00', outputPerMTok: '2.00' } }), orgId, asUser('recorder'), meetingId);
    expect(status).toMatchObject({ ...READY });
    expect(status.estimate).toMatchObject({ inputTokens: 2000, outputTokens: 120 });

    modelReply = JSON.stringify({ flags: [{ index: 4, category: 'about_person' }, { index: 2, category: 'internal_price' }] });
    const answer = await runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId });
    expect(answer).toEqual({
      state: 'checked',
      errorCode: null,
      // In line order, the text is the published row's own, and the category is the model's pick from the fixed list.
      flags: [
        { n: 2, kind: 'decision', text: 'Chốt ngân sách chiến dịch tháng 12.', category: 'internal_price' },
        { n: 4, kind: 'item', text: 'Gửi báo giá cho khách A', category: 'about_person' },
      ],
      checked: 5,
      skipped: 2,
      more: false,
    });
    expect(modelCalls).toBe(1);
    expect(lastPrompt?.feature).toBe('meetings.share_check');
    expect(lastPrompt?.expected).toEqual({ inputTokens: 2000, outputTokens: 120 });
    // The prompt holds the published lines only: never the draft, the transcript, a note, a draft item, an item flagged contact_in_title or a phone number.
    const sent = lastPrompt?.user ?? '';
    for (const line of LINES) expect(sent, line.text).toContain(line.text);
    for (const secret of [SECRET_DRAFT, SECRET_TRANSCRIPT, SECRET_NOTES, DRAFT_ITEM, LINK_ITEM, 'example.com', PHONE_DECISION, '0901234567']) {
      expect(sent, secret).not.toContain(secret);
    }

    // The run stores counts only, under an ephemeral subject (never the meeting id): no line, no index, no flag.
    expect((await sqlAdmin('SELECT id FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2', [orgId, meetingId])).rows).toHaveLength(0);
    const stored = await sqlAdmin<{ body: string | null; status: string }>(
      `SELECT r.body, r.status FROM ludy_kernel.member_vy_result r JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id WHERE r.org_id = $1 AND a.feature = 'meetings.share_check'`,
      [orgId],
    );
    expect(stored.rows.some((r) => r.status === 'ready' && r.body === JSON.stringify({ v: 1, lines: 5, skipped: 2, flags: 2, byCategory: { internal_price: 1, about_person: 1 } }))).toBe(true);
    for (const row of stored.rows) {
      for (const prose of ['Chốt ngân sách', 'báo giá', 'Rà soát', SUMMARY]) expect(row.body ?? '', prose).not.toContain(prose);
    }

    // An empty valid answer is a checked answer with no flag (the screen says that is not a clearance), not a failure.
    modelReply = JSON.stringify({ flags: [] });
    expect(await runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId })).toEqual({ state: 'checked', errorCode: null, flags: [], checked: 5, skipped: 2, more: false });

    // No prose reached a log, and none reached an audit row (the audit holds ids and counts only), while the command did leave one.
    const allLogs = logged.join('\n');
    for (const prose of ['chiến dịch', 'báo giá', 'Rà soát']) expect(allLogs, prose).not.toContain(prose);
    const audited = await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND to_jsonb(a)::text LIKE '%meetings.share_check.start%'`, [orgId]);
    expect(audited.rows[0]?.n).toBeGreaterThan(0);
    for (const prose of ['Chốt ngân sách', 'Gửi báo giá', 'Rà soát tài liệu', SUMMARY]) {
      const leaked = await sqlAdmin<{ n: number }>(`SELECT count(*)::int AS n FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND to_jsonb(a)::text LIKE $2`, [orgId, `%${prose}%`]);
      expect(leaked.rows[0]?.n, prose).toBe(0);
    }
  });

  it('does not fail on a line full of emoji, and keeps a phone number split across sentences from the model', async () => {
    const { meetingId } = await seedMeeting();
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET summary = $3, decisions = $4::jsonb WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`, [
      orgId,
      meetingId,
      `Họp về giá.\nSĐT anh Nam: 090. 1234567. Chốt kế hoạch.\nLiên hệ 0902\n345678`,
      JSON.stringify(['😀'.repeat(200), 'Giữ lịch phát hành vào thứ sáu.']),
    ]);
    modelReply = JSON.stringify({ flags: [] });
    const answer = await runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId });
    expect(answer).toMatchObject({ state: 'checked', flags: [] });
    const sent = withoutFenceIds(lastPrompt?.user ?? '');
    for (const secret of ['090. 1234567', '1234567', '0902', '345678', 'SĐT anh Nam', 'Liên hệ']) expect(sent, secret).not.toContain(secret);
    // The summary paragraphs that hold a contact were kept out whole (the split phone, and the pair of lines): only "Họp về giá." of the summary was read, then the 2 decisions and 2 items.
    expect(answer.checked).toBe(5);
    expect(answer.skipped).toBeGreaterThanOrEqual(5);
  });

  it('says "could not check" for an answer that breaks a rule, never "nothing found"', async () => {
    const { meetingId } = await seedMeeting();
    const failed = { state: 'failed', errorCode: 'SHARE_CHECK_UNPARSABLE', flags: [], checked: 5, skipped: 2, more: false };
    for (const reply of [
      'not valid json',
      JSON.stringify({ flags: [{ index: 9, category: 'other' }] }),
      JSON.stringify({ flags: [{ index: 0, category: 'other' }] }),
      JSON.stringify({ flags: [{ index: 2, category: 'secret' }] }),
      JSON.stringify({ flags: [{ index: 2, category: 'other' }, { index: 2, category: 'people_hr' }] }),
      JSON.stringify({ flags: [{ index: 2, category: 'other', reason: 'Xem goo.gl/x' }] }),
      JSON.stringify({ flags: Array.from({ length: 9 }, () => ({ index: 2, category: 'other' })) }),
      JSON.stringify({ lines: [] }),
    ]) {
      modelReply = reply;
      expect(await runMeetingShareCheck(deps(), orgId, asUser('recorder'), { meetingId }), reply).toEqual(failed);
    }
    // A failed run is closed as failed, with counts only and no prose.
    const rows = await sqlAdmin<{ status: string; body: string | null }>(
      `SELECT r.status, r.body FROM ludy_kernel.member_vy_result r JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id WHERE r.org_id = $1 AND a.feature = 'meetings.share_check'`,
      [orgId],
    );
    expect(rows.rows.some((r) => r.status === 'failed')).toBe(true);
    for (const row of rows.rows) expect(row.body ?? '', 'no prose').not.toContain('goo.gl');
  });
});
