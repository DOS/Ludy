// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 51-1 (#14410):
//   - Scheduled trigger finance.balance_confirmation.disputed_unhandled and starter template
//     balance_confirmation_disputed_review (48 -> 49 templates)
//   - Reuses ludy_finance.balance_confirmation_request and balance_confirmation_request_status_idx
//     via read-only finance.flow.balance_confirmation_disputed_eval query
//   - Zero nested R0 audit_event writes from finance.flow.balance_confirmation_disputed_eval (#14104)
//   - Strictly returns non-PII aggregate counts by escalation bucket and direction (131/331)
//     (zero entity/party names, tax codes, responder names, dispute notes, claimed amounts,
//     token hashes, or UUIDs in outbound LLM context)
//   - Excludes draft/sent/viewed/confirmed/cancelled rows and fresh (<24h pending / <4d completed) disputes
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates
//     triage_failed -> disputed_unhandled_d8_plus -> triage_pending_stale -> disputed_unhandled_d4_7
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-send,
//     zero auto-posting (zero mail_message rows, zero journal_entry rows), and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and cross-org dispatch (blocked) isolation
import { createHash, randomUUID } from 'node:crypto';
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
  compactBalanceConfirmationDisputedRunKey,
  financeCommands,
  financeQueries,
  type FlowBalanceConfirmationDisputedCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function addIsoDays(isoDate: string, delta: number): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

