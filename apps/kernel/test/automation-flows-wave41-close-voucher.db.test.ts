// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows & Vy Routines Wave 41-5 (#14020):
//   - Vy routine starter monthly_finance_close_check (persistedStarterKind: 'custom', 0 migrations, cron 0 8 1 * *)
//   - Flow starter template voucher_recorded_high_value_review (exact decimal condition, 0 AI calls, link-only notice)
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
  type FlowDispatchResult,
  type VyRoutineDomainReadResult,
} from '@ludy/kernel';
import {
  VY_ROUTINE_STARTERS,
  validateRoutineSchedule,
  type FlowView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 41-5 monthly_finance_close_check & voucher_recorded_high_value_review (#14020)', () => {
  const dbName = `ludy_test_flows_w41_cv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedCashVoucher(opts: {
    orgId: string;
    legalEntityId: string;
    amount: string;
    description: string;
    personName: string;
    createdBy: string;
    voucherDate?: string;
  }): Promise<{ voucherId: string; journalEntryId: string }> {
    const voucherId = randomUUID();
    const journalEntryId = randomUUID();
    const voucherDate = opts.voucherDate ?? '2026-12-15';
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.cash_voucher (
             org_id, id, legal_entity_id, voucher_type, voucher_date, cash_account,
             person_name, description, amount, created_by
           ) VALUES ($1, $2, $3, 'cash_payment', $4, '1111', $5, $6, $7, $8)`,
          [
            opts.orgId,
            voucherId,
            opts.legalEntityId,
            voucherDate,
            opts.personName,
            opts.description,
            opts.amount,
            opts.createdBy,
          ],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2, $3, $4, 'finance.cash_voucher', $5, $6)`,
          [opts.orgId, journalEntryId, voucherDate, opts.description, voucherId, opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '6421', $3, '0'),
                  ($1, $2, 2, '1111', '0', $3)`,
          [opts.orgId, journalEntryId, opts.amount],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return { voucherId, journalEntryId };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const parsed = new URL(ADMIN!);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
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
      issuer: 'flows-w41-cv-test',
      subject: randomUUID(),
      email: 'w41-cv-a@example.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w41-cv-test',
      subject: randomUUID(),
      email: 'w41-cv-b@example.test',
      name: 'Owner B',
    });
    orgA = (await createOrg(app, asUser(ownerA), 'Cong ty W41-5 A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Cong ty W41-5 B')).orgId;

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, is_default, created_by)
           VALUES ($1, 'Chi nhanh A2', 'branch', false, $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      entityB1 = (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`,
          [orgB],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  });

  it('activates monthly_finance_close_check as custom (0 migrations) and runs finance_month_close_status cleanly', async () => {
    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'monthly_finance_close_check');
    expect(starter).toBeDefined();
    expect(starter!.persistedStarterKind).toBe('custom');
    expect(starter!.scheduleKind).toBe('monthly');
    expect(starter!.scheduleCron).toBe('0 8 1 * *');
    expect(validateRoutineSchedule(starter!.scheduleKind, starter!.scheduleCron, 'Asia/Ho_Chi_Minh').ok).toBe(true);

    const routine = await app.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(routine.starterKind).toBe('custom');
    expect(routine.scheduleKind).toBe('monthly');
    expect(routine.scheduleCron).toBe('0 8 1 * *');

    const emptyRead = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_month_close_status', legalEntityId: entityA2 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(emptyRead.counts.month_close_has_data).toBe(false);
    expect(emptyRead.counts.month_close_band).toBe('no_data');
  });

  it('installs voucher_recorded_high_value_review, enforces decimal threshold, zero AI, and link-only notifications', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'voucher_recorded_high_value_review',
        enable: true,
        legalEntityId: entityA1,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.templateKey).toBe('voucher_recorded_high_value_review');

    // Below threshold: 9,999,999.9999 VND must NOT trigger task or notification.
    const lowVoucher = await seedCashVoucher({
      orgId: orgA,
      legalEntityId: entityA1,
      amount: '9999999.9999',
      description: 'Chi van phong pham duoi nguong',
      personName: 'Tran Van Thap',
      createdBy: ownerA,
    });
    const lowDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.voucher.recorded',
        idempotencyKey: `low-${lowVoucher.voucherId}`,
        rawPayload: {
          voucherId: lowVoucher.voucherId,
          journalEntryId: lowVoucher.journalEntryId,
          type: 'cash_payment',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(lowDispatch.status).toBe('skipped');
    expect(lowDispatch.reasonCode).toBe('CONDITIONS_NOT_MET');

    // Exactly at threshold: 10,000,000.0000 MUST trigger 1 task + 1 link-only notification (0 AI).
    const secretDesc = 'Chi thanh toan bi mat nha cung cap XYZ';
    const secretPerson = 'Nguyen Thi Bi Mat';
    const highVoucher = await seedCashVoucher({
      orgId: orgA,
      legalEntityId: entityA1,
      amount: '10000000.0000',
      description: secretDesc,
      personName: secretPerson,
      createdBy: ownerA,
    });
    const highDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.voucher.recorded',
        idempotencyKey: `high-${highVoucher.voucherId}`,
        rawPayload: {
          voucherId: highVoucher.voucherId,
          journalEntryId: highVoucher.journalEntryId,
          type: 'cash_payment',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(highDispatch.status).toBe('succeeded');
    expect(highDispatch.runId).toBeTruthy();

    // Cross-org isolation: voucher in orgB must not trigger orgA's flow.
    const otherOrgVoucher = await seedCashVoucher({
      orgId: orgB,
      legalEntityId: entityB1,
      amount: '50000000.0000',
      description: 'Chi ben org B',
      personName: 'Org B Person',
      createdBy: ownerB,
    });
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.voucher.recorded',
        idempotencyKey: `xorg-${otherOrgVoucher.voucherId}`,
        rawPayload: {
          voucherId: otherOrgVoucher.voucherId,
          journalEntryId: otherOrgVoucher.journalEntryId,
          type: 'cash_payment',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');
    expect(crossOrgDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // Same-org cross-entity isolation: voucher in entityA2 must not trigger a flow scoped to entityA1.
    const otherEntityVoucher = await seedCashVoucher({
      orgId: orgA,
      legalEntityId: entityA2,
      amount: '50000000.0000',
      description: 'Chi ben chi nhanh A2',
      personName: 'Entity A2 Person',
      createdBy: ownerA,
    });
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.voucher.recorded',
        idempotencyKey: `xent-${otherEntityVoucher.voucherId}`,
        rawPayload: {
          voucherId: otherEntityVoucher.voucherId,
          journalEntryId: otherEntityVoucher.journalEntryId,
          type: 'cash_payment',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');
    expect(crossEntityDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    await admin(async (c) => {
      const tasks = (
        await c.query<{ title: string; description: string; tainted: boolean }>(
          `SELECT title, description, tainted FROM ludy_kernel.task WHERE org_id = $1`,
          [orgA],
        )
      ).rows;
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.tainted).toBe(false);
      expect(tasks[0]!.description).toContain(highVoucher.voucherId);
      expect(tasks[0]!.title).not.toContain('10000000');
      expect(tasks[0]!.description).not.toContain(secretDesc);
      expect(tasks[0]!.description).not.toContain(secretPerson);
      expect(tasks[0]!.description).not.toContain('10000000');

      const notices = (
        await c.query<{ kind: string; detail: Record<string, unknown> }>(
          `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
          [orgA],
        )
      ).rows;
      expect(notices.length).toBeGreaterThanOrEqual(1);
      for (const notice of notices) {
        expect(Object.keys(notice.detail).sort()).toEqual(['flowId', 'runId']);
        const serialized = JSON.stringify(notice.detail);
        expect(serialized).not.toContain(highVoucher.voucherId);
        expect(serialized).not.toContain('10000000');
        expect(serialized).not.toContain(secretDesc);
        expect(serialized).not.toContain(secretPerson);
      }

      const aiSteps = (
        await c.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM ludy_kernel.automation_flow_step_run
           WHERE org_id = $1 AND run_id = $2 AND execution_mode IN ('ai_executed', 'ai_fallback')`,
          [orgA, highDispatch.runId],
        )
      ).rows[0]!.n;
      expect(Number(aiSteps)).toBe(0);
    });

    // Verify finance_month_close_status returns real partial check when entity has a prior-month entry.
    const prevMonthDate = await admin(async (c) => {
      const { rows } = await c.query<{ d: string }>(
        `SELECT pg_catalog.to_char((pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '1 month')::date + 14, 'YYYY-MM-DD') AS d`,
      );
      return rows[0]!.d;
    });
    await seedCashVoucher({
      orgId: orgA,
      legalEntityId: entityA1,
      amount: '5000000.0000',
      description: 'Chi thang truoc de kiem tra chot so',
      personName: 'Tran Van Truoc',
      createdBy: ownerA,
      voucherDate: prevMonthDate,
    });
    const activeCloseRead = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_month_close_status', legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(activeCloseRead.counts.month_close_has_data).toBe(true);
    expect(activeCloseRead.counts.month_close_partial_check).toBe(true);
  });
});
