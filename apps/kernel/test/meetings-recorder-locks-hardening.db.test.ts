// SPDX-License-Identifier: AGPL-3.0-only
// Real-Postgres RLS regression suite for recorder-gated meeting command hardening (#11210):
//   - Deterministic ctx.now Vietnam UTC+7 retention boundaries across summaryStart, summaryStatus,
//     draftReview, labelSuggestStart, labelSuggestStatus, and meetingSetPlace
//   - Post-lock FOR NO KEY UPDATE verification against concurrent expiry, deletion, and recorder transfer
//     (403 FORBIDDEN vs 404 MEETING_NOT_FOUND RLS disambiguation) for summaryStart, draftReview (with and
//     without input.transcript), labelSuggestStart, and meetingSetPlace
//   - Preservation of summaryStatus return reasons ('off' | 'not_recorder' | null) for member-vy-ports
//   - Bounded ordered draftReview clearing >500 tainted draft segments in chunks of 500 with AI off
//   - Post-lock 5-label cap enforcement in labelSuggestStart (LABELS_FULL, 0 metered runs created)
//   - Vietnamese NFD-to-NFC place normalization at MEETING_PLACE_MAX (200/201 code points) with AI off
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MEETING_LABELS_MAX, MEETING_PLACE_MAX } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, setSummaryEnabled, vnDay } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3_600_000;

