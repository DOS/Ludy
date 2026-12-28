// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 31-1 Ly Auto-Close Autopilot (#13374):
// - finance.close.autopilot_preview: tenancy, legal-entity scope, TT133/TT99/Global parity,
//   unreconciled bank lines, uncategorized bills, depreciation, recurring expenses, lock blockers.
// - finance.close.autopilot_prepare: RBAC (owner/admin/entity chief accountant allowed; member/viewer blocked),
//   locked-month 409 block, closed-year 409 block, idempotent draft reuse without duplicate proposals,
//   and zero posted journal_entry rows created.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  CLOSE_AUTOPILOT_PREPARE_COMMAND,
  CLOSE_AUTOPILOT_PREVIEW_COMMAND,
  type FinanceCloseAutopilotPrepareResult,
  type FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 31-1 Ly Auto-Close Autopilot (#13374)', () => {
  const dbName = `ludy_test_close_autopilot_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; adminUser: string; member: string; viewer: string };
  let other: { orgId: string; owner: string };
  let defaultEntity = '';
  let branchEntity = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@autopilot.test`,
      name: null,
    });

  const preview = (
    month: string,
    user = o.owner,
    orgId = o.orgId,
    legalEntityId?: string,
    extra: { limit?: number; offset?: number } = {},
  ) =>
    rt.execute<FinanceCloseAutopilotPreviewResult>(
      CLOSE_AUTOPILOT_PREVIEW_COMMAND,
      { month, ...(legalEntityId ? { legalEntityId } : {}), ...extra },
      { actor: asUser(user), orgId, idempotencyKey: randomUUID() },
    );

  const prepare = (
    month: string,
    user = o.owner,
    orgId = o.orgId,
    legalEntityId?: string,
  ) =>
    rt.execute<FinanceCloseAutopilotPrepareResult>(
      CLOSE_AUTOPILOT_PREPARE_COMMAND,
      { month, ...(legalEntityId ? { legalEntityId } : {}) },
      { actor: asUser(user), orgId, idempotencyKey: randomUUID() },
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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Autopilot ${randomUUID().slice(0, 6)}`);
    o = {
      orgId,
      owner,
      adminUser: await person('admin'),
      member: await person('member'),
      viewer: await person('viewer'),
    };
    for (const [user, role] of [
      [o.adminUser, 'admin'],
      [o.member, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await admin((c) =>
        c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [
          orgId,
          user,
          role,
        ]),
      );
    }
    defaultEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [orgId],
          ),
        )
      ).rows[0]?.id,
    );
    branchEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Branch Entity', 'branch', $2) RETURNING id`,
            [orgId, owner],
          ),
        )
      ).rows[0]?.id,
    );

    const lone = await person('lone');
    other = {
      orgId: (await createOrg(rt, asUser(lone), `Other ${randomUUID().slice(0, 6)}`)).orgId,
      owner: lone,
    };
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('previews open bank lines, depreciation, and recurring templates with decimal totals and isolates orgs', async () => {
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount, legal_entity_id)
         VALUES ($1, '1121', $2, 1, '2026-09-10', 'Unmatched deposit', 750000, $3)`,
        [o.orgId, randomUUID(), defaultEntity],
      ),
    );

    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Office Server',
        cost: '12000000',
        assetAccount: '211',
        accumulatedAccount: '214',
        expenseAccount: '642',
        startMonth: '2026-09',
        months: 12,
        legalEntityId: defaultEntity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.recurring_expense_template.set',
      {
        label: 'Cloud Hosting',
        category: 'saas_software',
        voucherType: 'bank_debit',
        cashAccount: '112',
        expenseAccount: '642',
        amount: '2000000',
        dayOfMonth: 15,
        active: true,
        legalEntityId: defaultEntity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

    const view = await preview('2026-09', o.viewer, o.orgId, defaultEntity);
    expect(view.regime).toBe('tt133');
    expect(view.legalEntityId).toBe(defaultEntity);
    expect(view.steps.find((s) => s.key === 'bank_reconciliation')).toMatchObject({
      status: 'action_needed',
      count: 1,
      totalAmount: '750000',
    });
    expect(view.steps.find((s) => s.key === 'depreciation_allocation')).toMatchObject({
      status: 'action_needed',
      count: 1,
      totalAmount: '1000000',
      eligibleForDraft: true,
    });
    expect(view.steps.find((s) => s.key === 'recurring_expenses')).toMatchObject({
      status: 'action_needed',
      count: 1,
      totalAmount: '2000000',
      eligibleForDraft: true,
    });

    const otherView = await preview('2026-09', other.owner, other.orgId);
    expect(otherView.steps.find((s) => s.key === 'bank_reconciliation')?.count).toBe(0);
    expect(otherView.steps.find((s) => s.key === 'depreciation_allocation')?.count).toBe(0);
    expect(otherView.steps.find((s) => s.key === 'recurring_expenses')?.count).toBe(0);
    expect(otherView.steps.find((s) => s.key === 'accrual_proposals')?.count).toBe(0);
    // 2026-09 ends both monthly and quarterly VN VAT periods, so an unfiled fresh org only reports VAT_RETURN_NOT_FILED on lock_blockers.
    expect(otherView.steps.find((s) => s.key === 'lock_blockers')).toMatchObject({
      status: 'blocked',
      count: 1,
      blockerCode: 'VAT_RETURN_NOT_FILED',
    });
    expect(otherView.summary.totalOpenItems).toBe(1);
  });

  it('prepares unposted draft proposals idempotently with zero posted journal entries', async () => {
    const beforeEntries = Number(
      (
        await admin((c) =>
          c.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2',
            [o.orgId, defaultEntity],
          ),
        )
      ).rows[0]?.n ?? 0,
    );

    const first = await prepare('2026-09', o.owner, o.orgId, defaultEntity);
    expect(first.postedEntriesCreated).toBe(0);
    expect(first.requiresHumanApproval).toBe(true);
    expect(first.created.map((c) => c.stepKey).sort()).toEqual([
      'depreciation_allocation',
      'recurring_expenses',
    ]);

    const second = await prepare('2026-09', o.adminUser, o.orgId, defaultEntity);
    expect(second.created).toHaveLength(0);
    expect(second.reused.length).toBeGreaterThanOrEqual(1);
    expect(second.postedEntriesCreated).toBe(0);

    // Reused depreciation proposal must report stored payload.total even if a new asset increases live estimate.
    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Extra Server',
        cost: '6000000',
        assetAccount: '211',
        accumulatedAccount: '214',
        expenseAccount: '642',
        startMonth: '2026-09',
        months: 12,
        legalEntityId: defaultEntity,
      },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const third = await prepare('2026-09', o.adminUser, o.orgId, defaultEntity);
    expect(third.reused.find((r) => r.stepKey === 'depreciation_allocation')?.amount).toBe('1000000');

    const afterEntries = Number(
      (
        await admin((c) =>
          c.query<{ n: string }>(
            'SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1 AND legal_entity_id = $2',
            [o.orgId, defaultEntity],
          ),
        )
      ).rows[0]?.n ?? 0,
    );
    expect(afterEntries).toBe(beforeEntries);
  });

  it('detects Wave 30-3 [OHA:] pending proposals and blocks readyToLock on unclosed stock moves', async () => {
    const ohaProposalId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, $3, 'finance.journal_voucher', 'finance.journal_voucher.record', 'pending', 'OHA test', $4::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb)`,
        [
          o.orgId,
          ohaProposalId,
          branchEntity,
          JSON.stringify({
            date: '2026-07-31',
            description: 'Overhead allocation [OHA:2026-07:abcdef123456]',
            total: '450000',
          }),
          o.owner,
        ],
      ),
    );

    const stockItemId = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account)
             VALUES ($1, $2, 'SKU-CLOSE', 'Close Item', 'pcs', '156') RETURNING id`,
            [o.orgId, branchEntity],
          ),
        )
      ).rows[0]?.id,
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
         VALUES ($1, $2, $3, '2026-07-10', 5, 'manual')`,
        [o.orgId, branchEntity, stockItemId],
      ),
    );

    const view = await preview('2026-07', o.owner, o.orgId, branchEntity);
    expect(view.steps.find((s) => s.key === 'pending_overhead_allocation')).toMatchObject({
      status: 'draft_prepared',
      count: 1,
      totalAmount: '450000',
      pendingProposalIds: [ohaProposalId],
    });
    expect(view.steps.find((s) => s.key === 'lock_blockers')).toMatchObject({
      status: 'blocked',
      blockerCode: 'STOCK_CLOSE_OPEN',
    });
    expect(view.readyToLock).toBe(false);
  });

  it('blocks readyToLock when bank ledger mismatches statement running_balance even with zero open lines', async () => {
    const mismatchEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Bank Check Entity', 'branch', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    const lineId = randomUUID();
    const voucherId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line (id, org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, running_balance)
         VALUES ($1, $2, $3, '1121', $4, 1, '2026-06-15', 'Booked line with bad ending balance', 100000, 999000)`,
        [lineId, o.orgId, mismatchEntity, randomUUID()],
      ),
    );
    // Mark line covered by a pending voucher proposal so unbooked bank line count is 0 while running_balance (999000) != ledger (0).
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, $3, 'finance.voucher', 'finance.voucher.record', 'pending', 'Pending bank voucher', $4::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb)`,
        [
          o.orgId,
          voucherId,
          mismatchEntity,
          JSON.stringify({ bankLineId: lineId, date: '2026-06-15', total: '100000' }),
          o.owner,
        ],
      ),
    );

    const view = await preview('2026-06', o.owner, o.orgId, mismatchEntity);
    expect(view.steps.find((s) => s.key === 'bank_reconciliation')).toMatchObject({
      status: 'blocked',
      blockerCode: 'BANK_BALANCE_MISMATCH',
      count: 1,
      totalAmount: '999000',
    });
    expect(view.readyToLock).toBe(false);
  });

  it('blocks readyToLock when VAT return is unfiled with zero offset balance or marketplace settlements are open', async () => {
    const cleanVatEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'VAT Mark Entity', 'branch', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    // 2026-03 ends both a monthly and quarterly VN VAT period; zero VAT balance leaves vat_offset ready,
    // but lock_blockers must still block readyToLock until the VAT return is marked filed.
    const vatView = await preview('2026-03', o.owner, o.orgId, cleanVatEntity);
    expect(vatView.steps.find((s) => s.key === 'vat_offset')?.status).toBe('ready');
    expect(vatView.steps.find((s) => s.key === 'lock_blockers')).toMatchObject({
      status: 'blocked',
      blockerCode: 'VAT_RETURN_NOT_FILED',
    });
    expect(vatView.readyToLock).toBe(false);

    // Seed an unposted marketplace settlement ending in 2026-05 with a delivered order line.
    const marketEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Marketplace Close Entity', 'branch', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    const settlementId = randomUUID();
    const orderId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.channel_settlement (org_id, id, legal_entity_id, platform, period_start, period_end, report_net)
         VALUES ($1, $2, $3, 'shopee', '2026-05-01', '2026-05-31', 90000)`,
        [o.orgId, settlementId, marketEntity],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.channel_order (org_id, id, legal_entity_id, platform, order_no)
         VALUES ($1, $2, $3, 'shopee', $4)`,
        [o.orgId, orderId, marketEntity, `MK${randomUUID().slice(0, 12)}`],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.channel_order_line (org_id, order_id, line_key, quantity, stage, delivered_at)
         VALUES ($1, $2, 'L1', 1, 'completed', '2026-05-10')`,
        [o.orgId, orderId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.channel_settlement_line (org_id, id, legal_entity_id, settlement_id, order_id, line_key, sales, seller_discount, commission, service_fee, payment_fee, shipping, tax_withheld, refund, other, net)
         VALUES ($1, $2, $3, $4, $5, 'K0', 100000, 0, 0, 0, 0, 0, 10000, 0, 0, 90000)`,
        [o.orgId, randomUUID(), marketEntity, settlementId, orderId],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.vat_return_filed (org_id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by)
         VALUES ($1, $2, '2026-05', 'filed', 'entered', 0, 0, 0, $3)`,
        [o.orgId, marketEntity, o.owner],
      ),
    );
    const marketView = await preview('2026-05', o.owner, o.orgId, marketEntity);
    expect(marketView.steps.find((s) => s.key === 'lock_blockers')).toMatchObject({
      status: 'blocked',
      blockerCode: 'MARKETPLACE_SETTLEMENT_OPEN',
    });
    expect(marketView.readyToLock).toBe(false);
  });

  it('reflects bank balance mismatch gap alongside open bank lines in totalAmount and details', async () => {
    const bothEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'Bank Open And Mismatch Entity', 'branch', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, running_balance)
         VALUES
           ($1, $2, '1121', $3, 1, '2026-04-15', 'Open line with larger balance mismatch', 100000, 999000),
           ($1, $2, '1122', $4, 1, '2026-04-15', 'Independent open line on second account', 50000, NULL)`,
        [o.orgId, bothEntity, randomUUID(), randomUUID()],
      ),
    );

    const view = await preview('2026-04', o.owner, o.orgId, bothEntity);
    const bankStep = view.steps.find((s) => s.key === 'bank_reconciliation');
    expect(bankStep).toMatchObject({
      status: 'blocked',
      blockerCode: 'BANK_BALANCE_MISMATCH',
      count: 2,
      totalAmount: '1049000',
    });
    expect(bankStep?.details).toContain('150000');
    expect(bankStep?.details).toContain('999000');
    expect(view.summary.totalEstimatedAmount).toBe('1049000');
    expect(view.readyToLock).toBe(false);
  });

  it('defers December CIT accrual drafting with STOCK_CLOSE_OPEN before COGS 632 is posted', async () => {
    const citStockEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'CIT Stock Close Entity', 'company', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const salesId = String(
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
               VALUES ($1, '2025-03-10', 'Sales 2025', 'finance.journal_voucher', $2, $3) RETURNING id`,
              [o.orgId, randomUUID(), citStockEntity],
            )
          ).rows[0]?.id,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '131', 1000000000, 0), ($1, $2, 2, '5111', 0, 1000000000)`,
          [o.orgId, salesId],
        );
        const costId = String(
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
               VALUES ($1, '2025-04-10', 'Operating cost 2025', 'finance.journal_voucher', $2, $3) RETURNING id`,
              [o.orgId, randomUUID(), citStockEntity],
            )
          ).rows[0]?.id,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
           VALUES ($1, $2, 1, '6422', 400000000, 0), ($1, $2, 2, '331', 0, 400000000)`,
          [o.orgId, costId],
        );
        const itemId = String(
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_finance.stock_item (org_id, legal_entity_id, code, name, unit, stock_account)
               VALUES ($1, $2, 'SKU-CIT-OPEN', 'Unclosed CIT Item', 'pcs', '156') RETURNING id`,
              [o.orgId, citStockEntity],
            )
          ).rows[0]?.id,
        );
        await c.query(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type)
           VALUES ($1, $2, $3, '2025-12-10', 5, 'manual')`,
          [o.orgId, citStockEntity, itemId],
        );
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });

    const view = await preview('2025-12', o.owner, o.orgId, citStockEntity);
    expect(view.steps.find((s) => s.key === 'cit_proposal')).toMatchObject({
      status: 'blocked',
      blockerCode: 'STOCK_CLOSE_OPEN',
      eligibleForDraft: false,
      totalAmount: '120000000',
    });
    expect(view.steps.find((s) => s.key === 'lock_blockers')).toMatchObject({
      status: 'blocked',
      blockerCode: 'STOCK_CLOSE_OPEN',
    });
    expect(view.readyToLock).toBe(false);

    const prepared = await prepare('2025-12', o.owner, o.orgId, citStockEntity);
    expect(prepared.created.find((item) => item.stepKey === 'cit_proposal')).toBeUndefined();
    expect(prepared.skipped).toContainEqual({
      stepKey: 'cit_proposal',
      reason: 'prerequisite_missing',
      proposalId: null,
      code: 'STOCK_CLOSE_OPEN',
    });
    expect(prepared.postedEntriesCreated).toBe(0);
  });

  it('includes converted foreign-currency purchase proposals and excludes unconverted ones', async () => {
    const fxEntity = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
             VALUES ($1, 'FX Proposals Entity', 'branch', $2) RETURNING id`,
            [o.orgId, o.owner],
          ),
        )
      ).rows[0]?.id,
    );
    const insertPurchase = (payload: Record<string, unknown>, title: string) =>
      admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, id, legal_entity_id, kind, command, status, title, payload, eligible_approvers, authors)
           VALUES ($1, $2, $3, 'finance.purchase', 'finance.purchase.record', 'pending', $4, $5::jsonb, ARRAY[$6]::uuid[], '[]'::jsonb)`,
          [o.orgId, randomUUID(), fxEntity, title, JSON.stringify(payload), o.owner],
        ),
      );

    await insertPurchase(
      {
        invoice: {
          issueDate: '2026-02-10',
          currency: 'USD',
          total: '2500000',
          foreign: {
            currency: 'USD',
            rate: '25000',
            source: 'invoice',
            subtotal: '100',
            vatTotal: '0',
            total: '100',
          },
        },
        lines: [{ account: '000', accountRule: { source: 'unclassified' } }],
      },
      'Converted USD purchase',
    );
    await insertPurchase(
      {
        invoice: {
          issueDate: '2026-02-11',
          currency: 'USD',
          total: '100',
        },
        lines: [{ account: '000', accountRule: { source: 'unclassified' } }],
      },
      'Unconverted USD purchase',
    );
    await insertPurchase(
      {
        invoice: {
          issueDate: '2026-02-12',
          currency: 'USD',
          total: '200',
          foreign: null,
        },
        lines: [{ account: '000', accountRule: { source: 'unclassified' } }],
      },
      'Null-foreign USD purchase',
    );
    await insertPurchase(
      {
        invoice: {
          issueDate: '2026-02-13',
          currency: '   ',
          total: '777',
        },
        lines: [{ account: '000', accountRule: { source: 'unclassified' } }],
      },
      'Whitespace-currency purchase',
    );
    await insertPurchase(
      {
        invoice: {
          issueDate: '2026-02-14',
          currency: 'VND',
          total: '500000',
        },
        lines: [{ account: '000', accountRule: { source: 'unclassified' } }],
      },
      'VND purchase',
    );

    const view = await preview('2026-02', o.owner, o.orgId, fxEntity);
    expect(view.steps.find((s) => s.key === 'uncategorized_expenses')).toMatchObject({
      status: 'action_needed',
      count: 5,
      totalAmount: '3000000',
    });
    expect(view.steps.find((s) => s.key === 'accrual_proposals')).toMatchObject({
      status: 'draft_prepared',
      count: 5,
      totalAmount: '3000000',
    });
    expect(view.summary.totalEstimatedAmount).toBe('3000000');
  });

  it('blocks locked months with 409 PERIOD_LOCKED', async () => {
    await rt.execute(
      'finance.period.lock',
      { month: '2026-08', legalEntityId: branchEntity },
      { actor: asUser(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    await expect(prepare('2026-08', o.owner, o.orgId, branchEntity)).rejects.toMatchObject({
      code: 'PERIOD_LOCKED',
      status: 409,
    });
  });

  it('supports global COA parity (ifrs_sme) by marking VN-only steps not_applicable', async () => {
    const globalOwner = await person('global-owner');
    const { orgId: globalOrgId } = await createOrg(
      rt,
      asUser(globalOwner),
      `Global ${randomUUID().slice(0, 6)}`,
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_kernel.tenant SET localization_pack = 'global', base_currency = 'USD', country_code = 'US' WHERE org_id = $1`,
        [globalOrgId],
      ),
    );
    await rt.execute(
      'finance.books.configure_global',
      { regime: 'ifrs_sme', fiscalYearEndMonth: 12 },
      { actor: asUser(globalOwner), orgId: globalOrgId, idempotencyKey: randomUUID() },
    );
    const view = await preview('2026-09', globalOwner, globalOrgId);
    expect(view.regime).toBe('ifrs_sme');
    expect(view.steps.find((s) => s.key === 'missing_invoices')?.status).toBe('not_applicable');
    expect(view.steps.find((s) => s.key === 'vat_offset')?.status).toBe('not_applicable');
    expect(view.steps.find((s) => s.key === 'depreciation_allocation')?.accountCodes).toEqual([
      '1510',
      '1300',
    ]);
  });

  it('exposes entity-scoped canPrepare on preview matching autopilot_prepare authorization (#13541)', async () => {
    const entityChief = await person('entity-chief');
    await admin((c) =>
      c.query(
        'INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)',
        [o.orgId, entityChief, 'member'],
      ),
    );
    await rt.execute(
      'kernel.member.role.assign',
      {
        userId: entityChief,
        roleKey: 'finance.entity_chief_accountant',
        legalEntityId: branchEntity,
      },
      {
        actor: {
          type: 'user' as const,
          userId: o.owner,
          aal: 'aal2' as const,
          sessionId: randomUUID(),
          mfaAt: Math.floor(Date.now() / 1000),
        },
        orgId: o.orgId,
        idempotencyKey: randomUUID(),
      },
    );

    const ownerDefault = await preview('2026-09', o.owner, o.orgId, defaultEntity);
    const adminDefault = await preview('2026-09', o.adminUser, o.orgId, defaultEntity);
    const memberDefault = await preview('2026-09', o.member, o.orgId, defaultEntity);
    const viewerDefault = await preview('2026-09', o.viewer, o.orgId, defaultEntity);
    const chiefBranch = await preview('2026-09', entityChief, o.orgId, branchEntity);

    expect(ownerDefault.canPrepare).toBe(true);
    expect(adminDefault.canPrepare).toBe(true);
    expect(memberDefault.canPrepare).toBe(false);
    expect(viewerDefault.canPrepare).toBe(false);
    expect(chiefBranch.canPrepare).toBe(true);
    await expect(preview('2026-09', entityChief, o.orgId, defaultEntity)).rejects.toMatchObject({
      status: 403,
      code: 'LEGAL_ENTITY_NOT_ALLOWED',
    });
  });
});
