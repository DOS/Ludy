// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep that closes stale member-Vy runs (#2906, #5817, #5822) on a real database:
//   - an expired running meetings.summary row is closed as failed on the next sweep;
//   - a live (non-expired) running meetings.summary row stays running;
//   - already finished (succeeded/failed) rows are untouched even past expiry;
//   - other features (meetings.transcribe, notes.summary) are closed too when expired and running, and left alone while live (#5817);
//   - works when the Meetings module is not installed, while keeping the legacy Meetings definer and queue intact for rollback (#5822);
//   - an org that turned meetings off mid-run still has its expired meetings.summary run closed;
//   - offboarding orgs are included while closed orgs are excluded;
//   - perPass is clamped to [1, 500];
//   - an anomalous running ai_run with an already-ready member_vy_result closes cleanly as succeeded via fallback;
//   - the worker-only definer rejects non-worker logins, agent contexts (AGENT_FORBIDDEN), and system contexts (MEMBER_VY_WORKER_ONLY).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { QUEUES } from '../src/jobs-schema.ts';
import { runMemberVyRunsSweep } from '../src/member-vy-runs-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('member-Vy stale-run worker sweep (#2906, #5817, #5822)', () => {
  const dbName = `ludy_test_vy_runs_sweep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let appRuntime!: Runtime;
  let workerRuntime!: Runtime;
  let workerNoMeetings!: Runtime;
  let workerDb!: Db;
  let orgId = '';
  let otherOrgId = '';
  const users = { owner: '', recorder: '', other: '' };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  async function startRun(userId: string, feature: 'meetings.summary' | 'meetings.transcribe' | 'notes.summary', org = orgId) {
    const subjectType = feature === 'notes.summary' ? 'note' : 'meeting';
    const subjectId = randomUUID();
    if (subjectType === 'note') {
      await sqlAdmin(
        `INSERT INTO ludy_notes.note (org_id, id, author_user_id, visibility, title, body, tags) VALUES ($1, $2, $3, 'private', 'N', 'Body', '{}')`,
        [org, subjectId, userId],
      );
    }
    return appRuntime.execute<{ runId: string; resultId: string; expiresAt: string }>(
      'kernel.member_vy.run.start',
      { feature, subjectType, subjectId },
      { actor: asUser(userId), orgId: org },
    );
  }

  async function expireRun(runId: string, org = orgId, reopen = false) {
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.ai_run
         SET started_at = now() - interval '2 hours',
             expires_at = now() - interval '1 hour'${reopen ? `, status = 'running', finished_at = NULL, error = NULL` : ''}
         WHERE org_id = $1 AND id = $2`,
        [org, runId],
      );
      await c.query('COMMIT');
    });
  }

  async function setTenantStatus(org: string, status: 'active' | 'offboarding' | 'closed') {
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = $2 WHERE org_id = $1`, [org, status]);
      await c.query('COMMIT');
    });
  }

  const readRun = async (runId: string, org = orgId) =>
    (
      await sqlAdmin<{ status: string; error: string | null; finished_at: Date | null; agent_id: string }>(
        `SELECT status, error, finished_at, agent_id FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2`,
        [org, runId],
      )
    ).rows[0];

  const readResult = async (resultId: string, org = orgId) =>
    (
      await sqlAdmin<{ status: string; error_code: string | null; body: string | null }>(
        `SELECT status, error_code, body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND id = $2`,
        [org, resultId],
      )
    ).rows[0];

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
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');
    const appPool = createPool({ connectionString: appUrl, max: 4 });
    const workerPool = createPool({ connectionString: workerUrl, max: 4 });
    pools.push(appPool, workerPool);
    const appDb = createDb(appPool);
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...meetingsCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...notesQueries],
    };
    appRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerNoMeetings = new Runtime(workerDb, {
      manifests: TEST_MANIFESTS.filter((m) => !('ludy_meetings' in m)),
    }).register({
      commands: [...kernelCommands, ...notesCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });

    users.owner = await upsertIdentity(appDb, { issuer: 'vy-runs-sweep', subject: 'owner', email: 'owner@vy-runs-sweep.test', name: null });
    users.recorder = await upsertIdentity(appDb, { issuer: 'vy-runs-sweep', subject: 'recorder', email: 'recorder@vy-runs-sweep.test', name: null });
    users.other = await upsertIdentity(appDb, { issuer: 'vy-runs-sweep', subject: 'other', email: 'other@vy-runs-sweep.test', name: null });
    orgId = (await createOrg(appRuntime, asUser(users.owner), 'Vy runs sweep org')).orgId;
    otherOrgId = (await createOrg(appRuntime, asUser(users.other), 'Other vy runs sweep org')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, users.recorder]);
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  beforeEach(async () => {
    await setTenantStatus(orgId, 'active');
    await setTenantStatus(otherOrgId, 'active');
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}' WHERE org_id = ANY($1::uuid[])`, [[orgId, otherOrgId]]);
    await sqlAdmin(`DELETE FROM ludy_kernel.member_vy_result WHERE org_id = ANY($1::uuid[])`, [[orgId, otherOrgId]]);
    await sqlAdmin(`DELETE FROM ludy_kernel.ai_run WHERE org_id = ANY($1::uuid[])`, [[orgId, otherOrgId]]);
  });

  it('closes expired running meetings.summary runs as failed while leaving live and finished runs untouched', async () => {
    const expired = await startRun(users.recorder, 'meetings.summary');
    await expireRun(expired.runId);

    const live = await startRun(users.owner, 'meetings.summary');

    const succeeded = await startRun(users.other, 'meetings.summary', otherOrgId);
    await appRuntime.execute(
      'kernel.member_vy.result.store',
      { runId: succeeded.runId, outcome: { status: 'ready', body: 'Private summary text' } },
      { actor: asUser(users.other), orgId: otherOrgId },
    );
    await expireRun(succeeded.runId, otherOrgId);

    const failed = await startRun(users.other, 'meetings.summary', otherOrgId);
    await appRuntime.execute(
      'kernel.member_vy.result.store',
      { runId: failed.runId, outcome: { status: 'failed', errorCode: 'SUMMARY_FAILED' } },
      { actor: asUser(users.other), orgId: otherOrgId },
    );
    await expireRun(failed.runId, otherOrgId);

    const due = await sql<{ org_id: string; run_id: string }>`
      SELECT * FROM ludy_kernel.member_vy_runs_expired_due(100)`.execute(workerDb);
    expect(due.rows).toEqual([{ org_id: orgId, run_id: expired.runId }]);
    expect(Object.keys(due.rows[0] ?? {}).sort()).toEqual(['org_id', 'run_id']);

    const firstPass = await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb });
    expect(firstPass).toEqual({ found: 1, closed: 1, failures: 0 });

    const closedRun = await readRun(expired.runId);
    expect(closedRun?.status).toBe('failed');
    expect(closedRun?.error).toBe('AGENT_RUN_NOT_LIVE');
    expect(closedRun?.finished_at).not.toBeNull();
    expect(await readResult(expired.resultId)).toEqual({
      status: 'failed',
      error_code: 'AGENT_RUN_NOT_LIVE',
      body: null,
    });

    expect(await readRun(live.runId)).toMatchObject({ status: 'running', error: null, finished_at: null });
    expect(await readResult(live.resultId)).toEqual({ status: 'running', error_code: null, body: null });

    expect(await readRun(succeeded.runId, otherOrgId)).toMatchObject({ status: 'succeeded', error: null });
    expect(await readResult(succeeded.resultId, otherOrgId)).toEqual({
      status: 'ready',
      error_code: null,
      body: 'Private summary text',
    });

    expect(await readRun(failed.runId, otherOrgId)).toMatchObject({ status: 'failed', error: 'SUMMARY_FAILED' });
    expect(await readResult(failed.resultId, otherOrgId)).toEqual({
      status: 'failed',
      error_code: 'SUMMARY_FAILED',
      body: null,
    });

    expect(await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 0, closed: 0, failures: 0 });
  });

  it('closes an anomalous expired running ai_run whose member_vy_result is already ready via succeeded fallback without starving later runs', async () => {
    const anomalous = await startRun(users.recorder, 'meetings.summary');
    await appRuntime.execute(
      'kernel.member_vy.result.store',
      { runId: anomalous.runId, outcome: { status: 'ready', body: 'Ready summary before crash' } },
      { actor: asUser(users.recorder), orgId },
    );
    await expireRun(anomalous.runId, orgId, true);

    const later = await startRun(users.other, 'meetings.summary', otherOrgId);
    await expireRun(later.runId, otherOrgId);

    const pass = await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb });
    expect(pass).toEqual({ found: 2, closed: 2, failures: 0 });

    const closedAnomalous = await readRun(anomalous.runId);
    expect(closedAnomalous?.status).toBe('succeeded');
    expect(closedAnomalous?.error).toBeNull();
    expect(closedAnomalous?.finished_at).not.toBeNull();
    expect(await readResult(anomalous.resultId)).toEqual({
      status: 'ready',
      error_code: null,
      body: 'Ready summary before crash',
    });

    expect(await readRun(later.runId, otherOrgId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readResult(later.resultId, otherOrgId)).toEqual({
      status: 'failed',
      error_code: 'AGENT_RUN_NOT_LIVE',
      body: null,
    });
  });

  it('closes the expired running runs of every other member-Vy feature too, and leaves a live one of any feature running (#5817)', async () => {
    const transcribe = await startRun(users.recorder, 'meetings.transcribe');
    await expireRun(transcribe.runId);
    const notesSummary = await startRun(users.recorder, 'notes.summary');
    await expireRun(notesSummary.runId);
    // Another member's live transcription: not superseded by the recorder's, and not expired.
    const liveTranscribe = await startRun(users.owner, 'meetings.transcribe');

    expect(await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 2, closed: 2, failures: 0 });
    for (const stale of [transcribe, notesSummary]) {
      expect(await readRun(stale.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
      expect(await readResult(stale.resultId)).toEqual({ status: 'failed', error_code: 'AGENT_RUN_NOT_LIVE', body: null });
    }
    expect(await readRun(liveTranscribe.runId)).toMatchObject({ status: 'running', error: null, finished_at: null });
    expect(await readResult(liveTranscribe.resultId)).toEqual({ status: 'running', error_code: null, body: null });
  });

  it('closes expired runs when the Meetings module is not installed and keeps the legacy Meetings definer and queue for rollback (#5822)', async () => {
    expect(workerNoMeetings.installed('meetings')).toBe(false);

    const legacyFn = await sqlAdmin<{ fn: string | null }>(
      `SELECT pg_catalog.to_regprocedure('ludy_meetings.summary_runs_expired_due(integer)')::text AS fn`,
    );
    expect(legacyFn.rows[0]?.fn).toBe('ludy_meetings.summary_runs_expired_due(integer)');

    const queues = await sqlAdmin<{ name: string }>(
      `SELECT name FROM ludy_jobs.queue WHERE name = ANY($1::text[]) ORDER BY name`,
      [['meetings-summary-sweep', QUEUES.memberVyRunsSweep]],
    );
    expect(queues.rows).toEqual([
      { name: QUEUES.memberVyRunsSweep },
      { name: 'meetings-summary-sweep' },
    ]);

    const staleNote = await startRun(users.recorder, 'notes.summary');
    await expireRun(staleNote.runId);
    const liveNote = await startRun(users.owner, 'notes.summary');

    expect(await runMemberVyRunsSweep({ runtime: workerNoMeetings, workerDb })).toEqual({ found: 1, closed: 1, failures: 0 });
    expect(await readRun(staleNote.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readResult(staleNote.resultId)).toEqual({ status: 'failed', error_code: 'AGENT_RUN_NOT_LIVE', body: null });
    expect(await readRun(liveNote.runId)).toMatchObject({ status: 'running', error: null, finished_at: null });
  });

  it('closes expired meetings.summary runs even when the org turned meetings off mid-run', async () => {
    const stale = await startRun(users.recorder, 'meetings.summary');
    await expireRun(stale.runId);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['meetings'] WHERE org_id = $1`, [orgId]);

    expect(await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 1, closed: 1, failures: 0 });
    expect(await readRun(stale.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readResult(stale.resultId)).toEqual({
      status: 'failed',
      error_code: 'AGENT_RUN_NOT_LIVE',
      body: null,
    });
  });

  it('includes offboarding orgs, excludes closed orgs, and clamps perPass bounds', async () => {
    const firstOffboardingRun = await startRun(users.recorder, 'meetings.summary');
    await expireRun(firstOffboardingRun.runId);
    const secondOffboardingRun = await startRun(users.owner, 'meetings.summary');
    await expireRun(secondOffboardingRun.runId);
    const closedRun = await startRun(users.other, 'meetings.summary', otherOrgId);
    await expireRun(closedRun.runId, otherOrgId);

    await setTenantStatus(orgId, 'offboarding');
    await setTenantStatus(otherOrgId, 'closed');

    // perPass <= 0 clamps to 1, closing only the oldest expired offboarding run while excluding closed orgs.
    const clampedLow = await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb, perPass: -5 });
    expect(clampedLow).toEqual({ found: 1, closed: 1, failures: 0 });
    expect(await readRun(closedRun.runId, otherOrgId)).toMatchObject({ status: 'running', error: null });

    // perPass > 500 clamps cleanly to 500 and closes the remaining offboarding run.
    const clampedHigh = await runMemberVyRunsSweep({ runtime: workerRuntime, workerDb, perPass: 999 });
    expect(clampedHigh).toEqual({ found: 1, closed: 1, failures: 0 });
    expect(await readRun(firstOffboardingRun.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readRun(secondOffboardingRun.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readRun(closedRun.runId, otherOrgId)).toMatchObject({ status: 'running', error: null });
  });

  it('enforces worker-only outside-context access and rejects agent contexts with AGENT_FORBIDDEN', async () => {
    const asApp = new pg.Client({ connectionString: appUrl });
    await asApp.connect();
    try {
      await expect(asApp.query('SELECT * FROM ludy_kernel.member_vy_runs_expired_due(10)')).rejects.toThrow(/permission denied/);
      await expect(asApp.query('SELECT * FROM ludy_meetings.summary_runs_expired_due(10)')).rejects.toThrow(/permission denied/);
    } finally {
      await asApp.end();
    }

    const asWorkerInCtx = new pg.Client({ connectionString: workerUrl });
    await asWorkerInCtx.connect();
    try {
      await asWorkerInCtx.query('BEGIN');
      await asWorkerInCtx.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await asWorkerInCtx.query('SAVEPOINT sp_kernel');
      await expect(asWorkerInCtx.query('SELECT * FROM ludy_kernel.member_vy_runs_expired_due(10)')).rejects.toThrow(/MEMBER_VY_WORKER_ONLY/);
      await asWorkerInCtx.query('ROLLBACK TO SAVEPOINT sp_kernel');
      await expect(asWorkerInCtx.query('SELECT * FROM ludy_meetings.summary_runs_expired_due(10)')).rejects.toThrow(/MEETINGS_WORKER_ONLY/);
    } finally {
      await asWorkerInCtx.query('ROLLBACK').catch(() => {});
      await asWorkerInCtx.end();
    }

    const liveRun = await startRun(users.recorder, 'meetings.transcribe');
    const runRow = await readRun(liveRun.runId);
    const asWorkerAgent = new pg.Client({ connectionString: workerUrl });
    await asWorkerAgent.connect();
    try {
      await asWorkerAgent.query('BEGIN');
      await asWorkerAgent.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
        orgId,
        runRow?.agent_id,
        liveRun.runId,
      ]);
      await asWorkerAgent.query('SAVEPOINT sp_kernel_agent');
      await expect(asWorkerAgent.query('SELECT * FROM ludy_kernel.member_vy_runs_expired_due(10)')).rejects.toThrow(/AGENT_FORBIDDEN/);
      await asWorkerAgent.query('ROLLBACK TO SAVEPOINT sp_kernel_agent');
      await expect(asWorkerAgent.query('SELECT * FROM ludy_meetings.summary_runs_expired_due(10)')).rejects.toThrow(/AGENT_FORBIDDEN/);
    } finally {
      await asWorkerAgent.query('ROLLBACK').catch(() => {});
      await asWorkerAgent.end();
    }
  });
});
