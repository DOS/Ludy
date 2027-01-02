// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 55-1 (#14500):
//   - Scheduled trigger finance.disbursement_batch.attention_needed and starter template
//     disbursement_batch_attention_review (54 -> 55 templates)
//   - Reuses ludy_finance.disbursement_batch and existing indexes
//     disbursement_batch_status_idx (org_id, status, created_at DESC) and
//     disbursement_batch_entity_idx (legal_entity_id, org_id) via
//     read-only finance.flow.disbursement_batch_attention_eval query
//   - Status buckets in priority order: ambiguous -> failed -> partial -> stuck_queued_or_submitting
//   - Exact decimal-string VND totals computed via decimal.js (zero JS float arithmetic)
//   - Excludes submitted, succeeded, cancelled, fresh submitting (<30m), held queued (future
//     hold_until), and recently runnable queued (<60m past GREATEST(created_at, hold_until))
//   - Zero nested R0 audit_event writes from finance.flow.disbursement_batch_attention_eval (#14104)
//   - Strictly emits non-PII aggregate counts and VND totals only: zero provider names, cancel
//     reasons, proposal UUIDs, approver/canceller UUIDs, or batch UUIDs in eval or ai_preflight
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Rejects stale preferredBucket on dispatch and caps spoofed future asOfDate to dbToday
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero
//     dispatch/cancel/JE mutations and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED), module-off, and cross-org dispatch isolation
//   - Uses fresh owner users per org (well under org_create_per_day = 5)
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactDisbursementBatchAttentionRunKey,
  financeCommands,
  financeQueries,
  type FlowDisbursementBatchAttentionCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 55-1 finance.disbursement_batch.attention_needed (#14500)', () => {
  const dbName = `ludy_test_flows_w55_disb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let orgOff = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let ownerOff = '';
  let entityA1 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let todayIso = '';
  let periodYm = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedBatch(opts: {
    orgId: string;
    legalEntityId: string;
    status:
      | 'queued'
      | 'submitting'
      | 'submitted'
      | 'partial'
      | 'succeeded'
      | 'failed'
      | 'ambiguous'
      | 'cancelled';
    totalAmount: string;
    provider?: 'disbursement_tingee' | 'disbursement_sandbox';
    approvedBy?: string | null;
    cancelledBy?: string | null;
    cancelReason?: string | null;
    holdUntilSql?: string;
    createdAtSql?: string;
    updatedAtSql?: string;
  }): Promise<{ id: string; proposalId: string }> {
    const id = randomUUID();
    const proposalId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.disbursement_batch (
           org_id, id, legal_entity_id, provider, proposal_id, approved_by, approver_step_up_at,
           total_amount, currency, hold_until, status, cancelled_by, cancelled_at, cancel_reason,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, pg_catalog.now() - interval '4 hours',
           $7::numeric(19, 4), 'VND', ${opts.holdUntilSql ?? 'NULL'}, $8, $9,
           CASE WHEN $8 = 'cancelled' THEN pg_catalog.now() ELSE NULL END,
           $10,
           ${opts.createdAtSql ?? 'pg_catalog.now()'},
           ${opts.updatedAtSql ?? 'pg_catalog.now()'}
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.provider ?? 'disbursement_tingee',
          proposalId,
          opts.approvedBy ?? null,
          opts.totalAmount,
          opts.status,
          opts.cancelledBy ?? null,
          opts.cancelReason ?? null,
        ],
      );
    });
    return { id, proposalId };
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    // One fresh owner user per org (well under org_create_per_day = 5).
    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-many@example.com',
      name: 'Owner Many',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w55-disb-test',
      subject: randomUUID(),
      email: 'disb-owner-off@example.com',
      name: 'Owner Off',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Disbursement Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Disbursement Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Disbursement Many Entities Org')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'Disbursement Finance Off Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      const getDefaultEntity = async (oid: string) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [oid],
          )
        ).rows[0]!.id;

      entityA1 = await getDefaultEntity(orgA);
      entityB1 = await getDefaultEntity(orgB);
      entityOff1 = await getDefaultEntity(orgOff);
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('registers finance.disbursement_batch.attention_needed, classifies buckets with exact decimal VND totals, excludes healthy/held batches, writes zero nested R0 audit rows, drops all PII, falls back safely with AI off, and paginates past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.disbursement_batch.attention_needed');

    // Non-system actor is refused on system-only eval query.
    await expect(
      app.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org legalEntityId throws LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Empty org returns [].
    const emptyEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toEqual([]);

    // 1. Seed mixed batches in orgA:
    //    Included:
    //      - ambiguous: 10000000.25 (updated 3h ago)
    //      - failed: 2500000.50 (updated 2h ago)
    //      - partial: 5000000 (updated 1h ago)
    //      - stuck queued (no hold_until, created 90m ago): 1000000.25
    //      - stuck queued (hold_until 75m ago, created 3h ago): 500000
    //      - stuck submitting (updated 45m ago): 750000
    //    Excluded:
    //      - fresh submitting (updated 10m ago)
    //      - queued with future hold_until (+2h)
    //      - queued with hold_until 20m ago (<60m runnable)
    //      - submitted, succeeded, cancelled
    const syntheticCancelReason = 'Private bank err note 765432';
    const bAmb = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'ambiguous',
      totalAmount: '10000000.2500',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    const bFail = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'failed',
      totalAmount: '2500000.5000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '4 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '2 hours'`,
    });
    const bPart = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'partial',
      totalAmount: '5000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '1 hour'`,
    });
    const bStuckQ1 = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '1000000.2500',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '90 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '90 minutes'`,
    });
    const bStuckQ2 = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '500000.0000',
      approvedBy: ownerA,
      holdUntilSql: `pg_catalog.now() - interval '75 minutes'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    const bStuckSub = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitting',
      totalAmount: '750000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '2 hours'`,
      updatedAtSql: `pg_catalog.now() - interval '45 minutes'`,
    });

    // Excluded healthy/held/terminal batches.
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitting',
      totalAmount: '999999.0000',
      createdAtSql: `pg_catalog.now() - interval '20 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '10 minutes'`,
    });
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '888888.0000',
      holdUntilSql: `pg_catalog.now() + interval '2 hours'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'queued',
      totalAmount: '777777.0000',
      holdUntilSql: `pg_catalog.now() - interval '20 minutes'`,
      createdAtSql: `pg_catalog.now() - interval '3 hours'`,
    });
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'submitted',
      totalAmount: '666666.0000',
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
    });
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'succeeded',
      totalAmount: '555555.0000',
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
    });
    await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'cancelled',
      totalAmount: '444444.0000',
      cancelledBy: ownerA,
      cancelReason: syntheticCancelReason,
      createdAtSql: `pg_catalog.now() - interval '5 hours'`,
    });

    // Zero nested R0 audit_event writes from eval query (#14104).
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    const evalRows = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(auditAfter).toBe(auditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.bucket).toBe('ambiguous');
    expect(c0.matchingBuckets).toEqual([
      'ambiguous',
      'failed',
      'partial',
      'stuck_queued_or_submitting',
    ]);
    expect(c0.attentionTotalCount).toBe(6);
    expect(c0.attentionTotalVnd).toBe('19750001');
    expect(c0.ambiguousCount).toBe(1);
    expect(c0.ambiguousTotalVnd).toBe('10000000.25');
    expect(c0.failedCount).toBe(1);
    expect(c0.failedTotalVnd).toBe('2500000.5');
    expect(c0.partialCount).toBe(1);
    expect(c0.partialTotalVnd).toBe('5000000');
    expect(c0.stuckQueuedCount).toBe(2);
    expect(c0.stuckSubmittingCount).toBe(1);
    expect(c0.stuckTotalCount).toBe(3);
    expect(c0.stuckTotalVnd).toBe('2250000.25');
    expect(c0.maxHoursWaiting).toBeGreaterThanOrEqual(3);
    expect(c0.runKey.length).toBeLessThanOrEqual(80);

    const evalJson = JSON.stringify(c0);
    for (const secret of [
      bAmb.id,
      bAmb.proposalId,
      bFail.id,
      bFail.proposalId,
      bPart.id,
      bPart.proposalId,
      bStuckQ1.id,
      bStuckQ2.id,
      bStuckSub.id,
      ownerA,
      'disbursement_tingee',
      syntheticCancelReason,
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // Adding a newer ambiguous batch rotates the runKey immediately.
    const bAmb2 = await seedBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      status: 'ambiguous',
      totalAmount: '1000000.0000',
      approvedBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '15 minutes'`,
      updatedAtSql: `pg_catalog.now() - interval '5 minutes'`,
    });
    const evalAfterNewAmb = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterNewAmb[0]?.ambiguousCount).toBe(2);
    expect(evalAfterNewAmb[0]?.ambiguousTotalVnd).toBe('11000000.25');
    expect(evalAfterNewAmb[0]?.runKey).not.toBe(c0.runKey);
    expect(JSON.stringify(evalAfterNewAmb[0])).not.toContain(bAmb2.id);

    // 2. Spoofed future asOfDate and period are capped to databaseToday (cannot flag fresh batches early).
    const futureEval = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1, asOfDate: '2099-12-31', period: '2099-12' },
      { orgId: orgA, actor: asSystem },
    );
    expect(futureEval[0]?.asOfDate).toBe(todayIso);
    expect(futureEval[0]?.period).toBe(periodYm);
    expect(futureEval[0]?.attentionTotalCount).toBe(7);

    // 3. Install zero-setup disbursement_batch_attention_review template and enable it.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'disbursement_batch_attention_review',
        name: 'Disbursement batch attention review test',
        enable: false,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':disb:');
    expect(cand.idempotencyKey).toContain(`:ambiguous:${periodYm}:`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'ambiguous',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-VENDOR-123',
          bankAccountNumber: '1903000111222',
          reference: 'LUDY-spoofedref1234567890',
          cancelReason: 'SPOOFED-ERROR-TEXT',
          attentionTotalCount: 987654,
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-PREFLIGHT-VENDOR',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('disbursementBatch.legalEntityId');
    expect(Object.keys(facts)).not.toContain('disbursementBatch.runKey');
    expect(facts['disbursementBatch.bucket']).toBe('ambiguous');
    expect(facts['disbursementBatch.attentionTotalCount']).toBe(7);
    expect(facts['disbursementBatch.ambiguousCount']).toBe(2);
    expect(facts['disbursementBatch.ambiguousTotalVnd']).toBe('11000000.25');
    expect(facts['disbursementBatch.stuckTotalCount']).toBe(3);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      ownerA,
      evalAfterNewAmb[0]!.runKey,
      bAmb.id,
      bAmb.proposalId,
      bAmb2.id,
      bAmb2.proposalId,
      'disbursement_tingee',
      'SPOOFED-VENDOR-123',
      'SPOOFED-PREFLIGHT-VENDOR',
      '1903000111222',
      'LUDY-spoofedref1234567890',
      'SPOOFED-ERROR-TEXT',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Trạng thái mơ hồ');
    expect(preflight.request.fallbackText).toContain('11000000.25 VND');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    //    link-only notice, zero dispatch/cancel/JE mutations.
    const statusSnapshotBefore = await admin(async (c) =>
      (
        await c.query<{ status: string; n: string }>(
          `SELECT status, pg_catalog.count(*)::text AS n
           FROM ludy_finance.disbursement_batch
           WHERE org_id = $1
           GROUP BY status
           ORDER BY status`,
          [orgA],
        )
      ).rows,
    );
    const vouchersBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );

    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:disb:ai-off-fallback-${periodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain('Trạng thái mơ hồ');
    expect(tasks[0]!.description).toContain('không tự động gửi lại, hủy hay ghi nhận bút toán');

    const statusSnapshotAfter = await admin(async (c) =>
      (
        await c.query<{ status: string; n: string }>(
          `SELECT status, pg_catalog.count(*)::text AS n
           FROM ludy_finance.disbursement_batch
           WHERE org_id = $1
           GROUP BY status
           ORDER BY status`,
          [orgA],
        )
      ).rows,
    );
    const vouchersAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.journal_voucher WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(statusSnapshotAfter).toEqual(statusSnapshotBefore);
    expect(vouchersAfter).toBe(vouchersBefore);

    // 6. Reject stale preferredBucket on dispatch (after resolving partial batch so partial is inactive).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET status = 'succeeded' WHERE org_id = $1 AND id = $2`,
        [orgA, bPart.id],
      );
    });
    const staleBucketDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${flow.id}:disb:stale-bucket-test`,
        rawPayload: {
          legalEntityId: entityA1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'partial',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleBucketDispatch.status).toBe('blocked');

    // 7. Per-bucket condition evaluation does not let higher-priority ambiguous mask stuck_queued_or_submitting.
    await app.execute(
      'kernel.flow.update',
      {
        flowId: flow.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'disbursementBatch.bucket', op: 'eq', value: 'stuck_queued_or_submitting' }],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.rawPayload.bucket).toBe('stuck_queued_or_submitting');

    // 8. Cross-org dispatch is blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${flow.id}:disb:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'ambiguous',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 9. Resolving the older ambiguous batch keeps the newest-entrant runKey unchanged (zero re-alert).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.disbursement_batch SET status = 'succeeded' WHERE org_id = $1 AND id = $2`,
        [orgA, bAmb.id],
      );
    });
    const evalAfterResolveOlder = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterResolveOlder[0]?.ambiguousCount).toBe(1);
    expect(evalAfterResolveOlder[0]?.runKey).toBe(evalAfterNewAmb[0]!.runKey);

    // 10. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedBatch({
      orgId: orgOff,
      legalEntityId: entityOff1,
      status: 'failed',
      totalAmount: '1000000.0000',
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityOff1 },
        { orgId: orgOff, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // 11. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Disbursement Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Disbursement Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedBatch({
      orgId: orgMany,
      legalEntityId: activeEntity,
      status: 'failed',
      totalAmount: '3000000.0000',
      approvedBy: ownerMany,
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'disbursement_batch_attention_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'failed',
    });

    // Helper produces deterministic run keys <= 80 chars.
    const sampleKey = compactDisbursementBatchAttentionRunKey(
      activeEntity,
      'stuck_queued_or_submitting',
      periodYm,
      'abcdef012345',
    );
    expect(sampleKey.length).toBeLessThanOrEqual(80);
  });
});
