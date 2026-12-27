// SPDX-License-Identifier: AGPL-3.0-only
// Wave 41B Slice 1 (#12551): Comprehensive PG17 DB integration tests for:
//   1. Project Site Material Delivery Receipts CRUD, validation, VND 0dp & USD 2dp decimal.js math,
//      BOQ line & site-log linking, currency parity, keyset cursor pagination, search & date filters.
//   2. Human-approved expense handoff: atomic project_expense (category: 'other'), zero-cost receipt
//      archived-BOQ rejection even when total_amount = 0, recordExpense=false path, rejection path
//      (sets decided_by/decided_at, no expense), locked-receipt guards, linked expense edit/delete lock,
//      and project currency-change lock.
//   3. BOQ consumption variance summary (revised vs approved/pending/rejected spend, overrun flags,
//      unallocated spend).
//   4. Cross-module evidence & BOQ invalidation: all 6 site-log mutations freeze (409) when linked to
//      an approved receipt, bump updated_at on pending receipts (non-manager clean 403, never 42501),
//      and budget_line.delete bumps updated_at on affected pending receipts before ON DELETE SET NULL.
//   5. PDPL free-text erasure across all 4 PII columns and offboarding export coverage.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectMaterialReceiptDecideResult,
  zProjectMaterialReceiptDeleteResult,
  zProjectMaterialReceiptDetail,
  zProjectMaterialReceiptListResult,
  zProjectMaterialReceiptMutateResult,
  zProjectMaterialReceiptSummaryResult,
  type ProjectBudgetLineMutateResult,
  type ProjectMaterialReceiptDecideResult,
  type ProjectMaterialReceiptDeleteResult,
  type ProjectMaterialReceiptDetail,
  type ProjectMaterialReceiptListResult,
  type ProjectMaterialReceiptMutateResult,
  type ProjectMaterialReceiptSummaryResult,
  type ProjectSiteLogMutateResult,
  type ProjectSiteLogPhotoUploadResult,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

