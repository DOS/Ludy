// SPDX-License-Identifier: AGPL-3.0-only
// Unified Batch Periodic Operations Checklist (Wave 69b; Refs #8103) on PostgreSQL 17:
// - Read-only finance.periodic.checklist query across fixed assets (TK 214), prepaid/CCDC (TK 242),
//   recurring fixed-expense templates, and open bank lines.
// - Strict org_id and legal_entity_id tenant isolation + viewer read access.
// - Proposal-only safety invariant: preparing depreciation via kernel.proposal.request and generating
//   recurring drafts via finance.recurring_expense.generate_drafts updates checklist flags cleanly
//   WITHOUT posting any journal_entry or cash_voucher.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEPRECIATION_COMMAND,
  type FinancePeriodicChecklist,
  type FinanceRecurringExpenseGenerateDraftsResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('unified batch periodic operations checklist (Wave 69b)', () => {
  const dbName = `ludy_test_periodic_ops_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@periodic-ops.test`,
      name: null,
    });

  type Org = { orgId: string; owner: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Định Kỳ ${randomUUID().slice(0, 6)}`);
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')",
        [orgId, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(
      async (c) =>
        (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))
          .rows[0]?.id as string,
    );
    return { orgId, owner, viewer, entity, secondEntity };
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
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('summarizes periodic items, enforces org/entity isolation, and tracks proposal-only preparation without auto-posting', async () => {
    const org1 = await makeOrg();
    const org2 = await makeOrg();
    const month = '2026-08';

    // Empty entity checklist
    const empty = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(empty.legalEntityId).toBe(org1.entity);
    expect(empty.canRunBatch).toBe(false);
    expect(empty.canPrepareDepreciation).toBe(false);
    expect(empty.canGenerateRecurring).toBe(false);
    expect(empty.depreciationPendingProposalId).toBeNull();
    expect(empty.steps.map((s) => [s.key, s.status])).toEqual([
      ['depreciation_fixed_assets', 'not_applicable'],
      ['allocation_prepaid_tools', 'not_applicable'],
      ['recurring_expenses', 'not_applicable'],
      ['bank_and_fx_review', 'done'],
    ]);

    // Seed 1 fixed asset (36,000,000 / 36 = 1,000,000/mo), 1 prepaid cost (6,000,000 / 12 = 500,000/mo), 1 recurring template (15,000,000)
    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'fixed_asset',
        name: 'Máy chủ nội bộ',
        cost: '36000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 36,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'finance.fixed_asset.create',
      {
        kind: 'prepaid_cost',
        name: 'Bộ công cụ văn phòng',
        cost: '6000000',
        assetAccount: '242',
        expenseAccount: '6422',
        startMonth: '2026-01',
        months: 12,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const rentTemplate = await rt.execute<{ id: string }>(
      'finance.recurring_expense_template.set',
      {
        label: 'Thuê văn phòng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '15000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 25,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    // Checklist on org1 default entity shows all 3 actionable steps with exact decimal.js amounts
    const active = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.viewer), orgId: org1.orgId },
    );
    expect(active.canRunBatch).toBe(true);
    expect(active.canPrepareDepreciation).toBe(true);
    expect(active.canGenerateRecurring).toBe(true);
    expect(active.actionNeededCount).toBe(3);
    expect(active.doneCount).toBe(1);
    expect(active.steps).toEqual([
      { key: 'depreciation_fixed_assets', status: 'action_needed', count: 1, estimatedAmount: '1000000' },
      { key: 'allocation_prepaid_tools', status: 'action_needed', count: 1, estimatedAmount: '500000' },
      { key: 'recurring_expenses', status: 'action_needed', count: 1, estimatedAmount: '15000000' },
      { key: 'bank_and_fx_review', status: 'done', count: 0, estimatedAmount: null },
    ]);

    // Legal entity isolation: secondEntity of org1 must not see entity 1's assets or recurring rules
    const otherEntity = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month, legalEntityId: org1.secondEntity },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(otherEntity.legalEntityId).toBe(org1.secondEntity);
    expect(otherEntity.canRunBatch).toBe(false);
    expect(otherEntity.steps[0]?.status).toBe('not_applicable');
    expect(otherEntity.steps[1]?.status).toBe('not_applicable');
    expect(otherEntity.steps[2]?.status).toBe('not_applicable');

    // Cross-org isolation: org2 must not see org1's assets or recurring rules
    const otherOrg = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org2.owner), orgId: org2.orgId },
    );
    expect(otherOrg.canRunBatch).toBe(false);
    expect(otherOrg.steps[0]?.status).toBe('not_applicable');

    // Proposal-only preparation: request depreciation proposal + generate recurring drafts
    const depProposal = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: DEPRECIATION_COMMAND,
        input: { month, legalEntityId: org1.entity },
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const recDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(recDrafts.created.length).toBe(1);

    // Checklist now blocks duplicate proposal creation and shows pending depreciation proposal ID,
    // while keeping recurring_expenses action_needed until the draft is actually executed/posted.
    const afterPrep = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterPrep.depreciationPendingProposalId).toBe(depProposal.proposalId);
    expect(afterPrep.canPrepareDepreciation).toBe(false);
    expect(afterPrep.canGenerateRecurring).toBe(false);
    expect(afterPrep.canRunBatch).toBe(false);
    expect(afterPrep.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '15000000',
    });

    // Safety invariant: ZERO journal entries or cash vouchers were posted automatically
    const ledgerCounts = await admin(async (c) => {
      const je = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.journal_entry WHERE org_id = $1', [org1.orgId]);
      const cv = await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_finance.cash_voucher WHERE org_id = $1', [org1.orgId]);
      return { journalEntries: Number(je.rows[0]?.n ?? 0), cashVouchers: Number(cv.rows[0]?.n ?? 0) };
    });
    expect(ledgerCounts).toEqual({ journalEntries: 0, cashVouchers: 0 });

    // Editing the template amount to 18M for future months must keep the pending 15M draft amount on this month's checklist.
    await rt.execute(
      'finance.recurring_expense_template.set',
      {
        id: rentTemplate.id,
        label: 'Thuê văn phòng',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '18000000',
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 25,
      },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const afterTemplateEdit = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterTemplateEdit.canGenerateRecurring).toBe(false);
    expect(afterTemplateEdit.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '15000000',
    });

    // Rejecting the recurring draft re-enables generation using the updated template amount (18M) and never marks done.
    const firstProposalId = recDrafts.created[0]?.proposalId as string;
    await rt.execute(
      'kernel.proposal.reject',
      { id: firstProposalId, reason: 'Cần cập nhật lại hóa đơn thuê' },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    const afterReject = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterReject.canGenerateRecurring).toBe(true);
    expect(afterReject.canRunBatch).toBe(true);
    expect(afterReject.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '18000000',
    });

    // Regenerate -> simulate 'failed' -> still action_needed and regeneratable.
    const secondDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(secondDrafts.created).toHaveLength(1);
    const failedProposalId = secondDrafts.created[0]?.proposalId as string;
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'failed' WHERE org_id = $1 AND id = $2`, [org1.orgId, failedProposalId]),
    );
    const afterFail = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterFail.canGenerateRecurring).toBe(true);
    expect(afterFail.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '18000000',
    });

    // Regenerate a third time and approve -> DB status 'executed' -> recurring_expenses becomes done with count=1 (no fan-out).
    const thirdDrafts = await rt.execute<FinanceRecurringExpenseGenerateDraftsResult>(
      'finance.recurring_expense.generate_drafts',
      { month, legalEntityId: org1.entity },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );
    expect(thirdDrafts.created).toHaveLength(1);
    const finalProposalId = thirdDrafts.created[0]?.proposalId as string;
    const finalDetail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: finalProposalId },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: finalProposalId, revision: finalDetail.revision },
      { actor: asUser(org1.owner), orgId: org1.orgId, idempotencyKey: randomUUID() },
    );

    const afterExecute = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org1.owner), orgId: org1.orgId },
    );
    expect(afterExecute.canGenerateRecurring).toBe(false);
    expect(afterExecute.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'done',
      count: 1,
      estimatedAmount: null,
    });
  });

  it('aggregates >500 fixed assets and prepaid costs without truncation, handles remainder, brought-forward, reversals, and isolation (#8258)', async () => {
    const org = await makeOrg();
    const otherOrg = await makeOrg();
    const month = '2026-08';
    const monthStart = '2026-08-01';

    const postedEntryId = randomUUID();
    const reversedEntryId = randomUUID();
    const reversalEntryId = randomUUID();
    const tailEntryId = randomUUID();

    const unpostedFixedIds = [
      'ffffffff-ffff-4fff-8fff-000000000001',
      'ffffffff-ffff-4fff-8fff-000000000002',
      'ffffffff-ffff-4fff-8fff-000000000003',
      'ffffffff-ffff-4fff-8fff-000000000004',
      'ffffffff-ffff-4fff-8fff-000000000005',
    ] as const;
    const prepaidIds = [
      'ffffffff-ffff-4fff-8fff-000000000101',
      'ffffffff-ffff-4fff-8fff-000000000102',
      'ffffffff-ffff-4fff-8fff-000000000103',
    ] as const;

    await admin(async (c) => {
      await c.query('BEGIN');

      // 1. Live journal entry for the first 500 fixed assets + 2 prepaid costs.
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-31', 'Khấu hao T08 (500 TSCĐ)', 'finance.depreciation', $3, $4)`,
        [org.orgId, postedEntryId, randomUUID(), org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 501000000, 0, $3), ($1, $2, 2, '2141', 0, 501000000, $3)`,
        [org.orgId, postedEntryId, org.entity],
      );

      // 2. Journal entry that gets reversed (for prepaidIds[2], so it remains unposted).
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-31', 'Phân bổ T08 bị đảo', 'finance.depreciation', $3, $4)`,
        [org.orgId, reversedEntryId, randomUUID(), org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 500000, 0, $3), ($1, $2, 2, '242', 0, 500000, $3)`,
        [org.orgId, reversedEntryId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
         VALUES ($1, $2, '2026-08-31', 'Đảo phân bổ T08', 'finance.journal_voucher', $3, $4, $5)`,
        [org.orgId, reversalEntryId, randomUUID(), org.entity, reversedEntryId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 0, 500000, $3), ($1, $2, 2, '242', 500000, 0, $3)`,
        [org.orgId, reversalEntryId, org.entity],
      );

      // 3. Seed 500 lowest-ID fixed assets (12,000,000 / 12 = 1,000,000/mo each = 500,000,000 total) and post all 500.
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id
         )
         SELECT
           $1,
           ('00000000-0000-4000-8000-' || pg_catalog.lpad(gs::text, 12, '0'))::uuid,
           'fixed_asset',
           'TSCĐ #' || gs::text,
           12000000,
           '2111',
           '2141',
           '6422',
           '2026-01-01'::date,
           12,
           $2
         FROM pg_catalog.generate_series(1, 500) AS gs`,
        [org.orgId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id)
         SELECT
           $1,
           ('00000000-0000-4000-8000-' || pg_catalog.lpad(gs::text, 12, '0'))::uuid,
           $2::date,
           1000000,
           $3,
           $4
         FROM pg_catalog.generate_series(1, 500) AS gs`,
        [org.orgId, monthStart, postedEntryId, org.entity],
      );

      // 4. Seed 5 unposted fixed assets with higher UUIDs (beyond the former 500-row cap):
      //    - 4 assets in their last month (10,000,000 / 3 -> remainder month = 3,333,334 each = 13,333,336)
      //    - 1 brought-forward asset ((10,000,000 - 2,500,000) / (10 - 4) = 1,250,000, distinct from naive 10,000,000 / 10 = 1,000,000)
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id, brought_forward_amount, brought_forward_months
         ) VALUES
           ($1, $3, 'fixed_asset', 'TSCĐ dư #1', 10000000, '2111', '2141', '6422', '2026-06-01', 3, $2, 0, 0),
           ($1, $4, 'fixed_asset', 'TSCĐ dư #2', 10000000, '2111', '2141', '6422', '2026-06-01', 3, $2, 0, 0),
           ($1, $5, 'fixed_asset', 'TSCĐ dư #3', 10000000, '2111', '2141', '6422', '2026-06-01', 3, $2, 0, 0),
           ($1, $6, 'fixed_asset', 'TSCĐ dư #4', 10000000, '2111', '2141', '6422', '2026-06-01', 3, $2, 0, 0),
           ($1, $7, 'fixed_asset', 'TSCĐ đầu kỳ', 10000000, '2111', '2141', '6422', '2026-01-01', 10, $2, 2500000, 4)`,
        [org.orgId, org.entity, ...unpostedFixedIds],
      );

      // 5. Seed 3 prepaid costs (6,000,000 / 12 = 500,000/mo each = 1,500,000 total):
      //    2 posted live + 1 posted then reversed (must still count as unposted).
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id
         ) VALUES
           ($1, $3, 'prepaid_cost', 'CCDC #1', 6000000, '242', NULL, '6422', '2026-01-01', 12, $2),
           ($1, $4, 'prepaid_cost', 'CCDC #2', 6000000, '242', NULL, '6422', '2026-01-01', 12, $2),
           ($1, $5, 'prepaid_cost', 'CCDC #3 đảo', 6000000, '242', NULL, '6422', '2026-01-01', 12, $2)`,
        [org.orgId, org.entity, ...prepaidIds],
      );
      await c.query(
        `INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id) VALUES
           ($1, $4, $2::date, 500000, $3, $7),
           ($1, $5, $2::date, 500000, $3, $7),
           ($1, $6, $2::date, 500000, $8, $7)`,
        [org.orgId, monthStart, postedEntryId, prepaidIds[0], prepaidIds[1], prepaidIds[2], org.entity, reversedEntryId],
      );

      // 6. Seed excluded assets (ended before month, expired schedule, fully brought-forward with months = brought_forward_months)
      //    plus assets in secondEntity and otherOrg to verify isolation and zero division-by-zero.
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id, ended_month, end_reason, ended_by, brought_forward_amount, brought_forward_months
         ) VALUES
           ($1, 'ffffffff-ffff-4fff-8fff-000000000201', 'fixed_asset', 'Đã thanh lý', 12000000, '2111', '2141', '6422', '2026-01-01', 12, $2, '2026-07-01', 'Thanh lý', $3, 0, 0),
           ($1, 'ffffffff-ffff-4fff-8fff-000000000202', 'fixed_asset', 'Hết khấu hao', 12000000, '2111', '2141', '6422', '2024-01-01', 12, $2, NULL, NULL, NULL, 0, 0),
           ($1, 'ffffffff-ffff-4fff-8fff-000000000203', 'fixed_asset', 'Đã khấu hao đủ đầu kỳ', 12000000, '2111', '2141', '6422', '2026-01-01', 12, $2, NULL, NULL, NULL, 12000000, 12),
           ($1, 'ffffffff-ffff-4fff-8fff-000000000204', 'fixed_asset', 'Chi nhánh khác', 12000000, '2111', '2141', '6422', '2026-01-01', 12, $4, NULL, NULL, NULL, 0, 0),
           ($5, 'ffffffff-ffff-4fff-8fff-000000000205', 'fixed_asset', 'Tổ chức khác', 12000000, '2111', '2141', '6422', '2026-01-01', 12, $6, NULL, NULL, NULL, 0, 0)`,
        [org.orgId, org.entity, org.owner, org.secondEntity, otherOrg.orgId, otherOrg.entity],
      );

      await c.query('COMMIT');
    });

    // Under the former 500-row cap, the 500 posted lowest-ID assets would have falsely marked depreciation "done"
    // with estimatedAmount = 500000000 and hidden all 5 unposted fixed assets + 3 prepaid costs.
    const partial = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(partial.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'action_needed',
      count: 5,
      estimatedAmount: '514583336',
    });
    expect(partial.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '1500000',
    });
    expect(partial.canPrepareDepreciation).toBe(true);
    expect(partial.canRunBatch).toBe(true);

    // Post the remaining 5 fixed assets + generation 2 for the reversed prepaid cost -> both steps become done with full totals.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, '2026-08-31', 'Khấu hao phần còn lại T08', 'finance.depreciation', $3, $4)`,
        [org.orgId, tailEntryId, randomUUID(), org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '6422', 15083336, 0, $3), ($1, $2, 2, '2141', 0, 15083336, $3)`,
        [org.orgId, tailEntryId, org.entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id, generation) VALUES
           ($1, $4, $2::date, 3333334, $3, $10, 1),
           ($1, $5, $2::date, 3333334, $3, $10, 1),
           ($1, $6, $2::date, 3333334, $3, $10, 1),
           ($1, $7, $2::date, 3333334, $3, $10, 1),
           ($1, $8, $2::date, 1250000, $3, $10, 1),
           ($1, $9, $2::date, 500000, $3, $10, 2)`,
        [org.orgId, monthStart, tailEntryId, ...unpostedFixedIds, prepaidIds[2], org.entity],
      );
      await c.query('COMMIT');
    });

    const complete = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(complete.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'done',
      count: 505,
      estimatedAmount: '514583336',
    });
    expect(complete.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'done',
      count: 3,
      estimatedAmount: '1500000',
    });
    expect(complete.canPrepareDepreciation).toBe(false);
    expect(complete.canRunBatch).toBe(false);

    // Confirm secondEntity and otherOrg see only their own single fixed asset.
    const branchChecklist = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month, legalEntityId: org.secondEntity },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(branchChecklist.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '1000000',
    });

    const otherOrgChecklist = await rt.query<FinancePeriodicChecklist>(
      'finance.periodic.checklist',
      { month },
      { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
    );
    expect(otherOrgChecklist.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '1000000',
    });
  });
});
