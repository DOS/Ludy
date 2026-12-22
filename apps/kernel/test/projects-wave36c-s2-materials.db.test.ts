// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36C Slice 2 (#11386): PG17 DB integration tests for Project Materials & Warehouse Stock
// Consumption Bridge into Live Margin & Portfolio Profitability:
//   - Standalone Finance-OFF lifecycle: manual issue, update_manual, partial_return, full_return, void,
//     live 3-pillar margin rollup (labor + material + expense), zero project_expense rows created,
//     budget threshold alerts (80% / 100% / margin_negative), projects.today alert, portfolio profitability rollup,
//     and project budgetCurrency lock while non-voided materials exist.
//   - Finance-ON bridge: finance_catalog (items, warehouses, onHand, unitCost, provisional, outboundMoves),
//     direct warehouse issue by owner/admin (reduces stock onHand, snapshots provisional unitCost, zero project_expense),
//     member project-owner RBAC 403 on direct stock write + link_finance_move success,
//     org-wide unique finance_stock_move_id enforcement (409), reversed/inbound move rejections,
//     partial return (+qty Finance inbound) & void reversal (finance.stock_move.reverse),
//     month-end Finance stock close + sync_finance_costs finalizing provisional -> final unit costs,
//     non-VND FX exchangeRate enforcement & conversion, and cross-org / private-project RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectMaterialFinanceCatalogResult,
  zProjectMaterialGetResult,
  zProjectMaterialIssueMutateResult,
  zProjectMaterialListResult,
  zProjectMaterialReturnResult,
  zProjectMaterialSyncFinanceCostsResult,
  type ProjectExpenseListResult,
  type ProjectMaterialFinanceCatalogResult,
  type ProjectMaterialGetResult,
  type ProjectMaterialIssueMutateResult,
  type ProjectMaterialListResult,
  type ProjectMaterialReturnResult,
  type ProjectMaterialSyncFinanceCostsResult,
  type ProjectPortfolioProfitabilityResult,
  type ProjectRetainerMonthEndConsoleResult,
  type StockItem,
  type TodayItem,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import {
  computeMaterialNetAmount,
  convertBookUnitCostToProjectCurrency,
  projectsCommands,
  projectsQueries,
} from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const vnMs = Date.now() + 7 * 60 * 60 * 1000;
  const d = new Date(vnMs);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

describe('Wave 36C Slice 2: pure material math & FX helpers', () => {
  it('computes net quantity and 4-decimal net cost accurately across active, partial, full, and voided states', () => {
    expect(
      computeMaterialNetAmount({
        quantity: '10.500000',
        returned_quantity: '2.250000',
        unit_cost: '120000.0000',
        status: 'partially_returned',
      }),
    ).toEqual({
      netQuantity: '8.25',
      netCostAmount: '990000.0000',
    });

    expect(
      computeMaterialNetAmount({
        quantity: '5.000000',
        returned_quantity: '5.000000',
        unit_cost: '500000.0000',
        status: 'fully_returned',
      }),
    ).toEqual({
      netQuantity: '0',
      netCostAmount: '0.0000',
    });

    expect(
      computeMaterialNetAmount({
        quantity: '5.000000',
        returned_quantity: '0.000000',
        unit_cost: '500000.0000',
        status: 'voided',
      }),
    ).toEqual({
      netQuantity: '0',
      netCostAmount: '0.0000',
    });
  });

  it('converts book-currency stock unit cost into project currency and enforces FX rate presence/absence', () => {
    expect(convertBookUnitCostToProjectCurrency('250000', 'VND', 'VND', undefined)).toEqual({
      unitCost: '250000.0000',
      appliedRate: null,
    });
    expect(convertBookUnitCostToProjectCurrency(null, 'VND', 'VND', undefined)).toEqual({
      unitCost: '0.0000',
      appliedRate: null,
    });
    expect(() => convertBookUnitCostToProjectCurrency('250000', 'VND', 'VND', '25000')).toThrow(DomainError);

    expect(convertBookUnitCostToProjectCurrency('254500', 'USD', 'VND', '25450')).toEqual({
      unitCost: '10.0000',
      appliedRate: '25450',
    });
    expect(() => convertBookUnitCostToProjectCurrency('254500', 'USD', 'VND', undefined)).toThrow(DomainError);
  });
});