async function expectErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.fail(`expected rejection with code ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(code);
  }
}

suite('Wave 41B Slice 1 (#12551): site material delivery receipts, BOQ variance & human-approved expense handoff', () => {
  const dbName = `ludy_test_w41b_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  type Person = { id: string; email: string };
  let owner: Person;
  let member: Person;
  let orgId = '';

  const asUser = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal1',
    sessionId: randomUUID(),
  });
  const asMfa = (who: Person): UserActor => ({
    type: 'user',
    userId: who.id,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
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

  async function createPerson(tag: string): Promise<Person> {
    const email = `${tag}-${randomUUID().slice(0, 8)}@example.com`;
    const id = await upsertIdentity(db, {
      issuer: 'https://issuer.w41b.example.com',
      subject: `sub-${tag}-${randomUUID().slice(0, 8)}`,
      email,
      name: `User ${tag}`,
    });
    return { id, email };
  }

  const exec = <T>(who: Person, command: string, input: unknown, targetOrgId = orgId) =>
    rt.execute<T>(command, input, { actor: asUser(who), orgId: targetOrgId, idempotencyKey: randomUUID() });

  const query = <T>(who: Person, name: string, input: unknown, targetOrgId = orgId) =>
    rt.query<T>(name, input, { actor: asUser(who), orgId: targetOrgId });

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

    const appU = new URL(adminUrl);
    appU.username = 'ludy_app';
    appU.password = 'test-app-pw';
    const workerU = new URL(adminUrl);
    workerU.username = 'ludy_worker';
    workerU.password = 'test-worker-pw';

    appPool = createPool({ connectionString: appU.toString(), max: 6 });
    workerPool = createPool({ connectionString: workerU.toString(), max: 4 });
    db = createDb(appPool);
    workerDb = createDb(workerPool);

    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...projectsQueries],
    });

    owner = await createPerson('owner-41b');
    member = await createPerson('member-41b');
    orgId = (await createOrg(rt, asUser(owner), 'Cong ty Vat tu Wave41B')).orgId;

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, member.id],
      );
    });
  }, 180_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  it('handles material receipt CRUD, VND/USD decimal.js math, BOQ variance, keyset pagination, filters, and expense handoff', async () => {
    const project = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Nha pho Quan 7',
      visibility: 'org',
      budgetCurrency: 'VND',
      budgetAmount: '200000000.00',
    });
    const projectId = project.projectId;
    const otherProject = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Du an Khac 41B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });

    // BOQ budget lines
    const boqSteel = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-MAT-01',
        name: 'Thep xay dung',
        category: 'materials',
        plannedAmount: '5000000.00',
        revisedAmount: '5000000.00',
      })
    ).line;
    const boqCement = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-MAT-02',
        name: 'Xi mang PCB40',
        category: 'materials',
        plannedAmount: '3000000.00',
        revisedAmount: '3000000.00',
      })
    ).line;
    const otherBoq = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId: otherProject.projectId,
        code: 'BOQ-OTH-01',
        name: 'Other BOQ',
        category: 'materials',
        plannedAmount: '1000000.00',
      })
    ).line;

    // Site log with 1 photo
    const siteLog = (
      await exec<ProjectSiteLogMutateResult>(owner, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-20',
        title: 'Nhap thep va xi mang dot 1',
      })
    ).siteLog;
    const photoId = randomUUID();
    await exec<ProjectSiteLogPhotoUploadResult>(owner, 'projects.site_log.photo_attach', {
      photoId,
      projectId,
      siteLogId: siteLog.id,
      filename: 'delivery-ticket.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 2048,
      sha256: 'a'.repeat(64),
      storageKey: `projects/${orgId}/${photoId}`,
    });

    // Validation checks: currency mismatch, quantity = 0, cross-project BOQ
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.create', {
        projectId,
        materialName: 'Thep D10',
        unit: 'kg',
        quantity: '10',
        unitCost: '15000',
        currency: 'USD',
        deliveryDate: '2026-12-20',
      }),
      'PROJECT_MATERIAL_RECEIPT_CURRENCY_MISMATCH',
    );
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.create', {
        projectId,
        materialName: 'Thep D10',
        unit: 'kg',
        quantity: '0',
        unitCost: '15000',
        deliveryDate: '2026-12-20',
      }),
      'PROJECT_MATERIAL_RECEIPT_INVALID_QUANTITY',
    );
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.create', {
        projectId,
        budgetLineId: otherBoq.id,
        materialName: 'Thep D10',
        unit: 'kg',
        quantity: '10',
        unitCost: '15000',
        deliveryDate: '2026-12-20',
      }),
      'PROJECT_BUDGET_LINE_NOT_FOUND',
    );

    // Create VND receipt with half-up rounding: 2.5000 * 95001 = 237502.5 -> 237503.00
    const created1 = zProjectMaterialReceiptMutateResult.parse(
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        budgetLineId: boqSteel.id,
        siteLogId: siteLog.id,
        receiptNumber: 'PN-001',
        materialName: 'Thep cay D10 Hoa Phat',
        unit: 'tan',
        quantity: '2.5',
        unitCost: '95001',
        supplierName: 'Dai ly Thep Minh Anh 100%',
        supplierContact: '0909123456',
        deliveryDate: '2026-12-20',
        status: 'submitted',
        notes: 'Giao du chung chi CO/CQ',
      }),
    );
    expect(created1.receipt.quantity).toBe('2.5000');
    expect(created1.receipt.unitCost).toBe('95001.00');
    expect(created1.receipt.totalAmount).toBe('237503.00');
    expect(created1.receipt.status).toBe('submitted');
    expect(created1.receipt.budgetLineCode).toBe('BOQ-MAT-01');
    expect(created1.receipt.siteLogPhotoCount).toBe(1);
    expect(created1.summary.pendingSpend).toBe('237503.00');
    expect(created1.summary.approvedSpend).toBe('0.00');

    // Update with stale updatedAt fails
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.update', {
        projectId,
        receiptId: created1.receipt.id,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        quantity: '3',
      }),
      'PROJECT_MATERIAL_RECEIPT_STALE',
    );

    // Update quantity & unitCost cleanly -> 300 * 20000 = 6000000.00 (exceeds boqSteel 5M revisedAmount!)
    const updated1 = zProjectMaterialReceiptMutateResult.parse(
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.update', {
        projectId,
        receiptId: created1.receipt.id,
        expectedUpdatedAt: created1.receipt.updatedAt,
        quantity: '300',
        unitCost: '20000',
      }),
    );
    expect(updated1.receipt.totalAmount).toBe('6000000.00');

    // Get detail
    const detail1 = zProjectMaterialReceiptDetail.parse(
      await query<ProjectMaterialReceiptDetail>(owner, 'projects.material_receipt.get', {
        projectId,
        receiptId: created1.receipt.id,
      }),
    );
    expect(detail1.budgetLine?.code).toBe('BOQ-MAT-01');
    expect(detail1.siteLog?.photoCount).toBe(1);
    expect(detail1.canManage).toBe(true);
    expect(detail1.receipt.createdByName).toBe('User owner-41b');

    // Approve with recordExpense: true -> atomically inserts project_expense
    const approved1 = zProjectMaterialReceiptDecideResult.parse(
      await exec<ProjectMaterialReceiptDecideResult>(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: created1.receipt.id,
        expectedUpdatedAt: updated1.receipt.updatedAt,
        decision: 'approve',
        recordExpense: true,
        billable: true,
      }),
    );
    expect(approved1.receipt.status).toBe('approved');
    expect(approved1.receipt.decidedBy).toBe(owner.id);
    expect(approved1.receipt.decidedByName).toBe('User owner-41b');
    expect(approved1.receipt.decidedAt).toBeTruthy();
    expect(approved1.expenseId).toBeTruthy();
    expect(approved1.receipt.expenseId).toBe(approved1.expenseId);
    expect(approved1.marginSummary).not.toBeNull();

    // Verify inserted project_expense row
    const expRow = await admin(async (c) => {
      const r = await c.query<{
        budget_line_id: string | null;
        category: string;
        amount: string;
        currency: string;
        billable: boolean;
        invoice_ref: string | null;
      }>(
        `SELECT budget_line_id, category, amount, currency, billable, invoice_ref
         FROM ludy_projects.project_expense WHERE org_id = $1 AND id = $2`,
        [orgId, approved1.expenseId],
      );
      return r.rows[0]!;
    });
    expect(expRow.budget_line_id).toBe(boqSteel.id);
    expect(expRow.category).toBe('other');
    expect(expRow.amount).toBe('6000000.0000');
    expect(expRow.currency).toBe('VND');
    expect(expRow.billable).toBe(true);
    expect(expRow.invoice_ref).toBe('PN-001');

    // Approved receipt is locked for update, delete, re-decide
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.update', {
        projectId,
        receiptId: approved1.receipt.id,
        expectedUpdatedAt: approved1.receipt.updatedAt,
        notes: 'Try edit',
      }),
      'PROJECT_MATERIAL_RECEIPT_LOCKED',
    );
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.delete', {
        projectId,
        receiptId: approved1.receipt.id,
        expectedUpdatedAt: approved1.receipt.updatedAt,
      }),
      'PROJECT_MATERIAL_RECEIPT_LOCKED',
    );
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: approved1.receipt.id,
        expectedUpdatedAt: approved1.receipt.updatedAt,
        decision: 'reject',
      }),
      'PROJECT_MATERIAL_RECEIPT_LOCKED',
    );

    // Linked project_expense cannot be updated, deleted, or batch-reassigned to another BOQ line
    await expectErrorCode(
      exec(owner, 'projects.expense.update', {
        projectId,
        expenseId: approved1.expenseId,
        title: 'Tamper expense',
      }),
      'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.expense.delete', {
        projectId,
        expenseId: approved1.expenseId,
      }),
      'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.budget_line.batch_assign', {
        projectId,
        budgetLineId: boqCement.id,
        items: [{ kind: 'expense', id: approved1.expenseId! }],
        onlyIfUnallocated: false,
      }),
      'PROJECT_EXPENSE_LINKED_MATERIAL_RECEIPT',
    );

    // Empty project CAN change currency, while a project with ONLY a draft material receipt cannot
    const currencyTestProj = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Currency Switch Project',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    await exec(owner, 'projects.project.update', {
      projectId: currencyTestProj.projectId,
      budgetCurrency: 'USD',
    });
    await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
      projectId: currencyTestProj.projectId,
      materialName: 'Draft Steel Only',
      unit: 'kg',
      quantity: '5',
      unitCost: '10',
      deliveryDate: '2026-12-24',
      status: 'draft',
    });
    await expectErrorCode(
      exec(owner, 'projects.project.update', {
        projectId: currencyTestProj.projectId,
        budgetCurrency: 'VND',
      }),
      'PROJECT_EXPENSE_CURRENCY_MISMATCH',
    );

    // Create 2 more receipts: one rejected, one unallocated draft, one zero-cost on boqCement
    const rRejected = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        budgetLineId: boqCement.id,
        receiptNumber: 'PN-002',
        materialName: 'Xi mang hong bao',
        unit: 'bao',
        quantity: '10',
        unitCost: '90000',
        deliveryDate: '2026-12-21',
        status: 'submitted',
      })
    ).receipt;
    const decidedReject = zProjectMaterialReceiptDecideResult.parse(
      await exec<ProjectMaterialReceiptDecideResult>(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: rRejected.id,
        expectedUpdatedAt: rRejected.updatedAt,
        decision: 'reject',
        notes: 'Bao bi am uot',
      }),
    );
    expect(decidedReject.receipt.status).toBe('rejected');
    expect(decidedReject.receipt.decidedBy).toBe(owner.id);
    expect(decidedReject.receipt.decidedAt).toBeTruthy();
    expect(decidedReject.expenseId).toBeNull();

    const rUnalloc = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        receiptNumber: 'PN-003',
        materialName: 'Day dien Cadivi 2.5',
        unit: 'cuon',
        quantity: '5',
        unitCost: '400000',
        deliveryDate: '2026-12-22',
        status: 'draft',
      })
    ).receipt;

    // Zero-cost sample delivery linked to boqCement; archive boqCement -> decide(recordExpense:true) MUST fail 409!
    const rZeroCost = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        budgetLineId: boqCement.id,
        receiptNumber: 'PN-004',
        materialName: 'Mau xi mang thu nghiem',
        unit: 'bao',
        quantity: '1',
        unitCost: '0',
        deliveryDate: '2026-12-23',
        status: 'submitted',
      })
    ).receipt;
    expect(rZeroCost.totalAmount).toBe('0.00');

    await exec(owner, 'projects.budget_line.update', {
      projectId,
      budgetLineId: boqCement.id,
      status: 'archived',
    });

    await expectErrorCode(
      exec(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: rZeroCost.id,
        expectedUpdatedAt: rZeroCost.updatedAt,
        decision: 'approve',
        recordExpense: true,
      }),
      'PROJECT_BUDGET_LINE_ARCHIVED',
    );

    // Approving with recordExpense: false succeeds even when BOQ is archived, with expenseId = null
    const approvedZeroNoExp = zProjectMaterialReceiptDecideResult.parse(
      await exec<ProjectMaterialReceiptDecideResult>(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: rZeroCost.id,
        expectedUpdatedAt: rZeroCost.updatedAt,
        decision: 'approve',
        recordExpense: false,
      }),
    );
    expect(approvedZeroNoExp.receipt.status).toBe('approved');
    expect(approvedZeroNoExp.expenseId).toBeNull();

    // Check BOQ summary variance
    const summaryRes = zProjectMaterialReceiptSummaryResult.parse(
      await query<ProjectMaterialReceiptSummaryResult>(owner, 'projects.material_receipt.summary', {
        projectId,
      }),
    );
    expect(summaryRes.canManage).toBe(true);
    expect(summaryRes.summary.receiptCount).toBe(4);
    expect(summaryRes.summary.approvedCount).toBe(2);
    expect(summaryRes.summary.rejectedCount).toBe(1);
    expect(summaryRes.summary.draftCount).toBe(1);
    expect(summaryRes.summary.approvedSpend).toBe('6000000.00');
    expect(summaryRes.summary.pendingSpend).toBe('2000000.00');
    expect(summaryRes.summary.rejectedSpend).toBe('900000.00');
    expect(summaryRes.summary.unallocatedPendingSpend).toBe('2000000.00');
    expect(summaryRes.summary.overrunBoqLineCount).toBe(1);
    const steelBoqSummary = summaryRes.summary.boqBreakdown.find((b) => b.budgetLineId === boqSteel.id)!;
    expect(steelBoqSummary.revisedAmount).toBe('5000000.00');
    expect(steelBoqSummary.approvedSpend).toBe('6000000.00');
    expect(steelBoqSummary.varianceAmount).toBe('-1000000.00');
    expect(steelBoqSummary.utilizationPercent).toBe('120.00');
    expect(steelBoqSummary.overrun).toBe(true);

    // List filters + search wildcard escape + keyset pagination
    await expectErrorCode(
      query(owner, 'projects.material_receipt.list', {
        projectId,
        fromDate: '2026-12-25',
        toDate: '2026-12-20',
      }),
      'PROJECT_MATERIAL_RECEIPT_INVALID_DATE_RANGE',
    );
    const searchEscaped = zProjectMaterialReceiptListResult.parse(
      await query<ProjectMaterialReceiptListResult>(owner, 'projects.material_receipt.list', {
        projectId,
        search: '100%',
      }),
    );
    expect(searchEscaped.items.map((i) => i.id)).toEqual([approved1.receipt.id]);

    const page1 = zProjectMaterialReceiptListResult.parse(
      await query<ProjectMaterialReceiptListResult>(owner, 'projects.material_receipt.list', {
        projectId,
        limit: 2,
      }),
    );
    expect(page1.canManage).toBe(true);
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = zProjectMaterialReceiptListResult.parse(
      await query<ProjectMaterialReceiptListResult>(owner, 'projects.material_receipt.list', {
        projectId,
        limit: 2,
        cursor: page1.nextCursor!,
      }),
    );
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();
    const allIds = new Set([...page1.items.map((i) => i.id), ...page2.items.map((i) => i.id)]);
    expect(allIds.size).toBe(4);

    // Delete draft receipt succeeds
    const deletedRes = zProjectMaterialReceiptDeleteResult.parse(
      await exec<ProjectMaterialReceiptDeleteResult>(owner, 'projects.material_receipt.delete', {
        projectId,
        receiptId: rUnalloc.id,
        expectedUpdatedAt: rUnalloc.updatedAt,
      }),
    );
    expect(deletedRes.deleted).toBe(true);
    expect(deletedRes.summary.receiptCount).toBe(3);

    // USD project 2dp rounding test: 2.5550 * 12.35 = 31.55425 -> 31.55
    const usdProject = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'USD Fit-out',
      visibility: 'org',
      budgetCurrency: 'USD',
    });
    const usdReceipt = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId: usdProject.projectId,
        materialName: 'Imported Fixtures',
        unit: 'set',
        quantity: '2.555',
        unitCost: '12.35',
        deliveryDate: '2026-12-24',
      })
    ).receipt;
    expect(usdReceipt.currency).toBe('USD');
    expect(usdReceipt.quantity).toBe('2.5550');
    expect(usdReceipt.unitCost).toBe('12.35');
    expect(usdReceipt.totalAmount).toBe('31.55');
  });

  it('enforces site-log approved freeze (all 6 mutations), pending invalidation (clean 403 for non-manager), and budget_line.delete invalidation', async () => {
    const project = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Cong trinh Chung tu 41B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const projectId = project.projectId;

    // Site log created by member (so member owns the draft log and can normally edit it)
    const pendingLog = (
      await exec<ProjectSiteLogMutateResult>(member, 'projects.site_log.create', {
        projectId,
        logDate: '2026-12-10',
        title: 'Nhat ky cho duyet',
      })
    ).siteLog;
    const pendingPhotoId = randomUUID();
    await exec<ProjectSiteLogPhotoUploadResult>(member, 'projects.site_log.photo_attach', {
      photoId: pendingPhotoId,
      projectId,
      siteLogId: pendingLog.id,
      filename: 'p1.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: 'b'.repeat(64),
      storageKey: `projects/${orgId}/${pendingPhotoId}`,
    });

    // Link a pending (submitted) material receipt to pendingLog
    const pendingReceipt = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        siteLogId: pendingLog.id,
        materialName: 'Cat xay to',
        unit: 'm3',
        quantity: '15',
        unitCost: '350000',
        deliveryDate: '2026-12-10',
        status: 'submitted',
      })
    ).receipt;

    // Non-manager member mutating pendingLog must get clean 403 FORBIDDEN (NEVER raw Postgres 42501!)
    await expectErrorCode(
      exec(member, 'projects.site_log.update', {
        projectId,
        siteLogId: pendingLog.id,
        title: 'Member edit attempt',
      }),
      'FORBIDDEN',
    );
    await expectErrorCode(
      exec(member, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: pendingLog.id,
        photoId: pendingPhotoId,
        caption: 'Member photo edit',
      }),
      'FORBIDDEN',
    );

    // Manager updating pendingLog bumps pendingReceipt.updated_at -> stale decide fails 409
    await exec(owner, 'projects.site_log.update', {
      projectId,
      siteLogId: pendingLog.id,
      title: 'Manager updated pending log',
    });
    await expectErrorCode(
      exec(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: pendingReceipt.id,
        expectedUpdatedAt: pendingReceipt.updatedAt,
        decision: 'approve',
      }),
      'PROJECT_MATERIAL_RECEIPT_STALE',
    );

    // Reload fresh updatedAt & test photo_attach also bumps pendingReceipt.updated_at
    const afterUpdate = (
      await query<ProjectMaterialReceiptDetail>(owner, 'projects.material_receipt.get', {
        projectId,
        receiptId: pendingReceipt.id,
      })
    ).receipt;
    expect(new Date(afterUpdate.updatedAt).getTime()).toBeGreaterThan(
      new Date(pendingReceipt.updatedAt).getTime(),
    );

    const photo2Id = randomUUID();
    await exec<ProjectSiteLogPhotoUploadResult>(owner, 'projects.site_log.photo_attach', {
      photoId: photo2Id,
      projectId,
      siteLogId: pendingLog.id,
      filename: 'p2.jpg',
      contentType: 'image/jpeg',
      sizeBytes: 1024,
      sha256: 'c'.repeat(64),
      storageKey: `projects/${orgId}/${photo2Id}`,
    });
    const afterPhotoAttach = (
      await query<ProjectMaterialReceiptDetail>(owner, 'projects.material_receipt.get', {
        projectId,
        receiptId: pendingReceipt.id,
      })
    ).receipt;
    expect(new Date(afterPhotoAttach.updatedAt).getTime()).toBeGreaterThan(
      new Date(afterUpdate.updatedAt).getTime(),
    );

    // Approve pendingReceipt -> pendingLog is now frozen across ALL 6 site-log mutations (409)
    await exec<ProjectMaterialReceiptDecideResult>(owner, 'projects.material_receipt.decide', {
      projectId,
      receiptId: pendingReceipt.id,
      expectedUpdatedAt: afterPhotoAttach.updatedAt,
      decision: 'approve',
      recordExpense: true,
    });
    const latestPendingLog = await query<{ siteLog: { updatedAt: string } }>(
      owner,
      'projects.site_log.get',
      { projectId, siteLogId: pendingLog.id },
    );

    await expectErrorCode(
      exec(owner, 'projects.site_log.update', {
        projectId,
        siteLogId: pendingLog.id,
        title: 'Blocked update',
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.site_log.publish', {
        projectId,
        siteLogId: pendingLog.id,
        status: 'published',
        expectedUpdatedAt: latestPendingLog.siteLog.updatedAt,
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.site_log.delete', {
        projectId,
        siteLogId: pendingLog.id,
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );
    const photo3Id = randomUUID();
    await expectErrorCode(
      exec(owner, 'projects.site_log.photo_attach', {
        photoId: photo3Id,
        projectId,
        siteLogId: pendingLog.id,
        filename: 'p3.jpg',
        contentType: 'image/jpeg',
        sizeBytes: 1024,
        sha256: 'd'.repeat(64),
        storageKey: `projects/${orgId}/${photo3Id}`,
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.site_log.photo_update', {
        projectId,
        siteLogId: pendingLog.id,
        photoId: pendingPhotoId,
        caption: 'Blocked caption',
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );
    await expectErrorCode(
      exec(owner, 'projects.site_log.photo_delete', {
        projectId,
        siteLogId: pendingLog.id,
        photoId: pendingPhotoId,
      }),
      'PROJECT_SITE_LOG_LOCKED_BY_APPROVED_MATERIAL_RECEIPT',
    );

    // budget_line.delete invalidation: bumps updated_at on pending receipts before ON DELETE SET NULL
    const boqToDelete = (
      await exec<ProjectBudgetLineMutateResult>(owner, 'projects.budget_line.create', {
        projectId,
        code: 'BOQ-DEL-41B',
        name: 'Hang muc se xoa',
        category: 'materials',
        plannedAmount: '10000000.00',
      })
    ).line;
    const receiptWithBoq = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId,
        budgetLineId: boqToDelete.id,
        materialName: 'Gach op lat',
        unit: 'm2',
        quantity: '20',
        unitCost: '250000',
        deliveryDate: '2026-12-12',
        status: 'submitted',
      })
    ).receipt;

    await exec(owner, 'projects.budget_line.delete', {
      projectId,
      budgetLineId: boqToDelete.id,
    });

    await expectErrorCode(
      exec(owner, 'projects.material_receipt.decide', {
        projectId,
        receiptId: receiptWithBoq.id,
        expectedUpdatedAt: receiptWithBoq.updatedAt,
        decision: 'approve',
      }),
      'PROJECT_MATERIAL_RECEIPT_STALE',
    );

    const postBoqDelete = (
      await query<ProjectMaterialReceiptDetail>(owner, 'projects.material_receipt.get', {
        projectId,
        receiptId: receiptWithBoq.id,
      })
    ).receipt;
    expect(postBoqDelete.budgetLineId).toBeNull();
    expect(new Date(postBoqDelete.updatedAt).getTime()).toBeGreaterThan(
      new Date(receiptWithBoq.updatedAt).getTime(),
    );
  });

  it('redacts all 4 PII columns under PDPL personal_data.erase and exports rows in offboarding', async () => {
    const project = await exec<{ projectId: string }>(owner, 'projects.project.create', {
      name: 'Du an PDPL 41B',
      visibility: 'org',
      budgetCurrency: 'VND',
    });
    const subjectEmail = 'tranvanbinh.ncc@example.test';
    const created = (
      await exec<ProjectMaterialReceiptMutateResult>(owner, 'projects.material_receipt.create', {
        projectId: project.projectId,
        receiptNumber: 'PN-PDPL',
        materialName: `Son nuoc giao cho ${subjectEmail}`,
        unit: 'thung',
        quantity: '2',
        unitCost: '500000',
        supplierName: `Cua hang ${subjectEmail}`,
        supplierContact: `Lien he ${subjectEmail}`,
        deliveryDate: '2026-12-24',
        notes: `Ghi chu ${subjectEmail}`,
      })
    ).receipt;

    // Offboarding export snapshot includes project_material_receipt
    const exportedReceipts: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_material_receipt' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedReceipts.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    expect(exportedReceipts.some((r) => r.id === created.id)).toBe(true);

    await rt.execute(
      'kernel.personal_data.erase',
      { value: subjectEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );

    const afterErase = (
      await query<ProjectMaterialReceiptDetail>(owner, 'projects.material_receipt.get', {
        projectId: project.projectId,
        receiptId: created.id,
      })
    ).receipt;
    expect(afterErase.materialName).not.toContain(subjectEmail);
    expect(afterErase.supplierName).not.toContain(subjectEmail);
    expect(afterErase.supplierContact).not.toContain(subjectEmail);
    expect(afterErase.notes).not.toContain(subjectEmail);
    expect(afterErase.materialName.trim().length).toBeGreaterThan(0);
  });
});
