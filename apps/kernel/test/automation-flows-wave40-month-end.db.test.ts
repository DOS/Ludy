// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 40-5 (#13969):
//   - Scheduled trigger finance.month_end.approaching and zero-setup starter template finance_month_end_kickoff
//   - Empty-org #13707 no_data semantics (scheduler skips, dryRun reports no_data, direct dispatch stays honest)
//   - Open-period kickoff creates internal review task + link-only notice + aggregate readiness counts (AI-off fallback)
//   - Strictly zero raw account numbers/tax codes, zero auto-posting, zero auto-locking, zero tax filing
//   - Idempotency per (flow_id, legalEntityId, period, window), locked-period skip, and tenant/legal-entity isolation
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  evaluateMonthEndWindow,
  formatMonthEndWindowLabel,
  kernelCommands,
  kernelQueries,
  monthEndPeriodBounds,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
  type MonthEndWindowMatch,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowDryRunResult,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 40-5 finance.month_end.approaching (#13969)', () => {
  const dbName = `ludy_test_flows_w40_me_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';
  let targetWindow!: MonthEndWindowMatch;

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

  async function seedPortalList(opts: {
    orgId: string;
    legalEntityId: string;
    period: string;
    buyerTaxCode: string;
    createdBy: string;
  }): Promise<void> {
    const fileId = randomUUID();
    const listId = randomUUID();
    const sha256 = createHash('sha256').update(`${listId}:portal.xlsx`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'portal.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1024, 'upload', $5)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (
           org_id, id, legal_entity_id, period, direction, file_id, filename, status, created_by
         ) VALUES ($1, $2, $3, $4, 'purchase', $5, 'portal.xlsx', 'pending', $6)`,
        [opts.orgId, listId, opts.legalEntityId, opts.period, fileId, opts.createdBy],
      );
      await c.query(
        `UPDATE ludy_finance.portal_invoice_list
            SET status = 'done',
                row_count = 3,
                buyer_tax_code = $3,
                recorded_at = pg_catalog.now()
          WHERE org_id = $1 AND id = $2`,
        [opts.orgId, listId, opts.buyerTaxCode],
      );
      await c.query('COMMIT');
    });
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
      issuer: 'flows-w40-me',
      subject: randomUUID(),
      email: 'owner-a@w40-me.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w40-me',
      subject: randomUUID(),
      email: 'owner-b@w40-me.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Công ty A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Công ty B')).orgId;

    await admin(async (c) => {
      todayIso = (
        await c.query<{ d: string }>(
          `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS d`,
        )
      ).rows[0]!.d;
      const windows = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 });
      targetWindow = windows[0]!;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces #13707 no_data on empty org, fires idempotently for open period with AI-off fallback, isolates tenants/entities, and skips locked periods', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.month_end.approaching');

    // Install zero-setup starter template scoped to entityA1 and widen lead/grace offsets to 15 days
    // so the test is deterministic on every calendar day of the year.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'finance_month_end_kickoff', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(installed.triggerType).toBe('schedule');
    expect(installed.triggerEvent).toBe('finance.month_end.approaching');

    await app.execute(
      'kernel.flow.update',
      { flowId: installed.id, triggerConfig: { leadDays: 15, graceDaysAfter: 15 } },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');

    // 1. Empty-org #13707 no_data semantics: scheduler emits zero false-positive kickoff candidates.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    const emptyDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.month_end.approaching',
        legalEntityId: entityA1,
        limit: 10,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(emptyDryRun.samples).toHaveLength(1);
    expect(emptyDryRun.samples[0]?.summary.hasData).toBe(false);
    expect(emptyDryRun.samples[0]?.summary.status).toBe('no_data');
    expect(emptyDryRun.samples[0]?.summary.openItemsCount).toBe(0);

    // Direct dispatch on empty org reports honest no_data in deterministic fallback text.
    const noDataDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: {
          legalEntityId: entityA1,
          period: targetWindow.period,
          window: targetWindow.window,
        },
        idempotencyKey: `direct-nodata:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(noDataDispatch.status).toBe('succeeded');
    expect(noDataDispatch.proposalsEnqueued).toEqual([]);
    await admin(async (c) => {
      const taskRow = await c.query<{ description: string }>(
        `SELECT description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [orgA],
      );
      expect(taskRow.rows[0]?.description).toContain('chưa có dữ liệu');
    });

    // 2. Seed real activity in entityA1, plus separate activity in entityA2 and orgB (for isolation).
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, counterparty_account
         ) VALUES ($1, $2, '1121', $3, 1, $4, 'Chuyen khoan khach hang', '1500000.0000', '999988887777')`,
        [orgA, entityA1, randomUUID(), targetWindow.monthFrom],
      );
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, counterparty_account
         ) VALUES ($1, $2, '1121', $3, 1, $4, 'Entity A2 line', '2500000.0000', '111122223333')`,
        [orgA, entityA2, randomUUID(), targetWindow.monthFrom],
      );
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, counterparty_account
         ) VALUES ($1, $2, '1121', $3, 1, $4, 'Org B line', '3500000.0000', '444455556666')`,
        [orgB, entityB1, randomUUID(), targetWindow.monthFrom],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (
           org_id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors
         ) VALUES ($1, $2, 'finance.voucher', 'finance.voucher.record', 'pending', 'Pending test voucher', $3::jsonb, ARRAY[$4::uuid], '[]'::jsonb)`,
        [orgA, entityA1, JSON.stringify({ date: targetWindow.monthFrom }), ownerA],
      );
    });
    await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA1,
      period: targetWindow.period,
      buyerTaxCode: '0109998887',
      createdBy: ownerA,
    });

    // Entity-scoped sweep sees ONLY entityA1.
    const openSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    const matching = openSweep.candidates.filter(
      (c) => c.rawPayload.period === targetWindow.period && c.rawPayload.window === targetWindow.window,
    );
    expect(matching).toHaveLength(1);
    const cand = matching[0]!;
    expect(cand.rawPayload.legalEntityId).toBe(entityA1);
    expect(openSweep.candidates.every((c) => c.rawPayload.legalEntityId === entityA1)).toBe(true);

    // Org B sees zero candidates from org A flow.
    const orgBSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgB, actor: asSystem },
    );
    expect(orgBSweep.candidates).toEqual([]);

    // Dispatch with AI off: creates review task + link-only notice, exact counts, zero PII/secrets, zero auto-posting/locking.
    const dispatched = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: cand.rawPayload,
        idempotencyKey: cand.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatched.status).toBe('succeeded');
    expect(dispatched.proposalsEnqueued).toEqual([]);

    await admin(async (c) => {
      const taskRows = await c.query<{ title: string; description: string }>(
        `SELECT title, description FROM ludy_kernel.task
         WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [orgA],
      );
      const task = taskRows.rows[0]!;
      expect(task.title).toContain(targetWindow.period);
      expect(task.title).not.toContain('(d7)');
      expect(task.title).not.toContain('(d3)');
      expect(task.description).toContain('cần rà soát');
      expect(task.description).toContain('1 đề xuất tài chính chờ duyệt');
      expect(task.description).toContain('1 dòng sao kê chưa hạch toán');
      expect(task.description).toContain('1 bảng kê cổng thuế đã ghi nhận');
      expect(task.description).toContain('khóa kho mở: không');
      expect(task.description).toContain('tổng mục mở: 2');
      expect(task.description).not.toContain('needs_review');
      expect(task.description).not.toContain('khóa kho mở: false');
      expect(task.description).not.toContain('999988887777');
      expect(task.description).not.toContain('111122223333');
      expect(task.description).not.toContain('444455556666');
      expect(task.description).not.toContain('0109998887');

      const notifRows = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.notification
         WHERE org_id = $1 AND kind = 'kernel.flow_notice' ORDER BY created_at DESC LIMIT 1`,
        [orgA],
      );
      expect(Object.keys(notifRows.rows[0]?.detail ?? {}).sort()).toEqual(['flowId', 'runId']);

      const jeCount = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgA],
      );
      expect(Number(jeCount.rows[0]?.n)).toBe(0);

      const lockCount = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ludy_finance.period_lock WHERE org_id = $1 AND locked_through IS NOT NULL`,
        [orgA],
      );
      expect(Number(lockCount.rows[0]?.n)).toBe(0);
    });

    // 3. Subsequent window of the same (flow_id, entityA1, period): sends link-only notice WITHOUT creating a duplicate task.
    const nextWindow = targetWindow.window === 'd0' ? 'post_end' : 'd0';
    const compactA1 = entityA1.replace(/-/g, '').toLowerCase();
    const secondWindowKey = `sched:${flow.id}:me:${compactA1}:${targetWindow.period}:${nextWindow}`;
    let taskCountBeforeSecond = 0;
    let notifCountBeforeSecond = 0;
    await admin(async (c) => {
      taskCountBeforeSecond = Number(
        (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [orgA]))
          .rows[0]!.n,
      );
      notifCountBeforeSecond = Number(
        (
          await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
            [orgA],
          )
        ).rows[0]!.n,
      );
    });
    const secondWindowDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: {
          legalEntityId: entityA1,
          period: targetWindow.period,
          window: nextWindow,
        },
        idempotencyKey: secondWindowKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(secondWindowDispatch.status).toBe('succeeded');
    await admin(async (c) => {
      const taskCountAfter = Number(
        (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [orgA]))
          .rows[0]!.n,
      );
      const notifCountAfter = Number(
        (
          await c.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
            [orgA],
          )
        ).rows[0]!.n,
      );
      expect(taskCountAfter).toBe(taskCountBeforeSecond);
      expect(notifCountAfter).toBeGreaterThan(notifCountBeforeSecond);
    });

    // Dry-run of the saved flow accurately reports isFirstWindowForPeriod = false after the kickoff task succeeded.
    const postTaskDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const postSample = postTaskDryRun.samples.find((s) => s.summary.period === targetWindow.period);
    expect(postSample).toBeDefined();
    expect(postSample!.summary.isFirstWindowForPeriod).toBe(false);

    // 4. Idempotency: re-running sweep returns no duplicate for (flow_id, entityA1, period, window).
    const repeatSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(
      repeatSweep.candidates.filter(
        (c) => c.rawPayload.period === targetWindow.period && c.rawPayload.window === targetWindow.window,
      ),
    ).toHaveLength(0);

    const dupDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: cand.rawPayload,
        idempotencyKey: cand.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dupDispatch.deduplicated).toBe(true);

    // 5. Locked-period skip: lock entityA1 through targetWindow.monthEndDate -> skipped by scheduler & blocked on direct dispatch.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, legal_entity_id)
         DO UPDATE SET locked_from = EXCLUDED.locked_from, locked_through = EXCLUDED.locked_through`,
        [orgA, entityA1, targetWindow.monthFrom, targetWindow.monthEndDate],
      );
    });

    const lockedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(
      lockedSweep.candidates.filter(
        (c) => c.rawPayload.period === targetWindow.period && c.rawPayload.window === targetWindow.window,
      ),
    ).toHaveLength(0);

    const lockedDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: {
          legalEntityId: entityA1,
          period: targetWindow.period,
          window: targetWindow.window,
        },
        idempotencyKey: `direct-locked:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(lockedDispatch.status).toBe('blocked');
    expect(lockedDispatch.reasonCode).toBe('PERIOD_LOCKED');

    const lockedDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.month_end.approaching',
        legalEntityId: entityA1,
        limit: 10,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(
      lockedDryRun.samples.filter((s) => s.summary.period === targetWindow.period),
    ).toHaveLength(0);

    // 6. Stock close parity: before month end stockCloseOpen is false (ready); after month end it is true (needs_review).
    await app.execute('kernel.flow.archive', { flowId: flow.id }, { orgId: orgA, actor: asUser(ownerA) });
    const currentMonth = todayIso.slice(0, 7);
    const curYear = Number(currentMonth.slice(0, 4));
    const curMon = Number(currentMonth.slice(5, 7));
    const prevDate = new Date(Date.UTC(curYear, curMon - 2, 1));
    const prevMonth = `${prevDate.getUTCFullYear()}-${String(prevDate.getUTCMonth() + 1).padStart(2, '0')}`;
    const entityA3 = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh A3 Kho', 'branch', $3)`,
        [orgA, entityA3, ownerA],
      );
      const itemId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account)
           VALUES ($1, $2, 'SKU-ME', 'Month End Item', 'pcs', '156') RETURNING id`,
          [orgA, entityA3],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
         VALUES ($1, $2, $3, $4, 5, 'manual')`,
        [orgA, entityA3, itemId, `${currentMonth}-01`],
      );
    });
    const stockFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'finance_month_end_kickoff', enable: true, legalEntityId: entityA3 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const beforeEndDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: stockFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: { legalEntityId: entityA3, period: currentMonth, window: 'd3' },
        idempotencyKey: `direct-stock-before:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(beforeEndDispatch.status).toBe('succeeded');
    await admin(async (c) => {
      const desc = (
        await c.query<{ description: string }>(
          `SELECT description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [orgA],
        )
      ).rows[0]!.description;
      expect(desc).toContain('trạng thái: sẵn sàng');
      expect(desc).toContain('khóa kho mở: không');
      expect(desc).toContain('tổng mục mở: 0');
    });

    await admin(async (c) => {
      const itemId = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_finance.stock_item WHERE org_id = $1 AND legal_entity_id = $2 LIMIT 1`,
          [orgA, entityA3],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
         VALUES ($1, $2, $3, $4, 3, 'manual')`,
        [orgA, entityA3, itemId, `${prevMonth}-01`],
      );
    });
    const afterEndDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: stockFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: { legalEntityId: entityA3, period: prevMonth, window: 'post_end' },
        idempotencyKey: `direct-stock-after:${randomUUID()}`,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterEndDispatch.status).toBe('succeeded');
    await admin(async (c) => {
      const desc = (
        await c.query<{ description: string }>(
          `SELECT description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [orgA],
        )
      ).rows[0]!.description;
      expect(desc).toContain('trạng thái: cần rà soát');
      expect(desc).toContain('khóa kho mở: có');
      expect(desc).toContain('tổng mục mở: 1');
    });

    // 7. Partial/refused prior window does NOT suppress task creation in a later window, and
    // deferred AI execution (deferAiSteps: true -> ai_preflight -> record_ai_step -> resume) succeeds cleanly.
    await app.execute('kernel.flow.archive', { flowId: stockFlow.id }, { orgId: orgA, actor: asUser(ownerA) });
    const entityA4 = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh A4 Deferred', 'branch', $3)`,
        [orgA, entityA4, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, counterparty_account
         ) VALUES ($1, $2, '1121', $3, 1, $4, 'Deferred AI test line', '800000.0000', '555566667777')`,
        [orgA, entityA4, randomUUID(), `${currentMonth}-01`],
      );
    });
    const deferredFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'finance_month_end_kickoff', enable: true, legalEntityId: entityA4 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const compactA4 = entityA4.replace(/-/g, '').toLowerCase();
    const refusedRunId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_run (
           org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
           idempotency_key, causation_root_event_id, acting_user_id, next_step_index,
           status, reason_code, finished_at
         ) VALUES (
           $1, $2, $3, 1, $4, 'finance.month_end.approaching',
           $5, $4, $6, 1, 'partial', 'POSITION_ARCHIVED', pg_catalog.now()
         )`,
        [
          orgA,
          refusedRunId,
          deferredFlow.id,
          randomUUID(),
          `sched:${deferredFlow.id}:me:${compactA4}:${currentMonth}:d7`,
          ownerA,
        ],
      );
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow_step_run (
           org_id, run_id, step_index, step_id, step_kind, action_type, risk_tier,
           execution_mode, status, step_idempotency_key, error_code, finished_at
         ) VALUES (
           $1, $2, 1, 'create_close_task', 'action', 'kernel.flow.create_task', 'R1',
           'auto_executed', 'refused', $3, 'POSITION_ARCHIVED', pg_catalog.now()
         )`,
        [orgA, refusedRunId, `step:${refusedRunId}:1`],
      );
    });

    let tasksBeforeDeferred = 0;
    await admin(async (c) => {
      tasksBeforeDeferred = Number(
        (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [orgA]))
          .rows[0]!.n,
      );
    });
    const deferredKey = `sched:${deferredFlow.id}:me:${compactA4}:${currentMonth}:d3`;
    const deferredEventId = randomUUID();
    const deferredPayload = { legalEntityId: entityA4, period: currentMonth, window: 'd3' };
    const parked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: deferredFlow.id,
        triggerEventId: deferredEventId,
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: deferredPayload,
        idempotencyKey: deferredKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(parked.status).toBe('waiting_ai');
    expect(parked.pendingAiStep).toBeDefined();

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: null,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId: orgA,
        flowId: deferredFlow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId: deferredEventId,
        triggerEventType: 'finance.month_end.approaching',
        rawPayload: deferredPayload,
      },
    );
    expect(aiRes.resume).toBe(true);
    expect(aiRes.dispatchJob).toBeDefined();

    const resumed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: aiRes.dispatchJob!.flowId,
        triggerEventId: aiRes.dispatchJob!.triggerEventId,
        triggerEventType: aiRes.dispatchJob!.triggerEventType,
        rawPayload: aiRes.dispatchJob!.rawPayload,
        idempotencyKey: aiRes.dispatchJob!.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(resumed.status).toBe('succeeded');
    await admin(async (c) => {
      const tasksAfterDeferred = Number(
        (await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1`, [orgA]))
          .rows[0]!.n,
      );
      expect(tasksAfterDeferred).toBe(tasksBeforeDeferred + 1);
      const latestTask = (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [orgA],
        )
      ).rows[0]!;
      const expectedCurrentLabel = formatMonthEndWindowLabel(
        monthEndPeriodBounds(currentMonth, todayIso)!.daysUntilEnd,
        'vi',
      );
      expect(latestTask.title).toContain(expectedCurrentLabel);
      expect(latestTask.description).toContain('cần rà soát');
      expect(latestTask.description).toContain('khóa kho mở: không');
      expect(latestTask.description).not.toContain('555566667777');
    });
  });

  it('paginates legal entities past index 50 and applies draft triggerConfig in dry_run (#14178)', async () => {
    const pagedOrg = (await createOrg(app, asUser(ownerA), 'Month End Paged Org')).orgId;
    const extraEntityIds: string[] = [];
    for (let i = 0; i < 51; i += 1) {
      extraEntityIds.push(randomUUID());
    }
    extraEntityIds.sort();
    const lastEntityId = extraEntityIds[extraEntityIds.length - 1]!;

    await admin(async (c) => {
      for (let i = 0; i < extraEntityIds.length; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, $3, 'branch', $4)`,
          [pagedOrg, extraEntityIds[i]!, `Branch ${String(i + 1).padStart(2, '0')}`, ownerA],
        );
      }
      // Seed open finance data ONLY on the 52nd legal entity (ordered last by is_default DESC, id ASC).
      await c.query(
        `INSERT INTO ludy_finance.bank_line (
           org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, created_by
         ) VALUES ($1, $2, '1121', $3, 1, $4::date, 'Entity 52 activity', 1000000, $5)`,
        [pagedOrg, lastEntityId, randomUUID(), `${targetWindow.monthFrom}`, ownerA],
      );
    });

    const pagedFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'finance_month_end_kickoff', enable: false },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      { flowId: pagedFlow.id, triggerConfig: { leadDays: 15, graceDaysAfter: 15 } },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    await app.execute('kernel.flow.enable', { flowId: pagedFlow.id }, { orgId: pagedOrg, actor: asUser(ownerA) });

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: pagedFlow.id, limit: 5 },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(sweep.candidates.some((c) => c.rawPayload.legalEntityId === lastEntityId)).toBe(true);

    // Draft triggerConfig override in kernel.flow.dry_run reflects unsaved triggerConfig edits.
    const narrowDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        flowId: pagedFlow.id,
        triggerConfig: { leadDays: 0, graceDaysAfter: 0 },
        legalEntityId: lastEntityId,
        limit: 5,
      },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    const wideDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.month_end.approaching',
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        legalEntityId: lastEntityId,
        limit: 5,
      },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    expect(wideDryRun.samples.length).toBeGreaterThanOrEqual(1);
    if (todayIso !== targetWindow.monthEndDate) {
      expect(narrowDryRun.samples).toHaveLength(0);
    }
  });
});
