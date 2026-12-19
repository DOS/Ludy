// SPDX-License-Identifier: AGPL-3.0-only
// Route-level PostgreSQL integration suite for #5129 (L32: draft minutes from typed notes for an unrecorded meeting):
//   - recorder-only access (403 non-recorder reader, 404 org non-reader/expired, 403 non-member stranger); notes still editable/manual with AI off
//   - gates (has_transcript, no_notes, redacted, off, vy.use denied, kill switch paused, budget exhausted/projected overflow, DraftBudget 429, mid-run AI_STOPPED) fail safely
//   - prompt sends numbered note lines, attendee display names (names only), and org glossary; zero cross-meeting/transcript/CANARY leakage
//   - deterministic check drops bad citations/ungrounded numbers/contacts and blanks ungrounded assignees while keeping grounded VND amounts
//   - stores the checked proposal in the run's private member_vy_result under the meeting, logs no prose, and never auto-saves or auto-publishes meeting_result/action_item
//   - the apply command (#5787, #5789, #5884): the run's stored proposal (never text from the request) lands as TAINTED draft rows that name the run (the publish gate and the badge see them), in one transaction, a draft of the recorder's own
//     is replaced only on their confirmation, a retry writes nothing twice, and the audit row holds counts only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { metered } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { REDACTION_MARK_BY_KIND } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { memberMeter } from '../src/ai-meter.ts';
import { notesMinutesStatusOf, runMeetingNotesMinutes, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_OTHER_MEETING = 'CANARY_OTHER_MEETING_TEXT_DO_NOT_LEAK_9911';

const refuses = async (p: Promise<unknown>): Promise<{ code?: string; status?: number } | null> => {
  try {
    await p;
    return null;
  } catch (e: unknown) {
    const err = e as { code?: string; status?: number };
    return { ...(err.code ? { code: err.code } : {}), ...(err.status !== undefined ? { status: err.status } : {}) };
  }
};

suite('meetings.notesMinutes route (#5129, L32)', () => {
  const dbName = `ludy_test_notes_minutes_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let orgId = '';
  const users = { owner: '', recorder: '', reader: '', outsider: '', stranger: '' };
  const asUser = (key: keyof typeof users) => ({ type: 'user' as const, userId: users[key], aal: 'aal1' as const });
  const asMfa = (key: keyof typeof users) => ({
    type: 'user' as const,
    userId: users[key],
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const logged: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];
  let modelCalls = 0;
  let onBeforeModelReturn: (() => Promise<void>) | null = null;
  let nextResponse = JSON.stringify({
    summary: 'Nhóm trao đổi kế hoạch quý 4 với ngân sách 15.000.000 đ.',
    decisions: [{ text: 'Chốt ngân sách chiến dịch 15.000.000 đ.', noteLine: 1 }],
    items: [{ title: 'Gửi báo giá cho khách trước thứ Sáu', who: 'Văn Hùng', when: 'thứ Sáu', noteLine: 2 }],
  });
  const capturedPrompts: Array<{ system: string; user: string; feature?: string; expected?: { inputTokens: number; outputTokens: number } }> = [];

  const stubModel: ModelPort = {
    generate: async (_who, prompt) => {
      capturedPrompts.push({
        system: prompt.system,
        user: prompt.user,
        ...(prompt.feature ? { feature: prompt.feature } : {}),
        ...(prompt.expected ? { expected: prompt.expected } : {}),
      });
      return metered(
        'meetings.notes_minutes',
        async () => {
          modelCalls += 1;
          if (onBeforeModelReturn) await onBeforeModelReturn();
          return { text: nextResponse, usage: { inputTokens: 310, outputTokens: 120 } };
        },
        undefined,
        prompt.expected,
      );
    },
  };

  afterEach(() => {
    logged.length = 0;
    capturedPrompts.length = 0;
    modelCalls = 0;
    onBeforeModelReturn = null;
    setSummaryEnabled(true);
    nextResponse = JSON.stringify({
      summary: 'Nhóm trao đổi kế hoạch quý 4 với ngân sách 15.000.000 đ.',
      decisions: [{ text: 'Chốt ngân sách chiến dịch 15.000.000 đ.', noteLine: 1 }],
      items: [{ title: 'Gửi báo giá cho khách trước thứ Sáu', who: 'Văn Hùng', when: 'thứ Sáu', noteLine: 2 }],
    });
  });

  const deps = (overrides: { model?: ModelPort | null; budget?: DraftBudget; price?: MeetingBriefDeps['price'] } = {}): MeetingBriefDeps => {
    const price = overrides.price ?? { inputPerMTok: '0.15', outputPerMTok: '0.60' };
    return {
      runtime,
      model: overrides.model === undefined ? stubModel : overrides.model,
      meter: (actor) => memberMeter(runtime, actor, { price }),
      budget: overrides.budget ?? new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
      price,
    };
  };

  const sqlAdmin = async <T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[] = []) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<T>(text, values);
    } finally {
      await client.end();
    }
  };

  // Waits until some backend of the test database waits for a lock (a start, apply, or edit behind an open transaction).
  const waitForLockWait = async (): Promise<number> => {
    let waiting = 0;
    for (let i = 0; i < 100 && waiting === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      waiting = Number((await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]?.n ?? 0);
    }
    return waiting;
  };

  const seedUnrecordedMeeting = async (
    opts: { noteBody?: string | null; withTranscript?: boolean; expired?: boolean; language?: 'vi' | 'en' } = {},
  ): Promise<string> => {
    const meetingId = randomUUID();
    const retentionExpr = opts.expired ? 'current_date - 1' : 'current_date + 365';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Trao đổi trực tiếp không ghi âm', $3, '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $4, 'attendees', 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, ${retentionExpr})`,
      [orgId, meetingId, opts.language ?? 'vi', users.recorder],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [
      orgId,
      randomUUID(),
      meetingId,
      users.reader,
    ]);
    if (opts.noteBody !== null && opts.noteBody !== undefined) {
      await sqlAdmin(`INSERT INTO ludy_meetings.meeting_note (org_id, id, meeting_id, body) VALUES ($1, $2, $3, $4)`, [
        orgId,
        randomUUID(),
        meetingId,
        opts.noteBody,
      ]);
    }
    if (opts.withTranscript) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
         VALUES ($1, $2, $3, 'Thu Lan', 'Nội dung băng ghi âm đã bóc băng.', 0, 15, 'draft', false)`,
        [orgId, randomUUID(), meetingId],
      );
    }
    return meetingId;
  };

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const u = new URL(ADMIN!);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    pools.push(pool);
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      const displayName = key === 'recorder' ? 'Thu Lan' : key === 'reader' ? 'Văn Hùng' : key;
      users[key] = await upsertIdentity(db, {
        issuer: 'notes-minutes',
        subject: key,
        email: `${key}@notes-minutes.test`,
        name: displayName,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Không Ghi Âm')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, users.recorder, users.reader, users.outsider],
    );
    await runtime.execute('meetings.glossary.add', { term: 'LudyApp' }, { actor: asMfa('owner'), orgId });

    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      const orig = console[level].bind(console);
      spies.push(
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
          orig(...args);
        }),
      );
    }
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

  it('enforces recorder-only, visibility, retention, zero-transcript, notes, redaction, AI-off/vy.use/paused/budget/DraftBudget gates with 0 model calls', async () => {
    const cleanId = await seedUnrecordedMeeting({ noteBody: 'Chốt ngân sách chiến dịch 15.000.000 đ.\nVăn Hùng gửi báo giá trước thứ Sáu.' });
    const expiredId = await seedUnrecordedMeeting({ noteBody: 'Ghi chú đã hết hạn lưu trữ.', expired: true });
    const withTranscriptId = await seedUnrecordedMeeting({ noteBody: 'Ghi chú nhưng đã có băng.', withTranscript: true });
    const noNotesId = await seedUnrecordedMeeting({ noteBody: null });
    const whitespaceNotesId = await seedUnrecordedMeeting({ noteBody: '   \n\t  ' });
    const redactedId = await seedUnrecordedMeeting({ noteBody: `Gọi khách qua ${REDACTION_MARK_BY_KIND.phone}` });
    const erasedId = await seedUnrecordedMeeting({ noteBody: 'Ghi chú đã xóa: [đã xóa]' });

    // Non-recorder reader, org non-reader outsider (404), non-member stranger (403), expired text retention (404)
    const readerStatus = await notesMinutesStatusOf(deps(), orgId, asUser('reader'), cleanId);
    expect(readerStatus).toMatchObject({ available: false, reason: 'not_recorder' });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('reader'), cleanId))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await refuses(notesMinutesStatusOf(deps(), orgId, asUser('outsider'), cleanId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('outsider'), cleanId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(notesMinutesStatusOf(deps(), orgId, asUser('stranger'), cleanId))).toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('stranger'), cleanId))).toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
    expect(await refuses(notesMinutesStatusOf(deps(), orgId, asUser('recorder'), expiredId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), expiredId))).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Has transcript / no notes / redacted / erased
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), withTranscriptId)).toMatchObject({ available: false, reason: 'has_transcript' });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), withTranscriptId))).toMatchObject({ code: 'NOTES_MINUTES_HAS_TRANSCRIPT', status: 422 });
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), noNotesId)).toMatchObject({ available: false, reason: 'no_notes' });
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), whitespaceNotesId)).toMatchObject({ available: false, reason: 'no_notes' });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), noNotesId))).toMatchObject({ code: 'NOTES_MINUTES_NO_NOTES', status: 422 });
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), redactedId)).toMatchObject({ available: false, reason: 'redacted' });
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), erasedId)).toMatchObject({ available: false, reason: 'redacted' });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), redactedId))).toMatchObject({ code: 'NOTES_MINUTES_REDACTED', status: 422 });

    // AI off
    setSummaryEnabled(false);
    expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), cleanId)).toMatchObject({ available: false, reason: 'off', estimate: null });
    expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), cleanId))).toMatchObject({ code: 'NOTES_MINUTES_OFF', status: 422 });
    setSummaryEnabled(true);
    expect(await notesMinutesStatusOf(deps({ model: null }), orgId, asUser('recorder'), cleanId)).toMatchObject({ available: false, reason: 'off', estimate: null });
    expect(await refuses(runMeetingNotesMinutes(deps({ model: null }), orgId, asUser('recorder'), cleanId))).toMatchObject({ code: 'NOTES_MINUTES_OFF', status: 422 });

    // vy.use denied
    await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
    try {
      expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), cleanId)).toMatchObject({ available: false, reason: 'forbidden' });
      expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), cleanId))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    } finally {
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
    }

    // Kill switch paused
    const killed = await runtime.execute<{ killSwitchId: string }>('kernel.agent.kill_switch.engage', { scope: 'module', target: 'meetings' }, { actor: asMfa('owner'), orgId });
    try {
      expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), cleanId)).toMatchObject({ available: false, reason: 'paused' });
      expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), cleanId))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await runtime.execute('kernel.agent.kill_switch.release', { id: killed.killSwitchId }, { actor: asMfa('owner'), orgId });
    }

    // Budget exhausted at 0 and projected-cost overflow
    await sqlAdmin(`INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0', 80, true, $2)`, [orgId, users.owner]);
    try {
      expect(await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), cleanId)).toMatchObject({ available: false, reason: 'budget' });
      expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), cleanId))).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    await sqlAdmin(`INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by) VALUES ($1, 'org', '*', '0.000500', 80, true, $2)`, [orgId, users.owner]);
    try {
      const overflowOut = await runMeetingNotesMinutes(
        deps({ price: { inputPerMTok: '3.00', outputPerMTok: '15.00' } }),
        orgId,
        asUser('recorder'),
        cleanId,
      );
      expect(overflowOut).toEqual({
        state: 'failed',
        runId: null,
        errorCode: 'AI_BUDGET_EXHAUSTED',
        summary: '',
        decisions: [],
        items: [],
        dropped: 0,
      });
    } finally {
      await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
    }

    // DraftBudget 429 NOTES_MINUTES_BUSY
    const busyBudget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 10 });
    const held = busyBudget.take(orgId, users.recorder);
    expect(held.allowed).toBe(true);
    try {
      expect(await refuses(runMeetingNotesMinutes(deps({ budget: busyBudget }), orgId, asUser('recorder'), cleanId))).toMatchObject({
        code: 'NOTES_MINUTES_BUSY',
        status: 429,
      });
    } finally {
      if (held.allowed) held.release();
    }

    expect(modelCalls).toBe(0);
  });

  it('isolates notes per meeting, cites lines, drops bad outputs, stores the checked proposal privately, and never auto-saves or auto-publishes', async () => {
    await seedUnrecordedMeeting({ noteBody: CANARY_OTHER_MEETING });
    const meetingId = await seedUnrecordedMeeting({
      noteBody: 'Chốt ngân sách chiến dịch 15.000.000 đ.\nVăn Hùng gửi báo giá LudyApp trước thứ Sáu.',
    });

    const ready = await notesMinutesStatusOf(deps(), orgId, asUser('recorder'), meetingId);
    expect(ready).toMatchObject({ available: true, reason: null });
    expect(ready.estimate?.inputTokens).toBeGreaterThan(0);

    nextResponse = JSON.stringify({
      summary: 'Nhóm trao đổi kế hoạch với ngân sách 15.000.000 đ. Gọi 0901234567 ngay.',
      decisions: [
        { text: 'Chốt ngân sách chiến dịch 15.000.000 đ.', noteLine: 1 },
        { text: 'Quyết định bịa dòng không tồn tại.', noteLine: 99 },
      ],
      items: [
        { title: 'Gửi báo giá ludyapp trước thứ Sáu', who: 'Người Lạ', when: 'thứ Sáu', noteLine: 2 },
      ],
    });

    const answer = await runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), meetingId);
    expect(modelCalls).toBe(1);
    expect(capturedPrompts).toHaveLength(1);
    expect(capturedPrompts[0]?.user).toContain('Chốt ngân sách chiến dịch 15.000.000 đ.');
    expect(capturedPrompts[0]?.user).toContain('Văn Hùng gửi báo giá LudyApp trước thứ Sáu.');
    expect(capturedPrompts[0]?.user).toContain('Thu Lan');
    expect(capturedPrompts[0]?.user).toContain('Văn Hùng');
    expect(capturedPrompts[0]?.user).toContain('LudyApp');
    expect(capturedPrompts[0]?.user).not.toContain(CANARY_OTHER_MEETING);
    expect(capturedPrompts[0]?.user).not.toContain('recorder@notes-minutes.test');

    expect(answer).toEqual({
      state: 'drafted',
      runId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      errorCode: null,
      summary: 'Nhóm trao đổi kế hoạch với ngân sách 15.000.000 đ.',
      decisions: [{ text: 'Chốt ngân sách chiến dịch 15.000.000 đ.', noteLine: 1 }],
      items: [{ title: 'Gửi báo giá LudyApp trước thứ Sáu', who: '', when: 'thứ Sáu', noteLine: 2 }],
      dropped: 3,
    });

    // The checked proposal is stored in the run's own private result, under the meeting (#5884): the apply copies THIS, never text from the browser. Nothing else holds it.
    const storedRows = await sqlAdmin<{ body: string | null; status: string; subject_type: string; subject_id: string; run_id: string }>(
      `SELECT r.body, r.status, r.subject_type, r.subject_id, r.run_id FROM ludy_kernel.member_vy_result r JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id WHERE r.org_id = $1 AND a.feature = 'meetings.notes_minutes' ORDER BY a.started_at DESC LIMIT 1`,
      [orgId],
    );
    expect(storedRows.rows[0]).toMatchObject({ status: 'ready', subject_type: 'meeting', subject_id: meetingId, run_id: answer.runId });
    const stored = JSON.parse(storedRows.rows[0]?.body ?? '{}') as Record<string, unknown>;
    expect(stored).toMatchObject({
      v: 2,
      summary: answer.summary,
      decisions: answer.decisions,
      items: answer.items,
      dropped: 3,
      noteLines: 2,
      notesHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    // The audit rows of the run hold counts and ids only, never the proposal's words.
    const runAudits = await sqlAdmin<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'meetings.notes_minutes.%'`, [orgId]);
    for (const row of runAudits.rows) expect(JSON.stringify(row.detail)).not.toContain('15.000.000 đ');

    // Never auto-saved or auto-published
    const resultsBefore = await sqlAdmin('SELECT stage FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    const itemsBefore = await sqlAdmin('SELECT stage FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(resultsBefore.rows).toHaveLength(0);
    expect(itemsBefore.rows).toHaveLength(0);

    // Explicit draft apply populates ONLY draft stage (never published)
    await runtime.execute(
      'meetings.summary.save',
      { meetingId, summary: answer.summary, sections: [], decisions: answer.decisions.map((d) => d.text) },
      { actor: asUser('recorder'), orgId },
    );
    for (const item of answer.items) {
      await runtime.execute(
        'meetings.action_item.create',
        { meetingId, title: item.title, who: item.who, whoUserId: null, when: item.when, whenDate: null, transcriptSeconds: null },
        { actor: asUser('recorder'), orgId },
      );
    }
    const resultsAfter = await sqlAdmin<{ stage: string }>('SELECT stage FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    const itemsAfter = await sqlAdmin<{ stage: string }>('SELECT stage FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]);
    expect(resultsAfter.rows.map((r) => r.stage)).toEqual(['draft']);
    expect(itemsAfter.rows.map((r) => r.stage)).toEqual(['draft']);

    // Logs hold zero note prose
    expect(logged.join('\n')).not.toContain('15.000.000 đ');
  });

  it('handles unparsable output with NOTES_MINUTES_UNPARSABLE and mid-run cancellation with AI_STOPPED', async () => {
    const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch bán hàng quý 4.' });
    nextResponse = 'not valid json at all';
    expect(await runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), meetingId)).toEqual({
      state: 'failed',
      runId: null,
      errorCode: 'NOTES_MINUTES_UNPARSABLE',
      summary: '',
      decisions: [],
      items: [],
      dropped: 0,
    });

    // Mid-run cancellation: engage kill switch before model call finishes, so result.store sees cancelled run -> AI_STOPPED
    let killSwitchId = '';
    onBeforeModelReturn = async () => {
      const engaged = await runtime.execute<{ killSwitchId: string }>(
        'kernel.agent.kill_switch.engage',
        { scope: 'module', target: 'meetings' },
        { actor: asMfa('owner'), orgId },
      );
      killSwitchId = engaged.killSwitchId;
    };
    nextResponse = JSON.stringify({
      summary: 'Chốt kế hoạch bán hàng quý 4.',
      decisions: [{ text: 'Chốt kế hoạch bán hàng quý 4.', noteLine: 1 }],
      items: [],
    });
    try {
      const stopped = await runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), meetingId);
      expect(stopped).toEqual({
        state: 'failed',
        runId: null,
        errorCode: 'AI_STOPPED',
        summary: '',
        decisions: [],
        items: [],
        dropped: 0,
      });
    } finally {
      if (killSwitchId !== '') {
        await runtime.execute('kernel.agent.kill_switch.release', { id: killSwitchId }, { actor: asMfa('owner'), orgId });
      }
    }
  });

  describe('apply (#5787, #5789, #5884)', () => {
    const PROPOSAL = {
      summary: 'Nhóm chốt kế hoạch bán hàng quý 4 CANARY_APPLY_TEXT.',
      decisions: ['Chốt ngân sách chiến dịch quý 4.'],
      items: [
        { title: 'Gửi báo giá cho khách', who: 'Văn Hùng', when: 'thứ Sáu' },
        { title: 'Đặt lịch họp tuần sau', who: '', when: '' },
      ],
    };
    type Proposal = { summary: string; decisions: string[]; items: Array<{ title: string; who: string; when: string }> };
    const recorder = () => ({ actor: asUser('recorder'), orgId });
    // What a run does, without the model: the command starts the run, and the proposal is stored as the run's private result with the fingerprint of the notes as they are now
    // (the same calls runMeetingNotesMinutes makes). The apply then copies THIS.
    const propose = async (meetingId: string, proposal: Proposal = PROPOSAL): Promise<string> => {
      const started = await runtime.execute<{ runId: string }>('meetings.notes_minutes.start', { meetingId }, recorder());
      const facts = await runtime.query<{ noteLines: string[]; notesHash: string }>('meetings.notes_minutes.facts', { meetingId }, recorder());
      await runtime.execute(
        'kernel.member_vy.result.store',
        {
          runId: started.runId,
          outcome: {
            status: 'ready',
            body: JSON.stringify({
              v: 2,
              summary: proposal.summary,
              decisions: proposal.decisions.map((text) => ({ text, noteLine: 1 })),
              items: proposal.items.map((i) => ({ ...i, noteLine: 1 })),
              dropped: 0,
              noteLines: facts.noteLines.length,
              notesHash: facts.notesHash,
            }),
          },
        },
        recorder(),
      );
      return started.runId;
    };
    // The apply takes the run's id, a replace and the version of the draft it replaces: nothing of the text. `proposal` makes a new run of that text first.
    const apply = async (meetingId: string, extra: { proposal?: Proposal; runId?: string; replace?: boolean; draftVersion?: string | undefined } = {}, who: keyof typeof users = 'recorder') => {
      const { proposal, runId, ...rest } = extra;
      const id = runId ?? (await propose(meetingId, proposal ?? PROPOSAL));
      return runtime.execute<{ meetingId: string; decisions: number; items: number; replaced: boolean; alreadyApplied: boolean }>(
        'meetings.notes_minutes.apply',
        { meetingId, runId: id, replace: false, ...rest },
        { actor: asUser(who), orgId },
      );
    };
    const draftRows = async (meetingId: string) => ({
      result: (await sqlAdmin<{ id: string; summary: string; tainted: boolean; stage: string; feature: string; source_run_id: string | null }>(
        `SELECT id, summary, tainted, stage, feature, source_run_id FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, meetingId],
      )).rows,
      items: (await sqlAdmin<{ id: string; title: string; who_drafted: string; tainted: boolean; stage: string; source_run_id: string | null }>(
        `SELECT id, title, who_drafted, tainted, stage, source_run_id FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2`,
        [orgId, meetingId],
      )).rows.sort((a, b) => a.title.localeCompare(b.title, 'vi')),
    });
    // The error itself, for the version a DRAFT_EXISTS or a DRAFT_CHANGED hands out in its details.
    const thrown = async (p: Promise<unknown>): Promise<{ code?: string; status?: number; details?: { draftVersion?: string } } | null> => {
      try {
        await p;
        return null;
      } catch (e: unknown) {
        return e as { code?: string; status?: number; details?: { draftVersion?: string } };
      }
    };

    it('copies the run\'s stored proposal as tainted drafts that name the run, so the publish gate fires until the recorder reads them, and the audit row holds counts only', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4\nGửi báo giá cho khách' });
      const runId = await propose(meetingId);
      const done = await apply(meetingId, { runId });
      expect(done).toEqual({ meetingId, decisions: 1, items: 2, replaced: false, alreadyApplied: false });

      const rows = await draftRows(meetingId);
      expect(rows.result).toHaveLength(1);
      expect(rows.result[0]).toMatchObject({ summary: PROPOSAL.summary, stage: 'draft', tainted: true, source_run_id: runId });
      expect(rows.items.map((i) => ({ title: i.title, stage: i.stage, tainted: i.tainted, source_run_id: i.source_run_id }))).toEqual([
        { title: 'Đặt lịch họp tuần sau', stage: 'draft', tainted: true, source_run_id: runId },
        { title: 'Gửi báo giá cho khách', stage: 'draft', tainted: true, source_run_id: runId },
      ]);

      // The model's text is not shared before the recorder has read it: the same gate as every other Vy draft.
      expect(await refuses(runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, recorder()))).toMatchObject({ code: 'DRAFT_NOT_REVIEWED' });
      expect((await draftRows(meetingId)).result[0]?.stage).toBe('draft');

      await runtime.execute('meetings.draft.review', { meetingId, confirmed: true, ids: [rows.result[0]!.id, ...rows.items.map((i) => i.id)] }, recorder());
      const reviewed = await draftRows(meetingId);
      expect(reviewed.result[0]?.tainted).toBe(false);
      expect(reviewed.items.every((i) => !i.tainted)).toBe(true);
      await runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, recorder());
      expect((await draftRows(meetingId)).result[0]?.stage).toBe('published');

      // Ids and counts only: never the model's words.
      const audits = await sqlAdmin<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.notes_minutes.apply' AND outcome = 'ok'`, [orgId]);
      expect(audits.rows.length).toBeGreaterThan(0);
      for (const row of audits.rows) {
        const text = JSON.stringify(row.detail);
        expect(text).not.toContain('CANARY_APPLY_TEXT');
        expect(text).not.toContain('Gửi báo giá');
      }
    });

    it('takes no text from the request: a summary, decisions or items sent with the run id are refused, and nothing is written (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      const forged = { meetingId, runId, replace: false, summary: 'CANARY_FORGED_TEXT', decisions: ['CANARY_FORGED_DECISION'], items: [{ title: 'CANARY_FORGED_ITEM', who: '', when: '' }] };
      expect(await refuses(runtime.execute('meetings.notes_minutes.apply', forged, recorder()))).not.toBeNull();
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
      // The run's own proposal is what lands.
      await apply(meetingId, { runId });
      const rows = await draftRows(meetingId);
      expect(rows.result.map((r) => r.summary)).toEqual([PROPOSAL.summary]);
      expect(JSON.stringify(rows)).not.toContain('CANARY_FORGED');
    });

    it('refuses a run that is not there, is of another meeting, or has not finished or failed (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const other = await seedUnrecordedMeeting({ noteBody: 'Gửi báo giá' });
      // Not a run at all.
      expect(await refuses(apply(meetingId, { runId: randomUUID() }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE', status: 404 });
      // A run of another meeting of the same recorder.
      const otherRun = await propose(other);
      expect(await refuses(apply(meetingId, { runId: otherRun }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE' });
      // A run that has not stored its answer yet, then one that failed.
      const started = await runtime.execute<{ runId: string }>('meetings.notes_minutes.start', { meetingId }, recorder());
      expect(await refuses(apply(meetingId, { runId: started.runId }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE' });
      await runtime.execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'failed', errorCode: 'NOTES_MINUTES_TIMEOUT' } }, recorder());
      expect(await refuses(apply(meetingId, { runId: started.runId }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE' });
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
      // A member who is not the recorder cannot apply the recorder's run (and could not read its private result either).
      const mine = await propose(meetingId);
      expect(await refuses(apply(meetingId, { runId: mine }, 'reader'))).toMatchObject({ code: 'FORBIDDEN' });
    });

    it('refuses a proposal written from other notes than the ones now: edited, or redacted since, and not for a change that leaves the numbered lines alone (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      const setNotes = (body: string) => sqlAdmin(`UPDATE ludy_meetings.meeting_note SET body = $1, updated_at = now() WHERE org_id = $2 AND meeting_id = $3`, [body, orgId, meetingId]);

      // Only blank lines and spaces changed: the numbered lines the model saw are the same.
      await setNotes('  Chốt kế hoạch quý 4  \n\n   \n');
      const ok = await apply(meetingId, { runId });
      expect(ok).toMatchObject({ replaced: false, alreadyApplied: false });
      await sqlAdmin(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]);
      await sqlAdmin(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]);

      // A line edited: the proposal cites lines that are not the ones now.
      await setNotes('Chốt kế hoạch quý 5');
      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_STALE', status: 409 });
      // A line added.
      await setNotes('Chốt kế hoạch quý 4\nThêm một dòng mới');
      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_STALE' });
      // Redacted since: the start command's own guard, asked again.
      await setNotes('Chốt kế hoạch quý 4 [đã xóa]');
      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_REDACTED' });
      // Emptied (the column holds at least one character): only blanks, so no numbered line is left.
      await setNotes('   ');
      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_NO_NOTES' });
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
    });

    it('refuses a draft of the recorder\'s own unless they confirm the replace, and then replaces it whole', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      await runtime.execute('meetings.summary.save', { meetingId, summary: 'Bản tóm tắt tôi tự gõ.', decisions: [] }, recorder());
      await runtime.execute('meetings.action_item.create', { meetingId, title: 'Việc tôi tự thêm', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null }, recorder());

      const asked = await thrown(apply(meetingId));
      expect(asked).toMatchObject({ code: 'DRAFT_EXISTS' });
      const version = asked?.details?.draftVersion;
      expect(version).toMatch(/^[0-9a-f]{32}$/);
      let rows = await draftRows(meetingId);
      expect(rows.result.map((r) => r.summary)).toEqual(['Bản tóm tắt tôi tự gõ.']);
      expect(rows.result[0]?.tainted).toBe(false);
      expect(rows.items.map((i) => i.title)).toEqual(['Việc tôi tự thêm']);

      // A replace with no version, or with a made-up one, is a draft it was not asked about: refused, nothing written.
      expect(await refuses(apply(meetingId, { replace: true }))).toMatchObject({ code: 'DRAFT_CHANGED', status: 409 });
      expect(await refuses(apply(meetingId, { replace: true, draftVersion: 'f'.repeat(32) }))).toMatchObject({ code: 'DRAFT_CHANGED' });
      rows = await draftRows(meetingId);
      expect(rows.result.map((r) => r.summary)).toEqual(['Bản tóm tắt tôi tự gõ.']);
      expect(rows.items.map((i) => i.title)).toEqual(['Việc tôi tự thêm']);

      const done = await apply(meetingId, { replace: true, draftVersion: version });
      expect(done).toMatchObject({ replaced: true, alreadyApplied: false, items: 2 });
      rows = await draftRows(meetingId);
      expect(rows.result.map((r) => [r.summary, r.tainted])).toEqual([[PROPOSAL.summary, true]]);
      expect(rows.items.map((i) => [i.title, i.tainted])).toEqual([
        ['Đặt lịch họp tuần sau', true],
        ['Gửi báo giá cho khách', true],
      ]);
    });

    it('replaces the model\'s own earlier draft without asking, and a second click on the same run writes nothing twice', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      const first = await apply(meetingId, { runId });
      expect(first.alreadyApplied).toBe(false);
      const before = await draftRows(meetingId);

      // A lost answer and a second click: the same run, and its proposal is already in the draft.
      const again = await apply(meetingId, { runId });
      expect(again).toEqual({ meetingId, decisions: 1, items: 2, replaced: false, alreadyApplied: true });
      const after = await draftRows(meetingId);
      expect(after.result.map((r) => r.id)).toEqual(before.result.map((r) => r.id));
      expect(after.items.map((i) => i.id).sort()).toEqual(before.items.map((i) => i.id).sort());

      // A different proposal over the model's untouched text replaces it with no confirmation.
      const next = await apply(meetingId, { proposal: { summary: 'Tóm tắt khác.', decisions: [], items: [{ title: 'Việc khác', who: '', when: '' }] } });
      expect(next).toMatchObject({ replaced: false, alreadyApplied: false, decisions: 0, items: 1 });
      const swapped = await draftRows(meetingId);
      expect(swapped.result.map((r) => r.summary)).toEqual(['Tóm tắt khác.']);
      expect(swapped.items.map((i) => i.title)).toEqual(['Việc khác']);

      // Once the recorder has read it the draft is theirs: the same proposal no longer counts as applied and needs their confirmation.
      await runtime.execute('meetings.draft.review', { meetingId, confirmed: true, ids: [swapped.result[0]!.id, ...swapped.items.map((i) => i.id)] }, recorder());
      expect(await refuses(apply(meetingId, { proposal: { summary: 'Tóm tắt khác.', decisions: [], items: [{ title: 'Việc khác', who: '', when: '' }] } }))).toMatchObject({ code: 'DRAFT_EXISTS' });
    });

    it('replaces only the parts a proposal brings: the recorder\'s own text of another part stays, the model\'s earlier unread text of it goes (#5802 review)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      // The model's earlier proposal (summary and two items), then a summary-only one: the old unread items go, the new summary lands.
      await apply(meetingId);
      const summaryOnly = await apply(meetingId, { proposal: { summary: 'Chỉ có tóm tắt.', decisions: [], items: [] } });
      expect(summaryOnly).toMatchObject({ replaced: false, alreadyApplied: false, items: 0 });
      let rows = await draftRows(meetingId);
      expect(rows.result.map((r) => r.summary)).toEqual(['Chỉ có tóm tắt.']);
      expect(rows.items).toEqual([]);
      // The same summary-only proposal again is a retry.
      expect(await apply(meetingId, { proposal: { summary: 'Chỉ có tóm tắt.', decisions: [], items: [] } })).toMatchObject({ alreadyApplied: true });

      // The recorder\'s own summary is not touched by an items-only proposal, and is not asked about.
      const other = await seedUnrecordedMeeting({ noteBody: 'Gửi báo giá' });
      await runtime.execute('meetings.summary.save', { meetingId: other, summary: 'Tóm tắt của tôi.', decisions: [] }, recorder());
      const itemsOnly = await apply(other, { proposal: { summary: '', decisions: [], items: [{ title: 'Gửi báo giá', who: '', when: '' }] } });
      expect(itemsOnly).toMatchObject({ replaced: false, alreadyApplied: false, decisions: 0, items: 1 });
      rows = await draftRows(other);
      expect(rows.result.map((r) => [r.summary, r.tainted])).toEqual([['Tóm tắt của tôi.', false]]);
      expect(rows.items.map((i) => [i.title, i.tainted])).toEqual([['Gửi báo giá', true]]);
    });

    it('does not replace a model line whose who or when the recorder fixed, without asking (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      await apply(meetingId);
      const rows = await draftRows(meetingId);
      const fixed = rows.items.find((i) => i.title === 'Gửi báo giá cho khách')!;
      // Fixing a who leaves the model's title tainted (only a changed title is the recorder's own text), but the line is theirs now.
      await runtime.execute('meetings.action_item.edit', { itemId: fixed.id, who: 'Lan' }, recorder());
      expect((await draftRows(meetingId)).items.find((i) => i.id === fixed.id)).toMatchObject({ who_drafted: 'Lan', tainted: true });

      const next = { proposal: { summary: '', decisions: [], items: [{ title: 'Việc khác', who: '', when: '' }] } };
      const asked = await thrown(apply(meetingId, next));
      expect(asked).toMatchObject({ code: 'DRAFT_EXISTS' });
      expect((await draftRows(meetingId)).items.map((i) => [i.title, i.who_drafted])).toEqual([
        ['Đặt lịch họp tuần sau', ''],
        ['Gửi báo giá cho khách', 'Lan'],
      ]);
      // With the confirmation, for the version it was asked about, the lines are replaced.
      const done = await apply(meetingId, { ...next, replace: true, draftVersion: asked?.details?.draftVersion });
      expect(done).toMatchObject({ replaced: true, items: 1 });
      expect((await draftRows(meetingId)).items.map((i) => i.title)).toEqual(['Việc khác']);
    });

    it('refuses a replace of a draft that changed after the recorder was asked, and hands out the new version (#5802 review)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      await runtime.execute('meetings.summary.save', { meetingId, summary: 'Bản tóm tắt tôi tự gõ.', decisions: [] }, recorder());
      const created = await runtime.execute<{ itemId: string }>('meetings.action_item.create', { meetingId, title: 'Việc tôi tự thêm', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null }, recorder());
      const asked = await thrown(apply(meetingId));
      const v1 = asked?.details?.draftVersion;
      expect(asked).toMatchObject({ code: 'DRAFT_EXISTS' });

      // A line edited after the question: the replace of what they saw is refused, and what they edited is still there.
      await runtime.execute('meetings.action_item.edit', { itemId: created.itemId, title: 'Việc tôi vừa sửa' }, recorder());
      const stale = await thrown(apply(meetingId, { replace: true, draftVersion: v1 }));
      expect(stale).toMatchObject({ code: 'DRAFT_CHANGED' });
      const v2 = stale?.details?.draftVersion;
      expect(v2).toMatch(/^[0-9a-f]{32}$/);
      expect(v2).not.toBe(v1);
      expect((await draftRows(meetingId)).items.map((i) => [i.title, i.tainted])).toEqual([['Việc tôi vừa sửa', false]]);

      // A line added after that question: refused again, with a newer version.
      await runtime.execute('meetings.action_item.create', { meetingId, title: 'Việc thêm sau', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null }, recorder());
      const staleAgain = await thrown(apply(meetingId, { replace: true, draftVersion: v2 }));
      expect(staleAgain).toMatchObject({ code: 'DRAFT_CHANGED' });
      const v3 = staleAgain?.details?.draftVersion;
      expect(v3).not.toBe(v2);
      expect((await draftRows(meetingId)).items.map((i) => i.title)).toEqual(['Việc thêm sau', 'Việc tôi vừa sửa']);

      // The summary saved again after that: the same.
      await runtime.execute('meetings.summary.save', { meetingId, summary: 'Bản tóm tắt viết lại.', decisions: [] }, recorder());
      const staleSummary = await thrown(apply(meetingId, { replace: true, draftVersion: v3 }));
      expect(staleSummary).toMatchObject({ code: 'DRAFT_CHANGED' });

      // The version it was last given is the draft as it is, and the replace goes through.
      const done = await apply(meetingId, { replace: true, draftVersion: staleSummary?.details?.draftVersion });
      expect(done).toMatchObject({ replaced: true, alreadyApplied: false, items: 2 });
      expect((await draftRows(meetingId)).result.map((r) => [r.summary, r.tainted])).toEqual([[PROPOSAL.summary, true]]);
    });

    it('refuses to apply to minutes that are already published, and the status and the start say so before any Vy run (#5802 review, #5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      await apply(meetingId, { runId });
      const rows = await draftRows(meetingId);
      await runtime.execute('meetings.draft.review', { meetingId, confirmed: true, ids: [rows.result[0]!.id, ...rows.items.map((i) => i.id)] }, recorder());
      await runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, recorder());
      const before = await draftRows(meetingId);
      expect(before.result.map((r) => r.stage)).toEqual(['published']);

      // The run that was finished before the publish is refused too, with or without a confirmed replace.
      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED', status: 409 });
      expect(await refuses(apply(meetingId, { runId, replace: true }))).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED' });
      const after = await draftRows(meetingId);
      expect(after.result.map((r) => [r.id, r.stage])).toEqual(before.result.map((r) => [r.id, r.stage]));
      expect(after.items.map((i) => [i.id, i.stage])).toEqual(before.items.map((i) => [i.id, i.stage]));

      // The screen is told before it asks Vy, so no AI budget is spent on a proposal the apply would refuse.
      expect(await runtime.query('meetings.notes_minutes.status', { meetingId }, recorder())).toMatchObject({ available: false, reason: 'published' });
      const callsBefore = modelCalls;
      expect(await refuses(runtime.execute('meetings.notes_minutes.start', { meetingId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED' });
      expect(await refuses(runMeetingNotesMinutes(deps(), orgId, asUser('recorder'), meetingId))).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED' });
      expect(modelCalls).toBe(callsBefore);
    });

    it('refuses to apply to a meeting of which only an action item is published (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      // No summary at all: the recorder's one line, published on its own.
      await runtime.execute('meetings.action_item.create', { meetingId, title: 'Việc đã công bố', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null }, recorder());
      await runtime.execute('meetings.result.publish', { meetingId, confirmed: true }, recorder());
      const published = await draftRows(meetingId);
      expect(published.result).toEqual([]);
      expect(published.items.map((i) => [i.title, i.stage])).toEqual([['Việc đã công bố', 'published']]);

      expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED' });
      expect(await runtime.query('meetings.notes_minutes.status', { meetingId }, recorder())).toMatchObject({ reason: 'published' });
      expect((await draftRows(meetingId)).items.map((i) => [i.title, i.stage])).toEqual([['Việc đã công bố', 'published']]);
    });

    it('waits for an edit that is still open and keeps the edited line, instead of deleting it unasked (#5802 review, #5789 race)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      await apply(meetingId);
      const before = await draftRows(meetingId);
      const edited = before.items.find((i) => i.title === 'Gửi báo giá cho khách')!;
      // A proposal that brings items: the old code read the line as the model's, then deleted every draft line with no taint filter. The run is finished before the edit opens.
      const runId = await propose(meetingId, { summary: '', decisions: [], items: [{ title: 'Việc khác', who: '', when: '' }] });
      // An edit of a model line that has not committed: a rename, and the taint cleared by the recorder's own review (what meetings.action_item.edit does).
      const edit = new pg.Client({ connectionString: adminUrl });
      await edit.connect();
      try {
        await edit.query('BEGIN');
        await edit.query(`UPDATE ludy_meetings.action_item SET title = $1, tainted = false, updated_at = pg_catalog.now() WHERE org_id = $2 AND id = $3`, ['Việc tôi vừa sửa', orgId, edited.id]);
        const racing = thrown(apply(meetingId, { runId }));
        // The apply waits for the edit (it reads the lines locked); it did not read the line as the model's and go on.
        expect(await waitForLockWait()).toBeGreaterThan(0);
        await edit.query('COMMIT');
        // It then reads the line as the recorder's own, and with no confirmed replace it stops there.
        expect(await racing).toMatchObject({ code: 'DRAFT_EXISTS' });
      } finally {
        await edit.end();
      }
      const after = await draftRows(meetingId);
      expect(after.items.map((i) => [i.id, i.title, i.tainted])).toEqual(before.items.map((i) => [i.id, i.id === edited.id ? 'Việc tôi vừa sửa' : i.title, i.id === edited.id ? false : true]));
      expect(after.result.map((r) => r.id)).toEqual(before.result.map((r) => r.id));
    });

    it('answers "not found" to an edit of a line that was deleted while the edit waited, instead of reporting a success (#5884)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const created = await runtime.execute<{ itemId: string }>('meetings.action_item.create', { meetingId, title: 'Việc sắp bị xóa', who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null }, recorder());
      const deleter = new pg.Client({ connectionString: adminUrl });
      await deleter.connect();
      try {
        await deleter.query('BEGIN');
        await deleter.query(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2`, [orgId, created.itemId]);
        // The edit reads the line (it is still there for it), then its update waits behind the delete.
        const editing = thrown(runtime.execute('meetings.action_item.edit', { itemId: created.itemId, who: 'Lan' }, recorder()));
        expect(await waitForLockWait()).toBeGreaterThan(0);
        await deleter.query('COMMIT');
        expect(await editing).toMatchObject({ status: 404 });
      } finally {
        await deleter.end();
      }
      expect((await draftRows(meetingId)).items).toEqual([]);
    });

    it('re-checks the Vy switch and the recorder\'s right to use Vy at the click, as the other copies of a Vy result do (#5884 review)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      // Vy switched off for the deployment since the run.
      setSummaryEnabled(false);
      try {
        expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
      } finally {
        setSummaryEnabled(true);
      }
      // The recorder's permission to work with Vy taken back since the run.
      await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: false }, { actor: asMfa('owner'), orgId });
      try {
        expect(await refuses(apply(meetingId, { runId }))).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
      } finally {
        await runtime.execute('kernel.member.permission.set', { userId: users.recorder, permission: 'vy.use', allowed: null }, { actor: asMfa('owner'), orgId });
      }
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
      // Both back: the same run applies.
      expect(await apply(meetingId, { runId })).toMatchObject({ replaced: false, alreadyApplied: false });
    });

    it('refuses the finished run of another member, and of another org, when it goes through apply itself (#5884 review)', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const facts = await runtime.query<{ notesHash: string; noteLines: string[] }>('meetings.notes_minutes.facts', { meetingId }, recorder());
      // A body that would pass every later check: the right shape, the right fingerprint of these very notes.
      const body = JSON.stringify({ v: 2, summary: 'CANARY_OTHER_RUN_TEXT', decisions: [], items: [], dropped: 0, noteLines: facts.noteLines.length, notesHash: facts.notesHash });
      // Another member of the org: a finished run of the same feature for this very meeting (the kernel command takes any subject), in their own sealed result.
      const theirs = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.notes_minutes', subjectType: 'meeting', subjectId: meetingId }, { actor: asUser('reader'), orgId });
      await runtime.execute('kernel.member_vy.result.store', { runId: theirs.runId, outcome: { status: 'ready', body } }, { actor: asUser('reader'), orgId });
      expect(await refuses(apply(meetingId, { runId: theirs.runId }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE', status: 404 });
      // A member of another org: the same, in that org's sealed result. The recorder, in the org of the meeting, cannot read it.
      const other = await createOrg(runtime, asUser('stranger'), 'Công ty khác');
      const foreign = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.notes_minutes', subjectType: 'meeting', subjectId: meetingId }, { actor: asUser('stranger'), orgId: other.orgId });
      await runtime.execute('kernel.member_vy.result.store', { runId: foreign.runId, outcome: { status: 'ready', body } }, { actor: asUser('stranger'), orgId: other.orgId });
      expect(await refuses(apply(meetingId, { runId: foreign.runId }))).toMatchObject({ code: 'NOTES_MINUTES_RESULT_GONE', status: 404 });
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
      // The recorder's own run is what applies, and none of the others' words land.
      await apply(meetingId);
      expect(JSON.stringify(await draftRows(meetingId))).not.toContain('CANARY_OTHER_RUN_TEXT');
    });

    it('is the recorder\'s command only and refuses an empty proposal', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4' });
      const runId = await propose(meetingId);
      expect(await refuses(apply(meetingId, { runId }, 'reader'))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(await refuses(apply(meetingId, { runId }, 'stranger'))).not.toBeNull();
      expect(await refuses(apply(meetingId, { proposal: { summary: '', decisions: [], items: [] } }))).toMatchObject({ code: 'NOTES_MINUTES_EMPTY' });
      expect(await draftRows(meetingId)).toEqual({ result: [], items: [] });
    });
  });

  describe('hardening (#10333)', () => {
    const recorder = () => ({ actor: asUser('recorder'), orgId });

    it('gates notes_minutes.facts with vyReason across AI-off, vy.use revoked, kill switch, and exhausted budget', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4.' });

      // AI off
      setSummaryEnabled(false);
      try {
        expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId }, recorder()))).toMatchObject({
          code: 'NOTES_MINUTES_OFF',
          status: 422,
        });
      } finally {
        setSummaryEnabled(true);
      }

      // vy.use revoked
      await runtime.execute(
        'kernel.member.permission.set',
        { userId: users.recorder, permission: 'vy.use', allowed: false },
        { actor: asMfa('owner'), orgId },
      );
      try {
        expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId }, recorder()))).toMatchObject({
          code: 'VY_NOT_ALLOWED',
          status: 403,
        });
      } finally {
        await runtime.execute(
          'kernel.member.permission.set',
          { userId: users.recorder, permission: 'vy.use', allowed: null },
          { actor: asMfa('owner'), orgId },
        );
      }

      // Kill switch engaged
      const killed = await runtime.execute<{ killSwitchId: string }>(
        'kernel.agent.kill_switch.engage',
        { scope: 'module', target: 'meetings' },
        { actor: asMfa('owner'), orgId },
      );
      try {
        expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId }, recorder()))).toMatchObject({
          code: 'AI_BUDGET_EXHAUSTED',
          status: 422,
        });
      } finally {
        await runtime.execute('kernel.agent.kill_switch.release', { id: killed.killSwitchId }, { actor: asMfa('owner'), orgId });
      }

      // Budget exhausted
      await sqlAdmin(
        `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, warn_percent, hard_stop, updated_by)
         VALUES ($1, 'org', '*', '0', 80, true, $2)`,
        [orgId, users.owner],
      );
      try {
        expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId }, recorder()))).toMatchObject({
          code: 'AI_BUDGET_EXHAUSTED',
          status: 422,
        });
      } finally {
        await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
      }

      // Allowed again when Vy is enabled and unblocked
      const facts = await runtime.query<{ noteLines: string[]; attendees: string[] }>('meetings.notes_minutes.facts', { meetingId }, recorder());
      expect(facts.noteLines).toEqual(['Chốt kế hoạch quý 4.']);
    });

    it('blocks NFD/uppercase redaction markers, invisible/bidi-only notes, splits CR/Unicode line breaks, and deduplicates/sanitizes attendees', async () => {
      const nfdErasedId = await seedUnrecordedMeeting({ noteBody: `Ghi chú: ${'[đã xóa]'.normalize('NFD')}` });
      const upperErasedId = await seedUnrecordedMeeting({ noteBody: 'Ghi chú: [ĐÃ XÓA]' });
      const nfdRedactedId = await seedUnrecordedMeeting({ noteBody: `Gọi qua ${REDACTION_MARK_BY_KIND.phone.normalize('NFD')}` });
      const invisibleOnlyId = await seedUnrecordedMeeting({ noteBody: '\u200B\u202E\u200C \r \u2028 ' });
      const unicodeLinesId = await seedUnrecordedMeeting({ noteBody: 'Dòng 1\rDòng 2\u2028Dòng 3\u2029\u200B\u202E' });

      expect(await runtime.query('meetings.notes_minutes.status', { meetingId: nfdErasedId }, recorder())).toMatchObject({ available: false, reason: 'redacted' });
      expect(await refuses(runtime.execute('meetings.notes_minutes.start', { meetingId: nfdErasedId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_REDACTED', status: 422 });
      expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId: upperErasedId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_REDACTED', status: 422 });
      expect(await refuses(runtime.execute('meetings.notes_minutes.start', { meetingId: nfdRedactedId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_REDACTED', status: 422 });

      expect(await runtime.query('meetings.notes_minutes.status', { meetingId: invisibleOnlyId }, recorder())).toMatchObject({ available: false, reason: 'no_notes' });
      expect(await refuses(runtime.execute('meetings.notes_minutes.start', { meetingId: invisibleOnlyId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_NO_NOTES', status: 422 });
      expect(await refuses(runtime.query('meetings.notes_minutes.facts', { meetingId: invisibleOnlyId }, recorder()))).toMatchObject({ code: 'NOTES_MINUTES_NO_NOTES', status: 422 });

      // Seed duplicate-case, NFD-duplicate, and bidi+emoji readers to confirm deduplication and sanitization in facts.attendees
      const dupCaseUser = await upsertIdentity(db, {
        issuer: 'notes-minutes',
        subject: `dup-case-${randomUUID()}`,
        email: `dup-case-${randomUUID()}@notes-minutes.test`,
        name: 'THU LAN',
      });
      const dupNfdUser = await upsertIdentity(db, {
        issuer: 'notes-minutes',
        subject: `dup-nfd-${randomUUID()}`,
        email: `dup-nfd-${randomUUID()}@notes-minutes.test`,
        name: 'Va\u0306n Hu\u0300ng',
      });
      const emojiUser = await upsertIdentity(db, {
        issuer: 'notes-minutes',
        subject: `emoji-${randomUUID()}`,
        email: `emoji-${randomUUID()}@notes-minutes.test`,
        name: '\u202E Minh \u200B Anh 🚀\u202C',
      });
      await sqlAdmin(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgId, dupCaseUser, dupNfdUser, emojiUser],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4), ($1, $5, $3, $6), ($1, $7, $3, $8)`,
        [orgId, randomUUID(), unicodeLinesId, dupCaseUser, randomUUID(), dupNfdUser, randomUUID(), emojiUser],
      );

      const facts = await runtime.query<{ noteLines: string[]; attendees: string[] }>(
        'meetings.notes_minutes.facts',
        { meetingId: unicodeLinesId },
        recorder(),
      );
      expect(facts.noteLines).toEqual(['Dòng 1', 'Dòng 2', 'Dòng 3']);
      // Recorder ('Thu Lan') is always first; reader order is unspecified by SQL, while duplicate-case/NFD readers collapse.
      expect(facts.attendees[0]).toBe('Thu Lan');
      expect(facts.attendees).toHaveLength(3);
      expect(new Set(facts.attendees)).toEqual(new Set(['Thu Lan', 'Văn Hùng', 'Minh Anh 🚀']));
      expect(modelCalls).toBe(0);
    });

    it('serializes notes_minutes.start with lockMeeting against a concurrent publish so no Vy run is created', async () => {
      const meetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4.' });
      const publisher = new pg.Client({ connectionString: adminUrl });
      await publisher.connect();
      try {
        await publisher.query('BEGIN');
        await publisher.query(`SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`, [orgId, meetingId]);
        await publisher.query(
          `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
           VALUES ($1, $2, $3, 'Biên bản đã công bố', '[]'::jsonb, 'manual', 'published', false)`,
          [orgId, randomUUID(), meetingId],
        );

        const starting = refuses(runtime.execute('meetings.notes_minutes.start', { meetingId }, recorder()));
        // notes_minutes.start waits on lockMeeting behind the concurrent publish transaction.
        expect(await waitForLockWait()).toBeGreaterThan(0);

        await publisher.query('COMMIT');
        expect(await starting).toMatchObject({ code: 'NOTES_MINUTES_PUBLISHED', status: 409 });
      } finally {
        await publisher.end();
      }

      const runs = await sqlAdmin<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM ludy_kernel.member_vy_result r
         JOIN ludy_kernel.ai_run a ON a.org_id = r.org_id AND a.id = r.run_id
         WHERE r.org_id = $1 AND a.feature = 'meetings.notes_minutes' AND r.subject_type = 'meeting' AND r.subject_id = $2`,
        [orgId, meetingId],
      );
      expect(Number(runs.rows[0]?.n ?? 0)).toBe(0);

      // Direct non-recorder start still fails with 403 FORBIDDEN rather than 404 under RLS FOR NO KEY UPDATE.
      const openMeetingId = await seedUnrecordedMeeting({ noteBody: 'Chốt kế hoạch quý 4.' });
      expect(await refuses(runtime.execute('meetings.notes_minutes.start', { meetingId: openMeetingId }, { actor: asUser('reader'), orgId }))).toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });
  });
});
