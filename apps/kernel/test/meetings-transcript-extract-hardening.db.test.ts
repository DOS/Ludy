// SPDX-License-Identifier: AGPL-3.0-only
// Real-Postgres regression suite for meetings transcript-extract hardening (#10850):
//   - Cross-member jobId ownership hijack prevention and duplicate enqueue rejection (409 CONFLICT)
//   - Case-folded advisory lock serialization across mixed-case jobId requests and completions
//   - Orphan completion pre-poisoning refusal (404) and retry idempotency on completed jobs
//   - Separate bounded LIMIT 1 earliest-request and latest-complete queries (no LIMIT 10 eviction)
//   - Deterministic clockNow(ctx) 24-hour window enforcement and result_sha256 trim/lowercase normalization
//   - Cross-org tenant isolation on audit queries and advisory lock keys
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, tmpKey } from '@ludy/kernel-runtime';
import {
  meetingsCommands,
  meetingsQueries,
  transcriptExtractBlobKey,
  type TranscriptExtractStatus,
} from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'meetings.transcript_extract' };
const suite = ADMIN ? describe : describe.skip;

const DAY_MS = 24 * 60 * 60 * 1000;
const INPUT_SHA = '1'.repeat(64);
const RESULT_SHA = '2'.repeat(64);
const OTHER_RESULT_SHA = '3'.repeat(64);

