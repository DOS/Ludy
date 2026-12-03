// SPDX-License-Identifier: AGPL-3.0-only
// The taint of a meeting's model-written text and the discard of a summary run on PostgreSQL 17 (issue #2580, ADR-0047 point 8, meetings plan M6 part B1):
// - `tainted` is set only by an insert; no update sets it, a superuser included; the tenant context (every user request) cannot change it at all, and only
//   ludy_meetings.draft_review clears it, for the meeting's recorder alone, in a user context;
// - a draft that is still tainted is never published, whoever asks;
// - a meeting's removal cancels the live Vy runs and deletes every private result row bound to ('meeting', meeting.id) across any feature, finished results included (#2580, #6040).
// Part of the invariant suite; it imports package code under test, never helpers from outside test/invariant/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { contextToken } from './fixtures/context-token.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meeting taint and summary discard on PostgreSQL (#2580, ADR-0047)', () => {
  const dbName = `ludy_test_meetings_taint_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users = { owner: '', recorder: '' };
  const meetingId = randomUUID();
  const ids = { result: randomUUID(), item: randomUUID() };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const asRecorder = (c: pg.Client) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(users.recorder, orgId)]);

  // Runs sql in a transaction that is always rolled back, as the recorder (the app login in their context) or as the superuser; reports the error code or the rows.
  async function attempt(who: 'recorder' | 'superuser', text: string, params: unknown[] = []): Promise<{ code: string | null; message: string; rows: number }> {
    const c = createDbClient({ connectionString: who === 'recorder' ? appUrl : adminUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      if (who === 'recorder') await asRecorder(c);
      try {
        const res = await c.query(text, params);
        return { code: null, message: '', rows: res.rowCount ?? 0 };
      } catch (error) {
        return { code: (error as { code?: string }).code ?? 'ERR', message: (error as Error).message, rows: 0 };
      }
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  // Runs fn as the recorder in a transaction that is COMMITTED (a review is meant to stay).
  async function withRecorder<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await asRecorder(c);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      await c.end();
    }
  }
  // As another member (the owner) or with no context at all, rolled back.
  async function attemptAs(who: 'owner' | 'none', text: string, params: unknown[]): Promise<{ code: string | null }> {
    const c = createDbClient({ connectionString: appUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      if (who === 'owner') await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(users.owner, orgId)]);
      try {
        await c.query(text, params);
        return { code: null };
      } catch (error) {
        return { code: (error as { code?: string }).code ?? 'ERR' };
      }
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    appUrl = url.toString();
    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of Object.keys(users) as Array<keyof typeof users>) users[key] = await upsertIdentity(db, { issuer: 'meetings-taint', subject: key, email: `${key}@meetings-taint.test`, name: null });
    orgId = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Dấu vết')).orgId;
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, users.recorder]);
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, meetingId, users.recorder],
      );
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, tainted) VALUES ($1, $2, $3, 'Tóm tắt', '["a"]', 'meetings.summary', true)`, [orgId, ids.result, meetingId]);
      await c.query(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, tainted) VALUES ($1, $2, $3, 'Việc', true)`, [orgId, ids.item, meetingId]);
    });
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lets the recorder insert a tainted draft (the copy of a Vy result) but never turns an existing row tainted', async () => {
    expect((await attempt('recorder', `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, tainted) VALUES ($1, $2, $3, 'Từ Vy', true)`, [orgId, randomUUID(), meetingId])).code).toBeNull();
    for (const who of ['recorder', 'superuser'] as const) {
      // A clear row made tainted again, whoever asks, whatever else changes with it.
      const clear = randomUUID();
      await admin((c) => c.query(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, tainted) VALUES ($1, $2, $3, 'Của tôi', false)`, [orgId, clear, meetingId]));
      const res = await attempt(who, `UPDATE ludy_meetings.action_item SET tainted = true, title = 'Đã đổi' WHERE org_id = $1 AND id = $2`, [orgId, clear]);
      expect(res.code, `${who} making an item tainted`).toBe('42501');
      // The recorder is stopped by the column grant, the superuser (who has every grant) by the trigger.
      expect(res.message).toMatch(who === 'recorder' ? /permission denied for table action_item/ : /MEETINGS_TAINT_FORBIDDEN/);
      await admin((c) => c.query(`DELETE FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2`, [orgId, clear]));
    }
    const clearResult = randomUUID();
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`, [orgId, meetingId]);
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, feature, stage, tainted) VALUES ($1, $2, $3, 'Của tôi', 'manual', 'published', false)`, [orgId, clearResult, meetingId]);
    });
    expect((await attempt('superuser', `UPDATE ludy_meetings.meeting_result SET tainted = true WHERE org_id = $1 AND id = $2`, [orgId, clearResult])).code).toBe('42501');
    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND id = $2`, [orgId, clearResult]));
  });

  it('does not let the tenant context change the mark, and clears it only through draft_review for the recorder', async () => {
    // Directly, as the recorder: clearing is refused, with or without a change of the text.
    for (const text of [
      `UPDATE ludy_meetings.action_item SET tainted = false WHERE org_id = $1 AND id = $2`,
      `UPDATE ludy_meetings.action_item SET tainted = false, title = 'Việc đã sửa' WHERE org_id = $1 AND id = $2`,
    ]) {
      const res = await attempt('recorder', text, [orgId, ids.item]);
      expect(res.code).toBe('42501');
      expect(res.message).toMatch(/permission denied for table action_item|MEETINGS_TAINT_FORBIDDEN/);
    }
    expect((await attempt('recorder', `UPDATE ludy_meetings.meeting_result SET tainted = false, summary = 'Đã sửa' WHERE org_id = $1 AND id = $2`, [orgId, ids.result])).code).toBe('42501');
    // Through the recorder's review: one item, or the whole draft (the count is the rows that lost the mark).
    expect((await attempt('recorder', `SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [orgId, meetingId, [ids.item]])).rows).toBe(1);
    const all = await withRecorder(async (c) => (await c.query<{ n: number }>(`SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[]) AS n`, [orgId, meetingId, [ids.result, randomUUID()]])).rows[0]?.n);
    // Only the rows named: the result here; an id that is no row of this meeting changes nothing, and the item (not named) keeps its mark.
    expect(all).toBe(1);
    const left = await admin((c) => c.query<{ tainted: boolean }>(`SELECT tainted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2`, [orgId, ids.item]));
    expect(left.rows[0]?.tainted).toBe(true);
    // Nobody else reviews: not another member, and not a session with no context.
    for (const who of ['owner', 'none'] as const) {
      const res = await attemptAs(who, `SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [orgId, meetingId, [ids.item]]);
      expect(res.code, `${who} reviewing`).toBe('42501');
    }
    // Another org's id never matches, and neither does a real second org's meeting: the recorder of one org's meeting reviews nothing of another's.
    expect((await attempt('recorder', `SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [randomUUID(), meetingId, [ids.item]])).code).toBe('42501');
    const otherOrg = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Org hai')).orgId;
    const otherMeeting = randomUUID();
    const otherItem = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [otherOrg, users.recorder]);
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp org hai', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [otherOrg, otherMeeting, users.recorder],
      );
      await c.query(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, tainted) VALUES ($1, $2, $3, 'Việc org hai', true)`, [otherOrg, otherItem, otherMeeting]);
    });
    // The recorder is in both orgs; in this org's context the other org's meeting is not theirs to review, named by either org id.
    expect((await attempt('recorder', `SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [orgId, otherMeeting, [otherItem]])).code).toBe('42501');
    expect((await attempt('recorder', `SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [otherOrg, otherMeeting, [otherItem]])).code).toBe('42501');
    const kept = await admin((c) => c.query<{ tainted: boolean }>(`SELECT tainted FROM ludy_meetings.action_item WHERE org_id = $1 AND id = $2`, [otherOrg, otherItem]));
    expect(kept.rows[0]?.tainted).toBe(true);
  });

  it('never publishes a draft that is still tainted, and publishes it once the recorder has reviewed it', async () => {
    const draftItem = randomUUID();
    const draftResult = randomUUID();
    await admin(async (c) => {
      await c.query(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'`, [orgId, meetingId]);
      await c.query(`INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, tainted) VALUES ($1, $2, $3, 'Chưa đọc', true)`, [orgId, draftItem, meetingId]);
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, feature, tainted) VALUES ($1, $2, $3, 'Chưa đọc', 'meetings.summary', true)`, [orgId, draftResult, meetingId]);
    });
    for (const who of ['recorder', 'superuser'] as const) {
      for (const [table, id] of [['action_item', draftItem], ['meeting_result', draftResult]] as const) {
        const res = await attempt(who, `UPDATE ludy_meetings.${table} SET stage = 'published' WHERE org_id = $1 AND id = $2`, [orgId, id]);
        expect(res.code, `${who} publishing a tainted ${table}`).toBe('42501');
        expect(res.message).toContain('MEETINGS_DRAFT_NOT_REVIEWED');
      }
    }
    await withRecorder((c) => c.query(`SELECT ludy_meetings.draft_review($1::uuid, $2::uuid, $3::uuid[])`, [orgId, meetingId, [draftItem, draftResult]]));
    expect((await attempt('recorder', `UPDATE ludy_meetings.action_item SET stage = 'published' WHERE org_id = $1 AND id = $2`, [orgId, draftItem])).rows).toBe(1);
  });

  it('cancels the live summary run of a meeting that is removed, and deletes its result (a finished one too)', async () => {
    const removed = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp sẽ xóa', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, removed, users.recorder],
      ),
    );
    const actor = { type: 'user' as const, userId: users.recorder, aal: 'aal1' as const };
    const live = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.summary', subjectType: 'meeting', subjectId: removed }, { actor, orgId });
    const stateOf = (runId: string) => admin((c) => c.query<{ run: string | null; error: string | null; results: string }>(
      `SELECT (SELECT status FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2) AS run, (SELECT error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2) AS error,
              (SELECT count(*) FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND run_id = $2)::text AS results`,
      [orgId, runId],
    ));
    expect((await stateOf(live.runId)).rows[0]).toEqual({ run: 'running', error: null, results: '1' });
    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2`, [orgId, removed]));
    expect((await stateOf(live.runId)).rows[0]).toEqual({ run: 'cancelled', error: 'MEETING_REMOVED', results: '0' });
    // A finished result that was never copied goes too.
    const second = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp thứ hai', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, second, users.recorder],
      ),
    );
    const done = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.summary', subjectType: 'meeting', subjectId: second }, { actor, orgId });
    await runtime.execute('kernel.member_vy.result.store', { runId: done.runId, outcome: { status: 'ready', body: '{"summary":"x","decisions":[],"items":[],"dropped":0}' } }, { actor, orgId });
    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2`, [orgId, second]));
    expect((await stateOf(done.runId)).rows[0]?.results).toBe('0');
  });

  it('cancels and deletes private Vy runs and results by subject (meeting, id) for any feature without a feature allowlist (#6040)', async () => {
    const removed = randomUUID();
    const sibling = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp xóa mọi feature', 'vi', now(), now(), 60, $4, 'attendees', 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, current_date + 365),
                ($1, $3, 'Họp còn lại', 'vi', now(), now(), 60, $4, 'attendees', 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, removed, sibling, users.recorder],
      ),
    );
    const actor = { type: 'user' as const, userId: users.recorder, aal: 'aal1' as const };
    const adherence = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.adherence', subjectType: 'meeting', subjectId: removed }, { actor, orgId });
    const siblingRun = await runtime.execute<{ runId: string }>('kernel.member_vy.run.start', { feature: 'meetings.summary', subjectType: 'meeting', subjectId: sibling }, { actor, orgId });
    await runtime.execute('kernel.member_vy.result.store', { runId: siblingRun.runId, outcome: { status: 'ready', body: '{"summary":"keep","decisions":[],"items":[],"dropped":0}' } }, { actor, orgId });

    const agentId = (
      await admin((c) => c.query<{ agent_id: string }>(`SELECT agent_id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2`, [orgId, siblingRun.runId]))
    ).rows[0]!.agent_id;

    const unlistedLiveRunId = randomUUID();
    const unlistedDoneRunId = randomUUID();
    const dealRunId = randomUUID();
    await withRecorder(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, expires_at)
         VALUES ($1, $2, $3, 'meetings', 'meetings.future_unlisted', 'running', true, now(), now() + interval '30 minutes')`,
        [orgId, unlistedLiveRunId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, status, expires_at)
         VALUES ($1, $2, $3, 'meetings.future_unlisted', 'meeting', $4, 'running', now() + interval '30 days')`,
        [orgId, users.recorder, unlistedLiveRunId, removed],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, finished_at, expires_at)
         VALUES ($1, $2, $3, 'meetings', 'meetings.future_unlisted', 'succeeded', true, now(), now(), now() + interval '30 minutes')`,
        [orgId, unlistedDoneRunId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, status, body, expires_at)
         VALUES ($1, $2, $3, 'meetings.future_unlisted', 'meeting', $4, 'ready', '{"canary":"CANARY_UNLISTED_6040"}', now() + interval '30 days')`,
        [orgId, users.recorder, unlistedDoneRunId, removed],
      );
      await c.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, feature, status, tainted, started_at, finished_at, expires_at)
         VALUES ($1, $2, $3, 'crm', 'meetings.future_unlisted', 'succeeded', true, now(), now(), now() + interval '30 minutes')`,
        [orgId, dealRunId, agentId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.member_vy_result (org_id, member_user_id, run_id, feature, subject_type, subject_id, status, body, expires_at)
         VALUES ($1, $2, $3, 'meetings.future_unlisted', 'deal', $4, 'ready', '{"keep":"deal"}', now() + interval '30 days')`,
        [orgId, users.recorder, dealRunId, removed],
      );
    });

    const otherOrg = (await createOrg(runtime, { type: 'user', userId: users.owner, aal: 'aal1' }, 'Tổ chức khác')).orgId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp tổ chức khác', 'vi', now(), now(), 60, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
        [otherOrg, removed, users.owner],
      ),
    );
    const otherOrgRun = await runtime.execute<{ runId: string }>(
      'kernel.member_vy.run.start',
      { feature: 'meetings.adherence', subjectType: 'meeting', subjectId: removed },
      { actor: { type: 'user', userId: users.owner, aal: 'aal1' }, orgId: otherOrg },
    );

    const stateOf = (targetOrg: string, runId: string) => admin((c) => c.query<{ run: string | null; error: string | null; results: string }>(
      `SELECT (SELECT status FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2) AS run, (SELECT error FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2) AS error,
              (SELECT count(*) FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND run_id = $2)::text AS results`,
      [targetOrg, runId],
    ));

    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2`, [orgId, removed]));

    expect((await stateOf(orgId, adherence.runId)).rows[0]).toEqual({ run: 'cancelled', error: 'MEETING_REMOVED', results: '0' });
    expect((await stateOf(orgId, unlistedLiveRunId)).rows[0]).toEqual({ run: 'cancelled', error: 'MEETING_REMOVED', results: '0' });
    expect((await stateOf(orgId, unlistedDoneRunId)).rows[0]).toEqual({ run: 'succeeded', error: null, results: '0' });

    const audits = await admin((c) => c.query<{ detail: { runId: string; meetingId: string; feature: string; reason: string } }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.vy.run_cancelled' AND detail->>'meetingId' = $2`,
      [orgId, removed],
    ));
    expect(audits.rows.map((r) => r.detail)).toEqual(
      expect.arrayContaining([
        { runId: adherence.runId, meetingId: removed, feature: 'meetings.adherence', reason: 'MEETING_REMOVED' },
        { runId: unlistedLiveRunId, meetingId: removed, feature: 'meetings.future_unlisted', reason: 'MEETING_REMOVED' },
      ]),
    );
    expect(audits.rows).toHaveLength(2);

    const canaryLeft = await admin((c) => c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND body LIKE '%CANARY_UNLISTED_6040%'`,
      [orgId],
    ));
    expect(canaryLeft.rows[0]?.n).toBe(0);

    expect((await stateOf(orgId, siblingRun.runId)).rows[0]).toEqual({ run: 'succeeded', error: null, results: '1' });
    expect((await stateOf(orgId, dealRunId)).rows[0]).toEqual({ run: 'succeeded', error: null, results: '1' });
    expect((await stateOf(otherOrg, otherOrgRun.runId)).rows[0]).toEqual({ run: 'running', error: null, results: '1' });
  });

  // #2951: a row that names a Vy run is the model's text, so it is born tainted. An insert with a source_run_id and no taint is refused, whoever writes it; the copy commands write
  // exactly tainted rows with their run, and the later review keeps the run on the row.
  it('refuses an insert that names a Vy run without the taint, and accepts the tainted copy', async () => {
    const run = randomUUID();
    // One draft result a meeting: the earlier tests' draft is set aside so each insert below is judged by the taint rule alone (each insert is rolled back).
    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]));
    const cases = [
      { table: 'meeting_result', cols: `(org_id, id, meeting_id, summary, feature, stage, tainted, source_run_id) VALUES ($1, $2, $3, 'Từ Vy', 'meetings.summary', 'draft', %T, %R)` },
      { table: 'action_item', cols: `(org_id, id, meeting_id, title, stage, tainted, source_run_id) VALUES ($1, $2, $3, 'Việc từ Vy', 'draft', %T, %R)` },
    ];
    for (const who of ['recorder', 'superuser'] as const) {
      for (const c of cases) {
        const insert = (tainted: boolean, runId: string | null) =>
          attempt(who, `INSERT INTO ludy_meetings.${c.table} ${c.cols.replace('%T', String(tainted)).replace('%R', runId ? `'${runId}'` : 'NULL')}`, [orgId, randomUUID(), meetingId]);
        const bare = await insert(false, run);
        expect(bare.code, `${who}: ${c.table} with a run and no taint`).toBe('42501');
        expect(bare.message).toMatch(/MEETINGS_TAINT_FORBIDDEN/);
        expect((await insert(true, run)).code, `${who}: the tainted copy of a run into ${c.table}`).toBeNull();
        expect((await insert(false, null)).code, `${who}: what the recorder typed into ${c.table} (no run)`).toBeNull();
      }
    }
  });

  // #2951: the run a row came from never changes after the insert (an update could neither give an untainted row a run nor hide the run of a copy), and a published row is never
  // inserted tainted, whoever writes it.
  it('never changes the run of a row, and never inserts a published row tainted', async () => {
    const run = randomUUID();
    const rows = {
      meeting_result: { cols: `(org_id, id, meeting_id, summary, feature, stage, tainted, source_run_id)`, vals: (id: string, stage: string, tainted: boolean, runId: string | null) => `($1, '${id}', $2, 'Tóm tắt', 'meetings.summary', '${stage}', ${tainted}, ${runId ? `'${runId}'` : 'NULL'})` },
      action_item: { cols: `(org_id, id, meeting_id, title, stage, tainted, source_run_id)`, vals: (id: string, stage: string, tainted: boolean, runId: string | null) => `($1, '${id}', $2, 'Việc', '${stage}', ${tainted}, ${runId ? `'${runId}'` : 'NULL'})` },
    } as const;
    await admin((c) => c.query(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2`, [orgId, meetingId]));
    for (const table of ['meeting_result', 'action_item'] as const) {
      const r = rows[table];
      const copied = randomUUID();
      const typed = randomUUID();
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_meetings.${table} ${r.cols} VALUES ${r.vals(copied, 'draft', true, run)}`, [orgId, meetingId]);
        await c.query(`INSERT INTO ludy_meetings.${table} ${r.cols} VALUES ${r.vals(typed, 'published', false, null)}`, [orgId, meetingId]);
      });
      for (const who of ['recorder', 'superuser'] as const) {
        for (const [what, id, set] of [
          ['hiding the run of a copy', copied, 'source_run_id = NULL'],
          ['moving the run of a copy', copied, `source_run_id = '${randomUUID()}'`],
          ['giving a typed row a run', typed, `source_run_id = '${run}'`],
        ] as const) {
          const res = await attempt(who, `UPDATE ludy_meetings.${table} SET ${set} WHERE org_id = $1 AND id = '${id}'`, [orgId]);
          expect(res.code, `${who}: ${what} on ${table}`).toBe('42501');
          expect(res.message).toMatch(who === 'recorder' ? /permission denied for table|MEETINGS_TAINT_FORBIDDEN/ : /MEETINGS_TAINT_FORBIDDEN/);
        }
        const published = await attempt(who, `INSERT INTO ludy_meetings.${table} ${r.cols} VALUES ${r.vals(randomUUID(), 'published', true, run)}`, [orgId, meetingId]);
        expect(published.code, `${who}: a published ${table} row inserted tainted`).toBe('42501');
        expect(published.message).toMatch(/MEETINGS_DRAFT_NOT_REVIEWED|MEETINGS_TAINT_FORBIDDEN|duplicate|permission denied/);
      }
    }
  });
});
