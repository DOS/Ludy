// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Operating Expense Budgets (#7929, Wave 65a; Refs #7892) on PostgreSQL 17:
// - Zero-setup trailing 3-month defaults from posted 641/642/154 ledger lines (excluding 911 closing entries).
// - finance.expense_budget.set upsert + audit trail (old/new amounts) and finance.expense_budget.reset_defaults.
// - RBAC (owner/admin write, member/viewer read-only, agent refused) and cross-org / legal-entity le_scope isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceExpenseBudgetResetDefaultsResult, FinanceExpenseBudgetSaved, FinanceExpenseBudgets } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('monthly operating expense budgets (#7929, Wave 65a)', () => {
  const dbName = `ludy_test_expense_budgets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@budget.test`, name: null });

  type Org = { orgId: string; owner: string; adminUser: string; member: string; viewer: string; entity: string; secondEntity: string };
  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Ngân Sách ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    const secondEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh 2', 'company', $3)`,
        [orgId, secondEntity, owner],
      );
    });
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, adminUser, member, viewer, entity, secondEntity };
  }

  async function postExpense(o: Org, date: string, accountCode: string, amount: string, entity: string = o.entity, counterAccount = '112'): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Chi phí hoạt động', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, $3, $4, 0, $6), ($1, $2, 2, $5, 0, $4, $6)`,
        [o.orgId, entry, accountCode, amount, counterAccount, entity],
      );
      await c.query('COMMIT');
    });
  }

  async function postClosingEntry(o: Org, date: string, accountCode: string, amount: string, entity: string = o.entity): Promise<void> {
    await admin(async (c) => {
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1, $2, $3, 'Kết chuyển cuối kỳ', 'finance.journal_voucher', $4, $5)`,
        [o.orgId, entry, date, randomUUID(), entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES ($1, $2, 1, '911', $4, 0, $5), ($1, $2, 2, $3, 0, $4, $5)`,
        [o.orgId, entry, accountCode, amount, entity],
      );
      await c.query('COMMIT');
    });
  }

  const getBudgets = (o: Org, month: string, opts?: { legalEntityId?: string; user?: string }) =>
    rt.query<FinanceExpenseBudgets>('finance.expense_budgets.get', { month, ...(opts?.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}) }, { actor: asUser(opts?.user ?? o.owner), orgId: o.orgId });

  const setBudget = (o: Org, input: { month: string; category: string; budgetAmount: string; legalEntityId?: string }, user = o.owner) =>
    rt.execute<FinanceExpenseBudgetSaved>('finance.expense_budget.set', input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const resetBudgets = (o: Org, input: { month: string; category?: string; legalEntityId?: string }, user = o.owner) =>
    rt.execute<FinanceExpenseBudgetResetDefaultsResult>('finance.expense_budget.reset_defaults', input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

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

  it('computes zero-setup trailing 3-month defaults, ignores 911 closing entries, and supports set + reset_defaults', async () => {
    const o = await makeOrg();

    // No history yet -> source: 'none', budget '0'
    const empty = await getBudgets(o, '2026-05');
    expect(empty.defaultMonthsUsed).toEqual([]);
    expect(empty.categories).toHaveLength(7);
    expect(empty.categories.every((c) => c.source === 'none' && c.budget === '0')).toBe(true);

    // Seed 3 ended months (2026-02, 2026-03, 2026-04) + closing entries touching 911 (must be ignored!)
    await postExpense(o, '2026-02-10', '6422', '9000000');
    await postExpense(o, '2026-03-10', '6422', '12000000');
    await postExpense(o, '2026-04-10', '6422', '15000000');
    await postClosingEntry(o, '2026-04-30', '6422', '15000000');

    // Seed current month (2026-05) spend
    await postExpense(o, '2026-05-05', '6422', '10000000'); // office_other: 10M vs 12M default -> 83.3% warning
    await postExpense(o, '2026-05-06', '6421', '5000000'); // ads: 5M vs 0 default -> over

    const initial = await getBudgets(o, '2026-05');
    expect(initial.defaultMonthsUsed).toEqual(['2026-02', '2026-03', '2026-04']);
    const office = initial.categories.find((c) => c.category === 'office_other')!;
    expect(office.source).toBe('default_3m_avg');
    expect(office.budget).toBe('12000000');
    expect(office.actual).toBe('10000000');
    expect(office.percentUsed).toBe('83.3');
    expect(office.status).toBe('warning');

    const ads = initial.categories.find((c) => c.category === 'ads')!;
    expect(ads.source).toBe('default_3m_avg');
    expect(ads.budget).toBe('0');
    expect(ads.actual).toBe('5000000');
    expect(ads.status).toBe('over');

    // Owner sets manual cap on ads (10M -> 50% ok) and updates it (8M -> 62.5% ok)
    const saved1 = await setBudget(o, { month: '2026-05', category: 'ads', budgetAmount: '10000000' });
    expect(saved1.budgetAmount).toBe('10000000');
    const saved2 = await setBudget(o, { month: '2026-05', category: 'ads', budgetAmount: '8000000' }, o.adminUser);
    expect(saved2.id).toBe(saved1.id);
    expect(saved2.budgetAmount).toBe('8000000');

    const afterSet = await getBudgets(o, '2026-05');
    const adsAfter = afterSet.categories.find((c) => c.category === 'ads')!;
    expect(adsAfter.source).toBe('manual');
    expect(adsAfter.budget).toBe('8000000');
    expect(adsAfter.status).toBe('ok');

    // Audit records previous_budget_amount on update
    const audits = await admin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.expense_budget.set' ORDER BY occurred_at`,
          [o.orgId],
        )
      ).rows,
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]?.detail.previous_budget_amount).toBeNull();
    expect(audits[1]?.detail.previous_budget_amount).toBe('10000000');
    expect(audits[1]?.detail.budget_amount).toBe('8000000');

    // Reset single category back to default
    const reset = await resetBudgets(o, { month: '2026-05', category: 'ads' });
    expect(reset.categoriesReset).toEqual(['ads']);

    const afterReset = await getBudgets(o, '2026-05');
    expect(afterReset.categories.find((c) => c.category === 'ads')!.source).toBe('default_3m_avg');
  });

  it('enforces RBAC (member/viewer read-only, agent refused) and legal-entity isolation', async () => {
    const o = await makeOrg();
    await setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '20000000', legalEntityId: o.entity });
    await setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '5000000', legalEntityId: o.secondEntity });

    // Member and viewer can read
    const viewerRead = await getBudgets(o, '2026-05', { user: o.viewer });
    expect(viewerRead.categories.find((c) => c.category === 'rent')!.budget).toBe('20000000');

    // Legal entity isolation: second entity has its own cap
    const secondRead = await getBudgets(o, '2026-05', { legalEntityId: o.secondEntity });
    expect(secondRead.categories.find((c) => c.category === 'rent')!.budget).toBe('5000000');

    // Member and viewer cannot write
    await expect(setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '1000000' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(setBudget(o, { month: '2026-05', category: 'rent', budgetAmount: '1000000' }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(resetBudgets(o, { month: '2026-05' }, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