suite('meetings recorder locks and clock hardening (#11210)', () => {
  const dbName = `ludy_test_rec_locks_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: pg.Pool;
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const query = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({
        code: (error as { code?: string }).code ?? 'ERR',
        status: (error as { status?: number }).status ?? 0,
      }),
    );

  async function admin<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await adminPool.connect();
    let failed = false;
    try {
      return await fn(c);
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      c.release(failed);
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    adminPool.query<R>(text, params);

  async function waitForLockWaiters(blockingPid: number, expectedCount = 1): Promise<void> {
    for (let i = 0; i < 80; i += 1) {
      const res = await adminPool.query<{ n: string }>(
        `WITH RECURSIVE blocked(pid) AS (
           SELECT pid
           FROM pg_catalog.pg_stat_activity
           WHERE datname = $1
             AND wait_event_type = 'Lock'
             AND $2::int = ANY(pg_catalog.pg_blocking_pids(pid))
           UNION
           SELECT a.pid
           FROM pg_catalog.pg_stat_activity a
           JOIN blocked b ON b.pid = ANY(pg_catalog.pg_blocking_pids(a.pid))
           WHERE a.datname = $1
             AND a.wait_event_type = 'Lock'
         )
         SELECT count(*)::text AS n FROM blocked`,
        [dbName, blockingPid],
      );
      if (Number(res.rows[0]?.n ?? 0) >= expectedCount) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting for ${expectedCount} waiter(s) on backend pid ${blockingPid}`);
  }

  async function seedMeeting(
    recorder: string,
    opts: {
      visibility?: 'attendees' | 'org';
      readers?: string[];
      textRetentionDate?: string | null;
      taintedDraftSegment?: boolean;
      taintedDraftResult?: boolean;
    } = {},
  ): Promise<{ meetingId: string; draftResultId: string | null }> {
    const meetingId = randomUUID();
    const visibility = opts.visibility ?? 'attendees';
    const retentionExpr = opts.textRetentionDate === undefined ? 'current_date + 365' : '$5::date';
    const params: unknown[] = [orgId, meetingId, users[recorder], visibility];
    if (opts.textRetentionDate !== undefined) params.push(opts.textRetentionDate);

    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date
       )
       VALUES (
         $1, $2, 'Họp kiểm thử khóa', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800,
         $3, $4, 'ready', 'told_at_start', $3,
         now(), '1.0', current_date + 30, ${retentionExpr}
       )`,
      params,
    );

    if (visibility === 'attendees') {
      for (const reader of opts.readers ?? []) {
        await sqlAdmin(
          `INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)`,
          [orgId, randomUUID(), meetingId, users[reader]],
        );
      }
    }

    if (opts.taintedDraftSegment) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage, tainted)
         VALUES ($1, $2, $3, 0, 10, 'Hà', 'Nội dung cuộc họp mẫu', 'draft', true)`,
        [orgId, randomUUID(), meetingId],
      );
    }

    let draftResultId: string | null = null;
    if (opts.taintedDraftResult) {
      draftResultId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted)
         VALUES ($1, $2, $3, 'Bản nháp tóm tắt', '[]'::jsonb, 'manual', 'draft', true)`,
        [orgId, draftResultId, meetingId],
      );
    }

    return { meetingId, draftResultId };
  }

  const vyRunCount = async (meetingId: string): Promise<number> => {
    const res = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND subject_id = $2`,
      [orgId, meetingId],
    );
    return Number(res.rows[0]?.n ?? 0);
  };

  const placeOf = async (meetingId: string): Promise<string | null | undefined> => {
    const res = await sqlAdmin<{ place: string | null }>(
      `SELECT place FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2`,
      [orgId, meetingId],
    );
    return res.rows[0]?.place;
  };

  const taintedDraftCounts = async (meetingId: string): Promise<{ results: number; segments: number }> => {
    const res = await sqlAdmin<{ results: string; segments: string }>(
      `SELECT
         (SELECT count(*)::text FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft' AND tainted) AS results,
         (SELECT count(*)::text FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft' AND tainted) AS segments`,
      [orgId, meetingId],
    );
    return {
      results: Number(res.rows[0]?.results ?? 0),
      segments: Number(res.rows[0]?.segments ?? 0),
    };
  };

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
    adminPool = createPool({ connectionString: adminUrl, max: 4 });
    const appPool = createPool({ connectionString: appUrl.toString(), max: 8 });
    pools.push(adminPool, appPool);

    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);

    for (const key of ['owner', 'recorder', 'otherRecorder', 'reader', 'nouse']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'rec-locks-hardening',
        subject: key,
        email: `${key}@rec-locks.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Khóa Cuộc Họp')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member')`,
      [orgId, users.recorder, users.otherRecorder, users.reader, users.nouse],
    );
  }, 300_000);

  afterEach(() => {
    vi.useRealTimers();
    setSummaryEnabled(true);
  });

  afterAll(async () => {
    vi.useRealTimers();
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces deterministic ctx.now Vietnam UTC+7 retention boundaries across all six handlers', async () => {
    const cutoffDay = vnDay(new Date(Date.now() + 15 * DAY_MS));
    const cutoffStartMs = Date.parse(`${cutoffDay}T00:00:00Z`) - VN_OFFSET_MS;
    const beforeMidnight = new Date(cutoffStartMs - 1_000); // 23:59:59+07:00 day before cutoffDay
    const atMidnight = new Date(cutoffStartMs); // 00:00:00+07:00 on cutoffDay

    const beforeCase = await seedMeeting('recorder', {
      textRetentionDate: cutoffDay,
      taintedDraftSegment: true,
      taintedDraftResult: true,
    });
    const afterCase = await seedMeeting('recorder', {
      textRetentionDate: cutoffDay,
      taintedDraftSegment: true,
      taintedDraftResult: true,
    });
    const beforeResult = await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', {
      meetingId: beforeCase.meetingId,
    });
    const afterResult = await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', {
      meetingId: afterCase.meetingId,
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 1 second before Vietnam midnight: all 6 handlers allow the meeting.
      vi.setSystemTime(beforeMidnight);
      expect(await query('recorder', 'meetings.summary.status', { meetingId: beforeCase.meetingId })).toEqual({
        meetingId: beforeCase.meetingId,
        enabled: true,
        reason: null,
        state: 'none',
        runId: null,
        errorCode: null,
        copied: false,
      });
      expect(await query('recorder', 'meetings.label.suggest_status', { meetingId: beforeCase.meetingId })).toEqual({
        meetingId: beforeCase.meetingId,
        enabled: true,
        reason: null,
      });
      expect(
        await exec('recorder', 'meetings.meeting.set_place', { meetingId: beforeCase.meetingId, place: 'Phòng họp A' }),
      ).toEqual({ meetingId: beforeCase.meetingId, place: 'Phòng họp A' });
      expect(await exec('recorder', 'meetings.label.suggest_start', { meetingId: beforeCase.meetingId })).toMatchObject({
        meetingId: beforeCase.meetingId,
      });
      expect(await exec('recorder', 'meetings.summary.start', { meetingId: beforeCase.meetingId })).toMatchObject({
        meetingId: beforeCase.meetingId,
      });
      expect(
        await exec('recorder', 'meetings.draft.review', {
          meetingId: beforeCase.meetingId,
          confirmed: true,
          ids: [beforeCase.draftResultId as string],
          transcript: beforeResult.transcriptUnreadKey,
        }),
      ).toEqual({ meetingId: beforeCase.meetingId, cleared: 2 });

      // Exactly at Vietnam midnight on text_retention_date: all 6 handlers fail closed with 404 MEETING_NOT_FOUND.
      vi.setSystemTime(atMidnight);
      expect(await refuses(query('recorder', 'meetings.summary.status', { meetingId: afterCase.meetingId }))).toEqual({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(
        await refuses(query('recorder', 'meetings.label.suggest_status', { meetingId: afterCase.meetingId })),
      ).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(
        await refuses(exec('recorder', 'meetings.summary.start', { meetingId: afterCase.meetingId })),
      ).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(
        await refuses(exec('recorder', 'meetings.label.suggest_start', { meetingId: afterCase.meetingId })),
      ).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(
        await refuses(
          exec('recorder', 'meetings.draft.review', {
            meetingId: afterCase.meetingId,
            confirmed: true,
            ids: [afterCase.draftResultId as string],
            transcript: afterResult.transcriptUnreadKey,
          }),
        ),
      ).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(
        await refuses(
          exec('recorder', 'meetings.meeting.set_place', { meetingId: afterCase.meetingId, place: 'Phòng hết hạn' }),
        ),
      ).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
    } finally {
      vi.useRealTimers();
    }

    expect(await vyRunCount(afterCase.meetingId)).toBe(0);
    expect(await placeOf(afterCase.meetingId)).toBeNull();
    expect(await taintedDraftCounts(afterCase.meetingId)).toEqual({ results: 1, segments: 1 });
  });

  it('re-verifies retention expiry, deletion, and recorder transfer under FOR NO KEY UPDATE (404 vs 403) across all four commands', async () => {
    const todayVn = vnDay(new Date());

    type CommandCase = {
      label: string;
      run: (meetingId: string, draftResultId: string, unreadKey: string) => Promise<unknown>;
    };
    const cases: readonly CommandCase[] = [
      {
        label: 'meetings.summary.start',
        run: (meetingId) => exec('recorder', 'meetings.summary.start', { meetingId }),
      },
      {
        label: 'meetings.draft.review (ids only)',
        run: (meetingId, draftResultId) =>
          exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [draftResultId] }),
      },
      {
        label: 'meetings.draft.review (with transcript)',
        run: (meetingId, _draftResultId, unreadKey) =>
          exec('recorder', 'meetings.draft.review', { meetingId, confirmed: true, ids: [], transcript: unreadKey }),
      },
      {
        label: 'meetings.label.suggest_start',
        run: (meetingId) => exec('recorder', 'meetings.label.suggest_start', { meetingId }),
      },
      {
        label: 'meetings.meeting.set_place',
        run: (meetingId) => exec('recorder', 'meetings.meeting.set_place', { meetingId, place: 'Phòng sau khóa' }),
      },
    ];

    for (const c of cases) {
      // 1. Concurrent text-retention expiry while waiting on FOR NO KEY UPDATE -> 404 MEETING_NOT_FOUND.
      {
        const { meetingId, draftResultId } = await seedMeeting('recorder', {
          visibility: 'org',
          taintedDraftSegment: true,
          taintedDraftResult: true,
        });
        const unreadKey = (await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', { meetingId }))
          .transcriptUnreadKey;

        await admin(async (conn) => {
          const pid = (await conn.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
          await conn.query('BEGIN');
          await conn.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
            orgId,
            meetingId,
          ]);
          const pending = refuses(c.run(meetingId, draftResultId as string, unreadKey));
          await waitForLockWaiters(pid, 1);
          await conn.query(
            'UPDATE ludy_meetings.meeting SET text_retention_date = $3::date WHERE org_id = $1 AND id = $2',
            [orgId, meetingId, todayVn],
          );
          await conn.query('COMMIT');
          expect(await pending, `${c.label} concurrent expiry`).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
        });

        expect(await vyRunCount(meetingId), `${c.label} expiry runs`).toBe(0);
        expect(await placeOf(meetingId), `${c.label} expiry place`).toBeNull();
        expect(await taintedDraftCounts(meetingId), `${c.label} expiry draft`).toEqual({ results: 1, segments: 1 });
      }

      // 2. Concurrent meeting deletion while waiting on FOR NO KEY UPDATE -> 404 MEETING_NOT_FOUND.
      {
        const { meetingId, draftResultId } = await seedMeeting('recorder', {
          visibility: 'org',
          taintedDraftSegment: true,
          taintedDraftResult: true,
        });
        const unreadKey = (await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', { meetingId }))
          .transcriptUnreadKey;

        await admin(async (conn) => {
          const pid = (await conn.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
          await conn.query('BEGIN');
          await conn.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
            orgId,
            meetingId,
          ]);
          const pending = refuses(c.run(meetingId, draftResultId as string, unreadKey));
          await waitForLockWaiters(pid, 1);
          await conn.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, meetingId]);
          await conn.query('COMMIT');
          expect(await pending, `${c.label} concurrent delete`).toEqual({ code: 'MEETING_NOT_FOUND', status: 404 });
        });

        expect(await vyRunCount(meetingId), `${c.label} delete runs`).toBe(0);
      }

      // 3. Concurrent recorder transfer on a still-readable org meeting -> meeting_update RLS yields 0 rows,
      // unlocked openMeeting re-reads the meeting and disambiguates to 403 FORBIDDEN.
      {
        const { meetingId, draftResultId } = await seedMeeting('recorder', {
          visibility: 'org',
          taintedDraftSegment: true,
          taintedDraftResult: true,
        });
        const unreadKey = (await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', { meetingId }))
          .transcriptUnreadKey;

        await admin(async (conn) => {
          const pid = (await conn.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
          await conn.query('BEGIN');
          await conn.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
            orgId,
            meetingId,
          ]);
          const pending = refuses(c.run(meetingId, draftResultId as string, unreadKey));
          await waitForLockWaiters(pid, 1);
          await conn.query(
            'UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2',
            [orgId, meetingId, users.otherRecorder],
          );
          await conn.query('COMMIT');
          expect(await pending, `${c.label} concurrent transfer readable`).toEqual({ code: 'FORBIDDEN', status: 403 });
        });

        expect(await vyRunCount(meetingId), `${c.label} transfer runs`).toBe(0);
        expect(await placeOf(meetingId), `${c.label} transfer place`).toBeNull();
        expect(await taintedDraftCounts(meetingId), `${c.label} transfer draft`).toEqual({ results: 1, segments: 1 });
      }

      // 4. Concurrent recorder transfer on an attendees-only meeting where the old recorder is not a reader -> 404 MEETING_NOT_FOUND.
      {
        const { meetingId, draftResultId } = await seedMeeting('recorder', {
          visibility: 'attendees',
          readers: [],
          taintedDraftSegment: true,
          taintedDraftResult: true,
        });
        const unreadKey = (await query<{ transcriptUnreadKey: string }>('recorder', 'meetings.result.get', { meetingId }))
          .transcriptUnreadKey;

        await admin(async (conn) => {
          const pid = (await conn.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
          await conn.query('BEGIN');
          await conn.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
            orgId,
            meetingId,
          ]);
          const pending = refuses(c.run(meetingId, draftResultId as string, unreadKey));
          await waitForLockWaiters(pid, 1);
          await conn.query(
            'UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2',
            [orgId, meetingId, users.otherRecorder],
          );
          await conn.query('COMMIT');
          expect(await pending, `${c.label} concurrent transfer unreadable`).toEqual({
            code: 'MEETING_NOT_FOUND',
            status: 404,
          });
        });

        expect(await vyRunCount(meetingId), `${c.label} transfer-unreadable runs`).toBe(0);
      }
    }
  }, 60_000);

  it('preserves summaryStatus reasons (off, not_recorder, null) so member-vy-ports maps vy.use via run.start', async () => {
    const { meetingId } = await seedMeeting('nouse', { visibility: 'org', taintedDraftSegment: true });
    await exec('owner', 'kernel.member.permission.set', {
      userId: users.nouse,
      permission: 'vy.use',
      allowed: false,
    });

    // summaryStatus keeps its narrow reason set ('off' | 'not_recorder' | null); vy.use refusal is mapped by summaryStart -> run.start.
    expect(await query('nouse', 'meetings.summary.status', { meetingId })).toEqual({
      meetingId,
      enabled: true,
      reason: null,
      state: 'none',
      runId: null,
      errorCode: null,
      copied: false,
    });
    expect(await query('reader', 'meetings.summary.status', { meetingId })).toEqual({
      meetingId,
      enabled: false,
      reason: 'not_recorder',
      state: 'none',
      runId: null,
      errorCode: null,
      copied: false,
    });
    expect(await refuses(exec('nouse', 'meetings.summary.start', { meetingId }))).toEqual({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });

    setSummaryEnabled(false);
    expect(await query('nouse', 'meetings.summary.status', { meetingId })).toEqual({
      meetingId,
      enabled: false,
      reason: 'off',
      state: 'none',
      runId: null,
      errorCode: null,
      copied: false,
    });
  });

  it('clears >500 tainted draft segments in deterministic batches with AI off and writes count-only audit', async () => {
    const { meetingId, draftResultId } = await seedMeeting('recorder', { taintedDraftResult: true });
    const segmentCount = 550;
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage, tainted)
       SELECT $1::uuid, gen_random_uuid(), $2::uuid, (g - 1) * 5, g * 5, 'Hà', 'Dòng nháp bí mật ' || g, 'draft', true
       FROM generate_series(1, $3::int) AS g`,
      [orgId, meetingId, segmentCount],
    );

    const before = await query<{ transcriptDraft: number; transcriptUnread: number; transcriptUnreadKey: string }>(
      'recorder',
      'meetings.result.get',
      { meetingId },
    );
    expect(before.transcriptDraft).toBe(segmentCount);
    expect(before.transcriptUnread).toBe(segmentCount);

    setSummaryEnabled(false);
    const reviewed = await exec<{ meetingId: string; cleared: number }>('recorder', 'meetings.draft.review', {
      meetingId,
      confirmed: true,
      ids: [draftResultId as string],
      transcript: before.transcriptUnreadKey,
    });
    expect(reviewed).toEqual({ meetingId, cleared: segmentCount + 1 });
    expect(await taintedDraftCounts(meetingId)).toEqual({ results: 0, segments: 0 });

    const audit = await sqlAdmin<{ detail: unknown }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.draft.review' AND outcome = 'ok' AND target_id = $2`,
      [orgId, meetingId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.detail).toEqual({ meetingId, count: segmentCount + 1 });
    expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('bí mật');
  });

  it('enforces the 5-label cap under FOR NO KEY UPDATE in labelSuggestStart without creating a Vy run', async () => {
    const { meetingId } = await seedMeeting('recorder');
    for (let i = 1; i < MEETING_LABELS_MAX; i += 1) {
      await exec('recorder', 'meetings.label.add', { meetingId, label: `Nhãn ${i}` });
    }

    await admin(async (conn) => {
      const pid = (await conn.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await conn.query('BEGIN');
      await conn.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [
        orgId,
        meetingId,
      ]);
      const pending = refuses(exec('recorder', 'meetings.label.suggest_start', { meetingId }));
      await waitForLockWaiters(pid, 1);
      await conn.query(
        `INSERT INTO ludy_meetings.meeting_label (org_id, id, meeting_id, label, created_by)
         VALUES ($1, $2, $3, 'Nhãn 5', $4)`,
        [orgId, randomUUID(), meetingId, users.recorder],
      );
      await conn.query('COMMIT');
      expect(await pending).toEqual({ code: 'LABELS_FULL', status: 422 });
    });

    expect(await vyRunCount(meetingId)).toBe(0);
  });

  it('normalizes Vietnamese NFD place strings to NFC before MEETING_PLACE_MAX checks and works with AI off', async () => {
    const { meetingId } = await seedMeeting('recorder');
    setSummaryEnabled(false);

    const nfdPlace = '  Ta\u0302\u0300ng 3,\u200B Nguye\u0302\u0303n Hue\u0302\u0323  ';
    const expectedNfc = 'Tầng 3, Nguyễn Huệ';
    expect(nfdPlace.normalize('NFC').trim()).not.toBe(nfdPlace.trim());

    const saved = await exec<{ meetingId: string; place: string | null }>('recorder', 'meetings.meeting.set_place', {
      meetingId,
      place: nfdPlace,
    });
    expect(saved).toEqual({ meetingId, place: expectedNfc });
    expect(await placeOf(meetingId)).toBe(expectedNfc);

    // 200 NFD Vietnamese characters (600 code points in NFD, 200 code points in NFC) must be accepted and stored as NFC.
    const nfdAtCap = 'e\u0302\u0323'.repeat(MEETING_PLACE_MAX);
    const nfcAtCap = 'ệ'.repeat(MEETING_PLACE_MAX);
    expect([...nfdAtCap].length).toBe(MEETING_PLACE_MAX * 3);
    expect([...nfcAtCap].length).toBe(MEETING_PLACE_MAX);

    const atCap = await exec<{ meetingId: string; place: string | null }>('recorder', 'meetings.meeting.set_place', {
      meetingId,
      place: nfdAtCap,
    });
    expect(atCap).toEqual({ meetingId, place: nfcAtCap });
    expect(await placeOf(meetingId)).toBe(nfcAtCap);

    // 201 NFD Vietnamese characters (201 code points in NFC) must fail with 422 MEETING_PLACE_TOO_LONG without overwriting.
    const nfdOverCap = 'e\u0302\u0323'.repeat(MEETING_PLACE_MAX + 1);
    expect(
      await refuses(exec('recorder', 'meetings.meeting.set_place', { meetingId, place: nfdOverCap })),
    ).toEqual({ code: 'MEETING_PLACE_TOO_LONG', status: 422 });
    expect(await placeOf(meetingId)).toBe(nfcAtCap);
  });
});
