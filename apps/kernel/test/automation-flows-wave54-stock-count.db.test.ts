// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 54-1 (#14483):
//   - Scheduled trigger finance.stock_count.draft_overdue and starter template
//     stock_count_draft_overdue_review (53 -> 54 templates)
//   - Reuses ludy_finance.stock_count and existing index
//     stock_count_date_idx (org_id, legal_entity_id, count_date DESC) via
//     read-only finance.flow.stock_count_draft_overdue_eval query
//   - Age buckets: overdue_30d (>=30d) -> overdue_14d (14-29d) -> overdue_7d (7-13d) ->
//     prior_month_draft (<7d and prior calendar month blocking month-end stock close)
//   - Also reports priorMonthTotalCount and closedMonthDraftCount (stock_period closed)
//   - Excludes fresh current-month drafts (<7d), cancelled drafts, and confirmed counts
//   - Zero nested R0 audit_event writes from finance.flow.stock_count_draft_overdue_eval (#14104)
//   - Strictly emits non-PII aggregate counts by age bucket only: zero notes, amounts,
//     loss_norm_percent, item names, or row/warehouse/voucher/user UUIDs in eval or ai_preflight
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Rejects stale preferredBucket on dispatch and caps spoofed future asOfDate to dbToday
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero
//     confirm/cancel/JE mutations and fallbackTainted parity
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
  compactStockCountDraftOverdueRunKey,
  financeCommands,
  financeQueries,
  type FlowStockCountDraftOverdueCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 54-1 finance.stock_count.draft_overdue (#14483)', () => {
  const dbName = `ludy_test_flows_w54_stockcnt_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let orgOff = '';
  let orgPrior = '';
  let orgXY = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let ownerOff = '';
  let ownerPrior = '';
  let ownerXY = '';
  let entityA1 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let entityPrior1 = '';
  let entityXY1 = '';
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

  async function seedStockCount(opts: {
    orgId: string;
    legalEntityId: string;
    countDateSql: string;
    status?: 'draft' | 'confirmed' | 'cancelled';
    note?: string | null;
    lossNormPercent?: string;
    createdBy?: string | null;
    createdAtSql?: string;
  }): Promise<{ id: string }> {
    const id = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.stock_count (
           org_id, id, legal_entity_id, count_date, status, note, loss_norm_percent, created_by, created_at
         ) VALUES (
           $1, $2, $3, (${opts.countDateSql})::date, 'draft', $4, $5, $6, ${opts.createdAtSql ?? 'pg_catalog.now()'}
         )`,
        [
          opts.orgId,
          id,
          opts.legalEntityId,
          opts.note ?? null,
          opts.lossNormPercent ?? '0',
          opts.createdBy ?? null,
        ],
      );
      if (opts.status === 'cancelled') {
        await c.query(
          `UPDATE ludy_finance.stock_count SET status = 'cancelled' WHERE org_id = $1 AND id = $2`,
          [opts.orgId, id],
        );
      } else if (opts.status === 'confirmed') {
        // Seed one stock_item + 0-qty stock_count_line (zero moves) so stock_count_matches_books
        // and stock_count_tied both return true, and keep confirmed_by = NULL for non-user admin ctx
        // to satisfy stock_count_guard (20270328240000).
        const itemId = randomUUID();
        const itemCode = `SC-${id.slice(0, 8).toUpperCase()}`;
        await c.query(
          `INSERT INTO ludy_finance.stock_item (
             org_id, id, legal_entity_id, code, name, unit, stock_account
           ) VALUES ($1, $2, $3, $4, 'Confirmed Count Test Item', 'pcs', '156')`,
          [opts.orgId, itemId, opts.legalEntityId, itemCode],
        );
        await c.query(
          `INSERT INTO ludy_finance.stock_count_line (
             org_id, legal_entity_id, count_id, item_id, counted_quantity
           ) VALUES ($1, $2, $3, $4, 0)`,
          [opts.orgId, opts.legalEntityId, id, itemId],
        );
        await c.query(
          `UPDATE ludy_finance.stock_count
           SET status = 'confirmed', confirmed_at = pg_catalog.now(), confirmed_by = NULL
           WHERE org_id = $1 AND id = $2`,
          [opts.orgId, id],
        );
      }
    });
    return { id };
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
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-many@example.com',
      name: 'Owner Many',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-off@example.com',
      name: 'Owner Off',
    });
    ownerPrior = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-prior@example.com',
      name: 'Owner Prior',
    });
    ownerXY = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w54-stockcnt-test',
      subject: randomUUID(),
      email: 'stockcnt-owner-xy@example.com',
      name: 'Owner XY',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Stock Count Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Stock Count Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Stock Count Many Entities Org')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'Stock Count Finance Off Org')).orgId;
    orgPrior = (await createOrg(app, asUser(ownerPrior), 'Stock Count Prior Month Org')).orgId;
    orgXY = (await createOrg(app, asUser(ownerXY), 'Stock Count XY Entry Org')).orgId;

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
      entityPrior1 = await getDefaultEntity(orgPrior);
      entityXY1 = await getDefaultEntity(orgXY);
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

  it('registers finance.stock_count.draft_overdue, classifies age + prior-month + closed-month buckets, excludes fresh/cancelled/confirmed rows, writes zero nested R0 audit rows, drops all PII, falls back safely with AI off, and paginates past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.stock_count.draft_overdue');

    // Non-system actor is refused on system-only eval query.
    await expect(
      app.query<FlowStockCountDraftOverdueCandidate[]>(
        'finance.flow.stock_count_draft_overdue_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org legalEntityId throws LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowStockCountDraftOverdueCandidate[]>(
        'finance.flow.stock_count_draft_overdue_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Empty org returns [].
    const emptyEval = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEval).toEqual([]);

    // 1. Seed mixed stock counts in orgA:
    //    - 1 draft aged 35 days (overdue_30d, also in a prior closed month)
    //    - 1 draft aged 20 days (overdue_14d)
    //    - 1 draft aged 10 days (overdue_7d)
    //    - 1 fresh draft aged 0 days (today -> excluded)
    //    - 1 cancelled draft aged 40 days (excluded)
    //    - 1 confirmed empty count aged 45 days (excluded)
    const secretNote = 'SECRET-STOCK-COUNT-NOTE-987654';
    const r30 = await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 35)`,
      note: secretNote,
      lossNormPercent: '2.50',
      createdBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '2 hours'`,
    });
    const r14 = await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 20)`,
      note: 'SECRET-14D-NOTE',
      lossNormPercent: '1.25',
      createdBy: ownerA,
    });
    const r7 = await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 10)`,
      note: 'SECRET-7D-NOTE',
      createdBy: ownerA,
    });
    // Fresh draft today -> excluded.
    await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `'${todayIso}'::date`,
      note: 'FRESH-DRAFT-EXCLUDED',
      createdBy: ownerA,
    });
    // Cancelled old draft -> excluded.
    await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 40)`,
      status: 'cancelled',
      note: 'CANCELLED-EXCLUDED',
      createdBy: ownerA,
    });
    // Confirmed matching count -> excluded.
    await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 45)`,
      status: 'confirmed',
      note: 'CONFIRMED-EXCLUDED',
      createdBy: ownerA,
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
    const evalRows = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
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
    expect(c0.bucket).toBe('overdue_30d');
    expect(c0.matchingBuckets).toEqual(['overdue_30d', 'overdue_14d', 'overdue_7d']);
    expect(c0.attentionTotalCount).toBe(3);
    expect(c0.overdue30dCount).toBe(1);
    expect(c0.overdue14dCount).toBe(1);
    expect(c0.overdue7dCount).toBe(1);
    expect(c0.priorMonthDraftCount).toBe(0);
    expect(c0.closedMonthDraftCount).toBe(0);
    expect(c0.maxDaysOld).toBe(35);
    expect(c0.runKey.length).toBeLessThanOrEqual(71);

    const evalJson = JSON.stringify(c0);
    for (const secret of [
      r30.id,
      r14.id,
      r7.id,
      ownerA,
      secretNote,
      'SECRET-14D-NOTE',
      'SECRET-7D-NOTE',
      '2.50',
      '1.25',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // Editing a draft's note must NOT change the runKey fingerprint.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.stock_count SET note = 'EDITED-NOTE-SAME-FINGERPRINT' WHERE org_id = $1 AND id = $2`,
        [orgA, r30.id],
      );
    });
    const evalAfterNoteEdit = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterNoteEdit[0]?.runKey).toBe(c0.runKey);

    // Adding a brand-new overdue draft in overdue_30d (before closing its month so
    // stock_count_guard never raises STOCK_COUNT_CLOSED) rotates the fingerprint immediately.
    const r30Second = await seedStockCount({
      orgId: orgA,
      legalEntityId: entityA1,
      countDateSql: `('${todayIso}'::date - 33)`,
      note: 'SECOND-30D-DRAFT',
      createdBy: ownerA,
      createdAtSql: `pg_catalog.now() - interval '10 minutes'`,
    });

    // Close the stock period of the 35-day-old draft's month (always <= last month, 0 moves).
    const r30MonthStart = await admin(async (c) => {
      const mRes = await c.query<{ m: string; closed_ok: boolean }>(
        `SELECT
           pg_catalog.to_char(pg_catalog.date_trunc('month', '${todayIso}'::date - 35)::date, 'YYYY-MM-DD') AS m,
           (pg_catalog.date_trunc('month', '${todayIso}'::date - 35)::date + interval '1 month' <= '${todayIso}'::date) AS closed_ok`,
      );
      const row = mRes.rows[0]!;
      if (row.closed_ok) {
        await c.query(
          `INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost, closed_by)
           VALUES ($1, $2, $3::date, 0, $4)`,
          [orgA, entityA1, row.m, ownerA],
        );
      }
      return row;
    });
    expect(r30MonthStart.closed_ok).toBe(true);

    const evalAfterNewDraft = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterNewDraft[0]?.overdue30dCount).toBe(2);
    expect(evalAfterNewDraft[0]?.closedMonthDraftCount).toBeGreaterThanOrEqual(1);
    expect(evalAfterNewDraft[0]?.runKey).not.toBe(c0.runKey);
    expect(JSON.stringify(evalAfterNewDraft[0])).not.toContain(r30Second.id);

    // 2. Spoofed future asOfDate and period are capped to databaseToday (cannot flag fresh draft early).
    const futureEval = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityA1, asOfDate: '2099-12-31', period: '2099-12' },
      { orgId: orgA, actor: asSystem },
    );
    expect(futureEval[0]?.asOfDate).toBe(todayIso);
    expect(futureEval[0]?.period).toBe(periodYm);
    expect(futureEval[0]?.attentionTotalCount).toBe(4);

    // 3. Calendar-independent prior_month_draft bucket test in orgPrior:
    //    pmAsOf = 3rd day of previous calendar month (always < dbToday on any day of year).
    //    pmDraftDate = pmAsOf - 3 days (last day of month before that -> prior month & 3d < 7d old!).
    const pmDates = await admin(async (c) => {
      const r = await c.query<{ pm_as_of: string; pm_draft: string; pm_fresh: string }>(
        `SELECT
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 2, 'YYYY-MM-DD') AS pm_as_of,
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date - 1, 'YYYY-MM-DD') AS pm_draft,
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 1, 'YYYY-MM-DD') AS pm_fresh`,
      );
      return r.rows[0]!;
    });
    await seedStockCount({
      orgId: orgPrior,
      legalEntityId: entityPrior1,
      countDateSql: `'${pmDates.pm_draft}'::date`,
      note: 'PRIOR-MONTH-BLOCKING-DRAFT',
      createdBy: ownerPrior,
    });
    await seedStockCount({
      orgId: orgPrior,
      legalEntityId: entityPrior1,
      countDateSql: `'${pmDates.pm_fresh}'::date`,
      note: 'SAME-MONTH-FRESH-EXCLUDED',
      createdBy: ownerPrior,
    });
    const priorEval = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityPrior1, asOfDate: pmDates.pm_as_of },
      { orgId: orgPrior, actor: asSystem },
    );
    expect(priorEval).toHaveLength(1);
    expect(priorEval[0]!.bucket).toBe('prior_month_draft');
    expect(priorEval[0]!.priorMonthDraftCount).toBe(1);
    expect(priorEval[0]!.priorMonthTotalCount).toBe(1);
    expect(priorEval[0]!.attentionTotalCount).toBe(1);
    expect(priorEval[0]!.maxDaysOld).toBe(3);

    // 3b. Late-entered X vs later-aging Y in overdue_7d (calendar-independent, same month):
    //     base = 1st of previous completed month (all dates stay within days 1..10 of that month).
    //     X: count_date = base + 0d, created_at = base + 3d (enters overdue_7d at base + 7d)
    //     Y: count_date = base + 2d, created_at = base + 2d (enters overdue_7d at base + 9d)
    //     Even though X has newer created_at, evaluating at base + 9d MUST rotate overdue_7d runKey!
    const xyDates = await admin(async (c) => {
      const r = await c.query<{
        x_date: string;
        x_created: string;
        y_date: string;
        y_created: string;
        as_of_7: string;
        as_of_9: string;
      }>(
        `SELECT
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date, 'YYYY-MM-DD') AS x_date,
           pg_catalog.to_char((((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 3)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS x_created,
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 2, 'YYYY-MM-DD') AS y_date,
           pg_catalog.to_char((((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 2)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS y_created,
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 7, 'YYYY-MM-DD') AS as_of_7,
           pg_catalog.to_char((pg_catalog.date_trunc('month', '${todayIso}'::date) - interval '1 month')::date + 9, 'YYYY-MM-DD') AS as_of_9`,
      );
      return r.rows[0]!;
    });
    await seedStockCount({
      orgId: orgXY,
      legalEntityId: entityXY1,
      countDateSql: `'${xyDates.x_date}'::date`,
      createdAtSql: `'${xyDates.x_created}'::timestamptz`,
      note: 'XY-LATE-ENTERED-X',
      createdBy: ownerXY,
    });
    await seedStockCount({
      orgId: orgXY,
      legalEntityId: entityXY1,
      countDateSql: `'${xyDates.y_date}'::date`,
      createdAtSql: `'${xyDates.y_created}'::timestamptz`,
      note: 'XY-LATER-AGING-Y',
      createdBy: ownerXY,
    });
    const xyDay7 = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityXY1, asOfDate: xyDates.as_of_7 },
      { orgId: orgXY, actor: asSystem },
    );
    const xyDay9 = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityXY1, asOfDate: xyDates.as_of_9 },
      { orgId: orgXY, actor: asSystem },
    );
    expect(xyDay7[0]?.bucket).toBe('overdue_7d');
    expect(xyDay7[0]?.overdue7dCount).toBe(1);
    expect(xyDay9[0]?.bucket).toBe('overdue_7d');
    expect(xyDay9[0]?.overdue7dCount).toBe(2);
    expect(xyDay9[0]?.runKey).not.toBe(xyDay7[0]?.runKey);

    // 4. Install zero-setup stock_count_draft_overdue_review template and enable it.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'stock_count_draft_overdue_review',
        name: 'Stock count overdue review test',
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
    expect(cand.idempotencyKey).toContain(':stockcnt:');
    expect(cand.idempotencyKey).toContain(`:overdue_30d:${periodYm}:`);
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'overdue_30d',
    });

    // 5. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.stock_count.draft_overdue',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          note: 'SPOOFED-NOTE-123',
          amount: '999999999',
          itemName: 'SPOOFED-ITEM',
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
          note: 'SPOOFED-PREFLIGHT-NOTE',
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
    expect(Object.keys(facts)).not.toContain('stockCount.legalEntityId');
    expect(Object.keys(facts)).not.toContain('stockCount.runKey');
    expect(facts['stockCount.bucket']).toBe('overdue_30d');
    expect(facts['stockCount.attentionTotalCount']).toBe(4);
    expect(facts['stockCount.overdue30dCount']).toBe(2);
    expect(facts['stockCount.overdue14dCount']).toBe(1);
    expect(facts['stockCount.overdue7dCount']).toBe(1);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      ownerA,
      evalAfterNewDraft[0]!.runKey,
      r30.id,
      r30Second.id,
      r14.id,
      r7.id,
      'EDITED-NOTE-SAME-FINGERPRINT',
      'SECOND-30D-DRAFT',
      'SPOOFED-NOTE-123',
      'SPOOFED-PREFLIGHT-NOTE',
      'SPOOFED-ITEM',
      '999999999',
      '987654',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Quá hạn từ 30 ngày');
    expect(preflight.request.fallbackText).toContain('tổng 4 phiếu quá hạn');

    // 6. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task,
    //    link-only notice, zero confirm/cancel/JE mutations.
    const countsBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.stock_count WHERE org_id = $1 AND status = 'draft'`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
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
        triggerEventType: 'finance.stock_count.draft_overdue',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:stockcnt:ai-off-fallback-${periodYm}`,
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
    expect(tasks[0]!.title).toContain('Quá hạn từ 30 ngày');
    expect(tasks[0]!.description).toContain('không tự động xác nhận hay ghi nhận bút toán');

    const countsAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_finance.stock_count WHERE org_id = $1 AND status = 'draft'`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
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
    expect(countsAfter).toBe(countsBefore);
    expect(vouchersAfter).toBe(vouchersBefore);

    // 7. Reject stale preferredBucket on dispatch (prior_month_draft is not active in orgA).
    const staleBucketDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock_count.draft_overdue',
        idempotencyKey: `sched:${flow.id}:stockcnt:stale-bucket-test`,
        rawPayload: {
          legalEntityId: entityA1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'prior_month_draft',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(staleBucketDispatch.status).toBe('blocked');

    // 8. Per-bucket condition evaluation does not let higher-priority rejected bucket mask lower bucket.
    await app.execute(
      'kernel.flow.update',
      {
        flowId: flow.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'stockCount.bucket', op: 'eq', value: 'overdue_7d' }],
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
    expect(condSweep.candidates[0]!.rawPayload.bucket).toBe('overdue_7d');

    // 9. Cross-org dispatch is blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.stock_count.draft_overdue',
        idempotencyKey: `sched:${flow.id}:stockcnt:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'overdue_30d',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Cancelling the older overdue_30d draft keeps the newest-entrant runKey unchanged (zero re-alert).
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.stock_count SET status = 'cancelled' WHERE org_id = $1 AND id = $2`,
        [orgA, r30.id],
      );
    });
    const evalAfterCancelOlder = await worker.query<FlowStockCountDraftOverdueCandidate[]>(
      'finance.flow.stock_count_draft_overdue_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalAfterCancelOlder[0]?.overdue30dCount).toBe(1);
    expect(evalAfterCancelOlder[0]?.runKey).toBe(evalAfterNewDraft[0]!.runKey);

    // 11. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedStockCount({
      orgId: orgOff,
      legalEntityId: entityOff1,
      countDateSql: `('${todayIso}'::date - 15)`,
      createdBy: ownerOff,
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowStockCountDraftOverdueCandidate[]>(
        'finance.flow.stock_count_draft_overdue_eval',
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
            [orgMany, randomUUID(), `Empty Stock Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Stock Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedStockCount({
      orgId: orgMany,
      legalEntityId: activeEntity,
      countDateSql: `('${todayIso}'::date - 16)`,
      createdBy: ownerMany,
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'stock_count_draft_overdue_review', enable: false },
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
      bucket: 'overdue_14d',
    });

    // Helper produces deterministic run keys <= 71 chars.
    const sampleKey = compactStockCountDraftOverdueRunKey(
      activeEntity,
      'prior_month_draft',
      periodYm,
      'abcdef012345',
    );
    expect(sampleKey.length).toBeLessThanOrEqual(71);
  });
});