suite('Wave 36C Slice 2: Project Materials & Warehouse Stock Consumption Bridge (#11386)', () => {
  const dbName = `ludy_test_w36c_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      const res = await client.query<T>(text, values);
      return res.rows;
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w36c-s2.test`;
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

  const execMfa = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const execNoFinance = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtNoFinance.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

  async function seedClosedStockPeriod(
    orgId: string,
    itemId: string,
    month: string,
    closingQty: string,
    closingValue: string,
    unitCost: string,
  ): Promise<void> {
    const entityRows = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
      [orgId],
    );
    const entityId = entityRows[0]!.id;
    const periodRows = await adminQuery<{ id: string }>(
      'INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, $3, 0) RETURNING id',
      [orgId, entityId, `${month}-01`],
    );
    await adminQuery(
      `INSERT INTO ludy_finance.stock_period_item
        (org_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
       VALUES ($1, $2, $3, 0, 0, $4, $5, 0, 0, $4, $5, $6)`,
      [orgId, periodRows[0]!.id, itemId, closingQty, closingValue, unitCost],
    );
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
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('runs standalone Finance-OFF lifecycle, rolls 3-pillar margin + alerts + profitability, creates zero expenses, and locks budgetCurrency', async () => {
    const owner = await person('owner-off');
    const org = await createOrg(rtNoFinance, asUser(owner.userId), 'Materials Off Org');
    const today = vnToday();

    const proj = {
      id: (
        await execNoFinance<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
          name: 'Interior Fitout A',
          billingMode: 'fixed_fee',
          budgetAmount: '10000000',
          budgetCurrency: 'VND',
        })
      ).projectId,
    };

    // Finance catalog reports financeEnabled=false cleanly when Finance is OFF.
    const catalogOff = await queryNoFinance<ProjectMaterialFinanceCatalogResult>(
      org.orgId,
      owner.userId,
      'projects.material.finance_catalog',
      { projectId: proj.id },
    );
    expect(zProjectMaterialFinanceCatalogResult.safeParse(catalogOff).success).toBe(true);
    expect(catalogOff.financeEnabled).toBe(false);
    expect(catalogOff.items).toEqual([]);
    expect(catalogOff.warehouses).toEqual([]);

    // Finance-only actions fail with 404 MODULE_OFF.
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.material.issue', {
        projectId: proj.id,
        sourceKind: 'finance_stock',
        financeStockItemId: randomUUID(),
        issuedOn: today,
        quantity: '2',
      }),
      'MODULE_OFF',
    );
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.material.sync_finance_costs', {
        projectId: proj.id,
      }),
      'MODULE_OFF',
    );

    // Issue manual materials: 10 rolls * 850,000 = 8,500,000 VND (85% of 10M budget -> warning_80).
    const issued = await execNoFinance<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: proj.id,
        sourceKind: 'manual',
        itemCode: 'VT-CAP25',
        itemName: 'Dây cáp điện 2x2.5mm',
        unit: 'cuộn',
        issuedOn: today,
        quantity: '10',
        unitCost: '850000',
        note: 'Xuất thi công đợt 1',
      },
    );
    expect(zProjectMaterialIssueMutateResult.safeParse(issued).success).toBe(true);
    expect(issued.issue.netQuantity).toBe('10');
    expect(issued.issue.netCostAmount).toBe('8500000.0000');
    expect(issued.marginSummary.materialCostAmount).toBe('8500000.0000');
    expect(issued.marginSummary.materialIssueCount).toBe(1);
    expect(issued.marginSummary.totalActualCostAmount).toBe('8500000.0000');
    expect(issued.marginSummary.costAlertTier).toBe('warning_80');
    expect(issued.marginSummary.marginStatus).toBe('thin');

    // Zero project_expense rows created for materials.
    const expensesAfterIssue = await queryNoFinance<ProjectExpenseListResult>(
      org.orgId,
      owner.userId,
      'projects.expense.list',
      { projectId: proj.id },
    );
    expect(expensesAfterIssue.expenses).toHaveLength(0);

    // Today alerts surface costBudgetWarning from material cost!
    const todayItems = await queryNoFinance<TodayItem[]>(org.orgId, owner.userId, 'projects.today', {});
    expect(todayItems.some((item) => item.title.key === 'projects.costBudgetWarning')).toBe(true);

    // budgetCurrency lock prevents switching VND -> USD while active material issue exists.
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.project.update', {
        projectId: proj.id,
        budgetCurrency: 'USD',
      }),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

    // Partial return: return 4 rolls -> net 6 rolls * 850,000 = 5,100,000 (51%, alert tier drops to none).
    const partRet = await execNoFinance<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: proj.id,
        issueId: issued.issue.id,
        returnKind: 'partial_return',
        returnedOn: today,
        quantity: '4',
        returnNote: 'Dư sau khi kéo dây tầng 1',
      },
    );
    expect(zProjectMaterialReturnResult.safeParse(partRet).success).toBe(true);
    expect(partRet.financeSynced).toBe(false);
    expect(partRet.issue.status).toBe('partially_returned');
    expect(partRet.issue.returnedQuantity).toBe('4');
    expect(partRet.issue.netQuantity).toBe('6');
    expect(partRet.issue.netCostAmount).toBe('5100000.0000');
    expect(partRet.marginSummary.materialCostAmount).toBe('5100000.0000');
    expect(partRet.marginSummary.costAlertTier).toBe('none');

    // Return exceeding remaining (6) rejected with 422.
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.material.return', {
        projectId: proj.id,
        issueId: issued.issue.id,
        returnKind: 'partial_return',
        returnedOn: today,
        quantity: '7',
      }),
      'PROJECT_MATERIAL_RETURN_EXCEEDS_ISSUED',
    );

    // Void after partial return rejected with 409.
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.material.return', {
        projectId: proj.id,
        issueId: issued.issue.id,
        returnKind: 'void',
        returnedOn: today,
      }),
      'PROJECT_MATERIAL_CANNOT_VOID_AFTER_PARTIAL_RETURN',
    );

    // update_manual rejects quantity below returned (4), accepts updating unitCost -> 2,000,000 (net 6 * 2M = 12M -> over_100 + negative!).
    await expectErrorCode(
      execNoFinance(org.orgId, owner.userId, 'projects.material.update_manual', {
        projectId: proj.id,
        issueId: issued.issue.id,
        quantity: '3',
      }),
      'PROJECT_MATERIAL_QUANTITY_BELOW_RETURNED',
    );
    const updated = await execNoFinance<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.update_manual',
      {
        projectId: proj.id,
        issueId: issued.issue.id,
        unitCost: '2000000',
      },
    );
    expect(updated.issue.netCostAmount).toBe('12000000.0000');
    expect(updated.marginSummary.costAlertTier).toBe('over_100');
    expect(updated.marginSummary.marginStatus).toBe('negative');

    // Portfolio profitability rolls net materialCostAmount into totalCostAmount and totalsByCurrency!
    const prof = await queryNoFinance<ProjectPortfolioProfitabilityResult>(
      org.orgId,
      owner.userId,
      'projects.portfolio.profitability',
      {},
    );
    const profRow = prof.projects.find((p) => p.projectId === proj.id);
    expect(profRow?.materialCostAmount).toBe('12000000.0000');
    expect(profRow?.totalCostAmount).toBe('12000000.0000');
    expect(prof.totalsByCurrency[0]?.materialCostAmount).toBe('12000000.0000');

    // Detail get returns return history cleanly.
    const detail = await queryNoFinance<ProjectMaterialGetResult>(
      org.orgId,
      owner.userId,
      'projects.material.get',
      { projectId: proj.id, issueId: issued.issue.id },
    );
    expect(zProjectMaterialGetResult.safeParse(detail).success).toBe(true);
    expect(detail.returns).toHaveLength(1);

    // List returns summary cleanly.
    const listed = await queryNoFinance<ProjectMaterialListResult>(
      org.orgId,
      owner.userId,
      'projects.material.list',
      { projectId: proj.id },
    );
    expect(zProjectMaterialListResult.safeParse(listed).success).toBe(true);
    expect(listed.summary.totalNetCostAmount).toBe('12000000.0000');
    expect(listed.summary.manualCount).toBe(1);
    expect(listed.summary.financeStockCount).toBe(0);
  });

  it('bridges Finance warehouse stock moves, enforces RBAC & uniqueness, syncs returns/reversals, finalizes closed-period costs, and enforces FX + RLS', async () => {
    const owner = await person('owner-fin');
    const adminUser = await person('admin-fin');
    const pmMember = await person('pm-member');
    const plainMember = await person('plain-member');
    const viewer = await person('viewer-fin');
    const outsider = await person('outsider-fin');

    const org = await createOrg(rtFull, asUser(owner.userId), 'Materials Finance Org');
    const otherOrg = await createOrg(rtFull, asUser(outsider.userId), 'Other Org');

    await inviteAndJoin(org.orgId, owner.userId, adminUser, 'admin');
    await inviteAndJoin(org.orgId, owner.userId, pmMember, 'member');
    await inviteAndJoin(org.orgId, owner.userId, plainMember, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    // Create Finance stock item and seed closed August 2026 period: 20 units @ 250,000 VND (5,000,000 total).
    const stockItem = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'THEP-10',
      name: 'Thép phi 10',
      unit: 'cây',
      stockAccount: '156',
      trade: 'goods',
    });
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type)
       VALUES ($1, $2, '2026-08-10', '20', 'manual')`,
      [org.orgId, stockItem.id],
    );
    await seedClosedStockPeriod(org.orgId, stockItem.id, '2026-08', '20', '5000000', '250000');

    // Create two projects: projA owned by pmMember (VND), projB owned by owner (private, VND), projUsd (USD).
    const projA = {
      id: (
        await execFull<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
          name: 'Công trình A',
          ownerUserId: pmMember.userId,
          budgetAmount: '10000000',
          budgetCurrency: 'VND',
        })
      ).projectId,
    };
    const projB = {
      id: (
        await execFull<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
          name: 'Dự án riêng tư B',
          visibility: 'private',
          budgetAmount: '10000000',
          budgetCurrency: 'VND',
        })
      ).projectId,
    };
    const projUsd = {
      id: (
        await execFull<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
          name: 'Export Site USD',
          budgetAmount: '1000',
          budgetCurrency: 'USD',
        })
      ).projectId,
    };

    // 1. finance_catalog reads live items, warehouses, onHand=20, unitCost=250000, provisional=true for 2026-09.
    const catalog = await queryFull<ProjectMaterialFinanceCatalogResult>(
      org.orgId,
      owner.userId,
      'projects.material.finance_catalog',
      { projectId: projA.id, month: '2026-09' },
    );
    expect(catalog.financeEnabled).toBe(true);
    expect(catalog.canDirectStockWrite).toBe(true);
    const catItem = catalog.items.find((i) => i.id === stockItem.id);
    expect(catItem).toBeDefined();
    expect(catItem?.onHand).toBe('20');
    expect(catItem?.unitCost).toBe('250000');
    expect(catItem?.provisional).toBe(true);

    // 2. Non-admin project owner (pmMember) gets 403 on direct finance_stock issue.
    await expectErrorCode(
      execFull(org.orgId, pmMember.userId, 'projects.material.issue', {
        projectId: projA.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-09-05',
        quantity: '4',
      }),
      'PROJECT_MATERIAL_FINANCE_STOCK_FORBIDDEN',
    );

    // 3. Owner issues 4 units directly from Finance warehouse -> stock onHand drops 20 -> 16, cost = 1,000,000 (provisional).
    const directIssue = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projA.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-09-05',
        quantity: '4',
        note: 'Xuất trực tiếp kho chính',
      },
    );
    expect(directIssue.issue.sourceKind).toBe('finance_stock');
    expect(directIssue.issue.financeStockMoveId).toBeTruthy();
    expect(directIssue.issue.unitCost).toBe('250000.0000');
    expect(directIssue.issue.unitCostProvisional).toBe(true);
    expect(directIssue.issue.netCostAmount).toBe('1000000.0000');
    expect(directIssue.marginSummary.materialCostAmount).toBe('1000000.0000');
    expect(directIssue.marginSummary.hasProvisionalMaterialCost).toBe(true);

    // Zero project_expense rows created.
    const expCheck = await queryFull<ProjectExpenseListResult>(org.orgId, owner.userId, 'projects.expense.list', {
      projectId: projA.id,
    });
    expect(expCheck.expenses).toHaveLength(0);

    // Finance stock onHand is now 16.
    const stockItemsAfterDirect = await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {});
    expect(stockItemsAfterDirect.find((i) => i.id === stockItem.id)?.onHand).toBe('16');

    // update_manual on Finance-linked row is rejected with 409.
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.update_manual', {
        projectId: projA.id,
        issueId: directIssue.issue.id,
        unitCost: '100000',
      }),
      'PROJECT_MATERIAL_FINANCE_LINKED_IMMUTABLE',
    );

    // 4. Admin records a separate Finance outbound stock move (-3), then pmMember links it via link_finance_move!
    const preRecordedOut = await execFull<{ id: string }>(org.orgId, adminUser.userId, 'finance.stock_move.record', {
      itemId: stockItem.id,
      date: '2026-09-06',
      quantity: '-3',
    });
    const pmCatalogWithMoves = await queryFull<ProjectMaterialFinanceCatalogResult>(
      org.orgId,
      pmMember.userId,
      'projects.material.finance_catalog',
      { projectId: projA.id, month: '2026-09', itemId: stockItem.id },
    );
    expect(pmCatalogWithMoves.canDirectStockWrite).toBe(false);
    expect(pmCatalogWithMoves.outboundMoves.some((m) => m.moveId === preRecordedOut.id)).toBe(true);
    expect(pmCatalogWithMoves.outboundMoves.some((m) => m.moveId === directIssue.issue.financeStockMoveId)).toBe(false);

    const linked = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      pmMember.userId,
      'projects.material.link_finance_move',
      {
        projectId: projA.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: preRecordedOut.id,
        note: 'Liên kết phiếu xuất kho của kế toán',
      },
    );
    expect(linked.issue.financeStockMoveId).toBe(preRecordedOut.id);
    expect(linked.issue.quantity).toBe('3');
    expect(linked.issue.netCostAmount).toBe('750000.0000');
    expect(linked.marginSummary.materialCostAmount).toBe('1750000.0000');

    // Org-wide uniqueness: attempting to link the same move again (even on projB) fails with 409!
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.link_finance_move', {
        projectId: projB.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: preRecordedOut.id,
      }),
      'PROJECT_MATERIAL_FINANCE_MOVE_ALREADY_LINKED',
    );

    // Inbound (+qty) move cannot be linked (422); reversed outbound move cannot be linked (409).
    const inboundMove = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_move.record', {
      itemId: stockItem.id,
      date: '2026-09-07',
      quantity: '2',
    });
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.link_finance_move', {
        projectId: projA.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: inboundMove.id,
      }),
      'PROJECT_MATERIAL_FINANCE_MOVE_NOT_OUTBOUND',
    );
    const revOutMove = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_move.record', {
      itemId: stockItem.id,
      date: '2026-09-07',
      quantity: '-1',
    });
    await execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
      moveId: revOutMove.id,
      reason: 'Nhập nhầm số lượng',
    });
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.link_finance_move', {
        projectId: projA.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: revOutMove.id,
      }),
      'PROJECT_MATERIAL_FINANCE_MOVE_REVERSED',
    );

    // 5. Partial return by admin syncs inbound +1 move to Finance stock!
    // Before return: onHand = 20 - 4 - 3 + 2 - 1 + 1 = 15.
    const adminReturn = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      adminUser.userId,
      'projects.material.return',
      {
        projectId: projA.id,
        issueId: directIssue.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-09-08',
        quantity: '1',
        returnNote: 'Trả thừa 1 cây thép',
      },
    );
    expect(adminReturn.financeSynced).toBe(true);
    expect(adminReturn.materialReturn.financeReturnMoveId).toBeTruthy();
    expect(adminReturn.issue.netQuantity).toBe('3');
    // onHand restored 15 -> 16.
    const stockAfterReturn = await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {});
    expect(stockAfterReturn.find((i) => i.id === stockItem.id)?.onHand).toBe('16');

    // Non-admin pmMember explicit syncFinanceStock: true -> 403, default -> project-only return (financeSynced=false).
    await expectErrorCode(
      execFull(org.orgId, pmMember.userId, 'projects.material.return', {
        projectId: projA.id,
        issueId: linked.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-09-09',
        quantity: '1',
        syncFinanceStock: true,
      }),
      'PROJECT_MATERIAL_FINANCE_STOCK_FORBIDDEN',
    );
    const pmReturn = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      pmMember.userId,
      'projects.material.return',
      {
        projectId: projA.id,
        issueId: linked.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-09-09',
        quantity: '1',
      },
    );
    expect(pmReturn.financeSynced).toBe(false);
    expect(pmReturn.issue.netQuantity).toBe('2');

    // 6. Full void reversal by admin on a fresh Finance-linked issue reverses the Finance stock move!
    const voidableIssue = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projA.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-09-10',
        quantity: '2',
      },
    );
    const voidedRes = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projA.id,
        issueId: voidableIssue.issue.id,
        returnKind: 'void',
        returnedOn: '2026-09-10',
        returnNote: 'Hủy phiếu xuất sai công trình',
      },
    );
    expect(voidedRes.financeSynced).toBe(true);
    expect(voidedRes.issue.status).toBe('voided');
    expect(voidedRes.issue.netCostAmount).toBe('0.0000');

    // 7. Close 2026-09 stock period in Finance (four-eyes: admin proposes, owner approves with MFA) -> sync_finance_costs!
    const closeReq = await execFull<{ proposalId: string }>(
      org.orgId,
      adminUser.userId,
      'kernel.proposal.request',
      { command: 'finance.stock.close_period', input: { month: '2026-09' } },
    );
    const closeDetail = await queryFull<{ revision: number }>(
      org.orgId,
      owner.userId,
      'kernel.inbox.get',
      { id: closeReq.proposalId },
    );
    await execMfa(org.orgId, owner.userId, 'kernel.proposal.approve', {
      id: closeReq.proposalId,
      revision: closeDetail.revision,
    });

    const synced = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      org.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId: projA.id },
    );
    expect(zProjectMaterialSyncFinanceCostsResult.safeParse(synced).success).toBe(true);
    expect(synced.checkedCount).toBe(2);
    expect(synced.updatedCount).toBe(2);
    expect(synced.finalizedCount).toBe(2);
    expect(synced.stillProvisionalCount).toBe(0);
    expect(synced.marginSummary.hasProvisionalMaterialCost).toBe(false);
    // Net remaining across projA: directIssue (3) + linked (2) = 5 * 250,000 = 1,250,000 VND.
    expect(synced.marginSummary.materialCostAmount).toBe('1250000.0000');

    // 8. USD project requires FX exchangeRate when issuing from VND Finance stock (250,000 / 25,000 = 10 USD).
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.issue', {
        projectId: projUsd.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-10-05',
        quantity: '2',
      }),
      'PROJECT_MATERIAL_RATE_REQUIRED',
    );
    const usdIssued = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projUsd.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-10-05',
        quantity: '2',
        exchangeRate: '25000',
      },
    );
    expect(usdIssued.issue.currency).toBe('USD');
    expect(usdIssued.issue.unitCost).toBe('10.0000');
    expect(usdIssued.issue.netCostAmount).toBe('20.0000');

    // 9. returnedOn < issuedOn is rejected with 422 PROJECT_MATERIAL_RETURN_BEFORE_ISSUE.
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.return', {
        projectId: projUsd.id,
        issueId: usdIssued.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-10-04',
        quantity: '1',
      }),
      'PROJECT_MATERIAL_RETURN_BEFORE_ISSUE',
    );

    // 10. Non-admin link -> void (no Finance sync) releases finance_stock_move_id so it can be relinked to another project.
    const relinkableMove = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_move.record', {
      itemId: stockItem.id,
      date: '2026-10-06',
      quantity: '-1',
    });
    const wrongLink = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      pmMember.userId,
      'projects.material.link_finance_move',
      {
        projectId: projA.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: relinkableMove.id,
      },
    );
    const pmVoid = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      pmMember.userId,
      'projects.material.return',
      {
        projectId: projA.id,
        issueId: wrongLink.issue.id,
        returnKind: 'void',
        returnedOn: '2026-10-06',
        returnNote: 'Liên kết nhầm dự án',
      },
    );
    expect(pmVoid.financeSynced).toBe(false);
    expect(pmVoid.issue.status).toBe('voided');
    expect(pmVoid.issue.financeStockMoveId).toBeNull();

    // Relinking the same live Finance stock-out move to projB succeeds cleanly!
    const relinked = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.link_finance_move',
      {
        projectId: projB.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: relinkableMove.id,
      },
    );
    expect(relinked.issue.financeStockMoveId).toBe(relinkableMove.id);

    // 10b. Admin void with syncFinanceStock=false leaves Finance onHand unchanged, releases link, and allows relinking!
    const onHandBeforeAdminUnlink = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === stockItem.id)?.onHand;
    const adminUnlinkVoid = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projB.id,
        issueId: relinked.issue.id,
        returnKind: 'void',
        returnedOn: '2026-10-06',
        syncFinanceStock: false,
        returnNote: 'Gỡ liên kết để gắn sang dự án đúng',
      },
    );
    expect(adminUnlinkVoid.financeSynced).toBe(false);
    expect(adminUnlinkVoid.issue.status).toBe('voided');
    expect(adminUnlinkVoid.issue.financeStockMoveId).toBeNull();
    const onHandAfterAdminUnlink = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === stockItem.id)?.onHand;
    expect(onHandAfterAdminUnlink).toBe(onHandBeforeAdminUnlink);
    const relinkedAgain = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.link_finance_move',
      {
        projectId: projA.id,
        financeStockItemId: stockItem.id,
        financeStockMoveId: relinkableMove.id,
      },
    );
    expect(relinkedAgain.issue.financeStockMoveId).toBe(relinkableMove.id);

    // 11. Accountant reverses Finance moves directly -> admin void & full_return succeed with financeSynced=false and zero double-return!
    const revIssueVoid = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projB.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-10-07',
        quantity: '2',
      },
    );
    const revIssueFull = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projB.id,
        sourceKind: 'finance_stock',
        financeStockItemId: stockItem.id,
        issuedOn: '2026-10-07',
        quantity: '1',
      },
    );
    await execFull(org.orgId, adminUser.userId, 'finance.stock_move.reverse', {
      moveId: revIssueVoid.issue.financeStockMoveId!,
      reason: 'Kế toán đảo trực tiếp trên sổ kho',
    });
    await execFull(org.orgId, adminUser.userId, 'finance.stock_move.reverse', {
      moveId: revIssueFull.issue.financeStockMoveId!,
      reason: 'Kế toán đảo trực tiếp trước khi dự án hoàn nhập',
    });
    const onHandAfterFinanceRev = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === stockItem.id)?.onHand;

    const voidAfterFinRev = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projB.id,
        issueId: revIssueVoid.issue.id,
        returnKind: 'void',
        returnedOn: '2026-10-08',
      },
    );
    expect(voidAfterFinRev.financeSynced).toBe(false);
    expect(voidAfterFinRev.issue.status).toBe('voided');

    const fullAfterFinRev = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projB.id,
        issueId: revIssueFull.issue.id,
        returnKind: 'full_return',
        returnedOn: '2026-10-08',
      },
    );
    expect(fullAfterFinRev.financeSynced).toBe(false);
    expect(fullAfterFinRev.issue.status).toBe('fully_returned');

    // Finance stock onHand must remain unchanged (zero double-return inbound moves).
    const onHandAfterProjectReturns = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === stockItem.id)?.onHand;
    expect(onHandAfterProjectReturns).toBe(onHandAfterFinanceRev);

    // 12. Retainer month-end console includes net material cost in totalCostAmount & netMarginAmount.
    const retainerProj = {
      id: (
        await execFull<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
          name: 'Bảo trì Retainer 2026-10',
          billingMode: 'retainer',
          budgetCurrency: 'VND',
          budgetAmount: '10000000',
          budgetHours: '40',
        })
      ).projectId,
    };
    await execFull(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId: retainerProj.id,
      cadence: 'monthly',
      hoursCap: '40.00',
      feeAmount: '10000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
    });
    await execFull<ProjectMaterialIssueMutateResult>(org.orgId, owner.userId, 'projects.material.issue', {
      projectId: retainerProj.id,
      sourceKind: 'manual',
      itemName: 'Vật tư bảo trì định kỳ',
      unit: 'bộ',
      issuedOn: '2026-10-10',
      quantity: '2',
      unitCost: '750000',
    });
    const retainerConsole = await queryFull<ProjectRetainerMonthEndConsoleResult>(
      org.orgId,
      owner.userId,
      'projects.retainer.month_end_console',
      { billingMonth: '2026-10' },
    );
    const retainerRow = retainerConsole.rows.find((r) => r.projectId === retainerProj.id);
    expect(retainerRow).toBeDefined();
    expect(retainerRow?.totalCostAmount).toBe('1500000');
    expect(retainerRow?.netMarginAmount).toBe('8500000');

    // 13. RBAC & RLS isolation: plainMember & viewer get 403; non-member on private projB & cross-org get 404.
    await expectErrorCode(
      queryFull(org.orgId, plainMember.userId, 'projects.material.list', { projectId: projA.id }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      queryFull(org.orgId, viewer.userId, 'projects.material.list', { projectId: projA.id }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      queryFull(org.orgId, pmMember.userId, 'projects.material.list', { projectId: projB.id }),
      'PROJECT_NOT_FOUND',
    );
    await expectErrorCode(
      queryFull(otherOrg.orgId, outsider.userId, 'projects.material.list', { projectId: projA.id }),
      'PROJECT_NOT_FOUND',
    );

    // 14. Regression (#11659): partial material return writes source_type='manual_return' linked via
    //     return_of_move_id so reversing the original stock-out is blocked for owner, private-project
    //     non-member `member`, and even while `projects` is switched off (`apps_off`); direct Finance
    //     return_of_move_id calls also enforce cumulative over-return and reversal blocking in SQL.
    const isolatedItem = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'THEP-16',
      name: 'Thép phi 16 (Regression #11659)',
      unit: 'cây',
      stockAccount: '156',
      trade: 'goods',
    });
    // Issue 10 units on PRIVATE project projB (pmMember & plainMember are NOT members of projB).
    const issued10 = await execFull<ProjectMaterialIssueMutateResult>(
      org.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projB.id,
        sourceKind: 'finance_stock',
        financeStockItemId: isolatedItem.id,
        issuedOn: '2026-10-12',
        quantity: '10',
        note: 'Xuất 10 cây kiểm tra chặn đảo sau hoàn nhập một phần (#11659)',
      },
    );
    expect(issued10.issue.financeStockMoveId).toBeTruthy();
    const onHandAfterIssue10 = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandAfterIssue10).toBe('-10');

    const partialRet4 = await execFull<ProjectMaterialReturnResult>(
      org.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projB.id,
        issueId: issued10.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-10-13',
        quantity: '4',
        returnNote: 'Hoàn nhập 4 cây dư thừa',
      },
    );
    expect(partialRet4.financeSynced).toBe(true);
    expect(partialRet4.materialReturn.financeReturnMoveId).toBeTruthy();
    const movesAfterPartial4 = await queryFull<
      Array<{ id: string; source: string; returnOfMoveId: string | null }>
    >(org.orgId, owner.userId, 'finance.stock_move.list', { itemId: isolatedItem.id });
    expect(
      movesAfterPartial4.find((m) => m.id === partialRet4.materialReturn.financeReturnMoveId),
    ).toMatchObject({
      source: 'manual_return',
      returnOfMoveId: issued10.issue.financeStockMoveId,
    });
    const onHandAfterPartial4 = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandAfterPartial4).toBe('-6');

    // Direct Finance reversal of the original 10-unit stock-out is rejected for owner AND for a non-member
    // of private projB (plainMember), proving enforcement does not depend on private-project RLS.
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
        moveId: issued10.issue.financeStockMoveId!,
        reason: 'Thử đảo toàn bộ lần xuất 10 cây sau khi đã hoàn nhập 4 cây',
      }),
      'STOCK_MOVE_HAS_RETURN',
    );
    await expectErrorCode(
      execFull(org.orgId, plainMember.userId, 'finance.stock_move.reverse', {
        moveId: issued10.issue.financeStockMoveId!,
        reason: 'Thành viên ngoài dự án riêng tư thử đảo lần xuất đã hoàn nhập một phần',
      }),
      'STOCK_MOVE_HAS_RETURN',
    );
    // Turning the Projects app OFF (`apps_off`) must STILL block reversing the original stock-out!
    await execMfa(org.orgId, owner.userId, 'kernel.org.set_app', { module: 'projects', enabled: false });
    try {
      await expectErrorCode(
        execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
          moveId: issued10.issue.financeStockMoveId!,
          reason: 'Thử đảo lần xuất khi đã tắt ứng dụng Dự án',
        }),
        'STOCK_MOVE_HAS_RETURN',
      );
    } finally {
      await execMfa(org.orgId, owner.userId, 'kernel.org.set_app', { module: 'projects', enabled: true });
    }
    // Full void via Projects is also rejected after partial return.
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.return', {
        projectId: projB.id,
        issueId: issued10.issue.id,
        returnKind: 'void',
        returnedOn: '2026-10-13',
      }),
      'PROJECT_MATERIAL_CANNOT_VOID_AFTER_PARTIAL_RETURN',
    );
    // Direct over-return against the original 10-unit stock-out (only 6 remaining) is rejected,
    // as are back-dated returns before orig.move_date and returns targeting non-outbound moves.
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.record', {
        itemId: isolatedItem.id,
        date: '2026-10-13',
        quantity: '7',
        returnOfMoveId: issued10.issue.financeStockMoveId!,
      }),
      'STOCK_RETURN_EXCEEDS',
    );
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.record', {
        itemId: isolatedItem.id,
        date: '2026-10-11',
        quantity: '1',
        returnOfMoveId: issued10.issue.financeStockMoveId!,
      }),
      'STOCK_RETURN_BEFORE_ORIGINAL',
    );
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.record', {
        itemId: isolatedItem.id,
        date: '2026-10-13',
        quantity: '1',
        returnOfMoveId: partialRet4.materialReturn.financeReturnMoveId!,
      }),
      'STOCK_RETURN_INVALID_ORIGINAL',
    );

    // Warehouse on-hand remains strictly -6 (zero +4 inventory inflation).
    const onHandStillExact = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandStillExact).toBe('-6');

    // Reversing the 4-unit return first clears live returns, after which reversing the 10-unit issue restores onHand to 0.
    await execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
      moveId: partialRet4.materialReturn.financeReturnMoveId!,
      reason: 'Đảo lần hoàn nhập 4 cây trước',
    });
    const onHandAfterReturnUndo = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandAfterReturnUndo).toBe('-10');

    await execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
      moveId: issued10.issue.financeStockMoveId!,
      reason: 'Đảo lần xuất gốc 10 cây sau khi đã đảo hết lần hoàn nhập',
    });
    const onHandRestoredZero = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandRestoredZero).toBe('0');
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.record', {
        itemId: isolatedItem.id,
        date: '2026-10-13',
        quantity: '1',
        returnOfMoveId: issued10.issue.financeStockMoveId!,
      }),
      'STOCK_RETURN_REVERSED',
    );

    // Direct Finance manual_return persistence: recording two partial returns directly via
    // finance.stock_move.record with returnOfMoveId enforces cumulative <= |orig|, blocks reversal,
    // and prevents Projects from linking the already-partially-returned manual stock-out whole.
    const directOut10 = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_move.record', {
      itemId: isolatedItem.id,
      date: '2026-10-14',
      quantity: '-10',
    });
    const directRet6 = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_move.record', {
      itemId: isolatedItem.id,
      date: '2026-10-14',
      quantity: '6',
      returnOfMoveId: directOut10.id,
    });
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'projects.material.link_finance_move', {
        projectId: projA.id,
        financeStockItemId: isolatedItem.id,
        financeStockMoveId: directOut10.id,
      }),
      'PROJECT_MATERIAL_FINANCE_MOVE_HAS_RETURN',
    );
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.record', {
        itemId: isolatedItem.id,
        date: '2026-10-14',
        quantity: '5',
        returnOfMoveId: directOut10.id,
      }),
      'STOCK_RETURN_EXCEEDS',
    );
    await expectErrorCode(
      execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
        moveId: directOut10.id,
        reason: 'Chặn đảo khi có manual_return trực tiếp',
      }),
      'STOCK_MOVE_HAS_RETURN',
    );
    await execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
      moveId: directRet6.id,
      reason: 'Đảo manual_return trước',
    });
    await execFull(org.orgId, owner.userId, 'finance.stock_move.reverse', {
      moveId: directOut10.id,
      reason: 'Đảo phiếu xuất sau khi đảo manual_return',
    });
    const onHandFinalZero = (
      await queryFull<StockItem[]>(org.orgId, owner.userId, 'finance.stock_item.list', {})
    ).find((i) => i.id === isolatedItem.id)?.onHand;
    expect(onHandFinalZero).toBe('0');
  });

  it('records and syncs exact per-move FIFO material costs across two projects before and after month close (#11700)', async () => {
    const owner = await person('fifo-owner');
    const member = await person('fifo-member');
    const fifoOrg = await createOrg(rtFull, asUser(owner.userId), 'FIFO Projects Org');
    await inviteAndJoin(fifoOrg.orgId, owner.userId, member, 'member');

    const [le] = await adminQuery<{ id: string }>(
      'SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
      [fifoOrg.orgId],
    );
    const entityId = le!.id;
    const [supplier] = await adminQuery<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'NCC FIFO', 'organization') RETURNING id::text AS id",
      [fifoOrg.orgId],
    );

    await execMfa(fifoOrg.orgId, owner.userId, 'finance.stock_costing.set', {
      legalEntityId: entityId,
      fiscalYear: 2026,
      method: 'fifo',
    });

    const fifoItem = await execFull<{ id: string }>(fifoOrg.orgId, owner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: entityId,
      code: 'CAP-FIFO',
      name: 'Cáp điện FIFO (#11700)',
      unit: 'cuộn',
      stockAccount: '156',
      trade: 'goods',
    });

    // Seed two distinct FIFO purchase layers in 2026-01:
    // Layer 1: 10 rolls @ 100,000 VND (1,000,000)
    // Layer 2: 10 rolls @ 150,000 VND (1,500,000)
    const seedFifoPurchase = async (invNo: string, date: string, qty: string, amount: string) => {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL session_replication_role = replica');
        const { rows: docs } = await client.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'FF', $4, $5, $6, 0, $6, 'purchase') RETURNING id::text AS id`,
          [fifoOrg.orgId, entityId, supplier!.id, invNo, date, amount],
        );
        const docId = docs[0]!.id;
        await client.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, unit, quantity, amount, debit_account)
           VALUES ($1, $2, $3, 1, 'Cáp điện FIFO', 'cuộn', $4, $5, '156')`,
          [fifoOrg.orgId, entityId, docId, qty, amount],
        );
        await client.query(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1, $2, $3, $4, $5, 'document_line', $6, 1, 1)`,
          [fifoOrg.orgId, entityId, fifoItem.id, date, qty, docId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        await client.end();
      }
    };

    await seedFifoPurchase('000001', '2026-01-02', '10', '1000000');
    await seedFifoPurchase('000002', '2026-01-04', '10', '1500000');

    // Two projects each with 1,200,000 VND budget:
    // - Project A draws Layer 1 (10 * 100,000 = 1,000,000 VND -> 83.33% warning_80, positive margin +200,000).
    // - Project B draws Layer 2 (10 * 150,000 = 1,500,000 VND -> 125% over_100, negative margin -300,000).
    // Under the old monthly-average bug (125,000 VND), BOTH projects would wrongly report 1,250,000 (over_100)!
    const projLow = (
      await execFull<{ projectId: string }>(fifoOrg.orgId, owner.userId, 'projects.project.create', {
        name: 'FIFO Project Layer 1',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '1200000',
      })
    ).projectId;
    const projHigh = (
      await execFull<{ projectId: string }>(fifoOrg.orgId, owner.userId, 'projects.project.create', {
        name: 'FIFO Project Layer 2',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '1200000',
      })
    ).projectId;

    const issueLow = await execFull<ProjectMaterialIssueMutateResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projLow,
        sourceKind: 'finance_stock',
        financeStockItemId: fifoItem.id,
        issuedOn: '2026-01-10',
        quantity: '10',
      },
    );
    const issueHigh = await execFull<ProjectMaterialIssueMutateResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.issue',
      {
        projectId: projHigh,
        sourceKind: 'finance_stock',
        financeStockItemId: fifoItem.id,
        issuedOn: '2026-01-12',
        quantity: '10',
      },
    );

    expect(issueLow.issue.unitCost).toBe('100000.0000');
    expect(issueLow.issue.netCostAmount).toBe('1000000.0000');
    expect(issueLow.marginSummary.materialCostAmount).toBe('1000000.0000');
    expect(issueLow.marginSummary.grossMarginAmount).toBe('200000.0000');
    expect(issueLow.marginSummary.costAlertTier).toBe('warning_80');
    expect(issueLow.marginSummary.marginStatus).not.toBe('negative');

    expect(issueHigh.issue.unitCost).toBe('150000.0000');
    expect(issueHigh.issue.netCostAmount).toBe('1500000.0000');
    expect(issueHigh.marginSummary.materialCostAmount).toBe('1500000.0000');
    expect(issueHigh.marginSummary.grossMarginAmount).toBe('-300000.0000');
    expect(issueHigh.marginSummary.costAlertTier).toBe('over_100');
    expect(issueHigh.marginSummary.marginStatus).toBe('negative');

    // Pre-close sync_finance_costs keeps exact per-move FIFO costs (never overwrites with monthly average 125,000).
    const preSyncLow = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId: projLow },
    );
    expect(preSyncLow.updatedCount).toBe(0);
    expect(preSyncLow.stillProvisionalCount).toBe(1);

    const preSyncHigh = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId: projHigh },
    );
    expect(preSyncHigh.updatedCount).toBe(0);
    expect(preSyncHigh.stillProvisionalCount).toBe(1);

    // Close Month 1 (2026-01) through Finance proposal + MFA approval.
    const closeProp = await execFull<{ proposalId: string }>(
      fifoOrg.orgId,
      member.userId,
      'kernel.proposal.request',
      {
        command: 'finance.stock.close_period',
        input: { month: '2026-01', legalEntityId: entityId },
      },
    );
    const closeDetail = await queryFull<{ revision: number }>(
      fifoOrg.orgId,
      owner.userId,
      'kernel.inbox.get',
      { id: closeProp.proposalId },
    );
    await execMfa(fifoOrg.orgId, owner.userId, 'kernel.proposal.approve', {
      id: closeProp.proposalId,
      revision: closeDetail.revision,
    });

    // Post-close sync_finance_costs finalizes BOTH projects at their exact per-move FIFO costs (100,000 and 150,000).
    const postSyncLow = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId: projLow },
    );
    expect(postSyncLow.finalizedCount).toBe(1);
    expect(postSyncLow.stillProvisionalCount).toBe(0);
    expect(postSyncLow.marginSummary.materialCostAmount).toBe('1000000.0000');
    expect(postSyncLow.marginSummary.grossMarginAmount).toBe('200000.0000');
    expect(postSyncLow.marginSummary.costAlertTier).toBe('warning_80');
    expect(postSyncLow.marginSummary.marginStatus).not.toBe('negative');

    const postSyncHigh = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId: projHigh },
    );
    expect(postSyncHigh.finalizedCount).toBe(1);
    expect(postSyncHigh.stillProvisionalCount).toBe(0);
    expect(postSyncHigh.marginSummary.materialCostAmount).toBe('1500000.0000');
    expect(postSyncHigh.marginSummary.grossMarginAmount).toBe('-300000.0000');
    expect(postSyncHigh.marginSummary.costAlertTier).toBe('over_100');
    expect(postSyncHigh.marginSummary.marginStatus).toBe('negative');

    const lowDetail = await queryFull<ProjectMaterialGetResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.get',
      { projectId: projLow, issueId: issueLow.issue.id },
    );
    const highDetail = await queryFull<ProjectMaterialGetResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.get',
      { projectId: projHigh, issueId: issueHigh.issue.id },
    );
    expect(lowDetail.issue.unitCost).toBe('100000.0000');
    expect(lowDetail.issue.unitCostProvisional).toBe(false);
    expect(highDetail.issue.unitCost).toBe('150000.0000');
    expect(highDetail.issue.unitCostProvisional).toBe(false);

    // Requirement 2 (#11700): Non-void projects.material.return in Month 2 (2026-02) after exhausted
    // closed Month 1 (closing_quantity = 0) links via manual_return + return_of_move_id and closes
    // Month 2 cleanly at projLow's exact 100,000 FIFO cost (Dr 156 400,000 / Cr 632 400,000, zero STOCK_CLOSE_UNPRICED).
    const m2Return = await execFull<ProjectMaterialReturnResult>(
      fifoOrg.orgId,
      owner.userId,
      'projects.material.return',
      {
        projectId: projLow,
        issueId: issueLow.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-02-05',
        quantity: '4',
        returnNote: 'Hoàn nhập 4 cuộn thừa sau kỳ đóng kho hết tồn (#11700)',
      },
    );
    expect(m2Return.financeSynced).toBe(true);
    expect(m2Return.materialReturn.financeReturnMoveId).toBeTruthy();
    expect(m2Return.issue.netCostAmount).toBe('600000.0000');

    const closePropM2 = await execFull<{ proposalId: string }>(
      fifoOrg.orgId,
      member.userId,
      'kernel.proposal.request',
      {
        command: 'finance.stock.close_period',
        input: { month: '2026-02', legalEntityId: entityId },
      },
    );
    const closeDetailM2 = await queryFull<{ revision: number }>(
      fifoOrg.orgId,
      owner.userId,
      'kernel.inbox.get',
      { id: closePropM2.proposalId },
    );
    const closedM2 = await execMfa<{ journalEntryId: string; periodId: string }>(
      fifoOrg.orgId,
      owner.userId,
      'kernel.proposal.approve',
      {
        id: closePropM2.proposalId,
        revision: closeDetailM2.revision,
      },
    );
    const glM2 = await adminQuery<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [fifoOrg.orgId, closedM2.journalEntryId],
    );
    expect(glM2).toEqual([
      { account_code: '156', debit: '400000', credit: '0' },
      { account_code: '632', debit: '0', credit: '400000' },
    ]);
    const layersM2 = await adminQuery<{ source_move_id: string | null; remaining_quantity: string; remaining_value: string }>(
      'SELECT source_move_id::text AS source_move_id, remaining_quantity::text AS remaining_quantity, remaining_value::text AS remaining_value FROM ludy_finance.stock_period_layer WHERE org_id = $1 AND period_id = $2',
      [fifoOrg.orgId, closedM2.periodId],
    );
    expect(layersM2).toHaveLength(1);
    expect(layersM2[0]?.source_move_id).toBe(m2Return.materialReturn.financeReturnMoveId);
    expect(Number(layersM2[0]?.remaining_quantity)).toBe(4);
    expect(Number(layersM2[0]?.remaining_value)).toBe(400000);

    // Same end-to-end closed-exhausted-month projects.material.return under default monthly_weighted_average.
    const wOwner = await person('wavg-owner');
    const wMember = await person('wavg-member');
    const wOrg = await createOrg(rtFull, asUser(wOwner.userId), 'WAVG Closed Return Org');
    await inviteAndJoin(wOrg.orgId, wOwner.userId, wMember, 'member');
    const [wLe] = await adminQuery<{ id: string }>(
      'SELECT id::text AS id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default LIMIT 1',
      [wOrg.orgId],
    );
    const wEntityId = wLe!.id;
    const [wSupplier] = await adminQuery<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'NCC WAVG', 'organization') RETURNING id::text AS id",
      [wOrg.orgId],
    );
    const wItem = await execFull<{ id: string }>(wOrg.orgId, wOwner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: wEntityId,
      code: 'GACH-WAVG',
      name: 'Gạch WAVG (#11700)',
      unit: 'hộp',
      stockAccount: '156',
      trade: 'goods',
    });
    {
      const client = new pg.Client({ connectionString: adminUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL session_replication_role = replica');
        const { rows: docs } = await client.query<{ id: string }>(
          `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
           VALUES ($1, $2, $3, 'WW', '000001', '2026-01-02', '1000000', 0, '1000000', 'purchase') RETURNING id::text AS id`,
          [wOrg.orgId, wEntityId, wSupplier!.id],
        );
        const docId = docs[0]!.id;
        await client.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, legal_entity_id, document_id, line_no, description, unit, quantity, amount, debit_account)
           VALUES ($1, $2, $3, 1, 'Gạch WAVG', 'hộp', '10', '1000000', '156')`,
          [wOrg.orgId, wEntityId, docId],
        );
        await client.query(
          `INSERT INTO ludy_finance.stock_move (org_id, legal_entity_id, item_id, move_date, quantity, source_type, document_id, line_no, line_attempt)
           VALUES ($1, $2, $3, '2026-01-02', '10', 'document_line', $4, 1, 1)`,
          [wOrg.orgId, wEntityId, wItem.id, docId],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        await client.end();
      }
    }
    const wProj = (
      await execFull<{ projectId: string }>(wOrg.orgId, wOwner.userId, 'projects.project.create', {
        name: 'WAVG Closed Return Project',
        billingMode: 'fixed_fee',
        budgetCurrency: 'VND',
        budgetAmount: '2000000',
      })
    ).projectId;
    const wIssue = await execFull<ProjectMaterialIssueMutateResult>(
      wOrg.orgId,
      wOwner.userId,
      'projects.material.issue',
      {
        projectId: wProj,
        sourceKind: 'finance_stock',
        financeStockItemId: wItem.id,
        issuedOn: '2026-01-10',
        quantity: '10',
      },
    );
    const wClose1 = await execFull<{ proposalId: string }>(
      wOrg.orgId,
      wMember.userId,
      'kernel.proposal.request',
      { command: 'finance.stock.close_period', input: { month: '2026-01', legalEntityId: wEntityId } },
    );
    const wDetail1 = await queryFull<{ revision: number }>(
      wOrg.orgId,
      wOwner.userId,
      'kernel.inbox.get',
      { id: wClose1.proposalId },
    );
    await execMfa(wOrg.orgId, wOwner.userId, 'kernel.proposal.approve', {
      id: wClose1.proposalId,
      revision: wDetail1.revision,
    });

    const wRet = await execFull<ProjectMaterialReturnResult>(
      wOrg.orgId,
      wOwner.userId,
      'projects.material.return',
      {
        projectId: wProj,
        issueId: wIssue.issue.id,
        returnKind: 'partial_return',
        returnedOn: '2026-02-06',
        quantity: '3',
        returnNote: 'Hoàn nhập 3 hộp thừa sau kỳ đóng bình quân hết tồn (#11700)',
      },
    );
    expect(wRet.financeSynced).toBe(true);

    const wClose2 = await execFull<{ proposalId: string }>(
      wOrg.orgId,
      wMember.userId,
      'kernel.proposal.request',
      { command: 'finance.stock.close_period', input: { month: '2026-02', legalEntityId: wEntityId } },
    );
    const wDetail2 = await queryFull<{ revision: number }>(
      wOrg.orgId,
      wOwner.userId,
      'kernel.inbox.get',
      { id: wClose2.proposalId },
    );
    const wClosed2 = await execMfa<{ journalEntryId: string }>(
      wOrg.orgId,
      wOwner.userId,
      'kernel.proposal.approve',
      { id: wClose2.proposalId, revision: wDetail2.revision },
    );
    const wGl2 = await adminQuery<{ account_code: string; debit: string; credit: string }>(
      'SELECT account_code, debit::bigint::text AS debit, credit::bigint::text AS credit FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2 ORDER BY account_code',
      [wOrg.orgId, wClosed2.journalEntryId],
    );
    expect(wGl2).toEqual([
      { account_code: '156', debit: '300000', credit: '0' },
      { account_code: '632', debit: '0', credit: '300000' },
    ]);
  });

  it('books closed-period issues and returns on the effective Finance date despite 501 newer moves, and fails closed when unverified (#11802)', async () => {
    const owner = await person('closed-date-owner');
    const org = await createOrg(rtFull, asUser(owner.userId), 'Closed Date Org');
    const item = await execFull<{ id: string }>(org.orgId, owner.userId, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId: null,
      code: 'XM-CLOSED',
      name: 'Xi măng kỳ đã đóng',
      unit: 'bao',
      stockAccount: '156',
      trade: 'goods',
    });
    const { projectId } = await execFull<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Công trình kỳ đã đóng',
      budgetAmount: '10000000',
      budgetCurrency: 'VND',
    });
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type)
       VALUES ($1, $2, '2026-08-10', '24', 'manual')`,
      [org.orgId, item.id],
    );
    const issue = (runtime: Runtime, issuedOn: string) =>
      runtime.execute<ProjectMaterialIssueMutateResult>(
        'projects.material.issue',
        { projectId, sourceKind: 'finance_stock', financeStockItemId: item.id, issuedOn, quantity: '4' },
        { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      );
    const beforeClose = await issue(rtFull, '2026-08-12');
    expect(beforeClose.issue.issuedOn).toBe('2026-08-12');

    // Close August at 20 bags @ 250,000, then put 501 moves on a later date than any move the test records.
    await seedClosedStockPeriod(org.orgId, item.id, '2026-08', '20', '5000000', '250000');
    await adminQuery(
      `INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type)
       SELECT $1::uuid, $2::uuid, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 2, 1, 'manual'
       FROM pg_catalog.generate_series(1, 501)`,
      [org.orgId, item.id],
    );
    const moveDate = async (moveId: string) =>
      (
        await adminQuery<{ move_date: string }>(
          'SELECT move_date::text AS move_date FROM ludy_finance.stock_move WHERE org_id = $1 AND id = $2',
          [org.orgId, moveId],
        )
      )[0]!.move_date;
    const moveCount = async () =>
      (
        await adminQuery<{ n: number }>(
          'SELECT pg_catalog.count(*)::int AS n FROM ludy_finance.stock_move WHERE org_id = $1',
          [org.orgId],
        )
      )[0]!.n;

    // Issue dated in the closed month: issued_on follows the move and the cost stays provisional (open month).
    const advanced = await issue(rtFull, '2026-08-20');
    const advancedDate = await moveDate(advanced.issue.financeStockMoveId!);
    expect(advancedDate > '2026-08-31').toBe(true);
    expect(advanced.issue.issuedOn).toBe(advancedDate);
    expect(advanced.issue.unitCostProvisional).toBe(true);

    // A row the old fallback left on the closed month is not finalized from that month's cost.
    await adminQuery(
      "UPDATE ludy_projects.project_material_issue SET issued_on = '2026-08-20' WHERE org_id = $1 AND id = $2",
      [org.orgId, advanced.issue.id],
    );
    const synced = await execFull<ProjectMaterialSyncFinanceCostsResult>(
      org.orgId,
      owner.userId,
      'projects.material.sync_finance_costs',
      { projectId, issueIds: [advanced.issue.id] },
    );
    expect(synced.checkedCount).toBe(1);
    expect(synced.finalizedCount).toBe(0);
    expect(synced.stillProvisionalCount).toBe(1);
    const healed = await queryFull<ProjectMaterialGetResult>(org.orgId, owner.userId, 'projects.material.get', {
      projectId,
      issueId: advanced.issue.id,
    });
    expect(healed.issue.issuedOn).toBe(advancedDate);
    expect(healed.issue.unitCost).toBe(advanced.issue.unitCost);

    // The original stock-out is older than the latest 500 moves: the return still finds it, and is dated as booked.
    const returned = await execFull<ProjectMaterialReturnResult>(org.orgId, owner.userId, 'projects.material.return', {
      projectId,
      issueId: beforeClose.issue.id,
      returnKind: 'partial_return',
      returnedOn: '2026-08-15',
      quantity: '1',
    });
    expect(returned.financeSynced).toBe(true);
    const returnDate = await moveDate(returned.materialReturn.financeReturnMoveId!);
    expect(returnDate > '2026-08-31').toBe(true);
    expect(returned.materialReturn.returnedOn).toBe(returnDate);

    // A void carries the date of the Finance reversal, not the typed one.
    const toVoid = await issue(rtFull, '2026-09-02');
    const voided = await execFull<ProjectMaterialReturnResult>(org.orgId, owner.userId, 'projects.material.return', {
      projectId,
      issueId: toVoid.issue.id,
      returnKind: 'void',
      returnedOn: '2026-09-03',
    });
    expect(voided.materialReturn.returnedOn).toBe(await moveDate(voided.materialReturn.financeReturnMoveId!));
    expect(voided.materialReturn.returnedOn > '2026-09-03').toBe(true);

    // When Finance cannot show the created move, the issue is refused and the nested Finance move rolls back.
    const shipped = ['kernel', 'projects', 'finance'] as const;
    const rtBlind = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands, ...financeCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries.map((q) => (q.name === 'finance.stock_move.list' ? { ...q, handler: async () => [] } : q)),
      ],
    });
    const before = await moveCount();
    await expectErrorCode(issue(rtBlind, '2026-08-20'), 'PROJECT_MATERIAL_FINANCE_MOVE_UNVERIFIED');
    expect(await moveCount()).toBe(before);
  });
});
