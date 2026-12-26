// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Wave J2 #13109 (`feat(crm): Deterministic + AI Lead Scoring Rules and Hot-Lead Priority Queue`):
// - Zero-setup SME Vietnamese default rules and read-only live fallback before first recompute.
// - Multi-signal deterministic scoring across inbox replies, quotes, bookings, repeat paid orders, and email bounces.
// - Canonical merged-party (`duplicate_of`) signal rollup and merged-party exclusion from queue.
// - Paginated Hot Leads priority queue filtering (`tier`, `surgingOnly`, `search`, `limit`, `offset`).
// - Admin rule customization + reset-to-defaults with automatic recompute and `scoreDelta` tracking.
// - Follow-up task creation (`crm.lead_scoring.create_followup_task`) and nightly decay worker sweep (`sweepCrmLeadScoreDecay`).
// Security, RLS, RBAC, PDPL, AI kill-switch, worker-only definer, and `org_purge` invariants stay in `test/invariant/crm-lead-scoring.db.test.ts`.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  LeadScoreCreateFollowupTaskResult,
  LeadScorePartyGetResult,
  LeadScoreQueueListResult,
  LeadScoreRecomputeResult,
  LeadScoreRulesListResult,
  LeadScoreRulesResetResult,
  LeadScoreRulesSaveResult,
} from '@ludy/kernel-contract';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { sweepCrmLeadScoreDecay } from '../src/crm-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('CRM Lead Scoring Rules & Hot-Lead Priority Queue Product Flows (#13109)', () => {
  const dbName = `ludy_test_crm_lead_scoring_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool | undefined;
  let workerPool: pg.Pool | undefined;
  let db!: Db;
  let workerDb!: Db;
  let rt!: Runtime;
  let workerRt!: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);

    const wUrl = new URL(adminUrl);
    wUrl.username = 'ludy_worker';
    wUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: wUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN || !adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('scores leads out of the box, folds duplicate_of clusters, paginates queue, customizes rules, creates tasks, and runs decay sweep', async () => {
    const owner = await upsertIdentity(db, {
      issuer: 'crm-lead-scoring-13109',
      subject: `owner-${randomUUID()}`,
      email: `owner-${randomUUID().slice(0, 8)}@lead-scoring.test`,
      name: 'Owner Lead Scoring',
    });
    const { orgId } = await createOrg(rt, asUser(owner), 'Cua Hang Minh Anh');
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser(owner), orgId });

    // Seed 3 canonical parties + 1 duplicate party merged into hotParty, plus real CRM signals.
    const { hotPartyId, warmPartyId, coldPartyId, dupPartyId, dealId } = await admin(async (c) => {
      const hotP = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, 'Nguyen Bao An', 'person', 'baoan@example.test', '0901234567')
         RETURNING id`,
        [orgId],
      );
      const dupP = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, duplicate_of)
         VALUES ($1::uuid, 'Bao An Duplicate', 'person', 'baoan-dup@example.test', $2::uuid)
         RETURNING id`,
        [orgId, hotP.rows[0]!.id],
      );
      const warmP = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone)
         VALUES ($1::uuid, 'Tran Minh Khoi', 'person', 'minhkhoi@example.test', '0907654321')
         RETURNING id`,
        [orgId],
      );
      const coldP = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         VALUES ($1::uuid, 'Le Thu Ha', 'person', 'thuha@example.test')
         RETURNING id`,
        [orgId],
      );

      const stage = await c.query<{ id: string }>(
        `SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1::uuid AND kind = 'open' ORDER BY position ASC LIMIT 1`,
        [orgId],
      );
      const existingEntity = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      const entityId =
        existingEntity.rows[0]?.id ??
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
             VALUES ($1::uuid, 'Cua Hang Minh Anh', true, $2::uuid)
             RETURNING id`,
            [orgId, owner],
          )
        ).rows[0]!.id;

      const deal = await c.query<{ id: string }>(
        `INSERT INTO ludy_crm.deal (org_id, party_id, stage_id, title, amount, currency, sort_key, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'Goi Tu Van Q1', 25000000, 'VND', '00001', $4::uuid)
         RETURNING id`,
        [orgId, hotP.rows[0]!.id, stage.rows[0]!.id, owner],
      );
      const warmDeal = await c.query<{ id: string }>(
        `INSERT INTO ludy_crm.deal (org_id, party_id, stage_id, title, amount, currency, sort_key, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'Goi Tu Van Warm', 10000000, 'VND', '00002', $4::uuid)
         RETURNING id`,
        [orgId, warmP.rows[0]!.id, stage.rows[0]!.id, owner],
      );

      // Signal 1 (on hotParty): inbox_reply (+25) via channel_connection + conversation + inbound message
      const conn = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by)
         VALUES ($1::uuid, 'facebook', 'fb-page-lead-score', 'Shop Minh Anh', $2::uuid)
         RETURNING id`,
        [orgId, owner],
      );
      const conv = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.conversation (org_id, channel_connection_id, kind, external_thread_id, party_id, status, last_message_at)
         VALUES ($1::uuid, $2::uuid, 'direct', 'ext-conv-1', $3::uuid, 'new', now())
         RETURNING id`,
        [orgId, conn.rows[0]!.id, hotP.rows[0]!.id],
      );
      await c.query(
        `INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, received_at, author_kind, body)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'direct', 1, 'in', now(), now(), 'contact', 'Cho em xin bao gia chi tiet a')`,
        [orgId, conv.rows[0]!.id, conn.rows[0]!.id],
      );

      // Signal 2 (on hotParty): quote_requested (+30) + quote_viewed (+20) -> subtotal 75 (hot!)
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, number, status, valid_until, currency, subtotal, vat_amount, total, sent_at, first_viewed_at, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'BG-2026-001', 'sent', CURRENT_DATE + 14, 'VND', 25000000, 0, 25000000, now(), now(), $4::uuid)`,
        [orgId, deal.rows[0]!.id, hotP.rows[0]!.id, owner],
      );

      // Signal 3 (across hotParty + dupParty merged cluster): 2 paid confirmed orders -> repeat_paid_order (+25) rolls up into hotParty (100!)
      await c.query(
        `INSERT INTO ludy_crm.sales_order (org_id, party_id, issuer_entity_id, number, order_date, status, buyer_name, currency, subtotal, vat_amount, total, payment_status, confirmed_at, payment_paid_at, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'DH-2026-001', CURRENT_DATE, 'confirmed', 'Nguyen Bao An', 'VND', 5000000, 0, 5000000, 'paid', now(), now(), $4::uuid),
                ($1::uuid, $5::uuid, $3::uuid, 'DH-2026-002', CURRENT_DATE, 'confirmed', 'Bao An Duplicate', 'VND', 6000000, 0, 6000000, 'paid', now(), now(), $4::uuid)`,
        [orgId, hotP.rows[0]!.id, entityId, owner, dupP.rows[0]!.id],
      );

      // Signal 4 (on warmParty): booking_scheduled (+25) + quote_requested (+30) = 55 (warm)
      const evType = await c.query<{ id: string }>(
        `INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by)
         VALUES ($1::uuid, 'tu-van-30p', 'Tu van 30 phut', 30, $2::uuid, $2::uuid)
         RETURNING id`,
        [orgId, owner],
      );
      await c.query(
        `INSERT INTO ludy_crm.booking (org_id, event_type_id, party_id, starts_at, ends_at, status, visitor_name, email, time_zone, party_unverified)
         VALUES ($1::uuid, $2::uuid, $3::uuid, now() + interval '1 day', now() + interval '1 day 30 minutes', 'pending', 'Tran Minh Khoi', 'minhkhoi@example.test', 'Asia/Ho_Chi_Minh', false)`,
        [orgId, evType.rows[0]!.id, warmP.rows[0]!.id],
      );
      await c.query(
        `INSERT INTO ludy_crm.quote (org_id, deal_id, party_id, number, status, valid_until, currency, subtotal, vat_amount, total, sent_at, created_by)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'BG-2026-002', 'sent', CURRENT_DATE + 14, 'VND', 10000000, 0, 10000000, now(), $4::uuid)`,
        [orgId, warmDeal.rows[0]!.id, warmP.rows[0]!.id, owner],
      );

      // Signal 5 (on coldParty): email_bounced (-25 -> clamped to 0, cold)
      await c.query(
        `INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason)
         VALUES ($1::uuid, ludy_kernel.mail_address_hash('thuha@example.test'), 'all', 'hard_bounce')`,
        [orgId],
      );

      return {
        hotPartyId: hotP.rows[0]!.id,
        warmPartyId: warmP.rows[0]!.id,
        coldPartyId: coldP.rows[0]!.id,
        dupPartyId: dupP.rows[0]!.id,
        dealId: deal.rows[0]!.id,
      };
    });

    // 1. Default rules out of the box (zero manual setup)
    const rulesRes = await rt.query<LeadScoreRulesListResult>(
      'crm.lead_scoring.rules.list',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(rulesRes.customized).toBe(false);
    expect(rulesRes.rules).toHaveLength(9);

    // 2. Zero-setup live fallback BEFORE any recompute snapshot exists
    const liveQueue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      { limit: 10, offset: 0 },
      { actor: asUser(owner), orgId },
    );
    expect(liveQueue.counts).toEqual({ all: 3, hot: 1, warm: 1, cold: 1, surging: 2 });
    expect(liveQueue.items.map((i) => i.partyId)).toEqual([hotPartyId, warmPartyId, coldPartyId]);
    // Merged duplicate never appears separately; its paid order rolled into hotParty (25+30+20+25 = 100)
    expect(liveQueue.items.find((i) => i.partyId === dupPartyId)).toBeUndefined();
    expect(liveQueue.items[0]?.score).toBe(100);
    expect(liveQueue.items[0]?.tier).toBe('hot');
    expect(liveQueue.items[0]?.openDealCount).toBe(1);
    expect(liveQueue.items[0]?.latestDealTitle).toBe('Goi Tu Van Q1');
    expect(liveQueue.items[0]?.latestConversationId).toBeTruthy();
    expect(liveQueue.items[1]?.score).toBe(55);
    expect(liveQueue.items[1]?.tier).toBe('warm');
    expect(liveQueue.items[2]?.score).toBe(0);
    expect(liveQueue.items[2]?.tier).toBe('cold');

    // 3. Recompute materializes snapshots & computes scoreDelta
    const recomputed = await rt.execute<LeadScoreRecomputeResult>(
      'crm.lead_scoring.recompute',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(recomputed).toEqual({ recomputed: 3, hotCount: 1, warmCount: 1, coldCount: 1 });

    // Indexed queue pagination & filters
    const page1 = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      { limit: 2, offset: 0 },
      { actor: asUser(owner), orgId },
    );
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextOffset).toBe(2);

    const hotOnly = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      { tier: 'hot', surgingOnly: true },
      { actor: asUser(owner), orgId },
    );
    expect(hotOnly.items).toHaveLength(1);
    expect(hotOnly.items[0]?.partyId).toBe(hotPartyId);

    const searchRes = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      { search: 'minhkhoi' },
      { actor: asUser(owner), orgId },
    );
    expect(searchRes.items.map((i) => i.partyId)).toEqual([warmPartyId]);

    // Single party detail query
    const partyScore = await rt.query<LeadScorePartyGetResult>(
      'crm.lead_scoring.party.get',
      { partyId: hotPartyId },
      { actor: asUser(owner), orgId },
    );
    expect(partyScore.score).toBe(100);
    expect(partyScore.scoreDelta).toBe(100);
    expect(partyScore.topFactors.map((f) => f.signalType)).toContain('repeat_paid_order');

    // 4. Customize rules -> automatically recomputes and updates tiers/deltas
    const saved = await rt.execute<LeadScoreRulesSaveResult>(
      'crm.lead_scoring.rules.save',
      {
        rules: [
          { signalType: 'booking_scheduled', points: 50, decayDays: 14, active: true },
        ],
      },
      { actor: asUser(owner), orgId },
    );
    expect(saved.recomputed).toBe(3);
    const upgradedWarm = await rt.query<LeadScorePartyGetResult>(
      'crm.lead_scoring.party.get',
      { partyId: warmPartyId },
      { actor: asUser(owner), orgId },
    );
    // booking_scheduled (50) + quote_requested (30) = 80 -> promoted from warm (55) to hot (80, +25 delta)
    expect(upgradedWarm.score).toBe(80);
    expect(upgradedWarm.previousScore).toBe(55);
    expect(upgradedWarm.scoreDelta).toBe(25);
    expect(upgradedWarm.tier).toBe('hot');

    // Reset rules back to defaults
    const reset = await rt.execute<LeadScoreRulesResetResult>(
      'crm.lead_scoring.rules.reset',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(reset.recomputed).toBe(3);
    const restoredWarm = await rt.query<LeadScorePartyGetResult>(
      'crm.lead_scoring.party.get',
      { partyId: warmPartyId },
      { actor: asUser(owner), orgId },
    );
    expect(restoredWarm.score).toBe(55);
    expect(restoredWarm.tier).toBe('warm');

    // 5. Follow-up task creation via Runtime.execute()
    const taskRes = await rt.execute<LeadScoreCreateFollowupTaskResult>(
      'crm.lead_scoring.create_followup_task',
      {
        partyId: hotPartyId,
        dealId,
        title: 'Goi chot bao gia cho Nguyen Bao An',
        dueOn: '2026-12-28',
        notes: 'Khach vua xem bao gia va phan hoi inbox.',
      },
      { actor: asUser(owner), orgId },
    );
    expect(taskRes.partyId).toBe(hotPartyId);
    expect(taskRes.dealId).toBe(dealId);
    expect(taskRes.activityId).toBeTruthy();

    // 6. Partial snapshot safety: even if only 1 party has a snapshot, queue.list still includes all active parties
    await admin(async (c) => {
      await c.query(
        `DELETE FROM ludy_crm.lead_score_snapshot
         WHERE org_id = $1::uuid AND party_id <> $2::uuid`,
        [orgId, hotPartyId],
      );
    });
    const partialQueue = await rt.query<LeadScoreQueueListResult>(
      'crm.lead_scoring.queue.list',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(partialQueue.counts.all).toBe(3);
    expect(partialQueue.items.map((i) => i.partyId)).toEqual([hotPartyId, warmPartyId, coldPartyId]);

    // 7. Nightly decay worker sweep picks up orgs even if all snapshots decayed to 0
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_crm.lead_score_snapshot
         SET score = 0, previous_score = 0, score_delta = 0, tier = 'cold', computed_at = now() - interval '25 hours'
         WHERE org_id = $1::uuid`,
        [orgId],
      );
    });
    const sweep = await sweepCrmLeadScoreDecay({ runtime: workerRt, workerDb });
    expect(sweep.orgs).toBe(1);
    expect(sweep.recomputed).toBe(3);

    // 8. Rule changes (>250 contacts) invalidate all stale old-rule snapshots so reads never mix rule sets
    const overflowPartyIds = await admin(async (c) => {
      const inserted = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind, email)
         SELECT $1::uuid, 'Overflow Lead ' || gs::text, 'person', 'overflow-' || gs::text || '@example.test'
         FROM generate_series(1, 255) AS gs
         RETURNING id`,
        [orgId],
      );
      const ids = inserted.rows.map((r) => r.id);
      await c.query(
        `INSERT INTO ludy_crm.lead_score_snapshot (org_id, party_id, score, previous_score, score_delta, tier, top_factors, computed_at)
         SELECT $1::uuid, p_id, 99, 0, 99, 'hot', '[]'::jsonb, now()
         FROM unnest($2::uuid[]) AS p_id`,
        [orgId, ids],
      );
      return ids;
    });

    const saveAfterOverflow = await rt.execute<LeadScoreRulesSaveResult>(
      'crm.lead_scoring.rules.save',
      {
        rules: [{ signalType: 'quote_requested', points: 30, decayDays: 30, active: false }],
      },
      { actor: asUser(owner), orgId },
    );
    expect(saveAfterOverflow.recomputed).toBe(250);

    const staleCheckAfterSave = await admin(async (c) => {
      const counts = await c.query<{ total: string; stale99: string }>(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE score = 99)::text AS stale99
         FROM ludy_crm.lead_score_snapshot
         WHERE org_id = $1::uuid`,
        [orgId],
      );
      const unsnapshotted = await c.query<{ id: string }>(
        `SELECT p.id
         FROM ludy_kernel.party p
         LEFT JOIN ludy_crm.lead_score_snapshot s
           ON s.org_id = p.org_id AND s.party_id = p.id
         WHERE p.org_id = $1::uuid
           AND p.id = ANY($2::uuid[])
           AND s.party_id IS NULL
         LIMIT 1`,
        [orgId, overflowPartyIds],
      );
      return {
        total: Number(counts.rows[0]?.total ?? '0'),
        stale99: Number(counts.rows[0]?.stale99 ?? '0'),
        unsnapshottedId: unsnapshotted.rows[0]?.id ?? null,
      };
    });
    expect(staleCheckAfterSave.total).toBe(250);
    expect(staleCheckAfterSave.stale99).toBe(0);
    expect(staleCheckAfterSave.unsnapshottedId).toBeTruthy();

    // Reading an un-recomputed contact beyond the 250 cap derives live under new rules (0, not stale 99)
    const overflowPartyScore = await rt.query<LeadScorePartyGetResult>(
      'crm.lead_scoring.party.get',
      { partyId: staleCheckAfterSave.unsnapshottedId! },
      { actor: asUser(owner), orgId },
    );
    expect(overflowPartyScore.score).toBe(0);

    // Same invalidation guarantee on rules.reset: inject a stale score=99 snapshot and confirm it is cleared
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.lead_score_snapshot (org_id, party_id, score, previous_score, score_delta, tier, top_factors, computed_at)
         VALUES ($1::uuid, $2::uuid, 99, 0, 99, 'hot', '[]'::jsonb, now())
         ON CONFLICT (org_id, party_id) DO UPDATE SET score = 99, tier = 'hot'`,
        [orgId, staleCheckAfterSave.unsnapshottedId!],
      );
    });
    const resetAfterOverflow = await rt.execute<LeadScoreRulesResetResult>(
      'crm.lead_scoring.rules.reset',
      {},
      { actor: asUser(owner), orgId },
    );
    expect(resetAfterOverflow.recomputed).toBe(250);
    const staleAfterReset = await admin(async (c) => {
      const r = await c.query<{ total: string; stale99: string }>(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE score = 99)::text AS stale99
         FROM ludy_crm.lead_score_snapshot
         WHERE org_id = $1::uuid`,
        [orgId],
      );
      return {
        total: Number(r.rows[0]?.total ?? '0'),
        stale99: Number(r.rows[0]?.stale99 ?? '0'),
      };
    });
    expect(staleAfterReset).toEqual({ total: 250, stale99: 0 });
  });
});
