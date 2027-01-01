// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 2 (#10298): PG17 DB integration tests for Overdue Project Expense Today Alerts:
//   - projects.expensesMissingVoucher (Finance ON only, incurred_on <= todayVn - 7 days, voucher_handoff_status = 'none')
//   - projects.expensesUnbilledPassthrough (Finance ON & OFF, billable = true, billed_at IS NULL, incurred_on <= todayVn - 7 days)
//   - Clearing alerts after propose_finance_voucher and create_passthrough_invoice_draft
//   - Single-project vs multi-project href, single-currency vs multi-currency amount omission (decimal.js)
//   - Manager-only RBAC (org owner, admin, project owner see alerts; ordinary member & viewer see none)
//   - Private-project isolation, archived/template exclusion, and cross-org tenant isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zTodayItems,
  type ProjectExpenseMutateResult,
  type TodayItem,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Fixed deterministic timestamp: 2026-11-20 10:00:00+07:00 -> todayVn = 2026-11-20, 7d cutoff = 2026-11-13.
const FIXED_NOW_ISO = '2026-11-20T03:00:00.000Z';

suite('Wave 32C Slice 2: Overdue Project Expense Today Alerts (#10298)', () => {
  const dbName = `ludy_test_w32c_s2_today_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w32c-s2.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const shippedFull = ['kernel', 'projects', 'finance'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoFinance,
            deployment: shippedNoFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('emits overdue missing-voucher (Finance ON) and unbilled pass-through (ON & OFF) alerts strictly to managers', async () => {
    const owner = await person('owner');
    const admin = await person('admin');
    const lead = await person('lead');
    const member = await person('member');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'Org Expense Today');
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, lead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await execFull<{ projectId: string }>(orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án Chiến dịch Q4',
      ownerUserId: lead.userId,
      billingMode: 'fixed_fee',
      budgetCurrency: 'VND',
      budgetAmount: '50000000.00',
    });

    // Stale billable expense (8 days old -> both alerts)
    const exp1 = await execFull<ProjectExpenseMutateResult>(orgId, lead.userId, 'projects.expense.create', {
      projectId,
      category: 'contractor',
      title: 'Chi phí thuê quay phim',
      vendorName: 'Studio A',
      incurredOn: '2026-11-12',
      amount: '3000000',
      currency: 'VND',
      billable: true,
    });

    // Stale non-billable expense (exactly 7 days old -> missingVoucher only)
    await execFull<ProjectExpenseMutateResult>(orgId, lead.userId, 'projects.expense.create', {
      projectId,
      category: 'software',
      title: 'Phần mềm quản lý',
      incurredOn: '2026-11-13',
      amount: '500000',
      currency: 'VND',
      billable: false,
    });

    // Fresh expense (6 days old -> neither alert)
    await execFull<ProjectExpenseMutateResult>(orgId, lead.userId, 'projects.expense.create', {
      projectId,
      category: 'travel',
      title: 'Di chuyển nội thành',
      incurredOn: '2026-11-14',
      amount: '200000',
      currency: 'VND',
      billable: true,
    });

    // Org owner, admin, and project lead all see both alerts (single project -> ?view=time)
    for (const actorId of [owner.userId, admin.userId, lead.userId]) {
      const items = await queryFull<TodayItem[]>(orgId, actorId, 'projects.today', { now: FIXED_NOW_ISO });
      expect(zTodayItems.safeParse(items).success).toBe(true);
      expect(items.find((i) => i.id === 'expenses-missing-voucher')).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'expenses-missing-voucher',
        title: { key: 'projects.expensesMissingVoucher', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        amount: '3500000.00',
        currency: 'VND',
        href: `/projects/${projectId}?view=time`,
      });
      expect(items.find((i) => i.id === 'expenses-unbilled-passthrough')).toEqual({
        kind: 'flag',
        app: 'projects',
        id: 'expenses-unbilled-passthrough',
        title: { key: 'projects.expensesUnbilledPassthrough', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        amount: '3000000.00',
        currency: 'VND',
        href: `/projects/${projectId}?view=time`,
      });
      // Zero PII (no title/vendor/project name in any Today item JSON)
      const rawJson = JSON.stringify(items);
      expect(rawJson).not.toContain('Chiến dịch Q4');
      expect(rawJson).not.toContain('Studio A');
      expect(rawJson).not.toContain('quay phim');
    }

    // Ordinary non-managing member and viewer receive zero expense alerts
    const memberItems = await queryFull<TodayItem[]>(orgId, member.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(memberItems.filter((i) => i.id.startsWith('expenses-'))).toEqual([]);
    const viewerItems = await queryFull<TodayItem[]>(orgId, viewer.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(viewerItems).toEqual([]);

    // Finance OFF runtime: missingVoucher suppressed, unbilledPassthrough stays active
    const noFinanceItems = await queryNoFinance<TodayItem[]>(orgId, owner.userId, 'projects.today', {
      now: FIXED_NOW_ISO,
    });
    expect(noFinanceItems.find((i) => i.id === 'expenses-missing-voucher')).toBeUndefined();
    expect(noFinanceItems.find((i) => i.id === 'expenses-unbilled-passthrough')).toMatchObject({
      count: 1,
      amount: '3000000.00',
      currency: 'VND',
      href: `/projects/${projectId}?view=time`,
    });

    // Propose voucher for exp1 -> drops from missingVoucher (count 2 -> 1), stays in unbilledPassthrough
    await execFull(orgId, lead.userId, 'projects.expense.propose_finance_voucher', {
      projectId,
      expenseId: exp1.expense.id,
      mode: 'cash_voucher',
      voucherType: 'bank_debit',
    });
    const afterPropose = await queryFull<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(afterPropose.find((i) => i.id === 'expenses-missing-voucher')).toMatchObject({
      count: 1,
      amount: '500000.00',
    });
    expect(afterPropose.find((i) => i.id === 'expenses-unbilled-passthrough')).toMatchObject({
      count: 1,
      amount: '3000000.00',
    });

    // Create passthrough invoice draft for exp1 -> clears unbilledPassthrough completely
    await execFull(orgId, lead.userId, 'projects.expense.create_passthrough_invoice_draft', {
      projectId,
      expenseIds: [exp1.expense.id],
      vatRate: '10%',
    });
    const afterBilled = await queryFull<TodayItem[]>(orgId, lead.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(afterBilled.find((i) => i.id === 'expenses-unbilled-passthrough')).toBeUndefined();
  });

  it('handles multi-project multi-currency omission, private projects, archived exclusion, and cross-org isolation', async () => {
    const ownerA = await person('ownerA');
    const adminA = await person('adminA');
    const leadA = await person('leadA');
    const ownerB = await person('ownerB');

    const { orgId: orgA } = await createOrg(rtFull, asUser(ownerA.userId), 'Org A Multi');
    await inviteAndJoin(orgA, ownerA.userId, adminA, 'admin');
    await inviteAndJoin(orgA, ownerA.userId, leadA, 'member');
    const { orgId: orgB } = await createOrg(rtFull, asUser(ownerB.userId), 'Org B Isolated');

    // Project 1 (VND, org visible, owned by leadA so leadA manages it)
    const { projectId: projVnd } = await execFull<{ projectId: string }>(orgA, ownerA.userId, 'projects.project.create', {
      name: 'Dự án VND',
      budgetCurrency: 'VND',
      ownerUserId: leadA.userId,
    });
    await execFull(orgA, ownerA.userId, 'projects.expense.create', {
      projectId: projVnd,
      category: 'ads',
      title: 'Chi phí ads VND',
      incurredOn: '2026-11-10',
      amount: '1000000',
      currency: 'VND',
      billable: true,
    });

    // Project 2 (USD, private to ownerA -> hidden from non-member project leadA by RLS; visible to owner/admin per ADR-0056)
    const { projectId: projUsdPrivate } = await execFull<{ projectId: string }>(
      orgA,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Dự án USD Private',
        budgetCurrency: 'USD',
        visibility: 'private',
      },
    );
    await execFull(orgA, ownerA.userId, 'projects.expense.create', {
      projectId: projUsdPrivate,
      category: 'software',
      title: 'SaaS USD',
      incurredOn: '2026-11-10',
      amount: '250',
      currency: 'USD',
      billable: true,
    });

    // Project 3 (archived -> must be ignored by Today)
    const { projectId: projArchived } = await execFull<{ projectId: string }>(
      orgA,
      ownerA.userId,
      'projects.project.create',
      {
        name: 'Dự án lưu trữ',
        budgetCurrency: 'VND',
      },
    );
    await execFull(orgA, ownerA.userId, 'projects.expense.create', {
      projectId: projArchived,
      category: 'other',
      title: 'Chi phí cũ đã lưu trữ',
      incurredOn: '2026-11-01',
      amount: '999000',
      currency: 'VND',
      billable: true,
    });
    await execFull(orgA, ownerA.userId, 'projects.project.archive', { projectId: projArchived });

    // ownerA sees 2 active projects (VND + USD) -> multi-currency omits amount/currency & links to portfolio
    const ownerAItems = await queryFull<TodayItem[]>(orgA, ownerA.userId, 'projects.today', { now: FIXED_NOW_ISO });
    const ownerMissing = ownerAItems.find((i) => i.id === 'expenses-missing-voucher');
    expect(ownerMissing).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-missing-voucher',
      title: { key: 'projects.expensesMissingVoucher', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(ownerMissing?.amount).toBeUndefined();
    expect(ownerMissing?.currency).toBeUndefined();

    // adminA also sees both active projects per ADR-0056 (org owner/admin bypass private project RLS)
    const adminAItems = await queryFull<TodayItem[]>(orgA, adminA.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(adminAItems.find((i) => i.id === 'expenses-missing-voucher')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-missing-voucher',
      title: { key: 'projects.expensesMissingVoucher', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });

    // leadA (member owning projVnd only) sees ONLY projVnd (private USD project hidden by RLS!) -> single project, VND total preserved
    const leadAItems = await queryFull<TodayItem[]>(orgA, leadA.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(leadAItems.find((i) => i.id === 'expenses-missing-voucher')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-missing-voucher',
      title: { key: 'projects.expensesMissingVoucher', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      amount: '1000000.00',
      currency: 'VND',
      href: `/projects/${projVnd}?view=time`,
    });

    // Org B owner sees zero items from Org A
    const ownerBItems = await queryFull<TodayItem[]>(orgB, ownerB.userId, 'projects.today', { now: FIXED_NOW_ISO });
    expect(ownerBItems.filter((i) => i.id.startsWith('expenses-'))).toEqual([]);
  });
});
