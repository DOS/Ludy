// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 52-2 (#14433):
//   - Scheduled trigger finance.misa_amis_push.attention_needed and starter template
//     misa_amis_push_attention_review (50 -> 51 templates)
//   - Reuses ludy_finance.misa_amis_push and existing indexes (misa_amis_push_entity_idx,
//     misa_amis_push_connection_idx, misa_amis_push_list_idx) via read-only
//     finance.flow.misa_amis_push_attention_eval query
//   - Mirrors the exact 3-day guard threshold in misa_amis_push_guard()
//     (OLD.state = 'ambiguous' AND OLD.updated_at < pg_catalog.now() - interval '3 days')
//   - Zero nested R0 audit_event writes from finance.flow.misa_amis_push_attention_eval (#14104)
//   - Strictly returns non-PII aggregate counts by escalation bucket and source_type
//     (zero reason text, org_refid, org_refno, party names, amounts, payload digests,
//     params, or row/source/connection UUIDs in outbound LLM context)
//   - Excludes accepted, sent, fresh ambiguous (<=3d), fresh sending (<=5m), and fresh queued (<=30m)
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates
//     ambiguous_over_3d -> sent_over_24h -> failed_or_refused -> stuck_queued_or_sending
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-retry,
//     zero auto-push (zero mail_message rows, zero journal_entry rows, unchanged push state/attempts),
//     and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED), module-off, and cross-org dispatch isolation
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
  compactMisaAmisPushAttentionRunKey,
  financeCommands,
  financeQueries,
  type FlowMisaAmisPushAttentionCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 52-2 finance.misa_amis_push.attention_needed (#14433)', () => {
  const dbName = `ludy_test_flows_w52_misapush_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let appDb: ReturnType<typeof createDb>;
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
  let entityA2 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let connA1 = '';
  let connA2 = '';
  let connB1 = '';
  let connOff1 = '';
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

  async function seedMisaConnection(
    orgId: string,
    legalEntityId: string,
    connectedBy: string,
  ): Promise<string> {
    const channelId = randomUUID();
    const connectionId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.channel_connection (
           org_id, id, provider, external_account_id, display_name, connected_by
         ) VALUES ($1, $2, 'accounting_misa_amis', $3, 'MISA AMIS Test', $4)`,
        [orgId, channelId, legalEntityId, connectedBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.misa_amis_connection (
           org_id, id, legal_entity_id, channel_connection_id, product, last_test_state, last_tested_at
         ) VALUES ($1, $2, $3, $4, 'amis', 'works', pg_catalog.now())`,
        [orgId, connectionId, legalEntityId, channelId],
      );
    });
    return connectionId;
  }

  async function seedMisaPush(opts: {
    orgId: string;
    legalEntityId: string;
    connectionId: string;
    sourceType: 'cash_voucher' | 'purchase_document' | 'sales_document';
    state: 'queued' | 'sending' | 'sent' | 'accepted' | 'refused' | 'ambiguous' | 'failed';
    reason?: string | null;
    orgRefno?: string;
    requestedAtSql?: string;
    updatedAtSql?: string;
    sentAtSql?: string | null;
    answeredAtSql?: string | null;
    requestedBy?: string | null;
  }): Promise<{ id: string; sourceId: string; orgRefid: string; orgRefno: string; digest: string }> {
    const id = randomUUID();
    const sourceId = randomUUID();
    const orgRefid = randomUUID();
    const orgRefno = opts.orgRefno ?? `PC${orgRefid.slice(0, 8).toUpperCase()}`;
    const digest = id.replace(/-/g, '').repeat(2);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.misa_amis_push (
           org_id, id, legal_entity_id, connection_id, source_type, source_id,
           voucher_type, part, org_refid, org_refno, payload_digest, params,
           state, reason, attempts, requested_by, requested_at, sent_at, answered_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           1, 1, $7, $8, $9, '{}'::jsonb,
           $10, $11, 1, $12,
           ${opts.requestedAtSql ?? 'pg_catalog.now()'},
           ${opts.sentAtSql ?? 'NULL'},
           ${opts.answeredAtSql ?? 'NULL'},
           ${opts.updatedAtSql ?? 'pg_catalog.now()'}
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.connectionId,
          opts.sourceType,
          sourceId,
          orgRefid,
          orgRefno,
          digest,
          opts.state,
          opts.reason ?? null,
          opts.requestedBy ?? null,
        ],
      );
    });
    return { id, sourceId, orgRefid, orgRefno, digest };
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
    appDb = appBuilt.db;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-many@example.com',
      name: 'Owner Many',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-off@example.com',
      name: 'Owner Off',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'MISA Push Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'MISA Push Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'MISA Push Many Entities Org')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'MISA Push Finance Off Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'MISA Push Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
      entityOff1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgOff],
        )
      ).rows[0]!.id;
    });

    connA1 = await seedMisaConnection(orgA, entityA1, ownerA);
    connA2 = await seedMisaConnection(orgA, entityA2, ownerA);
    connB1 = await seedMisaConnection(orgB, entityB1, ownerB);
    connOff1 = await seedMisaConnection(orgOff, entityOff1, ownerOff);
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.misa_amis_push.attention_needed, mirrors the 3-day guard threshold, enforces zero nested R0 audit writes, zero PII, AI-off fallback, zero auto-retry, escalation, per-bucket condition eval, module-off guard, and keyset pagination past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.misa_amis_push.attention_needed');

    // Non-system access forbidden; cross-org entity rejected.
    await expect(
      app.query(
        'finance.flow.misa_amis_push_attention_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      worker.query(
        'finance.flow.misa_amis_push_attention_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Non-attention rows in orgA entityA1 (must ALL be excluded).
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'cash_voucher',
      state: 'accepted',
      answeredAtSql: "pg_catalog.now() - interval '5 days'",
      updatedAtSql: "pg_catalog.now() - interval '5 days'",
    });
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'purchase_document',
      state: 'sent',
      sentAtSql: "pg_catalog.now() - interval '2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '2 hours'",
    });
    // Ambiguous updated 2 days ago (< 3-day guard threshold): must NOT escalate.
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'sales_document',
      state: 'ambiguous',
      reason: 'LOST_ANSWER',
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
    });
    // Sending updated 2 minutes ago (< 5-minute PUSH_IN_FLIGHT_SECONDS): must NOT escalate.
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'cash_voucher',
      state: 'sending',
      updatedAtSql: "pg_catalog.now() - interval '2 minutes'",
    });
    // Queued requested 10 minutes ago (< 30-minute stuck threshold): must NOT escalate.
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'purchase_document',
      state: 'queued',
      requestedAtSql: "pg_catalog.now() - interval '10 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '10 minutes'",
    });

    // Empty when only non-attention rows exist.
    const emptyEval = await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
      'finance.flow.misa_amis_push_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toEqual([]);

    // Seed orgB push row to verify tenant isolation.
    await seedMisaPush({
      orgId: orgB,
      legalEntityId: entityB1,
      connectionId: connB1,
      sourceType: 'sales_document',
      state: 'failed',
      reason: 'ORG_B_SECRET_REASON_999',
    });

    // Seed 5 attention rows across all 3 buckets and all 3 source_types in orgA entityA1.
    const rAmbig = await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'cash_voucher',
      state: 'ambiguous',
      orgRefno: 'PC-SECRET-AMBIG-01',
      reason: 'SECRET AMBIG REASON party=Alpha Tax=0311112222 amt=987654321',
      requestedAtSql: "pg_catalog.now() - interval '5 days'",
      sentAtSql: "pg_catalog.now() - interval '4 days 2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '4 days'",
      requestedBy: ownerA,
    });
    const rFailed = await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'purchase_document',
      state: 'failed',
      orgRefno: 'PM-SECRET-FAIL-02',
      reason: 'SECRET FAIL REASON party=Beta Tax=0109998887 amt=555666777',
      requestedAtSql: "pg_catalog.now() - interval '2 days'",
      updatedAtSql: "pg_catalog.now() - interval '2 days'",
      requestedBy: ownerA,
    });
    const rRefused = await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'sales_document',
      state: 'refused',
      orgRefno: 'BH-SECRET-REFU-03',
      reason: 'SECRET REFUSED REASON party=Gamma Tax=0304445556 amt=333222111',
      requestedAtSql: "pg_catalog.now() - interval '1 day'",
      answeredAtSql: "pg_catalog.now() - interval '20 hours'",
      updatedAtSql: "pg_catalog.now() - interval '20 hours'",
      requestedBy: ownerA,
    });
    const rSending = await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'cash_voucher',
      state: 'sending',
      orgRefno: 'PC-SECRET-SEND-04',
      updatedAtSql: "pg_catalog.now() - interval '10 minutes'",
      requestedBy: ownerA,
    });
    const rQueued = await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA1,
      connectionId: connA1,
      sourceType: 'purchase_document',
      state: 'queued',
      orgRefno: 'PM-SECRET-QUEU-05',
      requestedAtSql: "pg_catalog.now() - interval '45 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '45 minutes'",
      requestedBy: ownerA,
    });

    // Entity A2 has only one refused row (verifies entity scoping).
    await seedMisaPush({
      orgId: orgA,
      legalEntityId: entityA2,
      connectionId: connA2,
      sourceType: 'sales_document',
      state: 'refused',
      reason: 'BRANCH_2_SECRET_REASON',
    });

    // 1. Verify read-only eval writes ZERO nested R0 audit_event rows (#14104).
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
      'finance.flow.misa_amis_push_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditAfter).toBe(auditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.legalEntityId).toBe(entityA1);
    expect(c0.bucket).toBe('ambiguous_over_3d');
    expect(c0.matchingBuckets).toEqual([
      'ambiguous_over_3d',
      'failed_or_refused',
      'stuck_queued_or_sending',
    ]);
    expect(c0.bucketPushCount).toBe(1);
    expect(c0.attentionTotalCount).toBe(5);
    expect(c0.ambiguousOver3dCount).toBe(1);
    expect(c0.failedOrRefusedCount).toBe(2);
    expect(c0.failedCount).toBe(1);
    expect(c0.refusedCount).toBe(1);
    expect(c0.stuckQueuedOrSendingCount).toBe(2);
    expect(c0.stuckQueuedCount).toBe(1);
    expect(c0.stuckSendingCount).toBe(1);
    expect(c0.cashVoucherCount).toBe(2);
    expect(c0.purchaseDocumentCount).toBe(2);
    expect(c0.salesDocumentCount).toBe(1);
    expect(c0.runKey).toBe(
      compactMisaAmisPushAttentionRunKey(entityA1, 'ambiguous_over_3d', periodYm),
    );

    const evalJson = JSON.stringify(evalRows);
    for (const secret of [
      connA1,
      connA2,
      ownerA,
      rAmbig.id,
      rAmbig.sourceId,
      rAmbig.orgRefid,
      rAmbig.orgRefno,
      rAmbig.digest,
      rFailed.id,
      rFailed.orgRefid,
      rFailed.orgRefno,
      rRefused.id,
      rRefused.orgRefid,
      rRefused.orgRefno,
      rSending.id,
      rQueued.id,
      'SECRET AMBIG REASON',
      'SECRET FAIL REASON',
      'SECRET REFUSED REASON',
      '0311112222',
      '987654321',
      '555666777',
      '333222111',
      'ORG_B_SECRET_REASON_999',
      'BRANCH_2_SECRET_REASON',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install zero-setup misa_amis_push_attention_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'misa_amis_push_attention_review',
        enable: false,
        legalEntityId: entityA1,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const mailCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    // 3. Schedule sweep emits highest-urgency bucket (ambiguous_over_3d).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':misapush:');
    expect(cand.idempotencyKey).toContain(`:ambiguous_over_3d:${periodYm}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'ambiguous_over_3d',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          reason: 'SPOOFED_REASON_TEXT',
          partyName: 'SPOOFED_PARTY',
          org_refno: 'SPOOFED-REFNO',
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
          reason: 'SPOOFED_PREFLIGHT_REASON',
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
    expect(Object.keys(facts)).not.toContain('misaAmisPush.legalEntityId');
    expect(Object.keys(facts)).not.toContain('misaAmisPush.runKey');
    expect(facts['misaAmisPush.bucket']).toBe('ambiguous_over_3d');
    expect(facts['misaAmisPush.attentionTotalCount']).toBe(5);
    expect(facts['misaAmisPush.cashVoucherCount']).toBe(2);
    expect(facts['misaAmisPush.purchaseDocumentCount']).toBe(2);
    expect(facts['misaAmisPush.salesDocumentCount']).toBe(1);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      connA1,
      c0.runKey,
      rAmbig.id,
      rAmbig.orgRefid,
      rAmbig.orgRefno,
      'SECRET AMBIG REASON',
      '0311112222',
      '987654321',
      'SPOOFED_REASON_TEXT',
      'SPOOFED_PARTY',
      'SPOOFED-REFNO',
      'SPOOFED_PREFLIGHT_REASON',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Không rõ kết quả quá 3 ngày');
    expect(preflight.request.fallbackText).toContain('5 tổng cần rà soát');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    // zero mail, zero JE, zero mutation/retry on ludy_finance.misa_amis_push.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:misapush:ai-off-fallback-${periodYm}`,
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
    expect(tasks[0]!.title).toContain('Không rõ kết quả quá 3 ngày');
    expect(tasks[0]!.description).toContain('không tự động thử lại hay đẩy lại');

    const mailCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const pushRowsAfter = await admin(async (c) =>
      (
        await c.query<{ id: string; state: string; attempts: number }>(
          `SELECT id, state, attempts FROM ludy_finance.misa_amis_push WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgA, [rAmbig.id, rFailed.id, rRefused.id, rSending.id, rQueued.id]],
        )
      ).rows,
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);
    const byId = new Map(pushRowsAfter.map((r) => [r.id, r]));
    expect(byId.get(rAmbig.id)).toMatchObject({ state: 'ambiguous', attempts: 1 });
    expect(byId.get(rFailed.id)).toMatchObject({ state: 'failed', attempts: 1 });
    expect(byId.get(rRefused.id)).toMatchObject({ state: 'refused', attempts: 1 });
    expect(byId.get(rSending.id)).toMatchObject({ state: 'sending', attempts: 1 });
    expect(byId.get(rQueued.id)).toMatchObject({ state: 'queued', attempts: 1 });

    // 6. Escalation: after ambiguous_over_3d has run, next sweep returns failed_or_refused.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:failed_or_refused:${periodYm}`);

    // 7. Per-bucket condition evaluation matches stuck_queued_or_sending behind ambiguous_over_3d without burning dedup keys.
    const condOrg = (await createOrg(app, asUser(ownerA), 'MISA Push Cond Org')).orgId;
    const condEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [condOrg],
        )
      ).rows[0]!.id,
    );
    const condConn = await seedMisaConnection(condOrg, condEntity, ownerA);
    await seedMisaPush({
      orgId: condOrg,
      legalEntityId: condEntity,
      connectionId: condConn,
      sourceType: 'cash_voucher',
      state: 'ambiguous',
      updatedAtSql: "pg_catalog.now() - interval '4 days'",
    });
    await seedMisaPush({
      orgId: condOrg,
      legalEntityId: condEntity,
      connectionId: condConn,
      sourceType: 'purchase_document',
      state: 'queued',
      requestedAtSql: "pg_catalog.now() - interval '2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '2 hours'",
    });
    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'misa_amis_push_attention_review',
        enable: false,
        legalEntityId: condEntity,
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: condInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'misaAmisPush.bucket',
              op: 'eq',
              value: 'stuck_queued_or_sending',
            },
          ],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condInstalled.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.idempotencyKey).toContain(
      `:stuck_queued_or_sending:${periodYm}`,
    );

    // 8. Stale preferredBucket rejected on dispatch (never runs under mismatched bucket key).
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: `sched:${condFlow.id}:misapush:stale-bucket-test`,
        rawPayload: {
          legalEntityId: condEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'failed_or_refused',
        },
      },
      { orgId: condOrg, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');

    // 9. Cross-org dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: `sched:${flow.id}:misapush:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'failed_or_refused',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedMisaPush({
      orgId: orgOff,
      legalEntityId: entityOff1,
      connectionId: connOff1,
      sourceType: 'cash_voucher',
      state: 'failed',
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowMisaAmisPushAttentionCandidate[]>(
        'finance.flow.misa_amis_push_attention_eval',
        { legalEntityId: entityOff1 },
        { orgId: orgOff, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // 10b. Midnight Vietnam-time rollover: explicit yesterday asOfDate uses end-of-day capped at now()
    // so a row queued mid-day yesterday remains visible when dispatch/eval runs after midnight.
    const rolloverOrg = (await createOrg(app, asUser(ownerA), 'MISA Push Rollover Org')).orgId;
    const rolloverEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [rolloverOrg],
        )
      ).rows[0]!.id,
    );
    const rolloverConn = await seedMisaConnection(rolloverOrg, rolloverEntity, ownerA);
    const yesterdayIso = await admin(async (c) =>
      (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1, 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d,
    );
    await seedMisaPush({
      orgId: rolloverOrg,
      legalEntityId: rolloverEntity,
      connectionId: rolloverConn,
      sourceType: 'cash_voucher',
      state: 'queued',
      requestedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
      updatedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`,
    });
    const rolloverEval = await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
      'finance.flow.misa_amis_push_attention_eval',
      { legalEntityId: rolloverEntity, asOfDate: yesterdayIso },
      { orgId: rolloverOrg, actor: asSystem },
    );
    expect(rolloverEval).toHaveLength(1);
    expect(rolloverEval[0]!.bucket).toBe('stuck_queued_or_sending');
    expect(rolloverEval[0]!.stuckQueuedCount).toBe(1);

    // 11. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty MISA Push Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active MISA Push Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const manyConn = await seedMisaConnection(orgMany, activeEntity, ownerMany);
    await seedMisaPush({
      orgId: orgMany,
      legalEntityId: activeEntity,
      connectionId: manyConn,
      sourceType: 'sales_document',
      state: 'refused',
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'misa_amis_push_attention_review', enable: false },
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
      bucket: 'failed_or_refused',
    });
  });

  it('tracks sent_over_24h (ASP/unpolled) with midnight rollover and retries stuck_queued_or_sending after blocked/RECORD_UNREADABLE (#14452)', async () => {
    // Fresh owner users keep per-user org_create_per_day (= 5) strictly satisfied.
    const ownerSent = await upsertIdentity(appDb, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-sent@example.com',
      name: 'Owner Sent',
    });
    const ownerDedup = await upsertIdentity(appDb, {
      issuer: 'flows-w52-misapush-test',
      subject: randomUUID(),
      email: 'misapush-owner-dedup@example.com',
      name: 'Owner Dedup',
    });

    const sentOrg = (await createOrg(app, asUser(ownerSent), 'MISA Push Sent24h Org')).orgId;
    const sentEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [sentOrg],
        )
      ).rows[0]!.id,
    );
    const sentConn = await seedMisaConnection(sentOrg, sentEntity, ownerSent);

    // Fresh sent row (2h ago) must NOT trigger sent_over_24h.
    await seedMisaPush({
      orgId: sentOrg,
      legalEntityId: sentEntity,
      connectionId: sentConn,
      sourceType: 'cash_voucher',
      state: 'sent',
      sentAtSql: "pg_catalog.now() - interval '2 hours'",
      updatedAtSql: "pg_catalog.now() - interval '2 hours'",
      requestedBy: ownerSent,
    });
    expect(
      await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
        'finance.flow.misa_amis_push_attention_eval',
        { legalEntityId: sentEntity },
        { orgId: sentOrg, actor: asSystem },
      ),
    ).toEqual([]);

    // Aged sent row (25h ago, e.g. unpolled ASP connection) triggers sent_over_24h.
    const rSentAged = await seedMisaPush({
      orgId: sentOrg,
      legalEntityId: sentEntity,
      connectionId: sentConn,
      sourceType: 'purchase_document',
      state: 'sent',
      orgRefno: 'PM-SECRET-SENT25H-01',
      sentAtSql: "pg_catalog.now() - interval '25 hours'",
      updatedAtSql: "pg_catalog.now() - interval '25 hours'",
      requestedBy: ownerSent,
    });
    await seedMisaPush({
      orgId: sentOrg,
      legalEntityId: sentEntity,
      connectionId: sentConn,
      sourceType: 'cash_voucher',
      state: 'ambiguous',
      updatedAtSql: "pg_catalog.now() - interval '4 days'",
      requestedBy: ownerSent,
    });
    await seedMisaPush({
      orgId: sentOrg,
      legalEntityId: sentEntity,
      connectionId: sentConn,
      sourceType: 'sales_document',
      state: 'failed',
      requestedBy: ownerSent,
    });
    await seedMisaPush({
      orgId: sentOrg,
      legalEntityId: sentEntity,
      connectionId: sentConn,
      sourceType: 'cash_voucher',
      state: 'queued',
      requestedAtSql: "pg_catalog.now() - interval '45 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '45 minutes'",
      requestedBy: ownerSent,
    });

    const sentEval = await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
      'finance.flow.misa_amis_push_attention_eval',
      { legalEntityId: sentEntity },
      { orgId: sentOrg, actor: asSystem },
    );
    expect(sentEval).toHaveLength(1);
    expect(sentEval[0]!.sentOver24hCount).toBe(1);
    expect(sentEval[0]!.attentionTotalCount).toBe(4);
    expect(sentEval[0]!.matchingBuckets).toEqual([
      'ambiguous_over_3d',
      'sent_over_24h',
      'failed_or_refused',
      'stuck_queued_or_sending',
    ]);
    expect(JSON.stringify(sentEval)).not.toContain(rSentAged.orgRefno);
    expect(JSON.stringify(sentEval)).not.toContain(rSentAged.id);

    // Midnight Vietnam-time rollover keeps a sent row >24h before end of yesterday visible.
    const yesterdayIso = await admin(async (c) =>
      (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1, 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d,
    );
    const rolloverSentOrg = (
      await createOrg(app, asUser(ownerSent), 'MISA Push Sent24h Rollover Org')
    ).orgId;
    const rolloverSentEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [rolloverSentOrg],
        )
      ).rows[0]!.id,
    );
    const rolloverSentConn = await seedMisaConnection(rolloverSentOrg, rolloverSentEntity, ownerSent);
    await seedMisaPush({
      orgId: rolloverSentOrg,
      legalEntityId: rolloverSentEntity,
      connectionId: rolloverSentConn,
      sourceType: 'sales_document',
      state: 'sent',
      sentAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '25 hours'`,
      updatedAtSql: `('${yesterdayIso} 12:00:00'::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '25 hours'`,
      requestedBy: ownerSent,
    });
    const rolloverSentEval = await worker.query<FlowMisaAmisPushAttentionCandidate[]>(
      'finance.flow.misa_amis_push_attention_eval',
      { legalEntityId: rolloverSentEntity, asOfDate: yesterdayIso },
      { orgId: rolloverSentOrg, actor: asSystem },
    );
    expect(rolloverSentEval).toHaveLength(1);
    expect(rolloverSentEval[0]!.bucket).toBe('sent_over_24h');
    expect(rolloverSentEval[0]!.sentOver24hCount).toBe(1);

    // Install and dispatch sent_over_24h -> verify ai_preflight allowlist and fallback label.
    const sentInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'misa_amis_push_attention_review',
        enable: false,
        legalEntityId: sentEntity,
      },
      { orgId: sentOrg, actor: asUser(ownerSent) },
    );
    const sentFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: sentInstalled.id },
      { orgId: sentOrg, actor: asUser(ownerSent) },
    );
    const sentRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: sentFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: `sched:${sentFlow.id}:misapush:${compactMisaAmisPushAttentionRunKey(sentEntity, 'sent_over_24h', periodYm)}`,
        rawPayload: {
          legalEntityId: sentEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'sent_over_24h',
        },
        deferAiSteps: true,
      },
      { orgId: sentOrg, actor: asSystem },
    );
    expect(sentRun.status).toBe('waiting_ai');
    const sentPreflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: sentRun.runId!,
        stepIndex: 0,
        rawPayload: {
          legalEntityId: sentEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'sent_over_24h',
        },
      },
      { orgId: sentOrg, actor: asSystem },
    );
    expect(sentPreflight.proceed).toBe(true);
    if (!sentPreflight.proceed || sentPreflight.request.kind !== 'ai.summarize') {
      throw new Error('expected ai.summarize preflight for sent_over_24h');
    }
    expect(sentPreflight.fallbackTainted).toBe(false);
    expect(sentPreflight.request.facts['misaAmisPush.bucket']).toBe('sent_over_24h');
    expect(sentPreflight.request.facts['misaAmisPush.sentOver24hCount']).toBe(1);
    expect(sentPreflight.request.fallbackText).toContain('Đã gửi quá 24 giờ chưa có phản hồi');
    expect(sentPreflight.request.fallbackText).toContain('đã gửi >24 giờ: 1');

    // Dedup refinement: short-lived stuck_queued_or_sending finishing blocked/RECORD_UNREADABLE
    // does NOT consume the monthly dedup key, retries with :r1, and consumes once a real run succeeds.
    const dedupOrg = (await createOrg(app, asUser(ownerDedup), 'MISA Push Dedup Org')).orgId;
    const dedupEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [dedupOrg],
        )
      ).rows[0]!.id,
    );
    const dedupConn = await seedMisaConnection(dedupOrg, dedupEntity, ownerDedup);
    const dedupInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'misa_amis_push_attention_review',
        enable: false,
        legalEntityId: dedupEntity,
      },
      { orgId: dedupOrg, actor: asUser(ownerDedup) },
    );
    const dedupFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: dedupInstalled.id },
      { orgId: dedupOrg, actor: asUser(ownerDedup) },
    );

    const stuckBaseKey = compactMisaAmisPushAttentionRunKey(
      dedupEntity,
      'stuck_queued_or_sending',
      periodYm,
    );
    const stuckInitialKey = `sched:${dedupFlow.id}:misapush:${stuckBaseKey}`;

    // Dispatch with zero stuck rows -> blocked/RECORD_UNREADABLE.
    const blockedRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: dedupFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: stuckInitialKey,
        rawPayload: {
          legalEntityId: dedupEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'stuck_queued_or_sending',
        },
      },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(blockedRun.status).toBe('blocked');
    expect(blockedRun.reasonCode).toBe('RECORD_UNREADABLE');

    // Now a genuine stuck queued row appears -> sweep MUST emit :r1 (dedup key was NOT consumed).
    await seedMisaPush({
      orgId: dedupOrg,
      legalEntityId: dedupEntity,
      connectionId: dedupConn,
      sourceType: 'cash_voucher',
      state: 'queued',
      requestedAtSql: "pg_catalog.now() - interval '45 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '45 minutes'",
      requestedBy: ownerDedup,
    });
    const retrySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: dedupFlow.id, limit: 10 },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(retrySweep.candidates).toHaveLength(1);
    const retryCand = retrySweep.candidates[0]!;
    expect(retryCand.idempotencyKey).toBe(`${stuckInitialKey}:r1`);
    expect(retryCand.idempotencyKey.length).toBeLessThanOrEqual(160);

    // Dispatch :r1 -> succeeds and now consumes the monthly dedup key.
    const succeededRetry = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: dedupFlow.id,
        triggerEventId: retryCand.triggerEventId,
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: retryCand.idempotencyKey,
        rawPayload: retryCand.rawPayload,
      },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(succeededRetry.status).toBe('succeeded');

    const afterSuccessSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: dedupFlow.id, limit: 10 },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(afterSuccessSweep.candidates).toEqual([]);

    // Verify schedule_candidates consumes blocked/RECORD_UNREADABLE after a step has already completed
    // (e.g., customized action-before-AI flow that blocked on resume) so duplicate tasks never fire.
    const capOrg = (await createOrg(app, asUser(ownerDedup), 'MISA Push MidRun Block Org')).orgId;
    const capEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [capOrg],
        )
      ).rows[0]!.id,
    );
    const capConn = await seedMisaConnection(capOrg, capEntity, ownerDedup);
    await seedMisaPush({
      orgId: capOrg,
      legalEntityId: capEntity,
      connectionId: capConn,
      sourceType: 'cash_voucher',
      state: 'queued',
      requestedAtSql: "pg_catalog.now() - interval '45 minutes'",
      updatedAtSql: "pg_catalog.now() - interval '45 minutes'",
      requestedBy: ownerDedup,
    });
    const capInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'misa_amis_push_attention_review',
        enable: false,
        legalEntityId: capEntity,
      },
      { orgId: capOrg, actor: asUser(ownerDedup) },
    );
    const capFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: capInstalled.id },
      { orgId: capOrg, actor: asUser(ownerDedup) },
    );
    const capBaseKey = compactMisaAmisPushAttentionRunKey(
      capEntity,
      'stuck_queued_or_sending',
      periodYm,
    );
    await admin(async (c) => {
      const runId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, acting_user_id, next_step_index,
           status, reason_code, finished_at
         ) VALUES (
           $1, $2, $3, 1, $4, 'finance.misa_amis_push.attention_needed',
           $5, $4, $6, 1,
           'blocked', 'RECORD_UNREADABLE', pg_catalog.now()
         )`,
        [
          capOrg,
          runId,
          capFlow.id,
          randomUUID(),
          `sched:${capFlow.id}:misapush:${capBaseKey}`,
          ownerDedup,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, id, run_id, step_index, step_id, step_kind, action_type, risk_tier,
           execution_mode, status, step_idempotency_key, started_at, finished_at
         ) VALUES (
           $1, $2, $3, 0, 'create_task_before_ai', 'action', 'kernel.flow.create_task', 'R1',
           'auto_executed', 'succeeded', $4, pg_catalog.now(), pg_catalog.now()
         )`,
        [capOrg, randomUUID(), runId, `step:${runId}:0`],
      );
    });
    const afterMidRunBlockSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: capFlow.id, limit: 10 },
      { orgId: capOrg, actor: asSystem },
    );
    expect(afterMidRunBlockSweep.candidates).toEqual([]);

    // Conversely, blocked/RECORD_UNREADABLE on sent_over_24h STILL consumes its monthly dedup key.
    const sentBaseKey = compactMisaAmisPushAttentionRunKey(dedupEntity, 'sent_over_24h', periodYm);
    const sentBlockedKey = `sched:${dedupFlow.id}:misapush:${sentBaseKey}`;
    const sentBlockedRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: dedupFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.misa_amis_push.attention_needed',
        idempotencyKey: sentBlockedKey,
        rawPayload: {
          legalEntityId: dedupEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'sent_over_24h',
        },
      },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(sentBlockedRun.status).toBe('blocked');
    expect(sentBlockedRun.reasonCode).toBe('RECORD_UNREADABLE');

    await seedMisaPush({
      orgId: dedupOrg,
      legalEntityId: dedupEntity,
      connectionId: dedupConn,
      sourceType: 'purchase_document',
      state: 'sent',
      sentAtSql: "pg_catalog.now() - interval '26 hours'",
      updatedAtSql: "pg_catalog.now() - interval '26 hours'",
      requestedBy: ownerDedup,
    });
    const sentAfterBlockedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: dedupFlow.id, limit: 10 },
      { orgId: dedupOrg, actor: asSystem },
    );
    expect(sentAfterBlockedSweep.candidates).toEqual([]);
  });
});