suite('Ludy Flows Wave 51-1 finance.balance_confirmation.disputed_unhandled (#14410)', () => {
  const dbName = `ludy_test_flows_w51_balconf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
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

  async function seedParty(orgId: string, name: string, taxCode: string): Promise<string> {
    return admin(async (c) => {
      const id = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code)
         VALUES ($1, $2, 'organization', $3, $4)`,
        [orgId, id, name, taxCode],
      );
      return id;
    });
  }

  async function seedBalanceConfirmationRequest(opts: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    direction?: '131' | '331';
    status?: 'draft' | 'sent' | 'viewed' | 'confirmed' | 'disputed' | 'cancelled';
    triageStatus?: 'none' | 'pending' | 'completed' | 'failed';
    asOfDate?: string;
    createdAtSql?: string;
    respondedAtSql?: string | null;
    entityName?: string;
    entityTaxCode?: string;
    partyName?: string;
    partyTaxCode?: string;
    responderName?: string | null;
    disputeNote?: string | null;
    disputeClaimedAmount?: string | null;
    note?: string | null;
    hasToken?: boolean;
    createdBy: string;
  }): Promise<{ requestId: string; linkTokenHash: string | null }> {
    const requestId = randomUUID();
    const linkTokenHash = opts.hasToken
      ? createHash('sha256').update(`balconf-tok-${requestId}`).digest('hex')
      : null;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.balance_confirmation_request (
           org_id, id, legal_entity_id, party_id, direction, from_date, as_of_date, currency,
           entity_name, entity_tax_code, party_name, party_tax_code,
           opening_balance, period_debit, period_credit, closing_balance, unlinked_balance,
           status, link_token_hash, link_expires_at,
           responded_at, responder_name, dispute_note, dispute_claimed_amount,
           triage_status, note, created_by, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6::date, $7::date, 'VND',
           $8, $9, $10, $11,
           1000000, 500000, 200000, 1300000, 0,
           $12, $13, $14::timestamptz,
           ${opts.respondedAtSql ?? 'NULL'}, $15, $16, $17::numeric,
           $18, $19, $20, ${opts.createdAtSql ?? 'pg_catalog.now()'}
         )`,
        [
          opts.orgId,
          requestId,
          opts.legalEntityId,
          opts.partyId,
          opts.direction ?? '131',
          addIsoDays(opts.asOfDate ?? todayIso, -30),
          opts.asOfDate ?? todayIso,
          opts.entityName ?? 'SECRET ENTITY CORP',
          opts.entityTaxCode ?? '0319999888',
          opts.partyName ?? 'SECRET PARTNER JSC',
          opts.partyTaxCode ?? '0108888777',
          opts.status ?? 'disputed',
          linkTokenHash,
          opts.hasToken ? new Date(Date.now() + 7 * 86_400_000).toISOString() : null,
          opts.responderName === undefined ? 'Nguyen Thi Secret' : opts.responderName,
          opts.disputeNote === undefined ? 'Confidential dispute note 999' : opts.disputeNote,
          opts.disputeClaimedAmount === undefined ? '777666555' : opts.disputeClaimedAmount,
          opts.triageStatus ?? 'pending',
          opts.note === undefined ? 'Confidential internal request note' : opts.note,
          opts.createdBy,
        ],
      );
    });

    return { requestId, linkTokenHash };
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

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w51-balconf-test',
      subject: randomUUID(),
      email: 'balconf-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w51-balconf-test',
      subject: randomUUID(),
      email: 'balconf-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w51-balconf-test',
      subject: randomUUID(),
      email: 'balconf-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'BalConf Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'BalConf Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'BalConf Many Entities Org')).orgId;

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
         VALUES ($1, $2, 'BalConf Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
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

  it('registers finance.balance_confirmation.disputed_unhandled, isolates org/entity, enforces zero nested R0 audit writes, zero PII, AI-off fallback, zero auto-send, escalation, per-bucket condition eval, and keyset pagination past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain(
      'finance.balance_confirmation.disputed_unhandled',
    );

    // Non-system access forbidden; cross-org entity rejected.
    await expect(
      worker.query(
        'finance.flow.balance_confirmation_disputed_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      worker.query(
        'finance.flow.balance_confirmation_disputed_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Non-triggering rows on entityA2: confirmed, cancelled, draft, sent, viewed,
    // fresh (<24h) pending dispute, and fresh (<4d) completed dispute.
    const partyA2 = await seedParty(orgA, 'Clean Partner A2', '0101010101');
    await seedBalanceConfirmationRequest({ orgId: orgA, legalEntityId: entityA2, partyId: partyA2, status: 'confirmed', triageStatus: 'none', createdBy: ownerA });
    await seedBalanceConfirmationRequest({ orgId: orgA, legalEntityId: entityA2, partyId: partyA2, status: 'cancelled', triageStatus: 'failed', createdBy: ownerA });
    await seedBalanceConfirmationRequest({ orgId: orgA, legalEntityId: entityA2, partyId: partyA2, status: 'draft', triageStatus: 'none', createdBy: ownerA });
    await seedBalanceConfirmationRequest({ orgId: orgA, legalEntityId: entityA2, partyId: partyA2, status: 'sent', triageStatus: 'none', createdBy: ownerA });
    await seedBalanceConfirmationRequest({ orgId: orgA, legalEntityId: entityA2, partyId: partyA2, status: 'viewed', triageStatus: 'none', createdBy: ownerA });
    await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA2,
      status: 'disputed',
      triageStatus: 'pending',
      respondedAtSql: "pg_catalog.now() - interval '2 hours'",
      createdBy: ownerA,
    });
    await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA2,
      status: 'disputed',
      triageStatus: 'completed',
      respondedAtSql: "pg_catalog.now() - interval '2 hours'",
      createdBy: ownerA,
    });
    // Superseded 10-day-old dispute followed by a newer confirmed replacement request for the same party/direction/asOfDate.
    const partyA2Superseded = await seedParty(orgA, 'Superseded Partner A2', '0101010102');
    await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA2Superseded,
      direction: '131',
      status: 'disputed',
      triageStatus: 'completed',
      asOfDate: todayIso,
      createdAtSql: "pg_catalog.now() - interval '12 days'",
      respondedAtSql: `('${addIsoDays(todayIso, -10)}'::date::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      createdBy: ownerA,
    });
    await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA2Superseded,
      direction: '131',
      status: 'confirmed',
      triageStatus: 'none',
      asOfDate: todayIso,
      createdAtSql: "pg_catalog.now() - interval '5 days'",
      respondedAtSql: "pg_catalog.now() - interval '4 days'",
      createdBy: ownerA,
    });

    const a2Rows = await worker.query<FlowBalanceConfirmationDisputedCandidate[]>(
      'finance.flow.balance_confirmation_disputed_eval',
      { legalEntityId: entityA2, asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    expect(a2Rows).toHaveLength(0);

    // Stale link created before the replacement confirmation, but disputed AFTER the replacement was confirmed -> must NOT be suppressed.
    await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: partyA2Superseded,
      direction: '131',
      status: 'disputed',
      triageStatus: 'failed',
      asOfDate: todayIso,
      createdAtSql: "pg_catalog.now() - interval '15 days'",
      respondedAtSql: "pg_catalog.now() - interval '2 hours'",
      createdBy: ownerA,
    });
    const a2StaleRows = await worker.query<FlowBalanceConfirmationDisputedCandidate[]>(
      'finance.flow.balance_confirmation_disputed_eval',
      { legalEntityId: entityA2, asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    expect(a2StaleRows).toHaveLength(1);
    expect(a2StaleRows[0]!.bucket).toBe('triage_failed');
    // 2 fresh disputes on partyA2 + 1 stale-link failed dispute on partyA2Superseded (superseded 10d dispute excluded).
    expect(a2StaleRows[0]!.disputedTotalCount).toBe(3);
    expect(a2StaleRows[0]!.triageFailedCount).toBe(1);
    expect(a2StaleRows[0]!.disputedD8PlusCount).toBe(0);

    // Seed 4 disputed requests on entityA1 covering all 4 escalation buckets & both 131/331.
    const party1 = await seedParty(orgA, 'Secret Customer Alpha', '0311112222');
    const party2 = await seedParty(orgA, 'Secret Supplier Beta', '0313334444');
    const party3 = await seedParty(orgA, 'Secret Customer Gamma', '0315556666');
    const party4 = await seedParty(orgA, 'Secret Supplier Delta', '0317778888');

    const rFailed = await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: party1,
      direction: '131',
      status: 'disputed',
      triageStatus: 'failed',
      respondedAtSql: "pg_catalog.now() - interval '2 hours'",
      entityName: 'Secret Entity Alpha',
      entityTaxCode: '0300001111',
      partyName: 'Secret Customer Alpha',
      partyTaxCode: '0311112222',
      responderName: 'Responder Alpha Secret',
      disputeNote: 'Confidential dispute alpha',
      disputeClaimedAmount: '123456789',
      hasToken: true,
      createdBy: ownerA,
    });
    const rD8 = await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: party2,
      direction: '331',
      status: 'disputed',
      triageStatus: 'completed',
      respondedAtSql: `('${addIsoDays(todayIso, -10)}'::date::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      partyName: 'Secret Supplier Beta',
      partyTaxCode: '0313334444',
      responderName: 'Responder Beta Secret',
      disputeNote: 'Confidential dispute beta',
      disputeClaimedAmount: '223456789',
      hasToken: true,
      createdBy: ownerA,
    });
    const rStale = await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: party3,
      direction: '131',
      status: 'disputed',
      triageStatus: 'pending',
      respondedAtSql: "pg_catalog.now() - interval '36 hours'",
      partyName: 'Secret Customer Gamma',
      partyTaxCode: '0315556666',
      responderName: 'Responder Gamma Secret',
      disputeNote: 'Confidential dispute gamma',
      disputeClaimedAmount: '323456789',
      hasToken: false,
      createdBy: ownerA,
    });
    const rD4 = await seedBalanceConfirmationRequest({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: party4,
      direction: '331',
      status: 'disputed',
      triageStatus: 'completed',
      respondedAtSql: `('${addIsoDays(todayIso, -5)}'::date::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      partyName: 'Secret Supplier Delta',
      partyTaxCode: '0317778888',
      responderName: 'Responder Delta Secret',
      disputeNote: 'Confidential dispute delta',
      disputeClaimedAmount: '423456789',
      hasToken: false,
      createdBy: ownerA,
    });

    // 1. Zero nested R0 audit_event writes from read-only *_eval query (#14104).
    const evalAuditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.balance_confirmation%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowBalanceConfirmationDisputedCandidate[]>(
      'finance.flow.balance_confirmation_disputed_eval',
      { legalEntityId: entityA1, asOfDate: todayIso },
      { orgId: orgA, actor: asSystem },
    );
    const evalAuditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.balance_confirmation%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(evalAuditAfter).toBe(evalAuditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.period).toBe(periodYm);
    expect(c0.bucket).toBe('triage_failed');
    expect(c0.matchingBuckets).toEqual([
      'triage_failed',
      'disputed_unhandled_d8_plus',
      'triage_pending_stale',
      'disputed_unhandled_d4_7',
    ]);
    expect(c0.bucketRequestCount).toBe(1);
    expect(c0.disputedTotalCount).toBe(4);
    expect(c0.triageFailedCount).toBe(1);
    expect(c0.disputedD8PlusCount).toBe(1);
    expect(c0.triagePendingStaleCount).toBe(1);
    expect(c0.disputedD4to7Count).toBe(1);
    expect(c0.triageCompletedCount).toBe(2);
    expect(c0.direction131Count).toBe(2);
    expect(c0.direction331Count).toBe(2);
    expect(c0.maxDaysDisputed).toBe(10);
    expect(c0.oldestRespondedDate).toBe(addIsoDays(todayIso, -10));
    expect(c0.runKey).toBe(
      compactBalanceConfirmationDisputedRunKey(entityA1, 'triage_failed', periodYm),
    );
    expect(c0.runKey.length).toBeLessThanOrEqual(67);

    const evalJson = JSON.stringify(evalRows);
    for (const secret of [
      'Secret Entity Alpha',
      '0300001111',
      'Secret Customer Alpha',
      'Secret Supplier Beta',
      'Secret Customer Gamma',
      'Secret Supplier Delta',
      '0311112222',
      '0313334444',
      '0315556666',
      '0317778888',
      'Responder Alpha Secret',
      'Responder Beta Secret',
      'Responder Gamma Secret',
      'Responder Delta Secret',
      'Confidential dispute alpha',
      'Confidential dispute beta',
      'Confidential dispute gamma',
      'Confidential dispute delta',
      '123456789',
      '223456789',
      '323456789',
      '423456789',
      rFailed.requestId,
      rD8.requestId,
      rStale.requestId,
      rD4.requestId,
      rFailed.linkTokenHash!,
      rD8.linkTokenHash!,
      party1,
      party2,
      party3,
      party4,
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install zero-setup balance_confirmation_disputed_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'balance_confirmation_disputed_review',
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

    // 3. Schedule sweep emits highest-urgency bucket (triage_failed).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(':balconf:');
    expect(cand.idempotencyKey).toContain(`:triage_failed:${periodYm}`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'triage_failed',
    });

    // 4. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.balance_confirmation.disputed_unhandled',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          partyName: 'SPOOFED_PARTY',
          disputeNote: 'SPOOFED_DISPUTE_NOTE',
          disputedTotalCount: 999,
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
          responderName: 'SPOOFED_RESPONDER',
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
    expect(Object.keys(facts)).not.toContain('balanceConfirmation.legalEntityId');
    expect(Object.keys(facts)).not.toContain('balanceConfirmation.runKey');
    expect(facts['balanceConfirmation.bucket']).toBe('triage_failed');
    expect(facts['balanceConfirmation.disputedTotalCount']).toBe(4);
    expect(facts['balanceConfirmation.direction131Count']).toBe(2);
    expect(facts['balanceConfirmation.direction331Count']).toBe(2);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      c0.runKey,
      'Secret Customer Alpha',
      '0311112222',
      'Responder Alpha Secret',
      'Confidential dispute alpha',
      '123456789',
      'SPOOFED_PARTY',
      'SPOOFED_DISPUTE_NOTE',
      'SPOOFED_RESPONDER',
      '999',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Lỗi phân loại tranh chấp');
    expect(preflight.request.fallbackText).toContain('4 tổng chênh lệch');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    // zero mail, zero JE, zero mutation on balance_confirmation_request.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.balance_confirmation.disputed_unhandled',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:balconf:ai-off-fallback-${periodYm}`,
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
    expect(tasks[0]!.title).toContain('Lỗi phân loại tranh chấp');
    expect(tasks[0]!.description).toContain('không tự động gửi email');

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
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);

    // 6. Escalation: after triage_failed has run, next sweep returns disputed_unhandled_d8_plus.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:disputed_unhandled_d8_plus:${periodYm}`);

    // 7. Per-bucket condition evaluation matches disputed_unhandled_d4_7 behind triage_failed without burning dedup keys.
    const condOrg = (await createOrg(app, asUser(ownerA), 'BalConf Bucket Cond Org')).orgId;
    const condEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [condOrg],
        )
      ).rows[0]!.id,
    );
    const condParty = await seedParty(condOrg, 'Cond Partner', '0319001122');
    await seedBalanceConfirmationRequest({
      orgId: condOrg,
      legalEntityId: condEntity,
      partyId: condParty,
      direction: '131',
      status: 'disputed',
      triageStatus: 'failed',
      respondedAtSql: "pg_catalog.now() - interval '2 hours'",
      createdBy: ownerA,
    });
    await seedBalanceConfirmationRequest({
      orgId: condOrg,
      legalEntityId: condEntity,
      partyId: condParty,
      direction: '331',
      status: 'disputed',
      triageStatus: 'completed',
      respondedAtSql: `('${addIsoDays(todayIso, -5)}'::date::timestamp + interval '12 hours') AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      createdBy: ownerA,
    });
    const condInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'balance_confirmation_disputed_review',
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
              field: 'balanceConfirmation.bucket',
              op: 'eq',
              value: 'disputed_unhandled_d4_7',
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
      `:disputed_unhandled_d4_7:${periodYm}`,
    );

    // 8. Stale preferredBucket rejected on dispatch (never runs under mismatched bucket key).
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.balance_confirmation.disputed_unhandled',
        idempotencyKey: `sched:${condFlow.id}:balconf:stale-bucket-test`,
        rawPayload: {
          legalEntityId: condEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'disputed_unhandled_d8_plus',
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
        triggerEventType: 'finance.balance_confirmation.disputed_unhandled',
        idempotencyKey: `sched:${flow.id}:balconf:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'triage_failed',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty BalConf Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active BalConf Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    const manyParty = await seedParty(orgMany, 'Many Branch Partner', '0319990001');
    await seedBalanceConfirmationRequest({
      orgId: orgMany,
      legalEntityId: activeEntity,
      partyId: manyParty,
      direction: '131',
      status: 'disputed',
      triageStatus: 'pending',
      respondedAtSql: "pg_catalog.now() - interval '36 hours'",
      createdBy: ownerMany,
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'balance_confirmation_disputed_review', enable: false },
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
      bucket: 'triage_pending_stale',
    });
  });
});