suite('meetings transcript-extract hardening (#10850)', () => {
  const dbName = `ludy_test_tx_extract_hard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let worker: Runtime;
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => ({
        code: (error as { code?: string }).code ?? 'ERR',
        status: (error as { status?: number }).status ?? 0,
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
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  const requestExtract = (
    who: string,
    jobId: string,
    opts: { kind?: 'docx' | 'pdf'; sizeBytes?: number; sha256?: string; targetOrg?: string } = {},
  ) =>
    runtime.execute<{ jobId: string; storageKey: string }>(
      'meetings.transcript_extract.request',
      {
        jobId,
        kind: opts.kind ?? 'docx',
        sizeBytes: opts.sizeBytes ?? 1024,
        sha256: opts.sha256 ?? INPUT_SHA,
      },
      { actor: asUser(who), orgId: opts.targetOrg ?? orgId },
    );

  const completeExtract = (
    jobId: string,
    input: {
      ok: boolean;
      resultSha256?: string | null;
      chars?: number;
      lineCount?: number;
      pages?: number;
      errorCode?: string;
    },
    targetOrg = orgId,
  ) =>
    worker.execute<{ ok: true }>(
      'meetings.transcript_extract.complete',
      { jobId, ...input },
      { actor: SYSTEM, orgId: targetOrg, idempotencyKey: `tx-complete:${randomUUID()}` },
    );

  const queryStatus = (who: string, jobId: string, targetOrg = orgId) =>
    runtime.query<TranscriptExtractStatus>(
      'meetings.transcript_extract.status',
      { jobId },
      { actor: asUser(who), orgId: targetOrg },
    );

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

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 6 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);

    const registry = {
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    for (const key of ['owner', 'lan', 'nam', 'otherOwner']) {
      users[key] = await upsertIdentity(createDb(appPool), {
        issuer: 'tx-extract-hardening',
        subject: key,
        email: `${key}@tx-extract-hard.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Đọc Tệp Cứng')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [orgId, users.lan, users.nam],
    );
    otherOrgId = (await createOrg(runtime, asUser('otherOwner'), 'Công ty Đọc Tệp Khác')).orgId;
  }, 300_000);

  afterAll(async () => {
    vi.useRealTimers();
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('prevents cross-member jobId ownership hijack and duplicate outbox enqueue on lowercase and uppercase replays', async () => {
    const jobId = randomUUID().toLowerCase();
    const upperJobId = jobId.toUpperCase();

    const created = await requestExtract('lan', upperJobId);
    expect(created).toEqual({ jobId, storageKey: tmpKey(orgId, INPUT_SHA) });

    await completeExtract(upperJobId, { ok: true, resultSha256: RESULT_SHA, chars: 120, lineCount: 4 });

    // Member B cannot replay the same jobId (in either case) to hijack ownership or enqueue a duplicate job.
    expect(await refuses(requestExtract('nam', jobId))).toEqual({ code: 'CONFLICT', status: 409 });
    expect(await refuses(requestExtract('nam', upperJobId))).toEqual({ code: 'CONFLICT', status: 409 });
    expect(await refuses(requestExtract('lan', jobId))).toEqual({ code: 'CONFLICT', status: 409 });

    const outbox = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM ludy_kernel.outbox_event
       WHERE org_id = $1::uuid
         AND type = 'meetings.transcript_extract.queued'
         AND pg_catalog.lower(payload ->> 'jobId') = $2`,
      [orgId, jobId],
    );
    expect(Number(outbox.rows[0]?.n)).toBe(1);

    // Member B still gets 404 on status, while Member A can poll with either lowercase or uppercase jobId.
    expect(await refuses(queryStatus('nam', jobId))).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
    expect(await refuses(queryStatus('nam', upperJobId))).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });

    const status = await queryStatus('lan', upperJobId);
    expect(status).toEqual({
      jobId,
      status: 'ready',
      resultSha256: RESULT_SHA,
      resultKey: transcriptExtractBlobKey(orgId, RESULT_SHA),
      errorCode: null,
    });
    expect(status.resultKey).toBe(tmpKey(orgId, RESULT_SHA));
  });

  it('serializes concurrent case-differing jobId requests via the canonical advisory lock', async () => {
    const jobId = randomUUID().toLowerCase();
    const results = await Promise.allSettled([
      requestExtract('lan', jobId),
      requestExtract('nam', jobId.toUpperCase()),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT', status: 409 });

    const outbox = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM ludy_kernel.outbox_event
       WHERE org_id = $1::uuid
         AND type = 'meetings.transcript_extract.queued'
         AND pg_catalog.lower(payload ->> 'jobId') = $2`,
      [orgId, jobId],
    );
    expect(Number(outbox.rows[0]?.n)).toBe(1);
  });

  it('refuses orphan completion pre-poisoning with 404 and stays idempotent on retries after valid completion', async () => {
    const jobId = randomUUID().toLowerCase();

    // Completing a jobId before any request exists must fail with 404 and never pre-poison audit_event.
    expect(
      await refuses(completeExtract(jobId, { ok: true, resultSha256: RESULT_SHA, chars: 50, lineCount: 2 })),
    ).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });

    const orphanCount = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n
       FROM ludy_kernel.audit_event
       WHERE org_id = $1::uuid
         AND command = 'meetings.transcript_extract.complete'
         AND outcome = 'ok'
         AND pg_catalog.lower(detail ->> 'jobId') = $2`,
      [orgId, jobId],
    );
    expect(Number(orphanCount.rows[0]?.n)).toBe(0);

    // Once requested, status is pending (not poisoned), completion succeeds once, and a later retry stays idempotent.
    await requestExtract('lan', jobId);
    expect(await queryStatus('lan', jobId)).toEqual({
      jobId,
      status: 'pending',
      resultSha256: null,
      resultKey: null,
      errorCode: null,
    });

    await completeExtract(jobId.toUpperCase(), { ok: true, resultSha256: RESULT_SHA, chars: 80, lineCount: 3 });
    await completeExtract(jobId, { ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_FAILED' });

    expect(await queryStatus('lan', jobId)).toEqual({
      jobId,
      status: 'ready',
      resultSha256: RESULT_SHA,
      resultKey: tmpKey(orgId, RESULT_SHA),
      errorCode: null,
    });
  });

  it('resolves earliest request and latest complete across >10 rows without eviction and normalizes padded uppercase resultSha256', async () => {
    const jobId = randomUUID().toLowerCase();
    const paddedUpperSha = `  ${RESULT_SHA.toUpperCase()}  `;

    // Seed an earliest request for lan, a later spoofed legacy request for nam, and 12 completion rows (exceeding old LIMIT 10).
    await sqlAdmin(
      `INSERT INTO ludy_kernel.audit_event (org_id, id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, '01900000-0000-7000-8000-000000000001'::uuid, 'user', $2::uuid, 'meetings.transcript_extract.request', $4::uuid, 'ok', $6, $7::jsonb),
         ($1::uuid, '01900000-0000-7000-8000-000000000002'::uuid, 'user', $3::uuid, 'meetings.transcript_extract.request', $5::uuid, 'ok', $6, $8::jsonb)`,
      [
        orgId,
        users.lan,
        users.nam,
        randomUUID(),
        randomUUID(),
        INPUT_SHA,
        JSON.stringify({ jobId: jobId.toUpperCase(), requestedBy: users.lan, kind: 'docx', sizeBytes: 100, inputSha256: INPUT_SHA }),
        JSON.stringify({ jobId, requestedBy: users.nam, kind: 'docx', sizeBytes: 100, inputSha256: INPUT_SHA }),
      ],
    );

    for (let i = 1; i <= 12; i += 1) {
      const id = `01900000-0000-7000-8000-${String(100 + i).padStart(12, '0')}`;
      const detail =
        i === 12
          ? { jobId: jobId.toUpperCase(), ok: true, resultSha256: paddedUpperSha, chars: 99, lineCount: 3 }
          : { jobId, ok: false, resultSha256: null, errorCode: 'TRANSCRIPT_EXTRACT_FAILED' };
      await sqlAdmin(
        `INSERT INTO ludy_kernel.audit_event (org_id, id, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2::uuid, 'system', NULL, 'meetings.transcript_extract.complete', $3::uuid, 'ok', $4, $5::jsonb)`,
        [orgId, id, randomUUID(), INPUT_SHA, JSON.stringify(detail)],
      );
    }

    // Earliest request belongs to lan (even with >12 complete rows and a later legacy request for nam).
    expect(await refuses(queryStatus('nam', jobId))).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
    expect(await queryStatus('lan', jobId)).toEqual({
      jobId,
      status: 'ready',
      resultSha256: RESULT_SHA,
      resultKey: tmpKey(orgId, RESULT_SHA),
      errorCode: null,
    });
  });

  it('enforces the 24-hour window via deterministic clockNow(ctx) instead of pg_catalog.now()', async () => {
    const completedJobId = randomUUID().toLowerCase();
    const pendingJobId = randomUUID().toLowerCase();

    await requestExtract('lan', completedJobId);
    await requestExtract('lan', pendingJobId);
    await completeExtract(completedJobId, { ok: true, resultSha256: RESULT_SHA, chars: 64, lineCount: 2 });

    const dbNowRow = await sqlAdmin<{ now_ms: string }>(`SELECT (extract(epoch FROM pg_catalog.now()) * 1000)::bigint::text AS now_ms`);
    const baseMs = Number(dbNowRow.rows[0]?.now_ms);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 30 seconds before the 24h cutoff: both jobs are still inside the active window.
      vi.setSystemTime(new Date(baseMs + DAY_MS - 30_000));
      expect((await queryStatus('lan', completedJobId)).status).toBe('ready');
      expect((await queryStatus('lan', pendingJobId)).status).toBe('pending');

      // 30 seconds past the 24h cutoff (while Postgres pg_catalog.now() is still at baseMs): both status and complete expire cleanly.
      vi.setSystemTime(new Date(baseMs + DAY_MS + 30_000));
      expect(await refuses(queryStatus('lan', completedJobId))).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
      expect(
        await refuses(completeExtract(pendingJobId, { ok: true, resultSha256: OTHER_RESULT_SHA, chars: 40, lineCount: 1 })),
      ).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates advisory locks and audit lookups strictly by org_id across tenants', async () => {
    const sharedJobId = randomUUID().toLowerCase();

    await requestExtract('lan', sharedJobId, { targetOrg: orgId });
    await completeExtract(sharedJobId, { ok: true, resultSha256: RESULT_SHA, chars: 50, lineCount: 2 }, orgId);

    // Other org cannot complete without its own request and cannot read Org A's status.
    expect(
      await refuses(completeExtract(sharedJobId, { ok: true, resultSha256: OTHER_RESULT_SHA, chars: 10, lineCount: 1 }, otherOrgId)),
    ).toEqual({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });
    expect(await refuses(queryStatus('otherOwner', sharedJobId, otherOrgId))).toEqual({
      code: 'TRANSCRIPT_EXTRACT_NOT_FOUND',
      status: 404,
    });

    // Other org can independently request and complete the same jobId without colliding with Org A.
    const otherCreated = await requestExtract('otherOwner', sharedJobId, { targetOrg: otherOrgId });
    expect(otherCreated).toEqual({ jobId: sharedJobId, storageKey: tmpKey(otherOrgId, INPUT_SHA) });
    await completeExtract(sharedJobId, { ok: true, resultSha256: OTHER_RESULT_SHA, chars: 10, lineCount: 1 }, otherOrgId);

    expect(await queryStatus('otherOwner', sharedJobId, otherOrgId)).toEqual({
      jobId: sharedJobId,
      status: 'ready',
      resultSha256: OTHER_RESULT_SHA,
      resultKey: tmpKey(otherOrgId, OTHER_RESULT_SHA),
      errorCode: null,
    });
    expect(await queryStatus('lan', sharedJobId, orgId)).toEqual({
      jobId: sharedJobId,
      status: 'ready',
      resultSha256: RESULT_SHA,
      resultKey: tmpKey(orgId, RESULT_SHA),
      errorCode: null,
    });
  });
});
