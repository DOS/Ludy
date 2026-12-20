// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for modules/meetings/src/live-notes.ts (#10819): fail-closed expiresAt,
// deterministic ctx.now retention and post-lock TOCTOU checks, atomic ON CONFLICT DO NOTHING
// draft preservation (zero 25P02), batched live_line and action_item writes with accurate
// non-conflicting line counts, bounded/deduped meeting_reader profiles, and Vietnamese NFD/NFC
// plus invisible/control/bidi/surrogate text hygiene.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { LiveNotesDone, LiveTicked } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setLiveNotesBroker, setLiveNotesEnabled, setSummaryEnabled } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meetings live-notes hardening (#10819)', () => {
  const dbName = `ludy_test_live_notes_hard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let app: Runtime;
  const users: Record<string, string> = {};
  const overrideExpiresAt = new Map<string, string>();

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = async (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({
        code: (error as { code?: string }).code ?? 'ERR',
        status: (error as { status?: number }).status,
      }),
    );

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
  const count = async (text: string, params: unknown[] = []) => Number((await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM (${text}) q`, params)).rows[0]?.n);

  const tick = (who: string, meetingId: string) => app.execute<LiveTicked>('meetings.live.tick', { meetingId }, { actor: asUser(who), orgId });
  const copyNotes = (who: string, meetingId: string, runId: string) =>
    app.execute<LiveNotesDone>('meetings.live.notes_copy', { meetingId, runId }, { actor: asUser(who), orgId });

  async function seedMeeting(
    who: string,
    opts: {
      liveNotes?: boolean;
      startedAt?: string | null;
      audioRetentionDate?: string;
      textRetentionDate?: string | null;
      chunks?: number;
    } = {},
  ): Promise<string> {
    const meetingId = randomUUID();
    const startedExpr = opts.startedAt === undefined ? 'now()' : opts.startedAt === null ? 'NULL' : `$5::timestamptz`;
    const audioExpr = opts.audioRetentionDate ? `'${opts.audioRetentionDate}'::date` : 'current_date + 30';
    const textExpr = opts.textRetentionDate === undefined ? 'current_date + 365' : opts.textRetentionDate === null ? 'NULL' : `'${opts.textRetentionDate}'::date`;
    const params: unknown[] = [orgId, meetingId, users[who], opts.liveNotes ?? true];
    if (opts.startedAt !== undefined && opts.startedAt !== null) params.push(opts.startedAt);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, recorder_user_id, visibility, status,
         consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version,
         audio_retention_date, text_retention_date, live_notes
       )
       VALUES (
         $1, $2, 'Họp tuần', 'vi', ${startedExpr}, $3, 'attendees', 'ready',
         'told_at_start', $3, now(), '1.0',
         ${audioExpr}, ${textExpr}, $4
       )`,
      params,
    );
    const chunkCount = opts.chunks ?? 0;
    for (let seq = 0; seq < chunkCount; seq += 1) {
      const fileId = randomUUID();
      const sha = `${meetingId.replace(/-/g, '')}${String(seq).padStart(32, '0')}`.slice(0, 64);
      await sqlAdmin(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, $5, 'application/octet-stream', 100, 'meeting_audio')`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`, `meeting-${meetingId}-live-${seq}.bin`],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.live_chunk (org_id, id, meeting_id, seq, file_id, size_bytes, length_seconds)
         VALUES ($1, $2, $3, $4, $5, 100, 15)`,
        [orgId, randomUUID(), meetingId, seq, fileId],
      );
    }
    return meetingId;
  }

  async function seedLiveLines(meetingId: string, lines: Array<[number, number, string]>, created = 'now()'): Promise<void> {
    for (const [seq, start, text] of lines) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.live_line (org_id, id, meeting_id, seq, start_seconds, end_seconds, text, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, ${created})`,
        [orgId, randomUUID(), meetingId, seq, start, start + 15, text],
      );
    }
  }

  async function seedReadyWindow(who: string, meetingId: string, lines: Array<[number, number, number, string]>): Promise<string> {
    const as = { actor: asUser(who), orgId };
    const started = await app.execute<{ runId: string }>('meetings.live.start', { meetingId }, as);
    const body = JSON.stringify({ v: 1, lines });
    await app.execute('kernel.member_vy.result.store', { runId: started.runId, outcome: { status: 'ready', body } }, as);
    return started.runId;
  }

  async function seedReadyNotes(who: string, meetingId: string, notes: Record<string, unknown>): Promise<string> {
    const as = { actor: asUser(who), orgId };
    const started = await app.execute<{ runId: string | null }>('meetings.live.notes_start', { meetingId }, as);
    const runId = started.runId as string;
    const input = await app.query<{ sourceKey?: string; sourceThrough?: number }>('meetings.live.notes_input', { meetingId }, as);
    const body = JSON.stringify({ dropped: 0, ...notes, sourceKey: input.sourceKey, sourceThrough: input.sourceThrough });
    await app.execute('kernel.member_vy.result.store', { runId, outcome: { status: 'ready', body } }, as);
    return runId;
  }

  async function waitForLockWaiter(blockerPid: number): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      const res = await sqlAdmin<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1
           AND wait_event_type = 'Lock'
           AND $2::int = ANY(pg_catalog.pg_blocking_pids(pid))`,
        [dbName, blockerPid],
      );
      if (Number(res.rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for live-notes command to block on pid ${blockerPid}`);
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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    pools.push(appPool);

    const baseKernelQueries = kernelQueries({ inboundDomain: null });
    const realResultGet = baseKernelQueries.find((q) => q.name === 'kernel.member_vy.result.get');
    if (!realResultGet) throw new Error('Expected kernel.member_vy.result.get query');
    const wrappedResultGet: (typeof baseKernelQueries)[number] = {
      ...realResultGet,
      handler: async (ctx, input) => {
        const res = (await realResultGet.handler(ctx, input)) as Record<string, unknown>;
        const runId = (input as { runId?: string }).runId;
        const fake = runId ? overrideExpiresAt.get(runId) : undefined;
        return fake !== undefined ? { ...res, expiresAt: fake } : res;
      },
    };

    app = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...baseKernelQueries.filter((q) => q.name !== 'kernel.member_vy.result.get'), wrappedResultGet, ...meetingsQueries],
    });
    setLiveNotesEnabled(true);
    setLiveNotesBroker(true);
    setSummaryEnabled(true);

    const db = createDb(appPool);
    users.owner = await upsertIdentity(db, { issuer: 'live-notes-hard', subject: 'owner', email: 'owner@live-hard.test', name: 'Chủ doanh nghiệp' });
    users.recorder = await upsertIdentity(db, { issuer: 'live-notes-hard', subject: 'recorder', email: 'nam@live-hard.test', name: 'Nguyễn Văn Nam' });
    users.ha = await upsertIdentity(db, { issuer: 'live-notes-hard', subject: 'ha', email: 'ha@live-hard.test', name: 'Trần Thị Hà' });
    users.outsider = await upsertIdentity(db, { issuer: 'live-notes-hard', subject: 'outsider', email: 'other@live-hard.test', name: 'Người ngoài' });
    orgId = (await createOrg(app, { type: 'user', userId: users.owner as string, aal: 'aal1' }, 'LiveNotesHard')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`,
      [orgId, users.recorder, users.ha, users.outsider],
    );
  }, 300_000);

  afterAll(async () => {
    overrideExpiresAt.clear();
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('fails closed on malformed or expired expiresAt in both liveNotesCopy and liveTick', async () => {
    const notesMeetingId = await seedMeeting('recorder', { chunks: 0 });
    await seedLiveLines(notesMeetingId, [[0, 0, 'Hà gửi báo giá trước thứ sáu']]);
    const notesRunId = await seedReadyNotes('recorder', notesMeetingId, {
      summary: 'Hà gửi báo giá.',
      decisions: ['Giữ giá cũ'],
      items: [{ title: 'Gửi báo giá', who: 'Hà', when: 'thứ sáu', seconds: 5 }],
    });

    try {
      for (const badExpiry of ['not-a-date', '']) {
        overrideExpiresAt.set(notesRunId, badExpiry);
        expect(await refuses(copyNotes('recorder', notesMeetingId, notesRunId))).toEqual({ code: 'LIVE_NOTES_NOT_FOUND', status: 404 });
        expect(await count('SELECT 1 FROM ludy_meetings.meeting_result WHERE meeting_id = $1', [notesMeetingId])).toBe(0);
        expect(await count('SELECT 1 FROM ludy_meetings.action_item WHERE meeting_id = $1', [notesMeetingId])).toBe(0);

        const tickMeetingId = await seedMeeting('recorder', { chunks: 1 });
        const tickRunId = await seedReadyWindow('recorder', tickMeetingId, [[0, 0, 15, 'Xin chào mọi người']]);
        overrideExpiresAt.set(tickRunId, badExpiry);
        try {
          const ticked = await tick('recorder', tickMeetingId);
          expect(ticked.copiedRunId).toBeNull();
          expect(ticked.lines).toBe(0);
          expect(await count('SELECT 1 FROM ludy_meetings.live_line WHERE meeting_id = $1', [tickMeetingId])).toBe(0);
        } finally {
          overrideExpiresAt.delete(tickRunId);
          // Stop any window tick started so the recorder has no lingering live window.
          await app.execute('meetings.live.stop', { meetingId: tickMeetingId }, { actor: asUser('recorder'), orgId });
        }
      }
    } finally {
      overrideExpiresAt.delete(notesRunId);
    }

    // Real DB expiry boundary: expires_at <= ctx.now fails closed as 404 LIVE_NOTES_NOT_FOUND.
    await sqlAdmin(
      `UPDATE ludy_kernel.member_vy_result
          SET created_at = now() - interval '2 minutes',
              expires_at = now() - interval '1 minute'
        WHERE org_id = $1 AND run_id = $2`,
      [orgId, notesRunId],
    );
    expect(await refuses(copyNotes('recorder', notesMeetingId, notesRunId))).toEqual({ code: 'LIVE_NOTES_NOT_FOUND', status: 404 });
    expect(await count('SELECT 1 FROM ludy_meetings.meeting_result WHERE meeting_id = $1', [notesMeetingId])).toBe(0);
  });

  it('enforces ctx.now retention boundaries, null started_at parseWhen fallback, RLS-safe 403/404, and post-lock retention re-check', async () => {
    const meetingId = await seedMeeting('recorder', { chunks: 2 });
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users.ha]);
    await seedLiveLines(meetingId, [[0, 0, 'Hà gửi báo giá trước thứ sáu']]);
    const notesRunId = await seedReadyNotes('recorder', meetingId, {
      summary: 'Chốt báo giá.',
      decisions: [],
      items: [
        { title: 'Gửi báo giá', who: 'Hà', when: 'thứ sáu', seconds: 5 },
        { title: 'Gọi xác nhận', who: 'Hà', when: 'ngày mai', seconds: 10 },
      ],
    });
    const tickRunId = await seedReadyWindow('recorder', meetingId, [[1, 15, 30, 'Cập nhật tiến độ']]);

    // Pin meeting dates to a past Wednesday (2025-11-26) and NULL started_at so parseWhen and retention
    // checks depend strictly on ctx.now while Postgres-seeded expires_at stays in the future.
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting
          SET started_at = NULL,
              audio_retention_date = '2025-11-27'::date,
              text_retention_date = '2025-11-28'::date
        WHERE org_id = $1 AND id = $2`,
      [orgId, meetingId],
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 1 ms before 2025-11-27 00:00:00+07:00 (still Wednesday 2025-11-26 in Vietnam).
      vi.setSystemTime(new Date('2025-11-26T16:59:59.999Z'));

      // Non-recorder reader gets 403 FORBIDDEN (RLS-safe unlocked re-read); outsider gets 404 MEETING_NOT_FOUND.
      expect(await refuses(copyNotes('ha', meetingId, notesRunId))).toEqual({ code: 'FORBIDDEN', status: 403 });
      expect(await refuses(tick('ha', meetingId))).toEqual({ code: 'FORBIDDEN', status: 403 });
      expect(await refuses(copyNotes('outsider', meetingId, notesRunId))).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(await refuses(tick('outsider', meetingId))).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });

      // Recorder succeeds; parseWhen uses vnDay(ctx.now) = 2025-11-26 when started_at is NULL.
      const copied = await copyNotes('recorder', meetingId, notesRunId);
      expect(copied).toMatchObject({ state: 'ready', items: 2 });
      const itemRows = await sqlAdmin<{ title: string; when_parsed: string | null }>(
        `SELECT title, when_parsed::text FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 ORDER BY transcript_seconds`,
        [orgId, meetingId],
      );
      expect(itemRows.rows).toEqual([
        { title: 'Gửi báo giá', when_parsed: '2025-11-28' },
        { title: 'Gọi xác nhận', when_parsed: '2025-11-27' },
      ]);
      const ticked = await tick('recorder', meetingId);
      expect(ticked).toMatchObject({ copiedRunId: tickRunId, lines: 1, state: 'waiting', runId: null });

      // Exactly 2025-11-27 00:00:00+07:00 (audio_retention_date reached): 409 MEDIA_RETENTION_PASSED.
      vi.setSystemTime(new Date('2025-11-26T17:00:00.000Z'));
      expect(await refuses(copyNotes('recorder', meetingId, notesRunId))).toEqual({ code: 'MEDIA_RETENTION_PASSED', status: 409 });
      expect(await refuses(tick('recorder', meetingId))).toEqual({ code: 'MEDIA_RETENTION_PASSED', status: 409 });

      // Exactly 2025-11-28 00:00:00+07:00 (text_retention_date reached): 404 MEETING_NOT_FOUND for recorder and reader alike.
      vi.setSystemTime(new Date('2025-11-27T17:00:00.000Z'));
      expect(await refuses(copyNotes('recorder', meetingId, notesRunId))).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(await refuses(tick('recorder', meetingId))).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(await refuses(copyNotes('ha', meetingId, notesRunId))).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
    } finally {
      vi.useRealTimers();
    }

    // Concurrent post-lock retention race: text_retention_date expires while liveNotesCopy waits on FOR NO KEY UPDATE.
    const textRaceMeeting = await seedMeeting('recorder', { chunks: 0 });
    await seedLiveLines(textRaceMeeting, [[0, 0, 'Dòng đang chờ khoá']]);
    const textRaceRun = await seedReadyNotes('recorder', textRaceMeeting, {
      summary: 'Không được chép sau khi hết hạn text.',
      decisions: [],
      items: [],
    });
    const locker1 = new pg.Client({ connectionString: adminUrl });
    await locker1.connect();
    try {
      await locker1.query('BEGIN');
      const pid1 = (await locker1.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await locker1.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, textRaceMeeting]);
      const pending = refuses(copyNotes('recorder', textRaceMeeting, textRaceRun));
      await waitForLockWaiter(pid1);
      await locker1.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, textRaceMeeting]);
      await locker1.query('COMMIT');
      expect(await pending).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(await count('SELECT 1 FROM ludy_meetings.meeting_result WHERE meeting_id = $1', [textRaceMeeting])).toBe(0);
    } finally {
      await locker1.query('ROLLBACK').catch(() => undefined);
      await locker1.end();
    }

    // Concurrent post-lock retention race: audio_retention_date expires while liveTick waits on FOR NO KEY UPDATE.
    const audioRaceMeeting = await seedMeeting('recorder', { chunks: 1 });
    await seedReadyWindow('recorder', audioRaceMeeting, [[0, 0, 15, 'Không được chép sau khi hết hạn audio']]);
    const locker2 = new pg.Client({ connectionString: adminUrl });
    await locker2.connect();
    try {
      await locker2.query('BEGIN');
      const pid2 = (await locker2.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await locker2.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR UPDATE', [orgId, audioRaceMeeting]);
      const pending = refuses(tick('recorder', audioRaceMeeting));
      await waitForLockWaiter(pid2);
      await locker2.query('UPDATE ludy_meetings.meeting SET audio_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, audioRaceMeeting]);
      await locker2.query('COMMIT');
      expect(await pending).toEqual({ code: 'MEDIA_RETENTION_PASSED', status: 409 });
      expect(await count('SELECT 1 FROM ludy_meetings.live_line WHERE meeting_id = $1', [audioRaceMeeting])).toBe(0);
    } finally {
      await locker2.query('ROLLBACK').catch(() => undefined);
      await locker2.end();
    }
  });

  it('survives meeting_result draft conflict atomically via ON CONFLICT DO NOTHING without 25P02 and still inserts batched action items', async () => {
    const meetingId = await seedMeeting('recorder', { chunks: 0 });
    await seedLiveLines(meetingId, [[0, 0, 'Hà gửi báo giá bản 1']]);
    const run1 = await seedReadyNotes('recorder', meetingId, {
      summary: 'Bản tóm tắt đã duyệt của người ghi.',
      decisions: ['Giữ nguyên tiến độ'],
      items: [],
    });
    await copyNotes('recorder', meetingId, run1);

    // Recorder reviews the live draft (clears taint -> survives tainted-only DELETE in replaceLiveNotes).
    const draftRow = await sqlAdmin<{ id: string }>(`SELECT id FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'`, [orgId, meetingId]);
    expect(draftRow.rows).toHaveLength(1);
    await app.execute('meetings.draft.review', { meetingId, confirmed: true, ids: [draftRow.rows[0]!.id] }, { actor: asUser('recorder'), orgId });

    // New live line arrives; run2 produces a new summary and 3 action items.
    await seedLiveLines(
      meetingId,
      [[1, 15, 'Cập nhật thêm ba đầu việc mới']],
      `(SELECT started_at + interval '1 millisecond' FROM ludy_kernel.ai_run WHERE id = '${run1}')`,
    );
    const run2 = await seedReadyNotes('recorder', meetingId, {
      summary: 'Bản tóm tắt mới từ Vy không được ghi đè.',
      decisions: ['Quyết định mới'],
      items: [
        { title: 'Đầu việc 1', who: 'Nam', when: '', seconds: 15 },
        { title: 'Đầu việc 2', who: 'Nam', when: '', seconds: 20 },
        { title: 'Đầu việc 3', who: 'Nam', when: '', seconds: 25 },
      ],
    });

    // Must not fail with 25P02: ON CONFLICT DO NOTHING keeps the reviewed draft and ctx.trx completes the action_item batch insert.
    const done = await copyNotes('recorder', meetingId, run2);
    expect(done).toMatchObject({ state: 'ready', runId: run2, decisions: 1, items: 3 });

    const keptDraft = await sqlAdmin<{ summary: string; tainted: boolean; source_run_id: string }>(
      `SELECT summary, tainted, source_run_id FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'`,
      [orgId, meetingId],
    );
    expect(keptDraft.rows).toEqual([{ summary: 'Bản tóm tắt đã duyệt của người ghi.', tainted: false, source_run_id: run1 }]);

    const copiedItems = await sqlAdmin<{ title: string; stage: string; status: string; tainted: boolean; source_run_id: string }>(
      `SELECT title, stage, status, tainted, source_run_id FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 ORDER BY transcript_seconds`,
      [orgId, meetingId],
    );
    expect(copiedItems.rows).toEqual([
      { title: 'Đầu việc 1', stage: 'draft', status: 'suggested', tainted: true, source_run_id: run2 },
      { title: 'Đầu việc 2', stage: 'draft', status: 'suggested', tainted: true, source_run_id: run2 },
      { title: 'Đầu việc 3', stage: 'draft', status: 'suggested', tainted: true, source_run_id: run2 },
    ]);
  });

  it('batches liveTick inserts, deduplicates seq keeping first occurrence, counts only newly inserted non-empty lines, and caps batched action items at ITEMS_PER_MEETING_MAX', async () => {
    const meetingId = await seedMeeting('recorder', { chunks: 2 });
    // Pre-existing seq = 0 in DB should conflict-skip and never be counted in lines.
    await seedLiveLines(meetingId, [[0, 0, 'Dòng đã có sẵn']]);

    const runId = await seedReadyWindow('recorder', meetingId, [
      [0, 0, 15, 'Trùng với DB phải bỏ qua'],
      [1, 15, 30, 'Dòng một bản đầu tiên'],
      [1, 15, 30, 'Dòng một trùng trong batch'],
      [2, 30, 45, ''],
      [3, 45, 60, '\u200B  \u202E\uFEFF'],
      [4, 60, 75, 'Xin cha\u0300o\u200B \u202E\ud800Vi\u0065\u0302\u0323t Nam'],
    ]);

    const ticked = await tick('recorder', meetingId);
    expect(ticked).toMatchObject({ copiedRunId: runId, lines: 2, state: 'waiting', runId: null });

    const storedLines = await sqlAdmin<{ seq: number; text: string; tainted: boolean }>(
      `SELECT seq, text, tainted FROM ludy_meetings.live_line WHERE org_id = $1 AND meeting_id = $2 ORDER BY seq`,
      [orgId, meetingId],
    );
    expect(storedLines.rows).toEqual([
      { seq: 0, text: 'Dòng đã có sẵn', tainted: true },
      { seq: 1, text: 'Dòng một bản đầu tiên', tainted: true },
      { seq: 2, text: '', tainted: true },
      { seq: 3, text: '', tainted: true },
      { seq: 4, text: 'Xin chào Việt Nam', tainted: true },
    ]);
    expect(storedLines.rows[4]!.text).toBe('Xin chào Việt Nam'.normalize('NFC'));

    // Audit row records accurate non-conflicting count (2) and zero user text.
    const audit = await sqlAdmin<{ detail: { lines?: number } }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.live.tick' AND outcome = 'ok' ORDER BY id DESC LIMIT 1`,
      [orgId],
    );
    expect(audit.rows[0]?.detail.lines).toBe(2);

    // Cap batched action_item insert at ITEMS_PER_MEETING_MAX (100).
    const capMeetingId = await seedMeeting('recorder', { chunks: 0 });
    await seedLiveLines(capMeetingId, [[0, 0, 'Thêm đầu việc mới']]);
    for (let i = 0; i < 98; i += 1) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, stage, status, tainted)
         VALUES ($1, $2, $3, $4, 'draft', 'suggested', false)`,
        [orgId, randomUUID(), capMeetingId, `Việc sẵn có ${i}`],
      );
    }
    const capRunId = await seedReadyNotes('recorder', capMeetingId, {
      summary: 'Tóm tắt giới hạn đầu việc.',
      decisions: [],
      items: [
        { title: 'Việc mới 1', who: '', when: '', seconds: 1 },
        { title: 'Việc mới 2', who: '', when: '', seconds: 2 },
        { title: 'Việc mới 3', who: '', when: '', seconds: 3 },
        { title: 'Việc mới 4', who: '', when: '', seconds: 4 },
      ],
    });
    const capDone = await copyNotes('recorder', capMeetingId, capRunId);
    expect(capDone).toMatchObject({ state: 'ready', items: 2 });
    expect(await count('SELECT 1 FROM ludy_meetings.action_item WHERE meeting_id = $1', [capMeetingId])).toBe(100);
  });

  it('scrubs Vietnamese NFD and invisible/control/bidi/surrogate chars, treats invisible-only notes as blank, deduplicates reader profiles, and keeps core usable with AI off', async () => {
    const meetingId = await seedMeeting('recorder', { startedAt: '2026-11-25T02:00:00Z', chunks: 0 });
    // Include recorder in meeting_reader as well to verify profile UUID deduplication (recorder stays a unique match).
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4), ($1, $5, $3, $6)`,
      [orgId, randomUUID(), meetingId, users.recorder, randomUUID(), users.ha],
    );
    await seedLiveLines(meetingId, [[0, 0, 'Hà và Nam chốt báo giá thứ sáu']]);

    // 1. Invisible-only summary, decisions, and item titles are treated as blank (line 177): no draft rows created.
    const blankRunId = await seedReadyNotes('recorder', meetingId, {
      summary: ' \u200B\u202E\uFEFF\u034F ',
      decisions: ['\u200B\u0007 '],
      items: [{ title: '\u200B \u202E', who: 'Hà', when: 'thứ sáu', seconds: 5 }],
    });
    const blankDone = await copyNotes('recorder', meetingId, blankRunId);
    expect(blankDone).toMatchObject({ state: 'ready', decisions: 0, items: 0 });
    expect(await count('SELECT 1 FROM ludy_meetings.meeting_result WHERE meeting_id = $1', [meetingId])).toBe(0);
    expect(await count('SELECT 1 FROM ludy_meetings.action_item WHERE meeting_id = $1', [meetingId])).toBe(0);

    // 2. Decomposed Vietnamese NFD + invisible/bidi/control/lone-surrogate text normalizes cleanly to NFC and matches attendee/date.
    await seedLiveLines(meetingId, [[1, 15, 'Chốt thêm giao việc cho Nam']]);
    const nfdRunId = await seedReadyNotes('recorder', meetingId, {
      summary: 'To\u0301m ta\u0306\u0301t\u200B cuo\u0323\u0302c ho\u0323p\r\nDo\u0300ng 2\u202E\ud800\u0007',
      decisions: ['Giu\u031B\u0303 gia\u0301 cu\u0303\u200B\u202E', '\u200B  '],
      items: [
        { title: 'Gu\u031B\u0309i ba\u0301o gia\u0301\u200B\ud800', who: 'Ha\u0300\u200B', when: 'thu\u031B\u0301 sa\u0301u\u202E', seconds: 10 },
        { title: 'Ky\u0301 ho\u031B\u0323p đo\u0302\u0300ng', who: 'Nam\u200B', when: 'nga\u0300y mai\u200B', seconds: 20 },
        { title: 'Gọi 0987\u200B654\u200B321', who: 'user\u200B@evil.test', when: 'https://evil\u200B.test', seconds: 30 },
      ],
    });
    const nfdDone = await copyNotes('recorder', meetingId, nfdRunId);
    expect(nfdDone).toMatchObject({ state: 'ready', decisions: 1, items: 3 });

    const resultRow = await sqlAdmin<{ summary: string; decisions: string[]; tainted: boolean }>(
      `SELECT summary, decisions, tainted FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'`,
      [orgId, meetingId],
    );
    expect(resultRow.rows).toEqual([
      {
        summary: 'Tóm tắt cuộc họp\nDòng 2'.normalize('NFC'),
        decisions: ['Giữ giá cũ'.normalize('NFC')],
        tainted: true,
      },
    ]);

    const itemRows = await sqlAdmin<{
      title: string;
      who_drafted: string;
      who_parsed: string | null;
      when_drafted: string;
      when_parsed: string | null;
      flags: string[];
      stage: string;
      status: string;
      tainted: boolean;
    }>(
      `SELECT title, who_drafted, who_parsed, when_drafted, when_parsed::text, flags, stage, status, tainted
         FROM ludy_meetings.action_item
        WHERE org_id = $1 AND meeting_id = $2
        ORDER BY transcript_seconds`,
      [orgId, meetingId],
    );
    expect(itemRows.rows).toEqual([
      {
        title: 'Gửi báo giá'.normalize('NFC'),
        who_drafted: 'Hà'.normalize('NFC'),
        who_parsed: users.ha,
        when_drafted: 'thứ sáu'.normalize('NFC'),
        when_parsed: '2026-11-27',
        flags: [],
        stage: 'draft',
        status: 'suggested',
        tainted: true,
      },
      {
        title: 'Ký hợp đồng'.normalize('NFC'),
        who_drafted: 'Nam',
        who_parsed: users.recorder,
        when_drafted: 'ngày mai'.normalize('NFC'),
        when_parsed: '2026-11-26',
        flags: [],
        stage: 'draft',
        status: 'suggested',
        tainted: true,
      },
      {
        title: 'Gọi 0987654321',
        who_drafted: '',
        who_parsed: null,
        when_drafted: '',
        when_parsed: null,
        flags: ['contact_in_title'],
        stage: 'draft',
        status: 'suggested',
        tainted: true,
      },
    ]);

    // No task is auto-created by copying Vy suggestions, and the meeting stays readable when AI is turned off.
    expect(await count('SELECT 1 FROM ludy_kernel.task WHERE org_id = $1 AND source_ref IS NOT NULL', [orgId])).toBe(0);
    setLiveNotesEnabled(false);
    setSummaryEnabled(false);
    try {
      expect(await app.query('meetings.meeting.get', { meetingId }, { actor: asUser('recorder'), orgId })).toMatchObject({ id: meetingId });
    } finally {
      setLiveNotesEnabled(true);
      setSummaryEnabled(true);
    }
  });
});
