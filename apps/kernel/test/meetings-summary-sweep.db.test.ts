// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep that closes stale meetings.summary runs (#2906) on a real database:
//   - an expired running meetings.summary row is closed as failed on the next sweep;
//   - a live (non-expired) running meetings.summary row stays running;
//   - already finished (succeeded/failed) rows are untouched even past expiry;
//   - other features (meetings.transcribe, notes.summary) are untouched even when expired and running;
//   - an org that turned meetings off mid-run still has its expired meetings.summary run closed;
//   - the worker-only definer rejects non-worker logins and in-context calls and returns ids only (never a body).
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
import { runMeetingsSummarySweep } from '../src/meetings-summary-sweep.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('meetings.summary stale-run worker sweep (#2906)', () => {
  const dbName = `ludy_test_summary_sweep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let appRuntime!: Runtime;
  let workerRuntime!: Runtime;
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

  async function expireRun(runId: string, org = orgId) {
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `UPDATE ludy_kernel.ai_run
         SET started_at = now() - interval '2 hours',
             expires_at = now() - interval '1 hour'
         WHERE org_id = $1 AND id = $2`,
        [org, runId],
      );
      await c.query('COMMIT');
    });
  }

  const readRun = async (runId: string, org = orgId) =>
    (
      await sqlAdmin<{ status: string; error: string | null; finished_at: Date | null }>(
        `SELECT status, error, finished_at FROM ludy_kernel.ai_run WHERE org_id = $1 AND id = $2`,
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
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    appRuntime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);

    users.owner = await upsertIdentity(appDb, { issuer: 'summary-sweep', subject: 'owner', email: 'owner@summary-sweep.test', name: null });
    users.recorder = await upsertIdentity(appDb, { issuer: 'summary-sweep', subject: 'recorder', email: 'recorder@summary-sweep.test', name: null });
    users.other = await upsertIdentity(appDb, { issuer: 'summary-sweep', subject: 'other', email: 'other@summary-sweep.test', name: null });
    orgId = (await createOrg(appRuntime, asUser(users.owner), 'Summary sweep org')).orgId;
    otherOrgId = (await createOrg(appRuntime, asUser(users.other), 'Other sweep org')).orgId;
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
      SELECT * FROM ludy_meetings.summary_runs_expired_due(100)`.execute(workerDb);
    expect(due.rows).toEqual([{ org_id: orgId, run_id: expired.runId }]);
    expect(Object.keys(due.rows[0] ?? {}).sort()).toEqual(['org_id', 'run_id']);

    const firstPass = await runMeetingsSummarySweep({ runtime: workerRuntime, workerDb });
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

    expect(await runMeetingsSummarySweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 0, closed: 0, failures: 0 });
  });

  it('leaves non-meetings.summary expired running runs untouched', async () => {
    const transcribe = await startRun(users.recorder, 'meetings.transcribe');
    await expireRun(transcribe.runId);
    const notesSummary = await startRun(users.recorder, 'notes.summary');
    await expireRun(notesSummary.runId);

    expect(await runMeetingsSummarySweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 0, closed: 0, failures: 0 });
    expect(await readRun(transcribe.runId)).toMatchObject({ status: 'running', error: null, finished_at: null });
    expect(await readResult(transcribe.resultId)).toEqual({ status: 'running', error_code: null, body: null });
    expect(await readRun(notesSummary.runId)).toMatchObject({ status: 'running', error: null, finished_at: null });
    expect(await readResult(notesSummary.resultId)).toEqual({ status: 'running', error_code: null, body: null });
  });

  it('closes expired meetings.summary runs even when the org turned meetings off mid-run', async () => {
    const stale = await startRun(users.recorder, 'meetings.summary');
    await expireRun(stale.runId);
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['meetings'] WHERE org_id = $1`, [orgId]);

    expect(await runMeetingsSummarySweep({ runtime: workerRuntime, workerDb })).toEqual({ found: 1, closed: 1, failures: 0 });
    expect(await readRun(stale.runId)).toMatchObject({ status: 'failed', error: 'AGENT_RUN_NOT_LIVE' });
    expect(await readResult(stale.resultId)).toEqual({
      status: 'failed',
      error_code: 'AGENT_RUN_NOT_LIVE',
      body: null,
    });
  });

  it('enforces worker-only outside-context access on ludy_meetings.summary_runs_expired_due', async () => {
    const asApp = new pg.Client({ connectionString: appUrl });
    await asApp.connect();
    try {
      await expect(asApp.query('SELECT * FROM ludy_meetings.summary_runs_expired_due(10)')).rejects.toThrow(/permission denied/);
    } finally {
      await asApp.end();
    }

    const asWorkerInCtx = new pg.Client({ connectionString: workerUrl });
    await asWorkerInCtx.connect();
    try {
      await asWorkerInCtx.query('BEGIN');
      await asWorkerInCtx.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await expect(asWorkerInCtx.query('SELECT * FROM ludy_meetings.summary_runs_expired_due(10)')).rejects.toThrow(/MEETINGS_WORKER_ONLY/);
    } finally {
      await asWorkerInCtx.query('ROLLBACK').catch(() => {});
      await asWorkerInCtx.end();
    }
  });
});
